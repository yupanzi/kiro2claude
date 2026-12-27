/**
 * 下游 HTTP 透明压缩(`shared/http-compression.ts`)的集成测试:真实 Claude / OpenAI 路由 +
 * stub KiroProvider。规则的来由见模块头注释,这里逐条钉住:
 *
 * 1. 不协商压缩的请求不变 —— 与把压缩层换成空函数的同一套路由逐字节比较。
 * 2. 请求解压 —— 各 coding、协商失败、先鉴权再解压、解压量封顶。
 * 3. 响应压缩 / SSE 不压缩。
 * 4. 真实 socket —— 拒绝、出错、断连时连接和上游的行为(inject 测不出来)。
 * 5. 与插件共存 —— 压缩层不出核心路由的作用域。
 *
 * coding 全量只在 Claude 端点上跑:解码与路由无关,其余端点各验一种。
 */

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import fastifyCompress from '@fastify/compress';
import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import * as claudeRoutes from '../../src/routes/claude.js';
import * as openaiRoutes from '../../src/routes/openai.js';
import { registerHttpCompression } from '../../src/shared/http-compression.js';
import * as requestContext from '../../src/shared/request-context.js';
import { framesWithMetering } from '../helpers/event-stream.js';

const LAYER = '../../src/shared/http-compression.js';
const API_KEY = 'test-key';
const JSON_TYPE = { 'content-type': 'application/json' };
const JSON_AUTH = { ...JSON_TYPE, 'x-api-key': API_KEY };
const METERING = { unit: 'credit', unitPlural: 'credits', usage: 0.005 };
const MODEL = 'claude-sonnet-5-5';
const MiB = 1024 * 1024;
const ALL_CODINGS = 'zstd, br, gzip, deflate';
/** 越过 @fastify/compress 默认的 1 KiB 阈值。 */
const LONG_REPLY = 'The quick brown fox jumps over the lazy dog. '.repeat(100);
/**
 * 越过插件按核数算的默认 syncThreshold 上限(64 KiB)。默认配置下这种响应走插件的流式
 * 压缩,而 handler 是「async + reply.send、不 return reply」:Fastify 在 handler resolve 时
 * 看到响应头还没写出,会再 send(undefined),响应体变空。与核数无关地钉住这条路径。
 */
const HUGE_REPLY = 'The quick brown fox jumps over the lazy dog. '.repeat(3000);

const ENDPOINTS = [
  {
    name: 'Claude',
    url: '/claude/v1/messages',
    body: { model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
  },
  {
    name: 'Chat',
    url: '/openai/v1/chat/completions',
    body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
  },
  { name: 'Responses', url: '/openai/v1/responses', body: { model: MODEL, input: 'hi' } },
] as const;
const CLAUDE = ENDPOINTS[0];

const CODECS: Record<string, { encode(d: Buffer): Buffer; decode(d: Buffer): Buffer }> = {
  zstd: { encode: (d) => zlib.zstdCompressSync(d), decode: (d) => zlib.zstdDecompressSync(d) },
  br: { encode: (d) => zlib.brotliCompressSync(d), decode: (d) => zlib.brotliDecompressSync(d) },
  gzip: { encode: (d) => zlib.gzipSync(d), decode: (d) => zlib.gunzipSync(d) },
  deflate: { encode: (d) => zlib.deflateSync(d), decode: (d) => zlib.inflateSync(d) },
};

// ---------------------------------------------------------------------------
// App 装配
// ---------------------------------------------------------------------------

async function* bufferStream(buffers: Buffer[]): AsyncIterable<Buffer> {
  for (const buf of buffers) yield buf;
}

function axiosResponse(data: unknown): AxiosResponse {
  return {
    data: data as AxiosResponse['data'],
    status: 200,
    statusText: 'OK',
    headers: {},
    config: {} as AxiosResponse['config'],
  };
}

let apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.map((app) => app.close()));
  apps = [];
});

/** 同一套路由,但压缩层是空函数。ALS 也要取自这份新模块图,路由才读得到上下文。 */
async function modulesWithoutLayer() {
  vi.resetModules();
  vi.doMock(LAYER, () => ({ registerHttpCompression: async () => {} }));
  try {
    return {
      claude: await import('../../src/routes/claude.js'),
      openai: await import('../../src/routes/openai.js'),
      context: await import('../../src/shared/request-context.js'),
    };
  } finally {
    vi.doUnmock(LAYER);
    vi.resetModules();
  }
}

interface AppOptions {
  layer?: boolean;
  reply?: string;
  /** 核心路由注册之后跑,时机同 index.ts 里的插件注册。 */
  plugin?: (app: FastifyInstance) => unknown;
}

async function buildApp({ layer = true, reply = 'hi', plugin }: AppOptions = {}) {
  const { claude, openai, context } = layer
    ? { claude: claudeRoutes, openai: openaiRoutes, context: requestContext }
    : await modulesWithoutLayer();
  const frames = framesWithMetering(METERING, reply);
  let calls = 0;
  const kiroProvider = {
    callApi: async () => {
      calls++;
      return axiosResponse(Buffer.concat(frames));
    },
    callApiStream: async () => {
      calls++;
      return axiosResponse(bufferStream(frames));
    },
    availableModelIds: async () => undefined,
  } as unknown as KiroProvider;

  const app = Fastify({ logger: false });
  apps.push(app);
  // 镜像 index.ts 的 onRequest;reqId 固定,两个 app 的输出才能逐字节比较。
  app.addHook('onRequest', (_request, res, done) => {
    res.header('x-request-id', 'test-req');
    context.requestContextStorage.run({ reqId: 'test-req', startTime: Date.now() }, done);
  });
  const deps = {
    apiKey: API_KEY,
    kiroProvider,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus: new HookBus(),
  };
  await app.register((i) => claude.registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register((i) => openai.registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await plugin?.(app);
  /** 上游被调用的次数:被拒的请求必须在到达 handler 前拦下。 */
  return { app, upstreamCalls: () => calls };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const json = (body: unknown): Buffer => Buffer.from(JSON.stringify(body));

function post(
  app: FastifyInstance,
  url: string,
  payload: Buffer | Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({ method: 'POST', url, headers: { ...JSON_AUTH, ...headers }, payload });
}

/** 抹掉每次请求都不同的字段(随机 id、时间戳),剩下的必须逐字节一致。 */
function normalize(body: string): string {
  return body
    .replace(/"(id|[a-z_]+_id)":"[^"]*"/g, '"$1":"<id>"')
    .replace(/"(created|created_at|completed_at)":\d+/g, '"$1":0');
}

function comparableHeaders(res: LightMyRequestResponse): Record<string, unknown> {
  const { date: _date, connection: _connection, ...rest } = res.headers;
  return rest;
}

/** 真实 socket 上的一次请求。`body` 给数组就分块上传(chunked,无 content-length)。 */
function request(
  base: string,
  options: http.RequestOptions & { path: string },
  body?: Buffer | Buffer[],
): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(options.path, base), options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        data += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (Array.isArray(body)) {
      for (const chunk of body) req.write(chunk);
      req.end();
    } else {
      req.end(body);
    }
  });
}

const listen = (app: FastifyInstance) => app.listen({ port: 0, host: '127.0.0.1' });

// ---------------------------------------------------------------------------
// 1. 不协商压缩的请求不变
// ---------------------------------------------------------------------------

describe.each(ENDPOINTS)('$name: uncompressed requests are untouched', ({ url, body }) => {
  it.each([
    false,
    true,
  ])('stream=%s: same headers and body as without the layer', async (stream) => {
    const baseline = await buildApp({ layer: false, reply: LONG_REPLY });
    const withLayer = await buildApp({ reply: LONG_REPLY });

    const before = await post(baseline.app, url, { ...body, stream });
    const after = await post(withLayer.app, url, { ...body, stream });

    expect(before.statusCode).toBe(200);
    expect(after.statusCode).toBe(200);
    expect(comparableHeaders(after)).toEqual(comparableHeaders(before));
    expect(normalize(after.payload)).toBe(normalize(before.payload));
  });
});

describe('uncompressed edge cases', () => {
  it('the baseline really runs without the layer', async () => {
    const { app } = await buildApp({ layer: false });
    const res = await post(app, CLAUDE.url, zlib.gzipSync(json(CLAUDE.body)), {
      'content-encoding': 'gzip',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toMatch(/^FST_ERR_CTP_/);
  });

  it('a plain request without a key is still rejected after body parsing', async () => {
    const { app } = await buildApp();
    const bad = { method: 'POST', url: CLAUDE.url, headers: JSON_TYPE, payload: '{' } as const;
    expect((await app.inject(bad)).statusCode).toBe(400);
    expect((await app.inject({ ...bad, payload: '{}' })).statusCode).toBe(401);
  });

  it.each(['GET', 'HEAD'] as const)('Content-Encoding on a %s is ignored', async (method) => {
    const { app } = await buildApp();
    const res = await app.inject({
      method,
      url: '/claude/v1/models',
      // 这些方法即便带 body,Fastify 也不解析
      headers: { 'x-api-key': API_KEY, 'content-encoding': 'made-up', 'content-length': '5' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('Content-Encoding on an empty body is ignored', async () => {
    const { app } = await buildApp();
    const res = await post(app, CLAUDE.url, Buffer.alloc(0), {
      'content-encoding': 'gzip',
      'content-length': '0',
    });
    expect(res.json().code).toBe('FST_ERR_CTP_EMPTY_JSON_BODY');
  });

  it('Content-Encoding: identity is a plain body', async () => {
    const { app } = await buildApp();
    const res = await post(app, CLAUDE.url, CLAUDE.body, { 'content-encoding': 'identity' });
    expect(res.statusCode).toBe(200);
  });

  it('small replies and Accept-Encoding: identity stay uncompressed', async () => {
    const small = await buildApp();
    const long = await buildApp({ reply: LONG_REPLY });
    for (const [{ app }, accept] of [
      [small, 'gzip'],
      [long, 'identity'],
    ] as const) {
      const res = await post(app, CLAUDE.url, CLAUDE.body, { 'accept-encoding': accept });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.json().content).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. 请求解压
// ---------------------------------------------------------------------------

describe('request decoding', () => {
  const skippableFrame = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 4, 0, 0, 0, 1, 2, 3, 4]);
  const claudeJson = json(CLAUDE.body);
  const half = claudeJson.length >> 1;

  it.each([
    ...Object.keys(CODECS).map((c) => [c, c, CODECS[c].encode(claudeJson)] as const),
    ['x-gzip alias', 'x-gzip', zlib.gzipSync(claudeJson)],
    ['upper case', 'GZIP', zlib.gzipSync(claudeJson)],
    ['identity + gzip', 'identity, gzip', zlib.gzipSync(claudeJson)],
    // pzstd 的产物就是多帧;Node < 24.22 只解第一帧
    [
      'multi-frame zstd',
      'zstd',
      Buffer.concat([
        skippableFrame,
        zlib.zstdCompressSync(claudeJson.subarray(0, half)),
        zlib.zstdCompressSync(claudeJson.subarray(half)),
      ]),
    ],
  ] as const)('%s decodes to the same request', async (_name, coding, payload) => {
    const { app } = await buildApp();
    const plain = await post(app, CLAUDE.url, CLAUDE.body);
    const encoded = await post(app, CLAUDE.url, payload, { 'content-encoding': coding });

    expect(encoded.statusCode).toBe(200);
    expect(normalize(encoded.payload)).toBe(normalize(plain.payload));
  });

  it.each([
    ['unknown', 'compress'],
    ['stacked', 'gzip, br'],
    ['thousands of codings', 'br,'.repeat(5000)],
  ])('%s → 415 listing what is accepted', async (_name, coding) => {
    const { app, upstreamCalls } = await buildApp();
    const res = await post(app, CLAUDE.url, claudeJson, { 'content-encoding': coding });

    expect(res.statusCode).toBe(415);
    expect(res.headers['accept-encoding']).toBe(ALL_CODINGS);
    expect(res.json().code).toBe('UNSUPPORTED_CONTENT_ENCODING');
    expect(upstreamCalls()).toBe(0);
  });

  it.each([
    ['plain JSON declared as gzip', 'gzip', claudeJson],
    ['truncated gzip', 'gzip', zlib.gzipSync(claudeJson).subarray(0, -10)],
    ['truncated br', 'br', zlib.brotliCompressSync(claudeJson).subarray(0, 8)],
    ['truncated zstd', 'zstd', zlib.zstdCompressSync(claudeJson).subarray(0, -10)],
  ])('%s → 400 with a neutral message', async (_name, coding, payload) => {
    const { app, upstreamCalls } = await buildApp();
    const res = await post(app, CLAUDE.url, payload, { 'content-encoding': coding });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'INVALID_ENCODED_BODY',
      message: 'Request body could not be decoded with its declared Content-Encoding',
    });
    expect(upstreamCalls()).toBe(0);
  });

  it.each(ENDPOINTS)('$name: no key → 401 before anything is decoded', async ({ url }) => {
    const { app } = await buildApp();
    // 解不开的 body:若先解压会是 400
    for (const coding of ['gzip', 'compress']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { ...JSON_TYPE, 'content-encoding': coding },
        payload: Buffer.from('not gzip'),
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.type).toBe('authentication_error');
    }
  });

  it.each(ENDPOINTS)('$name: CORS preflight allows Content-Encoding', async ({ url }) => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url,
      headers: {
        origin: 'https://example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-encoding',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-headers']).toMatch(/content-encoding/i);
  });
});

describe('decoded size is capped at the route bodyLimit', () => {
  const LIMIT = 64 * 1024;
  /** ~33 KB 解开 32 MiB。压缩后要小于 LIMIT,否则 Fastify 按 content-length 就 413 了。 */
  const bomb = Buffer.concat(Array(32).fill(zlib.gzipSync(Buffer.alloc(MiB))));
  const gzipped = { ...JSON_AUTH, 'content-encoding': 'gzip' };

  async function smallLimitApp(register = registerHttpCompression): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    apps.push(app);
    await register(app, API_KEY);
    app.post('/echo', { bodyLimit: LIMIT }, async (req) => req.body);
    return app;
  }

  it('decoding stops at the limit instead of inflating the whole bomb', async () => {
    const gunzip = vi.spyOn(zlib, 'gunzip');
    vi.resetModules(); // 模块在加载时取 zlib.gunzip,要在 spy 之后重新加载
    const app = await smallLimitApp((await import(LAYER)).registerHttpCompression);
    const res = await app.inject({ method: 'POST', url: '/echo', headers: gzipped, payload: bomb });

    expect(bomb.length).toBeLessThan(LIMIT);
    expect(res.statusCode).toBe(413);
    expect(res.json().code).toBe('FST_ERR_CTP_BODY_TOO_LARGE');
    expect(gunzip).toHaveBeenCalledOnce();
    expect(gunzip.mock.calls[0][1]).toMatchObject({ maxOutputLength: LIMIT });
  });

  it('a body that decodes to exactly the limit passes', async () => {
    const app = await smallLimitApp();
    const payload = json('x'.repeat(LIMIT - 2));
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: gzipped,
      payload: zlib.gzipSync(payload),
    });
    expect(payload).toHaveLength(LIMIT);
    expect(res.statusCode).toBe(200);
  });

  it('a chunked upload past the limit → 413, however little it decodes to', async () => {
    const app = await smallLimitApp();
    // 空 gzip member:输入很长,输出恒为 0 —— 只有压缩后的长度能拦住它
    const empty = Buffer.concat(Array(200).fill(zlib.gzipSync('')));
    const base = await listen(app);
    const res = await request(
      base,
      { path: '/echo', method: 'POST', headers: gzipped },
      Array(Math.ceil((LIMIT * 2) / empty.length)).fill(empty),
    );
    expect(res.status).toBe(413);
  });
});

// ---------------------------------------------------------------------------
// 3. 响应压缩 / SSE 不压缩
// ---------------------------------------------------------------------------

describe('response compression', () => {
  it.each(Object.keys(CODECS))('non-stream, Accept-Encoding: %s', async (coding) => {
    const { app } = await buildApp({ reply: LONG_REPLY });
    const plain = await post(app, CLAUDE.url, CLAUDE.body);
    const res = await post(app, CLAUDE.url, CLAUDE.body, { 'accept-encoding': coding });

    expect(res.headers['content-encoding']).toBe(coding);
    expect(String(res.headers.vary)).toMatch(/accept-encoding/i);
    expect(res.rawPayload.length).toBeLessThan(plain.rawPayload.length);
    const decoded = CODECS[coding].decode(res.rawPayload).toString('utf8');
    expect(normalize(decoded)).toBe(normalize(plain.payload));
  });
});

describe.each(ENDPOINTS)('$name: response compression', ({ url, body }) => {
  it('a non-stream reply above any default syncThreshold is delivered whole', async () => {
    const { app } = await buildApp({ reply: HUGE_REPLY });
    const plain = await post(app, url, body);
    const res = await post(app, url, body, { 'accept-encoding': 'gzip' });

    expect(plain.rawPayload.length).toBeGreaterThan(64 * 1024);
    expect(res.headers['content-encoding']).toBe('gzip');
    const decoded = zlib.gunzipSync(res.rawPayload).toString('utf8');
    expect(normalize(decoded)).toBe(normalize(plain.payload));
  });

  it('SSE stays plain even when the client accepts every coding', async () => {
    const { app } = await buildApp({ reply: LONG_REPLY });
    const streaming = { ...body, stream: true };
    const plain = await post(app, url, streaming);
    const res = await post(app, url, streaming, { 'accept-encoding': ALL_CODINGS });

    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.payload).toContain(LONG_REPLY.slice(0, 40));
    expect(normalize(res.payload)).toBe(normalize(plain.payload));
  });
});

// ---------------------------------------------------------------------------
// 4. 真实 socket
// ---------------------------------------------------------------------------

describe('over a real socket', () => {
  /** 压不动的大请求体:上传撑满 socket 缓冲,拒绝 / 出错时连接处理不当就会露馅。 */
  const bigBody = json({
    ...CLAUDE.body,
    metadata: { user_id: randomBytes(3 * MiB).toString('hex') },
  });

  it.each(ENDPOINTS)('$name: fetch negotiates both directions by itself', async ({ url, body }) => {
    const { app } = await buildApp({ reply: LONG_REPLY });
    const base = await listen(app);
    for (const stream of [false, true]) {
      const res = await fetch(`${base}${url}`, {
        method: 'POST',
        headers: { ...JSON_AUTH, 'content-encoding': 'gzip' },
        body: zlib.gzipSync(json({ ...body, stream })),
      });
      expect(res.status).toBe(200);
      // Node fetch 默认就声明 Accept-Encoding
      expect(res.headers.has('content-encoding')).toBe(!stream);
      expect(await res.text()).toContain(LONG_REPLY.slice(0, 40));
    }
  });

  it('chunked compressed upload (no content-length)', async () => {
    const { app } = await buildApp();
    const encoded = zlib.gzipSync(bigBody);
    const res = await request(
      await listen(app),
      { path: CLAUDE.url, method: 'POST', headers: { ...JSON_AUTH, 'content-encoding': 'gzip' } },
      [encoded.subarray(0, 1000), encoded.subarray(1000)],
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ['401 without a key', { ...JSON_TYPE }, 401],
    ['415 for an unknown coding', { ...JSON_AUTH, 'content-encoding': 'compress' }, 415],
    ['415 for an unsupported Content-Type', { 'x-api-key': API_KEY, 'content-type': 'a/b' }, 415],
  ])('%s leaves the keep-alive connection usable', async (_name, headers, status) => {
    const { app } = await buildApp();
    const base = await listen(app);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const rejected = await request(
        base,
        {
          path: CLAUDE.url,
          method: 'POST',
          headers: { 'content-encoding': 'gzip', ...headers },
          agent,
        },
        zlib.gzipSync(bigBody),
      );
      expect(rejected.status).toBe(status);
      const next = await request(base, {
        path: '/claude/v1/models',
        headers: { 'x-api-key': API_KEY },
        agent,
      });
      expect(next.status).toBe(200);
    } finally {
      agent.destroy();
    }
  });

  it('a large undecodable or oversized upload gets its 400 / 413, not a broken pipe', async () => {
    const { app } = await buildApp();
    const base = await listen(app);
    const oversized = zlib.gzipSync(Buffer.concat([bigBody, Buffer.alloc(51 * MiB)]), { level: 1 });
    const send = (body: Buffer) =>
      request(
        base,
        { path: CLAUDE.url, method: 'POST', headers: { ...JSON_AUTH, 'content-encoding': 'gzip' } },
        body,
      );
    // 竞态:多跑几次,任何一次 EPIPE / ECONNRESET 都会 reject
    for (let i = 0; i < 5; i++) expect((await send(bigBody)).status).toBe(400);
    expect((await send(oversized)).status).toBe(413);
  });

  it('a client that leaves while its body is being decoded never reaches upstream', async () => {
    const errors: string[] = [];
    const { app, upstreamCalls } = await buildApp({
      plugin: (a) =>
        a.addHook('onError', async (_req, _reply, err) => {
          errors.push(err.code);
        }),
    });
    const base = await listen(app);
    // 40 MiB 空白:合法 JSON,解码足够久,断连一定落在解码期间
    const slow = zlib.gzipSync(Buffer.concat([json(CLAUDE.body), Buffer.alloc(40 * MiB, ' ')]));
    const req = http.request(new URL(CLAUDE.url, base), {
      method: 'POST',
      headers: { ...JSON_AUTH, 'content-encoding': 'gzip', 'content-length': slow.length },
    });
    req.on('error', () => {});
    req.end(slow, () => req.destroy());

    await vi.waitFor(() => expect(errors).toEqual(['CLIENT_CLOSED_REQUEST']), { timeout: 4000 });
    expect(upstreamCalls()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. 与插件共存
// ---------------------------------------------------------------------------

describe('gateway plugins', () => {
  it('plugin routes see the raw body and reply uncompressed', async () => {
    const { app } = await buildApp({
      plugin: (a) =>
        a.register(async (scope) => {
          scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) =>
            done(null, body),
          );
          scope.post('/plugin/echo', async (req) => req.body);
          scope.get('/plugin/text', async () => LONG_REPLY);
        }),
    });
    const payload = zlib.gzipSync('raw');
    const echoed = await app.inject({
      method: 'POST',
      url: '/plugin/echo',
      headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip' },
      payload,
    });
    expect(echoed.rawPayload).toEqual(payload);

    const text = await app.inject({ url: '/plugin/text', headers: { 'accept-encoding': 'gzip' } });
    expect(text.headers['content-encoding']).toBeUndefined();
    expect(text.payload).toBe(LONG_REPLY);
  });

  it('a plugin may register @fastify/compress itself, even on the root', async () => {
    const { app } = await buildApp({ plugin: (a) => a.register(fastifyCompress) });
    await app.ready();
    const res = await post(app, CLAUDE.url, zlib.gzipSync(json(CLAUDE.body)), {
      'content-encoding': 'gzip',
    });
    expect(res.statusCode).toBe(200);
  });

  it('an async preParsing hook from a plugin does not lose decode errors', async () => {
    const { app } = await buildApp({
      plugin: (a) =>
        a.addHook('preParsing', async (_req, _reply, payload) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return payload;
        }),
    });
    const res = await post(app, CLAUDE.url, Buffer.from('not gzip'), {
      'content-encoding': 'gzip',
    });
    expect(res.json().code).toBe('INVALID_ENCODED_BODY');
  });

  it('a plugin that reads the body without an error listener cannot crash the process', async () => {
    const { app } = await buildApp({
      plugin: (a) =>
        a.addHook('preParsing', async (_req, _reply, payload) => {
          payload.pipe(new PassThrough());
          return Readable.from(['{}']);
        }),
    });
    // 没有兜底监听时,这里会冒出 uncaughtException,vitest 判整个文件失败
    const res = await post(app, CLAUDE.url, Buffer.from('not gzip'), {
      'content-encoding': 'gzip',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(res.statusCode).toBe(400);
  });
});
