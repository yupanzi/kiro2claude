/**
 * 空流(「200 OK + 零内容帧」)的共享类型与诊断抓包。两类成因:
 *   - **瞬时**(多数):重发即恢复,由 handler 层有界重试(`KIRO2CLAUDE_EMPTY_STREAM_RETRIES`)吸收。
 *   - **确定性**(罕见):上游拒绝某个会话状态,重试永不恢复;根因依赖真实请求内容、合成请求
 *     复现不了,故提供抓包把原始 Claude 请求体落盘。
 *
 * 抓包**默认关闭**,仅当 `KIRO2CLAUDE_CAPTURE_EMPTY_DIR` 指向一个目录时启用。
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getLogger } from '../shared/logger.js';

/** 两个 message handler(stream / non-stream)的统一返回。 */
export interface MessageHandlerResult {
  /** 重试耗尽后最终仍是空流/空响应。用于触发诊断抓包与上层统计。 */
  emptyResponse: boolean;
  /** 本次请求里返回空的上游尝试次数(含被重试掩盖的)。 */
  emptyAttempts: number;
}

/**
 * 把触发空流的请求追加到 `dir/empty-requests.jsonl`(每行一条 JSON);失败只 warn,不影响主请求。
 * `rawRequest` 存原始 Claude 请求体(`request.body`)而非 Kiro wire body,便于喂回转换器重放。
 *
 * ⚠ 落盘为明文的完整 system prompt / 历史 / 工具定义 / 用户输入(可能含 PII 或密钥),
 * 无脱敏 / 轮转 / 权限收紧;仅在受控环境短期启用,见 `Config.captureEmptyDir`。
 */
export function captureEmptyRequest(
  dir: string,
  entry: {
    reqId: string | undefined;
    model: string;
    emptyAttempts: number;
    rawRequest: unknown;
    meta: Record<string, unknown>;
  },
): void {
  try {
    // The dir may not exist yet (e.g. a fresh volume mount); appendFileSync alone would ENOENT every time.
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify({ time: Date.now(), ...entry })}\n`;
    appendFileSync(join(dir, 'empty-requests.jsonl'), line);
    getLogger().warn({
      msg: 'captured empty-stream request for diagnosis',
      reqId: entry.reqId,
      empty_attempts: entry.emptyAttempts,
    });
  } catch (e) {
    getLogger().warn({ msg: 'failed to capture empty request', error: String(e) });
  }
}
