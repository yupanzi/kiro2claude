/**
 * 不透明推理帧的累积器:流式 `StreamContext` 与非流式 `reduceKiroResponse` 共用,两边必须同源。
 *
 * GPT 的 `reasoningContentEvent` 是 `{text:"...", signature}`——文本只是占位,真正的推理在 signature
 * 的密文里;KAS 把它原样放回 history 的 `reasoningContent.reasoningText`。所以**绝不**把这段文本当
 * thinking 展示,但要完整保留(原文 + 签名)供下一轮回传。推理联合类型的另一支 `{redactedContent}`
 * (CreateResponse 解码可能产出,见 `kiro/model/events/base.ts`)同样整块保留。
 *
 * amazon-ergo 在开头多一段不带签名的明文摘要,末尾才是同样的占位签名帧:摘要照常展示,只有签名帧
 * 进信封(`opaqueReasoningMode` 的 `signed`)。
 *
 * 一条 Kiro 消息只有一个推理槽位:文本累积到带签名的那一帧为止,多段取最后一段(同 KAS)。中间隔了
 * 正文或工具调用就是另一段推理,累积从头开始(`boundary`)——否则 ergo 的摘要会混进签名帧的原文。
 */

import type { ReasoningContent } from '../../kiro/model/requests/conversation.js';
import { mapModel, opaqueReasoningMode } from '../converter.js';
import { encodeReasoningEnvelope } from '../reasoning-envelope.js';

interface ReasoningFrame {
  text: string;
  signature: string | undefined;
  redactedContent?: string;
}

export class OpaqueReasoningAccumulator {
  private pendingText = '';
  private latest: ReasoningContent | undefined;

  private constructor(private readonly mode: 'all' | 'signed') {}

  /** 推理不以不透明签名帧回传的模型返回 undefined。 */
  static forModel(clientModel: string): OpaqueReasoningAccumulator | undefined {
    const mode = opaqueReasoningMode(clientModel);
    return mode && new OpaqueReasoningAccumulator(mode);
  }

  /** 收下一帧,返回其中可作为 thinking 展示的文本(没有则为空串)。 */
  push(event: ReasoningFrame): string {
    if (event.redactedContent) {
      this.latest = { redactedContent: event.redactedContent };
      this.pendingText = '';
      return '';
    }
    this.pendingText += event.text;
    if (event.signature) {
      this.latest = { reasoningText: { text: this.pendingText, signature: event.signature } };
      this.pendingText = '';
      return '';
    }
    return this.mode === 'signed' ? event.text : '';
  }

  /** 正文 / 工具调用到达:当前这段推理到此为止。 */
  boundary(): void {
    this.pendingText = '';
  }

  get result(): ReasoningContent | undefined {
    return this.latest;
  }
}

/**
 * Messages 下发不透明推理的 `redacted_thinking` 块(data = 网关信封,按上游 modelId 绑定):流式
 * `StreamContext.generateFinalEvents` 与非流式 handler 共用。客户端原样带回后由 converter 还原成
 * history 的 reasoningContent(同 KAS 每轮回传)。
 *
 * ⚠ 只在这条消息带工具调用时下发。这一帧在响应末尾才到、只能排在最后一块,而 Claude Code 把每个块当成
 * 一条 assistant 消息、以最后一条的文本作为 `claude -p` 的 result:纯文本答复后面再跟一个块,
 * result 就成了空串。推理的连续性只在工具循环里有用,纯文本终轮不回传的代价可以接受。
 */
export function redactedThinkingBlock(
  reasoning: ReasoningContent,
  clientModel: string,
  hasToolUse: boolean,
): { type: 'redacted_thinking'; data: string } | undefined {
  if (!hasToolUse) return undefined;
  const modelId = mapModel(clientModel);
  if (modelId === undefined) return undefined;
  return { type: 'redacted_thinking', data: encodeReasoningEnvelope(reasoning, modelId) };
}
