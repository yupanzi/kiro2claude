## [1.15.2](https://github.com/yupanzi/kiro2claude/compare/v1.15.1...v1.15.2) (2026-12-18)


### Performance Improvements

* **core:** 请求对象直接交给发送层 ([468bbb4](https://github.com/yupanzi/kiro2claude/commit/468bbb4b1267fe8cb457adc4d05ea7841d693667))

## [1.15.1](https://github.com/yupanzi/kiro2claude/compare/v1.15.0...v1.15.1) (2026-12-17)


### Performance Improvements

* **core:** 流式响应期间不再占着请求体 ([8e6506e](https://github.com/yupanzi/kiro2claude/commit/8e6506ef0e77f42fe3ca8df297193677e457ce59))

# [1.15.0](https://github.com/yupanzi/kiro2claude/compare/v1.14.0...v1.15.0) (2026-12-17)


### Features

* **core:** 对齐 kiro-cli 3.11.1,支持 amazon-ergo ([69dadab](https://github.com/yupanzi/kiro2claude/commit/69dadabf3514c07be0e04ba8f759589baf3b4d42))
* **plugin-derived:** 反演 amazon-ergo 的缓存命中 ([07a4f93](https://github.com/yupanzi/kiro2claude/commit/07a4f939dbad4dbcc8ac519f395dcb88fd06583e))

# [1.14.0](https://github.com/yupanzi/kiro2claude/compare/v1.13.0...v1.14.0) (2026-12-15)


### Features

* **core:** 下游 HTTP 透明压缩 ([c799067](https://github.com/yupanzi/kiro2claude/commit/c799067496fd43525a0c0bcc439cbeee2d75102d))

# [1.13.0](https://github.com/yupanzi/kiro2claude/compare/v1.12.0...v1.13.0) (2026-10-25)


### Features

* **core:** 移除 Claude 4.5 全系,老名字兜底到家族最新版本 ([8893d16](https://github.com/yupanzi/kiro2claude/commit/8893d16bd1c75b2b483079828c24876b739fe9c1))

# [1.12.0](https://github.com/yupanzi/kiro2claude/compare/v1.11.0...v1.12.0) (2026-10-25)


### Bug Fixes

* **core:** GPT context window 默认按上游现行分母 922000 换算 ([82992cc](https://github.com/yupanzi/kiro2claude/commit/82992ccc6a1a5c52c4a4e21341f151071770b166))
* **kiro:** 上游身份对齐 kiro-cli 交互会话,抓包改录交互式 TUI ([08cfe13](https://github.com/yupanzi/kiro2claude/commit/08cfe135b6578930472e7a4b849136601410e3c0))
* **kiro:** 升 kiro-cli fixture 到 2.34.0 ([a22475d](https://github.com/yupanzi/kiro2claude/commit/a22475d2e477c0c8955d9ecc36b7b3eff0c1250b))
* **plugin-derived:** GPT 超过 272K 按整单双倍反演缓存 ([8fe73d6](https://github.com/yupanzi/kiro2claude/commit/8fe73d663d19427fa5760845a8edcdfca7e72284))
* **plugin-derived:** gpt-5.6-luna 按上游现行倍率 0.6 反演缓存 ([8cff0e1](https://github.com/yupanzi/kiro2claude/commit/8cff0e14c2093c2423267e234075a0472152c31c))


### Features

* **core:** 支持 claude-haiku-5.5 ([60a6ce8](https://github.com/yupanzi/kiro2claude/commit/60a6ce87b85da8200dce62beb8b90457028f0d23))

# [1.11.0](https://github.com/yupanzi/kiro2claude/compare/v1.10.1...v1.11.0) (2026-10-07)


### Features

* **core:** 支持 claude-sonnet-5.5,升 kiro-cli fixture 到 2.28.0 ([b49034f](https://github.com/yupanzi/kiro2claude/commit/b49034f70309e189d1205399e522b7fac20291ef))

## [1.10.1](https://github.com/yupanzi/kiro2claude/compare/v1.10.0...v1.10.1) (2026-09-27)


### Bug Fixes

* 额度耗尽统一回 402,修正模型映射、opus-5.5 effort 与 derived 计价口径 ([90927a8](https://github.com/yupanzi/kiro2claude/commit/90927a8db011be07041fe2a728f3b1a1ab19858f))

# [1.10.0](https://github.com/yupanzi/kiro2claude/compare/v1.9.0...v1.10.0) (2026-09-27)


### Bug Fixes

* **core:** 模型映射按版本号精确匹配,不再把新版本静默换成旧模型 ([c083a1e](https://github.com/yupanzi/kiro2claude/commit/c083a1e80992174dc5ba9b290c88723f73066f77))
* **kiro:** 升 kiro-cli fixture 到 2.24.1 ([0dc9694](https://github.com/yupanzi/kiro2claude/commit/0dc96948f4423947eaafa34dd952f8712e400a4d))
* **openai:** 缓存命中经 cached_tokens 上报,不再恒为 0 ([4acc7f2](https://github.com/yupanzi/kiro2claude/commit/4acc7f21dcb478d96c34a89aa28784185d91e9aa))
* **plugin-derived:** sonnet-5 按 $2/$10 标准价计成本,反演改按 Kiro 倍率 ([56677fa](https://github.com/yupanzi/kiro2claude/commit/56677faa4c30f437a8d79ebd9b47bd972c820c06))


### Features

* **core:** 支持 claude-opus-5.5,移除 Fable 系列 ([8a4e1c6](https://github.com/yupanzi/kiro2claude/commit/8a4e1c61048b0e8ac7ce5c11f051a42a6a8a1b58))

# [1.9.0](https://github.com/yupanzi/kiro2claude/compare/v1.8.0...v1.9.0) (2026-09-23)


### Features

* **core:** 上游 wire 对齐 kiro-cli V3(KAS),subagent 按独立会话映射 ([864346e](https://github.com/yupanzi/kiro2claude/commit/864346e9f4b6ace09605b823fc7c1a7027c12ef3))
* **openai:** 会话 id 按客户端会话派生,Responses 推理经 encrypted_content 往返 ([3f406af](https://github.com/yupanzi/kiro2claude/commit/3f406af1f3dc0deba3cafad9110f586778e21a89))
* **plugin-derived:** GPT 缓存命中由 credits 反演 ([cf17c8d](https://github.com/yupanzi/kiro2claude/commit/cf17c8d68bd4dcb7fdd5a2fcd63d69c37a19c924))

# [1.8.0](https://github.com/yupanzi/kiro2claude/compare/v1.7.0...v1.8.0) (2026-09-23)


### Features

* **core:** 支持 claude-fable-5.1 ([432fbc6](https://github.com/yupanzi/kiro2claude/commit/432fbc69cce7d4d3b21eafee2607dd93f07cac00))

# [1.7.0](https://github.com/yupanzi/kiro2claude/compare/v1.6.4...v1.7.0) (2026-09-19)


### Features

* **core:** thinking / effort 改走上游原生字段,历史推理按签名回传 ([2144534](https://github.com/yupanzi/kiro2claude/commit/2144534cfbc315dff3c7c59133c37a65627830b0))

## [1.6.4](https://github.com/yupanzi/kiro2claude/compare/v1.6.3...v1.6.4) (2026-09-15)


### Bug Fixes

* **core:** GPT context window 按上游 1M 计,不再把 token 数低报 3.68 倍 ([3b6c0c1](https://github.com/yupanzi/kiro2claude/commit/3b6c0c1137e8f800d2a8b3a203912274fa97faeb))

## [1.6.3](https://github.com/yupanzi/kiro2claude/compare/v1.6.2...v1.6.3) (2026-09-11)


### Bug Fixes

* **core:** system 文本折进首条 user 消息,网关不再伪造 assistant 轮次 ([913d61c](https://github.com/yupanzi/kiro2claude/commit/913d61c7db1ab034c1a710af358eb0a2b5c5b84a))

## [1.6.2](https://github.com/yupanzi/kiro2claude/compare/v1.6.1...v1.6.2) (2026-09-09)


### Bug Fixes

* **core:** tool_result 里的多张图片按调用归属,不再只靠回执顺序 ([bb27dd5](https://github.com/yupanzi/kiro2claude/commit/bb27dd5d7a1b2c8de5edac24deac5f956e5f9ce7))

## [1.6.1](https://github.com/yupanzi/kiro2claude/compare/v1.6.0...v1.6.1) (2026-09-08)


### Bug Fixes

* **core:** 子 agent 发给父线程的中间消息不再丢正文 ([afe9767](https://github.com/yupanzi/kiro2claude/commit/afe9767e9e391514cf9a11df4d34372692e3700d))

# [1.6.0](https://github.com/yupanzi/kiro2claude/compare/v1.5.5...v1.6.0) (2026-09-08)


### Features

* **kiro:** 上游连接池大小可配,默认 50 提到 100 ([b3872f7](https://github.com/yupanzi/kiro2claude/commit/b3872f7663b5f4ad6690a373b2698cc686ac22ba))

## [1.5.5](https://github.com/yupanzi/kiro2claude/compare/v1.5.4...v1.5.5) (2026-09-08)


### Bug Fixes

* **core:** 链路上被静默丢弃的内容不再伪装成成功 ([c568a59](https://github.com/yupanzi/kiro2claude/commit/c568a5969f5611cb892b117aedabfacd9022b43b))

## [1.5.4](https://github.com/yupanzi/kiro2claude/compare/v1.5.3...v1.5.4) (2026-09-06)


### Bug Fixes

* **core:** 截断的 tool_use 改判 max_tokens,不再谎报完整调用 ([962e52f](https://github.com/yupanzi/kiro2claude/commit/962e52f9e24137a778338cc5b7441d9545d90e2d))
* **kiro:** assistant 历史补 messageId,按 toolUseId 确定性派生 ([80aa9f0](https://github.com/yupanzi/kiro2claude/commit/80aa9f0d44499dbcfb077843d9718a779d3700bd))
* **kiro:** 重试头改由 RetryExecutor 注入,升 kiro-cli 画像到 2.21.1 ([219ba8b](https://github.com/yupanzi/kiro2claude/commit/219ba8bd0b9a5525f2ceca3f2951ff81a66ac1db))

## [1.5.3](https://github.com/yupanzi/kiro2claude/compare/v1.5.2...v1.5.3) (2026-08-20)


### Bug Fixes

* **openai:** 展开 Codex 默认 namespace 工具,归一工具结果 output ([b0c5972](https://github.com/yupanzi/kiro2claude/commit/b0c5972be53d160f38000261cc01550d858f0468))

## [1.5.2](https://github.com/yupanzi/kiro2claude/compare/v1.5.1...v1.5.2) (2026-08-17)


### Bug Fixes

* **core:** thinking 标签解析改行首文法,修复思维链与正文串扰 ([1f823d6](https://github.com/yupanzi/kiro2claude/commit/1f823d66ab3cc44789fbb2ced23bed942d739874)), closes [#2](https://github.com/yupanzi/kiro2claude/issues/2)

## [1.5.1](https://github.com/yupanzi/kiro2claude/compare/v1.5.0...v1.5.1) (2026-08-05)


### Bug Fixes

* **core:** 孤儿 tool_use 补齐结果、漏账显式打标 ([eb9e3c3](https://github.com/yupanzi/kiro2claude/commit/eb9e3c3dd91a5dcbfc0efcb786ddc811bb989bb5))

# [1.5.0](https://github.com/yupanzi/kiro2claude/compare/v1.4.4...v1.5.0) (2026-08-03)


### Features

* **openai:** 支持 Codex code mode 与 freeform 工具 ([46968e5](https://github.com/yupanzi/kiro2claude/commit/46968e53e5741fcb739db3c4d307feddf546b8a8))

## [1.4.4](https://github.com/yupanzi/kiro2claude/compare/v1.4.3...v1.4.4) (2026-07-30)


### Bug Fixes

* **kiro:** 升 kiro-cli fixture 到 2.15.2，统一向上走查 ([2a63eb1](https://github.com/yupanzi/kiro2claude/commit/2a63eb1236c61f4347a48f6a1e788302a7d4a841))

## [1.4.3](https://github.com/yupanzi/kiro2claude/compare/v1.4.2...v1.4.3) (2026-07-30)


### Bug Fixes

* **kiro:** auto-capture 逐级向上查找 capture 脚本 ([8acf3f6](https://github.com/yupanzi/kiro2claude/commit/8acf3f68713b5283e58e57aac58c392c72d795ae))

## [1.4.2](https://github.com/yupanzi/kiro2claude/compare/v1.4.1...v1.4.2) (2026-07-30)


### Bug Fixes

* **core:** 上游 5xx 容量不足改判可重试 503 ([88af8a4](https://github.com/yupanzi/kiro2claude/commit/88af8a4940efb8862a2db528129e59f2f2193e20))

## [1.4.1](https://github.com/yupanzi/kiro2claude/compare/v1.4.0...v1.4.1) (2026-07-28)


### Bug Fixes

* **core:** 修流式无声截断、空流重试判据与请求日志噪声 ([69b492a](https://github.com/yupanzi/kiro2claude/commit/69b492a45d7ed3c48fe6632a8f6551750b609bc4)), closes [#21](https://github.com/yupanzi/kiro2claude/issues/21) [#22](https://github.com/yupanzi/kiro2claude/issues/22)

# [1.4.0](https://github.com/yupanzi/kiro2claude/compare/v1.3.0...v1.4.0) (2026-07-25)


### Features

* 新增 Claude Opus 5 模型支持 ([dae497c](https://github.com/yupanzi/kiro2claude/commit/dae497c49e7eb636ca3876a13fe9d42b48591854))

# [1.3.0](https://github.com/yupanzi/kiro2claude/compare/v1.2.0...v1.3.0) (2026-07-15)


### Features

* OpenAI 协议回包注入 plugin usage 扩展 ([7e3021f](https://github.com/yupanzi/kiro2claude/commit/7e3021f7122cf488b6ce658c949faca5e0c6c8e4))
* 工具描述长度上限与断连主动 abort 上游 ([09bfacb](https://github.com/yupanzi/kiro2claude/commit/09bfacb5cecb6b8141988290d6cf8fc6d0ec857c))

# [1.2.0](https://github.com/yupanzi/kiro2claude/compare/v1.1.0...v1.2.0) (2026-07-14)


### Features

* GPT-5.6 credit 锚定反演 ([7ec15ed](https://github.com/yupanzi/kiro2claude/commit/7ec15ede302b77886dabf17e02bd968e06e12231))

# [1.1.0](https://github.com/yupanzi/kiro2claude/compare/v1.0.0...v1.1.0) (2026-07-14)


### Features

* 新增 OpenAI 双协议兼容层(Chat Completions + Responses) ([04156df](https://github.com/yupanzi/kiro2claude/commit/04156dfa563453a27fcd5da7fee10879123f6ded))

# 1.0.0 (2026-07-12)


### Features

* 初始化 kiro2claude 项目 ([78461c2](https://github.com/yupanzi/kiro2claude/commit/78461c28d775befbe63535ea92bdde8dc130b2a3))
