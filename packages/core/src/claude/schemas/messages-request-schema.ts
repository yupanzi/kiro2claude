/**
 * Zod schema for `POST /claude/v1/messages` request bodies.
 *
 * Permissive by design (an API-compatible proxy, not an authoritative validator):
 *
 * - Only the fields the converter needs (`model`, `max_tokens`, `messages`) are
 *   strictly typed; everything else is `z.unknown()`, normalized in `.transform()`.
 * - `messages[]` items are `z.unknown()`: content-block handling lives in
 *   `converter.ts`; duplicating it here would drift.
 * - Unknown top-level fields pass through so new Claude API fields don't bounce.
 *
 * `preprocessSystem` / `normalizeThinking` come from `types.ts`, so every consumer
 * sees identical `system` and `thinking` shapes.
 */

import { z } from 'zod';
import {
  type CountTokensRequest,
  type MessagesRequest,
  normalizeThinking,
  preprocessSystem,
} from '../types.js';

// ============================================================================
// MessagesRequest schema
// ============================================================================

export const messagesRequestSchema = z
  .object({
    // Required: downstream code always dereferences these.
    model: z.string({
      required_error: 'model is required',
      invalid_type_error: 'model must be a string',
    }),
    max_tokens: z.number({
      required_error: 'max_tokens is required',
      invalid_type_error: 'max_tokens must be a number',
    }),
    messages: z.array(z.unknown(), {
      required_error: 'messages is required',
      invalid_type_error: 'messages must be an array',
    }),

    // Optional and loosely typed; the converter handles deeper structure.
    stream: z.boolean().optional(),
    system: z.unknown().optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
    thinking: z.unknown().optional(),
    output_config: z.unknown().optional(),
    metadata: z.unknown().optional(),
  })
  .passthrough()
  .transform((raw): MessagesRequest => {
    return {
      model: raw.model,
      max_tokens: raw.max_tokens,
      messages: raw.messages as MessagesRequest['messages'],
      stream: raw.stream,
      system: preprocessSystem(raw.system),
      tools: raw.tools as MessagesRequest['tools'],
      tool_choice: raw.tool_choice,
      thinking: normalizeThinking(raw.thinking),
      output_config: raw.output_config as MessagesRequest['output_config'],
      metadata: raw.metadata as MessagesRequest['metadata'],
    };
  });

// ============================================================================
// CountTokensRequest schema
// ============================================================================

export const countTokensRequestSchema = z
  .object({
    model: z.string({
      required_error: 'model is required',
      invalid_type_error: 'model must be a string',
    }),
    messages: z.array(z.unknown(), {
      required_error: 'messages is required',
      invalid_type_error: 'messages must be an array',
    }),
    system: z.unknown().optional(),
    tools: z.array(z.unknown()).optional(),
  })
  .passthrough()
  .transform((raw): CountTokensRequest => {
    return {
      model: raw.model,
      messages: raw.messages as CountTokensRequest['messages'],
      system: preprocessSystem(raw.system),
      tools: raw.tools as CountTokensRequest['tools'],
    };
  });

// ============================================================================
// Error formatting
// ============================================================================

/** Flatten a zod error into one string for an `invalid_request_error` reply body. */
export function formatRequestError(error: z.ZodError): string {
  const lines: string[] = [];
  for (const issue of error.issues) {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    lines.push(`${path}: ${issue.message}`);
  }
  return lines.join('; ');
}
