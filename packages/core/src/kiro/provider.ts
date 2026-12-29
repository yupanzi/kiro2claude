/**
 * Kiro API Provider:与上游通信的核心组件,支持流式和非流式请求。错误与重试语义见
 * `retry-executor.ts` 头注释(上游错误原样透传,只有两条一次性重试;5xx 点名容量不足改判 503,
 * 判据见 `provider-error.ts` 的 `matchModelCapacityReason`)。
 * 所有请求的形态(路径 / 头 / UA / target)取自 kiro-cli client profile,每个操作一份抓包。
 *
 * ## 两条对话 API
 *
 * 对话有两条上游 API,同账号走哪条由上游下发的功能开关决定(`feature-config.ts`):
 *   - CreateResponse:`POST /v1/responses`,SSE 响应;
 *   - GenerateAssistantResponse(GAR):Smithy awsJson1_0,`POST /`,AWS Event Stream 响应。
 * converter 始终产出 GAR 形态的请求,走 CreateResponse 时在发送前转换;响应由
 * `createUpstreamDecoder` 按 content-type 解成同一种事件帧。
 *
 * ## 架构
 *
 * 上游调用状态机在 `retry-executor.ts`。这里只做三件事:
 *   1. 为 callApi / callApiStream / callMcp 各构造一个 `RetryableRequest`;按操作固定的部分在
 *      `operation-request.ts`。
 *   2. 补随请求变化的头(会话模式、profileArn)。
 *   3. 把 profileArn 与会话模式写进请求体,或整个换成 CreateResponse 的形态。
 * 请求以对象传进来,每个 attempt 只序列化一次、不再解析回来(大请求的 JSON 来回是主要开销)。
 */

import https from 'node:https';
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { v4 as uuidv4 } from 'uuid';

import { getLogger } from '../shared/logger.js';
import { extractRetryAfter } from '../shared/retry-after.js';
import type { AccountCache } from './account-cache.js';
import { availableModelsCache } from './available-models.js';
import { getKiroClientProfile } from './client-profile.js';
import { normalizeCreateResponseError } from './create-response/errors.js';
import { toCreateResponseRequest } from './create-response/request.js';
import { declaresFeatureNotSupported, withDenialCooldown } from './denial-cooldown.js';
import { effectiveMainAgentMode, FeatureConfigService } from './feature-config.js';
import type { KiroCredentials } from './model/credentials.js';
import { credentialEffectiveApiRegion } from './model/credentials.js';
import {
  type KiroRequest,
  stripReasoningContent,
  toWireKiroRequest,
  type WireKiroRequest,
} from './model/requests/kiro.js';
import { operationRequest, RETRY_HEADERS } from './operation-request.js';
import {
  applyRetryHeaders,
  drainBufferBody,
  drainStreamBody,
  type RetryableRequest,
  RetryExecutor,
} from './retry-executor.js';
import { type CallContext, KiroHttpError, type SingleTokenManager } from './token-manager.js';
import { orderMembers, WIRE_MEMBERS } from './wire-order.js';

/**
 * 上游连接池参数的**唯一**构造点,与 `Config.upstreamMaxSockets` 同源。
 *
 * `maxFreeSockets` 跟着 `maxSockets` 走:更低的 free 上限会主动关掉已建好的热连接,高峰过后下一波
 * 要重做 TLS 握手。也不能省略:Node 默认 256,`maxSockets` 超过它就成了隐式截断。
 */
export function buildUpstreamAgentOptions(maxSockets: number): https.AgentOptions {
  return { keepAlive: true, maxSockets, maxFreeSockets: maxSockets };
}

/** KAS 拉功能开关的超时。 */
const FEATURE_CONFIG_TIMEOUT_MS = 5_000;

/** KAS 拉模型列表:最多翻几页,整次(含全部页)的超时。 */
const LIST_MODELS_MAX_PAGES = 10;
const LIST_MODELS_TIMEOUT_MS = 30_000;

/**
 * `/kiro/cli/*` 原样转发的 KAS 控制面只读操作:kiro-cli 自己发的同一条请求(`/usage` 命令、启动时拉
 * profile 与模型列表)。
 */
export type KasPassthroughOperation = 'getUsageLimitsKas' | 'getProfile' | 'listAvailableModels';

/** `/kiro/cli/*` 单次上游调用的超时。 */
const KAS_PASSTHROUGH_TIMEOUT_MS = 30_000;

/** 非 2xx 时 `KiroHttpError` 的内部文案(只进日志;下游文案由路由中性化)。 */
function passthroughErrorMessage(status: number): string {
  if (status === 401) return 'Authentication failed, token invalid or expired';
  if (status === 403) return 'Insufficient permissions for the upstream query';
  if (status === 429) return 'Rate limited';
  if (status >= 500 && status < 600) return 'Server error, AWS service temporarily unavailable';
  return 'Upstream query failed';
}

export class KiroProvider {
  private tokenManager: SingleTokenManager;
  /** 共享 HTTP 客户端 */
  private client: AxiosInstance;
  /** 上游调用状态机 —— 三个公共方法都走这一个实例 */
  private executor: RetryExecutor;
  /** 上游按账号下发的功能开关,决定对话走哪条 API、报哪个会话模式 */
  private features: FeatureConfigService;
  /** 账号可用的上游模型,`/models` 据此取交集 */
  private models: AccountCache<ReadonlySet<string>>;
  /** `/kiro/cli/*` 的上游调用,每个操作各自一份拒绝冷却(`denial-cooldown.ts`) */
  private passthrough: Record<KasPassthroughOperation, (body: object) => Promise<string>>;

  constructor(tokenManager: SingleTokenManager) {
    this.tokenManager = tokenManager;
    const httpsAgent = new https.Agent(
      buildUpstreamAgentOptions(tokenManager.config().upstreamMaxSockets),
    );
    this.client = axios.create({ timeout: 720_000, httpsAgent });
    this.executor = new RetryExecutor(tokenManager, this.client);
    this.features = new FeatureConfigService(() => this.fetchFeatureConfiguration());
    this.models = availableModelsCache(() => this.fetchAvailableModels());
    const withCooldown = (operation: KasPassthroughOperation) =>
      withDenialCooldown({
        operation,
        call: (body: object) => this.postRaw(operation, body),
        deniedBody: (err) =>
          err instanceof KiroHttpError &&
          err.status === 403 &&
          declaresFeatureNotSupported(err.upstreamBody)
            ? (err.upstreamBody ?? '')
            : undefined,
        blockedError: (body) =>
          new KiroHttpError(403, passthroughErrorMessage(403), body, undefined, true),
      });
    this.passthrough = {
      getUsageLimitsKas: withCooldown('getUsageLimitsKas'),
      getProfile: withCooldown('getProfile'),
      listAvailableModels: withCooldown('listAvailableModels'),
    };
  }

  /**
   * `/kiro/cli/*`:照 kiro-cli 发同一条 KAS 控制面请求(路径、头与头序取抓包,body 键序照 schema),
   * 2xx 原样返回上游响应体原文;非 2xx 抛 `KiroHttpError`,下游文案由路由中性化。`body` 不含 profileArn,
   * 这里按凭据补上。
   */
  async kasPassthrough(operation: KasPassthroughOperation, body: object): Promise<string> {
    return await this.passthrough[operation](body);
  }

  /** host header(按凭据 region 动态构造);`management` = KAS 控制面 */
  private buildHost(
    credentials: KiroCredentials,
    service: 'runtime' | 'management' = 'runtime',
  ): string {
    return `${service}.${credentialEffectiveApiRegion(credentials, this.tokenManager.config())}.kiro.dev`;
  }

  // ========================================================================
  // 公开方法
  // ========================================================================

  /** 发送非流式 API 请求（响应体是 arraybuffer）。 */
  async callApi(request: KiroRequest): Promise<AxiosResponse> {
    return this.executor.execute(await this.buildMainApiRequest(request, false));
  }

  /**
   * 发送流式 API 请求(响应体是 AsyncIterable<Buffer>)。`signal` 用于客户端断连时取消 in-flight
   * 请求,让 Kiro 停止生成、停止计费(见 `Config.abortUpstreamOnDisconnect`);undefined = 不可取消。
   */
  async callApiStream(request: KiroRequest, signal?: AbortSignal): Promise<AxiosResponse> {
    return this.executor.execute(await this.buildMainApiRequest(request, true, signal));
  }

  /**
   * 账号可用的上游 model id;从没拉成功过,或凭据此刻不可用,为 undefined(`/models` 列全量,凭据的
   * 错误留给对话请求去报)。
   */
  async availableModelIds(): Promise<ReadonlySet<string> | undefined> {
    let identity: string | undefined;
    try {
      identity = (await this.tokenManager.acquireContext()).credentials.profileArn;
    } catch {
      return undefined;
    }
    return this.models.get(identity);
  }

  /** 发送 MCP API 请求（WebSearch 等工具走这条路径）;`request` 是 JSON-RPC 请求对象。 */
  async callMcp(request: object): Promise<AxiosResponse> {
    return this.executor.execute(this.buildMcpRequest(request));
  }

  // ========================================================================
  // RetryableRequest 构造
  // ========================================================================

  /** 主对话的 RetryableRequest:按功能开关选 CreateResponse 或 GAR。 */
  private async buildMainApiRequest(
    request: KiroRequest,
    isStream: boolean,
    signal?: AbortSignal,
  ): Promise<RetryableRequest<WireKiroRequest>> {
    const { credentials } = await this.tokenManager.acquireContext();
    const routing = await this.features.resolve(credentials.profileArn);
    const mainMode = effectiveMainAgentMode(routing);
    const operation = routing.createResponse ? 'createResponse' : 'generateAssistantResponse';
    const drain = isStream ? drainStreamBody : drainBufferBody;
    const common = {
      label: isStream ? 'Stream' : 'Non-stream',
      body: toWireKiroRequest(withMainMode(request, mainMode)),
      operation,
      buildHost: (c: KiroCredentials) => this.buildHost(c),
      axiosConfig: {
        responseType: isStream ? ('stream' as const) : ('arraybuffer' as const),
        // 经 retry-executor 的 `...axiosConfig` 透传给 `client.post`;`undefined` 被 axios
        // 视为「无 signal」,无需条件包裹。
        signal,
      },
      stripReasoning: stripReasoningContent,
    } satisfies Partial<RetryableRequest<WireKiroRequest>>;

    if (routing.createResponse) {
      return {
        ...common,
        extraHeaders: (c): Record<string, string> =>
          c.profileArn ? { 'x-amzn-kiro-profile': c.profileArn } : {},
        encodeBody: (body, c) =>
          JSON.stringify(
            toCreateResponseRequest(body, { profileArn: c.profileArn, modeIdentifier: mainMode }),
          ),
        readErrorBody: async (r) => normalizeCreateResponseError(r.status, await drain(r)),
      };
    }
    return {
      ...common,
      extraHeaders: () => ({ 'x-amzn-kiro-mode-identifier': mainMode }),
      encodeBody: (body, c) =>
        JSON.stringify(withProfileArn(body, c.profileArn, WIRE_MEMBERS.generateAssistantResponse)),
      readErrorBody: drain,
    };
  }

  /**
   * 拉一次功能开关。不走 `RetryExecutor`:KAS 对它只发一次(`max=1`)、失败沿用旧值,不该触发对话
   * 路径的错误分类与换 token 重试。
   */
  private async fetchFeatureConfiguration(): Promise<unknown> {
    const context = await this.tokenManager.acquireContext();
    const profile = getKiroClientProfile();
    return this.postOnce(
      'getFeatureConfiguration',
      this.buildHost(context.credentials),
      context,
      { origin: profile.kas.body.origin, version: profile.kiroCliVersion },
      { timeout: FEATURE_CONFIG_TIMEOUT_MS },
    );
  }

  /**
   * 拉账号可用的上游 model id(`ListAvailableModels`)。照 KAS:按 `nextToken` 翻页,每页一次独立的
   * 调用,丢掉没有 modelId 的条目。不走 `RetryExecutor`,理由同功能开关:失败只让 `/models` 沿用旧列表。
   */
  private async fetchAvailableModels(): Promise<string[]> {
    const context = await this.tokenManager.acquireContext();
    const host = this.buildHost(context.credentials, 'management');
    const origin = getKiroClientProfile().kas.body.origin;
    const signal = AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS);
    const ids: string[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < LIST_MODELS_MAX_PAGES; page++) {
      const data = ((await this.postOnce(
        'listAvailableModels',
        host,
        context,
        nextToken ? { origin, nextToken } : { origin },
        { signal },
      )) ?? {}) as { models?: unknown; nextToken?: unknown };
      for (const model of Array.isArray(data.models) ? data.models : []) {
        const id = (model as { modelId?: unknown } | null)?.modelId;
        if (typeof id === 'string' && id) ids.push(id);
      }
      nextToken = typeof data.nextToken === 'string' && data.nextToken ? data.nextToken : undefined;
      if (!nextToken) return ids;
    }
    getLogger().warn({
      msg: 'upstream model list pagination cap reached, dropping further pages',
      max_pages: LIST_MODELS_MAX_PAGES,
    });
    return ids;
  }

  /** 不重试的单发请求(功能开关、模型列表):补 profileArn 并按 schema 排键,非 200 以抛错表示。 */
  private async postOnce(
    operation: 'getFeatureConfiguration' | 'listAvailableModels',
    host: string,
    { credentials, token }: CallContext,
    body: object,
    config: { timeout?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const { url, headers, transport } = operationRequest(operation, host, token);
    applyRetryHeaders(headers, uuidv4(), 1, RETRY_HEADERS[operation]);
    const wireBody = withProfileArn(body, credentials.profileArn, WIRE_MEMBERS[operation]);
    const response = await this.client.post(url, JSON.stringify(wireBody), {
      headers,
      ...config,
      validateStatus: () => true,
      transport,
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    return response.data;
  }

  /** `kasPassthrough` 的单发:不重试、不解析响应体。 */
  private async postRaw(operation: KasPassthroughOperation, body: object): Promise<string> {
    const context = await this.tokenManager.acquireContext();
    const host = this.buildHost(context.credentials, 'management');
    const { url, headers, transport } = operationRequest(operation, host, context.token);
    applyRetryHeaders(headers, uuidv4(), 1, RETRY_HEADERS[operation]);
    const wireBody = withProfileArn(body, context.credentials.profileArn, WIRE_MEMBERS[operation]);
    const response = await this.client.post(url, JSON.stringify(wireBody), {
      headers,
      timeout: KAS_PASSTHROUGH_TIMEOUT_MS,
      validateStatus: () => true,
      transport,
      responseType: 'text',
      transformResponse: [(data: unknown) => data],
    });
    const text = typeof response.data === 'string' ? response.data : String(response.data ?? '');
    if (response.status >= 200 && response.status < 300) return text;
    const retryAfter = extractRetryAfter(response.headers);
    getLogger().error({
      msg: 'upstream http error',
      endpoint: operation,
      upstream_status: response.status,
      upstream_body: text,
      upstream_retry_after: retryAfter,
    });
    throw new KiroHttpError(
      response.status,
      passthroughErrorMessage(response.status),
      text,
      retryAfter,
    );
  }

  /** MCP API（invokeMcp）的 RetryableRequest */
  private buildMcpRequest(request: object): RetryableRequest<object> {
    return {
      label: 'MCP',
      body: request,
      operation: 'invokeMcp',
      buildHost: (c) => this.buildHost(c),
      encodeBody: (body, c) =>
        JSON.stringify(withProfileArn(body, c.profileArn, WIRE_MEMBERS.invokeMcp)),
      // MCP 默认 JSON 响应；无 responseType 覆盖
      axiosConfig: {},
      readErrorBody: drainBufferBody,
    };
  }
}

/** 补上 profileArn(没有就不加),顶层键按 `members` 排列(见 `wire-order.ts`)。 */
export function withProfileArn<T extends object>(
  req: T,
  profileArn: string | undefined,
  members: readonly string[],
): T & { profileArn?: string } {
  return orderMembers(profileArn ? { ...req, profileArn } : req, members);
}

/**
 * 主会话(转换层没填 agentMode)填上当前生效的模式:profile 的值,或账号开关指定的模式;subagent 的
 * agentMode 是它自己的,不动。键序由随后的 `toWireKiroRequest` 排定。
 */
function withMainMode(req: KiroRequest, mainMode: string): KiroRequest {
  return req.agentMode === undefined ? { ...req, agentMode: mainMode } : req;
}
