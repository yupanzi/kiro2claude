/**
 * CreateResponse 的 SSE 响应 → 与 GAR 同形的 Kiro 事件帧。
 *
 * 对外接口与 `EventStreamDecoder` 一致(`UpstreamDecoder`),下游的 `eventFromFrame` / `StreamContext` /
 * `reduceKiroResponse` 不知道走的是哪条 API。事件映射同 KAS 0.66.168,终态与损坏语义沿用网关的红线:
 *
 *   - 正常收尾 `response.completed` → metadataEvent → contextUsageEvent → meteringEvent(GAR 的顺序);
 *     没有它就结束的流不产生 metadataEvent,由既有的「帧边界 EOF」规则判为未完成。
 *   - `response.incomplete`:`max_output_tokens` → `ContentLengthExceededException`(GAR 的写法,
 *     消费方据此判 `max_tokens`);其余原因按 stopReason 放进 metadataEvent。
 *   - 工具调用只在拿到完整 item(`output_item.done` 且 status 不是 incomplete,或整条响应 completed)
 *     时才发 `stop:true`——`function_call_arguments.done` 之后 item 仍可能标为 incomplete,提前放行
 *     就会把残缺调用交给客户端。
 *   - GPT / ergo 的推理 item 是「占位文本 `...` + 签名」:合成一帧发出,与 GAR 同形。签名帧是不透明的、
 *     不带签名的文本是可展示的,拆成两帧消费方就分不清。
 *   - 读不懂的 data 行、残留半行是损坏的响应,以 error 交出,不静默跳过。
 */

import { ParseException } from '../parser/error.js';
import { Frame, MAX_MESSAGE_SIZE } from '../parser/frame.js';
import { Headers } from '../parser/header.js';
import type { DecodeResult, UpstreamDecoder } from '../parser/upstream-decoder.js';
import { streamErrorToException } from './errors.js';

const LF = 0x0a;

/** 上游给不可见推理的占位文本。 */
const OPAQUE_REASONING_TEXT = '...';

/** 只描述进度、不携带新内容的事件。未列出的陌生事件以 Unknown 帧交出,进诊断日志。 */
const PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  'kiro:keep_alive',
  'kiro:code_reference.added',
  'response.created',
  'response.in_progress',
  'response.queued',
  'response.content_part.added',
  'response.content_part.done',
  'response.output_text.done',
  'response.reasoning_part.added',
  'response.reasoning_part.done',
  'response.reasoning_text.done',
  'response.reasoning.done',
  'response.function_call_arguments.done',
]);

interface SseItem {
  id?: unknown;
  type?: unknown;
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
  status?: unknown;
  encrypted_content?: unknown;
}

interface SsePayload {
  type?: unknown;
  delta?: unknown;
  refusal?: unknown;
  output_index?: unknown;
  item_id?: unknown;
  item?: SseItem;
  error?: unknown;
  response?: {
    status?: unknown;
    error?: unknown;
    incomplete_details?: { reason?: unknown } | null;
    usage?: Record<string, unknown> | null;
  };
}

interface OpenToolCall {
  toolUseId: string;
  name: string;
  /** 已经发出的参数字节 */
  sent: string;
}

export class CreateResponseSseDecoder implements UpstreamDecoder {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private results: DecodeResult[] = [];
  private firstError: ParseException | undefined;
  /** 键是 `output_index`;并行工具调用的参数增量靠它归属。 */
  private readonly openTools = new Map<unknown, OpenToolCall>();
  /** 收到了占位文本、还没等到它的签名 */
  private holdingPlaceholder = false;
  private sawRefusalDelta = false;

  feed(data: Buffer | Uint8Array): void {
    let chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let nl = chunk.indexOf(LF); nl >= 0; nl = chunk.indexOf(LF)) {
      // 按字节切行再解码:多字节字符可能跨 chunk,但不会跨行
      const line = Buffer.concat([...this.pending, chunk.subarray(0, nl)]).toString('utf-8');
      this.pending = [];
      this.pendingBytes = 0;
      chunk = chunk.subarray(nl + 1);
      this.decodeLine(line.replace(/\r$/, ''));
    }
    if (chunk.length === 0) return;
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    // 没有换行的坏流不能无限缓冲;单行上限与 GAR 的单帧上限相同
    if (this.pendingBytes > MAX_MESSAGE_SIZE) {
      const error = new ParseException({
        type: 'BufferOverflow',
        size: this.pendingBytes,
        max: MAX_MESSAGE_SIZE,
      });
      this.firstError ??= error;
      this.pending = [];
      this.pendingBytes = 0;
      throw error;
    }
  }

  drainAll(): DecodeResult[] {
    const out = this.results;
    this.results = [];
    return out;
  }

  assertComplete(): void {
    if (this.firstError) throw this.firstError;
    if (Buffer.concat(this.pending).toString('utf-8').trim() === '') return;
    throw new ParseException({
      type: 'Incomplete',
      needed: this.pendingBytes + 1,
      available: this.pendingBytes,
    });
  }

  private decodeLine(line: string): void {
    try {
      this.handleLine(line);
    } catch (cause) {
      const error = new ParseException({
        type: 'PayloadDeserialize',
        cause: cause instanceof Error ? cause : new Error(String(cause)),
      });
      this.firstError ??= error;
      this.results.push({ error });
    }
  }

  private handleLine(line: string): void {
    // `event:` 行与 data 里的 type 重复;注释行、空行是 SSE 分隔符
    if (!line.startsWith('data:')) return;
    const text = line.slice(5).trim();
    if (text === '' || text === '[DONE]') return;
    const payload = JSON.parse(text) as SsePayload | null;
    if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
      throw new Error('SSE data is not a typed event object');
    }
    this.handleEvent(payload.type, payload, text);
  }

  private handleEvent(type: string, p: SsePayload, raw: string): void {
    if (PROGRESS_EVENTS.has(type)) return;
    if (type === 'response.reasoning_text.delta' || type === 'response.reasoning.delta') {
      this.handleReasoningDelta(requireString(p.delta, type));
      return;
    }
    if (type === 'response.output_item.done' && p.item?.type === 'reasoning') {
      this.finishReasoning(p.item);
      return;
    }
    this.flushHeldReasoning();

    switch (type) {
      case 'response.output_text.delta':
        this.emit('assistantResponseEvent', { content: requireString(p.delta, type) });
        return;
      case 'response.refusal.delta':
        this.sawRefusalDelta = true;
        this.emit('assistantResponseEvent', { content: requireString(p.delta, type) });
        return;
      case 'response.refusal.done':
        if (!this.sawRefusalDelta && typeof p.refusal === 'string') {
          this.emit('assistantResponseEvent', { content: p.refusal });
        }
        return;
      case 'response.output_item.added':
        if (p.item?.type === 'function_call') this.openTool(p.output_index, p.item);
        return;
      case 'response.function_call_arguments.delta': {
        const call = this.openTools.get(p.output_index);
        if (!call) throw new Error('function call arguments for an unannounced item');
        this.sendToolInput(call, requireString(p.delta, type));
        return;
      }
      case 'response.output_item.done':
        if (p.item?.type === 'function_call') this.finishTool(p.output_index, p.item);
        return;
      case 'response.completed':
      case 'response.incomplete':
        this.finishResponse(type, p.response);
        return;
      case 'response.failed':
        this.emitException(p.response?.error, p.response?.usage);
        return;
      case 'error':
        this.emitException(p.error ?? p, undefined);
        return;
      default:
        this.emitRaw(type, raw);
    }
  }

  private handleReasoningDelta(delta: string): void {
    if (!this.holdingPlaceholder && delta === OPAQUE_REASONING_TEXT) {
      this.holdingPlaceholder = true;
      return;
    }
    this.flushHeldReasoning();
    this.emit('reasoningContentEvent', { text: delta });
  }

  private finishReasoning(item: SseItem): void {
    const reasoning = decodeUpstreamReasoning(item.encrypted_content);
    if (reasoning) {
      const text = this.holdingPlaceholder && 'signature' in reasoning;
      this.holdingPlaceholder = false;
      this.emit('reasoningContentEvent', {
        ...(text ? { text: OPAQUE_REASONING_TEXT } : {}),
        ...reasoning,
      });
    }
    this.flushHeldReasoning();
  }

  private flushHeldReasoning(): void {
    if (!this.holdingPlaceholder) return;
    this.holdingPlaceholder = false;
    this.emit('reasoningContentEvent', { text: OPAQUE_REASONING_TEXT });
  }

  private openTool(index: unknown, item: SseItem): void {
    const toolUseId = item.call_id ?? item.id;
    if (typeof toolUseId !== 'string' || typeof item.name !== 'string') {
      throw new Error('function call item without call_id / name');
    }
    const call: OpenToolCall = { toolUseId, name: item.name, sent: '' };
    this.openTools.set(index, call);
    this.sendToolInput(call, typeof item.arguments === 'string' ? item.arguments : '');
  }

  private finishTool(index: unknown, item: SseItem): void {
    if (!this.openTools.has(index)) this.openTool(index, { ...item, arguments: '' });
    const call = this.openTools.get(index) as OpenToolCall;
    const full = typeof item.arguments === 'string' ? item.arguments : call.sent;
    if (call.sent === '' && full !== '') {
      this.sendToolInput(call, full);
    } else if (full !== call.sent && item.status !== 'incomplete') {
      throw new Error('function call arguments disagree with the streamed deltas');
    }
    this.openTools.delete(index);
    if (item.status !== 'incomplete') this.stopTool(call);
  }

  private sendToolInput(call: OpenToolCall, input: string): void {
    call.sent += input;
    this.emit('toolUseEvent', {
      name: call.name,
      toolUseId: call.toolUseId,
      input,
      stop: false,
    });
  }

  private stopTool(call: OpenToolCall): void {
    this.emit('toolUseEvent', {
      name: call.name,
      toolUseId: call.toolUseId,
      input: '',
      stop: true,
    });
  }

  private finishResponse(type: string, response: SsePayload['response']): void {
    const incomplete = type === 'response.incomplete' || response?.status === 'incomplete';
    const reason = response?.incomplete_details?.reason;
    if (incomplete && reason === 'max_output_tokens') {
      this.emitUsage(response?.usage);
      this.emitFrame('exception', ':exception-type', 'ContentLengthExceededException', '{}');
      return;
    }
    if (!incomplete) {
      for (const call of this.openTools.values()) this.stopTool(call);
      this.openTools.clear();
    }
    this.emit('metadataEvent', {
      stopReason: incomplete && reason === 'content_filter' ? 'CONTENT_FILTERED' : 'END_TURN',
    });
    this.emitUsage(response?.usage);
  }

  private emitException(error: unknown, usage: Record<string, unknown> | null | undefined): void {
    this.emitUsage(usage);
    const { exceptionType, payload } = streamErrorToException(error);
    this.emitFrame('exception', ':exception-type', exceptionType, payload);
  }

  private emitUsage(usage: Record<string, unknown> | null | undefined): void {
    const percentage = usage?.['kiro:context_usage_percentage'];
    if (typeof percentage === 'number') {
      this.emit('contextUsageEvent', { contextUsagePercentage: percentage });
    }
    const credits = usage?.['kiro:credits'] as
      | { value?: unknown; unit?: unknown; unit_plural?: unknown }
      | undefined;
    if (typeof credits?.value === 'number') {
      this.emit('meteringEvent', {
        unit: credits.unit,
        unitPlural: credits.unit_plural,
        usage: credits.value,
      });
    }
  }

  private emit(eventType: string, payload: Record<string, unknown>): void {
    this.emitRaw(eventType, JSON.stringify(payload));
  }

  private emitRaw(eventType: string, payload: string): void {
    this.emitFrame('event', ':event-type', eventType, payload);
  }

  private emitFrame(messageType: string, header: string, value: string, payload: string): void {
    const headers = new Headers();
    headers.insert(':message-type', { kind: 'String', value: messageType });
    headers.insert(header, { kind: 'String', value });
    this.results.push({ frame: new Frame(headers, Buffer.from(payload, 'utf-8')) });
  }
}

function requireString(value: unknown, type: string): string {
  if (typeof value !== 'string') throw new Error(`${type} without a string delta`);
  return value;
}

/** `encrypted_content`(编法见 `request.ts` 的 `assistantItems`)→ reasoningContentEvent 的签名字段。 */
function decodeUpstreamReasoning(
  encrypted: unknown,
): { signature: string } | { redactedContent: string } | undefined {
  if (typeof encrypted !== 'string' || encrypted === '') return undefined;
  let value: { reasoningText?: { signature?: unknown }; redactedContent?: unknown } | null;
  try {
    value = JSON.parse(encrypted);
  } catch {
    return undefined;
  }
  if (typeof value?.redactedContent === 'string' && value.redactedContent) {
    return { redactedContent: value.redactedContent };
  }
  const signature = value?.reasoningText?.signature;
  return typeof signature === 'string' && signature ? { signature } : undefined;
}
