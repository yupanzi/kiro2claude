/**
 * Responses API 流式 handler(薄封装)。
 *
 * 传输编排全在共享的 `runOpenAiStream`;这里注入 responses 协议:
 * ResponsesEventEncoder + 终止行 `encoder.finalize(usage, opaqueReasoning)` → `response.completed`
 * (Responses 流以 response.completed 收口,无 `[DONE]` 哨兵)。
 */

import type { FastifyReply } from 'fastify';
import type { MessageHandlerResult } from '../../claude/empty-capture.js';
import { resolveCacheReadTokens, resolvePluginUsageExtensions } from '../../claude/stream.js';
import type { ToolTextRegistry } from '../../claude/tool-call-text.js';
import type { KiroRequest } from '../../kiro/model/requests/kiro.js';
import type { KiroProvider } from '../../kiro/provider.js';
import type { HookBus } from '../../plugin-host/index.js';
import { type OpenAiStreamProtocol, runOpenAiStream } from '../stream-transport.js';
import type { ResponsesToolCodec } from './converter.js';
import { buildResponsesUsage } from './response-nonstream.js';
import { ResponsesEventEncoder } from './response-stream.js';

export async function handleResponsesStreamRequest(
  provider: KiroProvider,
  kiroRequest: KiroRequest,
  model: string,
  inputTokens: number,
  extractThinking: boolean,
  toolNameMap: Map<string, string>,
  hookBus: HookBus,
  reply: FastifyReply,
  emptyStreamRetries = 0,
  rescueRegistry: ToolTextRegistry | undefined,
  codec: ResponsesToolCodec,
  /** 非空 = 推理往返开启(见 response-stream.ts 文件头)。 */
  reasoningModelId?: string,
): Promise<MessageHandlerResult> {
  const protocol: OpenAiStreamProtocol<ResponsesEventEncoder> = {
    // codec / reasoningModelId 走闭包注入:它们是 responses 协议特有的,而
    // runOpenAiStream 的签名由 chat 端点共用。
    makeEncoder: (m) =>
      new ResponsesEventEncoder(m, codec.customToolNames, codec.toolNamespaces, reasoningModelId),
    finalTerminal: (encoder, ctx) => {
      const inputTokens = ctx.contextInputTokens ?? ctx.inputTokens;
      return encoder.finalize(
        buildResponsesUsage(
          inputTokens,
          ctx.outputTokens,
          resolveCacheReadTokens(ctx.usageFinishEvent, inputTokens),
          resolvePluginUsageExtensions(ctx.usageFinishEvent),
        ),
        ctx.opaqueReasoning,
      );
    },
    inbandError: (encoder, message, type) => [encoder.errorLine(message, type)],
  };

  return runOpenAiStream(
    protocol,
    provider,
    kiroRequest,
    model,
    inputTokens,
    extractThinking,
    toolNameMap,
    hookBus,
    reply,
    emptyStreamRetries,
    rescueRegistry,
    // transport 只需要 raw-input allowlist(freeform 工具的裸文本参数),namespace 是
    // 编码器的事、已随 makeEncoder 闭包注入。
    codec.customToolNames,
  );
}
