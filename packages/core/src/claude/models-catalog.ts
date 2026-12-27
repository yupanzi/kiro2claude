/**
 * 网关的模型目录(两个协议的 `GET /models` 共用);加模型在这里加一条。`/models` 只列账号此刻可用的
 * 条目,来源见 `kiro/available-models.ts`。
 */

import { mapModel } from './converter.js';
import type { Model, ModelsResponse } from './types.js';

/** Full list of Claude model identifiers exposed by this proxy. */
export const MODELS: Model[] = [
  // created = 2026-09-22 发布日
  {
    id: 'claude-opus-5-5',
    object: 'model',
    created: 1790035200,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 5.5',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-5-5-thinking',
    object: 'model',
    created: 1790035200,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 5.5 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  // created = 2026-09-28 发布日
  {
    id: 'claude-sonnet-5-5',
    object: 'model',
    created: 1790553600,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 5.5',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-sonnet-5-5-thinking',
    object: 'model',
    created: 1790553600,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 5.5 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-sonnet-5',
    object: 'model',
    created: 1781481600,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 5',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-sonnet-5-thinking',
    object: 'model',
    created: 1781481600,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 5 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  // created = 2026-10-07 发布日
  {
    id: 'claude-haiku-5-5',
    object: 'model',
    created: 1791331200,
    owned_by: 'anthropic',
    display_name: 'Claude Haiku 5.5',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-haiku-5-5-thinking',
    object: 'model',
    created: 1791331200,
    owned_by: 'anthropic',
    display_name: 'Claude Haiku 5.5 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  // GPT-5.6（OpenAI）：与 Claude 同一上游 wire，`/claude/v1` 与 `/openai/v1` 都可用。
  // created = 2026-07-13 发布日。
  {
    id: 'gpt-5.6-sol',
    object: 'model',
    created: 1783900800,
    owned_by: 'openai',
    display_name: 'GPT-5.6 Sol',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'gpt-5.6-terra',
    object: 'model',
    created: 1783900800,
    owned_by: 'openai',
    display_name: 'GPT-5.6 Terra',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'gpt-5.6-luna',
    object: 'model',
    created: 1783900800,
    owned_by: 'openai',
    display_name: 'GPT-5.6 Luna',
    type: 'chat',
    max_tokens: 64000,
  },
  // Amazon Ergo:上游不给发布日期,created 取首次在 ListAvailableModels 里见到的日期(2026-12-17)。
  {
    id: 'amazon-ergo',
    object: 'model',
    created: 1797465600,
    owned_by: 'amazon',
    display_name: 'Amazon Ergo 1.0 (Preview)',
    type: 'chat',
    max_tokens: 64000,
  },
];

/** 目录与账号可用模型(上游 id)的交集,`-thinking` 变体随基础模型;`available` 为 undefined 时列全量。 */
export function listedModels(available: ReadonlySet<string> | undefined): Model[] {
  if (available === undefined) return MODELS;
  return MODELS.filter((m) => {
    const upstreamId = mapModel(m.id);
    return upstreamId !== undefined && available.has(upstreamId);
  });
}

export function getModelsResponse(available: ReadonlySet<string> | undefined): ModelsResponse {
  return { object: 'list', data: listedModels(available) };
}
