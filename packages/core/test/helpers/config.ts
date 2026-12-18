/** 完整的 `Config`:未给的项取 env schema 的默认值,用例只写它关心的那几项。 */

import type { Config } from '../../src/model/config.js';
import { envSchema, envToConfig } from '../../src/model/schemas/config-schema.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...envToConfig(envSchema.parse({ KIRO2CLAUDE_API_KEY: 'test' })), ...overrides };
}
