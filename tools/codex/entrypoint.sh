#!/bin/bash
set -e

# 运行时从环境变量生成 ~/.codex/config.toml,把 Codex 指向 kiro2claude 网关的
# OpenAI Responses API 端点(wire_api=responses,Codex 只支持 responses)。
#
# Codex 按模型名走两套请求形态:
#   - 认识的名字(gpt-5.6-sol)→ code mode:顶层 tools/instructions 消失,工具改由 input 的
#     `additional_tools` item 携带,含 type:"custom" 的 freeform `exec`(真实工具如
#     apply_patch/exec_command 都在它的描述里)。
#   - 不认识的名字(如 o3)→ 打印 "Model metadata not found",fallback 到标准顶层 tools。
# 网关两套都支持(见 core/src/openai/responses/converter.ts)。

CONFIG="$HOME/.codex/config.toml"
: "${CODEX_MODEL:=gpt-5.6-sol}"
: "${KIRO2CLAUDE_BASE_URL:=http://host.docker.internal:8080/openai/v1}"

cat > "$CONFIG" <<EOF
model = "${CODEX_MODEL}"
model_provider = "kiro2claude"
# 容器内沙箱:全放开(容器本身即隔离,避免 landlock/seatbelt 在 Docker 里的兼容问题)
sandbox_mode = "danger-full-access"
approval_policy = "never"
suppress_unstable_features_warning = true

# 联网搜索:standalone web search,工具由 Codex 执行、命令发到网关的 /alpha/search
# (见 docs/PITFALLS.md「Codex 侧的 web search」)。
[features]
standalone_web_search = true

[model_providers.kiro2claude]
name = "kiro2claude"
base_url = "${KIRO2CLAUDE_BASE_URL}"
env_key = "KIRO2CLAUDE_API_KEY"
wire_api = "responses"
supports_standalone_web_search = true
EOF

exec codex "$@"
