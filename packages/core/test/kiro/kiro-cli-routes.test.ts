/**
 * `/kiro/cli/*`:API key 鉴权;成功时原样返回 kiro-cli 收到的那份 JSON(一个字节都不改);失败走与
 * `/kiro/usage` 同一套中性文案,上游错误体不进响应。顺带钉住 `/kiro/usage` 去掉 `__type`。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KiroCliNotLoggedInError, whoamiJsonLine } from '../../src/kiro/cli-whoami.js';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import { KiroHttpError, type SingleTokenManager } from '../../src/kiro/token-manager.js';
import { type KiroCliDeps, registerKiroRoutes } from '../../src/routes/kiro.js';

const API_KEY = 'sk-test-cli';
const RAW_USAGE =
  '{"nextDateReset":1.7987616E+9,"subscriptionInfo":{"type":"CREDIT_POOL"},"usageBreakdownList":[{"dimensionType":"NON_POOLED","individualLimitStatus":"NO_INDIVIDUAL_LIMIT","usageLimit":999999}],"userInfo":{"userId":"u-1"}}';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build(cli: Partial<KiroCliDeps>, usage?: () => Promise<UsageLimitsResponse>) {
  const deps: KiroCliDeps = {
    kasPassthrough: vi.fn(async () => RAW_USAGE),
    whoami: vi.fn(async () => '{"accountType":"IamIdentityCenter"}'),
    ...cli,
  };
  app = Fastify({ logger: false });
  await app.register(
    async (instance) =>
      registerKiroRoutes(instance, {
        apiKey: API_KEY,
        tokenManager: {
          getUsageLimits: vi.fn(usage ?? (async () => ({}))),
        } as unknown as SingleTokenManager,
        cli: deps,
      }),
    { prefix: '/kiro' },
  );
  await app.ready();
  return deps;
}

const get = (url: string, key: string | null = API_KEY) =>
  app!.inject({ method: 'GET', url, headers: key === null ? {} : { 'x-api-key': key } });

describe('/kiro/cli/*', () => {
  it('requires the API key and never calls upstream without it', async () => {
    const deps = await build({});
    for (const path of ['usage', 'profile', 'models', 'whoami']) {
      expect((await get(`/kiro/cli/${path}`, null)).statusCode, path).toBe(401);
      expect((await get(`/kiro/cli/${path}`, 'wrong')).statusCode, path).toBe(401);
    }
    expect(deps.kasPassthrough).not.toHaveBeenCalled();
    expect(deps.whoami).not.toHaveBeenCalled();
  });

  it('usage returns kiro-cli`s raw JSON byte for byte', async () => {
    const deps = await build({});
    const res = await get('/kiro/cli/usage');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.payload).toBe(RAW_USAGE);
    expect(deps.kasPassthrough).toHaveBeenCalledWith('getUsageLimitsKas', { origin: 'KIRO_CLI' });
  });

  it('profile and models send the same bodies kiro-cli sends; nextToken passes through', async () => {
    const deps = await build({});
    await get('/kiro/cli/profile');
    await get('/kiro/cli/models');
    await get('/kiro/cli/models?nextToken=abc');
    expect(vi.mocked(deps.kasPassthrough).mock.calls).toEqual([
      ['getProfile', {}],
      ['listAvailableModels', { origin: 'KIRO_CLI' }],
      ['listAvailableModels', { origin: 'KIRO_CLI', nextToken: 'abc' }],
    ]);
  });

  it('whoami returns the JSON line as-is; not logged in → neutral 502', async () => {
    await build({});
    expect((await get('/kiro/cli/whoami')).payload).toBe('{"accountType":"IamIdentityCenter"}');
    await app?.close();
    await build({
      whoami: vi.fn(async () => {
        throw new KiroCliNotLoggedInError();
      }),
    });
    const res = await get('/kiro/cli/whoami');
    expect(res.statusCode).toBe(502);
    expect(res.json().error.message).toMatch(/not your API key/i);
  });

  it('upstream failures are neutral: status mapped, upstream body never echoed', async () => {
    await build({
      kasPassthrough: vi.fn(async () => {
        throw new KiroHttpError(403, 'Insufficient permissions', DENIED_BODY);
      }),
    });
    const res = await get('/kiro/cli/usage');
    expect(res.statusCode).toBe(502);
    expect(res.payload).not.toMatch(/AccessDenied|codewhisperer|FEATURE_NOT_SUPPORTED/);
  });
});

const DENIED_BODY =
  '{"__type":"com.amazon.aws.codewhisperer#AccessDeniedException","message":"FEATURE_NOT_SUPPORTED","reason":"FEATURE_NOT_SUPPORTED"}';

describe('/kiro/usage strips Smithy type names', () => {
  it('no __type anywhere, userInfo removed, the rest intact', async () => {
    await build(
      {},
      async () =>
        ({
          overageConfiguration: {
            __type: 'com.amazon.aws.codewhisperer#OverageConfiguration',
            overageStatus: 'DISABLED',
          },
          usageBreakdownList: [{ __type: 'x', dimensionType: 'POOLED', usageLimit: 250 }],
          userInfo: { userId: 'u-1' },
        }) as unknown as UsageLimitsResponse,
    );
    const res = await get('/kiro/usage');
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain('__type');
    expect(res.json()).toEqual({
      overageConfiguration: { overageStatus: 'DISABLED' },
      usageBreakdownList: [{ dimensionType: 'POOLED', usageLimit: 250 }],
    });
  });
});

describe('whoamiJsonLine', () => {
  it('takes the JSON line and ignores the trailing profile text', () => {
    const out =
      '{"accountType":"IamIdentityCenter","region":"us-east-1"}\n\nProfile:\nKiroProfile-us-east-1\narn:aws:codewhisperer:...\n';
    expect(whoamiJsonLine(out)).toBe('{"accountType":"IamIdentityCenter","region":"us-east-1"}');
    expect(whoamiJsonLine('Not logged in\n')).toBeUndefined();
    expect(whoamiJsonLine('{broken\n')).toBeUndefined();
  });
});
