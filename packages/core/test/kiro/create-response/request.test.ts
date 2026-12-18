/** GAR body → CreateResponse body。期望值逐字段对照 kiro-cli 3.11.1 的真实请求。 */

import { describe, expect, it } from 'vitest';
import { convertRequest, toKiroRequest } from '../../../src/claude/converter.js';
import type { MessagesRequest } from '../../../src/claude/types.js';
import { toCreateResponseRequest } from '../../../src/kiro/create-response/request.js';
import type { KiroRequest } from '../../../src/kiro/model/requests/kiro.js';
import { wireJson } from '../../helpers/wire.js';

const OPTS = { profileArn: 'arn:x', modeIdentifier: 'default-v2' };
const PNG = 'iVBORw0KGgo=';

/** 走真实 converter,再像 provider 一样从序列化后的 body 转。 */
function encode(req: Partial<MessagesRequest>) {
  const converted = convertRequest({
    model: 'claude-opus-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'hi' }],
    ...req,
  } as MessagesRequest);
  const body = JSON.parse(wireJson(toKiroRequest(converted))) as KiroRequest;
  return toCreateResponseRequest(body, OPTS);
}

describe('toCreateResponseRequest', () => {
  it('key order follows KAS', () => {
    const out = encode({
      tools: [{ name: 't', description: 'd', input_schema: { type: 'object', properties: {} } }],
    } as Partial<MessagesRequest>);
    expect(Object.keys(out)).toEqual([
      'model',
      'input',
      'tools',
      'stream',
      'origin',
      'profileArn',
      'metadata',
      'reasoning',
    ]);
    expect(out.tools).toEqual([
      {
        type: 'function',
        name: 't',
        description: 'd',
        parameters: expect.objectContaining({ type: 'object' }),
      },
    ]);
    // agentTaskType / chatTriggerType 在这条 API 上不发
    expect(JSON.stringify(out)).not.toMatch(/agentTaskType|chatTriggerType|conversationState/);
  });

  it('a tool round trip: reasoning → text → function_call, then outputs before the user text', () => {
    const { input } = encode({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'SIG' },
            { type: 'text', text: 'calling' },
            { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
            { type: 'tool_use', id: 'tu_2', name: 'read', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'A' },
            { type: 'tool_result', tool_use_id: 'tu_2', content: 'nope', is_error: true },
            { type: 'text', text: 'and now?' },
          ],
        },
      ],
      tools: [{ name: 'read', description: 'r', input_schema: { type: 'object', properties: {} } }],
    } as Partial<MessagesRequest>);
    expect(input).toEqual([
      { role: 'user', content: 'go' },
      {
        type: 'reasoning',
        summary: [],
        encrypted_content: JSON.stringify({ reasoningText: { text: 'hmm', signature: 'SIG' } }),
      },
      { role: 'assistant', content: 'calling' },
      { type: 'function_call', call_id: 'tu_1', name: 'read', arguments: '{"path":"a"}' },
      { type: 'function_call', call_id: 'tu_2', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'tu_1', output: 'A' },
      { type: 'function_call_output', call_id: 'tu_2', output: expect.stringContaining('nope') },
      { role: 'user', content: 'and now?' },
    ]);
  });

  it('images become data URLs after the text', () => {
    const { input } = encode({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
          ],
        },
      ],
    } as Partial<MessagesRequest>);
    expect(input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: expect.stringContaining('what is this') },
          { type: 'input_image', image_url: `data:image/png;base64,${PNG}` },
        ],
      },
    ]);
  });

  it('system text stays folded in the first user message; no instructions field', () => {
    const out = encode({ system: [{ text: 'SYS' }] });
    expect(out).not.toHaveProperty('instructions');
    expect(out.input).toEqual([{ role: 'user', content: expect.stringContaining('SYS') }]);
  });

  describe('reasoning', () => {
    const cases: Array<[string, Partial<MessagesRequest>, unknown]> = [
      ['always-on model: effort only', { model: 'claude-opus-5-5' }, { effort: 'medium' }],
      [
        'switchable model: type + effort',
        { model: 'claude-haiku-5-5' },
        { type: 'adaptive', effort: 'medium' },
      ],
      [
        'display becomes summary',
        {
          model: 'claude-haiku-5-5',
          thinking: { type: 'adaptive', display: 'summarized' },
        } as never,
        { type: 'adaptive', effort: 'medium', summary: 'summarized' },
      ],
      [
        'disabled',
        { model: 'claude-haiku-5-5', thinking: { type: 'disabled' } } as never,
        { type: 'disabled', effort: 'medium' },
      ],
      ['GPT', { model: 'gpt-5.6-sol' }, { effort: 'high' }],
      ['ergo without an effort sends nothing', { model: 'amazon-ergo' }, undefined],
    ];
    for (const [name, req, expected] of cases) {
      it(name, () => {
        expect(encode(req).reasoning).toEqual(expected);
      });
    }
  });
});
