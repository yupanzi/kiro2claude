/**
 * CreateResponse 的错误形态 → Kiro(AWS JSON)形态 `{message, reason}`。
 *
 * 这条 API 的错误体是 `{error:{message, type, param, code}}`,`code` 是小写、部分带 `kiro:` 前缀的
 * reason(如 `kiro:thinking_signature_invalid`)。在读错误体的地方换回 GAR 的写法,`provider-error.ts`
 * 的判别(签名失效 / 超窗 / 额度耗尽 / 容量不足 / bearer 失效)就只有一份。映射规则同 KAS 0.66.168。
 */

/** `code` 里与 reason 不同名的几个;其余去掉 `kiro:` 前缀转大写即是。 */
const REASON_BY_CODE: ReadonlyMap<string, string> = new Map([
  ['context_length_exceeded', 'CONTENT_LENGTH_EXCEEDS_THRESHOLD'],
  ['model_not_found', 'INVALID_MODEL_ID'],
  ['invalid_function_parameters', 'TOOL_SCHEMA_INVALID'],
  ['invalid_json', 'REQUEST_BODY_INVALID_JSON'],
  ['server_is_overloaded', 'MODEL_TEMPORARILY_UNAVAILABLE'],
  ['rate_limit_exceeded', 'USER_REQUEST_RATE_EXCEEDED'],
]);

interface UpstreamErrorObject {
  message?: unknown;
  type?: unknown;
  code?: unknown;
}

const asText = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

function reasonOf(error: UpstreamErrorObject): string | undefined {
  const code = asText(error.code);
  if (code) return REASON_BY_CODE.get(code) ?? code.replace(/^kiro:/, '').toUpperCase();
  // KAS:`model_error` 没带 code 时按模型暂时不可用处理
  return error.type === 'model_error' ? 'MODEL_TEMPORARILY_UNAVAILABLE' : undefined;
}

/** 非 2xx 响应体归一化;不是这条 API 的错误体(AWS 形态 / HTML / 空)原样返回。 */
export function normalizeCreateResponseError(status: number, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (!error || typeof error !== 'object') return body;
  const e = error as UpstreamErrorObject;
  const reason = status === 413 ? 'CONTENT_LENGTH_EXCEEDS_THRESHOLD' : reasonOf(e);
  return JSON.stringify({ message: asText(e.message) ?? '', ...(reason ? { reason } : {}) });
}

/**
 * 流内错误(`error` / `response.failed`)→ GAR exception 帧的类型名与载荷。类型名决定下游可否重试
 * (`RETRYABLE_UPSTREAM_ERROR_CODES`),按 KAS 的推断:限流 → Throttling,过载 → ServiceUnavailable,
 * 说不清的算内部错误。
 */
export function streamErrorToException(error: unknown): { exceptionType: string; payload: string } {
  const e: UpstreamErrorObject = error && typeof error === 'object' ? error : {};
  const reason = reasonOf(e);
  return {
    exceptionType: exceptionTypeOf(asText(e.type)?.toLowerCase(), asText(e.code)),
    payload: JSON.stringify({ message: asText(e.message) ?? '', ...(reason ? { reason } : {}) }),
  };
}

function exceptionTypeOf(type: string | undefined, code: string | undefined): string {
  if (type === 'too_many_requests' || code === 'rate_limit_exceeded') return 'ThrottlingException';
  if (type === 'insufficient_quota' || code === 'credit_balance_exhausted') {
    return 'ServiceQuotaExceededException';
  }
  if (code === 'access_denied') return 'AccessDeniedException';
  if (
    type === 'invalid_request' ||
    type === 'not_found' ||
    code === 'context_length_exceeded' ||
    code === 'model_not_found'
  ) {
    return 'ValidationException';
  }
  if (code === 'server_is_overloaded') return 'ServiceUnavailableException';
  return 'InternalServerException';
}
