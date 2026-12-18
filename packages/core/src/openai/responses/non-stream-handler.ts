/**
 * Responses API 非流式 handler(薄封装)。
 *
 * 复用共享 `runOpenAiNonStream`,只注入「归约结果 → Response 对象」的构建。
 */

import type { FastifyReply } from 'fastify';
import type { MessageHandlerResult } from '../../claude/empty-capture.js';
import type { ToolTextRegistry } from '../../claude/tool-call-text.js';
import type { KiroRequest } from '../../kiro/model/requests/kiro.js';
import type { KiroProvider } from '../../kiro/provider.js';
import type { HookBus } from '../../plugin-host/index.js';
import { runOpenAiNonStream } from '../non-stream-transport.js';
import type { ResponsesToolCodec } from './converter.js';
import { buildResponsesObject } from './response-nonstream.js';

export async function handleResponsesNonStreamRequest(
  provider: KiroProvider,
  kiroRequest: KiroRequest,
  model: string,
  inputTokens: number,
  thinkingEnabled: boolean,
  toolNameMap: Map<string, string>,
  hookBus: HookBus,
  reply: FastifyReply,
  createdAt: number,
  emptyStreamRetries = 0,
  rescueRegistry: ToolTextRegistry | undefined,
  codec: ResponsesToolCodec,
  /** 非空 = 推理往返开启(见 response-nonstream.ts `buildResponsesObject`)。 */
  reasoningModelId?: string,
): Promise<MessageHandlerResult> {
  return runOpenAiNonStream(
    provider,
    kiroRequest,
    model,
    inputTokens,
    thinkingEnabled,
    toolNameMap,
    hookBus,
    reply,
    emptyStreamRetries,
    rescueRegistry,
    (reduced, inputTok, outputTok, cachedTokens, extensions) =>
      buildResponsesObject({
        reduced,
        model,
        inputTokens: inputTok,
        outputTokens: outputTok,
        createdAt,
        cachedTokens,
        extensions,
        customToolNames: codec.customToolNames,
        toolNamespaces: codec.toolNamespaces,
        reasoningModelId,
      }),
    codec.customToolNames,
  );
}
