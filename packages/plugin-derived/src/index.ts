import {
  BasePlugin,
  type PluginContext,
  type PluginLogger,
  parseEnvBool,
  type UsageLimitsProvider,
  type UsageSnapshot,
} from '@kiro2claude/plugin-api';
import { CreditBilling } from './billing.js';
import {
  type DerivedUsageBreakdown,
  deriveKiroUsage,
  initCacheReadRatio,
  initCreditDerive,
  KIRO_OVERAGE_RATE,
} from './derive.js';

/**
 * Parse an env var as a number; unset / empty / whitespace-only → `undefined`
 * ("not set"). Non-numeric → `NaN`, rejected by the caller's range gate
 * (`initCreditDerive` / `initCacheReadRatio`). Guards `Number("  ") === 0`, which
 * would turn a stray-space env into a silent 0 — a free-tier multiplier or a
 * ratio-0 (divisor 1) that over-bills.
 */
function parseEnvNumber(raw: string | undefined): number | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

function logBilling(logger: PluginLogger, billing: CreditBilling): void {
  logger.info(
    {
      subscription_kind: billing.kind ?? 'unreported',
      included_credit_rate_usd: billing.includedRateUsd,
      overage_credit_rate_usd: billing.overageRateUsd,
    },
    'plugin-derived: upstream cost floor priced for this account',
  );
}

/**
 * The account's billing, or `undefined` (flat rate) when the host cannot say:
 * no capability, or the upstream call failed.
 */
async function readAccount(
  ctx: PluginContext,
  provider: UsageLimitsProvider | undefined,
): Promise<UsageSnapshot | undefined> {
  if (!provider) return undefined;
  try {
    return await provider.getUsageLimits();
  } catch (err) {
    ctx.logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin-derived: usage-limits unavailable, cost floor stays at the flat overage rate',
    );
    return undefined;
  }
}

/**
 * @kiro2claude/plugin-derived — derive standard Anthropic usage shape
 * from Kiro credit metering. Plugin name (`derived`) matches the wire field it
 * injects (`usage.kiro_derived`).
 *
 * Wire injection modes (controlled by KIRO2CLAUDE_DERIVED_INCLUDE_FIELD):
 *   - default (or 'false'): override input_tokens / cache_creation_input_tokens /
 *     cache_read_input_tokens with derived values so downstream SDKs can
 *     compute cost via Anthropic standard pricing.
 *   - 'true': leave standard fields alone, add `kiro_derived` extension
 *     containing the full breakdown for diagnostic / markup deployments.
 *
 * Independent of the `metering` plugin: derivation reads the host's
 * `kiro.creditsUsed` meta key (always present), not metering's wire output, so
 * load order relative to metering does not matter and no dependsOn is declared.
 * Both read the `'usage-limits'` capability at startup; the host serves them
 * one upstream call.
 *
 * The cost floor is priced per account (`billing.ts`): individual plans pay
 * $0.02/credit inside the allowance, credit-pool seats and overage $0.04.
 */
class DerivedPlugin extends BasePlugin {
  readonly name = 'derived';
  readonly version = '1.3.0';

  async register(ctx: PluginContext): Promise<void> {
    // Range gates live in the derive.ts setters (they return whether the value
    // was applied); index owns env parsing + logging. `multiplier` tracks the
    // EFFECTIVE value so the registration log never reports a rejected input.
    const requestedMultiplier = parseEnvNumber(ctx.env.KIRO2CLAUDE_COST_MULTIPLIER) ?? 1;
    let multiplier = requestedMultiplier;
    if (!initCreditDerive(requestedMultiplier)) {
      ctx.logger.warn(
        { multiplier: ctx.env.KIRO2CLAUDE_COST_MULTIPLIER },
        'plugin-derived: KIRO2CLAUDE_COST_MULTIPLIER out of range [0,1000], falling back to 1.0',
      );
      initCreditDerive(1);
      multiplier = 1;
    }

    // Optional cache-read ratio override (display/policy knob); unset keeps the
    // measured default. initCacheReadRatio owns the [0, 1) gate.
    const ratio = parseEnvNumber(ctx.env.KIRO2CLAUDE_CACHE_READ_RATIO);
    if (ratio !== undefined) {
      if (initCacheReadRatio(ratio)) {
        ctx.logger.info(
          { cacheReadRatio: ratio },
          'plugin-derived: cache-read ratio overridden — wire cache_read split diverges from measured inversion',
        );
      } else {
        ctx.logger.warn(
          { cacheReadRatio: ctx.env.KIRO2CLAUDE_CACHE_READ_RATIO },
          'plugin-derived: KIRO2CLAUDE_CACHE_READ_RATIO out of range [0,1), keeping measured default',
        );
      }
    }

    const includeField = parseEnvBool(ctx.env.KIRO2CLAUDE_DERIVED_INCLUDE_FIELD);

    const provider = ctx.getCapability<UsageLimitsProvider>('usage-limits');
    let billing = new CreditBilling(await readAccount(ctx, provider), KIRO_OVERAGE_RATE);
    logBilling(ctx.logger, billing);
    // 计费窗口重置后重新取一次新窗口的额度;取不到就沿用本地清零后的计数
    let refreshing = false;
    const refreshBilling = (): void => {
      if (refreshing || !provider) return;
      refreshing = true;
      void readAccount(ctx, provider)
        .then((snapshot) => {
          if (snapshot) billing = new CreditBilling(snapshot, KIRO_OVERAGE_RATE);
        })
        .finally(() => {
          refreshing = false;
        });
    };

    ctx.registerHook.onUsageFinish((event) => {
      const credits = event.getMeta<number>('kiro.creditsUsed');
      // 用 == null 而非 !credits:credits===0 合法(早断不计费 / 全缓存命中),应推导成零成本形态
      // (输入归为 cache_read),而不是当无数据跳过、把标准字段留在客户端估算上导致下游过计。
      // 与 metering 插件的判断一致。
      if (credits == null) return;
      const inputTokens = event.getMeta<number>('kiro.inputTokens') ?? 0;
      const outputTokens = event.getMeta<number>('kiro.outputTokens') ?? 0;
      // 上游 id(host 的 mapModel 结果,如 claude-opus-5.5);缺这个键时退回客户端原名。
      // 归一到价格表 key(dot→dash 等)由 deriveKiroUsage → normalizeModelId 负责。
      const model = event.getMeta<string>('kiro.pricedModel') ?? event.model;

      const charge = billing.charge(credits);
      if (billing.takeWindowRolled()) refreshBilling();

      let breakdown: DerivedUsageBreakdown;
      try {
        breakdown = deriveKiroUsage(model, inputTokens, outputTokens, credits, charge);
      } catch (err) {
        ctx.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'plugin-derived: derive failed, leaving standard fields untouched',
        );
        return;
      }

      if (includeField) {
        // Diagnostic mode: leave standard fields, expose breakdown as extension.
        event.addExtension('kiro_derived', breakdown.derived);
      } else {
        // Production mode: override standard Anthropic fields so downstream
        // SDKs see derived cache shape.
        event.overrideStandardField(
          'input_tokens',
          breakdown.inputTokens,
          'credit-derive: reverse-engineered from kiro credits',
        );
        event.overrideStandardField(
          'cache_creation_input_tokens',
          breakdown.cacheCreationInputTokens,
          'credit-derive: reverse-engineered from kiro credits',
        );
        event.overrideStandardField(
          'cache_read_input_tokens',
          breakdown.cacheReadInputTokens,
          'credit-derive: reverse-engineered from kiro credits',
        );
      }
    });

    ctx.logger.info({ multiplier, includeField }, 'plugin-derived: registered usage-finish hook');
  }
}

export default new DerivedPlugin();
