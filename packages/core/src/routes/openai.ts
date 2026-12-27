/**
 * OpenAI-compatible routes (`/openai/v1` 完整 usage,`/api/openai/v1` 去泄漏镜像):
 * `GET /models`、`POST /chat/completions`、`POST /responses`、
 * `POST /alpha/search`(Codex standalone web search,见 `openai/web-search.ts`)。
 * 鉴权与 deps 同 Claude 路由。
 */

import fastifyCors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';
import { createPostChatCompletions } from '../openai/handlers.js';
import { getOpenAiModelsResponse } from '../openai/models-catalog.js';
import { createPostResponses } from '../openai/responses/handlers.js';
import { createPostStandaloneSearch } from '../openai/web-search.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { registerHttpCompression } from '../shared/http-compression.js';
import type { ClaudeRoutesDeps } from './claude.js';

/** Maximum request body size (50 MB) */
const MAX_BODY_SIZE = 50 * 1024 * 1024;

const corsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Content-Encoding', 'Authorization', 'x-api-key'],
};

export async function registerOpenAiRoutes(
  fastify: FastifyInstance,
  deps: ClaudeRoutesDeps,
): Promise<void> {
  await fastify.register(fastifyCors, corsOptions);
  await registerHttpCompression(fastify, deps.apiKey);

  fastify.addHook('preHandler', createApiKeyAuthHook(deps.apiKey));

  // `ClaudeRoutesDeps` 是 `PostMessagesDeps` 的结构超集(多一个 apiKey)。
  const postChatCompletions = createPostChatCompletions(deps);

  fastify.get('/models', async () =>
    getOpenAiModelsResponse(await deps.kiroProvider.availableModelIds()),
  );
  fastify.post('/chat/completions', { bodyLimit: MAX_BODY_SIZE }, postChatCompletions);
  // Responses API(Codex CLI 走这条;wire_api=responses)。
  fastify.post('/responses', { bodyLimit: MAX_BODY_SIZE }, createPostResponses(deps));
  // body 里带着本轮对话(可能有图),上限与对话端点相同。
  fastify.post('/alpha/search', { bodyLimit: MAX_BODY_SIZE }, createPostStandaloneSearch(deps));
}
