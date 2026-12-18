/**
 * Responses API 非流式:Claude 归约结果 → Response 对象。
 *
 * output items:reasoning(有明文思维链时走 summary 通道;推理往返开启时带 `encrypted_content`,
 * GPT 的摘要为空)+ message(有文本时)+ 每个 tool_use 一个 function_call item。usage 用原始 token(不经 buildClaudeUsagePayload);
 * plugin 产物只取扩展与缓存命中,取法见 resolvePluginUsageExtensions / resolveCacheReadTokens(踩坑「OpenAI prompt_tokens」)。
 */

import { v4 as uuidv4 } from 'uuid';
import type { ReducedAttempt } from '../../claude/non-stream-reduce.js';
import { encodeReasoningEnvelope } from '../../claude/reasoning-envelope.js';
import { mergeUsageExtensions, type PluginUsageExtensions } from '../../claude/stream.js';
import { NO_FREEFORM_TOOLS, unwrapFreeformInput } from '../freeform-tool.js';
import type { ResponsesObject, ResponsesOutputItem, ResponsesUsage } from './types.js';
import { NO_TOOL_NAMESPACES } from './types.js';

/** Both output exhaustion and context exhaustion use the Responses token-limit reason. */
export function responsesIncompleteDetails(
  stopReason: string,
): ResponsesObject['incomplete_details'] {
  return stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded'
    ? { reason: 'max_output_tokens' }
    : null;
}

export function buildResponsesUsage(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  extensions?: PluginUsageExtensions,
): ResponsesUsage {
  const usage: ResponsesUsage = {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  };
  mergeUsageExtensions(usage, extensions);
  return usage;
}

export function buildResponsesObject(args: {
  reduced: ReducedAttempt;
  model: string;
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
  /** 必传:漏传即缓存命中恒 0,交给编译器兜 */
  cachedTokens: number;
  extensions?: PluginUsageExtensions;
  /** freeform 工具名(请求侧收集);命中者产 custom_tool_call 而非 function_call。 */
  customToolNames?: ReadonlySet<string>;
  /** 工具名 → namespace(请求侧收集);流式侧同一分派见 response-stream.ts。 */
  toolNamespaces?: ReadonlyMap<string, string>;
  /** 非空 = 推理往返开启:Claude 签名 / GPT 密文装进 `encrypted_content`(见 claude/reasoning-envelope.ts)。 */
  reasoningModelId?: string;
}): ResponsesObject {
  const {
    reduced,
    model,
    inputTokens,
    outputTokens,
    createdAt,
    cachedTokens,
    extensions,
    customToolNames = NO_FREEFORM_TOOLS,
    toolNamespaces = NO_TOOL_NAMESPACES,
    reasoningModelId,
  } = args;

  const output: ResponsesOutputItem[] = [];
  const incompleteDetails = responsesIncompleteDetails(reduced.stopReason);

  // reasoning 先于 message/function_call(协议顺序)。Claude 明文思维链经 summary 通道 surface,
  // 签名覆盖的也是这段明文。
  const reasoning = reduced.reasoningText;
  const envelope =
    reasoningModelId && reduced.reasoningSignature
      ? encodeReasoningEnvelope(
          {
            reasoningText: { text: reduced.reasoningText, signature: reduced.reasoningSignature },
          },
          reasoningModelId,
        )
      : undefined;
  if (reasoning || envelope) {
    output.push({
      id: `rs_${uuidv4().replace(/-/g, '')}`,
      type: 'reasoning',
      summary: reasoning ? [{ type: 'summary_text', text: reasoning }] : [],
      ...(envelope ? { encrypted_content: envelope } : {}),
    });
  }

  if (reduced.textContent) {
    output.push({
      id: `msg_${uuidv4().replace(/-/g, '')}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: reduced.textContent, annotations: [] }],
    });
  }

  for (const tu of reduced.toolUses) {
    const name = String(tu.name);
    const base = { call_id: String(tu.id), name, status: 'completed' as const };
    const uid = uuidv4().replace(/-/g, '');
    // freeform 工具:从替身取回裸文本(codec 见 openai/freeform-tool.ts)。流式侧的同一
    // 分派在 response-stream.ts 的 closeCurrent。
    output.push(
      customToolNames.has(name)
        ? {
            ...base,
            id: `ctc_${uid}`,
            type: 'custom_tool_call',
            input: unwrapFreeformInput(tu.input),
          }
        : {
            ...base,
            id: `fc_${uid}`,
            type: 'function_call',
            // 客户端 router 按 namespace 分发,少了它 subagent 调用一律 unsupported。
            ...(toolNamespaces.get(name) ? { namespace: toolNamespaces.get(name) } : {}),
            arguments: JSON.stringify(tu.input ?? {}),
          },
    );
  }

  // GPT 的不透明推理晚于 tool_use 到达,流式只能在 finalize 追加成独立 item;非流式同序。
  // 往返未开(没声明 include)时不产 item。
  if (reasoningModelId && reduced.opaqueReasoning) {
    output.push({
      id: `rs_${uuidv4().replace(/-/g, '')}`,
      type: 'reasoning',
      summary: [],
      encrypted_content: encodeReasoningEnvelope(reduced.opaqueReasoning, reasoningModelId),
    });
  }

  return {
    id: `resp_${uuidv4().replace(/-/g, '')}`,
    object: 'response',
    created_at: createdAt,
    status: incompleteDetails ? 'incomplete' : 'completed',
    model,
    output,
    usage: buildResponsesUsage(inputTokens, outputTokens, cachedTokens, extensions),
    error: null,
    incomplete_details: incompleteDetails,
    metadata: {},
  };
}
