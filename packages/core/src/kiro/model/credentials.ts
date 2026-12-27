import type { Config } from '../../model/config.js';
import { effectiveApiRegion, effectiveAuthRegion } from '../../model/config.js';

/**
 * Kiro 凭据（device code flow / AWS SSO OIDC），运行期从 kiro-cli 的本地 SQLite 加载。
 * `clientId` / `clientSecret` 来自设备注册（`auth_kv` 表的 `*:device-registration` key），
 * `CreateToken` 必需；Builder ID 登录底层也走同一套 OIDC 流程。
 */
export interface KiroCredentials {
  accessToken?: string;
  refreshToken?: string;
  profileArn?: string;
  expiresAt?: string;
  clientId?: string;
  clientSecret?: string;
  region?: string;
  authRegion?: string;
  apiRegion?: string;
}

/** Token 刷新用的 region：凭据.authRegion > 凭据.region > config.authRegion > config.region */
export function credentialEffectiveAuthRegion(cred: KiroCredentials, config: Config): string {
  return cred.authRegion ?? cred.region ?? effectiveAuthRegion(config);
}

/** API 请求用的 region：凭据.apiRegion > config.apiRegion > config.region */
export function credentialEffectiveApiRegion(cred: KiroCredentials, config: Config): string {
  return cred.apiRegion ?? effectiveApiRegion(config);
}
