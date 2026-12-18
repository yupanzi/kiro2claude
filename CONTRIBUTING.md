# 为 kiro2claude 贡献

本仓库就是主开发仓,issue 和 PR 都直接提在这里。目录与架构见 [AGENTS.md](./AGENTS.md)。

## Pull Request

1. fork + 从 `master` 建分支
2. 改动,并确保「本地开发」里的四道检查全绿(pre-commit 钩子也会强制)
3. 提 PR;CI(`.github/workflows/ci.yml`)会在全 workspace 跑 lint + typecheck + test
4. 维护者审阅、合并

## 提交规范

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/),由 `commit-msg` 钩子经 commitlint 校验(配置见 `commitlint.config.js`)。格式:

```text
<type>(<scope>): <主题>
```

- **type**(必填,小写英文):`feat` 新功能、`fix` 修复、`docs` 文档、`style` 格式、`refactor` 重构、`perf` 性能、`test` 测试、`build` 构建/依赖、`ci` CI、`chore` 杂项、`revert` 回滚。
- **scope**(可选,自由):如 `core`、`plugin-api`、`plugin-metering`、`kiro`、`claude`、`routes`、`plugin-host`、`docker`、`docs` 等。
- **主题**:祈使句、简洁、句末不加句号;中英文皆可(大小写校验已对中文关闭)。

示例:

```text
feat(claude): 新模型接入原生 reasoning
fix(kiro): 修复 token 到期刷新写回 SQLite
docs: 补充 plugin 加载顺序说明
```

仓库根的 `.gitmessage` 是提交模板,`git config commit.template .gitmessage` 启用后,执行 `git commit` 不带 `-m` 时弹出引导。

### 篇幅

commitlint 只卡标题 120 字符,正文长度靠惯例。

- **正文可选,写就控制在 8 行内**。写不下说明该拆提交。
- 只答「为什么这么改」「不这么改会怎样」。**不复述 diff**:改了哪些文件、加了哪些函数,`git show` 自己会说。
- 分点分的是**决策**(为什么选 A 不选 B、哪条红线不能碰),不是文件清单或验证流水账。

### 脱敏

提交信息进公开仓库、CHANGELOG 和 Release,永久可检索,已 push 的靠 `rebase` 改不掉(镜像、fork、CI 缓存都留副本)。与「响应文案中性化」同一条底线,管的是提交历史、PR 描述和贴进仓库的日志。

**禁写**:AWS account ID / 完整 `profileArn` / SSO start URL / 租户域名 / 邮箱 / 系统用户名 / token / API key(哪怕已失效)/ 本机绝对路径 / 真实上游 host。

**中性替代**,信息量不减:

| 别写 | 改写成 |
|---|---|
| `profileArn 为 arn:aws:codewhisperer:…:123456789012:profile/ABCDEF` | `profileArn 已脱敏为占位符` |
| `在 /Users/alice/repo 跑 node packages/core/dist/index.js` | `本地跑构建产物入口` |
| `打到 runtime.us-east-1.example.com 就 502` | `打到上游 streaming endpoint 就 502` |

现成参照是 `fixtures/kiro-cli-profile.json`:`profileArn` 落成 `000000000000:profile/REDACTED`、`conversationId` 等会话 id 落成全零 UUID。

## 版本与发布

版本发布**全自动**,由 [semantic-release](https://semantic-release.gitbook.io/) 驱动——维护者**无需**手动改版本号或打 tag。每次 push 到 `master`,`.github/workflows/release.yml` 会:

1. 跑发布门禁(`check` + `typecheck` + `build` + `test` + 插件发现冒烟 `scripts/smoke-plugin-loader.mjs`,与 CI 同一套);
2. semantic-release 分析自上次发布以来的 commit,按 [Conventional Commits](https://www.conventionalcommits.org/) 决定版本号:
   - `fix:` → patch(`x.y.Z`)
   - `feat:` → minor(`x.Y.0`)
   - 提交体含 `BREAKING CHANGE:`(或 `type` 后加 `!`)→ major(`X.0.0`)
   - `docs:` / `chore:` / `ci:` / `refactor:` / `test:` / `style:` 等**不触发发版**
3. 自动写回 `packages/core/package.json.version`、生成 `CHANGELOG.md`、打 `vX.Y.Z` tag、建 GitHub Release,并构建镜像推送到 `ghcr.io/<owner>/kiro2claude:X.Y.Z` 与 `:latest`(镜像内的 kiro-cli 版本取 `fixtures/kiro-cli-profile.json` 的 `kiroCliVersion`)。

> **插件包版本手动管理**:`@kiro2claude/plugin-api`(契约包)、`plugin-metering`、`plugin-derived` 的版本号与网关 / 镜像版本解耦,不由 semantic-release bump——改动时在对应 `package.json` 里手动 bump。plugin-api 的破坏性改动 = major,会级联影响所有插件作者;网关自己的 major 不动契约版本。

本地可 `pnpm run release:dry` 预演发版(dry-run,不推送、不建镜像)。

## 本地开发

```bash
pnpm install            # 同时装好 husky 钩子(pre-commit + commit-msg)
pnpm -r run typecheck
pnpm -r run test
pnpm run check          # biome lint + format(不写盘)
pnpm run lint:md        # markdown 样式
```

`pnpm dev` 启动 core 网关并热重载。不改 core 也能扩展网关,见 [`docs/PLUGIN-DEVELOPMENT.md`](./docs/PLUGIN-DEVELOPMENT.md)。

## 许可证

本仓库内所有内容以 [MIT](./LICENSE) 许可证发布,Copyright (c) 2026 yupanzi。
