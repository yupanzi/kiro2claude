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
 * 请求顶层的模型附加参数,effort 唯一生效的位置(同 KAS)。形状逐模型由 `ListAvailableModels` 的
 * `additionalModelRequestFieldsSchema` 给出:Claude `{thinking:{type, display?}, output_config:{effort},
 * max_tokens}`,GPT 与 amazon-ergo `{reasoning:{effort}}`(GPT 含 none;ergo 客户端没指定 effort 时
 * 整个不发,见 `omitDefaultEffort`)。`max_tokens` 故意不发:小 max_tokens 的客户端会在思考阶段被截断。
 */
export interface AdditionalModelRequestFields {
  thinking?: { type: 'adaptive' | 'disabled'; display?: 'summarized' | 'omitted' };
  output_config?: { effort: EffortLevel };
  reasoning?: { effort: EffortLevel | 'none' };
}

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
 * 去掉 history 里全部 `reasoningContent`;一个都没有时返回 undefined(重发无意义)。供 `RetryExecutor`
 * 在 400 `THINKING_SIGNATURE_INVALID`(典型是中途换模型)时重发一次,同 KAS。不改动传入的请求。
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
 * KiroRequest → wire 结构(`JSON.stringify` 后即 body)。不能直接 stringify:
 *
 * - `history` 的 `Message` 是带 `kind` 的 discriminated union,wire 是 untagged union
 *   (`{"userInputMessage":{...}}`)。上游目前容忍多出的 `kind`,但这是协议偏离,Smithy 后端对
 *   未知字段的处理不保证稳定。
 * - 空 `history` 不上 wire:上游有时拒收带 `"history": []` 又带 `currentMessage` 的请求。
 * - 其余空集合同 KAS 省略:空 `images` / `toolResults`;`userInputMessageContext` 全空时整个省略。
 *
 * 以上只作用于 wire 结构节点(conversationState / 各条消息 / userInputMessage / context)。工具参数
 * (`toolUses[].input`)、工具结果、工具 schema 是不透明载荷,里面的 `kind` / `images: []` 是原话,
 * 改了就篡改了历史。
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
