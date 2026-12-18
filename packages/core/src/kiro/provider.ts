/**
 * Kiro API Provider
 *
 * 与 Kiro 上游 API 通信的核心组件，同时支持流式和非流式请求。
 * 网关本质是转发——上游 408/429/5xx 原样透传给下游（含 Retry-After 头），
 * 由下游用 HTTP 标准客户端机制处理退避。两处例外：
 *   1. 上游 401 且响应体指示 bearer token 失效时，网关用本地 SQLite 凭据做
 *      一次 token force-refresh 后重试一次（下游没有 refresh token，无法自己
 *      处理）——executor 仅有的两条重试之一(另一条是签名失效剥离重发,见
 *      `retry-executor.ts` 头注释)。
 *   2. 5xx 响应体点名容量不足时改判为 503 `overloaded_error`（不重试，只换
 *      标签；判据见 `provider-error.ts` 的 `matchModelCapacityReason`）。
 * 所有请求的形态(路径 / 头 / UA / target)取自 kiro-cli client profile,每个操作一份抓包。
 *
 * ## 两条对话 API
 *
 * kiro-cli 3.x 的对话有两条上游 API,同账号走哪条由上游下发的功能开关决定(`feature-config.ts`):
 *   - CreateResponse:`POST /v1/responses`,SSE 响应;
 *   - GenerateAssistantResponse(GAR):Smithy awsJson1_0,`POST /`,AWS Event Stream 响应。
 * converter 始终产出 GAR 形态的请求,走 CreateResponse 时在发送前转换;响应由
 * `createUpstreamDecoder` 按 content-type 解成同一种事件帧。
 *
 * ## 架构
 *
 * 上游调用状态机统一在 `retry-executor.ts`。这里只做三件事：
 *   1. 为三个公共方法（callApi / callApiStream / callMcp）各自构造一个
 *      `RetryableRequest`；按操作固定的部分在 `operation-request.ts`。
 *   2. 补随请求变化的头(会话模式、profileArn)。
 *   3. 把 profileArn 与会话模式写进请求体,或整个换成 CreateResponse 的形态。
 * 请求以对象传进来,每个 attempt 只序列化一次、不再解析回来(大请求的 JSON 来回是主要开销)。
 */

import https from 'node:https';
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import { v4 as uuidv4 } from 'uuid';

import { getKiroClientProfile } from './client-profile.js';
import { normalizeCreateResponseError } from './create-response/errors.js';
import { toCreateResponseRequest } from './create-response/request.js';
import { FeatureConfigService } from './feature-config.js';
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
import type { SingleTokenManager } from './token-manager.js';
import { orderMembers, WIRE_MEMBERS } from './wire-order.js';

/**
 * 上游连接池参数 —— **唯一**构造点，与 `Config.upstreamMaxSockets` 同源。
 *
 * `maxFreeSockets` 跟着 `maxSockets` 走、不写死一个更小的值：一个**更低**的 free
 * 上限是唯一会主动关掉已建好热连接的机制，高峰过后被关掉的连接下一波要重做 TLS
 * 握手。（也不能省略：Node 默认 256，`maxSockets` 超过它就会又变成隐式截断。）
 */
export function buildUpstreamAgentOptions(maxSockets: number): https.AgentOptions {
  return { keepAlive: true, maxSockets, maxFreeSockets: maxSockets };
}

/** KAS 拉功能开关的超时。 */
const FEATURE_CONFIG_TIMEOUT_MS = 5_000;

/**
 * Kiro API Provider —— 与上游 Kiro / CodeWhisperer API 通信的核心组件。
 */
export class KiroProvider {
  private tokenManager: SingleTokenManager;
  /** 共享 HTTP 客户端 */
  private client: AxiosInstance;
  /** 上游调用状态机 —— 三个公共方法都走这一个实例 */
  private executor: RetryExecutor;
  /** 上游按账号下发的功能开关,决定对话走哪条 API、报哪个会话模式 */
  private features: FeatureConfigService;

  constructor(tokenManager: SingleTokenManager) {
    this.tokenManager = tokenManager;
    const httpsAgent = new https.Agent(
      buildUpstreamAgentOptions(tokenManager.config().upstreamMaxSockets),
    );
    this.client = axios.create({ timeout: 720_000, httpsAgent });
    this.executor = new RetryExecutor(tokenManager, this.client);
    this.features = new FeatureConfigService(() => this.fetchFeatureConfiguration());
  }

  /** host header（按凭据 region 动态构造） */
  private buildHost(credentials: KiroCredentials): string {
    return `runtime.${credentialEffectiveApiRegion(credentials, this.tokenManager.config())}.kiro.dev`;
  }

  // ========================================================================
  // 公开方法
  // ========================================================================

  /** 发送非流式 API 请求（响应体是 arraybuffer）。 */
  async callApi(request: KiroRequest): Promise<AxiosResponse> {
    return this.executor.execute(await this.buildMainApiRequest(request, false));
  }

  /**
   * 发送流式 API 请求（响应体是 AsyncIterable<Buffer>）。`signal` 用于客户端断连时
   * 主动取消 in-flight 请求，让 Kiro 停止生成、停止计费（见
   * `Config.abortUpstreamOnDisconnect`）。默认 undefined = 不可取消。
   */
  async callApiStream(request: KiroRequest, signal?: AbortSignal): Promise<AxiosResponse> {
    return this.executor.execute(await this.buildMainApiRequest(request, true, signal));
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
    const profileMode = getKiroClientProfile().kas.body.agentMode;
    const mainMode = routing.mainAgentMode ?? profileMode;
    const operation = routing.createResponse ? 'createResponse' : 'generateAssistantResponse';
    const drain = isStream ? drainStreamBody : drainBufferBody;
    const common = {
      label: isStream ? 'Stream' : 'Non-stream',
      body: withMainMode(toWireKiroRequest(request), profileMode, mainMode),
      operation,
      buildHost: (c: KiroCredentials) => this.buildHost(c),
      axiosConfig: {
        responseType: isStream ? ('stream' as const) : ('arraybuffer' as const),
        // 客户端断连时主动取消 in-flight 请求（经 retry-executor 的 `...axiosConfig`
        // 透传给 `client.post`）。`undefined` 被 axios 视为「无 signal」= 不可取消，
        // 故直接透传无需条件包裹。省 credit，见 Config.abortUpstreamOnDisconnect。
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
    const { credentials, token } = await this.tokenManager.acquireContext();
    const profile = getKiroClientProfile();
    const { url, headers, transport } = operationRequest(
      'getFeatureConfiguration',
      this.buildHost(credentials),
      token,
    );
    applyRetryHeaders(headers, uuidv4(), 1, RETRY_HEADERS.getFeatureConfiguration);
    const body = withProfileArn(
      { origin: profile.kas.body.origin, version: profile.kiroCliVersion },
      credentials.profileArn,
      WIRE_MEMBERS.getFeatureConfiguration,
    );
    const response = await this.client.post(url, JSON.stringify(body), {
      headers,
      timeout: FEATURE_CONFIG_TIMEOUT_MS,
      validateStatus: () => true,
      transport,
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    return response.data;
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

/** 主会话的 agentMode 换成当前生效的模式;subagent 的 agentMode 是它自己的,不动。 */
function withMainMode(
  req: WireKiroRequest,
  profileMode: string,
  mainMode: string,
): WireKiroRequest {
  return req.agentMode === profileMode ? { ...req, agentMode: mainMode } : req;
}
