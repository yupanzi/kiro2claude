/**
 * Shared API Key authentication preHandler hook.
 *
 * Validates the API key from the `x-api-key` header or
 * `Authorization: Bearer <token>` header. Used by both the Claude-compatible
 * routes and the Kiro passthrough routes.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { constantTimeEq, extractApiKey } from './auth.js';
import { authenticationError } from './errors.js';
import { getLogger } from './logger.js';

/**
 * Check the request's API key in constant time. On failure the 401 has already
 * been sent and `false` is returned; the caller must stop processing.
 */
export function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
  apiKey: string,
): boolean {
  const key = extractApiKey(request);
  if (key && constantTimeEq(key, apiKey)) return true;

  getLogger().warn({
    msg: 'authentication failed',
    has_key: !!key,
    source: key ? 'invalid_key' : 'missing_key',
  });
  reply.status(401).send(authenticationError());
  return false;
}

/** Build a preHandler that rejects requests without a valid API key. */
export function createApiKeyAuthHook(apiKey: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    authenticate(request, reply, apiKey);
  };
}
