/**
 * Distinguishes "key missing" (not logged in yet → bootstrap login) from "key holds invalid JSON"
 * (corrupted store → exit 1); `readAuthKvJson` would otherwise collapse both into `undefined`.
 */

/** Structural corruption: retrying won't help; log fatal and exit. */
export class SqliteCredentialCorruptedError extends Error {
  readonly key: string;
  readonly parseError: unknown;

  constructor(key: string, parseError: unknown) {
    super(
      `SQLite credential corrupted: key "${key}" exists but its value is not valid JSON (${parseError instanceof Error ? parseError.message : String(parseError)})`,
    );
    this.name = 'SqliteCredentialCorruptedError';
    this.key = key;
    this.parseError = parseError;
  }
}
