/**
 * Zod schema for environment-variable configuration: `envSchema.safeParse`
 * on a `process.env`-shaped object, then `envToConfig()`.
 *
 * The schema is the input contract (`KIRO2CLAUDE_*` strings); `Config` is the
 * consumer contract (camelCase fields), so env naming evolves independently.
 *
 * Error strings are asserted by unit tests (e.g. `/KIRO2CLAUDE_API_KEY is required/`);
 * keep the phrasing when editing `ctx.addIssue` messages.
 */

import { z } from 'zod';
import type { Config } from '../config.js';

/**
 * GPT-5.6 系列 context window 默认值 = 上游 `contextUsagePercentage` 的分母(= `ListAvailableModels`
 * 给 GPT 的 `maxInputTokens`);见踩坑「GPT context window 随上游漂移」。
 *
 * 单一真相源:schema 默认值、`converter.ts` 模块单例初值、`index.ts` 判断「是否被覆盖」的基准
 * 必须同一个数,否则启动告警恒响或永久静默。
 */
export const DEFAULT_GPT_CONTEXT_WINDOW = 986_000;

// ============================================================================
// Field-level parsers
// ============================================================================

/**
 * Required non-empty string (trimmed). One message for missing / wrong type /
 * empty, so tests asserting `/${name} is required/` match every branch.
 */
function requiredString(name: string) {
  const msg = `${name} is required (non-empty)`;
  return z
    .string({
      required_error: msg,
      invalid_type_error: msg,
    })
    .refine((v) => v.trim().length > 0, { message: msg });
}

/** Optional string: empty string is treated as unset. */
function optionalString(): z.ZodEffects<z.ZodOptional<z.ZodString>, string | undefined, unknown> {
  return z
    .string()
    .optional()
    .transform((v) => (v == null || v === '' ? undefined : v));
}

/** Integer with optional range; the stringify round-trip rejects `"3.0"` / `"3abc"`. */
function intField(
  name: string,
  defaultValue: number,
  range?: { min: number; max: number },
): z.ZodEffects<z.ZodOptional<z.ZodString>, number, unknown> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): number => {
      if (raw == null || raw === '') return defaultValue;
      const n = Number.parseInt(raw, 10);
      if (Number.isNaN(n) || String(n) !== raw.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} must be an integer, got: ${raw}`,
        });
        return z.NEVER;
      }
      if (range && (n < range.min || n > range.max)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} out of range (${range.min}-${range.max}): ${n}`,
        });
        return z.NEVER;
      }
      return n;
    });
}

// No numberField: core has no floating-point env var (plugins read ctx.env themselves).

/**
 * Boolean accepting `1/true/yes/on` and `0/false/no/off` (case-insensitive);
 * intentionally wider than `z.coerce.boolean()`, operators rely on the aliases.
 */
function boolField(
  defaultValue: boolean,
): z.ZodEffects<z.ZodOptional<z.ZodString>, boolean, unknown> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): boolean => {
      if (raw == null || raw === '') return defaultValue;
      const lower = raw.toLowerCase();
      if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
      if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid boolean value: ${raw}`,
      });
      return z.NEVER;
    });
}

/** Enum field; error reads `NAME must be 'a' or 'b', got: ...`. */
function enumField<const T extends readonly [string, ...string[]]>(
  name: string,
  values: T,
  defaultValue: T[number],
): z.ZodEffects<z.ZodOptional<z.ZodString>, T[number], unknown> {
  const allowedList = values.map((v) => `'${v}'`).join(' or ');
  return z
    .string()
    .optional()
    .transform((raw, ctx): T[number] => {
      const actual = raw ?? defaultValue;
      if (!(values as readonly string[]).includes(actual)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} must be ${allowedList}, got: ${actual}`,
        });
        return z.NEVER;
      }
      return actual as T[number];
    });
}

/** String with a literal default when unset. */
function stringWithDefault(
  defaultValue: string,
): z.ZodEffects<z.ZodOptional<z.ZodString>, string, unknown> {
  return z
    .string()
    .optional()
    .transform((v) => (v == null || v === '' ? defaultValue : v));
}

// ============================================================================
// Environment schema (input shape: process.env)
// ============================================================================

/** `process.env` → typed intermediate form; unknown keys (incl. unknown `KIRO2CLAUDE_*`) are dropped. */
export const envSchema = z.object({
  KIRO2CLAUDE_HOST: stringWithDefault('127.0.0.1'),
  KIRO2CLAUDE_PORT: intField('KIRO2CLAUDE_PORT', 8080, { min: 1, max: 65535 }),
  KIRO2CLAUDE_REGION: stringWithDefault('us-east-1'),
  KIRO2CLAUDE_AUTH_REGION: optionalString(),
  KIRO2CLAUDE_API_REGION: optionalString(),
  KIRO2CLAUDE_API_KEY: requiredString('KIRO2CLAUDE_API_KEY'),
  KIRO2CLAUDE_COUNT_TOKENS_API_URL: optionalString(),
  KIRO2CLAUDE_COUNT_TOKENS_API_KEY: optionalString(),
  KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE: enumField(
    'KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE',
    ['x-api-key', 'bearer'] as const,
    'x-api-key',
  ),
  KIRO2CLAUDE_SQLITE_DB_PATH: optionalString(),
  // 上游偶发「200 OK + 零内容帧」空流。pre-commit 检测到后对同一请求最多重发这么多次
  // (多数重试即恢复)。默认 2;0 = 不重试,立即回 503 overloaded_error。
  KIRO2CLAUDE_EMPTY_STREAM_RETRIES: intField('KIRO2CLAUDE_EMPTY_STREAM_RETRIES', 2, {
    min: 0,
    max: 5,
  }),
  // 诊断用:设目录后每次空流把原始 Claude 请求体追加到该目录下的 JSONL,定位确定性空流。
  // 留空(默认)= 不抓包。
  KIRO2CLAUDE_CAPTURE_EMPTY_DIR: optionalString(),
  KIRO2CLAUDE_IDENTITY_OVERRIDE: boolField(false),
  KIRO2CLAUDE_REJECT_UNSUPPORTED_DOCUMENTS: boolField(true),
  // Tool `description` 最大长度(code points),超出截断并 warn。不是 Kiro 的单 description
  // 上限(上游照收),真限制是 context window 总量(→ 400 "Context window is full")。
  // 默认 32768:覆盖已知最大的合法工具(Workflow),兜住畸形 description 独吞 context。
  KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN: intField('KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN', 32_768, {
    min: 1,
    max: 1_000_000,
  }),
  // GPT-5.6 系列 context window(token),把 contextUsagePercentage 反推成 usage.input_tokens,
  // 写错则 token 数整体缩放、直通计费。须与该账号 GPT `maxInputTokens` 一致(未放开的账号设
  // 272000)。见 Config.gptContextWindow 与踩坑「GPT context window 随上游漂移」。
  KIRO2CLAUDE_GPT_CONTEXT_WINDOW: intField(
    'KIRO2CLAUDE_GPT_CONTEXT_WINDOW',
    DEFAULT_GPT_CONTEXT_WINDOW,
    { min: 1, max: 10_000_000 },
  ),
  // 客户端断连时是否 abort 上游(默认 false = drain 到 EOF,断连后的生成仍全额计费)。
  // 开启则 abort 上游 socket(Kiro 对 TCP 断会停止生成计费),省下断连点之后的 credit;
  // 代价是拿不到尾帧 Metering、记账偏低。高危,默认关。
  KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT: boolField(false),
  // 上游 HTTPS 连接池最大 socket 数(默认 100,1..1000)= 最大并发上游会话数(SSE 全程占一个)。
  // 超出在 Node Agent 静默排队(无日志、计入 axios 720s timeout)。调大不提高额度(墙是 429),
  // 仅在确认瓶颈是本地排队时放宽。见 Config.upstreamMaxSockets。
  KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS: intField('KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS', 100, {
    min: 1,
    max: 1000,
  }),
  // 泄漏工具调用救援:响应侧把纯文本里的工具调用解析回 tool_use,请求侧剥掉历史里的泄漏块。
  // 见 Config.toolCallTextRescue 与 claude/tool-call-text.ts。
  KIRO2CLAUDE_TOOL_CALL_TEXT_RESCUE: boolField(true),
  KIRO2CLAUDE_AUTO_CAPTURE_PROFILE: boolField(false),
  KIRO2CLAUDE_CLI_BIN: optionalString(),
  KIRO2CLAUDE_REQUIRE_CLI_VERSION: boolField(false),
  KIRO2CLAUDE_LOGIN_START_URL: optionalString(),
  KIRO2CLAUDE_LOGIN_REGION: optionalString(),
  KIRO2CLAUDE_LOGIN_LICENSE: stringWithDefault('pro'),
  KIRO2CLAUDE_LOGIN_TIMEOUT_MS: intField('KIRO2CLAUDE_LOGIN_TIMEOUT_MS', 600_000),
  // 插件扫描根(其下 node_modules 第一层);镜像设为 /app,未设 = core 包所在目录。见 index.ts resolvePluginRoot。
  KIRO2CLAUDE_PLUGIN_ROOT: optionalString(),
  // KIRO2CLAUDE_CLIENT_PROFILE_PATH 故意不在这里:auto-capture 运行期改写它(kiro/auto-capture.ts)。
  // Plugin env vars are not validated here; plugins read `ctx.env` (docs/PLUGIN-DEVELOPMENT.md).
});

/** Inferred type: the post-parse env shape. */
export type ParsedEnv = z.infer<typeof envSchema>;

// ============================================================================
// Env → Config shape mapping
// ============================================================================

/** Parsed env → consumer-facing `Config` (pure). */
export function envToConfig(env: ParsedEnv): Config {
  return {
    host: env.KIRO2CLAUDE_HOST,
    port: env.KIRO2CLAUDE_PORT,
    region: env.KIRO2CLAUDE_REGION,
    authRegion: env.KIRO2CLAUDE_AUTH_REGION,
    apiRegion: env.KIRO2CLAUDE_API_REGION,
    apiKey: env.KIRO2CLAUDE_API_KEY,
    countTokensApiUrl: env.KIRO2CLAUDE_COUNT_TOKENS_API_URL,
    countTokensApiKey: env.KIRO2CLAUDE_COUNT_TOKENS_API_KEY,
    countTokensAuthType: env.KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE,
    sqliteDbPath: env.KIRO2CLAUDE_SQLITE_DB_PATH,
    emptyStreamRetries: env.KIRO2CLAUDE_EMPTY_STREAM_RETRIES,
    captureEmptyDir: env.KIRO2CLAUDE_CAPTURE_EMPTY_DIR,
    identityOverride: env.KIRO2CLAUDE_IDENTITY_OVERRIDE,
    rejectUnsupportedDocuments: env.KIRO2CLAUDE_REJECT_UNSUPPORTED_DOCUMENTS,
    toolDescriptionMaxLen: env.KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN,
    gptContextWindow: env.KIRO2CLAUDE_GPT_CONTEXT_WINDOW,
    abortUpstreamOnDisconnect: env.KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT,
    upstreamMaxSockets: env.KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS,
    toolCallTextRescue: env.KIRO2CLAUDE_TOOL_CALL_TEXT_RESCUE,
    autoCaptureProfile: env.KIRO2CLAUDE_AUTO_CAPTURE_PROFILE,
    kiroCliBin: env.KIRO2CLAUDE_CLI_BIN,
    requireCliVersion: env.KIRO2CLAUDE_REQUIRE_CLI_VERSION,
    loginStartUrl: env.KIRO2CLAUDE_LOGIN_START_URL,
    loginRegion: env.KIRO2CLAUDE_LOGIN_REGION,
    loginLicense: env.KIRO2CLAUDE_LOGIN_LICENSE,
    loginTimeoutMs: env.KIRO2CLAUDE_LOGIN_TIMEOUT_MS,
    pluginRoot: env.KIRO2CLAUDE_PLUGIN_ROOT,
  };
}

// ============================================================================
// Issue formatting
// ============================================================================

/** Zod error → one string (issues joined with `; `), the format config tests assert on. */
export function formatEnvError(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join('; ');
}
