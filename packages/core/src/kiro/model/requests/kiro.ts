import { orderMembers, WIRE_MEMBERS } from '../../wire-order.js';
import type {
  AssistantMessage,
  ConversationState,
  EffortLevel,
  Message,
  UserInputMessageContext,
  UserMessage,
} from './conversation.js';

/**
 * 请求顶层的模型附加参数,effort 唯一生效的位置(kiro-cli KAS 也发在这里)。形状逐模型由上游
 * `ListAvailableModels` 的 `additionalModelRequestFieldsSchema` 给出:Claude 原生模型
 * `{thinking:{type, display?}, output_config:{effort}, max_tokens}`,GPT 与 amazon-ergo
 * `{reasoning:{effort}}`(GPT 含 none;ergo 客户端没指定 effort 时整个不发,见 `omitDefaultEffort`)。
 * `max_tokens` 故意不发:传了会让小 max_tokens 的客户端在思考阶段被截断。
 */
export interface AdditionalModelRequestFields {
  thinking?: { type: 'adaptive' | 'disabled'; display?: 'summarized' | 'omitted' };
  output_config?: { effort: EffortLevel };
  reasoning?: { effort: EffortLevel | 'none' };
}

/** Kiro API 请求 */
export interface KiroRequest {
  conversationState: ConversationState;
  profileArn?: string;
  /** KAS 顶层字段:subagent 会话填子 agent 的模式;主会话留空,由发送层填生效的模式(`withMainMode`) */
  agentMode?: string;
  additionalModelRequestFields?: AdditionalModelRequestFields;
}

/** 上 wire 后的用户消息:空集合已省略。 */
export type WireUserMessage = Omit<UserMessage, 'images' | 'userInputMessageContext'> & {
  images?: UserMessage['images'];
  userInputMessageContext?: Partial<UserInputMessageContext>;
};

export type WireMessage =
  | { userInputMessage: WireUserMessage }
  | { assistantResponseMessage: AssistantMessage };

/** 上 wire 的请求形状(`toWireKiroRequest` 的产物),发送层在它上面补 profileArn / 会话模式。 */
export interface WireKiroRequest extends Omit<KiroRequest, 'conversationState'> {
  conversationState: Omit<ConversationState, 'currentMessage' | 'history'> & {
    currentMessage: { userInputMessage: WireUserMessage };
    history?: WireMessage[];
  };
}

/**
 * 去掉 history 里全部 `assistantResponseMessage.reasoningContent`;一个都没有时返回 undefined
 * (重发无意义)。供 `RetryExecutor` 在上游 400 `THINKING_SIGNATURE_INVALID`(签名与当前模型/上下文
 * 不匹配,典型是中途换模型)时重发一次,与 kiro-cli KAS 同策。不改动传入的请求。
 */
export function stripReasoningContent(req: WireKiroRequest): WireKiroRequest | undefined {
  const history = req.conversationState.history;
  if (
    !history?.some(
      (m) => 'assistantResponseMessage' in m && m.assistantResponseMessage.reasoningContent,
    )
  ) {
    return undefined;
  }
  return {
    ...req,
    conversationState: {
      ...req.conversationState,
      history: history.map((m) => {
        if (!('assistantResponseMessage' in m)) return m;
        const { reasoningContent: _, ...rest } = m.assistantResponseMessage;
        return { assistantResponseMessage: rest };
      }),
    },
  };
}

/**
 * KiroRequest → Kiro API 期望的 wire 结构(`JSON.stringify` 后即上 wire 的 body)。
 *
 * ⚠️ 为什么不能直接 `JSON.stringify(req)`:
 *
 * `ConversationState.history` 里的 `Message` 是 TS 侧的 discriminated union
 * （`{ kind: 'user' | 'assistant', ... }`）。Kiro API 的线上格式是**未加标签的
 * 联合**（untagged union）—— variant 的字段直接平铺到 JSON，没有 discriminator。
 * 但 `JSON.stringify` 会天真地把 `kind` 字段也写出去，导致线上报文长这样：
 *   `{"kind":"user","userInputMessage":{...}}`
 * 而 Kiro API 期望的是：
 *   `{"userInputMessage":{...}}`
 *
 * 当前 Kiro API 对多出来的 `kind` 字段是容忍的（因此单轮对话的冒烟测试能通），
 * 但这仍然是**协议偏离**：AWS Smithy 后端对未知字段的处理策略并不保证稳定，
 * 并且任何基于字段签名的缓存/校验都会被这个"噪声字段"破坏。
 *
 * 另一个 wire 细节：Kiro 后端对空 `history` 数组的处理不稳定 —— 有时会拒绝
 * 带 `"history": []` 同时又带 `currentMessage` 的请求。所以空数组要从 wire
 * 输出里完全去掉，而不是保留一个空的 `"history": []`。
 *
 * 其余空集合同 KAS 一样不上 wire:空 `images` / `toolResults` 省略;`userInputMessageContext`
 * 里全是空集合时整个省略(KAS 没有工具结果的历史消息就不带 context)。
 *
 * ★ 以上规则只作用于 wire 结构节点(conversationState / 各条消息 / userInputMessage / context)。
 * 工具参数(`toolUses[].input`)、工具结果、工具 schema 是不透明载荷,里面的 `kind` / `images: []`
 * 是模型或工具的原话,改了就篡改了历史。
 */
export function toWireKiroRequest(request: KiroRequest): WireKiroRequest {
  const state = request.conversationState;
  return orderMembers(
    {
      ...request,
      conversationState: orderMembers(
        {
          ...state,
          currentMessage: { userInputMessage: wireUser(state.currentMessage.userInputMessage) },
          history: nonEmpty(state.history.map(wireMessage)),
        },
        WIRE_MEMBERS.conversationState,
      ),
    },
    WIRE_MEMBERS.generateAssistantResponse,
  );
}

/** 空集合换成 undefined,序列化时由 `JSON.stringify` 省略。 */
function nonEmpty<T>(items: T[] | undefined): T[] | undefined {
  return items?.length ? items : undefined;
}

function wireMessage(m: Message): WireMessage {
  return m.kind === 'user'
    ? { userInputMessage: wireUser(m.userInputMessage) }
    : {
        assistantResponseMessage: orderMembers(
          m.assistantResponseMessage,
          WIRE_MEMBERS.assistantResponseMessage,
        ),
      };
}

function wireUser(m: UserMessage): WireUserMessage {
  return orderMembers(
    {
      ...m,
      images: nonEmpty(m.images),
      userInputMessageContext: wireContext(m.userInputMessageContext),
    },
    WIRE_MEMBERS.userInputMessage,
  );
}

/** 两个集合都空才整个省略;有工具结果时空的 `tools` 照发。 */
function wireContext(
  ctx: UserInputMessageContext | undefined,
): WireUserMessage['userInputMessageContext'] {
  const toolResults = nonEmpty(ctx?.toolResults);
  if (!toolResults && !ctx?.tools?.length) return undefined;
  return orderMembers(
    {
      toolResults,
      tools: ctx?.tools?.map((t) => ({
        toolSpecification: orderMembers(t.toolSpecification, WIRE_MEMBERS.toolSpecification),
      })),
    },
    WIRE_MEMBERS.userInputMessageContext,
  );
}
