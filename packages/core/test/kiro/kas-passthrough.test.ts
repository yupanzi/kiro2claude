/**
 * `/kiro/cli/*` 的上游请求必须和 kiro-cli 发的同一条一模一样:URL、body 原文(含键序)、target、重试头。
 * 期望值取自 2026-12 本机 kiro-cli 3.14.0 的真实抓包(`/usage` 命令、启动时的 GetProfile / ListAvailableModels)。
 * 响应体原样返回,一个字节都不改。
 */

import { describe, expect, it, vi } from 'vitest';
import { KiroProvider } from '../../src/kiro/provider.js';
import { KiroHttpError, type SingleTokenManager } from '../../src/kiro/token-manager.js';

const ARN = 'arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST';
const DENIED =
  '{"__type":"com.amazon.aws.codewhisperer#AccessDeniedException","message":"FEATURE_NOT_SUPPORTED","reason":"FEATURE_NOT_SUPPORTED"}';

interface Sent {
  url: string;
  body: string;
  headers: Record<string, string | false>;
  config: Record<string, unknown>;
}

function makeProvider(replies: Array<{ status: number; data: string }>) {
  const tokenManager = {
    config: () => ({ region: 'us-east-1', upstreamMaxSockets: 4 }),
    acquireContext: async () => ({
      credentials: { accessToken: 'tok', region: 'us-east-1', profileArn: ARN },
      token: 'tok',
    }),
  } as unknown as SingleTokenManager;
  const provider = new KiroProvider(tokenManager);
  const sent: Sent[] = [];
  const client = (provider as unknown as { client: { post: unknown } }).client;
  client.post = vi.fn(
    async (url: string, body: string, config: { headers: Record<string, string | false> }) => {
      sent.push({ url, body, headers: { ...config.headers }, config });
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      return { status: reply?.status ?? 200, headers: {}, data: reply?.data ?? '{}' };
    },
  );
  return { provider, sent };
}

const header = (h: Record<string, string | false>, name: string) =>
  Object.entries(h).find(([k]) => k.toLowerCase() === name)?.[1];

describe('KiroProvider.kasPassthrough: same request as kiro-cli', () => {
  it('getUsageLimitsKas = kiro-cli /usage: control-plane URL, body {profileArn, origin}, max=3', async () => {
    const raw =
      '{"userInfo":{"userId":"u"},"usageBreakdownList":[{"__type":"x","usageLimit":999999}]}';
    const { provider, sent } = makeProvider([{ status: 200, data: raw }]);
    await expect(
      provider.kasPassthrough('getUsageLimitsKas', { origin: 'KIRO_CLI' }),
    ).resolves.toBe(raw);

    const [req] = sent;
    expect(req.url).toBe('https://management.us-east-1.kiro.dev/');
    expect(req.body).toBe(`{"profileArn":"${ARN}","origin":"KIRO_CLI"}`);
    expect(header(req.headers, 'x-amz-target')).toBe(
      'KiroControlPlaneBearerService.GetUsageLimits',
    );
    expect(header(req.headers, 'authorization')).toBe('Bearer tok');
    expect(header(req.headers, 'amz-sdk-request')).toBe('attempt=1; max=3');
    expect(header(req.headers, 'x-amzn-kiro-attempt')).toBeUndefined();
    expect(header(req.headers, 'user-agent')).toMatch(
      / api\/kirocontrolplanebearer#1\.0\.0 .*KAS\//,
    );
    // 原文:不让 axios 解析响应体
    expect(req.config.responseType).toBe('text');
  });

  it('getProfile: body {profileArn}, max=2', async () => {
    const { provider, sent } = makeProvider([{ status: 200, data: '{"profile":{}}' }]);
    await provider.kasPassthrough('getProfile', {});
    expect(sent[0].body).toBe(`{"profileArn":"${ARN}"}`);
    expect(header(sent[0].headers, 'x-amz-target')).toBe(
      'KiroControlPlaneBearerService.GetProfile',
    );
    expect(header(sent[0].headers, 'amz-sdk-request')).toBe('attempt=1; max=2');
  });

  it('listAvailableModels: body {origin, nextToken, profileArn} in schema order', async () => {
    const { provider, sent } = makeProvider([{ status: 200, data: '{"models":[]}' }]);
    await provider.kasPassthrough('listAvailableModels', { nextToken: 't2', origin: 'KIRO_CLI' });
    expect(sent[0].body).toBe(`{"origin":"KIRO_CLI","nextToken":"t2","profileArn":"${ARN}"}`);
    expect(header(sent[0].headers, 'x-amz-target')).toBe(
      'KiroControlPlaneBearerService.ListAvailableModels',
    );
  });

  it('non-2xx → KiroHttpError; the upstream body stays out of the message', async () => {
    const { provider } = makeProvider([{ status: 500, data: '{"message":"internal detail"}' }]);
    const err = await provider.kasPassthrough('getProfile', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KiroHttpError);
    expect((err as KiroHttpError).status).toBe(500);
    expect((err as KiroHttpError).message).not.toContain('internal detail');
    expect((err as KiroHttpError).upstreamBody).toContain('internal detail');
  });

  it('FEATURE_NOT_SUPPORTED cools down that operation only', async () => {
    const { provider, sent } = makeProvider([
      { status: 403, data: DENIED },
      { status: 200, data: '{"profile":{}}' },
    ]);
    await expect(
      provider.kasPassthrough('getUsageLimitsKas', { origin: 'KIRO_CLI' }),
    ).rejects.toThrow();
    const second = await provider
      .kasPassthrough('getUsageLimitsKas', { origin: 'KIRO_CLI' })
      .catch((e: unknown) => e);
    expect((second as KiroHttpError).skippedUpstream).toBe(true);
    expect(sent).toHaveLength(1);
    // 别的操作照常发
    await expect(provider.kasPassthrough('getProfile', {})).resolves.toBe('{"profile":{}}');
    expect(sent).toHaveLength(2);
  });
});
