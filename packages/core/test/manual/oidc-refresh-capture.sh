#!/usr/bin/env bash
#
# 录 kiro-cli Rust 外壳刷新 token(AWS SSO OIDC `CreateToken`)的请求形态,对照 `kiro/client-profile.ts` 的
# `OIDC_REFRESH_REQUEST`(不计费,不碰真实上游)。
#
# `scripts/capture-kiro-cli.sh` 录不到它:OIDC 不认 endpoint settings,也不认 `AWS_ENDPOINT_URL*`。所以这里在
# `--network none` 的容器里把 OIDC 域名指到本地,用一次性 CA 起 HTTPS mock,把凭据**副本**的 token 改成过期,
# 再跑 `kiro-cli whoami`。断网是安全阀:就算重定向没生效,刷新也到不了真实 OIDC,本机的 refresh token 不会
# 被轮换。副本与 CA 在退出时删除。
#
# 前置:docker、openssl、已登录的本机 kiro-cli(凭据在 ~/.local/share/kiro-cli)。
#
#   packages/core/test/manual/oidc-refresh-capture.sh   # 打印抓到的 rawHeaders 与 body 键序

set -euo pipefail

DATA_DIR="${KIRO_CLI_DATA_DIR:-$HOME/.local/share/kiro-cli}"
BIN="$(readlink -f "$(command -v "${KIRO2CLAUDE_CLI_BIN:-kiro-cli}")")"
IMAGE="${NODE_IMAGE:-node:24-bookworm}"
[[ -f "$DATA_DIR/data.sqlite3" ]] || { echo "没有 $DATA_DIR/data.sqlite3,先 kiro-cli login" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/oidc-capture.XXXXXX")"
cleanup() {
  # 容器里以 root 写过文件,宿主机删不掉的交给容器删
  docker run --rm -v "$WORK:/work" "$IMAGE" rm -rf /work/home /work/tls >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

mkdir -p "$WORK/home/.local/share/kiro-cli" "$WORK/tls"
cp "$DATA_DIR/data.sqlite3" "$WORK/home/.local/share/kiro-cli/"
# 自带 runtime 一并拷:没有它 kiro-cli 首次启动要先解包
[[ -d "$DATA_DIR/runtime" ]] && cp -r "$DATA_DIR/runtime" "$WORK/home/.local/share/kiro-cli/"

(
  cd "$WORK/tls"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=oidc-capture-ca 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout srv.key -out srv.csr -subj /CN=oidc 2>/dev/null
  printf 'subjectAltName=DNS:oidc.us-east-1.amazonaws.com\n' > ext.cnf
  openssl x509 -req -in srv.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out srv.crt -days 1 -extfile ext.cnf 2>/dev/null
)

cat > "$WORK/run.cjs" <<'NODE_EOF'
// 1) 副本里的 token 改成过期;2) 起 HTTPS mock 录 /token;3) 跑 whoami 触发刷新
const fs = require('fs');
const https = require('https');
const { execFile } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync('/work/home/.local/share/kiro-cli/data.sqlite3');
const row = db.prepare("SELECT value FROM auth_kv WHERE key = 'kirocli:odic:token'").get();
const token = JSON.parse(row.value);
token.expires_at = '2000-01-01T00:00:00Z';
db.prepare("UPDATE auth_kv SET value = ? WHERE key = 'kirocli:odic:token'").run(JSON.stringify(token));
db.close();

let captured;
const server = https.createServer(
  { key: fs.readFileSync('/work/tls/srv.key'), cert: fs.readFileSync('/work/tls/srv.crt') },
  (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let bodyKeys;
      try {
        bodyKeys = Object.keys(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        bodyKeys = '<not json>';
      }
      const h = req.rawHeaders;
      captured ??= {
        method: req.method,
        url: req.url,
        headers: h.flatMap((v, i) => (i % 2 === 0 ? [[v, /^authorization$/i.test(v) ? '<redacted>' : h[i + 1]]] : [])),
        bodyKeys,
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accessToken: 'mock', expiresIn: 3600, tokenType: 'Bearer', refreshToken: 'mock' }));
    });
  },
);
// 异步跑:同步的 execFileSync 会卡住这个进程里的 mock,kiro-cli 等不到响应
server.listen(443, '127.0.0.1', () => {
  execFile('kiro-cli', ['whoami'], { timeout: 60_000 }, () => {
  server.close();
  if (!captured) {
    console.error('没有录到刷新请求(kiro-cli 可能改了刷新路径或证书校验)');
    process.exit(1);
  }
  console.log(`${captured.method} ${captured.url}`);
  for (const [k, v] of captured.headers) {
    console.log(`  ${k}: ${/^(content-length|amz-sdk-invocation-id)$/i.test(k) ? '<varies>' : v}`);
  }
  console.log(`  body keys: ${JSON.stringify(captured.bodyKeys)}`);
  });
});
NODE_EOF

docker run --rm -u 0 --network none \
  --add-host oidc.us-east-1.amazonaws.com:127.0.0.1 \
  -v "$BIN:/usr/local/bin/kiro-cli:ro" \
  -v "$WORK:/work" \
  -e HOME=/work/home -e XDG_DATA_HOME=/work/home/.local/share \
  "$IMAGE" bash -c '
    cp /work/tls/ca.crt /usr/local/share/ca-certificates/oidc-capture.crt && update-ca-certificates >/dev/null 2>&1
    node --no-warnings /work/run.cjs'
