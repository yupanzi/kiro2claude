import { describe, expect, it } from 'vitest';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import {
  classifySubscription,
  sharedFor,
  summarizeUsageLimits,
} from '../../src/kiro/usage-snapshot.js';

/** 按人订阅(KIRO POWER),形状同 `model/usage-limits.ts` 头注释的实测样本 */
const POWER = {
  daysUntilReset: 0,
  nextDateReset: 1777593600,
  overageConfiguration: { overageStatus: 'DISABLED' },
  subscriptionInfo: {
    overageCapability: 'OVERAGE_CAPABLE',
    subscriptionTitle: 'KIRO POWER',
    type: 'Q_DEVELOPER_STANDALONE_POWER',
  },
  usageBreakdownList: [
    {
      bonuses: [],
      currentUsage: 5469,
      currentUsageWithPrecision: 5469.38,
      nextDateReset: 1777593600,
      overageRate: 0.04,
      resourceType: 'CREDIT',
      usageLimit: 10000,
      usageLimitWithPrecision: 10000,
    },
  ],
} as unknown as UsageLimitsResponse;

/** 共享额度池的席位(实测抓取,身份字段已去掉):第一项是 NON_POOLED、没有额度,POOLED 是全池总额 */
const POOL_SEAT = {
  daysUntilReset: 0,
  limits: [],
  nextDateReset: 1798761600,
  overageConfiguration: { overageStatus: 'DISABLED' },
  subscriptionInfo: {
    overageCapability: 'OVERAGE_CAPABLE',
    subscriptionManagementTarget: 'MANAGE',
    subscriptionTitle: 'KIRO CREDIT POOLING',
    type: 'KIRO_POOLING_SEAT',
    upgradeCapability: 'UPGRADE_INCAPABLE',
  },
  usageBreakdownList: [
    {
      bonuses: [],
      currentUsage: 0,
      currentUsageWithPrecision: 0,
      dimensionType: 'NON_POOLED',
      overageCredits: [],
      resourceType: 'CREDIT',
    },
    {
      bonuses: [],
      currentUsage: 0,
      currentUsageWithPrecision: 0,
      dimensionType: 'POOLED',
      overageCredits: [],
      resourceType: 'CREDIT',
      usageLimit: 109,
      usageLimitWithPrecision: 109,
    },
  ],
} as unknown as UsageLimitsResponse;

function withSubscription(type?: string, title?: string): UsageLimitsResponse {
  return {
    subscriptionInfo: { type, subscriptionTitle: title },
    usageBreakdownList: [],
  } as UsageLimitsResponse;
}

describe('summarizeUsageLimits', () => {
  it('individual plan: own allowance, upstream overage rate, reset in ms', () => {
    expect(summarizeUsageLimits(POWER)).toEqual({
      limit: 10000,
      current: 5469.38,
      resetAt: 1777593600_000,
      subscription: {
        kind: 'individual',
        title: 'KIRO POWER',
        type: 'Q_DEVELOPER_STANDALONE_POWER',
        overageEnabled: false,
        overageRateUsd: 0.04,
      },
    });
  });

  it('credit-pool seat: the pool-wide total is not the per-user limit', () => {
    const s = summarizeUsageLimits(POOL_SEAT);
    expect(s.limit).toBe(0);
    expect(s.current).toBe(0);
    expect(s.subscription).toEqual({
      kind: 'pooled',
      title: 'KIRO CREDIT POOLING',
      type: 'KIRO_POOLING_SEAT',
      overageEnabled: false,
      overageRateUsd: undefined,
    });
  });

  it('a per-user limit on the NON_POOLED entry is the account allowance', () => {
    const capped = structuredClone(POOL_SEAT);
    Object.assign(capped.usageBreakdownList[0] as object, {
      usageLimit: 200,
      usageLimitWithPrecision: 200,
    });
    expect(summarizeUsageLimits(capped).limit).toBe(200);
  });

  it('overage enabled is read from overageConfiguration', () => {
    const on = { ...POWER, overageConfiguration: { overageStatus: 'ENABLED' } };
    expect(summarizeUsageLimits(on).subscription?.overageEnabled).toBe(true);
  });

  it('empty response: zero limit, unknown kind, no reset', () => {
    const s = summarizeUsageLimits({ usageBreakdownList: [] } as UsageLimitsResponse);
    expect(s).toMatchObject({ limit: 0, current: 0, resetAt: undefined });
    expect(s.subscription?.kind).toBe('unknown');
  });
});

describe('classifySubscription', () => {
  it.each([
    ['Q_DEVELOPER_STANDALONE_POWER', 'KIRO POWER', 'individual'],
    ['Q_DEVELOPER_STANDALONE_PRO_PLUS', 'KIRO PRO+', 'individual'],
    [undefined, 'KIRO PRO', 'individual'],
    ['Q_DEVELOPER_STANDALONE_FREE', 'KIRO FREE', 'free'],
    [undefined, 'KIRO FREE', 'free'],
    ['KIRO_POOLING_SEAT', 'KIRO CREDIT POOLING', 'pooled'],
    ['SOMETHING_NEW', 'KIRO SOMETHING', 'unknown'],
    [undefined, undefined, 'unknown'],
  ] as const)('type=%s title=%s → %s', (type, title, kind) => {
    expect(classifySubscription(withSubscription(type, title))).toBe(kind);
  });

  it('a POOLED breakdown marks the account pooled even with an unfamiliar SKU', () => {
    const raw = structuredClone(POOL_SEAT);
    raw.subscriptionInfo = { type: 'KIRO_POOLING_SEAT_V2' };
    expect(classifySubscription(raw)).toBe('pooled');
  });
});

describe('sharedFor', () => {
  it('callers inside the window share one load; after it they wait for a new one', async () => {
    let t = 0;
    let loads = 0;
    const get = sharedFor(
      1000,
      async () => ++loads,
      () => t,
    );
    expect(await Promise.all([get(), get()])).toEqual([1, 1]);
    t = 999;
    expect(await get()).toBe(1);
    t = 1000;
    expect(await get()).toBe(2);
    expect(loads).toBe(2);
  });

  it('a failed load is not cached', async () => {
    let loads = 0;
    const get = sharedFor(
      1000,
      async () => {
        loads++;
        if (loads === 1) throw new Error('boom');
        return loads;
      },
      () => 0,
    );
    await expect(get()).rejects.toThrow('boom');
    expect(await get()).toBe(2);
  });
});
