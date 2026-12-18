/** 发送层眼中的请求:`KiroRequest` 对象,以及 provider 序列化后的 GAR body。 */

import { createConversationState } from '../../src/kiro/model/requests/conversation.js';
import { type KiroRequest, toWireKiroRequest } from '../../src/kiro/model/requests/kiro.js';

/** provider 会发出的 GAR body(未补 profileArn / 会话模式)。 */
export function wireJson(request: KiroRequest): string {
  return JSON.stringify(toWireKiroRequest(request));
}

/** 直接调 handler 时的占位请求;替身 provider 不看它。 */
export const STUB_KIRO_REQUEST: KiroRequest = {
  conversationState: createConversationState('stub'),
};
