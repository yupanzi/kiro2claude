/**
 * Codex standalone web search(`POST /openai/v1/alpha/search`,`src/openai/web-search.ts`)。
 * 请求 / 响应形状是 Codex 的实测:响应只认 `{output: string}`,缺字段 Codex 报解码错误。
 */

import type { AxiosResponse } from 'axios';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { ProviderError } from '../../src/kiro/provider-error.js';
import { buildSearchQuery } from '../../src/openai/web-search.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { routeDeps } from '../helpers/route-deps.js';

const KEY = 'sk-test';

function mcpResult(results: unknown[]) {
  return {
    result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ results }) }] },
  };
}

const nodeResults = [
  {
    title: 'Node.js Releases',
    url: 'https://nodejs.org/en/about/previous-releases',
    snippet: 'Production applications should only use Active LTS or Maintenance LTS releases.',
    publishedDate: Date.UTC(2026, 11, 1),
  },
  { title: 'Downloads', url: 'https://nodejs.org/en/download' },
];

/** Codex 实测的请求体,只换 commands。 */
function codexBody(commands: Record<string, unknown>, model = 'gpt-5.6-luna') {
  return {
    id: '01a2b5b9-3224-7ce0-809c-aeffd1e673b8',
    model,
    input: [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'find the latest node release' }],
      },
    ],
    commands,
    settings: { allowed_callers: ['direct'], external_web_access: true },
    max_output_tokens: 10000,
  };
}

type McpCall = { id: string; params: { arguments: { query: string } } };

async function run(
  body: unknown,
  respond: (request: McpCall) => unknown = () => mcpResult(nodeResults),
  headers: Record<string, string> = { authorization: `Bearer ${KEY}` },
) {
  const callMcp = vi.fn(async (request: object) => {
    const out = respond(request as McpCall);
    if (out instanceof Error) throw out;
    return { data: out } as AxiosResponse;
  });
  const app = Fastify({ logger: false });
  await app.register(
    async (instance) =>
      registerOpenAiRoutes(
        instance,
        routeDeps({ apiKey: KEY, kiroProvider: { callMcp } as unknown as KiroProvider }),
      ),
    { prefix: '/openai/v1' },
  );
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/openai/v1/alpha/search',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: body as object,
    });
    return { res, callMcp };
  } finally {
    await app.close();
  }
}

describe('standalone web search endpoint', () => {
  it('runs each search_query through MCP and returns {output: string}', async () => {
    const { res, callMcp } = await run(
      codexBody({ search_query: [{ q: 'latest node release' }], response_length: 'short' }),
    );
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(Object.keys(json)).toEqual(['output']);
    expect(typeof json.output).toBe('string');
    // snippet / URL / 日期都要进模型上下文
    expect(json.output).toContain('https://nodejs.org/en/about/previous-releases');
    expect(json.output).toContain('Production applications should only use');
    expect(json.output).toContain('December 1, 2026');
    const sent = callMcp.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'web_search', arguments: { query: 'latest node release' } },
    });
    // GPT 的工具调用 id 形状(KAS 用模型的 call id 作 JSON-RPC id)
    expect(sent.id).toMatch(/^call_[0-9a-f-]{36}$/);
  });

  it('runs batched queries independently and caps them at four', async () => {
    const queries = ['a', 'b', 'c', 'd', 'e'].map((q) => ({ q }));
    const { res, callMcp } = await run(codexBody({ search_query: queries }));
    expect(res.statusCode).toBe(200);
    expect(callMcp).toHaveBeenCalledTimes(4);
    expect(res.json().output).toContain('Only the first 4 queries were run.');
  });

  it('folds domains into site: and trims queries to the 200-char upstream limit', () => {
    expect(buildSearchQuery({ q: 'release', domains: ['nodejs.org'] })).toBe(
      'site:nodejs.org release',
    );
    expect(buildSearchQuery({ q: 'release', domains: ['a.org', 'b.org'] })).toBe(
      '(site:a.org OR site:b.org) release',
    );
    // 带空格 / 运算符的 domain 不拼进查询
    expect(buildSearchQuery({ q: 'x', domains: ['evil.org OR y'] })).toBe('x');
    expect([...(buildSearchQuery({ q: '字'.repeat(300) }) ?? '')]).toHaveLength(200);
    expect(buildSearchQuery({ q: '   ' })).toBeUndefined();
  });

  it('answers unsupported commands in output instead of failing the tool call', async () => {
    const { res, callMcp } = await run(
      codexBody({ open: [{ ref_id: 'https://nodejs.org/en/download' }], response_length: 'short' }),
    );
    expect(res.statusCode).toBe(200);
    expect(callMcp).not.toHaveBeenCalled();
    expect(res.json().output).toMatch(/Not available in this service: open\..*shell command/);
  });

  it('reports one failed query inline and keeps the others', async () => {
    const { res } = await run(
      codexBody({ search_query: [{ q: 'good' }, { q: 'bad' }] }),
      (request) =>
        request.params.arguments.query === 'bad'
          ? { error: { code: -1, message: 'private upstream failure' } }
          : mcpResult(nodeResults),
    );
    expect(res.statusCode).toBe(200);
    const { output } = res.json();
    expect(output).toContain('Node.js Releases');
    expect(output).toContain('Search for "bad" failed: the service could not complete the search.');
    expect(output).not.toMatch(/private|upstream/);
  });

  it('maps a fully failed search to the provider error, keeping Retry-After', async () => {
    const { res } = await run(
      codexBody({ search_query: [{ q: 'x' }] }),
      () =>
        new ProviderError(
          { kind: 'rate_limited', retryAfterSeconds: 7, status: 429 },
          'private rate limit',
        ),
    );
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.json().error.type).toBeDefined();
    expect(res.body).not.toMatch(/private|upstream/);
  });

  it('treats an explicit empty result as a successful search', async () => {
    const { res } = await run(codexBody({ search_query: [{ q: 'nothing' }] }), () => mcpResult([]));
    expect(res.statusCode).toBe(200);
    expect(res.json().output).toBe('Search results for "nothing": no results.');
  });

  it.each([
    [{ model: 'gpt-5.6-luna' }, 'commands is required'],
    [codexBody({ response_length: 'short' }), 'commands.search_query is required'],
    [codexBody({ search_query: [{ q: 'x' }] }, 'o3'), 'Model not supported: o3'],
  ])('rejects malformed requests with 400 (%#)', async (body, message) => {
    const { res, callMcp } = await run(body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(message);
    expect(callMcp).not.toHaveBeenCalled();
  });

  it('requires the gateway API key like every other OpenAI route', async () => {
    const { res, callMcp } = await run(codexBody({ search_query: [{ q: 'x' }] }), undefined, {});
    expect(res.statusCode).toBe(401);
    expect(callMcp).not.toHaveBeenCalled();
  });
});
