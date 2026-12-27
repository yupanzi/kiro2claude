import type { UsageFinishHook } from '@kiro2claude/plugin-api';
import { getLogger } from '../shared/logger.js';
import type { UsageFinishEventImpl } from './usage-finish-event.js';

interface RegisteredHook {
  pluginName: string;
  handler: UsageFinishHook;
}

/**
 * Runs plugin handlers sequentially at wire finalization, in registration order
 * (= dependsOn topological order), so later writes to the same namespace win
 * deterministically.
 */
export class HookBus {
  readonly #usageFinish: RegisteredHook[] = [];

  /** Plugin-facing: register a usage-finish handler. */
  registerUsageFinish(pluginName: string, handler: UsageFinishHook): void {
    this.#usageFinish.push({ pluginName, handler });
  }

  /** Host-facing: run all registered usage-finish handlers in order. */
  async runUsageFinish(event: UsageFinishEventImpl): Promise<void> {
    for (const { pluginName, handler } of this.#usageFinish) {
      event._setActivePlugin(pluginName);
      try {
        const result = handler(event);
        if (result instanceof Promise) await result;
      } catch (err) {
        // One plugin's failure must not break finalization: the upstream call may
        // already be billed (a throw would 500 non-stream / truncate SSE). Log and continue.
        getLogger().warn({
          msg: 'usage-finish hook failed — skipping this plugin',
          plugin: pluginName,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  size(): number {
    return this.#usageFinish.length;
  }
}

export class HookExecutionError extends Error {
  constructor(
    public readonly pluginName: string,
    public readonly cause: unknown,
  ) {
    super(`hook execution failed in plugin "${pluginName}"`);
    this.name = 'HookExecutionError';
  }
}
