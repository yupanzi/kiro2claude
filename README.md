# kiro2claude

把 kiro-cli(Kiro 后端)包装成 **Anthropic Messages + OpenAI Chat Completions / Responses** 双协议网关:改个 base URL,Claude Code、Codex CLI 与各家 SDK 即可接入,账单走你的 kiro-cli。支持流式、工具调用、Vision、原生 reasoning、hosted WebSearch 与 `count_tokens`。

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
![Node](https://img.shields.io/badge/node->=24.22-brightgreen.svg)
[![ghcr](https://img.shields.io/badge/ghcr.io-yupanzi%2Fkiro2claude-2496ED.svg)](https://github.com/yupanzi/kiro2claude/pkgs/container/kiro2claude)

> **免责声明**:非官方项目,与 AWS、Amazon、Anthropic、OpenAI、Kiro 均无关联、未获授权;上述名称为各自所有者的商标,此处仅用于说明 API 协议兼容。仅供学习研究、非商业用途;接入第三方代理**可能违反上游服务条款并导致账号封停**。软件按 [MIT](./LICENSE)「原样(AS IS)」提供、不含任何担保,**风险与法律责任自负**。

> v1 已归档在 `v1` 分支,不再维护。

## 支持的模型

| 模型 ID | 上下文 | reasoning |
|---|---|---|
| `claude-opus-5-5` | 1M | 原生,常开 |
| `claude-sonnet-5-5` | 1M | 原生,常开 |
| `claude-sonnet-5` | 1M | 原生 |
| `claude-haiku-5-5` | 1M | 原生 |
| `gpt-5.6-sol` · `gpt-5.6-terra` · `gpt-5.6-luna` | 986K | 原生,不透明 |
| `amazon-ergo` | 1M | 原生,常开 |

- 两个协议端点共用同一份目录,真相源 [`models-catalog.ts`](./packages/core/src/claude/models-catalog.ts);每个 Claude 模型另有 `-thinking` 变体
- `/models` 只列账号此刻可用的模型(上游模型列表与本表的交集,5 分钟刷新;还没拉到时列全表);上游新增的模型要等网关登记后才会出现
- 「常开」= 上游不接受关闭 thinking:客户端发 `disabled` 时改用 `low` effort,响应照常带 thinking
- 模型名按家族 + 版本号识别(GPT 只认 5.6 + 变体),容忍大小写、日期快照、`[1m]` 等写法差异;表外的版本与不带版本号的写法(如 `claude-opus`、`gpt-5.5-sol`)一律返回 400,不降级成别的模型
- 计价差异:Opus 5.5 / Sonnet 5.5 冷请求有溢价,Haiku 5.5 与 GPT 的长 prompt 整单加价,系数见 [`plugin-derived`](./packages/plugin-derived/)
- `amazon-ergo` 只收文本,图片换成一句占位说明
- GPT 窗口未放开的账号设 `KIRO2CLAUDE_GPT_CONTEXT_WINDOW=272000`;Fable 系列 Kiro 尚未提供
- Claude Code 用 GPT 时在 settings 的 `env` 里设 `CLAUDE_CODE_MAX_CONTEXT_TOKENS=272000`:它不认识 GPT 模型名,按 1M 算、快满才压缩,而 GPT 超过 272K 的请求整单双倍计价「GPT context window 随上游漂移」

## 快速开始

```bash
# 1. kiro-cli 登录(凭据写入本地 SQLite)
kiro-cli login --use-device-flow --identity-provider https://your-idc.awsapps.com/start --region us-east-1
# 或 Builder ID:kiro-cli login --use-device-flow --license free

# 2. 起服务(Linux 凭据路径 ~/.local/share/kiro-cli/data.sqlite3)
pnpm install
KIRO2CLAUDE_API_KEY=sk-local-test \
KIRO2CLAUDE_SQLITE_DB_PATH="$HOME/Library/Application Support/kiro-cli/data.sqlite3" \
pnpm dev
```

默认监听 `127.0.0.1:8080`。Claude 客户端 base URL 用 `http://127.0.0.1:8080/claude`,OpenAI 客户端用 `http://127.0.0.1:8080/openai/v1`。全部环境变量见 [`.env.example`](./.env.example)。

Claude Code 的 auto 权限模式每次检查工具调用都发一个分类器请求,默认模型 `claude-sonnet-5`,无需配置。想更省在 settings 的 `env` 里设 `CLAUDE_CODE_AUTO_MODE_MODEL=claude-haiku-5-5`;填 Sonnet / Opus 5.5 无效。显式设的模型出错时,Claude Code 不退回主模型,而是不执行该动作。见 [`docs/PITFALLS.md`](./docs/PITFALLS.md)「Claude Code auto 模式的分类器」。

Codex 要联网搜索,在 `~/.codex/config.toml` 里打开 standalone web search;不开时 Codex 没有搜索工具,只能用 shell 抓网页:

```toml
suppress_unstable_features_warning = true   # 可选:该 feature 在 Codex 里标为开发中,不加每次启动都警告

[features]
standalone_web_search = true

[model_providers.kiro2claude]
# name / base_url / env_key / wire_api 照常
supports_standalone_web_search = true
```

模型看到的是 `web.run` 工具,网关只执行其中的 `search_query`,打开网页等命令会提示模型改用 shell。见 [`docs/PITFALLS.md`](./docs/PITFALLS.md)「Codex 侧的 web search」。

```bash
curl -s http://127.0.0.1:8080/claude/v1/messages \
  -H 'x-api-key: sk-local-test' -H 'content-type: application/json' \
  -d '{"model":"claude-opus-5-5","max_tokens":64,"messages":[{"role":"user","content":"ping"}]}'
```

## Docker

```bash
cp .env.example .env   # 填 KIRO2CLAUDE_API_KEY;删掉 KIRO2CLAUDE_SQLITE_DB_PATH 行(镜像已内置)

docker run -d --name kiro2claude --env-file .env \
  -e KIRO2CLAUDE_HOST=0.0.0.0 \
  -e KIRO2CLAUDE_LOGIN_START_URL=https://d-xxx.awsapps.com/start \
  -e KIRO2CLAUDE_LOGIN_REGION=us-east-1 \
  -p 8080:8080 \
  -v kiro-home:/home/kiro/.local/share/kiro-cli \
  ghcr.io/yupanzi/kiro2claude:latest

docker logs -f kiro2claude   # 首次启动打出 device flow URL,浏览器完成认证
```

## HTTP 路由

除 `/`、`/health` 外都用 `KIRO2CLAUDE_API_KEY` 鉴权。

| 路径 | 说明 |
|---|---|
| `GET /health` | liveness 探针 |
| `GET /claude/v1/models` · `GET /openai/v1/models` | 模型列表 |
| `POST /claude/v1/messages` | Anthropic Messages |
| `POST /claude/v1/messages/count_tokens` | Token 计数 |
| `POST /openai/v1/chat/completions` | OpenAI Chat Completions |
| `POST /openai/v1/responses` | OpenAI Responses(Codex CLI) |
| `POST /openai/v1/alpha/search` | Codex 的 standalone web search |
| `/api/{claude,openai}/v1/*` | 同上,`usage` 不含插件扩展字段 |
| `GET /kiro/usage` | Kiro 额度查询;共享额度池席位带全池总额与已用(`POOLED` 项)。去掉身份信息与上游内部类型名 |
| `GET /kiro/cli/usage` | 原样返回 kiro-cli `/usage` 命令收到的 JSON(本人用量、个人上限 `individualLimitStatus`,不含池总额) |
| `GET /kiro/cli/profile` | 原样返回 kiro-cli 拉的 profile(上游 GetProfile) |
| `GET /kiro/cli/models` | 原样返回 kiro-cli 拉的账号可用模型(倍率、上下文、参数 schema);`?nextToken=` 翻页 |
| `GET /kiro/cli/whoami` | `kiro-cli whoami --format json` 输出的那行 JSON(本地命令，不发上游) |

`/kiro/*` 都要 API key。`/kiro/cli/*` 的请求与 kiro-cli 自己发的同一条一致(地址、头与头序、body 键序取抓包),成功时**原样**返回上游响应体，不做中性化(会带 `userInfo` 等后端字段);失败与 `/kiro/usage` 一样只回中性文案。

HTTP 压缩只在客户端协商时生效,覆盖 Claude / OpenAI 端点:请求体可带一层 `Content-Encoding: gzip / br / deflate / zstd`(解不开 → 400;其它 coding 或多层 → 415 + `Accept-Encoding`);非流式响应按 `Accept-Encoding` 压缩;SSE 不压缩。

## 插件

镜像内置两个插件,均默认启用;写自己的插件见 [`docs/PLUGIN-DEVELOPMENT.md`](./docs/PLUGIN-DEVELOPMENT.md)。

| 插件 | 作用 |
|---|---|
| [`plugin-metering`](./packages/plugin-metering/) | 注入本次 credit 消耗 `usage.kiro_metering` |
| [`plugin-derived`](./packages/plugin-derived/) | 把 credit 反演成 Anthropic 风格 token / cache 字段 |

## 已知限制

网关只修 wire 与协议翻译层,以下行为仍然存在(「」内为 [`docs/PITFALLS.md`](./docs/PITFALLS.md) 条目):

- system 只有 user 级权重,身份覆写不可靠(`KIRO2CLAUDE_IDENTITY_OVERRIDE` 默认关)「注入文本」
- 以 assistant 结尾的请求不是真 prefill
- 客户端压缩或省略的历史无法还原,历史 thinking 只回传带签名的「原生 reasoning / effort / system 的 wire 真相」
- GPT 推理不可读,Chat Completions 不回传推理「推理往返」
- 多张图片只能按位置归属到工具调用「多图归属只靠顺序」
- tool_result 的 `is_error` 不会到达模型,成败只能从正文判断「工具调用往返与图片的 wire 形态」
- 超长工具 description 截尾,超过 63 字符的工具名改写后再还原「tool description cap」
- 上游中途报错时,之前已下发的正文留在客户端
- Claude Code 的 Write 会把字面 `\uXXXX` 转义还原成字符(客户端侧,复现 `claude-unicode-input-probe.mjs`)
- Claude Code auto 模式的服务端审查(`safeguards` → `safeguard_results`)Kiro 不支持,会话改用客户端分类器;Claude Code 已声明将停用经网关会话的分类器请求,影响未知「Claude Code auto 模式的分类器」

## 文档

| 主题 | 入口 |
|---|---|
| 架构 / 规范 / 踩坑地图 | [AGENTS.md](./AGENTS.md) |
| 踩坑来龙去脉 | [`docs/PITFALLS.md`](./docs/PITFALLS.md) |
| 插件开发 | [`docs/PLUGIN-DEVELOPMENT.md`](./docs/PLUGIN-DEVELOPMENT.md) |
| 手工探针 | [`packages/core/test/manual/README.md`](./packages/core/test/manual/README.md) |
| 真实 CLI harness | [`tools/claude-code/`](./tools/claude-code/) · [`tools/codex/`](./tools/codex/) |
| 贡献 / 提交 / 发版 | [CONTRIBUTING.md](./CONTRIBUTING.md) |
| 安全披露 | [SECURITY.md](./SECURITY.md) |

## 许可证

[MIT](./LICENSE),Copyright (c) 2026 yupanzi。
