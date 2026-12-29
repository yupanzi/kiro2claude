# [2.4.0](https://github.com/yupanzi/kiro2claude/compare/v2.3.1...v2.4.0) (2026-12-29)


### Bug Fixes

* **kiro:** 账号没有额度查询功能时冷却,不再逐次转发下游的轮询 ([72c8389](https://github.com/yupanzi/kiro2claude/commit/72c83898879f457ea835ec88840b9f5c13c91086))


### Features

* **kiro:** /kiro/cli/* 原样返回 kiro-cli 自己收到的额度、profile、模型与 whoami ([4c6f943](https://github.com/yupanzi/kiro2claude/commit/4c6f943647f24c955761688c4919d99cdb1d6593))

## [2.3.1](https://github.com/yupanzi/kiro2claude/compare/v2.3.0...v2.3.1) (2026-12-29)


### Bug Fixes

* **plugin-metering:** 共享额度池席位每次请求也输出 credit ([9782140](https://github.com/yupanzi/kiro2claude/commit/97821406feb68e6fecd0bd3d9d8d2fae3f0a97e4))

# [2.3.0](https://github.com/yupanzi/kiro2claude/compare/v2.2.0...v2.3.0) (2026-12-28)


### Features

* 识别按人订阅与共享额度池,成本地板按账号定价 ([1edd1fd](https://github.com/yupanzi/kiro2claude/commit/1edd1fd67cf4b0e69b08d5333a7b2228b10b6dbc))

# [2.2.0](https://github.com/yupanzi/kiro2claude/compare/v2.1.0...v2.2.0) (2026-12-27)


### Features

* /models 只列账号此刻可用的模型 ([cd0f8f4](https://github.com/yupanzi/kiro2claude/commit/cd0f8f44181b3ca9b1c3ca40e5159c1c5d4586d3))

# [2.1.0](https://github.com/yupanzi/kiro2claude/compare/v2.0.0...v2.1.0) (2026-12-27)


### Features

* 对齐 kiro-cli 3.14.0,支持 Codex 联网搜索,修复 GPT 缓存冷启动 ([aff023f](https://github.com/yupanzi/kiro2claude/commit/aff023f7fad9817bf4a4b6c041c3528a4bf0db26))

# 2.0.0 (2026-12-18)

v2 从一个新的根提交开始。v1 归档在 [`v1`](https://github.com/yupanzi/kiro2claude/tree/v1) 分支,最后一个版本是 [v1.15.2](https://github.com/yupanzi/kiro2claude/releases/tag/v1.15.2),不再维护。

### ⚠ BREAKING CHANGES

* **core:** 只支持 README「支持的模型」表里的 8 个模型(Claude Opus / Sonnet / Haiku 5.5、Claude Sonnet 5、GPT-5.6 Sol / Terra / Luna、amazon-ergo)。表外的模型名一律返回 400,不再映射到别的模型:claude-opus-4-6、claude-opus-5、claude-sonnet-4-6、claude-haiku-4-5、不带版本号的 claude-opus、非 5.6 的 GPT(如 gpt-5.5-sol)、gpt-*-codex 别名等。
* **core:** 响应正文里的 `<thinking>...</thinking>` 不再拆成 thinking 块,原样作为文本返回;`KIRO2CLAUDE_EXTRACT_THINKING` 已移除,设置后被忽略。

### Bug Fixes

* **core:** 带 hosted web_search 工具的请求也先校验模型名,表外的模型返回 400。
