/**
 * Structured provider-side error: classified **at the failure site** into a
 * tagged `ProviderError` the consumer dispatches via an exhaustive switch,
 * instead of `.includes(...)` on a flat message. A discriminated union (not
 * subclasses) so `tsc` catches a missed case when a variant is added.
 *
 * ## Variants
 *
 * - `quota_exhausted` — any 402, or another 4xx declaring a usage-limit reason
 *                        ({@link USAGE_LIMIT_REASONS}); carries the declared reason for logs
 * - `bad_request`      — generic 400 that doesn't match a more specific kind
 * - `context_window_full` — 400 with CONTENT_LENGTH_EXCEEDS_THRESHOLD
 * - `input_too_long`   — 400 with "Input is too long"
 * - `thinking_signature_invalid` — 400 with reason THINKING_SIGNATURE_INVALID (a history
 *                        `reasoningContent` signature is missing / corrupted / from another
 *                        model); the executor strips reasoningContent and retries once.
 * - `unauthorized`     — 401/403, optionally flagged as bearer invalidation
 * - `rate_limited`     — 429 specifically, kept apart from `transient` so the downstream
 *                        status is preserved; optional retryAfterSeconds
 * - `overloaded`       — 5xx whose body *names* model-capacity shortage: a **known**
 *                        failure state, split out of `transient` ({@link MODEL_CAPACITY_REASONS})
 * - `transient`        — 408/5xx returned verbatim (no retries); optional retryAfterSeconds
 * - `network`          — axios send error (no HTTP response)
 */

export type ProviderErrorKind =
  | { kind: 'quota_exhausted'; status: number; reason?: string }
  | { kind: 'bad_request'; status: number }
  | { kind: 'context_window_full'; status: number }
  | { kind: 'input_too_long'; status: number }
  | { kind: 'thinking_signature_invalid'; status: number }
  | { kind: 'unauthorized'; status: number; bearerInvalid: boolean }
  | { kind: 'rate_limited'; status: 429; retryAfterSeconds?: number }
  | {
      kind: 'overloaded';
      status: number;
      /** Narrowed to the token set so a typo at a throw site is a tsc error. */
      reason: ModelCapacityReason;
      retryAfterSeconds?: number;
    }
  | { kind: 'transient'; status: number; retryAfterSeconds?: number }
  | { kind: 'network'; cause: unknown };

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly body: string;

  constructor(kind: ProviderErrorKind, body: string, message?: string) {
    super(message ?? defaultMessage(kind, body));
    this.name = 'ProviderError';
    this.kind = kind;
    this.body = body;
  }
}

function defaultMessage(kind: ProviderErrorKind, body: string): string {
  switch (kind.kind) {
    case 'quota_exhausted':
      return `Kiro API quota exhausted (HTTP ${kind.status}): ${truncate(body)}`;
    case 'bad_request':
      return `Kiro API bad request (HTTP ${kind.status}): ${truncate(body)}`;
    case 'context_window_full':
      return `Kiro API: context window full (HTTP ${kind.status}): ${truncate(body)}`;
    case 'input_too_long':
      return `Kiro API: input too long (HTTP ${kind.status}): ${truncate(body)}`;
    case 'thinking_signature_invalid':
      return `Kiro API: thinking signature invalid (HTTP ${kind.status}): ${truncate(body)}`;
    case 'unauthorized':
      return `Kiro API unauthorized (HTTP ${kind.status}, bearerInvalid=${kind.bearerInvalid}): ${truncate(body)}`;
    case 'rate_limited':
      return `Kiro API rate limited (HTTP 429, retryAfter=${kind.retryAfterSeconds ?? 'n/a'}s): ${truncate(body)}`;
    case 'overloaded':
      return `Kiro API model capacity unavailable (HTTP ${kind.status}, reason=${kind.reason}, retryAfter=${kind.retryAfterSeconds ?? 'n/a'}s): ${truncate(body)}`;
    case 'transient':
      return `Kiro API transient failure (HTTP ${kind.status}, retryAfter=${kind.retryAfterSeconds ?? 'n/a'}s): ${truncate(body)}`;
    case 'network':
      return `Kiro API network error: ${stringifyCause(kind.cause)}`;
  }
}

function truncate(body: string, max = 512): string {
  if (body.length <= max) return body;
  return `${body.slice(0, max)}…(${body.length - max} more chars)`;
}

function stringifyCause(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return String(cause);
}

// ============================================================================
// Body inspection helpers. `classifyErrorBody` holds the status-agnostic body
// rules; capacity classification is deliberately NOT there — it is 5xx-gated and
// needs the response headers (Retry-After), so it lives in the executor's 5xx
// branch via `matchModelCapacityReason`. Add new body rules with that split in
// mind, not by widening `classifyErrorBody`.
// ============================================================================

/**
 * Classify an upstream 4xx/5xx body into a more specific kind; `undefined` lets
 * the caller fall back to a generic `bad_request` / `transient`.
 */
export function classifyErrorBody(
  status: number,
  body: string,
):
  | Extract<
      ProviderErrorKind,
      {
        kind:
          | 'context_window_full'
          | 'input_too_long'
          | 'quota_exhausted'
          | 'thinking_signature_invalid';
      }
    >
  | undefined {
  const quota = matchQuotaExhausted(status, body);
  if (quota) return { kind: 'quota_exhausted', status, reason: quota.reason };
  if (body.includes('CONTENT_LENGTH_EXCEEDS_THRESHOLD')) {
    return { kind: 'context_window_full', status };
  }
  if (body.includes('Input is too long')) {
    return { kind: 'input_too_long', status };
  }
  // 上游 reason 字段与 Anthropic 同名,message 形如「Invalid `signature` in `thinking` block」。
  if (body.includes('THINKING_SIGNATURE_INVALID')) {
    return { kind: 'thinking_signature_invalid', status };
  }
  return undefined;
}

/**
 * Upstream `reason` tokens meaning **"this account's usage limit is used up"**: the set kiro-cli's
 * KAS turns into non-retryable `UsageLimitReachedError` / `OverageLimitReachedError`, on either
 * `ServiceQuotaExceededException` (402) or `ThrottlingException` (429). Evidence: 踩坑「额度耗尽」.
 */
const USAGE_LIMIT_REASONS = [
  'MONTHLY_REQUEST_COUNT',
  'WEEKLY_REQUEST_COUNT',
  'DAILY_REQUEST_COUNT',
  'HOURLY_REQUEST_COUNT',
  'USAGE_LIMIT_REACHED',
  'OVERAGE_REQUEST_LIMIT_EXCEEDED',
] as const;

/**
 * Is this upstream error "usage limit used up"? Returns the declared reason (for the log; may be
 * `undefined` on a 402 that declared none), or `undefined` when it is not a quota error.
 *
 * - **Any 402 counts**, whatever the body says: KiroRuntimeService's only 402 is
 *   `ServiceQuotaExceededException` (reasons MONTHLY_REQUEST_COUNT / OVERAGE_REQUEST_LIMIT_EXCEEDED /
 *   CONVERSATION_LIMIT_EXCEEDED).
 * - **Other 4xx count only on a declared {@link USAGE_LIMIT_REASONS} token** — above all a 429
 *   `ThrottlingException` + MONTHLY/DAILY_REQUEST_COUNT, which would otherwise be forwarded as a
 *   retryable 429 against a limit that resets next day / month. Declared-only (no prose scan):
 *   here an over-match is the costly side, turning a retryable rate limit into a hard stop.
 *
 * ★ Do NOT unify with {@link matchModelCapacityReason}: capacity is a 5xx-gated retryable signal,
 * this is a 4xx non-retryable one, and the two have opposite over-match costs.
 */
export function matchQuotaExhausted(
  status: number,
  body: string,
): { reason: string | undefined } | undefined {
  const declared = declaredReasons(body);
  const reason = USAGE_LIMIT_REASONS.find((t) => declared.includes(t));
  if (status === 402) return { reason: reason ?? declared[0] };
  if (status >= 400 && status < 500 && reason !== undefined) return { reason };
  return undefined;
}

/** Does the response body say "bearer token invalid"? */
export function isBearerTokenInvalidBody(body: string): boolean {
  return body.includes('The bearer token included in the request is invalid');
}

/**
 * Upstream `reason` tokens that mean **"this model has no capacity right now"**.
 * Upstream reports the *same* condition in three wire shapes:
 *
 *   1. `429` + `INSUFFICIENT_MODEL_CAPACITY`  ("I am experiencing high traffic…")
 *   2. `500` + `MODEL_TEMPORARILY_UNAVAILABLE` ("Encountered unexpectedly high load…")
 *   3. a mid-stream `ThrottlingException` / `InternalServerException` frame
 *
 * (1) reaches the client as 429; (3) as 503/`overloaded_error` only when the frame
 * carries a *named* exception type in `claude/stream.ts` RETRYABLE_UPSTREAM_ERROR_CODES
 * (generic `code:"error"` still surfaces as 502, 踩坑「空流有界重试」). This set lets the
 * executor tell (2) from a genuinely unknown 5xx, which would otherwise be compressed
 * to 502/`api_error` — "the gateway broke" instead of "retry later".
 */
const MODEL_CAPACITY_REASONS = [
  'MODEL_TEMPORARILY_UNAVAILABLE',
  'INSUFFICIENT_MODEL_CAPACITY',
] as const;

/** One of the {@link MODEL_CAPACITY_REASONS} tokens, verbatim as upstream spells it. */
type ModelCapacityReason = (typeof MODEL_CAPACITY_REASONS)[number];

/**
 * Every **non-empty** `reason` the body *declares*, from `reason` and `error.reason`.
 * Both levels are collected (not `a ?? b`) so an unrecognised top-level `reason`
 * can't mask the nested one. `{"reason":""}` declares nothing; counting it would
 * suppress {@link matchModelCapacityReason}'s fallback scan.
 */
function declaredReasons(body: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return []; // non-JSON body — nothing declared.
  }
  if (typeof value !== 'object' || value === null) return [];
  const record = value as { reason?: unknown; error?: { reason?: unknown } };
  return [record.reason, record.error?.reason].filter(
    (r): r is string => typeof r === 'string' && r.length > 0,
  );
}

/**
 * The model-capacity reason token this body names, or `undefined`. A token, not a
 * boolean, so it goes straight into a structured log field (踩坑「跨模型对照」).
 *
 * ★ **Precedence is load-bearing: declared `reason` first, whole-body scan only as
 * fallback.** `includes` matches the token *anywhere* (message prose, nested
 * diagnostics, echoed request content), so scanning first would relabel a generic
 * 500 as a capacity event with a token upstream never declared. The scan stays for
 * non-JSON / unknown shapes so a wire-format change can't silently disable the relabelling.
 */
export function matchModelCapacityReason(body: string): ModelCapacityReason | undefined {
  const declared = declaredReasons(body);
  if (declared.length > 0) return MODEL_CAPACITY_REASONS.find((t) => declared.includes(t));
  return MODEL_CAPACITY_REASONS.find((t) => body.includes(t));
}
