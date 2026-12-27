/**
 * kiro-cli 版本校验:读期望版本 + 比对本机。
 *
 * 期望版本的真相源是 `fixtures/kiro-cli-profile.json` 的 `kiroCliVersion`(经 `getKiroClientProfile()`)。
 * fixture / Dockerfile ARG / FALLBACK_PROFILE 三处一致由 `test/static/kiro-cli-version-lock.test.ts` 守卫;
 * 启动期是否阻断由 `src/index.ts` 按 `KIRO2CLAUDE_REQUIRE_CLI_VERSION` 决定。
 *
 * - `spawnSync` 同步,与其它启动期加载一致。
 * - env 经 `cleanKiroCliEnv()`(见 `subprocess-env.ts`)。
 * - 不抛异常:所有失败收敛到 `{ status: 'missing' }`,调用方决定 warn / fail。
 */

import { spawnSync } from 'node:child_process';

import { getKiroClientProfile } from './client-profile.js';
import { cleanKiroCliEnv } from './subprocess-env.js';

export type CliVersionCheckResult =
  | { status: 'ok'; expected: string; actual: string }
  | { status: 'missing'; expected: string; bin: string }
  | { status: 'mismatch'; expected: string; actual: string }
  | { status: 'expected-unknown'; bin: string };

/** fixture / FALLBACK_PROFILE 里的期望版本 */
export function getExpectedKiroCliVersion(): string {
  return getKiroClientProfile().kiroCliVersion;
}

/**
 * 取 `kiro-cli --version` stdout 的最后一个 token:`kiro-cli <version>\n` → `<version>`。
 * 失败返回 `undefined`(调用方视为 missing)。
 */
export function parseKiroCliVersionOutput(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  const last = tokens[tokens.length - 1];
  return last && last.length > 0 ? last : undefined;
}

export interface VerifyInstalledKiroCliVersionOptions {
  /** 默认 `kiro-cli`(在 PATH 中查找) */
  bin?: string;
  /** 省略时从 client profile 取 */
  expected?: string;
  /** 默认 5s */
  timeoutMs?: number;
}

/**
 * spawn `<bin> --version` 与期望版本比对:
 * - `missing`          —— 不在 PATH / 超时 / 非零退出 / stdout 解析失败
 * - `mismatch`         —— 版本号与期望不符
 * - `expected-unknown` —— fixture 缺失(FALLBACK 返回 'unknown')
 */
export function verifyInstalledKiroCliVersion(
  opts?: VerifyInstalledKiroCliVersionOptions,
): CliVersionCheckResult {
  const bin = opts?.bin?.trim() || 'kiro-cli';
  const expected = opts?.expected?.trim() || getExpectedKiroCliVersion();
  const timeoutMs = opts?.timeoutMs ?? 5000;

  // fixture 没加载到是配置问题,不是版本不一致。
  if (expected === 'unknown' || expected === '') {
    return { status: 'expected-unknown', bin };
  }

  const result = spawnSync(bin, ['--version'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    env: cleanKiroCliEnv(),
  });

  if (result.error || result.status !== 0) {
    return { status: 'missing', expected, bin };
  }

  const stdout = result.stdout?.toString('utf-8') ?? '';
  const actual = parseKiroCliVersionOutput(stdout);
  if (!actual) {
    return { status: 'missing', expected, bin };
  }

  if (actual === expected) {
    return { status: 'ok', expected, actual };
  }
  return { status: 'mismatch', expected, actual };
}
