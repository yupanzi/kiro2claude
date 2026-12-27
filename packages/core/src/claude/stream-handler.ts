/**
 * SSE stream request handler: provider stream call, deferred SSE header emission, ping +
 * client-disconnect tracking, frame decode loop.
 *
 * ## Deferred commit
 *
 * HTTP 200 + SSE headers are NOT sent up front. Initial events are buffered; `commit` (write
 * headers, flush the buffer, start pinging) happens on the first real content frame or when
 * `STREAM_COMMIT_TIMEOUT_MS` fires, whichever comes first. A fully empty stream was never
 * committed, so it gets a real `503 overloaded_error` (like non-stream) instead of an in-band
 * `error` event only retry-aware clients act on. Time-to-first-byte is unchanged.
 *
 * ## Pre-commit bounded retry on empty streams
 *
 * While uncommitted (no bytes on the wire) an empty stream is discarded and the call re-issued,
 * up to `emptyStreamRetries` times, absorbing transient empty-200 streams. A deterministic empty
 * still ends in 503 / in-band `overloaded_error`. A committed attempt is never retried.
 * See `Config.emptyStreamRetries`.
 *
 * Responsibilities:
 *   1. Track client-close before any await, so a pre-commit disconnect is noticed.
 *   2. `provider.callApiStream`; errors via `mapProviderError` (still pre-commit → real status).
 *   3. Buffer initial events; `commit` writes SSE headers (incl. x-request-id), flushes the
 *      buffer, starts the 25s ping.
 *   4. Decode chunks, convert frames via `StreamContext`; write to `reply.raw` once committed.
 *   5. At end: empty + uncommitted → retry while budget remains, else a real 503; empty +
 *      committed (timeout path) → in-band `overloaded_error`; otherwise `generateFinalEvents()`
 *      (runs the usage-finish hook exactly once) then end the socket.
 */

import type { AxiosResponse } from 'axios';
import type { FastifyReply } from 'fastify';
import { eventFromFrame } from '../kiro/model/events/base.js';
import type { KiroRequest } from '../kiro/model/requests/kiro.js';
import { createUpstreamDecoder } from '../kiro/parser/upstream-decoder.js';
import type { KiroProvider } from '../kiro/provider.js';
import type { HookBus } from '../plugin-host/index.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import { getRequestContext } from '../shared/request-context.js';
import type { MessageHandlerResult } from './empty-capture.js';
import { mapProviderError } from './error-mapper.js';
import {
  awaitDrain,
  buildMeteringLogFields,
  canRetryZeroWorkRejection,
  createSseErrorEvent,
  type SseEvent,
  StreamContext,
  safeEnd,
  safeWrite,
  selectEmptyUpstreamMessage,
  sseEventToString,
  upstreamErrorWire,
} from './stream.js';
import type { ToolTextRegistry } from './tool-call-text.js';

/**
 * SSE keep-alive ping interval. Clients and proxies commonly drop idle connections after
 * 30-60s; 25s leaves margin without bloating the wire.
 */
const PING_INTERVAL_MS = 25_000;

/**
 * Keepalive safety net for deferred commit. A slow first token would leave the connection
 * header-less and ping-less, risking a proxy idle timeout; so after this window we commit anyway
 * and give up the real-503 option (a later-empty stream falls back to an in-band error event).
 * Below the ~30s shortest common idle timeout.
 */
const STREAM_COMMIT_TIMEOUT_MS = 15_000;

/**
 * Idle deadline for the post-disconnect upstream drain. We keep reading for the tail `Metering`
 * frame but must not pin the socket for the 720s axios timeout (exhausts the pool under repeated
 * disconnects). Re-armed on every chunk: an upstream still producing may finish, one that stalls
 * this long has its socket destroyed.
 */
const POST_DISCONNECT_DRAIN_IDLE_MS = 15_000;

function createPingSse(): string {
  return 'event: ping\ndata: {"type": "ping"}\n\n';
}

/**
 * Handle a streaming `/claude/v1/messages` request.
 *
 * `emptyStreamRetries`: pre-commit 空流时对同一请求最多重发的次数(`Config.emptyStreamRetries`);
 * 返回值标记最终是否为空,供上层诊断抓包。
 * `rescueRegistry`: 泄漏工具调用救援的注册表,undefined = 关闭(`Config.toolCallTextRescue`)。
 */
export async function handleStreamRequest(
  provider: KiroProvider,
  kiroRequest: KiroRequest,
  model: string,
  inputTokens: number,
  thinkingEnabled: boolean,
  toolNameMap: Map<string, string>,
  hookBus: HookBus,
  reply: FastifyReply,
  emptyStreamRetries = 0,
  rescueRegistry?: ToolTextRegistry,
  abortUpstreamOnDisconnect = false,
): Promise<MessageHandlerResult> {
  const log = getLogger();
  const apiStart = Date.now();

  // Client-disconnect tracking, registered BEFORE the first upstream await so a pre-commit
  // disconnect is noticed and we never write to a dead socket.
  const aborted = { value: false };
  // abortUpstreamOnDisconnect 开启时,断连即经 signal 取消上游请求(停止生成与计费);
  // 默认不触发,drain 到 EOF 如实计费。
  const upstreamAbort = new AbortController();
  let pingInterval: ReturnType<typeof setInterval> | undefined;
  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  let drainGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let committed = false;
  // The upstream Readable + whether we are still draining it (bounds the post-disconnect drain).
  let upstreamData: { destroy?: (err?: Error) => void } | undefined;
  let draining = false;
  // Set when *we* destroyed the upstream socket on drain-grace expiry: the resulting
  // ERR_STREAM_PREMATURE_CLOSE is expected, not an upstream fault, and must not log at error.
  let graceDestroyed = false;
  // 记下 `aborted` 首次置位的来源:客户端真的走了 vs 写失败(网关侧故障),归因不同。
  let disconnectSource: 'client_close' | 'write_failed' | undefined;

  // (Re-)arm the post-disconnect drain idle deadline; see POST_DISCONNECT_DRAIN_IDLE_MS.
  const armDrainGrace = (): void => {
    if (!draining || !upstreamData) return;
    if (drainGraceTimer) clearTimeout(drainGraceTimer);
    drainGraceTimer = setTimeout(() => {
      log.warn({ msg: 'sse upstream drain grace expired after disconnect — destroying socket' });
      graceDestroyed = true;
      // 自伤归因:socket 是我们 destroy 的,别把残缺 tool_use 记成上游截断
      // (见 StreamContext.gatewayTruncatedUpstream)。
      ctx.gatewayTruncatedUpstream = true;
      try {
        upstreamData?.destroy?.();
      } catch {
        /* already destroyed */
      }
    }, POST_DISCONNECT_DRAIN_IDLE_MS);
    drainGraceTimer.unref();
  };

  reply.raw.on('close', () => {
    if (!aborted.value && committed) {
      log.info({ msg: 'sse client disconnected' });
    }
    disconnectSource ??= 'client_close';
    aborted.value = true;
    if (pingInterval) clearInterval(pingInterval);
    if (commitTimer) clearTimeout(commitTimer);
    if (abortUpstreamOnDisconnect) {
      // 主动取消上游:省下断连点之后的 credit;代价是拿不到尾帧 Metering,记账偏低。
      // 见 Config.abortUpstreamOnDisconnect。
      upstreamAbort.abort();
      // 同上:abort 掐断的 tool_use 不是上游故障。
      ctx.gatewayTruncatedUpstream = true;
    } else {
      // 默认:drain 到 EOF 拿 Metering 如实计费,但以 drain grace 封顶。
      armDrainGrace();
    }
  });

  const sseHeaders: Record<string, string> = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  };
  const reqCtx = getRequestContext();
  if (reqCtx) {
    sseHeaders['x-request-id'] = reqCtx.reqId;
  }

  // Per-attempt state, reassigned each retry; the `commit`/`hasContent` closures bind to these
  // `let`s so they always see the current attempt.
  let ctx: StreamContext = new StreamContext(
    model,
    inputTokens,
    thinkingEnabled,
    toolNameMap,
    hookBus,
    rescueRegistry,
  );
  let buffered: SseEvent[] = [];
  let streamStart = apiStart;

  // 本地别名;唯一定义点是 `StreamContext.hasContent()`,别在 transport 里再内联一份。
  const hasContent = (): boolean => ctx.hasContent();

  // Idempotent; no-op once the client is gone. Nothing touches reply.raw before commit — that is
  // what allows a real 503 for an empty stream and makes pre-commit retry safe.
  const commit = (): void => {
    if (committed || aborted.value) return;
    committed = true;
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = undefined;
    }
    reply.raw.writeHead(200, sseHeaders);
    for (const event of buffered) {
      if (!safeWrite(reply.raw, sseEventToString(event))) {
        disconnectSource ??= 'write_failed';
        aborted.value = true;
        break;
      }
    }
    buffered.length = 0;
    pingInterval = setInterval(() => {
      if (!safeWrite(reply.raw, createPingSse())) {
        if (pingInterval) clearInterval(pingInterval);
        disconnectSource ??= 'write_failed';
        aborted.value = true;
      }
    }, PING_INTERVAL_MS);
  };

  const maxAttempts = 1 + Math.max(0, emptyStreamRetries);
  let emptyAttempts = 0;
  // 空流已判定为确定性(截断 tool_use):不耗重试预算,emptyAttempts 停在 1,需显式标志选文案。
  let deterministicEmpty = false;

  // Pre-commit bounded retry loop; each attempt has a fresh StreamContext/decoder/buffer. Loop again
  // only if empty AND never committed AND client still here AND retries remain.
  for (let attempt = 1; ; attempt++) {
    if (aborted.value) break;

    let response: AxiosResponse;
    try {
      response = await provider.callApiStream(kiroRequest, upstreamAbort.signal);
    } catch (e) {
      if (aborted.value && abortUpstreamOnDisconnect) {
        // 主动 abort 导致的取消是预期内的:不写已断的 reply、不当错误上报。
        log.info({ msg: 'upstream stream call aborted on client disconnect', attempt });
        return { emptyResponse: false, emptyAttempts };
      }
      // A throw is a real upstream failure already classified by retry-executor: forward it
      // verbatim (honours Retry-After). The empty-stream retry is ONLY for 200 streams with zero
      // content frames, which never throw.
      log.error({
        msg: 'Kiro API stream call failed',
        attempt,
        duration_ms: Date.now() - apiStart,
        error: String(e),
      });
      mapProviderError(e, reply);
      return { emptyResponse: false, emptyAttempts };
    }
    log.info({ msg: 'Kiro API stream connected', attempt, duration_ms: Date.now() - apiStart });

    // Initial events are BUFFERED and flushed at commit time.
    ctx = new StreamContext(
      model,
      inputTokens,
      thinkingEnabled,
      toolNameMap,
      hookBus,
      rescueRegistry,
    );
    buffered = ctx.generateInitialEvents();
    upstreamData = undefined;
    draining = false;

    // (Re-)arm the keepalive safety net (STREAM_COMMIT_TIMEOUT_MS).
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(() => {
      if (!committed && !aborted.value) {
        log.info({ msg: 'stream commit timeout — committing before any content', attempt });
        commit();
      }
    }, STREAM_COMMIT_TIMEOUT_MS);

    const decoder = createUpstreamDecoder(response);
    streamStart = Date.now();

    // Even after the client disconnects we keep DRAINING to EOF: the tail `Metering` frame
    // (billed credit) arrives last, and breaking early records zero credit for a billed request.
    // Always feed/decode/`processKiroEvent`; only WRITE while connected and committed.
    try {
      const stream = response.data as AsyncIterable<Buffer>;
      upstreamData = response.data as { destroy?: (err?: Error) => void };
      draining = true;
      for await (const chunk of stream) {
        if (aborted.value) armDrainGrace();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          decoder.feed(buf);
        } catch (e) {
          log.warn({ msg: 'buffer overflow in decoder', error: String(e) });
          ctx.recordStreamReadError(e);
        }

        for (const result of decoder.drainAll()) {
          if (!('frame' in result)) {
            log.warn({ msg: 'event decode failed', error: String(result.error) });
            ctx.recordStreamReadError(result.error);
            continue;
          }

          let sseEvents: SseEvent[];
          try {
            const event = eventFromFrame(result.frame);
            sseEvents = ctx.processKiroEvent(event);
          } catch (e) {
            // Keep draining for metering, but never report dropped content as success.
            ctx.recordStreamReadError(e);
            continue;
          }

          for (const sseEvent of sseEvents) {
            if (committed) {
              if (!aborted.value && !safeWrite(reply.raw, sseEventToString(sseEvent))) {
                disconnectSource ??= 'write_failed';
                aborted.value = true;
              }
            } else {
              buffered.push(sseEvent);
            }
          }

          // 客户端读得慢时等它跟上,**不要**把「缓冲满」当断连(见 safeWrite 红线)。暂停读循环
          // 即对上游施加背压(否则无界缓冲);awaitDrain 自带超时兜底。
          if (committed && !aborted.value) await awaitDrain(reply.raw);

          // Commit on the first real content; buffered events flush in order.
          if (!committed && !aborted.value && hasContent() && !ctx.getPendingUpstreamError()) {
            commit();
          }
        }
      }
      if (!ctx.getPendingUpstreamError()?.bodyReadFailed) decoder.assertComplete();
    } catch (e) {
      if (aborted.value && abortUpstreamOnDisconnect) {
        log.info({ msg: 'upstream stream aborted on client disconnect (credit saved)' });
      } else if (graceDestroyed) {
        // 我们自己 destroy 的 socket:与 grace 到期那条 warn 是同一事件,不记 error。
        log.info({ msg: 'upstream stream closed after drain grace expired', error: String(e) });
      } else {
        log.error({ msg: 'error reading response stream', error: String(e) });
        ctx.recordStreamReadError(e);
      }
    } finally {
      draining = false;
    }

    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = undefined;
    }

    // Billable content, or a deterministic terminal (max_tokens / context-window-exceeded /
    // 截断 tool_use) that retrying cannot fix → stop. Only transient empties are re-issued
    // (mirrors the non-stream silentFailure exclusions).
    const attemptStop = ctx.stateManager.getStopReason();
    // 宣告了 tool_use 却从未 isComplete = 内容绑定的**确定性**失败:重发同样截断(恢复率 0),
    // 不耗重试预算。`!hasContent()` 是必要守卫——有内容的截断由终结段改判 max_tokens。
    // 问 ctx 的事实、别问 `attemptStop === 'tool_use'`(那只是终态兜底的巧合)。
    const truncatedToolUse = !hasContent() && ctx.hasIncompleteToolUse();
    // 显式 Error/Exception 帧:上游**已开工**才是确定性终止;零帧拒绝(event_counts 只有
    // `Exception:1`)无 credit 可烧、重发几乎必然恢复。判据用 sawBillableWork 而**不是**
    // hasContent()(GPT 加密 reasoning 会让 hasContent() 谎报为空)。
    const pendingError = ctx.getPendingUpstreamError();
    const deterministicUpstreamError =
      pendingError && !canRetryZeroWorkRejection(pendingError, ctx.getEventCounts());
    if (
      hasContent() ||
      attemptStop === 'max_tokens' ||
      attemptStop === 'model_context_window_exceeded' ||
      truncatedToolUse ||
      deterministicUpstreamError
    ) {
      if (truncatedToolUse) {
        emptyAttempts++;
        deterministicEmpty = true;
        log.warn({
          msg: 'upstream announced tool_use but never completed the frame — deterministic empty, not retrying',
          attempt,
          stop_reason: attemptStop,
          event_counts: ctx.getEventCounts(),
          tool_use_names: [...ctx.seenToolUseNames],
        });
      }
      break;
    }

    // Empty attempt. A committed-then-empty attempt cannot be retried; falls through to in-band.
    emptyAttempts++;
    if (committed || aborted.value || attempt >= maxAttempts) break;
    log.warn({
      msg: 'upstream returned empty stream, retrying',
      attempt,
      remaining: maxAttempts - attempt,
      // 有值 = 「上游零帧拒绝」而非纯空流,成因不同,分开统计。
      upstream_error: ctx.getPendingUpstreamError(),
      // 落到这里的是纯零帧流;完整的空参数 tool_use 已算内容,不会到这。工具名便于定位。
      stop_reason: attemptStop,
      event_counts: ctx.getEventCounts(),
      tool_use_names: [...ctx.seenToolUseNames],
    });
  }

  if (pingInterval) clearInterval(pingInterval);
  if (commitTimer) clearTimeout(commitTimer);
  if (drainGraceTimer) clearTimeout(drainGraceTimer);

  // Silent failure: a 200 OK stream with zero content (`!hasContent`), mirroring non-stream.
  // Partial content then silence has already committed and ends as a normal message_stop.
  const terminalStop = ctx.stateManager.getStopReason();
  const silentFailure =
    !hasContent() &&
    terminalStop !== 'max_tokens' &&
    terminalStop !== 'model_context_window_exceeded';

  // 物化一次:metering_lost 与 event_counts 取同一份快照才自洽。
  const finalEventCounts = ctx.getEventCounts();

  const logFields = {
    // 失败模式与 model 强相关;放在这一行,统计不必跨行按 reqId join。
    model,
    output_tokens: ctx.outputTokens,
    input_tokens: ctx.contextInputTokens ?? ctx.inputTokens,
    stop_reason: ctx.stateManager.getStopReason(),
    thinking_detected: ctx.thinkingExtracted,
    // 构造见 buildMeteringLogFields。`metering_lost`(付了钱且账目丢了)与 drained_after_disconnect
    // (付了钱但客户端不要了)**口径不同**,对 abortUpstreamOnDisconnect 的反应恰好相反。
    ...buildMeteringLogFields(ctx.kiroMeteringRaw, finalEventCounts),
    committed,
    aborted: aborted.value,
    // 'client_close' = 客户端真的走了;'write_failed' = 写 socket 失败(见 safeWrite)。别只看 aborted。
    disconnect_source: disconnectSource,
    // 断连成本观测:客户端已断开但网关 drain 到 EOF、仍被全额计费(Kiro 对 TCP 断开会停止生成,
    // drain 维持了连接)。开启 abortUpstreamOnDisconnect 可消除。
    drained_after_disconnect: aborted.value && !abortUpstreamOnDisconnect && ctx.outputTokens > 0,
    empty_attempts: emptyAttempts,
    // 空流诊断:区分「纯零帧」与「空壳 tool_use 截断」;工具名定位具体调用点。
    event_counts: finalEventCounts,
    tool_use_names: [...ctx.seenToolUseNames],
    // 前向兼容观测:上游新增的未识别 event-type 在此显形。
    unknown_event_types: [...ctx.unknownEventTypes],
    stream_duration_ms: Date.now() - streamStart,
    total_duration_ms: Date.now() - apiStart,
  };

  // Mid-stream upstream Error/Exception frame: surface it explicitly, not a clean message_stop.
  // Takes precedence over the empty path. Retryable → 503/overloaded_error; fatal → 502/api_error.
  // Client message is neutral; raw code/message was logged at the Error/Exception case (leak rule).
  const upstreamError = ctx.getPendingUpstreamError();
  if (upstreamError) {
    const { status, errorType, message } = upstreamErrorWire(upstreamError.retryable);
    // Redacted reasoning can consume credit without triggering commit: still bill captured metering.
    const finalEvents =
      committed || ctx.kiroMeteringRaw ? await ctx.generateFinalEvents(false) : [];
    if (!committed) {
      if (!aborted.value) {
        log.warn({
          msg: 'upstream sent mid-stream error frame, sending status',
          upstream_error: upstreamError,
          downstream_status: status,
          ...logFields,
        });
        reply.status(status).send(createErrorResponse(errorType, message));
        return { emptyResponse: false, emptyAttempts };
      }
      log.info({ msg: 'client disconnected before mid-stream error surfaced', ...logFields });
      return { emptyResponse: false, emptyAttempts };
    }
    // Committed → terminal in-band `error` event. `generateFinalEvents(false)` runs the usage-finish
    // hook and closes open blocks but suppresses message_delta/message_stop, so all are safe to forward.
    log.warn({
      msg: 'upstream sent mid-stream error frame after commit, in-band error',
      upstream_error: upstreamError,
      downstream_status: status,
      ...logFields,
    });
    if (!aborted.value) {
      for (const ev of finalEvents) {
        if (!safeWrite(reply.raw, sseEventToString(ev))) break;
      }
      safeWrite(reply.raw, sseEventToString(createSseErrorEvent(errorType, message)));
    }
    safeEnd(reply.raw);
    return { emptyResponse: false, emptyAttempts };
  }

  if (silentFailure) {
    // 文案选择见 selectEmptyUpstreamMessage;deterministicEmpty 让首次即定案也走「压缩会话」文案。
    const emptyMessage = selectEmptyUpstreamMessage(emptyAttempts, deterministicEmpty);

    // No billable content → no usage-finish hook (same as non-stream).
    if (!committed) {
      if (!aborted.value) {
        // A real 503 the SDK's HTTP retry acts on, not an in-band event.
        log.warn({ msg: 'upstream returned empty stream, sending 503', ...logFields });
        reply.status(503).send(createErrorResponse('overloaded_error', emptyMessage));
        return { emptyResponse: true, emptyAttempts };
      }
      log.info({ msg: 'sse client disconnected before any content', ...logFields });
      return { emptyResponse: false, emptyAttempts };
    }

    // Committed via the keepalive timeout, then empty → in-band error event.
    log.warn({ msg: 'upstream returned empty stream after commit, in-band error', ...logFields });
    if (!aborted.value) {
      safeWrite(reply.raw, sseEventToString(createSseErrorEvent('overloaded_error', emptyMessage)));
    }
    safeEnd(reply.raw);
    return { emptyResponse: true, emptyAttempts };
  }

  // Billable content: run the usage-finish hook EXACTLY ONCE, even after a disconnect (bills the
  // drained credit). Empty max_tokens/context-window terminals still need their SSE envelope committed.
  if (!committed && !aborted.value) commit();
  const finalEvents = await ctx.generateFinalEvents();
  if (pingInterval) clearInterval(pingInterval);

  if (committed && !aborted.value) {
    for (const event of finalEvents) {
      if (!safeWrite(reply.raw, sseEventToString(event))) break;
    }
  }

  // logFields 的 stop_reason 是终结段之前的快照;generateFinalEvents 可能改判 max_tokens,
  // 日志记 wire 上真正发出的那个。
  log.info({
    msg: 'stream completed',
    ...logFields,
    stop_reason: ctx.stateManager.getStopReason(),
  });

  if (committed) {
    safeEnd(reply.raw);
  }
  return { emptyResponse: false, emptyAttempts };
}
