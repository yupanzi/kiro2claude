/**
 * SSE stream processing module
 *
 * Implements Kiro -> Claude streaming response conversion and SSE state management.
 */

import { v4 as uuidv4 } from 'uuid';
import type { Event, KiroMeteringData } from '../kiro/model/events/base.js';
import { type HookBus, UsageFinishEventImpl } from '../plugin-host/index.js';
import { getLogger } from '../shared/logger.js';
import { getRequestContext } from '../shared/request-context.js';
import { mapModel, resolveContextUsage } from './converter.js';
import { OpaqueReasoningAccumulator, redactedThinkingBlock } from './stream/opaque-reasoning.js';
import {
  type DetectorItem,
  ToolCallTextDetector,
  type ToolTextRegistry,
} from './tool-call-text.js';
import { parseCompletedToolInput, ToolUseSequence } from './tool-use-sequence.js';

// ============================================================================
// Claude usage wire format
// ============================================================================

/**
 * Wire-level usage payload. Standard Anthropic fields are first-class
 * properties; plugins may inject additional namespaced fields via the
 * `addExtension` hook or override standard fields via `overrideStandardField`.
 */
export interface ClaudeUsagePayload {
  input_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens: number;
  // Plugins are free to inject namespaced extension fields (e.g. `kiro_metering`,
  // `kiro_derived`). Core never references these by name.
  [key: string]: unknown;
}

/**
 * 本次请求应上 wire 的 plugin usage 扩展(`addExtension` 注入的 `kiro_metering` / `kiro_derived` 等)。
 *
 * 去泄漏镜像端点(`/api/claude/v1`、`/api/openai/v1`)的请求级标记 `stripPluginUsage`(经 ALS)置位时
 * 返回 `undefined`:只留标准字段、剥掉 `kiro_*` 键;plugin hook 照常运行,只是扩展不上 wire。
 *
 * Claude 与 OpenAI 两协议共用,strip 语义只有一份。`overrideStandardField` 的覆写不经此路
 * (OpenAI 侧只取缓存命中,见 `resolveCacheReadTokens`)。
 */
/** plugin 注入的命名空间 usage 扩展（`addExtension` 通道）——`resolvePluginUsageExtensions` 的产物类型。 */
export type PluginUsageExtensions = ReadonlyMap<string, unknown>;

export function resolvePluginUsageExtensions(
  hookEvent: UsageFinishEventImpl | undefined,
): PluginUsageExtensions | undefined {
  if (!hookEvent || getRequestContext()?.stripPluginUsage) return undefined;
  return hookEvent.getExtensions();
}

/**
 * plugin 覆写的 `cache_read_input_tokens`(derived 由 credits 反演),无覆写为 0。OpenAI 两协议只取这一项
 * 映射成 `cached_tokens`;`input_tokens` 覆写不取,prompt_tokens 仍是总量(踩坑「OpenAI prompt_tokens」)。
 * 标准字段不带后端身份,`/api/*` 镜像同样保留。契约只保证覆写是有限数,这里夹到 `[0, promptTokens]`。
 */
export function resolveCacheReadTokens(
  hookEvent: UsageFinishEventImpl | undefined,
  promptTokens: number,
): number {
  const override = hookEvent?.getOverrides().get('cache_read_input_tokens') ?? 0;
  return Math.min(Math.max(override, 0), Math.max(promptTokens, 0));
}

/**
 * 把 plugin 扩展命名空间并入 usage 对象,Claude 与 OpenAI 的 usage builder 共用。`undefined`(镜像剥离态)
 * = 空操作。与 usage 已有字段同名的跳过:改标准字段只能走 `overrideStandardField`。
 */
export function mergeUsageExtensions(
  target: Record<string, unknown>,
  extensions: PluginUsageExtensions | undefined,
): void {
  if (!extensions) return;
  for (const [namespace, value] of extensions) {
    if (!Object.hasOwn(target, namespace)) target[namespace] = value;
  }
}

/**
 * Build the wire payload. Core writes the standard Anthropic fields based on
 * the metering raw data (if any) and the host's own counts, then merges
 * plugin-injected extensions and standard-field overrides on top.
 */
export function buildClaudeUsagePayload(args: {
  hookEvent: UsageFinishEventImpl;
  inputTokens: number;
  outputTokens: number;
}): ClaudeUsagePayload {
  const { hookEvent, inputTokens, outputTokens } = args;
  const overrides = hookEvent.getOverrides();

  const payload: ClaudeUsagePayload = {
    input_tokens: overrides.get('input_tokens') ?? inputTokens,
    output_tokens: overrides.get('output_tokens') ?? outputTokens,
    cache_creation_input_tokens: overrides.get('cache_creation_input_tokens') ?? 0,
    cache_read_input_tokens: overrides.get('cache_read_input_tokens') ?? 0,
  };

  // 标准字段 override 不新增 `kiro_*` 键,镜像端点也保留;扩展剥离见 resolvePluginUsageExtensions。
  mergeUsageExtensions(payload, resolvePluginUsageExtensions(hookEvent));

  return payload;
}

/**
 * 组装 usage-finish hook 事件——`kiro.*` 计费 meta 形状的唯一真相源,流式与两端非流式共用。
 *
 * `inputTokensFromUpstream`:上游 ContextUsage 是否还原出 input_tokens(决定 inputTokensSource)。
 * `eventCounts`:仅用于判定 `kiro.meteringMissing`(见 `isMeteringLost`)。
 * `kiro.pricedModel` 是 `mapModel` 后的上游 id(上游按它计费),`event.model` 是客户端原名:插件自己归一
 * 客户端名会让 `[1m]` / provider 前缀 / 大小写等 core 认得的写法落到未知模型。
 */
export function buildKiroUsageFinishEvent(args: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  inputTokensFromUpstream: boolean;
  kiroMetering: KiroMeteringData | undefined;
  eventCounts: Record<string, number>;
  logger: ReturnType<typeof getLogger>;
}): UsageFinishEventImpl {
  return new UsageFinishEventImpl({
    model: args.model,
    source: 'http-direct',
    inputTokensSource: args.inputTokensFromUpstream ? 'upstream-reported' : 'client-estimate',
    meta: {
      'kiro.inputTokens': args.inputTokens,
      'kiro.outputTokens': args.outputTokens,
      'kiro.creditsUsed': args.kiroMetering?.usage,
      'kiro.pricedModel': mapModel(args.model) ?? args.model,
      'kiro.upstreamRaw': args.kiroMetering,
      'kiro.meteringMissing': isMeteringLost(args.kiroMetering, args.eventCounts),
    },
    logger: args.logger,
  });
}

// ============================================================================
// SSE Event
// ============================================================================

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

export function createSseEvent(event: string, data: Record<string, unknown>): SseEvent {
  return { event, data };
}

/**
 * Anthropic's terminal in-band `error` SSE event, used once headers are on the wire. Shared by the
 * empty-stream fallback and the mid-stream upstream-error path. `message` must be neutral (leak rule).
 */
export function createSseErrorEvent(errorType: string, message: string): SseEvent {
  return createSseEvent('error', { type: 'error', error: { type: errorType, message } });
}

/**
 * Message for a 200 with zero content frames (silent failure), shared by both handlers as
 * `overloaded_error`. Neutral: names neither the backend nor the cause.
 */
export const EMPTY_UPSTREAM_RESPONSE_MESSAGE =
  'The service returned an empty response, please retry.';

/**
 * Message for a *deterministic* empty response: every attempt came back empty. The failure is tied
 * to the request content, so retrying is pointless; the only user-side remedy is changing the content.
 */
export const EMPTY_UPSTREAM_DETERMINISTIC_MESSAGE =
  'The service returned an empty response for this request repeatedly. ' +
  'This usually means some content in the conversation history cannot be processed — ' +
  'compact or trim the conversation and try again.';

/**
 * Client message for a *fatal* mid-stream upstream error → 502 `api_error`. Deliberately NO "please
 * retry": retrying a determinate error just burns credit. Neutral (leak rule); raw code is only logged.
 */
export const MIDSTREAM_UPSTREAM_ERROR_MESSAGE =
  'The service encountered an error while generating this response.';

/** Client message for a *transient* mid-stream upstream error → 503 `overloaded_error`, so the SDK retries. */
export const RETRYABLE_UPSTREAM_ERROR_MESSAGE =
  'The service is temporarily unavailable. Please retry.';

/**
 * *Transient* upstream error/exception codes → retryable 503/`overloaded_error`; everything else is
 * fatal. (`ContentLengthExceededException` is a benign max_tokens terminal, handled separately.)
 */
const RETRYABLE_UPSTREAM_ERROR_CODES = new Set([
  'ThrottlingException',
  'InternalServerException',
  'ServiceUnavailableException',
  'ServiceUnavailable',
  'InternalFailure',
]);

/**
 * 表示上游**已经开始生成**(因而很可能已经计费)的事件类型。`Metering` 是账单本身;
 * 其余三类是产出。`ContextUsage` / `Unknown` 不算 —— 它们不代表生成工作。
 */
const BILLABLE_WORK_EVENT_KINDS = [
  'AssistantResponse',
  'ToolUse',
  'ReasoningContent',
  'Metering',
] as const;

/**
 * 本次尝试里上游是否「开过工」(有已产生成本的迹象):判定 Error/Exception 帧是**确定性终止**
 * (已开工 → 重发只会再烧一遍)还是**瞬时拒绝**(零帧 → 重发几乎必然恢复,且无成本)。
 *
 * ★ **不能**用 `hasContent()` 代替:GPT 的 reasoning 不透明、不作为 thinking 产出(踩坑「GPT 完全相同上游」),
 * 烧掉数千帧 reasoning 的 GPT 流在 `hasContent()` 看来是空的,按它重试正好重发最贵的失败。判据必须落在
 * **上游发过什么帧**上。
 */
export function sawBillableWork(eventCounts: Record<string, number>): boolean {
  return BILLABLE_WORK_EVENT_KINDS.some((kind) => (eventCounts[kind] ?? 0) > 0);
}

/**
 * 「上游产出过真实内容吗」的**分项集合**,谓词由 `computeHasContent` 独占。做成类型:加一项时流式与
 * 非流式的调用点都编译不过。
 */
export interface ContentPresence {
  /** text 或 tool-input 字节到达过(流式看 `outputTokens`,非流式用「文本非空 or 收到过 tool-input 分片」)。 */
  sawOutputBytes: boolean;
  /** 出现过可 surface 的原生 reasoning 帧(text 或 signature)。纯 reasoning 流不算静默。 */
  thinkingExtracted: boolean;
  /** **完整**的 tool_use,哪怕 input 为空(无必填参数的工具模型会用 `{}` 调)。 */
  sawCompletedToolUse: boolean;
}

/**
 * 「上游到目前为止产出过真实内容吗?」——**唯一定义点**,流式与非流式共用;驱动 commit、判空(其否定)、
 * 截断 tool_use 的终态收窄。
 *
 * ★ 截断的 tool 帧三项都不置位 → 算空。**仅对「空壳帧」成立**:发过 input 分片的计入产出侧,两种截断形态
 * 由此分开(踩坑「截断 tool_use 必须阻止残缺调用到达客户端」)。
 *
 * ⚠ **别内联**:判空、commit 与终态是同一谓词的三面,多一处拼法,流式/非流式就可能对同一份上游字节给出
 * 不同 status。
 */
export function computeHasContent(p: ContentPresence): boolean {
  return p.sawOutputBytes || p.thinkingExtracted || p.sawCompletedToolUse;
}

/**
 * 上游**已扣费、网关却记不了账**:「开过工」但尾帧 Metering 没到。credit 只在流末尾那一帧,拿不到时
 * plugin-metering 因 `kiro.creditsUsed == null` 整笔跳过,累计用量系统性偏低。主因是断连后 drain grace
 * 到期、网关自己 destroy 了 socket(出现次数与 `sse upstream drain grace expired` 的 warn 数 1:1)。
 *
 * ★ 判据是 `sawBillableWork` 而**不是** `outputTokens > 0`:后者是产出侧代理,会漏掉 GPT 加密 reasoning
 * (见 sawBillableWork)。真·空流(上游零帧)没有 credit 可记,是正常的 `null` 而非漏账。
 *
 * **故意不拿 token 数估算 credit 顶上**:credit 公式是上游黑盒(含按模型的 multiplier),编一个数会把
 * 「accumulated vs limit」这条真账混成假账。
 *
 * 唯一定义点:plugin 读 `kiro.meteringMissing`,运维读六个终态日志点(claude/openai × 流式/非流式,外加两条
 * 非流式 mid-stream error 分支)的 `metering_lost`,两者同源(一个指标只有一个 owner);日志侧一律经
 * `buildMeteringLogFields` 展开,别手写。
 *
 * ★ 估算漏账规模前须知的两条口径偏差:
 * 1. **多报**:`KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT=true` 时每次断连都为真(断连点之前已烧的 credit
 *    同样没有 Metering 帧),基线不为零,统计时先按 `aborted` 分桶。
 * 2. **漏报**:判空路径(`silentFailure`)与空流重试不跑 usage-finish hook,重试还会换掉 StreamContext、
 *    丢弃已捕获的 `kiroMeteringRaw`;这类 Metering 帧其实到了,本判据返回 false。
 * 即本字段度量「有产出但没拿到 Metering 帧」,不是「有 credit 没记账」的全集;覆盖第 2 类需改 hook 触发时机。
 */
export function isMeteringLost(
  kiroMetering: KiroMeteringData | undefined,
  eventCounts: Record<string, number>,
): boolean {
  return kiroMetering === undefined && sawBillableWork(eventCounts);
}

/**
 * 终态日志 metering 字段对的唯一构造点。★ 两者**必须成对、读同一份 eventCounts 快照**:只有
 * `metering_lost` 查不到丢的是哪一笔,只有 `kiro_metering` 则 grep 不出漏账样本。
 *
 * 调用点与判据见 `isMeteringLost`。别扩成通用的 `buildTerminalLogFields`:六个点的数据源是三种形状
 * (StreamContext / reduced / 局部变量),只会逼每个调用点写适配。
 */
export function buildMeteringLogFields(
  kiroMetering: KiroMeteringData | undefined,
  eventCounts: Record<string, number>,
) {
  return {
    kiro_metering: kiroMetering,
    metering_lost: isMeteringLost(kiroMetering, eventCounts),
  };
}

/** A classified mid-stream upstream error awaiting downstream surfacing. */
export interface PendingUpstreamError {
  code: string;
  message: string;
  /** Transient → retryable 503; otherwise fatal 502. */
  retryable: boolean;
  /** Proven body corruption/read failure is never an empty-response retry. */
  bodyReadFailed: boolean;
}

/** Shared classification for proven body-read/decode failures in both reducers. */
export function streamReadError(error: unknown): PendingUpstreamError {
  return {
    code: 'StreamReadError',
    message: String(error),
    retryable: false,
    bodyReadFailed: true,
  };
}

/** Only an explicit rejection before any work can use the empty-response retry budget. */
export function canRetryZeroWorkRejection(
  error: PendingUpstreamError,
  eventCounts: Record<string, number>,
): boolean {
  return !error.bodyReadFailed && !sawBillableWork(eventCounts);
}

/**
 * Classify an upstream `Error`/`Exception` event; shared by the streaming and non-stream reducers.
 * `undefined` for the benign `ContentLengthExceededException` (max_tokens terminal); otherwise the
 * pending error, `retryable` per {@link RETRYABLE_UPSTREAM_ERROR_CODES}.
 */
export function classifyUpstreamErrorEvent(
  event:
    | { kind: 'Error'; errorCode: string; errorMessage: string }
    | { kind: 'Exception'; exceptionType: string; message: string },
): PendingUpstreamError | undefined {
  if (event.kind === 'Exception') {
    if (event.exceptionType === 'ContentLengthExceededException') return undefined;
    return {
      code: event.exceptionType,
      message: event.message,
      retryable: RETRYABLE_UPSTREAM_ERROR_CODES.has(event.exceptionType),
      bodyReadFailed: false,
    };
  }
  return {
    code: event.errorCode,
    message: event.errorMessage,
    retryable: RETRYABLE_UPSTREAM_ERROR_CODES.has(event.errorCode),
    bodyReadFailed: false,
  };
}

/**
 * Downstream wire form for an upstream error: retryable → 503 / `overloaded_error`; fatal → 502 /
 * `api_error`. Shared by both stream handlers and `error-mapper`'s pre-stream `overloaded` case, so the
 * triple has one definition whether the shortage was reported before or during generation.
 */
export function upstreamErrorWire(retryable: boolean): {
  status: number;
  errorType: string;
  message: string;
} {
  return retryable
    ? { status: 503, errorType: 'overloaded_error', message: RETRYABLE_UPSTREAM_ERROR_MESSAGE }
    : { status: 502, errorType: 'api_error', message: MIDSTREAM_UPSTREAM_ERROR_MESSAGE };
}

/**
 * Compile-time exhaustiveness guard: an unhandled `Event` kind becomes a `tsc` error at the `default`
 * arm instead of being silently dropped. Throws defensively if reached.
 */
export function assertNever(x: never): never {
  throw new Error(`unhandled discriminated-union case: ${JSON.stringify(x)}`);
}

/**
 * 选择空流文案,两个 handler 共用。多次尝试仍空 = *确定性*空流(绑定在请求内容上,再重试只烧 credit)
 * → 提示压缩会话;单次尝试(retries=0)→ 可重试文案。
 *
 * `deterministic` 让调用方直接断言确定性:截断 tool_use 不耗重试预算、attempts 停在 1,只看次数会误退回
 * 「please retry」。
 */
export function selectEmptyUpstreamMessage(emptyAttempts: number, deterministic = false): string {
  return deterministic || emptyAttempts >= 2
    ? EMPTY_UPSTREAM_DETERMINISTIC_MESSAGE
    : EMPTY_UPSTREAM_RESPONSE_MESSAGE;
}

export function sseEventToString(e: SseEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

/**
 * Write to a raw Node stream, swallowing EPIPE / write-after-end so a disconnected client can't crash
 * the hot loop. Returns `true` if the socket is still writable, `false` if gone; callers break on it.
 *
 * ★ 红线:**绝不**把 `raw.write()` 的返回值当成这个 boolean 返回。它是**背压**信号(缓冲超过
 * highWaterMark → 等 `'drain'`),socket 完全健康。误读成断连会停止转发、丢掉 `message_stop`、上游仍
 * drain 全额计费、日志还归咎客户端;且缓冲只被大量字节填满,误判精确咬住最长最贵的响应(被误判流
 * `output_tokens` 中位数比真断连高一个量级、无一例短于 2 分钟;真断连中位数 3 秒)。
 * 存活只看:socket 已 `destroyed`/`writableEnded`,或 write 抛错。背压由 {@link awaitDrain} 处理。
 */
export function safeWrite(raw: NodeJS.WritableStream, chunk: string): boolean {
  const w = raw as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
  if (w.destroyed === true || w.writableEnded === true) return false;
  try {
    // 返回值是背压信号,故意丢弃 —— 见上方红线。
    raw.write(chunk);
    return true;
  } catch (e) {
    getLogger().debug({ msg: 'sse write failed (client likely disconnected)', error: String(e) });
    return false;
  }
}

/**
 * SSE 背压等待上限:既不读也不关的客户端不能无限卡住上游读循环(我们不消费,上游会回收连接)。
 * 超时后继续写,把缓冲交给 Node。
 */
const DRAIN_WAIT_TIMEOUT_MS = 30_000;

/**
 * 背压等待:缓冲超过 highWaterMark 时等它排空,避免无界内存增长。`'drain'` / `'close'` / `'error'`
 * 任一到达即解除,另有超时兜底。与 {@link safeWrite} 配套;只在热路径(逐帧转发的读循环)调用。
 */
export async function awaitDrain(raw: NodeJS.WritableStream): Promise<void> {
  const w = raw as NodeJS.WritableStream & {
    writableNeedDrain?: boolean;
    destroyed?: boolean;
  };
  if (w.writableNeedDrain !== true || w.destroyed === true) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      raw.off('drain', done);
      raw.off('close', done);
      raw.off('error', done);
      resolve();
    };
    timer = setTimeout(done, DRAIN_WAIT_TIMEOUT_MS);
    timer.unref();
    raw.once('drain', done);
    raw.once('close', done);
    raw.once('error', done);
  });
}

/** End a raw Node stream, swallowing the throw from an already-closed socket. Companion to {@link safeWrite}. */
export function safeEnd(raw: NodeJS.WritableStream): void {
  try {
    raw.end();
  } catch {
    // socket already closed
  }
}

// ============================================================================
// Block state
// ============================================================================

interface BlockState {
  blockType: string;
  started: boolean;
  stopped: boolean;
}

function createBlockState(blockType: string): BlockState {
  return { blockType, started: false, stopped: false };
}

// ============================================================================
// SSE State Manager
// ============================================================================

/**
 * Ensures the SSE event sequence conforms to the Claude API spec:
 * 1. message_start appears exactly once
 * 2. content_block must: start -> delta -> stop
 * 3. message_delta appears exactly once, after all content_block_stop
 * 4. message_stop comes last
 */
export class SseStateManager {
  private messageStarted = false;
  private messageDeltaSent = false;
  private activeBlocks = new Map<number, BlockState>();
  private messageEnded = false;
  private nextBlockIdx = 0;
  private stopReason: string | undefined;
  private hasToolUse = false;

  isBlockOpenOfType(index: number, expectedType: string): boolean {
    const block = this.activeBlocks.get(index);
    return !!block && block.started && !block.stopped && block.blockType === expectedType;
  }

  nextBlockIndex(): number {
    return this.nextBlockIdx++;
  }

  setHasToolUse(has: boolean): void {
    this.hasToolUse = has;
  }

  setStopReason(reason: string): void {
    this.stopReason = reason;
  }

  /**
   * 只在**尚未显式定过**时落值,不覆盖 `model_context_window_exceeded` 这类更具体的终态
   * (`getStopReason()` 的 tool_use/end_turn 兜底不算「定过」)。
   */
  setStopReasonIfUnset(reason: string): void {
    if (this.stopReason === undefined) this.stopReason = reason;
  }

  hasNonThinkingBlocks(): boolean {
    for (const block of this.activeBlocks.values()) {
      if (block.blockType !== 'thinking') return true;
    }
    return false;
  }

  getStopReason(): string {
    if (this.stopReason) return this.stopReason;
    if (this.hasToolUse) return 'tool_use';
    return 'end_turn';
  }

  handleMessageStart(event: Record<string, unknown>): SseEvent | undefined {
    if (this.messageStarted) {
      return undefined;
    }
    this.messageStarted = true;
    return createSseEvent('message_start', event);
  }

  handleContentBlockStart(
    index: number,
    blockType: string,
    data: Record<string, unknown>,
  ): SseEvent[] {
    const events: SseEvent[] = [];

    // A tool_use block auto-closes open text blocks.
    if (blockType === 'tool_use') {
      this.hasToolUse = true;
      for (const [blockIndex, block] of this.activeBlocks) {
        if (block.blockType === 'text' && block.started && !block.stopped) {
          events.push(
            createSseEvent('content_block_stop', {
              type: 'content_block_stop',
              index: blockIndex,
            }),
          );
          block.stopped = true;
        }
      }
    }

    const existing = this.activeBlocks.get(index);
    if (existing) {
      if (existing.started) {
        return events;
      }
      existing.started = true;
    } else {
      const block = createBlockState(blockType);
      block.started = true;
      this.activeBlocks.set(index, block);
    }

    events.push(createSseEvent('content_block_start', data));
    return events;
  }

  handleContentBlockDelta(index: number, data: Record<string, unknown>): SseEvent | undefined {
    const block = this.activeBlocks.get(index);
    if (!block) {
      getLogger().warn(`Received delta for unknown block ${index}`);
      return undefined;
    }
    if (!block.started || block.stopped) {
      getLogger().warn(
        `Block ${index} state abnormal: started=${block.started}, stopped=${block.stopped}`,
      );
      return undefined;
    }
    return createSseEvent('content_block_delta', data);
  }

  handleContentBlockStop(index: number): SseEvent | undefined {
    const block = this.activeBlocks.get(index);
    if (!block) return undefined;
    if (block.stopped) return undefined;
    block.stopped = true;
    return createSseEvent('content_block_stop', {
      type: 'content_block_stop',
      index,
    });
  }

  /**
   * Close all open content blocks. Shared by the normal terminal and the error terminal (which emits
   * NO message_delta/message_stop).
   */
  closeOpenBlocks(): SseEvent[] {
    const events: SseEvent[] = [];
    for (const [index, block] of this.activeBlocks) {
      if (block.started && !block.stopped) {
        events.push(
          createSseEvent('content_block_stop', {
            type: 'content_block_stop',
            index,
          }),
        );
        block.stopped = true;
      }
    }
    return events;
  }

  generateFinalEvents(
    inputTokens: number,
    outputTokens: number,
    hookEvent: UsageFinishEventImpl,
  ): SseEvent[] {
    const events: SseEvent[] = this.closeOpenBlocks();

    if (!this.messageDeltaSent) {
      this.messageDeltaSent = true;
      const usage = buildClaudeUsagePayload({
        hookEvent,
        inputTokens,
        outputTokens,
      });
      events.push(
        createSseEvent('message_delta', {
          type: 'message_delta',
          delta: {
            stop_reason: this.getStopReason(),
            stop_sequence: null,
          },
          usage,
        }),
      );
    }

    if (!this.messageEnded) {
      this.messageEnded = true;
      events.push(createSseEvent('message_stop', { type: 'message_stop' }));
    }

    return events;
  }
}

// ============================================================================
// Stream Context
// ============================================================================

export class StreamContext {
  /** An eagerly opened empty text block is not an assistant answer. */
  private sawVisibleText = false;
  stateManager: SseStateManager;
  model: string;
  messageId: string;
  inputTokens: number;
  contextInputTokens: number | undefined;
  outputTokens: number;
  /**
   * True once a *complete* tool_use (isComplete) has been processed, even with empty input (e.g. a
   * no-required-args tool called with `{}`). Mirrors non-stream; `hasContent()` reads it so such a call
   * is NOT misclassified as a silent empty stream. A truncated frame never sets this.
   */
  sawCompletedToolUse: boolean;
  /**
   * Tool input is buffered by call id until isComplete: Claude Code executes completed blocks before
   * reading stop_reason, so switching to max_tokens alone would still expose truncated JSON as a call.
   * No block index/start/delta is emitted for a pending call; input bytes still count towards usage
   * and deterministic-truncation detection.
   */
  private readonly pendingToolCalls = new Map<string, { name: string; chunks: string[] }>();
  private readonly toolUseSequence = new ToolUseSequence();
  /**
   * **网关自己**掐断了上游(断连后主动 abort,或 drain grace 到期 destroy socket):残缺 tool_use 不是
   * 上游故障。终结段据此把截断日志改成自伤归因(同「网关自己造成的结果不记 error」);不改 stop_reason,
   * `max_tokens` 依然是正确终态。
   */
  gatewayTruncatedUpstream = false;
  /**
   * 上游发过 `metadataEvent`(正常收尾的标记,见 `kiro/model/events/base.ts`),是「说完了」与「说到一半
   * 干净 EOF」之间**唯一**可判的信号:帧边界 EOF 时 `assertComplete()` 照样通过,而客户端把 `end_turn`
   * 当任务完成(Claude Code 会做到一半就 `exit 0`)。终结段据此把「有内容、无错误、没见过尾帧」收窄成
   * `max_tokens`(Responses 为 `incomplete`)。只在 `hasContent()` 为真时施加,零内容仍归判空路径。
   */
  private sawMetadata = false;
  toolBlockIndices: Map<string, number>;
  toolNameMap: Map<string, string>;
  /**
   * 本轮响应会出 thinking 块(`responseThinkingEnabled`):开头不预开 text 块,保证 thinking 块
   * (index 0)排在 text 块前面。
   */
  thinkingEnabled: boolean;
  /**
   * A native `reasoningContentEvent` that could surface happened. The single spelling of that
   * predicate (don't re-derive it from `sawReasoningContent`): `hasContent()` and the thinking-only
   * `max_tokens` terminal both read it and must agree.
   */
  thinkingExtracted: boolean;
  textBlockIndex: number | undefined;
  /**
   * `sawReasoningContent` 在第一个**有内容**(text 或 signature)的原生帧上置位,负责结算救援检测器、
   * 开 content block、参与 thinking-only 终态;空/redacted 帧不置位,见 `processReasoningContent`。
   * `reasoningBlockIndex` 是当前 thinking block 的 SSE index。
   */
  sawReasoningContent: boolean;
  reasoningBlockIndex: number | undefined;
  /**
   * GPT / ergo 的签名推理帧是不透明的:不作为 thinking 展示,原样保留供下一轮回传(见
   * `stream/opaque-reasoning.ts`)。Claude 走明文 thinking 路径,没有这个累积器。
   * ⚠ 这一帧在 tool_use **之后**、响应末尾才到,只能在收尾时读 `opaqueReasoning`。
   */
  private readonly opaqueReasoningAcc: OpaqueReasoningAccumulator | undefined;
  /** Raw kiro metering payload, surfaced to plugins via `kiro.*` meta; core does NOT use it for wire format. */
  kiroMeteringRaw: KiroMeteringData | undefined;
  readonly hookBus: HookBus;
  /**
   * 最后一次 usage-finish hook 事件。供 OpenAI 流式 `finalTerminal` 经 `resolvePluginUsageExtensions`
   * 取 plugin 扩展(hookEvent 在 `generateFinalEvents` 内部创建);Claude 侧不读它。
   */
  usageFinishEvent: UsageFinishEventImpl | undefined;
  /** 泄漏工具调用救援(tool-call-text.ts):把文本通道里完整的泄漏块解析回 tool_use。undefined = 关闭。 */
  private readonly toolCallDetector: ToolCallTextDetector | undefined;
  private eventCounts: Map<string, number> = new Map();
  /**
   * 上游宣告过的 tool_use 名字(已反映射)。确定性空流的形态是「空壳 toolUseEvent(有名字无参数)+
   * 立即断流」,名字把范围缩小到具体工具的调用点。
   */
  readonly seenToolUseNames = new Set<string>();
  /**
   * 中途的 Error / Exception 帧(非 ContentLength)。processKiroEvent 看不到 committed,故置标志由
   * handler 收口:已 commit → in-band `error`,未 commit → 真实 status;绝不静默截断成 message_stop。
   * 原始 code/message 只记日志(防泄漏)。
   */
  private pendingUpstreamError: PendingUpstreamError | undefined;
  /**
   * 未识别 event-type(去重)。前向兼容诊断:上游新增的 event-type 会出现在完成日志的
   * `unknown_event_types`,而非无声丢弃。
   */
  readonly unknownEventTypes = new Set<string>();

  constructor(
    model: string,
    inputTokens: number,
    thinkingEnabled: boolean,
    toolNameMap: Map<string, string>,
    hookBus: HookBus,
    rescueRegistry?: ToolTextRegistry,
    private readonly allowRawToolInputs?: ReadonlySet<string>,
  ) {
    this.stateManager = new SseStateManager();
    this.model = model;
    this.messageId = `msg_${uuidv4().replace(/-/g, '')}`;
    this.inputTokens = inputTokens;
    this.contextInputTokens = undefined;
    this.outputTokens = 0;
    this.sawCompletedToolUse = false;
    this.toolBlockIndices = new Map();
    this.toolNameMap = toolNameMap;
    this.thinkingEnabled = thinkingEnabled;
    this.thinkingExtracted = false;
    this.textBlockIndex = undefined;
    this.sawReasoningContent = false;
    this.reasoningBlockIndex = undefined;
    this.opaqueReasoningAcc = OpaqueReasoningAccumulator.forModel(model);
    this.kiroMeteringRaw = undefined;
    this.pendingUpstreamError = undefined;
    this.hookBus = hookBus;
    this.usageFinishEvent = undefined;
    this.toolCallDetector = rescueRegistry ? new ToolCallTextDetector(rescueRegistry) : undefined;
  }

  createMessageStartEvent(): Record<string, unknown> {
    return {
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: 1,
        },
      },
    };
  }

  /**
   * message_start + optional text block start. With thinking enabled no text block is opened here:
   * the thinking block (index 0) must come before the text block.
   */
  generateInitialEvents(): SseEvent[] {
    const events: SseEvent[] = [];

    const msgStart = this.createMessageStartEvent();
    const event = this.stateManager.handleMessageStart(msgStart);
    if (event) events.push(event);

    if (this.thinkingEnabled) return events;

    const textBlockIndex = this.stateManager.nextBlockIndex();
    this.textBlockIndex = textBlockIndex;
    const textBlockEvents = this.stateManager.handleContentBlockStart(textBlockIndex, 'text', {
      type: 'content_block_start',
      index: textBlockIndex,
      content_block: {
        type: 'text',
        text: '',
      },
    });
    events.push(...textBlockEvents);

    return events;
  }

  /** GPT 本次响应的不透明推理(收尾后读);非 GPT 模型恒为 undefined。 */
  get opaqueReasoning() {
    return this.opaqueReasoningAcc?.result;
  }

  getEventCounts(): Record<string, number> {
    return Object.fromEntries(this.eventCounts);
  }

  /**
   * 本次 attempt 的上游 Error/Exception 帧(非 ContentLength)或读流/解码异常。纯读(`ctx` 每 attempt
   * 重建)。消费方:重试循环的 break 条件,以及终结段明确报错。
   */
  getPendingUpstreamError(): PendingUpstreamError | undefined {
    return this.pendingUpstreamError;
  }

  /**
   * A failed body read is a failed response, even after useful text: route it through the same terminal
   * error path as an explicit upstream error (logging alone would turn a reset socket into end_turn).
   * Keeps any more specific error frame received earlier.
   */
  recordStreamReadError(error: unknown): void {
    this.pendingUpstreamError ??= streamReadError(error);
    this.pendingUpstreamError.bodyReadFailed = true;
  }

  private recordUpstreamError(error: PendingUpstreamError | undefined): void {
    if (!error) return;
    error.bodyReadFailed ||= this.pendingUpstreamError?.bodyReadFailed ?? false;
    this.pendingUpstreamError = error;
  }

  processKiroEvent(event: Event): SseEvent[] {
    this.eventCounts.set(event.kind, (this.eventCounts.get(event.kind) ?? 0) + 1);

    // Once an error proves this response failed, later frames are for accounting only: joining later
    // content to the valid prefix would conceal the missing span. Metadata/error frames still drain.
    if (
      this.pendingUpstreamError &&
      (event.kind === 'AssistantResponse' ||
        event.kind === 'ReasoningContent' ||
        event.kind === 'ToolUse')
    ) {
      return [];
    }

    switch (event.kind) {
      case 'AssistantResponse':
        this.opaqueReasoningAcc?.boundary();
        return this.processAssistantResponse(event.content);

      case 'ReasoningContent':
        if (this.opaqueReasoningAcc) {
          // GPT 恒为空串:不产出可见 thinking,也不算内容,只有推理的响应仍按空流处理(契约见
          // test/claude/empty-response-contract.test.ts「encrypted reasoning only」)。
          return this.processReasoningContent(this.opaqueReasoningAcc.push(event), undefined);
        }
        return this.processReasoningContent(event.text, event.signature);

      case 'ToolUse':
        this.opaqueReasoningAcc?.boundary();
        return this.processToolUse(event);

      case 'Metering': {
        const { kind: _, ...metering } = event;
        this.kiroMeteringRaw = metering;
        return [];
      }

      case 'ContextUsage': {
        const { inputTokens, exceeded } = resolveContextUsage(
          this.model,
          event.contextUsagePercentage,
        );
        this.contextInputTokens = inputTokens;
        if (exceeded) {
          this.stateManager.setStopReason('model_context_window_exceeded');
        }
        return [];
      }

      case 'Error':
        getLogger().error({
          msg: 'received error event from upstream',
          error_code: event.errorCode,
          error_message: event.errorMessage,
        });
        // 记下待发错误,由 handler 终结段按 committed 状态明确报错。
        this.recordUpstreamError(classifyUpstreamErrorEvent(event));
        return [];

      case 'Exception': {
        getLogger().warn(`Received exception event: ${event.exceptionType} - ${event.message}`);
        // undefined = ContentLengthExceededException,合法的 max_tokens 终止。
        const classified = classifyUpstreamErrorEvent(event);
        if (classified === undefined) {
          this.stateManager.setStopReason('max_tokens');
        } else {
          this.recordUpstreamError(classified);
        }
        return [];
      }

      case 'Metadata':
        // 只取「出现过」;stopReason 不可信(带工具时也报 END_TURN)。错误路径也要吃到它。
        this.sawMetadata = true;
        return [];

      case 'Unknown':
        // 不下发,但类型名记下供完成日志观测。
        this.unknownEventTypes.add(event.eventType);
        return [];

      default:
        // Event 是封闭联合:新增一个 kind 会在此变成编译错误,而非被静默丢弃。
        return assertNever(event);
    }
  }

  private processAssistantResponse(content: string): SseEvent[] {
    if (!content) return [];

    this.outputTokens += estimateTokens(content);

    // 切到普通文本时先关 thinking block,让 text block 接续在它后面。
    const prefixEvents = this.closeReasoningBlockIfOpen();

    const textEvents = this.createTextDeltaEvents(content);

    // 绝大多数帧 prefixEvents 为空,省掉每帧一次 concat。
    return prefixEvents.length === 0 ? textEvents : prefixEvents.concat(textEvents);
  }

  /**
   * 处理 `reasoningContentEvent`;最后一个 chunk 可能带 signature,对应 Anthropic `signature_delta`,
   * 透传供多轮回传。
   *
   * ★ 空 / redacted 帧什么都不做,尤其**绝不 flush 救援检测器**:那只在真要开 thinking block 时才需要
   * (保住 wire order),在这里做会把跨帧的泄漏工具调用候选拦腰截断,本该救回的 tool_use 变成裸文本——
   * 而 GPT 的推理帧到这里一律是空帧(见 `processKiroEvent`)。
   */
  private processReasoningContent(text: string, signature: string | undefined): SseEvent[] {
    if (!text && !signature) return [];
    const events: SseEvent[] = [];

    if (!this.sawReasoningContent) {
      this.sawReasoningContent = true;
      this.thinkingExtracted = true;

      // Reasoning after assistant text is an upstream ordering violation; settling here keeps wire
      // order from becoming text-prefix → native-thinking → text-suffix.
      events.push(...this.flushToolCallDetector());

      // 保险:关闭可能已开的 text block。
      if (
        this.textBlockIndex !== undefined &&
        this.stateManager.isBlockOpenOfType(this.textBlockIndex, 'text')
      ) {
        const stop = this.stateManager.handleContentBlockStop(this.textBlockIndex);
        if (stop) events.push(stop);
        this.textBlockIndex = undefined;
      }

      const idx = this.stateManager.nextBlockIndex();
      this.reasoningBlockIndex = idx;
      const startEvents = this.stateManager.handleContentBlockStart(idx, 'thinking', {
        type: 'content_block_start',
        index: idx,
        content_block: {
          type: 'thinking',
          thinking: '',
        },
      });
      events.push(...startEvents);
    }

    if (text && this.reasoningBlockIndex !== undefined) {
      events.push(this.createThinkingDeltaEvent(this.reasoningBlockIndex, text));
      this.outputTokens += estimateTokens(text);
    }

    if (signature && this.reasoningBlockIndex !== undefined) {
      const sigEvent = this.stateManager.handleContentBlockDelta(this.reasoningBlockIndex, {
        type: 'content_block_delta',
        index: this.reasoningBlockIndex,
        delta: {
          type: 'signature_delta',
          signature,
        },
      });
      if (sigEvent) events.push(sigEvent);
    }

    return events;
  }

  /** 关闭已开的 thinking block;在 AssistantResponse / ToolUse 边界调用。 */
  private closeReasoningBlockIfOpen(): SseEvent[] {
    if (
      this.reasoningBlockIndex !== undefined &&
      this.stateManager.isBlockOpenOfType(this.reasoningBlockIndex, 'thinking')
    ) {
      const stop = this.stateManager.handleContentBlockStop(this.reasoningBlockIndex);
      this.reasoningBlockIndex = undefined;
      return stop ? [stop] : [];
    }
    return [];
  }

  /**
   * 文本通道的统一入口:救援检测器开启时所有文本先经过它,普通文本原样透传,检出的泄漏工具调用转成
   * tool_use block。
   */
  createTextDeltaEvents(text: string): SseEvent[] {
    if (!this.toolCallDetector) return this.emitTextDeltaEventsRaw(text);
    return this.processDetectorItems(this.toolCallDetector.feed(text));
  }

  private processDetectorItems(items: DetectorItem[]): SseEvent[] {
    const events: SseEvent[] = [];
    for (const item of items) {
      if (item.type === 'text') {
        if (item.text) events.push(...this.emitTextDeltaEventsRaw(item.text));
      } else {
        // 走底层 emitter:回调 processToolUse 会重入检测器的 boundary flush。token 会按原文和 input
        // 各估一次,轻微偏高可接受(usage 以上游为准)。
        events.push(
          ...this.emitToolUseBlock({
            kind: 'ToolUse',
            name: item.call.name,
            toolUseId: `toolu_${uuidv4().replace(/-/g, '')}`,
            input: JSON.stringify(item.call.input),
            isComplete: true,
          }),
        );
      }
    }
    return events;
  }

  /**
   * 底层 text_delta 发射(不经过救援检测器)。Opens a text block if needed; after tool_use auto-closed
   * the previous one, subsequent text opens a new block.
   */
  private emitTextDeltaEventsRaw(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    if (text) this.sawVisibleText = true;

    if (this.textBlockIndex !== undefined) {
      if (!this.stateManager.isBlockOpenOfType(this.textBlockIndex, 'text')) {
        this.textBlockIndex = undefined;
      }
    }

    let textIndex: number;
    if (this.textBlockIndex !== undefined) {
      textIndex = this.textBlockIndex;
    } else {
      textIndex = this.stateManager.nextBlockIndex();
      this.textBlockIndex = textIndex;

      const startEvents = this.stateManager.handleContentBlockStart(textIndex, 'text', {
        type: 'content_block_start',
        index: textIndex,
        content_block: {
          type: 'text',
          text: '',
        },
      });
      events.push(...startEvents);
    }

    const deltaEvent = this.stateManager.handleContentBlockDelta(textIndex, {
      type: 'content_block_delta',
      index: textIndex,
      delta: {
        type: 'text_delta',
        text,
      },
    });
    if (deltaEvent) events.push(deltaEvent);

    return events;
  }

  private createThinkingDeltaEvent(index: number, thinking: string): SseEvent {
    return createSseEvent('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: {
        type: 'thinking_delta',
        thinking,
      },
    });
  }

  processToolUse(toolUse: Extract<Event, { kind: 'ToolUse' }>): SseEvent[] {
    const events: SseEvent[] = [];

    events.push(...this.closeReasoningBlockIfOpen());

    // A real structured tool event is a strong out-of-band phase boundary.
    events.push(...this.flushToolCallDetector());

    events.push(...this.emitToolUseBlock(toolUse));
    return events;
  }

  /**
   * 结算救援检测器:缓冲中的候选块在相位边界(结构化 tool 事件、原生 reasoning 接管、流结束)
   * 定型。合成的救援调用走 `emitToolUseBlock`,不会重入这里。
   */
  private flushToolCallDetector(): SseEvent[] {
    if (!this.toolCallDetector) return [];
    return this.processDetectorItems(this.toolCallDetector.flush());
  }

  /** 上游是否发过生成正常收尾的 `metadataEvent`(见 `sawMetadata` 字段注释)。 */
  sawUpstreamMetadata(): boolean {
    return this.sawMetadata;
  }

  /** 流式侧的 `computeHasContent`,这里只填观测值。 */
  hasContent(): boolean {
    return computeHasContent({
      sawOutputBytes: this.outputTokens > 0,
      thinkingExtracted: this.thinkingExtracted,
      sawCompletedToolUse: this.sawCompletedToolUse,
    });
  }

  /**
   * 有没有「宣告了却从未收到 `isComplete`」的 tool_use:上游截断的直接事实,给 stream-handler 判定
   * 确定性空流用。别用 `stop_reason === 'tool_use'` 代替:那只是空壳截断时终态兜底的巧合,
   * `generateFinalEvents` 一改终态,handler 就静默失去识别能力、开始烧重试预算。问事实,别问终态。
   */
  hasIncompleteToolUse(): boolean {
    return this.pendingToolCalls.size > 0;
  }

  /** Emit a tool block without touching native or rescue boundaries. */
  private emitToolUseBlock(toolUse: Extract<Event, { kind: 'ToolUse' }>): SseEvent[] {
    const events: SseEvent[] = [];
    this.toolUseSequence.observe(toolUse);

    this.stateManager.setHasToolUse(true);

    const originalName = this.toolNameMap.get(toolUse.name) ?? toolUse.name;
    this.seenToolUseNames.add(originalName);
    let pending = this.pendingToolCalls.get(toolUse.toolUseId);
    if (!pending) {
      pending = { name: originalName, chunks: [] };
      this.pendingToolCalls.set(toolUse.toolUseId, pending);
    }
    if (toolUse.input) {
      this.outputTokens += Math.floor((toolUse.input.length + 3) / 4);
      pending.chunks.push(toolUse.input);
    }
    if (!toolUse.isComplete) return events;
    const input = pending.chunks.join('');
    this.pendingToolCalls.delete(toolUse.toolUseId);
    // A completion frame after a dropped corrupt input frame is not trustworthy.
    if (this.pendingUpstreamError) return events;
    parseCompletedToolInput(input, this.allowRawToolInputs?.has(pending.name));
    this.sawCompletedToolUse = true;

    let blockIndex = this.toolBlockIndices.get(toolUse.toolUseId);
    if (blockIndex === undefined) {
      blockIndex = this.stateManager.nextBlockIndex();
      this.toolBlockIndices.set(toolUse.toolUseId, blockIndex);
    }

    const startEvents = this.stateManager.handleContentBlockStart(blockIndex, 'tool_use', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: {
        type: 'tool_use',
        id: toolUse.toolUseId,
        name: pending.name,
        input: {},
      },
    });
    events.push(...startEvents);

    // Emit the exact accumulated input only after its completion frame arrived.
    if (input) {
      const deltaEvent = this.stateManager.handleContentBlockDelta(blockIndex, {
        type: 'content_block_delta',
        index: blockIndex,
        delta: {
          type: 'input_json_delta',
          partial_json: input,
        },
      });
      if (deltaEvent) events.push(deltaEvent);
    }

    const stopEvent = this.stateManager.handleContentBlockStop(blockIndex);
    if (stopEvent) events.push(stopEvent);

    return events;
  }

  /**
   * Generate the final event sequence and run the usage-finish (billing) hook.
   * `emitMessageTerminal=false` when an in-band `error` event will follow: blocks are still closed and
   * the hook still runs, but message_delta/message_stop are suppressed.
   */
  async generateFinalEvents(emitMessageTerminal = true): Promise<SseEvent[]> {
    const events: SseEvent[] = [];

    // 只有 reasoningContentEvent 时 thinking block 还开着,先补关。
    events.push(...this.closeReasoningBlockIfOpen());

    // 仍在缓冲的候选块在流尾定型:完整的泄漏块转成 tool_use,其余按文本原样吐回(永不丢弃,
    // 见 tool-call-text.ts 文件头)。
    events.push(...this.flushToolCallDetector());

    // ★ 截断的 tool_use 绝不能谎报成 `tool_use`(踩坑「截断 tool_use 必须阻止残缺调用到达客户端」)。
    // 上游偶发宣告 tool_use、发几段 input 分片却从未 isComplete 就断流;不拦则客户端拿到 JSON 残缺的
    // 调用(Claude Code 报 `InputValidationError: JSON parse failed`)。缓冲中的调用永不上 wire;单靠
    // max_tokens 挡不住客户端在看终态前执行残缺块。
    //
    // ★ `hasContent()` 是**必要**守卫:只有空壳帧时为假 → 确定性空流,由 stream-handler 单次定案、
    // 不耗重试预算(踩坑「空流有界重试」)。有 input 分片的才走这里改 max_tokens。
    if (this.hasIncompleteToolUse() && this.hasContent()) {
      this.stateManager.setStopReasonIfUnset('max_tokens');
      // ★ 归因分开:我们掐断的上游不算上游故障。`upstream truncated tool_use` 是
      // PITFALLS「客户端报 InputValidationError 怎么查」的第一排查点,自伤事件换 msg、降 info,
      // 保留 self_inflicted 字段。
      const fields = {
        incomplete_tool_blocks: this.pendingToolCalls.size,
        tool_names: [...this.seenToolUseNames],
        saw_completed_tool_use: this.sawCompletedToolUse,
        self_inflicted: this.gatewayTruncatedUpstream,
      };
      if (this.gatewayTruncatedUpstream) {
        getLogger().info({
          msg: 'tool_use truncated by gateway-initiated upstream cancel (client already gone)',
          ...fields,
        });
      } else {
        getLogger().warn({ msg: 'upstream truncated tool_use (no isComplete frame)', ...fields });
      }
    }

    // ★ 有内容、无错误、却从未见 `metadataEvent` = 正文在帧边界干净 EOF(见 `sawMetadata`)。
    // 必须在截断 tool_use 之后(幂等)、thinking-only 占位之前(后者依赖这里先定终态)。
    // 错误路径不进来,走 in-band error 终结。
    if (!this.sawMetadata && !this.pendingUpstreamError && this.hasContent()) {
      this.stateManager.setStopReasonIfUnset('max_tokens');
      const fields = {
        stop_reason: this.stateManager.getStopReason(),
        saw_visible_text: this.sawVisibleText,
        saw_completed_tool_use: this.sawCompletedToolUse,
        self_inflicted: this.gatewayTruncatedUpstream,
      };
      // 自伤归因同截断 tool_use。
      if (this.gatewayTruncatedUpstream) {
        getLogger().info({
          msg: 'stream ended without metadata frame after gateway-initiated upstream cancel',
          ...fields,
        });
      } else {
        getLogger().warn({
          msg: 'upstream stream ended without metadata frame (clean EOF mid-response)',
          ...fields,
        });
      }
    }

    // Thinking-only or discarded-tool-only output needs a harmless visible
    // placeholder; preserve any explicit context-window terminal.
    if (
      (this.thinkingExtracted || (this.hasIncompleteToolUse() && this.hasContent())) &&
      !this.sawVisibleText &&
      !this.sawCompletedToolUse
    ) {
      this.stateManager.setStopReasonIfUnset('max_tokens');
      events.push(...this.createTextDeltaEvents(' '));
    }

    // GPT / ergo 的不透明推理以 `redacted_thinking` 块下发(见 `redactedThinkingBlock`),排在已发的块之后;
    // OpenAI 编码器不认这种块,Responses 另走 encrypted_content。错误收尾不发:不完整的响应不该进历史。
    const opaque = this.opaqueReasoning;
    const block =
      emitMessageTerminal && opaque
        ? redactedThinkingBlock(opaque, this.model, this.sawCompletedToolUse)
        : undefined;
    if (block) {
      events.push(...this.stateManager.closeOpenBlocks());
      const idx = this.stateManager.nextBlockIndex();
      events.push(
        ...this.stateManager.handleContentBlockStart(idx, 'redacted_thinking', {
          type: 'content_block_start',
          index: idx,
          content_block: block,
        }),
      );
      const stop = this.stateManager.handleContentBlockStop(idx);
      if (stop) events.push(stop);
    }

    const finalInputTokens = this.contextInputTokens ?? this.inputTokens;

    // 物化一次:hook meta 与 stream statistics 日志共用同一份快照,别直接读 `this.eventCounts`。
    const finalEventCounts = this.getEventCounts();

    const hookEvent = buildKiroUsageFinishEvent({
      model: this.model,
      inputTokens: finalInputTokens,
      outputTokens: this.outputTokens,
      inputTokensFromUpstream: this.contextInputTokens !== undefined,
      kiroMetering: this.kiroMeteringRaw,
      eventCounts: finalEventCounts,
      logger: getLogger(),
    });
    await this.hookBus.runUsageFinish(hookEvent);
    this.usageFinishEvent = hookEvent;

    events.push(
      ...(emitMessageTerminal
        ? this.stateManager.generateFinalEvents(finalInputTokens, this.outputTokens, hookEvent)
        : this.stateManager.closeOpenBlocks()),
    );

    getLogger().debug({
      msg: 'stream statistics',
      event_counts: finalEventCounts,
      thinking_detected: this.thinkingExtracted,
      output_tokens: this.outputTokens,
      input_tokens: finalInputTokens,
    });

    return events;
  }
}

// ============================================================================
// Token estimation
// ============================================================================

// Test-only exports (not part of stable public API)
export const __testing__ = {
  estimateTokens: (text: string): number => estimateTokens(text),
};

function estimateTokens(text: string): number {
  let chineseCount = 0;
  let otherCount = 0;

  for (const c of text) {
    const code = c.codePointAt(0) ?? 0;
    if (code >= 0x4e00 && code <= 0x9fff) {
      chineseCount++;
    } else {
      otherCount++;
    }
  }

  // Chinese: ~1.5 chars/token, English: ~4 chars/token
  const chineseTokens = Math.floor((chineseCount * 2 + 2) / 3);
  const otherTokens = Math.floor((otherCount + 3) / 4);

  return Math.max(chineseTokens + otherTokens, 1);
}
