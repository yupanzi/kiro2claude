/**
 * 上游响应解码器的共同接口与选择点。两条对话 API 的响应形态不同(GAR = AWS Event Stream 二进制帧,
 * CreateResponse = SSE),解出来的都是 Kiro 事件帧。按响应的 `content-type` 选,不看请求走了哪条路。
 */

import { CreateResponseSseDecoder } from '../create-response/sse-decoder.js';
import { EventStreamDecoder } from './decoder.js';
import type { ParseException } from './error.js';
import type { Frame } from './frame.js';

export type DecodeResult = { frame: Frame } | { error: ParseException };

export interface UpstreamDecoder {
  /** 喂入一段响应体;缓冲超限时抛 `ParseException`。 */
  feed(data: Buffer | Uint8Array): void;
  /** 取出目前能解出的全部帧;损坏处以 `error` 项交出。 */
  drainAll(): DecodeResult[];
  /** 响应体正常结束后调用:曾经损坏或残留半帧则抛错。 */
  assertComplete(): void;
}

/** `response` 只用到响应头;测试替身与异常响应可能没有头,按 AWS Event Stream 处理。 */
export function createUpstreamDecoder(response: { headers?: unknown }): UpstreamDecoder {
  const contentType = (response.headers as Record<string, unknown> | undefined)?.['content-type'];
  return typeof contentType === 'string' &&
    contentType.toLowerCase().startsWith('text/event-stream')
    ? new CreateResponseSseDecoder()
    : new EventStreamDecoder();
}
