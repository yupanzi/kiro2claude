import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';

/** 从请求中提取 API Key:`x-api-key` 优先,其次 `Authorization: Bearer <token>`。 */
export function extractApiKey(request: FastifyRequest): string | undefined {
  const xApiKey = request.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey) {
    return xApiKey;
  }

  const auth = request.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7);
  }

  return undefined;
}

/**
 * 常量时间字符串比较,防时序攻击;不走「长度不等立即 return」的快速路径,不泄漏 Key 长度。
 *
 * - 两侧零填充到 `max(lenA, lenB, 1)`(`timingSafeEqual` 要求等长)。
 * - 内容比较与长度比较都无条件求值,别依赖短路。
 *
 * 剩下的侧信道只有 `maxLen`:攻击者只能测出猜的 Key 偏长还是偏短。
 */
export function constantTimeEq(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // 至少 1 字节:零长 buffer 调 timingSafeEqual 可能抛错
  const maxLen = Math.max(bufA.length, bufB.length, 1);

  const paddedA = Buffer.alloc(maxLen);
  const paddedB = Buffer.alloc(maxLen);
  bufA.copy(paddedA);
  bufB.copy(paddedB);

  const contentEqual = crypto.timingSafeEqual(paddedA, paddedB);
  const lengthEqual = bufA.length === bufB.length;
  return contentEqual && lengthEqual;
}
