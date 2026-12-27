/**
 * 上游按账号下发的功能开关:KAS 启动时调 `KiroRuntimeService.GetFeatureConfiguration`,据此决定
 * 走哪条对话 API、报哪个会话模式。网关读同一份开关,和同账号的 kiro-cli 走同一条路。
 *
 * 响应 `configuration` 的键是 `sha256(盐 + 开关名)`(盐取自 KAS)。网关只认三个:
 *   - `vibe_to_default_v2_routing_enabled`:显式 `true` → 主会话模式 `default-v2`,显式 `false` →
 *     `vibe`;缺省(含非布尔值)= KAS 的默认模式,即 profile 录到的 `kas.body.agentMode`
 *     (抓包时 mock 不下发开关)。缺省值随 kiro-cli 版本变;
 *   - `create_response_api == "create_response"` → `POST /v1/responses`(CreateResponse),否则
 *     `GenerateAssistantResponse`;
 *   - `create_response_api_auxiliary`:KAS 把 `default-v2` 主会话及其 subagent 归为 auxiliary 调用,
 *     这一类要两个开关都开才走 CreateResponse(依据 KAS 日志 `q.converse.dispatch` 的 `callPath`)。
 *     看的是**生效**的模式,所以默认模式为 `default-v2` 时只开主开关仍走 GAR。
 * 开关组合矩阵见 `test/kiro/feature-config.test.ts`。
 *
 * 刷新规则同 KAS:缓存 15 分钟;请求超时 5 秒;失败 60 秒后再试,期间沿用上次成功的值,从未成功过
 * 则用 KAS 的默认值(GAR + profile 的默认模式)。只有第一次查询(不论成败)要等,之后在后台刷新。
 */

import { createHash } from 'node:crypto';
import { getLogger } from '../shared/logger.js';
import { getKiroClientProfile } from './client-profile.js';

const KEY_SALT = 'kiro-feature-config-key-salt-3e9b1d7a';
const TTL_MS = 15 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;

/** 两个 `create_response_api*` 开关表示「走 CreateResponse」的取值。 */
const CREATE_RESPONSE_ARM = 'create_response';

/** `vibe_to_default_v2_routing_enabled` 显式开 / 关时主会话的模式名。 */
const DEFAULT_V2_MODE = 'default-v2';
const VIBE_MODE = 'vibe';

/** 开关名 → 响应里的键。 */
export function featureConfigKey(name: string): string {
  return createHash('sha256')
    .update(KEY_SALT + name)
    .digest('hex');
}

const CREATE_RESPONSE_KEY = featureConfigKey('create_response_api');
const CREATE_RESPONSE_AUXILIARY_KEY = featureConfigKey('create_response_api_auxiliary');
const DEFAULT_V2_KEY = featureConfigKey('vibe_to_default_v2_routing_enabled');

export interface UpstreamRouting {
  /** 主对话走 CreateResponse(`/v1/responses`)还是 GenerateAssistantResponse */
  createResponse: boolean;
  /** 覆盖主会话模式;undefined = 用 profile 里的 `agentMode` */
  mainAgentMode: string | undefined;
}

export const DEFAULT_ROUTING: UpstreamRouting = { createResponse: false, mainAgentMode: undefined };

/** 本次发出的主会话模式:开关显式给的,否则 profile 录到的 KAS 默认值。 */
export function effectiveMainAgentMode(routing: UpstreamRouting): string {
  return routing.mainAgentMode ?? getKiroClientProfile().kas.body.agentMode;
}

/**
 * 响应体 → 路由。形状不对返回 undefined(按失败处理,不拿半份配置覆盖上次的好值)。
 * `defaultMainMode` = 开关缺省时 KAS 用的模式(profile 的 `kas.body.agentMode`)。
 */
export function parseFeatureConfiguration(
  body: unknown,
  defaultMainMode: string,
): UpstreamRouting | undefined {
  const configuration = (body as { configuration?: unknown } | undefined)?.configuration;
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    return undefined;
  }
  const flags = configuration as Record<string, unknown>;
  const v2Flag = flags[DEFAULT_V2_KEY];
  const mainAgentMode =
    v2Flag === true ? DEFAULT_V2_MODE : v2Flag === false ? VIBE_MODE : undefined;
  return {
    createResponse:
      flags[CREATE_RESPONSE_KEY] === CREATE_RESPONSE_ARM &&
      ((mainAgentMode ?? defaultMainMode) !== DEFAULT_V2_MODE ||
        flags[CREATE_RESPONSE_AUXILIARY_KEY] === CREATE_RESPONSE_ARM),
    mainAgentMode,
  };
}

/** 一个账号(profileArn)的开关状态。 */
interface AccountFlags {
  identity: string | undefined;
  routing: UpstreamRouting;
  /** 刷新进行中为 Infinity */
  nextRefreshAt: number;
  /** 第一次查询,不论成败;请求只等它 */
  firstLookup: Promise<void> | undefined;
}

export class FeatureConfigService {
  private account: AccountFlags | undefined;

  /** `fetchConfiguration` 发一次请求并返回响应体;非 2xx / 网络错误以抛错表示。 */
  constructor(
    private readonly fetchConfiguration: () => Promise<unknown>,
    private readonly now: () => number = Date.now,
  ) {}

  /** `identity` 标识账号(profileArn):换号后旧开关作废。 */
  async resolve(identity: string | undefined): Promise<UpstreamRouting> {
    if (!this.account || this.account.identity !== identity) {
      this.account = {
        identity,
        routing: DEFAULT_ROUTING,
        nextRefreshAt: 0,
        firstLookup: undefined,
      };
    }
    const { account } = this;
    if (this.now() >= account.nextRefreshAt) {
      const lookup = this.refresh(account);
      account.firstLookup ??= lookup;
    }
    await account.firstLookup;
    return account.routing;
  }

  private async refresh(account: AccountFlags): Promise<void> {
    const log = getLogger();
    account.nextRefreshAt = Number.POSITIVE_INFINITY;
    try {
      // 每次解析时读 profile:它可能在运行期被自动抓包改写
      const routing = parseFeatureConfiguration(
        await this.fetchConfiguration(),
        effectiveMainAgentMode(DEFAULT_ROUTING),
      );
      if (!routing) throw new Error('unexpected feature configuration shape');
      account.routing = routing;
      account.nextRefreshAt = this.now() + TTL_MS;
      log.info({
        msg: 'upstream feature configuration resolved',
        create_response: routing.createResponse,
        main_agent_mode: effectiveMainAgentMode(routing),
      });
    } catch (e) {
      account.nextRefreshAt = this.now() + RETRY_AFTER_FAILURE_MS;
      log.warn({
        msg: 'upstream feature configuration unavailable, keeping previous routing',
        had_previous: account.routing !== DEFAULT_ROUTING,
        error: String(e),
      });
    }
  }
}
