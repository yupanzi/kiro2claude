/**
 * Upstream HTTP executor for Kiro-family API calls.
 *
 * kiro2claude is a **forwarding gateway**: upstream errors are translated
 * (status code + body classification) and propagated to the downstream
 * client as-is. The gateway does NOT absorb transient failures with
 * exponential backoff — that's the downstream client's job, using the
 * HTTP-standard signals we faithfully forward (429 status, Retry-After
 * header, 503 Service Unavailable, etc.).
 *
 * ## The two retries the gateway DOES perform
 *
 * 1. Bearer token recovery. When upstream returns 401 with a body containing
 *    "The bearer token included in the request is invalid", the gateway calls
 *    `tokenManager.forceRefreshToken()` and retries the request exactly once.
 *    This is the gateway's essential responsibility — the downstream client
 *    does not have the refresh token and cannot do this itself.
 * 2. Thinking-signature recovery. When upstream returns 400 with reason
 *    `THINKING_SIGNATURE_INVALID` (a history `reasoningContent` signature is
 *    missing / corrupted / minted by another model), the gateway strips every
 *    `reasoningContent` from the body (`stripReasoningContent`) and retries
 *    exactly once, as kiro-cli's KAS engine does. The client cannot know which
 *    signature upstream accepts; the 400 arrives before any stream, so this is
 *    always pre-commit. Bodies with no reasoningContent are not retried; the
 *    strip itself is the request's `stripReasoning` hook (only conversations have one).
 *
 * All other error paths are single-attempt:
 *
 * - 2xx → return the response
 * - 400 → classify body, throw `bad_request` / `context_window_full` / `input_too_long`
 *         / `thinking_signature_invalid` (after the one strip-retry above)
 * - 401/403 → optional one-shot force-refresh (above), then throw `unauthorized`
 * - 402, or any 4xx declaring a usage-limit reason (incl. 429) → throw `quota_exhausted`
 *         (classified before the 429 branch, never retried)
 * - 429 → throw `rate_limited` with parsed Retry-After
 * - 5xx naming a model-capacity reason → throw `overloaded` (mapper returns 503)
 * - 408/other 5xx → throw `transient` with parsed Retry-After (mapper passes status through)
 * - Network error (axios throws) → throw `network` (mapper returns 502)
 *
 * Note that `overloaded` does **not** make this a retrying executor — it only
 * changes the downstream *label*; the client still owns the back-off (why
 * gateway-side retry is the wrong lever for capacity events: 踩坑「跨模型对照」). The
 * check sits in the 5xx branch rather than in `classifyErrorBody` because that
 * runs *before* the 429 branch and never sees response headers.
 *
 * ## What's different across the three call paths
 *
 * Hook-shaped fields on `RetryableRequest`:
 *
 * - `label`         — free-form string for log correlation
 * - `operation`     — everything fixed per upstream operation (`operation-request.ts`)
 * - `buildHost`     — region-dependent host
 * - `extraHeaders`  — headers that vary per request (session mode, profileArn)
 * - `body` / `encodeBody` — the request as an object, serialized once per attempt
 *                     (profileArn, CreateResponse encoding); never parsed back
 * - `stripReasoning` — retry 2's body rewrite (conversations only)
 * - `axiosConfig`   — response type (json / arraybuffer / stream) and extras
 * - `readErrorBody` — how to drain the response body into a string for
 *                     classification (streams need chunk concatenation,
 *                     buffers need `.toString()`, JSON needs `JSON.stringify`)
 *
 * ## Contract with token-manager
 *
 * Errors from `tokenManager.acquireContext()` (RefreshTokenInvalidError,
 * KiroHttpError, etc.) are propagated as-is without being wrapped in
 * `ProviderError`. The outer handler distinguishes them via
 * `instanceof ProviderError` and falls through to a generic 502.
 */

import type { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios';
import { v4 as uuidv4 } from 'uuid';

import { getLogger } from '../shared/logger.js';
import type { UpstreamOperation } from './client-profile.js';
import type { KiroCredentials } from './model/credentials.js';
import { operationRequest, RETRY_HEADERS, type RetryHeaderOptions } from './operation-request.js';
import {
  classifyErrorBody,
  isBearerTokenInvalidBody,
  matchModelCapacityReason,
  ProviderError,
} from './provider-error.js';
import type { SingleTokenManager } from './token-manager.js';

/**
 * Per-request description. Three callers (main API, stream, MCP) each
 * build one of these and hand it to `RetryExecutor.execute()`.
 */
export interface RetryableRequest<Body = unknown> {
  /** Free-form label for logs, e.g. "Stream" / "Non-stream" / "MCP". */
  label: string;
  /** The request as an object (same across attempts unless `stripReasoning` rewrites it). */
  body: Body;
  /** Selects URL path, static headers, header order and retry headers (`operation-request.ts`). */
  operation: UpstreamOperation;
  /** Headers of this operation that depend on the request (session mode, profileArn). */
  extraHeaders?(credentials: KiroCredentials): Record<string, string>;
  /** Serialize the body for one attempt (profileArn comes from that attempt's credentials). */
  encodeBody(body: Body, credentials: KiroCredentials): string;
  /** Retry 2: the body without any reasoningContent, or undefined when it carries none. */
  stripReasoning?(body: Body): Body | undefined;
  /** Extra axios config merged onto the base config (timeout, responseType, etc.). */
  axiosConfig: Partial<AxiosRequestConfig>;
  /** Drain the response body into a string for error classification. */
  readErrorBody(response: AxiosResponse): Promise<string>;
  /** Derive the `host` header value from credentials (region-dependent). */
  buildHost(credentials: KiroCredentials): string;
}

/**
 * kiro-cli 声明的最大 attempt 数。实测两条头都写 `max=3`,形态是 3 轮外层
 * × 3 次内层:**外层**换新 invocation-id、attempt 归 1,内层共用同一个 id 递增。
 * 网关这边空流重试(`stream-handler.ts`)每次重走 `execute()` = 外层;`execute()`
 * 内部的 401 force-refresh = 内层。
 */
const KIRO_MAX_ATTEMPTS = 3;

/** attempt 的截止时刻偏移(实测 = 发出时刻 + 1h),让服务端判断重试是否还值得处理。 */
const SDK_TTL_MS = 3_600_000;

/** `YYYYMMDDTHHMMSSZ`(ISO8601 basic,UTC):从 `toISOString()` 去掉 `-` `:` 与毫秒。 */
const ISO_BASIC_STRIP = /[-:]|\.\d{3}/g;

/**
 * 注入 kiro-cli 的重试头。**格式的唯一 owner**:`attempt=N; max=M` 的拼法、第 2 次
 * 起才出现的 `ttl=`、以及 `x-amzn-kiro-attempt` 的分隔符差异(`;` 无空格)全在这里,别在
 * 调用点手写字面量:同一份 wire 语法散在多处,改一处就漂移。
 *
 * ⚠ 也别放进 `operationRequest`:它每个 attempt 调一次,在那里生成 uuid 会让
 * 上游看到的每次重试都成了「attempt=1 的全新请求」。invocation-id 的生命周期属于**调用方**
 * (一次 `execute()` = 一次逻辑调用),所以它是参数而不是本函数生成的。
 *
 * 3.11.1 实测形态(`scripts/capture-kiro-cli.sh` 抓包):
 * ```
 * amz-sdk-invocation-id: <uuid>                      # 同一逻辑调用的所有 attempt 共用
 * amz-sdk-request:       attempt=1; max=3            # 首次
 * amz-sdk-request:       ttl=20260906T054900Z; attempt=2; max=3   # 第 2 次起多出 ttl
 * x-amzn-kiro-attempt:   2;max=3                     # 3.x 起的名字;2.x 叫 x-kiro-attempt
 * ```
 * 各操作带哪几个见 `RETRY_HEADERS`(`operation-request.ts`)。
 */
export function applyRetryHeaders(
  headers: Record<string, string | false>,
  invocationId: string,
  attempt: number,
  opts: RetryHeaderOptions = {},
): void {
  const max = opts.maxAttempts ?? KIRO_MAX_ATTEMPTS;
  if (opts.sdkHeaders !== false) {
    headers['amz-sdk-invocation-id'] = invocationId;
    const ttl =
      attempt > 1
        ? `ttl=${new Date(Date.now() + SDK_TTL_MS).toISOString().replace(ISO_BASIC_STRIP, '')}; `
        : '';
    headers['amz-sdk-request'] = `${ttl}attempt=${attempt}; max=${max}`;
  }
  if (opts.kiroAttemptHeader !== false) headers['x-amzn-kiro-attempt'] = `${attempt};max=${max}`;
}

export class RetryExecutor {
  private tokenManager: SingleTokenManager;
  private client: AxiosInstance;

  constructor(tokenManager: SingleTokenManager, client: AxiosInstance) {
    this.tokenManager = tokenManager;
    this.client = client;
  }

  /**
   * Execute an upstream request. Returns the successful `AxiosResponse`
   * or throws — either a `ProviderError` (HTTP-level classification) or
   * whatever the token manager threw (credentials-level failure).
   *
   * Single attempt by default. The only retries are the two in the header
   * comment: 401 bearer-invalid → `tokenManager.forceRefreshToken()` and one
   * more try; 400 `THINKING_SIGNATURE_INVALID` → strip reasoningContent and
   * one more try. Transient upstream failures (408/429/5xx) are forwarded
   * verbatim so the downstream client can apply its own HTTP-standard backoff.
   */
  async execute<Body>(req: RetryableRequest<Body>): Promise<AxiosResponse> {
    const log = getLogger();
    let forceRefreshed = false;
    let strippedReasoning = false;
    // 一次 execute() = 上游眼中的一次逻辑调用:共用 invocation-id、attempt 递增。
    const invocationId = uuidv4();
    let attempt = 0;

    while (true) {
      const ctx = await this.tokenManager.acquireContext();

      const host = req.buildHost(ctx.credentials);
      const { url, headers, transport } = operationRequest(req.operation, host, ctx.token);
      Object.assign(headers, req.extraHeaders?.(ctx.credentials));
      applyRetryHeaders(headers, invocationId, ++attempt, RETRY_HEADERS[req.operation]);
      const body = req.encodeBody(req.body, ctx.credentials);

      log.debug({ msg: 'calling Kiro API', url, type: req.label, request_body_size: body.length });
      const attemptStart = Date.now();

      let response: AxiosResponse;
      try {
        response = await this.client.post(url, body, {
          headers,
          validateStatus: () => true,
          transformRequest: [(data: unknown) => data],
          transport,
          ...req.axiosConfig,
        });
      } catch (e: unknown) {
        log.warn({
          msg: 'API request send failed',
          type: req.label,
          duration_ms: Date.now() - attemptStart,
          error: String(e),
        });
        throw new ProviderError({ kind: 'network', cause: e }, '');
      }

      const status = response.status;

      if (status >= 200 && status < 300) {
        log.info({
          msg: 'Kiro API call succeeded',
          type: req.label,
          status,
          duration_ms: Date.now() - attemptStart,
        });
        // axios 把请求体留在 config 上,响应流开着就一直占内存(500 万字符的请求约 10 MB);
        // 字节已经交给 socket,放掉不影响发送。
        response.config.data = undefined;
        return response;
      }

      // Drain body once for classification. This is the slowest path
      // but happens only on non-2xx, which is rare in steady state.
      const responseBody = await req.readErrorBody(response);

      // Body-shape classification (context_window_full / input_too_long /
      // quota_exhausted).
      const classified = classifyErrorBody(status, responseBody);
      if (classified) {
        // 签名恢复(头注释「retry 2」):剥掉全部 reasoningContent 重发一次,同一 invocation
        // 的下一个 attempt。网关自己触发的重试记 info,不记 error(日志红线)。
        if (classified.kind === 'thinking_signature_invalid' && !strippedReasoning) {
          const stripped = req.stripReasoning?.(req.body);
          if (stripped !== undefined) {
            strippedReasoning = true;
            log.info({
              msg: 'upstream rejected thinking signature, retrying without reasoningContent',
              type: req.label,
              status,
              duration_ms: Date.now() - attemptStart,
            });
            req = { ...req, body: stripped };
            continue;
          }
        }
        throw new ProviderError(classified, responseBody);
      }

      // 400 Bad Request (doesn't match a more specific kind)
      if (status === 400) {
        throw new ProviderError({ kind: 'bad_request', status: 400 }, responseBody);
      }

      // 401/403 — retry 1 (header comment): force-refresh the bearer
      // token if upstream signals it was invalidated. Downstream cannot do
      // this itself (no access to refresh token), so the gateway must.
      if (status === 401 || status === 403) {
        log.warn({
          msg: 'API request failed (credential error)',
          type: req.label,
          status,
          duration_ms: Date.now() - attemptStart,
        });

        const bearerInvalid = isBearerTokenInvalidBody(responseBody);
        if (bearerInvalid && !forceRefreshed) {
          forceRefreshed = true;
          log.info('Token may be invalidated upstream, attempting force-refresh');
          try {
            await this.tokenManager.forceRefreshToken();
            log.info('Token force-refreshed, retrying API request');
            continue;
          } catch (e) {
            log.warn({ msg: 'token force-refresh failed', error: String(e) });
          }
        }

        throw new ProviderError({ kind: 'unauthorized', status, bearerInvalid }, responseBody);
      }

      // 429 — rate limited. Forward verbatim with Retry-After so the
      // downstream client can apply HTTP-standard backoff.
      if (status === 429) {
        const retryAfterSeconds = retryAfterFromHeaders(response.headers);
        log.warn({
          msg: 'API request failed (rate limited)',
          type: req.label,
          status,
          // Logged but NOT used to re-classify: 429 is already the more specific
          // downstream signal. Present so that querying `capacity_reason` (踩坑
          // 「跨模型对照」) covers *every* shape of a capacity event — 429 is the most
          // common one, and omitting it here would silently undercount.
          capacity_reason: matchModelCapacityReason(responseBody),
          retry_after_seconds: retryAfterSeconds,
          duration_ms: Date.now() - attemptStart,
        });
        throw new ProviderError(
          { kind: 'rate_limited', status: 429, retryAfterSeconds },
          responseBody,
        );
      }

      // 408 / 5xx — transient. Forward verbatim with Retry-After (503 often
      // ships one). The mapper decides which downstream status to use:
      // 408/503/504 pass through, the rest become 502.
      if (status === 408 || (status >= 500 && status < 600)) {
        const retryAfterSeconds = retryAfterFromHeaders(response.headers);

        // A 5xx whose body *names* model-capacity shortage is not an unknown
        // failure state — it's the same condition upstream also reports as
        // 429/INSUFFICIENT_MODEL_CAPACITY. Classified separately so the mapper
        // can emit a retryable 503/`overloaded_error` instead of burying it in
        // the generic-5xx → 502 bucket.
        //
        // The 5xx scope is really a 408 carve-out: 408 already passes its status
        // through verbatim, so relabelling it `overloaded` would *lose* the
        // "request timed out" signal and gain nothing. (429 can't reach here —
        // it threw above — and must stay `rate_limited`, a strictly more
        // specific signal, if that branch ever moves.)
        const capacityReason = status === 408 ? undefined : matchModelCapacityReason(responseBody);
        log.warn({
          msg:
            capacityReason === undefined
              ? 'API request failed (transient)'
              : 'API request failed (model capacity unavailable)',
          type: req.label,
          status,
          // pino drops undefined keys, so the transient line stays unchanged.
          capacity_reason: capacityReason,
          retry_after_seconds: retryAfterSeconds,
          duration_ms: Date.now() - attemptStart,
        });
        throw new ProviderError(
          capacityReason === undefined
            ? { kind: 'transient', status, retryAfterSeconds }
            : { kind: 'overloaded', status, reason: capacityReason, retryAfterSeconds },
          responseBody,
        );
      }

      // Other 4xx — request/config problem
      if (status >= 400 && status < 500) {
        throw new ProviderError({ kind: 'bad_request', status }, responseBody);
      }

      // Unknown status (1xx/3xx leaking through). Treat as transient with
      // no Retry-After. Should be unreachable given axios's default range.
      log.warn({
        msg: 'API request failed (unknown)',
        type: req.label,
        status,
        duration_ms: Date.now() - attemptStart,
      });
      throw new ProviderError({ kind: 'transient', status }, responseBody);
    }
  }
}

// ============================================================================
// Response body drain helpers
// ============================================================================

/**
 * Read an axios response whose body is an AsyncIterable (stream mode)
 * into a UTF-8 string. Used only on error paths where the stream failed
 * before any SSE frames arrived.
 */
export async function drainStreamBody(response: AxiosResponse): Promise<string> {
  const data = response.data as AsyncIterable<Buffer> & { read?: () => unknown };
  if (data && typeof data.read === 'function') {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of data) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString('utf-8');
    } catch {
      return '';
    }
  }
  return drainBufferBody(response);
}

/** Read a Buffer or string response body into a UTF-8 string. */
export async function drainBufferBody(response: AxiosResponse): Promise<string> {
  const data = response.data;
  if (Buffer.isBuffer(data)) return data.toString('utf-8');
  if (typeof data === 'string') return data;
  return JSON.stringify(data ?? '');
}

/**
 * Parse the upstream Retry-After header. RFC 7231 allows two formats:
 * delta-seconds (e.g. "5") or HTTP-date (e.g. "Wed, 21 Oct 2026 07:28:00 GMT").
 * Returns undefined on missing/malformed input — callers must not invent a
 * value when the upstream did not provide one (synthesizing a delay risks
 * making the client wait when the upstream had already recovered).
 */
export function parseRetryAfter(raw: string | string[] | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  const asNum = Number(value);
  if (Number.isFinite(asNum)) {
    // Numeric input is unambiguous delta-seconds. Negative is malformed —
    // do not fall through to Date.parse (which would interpret "-3" as
    // an ancient calendar year and silently clamp it to 0).
    return asNum >= 0 ? Math.ceil(asNum) : undefined;
  }
  const asDate = Date.parse(value);
  if (Number.isFinite(asDate)) {
    const deltaMs = asDate - Date.now();
    return deltaMs > 0 ? Math.ceil(deltaMs / 1000) : 0;
  }
  return undefined;
}

/**
 * Upstream's wait hint, in seconds. Kiro's own `x-amzn-kiro-ratelimit-retry-after` is a millisecond
 * count and wins over the standard `Retry-After` (same precedence as KAS).
 */
export function retryAfterFromHeaders(headers: AxiosResponse['headers']): number | undefined {
  const kiroMs = headers['x-amzn-kiro-ratelimit-retry-after'];
  if (typeof kiroMs === 'string' && kiroMs.trim() !== '') {
    const ms = Number(kiroMs);
    if (Number.isFinite(ms) && ms >= 0) return Math.ceil(ms / 1000);
  }
  return parseRetryAfter(headers['retry-after']);
}
