/**
 * Regression tests for `formatPageAgeUTC`, the UTC date formatter of the
 * WebSearch tool result renderer.
 *
 * `publishedDate` (ms timestamp) goes on the wire as
 * `"<Full Month> <day-no-leading-zero>, <year>"`, e.g. `"January 6, 2024"`, so it
 * must be identical on every host. `toLocaleDateString` defaults to the host
 * timezone: a midnight-UTC date shows as the previous day on a US-region host.
 * `formatPageAgeUTC` pins `timeZone: 'UTC'`; these tests pin the output shape and,
 * above all, its invariance to `process.env.TZ` (a developer near UTC wouldn't
 * notice the bug).
 */

import { describe, expect, it } from 'vitest';
import { formatPageAgeUTC } from '../../src/claude/websearch.js';

/**
 * Swap out `process.env.TZ` and return a restorer. Needs an ICU that respects
 * `TZ` (full-icu, Node's default); with small-icu add a `full-icu` dependency.
 */
function withTZ<T>(tz: string, body: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return body();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

describe('formatPageAgeUTC', () => {
  // Use a timestamp chosen so that the UTC rendering and the US-West
  // local rendering land on *different* days. Date.UTC(2024, 0, 6) is
  // 2024-01-06 00:00:00 UTC, which is 2024-01-05 16:00 in America/Los_Angeles.
  // A local-time formatter would print "January 5, 2024" on a US-West
  // host; the UTC-pinned formatter must always print "January 6, 2024".
  const CROSS_DAY_UTC_MS = Date.UTC(2024, 0, 6);

  it('test_format_page_age_matches_expected_shape', () => {
    // Expected format: full month name, day without leading zero, year
    //   → "January 6, 2024"
    expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe('January 6, 2024');
  });

  it('test_format_page_age_strips_leading_zero_from_day', () => {
    // Day 1 and day 31 both render without padding.
    expect(formatPageAgeUTC(Date.UTC(2024, 2, 1))).toBe('March 1, 2024');
    expect(formatPageAgeUTC(Date.UTC(2024, 11, 31))).toBe('December 31, 2024');
  });

  it('test_format_page_age_uses_full_month_name', () => {
    // Sanity check: all twelve months render with the full English name.
    const months = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];
    for (let m = 0; m < 12; m++) {
      const out = formatPageAgeUTC(Date.UTC(2024, m, 15));
      expect(out).toBe(`${months[m]} 15, 2024`);
    }
  });

  it('test_format_page_age_returns_null_for_invalid_input', () => {
    // Non-finite timestamps cannot be formatted — the helper returns `null`,
    // which `page_age` downstream serializes as JSON null on the wire.
    expect(formatPageAgeUTC(Number.NaN)).toBeNull();
    expect(formatPageAgeUTC(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatPageAgeUTC(Number.NEGATIVE_INFINITY)).toBeNull();
  });

  // ==========================================================================
  // The regression-critical assertions: output must NOT depend on host TZ.
  // ==========================================================================
  //
  // A local-time formatter prints "January 5, 2024" on America/Los_Angeles
  // (UTC-8) but happens to match on Asia/Hong_Kong (UTC+8). `withTZ` works
  // because ICU re-reads `TZ` lazily on the next call.

  describe('regression: output must be timezone-invariant', () => {
    const EXPECTED = 'January 6, 2024';

    it('test_format_page_age_is_invariant_under_us_west_tz', () => {
      withTZ('America/Los_Angeles', () => {
        expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe(EXPECTED);
      });
    });

    it('test_format_page_age_is_invariant_under_us_east_tz', () => {
      withTZ('America/New_York', () => {
        expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe(EXPECTED);
      });
    });

    it('test_format_page_age_is_invariant_under_asia_hk_tz', () => {
      withTZ('Asia/Hong_Kong', () => {
        expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe(EXPECTED);
      });
    });

    it('test_format_page_age_is_invariant_under_pacific_auckland_tz', () => {
      // Auckland is UTC+12/+13; the date boundary is crossed the same
      // direction as Hong Kong but by a much larger amount. Covers the
      // far-east edge case.
      withTZ('Pacific/Auckland', () => {
        expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe(EXPECTED);
      });
    });

    it('test_format_page_age_is_invariant_under_utc_tz', () => {
      withTZ('UTC', () => {
        expect(formatPageAgeUTC(CROSS_DAY_UTC_MS)).toBe(EXPECTED);
      });
    });

    // Timestamps × timezones: any mismatch means the host timezone leaks into the output.
    it('test_format_page_age_output_is_constant_across_tz_matrix', () => {
      const timestamps = [
        Date.UTC(2024, 0, 1), // Jan 1, 2024 00:00 UTC
        Date.UTC(2024, 5, 15, 23, 59, 59, 999), // Jun 15, 2024 23:59:59 UTC
        Date.UTC(2024, 11, 31, 12, 0, 0), // Dec 31, 2024 noon UTC
      ];
      const tzs = [
        'UTC',
        'America/Los_Angeles',
        'America/New_York',
        'Europe/London',
        'Europe/Berlin',
        'Asia/Hong_Kong',
        'Asia/Tokyo',
        'Pacific/Auckland',
      ];

      for (const ts of timestamps) {
        const outputs = tzs.map((tz) => withTZ(tz, () => formatPageAgeUTC(ts) ?? ''));
        // All outputs for the same timestamp must be identical, regardless
        // of which TZ was active when the call was made.
        const unique = new Set(outputs);
        expect(
          unique.size,
          `formatPageAgeUTC(${ts}) produced different outputs across timezones: ${JSON.stringify(outputs)}`,
        ).toBe(1);
      }
    });
  });
});
