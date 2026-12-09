# spec-15 — 端点池与用途选择（单池 · 翻译/Agent 各选一个端点 · 工作区覆盖）

状态：**已实施**（v0.8.0-alpha.3，与 spec-14 同一未发布批次；端点选择为后续修订）

上游 `auto-novel` 的 GPT-pipeline 工作区是「**一个池 + 每个翻译器带 `protocol`/`profile`/`concurrency`**」。daemon 早期是「翻译池 + 可选助手池」两套增删改，随后合并为单池，但用每行的「用途」下拉（翻译/Agent/两者）决定流向。本修订把语义再收敛一层：

- **端点池只负责保存配置**，不再有每行的用途下拉；
- **翻译设置、Agent 设置各有一个端点下拉，必须选一个**；
- **GPT 工作区运行控制有一个端点下拉**，默认跟随翻译设置，只覆盖工作区队列；
- **术语提取/审核跟随 Agent 端点**。

实现落在 `daemon/worker-pool.mjs`（数据模型与选择解析）、`daemon/llm-protocol.mjs`（协议）、`daemon/scheduler.mjs`（统一请求路径）。

---

## 1. 数据模型

```js
config.workers             = [{ id, model, endpoint, key, concurrency, profile: { id, values } }]  // 唯一事实源
config.workerOff           = { [id]: true }        // 停用：不进入下拉与调度池，UI 灰显

config.llm.workerId        = 'id'                  // 翻译端点；空/失效 = 第一个启用端点
config.agent.llm.workerId  = 'id'                  // Agent/术语端点；空/失效 = 第一个启用端点
config.workspace.workerId  = 'id' | ''             // 工作区覆盖；空 = 跟随翻译设置
```

- **`id` 就是站点的「显示名称」**，也是停用表与三个选择键的关联键。卡片标题显示它而不是 model。
- `concurrency`：整数 1–100，**只存不生效**。真实并发由 `llm.maxInFlight` / `agent.llm.maxInFlight` 两个全局并发门决定（UI 与文档均注明）。
- `profile`：沿用站点的 `GptPipelineWorker.profile` 形状 `{ id, values }`。`id` 为 6 档之一，`values` 存该档露出的字段；值写 `__default__` 或空 = 不发这个参数（对齐站点 `stripDefault`）。
- `config.agent.workers` **废弃**（spec-14 之前的历史键），只有启动迁移会读一次。
- `config.workerRoles`（`{id: 'translate'|'agent'|'both'}`）是**遗留键**：保留在 DB 里以兼容旧配置，但**不再读、不再写、不参与任何过滤**。新的选择语义完全由上面三个 `workerId` 表达。

### 1.1 为什么是「严格单端点」

选中端点 429/冷却时，调度器会**等它恢复**（按现有冷却阶梯），不会自动切到其它端点。这是明确取舍：用户要的是「翻译只用这个模型、Agent 只用那个模型」，自动漂移会让成本与行为不可预测。需要换端点时改下拉，保存即生效。

### 1.2 接口格式表

| profile.id | 协议 | 行内下拉 | 默认端点 | 注入的请求参数 |
|---|---|---|---|---|
| `''`（默认） | openai-completions | **思考参数格式**（auto/openai/deepseek/zai/qwen/qwen-chat-template/openrouter/together/doubao/gemini/none）+ 思考强度（8 档） | `https://api.deepseek.com` | 按格式自动识别或显式指定，见 §3.4 |
| `deepseek` | openai-completions | 思考强度 `none/low/high/max` | 同上 | `none`→`{thinking:{type:'disabled'}}`；否则 `{thinking:{type:'enabled'},reasoning_effort}` |
| `openai` | openai-completions | 思考强度（8 档） | 同上 | `{reasoning_effort}` |
| `gemini` | openai-completions | 思考强度 `low/medium/high` | `https://generativelanguage.googleapis.com/v1beta/openai` | 原样透传 values |
| `openai-responses` | openai-responses | 思考强度（8 档） | 同 DeepSeek | `{reasoning:{effort}}` |
| `anthropic` | anthropic-messages | 思考强度 `low…max` | `https://api.deepseek.com/anthropic` | `{thinking:{type:'adaptive'},output_config:{effort}}` |

默认档是 daemon 自己的多模型兼容层：站点只发 `{id:'',values:{}}` 时行为不变（不发任何思考参数）；本地选了强度才按格式注入。站点推送的 6 档 profile 语义与上游完全一致。

默认端点与站点 `GptPipelineWorkerModal.vue` 一致：只有 gemini 与 anthropic 有特例，其余都是 DeepSeek。

`normalizeProfile` 会**丢弃该档未声明的字段值**与未知 profile id（退回默认档），所以手改配置塞不进非法值。

## 2. 选择解析（`daemon/worker-pool.mjs`）

纯函数，启动装配、控制面、CLI 共用：

```js
poolEnabled(workers, off)                 // 归一化 + 过滤停用 → [{id, model, endpoint, key, concurrency, profile}]
resolveWorkerId(workers, off, ...candidates)
resolveSelections({ workers, off, llm, agentLlm, workspace })
poolSummary(workers, off)                 // { total, enabled, off }
```

`resolveWorkerId` 的规则只有三条：

1. 按候选顺序返回第一个**存在且未停用**的 id；
2. 候选都不可用 → 返回第一个启用端点；
3. 池为空 → 返回 `''`。

`resolveSelections` 在此之上解析三处选择：

```js
{
  translate,          // llm.workerId 有效值，否则第一个启用端点
  agent,              // agent.llm.workerId 有效值，否则第一个启用端点
  workspace,          // 实际生效的工作区端点（覆盖值或 translate）
  workspaceOverride,  // 有效覆盖值；空串 = 跟随
}
```

- 翻译与 Agent 是**两个独立选择**，可以相同也可以不同；没有「两者」概念。
- 工作区覆盖值失效（端点被删/停用）→ 自动清空为「跟随翻译设置」。
- 启动时 `daemon/index.mjs#applySelections()` 与每次设置/同步写入后都会调用同一套解析并**落库**，保证配置里不会留下死 id。
- CLI `status` 用 `poolSummary` 打印总数/启用/停用，并列出当前翻译/Agent/工作区选择。

### 2.1 一次性迁移

`worker-pool.mjs#migratePool`，由 `daemon/index.mjs` 在启动时执行一次，`config.poolMigrated` 守卫（手工删掉该键可重跑）：

1. 旧 `config.workers` 原样保留（端点/模型/key/接口格式都在）。
2. 旧 `config.agent.workers` 里**不在翻译池**的 id → 追加进池。
3. `workerOff` 置 `{}`（迁移前没有这个概念）。
4. 清空 `config.agent.workers`，写 `poolMigrated=true`，日志打印迁移后总数。
5. **不再写 `workerRoles`**；旧库里已有的 `workerRoles` 原样留在 DB 中（惰性）。

迁移完成后由 `applySelections()` 写入三个 `workerId` 默认值（第一个启用端点），工作区保持跟随。

## 3. 三协议（`daemon/llm-protocol.mjs`）

**内部消息一律是 OpenAI 中立形状** `{role, content, tool_calls, tool_call_id}`；协议差异只在出网那一刻由 `buildRequest` 转换、回来时由 `parseResponse` 归一。因此 `agent-tools.toolSchemas`、`agent-session.buildMessages`、`agent-llm.trimToBudget`、`agent-loop`、`estimateTokens` **全部零改动**。

### 3.1 端点归一化（对齐上游 `pi-ai-api.ts#normalizeEndpoint`）

- openai 两协议：去尾 `/`；剥掉尾部 `/chat/completions` 或 `/responses`；**只有路径为空才补 `/v1`，非空路径不补**（`https://gw/openai` → `/openai/chat/completions`）。
- anthropic：先剥 `/(v1/)?messages$` 再剥尾部 `/v1`——**必须剥**，否则拼成 `/v1/v1/messages`。
- 最终 URL：`{base}/chat/completions` | `{base}/responses` | `{base}/v1/messages`。
- 端点自带的查询串留在最后（`?toolcall=…`；不保留会拼成 `base?query/chat/completions`）。

### 3.2 请求头（对齐 `pi-ai-fetch.ts`）

- 两协议 OpenAI：`authorization: Bearer`。
- anthropic：`x-api-key` + `anthropic-version: 2023-06-01`。
- **不发** `user-agent` / `x-stainless-*`（SDK 元数据，网关 CORS 会直接拒）。
- **openrouter.ai 特例**：protocol=anthropic-messages 且 host 精确等于 `openrouter.ai` 时改用 `authorization: Bearer`，删掉 `x-api-key`/`anthropic-version`。

### 3.3 请求体

|  | chat/completions | responses | anthropic-messages |
|---|---|---|---|
| 消息字段 | `messages[]` | `input[]` | `messages[]` |
| system | `messages[0].role='system'` | `input[0].role='system'` | **顶层 `system:[{type:'text'}]`**，从消息里摘出 |
| user content | 字符串 | `[{type:'input_text',text}]` | 字符串 |
| tools | `{type:'function',function:{…}}`（嵌套） | **扁平** `{type:'function',name,…}` | **无 type** `{name,…,input_schema}` |
| assistant 带工具 | `content:null` + `tool_calls[]` | `input` 里追加 `{type:'function_call',call_id,…}` | `content:[{type:'tool_use',id,name,input}]` |
| 工具结果回填 | `{role:'tool',tool_call_id,…}` | `{type:'function_call_output',call_id,output}` | `{role:'user',content:[{type:'tool_result',tool_use_id,content}]}` |
| token 上限 | `max_tokens` / `max_completion_tokens`（o 系列、api.openai.com 用后者） | `max_output_tokens`（**下限 16**） | `max_tokens` **必填**（缺省 16384） |
| 常量 | — | `store:false` | — |

- profile 参数**顶层浅合并**进 body（与站点 `onPayload` 一致）。
- anthropic 开思考时**不发** `temperature`（与上游同）。
- anthropic 要求 user/assistant 严格交替：`toAnthropicMessages` 会合并同角色连续消息（`tool_result` 也算 user）。
- qwen3 且未开思考 → 往最后一条 user 追加 `/no_think`（沿用引擎既有做法）。

### 3.4 思考参数兼容（默认档，`detectThinkingFormat` / `thinkingParams`）

默认档显式选了 `thinking_format`（非 `auto`）就强制该格式；否则按**端点 host 优先、模型名兜底**识别：

| 信号 | 格式 |
|---|---|
| host `deepseek.com` / `moonshot.ai|cn` / `xiaomimimo.com` | `deepseek` |
| host `z.ai` / `bigmodel.cn` | `zai` |
| host `openrouter.ai` | `openrouter` |
| host `together.ai|xyz` | `together` |
| model `qwen3` / `glm` / `deepseek` / `doubao` / `kimi|moonshot` / `gemini` / `grok` | 对应格式 |
| 其余 | `openai` |

线上形状（`effort` 为空 / `__default__` = 什么都不发；`none` = 显式关闭）：

| format | 开启/强度 | 关闭 |
|---|---|---|
| `openai` | `reasoning_effort:<effort>` | `reasoning_effort:'none'` |
| `deepseek` | `thinking:{type:'enabled'}` + `reasoning_effort`（minimal→low、medium→high、xhigh→max） | `thinking:{type:'disabled'}` |
| `zai` | `thinking:{type:'enabled',clear_thinking:false}`；仅 high/max/xhigh 再发 `reasoning_effort`（xhigh→max） | `thinking:{type:'disabled'}` |
| `qwen` | `enable_thinking:true` | `enable_thinking:false` |
| `qwen-chat-template` | `chat_template_kwargs:{enable_thinking:true,preserve_thinking:true}` | 同结构 `false` |
| `openrouter` | `reasoning:{effort}`（xhigh/max→high） | `reasoning:{effort:'none'}` |
| `together` | `reasoning:{enabled:true}` | `reasoning:{enabled:false}` |
| `doubao` | `reasoning_effort`（none→minimal；xhigh/max→high） | `reasoning_effort:'minimal'` |
| `gemini` | `reasoning_effort`（minimal→low；xhigh/max→high） | `reasoning_effort:'none'` |
| `none` | 不发 | 不发 |

qwen3 的提示词兜底与强度联动：显式非 `none` 强度 → **不追加** `/no_think`（避免和 `enable_thinking` 冲突）；默认档/显式 `none`/格式 `none` → 继续追加。`gpt-5` 与 o 系列一样用 `max_completion_tokens`。

### 3.5 think 框解析（`splitThink`）

- 识别 ` thinking` / `<thinking>` / `<reasoning>` / `<analysis>`（开标签可带属性、大小写不敏感）、`[THINK]` / `[THINKING]`、`<|thinking|>`；
- 完整块**可出现在正文任意位置**，全部移除并把内容并入 `reasoning`，块外文本原样保留；
- 未闭合的开标签：从标签到结尾都算思考，正文截断为标签之前（空正文会按行数校验失败重试，不会把思考当译文）；
- `parseResponse` **无条件**剥标签（不再要求 `reasoning` 字段非空），并与结构化 reasoning 合并。

响应字段回落：
- completions：`reasoning_content` → `reasoning` → `reasoning_text` → `thinking` → `reasoning_details`（只取可见 text/summary，不碰加密签名）；`content` 支持数组；`choices[0].text` 兜底。
- responses：`summary[].text` + `content[].reasoning_text`；顶层 `output_text` 兜底。
- anthropic：`thinking` + `redacted_thinking`（占位 `[Reasoning redacted]`）。

### 3.6 响应解析

统一出口 `{ content, reasoning, toolCalls:[{id,name,args,argsRaw}], finishReason, usage, truncated }`：

- completions：`choices[0].message.content` / `.reasoning_content` / `.tool_calls[].function`；`usage.prompt_tokens|completion_tokens`；`finish_reason==='length'` → 截断。
- responses：扫 `output[]` 的 `message`(→`output_text`) / `reasoning`(→`summary[].text`) / `function_call`(→`call_id` 关联)；`usage.input_tokens|output_tokens`；`status==='incomplete' && reason==='max_output_tokens'` → 截断。
- anthropic：扫 `content[]` 的 `text` / `thinking` / `tool_use`（`input` 对象 → `argsRaw=JSON.stringify(input)`）；`usage.input_tokens|output_tokens`；`stop_reason==='max_tokens'` → 截断。
- `toolCalls[].argsRaw` 是**原始 JSON 串**；`agent-llm` 再走一次宽容解析（代码围栏/单引号/尾逗号都能救）。

### 3.7 非流式

三协议都用**非流式**请求（沿用 daemon 现状），不引入 SSE 解析器。截断按各协议自己的 stop 语义识别并记在 `truncated`，**不当作失败**（与改动前行为一致）。上游站点走流式，那是它自己的选择。

## 4. 调度器与管线

`scheduler.mjs` 删掉了 `_ensureRequester` / `_chatUrl` / `_callToolChat`（原先是两份重复的 URL 拼接 + 认证 + 错误解析），`_callOnce` 统一走 `_request` → `buildRequest` + `parseResponse`。全局并发门、冷却阶梯、RPM、传输层重试、自动伸缩、`stats()` 语义**全部不变**。

关键约定：

- **两个调度器实例都拿到「全部启用端点」**（`poolEnabled`），不是只拿选中项。是否使用某个端点由每次调用的 `workerId` 决定，这样工作区覆盖不需要临时改全局池。
- `call(messages, {workerId})`：点名要某个 worker（跳过轮转，仍过冷却/并发门/重试）。
- `testWorker(worker, messages)`：工作区「测试」用；**允许传池外/停用的 worker**。
- `stats().byWorker[id]` 增加 `lastAt` / `lastProtocol`。

调用点的端点解析顺序：

| 调用点 | 解析 |
|---|---|
| 普通翻译 / 工作区任务 | `options.workerId`（仅工作区覆盖非空时传入）→ `config.llm.workerId` → 第一个启用端点 |
| 术语提取/核实 | `config.agent.llm.workerId` → 第一个启用端点 |
| Agent 会话 | 每次 `chat` 现读 `getWorkerId()`（即 Agent 选择）→ 第一个启用端点 |

- `translate-pipeline.mjs` 在 `runBook` 开头解析一次，整本沿用；每段 `scheduler.call(..., { workerId })`。工作区覆盖值不可用时按上表回退并打一条 `[llm] 工作区端点 … 不可用` 日志。
- `glossary-pipeline.mjs` 的 `callLLM` 与 `verifyEntries.call` 都传 Agent 端点。
- `agent-llm.mjs#createAgentLlm({ getWorkerId })` 每次 `chat` 现读，返回值仍带实际使用的 `workerId`。
- **自定义/测试调度器兜底**：管线解析出的 id 如果不在当前 `scheduler.workers` 里（测试常传只有 `mock` 的调度器），回退到该调度器的第一个 worker，避免「翻译器不在池里」。
- `workspace-runner.mjs` 的 `DEFAULT_CONFIG` / `setConfig` / `state().config` 都带 `workerId`；只有非空覆盖才把 `options.workerId` 传给 `runBook`，空值自然跟随翻译设置。

`scheduler.mjs` 本身不需要知道选择逻辑——它只认 `workerId`。

## 5. 控制面

- `GET /settings`：`workers` 项含 `concurrency/profile/off`（key 掩码）**与 per-worker 统计**（`stats`：翻译/Agent 两组请求数、失败数、最近使用时刻、协议）；新增 `selection: { translate, agent, workspace, workspaceOverride }`（解析后的生效值）；`workerProfiles`（6 档接口格式表 + 默认端点 + 默认档的思考字段）；`agent.workers` 不再下发。
- `POST /settings`：
  - `workers` 整池保存 → `mergeSavedWorkers`：key 留空或仍是掩码 = 按 id 沿用明文；`concurrency/profile` 一并保存。**请求带了 `profile`（含默认档 `{id:''}`）就用请求值**，没带才沿用旧值——默认档 id 是空串，不能拿真假判断。
  - `workerOff`：**随 `workers` 整池保存时以本次提交为准**（每行 true/false 全量），避免「重新勾选启用后旧停用项残留」；只提交 `workerOff`（工作区页单卡开关）时按 id 增量合并。
  - `llm.workerId` / `agent.llm.workerId` 正常合并保存；`schedulerOptionsFrom` 只挑调度器认识的键，不会把 `workerId` 灌进调度器。
  - 请求末尾统一 `sanitizeSelections()`：选中 id 不存在/被停用 → 翻译/Agent 落到第一个启用端点；工作区无效则清空为「跟随」；写回配置。
  - 删除 `workerRoles` 的读写（收到该字段也忽略，不再落库）。
- `POST /auth`：仍是站点清单全量覆盖（端点/model/key/concurrency 以站点为准），但：
  - 同一 profile id 时 `profile.values` **按 key 合并**（站点新值优先）——站点默认档不带 `reasoning_effort`/`thinking_format`，全量替换会抹掉本地思考设置；站点显式发 `__default__` 仍能清空。
  - `off` 按 id 沿用（daemon 独有概念）；新 id 默认启用。
  - 合并后 `applyPool()` + `sanitizeSelections()`：当前选中的 id 被删/停用 → 自动回落到第一个启用端点。
- `GET /workspace`：响应含 `pool`（掩码 key + 协议 + 停用 + per-worker 统计，**不含 role**）与顶层 `selection`；端点卡片的**渲染**已移到设置页（§6.1），`pool` 仅供 `#ws-worker` 下拉与测试接口使用。
- `POST /workspace/config`：接受 `workerId`；空 = 跟随；非空必须是**启用端点**，否则 400 `端点不在池里：<id>`；保存后同样 sanitize。
- `POST /workspace/test-worker {id}`：用 `findWorker` 查全量池，停用/池外也能测；入池的用翻译调度器，池外/停用用助手调度器兜底。

**`agentPoolExplicit` 已删除**（原来在 `server.mjs` 与 `index.mjs` 各有一份重复实现），「助手池显式/跟随」这套概念整体消失。

## 6. UI

### 6.1 设置页「端点池」

**这里是端点管理的唯一入口**（原 GPT 工作区页的只读端点折叠卡已删除，spec-14 §6）。

- 标题与文案统一叫**端点**（不再叫翻译器）：`端点池（每行一个端点 / 模型 / Key；保存后立即生效）`。
- **批量添加**：模型（每行一个）× Key（每行一个）笛卡尔积 → 逐个生成卡片；重名自动加 ` (2)` 后缀。校验文案沿用站点：「API端点不合法 / 请至少输入一个模型 / 存在重复的模型名 / 请至少输入一个 Key / 存在重复的 Key」。**生成后自动逐个直发一次测试**（内联测，不要求先保存），卡片测试行显示各自结果，批量提示汇报「测试通过 N / 总数」。
- **卡片**：标题行（显示名称 + 启用勾选 + 改名 + 测试 + 删）／字段行（接口格式 → 该档露出的参数 → 并发 → 端点 → 模型 → key → 保持端点）。**没有用途下拉**。默认档会多出「思考参数（格式）」与「思考强度」两个下拉；格式行的 `auto` 按端点/模型名识别（§3.4）。
- **角色徽标**：按三处选择解析出该端点的实际用途，显示 `翻译 + Agent` / `翻译端点` / `Agent 端点` / `工作区端点` / `未使用`。
- **统计行**：`协议 <protocol> · 翻译 <成功/失败/请求数> · Agent <成功/失败/请求数>`，数据来自 `GET /settings` 的 `workers`（含 `poolForWorkspace()` 的 per-worker 统计）。
- **改名按钮**：`POST /settings/rename-worker {from,to}`——服务端原子迁移 `workers[].id`、`workerOff` 键与三处选择键（`llm.workerId` / `agent.llm.workerId` / `workspace.workerId`+`secondaryWorkerId`），成功后重载整池；重名 409、不存在 404。`POOL_DIRTY` 时先拒绝（改名会重载整池，不能冲掉未保存编辑）。id 是全链路关联键，**不支持在卡片里直接编辑**（保存合并按 id 对位）。
- **测试按钮**：每张卡一个「测试」，已保存端点调 `POST /workspace/test-worker {id}`；**未保存的新卡片**（含「＋ 空端点」与批量生成）把当前表单值作为内联 `worker` 对象直测（`POST /workspace/test-worker {worker}`，服务端不查池），结果**显示在卡片内**（通过/失败 + 错误信息 + 延迟），不只走 toast；停用或池外的端点也能测。
- `preserveEndpoint` 语义对齐站点：**手工指定过端点就默认勾上**，勾上时切接口格式不改端点；取消勾选则重置为该档默认端点。
- 空池**不放占位卡**（会被误当成一个端点保存），只给一行提示。
- 所有控件靠 `data-f` 认身份，**不用 `children` 下标**（原实现用 `row.children[0..2]`，加控件必然串位）。
- 保存 `POST /settings { workers, workerOff }`，每一行都提交 `true/false`；提示「端点池已保存并生效」。
- **未保存保护**：卡片增删改会置 `POOL_DIRTY` 标志；切到设置页时若标志为真则**不重绘**端点池（避免丢掉正在编辑的内容）；保存后清除标志。标志为假时才用 `/settings` 的最新数据重绘。
- 凭据摘要：`端点池 N 个（启用 x / 停用 y）· 翻译：<id> · Agent：<id>`。

### 6.2 设置页「翻译设置」与「Agent 设置」

两个区块顶部各有一个端点下拉：

- `#llm-worker`（翻译设置）保存到 `llm.workerId`；
- `#ag-worker`（Agent 设置）保存到 `agent.llm.workerId`；
- 选项 = 池内所有**启用**端点，文本 `id（model）`；**没有「自动轮转」选项**；
- 池空时只有「（端点池为空）」并禁用；
- 当前值失效时 UI 显示第一个启用端点（与服务端解析一致），保存即落库。

### 6.3 GPT 工作区页

- **运行控制**顶部：`工作区端点 <select id="ws-worker">`，选项 = 「跟随翻译设置（当前：<生效翻译端点>）」+ 所有启用端点。改动即 `POST /workspace/config { workerId }`，toast「下一个工作区任务生效」。轮询只在选项签名变化时重建，避免 1.5s 刷新打断下拉。
- 旁边一个「**端点池（设置）→**」按钮（`#ws-pool-manage`），切到设置页端点池——端点的**编辑/启停/测试/统计**全部在设置页完成（§6.1），工作区页**不再渲染只读端点卡片**。
- 运行控制里另有「**账号续期：未配置/已配置 →**」链接（`#ws-auth-link`），跳到设置页「站点与凭据 → 账号自动续期」（spec-18 §7）。

## 7. 油猴侧

本轮**未改动**油猴脚本的端点语义；以下为 spec-15 首批实施时的既有约定：

- `readWorkspaceGptWorkers` 透传 `concurrency` 与 `profile`：站点配好的接口格式与思考参数不该在同步时丢。
- **引擎段只支持 openai-completions**：浏览器直连 Anthropic 类端点会被 CORS 拦（上游要靠 `anthropic-dangerous-direct-browser-access`），daemon 走 `daemon/proxy.mjs` 没这个问题。
- 油猴队列工具栏的「运行翻译器 ▾」是**浏览器端自己的队列**，与 daemon 的三个端点下拉互不影响。

## 8. 不变量

1. `config.workers` 是端点清单的唯一事实源；`off` 与三个 `workerId` 永远按 id 关联，id 变了等于换了一个新端点。
2. key 明文只在本机：所有读接口一律掩码，保存时空值按 id 沿用。
3. `concurrency` 永远不参与调度——并发只由两个全局并发门决定。
4. 内部消息形状是 OpenAI 中立的；任何协议细节都不许渗进 `agent-*` / `estimateTokens`。
5. `UI_HTML` 是模板字面量：内嵌 JS 里写正则 `\/` 会被吃掉变除法（`/^https?:\/\//i` → 除法，页面静默半残），一律用 `startsWith` 之类；换行写 `'\\n'` 或 `String.fromCharCode(10)`。
6. 默认档的思考参数只在**显式选了强度**时发送；站点推送 `profile:{id:'',values:{}}` 时行为与旧版逐字相同。
7. think 框剥离只影响 `content`；`reasoning` 永远不参与行数校验、段缓存键与重试判定。
8. 「必须选一个」：翻译/Agent 选择为空或失效时落到第一个启用端点，**不做全池轮转**；工作区空值跟随翻译设置。
9. `workerRoles` 是遗留键：不读、不写、不迁移角色；任何新代码都不许再依赖它。
10. 端点管理**只有设置页一个入口**：工作区页只做「选择」，不再渲染只读端点卡片，也不提供启停/测试。

## 9. 测试

| 套件 | 覆盖 |
|---|---|
| `daemon/protocol-test.mjs`（78） | 端点归一化 ×3 协议 ×4 输入形态、查询串保留、请求头 ×3 + openrouter 特例、请求体 ×3（system 位置 / tools 三形状 / 工具回填三形状 / 角色合并 / max_tokens 必填 / store:false）、profile 参数注入 ×5 + `__default__` 剥离、**默认档 10 种思考格式 + 自动识别矩阵 + 值收敛 + qwen3 `/no_think` 联动**、**think 框多标签/属性/多块/未闭合**、**reasoning 字段回落**、响应解析 ×3 |
| `daemon/pool-test.mjs`（34） | 归一化与字段裁剪、`poolEnabled`、`resolveWorkerId` 矩阵（命中/停用/缺失/空池/候选顺序）、`resolveSelections`、`poolSummary`、迁移不再产生 roles、`/auth` 合并保留停用、保存合并（含整表 `workerOff` 重新启用、掩码 key 继承、默认档思考字段、未带 profile 沿用旧值）、`findWorker` |
| `daemon/daemon-test.mjs`（182） | key 合并、默认选择 = 第一个启用端点、翻译/Agent 选择经真实 mock 请求验证使用对应 key、停用选中端点后自动回落并落库、`/auth` 按 id 保留停用与选择、整池保存重新启用、三协议翻译请求、三协议 Agent 工具往返、**默认档各家思考参数经真实 mock 发出**、**think 框剥离/reasoning 回落**、`/workspace` 的 pool/selection、`/workspace/config` 覆盖校验、`/workspace/test-worker`、**`/settings` 下发端点统计**、`/ui` 端点池与两个下拉断言、**`/ui` 无 `ws-pool-fold`、有 `ws-pool-manage` 与端点测试入口** |
| `daemon/translate-test.mjs`（35） | 分段/缓存/上下文/选择端点后的调用路径（含自定义调度器兜底） |
| `daemon/quality-test.mjs`（38） | 质检/处理链/提示词/术语 IO/LG 对齐等纯函数 |
| `tools/.e2e-pool-gui.js`（24） | 端点池标题、无用途下拉、翻译/Agent 两个下拉、批量添加与接口格式联动、选择保存与回读、摘要文案、默认档思考字段、整池保存保留选择、空池清空选择 |
| `tools/.e2e-workspace-gui.js`（45） | 队列/镜像/控制面、`#ws-worker` 渲染与持久化、**工作区页不再有只读端点卡**、**设置页端点卡的角色徽标/统计/测试按钮**、队列分页/签名跳过/↑↓/拖拽/筛选/清空、账号块与工作区入口 |

`mock-llm/server.mjs` 相应加了 `/v1/responses` 与 `/v1/messages` 两条路由：进来时把请求体归一成 `messages` 让老逻辑复用，出应答时按协议转回各自形状（含 `function_call` / `tool_use` 两种工具响应）。
