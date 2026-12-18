/** 发送层眼中的请求:`KiroRequest` 对象,以及 provider 序列化后的 GAR body。 */

import {
  type ConversationState,
  createUserInputMessage,
} from '../../src/kiro/model/requests/conversation.js';
import { type KiroRequest, toWireKiroRequest } from '../../src/kiro/model/requests/kiro.js';

/** provider 会发出的 GAR body(未补 profileArn / 会话模式)。 */
export function wireJson(request: KiroRequest): string {
  return JSON.stringify(toWireKiroRequest(request));
}

/** 空会话:当前消息是空 user 消息,没有历史。 */
export function emptyConversationState(conversationId: string): ConversationState {
  return {
    conversationId,
    currentMessage: { userInputMessage: createUserInputMessage('', '') },
    history: [],
  };
}

/** 直接调 handler 时的占位请求;替身 provider 不看它。 */
export const STUB_KIRO_REQUEST: KiroRequest = {
  conversationState: emptyConversationState('stub'),
};
