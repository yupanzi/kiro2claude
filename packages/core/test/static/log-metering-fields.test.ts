/**
 * Static guard: the terminal-log metering pair (`kiro_metering` + `metering_lost`)
 * is constructed in exactly one place — `buildMeteringLogFields` in
 * `claude/stream.ts` — and every terminal log point spreads it.
 *
 * `metering_lost` answers "上游已扣费但网关没记账"; `kiro_metering` carries the raw
 * Metering frame that makes the sample auditable. Each is useless without the
 * other, and both must read the same `eventCounts` snapshot.
 *
 * Hand-written copies drift silently: the two non-streaming mid-stream-error
 * branches once kept `metering_lost` without `kiro_metering`, so 漏账 statistics
 * covered a subset and no test went red. The check is textual because a runtime
 * assertion would pin today's call sites, not the "one constructor" property.
 *
 * Matches 日志红线「一个指标只有一个 owner」, mirrors `log-capacity-reason.test.ts`;
 * the plugin-side twin (`kiro.meteringMissing`) is pinned by
 * `usage-meta-contract.test.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { SRC_ROOT, stripComments, walkTsFiles } from '../helpers/static-scan.js';

/** The single file allowed to construct the pair, relative to `src/`. */
const OWNER = 'claude/stream.ts';

/** One site per field, inside `buildMeteringLogFields`; a second one is the header's drift. */
const OWNER_SITES_PER_FIELD = 1;

/** Count a field name used as an object key (not merely mentioned in prose). */
function countFieldSites(source: string, field: string): number {
  return (stripComments(source).match(new RegExp(`\\b${field}\\s*:`, 'g')) ?? []).length;
}

describe('static guard: metering log fields have one constructor', () => {
  const files = walkTsFiles(SRC_ROOT);

  for (const field of ['kiro_metering', 'metering_lost'] as const) {
    it(`only ${OWNER} writes \`${field}\` as a log field`, () => {
      expect(files.length).toBeGreaterThan(0);

      const owners = files
        .filter((f) => countFieldSites(fs.readFileSync(f, 'utf-8'), field) > 0)
        .map((f) => path.relative(SRC_ROOT, f));

      expect(
        owners,
        `${field} must only be constructed in ${OWNER} (buildMeteringLogFields). ` +
          'Terminal log points spread it: `...buildMeteringLogFields(metering, eventCounts)`. ' +
          "Hand-writing it at a new site is how the two error branches were missed — see this file's header.",
      ).toEqual([OWNER]);
    });
  }

  it('the constructor emits both fields exactly once, from one snapshot', () => {
    const source = fs.readFileSync(path.join(SRC_ROOT, OWNER), 'utf-8');
    expect(countFieldSites(source, 'kiro_metering')).toBe(OWNER_SITES_PER_FIELD);
    expect(countFieldSites(source, 'metering_lost')).toBe(OWNER_SITES_PER_FIELD);
  });

  it('every terminal log point spreads the constructor', () => {
    // Forbidding hand-writing alone would also pass if the fields vanished.
    const spreadSites = files.flatMap((f) => {
      const hits = (
        stripComments(fs.readFileSync(f, 'utf-8')).match(/\.\.\.buildMeteringLogFields\(/g) ?? []
      ).length;
      return hits > 0 ? [`${path.relative(SRC_ROOT, f)}:${hits}`] : [];
    });

    expect(spreadSites.sort()).toEqual([
      'claude/non-stream-handler.ts:2',
      'claude/stream-handler.ts:1',
      'openai/non-stream-transport.ts:2',
      'openai/stream-transport.ts:1',
    ]);
  });

  it('detects a regression in a synthetic sample', () => {
    // Scanner self-check: a vacuous regex would pass on code that must fail.
    const prose = '// metering_lost: only mentioned here, not logged\n';
    expect(countFieldSites(prose, 'metering_lost')).toBe(0);
    expect(countFieldSites("log.info({ msg: 'x', metering_lost: v });", 'metering_lost')).toBe(1);
  });
});
