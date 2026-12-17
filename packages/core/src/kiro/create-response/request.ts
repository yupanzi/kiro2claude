/**
 * Kiro `ConversationState` 请求 → CreateResponse(`POST /v1/responses`)请求体。
 *
 * converter 始终产出 GAR 形态的 body(`serializeKiroRequest`),走哪条 API 由 provider 在发送时按
 * 功能开关决定,所以这里从序列化后的 GAR body 转过来。逐字段对照 KAS 0.66.168 的同名转换:
 *   - user:先各条工具结果 `function_call_output`(文本块用换行连接,不带 status),再 user 消息;
 *     有图片时 content 是 `[input_text, input_image…]`,否则是字符串,空文本不发;
 *   - assistant:`reasoning`(推理原样装进 `encrypted_content`)→ 文本 → `function_call`;
 *   - 会话身份进 `metadata`(`kiro:*`);`agentTaskType` / `chatTriggerType` 在这条 API 上不发;
 *   - `additionalModelRequestFields` → `reasoning:{type, effort, summary}`。
 *
 * 不是 OpenAI 的 Responses API:`instructions` 上游拒收(同 GAR 的 `systemPrompt`),system 仍走
 * converter 折进首条 user 的那条路。
 */

import type { AssistantMessage } from '../model/requests/conversation.js';
import type {
  AdditionalModelRequestFields,
  WireKiroRequest,
  WireMessage,
  WireUserMessage,
} from '../model/requests/kiro.js';

type InputContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string };

export type CreateResponseInputItem =
  | { role: 'user'; content: string | InputContentPart[] }
  | { role: 'assistant'; content: string }
  | { type: 'reasoning'; summary: []; encrypted_content: string }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string };

export interface CreateResponseRequest {
  model: string;
  input: CreateResponseInputItem[];
  tools?: { type: 'function'; name: string; description: string; parameters: unknown }[];
  stream: true;
  origin?: string;
  profileArn?: string;
  metadata: Record<string, string>;
  reasoning?: { type?: string; effort?: string; summary?: string };
}

export interface CreateResponseOptions {
  profileArn: string | undefined;
  /** `kiro:mode_identifier`:会话的模式。subagent 的 `agentMode` 不同,但这里仍是主会话的模式。 */
  modeIdentifier: string;
}

export function toCreateResponseRequest(
  req: WireKiroRequest,
  opts: CreateResponseOptions,
): CreateResponseRequest {
  const state = req.conversationState;
  const current = state.currentMessage.userInputMessage;
  const history = state.history ?? [];
  const tools = current.userInputMessageContext?.tools ?? [];
  const reasoning = toReasoningField(req.additionalModelRequestFields);

  const metadata: Record<string, string> = {};
  if (req.agentMode) metadata['kiro:agent_mode'] = req.agentMode;
  metadata['kiro:mode_identifier'] = opts.modeIdentifier;
  metadata['kiro:conversation_id'] = state.conversationId;
  if (state.rootConversationId) {
    metadata['kiro:root_conversation_id'] = state.rootConversationId;
  }
  if (state.agentContinuationId) {
    metadata['kiro:agent_continuation_id'] = state.agentContinuationId;
  }

  return {
    model: current.modelId,
    input: [...history.flatMap(toInputItems), ...toInputItems({ userInputMessage: current })],
    ...(tools.length > 0
      ? {
          tools: tools.map(({ toolSpecification: t }) => ({
            type: 'function' as const,
            name: t.name,
            description: t.description,
            parameters: t.inputSchema.json,
          })),
        }
      : {}),
    stream: true,
    origin: current.origin,
    ...(opts.profileArn ? { profileArn: opts.profileArn } : {}),
    metadata,
    ...(reasoning ? { reasoning } : {}),
  };
}

function toInputItems(entry: WireMessage): CreateResponseInputItem[] {
  return 'userInputMessage' in entry
    ? userItems(entry.userInputMessage)
    : assistantItems(entry.assistantResponseMessage);
}

function userItems(msg: WireUserMessage): CreateResponseInputItem[] {
  const items: CreateResponseInputItem[] = (msg.userInputMessageContext?.toolResults ?? []).map(
    (r) => ({
      type: 'function_call_output',
      call_id: r.toolUseId,
      output: r.content.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n'),
    }),
  );
  const text = msg.content;
  const images = msg.images ?? [];
  if (images.length > 0) {
    items.push({
      role: 'user',
      content: [
        ...(text ? [{ type: 'input_text' as const, text }] : []),
        ...images.map((i) => ({
          type: 'input_image' as const,
          image_url: `data:image/${i.format.toLowerCase()};base64,${i.source.bytes}`,
        })),
      ],
    });
  } else if (text) {
    items.push({ role: 'user', content: text });
  }
  return items;
}

function assistantItems(msg: AssistantMessage): CreateResponseInputItem[] {
  const items: CreateResponseInputItem[] = [];
  if (msg.reasoningContent) {
    items.push({
      type: 'reasoning',
      summary: [],
      // Kiro 推理形态的 JSON 文本;SSE 侧的拆法见 `decodeUpstreamReasoning`
      encrypted_content: JSON.stringify(msg.reasoningContent),
    });
  }
  if (msg.content) items.push({ role: 'assistant', content: msg.content });
  for (const t of msg.toolUses ?? []) {
    items.push({
      type: 'function_call',
      call_id: t.toolUseId,
      name: t.name,
      arguments: typeof t.input === 'string' ? t.input : JSON.stringify(t.input ?? {}),
    });
  }
  return items;
}

function toReasoningField(
  fields: AdditionalModelRequestFields | undefined,
): CreateResponseRequest['reasoning'] | undefined {
  if (!fields) return undefined;
  const reasoning = {
    type: fields.thinking?.type,
    effort: fields.output_config?.effort ?? fields.reasoning?.effort,
    summary: fields.thinking?.display,
  };
  const entries = Object.entries(reasoning).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
