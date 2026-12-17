/**
 * Reverse-engineer Kiro `meteringEvent.usage` (credits) into the standard
 * Anthropic Claude API cache usage shape.
 *
 * Closed-form formula fitted offline from credit-calibration data:
 *
 *     credits ≈ (k_in · P_in · T_eff + k_out · P_out · T_out) / overage_rate
 *     T_eff   = T_nonread + KIRO_CACHE_READ_RATIO · T_cache_read
 *
 * with k_in = 0.0556, k_out = 0.6705 fitted on Opus cache-miss data
 * (R²=0.9999).
 *
 * Two DISTINCT cache economics live in this file — do not conflate them:
 * the credits equation (and therefore the INVERSION divisor) uses Kiro's
 * own cache-hit price ratio (KIRO_CACHE_READ_RATIO — value, provenance and
 * refit guidance live in its jsdoc), while the Anthropic public cache
 * prices in CLAUDE_PRICE_USD_PER_TOK are used ONLY to price the derived
 * breakdown into `claudeEquivalentCostUsd`.
 *
 * Given (model, input_tokens_total, output_tokens, credits) we solve for
 * `T_eff_in` (the "uncached-equivalent" input volume), then compare with
 * the upstream-reported total to attribute the difference as cache_read.
 * cache_creation vs uncached split: measured against real Claude Code via
 * `claude -p` + raw request capture (genuine Anthropic
 * usage) — the non-read remainder is written to cache (cache_creation) except a
 * small fixed input tail (CLAUDE_CODE_INPUT_TAIL_TOKENS ~10, constant structural
 * framing, not user content). This holds for both cold start (cacheRead=0 → all
 * creation) and steady state (large cacheRead → small creation): the main path
 * attributes `input = min(nonRead, tail)` and the rest → cache_creation; only
 * `below_threshold` (whole prompt too small to cache) stays pure input.
 * Kiro shows no separate cache-WRITE premium — UUID-clean first sends sit
 * on the plain k_in line — so writes need no extra term in the inversion.
 * Exception: models in KIRO_BILLING bill non-read input at a premium over
 * their base price (see there); the inversion generalizes to
 *     T_eff = missPremium · T_nonread + KIRO_CACHE_READ_RATIO · T_cache_read
 * The premium applies to prompt input only: `inputTokensTotal` also contains
 * this turn's output (true for every model), which is billed at the output
 * rate, so the all-miss baseline is `missPremium · (T − v) + v` with v the
 * visible-output estimate. For missPremium = 1 this is plain T.
 * A KIRO_BILLING entry may also carry its own measured cache-read ratio
 * (replacing KIRO_CACHE_READ_RATIO), and LONG_CONTEXT_TIER scales a whole
 * request once its prompt crosses a length threshold.
 *
 * The Anthropic protocol identity
 *     input_tokens + cache_creation_input_tokens + cache_read_input_tokens
 *       == upstream input_tokens (`inputTokensTotal`)
 * holds for every status.
 *
 * Multi-instance note: like metering-counter, the cost multiplier is a
 * module-level singleton initialized once at startup. There's no shared
 * state across requests, so concurrent calls are safe.
 */

// ============================================================================
// Tunable constants (fitted offline from credit-calibration data)
// ============================================================================

export const KIRO_K_IN = 0.0556;
export const KIRO_K_OUT = 0.6705;
export const KIRO_OVERAGE_RATE = 0.04;
/**
 * Kiro's cached-input price as a fraction of its base price — the
 * inversion divisor is (missPremium - this), missPremium = 1 unless the
 * model is in KIRO_BILLING. Measured from same-prompt resend
 * probes: opus-4.8 @37k = 0.52758 (two independent anchor pairs,
 * bit-reproducible); sonnet anchors land within 0.3%. Constant pinned to
 * the opus anchor (0.5276) — opus dominates typical traffic and is
 * the only deterministic multi-anchor measurement. NOT the Anthropic
 * 0.1× cache-read price — using that here caps the derivable hit ratio
 * at ~52%, so derived cache ratios plateau around 30% on real (~99%
 * cached) traffic.
 *
 * Probe scripts + raw data live outside this repo (offline calibration
 * dataset, not shipped) — rerun those to refit if upstream changes its
 * cache discount (symptom: estimatedCacheHitRatio drifts and true
 * full-hit resends stop deriving ~1.0).
 *
 * This is the MEASURED default. It can be overridden at runtime via the
 * `KIRO2CLAUDE_CACHE_READ_RATIO` env (see index.ts → `initCacheReadRatio`),
 * but that is a deliberate DISPLAY/POLICY knob, NOT a recalibration:
 * raising it inflates the reported `cache_read` split (and lowers
 * `claudeEquivalentCostUsd`, since cache_read prices at 0.1×), diverging the
 * wire numbers from what upstream actually billed. It cannot exceed the real
 * aggregate ceiling (~87.7% on typical traffic — cold-start input can
 * never enter the cache_read numerator), and values ≥1 are rejected
 * (divisor `missPremium - ratio` would hit zero / go negative for
 * missPremium = 1 models). Leave it unset to keep
 * the faithful, measurement-backed inversion.
 */
export const KIRO_CACHE_READ_RATIO = 0.5276;

// ============================================================================
// Claude API public pricing (USD per token)
// ============================================================================

interface ClaudePrice {
  in: number;
  out: number;
  cacheRead: number;
  cacheCreation: number;
}

// Haiku 5.5 是 prompt ≤100K 时的标价;超过 100K 整单 ×5,见 LONG_CONTEXT_TIER
const HAIKU_5_5_PRICE: ClaudePrice = {
  in: 0.1e-6,
  out: 0.5e-6,
  cacheRead: 0.01e-6,
  cacheCreation: 0.125e-6,
};

const CLAUDE_PRICE_USD_PER_TOK: ReadonlyMap<string, ClaudePrice> = new Map([
  ['claude-haiku-5-5', HAIKU_5_5_PRICE],
  [
    'claude-sonnet-4-6',
    {
      in: 3e-6,
      out: 15e-6,
      cacheRead: 0.3e-6,
      cacheCreation: 3.75e-6,
    },
  ],
  // $2/$10 已转为标准价(原定 2026-09-01 涨到 $3/$15 取消);Kiro 计价仍同 sonnet-4.6,见 KIRO_BILLING
  [
    'claude-sonnet-5',
    {
      in: 2e-6,
      out: 10e-6,
      cacheRead: 0.2e-6,
      cacheCreation: 2.5e-6,
    },
  ],
  // Sonnet 5.5 单价与 Sonnet 5 逐项相同,命中是通行的 0.1×
  [
    'claude-sonnet-5-5',
    {
      in: 2e-6,
      out: 10e-6,
      cacheRead: 0.2e-6,
      cacheCreation: 2.5e-6,
    },
  ],
  [
    'claude-opus-4-6',
    {
      in: 5e-6,
      out: 25e-6,
      cacheRead: 0.5e-6,
      cacheCreation: 6.25e-6,
    },
  ],
  [
    'claude-opus-4-7',
    {
      in: 5e-6,
      out: 25e-6,
      cacheRead: 0.5e-6,
      cacheCreation: 6.25e-6,
    },
  ],
  [
    'claude-opus-4-8',
    {
      in: 5e-6,
      out: 25e-6,
      cacheRead: 0.5e-6,
      cacheCreation: 6.25e-6,
    },
  ],
  // Opus 5 单价与 Opus 4.8 逐项相同（platform.claude.com/pricing 实测）。key 用
  // dash-form 'claude-opus-5'：上游 modelId 本就无小数点，normalizeModelId 对
  // 'claude-opus-5' / 'claude-opus-5-thinking' 归一到此 key（-5 尾不被当日期）。
  [
    'claude-opus-5',
    {
      in: 5e-6,
      out: 25e-6,
      cacheRead: 0.5e-6,
      cacheCreation: 6.25e-6,
    },
  ],
  // Opus 5.5:缓存命中 0.05×($0.20),不是通行的 0.1×。Kiro 计价偏离单价线,反演见 KIRO_BILLING
  [
    'claude-opus-5-5',
    {
      in: 4e-6,
      out: 20e-6,
      cacheRead: 0.2e-6,
      cacheCreation: 5e-6,
    },
  ],
]);

interface KiroBilling {
  /** Kiro 基价(USD/token,与价格表同口径代入 k_in / k_out) */
  in: number;
  out: number;
  /** 未命中输入 = missPremium × 基价;命中 = 命中比例 × 基价 */
  missPremium: number;
  /** 逐模型实测的命中比例;缺省用全局 `_cacheReadRatio`(该旋钮不作用于填了这一项的模型) */
  cacheReadRatio?: number;
}

/**
 * Kiro 按上游 rateMultiplier 计价(opus / sonnet 同尺寸直打:同样的 token,credits ∝ 倍率),基价 = k_in /
 * k_out 标定线上 opus 的 $5 / $25 × 倍率 / 2.2。
 */
function kiroBilling(rateMultiplier: number, missPremium = 1): KiroBilling {
  return { in: (5e-6 * rateMultiplier) / 2.2, out: (25e-6 * rateMultiplier) / 2.2, missPremium };
}

/**
 * Kiro 计价与 Anthropic 标价同构(命中、输出相对未命中输入的比例都同标价),整体 × `usdPerListUsd`。反演把
 * T 里的本轮输出按基价计入(见 `allMiss`),所以 `out` 只留输出比输入贵出的那部分。
 */
function kiroBillingFromList(price: ClaudePrice, usdPerListUsd: number): KiroBilling {
  return {
    in: (usdPerListUsd * price.in) / KIRO_K_IN,
    out: (usdPerListUsd * (price.out - price.in)) / KIRO_K_OUT,
    missPremium: 1,
    cacheReadRatio: price.cacheRead / price.in,
  };
}

/**
 * Anthropic 标价明显偏离 Kiro 倍率线的模型,反演改用这里的 Kiro 计价;价格表只管
 * `claudeEquivalentCostUsd`。没列的模型直接用价格表单价反演:opus 系正在线上,sonnet-4.6 高 1.5%。实测证据与
 * 标定入口见 PITFALLS「支持哪些模型」。
 *
 * - sonnet-5:1.3x,Kiro 计价与 sonnet-4.6 逐项相同;标价降到 $2/$10 后离开倍率线。
 * - opus-5.5:2.0x,命中与输出按倍率缩放,未命中输入另加 1.942 倍基价。
 * - sonnet-5.5:1.3x,命中与输出同 sonnet-5,未命中输入另加 1.942 倍基价。
 * - haiku-5.5:标 0.06x 但不在倍率线上,而是 Anthropic 标价 × 0.4617(11.54 credit/$):未命中、命中
 *   (0.1×)、输出三项都同比;prompt 超过 100K 另见 LONG_CONTEXT_TIER。
 */
const KIRO_BILLING: ReadonlyMap<string, KiroBilling> = new Map([
  ['claude-sonnet-5', kiroBilling(1.3)],
  ['claude-sonnet-5-5', kiroBilling(1.3, 1.9423)],
  ['claude-opus-5-5', kiroBilling(2.0, 1.9423)],
  ['claude-haiku-5-5', kiroBillingFromList(HAIKU_5_5_PRICE, 0.4617)],
]);

/**
 * 按 prompt 长度分档计价的模型:prompt(含命中,不含本轮输出)超过 `thresholdTokens` 时整单 × `factor`,
 * Anthropic 标价与 Kiro 计价同一分界、同一倍数。haiku-5.5(2026-10-24 直打):95K 冷请求仍在低档线上,
 * 105K / 120K 冷请求与 120K 命中都恰为低档 × 5.000,是整单加价、不是只有超出部分加价。
 */
interface LongContextTier {
  thresholdTokens: number;
  factor: number;
}

const LONG_CONTEXT_TIER: ReadonlyMap<string, LongContextTier> = new Map([
  ['claude-haiku-5-5', { thresholdTokens: 100_000, factor: 5 }],
]);

/** Anthropic 最小可缓存前缀(prompt-caching 文档,各平台一致);随代际不单调。 */
const MODEL_CACHE_THRESHOLD: ReadonlyMap<string, number> = new Map([
  ['claude-haiku-5-5', 512],
  ['claude-sonnet-4-6', 1024],
  ['claude-sonnet-5', 1024],
  ['claude-sonnet-5-5', 512],
  ['claude-opus-4-6', 4096],
  ['claude-opus-4-7', 2048],
  ['claude-opus-4-8', 1024],
  ['claude-opus-5', 512],
  ['claude-opus-5-5', 512],
]);

/**
 * Fixed `input_tokens` tail kept on the main (cacheable) path. Captured from
 * real Claude Code (claude -p + raw request capture): Claude
 * Code puts its last `cache_control` breakpoint on the FINAL message block, so no
 * user content falls outside the cache — yet Anthropic still reports a small,
 * CONSTANT `input_tokens` (~10, independent of prompt size: a 1-token "hi" and a
 * 40k-token prompt both bill input_tokens=10). It is per-request structural/turn
 * framing, not user content. We attribute `input = min(nonRead, this)` and put
 * the rest on cache_creation, so the wire mirrors real Claude Code instead of a
 * bare 0. Model-independent (framing, not content); credits can't recover it
 * anyway (input and creation are same-priced in Kiro), so this is a display knob.
 */
const CLAUDE_CODE_INPUT_TAIL_TOKENS = 10;

// ============================================================================
// Public types
// ============================================================================

export type DerivedStatus =
  | 'unknown_model'
  | 'below_threshold'
  | 'ok_derived'
  // GPT-5.6 分支(sol/terra/luna 及 Codex 别名):成本锚定 credits,缓存由 credits 反演;
  // 下游可能已依赖这个取值,勿改名。含义见 `creditAnchoredBreakdown` 头注释。
  | 'gpt_credit_anchored'
  // amazon-ergo:算法同上,系数不同(`ERGO_RATES`)。
  | 'credit_anchored';

/** Metadata sub-object attached as `usage.kiro_derived` on responses. */
export interface KiroDerivedMetadata {
  inputTokensTotal: number;
  estimatedCacheHitRatio: number;
  claudeEquivalentCostUsd: number;
  finalCostUsd: number;
  costMultiplier: number;
  derivedStatus: DerivedStatus;
  /**
   * True when the per-request upstream cost floor (`credits × KIRO_OVERAGE_RATE`)
   * exceeded `claudeEquivalentCostUsd × multiplier` and was used as `finalCostUsd`.
   * Always false when `multiplier === 0` (explicit free-tier bypass).
   */
  floorApplied: boolean;
}

/**
 * The full breakdown returned by `deriveKiroUsage`. The handler reads
 * `inputTokens` / `cacheCreationInputTokens` / `cacheReadInputTokens` to
 * fill the top-level Anthropic-protocol `usage` fields, and attaches
 * `derived` as the `kiro_derived` sub-object.
 */
export interface DerivedUsageBreakdown {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  derived: KiroDerivedMetadata;
}

// ============================================================================
// Module-level singleton: cost multiplier
// ============================================================================

let _multiplier = 1.0;

/**
 * Effective cache-read price ratio in the inversion divisor `(missPremium - this)`.
 * Defaults to the MEASURED constant; overridable via `initCacheReadRatio`
 * (env `KIRO2CLAUDE_CACHE_READ_RATIO`) as an explicit display/policy knob.
 */
let _cacheReadRatio = KIRO_CACHE_READ_RATIO;

/**
 * Set the cost multiplier — the single gate for its range. Accepts `[0, 1000]`;
 * non-finite / negative / `>1000` are rejected (returns `false`), leaving the
 * current value in place. Returns whether the value was applied so the env-layer
 * caller can log the *effective* outcome without re-encoding the bound.
 * `multiplier === 0` is an explicit free-tier bypass (see `applyFloor`).
 */
export function initCreditDerive(multiplier: number): boolean {
  if (!Number.isFinite(multiplier) || multiplier < 0 || multiplier > 1000) {
    return false;
  }
  _multiplier = multiplier;
  return true;
}

/**
 * Override the cache-read price ratio (inversion divisor). This is the single
 * gate for the `[0, 1)` invariant: `≥1` (divisor `missPremium - ratio` → 0 / negative
 * when missPremium = 1)
 * and negatives are rejected, leaving the measured default in place. Returns
 * whether the override was applied so the env-layer caller can log the outcome
 * (structured, through its own logger) without re-encoding the bound. A
 * deliberate display/policy knob — see the `KIRO_CACHE_READ_RATIO` jsdoc for
 * the trade-offs (inflated cache_read, lowered claudeEquivalentCostUsd, ~87.7%
 * aggregate ceiling).
 */
export function initCacheReadRatio(ratio: number): boolean {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio >= 1) {
    return false;
  }
  _cacheReadRatio = ratio;
  return true;
}

export function resetCreditDerive(): void {
  _multiplier = 1.0;
  _cacheReadRatio = KIRO_CACHE_READ_RATIO;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Collapse model-id variants to one price-table key — the single place that
 * defines the key space, so the exported API and the wire path canonicalize
 * identically. On the wire path the host hands over `kiro.pricedModel`, the
 * upstream id its `mapModel` resolved (dot-form: `claude-opus-4.6`,
 * `claude-opus-5.5`), so client spellings core already accepts (`[1m]`, provider
 * prefixes, case) never reach here. Direct callers and hosts that predate that
 * key may still pass a raw client name: an alias (`claude-opus-4-6`), a dated
 * snapshot (`claude-opus-4-6-20260205`), or a `-thinking` variant. Normalize
 * non-leading dots to dashes, strip `-thinking`, then strip a trailing
 * `-20YYMMDD` snapshot date — anchored to a `20xx` year so an arbitrary 8-digit
 * tail (e.g. `-12345678`) is NOT mistaken for a date — so all of them map to the
 * undated dash-form key. (Alias `-4-6`/`-5` tails aren't dates → kept.)
 */
function normalizeModelId(model: string): string {
  // Dot-form → dash-form: upstream ids carry dots, the table is keyed dash-form.
  const dashed = model.replace(/(?<=\w)\.(?=\w)/g, '-');
  const noThinking = dashed.endsWith('-thinking') ? dashed.slice(0, -'-thinking'.length) : dashed;
  return noThinking.replace(/-20\d{6}$/, '');
}

/**
 * GPT 判别 + 变体(决定上游倍率)—— 与 core `mapModel` 的 GPT 分支**同规则**(`includes('gpt')` + 变体
 * token sol/terra/luna/codex),而非宽泛的 `startsWith('gpt')`。理由:`mapModel` 用
 * `includes` 路由,故 provider 前缀(`openai/gpt-5.6-sol`)、前后空格也会被映射到 GPT
 * 上游、按 GPT 真实计费;若这里用 `startsWith` 会漏判它们 → 误落 Claude 价格表 →
 * `unknown_model`,在 markup(μ>1)下少收费。反之 `gpt-opus`(被 `mapModel` 路由到
 * Claude Opus)不含变体 token → 不误命中。plugin 不能 import core,故复制判定 token
 * ——新增 GPT 变体时需与 `converter.ts` 的 `mapModel` 同步。大小写由 `toLowerCase` 兜。
 * 判定顺序同 `mapModel`:sol → terra → luna → codex 别名归 sol。
 */
function gptVariant(model: string): keyof typeof GPT_RATE_MULTIPLIER | undefined {
  const lower = model.toLowerCase();
  if (!lower.includes('gpt')) return undefined;
  if (lower.includes('sol')) return 'sol';
  if (lower.includes('terra')) return 'terra';
  if (lower.includes('luna')) return 'luna';
  if (lower.includes('codex')) return 'sol';
  return undefined;
}

/** 本单的分档倍数:prompt 超过分界时取 `factor`,没有分档或没超过时为 1。 */
function tierFactor(tier: LongContextTier | undefined, promptTokens: number): number {
  return tier !== undefined && promptTokens > tier.thresholdTokens ? tier.factor : 1;
}

function clamp(n: number, lo: number, hi: number): number {
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

/**
 * Apply the per-request upstream cost floor: `finalUsd` never falls below
 * `credits × KIRO_OVERAGE_RATE`. Setting `multiplier === 0` is treated as an
 * explicit free-tier bypass (no floor applied).
 */
function applyFloor(
  claudeUsd: number,
  credits: number,
): {
  finalUsd: number;
  floorApplied: boolean;
} {
  if (_multiplier === 0) {
    return { finalUsd: 0, floorApplied: false };
  }
  const algoUsd = claudeUsd * _multiplier;
  const floorUsd = credits * KIRO_OVERAGE_RATE;
  if (floorUsd > algoUsd) {
    return { finalUsd: floorUsd, floorApplied: true };
  }
  return { finalUsd: algoUsd, floorApplied: false };
}

function passthroughBreakdown(
  inputTokensTotal: number,
  outputTokens: number,
  credits: number,
  cp: ClaudePrice | undefined,
  status: DerivedStatus,
): DerivedUsageBreakdown {
  const claudeUsd = cp == null ? 0 : inputTokensTotal * cp.in + outputTokens * cp.out;
  const { finalUsd, floorApplied } = applyFloor(claudeUsd, credits);
  return {
    inputTokens: inputTokensTotal,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    derived: {
      inputTokensTotal,
      estimatedCacheHitRatio: 0,
      claudeEquivalentCostUsd: claudeUsd,
      finalCostUsd: finalUsd,
      costMultiplier: _multiplier,
      derivedStatus: status,
      floorApplied,
    },
  };
}

// ============================================================================
// GPT-5.6 pricing (fitted 2026-09 against the KiroRuntimeService target)
// ============================================================================

/**
 * GPT 的 credit 公式(2026-09-23 直打标定,effort=none + 单词输出压掉推理与输出):
 *
 *     credits = 倍率 × [ GPT_K_IN · (未命中 + GPT_CACHE_READ_RATIO · 命中) + GPT_K_OUT · 输出 ]
 *
 * - luna 冷请求 13.6K / 25.7K / 49.8K / 98.0K token 四点共线,斜率 ÷ 1.1 = GPT_K_IN;sol / terra
 *   逐点等于 luna × 4 / × 2,即上游 `rateMultiplier`(当时 4.4 / 2.2 / 1.1)。luna 后来降到 0.6:
 *   2026-10-24 同一请求 terra / luna 的 credits 比 0.2727 = 0.6 / 2.2,仍严格按倍率计价。
 * - 同 conversationId 重发:斜率恰为冷价的 1/10 → 缓存价 0.1×(OpenAI 公开折扣),命中 = 同会话
 *   此前请求的前缀,只差约 7 token 的固定尾巴。**换 conversationId 完全不命中**,每请求
 *   随机 id 测不出任何缓存。
 * - 输出:数到 100 / 400 / 1600 的差分,GPT_K_OUT / GPT_K_IN = 6.66(公开价 $1.5 / $10 同比)。
 * - `kiro.inputTokens`(contextUsage × 窗口)**含本次输出**(可见 + 推理),所有模型都如此。
 */
const GPT_K_IN = 1.6584e-5;
const GPT_K_OUT = 1.1048e-4;
const GPT_CACHE_READ_RATIO = 0.1;
/** 上游 `ListAvailableModels` 的 rateMultiplier;新增 GPT 变体时与 core `mapModel` 同改。 */
const GPT_RATE_MULTIPLIER = { sol: 4.4, terra: 2.2, luna: 0.6 } as const;
/**
 * prompt(含命中)超过 272K 时整单 ×2,命中部分同样翻倍(2026-10-24 luna 同会话:265K 命中 + 15K
 * 新内容的一单,按整单 ×2 预测与实测差 0.08%;只对新增加价、不加价分别差 32% / 50%)。
 */
const GPT_LONG_CONTEXT: LongContextTier = { thresholdTokens: 272_000, factor: 2 };

/**
 * amazon-ergo 的 credit 公式(2026-12-17 直打标定),与 GPT 同构:
 *
 *     credits = ERGO_K_IN · (未命中 + ERGO_CACHE_READ_RATIO · 命中) + ERGO_K_OUT · 输出
 *
 * - 冷请求 19.4K / 66.0K / 159.1K token 三点共线,两段斜率 3.138e-5 / 3.134e-5;
 * - 同 conversationId 重发 66.0K / 159.1K 的斜率是冷价的 0.0301;换会话不命中;
 * - 10.3K 与 64K 输出(含不展示的推理)两点,输出 / 输入都是 2.995。
 * 没有观测到长 prompt 加价(冷请求到 159K 仍在线上);更长的没测。
 */
const ERGO_K_IN = 3.135e-5;
const ERGO_K_OUT = 9.39e-5;
const ERGO_CACHE_READ_RATIO = 0.0301;

/** credits 反演用的计价:credit / token(已含倍率)。 */
interface CreditRates {
  kIn: number;
  kOut: number;
  cacheReadRatio: number;
  longContext?: LongContextTier;
  status: DerivedStatus;
}

const ERGO_RATES: CreditRates = {
  kIn: ERGO_K_IN,
  kOut: ERGO_K_OUT,
  cacheReadRatio: ERGO_CACHE_READ_RATIO,
  status: 'credit_anchored',
};

function gptRates(variant: keyof typeof GPT_RATE_MULTIPLIER): CreditRates {
  const mult = GPT_RATE_MULTIPLIER[variant];
  return {
    kIn: GPT_K_IN * mult,
    kOut: GPT_K_OUT * mult,
    cacheReadRatio: GPT_CACHE_READ_RATIO,
    longContext: GPT_LONG_CONTEXT,
    status: 'gpt_credit_anchored',
  };
}

/**
 * GPT-5.6 系列与 amazon-ergo:由 credits 反演缓存命中,成本仍锚定 credits×0.04。下面以 GPT 的系数说明。
 *
 * 已知 T = `kiro.inputTokens`(含输出)、v = 可见输出估计、credits;未知命中 C 与隐藏推理 h。
 * 按 h = 0 解:
 *
 *     C = (GPT_K_IN · (T − v) + GPT_K_OUT · v − credits / 倍率) / ((1 − 0.1) · GPT_K_IN)
 *
 * 倍率含 272K 分档(`GPT_LONG_CONTEXT`)。截到 `[0, T − v]`。推理把真实 credits 抬高 → 这里把它当成未命中输入 → C 只会**低估**。
 * v 的误差放大 `(GPT_K_OUT / GPT_K_IN − 1) / 0.9 ≈ 6.3` 倍:v 估多 Δ 就虚报约 6.3Δ 的命中
 * (v 来自 core 的 `kiro.outputTokens`,端到端验收见 PITFALLS「GPT credit 锚定与缓存反演」)。
 * Codex 长会话回放:effort=low 命中 95.9–99.6%、high 85.5–97.8%(同会话上一请求总量为近似
 * 真值),首个冷请求反演 ≈ 0。
 *
 * 上报沿用 Claude 路径的恒等式 `input + cache_creation + cache_read == T`:OpenAI 的缓存没有
 * 写入溢价,cache_creation 恒 0,未命中部分(含输出)记 input。成本不按单价重算:credits 本身
 * 就是上游账单,`claudeEquivalentCostUsd` 锚定 credits × KIRO_OVERAGE_RATE。
 *
 * ⚠ 绝不要给 GPT 填 `CLAUDE_PRICE_USD_PER_TOK`:Claude 的 k_in / 缓存比例与 GPT 不同,走标准
 * 反演会把 GPT 的 credits 拆错。`gptVariant` 在价格表查询前分流正是这道防线。
 */
function creditAnchoredBreakdown(
  rates: CreditRates,
  inputTokensTotal: number,
  outputTokens: number,
  credits: number,
): DerivedUsageBreakdown {
  const total = Math.max(0, inputTokensTotal);
  const visibleOut = clamp(outputTokens, 0, total);
  const promptTokens = total - visibleOut;
  const tier = tierFactor(rates.longContext, promptTokens);
  const kIn = rates.kIn * tier;
  const raw =
    (kIn * promptTokens + rates.kOut * tier * visibleOut - credits) /
    ((1 - rates.cacheReadRatio) * kIn);
  const cacheRead = clamp(Math.round(raw), 0, promptTokens);

  const anchoredUsd = credits * KIRO_OVERAGE_RATE;
  // 复用 applyFloor,与 Claude 路径同一套 floor 语义:μ=0 free-tier 归零;μ<1 时
  // anchoredUsd×μ 会跌破上游成本地板 credits×0.04,floor 兜住(运营商不亏)。
  const { finalUsd, floorApplied } = applyFloor(anchoredUsd, credits);
  return {
    inputTokens: total - cacheRead,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: cacheRead,
    derived: {
      inputTokensTotal: total,
      estimatedCacheHitRatio: total > 0 ? cacheRead / total : 0,
      claudeEquivalentCostUsd: anchoredUsd,
      finalCostUsd: finalUsd,
      costMultiplier: _multiplier,
      derivedStatus: rates.status,
      floorApplied,
    },
  };
}

// ============================================================================
// Main reverse-engineering function
// ============================================================================

export function deriveKiroUsage(
  model: string,
  inputTokensTotal: number,
  outputTokens: number,
  credits: number,
): DerivedUsageBreakdown {
  const normalizedModel = normalizeModelId(model);

  // GPT-5.6 系列:专属反演分支。必须在价格表查询**之前**分流——GPT 的计价与缓存比例
  // 与 Claude 不同(见 `creditAnchoredBreakdown`),也为拦住"误填 GPT 价格表"导致的误拆。
  // 判别用**原始** model(与 mapModel 对齐,兼容 provider 前缀 / 空格);normalizeModelId
  // 只服务下面的价格表 key。
  const variant = gptVariant(model);
  if (variant) {
    return creditAnchoredBreakdown(gptRates(variant), inputTokensTotal, outputTokens, credits);
  }
  if (normalizedModel === 'amazon-ergo') {
    return creditAnchoredBreakdown(ERGO_RATES, inputTokensTotal, outputTokens, credits);
  }

  const cp = CLAUDE_PRICE_USD_PER_TOK.get(normalizedModel);

  if (cp == null) {
    return passthroughBreakdown(
      inputTokensTotal,
      outputTokens,
      credits,
      undefined,
      'unknown_model',
    );
  }

  if (inputTokensTotal <= 0) {
    return passthroughBreakdown(0, outputTokens, credits, cp, 'below_threshold');
  }

  const threshold = MODEL_CACHE_THRESHOLD.get(normalizedModel) ?? 1024;
  if (inputTokensTotal < threshold) {
    return passthroughBreakdown(inputTokensTotal, outputTokens, credits, cp, 'below_threshold');
  }

  // Step 2: invert credits → effective uncached input (in base-price tokens)
  const visibleOut = clamp(outputTokens, 0, inputTokensTotal);
  const promptTokens = inputTokensTotal - visibleOut;
  // 分档是整单加价:credits 先折回低档,反演与成本公式都按低档单价算
  const tierMult = tierFactor(LONG_CONTEXT_TIER.get(normalizedModel), promptTokens);
  const kiro = KIRO_BILLING.get(normalizedModel) ?? { in: cp.in, out: cp.out, missPremium: 1 };
  const kiroUsd = (credits * KIRO_OVERAGE_RATE) / tierMult;
  const kiroInputUsd = Math.max(0, kiroUsd - KIRO_K_OUT * kiro.out * outputTokens);
  const tEffIn = kiroInputUsd / (KIRO_K_IN * kiro.in);
  // 未命中溢价只作用于 prompt:T 含本轮输出,输出按输出价计、不带溢价(opus-5.5 与 opus-5 的
  // 输出单价比正好是倍率 2.0/2.2)。把溢价乘到整个 T 上,冷请求会凭空多出约 0.67 × 输出的命中。
  const allMiss = kiro.missPremium * promptTokens + visibleOut;

  let cacheRead: number;
  if (tEffIn >= allMiss) {
    cacheRead = 0;
  } else {
    // Divisor uses the model's measured ratio, else the runtime-effective global
    // one (measured default unless the KIRO2CLAUDE_CACHE_READ_RATIO knob overrides
    // it). Both are < 1 and missPremium ≥ 1, so the divisor is always > 0.
    const readRatio = kiro.cacheReadRatio ?? _cacheReadRatio;
    const raw = (allMiss - tEffIn) / (kiro.missPremium - readRatio);
    // Round first, then clamp: clamping before rounding could let a fractional
    // cap round up past inputTokensTotal (harmless today — token counts are
    // integers — but this keeps cacheRead ≤ total unconditionally).
    cacheRead = clamp(Math.round(raw), 0, inputTokensTotal);
  }

  // Step 3: attribute the non-read remainder. Calibrated against real Claude
  // Code (claude -p + raw request capture): the non-read part
  // is written to cache (cache_creation) except a small fixed structural input
  // tail (CLAUDE_CODE_INPUT_TAIL_TOKENS ~10, model-independent, not user content).
  // Holds for both cold start (cacheRead=0) and steady state; no cache_hit_ratio
  // branch. estimatedCacheHitRatio is still reported (diagnostic), not used here.
  const cacheHitRatio = cacheRead / inputTokensTotal;
  const nonRead = inputTokensTotal - cacheRead;
  const uncached = Math.min(nonRead, CLAUDE_CODE_INPUT_TAIL_TOKENS);
  const cacheCreation = nonRead - uncached;

  // Step 4: cost — using Anthropic public price table, then floor against
  // upstream cost so finalCostUsd never falls below `credits × KIRO_OVERAGE_RATE`.
  const claudeUsd =
    tierMult *
    (uncached * cp.in +
      cacheCreation * cp.cacheCreation +
      cacheRead * cp.cacheRead +
      outputTokens * cp.out);
  const { finalUsd, floorApplied } = applyFloor(claudeUsd, credits);

  return {
    inputTokens: uncached,
    cacheCreationInputTokens: cacheCreation,
    cacheReadInputTokens: cacheRead,
    derived: {
      inputTokensTotal,
      estimatedCacheHitRatio: cacheHitRatio,
      claudeEquivalentCostUsd: claudeUsd,
      finalCostUsd: finalUsd,
      costMultiplier: _multiplier,
      derivedStatus: 'ok_derived',
      floorApplied,
    },
  };
}
