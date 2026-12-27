/**
 * `Retry-After` extraction for the token-refresh / GetUsageLimits error paths (`KiroHttpError`).
 * Conversation errors use `RetryExecutor`'s `parseRetryAfter` + `classifyProviderError` instead.
 */

/**
 * Extract `Retry-After` from axios / fetch `Headers` / plain-object headers.
 * Returned verbatim (delta-seconds or HTTP-date, unvalidated) for passthrough;
 * `undefined` when missing or empty.
 */
export function extractRetryAfter(headers: unknown): string | undefined {
  if (!headers) return undefined;

  // fetch-style Headers interface
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const v = (headers as { get(name: string): string | null }).get('retry-after');
    return v && v.length > 0 ? v : undefined;
  }

  // Plain object — try a few capitalisations.
  if (typeof headers === 'object') {
    const h = headers as Record<string, unknown>;
    for (const key of ['retry-after', 'Retry-After', 'RETRY-AFTER']) {
      const v = h[key];
      if (typeof v === 'string' && v.length > 0) return v;
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
  }

  return undefined;
}
