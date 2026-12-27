/**
 * AWS SSO OIDC `CreateToken`（Smithy 风格）的请求/响应类型。字段都是 **camelCase**：
 * snake_case（`client_id` / `refresh_token`）会得到 `401 invalid_client`。
 * 守卫 `test/kiro/model/token-refresh.test.ts`。
 */

export interface TokenRefreshRequest {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  grantType: string;
}

export interface TokenRefreshResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  profileArn?: string;
}
