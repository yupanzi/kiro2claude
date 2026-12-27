/**
 * kiro-cli SQLite 库(如 `~/.local/share/kiro-cli/data.sqlite3`)的凭据读写:加载 device code flow
 * 产生的 OIDC 凭据,刷新后写回同一个库。Builder ID 与 IAM Identity Center 登录都走这条路。
 */

import fs from 'node:fs';
import Database from 'better-sqlite3';
import { logger } from '../shared/logger.js';
import type { KiroCredentials } from './model/credentials.js';
import { SqliteCredentialCorruptedError } from './sqlite-errors.js';

/** 同 kiro-cli 的 5 秒 busy_timeout:放小会在 kiro-cli 并发写入时误报 `SQLITE_BUSY`,放大无收益。 */
const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** device code flow 写入的 token 键 */
const SQLITE_TOKEN_KEY = 'kirocli:odic:token';

/** device code flow 写入的设备注册键 */
const SQLITE_REGISTRATION_KEY = 'kirocli:odic:device-registration';

/**
 * 当前选中的 CodeWhisperer Profile 存在 `state` 表,不在 token JSON 里:device code flow 下 token JSON
 * 通常没有 `profile_arn`,所以回退读 state 表。值形如:
 * ```json
 * { "arn": "arn:aws:codewhisperer:us-east-1:<acct>:profile/<id>",
 *   "profile_name": "KiroProfile-us-east-1" }
 * ```
 */
const SQLITE_PROFILE_STATE_KEY = 'api.codewhisperer.profile';

interface SqliteProfileState {
  arn?: string;
  profile_name?: string;
}

/** kiro-cli 用 snake_case */
interface SqliteTokenData {
  access_token?: string;
  refresh_token?: string;
  profile_arn?: string;
  region?: string;
  scopes?: string[];
  expires_at?: string;
  /** 来自 kiro-cli 的其他字段（oauth_flow / start_url 等），写回时保留 */
  [key: string]: unknown;
}

interface SqliteRegistrationData {
  client_id?: string;
  client_secret?: string;
  region?: string;
}

/** 供写回和重读使用 */
export interface SqliteCredentialSource {
  dbPath: string;
  /** 来自 kiro-cli 的额外字段（写回时原样保留） */
  extraFields: Record<string, unknown>;
  /** 写回时保留 */
  scopes?: string[];
  /** SSO region，用于 OIDC endpoint；可能与 API region 不同 */
  ssoRegion?: string;
}

/**
 * key 不存在 → `undefined`(尚未登录);JSON 损坏 → 抛 `SqliteCredentialCorruptedError`,让调用方
 * 区分首次启动与存储损坏(非关键读取可以 catch 掉)。
 */
function readAuthKvJson<T>(db: Database.Database, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM auth_kv WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch (e) {
    logger.error({ msg: 'SQLite credential corrupted', key, error: String(e) });
    throw new SqliteCredentialCorruptedError(key, e);
  }
}

/** 只读打开,按 kiro-cli 约定的 key 读 token 与设备注册。 */
export function loadFromSqlite(
  dbPath: string,
): { credentials: KiroCredentials; source: SqliteCredentialSource } | undefined {
  if (!fs.existsSync(dbPath)) {
    logger.warn(`SQLite database does not exist: ${dbPath}`);
    return undefined;
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const tokenData = readAuthKvJson<SqliteTokenData>(db, SQLITE_TOKEN_KEY);
    if (!tokenData) {
      logger.debug('No valid token data found in SQLite database');
      return undefined;
    }

    const registration = readAuthKvJson<SqliteRegistrationData>(db, SQLITE_REGISTRATION_KEY);

    const ssoRegion = tokenData.region ?? registration?.region;

    // 受管字段之外的作为 extraFields,写回时保留
    const { access_token, refresh_token, profile_arn, region, scopes, expires_at, ...extraFields } =
      tokenData;

    // 见 SQLITE_PROFILE_STATE_KEY
    let profileArn = profile_arn;
    if (!profileArn) {
      try {
        const row = db
          .prepare('SELECT value FROM state WHERE key = ?')
          .get(SQLITE_PROFILE_STATE_KEY) as { value: string | Buffer } | undefined;
        if (row) {
          const raw = typeof row.value === 'string' ? row.value : row.value.toString('utf-8');
          try {
            const parsed = JSON.parse(raw) as SqliteProfileState;
            if (typeof parsed.arn === 'string' && parsed.arn.length > 0) {
              profileArn = parsed.arn;
              logger.debug(
                `Loaded profileArn from SQLite state '${SQLITE_PROFILE_STATE_KEY}': ${parsed.arn}`,
              );
            }
          } catch (e) {
            logger.warn(`Failed to parse SQLite state '${SQLITE_PROFILE_STATE_KEY}' JSON: ${e}`);
          }
        }
      } catch {
        // state 表或 key 不存在(还没激活过 profile)，忽略
      }
    }

    const credentials: KiroCredentials = {
      accessToken: access_token,
      refreshToken: refresh_token,
      profileArn,
      expiresAt: expires_at,
      region: ssoRegion,
      clientId: registration?.client_id,
      clientSecret: registration?.client_secret,
    };

    const source: SqliteCredentialSource = {
      dbPath,
      extraFields,
      scopes,
      ssoRegion,
    };

    return { credentials, source };
  } finally {
    db.close();
  }
}

/** 只覆盖受管字段,kiro-cli 的其余字段(oauth_flow / start_url 等)原样保留。 */
export function saveToSqlite(source: SqliteCredentialSource, credentials: KiroCredentials): void {
  if (!fs.existsSync(source.dbPath)) {
    throw new Error(`SQLite database does not exist: ${source.dbPath}`);
  }

  const db = new Database(source.dbPath, { readonly: false });
  try {
    db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);

    const tokenData: SqliteTokenData = {
      ...source.extraFields,
      access_token: credentials.accessToken,
      refresh_token: credentials.refreshToken,
      profile_arn: credentials.profileArn,
      region: source.ssoRegion ?? credentials.region,
      scopes: source.scopes,
      expires_at: credentials.expiresAt,
    };

    const result = db
      .prepare('UPDATE auth_kv SET value = ? WHERE key = ?')
      .run(JSON.stringify(tokenData), SQLITE_TOKEN_KEY);

    if (result.changes > 0) {
      logger.debug(`Wrote credentials back to SQLite key: ${SQLITE_TOKEN_KEY}`);
    } else {
      logger.warn(`SQLite write-back: row '${SQLITE_TOKEN_KEY}' not found in auth_kv`);
    }
  } finally {
    db.close();
  }
}

/** stale-token 重试路径用。 */
export function reloadFromSqlite(
  source: SqliteCredentialSource,
): { credentials: KiroCredentials; source: SqliteCredentialSource } | undefined {
  return loadFromSqlite(source.dbPath);
}
