import { getLogger } from '../../../shared/logger.js';
import type { Frame } from '../../parser/frame.js';

export type EventType =
  | 'AssistantResponse'
  | 'ToolUse'
  | 'Metering'
  | 'ContextUsage'
  | 'ReasoningContent'
  | 'Metadata'
  | 'Unknown';

export function parseEventType(s: string): EventType {
  switch (s) {
    case 'assistantResponseEvent':
      return 'AssistantResponse';
    case 'toolUseEvent':
      return 'ToolUse';
    case 'meteringEvent':
      return 'Metering';
    case 'contextUsageEvent':
      return 'ContextUsage';
    case 'reasoningContentEvent':
      return 'ReasoningContent';
    case 'metadataEvent':
      return 'Metadata';
    default:
      return 'Unknown';
  }
}

export function eventFromFrame(frame: Frame): Event {
  const messageType = frame.messageType() ?? 'event';

  switch (messageType) {
    case 'event':
      return parseEvent(frame);
    case 'error':
      return parseError(frame);
    case 'exception':
      return parseException(frame);
    default:
      throw new Error(`Invalid message type: ${messageType}`);
  }
}

/** Known events consume object fields; unknown events remain opaque below. */
function eventPayload(frame: Frame): Record<string, unknown> {
  const payload = frame.payloadAsJson<unknown>();
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid event payload: expected an object');
  }
  return payload as Record<string, unknown>;
}

/** Preserve absent/null defaults, but never coerce a populated wire field. */
function optionalString(payload: Record<string, unknown>, field: string): string | undefined {
  const value = payload[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`Invalid event field: ${field} must be a string`);
  return value;
}

function optionalNumber(payload: Record<string, unknown>, field: string): number | undefined {
  const value = payload[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid event field: ${field} must be a finite number`);
  }
  return value;
}

function parseEvent(frame: Frame): Event {
  const eventTypeStr = frame.eventType() ?? 'unknown';
  const eventType = parseEventType(eventTypeStr);

  switch (eventType) {
    case 'AssistantResponse': {
      const payload = eventPayload(frame);
      return {
        kind: 'AssistantResponse',
        content: optionalString(payload, 'content') ?? '',
      };
    }
    case 'ToolUse': {
      const payload = eventPayload(frame);
      // Validate wire types: a string "false" is truthy and would release unfinished input
      // as an executable call; an object input would join as "[object Object]".
      if (
        typeof payload?.name !== 'string' ||
        !payload.name.trim() ||
        typeof payload.toolUseId !== 'string' ||
        !payload.toolUseId.trim() ||
        (payload.input !== undefined && typeof payload.input !== 'string') ||
        (payload.stop !== undefined && typeof payload.stop !== 'boolean')
      ) {
        throw new Error('Invalid toolUseEvent fields');
      }
      return {
        kind: 'ToolUse',
        name: payload.name,
        toolUseId: payload.toolUseId,
        input: payload.input ?? '',
        isComplete: payload.stop ?? false,
      };
    }
    case 'Metering': {
      const raw = eventPayload(frame);
      getLogger().debug({ msg: 'raw meteringEvent payload', metering_raw: raw });
      return {
        ...raw,
        kind: 'Metering' as const,
        unit: optionalString(raw, 'unit') ?? '',
        unitPlural: optionalString(raw, 'unitPlural') ?? '',
        usage: optionalNumber(raw, 'usage') ?? 0,
      };
    }
    case 'ContextUsage': {
      const payload = eventPayload(frame);
      return {
        kind: 'ContextUsage',
        contextUsagePercentage: optionalNumber(payload, 'contextUsagePercentage') ?? 0,
      };
    }
    case 'ReasoningContent': {
      // 原生 reasoning event,payload 两支:
      //   - { "text", "signature"? }:Claude 明文推理,对应 Anthropic 的 thinking_delta / signature_delta;
      //     GPT / ergo 同形,但文本只是占位 `...`,推理在签名密文里。
      //   - { "redactedContent" }:与请求侧 `ReasoningContent` 同形;CreateResponse 的 `encrypted_content`
      //     按同一形态解码(`create-response/sse-decoder.ts`)。
      //   GPT / ergo 推理不作 thinking 展示,由 stream/opaque-reasoning.ts 原样保留供回传。
      const payload = eventPayload(frame);
      return {
        kind: 'ReasoningContent',
        text: optionalString(payload, 'text') ?? '',
        signature: optionalString(payload, 'signature'),
        redactedContent: optionalString(payload, 'redactedContent'),
      };
    }
    case 'Metadata': {
      // 上游**正常收尾**的标记帧。352 条真实响应(Claude + GPT,流式 / 工具 / 纯文本)的帧审计:
      // 351 条以 metadataEvent → contextUsageEvent → meteringEvent 收尾,唯一缺它的是 reasoning
      // 中途干净 EOF。消费方只取「出现过」判「说完了 / 说到一半断了」;`stopReason` 不可信:
      // 带工具调用的响应里同样报 END_TURN(124/325),终态由网关自行推断。
      const payload = eventPayload(frame);
      return { kind: 'Metadata', stopReason: optionalString(payload, 'stopReason') };
    }
    case 'Unknown':
      return {
        kind: 'Unknown',
        eventType: eventTypeStr,
        payload: frame.payload,
      };
  }
}

function parseError(frame: Frame): Event {
  const errorCode = frame.headers.errorCode() ?? 'UnknownError';
  const errorMessage = frame.payloadAsStr();
  return { kind: 'Error', errorCode, errorMessage };
}

function parseException(frame: Frame): Event {
  const exceptionType = frame.headers.exceptionType() ?? 'UnknownException';
  const message = frame.payloadAsStr();
  return { kind: 'Exception', exceptionType, message };
}

/**
 * Metering event payload (minus `kind`). 上游可能新增字段（计费层级、费率等），
 * index signature 让它们透传到下游。
 */
export interface KiroMeteringData {
  unit: string;
  unitPlural: string;
  usage: number;
  [key: string]: unknown;
}

export type Event =
  | { kind: 'AssistantResponse'; content: string }
  | { kind: 'ToolUse'; name: string; toolUseId: string; input: string; isComplete: boolean }
  | ({ kind: 'Metering' } & KiroMeteringData)
  | { kind: 'ContextUsage'; contextUsagePercentage: number }
  | {
      kind: 'ReasoningContent';
      text: string;
      signature: string | undefined;
      /** 加密的推理 blob(联合类型的另一支,见 `parseEvent` 的 ReasoningContent 分支);明文推理不带。 */
      redactedContent?: string;
    }
  | { kind: 'Metadata'; stopReason: string | undefined }
  | { kind: 'Unknown'; eventType: string; payload: Buffer }
  | { kind: 'Error'; errorCode: string; errorMessage: string }
  | { kind: 'Exception'; exceptionType: string; message: string };
