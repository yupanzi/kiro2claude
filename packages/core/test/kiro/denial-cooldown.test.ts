/**
 * 上游拒绝账号功能(403 FEATURE_NOT_SUPPORTED)后的冷却:冷却期内不发上游、回同样的错误;
 * 到期放一次探测,仍被拒加倍(封顶),成功即恢复。错误体取自 2026-12 实测(没分到席位的池席位)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DENIAL_COOLDOWN_MAX_MS,
  DENIAL_COOLDOWN_MS,
  declaresFeatureNotSupported,
  withDenialCooldown,
} from '../../src/kiro/denial-cooldown.js';
import { logger } from '../../src/shared/logger.js';

const DENIED_BODY =
  '{"__type":"com.amazon.aws.codewhisperer#AccessDeniedException","message":"FEATURE_NOT_SUPPORTED","reason":"FEATURE_NOT_SUPPORTED"}';

class Denied extends Error {
  constructor(readonly body: string) {
    super('denied');
  }
}
class Blocked extends Error {
  constructor(readonly body: string) {
    super('blocked');
  }
}

/** 假上游 + 假时钟:`outcomes` 依次决定每次真实调用的结果。 */
function harness(outcomes: Array<'ok' | 'denied' | 'boom'>) {
  let t = 1_000_000;
  const call = vi.fn(async () => {
    const outcome = outcomes.shift() ?? 'ok';
    if (outcome === 'denied') throw new Denied(DENIED_BODY);
    if (outcome === 'boom') throw new Error('500 from upstream');
    return 'usage';
  });
  const fn = withDenialCooldown({
    operation: 'getUsageLimits',
    call,
    deniedBody: (e) => (e instanceof Denied ? e.body : undefined),
    blockedError: (body) => new Blocked(body),
    now: () => t,
  });
  return { fn, call, advance: (ms: number) => (t += ms) };
}

afterEach(() => vi.restoreAllMocks());

describe('declaresFeatureNotSupported', () => {
  it('只认 JSON 的 reason 字段', () => {
    expect(declaresFeatureNotSupported(DENIED_BODY)).toBe(true);
    expect(declaresFeatureNotSupported('{"message":"FEATURE_NOT_SUPPORTED"}')).toBe(false);
    expect(
      declaresFeatureNotSupported(
        '{"message":"The bearer token included in the request is invalid"}',
      ),
    ).toBe(false);
    expect(declaresFeatureNotSupported('FEATURE_NOT_SUPPORTED')).toBe(false);
    expect(declaresFeatureNotSupported('null')).toBe(false);
    expect(declaresFeatureNotSupported(undefined)).toBe(false);
  });
});

describe('withDenialCooldown', () => {
  it('被拒后冷却期内不发上游,回同一个错误体', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { fn, call, advance } = harness(['denied']);
    await expect(fn()).rejects.toBeInstanceOf(Denied);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'getUsageLimits', cooldown_ms: DENIAL_COOLDOWN_MS }),
    );

    advance(DENIAL_COOLDOWN_MS - 1);
    const err = await fn().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Blocked);
    expect((err as Blocked).body).toBe(DENIED_BODY);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('到期放一次探测;仍被拒就加倍,封顶', async () => {
    const { fn, call, advance } = harness(['denied', 'denied', 'denied', 'denied', 'denied']);
    await expect(fn()).rejects.toBeInstanceOf(Denied);
    let cooldown = DENIAL_COOLDOWN_MS;
    for (let probe = 2; probe <= 5; probe++) {
      advance(cooldown);
      await expect(fn()).rejects.toBeInstanceOf(Denied);
      expect(call).toHaveBeenCalledTimes(probe);
      cooldown = Math.min(cooldown * 2, DENIAL_COOLDOWN_MAX_MS);
      advance(cooldown - 1);
      await expect(fn()).rejects.toBeInstanceOf(Blocked);
      advance(1);
    }
    expect(cooldown).toBe(DENIAL_COOLDOWN_MAX_MS);
  });

  it('探测成功即恢复,下次被拒从头冷却', async () => {
    const info = vi.spyOn(logger, 'info');
    const { fn, call, advance } = harness(['denied', 'ok', 'denied']);
    await expect(fn()).rejects.toBeInstanceOf(Denied);
    advance(DENIAL_COOLDOWN_MS);
    await expect(fn()).resolves.toBe('usage');
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ msg: 'upstream feature available again' }),
    );

    await expect(fn()).rejects.toBeInstanceOf(Denied);
    advance(DENIAL_COOLDOWN_MS);
    await expect(fn()).resolves.toBe('usage');
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('别的失败不进冷却,下一次照常发上游', async () => {
    const { fn, call } = harness(['boom', 'ok']);
    await expect(fn()).rejects.toThrow('500 from upstream');
    await expect(fn()).resolves.toBe('usage');
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('冷却开始前已放行的并发请求回来被拒:只续上,不加倍', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { fn, advance } = harness(['denied', 'denied']);
    const [a, b] = await Promise.allSettled([fn(), fn()]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect(warn.mock.calls.map(([o]) => (o as { cooldown_ms: number }).cooldown_ms)).toEqual([
      DENIAL_COOLDOWN_MS,
      DENIAL_COOLDOWN_MS,
    ]);
    advance(DENIAL_COOLDOWN_MS - 1);
    await expect(fn()).rejects.toBeInstanceOf(Blocked);
  });
});
