/**
 * OpenAI 层共享非流式传输(chat + responses 共用)。
 *
 * 重试循环 + reduceKiroResponse + upstreamError/silentFailure + 计费 hook 全在
 * 这里;协议差异只有「用归约结果构建响应对象」一处,通过 `buildResponse` 回调注入。
 * usage 用原始 token(见回调实现),不经 buildClaudeUsagePayload;plugin 覆写只取缓存命中。
 */

import type { AxiosResponse } from 'axios';
import type { FastifyReply } from 'fastify';
import type { MessageHandlerResult } from '../claude/empty-capture.js';
import {
  type ReducedAttempt,
  reducedReasoning,
  reduceKiroResponse,
} from '../claude/non-stream-reduce.js';
import {
  buildKiroUsageFinishEvent,
  buildMeteringLogFields,
  canRetryZeroWorkRejection,
  type PluginUsageExtensions,
  resolveCacheReadTokens,
  resolvePluginUsageExtensions,
  selectEmptyUpstreamMessage,
  upstreamErrorWire,
} from '../claude/stream.js';
import type { ToolTextRegistry } from '../claude/tool-call-text.js';
import type { KiroRequest } from '../kiro/model/requests/kiro.js';
import type { KiroProvider } from '../kiro/provider.js';
import type { HookBus } from '../plugin-host/index.js';
import { getLogger } from '../shared/logger.js';
import { estimateOutputTokens } from '../token.js';
import { mapProviderErrorOpenAi } from './error-mapper.js';
import { createOpenAiError } from './types.js';

/** 从归约结果重建 Claude 风格 content 块(仅供输出 token 估算 + hook meta)。 */
function contentForEstimate(reduced: ReducedAttempt): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [];
  const reasoning = reducedReasoning(reduced);
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning });
  if (reduced.textContent) content.push({ type: 'text', text: reduced.textContent });
  content.push(...reduced.toolUses);
  return content;
}

export async function runOpenAiNonStream(
  provider: KiroProvider,
  kiroRequest: KiroRequest,
  model: string,
  inputTokens: number,
  thinkingEnabled: boolean,
  toolNameMap: Map<string, string>,
  hookBus: HookBus,
  reply: FastifyReply,
  emptyStreamRetries: number,
  rescueRegistry: ToolTextRegistry | undefined,
  /** 用归约结果 + 原始 token 构建协议响应体(chat.completion / response 对象)。 */
  buildResponse: (
    reduced: ReducedAttempt,
    promptTokens: number,
    completionTokens: number,
    cachedTokens: number,
    extensions: PluginUsageExtensions | undefined,
  ) => unknown,
  allowRawToolInputs?: ReadonlySet<string>,
): Promise<MessageHandlerResult> {
  const log = getLogger();
  const apiStart = Date.now();
  const maxAttempts = 1 + Math.max(0, emptyStreamRetries);
  let emptyAttempts = 0;

  const aborted = { value: false };
  reply.raw.on('close', () => {
    aborted.value = true;
  });

  for (let attempt = 1; ; attempt++) {
    let response: AxiosResponse;
    try {
      response = await provider.callApi(kiroRequest);
    } catch (e) {
      log.error({ msg: 'Kiro API non-stream call failed (openai)', attempt, error: String(e) });
      mapProviderErrorOpenAi(e, reply);
      return { emptyResponse: false, emptyAttempts };
    }

    let bodyBytes: Buffer;
    try {
      const data = response.data;
      bodyBytes = Buffer.isBuffer(data)
        ? data
        : typeof data === 'string'
          ? Buffer.from(data)
          : Buffer.from(JSON.stringify(data));
    } catch (e) {
      log.error({ msg: 'failed to read response body (openai)', error: String(e) });
      reply
        .status(502)
        .send(createOpenAiError('Service encountered an internal error.', 'api_error'));
      return { emptyResponse: false, emptyAttempts };
    }

    const reduced = reduceKiroResponse(
      { body: bodyBytes, headers: response.headers },
      model,
      thinkingEnabled,
      toolNameMap,
      rescueRegistry,
      allowRawToolInputs,
    );
    const finalInputTokens = reduced.contextInputTokens ?? inputTokens;
    // hook 与终态日志各取一次,物化一份避免重复 Object.fromEntries。
    const eventCounts = Object.fromEntries(reduced.eventCounts);

    if (reduced.upstreamError) {
      if (
        canRetryZeroWorkRejection(reduced.upstreamError, eventCounts) &&
        attempt < maxAttempts &&
        !aborted.value
      ) {
        emptyAttempts++;
        log.warn({ msg: 'openai non-stream: zero-frame rejection, retrying', attempt });
        continue;
      }
      if (reduced.kiroMetering) {
        const hookEvent = buildKiroUsageFinishEvent({
          model,
          inputTokens: finalInputTokens,
          outputTokens: 0,
          inputTokensFromUpstream: reduced.contextInputTokens !== undefined,
          kiroMetering: reduced.kiroMetering,
          eventCounts,
          logger: log,
        });
        await hookBus.runUsageFinish(hookEvent);
      }
      const { status, errorType, message } = upstreamErrorWire(reduced.upstreamError.retryable);
      log.warn({
        msg: 'openai non-stream: mid-stream error frame, surfacing error',
        downstream_status: status,
        // hook 只在 `if (kiroMetering)` 里跑 → 漏账对 plugin 不可见,日志是唯一出口。
        ...buildMeteringLogFields(reduced.kiroMetering, eventCounts),
        total_duration_ms: Date.now() - apiStart,
      });
      reply.status(status).send(createOpenAiError(message, errorType));
      return { emptyResponse: false, emptyAttempts };
    }

    if (reduced.silentFailure) {
      emptyAttempts++;
      const truncatedToolUse = reduced.stopReason === 'tool_use';
      if (attempt < maxAttempts && !aborted.value && !truncatedToolUse) {
        log.warn({ msg: 'openai non-stream: empty response, retrying', attempt });
        continue;
      }
      log.warn({ msg: 'openai non-stream: empty response', empty_attempts: emptyAttempts });
      reply
        .status(503)
        .send(
          createOpenAiError(
            selectEmptyUpstreamMessage(emptyAttempts, truncatedToolUse),
            'overloaded_error',
          ),
        );
      return { emptyResponse: true, emptyAttempts };
    }

    const outputTokens = estimateOutputTokens(contentForEstimate(reduced));

    const hookEvent = buildKiroUsageFinishEvent({
      model,
      inputTokens: finalInputTokens,
      outputTokens,
      inputTokensFromUpstream: reduced.contextInputTokens !== undefined,
      kiroMetering: reduced.kiroMetering,
      eventCounts,
      logger: log,
    });
    await hookBus.runUsageFinish(hookEvent);

    const body = buildResponse(
      reduced,
      finalInputTokens,
      outputTokens,
      resolveCacheReadTokens(hookEvent, finalInputTokens),
      resolvePluginUsageExtensions(hookEvent),
    );

    log.info({
      msg: 'openai non-stream completed',
      input_tokens: finalInputTokens,
      output_tokens: outputTokens,
      tool_use_count: reduced.toolUses.length,
      ...buildMeteringLogFields(reduced.kiroMetering, eventCounts),
      total_duration_ms: Date.now() - apiStart,
    });

    reply.send(body);
    return { emptyResponse: false, emptyAttempts };
  }
}
