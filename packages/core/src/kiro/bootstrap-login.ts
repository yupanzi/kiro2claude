/**
 * 首次启动 bootstrap:kiro-cli 未登录时 spawn `kiro-cli login --use-device-flow`(Builder ID 或
 * IAM Identity Center)。device flow URL 实时转发到 logger(`docker logs -f` 可见),认证完成后
 * kiro-cli 把 SQLite DB 写到挂载卷;后续重启直接跳过。
 *
 * 登录后还要**激活 profile**:device flow 只写 `auth_kv` 的 token / device-registration,不写
 * `state.api.codewhisperer.profile`(只有 `kiro-cli profile` 在 TUI 回车确认后才持久化)。没有它
 * `/kiro/usage`(GetUsageLimits 要求 profileArn)会 `400 Invalid profileArn.`。所以 login 成功或
 * already-authenticated 后跑一次 `activateProfile`;失败只 log warn,不影响 bootstrap 的 success。
 *
 * 两个坑:
 *
 * 1. `KIRO2CLAUDE_API_KEY` 必须从 env 剥掉,否则 kiro-cli 拒绝 login(见 `subprocess-env.ts`)。
 * 2. **必须分配 PTY**:即使传了 `--identity-provider` / `--region`,kiro-cli 仍会弹 prompt(参数只是
 *    预填默认值);非 TTY 下 prompt 返回空串,region 校验爆 `invalid host label`。用 util-linux 的
 *    `script -qec '<cmd>' /dev/null` 分配 pty,stdin 灌两个换行确认 Start URL / Region。
 *    `activateProfile` 同样需要 PTY,灌一个 `\n` 接受高亮的默认 profile。
 */

import { spawn } from 'node:child_process';

import { logger } from '../shared/logger.js';
import { expandTilde } from '../shared/paths.js';
import { cleanKiroCliEnv } from './subprocess-env.js';

/** SIGTERM 后升级 SIGKILL 前的宽限:`script -qec` 需要几百毫秒关干净 pty 主端。 */
const SIGKILL_GRACE_MS = 2000;

/** `kiro-cli profile` 的整体超时。正常 5-10 秒;失败只 log warn、不阻塞启动,偏大无副作用。 */
const PROFILE_ACTIVATION_TIMEOUT_MS = 90_000;

export interface BootstrapLoginOptions {
  /** 只用于日志和诊断,不做文件级判断 */
  sqliteDbPath: string;
  bin: string;
  /** `https://xxx.awsapps.com/start` */
  startUrl: string;
  region: string;
  /** 一般是 `pro` */
  license: string;
  /** 整个 device flow 的超时;到点 SIGTERM → SIGKILL */
  timeoutMs: number;
}

export type BootstrapLoginStatus = 'already-authenticated' | 'success' | 'failed';

export interface BootstrapLoginResult {
  status: BootstrapLoginStatus;
  message: string;
}

export async function runBootstrapLogin(
  options: BootstrapLoginOptions,
): Promise<BootstrapLoginResult> {
  const dbPath = expandTilde(options.sqliteDbPath);

  // `kiro-cli whoami` 是权威判据;文件大小不可靠(空 schema 的 DB 也有 28KB)。
  if (await runWhoami(options.bin)) {
    // 已登录也激活一次 profile;重复跑幂等。
    await activateProfile(options.bin);
    return { status: 'already-authenticated', message: '已检测到 kiro-cli 登录状态' };
  }

  return new Promise((resolve) => {
    const timeoutSec = Math.floor(options.timeoutMs / 1000);
    logger.warn('════════════════════════════════════════════════════════');
    logger.warn(`首次启动：kiro-cli 未登录 (预期 DB 路径: ${dbPath})`);
    logger.warn(`启动 kiro-cli login --use-device-flow (超时 ${timeoutSec}s)`);
    logger.warn('请在下面的日志里找到 device flow URL，在浏览器打开完成认证');
    logger.warn('════════════════════════════════════════════════════════');

    // 拼成单一字符串给 script -c,所有字段 shell-quote。
    const innerCmd = [
      shellQuote(options.bin),
      'login',
      '--license',
      shellQuote(options.license),
      '--identity-provider',
      shellQuote(options.startUrl),
      '--region',
      shellQuote(options.region),
      '--use-device-flow',
    ].join(' ');

    // `-q` 静默横幅;`-e` 透传 kiro-cli 退出码(不加恒为 0);`-c` 在 pty 下执行;/dev/null 丢弃录播。
    const child = spawn('script', ['-qec', innerCmd, '/dev/null'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanKiroCliEnv(),
    });

    // 两个回车接受预填的 Start URL / Region;`--license` 已给,不弹 License prompt。
    try {
      child.stdin?.write('\n\n');
      child.stdin?.end();
    } catch {
      // 子进程已退出,忽略
    }

    const timer = setTimeout(() => {
      logger.error(`kiro-cli login 超时 (${timeoutSec}s)，发送 SIGTERM`);
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, SIGKILL_GRACE_MS).unref();
    }, options.timeoutMs);

    forwardStream(child.stdout, 'stdout');
    forwardStream(child.stderr, 'stderr');

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 'failed', message: `spawn 失败: ${err.message}` });
    });

    child.on('exit', async (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        resolve({
          status: 'failed',
          message: `登录超时被强制终止 (${timeoutSec}s)`,
        });
        return;
      }
      if (code !== 0) {
        resolve({ status: 'failed', message: `kiro-cli login 退出码 ${code}` });
        return;
      }
      // 退出码 0 不代表登录成功,再 whoami 确认
      if (!(await runWhoami(options.bin))) {
        resolve({
          status: 'failed',
          message: 'kiro-cli login 退出码 0，但随后 whoami 仍报未登录',
        });
        return;
      }
      await activateProfile(options.bin);
      resolve({ status: 'success', message: '首次登录完成，kiro-cli 已就绪' });
    });
  });
}

/** exit 0 → 已登录 */
function runWhoami(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, ['whoami'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanKiroCliEnv(),
    });
    child.stdout?.resume();
    child.stderr?.resume();
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/** 按行转发到 logger,剥掉 ANSI 转义 */
function forwardStream(stream: NodeJS.ReadableStream | null, tag: 'stdout' | 'stderr'): void {
  if (!stream) return;
  let buf = '';
  stream.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    // "Logging in..." 旋转动画没有换行,防 buf 无限增长
    if (buf.length > 16 * 1024) {
      buf = buf.slice(buf.length - 4 * 1024);
    }
    for (;;) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = stripAnsi(buf.slice(0, idx)).replace(/\r$/, '').trimEnd();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        logger.info(`[kiro-cli:${tag}] ${line}`);
      }
    }
  });
  stream.on('end', () => {
    const tail = stripAnsi(buf).trim();
    if (tail.length > 0) {
      logger.info(`[kiro-cli:${tag}] ${tail}`);
    }
  });
}

// Biome 不允许正则字面量里写控制字符,所以动态构造 ESC / BEL。
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g');
const ANSI_OSC_RE = new RegExp(`${ESC}\\][^${BEL}]*${BEL}`, 'g');

/** 只清 CSI(颜色 / 光标)和 OSC(窗口标题)序列 */
function stripAnsi(s: string): string {
  return s.replace(ANSI_CSI_RE, '').replace(ANSI_OSC_RE, '');
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * 跑 `kiro-cli profile` 把当前 IdC profile ARN 写入 SQLite `state.api.codewhisperer.profile`(原因见文件头)。
 * 失败不抛错、只 log warn:profile 缺失只影响 `/kiro/usage`,主路径不需要 profileArn。
 */
function activateProfile(bin: string): Promise<void> {
  return new Promise((resolve) => {
    const timeoutSec = Math.floor(PROFILE_ACTIVATION_TIMEOUT_MS / 1000);
    logger.info(`activate-profile: spawn ${bin} profile (timeout ${timeoutSec}s)`);

    const innerCmd = `${shellQuote(bin)} profile`;
    const child = spawn('script', ['-qec', innerCmd, '/dev/null'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanKiroCliEnv(),
    });

    // 只弹一个 selector,单 \n 即可。
    try {
      child.stdin?.write('\n');
      child.stdin?.end();
    } catch {
      // 子进程已退出，忽略
    }

    const timer = setTimeout(() => {
      logger.warn(`activate-profile: 超时 (${timeoutSec}s)，发送 SIGTERM`);
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, SIGKILL_GRACE_MS).unref();
    }, PROFILE_ACTIVATION_TIMEOUT_MS);

    forwardStream(child.stdout, 'stdout');
    forwardStream(child.stderr, 'stderr');

    child.on('error', (err) => {
      clearTimeout(timer);
      logger.warn(
        `activate-profile: spawn 失败: ${err.message}（仅影响 /kiro/usage，主 API 不受影响）`,
      );
      resolve();
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        logger.warn(`activate-profile: 被超时强制终止（仅影响 /kiro/usage，主 API 不受影响）`);
      } else if (code !== 0) {
        logger.warn(
          `activate-profile: kiro-cli profile 退出码 ${code}（仅影响 /kiro/usage，主 API 不受影响）`,
        );
      } else {
        logger.info('activate-profile: kiro-cli profile 已写入 SQLite state');
      }
      resolve();
    });
  });
}
