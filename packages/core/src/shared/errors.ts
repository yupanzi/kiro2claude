/** Shared error response primitives; in `shared/` so `claude/` and `kiro/` emit the same wire format. */

export interface ErrorResponse {
  error: ErrorDetail;
}

export interface ErrorDetail {
  type: string;
  message: string;
}

/**
 * Claude-compatible error envelope; `type` must be a Claude error type
 * (`invalid_request_error`, `api_error`, ...) so SDKs classify it.
 */
export function createErrorResponse(errorType: string, message: string): ErrorResponse {
  return {
    error: {
      type: errorType,
      message,
    },
  };
}

/** Standard 401 authentication failure body. */
export function authenticationError(): ErrorResponse {
  return createErrorResponse('authentication_error', 'Invalid API key');
}
