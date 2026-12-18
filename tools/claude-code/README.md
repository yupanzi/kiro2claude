# Claude Code 兼容性测试 harness

开发 / 测试用的 Docker harness(shell + Dockerfile,不是 runtime 插件,不随镜像发布):在容器里跑真实的 Claude Code CLI,经网关打上游。与 [`tools/codex/`](../codex/) 对称。两条用法:

- **交互式** — `./run.sh` 起一个真实的 CC REPL,人工点验
- **自动化** — `./test.sh` 跑 headless 用例,见 [自动化测试](#自动化测试)

```
tools/claude-code/
├── VERSION                  # Claude Code 版本单一来源(Dockerfile / run.sh / test.sh 共用),默认 latest
├── Dockerfile               # Node 24 + Claude Code
├── run.sh                   # 交互式启动
├── test.sh                  # 自动化测试入口
├── entrypoint.sh            # 容器入口(按环境变量生成 settings.json)
└── claude-settings.json     # .claude/settings.json 模板
```

## 前置条件

- Docker Desktop(macOS / Windows)或 Docker Engine(Linux)
- 网关已启动(默认 `localhost:8080`)
- token 即网关的 `KIRO2CLAUDE_API_KEY`

## 交互式

```bash
./tools/claude-code/run.sh                                  # 交互输入 token 等参数
./tools/claude-code/run.sh -t sk-local-test -w ~/projects/myapp
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `-t, --token` | API token | 必填,或交互输入 |
| `-u, --url` | 网关地址 | `http://host.docker.internal:8080/claude` |
| `-v, --version` | Claude Code 版本 | `VERSION` 文件值(`latest`) |
| `-n, --network` | `bridge` / `host` | `bridge` |
| `-w, --workspace` | 挂载到容器内 `/workspace` 并在此启动 | 无 |
| `--build` | 强制重建镜像(latest 模式自动 `--pull --no-cache`) | - |
| `--shell` | 以 bash 进容器调试 | - |

**网络模式**:`bridge`(macOS / Windows 推荐)经 `host.docker.internal` 访问宿主机,Linux 上脚本自动加 `--add-host`;`host`(Linux 推荐)共享宿主机网络栈,使用默认 URL 时脚本把 `host.docker.internal` 换成 `127.0.0.1`。macOS Docker Desktop 不支持 `--network host`。

**持久化**:容器的 `/home/claude`(含 `.claude/` 会话历史与项目记忆)挂在 named volume `kiro2claude-cc-home`,清理用 `docker volume rm kiro2claude-cc-home`。

## Claude Code 版本

`VERSION` 默认是字面量 `latest`,build 时 `npm install -g @anthropic-ai/claude-code@latest`。实际拉到的版本写在容器内 `/etc/cc-version`,这是唯一可信的版本来源(`docker run --rm --entrypoint cat IMAGE /etc/cc-version`)。

docker 会缓存 `RUN npm install -g ...@latest` 这层,所以 latest 模式下 `run.sh` / `test.sh` 自动给 `docker build` 加 `--pull --no-cache`;固定版本号改变 build-arg,天然触发重建。镜像 tag 跟随版本:交互式 `kiro2claude-cc:<version>`,测试 `kiro2claude-cc-test:<version>`,互不干扰。

锁定版本(`X.Y.Z` 换成实际 semver,可用 `npm view @anthropic-ai/claude-code versions --json` 查):

```bash
echo "X.Y.Z" > tools/claude-code/VERSION                    # 改 VERSION 文件
./tools/claude-code/run.sh -t TOKEN -v X.Y.Z --build        # 或命令行临时覆盖
./tools/claude-code/test.sh -v X.Y.Z --build
docker rmi kiro2claude-cc-test:X.Y.Z                        # 跑完清掉该版本镜像
```

## 调试

```bash
./tools/claude-code/run.sh -t TOKEN --shell
cat ~/.claude/settings.json
claude --version
cat /etc/cc-version
```

## 已知的客户端侧行为

- **判定不能只看 `subtype:"success"`**:headless(`-p --output-format json`)下,持续故障的终态同样带 `subtype:"success"`,但 `is_error:true` 且退出码为 1。判定必须联合退出码、`is_error`、工作区里的实际产物、网关状态码与流内终态,`test.sh` 与 `test/manual/` 的探针都这么做。
- **Unicode 转义改写**:Claude Code 会把工具参数里字面的 `\u0000` / `\u000a` JSON 转义还原成真实 NUL / LF(直连 Anthropic 也复现),网关侧无解,见根 README「已知限制」。
- **headless 的 init 工具清单本来就没有 Glob / Grep / TodoWrite**,别当网关问题。
- **验收长会话**:阶段超时放到 60 分钟,上游慢时短窗口超时不是转换层问题;headless 验 AskUserQuestion 走 `--permission-prompt-tool stdio` 的 `can_use_tool` 控制消息。

## 自动化测试

`test.sh` 用真实的 Claude Code CLI 经网关跑一组 headless 用例,覆盖 `packages/core/test/e2e/live.test.ts` 没覆盖到的真客户端 wire 兼容性。

前置:网关已在本地 `:8080` 启动(`test.sh` 先 probe `/health`,失败立即报错;传 `-u` 时探测同一 origin 的 `/health`);宿主机有 `docker` / `jq` / `curl`;仓库根 `.env` 里有 `KIRO2CLAUDE_API_KEY`(或 `-t` 显式传)。

```bash
./tools/claude-code/test.sh                                         # 全套
./tools/claude-code/test.sh --case 01-ping                          # 单 case
./tools/claude-code/test.sh -m claude-haiku-5-5 --case 04-models    # 矩阵里只跑一个模型
```

退出码:全 pass → 0;任一 fail → 1;Ctrl-C → 130。

| Case | 测什么 | 关键断言 |
|---|---|---|
| `00-version` | 镜像版本号自洽 | `/etc/cc-version` 是合法 semver;`claude --version` 含同一版本号;`-v` 锁了版本时,实际拉到的等于请求的 |
| `01-ping` | 非流式 JSON 输出 | `.result` 含 PONG + `.session_id` 非空 + `.total_cost_usd` 数值 + `.usage.input_tokens > 0` |
| `02-stream` | `stream-json` 流式 | 至少 1 行 `type=stream_event` + 至少 1 行 `text_delta` + 末行 `type=result` |
| `03-tool-use` | 工具调用(挂载 workspace + `--allowedTools Read`) | CC 经 Read 读到 `/workspace/secret.txt` 并返回内容 |
| `04-models` | 多模型矩阵(经 Messages 端点) | `sonnet-5.5` / `haiku-5.5` / `gpt-5.6-sol` / `amazon-ergo` 各 ping 一次(默认模型 `opus-5.5` 由 01-03 覆盖),`.usage.input_tokens` 不掉 |

**网络**:不传 `-u` 时,Linux 用 `--network host` + `http://127.0.0.1:8080/claude`,macOS 用 bridge + `--add-host=host.docker.internal:host-gateway` + `http://host.docker.internal:8080/claude`;macOS 上传 `127.0.0.1` / `localhost` 类的 URL 会被拒绝。

**清理**:容器命名 `kiro2claude-cc-test-*`,每个 case `--rm`;`trap INT TERM EXIT` 兜底删残留的同前缀容器(即便上次崩了)、`03-tool-use` 的临时 workspace(`kiro2claude-cc-ws-*`)与 stderr 临时文件。
