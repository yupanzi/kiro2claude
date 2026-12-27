/**
 * 唯一凭据入口:`KIRO2CLAUDE_SQLITE_DB_PATH` 指向 kiro-cli 登录后的 SQLite 数据库。登录走 device code
 * flow(Builder ID 或 IAM Identity Center),由 `kiro-cli login --use-device-flow` 或 bootstrap-login 触发。
 * 见 <https://kiro.dev/docs/cli/authentication/>。
 */

import { logger } from '../shared/logger.js';
import { expandTilde } from '../shared/paths.js';
import type { KiroCredentials } from './model/credentials.js';
import { loadFromSqlite, type SqliteCredentialSource } from './sqlite-credentials.js';

export interface LoadedCredentials {
  credentials: KiroCredentials;
  source: SqliteCredentialSource;
}

/** 路径里的 `~/` 展开为 `$HOME`;未设置或库里没有有效 token 时抛错。 */
export function loadCredentialsFromEnv(): LoadedCredentials {
  const sqlitePathRaw = process.env.KIRO2CLAUDE_SQLITE_DB_PATH?.trim();
  if (!sqlitePathRaw) {
    throw new Error(
      'KIRO2CLAUDE_SQLITE_DB_PATH is required. Run `kiro-cli login --use-device-flow` ' +
        'and set KIRO2CLAUDE_SQLITE_DB_PATH to the resulting SQLite database path. ' +
        'See https://kiro.dev/docs/cli/authentication/',
    );
  }

  const expanded = expandTilde(sqlitePathRaw);
  const result = loadFromSqlite(expanded);
  if (!result) {
    throw new Error(
      `KIRO2CLAUDE_SQLITE_DB_PATH (${expanded}) does not contain a valid kiro-cli credential. ` +
        "Run 'kiro-cli login --use-device-flow' to (re-)authenticate.",
    );
  }

  logger.info(`Loaded credentials from kiro-cli SQLite: ${expanded}`);
  return { credentials: result.credentials, source: result.source };
}
