# syntax=docker/dockerfile:1.7
# ============================================================================
# 构建约定
# ----------------------------------------------------------------------------
# - 只针对 linux/amd64（kiro-cli 有 arm64 发行版，只锁一个架构省掉多架构 manifest）；
#   切 arm64 时把 KIRO2CLAUDE_CLI_ARCHIVE 和 FROM 里的 --platform 一起改。
# - kiro-cli 版本的唯一真相源是 fixtures/kiro-cli-profile.json 的 kiroCliVersion。
#   `ARG KIRO2CLAUDE_CLI_VERSION` 故意没有默认值，由 `pnpm docker:build`
#   （或 `./scripts/docker-build.sh`）读 fixture 后传 `--build-arg KIRO2CLAUDE_CLI_VERSION=<X>`。
# - 直接 `docker build .` 会在 fetcher 阶段失败并提示改用 wrapper，强制走单一真相源。
# - 下载 URL 按版本分目录（`stable/${KIRO2CLAUDE_CLI_VERSION}/`），build 锁定指定版本，
#   不受上游 latest 影响；fetcher 末尾的 `--version` 校验防 CDN 给错文件。
# - 升级 kiro-cli：
#     1) 本机升级 kiro-cli
#     2) ./scripts/capture-kiro-cli.sh    （只更新 fixture）
#     3) pnpm docker:build                 （自动用新版本 build）
#     4) git add fixtures/ && git commit
# ============================================================================
ARG KIRO2CLAUDE_CLI_VERSION
ARG KIRO2CLAUDE_CLI_ARCHIVE=kirocli-x86_64-linux.zip
ARG KIRO2CLAUDE_CLI_URL=https://prod.download.cli.kiro.dev/stable/${KIRO2CLAUDE_CLI_VERSION}/${KIRO2CLAUDE_CLI_ARCHIVE}


# ============================================================================
# Stage 1: kiro-cli fetcher
# ----------------------------------------------------------------------------
# 单独一个 stage 下载并校验 kiro-cli，与 Node 编译解耦：下载失败不污染 node_modules
# 缓存层，校验集中在这里，后续 stage 只 COPY 二进制。
# ============================================================================
FROM --platform=linux/amd64 debian:bookworm-slim AS kiro-cli-fetcher

ARG KIRO2CLAUDE_CLI_VERSION
ARG KIRO2CLAUDE_CLI_ARCHIVE
ARG KIRO2CLAUDE_CLI_URL

# KIRO2CLAUDE_CLI_VERSION 为空时 URL 变成 `stable//kirocli-...`，curl 只回一个费解的 403；
# 这里 fail-fast 并指向 wrapper。
RUN if [ -z "${KIRO2CLAUDE_CLI_VERSION}" ]; then \
      echo "" >&2; \
      echo "ERROR: ARG KIRO2CLAUDE_CLI_VERSION 未设置或为空。" >&2; \
      echo "" >&2; \
      echo "本项目以 fixtures/kiro-cli-profile.json 的 kiroCliVersion 字段为唯一真相源，" >&2; \
      echo "Dockerfile ARG 不再保留 hardcoded 默认值。请用 wrapper 入口：" >&2; \
      echo "" >&2; \
      echo "  pnpm docker:build -- -t kiro2claude            # 推荐" >&2; \
      echo "  ./scripts/docker-build.sh -t kiro2claude       # 等价" >&2; \
      echo "" >&2; \
      echo "或显式传 --build-arg（不推荐，要自己保证和 fixture 一致）：" >&2; \
      echo "" >&2; \
      echo "  docker build --build-arg KIRO2CLAUDE_CLI_VERSION=<X> -t kiro2claude ." >&2; \
      echo "" >&2; \
      exit 1; \
    fi

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      unzip \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/kiro-cli-src

# 下载 + 解压 + 安装。分发包是单个自包含二进制 `kiro-cli`(只依赖 glibc),`--global` 以 root
# 装到 /usr/local/bin。`kiro-cli chat` 的 runtime 打在二进制里,首次运行 chat 时才解到
# `~/.local/share/kiro-cli/runtime`:网关只用 login / whoami,不会触发;开了 auto-capture 才会解,
# 解到凭据卷里、重启后复用。
#
# `test -x` 断言安装路径没变,变了让 build 立即失败,而不是部署后 crash-loop。
RUN set -eux; \
    curl --proto '=https' --tlsv1.2 -fsSL -o kiro-cli.zip "${KIRO2CLAUDE_CLI_URL}"; \
    unzip -q kiro-cli.zip; \
    test -f ./kirocli/install.sh || { echo "ERROR: 解压后没找到 kirocli/install.sh，zip 布局可能变了" >&2; ls -la; exit 1; }; \
    sh ./kirocli/install.sh --global; \
    test -x /usr/local/bin/kiro-cli || { echo "ERROR: install.sh 跑完了但 /usr/local/bin/kiro-cli 不存在或不可执行" >&2; ls -la /usr/local/bin; exit 1; }; \
    rm -rf /opt/kiro-cli-src

# --version 必须和 ARG KIRO2CLAUDE_CLI_VERSION 逐字节一致。输出形如 `kiro-cli <version>`，取最后一个 token。
RUN set -eux; \
    installed="$(/usr/local/bin/kiro-cli --version 2>&1 | awk '{print $NF}')"; \
    expected="${KIRO2CLAUDE_CLI_VERSION}"; \
    echo "kiro-cli installed version : ${installed}"; \
    echo "kiro-cli expected version  : ${expected}"; \
    if [ "${installed}" != "${expected}" ]; then \
      echo "ERROR: kiro-cli 版本漂移。上游 latest 是 ${installed}，Dockerfile 期望 ${expected}。" >&2; \
      echo "修复步骤：" >&2; \
      echo "  1) 升级本机 kiro-cli 到 ${installed}" >&2; \
      echo "  2) 重新跑 ./scripts/capture-kiro-cli.sh 更新 fixtures/kiro-cli-profile.json" >&2; \
      echo "  3) 在 docker build 时传 --build-arg KIRO2CLAUDE_CLI_VERSION=${installed}" >&2; \
      echo "     (推荐用 ./scripts/docker-build.sh，它自动从 fixture 读版本号并传 --build-arg)" >&2; \
      exit 1; \
    fi


# ============================================================================
# Stage 2: Backend Builder
# ----------------------------------------------------------------------------
# 安装依赖并编译 TypeScript（better-sqlite3 随包带预编译二进制，不要编译工具链），
# 并校验 fixtures/kiro-cli-profile.json 的 kiroCliVersion 与 ARG 一致。
# ============================================================================
FROM --platform=linux/amd64 node:24-bookworm-slim AS builder

ARG KIRO2CLAUDE_CLI_VERSION

WORKDIR /build

# 安装 pnpm：与 package.json `packageManager` 同版本，保证 lockfile 稳定，不依赖 corepack
RUN npm install -g pnpm@10.33.2

# 仓根是 workspace root,core 在 packages/core/。build context 必须含 pnpm-workspace.yaml
# 与 packages/,否则 pnpm install 解析不了 workspace:* 依赖。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages

# `--filter @kiro2claude/core...` 安装 core 及其传递依赖(含 workspace:* 的 plugin-api);
# `--frozen-lockfile` 锁定到 pnpm-lock.yaml。
RUN pnpm install --frozen-lockfile --filter '@kiro2claude/core...'

# 编译 plugin-api(被 core 引用)+ core(输出落到 packages/core/dist/)。
# `...` 后缀让 pnpm 拓扑排序:plugin-api 先 build,core 后 build。
RUN pnpm --filter '@kiro2claude/core...' run build

# ---------------------------------------------------------------------------
# 校验 fixture 与 ARG KIRO2CLAUDE_CLI_VERSION 一致
# ---------------------------------------------------------------------------
# 用 builder 里现成的 node 解析 fixture，不额外装 jq。
COPY fixtures ./fixtures
RUN set -eux; \
    fixture_version="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("fixtures/kiro-cli-profile.json","utf-8")).kiroCliVersion || "")')"; \
    expected="${KIRO2CLAUDE_CLI_VERSION}"; \
    echo "fixture kiroCliVersion : ${fixture_version}"; \
    echo "expected (ARG)         : ${expected}"; \
    if [ "${fixture_version}" != "${expected}" ]; then \
      echo "ERROR: fixtures/kiro-cli-profile.json 的 kiroCliVersion (${fixture_version}) 与 ARG KIRO2CLAUDE_CLI_VERSION (${expected}) 不一致。" >&2; \
      echo "请重新跑 ./scripts/capture-kiro-cli.sh 抓取与目标 kiro-cli 版本匹配的 fixture。" >&2; \
      exit 1; \
    fi

# 用 pnpm deploy 把 core 包 + production deps 导出到 /deploy(self-contained app):
#   /deploy/package.json   = packages/core/package.json(workspace:* 已 replace 成具体版本)
#   /deploy/dist/          = packages/core/dist/(已编译产物)
#   /deploy/node_modules/  = 扁平 prod deps(plugin-api 物化成普通包,无 symlink)
# `--legacy` 让 node_modules 是 flatten 风格(非 isolated symlink),Docker COPY 友好。
# `--prod` 跳过 devDependencies(tsc 等编译工具不进 runtime)。
RUN pnpm --filter '@kiro2claude/core' deploy --prod --legacy /deploy


# ============================================================================
# Stage 3: Runtime
# ----------------------------------------------------------------------------
# 只含运行所需的 node_modules + 编译产物 + kiro-cli 二进制 + fixture，不带编译工具链。
# ============================================================================
FROM --platform=linux/amd64 node:24-bookworm-slim AS runtime

ARG KIRO2CLAUDE_CLI_VERSION
# org.opencontainers.image.source 让 ghcr 把 package 关联到 repo:GITHUB_TOKEN 只对已关联
# repo 的 package 有写权限,缺这个 label 首次推送新 package 会 403。默认指向本仓,
# CI / fork 由 --build-arg 覆盖(.releaserc.json publishCmd 传 $GITHUB_REPOSITORY)。
ARG KIRO2CLAUDE_IMAGE_SOURCE=https://github.com/yupanzi/kiro2claude

# tini 用于优雅处理信号;curl 用于 HEALTHCHECK(slim 镜像不自带)。
# kiro-cli 只依赖 glibc;auto-capture 要的 `script` 在基础镜像自带的 bsdutils 里。
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# 创建非 root 用户
RUN groupadd --system --gid 1001 kiro \
 && useradd --system --uid 1001 --gid kiro --shell /bin/false --create-home kiro

# 应用代码目录
WORKDIR /app

# 从 builder 阶段复制 pnpm deploy 导出的 self-contained app(/deploy)+ 已校验的 fixture
# (fixture 还在 /build,deploy 不包含 fixtures)
COPY --from=builder --chown=kiro:kiro /deploy/dist ./dist
COPY --from=builder --chown=kiro:kiro /deploy/node_modules ./node_modules
COPY --from=builder --chown=kiro:kiro /deploy/package.json ./package.json
COPY --from=builder --chown=kiro:kiro /build/fixtures ./fixtures
# capture-kiro-cli.sh 由启动期 auto-capture 调用，必须打进 runtime 镜像；
# findCaptureScript() 按 `/app/scripts/` 查找，与开发态仓库根的 scripts/ 布局对齐
COPY --chown=kiro:kiro scripts ./scripts

# 从 fetcher 阶段复制 kiro-cli 二进制,容器内 auto-capture 就能直接 spawn
COPY --from=kiro-cli-fetcher /usr/local/bin/kiro-cli /usr/local/bin/kiro-cli

# 数据目录：
#   - /data：通用工作目录，按需挂载（日志、导出文件等）
#   - /home/kiro/.local/share/kiro-cli：kiro-cli 在 Linux 下的标准 SQLite DB 位置（device flow
#     凭据 + bootstrap-login）。提前以 kiro 用户建好目录链，挂一个命名卷到这里即可持久化
RUN mkdir -p /data /home/kiro/.local/share/kiro-cli \
 && chown -R kiro:kiro /data /home/kiro/.local

USER kiro
WORKDIR /data

# 默认端口（可通过 KIRO2CLAUDE_PORT 环境变量覆盖）
EXPOSE 8080

# 默认：
#   - 容器内 auto-capture 关闭:fixture 与镜像里的 kiro-cli 同版本(build 时校验),通常没必要;
#     打开也能跑(对着本地 mock,不耗额度),但启动变慢、首次还要往凭据卷里解 runtime。
#     失败降级到 fixture / FALLBACK_PROFILE(见 src/kiro/auto-capture.ts 和 client-profile.ts),只打 warn。
#   - HOME=/home/kiro 必须显式设:USER 是 kiro(uid 1001),docker 默认 HOME=/root。kiro-cli login
#     按 $HOME 写凭据,不设则写到 /root/...,而 core 读的 KIRO2CLAUDE_SQLITE_DB_PATH 与卷都在
#     /home/kiro/... → login 成功却"加载凭据失败"、容器无限重启。
#   - KIRO2CLAUDE_SQLITE_DB_PATH 指向 kiro 用户的默认 SQLite 位置,挂卷到
#     /home/kiro/.local/share/kiro-cli 即持久化
#   - 配合 KIRO2CLAUDE_LOGIN_START_URL,首次启动 spawn kiro-cli login 走 device flow;
#     SQLite DB 已存在则跳过
ENV NODE_ENV=production \
    LOG_LEVEL=info \
    KIRO2CLAUDE_CLI_VERSION=${KIRO2CLAUDE_CLI_VERSION} \
    KIRO2CLAUDE_AUTO_CAPTURE_PROFILE=false \
    KIRO2CLAUDE_PLUGIN_ROOT=/app \
    HOME=/home/kiro \
    KIRO2CLAUDE_SQLITE_DB_PATH=/home/kiro/.local/share/kiro-cli/data.sqlite3

# 在镜像 metadata 里也留一份版本信息
LABEL org.opencontainers.image.title="kiro2claude" \
      org.opencontainers.image.description="Claude API compatible proxy for Kiro (AWS CodeWhisperer)" \
      org.opencontainers.image.source="${KIRO2CLAUDE_IMAGE_SOURCE}" \
      kiro2claude.kiro-cli.version=${KIRO2CLAUDE_CLI_VERSION}

# Health check：K8s 下通常由 livenessProbe 接管，此指令不生效。
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:${KIRO2CLAUDE_PORT:-8080}/health || exit 1

# 使用 tini 作为 PID 1，正确转发 SIGTERM/SIGINT 给 Node 进程
# 所有配置通过环境变量传入，不接受命令行参数
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/dist/index.js"]
