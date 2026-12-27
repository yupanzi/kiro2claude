import { validate as isUuid, version as uuidVersion } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  attachToolUses,
  type ConversationState,
  createAssistantMessage,
  createUserInputMessage,
  createUserMessage,
  deriveConversationId,
  type Message,
} from '../../../../src/kiro/model/requests/conversation.js';
import type { KiroRequest } from '../../../../src/kiro/model/requests/kiro.js';
import { emptyConversationState, wireJson } from '../../../helpers/wire.js';

describe('ConversationState', () => {
  it('returns a bare structural shell with no origin/envState', () => {
    // 工厂层只铺结构占位——origin 由 converter 从 client-profile 注入(单一写入点);
    // envState 是 V2 字段,KAS 不发。
    const msg = createUserInputMessage('Hello', 'claude-opus-5.5');

    expect(msg.content).toBe('Hello');
    expect(msg.modelId).toBe('claude-opus-5.5');
    expect(msg.origin).toBeUndefined();
    expect('envState' in msg.userInputMessageContext).toBe(false);
  });

  // History is an untagged union on the wire; `Message` is tagged by `kind`, which
  // `toWireKiroRequest` strips. Go through the real serializer, or the test can pass
  // while production still leaks the tag.
  it('test_history_serialize', () => {
    const history: Message[] = [
      { kind: 'user', userInputMessage: createUserMessage('Hello', 'claude-opus-5.5') },
      {
        kind: 'assistant',
        assistantResponseMessage: createAssistantMessage('Hi! How can I help you?'),
      },
    ];

    const state = emptyConversationState('conv-123');
    state.history = history;
    const req: KiroRequest = { conversationState: state };
    const json = wireJson(req);

    expect(json).toContain('userInputMessage');
    expect(json).toContain('assistantResponseMessage');
    expect(json).not.toContain('"kind"');
  });

  // An empty `history: []` must be omitted: upstream rejects it alongside a `currentMessage`.
  it('test_conversation_state_serialize', () => {
    const state: ConversationState = emptyConversationState('conv-123');
    state.agentTaskType = 'vibe';
    state.currentMessage = {
      userInputMessage: {
        ...createUserInputMessage('Hello', 'claude-opus-5.5'),
      },
    };

    const req: KiroRequest = { conversationState: state };
    const json = wireJson(req);

    expect(json).toContain('"conversationId":"conv-123"');
    expect(json).toContain('"agentTaskType":"vibe"');
    expect(json).toContain('"content":"Hello"');
    expect(json).not.toContain('"history"');
  });
});

/** `attachToolUses` 是 assistant 消息 toolUses 的唯一设置点。 */
describe('attachToolUses', () => {
  const TOOL_USE = { toolUseId: 'tooluse_1', name: 'Read', input: { file_path: '/a' } };

  it('只挂 toolUses:KAS 不给 assistant 消息发 V2 的 messageId', () => {
    const msg = createAssistantMessage('ok');
    attachToolUses(msg, [TOOL_USE]);

    expect(msg.toolUses).toEqual([TOOL_USE]);
    expect(JSON.stringify(msg)).not.toContain('messageId');
  });

  it('反向守卫：无 toolUses 时不设空 toolUses 数组', () => {
    const msg = createAssistantMessage('纯文本回复');
    attachToolUses(msg, []);

    expect(msg.toolUses).toBeUndefined();
    expect(JSON.stringify(msg)).not.toContain('toolUses');
  });
});

describe('deriveConversationId', () => {
  it('派生 KAS 形态的会话 id:同键恒定、异键不同,且不暴露原键', () => {
    const a = deriveConversationId('thread-a');
    expect(a).toMatch(/^sess_/);
    const uuid = a.slice('sess_'.length);
    expect(isUuid(uuid) && uuidVersion(uuid) === 4).toBe(true);
    expect(deriveConversationId('thread-a')).toBe(a);
    expect(deriveConversationId('thread-b')).not.toBe(a);
    expect(a).not.toContain('thread-a');
  });
});
