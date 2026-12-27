/**
 * Claude API type definitions
 */

// === Models endpoint types ===

export interface Model {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  display_name: string;
  type: string;
  max_tokens: number;
}

export interface ModelsResponse {
  object: string;
  data: Model[];
}

// === Messages endpoint types ===

/**
 * Thinking 配置,只有 adaptive 语义:effort 由 `output_config.effort` 决定(缺省 high);客户端的
 * `enabled` 在 `normalizeThinking` 归一成 `adaptive`,`budget_tokens` 丢弃(Kiro wire 没有预算
 * 字段)。`type` 只有两个值,下游不必各自判断。
 */
export interface Thinking {
  type: 'adaptive' | 'disabled';
  /**
   * Anthropic `thinking.display`:`omitted` = 不回思考文本、只回可回传的签名。上游 Kiro 的模型
   * schema 有同名同值字段,原样透传。
   */
  display?: 'summarized' | 'omitted';
}

export interface OutputConfig {
  effort: string;
}

/** Claude Code request metadata */
export interface Metadata {
  user_id?: string;
}

export interface MessagesRequest {
  model: string;
  max_tokens: number;
  messages: Message[];
  stream?: boolean;
  system?: SystemMessage[];
  tools?: Tool[];
  tool_choice?: unknown;
  thinking?: Thinking;
  output_config?: OutputConfig;
  metadata?: Metadata;
}

/**
 * Preprocess the system field from raw JSON.
 *
 * The Claude API allows `system` to be either a string or an array of
 * SystemMessage objects. This function normalizes both forms into
 * SystemMessage[] | undefined.
 */
export function preprocessSystem(raw: unknown): SystemMessage[] | undefined {
  if (raw === undefined || raw === null) return undefined;

  if (typeof raw === 'string') {
    return [{ text: raw }];
  }

  if (Array.isArray(raw)) {
    const result: SystemMessage[] = [];
    for (const item of raw) {
      if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
        result.push({ text: item.text });
      }
    }
    return result.length > 0 ? result : undefined;
  }

  return undefined;
}

/**
 * 把客户端的 `thinking` 收窄成网关认的形状:`enabled` / `adaptive` → `adaptive`,`disabled` 原样,
 * `between_tools`(Anthropic 在 sonnet-5.5 上关思考的写法)→ `disabled`,其它视为未提;只留 `display`,
 * 丢掉其它字段(含 `budget_tokens`)。
 */
export function normalizeThinking(raw: unknown): Thinking | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { type, display } = raw as { type?: unknown; display?: unknown };
  let normalized: Thinking['type'];
  if (type === 'enabled' || type === 'adaptive') normalized = 'adaptive';
  else if (type === 'disabled' || type === 'between_tools') normalized = 'disabled';
  else return undefined;
  const out: Thinking = { type: normalized };
  if (display === 'summarized' || display === 'omitted') out.display = display;
  return out;
}

export interface Message {
  role: string;
  /** Can be string or ContentBlock[] */
  content: unknown;
}

export interface SystemMessage {
  text: string;
}

/**
 * Tool definition. Formats:
 * 1. Normal tool: { name, description, input_schema }
 * 2. WebSearch tool: { type: "web_search_20250305", name: "web_search", max_uses: 8 }
 * 3. Tool-search marker: { type: "tool_search_tool_regex_20251119", name }
 *    — synthetic, no input_schema; dropped in convertTools.
 */
export interface Tool {
  /** Tool type, e.g. "web_search_20250305" or "tool_search_tool_regex_20251119" */
  type?: string;
  name: string;
  /** Tool description (absent for WebSearch / tool-search marker tools) */
  description?: string;
  /** Input parameter schema (absent for WebSearch / tool-search marker tools) */
  input_schema?: Record<string, unknown>;
  /** Max uses (WebSearch only) */
  max_uses?: number;
  /** Tool-search beta lazy loading. Ignored: the tool is forwarded with its full schema. */
  defer_loading?: boolean;
}

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  /** `thinking` 块的签名——上游据此校验并还原上一轮推理;没有它的 thinking 块不上 wire。 */
  signature?: string;
  /** `redacted_thinking` 块的加密 blob(base64)。 */
  data?: string;
  tool_use_id?: string;
  content?: unknown;
  name?: string;
  input?: unknown;
  id?: string;
  is_error?: boolean;
  source?: ImageSource;
}

export interface ImageSource {
  type: string;
  media_type: string;
  data: string;
}

// === Count Tokens endpoint types ===

export interface CountTokensRequest {
  model: string;
  messages: Message[];
  system?: SystemMessage[];
  tools?: Tool[];
}

export interface CountTokensResponse {
  input_tokens: number;
}
