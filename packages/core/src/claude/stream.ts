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
import {
  type LegacyThinkingBoundaryReason,
  LegacyThinkingDecoder,
  type LegacyThinkingDecoderItem,
} from './stream/legacy-thinking-decoder.js';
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
 * 解析本次请求应上 wire 的 plugin usage 扩展（`addExtension` 注入的命名空间字段，
 * 如 `kiro_metering` / `kiro_derived`）。
 *
 * 「去泄漏」镜像端点（`/api/claude/v1`、`/api/openai/v1`）的请求级标记
 * `stripPluginUsage`（经 AsyncLocalStorage 传入）置位时返回 `undefined`——只留标准
 * 字段、剥掉泄漏后端身份的 `kiro_*` 键。plugin 的 usage-finish hook 仍照常运行
 * （累计计数器照进），只是扩展输出不落到 `/api` 的 wire 上。默认（无标记）= 完整扩展。
 *
 * **单一真相源**：Claude（`buildClaudeUsagePayload`）与 OpenAI 两协议共用此函数，
 * strip 语义只有一份。注意此处只解析 `addExtension` 扩展；`overrideStandardField`
 * 的标准字段覆写不经此路（OpenAI 侧只取缓存命中，见 `resolveCacheReadTokens`）。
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
 * plugin 覆写的 `cache_read_input_tokens`（derived 由 credits 反演的缓存命中），无覆写为 0。
 * OpenAI 两协议只取这一项、映射成 `cached_tokens`（输入总量的子集）；`input_tokens` 覆写
 * 不取，prompt_tokens 仍是总量（踩坑「OpenAI prompt_tokens」）。它是标准字段、不带后端
 * 身份，`/api/*` 镜像同样保留（与 `buildClaudeUsagePayload` 的 override 一致）。
 * 契约只保证覆写值是有限数,这里夹到 `[0, promptTokens]`,子集关系由出口兜住。
 */
export function resolveCacheReadTokens(
  hookEvent: UsageFinishEventImpl | undefined,
  promptTokens: number,
): number {
  const override = hookEvent?.getOverrides().get('cache_read_input_tokens') ?? 0;
  return Math.min(Math.max(override, 0), Math.max(promptTokens, 0));
}

/**
 * 把 plugin 扩展命名空间字段并入 usage 对象。Claude（`buildClaudeUsagePayload`）与
 * OpenAI 两协议的 usage builder 共用此单一实现，杜绝「spread extensions onto usage」
 * 逻辑三份漂移。`undefined`（镜像端点剥离态）= 空操作。与 usage 已有字段同名的命名空间
 * 跳过:改标准字段只能走 `overrideStandardField`,扩展不能借名覆盖。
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

  // 标准字段 override 保留——改的是标准字段值、不新增泄漏后端身份的 `kiro_*` 键。
  // 扩展合并 + stripPluginUsage 剥离裁决见 resolvePluginUsageExtensions / mergeUsageExtensions。
  mergeUsageExtensions(payload, resolvePluginUsageExtensions(hookEvent));

  return payload;
}

/**
 * 组装 usage-finish hook 事件——`kiro.*` 计费 meta 形状的唯一真相源。
 * 流式(StreamContext.generateFinalEvents)+ 两端非流式 handler 共 5 处构造点
 * 复用此函数,杜绝 kiro.* 键漂移与 claude/openai 计费分叉。
 *
 * `inputTokensFromUpstream`:上游 ContextUsage 是否还原出了 input_tokens
 * (决定 inputTokensSource: upstream-reported / client-estimate)。
 *
 * `eventCounts`:本次尝试的上游事件分布,仅用于判定 `kiro.meteringMissing`
 * (上游已扣费但账目丢失,定义与理由见 `isMeteringLost`)。
 *
 * `kiro.pricedModel` 是 `mapModel` 映射后的上游 id(上游按它计费),`event.model` 才是客户端原名:
 * 计价插件若自己归一客户端名,`[1m]` / provider 前缀 / 大小写等 core 认得的写法会落到未知模型。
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
 * Anthropic's terminal in-band `error` SSE event: `event: error` /
 * `data: { type:'error', error:{ type, message } }`. Used once headers are on the
 * wire (committed) so no HTTP status can be sent — both the empty-stream fallback
 * (`overloaded_error`) and the mid-stream upstream-error path (`api_error`) share
 * this single envelope shape. `message` must be neutral (leak rule).
 */
export function createSseErrorEvent(errorType: string, message: string): SseEvent {
  return createSseEvent('error', { type: 'error', error: { type: errorType, message } });
}

/**
 * Message returned when the upstream produced a 200 with zero content frames
 * (silent failure). Shared by both handlers: the stream path wraps it in an
 * `overloaded_error` SSE event, the non-stream path in a 503 `overloaded_error`
 * JSON body. Neutral wording — names neither the backend nor the cause.
 */
export const EMPTY_UPSTREAM_RESPONSE_MESSAGE =
  'The service returned an empty response, please retry.';

/**
 * Message for a *deterministic* empty response — the in-request retry budget
 * was spent and every attempt came back empty. Retrying the identical request
 * is pointless by then (observed: 33 identical attempts, all
 * empty); the failure is tied to the request content itself, and the only
 * user-side remedy is changing the content. Says so, neutrally.
 */
export const EMPTY_UPSTREAM_DETERMINISTIC_MESSAGE =
  'The service returned an empty response for this request repeatedly. ' +
  'This usually means some content in the conversation history cannot be processed — ' +
  'compact or trim the conversation and try again.';

/**
 * Client message for a *fatal* mid-stream upstream error (a non-transient
 * `error`/`exception` frame). Surfaced as 502 `api_error` (streaming: in-band
 * `error` event; non-stream: 502 status) — deliberately NO "please retry"
 * wording, since retrying a determinate upstream error just burns credit.
 * Neutral: speaks only of "the service", never the backend (leak rule); the raw
 * errorCode/message is logged, never sent.
 */
export const MIDSTREAM_UPSTREAM_ERROR_MESSAGE =
  'The service encountered an error while generating this response.';

/**
 * Client message for a *transient* mid-stream upstream error (throttling /
 * internal / unavailable). Surfaced as 503 `overloaded_error` so the downstream
 * SDK retries the whole request — same recovery contract as an empty stream.
 */
export const RETRYABLE_UPSTREAM_ERROR_MESSAGE =
  'The service is temporarily unavailable. Please retry.';

/**
 * Upstream error/exception codes that are *transient* — a retry may recover.
 * These surface as a retryable 503/`overloaded_error` (client SDK re-issues the
 * request) instead of a hard 502/`api_error`. Everything else is treated as
 * fatal. (`ContentLengthExceededException` is handled separately as a benign
 * max_tokens terminal, never reaching this set.)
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
 * 本次尝试里上游是否「开过工」—— 即是否有任何已经产生成本的迹象。用来判定一个上游
 * Error/Exception 帧是**确定性终止**(已开工 → 重发只会再烧一遍)还是**瞬时拒绝**
 * (零帧 → 重发几乎必然恢复,且无成本可烧)。
 *
 * ★ **不能**用 `hasContent()` 代替。GPT 的 reasoning 不透明,不作为 thinking 产出(只进
 * `opaqueReasoning` 供回传,踩坑「GPT 完全相同上游」),于是一个已经烧掉数千帧 reasoning
 * 的 GPT 流在 `hasContent()` 看来是「空」的 —— 按它决定要不要重试,正好会对最贵的
 * 那类失败重发请求。判据必须落在**上游发过什么帧**上,而不是我们向下游产出了什么。
 */
export function sawBillableWork(eventCounts: Record<string, number>): boolean {
  return BILLABLE_WORK_EVENT_KINDS.some((kind) => (eventCounts[kind] ?? 0) > 0);
}

/**
 * 「上游产出过真实内容吗」的**分项集合**。流式与非流式各自只提供这三项的观测值,
 * 谓词本身由 `computeHasContent` 独占——分项集合因此是类型,不是约定:加一项两边
 * 的调用点都会编译不过,而不是等哪次线上分叉才发现有一侧忘了跟。
 */
export interface ContentPresence {
  /** text 或 tool-input 字节到达过。流式看 `outputTokens`,非流式没有 token 计数,
   * 用「文本非空 or 收到过 tool-input 分片」作等价项。 */
  sawOutputBytes: boolean;
  /** thinking 阶段开过(legacy 或可 surface 的原生帧)。纯 reasoning 流不算静默。 */
  thinkingExtracted: boolean;
  /** **完整**的 tool_use,哪怕 input 为空(无必填参数的工具模型会用 `{}` 调)。 */
  sawCompletedToolUse: boolean;
}

/**
 * 「上游到目前为止产出过真实内容吗?」——**唯一定义点**,流式与非流式共用。驱动
 * commit 触发、silent-failure 判空(它的否定)、截断 tool_use 的终态收窄。
 *
 * ★ 截断的 tool 帧三项都不置位 → 算空 → 按瞬时静默流重试。**仅对「空壳帧」成立**:
 * 已发过 input 分片的,分片长度计入产出侧 → 此处为真,两种截断形态由此分开
 * (踩坑「截断 tool_use 必须阻止残缺调用到达客户端」)。
 *
 * ⚠ 两个 transport 与非流式 reducer 都只调它,**别内联**:判空、commit 与终态是同一个
 * 谓词的三面,多一处拼法就多一条静默分叉的通道——流式/非流式对同一份上游字节给出
 * 不同 status(2026-07 空 tool_use、2026-08 空 thinking 块两次事故都是这样来的)。
 */
export function computeHasContent(p: ContentPresence): boolean {
  return p.sawOutputBytes || p.thinkingExtracted || p.sawCompletedToolUse;
}

/**
 * 上游**已扣费、网关却记不了账**——即「开过工」但尾帧 Metering 没到。credit 只在
 * 流末尾那一帧里,拿不到就等于这笔消费上游算了、这边算不了:消费方(plugin-metering)
 * 因 `kiro.creditsUsed == null` 整笔跳过,累计用量于是系统性偏低且无人察觉。主因是
 * 客户端断连后 drain grace 到期、网关自己 destroy 了 socket(生产实测:该标志的出现
 * 次数与 `sse upstream drain grace expired` 的 warn 数精确 1:1)。
 *
 * ★ 判据必须是 `sawBillableWork` 而**不是** `outputTokens > 0`:后者是产出侧代理,
 * 正是 sawBillableWork 头注释否决的那一类(GPT 加密 reasoning 计费但不 surface),
 * 会让最该被统计的 GPT 漏账恰好落选。真·空流(上游零帧)本就没有 credit 可记,
 * 那是正常的 `null` 而非漏账——这个守卫就是用来把两者分开的。
 *
 * **故意不拿 token 数估算 credit 顶上**:credit 公式是上游黑盒(含按模型的
 * multiplier),编一个数字会把「accumulated vs limit」这条真账混成假账——宁可显式
 * 承认这笔不可知,也不要一个看起来合理的错数。
 *
 * 这是该信号的唯一定义点:plugin 侧读 `kiro.meteringMissing` meta,运维侧读六个终态
 * 日志点(claude/openai × 流式/非流式,外加两条非流式 mid-stream error 分支)里的
 * `metering_lost` 字段,两者必须同源(一个指标只有一个 owner)。日志侧六处一律经
 * `buildMeteringLogFields` 展开,别手写。
 *
 * ★ 用它估算漏账规模前必须知道的两条口径偏差:
 * 1. **多报**:`KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT=true` 时每次客户端断连都
 *    为真——abort 只掐掉断连点之后的生成,之前已烧的 credit 同样没有 Metering 帧
 *    可记。那个配置下基线不为零,统计时先按 `aborted` 分桶。
 * 2. **漏报**:判空路径(`silentFailure`)与空流重试压根不跑 usage-finish hook,
 *    重试还会整个换掉 StreamContext、丢弃上一轮已捕获的 `kiroMeteringRaw`。那类
 *    漏账里 Metering 帧其实**到了**,本判据返回 false,覆盖不到。
 * 换句话说:本字段度量的是「有产出但没拿到 Metering 帧」,不等于「有 credit 没记账」
 * 的全集。要覆盖第 2 类需要改 hook 的触发时机,那是独立的改动。
 */
export function isMeteringLost(
  kiroMetering: KiroMeteringData | undefined,
  eventCounts: Record<string, number>,
): boolean {
  return kiroMetering === undefined && sawBillableWork(eventCounts);
}

/**
 * 终态日志那对 metering 字段的唯一构造点。★ 不变式:两者**必须成对、且读同一份
 * eventCounts 快照**——只有 `metering_lost` 查不到丢的是哪一笔,只有 `kiro_metering`
 * 则漏账样本 grep 不出来。这条契约只能靠构造维持,散文维持不住:六处各自手写时,补字段
 * 必漏一处。
 *
 * 调用点清单与判据见 `isMeteringLost` 头注释。**这不是「终态日志」的通用结构**:六个
 * 点的数据源是三种形状(StreamContext / reduced / 局部变量),别据此扩成大而全的
 * `buildTerminalLogFields`,那只会逼每个调用点写适配。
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
 * Classify an upstream `Error`/`Exception` event — the single source of the
 * benign-vs-retryable-vs-fatal knowledge, shared by the streaming
 * (`processKiroEvent`) and non-stream reducers so the two can't drift.
 *
 * Returns `undefined` for the benign `ContentLengthExceededException` (a
 * legitimate max_tokens terminal, not an error); otherwise the pending error to
 * surface, with `retryable` set from {@link RETRYABLE_UPSTREAM_ERROR_CODES}.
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
 * Downstream wire form for an upstream error, keyed only on whether a retry may
 * recover. Retryable → 503 / `overloaded_error` (client retries the whole
 * request); fatal → 502 / `api_error` (hard stop, no retry).
 *
 * Shared by both stream handlers *and* by `error-mapper`'s pre-stream
 * `overloaded` case, so the status/type/message triple has exactly one
 * definition: a client can't tell — and needn't care — whether the shortage was
 * reported before or during generation.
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
 * Compile-time exhaustiveness guard for discriminated-union switches. A new
 * `Event` kind that isn't handled makes this a `tsc` error at the `default` arm,
 * instead of the value being silently dropped. Unreachable at runtime (the union
 * is closed); throws defensively if somehow reached.
 */
export function assertNever(x: never): never {
  throw new Error(`unhandled discriminated-union case: ${JSON.stringify(x)}`);
}

/**
 * 选择空流文案。多次尝试仍空 = *确定性*空流(失败绑定在请求内容上,再重试
 * 只烧 credit)→ 提示压缩会话;单次尝试(retries=0)是瞬时空流 → 保留可重试
 * 文案。流式与非流式 handler 共用,阈值只有一份。
 *
 * `deterministic` 让调用方**直接断言**确定性,不靠 attempts 倒推:截断的 tool_use
 * 帧一眼可判且不消耗重试预算 → attempts 停在 1 → 只看次数会误退回「please
 * retry」,把用户引向那条已知无效的路。
 */
export function selectEmptyUpstreamMessage(emptyAttempts: number, deterministic = false): string {
  return deterministic || emptyAttempts >= 2
    ? EMPTY_UPSTREAM_DETERMINISTIC_MESSAGE
    : EMPTY_UPSTREAM_RESPONSE_MESSAGE;
}

/** Format SSE event as string */
export function sseEventToString(e: SseEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

/**
 * Write to a raw Node stream, swallowing EPIPE / already-ended errors.
 *
 * When an SSE client disconnects mid-stream, any further `reply.raw.write`
 * throws `EPIPE` (or `ERR_STREAM_WRITE_AFTER_END`). We don't want the stream
 * handler's hot loop to crash the process over this — by the time we notice,
 * the client is gone and there's nothing to recover.
 *
 * Returns `true` if the socket is still writable, `false` if it is gone.
 * Callers should use the return value to break out of their loops instead of
 * polling `aborted` state, so resource cleanup happens at the first sign of
 * trouble.
 *
 * ★ 红线:**绝不**把 `raw.write()` 的返回值当成上面那个 boolean 返回。它是 Node 的
 * **背压**信号(内部缓冲超过 highWaterMark → 应等 `'drain'` 再写),此时 socket 完全
 * 健康。若直接 `return raw.write(chunk)`,所有调用点会把「缓冲满」读成
 * 「客户端断连」:读循环停止转发、终结段连 `message_stop` 都丢掉、上游仍 drain 到
 * EOF 全额计费,日志还把责任记给客户端。而缓冲只会被**大量字节**填满,所以这个误判
 * 精确地咬住最长最贵的那批响应 —— 生产实测被误判流的 `output_tokens` 中位数比真断连
 * 高一个量级、无一例短于 2 分钟,而真断连中位数只有 3 秒(时间驱动 vs 字节量驱动,
 * 这也是排除「用户 Ctrl-C」的判别子)。
 * 存活判定只看两件事:socket 已 `destroyed`/`writableEnded`,或 write 抛错。背压由
 * {@link awaitDrain} 单独处理。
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
 * SSE 背压等待上限。客户端读得慢时我们等它跟上(而不是把它当断连),但一个既不读也
 * 不关闭的客户端不能无限期地把上游读循环卡住 —— 我们不消费,上游就会因为看不到
 * 消费者而回收连接。超时后放弃等待、继续写,把缓冲交给 Node。
 */
const DRAIN_WAIT_TIMEOUT_MS = 30_000;

/**
 * 背压等待:socket 内部缓冲超过 highWaterMark 时,等它排空再继续写,避免无界内存
 * 增长。`'drain'` / `'close'` / `'error'` 任一到达即解除,另有超时兜底,绝不挂死。
 *
 * 与 {@link safeWrite} 配套 —— safeWrite 只判存活,背压在这里等。只需在**热路径**
 * (逐帧转发的读循环)调用;终结段那几笔写入量很小,不值得引入 await。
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

/**
 * End a raw Node stream, swallowing the throw from an already-closed socket
 * (`ERR_STREAM_WRITE_AFTER_END` / EPIPE). Companion to {@link safeWrite} for the
 * terminal path of an SSE response.
 */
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
 * SSE state manager.
 *
 * Ensures SSE event sequence conforms to Claude API spec:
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

  /** Check if a block is open and of expected type */
  isBlockOpenOfType(index: number, expectedType: string): boolean {
    const block = this.activeBlocks.get(index);
    return !!block && block.started && !block.stopped && block.blockType === expectedType;
  }

  /** Get next block index */
  nextBlockIndex(): number {
    return this.nextBlockIdx++;
  }

  /** Record tool use */
  setHasToolUse(has: boolean): void {
    this.hasToolUse = has;
  }

  /** Set stop_reason */
  setStopReason(reason: string): void {
    this.stopReason = reason;
  }

  /**
   * 只在**尚未显式定过**时落值——不覆盖 `model_context_window_exceeded` 这类更具体
   * 的既有终态（`getStopReason()` 的 tool_use/end_turn 兜底不算「定过」）。
   * 「别覆盖」的判断留在这里，调用方拿不到 `stopReason` 也就写不错顺序。
   */
  setStopReasonIfUnset(reason: string): void {
    if (this.stopReason === undefined) this.stopReason = reason;
  }

  /** Check if there are non-thinking content blocks */
  hasNonThinkingBlocks(): boolean {
    for (const block of this.activeBlocks.values()) {
      if (block.blockType !== 'thinking') return true;
    }
    return false;
  }

  /** Get final stop_reason */
  getStopReason(): string {
    if (this.stopReason) return this.stopReason;
    if (this.hasToolUse) return 'tool_use';
    return 'end_turn';
  }

  /** Handle message_start event */
  handleMessageStart(event: Record<string, unknown>): SseEvent | undefined {
    if (this.messageStarted) {
      return undefined;
    }
    this.messageStarted = true;
    return createSseEvent('message_start', event);
  }

  /** Handle content_block_start event */
  handleContentBlockStart(
    index: number,
    blockType: string,
    data: Record<string, unknown>,
  ): SseEvent[] {
    const events: SseEvent[] = [];

    // If tool_use block, auto-close previous text blocks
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

    // Check if block already exists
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

  /** Handle content_block_delta event */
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

  /** Handle content_block_stop event */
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
   * Close all open (started, not stopped) content blocks, returning their
   * `content_block_stop` events. Shared by the normal terminal (`generateFinalEvents`)
   * and the error terminal (which closes blocks but emits NO message_delta/message_stop).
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

  /** Generate final event sequence */
  generateFinalEvents(
    inputTokens: number,
    outputTokens: number,
    hookEvent: UsageFinishEventImpl,
  ): SseEvent[] {
    const events: SseEvent[] = this.closeOpenBlocks();

    // Send message_delta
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

    // Send message_stop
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
   * True once a *complete* tool_use (isComplete) has been processed — even one
   * whose input object is empty, e.g. a no-required-args tool like
   * `browser_snapshot` the model calls with `{}`. Mirrors the non-stream path,
   * which pushes a tool_use only on isComplete and thus surfaces such a call as
   * real content. `hasContent()` reads it so a complete empty-input tool call is
   * NOT misclassified as a silent empty stream (which would retry then bogus-503,
   * while the non-stream path returns 200). A *truncated* tool frame
   * (isComplete=false) never sets this; a zero-input shell remains deterministic empty.
   */
  sawCompletedToolUse: boolean;
  /**
   * Tool input is buffered by call id until isComplete. Claude Code parses and
   * executes completed blocks before looking at the final stop_reason, so merely
   * changing it to max_tokens still exposes truncated JSON as an executable call.
   * No block index/start/delta is emitted for a pending call. Text keeps streaming;
   * input bytes still count towards usage and deterministic-truncation detection.
   */
  private readonly pendingToolCalls = new Map<string, { name: string; chunks: string[] }>();
  private readonly toolUseSequence = new ToolUseSequence();
  /**
   * **网关自己**掐断了上游:客户端断连后主动 abort(`ABORT_UPSTREAM_ON_DISCONNECT`),
   * 或 post-disconnect drain grace 到期我们 destroy 了 socket。两者都会让正在传输的
   * tool_use 停在「无 isComplete」上——那是那行代码的必然结果,不是上游故障。
   *
   * 终结段据此把截断日志改成自伤归因(同「网关自己造成的结果不记 error」那条规范)。
   * 不改 stop_reason:`max_tokens` 对残缺调用依然是正确终态,只是没人在读了。
   */
  gatewayTruncatedUpstream = false;
  /**
   * 上游发过 `metadataEvent`(生成**正常收尾**的标记,见 `kiro/model/events/base.ts`
   * 该 case 的头注释)。它是「说完了」与「说到一半干净 EOF」之间**唯一**可判的信号:
   * EOF 落在帧边界时没有残留半帧、`assertComplete()` 天然通过,而客户端把 `end_turn`
   * 当任务完成 —— 实测真实 Claude Code 对一个 12 步任务只做 4 步就 `exit 0`。
   * 终结段据此把「有内容、无错误、却没见过尾帧」收窄成 `max_tokens`,让客户端续接
   * (Responses 映射为 `incomplete`)。只在 `hasContent()` 为真时施加:零内容仍归
   * 判空路径。
   */
  private sawMetadata = false;
  toolBlockIndices: Map<string, number>;
  toolNameMap: Map<string, string>;
  thinkingEnabled: boolean;
  /**
   * A thinking phase happened on **either** path — legacy `<thinking>` framing
   * or a native `reasoningContentEvent` that could surface. This is the single
   * spelling of that predicate; don't re-derive it from `thinkingBlockIndex` /
   * `sawReasoningContent` at a use site. `hasContent()` (stream-handler and the
   * OpenAI transport) and the thinking-only `max_tokens` terminal both read it,
   * and a second spelling lets silent-failure detection drift away from
   * termination — they must agree.
   */
  thinkingExtracted: boolean;
  thinkingBlockIndex: number | undefined;
  textBlockIndex: number | undefined;
  /** Shared incremental parser for the legacy text-framed thinking protocol. */
  private legacyThinkingDecoder: LegacyThinkingDecoder | undefined;
  /**
   * kiro-cli 2.6.0+ 原生 reasoning 路径状态。
   *
   * `sawReasoningContent` 在第一个**有内容**（text 或 signature）的原生帧上置位，
   * 负责锁定 native 模式、结算 legacy 相位、开 content block、参与 thinking-only
   * 终态。空/redacted 帧不置位也不做任何事——理由见 `processReasoningContent`。
   *
   * `reasoningBlockIndex` 记录当前 thinking content block 的 SSE index。
   */
  sawReasoningContent: boolean;
  reasoningBlockIndex: number | undefined;
  /**
   * GPT / ergo 的签名推理帧(`{text:"...", signature}` 或 `{redactedContent}`)是不透明的:文本只是
   * 占位,绝不作为 thinking 展示,但要原样保留供下一轮回传(见 `stream/opaque-reasoning.ts`)。
   * Claude 走 `processReasoningContent` 的明文 thinking 路径,没有这个累积器。
   * ⚠ 这一帧在 tool_use **之后**、响应末尾才到,消费方只能在收尾时读 `opaqueReasoning`。
   */
  private readonly opaqueReasoningAcc: OpaqueReasoningAccumulator | undefined;
  /**
   * Raw kiro metering payload from upstream. Surfaced to plugins via the
   * UsageFinishEvent meta keys (`kiro.creditsUsed`, etc.); core itself does
   * NOT consume this for wire format.
   */
  kiroMeteringRaw: KiroMeteringData | undefined;
  /** Plugin hook bus — invoked on finalization to let plugins shape wire usage. */
  readonly hookBus: HookBus;
  /**
   * 最后一次 usage-finish hook 事件（`generateFinalEvents` 内构造并 run 后存下）。
   * 供 OpenAI 流式 `finalTerminal` 经 `resolvePluginUsageExtensions` 取 plugin 扩展——
   * 因为 hookEvent 在 `generateFinalEvents` 内部创建，transport 外部拿不到。Claude 侧
   * 不读它（直接用 `generateFinalEvents` 内的局部 hookEvent）。
   */
  usageFinishEvent: UsageFinishEventImpl | undefined;
  /**
   * 泄漏工具调用文本救援（tool-call-text.ts）。上游偶发把模型的工具调用当
   * 纯文本从 assistantResponseEvent 发下来；检测器把文本通道里格式完整的
   * 泄漏块就地解析回真正的 tool_use block。undefined = 关闭（纯透传）。
   */
  private readonly toolCallDetector: ToolCallTextDetector | undefined;
  /** 事件类型计数器（debug 日志用） */
  private eventCounts: Map<string, number> = new Map();
  /**
   * 本次流里上游宣告过的 tool_use 名字（已反映射回原名）。空流诊断的关键
   * 线索：确定性空流的实测形态是「toolUseEvent 空壳帧（有名字无参数）+
   * 立即断流」——名字能把毒源范围从整个会话缩小到某个具体工具的调用点。
   */
  readonly seenToolUseNames = new Set<string>();
  /**
   * 上游在流中途发来的 Error / Exception 帧(非 ContentLength)。置位后由
   * handler 终结段判定 committed:已 commit → 发 in-band `error` 事件、未 commit
   * → 发 502,绝不静默截断成「看似完整的 message_stop」。原始 code/message
   * 只在 case 里记日志,不进 wire(防泄漏)。processKiroEvent 看不到 committed,
   * 故置标志、由 handler 收口。
   */
  private pendingUpstreamError: PendingUpstreamError | undefined;
  /**
   * 上游出现过的未识别 event-type 字符串(去重)。前向兼容诊断:上游若新增
   * *带内容的* event-type,会在「完成」日志的 `unknown_event_types` 字段冒出来,
   * 而非无声落入 Unknown 被丢。(`metadataEvent` 是已知事件,见 `sawMetadata`。)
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
    this.thinkingBlockIndex = undefined;
    this.textBlockIndex = undefined;
    this.legacyThinkingDecoder = thinkingEnabled ? new LegacyThinkingDecoder() : undefined;
    this.sawReasoningContent = false;
    this.reasoningBlockIndex = undefined;
    this.opaqueReasoningAcc = OpaqueReasoningAccumulator.forModel(model);
    this.kiroMeteringRaw = undefined;
    this.pendingUpstreamError = undefined;
    this.hookBus = hookBus;
    this.usageFinishEvent = undefined;
    this.toolCallDetector = rescueRegistry ? new ToolCallTextDetector(rescueRegistry) : undefined;
  }

  /** Create message_start event data */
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
   * Generate initial events (message_start + optional text block start).
   *
   * When thinking is enabled, don't create text block at init time.
   * Thinking block (index 0) must come before text block (index 1).
   */
  generateInitialEvents(): SseEvent[] {
    const events: SseEvent[] = [];

    // message_start
    const msgStart = this.createMessageStartEvent();
    const event = this.stateManager.handleMessageStart(msgStart);
    if (event) events.push(event);

    // If thinking enabled, don't create text block here
    if (this.thinkingEnabled) return events;

    // Create initial text block (only when thinking is not enabled)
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

  /** 事件类型计数快照（空流诊断日志用） */
  getEventCounts(): Record<string, number> {
    return Object.fromEntries(this.eventCounts);
  }

  /**
   * 本次 attempt 的上游 Error/Exception 帧(非 ContentLength)或读流/解码异常;undefined
   * 表示没有。纯读——`ctx` 每 attempt 重建、读后即弃,无需清空。两处消费:重试
   * 循环 break 条件(显式上游错误是确定性终止、不当空流重试,免白烧 credit),
   * 以及终结段决定向客户端明确报错(而非静默截断)。
   */
  getPendingUpstreamError(): PendingUpstreamError | undefined {
    return this.pendingUpstreamError;
  }

  /**
   * A failed body read is a failed response, even if earlier frames contained
   * useful text. Route it through the same terminal error path as an explicit
   * upstream error; logging alone would turn a reset socket into end_turn.
   * Preserve any more specific error frame received before the socket failed.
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

  /** Process Kiro event and convert to Claude SSE events */
  processKiroEvent(event: Event): SseEvent[] {
    this.eventCounts.set(event.kind, (this.eventCounts.get(event.kind) ?? 0) + 1);

    // Once a frame/stream or explicit upstream error proves this response failed,
    // recovery is for accounting only. Joining later text/thinking to the valid
    // prefix would conceal the missing span, just as completing a damaged tool
    // would conceal missing arguments. Still drain metadata and error frames.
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
        // 记下待发错误(含 retryable 分类),由 handler 终结段按 committed 状态明确
        // 报错(in-band error 或 502/503),而非静默截断成 message_stop。
        this.recordUpstreamError(classifyUpstreamErrorEvent(event));
        return [];

      case 'Exception': {
        getLogger().warn(`Received exception event: ${event.exceptionType} - ${event.message}`);
        // 分类器把 ContentLengthExceededException 判为良性(返回 undefined)= 合法的
        // max_tokens 终止;其余归为待发错误,由 handler 终结段明确报错。
        const classified = classifyUpstreamErrorEvent(event);
        if (classified === undefined) {
          this.stateManager.setStopReason('max_tokens');
        } else {
          this.recordUpstreamError(classified);
        }
        return [];
      }

      case 'Metadata':
        // 只取「出现过」;它的 stopReason 不可信(带工具时也报 END_TURN),终态
        // 由网关推断。错误路径也要吃到它:pendingUpstreamError 的过滤只拦内容帧。
        this.sawMetadata = true;
        return [];

      case 'Unknown':
        // 未识别 event-type:payload 无对应下游语义、不下发,但类型名要记下供「完成」
        // 日志观测(前向兼容),不能无声丢弃。
        this.unknownEventTypes.add(event.eventType);
        return [];

      default:
        // Event 是封闭联合:新增一个 kind 会在此变成编译错误,而非被静默丢弃。
        return assertNever(event);
    }
  }

  /** Process assistant response event */
  private processAssistantResponse(content: string): SseEvent[] {
    if (!content) return [];

    // Estimate tokens
    this.outputTokens += estimateTokens(content);

    // 原生 reasoning 路径已经发了 thinking content block。第一次切到普通文本
    // 时先关 thinking block，让 text block 正确接续在它后面（index 顺序保证）。
    const prefixEvents = this.closeReasoningBlockIfOpen();

    // thinking enabled 走 legacy `<thinking>` 标签路径，否则走统一 text_delta。
    const textEvents = this.thinkingEnabled
      ? this.processContentWithThinking(content)
      : this.createTextDeltaEvents(content);

    // closeReasoningBlockIfOpen() 绝大多数帧返回空数组（没有待关的 reasoning
    // block），此时直接返回 textEvents，省掉每帧一次 concat 的数组分配。
    return prefixEvents.length === 0 ? textEvents : prefixEvents.concat(textEvents);
  }

  /**
   * 处理 kiro-cli 2.6.0+ 的 `reasoningContentEvent`。
   *
   * 与"手搓 `<thinking>` 标签"路径区别：
   *   - 上游用独立 event-type 显式给出 thinking 内容，不需要 legacy 文本解码
   *   - payload 可能带 signature 字段（最后一个 chunk），对应 Anthropic
   *     `signature_delta` 协议——透传给下游可用于 multi-turn thinking continuation
   *
   * 任意原生帧（含空/redacted）都锁定 native 模式、退掉 legacy decoder——GPT 的
   * `extractThinking` 虽已由 `responseThinkingEnabled` 在 handler 侧静态关掉，
   * 这条运行时信号是万一模型别名漏判时的最后一道防线。
   *
   * ★ 但空帧只能作废**尚未落定**的 legacy 分类，两条边界不能越:
   *   1. **绝不打断已经开着的 thinking 块**（`hasOpenThinking`）。上游偶发空
   *      reasoning 帧；强行关块会把剩下的私有推理连同字面 `</thinking>` 一起
   *      推进可见文本通道。开过块 = 分类已落定，没有内容的帧不足以推翻它。
   *   2. **绝不 flush 救援检测器**。那只在真要开 thinking block 时才需要（为了
   *      保住 wire order），在这里做会把跨帧的泄漏工具调用候选拦腰截断，本该
   *      救回来的 tool_use 变成裸文本——而 GPT 的推理帧到这里一律是空帧
   *      (见 `processKiroEvent`)。
   */
  private processReasoningContent(text: string, signature: string | undefined): SseEvent[] {
    const events: SseEvent[] = [];

    if (this.legacyThinkingDecoder && !this.legacyThinkingDecoder.hasOpenThinking) {
      const decoder = this.legacyThinkingDecoder;
      this.legacyThinkingDecoder = undefined;
      events.push(...this.processLegacyThinkingItems(decoder.boundary('native_takeover')));
    }

    // 无可 surface 的内容 → 到此为止（尤其不碰救援检测器，理由见上）。
    if (!text && !signature) return events;

    if (!this.sawReasoningContent) {
      this.sawReasoningContent = true;
      this.thinkingExtracted = true;

      // Native reasoning arriving after assistant text is an upstream ordering
      // violation. Settling here keeps wire order from becoming
      // text-prefix → native-thinking → text-suffix.
      events.push(...this.settleTextPhases('native_takeover'));

      // 关闭可能已开的 text block（理论上 thinkingEnabled 时初始不会开 text，
      // 这里保险起见做检查）
      if (
        this.textBlockIndex !== undefined &&
        this.stateManager.isBlockOpenOfType(this.textBlockIndex, 'text')
      ) {
        const stop = this.stateManager.handleContentBlockStop(this.textBlockIndex);
        if (stop) events.push(stop);
        this.textBlockIndex = undefined;
      }

      // 开 thinking block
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

  /** 关闭原生 reasoning thinking block（若已开）。在 AssistantResponse / ToolUse 边界调用。 */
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

  /** Process content with thinking blocks */
  private processContentWithThinking(content: string): SseEvent[] {
    // No decoder means legacy framing can no longer apply: thinking was never
    // enabled, native reasoning took over (any event counts, including a
    // redacted one), or the decoder settled into plain text.
    if (!this.legacyThinkingDecoder) return this.createTextDeltaEvents(content);

    const events = this.processLegacyThinkingItems(this.legacyThinkingDecoder.feed(content));
    if (this.legacyThinkingDecoder.isPassthrough) this.legacyThinkingDecoder = undefined;
    return events;
  }

  /** Route decoder output while preserving Anthropic content-block ordering. */
  private processLegacyThinkingItems(items: LegacyThinkingDecoderItem[]): SseEvent[] {
    const events: SseEvent[] = [];

    for (const item of items) {
      switch (item.type) {
        case 'thinking_start': {
          this.thinkingExtracted = true;
          const thinkingIndex = this.stateManager.nextBlockIndex();
          this.thinkingBlockIndex = thinkingIndex;
          events.push(
            ...this.stateManager.handleContentBlockStart(thinkingIndex, 'thinking', {
              type: 'content_block_start',
              index: thinkingIndex,
              content_block: { type: 'thinking', thinking: '' },
            }),
          );
          break;
        }
        case 'thinking':
          if (item.text && this.thinkingBlockIndex !== undefined) {
            events.push(this.createThinkingDeltaEvent(this.thinkingBlockIndex, item.text));
          }
          break;
        case 'thinking_end':
          // No need to set thinkingExtracted — the decoder cannot emit an end
          // without the matching start that already set it.
          if (this.thinkingBlockIndex !== undefined) {
            // Empty terminal delta: downstream clients use it as a final
            // thinking flush signal.
            events.push(this.createThinkingDeltaEvent(this.thinkingBlockIndex, ''));
            const stop = this.stateManager.handleContentBlockStop(this.thinkingBlockIndex);
            if (stop) events.push(stop);
          }
          break;
        case 'text':
          if (item.text) events.push(...this.createTextDeltaEvents(item.text));
          break;
      }
    }

    return events;
  }

  /**
   * Create text_delta events.
   *
   * 文本通道的统一入口：救援检测器开启时，所有文本先经过它——普通文本原样
   * 透传，检出的泄漏工具调用块被转成真正的 tool_use block（复用底层
   * tool block 发射与名字反映射）。
   */
  createTextDeltaEvents(text: string): SseEvent[] {
    if (!this.toolCallDetector) return this.emitTextDeltaEventsRaw(text);
    return this.processDetectorItems(this.toolCallDetector.feed(text));
  }

  /** 把检测器输出的有序 text/call 项转成 SSE 事件 */
  private processDetectorItems(items: DetectorItem[]): SseEvent[] {
    const events: SseEvent[] = [];
    for (const item of items) {
      if (item.type === 'text') {
        if (item.text) events.push(...this.emitTextDeltaEventsRaw(item.text));
      } else {
        // 合成救援调用直接走无边界副作用的底层 emitter。若回调 public
        // processToolUse，会重入 decoder/tool-detector 的 boundary flush。
        // 注：这段文本的 token 已在 processAssistantResponse 按原文估算过，
        // emitToolUseBlock 会再按 input 长度累一次——输出估算轻微偏高，可接受
        // （usage 以上游 contextUsage / metering 为准）。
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
   * 底层 text_delta 发射（不经过救援检测器）。
   *
   * Creates text block if not yet created.
   * When tool_use auto-closes text block, subsequent text auto-creates a new block.
   */
  private emitTextDeltaEventsRaw(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    if (text) this.sawVisibleText = true;

    // If current text_block_index points to a closed block, discard and create new
    if (this.textBlockIndex !== undefined) {
      if (!this.stateManager.isBlockOpenOfType(this.textBlockIndex, 'text')) {
        this.textBlockIndex = undefined;
      }
    }

    // Get or create text block index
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

    // Send content_block_delta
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

  /** Create thinking_delta event */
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

  /** Process tool use event */
  processToolUse(toolUse: Extract<Event, { kind: 'ToolUse' }>): SseEvent[] {
    const events: SseEvent[] = [];

    // 原生 reasoning 路径：tool_use 出现前先关 thinking block
    events.push(...this.closeReasoningBlockIfOpen());

    // A real structured tool event is a strong out-of-band phase boundary.
    events.push(...this.settleTextPhases('tool_boundary'));

    events.push(...this.emitToolUseBlock(toolUse));
    return events;
  }

  /**
   * Settle both text-phase parsers, in the one order that keeps wire output
   * correct: legacy decoder first, rescue detector second.
   *
   * The order is not arbitrary and must not be inverted. Settling the decoder
   * releases buffered visible text, which then has to pass through rescue like
   * any other text; flushing rescue first would strand that text after the
   * block it belongs before. Every caller is a phase boundary — a structured
   * tool event, native reasoning taking over, or end of stream — so keeping
   * one function is what makes the ordering checkable rather than a rule
   * restated at each site.
   *
   * Retiring the decoder afterwards is unconditional: `finish` is terminal, and
   * `boundary()` leaves it in the plain-text state for every other reason, so
   * it can no longer change a classification either way. Later text goes
   * straight down the passthrough branch in `processContentWithThinking`.
   */
  private settleTextPhases(reason: LegacyThinkingBoundaryReason | 'finish'): SseEvent[] {
    const events: SseEvent[] = [];

    if (this.legacyThinkingDecoder) {
      const decoder = this.legacyThinkingDecoder;
      this.legacyThinkingDecoder = undefined;
      events.push(
        ...this.processLegacyThinkingItems(
          reason === 'finish' ? decoder.finish() : decoder.boundary(reason),
        ),
      );
    }

    // Synthetic calls produced by this flush use emitToolUseBlock and so
    // cannot re-enter this method.
    if (this.toolCallDetector) {
      events.push(...this.processDetectorItems(this.toolCallDetector.flush()));
    }

    return events;
  }

  /** 上游是否发过生成正常收尾的 `metadataEvent`(见 `sawMetadata` 字段注释)。 */
  sawUpstreamMetadata(): boolean {
    return this.sawMetadata;
  }

  /** 流式侧的 `computeHasContent`(谓词与分项集合的定义在那边,这里只填观测值)。 */
  hasContent(): boolean {
    return computeHasContent({
      sawOutputBytes: this.outputTokens > 0,
      thinkingExtracted: this.thinkingExtracted,
      sawCompletedToolUse: this.sawCompletedToolUse,
    });
  }

  /**
   * 有没有「宣告了却从未收到 `isComplete`」的 tool_use。**上游截断这件事的直接事实**,
   * 给 stream-handler 判定确定性空流用。
   *
   * 别用 `stop_reason === 'tool_use'` 代替:空壳截断时终态恰好兜底成 `tool_use`,两个
   * 模块会被一条字符串巧合绑住——`generateFinalEvents` 一旦把这类终态改掉,handler 那边
   * 就静默失去识别能力、那批请求开始烧重试预算,而两处代码谁也看不出依赖关系。问事实,
   * 别问终态。
   */
  hasIncompleteToolUse(): boolean {
    return this.pendingToolCalls.size > 0;
  }

  /** Emit a tool block without touching legacy/native or rescue boundaries. */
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
    // Recovery may find a completion frame after dropping a corrupt input frame.
    // Such a call is no longer trustworthy, even though isComplete arrived.
    if (this.pendingUpstreamError) return events;
    parseCompletedToolInput(input, this.allowRawToolInputs?.has(pending.name));
    this.sawCompletedToolUse = true;

    // Get or allocate block index
    let blockIndex = this.toolBlockIndices.get(toolUse.toolUseId);
    if (blockIndex === undefined) {
      blockIndex = this.stateManager.nextBlockIndex();
      this.toolBlockIndices.set(toolUse.toolUseId, blockIndex);
    }

    // Send content_block_start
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
   *
   * `emitMessageTerminal` (default true) → the normal success terminal
   * (message_delta + message_stop). Pass `false` when an in-band `error` event
   * will follow (mid-stream upstream error, post-commit): open blocks are still
   * closed and the billing hook still runs, but the success-signalling
   * message_delta/message_stop are suppressed.
   */
  async generateFinalEvents(emitMessageTerminal = true): Promise<SseEvent[]> {
    const events: SseEvent[] = [];

    // 原生 reasoning 路径兜底：如果上游只发了 reasoningContentEvent，
    // 没有 assistantResponseEvent / toolUseEvent，thinking block 还开着。
    // stream 结束前先补关。
    events.push(...this.closeReasoningBlockIfOpen());

    // Decoder first: an unclosed legacy block stays thinking and therefore can
    // never be materialized as a leaked tool call. Then the rescue detector
    // settles — 流结束时仍在缓冲的候选块在这里定型，完整的泄漏块转成 tool_use
    //（真实泄漏几乎总是终止在流尾），非泄漏候选与结构悬空的截断块都按文本
    // 原样吐回（永不丢弃，见 tool-call-text.ts 文件头）。
    events.push(...this.settleTextPhases('finish'));

    // ★ 截断的 tool_use 绝不能谎报成 `tool_use`
    // (踩坑「截断 tool_use 必须阻止残缺调用到达客户端」)。
    //
    // 上游偶发「宣告 tool_use、发了几段 input 分片、却从未发 isComplete」就断流。
    // 若已产出可见文本,流不判空 → 走正常终结段;不拦的话 `closeOpenBlocks()` 补
    // content_block_stop、stop_reason 兜底成 `tool_use`,客户端拿到「看似完整、实则
    // JSON 残缺」的调用,解析必然失败(Claude Code 报 `InputValidationError: JSON
    // parse failed`,用户侧表现为「首次调用某工具参数错误、重试就好」)。
    //
    // Buffered calls without isComplete never reach the wire. max_tokens describes
    // the incomplete response; by itself it cannot prevent clients executing a
    // malformed block before inspecting the terminal (verified with Claude Code).
    //
    // ★ `hasContent()` 是**必要**守卫,不是保险:上游只发「有名字、零 input」的 tool
    // 帧时三项都不置位 → hasContent() 为假 → 那是确定性空流,由 stream-handler 单次
    // 定案、不耗重试预算(踩坑「空流有界重试」)。它问的是 `hasIncompleteToolUse()`
    // 这个事实,不依赖此处的终态;两种截断形态的**分工**:有 input 分片的才走这里改
    // max_tokens。
    if (this.hasIncompleteToolUse() && this.hasContent()) {
      this.stateManager.setStopReasonIfUnset('max_tokens');
      // ★ 归因必须分开:是**我们**掐断的上游时,这条不能算上游故障。运维拿
      // `upstream truncated tool_use` 当「客户端报工具参数错误」的第一排查点
      // (PITFALLS「客户端报 InputValidationError 怎么查」),自伤事件混进同一个 msg
      // 会让那条 runbook 每次断连都误报一次。故换 msg + 降级到 info,保留
      // self_inflicted 字段便于统计。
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

    // ★ 有内容、无错误、却从未见 `metadataEvent` = 正文在帧边界干净 EOF(见 `sawMetadata`
    // 字段注释)。放在截断 tool_use 之后、thinking-only 占位之前:前者已定 max_tokens
    // 时这里是幂等的;后者依赖这里先定终态,才能给「只有 thinking 就断了」补占位文本。
    // 错误路径不进来:显式错误帧 / 读流损坏走 in-band error 终结,与「说到一半」是两回事。
    if (!this.sawMetadata && !this.pendingUpstreamError && this.hasContent()) {
      this.stateManager.setStopReasonIfUnset('max_tokens');
      const fields = {
        stop_reason: this.stateManager.getStopReason(),
        saw_visible_text: this.sawVisibleText,
        saw_completed_tool_use: this.sawCompletedToolUse,
        self_inflicted: this.gatewayTruncatedUpstream,
      };
      // 自伤归因同截断 tool_use:是我们掐断的上游就不算上游故障、降 info。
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

    // GPT / ergo 的不透明推理以 `redacted_thinking` 块下发(见 `redactedThinkingBlock`)。它晚于 tool_use
    // 到达,只能排在已发的块之后;OpenAI 两个编码器不认这种块,由 Responses 另走 encrypted_content。
    // 错误收尾(emitMessageTerminal=false)不发:那条响应本身不完整,不该进历史。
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

    // Use contextUsageEvent input_tokens if available, otherwise estimated
    const finalInputTokens = this.contextInputTokens ?? this.inputTokens;

    // 物化一次:hook meta 与下面的 stream statistics 日志共用同一份快照。别在其中
    // 一处直接读 `this.eventCounts` —— `getEventCounts()` 是对外唯一访问器,
    // 绕过它的那一处会在访问器将来加过滤/缓存时与 hook meta 悄悄分叉。
    const finalEventCounts = this.getEventCounts();

    // Build the hook event surface for plugins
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
    // 存下供 OpenAI 流式 finalTerminal 取 plugin 扩展（见字段注释）。Claude 侧不读。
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

/** Simple token estimation */
function estimateTokens(text: string): number {
  let chineseCount = 0;
  let otherCount = 0;

  for (const c of text) {
    // for-of 字符串迭代的每个元素都是完整 code point，`codePointAt(0)` 永远有值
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
