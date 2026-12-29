/**
 * `/kiro/cli/whoami`:跑 `kiro-cli whoami --format json`,原样返回它打印的那行 JSON(登录方式、start URL、
 * region、邮箱)。本地命令,不发上游请求。
 *
 * kiro-cli 在那行 JSON 后面还会打 profile 的纯文本(`Profile:` + 名字 + ARN),不是 JSON,不要;profile 走
 * `/kiro/cli/profile`(上游 GetProfile 原文)。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { cleanKiroCliEnv } from './subprocess-env.js';

const execFileAsync = promisify(execFile);

const WHOAMI_TIMEOUT_MS = 15_000;
const NOT_LOGGED_IN = /not logged in/i;

/** kiro-cli 没有登录态(`whoami` 报 Not logged in)。 */
export class KiroCliNotLoggedInError extends Error {
  constructor() {
    super('kiro-cli whoami: not logged in');
    this.name = 'KiroCliNotLoggedInError';
  }
}

/** 从 `whoami --format json` 的输出里取那行 JSON;没有或解析不了返回 undefined。 */
export function whoamiJsonLine(stdout: string): string | undefined {
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      JSON.parse(line);
      return line;
    } catch {
      // 不是完整的 JSON 行,继续找
    }
  }
  return undefined;
}

export async function kiroCliWhoamiJson(bin = 'kiro-cli'): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(bin, ['whoami', '--format', 'json'], {
      env: cleanKiroCliEnv(),
      timeout: WHOAMI_TIMEOUT_MS,
      maxBuffer: 1 << 20,
    }));
  } catch (e) {
    const failed = e as { stdout?: string; stderr?: string };
    if (NOT_LOGGED_IN.test(`${failed.stdout ?? ''}${failed.stderr ?? ''}`)) {
      throw new KiroCliNotLoggedInError();
    }
    throw e;
  }
  const line = whoamiJsonLine(stdout);
  if (line) return line;
  if (NOT_LOGGED_IN.test(stdout)) throw new KiroCliNotLoggedInError();
  throw new Error('kiro-cli whoami printed no JSON');
}
