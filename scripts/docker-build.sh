#!/usr/bin/env bash
#
# docker-build.sh —— 从 fixtures/kiro-cli-profile.json 派生 kiro-cli 版本号后调用 `docker build`，
# 镜像与 committed 的 client profile 同源。
#
# 为什么要 wrapper：Dockerfile 的 `ARG VAR=default` 只能是字面量，只能 build 前读 fixture 传 `--build-arg`。
#
# 用法：
#   ./scripts/docker-build.sh                                  # 默认 build,无 tag
#   ./scripts/docker-build.sh -t kiro2claude              # 自动追加 :<version>
#   ./scripts/docker-build.sh -t kiro2claude:dev          # 自动追加 kiro2claude:<version>
#   ./scripts/docker-build.sh --no-version-tag -t image        # 关掉自动 version tag
#   ./scripts/docker-build.sh --no-cache -t kiro2claude   # 透传 docker build 任意参数
#   pnpm docker:build -- -t kiro2claude                   # 通过 pnpm 跑(注意 -- 分隔符)
#
# 自动 version tag（默认开启）：每个 -t / --tag 的 image 额外追加 -t IMAGE:${VERSION}，
#   如 `-t kiro2claude` 实际跑 `-t kiro2claude -t kiro2claude:<version>`。--no-version-tag 关闭。
#
# Exit code：透传 docker build 的退出码（exec docker build）。

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
FIXTURE="$PROJECT_ROOT/fixtures/kiro-cli-profile.json"

if [[ ! -f "$FIXTURE" ]]; then
  echo "错误: 找不到 fixture $FIXTURE" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未找到 node（用于解析 fixture JSON）" >&2
  exit 1
fi

VERSION="$(node -e 'const fs=require("fs"); const p=process.argv[1]; const o=JSON.parse(fs.readFileSync(p,"utf-8")); process.stdout.write(o.kiroCliVersion || "")' "$FIXTURE")"

if [[ -z "$VERSION" ]]; then
  echo "错误: $FIXTURE 缺少 kiroCliVersion 字段" >&2
  exit 1
fi
if [[ "$VERSION" == "unknown" ]]; then
  echo "错误: fixture 的 kiroCliVersion 是 'unknown'。请先跑 ./scripts/capture-kiro-cli.sh 抓取真实版本" >&2
  exit 1
fi

# pnpm run docker:build -- ... 会把 `--` 作为 $1 透传，docker build 不认，去掉首个 `--`。
if [[ "${1:-}" == "--" ]]; then
  shift
fi

# ----------------------------------------------------------------------------
# 解析参数：抽 -t / --tag 后的 image refs，过滤 --no-version-tag 选项
# ----------------------------------------------------------------------------
ADD_VERSION_TAG=true
declare -a PASSTHRU_ARGS=()
declare -a IMAGE_REFS=()
EXPECT_TAG_VALUE=false

for arg in "$@"; do
  if [[ "$EXPECT_TAG_VALUE" == "true" ]]; then
    # 上一个参数是 -t / --tag，这个就是 image ref
    IMAGE_REFS+=("$arg")
    PASSTHRU_ARGS+=("$arg")
    EXPECT_TAG_VALUE=false
    continue
  fi
  case "$arg" in
    --no-version-tag)
      # 仅 wrapper 自己消费，不透传给 docker build
      ADD_VERSION_TAG=false
      ;;
    -t|--tag)
      EXPECT_TAG_VALUE=true
      PASSTHRU_ARGS+=("$arg")
      ;;
    -t=*)
      IMAGE_REFS+=("${arg#-t=}")
      PASSTHRU_ARGS+=("$arg")
      ;;
    --tag=*)
      IMAGE_REFS+=("${arg#--tag=}")
      PASSTHRU_ARGS+=("$arg")
      ;;
    *)
      PASSTHRU_ARGS+=("$arg")
      ;;
  esac
done

# ----------------------------------------------------------------------------
# 为每个 image ref 计算 :${VERSION} 副本
# ----------------------------------------------------------------------------
# 按最后一段是否含 `:` 判断有无显式 tag，追加 base:VERSION：
#   image / image:latest                          → base=image
#   registry:5000/image / registry:5000/image:dev → base=registry:5000/image
declare -a EXTRA_TAG_ARGS=()
if [[ "$ADD_VERSION_TAG" == "true" ]]; then
  for ref in "${IMAGE_REFS[@]}"; do
    last_segment="${ref##*/}"
    if [[ "$last_segment" == *:* ]]; then
      # 最后一段含 : ——切掉 :tag 得到 base
      base="${ref%:*}"
    else
      # 最后一段无 : ——整个 ref 就是 base
      base="$ref"
    fi
    EXTRA_TAG_ARGS+=("-t" "${base}:${VERSION}")
  done
fi

# ----------------------------------------------------------------------------
# 最终命令
# ----------------------------------------------------------------------------
echo "→ 从 $FIXTURE 派生 kiro-cli 版本: $VERSION"
if [[ ${#EXTRA_TAG_ARGS[@]} -gt 0 ]]; then
  echo "→ 自动追加版本号 tag: ${EXTRA_TAG_ARGS[*]}"
fi
echo "→ exec docker build -f docker/Dockerfile --build-arg KIRO2CLAUDE_CLI_VERSION=$VERSION ${PASSTHRU_ARGS[*]:-} ${EXTRA_TAG_ARGS[*]:-} ."
cd "$PROJECT_ROOT"
# core 镜像的 Dockerfile 在 docker/;build context 是仓根 `.`(Dockerfile 要
# COPY packages/ + fixtures/ + pnpm-workspace.yaml,收窄 context 会缺文件)。
exec docker build \
  -f docker/Dockerfile \
  --build-arg "KIRO2CLAUDE_CLI_VERSION=$VERSION" \
  ${PASSTHRU_ARGS[@]+"${PASSTHRU_ARGS[@]}"} \
  ${EXTRA_TAG_ARGS[@]+"${EXTRA_TAG_ARGS[@]}"} \
  .
