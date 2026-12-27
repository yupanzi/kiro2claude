/**
 * Static guard: one log line per HTTP request, and it must carry method + url.
 *
 * `Fastify({ loggerInstance })` enables Fastify's request logging (`incoming
 * request` + `request completed`); the app's own `onResponse` hook also logs
 * `request completed`, with `reqId` and `duration_ms`. Both on means three lines
 * per request, two saying the same thing: a standing tax under 30s health
 * checks, and it skews any analysis pairing `incoming` with `completed`.
 *
 * So built-in request logging stays off, and the custom hook carries
 * `method` / `url`, which would otherwise be lost with `incoming request`.
 *
 * Textual because `src/index.ts` builds the app inside `main()` against real
 * credentials / SQLite and exports nothing to assert against at runtime.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_TS = path.resolve(__dirname, '../../src/index.ts');

/** Strip `//` line comments and `/* *\/` block comments so prose can't satisfy a check. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('static guard: single request log line', () => {
  const code = stripComments(fs.readFileSync(INDEX_TS, 'utf-8'));

  it('Fastify built-in request logging is disabled', () => {
    // Only meaningful while Fastify gets our pino instance; revisit if that changes.
    expect(code).toMatch(/loggerInstance\s*:/);
    expect(code).toMatch(/disableRequestLogging\s*:\s*true/);
  });

  it('the custom onResponse log carries method and url', () => {
    const hookStart = code.indexOf("addHook('onResponse'");
    expect(hookStart).toBeGreaterThan(-1);
    // 800 chars covers the hook body without reaching an unrelated `method:`.
    const hookBody = code.slice(hookStart, hookStart + 800);
    expect(hookBody).toMatch(/msg:\s*'request completed'/);
    expect(hookBody).toMatch(/method\s*:\s*request\.method/);
    expect(hookBody).toMatch(/url\s*:\s*request\.url/);
  });

  it('detects a regression in a synthetic sample', () => {
    // Scanner self-check: a vacuous regex would pass on code that must fail.
    const bad = stripComments(
      [
        'const app = Fastify({',
        '  loggerInstance: logger,',
        '});',
        "app.addHook('onResponse', (_request, reply, done) => {",
        "  getLogger().info({ msg: 'request completed', statusCode: reply.statusCode });",
        '  done();',
        '});',
      ].join('\n'),
    );
    expect(bad).not.toMatch(/disableRequestLogging\s*:\s*true/);
    const hookBody = bad.slice(bad.indexOf("addHook('onResponse'"));
    expect(hookBody).not.toMatch(/method\s*:\s*request\.method/);
  });
});
