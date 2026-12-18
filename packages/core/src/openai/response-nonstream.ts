/**
 * 非流式响应映射:Claude 归约结果(ReducedAttempt)→ OpenAI chat.completion。
 *
 * usage 直接用 handler 传入的原始 token(promptTokens = 上游 contextUsage 还原
 * 的输入总量,completionTokens = 估算输出),**不**经 buildClaudeUsagePayload
 * (避免 derived 插件的 input_tokens override 污染 prompt_tokens)。plugin 产物只取扩展
 * 与缓存命中,取法见 resolvePluginUsageExtensions / resolveCacheReadTokens
 * (踩坑「OpenAI prompt_tokens」)。
 */

import { v4 as uuidv4 } from 'uuid';
import type { ReducedAttempt } from '../claude/non-stream-reduce.js';
import { mergeUsageExtensions, type PluginUsageExtensions } from '../claude/stream.js';
import { mapFinishReason } from './response-stream.js';
import type {
  ChatCompletion,
  ChatCompletionResponseMessage,
  ChatCompletionResponseToolCall,
  OpenAiUsage,
} from './types.js';

export function buildOpenAiUsage(
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number,
  extensions?: PluginUsageExtensions,
): OpenAiUsage {
  const usage: OpenAiUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens },
  };
  mergeUsageExtensions(usage, extensions);
  return usage;
}

export function buildChatCompletion(args: {
  reduced: ReducedAttempt;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** 必传:漏传即缓存命中恒 0,交给编译器兜 */
  cachedTokens: number;
  extensions?: ReadonlyMap<string, unknown>;
}): ChatCompletion {
  const { reduced, model, promptTokens, completionTokens, cachedTokens, extensions } = args;

  // Claude 明文 reasoning → reasoning_content;GPT 加密 reasoning 时为空 → 省略该字段。
  const reasoning = reduced.reasoningText;

  const toolCalls: ChatCompletionResponseToolCall[] = reduced.toolUses.map((tu) => ({
    id: String(tu.id),
    type: 'function',
    function: { name: String(tu.name), arguments: JSON.stringify(tu.input ?? {}) },
  }));

  const message: ChatCompletionResponseMessage = {
    role: 'assistant',
    // 无可见文本且有 tool_calls → content: null(OpenAI 约定)。
    content: reduced.textContent ? reduced.textContent : null,
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: `chatcmpl-${uuidv4().replace(/-/g, '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinishReason(reduced.stopReason),
        logprobs: null,
      },
    ],
    usage: buildOpenAiUsage(promptTokens, completionTokens, cachedTokens, extensions),
  };
}
