# plugin-derived

> **内置 runtime 插件**(作为 `@kiro2claude/core` 的依赖随镜像默认启用):通过 [`@kiro2claude/plugin-api`](../plugin-api/) 接入 core 网关,把 Kiro 原始 credit 反演成 Anthropic 风格的 token 拆分。默认直接覆写标准 token 字段;诊断模式下注入的扩展字段 `usage.kiro_derived` 与插件名(`derived`)一致。

## 解决什么问题

Kiro 上游的计量帧(`meteringEvent.usage`)只给一个聚合 credit 数,没有下游 Anthropic 客户端期望的 `cache_creation_input_tokens` / `cache_read_input_tokens` 拆分。本插件在 `onUsageFinish` hook 里读 `'kiro.creditsUsed'`,按 `'kiro.pricedModel'`(core 映射后的上游 id)查价,反演 cache 字段:

- 默认:`overrideStandardField` 覆写 `input_tokens` / `cache_creation_input_tokens` / `cache_read_input_tokens`(OpenAI 端点只取 `cache_read`,映射成 `cached_tokens`)
- `KIRO2CLAUDE_DERIVED_INCLUDE_FIELD=true`(诊断):标准字段不动,改以 `addExtension('kiro_derived', …)` 暴露完整拆分,形状见 `src/derive.ts` 的 `KiroDerivedMetadata`,`derivedStatus` 取值 `ok_derived` / `below_threshold` / `unknown_model` / `gpt_credit_anchored` / `credit_anchored`

按模型分三支:

- **Claude**:每个模型在 `CLAUDE_MODELS` 一行写全 Anthropic 标价(只用来算 `claudeEquivalentCostUsd`)、反演用的 Kiro 计价、最小可缓存前缀与长上下文分档;漏登记的模型只会得到 `unknown_model`。计价依据见 [docs/PITFALLS.md](../../docs/PITFALLS.md)「支持哪些模型」
- **GPT-5.6**(sol / terra / luna):`deriveKiroUsage` 顶部的专属分支,按 GPT 自己的计费公式反演缓存,成本锚定 `credits × KIRO_OVERAGE_RATE`,`derivedStatus = 'gpt_credit_anchored'`。**切勿给 GPT 在 `CLAUDE_MODELS` 登记一行**。公式、误差来源见 PITFALLS「GPT credit 锚定与缓存反演」,常数见 `creditAnchoredBreakdown` 头注释
- **amazon-ergo**:同一套反演、自己的系数(`ERGO_RATES`),`derivedStatus = 'credit_anchored'`

## 成本地板按账号定价

`finalCostUsd` 不低于这一单 credits 的上游成本 `upstreamCostUsd`(平均单价 `upstreamCreditRateUsd`)。启动时经 `usage-limits` capability 读一次账号的订阅(`src/billing.ts`):

- 按人订阅(Pro / Pro+ / Pro Max / Power):额度内 $0.02 / credit;超出额度且开了超额的部分按上游报的超额单价(没报时 $0.04),跨线那一单按比例拆
- 共享额度池的席位:$0.04 / credit
- free、认不出的账号、host 不报订阅或读取失败:$0.04,与识别订阅之前一样

只有地板随账号变:token 反演与 GPT / ergo 的成本锚定不变。已用量在内存里逐单累加,过了计费窗口重置时间清零并重新读一次账号。

## 依赖

无 `dependsOn`。反演只读 host 注入的 `'kiro.creditsUsed'` meta key,不依赖 `metering` 插件的 wire 输出,与它的加载顺序无关。

## 关键真相源

| 想看 | 文件 |
|---|---|
| KiroPlugin manifest + hook 注册 | `src/index.ts` |
| 反演公式 / 价格表 / 常数 `KIRO_K_IN` `KIRO_K_OUT` `KIRO_CACHE_READ_RATIO` | `src/derive.ts` |
| 按账号的 credit 单价 / 成本地板 | `src/billing.ts` |

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `KIRO2CLAUDE_DERIVED_INCLUDE_FIELD` | `false` | `true` 时不覆写标准字段,改注入 `usage.kiro_derived` |
| `KIRO2CLAUDE_COST_MULTIPLIER` | `1.0` | `kiro_derived.finalCostUsd` 的倍率,只在诊断模式可见 |
| `KIRO2CLAUDE_CACHE_READ_RATIO` | `KIRO_CACHE_READ_RATIO` | Claude 模型的 cache 反演比例旋钮,只接受 `[0,1)` |

公式与取值说明见 [`.env.example`](../../.env.example) 的 derived 节。

## 测试

```bash
pnpm --filter @kiro2claude/plugin-derived test
```
