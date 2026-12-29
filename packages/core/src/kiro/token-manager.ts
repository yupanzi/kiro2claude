/**
 * Token 管理:kiro-cli device code flow 凭据的过期检测和刷新。`SingleTokenManager` 管单个凭据的
 * 生命周期:lazy refresh、并发互斥、刷新后写回同一个 SQLite 库。刷新唯一路径是 AWS SSO OIDC
 * `CreateToken`(camelCase Smithy wire format)。
 */

import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import type { Config } from '../model/config.js';
import { getLogger, logger } from '../shared/logger.js';
import { extractRetryAfter } from '../shared/retry-after.js';
import { getKiroClientProfile, OIDC_REFRESH_REQUEST, renderUaTemplate } from './client-profile.js';
import { declaresFeatureNotSupported, withDenialCooldown } from './denial-cooldown.js';
import type { KiroCredentials } from './model/credentials.js';
import {
  credentialEffectiveApiRegion,
  credentialEffectiveAuthRegion,
} from './model/credentials.js';
import type { TokenRefreshRequest, TokenRefreshResponse } from './model/token-refresh.js';
import type { UsageLimitsResponse } from './model/usage-limits.js';
import { operationRequest, RETRY_HEADERS } from './operation-request.js';
import { applyRetryHeaders } from './retry-executor.js';
import {
  reloadFromSqlite,
  type SqliteCredentialSource,
  saveToSqlite,
} from './sqlite-credentials.js';
import { orderMembers, WIRE_MEMBERS, wireTransport } from './wire-order.js';

// ---------------------------------------------------------------------------
// Token 过期判定辅助函数
// ---------------------------------------------------------------------------

/** 判断 token 是否会在 N 分钟内过期；无 expiresAt 返回 undefined */
export function isTokenExpiringWithin(
  credentials: KiroCredentials,
  minutes: number,
): boolean | undefined {
  if (!credentials.expiresAt) return undefined;
  const expiresMs = Date.parse(credentials.expiresAt);
  if (Number.isNaN(expiresMs)) return undefined;
  return expiresMs <= Date.now() + minutes * 60_000;
}

/** 判断 token 是否已过期（带 5 分钟安全边界） */
export function isTokenExpired(credentials: KiroCredentials): boolean {
  return isTokenExpiringWithin(credentials, 5) ?? true;
}

/** 判断 token 是否即将过期（10 分钟内） */
export function isTokenExpiringSoon(credentials: KiroCredentials): boolean {
  return isTokenExpiringWithin(credentials, 10) ?? false;
}

/** 校验 refreshToken 存在且非空；通过后调用点可以安全地把 refreshToken 当作 `string` 用 */
export function validateRefreshToken(
  credentials: KiroCredentials,
): asserts credentials is KiroCredentials & { refreshToken: string } {
  if (!credentials.refreshToken || credentials.refreshToken.length === 0) {
    throw new Error('Missing refreshToken in kiro-cli SQLite credentials');
  }
}

// ---------------------------------------------------------------------------
// RefreshTokenInvalidError / KiroHttpError
// ---------------------------------------------------------------------------

/** refreshToken 被上游永久作废（400 + invalid_grant） */
export class RefreshTokenInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefreshTokenInvalidError';
  }
}

/**
 * 从 Kiro/AWS 上游收到的非 2xx HTTP 错误;status 是结构化字段,不必反解错误消息。由 `refreshToken`
 * (OIDC `CreateToken`,不含 invalid_grant 永久失败)和 `getUsageLimits` 抛出。
 *
 * 源头不污染:`.message` 是固定字符串(如 "Rate limited"),**不**拼上游 body;上游原文走
 * `upstreamBody`(只给 logger,绝不进 wire-format response),`Retry-After` 走 `retryAfter`(原样透传)。
 * RequestId 等敏感字段从一开始就不进暴露路径,error mapper 不必反清洗。
 *
 * `skippedUpstream`:这次没有发上游,是冷却期里网关替上游回的同一个错误(`denial-cooldown.ts`),日志据此降级。
 */
export class KiroHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** 上游响应体原文，仅供 logger 使用；永远不进 wire-format response */
    public readonly upstreamBody?: string,
    /** 上游 `Retry-After` 响应头原文（delta-seconds 或 HTTP-date，原样透传） */
    public readonly retryAfter?: string,
    /** 没发上游:冷却期内由网关替上游回的错误 */
    public readonly skippedUpstream = false,
  ) {
    super(message);
    this.name = 'KiroHttpError';
  }
}

// ---------------------------------------------------------------------------
// codewhispererruntime 非流式服务 host 解析
// ---------------------------------------------------------------------------

/**
 * 按 region 解析 codewhispererruntime 非流式服务 host。kiro-cli 的 endpoint 表(`fig_api_client::endpoints`):
 *   - us-east-1      → `codewhisperer.us-east-1.amazonaws.com`
 *   - us-gov-east-1  → `q.us-gov-east-1.amazonaws.com`
 *   - us-gov-west-1  → `q.us-gov-west-1.amazonaws.com`
 *   - eu-central-1   → `q.eu-central-1.amazonaws.com`
 *
 * 表外的商业 region 按最保守的 `q.{region}` 兜底。streaming service(GenerateAssistantResponse /
 * InvokeMCP)走 `runtime.{region}.kiro.dev`,和这里不同。
 */
function runtimeServiceHost(region: string): string {
  if (region === 'us-east-1') return `codewhisperer.${region}.amazonaws.com`;
  return `q.${region}.amazonaws.com`;
}

// ---------------------------------------------------------------------------
// Token 刷新（AWS SSO OIDC CreateToken）
// ---------------------------------------------------------------------------

/**
 * 刷新 Token(AWS SSO OIDC `CreateToken`)。请求和响应体都必须是 **camelCase**(Smithy wire format);
 * snake_case 会让 AWS 返回误导性的 `401 invalid_client`。契约测试 `test/kiro/model/token-refresh.test.ts`。
 */
export async function refreshToken(
  credentials: KiroCredentials,
  config: Config,
): Promise<KiroCredentials> {
  validateRefreshToken(credentials);

  const log = getLogger();
  const refreshStart = Date.now();

  const clientId = credentials.clientId;
  if (!clientId) throw new Error('Missing clientId in kiro-cli device registration');
  const clientSecret = credentials.clientSecret;
  if (!clientSecret) throw new Error('Missing clientSecret in kiro-cli device registration');

  const region = credentialEffectiveAuthRegion(credentials, config);
  log.info({ msg: 'refreshing token (AWS SSO OIDC)', region });
  const refreshUrl = `https://oidc.${region}.amazonaws.com/token`;

  const client = axios.create({ timeout: 60_000 });

  const body = orderMembers<TokenRefreshRequest>(
    {
      clientId,
      clientSecret,
      refreshToken: credentials.refreshToken,
      grantType: 'refresh_token',
    },
    WIRE_MEMBERS.createToken,
  );

  const ua = renderUaTemplate(OIDC_REFRESH_REQUEST.userAgent);
  const refreshHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': ua,
    'x-amz-user-agent': ua,
    accept: '*/*',
    'accept-encoding': 'gzip',
    host: `oidc.${region}.amazonaws.com`,
  };
  // OIDC 是另一个服务(AWS SSO OIDC,不是 Kiro),不发 Kiro 自定义头;只共用 AWS SDK 的 `amz-sdk-*`
  // 语法,所以复用同一个 formatter,差异只在参数里。
  applyRetryHeaders(refreshHeaders, uuidv4(), 1, {
    maxAttempts: OIDC_REFRESH_REQUEST.maxAttempts,
    kiroAttemptHeader: false,
  });

  const response = await client.post(refreshUrl, body, {
    headers: refreshHeaders,
    transport: wireTransport(OIDC_REFRESH_REQUEST.headerOrder),
    validateStatus: () => true,
  });

  const status = response.status;
  if (status < 200 || status >= 300) {
    const bodyText =
      typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '');

    // 400 + invalid_grant → 永久失败
    if (
      status === 400 &&
      bodyText.includes('"invalid_grant"') &&
      bodyText.includes('Invalid refresh token provided')
    ) {
      throw new RefreshTokenInvalidError(
        `kiro-cli refreshToken invalidated (invalid_grant): ${bodyText}. ` +
          "Re-run 'kiro-cli login --use-device-flow' to obtain a new credential.",
      );
    }

    const errorMsg =
      status === 401
        ? 'Credentials expired or invalid, re-authentication required'
        : status === 403
          ? 'Insufficient permissions to refresh token'
          : status === 429
            ? 'Rate limited'
            : status >= 500 && status < 600
              ? 'Server error, AWS OIDC service temporarily unavailable'
              : 'Token refresh failed';
    const retryAfter = extractRetryAfter(response.headers);
    log.error({
      msg: 'upstream http error',
      endpoint: 'oidc-token',
      upstream_status: status,
      upstream_body: bodyText,
      upstream_retry_after: retryAfter,
    });
    throw new KiroHttpError(status, errorMsg, bodyText, retryAfter);
  }

  const data = response.data as TokenRefreshResponse;

  log.info({
    msg: 'token refreshed',
    duration_ms: Date.now() - refreshStart,
    status: response.status,
  });

  const newCredentials: KiroCredentials = { ...credentials };
  newCredentials.accessToken = data.accessToken;

  if (data.refreshToken) {
    newCredentials.refreshToken = data.refreshToken;
  }
  if (data.expiresIn != null) {
    newCredentials.expiresAt = new Date(Date.now() + data.expiresIn * 1000).toISOString();
  }
  if (data.profileArn) {
    newCredentials.profileArn = data.profileArn;
  }

  return newCredentials;
}

/**
 * 拉取使用额度(纯透传上游)。
 *
 * 照 kiro-cli Rust 外壳在 `kiro-cli whoami` 里发的那一条:Smithy awsJson1_0(POST / + x-amz-target)。
 * KAS 也查额度,但走控制面(`KiroControlPlaneBearerService`,`management.{region}.kiro.dev`)且不要邮箱;
 * 网关要把邮箱透传给 `/kiro/usage`,所以用外壳这条。它属于 codewhispererruntime 非流式服务,host 见
 * `runtimeServiceHost`(对话走 `runtime.{region}.kiro.dev`)。
 *
 * `isEmailRequired=true` 让上游在 userInfo 里返回真实邮箱;不设时 userInfo.email 一律为 null。
 */
const USAGE_LIMITS_FORBIDDEN_MESSAGE = 'Insufficient permissions to fetch usage limits';

export async function getUsageLimits(
  credentials: KiroCredentials,
  config: Config,
  token: string,
): Promise<UsageLimitsResponse> {
  getLogger().debug('Fetching usage limits...');

  const region = credentialEffectiveApiRegion(credentials, config);
  const host = runtimeServiceHost(region);

  const { url, headers, transport } = operationRequest('getUsageLimits', host, token);
  // 单次调用(不重试),头仍照抄 kiro-cli 声明的 `max=3`;本端点没有 `x-amzn-kiro-attempt` 的抓包证据,
  // 故不发。**故意**不走 RetryExecutor:它抛 ProviderError,而 `/kiro/usage` 与 plugin capability 都按
  // KiroHttpError 分流(routes/kiro.ts `translateUsageError`),executor 的 body 分类器也是按 messages
  // 端点的错误体设计的;要统一得连错误语义一起迁。
  applyRetryHeaders(headers, uuidv4(), 1, RETRY_HEADERS.getUsageLimits);

  // kiro-cli 把同一组参数同时放在 query string 和 body 里,顺序也相同。
  const params = {
    ...(credentials.profileArn ? { profileArn: credentials.profileArn } : {}),
    origin: getKiroClientProfile().kas.body.origin,
  };
  const body = { ...params, isEmailRequired: true };
  const query = new URLSearchParams({ ...params, isEmailRequired: 'true' });

  const client = axios.create({ timeout: 60_000 });

  const response = await client.post(`${url}?${query.toString()}`, body, {
    headers,
    validateStatus: () => true,
    transport,
  });

  const status = response.status;
  if (status < 200 || status >= 300) {
    const bodyText =
      typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '');
    const errorMsg =
      status === 401
        ? 'Authentication failed, token invalid or expired'
        : status === 403
          ? USAGE_LIMITS_FORBIDDEN_MESSAGE
          : status === 429
            ? 'Rate limited'
            : status >= 500 && status < 600
              ? 'Server error, AWS service temporarily unavailable'
              : 'Failed to fetch usage limits';
    const retryAfter = extractRetryAfter(response.headers);
    getLogger().error({
      msg: 'upstream http error',
      endpoint: 'getUsageLimits',
      upstream_status: status,
      upstream_body: bodyText,
      upstream_retry_after: retryAfter,
    });
    throw new KiroHttpError(status, errorMsg, bodyText, retryAfter);
  }

  getLogger().debug({ msg: 'raw getUsageLimits response', usage_limits_raw: response.data });
  return response.data as UsageLimitsResponse;
}

// ============================================================================
// AsyncMutex —— 基于 Promise 的互斥锁，给刷新流程用
// ============================================================================

class AsyncMutex {
  private _locked = false;
  private _waiters: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    while (this._locked) {
      await new Promise<void>((resolve) => this._waiters.push(resolve));
    }
    this._locked = true;
    return () => {
      this._locked = false;
      const next = this._waiters.shift();
      if (next) next();
    };
  }
}

// ============================================================================
// SingleTokenManager
// ============================================================================

/** 一次 API 调用的上下文，绑定一对 credential + access token */
export interface CallContext {
  /** 凭据信息（用于构造请求头） */
  credentials: KiroCredentials;
  /** access token */
  token: string;
}

/**
 * 单凭据 Token 管理器,职责只到「一个 kiro-cli 凭据的生命周期」:过期时 lazy refresh、`AsyncMutex`
 * 双检锁避免并发刷新、刷新成功后写回原 SQLite 库(字段与 kiro-cli 兼容,kiro-cli 下次启动能直接用)。
 */
export class SingleTokenManager {
  private _config: Config;
  private _credentials: KiroCredentials;
  private _source: SqliteCredentialSource;
  private _refreshLock: AsyncMutex;
  private readonly _usageLimits: () => Promise<UsageLimitsResponse>;

  constructor(config: Config, credentials: KiroCredentials, source: SqliteCredentialSource) {
    this._config = config;
    this._credentials = { ...credentials };
    this._source = source;
    this._refreshLock = new AsyncMutex();
    // 账号没有额度查询功能(如共享额度池里没分到席位)时冷却,别让下游的轮询逐次打到上游
    this._usageLimits = withDenialCooldown({
      operation: 'getUsageLimits',
      call: async () => {
        const ctx = await this.acquireContext();
        return await getUsageLimits(ctx.credentials, this._config, ctx.token);
      },
      deniedBody: (err) =>
        err instanceof KiroHttpError &&
        err.status === 403 &&
        declaresFeatureNotSupported(err.upstreamBody)
          ? (err.upstreamBody ?? '')
          : undefined,
      blockedError: (body) =>
        new KiroHttpError(403, USAGE_LIMITS_FORBIDDEN_MESSAGE, body, undefined, true),
    });
  }

  /** 拿到 Config 引用 */
  config(): Config {
    return this._config;
  }

  /** 获取一次 API 调用的上下文;token 已过期或即将过期时 lazy refresh(双检锁防重复刷新)。 */
  async acquireContext(): Promise<CallContext> {
    const log = getLogger();
    const needsRefresh =
      isTokenExpired(this._credentials) || isTokenExpiringSoon(this._credentials);

    if (needsRefresh) {
      const refreshStart = Date.now();
      const release = await this._refreshLock.acquire();
      try {
        // 拿到锁之后再检查一次，避免与其他协程重复刷新
        if (isTokenExpired(this._credentials) || isTokenExpiringSoon(this._credentials)) {
          await this.doRefresh();
          log.info({
            msg: 'token refreshed via acquireContext',
            expires_at: this._credentials.expiresAt,
            duration_ms: Date.now() - refreshStart,
          });
        } else {
          log.debug('Token already refreshed by another request, skipping');
        }
      } finally {
        release();
      }
    }

    const token = this._credentials.accessToken;
    if (!token) throw new Error('No access_token available after refresh');

    return { credentials: { ...this._credentials }, token };
  }

  /** 强制刷新 Token(executor 的 401 路径调用)。 */
  async forceRefreshToken(): Promise<void> {
    const log = getLogger();
    const start = Date.now();
    // Snapshot the bearer we're about to invalidate BEFORE queuing on the lock.
    const staleToken = this._credentials.accessToken;
    const release = await this._refreshLock.acquire();
    try {
      // De-dup the thundering herd: of N requests that hit 401 on the same stale
      // bearer, the first through the lock rotates it and the rest skip. Otherwise
      // each would run CreateToken + SQLite writeback, adding latency and risking
      // OIDC rate limits / invalidating a token another holder is using.
      if (this._credentials.accessToken !== staleToken) {
        log.debug('Token already force-refreshed by another request, skipping');
        return;
      }
      await this.doRefresh();
    } finally {
      release();
    }
    log.info({ msg: 'token force-refreshed', duration_ms: Date.now() - start });
  }

  /**
   * 拉取当前凭据的使用额度:先确保 token 新鲜,上游响应原样返回。上游说过这个账号没有这项功能
   * (403 FEATURE_NOT_SUPPORTED)时,冷却期内不发上游,直接抛同样的错误(`denial-cooldown.ts`)。
   */
  async getUsageLimits(): Promise<UsageLimitsResponse> {
    return await this._usageLimits();
  }

  // ========================================================================
  // 内部辅助
  // ========================================================================

  /**
   * 执行一次 token 刷新;失败时带一次 stale-token 重试。
   *
   * 400/401(含 invalid_grant)可能是 kiro-cli 再次登录旋转了凭据:从 SQLite 重读一次;永久失败只能用
   * 确已更新的凭据恢复,不能重试同一个失效 refresh token。必须持有 `_refreshLock` 调用,验证成功前
   * 不得替换内存凭据或持久化源。
   */
  private async doRefresh(): Promise<void> {
    let newCreds: KiroCredentials;
    let newSource = this._source;
    try {
      newCreds = await refreshToken(this._credentials, this._config);
    } catch (e: unknown) {
      if (this.shouldRetryFromSqlite(e)) {
        getLogger().warn({ msg: 'token refresh failed, reloading from SQLite', error: String(e) });
        ({ credentials: newCreds, source: newSource } = await this.reloadAndRetryRefresh(e));
      } else {
        throw e;
      }
    }

    if (
      typeof newCreds.accessToken !== 'string' ||
      !newCreds.accessToken ||
      isTokenExpired(newCreds)
    ) {
      throw new Error('Refreshed token is still invalid or expired');
    }

    this._credentials = { ...newCreds };
    this._source = newSource;
    this.persistRefreshedCredentials();
  }

  /**
   * 刷新失败是否该触发 SQLite 重读重试。400/401 通常是 refresh token 在 OIDC 端已被作废(期间 kiro-cli
   * 重新走了 device flow)。`RefreshTokenInvalidError` 只说明内存中的 token 失效,不代表 SQLite 里的新登录
   * 也失效;是否重试由重读后的凭据变化决定。
   */
  private shouldRetryFromSqlite(error: unknown): boolean {
    return (
      error instanceof RefreshTokenInvalidError ||
      (error instanceof KiroHttpError && (error.status === 400 || error.status === 401))
    );
  }

  /** 从 SQLite 重读一次；返回候选凭据，由 doRefresh 验证后统一提交。 */
  private async reloadAndRetryRefresh(
    originalError: unknown,
  ): Promise<{ credentials: KiroCredentials; source: SqliteCredentialSource }> {
    const result = reloadFromSqlite(this._source);
    if (!result) {
      if (originalError instanceof RefreshTokenInvalidError) throw originalError;
      throw new Error('SQLite reload found no credentials');
    }

    if (originalError instanceof RefreshTokenInvalidError) {
      const candidate = result.credentials;
      // 本机新登录的 bearer 可直接使用；相同 bearer 即使 expiry 被改新，也不能
      // 当作恢复成功(forceRefreshToken 可能正是在处理这个 bearer 的 401)。
      if (
        typeof candidate.accessToken === 'string' &&
        candidate.accessToken.length > 0 &&
        candidate.accessToken !== this._credentials.accessToken &&
        !isTokenExpired(candidate) &&
        !isTokenExpiringSoon(candidate)
      ) {
        return result;
      }

      const refreshChanged =
        candidate.refreshToken !== this._credentials.refreshToken ||
        candidate.clientId !== this._credentials.clientId ||
        candidate.clientSecret !== this._credentials.clientSecret ||
        credentialEffectiveAuthRegion(candidate, this._config) !==
          credentialEffectiveAuthRegion(this._credentials, this._config);
      if (!refreshChanged) throw originalError;
    }

    // 至多一次重试，不递归；OIDC 再失败时保留原内存与 SQLite，等待后续真正的新登录。
    return { ...result, credentials: await refreshToken(result.credentials, this._config) };
  }

  /**
   * 把刷新后的凭据写回 SQLite。失败只打 warn、不上抛:内存里已刷新成功,只影响进程重启后的状态。
   */
  private persistRefreshedCredentials(): void {
    try {
      saveToSqlite(this._source, this._credentials);
      logger.debug('Credentials written back to SQLite');
    } catch (e) {
      logger.warn({ msg: 'credential write-back failed', error: String(e) });
    }
  }
}
