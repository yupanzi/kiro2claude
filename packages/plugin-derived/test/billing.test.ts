import type { SubscriptionSnapshot, UsageSnapshot } from '@kiro2claude/plugin-api';
import { describe, expect, it } from 'vitest';
import { CreditBilling } from '../src/billing.js';
import { deriveKiroUsage, KIRO_OVERAGE_RATE } from '../src/derive.js';

function account(
  kind: SubscriptionSnapshot['kind'],
  opts: Partial<UsageSnapshot> & { overageEnabled?: boolean; overageRateUsd?: number } = {},
): UsageSnapshot {
  return {
    limit: opts.limit ?? 0,
    current: opts.current ?? 0,
    resetAt: opts.resetAt,
    subscription: {
      kind,
      overageEnabled: opts.overageEnabled ?? false,
      overageRateUsd: opts.overageRateUsd,
    },
  };
}

describe('CreditBilling', () => {
  it('individual plan inside the allowance: $0.02 / credit', () => {
    const b = new CreditBilling(account('individual', { limit: 1000 }), KIRO_OVERAGE_RATE);
    expect(b.charge(10)).toEqual({ usd: 0.2, rateUsd: 0.02 });
  });

  it('individual plan crossing into overage splits the request', () => {
    const b = new CreditBilling(
      account('individual', { limit: 1000, current: 995, overageEnabled: true }),
      KIRO_OVERAGE_RATE,
    );
    const c = b.charge(10);
    expect(c.usd).toBeCloseTo(5 * 0.02 + 5 * 0.04, 12);
    expect(c.rateUsd).toBeCloseTo(0.03, 12);
    expect(b.charge(1).usd).toBeCloseTo(0.04, 12);
  });

  it('overage uses the upstream-reported rate when present', () => {
    const b = new CreditBilling(
      account('individual', { limit: 0, overageEnabled: true, overageRateUsd: 0.05 }),
      KIRO_OVERAGE_RATE,
    );
    expect(b.charge(2).usd).toBeCloseTo(0.1, 12);
  });

  it('overage disabled: credits past the allowance stay at the plan rate', () => {
    const b = new CreditBilling(
      account('individual', { limit: 1000, current: 1000 }),
      KIRO_OVERAGE_RATE,
    );
    expect(b.charge(10).rateUsd).toBe(0.02);
  });

  it('credit-pool seat: $0.04 / credit regardless of usage', () => {
    const b = new CreditBilling(account('pooled'), KIRO_OVERAGE_RATE);
    expect(b.charge(10).usd).toBeCloseTo(0.4, 12);
    expect(b.charge(10).rateUsd).toBe(0.04);
  });

  it.each(['free', 'unknown'] as const)('%s account keeps the flat overage rate', (kind) => {
    const b = new CreditBilling(account(kind, { limit: 1000 }), KIRO_OVERAGE_RATE);
    expect(b.charge(10).rateUsd).toBe(KIRO_OVERAGE_RATE);
  });

  it('no snapshot (capability missing / upstream failed): flat overage rate', () => {
    const b = new CreditBilling(undefined, KIRO_OVERAGE_RATE);
    expect(b.kind).toBeUndefined();
    expect(b.charge(10).rateUsd).toBe(KIRO_OVERAGE_RATE);
  });

  it('zero-credit request costs nothing and reports the marginal rate', () => {
    const b = new CreditBilling(account('individual', { limit: 1000 }), KIRO_OVERAGE_RATE);
    expect(b.charge(0)).toEqual({ usd: 0, rateUsd: 0.02 });
  });

  it('passing the window reset clears usage once and asks for a refresh once', () => {
    const b = new CreditBilling(
      account('individual', { limit: 1000, current: 1000, overageEnabled: true, resetAt: 5000 }),
      KIRO_OVERAGE_RATE,
      0,
    );
    expect(b.charge(1, 4999).rateUsd).toBe(0.04);
    expect(b.takeWindowRolled()).toBe(false);
    expect(b.charge(1, 5000).rateUsd).toBe(0.02);
    expect(b.takeWindowRolled()).toBe(true);
    expect(b.takeWindowRolled()).toBe(false);
  });

  it('a reset time already in the past is ignored (upstream not yet on the new window)', () => {
    const b = new CreditBilling(
      account('individual', { limit: 1000, current: 1000, overageEnabled: true, resetAt: 5000 }),
      KIRO_OVERAGE_RATE,
      6000,
    );
    expect(b.charge(1, 7000).rateUsd).toBe(0.04);
    expect(b.takeWindowRolled()).toBe(false);
  });
});

describe('deriveKiroUsage cost floor', () => {
  it('defaults to the flat overage rate', () => {
    const out = deriveKiroUsage('claude-opus-5-5', 100, 10, 2);
    expect(out.derived.upstreamCostUsd).toBeCloseTo(2 * KIRO_OVERAGE_RATE, 12);
    expect(out.derived.upstreamCreditRateUsd).toBe(KIRO_OVERAGE_RATE);
  });

  it('floors at the account charge, and the token split ignores it', () => {
    const flat = deriveKiroUsage('claude-opus-5-5', 50_000, 200, 3);
    const seat = deriveKiroUsage('claude-opus-5-5', 50_000, 200, 3, { usd: 0.06, rateUsd: 0.02 });
    expect(seat.inputTokens).toBe(flat.inputTokens);
    expect(seat.cacheReadInputTokens).toBe(flat.cacheReadInputTokens);
    expect(seat.cacheCreationInputTokens).toBe(flat.cacheCreationInputTokens);
    expect(seat.derived.claudeEquivalentCostUsd).toBe(flat.derived.claudeEquivalentCostUsd);
    expect(seat.derived.upstreamCostUsd).toBe(0.06);
    expect(seat.derived.finalCostUsd).toBeGreaterThanOrEqual(0.06);
  });

  it('GPT anchor stays at the overage rate; only the floor follows the account', () => {
    const out = deriveKiroUsage('gpt-5.6-luna', 20_000, 100, 1, { usd: 0.02, rateUsd: 0.02 });
    expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(KIRO_OVERAGE_RATE, 12);
    expect(out.derived.upstreamCostUsd).toBe(0.02);
    expect(out.derived.floorApplied).toBe(false);
  });
});
