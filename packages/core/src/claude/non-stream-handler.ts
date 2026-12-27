/**
 * Non-streaming request handler: call provider → `reduceKiroResponse` → 组装 Claude `message` JSON。
 *
 * 重试循环、计费 hook、reply 形状在本文件;归约语义在 non-stream-reduce.ts,与 OpenAI 非流式共用。
 */

import type { AxiosResponse } from 'axios';
import type { FastifyReply } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import type { KiroRequest } from '../kiro/model/requests/kiro.js';
import type { KiroProvider } from '../kiro/provider.js';
import type { HookBus } from '../plugin-host/index.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import { estimateOutputTokens } from '../token.js';
import type { MessageHandlerResult } from './empty-capture.js';
import { mapProviderError } from './error-mapper.js';
import { reduceKiroResponse } from './non-stream-reduce.js';
import { redactedThinkingBlock } from './stream/opaque-reasoning.js';
import {
  buildClaudeUsagePayload,
  buildKiroUsageFinishEvent,
  buildMeteringLogFields,
  canRetryZeroWorkRejection,
  selectEmptyUpstreamMessage,
  upstreamErrorWire,
} from './stream.js';
import type { ToolTextRegistry } from './tool-call-text.js';

/**
 * Handle a non-streaming `/claude/v1/messages` request.
 *
 * `emptyStreamRetries`: 空响应时对同一请求最多重发的次数(`Config.emptyStreamRetries`),耗尽仍空 →
 * 503 `overloaded_error`;返回值标记最终是否为空,供上层诊断抓包。
 * `rescueRegistry`: 泄漏工具调用救援的注册表,undefined = 关闭(`Config.toolCallTextRescue`)。
 */
export async function handleNonStreamRequest(
  provider: KiroProvider,
  kiroRequest: KiroRequest,
  model: string,
  inputTokens: number,
  toolNameMap: Map<string, string>,
  hookBus: HookBus,
  reply: FastifyReply,
  emptyStreamRetries = 0,
  rescueRegistry?: ToolTextRegistry,
): Promise<MessageHandlerResult> {
  const log = getLogger();
  const apiStart = Date.now();
  const maxAttempts = 1 + Math.max(0, emptyStreamRetries);
  let emptyAttempts = 0;

  // An aborted client must not drive further retries (each spends credit). Mirrors the stream handler.
  const aborted = { value: false };
  reply.raw.on('close', () => {
    aborted.value = true;
  });

  // 每个 attempt 独立解码 + 归约;累加状态都在循环内声明,每次重置。
  for (let attempt = 1; ; attempt++) {
    let response: AxiosResponse;
    try {
      response = await provider.callApi(kiroRequest);
    } catch (e) {
      // A throw is a real upstream failure already classified by retry-executor: forward it
      // verbatim. Only empty 200 responses retry.
      log.error({
        msg: 'Kiro API non-stream call failed',
        attempt,
        duration_ms: Date.now() - apiStart,
        error: String(e),
      });
      mapProviderError(e, reply);
      return { emptyResponse: false, emptyAttempts };
    }
    log.info({ msg: 'Kiro API non-stream call succeeded', duration_ms: Date.now() - apiStart });

    let bodyBytes: Buffer;
    try {
      const data = response.data;
      if (Buffer.isBuffer(data)) {
        bodyBytes = data;
      } else if (typeof data === 'string') {
        bodyBytes = Buffer.from(data);
      } else {
        bodyBytes = Buffer.from(JSON.stringify(data));
      }
    } catch (e) {
      // Raw `e` goes to the log only, never into the client body (leak rule).
      log.error({ msg: 'failed to read response body', error: String(e) });
      reply
        .status(502)
        .send(createErrorResponse('api_error', 'Service encountered an internal error.'));
      return { emptyResponse: false, emptyAttempts };
    }

    log.debug({ msg: 'response body received', body_size: bodyBytes.length });

    const {
      textContent,
      toolUses,
      stopReason,
      contextInputTokens,
      kiroMetering,
      reasoningText,
      reasoningSignature,
      opaqueReasoning,
      upstreamError,
      silentFailure,
      eventCounts,
      announcedToolNames,
      unknownEventTypes,
    } = reduceKiroResponse(
      { body: bodyBytes, headers: response.headers },
      model,
      toolNameMap,
      rescueRegistry,
    );

    // 物化一次:三条路径读同一份快照,同一条日志里 metering_lost 与 event_counts 才自洽
    // (同 stream-handler.ts 的 finalEventCounts)。
    const finalEventCounts = Object.fromEntries(eventCounts);

    // Mid-stream upstream Error/Exception frame → a real error, not partial content or an
    // empty stream. Non-stream never mid-commits, so discarding partial content is safe.
    // retryable → 503/overloaded_error; fatal → 502/api_error.
    if (upstreamError) {
      // 零帧拒绝(无已计费迹象)= 瞬时故障,走与空响应相同的有界重试;上游已开工才是确定性
      // 终止。与流式 deterministicUpstreamError 对称;判据是 sawBillableWork 而非「有无可见
      // 内容」(GPT 加密 reasoning 不可见但计费)。
      if (
        canRetryZeroWorkRejection(upstreamError, finalEventCounts) &&
        attempt < maxAttempts &&
        !aborted.value
      ) {
        emptyAttempts++;
        log.warn({
          msg: 'upstream rejected with zero frames (non-stream), retrying',
          attempt,
          remaining: maxAttempts - attempt,
          upstream_error: upstreamError,
          input_tokens: contextInputTokens ?? inputTokens,
        });
        continue;
      }
      // Bill credit already consumed before the error, when a Metering frame was captured.
      if (kiroMetering) {
        const finalInputTokens = contextInputTokens ?? inputTokens;
        const hookEvent = buildKiroUsageFinishEvent({
          model,
          inputTokens: finalInputTokens,
          outputTokens: 0,
          inputTokensFromUpstream: contextInputTokens !== undefined,
          kiroMetering,
          eventCounts: finalEventCounts,
          logger: log,
        });
        await hookBus.runUsageFinish(hookEvent);
      }
      const { status, errorType, message } = upstreamErrorWire(upstreamError.retryable);
      log.warn({
        msg: 'upstream sent mid-stream error frame (non-stream), surfacing error',
        upstream_error: upstreamError,
        downstream_status: status,
        input_tokens: contextInputTokens ?? inputTokens,
        // 这里 hook 只在有 Metering 时跑,「已开工但没 Metering」的漏账只能从日志看到。
        ...buildMeteringLogFields(kiroMetering, finalEventCounts),
        event_counts: finalEventCounts,
        unknown_event_types: [...unknownEventTypes],
        total_duration_ms: Date.now() - apiStart,
      });
      reply.status(status).send(createErrorResponse(errorType, message));
      return { emptyResponse: false, emptyAttempts };
    }

    if (silentFailure) {
      emptyAttempts++;
      // silentFailure 已要求 toolUses 为空,故 stopReason==='tool_use' = 宣告了 tool_use 却无一帧
      // isComplete = 确定性失败(重发必然再次截断),不烧重试预算。与流式 truncatedToolUse 对称。
      const truncatedToolUse = stopReason === 'tool_use';
      if (attempt < maxAttempts && !aborted.value && !truncatedToolUse) {
        log.warn({
          msg: 'upstream returned empty non-stream response, retrying',
          attempt,
          remaining: maxAttempts - attempt,
          input_tokens: contextInputTokens ?? inputTokens,
          stop_reason: stopReason,
          event_counts: finalEventCounts,
          tool_use_names: [...announcedToolNames],
        });
        continue;
      }
      if (truncatedToolUse) {
        log.warn({
          msg: 'upstream announced tool_use but never completed the frame (non-stream) — deterministic empty, not retrying',
          attempt,
          stop_reason: stopReason,
          event_counts: finalEventCounts,
          tool_use_names: [...announcedToolNames],
        });
      }
      // 重试耗尽仍空 → 503 overloaded_error(文案选择同流式路径)。
      log.warn({
        msg: 'upstream returned empty non-stream response',
        empty_attempts: emptyAttempts,
        input_tokens: contextInputTokens ?? inputTokens,
        stop_reason: stopReason,
        event_counts: finalEventCounts,
        tool_use_names: [...announcedToolNames],
        total_duration_ms: Date.now() - apiStart,
      });
      // 首次即定案时 emptyAttempts 停在 1,需显式传标志才走「压缩会话」文案。
      const emptyMessage = selectEmptyUpstreamMessage(emptyAttempts, truncatedToolUse);
      reply.status(503).send(createErrorResponse('overloaded_error', emptyMessage));
      return { emptyResponse: true, emptyAttempts };
    }

    const content: Record<string, unknown>[] = [];

    // ReasoningContent → thinking block(含 signature 供多轮回传);signature-only 也有效。
    const thinkingDetected = !!(reasoningText || reasoningSignature);
    if (thinkingDetected) {
      const thinkingBlock: Record<string, unknown> = { type: 'thinking', thinking: reasoningText };
      if (reasoningSignature) thinkingBlock.signature = reasoningSignature;
      content.push(thinkingBlock);
    }

    if (textContent) {
      content.push({ type: 'text', text: textContent });
    }

    content.push(...toolUses);

    // GPT / ergo 的不透明推理 → `redacted_thinking`,排在最后,与流式同序(见 `redactedThinkingBlock`)。
    const opaqueBlock = opaqueReasoning
      ? redactedThinkingBlock(opaqueReasoning, model, toolUses.length > 0)
      : undefined;
    if (opaqueBlock) content.push(opaqueBlock);

    const outputTokens = estimateOutputTokens(content);

    const finalInputTokens = contextInputTokens ?? inputTokens;

    const hookEvent = buildKiroUsageFinishEvent({
      model,
      inputTokens: finalInputTokens,
      outputTokens,
      inputTokensFromUpstream: contextInputTokens !== undefined,
      kiroMetering,
      eventCounts: finalEventCounts,
      logger: log,
    });
    await hookBus.runUsageFinish(hookEvent);

    const usage = buildClaudeUsagePayload({
      hookEvent,
      inputTokens: finalInputTokens,
      outputTokens,
    });

    const responseBody = {
      id: `msg_${uuidv4().replace(/-/g, '')}`,
      type: 'message',
      role: 'assistant',
      content,
      model,
      stop_reason: stopReason,
      stop_sequence: null,
      usage,
    };

    log.info({
      msg: 'non-stream completed',
      stop_reason: stopReason,
      input_tokens: finalInputTokens,
      output_tokens: outputTokens,
      tool_use_count: toolUses.length,
      thinking_detected: thinkingDetected,
      ...buildMeteringLogFields(kiroMetering, finalEventCounts),
      // 前向兼容观测:上游新增的未识别 event-type 在此显形。
      unknown_event_types: [...unknownEventTypes],
      total_duration_ms: Date.now() - apiStart,
    });

    log.debug({
      msg: 'non-stream event distribution',
      event_counts: finalEventCounts,
    });

    reply.send(responseBody);
    return { emptyResponse: false, emptyAttempts };
  }
}
