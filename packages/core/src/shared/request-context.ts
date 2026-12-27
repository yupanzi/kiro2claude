/** 请求级上下文:AsyncLocalStorage 传递 reqId / 起始时间,由 Fastify onRequest hook 初始化。 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export interface RequestContext {
  /** 8 字符 hex 请求关联 ID */
  reqId: string;
  /** 请求到达时刻 (Date.now()) */
  startTime: number;
  /**
   * 置 true 时 usage 跳过 plugin 注入的扩展(`kiro_metering` / `kiro_derived`)。
   * 由 `/api/*` 镜像作用域的 preHandler 设置,免得开关穿进 build 链路;默认 undefined = 完整 wire。
   */
  stripPluginUsage?: boolean;
}

export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/** 获取当前请求上下文；启动代码 / 测试中返回 undefined */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/** 生成 8 字符 hex 请求 ID（4 字节随机数） */
export function generateReqId(): string {
  return crypto.randomBytes(4).toString('hex');
}
