import type { PluginContext } from '@kiro2claude/plugin-api';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveKiroUsage,
  initCacheReadRatio,
  initCreditDerive,
  KIRO_CACHE_READ_RATIO,
  KIRO_K_IN,
  KIRO_K_OUT,
  KIRO_OVERAGE_RATE,
  resetCreditDerive,
} from '../src/derive.js';
import plugin from '../src/index.js';

afterEach(() => {
  resetCreditDerive();
});

// ============================================================================
// Golden data: 6 points from round3/round4 calibration runs
// ============================================================================
// Each row: { source label, model, T_in, T_out, credits, expected ... }
// Expected values follow the KIRO_CACHE_READ_RATIO inversion divisor
// (value + provenance: see src/derive.ts). Sonnet rounds had cache
// pollution, so one of them saturates at 100% hit — that is the
// expected inversion output for under-priced rows, not an error.
// Tolerances: cache_read / cache_creation / input_tokens ±10 tokens
//             claudeEquivUsd ±1.5%
//
// Notes:
// - Opus 4.6 P_in=5e-6, P_out=25e-6, P_cr=0.5e-6, P_cw=6.25e-6
// - Sonnet 4.6 P_in=3e-6, P_out=15e-6, P_cr=0.3e-6, P_cw=3.75e-6
// - Rows recorded on the previous generation share these price tables and
//   thresholds, so they are keyed to 4.6
// - Split: input=min(nonRead,10) fixed tail, rest → cache_creation (real Claude Code)

const TOL_TOKENS = 10;
const TOL_USD_PCT = 0.015;

describe('deriveKiroUsage — 6 golden data points (round3/round4)', () => {
  const cases = [
    {
      name: 'Opus xs_in_xs_out (round3)',
      model: 'claude-opus-4-6',
      tIn: 4177,
      tOut: 1,
      credits: 0.029191,
      expected: {
        inputTokens: 10,
        cacheCreation: 4088,
        cacheRead: 79,
        status: 'ok_derived',
        claudeUsd: 0.025677,
      },
    },
    {
      name: 'Opus lg_in_md_out (round3)',
      model: 'claude-opus-4-6',
      tIn: 31593,
      tOut: 109,
      credits: 0.2667,
      expected: {
        inputTokens: 10,
        cacheCreation: 31583,
        cacheRead: 0,
        status: 'ok_derived',
        claudeUsd: 0.200181,
      },
    },
    {
      name: 'Opus mid_in_md_out (round4)',
      model: 'claude-opus-4-6',
      tIn: 6133,
      tOut: 159,
      credits: 0.113595,
      expected: {
        inputTokens: 10,
        cacheCreation: 6123,
        cacheRead: 0,
        status: 'ok_derived',
        claudeUsd: 0.042306,
      },
    },
    {
      name: 'Sonnet xs_in_xs_out (round3) — cache_write, non-read → creation',
      model: 'claude-sonnet-4-6',
      tIn: 4173,
      tOut: 1,
      credits: 0.011136,
      expected: {
        // non-read 865: 10 → input tail (Claude Code structural), 855 → cache_creation.
        inputTokens: 10,
        cacheCreation: 855,
        cacheRead: 3308,
        status: 'ok_derived',
        claudeUsd: 0.004251,
      },
    },
    {
      name: 'Sonnet mid_in_md_out (round4) — cache_write, saturated at 100% hit',
      model: 'claude-sonnet-4-6',
      tIn: 5907,
      tOut: 108,
      credits: 0.033963,
      expected: {
        inputTokens: 0,
        cacheCreation: 0,
        cacheRead: 5907,
        status: 'ok_derived',
        claudeUsd: 0.003392,
      },
    },
    {
      name: 'Sonnet mid_in_md_out (round4) — cold miss',
      model: 'claude-sonnet-4-6',
      tIn: 6143,
      tOut: 159,
      credits: 0.06744,
      expected: {
        inputTokens: 10,
        cacheCreation: 6133,
        cacheRead: 0,
        status: 'ok_derived',
        claudeUsd: 0.025421,
      },
    },
  ] as const;

  for (const c of cases) {
    it(c.name, () => {
      const out = deriveKiroUsage(c.model, c.tIn, c.tOut, c.credits);

      // Token attributions within tolerance
      expect(out.inputTokens).toBeGreaterThanOrEqual(c.expected.inputTokens - TOL_TOKENS);
      expect(out.inputTokens).toBeLessThanOrEqual(c.expected.inputTokens + TOL_TOKENS);
      expect(out.cacheCreationInputTokens).toBeGreaterThanOrEqual(
        c.expected.cacheCreation - TOL_TOKENS,
      );
      expect(out.cacheCreationInputTokens).toBeLessThanOrEqual(
        c.expected.cacheCreation + TOL_TOKENS,
      );
      expect(out.cacheReadInputTokens).toBeGreaterThanOrEqual(c.expected.cacheRead - TOL_TOKENS);
      expect(out.cacheReadInputTokens).toBeLessThanOrEqual(c.expected.cacheRead + TOL_TOKENS);

      // Status
      expect(out.derived.derivedStatus).toBe(c.expected.status);

      // Protocol identity
      expect(out.inputTokens + out.cacheCreationInputTokens + out.cacheReadInputTokens).toBe(c.tIn);

      // claudeEquivalentCostUsd within ±TOL_USD_PCT
      const expectedUsd = c.expected.claudeUsd;
      const lo = expectedUsd * (1 - TOL_USD_PCT);
      const hi = expectedUsd * (1 + TOL_USD_PCT);
      expect(out.derived.claudeEquivalentCostUsd).toBeGreaterThanOrEqual(lo);
      expect(out.derived.claudeEquivalentCostUsd).toBeLessThanOrEqual(hi);

      // inputTokensTotal and finalCostUsd defaults
      expect(out.derived.inputTokensTotal).toBe(c.tIn);
      expect(out.derived.costMultiplier).toBe(1.0);
      expect(out.derived.finalCostUsd).toBeCloseTo(out.derived.claudeEquivalentCostUsd, 10);
    });
  }
});

// ============================================================================
// Cache-hit regression: round2/round5 same-prompt resend probes
// ============================================================================
// Resending an identical prompt within the cache TTL is a physically ~100%
// cache hit. An Anthropic-0.1× divisor could never derive it (the derivable
// hit ratio is hard-capped — see the KIRO_CACHE_READ_RATIO jsdoc in
// src/derive.ts); under the Kiro ratio it must derive as a full hit.

describe('deriveKiroUsage — resend probe derives full cache hit (round2/round5)', () => {
  const model = 'claude-sonnet-4-6';
  const tIn = 17727;
  const tOut = 1;
  // Measured probe billing data (round2/round5) — do not regenerate.
  const FIRST_SEND_CREDITS = 0.07275670913764512;
  const RESEND_CREDITS = 0.03841924645107795;

  it('resend (true ~100% hit) → cacheRead=T_in, ratio=1, cache_write', () => {
    const out = deriveKiroUsage(model, tIn, tOut, RESEND_CREDITS);
    expect(out.cacheReadInputTokens).toBe(tIn);
    expect(out.inputTokens).toBe(0);
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.derived.estimatedCacheHitRatio).toBe(1);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });

  it('first send (cache miss) → near-zero hit ratio, cache_write', () => {
    const out = deriveKiroUsage(model, tIn, tOut, FIRST_SEND_CREDITS);
    expect(out.derived.estimatedCacheHitRatio).toBeLessThan(0.1);
    expect(out.derived.derivedStatus).toBe('ok_derived');
    expect(out.inputTokens + out.cacheCreationInputTokens + out.cacheReadInputTokens).toBe(tIn);
  });

  it('synthetic Opus 100% hit at exact fitted price → ratio=1 without clamping', () => {
    // credits = (k_in·P_in·(r·T_in) + k_out·P_out·T_out) / overage_rate for a
    // pure full-hit request (Opus public P_in=5e-6, P_out=25e-6); the
    // inversion must round-trip to cacheRead=T_in.
    const credits =
      (KIRO_K_IN * 5e-6 * KIRO_CACHE_READ_RATIO * 20000 + KIRO_K_OUT * 25e-6 * 1) /
      KIRO_OVERAGE_RATE;
    const out = deriveKiroUsage('claude-opus-4-6', 20000, 1, credits);
    expect(out.cacheReadInputTokens).toBe(20000);
    expect(out.derived.estimatedCacheHitRatio).toBe(1);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });
});

// ============================================================================
// Threshold gating
// ============================================================================

describe('deriveKiroUsage — cache threshold gating', () => {
  // [model, threshold, 进入反演时用的 credits];阈值随代际不单调
  it.each([
    ['claude-opus-4-6', 4096, 0.001],
    ['claude-sonnet-4-6', 1024, 0.005],
    ['claude-sonnet-5', 1024, 0.001],
    ['claude-sonnet-5-5', 512, 0.001],
    ['claude-haiku-5-5', 512, 0.0001],
    ['claude-opus-4-7', 2048, 0.001],
    ['claude-opus-4-8', 1024, 0.001],
    ['claude-opus-5', 512, 0.001],
  ] as const)('%s: T_in=%i-1 → below_threshold,T_in=%i → 进入反演', (model, threshold, credits) => {
    const below = deriveKiroUsage(model, threshold - 1, 1, 0.05);
    expect(below.derived.derivedStatus).toBe('below_threshold');
    expect(below.inputTokens).toBe(threshold - 1);
    expect(below.cacheCreationInputTokens + below.cacheReadInputTokens).toBe(0);
    expect(deriveKiroUsage(model, threshold, 1, credits).derived.derivedStatus).toMatch(/^ok_/);
  });
});

// ============================================================================
// Unknown model + thinking variants
// ============================================================================

describe('deriveKiroUsage — unknown / thinking variants', () => {
  it('unknown model → status="unknown_model", input_tokens preserved', () => {
    const out = deriveKiroUsage('mistral-large', 5000, 100, 0.01);
    expect(out.derived.derivedStatus).toBe('unknown_model');
    expect(out.inputTokens).toBe(5000);
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.cacheReadInputTokens).toBe(0);
    expect(out.derived.claudeEquivalentCostUsd).toBe(0);
  });

  it('thinking variant uses base model price table', () => {
    const baseOut = deriveKiroUsage('claude-opus-4-6', 5000, 100, 0.05);
    const thinkingOut = deriveKiroUsage('claude-opus-4-6-thinking', 5000, 100, 0.05);
    expect(thinkingOut.inputTokens).toBe(baseOut.inputTokens);
    expect(thinkingOut.cacheCreationInputTokens).toBe(baseOut.cacheCreationInputTokens);
    expect(thinkingOut.cacheReadInputTokens).toBe(baseOut.cacheReadInputTokens);
    expect(thinkingOut.derived.derivedStatus).toBe(baseOut.derived.derivedStatus);
  });

  it('Opus 4.7 produces identical breakdown as Opus 4.6 (same prices/threshold)', () => {
    // 4.6/4.7 share the Anthropic public price table; the breakdown
    // and derived USD must match exactly for any input.
    const args = [10000, 200, 0.08] as const;
    const opus46 = deriveKiroUsage('claude-opus-4-6', ...args);
    const opus47 = deriveKiroUsage('claude-opus-4-7', ...args);
    expect(opus47.inputTokens).toBe(opus46.inputTokens);
    expect(opus47.cacheCreationInputTokens).toBe(opus46.cacheCreationInputTokens);
    expect(opus47.cacheReadInputTokens).toBe(opus46.cacheReadInputTokens);
    expect(opus47.derived.derivedStatus).toBe(opus46.derived.derivedStatus);
    expect(opus47.derived.claudeEquivalentCostUsd).toBe(opus46.derived.claudeEquivalentCostUsd);
  });

  it('Opus 5 produces identical breakdown as Opus 4.8 (single price parity)', () => {
    // opus-5 单价与 opus-4.8 逐项相同,反演结果必须逐字段一致(整对象深比)。
    const args = [10000, 200, 0.08] as const;
    const opus48 = deriveKiroUsage('claude-opus-4-8', ...args);
    const opus5 = deriveKiroUsage('claude-opus-5', ...args);
    expect(opus5).toEqual(opus48);
  });

  it('Opus 5 -thinking 归一到同一价格表 key', () => {
    const base = deriveKiroUsage('claude-opus-5', 5000, 100, 0.05);
    const thinking = deriveKiroUsage('claude-opus-5-thinking', 5000, 100, 0.05);
    expect(thinking).toEqual(base);
  });
});

// ============================================================================
// Sonnet 5: 标价 $2/$10,Kiro 计价同 sonnet-4.6(KIRO_BILLING),2026-09-27 直打标定
// ============================================================================

describe('deriveKiroUsage — sonnet-5 (Kiro billing override)', () => {
  // [total tokens (contextUsage), output tokens, credits]:同前缀第二轮
  const WARM = [30744, 2, 0.06800008373134328] as const;

  it('冷请求反演不出命中,同前缀第二轮几乎全命中', () => {
    for (const [total, credits] of [
      [14567, 0.060227251144278626],
      [30730, 0.12643390122719736],
    ]) {
      expect(
        deriveKiroUsage('claude-sonnet-5', total, 2, credits).cacheReadInputTokens,
      ).toBeLessThan(total * 0.01);
    }
    const warm = deriveKiroUsage('claude-sonnet-5', ...WARM);
    expect(warm.derived.estimatedCacheHitRatio).toBeGreaterThan(0.98);
  });

  it('成本按 Anthropic 标准价 $2 / $10:写入 $2.50、命中 $0.20', () => {
    const out = deriveKiroUsage('claude-sonnet-5', ...WARM);
    const expected =
      out.inputTokens * 2e-6 +
      out.cacheCreationInputTokens * 2.5e-6 +
      out.cacheReadInputTokens * 0.2e-6 +
      2 * 10e-6;
    expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(expected, 12);
  });

  it('反演与 sonnet-4.6 同一套 Kiro 计价:同样的 credits 拆出同样的命中', () => {
    // sonnet-4.6 不在 KIRO_BILLING,按价格表 $3 反演;两者只差 $3 与倍率线 5e-6×1.3/2.2 的 1.5%
    const s5 = deriveKiroUsage('claude-sonnet-5', 52599, 2, 0.11457617522388061);
    const s46 = deriveKiroUsage('claude-sonnet-4-6', 52599, 2, 0.11457617522388061);
    expect(Math.abs(s5.cacheReadInputTokens - s46.cacheReadInputTokens)).toBeLessThan(52599 * 0.02);
  });
});

// ============================================================================
// 带未命中溢价的 Kiro 计价(KIRO_BILLING):opus-5.5 2026-09-27 对照 opus-5、sonnet-5.5 2026-10-07
// 对照 sonnet-5 直打标定
// ============================================================================
// claude-rate-probe.ts:cold = 新前缀首发;warm = 同前缀第二轮;warm+new(opus-5.5)= 命中前缀 + 12K 新内容。
// 输出 "OK" 按 2 个 token 计。COLD 行 = [label, total tokens (contextUsage), credits]。

describe.each([
  {
    model: 'claude-opus-5-5',
    dotForm: 'claude-opus-5.5',
    naive: '$4 标价反演只有 84%',
    price: { in: 4e-6, write: 5e-6, read: 0.2e-6, out: 20e-6 },
    COLD: [
      ['cold-S', 18877, 0.23249279867330017],
      ['cold-M', 30997, 0.3812291170812604],
      ['cold-L', 55235, 0.6786772099502488],
    ] as Array<[string, number, number]>,
    WARM: [55261, 2, 0.18599196451077946] as const,
  },
  {
    model: 'claude-sonnet-5-5',
    dotForm: 'claude-sonnet-5.5',
    naive: '$2 标价反演只有 45%',
    price: { in: 2e-6, write: 2.5e-6, read: 0.2e-6, out: 10e-6 },
    COLD: [
      ['cold-S', 14562, 0.1167005015588723],
      ['cold-M', 22651, 0.18122469724709783],
      ['cold-L', 38798, 0.3100337851409619],
    ] as Array<[string, number, number]>,
    WARM: [38825, 2, 0.08546061441127699] as const,
  },
])('deriveKiroUsage — $model (Kiro billing override)', ({
  model,
  dotForm,
  naive,
  price,
  COLD,
  WARM,
}) => {
  for (const [label, total, credits] of COLD) {
    it(`${label} @${total}: 冷请求反演不出命中(未命中溢价已计入)`, () => {
      const out = deriveKiroUsage(model, total, 2, credits);
      expect(out.derived.derivedStatus).toBe('ok_derived');
      expect(out.cacheReadInputTokens).toBeLessThan(total * 0.01);
      expect(out.inputTokens + out.cacheCreationInputTokens + out.cacheReadInputTokens).toBe(total);
    });
  }

  it(`同前缀第二轮:几乎全命中(照 ${naive})`, () => {
    const out = deriveKiroUsage(model, ...WARM);
    expect(out.derived.estimatedCacheHitRatio).toBeGreaterThan(0.99);
  });

  it('成本按 Anthropic 标价(写入 / 命中 / 输出)', () => {
    const out = deriveKiroUsage(model, ...WARM);
    const expected =
      out.inputTokens * price.in +
      out.cacheCreationInputTokens * price.write +
      out.cacheReadInputTokens * price.read +
      2 * price.out;
    expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(expected, 12);
  });

  it('dot-form / -thinking 归一到同一 key', () => {
    const base = deriveKiroUsage(model, ...WARM);
    expect(deriveKiroUsage(dotForm, ...WARM)).toEqual(base);
    expect(deriveKiroUsage(`${model}-thinking`, ...WARM)).toEqual(base);
  });
});

describe('deriveKiroUsage — opus-5.5 专属', () => {
  it('长输出冷请求:输出不带未命中溢价,不凭空反演出命中', () => {
    // total 含本轮输出(所有模型都如此);Kiro 对输出按倍率计价、不加溢价(opus-5.5 / opus-5 输出单价比
    // 正好 2.0/2.2)。按这个口径构造冷请求的 credits:prompt 12K 全未命中 + 8K 输出。
    const base = { in: (5e-6 * 2.0) / 2.2, out: (25e-6 * 2.0) / 2.2 };
    const prompt = 12_000;
    const out = 8_000;
    const usd = KIRO_K_IN * base.in * (1.9423 * prompt + out) + KIRO_K_OUT * base.out * out;
    const r = deriveKiroUsage('claude-opus-5-5', prompt + out, out, usd / KIRO_OVERAGE_RATE);
    // 溢价乘到整个 total 上时这里会多出约 0.67 × 8K ≈ 5.3K 的命中
    expect(r.cacheReadInputTokens).toBe(0);
  });

  it('命中前缀 + 新内容:两段各自按命中价 / 未命中价拆开', () => {
    // 按 cold 斜率与 warm 单价手算命中约 27.0K;照 $4 标价反演会是 0
    const out = deriveKiroUsage('claude-opus-5-5', 67380, 2, 0.5870098799336652);
    expect(out.cacheReadInputTokens).toBeGreaterThan(26_000);
    expect(out.cacheReadInputTokens).toBeLessThan(28_000);
  });

  it('覆写只作用于 opus-5.5:opus-5 同尺寸冷请求照旧反演不出命中', () => {
    const out = deriveKiroUsage('claude-opus-5', 55209, 2, 0.3836536539966833);
    expect(out.cacheReadInputTokens).toBeLessThan(55209 * 0.01);
    expect(
      deriveKiroUsage('claude-opus-5', 55235, 2, 0.2044306302819237).derived.estimatedCacheHitRatio,
    ).toBeGreaterThan(0.99);
  });
});

describe('deriveKiroUsage — sonnet-5.5 专属', () => {
  it('命中价与 sonnet-5 相同:同尺寸重发拆出的命中一致', () => {
    const s55 = deriveKiroUsage('claude-sonnet-5-5', 38825, 2, 0.08546061441127699);
    const s5 = deriveKiroUsage('claude-sonnet-5', 38842, 2, 0.08545845852404646);
    expect(
      Math.abs(s55.derived.estimatedCacheHitRatio - s5.derived.estimatedCacheHitRatio),
    ).toBeLessThan(0.01);
  });
});

// ============================================================================
// haiku-5.5:Kiro 计价 = Anthropic 标价 × 0.4617,命中 0.1×,prompt 超过 100K 整单 ×5
// ============================================================================
// 2026-10-24 直打标定(thinking disabled / adaptive low,输出 "OK" / "OK AGAIN" 按 1 / 3 个 token 计)。
// 上游自带约 6442 token 的前缀,同账号连发时恒命中,所以冷请求应反演出约这么多命中而不是 0。
// 行 = [label, total tokens (contextUsage), 可见输出, credits]。

describe('deriveKiroUsage — haiku-5.5 (标价同构 + 100K 分档)', () => {
  const UPSTREAM_PREFIX = 6442;
  const COLD: Array<[string, number, number, number]> = [
    ['cold 10K', 10530, 1, 0.005462388059701492],
    ['cold 71K', 71115, 1, 0.07538903482587064],
    ['cold 95K(低档)', 94949, 1, 0.10289765572139303],
    ['cold 105K(高档)', 105045, 1, 0.572753751243781],
    ['cold 120K(高档)', 120005, 1, 0.6590900696517412],
  ];
  const WARM: Array<[string, number, number, number]> = [
    ['warm 10K', 10560, 3, 0.001295852736318406],
    ['warm 71K', 71140, 3, 0.008288517412935327],
    ['warm 120K(高档,命中同样 ×5)', 120033, 3, 0.06966809950248759],
  ];

  for (const [label, total, out, credits] of COLD) {
    it(`${label}:只反演出上游前缀那段命中`, () => {
      const r = deriveKiroUsage('claude-haiku-5-5', total, out, credits);
      expect(r.derived.derivedStatus).toBe('ok_derived');
      expect(Math.abs(r.cacheReadInputTokens - UPSTREAM_PREFIX)).toBeLessThan(50);
      expect(r.inputTokens + r.cacheCreationInputTokens + r.cacheReadInputTokens).toBe(total);
    });
  }

  for (const [label, total, out, credits] of WARM) {
    it(`${label}:同前缀第二轮几乎全命中`, () => {
      expect(
        deriveKiroUsage('claude-haiku-5-5', total, out, credits).derived.estimatedCacheHitRatio,
      ).toBeGreaterThan(0.99);
    });
  }

  it('分界按 prompt(不含本轮输出)算:100K prompt + 输出不进高档', () => {
    const low = deriveKiroUsage('claude-haiku-5-5', 100_000, 0, 0.01);
    const lowWithOutput = deriveKiroUsage('claude-haiku-5-5', 100_500, 500, 0.01);
    const high = deriveKiroUsage('claude-haiku-5-5', 100_001, 0, 0.01);
    expect(lowWithOutput.derived.claudeEquivalentCostUsd).toBeLessThan(
      high.derived.claudeEquivalentCostUsd,
    );
    // 同样的 credits 落在高档时折成的基价 token 只有 1/5,反演出的命中更多
    expect(high.cacheReadInputTokens).toBeGreaterThan(low.cacheReadInputTokens);
  });

  it('成本按 Anthropic 标价,高档整单 ×5(写入 / 命中 / 输出一起)', () => {
    const price = { in: 0.1e-6, write: 0.125e-6, read: 0.01e-6, out: 0.5e-6 };
    for (const [, total, out, credits] of [...COLD, ...WARM]) {
      const r = deriveKiroUsage('claude-haiku-5-5', total, out, credits);
      const factor = total - out > 100_000 ? 5 : 1;
      const expected =
        factor *
        (r.inputTokens * price.in +
          r.cacheCreationInputTokens * price.write +
          r.cacheReadInputTokens * price.read +
          out * price.out);
      expect(r.derived.claudeEquivalentCostUsd).toBeCloseTo(expected, 14);
    }
  });

  it('命中比例是逐模型实测值,不受 KIRO2CLAUDE_CACHE_READ_RATIO 旋钮影响', () => {
    const args = ['claude-haiku-5-5', 71115, 1, 0.07538903482587064] as const;
    const base = deriveKiroUsage(...args);
    initCacheReadRatio(0.9);
    expect(deriveKiroUsage(...args)).toEqual(base);
  });

  it('dot-form / -thinking 归一到同一 key', () => {
    const args = [120033, 3, 0.06966809950248759] as const;
    const base = deriveKiroUsage('claude-haiku-5-5', ...args);
    expect(deriveKiroUsage('claude-haiku-5.5', ...args)).toEqual(base);
    expect(deriveKiroUsage('claude-haiku-5-5-thinking', ...args)).toEqual(base);
  });
});

// ============================================================================
// GPT-5.6 branch: cache inverted from credits, cost anchored (calibrated 2026-09-23)
// ============================================================================
// 直打 KiroRuntimeService 标定(effort=none、单词输出):cold = 新 conversationId;warm1 =
// 同会话续一轮(上一请求 13626 token 全命中 + 新增 17);resend = 同会话原样重发。
// 输出 "OK" 按 1 个可见 token 计。luna 当时的倍率是 1.1,现为 0.6(上游按倍率计价,见
// GPT_RATE_MULTIPLIER 注释),其 credits 按倍率比换算到现行计价。
const LUNA_RERATE = 0.6 / 1.1;

describe('deriveKiroUsage — GPT branch (cache inverted, cost anchored)', () => {
  // [model, total tokens (contextUsage, 含输出), credits]
  const COLD: Array<[string, number, number]> = [
    ['gpt-5.6-luna', 13626, 0.2490835959369818 * LUNA_RERATE],
    ['gpt-5.6-luna', 49804, 0.9090471116915424 * LUNA_RERATE],
    ['gpt-5.6-sol', 13626, 0.9963343837479272],
    ['gpt-5.6-sol', 49804, 3.6361884467661696],
    ['gpt-5.6-terra', 25693, 0.93842258159204],
  ];
  const RESEND: Array<[string, number, number]> = [
    ['gpt-5.6-luna', 13626, 0.025488073548922047 * LUNA_RERATE],
    ['gpt-5.6-luna', 49804, 0.09148442512437815 * LUNA_RERATE],
    ['gpt-5.6-sol', 13626, 0.10195229419568819],
    ['gpt-5.6-sol', 49804, 0.3659377004975126],
    ['gpt-5.6-terra', 25693, 0.09500168606965172],
  ];

  for (const [model, total, credits] of COLD) {
    it(`${model} cold @${total}: no cache derived, cost anchored to credits×0.04`, () => {
      const out = deriveKiroUsage(model, total, 1, credits);
      expect(out.derived.derivedStatus).toBe('gpt_credit_anchored');
      expect(out.cacheReadInputTokens).toBeLessThan(total * 0.01);
      expect(out.cacheCreationInputTokens).toBe(0);
      expect(out.inputTokens + out.cacheReadInputTokens).toBe(total);
      expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(credits * KIRO_OVERAGE_RATE, 12);
      expect(out.derived.finalCostUsd).toBeCloseTo(credits * KIRO_OVERAGE_RATE, 12);
      expect(out.derived.inputTokensTotal).toBe(total);
    });
  }

  for (const [model, total, credits] of RESEND) {
    it(`${model} same-conversation resend @${total}: ≥99% derived as cache_read`, () => {
      const out = deriveKiroUsage(model, total, 1, credits);
      expect(out.derived.estimatedCacheHitRatio).toBeGreaterThan(0.99);
      expect(out.cacheCreationInputTokens).toBe(0);
      expect(out.inputTokens + out.cacheReadInputTokens).toBe(total);
    });
  }

  it('next turn in the same conversation: cache_read ≈ the previous request total', () => {
    // luna warm1:上一请求(cold)总量 13626,本次 13643
    const out = deriveKiroUsage('gpt-5.6-luna', 13643, 1, 0.025798189635157537 * LUNA_RERATE);
    expect(out.cacheReadInputTokens).toBeGreaterThan(13626 - 50);
    expect(out.cacheReadInputTokens).toBeLessThanOrEqual(13643);
  });

  it('hidden reasoning can only lower the derived cache_read (never over-reports)', () => {
    const base = deriveKiroUsage('gpt-5.6-luna', 13643, 1, 0.025798189635157537 * LUNA_RERATE);
    const withReasoning = deriveKiroUsage(
      'gpt-5.6-luna',
      13643,
      1,
      0.025798189635157537 * LUNA_RERATE + 0.05,
    );
    expect(withReasoning.cacheReadInputTokens).toBeLessThan(base.cacheReadInputTokens);
    // credits 高于冷价(推理 / 输出很多)→ 截到 0,不出现负数
    expect(deriveKiroUsage('gpt-5.6-luna', 13626, 1, 5).cacheReadInputTokens).toBe(0);
  });

  it('同一请求 terra / luna:credits 比等于倍率比,反演出同样的命中', () => {
    // 2026-10-24 同一文档、各自新会话直打
    const terra = deriveKiroUsage('gpt-5.6-terra', 6618, 1, 0.2236597291873964);
    const luna = deriveKiroUsage('gpt-5.6-luna', 6618, 1, 0.060998107960199006);
    expect(luna.cacheReadInputTokens).toBe(terra.cacheReadInputTokens);
  });

  it('prompt 超过 272K 整单 ×2(命中也翻倍):同会话越线的一单仍拆出上一请求全量命中', () => {
    // 2026-10-24 luna 同一 conversationId 三轮:A 冷 264,584;C 加 518 仍低于 272K;B 再加 15K 越线
    const cold = deriveKiroUsage('gpt-5.6-luna', 264_584, 1, 2.6329583069651736);
    expect(cold.cacheReadInputTokens).toBe(0);
    const below = deriveKiroUsage('gpt-5.6-luna', 265_102, 1, 0.2688226051741293);
    expect(Math.abs(below.cacheReadInputTokens - 264_584)).toBeLessThan(100);
    const above = deriveKiroUsage('gpt-5.6-luna', 280_118, 1, 0.8270987034825867);
    expect(Math.abs(above.cacheReadInputTokens - 265_102)).toBeLessThan(100);
  });

  it('272K 分界按 prompt(不含本轮输出)算', () => {
    const credits = 0.5;
    // 同样的 credits,越线时折成一半的基价消耗 → 反演出更多命中
    const at = deriveKiroUsage('gpt-5.6-luna', 272_000, 0, credits);
    const over = deriveKiroUsage('gpt-5.6-luna', 272_001, 0, credits);
    expect(over.cacheReadInputTokens).toBeGreaterThan(at.cacheReadInputTokens);
    // 272,000 prompt + 500 输出:prompt 未越线,与 272,000 同档
    const withOutput = deriveKiroUsage('gpt-5.6-luna', 272_500, 500, credits);
    expect(withOutput.cacheReadInputTokens).toBeLessThan(over.cacheReadInputTokens);
  });

  it('Codex alias (gpt-5-codex) is priced as sol', () => {
    const alias = deriveKiroUsage('gpt-5-codex', 13626, 1, 0.10195229419568819);
    const sol = deriveKiroUsage('gpt-5.6-sol', 13626, 1, 0.10195229419568819);
    expect(alias.derived.derivedStatus).toBe('gpt_credit_anchored');
    expect(alias.cacheReadInputTokens).toBe(sol.cacheReadInputTokens);
  });

  it('case-insensitive: GPT-5.6-Sol still hits the GPT branch', () => {
    const out = deriveKiroUsage('GPT-5.6-Sol', 2000, 50, 0.02);
    expect(out.derived.derivedStatus).toBe('gpt_credit_anchored');
  });

  it('matches mapModel discipline: provider-prefix / whitespace hit, gpt-opus does not', () => {
    // provider 前缀(OpenRouter/LiteLLM 风格)+ 前后空格:mapModel 用 includes 会映射到
    // GPT 上游、按 GPT 真实计费,反演必须也认它,否则 markup(μ>1)下少收费。
    expect(deriveKiroUsage('openai/gpt-5.6-sol', 2000, 50, 0.02).derived.derivedStatus).toBe(
      'gpt_credit_anchored',
    );
    expect(deriveKiroUsage(' gpt-5.6-sol ', 2000, 50, 0.02).derived.derivedStatus).toBe(
      'gpt_credit_anchored',
    );
    // gpt-opus 被 mapModel 路由到 Claude Opus,不含 sol/terra/luna/codex → 不走 GPT 分支。
    expect(deriveKiroUsage('gpt-opus', 2000, 50, 0.02).derived.derivedStatus).not.toBe(
      'gpt_credit_anchored',
    );
  });

  it('multiplier scales finalCostUsd; μ=0 zeroes it (claudeEquiv keeps the anchor)', () => {
    const args: [string, number, number, number] = ['gpt-5.6-sol', 3596, 1, 0.02873918];
    const anchor = 0.02873918 * KIRO_OVERAGE_RATE;
    initCreditDerive(2.5);
    const scaled = deriveKiroUsage(...args);
    expect(scaled.derived.costMultiplier).toBe(2.5);
    expect(scaled.derived.finalCostUsd).toBeCloseTo(anchor * 2.5, 12);
    resetCreditDerive();
    initCreditDerive(0);
    const free = deriveKiroUsage(...args);
    expect(free.derived.finalCostUsd).toBe(0);
    expect(free.derived.claudeEquivalentCostUsd).toBeCloseTo(anchor, 12);
  });

  it('μ<1 floors finalCostUsd at the credit anchor (no undershoot, matches Claude)', () => {
    // 复用 applyFloor:μ<1 时 anchor×μ 跌破上游成本地板,floor 兜住到 anchor(运营商不亏)。
    const credits = 0.02873918;
    const anchor = credits * KIRO_OVERAGE_RATE;
    initCreditDerive(0.5);
    const out = deriveKiroUsage('gpt-5.6-sol', 3596, 1, credits);
    expect(out.derived.finalCostUsd).toBeCloseTo(anchor, 12);
    expect(out.derived.floorApplied).toBe(true);
  });

  it('DEFENSE: GPT never enters the Claude cache-split path even at huge credits', () => {
    // 防御回归:GPT 高 credits(含隐藏 reasoning)绝不能被反推成虚高 tEffIn 再拆成
    // cache_creation(那是 Claude 流程的假设)。gptVariant 在价格表查询前分流。
    const out = deriveKiroUsage('gpt-5.6-sol', 5000, 1, 5.0);
    expect(out.derived.derivedStatus).toBe('gpt_credit_anchored');
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.cacheReadInputTokens).toBe(0);
    expect(out.inputTokens).toBe(5000);
  });

  it('input_tokens=0 → zeroed but still credit-anchored', () => {
    const out = deriveKiroUsage('gpt-5.6-sol', 0, 1, 0.01);
    expect(out.inputTokens).toBe(0);
    expect(out.derived.derivedStatus).toBe('gpt_credit_anchored');
    expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(0.01 * KIRO_OVERAGE_RATE, 12);
  });
});

// ============================================================================
// Model-id normalization: alias vs dated snapshot both hit the price table
// ============================================================================
// Regression guard (found via live kiro-cli test): the priced model is the raw
// wire model; undated aliases (`claude-opus-4-6`) — what Claude Code and most
// clients actually send — must hit the price table, or they fall to
// unknown_model (all input, no cache derivation). normalizeModelId owns all
// model-id canonicalization to the price-table key: dot-form → dash,
// `-thinking` strip, and `-YYYYMMDD` snapshot-date strip, so every variant
// (alias / dated / dot-form / thinking) shares one key via the direct API too.

describe('deriveKiroUsage — model-id normalization to price-table key', () => {
  const ARGS = [10000, 1, 0.05] as const;

  it.each([
    ['opus-4-6 alias', 'claude-opus-4-6'],
    ['opus-4-6 dated snapshot', 'claude-opus-4-6-20260205'],
    ['sonnet-4-6 alias', 'claude-sonnet-4-6'],
    ['sonnet-4-6 dated snapshot', 'claude-sonnet-4-6-20260217'],
    ['opus-4-6 dot-form', 'claude-opus-4.6'],
    ['opus-4-6 dot-form + thinking', 'claude-opus-4.6-thinking'],
  ])('%s prices (ok_derived, not unknown_model)', (_label, model) => {
    const out = deriveKiroUsage(model, ...ARGS);
    expect(out.derived.derivedStatus).toBe('ok_derived');
    expect(out.derived.claudeEquivalentCostUsd).toBeGreaterThan(0);
  });

  it('alias and dated snapshot produce identical breakdown', () => {
    const alias = deriveKiroUsage('claude-opus-4-6', ...ARGS);
    const dated = deriveKiroUsage('claude-opus-4-6-20260205', ...ARGS);
    expect(alias.inputTokens).toBe(dated.inputTokens);
    expect(alias.cacheCreationInputTokens).toBe(dated.cacheCreationInputTokens);
    expect(alias.cacheReadInputTokens).toBe(dated.cacheReadInputTokens);
    expect(alias.derived.claudeEquivalentCostUsd).toBe(dated.derived.claudeEquivalentCostUsd);
  });

  it('dot-form and dash-form map to the same price-table key', () => {
    const dot = deriveKiroUsage('claude-opus-4.6', ...ARGS);
    const dash = deriveKiroUsage('claude-opus-4-6', ...ARGS);
    expect(dot.derived.claudeEquivalentCostUsd).toBe(dash.derived.claudeEquivalentCostUsd);
    expect(dot.cacheReadInputTokens).toBe(dash.cacheReadInputTokens);
  });
});

// ============================================================================
// Extreme boundaries
// ============================================================================

describe('deriveKiroUsage — extreme boundaries', () => {
  it('T_in_total=0 → returns 0 across the board', () => {
    const out = deriveKiroUsage('claude-opus-4-6', 0, 100, 0.01);
    expect(out.inputTokens).toBe(0);
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.cacheReadInputTokens).toBe(0);
  });

  it('credits=0 → cache_read clamped to T_in, hit_ratio=1, cache_write', () => {
    const tIn = 10000;
    const out = deriveKiroUsage('claude-opus-4-6', tIn, 1, 0);
    expect(out.cacheReadInputTokens).toBe(tIn);
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.inputTokens).toBe(0);
    expect(out.derived.derivedStatus).toBe('ok_derived');
    expect(out.derived.estimatedCacheHitRatio).toBe(1);
  });

  it('credits much greater than baseline → cache_read=0, cache_write', () => {
    const out = deriveKiroUsage('claude-opus-4-6', 5000, 1, 1.0);
    expect(out.cacheReadInputTokens).toBe(0);
    expect(out.cacheCreationInputTokens).toBe(4990);
    expect(out.inputTokens).toBe(10);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });
});

// ============================================================================
// Multiplier
// ============================================================================

describe('deriveKiroUsage — cost multiplier', () => {
  it('initCreditDerive(2.5) → finalCostUsd × 2.5', () => {
    initCreditDerive(2.5);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(2.5);
    expect(out.derived.finalCostUsd).toBeCloseTo(out.derived.claudeEquivalentCostUsd * 2.5, 10);
  });

  it('initCreditDerive(0) is allowed (free tier)', () => {
    initCreditDerive(0);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(0);
    expect(out.derived.finalCostUsd).toBe(0);
  });

  it('initCreditDerive(-1) is rejected, multiplier stays 1.0', () => {
    initCreditDerive(-1);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(1.0);
  });

  it('initCreditDerive(NaN) is rejected, multiplier stays 1.0', () => {
    initCreditDerive(Number.NaN);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(1.0);
  });

  it('initCreditDerive(2000) is rejected (the >1000 gate lives in derive), stays 1.0', () => {
    initCreditDerive(2000);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(1.0);
  });

  it('initCreditDerive returns whether the value was applied', () => {
    expect(initCreditDerive(2.5)).toBe(true);
    expect(initCreditDerive(0)).toBe(true);
    expect(initCreditDerive(2000)).toBe(false);
    expect(initCreditDerive(-1)).toBe(false);
    expect(initCreditDerive(Number.NaN)).toBe(false);
  });

  it('resetCreditDerive() returns multiplier to 1.0', () => {
    initCreditDerive(3.0);
    resetCreditDerive();
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.costMultiplier).toBe(1.0);
  });
});

// ============================================================================
// Upstream cost floor: finalCostUsd >= credits × KIRO_OVERAGE_RATE (0.04)
// ============================================================================

describe('deriveKiroUsage — upstream cost floor', () => {
  it('floor activates when claudeUsd × multiplier < credits × 0.04', () => {
    // tiny multiplier: 0.0259 × 0.01 = 0.000259, floor = 0.029191 × 0.04 = 0.001168
    initCreditDerive(0.01);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.floorApplied).toBe(true);
    expect(out.derived.finalCostUsd).toBeCloseTo(0.029191 * KIRO_OVERAGE_RATE, 10);
  });

  it('floorApplied=false when algorithm value exceeds floor', () => {
    // default multiplier=1.0: claudeUsd ≈ 0.0259 > floor 0.001168
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.floorApplied).toBe(false);
    expect(out.derived.finalCostUsd).toBeCloseTo(out.derived.claudeEquivalentCostUsd, 10);
  });

  it('multiplier=0 bypasses floor (explicit free tier)', () => {
    initCreditDerive(0);
    const out = deriveKiroUsage('claude-opus-4-6', 4177, 1, 0.029191);
    expect(out.derived.floorApplied).toBe(false);
    expect(out.derived.finalCostUsd).toBe(0);
  });

  it('unknown_model + multiplier=1 still hits floor (claudeUsd=0)', () => {
    // unknown model → claudeUsd=0, even with multiplier=1 the algo USD is 0,
    // so floor `credits × 0.04` always wins
    const out = deriveKiroUsage('mistral-large', 5000, 100, 0.01);
    expect(out.derived.claudeEquivalentCostUsd).toBe(0);
    expect(out.derived.floorApplied).toBe(true);
    expect(out.derived.finalCostUsd).toBeCloseTo(0.01 * KIRO_OVERAGE_RATE, 10);
  });

  it('floor protects below_threshold path too', () => {
    // tiny request, multiplier=0.001 → claudeUsd × m is microscopic
    initCreditDerive(0.001);
    const out = deriveKiroUsage('claude-opus-4-6', 100, 5, 0.001);
    expect(out.derived.derivedStatus).toBe('below_threshold');
    expect(out.derived.floorApplied).toBe(true);
    expect(out.derived.finalCostUsd).toBeCloseTo(0.001 * KIRO_OVERAGE_RATE, 10);
  });
});

// ============================================================================
// amazon-ergo: same inversion as GPT, its own rates (calibrated 2026-12-17)
// ============================================================================

describe('deriveKiroUsage — amazon-ergo', () => {
  // [inputTokensTotal, credits],单词级输出
  const cold: Array<[number, number]> = [
    [19_426, 0.6095],
    [66_030, 2.072098],
    [159_143, 4.99019],
  ];
  const resent: Array<[number, number]> = [
    [66_011, 0.064034],
    [159_136, 0.152002],
  ];

  it.each(cold)('cold %d tokens derives (almost) no cache', (total, credits) => {
    const out = deriveKiroUsage('amazon-ergo', total, 1, credits);
    expect(out.derived.derivedStatus).toBe('credit_anchored');
    expect(out.cacheReadInputTokens / total).toBeLessThan(0.005);
  });

  it.each(resent)('same-conversation resend of %d tokens derives a full hit', (total, credits) => {
    const out = deriveKiroUsage('amazon-ergo', total, 1, credits);
    expect(out.cacheReadInputTokens / total).toBeGreaterThan(0.99);
  });

  it('output is priced at 3× input: a long cold answer still derives no cache', () => {
    // prompt 6892、输出 10347(64K 输出上限那一点同一比例)
    const out = deriveKiroUsage('amazon-ergo', 17_239, 10_347, 1.18723);
    expect(out.cacheReadInputTokens).toBeLessThan(100);
  });

  it('cost is anchored to credits and the identity holds', () => {
    const out = deriveKiroUsage('amazon-ergo', 66_011, 500, 0.2);
    expect(out.derived.claudeEquivalentCostUsd).toBeCloseTo(0.2 * 0.04, 12);
    expect(out.cacheCreationInputTokens).toBe(0);
    expect(out.inputTokens + out.cacheReadInputTokens).toBe(66_011);
  });
});

// ============================================================================
// Protocol identity invariant
// ============================================================================

describe('deriveKiroUsage — Anthropic protocol identity', () => {
  // Cover all derivedStatus paths to ensure identity holds everywhere.
  const fixtures: Array<[string, string, number, number, number]> = [
    ['ok_derived Opus', 'claude-opus-4-6', 5000, 100, 0.05],
    ['ok_derived Sonnet', 'claude-sonnet-4-6', 5907, 108, 0.033963],
    ['below_threshold', 'claude-opus-4-6', 100, 5, 0.001],
    ['unknown_model', 'mistral-large', 5000, 100, 0.05],
    ['gpt_credit_anchored', 'gpt-5.6-sol', 3596, 1, 0.02873918],
    ['credit_anchored', 'amazon-ergo', 66_011, 1, 0.064034],
  ];

  for (const [label, model, tIn, tOut, credits] of fixtures) {
    it(`${label}: input + creation + read === inputTokensTotal`, () => {
      const out = deriveKiroUsage(model, tIn, tOut, credits);
      expect(out.inputTokens + out.cacheCreationInputTokens + out.cacheReadInputTokens).toBe(tIn);
      expect(out.derived.inputTokensTotal).toBe(tIn);
    });
  }
});

// ============================================================================
// Cache-read ratio knob (KIRO2CLAUDE_CACHE_READ_RATIO override)
// ============================================================================
// The measured default is KIRO_CACHE_READ_RATIO; initCacheReadRatio overrides
// the inversion divisor as an explicit display/policy knob. afterEach's
// resetCreditDerive restores the measured default between tests.

describe('initCacheReadRatio — cache-read ratio knob', () => {
  // A partial-hit request under the measured default: opus xs derives ~1.9% hit
  // (cacheRead≈79). Used to show the knob amplifies the reported split.
  const ARGS = ['claude-opus-4-6', 4177, 1, 0.029191] as const;

  it('measured default leaves the faithful inversion unchanged', () => {
    const out = deriveKiroUsage(...ARGS);
    // Matches the golden "Opus xs_in_xs_out" point (cacheRead≈79).
    expect(out.cacheReadInputTokens).toBeGreaterThanOrEqual(69);
    expect(out.cacheReadInputTokens).toBeLessThanOrEqual(89);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });

  it('raising the ratio to 0.99 inflates the reported cache_read split', () => {
    const base = deriveKiroUsage(...ARGS);
    initCacheReadRatio(0.99);
    const hi = deriveKiroUsage(...ARGS);
    expect(hi.cacheReadInputTokens).toBeGreaterThan(base.cacheReadInputTokens);
    expect(hi.derived.estimatedCacheHitRatio).toBeGreaterThan(base.derived.estimatedCacheHitRatio);
    // Protocol identity still holds under the override.
    expect(hi.inputTokens + hi.cacheCreationInputTokens + hi.cacheReadInputTokens).toBe(4177);
  });

  it('a partial-hit request saturates to 100% under 0.99', () => {
    // Sonnet steady golden (cacheRead≈3308 / ~79% at default) → clamps to full.
    initCacheReadRatio(0.99);
    const out = deriveKiroUsage('claude-sonnet-4-6', 4173, 1, 0.011136);
    expect(out.cacheReadInputTokens).toBe(4173);
    expect(out.derived.estimatedCacheHitRatio).toBe(1);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });

  it('a genuine full-price miss stays 0% even at 0.99 (cold-start ceiling)', () => {
    // credits high enough that tEffIn >= inputTokensTotal → cacheRead=0 branch,
    // which the ratio knob never touches.
    initCacheReadRatio(0.99);
    const out = deriveKiroUsage('claude-opus-4-6', 5000, 1, 1.0);
    expect(out.cacheReadInputTokens).toBe(0);
    expect(out.derived.derivedStatus).toBe('ok_derived');
  });

  it.each([
    ['ratio == 1 (divisor zero)', 1],
    ['ratio > 1 (divisor negative)', 1.5],
    ['negative ratio', -0.1],
    ['NaN', Number.NaN],
  ])('rejects invalid %s, keeping measured default', (_label, bad) => {
    const base = deriveKiroUsage(...ARGS);
    initCacheReadRatio(bad);
    const after = deriveKiroUsage(...ARGS);
    expect(after.cacheReadInputTokens).toBe(base.cacheReadInputTokens);
    expect(after.derived.estimatedCacheHitRatio).toBe(base.derived.estimatedCacheHitRatio);
  });

  it('resetCreditDerive restores the measured default after an override', () => {
    const base = deriveKiroUsage(...ARGS);
    initCacheReadRatio(0.99);
    resetCreditDerive();
    const restored = deriveKiroUsage(...ARGS);
    expect(restored.cacheReadInputTokens).toBe(base.cacheReadInputTokens);
    expect(restored.derived.estimatedCacheHitRatio).toBe(base.derived.estimatedCacheHitRatio);
  });

  it('boundary: ratio 0 is accepted (conservative attribution)', () => {
    // ratio 0 → divisor 1 → cacheRead = (Tin - tEffIn), the most conservative
    // non-degenerate attribution. Must be accepted (not rejected like <0).
    const base = deriveKiroUsage(...ARGS);
    initCacheReadRatio(0);
    const out = deriveKiroUsage(...ARGS);
    expect(out.cacheReadInputTokens).toBeLessThanOrEqual(base.cacheReadInputTokens);
  });
});

// ============================================================================
// Plugin register — env parsing edge cases (whitespace coercion + effective log)
// ============================================================================
// Regression guard: Number("  ") === 0, so a whitespace-only env value would
// silently become multiplier 0 (free-tier, revenue zeroed) or ratio 0 (divisor
// 1 → over-billing). parseEnvNumber treats blank/whitespace as "unset".
// afterEach's resetCreditDerive clears the module state register() mutates.

describe('DerivedPlugin.register — env parsing', () => {
  const PARTIAL = ['claude-opus-4-6', 4177, 1, 0.029191] as const;

  // Minimal PluginContext: register() only touches env / logger / registerHook.
  function makeCtx(env: NodeJS.ProcessEnv) {
    const logs: { info: object[]; warn: object[] } = { info: [], warn: [] };
    const ctx = {
      app: undefined,
      apiKey: 'test-key',
      env,
      logger: {
        info: (obj: object) => logs.info.push(obj),
        warn: (obj: object) => logs.warn.push(obj),
        error: () => {},
      },
      registerHook: { onUsageFinish: () => {} },
      getCapability: () => undefined,
    } as unknown as PluginContext;
    return { ctx, logs };
  }

  it('whitespace-only CACHE_READ_RATIO is treated as unset, not ratio 0', async () => {
    await plugin.register(makeCtx({ KIRO2CLAUDE_CACHE_READ_RATIO: '   ' }).ctx);
    const ws = deriveKiroUsage(...PARTIAL);
    resetCreditDerive();
    await plugin.register(makeCtx({}).ctx);
    const unset = deriveKiroUsage(...PARTIAL);
    // Whitespace must behave identically to unset (measured default), NOT ratio 0.
    expect(ws.cacheReadInputTokens).toBe(unset.cacheReadInputTokens);
  });

  it('explicit "0" CACHE_READ_RATIO is honored and differs from the default', async () => {
    await plugin.register(makeCtx({}).ctx);
    const def = deriveKiroUsage(...PARTIAL);
    resetCreditDerive();
    await plugin.register(makeCtx({ KIRO2CLAUDE_CACHE_READ_RATIO: '0' }).ctx);
    const zero = deriveKiroUsage(...PARTIAL);
    // ratio 0 → divisor 1 → fewer cacheRead tokens than the measured default.
    expect(zero.cacheReadInputTokens).toBeLessThan(def.cacheReadInputTokens);
  });

  it('whitespace-only COST_MULTIPLIER falls back to 1.0, not free-tier 0', async () => {
    await plugin.register(makeCtx({ KIRO2CLAUDE_COST_MULTIPLIER: '  ' }).ctx);
    const out = deriveKiroUsage(...PARTIAL);
    expect(out.derived.costMultiplier).toBe(1);
    expect(out.derived.finalCostUsd).toBeGreaterThan(0);
  });

  it('out-of-range COST_MULTIPLIER logs the EFFECTIVE 1.0, not the rejected value', async () => {
    const { ctx, logs } = makeCtx({ KIRO2CLAUDE_COST_MULTIPLIER: '5000' });
    await plugin.register(ctx);
    const registered = logs.info.find((o) => 'multiplier' in o) as
      | { multiplier: number }
      | undefined;
    expect(registered?.multiplier).toBe(1);
  });
});
