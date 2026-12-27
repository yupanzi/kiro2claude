import { describe, expect, it } from 'vitest';
import {
  createAssistantMessage,
  createUserInputMessage,
  createUserMessage,
  type Message,
} from '../../../../src/kiro/model/requests/conversation.js';
import type { KiroRequest } from '../../../../src/kiro/model/requests/kiro.js';
import { emptyConversationState, wireJson } from '../../../helpers/wire.js';

describe('KiroRequest', () => {
  it('test_kiro_request_deserialize', () => {
    const json = `{
      "conversationState": {
        "conversationId": "conv-456",
        "currentMessage": {
          "userInputMessage": {
            "content": "Test message",
            "modelId": "claude-opus-5.5",
            "userInputMessageContext": {}
          }
        }
      }
    }`;

    const request = JSON.parse(json) as KiroRequest;
    expect(request.conversationState.conversationId).toBe('conv-456');
    expect(request.conversationState.currentMessage.userInputMessage.content).toBe('Test message');
  });

  // `Message` is an untagged union on the wire (`{"userInputMessage": ...}` or
  // `{"assistantResponseMessage": ...}`); `toWireKiroRequest` must strip the TS-only `kind` tag.
  it('test_kiro_request_serialize_strips_message_discriminator', () => {
    const state = emptyConversationState('conv-123');
    state.currentMessage = {
      userInputMessage: createUserInputMessage('Latest turn', 'claude-opus-5.5'),
    };
    const history: Message[] = [
      {
        kind: 'user',
        userInputMessage: createUserMessage('Hello', 'claude-opus-5.5'),
      },
      {
        kind: 'assistant',
        assistantResponseMessage: createAssistantMessage('Hi! How can I help you?'),
      },
    ];
    state.history = history;

    const req: KiroRequest = { conversationState: state };
    const json = wireJson(req);
    const parsed = JSON.parse(json) as {
      conversationState: {
        history: Array<Record<string, unknown>>;
      };
    };

    expect(json).toContain('userInputMessage');
    expect(json).toContain('assistantResponseMessage');
    expect(json).not.toContain('"kind":"user"');
    expect(json).not.toContain('"kind":"assistant"');

    expect(parsed.conversationState.history).toHaveLength(2);
    expect(parsed.conversationState.history[0]).not.toHaveProperty('kind');
    expect(parsed.conversationState.history[0]).toHaveProperty('userInputMessage');
    expect(parsed.conversationState.history[1]).not.toHaveProperty('kind');
    expect(parsed.conversationState.history[1]).toHaveProperty('assistantResponseMessage');
  });

  // Upstream rejects an empty `"history": []` next to a populated `currentMessage`.
  // `history` is non-optional in TS, so `toWireKiroRequest` strips empty arrays.
  it('test_kiro_request_serialize_omits_empty_history', () => {
    const state = emptyConversationState('conv-empty');
    state.currentMessage = {
      userInputMessage: createUserInputMessage('Single turn', 'claude-opus-5.5'),
    };
    // history starts as [] from createConversationState.

    const req: KiroRequest = { conversationState: state };
    const json = wireJson(req);
    const parsed = JSON.parse(json) as {
      conversationState: Record<string, unknown>;
    };

    expect(json).not.toContain('"history"');
    expect(parsed.conversationState).not.toHaveProperty('history');
  });

  // Negative control: an over-eager replacer must not drop non-empty history.
  it('test_kiro_request_serialize_preserves_non_empty_history', () => {
    const state = emptyConversationState('conv-nonempty');
    state.currentMessage = {
      userInputMessage: createUserInputMessage('Turn N', 'claude-opus-5.5'),
    };
    state.history = [
      {
        kind: 'user',
        userInputMessage: createUserMessage('Turn N-1', 'claude-opus-5.5'),
      },
    ];

    const req: KiroRequest = { conversationState: state };
    const json = wireJson(req);
    const parsed = JSON.parse(json) as {
      conversationState: { history?: Array<Record<string, unknown>> };
    };

    expect(parsed.conversationState.history).toBeDefined();
    expect(parsed.conversationState.history).toHaveLength(1);
  });

  it('只在 wire 结构节点上剥 kind / 空集合,工具参数与工具结果原样保留', () => {
    const state = emptyConversationState('conv-opaque');
    const current = createUserInputMessage('next', 'claude-opus-5.5');
    current.userInputMessageContext.toolResults = [
      {
        toolUseId: 't1',
        status: 'success',
        content: [{ json: { kind: 'user', images: [], toolResults: [] } }],
      },
    ];
    state.currentMessage = { userInputMessage: current };
    state.history = [
      { kind: 'user', userInputMessage: createUserMessage('go', 'claude-opus-5.5') },
      {
        kind: 'assistant',
        assistantResponseMessage: {
          ...createAssistantMessage(''),
          toolUses: [
            {
              toolUseId: 't1',
              name: 'Post',
              input: { kind: 'assistant', images: [], history: [], userInputMessageContext: {} },
            },
          ],
        },
      },
    ];

    const parsed = JSON.parse(wireJson({ conversationState: state }));

    // 结构节点照常剥
    expect(parsed.conversationState.history[0]).not.toHaveProperty('kind');
    expect(parsed.conversationState.history[0].userInputMessage).not.toHaveProperty('images');
    // 不透明载荷一字不改
    expect(parsed.conversationState.history[1].assistantResponseMessage.toolUses[0].input).toEqual({
      kind: 'assistant',
      images: [],
      history: [],
      userInputMessageContext: {},
    });
    expect(
      parsed.conversationState.currentMessage.userInputMessage.userInputMessageContext
        .toolResults[0].content[0].json,
    ).toEqual({ kind: 'user', images: [], toolResults: [] });
  });
});
