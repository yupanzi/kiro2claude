import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { describe, expect, it, vi } from 'vitest';

import { parseRetryAfter, RetryExecutor } from '../../src/kiro/retry-executor.js';
import { makeRequest, makeStubTokenManager } from '../helpers/retry-executor-stubs.js';

/** 从 `root` 沿自有属性走得到的字符串 / Buffer 里有没有 `marker`。 */
function reaches(root: unknown, marker: string): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [root];
  for (const value of queue) {
    if (typeof value === 'string' || Buffer.isBuffer(value)) {
      if (value.includes(marker)) return true;
      continue;
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const prop = Object.getOwnPropertyDescriptor(value, key);
      if (prop && 'value' in prop) queue.push(prop.value);
    }
  }
  return false;
}

describe('RetryExecutor: an open response stream', () => {
  it('does not keep the request body alive, and the body still arrives whole', async () => {
    const marker = 'REQUEST-BODY-MARKER';
    const body = marker + 'x'.repeat(1_000_000);
    let received = '';
    let finish = () => {};
    const server = http.createServer((req, res) => {
      req.setEncoding('utf-8').on('data', (c: string) => {
        received += c;
      });
      req.on('end', () => {
        res.write('first');
        finish = () => res.end('last');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    // operationRequest 只产 https URL,在 transport 上改道本地服务
    const transport = {
      request: (options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void) =>
        http.request(
          {
            ...options,
            protocol: 'http:',
            host: '127.0.0.1',
            hostname: '127.0.0.1',
            port,
            agent: false,
          },
          onResponse,
        ),
    };
    try {
      const response = await new RetryExecutor(makeStubTokenManager(), axios.create()).execute({
        ...makeRequest(body),
        axiosConfig: { responseType: 'stream', transport },
      });
      expect(received).toBe(body);
      expect(reaches(response, marker)).toBe(false);

      finish();
      let text = '';
      for await (const chunk of response.data as AsyncIterable<Buffer>) text += chunk;
      expect(text).toBe('firstlast');
    } finally {
      server.close();
    }
  });
});

describe('parseRetryAfter', () => {
  it('parses integer delta-seconds', () => {
    expect(parseRetryAfter('5')).toBe(5);
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('120')).toBe(120);
  });

  it('rounds up fractional seconds to next whole second', () => {
    expect(parseRetryAfter('1.4')).toBe(2);
    expect(parseRetryAfter('0.1')).toBe(1);
  });

  it('parses an HTTP-date in the future as a positive delta', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-05-12T00:00:00Z'));
      const future = new Date('2026-05-12T00:00:10Z').toUTCString();
      expect(parseRetryAfter(future)).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clamps an HTTP-date in the past to 0 instead of returning a negative', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-05-12T00:00:00Z'));
      const past = new Date('2026-05-11T23:59:50Z').toUTCString();
      expect(parseRetryAfter(past)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns undefined on missing, empty, or unparseable input', () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('not a number or date')).toBeUndefined();
  });

  it('takes the first value when given an array (axios edge case)', () => {
    expect(parseRetryAfter(['7', '99'])).toBe(7);
    expect(parseRetryAfter([])).toBeUndefined();
  });

  it('rejects negative delta-seconds', () => {
    expect(parseRetryAfter('-3')).toBeUndefined();
  });
});
