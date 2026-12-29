/**
 * Kiro passthrough routes (`/kiro`). Reuses `KIRO2CLAUDE_API_KEY`; read-only, same scope as the
 * Claude routes.
 *
 * - `GET /usage`: upstream `getUsageLimits` (the Rust shell's call, as `kiro-cli whoami` sends it), with
 *   the identity block and Smithy type names removed. Carries the pool-wide entry for pool seats.
 * - `GET /cli/*`: the requests kiro-cli itself sends, returned **verbatim** (operator tooling; the
 *   upstream body is not neutralized, so it can name backend fields such as `userInfo` / `__type`):
 *   - `/cli/usage`   — KAS `GetUsageLimits`, what kiro-cli's `/usage` command shows
 *   - `/cli/profile` — KAS `GetProfile`
 *   - `/cli/models`  — KAS `ListAvailableModels` (`?nextToken=` passes through for paging)
 *   - `/cli/whoami`  — the JSON line of local `kiro-cli whoami --format json` (no upstream call)
 *
 * Failures on every route use the same neutral messages (`translateUsageError`); upstream error bodies
 * never reach the client.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { KiroCliNotLoggedInError } from '../kiro/cli-whoami.js';
import { getKiroClientProfile } from '../kiro/client-profile.js';
import type { KasPassthroughOperation } from '../kiro/provider.js';
import { KiroHttpError, type SingleTokenManager } from '../kiro/token-manager.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';

/** `/cli/*` 的依赖:不给就不注册这组路由。 */
export interface KiroCliDeps {
  /** 照 kiro-cli 发 KAS 控制面请求,返回上游响应体原文(`KiroProvider.kasPassthrough`) */
  kasPassthrough(operation: KasPassthroughOperation, body: object): Promise<string>;
  /** `kiro-cli whoami --format json` 的那行 JSON(`kiroCliWhoamiJson`) */
  whoami(): Promise<string>;
}

export interface KiroRoutesDeps {
  /** API key used to authenticate incoming requests */
  apiKey: string;
  /** Token manager used to call the upstream `getUsageLimits` API */
  tokenManager: SingleTokenManager;
  cli?: KiroCliDeps;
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
      // 中性化:剔除 userInfo(含后端身份 userId 与 isEmailRequired=true 带回的真实 email)与 Smithy 的
      // `__type`(如 `com.amazon.aws.codewhisperer#OverageConfiguration`,点名后端服务),其余照常透传。
      const safe = withoutTypeNames({ ...usage }) as Record<string, unknown>;
      // biome-ignore lint/performance/noDelete: explicit strip of a security-sensitive field (cold path); delete guarantees removal vs relying on the serializer to omit undefined
      delete safe.userInfo;
      reply.send(safe);
    } catch (e) {
      sendFailure(reply, e, '/kiro/usage');
    }
  });

  if (deps.cli) registerCliRoutes(fastify, deps.cli);
}

function registerCliRoutes(fastify: FastifyInstance, cli: KiroCliDeps): void {
  const origin = () => getKiroClientProfile().kas.body.origin;
  const passthrough =
    (operation: KasPassthroughOperation, body: (request: FastifyRequest) => object) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        reply.type('application/json').send(await cli.kasPassthrough(operation, body(request)));
      } catch (e) {
        sendFailure(reply, e, `/kiro/cli ${operation}`);
      }
    };

  // body 与 kiro-cli 发的一致;profileArn 由 provider 按凭据补上、按 schema 排键
  fastify.get(
    '/cli/usage',
    passthrough('getUsageLimitsKas', () => ({ origin: origin() })),
  );
  fastify.get(
    '/cli/profile',
    passthrough('getProfile', () => ({})),
  );
  fastify.get(
    '/cli/models',
    passthrough('listAvailableModels', (request) => {
      const { nextToken } = (request.query ?? {}) as { nextToken?: unknown };
      return typeof nextToken === 'string' && nextToken
        ? { origin: origin(), nextToken }
        : { origin: origin() };
    }),
  );
  fastify.get('/cli/whoami', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      reply.type('application/json').send(await cli.whoami());
    } catch (e) {
      // 没登录态与后端凭据失效对下游是同一件事
      sendFailure(
        reply,
        e instanceof KiroCliNotLoggedInError ? new KiroHttpError(401, e.message) : e,
        '/kiro/cli whoami',
      );
    }
  });
}

/** 递归去掉对象里的 `__type` 键(上游 Smithy 的内部类型名)。 */
export function withoutTypeNames(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTypeNames);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== '__type')
        .map(([k, v]) => [k, withoutTypeNames(v)]),
    );
  }
  return value;
}

function sendFailure(reply: FastifyReply, e: unknown, route: string): void {
  const log = getLogger();
  const internalMsg = e instanceof Error ? e.message : String(e);
  if (e instanceof KiroHttpError && e.skippedUpstream) {
    // 冷却期内网关替上游回的错误(denial-cooldown.ts):没有发上游,不是一次新故障
    log.info({ msg: `${route} failed (upstream paused after denial)`, error: internalMsg });
  } else {
    log.error({ msg: `${route} failed`, error: internalMsg });
  }
  // Neutral "service" messaging; 401/403 → 502 so clients don't blame their own API key.
  const { status, message } = translateUsageError(e);
  reply.status(status).send(createErrorResponse('api_error', message));
}

/** `/kiro/*` failure → neutral (status, message); internal `err.message` stays in logs. */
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
