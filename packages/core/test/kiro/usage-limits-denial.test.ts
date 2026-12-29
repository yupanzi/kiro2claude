/**
 * `SingleTokenManager.getUsageLimits()` 接上冷却之后的端到端:axios 被 mock,真的 `getUsageLimits`
 * 在跑。上游回 403 FEATURE_NOT_SUPPORTED 之后,冷却期内的调用不再发上游,抛同形的 KiroHttpError
 * (`skippedUpstream`);别的 403 照旧每次都发。
 */

import type { AxiosInstance, AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('axios', () => ({
  default: {
    create: vi.fn(),
  },
}));

import axios from 'axios';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import { KiroHttpError, SingleTokenManager } from '../../src/kiro/token-manager.js';
import { testConfig } from '../helpers/config.js';

const DENIED_BODY = {
  __type: 'com.amazon.aws.codewhisperer#AccessDeniedException',
  message: 'FEATURE_NOT_SUPPORTED',
  reason: 'FEATURE_NOT_SUPPORTED',
};

function fakeAxios(
  data: unknown,
  status: number,
): { client: AxiosInstance; post: ReturnType<typeof vi.fn> } {
  const post = vi.fn(
    async () =>
      ({ status, statusText: '', headers: {}, config: {} as never, data }) as AxiosResponse,
  );
  return { client: { post } as unknown as AxiosInstance, post };
}

function manager(): SingleTokenManager {
  const credentials: KiroCredentials = {
    refreshToken: 'a'.repeat(150),
    accessToken: 'cached-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    clientId: 'cid',
    clientSecret: 'csec',
    region: 'us-east-1',
  };
  return new SingleTokenManager(
    testConfig({ region: 'us-east-1', apiKey: 'test', autoCaptureProfile: false }),
    credentials,
    { dbPath: '/tmp/__unit_test_never_opened__.sqlite3', extraFields: {}, ssoRegion: 'us-east-1' },
  );
}

describe('SingleTokenManager.getUsageLimits denial cooldown', () => {
  beforeEach(() => {
    vi.mocked(axios.create).mockReset();
  });

  it('FEATURE_NOT_SUPPORTED:第二次不发上游,抛同形错误并标记 skippedUpstream', async () => {
    const { client, post } = fakeAxios(DENIED_BODY, 403);
    vi.mocked(axios.create).mockReturnValue(client);
    const m = manager();

    const first = await m.getUsageLimits().catch((e: unknown) => e);
    expect(first).toBeInstanceOf(KiroHttpError);
    expect((first as KiroHttpError).skippedUpstream).toBe(false);

    const second = await m.getUsageLimits().catch((e: unknown) => e);
    expect(second).toBeInstanceOf(KiroHttpError);
    expect((second as KiroHttpError).skippedUpstream).toBe(true);
    expect((second as KiroHttpError).status).toBe(403);
    expect((second as KiroHttpError).message).toBe((first as KiroHttpError).message);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('别的 403 不冷却:每次都发上游', async () => {
    const { client, post } = fakeAxios({ message: 'User is not authorized' }, 403);
    vi.mocked(axios.create).mockReturnValue(client);
    const m = manager();

    for (let i = 0; i < 3; i++) {
      const err = await m.getUsageLimits().catch((e: unknown) => e);
      expect((err as KiroHttpError).skippedUpstream).toBe(false);
    }
    expect(post).toHaveBeenCalledTimes(3);
  });
});
