/**
 * 模型列表自己的规则(通用的缓存与刷新规则见 `feature-config.test.ts`,同一个 `AccountCache`):空列表按
 * 失败处理,列表没变时保留原来的 Set。请求形态见 `provider-v3-wire.test.ts`。
 */

import { describe, expect, it, vi } from 'vitest';
import { availableModelsCache } from '../../src/kiro/available-models.js';

const MIN = 60_000;

function makeCache(results: Array<readonly string[] | Error>) {
  let now = 0;
  const fetch = vi.fn(async () => {
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next ?? [];
  });
  const cache = availableModelsCache(fetch, () => now);
  /** 让后台刷新落定后再取 */
  const settled = async () => {
    await cache.get('a');
    await new Promise((resolve) => setImmediate(resolve));
    return cache.get('a');
  };
  return { cache, fetch, settled, advance: (ms: number) => (now += ms) };
}

describe('availableModelsCache', () => {
  it('空列表按失败处理:沿用上次的结果,30 秒后再试', async () => {
    const { cache, fetch, settled, advance } = makeCache([['a'], [], ['a', 'b']]);
    const first = await cache.get('a');
    advance(5 * MIN);
    expect(await settled()).toBe(first);
    advance(30_000);
    expect([...((await settled()) ?? [])]).toEqual(['a', 'b']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('从没拉到过非空列表时为 undefined', async () => {
    const { cache } = makeCache([[]]);
    await expect(cache.get('a')).resolves.toBeUndefined();
  });

  it('列表没变时保留原来的 Set', async () => {
    const { cache, settled, advance } = makeCache([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    const first = await cache.get('a');
    advance(5 * MIN);
    expect(await settled()).toBe(first);
  });
});
