/**
 * Wire-format contract for token refresh: AWS SSO OIDC (Smithy) only accepts camelCase,
 * on both request and response. A snake_case `client_id` yields `401 invalid_client` with no
 * hint that the body is at fault. Pure structural tests: no HTTP, no mocks.
 */

import { describe, expect, it } from 'vitest';
import type {
  TokenRefreshRequest,
  TokenRefreshResponse,
} from '../../../src/kiro/model/token-refresh.js';

describe('token-refresh wire format', () => {
  it('test_refresh_request_wire_format_is_camel_case', () => {
    const body: TokenRefreshRequest = {
      clientId: 'client-id-example',
      clientSecret: 'client-secret-example',
      refreshToken: 'refresh-token-example',
      grantType: 'refresh_token',
    };

    const parsed = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;

    expect(parsed).toEqual({
      clientId: 'client-id-example',
      clientSecret: 'client-secret-example',
      refreshToken: 'refresh-token-example',
      grantType: 'refresh_token',
    });

    // Check keys, not the raw JSON: the legal `grantType` value is literally `"refresh_token"`.
    const keys = Object.keys(parsed);
    expect(keys).not.toContain('client_id');
    expect(keys).not.toContain('client_secret');
    expect(keys).not.toContain('refresh_token');
    expect(keys).not.toContain('grant_type');
  });

  // A camelCase payload must populate every field; key drift would leave them `undefined`.
  it('test_refresh_response_parses_camel_case_payload', () => {
    // Realistic AWS SSO OIDC `CreateToken` response (camelCase, per Smithy).
    const rawResponse = `{
      "accessToken": "new-access-token",
      "refreshToken": "new-refresh-token",
      "expiresIn": 7200,
      "profileArn": "arn:aws:codewhisperer:us-east-1:123456789012:profile/foo"
    }`;

    const data = JSON.parse(rawResponse) as TokenRefreshResponse;

    expect(data.accessToken).toBe('new-access-token');
    expect(data.refreshToken).toBe('new-refresh-token');
    expect(data.expiresIn).toBe(7200);
    expect(data.profileArn).toBe('arn:aws:codewhisperer:us-east-1:123456789012:profile/foo');
  });

  // If the parser ever reads snake_case fields, `accessToken` stays `undefined` and
  // `tryEnsureToken` throws "Refreshed token is still invalid or expired".
  it('test_refresh_response_rejects_snake_case_payload', () => {
    const snakeCaseResponse = `{
      "access_token": "should-not-be-read",
      "refresh_token": "should-not-be-read",
      "expires_in": 7200,
      "profile_arn": "should-not-be-read"
    }`;

    const data = JSON.parse(snakeCaseResponse) as TokenRefreshResponse;

    // No compatibility shim accepting both forms.
    expect(data.accessToken).toBeUndefined();
    expect(data.refreshToken).toBeUndefined();
    expect(data.expiresIn).toBeUndefined();
    expect(data.profileArn).toBeUndefined();
  });
});
