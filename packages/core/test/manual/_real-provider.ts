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
import type { KiroRequest } from '../../src/kiro/model/requests/kiro.js';
import { createUpstreamDecoder } from '../../src/kiro/parser/upstream-decoder.js';
import { KiroProvider } from '../../src/kiro/provider.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import { loadConfigFromEnv } from '../../src/model/config.js';
import { logger } from '../../src/shared/logger.js';

/**
 * A hand-written GAR wire body (`{conversationState:{history:[{userInputMessage}|…]}}`) as the
 * `KiroRequest` the provider takes: history entries get their `kind` back, a missing history is
 * empty. The provider serializes it like any gateway request (KAS key order, empty collections
 * omitted), so `kind` never reaches the wire.
 */
export function wireBodyRequest(body: object): KiroRequest {
  const wire = body as { conversationState: { history?: object[] } };
  const history = (wire.conversationState.history ?? []).map((m) => ({
    kind: 'userInputMessage' in m ? 'user' : 'assistant',
    ...m,
  }));
  return { ...wire, conversationState: { ...wire.conversationState, history } } as KiroRequest;
}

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
