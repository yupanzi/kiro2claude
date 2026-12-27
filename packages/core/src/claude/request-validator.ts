/**
 * Request-level normalization the zod schema can't express: the thinking
 * override from model name, which mutates `payload.thinking` after parse.
 */

import { getLogger } from '../shared/logger.js';
import type { MessagesRequest } from './types.js';

/**
 * Check model name for a "thinking" suffix and turn thinking on.
 *
 * `-thinking` 后缀 = `thinking:{type:"adaptive"}`,effort 取客户端的 `output_config.effort`,没给则按
 * 模型默认档位(`defaultEffort`)。这里不区分模型,各模型的 wire 形态见 converter 的 `MODEL_TRAITS`。
 *
 * Mutates `payload.thinking` on purpose: the converter reads it without knowing
 * about the model-name convention.
 */
export function overrideThinkingFromModelName(payload: MessagesRequest): void {
  const modelLower = payload.model.toLowerCase();
  if (!modelLower.includes('thinking')) return;

  getLogger().info({
    msg: 'thinking override from model name',
    model: payload.model,
    thinking_type: 'adaptive',
  });

  payload.thinking = { ...payload.thinking, type: 'adaptive' };
}
