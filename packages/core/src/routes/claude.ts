/**
 * Claude-compatible HTTP routes (`/claude/v1`, `/api/claude/v1`), all API-key authenticated:
 * `GET /models`, `POST /messages`, `POST /messages/count_tokens`.
 */

import fastifyCors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';

import { countTokens, createPostMessages } from '../claude/handlers.js';
import { getModelsResponse } from '../claude/models-catalog.js';
import type { KiroProvider } from '../kiro/provider.js';
import type { HookBus } from '../plugin-host/index.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { registerHttpCompression } from '../shared/http-compression.js';

/** Maximum request body size (50 MB) */
export const MAX_BODY_SIZE = 50 * 1024 * 1024;

// Local proxy — allow all origins so any downstream Claude SDK client can call it.
const corsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Content-Encoding',
    'Authorization',
    'x-api-key',
    'anthropic-version',
    'anthropic-beta',
  ],
};

export interface ClaudeRoutesDeps {
  /** API key used to authenticate incoming requests */
  apiKey: string;
  /** KiroProvider used to call the upstream API */
  kiroProvider: KiroProvider;
  /** 详见 `Config.identityOverride`。 */
  identityOverride: boolean;
  /** 详见 `Config.rejectUnsupportedDocuments`。 */
  rejectUnsupportedDocuments: boolean;
  /** 详见 `Config.toolDescriptionMaxLen`。 */
  toolDescriptionMaxLen: number;
  /** 详见 `Config.abortUpstreamOnDisconnect`。 */
  abortUpstreamOnDisconnect: boolean;
  /** 详见 `Config.emptyStreamRetries`。 */
  emptyStreamRetries: number;
  /** 详见 `Config.captureEmptyDir`。 */
  captureEmptyDir?: string;
  /** 详见 `Config.toolCallTextRescue`。 */
  toolCallTextRescue: boolean;
  /** Plugin hook bus — passed to handlers for usage wire format shaping. */
  hookBus: HookBus;
}

export async function registerClaudeRoutes(
  fastify: FastifyInstance,
  deps: ClaudeRoutesDeps,
): Promise<void> {
  await fastify.register(fastifyCors, corsOptions);
  await registerHttpCompression(fastify, deps.apiKey);

  fastify.addHook('preHandler', createApiKeyAuthHook(deps.apiKey));

  // `ClaudeRoutesDeps` structurally extends `PostMessagesDeps` (extra `apiKey` is harmless).
  const postMessagesHandler = createPostMessages(deps);

  fastify.get('/models', async () =>
    getModelsResponse(await deps.kiroProvider.availableModelIds()),
  );
  fastify.post('/messages', { bodyLimit: MAX_BODY_SIZE }, postMessagesHandler);
  fastify.post('/messages/count_tokens', { bodyLimit: MAX_BODY_SIZE }, countTokens);
}
