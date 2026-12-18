import { setImmediate } from 'node:timers/promises';
import type { AxiosResponse } from 'axios';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { mapModel } from '../../src/claude/converter.js';
import type { KiroRequest } from '../../src/kiro/model/requests/kiro.js';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import {
  buildAssistantResponseFrame,
  buildMeteringFrame,
  buildReasoningContentFrame,
  buildRedactedReasoningFrame,
  completedFrames,
  encodeEventStreamFrame,
  parseSseEvents,
} from '../helpers/event-stream.js';
import { routeDeps } from '../helpers/route-deps.js';
import { wireJson } from '../helpers/wire.js';

const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const models = ['claude-haiku-5-5', 'gpt-5.6-sol'] as const;
const protocols = ['claude', 'chat', 'responses'] as const;

describe.each(protocols)('%s native effort and reasoning failure boundaries', (protocol) => {
  it.each(
    models.flatMap((model) => levels.map((effort) => ({ model, effort }))),
  )('$model / $effort preserves actual native wire settings and surfaces an error', async ({
    model,
    effort,
  }) => {
    const callApiStream = vi.fn(async (request: KiroRequest) => {
      const requestBody = wireJson(request);
      // Assert the converter's actual outgoing fields, not the request label.
      const wire = JSON.parse(requestBody);
      const userInput = wire.conversationState.currentMessage.userInputMessage;
      expect(userInput.modelId).toBe(mapModel(model));
      // effort 唯一生效的位置是请求顶层 additionalModelRequestFields(证据见 PITFALLS
      // 「原生 reasoning / effort / system 的 wire 真相」),三个协议入口都必须落到这里。
      expect(userInput.reasoning).toBeUndefined();
      expect(wire.additionalModelRequestFields).toEqual(
        model === 'claude-haiku-5-5'
          ? { thinking: { type: 'adaptive' }, output_config: { effort } }
          : { reasoning: { effort } },
      );
      expect(requestBody).not.toContain('<thinking_mode>');
      const data = (async function* () {
        // Claude reasoning commits visible thinking; GPT reasoning remains
        // encrypted and pre-commit. Both must fail, never retry paid work.
        yield model === 'claude-haiku-5-5'
          ? buildReasoningContentFrame('native reasoning', 'native-signature')
          : buildRedactedReasoningFrame();
        yield encodeEventStreamFrame(
          { ':event-type': 'toolUseEvent' },
          Buffer.from(
            JSON.stringify({ name: 'Read', toolUseId: 'invalid', input: '{}', stop: 'false' }),
          ),
        );
        await setImmediate();
        yield buildMeteringFrame({ unit: 'credit', unitPlural: 'credits', usage: 0.03 });
      })();
      return { data, status: 200, headers: {} } as AxiosResponse;
    });
    const hookBus = new HookBus();
    const credits: number[] = [];
    hookBus.registerUsageFinish('test', (event) => {
      credits.push(event.getMeta<number>('kiro.creditsUsed') ?? 0);
    });
    const app = Fastify({ logger: false });
    const deps = routeDeps({
      apiKey: 'test-key',
      kiroProvider: { callApiStream } as unknown as KiroProvider,
      identityOverride: false,
      emptyStreamRetries: 2,
      hookBus,
    });
    await app.register((instance) => registerClaudeRoutes(instance, deps), {
      prefix: '/claude/v1',
    });
    await app.register((instance) => registerOpenAiRoutes(instance, deps), {
      prefix: '/openai/v1',
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url:
          protocol === 'claude'
            ? '/claude/v1/messages'
            : protocol === 'chat'
              ? '/openai/v1/chat/completions'
              : '/openai/v1/responses',
        headers: { 'x-api-key': 'test-key' },
        payload: {
          model,
          max_tokens: 4096,
          stream: true,
          ...(protocol === 'responses'
            ? { input: 'read the file', reasoning: { effort } }
            : {
                messages: [{ role: 'user', content: 'read the file' }],
                ...(protocol === 'claude'
                  ? { thinking: { type: 'adaptive' }, output_config: { effort } }
                  : { reasoning_effort: effort }),
              }),
        },
      });
      expect(res.statusCode).toBe(model === 'claude-haiku-5-5' ? 200 : 502);
      expect(res.body).toContain('api_error');
      expect(res.body).not.toContain('message_stop');
      expect(res.body).not.toContain('response.completed');
      expect(res.body).not.toContain('"finish_reason":"stop"');
      expect(res.body).not.toContain('"call_id":"invalid"');
      expect(res.body).not.toContain('"id":"invalid"');
      expect(callApiStream).toHaveBeenCalledTimes(1);
      expect(credits).toEqual([0.03]);
    } finally {
      await app.close();
    }
  });
});

describe('claude native model with thinking omitted', () => {
  // 未提 thinking 时上游按 KAS 默认走 adaptive;响应侧必须同样开 thinking 通道,
  // 否则会先开一个空 text block,thinking 被挤到其后(content[0] 不再是正文)。
  it.each([
    true,
    false,
  ])('stream=%s: upstream gets adaptive, thinking block comes first', async (stream) => {
    const callApiStream = vi.fn(async (request: KiroRequest) => {
      const requestBody = wireJson(request);
      expect(JSON.parse(requestBody).additionalModelRequestFields).toEqual({
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
      });
      const data = (async function* () {
        for (const frame of completedFrames(
          buildReasoningContentFrame('native reasoning', 'native-signature'),
          buildAssistantResponseFrame('answer'),
        ))
          yield frame;
      })();
      return { data, status: 200, headers: {} } as AxiosResponse;
    });
    const app = Fastify({ logger: false });
    await app.register(
      (instance) =>
        registerClaudeRoutes(
          instance,
          routeDeps({
            apiKey: 'test-key',
            kiroProvider: {
              callApiStream,
              callApi: async (request: KiroRequest) => {
                const res = await callApiStream(request);
                const chunks: Buffer[] = [];
                for await (const c of res.data as AsyncIterable<Buffer>) chunks.push(c);
                return { ...res, data: Buffer.concat(chunks) };
              },
            } as unknown as KiroProvider,
            identityOverride: false,
            emptyStreamRetries: 2,
            hookBus: new HookBus(),
          }),
        ),
      { prefix: '/claude/v1' },
    );
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/claude/v1/messages',
        headers: { 'x-api-key': 'test-key' },
        payload: {
          model: 'claude-haiku-5-5',
          max_tokens: 4096,
          stream,
          messages: [{ role: 'user', content: 'hi' }],
        },
      });
      expect(res.statusCode).toBe(200);
      const types = stream
        ? parseSseEvents(res.body)
            .filter((e) => e.event === 'content_block_start')
            .map((e) => (e.data as { content_block: { type: string } }).content_block.type)
        : (res.json() as { content: { type: string }[] }).content.map((b) => b.type);
      expect(types).toEqual(['thinking', 'text']);
    } finally {
      await app.close();
    }
  });
});
