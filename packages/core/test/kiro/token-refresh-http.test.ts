/**
 * End-to-end HTTP contract for `refreshToken` (AWS SSO OIDC).
 *
 * The pure-type tests (`test/kiro/model/token-refresh.test.ts`) cannot catch production code
 * that bypasses the types, e.g. a hand-written body literal or a snake_case mapping in the
 * response parser. Here `axios.create` is mocked and the real `refreshToken` runs: the request
 * body must carry Smithy's camelCase keys, and a camelCase response must yield a valid
 * `accessToken` and an updated `expiresAt`. Both directions fail silently when broken.
 */

import type { AxiosInstance, AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// `vi.mock` is hoisted above the imports, so the module under test gets the mocked
// `axios.create`: the real `refreshToken` runs, the HTTP call is captured in memory.
vi.mock('axios', () => ({
  default: {
    create: vi.fn(),
  },
}));

import axios from 'axios';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import { getUsageLimits, refreshToken } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { testConfig } from '../helpers/config.js';

type CapturedCall = {
  url: string;
  body: unknown;
  headers: Record<string, string>;
};

/** Build a fake AxiosInstance that records the call and returns a canned response. */
function makeFakeAxios(response: Partial<AxiosResponse>, captured: CapturedCall[]): AxiosInstance {
  const post = vi.fn(async (url: string, body: unknown, config: Record<string, unknown>) => {
    captured.push({
      url,
      body,
      headers: (config?.headers ?? {}) as Record<string, string>,
    });
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {} as never,
      data: undefined,
      ...response,
    } as AxiosResponse;
  });
  // Minimal surface — refreshToken only calls `.post`.
  return { post } as unknown as AxiosInstance;
}

function kiroCred(overrides: Partial<KiroCredentials> = {}): KiroCredentials {
  return {
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'fake-refresh-token',
    region: 'us-east-1',
    ...overrides,
  };
}

function cfg(): Config {
  return testConfig({
    host: '127.0.0.1',
    port: 8080,
    region: 'us-east-1',
    apiKey: 'test',
    countTokensAuthType: 'x-api-key',
    autoCaptureProfile: false,
    loginLicense: 'pro',
    loginTimeoutMs: 300_000,
  });
}

describe('refreshToken end-to-end wire format', () => {
  beforeEach(() => {
    vi.mocked(axios.create).mockReset();
  });

  it('test_refresh_sends_camel_case_request_body', async () => {
    const captured: CapturedCall[] = [];
    const fakeAxios = makeFakeAxios(
      {
        status: 200,
        data: {
          accessToken: 'new-access-token',
          refreshToken: 'rotated-refresh-token',
          expiresIn: 7200,
          profileArn: 'arn:aws:profile/test',
        },
      },
      captured,
    );
    vi.mocked(axios.create).mockReturnValue(fakeAxios);

    await refreshToken(kiroCred(), cfg());

    expect(captured).toHaveLength(1);
    const call = captured[0];

    expect(call.url).toBe('https://oidc.us-east-1.amazonaws.com/token');

    expect(call.body).toEqual({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      refreshToken: 'fake-refresh-token',
      grantType: 'refresh_token',
    });
    const bodyKeys = Object.keys(call.body as Record<string, unknown>).sort();
    expect(bodyKeys).toEqual(['clientId', 'clientSecret', 'grantType', 'refreshToken']);
    // 键序同 kiro-cli 的 Rust 外壳(抓包;`WIRE_MEMBERS.createToken`)
    expect(Object.keys(call.body as Record<string, unknown>)).toEqual([
      'clientId',
      'clientSecret',
      'grantType',
      'refreshToken',
    ]);
    expect(bodyKeys).not.toContain('client_id');
    expect(bodyKeys).not.toContain('client_secret');
    expect(bodyKeys).not.toContain('refresh_token');
    expect(bodyKeys).not.toContain('grant_type');
  });

  // kiro-cli 的 Rust 外壳刷新 token 时发的头(抓包,见 client-profile.ts OIDC_REFRESH_REQUEST)。
  // axios 没给 UA 时会自己补 `axios/x.y`,一眼就能认出不是 kiro-cli。
  it('sends the OIDC refresh with the kiro-cli Rust shell headers, not axios defaults', async () => {
    const captured: CapturedCall[] = [];
    vi.mocked(axios.create).mockReturnValue(
      makeFakeAxios(
        { status: 200, data: { accessToken: 'a', refreshToken: 'r', expiresIn: 7200 } },
        captured,
      ),
    );
    await refreshToken(kiroCred(), cfg());
    const { headers } = captured[0];
    expect(headers['user-agent']).toMatch(
      /^aws-sdk-rust\/1\.6\.0 ua\/2\.1 api\/ssooidc\/[\d.]+ os\/(macos|linux|windows) lang\/rust\/[\d.]+ m\/E,N app\/AmazonQ-For-CLI$/,
    );
    expect(headers['x-amz-user-agent']).toBe(headers['user-agent']);
    expect(headers.accept).toBe('*/*');
    expect(headers['accept-encoding']).toBe('gzip');
    expect(headers['amz-sdk-request']).toBe('attempt=1; max=3');
    expect(headers['amz-sdk-invocation-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.host).toBe('oidc.us-east-1.amazonaws.com');
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('connection');
    expect(Object.keys(headers).some((k) => k.startsWith('x-amzn-kiro'))).toBe(false);
  });

  it('test_refresh_parses_camel_case_response', async () => {
    const before = Date.now();
    const captured: CapturedCall[] = [];
    const fakeAxios = makeFakeAxios(
      {
        status: 200,
        data: {
          accessToken: 'brand-new-access-token',
          refreshToken: 'brand-new-refresh-token',
          expiresIn: 7200,
          profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/xyz',
        },
      },
      captured,
    );
    vi.mocked(axios.create).mockReturnValue(fakeAxios);

    const refreshed = await refreshToken(kiroCred(), cfg());

    expect(refreshed.accessToken).toBe('brand-new-access-token');
    expect(refreshed.refreshToken).toBe('brand-new-refresh-token');
    expect(refreshed.profileArn).toBe('arn:aws:codewhisperer:us-east-1:123:profile/xyz');

    // ≈ now + 7200s, ±5s for test jitter
    expect(refreshed.expiresAt).toBeDefined();
    const expiresAtMs = new Date(refreshed.expiresAt!).getTime();
    const expectedMs = before + 7200 * 1000;
    expect(Math.abs(expiresAtMs - expectedMs)).toBeLessThan(5_000);
  });

  // Negative path: simulates a response parser that regressed to snake_case.
  it('test_refresh_snake_case_response_yields_undefined_fields', async () => {
    const captured: CapturedCall[] = [];
    const fakeAxios = makeFakeAxios(
      {
        status: 200,
        data: {
          access_token: 'should-never-be-read',
          refresh_token: 'should-never-be-read',
          expires_in: 7200,
          profile_arn: 'should-never-be-read',
        },
      },
      captured,
    );
    vi.mocked(axios.create).mockReturnValue(fakeAxios);

    const refreshed = await refreshToken(kiroCred(), cfg());

    // `SingleTokenManager.doRefresh` then throws "Refreshed token is still invalid or
    // expired" instead of succeeding with a broken credential.
    expect(refreshed.accessToken).toBeUndefined();
    expect(refreshed.expiresAt).toBeUndefined();
  });
});

/**
 * 合同测试：getUsageLimits 走 Smithy awsJson1_0（POST / + x-amz-target），同 kiro-cli 的
 * AmazonCodeWhispererService 操作。body 必须带 `isEmailRequired: true`：不带时上游恒返回
 * `userInfo.email: null`，kiro-cli whoami 也靠这个 flag 拿邮箱。
 */
describe('getUsageLimits Smithy wire format', () => {
  beforeEach(() => {
    vi.mocked(axios.create).mockReset();
  });

  it('sends POST /?origin&isEmailRequired with aws-sdk-rust UA (no profileArn)', async () => {
    const captured: CapturedCall[] = [];
    vi.mocked(axios.create).mockReturnValue(
      makeFakeAxios({ status: 200, data: { usageBreakdownList: [] } }, captured),
    );

    await getUsageLimits(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'fake-refresh-token',
        region: 'us-east-1',
      },
      cfg(),
      'access-token-stub',
    );

    expect(captured).toHaveLength(1);
    const { url, body, headers } = captured[0];

    // Smithy: POST to root path with query params (kiro-cli 双写模式)
    const parsed = new URL(url);
    expect(parsed.host).toBe('codewhisperer.us-east-1.amazonaws.com');
    expect(parsed.pathname).toBe('/');
    expect(parsed.searchParams.get('isEmailRequired')).toBe('true');
    expect(parsed.searchParams.has('profileArn')).toBe(false);

    // Body 和 query string 双写
    expect(parsed.searchParams.get('origin')).toBe('KIRO_CLI');
    expect(body).toEqual({ origin: 'KIRO_CLI', isEmailRequired: true });

    expect(headers['user-agent']).toMatch(/^aws-sdk-rust\//);
    expect(headers['user-agent']).toMatch(/\bos\/(macos|linux|windows)\b/);
    expect(headers['user-agent']).not.toContain('{os}');
    expect(headers['x-amz-target']).toBe('AmazonCodeWhispererService.GetUsageLimits');
    expect(headers['content-type']).toBe('application/x-amz-json-1.0');
  });

  it('includes profileArn in both query string and body when credentials carry one', async () => {
    const captured: CapturedCall[] = [];
    vi.mocked(axios.create).mockReturnValue(
      makeFakeAxios({ status: 200, data: { usageBreakdownList: [] } }, captured),
    );

    await getUsageLimits(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'fake-refresh-token',
        profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/ABC',
        region: 'us-east-1',
      },
      cfg(),
      'access-token-stub',
    );

    expect(captured).toHaveLength(1);
    const { url, body } = captured[0];

    // 双写、同序(`kiro-cli whoami` 抓包):profileArn, origin, isEmailRequired
    const parsed = new URL(url);
    expect([...parsed.searchParams.keys()]).toEqual(['profileArn', 'origin', 'isEmailRequired']);
    expect(parsed.searchParams.get('profileArn')).toBe(
      'arn:aws:codewhisperer:us-east-1:123:profile/ABC',
    );
    expect(parsed.searchParams.get('isEmailRequired')).toBe('true');

    expect(body).toEqual({
      profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/ABC',
      origin: 'KIRO_CLI',
      isEmailRequired: true,
    });
  });
});
