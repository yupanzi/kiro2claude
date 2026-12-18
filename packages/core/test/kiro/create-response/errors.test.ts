import { describe, expect, it } from 'vitest';
import {
  normalizeCreateResponseError,
  streamErrorToException,
} from '../../../src/kiro/create-response/errors.js';
import { classifyErrorBody } from '../../../src/kiro/provider-error.js';

const body = (code: string | undefined, message = 'm', type = 'invalid_request') =>
  JSON.stringify({ error: { message, type, param: null, ...(code ? { code } : {}) } });

describe('normalizeCreateResponseError', () => {
  it('maps error codes to the reason names the shared classifiers know', () => {
    const reason = (code: string, status = 400) =>
      JSON.parse(normalizeCreateResponseError(status, body(code))).reason;
    expect(reason('kiro:thinking_signature_invalid')).toBe('THINKING_SIGNATURE_INVALID');
    expect(reason('context_length_exceeded')).toBe('CONTENT_LENGTH_EXCEEDS_THRESHOLD');
    expect(reason('model_not_found', 404)).toBe('INVALID_MODEL_ID');
    expect(reason('kiro:image_format_unsupported')).toBe('IMAGE_FORMAT_UNSUPPORTED');
    // 413 只有一种含义,不管 code 写什么
    expect(reason('whatever', 413)).toBe('CONTENT_LENGTH_EXCEEDS_THRESHOLD');
  });

  it('classifies end to end like the GAR bodies do', () => {
    const kind = (status: number, b: string) =>
      classifyErrorBody(status, normalizeCreateResponseError(status, b))?.kind;
    expect(kind(400, body('kiro:thinking_signature_invalid'))).toBe('thinking_signature_invalid');
    expect(kind(400, body('context_length_exceeded'))).toBe('context_window_full');
    expect(kind(402, body('credit_balance_exhausted'))).toBe('quota_exhausted');
  });

  it('keeps the message (bearer-token detection reads it) and omits an unknown reason', () => {
    expect(JSON.parse(normalizeCreateResponseError(403, body(undefined, 'bearer …')))).toEqual({
      message: 'bearer …',
    });
  });

  it('leaves bodies of any other shape untouched', () => {
    for (const raw of ['', '<html>', '{"message":"x","reason":"Y"}', 'null', '{"error":"x"}']) {
      expect(normalizeCreateResponseError(500, raw)).toBe(raw);
    }
  });
});

describe('streamErrorToException', () => {
  const cases: Array<[Record<string, unknown> | undefined, string]> = [
    [{ type: 'too_many_requests' }, 'ThrottlingException'],
    [{ code: 'rate_limit_exceeded' }, 'ThrottlingException'],
    [{ type: 'insufficient_quota' }, 'ServiceQuotaExceededException'],
    [{ code: 'server_is_overloaded' }, 'ServiceUnavailableException'],
    [{ type: 'invalid_request' }, 'ValidationException'],
    [{ type: 'server_error' }, 'InternalServerException'],
    [undefined, 'InternalServerException'],
  ];
  for (const [error, expected] of cases) {
    it(`${JSON.stringify(error)} → ${expected}`, () => {
      expect(streamErrorToException(error).exceptionType).toBe(expected);
    });
  }
});
