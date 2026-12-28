/**
 * 这一单的 credits 上游收多少钱:`finalCostUsd` 的成本地板(运营商不亏)按账号的订阅取单价。
 *
 * - 按人订阅(Pro / Pro+ / Pro Max / Power):档位价 ÷ 含的 credits,各档都是 $0.02;超出额度、且开了
 *   超额的部分按上游报的超额单价(上游没报时 $0.04)。
 * - 共享额度池的席位:$20 含 500 → $0.04;池用完后加买的 credits 也是 $0.04。
 * - free / unknown / host 不报订阅:$0.04(`fallbackRateUsd`),与识别订阅之前一样。
 *
 * 只有地板随账号变。反演里的 `credits × KIRO_OVERAGE_RATE` 是标定口径,GPT / ergo 的成本锚定是价格
 * 参照,两者都与账号付多少钱无关。
 *
 * 单实例、内存态,同 metering:从上游已用量起算、逐单累加,过了窗口重置时间清零。
 */

import type { SubscriptionKind, UsageSnapshot } from '@kiro2claude/plugin-api';

export const INDIVIDUAL_CREDIT_RATE_USD = 0.02;
export const POOLED_CREDIT_RATE_USD = 0.04;

export interface CreditCharge {
  /** 这一单 credits 的上游成本(USD) */
  usd: number;
  /** 这一单的平均单价(USD / credit) */
  rateUsd: number;
}

export class CreditBilling {
  readonly kind: SubscriptionKind | undefined;
  readonly includedRateUsd: number;
  readonly overageRateUsd: number;
  private readonly limit: number;
  private readonly overageEnabled: boolean;
  private used: number;
  private resetAt: number | undefined;
  private rolled = false;

  constructor(
    snapshot: UsageSnapshot | undefined,
    fallbackRateUsd: number,
    now: number = Date.now(),
  ) {
    const sub = snapshot?.subscription;
    this.kind = sub?.kind;
    this.includedRateUsd =
      sub?.kind === 'individual'
        ? INDIVIDUAL_CREDIT_RATE_USD
        : sub?.kind === 'pooled'
          ? POOLED_CREDIT_RATE_USD
          : fallbackRateUsd;
    this.overageRateUsd = sub?.overageRateUsd ?? fallbackRateUsd;
    this.overageEnabled = sub?.overageEnabled ?? false;
    this.limit = snapshot?.limit ?? 0;
    this.used = snapshot?.current ?? 0;
    // 已经过去的重置时间不认:上游还没切到新窗口,认了会每单都触发一次重新读取
    const resetAt = snapshot?.resetAt;
    this.resetAt = resetAt !== undefined && resetAt > now ? resetAt : undefined;
  }

  /** 记一单并给出它的上游成本;只有按人订阅才区分额度内外 */
  charge(credits: number, now: number = Date.now()): CreditCharge {
    if (this.resetAt !== undefined && now >= this.resetAt) {
      this.used = 0;
      this.resetAt = undefined;
      this.rolled = true;
    }
    if (this.kind !== 'individual') {
      return { usd: credits * this.includedRateUsd, rateUsd: this.includedRateUsd };
    }
    // 额度用完而没开超额,上游拒绝后续请求;跨线那一单多出的部分不另收钱,仍按额度内的价
    const overRate = this.overageEnabled ? this.overageRateUsd : this.includedRateUsd;
    const inQuota = Math.min(Math.max(this.limit - this.used, 0), credits);
    const marginalRate = this.used < this.limit ? this.includedRateUsd : overRate;
    this.used += credits;
    if (credits <= 0) return { usd: 0, rateUsd: marginalRate };
    const usd = inQuota * this.includedRateUsd + (credits - inQuota) * overRate;
    return { usd, rateUsd: usd / credits };
  }

  /** 刚跨过窗口重置时间时为 true(只报一次):该向上游重新取新窗口的额度了 */
  takeWindowRolled(): boolean {
    const rolled = this.rolled;
    this.rolled = false;
    return rolled;
  }
}
