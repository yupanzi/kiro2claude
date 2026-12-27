/**
 * 完整路由 + stub provider 的网关:上游响应给定(GAR 帧,或 CreateResponse 的 SSE 段),
 * 下游从两个协议端点打进来。流式与非流式拿到的是同一份上游字节。
 */

import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import type { KiroRequest } from '../../src/kiro/model/requests/kiro.js';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { requestContextStorage } from '../../src/shared/request-context.js';
import { wireJson } from './wire.js';

const API_KEY = 'test-key';

export interface GatewayAppOptions {
  /** 上游响应头;`content-type` 决定解码方式 */
  headers?: Record<string, string>;
  /** 传入则逐次记下发往上游的请求体 */
  bodies?: Array<Record<string, unknown>>;
  /** 账号可用的上游 model id;默认没拉到(`/models` 列全量) */
  availableModels?: ReadonlySet<string>;
}

export async function buildGatewayApp(
  upstream: Buffer[],
  { headers = {}, bodies, availableModels }: GatewayAppOptions = {},
): Promise<FastifyInstance> {
  const respond = (request: KiroRequest, data: unknown) => {
    bodies?.push(JSON.parse(wireJson(request)));
    return { data, status: 200, statusText: 'OK', headers, config: {} } as unknown as AxiosResponse;
  };
  async function* chunks() {
    yield* upstream;
  }
  const deps = {
    apiKey: API_KEY,
    kiroProvider: {
      callApi: async (request: KiroRequest) => respond(request, Buffer.concat(upstream)),
      callApiStream: async (request: KiroRequest) => respond(request, chunks()),
      availableModelIds: async () => availableModels,
    } as unknown as KiroProvider,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 100_000,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus: new HookBus(),
  };
  const app = Fastify({ logger: false });
  app.addHook('onRequest', (_request, _reply, done) => {
    requestContextStorage.run({ reqId: 'test-req', startTime: Date.now() }, done);
  });
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await app.ready();
  return app;
}

export function postJson(
  app: FastifyInstance,
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'x-api-key': API_KEY, authorization: `Bearer ${API_KEY}`, ...headers },
    payload,
  });
}
