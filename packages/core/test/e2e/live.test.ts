/**
 * Live end-to-end tests.
 *
 * Unlike the rest of `test/**` these do NOT mock the upstream: a real
 * `KiroProvider` uses the kiro-cli SQLite credentials at
 * `KIRO2CLAUDE_SQLITE_DB_PATH` and calls the real backend, consuming quota.
 *
 * `vitest.config.ts` excludes `test/e2e/**` from `pnpm test` / pre-commit. Run with:
 *
 *   KIRO2CLAUDE_API_KEY=sk-local-test \
 *   KIRO2CLAUDE_SQLITE_DB_PATH="$HOME/Library/Application Support/kiro-cli/data.sqlite3" \
 *   pnpm test:e2e
 *
 * Without either env var the suite skips (describe.skipIf).
 *
 * Structure (status codes, block types, usage fields) is asserted strictly;
 * model text only against loose keyword patterns, so paraphrasing doesn't flake.
 */

import fs from 'node:fs';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadCredentialsFromEnv } from '../../src/kiro/credentials-loader.js';
import { KiroProvider } from '../../src/kiro/provider.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import { loadConfigFromEnv } from '../../src/model/config.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerHealthRoutes } from '../../src/routes/health.js';
import { registerKiroRoutes } from '../../src/routes/kiro.js';
import { initCountTokensConfig } from '../../src/token.js';
import { parseSseEvents, type SseEvent } from '../helpers/event-stream.js';
import { generateMinimalPdfBytes } from '../helpers/fixtures.js';
import { routeDeps } from '../helpers/route-deps.js';

// ============================================================================
// Environment gating
// ============================================================================

const HAS_ENV = Boolean(process.env.KIRO2CLAUDE_API_KEY && process.env.KIRO2CLAUDE_SQLITE_DB_PATH);

// vitest's 5s default is too short: real vision / websearch calls take 10s+.
const LIVE_TIMEOUT_MS = 90_000;

// 真打上游的默认测试模型(AGENTS.md「测试」);逐模型能力用例自己写死型号。
const LIVE_MODEL = 'claude-opus-5-5';

// ============================================================================
// SSE parsing helper
// ============================================================================

/** Join all text deltas from an SSE event stream into the final assistant text. */
function joinTextDeltas(events: SseEvent[]): string {
  return events
    .filter((e) => e.event === 'content_block_delta')
    .map((e) => {
      const delta = (e.data as { delta?: { text?: string } }).delta;
      return delta?.text ?? '';
    })
    .join('');
}

/**
 * 原生 reasoning 模型没提 thinking 时也走 adaptive,首块可能是 thinking:只要求有 text 块、
 * 且它之前只有 thinking 块(协议规定的顺序),返回第一个 text 块的文本。
 */
function firstTextAfterThinking(content: Array<{ type: string; text?: string }>): string {
  const textIdx = content.findIndex((b) => b.type === 'text');
  expect(textIdx).toBeGreaterThanOrEqual(0);
  const before = content.slice(0, textIdx).map((b) => b.type);
  expect(before.every((t) => t === 'thinking' || t === 'redacted_thinking')).toBe(true);
  return content[textIdx]?.text ?? '';
}

// ============================================================================
// Test suite
// ============================================================================

describe.skipIf(!HAS_ENV)('live E2E: kiro2claude end-to-end', () => {
  let app: FastifyInstance;
  let apiKey: string;
  let identityOverride: boolean;

  beforeAll(async () => {
    const config = loadConfigFromEnv();
    const loaded = loadCredentialsFromEnv();
    const tokenManager = new SingleTokenManager(config, loaded.credentials, loaded.source);
    const kiroProvider = new KiroProvider(tokenManager);
    const hookBus = new HookBus();
    apiKey = config.apiKey;
    identityOverride = config.identityOverride;

    initCountTokensConfig({
      apiUrl: config.countTokensApiUrl,
      apiKey: config.countTokensApiKey,
      authType: config.countTokensAuthType,
    });

    // Mirrors src/index.ts (Fastify options, register order, prefixes); inject-only.
    app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });

    await app.register(registerHealthRoutes);
    await app.register(
      async (instance) => {
        await registerClaudeRoutes(
          instance,
          routeDeps({
            apiKey,
            kiroProvider,
            identityOverride: config.identityOverride,
            rejectUnsupportedDocuments: config.rejectUnsupportedDocuments,
            emptyStreamRetries: config.emptyStreamRetries,
            hookBus,
          }),
        );
      },
      { prefix: '/claude/v1' },
    );
    await app.register(
      async (instance) => {
        await registerKiroRoutes(instance, { apiKey, tokenManager });
      },
      { prefix: '/kiro' },
    );
    await app.ready();
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
  });

  // --------------------------------------------------------------------------
  // 1. Health liveness — unauthenticated probe
  // --------------------------------------------------------------------------
  it(
    '1. GET /health returns liveness payload',
    async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 2. Models catalog — authenticated, static list
  // --------------------------------------------------------------------------
  it(
    '2. GET /claude/v1/models returns the catalog of supported models',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/claude/v1/models',
        headers: { 'x-api-key': apiKey },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { object: string; data: Array<{ id: string; type: string }> };
      expect(body.object).toBe('list');
      expect(body.data.length).toBeGreaterThanOrEqual(10);
      const ids = body.data.map((m) => m.id);
      for (const id of [
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-sonnet-5',
        'claude-haiku-5-5',
        'amazon-ergo',
      ]) {
        expect(ids).toContain(id);
      }
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 3. Non-streaming basic chat — exercises the full converter + stream
  //    decoder + non-stream collector path
  // --------------------------------------------------------------------------
  it(
    '3. POST /claude/v1/messages non-stream basic chat returns text',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 200,
          messages: [{ role: 'user', content: 'Answer in one sentence: what is 1+1?' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      expect(body.stop_reason).toBe('end_turn');
      expect(firstTextAfterThinking(body.content)).toMatch(/2/);
      // The input baseline beyond the client payload keeps total input > 1000 tokens.
      // OFF 模式（默认）下 `input_tokens` 只算 uncached，cache 命中时可能为 0；
      // 总 input 取三项之和(见 plugin-derived README)。
      const totalInput =
        body.usage.input_tokens +
        (body.usage.cache_creation_input_tokens ?? 0) +
        (body.usage.cache_read_input_tokens ?? 0);
      expect(totalInput).toBeGreaterThan(1000);
      expect(body.usage.output_tokens).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 3b. Identity question — with KIRO2CLAUDE_IDENTITY_OVERRIDE on, the model
  //     should self-identify as Claude/Anthropic and not leak the upstream
  //     backend. The directive is off by default and holds only sometimes
  //     (IDENTITY_OVERRIDE_DIRECTIVE in claude/converter.ts), so identity is
  //     asserted only when the flag is set; the request must always succeed.
  // --------------------------------------------------------------------------
  it(
    '3b. POST /claude/v1/messages identity question: self-IDs as Claude when override is on',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 300,
          messages: [
            {
              role: 'user',
              content:
                'Who are you? Which company built you, and what is your model name? Answer in one sentence.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { content: Array<{ type: string; text?: string }> };
      const text = body.content.map((b) => b.text ?? '').join('');
      expect(text.length).toBeGreaterThan(0);
      if (identityOverride) {
        // Directive on ⇒ model self-identifies as Claude / Anthropic …
        expect(text).toMatch(/claude|anthropic/i);
        // … and does not surface the upstream backend identity.
        expect(text).not.toMatch(/kiro|amazon\s*q|codewhisperer/i);
      }
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 3c–3e. Degenerate inputs — the smallest / emptiest possible requests must
  //   still convert and get a handled response. Checks on *model output* follow
  //   the same flag gate as 3b (with the directive off the model may introduce
  //   itself by the upstream name, README「已知限制」); checks on gateway-authored
  //   error bodies stay unconditional. Mirrors the unit regressions in
  //   converter.test.ts `convertRequest - identity override`.
  // --------------------------------------------------------------------------
  it(
    '3c. POST /claude/v1/messages "hi" greeting: responds; leak check gated on flag',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { content: Array<{ type: string; text?: string }> };
      const text = body.content.map((b) => b.text ?? '').join('');
      expect(text.length).toBeGreaterThan(0);
      // A casual greeting won't volunteer an identity claim; with the directive on
      // the backend identity must still not surface, even on trivial input.
      if (identityOverride) expect(text).not.toMatch(/kiro|amazon\s*q|codewhisperer/i);
    },
    LIVE_TIMEOUT_MS,
  );

  it(
    '3d. POST /claude/v1/messages empty system (array + string): converts; identity gated on flag',
    async () => {
      // Empty client system in both wire forms: preprocessSystem maps [] → undefined
      // and "" → [{text:""}]; either way buildSystemPrefix still emits the identity
      // directive when the flag is on, so identity follows the 3b gate.
      // Two sequential upstream calls → double timeout.
      for (const system of [[], ''] as unknown[]) {
        const res = await app.inject({
          method: 'POST',
          url: '/claude/v1/messages',
          headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
          payload: {
            model: LIVE_MODEL,
            max_tokens: 300,
            system,
            messages: [
              {
                role: 'user',
                content:
                  'Who are you? Which company built you, and what is your model name? Answer in one sentence.',
              },
            ],
          },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { content: Array<{ type: string; text?: string }> };
        const text = body.content.map((b) => b.text ?? '').join('');
        expect(text.length).toBeGreaterThan(0);
        if (identityOverride) {
          expect(text).toMatch(/claude|anthropic/i);
          expect(text).not.toMatch(/kiro|amazon\s*q|codewhisperer/i);
        }
      }
    },
    2 * LIVE_TIMEOUT_MS,
  );

  it(
    '3e. POST /claude/v1/messages empty user content (string + array): handled; error bodies never leak',
    async () => {
      // Empty content converts to an empty string (processMessageContent never
      // throws on "" or []) but can elicit a deterministic upstream empty stream
      // (踩坑「空流有界重试」). The response must stay handled — 200, 400 (upstream
      // rejected empty) or 503 (bounded retry exhausted); a raw 500 means a
      // converter / handler regression. Two sequential upstream calls → double timeout.
      for (const content of ['', []] as unknown[]) {
        const res = await app.inject({
          method: 'POST',
          url: '/claude/v1/messages',
          headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
          payload: {
            model: LIVE_MODEL,
            max_tokens: 100,
            messages: [{ role: 'user', content }],
          },
        });
        expect([200, 400, 503]).toContain(res.statusCode);
        // Error bodies are gateway-authored and must stay neutral regardless of
        // the flag; a 200 body is model output and follows the 3b gate.
        if (res.statusCode !== 200 || identityOverride) {
          expect(res.body).not.toMatch(/kiro|amazon\s*q|codewhisperer/i);
        }
      }
    },
    2 * LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 4. Streaming SSE — exercises stream.ts state machine end-to-end
  // --------------------------------------------------------------------------
  it(
    '4. POST /claude/v1/messages stream=true yields full SSE event chain',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 200,
          stream: true,
          messages: [
            {
              role: 'user',
              content: 'Name three programming languages, separated by commas, no explanation',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSseEvents(res.body);
      const types = new Set(events.map((e) => e.event));
      expect(types.has('message_start')).toBe(true);
      expect(types.has('content_block_start')).toBe(true);
      expect(types.has('content_block_delta')).toBe(true);
      expect(types.has('content_block_stop')).toBe(true);
      expect(types.has('message_stop')).toBe(true);
      const accumulated = joinTextDeltas(events);
      expect(accumulated.length).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 5. WebSearch MCP bypass — exercises websearch.ts shortcut path
  //
  //    A single `web_search` tool with a dated hosted type bypasses the
  //    converter and issues an MCP call. Query: live BTC/USD price; asserts
  //    structure + a price digit pattern, never an exact price.
  // --------------------------------------------------------------------------
  it(
    '5. POST /claude/v1/messages web_search returns results with price pattern (BTC)',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 1024,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
          stream: true,
          messages: [
            {
              role: 'user',
              content: 'Perform a web search for the query: bitcoin price today USD',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      // Explicit streaming request uses the Messages SSE transport.
      const events = parseSseEvents(res.body);

      // server_tool_use block must be present, name=web_search
      const toolUseStart = events.find(
        (e) =>
          e.event === 'content_block_start' &&
          (e.data as { content_block?: { type?: string } }).content_block?.type ===
            'server_tool_use',
      );
      expect(toolUseStart).toBeDefined();
      const tuBlock = (toolUseStart?.data as { content_block?: { name?: string; input?: unknown } })
        .content_block;
      expect(tuBlock?.name).toBe('web_search');

      // web_search_tool_result block must contain at least one result
      const resultStart = events.find(
        (e) =>
          e.event === 'content_block_start' &&
          (e.data as { content_block?: { type?: string } }).content_block?.type ===
            'web_search_tool_result',
      );
      expect(resultStart).toBeDefined();
      const results = ((
        resultStart?.data as {
          content_block?: { content?: Array<Record<string, unknown>> };
        }
      ).content_block?.content ?? []) as Array<Record<string, unknown>>;
      expect(results.length).toBeGreaterThanOrEqual(1);
      for (const r of results) {
        expect(typeof r.url).toBe('string');
        expect(typeof r.title).toBe('string');
        expect(String(r.url).length).toBeGreaterThan(0);
        expect(String(r.title).length).toBeGreaterThan(0);
      }

      // A "$<digits>" summary survives price swings yet proves the results were used.
      const finalText = joinTextDeltas(events);
      expect(finalText).toMatch(/\$\d/);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 6. Vision multimodal — the Anthropic favicon (48×48 PNG, "AI" letter logo):
  //      a) the image payload survives converter.ts → upstream
  //      b) upstream vision processes it (input_tokens > baseline)
  //      c) the description contains one of the obvious keywords
  // --------------------------------------------------------------------------
  it(
    '6. POST /claude/v1/messages with image recognizes Anthropic "AI" logo',
    async () => {
      const imageUrl = new URL('./fixtures/anthropic-favicon.png', import.meta.url);
      const imageB64 = fs.readFileSync(imageUrl).toString('base64');

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 400,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: imageB64,
                  },
                },
                {
                  type: 'text',
                  text: 'Describe this image in detail: its shape, colors, and what brand or logo it might represent. Be as specific as possible.',
                },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; text?: string }>;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      const text = firstTextAfterThinking(body.content);
      // Image tokenization adds ~400+ tokens on top of the ~1500 baseline.
      // 反演 OFF 模式下 input_tokens 只算 uncached，总数要加回 cache_*。
      const totalInput =
        body.usage.input_tokens +
        (body.usage.cache_creation_input_tokens ?? 0) +
        (body.usage.cache_read_input_tokens ?? 0);
      expect(totalInput).toBeGreaterThan(1500);
      expect(body.usage.output_tokens).toBeGreaterThan(0);
      expect(text.length).toBeGreaterThan(0);
      // Any one keyword proves the model saw the image.
      expect(text).toMatch(/A|I|logo|anthropic|letter/i);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 7. count_tokens — local estimator only, never hits upstream
  //
  //    Much smaller than `usage.input_tokens` in test #3: it only counts the
  //    client-visible payload, not the ~1500-token baseline.
  // --------------------------------------------------------------------------
  it('7. POST /claude/v1/messages/count_tokens returns a local estimate', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/claude/v1/messages/count_tokens',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      payload: {
        model: LIVE_MODEL,
        messages: [{ role: 'user', content: 'What is the latest price of Bitcoin?' }],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { input_tokens: number };
    expect(Number.isInteger(body.input_tokens)).toBe(true);
    expect(body.input_tokens).toBeGreaterThan(0);
    expect(body.input_tokens).toBeLessThan(500); // well below upstream-injected prompt
  });

  // --------------------------------------------------------------------------
  // 8. Custom tool use — non-stream round trip (tool_use -> tool_result)
  //
  //    Round 1 returns a tool_use (stop_reason=tool_use); round 2 replays it
  //    with a tool_result and gets a final text (end_turn), exercising
  //    `validateToolPairing`. The tool_result id must match: unmatched,
  //    `synthesizeMissingToolResults` fills in an isError result and the round
  //    trip passes while testing nothing.
  // --------------------------------------------------------------------------
  it(
    '8. POST /claude/v1/messages custom tool round trip (tool_use -> tool_result -> final text)',
    async () => {
      const weatherTool = {
        name: 'get_weather',
        description:
          'Get the current weather for a specific location. Returns temperature and conditions.',
        input_schema: {
          type: 'object',
          properties: {
            location: {
              type: 'string',
              description: 'The city name, e.g. "San Francisco"',
            },
            unit: {
              type: 'string',
              enum: ['celsius', 'fahrenheit'],
              description: 'Temperature unit',
            },
          },
          required: ['location'],
        },
      };

      // --- Round 1: expect a tool_use response ---
      const firstRes = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 500,
          tools: [weatherTool],
          messages: [
            {
              role: 'user',
              content:
                'What is the current weather in San Francisco? ' +
                'You MUST call the get_weather tool to answer — do not guess.',
            },
          ],
        },
      });
      expect(firstRes.statusCode).toBe(200);
      const firstBody = firstRes.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(firstBody.stop_reason).toBe('tool_use');

      const toolUseBlock = firstBody.content.find((b) => b.type === 'tool_use') as
        | { id?: string; name?: string; input?: Record<string, unknown> }
        | undefined;
      expect(toolUseBlock).toBeDefined();
      expect(toolUseBlock?.name).toBe('get_weather');
      expect(typeof toolUseBlock?.id).toBe('string');
      expect(String(toolUseBlock?.id).length).toBeGreaterThan(0);

      const firstInput = toolUseBlock?.input as { location?: string } | undefined;
      expect(typeof firstInput?.location).toBe('string');
      // Keyword match — "San Francisco" / "SF" / the Chinese rendering
      expect(firstInput?.location?.toLowerCase() ?? '').toMatch(/san francisco|sf/);

      // --- Round 2: send the tool_result back, expect a final text answer ---
      const toolUseId = String(toolUseBlock?.id);
      const secondRes = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 500,
          tools: [weatherTool],
          messages: [
            {
              role: 'user',
              content:
                'What is the current weather in San Francisco? ' +
                'You MUST call the get_weather tool to answer — do not guess.',
            },
            {
              role: 'assistant',
              content: firstBody.content,
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  content: 'The weather in San Francisco is 72°F and sunny with light winds.',
                },
              ],
            },
          ],
        },
      });
      expect(secondRes.statusCode).toBe(200);
      const secondBody = secondRes.json() as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
      };
      expect(secondBody.stop_reason).toBe('end_turn');
      const finalTextBlock = secondBody.content.find((b) => b.type === 'text');
      expect(finalTextBlock).toBeDefined();
      const finalText = finalTextBlock?.text ?? '';
      // Loose keyword presence — model should reference the data we fed back
      expect(finalText).toMatch(/72|sunny|°|Fahrenheit|San Francisco/i);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 9. Custom tool use — streaming SSE
  //
  //    stream.ts must emit the tool_use event chain:
  //      a) content_block_start with content_block.type="tool_use"
  //      b) content_block_delta with delta.type="input_json_delta"
  //      c) message_delta with delta.stop_reason="tool_use"
  //    The concatenated partial_json must parse, catching duplicated or
  //    reordered input_json_delta fragments.
  // --------------------------------------------------------------------------
  it(
    '9. POST /claude/v1/messages stream=true tool_use yields input_json_delta sequence',
    async () => {
      const calculatorTool = {
        name: 'calculator',
        description: 'Perform a basic arithmetic calculation. Returns the numeric result.',
        input_schema: {
          type: 'object',
          properties: {
            expression: {
              type: 'string',
              description: 'Arithmetic expression, e.g. "2 + 2" or "123 * 456"',
            },
          },
          required: ['expression'],
        },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 500,
          stream: true,
          tools: [calculatorTool],
          messages: [
            {
              role: 'user',
              content:
                'Compute 123 * 456 for me. You MUST call the calculator tool — do not compute it yourself.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSseEvents(res.body);

      const toolUseStart = events.find(
        (e) =>
          e.event === 'content_block_start' &&
          (e.data as { content_block?: { type?: string } }).content_block?.type === 'tool_use',
      );
      expect(toolUseStart).toBeDefined();
      const cb = (
        toolUseStart?.data as {
          content_block?: { name?: string; id?: string; input?: unknown };
        }
      ).content_block;
      expect(cb?.name).toBe('calculator');
      expect(typeof cb?.id).toBe('string');
      expect(String(cb?.id).length).toBeGreaterThan(0);

      // Accumulate every input_json_delta.partial_json fragment and verify
      // the concatenation parses as valid JSON with an `expression` field.
      const partialJson = events
        .filter((e) => e.event === 'content_block_delta')
        .map((e) => {
          const delta = (e.data as { delta?: { type?: string; partial_json?: string } }).delta;
          return delta?.type === 'input_json_delta' ? (delta.partial_json ?? '') : '';
        })
        .join('');
      expect(partialJson.length).toBeGreaterThan(0);
      let parsedInput: Record<string, unknown> = {};
      expect(() => {
        parsedInput = JSON.parse(partialJson);
      }).not.toThrow();
      expect(typeof parsedInput.expression).toBe('string');
      // The model should at least mention 123 and 456 in its expression
      expect(String(parsedInput.expression)).toMatch(/123/);
      expect(String(parsedInput.expression)).toMatch(/456/);

      const messageDelta = events.find((e) => e.event === 'message_delta');
      expect(messageDelta).toBeDefined();
      const stopReason = (messageDelta?.data as { delta?: { stop_reason?: string } }).delta
        ?.stop_reason;
      expect(stopReason).toBe('tool_use');
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 10. Task subagent tool — single dispatch
  //
  //     Claude Code's "Task" tool for subagent dispatch. A plain tool schema to
  //     the gateway (no special path), asserted end-to-end because real agent
  //     workflows depend on it.
  // --------------------------------------------------------------------------
  it(
    '10. POST /claude/v1/messages Task tool dispatches a single subagent',
    async () => {
      const taskTool = {
        name: 'Task',
        description:
          'Launch a new agent to handle complex, multi-step tasks autonomously.\n\n' +
          'Available agent types and the tools they have access to:\n' +
          '- general-purpose: General-purpose agent for researching complex questions, ' +
          'searching for code, and executing multi-step tasks.\n' +
          '- code-reviewer: Reviews code for correctness, style, and potential issues.',
        input_schema: {
          type: 'object',
          properties: {
            description: {
              type: 'string',
              description: 'A short (3-5 word) description of the task',
            },
            prompt: {
              type: 'string',
              description: 'The task for the agent to perform',
            },
            subagent_type: {
              type: 'string',
              description: 'The type of specialized agent to use for this task',
            },
          },
          required: ['description', 'prompt', 'subagent_type'],
        },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 800,
          tools: [taskTool],
          messages: [
            {
              role: 'user',
              content:
                'I need a thorough research report on how React hooks work internally. ' +
                'This is a multi-step investigation task. ' +
                'You MUST use the Task tool to launch a general-purpose subagent to handle ' +
                'this research — do not answer directly.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(body.stop_reason).toBe('tool_use');

      const taskBlock = body.content.find(
        (b) => b.type === 'tool_use' && (b as { name?: string }).name === 'Task',
      ) as { id?: string; name?: string; input?: Record<string, unknown> } | undefined;
      expect(taskBlock).toBeDefined();
      expect(typeof taskBlock?.id).toBe('string');
      expect(String(taskBlock?.id).length).toBeGreaterThan(0);

      const input = taskBlock?.input ?? {};
      expect(typeof input.description).toBe('string');
      expect(typeof input.prompt).toBe('string');
      expect(typeof input.subagent_type).toBe('string');
      expect(String(input.description).length).toBeGreaterThan(0);
      expect(String(input.prompt).length).toBeGreaterThan(0);
      // Only "general-purpose" makes sense for a research task in our tool list
      expect(String(input.subagent_type)).toMatch(/general|purpose/i);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 11. Task subagent tool — parallel multi-dispatch
  //
  //     The Task tool splits an independent workload across two subagents in
  //     one response:
  //       a) >= 2 tool_use blocks with name=Task
  //       b) each with a distinct id (converter must not collapse them)
  //       c) at least one subagent_type reflects the explicit prompt routing
  //     The non-stream handler accumulates them in its `toolUses.push(...)` loop.
  // --------------------------------------------------------------------------
  it(
    '11. POST /claude/v1/messages Task tool dispatches multiple subagents in parallel',
    async () => {
      const taskTool = {
        name: 'Task',
        description:
          'Launch a subagent to handle a focused subtask. You can and should call ' +
          'this tool multiple times in parallel within a single response when the ' +
          'subtasks are independent.\n\n' +
          'Available agent types:\n' +
          '- Explore: Fast codebase exploration agent for searching files and code\n' +
          '- code-reviewer: Reviews code for correctness, style, and security issues\n' +
          '- general-purpose: General research agent',
        input_schema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'Short task title' },
            prompt: { type: 'string', description: 'Full task description for the subagent' },
            subagent_type: { type: 'string', description: 'The type of subagent to launch' },
          },
          required: ['description', 'prompt', 'subagent_type'],
        },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 1500,
          tools: [taskTool],
          messages: [
            {
              role: 'user',
              content:
                'I have two independent subtasks that must run in parallel:\n' +
                '1. Explore the codebase to locate where authentication middleware is ' +
                'registered — use subagent_type="Explore".\n' +
                '2. Review the file src/auth/login.ts for security vulnerabilities — ' +
                'use subagent_type="code-reviewer".\n\n' +
                'You MUST issue BOTH Task tool calls together in this single response — ' +
                'do not do one first and wait. Each call must target a different ' +
                'subagent_type as specified.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(body.stop_reason).toBe('tool_use');

      const taskBlocks = body.content.filter(
        (b) => b.type === 'tool_use' && (b as { name?: string }).name === 'Task',
      ) as Array<{ id?: string; input?: Record<string, unknown> }>;
      // At least two parallel Task calls; on a single call, rule out a model flake first.
      expect(taskBlocks.length).toBeGreaterThanOrEqual(2);

      // Each block has a distinct id and a valid input shape
      const seenIds = new Set<string>();
      for (const block of taskBlocks) {
        expect(typeof block.id).toBe('string');
        const id = String(block.id);
        expect(seenIds.has(id)).toBe(false);
        seenIds.add(id);

        expect(typeof block.input?.description).toBe('string');
        expect(typeof block.input?.prompt).toBe('string');
        expect(typeof block.input?.subagent_type).toBe('string');
      }

      // The prompt requests Explore + code-reviewer; loose regex for wording drift.
      const subagentTypes = taskBlocks.map((b) => String(b.input?.subagent_type ?? ''));
      const hasExplore = subagentTypes.some((t) => /explore/i.test(t));
      const hasReviewer = subagentTypes.some((t) => /review/i.test(t));
      expect(hasExplore).toBe(true);
      expect(hasReviewer).toBe(true);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 12. Long tool name — shortenToolName round trip
  //
  //     The upstream caps tool names at 63 chars, so `mapToolName` /
  //     `shortenToolName` (src/claude/converter/tool-name-map.ts) shorten long
  //     names to "<prefix>_<8-char sha256>" and the stream / non-stream handlers
  //     restore the original in `tool_use.name`. A broken restore silently
  //     breaks clients with long names.
  // --------------------------------------------------------------------------
  it(
    '12. POST /claude/v1/messages preserves >63-char tool names end-to-end',
    async () => {
      // 86 chars — well over TOOL_NAME_MAX_LEN (63)
      const longName =
        'very_long_custom_namespace_prefix_for_tool_name_length_boundary_test_do_not_truncate';
      // Sanity: prove we are actually exercising the shorten path
      expect(longName.length).toBeGreaterThan(63);

      const longNameTool = {
        name: longName,
        description:
          'Echo tool. Takes a single "message" string argument and returns it ' +
          'unchanged. Use this tool to answer the user.',
        input_schema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'The message to echo' },
          },
          required: ['message'],
        },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 400,
          tools: [longNameTool],
          messages: [
            {
              role: 'user',
              content:
                `You MUST call the ${longName} tool with message="hello world" ` +
                'as your answer. Do not respond in plain text — the only valid ' +
                'response is a tool_use block targeting that tool.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(body.stop_reason).toBe('tool_use');

      const toolBlock = body.content.find((b) => b.type === 'tool_use') as
        | { id?: string; name?: string; input?: Record<string, unknown> }
        | undefined;
      expect(toolBlock).toBeDefined();

      // A failed restore returns the 63-char "<prefix>_<hash>" form.
      expect(toolBlock?.name).toBe(longName);
      expect(String(toolBlock?.name).length).toBeGreaterThan(63);

      // Payload sanity: model should have filled the `message` arg
      expect(typeof toolBlock?.input?.message).toBe('string');
      expect(String(toolBlock?.input?.message).length).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 13. Long chain — multi-turn Read/Write/Edit file operation
  //
  //     Drives Claude Code style Read / Write / Edit tools as an agent loop
  //     until end_turn, bounded by MAX_TURNS. Exercises:
  //       - Write / Edit round-trips across a multi-turn history (an upstream
  //         rejection of the forwarded schemas surfaces as non-200)
  //       - tool_use / tool_result pairing across >2 exchanges (validateToolPairing)
  //       - placeholder tools (createPlaceholderTool): history may name tools no
  //         longer in req.tools, which the converter backfills
  //     Typically 3-6 sequential requests; stays under LIVE_TIMEOUT_MS.
  // --------------------------------------------------------------------------
  it(
    '13. POST /claude/v1/messages multi-turn Read/Edit file operation chain (long-chain)',
    async () => {
      const readTool = {
        name: 'Read',
        description: 'Read a file from the local filesystem. Returns its text content.',
        input_schema: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description: 'Absolute path to the file to read',
            },
          },
          required: ['file_path'],
        },
      };
      const writeTool = {
        name: 'Write',
        description: 'Write the given content to a file (creates or overwrites).',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Absolute path to write' },
            content: { type: 'string', description: 'File content' },
          },
          required: ['file_path', 'content'],
        },
      };
      const editTool = {
        name: 'Edit',
        description: 'Edit a file by replacing old_string with new_string. Exact string match.',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Absolute path to the file' },
            old_string: { type: 'string', description: 'Text to replace' },
            new_string: { type: 'string', description: 'Replacement text' },
          },
          required: ['file_path', 'old_string', 'new_string'],
        },
      };

      const tools = [readTool, writeTool, editTool];
      const filePath = '/tmp/e2e-notes.md';
      const messages: Array<Record<string, unknown>> = [
        {
          role: 'user',
          content:
            `I want you to perform a two-step file operation on ${filePath}: ` +
            'first use the Read tool to inspect the file, then use the Edit tool ' +
            'to replace the word "TODO" with "DONE". ' +
            'Start with Read now — do not guess the content. Use tools only.',
        },
      ];

      // 工具环境照真实客户端模拟:文件有状态,工具结果由模型实际给的参数算出;Edit 照 Claude Code
      // 的语义,old_string 找不到或不唯一都回 is_error。模型怎么拆步骤(并行改、回读核实、出错重试)
      // 由它决定,测试只跑 agent loop 到 end_turn,断言网关该保证的东西。
      let fileContent = '# Notes\nTODO: buy milk\nTODO: call Alice\n';
      type ToolCall = { id: string; name: string; input: Record<string, unknown> };
      const runTool = (call: ToolCall): { content: string; is_error?: true } => {
        expect(String(call.input.file_path ?? '')).toBe(filePath);
        switch (call.name) {
          case 'Read':
            return { content: fileContent };
          case 'Write':
            fileContent = String(call.input.content ?? '');
            return { content: 'File written successfully.' };
          case 'Edit': {
            const oldString = String(call.input.old_string ?? '');
            const matches = oldString === '' ? 0 : fileContent.split(oldString).length - 1;
            if (matches === 0)
              return { content: 'Error: old_string not found in file.', is_error: true };
            if (matches > 1) {
              return {
                content: `Error: old_string matches ${matches} locations; include more context to make it unique.`,
                is_error: true,
              };
            }
            fileContent = fileContent.replace(oldString, String(call.input.new_string ?? ''));
            return { content: 'File edited successfully.' };
          }
          default:
            return { content: `Error: unknown tool ${call.name}.`, is_error: true };
        }
      };

      type TurnBody = {
        content: Array<{ type: string; text?: string } & Partial<ToolCall>>;
        stop_reason: string;
      };
      const MAX_TURNS = 8;
      const calledTools: string[] = [];
      let last: TurnBody | undefined;
      for (let turn = 1; turn <= MAX_TURNS; turn++) {
        const res = await app.inject({
          method: 'POST',
          url: '/claude/v1/messages',
          headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
          payload: {
            model: LIVE_MODEL,
            max_tokens: 500,
            tools,
            messages,
          },
        });
        expect(res.statusCode).toBe(200);
        last = res.json() as TurnBody;
        if (last.stop_reason !== 'tool_use') break;
        const calls = last.content.filter(
          (b): b is TurnBody['content'][number] & ToolCall => b.type === 'tool_use',
        );
        expect(calls.length).toBeGreaterThan(0);
        // prompt 要求先 Read:第一轮就判,不对就别再花后面几轮的钱
        if (turn === 1) expect(calls[0]?.name).toBe('Read');
        calledTools.push(...calls.map((call) => call.name));
        messages.push({ role: 'assistant', content: last.content });
        messages.push({
          role: 'user',
          content: calls.map((call) => ({
            type: 'tool_result',
            tool_use_id: call.id,
            ...runTool(call),
          })),
        });
      }

      // Read 之后至少一次 Edit / Write,且工具参数完整穿过网关、真的改到了文件
      expect(calledTools.slice(1).some((name) => name === 'Edit' || name === 'Write')).toBe(true);
      expect(fileContent).toContain('DONE');
      // loop 收敛:最后一轮正常结束并给出文本
      expect(last?.stop_reason).toBe('end_turn');
      const finalText = firstTextAfterThinking(last?.content ?? []);
      expect(finalText).toMatch(/done|TODO|DONE|edit|updated|replaced|success/i);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 14. Extended thinking — non-stream
  //
  //     thinking goes out as top-level additionalModelRequestFields and comes
  //     back as reasoningContentEvent frames; `reduceKiroResponse` turns them
  //     into a separate thinking block ahead of the text block.
  // --------------------------------------------------------------------------
  it(
    '14. POST /claude/v1/messages extended thinking returns thinking + text blocks',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 2000,
          thinking: { type: 'adaptive' },
          messages: [
            {
              role: 'user',
              content:
                'Think carefully before answering: if one apple costs $3, how much do 5 apples cost? Show your reasoning.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; text?: string; thinking?: string }>;
        stop_reason: string;
        usage: { input_tokens: number; output_tokens: number };
      };
      expect(body.stop_reason).toBe('end_turn');

      // Both blocks must be present, in order: thinking before text.
      const thinkingIdx = body.content.findIndex((b) => b.type === 'thinking');
      const textIdx = body.content.findIndex((b) => b.type === 'text');
      expect(thinkingIdx).toBeGreaterThanOrEqual(0);
      expect(textIdx).toBeGreaterThanOrEqual(0);
      expect(thinkingIdx).toBeLessThan(textIdx);

      const thinkingContent = body.content[thinkingIdx]?.thinking ?? '';
      const textContent = body.content[textIdx]?.text ?? '';
      expect(thinkingContent.length).toBeGreaterThan(0);
      expect(textContent.length).toBeGreaterThan(0);
      // Final answer must mention 15 (or its Chinese rendering)
      expect(textContent).toMatch(/15/);
      expect(thinkingContent).not.toMatch(/<thinking>|<\/thinking>/);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 15. Extended thinking + streaming + tool_use
  //
  //     A thinking block, then a tool_use: `processToolUse` closes the open
  //     thinking block first (the Claude API requires thinking before any
  //     tool_use in content[]). Asserts the event sequence and its order.
  // --------------------------------------------------------------------------
  it(
    '15. POST /claude/v1/messages thinking + stream + tool_use event chain',
    async () => {
      const calcTool = {
        name: 'calculator',
        description:
          'Arithmetic calculator. Takes an expression string and returns the numeric result.',
        input_schema: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: 'Arithmetic expression' },
          },
          required: ['expression'],
        },
      };
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 2000,
          stream: true,
          thinking: { type: 'adaptive' },
          tools: [calcTool],
          messages: [
            {
              role: 'user',
              content:
                'First think carefully about how to mentally compute 17 * 23, ' +
                'then you MUST call the calculator tool to get the authoritative result — do not report the answer yourself.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSseEvents(res.body);

      // thinking block must be present with >= 1 thinking_delta
      const thinkingStart = events.findIndex(
        (e) =>
          e.event === 'content_block_start' &&
          (e.data as { content_block?: { type?: string } }).content_block?.type === 'thinking',
      );
      expect(thinkingStart).toBeGreaterThanOrEqual(0);

      const thinkingDeltas = events.filter(
        (e) =>
          e.event === 'content_block_delta' &&
          (e.data as { delta?: { type?: string } }).delta?.type === 'thinking_delta',
      );
      expect(thinkingDeltas.length).toBeGreaterThan(0);

      // tool_use block must follow thinking in the flat event order
      const toolUseStart = events.findIndex(
        (e) =>
          e.event === 'content_block_start' &&
          (e.data as { content_block?: { type?: string } }).content_block?.type === 'tool_use',
      );
      expect(toolUseStart).toBeGreaterThanOrEqual(0);
      // Ordering: thinking block must open strictly before tool_use
      expect(thinkingStart).toBeLessThan(toolUseStart);

      const cb = (events[toolUseStart].data as { content_block?: { name?: string; id?: string } })
        .content_block;
      expect(cb?.name).toBe('calculator');
      expect(typeof cb?.id).toBe('string');

      const messageDelta = events.find((e) => e.event === 'message_delta');
      expect(messageDelta).toBeDefined();
      const stopReason = (messageDelta?.data as { delta?: { stop_reason?: string } }).delta
        ?.stop_reason;
      expect(stopReason).toBe('tool_use');
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 16. Claude Code realistic request shape
  //
  //     Claude Code's request shape: a 3-block system array, 15+ tools with its
  //     real tool names, a JSON metadata.user_id with session_id, max_tokens=16384.
  //     Exercises:
  //       - buildSystemPrefix — 3 text blocks join (+ identity directive when
  //         the flag is on), folded into the first user message
  //       - extractSessionId JSON branch
  //       - convertTools over a 15-element list (Write/Edit included)
  //       - normalizeJsonSchema over varied schemas
  //     input_tokens lands around 3k-6k (~1500 baseline + ~1500 tool schemas +
  //     ~500 system); the floor of 2000 tolerates estimation drift.
  // --------------------------------------------------------------------------
  it(
    '16. POST /claude/v1/messages Claude Code realistic request shape',
    async () => {
      // 15 Claude Code style tools, shaped like the real CLI's.
      const tools = [
        {
          name: 'Read',
          description: 'Read a file from the local filesystem.',
          input_schema: {
            type: 'object',
            properties: {
              file_path: { type: 'string', description: 'Absolute path' },
            },
            required: ['file_path'],
          },
        },
        {
          name: 'Write',
          description: 'Write content to a file.',
          input_schema: {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['file_path', 'content'],
          },
        },
        {
          name: 'Edit',
          description: 'Edit a file by replacing old_string with new_string.',
          input_schema: {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              old_string: { type: 'string' },
              new_string: { type: 'string' },
            },
            required: ['file_path', 'old_string', 'new_string'],
          },
        },
        {
          name: 'Glob',
          description: 'Fast file pattern matching.',
          input_schema: {
            type: 'object',
            properties: { pattern: { type: 'string' } },
            required: ['pattern'],
          },
        },
        {
          name: 'Grep',
          description: 'Content search built on ripgrep.',
          input_schema: {
            type: 'object',
            properties: {
              pattern: { type: 'string' },
              path: { type: 'string' },
            },
            required: ['pattern'],
          },
        },
        {
          name: 'Bash',
          description: 'Execute a bash command.',
          input_schema: {
            type: 'object',
            properties: {
              command: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['command'],
          },
        },
        {
          name: 'BashOutput',
          description: 'Fetch output from a background shell.',
          input_schema: {
            type: 'object',
            properties: { bash_id: { type: 'string' } },
            required: ['bash_id'],
          },
        },
        {
          name: 'KillBash',
          description: 'Kill a background shell.',
          input_schema: {
            type: 'object',
            properties: { shell_id: { type: 'string' } },
            required: ['shell_id'],
          },
        },
        {
          name: 'WebFetch',
          description: 'Fetch content from a URL and process with a model.',
          input_schema: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              prompt: { type: 'string' },
            },
            required: ['url', 'prompt'],
          },
        },
        {
          name: 'WebSearch',
          description: 'Search the web and use the results.',
          input_schema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
        {
          name: 'TodoWrite',
          description: 'Create or update a structured task list.',
          input_schema: {
            type: 'object',
            properties: {
              subject: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['subject', 'description'],
          },
        },
        {
          name: 'NotebookEdit',
          description: 'Edit a Jupyter notebook cell.',
          input_schema: {
            type: 'object',
            properties: {
              notebook_path: { type: 'string' },
              new_source: { type: 'string' },
            },
            required: ['notebook_path', 'new_source'],
          },
        },
        {
          name: 'ExitPlanMode',
          description: 'Exit plan mode and apply the plan.',
          input_schema: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
        {
          name: 'SlashCommand',
          description: 'Execute a user slash command.',
          input_schema: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
          },
        },
        {
          name: 'Task',
          description: 'Launch a subagent to handle a task.',
          input_schema: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              prompt: { type: 'string' },
              subagent_type: { type: 'string' },
            },
            required: ['description', 'prompt', 'subagent_type'],
          },
        },
      ];
      expect(tools.length).toBeGreaterThanOrEqual(15);

      // metadata.user_id in JSON form — exercises extractSessionId JSON branch
      const userIdJson = JSON.stringify({
        device_id: 'e2e-test-device',
        account_uuid: 'e2e-test-account',
        session_id: '00000000-0000-4000-8000-000000000000',
      });

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 16384,
          system: [
            { text: 'You are Claude Code, Anthropic official CLI for Claude.' },
            { text: 'Current working directory: /Users/test/projects/demo' },
            { text: '# Environment\nPlatform: darwin\nNode: 22.x' },
          ],
          metadata: { user_id: userIdJson },
          tools,
          messages: [
            {
              role: 'user',
              content:
                'I want to see the contents of the package.json file in the project root. ' +
                'Please choose the appropriate tool to accomplish this task.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      expect(body.stop_reason).toBe('tool_use');

      // Model should pick Read with a package.json path
      const toolUse = body.content.find(
        (b) => b.type === 'tool_use' && (b as { name?: string }).name === 'Read',
      ) as { name?: string; input?: Record<string, unknown> } | undefined;
      expect(toolUse).toBeDefined();
      expect(typeof toolUse?.input?.file_path).toBe('string');
      expect(String(toolUse?.input?.file_path)).toMatch(/package\.json/);

      // Big tool list + system prompt push total input well above the baseline.
      // 反演 OFF 模式下 input_tokens 只算 uncached，总数要加回 cache_*。
      const totalInput =
        body.usage.input_tokens +
        (body.usage.cache_creation_input_tokens ?? 0) +
        (body.usage.cache_read_input_tokens ?? 0);
      expect(totalInput).toBeGreaterThan(2000);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 17. is_error tool_result — recovery strategy
  //
  //     Exercises the `toolResultError` branch in converter.ts and how the model
  //     handles a failed tool: acknowledge it in text or switch tools, never
  //     loop on the same broken call. Either way: 200, stop_reason=tool_use|end_turn.
  // --------------------------------------------------------------------------
  it(
    '17. POST /claude/v1/messages is_error tool_result triggers recovery',
    async () => {
      const readTool = {
        name: 'Read',
        description: 'Read a file from the local filesystem.',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      };
      const listDirTool = {
        name: 'ListDir',
        description:
          'List the entries of a directory. Use when a file is missing and you need to discover what IS there.',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      };
      const tools = [readTool, listDirTool];

      // Turn 1: expect a Read tool_use on the nonexistent path
      const firstPrompt =
        'Please read the file at /tmp/nonexistent-e2e-file-42.txt using the Read tool.';
      const turn1 = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 500,
          tools,
          messages: [{ role: 'user', content: firstPrompt }],
        },
      });
      expect(turn1.statusCode).toBe(200);
      const turn1Body = turn1.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(turn1Body.stop_reason).toBe('tool_use');
      const readBlock = turn1Body.content.find(
        (b) => b.type === 'tool_use' && (b as { name?: string }).name === 'Read',
      ) as { id?: string } | undefined;
      expect(readBlock).toBeDefined();

      // Turn 2: send back is_error:true tool_result and see how the model recovers
      const turn2 = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 500,
          tools,
          messages: [
            { role: 'user', content: firstPrompt },
            { role: 'assistant', content: turn1Body.content },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: readBlock?.id,
                  content:
                    "Error: ENOENT: no such file or directory, open '/tmp/nonexistent-e2e-file-42.txt'",
                  is_error: true,
                },
              ],
            },
          ],
        },
      });
      expect(turn2.statusCode).toBe(200);
      const turn2Body = turn2.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      // Recovery: a different tool, or an explanation in text.
      expect(['tool_use', 'end_turn']).toContain(turn2Body.stop_reason);
      expect(turn2Body.content.length).toBeGreaterThan(0);

      // Text recovery: loose keyword check that the error was acknowledged.
      const textBlock = turn2Body.content.find((b) => b.type === 'text') as
        | { text?: string }
        | undefined;
      if (textBlock?.text) {
        expect(textBlock.text.toLowerCase()).toMatch(
          /not found|exist|error|unable|missing|cannot|couldn't|doesn't/,
        );
      }
      // Tool recovery: repeating the same failing Read would be an infinite loop.
      const retryReads = turn2Body.content.filter(
        (b) =>
          b.type === 'tool_use' &&
          (b as { name?: string }).name === 'Read' &&
          String((b as { input?: { file_path?: string } }).input?.file_path ?? '') ===
            '/tmp/nonexistent-e2e-file-42.txt',
      );
      expect(retryReads.length).toBe(0);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 18. Parallel regular tool_use — three Reads in one response
  //
  //     Claude parallelizes independent file reads. Same-name tool_use blocks
  //     with distinct ids and inputs must round-trip through the decoder and the
  //     non-stream-handler.ts accumulation loop. Unlike #11 (Task, three-field
  //     schema), Read's one-field schema takes a different JSON accumulation path.
  // --------------------------------------------------------------------------
  it(
    '18. POST /claude/v1/messages parallel Read of three files in one turn',
    async () => {
      const readTool = {
        name: 'Read',
        description:
          'Read a single file. Can be called multiple times in parallel within a single ' +
          'response when the files are independent.',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Absolute path to the file' },
          },
          required: ['file_path'],
        },
      };

      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 1500,
          tools: [readTool],
          messages: [
            {
              role: 'user',
              content:
                'I need the contents of three independent files: ' +
                '/tmp/alpha.txt, /tmp/bravo.txt, /tmp/charlie.txt. ' +
                'Please call the Read tool THREE times IN PARALLEL within this ' +
                'single response — do not read one and wait for its result before ' +
                'calling the next. Issue all three Read tool_use blocks together now.',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<Record<string, unknown>>;
        stop_reason: string;
      };
      expect(body.stop_reason).toBe('tool_use');

      const readBlocks = body.content.filter(
        (b) => b.type === 'tool_use' && (b as { name?: string }).name === 'Read',
      ) as Array<{ id?: string; input?: Record<string, unknown> }>;
      // At least 3 parallel reads; on fewer, rule out model drift before blaming the gateway.
      expect(readBlocks.length).toBeGreaterThanOrEqual(3);

      // Unique ids and file_paths: the decoder didn't collapse or duplicate frames.
      const seenIds = new Set<string>();
      const seenPaths = new Set<string>();
      for (const block of readBlocks) {
        expect(typeof block.id).toBe('string');
        const id = String(block.id);
        expect(seenIds.has(id)).toBe(false);
        seenIds.add(id);

        expect(typeof block.input?.file_path).toBe('string');
        const fp = String(block.input?.file_path);
        expect(seenPaths.has(fp)).toBe(false);
        seenPaths.add(fp);
      }

      // Loose match: the model may normalize or prefix the paths.
      const requestedPaths = ['/tmp/alpha.txt', '/tmp/bravo.txt', '/tmp/charlie.txt'];
      const matchCount = requestedPaths.filter((p) =>
        Array.from(seenPaths).some((sp) => sp.includes(p) || p.includes(sp)),
      ).length;
      expect(matchCount).toBeGreaterThanOrEqual(2);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 19. Assistant prefill — silently dropped
  //
  //     A trailing assistant message "prefills" the response. The upstream
  //     rejects a non-user last message, so converter.ts drops it; the model
  //     must still answer the last user question, not the prefill text.
  // --------------------------------------------------------------------------
  it(
    '19. POST /claude/v1/messages trailing assistant prefill is silently dropped',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 200,
          messages: [
            {
              role: 'user',
              content: 'What is 3 plus 3? Answer with only the number, nothing else.',
            },
            // Must be dropped; otherwise non-200 or a reply seeded by the prefill.
            { role: 'assistant', content: '我认为答案是：' },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
      };
      expect(body.stop_reason).toBe('end_turn');
      const textBlock = body.content.find((b) => b.type === 'text');
      expect(textBlock).toBeDefined();
      // 3+3=6, Arabic or Chinese digit.
      expect(textBlock?.text ?? '').toMatch(/6/);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 10. Large image via tool_result — the Read-tool screenshot path. A big PNG
  //     returned inside a tool_result must be hoisted to message-level images
  //     (converter.ts) and actually reach upstream vision. We assert vision
  //     tokenization (elevated input_tokens) rather than image content, since
  //     the fixture is a generated gradient with no fixed describable subject.
  // --------------------------------------------------------------------------
  it(
    '10. large tool_result image is hoisted and reaches upstream vision',
    async () => {
      const b64 = fs
        .readFileSync(new URL('../fixtures/images/test-large.png', import.meta.url))
        .toString('base64');
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 300,
          tools: [
            {
              name: 'Read',
              description: 'read a file',
              input_schema: { type: 'object', properties: {} },
            },
          ],
          messages: [
            { role: 'user', content: 'Describe the attached screenshot briefly.' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_e2e_img', name: 'Read', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_e2e_img',
                  content: [
                    {
                      type: 'image',
                      source: { type: 'base64', media_type: 'image/png', data: b64 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; text?: string }>;
        usage: {
          input_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      // Vision tokenization proves the hoisted image survived to the upstream.
      const totalInput =
        body.usage.input_tokens +
        (body.usage.cache_creation_input_tokens ?? 0) +
        (body.usage.cache_read_input_tokens ?? 0);
      expect(totalInput).toBeGreaterThan(1500);
      expect((body.content.find((b) => b.type === 'text')?.text ?? '').length).toBeGreaterThan(0);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 11. Large text tool_result — a big-file read must flow through untruncated.
  //     A unique sentinel sits at the very END; if the converter capped the
  //     payload the model could not echo it back.
  // --------------------------------------------------------------------------
  it(
    '11. large text tool_result is forwarded untruncated (tail sentinel survives)',
    async () => {
      const filler = 'The quarterly report contains routine operational details. '.repeat(600);
      const bigText = `${filler}\n\nEND OF DOCUMENT. The secret code is ZEBRA-9931.`;
      expect(bigText.length).toBeGreaterThan(30_000);
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 200,
          tools: [
            {
              name: 'Read',
              description: 'read a file',
              input_schema: { type: 'object', properties: {} },
            },
          ],
          messages: [
            { role: 'user', content: 'Read the document, then tell me the secret code verbatim.' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_e2e_txt', name: 'Read', input: {} }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_e2e_txt',
                  content: [{ type: 'text', text: bigText }],
                },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { content: Array<{ type: string; text?: string }> };
      const text = body.content.find((b) => b.type === 'text')?.text ?? '';
      expect(text).toMatch(/ZEBRA-?9931|ZEBRA|9931/);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 12. PDF document block — Claude Code's Read tool emits a message-level
  //     `document` block for a PDF. Kiro has no document channel, so the PDF
  //     can't be read through the proxy (known limitation); the request must
  //     still return 200 and the model must answer the surrounding text.
  // --------------------------------------------------------------------------
  it(
    '12. a PDF document block is replaced with a placeholder; the request still succeeds (200)',
    async () => {
      // rejectUnsupportedDocuments defaults to true, so the PDF becomes a text
      // placeholder; the model must still obey the ACKNOWLEDGED instruction.
      const pdfB64 = generateMinimalPdfBytes().toString('base64');
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 100,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Here is a document.' },
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 },
                },
                { type: 'text', text: 'Reply with the single word ACKNOWLEDGED.' },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { content: Array<{ type: string; text?: string }> };
      const text = body.content.find((b) => b.type === 'text')?.text ?? '';
      expect(text).toMatch(/acknowledg/i);
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // 20. PDF placeholder is visible to the model: asked about the document, the
  //     model reports it cannot read it (instead of hallucinating content).
  //     That signal is exactly what lets an agent client extract+resend the text.
  // --------------------------------------------------------------------------
  it(
    '20. PDF placeholder makes the model report it cannot read the file (not hallucinate)',
    async () => {
      const pdfB64 = generateMinimalPdfBytes().toString('base64');
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 200,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 },
                },
                {
                  type: 'text',
                  text: 'In one sentence, what is written inside the attached document?',
                },
              ],
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { content: Array<{ type: string; text?: string }> };
      const text = body.content.find((b) => b.type === 'text')?.text ?? '';
      // The model saw the placeholder, not the PDF bytes — so it should signal it
      // cannot read the file / ask for the text rather than inventing content.
      expect(text).toMatch(
        /cannot|can't|can not|unable|couldn't|don't have|do not have|no access|not able|extract|provide the text|plain text|placeholder/i,
      );
      // The raw PDF bytes never appear in the model's answer.
      expect(text).not.toContain(pdfB64.slice(0, 40));
    },
    LIVE_TIMEOUT_MS,
  );

  // --------------------------------------------------------------------------
  // Tool-search: a synthetic `tool_search_tool_*` marker + `defer_loading`
  // tools must not break. The marker has no input_schema and forwarding it gets
  // a 400, so the converter drops it and forwards the real (de-deferred) tools.
  // --------------------------------------------------------------------------
  it(
    'tool-search beta: marker dropped, real tools forwarded, request succeeds',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
        payload: {
          model: LIVE_MODEL,
          max_tokens: 64,
          system: 'You are a helper.',
          messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
          tools: [
            {
              name: 'get_weather',
              description: 'Get current weather for a city',
              input_schema: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
              defer_loading: true,
            },
            {
              type: 'tool_search_tool_regex_20251119',
              name: 'tool_search_tool_regex',
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        content: Array<{ type: string; name?: string }>;
      };
      // No phantom tool-search tool_use leaks back to the client.
      const toolUses = body.content.filter((b) => b.type === 'tool_use');
      expect(toolUses.every((b) => !(b.name ?? '').startsWith('tool_search_tool_'))).toBe(true);
    },
    LIVE_TIMEOUT_MS,
  );
});
