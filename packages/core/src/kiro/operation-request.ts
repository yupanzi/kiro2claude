/**
 * 一个上游操作除 body 外的全部发送参数。按操作固定的东西(路径、静态头、头序、带哪几个重试头)都从
 * 这里取,调用点只给 host / token:调用点自己拼时漏掉头序或重试头不会报错,只会悄悄发出一份没有
 * 真实客户端发过的请求。
 */

import {
  getKiroClientProfile,
  renderRequestHeaders,
  type UpstreamOperation,
} from './client-profile.js';
import { wireTransport } from './wire-order.js';

/** 与默认形态(GAR:两组重试头都发)不同的地方。 */
export interface RetryHeaderOptions {
  /** 声明给上游的最大 attempt 数。默认 `KIRO_MAX_ATTEMPTS`。 */
  maxAttempts?: number;
  /**
   * 是否发 `x-amzn-kiro-attempt`。默认发。这是 Kiro 自定义头,只在**抓到过**的端点上发:
   * 没有抓包证据就加,等于凭空改变客户端画像。
   */
  kiroAttemptHeader?: boolean;
  /** 是否发 AWS SDK 的 `amz-sdk-*`。默认发;CreateResponse 不经 AWS SDK,KAS 不发。 */
  sdkHeaders?: boolean;
}

/** 各操作带哪几个重试头(照抓包);与 fixture 的 `headerOrder` 一致由 `wire-order.test.ts` 钉住。 */
export const RETRY_HEADERS: Readonly<Record<UpstreamOperation, RetryHeaderOptions>> = {
  generateAssistantResponse: {},
  createResponse: { sdkHeaders: false },
  invokeMcp: { kiroAttemptHeader: false },
  getFeatureConfiguration: { kiroAttemptHeader: false, maxAttempts: 1 },
  listAvailableModels: { kiroAttemptHeader: false },
  getUsageLimits: { kiroAttemptHeader: false },
  // kiro-cli 的 `/usage` 命令发 `max=3`;KAS 启动时后台那条是 `max=1`,网关照命令那条
  getUsageLimitsKas: { kiroAttemptHeader: false },
  getProfile: { kiroAttemptHeader: false, maxAttempts: 2 },
};

/**
 * KAS 不发 `accept` / `accept-encoding`;axios 会自动补这两个头,显式置 `false` 让它不发
 * (AxiosHeaders 序列化时跳过 false 值,也不会被默认值覆盖)。profile 里有的操作以 profile 为准。
 */
const SUPPRESS_AXIOS_DEFAULTS = { accept: false, 'accept-encoding': false } as const;

export interface OperationRequest {
  url: string;
  /** 静态头 + host + Authorization。重试头不在这里,见 `applyRetryHeaders`。 */
  headers: Record<string, string | false>;
  /** axios `transport`:按抓包的先后与大小写发头 */
  transport: ReturnType<typeof wireTransport>;
}

export function operationRequest(
  operation: UpstreamOperation,
  host: string,
  token: string,
): OperationRequest {
  const profile = getKiroClientProfile();
  const { urlPath, headerOrder } = profile.requests[operation];
  return {
    url: `https://${host}${urlPath}`,
    headers: {
      ...SUPPRESS_AXIOS_DEFAULTS,
      ...renderRequestHeaders(profile, operation),
      host,
      Authorization: `Bearer ${token}`,
    },
    transport: wireTransport(headerOrder),
  };
}
