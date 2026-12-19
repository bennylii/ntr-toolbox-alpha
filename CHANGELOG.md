# Changelog

All notable changes 按版本记录；版本号跟随油猴脚本 `@version`。

## 未发布（user.js + daemon v0.8.0-alpha.26）

### 新增（助手待发送队列）

- 助手回复或等待审批时可继续发送消息。同一会话按顺序逐轮处理，输入框上方能查看和取消待发消息。刷新页面或切换会话后队列保留。停止、失败或重启服务后，点「继续发送」可从剩余的第一条接着发。

### 新增（助手上下文压缩与网络自动重发）

- 助手输入 `/compact` 可手动压缩上下文：已结束的旧轮次并入摘要，保留最近消息，不删除时间线；运行中拒绝执行。历史太短、没有旧轮次或摘要失败会说明原因。
- 模型请求遇到网络波动、429/5xx、超时等可恢复失败时自动按指数退避重发，默认首次 5 秒、封顶 300 秒、次数不限；设置页可调整或关闭，等待中可用 `/stop` 中断。内容过滤、截断、凭据等确定性错误不重发。

### 修复（架构审阅的 20 项问题）

**升级前请先备份数据库和同级 `logs/`**。首次用新版运行 `status` 也可能迁移日志。使用过 Responses 流式翻译的项目，请按[升级与历史译文复核](daemon/README.md#升级与历史译文复核)检查旧译文。各批次的复现条件和验证结果见[修复记录](docs/alpha-26-repair-plan.md#实施结果与验证边界)。

- **响应完整性**。Responses 流必须有一致的完成事件。断流按传输预算重试，耗尽后该段失败。残句不会进入段缓存或上传，损坏的工具批次整批停止。其它 HTTP 协议显式开流会在发送前提示。段缓存升级为 `v2:`，保留旧行和完成进度。可按书和时段查候选章，在工作区指定起始段试译后人工复核。
- **请求调度**。全局和单端点并发在派发时一起扣减，RPM 按实际发送间隔计算。令牌准备不占请求名额，重发、重试和探测重新排队。翻译与 Agent 各自限流，术语任务使用任务输出上限。并行请求的用量分开记录。
- **助手会话**。Google 工具回放保留原始顺序、签名和服务端 ID。切换协议时隔离专用数据，Qwen3 不再改写原文。中断时补齐工具回执，数据变更后只允许重读受影响的范围。对话、摘要和标题按最终请求预留输出空间，重启恢复保存的助手参数。最新指令和工具组仍超限时保留原文并提示所需窗口。
- **翻译与队列**。已有章节失败后再遇内存超限也会停当前通道。补发和二分时保留原译整行相同的合法缩写。生产队列停止生成站点写回操作，首次启动服务后将遗留操作退役并保存原状态、载荷和时间。
- **日志**。按完整数据库路径隔离任务和前端日志。旧目录有歧义时保留原件并提示，迁移中断后可重试。日志详情从末尾分块读取，空闲轮询不读任务日志文件。
- **模型与控制台**。修正 OpenAI 官方 `gpt-5-mini` 预设和采样参数，按 Gemini 型号校验思考预算或强度。OAuth 预览、测试、保存统一使用官方地址。快捷切换用途时保留草稿，整池刷新后按已保存 ID 关联弹窗，目标消失时提示冲突。
- **用户脚本**。面板版本与脚本头一致，开发版生成前校验版本。手动、自动和控制台请求共用同页在途推送，服务端确认成功后才更新指纹。失败时允许用相同凭据重试。

### 修复（助手：历史工具调用丢失工具名 → read_skill/list_skills 死循环）

- 现象：live 会话 `d067c85b`（318 条消息）连续 **101 次 `read_skill(agent-charter)` + 53 次 `list_skills`**，24/100 步上限反复触发；模型一直停在「加载技能」，从未进入术语任务。
- 根因：`daemon/agent-session.mjs` 的 `buildMessages` 把历史 assistant 工具调用写成了 **OpenAI 线上形状** `{type:'function', function:{name,arguments}}`，而 `daemon/llm-protocol.mjs` 的三协议转换只读内部中立形状 `{id,name,args,argsRaw}`。发请求时工具名变成空串、参数变成 `{}`（用 live 会话前 8 条消息复跑，wire request 实测 `function.name:""` / `function.arguments:"{}"`）；模型看到自己调用了一个「无名工具」，于是不断重试同一个技能。
- 修复：`buildMessages` 改为输出中立形状；`llm-protocol.buildRequest` 在边界统一归一化 `tool_calls`（兼容旧 OpenAI 线上形状，防止其它调用方再踩）；`DEFAULT_AGENT_SYSTEM` 明确「同一会话内 agent-charter 只需成功加载一次」。
- 测试：`agent-test` **56/0**（新增 `buildMessages → buildRequest` 工具名/参数不丢失回归）、`protocol-test` **91/0**（新增旧形状兼容）、`daemon-test` **242/0**。修复后用同一 live 会话历史复跑，4 个工具调用均恢复为 `read_skill` + `{"name":"agent-charter"}`。

### 新增（助手：运行中的会话显示转圈）

- 侧栏会话行的运行中指示由静态小方块改为**旋转圆环**（`.sess-run` + `@keyframes nta-spin`），当前会话标题前也显示同款小转圈（`#agent-runspin`，随 `AGENT.running` 显隐）；`prefers-reduced-motion` 下保留圆环但停止旋转。
- 运行状态实时化（此前侧栏 `running` 只在打开助手页/切换标签时由 `/agent/config` 刷新，发消息后不亮）：快照是权威值，活动事件（`user_message`/`assistant_message`/`tool_result`/`step`/`doing`/`decision`/`question`）即时点亮、`turn_end` 熄灭；`agentSend` 在 `/agent/message` 返回后立即置位——既有会话再次运行也会亮（不只是新建会话）。`agentMarkRunning` 仅在状态变化时重渲染侧栏，事件流刷新不会整表重建。
- 测试：headless Chrome + 慢速假 LLM 实测两轮（新建会话 / 既有会话）：运行中 `.sess-run` 与 `#agent-runspin` 的 `animation-name` 均为 `nta-spin`，结束后两者都消失；`.e2e-agent-session-ops` **16/16**、`/ui` 内联脚本解析通过。

### 新增（助手：会话标题自动生成）

- 背景：新建会话的标题只是占位（`agent` / 首条消息切片 / 「新会话」），会话一多侧栏全是无意义名字；手动重命名又容易忘。
- 存储（`daemon/store.mjs`）：`agent_sessions` 新增 `titleAuto`（`1` = 标题仍是占位、可在首轮结束后自动生成一次；`0` = 固定/用户命名）。旧库启动补列时把 `''` / `'agent'` / `'新会话'` 升级为 `titleAuto=1`（只升级明显占位的历史会话）；`createAgentSession` / `touchAgentSession` 支持该字段。
- 生成（`daemon/agent-session.mjs` `generateTitle`）：仅当 `titleAuto=1` 时用**第一条用户消息**请求模型起短标题（`TITLE_SYSTEM`，≤20 汉字；`cleanAgentTitle` 去引号/书名号/首尾标点、限长 30），成功写库并置 `titleAuto=0`；模型失败或空标题则保留占位、下轮重试。生成期间用户手动改名（已被置 0）不会覆盖。
- 触发（`daemon/agent-loop.mjs`）：首轮成功收尾（无工具调用的最终答复）后异步生成，不阻塞返回；成功后 `emit({type:'title'})`，SSE 推给控制台。`/agent/message` 自动建会话、CLI `agent` 新建会话、控制台三个建会话入口均带 `autoTitle`；`/agent/session/rename` 置 `titleAuto=0`。
- 前端（`daemon/ui/agent.js`）：SSE 收到 `title` 立即更新顶栏会话名与侧栏会话行；轮询回落路径在 snapshot 标题变化时同样刷新；`/new [标题]` 显式给标题时不自动改名。
- 测试：`agent-test` **55/0**（新增 generateTitle 清洗/titleAuto=0 不调用、runTurn 首轮结束发 `title` 事件 3 条）；`daemon-test` **242/0**（新增 1 条 HTTP：autoTitle 会话自动生成标题 + `title` 事件重放 + 重命名后不再覆盖）；`quality-test` **38/0**；`.e2e-agent-ui-mention` **13/13**、`.e2e-agent-session-ops` **16/16**。临时 daemon + headless Chrome 实测：建 autoTitle 会话发首条消息后，顶栏 `#agent-title` 与侧栏会话行都自动变为生成标题。mock 对「会话标题生成器」请求不再覆盖 `stats.lastSystem`（后台标题请求会干扰依赖该字段的助手 e2e）。

### 新增（控制台项目页：一键刷新文件名 / 单本「获取标题」）

- 背景：很多书只登记未跑过翻译，`books.title` 一直为空；侧栏「当前项目」与顶栏切换器用 `title || key` 兜底，于是一大批书直接显示成 `web:provider/id` 这种像地址的 key（live 库 1708 本里约 1229 本无标题）。之前只有跑翻译/术语管线时才会顺带写入站点书名。
- 接口（`daemon/server.mjs`）：`POST /books {action:'refresh-titles', keys:[...], offset?, limit?}`——按「书 key 快照 + offset/limit 分页」拉站点元数据补标题（`titleZh||titleJp||title`），有界并发 4、单批 ≤200；用快照+offset 推进，避免「站点也没标题的书」被反复重选空转；遇到 401 立即停批并回 `needAuth:true`；返回 `{total, checked, updated, unchanged, failed, nextOffset, done, errors}`。单本 = `keys:[key]`。
- 前端（`daemon/ui/books.js` + `layout.html`）：项目页工具栏新增「一键刷新文件名」按钮 + 进度（对当前所有「无标题」书分批刷，每批后刷新列表显示进度，凭据失效即停并提示）；每张无标题卡片在操作区多一个「获取标题」按钮，只刷该本。标题补上后卡片不再显示 key、单卡按钮自动消失（摘要签名含标题，变化即重建 head）。
- 测试：临时 daemon + mock 8790 实测 `refresh-titles` 分页（limit=2，3 批把 3/6 本补成「mock 测试书」）、单本路径、`keys:[]`→400；headless Chrome 实测「一键刷新文件名」与单卡「获取标题」按钮均把地址替换为书名、单卡按钮随之消失。`daemon-test` **241/0**（新增 1 条）、`quality-test` **38/0**。

### 新增（助手界面：书籍名可点击打开站点页面）

- 布局（`daemon/ui/layout.html` + `styles.css`）：助手页顶部原来同时挤着「状态行 + 技能/系统指令/停止」，宽屏也会折成两行。现把顶部收敛为**单行**（＋新会话 / 自动批准写入 / 会话标题 / 绑定徽标 / 重命名 / 删除），把状态行与「技能 / 系统指令 / 停止」移到输入框上方的**底栏工具栏**（`.composer-toolbar`，宽度对齐 `--col`，状态过长省略号；≤700px 顶部仍自动换行）。
- 会话范围（`daemon/ui/agent.js` `renderAgentSessions`）：侧栏「项目 / 会话」**只铺当前项目（`PROJECT`）+ 未绑定（通用）**的会话，其他项目不再显示（项目多时列表不再被无关会话塞满）；当前打开会话所属项目始终保留，避免切到别的项目的会话后它从列表消失；计数改为「匹配 / 当前范围内」。切换顶部当前项目会立即重新过滤；打开会话导致所属项目变化时也会重渲染侧栏。

- 助手页里显示书籍名的地方现在都能点开对应站点页面（新标签 `target=_blank` + `rel=noopener noreferrer`）：顶栏「绑定：<书名>」徽标（`#agent-book-badge`）、状态行「项目 <书名>」（`#agent-status`），以及侧栏会话分组标题（`.sess-group`）。「通用会话」（未绑定书）保持纯文本不可点。
- 链接生成（`daemon/ui/agent.js` 的 `agentBookSiteUrl(key)`，纯前端）：复用 `/status` 每本书已带的 `kind/providerId/novelId/origin`——`web:<p>/<id>→/novel/<p>/<id>`、`wenku:<id>→/wenku/<id>`；origin 取书自带 origin，**回环/私网/mock 一律回退 `https://n.novelia.cc`**（与 `workspace-runner` 的 `pickSiteOrigin` 同口径，避免把用户指到 127.0.0.1）。无标题书的标签回退成 key，但链接仍按 providerId/novelId 正常生成。不新增 `/status` 字段（不加轮询负载）。
- 测试：临时 daemon 播种 4 本书（真实 origin / mock origin / 文库 / 空标题）+ 5 个会话，headless Chrome 实测——web/文库/空标题/通用 四种会话的徽标、状态行、分组标题 href 全部正确；mock origin 的 `http://127.0.0.1:8790` 正确回退为 `https://n.novelia.cc/novel/mock/m1`；通用会话无 `<a>`。`daemon-test` **241/0**（`/ui` 守卫新增「包含 agentBookSiteUrl + agent-book-link」断言）、`quality-test` **38/0**。

### 修复（控制台「项目」页：项目过多时打开/展开卡死）

- 背景：live 库有 **1708 个项目**。原 `renderBooks()` 每次 `refresh()` 都为全部项目各建一张 `.proj-card`（innerHTML 解析 + 每张约 6 个事件监听），并 `table.innerHTML=''` 整表重建；`renderProjectSelect()` / `renderJobs()` 每次 refresh 还各重建 1708 个 `<option>`。打开项目页或任何会触发 `refresh()` 的操作（含展开后的应用/恢复）都会一次性铺 2.5 万+ DOM 节点、绑上万监听，主线程长时间阻塞 → 表现为「卡死」。`/status` 另有 N+1：对每本书各跑一次 `listProgress` 只取条数（1708 次查询）。
- 渲染（`daemon/ui/books.js`）：项目列表改为**窗口化渲染**——默认只渲染前 `BOOKS_RENDER_PAGE`（60）张卡片，不足靠「显示更多」按钮按页加载；顶部新增搜索框 `#books-query`（标题 / key，大小写不敏感，150ms 防抖）+ 计数 `#books-count`。渲染改为**增量对账**：仅创建窗口内的新卡片、按 `bookSummarySig` 签名判断是否需要替换 head（签名未变不重解析、保留已展开的 `.proj-detail`），窗口外的卡片连同 LG 定时器一并销毁；用渲染序号丢弃并发渲染的旧结果。
- 选择器缓存（`daemon/ui/core.js` / `jobs-status.js`）：`renderProjectSelect()` 与 `renderJobs()` 的 `job-book` 选项按「书籍列表 + 当前项目」签名缓存，列表不变时不再重写上千 `<option>`。
- 服务端（`daemon/store.mjs` + `server.mjs`）：新增 `progressCountsByBook()`（一次 `GROUP BY`），`/status` 用它替代逐书 `listProgress().length`。
- 测试：用 1708 本（各 30 章）临时库 + headless Chrome 实测——完整渲染 108ms/25,620 节点 → **7ms/900 节点**；现有卡片重渲染 147ms → **4ms**；连续 3 次 `refresh()` 1,716ms → **183ms**；展开详情 422ms → **19ms**（搜索、显示更多、展开详情、进度/规则/警告/章节表均正常）。服务端 `/status` 的进度统计 247ms → **19ms（13×）**。`quality-test` **38/0**、`daemon-test` **240/0**（含 `/ui` 内联脚本解析守卫）。
- 说明：默认只显示前 60 个项目，可在搜索框按标题 / key 过滤，或点「显示更多」翻页；「共 N 个项目 · 当前显示前 M」实时反映总量与匹配数。

### 新增（端点池：胶囊菜单「设为翻译区1 / 设为翻译区2」）

- 交互（`daemon/ui/pool.js`）：设置页端点胶囊左键菜单新增「设为翻译区1」「设为翻译区2」，直接把该端点写入 GPT 工作区两条 lane（`POST /workspace/config { laneUpdate: { index: 0|1, workerId } }`，即工作区端点 1/2）；与既有角色项一致，当前占用的通道项禁用并标「当前」，未保存项 / 停用项标「先保存 / 已停用」并禁用；成功后同步设置页下拉、胶囊徽标与工作区状态，toast 标明「翻译区N（工作区端点 N）」，启用第二条通道触发 `llmAdjusted` 时同时提示并发上限已调整。
- 接口（`daemon/server.mjs`）：`GET /settings` 新增 `workspaceLanes`（工作区各通道当前 `workerId`，通道设为 `__pool__` 时带 `workerIds`），不改动既有 `selection` 形状；前端 `POOL_LANES` 随 `loadSettings` 同步（`skipPool` 时也更新）。
- 角色徽标（`formatWorkerRoles`）：显式分配到工作区通道的端点显示 `翻译区1` / `翻译区2`（单一角色不加「端点」后缀），无 lane 命中时才按原 `workspaceOverride` 显示 `工作区`；`__pool__` 不显示 lane 徽标；多角色沿用 ` + ` 连接。
- 测试：`daemon-test` **240/0**（`/settings.workspaceLanes` 随 `secondaryWorkerId` 保存更新）；`tools/.e2e-pool-gui.js` **78/78**（菜单含两项、点击落库工作区 lane 0/1 并更新胶囊徽标、重开菜单当前项禁用、未保存副本两项禁用且提示先保存，并还原 lane 与 `maxInFlight`）；`workspace-test` 73/0。
- 文档：spec-15 §5/§6.1/§9、`daemon/README.md`、`docs/architecture.md` 同步。

### 新增（控制台：侧栏「项目 / 会话」搜索）

- 交互（`daemon/ui/layout.html` + `styles.css` + `agent.js`）：侧栏「项目 / 会话」标题下新增搜索框（`#side-sessions-query`），按会话标题、项目标题、`bookKey` 实时过滤会话行（大小写不敏感）；有过滤时计数显示「匹配 / 总数」，无匹配显示「无匹配会话」，Esc 清空；折叠侧栏时搜索框随之隐藏；窄屏（侧栏整体隐藏）与移动端会话下拉不受影响（仍为全量列表）。
- 验证：`daemon/ui.mjs` 组装的单 `<script>` 内联脚本 `new Function` 解析通过、`/ui` 冒烟 HTTP 200 且含搜索框。

### 新增（控制台：前端日志模式 DevTools + 落盘 daemon）

- 背景：前端（`daemon/ui/*`）原先零日志、零错误捕获，agent 轨迹或渲染/性能问题发生时全在浏览器里悄悄发生，daemon 侧看不到，难以定位。
- 采集（`daemon/ui/diag.js`，随控制台页内联；**无页面面板**）：开关开启后把关键事件打到浏览器 DevTools 控制台并批量上报 daemon。类别：`console.error/warn/info`、`window.onerror` / `unhandledrejection`、`fetch` 失败与慢请求（>2s）、SSE 连接/重连/错误与每条 agent 事件（debug 级）、性能（`longtask`>50ms、内存采样）。按「最低级别」过滤；环形缓冲上限 400 条，800ms 批量 flush（失败 5s 退避、页面隐藏/卸载时 `keepalive` 补发，不递归记录 `/ui-log` 自身）。
- `POST /ui-log` 向当前库的 `ui/ui-YYYYMMDD.ndjson` 追加日志，每次最多 500 条，服务端补 `at`。`GET /ui-log` 可列出、下载或查看最近记录，`POST /ui-log {action:'clear'}` 清空。生产库使用 `daemon/logs/ui/`，其它文件库使用同级 `logs/by-db/<数据库标识>/ui/`，启动清理 3 天前文件。
- 设置页（`daemon/ui/layout.html` 本地服务 → 前端日志）：启用开关、最低级别、网络/SSE/性能三类开关（存 localStorage，不写 daemon 设置）、刷新/下载/清空按钮、目录与文件大小展示。
- 验证：UI 内联脚本 `new Function` 解析通过；临时 daemon 冒烟 `POST /ui-log`（count=2，非对象条目跳过、空 entries 400）/ `GET list|download|read` / `clear` 全通、`/ui` 200 含区块。

### 变更（GPT 工作区：旧任务日志搬磁盘 + 追加写 + 定期清理）

- 背景：旧实现把每个任务的日志数组整体塞在 `workspace_jobs.logJson`，运行中每来一条日志（`pushLog`）就 `updateWorkspaceJob({logs})` 整段重写最近 1000 条 JSON——写放大严重（1100 条日志 ≈ 逐条重写几十万行 JSON），且旧日志永久占着 SQLite（live 库 1715 行 / 87630 条 / 约 22MB，单任务最多 1000 条，更早日志被截掉）。
- 每个任务的日志追加到 `workspace/<task-sha1>.ndjson`。`daemon.db` 沿用同级 `logs/`，其它文件库使用同级 `logs/by-db/<数据库标识>/`，标识为含扩展名的规范化完整路径的 SHA-256。内存库各用独立临时目录。`logCount` 记录总条数，超过 1000 也保留。列表元数据查询不读取文件，详情默认取最近 1000 条。
- 旧库迁移：启动时 `#migrateLegacyLogs()` 分小批（每批 50 行）把现有 `logJson` 搬到 NDJSON、清空 `logJson` 并写入准确 `logCount`，记录 `store.lastLogMigration = {rows, logs}`，serve 启动日志打印迁移统计；迁移一次性，二次启动不重复。
- 运行期零写放大（`workspace-runner.mjs`）：`pushLog` 只 `appendWorkspaceLogs` 追加文件 + 更新内存里的 `activeLogs` 条目（最近 120 条 tail + 实时总数），**不再逐条 UPDATE SQLite**；任务收尾（`finally`）一次性 `setWorkspaceLogCount` 写回总数并清缓存。没有 `appendWorkspaceLogs` 的旧测试桩回退旧 logs 补丁路径。
- 读路径：`state()` 默认（`logs=active`）对运行中任务用内存 tail/总数，无内存条目回退读文件尾 120 条；`logs=tail|all|full` 按需读盘 120 条；`logs=none|0` 不带；`compact=1` 语义不变。`GET /workspace/logs?task=` 返回 `logCount`（可 >1000）+ 最近 1000 条；控制台日志浮层计数显示服务器总数：「显示 X / 共 M 条（仅显示最近 1000 条）」，加载中显示「共 M 条（日志加载中…）」。
- 清理与联动：`pruneWorkspaceLogs({maxAgeMs = 7 天, keepTasks})` 按文件 mtime 删除过期文件与无对应任务的孤儿文件（删除文件时对应行 `logCount=0` 并清 `logJson`），跳过 `keepTasks` 与 `state='running'`，文件缺失但 `logCount>0` 的残留行归零；`WorkspaceRunner.pruneLogs()` 自动把运行中 lane 与 `activeLogs` 任务加入 `keepTasks`。`serve` 启动立即清理一次并每 6h 清理（unref timer，退出/启动失败时 clear）。删除任务/`clear-done`/`clear-queue`/`clear-records`/`forgetBook` 同步删日志文件；`recover()` 对崩溃遗留的 running 行先 `recountWorkspaceLog` 按磁盘重算再重置为 pending（文件缺失时计数归零）。
- `workspace-test` 覆盖运行期追加 1107 条日志、收尾写总数、旧库迁移、孤儿与过期清理、删除任务、恢复重计和多库隔离。各测试库只清理自己使用的日志目录。
- 真机重启验证（live `daemon/daemon.db`）：启动日志「旧任务日志迁移到磁盘：2213 个任务 / 87630 条」；磁盘生成 **1715** 个 NDJSON（21.0MB），DB `logJson` 非空行 **0**、`logCount` 合计 87630（1715 行 >0，单任务最大 1000）；`GET /workspace?logs=active&compact=1` 约 2.89MB / 首次 120ms，`logs=tail` 1715 行可读盘取回 120 条，`/workspace/logs?task=` 返回 1000 条；HTTP 服务正常、空闲 3s CPU 0ms / RSS ≈119MB，旧 PID 已替换，端点池 126 个 worker 全部启用、`zen1` 选择未变，3080 的 dsh 进程未受影响。
- 文档：spec-14 §4/§6/§9、`daemon/README.md`、AGENTS 陷阱、`docs/architecture.md` 同步为「磁盘 NDJSON + 追加写 + 总条数 + 7 天清理」。

### 变更（端点池 / 任务队列同步彻底退役：页面只推凭据）

- 背景：alpha.25 把「刷 token」与「导入翻译器」拆成两个信号，但仍保留 `withWorkers:true` 与「从站点导入翻译器」入口；用户确认 daemon 端点已远多于站点工作区，同步没有意义，且任何整表覆盖都有再次清空端点池的风险。本版直接把同步通道删掉，而不是继续加护栏。
- 油猴移除工作区快照上行、`workspace_ops` 应用和工作区指纹。`daemonPushCredentials` 仅推送 `{token, origin, auto}`，内部意图为 `manual`、`auto` 或 `console-credentials`。指纹只含 `token` 和 `origin`。工作区任务仍可通过「加入 Daemon 队列」直投。
- daemon：`POST /auth` 永久忽略任何 `workers` 数组并清凭据同步请求，端点池只在控制台设置页维护；`/ping` 固定 `pendingAuthWorkers:false`、`pendingWorkspace:false`、`pendingWorkspaceOps:0`；`/workspace/snapshot|request` 与 `/workspace/ops/claim|ack|retry` 对旧版页面只回 `{ok:true,disabled:true}`（不导入、不墓碑、不写回）；`auth-request.mjs` 只记 `{at,ua}`，删除 `withWorkers`/`isAuthRequestSatisfied`。
- 控制台：删除「从站点导入翻译器」、工作区「镜像/快照/自动导入/从站点抓取新任务/同步已完成/恢复墓碑」等同步控件与死分支；队列页只保留本机任务（直投 + 原生新建）。端点卡片菜单与基础设置弹窗新增「复制 API Key」（`POST /settings/worker-key`，仅回环 Origin；明文只进剪贴板，不落 DOM、不写日志），取代原来的「显示」按钮。
- 兼容：旧版油猴仍可推 token（`/auth` 接受并忽略 workers）；旧版轮询 `/workspace/snapshot` 会得到 disabled 响应，不报错也不影响本机队列。
- 测试：`daemon-test` 240/0、`workspace-test` 69/0、`translate-test` 78/0、`auth-request-test` 7/0、`quality-test` 38/0、`lg-align-test` 65/0、`engine-test` 98/0；`.e2e-daemon-sync` 40/0、`.e2e-token-sync` 27/0、`.e2e-workspace-gui` 107/0、`.e2e-daemon-queue-add` 58/58。
- 文档：AGENTS、`daemon/README.md`、`docs/architecture.md` §4.2/§4.3.1/§4.10/API 表、spec-11/14/15/17 更新为「同步已停用」，历史段落保留标注。

### 修复（GPT 工作区：已完成任务重试无效 / ↑↓ 按钮没反应）

- 症状 1：live 队列 2213 行（done 429 / pending 1784）里点 done 行的「重试」，行只从 done 变回 pending，却保留历史 `sortOrder`（done 最大 1707、pending 已到 2220），实际排到 1784 条待处理之后；端点没开跑时也不会自己动，看起来就是「重试无效」。
- 修法：`retry` 对 `done` 行**一律重新排队到队首**（`queuedTop = top || wasDone`）；若所有 lane 空闲、端点 1 没有被用户显式暂停、任务可执行且书锁空闲，直接启动端点 1 并置「跑完即停」——只跑这本，不顺手跑其它 pending。返回 `{wasDone,queuedTop,autoStarted,autoStartSkipped}`，跳过原因（已有端点运行 / 端点已暂停 / 正在停止 / 任务不可执行 / 书锁被占用）写进 toast。`pause()` 只给真正暂停的 lane 标 `userPaused`，`start()` 清除；`failed`/`ignored` 重试仍是「只重置为 pending，等用户点开始」。
- 症状 2：↑/↓ 走控制面 `move-up/move-down`，服务端只按全量 `sortOrder` 换相邻行；默认筛选隐藏 done/ignored 行，一次点击可能只跨过看不见的行（live 里运行行前一格就是已完成行），视觉上完全没有变化。
- 修法：控制台新增纯函数 `wsMoveOrder(all, rows, task, dir)`，按**当前筛选下可见的行**定位相邻行，再提交完整顺序复用既有 `reorder`；相邻行正在运行时拒绝并提示「上一行/下一行正在运行，不能越过」，可见列表首/尾提示「已经在最前面/最后面」。拖拽提示去掉「并写回站点」。
- 测试：`workspace-test` 62→64（done 重试置顶 + 空闲端点自动开跑且跑完即停、显式暂停过的端点不自动开跑、failed 重试不自动开跑）；`.e2e-workspace-gui` 102→107（`wsMoveOrder` 隐藏 done 行/边界/运行中相邻行、done 重试 toast）；`daemon-test` 240/0 覆盖控制面 done 重试返回自动开跑标记。

### 修复（GPT 工作区：没跑完就被上报完成）

- 症状：live 队列 429 条 `done` 里有 **262 条**进度没跑完（`progress.total>0 && finished<total`，如 14/18、1/14、0/395；9 条 `total=0` 是档位过滤后无目标的合法完成），日志在章节中途无失败/无暂停记录就出现「完成」。根因：翻译管线 `shouldStop()` 含内存守护（`rssLimitMB` 默认 500MB，daemon 基线已约 300MB）和 `maxChapters`，提前 `break` 后只按 `failed===0` 判 `done`，且停止原因没进入 `stats`，runner 同样只看 `failed===0`。
- 管线：`translate-pipeline.mjs` 记录 `stopReason`（`aborted` / `memory` / `max-chapters`），`stats` 恒带 `aborted`、`stopped`、`complete`、`chaptersDone`；内存提前停止时本次运行 `state='failed'`、进度 `phase='failed'` 并写明「内存超过上限…提前停止（未完成）」，`maxChapters` 保留 `done` 但 `complete=false`（恰好处理完最后一章算 `complete=true`）。翻译管线 `rssLimitMB` 500→**2048**（`index.mjs` 的 `TRANSLATE_RSS_LIMIT_MB`，`translate-pipeline` 默认同步；术语管线保持 500）。
- runner：`workspace-runner.mjs` 捕获本 job 自己的 `AbortController`（暂停信号/`!lane.running` 都按暂停回 `pending`，不再受同 lane 重启影响）；`stats.failed>0` 仍标「失败 N 章」；`stats.complete===false && stopped!=='max-chapters'` → `state='failed'` + 明确 `error`（含 `finished/total` 与原因）、`progress.phase='failed'`，绝不标 `done`；`stopped==='memory'` 时自动停该 lane（不标 `userPaused`，手动/重试仍可再开）避免后续任务连环失败。
- 历史修正：`store.repairIncompleteDoneWorkspaceJobs()` 在启动时一次性执行（标记 `config.workspaceIncompleteDoneMigrated`），只把 `state='done'` 且 `progress.total>0 && progress.finished<progress.total` 的行改成 `failed`（清 `finishedAt`，error「历史误报完成：进度未完成（x/y），已改为失败可重试」）；完整完成与 `total=0` 保持 `done`。live 重启后修正 **262** 条。
- 测试：`workspace-test` 64→67（memory/incomplete→failed + 停端点且不领后续任务、非内存 incomplete 不自动停端点、历史修正一次性且保留完整/total=0）；`translate-test` 76→78（tiny `rssLimitMB` 触发 memory 停止：`stopped/complete/aborted/chaptersDone` 与 run `state='failed'`；`maxChapters` 边界）；`daemon-test` 240/0、`quality-test` 38/0。
- 文档：spec-14 §4（失败/完整性语义 + 历史修正）、§9 测试计数；AGENTS 陷阱、`daemon/README.md`「失败语义 / 自愈与监控」。

### 修复（GPT 工作区：`/workspace` 全量日志轮询导致内存与 CPU 持续增长）

- 症状/诊断：空闲状态下 daemon RSS 在 300–500MB+ 摆动、CPU 60–98%；`GET /workspace` 响应约 13.8MB（2213 行队列、1715 行带最多 120 条日志，共 32,501 条 / 5.3M 字符），控制台「GPT 工作区」页每 1.5s 全量轮询且请求会重叠，每次都解析全表 `logJson` 并序列化整份响应；`/workspace` 里 `tombstones` 计数也遍历全表解析日志。
- 服务端：`GET /workspace` 新增查询参数 `logs` 与 `compact`。`logs=active`（**默认**）只给正在运行的 lane 当前任务带最近 120 条日志，其余行的 `logs=[]` 但保留准确的 `logCount`；`logs=tail|all|full` 恢复旧口径（所有行带最近 120 条），`logs=none|0` 一律不带。`compact=1` 省去 UI 轮询不需要的 `siteJobs`/`siteRecords`/`snapshot`/`ops`/`lastImport`/`tombstones`（返回空值占位，非 compact 响应字段不变）。`workspace_jobs` 新增 `logCount` 列，启动时一次性迁移并回填历史行；`addWorkspaceJob`/`updateWorkspaceJob` 维护计数（按落库上限 1000 条计），`listWorkspaceJobsMeta()` 查询不解析 `logJson`；`workspaceTombstoneCount(marker)` 用 SQL `instr(error, ?)` 直接统计，不再全表解析日志。
- 控制台：工作区轮询改为**单飞无重叠**（`wsRefresh()` 共享在途 Promise，期间的新刷新在本次结束后补跑一轮），**自适应间隔**（有 lane 运行/停止中/等待锁 = 1500ms，空闲 = 3000ms），请求 `GET /workspace?logs=active&compact=1`。任务日志弹窗对非活动行懒拉 `GET /workspace/logs?task=` 并缓存全量日志（最多保留最近 3 个任务；非活动行按 `row.updatedAt`/`logCount` 判缓存过期，活动行仍按末条日志签名；加载中显示「日志加载中…」）。
- 兼容：不带参数的 `GET /workspace` 仍保留全部旧字段（仅日志收紧为活动任务），未刷新的旧控制台页也能立即受益；需要旧响应形态的调用方可传 `?logs=tail`。
- 测试：`workspace-test` 67→69（`logCount` 维护/旧库无列迁移回填/`listWorkspaceJobsMeta()` 不解析日志、`state()` 的默认 active / 活动 lane / tail / none / compact 语义 + 墓碑 SQL 计数）；`daemon-test` 240/0（Phase 5 扩展：默认非活动行 `logs=[]` 且 `logCount` 准确、`logs=tail`、模拟运行中 lane 默认带日志、`logs=none`、`compact=1` 占位字段、`/workspace/logs?task=` 全量日志；`add` 测试改为校验默认不带日志 + `?logs=tail` 可取回）。
- 文档：spec-14 §4/§6/控制面/§9、`daemon/README.md`、AGENTS 陷阱更新为 `logs` 模式 / `compact` / `logCount` / 单飞自适应轮询。

### 修复（Agent：同一轮内反复调用同一工具同参数死循环、烧光步数）

- 症状/诊断：从 live daemon 会话快照看到，模型对 `read_skill({name:'agent-charter'})` 同工具、同参数、同结果连续调用约 150 次（穿插 `list_skills`），直到步数耗尽；主循环原先对「重复工具调用」没有任何防护，模型一进入复读就会把单轮步数预算全部烧在同一个无副作用调用上。
- 修复（`daemon/agent-loop.mjs`）：`runTurn` 内新增**单轮内重复调用防护**。每次工具调用按「工具名 + 参数稳定序列化（对象键排序）」（`toolCallSig`，`argsRaw`/`args` 的不同 JSON 写法归一为同一签名）计数——第一次正常执行；第二次**不执行**、回填 `repeated_tool_call` 警告给模型一次自我纠正机会；第三次直接终止本轮，落一条 assistant 说明并返回 `{ ok:false, error:'repeated_tool_call' }`。`repeatSeen` 只在单轮内创建，不跨用户消息继承；首次执行、超步数、取消、模型失败等原有终止路径不变。
- 测试（`daemon/agent-test.mjs`）：新增「同工具同参数第二次警告不执行、第三次终止本轮」「同工具不同参数各自独立计数不误判」两条用例；原「超步数终止（max_steps）」用例改为轮转不同参数，避免被新防护抢先触发、专测步数预算。`agent-test` **52/0** 全绿。

## 未发布（user.js + daemon v0.8.0-alpha.25）

### 改进（控制台 / 工作区 / 托盘 / 油猴：六阶段体验与可靠性路线）

- 可靠性：翻译/术语/质检/工作区遇 401 统一触发站点重推凭据，旧标签页推来的过期 token 不再反向覆盖新 token；Addon 爬虫桥 `auto` 模式启动死锁与多标签抢单修复；空白快照不再墓碑现存站点任务、`workspace_ops` 只在站点域消费；助手记忆注入上限与前端口径统一（字数提示）；端点池保存前校验 id 唯一。
- 托盘/生命周期：`POST /shutdown` 优雅退出；`EADDRINUSE` 非零退出、`.serve-port` 监听成功后再写；启动时把遗留 `running` 的 runs 标 `aborted`；Windows PID 复用不再让锁永不过期；托盘不阻塞 UI、日志 >5MB 轮转、单实例、回环绕过系统代理。
- GPT 工作区：运行通道 2–8 条动态增减，通道可选 `__pool__` 池轮转，429 零等待换端点，`llm.maxInFlight` 自动抬到不小于通道数；新增「译文预览」弹窗（站点双语对照 + 本地分段草稿，逐行「送审」走审校队列、不直写站点）与单章前 N 段非写入试译；本地草稿表 `chapter_preview` 有界（≤15 章 / ≤1MB）。
- 控制台打磨：`/workspace` 队列行只下发最近 120 条日志，完整日志按需 `GET /workspace/logs`；`waitingLock` 提示与跳转运行锁；重试日志按轮次分组；工作区参数/规则预设/提示词/记忆/技能各自脏标 + 侧栏 `*` + `beforeunload`；端口 1–65535 校验；窄屏会话选择器；SSE 指数退避重连；`write` 审批 300s 倒计时；审校切行自动保存未保存编辑、徽标 `99+`；LG/EPUB 校验展示 `warnings` 与跳过章节；状态页刷新/自动刷新；错误 toast 5s。
- 控制台前端拆分：`daemon/ui.mjs` 拆为 `daemon/ui/*`（单 `<script>` 内联，零依赖不变）。
- 油猴：排队类按钮执行中防重入；Daemon 目标入队前先探测 daemon；文库列表去重 + 限流并发；阅读页按已知源站取书路径；术语合并审核勾选实时刷新预估/半选态；术语队列面板行签名不变不重建；「填充术语表」仅列表页；离线角标区分 LNA 拦截；`/ping` 新增 `workspaceRunning`，站内工作区页提醒避免双开；面板标题 `VERSION` 与 `@version` 对齐，dev 构建带 `-dev`。

### 修复（401 自愈 / 「重新同步凭据」顺带整表覆盖 daemon 端点池）

- 症状：上一轮只堵住了「自动同步（token 定时刷新）」这一条路，但 `pendingAuth` 还有几条**自动**入口：`lg-import` / `lg-readback` 遇到站点 401 会自己 `store.setConfig('authRequest', …)`，油猴 ≤5s 看到就把 `withWorkers: force` 置真，再把站点 `workspace-gpt-pipeline` 清单推给 `/auth` → `mergeAuthWorkers` 删掉 daemon 独有端点、同 id 模型/地址覆盖回站点旧值。项目卡「重新同步凭据」、审校 401 报错引导的「从站点同步」也走这条（按钮文案还写着「只取当前 token」）。
- 修法（把「刷 token」与「导入翻译器」拆成两个信号）：
  - daemon `POST /auth/request` 读 `{withWorkers}`（缺省 `false`）存进 `authRequest`；`/ping` 新增 `pendingAuthWorkers`（仅 `withWorkers:true` 时为真）。
  - 油猴 `refreshDaemonGlance` 传 `forceWorkers`；`daemonAutoSync` 用 `intent`（`pendingAuthWorkers` 真 → `console-workers`，否则 `console-credentials`；非强制 → `auto`）。自动同步与 401 自愈都不带清单；只有控制台显式导入才带。`daemonPushCredentials` 只接受 `{intent}`，未知 intent 抛错（不再静默落到 `manual`）。
  - 控制台 `requestTokenSync({ withWorkers })`：设置页「从站点同步」、项目卡「重新同步凭据」、LG 面板同步按钮一律 `false`；端点池区块新增「从站点导入翻译器」按钮（`withWorkers:true`）承接整表覆盖语义。完成提示按 `lastSync.workersCount` 区分「仅凭据 / N 个端点」（原来会显示 `? 个端点`）。
- 测试：`daemon-test` 同步请求用例扩到 8 条断言（缺省 `withWorkers=false`、`/ping.pendingAuthWorkers` 两个分支、仅凭据写入不降级、只带 token 的推送不清「要清单」的位、带 workers 才清位、过期请求也不带清单信号、空 body/坏 JSON 不 500，另加 `lastWorkersAt` 不被仅凭据推送覆盖）；新增 `daemon/auth-request-test.mjs`（12 例：TTL 边界 / 不降级 / 过期后不继承 / 满足判定两分支）；`.e2e-daemon-sync` 拆成 5a「仅凭据」/ 5b「导入翻译器」两段（57 断言）；`.e2e-token-sync` 除「设置页按钮只发 `{withWorkers:false}`」外，新增第二段：点「从站点导入翻译器」→ 一次仅凭据推送（只推进 `lastSync.at`）不得结束等待、不得弹「已同步」、服务端保留请求 → 带 `workers` 的推送到达才恢复按钮并显示「N 个端点」；再多一轮「成功后再来一次仅凭据推送」：`lastWorkersAt` 不回退、状态行显示「上次清单 1 个」、再次点击不会被上一轮证据误判成功；第三段「端点池有未保存编辑」：仅凭据同步不重载、卡片编辑保留、`LAST_SYNC_AT` 自行推进（再点不误判），导入成功才重载为站点清单（13→38 断言，两处守卫各做过变异验证）。控制台判据本身也改了：导入请求要求点击之后有一次带清单的推送（`lastSync.lastWorkersAt` 推进且 `authRequest` 已清），不再只看 `lastSync.at` 推进。补测：`translate-test` 50→55、`processors-test` 11→14、`lg-align-test` 63→65（401 自愈不降级）、`protocol-test` 缺 session 三变体。
- 结构：请求标志的唯一实现抽到 `daemon/auth-request.mjs`（`requestAuth` / `authRequestFresh` / `isAuthRequestSatisfied` / `describeAuthRequest`）；`server.mjs` 的 `/auth/request`、`/ping`、`/settings` 与 `lg-align.mjs` 的两处 401 自愈全部改用它，`withWorkers` 取或——同一窗口内后写的仅凭据请求不再抹掉已挂起的导入请求；`/auth` 推送改为「满足才清位」（仅凭据推送不会吞掉清单请求，5 分钟 TTL 兜底）。`lastSync` 新增 `lastWorkersAt` / `lastWorkersCount`（只在带清单的推送里推进），控制台「导入翻译器」用它判断清单到达——只看 `lastSync.at`/`workersCount` 会被紧随其后的仅凭据推送覆盖成假阴性；`done()` 在端点池有未保存编辑且本次没有真正改池时不再 `loadSettings()`（避免静默清掉未保存的端点卡）；`/auth` 响应新增 `requestPending`。
- 文档：spec-11 §1/§4/§7、architecture §4.10、daemon/README、AGENTS 新增陷阱「`pendingAuth` 只刷 token」。

### 修复（`detectChinese` 兜底把英文输出放行；占位符/罗马数字误判）

- 回归：上一轮兜底 `无假名 + 有汉字 → true` 漏掉了 `pEn` 约束——原公式里唯一能拦英文输出的条件就是 `pZh > pEn * 2`。整段 20 行里只要有一行含汉字（术语表人名 / 章节标题）且无假名，其余全是英文也会被判中文并上传。测试桩里 `'※※※啊※※※'` 一直是 `true`（旧公式就返回 true），上一轮注释把它当成「占比失败」写进了 CHANGELOG，结论错误。
- 修法：兜底改为「剥掉符号后**汉字占 `letters` ≥ 50%** 且无假名才放行」；`letters` 用 `isTextChar`（排除 `\p{Nl}`/`\p{No}`）。判定前先剥预处理占位符 `\uE000n\uE001` / `\uE100n\uE101`——纯链接行、`※※※<br>※※※` 投影成占位符后不再被占位符里的 ASCII 数字骗成「可翻译」，0 请求原样返回后由 `processor.post` 无损还原。`translateSegment` 的中文判定只拼实际送译的行（`got.filter(!isSymbolOnlyLine)`），避免几十行分隔线里的 `…`/`—`+空格把漏译日文稀释成 `pZh>0.75`。
- 测试：`translate-test` 50→55（新增：英文夹 1 个汉字仍判非中文、占位符/罗马数字算免译、符号行不参与段级中文判定；`isPassthroughLine` 空行∪符号行、`segmentHasTranslatableText` 全免译段；章节日志「可译行 / 可发请求段」计数、CLI 无 `onLog` 不预投影）；`processors-test` 11→14（`PROC_TOKEN_RE`/`stripProcessTokens` 单源、多位数序号、`lastIndex` 可复用）；回归对比脚本 45 个样本中「收紧 0 / 放行 1」（`她用了 OpenAI 的接口`，旧逻辑本就误判）。
- 结构：免译判定收敛为单一谓词 `isPassthroughLine`（空行 ∪ 纯符号行）/ `segmentHasTranslatableText`（整段），删掉 `translateSegment` 里四处手写的 `trim()==='' || isSymbolOnlyLine(...)` 与同义的旧导出 `segmentNeedsTranslation`；预处理占位符编码的唯一来源移到 `daemon/processors.mjs`（`PROC_TOKEN_RE` / `stripProcessTokens`，`translate.mjs` 直接 import；正则由同一文件的 `RES_OPEN/PRE_OPEN` 常量拼出，不再手写 PUA 区间），不再靠两处硬编码字面量保持一致。工作区章节日志的「可译行 / 可发请求段」改用同一谓词 + 预处理后文本计数，不再把免译段算作请求段（只有传 `onLog` 的消费者才跑这次预投影，CLI 路径零额外成本）。

### 其它

- `daemon/llm-protocol.mjs`：`isOpencodeInference` 先 `.trim()` 再匹配（`normalizeEndpoint` 会 trim，漏判会少发 `x-opencode-session` → 400 `MissingSessionID`）；`headersFor` 的 OpenCode session 收敛成一条派生路径——传 worker（推荐）或已派生的字符串，缺 session 直接抛错，不再「只按 key 猜一个」（那条回落会生成与 `buildRequest` 不同的 id，网关把同一 worker 拆进两个会话，日志里看不出来）。
- 油猴 `daemonPushCredentials` 改成语义化入口 `{ intent: 'manual' | 'auto' | 'console-credentials' | 'console-workers' }`，调用点不再自己拼 `silent/auto/skipWorkspace/withWorkers` 四个布尔的隐式合取（原先 `forceWorkers` 单独为真时静默无效）。
- `.gitignore` 补 `daemon/*.serve.lock.stale-*`。
- `ntr-toolbox-alpha.user.js @version` / `daemon/version.mjs` → `v0.8.0-alpha.25`。

### 修复（curl 回退忽略环境代理变量：`/proxy/test` 死代理探测假通过）

- 症状：`daemon-test` 的「POST /proxy/test：直连成功 / 死代理失败」一直失败，返回 `proxied.ok=true, status=200`。此前两轮把它记成「环境抖动」，结论错误。
- 根因：`daemon/curl-fetch.mjs` 只传 `-x <代理>`，没关掉环境变量。curl 在 `-x` 与 `NO_PROXY` 同时存在时仍按 `NO_PROXY` **直连**（本机 shell 带 `NO_PROXY=127.0.0.1`），死代理因此根本没被使用；反方向同样成立——`proxy` 为空（noProxy 命中，调用方明确要直连）时，curl 会读环境 `HTTP(S)_PROXY` 把请求偷偷走代理。
- 修法：显式给代理时追加 `--noproxy ""`；`proxy` 为空时追加 `--noproxy "*"`。
- 复现/验证：`curl -x http://127.0.0.1:1 http://127.0.0.1:8799/` → 200（错），加 `--noproxy ""` → exit 7（对）；无 `-x` + 环境 `HTTP_PROXY=127.0.0.1:1` → exit 7（错），加 `--noproxy "*"` → 200（对）。
- 测试：`daemon-test` **221/0**（原 220/1，唯一失败即此条）；断言本身正确，未改弱。`daemon/proxy-test.mjs` 新增 3 条**与机器环境无关**的用例（测试进程显式设置/还原 `NO_PROXY`/`HTTP(S)_PROXY`/`ALL_PROXY` 大小写两套）：显式代理 + `NO_PROXY` 命中仍经代理、显式死代理 + `NO_PROXY` 命中必须失败且目标零请求、`proxy=''` + 环境死代理仍直连成功（32→35）。变异验证：去掉 `--noproxy` 后 5 条变红（含原有 2 条——它们此前同样只在本机 `NO_PROXY` 下才有区分力）。

### 修复（纯符号段被判「输出不是中文」→ 整段重试耗尽后失败）

- 症状：含符号装饰的段落（`※※※`、`♡♡♡`、`★☆★`、`・・・`、`ーーー`、`――――――`，以及 `※※※あ※※※` 这类「少量文字 + 大量符号」）在 GPT 工作区/翻译里报 `输出语言不是中文`，重试 3 次后整章失败。实测 12/4–12/5 的失败任务里有 13 个失败段只剩 1 行，就是这样卡住的。
- 根因：`detectChinese` 的判据是「汉字+中文标点占比 > 0.75」。符号（`♡※★・ー～` 等）既不算汉字也不算标点，纯符号行（`pZh = 0`）必判非中文；含假名的装饰行（`※※※あ※※※`）走不到 `pJp < 0.1`，同样必挂。模型对这两种行本来就只能原样返回，于是 3 次重试必然全废。注意 `※※※啊※※※`、`♡她♡`（无假名 + 有汉字）在旧公式下**本来就返回 true**，不是本 bug 的受害者。
- 修法（`daemon/translate.mjs`，三层防护）：
  1. 新增 `hasTranslatableText` / `segmentNeedsTranslation` / `isSymbolOnlyLine`（`\p{Script=Han|Hiragana|Katakana|Hangul|Latin}` + `\p{Nd}`，剥掉预处理占位符）。**整段没有任何语言字符 → 直接原样返回，0 请求、0 重试**。
  2. **段内纯符号行不占编号、不发给模型**，按原文原位回填（与既有空行/`<图片>` 行同一套 `resetPending` 语义）；`translateLines` / `translateLinesPartial` 在补发阶段也做同一判断（`binaryTranslate` 逐行兜底时不会把单行符号发出去）。
  3. `detectChinese` 退化兜底：比例判否之后，剥掉符号/空白若仍以汉字为主且无假名则放行（如 `※※※啊※※※`）。日文仍照旧拒绝（`※※※あ※※※`、`ドドドド`）。
- 顺带修报错名：`输出行数不匹配` 的实际触发条件是一条 `#编号` 都没对上（`hit === 0`），真正原因常是模型改说「抱歉，我无法翻译这段」。改为 `未按 #编号 格式输出（模型返回：<前 80 字>）`，一眼能分清「拒译」与「格式不守」。
- 测试：`translate-test` 新增 5 例（符号段 0 请求、符号行不占编号不串位、`binaryTranslate` 符号行不请求、符号比例不影响中文判定、报错带模型原文）；`quality-test` 38/0；`daemon-test` 219/0（当时）；`lg-align-test` 63/0。

## 未发布（user.js + daemon v0.8.0-alpha.23）

本轮改 daemon（新增 `.lg` 工程导入 + 整本抓取重试 + 审校队列 + OpenCode Go 端点）与油猴脚本（自动同步不再推送翻译器清单）。

### 修复（自动同步把 daemon 端点池覆盖回站点旧清单）

- 症状：控制台「设置 → 端点池」改模型/端点后点「保存端点池」正常落库，但过一会儿又变回旧值。实测保存链路本身正常（7371 空库 / 7372 live `daemon.db` 副本），根因在油猴自动同步：旧指纹是 `JSON({token, workers, origin})`，站点 access token 每 2 小时刷新一次就触发一次自动推送，把 `workspace-gpt-pipeline` 里的**旧翻译器清单整表覆盖** daemon 端点池（live 池的 id 全是站点侧截断 40 字的形状，佐证来源）。
- 油猴：`daemonFingerprint(token)` 只含 `token+origin`；`daemonPushCredentials` 增加 `withWorkers`（默认 true），自动同步传 false 时 **body 省略 `workers`**（不是空数组——`[]` 会被 daemon 当成整表清空）；手动点「Daemon 连接」行为不变（带清单 + 成功提示）。控制台侧的清单推送在 alpha.25 改为独立的 `withWorkers` 请求标志（见上一条）。
- daemon：`/auth` 原本就只在 `Array.isArray(body.workers)` 时动端点池，本次只改日志（「凭据 + N 个翻译器已更新」/「凭据已更新（未携带翻译器清单）」）与设置页文案（`workersCount=null` 显示「仅凭据（翻译器清单未推送）」，端点池说明改为自动同步不推清单）。
- 验证：`.e2e-daemon-sync.js` 57/57（新增：自动重推 `workers === undefined`、指纹键只有 `token+origin`、仅凭据强制推送不带清单、导入翻译器强制推送带 `pipe-only`）；`daemon-test` 新增 1 例（`/auth` 不带 workers 时端点池原样保留、`lastSync.workersCount=null`）；`engine-test` 98/0、`protocol-test` 79/0。另在测试 daemon（7371 空库）上走通用户场景：手动导入站点清单 → 设置页改模型 → token 刷新触发自动同步 → 模型保持 → 控制台「从站点导入翻译器」再整表覆盖站点版本。
- 文档：spec-11 §1/§4、architecture §4.10、README、daemon/README、debug-env/SETUP、AGENTS 已知陷阱同步。
- `ntr-toolbox-alpha.user.js @version` / `daemon/version.mjs` → `v0.8.0-alpha.23`；`node tools/.gen-dev.mjs` 重建 dev 构建（alpha.25 再前移，见上）。

### 新增（审校队列：Agent 提案 → 控制台人审 → 人工应用）

LG 的 Agent 能直接改 `items`；本项目明确**不允许 Agent 直写站点译文**。个别行修句改为三段式：Agent `propose_chapter_edits`（只读站点取旧译快照 + 写本地 `chapter_edits`，不需审批、不写站点）→ 控制台新 tab「审校」（`/ui#review`：筛选/表格多选/上下文/行内编辑/驳回/恢复）→ 人工点「应用」才由 `POST /reviews/apply` 写站点。**不提供 apply / write_chapter 工具**，这是架构红线。

- 存储：`store.mjs` 新增第 22 张表 `chapter_edits`（只存行级 diff：`oldText/newText/lineNo` + 原文 `sourceHash` 快照 + 状态机 `pending→applied/rejected/stale/failed/superseded`），`forgetBook` 联动删除，启动时 `pruneChapterEdits(90)` 清终态过期行。
- 服务：`daemon/review-service.mjs`（新，server / Agent 工具 / 测试共用的唯一实现）——`propose/list/context/editText/reject/reopen/apply`；`apply` 是唯一站点写入口：按 `(bookKey, chapterId, translator, volumeId)` 分组、`acquireBookLock(review-apply)`、逐行 `sourceHash` + `oldText` 双校验、术语表标记门槛（`force` 二次确认）、构造完整长度数组合并上传（未选中行保持站点旧译）、非致命回读；**不写 `progress/ledger/segcache`**（补一行 ≠ 整章完成，否则翻译管线会永久跳过该章）。
- 接口：`server.mjs` 加 `GET /reviews`、`GET /reviews/context`、`POST /reviews/edit` / `/decide` / `/apply`；`/status` 每本书补 `reviews.pending` + 全局 `reviewSummary`。
- Agent 工具：`propose_chapter_edits`（`requiresApproval:false`，回执带 `/ui#review` 深链）、`list_reviews`（只读）；`index.mjs` 装配同一 `reviewService` 并注入 `deps.review` / `uiBase`。
- 控制台：`ui.mjs` 新增「审校」tab（全量渲染 + 签名跳过、一次拉 1000 条、不分页、`hasMore` 提示收窄；按章分组应用确认、同书翻译任务警告、`glossary_mismatch` 二次确认带 `force` 重发；待审徽标 15s 轮询；`#review` 深链；筛选记忆）。
- 技能/文档：`quality-workflow`（含 `references/review.md`）与 `translation-workflow` 把「个别行修句提案」统一路由到 `propose_chapter_edits`，红线补「daemon 没有、也不应该有写站点译文的 Agent 工具」；`docs/architecture.md` §4.12、`daemon/README.md`、`AGENTS.md` 同步。
- 测试：`review-test.mjs`（新，23 例：双校验/书锁/术语表门槛/回读/状态机/上下文/列表/并发二次 apply）；`agent-test.mjs` +3（49/0）；`daemon-test.mjs` 加 10 条 HTTP 全链路（218 通过，`/proxy/test` 死代理返回 200 是既有环境抖动，与本改动无关）。
- 边界：`/lg/apply`、LG 导入、工作区翻译、`run_translate` 仍是用户显式发起的整批直写，不经审校页；提案后若该章跑过 `run_translate`/`sync_source`，审校项整批标「失效」需重新提案。

### 新增（OpenCode Go 端点支持）
- `daemon/llm-protocol.mjs`：对 `https://opencode.ai/inference/*` 自动补 `x-opencode-session`（按端点/模型/凭据派生的稳定 id，进程重启不变、不同 worker 天然分桶）与 `User-Agent: ntr-toolbox-daemon/<version>`——Go 网关缺 session 头会直接 `400 MissingSessionID`，并要求客户端自报身份。其余端点保持「不发 UA」的原语义（网关 CORS 会拒）。
- 端点池可直接加 `https://opencode.ai/inference/go/openai/v1` + 裸模型 id：`beam-free` / `longcat-2.5-free` / `iceman-contributor-free` 用默认档（OpenAI 兼容），`crouton-alpha-free` 用 `openai-responses` 档。
- 真机验证（daemon 7356，经本机代理 6789）：四个 free 模型 `/workspace/test-worker` 均 `ok`（beam 1.1s / longcat 7.7s / iceman 4.8s / crouton 6.2s）；用 `buildTranslateMessages` 的真实 `#n:` 编号提示词抽样，`beam-free` 2.5s、`longcat-2.5-free` 6.1s 的返回都能被 `parseTranslateAnswer` 正常解析（编号未丢）。
- 注意：Go 免费模型有地区/条款限制（Crouton、Beam 不对中国大陆开放，LongCat 2.5 需在 Console 把 Regions 设为 Global），且 key 到期后需在 Console 重新生成；换 key 只会让派生 session id 变化，无副作用。
- `protocol-test` 新增 1 例（Go 头补齐 + session 稳定性 + 普通端点不受影响），79 通过。

### 新增（LinguaGacha 工程 `.lg` 直接导入）
- 控制台「导入 LG 译文 / 回读校验」现在直接收 **`.lg`**（LG 的 SQLite 工程库），不需要先在 LG 里导出 txt、也不需要清单：`daemon/lg-project.mjs` 只读打开上传副本，`items(id,data)` 按 `data.row` 还原行序，`meta` 读工程信息。
- 译文取值**照抄 LG 自己的导出语义**：`PROCESSED` → `dst`（空串是译者有意留空，不回退）；`DUPLICATED` → 同组（`file_path` + `src` + 可见 `name_src`）首个 `PROCESSED` 的 `dst`；其余状态 → 回退 `src`（LG 写出时就是空译文回退原文，逐段空/非空模式才对得上）。`DUPLICATED` 找不到锚点同样回退原文，不发明译文。
- **来源核对**：`meta.remote_source` 归一成 `web:<provider>/<novel>` / `wenku:<id>`，与当前项目不一致直接拒绝（`lg_book_mismatch`，防选错工程）；没有该键只警告。
- **同书多站点**（kakuyomu 原站 / novelup 转载）：导入/回读面板新增「允许工程来源与当前项目不一致」勾选（`allowBookMismatch:true`）——来源核对降级为警告 + `diagnostics.remoteMismatch`，缓存键带 `-allow`（未勾选不会命中放行版本）。跨项目**禁用折叠空行块序**（目标站多一个卷/分组标题块就会整体错位一章），改走 `alignLgByContent` 整章内容匹配：忽略空白后整章相等 → 直接配对；转载副本的零星修订按单调游标附近 Dice 相似度 ≥0.90 兜底（**非空行数必须一致**）；配不上/行数不等 → 该章铺空并跳过上传，逐章原因写入报告。
- **对齐**：工程 `src` 就是站点 `mode=jp` 整本导出的镜像，优先当基准（**零额外请求**）；站点后来加更/改文对不上时再抓站点当前导出。严格 sha1 → 折叠空行块序两级回落。
- **整章未译保护**：LG 里没翻的章会因状态回退而「逐行等于原文」——这类章自动清空并跳过，避免把日文原文 PUT 到站点中文译文上。
- **回读基准（重建清单）**：同一份 `chapter-task` 顺带保留站点现有译文（`oldParagraphZh`），有译文的章用本地行、没译文但有站点旧译的章用站点旧译；**站点也没译过**（`mode=zh` 只写一行 `Gpt翻译缺失。`）则补单行 `GPT翻译缺失。` 并把清单 `count` 重建为 1——否则「本地空 vs 站点标记」会把跳过章误报成不一致。站点 `TranslatorId` 是 Kotlin 枚举 `Gpt`，标记识别改为大小写不敏感，回读比较时 `Gpt`/`GPT`、`Sakura`/`sakura` 归一（不同译者标记仍如实报不一致）。
- 准备结果落 `daemon/uploads/.lg-prep-<book>-<sha>.v1.*`（契约 txt / manifest / 回读 txt），缓存键含 `LG_PREP_CACHE_VERSION`（现 `v1`），之后复用 `verifyImport` / `lg-import` 断点续跑链路。
- 上传走 **`POST /lg/upload?raw=1` 二进制流式直传**（`application/octet-stream`，512MB 上限；GUI 不再把几十 MB 的工程库 base64 化），base64 字段仍兼容。
- 真机闭环 `web:novelup/708130486`（23.5MB / 11637 条 / 已译 7545 / 复用同文 171）：站点当前 138 章 ↔ 工程 139 章（工程原文已过期）→ 回落站点当前原文 + 折叠空行块序，`alignMode:'loose'`，**136/138 章校验通过**；未过 2 章 = 缺译标记章 + 工程无该章译文（尾部截断），提交时跳过。真机提交 **136/136 成功（0 失败）**，随后回读 **138/138 一致**（跳过章用「翻译缺失」标记单行对齐；`sync:false` 抽查确认站点原文/译文未被日文覆盖）。
- 真机同书另一站点 `web:kakuyomu/16817330667252358272`（kakuyomu 原站）：工程来源是 novelup → 勾选放行后走内容匹配，站点 138 章里 `contentMatched 136`（119 章忽略空白整章相等 + 17 章 Dice 相似度 ≥0.979 且行数一致）/ `contentSkipped 2`（第 136/137 話 らぶ・ファントム（８）（９），工程里没有对应内容）→ 校验 **136/138**，提交 **136/136 成功（0 失败）**，回读 **138/138 一致**；`sync:false` 抽查第 1/15/53/70/120/136 章（含相似度配对章）逐行一致，第 137/138 章站点译文仍为空、未被覆盖。

### 修复（整本抓取遇到 5xx 直接放弃）
- `collectChapters`（LG 导出 / `.lg` / EPUB 准备共用的站点目录 + 逐章原文抓取）遇到 `HTTP 5xx|429` 不再一枪放弃：按 `FETCH_RETRY_ROUNDS`（2 轮，间隔递增）只重拉失败章；`401/403`、4xx 与内容问题仍然不重试。真机 `chapter-task` 偶发 `HTTP 520`（一次整本要连打上百次），旧逻辑 5 秒就把整本 `verify` 打回，现在可跑完 138 章（218s）。

### 测试
- 新增 `daemon/lg-project-test.mjs`（22 例）：SQLite 行序 / 状态回退 / `DUPLICATED` 锚点 / 坏 JSON / 非 SQLite / 缺表 / 上限 / `parseRemoteSource` / 来源不一致拒绝 / 无 remote 警告 / 工程原文严格对齐 / 卷标题块 / 尾部截断回落站点原文 / 整章未译清空与跳过 / 回读补站点旧译 / 站点也无译文时回读补缺失标记并重建清单（`verifySubmitted` 3/3）/ 跨项目放行后的整章内容对齐（忽略空白 / 相似度兜底 / 段落数不等跳过 / 整章仍是工程原文时清空跳过）。
- `lg-align-test` 63 例（新增 `collectChapters` 5xx 分轮重拉、401 不重试、缺译标记大小写不敏感）、`daemon-test` 210 例（新增 `.lg` 三例：`?raw=1` 直传 / `/lg/verify` 对齐 3/3 与缓存命中 / `/run lg-import` 提交 3 章 + 回读 3/3）、`quality-test` 38 例，全绿。

## 未发布（daemon v0.8.0-alpha.20）

本轮只改 daemon（`epub-import.mjs` + 缓存版本），油猴脚本未改。

### 修复（站点导出的扁平 EPUB 被整本拒绝：`第 N 段在 EPUB 里没有对应分组段`）

- **新增「内容指纹」章节对齐兜底**，只在**结构路径已拒绝**时启用——因此现有能走结构路径的 EPUB（带空正文分组项的那些）行为逐字节不变：
  - 站点目录有 N 个分组项、EPUB 却没有任何空正文条目时（站点自己导出的 EPUB 形态：卷信息只写在每章的 `<div class="chapter-volume-tag">` 里，封面/简介/卷标题页都是有正文的普通条目），结构路径必拒。现在改按「站点该章原文**非空段数**」+「站点**原文段落长度**」+「站点现有**译文**」做**单调 DP** 求最优配对。
  - 打分：段数完全相等 `+0.60`（同一渲染来源的强证据）、跨译本文本相似度 `+0.40×Dice`、**段长相关性 `+0.50×corr`**、每次配对固定罚分 `-0.25`（**没有任何证据的配对必须比「两边都跳过」更差**，否则整本会被硬配成 1:1）、跳过一项 `-0.10`。
  - **区间填补**：两个可信锚点之间若两侧剩余条目数正好相等，段数差异就只是换行切分不同 → 按序 1:1 补齐（与 `alignParagraphs` 的 `forceEqualGaps` 同一原则，**必须有双侧锚点**才生效）。书首/书尾的空隙不填。
  - **安全阀**：配对率 `< 80%` 或「段数相等」占比 `< 50%` 一律放弃，调用方沿用原结构错误整本拒绝（不猜）。
  - 兜底只在结构失败时触发，代价是**先全量抓一遍站点 chapter-task**（抓到的 DTO 缓存给铺位阶段复用，总请求数不翻倍）；结构成功的路径请求数完全不变。
- **新增段长先验（语言无关）**：同一章的两次独立翻译，段落长短分布几乎同形（正确配对相关性 p05≈0.90 / 中位 0.94，错位一格掉到 0.2 以下）。站点**未译章**没有译文可比，段长是唯一的结构性证据。
- **`buildChapterParagraphs` 的两条直铺路径补上段长闸门**（`EPUB_ALIGN_LEN_FLOOR = 0.60`，非空段数 < 6 时不做判断）：整章未译 / 部分槽位未译的直铺是全书**唯一铺完直接判 `ok`、没有下游覆盖率校验**的路径。
  - 真机回归（婚活圣女）：`si=454`（EPUB 该章其实只是「该章节缺失。」占位）被配到相邻章，两者段数同为 67，旧逻辑直接铺位判 ok —— 段长相关性仅 **0.08**，现被拦下。同批修正 `si=308/309` 的张冠李戴（段数 63/65/63），偏移恢复全卷连续。
- 每章仍由 `buildChapterParagraphs` 独立复验（覆盖率门槛 / 段数门槛 / 空段模式 / 直铺段长），配对错位只会「整章跳过」，不会铺错内容。

### 新增（段数不等 / 站点后来加了前書き後記）

- **救援配对（`rescued`）**：DP 里「配对」要扣固定罚分，一个「站点段数与 EPUB 差很多、又没有任何文本证据」的章会输给「两边都跳过」直接进 `extras`。真机：婚活圣女 ch1 因源站更新变成 111 非空段（新增前書き/後記）而 EPUB 只有 98 段，四车道译文又被清空。
  - 判据换成**窗口相关性** `windowCorrOf`：EPUB 整串段长 vs 站点某段**连续窗口**的相关系数（独立于窗口偏移，也不依赖语言）。实测正确配对 **0.90**、最强错误候选 0.45~0.64。
  - 只**逐空隙**做（相邻两锚点之间、书首/书尾各算一格），空隙内单侧 ≤ `EPUB_RESCUE_MAX_GAP=8` 条、两侧都 ≥ 12 非空段、站点段数 ≥ EPUB 且差 ≤ `EPUB_RESCUE_MAX_DELTA=24`、`winCorr ≥ EPUB_ALIGN_WIN_FLOOR=0.80`。
- **槽位拟合 `fitEpubToSlots`**（站点多出前書き/後記 → 段数不等 → 走不了直铺，也没有桥接译文可比）：
  - 在站点非空段里解「连续窗口 + 允许 1:k 合并（`EPUB_SLOT_GROUP_MAX=3`）」，DP 取「合并次数最少 + 段长 log 值相关性最高」。
  - **每个额外合并的槽位罚 `EPUB_SLOT_GROUP_PENALTY=0.05`**：不罚时 DP 会顺手多并段（真机 ch1 解出 3 处假合并，罚后只剩 1 处正确合并）。
  - 窗口外（前書き/後記）与并段的后续槽位**留空**，下标写进 manifest entry 的 `blankSlots`。
  - **短章不拟合**：任一侧 `< 6` 非空段且段数不等 → 直接拒绝（相关系数没有统计意义）。
- **`blankSlots` 白名单**：`verifyImport` 的 `evaluate` 只对**清单声明过的**槽位放行「站点有原文、译文为空」这一个方向（站点空段却塞译文照旧判错，未声明的槽位照旧严格判错）。`prepareEpubImport` 只在数组非空时写这个键——旧清单逐字节不变。
  - 站点侧 `updateChapterTranslation` 只校验段落条数，空字符串合法，所以「未覆盖槽位留空」在站点侧可接受。

### 测试

- `epub-import-test` **83/0**：新增「内容指纹兜底」段（无站点段数时仍按结构拒绝 / 配对正确 / 结构页进 extras / 段数与文本证据都不足时整本拒绝 / 等数区间按序补齐 / 译文相似度高的段数不等章直接配上且不算区间填补 / 段长同形才配上、段长倒序仍跳过 / **救援配对命中且选对章、乱序时不救而整本拒绝**）、「直铺段长闸门」3 条、「槽位拟合」18 条（窗口/并段/错位拒绝/短章拒绝/`blankSlots` 白名单/前後記留空）、`blankSlots` 契约 4 条（声明放行 / 未声明判错 / 只声明一半判错 / 反向塞译文判错）。
- `lg-align-test` 61/0、`daemon-test` 207/0、`quality-test` 38/0、`workspace-test` 59/0、`translate-test` 43/0、`crawler-test` 12/0 全绿。
- **18 本真实 EPUB 回归**：结构路径成功的书，传 / 不传 `siteCounts`+`siteLens` 结果逐字节一致（兜底未被误触发）。

### 文档 / 版本

- `docs/epub-alignment.md` 新增 §2.2「站点导出的扁平 EPUB（无分组条目）」（含段长先验与直铺闸门的理由）、§2.2.1「救援配对」、§3.10「槽位拟合 `fitEpubToSlots`」（含合并惩罚、`blankSlots` 白名单），参数红线加到 11 条；`AGENTS.md` 已知陷阱同步（内容指纹兜底 ⑥ 条 / 直铺必须过段长闸门）。
- `EPUB_PREP_CACHE_VERSION` → `v8`（对齐算法变了，旧契约 `v7` 缓存不能复用）；`daemon/version.mjs` → `v0.8.0-alpha.20`。

### 真机验证（婚活圣女 n8199ik，EPUB 覆盖站点 GPT 车道）

- `/lg/verify`（v8 冷跑）：`pair 449 / usable 439 / rejected 10`，`okCount 439 / total 439 / mismatch 0`，诊断行 `EPUB 导入：对齐 449 章，可提交 439 章（保留站点旧译 4438 段 / 并段 4257 段）`。**v7 时是 430 章**——救援配对（ch1）+ 槽位拟合把另外 9 章带回来。
- `lg-import` 全量 `limit=0`：**上传 439 / 失败 0 / 断点跳过 0 / 内容不符 0**，`import-state.doneCount = 439`。
- 回读抽查（`sync:false`，绝不触发 `forceSync` 整篇替换）：ch1（228 段 / 98 非空译文）、ch2、ch306、ch448 逐行一致 100%；ch1 的 13 个空/非空不一致槽位**全在 `blankSlots` 里**（前書き 3 + 正文并段后续 1 + 後記/插图链接 9）。
- 跳过章未被改动：ch52 / ch210 / ch426 与快照逐行 0 差异（覆盖率不足 50% 整章跳过，站点旧译原样保留）；ch452 / ch453 站点本来就没译（EPUB 侧是「该章节缺失。」占位），仍为空。
- 事故留档：本轮之前的 `sync=true` 误用触发站点 `forceSync` → `replaceChapterWithRemote` 把 ch1 原文从 209 段整篇换成 228 段、四车道译文清空；此后的所有回读一律 `sync:false`（`getChapterTask` 的默认值）。

## 未发布（user.js + daemon v0.8.0-alpha.19）

本轮只改油猴脚本（daemon 代码未改；版本号一并前移，保持 `/ping` 与 `@version` 对齐）。

### 功能

- **排队Sakura v2 / 排队GPT v2 新增「浏览器爬虫」面板设置项**（boolean，默认关）：勾上后生成的 **web** 任务串在 `forceMetadata` 之后插入 `useBrowserCrawler=true`（`level → forceMetadata → useBrowserCrawler → startIndex → endIndex`，对齐站点 `TranslateTaskDescriptor`），站点 worker 与 daemon 工作区都会按它抓源站原文（daemon 见 spec-16）。
  - `TaskUtils.webLinkBuilder` 增加可选尾参 `useBrowserCrawler`，`assignTasksSmart/assignTasksStatic` 透传；**只在 true 且源站在 `TaskUtils.CRAWLER_PROVIDERS`（syosetu/kakuyomu/novelup/hameln/alphapolis/pixiv，与 daemon 同一份白名单）时写标记**——未勾选 / 白名单外输出与旧版逐字节一致，不动已有任务串判重。
  - **文库任务永远不带**该标记（站点对 `wenku` 恒写 false）；「加入 Daemon 队列」模块保持原样（用户可在文本框里自己写任务串）。
  - 提示：站点目标需要页面装 addon 才能跑爬虫；Daemon 目标需要控制台「浏览器爬虫」已加载，加载不到逐章回退站点服务端同步。

### 测试

- `.e2e-collect-tasks` 全量 **27/0**（16 条基线 → H 段 4 条 + 排队修复 E/F/G 与缺省分级断言 7 条）：H 段验勾选后 web 任务串参数位置与内容、文库任务不带标记、白名单外源站（`mock`）不写标记、排队GPT v2 同样生效。
- `.e2e-daemon-queue-add` 47/0、`engine-test` 98/0 复跑全绿。

### 文档 / 版本

- `docs/cleanroom/spec-02` §4（builder 签名 + 白名单 + 只 true 时追加）、`spec-14` §4.1.1（第三种任务串格式与适用条件）、`docs/upstream-sync.md` ⑦（旧的「我们不做浏览器爬虫」结论更新为现状）。
- `ntr-toolbox-alpha.user.js @version` / `daemon/version.mjs` → `v0.8.0-alpha.19`；`node tools/.gen-dev.mjs` 重建 dev 构建。

### 修复（排队Sakura v2 / 排队GPT v2 排进来的条目比列表页少）

- **`StorageUtils.addJobs` 对齐站点 `addWorkspaceJob`（`web/src/stores/workspaceJob.ts`）**：同 task 未完成 → 跳过；已完成（有 `finishAt`）→ 覆盖成 `{task, description, createAt}` **重新排队**。旧实现一律跳过，队列没清空时以前跑完的书永远回不到队列；返回值改为 `{added, skipped}`。
- **本数按 `providerId/novelId`（`bookKey`）计**：提示里的「共 X 本小说」不再按书名去重——同名不同书会被并成一本。
- **缺省分级对齐站点 `whoami.hasNsfwAccess`**（JWT `role`/`crat`：角色 ≥ restricted 且账号满 30 天 → `level=0`「全部」，否则 `level=1`「一般向」）：游客不再因为默认发 `level=0` 被 401；请求 401/403 且分级是缺省值时回退 `level=1` 重试一次。
- **站点分页步长固定 20，`page/pageSize` 窗口不再错位**：新增 `TaskUtils.fetchWebList`——从当前站点页首条开始取，「单次撷取web数量」≠20 时跨页取再按偏移切片（第 2 页起不再漏可见页的前几条），`pageSize` 夹到 1..100（服务端上限）。
- **提示带统计**：`排队成功 : 共 X 本小说, 均分 Y 分段.（新增 N 个任务，已在队列跳过 M 个，常规模式已翻完跳过 K 本，无章节跳过 J 本）`（0 项不显示）——「少几条」能一眼看出是跳过还是没取到。常规模式**不**重排已翻完的书（站点语义，不加开关）。
- `docs/cleanroom/spec-02` §4/§5、`spec-04` §4 同步；`.e2e-collect-tasks` 在 27 条里含 E（已完成重排 / 未完成跳过）、F（同名不同书算两本）、G（page=2 + 30 条窗口不串页）、缺省 `level=1` 断言。

## 未发布（daemon v0.8.0-alpha.18）

本轮只改 daemon（油猴脚本未改）：EPUB 导入支持「一个 xhtml 装多章」的分组形态，并放宽「桥接残缺」的整章跳过。

### 修复

- **切分守卫收严 + NCX 嵌套 navPoint 漏条目**（真机回归：《poison sugar cookies 百合短編集》，JUSTSYSTEMS IchiTaro 导出，`toc.ncx` 里 3 个 `TOC_*` 锚点）：
  - NCX 的 `navPoint` **会嵌套**（父章里套子章）。旧实现用惰性正则 `/<navPoint…([\s\S]*?)<\/navPoint>/` 取块，父块会吃到第一个子 `</navPoint>`，中间的兄弟条目整个漏掉——该书 `text00004.html` 的 3 个锚点只拿到 2 个，「１」小节消失，613 段被切成 351+262。改为**按标签栈配对**（`<navPoint>` 入栈 / `</navPoint>` 出栈）。
  - 切分判定补两条守卫：① nav 里必须存在该文件的**裸父条目**（不带 `#` 的链接）——分组导出形态一定是「父条目 + 子锚点」；只有一串 `#fragment` 指向同一文件时那是**章内小标题**，切了会把一章拆成多章（该书正是如此，旧实现把 7 条目切成 9 条目）；② 锚点位置必须**严格递增**（乱序切片会重叠/丢段）。
  - `addSection` 顺带修 navTitles：`<text>` 里带前导 `>` 的标签（NCX 的 `<navLabel><text>` 被旧正则截在 `</text>` 之前的残余）现改为取整个 `<navLabel>` 块并剥标签，标题不再出现 `>わたしたちの秘密` 这种前缀。
- **EPUB 分组形态（一个文件装多章）整本拒绝**：站点目录常见形态是「N 个分组项（无 `chapterId`）+ 若干内容章」，导出成 EPUB 时同组各章被合进一个 xhtml，只在 nav 里留子锚点（`Text/chapter01.xhtml#ch1-s1`）、正文里留 `<h2 id="ch1-s1">`（真机回归：ひなととーか EPUB 40 文件 / 201 小节 vs 站点 40 分组 + 201 章）。旧 `parseEpub` 一个 spine 文件产出一条目（40）→ `alignEpubChapters` 第 2 段就报「EPUB 段耗尽而站点还有内容章」整本拒绝。
  - `parseEpub` 新增 `navSections`：收集 nav/ncx 里**带 `#fragment`** 的条目，同时记下**不带 fragment 的裸条目**（`navBare`）；某文件有 ≥2 个子锚点、有裸父条目、且**每个锚点 id 都能在正文里找到并严格递增**时按锚点位置切开，小节标题取锚点文案；文件本身先 push 一个 `paragraphs: []` 的**空正文分组项**（标题取 nav 顶层）对应站点那个无 `chapterId` 的分组项，两边分组数才能对齐。
  - 首个锚点**之前**的正文（书名/作者/标签/统计/简介头部）丢弃并记进 `droppedHeads`（诊断用；真机是 chapter01 的 9 段）。
  - 回归：旧形态（每章一个 xhtml，如鼬先生和飞猫先生 190 条目）行为不变。
- **桥接残缺的章不再整章跳过**：站点该章只有**部分**槽位有旧译时，`buildChapterParagraphs` 原本一律 `emptyBridge > 0` → 整章跳过；但若 EPUB 非空段数与站点原文非空段数**完全相等**（同一渲染来源的强证据），与「站点整章未译」走同一条直铺规则按序 1:1 铺进非空槽位，并置 `stats.directFill`。段数不等仍拒绝（不猜）。真机：ひなととーか 21 章只有零星槽位有旧译，旧逻辑可提交 180/201，改后 **201/201**。

### 版本 / 文档

- `EPUB_PREP_CACHE_VERSION` `v3 → v6`（v4 = 锚点切分，v5 = 部分桥接直铺，v6 = 切分守卫 + NCX 嵌套解析）；旧缓存必须失效。
- `docs/epub-alignment.md` 新增 §2.1「一个 xhtml 里装多章」与 §3.8「直铺（不猜的第三条路）」、§3.9「段数对不上时会怎样（旧 EPUB / 另一译本）」。
- `daemon/version.mjs` → `v0.8.0-alpha.18`。

### 测试

- `epub-import-test` 86→**142/0**：合成 EPUB 工具支持分组文件（nav 子锚点 + `<h2 id>`）与 NCX 形态（嵌套 navPoint / 无裸父条目 / 锚点乱序）；新增切分段（切成 2 组 + 5 章 / 分组项标题取 nav 顶层 / 小节标题取子锚点 / 段落切开 / href 带锚点 / 头部记账 / 切后可对齐零错误 / 锚点找不到则不切分且正文完整）+ 部分桥接直铺段（段数相等 → ok + directFill / 覆盖旧译 / 空段保持空 / 段数不等 → 仍跳过）+ NCX 段（嵌套不丢小节 / 标签无前导 `>` / 段数合计不变 / 无裸父条目不切分 / 锚点乱序不切分）。
- `lg-align-test` 61/0、`translate-test` 43/0、`quality-test` 38/0、`daemon-test` **207/0**（清空 `NO_PROXY` 后 `/proxy/test` 也通过）。
- 真实 EPUB 批量回归（7 本：恋爱迷途 / 外挂少女 / 夜は短し / 鼬先生 / poison sugar cookies / 夏の少女は還る / 阳台上有个裸体的少女）：条目数、分组数、段数**与改动前逐项一致**，`poison sugar cookies` 从「9 条目 / 2 切分小节」回到 **7 条目 / 0 切分**（段落总数仍 2198）。
- 旧 EPUB 兼容性模拟（真实站点 201 章 / 38,853 槽位语料，把新 EPUB 相邻段按确定规则合并还原「段数变少」的形态）：段数相等 → 201/201；少 11.7%（≈ 旧版 34,319）→ **199/201 可提交、62.7% 槽位覆盖、37.3% 保留站点旧译**；少 25% → 177/201。结论：**优雅降级，不整本拒绝、不错位**。

### 真机验证（书 `web:kakuyomu/2912051597321544119`，EPUB《恋爱迷途的两人，今天距离也太近了》新导出 595,976 字节）

- **段落全面对齐**：EPUB 按 `<h2>` 切 201 小节共 **38,853 段**，站点 `paragraphJp` 非空 **38,853**；**201/201 章段数逐章完全相等**（旧 EPUB 是 34,319，缺 4,534）。每文件小节数 vs 站点每组章数 **40/40 一致**。
- `/lg/upload`（base64 595,976 B）→ `/lg/verify`：`epubItems 241 / siteItems 241 / paired 201 / extras 0 / skipped 0 / usable 201 / rejected 0`，**201/201 章通过 · 内容不符 0 · 连接失败 0**（273s，链路全程 ECONNRESET 抖动，靠传输层重试 + curl 兜底吸收）。
- `/run lg-import`：先 `limit=1` 试跑（uploaded 1 / failed 0），再全量（**uploaded 200 / failed 0 / skipped 1**=断点跳过已传章），`/lg/import-state` → **doneCount 201**。
- 站点回读抽查 6 章（首/1/50/120/199/末）：槽位数与译文非空数**逐章完全相等**（336/180、380/205、260/134、472/238、547/274、435/218），译文已是 EPUB 版（人名「雏」）。

## 未发布（daemon + user.js v0.8.0-alpha.16）

上游同步 `1975630d → ef1deeeb`（33 提交，**线上已部署**；结论见 `docs/upstream-sync.md`）。契约面（`server/src`、`web/src/{api,model,stores,webKit.ts}`）零 diff、web-kit pin 换版后会话键未变——**daemon 代码零改动（仅版本号）**；站点前端把两个 pipeline 工作区整体重写，user.js 的工作区 DOM 依赖需要双结构适配。

### 兼容性修复（user.js）

- **工作区页面重写：naive-ui → `.task-item` 自绘卡**（`/workspace/{gpt,sakura}-pipeline` 都改走新 `WorkspaceView`，旧 `SakuraWorkspace` 移到 `legacy/`，只剩 `/workspace/sakura` 还在用 naive-ui）。新页没有 `.n-list-item` / `.n-thing-main__description` / `.n-thing-header__extra`，任务卡是 `div.task-item`、按钮文案在 `aria-label` 上、进度是 `role="progressbar" aria-label="章节翻译进度"`；重试按钮从「重试未完成任务」改成「重试失败」，且新页**不再渲染 records（`uncompletedJobs`）区块**。修复前「自动重试」在新页完全静默 no-op、置顶失效、SiteCheck 恒报 warn。
  - 新增 `TaskUtils.workspaceFlavor()` / `workspaceJobState()` / `workspaceUnfinishedCount()` / `findWorkspaceRetryButton()`：`pipeline` / `legacy` / `none` 三分支；未完成数在新页按任务卡进度条 `aria-valuenow < aria-valuemax` 计（卡片未渲染时回落 `jobs[]`：无 `finishAt` 且 `progress.finished < progress.total`），在旧页仍按「未完成」文案计。
  - 「自动重试」：新页每轮只点 1 下区段级「重试失败」（一次覆盖全部失败章节，不再按条数连点——旧页仍是连点语义）；置顶新页认 `.task-item [aria-label="移至队首"]`，旧页仍是 `.n-thing-header__extra`。
  - 「启动翻译器」的无效启动过滤（`TypeError: Failed to fetch`）同时认 `.task-item` 卡片。
  - SiteCheck「工作区任务条目」：新结构检查任务卡里有没有章节进度条，旧结构检查 `.n-thing-main__description`，各自给 ok/warn；没有任务条目时仍是「没看到任务条目」（info，不算变动）。

### 测试

- `.e2e-auto-retry.js` 17→**21/21**（新增新结构段：`.task-item` + 进度条 → 区段级「重试失败」只点 1 下 / 置顶按未完成数点 / 无失败按钮时不推进计数但重启仍触发 / `aria-label="停止"` 也能抑制 retry；旧结构用例全部保留）。
- `.e2e-sitecheck.js` 36→**38/38**（新结构：卡片缺进度条 → warn、补上 → ok；旧结构 warn/ok 用例保留）。
- `.e2e-translator-mgmt.js` 21→**23/23**（`.task-item` 卡片的无效启动跳过与上限）。
- 回归：`engine-test` 98/0、`.e2e-fill-paginate` 24/24、`.e2e-storage-utils` 8/8、`.e2e-collect-tasks` 16/16、`.e2e-workspace-backup` 53/53、`.e2e-panel-basics` 30/30、`.e2e-daemon-sync` 52/52（需先起 7343 stub）。
- 探针 `tools/.an-mem-report.js` 的 DOM 行数同时数 `.n-list-item` 与 `.task-item`（新页不再渲染 records，价值主要在 localStorage 体积本身）。

### 文档/版本

- `docs/upstream-sync.md` 基线换 `ef1deeeb`（2026-10-30）+ 新增本轮小节（工作区重写 / 契约零 diff / web-kit pin 核对 / packages 变化 / 路由 / 版本与验证）；「遗留风险」新增四条工作区双结构约定。
- `AGENTS.md` 已知陷阱新增「工作区两套 DOM 长期共存 / 新页没有 records / icon-only 按钮只有 `aria-label`」。
- user.js 与 daemon `version.mjs` 对齐 `v0.8.0-alpha.16`；`node tools/.gen-dev.mjs` 已重建。
- **真机只读验证通过**（9333 测试 profile，TM 存储 sha256 = dev 构建）：线上 `chunk-BQ4pSZTu.js` 里 `task-item` / `章节翻译进度` / `重试失败` / `移至队首` 全部在位、`n-thing-main__description` 已不在；`/workspace/gpt-pipeline` 面板版本 `v0.8.0-alpha.16`、空队列时 SiteCheck 报 `info` 不算变动；`/workspace/sakura` 仍是 `.n-list-item`×3 + `重试未完成任务`，legacy 分支未误伤。造真实任务去点「重试失败 / 移至队首」属写操作，按规矩不做，改由 `.e2e-auto-retry` J 段覆盖。

## 未发布（daemon v0.8.0-alpha.15）

本轮只改 daemon（油猴脚本未改）：Agent 新增 **`sync_source`** 写工具（官方爬虫同步源站原文）。

### 修复

- **导入链路的「连接失败」不再冒充「内容不符」**（n5731ie 试跑时 3 章「未过校验」实为逐章抓取瞬时失败的观感问题）：`verifyImport` 改为三态 `status: 'ok' | 'mismatch' | 'fetch'`，新增 `isRetryableFetchError`「还值不值得再兜一轮」分类器（凭据 `unauthorized` / 权限 `forbidden` / 4xx 一律不重试；`HTTP 5xx|429` 与传输层耗尽类（`fetch failed`/ECONNRESET/AbortError 超时/代理错误）重试）。校验阶段对**只失败的章**追加 2 轮重试（`FETCH_RETRY_ROUNDS=2`、间隔 2s 递增；成功章不重拉，检查轮 449 章十几分钟、重试轮秒级），仍失败记 `status:'fetch'` + 「连接失败（已重试 N 轮）」；内容不符（sha 漂移/行数/空模式）**不重试**——重拉一百次也一样。返回值新增 `mismatchCount` / `fetchFailed[]` / `fetchRounds`（`ok` 布尔保留）。
- 上传阶段同样兜 **1 轮**（`applyImportReport` 收尾只重传连接类失败章；`PUT chapter` 幂等，重传安全，`401` 走 need-auth 不在此列），仍失败进 `fetchFailed`。`prepareEpubImport`（EPUB 准备）也拆成「抓取阶段（含重试轮）+ 铺位阶段」，失败章诊断里单列 `fetchFailed`/`fetchRounds`，不再混进普通 skip。
- 观感与落库：runner/`/lg/verify`/CLI/UI 文案从「未过校验 N」改为「**内容不符 N · 连接失败 M**」（`⚠` 与 `✗` 分型日志），`log.log` 里连接失败章用 `⚠`；连接失败章存在时 run 标 **`failed`** 并提示「重跑即续传（已上传章不重复）」（用户选定：不标 done 假装成功，也不自动无限重试）。
- **`alignEpubChapters` 段循环越界崩溃**（EPUB 导入 hameln 真机首次触发）：EPUB 空正文条目（结构页/分卷页）比站点分组项多时段数不一致，`siteSegs[s]` 为 `undefined` → `reading '0'` 崩溃。修复：EPUB 多余组边界 pop 掉、对应结构页降级为 extras（「站点目录无对应分组条目，已跳过」）；`contentOf` 加 `!list` 保护；段循环以站点段为准，**EPUB 段耗尽而站点段还有内容章时报结构错误**（不再空对空误判成功 → 0 配对假成功）；一段失配后终止循环（后续段已无对齐基准，只报第一处）。
- 配套回归 3 例（`epub-import-test` 58→**62/0**）：多余结构页降级 extras（hameln 场景复现：108 条目含「目录」页 vs web 105 章无分组）、结构页登记 extras + 配对正确、站点分组多出 = 结构不符拒绝（不猜）。
- **`alignEpubChapters` 尾段尾部多余条目**（EPUB 导入 n4022fq 真机触发）：EPUB 书尾有站点目录没收的「后记/番外」时，尾段内容章数不齐整本拒绝。修复：**最后一段**且站点侧确有内容章时，从尾部剥离多余条目进 extras（「站点目录里没有对应章节」），其余正常配对——与卷首多余分支对称的启发式。纯结构层面无法区分「尾部多余」与「中间插入」，错位由下游兜底：已译章桥接相似度低 → 整章跳过；未译章直铺要求逐章非空段数全等。`epub-import-test` 62→**75/0**（尾剥/后记进 extras/中间插入按尾剥+已知局限/站点尾段多出拒绝 4 例）。
- **`buildChapterParagraphs` 无桥接直铺**：站点该章还没译过（`oldParagraphZh` 全空，hameln 36/47/48/83/104 五章真机确认：旧译 0 段、站点导出为「Gpt翻译缺失。」占位）时没有旧译可定位——但 EPUB 非空段数与站点原文非空段数**完全相等**（74/74、52/52、88/88、111/111、193/193，同一渲染来源）即可按序 1:1 铺进非空槽位（空段槽位保持空，满足契约），不再强求桥接。数量对不上、或 bridge 非全空但长度不符（真拆行异常）仍拒绝（不猜）。`prepareEpubImport` 相应放行「bridge 长度不符」章到该分支（此前直接整章 skip）。`epub-import-test` 62→**69/0**（直铺命中/空槽保持/全空数组/数量不符拒绝/拆行异常拒绝 5 例）。
- **回读「假名残留」只数假名字母**：原正则 `[\u3040-\u309f\u30a0-\u30ff]` 把 `・`(U+30FB 中点)、`ー`(U+30FC 长音)、`ヽヾゝゞ`(U+30FD/FE、U+309D/E) 与组合浊点都算成假名，而中文译名/拟声里这些是正常排版（「迷宫・海斯洛斯」「啦〜」）→ 指标几乎全是误报、失去意义。改为 `[\u3041-\u3096\u30a1-\u30fa]`（平假名/片假名字母），实测 n5731ie 2646 → **41 行**（余下 41 行均为书里刻意引用的日文：片假名写法梗、「あ行/た行」、「手も足も出ない」等）。`lg-align-test` 52→**53/0**（新增「・/ー 不算，假名字母才算」用例）。
- **EPUB 卷首「目录/nav 页」被当成卷边界 → 整本结构拒绝**（n2952hf 真机触发）：EPUB 190 条目 = 书名页（有正文）+ 目录/nav 页（空正文）+ 13 卷标题 vs 站点 188 项（13 个分卷分组）。`alignEpubChapters` 原先「多余的组边界一律从最大下标 pop」，把**最后一卷**当多余摘掉 → 从第 2 段起所有段错开一位，报「第 2 段结构对不上：EPUB 有 0 个正文章 / 站点有 8 个可上传章」。修复：先摘**可识别的目录页**（`nav/toc/contents` 的 href 或标题，从头部 shift 进 extras），再退回旧的尾部 pop；结构页仍登记「EPUB 结构页（站点目录无对应分组条目，已跳过）」。`epub-import-test` 99→**102/0**（新增卷首目录页不占卷边界 / 登记 extras / 跨卷配对 3 例）。
- **EPUB 段落匹配下限 0.35 → 0.20（`EPUB_MATCH_FLOOR`）**：EPUB 与站点旧译常常是**同一日文原文的两次独立翻译**（措辞不同、逐句相似度只有 0.20~0.35，却仍是正确同句），0.35 会把整章判成「对齐置信度不足」跳过。实测 n2952hf（175 章）：0.35 → 仅 38 章可提交；0.20 → **171 章可提交**（覆盖率 min 0.55 / avg 0.73 / max 0.92），抽检 0.20~0.35 的低分对全部为正确同句（「其中之一，便是天生的容貌。」↔「其中一道，就是与生俱来的容貌。」0.27）。未匹配槽位仍保留站点旧译（不丢内容），章节覆盖率门槛 `minCoverage=0.5` 不变；`alignParagraphs` 自身默认 floor 保持 0.35（LG 对齐等调用方语义不变），只有 EPUB 铺位走新常量，且可用 `floor` 选项覆盖。`epub-import-test` 新增「另一译本默认门槛可铺位 / 显式 0.35 仍跳过」2 例。
- **EPUB 段落对齐加「长度先验」+「等段数强制 1:1」，匹配下限 0.20 → 0.32**（`EPUB_MATCH_FLOOR`，从此它是「相似度 + 长度加项」的**总分**门槛，不再等于相似度门槛）。另一译本逐句措辞完全不同时 Dice 相似度趋 0，DP 一个都配不上，靠两条新信号补：
  - **长度先验**（`EPUB_LEN_WEIGHT=0.25` / `EPUB_LEN_TAU=0.25` / `EPUB_LEN_GATE=0.8` / `EPUB_MIN_SIM=0.05`）：同一句的两次独立翻译段长高度接近——真机语料测出正确配对 `|Δln(段长)|` 中位 **0.098**（p90 0.288），错位配对 0.526；`|Δln|≤0.35` 时正确配对占 97%、错位只占 30%。于是段长比超闸门直接否决、接近则最多加 0.25 分参与 DP；`minSim` 挡住「纯靠长度蒙」的配对，短句仍只认完全相等（不吃长度加分）。
  - **等段数强制 1:1**：本章有精确锚点时，某一段（锚点之间 / 锚点外到章首章末）EPUB 段数与槽位数**完全相等** ⇒ 单调对齐的唯一解就是按序 1:1，不必再看相似度。整章一个锚点都没有时**不做**（那等于纯按位置猜）。
  - 实测语料（3 章 257 槽位，站点旧译 vs EPUB 另一译本，n2952hf ch42/92/139）：99 → **113** 槽位配上（ch42 23→25、ch92 44→**54**、ch139 32→34），ch92 覆盖率 41.5%→**50.9%**（跨过 `minCoverage=0.5`，从跳过变可提交）。真机确认（控制台经 CDP 全 UI：选 `.epub` → 校验，v3 缓存重算）：**可提交 171 → 172 章**、`172/172 章通过 · 内容不符 0`；跳过 3 章 = ch42 25/62、ch139 34/89、ch157「EPUB 非空 232 / 站点原文非空 241，段数对不上」。等段数强制新增的 9 对逐条核对：7 对明显正确同句，2 对是章末短感叹句（同段内其余配对由相似度独立命中、位置一致）。
  - **假配对对照**（把语料 EPUB 段落随机洗牌后重跑）：长度先验让「低文本证据（dice<0.2）配对」从 0 涨到 8，但洗牌后只剩 4 对（与基线同级）；更激进的参数（w=0.30/gate=0.6/floor=0.30/minSim=0）能到 128 槽位，但洗牌低证据配对暴涨到 41 对、真机出现 `原来这就是大家都走过的必经之路` ⟷ `可是，这种感觉…`（sim=0）的错配，**故不采用**。另测得 char bigram 余弦与 Dice 在相同覆盖率下配对差集 0/0（换度量无收益），一元 TF-IDF 余弦 12 增 12 减（净收益≈0）。
  - `alignParagraphs` 默认仍全关（`lenWeight=0 / lenGate=0 / forceEqualGaps=false`），只有 `buildChapterParagraphs` 开启；`EPUB_PREP_CACHE_VERSION` bump 到 **v3**。`epub-import-test` 102→**118/0**（长度加项可配 / 等长无关不配 / 超闸门否决 / 短句不吃加分 / 默认关闭复现旧行为 / 等段数强制 / 无锚点不强制 / 强制后整章可提交 等 16 例）。
- **EPUB 准备缓存带版本号**（`EPUB_PREP_CACHE_VERSION=v3`，文件名 `.epub-prep-<book>-<sha>.v3.json`）：缓存原先只按「书 + EPUB sha」命中，改了对齐算法/门槛后仍复用旧契约（改完 0.20 仍拿到 38 章的旧结果，白跑一整轮校验）。以后动对齐逻辑（含长度先验参数、等段数强制）要 bump 这个常量。
- **`tools/cdp.mjs setfiles` 改用 DOM nodeId**：Chromium 对 `Runtime.evaluate` 拿到的远端对象报 `Object id doesn't reference a Node`，改为 `DOM.getDocument` + `DOM.querySelector` 取 `nodeId` 后 `DOM.setFileInputFiles`，再用 `DOM.resolveNode` 回读文件名（真机塞 EPUB 时验证）。

### 真机验证（书 `web:hameln/312927`，EPUB《爱鸟少女与禁翼生活的建议》0.78MB）

- EPUB 108 条目（书名页 1 段 + 简介 5 段 + 目录空页 + 105 正文章）→ 修复后 `paired=105 / usable=100`；5 章 skip（36/47/48/83/104）→ **无桥接直铺上线后 5 章全部可提交，usable=105、0 skip**；3 个结构页进 extras。
- `/lg/verify` 通过（契约 txt 20961 行 → 直铺后 22082 行）→ 首轮 lg-import 100 章 0 失败 → 直铺后第二轮 **105/105 上传、0 失败**。
- 整本回读 **105/105 章一致**（mode=contract，站点侧假名残留 17 行提示；回读清单 105 章 22082 行，全章用契约切片构造）。
- **书 `web:syosetu/n4022fq`（EPUB《外挂少女的异世界寻妹之旅》0.61MB）同轮闭环**：EPUB 155 条目 / 站点 153 项（10 个分卷分组）→ 对齐 143 章可提交 142（书名页 4 段与后记 10 段进 extras）；1 章按设计跳过（ch143「137。结束了。」：站点原文非空 37 段 vs EPUB「完。」27 段，数量对不上不猜）。站点全书未译 → 全部走无桥接直铺。lg-import 试跑 2 + 全量 140 = **142/142 上传、0 失败**。
- **ch143 人工确认补传**：站点该章原文 61 槽位（非空 37）逐段核对 = EPUB「完。」27 段 +「后记」10 段（即站点把后记并进了末章，EPUB 拆成独立条目——正是尾剥把它进 extras 的那篇）。手工构造 61 行契约（空段模式按站点原文槽位，jpSha1 取站点原文 sha1）走 lg-import 单章上传成功；整本回读（142 契约切片 + ch143 真译文）**143/143 章一致**（假名残留 7 行：6 行既有 + 后记末段「辛苦啦〜」的 U+30FC 长音符，属正常中文用法非假名残留）。

### 真机验证（书 `web:syosetu/n5731ie`，EPUB《维拉卡的魔女_译文》5.1MB）

- **EPUB 尾部数据缺陷 → 结构对齐整本拒绝**：EPUB 465 条目 / 站点 465 项（13 个分卷分组）前 13 段逐段等长，仅末段 EPUB 39 章 vs 站点 40 章。内容级排查（对站点旧译做桥接覆盖率）定位三处：①「迷宫・海斯洛斯」在 EPUB 里有**两个译本**（384 段 / 400 段，非包含关系，覆盖率 0.93 / 0.96）；②「海斯洛斯的洗礼」有一条 **1 段「该章节缺失。」占位**（站点缺译标记混进 EPUB）与一条真内容（380 段，0.96）；③站点比 EPUB 多 3 章（#450–#452，站点侧 `oldParagraphZh` 全空 = 从未译，EPUB 也没有）。按「不猜」原则未改库代码，用「过滤 EPUB 侧重复版(460)/占位(461) + 站点目录截到 #449」喂给库自带 `alignEpubChapters` 完成配对（462→#447、463→#448、464→#449，其余 34 章按序），契约 `uploads/.epub-vira-n5731ie.txt`：**449 章 / 232915 行、0 跳过**（保留站点旧译 14055 段、并段 6026 段）。
- 说明：该 EPUB 与站点原有译本是**同一原文的另一版译文**（多数段落一致、少数用词不同，如「鼹鼠村」vs「莫尔村」），按用户要求以 EPUB 版覆盖 #1–#449 的站点译文；#450–#452 保持未译现状。
- lg-import：试跑 3 章（376/345/347 行）后全量 **432/432 上传、0 失败**（另 17 章命中断点跳过 = 与既有 chunk 内容 sha 相同），校验阶段 449/449 全过（首轮试跑的 3 章「未过校验」为逐章抓取瞬时失败，重跑自愈；**这一观感问题已由本轮「连接失败 vs 内容不符」分账 + 校验/上传重试修掉**）。
- 整本回读：站点导出 452 块 vs 回读清单 449 章 → 把 #450–#452 按站点实际内容（各 1 行 `Gpt翻译缺失。`）补进清单后 **452/452 章一致**（mode=contract，修正 kana 判定后假名残留 **41 行**，全部为书中刻意引用的日文）。
- **「连接失败 vs 内容不符」分账真机复跑**（契约 `.epub-vira-n5731ie.txt` 切前 40 章 / 20115 行 → `/lg/verify`，真实代理链路）：**40/40 通过、内容不符 0、连接失败 0、重试轮 0**（91.7s，约 2.3s/章），应答带 `mismatchCount/fetchFailed/fetchRounds` 与「全部章节通过，可提交」——确认新分账不会把链路抖动误报成内容错、成功路径也不会触发多余重拉。

### 真机验证（书 `web:syosetu/n2952hf`，EPUB《鼬先生和飞猫先生》0.75MB，**控制台经 CDP 全程 UI 操作**）

- 站点该书已有 175 章旧译（另一版译文：同一日文原文、措辞不同），与 EPUB 逐句相似度 0.2~0.7。EPUB 190 条目 / 站点 188 项（13 个分卷分组）→ 卷首目录页修复后对齐 **175 章**（书名页 5 段 + 目录页进 extras）。
- 门槛对照（同一份 EPUB、同一份站点目录）：`floor 0.35` → 可提交 **38 章**（137 章报「对齐置信度不足」）；`floor 0.20` → 可提交 **171 章 / 跳过 4 章**（2~3 章覆盖率不足、1 章站点未译且 EPUB 段数对不上），契约保留站点旧译 4424 段、并段 3921 段。
- `/lg/verify`（面板「校验」→ 真实代理链路）：**171/171 章通过、内容不符 0、连接失败 0、重试轮 0**、疑似未翻 128 行（EPUB 本就夹着若干日文行）。准备+校验约 9 分钟（175 章抓取 + 171 章复核，≈2.4s/章）。
- lg-import（面板「提交通过章」，限章数 0）：**171/171 上传、0 失败、0 跳过、0 连接失败**，8.2 分钟（≈2.9s/章；链路仍频繁 ECONNRESET，全部被传输层重试 + curl 兜底吸收，未出现失败章）。`/lg/import-state` → `doneCount=171`。
- 站侧抽查（ch12 / 14 / 50 / 100 / 175）：EPUB 该章段落 50/68、43/84、42/59、52/91、221/275 已在站点译文中「近乎原文命中」（其余槽位按设计保留站点旧译或并段），确认覆盖生效。

### 功能

- **`sync_source({book, scope, chapterId?, force?})`**（Agent 写工具，需审批）：站点原文为空/目录缺章时，用官方爬虫（外部 auto-novel GPL crawler，运行时动态加载）抓源站并写回站点——**只同步原文，不翻译不上传译文**。`scope=meta`：抓源站元数据写目录（非 sync 语义：仅追加、已有条目变化拒绝、空目录拒绝）；`scope=chapter`：抓单章正文写回（`force=false` 默认：站点已有源文则返回 `exists` 跳过不覆盖；`force=true`：先 PUT、404 再 POST，审批预览明示「会覆盖」）。守卫：仅 web 六源站；`scope=chapter` 必填 `chapterId`、`scope=meta` 禁传；爬虫未装配报配置指引。空章节（0 段）在写站点前拒绝（`crawler_empty_chapter`），写回 `error` 归一 `site_write_failed`，**不静默回退站点服务端同步**。
- **并发安全**：执行时取同书**书锁**（holder 角色 `agent-sync`，与翻译/其它运行器互斥，`finally` 释放）；`CrawlerService` 新增**共享爬虫锁 `runExclusive()`**——工作区 `prepareBook`/`prepareChapter` 与 Agent 的 `syncMeta`/`syncChapter`/`getMetadata`/`getChapter` 全部串行进入（官方爬虫不保证可重入）；工作区 lane 自己的 `#withCrawlerLock` 保留（双保险）。
- **`read_chapter` 配套提示**：返回新增 `sourceEmpty`（原文段数 0 或全空白段）与 `hint`（指引调 `sync_source` 后重读）；工具描述同步补充「读 → 发现空 → sync_source → 重读 → 必要时 run_translate」闭环。`read_chapter` 仍严格只读（`sync:false` 不变）。
- `index.mjs`：Agent `ctx.deps` 注入 `crawler`（现有 `crawlerService` 实例）。

### 测试

- `agent-test` 34→**46/0**（sync_source 段：单章 created/exists/写回 error、meta updated、空章节拒绝、六源站与参数守卫、爬虫未装配、书锁冲突不发起抓取、异常后锁释放、需审批 + preview 只读本地状态不触发抓取；read_chapter 段：`sourceEmpty` 空数组/全空白判据与非空回归）。
- 回归：`crawler-test` 12/0、`workspace-test` 59/0、`locks-test` 18/0、`daemon-test` 206/1（1 例基线既有）、`.e2e-workspace-gui` **93/93**。
- **连接失败分账 + 重试**：`lg-align-test` 53→**61/0**（分类器 5xx/429 重试 vs 4xx/凭据/权限不重试；校验连接失败 → 只重拉失败章且不计 mismatch；持续失败 `status:'fetch'`/`mismatchCount:0`/`fetchRounds:2`；sha 漂移与 HTTP 404 不触发重试（断言调用次数）；上传重试成功后 `uploaded=3/failed=0`；上传持续失败 `fetchFailed` 单列；4xx 上传不重试；runner 文案含「连接失败」不含「未过校验」且 run=`failed`、续跑只补该章）；`epub-import-test` 75→**86/0**（EPUB 抓取重试轮成功 → `fetchRounds=1`、进度文案「连接失败 1 章，重试第 1/2 轮」、被重拉 3 次；持续失败 → 章 `status:'skip'+fetch`、诊断 `fetchFailed`/`fetchRounds` 单列、其余章照常可提交）。
- 回归：`daemon-test` 205→**206/1**（`/lg/verify` 应答新增 `status/mismatchCount/fetchFailed/fetchRounds`；1 例 `POST /proxy/test 死代理` 为本机 `no_proxy` 环境所致基线既有，非本轮改动）、`quality-test` 38/0。

## 未发布（daemon v0.8.0-alpha.15）

本轮只改 daemon（油猴脚本未改）：Agent 新增 **`sync_source`** 写工具（官方爬虫同步源站原文）。

### 功能

- **`daemon/epub-import.mjs`**（新模块，纯函数为主）：内存解析 EPUB（只依赖内置 zlib：中央目录定位 + stored/deflate 按需解压，条目/字节上限，无 npm 依赖）→ 读 OPF/spine/nav 标题 → `alignEpubChapters` 按「分组锚点」（站点无 `chapterId` 的卷/分组项 ↔ EPUB 空正文项）对齐章节，首段多余条目（书名页等）跳过并上报，段结构不符**整本拒绝**（不错位上传）→ `alignParagraphs` 段落级对齐（精确锚点 LIS 保单调 + 锚点间带状 Needleman-Wunsch，Dice 字符 bigram 相似度，短文本防误配：归一化 <4 字只认完全相等）→ `buildChapterParagraphs` 铺回站点槽位：**长度与空/非空模式必须与 `paragraphJp` 完全一致**（站点契约），EPUB 未覆盖的槽位保留站点现有译文（bridge，不丢内容不造假），EPUB 多出的段并入前一个已匹配槽位，覆盖率 <50% 或桥接缺失整章跳过并上报（不猜）。
- **`prepareEpubImport`**：整本准备（站点目录 + 逐章 `chapter-task`，`sync:false`）→ 产出**契约格式 txt + manifest**（与 `export-src` 同构，`source:'epub'`），之后完全复用既有 `verifyImport` / `lg-import` 断点续跑 / `applyImportReport` 链路，401 归一 `need_auth`。上传契约不变：`POST .../translate-v2/gpt/chapter/{ch}`，`paragraphsZh.length == chapter.paragraphs.size`。
- **server**：`/lg/upload` 支持 `.epub`（base64 → Buffer，解码后仍限 20MB，扩展名白名单加 `.epub`）；`/lg/verify` 识别 `.txtPath` 为 `.epub` 时**不需要用户清单**——自动跑 `prepareEpubImport` 生成契约 txt + manifest 落 `uploads/`（按 书 key + EPUB sha1 缓存，二次校验秒回），再走与 txt 完全相同的逐章校验；应答带 `convertMode:'epub'` + 诊断（对齐章数/保留旧译段数/并段数/跳过章原因）。EPUB 路径拒绝附带 `manifestPath`（daemon 自动生成，防拿错清单）。
- **UI**（导入/回读面板）：文件选择器收 `.txt,.epub`；选了 EPUB 自动切「EPUB 模式」（清单选择器禁用，提示 daemon 生成）；校验报告显示 EPUB 诊断行；提示文案明确**提交会覆盖站点现有译文**；回读面板选 `.epub` 时先经 `/lg/verify` 生成契约译文再回读比对。
- **EPUB 回读全书清单**：契约 txt 只含可提交章（如 421/451），而 `lg-readback` 按块数与站点整本导出硬核对，直接拿契约清单回读必然报「块数不符」。`buildEpubReadbackManifest` 用准备阶段抓到的「站点现有译文」（`bridgeLines`）把跳过章补齐成全书清单（这些章本地切片本就来自站点，回读必然一致、不误报；无旧译的章补 `GPT翻译缺失。` 标记行，与站点导出的缺失标记同判一致）；`runEpubPrepare` 幂等落盘 `<契约名>.readback.txt(.manifest.json)`，`/lg/verify` 应答带 `readbackTxtPath/readbackManifestPath`，UI 导入面板「回读校验」与回读面板 EPUB 分支优先用回读清单。

### 测试

- `daemon/epub-import-test.mjs`（新，58/0，纯离线）：合成 ZIP/EPUB 夹具（手写 stored/deflate、EOCD 注释、中央目录损坏/越界、不支持压缩方式）；实体解码/`<br>` 拆段/嵌套标签/nav 标题优先 h1；spine 顺序；相似度边界；分组锚点对齐（多余条目/结构不符整本拒绝）；段落对齐（等数 1:1 / EPUB 少（并段）/ EPUB 多 / 改写句 / 重写幅度过大不跨槽错配）；铺位（空段模式保持/保留旧译/并段/空桥接跳过/缺译占位跳过/覆盖率门槛/minCoverage=0 兜底）；`prepareEpubImport` + `verifyImport` 契约闭环（合成假 client 全绿）；`buildEpubReadbackManifest`（跳过章补 bridgeLines / 缺译章补标记 → 全书清单）。
- `daemon-test` 200→**205/2**（EPUB 段：种桥接旧译 → `prepareEpubImport` 直调对齐 mock → `/lg/upload` base64 落盘与 20MB 解码上限 → `/lg/verify` 自动生成契约文件 + 缓存命中 → `/run lg-import` limit=1 只传 t1 且 preview 全为 EPUB 译文）。2 例失败为**基线既有**。
- `.e2e-lg-gui` mock 车道 **42/42**（UI 改动后回归：txt/sitefmt/readback 三段全绿）。
- 真机只读验证（`web:syosetu/n5731ie` + `维拉卡的魔女_译文.epub`）：451 章对齐、覆盖中位数 0.93；EPUB 多出的「序章」跳过并上报。结果见 `daemon/.probe-epub-verify.json`。
- 真机整本导入/回读闭环：447 章校验全过 → 逐章上传 **447/447 成功**（断点续跑、内容 sha 换版重传均验证）→ 整本回读 **449/451 一致**（仅 ch450/451 两章因站点译文与原文段落数不一致被跳过，回读如实报不一致；`translate --level expire` 全库仅剩这两章，其余 447 章全部视为最新）。

### 文档/版本

- `daemon/README`（导入面板 EPUB 用法）、`docs/architecture.md` 模块地图同步；daemon `version.mjs` → `v0.8.0-alpha.14`。

## 未发布（daemon v0.8.0-alpha.13）

本轮只改 daemon（油猴脚本未改）：Agent 新增两个**章节级只读工具**。

### 功能

- **`list_chapters`**（Agent 只读工具）：列章节目录——总章数、`chapterId`、标题（原文/译文）、卷归属、原文目录时间（web 的 `toc[].createAt`）、书籍更新时间（web = 站点 `syncAt`；文库 = `latestPublishAt`；站点没给就是 `null`，**不用 daemon 本地进度时间冒充**）。文库可传 `volumeId` 只看某卷；`offset/limit` 分页（默认 100，上限 500）。**只取目录，不抓整本正文/对齐对**。
- **`read_chapter`**（Agent 只读工具）：读**单章**原文 + 译文，按段对齐（`jp` = 日文原文、`zh` = 该译者的译文；缺译处空串、空段保留、段号 `n` 从 1 开始不塌陷）。底层只调 `getChapterTask(..., { sync: false })`，**不触发原文同步、不写库、不写站点、不需审批**。带 `glossaryId` / `oldGlossaryId` / `translationCurrent`（`oldGlossaryId === glossaryId`，与站点「已是当前术语表译文」同判据）。
- `SiteClient.getChapterCatalog()`：新增只读目录方法（web 走 `GET /api/novel/...` 元数据 + `translate-v2` toc；文库走 `GET /api/wenku/...` + 逐卷 `translate-v2` toc），是上面两个工具的唯一数据来源。

### 测试

- `agent-test` 21→**34/0**（新增章节级只读工具段：web 目录字段/分页截断/参数归一、文库卷过滤、只取目录不抓整本、原文译文按段对齐与缺译空串、`translationCurrent` 判据、`sync:false` 与参数透传、缺参/不存在报错、不需审批）。
- `daemon-test` 195→**200/2**（mock 集成：`list_chapters` web 目录含原文时间与书籍同步时间、分页截断、文库卷过滤；`read_chapter` 未译章译文为空串、已译章回读提交内容并判定 `translationCurrent`）。2 例失败为**基线既有**（`/proxy/test` 死代理对比的环境敏感例、`serve` 端口持久化子进程例），改动前同样失败。mock 新增 `mock-trans-cat*` 夹具（目录带 `createAt` + `syncAt`）。

### 文档/版本

- `daemon/README`（Agent 只读工具清单）、`docs/architecture.md` §4.7 同步；daemon `version.mjs` → `v0.8.0-alpha.13`。

## 未发布（daemon v0.8.0-alpha.12）

本轮只改 daemon（油猴脚本未改），三个控制台改进：

### 功能

- **端点改名**（设置页）：端点卡片标题行新增「改名」按钮，`POST /settings/rename-worker {from,to}` 服务端原子迁移——`workers[].id`、`workerOff` 键与三处选择键（`llm.workerId` / `agent.llm.workerId` / `workspace.workerId`+`secondaryWorkerId`）一起改，成功后重载整池；重名 409、不存在 404、`POOL_DIRTY` 时 UI 先拒绝（改名会重载整池）。id 是全链路关联键，此前改名只能删了重建并逐处重选。
- **批量添加自动测试**（设置页）：「生成端点」后对每个新卡片**逐个直发一次测试**并汇报「测试通过 N / 总数」；配套 `/workspace/test-worker` 支持内联 `worker` 对象（不查池、不要求先保存），未保存的新卡片「测试」按钮也从禁用改为可点（拿当前表单值直测）。
- **跑完即停**（GPT 工作区）：两张端点卡各加「跑完即停」按钮（`/workspace/control {action:'stop-after-book', lane}`）——lane 级一次性标记，**当前任务跑完（无论成败）后不再领取下一个**，不中断当前任务（与「暂停」abort 当前 lane 相区分）；标记随后自动解除，`start`/`pause` 清掉它；等待书锁的 lane 置位后立即生效（不必干等 15s 重试）。状态行显示「跑完即停：当前任务结束后不再领取」。

### 测试

- `workspace-test` 57→**59/0**（跑完即停：结束后停且标记自动解除 / 中途取消恢复领取）。
- `daemon-test` 194→**197/0**（rename 原子迁移全矩阵：重名/缺端点/同名不动/停用态与选择键跟迁；test-worker 内联直测 + 缺端点 404；stop-after-book 未运行 409 与 lane 校验）。
- `.e2e-workspace-gui` 93→**93/93**（「测试」按钮选择器按文案匹配——卡片新增「改名」ghost 按钮后旧的下标取法会点错；补「改名按钮存在」断言）。CDP 实测：卡片「测试」真发请求出结果、改名后 workers/显示名/翻译选择跟迁。
- 回归：`pool-test` 34/0、`quality-test` 38/0。

### 文档/版本

- spec-14 §6（端点卡按钮 + stop-after-book 语义）、spec-15 §6.1（改名按钮/测试按钮语义/批量自动测试）、daemon/README（设置页端点池、工作区端点选择与启停）同步；daemon `version.mjs` → `v0.8.0-alpha.12`。

## 未发布（daemon + user.js v0.8.0-alpha.11）

上游同步 `4f3f8e43 → 1975630d`（18 提交，**线上已部署**；结论见 `docs/upstream-sync.md`）。契约面（站点 API/工作区存储/认证端点）零变化、web-kit 搬进独立仓库后会话键未变——**daemon 代码零改动（仅版本号）**；两处站点前端 DOM 变化修在 user.js。

### 兼容性修复（user.js）

- **列表分页双结构**：`/novel` 列表页 2026-10 起用 web-kit XPagination（`nav[aria-label="分页"]` + 原生按钮、原生 `disabled`），旧 `.n-pagination` 选择器全线失配 → 新增模块作用域共享 `SitePagination`（先认旧 `.n-pagination` 再认新 nav，两种回落都保留——评论区仍是旧结构）；「填充术语表·自动翻页」与「站点自检·列表页分页结构」（检查报命中结构 + 下一页按钮在位）同走它。修复前真机自动翻页只填第一页、SiteCheck 分页误报。
- **统计 span 兼容无「百度」段**：上游 2026-05 `d5f259b2` 移除百度翻译入口后统计文案是「总计 / 有道 / GPT / Sakura」，我们的正则五个月来在线上永不匹配（排队Sakura 站点目标报「无法找到统计信息」、排队GPT Daemon 目标静默回落整本）→ 两处 `statsRe` 的「百度」段改为可选组，捕获组索引两种格式下不变。
- 探针 `.probe-real-fill-recon.js` 改双结构识别（分页 flavor 报告 + 双结构点击实测 + 三键会话命中报告）。

### 测试

- `.e2e-fill-paginate.js` 21→**24/24**（XPagination 三页翻完 / 末页原生 disabled 停 / 单页不翻；naive-ui 与 button 回落用例保留）。
- `.e2e-sitecheck.js` 33→**36/36**（XPagination 结构 ok 且明细报新结构 / 缺「下一页」按钮 warn；naive-ui 用例保留）。
- `.e2e-daemon-queue-add.js` 45→**47/47**（统计 span 无百度与有百度解析等价、统计值驱动分段而非整本回落）。
- 回归：`.e2e-collect-tasks` 16/16、`.e2e-daemon-sync` 52/52、`engine-test` 98/0、`daemon-test` **194/0**（含 alpha.10 新用例；上轮注记的 `/proxy/test` 环境敏感项本轮通过）。

### 文档/版本

- `docs/upstream-sync.md` 基线换 `1975630d`（2026-10-25）+ 新增本轮小节（契约零变化 / web-kit 搬家核对 / 分页 DOM 替换 / 百度段存量断裂 / 无影响项清单）；`AGENTS.md` 陷阱新增双结构与可选百度约定；spec-04 同步填充术语表与排队 v2 的选择器描述。
- user.js 与 daemon `version.mjs` 对齐 `v0.8.0-alpha.11`（alpha.9/10 已被同期 daemon 修复占用）；`node tools/.gen-dev.mjs` 已重建。

## 未发布（daemon v0.8.0-alpha.10）

本轮只改 daemon（油猴脚本未改）。

### daemon：模式化导入（补抓新任务 / 完成同步·双向）+ 两个控制台按钮

事故救援后发现两个真实缺口：补抓跳过已有行 → 站点在新完成/新增的任务没有单独入口对齐；默认筛选「待处理+运行+失败」藏住 done 行曾让用户以为「已完成部分丢了」（筛选项切「已完成」即可见；「清空已完成」按钮本来就有，本轮不动）。
- **模式化导入机制**（`workspace-runner.mjs`）：「手动同步工作区」的强推通道（`POST /workspace/request`）新增 `mode` 参数——`additive`（补抓新任务）/ `doneSync`（完成同步·双向），非法 400；对应一次性标记存 `config.workspaceModesOnce`（15 分钟过期，互相独立、可并存；同一份快照上叠加执行）。消费规则：下一份**可读且 origin 可信**（与墓碑守卫同一 `#snapshotOriginTrusted` 判定）的快照才执行并消费标记；不可读快照、未置模式、origin 不可信均不消费（mock 应答只镜像，按钮可重试）；全部过期时顺手清掉陈旧配置
- **补抓 additive**：`jobs[]`/`records[]` 里任务串在队列中不存在的 → 走现有新增分支（pending / done / failed fromRecord）；已存在的行**任何字段都不动**（状态/进度/描述/顺序/siteCreateAt 全跳过，计数入 `skippedExisting`）；整轮**不做墓碑、不复活、不重排**
- **完成同步 doneSync（双向）**：拉回——快照判定已完成 + daemon 行 pending/failed → 标 done（running 不动；（running 不动；jobs 与 records 双源都查，站点记录确认完成也收）；写回——daemon 里**全部** state=done 的站点行重发幂等 `complete` op（ops 队列等页面领取，浏览器离线不阻塞）
- **控制台**：共享操作行新增「从站点抓取新任务」（`#ws-fetch-new`）与「同步已完成·双向」（`#ws-sync-done`），toast 说明各自语义；站点快照面板的上次导入行按模式显示「补抓导入：新增 X / 记录新增 Y / 跳过已有 Z」「完成同步：站点已完成→done X / 完成写回 Y」与 origin 不可信提示
- **测试**：`workspace-test` 57→**57/0**（新增 3 用例：补抓基础流含已有行逐字段原样断言、完成同步拉回+写回 op 计数、模式并用/15min 过期回落正常导入/mock origin 拦截不消费）；`daemon-test` 194 用例 **193/1**（HTTP：mode 置位/非法 400/pendingWorkspace 置位、补抓一次后回落正常语义、不可读不消费；唯一失败仍为既有环境敏感的 `/proxy/test`）；`.e2e-workspace-gui` 86→**92/92**（按钮存在、两按钮各自置位 pendingWorkspace、非法 mode 不破坏置位、可信空快照一并消费双标记）
- **7331 收尾**：重启加载 alpha.10；在日常浏览器 n.novelia.cc 页面开着时用新按钮验收
- **文档**：spec-14 §3 与 daemon/README 补充「目录时效与文库更新」行为说明（任务串是选择器快照、执行时现场取目录；排队中更新可见新增章、web 区间按当前索引切片、单卷整卷；卷 ID 失效 → 0 目标以 done 收尾；运行中更新需重试补章；文库更新不改站点任务条目 → 导入对已有行 no-op）
- **文档**：spec-14 §4.1.1 新增「油猴文库直投 daemon 的契约」（任务串格式、档位 normal/expire/all 映射、卷清单接口与重试、列表页/详情页/收藏页的「本页全部」语义与不翻页边界、任务串判重与站上行不转原生、500/批与 top 倒序、原生任务隔离）；daemon/README 同步摘要

## 未发布（daemon v0.8.0-alpha.9）

本轮只修 daemon 工作区快照导入的安全缺口（油猴脚本未改）。

### daemon：快照墓碑加 origin 守卫 + 墓碑一键恢复（7331 生产事故修复）

7331 现场：2026-10-22 15:59，一条来自测试车道的可读快照把 503 条 site 任务全部打成 `ignored`（同步墓碑），且日志不带 origin 无法归因；今天 01:50 的「强推快照」又被还开着的 mock 车道页面接走（readable:false），真实站点进度一直导不进来。
- **墓碑 origin 守卫**（`workspace-runner.mjs`）：可读快照的 origin 与可信站点（`config.origin`，未配置时用 `n.novelia.cc`，主机名比对、忽略协议差异）不匹配时——包括回环/私网/mock/他站——只更新镜像，不做墓碑 导入。空 origin 保持旧行为（浏览器推送总带 origin；空 origin 只出现在库调用/旧测试）
- **归因可见**：快照导入日志带 `origin <主机名>`，跳过墓碑时写 `墓碑 N（origin 跳过）`；`importSnapshot` 结果新增 `tombstoneSkipped` 字段
- **一键恢复**：「共享操作」新增按钮恢复墓碑任务 + `POST /workspace/control {action:'revive-tombstones'}`——只恢复 error 带「站点任务已删除（同步墓碑）」的 site 行，保留章节进度、不自动开跑；带待写回 op 的行跳过（ack 后可再恢复）；daemon 原生行/其它原因 ignored/done 行不动。`GET /workspace` 新增 `tombstones` 计数，>0 时运行状态行提示
- **来源隔离不改**：mock origin 快照本来就会因任务串不可解析而不导入（`新 任务 0` 佐证）；本次守卫专门堵「其它任务行被墓碑」这个真实破坏面
- **已知遗留**：`daemon-test` 的 `/proxy/test`「直连成功/死代理失败」用例为环境敏感（基线同样失败，与本次改动无关），待单独查明
- **测试**：`workspace-test` 52→**54/0**（守卫四态/mock/localhost/镜像域/站点照旧/空 origin 旧行为；恢复流程含 op 阻塞、ack 后恢复、原生行不动、done 不恢复、计数归零）；`daemon-test` 192→**193 中 192 过**（HTTP 形态守卫 + tombstones 计数 + 清理 API 幂等 + /ui 按钮）；`locks-test` 18/0、`translate-test` 43/0、`quality-test` 38/0 不变
- **7331 收尾**：`daemon/.serve-port` 恢复 7331；重启加载 alpha.9 后调用 revive-tombstones 一次性恢复被误标的 503 条

## 未发布（daemon + user.js v0.8.0-alpha.8）

本轮只做测试补强与测试驱动的三处小修复，不改变队列/锁的接口与数据模型。

### 新增/扩充测试

- 新增 `daemon/locks-test.mjs` **18/0**：holder/PID/冲突文案、心跳丢失与异常、Store 锁 TTL/清理/错 holder、单实例锁（畸形文件/死 PID/真实子进程竞争）、旧库 `origin` 迁移幂等。
- `daemon/workspace-test.mjs` 40→**52/0**：addTasks 500 上限/截断/来源日志/重复添加、截断快照不重排不墓碑、native 槽位精确保留、记录状态机与复活规则、混合 origin 的 retry-all/clear-*/reorder/complete 写回过滤、外部书锁 waitingLock 唤醒、多连接原子领取。
- `daemon/daemon-test.mjs` 189→**192/0**：HTTP add 的 top 顺序/单数 task/空任务 400、clear-done、locks 填充态（alive/dead/无 PID/过期/current）与 clear-lock 边界、UI 强制清理/来源标签断言。
- `tools/.e2e-daemon-queue-add.js` 19→**45/45**：CRLF/空行/多竖线/无空格竖线、纯空白按当前页、真实 `/novel/{provider}/{id}`、文库详情/列表卷任务、无统计整本、部分/全部不可执行、500/非法 JSON/ok:false、501 条分批与 top 倒序提交、地址尾斜杠。
- `tools/.e2e-daemon-queue-live.js` 8→**12/12**：真实 daemon 当前页/文库解析、重复添加、多任务置顶顺序、finally 清理。
- `tools/.e2e-workspace-gui.js` 71→**86/86**：原生表单空提交/多竖线/重复/全部不可执行/置顶、站点标签、失败/已完成/忽略筛选、锁面板填充态与强制清理确认/取消。
- stub 增加可注入的 500/非法 JSON/ok:false/延迟行为、真实 400 语义、native 顺序模型与请求记录；`daemon/translate-test.mjs` 43/0 不变。

### 测试驱动的修复

- `daemonAddTasks`：HTTP 200 但响应不是合法 JSON、缺 `ok:true` 或结果缺失时不再当成功（此前会提示“新增 0”）。
- `daemonAddTasks`：`top:true` 且超过 500 条时倒序提交各批，避免后一批被 daemon 置顶到前一批之前；最终队列顺序与输入一致。
- 快照导入：`ignored` 行只在站点 `createAt` **变新**时复活；更旧的 createAt 不再复活墓碑。

## 未发布（daemon + user.js v0.8.0-alpha.7）

用户确认「GPT 工作区放进 daemon」并补充：**daemon 原生导入入口也要能从 n.novelia.cc 的 NTR ToolBox 直接添加**。本版把书锁做可靠、把原生任务做成与站点快照完全隔离的一等队列，并接上控制台/浏览器两个入口。

### 书锁可靠性（`daemon/book-lock.mjs` + `instance-lock.mjs`）

- **唯一 holder**：`daemon:<pid>:<role>:<uuid>`，translate/glossary/check 各自独立；替换旧的共用 `daemon:<pid>`（先结束的任务会误删后者的锁）。
- **原子获取**：`Store.acquireLock` 改为 `BEGIN IMMEDIATE` 事务内查锁→判断→UPSERT；TTL 从 6 小时降到 **15 分钟**，管线 60 秒心跳续租，`release()` 幂等并按 holder 精确删除。
- **死进程接管**：解析 holder PID；`ESRCH` 明确退出可立即接管，活进程/无法判断则拒绝。冲突文案带 bookKey、holder、持锁秒数、进程状态与控制台「运行锁」入口。
- **janitor + 单实例**：serve 启动与每 60 秒清理死进程锁/过期无 PID 锁；`serve` 用 `<dbPath>.serve.lock` 拒绝第二个同库进程（死 PID 旧锁自动接管）。
- **领取等待**：工作区 `#claimNext` 跳过 `store.isLockActive(bookKey)` 的行；全部 pending 都不可领时 lane 标记 `waitingLock` 并 15 秒重试，可被暂停/新任务/任务完成唤醒。
- **锁面板**：`GET /workspace` 增 `locks[]`（pid/alive/ageMs/stale/current）；控制台「运行锁」表支持清理与强制清理；控制面新增 `clear-lock`（`force`）与 `clear-dead-locks`。

### daemon 原生任务（`origin='daemon'`）

- **表结构**：`workspace_jobs.origin TEXT DEFAULT 'site'`；旧库启动时 `ALTER TABLE` 补列并回填 `site`。
- **新增 API**：`POST /workspace/control {action:'add', tasks:[string|{task,description}], top?, source?}`；单批 ≤500，逐条解析，`local/personal*`/未知源站爬虫跳过并返回原因；同批去重、已有任务计 `existing`；部分成功 200，全部不可执行 400。
- **隔离**：快照 records/jobs 不覆盖原生行、空快照不墓碑、站点排序只重排 site 行（原生保留槽位）；原生任务的 retry/delete/reorder/move/complete/progress 全都不产生 `workspace_ops`，retry-all/clear-*/reorder 的 payload 只含 site 任务。
- **控制台**：新增「新建 daemon 原生任务」表单（多行 `task | 说明`、通用说明、置顶、结果行）、队列来源标签 `daemon 原生`/`站点`、筛选「仅 Daemon 原生」。
- **浏览器入口**：`排队GPT v2` 新增「队列目标：站点 / Daemon」（默认站点，旧路径逐字不变；Daemon 只缓冲后批量提交，不写 `workspace-gpt`，文库详情页改拉卷目录、小说详情页缺统计时按整本入队）；新增模块「加入 Daemon 队列」（留空=当前页整本/文库全部卷，或手动多行 `task | 说明`，支持档位/说明/置顶）。两个入口都只入队，不自动开跑；离线/LNA 有明确 toast。

### 测试

- `daemon/workspace-test.mjs` 36→**40/0**：原生 add 批量/去重/不可执行/置顶/origin、快照不覆盖/不墓碑/排序保位、原生任务不产生 ops、书锁唯一 holder/死 PID 接管/心跳/清理。
- `daemon/translate-test.mjs` 40→**43/0**：唯一 holder 与角色互斥、冲突文案、心跳续租/丢失回调、`runBook` 异常也释放锁。
- `daemon/daemon-test.mjs` 185→**189/0**：HTTP `add` 批量/重复/400、原生隔离、`locks[]`/`clear-lock`/`clear-dead-locks`、单实例锁（活 PID 拒绝/死 PID 接管/释放）、`/ui` 新表单与锁面板。
- 新增 `tools/.e2e-daemon-queue-add.js` **19/19**：新模块手动/当前页/说明/档位/置顶、重复 existing、本地跳过、目标 Daemon 不写站点、目标站点旧行为、离线提示；`tools/.e2e-daemon-queue-live.js` **8/8**：真 daemon 7372 + 临时 DB，userjs 直投、origin/pending、不写站点、ops=0、删除清理。
- `tools/.e2e-workspace-gui.js` 62→**71/71**：原生任务表单/origin 标签/仅 Daemon 筛选/锁面板空态与清理按钮，原 62 项全绿。
- 回归：`quality-test` 38/0、`engine-test` 98/0、`.e2e-daemon-sync` 52/52、`.e2e-collect-tasks` 16/16。

### 文档/版本

- spec-14 增 §4.1 原生任务/§4.2 书锁、控制面/UI/测试；spec-17 增原生任务不参与双向同步；`docs/architecture.md`、`daemon/README.md`、根 `README.md`、`AGENTS.md`（模块地图 + 五条陷阱）同步。
- daemon `version.mjs` 与 user.js `@version`/`VERSION` 对齐 `v0.8.0-alpha.7`；`CONFIG_VERSION=23`、localStorage/IndexedDB/DOM id/全局 API 不变。

## 未发布（daemon v0.8.0-alpha.6）

本轮只改 daemon 控制台工作区队列的展示方式（油猴脚本 `@version` 仍为 `v0.8.0-alpha.3`）。

### daemon：工作区队列去掉分页，全量一次性渲染

用户反馈：GPT 工作区的 daemon 执行队列翻页麻烦，想一眼看全。

- **去掉分页**：删除「上一页/下一页」与 `WS_QUEUE_PAGE_SIZE/WS_QUEUE_PAGE`；筛选后所有任务一次性进表，`#ws-queue-page` 改为 `#ws-queue-info`，只显示 `共 N 条（全量 M）`。容器仍是 460px 固定高度滚动，操作列吸右。
- **保留可用性措施**：`wsQueueSignature` 覆盖全部筛选结果，内容没变时轮询不重建表格；滚动位置保持、事件委托、完整顺序拖拽排序（运行中任务不参与）全部不变。
- **测试**：`daemon-test` `/ui` 改为断言无上一页/下一页且有条数信息（185/0）；workspace GUI e2e 新增 120 行纯前端全量渲染用例与无分页断言（59→**62/62**）；`tools/.probe-live-ui.js` 去掉单页 ≤100 行上限，改读 `#ws-queue-info`。
- **文档**：spec-14 §6/§8/§9、`daemon/README.md`、`docs/architecture.md`、`AGENTS.md` 同步为「全量渲染 + 签名跳过，不恢复分页」。

## 未发布（daemon v0.8.0-alpha.5）

本轮只改 daemon 工作区执行层、控制面与控制台（油猴脚本 `@version` 仍为 `v0.8.0-alpha.3`；站点快照默认折叠已在 alpha.4 小节）。

### daemon：工作区双端点——两个任务并行、各自启停

用户确认的模型：共享一条 FIFO 队列，最多 **2 个 job** 同时运行，每个端点一个；单 job 内章节/分段严格串行；同一本书不会同时跑；暂停只停当前端点，另一条继续。

- **执行层（两条 lane）**：`WorkspaceRunner` 从单循环改成两条 lane 状态机——`start(lane)/pause(lane)`（不传 = 全部）、每条 lane 独立 `AbortController`、`state().lanes` 暴露各自状态；`#claimNext(lane)` 排除另一条 lane 的 `currentTask`/`currentBookKey`；新增 `store.claimWorkspaceJob()` 条件更新原子领取，同书的下一条任务保持 `pending`。
- **移除旧章级并行**：`translate-pipeline` 删除 `secondaryWorkerId` 解析与章节双 lane，回到单 job 单 lane；`config.workspace.secondaryWorkerId` 字段名保留，语义改为「端点 2 的端点」，不再传给管线。
- **暂停语义**：暂停只 abort 当前 lane，job 回 `pending`、已完成章/段缓存保留；上传前的 `shouldStop()` 保证不开始新的不完整章上传（已在途的单次上传无法撤回）。
- **控制面**：`GET /workspace` 增 `lanes[]` 与 `llm.maxInFlight`；`POST /workspace/config` 在改端点 1 时也按保存后配置校验两端点不同；`POST /workspace/control` 解析 `lane`（0/1；非法 400；`start lane 1` 未配置端点 2 → 409）；`GET /status` 增 `currentTasks/lanes`。
- **控制台**：运行控制拆成两张完整端点卡（端点下拉/开始/暂停/状态/当前任务/进度/当前章/请求数/最近 60 条日志），共享操作行保留重试未完成/清空已完成/手动同步/按最近快照重新导入/端点池入口/账号续期；删除「已停止站点 GPT-pipeline worker」勾选；队列 legend 改「共享 FIFO · 最多 2 个运行」，筛选文案改为「待处理 + 运行 + 失败 / 待处理 + 运行」。
- **可靠性**：`recover()` 清掉 pending 行残留的 `need-auth` 文案（保留进度计数）；`releaseLocksFromDeadProcesses()` 只清 holder PID 已明确退出（`ESRCH`）的书锁，当前进程/无法判断的锁保留；调度器 `takeUsage(workerId)` 按端点分账，两个 job 的用量各记各的。
- **测试**：`workspace-test` 32→**36/0**（两 lane 并发、单 lane 串行、只暂停当前 lane、同书排除、端点 2 未配置拒绝、原子领取、recover 清 need-auth/死锁）；`translate-test` 仍 **40/0**（原章级并行用例改为单 job 单 lane）；`daemon-test` 183→**185/0**（lanes/llm、端点 1 冲突 400、control lane 校验、用量分账、两卡/无 confirm 的 `/ui` 标记）；`tools/.e2e-workspace-gui.js` **59/59**（两张卡、端点 2 未配置禁用/配置后独立启动、无 confirm、快照折叠）。
- **文档**：spec-14（执行模型/§3.4/§4/§5/§6/§7.2/§8/§9）、`docs/architecture.md`（§4.3.1/API/决策/测试矩阵）、`daemon/README.md`、`AGENTS.md`（模块地图 + 三条陷阱）、根 `README.md`。

## 未发布（daemon v0.8.0-alpha.4）

本轮只改 daemon 控制台/工作区（油猴脚本 `@version` 仍为 `v0.8.0-alpha.3`，构建流程照旧）。

### daemon：工作区并行端点（章级）+ 前文 2 段/后文 1 段 + 重试清 need-auth + 术语表缓存键

用户实机反馈：① 队列可以维持串行，但一个端点（gemini-pro-low）太慢，希望任务内再加一个同时运行的端点；② 前文对照只要前两段、后一段，不要出现「对照 4 段」；③ 重试后 `need-auth: 401 未授权…` 一直留在进度格；另在确认「术语表在翻译器里是否生效」时发现缓存键缺口。

- **并行端点（章级，队列仍串行）**：运行控制新增 `#ws-worker2`（`config.workspace.secondaryWorkerId`，空 = 不启用）。启用后同一任务的两章由主端点与并行端点各跑一条 lane，共享章节游标；**章内仍严格串行**（Sakura `prevPairs` 每章重置，跨章并行安全），`beforeChapter` 爬虫钩子用 promise 链串行化。任一条 lane 抛错（如 401）时另一条跑完当前章再退出（`Promise.allSettled`），全部收尾后才抛，避免书锁提前释放。保存时校验「必须是启用池里且不同于主端点」，且全局并发上限为 1 时自动提到 2（响应 `llmAdjusted:{from:1,to:2}`，控制台 toast 说明），否则调度器不会真正同时发请求。任务与任务之间、书锁语义完全不变。
- **前文最多 2 段 + 后文 1 段**：`truncateContextPairs` 新增 `maxCount`——有段数上限时 `prevSegLength` 变为**单段预算**（超预算即停，不借更旧段；不再出现合计 3000 只装得下 1 段的「对照 4 段」问题）；`prevSegCount` 默认 2（0 = 不限段数），`nextSegCount` 默认 1（取本章后续 N 段原文作「【参考下文】」，0 = 关闭）。两个段数都进控制台「分段设置」（0–20），后文进入段缓存键（`|post:…`）。
- **重试/恢复清掉 need-auth 残留**：`retry`/`retry-all`/`recover` 统一走 `#resetRunState`——`progress.phase='pending'`、清空 `progress.message`/`currentChapter`/`error`，保留 `finished/total` 与 `chapterIndex/segmentIndex`（进度条不倒退，历史日志仍保留当时的 401）。管线进度消息去掉重复的 phase 前缀（`need-auth · 401 未授权：…` 而不是 `need-auth · need-auth: …`）。
- **术语表对缓存段生效**：新增 `activeGlossaryPairs(glossary, lines)`（提示词与缓存键共用）；段缓存键仅在**本段正文命中术语**时追加 `|gl:<排序后的命中条目>`。术语表改动只让命中词的段重译，未命中段继续命中缓存；不含术语的段与旧键逐字相同。mock 新增非空术语表车道（`mock-trans-gloss*`），daemon-test 端到端断言请求里带 `夏目 => 夏目`（`stats.lastTranslate.glossaryLines`），此前只有提示词单测。
- **一次性缓存成本**：后文进入缓存键 + 术语命中进入缓存键，升级后已缓存的 Sakura 段首轮会 miss 重译一次（每章最后一段、无术语命中的段除外），不会重复上传已完成章节。
- **测试**：`translate-test` 35→**40/0**（maxCount 单段预算、后文与缓存键、章级并行峰值 2/主并行端点/章内串行/前后文不串章、术语表缓存键）；`workspace-test` **32/0**（新配置默认与钳制、runBook 透传、retry/retryAll/recover 清残留且保留进度）；`daemon-test` 182→**183/0**（并行端点校验/`llmAdjusted`/`maxInFlight` 落库、`/ui` 新控件、非空术语表端到端）；`tools/.e2e-workspace-gui.js` 45→**52/52**（并行端点下拉与保存、并发上限提示与落库、段数默认 2/1 与改 3/0 后还原）。
- **文档**：spec-14 增 §3.4「章级并行端点」/§3.5「术语表与段缓存键」、§3.2 段数、§4 配置与重试清残留、§5 控制面、§6 UI、§7.2 任务级并发边界、§8 风险、§9 测试；spec-09 补术语表命中与缓存键；`docs/architecture.md`、`daemon/README.md`、`AGENTS.md`（模块地图 + 三条陷阱）同步。
- **界面：站点快照默认折叠（队列为主视图）**：「站点镜像（workspace-gpt · 读写双向）」改称「站点快照（workspace-gpt）」，收进默认收起的 `<details id="ws-mirror-details">`；摘要显示最近推送时间与「只读、可能与执行队列暂时不一致」；1.5s 轮询不重置展开状态。按钮/空态/ toast 的「按最近镜像重新导入」统一改为「按最近快照重新导入」。不改后端 API、`workspace_jobs`、`config.workspaceSnapshot` 或 `#ws-mirror` 标识。

## 未发布（v0.8.0-alpha.3-dev）

自 v0.8.0-alpha.2 之后的增量（均已合入 main，未打 tag）：

### daemon：工作区队列可用性 + 端点池合并到设置 + 账号续期入口（spec-14/15/17/18 修订）

用户实机验收后的五点反馈：① 拆 commit；② 队列条目上下移动与「点名称进站点页面」看着像没做；③ 继续与旧 auto-novel GPT 工作区对比；④ 工作区那套只读端点与设置页端点池合并成一套；⑤ 账号密码框找不到。

- **队列渲染不再整表重建**：live 队列有近 500 行，原 `renderWsQueue` 每 1.5s 重建整表（约 3500 个按钮），点击被重绘吞掉、移动一两位也看不出来。现在先算队列签名（任务/state/sortOrder/progress/error + 当前页 + 筛选），**没变就不重建**；队列改**每页 100 行**分页，页码存模块变量、轮询不丢；表体固定高度 460px 可横向滚动，操作列 `position: sticky; right: 0`。
- **排序与拖拽**：每行加 `≡` 拖拽手柄（原生 HTML5 DnD，拖到目标行按指针 Y 决定插前/插后），保留 ↑/↓/置顶/置底；运行中的行禁用拖拽与移动。新增 `POST /workspace/control {action:'reorder', tasks:[…]}` → `store.setWorkspaceJobOrder()`（事务内全序写 `sortOrder`）→ 写回 `workspace_ops` 的 `reorder`，油猴侧按 `payload.tasks` 重排 `workspace-gpt.jobs`（未列出的任务保持原相对顺序排在后面）。
- **链接不再指向本地 mock**：`#siteOrigin()` 改为纯函数 `pickSiteOrigin(configOrigin, snapshotOrigin)`——**先取 `config.origin`**，其次快照 origin，且**拒绝 loopback/私网/`.local`/`.internal` 主机**（`isLocalOrPrivateHost`），否则回退 `https://n.novelia.cc`。此前 live 库残留的 mock 快照 origin（`http://127.0.0.1:8790`）会把用户看到的链接全指到本地 mock。描述为空时用任务串做链接文本。
- **端点池合并成一套**：删掉工作区页的 `#ws-pool-fold` 只读折叠卡与 `renderWsPool`（`renderWsPool` 一并删除）；端点的**编辑/启停/测试/统计统一在设置页**。设置页端点卡新增**角色徽标**（翻译 + Agent / 翻译端点 / Agent 端点 / 工作区端点）、**统计行**（协议 + 翻译/Agent 请求与失败数，取 `GET /settings` 新下发的 `workers` stats）与**测试按钮**（`POST /workspace/test-worker`，结果显示在卡片内，停用端点也能测）。工作区页只留「工作区端点」下拉 + 一个「端点池（设置）→」跳转按钮。
- **账号密码框提到最上面**：设置页「站点与凭据」分组的**第一个子块**就是「账号自动续期」（原来排第 6 位、要往下滚才看得到），带状态徽标（已配置/未配置/错误）；**「自动续期」勾选即存**（新增 `POST /auth/config {autoRefresh}` 与 `AuthSession.setAutoRefresh()`），不再必须点「保存并登录」；GPT 工作区页运行控制加「账号续期：未配置/已配置 →」链接（`GET /workspace` 响应新增 `auth` 摘要），点一下跳到设置页该块。
- **旧 auto-novel GPT 工作区 P0 对齐**：队列/完成记录分开 + 筛选下拉（待处理+失败/全部/待处理/失败/已完成/不可执行）；新增「清空队列（不含运行中）」与「清空完成记录」（`clear-queue`/`clear-records` op，带 task 列表，页面端只删这些任务）；进度条语义改为 `(finished + error) / total`（`total=0` 显示 100%）；`retry-all` 同时重置 **failed 与 ignored**，并支持 `top` 置顶（Ctrl/Cmd 点「重试未完成」= 置顶）；`level=sync` 在**没有爬虫钩子时回退站点服务端 `chapter-task?sync=true`** 抓源（此前静默退化成 `expire` 不抓源）；GPT 模式过滤 `<图片>` 开头行（`isTranslatableParagraph`），提交前原位回填，段数与顺序不变。对齐清单与**明确不做**的部分写进 spec-14 §7。
- **控制面**：`/workspace/control` 增 `reorder`/`clear-queue`/`clear-records`、`retry`/`retry-all` 增 `top`；新增 `POST /auth/config`；`GET /settings` 的 `workers` 带 per-worker 统计；`GET /workspace` 增 `auth`；`GET /status` 增 `version`；`/ui` 响应加 `Cache-Control: no-store`（重启后不再看到旧页面），页头显示 daemon 版本。
- **测试**：`workspace-test` 27→**32/0**（reorder 顺序/未列出任务保持相对顺序、clearQueue/clearRecords、retryAll 含 ignored 与 top、`pickSiteOrigin` 拒绝 loopback/私网、`syncSource` 透传）；`translate-test` 33→**35/0**（GPT `<图片>` 过滤、管线 `syncSource` → `chapter-task?sync=true`）；`auth-test` 10→**11/0**（`setAutoRefresh` 即时落库）；`daemon-test` 177→**182/0**（reorder/clear-queue/clear-records 控制面、retry-all 含 ignored 与 top、`/workspace` auth 摘要、`/auth/config`、`/settings` 端点统计、`/ui` 无缓存 + 新标记）；`tools/.e2e-workspace-gui.js` 41→**45/45**（分页/签名跳过/↑↓ 改顺序/合成拖拽/筛选/链接指向 n.novelia.cc/清空/设置页端点卡统计与测试/账号块与工作区入口）；`tools/.e2e-daemon-sync.js` 47→**52/52**（reorder/clear-queue/clear-records/retry-all(top) 在 `workspace-gpt` 上的应用与 ack）。
- **文档**：spec-14 增 §7「与旧 auto-novel GPT 工作区的对齐清单」与 §9 测试；spec-15 端点管理收敛到设置页；spec-16 记 `syncSource` 服务端回退；spec-17 增 reorder/clear-queue/clear-records/retry-all(top) 四类 op；spec-18 记账号入口与 `/auth/config`；`docs/upstream-sync.md` 修正 `prevSegLength` 默认 1000→**3000**。

### daemon：工作区五项改造 + 分段 + 爬虫 + 自动续期（spec-16/17/18）

- **端点区移到队列上方并折叠**：工作区页的只读端点卡片从页面底部移到队列之前，改成静态 `<details id="ws-pool-fold">`（默认收起；1.5s 轮询只替换内容，不破坏展开状态），摘要显示总数/启用/停用/翻译/Agent 选择。**（本节此条已被上一节的「端点池合并成一套」取代——只读折叠卡已删除。）**
- **浏览器爬虫（spec-16）**：`useBrowserCrawler=true` 的 web 任务可执行。解析器**动态加载**外部 `auto-novel/packages/crawler`（GPL-3.0，六源站；不复制源码、不加依赖，`ky` 从该包解析），传输 `auto/direct/browser`；Addon 通道由 daemon `BrowserBridge` + 油猴长轮询 `/browser/next` 组成（六源站 + pximg、GET/HEAD/POST、90s/10MB），hameln/alphapolis 走 `tabFetch`。抓到的元数据/章节由 `crawler-writeback.mjs` 写回站点：非 sync 目录仅允许追加，章节非 force POST、已存在跳过，force PUT→404 POST；失败按章回退 `chapter-task?sync=true`。加载不到时任务仍执行。
- **任务/项目名可点开站点**：`state()` 为 web/wenku 生成 `url`（origin 取快照，缺省 `https://n.novelia.cc`），UI 渲染新标签链接；local 无链接。**（origin 的取法已被上一节修正为「先 `config.origin`、拒绝 loopback/私网」。）**
- **双向同步（spec-17）**：新增 `workspace_ops`（第 21 表）。daemon 的 retry/retry-all/↑↓/置顶置底/删除/清空已完成/完成/进度写回，油猴 `POST /workspace/ops/claim` 领取（60s 租约）→ 幂等应用到 `workspace-gpt` → ack → 立即强推快照；`/workspace/ops/retry` 重试失败项。快照新增 `records`（`uncompletedJobs`），导入顺序 records→jobs，job 优先；站点重新入队/排序/墓碑保护区（seen jobs ∪ records ∪ 待写回 task）齐备。控制台显示待同步/进行中/失败并可重试。
- **细粒度日志**：`translate-pipeline` 通过 `onLog` 上报 `{at,level,scope,msg,chapter,chapterIndex,chapterTotal,segments}`（run/plan/chapter/segment/cache/retry/crawler/upload），runner/store 保留 500 条；当前任务卡显示最近 120 条并自动滚底，队列行「日志」看完整日志；旧字符串日志兼容。
- **工作区分段改为 1500 字 / 20 行**：`segmentLinesByLength` 新增 `maxLines`，工作区默认 `segLength=1500`、`segMaxLines=20`、`prevSegLength=3000`，最后一段按剩余行截断；普通翻译仍是 1500 字/30 行。旧默认 500/1000 自动迁移，用户手改值不动。
- **账号自动续期（spec-18）**：设置页「站点与凭据」新增用户名/密码/自动续期/保存并登录/立即刷新/清除。daemon 调 `auth.novelia.cc` 登录，AES-256-GCM 保存密码与 HttpOnly refresh-token（密钥 `daemon/.auth-key`，已 gitignore），每 15 分钟检查、剩余 <20 分钟或站点 401 时单飞刷新，refresh 失效回退密码重登；`SiteClient` 401 最多重发一次。`/auth/status`、`/settings`、日志不出现 secret；页面推送 token 只有更晚过期才接受。
- **控制面**：`/auth/status|login|refresh|clear`、`/crawler/status|config|reload`、`/browser/hello|next|result`、`/workspace/ops/claim|ack|retry`；`/ping` 增 `pendingWorkspaceOps`、`browserBridgeActive`、`crawler`；`/workspace/config` 接受 `segMaxLines`。
- **测试**：新增 `crawler-test` **12/0**、`auth-test` **10/0**；`workspace-test` **27/0**、`translate-test` **33/0**、`daemon-test` **177/0**（含 401 刷新后重发一次/刷新失败保留原 401、Addon 桥 204/304 空响应）、`.e2e-workspace-gui.js` **41/41**、`.e2e-daemon-sync.js` **47/47**。回归全绿：quality 38/0、lg-align 49/0、pool 34/0、proxy 32/0、protocol 78/0、processors 11/0、prompt 10/0、agent 23/0、agent-skills 13/0、glossary-io 7/0、engine 98/0。
- **文档**：新增 spec-16/17/18；更新 spec-14（折叠/链接/↑↓/日志/records/ops/1500×20）、spec-11（自动续期）、`docs/architecture.md`（21 表、爬虫/续期/双向流）、`daemon/README.md`、`AGENTS.md`。

### daemon：端点池 + 翻译/Agent 各选一个端点 + 工作区运行端点（spec-15 修订）

端点池不再用每行的「用途」下拉分配流向；改为**翻译设置、Agent 设置各选一个端点**，GPT 工作区可单独覆盖。三协议、单池与一次性迁移沿用上一节实现：

- **数据模型**：`config.workers` + `config.workerOff` 仍是唯一定义源；新增 `config.llm.workerId`（翻译）、`config.agent.llm.workerId`（Agent/术语）、`config.workspace.workerId`（工作区覆盖，空 = 跟随翻译）。**必须选一个**：空/失效一律回落到第一个启用端点，不做全池轮转；`config.workerRoles` 保留在 DB 但不再读、不再写、不参与过滤。
- **选择解析**：`worker-pool.mjs` 新增 `poolEnabled` / `resolveWorkerId` / `resolveSelections` / `poolSummary`，删除 role 常量与 `normalizeRole`/`roleMatches`/`roleSummary`/`poolForRole`。启动、`/settings`、`/workspace`、CLI status 共用同一套解析；每次设置/同步写入后 `sanitizeSelections()` 把失效选择落库校正。
- **调度与管线**：两个调度器实例都装载全部启用端点，翻译管线按「工作区覆盖 → 翻译设置 → 第一个启用」解析一次并在每段传 `workerId`；术语管线与 Agent 会话跟随 Agent 端点（`createAgentLlm({getWorkerId})` 每次调用现读）。自定义/测试调度器池不含所选 id 时回退到该调度器第一个 worker。`workspace-runner` 持久化 `workerId`，只有非空覆盖才传给 `runBook`。
- **控制面**：`GET /settings` 增 `selection`；`/auth` 合并端点后保留停用并按 id 校正选择；`GET /workspace` 增 `selection` 且 `pool` 不再含 role；`POST /workspace/config` 接受 `workerId`（非空必须是启用端点，否则 400）。新增整池保存时 `workerOff` 以本次提交为准，修掉「重新勾选启用后台仍停用」的旧 bug（UI 每行提交 true/false）。
- **控制台 UI**：「翻译器池」更名**端点池**并删掉每行用途下拉；「翻译设置」「Agent 设置」各加端点下拉（池空时禁用）；GPT 工作区运行控制顶部加 `#ws-worker`（「跟随翻译设置」或指定端点，改动即存）；只读卡片徽标改为「翻译端点 / Agent 端点 / 翻译+Agent / 未使用 / 已停用」；状态页与摘要文案统一为「端点」。
- **测试**：`pool-test` 重写为 **34/0**（选择解析矩阵/停用/空池/迁移无 roles/整表停用合并）；`daemon-test` 增至 **170/0**（默认选择、翻译与 Agent 选择经真实 mock 请求验证 key、停用回落、`/auth` 保留选择、工作区覆盖与 400、整池重新启用、`/ui` 断言）；`tools/.e2e-pool-gui.js` **24/24**、`tools/.e2e-workspace-gui.js` **27/27**。回归全绿：protocol 78/0、translate 31/0、quality 38/0。
- **文档**：重写 spec-15（端点池与用途选择）、spec-14（工作区端点下拉与徽标）、spec-06（两实例装载全部启用端点、按 `workerId` 点名）、`docs/architecture.md`、`daemon/README.md`、`AGENTS.md`。

### daemon：翻译器池统一化 + 三协议真实现 + 工作区只读卡片（spec-15 首批）

对齐站点 GPT-pipeline 工作区的「一个池 + 每条带接口格式/思考参数」，把 daemon 原来的「翻译池 + 可选助手池」合并成单池，并把三种接口协议真正实现出来（规格 `docs/cleanroom/spec-15-worker-pool-roles.md`）：

- **单池 + 用途分流**：`config.workers` 为唯一定义源，每行一个用途下拉——`翻译` / `Agent` / `两者`（缺省两者），另有启用/停用；`config.workerRoles` / `config.workerOff` 按 id 独立存储，`/auth` 全量覆盖（站点为准）不会打掉用途与停用。翻译与助手两个调度器实例共用这份池、按用途过滤，各自保留独立并发门/冷却/RPM（`both` 的 worker 两边都在，冷却各自记账）。
- **一次性迁移**：`config.agent.workers` 废弃。启动时把旧双池合成单池——两边都有的 id → `both`、仅翻译 → `translate`、仅助手 → 追加进池并标 `agent`，跟随模式（旧助手池为空）→ 全部 `both`；迁移后清空旧字段并写 `config.poolMigrated`（幂等，删掉该键可重跑）。
- **三协议**（`daemon/llm-protocol.mjs`，请求形态唯一实现）：`openai-completions`（默认）/ `openai-responses`（`/responses`、`input[]`、扁平 tools、`store:false`、`function_call`/`function_call_output`）/ `anthropic-messages`（`/v1/messages`、`x-api-key` + `anthropic-version`、顶层 system、`input_schema`、`tool_use`/`tool_result`、同角色合并、`max_tokens` 必填）。含 6 档 profile（`''`/deepseek/openai/gemini/openai-responses/anthropic）的思考参数注入、`__default__` 剥离、`preserveEndpoint`、openrouter.ai 的 Bearer 特例、端点归一化（OpenAI 仅空路径补 `/v1`；anthropic 先剥 `/messages` 再剥 `/v1`）。`scheduler.mjs` 删除 `_ensureRequester`/`_chatUrl`/`_callToolChat` 两套重复路径，统一走协议层；`GlossaryEngine` 现在只服务油猴浏览器侧（浏览器直连 Anthropic 类端点会被 CORS 拦，daemon 走本机代理）。
- **设置页单池 UI**：删掉两个模型池 fieldset 与「清空助手池/跟随」概念，换成一个「翻译器池」区块——批量添加（models × keys 笛卡尔积）、每卡「接口格式」下拉联动思考/强度字段、并发数（**只记录不生效**，UI 注明）、端点/模型/key、用途下拉、启用勾选；worker 字段改用 `data-f` 取值（不再依赖位置下标）。key 仍只写不回显、留空按 id 保持原值。
- **工作区页只读卡片**：GPT 工作区页新增翻译器卡（用途/接口格式/启停/请求数/失败数/最近使用），操作只有**启用/停用**与**测试**——无编辑、无删除（编辑统一去设置页）；新增 `POST /workspace/test-worker`（停用/池外也能测）。`GET /workspace` 增只读 `pool`。
- **油猴侧**：修 `readWorkspaceGptSnapshot` 的 `workersCount` 恒 0（原读已退役的 `workspace-gpt`，改读 `workspace-gpt-pipeline`）；`readWorkspaceGptWorkers()` 透传站点的 `concurrency` 与 `profile`（站点配好的接口格式/思考参数可带进 daemon），仍只读不写站点。
- **测试**：新增 `daemon/protocol-test.mjs` **53/0**、`daemon/pool-test.mjs` **27/0**、`tools/.e2e-pool-gui.js` **17/17**；`daemon-test` 增至 **165/0**（+14：三协议翻译与工具往返、用途分流、停用、`/auth` 按 id 保留、`test-worker`、`/ui` 单池与只读卡）；`.e2e-workspace-gui.js` 增至 **21/21**（只读卡片/启停/测试断言）。回归全绿：workspace 20/0、translate 31/0、quality 38/0、agent 23/0、agent-skills 13/0、proxy 32/0、lg-align 49/0、processors 11/0、prompt 10/0、glossary-io 7/0、`engine-test` 98/0。
- **文档**：新增 spec-15；更新 spec-06（请求路径改由协议层承担）、spec-11（`/auth` 按 id 保留用途/停用、只读透传 profile）、spec-14（工作区只读卡片与 `test-worker`）、`daemon/README.md`、`docs/architecture.md`、`AGENTS.md`、`docs/upstream-sync.md`（⑩ 三协议行为规格出处）。

### daemon：OpenAI 兼容多模型思考参数 + think 框兼容

默认档（`profile.id=''`）从「纯 OpenAI 兼容、无参数」升级为多供应商思考兼容层：

- **请求侧**：新增「思考参数格式」下拉（自动识别 / openai / deepseek / zai / qwen / qwen-chat-template / openrouter / together / doubao / gemini / none）与 8 档「思考强度」。自动识别按端点 host 优先（deepseek、z.ai/bigmodel、openrouter、together、moonshot、xiaomi）、模型名兜底（qwen3/glm/deepseek/doubao/kimi/gemini/grok）；强度按格式收敛（deepseek minimal→low、medium→high、xhigh→max；openrouter/doubao/gemini 的 xhigh/max→high 等）。线上形状覆盖 `reasoning_effort`、`thinking:{type}`、`enable_thinking`、`chat_template_kwargs`、`reasoning:{effort|enabled}`。qwen3 的 `/no_think` 改为与显式强度联动（开了思考就不再追加）；`gpt-5` 与 o 系列一样用 `max_completion_tokens`。
- **响应侧**：`splitThink` 重写——识别 `<think>/<thinking>/<reasoning>/<analysis>`（可带属性、大小写不敏感）、`[THINK]/[THINKING]`、`<|thinking|>`，完整块可出现在正文任意位置，未闭合标签之后全部当思考；`parseResponse` 无条件剥离并与结构化 reasoning 合并。completions 的 reasoning 字段回落补到 `reasoning`/`reasoning_text`/`thinking`/`reasoning_details`，content 支持数组与 `choices[0].text`；responses 补 `content[].reasoning_text` 与顶层 `output_text`；anthropic 补 `redacted_thinking`。
- **同步不丢设置**：`/auth` 对同一 profile id 的 `values` 按 key 合并（站点空 values 不覆盖本地思考设置，显式 `__default__` 仍可清空）；修 `mergeSavedWorkers` 在默认档 `profile.id=''` 时误用旧 profile 的 bug。
- **测试**：`protocol-test` 53→**78/0**（10 种格式、识别矩阵、值收敛、qwen3 联动、think 多标签/未闭合、字段回落）；`pool-test` 27→**31/0**（同 id 合并、默认档保存）；`daemon-test` 165→**169/0**（真实 mock 发出各家参数、think 剥离、reasoning 回落）；`.e2e-pool-gui.js` 17→**19/19**（默认档思考字段渲染与落库）。

### 上游同步：auto-novel `fd90b2d4 → 4f3f8e43`（2026-10-21，9 提交，web-kit 升级）

本轮**无需改代码**：契约面零文件变化，唯一沾边的 `@novelia/web-kit` pin 变更已按源码逐行核对通过（逐条结论写进 `docs/upstream-sync.md`，基线更新为 `4f3f8e43`）。



- **契约面零变化**：`web/src/{api,domain,router,stores,model}`、`server/src`、`packages/translator` 的 diff 为空——站点 5 条契约、认证三键回落链、工作区存储键、任务串、GPT `#编号` 协议、Sakura 分段/上下文全部未变；新移植的串行工作区（spec-14）不受影响。
- **`@novelia/web-kit` pin 变更逐行核对通过**（上次全线 401 的同款风险点）：`auto-novel/auth#3da4894f → #68abcb37`，按 codeload tarball diff 两个 pin 的 `packages/web-kit/src`——`SESSION_STORAGE_KEY` 仍是 `web-kit:session:v1`、`StoredSession` 仍是 `{token, adminMode}`、`validate()` 的「过期即删」未变；差异只是内部重构（登录请求并入 session、用户快照改 computed 派生、跨标签页作废在途刷新、`createAuthAwareApiClientInner` 改名 `withAuth`）。`readSiteToken()` 无需改动。
- 真机交叉验证：站点已部署 `4f3f8e43`（页面底部 `Commit 4f3f8e`），spec-14 §9.1 的只读真机测试就跑在这个版本上——localStorage 命中 `web-kit:session:v1`、token 调 translate-v2/chapter-task 均 200、工作区快照同步正常。
- 与我们无关：论坛评论交互/样式/权限、Markdown 编辑器换共享组件、文库封面图扩展名校验、`computedAsync` 补参、样式 token 化、admin/forum-api 依赖升级。
- 对齐基线更新为 `4f3f8e43`，逐条结论写进 `docs/upstream-sync.md`。

### daemon：移植旧串行 GPT 工作区（Sakura 式分段 + 成对上下文 + 队列同步）

上游删掉旧 `/workspace/gpt` 后，新 pipeline 工作区是并发模型，行为差异大。daemon 控制台新增「GPT 工作区」页，按旧串行语义重建队列（规格 `docs/cleanroom/spec-14-serial-workspace.md`）：

- **任务模型**：解析旧任务串 `web/{p}/{id}` / `wenku/{id}/{vol}`（区间、`level normal|expire|all`；`sync` 降级 expire、文库忽略区间）；web 先剔除缺 `chapterId` 的项再切片，与旧 `WebTranslationTask` 一致。`local/personal*` 与浏览器爬虫任务只在站点镜像里显示「不可执行」。
- **持久串行队列**：新表 `workspace_jobs`（20 表）保存任务/状态/进度/最近 20 条日志；`WorkspaceRunner` 一次只跑一个 job/章/段，暂停 abort 后回 `pending`，已译章靠 progress、段靠 segcache 续跑；支持置顶/置底/重试/清空已完成/删除（运行中拒绝）。
- **Sakura 式分段/上下文**（`segmentMode:'sakura'`）：`segLength=500`（按行长累加、无 30 行上限、超长行独占一段），空行与 `<图片>` 行过滤后原位回填；每个前序分段以「原文 `user` + 译文 `assistant`」成对插入，`prevSegLength=1000`（按原文+译文两边字符数整段截断，0=关闭；**本节是初版数值，后被「工作区分段改为 1500 字 / 20 行」一节改成 3000**），**每章重置**；通道仍是 GPT `#n:` 协议。上下文非空才进段缓存键，关闭态与旧键逐字相同；缓存命中也重放前文，断点续跑上下文不丢。
- **单向同步**：油猴每 5s `/ping` 时读 `workspace-gpt` 原始 JSON（不经会迁移写回的 `_getData`），任务/进度指纹变化才 `POST /workspace/snapshot`；控制台「手动同步工作区」经 `/workspace/request` + `/ping.pendingWorkspace` 强推一次。快照只带 task/description/createAt/finishAt/progress（≤500 条/1MB），**不含 token/key/endpoint**，daemon 从不回写站点。
- **自动入队、手动开跑**：快照里的未完成 web/文库任务自动进队列（`autoImport` 默认开），但不会自动启动；开始前 UI 强制勾选「已停止站点 GPT-pipeline worker」。站点已完成的任务不导入；站点删除的留 `ignored` 墓碑，`createAt` 变化才复活；`readable=false`/`truncated=true` 时跳过导入与墓碑。
- **控制面**：`GET /workspace`、`POST /workspace/snapshot|request|config|control`；`/ping` 增 `pendingWorkspace`；`/status` 增 workspace 摘要。
- **测试**：新增 `daemon/workspace-test.mjs` **20/0**、`tools/.e2e-workspace-gui.js` **15/15**；`translate-test` 增至 **31/0**（+6 Sakura 分段/成对消息/缓存重建）、`daemon-test` 增至 **160/0**（+8 控制面/UI +1 真实 mock 线格式）、`.e2e-daemon-sync.js` 24+9 项全绿；`quality-test` 38/0、`engine-test` 98/0。文档：新增 spec-14，更新 `daemon/README.md`、`docs/architecture.md`、`AGENTS.md`、`docs/upstream-sync.md`。

### 上游同步：auto-novel `c11cdbfe → fd90b2d4`（2026-10-20，41 提交，旧 GPT 工作区退役）

上游这一轮把**旧 GPT 工作区整个删掉了**：`/workspace/gpt` 重定向到 `/workspace/gpt-pipeline`、`/workspace` 默认重定向到 `/workspace/sakura-pipeline`，`GptWorkspace.vue`/`GptWorkerModal.vue`/`Interactive.vue` 删除。翻译器仓与任务仓的归属没变（GPT workers 在 `workspace-gpt-pipeline`、jobs 仍与 `workspace-gpt` 共用；Sakura pipeline 两仓都是 `workspace-sakura`），但旧 `workspace-gpt.workers` 从此没有任何页面维护，属于死数据。逐条核对见 `docs/upstream-sync.md`（基线已改为 `fd90b2d4`）。

- **退役新旧工作区同步功能**：删除模块「复制翻译器到BETA工作区」「工作区翻译器自动同步」，以及 `WORKSPACE_SYNC_STATE`/`WORKSPACE_PAIR`/三路合并/`syncWorkspaceTranslators`/`_NTRGlossaryDev.syncWorkspaceTranslators` 等辅助与导出；历史快照键 `ntr-workspace-sync` 不再读写（保留原值，可手动清理）。删除测试 `.e2e-translator-copy.js`、`.e2e-workspace-sync.js`。
- **普通链路只读新工作区**：新增 `readWorkspaceGptWorkers()`，只读 `workspace-gpt-pipeline`（按 id 去重、丢弃缺 id/endpoint）；翻译器下拉、AI 术语提取、Daemon 凭据推送、站点自检全部改走它。`StorageUtils.addGPTWorker` 缺省目标改为 pipeline（不再随页面落旧仓）；`keysForPath` 把 `/workspace/gpt` 过渡路径映射到 `{workers: pipeline, jobs: gpt}`；站点自检条目改名为「GPT 工作区翻译器存储」。
- **新模块「合并旧工作区翻译器」**（替代两个同步模块）：一键把旧 `workspace-gpt.workers` 合并到 `workspace-gpt-pipeline`——新 id 追加、同 id 默认跳过（可勾选「覆盖同名翻译器」）、跳过 `type:'web'` 与缺 id/endpoint 条目；目标仓 jobs/uncompletedJobs 原样保留、旧仓一个字节不改；写入走 `_setData`（归一化 + StorageEvent），通知汇总新增/覆盖/跳过数量；可重复执行且幂等。它是普通链路之外**唯一**读取旧 workers 的入口。
- **备份改为 jobOnly**：`WORKSPACE_SECTIONS.gpt` 标记 `jobOnly: true`——导出时 `workers` 恒为 `[]`，导入时忽略备份里的旧 GPT 翻译器并提示用迁移模块；`workspace-gpt` 的 jobs/uncompletedJobs 备份/恢复语义不变。文件格式仍 v1，旧备份可导入；面板该行翻译器列显示「—（不备份）」，标签改为「GPT 共享任务队列（workspace-gpt）」。
- **后端 API 复核无需改代码**：`server/src` 仅 3 个文件变化——`PUT /api/novel/{provider}/{id}/translation` 的 toc key 改为 `chapterId ?: titleJp`（本项目不调用该元数据写接口）、`GET /api/novel/{provider}/{id}` 的同名章节 toc 合并值变化（字段/结构不变）、Pixiv 目录 `createAt` 开始有值（类型不变）。我们使用的 translate-v2/chapter-task/章节上传/`/file`/术语表 PUT/认证 401 分流全部未变；Go Banner API 的另一组变化与本项目无关。明细见 `docs/upstream-sync.md`「2026-10-20 后端 API 差异明细」。
- **会话与前端存储**：会话键仍是 `web-kit:session:v1`；`useWorkspaceStore` 从 `lazy` 改 `createGlobalState` 但存储语义不变；pipeline 新增 `prepareExecution`/`allowModels` 属站点前端内部。
- 测试：新增 `.e2e-workspace-migrate.js` **18/18**；重写/更新 `.e2e-translator-select.js` **15/15**、`.e2e-translator-mgmt.js` **21/21**、`.e2e-storage-utils.js` **8/8**、`.e2e-workspace-backup.js` **53/53**、`.e2e-sitecheck.js` **33/33**、`.e2e-daemon-sync.js` **24/24**、`.e2e-collect-tasks.js` **16/16** 与真机探针 `.probe-wb-live.js`（改到 `/workspace/gpt-pipeline`）。回归：`engine-test` **98/0**、`daemon-test` **151/0**、`translate-test` **25/0**、`lg-align-test` **49/0**、`quality-test` **38/0**、`proxy-test` **32/0**；浏览器 `.e2e-config.js` 3 组全绿、`.e2e-panel-basics.js` **30/30**、`.e2e-sync-storage.js` **7/7**、`.e2e-backup.js` **15/15**。

### 上游同步：auto-novel `5fc49d30 → c11cdbfe`（2026-10-17，53 提交，8 项漂移处置）

站点源码又动了一批。核对结论与逐条处置写进新文档 **`docs/upstream-sync.md`**（对齐基线 pin + 权威文件清单 + 下次同步步骤——「上游更新了」以后先读它）。本轮处置的 8 处：

- **① 会话存储键变更（致命，很可能是 10-16 真站 401 的成因）**：站点删掉 `web/src/api/auth/session.ts`、改用外部包 `@novelia/web-kit`，会话键 `auth-v2` → **`web-kit:session:v1`**（值 `{token, adminMode}`，**无旧键迁移**）。原实现三处只读 `auth-v2` → 站点一部署就读不到 token、daemon 全线 401。修法：`user.js` 抽 `SITE_SESSION_SOURCES` + `readSiteToken()`（`web-kit:session:v1` → `auth-v2` → `auth.profile.token` 依次回落，返回 `{token, key}`），`initToken()` / `daemonReadToken()` / 站点自检条目三处全部改走它；自检与提示会写出**命中的是哪个键**，读不到时列全部三个键名。
- **② BETA 页 worker 仓与任务仓分家**（上游 `64d6f805`）：`/workspace/gpt-pipeline` 的 worker 读 `workspace-gpt-pipeline`、任务队列与老工作区**共用 `workspace-gpt`**。原实现按「pathname 含 workspace/gpt」单键读写 → 队列对、**worker 写错仓**（BETA 页加的翻译器进了老工作区、pipeline 仓从不被 round-trip）。修法：`StorageUtils.keysForPath(pathname)` 返回 `{workers, jobs}`，`update()` 先写 workers 仓、不同再写 jobs 仓；`addGPTWorker` / 删除翻译器 / 清空任务各取自己那半（清空任务仍取 `workspace-gpt`——与老工作区共用，行为不变）。
- **③ 站点导出格式：章标题前多两个空行**（上游 `11fbbb9f`，`makeTxt.kt` 的 `writeTocItemTitle()` 首行 `write("\n\n")`）：原「标题后固定偏移 + ±2 窗口」在新格式与卷/分组标题块下必然失配 → 改成**块作用域前向扫描**（在「本标题到下一个标题」之间逐位置试切 `count` 行、sha1 命中为止，标题偏移由命中反推），旧格式、新格式、卷标题块三种都对得上；mock 夹具同步改成新格式。
- **④ 缺译标记章**：部分翻译的站点导出里，未译章只写一行标记（web `GPT翻译缺失。`/`百度|有道|Sakura翻译缺失。`、丢章 `该章节缺失。`、文库 `// 该分段翻译缺失。`）——原实现因「非空行数对不上」把**整本**拒掉。修法：识别标记（整行 trim 全等才算，正文里的「…翻译缺失。」不误判）→ 按清单 `count` 展开空行（严格模式另记 `zhDrift` 防后续章错位）→ 提交侧判「该章没有译文…跳过上传」，已译章照常导入；提交回读比对前双侧剥离孤立标记行。
- **⑤ 文库「站点导出格式自动对齐」是死路（确认后删掉）**：服务端对文库 `mode=jp` 直接抛「文库小说不允许日语下载」、下载是**逐卷**端点（无整本）、导出无标题块结构且章序是 `sorted()`（toc 未排序）。原实现拼的 URL 既缺 `volumeId` 又用被禁的 mode，即便通了也对不上。修法：**不再发请求**，命中即报错提示改用本工具「导出原文」的契约格式 txt（`verifyImport` 的行数不符报告里也带该提示）。
- **⑥ 文库 `translate-v2` 字段**：上游只返回 `{glossaryId, toc:[{chapterId, glossaryId?}]}`（`glossaryUuid`/`glossary`/标题是 web 专有）→ 文库上 `glossaryUuid` 恒空，`normal`/`expire` 档每次全量重翻。修法：`SiteClient` 文库分支归一字段（toc 项的 `glossaryId` → `glossaryUuid`、书级 `glossaryId` 作为当前版本、`glossary` 补 `{}`；未译章是**键缺失**而非 `null`，按 `=== undefined` 判定）。
- **⑦ 术语表 PUT「内容没变 → 400」**：上游 web 返 `修改为空`、文库返 `术语表没有改变`。原注释「内容幂等」是错的 → 命中这两种文案按**幂等成功**处理（合并结果与站点一致是正常情形），其它 400 照旧抛错。
- **⑧ 401 一码三义**：真 token 问题带 `WWW-Authenticate: Bearer error="invalid_token"`，封禁/权限不足（术语表写入需 member 且注册满 30 天）不带。修法：`SiteClient.#unauthorizedError` 按响应头分流——带 → `code='unauthorized'`（触发 need-auth 自愈）；不带 → `code='forbidden'`（不触发 need-auth、不中止不重试、按业务失败报原由）；`lg-align.mjs` 的 `isUnauthorized` 只认 `unauthorized`。

测试：`lg-align-test` **49/0**（+11：新旧空行变体、卷标题块、标记章严格/宽松、标记后章不错位、非标记文本不误判、标记章跳过上传、文库 0 请求 + 提示、权限类 401、整行标记后瞻（正文首行恰为标记串不误判）、文库命中站点格式短路（0 请求、不空转退避）、回读双侧标记不同如实报不一致）、`daemon-test` **151/0**（+6：术语表 400 幂等、401 分类三例（`invalid_token` / 裸 `Bearer` / 不带该头）、mock 保真两条（401 车道经真实 HTTP 分流 / PUT 内容未变返 400），原「HTTP 状态错误不重试」用例改写为「裸 401 → forbidden 码」）、`translate-test` **25/0**（+1 文库字段归一 + `planTargets` 三档）、`engine-test` 98/0、`quality-test` 38/0、`proxy-test` 32/0；浏览器车道 `.e2e-daemon-sync.js` 23/23（+5 会话键回落链）、`.e2e-workspace-backup.js` 48/48（+8 BETA 双仓分写）、`.e2e-lg-gui.js` 51/51（契约 + 站点格式 + 回读三段，mock 车道）。mock 同步改严：导出夹具带新格式空行与 `GPT翻译缺失。` 标记章、文库 translate-v2 只回 `glossaryId`、术语表 PUT 内容未变返 400、新增两条 401 车道（带/不带 `WWW-Authenticate`）。文档：新增 `docs/upstream-sync.md`；spec-02（`keysForPath`/会话键）、spec-04（BETA worker/任务归属）、spec-10（PUT 400 幂等）、spec-11（会话键 + 401 分流）、spec-13（站点格式对齐/标记章/文库不适用）与 `docs/architecture.md`、`README.md`、`daemon/README.md`、`AGENTS.md` 同步更新。

### 用户脚本

- **「工作区备份」模块：站点工作区的翻译器 + 任务队列可导出/导入**（新模块 + 新覆盖层面板；契约 `docs/cleanroom/spec-02-helper-layer.md` §5.1/§5.2）。覆盖三个 localStorage 键 `workspace-gpt` / `workspace-gpt-pipeline` / `workspace-sakura`（老镜像域键名 `sakura-workspace` 也认，导入落到本域实际在用的键），可选把脚本自己的术语队列（IndexedDB）一起打包成一份文件。
  - **文件格式 v1**：`{kind:'ntr-workspace-backup', version:1, sourceKeys, keysOmitted, stores:{gpt,gptPipeline,sakura}, scriptQueue?}`；数组元素逐字段原样带出（`concurrency`/`profile`/legacy `type`/记录 `progress`），除「不含 API key」的掩码外不做任何规范化 —— 导出→导入逐字段还原。
  - **导入语义对齐站点**：翻译器按 id 合并（upsert）或整表替换；队列按 `task` 串对账 —— 同名且本地未完成 → 跳过、同名已完成 → 覆盖（站点 `workspaceJob.ts` 语义），`uncompletedJobs` 同 task 覆盖（站点 `addJobRecord` 语义）；**镜像站点的加载期迁移**（GPT 库丢 `type:'web'`、Sakura 库删 `testContext` 并把 `testSegLength` 转 `segLength`）；掩码备份的空 key **不吃掉本地凭据**；`assertWorkspaceBundle` 校验不过就一个字节都不写；应用前自动下载当前状态快照作回滚点。
  - **面板**：概览（三个键的翻译器/待排队/已完成记录 + 术语队列任务数）、分区勾选导出（含/不含 key）、文件或粘贴导入、**预览差异**（新增/覆盖/不变/跳过/删除计数 + 跨域键映射与迁移提示 + 每条任务按站点 `TranslateTaskDescriptor` 渲染成可点书链接）、合并/整表替换两种模式。
  - 顺带修掉一处判断缺陷：合并时「同 id 同内容」原本用 `JSON.stringify` 比较（比键序），换个写入顺序就会被误判成「覆盖」并白写一遍 —— 改为顺序无关深比较 `StorageUtils.deepEqual`。
  - 测试：新增 `.e2e-workspace-backup.js` **40/40**（结构/忠实性/掩码与 key 保留/合并与替换/迁移镜像/跨域键映射/StorageEvent 派发/异常不写数据/面板通）；回归 `.e2e-translator-mgmt.js` 18/18、`.e2e-backup.js` 15/15、`.e2e-queue-glance.js` 9/9、`.e2e-workspace-sync.js` 29/29、`.e2e-translator-copy.js` 18/18、`.e2e-sync-storage.js` 7/7、`.e2e-panel-basics.js` 30/30、`engine-test.mjs` 98/0；`.e2e-config.js` 的「模块集合」基线原先取自**存储里那份（可能是旧版本的）配置**，加了新模块就会假红 —— 改为以当前实例（代码）的模块集为基线（该套件要钉的是「拿老配置重载后模块集合不丢不加」）。
  - **真机验收（n.novelia.cc，9333 测试 profile + TM）**：按交付流程 `gen-dev` → TM 点「重新安装」→ `tools/.probe-tm-hash-ws.mjs` 取到的存储正文 sha256 与本机 dev 构建**整文件一致**。`tools/.probe-wb-live.js`（只读探针式验收脚本，跑完自动还原）在 `/workspace/gpt` 上面板点击驱动 **16/16**：概览读到真键名（本域只存在 `workspace-gpt`，另两键标注「本域无该键」）；导出（复制 JSON）与 localStorage 逐字段一致；**合成条目 + 合成 `StorageEvent` → 站点页面列表即时出现该翻译器与队列任务**（站点的 `useLocalStorage` 确实吃我们派发的事件——「写 localStorage 让站点感知」这条链路在真机成立）；删掉队列任务后导入快照**逐字段还原（含 key 与 record 的 `progress`）**；预览给出「队列 新增 1」与可点书链接；应用后站点列表照旧；**全程指向站点 origin 的非 GET 请求为 0**。测试后 `workspace-gpt` 还原为原值（45 字节空工作区）、下载的快照文件已删。注：测试期间该测试 profile 的站点会话失效（站点自己在 401 后清掉 `auth-v2`，页面转登录页）——与本次改动无关（新增代码零 auth 读写，已 grep 验证：新增段里 `auth` 出现 0 次），需要时在测试 profile 重新登录；日常 profile 不受影响。**事后查明**：那次 401 的真因是站点把会话键换成了 `web-kit:session:v1`（见上方「上游同步」①）——当时脚本只读 `auth-v2`，读到的是遗留旧值。

### daemon

- **LG 导入三件套（折叠空行容错对齐 / 提交后回读校验 / 401 断点续跑监测）＋ 传输层 curl 兜底**。起因是一次真机整本提交（`web:syosetu/n5731ie`，449 章 23 万行）：站点「下载原文」经某工具翻译后**连续空行被折成单个空行**（译文 232393 行 vs 站点 236141 行，非空行数完全相同），严格模式按绝对行号切片必然错位、整本被拒；提交中途站点会话抖动返回 401，旧实现把它当普通单章失败逐章吞掉（最终 run 记 done、GUI 显示「上传 0 失败 0」），且重跑全量重传；提交完想知道站点上到底有没有、是不是这份，也没有任何工具。四件事一起补齐：

  - **① 折叠空行容错对齐（`convertSiteFormatLoose` + `splitBlocks`）**：严格模式失败后自动回落「块序 + 非空行映射」——`splitBlocks` 按 `# 标题` 切块（块序号在站点原文与译文两侧一一对应，卷/分组标题各占一块），原文块**块内锚定**（标题后 1/2/3/4 行起取 `count` 行且 sha1 命中，并要求块内剩余行全空——否则窗口会探进下一块，这是首版实现踩到的坑：卷标题块正文为空，±2 窗口会误配到下一章），译文块按块序号取非空行，要求两侧非空行数一致，再把译文非空行按序铺回原文段落数组（空段落原位回填空串）。硬校验不打折：块数一致 / 逐章原文 sha1 / 逐章非空行数一致 / 重建行数 == 清单行数，任一章不过即整体拒绝。`alignLgResult` 报告 `convertMode: 'strict'|'loose'` 与「已识别站点导出格式（折叠空行版）：按块序 + 非空行映射对齐 N 章」。**真数据实测**：n5731ie 的折叠空行版译文经此路径重建后与站点实际内容逐章 **449/449 一致**（462 块、13 个卷标题、含首段为空段的章）。
  - **② 提交后回读校验（`verifySubmitted` + `lg-readback` 队列任务 + GUI）**：抓站点 `mode=zh&translations=gpt` 整本译文（`SiteClient.getBookZhText` 加 `translator` 参数，web 一次 11MB 级请求 / 文库逐章拼 `oldParagraphZh`）与本地 txt 逐章比对非空行。本地侧支持契约格式（按清单 `start/count` 切片）与站点导出格式（块序）；站点侧「有正文的块」按序对应清单章节（缺清单则抓 TOC 定顺序），两侧章节数不符即拒绝（不猜）。输出 `N/M 章一致` + 不一致章首差行（本地 ↔ 站点片段）+ 站点侧假名残留行数；结果落 `runs(job='lg-readback')`，控制台项目卡「回读校验」按钮与导入面板入口（面板顶部显示「断点：已提交 N 章」，来自新增 `GET /lg/import-state`）。站点标题与本地译名不同译法也能对上——这就是不按标题、按块序比对的原因。
  - **③ 401 断点续跑监测**：`verifyImport` / `applyImportReport` 对 401 先原地退避重试 2 次（8s，覆盖会话抖动），仍 401 立即**中止本批**并返回 `needAuth` / `stopped:'need-auth'`（旧实现把 401 逐章 catch 成「章节获取失败」，N 章各发一次无效请求且最终 run 记 done）；runner 随即置 `book.state='need-auth'`、**自动置 `config.authRequest`**（等于帮你点了「从站点同步」——站点页面开着时油猴 ≤5s 重推新 token）、进度打 `phase:'need-auth'`、`finishRun('failed', {needAuth,uploaded,pending})`。**断点**：逐章提交成功后把「章 id + 译文内容 sha」写 `chunks`（键 `lg-import-state`，`forgetBook` 一并清），重跑跳过内容一致的已完成章（内容变了 sha 变 → 自然重传，自愈；统计与进度里显示「断点跳过 N 章」）。控制台：项目卡红标「凭据失效」+「重新同步凭据」（把设置页的请求+轮询逻辑抽成 `requestTokenSync()` 复用）、导入面板 `phase:'need-auth'` 渲染 +「继续提交（跳过已完成章）」按钮、任务页队列行显示 `progress.message`。
  - **④ 传输层 curl 兜底（`daemon/curl-fetch.mjs` + `proxy.mjs`，默认开、可关）**：本次实测 **Node/undici 经 Clash 6789 访问 n.novelia.cc 会被稳定 ECONNRESET**（连打 8 次全失败；同代理 curl 成功率约 85%，`/proxy/test` 直连/代理两列都红）——不修的话 GUI 上这些新功能在真机网络下点不动。`isTransportError` 只对传输层失败触发（HTTP 状态错误与调用方 abort 不触发），用 curl 子进程把同一请求重发一次（`-L` 跟 302、`--retry`、`--max-time`、走同一代理/直连判定、`signal` 中止 kill 子进程），回落时打「[proxy] undici 传输失败（ECONNRESET），回落 curl 传输（经代理 …）」；curl 不存在或也失败时保持原错误（`TypeError('fetch failed')` + `cause.code`，调用方分类不变）。开关 `config.proxy.curlFallback`（「网络代理」区块），`POST /proxy/test` 回 `curlFallback`/`curlAvailable`。**实现要点**：必须用**异步 spawn** —— 首版用 `spawnSync` 把事件循环堵死，同进程的 daemon HTTP 服务与测试假服务器都收不到请求，curl 干等到超时（proxy-test 里 90s 卡死暴露）。
  - **测试与夹具**：mock 补 `mode=zh` 整本译文导出 + `POST /chapter/` 提交内容回读（`transUploads`，chapter-task 的 `oldParagraphZh` 与 `mode=zh` 都回读提交内容）；`daemon/lg-align-test.mjs` **38/0**（+21：宽松对齐 7 / 401 收口 5 / 回读校验 5 / runner 断点与 need-auth 4）；`daemon/daemon-test.mjs` **145/0**（+4：站点格式同内容重跑断点全跳过 / 内容变化全部重传 / `GET /lg/import-state` / `lg-readback` 端到端与差异报告，原「站点格式全量提交」用例改写为断点语义）；`daemon/proxy-test.mjs` **32/0**（+6：`isTransportError` 分类 / `curlFallback` 归一化 / undici 失败回落成功 / `createCurlFetch` 走测试代理 + 302 跟随 + POST 体 / 开关关闭不兜底 / `noRetry` 不触发）；`quality-test` 38/0 与 `/ui` 内嵌脚本守卫全过。GUI e2e 钩子 `tools/.e2e-lg-gui.js` 加 `readback-open`/`readback` 阶段（`all` 一把跑完含回读段）。
  - **非目标**：`verifyImport` 的拦截门槛不变（不加假名/未翻比例硬拦，只在回读报告里显示）；不做多书批量回读；不动油猴脚本（need-auth 仍走既有凭据推送链路自愈）。

- **翻译请求带「参考上文/参考下文」（相邻段上下文；默认关闭）**：语义镜像 LinguaGacha v0.125.0 的 `preceding_lines_threshold`（`planning/translation-planner.ts:21,265-293` 的句末标点门槛：从上一段末尾往前收**以句末标点结尾的连续行**，遇不达标行即停、可跨段回溯、最多 N 行），「参考下文」（LG 没有的方向）为对称扩展：往后收到句末标点为止（含该行）。渲染成 user 消息里的两块（`【参考上文】（只用于理解语境，不要翻译，也不要出现在输出里）：` / `【参考下文】（同上）：`，位于术语表之前；system 提示一字不动），块内行首 `#` 转全角防止被 `#n:` 解析器误认。开关：控制台「设置 → 翻译上下文」（`config.translate.contextBefore/contextAfter`，0–20，0 = 关闭）+ CLI `--context-before/--context-after` + `/run options` 单次覆盖。
  - **零行为变化的默认**：关闭态用户消息与旧实现逐字相同（`translate.mjs` 纯函数用例钉住）；段缓存键**仅在上下文非空时**追加上下文分量 → 关闭态与旧键逐字相同（零缓存流失），「关闭 → 打开」会让已缓存段重译一次（「打开 → 关闭」旧键仍命中）。`daemon-test` 新用例同时钉住「只有上下文真正变化的段才重发」。
  - **两处刻意偏离 LG**：① 双向（LG 只有上文）；② **③ 条目级补发重试也带上下文**（LG 重试丢上下文——补发只剩缺行时上下文最有用）。术语表激活仍只看正文行命中（上下文不参与）。
  - **真机预演（只读探针 `tools/.probe-context-preview.mjs`，零写入/零 LLM 请求）**：真站点 `web:syosetu/n7608cw` 前 3 章实测 —— 正文行以句末标点结尾的比例 **326/359（90.8%）**；上文 2 行 / 下文 1 行时 **14 个段里 10 个带上文、11 个带下文**（每章首段天然无上文），上下文累计 19 + 11 行，user 消息字符 **14001 → 15640（+11.7%）**，正文行数与上传契约不变；章内只有 1 个段时上下文无用（1500 字符/30 行没到限的短章），多段章才受益。
  - 测试与夹具：`translate-test` 24/0（+7：关闭态逐字不变 / 块渲染与 `＃` 转义 / 单行段尾部不受影响 / 句末门槛与上限 / 跨段回溯与章首章末 / 下文对称与空行 / 首轮与补发都带上下文）；mock 新增 `mock-ctx` 夹具（40 段短句 → 30+10 两段）与 `/__stats` 的 `lastTranslate.context`、`translateLog`（最近 5 条）；`daemon-test` 141/0（+5：缓存键三种切换 + config 生效 + `/settings` translate 往返与 0–20 夹紧）；其余纯函数套件（quality 38/0、agent 23/0、lg-align 17/0、agent-skills 13/0、processors 11/0、prompt 10/0、glossary-io 7/0、proxy 26/0）全绿。
- **站点请求重试次数可调**：控制台设置页「站点与凭据 → 站点请求重试」0–8（`config.site.retries`，默认 3，保存即生效）；实测整本 167 章逐章抓取时约 1/3 请求首发失败、3 次重试每轮仍剩 2 章左右，调到 8 次基本清零。
- **LG 译文导入支持站点「下载原文」格式（mode=jp）**：站点简介页下载的整本 txt（书名/作者/标签/统计 → `############` → 简介，之后每章 `# 标题` + 空行 + 正文）经 LinguaGacha 翻译后仍是同格式，以前会被「行数不符」拒绝。现在 `/lg/verify`、`lg-import` 队列 runner、CLI `import-lg` 与 Agent 工具 `import_lg_result` 会在「行数不符且文本像站点导出」时**自动抓站点原文逐章 sha1 对齐**（卷/分组标题占两行的 ±2 偏移窗口、逐段空/非空模式校验；任一章对不上即拒绝，绝不输出错位数据），契约格式路径零额外请求；抓原文是 2MB 级请求，链路抖动时**分轮重试**、全轮失败把原因带进错误消息（不再只报「行数不符」）。控制台校验报告标注「已识别站点导出格式（mode=jp），并抓站点原文逐章 sha1 对齐 N 章」，队列 stats 带 `converted`。顺带：清单 `book.key` 与当前项目不一致时直接拒绝（防串项目）。新纯函数 `convertSiteFormat` / `fetchSiteExportLines` / `alignLgResult` 在 `lg-align.mjs`（lg-align-test 17/0，+7）；mock 补 `mode=jp` 夹具（与 chapter-task 同源）、daemon-test 129/0（+2：`/lg/verify` 站点格式自动对齐 3/3、`/run lg-import` 站点格式全量提交）；`tools/.lg-import-sitefmt.mjs` 改为复用同一内核。真机验收（控制台 GUI 点击脚本，非命令行）：`web:syosetu/n7608cw` 导出 34651 行 / 167 章 → 选站点格式 txt 校验 **167/167 章通过**（带自动对齐提示）→ 提交 5 章队列 done（uploaded 5 / failed 0 / converted=true），证据在 `daemon/exports/backup-n7608cw-*/`。
- **站点请求传输层重试**：`SiteClient` 对网络层失败（`ECONNRESET` / `fetch failed` / 超时）默认重试 3 次（退避 300ms×n，`onRetry` 让 CLI 打出「站点请求失败，重试 n」）；HTTP 状态错误（401/400/404/5xx）不重试，语义不变（章节提交与术语表 PUT 都是内容幂等的整章/整表写）。墙内站点只经代理可达、链路抖动频繁——实测整本导入的逐章校验通过率由此从 115/167 升到 165–167/167；测试 daemon-test 129/0（+4 用例：重试后成功 / 耗尽即抛 / 401 不重试 / PUT 重试幂等）。
- **网络代理（出网）**：控制台设置页新增「网络代理」区块（第八个）——站点 API、翻译池、助手/术语池与 Agent 工作区沙箱脚本的出网统一走本机代理（HTTP 绝对形式 + HTTPS CONNECT 隧道，支持 `user:pass@` 凭据）；**保存即生效**，无需重启（未用 Node 内置 `NODE_USE_ENV_PROXY`——它只在进程启动前解析且首值缓存）；直连列表默认 `127.0.0.1,localhost,::1`（mock/测试零影响，关闭时行为与旧版一致）；「测试」按钮做「直连 / 代理」对比探测（`POST /proxy/test`）；不支持 SOCKS5。

### LG 对齐六项（②⑥①⑤③④）

- **② 技能带可执行脚本**：`read_skill` 返回值新增 `baseUrl`（技能包目录的 `file:` URL）——agent 在 `workspace_run` 沙箱里可用 `await import(new URL('scripts/xxx.mjs', baseUrl).href)` 加载技能自带脚本（对齐 LG 的 `matchLiterals` 模式）；沙箱 execArgv 把内置技能根（repo `skills/`）加进 `--allow-fs-read` 白名单（只读——写内置包撞权限模型天然拒绝，用户技能根仍读写）。现有技能包全是纯文档，属纯使能基建（手测：白名单下 import 成功、去掉即 `ERR_ACCESS_DENIED`）。
- **⑥ quality-workflow 审校技能充实（纯内容）**：七码表每码补「取证命令」列；新增「审校循环」节——批量取证优先 `workspace_run` 扫 `warnings/entries.jsonl`（无绑书回落 `list_warnings` 分页）、自启发种子循环 + 种子账本 `work/review-seeds.json`（LG 同构：`completedRounds` + `seeds.{轮次:[{pattern, consumed}]}`，每轮必须更新、禁止跨轮补写、≥3 轮收敛）、处置映射（个别行 → 修句**提案**、整章 → `run_check` 复核后建议 `run_translate` expire 档、术语类 → 转 glossary-workflow、`RETRY_THRESHOLD` → 只读人工）、汇报规范（只挑重点码 + 落地率口径引用 acceptance-scan）；新增 `references/review.md` 七码逐节（判据 → 误报排除 → 处置）。红线写明：只产提案，不直写译文。
- **① ask_user 倒计时默认项（默认值变化）**：追问超时不再一律取消，而是**默认选第一项**（LG 行为；可在「设置 → 助手参数」关掉，关掉 = 维持超时取消）；审批（write）超时行为不变（仍拒绝）。控制台决策卡片新增倒计时提示（「N 秒后将默认选：<第一项>」，归零变「正在按默认项继续…」），超时值由 `/agent/config` 下发（`questionDefaultFirst` / `decisionTimeoutMs`，循环层现值优先）；`setOptions` 白名单加这两个键（布尔 / ≥5000 数值），`/settings` 保存即生效。daemon-test +2（超时默认选第一项 → `decision allowed` + 工具回填 `{"selected":"a","reason":"timeout_default"}`；关闭 → 维持 `ask_cancelled`）。
- **⑤ 调度器自动并发伸缩（默认值变化）**：`maxInFlight` 填 **0 = 自动伸缩**（起步 4，连续成功 `autoRampEvery`（默认 10）次 +1，上限 16；429/503/`retryAfterMs` 减半，下限 1）——此前 0 被 `|| 1` 吞成 1。许可池改档抽 `_setAutoLimit` 供固定/自动共用，`setOptions({maxInFlight:0})` 可热切；`stats()` 在 auto 档显示当前动态许可（并带 `auto` 标志，控制台状态页显示「并发自动（当前 N）」）；修掉设置链路三处 0 被吞（index 两池初始值、`server.schedulerOptionsFrom`、控制台两个保存按钮 + 输入框 `min=0`），说明文案补「填 0 = 自动伸缩」。daemon-test +2（429 后 4 → 2；`autoRampEvery=2` 时 3 次成功 → 5，热切回固定档 2 立即生效）。
- **③ 条目级对账重试**：段内**部分行**解析失败不再整段重来——新增 `parseTranslateAnswerPartial`（命中行 + 缺失行清单，语义与 `parseTranslateAnswer` 逐条一致；原函数一字不动），`translateSegment` 重试循环升级为补发模式：只对缺失行重编号组段补发（`#1..#M` 协议不变），补发计入同一 retry 上限（3 次），空行原样保留不占编号，合并输出长度恒等输入；全失败（一条编号都没对上）走原路径（普通重试、不触发二分），二分兜底与「显式行数检查」可达性同旧实现。**红线**：站点原版是整段重试，此处为内部优化偏离（仅解析部分成功时触发，上传契约与段缓存键不变）。translate-test 17/0（+4：部分缺失只补缺失行且补发请求只有 1 行 / 全失败走旧路径 / 补发耗尽 3 次后失败 / `parseTranslateAnswerPartial` 语义对照；另把原「连续失败 3 次」用例改写为「只补缺失行后成功」并补「空行不占补发编号」）。
- **④ 空行不进请求（探针实测后实装）**：新增只读探针 `tools/.probe-empty-paragraphs.mjs`（`SiteClient` 抓库内第一本书前 N 章统计空段，零写入）——实测真站点 `web:syosetu/n7608cw` 前 3 章 **557 段里 198 段为空（35.5%）**，推翻「站点 paragraphJp 无空段」的旧推断（LG 对比里的空行差异不止存在于本地 txt 摘录）。据此 `translate-pipeline.mjs` 分段前过滤空段（不占编号/token）、提交前原位回填（`translate.mjs` 新增 `splitEmptyParagraphs` / `mergeEmptyParagraphs`；上传段数与顺序不变）；mock 补 `mock-empty` 空段夹具、daemon-test +1（上传 4 段含 2 空段原位回填、请求只带 2 个非空行）、translate-test +1。结论与证据已回写 `docs/lg-compare.md`（三.5 与第四节第 2 条）。

### 连接与凭据

- **控制台「从站点同步」按钮**（设置页「站点与凭据」）：点一下让站点页面把当前短效 token 推过来——`POST /auth/request` 置一条同步请求（5 分钟过期）→ 油猴在 daemon 探测里从 `/ping.pendingAuth` 看到标志后**绕过指纹去重**立即推一次凭据 → `/auth` 收到即清位；按钮在 35s 内等推送到达并回报结果（「已同步（UA · N 个翻译器）」／「未收到推送：确认站点页面已打开并且已登录」）。前提是站点页面开着且已登录——token 只存在站点页面 localStorage，daemon 无法自取；手工粘贴 token 入口保留。
- 油猴 daemon 探测节流 **30s → 5s**（免凭据的本机回环请求，代价可忽略）：自动同步自愈更快（token 刷新后 ≤5s 重推），也让上面那个按钮几秒内生效；仍由指纹短路保证无变化零请求。
- 测试：daemon-test 123/0（+1 标志生命周期/过期语义）、`.e2e-daemon-sync.js` 18/18（+4 强制推送段）、新增控制台车道 `tools/.e2e-token-sync.js` 11/11；queue 九套件与四条控制台车道复跑全绿；改用户脚本按流程走 engine-test 98/0 + `gen-dev` + 篡改猴重装（sha256 整文件一致）。

### 控制台（会话操作）

- **重新生成 / 编辑重发 / 重命名 / 删除会话**（后端 + 控制台一起）：
  - 控制面新增四个 POST 端点：`/agent/session/rename`（空标题 400）、`/agent/session/delete`（跑轮次中 409；挂起审批先按拒绝收尾）、`/agent/message/regenerate`（保留该条用户消息，只丢其后的助手/工具消息后以原文重跑）、`/agent/message/edit`（校验 seq 与角色）。
  - 存储层新增 `deleteAgentMessagesFrom` / `deleteAgentSession`；`agent-session` 新增 `resetSummaryIfBeyond`——摘要由模型生成不可确定性重算，`summaryUpTo` 一旦跨过截断点就整段清掉（否则摘要会引用已删消息）；`runTurn` 新增 `appendUserMessage=false`（重跑不落重复用户消息）。
  - 控制台：消息悬停「编辑」（用户消息→内联编辑器「保存并重发/取消」）与「重新生成」（仅末条助手消息）；顶栏与侧栏会话行「重命名/删除」；截断会让 seq 复用，操作后整表重建消息节点。
  - 测试：agent-test 23/0（+5）、daemon-test 122/0（+6）、新增浏览器车道 `.e2e-agent-session-ops.js` 16/16。

### 助手会话界面

- **助手页从"纯文本流"重做为完整聊天界面**（此前只有一行行纯文本 + 朴素 `<details>` 工具块）：markdown 渲染（标题/列表/引用/表格/行内代码/围栏代码块 + 语言标签与复制按钮、裸 URL 自动链接且只有 http(s) 成链接、其余全部转义）、用户消息气泡右对齐 + 助手通栏、每条消息的时间与 token 用量、工具调用折叠卡（状态点 + 参数/结果分区 + 复制）、审批面板结构化预览（原始 payload 可折叠）、「生成中」闪烁光标与步数指示、智能跟随滚动（用户上翻不拉回）+「回到底部」、空态问候 + 4 条可点建议、侧栏会话行相对时间与运行点、窄窗自适应（≤700px 侧栏收成图标条）。
- 渲染方式：消息按 `seq` 增量 diff（不再每个 SSE 事件整表重绘，保住滚动位置与 `<details>` 展开态）；`renderMarkdown` 等纯函数放模块作用域、经 `${MD_SOURCE}` 内联进页面（既避开 `UI_HTML` 模板字面量的转义陷阱，又能在 Node 侧单测，daemon-test +7 例）。
- **技能面板（只读）**：助手页顶栏新增「技能」——列出 skills/ 全部技能包 + 描述 + 「隐藏」徽标（`disable-model-invocation`，不进 agent 目录但仍可读取）；点技能展开文件 chips（SKILL.md / references/*），点文件看原文（100k 字截断提示）。后端 `/agent/skills` 补 `hidden` 字段且 `files` 改为路径数组，新增 `GET /agent/skill/file`（复用 `skills.read()` 的防逃逸守卫：拒绝 `..`/绝对路径/越界，404/400 分码）；打开面板顺带刷新输入框 `@技能` 候选缓存。daemon-test +2 断言（files 数组/hidden 标注）与 +1 用例（读原文/404/越界/未知技能）。
- **技能双根：内置只读 + 用户技能可编辑（面板与 agent 沙箱）**：技能目录升级为 LG 式双根——内置（repo `skills/`，只读）+ 用户（`daemon/skills-user/`，gitignore，启动即建），**user 同名覆盖 builtin**。面板每项带「内置/用户」徽标：内置看原文（标注只读），用户技能可**编辑保存**（textarea + tmp+rename 原子写，2MB 上限）、**删除此文件**（SKILL.md 是包边界拒单删）、**删除技能**（整包）与面板内**新建**（名字校验 `^[a-z0-9]+(-[a-z0-9]+)*$` + Windows 保留名拒绝）。写端点 `POST /agent/skill/{save,create,delete}` 复用 read() 的路径守卫 + `[skills]` 审计日志。**agent 也能生成技能**：沙箱 execArgv 把用户技能根加进读写白名单（`workspace_run` 脚本可直接写 `<name>/SKILL.md`）。**时效根治**：catalog 从构建时快照改为 `refresh()` 现扫（agent-loop 每轮 + server 三处查询前重扫；system 注入的技能目录每步走 `deps.skills.promptText()` 现值）——新增/编辑技能**免重启**即被 @点名、read_skill 与提示词注入看到。daemon-test +1 全流程用例（create→免重启可见→save→回读→@点名→delete，含内置拒改/越界拒/重复 409/SKILL.md 单删拒）；e2e 车道 agent-ui 12/12 + mention 13/13 回归，面板全流程 CDP 实测通过。
- **会话头部用量条升级**：状态栏在「请求 N」后追加「N 轮 / X tokens / ~Y tok/s」——轮数 = assistant 消息数，tok/s = Σcompletion ÷（末条−首条 assistant 时间差），全部由前端从 snapshot 的 per-message `at`+`usage` 现算（后端零改动）；压缩裁剪后无消息时回落为只显示请求数；e2e 契约「请求 ≥ 2」保持不变。

### 控制台 UI

- **全站换肤为 Windows 经典（PB/VB 那个年代的味道）+ 扁平直角**：**灰打底**——工作区、侧栏、分组框、表格都是 `#c0c0c0`，字段白底，对话区是一块白底"文档窗口"浮在灰工作区上；1px `#808080` 描边、零圆角；**经典蓝只做点缀**——窗口标题栏与侧栏页眉 VB6/Office97 蓝渐变 `#0a246a → #a6caf0`、悬停/选中藏青 `#000080` + 白字（导航、会话行）、表格行 hover 浅蓝 `#d6e2f5`、主按钮与输入焦点藏青、当前项目卡标题条藏青；经典提示条配色（审批面板与 toast 用 `#ffffe1`）；16px 方块滚动条（窄屏回落 10px）；**深色主题退场**（经典 Windows 体系里不存在深色）；字体 Tahoma + Microsoft YaHei UI 12px。
- **图标换 Segoe MDL2 Assets 单色字形**（侧栏 7 项、工具卡、发送键、空态图标）；实现上一律 `String.fromCodePoint(0xE8BD)` 生成，不写 `\u`/CSS `content` 转义——彻底绕开 `UI_HTML` 模板字面量的转义陷阱。
- **各页重排**：任务（派发/队列/最近 run 三段分组框 + 经典网格表）、设置（八个分组框 + 行内 worker 表单）、规则（预设 + 表单 + 表格化列表）、提示词（四槽分组框）、项目（经典面板卡：当前项目带藏青标题条 + 详情表格）、状态（原 JSON 串改为「标签 + 值」属性表 + 双池 / 用量 / RSS 三段）。
- 助手会话界面只换外观（能力见上「助手会话界面」节）；`renderMarkdown` 等纯函数仍在模块作用域经 `${MD_SOURCE}` 内联（可在 Node 侧单测）。
- 既有 DOM 契约全部保留（`#agent-*`、`#agent-log .tool` / `.msg.system`、`.mi/.sel`、行内 display 语义、`data-*`、e2e-lg-gui 断言的按钮文案与文件 input 顺序）；daemon-test 的 `/ui` 结构断言同步保留。

### 修复

- **助手页高度算错**：`.agent-page` 用 `calc(100vh - 顶栏)` 硬算高度，却坐在带内边距的内容区里 → 内容区多出 50px 溢出、冒出竖直滚动条、**输入区被推出视口**；改为 `height:100%` + 内容区 `.agent-active` 模式（让开内边距与滚动条）。
- **右侧留白错位**：聊天区滚动条占在窗口内部，把居中的 928px 消息列挤左 8px，而输入框/审批面板在窗口外不跟着动 → 对话一长就"输入框比消息列右凸 8px"；非助手页则因 `scrollbar-gutter: stable` 常驻 16px 右侧死区（项目页不滚动时页面整体左偏 8px）。统一改为 `scrollbar-gutter: stable both-edges`（两侧对称预留）：三态实测（无滚动条/4 条/30 条消息）消息列与输入框偏差 0.00，各页左右各 30px。
- **`.content` 类名串味**：页面滚动容器与助手消息正文都用 `class="content"`，给容器加底色后助手回复整块被染色 → 容器规则限定为 `.main > .content`。

### 工具 / 启动

- **点击测试基建**：`tools/cdp.mjs` 新增 `setfiles <选择器> <文件…>`（CDP `DOM.setFileInputFiles`，真实文件走磁盘、不经页面字符串，1.7MB 也不怕）与 `CDP_TIMEOUT_MS`（覆盖单条命令的 300s 超时，真机长阶段用）；`tools/.e2e-lg-gui.js` 支持 `window.__LG_GUI_TEST` 阶段化驱动（`all`/`export`/`open`/`verify`/`apply`/`await`）与真实的 bookKey/文件/期望值，mock 车道一把跑完 43/43（原契约格式段 + 新增「站点导出格式自动对齐」段）。
- **托盘不再叠加**（修掉「反复重启后托盘出现两个 7331 实例」）：`daemon.cmd start` 只在没有托盘时拉起（daemon 没跑但有残留托盘时先清理再拉，保证唯一）；`restart` 先清旧托盘再换新 daemon；`stop` 连托盘一起收。四种边界实测：在跑时 start 不新增、restart 后仍 1 个、stop 后托盘归零、干净 start 恰好 1 托盘 + 1 daemon。
- **启动方式去 vbs、全 PowerShell**：新增仓库根 **`daemon.cmd`**（双击 = 启动：端口没有 daemon 就拉起托盘并等就绪后打开控制台；已在跑只开控制台；另支持 `restart|stop|status|console [端口]`——restart 按端口定位进程，用于换新代码）与 **`daemon/tray.cmd`**（只要托盘），逻辑在 `daemon/launch.ps1` / `tray.ps1`；删除 `daemon/tray.vbs`（双击 .ps1 会被记事本截胡，所以保留一个 .cmd 双击壳）。
- 顺带修掉托盘日志的老问题：日志改为按端口分文件 `daemon/.tray-<端口>.log`——原先共用 `.tray.log` 时 cmd 的 `>>` 独占文件句柄，会导致「已有实例在跑时，另一个端口的实例静默起不来」。

### 文档 / 仓库

- **LinguaGacha 流程同文对比入库（`tools/lg-compare/` + `docs/lg-compare.md`）**：同一篇 300 行日文小说摘录分别走 LinguaGacha v0.125.0 的官方 CLI 流程（进程内装配 + 内置 stub 端点，不需要 Electron）和本仓库 `daemon/translate.mjs` 真实核心，两侧每个请求的完整 system/user 提示词全量落盘（`artifacts/*.jsonl`）。实测：LG 9 请求/进请求 178 行（空行零请求、纯符号行预过滤、token 上限分段 13–26 行/请求、术语表 `src -> dst #info` 按 work unit 命中激活、条目级 id 对账 + 缩段重试、`<why>` 结构化思考块）；daemon 10 请求/300 行全进（1500 字符/30 行固定分段、空行占编号、段级重试 + 二分、`jp => zh` 按段命中注入）。报告含六维对比、双方提示词全文与 5 条可借鉴点（仅记录未改码）；LG 侧驱动由 `run-lg-flow.mjs` 复制进 LG 仓库 vitest 跑完即删，LG 仓库跟踪文件零改动。
- **Agent 模式与技能系统同维实测（同一套 `tools/lg-compare/`，`run-lg-flow.mjs agent` + `daemon-agent-driver.mjs`）**：LG 侧装配真 `AgentService`（零 Electron）+ 真 CodeAct 沙箱（`build-workspace` 运行时），stub 扮演 agent 模型发 tool_calls——真 read_skill（builtin/skills/glossary）→ 真 workspace_run 跑提取脚本 → 真 workspace_apply（manual 审批挂起 → 驱动放行）→ 3 条术语事务落 rules 表 → agent 内 run_batch_item_translation 全文翻译（2/9 请求带术语段，与 CLI 激活语义一致）；期间被 LG 真 schema 校验拒过一次（create 缺 `sort` 字段）后修正。daemon 侧真 `createAgentLoop` + 真 skills/ 目录（技能目录进 system + `read_skill` 真正文 + @writing-guide 点名内联）+ 真 decision broker（审批写入/ask_user 提问自动作答）。报告新增「Agent 模式与技能系统」一节：编排者 vs 运维助手定位、SDK 托管 vs 自研循环、工具/技能/审批三张对照表、agent 维度 4 条可借鉴点（技能即预设/技能带脚本/ask_user 默认项/审校分工）。
- 安装/更新流程写清楚（README「安装」+ AGENTS「交付流程」）：三个装法（仓库文件 / 走 mock 装正式构建 / `gen-dev` 后的 dev 构建）、**mock 必须先起着**（8788 没进程时浏览器就是"连接被拒"）、脚本头无 `@updateURL` 所以 **Tampermonkey 不会自动更新**、测试 profile 里重装 ≠ 日常浏览器也更新（两边各自要装并刷新）；daemon/README 补「从站点同步」按钮的前提。
- LinguaGacha 上游源码 junction 挂载到仓库根（`linguagacha/` → `C:\cache\linguagacha`，pin `MANUAL_BUILD_v0.125.0`——spec-06..10 的借鉴出处，另留 `upstream-main` 分支备查；独立仓库不入库）：AGENTS 结构与上手表、README 导航表补行。

## v0.8.0-alpha.2（2026-10-07）

自 v0.8.0-alpha.1 之后的增量：

### 用户脚本

- 「同步 Daemon」→「**Daemon 连接**」：`/ping` 探测式同步、连接状态只读行 + 行尾在线/离线角标（30s 节流）、**凭据自动同步**（默认开：页面加载即推、token 刷新后 ≤30s 自动重推、指纹去重无变化零请求）；模块改名迁移保留 Daemon 地址设置。

### daemon

- **控制台项目一级化（LG 式）**：项目 = 登记的书（一级容器）；侧栏「当前项目」切换器全站跟随；「书籍」页升级为「项目」页（卡片：进度/最近 run/队列/提案 + 详情）；任务/规则/助手/状态跟随当前项目；助手会话按项目分组、绑书会话注入【当前项目】上下文；
- **Agent 工作区（CodeAct，LG 同款）**：`workspace_run`（`--permission` 沙箱脚本执行 + `ws` API：contract/doing/read 章节）与 `workspace_apply`（`changes/**.jsonl` 变更清单 → fp 漂移检测 → 审批 → 事务提交 → 回执）；工作区数据集含 warnings；
- **质检 v2（对齐 LG）**：`FOREIGN_CHAR_RESIDUE` 字素+书写系统分类（片段证据、拉丁短串豁免）、`SIMILARITY` 原始文本比较 + JA→ZH 残留护栏、`PUNCTUATION_MISMATCH` 标点组序列、`TEXT_PRESERVE` 实装（保留段逐位比对+证据）；警告落库 `warnings` 表 → `GET /warnings`、agent `list_warnings`、工作区 `warnings/entries.jsonl`、控制台项目详情；
- **内置保护规则预设**：base/kag/renpy/rpgmaker/wolf 五层（对齐 LG 预设库），规则页切换（`config.textPreserve.preset`），与用户规则按 pattern 优先合并；质检按非空白片段比对（LG 语义）；
- **LG 译文导出/导入进 GUI**：项目页「导出 LG 源文 / 导入 LG 译文」，上传结果 txt → 逐章校验报告（行号三层对齐）→ 提交通过章入队 `lg-import`（面板内实时进度）；
- **连接配置与状态可见化**：端口持久化（`config.serve.port` + 托盘自读）、`GET /ping`、`lastSync`（origin/UA 摘要/翻译器数/`mode: auto|manual`）、跨域白名单可扩展（内置默认不可移除）、设置页「连接」区；
- **设置页 v2**：双模型池（翻译 vs 助手/术语，独立并发限流；助手池显式后不被油猴推送覆盖）、池端点增删改（key 只写回掩码）、token 直填、助手参数（审批/maxSteps/上下文预算）；
- **Windows 托盘**（零依赖 PowerShell NotifyIcon）：隐藏运行 daemon，菜单 = 控制台/状态/日志/重启/退出，意外退出气泡，`shell:startup` 自启。

### 兼容性

- 质检 v2 命中判定变化属预期（更接近 LG）；`runs` 旧数据不动；控制台设置/规则结构兼容旧配置存档（新设置自动回填、模块改名有迁移）。

## v0.8.0-alpha.1（2026-10-06）

首个打点版本：Tampermonkey 用户脚本 + 本地 Node daemon 一起发布。

### 用户脚本（`ntr-toolbox-alpha.user.js`）

- TheNano NTR ToolBox 的 clean-room 重构（spec-01..05 全部实施，行为等价验证）
- AI 术语表提取 / 审核 / 队列：分块 → LLM 提取 → 爬楼式轮次收敛；预览/写入两种模式；断点续跑（分块缓存）；再筛选（模型批量「建议删」）；回滚快照（每目标 20 版）；行覆盖率；运行参数实时生效
- KWG 术语表导入（JSON / 扁平 / `原文 => 译文` / 剪贴板 / 拖拽，统一 diff 弹层）
- 翻译器小工具：添加/删除/复制到 BETA 工作区、填充术语表、工作区同步
- 「同步 Daemon」：把站点凭据与 GPT 翻译器推送给本地 daemon
- 站点自检：启动/路由切换时检查站点挂点，改版告警

### daemon（`daemon/`，Node ≥ 24，零 npm 依赖，状态全在 SQLite）

- **翻译 worker**：站点 GPT 工作区的 Node 替代——逐章翻译回传（分段 1500 字/30 行、`#编号` 协议、术语表按命中行注入、行数不匹配重试、expire/normal/all 档位）；译文上传后立刻释放章节文本（修工作区内存泄漏）；进度与段级缓存落库可续
- **术语管线**：提取 → 核实 → 指南门槛 → 直写/提案（写入前快照、回读校验）；质检七码报告
- **LLM 调度器**：全局并发门（默认 1 = 单线程逆向 Gemini）、key 池轮转 + 阶梯冷却、Retry-After 遵循、RPM 节流、提示词预算（strict 可选）、用量记账；**双模型池**——翻译池 vs 助手/术语池（独立并发门/限流，互不抢占）
- **本地助手 Agent**：LG 式工具调用循环（只读/执行/写入三层工具 + 审批 diff 预览 + 追问）、SQLite 会话与摘要压缩、技能目录（8 个，含 writing-guide / agent-charter 隐藏前置）、控制台「助手」页（SSE 实时流）
- **控制台 GUI**（OpenWebUI 风格，`serve` 后 /ui）：任务派发 / 规则 / 提示词模板 / 书籍 / 状态；设置页：双模型池端点管理（key 只写回掩码）、token 直填、助手参数（审批模式 / maxSteps / 上下文预算）；输入框 @技能点名 / 斜杠命令
- **LG 互通**：术语表 JSON 导入/导出；`export-src` → LinguaGacha 翻译 → `import-lg` 对齐导入（配对清单 + 总行数/每章行数与空模式/源 sha1 三层校验，按站点 GPT 端契约提交）
- **Windows 托盘**（零依赖 PowerShell NotifyIcon）：隐藏运行 daemon；菜单 = 控制台 / 状态 / 日志 / 重启 / 退出；意外退出气泡提醒；`shell:startup` 自启
- 文本处理链（占位符投影/保留段/替换/标点稳定化，行数不变量）、提示词模板（默认与站点镜像逐字一致）、自愈监控（RSS 看门狗 + 看门狗拉起）

### 兼容与安全

- 站点契约经真机核对：`/file` 必带 `filename`、chapter-task `sync` 必填、HTTPS 页面访问本机走 LNA/PNA（CORS 已回 PNA 头）、章节提交体与工作区完全一致
- 控制台跨域白名单（n.novelia.cc + localhost）、仅监听 127.0.0.1；API key 明文不出本机（接口只回掩码）
- 外网请求走本地代理；不向线上站点写测试数据（写入类 e2e 拦截）
