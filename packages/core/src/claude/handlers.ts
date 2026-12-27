/**
 * Claude API route handlers — thin glue between Fastify routes and the
 * specialized modules:
 *
 *   - `models-catalog.ts`       — static model list
 *   - `request-validator.ts`    — model-name thinking override
 *   - `error-mapper.ts`         — provider error → HTTP reply
 *   - `stream-handler.ts`       — SSE streaming path
 *   - `non-stream-handler.ts`   — non-streaming collector
 *   - `schemas/messages-request-schema.ts` — zod validation
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { KiroProvider } from '../kiro/provider.js';
import type { HookBus } from '../plugin-host/index.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import { getRequestContext } from '../shared/request-context.js';
import { countAllTokens } from '../token.js';
import {
  ConversionError,
  type ConversionResult,
  convertRequest,
  mapModel,
  responseThinkingEnabled,
  toKiroRequest,
} from './converter.js';
import { captureEmptyRequest, type MessageHandlerResult } from './empty-capture.js';
import { mapConversionError } from './error-mapper.js';
import { getModelsResponse } from './models-catalog.js';
import { handleNonStreamRequest } from './non-stream-handler.js';
import { overrideThinkingFromModelName } from './request-validator.js';
import {
  countTokensRequestSchema,
  formatRequestError,
  messagesRequestSchema,
} from './schemas/messages-request-schema.js';
import { handleStreamRequest } from './stream-handler.js';
import { buildToolTextRegistry } from './tool-call-text.js';
import type { CountTokensResponse, MessagesRequest } from './types.js';
import { handleWebsearchRequest, hasWebSearchTool } from './websearch.js';

// ============================================================================
// GET /claude/v1/models
// ============================================================================

export async function getModels(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  getLogger().info('GET /claude/v1/models');
  reply.send(getModelsResponse());
}

// ============================================================================
// POST /claude/v1/messages
// ============================================================================

export interface PostMessagesDeps {
  kiroProvider: KiroProvider;
  /** 详见 `Config.identityOverride`。 */
  identityOverride: boolean;
  /** 详见 `Config.rejectUnsupportedDocuments`。 */
  rejectUnsupportedDocuments: boolean;
  /** 详见 `Config.toolDescriptionMaxLen`。tool description 截断上限(code points)。 */
  toolDescriptionMaxLen: number;
  /** 详见 `Config.abortUpstreamOnDisconnect`。断连时主动 abort 上游(省 credit)。 */
  abortUpstreamOnDisconnect: boolean;
  /** 详见 `Config.emptyStreamRetries`。空流有界重试次数。 */
  emptyStreamRetries: number;
  /** 详见 `Config.captureEmptyDir`。诊断用空流抓包目录,留空则不抓。 */
  captureEmptyDir?: string;
  /** 详见 `Config.toolCallTextRescue`。泄漏工具调用文本救援 + 历史去污染。 */
  toolCallTextRescue: boolean;
  /** Plugin hook bus — invoked at wire finalization to let plugins shape usage. */
  hookBus: HookBus;
}

export function createPostMessages(deps: PostMessagesDeps) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const log = getLogger();

    // zod validation; the transform also normalizes `system` (string → [{text}])
    // and `thinking` (type + display only).
    const parseResult = messagesRequestSchema.safeParse(request.body);
    if (!parseResult.success) {
      const errorMessage = formatRequestError(parseResult.error);
      log.warn({ msg: 'request body validation failed', error: errorMessage });
      reply.status(400).send(createErrorResponse('invalid_request_error', errorMessage));
      return;
    }
    const payload: MessagesRequest = parseResult.data;

    // Request shape, shared by the access log and the empty-stream capture below.
    const requestMeta = {
      stream: payload.stream ?? false,
      max_tokens: payload.max_tokens,
      message_count: payload.messages?.length ?? 0,
      tool_count: payload.tools?.length ?? 0,
      system_length: payload.system?.reduce((n, s) => n + s.text.length, 0) ?? 0,
      thinking_type: payload.thinking?.type,
    };

    log.info({ msg: 'POST /claude/v1/messages', model: payload.model, ...requestMeta });

    const provider = deps.kiroProvider;

    overrideThinkingFromModelName(payload);

    // 模型校验要先于 WebSearch 分支:它不走 convertRequest,表外的模型名带上 web_search 会拿到 200。
    if (mapModel(payload.model) === undefined) {
      log.warn({ msg: 'request conversion failed', code: 'UnsupportedModel' });
      mapConversionError('UnsupportedModel', payload.model, reply);
      return;
    }

    if (hasWebSearchTool(payload)) {
      log.info('WebSearch tool detected, routing to WebSearch handler');
      const inputTokens = await countAllTokens(
        payload.model,
        payload.system,
        payload.messages,
        payload.tools,
      );
      return handleWebsearchRequest(provider, payload, inputTokens, reply);
    }

    // 泄漏工具调用文本救援：响应侧检测与请求侧历史去污染共用同一注册表。
    // 请求没带工具时无从救援（工具名门禁永不放行），直接关闭。
    const rescueRegistry =
      deps.toolCallTextRescue && payload.tools && payload.tools.length > 0
        ? buildToolTextRegistry(payload.tools)
        : undefined;

    let conversionResult: ConversionResult;
    const agentId = request.headers['x-claude-code-agent-id'];
    try {
      conversionResult = convertRequest(payload, {
        identityOverride: deps.identityOverride,
        rejectUnsupportedDocuments: deps.rejectUnsupportedDocuments,
        toolDescriptionMaxLen: deps.toolDescriptionMaxLen,
        toolTextRegistry: rescueRegistry,
        claudeCodeAgentId: typeof agentId === 'string' && agentId ? agentId : undefined,
      });
    } catch (e) {
      if (e instanceof ConversionError) {
        log.warn({ msg: 'request conversion failed', code: e.code, error: e.message });
        mapConversionError(e.code, payload.model, reply);
        return;
      }
      throw e;
    }

    const kiroRequest = toKiroRequest(conversionResult);

    log.debug({
      msg: 'request converted',
      history_length: conversionResult.conversationState.history.length,
      tool_name_mappings: conversionResult.toolNameMap.size,
    });

    const inputTokens = await countAllTokens(
      payload.model,
      payload.system,
      payload.messages,
      payload.tools,
    );

    const thinkingEnabled = responseThinkingEnabled(payload.thinking, payload.model);
    const toolNameMap = conversionResult.toolNameMap;

    let result: MessageHandlerResult;
    if (payload.stream) {
      result = await handleStreamRequest(
        provider,
        kiroRequest,
        payload.model,
        inputTokens,
        thinkingEnabled,
        toolNameMap,
        deps.hookBus,
        reply,
        deps.emptyStreamRetries,
        rescueRegistry,
        deps.abortUpstreamOnDisconnect,
      );
    } else {
      result = await handleNonStreamRequest(
        provider,
        kiroRequest,
        payload.model,
        inputTokens,
        toolNameMap,
        deps.hookBus,
        reply,
        deps.emptyStreamRetries,
        rescueRegistry,
      );
    }

    // 诊断抓包:重试耗尽仍空时落盘原始请求体(仅在配置 KIRO2CLAUDE_CAPTURE_EMPTY_DIR 后)。
    if (result.emptyResponse && deps.captureEmptyDir) {
      captureEmptyRequest(deps.captureEmptyDir, {
        reqId: getRequestContext()?.reqId,
        model: payload.model,
        emptyAttempts: result.emptyAttempts,
        rawRequest: request.body,
        meta: requestMeta,
      });
    }
  };
}

// ============================================================================
// POST /claude/v1/messages/count_tokens
// ============================================================================

export async function countTokens(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const log = getLogger();

  const parseResult = countTokensRequestSchema.safeParse(request.body);
  if (!parseResult.success) {
    const errorMessage = formatRequestError(parseResult.error);
    log.warn({ msg: 'count_tokens body validation failed', error: errorMessage });
    reply.status(400).send(createErrorResponse('invalid_request_error', errorMessage));
    return;
  }
  const payload = parseResult.data;

  log.info({
    msg: 'POST /claude/v1/messages/count_tokens',
    model: payload.model,
    message_count: payload.messages?.length ?? 0,
  });

  const totalTokens = await countAllTokens(
    payload.model,
    payload.system,
    payload.messages,
    payload.tools,
  );

  log.debug({ msg: 'token count result', total_tokens: totalTokens });

  const response: CountTokensResponse = {
    input_tokens: Math.max(totalTokens, 1),
  };

  reply.send(response);
}
