/**
 * 非流式响应归约器(纯函数,无 I/O):event-stream body → `ReducedAttempt`。
 * 帧解码 → 累积 text/tool/reasoning/metering → 泄漏工具调用救援(坑「工具调用文本泄漏」)
 * → stop_reason 定稿 → silent-failure 判定。
 *
 * Claude 与 OpenAI 非流式 handler 共用,只在重试循环 / 计费 hook / 响应体形状上分叉。
 * 测试见 `midstream-error` / `empty-retry` / `reasoning-native`。
 */

import { v4 as uuidv4 } from 'uuid';
import type { Event, KiroMeteringData } from '../kiro/model/events/base.js';
import { eventFromFrame } from '../kiro/model/events/base.js';
import type { ReasoningContent } from '../kiro/model/requests/conversation.js';
import { createUpstreamDecoder } from '../kiro/parser/upstream-decoder.js';
import { getLogger } from '../shared/logger.js';
import { resolveContextUsage } from './converter.js';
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
  /** 救援后的最终可见文本 */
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

/** 归约一次上游响应 body(纯函数;重试与计费留给调用方)。 */
export function reduceKiroResponse(
  upstream: { body: Buffer; headers?: unknown },
  model: string,
  toolNameMap: Map<string, string>,
  rescueRegistry: ToolTextRegistry | undefined,
  allowRawToolInputs?: ReadonlySet<string>,
): ReducedAttempt {
  const log = getLogger();

  const decoder = createUpstreamDecoder(upstream);
  let decodeError: PendingUpstreamError | undefined;
  try {
    decoder.feed(upstream.body);
  } catch (e) {
    log.warn({ msg: 'buffer overflow in decoder', error: String(e) });
    decodeError = streamReadError(e);
  }

  let textContent = '';
  const toolUses: Record<string, unknown>[] = [];
  const toolUseSequence = new ToolUseSequence();
  let hasToolUse = false;
  /**
   * 已宣告但从未收到 `isComplete` 的 tool_use id,对应流式 `pendingToolCalls`(红线:**终态判定
   * 也必须同源**)。残缺调用本就不 push;但 `hasToolUse` 在宣告时就置位,不修正则终态是
   * `tool_use` 却一个 block 都没有。
   */
  const incompleteToolIds = new Set<string>();
  let stopReason = 'end_turn';
  /** 上游发过 `metadataEvent`(生成正常收尾的标记;与流式 `sawMetadata` 同源)。 */
  let sawMetadata = false;
  let contextInputTokens: number | undefined;
  let kiroMetering: KiroMeteringData | undefined;
  let reasoningText = '';
  let reasoningSignature: string | undefined;
  // 与流式 StreamContext 同源:GPT / ergo 的签名推理帧只累积、不作为 thinking(见 opaque-reasoning.ts)
  const opaqueAcc = OpaqueReasoningAccumulator.forModel(model);

  const toolJsonBuffers = new Map<string, string>();
  /**
   * 上游发过 tool-input 字节吗(含被截断的)。流式把它们计进 `outputTokens`;非流式没有 token
   * 计数,用这个布尔补齐 `hasContent` 的同一项。
   */
  let sawToolInputBytes = false;
  const eventCounts = new Map<string, number>();
  // 上游宣告过的 tool_use 名字(含空壳帧)——空流诊断线索
  const announcedToolNames = new Set<string>();
  // mid-stream Error/Exception 帧(非 ContentLength):drain 后明确报错,不静默返回部分内容。
  let upstreamError: PendingUpstreamError | undefined;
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
        textContent += event.content;
        break;

      case 'ReasoningContent': {
        // 不透明的帧只累积供回传,之后按空帧处理(同流式 `processReasoningContent('', undefined)`)。
        const text = opaqueAcc ? opaqueAcc.push(event) : event.text;
        const signature = opaqueAcc ? undefined : event.signature;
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
        hasToolUse = true;
        announcedToolNames.add(toolNameMap.get(event.name) ?? event.name);

        let buffer = toolJsonBuffers.get(event.toolUseId) ?? '';
        buffer += event.input;
        toolJsonBuffers.set(event.toolUseId, buffer);
        if (event.input) sawToolInputBytes = true;

        // 上游按帧递增 input,同一 id 会多次进这里;归约结束时仍在集合里的 = 被截断。
        if (event.isComplete) incompleteToolIds.delete(event.toolUseId);
        else incompleteToolIds.add(event.toolUseId);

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
        // 记日志 + 分类,drain 后明确报错,不能静默吞掉。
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

  // 泄漏工具调用救援:对聚合后的完整文本检测一次,完整的泄漏块转成 tool_use(名字经
  // toolNameMap 反映射),其余文本原样保留(含悬空尾巴,见 tool-call-text.ts 文件头)。
  // 放在 stop_reason 定稿与判空之前:纯泄漏 turn 救援后应为 tool_use,且不算空响应。
  if (rescueRegistry && textContent) {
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

  // Derive implicit terminals without overriding an explicit upstream stop. Thinking-only
  // responses are truncated from the client's view: max_tokens + a harmless text placeholder,
  // same as streaming. 判据同流式 `thinkingExtracted`(signature-only 也算)。
  const hasSurfaceableThinking = !!(reasoningText || reasoningSignature);
  // 与流式同一个谓词 `computeHasContent`;分项集合由 `ContentPresence` 类型钉住,加项时这里编译不过。
  const hasContent = computeHasContent({
    sawOutputBytes: textContent !== '' || sawToolInputBytes,
    thinkingExtracted: hasSurfaceableThinking,
    sawCompletedToolUse: toolUses.length > 0,
  });
  if (stopReason === 'end_turn') {
    // ★ 截断的 tool_use 不能谎报 `tool_use`(同流式 `generateFinalEvents`):残缺调用已丢弃,
    // 报 tool_use 会让客户端等一个不存在的调用。
    // ⚠ 守卫必须是**完整**的 `hasContent`:只有空壳帧的纯截断三项皆假 → 留在判空路径(同流式
    // 「空壳帧 = 确定性空流」);有过文本 / input 分片 / thinking / 已完成调用都走这里。只看
    // `toolUses.length > 0` 会让「先说话再宣告工具然后断流」落进 `else if (hasToolUse)` → 终态
    // `tool_use` 却没有 block(OpenAI 侧 `finish_reason:"tool_calls"` 而无 `tool_calls`)。
    if (incompleteToolIds.size > 0 && hasContent) {
      stopReason = 'max_tokens';
      // 只发过 input 分片、没有文本 → 会产出 `content: []`;同 thinking-only 分支补无害占位符。
      const producesBlock = !!(
        textContent ||
        reasoningText ||
        reasoningSignature ||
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
      // ★ 正文在帧边界干净 EOF(同流式,理由见 stream.ts `sawMetadata`)。必须排在 `hasToolUse`
      // 之前:后面可能还有没到的兄弟调用,报 `tool_use` 会让客户端只执行一半。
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

  // Silent failure: 200 OK with zero content frames. 排除 model_context_window_exceeded /
  // max_tokens 这两个带空 content 的合法终止。复用 `hasSurfaceableThinking`,别再拼一遍。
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
