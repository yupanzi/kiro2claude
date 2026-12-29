# plugin-metering

> **内置 runtime 插件**(作为 `@kiro2claude/core` 的依赖随镜像默认启用):通过 [`@kiro2claude/plugin-api`](../plugin-api/) 接入 core 网关,注册 `onUsageFinish` 钩子,累加 Kiro credit 用量并注入 `usage.kiro_metering`。

## 解决什么问题

Kiro 上游每次返回原始 credit 数,但没有「已经用了多少 / 还剩多少」的快照。本插件启动期通过 `usage-limits` capability 拉初始 quota(`getUsageLimits`),每次请求 hook 累加 credit,在 `usage` 里注入 `kiro_metering`:本次消耗的 credit(`unit` / `usage`)以及累计用量与配额(`accumulated` / `limit`)。

只做 credit **计量**,不做定价。USD 成本与 token 拆分由 [`plugin-derived`](../plugin-derived/) 负责,它单独读 `kiro.creditsUsed` host meta,两者互不依赖。

## env 开关

```bash
KIRO2CLAUDE_METERING_DISABLE=true   # 默认启用;设为 true 才关闭
```

关闭时 register 立刻 return,不注册 hook,不影响 wire 输出。

## wire 输出

插入到响应 `usage` 下的 `kiro_metering` 扩展字段(名字与插件名一致)。`usage` 是**本次请求**消耗的 credit,`accumulated` 才是累计:

```jsonc
{
  "usage": {
    "input_tokens": 1234,
    "output_tokens": 567,
    "kiro_metering": {
      "unit": "credit",
      "unitPlural": "credits",
      "usage": 0.737,          // 本次请求消耗的 credits
      "accumulated": 12.5,     // 本计费周期累计 credits(启动时取上游已用量快照,之后逐请求累加)
      "limit": 20000           // 本账号自己的配额 (credits)
    }
  }
}
```

`usage` 取自上游每次请求的计量帧,与额度无关,只要上游给了就注入。`accumulated` / `limit` 依赖启动时的额度快照,按账号不同:

| 账号 | 注入的字段 |
|---|---|
| 按人订阅;共享额度池(credit sharing)里设了个人上限的席位 | `usage` + `accumulated` + `limit` |
| 共享额度池里没设个人上限的席位 | `usage` + `accumulated`,没有 `limit`:池的总额不是本人的配额,拿它当 limit 每个人都会按全池去比 |
| 启动时没拿到额度快照(`usage-limits` capability 不可用、上游报错) | 只有 `usage`,没有累计基线(打 warn) |

额度快照只在启动时读一次:在控制台给池席位新设或改了个人上限,重启容器后 `limit` 才会变。

需要金额时设 `KIRO2CLAUDE_DERIVED_INCLUDE_FIELD=true`,读 `usage.kiro_derived.finalCostUsd`。

## 关键真相源

| 想看 | 文件 |
|---|---|
| KiroPlugin manifest + hook 注册 + wire 注入 | `src/index.ts` |
| 累加逻辑 / `MeteringResult` 形状 | `src/counter.ts` |

## 已知限制

**单实例部署专用**:state 在内存里(`MeteringCounter` 类),多副本部署会各自计数;重启后丢弃本进程的累加,从 `getUsageLimits` 快照重新同步。要跨副本持久化需自己再上 Redis 或文件 store。

## 测试

```bash
pnpm --filter @kiro2claude/plugin-metering test
```
