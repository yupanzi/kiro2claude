/**
 * CreateResponse SSE → Kiro 事件帧。断言都打在 `eventFromFrame` 之后的事件上:下游 handler 看到的
 * 就是这些,和走 GAR 时没有区别。
 */

import { describe, expect, it } from 'vitest';
import { CreateResponseSseDecoder } from '../../../src/kiro/create-response/sse-decoder.js';
import { eventFromFrame } from '../../../src/kiro/model/events/base.js';
import { createUpstreamDecoder } from '../../../src/kiro/parser/upstream-decoder.js';
import { encodeUpstreamSse } from '../../helpers/event-stream.js';

type Payload = Record<string, unknown> & { type: string };

const sse = (...events: Payload[]) => Buffer.concat(encodeUpstreamSse(...events)).toString();

const USAGE = {
  'kiro:context_usage_percentage': 1.5,
  'kiro:credits': { value: 0.25, unit: 'credit', unit_plural: 'credits' },
};
const completed: Payload = {
  type: 'response.completed',
  response: { status: 'completed', usage: USAGE },
};
const tool = (over: Record<string, unknown> = {}) => ({
  id: 'fc_1',
  type: 'function_call',
  call_id: 'call_1',
  name: 'read',
  arguments: '',
  status: 'in_progress',
  ...over,
});
const added = (item: unknown, output_index = 0): Payload => ({
  type: 'response.output_item.added',
  output_index,
  item,
});
const done = (item: unknown, output_index = 0): Payload => ({
  type: 'response.output_item.done',
  output_index,
  item,
});
const args = (delta: string, output_index = 0): Payload => ({
  type: 'response.function_call_arguments.delta',
  output_index,
  delta,
});

function decode(text: string, chunkSize = Number.POSITIVE_INFINITY) {
  const decoder = new CreateResponseSseDecoder();
  const bytes = Buffer.from(text);
  const events: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    decoder.feed(bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
    for (const r of decoder.drainAll()) {
      if ('frame' in r) events.push(eventFromFrame(r.frame) as never);
      else errors.push(r.error.message);
    }
  }
  return { events, errors, decoder };
}
const kinds = (events: Array<Record<string, unknown>>) => events.map((e) => e.kind);

describe('CreateResponseSseDecoder', () => {
  it('a normal answer ends with metadata → context usage → metering, as GAR does', () => {
    const { events, errors, decoder } = decode(
      sse(
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: '你好' },
        { type: 'response.output_text.delta', delta: '!' },
        { type: 'response.output_text.done', text: '你好!' },
        completed,
      ),
    );
    expect(errors).toEqual([]);
    expect(events).toMatchObject([
      { kind: 'AssistantResponse', content: '你好' },
      { kind: 'AssistantResponse', content: '!' },
      { kind: 'Metadata' },
      { kind: 'ContextUsage', contextUsagePercentage: 1.5 },
      { kind: 'Metering', usage: 0.25 },
    ]);
    expect(() => decoder.assertComplete()).not.toThrow();
  });

  it('byte-by-byte delivery yields the same events (multi-byte characters, CRLF)', () => {
    const text = sse({ type: 'response.output_text.delta', delta: '汉字🙂' }, completed);
    expect(decode(text, 1).events).toEqual(decode(text).events);
    expect(decode(text.replaceAll('\n', '\r\n'), 3).events).toEqual(decode(text).events);
  });

  it('parallel tool calls: deltas are attributed by output_index, stop comes with the item', () => {
    const { events } = decode(
      sse(
        added(tool()),
        added(tool({ id: 'fc_2', call_id: 'call_2' }), 1),
        args('{"a":', 0),
        args('{"b":2}', 1),
        args('1}', 0),
        { type: 'response.function_call_arguments.done', output_index: 0 },
        done(tool({ arguments: '{"a":1}', status: 'completed' })),
        done(tool({ call_id: 'call_2', arguments: '{"b":2}', status: 'completed' }), 1),
        completed,
      ),
    );
    const byId = (id: string) => events.filter((e) => e.toolUseId === id);
    for (const [id, json] of [
      ['call_1', '{"a":1}'],
      ['call_2', '{"b":2}'],
    ] as const) {
      expect(
        byId(id)
          .map((e) => e.input)
          .join(''),
      ).toBe(json);
      expect(byId(id).filter((e) => e.isComplete)).toHaveLength(1);
      expect(byId(id).at(-1)?.isComplete).toBe(true);
    }
  });

  it('a tool call announced only by output_item.done still carries its arguments', () => {
    const { events } = decode(
      sse(done(tool({ arguments: '{"a":1}', status: 'completed' })), completed),
    );
    expect(
      events
        .filter((e) => e.kind === 'ToolUse')
        .map((e) => e.input)
        .join(''),
    ).toBe('{"a":1}');
  });

  it('a truncated tool call never completes: max_output_tokens', () => {
    const { events, errors } = decode(
      sse(
        added(tool()),
        args('{"a":'),
        { type: 'response.function_call_arguments.done', output_index: 0 },
        done(tool({ arguments: '{"a":', status: 'incomplete' })),
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: USAGE,
          },
        },
      ),
    );
    expect(errors).toEqual([]);
    expect(events.some((e) => e.isComplete === true)).toBe(false);
    expect(kinds(events).slice(-3)).toEqual(['ContextUsage', 'Metering', 'Exception']);
    expect(events.at(-1)).toMatchObject({ exceptionType: 'ContentLengthExceededException' });
    expect(kinds(events)).not.toContain('Metadata');
  });

  it('a stream cut at an event boundary has no metadata event (the gateway calls it unfinished)', () => {
    const { events, decoder } = decode(
      sse({ type: 'response.output_text.delta', delta: 'half' }, added(tool())),
    );
    expect(kinds(events)).toEqual(['AssistantResponse', 'ToolUse']);
    expect(events.some((e) => e.isComplete === true)).toBe(false);
    expect(() => decoder.assertComplete()).not.toThrow();
  });

  it('a stream cut inside an event is a damaged response', () => {
    const { decoder } = decode('data: {"type":"response.output_te');
    expect(() => decoder.assertComplete()).toThrow();
  });

  it('a malformed event is reported in place and poisons completion', () => {
    for (const bad of ['data: {oops}\n\n', 'data: {"no":"type"}\n\n', sse(args('{}'))]) {
      const { events, errors, decoder } = decode(bad + sse(completed));
      expect(errors, bad).toHaveLength(1);
      expect(kinds(events), bad).toContain('Metering');
      expect(() => decoder.assertComplete(), bad).toThrow();
    }
  });

  it('final arguments that disagree with the deltas are a protocol error, not a guess', () => {
    const { events, errors } = decode(
      sse(
        added(tool()),
        args('{"a":1}'),
        done(tool({ arguments: '{"a":2}', status: 'completed' })),
      ),
    );
    expect(errors).toHaveLength(1);
    expect(events.some((e) => e.isComplete === true)).toBe(false);
  });

  describe('reasoning', () => {
    const encrypted = (signature: string, text = '') =>
      JSON.stringify({ reasoningText: { text, signature } });
    const reasoningDone = (encrypted_content: string) =>
      done({ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content });

    it('plain thinking: text frames, then a signature frame', () => {
      const { events } = decode(
        sse(
          { type: 'response.reasoning_text.delta', delta: 'let me ' },
          { type: 'response.reasoning_text.delta', delta: 'see' },
          reasoningDone(encrypted('SIG', 'let me see')),
        ),
      );
      expect(events).toMatchObject([
        { kind: 'ReasoningContent', text: 'let me ' },
        { kind: 'ReasoningContent', text: 'see' },
        { kind: 'ReasoningContent', text: '', signature: 'SIG' },
      ]);
    });

    it('opaque thinking: the "..." placeholder and its signature are one frame, as on GAR', () => {
      const { events } = decode(
        sse({ type: 'response.reasoning_text.delta', delta: '...' }, reasoningDone(encrypted('S'))),
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'ReasoningContent', text: '...', signature: 'S' });
    });

    it('a "..." that turns out to be ordinary text is not swallowed', () => {
      const { events } = decode(
        sse(
          { type: 'response.reasoning_text.delta', delta: '...' },
          { type: 'response.reasoning_text.delta', delta: ' right' },
          { type: 'response.output_text.delta', delta: 'ok' },
        ),
      );
      expect(events).toMatchObject([
        { kind: 'ReasoningContent', text: '...' },
        { kind: 'ReasoningContent', text: ' right' },
        { kind: 'AssistantResponse', content: 'ok' },
      ]);
    });
  });

  it('in-stream failures become exception events', () => {
    const failed = decode(
      sse({
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'server_is_overloaded', message: 'x' } },
      }),
    ).events;
    expect(failed).toMatchObject([
      { kind: 'Exception', exceptionType: 'ServiceUnavailableException' },
    ]);
    const error = decode(sse({ type: 'error', error: { type: 'too_many_requests' } })).events;
    expect(error).toMatchObject([{ kind: 'Exception', exceptionType: 'ThrottlingException' }]);
  });

  it('keep-alives and progress events are silent; unknown events surface as Unknown', () => {
    const { events, errors } = decode(
      `: comment\n\n${sse({ type: 'kiro:keep_alive' }, { type: 'response.in_progress' }, { type: 'response.brand_new' })}data: [DONE]\n\n`,
    );
    expect(errors).toEqual([]);
    expect(kinds(events)).toEqual(['Unknown']);
  });
});

describe('createUpstreamDecoder', () => {
  const pick = (contentType?: string) =>
    createUpstreamDecoder({ headers: contentType && { 'content-type': contentType } });

  it('picks by content-type; no headers at all means AWS event stream', () => {
    expect(pick('text/event-stream; charset=utf-8')).toBeInstanceOf(CreateResponseSseDecoder);
    for (const ct of ['application/vnd.amazon.eventstream', undefined]) {
      expect(pick(ct)).not.toBeInstanceOf(CreateResponseSseDecoder);
    }
  });
});
