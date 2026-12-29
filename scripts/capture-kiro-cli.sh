#!/usr/bin/env bash
#
# capture-kiro-cli.sh —— 在本地捕获真实 kiro-cli 发出的 HTTP 请求头与 body，
# 生成 fixtures/kiro-cli-profile.json。生成后 kiro2claude 启动时会优先读取该文件
# 来模拟与 kiro-cli 完全一致的请求形态。
#
# 网关对齐的是 kiro-cli **V3**(`chat --v3`):对话、工具、subagent 都由 KAS(kiro-cli 内嵌的
# Node 子进程 `@kiro/agent`)发出;登录、额度查询等仍由 Rust 外壳发。fixture 按**上游操作**存,每个操作
# 一份完整的静态头(各操作的 UA 指标位、附加头都不同,不能互相推导):
#   - `requests.<操作>`:路径 + 静态头(含 target 与 UA 模板)+ 头的先后与大小写,网关原样使用
#   - `kas.body`       :对话请求体的语义字段
#   - `samples`        :脱敏后的完整请求,只供人 diff 新旧版本
#
# 工作原理(都指向本地明文 mock,不做 TLS MITM,也不会打到真实上游):
#   1. 启动 Node mock:应答 KAS 启动时的预检,对话请求录下后回 500 让它停下。
#   2. KAS:`KIRO_KAS_ENDPOINT` / `KIRO_KAS_CONTROL_PLANE_ENDPOINT` 指向 mock,在 `script` 给的伪终端
#      里跑交互式 `kiro-cli chat --v3 "ping"`。跑**两轮**:对话走哪条 API 由上游下发的功能开关决定,
#      第一轮 mock 不给开关(→ GenerateAssistantResponse),第二轮给开关(→ CreateResponse)。
#      录的是交互会话的身份:`--no-interactive` 的 origin / 归因头 / UA 客户端名都不同,上游据此注入
#      不同的系统前缀,而网关的流量是交互式 agent。
#   3. Rust 外壳:临时把 `api.codewhisperer.service` 等 settings 指向 mock,跑
#      `kiro-cli whoami` 录它的 GetUsageLimits,结束即删除这些 settings。
#   4. 把捕获结果规范化、脱敏成 profile JSON。
#
# settings 与会话记录写在运行者自己的 `~/.kiro`;不想碰本机的,在容器里跑(挂上凭据目录)。
#
# 前置条件:本机已安装并登录 kiro-cli(whoami 能通过),已安装 node(≥18)与 `script`(macOS 与
# util-linux 自带)。
#
# 用法：
#   ./scripts/capture-kiro-cli.sh                    # 捕获并写入默认路径
#   ./scripts/capture-kiro-cli.sh --out path.json    # 自定义输出路径
#   ./scripts/capture-kiro-cli.sh --port 18443       # mock 监听端口(默认 18443)
#   KIRO2CLAUDE_CLI_BIN=/path/to/kiro-cli ./scripts/capture-kiro-cli.sh   # 或 --bin <path>
#
# fixture 是 kiro-cli 版本的**唯一真相源**：这个脚本只更新 fixture，
# Dockerfile 通过 `pnpm docker:build` 自动从 fixture 派生版本号，
# FALLBACK_PROFILE 的 kiroCliVersion 永远是 'unknown'（不视作副本）。
# 升级只有两步:1) 跑这个脚本（更新 fixture） 2) git commit fixtures/

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

OUT_PATH="$PROJECT_ROOT/fixtures/kiro-cli-profile.json"
PORT=18443
KIRO2CLAUDE_CLI_BIN="${KIRO2CLAUDE_CLI_BIN:-kiro-cli}"

# Rust 外壳按服务拆分的 endpoint settings key(只用于第 3 步录 GetUsageLimits)。
# 未知 key 会被静默跳过，只有成功设置的记进 SET_KEYS 供 cleanup。
ENDPOINT_KEYS=(api.codewhisperer.service api.krs.service api.cps.service)

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_PATH="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --bin)
      KIRO2CLAUDE_CLI_BIN="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,39p' "$0"
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 1
      ;;
  esac
done

if ! command -v "$KIRO2CLAUDE_CLI_BIN" >/dev/null 2>&1; then
  if [[ "$KIRO2CLAUDE_CLI_BIN" == "kiro-cli" ]]; then
    echo "错误: 未找到 kiro-cli，请先安装（参见 https://kiro.dev/docs/cli/installation/）" >&2
  else
    echo "错误: 未找到 $KIRO2CLAUDE_CLI_BIN" >&2
  fi
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未找到 node（需要 Node.js ≥18）" >&2
  exit 1
fi

if ! command -v script >/dev/null 2>&1; then
  echo "错误: 未找到 script(交互会话需要它提供伪终端;macOS 自带,Linux 在 util-linux / bsdutils 里)" >&2
  exit 1
fi

if ! "$KIRO2CLAUDE_CLI_BIN" whoami >/dev/null 2>&1; then
  echo "错误: kiro-cli whoami 失败，请先登录 (kiro-cli login)" >&2
  exit 1
fi

# 本脚本只识别 MIN_KAS_ENDPOINT_VERSION 起的请求形态(对话请求的键、功能开关名);更老的版本录不出
# 完整 fixture,若还无视 KIRO_KAS_ENDPOINT 重定向,"ping" 会直连真实上游并消耗 credits。版本读不出也中止。
MIN_KAS_ENDPOINT_VERSION="3.11.1"
KIRO2CLAUDE_CLI_VERSION="$("$KIRO2CLAUDE_CLI_BIN" --version 2>/dev/null | awk '{print $NF}')"
if ! node -e '
  const [v, min] = process.argv.slice(1).map((s) => s.split(".").map((n) => Number.parseInt(n, 10)));
  if (v.length < 3 || v.some(Number.isNaN)) process.exit(1);
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) process.exit(v[i] > min[i] ? 0 : 1);
' "$KIRO2CLAUDE_CLI_VERSION" "$MIN_KAS_ENDPOINT_VERSION"; then
  echo "错误: kiro-cli 版本 \"${KIRO2CLAUDE_CLI_VERSION:-unknown}\" 低于 $MIN_KAS_ENDPOINT_VERSION 或无法识别," >&2
  echo "      请求形态不在本脚本的识别范围内。中止。" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT_PATH")"
# GNU / BSD mktemp 的 `-t` 语义不同，绝对路径模板两边都认。
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/kiro-cli-capture.XXXXXX")"
trap 'cleanup' EXIT INT TERM

CAPTURE_FILE="$WORKDIR/raw.json"
SERVER_PID=""
TUI_PID=""
# 实际成功设置的 endpoint key：cleanup 只删这些。是 delete 而非恢复原值，原本配过自定义 endpoint 的会丢。
# 顶部声明，trap 在任意早期失败时引用都安全（set -u 下空数组合法）。
declare -a SET_KEYS=()

# 收掉交互会话:结束 `script` 即关闭伪终端,TUI 收到挂断连带 KAS 子进程退出(raw 模式下 stdin EOF
# 不一定送得到,不靠它);keepalive 一并杀掉
stop_tui() {
  [[ -n "${TUI_PID:-}" ]] || return 0
  if [[ -f "$WORKDIR/keepalive.pid" ]]; then
    kill "$(cat "$WORKDIR/keepalive.pid")" 2>/dev/null || true
  fi
  kill "$TUI_PID" 2>/dev/null || true
  wait "$TUI_PID" 2>/dev/null || true
  TUI_PID=""
}

cleanup() {
  stop_tui
  if [[ -n "$SERVER_PID" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ "${#SET_KEYS[@]}" -gt 0 ]]; then
    echo "→ 清理 kiro-cli 设置 (删除本次注入的 endpoint 覆盖)"
    for k in "${SET_KEYS[@]}"; do
      "$KIRO2CLAUDE_CLI_BIN" settings --delete "$k" >/dev/null 2>&1 || true
    done
  fi
  rm -rf "$WORKDIR"
}

# ---------------------------------------------------------------------------
# 1) 启动本地捕获服务器
# ---------------------------------------------------------------------------
cat > "$WORKDIR/server.cjs" <<'NODE_EOF'
const http = require('http');
const fs = require('fs');
const { createHash } = require('crypto');
const { CAPTURE_FILE, CAPTURE_WORKDIR } = process.env;
const port = parseInt(process.env.CAPTURE_PORT || '18443', 10);
const records = [];
// 每种请求只留首条(同名 target 会由 KAS 与 Rust 外壳分别发,靠 UA 区分;retry 不重复膨胀)
const seen = new Set();

// 功能开关的 wire key 是加盐哈希,算法同 packages/core/src/kiro/feature-config.ts(两处同改)
const flagKey = (name) =>
  createHash('sha256').update(`kiro-feature-config-key-salt-3e9b1d7a${name}`).digest('hex');
const CREATE_RESPONSE_FLAGS = {
  [flagKey('create_response_api')]: 'create_response',
  [flagKey('create_response_api_auxiliary')]: 'create_response',
  [flagKey('vibe_to_default_v2_routing_enabled')]: true,
};

/** 当前是哪一轮:由外层脚本写在文件里,两轮共用一个 mock 进程。 */
const round = () => fs.readFileSync(`${CAPTURE_WORKDIR}/round`, 'utf-8').trim();

function parseJson(text) {
  try { return JSON.parse(text); } catch { return {}; }
}

/** 主会话的对话请求;会话标题等旁路请求的 UA / 头 / 会话 id 形态不同,不能拿来当样本。 */
function isMainConversation(op, body) {
  if (op === 'CreateResponse') return body.metadata?.['kiro:agent_mode'] !== 'session-title';
  return op === 'GenerateAssistantResponse' && body.agentMode !== 'session-title';
}

const MOCK_MODEL = {
  modelId: 'auto',
  modelName: 'Auto',
  description: 'mock',
  rateMultiplier: 1,
  rateUnit: 'Credit',
  tokenLimits: { maxInputTokens: 200000, maxOutputTokens: 64000 },
};

function reply(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.0' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf-8');
    const body = parseJson(bodyText);
    const urlPath = req.url.split('?')[0];
    const target = String(req.headers['x-amz-target'] || '');
    const op = urlPath === '/v1/responses' ? 'CreateResponse' : target.split('.').pop();
    const main = isMainConversation(op, body);
    const key = `${req.method} ${urlPath} ${target} ${req.headers['user-agent'] || ''} ${main}`;
    if (!seen.has(key)) {
      seen.add(key);
      records.push({ op, main, method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, bodyText });
      fs.writeFileSync(CAPTURE_FILE, JSON.stringify(records, null, 2));
    }
    if (main) fs.writeFileSync(`${CAPTURE_WORKDIR}/done-${op}`, '');
    // 预检请求给最小合法响应,让 KAS 一路走到 GenerateAssistantResponse
    if (op === 'ListAvailableModels') {
      return reply(res, { models: [MOCK_MODEL], defaultModel: { modelId: 'auto' } });
    }
    if (op === 'GetProfile') {
      return reply(res, {
        profile: { arn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/MOCK', profileName: 'MOCK' },
        arn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/MOCK',
        profileName: 'MOCK',
      });
    }
    if (op === 'GetFeatureConfiguration') {
      return reply(res, { configuration: round() === 'CreateResponse' ? CREATE_RESPONSE_FLAGS : {} });
    }
    // 不回用户偏好,对话请求会少一个 x-amzn-kiro-fallback 头
    if (op === 'GetUserPreference') return reply(res, {});
    if (op === 'InvokeMCP') {
      return reply(res, { id: body.id ?? 'tools_list', jsonrpc: '2.0', result: { tools: [] } });
    }
    // 其它请求(对话等)返回错误即可，我们只关心请求本身
    reply(res, { __type: 'InternalServerException', message: 'capture-only' }, 500);
  });
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write('LISTEN\n');
});
NODE_EOF

echo "→ 启动本地捕获服务器 (127.0.0.1:$PORT)"
CAPTURE_FILE="$CAPTURE_FILE" CAPTURE_WORKDIR="$WORKDIR" CAPTURE_PORT="$PORT" node "$WORKDIR/server.cjs" > "$WORKDIR/server.log" 2>&1 &
SERVER_PID=$!

# 等捕获服务器就绪
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if grep -q LISTEN "$WORKDIR/server.log" 2>/dev/null; then break; fi
  sleep 0.1
done
if ! grep -q LISTEN "$WORKDIR/server.log" 2>/dev/null; then
  echo "错误: 捕获服务器启动失败，日志:" >&2
  cat "$WORKDIR/server.log" >&2
  exit 1
fi

MOCK_URL="http://127.0.0.1:$PORT"

# ---------------------------------------------------------------------------
# 2) KAS:环境变量把 runtime + control plane 都指向 mock
# ---------------------------------------------------------------------------
# TUI 要一个 stdin 不关的伪终端(stdin EOF 即退出):`script` 给 pty,stdin 接一个由 keepalive 进程
# 撑着的管道(BSD `script` 不收 FIFO 作 stdin)。`--trust-workspace` 只对本次启动跳过「信任此工作区」、
# 不落盘。`--model auto` 与 mock 的 MOCK_MODEL 一致:不写则 KAS 用本机 `chat.defaultModel`,fixture
# 随机器设置漂移。录到主会话的对话请求即收尾。
TUI_CMD=("$KIRO2CLAUDE_CLI_BIN" chat --v3 --trust-workspace --model auto --trust-tools= ping)
if [[ "$(uname -s)" == "Darwin" ]]; then
  SCRIPT_ARGS=(-q /dev/null "${TUI_CMD[@]}")
else
  SCRIPT_ARGS=(-q -c "$(printf '%q ' "${TUI_CMD[@]}")" /dev/null)
fi
# 一轮抓一条对话 API,$1 = 期望录到的操作名
capture_round() {
  echo "→ 触发交互式 chat --v3 (伪终端里的 TUI,捕获 $1)"
  echo "$1" > "$WORKDIR/round"
  { sleep 180 & echo $! > "$WORKDIR/keepalive.pid"; wait; } 2>/dev/null \
    | (cd "$WORKDIR" && exec env KIRO_KAS_ENDPOINT="$MOCK_URL" KIRO_KAS_CONTROL_PLANE_ENDPOINT="$MOCK_URL" \
        TERM="${TERM:-xterm-256color}" script "${SCRIPT_ARGS[@]}" >/dev/null 2>&1) &
  TUI_PID=$!
  # 首次运行 kiro-cli 要先解包自带的 runtime,等得久一些
  for _ in $(seq 1 480); do
    [[ -e "$WORKDIR/done-$1" ]] && break
    kill -0 "$TUI_PID" 2>/dev/null || break
    sleep 0.25
  done
  stop_tui
}
capture_round GenerateAssistantResponse
capture_round CreateResponse

# ---------------------------------------------------------------------------
# 3) Rust 外壳:临时 settings 覆盖,录 GetUsageLimits
# ---------------------------------------------------------------------------
SETTING_VALUE="{\"endpoint\":\"$MOCK_URL\",\"region\":\"us-east-1\"}"
for k in "${ENDPOINT_KEYS[@]}"; do
  if "$KIRO2CLAUDE_CLI_BIN" settings "$k" "$SETTING_VALUE" >/dev/null 2>&1; then
    SET_KEYS+=("$k")
  fi
done
if [[ "${#SET_KEYS[@]}" -gt 0 ]]; then
  echo "→ 触发 whoami (捕获 Rust 外壳的 GetUsageLimits)"
  "$KIRO2CLAUDE_CLI_BIN" whoami >/dev/null 2>&1 || true
else
  echo "→ 跳过 Rust 外壳捕获(当前 kiro-cli 不接受 endpoint settings)"
fi

# 等捕获落盘
sleep 0.5

if [[ ! -s "$CAPTURE_FILE" ]]; then
  echo "错误: 没有捕获到任何请求，检查 kiro-cli 是否能正常启动 --v3" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 4) 规范化生成 profile JSON
# ---------------------------------------------------------------------------
echo "→ 规范化为 profile JSON: $OUT_PATH"


KIRO2CLAUDE_CAPTURE_CWD="$WORKDIR" KIRO2CLAUDE_CAPTURE_HOME="$HOME" \
  node - "$CAPTURE_FILE" "$OUT_PATH" "$KIRO2CLAUDE_CLI_VERSION" <<'NODE_EOF'
const fs = require('fs');
const [,, rawPath, outPath, kiroCliVersion] = process.argv;
const raw = JSON.parse(fs.readFileSync(rawPath, 'utf-8'));

const isShell = (r) => /^aws-sdk-rust\//.test(r.headers['user-agent'] || '');
const isKas = (r) => /\bKAS\//.test(r.headers['user-agent'] || '');

// 网关用到的操作 → 取哪条抓包。对话取主会话那条;GetUsageLimits 有两条:Rust 外壳 whoami 那条
// (`/kiro/usage` 用,带账号 email)和 KAS 那条(控制面、不带 email,kiro-cli 的 `/usage` 命令用,
// `/kiro/cli/usage` 照它发)。键名同 client-profile.ts 的 UpstreamOperation。
const OPERATIONS = {
  createResponse: (r) => r.op === 'CreateResponse' && r.main,
  generateAssistantResponse: (r) => r.op === 'GenerateAssistantResponse' && r.main,
  invokeMcp: (r) => r.op === 'InvokeMCP' && isKas(r),
  getFeatureConfiguration: (r) => r.op === 'GetFeatureConfiguration' && isKas(r),
  listAvailableModels: (r) => r.op === 'ListAvailableModels' && isKas(r),
  getUsageLimits: (r) => r.op === 'GetUsageLimits' && isShell(r),
  getUsageLimitsKas: (r) => r.op === 'GetUsageLimits' && isKas(r),
  getProfile: (r) => r.op === 'GetProfile' && isKas(r),
};
const picked = {};
for (const [op, pred] of Object.entries(OPERATIONS)) picked[op] = raw.find(pred);
const missing = Object.keys(picked).filter((op) => !picked[op]);
if (missing.length > 0) {
  // 缺一个就不写:网关会拿内置快照补上缺的操作,拼出版本不一致的画像
  console.error(`错误: 没有捕获到 ${missing.join(' / ')}。kiro-cli 的请求形态可能又变了,或会话没起来。`);
  console.error(`      录到的操作: ${raw.map((r) => r.op || r.url).join(', ')}`);
  console.error('      fixture 未写入。');
  process.exit(1);
}

// UA 里的平台 token 换成占位符,runtime 按实际平台还原;规则与 client-profile.ts 的 templateUa
// 逐条一致(两处同改),理由见那里。`md/nodejs#…` 是 kiro-cli 自带 Node 的版本,原样保留。
function templateUa(ua) {
  if (ua.startsWith('aws-sdk-rust/')) return ua.replace(/\bos\/(macos|linux|windows)\b/g, 'os/{os}');
  return ua
    .replace(/\bos\/(darwin|linux|win32)#[^\s]+/g, 'os/{jsOs}')
    .replace(/\bos\/(darwin|linux|win32)\b/g, 'os/{platform}');
}

const REDACTED_ARN = 'arn:aws:codewhisperer:us-east-1:000000000000:profile/REDACTED';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const ID_KEYS = new Set([
  'clientId', 'clientToken', 'conversationId', 'rootConversationId', 'agentContinuationId',
  'kiro:conversation_id', 'kiro:root_conversation_id', 'kiro:agent_continuation_id',
]);

/** KAS 注入的时间戳 / 路径每次不同,归一化后重抓不产生无意义 diff;过长的 prompt 截断。 */
function redactText(text) {
  let out = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, '<captured_at>');
  // TUI 报的是解析过符号链接的路径(macOS 的 /var → /private/var),两种都换;长的先换
  const cwd = process.env.KIRO2CLAUDE_CAPTURE_CWD;
  if (cwd) for (const p of [fs.realpathSync(cwd), cwd]) out = out.split(p).join('<cwd>');
  const home = process.env.KIRO2CLAUDE_CAPTURE_HOME;
  if (home) out = out.split(home).join('<home>');
  return out.length > 200 ? out.slice(0, 200) + '… <truncated>' : out;
}

function redact(key, value) {
  if (typeof value === 'string') {
    if (key === 'profileArn') return REDACTED_ARN;
    if (ID_KEYS.has(key)) return value.startsWith('sess_') ? `sess_${NIL_UUID}` : NIL_UUID;
    return redactText(value);
  }
  // KAS 自己的工具定义与网关无关(网关转发客户端的工具),只留名字
  if (key === 'tools' && Array.isArray(value)) {
    return value.map((t) => t?.toolSpecification?.name ?? t?.name ?? '<tool>');
  }
  if (Array.isArray(value)) return value.map((v) => redact('', v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(k, v)]));
  }
  return value;
}

function redactBody(bodyText) {
  try { return redact('', JSON.parse(bodyText)); } catch { return null; }
}

function redactUrl(p) {
  if (!p) return p;
  return p.replace(/profileArn=[^&]+/g, 'profileArn=arn%3Aaws%3Acodewhisperer%3Aus-east-1%3A000000000000%3Aprofile%2FREDACTED');
}

// 随请求变化、由网关按请求填写的头:凭据与传输层、重试头(owner 是 retry-executor.ts 的
// `applyRetryHeaders`)、会话模式与 profileArn(provider.ts)。值进了 fixture 只会制造 diff churn、诱人
// 「照 fixture 改代码」,还会把 profileArn 带进仓库。
const DYNAMIC_HEADERS = new Set([
  'authorization', 'host', 'content-length',
  'amz-sdk-invocation-id', 'amz-sdk-request', 'x-amzn-kiro-attempt',
  'x-amzn-kiro-mode-identifier', 'x-amzn-kiro-profile',
]);

/** 除动态头以外的全部头;UA 换模板,optout(有才写)一律 'true'——隐私硬约束,不随抓包机设置漂移。 */
function staticHeadersOf(record) {
  const out = {};
  for (const [k, v] of Object.entries(record.headers)) {
    if (DYNAMIC_HEADERS.has(k)) continue;
    if (k === 'x-amzn-codewhisperer-optout') out[k] = 'true';
    else if (k === 'user-agent' || k === 'x-amz-user-agent') out[k] = templateUa(v);
    else out[k] = v;
  }
  return out;
}

const garBody = redactBody(picked.generateAssistantResponse.bodyText) ?? {};
const cs = garBody.conversationState ?? {};

// 稳定化输出:递归按 key 排序,不写 capturedAt,相同输入产出相同 JSON。
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

// 只收网关用到的操作:其余(账号偏好、企业策略等)与网关无关,响应里带的账号信息也不该进仓库
const samples = Object.entries(picked).map(([operation, r]) => ({
  operation,
  method: r.method,
  url: redactUrl(r.url),
  body: redactBody(r.bodyText),
}));

const profile = {
  kiroCliVersion,
  note: [
    'Generated by scripts/capture-kiro-cli.sh from a real local kiro-cli instance (chat --v3).',
    'requests = static headers per upstream operation, used verbatim by the gateway; samples = redacted bodies for diffing only.',
    'Sensitive fields (Authorization / profileArn / cwd / clientId / conversation ids) have been redacted.',
    'All objects sorted by key alphabetically. Identical input produces identical JSON.',
  ],
  kas: {
    body: {
      origin: cs.currentMessage?.userInputMessage?.origin,
      agentMode: garBody.agentMode,
      agentTaskType: cs.agentTaskType,
      chatTriggerType: cs.chatTriggerType,
    },
  },
  requests: Object.fromEntries(
    Object.entries(picked).map(([op, r]) => [
      op,
      {
        urlPath: r.url.split('?')[0],
        headers: staticHeadersOf(r),
        // 全部头的先后与大小写(只有名字);头对象本身会按 key 排序,丢了这个信息
        headerOrder: r.rawHeaders.filter((_, i) => i % 2 === 0),
      },
    ]),
  ),
  samples,
};

fs.writeFileSync(outPath, JSON.stringify(sortKeys(profile), null, 2) + '\n');
console.log(`✓ 写入 ${outPath}`);
console.log(`  kiroCliVersion  : ${kiroCliVersion}`);
console.log(`  kas body        : ${JSON.stringify(profile.kas.body)}`);
for (const [op, r] of Object.entries(profile.requests)) {
  console.log(`  ${op}: ${r.headers['x-amz-target'] ?? r.urlPath}\n    UA ${r.headers['user-agent']}`);
}
NODE_EOF

echo "→ 完成。fixture 是 kiro-cli 版本号的唯一真相源。"
echo "  下一步："
echo "    git diff fixtures/kiro-cli-profile.json   # 检视改动"
echo "    pnpm docker:build -- -t kiro2claude  # 验证新版本能 build"
echo "    git add fixtures/ && git commit"
