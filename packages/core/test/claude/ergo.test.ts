/**
 * amazon-ergo 的行为守卫。与其它模型不同的三点(2026-12-17 直打):
 *   - 推理 = 开头一段**不带签名的明文摘要** + 末尾一帧占位签名(同 GPT):摘要照常作为 thinking 展示,
 *     签名帧只经信封回传,`...` 占位文本绝不出现在任何输出里;
 *   - 仅文本:图片块换成占位文本,否则历史里留着一张图就每轮 400;
 *   - `reasoning.effort` 没有 none,见 reasoning-native.test.ts。
 */

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  convertRequest,
  getContextWindowSize,
  mapModel,
  responseThinkingEnabled,
  UNSUPPORTED_IMAGE_PLACEHOLDER,
} from '../../src/claude/converter.js';
import { decodeReasoningEnvelope } from '../../src/claude/reasoning-envelope.js';
import type { MessagesRequest } from '../../src/claude/types.js';
import {
  buildAssistantResponseFrame,
  buildMetadataFrame,
  buildMeteringFrame,
  buildReasoningContentFrame,
  buildToolUseFrame,
  encodeUpstreamSse,
  parseSseEvents,
} from '../helpers/event-stream.js';
import { buildGatewayApp, postJson } from '../helpers/gateway-app.js';

const ERGO = 'amazon-ergo';
const SIG = 'ergo-signature';
const METERING = { unit: 'credit', unitPlural: 'credits', usage: 0.1 };

/** 真实顺序:摘要 → 正文 → 工具 → 末尾的占位签名帧。 */
const garFrames = [
  buildReasoningContentFrame('Checking '),
  buildReasoningContentFrame('the files.'),
  buildAssistantResponseFrame('Listing now.'),
  buildToolUseFrame('run', 'call_1', '{"cmd":"ls"}', true),
  buildReasoningContentFrame('...', SIG),
  buildMeteringFrame(METERING),
  buildMetadataFrame(),
];

/** 同一条响应在 CreateResponse 上的形态。 */
const sseBody = encodeUpstreamSse(
  { type: 'response.created' },
  { type: 'response.reasoning_text.delta', delta: 'Checking ' },
  { type: 'response.reasoning_text.delta', delta: 'the files.' },
  { type: 'response.output_text.delta', delta: 'Listing now.' },
  {
    type: 'response.output_item.added',
    output_index: 2,
    item: { type: 'function_call', call_id: 'call_1', name: 'run', arguments: '' },
  },
  { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"cmd":"ls"}' },
  {
    type: 'response.output_item.done',
    output_index: 2,
    item: {
      type: 'function_call',
      call_id: 'call_1',
      name: 'run',
      arguments: '{"cmd":"ls"}',
      status: 'completed',
    },
  },
  { type: 'response.reasoning_text.delta', delta: '...' },
  {
    type: 'response.output_item.done',
    output_index: 3,
    item: {
      type: 'reasoning',
      encrypted_content: JSON.stringify({ reasoningText: { text: '...', signature: SIG } }),
    },
  },
  {
    type: 'response.completed',
    response: {
      status: 'completed',
      usage: {
        'kiro:context_usage_percentage': 1,
        'kiro:credits': { value: 0.1, unit: 'credit', unit_plural: 'credits' },
      },
    },
  },
);

const UPSTREAMS: Array<[string, Buffer[], Record<string, string>]> = [
  ['GenerateAssistantResponse', garFrames, {}],
  ['CreateResponse', sseBody, { 'content-type': 'text/event-stream' }],
];

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const buildApp = (upstream: Buffer[], headers: Record<string, string>) =>
  buildGatewayApp(upstream, { headers, extractThinking: true });

const post = (url: string, payload: Record<string, unknown>) =>
  postJson(app as FastifyInstance, url, payload);

describe('mapping', () => {
  it('amazon-ergo resolves to itself, 1M window, thinking channel always on', () => {
    expect(mapModel('amazon-ergo')).toBe(ERGO);
    expect(mapModel('Amazon-Ergo')).toBe(ERGO);
    expect(getContextWindowSize(ERGO)).toBe(1_000_000);
    expect(responseThinkingEnabled(undefined, ERGO)).toBe(true);
    expect(responseThinkingEnabled({ type: 'disabled' }, ERGO)).toBe(true);
  });
});

for (const [api, frames, headers] of UPSTREAMS) {
  describe(`response over ${api}`, () => {
    const EXPECTED = [
      ['thinking', 'Checking the files.'],
      ['text', 'Listing now.'],
      ['tool_use', '{"cmd":"ls"}'],
      ['redacted_thinking', ''],
    ];
    const envelopeOk = (data: string | undefined) =>
      expect(decodeReasoningEnvelope(data as string, ERGO)).toEqual({
        ok: true,
        reasoning: { reasoningText: { text: '...', signature: SIG } },
      });

    it('Messages stream: summary as thinking, signature only inside redacted_thinking', async () => {
      app = await buildApp(frames, headers);
      const res = await post('/claude/v1/messages', {
        model: ERGO,
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'list files' }],
      });
      const blocks: string[][] = [];
      let redacted: string | undefined;
      for (const e of parseSseEvents(res.payload)) {
        if (e.event === 'content_block_start') {
          const block = e.data.content_block as { type: string; data?: string };
          blocks.push([block.type, '']);
          redacted = block.data ?? redacted;
        }
        if (e.event === 'content_block_delta') {
          const d = e.data.delta as Record<string, string>;
          blocks[e.data.index as number][1] += d.thinking ?? d.text ?? d.partial_json ?? '';
        }
      }
      expect(blocks).toEqual(EXPECTED);
      envelopeOk(redacted);
    });

    it('Messages non-stream: the same blocks', async () => {
      app = await buildApp(frames, headers);
      const res = await post('/claude/v1/messages', {
        model: ERGO,
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'list files' }],
      });
      const content = res.json().content as Array<Record<string, unknown>>;
      expect(
        content.map((b) => [
          b.type,
          b.thinking ?? b.text ?? (b.input ? JSON.stringify(b.input) : ''),
        ]),
      ).toEqual(EXPECTED);
      envelopeOk(content.at(-1)?.data as string);
    });

    it('Responses: summary item first, the encrypted item last', async () => {
      app = await buildApp(frames, headers);
      for (const stream of [true, false]) {
        const res = await post('/openai/v1/responses', {
          model: ERGO,
          stream,
          include: ['reasoning.encrypted_content'],
          input: 'list files',
        });
        // Responses 的流只有 data 行(事件名在 type 里)
        const final = stream
          ? res.payload
              .split('\n')
              .filter((l) => l.startsWith('data: {'))
              .map((l) => JSON.parse(l.slice(6)))
              .find((e) => e.type === 'response.completed').response
          : res.json();
        const output = final.output as Array<Record<string, unknown>>;
        expect(output.map((o) => o.type)).toEqual([
          'reasoning',
          'message',
          'function_call',
          'reasoning',
        ]);
        expect(output[0].summary).toEqual([{ type: 'summary_text', text: 'Checking the files.' }]);
        envelopeOk(output[3].encrypted_content as string);
        expect(output[3].summary).toEqual([]);
      }
    });

    it('Chat Completions: the summary is reasoning_content; placeholder and signature stay out', async () => {
      app = await buildApp(frames, headers);
      for (const stream of [true, false]) {
        const res = await post('/openai/v1/chat/completions', {
          model: ERGO,
          stream,
          messages: [{ role: 'user', content: 'list files' }],
        });
        expect(res.payload).toContain('Checking ');
        expect(res.payload).not.toContain(SIG);
        expect(res.payload).not.toContain('"..."');
      }
    });
  });
}

describe('request side', () => {
  const PNG = { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' };

  it('the signed frame goes back upstream; the unsigned summary does not', async () => {
    app = await buildApp(garFrames, {});
    const first = (
      await post('/claude/v1/messages', {
        model: ERGO,
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'list files' }],
      })
    ).json();
    const { history } = convertRequest({
      model: ERGO,
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'list files' },
        { role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'a' }] },
      ],
    } as MessagesRequest).conversationState;
    const assistant = history.find((h) => h.kind === 'assistant');
    expect(assistant).toMatchObject({
      assistantResponseMessage: {
        content: 'Listing now.',
        reasoningContent: { reasoningText: { text: '...', signature: SIG } },
      },
    });
    expect(JSON.stringify(history)).not.toContain('Checking');
  });

  it('images anywhere in the conversation become a text note', () => {
    const request = (model: string) =>
      convertRequest({
        model,
        max_tokens: 1024,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: PNG },
              { type: 'text', text: 'look' },
            ],
          },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_1', name: 'shot', input: {} }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: [
                  { type: 'text', text: 'shot.png' },
                  { type: 'image', source: PNG },
                ],
              },
            ],
          },
        ],
        tools: [{ name: 'shot', input_schema: { type: 'object', properties: {} } }],
      } as unknown as MessagesRequest).conversationState;

    const state = request(ERGO);
    const wire = JSON.stringify(state);
    expect(wire).not.toContain(PNG.data);
    expect(wire.split(UNSUPPORTED_IMAGE_PLACEHOLDER)).toHaveLength(3);
    // 多图编号 / 图例只服务真的送到的图片
    expect(wire).not.toMatch(/\[image \d+ attached/);

    expect(JSON.stringify(request('claude-opus-5'))).toContain(PNG.data);
  });
});
