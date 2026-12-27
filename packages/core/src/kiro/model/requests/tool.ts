export interface Tool {
  toolSpecification: ToolSpecification;
}

export interface ToolSpecification {
  name: string;
  description: string;
  inputSchema: InputSchema;
}

/** JSON Schema 包装 */
export interface InputSchema {
  json: Record<string, unknown>;
}

/**
 * 工具执行结果。kiro-cli 的形态(复跑用 `test/manual/kiro-cli-probe.ts`):
 * ```
 * 成功: { toolUseId, content:[{ text }] | [{ json:{…} }], status:"success" }
 * 失败: { toolUseId, content:[{ text }],                   status:"error"   }
 * ```
 * 同 KAS 只用 `status` 区分,不发 `isError`。对照实验(content 中性 "done",只改 status / isError):
 * GPT 与 Claude 各 4 种组合 × 3 次全答 SUCCESS,两个字段都不是模型看到的失败信号,判定靠正文。
 *
 * 与 kiro-cli 刻意保持的差异:
 *
 * 1. 上游支持 `{json}` 通道(`execute_bash` 回 `{json:{stdout,stderr,exit_status}}`),我们只产 `{text}`:
 *    下游的 tool_result 本就是文本 / blocks,结构化信息进网关前已序列化过。
 * 2. 没有图片通道:塞 `{image:{format,source:{bytes}}}` 上游照样 200 但静默丢弃(模型说结果为空、
 *    输入 token 恰好少掉图片的量)。所以图只能提升到消息级 `images[]`(同 kiro-cli `fs_read`),
 *    归属只剩位置,`claude/converter.ts` 用三件套补回:`canonicalizeToolResultOrder`(images[] 与
 *    tool_use 同序)+ `imagePlaceholder`(`[image k attached to this message]`)+ `prependImageLegend`
 *    (≥2 图时前置 `[Attached images, in order: …]`,缺了它两模型 4/4 错位)。
 *
 * `status` 表示**工具本身是否执行成功**,不是业务结果:`exit 42` 仍是 `"success"`,只有参数校验失败
 * 这类才是 `"error"`。
 */
export interface ToolResult {
  toolUseId: string;
  content: Record<string, unknown>[];
  status?: string;
}

export function toolResultSuccess(toolUseId: string, content: string): ToolResult {
  return {
    toolUseId,
    content: [{ text: content }],
    status: 'success',
  };
}

export function toolResultError(toolUseId: string, errorMessage: string): ToolResult {
  return {
    toolUseId,
    content: [{ text: errorMessage }],
    status: 'error',
  };
}

/** 历史消息里的工具调用 */
export interface ToolUseEntry {
  toolUseId: string;
  name: string;
  input: unknown;
}

export function createToolUseEntry(
  toolUseId: string,
  name: string,
  input: unknown = {},
): ToolUseEntry {
  return { toolUseId, name, input };
}
