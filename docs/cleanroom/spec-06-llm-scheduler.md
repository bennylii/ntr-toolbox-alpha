# spec-06　LLM 调度、限流与用量（clean-room 行为规格）

借鉴对象：LinguaGacha 0.125 `core/translation-request-scheduler.ts`、`core/request-rate.ts`（思路参考，独立实现，不逐行翻译）。
`daemon/scheduler.mjs` 负责派发。`llm-protocol.mjs` 负责请求与响应格式，详见 [spec-15](spec-15-worker-pool-roles.md)。本规格中「全局」指一个 `LlmScheduler` 实例内的所有端点。

## 1. 调度器实例

- `daemon/scheduler.mjs` 导出 `class LlmScheduler`；进程内建**两个实例**（`index.mjs` 创建）：翻译调度器（翻译管线/工作区）与 Agent 调度器（助手会话 + 术语管线），两者并发门/冷却/RPM **互相独立**。两个实例都装载**同一份「全部启用端点」**，本次用哪个端点由调用方传 `workerId` 决定（spec-15 §4）。
- 构造参数：`{ engine, store, log, options }`；options：
  - `maxInFlight`（默认 **1**）：全局同刻最多在途请求数；
  - `rpm`（默认 0 = 不限）：每分钟派发上限（对全池）；
  - `transportRetries`（默认 3）：传输层重试次数；
  - `cooldownSteps`（默认 `[15000, 30000, 60000]`，毫秒）：单 key 连续失败的冷却阶梯；
  - `timeoutMs`（默认 300000）：交给请求路径 `_request`；
  - `maxPromptChars`（默认 12000）：提示词估算超限告警阈值（见 §6）；
  - `strictPrompt`（默认 false）：超限时是否直接失败。
- `setWorkers(workers)` 热替换已启用端点，按 id 保留仍存在的端点的冷却状态。`setOptions` 与 `setWorkers` 均立即检查等待队列。
- `call(messages, { signal, tools, toolChoice, workerId, workerIds, purpose, usageKey })` 返回实际端点和规范化结果。固定端点排队期间被移除时明确失败。`testWorker` 可单独探测池外或停用的端点，仍受并发与 RPM 约束。
- `stats()` 提供 `waiting`、`inFlightNow`、`maxObservedInFlight`、`maxInFlight`、`auto`、请求与重试计数、`byWorker` 和 `lastError`。用量另按 §7 取回。

## 2. 派发队列

1. 按到达顺序检查每项的目标集合、取消状态、冷却、RPM、重试时间、全局并发和 `threshold.concurrencyLimit`。同端点按序派发，一个端点阻塞时其它端点仍可发送。端点并发上限 0 表示仅受全局上限约束，旧 `worker.concurrency` 仅保存。
2. OAuth 准备不占在途名额。准备完成后重新检查所有条件，失败直接结束，取消或移除后的迟到结果丢弃。首次 401 可以刷新一次，第二次 POST 重新排队。
3. 选定端点后同步增加全局及端点在途计数并启动请求。完成时先更新冷却及自动档，再各释放一次。排队取消直接移除，在途取消等传输实际结束后释放。
4. `maxInFlight=0` 开自动档，起步 4，限流或过载时减半，最低 1。默认每 10 次成功上调 1，最高 16。降限不打断在途请求，等实际在途低于新上限才补发。两个实例选择同一端点时，实际并发峰值可以相加。

## 3. 接口池与冷却（key 池）

1. 指定 `workerId` 时只等该端点。`__pool__` 或未点名时按顺序轮转，传入非空 `workerIds` 时只在该子池内选择可用端点。
2. 单 worker 失败（429/503/超时/网络错误）按 `cooldownSteps` 阶梯冷却：第 1 次失败 15s、第 2 次 30s、第 3 次及以后 60s；成功清零阶梯与冷却。
3. 全部冷却时按最早可用时刻唤醒，再重新计算。迟到的成功响应不能解除其它在途请求刚设下的冷却。
4. 一个 worker 的 401/402/404 等「非限流业务错误」不计入阶梯冷却（记 failures，不冷却）。
5. 每个端点的多行 API Key 在该端点内轮换，冷却和限额仍以端点 id 为单位。

## 4. 上游限流（Retry-After）与传输重试

1. 同端点重试等待取上游 `retryAfterMs` 与 1000ms 的最大值，上限 300s，还要满足冷却和 RPM。允许轮转时，可直接选另一个就绪端点。最多重试 `transportRetries` 次。
2. 重试等待发生在**许可之外**（不占在途额度）；重试计数入 `stats().transportRetries`。
3. Responses 流损坏或缺全局终态时返回 `stream_incomplete`，按传输错误重试。耗尽后标 `retryExhausted`，翻译层直接结束该段。明确拒译、截断及永久错误不消耗传输重试。翻译仅对拒译、截断或持续缺行按 spec-14 §3.6 拆分。
4. 单 worker 场景（Gemini 单 key）：限流等待同样生效，不会立刻重锤上游。

## 5. RPM 节流

- 全局 `rpm` 与端点 `threshold.rpmLimit` 各自从上次实际调用 `_callFetch` 或 `acpService.complete` 起算 `ceil(60000 / rpm)` 毫秒，0 不限。取两个时间与冷却、重试时间中的最晚值。
- 等待期间不预订时隙、不占并发、不计传输超时。队列只为最早可达时间设一次唤醒，醒来重新检查，延迟唤醒不会集中补发。探测、传输重试和 OAuth 重发也更新派发时间。

## 6. 上下文预算（测量 + 告警 + 可选严格）

- `estimateTokens(messages)`：CJK 字符 ≈ 1 token，ASCII ≈ 0.25 token 的启发式（零依赖，不引 tokenizer）；`call` 前估算提示词 token 数与字符数。
- 估算字符数 > `maxPromptChars`：记警告一次（`log.log`），`stats` 计数；`strictPrompt=true` 时直接返回 `{ok:false, error:'prompt-too-long'}`，不发请求。
- **不静默裁剪内容**：裁剪策略（限注入术语条数、截断核实样本等）由各调用方自建提示词时保证；引擎内提示词只做测量与告警（油猴侧零改动承诺）。

## 7. 用量记账

- `purpose` 决定输出上限。`agent`、`summary`、`title` 优先取 `agent.maxOutputTokens`。其余用途直接从 `threshold.outputTokenLimit` 开始。0 依次回落到下一项、调度器 `maxTokens` 和协议默认值。OAuth 与 ACP 仅使用协议允许的字段。
- 用量优先取响应中的 `usage`，缺失时估算。翻译和术语按 `runId`，试译按本次操作，主对话、摘要和标题按单次调用分配独立 `usageKey`。收尾时只取回自己的 `takeUsage(key)`，避免交错完成时清空别人的统计。
- 落库：`usage(bookKey, runId, requests, promptTokens, completionTokens, at)`（新增表；无 runId 时记 0）。
- `/status` 附带最近 run 的用量汇总；CLI `status` 显示累计。

## 8. 控制面接线

- `server.mjs`：`/run` 改为**单队列**（FIFO，串行执行；同一时刻最多一个 runBook 在跑），返回 `{ok, queued, id}`；新增 `GET /runs?id=`（队列项状态：queued/running/done/failed/error）；`/status` 含队列快照与 `scheduler.stats()`。
- 每次 run 的选项（level/concurrency/maxChapters 等）以**参数**传入 runBook，不再改写共享 `pipeline.options`（消除并发变异）。
- `/settings` 保存端点后重新解析选择并热更新两个调度器。`/auth` 只同步站点凭据。

## 9. 刻意差异（与 LG）

- 不实现 key 的 draining/probing 全状态机（只保留 ready/cooling 两态 + 阶梯冷却）。
- 不引入 tokenizer，只做启发式估算。

## 10. 等价验证

- `daemon/daemon-test.mjs` 在真实发送边界记录峰值及时间。全局 5、端点上限 1/2/0 时峰值为 1/2/5，300 RPM 相邻发送至少相隔 200ms。覆盖自动档、热更新、排队与在途取消、OAuth 准备及重发、子池故障转移、交错用量和输出回落。
- `daemon/translate-test.mjs` 验证断流耗尽后工作区失败、换端点重试只交付完整译文。协议和会话边界由 `protocol-test.mjs`、`agent-test.mjs` 覆盖。
