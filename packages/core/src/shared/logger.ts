/**
 * 共享 pino logger 单例(模块加载即构造,不走依赖注入)。
 *
 * - level 取 LOG_LEVEL,启动后不变;Fastify `loggerInstance` 复用同一实例。
 * - 测试环境静默。
 * - 仅 TTY 下启用 pino-pretty,管道 / 容器里不 fork worker。
 */
import pino, { type Logger } from 'pino';
import { getRequestContext } from './request-context.js';

const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';

function resolveLevel(): string {
  if (isTestEnv) return 'silent';
  return process.env.LOG_LEVEL ?? 'info';
}

/**
 * 绝不进日志的字段名(深度防御),被替换成 `[REDACTED]`。
 *
 * pino redact 不支持递归通配,只展开到一级嵌套;更深的 payload 应在调用处挑字段。
 */
const SENSITIVE_FIELDS = [
  'accessToken',
  'refreshToken',
  'access_token',
  'refresh_token',
  'clientSecret',
  'client_secret',
  'apiKey',
];

const REDACT_PATHS: string[] = [
  ...SENSITIVE_FIELDS.flatMap((f) => [f, `*.${f}`]),
  // 兜底:手工 `log.info({ req: request })` 这类会带 headers
  'req.headers.authorization',
  'req.headers["x-api-key"]',
];

export const logger: Logger = pino({
  level: resolveLevel(),
  redact: {
    paths: REDACT_PATHS,
    censor: '[REDACTED]',
  },
  transport:
    !isTestEnv && process.stdout.isTTY
      ? { target: 'pino-pretty', options: { colorize: true, singleLine: true } }
      : undefined,
});

/**
 * 请求上下文中返回绑定 `reqId` 的 child logger,否则返回全局 logger。
 * 热路径在入口缓存一次,避免重复 `child()`。
 */
export function getLogger(): Logger {
  const ctx = getRequestContext();
  if (ctx) return logger.child({ reqId: ctx.reqId });
  return logger;
}
