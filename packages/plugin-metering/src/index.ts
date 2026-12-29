import {
  BasePlugin,
  type PluginContext,
  parseEnvBool,
  type UsageLimitsProvider,
  type UsageSnapshot,
} from '@kiro2claude/plugin-api';
import { initMeteringCounter, type MeteringResult, recordMeteringUsage } from './counter.js';

/**
 * @kiro2claude/plugin-metering — in-memory cumulative credit meter (free tier).
 *
 * Reads the upstream quota snapshot once at register time via the
 * `'usage-limits'` capability, then accumulates per-request credit usage
 * via the usage-finish hook bus.
 *
 * Wire injection: adds a `kiro_metering` extension to the response's `usage`
 * object on every finalization that carries upstream credits. The field name
 * matches the plugin name and is the contract downstream consumers read
 * (`usage.kiro_metering`). It reports credit *measurement* only — USD pricing
 * is a separate pricing plugin's job (`usage.kiro_derived`).
 *
 * The per-request credit (`usage`) comes from the upstream Metering frame and
 * does not depend on the quota, so it is never withheld for lack of one. Only
 * the running fields depend on the startup snapshot:
 *   - account with its own quota (per-user plan, or a credit-pool seat with a
 *     per-user usage limit) → `accumulated` + `limit`;
 *   - credit-pool seat without a per-user limit → `accumulated` only: the
 *     pool-wide total is not this account's quota;
 *   - snapshot unavailable → neither, there is no baseline to accumulate from.
 *
 * Enabled by default (the plugin activates simply by being discovered). Set
 * `KIRO2CLAUDE_METERING_DISABLE=true` to opt out.
 *
 * Single-instance only — accumulated state lives in process memory.
 */
class MeteringPlugin extends BasePlugin {
  readonly name = 'metering';
  readonly version = '1.2.0';

  async register(ctx: PluginContext): Promise<void> {
    if (parseEnvBool(ctx.env.KIRO2CLAUDE_METERING_DISABLE)) {
      ctx.logger.info({}, 'plugin-metering: KIRO2CLAUDE_METERING_DISABLE set, plugin idle');
      return;
    }

    await initCounterFromUpstream(ctx);

    ctx.registerHook.onUsageFinish((event) => {
      const credits = event.getMeta<number>('kiro.creditsUsed');
      if (credits == null) {
        // `creditsUsed` 为空有两种成因:
        //   - 真·空流(零内容)→ 本就没有 credit,静默跳过;
        //   - 有内容但 Metering 帧没到 → 上游**已扣费**,跳过 = 累计用量系统性偏低且无痕迹。
        // host 用 `kiro.meteringMissing` 区分两者,这里只对后者出声(为何不估算顶上,见 host 侧
        // `isMeteringLost` 头注释)。
        if (event.getMeta<boolean>('kiro.meteringMissing')) {
          ctx.logger.warn(
            { output_tokens: event.getMeta<number>('kiro.outputTokens') },
            'plugin-metering: upstream metering frame missing — request billed upstream but NOT counted toward the accumulated total',
          );
        }
        return;
      }
      // undefined = 启动时没拿到额度快照:没有累计基线,只报本次的 credit
      const result: MeteringResult | undefined = recordMeteringUsage(credits);
      // `usage.kiro_metering` is the per-request credit readout:
      //   {unit, usage}        — THIS request's credit count (the core contract, always present)
      //   {accumulated, limit} — running total vs the account's own quota, when known
      // Explicit fields come AFTER `...result` so per-request `usage` (≠ cumulative
      // `accumulated`) survives future result shape changes.
      event.addExtension('kiro_metering', {
        ...result,
        unit: 'credit',
        unitPlural: 'credits',
        usage: credits,
      });
    });

    ctx.logger.info({}, 'plugin-metering: registered usage-finish hook');
  }
}

/**
 * 启动时取一次上游额度快照,初始化累计计数器。取不到只是少了 accumulated / limit,不能让本次的
 * credit 跟着消失:那是上游 Metering 帧给的,与额度无关。
 */
async function initCounterFromUpstream(ctx: PluginContext): Promise<void> {
  const provider = ctx.getCapability<UsageLimitsProvider>('usage-limits');
  if (!provider) {
    ctx.logger.warn(
      {},
      'plugin-metering: capability "usage-limits" not registered by host — reporting per-request credits without accumulated / limit',
    );
    return;
  }

  let snapshot: UsageSnapshot;
  try {
    snapshot = await provider.getUsageLimits();
  } catch (err) {
    ctx.logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin-metering: failed to read upstream quota — reporting per-request credits without accumulated / limit',
    );
    return;
  }

  const kind = snapshot.subscription?.kind;
  if (snapshot.limit > 0) {
    initMeteringCounter(snapshot.limit, snapshot.current);
    ctx.logger.info(
      { usage_limit: snapshot.limit, current_usage: snapshot.current, subscription_kind: kind },
      'plugin-metering: counter initialized',
    );
    return;
  }

  // 没有本人的额度:照常累计,只是不报 limit。共享额度池的席位没设本人上限是常态(池的总额不是
  // 本人的配额,拿它当 limit 每个人都会按全池去比),不是故障;别的账号拿到零额度才可疑。
  initMeteringCounter(undefined, snapshot.current);
  if (kind === 'pooled') {
    ctx.logger.info(
      { current_usage: snapshot.current, subscription_kind: kind },
      'plugin-metering: credit-pool seat has no per-user quota, counting without a limit',
    );
  } else {
    ctx.logger.warn(
      { snapshot },
      'plugin-metering: usage-limits returned zero limit, counting without a limit',
    );
  }
}

export default new MeteringPlugin();
