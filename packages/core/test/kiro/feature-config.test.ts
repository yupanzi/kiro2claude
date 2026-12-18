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
    // 2026-12-17 对 kiro-cli 3.11.1 录到的两个值为 "create_response" 的键
    expect([CREATE, AUX].sort()).toEqual([
      '8242f5d7e306898aef7ec21ccbe97fd8e9150efbe8f093b12c8dc8b7d46fb604',
      'd569f7177d4ed245e41336ec6eb9bdd58d6fb56e4c4701f71ea809c9b8ffaa8e',
    ]);
  });
});

describe('parseFeatureConfiguration', () => {
  const cases: Array<[string, Record<string, unknown>, boolean, string | undefined]> = [
    ['no flags', {}, false, undefined],
    ['vibe main session needs only the main flag', { [CREATE]: ON }, true, undefined],
    [
      'default-v2 counts as auxiliary: main flag alone stays on GAR',
      { [CREATE]: ON, [V2]: true },
      false,
      'default-v2',
    ],
    ['default-v2 with both flags', { [CREATE]: ON, [AUX]: ON, [V2]: true }, true, 'default-v2'],
    ['auxiliary flag alone does nothing', { [AUX]: ON }, false, undefined],
    ['any other arm value is off', { [CREATE]: 'control', [V2]: 'true' }, false, undefined],
  ];
  for (const [name, configuration, createResponse, mainAgentMode] of cases) {
    it(name, () => {
      expect(parseFeatureConfiguration({ configuration })).toEqual({
        createResponse,
        mainAgentMode,
      });
    });
  }

  it('rejects a body without a configuration object instead of reading it as all-off', () => {
    for (const body of [undefined, '', {}, { configuration: null }, { configuration: [] }]) {
      expect(parseFeatureConfiguration(body)).toBeUndefined();
    }
  });
});

describe('FeatureConfigService', () => {
  const on = { configuration: { [CREATE]: ON } };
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
