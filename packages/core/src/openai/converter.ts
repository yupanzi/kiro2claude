/**
 * OpenAI ChatCompletionRequest → Claude MessagesRequest。
 *
 * 产出 Claude 内部请求后交给 `convertRequest`(claude/converter.ts)复用全部下游处理
 * (历史构建、tool_use/tool_result 配对、effort 注入、会话身份、身份覆写等),这里不重复。
 *
 * 映射要点:
 *   - 开头的 system/developer 消息 → `system[]`(developer 是 GPT 对 system 的改名)。
 *   - user string/parts(image_url data: → image 块;远程 URL → 中性占位)。
 *   - assistant.tool_calls → tool_use 块(arguments 字符串 JSON.parse → input)。
 *   - tool 消息 → user 消息带 tool_result 块(tool_call_id → tool_use_id)。
 *   - tools[].function → {name,description,input_schema}。tool_choice='none' → 丢 tools。
 *   - reasoning_effort → thinking + output_config.effort(见 `reasoningConfigFromEffort`),
 *     再经 converter 落到顶层 additionalModelRequestFields;缺省按模型默认。
 */

import type {
  Message as ClaudeMessage,
  ContentBlock,
  MessagesRequest,
  Tool,
} from '../claude/types.js';
import { getLogger } from '../shared/logger.js';
import type {
  ChatCompletionContentPart,
  ChatCompletionRequest,
  ChatCompletionRequestMessage,
} from './types.js';

/**
 * 远程 http(s) image_url 无法转发:上游只吃 base64,网关不代抓外链。留中性占位让模型知道
 * 「这里有张读不了的图」,而非静默丢弃后幻觉。Chat 与 Responses 共用。
 */
export const REMOTE_IMAGE_PLACEHOLDER =
  '[An image URL was provided here, but this service only accepts inline base64 image data, ' +
  'not remote URLs, so the image was not delivered to the model.]';

/**
 * OpenAI `reasoning_effort` / `reasoning.effort` → Messages 的 `thinking` + `output_config`。
 * Chat Completions 与 Responses 共用:`none` → `disabled`;`minimal` → low;low…max 透传;
 * 缺省或未知 → 两者皆 undefined,由 converter 按模型默认(同 KAS)。
 */
export function reasoningConfigFromEffort(
  effort: string | undefined,
): Pick<MessagesRequest, 'thinking' | 'output_config'> {
  const e = effort?.toLowerCase();
  if (e === 'none') return { thinking: { type: 'disabled' }, output_config: undefined };
  const level =
    e === 'minimal'
      ? 'low'
      : e === 'low' || e === 'medium' || e === 'high' || e === 'xhigh' || e === 'max'
        ? e
        : undefined;
  if (!level) return { thinking: undefined, output_config: undefined };
  return { thinking: { type: 'adaptive' }, output_config: { effort: level } };
}

/**
 * OpenAI 工具字段 → Claude Tool。chat 嵌在 function 下、responses 扁平,各端抽出
 * name/description/parameters 后共用这段类型守卫。
 */
export function buildClaudeTool(name: string, description: unknown, parameters: unknown): Tool {
  return {
    name,
    description: typeof description === 'string' ? description : undefined,
    input_schema:
      parameters && typeof parameters === 'object'
        ? (parameters as Record<string, unknown>)
        : undefined,
  };
}

/**
 * 把连续的「仅含 tool_result 块」user 消息合并成一条(镜像 Anthropic wire 的并行工具结果)。
 * OpenAI Chat 的 `tool` 消息、Responses 的 `function_call_output` 都是每结果一条。convertRequest
 * 本来也合并连续 user 消息,这一步不是语义前提,只让 MessagesRequest 与真实 Anthropic 客户端同形
 * (一个 user 轮一条消息),Messages 侧的观测(`current_turn_message_count`)与 fixture 都按此形态写。
 */
export function coalesceToolResultMessages(messages: ClaudeMessage[]): ClaudeMessage[] {
  const isToolResultOnly = (m: ClaudeMessage): boolean =>
    m.role === 'user' &&
    Array.isArray(m.content) &&
    m.content.length > 0 &&
    m.content.every((b) => b.type === 'tool_result');

  const out: ClaudeMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && isToolResultOnly(last) && isToolResultOnly(m)) {
      (last.content as ContentBlock[]).push(...(m.content as ContentBlock[]));
    } else {
      out.push(m);
    }
  }
  return out;
}

/**
 * 解析 data: base64 URI → {media_type, data};非 data URI 返回 undefined。容忍 `;base64` 前的
 * 参数段(如 `data:image/png;charset=utf-8;base64,`),media_type 只取首个 `;` 前的基础类型。
 */
export function parseDataUri(url: string): { media_type: string; data: string } | undefined {
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,([\s\S]*)$/.exec(url);
  if (!m) return undefined;
  return { media_type: m[1], data: m[2] };
}

/** 从 OpenAI content(string | parts[])抽纯文本(忽略非 text part)。 */
function extractTextContent(content: ChatCompletionRequestMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string') {
        parts.push(p.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

/** user 消息 content → Claude content(string 原样;parts → ContentBlock[])。 */
function convertUserContent(
  content: ChatCompletionRequestMessage['content'],
): string | ContentBlock[] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const blocks: ContentBlock[] = [];
  for (const part of content as ChatCompletionContentPart[]) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && part.image_url?.url) {
      const parsed = parseDataUri(part.image_url.url);
      if (parsed) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: parsed.media_type, data: parsed.data },
        });
      } else {
        blocks.push({ type: 'text', text: REMOTE_IMAGE_PLACEHOLDER });
        getLogger().warn({ msg: 'openai: remote image_url unsupported, inserted placeholder' });
      }
    }
  }
  return blocks;
}

/** assistant 消息 → Claude assistant(text 块 + tool_calls → tool_use 块)。 */
function convertAssistantMessage(msg: ChatCompletionRequestMessage): ClaudeMessage {
  const blocks: ContentBlock[] = [];

  const text = extractTextContent(msg.content);
  if (text) blocks.push({ type: 'text', text });

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || tc.type !== 'function' || !tc.function) continue;
      let input: unknown = {};
      const args = tc.function.arguments;
      if (typeof args === 'string' && args.trim()) {
        try {
          input = JSON.parse(args);
        } catch (e) {
          getLogger().warn({
            msg: 'openai: assistant tool_call arguments JSON parse failed',
            tool_call_id: tc.id,
            error: String(e),
          });
          input = {};
        }
      }
      blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
    }
  }

  // 无任何块(content=null 且无 tool_calls)→ 空字符串,Claude converter 会兜底占位。
  return { role: 'assistant', content: blocks.length > 0 ? blocks : '' };
}

/** tool 消息 → Claude user 消息带 tool_result 块(配对由 convertRequest 处理)。 */
function convertToolMessage(msg: ChatCompletionRequestMessage): ClaudeMessage {
  const text = extractTextContent(msg.content);
  return {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: msg.tool_call_id, content: text }],
  };
}

/** OpenAI function tools → Claude tools(丢弃非 function 类型)。 */
function convertTools(tools: ChatCompletionRequest['tools']): Tool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const out: Tool[] = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object' || t.type !== 'function' || !t.function) {
      getLogger().warn({
        msg: 'openai: non-function tool ignored',
        tool_type: (t as { type?: unknown } | undefined)?.type,
      });
      continue;
    }
    if (typeof t.function.name !== 'string') continue;
    out.push(buildClaudeTool(t.function.name, t.function.description, t.function.parameters));
  }
  return out.length > 0 ? out : undefined;
}

export function convertOpenAiRequest(req: ChatCompletionRequest): MessagesRequest {
  const systemParts: string[] = [];
  const messages: ClaudeMessage[] = [];

  for (const msg of req.messages ?? []) {
    if (!msg || typeof msg !== 'object') continue;
    switch (msg.role) {
      case 'system':
      case 'developer': {
        const text = extractTextContent(msg.content);
        if (!text) break;
        // Leading ones are request-level system text. A later one is a mid-thread
        // instruction: keep it in place as a `role:"system"` message (folded into the
        // adjacent user turn by foldSystemMessages) so its ordering is not lost.
        if (messages.length === 0) systemParts.push(text);
        else messages.push({ role: 'system', content: text });
        break;
      }
      case 'user':
        messages.push({ role: 'user', content: convertUserContent(msg.content) });
        break;
      case 'assistant':
        messages.push(convertAssistantMessage(msg));
        break;
      case 'tool':
        messages.push(convertToolMessage(msg));
        break;
      default:
        getLogger().warn({ msg: 'openai: unknown message role ignored', role: msg.role });
    }
  }

  const system = systemParts.length > 0 ? systemParts.map((text) => ({ text })) : undefined;

  // tool_choice='none' → 丢 tools。其余取值上游无通道、无法强制,照常转发 tools。
  const tools = req.tool_choice === 'none' ? undefined : convertTools(req.tools);

  const { thinking, output_config } = reasoningConfigFromEffort(req.reasoning_effort);

  // 上游 wire 不含 max_tokens,只用于 token 计数/占位。
  const max_tokens = req.max_completion_tokens ?? req.max_tokens ?? 32000;

  return {
    model: req.model,
    max_tokens,
    messages: coalesceToolResultMessages(messages),
    stream: req.stream,
    system,
    tools,
    tool_choice: req.tool_choice,
    thinking,
    output_config,
    metadata: req.user ? { user_id: req.user } : undefined,
  };
}
