/**
 * Static guard: `capacity_reason` is logged in exactly one place and covers
 * every capacity shape the executor sees (429 body and 5xx body; the mid-stream
 * `ThrottlingException` frame never reaches the executor — see
 * `MODEL_CAPACITY_REASONS`).
 *
 * 踩坑「跨模型对照」 counts capacity events with one query over this structured
 * field instead of substring-matching `error` prose. Two ways to break it:
 *
 *   1. **Double-count.** `claude/error-mapper` also holds `err.kind.reason`;
 *      logging it there gives a 5xx event two lines and a 429 event one.
 *   2. **Undercount.** The same condition arrives as 429
 *      (`INSUFFICIENT_MODEL_CAPACITY`) and as 5xx (`MODEL_TEMPORARILY_UNAVAILABLE`).
 *      Only 5xx is re-classified `overloaded`, yet 429 is the more common shape.
 *
 * So the executor — the only layer that sees a 429 capacity body — owns the
 * field and logs it on both branches. Textual on purpose: a runtime logger spy
 * would pin current call sites, not the "one owner" property.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { SRC_ROOT, stripComments, walkTsFiles } from '../helpers/static-scan.js';

/** The single file allowed to log `capacity_reason`, relative to `src/`. */
const OWNER = 'kiro/retry-executor.ts';

/** The 429 branch and the 408/5xx branch; a new site needs the header's double-count check. */
const OWNER_SITES = 2;

/** Count `capacity_reason:` used as an object key (not mentioned in prose). */
function countFieldSites(source: string): number {
  return (stripComments(source).match(/\bcapacity_reason\s*:/g) ?? []).length;
}

describe('static guard: capacity_reason has one owner', () => {
  const files = walkTsFiles(SRC_ROOT);

  it('only the retry executor logs the field', () => {
    expect(files.length).toBeGreaterThan(0);

    const owners = files
      .filter((f) => countFieldSites(fs.readFileSync(f, 'utf-8')) > 0)
      .map((f) => path.relative(SRC_ROOT, f));

    expect(
      owners,
      `capacity_reason must be logged only in ${OWNER}. A second site double-counts ` +
        "that shape against the others — see this file's header before adding one.",
    ).toEqual([OWNER]);
  });

  it('covers both the 429 and the 408/5xx branch', () => {
    const source = fs.readFileSync(path.join(SRC_ROOT, OWNER), 'utf-8');
    expect(
      countFieldSites(source),
      'Upstream reports capacity shortage as both 429 and 5xx; dropping either ' +
        'site undercounts the event (429 is the more common shape).',
    ).toBe(OWNER_SITES);
  });

  it('detects a regression in a synthetic sample', () => {
    // Scanner self-check: a vacuous regex would pass on code that must fail.
    const prose = '// capacity_reason: is only mentioned here, not logged\n';
    expect(countFieldSites(prose)).toBe(0);
    expect(countFieldSites("log.error({ msg: 'x', capacity_reason: r });")).toBe(1);
  });
});
