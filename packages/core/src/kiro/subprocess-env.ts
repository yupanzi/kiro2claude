/**
 * kiro-cli 子进程的环境变量,`bootstrap-login.ts` 与 `auto-capture.ts` 共用。
 *
 * kiro-cli 把 `KIRO2CLAUDE_API_KEY` 当作「已用 API key 认证」:`whoami` 返回 Authenticated、`login`
 * 拒绝执行("Already logged in");网关这边它是下游客户端的鉴权 key,必须剥掉。
 * `KIRO2CLAUDE_LOGIN_*` 是网关专属配置,也不传给子进程。
 */
export function cleanKiroCliEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'KIRO2CLAUDE_API_KEY') continue;
    if (k.startsWith('KIRO2CLAUDE_LOGIN_')) continue;
    out[k] = v;
  }
  return out;
}
