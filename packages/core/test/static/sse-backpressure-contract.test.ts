/**
 * Static guard: the SSE write path must not conflate flow control with liveness.
 *
 * `stream.write()` returns `false` for backpressure (buffer above highWaterMark,
 * wait for `'drain'`) on a healthy socket. If `safeWrite` returns that value,
 * callers read "buffer full" as "client disconnected": forwarding stops, the
 * terminal path drops `message_stop`, the upstream still drains (full billing)
 * and the log blames the client. Only large responses fill the buffer, so the
 * misread hits the most expensive ones.
 *
 * `test/claude/backpressure.test.ts` covers the behaviour; this textual guard
 * pins what it can't cheaply:
 *
 *   1. `safeWrite` never returns `raw.write(...)` — a one-token edit that reads
 *      innocent in review.
 *   2. Both stream transports call `awaitDrain`. `openai/stream-transport.ts` is
 *      a deliberate copy of the claude one (so empty-stream retry can't drift),
 *      so a fix to one side silently misses the other (e.g. a drain-grace
 *      error-level exemption with no matching branch in the OpenAI `catch`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../../src');

const STREAM_TS = path.join(SRC, 'claude/stream.ts');
const TRANSPORTS = [
  path.join(SRC, 'claude/stream-handler.ts'),
  path.join(SRC, 'openai/stream-transport.ts'),
];

/** Strip `//` line comments and block comments so prose can't satisfy a check. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('static guard: SSE backpressure contract', () => {
  it('safeWrite does not return raw.write() (flow control ≠ liveness)', () => {
    const code = stripComments(fs.readFileSync(STREAM_TS, 'utf-8'));
    expect(code).toMatch(/export function safeWrite/);
    // The exact bad shape, in any spacing variant.
    expect(code).not.toMatch(/return\s+raw\.write\s*\(/);
    // Liveness is judged on the socket's own state.
    expect(code).toMatch(/destroyed/);
    expect(code).toMatch(/writableEnded/);
  });

  it('safeWrite is documented as returning writability, not write() success', () => {
    // 注释与实现必须说同一件事。
    const doc = fs.readFileSync(STREAM_TS, 'utf-8');
    expect(doc).toMatch(/still writable/);
  });

  it('both stream transports await drain in their forward loop', () => {
    for (const file of TRANSPORTS) {
      const code = stripComments(fs.readFileSync(file, 'utf-8'));
      expect(code, `${path.basename(file)} must import awaitDrain`).toMatch(/awaitDrain/);
      expect(code, `${path.basename(file)} must await it`).toMatch(/await\s+awaitDrain\s*\(/);
    }
  });

  it('both stream transports attribute aborts to a source', () => {
    // 'client_close' 与 'write_failed' 归因不同,别退回单一布尔。
    for (const file of TRANSPORTS) {
      const code = stripComments(fs.readFileSync(file, 'utf-8'));
      expect(code, `${path.basename(file)} must record client_close`).toMatch(/'client_close'/);
      expect(code, `${path.basename(file)} must record write_failed`).toMatch(/'write_failed'/);
    }
  });

  it('detects the regression in a synthetic sample', () => {
    // Scanner self-check: the assertions above must fail on known-bad code.
    const bad = stripComments(
      ['export function safeWrite(raw, chunk) {', '  return raw.write(chunk);', '}'].join('\n'),
    );
    expect(bad).toMatch(/return\s+raw\.write\s*\(/);
    expect(bad).not.toMatch(/await\s+awaitDrain\s*\(/);
  });
});
