/**
 * Static guard: the converter fabricates no assistant turns.
 *
 * Kiro has no system field and its history must alternate user / assistant.
 * Two workarounds invent assistant replies: a synthetic opening turn
 * (`user: <system>` / `assistant: "I will follow these instructions."`, as
 * kiro-cli does) and an `assistant: "OK"` after a trailing run of user messages.
 * The model treats both as real history (asked to quote its earlier replies, it
 * quotes them verbatim), the "OK" pairing makes the history shape drift between
 * turns, and a 24-session / 352-call A/B showed they buy nothing. So system text
 * folds into the first user message and the trailing user run *is* the current
 * turn (`foldSystemIntoFirstUserMessage` / `buildHistory` in `claude/converter.ts`).
 *
 * Textual and cheap: a `createAssistantMessage(<string literal>)` in the
 * converter is a turn the client never sent; real turns go through
 * `convertAssistantMessage` / `mergeAssistantMessages` with a computed string.
 * A literal routed through a constant or a hand-built `{ kind: 'assistant', … }`
 * is invisible here; the behavioral pins are `converter.test.ts` "never
 * fabricates an assistant turn: history maps 1:1 onto the client turns" and the
 * 5923-request replay in `test/manual/replay-content-preservation.ts`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SRC_ROOT, stripComments } from '../helpers/static-scan.js';

const converterPath = path.join(SRC_ROOT, 'claude/converter.ts');
/** The two legitimate call sites: convertAssistantMessage and mergeAssistantMessages. */
const LEGITIMATE_CALL_SITES = 2;

function literalCalls(code: string): string[] {
  return code.match(/createAssistantMessage\(\s*['"`]/g) ?? [];
}

describe('claude/converter.ts fabricates no assistant turns', () => {
  // Strip comments so explanations that quote the forbidden shapes cannot trip the guard.
  const code = stripComments(fs.readFileSync(converterPath, 'utf8'));

  it('still sees the legitimate createAssistantMessage call sites (scanner is not vacuous)', () => {
    const calls = code.match(/createAssistantMessage\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(LEGITIMATE_CALL_SITES);
  });

  it('never calls createAssistantMessage with a string literal', () => {
    expect(literalCalls(code)).toEqual([]);
  });

  it('has no synthetic acknowledgement text left behind', () => {
    expect(code).not.toMatch(/I will follow these instructions/);
  });

  it('detects a regression in a synthetic sample', () => {
    // Scanner self-check: the regex must fire on the exact forbidden shapes.
    expect(
      literalCalls(
        "history.push({ kind: 'assistant', assistantResponseMessage: createAssistantMessage('OK') });",
      ),
    ).toHaveLength(1);
    expect(
      literalCalls('createAssistantMessage(`I will follow these instructions.`)'),
    ).toHaveLength(1);
    expect(literalCalls('createAssistantMessage(finalContent)')).toHaveLength(0);
  });
});
