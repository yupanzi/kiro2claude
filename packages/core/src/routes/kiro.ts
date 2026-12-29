/**
 * Kiro passthrough routes (`/kiro`): `GET /usage` = upstream `getUsageLimits`.
 * Reuses `KIRO2CLAUDE_API_KEY`; read-only, same scope as the Claude routes.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { KiroHttpError, type SingleTokenManager } from '../kiro/token-manager.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';

export interface KiroRoutesDeps {
  /** API key used to authenticate incoming requests */
  apiKey: string;
  /** Token manager used to call the upstream `getUsageLimits` API */
  tokenManager: SingleTokenManager;
}

export async function registerKiroRoutes(
  fastify: FastifyInstance,
  deps: KiroRoutesDeps,
): Promise<void> {
  fastify.addHook('preHandler', createApiKeyAuthHook(deps.apiKey));

  fastify.get('/usage', async (_request: FastifyRequest, reply: FastifyReply) => {
    const log = getLogger();
    log.info('GET /kiro/usage');
    try {
      const usage = await deps.tokenManager.getUsageLimits();
      log.info('GET /kiro/usage succeeded');
      // 中性化:剔除 userInfo(含后端身份 userId 与 isEmailRequired=true 带回的真实 email),
      // 其余字段照常透传。
      const safe: Record<string, unknown> = { ...usage };
      // biome-ignore lint/performance/noDelete: explicit strip of a security-sensitive field (cold path); delete guarantees removal vs relying on the serializer to omit undefined
      delete safe.userInfo;
      reply.send(safe);
    } catch (e) {
      const internalMsg = e instanceof Error ? e.message : String(e);
      if (e instanceof KiroHttpError && e.skippedUpstream) {
        // 冷却期内网关替上游回的错误(denial-cooldown.ts):没有发上游,不是一次新故障
        log.info({ msg: '/kiro/usage failed (upstream paused after denial)', error: internalMsg });
      } else {
        log.error({ msg: '/kiro/usage failed', error: internalMsg });
      }

      // Neutral "service" messaging; 401/403 → 502 so clients don't blame their own API key.
      const { status, message } = translateUsageError(e);
      reply.status(status).send(createErrorResponse('api_error', message));
    }
  });
}

/** `/kiro/usage` failure → neutral (status, message); internal `err.message` stays in logs. */
function translateUsageError(e: unknown): { status: number; message: string } {
  if (!(e instanceof KiroHttpError)) {
    return { status: 500, message: 'Service encountered an internal error.' };
  }
  const s = e.status;
  if (s === 401 || s === 403) {
    return {
      status: 502,
      message:
        "Service authentication failed. This is not your API key — the service's backend credentials are invalid or unauthorized. Please contact the service administrator.",
    };
  }
  if (s === 429) {
    return {
      status: 429,
      message: 'Service is rate limiting requests. Please retry after a short delay.',
    };
  }
  if (s === 408 || s === 503 || s === 504) {
    return { status: s, message: 'Service is temporarily unavailable. Please retry.' };
  }
  if (s >= 500 && s < 600) {
    return { status: 502, message: 'Service is temporarily unavailable. Please retry.' };
  }
  // Other 4xx (404 etc.) — pass status through but keep message generic.
  return { status: s, message: 'Request failed.' };
}
