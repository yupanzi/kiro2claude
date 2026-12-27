import axios from 'axios';
import type {
  CountTokensRequest,
  CountTokensResponse,
  Message,
  SystemMessage,
  Tool,
} from './claude/types.js';
import { logger } from './shared/logger.js';

/** Count Tokens API 配置 */
export interface CountTokensConfig {
  apiUrl?: string;
  apiKey?: string;
  authType: string;
}

let countTokensConfig: CountTokensConfig | undefined;

/** 初始化 count_tokens 配置(启动时调用一次) */
export function initCountTokensConfig(config: CountTokensConfig): void {
  countTokensConfig = config;
}

/** 是否非西文字符(CJK 等);ASCII 与拉丁字母扩展算西文。 */
function isNonWesternChar(c: string): boolean {
  // `?? 0` 只为收敛类型;0 落在 ASCII,退化也判西文。
  const code = c.codePointAt(0) ?? 0;
  return !(
    (
      (code >= 0x0000 && code <= 0x007f) || // 基本 ASCII
      (code >= 0x0080 && code <= 0x00ff) || // 拉丁字母扩展-A
      (code >= 0x0100 && code <= 0x024f) || // 拉丁字母扩展-B
      (code >= 0x1e00 && code <= 0x1eff) || // 拉丁字母扩展附加
      (code >= 0x2c60 && code <= 0x2c7f) || // 拉丁字母扩展-C
      (code >= 0xa720 && code <= 0xa7ff) || // 拉丁字母扩展-D
      (code >= 0xab30 && code <= 0xab6f)
    ) // 拉丁字母扩展-E
  );
}

/** 估算文本 token 数:非西文字符计 4 个字符单位、西文计 1 个,4 单位 = 1 token。 */
export function countTokens(text: string): number {
  let charUnits = 0;
  for (const c of text) {
    charUnits += isNonWesternChar(c) ? 4.0 : 1.0;
  }

  const tokens = charUnits / 4.0;

  let accToken: number;
  if (tokens < 100) {
    accToken = tokens * 1.5;
  } else if (tokens < 200) {
    accToken = tokens * 1.3;
  } else if (tokens < 300) {
    accToken = tokens * 1.25;
  } else if (tokens < 800) {
    accToken = tokens * 1.2;
  } else {
    accToken = tokens * 1.0;
  }

  return Math.floor(accToken);
}

/** 调用远程 count_tokens API */
async function callRemoteCountTokens(
  apiUrl: string,
  config: CountTokensConfig,
  model: string,
  system: SystemMessage[] | undefined,
  messages: Message[],
  tools: Tool[] | undefined,
): Promise<number> {
  const client = axios.create({ timeout: 300_000 });

  const request: CountTokensRequest = {
    model,
    messages,
    system,
    tools,
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (config.apiKey) {
    if (config.authType === 'bearer') {
      headers['Authorization'] = `Bearer ${config.apiKey}`;
    } else {
      headers['x-api-key'] = config.apiKey;
    }
  }

  const response = await client.post<CountTokensResponse>(apiUrl, request, { headers });
  return response.data.input_tokens;
}

/** 估算请求的输入 tokens:优先远程 API,失败回退本地计算。 */
export async function countAllTokens(
  model: string,
  system: SystemMessage[] | undefined,
  messages: Message[],
  tools: Tool[] | undefined,
): Promise<number> {
  if (countTokensConfig?.apiUrl) {
    try {
      const tokens = await callRemoteCountTokens(
        countTokensConfig.apiUrl,
        countTokensConfig,
        model,
        system,
        messages,
        tools,
      );
      return tokens;
    } catch (e) {
      // 远程失败,回退本地计算
      logger.warn(`Remote count_tokens failed, fallback to local: ${(e as Error).message}`);
    }
  }

  return countAllTokensLocal(system, messages, tools);
}

/** 本地计算请求的输入 tokens */
function countAllTokensLocal(
  system: SystemMessage[] | undefined,
  messages: Message[],
  tools: Tool[] | undefined,
): number {
  let total = 0;

  // 系统消息
  if (system) {
    for (const msg of system) {
      total += countTokens(msg.text);
    }
  }

  // 用户消息
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += countTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const item of msg.content) {
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          total += countTokens(item.text);
        }
      }
    }
  }

  // 工具定义:可选字段分别防护(countTokens 不收 undefined,JSON.stringify(undefined) 不是字符串)
  if (tools) {
    for (const tool of tools) {
      total += countTokens(tool.name);
      if (tool.description) {
        total += countTokens(tool.description);
      }
      if (tool.input_schema) {
        total += countTokens(JSON.stringify(tool.input_schema));
      }
    }
  }

  return Math.max(total, 1);
}

/** 估算输出 tokens */
export function estimateOutputTokens(content: Record<string, unknown>[]): number {
  let total = 0;

  for (const block of content) {
    if (typeof block.text === 'string') {
      total += countTokens(block.text);
    }
    if (block.type === 'tool_use' && block.input) {
      total += countTokens(JSON.stringify(block.input));
    }
  }

  return Math.max(total, 1);
}
