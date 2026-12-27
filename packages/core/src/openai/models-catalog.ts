/**
 * OpenAI `GET /openai/v1/models`:与 Claude 端点列同一批条目(`listedModels`),转成 OpenAI 形状,
 * `owned_by` 沿用条目自身的值(gpt→openai,claude→anthropic)。
 */

import { listedModels } from '../claude/models-catalog.js';
import type { Model } from '../claude/types.js';
import type { OpenAiModel, OpenAiModelsResponse } from './types.js';

/** 把 Claude 目录条目转成 OpenAI model 形状。 */
function toOpenAiModel(m: Model): OpenAiModel {
  return {
    id: m.id,
    object: 'model',
    created: m.created,
    owned_by: m.owned_by,
  };
}

/** OpenAI `/models` 响应(list 形状);`available` 同 `listedModels`。 */
export function getOpenAiModelsResponse(
  available: ReadonlySet<string> | undefined,
): OpenAiModelsResponse {
  return { object: 'list', data: listedModels(available).map(toOpenAiModel) };
}
