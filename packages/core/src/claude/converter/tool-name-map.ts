/**
 * Tool-name mapping and shortening.
 *
 * Kiro rejects tool names longer than 63 characters, and agent tools (e.g.
 * namespaced MCP tools) often exceed it. Over-long names get a SHA-256 suffix,
 * and a `Map<short, original>` lets the response side map them back.
 */

import crypto from 'node:crypto';

/** Upstream hard cap on tool name length. */
export const TOOL_NAME_MAX_LEN = 63;

/**
 * Shorten an over-long tool name to fit the 63-character limit.
 *
 * Format: `<prefix>_<8-char-sha256-suffix>` where prefix is truncated to
 * `TOOL_NAME_MAX_LEN - 1 - 8 = 54` chars at a Unicode-safe boundary.
 */
export function shortenToolName(name: string): string {
  const hash = crypto.createHash('sha256').update(name).digest('hex');
  const hashSuffix = hash.slice(0, 8);
  // 54 prefix + 1 underscore + 8 hash = 63
  const prefixMax = TOOL_NAME_MAX_LEN - 1 - 8;
  const chars = [...name];
  const prefix = chars.length > prefixMax ? chars.slice(0, prefixMax).join('') : name;
  return `${prefix}_${hashSuffix}`;
}

/**
 * If a tool name exceeds the max length, shorten it and record the mapping
 * (short → original) for the response handlers. Otherwise return it unchanged.
 */
export function mapToolName(name: string, toolNameMap: Map<string, string>): string {
  if (name.length <= TOOL_NAME_MAX_LEN) {
    return name;
  }
  const short = shortenToolName(name);
  toolNameMap.set(short, name);
  return short;
}
