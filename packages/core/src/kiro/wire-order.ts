/**
 * 上游请求的「顺序」:头的先后与大小写、body 的键序。HTTP/1.1 明文可见,而 axios / 对象字面量给出的
 * 顺序与 kiro-cli 不同。
 *
 * - 头:顺序与写法取 fixture 的 `requests.<操作>.headerOrder`(抓包的 rawHeaders)。axios 会自己合并、
 *   规范化头,只有交给 Node 之前的最后一步改得动,所以做成 `transport`。
 * - body:KAS 的 SDK 按 schema 成员顺序序列化,不按对象的书写顺序。成员表见 `WIRE_MEMBERS`。
 */

import http from 'node:http';
import https from 'node:https';

/** 按 `order` 排列并改用其中的大小写;`order` 里没有的头保持原样、排在最后。 */
export function orderHeaders<T>(
  headers: Record<string, T>,
  order: readonly string[],
): Record<string, T> {
  const rest = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), [k, v] as const]));
  const out: Record<string, T> = {};
  for (const name of order) {
    const hit = rest.get(name.toLowerCase());
    if (!hit) continue;
    out[name] = hit[1];
    rest.delete(name.toLowerCase());
  }
  for (const [name, value] of rest.values()) out[name] = value;
  return out;
}

type RequestOptions = https.RequestOptions & { headers: Record<string, string> };

/**
 * axios 的 `transport`:发出前重排头。没有 `headerOrder`(内置快照,或 profile 没录头序)时返回 undefined =
 * axios 默认行为。自带 transport 时 axios 不跟随重定向,上游也不该有重定向。
 *
 * 抓包里没有 `Connection` 的操作(Rust 外壳发的 GetUsageLimits、OIDC 刷新)不发这个头:头里没给时 Node
 * 会自己补 `Connection: keep-alive`,`removeHeader` 是唯一不让它补的办法(代价是这条连接用完即关,线上看不出)。
 */
export function wireTransport(headerOrder: readonly string[] | undefined) {
  if (!headerOrder) return undefined;
  const sendsConnection = headerOrder.some((name) => name.toLowerCase() === 'connection');
  return {
    request(options: RequestOptions, onResponse: (res: http.IncomingMessage) => void) {
      const { request } = options.protocol === 'http:' ? http : https;
      const req = request(
        { ...options, headers: orderHeaders(options.headers, headerOrder) },
        onResponse,
      );
      if (!sendsConnection) req.removeHeader('connection');
      return req;
    },
  };
}

/** kiro-cli KAS 内嵌 SDK 的 schema 成员顺序(只列网关会发的成员)。 */
export const WIRE_MEMBERS = {
  generateAssistantResponse: [
    'conversationState',
    'profileArn',
    'agentMode',
    'additionalModelRequestFields',
  ],
  conversationState: [
    'currentMessage',
    'chatTriggerType',
    'conversationId',
    'history',
    'agentContinuationId',
    'agentTaskType',
    'rootConversationId',
  ],
  userInputMessage: ['content', 'userInputMessageContext', 'origin', 'images', 'modelId'],
  userInputMessageContext: ['toolResults', 'tools'],
  assistantResponseMessage: ['content', 'toolUses', 'reasoningContent'],
  toolSpecification: ['inputSchema', 'name', 'description'],
  invokeMcp: ['id', 'method', 'profileArn', 'jsonrpc', 'params'],
  getFeatureConfiguration: ['origin', 'version', 'profileArn'],
  listAvailableModels: ['origin', 'nextToken', 'profileArn'],
  getUsageLimitsKas: ['profileArn', 'origin'],
  getProfile: ['profileArn'],
  /** OIDC 刷新(Rust SDK,按成员名字母序) */
  createToken: ['clientId', 'clientSecret', 'grantType', 'refreshToken'],
} as const;

/** 浅拷贝并按 `order` 排键;`order` 里没有的键排在最后。 */
export function orderMembers<T extends object>(obj: T, order: readonly string[]): T {
  const src = obj as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of order) if (key in src) out[key] = src[key];
  for (const key of Object.keys(src)) if (!(key in out)) out[key] = src[key];
  return out as T;
}
