/**
 * 上游明确拒绝这个账号的某项功能(403 + `reason: FEATURE_NOT_SUPPORTED`)之后,一段时间内不再把同一调用
 * 发给上游。
 *
 * 2026-12 实测:共享额度池里没分到席位的账号,GetUsageLimits 每次都回 403 `FEATURE_NOT_SUPPORTED`。下游
 * 轮询 `/kiro/usage` 失败后约 9 秒就重试,网关逐次转发,上游收到的是一长串 kiro-cli 不会发出的重复失败
 * 请求(kiro-cli 被拒一次就停)。所以被拒后冷却:冷却期内直接抛与上游被拒时同形的错误、不发上游,下游看到
 * 的状态与正文都不变;冷却过了放一次过去探,仍被拒就加倍冷却(封顶),成功即恢复。状态只在进程内,重启清零。
 *
 * 只用在账号级的只读查询(GetUsageLimits 两条、`/kiro/cli/*` 的 GetProfile / ListAvailableModels):它们
 * 没有决定功能的请求级参数,被拒只能是账号级的。对话请求收到同名的拒绝,可能只是针对那次请求里的某个
 * 功能,拿它停掉整个账号的对话会误伤,所以对话不走这里。每个操作各自冷却。
 */

import { getLogger } from '../shared/logger.js';

/** 第一次被拒后的冷却时长。 */
export const DENIAL_COOLDOWN_MS = 5 * 60_000;
/** 探测仍被拒时冷却逐次加倍,到这里封顶。 */
export const DENIAL_COOLDOWN_MAX_MS = 30 * 60_000;

const FEATURE_NOT_SUPPORTED = 'FEATURE_NOT_SUPPORTED';

/** 上游错误体是否声明 `reason: FEATURE_NOT_SUPPORTED`(只认这个字段,不在正文里搜子串)。 */
export function declaresFeatureNotSupported(body: string | undefined): boolean {
  if (!body) return false;
  try {
    return (JSON.parse(body) as { reason?: unknown } | null)?.reason === FEATURE_NOT_SUPPORTED;
  } catch {
    return false;
  }
}

export interface DenialCooldownOptions<A extends unknown[], T> {
  /** 日志里的操作名。 */
  operation: string;
  /** 发上游的那次调用。 */
  call: (...args: A) => Promise<T>;
  /** 这次失败若是「账号没有这项功能」,返回要留到冷却期里复用的上游错误体;否则 undefined(照常抛出)。 */
  deniedBody: (err: unknown) => string | undefined;
  /** 冷却期内代替上游抛出的错误:要与上游被拒时同形,下游看到的才不变。 */
  blockedError: (body: string) => Error;
  now?: () => number;
}

/** 包一层冷却:返回的函数在冷却期内不调 `call`,直接抛 `blockedError`。参数原样转给 `call`。 */
export function withDenialCooldown<A extends unknown[], T>(
  opts: DenialCooldownOptions<A, T>,
): (...args: A) => Promise<T> {
  const now = opts.now ?? Date.now;
  let until = 0;
  let cooldownMs = 0;
  let body = '';

  return async (...args: A) => {
    if (now() < until) throw opts.blockedError(body);
    try {
      const value = await opts.call(...args);
      if (cooldownMs > 0) {
        getLogger().info({ msg: 'upstream feature available again', operation: opts.operation });
        until = 0;
        cooldownMs = 0;
        body = '';
      }
      return value;
    } catch (err) {
      const denied = opts.deniedBody(err);
      if (denied !== undefined) {
        const t = now();
        // 冷却过后的探测又被拒 → 加倍;冷却期内才回来的并发请求(冷却开始前就放行了)→ 不加倍,只续上
        if (cooldownMs === 0) cooldownMs = DENIAL_COOLDOWN_MS;
        else if (t >= until) cooldownMs = Math.min(cooldownMs * 2, DENIAL_COOLDOWN_MAX_MS);
        until = t + cooldownMs;
        body = denied;
        getLogger().warn({
          msg: 'upstream denies this feature for the account, pausing upstream calls',
          operation: opts.operation,
          reason: FEATURE_NOT_SUPPORTED,
          cooldown_ms: cooldownMs,
        });
      }
      throw err;
    }
  };
}
