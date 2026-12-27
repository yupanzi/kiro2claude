import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ROUTING,
  FeatureConfigService,
  featureConfigKey,
  parseFeatureConfiguration,
} from '../../src/kiro/feature-config.js';

const CREATE = featureConfigKey('create_response_api');
const AUX = featureConfigKey('create_response_api_auxiliary');
const V2 = featureConfigKey('vibe_to_default_v2_routing_enabled');
const ON = 'create_response';

describe('featureConfigKey', () => {
  it('matches the keys the upstream actually returns', () => {
    // 抓包录到的两个值为 "create_response" 的键
    expect([CREATE, AUX].sort()).toEqual([
      '8242f5d7e306898aef7ec21ccbe97fd8e9150efbe8f093b12c8dc8b7d46fb604',
      'd569f7177d4ed245e41336ec6eb9bdd58d6fb56e4c4701f71ea809c9b8ffaa8e',
    ]);
  });
});

describe('parseFeatureConfiguration', () => {
  // 实测矩阵:开关组合 → KAS 主会话请求。缺省开关 = profile 录到的默认模式(default-v2 或 vibe),
  // 所以同一组开关在两种默认模式下可以走不同的 API。
  const cases: Array<
    [string, Record<string, unknown>, string, { createResponse: boolean; mainAgentMode?: string }]
  > = [
    ['no flags → GAR, default mode', {}, 'default-v2', { createResponse: false }],
    [
      'main flag alone stays on GAR (default-v2 is auxiliary)',
      { [CREATE]: ON },
      'default-v2',
      { createResponse: false },
    ],
    [
      'both flags → CreateResponse',
      { [CREATE]: ON, [AUX]: ON },
      'default-v2',
      { createResponse: true },
    ],
    [
      'explicit default-v2 with the main flag alone stays on GAR',
      { [CREATE]: ON, [V2]: true },
      'default-v2',
      { createResponse: false, mainAgentMode: 'default-v2' },
    ],
    [
      'all three → CreateResponse',
      { [CREATE]: ON, [AUX]: ON, [V2]: true },
      'default-v2',
      { createResponse: true, mainAgentMode: 'default-v2' },
    ],
    [
      'explicit false switches back to vibe',
      { [V2]: false },
      'default-v2',
      { createResponse: false, mainAgentMode: 'vibe' },
    ],
    [
      'vibe needs only the main flag',
      { [CREATE]: ON, [V2]: false },
      'default-v2',
      { createResponse: true, mainAgentMode: 'vibe' },
    ],
    [
      'vibe with both flags',
      { [CREATE]: ON, [AUX]: ON, [V2]: false },
      'default-v2',
      { createResponse: true, mainAgentMode: 'vibe' },
    ],
    [
      'default mode vibe: main flag alone is enough',
      { [CREATE]: ON },
      'vibe',
      { createResponse: true },
    ],
    ['auxiliary flag alone does nothing', { [AUX]: ON }, 'default-v2', { createResponse: false }],
    [
      'other arm values are off; a non-boolean v2 flag counts as absent',
      { [CREATE]: 'control', [V2]: 'true' },
      'vibe',
      { createResponse: false },
    ],
  ];
  for (const [name, configuration, defaultMode, want] of cases) {
    it(name, () => {
      expect(parseFeatureConfiguration({ configuration }, defaultMode)).toEqual(want);
    });
  }

  it('rejects a body without a configuration object instead of reading it as all-off', () => {
    for (const body of [undefined, '', {}, { configuration: null }, { configuration: [] }]) {
      expect(parseFeatureConfiguration(body, 'default-v2')).toBeUndefined();
    }
  });
});

describe('FeatureConfigService', () => {
  // 两个开关都开:不论 profile 的默认模式是什么都走 CreateResponse,这组用例只测缓存与刷新
  const on = { configuration: { [CREATE]: ON, [AUX]: ON } };
  const MIN = 60_000;
  /** 让后台刷新落定 */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('caches for 15 minutes, then refreshes in the background without delaying the request', async () => {
    let now = 0;
    const fetch = vi.fn(async (): Promise<unknown> => on);
    const svc = new FeatureConfigService(fetch, () => now);
    expect((await svc.resolve('a')).createResponse).toBe(true);
    now = 15 * MIN - 1;
    await svc.resolve('a');
    expect(fetch).toHaveBeenCalledTimes(1);

    now = 15 * MIN;
    let release: (v: unknown) => void = () => {};
    fetch.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    // 刷新还没回来,先用旧值
    expect((await svc.resolve('a')).createResponse).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    release({ configuration: {} });
    await settle();
    expect((await svc.resolve('a')).createResponse).toBe(false);
  });

  it('concurrent first requests share one lookup', async () => {
    const fetch = vi.fn(async () => on);
    const svc = new FeatureConfigService(fetch, () => 0);
    const routes = await Promise.all([svc.resolve('a'), svc.resolve('a'), svc.resolve('a')]);
    expect(routes.every((r) => r.createResponse)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh keeps the last good value and backs off for 60 seconds', async () => {
    let now = 0;
    const fetch = vi.fn(async (): Promise<unknown> => on);
    const svc = new FeatureConfigService(fetch, () => now);
    await svc.resolve('a');
    now = 15 * MIN;
    fetch.mockRejectedValue(new Error('down'));
    await svc.resolve('a');
    await settle();
    expect((await svc.resolve('a')).createResponse).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    now += MIN;
    await svc.resolve('a');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('never having succeeded means the KAS defaults', async () => {
    const svc = new FeatureConfigService(
      async () => {
        throw new Error('down');
      },
      () => 0,
    );
    expect(await svc.resolve('a')).toEqual(DEFAULT_ROUTING);
  });

  it('only the first lookup is waited for, even when none has succeeded yet', async () => {
    let now = 0;
    const fetch = vi.fn(async (): Promise<unknown> => {
      throw new Error('down');
    });
    const svc = new FeatureConfigService(fetch, () => now);
    await svc.resolve('a');
    now = MIN;
    fetch.mockImplementationOnce(() => new Promise(() => {}));
    // 重试一直不返回,请求也不等它
    expect(await svc.resolve('a')).toEqual(DEFAULT_ROUTING);
    expect(fetch).toHaveBeenCalledTimes(2);
    // 重试进行中不再叠加新的一次
    now = 10 * MIN;
    await svc.resolve('a');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('switching accounts drops the previous account’s flags', async () => {
    const fetch = vi.fn(async (): Promise<unknown> => on);
    const svc = new FeatureConfigService(fetch, () => 0);
    expect((await svc.resolve('a')).createResponse).toBe(true);
    fetch.mockResolvedValue({ configuration: {} });
    expect((await svc.resolve('b')).createResponse).toBe(false);
  });
});
