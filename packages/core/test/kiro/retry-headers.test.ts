/**
 * kiro-cli 重试三件套的守卫。
 *
 * 真实 kiro-cli 在重试时会:同一逻辑调用复用一个 `amz-sdk-invocation-id`、
 * `attempt` 递增、第 2 次起 `amz-sdk-request` 多出 `ttl=`,并带 Kiro 自己的
 * `x-amzn-kiro-attempt: N;max=3`(2.x 叫 `x-kiro-attempt`)。网关此前把 attempt 写死成 1、且每次
 * 重试都换新 invocation-id——上游看到的每一次重试都是「全新的第一次请求」,
 * 重试语义整个丢失。
 *
 * 抓包依据见 `applyRetryHeaders` 头注释(`kiro/retry-executor.ts`)。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AxiosInstance } from 'axios';
import { validate as isUuid, version as uuidVersion } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import { operationRequest, RETRY_HEADERS } from '../../src/kiro/operation-request.js';
import {
  applyRetryHeaders,
  type RetryableRequest,
  RetryExecutor,
} from '../../src/kiro/retry-executor.js';
import type { SingleTokenManager } from '../../src/kiro/token-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CREDENTIALS = { accessToken: 'tok', region: 'us-east-1' } as unknown as KiroCredentials;

function makeRequest(): RetryableRequest<string> {
  return {
    label: 'Test',
    body: '{}',
    operation: 'generateAssistantResponse',
    buildHost: () => 'example.invalid',
    encodeBody: (b) => b,
    axiosConfig: {},
    readErrorBody: async (res) => String(res.data ?? ''),
  };
}

/** 收集每次 POST 的 headers;`statuses` 逐次决定返回码。 */
function makeExecutor(statuses: number[], bodies: string[] = []) {
  const sent: Record<string, string>[] = [];
  let i = 0;
  const client = {
    post: vi.fn(async (_url: string, _body: unknown, cfg: { headers: Record<string, string> }) => {
      sent.push({ ...cfg.headers });
      const status = statuses[i] ?? 200;
      const data = bodies[i] ?? '';
      i++;
      return { status, headers: {}, data, config: {} };
    }),
  } as unknown as AxiosInstance;

  const tokenManager = {
    acquireContext: async () => ({ credentials: CREDENTIALS, token: 'tok' }),
    forceRefreshToken: async () => 'tok2',
  } as unknown as SingleTokenManager;

  return { executor: new RetryExecutor(tokenManager, client), sent };
}

describe('kiro-cli 重试头', () => {
  it('首次请求:attempt=1、无 ttl、带 x-amzn-kiro-attempt', async () => {
    const { executor, sent } = makeExecutor([200]);
    await executor.execute(makeRequest());

    expect(sent).toHaveLength(1);
    expect(sent[0]['amz-sdk-request']).toBe('attempt=1; max=3');
    expect(sent[0]['x-amzn-kiro-attempt']).toBe('1;max=3');
    const id = sent[0]['amz-sdk-invocation-id'];
    expect(isUuid(id) && uuidVersion(id) === 4).toBe(true);
  });

  it('401 force-refresh 重试:同一 invocation-id、attempt 递增、第 2 次带 ttl', async () => {
    const { executor, sent } = makeExecutor(
      [401, 200],
      ['The bearer token included in the request is invalid', ''],
    );
    await executor.execute(makeRequest());

    expect(sent).toHaveLength(2);
    // 同一逻辑调用 —— invocation-id 必须复用,否则上游无从知道这是同一次调用的重试
    expect(sent[1]['amz-sdk-invocation-id']).toBe(sent[0]['amz-sdk-invocation-id']);
    expect(sent[1]['x-amzn-kiro-attempt']).toBe('2;max=3');
    expect(sent[1]['amz-sdk-request']).toMatch(/^ttl=\d{8}T\d{6}Z; attempt=2; max=3$/);
  });

  it('两次独立调用用不同的 invocation-id（对应 kiro-cli 的外层重试）', async () => {
    const { executor, sent } = makeExecutor([200, 200]);
    await executor.execute(makeRequest());
    await executor.execute(makeRequest());

    expect(sent[1]['amz-sdk-invocation-id']).not.toBe(sent[0]['amz-sdk-invocation-id']);
    // 新的逻辑调用,attempt 归 1
    expect(sent[1]['x-amzn-kiro-attempt']).toBe('1;max=3');
  });

  it('重试头由 executor 注入，operationRequest 不产出它们', async () => {
    const { headers } = operationRequest('generateAssistantResponse', 'h', 'tok');
    expect(headers['amz-sdk-request']).toBeUndefined();

    const { executor, sent } = makeExecutor([200]);
    await executor.execute(makeRequest());
    expect(sent[0]['amz-sdk-request']).toBeDefined();
  });
});

describe('不走 executor 的端点:差异只在参数里', () => {
  it('单次调用端点 max 可覆盖、Kiro 自定义头可关（GetFeatureConfiguration 的形态）', () => {
    const headers: Record<string, string> = {};
    applyRetryHeaders(headers, 'inv-1', 1, RETRY_HEADERS.getFeatureConfiguration);

    expect(headers['amz-sdk-request']).toBe('attempt=1; max=1');
    // 没有该端点的抓包证据 → 不发,别顺手补一个没抓到过的头
    expect(headers['x-amzn-kiro-attempt']).toBeUndefined();
  });

  it('OIDC refresh 是另一个服务:max=4,同一个 formatter', () => {
    const headers: Record<string, string> = {};
    applyRetryHeaders(headers, 'inv-2', 1, { maxAttempts: 4, kiroAttemptHeader: false });

    expect(headers['amz-sdk-request']).toBe('attempt=1; max=4');
    expect(headers['x-amzn-kiro-attempt']).toBeUndefined();
  });

  it('CreateResponse 不经 AWS SDK:只带 Kiro 自己的 attempt 头', () => {
    const headers: Record<string, string> = {};
    applyRetryHeaders(headers, 'inv-3', 2, RETRY_HEADERS.createResponse);

    expect(headers).toEqual({ 'x-amzn-kiro-attempt': '2;max=3' });
  });

  it('token-manager 不再手写重试头字面量（格式只有一个 owner）', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/kiro/token-manager.ts'),
      'utf-8',
    );
    // 手写 `'amz-sdk-request': 'attempt=1; max=N'` 是这次收敛掉的形态:两处各记一遍
    // 格式,上游改语法(如 2.21.1 加 ttl)时必然只改到一处。
    expect(src).not.toMatch(/['"]amz-sdk-request['"]\s*:/);
    expect(src).toMatch(/applyRetryHeaders\(/);
  });
});
