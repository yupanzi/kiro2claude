import { envSchema, envToConfig, formatEnvError } from './schemas/config-schema.js';

export interface Config {
  host: string;
  port: number;
  region: string;
  authRegion?: string;
  apiRegion?: string;
  apiKey: string;
  countTokensApiUrl?: string;
  countTokensApiKey?: string;
  countTokensAuthType: string;
  sqliteDbPath?: string;
  /**
   * 空流(「200 OK + 零内容帧」)在 pre-commit 阶段对同一请求最多重发次数。默认 2;
   * 0 = 不重试(立即回 503 overloaded_error)。
   *
   * 「零重试转发」的有意例外:空 200 流下游无法与过载区分。已 commit(头已发)的绝不重试;
   * 每次重试都真实消耗 credit。
   */
  emptyStreamRetries: number;
  /**
   * 诊断用:请求最终判定为空流时(含 `emptyStreamRetries=0`),把原始 Claude 请求体追加到该目录
   * 下的 JSONL。留空(默认)= 不抓包。
   *
   * 请求体可能含 PII / 密钥,明文落盘、无脱敏 / 轮转。仅在受控诊断环境短期启用。
   */
  captureEmptyDir?: string;
  /**
   * 在 system 末尾追加「你是 Claude」身份指令。默认关:注入文本以 user 级权重进模型,压不过上游
   * 系统提示,实测约三成回答自报 Claude,措辞与位置改不了(见 `IDENTITY_OVERRIDE_DIRECTIVE` 头注释)。
   */
  identityOverride: boolean;
  /**
   * `document` 内容块(如 base64 PDF)的处理;Kiro `UserInputMessage` 只有 text + images,无法转发。
   * - `true`(默认):替换成中性文本占位,请求照常 200,模型知道有个读不了的文档、不会凭空幻觉。
   * - `false`:静默丢弃,只打 warn。
   */
  rejectUnsupportedDocuments: boolean;
  /** Tool `description` 最大长度(code points),见 `KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN`。 */
  toolDescriptionMaxLen: number;
  /**
   * GPT-5.6 系列 context window(token),见 `KIRO2CLAUDE_GPT_CONTEXT_WINDOW` 与踩坑「GPT context window
   * 随上游漂移」。启动期经 `initGptContextWindow` 生效一次。
   */
  gptContextWindow: number;
  /** 断连即 abort 上游,见 `KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT`。仅 Claude 端 stream 生效。 */
  abortUpstreamOnDisconnect: boolean;
  /**
   * 上游 HTTPS 连接池(messages / MCP 共用)最大 socket 数,见 `KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS`;
   * 调优取舍见 `.env.example`。
   */
  upstreamMaxSockets: number;
  /**
   * 泄漏工具调用文本救援(默认 `true`)。上游偶发把工具调用当纯文本发在 assistantResponseEvent 里,
   * 工具调用丢失,且留在历史里会被模型模仿、同会话复发。开启后:
   * - 响应侧:格式完整的泄漏块就地解析回 tool_use(行首 + 围栏外 + 工具已注册 + 语法完整);
   * - 请求侧:assistant 历史里的泄漏块上送前剥掉,已污染会话自愈。
   * 见 `claude/tool-call-text.ts` 文件头。
   */
  toolCallTextRescue: boolean;
  /**
   * 启动时调用 `scripts/capture-kiro-cli.sh` 从本机 kiro-cli 生成 client profile。默认 `false`;
   * 开启要求本机 kiro-cli 已登录(`kiro-cli whoami` 能过)。
   */
  autoCaptureProfile: boolean;
  /** auto-capture 用的 kiro-cli 可执行文件,默认 PATH 里的 `kiro-cli`。 */
  kiroCliBin?: string;
  /**
   * kiro-cli 版本与 fixture 不符时是否阻断启动。默认 `false`:mismatch / missing 只 warn
   * (升级中间态);`true` = error + exit。
   */
  requireCliVersion: boolean;
  /**
   * bootstrap login 的 AWS SSO start URL(如 `https://xxx.awsapps.com/start`)。设置后若
   * KIRO2CLAUDE_SQLITE_DB_PATH 不存在,启动期 spawn `kiro-cli login --use-device-flow`。
   */
  loginStartUrl?: string;
  /** bootstrap login 的 region；留空时回退到 `KIRO2CLAUDE_REGION` */
  loginRegion?: string;
  /** bootstrap login 的 license，默认 `pro` */
  loginLicense: string;
  /** bootstrap login 整体超时(毫秒),默认 600_000 */
  loginTimeoutMs: number;
  /** 插件扫描根目录(扫描其下 `node_modules`);未设 = core 包所在目录,见 index.ts `resolvePluginRoot` */
  pluginRoot?: string;
}

/** 获取有效的 Auth Region（用于 Token 刷新） */
export function effectiveAuthRegion(config: Config): string {
  return config.authRegion ?? config.region;
}

/** 获取有效的 API Region（用于 API 请求） */
export function effectiveApiRegion(config: Config): string {
  return config.apiRegion ?? config.region;
}

/** 从环境变量加载配置(zod 校验,见 `schemas/config-schema.ts`);失败抛出点名变量的 `Error`。 */
export function loadConfigFromEnv(): Config {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(formatEnvError(parsed.error));
  }
  return envToConfig(parsed.data);
}
