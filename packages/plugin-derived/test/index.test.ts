import type {
  PluginContext,
  UsageFinishEvent,
  UsageFinishHook,
  UsageLimitsProvider,
  UsageSnapshot,
} from '@kiro2claude/plugin-api';
import { afterEach, describe, expect, it } from 'vitest';
import { KIRO_OVERAGE_RATE, resetCreditDerive } from '../src/derive.js';
import derivedPlugin from '../src/index.js';

afterEach(() => {
  resetCreditDerive();
});

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** Diagnostic mode so the breakdown lands in `kiro_derived`. */
async function register(
  provider: UsageLimitsProvider | undefined,
): Promise<(credits: number) => Promise<Record<string, unknown>>> {
  let hook: UsageFinishHook | undefined;
  const ctx = {
    app: {},
    logger: noopLogger,
    env: { KIRO2CLAUDE_DERIVED_INCLUDE_FIELD: 'true' },
    apiKey: 'test',
    registerHook: {
      onUsageFinish: (h: UsageFinishHook) => {
        hook = h;
      },
    },
    getCapability: <T>(name: string): T | undefined =>
      name === 'usage-limits' ? (provider as T | undefined) : undefined,
  } as unknown as PluginContext;
  await derivedPlugin.register(ctx);
  return async (credits) => {
    const extensions = new Map<string, unknown>();
    const meta: Record<string, unknown> = {
      'kiro.creditsUsed': credits,
      'kiro.inputTokens': 20_000,
      'kiro.outputTokens': 100,
      'kiro.pricedModel': 'claude-opus-5.5',
    };
    const event = {
      model: 'claude-opus-5-5',
      getMeta: <T>(key: string) => meta[key] as T | undefined,
      addExtension: (ns: string, v: unknown) => extensions.set(ns, v),
      overrideStandardField: () => {},
    } as unknown as UsageFinishEvent;
    await hook!(event);
    return extensions.get('kiro_derived') as Record<string, unknown>;
  };
}

function fixed(snapshot: UsageSnapshot): UsageLimitsProvider {
  return { getUsageLimits: async () => snapshot };
}

describe('plugin-derived prices the floor per account', () => {
  it('individual plan → $0.02 / credit', async () => {
    const run = await register(
      fixed({
        limit: 1000,
        current: 0,
        subscription: { kind: 'individual', overageEnabled: false },
      }),
    );
    expect((await run(2)).upstreamCreditRateUsd).toBe(0.02);
  });

  it('credit-pool seat → $0.04 / credit', async () => {
    const run = await register(
      fixed({ limit: 0, current: 0, subscription: { kind: 'pooled', overageEnabled: false } }),
    );
    expect((await run(2)).upstreamCreditRateUsd).toBe(0.04);
  });

  it('no capability or a failing one → flat overage rate, plugin still works', async () => {
    const none = await register(undefined);
    expect((await none(2)).upstreamCreditRateUsd).toBe(KIRO_OVERAGE_RATE);
    const failing = await register({
      getUsageLimits: async () => {
        throw new Error('upstream down');
      },
    });
    expect((await failing(2)).upstreamCreditRateUsd).toBe(KIRO_OVERAGE_RATE);
  });

  it('after the window resets it re-reads the account once', async () => {
    let calls = 0;
    const resetAt = Date.now() + 20;
    const run = await register({
      getUsageLimits: async () => {
        calls++;
        return {
          limit: 1000,
          current: 0,
          resetAt: calls === 1 ? resetAt : undefined,
          subscription: { kind: 'individual', overageEnabled: false },
        };
      },
    });
    expect(calls).toBe(1);
    await new Promise((r) => setTimeout(r, 30));
    await run(1);
    await run(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(2);
  });
});
