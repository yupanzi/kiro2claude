/**
 * Kiro CLI 客户端画像（client profile）
 *
 * 集中管理 kiro2claude 向上游模拟 kiro-cli `chat --v3` 时使用的请求形态:
 * - `requests`:网关会发的每个上游操作各一份抓包形态(路径 + 静态头 + UA 模板 + target)。对话、
 *   web_search、功能开关由 KAS(对话子进程 `@kiro/agent`)发;额度查询是 Rust 外壳的
 *   `kiro-cli whoami` 发的那一条。各操作的头和 UA 指标位各不相同,所以按操作存,不做拼装;
 * - `kas.body`:对话请求体的语义字段(origin / agentMode / agentTaskType / chatTriggerType)。
 *
 * 这是唯一的客户端模拟路径:`provider.ts`、`token-manager.ts`、`converter.ts` 都从这里取,不会各自漂移。
 *
 * 值的加载优先级（高→低）：
 *   1. 环境变量 `KIRO2CLAUDE_CLIENT_PROFILE_PATH` 指向的 JSON 文件
 *   2. 启动期 auto-capture 临时写到 `$TMPDIR/kiro2claude-profile.json` 的文件
 *      （由 `KIRO2CLAUDE_AUTO_CAPTURE_PROFILE=true` 开启；见 `src/index.ts`）
 *   3. 仓库根目录下的 `fixtures/kiro-cli-profile.json`（由
 *      `scripts/capture-kiro-cli.sh` 从本机真实 kiro-cli 捕获生成）
 *   4. 下面写死的 `FALLBACK_PROFILE`（一次性抓包快照，kiroCliVersion 字段固定 'unknown'）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { logger } from '../shared/logger.js';
import { expandTilde, findUpwards } from '../shared/paths.js';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 网关会发(或手工探针会发)的上游操作。 */
export type UpstreamOperation =
  | 'createResponse'
  | 'generateAssistantResponse'
  | 'invokeMcp'
  | 'getFeatureConfiguration'
  | 'listAvailableModels'
  | 'getUsageLimits'
  /** KAS 的 GetUsageLimits(控制面):kiro-cli `/usage` 命令发的那条,`/kiro/cli/usage` 照它发 */
  | 'getUsageLimitsKas'
  | 'getProfile';

/** 一个上游操作的抓包形态。 */
export interface UpstreamRequestShape {
  urlPath: string;
  /**
   * 静态头,含 `x-amz-target` 与两个 UA。UA 是模板:`{jsOs}` 渲染成 Node 风格的
   * `<platform>#<release>`,`{platform}` 渲染成 Node 的 `process.platform`,`{os}` 渲染成 kiro-cli 风格的
   * `macos` / `linux` / `windows`(Rust 外壳)。`md/nodejs#…` 是 kiro-cli 自带 Node 的版本,原样保留。
   * 随请求变化的头(Authorization / host / 重试头 / 会话模式 / profileArn)不在这里。
   */
  headers: Record<string, string>;
  /**
   * 抓包里全部头(含随请求变化的)的先后与大小写,只有名字没有值;发出前按它重排,见
   * `wire-order.ts`。内置快照不带,此时保持 axios 的顺序。
   */
  headerOrder?: string[];
}

/** 对话请求体里的语义字段。 */
export interface KasBodyFields {
  origin: string;
  /**
   * 主会话的 agentMode:账号没下发 `vibe_to_default_v2_routing_enabled` 时 KAS 用的默认值(随 kiro-cli
   * 版本变);显式开关由 provider 覆盖,见 `kiro/feature-config.ts`。
   */
  agentMode: string;
  /** subagent 会话的 agentMode(KAS `invoke_sub_agent` 的实测值) */
  subagentAgentMode: string;
  agentTaskType: string;
  chatTriggerType: string;
}

export interface KiroClientProfile {
  /** 固定为 'kiro-cli':这个模块只承载 kiro-cli 画像 */
  readonly mode: 'kiro-cli';
  /** 捕获时的 kiro-cli 版本 */
  kiroCliVersion: string;
  kas: { body: KasBodyFields };
  requests: Record<UpstreamOperation, UpstreamRequestShape>;
}

/**
 * 携带对话内容的操作一律带 `x-amzn-codewhisperer-optout: true`(隐私硬约束:绝不让对话数据被上游用于
 * 训练,不随抓包机的内容收集设置漂移)。其余操作不含对话内容,KAS 也不发这个头。`getUsageLimits` 的
 * Rust 外壳总是发,同样取 `true`。
 */
const OPT_OUT_OPERATIONS: readonly UpstreamOperation[] = [
  'createResponse',
  'generateAssistantResponse',
  'invokeMcp',
  'getUsageLimits',
];
const OPT_OUT_HEADER = 'x-amzn-codewhisperer-optout';

// ---------------------------------------------------------------------------
// Fallback —— fixture 缺失时的兜底快照
// ---------------------------------------------------------------------------

const FALLBACK_CLIENT_TAG =
  'KiroCLI/3.14.0 KAS/0.66.182 os/{platform} md/appVersion-3.14.0 app/AmazonQ-For-CLI acp-client/kiro-cli';

function fallbackKasRequest(
  target: string,
  opts: { api?: string; metrics: string; tag?: string; headers?: Record<string, string> },
): UpstreamRequestShape {
  const tag = opts.tag ?? FALLBACK_CLIENT_TAG;
  return {
    urlPath: '/',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      connection: 'keep-alive',
      'x-amz-target': target,
      'user-agent': `aws-sdk-js/1.0.0 ua/2.1 os/{jsOs} lang/js md/nodejs#22.23.4 api/${opts.api ?? 'kiroruntime'}#1.0.0 ${opts.metrics} ${tag}`,
      'x-amz-user-agent': `aws-sdk-js/1.0.0 ${tag}`,
      ...opts.headers,
    },
  };
}

/**
 * 兜底 profile:fixture 不存在、加载失败或缺 `requests` 段时使用。数值来自一次交互式 `chat --v3`
 * 抓包(一次性快照,不维护同步)。
 *
 * **kiroCliVersion 固定为 'unknown'**:版本号的唯一真相源是 `fixtures/kiro-cli-profile.json`,
 * 走到兜底说明 fixture 不可用,显示具体版本号反而误导。UA 等字段可以 stale,但必须 wire-format 合法。
 */
const FALLBACK_PROFILE: KiroClientProfile = {
  mode: 'kiro-cli',
  kiroCliVersion: 'unknown',
  kas: {
    body: {
      origin: 'KIRO_CLI',
      agentMode: 'default-v2',
      subagentAgentMode: 'general-task-execution',
      agentTaskType: 'vibe',
      chatTriggerType: 'MANUAL',
    },
  },
  requests: {
    createResponse: {
      urlPath: '/v1/responses',
      headers: {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'x-amzn-kiro-origin': 'KIRO_CLI',
        'x-amzn-kiro-fallback': '0;max=0',
        'user-agent': FALLBACK_CLIENT_TAG,
      },
    },
    generateAssistantResponse: fallbackKasRequest('KiroRuntimeService.GenerateAssistantResponse', {
      metrics: 'm/N',
      headers: {
        'x-amzn-kiro-client-attribution': 'kiro-cli',
        'x-amzn-kiro-fallback': '0;max=0',
      },
    }),
    invokeMcp: fallbackKasRequest('KiroRuntimeService.InvokeMCP', { metrics: 'm/N' }),
    getFeatureConfiguration: fallbackKasRequest('KiroRuntimeService.GetFeatureConfiguration', {
      metrics: 'm/N,E',
      // 这个操作的 UA 里客户端标识是用 `-` 连成一个 token 的,抓包如此
      tag: 'KiroCLI/3.14.0-KAS/0.66.182-os/{platform}-md/appVersion-3.14.0-app/AmazonQ-For-CLI acp-client/kiro-cli',
    }),
    listAvailableModels: fallbackKasRequest('KiroControlPlaneBearerService.ListAvailableModels', {
      api: 'kirocontrolplanebearer',
      metrics: 'm/N,E',
    }),
    getUsageLimitsKas: fallbackKasRequest('KiroControlPlaneBearerService.GetUsageLimits', {
      api: 'kirocontrolplanebearer',
      metrics: 'm/N,E',
    }),
    getProfile: fallbackKasRequest('KiroControlPlaneBearerService.GetProfile', {
      api: 'kirocontrolplanebearer',
      metrics: 'm/N,E',
    }),
    getUsageLimits: {
      urlPath: '/',
      headers: {
        'content-type': 'application/x-amz-json-1.0',
        accept: '*/*',
        'accept-encoding': 'gzip',
        'x-amz-target': 'AmazonCodeWhispererService.GetUsageLimits',
        'user-agent':
          'aws-sdk-rust/1.6.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/{os} lang/rust/1.94.1 md/appVersion-3.14.0 app/AmazonQ-For-CLI',
        'x-amz-user-agent':
          'aws-sdk-rust/1.6.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/{os} lang/rust/1.94.1 m/F app/AmazonQ-For-CLI',
      },
    },
  },
};

// ---------------------------------------------------------------------------
// os 归一化
// ---------------------------------------------------------------------------

/**
 * 把 UA 里的具体平台 token 换回占位符,按发送方分开(两种客户端的平台写法不同):
 * - KAS(aws-sdk-js / `KiroCLI/…`):Node 风格的 `os/<platform>#<release>` → `os/{jsOs}`,KiroCLI 段
 *   不带 release 的 `os/darwin|linux|win32` → `os/{platform}`;
 * - Rust 外壳(aws-sdk-rust):kiro-cli 风格的 `os/macos|linux|windows` → `os/{os}`。
 *
 * 规则与 `scripts/capture-kiro-cli.sh` 的 `templateUa` 逐条一致(两处同改):这里给手工编辑的 fixture
 * 兜底,保证 macOS 抓的画像部署到 Linux 容器也不暴露抓包机平台。先换 `{jsOs}`,否则 `os/linux#…`
 * 会被后面的规则截断。
 */
function templateUa(ua: string): string {
  if (ua.startsWith('aws-sdk-rust/')) {
    return ua.replace(/\bos\/(macos|linux|windows)\b/g, 'os/{os}');
  }
  return ua
    .replace(/\bos\/(darwin|linux|win32)#[^\s]+/g, 'os/{jsOs}')
    .replace(/\bos\/(darwin|linux|win32)\b/g, 'os/{platform}');
}

const UA_HEADERS = ['user-agent', 'x-amz-user-agent'] as const;

/** 每个操作:UA 换成模板;携带对话内容的操作强制 opt-out。 */
function normalizeRequests(requests: KiroClientProfile['requests']): KiroClientProfile['requests'] {
  const out = {} as KiroClientProfile['requests'];
  for (const op of Object.keys(requests) as UpstreamOperation[]) {
    const headers = { ...requests[op].headers };
    for (const name of UA_HEADERS) {
      if (headers[name] !== undefined) headers[name] = templateUa(headers[name]);
    }
    if (OPT_OUT_OPERATIONS.includes(op)) headers[OPT_OUT_HEADER] = 'true';
    out[op] = { ...requests[op], headers };
  }
  return out;
}

/** 根据 Node 的 process.platform 返回 kiro-cli 风格的 os 字符串 */
function currentOsToken(): string {
  switch (process.platform) {
    case 'linux':
      return 'linux';
    case 'darwin':
      return 'macos';
    case 'win32':
      return 'windows';
    default:
      // freebsd / android 等冷门平台按 kiro-cli 默认落回 linux 最接近
      return 'linux';
  }
}

/** KAS(aws-sdk-js)在 UA 里写的平台:`<process.platform>#<os.release()>`,真实 KAS 在同一台机器上也这样报。 */
const JS_OS_TOKEN = `${process.platform}#${os.release()}`;

// ---------------------------------------------------------------------------
// 加载
// ---------------------------------------------------------------------------

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** 一个操作要么整份来自 fixture,要么整份来自兜底:半拼半凑的请求没有任何真实客户端发过。 */
function parseRequestShape(raw: unknown): UpstreamRequestShape | undefined {
  const obj = asRecord(raw);
  const headers = asRecord(obj?.headers);
  const urlPath = asString(obj?.urlPath);
  if (!headers || !urlPath) return undefined;
  const headerOrder = Array.isArray(obj?.headerOrder)
    ? obj.headerOrder.filter((n): n is string => typeof n === 'string')
    : undefined;
  return {
    urlPath,
    ...(headerOrder ? { headerOrder } : {}),
    headers: Object.fromEntries(
      Object.entries(headers).filter((e): e is [string, string] => typeof e[1] === 'string'),
    ),
  };
}

/**
 * 把 capture 脚本产出的原始 JSON 规范化为 `KiroClientProfile`。
 *
 * 没有 `requests` 段 = 不是 `scripts/capture-kiro-cli.sh` 产出的 profile:直接报错让调用方回退到
 * 内置快照。
 */
function parseCaptured(raw: unknown): KiroClientProfile {
  const obj = asRecord(raw);
  if (!obj) throw new Error('profile JSON root is not an object');
  const rawRequests = asRecord(obj.requests);
  if (!rawRequests) {
    throw new Error('profile has no `requests` section; rerun scripts/capture-kiro-cli.sh');
  }
  const fb = FALLBACK_PROFILE;
  const requests = { ...fb.requests };
  for (const op of Object.keys(requests) as UpstreamOperation[]) {
    requests[op] = parseRequestShape(rawRequests[op]) ?? requests[op];
  }
  const body = asRecord(asRecord(obj.kas)?.body) ?? {};
  return {
    mode: 'kiro-cli',
    kiroCliVersion: asString(obj.kiroCliVersion) ?? 'unknown',
    kas: {
      body: {
        origin: asString(body.origin) ?? fb.kas.body.origin,
        agentMode: asString(body.agentMode) ?? fb.kas.body.agentMode,
        // 一次 "ping" 抓不到 subagent,只能用内置实测值(fixture 可手工覆盖)
        subagentAgentMode: asString(body.subagentAgentMode) ?? fb.kas.body.subagentAgentMode,
        agentTaskType: asString(body.agentTaskType) ?? fb.kas.body.agentTaskType,
        chatTriggerType: asString(body.chatTriggerType) ?? fb.kas.body.chatTriggerType,
      },
    },
    requests: normalizeRequests(requests),
  };
}

function resolveDefaultFixturePath(): string | undefined {
  // fixtures/ 在仓库根（`packages/` 的上层），容器里紧挨 dist/ 一层——
  // 距离随布局变化，见 `shared/paths.ts` 的 `findUpwards()`。
  try {
    const from = path.dirname(fileURLToPath(import.meta.url));
    return findUpwards(from, path.join('fixtures', 'kiro-cli-profile.json')).hit?.path;
  } catch {
    // import.meta.url 在某些测试环境下不可用
    return undefined;
  }
}

let cached: KiroClientProfile | undefined;

/** 当前进程生效的 client profile,首次调用时加载并缓存。 */
export function getKiroClientProfile(): KiroClientProfile {
  if (cached) return cached;

  const explicitPath = process.env.KIRO2CLAUDE_CLIENT_PROFILE_PATH?.trim();
  const fixturePath =
    explicitPath && explicitPath.length > 0
      ? expandTilde(explicitPath)
      : resolveDefaultFixturePath();

  if (fixturePath) {
    try {
      const text = fs.readFileSync(fixturePath, 'utf-8');
      const profile = parseCaptured(JSON.parse(text));
      logger.info(
        `Loaded kiro-cli client profile from ${fixturePath} (kiro-cli ${profile.kiroCliVersion})`,
      );
      cached = profile;
      return profile;
    } catch (e) {
      logger.warn(
        `Failed to load kiro-cli client profile from ${fixturePath}, falling back to built-in: ${e}`,
      );
    }
  } else {
    logger.info('No kiro-cli client profile fixture found, using built-in defaults');
  }

  // Fallback 走同一套归一化(opt-out 在这里补上)—— 保持与 fixture 路径同构
  cached = { ...FALLBACK_PROFILE, requests: normalizeRequests(FALLBACK_PROFILE.requests) };
  return cached;
}

/** 仅用于测试：重置内部缓存，让下次 `getKiroClientProfile()` 重新加载 */
export function _resetKiroClientProfileCacheForTesting(): void {
  cached = undefined;
}

/** 启动期 auto-capture 完成后调用:丢掉旧缓存,改用新写入的 fixture。 */
export function reloadKiroClientProfile(): KiroClientProfile {
  cached = undefined;
  return getKiroClientProfile();
}

// ---------------------------------------------------------------------------
// OIDC 刷新(Rust 外壳,不在 fixture 里)
// ---------------------------------------------------------------------------

/**
 * kiro-cli Rust 外壳刷新 token(AWS SSO OIDC `CreateToken`)的请求形态,复测 `test/manual/oidc-refresh-capture.sh`。
 * 不在 fixture 里:`scripts/capture-kiro-cli.sh` 录不到它(要 TLS 中间人)。头的先后与写法照抓包的
 * rawHeaders,没有 `Connection`;UA 与 `x-amz-user-agent` 相同,不带 `md/appVersion`。`maxAttempts` 是
 * 抓包值,与 KAS 的默认值碰巧相同,别改成引用它。
 */
export const OIDC_REFRESH_REQUEST = {
  userAgent:
    'aws-sdk-rust/1.6.0 ua/2.1 api/ssooidc/1.100.0 os/{os} lang/rust/1.94.1 m/E,N app/AmazonQ-For-CLI',
  headerOrder: [
    'content-type',
    'content-length',
    'user-agent',
    'x-amz-user-agent',
    'amz-sdk-request',
    'amz-sdk-invocation-id',
    'accept',
    'accept-encoding',
    'host',
  ],
  maxAttempts: 3,
} as const;

// ---------------------------------------------------------------------------
// 便捷方法:渲染一个操作的静态头
// ---------------------------------------------------------------------------

/** UA 模板里的平台占位符(`{jsOs}` / `{platform}` / `{os}`)换成当前平台的写法。 */
export function renderUaTemplate(ua: string): string {
  return ua
    .replaceAll('{jsOs}', JS_OS_TOKEN)
    .replaceAll('{platform}', process.platform)
    .replaceAll('{os}', currentOsToken());
}

/** 取出某个操作的静态头,UA 模板按当前平台渲染。每次返回新对象,调用方可直接往里加头。 */
export function renderRequestHeaders(
  profile: KiroClientProfile,
  operation: UpstreamOperation,
): Record<string, string> {
  const headers = { ...profile.requests[operation].headers };
  for (const name of UA_HEADERS) {
    if (headers[name] !== undefined) headers[name] = renderUaTemplate(headers[name]);
  }
  return headers;
}
