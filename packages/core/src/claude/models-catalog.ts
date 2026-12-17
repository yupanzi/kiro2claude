/**
 * Static model catalog for `GET /claude/v1/models`.
 *
 * The catalog is a literal data table — when Claude ships a new model,
 * add an entry here and re-run `pnpm test`.
 */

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
  {
    id: 'claude-opus-5',
    object: 'model',
    created: 1784505600,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 5',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-5-thinking',
    object: 'model',
    created: 1784505600,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 5 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-8',
    object: 'model',
    created: 1779840000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.8',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-8-thinking',
    object: 'model',
    created: 1779840000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.8 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-7',
    object: 'model',
    created: 1776384000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.7',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-7-thinking',
    object: 'model',
    created: 1776384000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.7 (Thinking)',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-6',
    object: 'model',
    created: 1770336000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.6',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-opus-4-6-thinking',
    object: 'model',
    created: 1770336000,
    owned_by: 'anthropic',
    display_name: 'Claude Opus 4.6 (Thinking)',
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
  {
    id: 'claude-sonnet-4-6',
    object: 'model',
    created: 1771372800,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 4.6',
    type: 'chat',
    max_tokens: 64000,
  },
  {
    id: 'claude-sonnet-4-6-thinking',
    object: 'model',
    created: 1771372800,
    owned_by: 'anthropic',
    display_name: 'Claude Sonnet 4.6 (Thinking)',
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
  // GPT-5.6 系列（OpenAI，kiro-cli 2.12.1 起）。走与 Claude 完全相同的上游
  // conversationState wire，故经 `/claude/v1` 也可用（mapModel 处理）；同时是
  // `/openai/v1` 的一等公民。created = 2026-07-13 发布日。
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
  // Amazon Ergo 1.0(预览,仅文本)。上游不给发布日期,created 取首次在 ListAvailableModels 里见到的
  // 日期(2026-12-17)。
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

/** Shape the catalog as the `list`-typed response expected by clients. */
export function getModelsResponse(): ModelsResponse {
  return {
    object: 'list',
    data: MODELS,
  };
}
