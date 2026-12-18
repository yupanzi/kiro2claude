/**
 * Classification pin for the upstream `THINKING_SIGNATURE_INVALID` reason: its own kind so the
 * executor can strip-retry and the mapper can answer 400 without leaking the upstream body.
 */

import { describe, expect, it } from 'vitest';
import { stripReasoningContent, type WireKiroRequest } from '../../src/kiro/model/requests/kiro.js';
import { classifyErrorBody, ProviderError } from '../../src/kiro/provider-error.js';

const CORRUPTED =
  '{"message":"messages.1.content.0: Invalid `signature` in `thinking` block","reason":"THINKING_SIGNATURE_INVALID"}';
const MISSING =
  '{"message":"messages.1.content.0.thinking.signature: Field required","reason":"THINKING_SIGNATURE_INVALID"}';

describe('classifyErrorBody: THINKING_SIGNATURE_INVALID', () => {
  it('both live shapes (corrupted / missing signature) classify as thinking_signature_invalid', () => {
    expect(classifyErrorBody(400, CORRUPTED)).toEqual({
      kind: 'thinking_signature_invalid',
      status: 400,
    });
    expect(classifyErrorBody(400, MISSING)).toEqual({
      kind: 'thinking_signature_invalid',
      status: 400,
    });
  });

  it('generic 400 bodies stay unclassified', () => {
    expect(
      classifyErrorBody(
        400,
        '{"message":"Improperly formed request.","reason":"REQUEST_BODY_INVALID"}',
      ),
    ).toBeUndefined();
  });

  it('default message names the kind without dropping the upstream body (logs only)', () => {
    const err = new ProviderError({ kind: 'thinking_signature_invalid', status: 400 }, CORRUPTED);
    expect(err.message).toContain('thinking signature invalid');
    expect(err.body).toBe(CORRUPTED);
  });
});

describe('stripReasoningContent', () => {
  const wire = (value: unknown) => value as WireKiroRequest;

  it('removes every history reasoningContent into a new request, leaving the input untouched', () => {
    const body = wire({
      conversationState: {
        history: [
          { userInputMessage: { content: 'q' } },
          {
            assistantResponseMessage: {
              content: 'a',
              reasoningContent: { reasoningText: { text: 'r', signature: 's' } },
            },
          },
          { userInputMessage: { content: 'q2' } },
          {
            assistantResponseMessage: { content: 'b', reasoningContent: { redactedContent: 'x' } },
          },
        ],
        currentMessage: { userInputMessage: { content: 'next' } },
      },
    });
    const before = JSON.stringify(body);
    const stripped = stripReasoningContent(body);
    expect(stripped).toBeDefined();
    expect(JSON.stringify(stripped)).not.toContain('reasoningContent');
    expect(stripped?.conversationState.history?.[1]).toEqual({
      assistantResponseMessage: { content: 'a' },
    });
    expect(stripped?.conversationState.history?.[3]).toEqual({
      assistantResponseMessage: { content: 'b' },
    });
    expect(stripped?.conversationState.currentMessage.userInputMessage.content).toBe('next');
    // 空流重试会拿同一个请求重发,原请求不能被改掉
    expect(JSON.stringify(body)).toBe(before);
  });

  it('returns undefined when there is nothing to strip', () => {
    expect(
      stripReasoningContent(
        wire({ conversationState: { history: [{ assistantResponseMessage: { content: 'a' } }] } }),
      ),
    ).toBeUndefined();
    expect(stripReasoningContent(wire({ conversationState: {} }))).toBeUndefined();
  });
});
