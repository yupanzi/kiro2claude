/**
 * 非流式响应归约器(纯函数,无 I/O)。
 *
 * 把上游一次性返回的 event-stream body(Buffer)归约成「完全后处理」的
 * `ReducedAttempt`:帧解码 → 累积 text/tool/reasoning/metering → legacy
 * `<thinking>` 提取 → 泄漏工具调用救援(坑「工具调用文本泄漏」) → stop_reason 定稿 →
 * silent-failure 判定。
 *
 * Claude 非流式 handler 与 OpenAI 非流式 handler 共用这套语义,只在「重试循环 +
 * 计费 hook + 响应体形状」上分叉。归约逻辑(含救援这类敏感代码)只有一份真相源,
 * 两端自动同步,杜绝漂移。测试见 `midstream-error` / `empty-retry` / `reasoning-native`。
 */

import { v4 as uuidv4 } from 'uuid';
import type { Event, KiroMeteringData } from '../kiro/model/events/base.js';
import { eventFromFrame } from '../kiro/model/events/base.js';
import type { ReasoningContent } from '../kiro/model/requests/conversation.js';
import { createUpstreamDecoder } from '../kiro/parser/upstream-decoder.js';
import { getLogger } from '../shared/logger.js';
import { resolveContextUsage } from './converter.js';
import {
  LegacyThinkingDecoder,
  type LegacyThinkingDecoderItem,
} from './stream/legacy-thinking-decoder.js';
import { OpaqueReasoningAccumulator } from './stream/opaque-reasoning.js';
import {
  assertNever,
  classifyUpstreamErrorEvent,
  computeHasContent,
  type PendingUpstreamError,
  streamReadError,
} from './stream.js';
import { extractToolCallsFromCompleteText, type ToolTextRegistry } from './tool-call-text.js';
import { parseCompletedToolInput, ToolUseSequence } from './tool-use-sequence.js';

/** 一次上游响应归约后的完整结果。 */
export interface ReducedAttempt {
  /** 原生 reasoning 累积(GPT 的不透明推理不入,保持空;Claude 明文累积) */
  reasoningText: string;
  reasoningSignature: string | undefined;
  /** GPT 的不透明推理(见 `stream/opaque-reasoning.ts`);只供往返信封,不进可见输出 */
  opaqueReasoning: ReasoningContent | undefined;
  /** legacy `<thinking>` 标签提取出的思考(与 reasoningText 互斥) */
  thinkingText: string | undefined;
  /** 提取 thinking + 救援后的最终可见文本 */
  textContent: string;
  /** tool_use 块(含救援转化的) */
  toolUses: Record<string, unknown>[];
  hasToolUse: boolean;
  /** 定稿后的 stop_reason(hasToolUse 且 end_turn → tool_use) */
  stopReason: string;
  contextInputTokens: number | undefined;
  kiroMetering: KiroMeteringData | undefined;
  /** 上游 mid-stream Error/Exception 帧(非 ContentLength);命中则 handler 明确报错 */
  upstreamError: PendingUpstreamError | undefined;
  /** 空响应(silent failure):无 text/tool/reasoning 且非确定性终止 */
  silentFailure: boolean;
  // 诊断
  eventCounts: Map<string, number>;
  announcedToolNames: Set<string>;
  unknownEventTypes: Set<string>;
}

/**
 * 归约结果的 reasoning 文本(优先级:原生明文 `reasoningText` > legacy `<thinking>`
 * `thinkingText` > 空)。二者互斥,GPT 加密 reasoning 使两者皆空 → `''`。
 * chat/responses 非流式响应体 + 输出 token 估算三处共用,precedence 规则单一归属。
 */
export function reducedReasoning(reduced: ReducedAttempt): string {
  return reduced.reasoningText || reduced.thinkingText || '';
}

/** 归约一次上游响应 body(纯函数;重试与计费留给调用方)。 */
export function reduceKiroResponse(
  upstream: { body: Buffer; headers?: unknown },
  model: string,
  thinkingEnabled: boolean,
  toolNameMap: Map<string, string>,
  rescueRegistry: ToolTextRegistry | undefined,
  allowRawToolInputs?: ReadonlySet<string>,
): ReducedAttempt {
  const log = getLogger();

  // Parse event stream
  const decoder = createUpstreamDecoder(upstream);
  let decodeError: PendingUpstreamError | undefined;
  try {
    decoder.feed(upstream.body);
  } catch (e) {
    log.warn({ msg: 'buffer overflow in decoder', error: String(e) });
    decodeError = streamReadError(e);
  }

  let textContent = '';
  let rawAssistantText = '';
  let legacyText = '';
  let legacyThinking = '';
  let sawLegacyThinking = false;
  let sawReasoningContentEvent = false;
  // Retired (set to undefined) the moment legacy framing can no longer apply,
  // mirroring how `stream.ts` encodes the same rule. One mechanism, so a new
  // call site can't forget a second "is legacy still live?" conjunct.
  let legacyDecoder = thinkingEnabled ? new LegacyThinkingDecoder() : undefined;

  const collectLegacyItems = (items: LegacyThinkingDecoderItem[]): void => {
    for (const item of items) {
      if (item.type === 'thinking_start') {
        sawLegacyThinking = true;
      } else if (item.type === 'thinking') {
        legacyThinking += item.text;
      } else if (item.type === 'text') {
        legacyText += item.text;
      }
    }
  };
  const toolUses: Record<string, unknown>[] = [];
  const toolUseSequence = new ToolUseSequence();
  let hasToolUse = false;
  /**
   * 已宣告但从未收到 `isComplete` 的 tool_use id —— 流式 `pendingToolCalls` 的
   * 非流式拼写(红线:语法同源还不够,**终态判定也必须同源**)。
   *
   * 这边残缺调用会被直接丢弃(只在 isComplete 时 push),不会吐出残缺 JSON;但
   * `hasToolUse` 在**宣告时**就置位,不修正则终态是 `tool_use` 却一个 block 都没有。
   */
  const incompleteToolIds = new Set<string>();
  let stopReason = 'end_turn';
  /** 上游发过 `metadataEvent`(生成正常收尾的标记;与流式 `sawMetadata` 同源)。 */
  let sawMetadata = false;
  let contextInputTokens: number | undefined;
  let kiroMetering: KiroMeteringData | undefined;
  // kiro-cli 2.6.0+ 原生 reasoning 累积。任意 native event 都会锁定该路径，
  // 跳过 legacy 文本 framing；text/signature 决定是否有可 surface 的 thinking。
  let reasoningText = '';
  let reasoningSignature: string | undefined;
  // 与流式 StreamContext 同源:GPT / ergo 的签名推理帧只累积、不作为 thinking(见 opaque-reasoning.ts)
  const opaqueAcc = OpaqueReasoningAccumulator.forModel(model);

  // Collect tool call incremental JSON
  const toolJsonBuffers = new Map<string, string>();
  /**
   * 上游发过 tool-input 字节吗(含最终被截断的那些)。流式把这些字节计进
   * `outputTokens`,于是 `StreamContext.hasContent()` 为真;非流式没有 token 计数,
   * 用这个布尔补齐同一个谓词的对应项(见下面的 `hasContent`)。
   */
  let sawToolInputBytes = false;
  const eventCounts = new Map<string, number>();
  // 上游宣告过的 tool_use 名字(含没吐完参数的空壳帧)——空流诊断线索
  const announcedToolNames = new Set<string>();
  // 上游 mid-stream Error/Exception 帧(非 ContentLength)。命中 → drain 后明确
  // 报错(retryable→503 / fatal→502),而非静默返回部分内容或被误判成空流。
  let upstreamError: PendingUpstreamError | undefined;
  // 未识别 event-type(前向兼容诊断,进「完成」日志)
  const unknownEventTypes = new Set<string>();

  for (const result of decoder.drainAll()) {
    if (!('frame' in result)) {
      log.warn({ msg: 'event decode failed', error: String(result.error) });
      decodeError ??= streamReadError(result.error);
      continue;
    }

    let event: Event;
    try {
      event = eventFromFrame(result.frame);
    } catch (e) {
      decodeError ??= streamReadError(e);
      continue;
    }

    eventCounts.set(event.kind, (eventCounts.get(event.kind) ?? 0) + 1);

    // Recovery after proven damage is only for metering/diagnostics, never for
    // joining generated content across the lost span or an explicit error.
    if (
      (decodeError || upstreamError) &&
      (event.kind === 'AssistantResponse' ||
        event.kind === 'ReasoningContent' ||
        event.kind === 'ToolUse')
    ) {
      continue;
    }

    switch (event.kind) {
      case 'AssistantResponse':
        opaqueAcc?.boundary();
        rawAssistantText += event.content;
        if (legacyDecoder) collectLegacyItems(legacyDecoder.feed(event.content));
        break;

      case 'ReasoningContent': {
        // 任意原生帧都是权威的（含空/redacted）。保留一份 raw AssistantResponse
        // 副本，好让晚到的原生帧作废试探性的 legacy 分类而不丢失可见字节。
        //
        // ★ 与流式 `processReasoningContent` 同源的边界:空帧只能作废**尚未
        // 落定**的分类。thinking 块已经开着时不能退掉 decoder——否则剩下的私有
        // 推理连同字面 `</thinking>` 会掉进可见文本。
        //
        // 不透明的帧只累积供回传,之后按空帧走同一条原生接管(同流式 `processReasoningContent('', undefined)`)。
        const text = opaqueAcc ? opaqueAcc.push(event) : event.text;
        const signature = opaqueAcc ? undefined : event.signature;
        if (!text && !signature && legacyDecoder?.hasOpenThinking) break;

        sawReasoningContentEvent = true;
        legacyDecoder = undefined;
        reasoningText += text;
        if (signature) reasoningSignature = signature;
        break;
      }

      case 'ToolUse': {
        opaqueAcc?.boundary();
        try {
          toolUseSequence.observe(event);
        } catch (e) {
          decodeError ??= streamReadError(e);
          break;
        }
        // A structured tool event ends the legacy thinking phase even when the
        // model omitted its close marker. Repeated incremental frames are safe:
        // after the first boundary the decoder is permanently in text mode.
        if (legacyDecoder) collectLegacyItems(legacyDecoder.boundary('tool_boundary'));

        hasToolUse = true;
        announcedToolNames.add(toolNameMap.get(event.name) ?? event.name);

        // Accumulate tool JSON input
        let buffer = toolJsonBuffers.get(event.toolUseId) ?? '';
        buffer += event.input;
        toolJsonBuffers.set(event.toolUseId, buffer);
        if (event.input) sawToolInputBytes = true;

        // 上游按帧递增 input,同一 id 会多次进这里;归约结束时仍在集合里的 = 被截断。
        if (event.isComplete) incompleteToolIds.delete(event.toolUseId);
        else incompleteToolIds.add(event.toolUseId);

        // If complete tool call, add to list
        if (event.isComplete) {
          const originalName = toolNameMap.get(event.name) ?? event.name;
          let input: Record<string, unknown> | string;
          try {
            input = parseCompletedToolInput(buffer, allowRawToolInputs?.has(originalName));
          } catch (e) {
            decodeError ??= streamReadError(e);
            break;
          }

          toolUses.push({
            type: 'tool_use',
            id: event.toolUseId,
            name: originalName,
            input,
          });
        }
        break;
      }

      case 'ContextUsage': {
        const { inputTokens: ctxInput, exceeded } = resolveContextUsage(
          model,
          event.contextUsagePercentage,
        );
        contextInputTokens = ctxInput;
        if (exceeded) {
          stopReason = 'model_context_window_exceeded';
        }
        break;
      }

      case 'Metering': {
        const { kind: _, ...metering } = event;
        kiroMetering = metering;
        break;
      }

      case 'Error':
        // 上游 error 帧:记日志 + 分类(retryable),drain 后明确报错——不能静默吞掉
        // (无日志、无客户端错误)。
        log.error({
          msg: 'received error event from upstream (non-stream)',
          error_code: event.errorCode,
          error_message: event.errorMessage,
        });
        upstreamError = classifyUpstreamErrorEvent(event);
        break;

      case 'Exception': {
        const classified = classifyUpstreamErrorEvent(event);
        if (classified === undefined) {
          // ContentLengthExceededException = 合法的 max_tokens 终止,不记为错误、不打日志。
          stopReason = 'max_tokens';
        } else {
          log.warn({
            msg: 'received exception event from upstream (non-stream)',
            exception_type: event.exceptionType,
            exception_message: event.message,
          });
          upstreamError = classified;
        }
        break;
      }

      case 'Metadata':
        // 只取「出现过」;stopReason 不可信(带工具时也报 END_TURN),见 base.ts 该 case。
        sawMetadata = true;
        break;

      case 'Unknown':
        unknownEventTypes.add(event.eventType);
        break;

      default:
        // Event 是封闭联合:新增一个 kind 会在此变成编译错误,而非被静默丢弃。
        assertNever(event);
    }
  }

  if (!decodeError) {
    try {
      decoder.assertComplete();
    } catch (e) {
      decodeError = streamReadError(e);
    }
  }
  upstreamError ??= decodeError;
  if (decodeError && upstreamError) upstreamError.bodyReadFailed = true;

  // Resolve the native-vs-legacy mode only after all frames are known. This is
  // what makes a late native event authoritative in the non-stream path.
  let thinkingText: string | undefined;
  if (legacyDecoder) {
    collectLegacyItems(legacyDecoder.finish());
    thinkingText = sawLegacyThinking && legacyThinking ? legacyThinking : undefined;
    textContent = legacyText;
  } else {
    textContent = rawAssistantText;
  }

  // 泄漏工具调用文本救援：上游偶发把模型的工具调用当纯文本发下来（而非
  // toolUseEvent）。对聚合后的完整文本做一次检测,格式完整的泄漏块转成
  // 真正的 tool_use block（名字经 toolNameMap 反映射）,其余文本原样保留
  // ——包括结构悬空的截断尾巴（永不丢弃,见 tool-call-text.ts 文件头）,
  // 因此 rescued.text 变化 ⟺ 有完整调用被救援。放在 stop_reason 判定和
  // silent-failure 检测之前:纯泄漏 turn 救援后 stop_reason 应为 tool_use,
  // 且不算空响应。
  // If native mode was announced only after a tentative legacy thinking block,
  // non-stream can roll the classification back to raw text but must not then
  // execute an invoke draft that had already been identified as thinking. This
  // mixed ordering is an upstream protocol violation; preserving bytes without
  // rescue is the only safe rollback.
  const rolledBackLegacyThinking = sawReasoningContentEvent && sawLegacyThinking;
  if (rescueRegistry && textContent && !rolledBackLegacyThinking) {
    const rescued = extractToolCallsFromCompleteText(textContent, rescueRegistry);
    if (rescued.calls.length > 0) {
      log.warn({
        msg: 'rescued leaked tool-call text into tool_use blocks',
        rescued_calls: rescued.calls.length,
        tools: rescued.calls.map((c) => c.name),
      });
      textContent = rescued.text;
      hasToolUse = true;
      for (const call of rescued.calls) {
        toolUses.push({
          type: 'tool_use',
          id: `toolu_${uuidv4().replace(/-/g, '')}`,
          name: toolNameMap.get(call.name) ?? call.name,
          input: call.input,
        });
      }
    }
  }

  // Derive implicit terminals without overriding an explicit upstream stop.
  // Match the streaming path for a response that ends with thinking only: it
  // is truncated from the client's perspective, so use max_tokens and add the
  // same harmless text placeholder required by downstream clients.
  //
  // ★ 判据必须是「thinking 阶段**开过**」而非「thinking 内容非空」:流式那边用的是
  // `thinkingBlockIndex !== undefined`（`stream.ts` 的 `sawAnyThinking`），一个空块
  // `<thinking></thinking>\n\n` 同样算数。这里若跟着 `thinkingText`（要求内容非空）
  // 走，空块就会一路掉进下面的 silent-failure，让非流式对同一份上游字节先重试
  // 再回 503，而流式回 200 + max_tokens。语法已经由 LegacyThinkingDecoder 统一，
  // 终态判定也必须同源。
  const hasSurfaceableThinking = !!(reasoningText || reasoningSignature || sawLegacyThinking);
  // 与流式同一个谓词(`computeHasContent`,定义在 stream.ts):这里只填「没有 token
  // 计数」这条路径上的观测值。分项少一个就会让同一份上游字节在两条路径上分叉,故
  // 分项集合是 `ContentPresence` 这个类型而非注释里的约定——加项时这里编译不过。
  const hasContent = computeHasContent({
    sawOutputBytes: textContent !== '' || sawToolInputBytes,
    thinkingExtracted: hasSurfaceableThinking,
    sawCompletedToolUse: toolUses.length > 0,
  });
  if (stopReason === 'end_turn') {
    // ★ 截断的 tool_use 不能谎报 `tool_use`(与流式 `generateFinalEvents` 同源)。
    // 残缺调用在上面已被丢弃,报 tool_use 会让客户端等一个不存在的工具调用。
    // ⚠ `hasContent` 是必要守卫、且必须是**完整**的那一份:只发过「有名字、零 input」
    // 空壳帧的纯截断三项皆假 → 留在判空路径(与流式「空壳帧 = 确定性空流」同源);
    // 但凡有过文本 / input 分片 / thinking / 已完成调用,都要走这里。只看
    // `toolUses.length > 0` 会让「先说一段话再宣告工具然后断流」落进下面的
    // `else if (hasToolUse)` → 终态 `tool_use` 却一个 block 都没有(OpenAI 侧更糟:
    // `finish_reason:"tool_calls"` 而无 `tool_calls` 字段),而流式对同一份字节报
    // `max_tokens`。
    if (incompleteToolIds.size > 0 && hasContent) {
      stopReason = 'max_tokens';
      // 残缺调用已被丢弃 → 「只发过 input 分片、没有文本」的形态会产出 `content: []`。
      // 与下面 thinking-only 分支同一处理:补一个无害占位符,别给客户端空 content。
      const producesBlock = !!(
        textContent ||
        reasoningText ||
        reasoningSignature ||
        thinkingText ||
        toolUses.length
      );
      if (!producesBlock) textContent = ' ';
      log.warn({
        msg: 'upstream truncated tool_use (no isComplete frame)',
        incomplete_tool_calls: incompleteToolIds.size,
        completed_tool_calls: toolUses.length,
        tool_names: [...announcedToolNames],
      });
    } else if (!sawMetadata && hasContent && upstreamError === undefined) {
      // ★ 正文在帧边界干净 EOF(与流式 `generateFinalEvents` 同源,理由见 stream.ts
      // `sawMetadata` 字段注释)。必须排在 `hasToolUse` 之前:已完成的调用若后面还有
      // 没到的兄弟调用,报 `tool_use` 会让客户端只执行一半就当轮次结束。
      stopReason = 'max_tokens';
      if (textContent === '' && toolUses.length === 0) textContent = ' ';
      log.warn({
        msg: 'upstream response ended without metadata frame (clean EOF mid-response)',
        saw_visible_text: textContent.trim() !== '',
        completed_tool_calls: toolUses.length,
      });
    } else if (hasToolUse) {
      stopReason = 'tool_use';
    } else if (hasSurfaceableThinking && textContent === '') {
      stopReason = 'max_tokens';
      textContent = ' ';
    }
  }

  // Silent-failure detection: upstream occasionally returns a 200 OK
  // event-stream body that decodes into zero content frames. 判空 = 无 text、
  // 无 toolUses、无 thinking;但排除 model_context_window_exceeded / max_tokens
  // 这两个带空 content 的合法终止信号。
  //
  // 复用 `hasSurfaceableThinking` 而不是把它的三个项再拼一遍:多一种拼法,
  // 将来加第四种 thinking 来源时就会漏掉其中一处。
  const silentFailure =
    textContent === '' &&
    toolUses.length === 0 &&
    !hasSurfaceableThinking &&
    stopReason !== 'model_context_window_exceeded' &&
    stopReason !== 'max_tokens';

  return {
    reasoningText,
    reasoningSignature,
    opaqueReasoning: opaqueAcc?.result,
    thinkingText,
    textContent,
    toolUses,
    hasToolUse,
    stopReason,
    contextInputTokens,
    kiroMetering,
    upstreamError,
    silentFailure,
    eventCounts,
    announcedToolNames,
    unknownEventTypes,
  };
}
