/**
 * Static guard: business fields in logger calls are snake_case.
 *
 * Log pipelines index logger fields as columns; mixing `inputTokens` and
 * `input_tokens` makes operators query both spellings for one metric. Only
 * framework-owned keys (pino / Fastify) stay camelCase, listed in `ALLOWED_KEYS`.
 *
 * The scanner walks lines, tracks the `{...}` of a logger call and flags
 * camelCase keys; nested objects are scanned too, since they land in the
 * logged JSON. A third-party key that must stay camelCase goes in
 * `ALLOWED_KEYS` with a rationale.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '../../src');

/** Framework-owned keys, not business data. */
const ALLOWED_KEYS = new Set<string>([
  'msg', // pino message
  'err', // pino error serializer trigger
  'level', // pino level
  'time', // pino timestamp
  'reqId', // pino child logger convention
  'statusCode', // Fastify reply.statusCode
]);

/** Logger call start: `logger.info({`, `getLogger().warn({`, etc. String keys aren't handled. */
const LOGGER_CALL_START =
  /(?:\bgetLogger\s*\(\s*\)|\blogger|\blog)\.(?:info|warn|error|debug|fatal|trace)\s*\(\s*\{/;

/** Single-line call `logger.info({ msg: 'x', err })`; multi-line tracking only spans line breaks. */
const LOGGER_CALL_INLINE =
  /(?:\bgetLogger\s*\(\s*\)|\blogger|\blog)\.(?:info|warn|error|debug|fatal|trace)\s*\(\s*\{([^}]*)\}/g;

/** Count un-escaped `{` and `}` in a line, ignoring string literals. */
function countBraces(line: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  let inString: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inString) {
      if (ch === '\\') {
        i++; // skip next char
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break; // line comment
    if (ch === '{') open++;
    else if (ch === '}') close++;
  }
  return { open, close };
}

type Violation = {
  file: string;
  line: number;
  key: string;
};

/** Does this key need to be rewritten? */
function isCamelCaseKey(key: string): boolean {
  if (ALLOWED_KEYS.has(key)) return false;
  return /[A-Z]/.test(key);
}

/** Extract candidate keys from a single-line fragment like `{ foo: 1, bar: 2 }`. */
function extractKeysFromFragment(fragment: string): string[] {
  const keys: string[] = [];
  // `word:` or shorthand `word,` at a segment start.
  const re = /(?:^|[{,])\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:,}]/g;
  let m = re.exec(fragment);
  while (m !== null) {
    keys.push(m[1]);
    m = re.exec(fragment);
  }
  return keys;
}

function scanFile(absolutePath: string): Violation[] {
  const source = fs.readFileSync(absolutePath, 'utf-8');
  const lines = source.split('\n');
  const relative = path.relative(SRC_ROOT, absolutePath).replaceAll(path.sep, '/');
  const violations: Violation[] = [];

  let inLogger = false;
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Step 1: single-line calls; they don't affect `depth`.
    if (!inLogger) {
      LOGGER_CALL_INLINE.lastIndex = 0;
      let m: RegExpExecArray | null = LOGGER_CALL_INLINE.exec(line);
      while (m !== null) {
        const fragment = `{${m[1]}}`;
        for (const key of extractKeysFromFragment(fragment)) {
          if (isCamelCaseKey(key)) {
            violations.push({ file: relative, line: i + 1, key });
          }
        }
        m = LOGGER_CALL_INLINE.exec(line);
      }
    }

    // Step 2: multi-line tracking.
    if (!inLogger) {
      const startMatch = LOGGER_CALL_START.test(line);
      if (!startMatch) continue;
      // Braces closed on this line: the inline scan already covered it.
      const { open, close } = countBraces(line);
      if (close >= open) continue;
      inLogger = true;
      depth = open - close;
      continue;
    }

    // Continuation line: any `word:` counts, nested keys included.
    const keyMatch = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/);
    if (keyMatch) {
      const key = keyMatch[1];
      if (isCamelCaseKey(key)) {
        violations.push({ file: relative, line: i + 1, key });
      }
    }
    // Shorthand property `word,`.
    const shorthandMatch = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*,\s*$/);
    if (shorthandMatch) {
      const key = shorthandMatch[1];
      if (isCamelCaseKey(key)) {
        violations.push({ file: relative, line: i + 1, key });
      }
    }

    const { open, close } = countBraces(line);
    depth += open - close;
    if (depth <= 0) {
      inLogger = false;
      depth = 0;
    }
  }

  return violations;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(p));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(p);
    }
  }
  return out;
}

describe('static guard: logger field casing', () => {
  it('test_no_camelcase_keys_in_logger_calls', () => {
    const files = walkTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const allViolations: Violation[] = [];
    for (const f of files) {
      allViolations.push(...scanFile(f));
    }

    if (allViolations.length > 0) {
      const lines = allViolations.map(
        (v) => `  ${v.file}:${v.line}  key="${v.key}"  → use snake_case`,
      );
      const msg = [
        'camelCase keys are forbidden inside logger calls in src/.',
        '',
        'Offending sites:',
        ...lines,
        '',
        'Why: production log pipelines index logger fields as first-class',
        'columns; mixing camelCase and snake_case forces operators to query',
        'both spellings for the same metric. The project convention is',
        'snake_case for every business-custom field.',
        '',
        'Exceptions: framework-internal keys (pino / Fastify) listed in',
        'ALLOWED_KEYS inside this test file (msg, err, level, time, reqId,',
        'statusCode).',
        '',
        'See test/static/log-field-casing.test.ts for details.',
      ].join('\n');
      throw new Error(msg);
    }

    expect(allViolations).toEqual([]);
  });

  it('detects camelcase violation in a synthetic sample', () => {
    // A broken scanner would let the main guard pass silently.
    const sampleCode = [
      "import { getLogger } from '../shared/logger.js';",
      '',
      "getLogger().info({ msg: 'test', someKey: 42 });",
      '',
      'getLogger().warn({',
      "  msg: 'multiline',",
      '  anotherKey: true,',
      '});',
    ].join('\n');

    const tmpDir = fs.mkdtempSync(path.join(path.resolve(__dirname, '..'), '.tmp-log-casing-'));
    const tmpFile = path.join(tmpDir, 'sample.ts');
    try {
      fs.writeFileSync(tmpFile, sampleCode);
      // Outside SRC_ROOT: `file` is an odd relative path; only `key` is asserted.
      const violations = scanFile(tmpFile);
      const keys = violations.map((v) => v.key).sort();
      expect(keys).toEqual(['anotherKey', 'someKey']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
