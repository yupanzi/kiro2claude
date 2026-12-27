/**
 * `GET /models` 只列网关目录与账号可用模型的交集,两个协议端点列同一批;还没拉到上游列表时列全量。
 * 真相源 `claude/models-catalog.ts` `listedModels`。
 */

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { listedModels, MODELS } from '../../src/claude/models-catalog.js';
import { buildGatewayApp } from '../helpers/gateway-app.js';

const ids = (models: Array<{ id: string }>) => models.map((m) => m.id);

describe('listedModels', () => {
  it('没拉到上游列表时列全量', () => {
    expect(listedModels(undefined)).toBe(MODELS);
  });

  it('按上游 id 取交集,-thinking 变体随基础模型', () => {
    const available = new Set(['claude-opus-5.5', 'gpt-5.6-sol', 'auto']);
    expect(ids(listedModels(available))).toEqual([
      'claude-opus-5-5',
      'claude-opus-5-5-thinking',
      'gpt-5.6-sol',
    ]);
  });
});

describe('GET /models:两个协议列同一批', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('只列账号可用的模型', async () => {
    const available = new Set(['claude-haiku-5.5', 'amazon-ergo']);
    app = await buildGatewayApp([], { availableModels: available });
    const expected = ['claude-haiku-5-5', 'claude-haiku-5-5-thinking', 'amazon-ergo'];
    for (const url of ['/claude/v1/models', '/openai/v1/models']) {
      const res = await app.inject({ method: 'GET', url, headers: { 'x-api-key': 'test-key' } });
      expect(res.statusCode).toBe(200);
      expect(ids(res.json().data)).toEqual(expected);
    }
  });
});
