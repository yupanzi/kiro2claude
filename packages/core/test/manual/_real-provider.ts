/**
 * Real upstream provider for 💰 manual probes: `.env` at the repo root (optional),
 * kiro-cli SQLite credentials, one `SingleTokenManager` + `KiroProvider`. The two
 * non-obvious bits — tolerating a missing `.env` and silencing the loaders'
 * credential-source diagnostics without muting anything else — live here once.
 */

import { fileURLToPath } from 'node:url';
import type { AxiosResponse } from 'axios';
import { loadCredentialsFromEnv } from '../../src/kiro/credentials-loader.js';
import { type Event, eventFromFrame } from '../../src/kiro/model/events/base.js';
import { createUpstreamDecoder } from '../../src/kiro/parser/upstream-decoder.js';
import { KiroProvider } from '../../src/kiro/provider.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import { loadConfigFromEnv } from '../../src/model/config.js';
import { logger } from '../../src/shared/logger.js';

export interface RealUpstream {
  provider: KiroProvider;
  tokenManager: SingleTokenManager;
}

export function createRealUpstream(): RealUpstream {
  try {
    process.loadEnvFile(fileURLToPath(new URL('../../../../.env', import.meta.url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const level = logger.level;
  try {
    logger.level = 'silent';
    const config = loadConfigFromEnv();
    const loaded = loadCredentialsFromEnv();
    const tokenManager = new SingleTokenManager(config, loaded.credentials, loaded.source);
    return { provider: new KiroProvider(tokenManager), tokenManager };
  } finally {
    logger.level = level;
  }
}

/**
 * Read a streaming response to the end and decode it, whichever conversation API the account
 * is routed to. A damaged body throws; events the gateway cannot interpret are skipped.
 */
export async function readUpstreamEvents(response: AxiosResponse): Promise<Event[]> {
  const decoder = createUpstreamDecoder(response);
  const events: Event[] = [];
  for await (const chunk of response.data as AsyncIterable<Buffer>) {
    decoder.feed(chunk);
    for (const item of decoder.drainAll()) {
      if ('error' in item) throw item.error;
      try {
        events.push(eventFromFrame(item.frame));
      } catch {
        // not an event we model
      }
    }
  }
  decoder.assertComplete();
  return events;
}
