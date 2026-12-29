import type {
  PluginContext,
  PluginLogger,
  UsageFinishEvent,
  UsageFinishHook,
  UsageLimitsProvider,
  UsageSnapshot,
} from '@kiro2claude/plugin-api';
import { afterEach, describe, expect, it } from 'vitest';
import { resetMeteringCounter } from '../src/counter.js';
import meteringPlugin from '../src/index.js';

afterEach(() => {
  resetMeteringCounter();
});

// ────────────────────────────────────────────────────────────────────────────
// Test harness — minimal fakes for PluginContext + UsageFinishEvent
// ────────────────────────────────────────────────────────────────────────────

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

function makeCtx(opts: {
  env?: NodeJS.ProcessEnv;
  snapshot?: UsageSnapshot;
  /** getUsageLimits rejects with this instead of returning a snapshot. */
  snapshotError?: Error;
  logger?: PluginLogger;
}): { ctx: PluginContext; getHook: () => UsageFinishHook | undefined } {
  let hook: UsageFinishHook | undefined;
  const usageLimits: UsageLimitsProvider = {
    getUsageLimits: async () => {
      if (opts.snapshotError) throw opts.snapshotError;
      return opts.snapshot ?? { limit: 10000, current: 0 };
    },
  };
  const ctx = {
    app: {} as unknown,
    logger: opts.logger ?? noopLogger,
    env: opts.env ?? {},
    apiKey: 'test',
    registerHook: {
      onUsageFinish: (h: UsageFinishHook) => {
        hook = h;
      },
    },
    getCapability: <T>(name: string): T | undefined =>
      name === 'usage-limits' ? (usageLimits as unknown as T) : undefined,
  } as unknown as PluginContext;
  return { ctx, getHook: () => hook };
}

/** Fake usage-finish event: credits in via meta, extensions captured out. */
function makeEvent(credits: number): {
  event: UsageFinishEvent;
  extensions: Map<string, unknown>;
} {
  const extensions = new Map<string, unknown>();
  const event = {
    model: 'claude-opus-5-5',
    source: 'http-direct',
    inputTokensSource: 'upstream-reported',
    getMeta: <T>(key: string): T | undefined =>
      key === 'kiro.creditsUsed' ? (credits as unknown as T) : undefined,
    addExtension: (namespace: string, value: unknown) => {
      extensions.set(namespace, value);
    },
    overrideStandardField: () => {},
  } as unknown as UsageFinishEvent;
  return { event, extensions };
}

// ────────────────────────────────────────────────────────────────────────────
// Wire contract: usage.kiro_metering superset
// ────────────────────────────────────────────────────────────────────────────

describe('plugin-metering bootstrap', () => {
  function recordingLogger(): { logger: PluginLogger; lines: Array<[string, string]> } {
    const lines: Array<[string, string]> = [];
    const at =
      (level: string) =>
      (_obj: object, msg?: string): void => {
        lines.push([level, msg ?? '']);
      };
    return {
      logger: { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') },
      lines,
    };
  }

  const POOLED = { kind: 'pooled', overageEnabled: false } as const;

  it('credit-pool seat without a per-user limit reports every request, info not warn', async () => {
    const { logger, lines } = recordingLogger();
    const { ctx, getHook } = makeCtx({
      logger,
      snapshot: { limit: 0, current: 12.5, subscription: POOLED },
    });
    await meteringPlugin.register(ctx);
    expect(lines.some(([level]) => level === 'warn')).toBe(false);
    expect(lines).toContainEqual(['info', expect.stringContaining('credit-pool seat')]);

    const { event, extensions } = makeEvent(3.5);
    await getHook()!(event);
    // The pool-wide total is not this account's quota: no `limit`, but accumulated still runs.
    expect(extensions.get('kiro_metering')).toEqual({
      unit: 'credit',
      unitPlural: 'credits',
      usage: 3.5,
      accumulated: 16,
    });
  });

  it('credit-pool seat with a per-user limit reports that limit', async () => {
    const { ctx, getHook } = makeCtx({
      snapshot: { limit: 100, current: 80, subscription: POOLED },
    });
    await meteringPlugin.register(ctx);

    const { event, extensions } = makeEvent(2);
    await getHook()!(event);
    expect(extensions.get('kiro_metering')).toMatchObject({
      usage: 2,
      accumulated: 82,
      limit: 100,
    });
  });

  it('zero limit on a non-pool account warns but still reports credits', async () => {
    const { logger, lines } = recordingLogger();
    const { ctx, getHook } = makeCtx({ logger, snapshot: { limit: 0, current: 0 } });
    await meteringPlugin.register(ctx);
    expect(lines).toContainEqual(['warn', expect.stringContaining('zero limit')]);

    const { event, extensions } = makeEvent(1.25);
    await getHook()!(event);
    const m = extensions.get('kiro_metering') as Record<string, unknown>;
    expect(m.usage).toBe(1.25);
    expect('limit' in m).toBe(false);
  });

  it('quota read failure still reports per-request credits, without a running total', async () => {
    const { logger, lines } = recordingLogger();
    const { ctx, getHook } = makeCtx({
      logger,
      snapshotError: new Error('Insufficient permissions to fetch usage limits'),
    });
    await meteringPlugin.register(ctx);
    expect(lines).toContainEqual([
      'warn',
      expect.stringContaining('failed to read upstream quota'),
    ]);

    const { event, extensions } = makeEvent(0.7);
    await getHook()!(event);
    // No baseline → no accumulated / limit; the per-request credit is never withheld.
    expect(extensions.get('kiro_metering')).toEqual({
      unit: 'credit',
      unitPlural: 'credits',
      usage: 0.7,
    });
  });
});

describe('plugin-metering wire injection', () => {
  it('injects usage.kiro_metering with unit + per-request usage + accumulated/limit (no USD)', async () => {
    const { ctx, getHook } = makeCtx({ snapshot: { limit: 10000, current: 0 } });
    await meteringPlugin.register(ctx);
    const hook = getHook();
    expect(hook).toBeDefined();

    const { event, extensions } = makeEvent(3.5);
    await hook!(event);

    const m = extensions.get('kiro_metering') as Record<string, unknown>;
    expect(m).toBeDefined();
    expect(m.unit).toBe('credit');
    expect(m.unitPlural).toBe('credits');
    // Invariant: usage is this request's credits, never accumulated.
    expect(m.usage).toBe(3.5);
    expect(m.accumulated).toBe(3.5);
    expect(m.limit).toBe(10000);
    // Exactly the 5-field credit readout — pricing lives in a separate plugin.
    expect(Object.keys(m).sort()).toEqual(
      ['accumulated', 'limit', 'unit', 'unitPlural', 'usage'].sort(),
    );
    for (const gone of [
      'cost',
      'inPlanCost',
      'overageCost',
      'inPlanRate',
      'overageRate',
      'inPlan',
    ]) {
      expect(gone in m).toBe(false);
    }
    // No legacy field name.
    expect(extensions.has('kiro_cost')).toBe(false);
  });

  it('keeps usage per-request across calls while accumulated grows', async () => {
    const { ctx, getHook } = makeCtx({ snapshot: { limit: 10000, current: 0 } });
    await meteringPlugin.register(ctx);
    const hook = getHook()!;

    const first = makeEvent(3.5);
    await hook(first.event);
    const second = makeEvent(2);
    await hook(second.event);

    const m1 = first.extensions.get('kiro_metering') as Record<string, unknown>;
    const m2 = second.extensions.get('kiro_metering') as Record<string, unknown>;
    // Per-request usage stays the input credits, NOT the cumulative.
    expect(m1.usage).toBe(3.5);
    expect(m2.usage).toBe(2);
    expect(m1.accumulated).toBe(3.5);
    expect(m2.accumulated).toBe(5.5);
  });

  it('does not inject when credits meta is absent', async () => {
    const { ctx, getHook } = makeCtx({ snapshot: { limit: 10000, current: 0 } });
    await meteringPlugin.register(ctx);
    const hook = getHook()!;

    const extensions = new Map<string, unknown>();
    const event = {
      model: 'claude-opus-5-5',
      source: 'http-direct',
      inputTokensSource: 'upstream-reported',
      getMeta: () => undefined,
      addExtension: (ns: string, v: unknown) => extensions.set(ns, v),
      overrideStandardField: () => {},
    } as unknown as UsageFinishEvent;
    await hook(event);

    expect(extensions.has('kiro_metering')).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Default-enable + opt-out
// ────────────────────────────────────────────────────────────────────────────

describe('plugin-metering enablement', () => {
  it('is enabled by default (no env required)', async () => {
    const { ctx, getHook } = makeCtx({ env: {} });
    await meteringPlugin.register(ctx);
    expect(getHook()).toBeDefined();
  });

  it('goes idle when KIRO2CLAUDE_METERING_DISABLE=true', async () => {
    const { ctx, getHook } = makeCtx({ env: { KIRO2CLAUDE_METERING_DISABLE: 'true' } });
    await meteringPlugin.register(ctx);
    expect(getHook()).toBeUndefined();
  });

  it('without the usage-limits capability still reports per-request credits', async () => {
    let hook: UsageFinishHook | undefined;
    const ctx = {
      app: {} as unknown,
      logger: noopLogger,
      env: {},
      apiKey: 'test',
      registerHook: { onUsageFinish: (h: UsageFinishHook) => (hook = h) },
      getCapability: () => undefined,
    } as unknown as PluginContext;
    await meteringPlugin.register(ctx);
    expect(hook).toBeDefined();

    const { event, extensions } = makeEvent(2);
    await hook!(event);
    expect(extensions.get('kiro_metering')).toEqual({
      unit: 'credit',
      unitPlural: 'credits',
      usage: 2,
    });
  });
});
