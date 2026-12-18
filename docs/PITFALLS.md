# 踩坑陷阱:来龙去脉

[AGENTS.md](../AGENTS.md)「高频踩坑陷阱」同名条目的长版:为什么这样定、违反了会怎样、依赖的实测事实、怎么复跑。改标题两处同步;机制细节以代码头注释与守卫测试为准。

## 请求转换 · 工具(Claude→Kiro)

### 注入文本

Kiro `conversationState` 只有 user/assistant;`userInputMessageContext.additionalContext` 上游 200 但静默丢弃,顶层 `systemPrompt` 上游拒收。所以 system 只能在 **Kiro 消息层**拼到首条 user 最前(首轮 = currentMessage,之后 = history 首条 user;排在图例之后);末尾 user 连串整体 = 当前轮,history 必以 assistant 收尾。

不造合成轮次:kiro-cli 自己的开场 `assistant: "I will follow these instructions."` 会被模型当真实历史引用;末尾补 `assistant: "OK"` 会让同一段对话在下一轮被 `mergeUserMessages` 合并、形态随轮次漂移;两者零收益(数据在 `foldSystemIntoFirstUserMessage` / `buildHistory` 头注释)。身份覆写怎么注入都压不过上游系统提示,所以默认关。

中途插入:Claude Code 的 `role:system` 消息(权限模式指令、文件变更提醒、`<total_tokens>` 等)永远紧跟一条 user,折进相邻 user 轮即可;assistant 起手的 history 上游接受。同根三条规则:

1. 在 Kiro 消息层拼、不在 ClaudeMessage 层:后者对字符串与块数组 content 拼出的分隔不一致,≥2 图时图例还会排到 system 前面。
2. 其它 role → 400 `InvalidRole`,不静默丢(丢的就是用户内容)。
3. OpenAI 侧只提升开头那段 system/developer:一律提到开头会让中途指令读起来像开场规则。

复跑 `test/manual/replay-content-preservation.ts`(免费)/ `inserted-content-live.mjs`(计费)。查 wire 字段名看 `aws/amazon-q-developer-cli` 的 Smithy 客户端类型,别对 kiro-cli 二进制 `strings`。

### 工具调用文本泄漏

上游解析偶发失败时,工具调用块以纯文本掉进响应;留在历史里会被模型模仿、同会话复发,所以兜底是双向的(响应侧救回 tool_use,请求侧剥历史)。prompt 指令治不了它。

### tool description cap

Kiro 对单个 description 没有字符上限,真限制是 context window(总量撑爆回 400 "Context window is full")。默认 32768 覆盖已知最大的合法工具,只截畸形的超大 description。工具名另有 63 字符上限,超长的由 `converter/tool-name-map.ts` 缩短、响应侧还原。

### 多图归属只靠顺序

Kiro wire 只有消息级 `images[]`;`toolResults[].content` 里塞 `{image}` 上游 200 但静默丢弃。tool_result 的图提升到 `images[]` 后,归属只剩位置:

1. 并行图片工具的回执反序时,模型按 tool_use 顺序对应 `images[i]` → `canonicalizeToolResultOrder` 按 tool_use 顺序重排 tool_result(只在已占槽位间动;连续 user 连串是一轮,同走 `processMessageRun`)。
2. 多图直接放 user 消息、正文写明顺序时,上游保序、模型数得清。
3. 多个各含一张图的 tool_result(Claude Code 并行 Read)只靠占位符会系统性错位,开头加一行图例后全对 → `prependImageLegend`(≥2 张图且至少一张来自 tool_result 时才加)。

图例只复述 wire 上已有的事实(序号、tool_use id、调用输入、图前路径),不是指令。GPT 把两张相同的图数成 1 张、点阵 OCR 误读是模型自身误差,不归这里。探针 `multi-image-attribution-probe.mjs` + `multi-image-cli-probe.mjs`。

## 流式传输 · 断连 · 空流

### 空流有界重试

上游偶发「200 OK + 零内容帧」,客户端分不清它与真实过载,所以 pre-commit 时重发。确定性空流重发只会同样失败,所以单次定案:`max_tokens` / `model_context_window_exceeded` / 截断 tool_use / 已开工后的上游 Error·Exception 帧;未开工的零帧拒绝是瞬时故障,照常重试。判据用 `sawBillableWork()`:GPT 的加密推理计费却不 surface,`hasContent()` 看不到。新增判空分支先问「是不是内容绑定的」,是就加进排除列表;`selectEmptyUpstreamMessage` 的 `deterministic` 必须显式传。不明空流用 `KIRO2CLAUDE_CAPTURE_EMPTY_DIR` 抓包,别盲改 converter。

### 截断 tool_use 必须阻止残缺调用到达客户端

上游偶发宣告工具、发出 input 分片,却不发 `isComplete` 就断流。只改 `stop_reason=max_tokens` 不够:客户端先解析已关闭的工具块、后看终态,照样报 `InputValidationError`。所以未完成的调用不上 wire、不占 block index(`pendingToolCalls`;非流式 `non-stream-reduce.ts` 同理)。参数解不出 JSON 对象即协议错误,回退 `{}` 等于静默换了一个动作(唯一例外是 Responses freeform 工具的裸文本)。`isComplete` 必须是 boolean:字符串 `"false"` 是 truthy(`kiro/model/events/base.ts`;`ToolUseSequence` 另拒中途改名与复用 id)。零 input 空壳 = 确定性空流;已有其它内容 → 丢弃未完成调用、终态 `max_tokens`(Responses `incomplete` + `max_output_tokens`);网关自己 abort 造成的截断由 `ctx.gatewayTruncatedUpstream` 降 info。

### 断连计费

断连后默认把上游 drain 到 EOF,拿到尾帧 Metering 全额计费。`KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT` 断连即 abort,省下断连点之后的 credit,代价是拿不到 Metering:`metering_lost` 每次断连都为真(口径见 `isMeteringLost` 头注释)。只作用于 Claude 端流式,观测字段 `drained_after_disconnect`。

### write 背压不是断连

`stream.write()` 返 `false` = 缓冲超过 highWaterMark、该等 `'drain'`,socket 是健康的。误判成断连会停读循环、丢 `message_stop`,上游照样全额计费,日志错记成客户端断开,而且专咬最长最贵的响应。真相源 `safeWrite` / `awaitDrain` 头注释。

### 下游 HTTP 压缩

SSE 不压:Responses 的 SSE 字节量看着值得压(见「Responses 的字节量约为 Claude 的 10×」),但得在 `reply.raw` 外套 zlib 并逐事件 flush,`safeWrite` / `awaitDrain` 读到的就成了 zlib 流的状态,「write 背压不是断连」「断连计费」都要重做、重新验证。

### 原生 reasoning 的空帧

GPT 的推理帧到 `processReasoningContent` 一律是空帧,在空帧上 flush 救援检测器,截断的恰是 GPT 响应里跨帧的泄漏调用候选(本该救回的 tool_use 成了裸文本)。可见文本里的 `<thinking>` 只是文本,里面的调用照样过救援的四道门、不豁免(`tool-call-text.ts` 头注释)。

### 上游杀卡住的流

上游偶发在生成中途发泛化 `Exception`(没有 `ContextUsage` + `Metering` 尾帧),已 commit 的只能转 in-band `error`、无法重试。判别子是产出速率(token/s),不是总时长。`armDrainGrace` 只在已断连时武装,连接中的 idle 只受 axios 720s 超时约束。

### 读坏的 body 是失败的响应

三类损坏与显式上游错误帧走同一条终结路径:① 读流异常(`ECONNRESET` / `ERR_STREAM_PREMATURE_CLOSE`,经 `recordStreamReadError`,网关主动取消的除外);② 帧 CRC 或已知事件的 JSON 解码失败;③ 正常 EOF 但残留半帧(`EventStreamDecoder.assertComplete()`)。之后仍 drain 取 Metering,但不再发出工具调用。不算损坏:Unknown 事件、任意分片切法、缺 Metering(只是漏账);缺 `metadataEvent` 算未完成(见下条)。`bodyReadFailed` 单向,后到的错误帧清不掉;`canRetryZeroWorkRejection` 不放行损坏的 body。

### 帧边界 EOF

上游偶发在生成中途干净断流,EOF 恰落在帧边界、没有半帧可查。这时发 `end_turn`,Claude Code 会把半句话当任务完成;发 `max_tokens` / `incomplete`,Claude Code 与 Codex 都会续接。唯一可判信号:正常完成的响应都以 `metadataEvent → contextUsageEvent → meteringEvent` 收尾(Claude 与 GPT 皆然)。kiro-cli 不做这个判定,网关有意更严格。

- 只看 `metadataEvent` 出现过,不用它的 `stopReason`(带工具的响应常报 END_TURN)。
- 已完成的 tool_use 无尾帧也报 `max_tokens`(后面可能还有兄弟调用);零内容仍归判空重试。
- `stream completed` 日志的 `stop_reason` 取终结段之后的值。
- fixture 的正常完成必须带 `buildMetadataFrame()`(`framesWithMetering` / `completedFrames()` 已含),漏掉就是在测截断。

真实 CLI 复跑 `conversation-fault-server.ts` + `claude-conversation-probe.mjs`(`K2C_PROBE_SCENARIOS=text-eof-once`)。

## 多模型 · GPT · OpenAI · Codex

### GPT 完全相同上游

请求体逐字段相同,唯一差异是 `modelId` 与按模型 schema 生成的顶层 `additionalModelRequestFields`(GPT 为 `{reasoning:{effort}}`);加变体的同改清单见「支持哪些模型」。响应侧 GPT 推理走同名 `reasoningContentEvent`,payload 是 `{text:"...", signature}`:文本是占位,推理在签名密文里,开 thinking 块只会开出永远空的块,所以只留着回传(`OpaqueReasoningAccumulator`)。只有 GPT 推理的响应仍按空流处理。

### GPT context window 随上游漂移

`usage.input_tokens` = `contextUsagePercentage` × `getContextWindowSize()`,上游改窗口不报错、只缩放。默认 `DEFAULT_GPT_CONTEXT_WINDOW`(986000,= `ListAvailableModels` 的 `maxInputTokens`)。

后果直通计费:Kiro 对 >272K 的请求整单按双倍档计(见「GPT credit 锚定与缓存反演」)。Codex 不读网关上报的窗口,只拿 `input_tokens` 比内置常量(gpt-5.6-sol 为 272000 × 0.95)决定何时压缩:上报准确时恰在双倍线下方压缩,低报让整段会话落进双倍档,高报则提前压缩。客户端若把常量抬到 1M,须在客户端侧 pin `model_context_window`。

判断分母:同一前缀追加已知个数的单 token 词(o200k 下「空格 + the / of / and」各 1 token),Δ百分比 × 分母 = Δtoken。`model_context_window_exceeded` 只看百分比是否到 100,与这个常量无关。

### OpenAI prompt_tokens

`buildClaudeUsagePayload` 会应用 derived 的 `input_tokens` 覆写(缓存拆分语义),而 `prompt_tokens` 是含缓存的输入总量,所以 `openai/` 直读 reducer 原始的 `contextInputTokens ?? inputTokens`。插件覆写只取 `cache_read_input_tokens`(夹到 `[0, prompt_tokens]`)映射成 `cached_tokens`:它本就是 `prompt_tokens` 的子集,与 derived 的 `input + cache_read == 总量` 同口径;不取则 Codex 看到的缓存恒为 0。

### Codex 只说 Responses

Codex 没有 `wire_api=chat`,只走 `/openai/v1/responses`。编码器的事件先后、done 回填全文、纯工具调用不产空 message 等,任何一处不合 Codex 的预期都是静默失败,所以改前先跑真实 Codex。推理回传见「推理往返」。

### 会话身份映射到 kiro-cli

GPT 的缓存折扣按 `conversationId` 给(Claude 按内容寻址、与 id 无关),只体现在 credit 上:每请求随机 id 时 GPT 每轮都是冷价,稳定 id 下后续轮次便宜一个量级。字段形态(`sess_` 会话 id、root、每用户轮次一个 acid、subagent 的 `agentMode`)按 kiro-cli KAS 抓包,见 `resolveConversationIdentity` 头注释;主会话 `agentMode` 由发送层按账号开关填(`withMainMode`)。

- 会话键:Chat / Responses 读 `prompt_cache_key`,Messages 读 `metadata.user_id` 里的 session;都没有时每请求随机。轮次由消息结构推出(`userTurnKey`),上下文压缩后不复用旧 id。
- Codex subagent:父子共用 `prompt_cache_key`,线程身份只在 `thread-id` 头里(`responsesSession`)。子线程首个请求冷启动是 KAS 形态的必然,别为省它让父子共用 id。
- Claude Code subagent:与主线程共用 session,只多带 `x-claude-code-agent-id`;客户端原始 session id 不上送。
- Codex `<subagent_notification>` 紧跟 `wait` 的工具输出,对应 KAS 阻塞式 subagent 的 tool result、不开新轮次,所以只在 Responses 适配层并进前一条工具结果,不进 Messages / Chat 共用的轮次规则。
- 缓存作用域:GPT 同一 id 下插入别的对话或旁路请求不挤占已有前缀,换 id 完全不命中。所以 Chat 的 `prompt_cache_key` 直接当缓存分组,Claude Code 的旁路请求(标题生成等)共用 session id 也无影响。
- 会话隔离不靠 id:上游不按 conversationId 存历史,同 id 下不带历史的新对话问不出旧内容,并发在途也不串。
- 复跑 `test/manual/session-isolation-live.mjs`、`session-concurrency-live.mjs`、`cache-scope-probe.ts`。

### 推理往返

KAS 每轮把上一轮推理放回 history 的 `reasoningContent`(GPT 同为 `{reasoningText:{text,signature}}`)。网关不存状态,把它装进信封(`k2c.r2.` + JSON,`claude/reasoning-envelope.ts`;绑定上游 modelId,换模型不回传),走客户端会原样带回的通道:

- **Responses**:声明了 `include:["reasoning.encrypted_content"]` 时放进 reasoning item 的 `encrypted_content`(Codex 默认声明);认不出的 `encrypted_content` 不上送。
- **Messages**:GPT / ergo 的不透明推理以 `redacted_thinking` 块下发。只在带工具调用的消息上下发:Claude Code 取最后一个块的文本作 `claude -p` 的 result,纯文本答复后再跟一个块,result 就成了空串(`is_error:false`,退出码 0)。外来的(非信封)`redacted_thinking` → `reasoningContent.redactedContent` 上送;改坏的或别的模型签发的信封丢弃。
- **Chat**:没有对应通道,不回传。
- ergo 不带签名的推理帧是明文摘要,照常作 thinking 展示;带签名的只进信封(`opaqueReasoningMode`)。
- GPT 推理帧在 tool_use 之后、响应末尾才到,只能排在已发内容之后;回程靠 `mergeAssistantMessages` 合并。
- GPT 签名上游不校验、回不回传 credit 无差别,回传是为了对齐 KAS;Claude 签名严格校验(失效走剥离重试)。

### Codex code mode

Codex 按模型名走两套请求形态:认识的名字(`gpt-5.6-sol`)→ code mode,顶层没有 `tools` 与 `instructions`,工具在 `input[0]` 的 `additional_tools` item 里,含 `type:"custom"` 的 freeform 工具;不认识的名字 → 标准顶层 `tools`。所以判别只看字段在不在,两套都要支持(fixture `test/fixtures/responses/codex-code-mode-request.json` + `codex-code-mode-namespaced-request.json`)。code mode 下真实工具(`apply_patch`、`exec_command`)只写在 `exec` 的 description 里,模型调 `exec` 传 JS。

- freeform 工具上游无通道,包成单 `input` 字符串字段的 JSON 工具(`FREEFORM_TOOL_SCHEMA`),并追加适配说明(原描述写明 "not JSON");工具名经 `customToolNames` 带到响应侧还原 `custom_tool_call`,漏传就错编成 `function_call`;流式须缓冲到 block 结束再一次性发。Chat 端点没有已知客户端用 custom 工具,刻意未接。
- Codex 把工具再折进一层 namespace(`functions`、subagent 的 `collaboration`):漏展开 = 零工具上送;`collaboration` 展开后漏写回 `namespace` = `unsupported call`、模型无限重试。
- multi-agent v2 的 `agent_message` 三类都必须转:`NEW_TASK` 丢了子线程收到空 Payload;`MESSAGE` 丢正文父线程误读成简短确认;`FINAL_ANSWER` 丢了父线程看不到子 agent 的答案(`wait_agent` 只回 `Wait completed.`)。白名单 `PLAINTEXT_BODY_MESSAGE_TYPES`;生命周期矩阵见 `tools/codex/README.md` + `test/manual/codex-subagent-{probe,lifecycle}-server.ts`。

### Messages hosted WebSearch

`websearch.ts` 用同一个 Message 生成 JSON 与 SSE。MCP 错误、`isError`、损坏的结果按错误返回(429 保留 Retry-After),只有显式 `results:[]` 才算零结果成功。搜索结果进入模型上下文的唯一通道是这条 Message 的摘要文本(下一轮的 `server_tool_use` / `web_search_tool_result` 在 Kiro 没有对应物、不上送),所以摘要必须照录 snippet 全文。

### Codex 侧无法用 web search

code mode 的 `additional_tools` 里没有 `web_search`;标准形态发的 `{"type":"web_search"}` 是没有 `parameters` 的 hosted 工具,上游给不了;`websearch.ts` 只接 Messages。Codex 接受网关产的 `web_search_call` item,所以能做,但属于新功能:注入工具 + 网关执行 MCP 搜索 + 产 item。

### GPT credit 锚定与缓存反演

Kiro 不在 usage 里给缓存字段,折扣只落在 credits 上:`credits = 倍率 × [k_in·(未命中 + 0.1·命中) + k_out·输出]`,`k_out/k_in = 6.66`,倍率 = 上游 rateMultiplier。命中 = 同 conversationId 里此前请求的前缀(约 7 token 固定尾巴不进缓存);换 conversationId 发同样内容与冷请求逐位相同。plugin-derived 据此由 credits 解出命中数(`creditAnchoredBreakdown`,ergo 共用、系数不同),常数见其头注释。

- **绝不给 GPT 在 `CLAUDE_MODELS` 登记一行**:Claude 的系数与缓存比例不同,分流必须在查价格表之前。
- 解的时候按隐藏推理 = 0,推理成本被算进未命中,所以推理只会让 `cache_read` 低估。
- `kiro.inputTokens` 含本次输出(contextUsage 是生成之后的占用),反演先减可见输出;误差全在可见输出估算(core `estimateOutputTokens` 是字符启发式),经 `k_out/k_in` 放大约 6.3 倍。复跑 `test/manual/gpt-cache-derive-live.mjs`。
- 超过 272K 整单 ×2、命中部分也翻倍,分界按含命中的总量算;反演必须乘上这一档(`GPT_LONG_CONTEXT`),否则越线那一单的命中会被截成 0。
- 同会话切换 effort 让 GPT 缓存失效,反演报 0 是对的;Codex 同一线程 effort 不变。

## 错误流转 · 容量事件诊断

### 跨模型对照

典型形态:一批下游错误全部来自上游 5xx,网关自身零错误。判别顺序:

1. 同容器跨模型:同时段某模型大面积失败、另一模型零失败 → 上游按模型容量短缺。上游 429/5xx 日志行不带模型字段,按 `reqId` 关联 info 级入口行的 `model`(`mapped_model` 只在 debug)。
2. 分钟级时间轴:失败集中在短窗口、之后流量更高却不失败 → 是事件,不是长期状态。
3. 请求形状(`max_tokens` / `tool_count` / `system_length`)分布相同 → 不是 converter 问题。
4. region / profileArn / `tier` 全同 → 不是路由或配额问题。

别按主机 / 账号先分桶(会误推「账号被封」)。有界重试无效(上游恢复远慢于请求内重试),有效缓解是切模型。日志看 `capacity_reason`,别 substring 匹配 `error`。

### 容量不足的 5xx 为何是 503 而非 502

「压成 502」是给未知失败态的默认值;`MODEL_TEMPORARILY_UNAVAILABLE` / `INSUFFICIENT_MODEL_CAPACITY` 是已知态,上游还会用 429 和流中途的 `ThrottlingException` 表达同一件事(都可重试),压成 502 会让容量事件看着像网关自己坏了。施加点在 `retry-executor.ts` 的 5xx 分支而非 `classifyErrorBody`:后者跑在 429 分支之前(会劫持更具体的 429),也拿不到 header(丢 Retry-After)。下游三元组复用 `upstreamErrorWire(true)`;判别子见 `matchModelCapacityReason()` / `MODEL_CAPACITY_REASONS` 头注释;恒 503 与不自编 Retry-After 的理由见 `claude/error-mapper.ts` `overloaded` 分支与 `parseRetryAfter` 头注释。

额度判定(下条)对 402 不看 body,两者误判代价不对称:漏判额度 = 错且不可重试的 400;容量侧的产物只是日志维度,似是而非的 token 比没有更糟。所以别统一这两个函数(反向守卫 `test/kiro/provider-error.test.ts`)。

### 额度耗尽:402 一律算,其它 4xx 看声明的 reason

依据是 KiroRuntimeService 的错误 schema 与 KAS 的映射:

- `ServiceQuotaExceededException` = HTTP 402,reason 为 `MONTHLY_REQUEST_COUNT` / `OVERAGE_REQUEST_LIMIT_EXCEEDED` / `CONVERSATION_LIMIT_EXCEEDED`;该服务的 402 只有这一种。
- `ThrottlingException` = HTTP 429,reason 既有额度类(`MONTHLY_REQUEST_COUNT` / `DAILY_REQUEST_COUNT`),也有真限流(`INSUFFICIENT_MODEL_CAPACITY` / `CREDIT_CONSUMPTION_RATE_EXCEEDED` / `USER_REQUEST_RATE_EXCEEDED` / `SERVICE_REQUEST_RATE_EXCEEDED`)。
- KAS 把 `HOURLY/DAILY/WEEKLY/MONTHLY_REQUEST_COUNT`、`USAGE_LIMIT_REACHED` 转成不可重试的 `UsageLimitReachedError`,`OVERAGE_REQUEST_LIMIT_EXCEEDED` 转成 `OverageLimitReachedError`;只有容量与速率类可重试。

所以 429 只认声明的额度 reason(`USAGE_LIMIT_REASONS`)、不扫 prose:429 误判会把可重试的限流变成硬停。下游 402 `billing_error`(SDK 不重试),日志 `quota_reason` 记上游 reason。流中途的异常帧不看 reason:`ThrottlingException` 帧仍按可重试 503,客户端重发后的新请求会在建流前拿到 402 / 429。守卫另有 `test/kiro/retry-executor-429.test.ts`。

## 日志四条守卫的理由

部署形态是多容器同机 + 高频健康检查,日志既是排障依据也是磁盘成本。

- **每请求只打一行**:Fastify 内置请求日志与 `onResponse` hook 并存会每请求三行,按 incoming/completed 配对的分析会稳定算错。
- **业务字段一律 snake_case**:混用会逼运维为同一指标查两种拼写。
- **一个指标只有一个 owner**:`capacity_reason` 同一件事有 429 / 5xx 两种线格式;mapper 再记一次会让 5xx 权重翻倍,只记 5xx 又漏掉更常见的 429。
- **网关自己造成的结果不记 `error`**:主动 `destroy()` socket、主动 abort 上游后的读流异常是自身动作的必然结果,记 error 会污染告警、误导成「上游在报错」。

## 上游与客户端的实测事实

### kiro-cli 自己怎么处理 5xx / 429 / 400

kiro-cli 的 GAR:503 → 共 3 次(同一 invocation-id、attempt 递增、抖动退避);429 → 3 次,间隔等于 `Retry-After`;400 → 不重试。网关对瞬时故障不重试、原样透传(`retry-executor.ts` 头注释 +「跨模型对照」),瞬时 5xx 上与 kiro-cli 的体感差距全在于此;语义重试只有 401 换 token 与签名失效剥离各一次。探针 `kiro-cli-probe.ts`。

### kiro-cli V3(KAS)的 wire

网关只模拟 kiro-cli `chat --v3` 交互会话一套 wire:对话、工具、subagent 由 KAS(kiro-cli 内嵌的 Node 进程 `@kiro/agent`)发;登录、OIDC 刷新、GetUsageLimits 由 Rust 外壳发。各操作的 UA、附加头、头的先后与大小写都不同,所以 fixture 按**上游操作**存(`requests.<操作>`)、原样使用。V2(Rust 引擎)形态一旦回流,就是两套客户端拼出来的请求,没有真实客户端这样发。

**对话有两条 API**,由账号的功能开关决定(`GetFeatureConfiguration`;选路与刷新见 `kiro/feature-config.ts` 头注释):

| 项 | GenerateAssistantResponse(GAR) | CreateResponse |
|---|---|---|
| 路径 / 响应 | `POST /` + `x-amz-target`,AWS event-stream | `POST /v1/responses`,SSE |
| 重试头 | `amz-sdk-*` + `x-amzn-kiro-attempt` | 只有 `x-amzn-kiro-attempt` |
| 会话模式 / profile | `x-amzn-kiro-mode-identifier` 头 + body `profileArn` | body `metadata["kiro:*"]` + `x-amzn-kiro-profile` 头 |
| 历史 | `conversationState.history` | `input[]` item,推理在 `encrypted_content` |

- converter 只产 GAR 形态,`kiro/create-response/` 发送前转换、把 SSE 解回同一种 Kiro 事件帧(`kiro/parser/upstream-decoder.ts` 按 content-type 选解码器),错误体也先归一成 GAR 形态再分类;`claude/` 与 `openai/` 不感知。
- CreateResponse 不是 OpenAI 的 Responses:`instructions` 上游拒收,system 照旧折进首条 user;`function_call_output` 没有 status 字段。
- `default-v2` 主会话在 KAS 里算 auxiliary 调用,`create_response_api` 与 `create_response_api_auxiliary` 两个开关都开才走 CreateResponse;只看前一个会选错路。
- 头的先后与大小写、body 键序照 KAS(`kiro/wire-order.ts`):axios 会合并并规范化头,只有自带 `transport` 才改得动;KAS 的 SDK 按 schema 成员顺序序列化 body。axios 还会自动补 `accept` / `accept-encoding`,KAS 不发(`SUPPRESS_AXIOS_DEFAULTS`)。
- 有意的偏离只有四处:system 折进首条 user、不造合成轮次(见「注入文本」);不发 KAS 自己的 `You are Kiro…` 人设;GAR 与 InvokeMCP 也带 `x-amzn-codewhisperer-optout: true`(kiro-cli 只在 CreateResponse 上带,隐私硬约束优先);不模拟请求间隔与旁路请求(会话标题、工具表预检)。
- 交互与非交互是两种客户端身份(`origin` `KIRO_CLI` / `AI_EDITOR`,归因头与 UA 末尾的 `acp-client/…` 也不同),上游按 origin 注入不同的系统前缀、各自缓存;网关流量是交互式 agent,对齐交互身份。
- 抓包:`scripts/capture-kiro-cli.sh` 在 `script` 伪终端里跑交互式 TUI 两轮(mock 不给开关 → GAR,给开关 → CreateResponse),缺任何一个操作就不写 fixture。会话标题请求(`agentMode: session-title`)形态不同,不能当样本。别用 `KIRO_KAS_SERVER_PATH` 包装器:录出的 UA 是 `KAS/unknown`。

### 重试头的调用点

`applyRetryHeaders`(`kiro/retry-executor.ts`)独占 `amz-sdk-invocation-id` / `amz-sdk-request` / `x-amzn-kiro-attempt` 的 wire 格式。各操作带哪几个、声明的 max 照 kiro-cli 抓包:见 `RETRY_HEADERS`(`kiro/operation-request.ts`;OIDC refresh 在 `kiro/token-manager.ts`,max=4),守卫 `test/kiro/wire-order.test.ts` 拿它和 fixture 的 `headerOrder` 对照。GAR 两种都带;CreateResponse 只带 `x-amzn-kiro-attempt`;其余只带 `amz-sdk-*`。

- `getUsageLimits`、`GetFeatureConfiguration`、OIDC refresh 不接 `RetryExecutor`:它抛 `ProviderError`,而 `/kiro/usage` 与 capability 按 `KiroHttpError` 分流,executor 的 body 分类器也是按对话端点设计的。
- 别把生成挪进 `operationRequest`:它每个 attempt 调一次,在那里生成 uuid,每次重试都成了「attempt=1 的全新请求」。一次 `execute()` = 一次逻辑调用;空流重试每次重走 `execute()`。
- 抓包侧的同名清单是 `scripts/capture-kiro-cli.sh` 的 `DYNAMIC_HEADERS`(值剔出 fixture,名字留在 `headerOrder`)。

### web_search / web_fetch 分别在哪执行

`web_search` 走上游 `InvokeMCP`(JSON-RPC `tools/call`,`{name:'web_search',arguments:{query}}`),所以网关代为执行(`claude/websearch.ts`);KAS 给模型看的名字是 `remote_web_search`。`web_fetch` 零上游请求,客户端本地抓,网关不实现。网关只旁路「单个、名为 `web_search`、type 为 `web_search_YYYYMMDD`」的 hosted 工具(Claude Code 的独立子请求),同名普通 function 仍交客户端执行。

### 工具调用往返与图片的 wire 形态

KAS 形态:assistant 侧 `{content, toolUses:[{toolUseId,name,input}], reasoningContent?}`(`input` 是对象;只有 toolUses 时 `content:""`);user 侧 `toolResults:[{toolUseId, content:[{text}|{json}], status}]`,不带 `isError`。`status` 表示工具本身是否执行成功(`exit 42` 仍是 `success`),它与 `isError` 都不作为失败信号到达模型,判定靠正文(`ToolResult` 头注释)。图片提升到消息级 `images`,`toolResults[].content` 原位留占位文本(kiro-cli 是 `"See images data supplied"`,网关是带序号的占位,见「多图归属只靠顺序」)。

### Responses 的字节量约为 Claude 的 10×

上游 GPT 的 delta 分片更碎(事件数约 7.7×),Responses 每事件字段也更多(`item_id` / `output_index` / `content_index` / `sequence_number`,约 1.3×)。不是丢包也不是编码 bug;运维含义是更吃带宽与写缓冲,背压更早出现。

### 客户端报 InputValidationError 怎么查

先看网关日志有没有 `upstream truncated tool_use (no isComplete frame)`:它只说明上游截断过,未完成的调用从不上 wire。若仍报 `JSON parse failed` 就是新问题(参数在网关侧就该解析失败、报协议错误)。其余两支在客户端侧:`ZOD_VALIDATION`(超 `questions≤4` / `options≤4` / `header≤12`,或违反「问题文本与同题 option label 须唯一」,后两条 JSON Schema 表达不出、模型看不到)、`PERMISSION_UPDATED_INPUT`。

### Claude Code auto 模式的分类器

auto 权限模式在每次要检查的工具调用前发一个旁路请求(非流式、thinking disabled、`max_tokens` 64、带整份约 5 万 token 的 system),模型默认 `claude-sonnet-5`(`ANTHROPIC_DEFAULT_SONNET_MODEL` 改不了它),所以模型表保留这一代;每次约 0.2 credit,缓存不生效。没有这个模型 → 400 → Claude Code 退回会话主模型重做(Opus 5.5 约 0.6 credit)。`CLAUDE_CODE_AUTO_MODE_MODEL=claude-haiku-5-5` 约 0.06 credit,填 Sonnet / Opus 5.5 无效;显式设了的模型出错时不回退、直接不执行(`auto mode's check had no usable answer`)。

服务端审查(`anthropic-beta: dangerous-tool-use-*` + `safeguards` → `safeguard_results`)由模型服务执行,Kiro 不支持:CreateResponse 静默忽略,GAR 回 400(`additionalModelRequestFields` 不允许额外字段);Claude Code 收不到结果就在本会话改用客户端分类器。别由网关自己造 `safeguard_results`:格式未公开,等于冒充服务端的安全判定。Kiro 自己的「Approve for me」分类器(`permission-classifier`)每次约 0.14 credit、比 Haiku 5.5 贵,且有组织调不了,所以不接。

Claude Code 提示经网关会话的分类器请求在 2027-02-16 前停用,停用方式是 Anthropic API 回 400 `auto_mode_gateway_check_retired`,经 Kiro 的请求到不了那里;客户端会不会另行停用,到期后实测。

### 原生 reasoning / effort / system 的 wire 真相

复跑 `test/manual/reasoning-wire-probe.ts`(直打上游)、`kiro-cli-capture-proxy.mjs`(录 kiro-cli)、`reasoning-roundtrip-live.mjs`(走网关验收)。

- history 里的 thinking 有原生字段 `assistantResponseMessage.reasoningContent`,不拼 `<thinking>`。signature 缺失或改坏 → 400 `THINKING_SIGNATURE_INVALID`;KAS 无签名不发、换模型不发、收到该错剥掉全部 `reasoningContent` 重发一次,网关同此。
- effort 只在顶层 `additionalModelRequestFields` 生效,形状由 `ListAvailableModels` 的 `additionalModelRequestFieldsSchema` 逐模型给出(Claude `{thinking, output_config:{effort}, max_tokens}`;GPT `{reasoning:{effort}}`,含 none);写在 `userInputMessage.reasoning` 的上游不认。`max_tokens` 网关不发:小 max_tokens 的客户端会在思考阶段被截断。
- `thinking.type: disabled` 真关。`display: omitted` 在 GAR 只回 signature 帧,在 CreateResponse 什么都不回,响应里就没有 thinking 块,也没有可回传的签名。
- 回包 reasoning 是摘要:文本长度不随 effort 变,credits 才是 effort 生效的判据。
- 顶层 `systemPrompt` 上游 400(KAS 也不发)。
- KAS 只对 thinking enum 同时含 disabled 与 adaptive 的模型发 `thinking.type`,常开模型只发 effort,从不发 `between_tools`;客户端没指定时发 schema 的默认 effort;关思考时 effort 照发,xhigh / max 压到 high。常开模型若带 `display`,上游要求 `thinking.type` 同时出现。
- 逐模型:opus-5.5 只有 adaptive(显式 disabled → 400 `ValidationException`);sonnet-5.5 是 adaptive / between_tools(disabled 同样 400);haiku-5.5、sonnet-5 是 adaptive / disabled。默认 effort 写在 `MODEL_TRAITS`。
- 其它:`ListAvailableModels` 走 KAS 控制面 `management.{region}.kiro.dev`(直打入口见 `claude-rate-probe.ts` 的 `models` 阶段);`kiro-cli --effort` 与 `/effort` 在非交互和 legacy UI 下不上 wire;Claude Code 的 `thinking.display`、`context_management` 与 beta 头均透传,启动时的 `HEAD /claude/api/hello` 回 404 无妨。

做法真相源 `claude/converter.ts`(`effectiveThinking` / `buildAdditionalModelRequestFields` 头注释)、`claude/types.ts`(`normalizeThinking`)。网关自己的取舍:常开模型收到 `disabled`(含归一后的 `between_tools`)时 effort 缺省取 low,客户端显式 effort 优先。`effectiveThinking` 必须是唯一判定:上游字段与响应侧 thinking 通道(`responseThinkingEnabled`)各算各的,会让未提 thinking 的流式请求先开一个空 text 块。`-thinking` 后缀只在 Messages 端点开 adaptive(`request-validator.ts`)。守卫另有 `test/claude/native-effort-integrity.test.ts`。

### 支持哪些模型 / 加模型要同改的地方

`claude/models-catalog.ts`(客户端看到的目录)+ `MODEL_TRAITS`(`claude/converter.ts`,每个上游 id 一行)+ `mapModel()`;目录与表对不上时 `test/claude/converter.test.ts` 会报。

- **加 GPT 变体**:`mapModel` / `MODEL_TRAITS` 一行(`GPT_REASONING`)/ claude catalog(openai catalog 复用)/ plugin-derived `gptVariant` + `GPT_RATE_MULTIPLIER`;context window 按 `isGptModelId` 前缀判定,不用改。
- **加 Claude 模型**:`MODEL_TRAITS` 一行(按上游 schema 填 `defaultEffort` / `alwaysOn`)/ claude catalog / plugin-derived `CLAUDE_MODELS` 一行;`CLAUDE_FAMILIES` 由 `MODEL_TRAITS` 推出。
- 两类都要同步 README「支持的模型」表(守卫 `test/static/readme-models-table.test.ts`)。Fable 系列 Kiro 尚未提供。
- 下线一个模型就删它那一行。表里没有的版本与不带版本号的写法一律 400、不降级:静默换成别的模型,客户端以为在用的模型与实际计费、能力都对不上。
- **amazon-ergo**:只收文本(图片换成 `UNSUPPORTED_IMAGE_PLACEHOLDER`);推理常开,schema 的 effort 用 pattern 而非 enum 列档位,KAS 因此从不发,网关只在客户端指定时发。按 conversationId 命中,上游给每个请求加约 4K token 的前缀;大输入连发会触发 429 `kiro:credit_consumption_rate_exceeded`。计价常数在 plugin-derived `ERGO_*`。

**derived 价格表只管 `claudeEquivalentCostUsd`,反演用的是 Kiro 的计价**:Kiro 按上游 rateMultiplier 计价,与 Anthropic 标价不成比例,所以每行的 `kiro` 单独登记(`kiroBilling` / `kiroBillingFromList`,按 prompt 长度分档的填 `longContextTier`),逐模型标定结论写在 `CLAUDE_MODELS` 各行注释里:opus-5.5 / sonnet-5.5 的未命中输入带 1.942× 溢价;sonnet-5 就在倍率线上;haiku-5.5 = 标价 × 0.4617,prompt 超 100K 整单 ×5。

- 新模型先跑 `test/manual/claude-rate-probe.ts`(计费),与已标定模型同尺寸对照;sonnet 对 ≥30K token 的随机串文档可能触发 `CONTENT_FILTERED`(空流、不计费),调小 `K2C_WORDS_*`。
- 未命中溢价只乘 prompt,不乘输出:乘到含输出的整个 T 上,冷请求会凭空多出命中。
- 缓存阈值取 Anthropic prompt-caching 文档的最小可缓存长度,随代际不单调,新模型按文档填、别照抄上一代。
- 「命中前缀 + 新内容」这一形状 sonnet-5.5 上游没完整命中,是上游缓存行为、不是反演误差。
- 已知残差:小 prompt + 长输出时 Claude 路径低估命中,根因同 GPT(可见输出按字符估,误差经输出价放大);Claude Code 稳态流量输出占比小,影响有限。
