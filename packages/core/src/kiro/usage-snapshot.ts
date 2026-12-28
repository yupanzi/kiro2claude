/**
 * 'usage-limits' capability 的实现:把上游 GetUsageLimits 归纳成插件契约的 `UsageSnapshot`。
 *
 * - **本人的额度**:取第一项不是 `POOLED` 的 breakdown。共享额度池的席位第一项是 `NON_POOLED`、没有
 *   usageLimit → limit 0;`POOLED` 那项是整个池的总额,拿它当本人额度,每个人都会按全池去比。
 * - **订阅种类**:只认上游的字段,不猜价格(定价是定价插件的事)。席位 SKU `KIRO_POOLING_SEAT` 或出现
 *   `POOLED` 项 → pooled;按人订阅的 SKU 是 `Q_DEVELOPER_STANDALONE_*`、标题 `KIRO PRO…` / `KIRO POWER`。
 *   都对不上记 unknown,不往任何一类上靠。
 */

import type {
  SubscriptionKind,
  SubscriptionSnapshot,
  UsageSnapshot,
} from '@kiro2claude/plugin-api';
import type { UsageLimitsResponse } from './model/usage-limits.js';

const POOLED_SEAT_TYPE = 'KIRO_POOLING_SEAT';
const POOLED_DIMENSION = 'POOLED';
const INDIVIDUAL_TYPE_PREFIX = 'Q_DEVELOPER_STANDALONE_';
const INDIVIDUAL_TITLE = /^KIRO (?:PRO|POWER)\b/;
const FREE = /\bFREE\b|_FREE$/;

export function classifySubscription(raw: UsageLimitsResponse): SubscriptionKind {
  const type = raw.subscriptionInfo?.type?.toUpperCase() ?? '';
  const title = raw.subscriptionInfo?.subscriptionTitle?.toUpperCase() ?? '';
  if (
    type === POOLED_SEAT_TYPE ||
    raw.usageBreakdownList?.some((b) => b.dimensionType === POOLED_DIMENSION)
  ) {
    return 'pooled';
  }
  // free 先判:免费档的 SKU 也可能带按人订阅的前缀
  if (FREE.test(type) || FREE.test(title)) return 'free';
  if (type.startsWith(INDIVIDUAL_TYPE_PREFIX) || INDIVIDUAL_TITLE.test(title)) {
    return 'individual';
  }
  return 'unknown';
}

export function summarizeUsageLimits(raw: UsageLimitsResponse): UsageSnapshot {
  const own = raw.usageBreakdownList?.find((b) => b.dimensionType !== POOLED_DIMENSION);
  const limit = own?.usageLimitWithPrecision ?? own?.usageLimit ?? 0;
  const current = own?.currentUsageWithPrecision ?? own?.currentUsage ?? 0;
  const resetSeconds = own?.nextDateReset ?? raw.nextDateReset;
  const overageRate = own?.overageRate;
  const subscription: SubscriptionSnapshot = {
    kind: classifySubscription(raw),
    title: raw.subscriptionInfo?.subscriptionTitle,
    type: raw.subscriptionInfo?.type,
    overageEnabled: raw.overageConfiguration?.overageStatus === 'ENABLED',
    overageRateUsd: typeof overageRate === 'number' && overageRate > 0 ? overageRate : undefined,
  };
  return {
    limit,
    current,
    resetAt: typeof resetSeconds === 'number' && resetSeconds > 0 ? resetSeconds * 1000 : undefined,
    subscription,
  };
}

/** 'usage-limits' 的结果共用多久:够覆盖启动时各插件依次注册 */
export const USAGE_LIMITS_SHARE_MS = 60_000;

/**
 * 启动时各插件先后来取,共用一次上游调用:结果(含在飞的)留 `ttlMs`,失败不留。过期后的调用等新
 * 结果,不回旧值 —— 插件在计费窗口重置后来取,要的就是新窗口。
 */
export function sharedFor<T>(
  ttlMs: number,
  load: () => Promise<T>,
  now: () => number = Date.now,
): () => Promise<T> {
  let cached: { at: number; value: Promise<T> } | undefined;
  return () => {
    const t = now();
    if (cached && t - cached.at < ttlMs) return cached.value;
    const value = load();
    const entry = { at: t, value };
    cached = entry;
    value.catch(() => {
      if (cached === entry) cached = undefined;
    });
    return value;
  };
}
