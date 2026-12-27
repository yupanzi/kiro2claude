/**
 * Upstream HTTP executor for Kiro-family API calls.
 *
 * The gateway forwards upstream errors (status + body classification) to the
 * client as-is and does NOT absorb transient failures with backoff: that's the
 * client's job, using the forwarded HTTP signals (429, Retry-After, 503, ...).
 *
 * ## The two retries the gateway DOES perform (each exactly once)
 *
 * 1. Bearer token recovery: 401 whose body says "The bearer token included in
 *    the request is invalid" → `tokenManager.forceRefreshToken()` and retry.
 *    The client has no refresh token, so only the gateway can do this.
 * 2. Thinking-signature recovery: 400 `THINKING_SIGNATURE_INVALID` (a history
 *    `reasoningContent` signature is missing / corrupted / minted by another
 *    model) → strip every `reasoningContent` and retry, as kiro-cli's KAS does.
 *    The client cannot know which signature upstream accepts; the 400 arrives
 *    before any stream, so this is always pre-commit. Bodies with no
 *    reasoningContent are not retried; the strip is the request's
 *    `stripReasoning` hook (conversations only).
 *
 * All other paths are single-attempt:
 *
 * - 2xx → return the response
 * - 400 → classify body: `bad_request` / `context_window_full` / `input_too_long`
 *         / `thinking_signature_invalid` (after retry 2)
 * - 401/403 → optional retry 1, then `unauthorized`
 * - 402, or any 4xx declaring a usage-limit reason (incl. 429) → `quota_exhausted`
 *         (classified before the 429 branch, never retried)
 * - 429 → `rate_limited` with parsed Retry-After
 * - 5xx naming a model-capacity reason → `overloaded` (mapper returns 503)
 * - 408/other 5xx → `transient` with parsed Retry-After (mapper passes status through)
 * - Network error (axios throws) → `network` (mapper returns 502)
 *
 * `overloaded` only changes the downstream *label*; the client still owns the
 * back-off (踩坑「跨模型对照」). The check sits in the 5xx branch, not in
 * `classifyErrorBody`, because that runs *before* the 429 branch and never
 * sees response headers.
 *
 * Per-call-path differences are the hooks on `RetryableRequest`.
 *
 * ## Contract with token-manager
 *
 * Errors from `tokenManager.acquireContext()` (RefreshTokenInvalidError,
 * KiroHttpError, ...) propagate unwrapped; the outer handler tells them apart
 * via `instanceof ProviderError` and falls through to a generic 502.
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

/** Per-request description handed to `RetryExecutor.execute()`. */
export interface RetryableRequest<Body = unknown> {
  /** Free-form label for logs, e.g. "Stream" / "Non-stream" / "MCP". */
  label: string;
  /** The request as an object (same across attempts unless `stripReasoning` rewrites it). */
  body: Body;
  /** Selects URL path, static headers, header order and retry headers (`operation-request.ts`). */
  operation: UpstreamOperation;
  /** Headers of this operation that depend on the request (session mode, profileArn). */
  extraHeaders?(credentials: KiroCredentials): Record<string, string>;
  /** Serialize the body for one attempt (profileArn comes from that attempt's credentials); never parsed back. */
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
 * kiro-cli 声明的最大 attempt 数:两条头都写 `max=3`,形态是 3 轮外层 × 3 次内层。
 * 外层换新 invocation-id、attempt 归 1,内层共用同一个 id 递增。网关的空流重试
 * (`stream-handler.ts`)每次重走 `execute()` = 外层;`execute()` 内部的 401 force-refresh = 内层。
 */
const KIRO_MAX_ATTEMPTS = 3;

/** attempt 的截止时刻 = 发出时刻 + 1h,让服务端判断重试是否还值得处理。 */
const SDK_TTL_MS = 3_600_000;

/** `YYYYMMDDTHHMMSSZ`(ISO8601 basic,UTC):从 `toISOString()` 去掉 `-` `:` 与毫秒。 */
const ISO_BASIC_STRIP = /[-:]|\.\d{3}/g;

/**
 * 注入 kiro-cli 的重试头。**格式的唯一 owner**:`attempt=N; max=M` 的拼法、第 2 次起才出现的
 * `ttl=`、`x-amzn-kiro-attempt` 的分隔符差异(`;` 无空格)全在这里,别在调用点手写字面量(散在多处会漂移)。
 *
 * 也别放进 `operationRequest`:它每个 attempt 调一次,在那里生成 uuid 会让每次重试都成了
 * 「attempt=1 的全新请求」。invocation-id 属于调用方(一次 `execute()` = 一次逻辑调用),所以是参数。
 *
 * 形态(`scripts/capture-kiro-cli.sh` 抓包):
 * ```
 * amz-sdk-invocation-id: <uuid>                      # 同一逻辑调用的所有 attempt 共用
 * amz-sdk-request:       attempt=1; max=3            # 首次
 * amz-sdk-request:       ttl=<YYYYMMDDTHHMMSSZ>; attempt=2; max=3   # 第 2 次起多出 ttl
 * x-amzn-kiro-attempt:   2;max=3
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
   * Returns the 2xx `AxiosResponse` or throws a `ProviderError` (HTTP-level)
   * or whatever the token manager threw (credentials-level). Single attempt
   * apart from the two retries in the header comment.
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
        // 字节已交给 socket,放掉不影响发送。
        response.config.data = undefined;
        return response;
      }

      // Drain body once for classification (non-2xx only).
      const responseBody = await req.readErrorBody(response);

      // Body-shape classification (context_window_full / input_too_long / quota_exhausted / ...).
      const classified = classifyErrorBody(status, responseBody);
      if (classified) {
        // retry 2(头注释):剥掉全部 reasoningContent,以同一 invocation 的下一个 attempt 重发。
        // 网关自己触发的重试记 info,不记 error(日志红线)。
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

      // 401/403 — retry 1 (header comment) when upstream says the bearer token is invalid.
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

      // 429 — forwarded with Retry-After; the client owns the backoff.
      if (status === 429) {
        const retryAfterSeconds = retryAfterFromHeaders(response.headers);
        log.warn({
          msg: 'API request failed (rate limited)',
          type: req.label,
          status,
          // Logged, NOT used to re-classify (429 is already the more specific signal):
          // `capacity_reason` queries (踩坑「跨模型对照」) must cover every shape of a
          // capacity event, and 429 is the most common one.
          capacity_reason: matchModelCapacityReason(responseBody),
          retry_after_seconds: retryAfterSeconds,
          duration_ms: Date.now() - attemptStart,
        });
        throw new ProviderError(
          { kind: 'rate_limited', status: 429, retryAfterSeconds },
          responseBody,
        );
      }

      // 408 / 5xx — transient, forwarded with Retry-After. The mapper picks the
      // downstream status: 408/503/504 pass through, the rest become 502.
      if (status === 408 || (status >= 500 && status < 600)) {
        const retryAfterSeconds = retryAfterFromHeaders(response.headers);

        // A 5xx whose body *names* model-capacity shortage is the condition upstream
        // also reports as 429/INSUFFICIENT_MODEL_CAPACITY: classified separately so
        // the mapper emits a retryable 503/`overloaded_error` instead of generic 5xx → 502.
        // 408 is excluded: it already passes through verbatim, and relabelling it would
        // lose the "request timed out" signal. (429 never reaches here; if that branch
        // moves it must stay `rate_limited`, the more specific signal.)
        const capacityReason = status === 408 ? undefined : matchModelCapacityReason(responseBody);
        log.warn({
          msg:
            capacityReason === undefined
              ? 'API request failed (transient)'
              : 'API request failed (model capacity unavailable)',
          type: req.label,
          status,
          // pino drops undefined keys.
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

      // Unknown status (1xx/3xx leaking through): transient, no Retry-After.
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
 * Read a stream-mode (AsyncIterable) axios response body into a UTF-8 string.
 * Error paths only, before any SSE frame arrived.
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
 * Parse the upstream Retry-After header (RFC 7231: delta-seconds or HTTP-date).
 * Returns undefined on missing/malformed input — never invent a value: a
 * synthesized delay can make the client wait after upstream has recovered.
 */
export function parseRetryAfter(raw: string | string[] | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  const asNum = Number(value);
  if (Number.isFinite(asNum)) {
    // Numeric = delta-seconds. Negative is malformed: don't fall through to
    // Date.parse, which reads "-3" as an ancient year and clamps it to 0.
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
