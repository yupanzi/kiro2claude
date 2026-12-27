/**
 * Static guard: forbid local-timezone Date APIs in `src/`.
 *
 * The proxy is region-agnostic: every timestamp on the wire must render the
 * same wherever the server runs. Many `Date` accessors and formatters silently
 * use the host timezone; a `toLocaleDateString` without `timeZone: 'UTC'` in
 * `claude/websearch.ts` rendered search results a day off on US-region servers,
 * invisible on a developer machine near UTC.
 *
 * Forbidden: local getters / setters, `toLocaleDateString` /
 * `toLocaleTimeString`, `toDateString` / `toTimeString` (`BANNED_APIS` lists
 * each with its replacement).
 * Allowed: `Date.now()`, `new Date(...)`, `getTime()`, `toISOString()`,
 * `Date.UTC()`, `getUTC*()` / `setUTC*()`.
 *
 * Escape hatch: human-readable formatting with an explicit `timeZone: 'UTC'`
 * goes in `ALLOWED_FILES`. Never add one for local time.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '../../src');

/**
 * Files allowed one specific banned API: they render human-readable UTC and
 * pass `timeZone: 'UTC'` unconditionally. Adding one requires a call-site
 * comment and a unit test that asserts the same output under several TZ values.
 */
const ALLOWED_FILES: Array<{ file: string; allow: Set<string> }> = [
  {
    // formatPageAgeUTC: explicit `timeZone: 'UTC'`; its unit test pins TZ=America/Los_Angeles.
    file: 'claude/websearch.ts',
    allow: new Set(['toLocaleDateString']),
  },
];

/**
 * Local-timezone Date APIs. A leading dot and trailing `\(` limit matches to
 * call sites, not unrelated identifiers.
 */
const BANNED_APIS: Array<{ name: string; pattern: RegExp; suggestion: string }> = [
  // Local-time getters
  { name: 'getDate', pattern: /\.getDate\s*\(/g, suggestion: 'use .getUTCDate()' },
  { name: 'getMonth', pattern: /\.getMonth\s*\(/g, suggestion: 'use .getUTCMonth()' },
  { name: 'getFullYear', pattern: /\.getFullYear\s*\(/g, suggestion: 'use .getUTCFullYear()' },
  { name: 'getDay', pattern: /\.getDay\s*\(/g, suggestion: 'use .getUTCDay()' },
  { name: 'getHours', pattern: /\.getHours\s*\(/g, suggestion: 'use .getUTCHours()' },
  { name: 'getMinutes', pattern: /\.getMinutes\s*\(/g, suggestion: 'use .getUTCMinutes()' },
  { name: 'getSeconds', pattern: /\.getSeconds\s*\(/g, suggestion: 'use .getUTCSeconds()' },
  {
    name: 'getMilliseconds',
    pattern: /\.getMilliseconds\s*\(/g,
    suggestion: 'use .getUTCMilliseconds()',
  },

  // Local-time setters
  { name: 'setDate', pattern: /\.setDate\s*\(/g, suggestion: 'use .setUTCDate()' },
  { name: 'setMonth', pattern: /\.setMonth\s*\(/g, suggestion: 'use .setUTCMonth()' },
  { name: 'setFullYear', pattern: /\.setFullYear\s*\(/g, suggestion: 'use .setUTCFullYear()' },
  { name: 'setHours', pattern: /\.setHours\s*\(/g, suggestion: 'use .setUTCHours()' },
  { name: 'setMinutes', pattern: /\.setMinutes\s*\(/g, suggestion: 'use .setUTCMinutes()' },
  { name: 'setSeconds', pattern: /\.setSeconds\s*\(/g, suggestion: 'use .setUTCSeconds()' },
  {
    name: 'setMilliseconds',
    pattern: /\.setMilliseconds\s*\(/g,
    suggestion: 'use .setUTCMilliseconds()',
  },

  // Local-time formatters
  {
    name: 'toLocaleDateString',
    pattern: /\.toLocaleDateString\s*\(/g,
    suggestion: "use .toISOString(), or pass { timeZone: 'UTC' } and add the file to ALLOWED_FILES",
  },
  {
    name: 'toLocaleTimeString',
    pattern: /\.toLocaleTimeString\s*\(/g,
    suggestion: "use .toISOString(), or pass { timeZone: 'UTC' }",
  },
  // toLocaleString is skipped: Number / Array define it too (false positives).

  {
    name: 'toDateString',
    pattern: /\.toDateString\s*\(/g,
    suggestion: 'use .toISOString() — toDateString renders in local timezone',
  },
  {
    name: 'toTimeString',
    pattern: /\.toTimeString\s*\(/g,
    suggestion: 'use .toISOString() — toTimeString renders in local timezone',
  },
];

/** Recursively list all .ts files under a directory. */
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

/**
 * Strip comments so the scan only sees code. String literals stay: a banned
 * name there may still be a dynamic method name.
 */
function stripComments(source: string): string {
  let out = source.replace(/\/\*[\s\S]*?\*\//g, '');
  // A `"//"` string literal hides a banned call later on the same line (accepted).
  out = out.replace(/\/\/[^\n]*/g, '');
  return out;
}

type Violation = {
  file: string;
  api: string;
  count: number;
  suggestion: string;
};

function scanFile(absolutePath: string): Violation[] {
  const source = fs.readFileSync(absolutePath, 'utf-8');
  const code = stripComments(source);
  const relative = path.relative(SRC_ROOT, absolutePath).replaceAll(path.sep, '/');
  const allowedForFile = ALLOWED_FILES.find((e) => e.file === relative)?.allow ?? new Set<string>();

  const violations: Violation[] = [];
  for (const api of BANNED_APIS) {
    if (allowedForFile.has(api.name)) continue;
    const matches = code.match(api.pattern);
    if (matches && matches.length > 0) {
      violations.push({
        file: relative,
        api: api.name,
        count: matches.length,
        suggestion: api.suggestion,
      });
    }
  }
  return violations;
}

describe('static guard: no local-timezone Date APIs', () => {
  it('test_no_local_date_apis_in_src', () => {
    const files = walkTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0); // sanity: we did scan something

    const allViolations: Violation[] = [];
    for (const f of files) {
      allViolations.push(...scanFile(f));
    }

    if (allViolations.length > 0) {
      const lines = allViolations.map(
        (v) => `  ${v.file}: .${v.api}() x${v.count} — ${v.suggestion}`,
      );
      const msg = [
        'Local-timezone Date APIs are forbidden in src/.',
        '',
        'Offending files:',
        ...lines,
        '',
        'Why: this codebase is a region-agnostic API proxy. All timestamps',
        'on the wire must render identically regardless of where the server',
        'runs. JavaScript Date defaults to the host timezone for many',
        'accessors and formatters, which silently corrupts the wire format',
        'in a cross-region deployment.',
        '',
        'Fix: use the UTC counterpart (.getUTC*() / .setUTC*()) or',
        '.toISOString(). If you genuinely need human-readable UTC',
        'formatting with an explicit `timeZone: "UTC"` option, add the file',
        'to ALLOWED_FILES in this test after reviewing that the call site',
        'cannot fall back to local time.',
        '',
        'See test/static/no-local-date-apis.test.ts for details.',
      ].join('\n');
      throw new Error(msg);
    }

    expect(allViolations).toEqual([]);
  });

  it('test_allowed_files_still_exist', () => {
    // A renamed or deleted allowed file leaves a stale allowlist entry.
    for (const entry of ALLOWED_FILES) {
      const abs = path.join(SRC_ROOT, entry.file);
      expect(
        fs.existsSync(abs),
        `ALLOWED_FILES entry "${entry.file}" no longer exists. Update or remove it.`,
      ).toBe(true);
    }
  });
});
