# spec-15　端点池、模型协议与用途选择

端点池由控制台统一维护。普通翻译和 Agent 各选一个端点，术语提取与核实跟随 Agent。GPT 工作区按通道设置固定端点或显式轮转。选择解析见 `worker-pool.mjs`，请求形态和模型限制见 `llm-protocol.mjs`，派发见 [spec-06](spec-06-llm-scheduler.md)。

## 1. 数据模型

```js
config.workers             = [{ id, model, endpoint, key, concurrency, profile: { id, values }, authType, presetId, threshold, generation, request, agent }]
config.workerOff           = { [id]: true }        // 停用：不进入下拉与调度池，UI 灰显

config.llm.workerId        = 'id'                  // 翻译端点；空/失效 = 第一个启用端点
config.agent.llm.workerId  = 'id'                  // Agent/术语端点；空/失效 = 第一个启用端点
config.workspace.lanes     = [{ workerId, workerIds }] // 见 spec-14 §3.4
```

- `id` 是显示名，也是停用表、用途和通道的关联键。`workspace.workerId` 与 `secondaryWorkerId` 兼容前两条通道的选择。
- 旧 `concurrency` 只存储。实际并发同时受本调度器 `maxInFlight` 和端点 `threshold.concurrencyLimit` 限制。
- `profile` 采用 `{id,values}`。空值和 `__default__` 省略参数。`threshold`、`generation`、`request`、`agent` 分别保存任务限制、采样、自定义请求和会话配置。
- `config.agent.workers` **废弃**（spec-14 之前的历史键），只有启动迁移会读一次。
- `config.workerRoles` 是遗留键，保留在旧库中。用途由翻译、Agent 各自的 `workerId` 和工作区通道配置决定。

### 1.1 固定与轮转

固定模式遇到限流只等所选端点，等待中该端点被移除则失败。工作区显式选 `__pool__` 后可在启用池内轮转，非空 `workerIds` 限定候选范围。固定端点不可在多个通道重复选用，轮转通道可以共享池。

### 1.2 接口格式表

| profile.id | 协议 | 行内下拉 | 默认端点 | 注入的请求参数 |
|---|---|---|---|---|
| `''`（默认） | openai-completions | **思考参数格式**（auto/openai/deepseek/zai/qwen/qwen-chat-template/openrouter/together/doubao/gemini/none）+ 思考强度（8 档） | `https://api.deepseek.com` | 按格式自动识别或显式指定，见 §3.4 |
| `deepseek` | openai-completions | 思考强度 `none/low/high/max` | 同上 | `none`→`{thinking:{type:'disabled'}}`；否则 `{thinking:{type:'enabled'},reasoning_effort}` |
| `openai` | openai-completions | 思考强度（8 档） | 同上 | `{reasoning_effort}` |
| `gemini` | openai-completions | 思考强度 `low/medium/high` | `https://generativelanguage.googleapis.com/v1beta/openai` | 原样透传 values |
| `openai-responses` | openai-responses | 思考强度（8 档） | 同 DeepSeek | `{reasoning:{effort}}` |
| `anthropic` | anthropic-messages | 思考强度 `low…max` | `https://api.deepseek.com/anthropic` | `{thinking:{type:'adaptive'},output_config:{effort}}` |
| `google-native` | google-generative-ai | 按具体型号选择数值预算或强度 | `https://generativelanguage.googleapis.com/v1beta` | `generationConfig.thinkingConfig` |
| `antigravity-acp` | antigravity-acp | `low/medium/high` | 本机 CLI | 调用 `acpService.complete` |

默认档仅在选择强度时注入思考参数。`normalizeProfile` 按接口格式保留已声明字段，未知格式退回默认档。表中档位还要按实际型号收窄，规则见 §3.8。

## 2. 选择解析（`daemon/worker-pool.mjs`）

纯函数，启动装配、控制面、CLI 共用：

```js
poolEnabled(workers, off)                 // 归一化并过滤停用项，保留完整端点配置
resolveWorkerId(workers, off, ...candidates)
resolveSelections({ workers, off, llm, agentLlm, workspace })
poolSummary(workers, off)                 // { total, enabled, off }
```

`resolveWorkerId` 的规则只有三条：

1. 按候选顺序返回第一个**存在且未停用**的 id；
2. 候选都不可用 → 返回第一个启用端点；
3. 池为空 → 返回 `''`。

`resolveSelections` 返回翻译、Agent 及工作区首通道的兼容选择。各通道及子池的配置另见 spec-14 §3.4。

```js
{
  translate,          // llm.workerId 有效值，否则第一个启用端点
  agent,              // agent.llm.workerId 有效值，否则第一个启用端点
  workspace,          // 首通道的覆盖值或 translate
  workspaceOverride,  // 固定端点、__pool__ 或空串（跟随翻译）
}
```

- 翻译与 Agent 是**两个独立选择**，可以相同也可以不同；没有「两者」概念。
- 首通道的兼容覆盖值失效时回到「跟随翻译设置」。额外通道留空时禁用。
- 启动时 `daemon/index.mjs#applySelections()` 与保存设置后 `sanitizeSelections()` 均按上述规则校正并保存选择。
- CLI `status` 用 `poolSummary` 打印总数/启用/停用，并列出当前翻译/Agent/工作区选择。

### 2.1 一次性迁移

`worker-pool.mjs#migratePool`，由 `daemon/index.mjs` 在启动时执行一次，`config.poolMigrated` 守卫（手工删掉该键可重跑）：

1. 旧 `config.workers` 原样保留（端点/模型/key/接口格式都在）。
2. 旧 `config.agent.workers` 里**不在翻译池**的 id → 追加进池。
3. `workerOff` 置 `{}`（迁移前没有这个概念）。
4. 清空 `config.agent.workers`，写 `poolMigrated=true`，日志打印迁移后总数。
5. **不再写 `workerRoles`**；旧库里已有的 `workerRoles` 原样留在 DB 中（惰性）。

迁移完成后由 `applySelections()` 保留有效选择。缺省时翻译与 Agent 选第一个启用端点，工作区首通道跟随翻译。

## 3. 请求与响应（`daemon/llm-protocol.mjs`）

内部消息用 `{role,content,tool_calls,tool_call_id}`。工具调用保存 `{id,name,args,argsRaw}`，归一化兼容旧 `function.name/arguments` 历史。转换过程复制要修改的消息，Qwen3 的 `/no_think` 只属于本次出站请求。Google 原始工具回放数据单独保存，见 §3.9。

### 3.1 端点归一化（对齐上游 `pi-ai-api.ts#normalizeEndpoint`）

- openai 两协议：去尾 `/`；剥掉尾部 `/chat/completions` 或 `/responses`；**只有路径为空才补 `/v1`，非空路径不补**（`https://gw/openai` → `/openai/chat/completions`）。
- anthropic：先剥 `/(v1/)?messages$` 再剥尾部 `/v1`——**必须剥**，否则拼成 `/v1/v1/messages`。
- Google 原生格式去除模型后缀，缺版本路径时补 `/v1beta`，请求 `{base}/models/{model}:generateContent`。ACP 通过本地服务调用。
- OpenAI 与 Anthropic 的最终 URL 为`{base}/chat/completions` | `{base}/responses` | `{base}/v1/messages`。
- 端点自带的查询串留在最后（`?toolcall=…`；不保留会拼成 `base?query/chat/completions`）。

### 3.2 请求头（对齐 `pi-ai-fetch.ts`）

- Google 原生使用 `x-goog-api-key`。
- 两协议 OpenAI：`authorization: Bearer`。
- anthropic：`x-api-key` + `anthropic-version: 2023-06-01`。
- 默认不添加 `User-Agent` 和 `x-stainless-*`。`https://opencode.ai/inference/*` 会补 `User-Agent` 与 `x-opencode-session`，同一端点配置的会话标识保持稳定。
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
- Google 原生使用 `systemInstruction`、有序 `contents[].parts` 及 `generationConfig`。ChatGPT OAuth 专用转换见 §6.1。

### 3.4 思考参数兼容（默认档，`detectThinkingFormat` / `thinkingParams`）

默认档显式选了 `thinking_format`（非 `auto`）就强制该格式；否则按**端点 host 优先、模型名兜底**识别：

| 信号 | 格式 |
|---|---|
| host `deepseek.com` / `moonshot.ai` / `moonshot.cn` / `xiaomimimo.com` | `deepseek` |
| host `z.ai` / `bigmodel.cn` | `zai` |
| host `openrouter.ai` | `openrouter` |
| host `together.ai` / `together.xyz` | `together` |
| model `qwen3` / `glm` / `deepseek` / `doubao` / `kimi` / `moonshot` / `gemini` / `grok` | 依次为 `qwen` / `zai` / `deepseek` / `doubao` / `deepseek` / `deepseek` / `gemini` / `openai` |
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

- 识别 `<think>` / `<thinking>` / `<reasoning>` / `<analysis>`（开标签可带属性、大小写不敏感）、`[THINK]` / `[THINKING]`、`<|thinking|>`。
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
- Google 原生从 `candidates` 提取文字、工具和结束原因，按 `usageMetadata` 计量。工具调用额外保留内部 `replay`。
- Responses 在协议层严格校验整批工具。其它协议的完整响应仍支持 Agent 层的参数兼容解析。

### 3.7 Responses 完整性

- 合并 `extraBody` 后只允许 Responses 开启 HTTP 流，OAuth 强制开启。其它 HTTP 协议强开流在发送前报配置错误，意外收到 SSE 报 `protocol_mismatch`。两种错误均不重试。
- SSE 必须收到一致的 `response.completed`。非空最终快照优先，只交付一次。空快照要求每个已开始的输出有完整、可对应的局部结束数据。单靠增量、局部 `.done`、`[DONE]` 或 EOF 都不能确认完成。坏帧、矛盾终态和损坏工具按 `stream_incomplete` 处理。
- 每个工具有非空名称、唯一 `call_id` 和可解析为对象的 JSON 参数。一项损坏即丢弃整批。`{}` 是有效的空参数对象。
- 明确拒译优先于长度判定，拒译增量即使丢尾也保留拒译信号。`max_output_tokens` 视为截断。失败、取消、未知未完成和矛盾状态都不交付半成品，非流式 JSON 同样检查。传输预算耗尽标 `retryExhausted`。

### 3.8 型号规则

`GET /settings` 返回的 `modelRules` 与最终请求校验共用 `MODEL_RULES`。保存前校验合并后的端点池，单次测试也检查最终请求体。

- 官方地址的 `preset-openai` 使用 `gpt-5-mini` 和 `minimal`，历史预设的旧默认 `none` 在生效时转换并在弹窗提示。精确命中表中型号时，按协议校验 `reasoning_effort` 或 `reasoning.effort`。不支持采样的档位移除隐式 `temperature`、`top_p`，显式配置或自定义请求冲突时报出字段名。同名第三方网关沿用自己的配置。
- Google 原生 2.5 Flash 预算为 0–24576，Pro 为 128–32768，均支持留空使用默认、`-1` 动态。旧文字强度无精确换算时回到默认并提示。0 仅用于支持关闭的型号。
- 3 Pro 支持 `low/high`，3.1 Pro 增加 `medium`，规则表中的 Flash 型号还允许 `minimal`（最低强度）。`thinkingBudget` 与 `thinkingLevel` 不能混发。未知型号默认不生成思考配置，OpenAI 兼容的 `gemini` 与 ACP 保持各自格式。

### 3.9 Google 工具回放

每个带工具的助手消息用可空 `agent_messages.replayJson` 保存一份有序 `parts` 及来源。构造请求时检查协议、规范化地址、模型、工具名、参数、ID 和回执顺序。原始文字和 `thoughtSignature` 保留在原位置。`functionResponse` 按调用顺序带回服务端 ID，无服务端 ID 时不发送本地关联 ID。

严格签名模型遇到不完整的旧轮次时用文字说明，当前轮缺必需的签名或回执则返回 `invalid_replay`。跨协议只使用中立消息。默认消息查询、界面快照、事件、摘要及诊断均排除原始回放字段。

## 4. 调度器与管线

翻译与 Agent 调度器共享启用端点清单，分别计算全局及端点并发、RPM 和冷却。`testWorker` 可探测停用端点，同样受调度限制。按 `purpose` 选输出预算，按 `usageKey` 分开回收。派发时序见 [spec-06](spec-06-llm-scheduler.md)。

| 调用点 | 生效端点 |
|---|---|
| 普通翻译 | 翻译选择，失效时回落到第一个启用端点 |
| 工作区任务、指定段试译 | 每次运行确定固定端点或轮转范围。首通道留空跟随翻译，额外通道留空禁用 |
| 术语提取与核实 | Agent 选择，使用任务输出上限 |
| Agent 主对话、摘要和标题 | 每步按生效端点做预算检查并点名请求，优先使用 Agent 输出上限 |

## 5. 控制面

- `GET /settings` 返回掩码端点、`selection`、`workspaceLanes`、`workerProfiles` 和 `modelRules`。`workers[].agent` 保存会话配置，`workers[].translate` 和 `workers[].agentStats` 分别给出两套统计。
- `POST /settings`：
  - `workers` 整池保存 → `mergeSavedWorkers`：key 留空或仍是掩码 = 按 id 沿用明文；`concurrency/profile` 一并保存。**请求带了 `profile`（含默认档 `{id:''}`）就用请求值**，没带才沿用旧值——默认档 id 是空串，不能拿真假判断。
  - `workerOff`：**随 `workers` 整池保存时以本次提交为准**（每行 true/false 全量），避免「重新勾选启用后旧停用项残留」；只提交 `workerOff`时按 id 增量合并。
  - `llm.workerId` / `agent.llm.workerId` 正常合并保存；`schedulerOptionsFrom` 只挑调度器认识的键，不会把 `workerId` 灌进调度器。
  - 请求末尾统一 `sanitizeSelections()`：选中 id 不存在/被停用 → 翻译/Agent 落到第一个启用端点；工作区无效则清空为「跟随」；写回配置。
  - 删除 `workerRoles` 的读写（收到该字段也忽略，不再落库）。
- `POST /auth`：**不再覆盖端点池**（2026-12 起任何 `workers` 数组一律忽略）。历史语义（保留作演进记录）：曾按站点清单全量覆盖端点/model/key/concurrency，并按 id 合并 `profile.values`、沿用 `workerOff`、合并后 `applyPool()` + `sanitizeSelections()`。现行端点池唯一写入口是 `POST /settings`。
- `GET /workspace` 返回 `pool`（掩码 key、协议、停用状态和端点统计）与顶层 `selection`。工作区按通道显示选择，端点管理见 §6.1。
- `POST /workspace/config` 接受 `lanes` 或 `laneUpdate`，校验启用状态和固定端点去重。`llmAdjusted` 报告翻译固定并发上限的自动调整，见 spec-14 §3.4。
- `POST /workspace/test-worker` 可按 `id` 探测已保存的模型或直接传 `worker` 测试草稿。启用端点走翻译调度器，池外或停用端点由 Agent 调度器兜底。

## 6. UI

### 6.1 设置页「端点池」

**这里是端点管理的唯一入口**（原 GPT 工作区页的只读端点折叠卡已删除，spec-14 §6）。

- 端点列表使用 `POOL_ITEMS` 管理草稿。新增、复制、编辑、重置预设后可测试当前草稿或保存整个端点池。复制为新条目时使用独立身份。
- 在 Responses 弹窗切换 OAuth 时，`effectiveEndpoint()` 统一返回 `https://api.openai.com/v1`，覆盖「保持端点」。同次编辑切回 API Key 恢复原地址。预览、模型目录、探测、提交和保存使用同一地址。OAuth 载荷不带普通 Key 或继承标志，服务端校验地址和保留头，强制 `store:false`、`stream:true` 并过滤不支持的字段。
- **角色徽标**按翻译、Agent 和各通道的固定端点解析。通道显示 `翻译区N`，多重用途用 ` + ` 连接。无通道命中时按 `workspaceOverride` 补充 `工作区端点`。轮转池内的端点不因此获得通道徽标。
- **胶囊左键菜单**：点击端点胶囊打开浮动菜单，除「设为翻译端点 / 设为 Agent 端点」外新增「设为翻译区1 / 设为翻译区2」——直接 `POST /workspace/config { laneUpdate: { index: 0|1, workerId } }` 写入 GPT 工作区两条 lane（「翻译区」即工作区端点）。当前占用项禁用并标「当前」，未保存项标「先保存」、停用项标「已停用」并禁用；成功后同步 `POOL_LANES` / `POOL_SEL` / 下拉与胶囊徽标，`llmAdjusted` 时 toast 提示并发上限已调整。
- **统计行**：`协议 <protocol> · 翻译 <成功/失败/请求数> · Agent <成功/失败/请求数>`，数据来自 `GET /settings` 的 `workers`（含 `poolForWorkspace()` 的 per-worker 统计）。
- 改名走 `POST /settings/rename-worker {from,to}`，同步更新停用表、用途、通道和子池引用。保存 `POST /settings {workers,workerOff}` 后重读配置。
- 快捷切换角色或通道只更新选择、下拉和徽标。必要的整池重载按已保存的 `id` 重新绑定弹窗，`_uid` 只标识草稿。目标消失时保留输入并提示冲突，禁止将修改写到其它端点。迟到结果不得覆盖新弹窗。
- `POOL_DIRTY` 保护其它未保存条目。密钥复制仅限回环控制台的 `POST /settings/worker-key`，明文只进剪贴板。
- 凭据摘要：`端点池 N 个（启用 x / 停用 y）· 翻译：<id> · Agent：<id>`。

### 6.2 设置页「翻译设置」与「Agent 设置」

两个区块顶部各有一个端点下拉：

- `#llm-worker`（翻译设置）保存到 `llm.workerId`；
- `#ag-worker`（Agent 设置）保存到 `agent.llm.workerId`；
- 选项 = 池内所有**启用**端点，文本 `id（model）`；**没有「自动轮转」选项**；
- 池空时只有「（端点池为空）」并禁用；
- 当前值失效时 UI 显示第一个启用端点（与服务端解析一致），保存即落库。

### 6.3 GPT 工作区页

- 运行控制按通道显示启用端点和轮转选项，主通道可跟随翻译设置。更改对下一任务生效。
- 旁边一个「**端点池（设置）→**」按钮（`#ws-pool-manage`），切到设置页端点池——端点的**编辑/启停/测试/统计**全部在设置页完成（§6.1），工作区页**不再渲染只读端点卡片**。
- 运行控制里另有「**账号续期：未配置/已配置 →**」链接（`#ws-auth-link`），跳到设置页「站点与凭据 → 账号自动续期」（spec-18 §7）。

## 7. 油猴侧

浏览器端自行维护站点翻译器。向 daemon 同步凭据时只带 `token`、`origin`、`auto`，详见 spec-11。

- **引擎段只支持 openai-completions**：浏览器直连 Anthropic 类端点会被 CORS 拦（上游要靠 `anthropic-dangerous-direct-browser-access`），daemon 走 `daemon/proxy.mjs` 没这个问题。
- 油猴队列工具栏的「运行翻译器 ▾」只作用于浏览器端队列，与 daemon 的端点选择互不影响。

## 8. 不变量

1. 以 `config.workers` 为清单，停用表、角色与通道按 id 关联。
2. 设置查询只传掩码，API Key 留空按保存的 id 沿用。
3. 调度使用 `maxInFlight` 与 `threshold.concurrencyLimit`，限额按调度器实例计算。
4. 中立消息和专用回放数据分开保存，协议格式由 `llm-protocol.mjs` 转换。
5. 控制台改动后验证整页脚本解析和交互。
6. 思考参数按有效协议和型号处理，最终请求合并后再校验。
7. think 框剥离只影响 `content`；`reasoning` 永远不参与行数校验、段缓存键与重试判定。
8. 「必须选一个」：翻译/Agent 选择为空或失效时落到第一个启用端点，**不做全池轮转**；工作区空值跟随翻译设置。
9. `workerRoles` 是遗留键：不读、不写、不迁移角色；任何新代码都不许再依赖它。
10. 端点管理**只有设置页一个入口**：工作区页只做「选择」，不再渲染只读端点卡片，也不提供启停/测试。

## 9. 测试

| 套件 | 覆盖 |
|---|---|
| `daemon/protocol-test.mjs`、`daemon/pool-test.mjs` | 请求体、响应终态、型号矩阵、预设与保存重载、旧配置及第三方兼容 |
| `daemon/agent-test.mjs`、`daemon/daemon-test.mjs` | 工具回放、预算、端点选择、交错用量、并发与实际派发、配置拒绝时零发送 |
| `daemon/chatgpt-oauth-test.mjs`、`daemon/acp-test.mjs` | OAuth 替身与本机 ACP 路径 |
| `tools/.e2e-pool-gui.js`、`tools/.e2e-workspace-gui.js` | 切换、编辑、冲突、迟到结果、保存重开、徽标及通道 |

`mock-llm/server.mjs` 相应加了 `/v1/responses` 与 `/v1/messages` 两条路由：进来时把请求体归一成 `messages` 让老逻辑复用，出应答时按协议转回各自形状（含 `function_call` / `tool_use` 两种工具响应）。
