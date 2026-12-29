/**
 * In-memory credit meter.
 *
 * Tracks cumulative Kiro credit usage across requests. The counter is
 * initialized by `index.ts` at register time (default-on; skipped when
 * `KIRO2CLAUDE_METERING_DISABLE=true` or the upstream quota snapshot is
 * unavailable). Until then the module is inert and all public functions
 * return `undefined`. An account without its own quota (credit-pool seat
 * without a per-user limit) still accumulates; it just has no `limit`.
 *
 * This plugin only *measures* credits — it does not price them. USD cost
 * derivation is a separate pricing plugin's job (it reads the same
 * `kiro.creditsUsed` host meta independently); keeping the two decoupled means
 * pricing changes never touch this counter.
 *
 * ## Single-instance only
 *
 * The counter lives in process memory: a restart re-syncs from the upstream
 * `getUsageLimits()` snapshot, and replicas don't share state. Do **not** run
 * multiple pods if you rely on accurate cumulative tracking.
 *
 * ## Concurrency safety
 *
 * `recordUsage()` is synchronous (no `await`), so the read-add-write on
 * `_accumulated` is atomic under concurrent requests.
 */

import { Decimal } from 'decimal.js';

// ============================================================================
// Types
// ============================================================================

/** Per-request meter readout; rides inside the `usage.kiro_metering` object. */
export interface MeteringResult {
  /** Cumulative usage after this request (credits). */
  accumulated: number;
  /**
   * The account's own usage limit (credits). Absent when it has none — a
   * credit-pool seat without a per-user limit draws on the shared pool.
   */
  limit?: number;
}

// ============================================================================
// MeteringCounter class
// ============================================================================

/**
 * Stateful credit counter with Decimal.js precision.
 *
 * Exported for direct instantiation in unit tests. Production code
 * should use the module-level singleton via `initMeteringCounter` /
 * `recordMeteringUsage`.
 */
export class MeteringCounter {
  private _accumulated: Decimal;
  private readonly _limit: number | undefined;

  constructor(usageLimit: number | undefined, initialUsage: number) {
    this._limit = usageLimit;
    this._accumulated = new Decimal(initialUsage);
  }

  /**
   * Record a usage event and return the running meter readout. Decimal
   * arithmetic keeps sums of fractional credits exact.
   */
  recordUsage(usage: number): MeteringResult {
    this._accumulated = this._accumulated.plus(new Decimal(usage));
    const accumulated = this._accumulated.toNumber();
    // Omit rather than send `limit: undefined`: the key's absence is the "no own quota" signal.
    return this._limit === undefined ? { accumulated } : { accumulated, limit: this._limit };
  }

  /** Current accumulated usage (for logging / diagnostics). */
  get accumulated(): number {
    return this._accumulated.toNumber();
  }

  /** The account's own usage limit, if any (for logging / diagnostics). */
  get limit(): number | undefined {
    return this._limit;
  }
}

// ============================================================================
// Module-level singleton
// ============================================================================

let counter: MeteringCounter | undefined;

/**
 * Initialize the global metering counter. Called once at startup from
 * `index.ts` (default-on, unless `KIRO2CLAUDE_METERING_DISABLE=true`).
 */
export function initMeteringCounter(usageLimit: number | undefined, initialUsage: number): void {
  counter = new MeteringCounter(usageLimit, initialUsage);
}

/**
 * Record a metering event and return the running meter readout.
 *
 * Returns `undefined` when the counter is not initialized (feature
 * disabled), so callers can use a simple truthy check to decide
 * whether to attach `kiro_metering`.
 */
export function recordMeteringUsage(usage: number): MeteringResult | undefined {
  return counter?.recordUsage(usage);
}

/**
 * Reset the singleton. **Test-only**.
 */
export function resetMeteringCounter(): void {
  counter = undefined;
}
