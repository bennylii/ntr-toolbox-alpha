# spec-14 GPT 工作区（daemon 移植版：两端点两任务）

上游 auto-novel `fd90b2d4` 起删除了旧 GPT 工作区（`/workspace/gpt` 重定向到 `/workspace/gpt-pipeline`）。本规格定义在 daemon 控制台里**移植旧工作区**：沿用旧工作区的任务串/档位/区间语义与 Sakura 式分段/前文上下文，走 GPT 通道（`translatorId='gpt'`），并提供站点队列/进度/完成记录的**双向同步**（快照上行 + 队列操作/完成状态下行）。执行层是**共享 FIFO + 两条端点 lane**：最多两个 job 同时运行，每个端点一个，单 job 内仍严格串行。

实现文件：`daemon/workspace-task.mjs`（纯函数）、`daemon/workspace-runner.mjs`（持久队列 + 写回操作）、`daemon/store.mjs`（`workspace_jobs` / `workspace_ops`）、`daemon/translate-pipeline.mjs`（`segmentMode:'sakura'` + 爬虫钩子）、`daemon/translate.mjs`（分段/上下文纯函数）、`daemon/server.mjs`（`/workspace/*`）、`daemon/ui.mjs`（「GPT 工作区」页）、`ntr-toolbox-alpha.user.js`（快照/操作/Addon 桥）。爬虫与账号续期分别见 spec-16 / spec-18。

## 1. 为什么要移植

- 新 GPT-pipeline 工作区是**并发**模型，行为与旧串行工作区差异大；旧工作区在章节级上传/术语表版本/区间选择上的语义更可控。
- daemon 已有单队列、书锁、段缓存、章节进度、提示词/处理链/单池 + 端点选择的调度；移植旧工作区无需新翻译通道。
- 站点侧由油猴把 `workspace-gpt` 的任务/记录推给 daemon；daemon 的队列操作与完成状态经 `workspace_ops` 反向写回站点（§5.1/5.2）。

## 2. 任务模型（旧 TranslateTaskDescriptor）

`parseWorkspaceTask(task)`：

| 任务串 | 解析结果 |
|---|---|
| `web/{providerId}/{novelId}?...` | `kind='web'`、`bookKey='web:{provider}/{id}'`；`startIndex/endIndex/level/forceMetadata` 从 query 读取 |
| `wenku/{novelId}/{volumeId}?...` | `kind='wenku'`、`bookKey='wenku:{novelId}'`、`volumeId=decodeURIComponent(...)` |
| `local|personal|personal2/{volumeId}` | `supported=false`：浏览器 IndexedDB 数据，daemon 不可执行（只镜像） |
| `useBrowserCrawler=true` | web + 六个已知源站 → 可执行（spec-16）；未知源站 → `supported=false` |

默认值：`startIndex=0`、`endIndex=65535`、`level='all'`。档位：

- `normal`：只选从未翻译过的章（toc 项无 `glossaryUuid` 键）；
- `expire`：未译 + 上次术语表版本 ≠ 本次任务当前版本；
- `all`：全部；
- `sync`：源文强制同步/覆盖 + 译文按「当前术语表已译则跳过」执行。任务解析保留 `syncSource=true`（爬虫写源文用 force），译文档位按 `expire`（daemon 日志写明）；
- 未知档位按 `all`。

`syncSource` 的**服务端回退**：`translate-pipeline` 在没有 `beforeChapter` 爬虫钩子时，仍按 `options.syncSource === true` 让站点服务端抓源（`chapter-task?sync=true`），不再静默退化成 `expire` 而不抓源（spec-16 §7）。

章节选择（`selectTargets`，复刻旧 `TranslateWeb/Wenku`）：

1. web：从 toc 剔除缺 `chapterId` 的项 → 按**过滤后**下标 `slice(startIndex, endIndex)` → 再按档位过滤；
2. 文库：`translate-v2` 已是单卷任务，旧实现忽略 `startIndex/endIndex`，daemon 同样忽略；
3. 返回项的 `glossaryUuid` 是**本次任务的当前术语表版本**（断点续跑/进度落库用），不是该章上次版本；`tocIndex` 是过滤后、切片前的下标。

完成判定（`isWorkspaceJobFinished`）：`finishAt > 0` 或 `progress.finished >= progress.total`（且 `total > 0`；新 pipeline 的 `finishAt` 与旧 job 的内存进度都兼容）。

## 3. Sakura 式分段与关联上下文

用户要求「分段按旧 Sakura 工作区的方式，提交关联的上下文」。daemon 不实现 Sakura 翻译器/模型探测/上传门禁，只借用分段与上下文机制，最终仍走 GPT `#编号` 协议。

### 3.1 分段

- `segLength` 默认 **1500**（最小 100），`segMaxLines` 默认 **20**（1–200，0 = 不限）：按每行**原文长度**累加、不含换行；下一行会超字数或已达行数上限就切段；**最后一段按剩余行截断**（不补空行、不跨章借行）；单个超长行仍独占一段（`segmentLinesByLength`）。
- 普通翻译 `/run` 仍用 GPT `segmentLines`：**1500 字 / 30 行**，与工作区互不影响（`segMaxLines` 只在 `segmentMode==='sakura'` 时传入）。
- 翻译前过滤：空行（`trim()===''`）与 `<图片>` 开头行不参与分段/请求；提交前按原下标原位回填（`splitSakuraParagraphs`/`mergeSakuraParagraphs`）。上传段数与顺序不变。

### 3.2 上下文

- 范围：**仅本章**。每章开始 `prevPairs=[]`，不跨章、不跨 job。
- 内容：每个前序分段提交为**一对**消息：
  - `{role:'user', content: 该段原文（行 `\n` 连接）}`；
  - `{role:'assistant', content: 该段译文（行 `\n` 连接）}`。
- 当前分段仍是最后一条 `user` 消息（术语表 + `#1:...` + 单行段「原文到此为止」）；前文块在其之前，并附一句「以上是前文原文与译文对照，只用于理解语境；请只翻译下面的原文。」
- 截断：`prevSegCount` 与 `prevSegLength` 两个上限共同生效。
  - `prevSegCount`（默认 **2**，0 = 不限段数）：从最新分段向旧最多取这么多段。
  - `prevSegLength`（默认 **3000**，0 = 关闭）：在段数上限内是**单段预算**——某段「原文 `join('\n').length` + 译文 `join('\n').length`」超过预算就停，不再借更旧的分段（两段不会因合计超 3000 只剩一段）；`prevSegCount=0` 时退回旧的累计预算语义（逐段累加，超预算即停）。旧值 1000 在 1500 字分段下必然装不下任何一段。
- 后文：`nextSegCount`（默认 **1**，0 = 关闭）取本章**后续最多 N 段**的原文（处理链投影后），渲染成「【参考下文】」块放在当前分段之后；末段自然没有后文。后文进入段缓存键（`|post:…`），调大/调小后已缓存段会重译一次。
- 行首 `#` 转全角（`＃`），防止模型把前文/上下文行回显成 `#n:` 被解析器误认成正文行。
- 与普通翻译的「参考上文/参考下文」互斥：workspace 模式强制 `contextBefore/contextAfter=0`，避免两套上下文叠加（工作区的后文只来自 `nextSegCount`）。
- 段缓存键：在原有「行内容 + 处理链版本」之后，**仅当上下文非空**追加 `|pre:...|post:...` / `|pairs:...`；**仅当本段命中术语表**再追加 `|gl:...`（§3.5）。关闭上下文且无术语命中时与旧键逐字相同（零缓存流失）。
- 缓存命中重建上下文：每段完成后（新翻译或命中段缓存）都把 `{source: 处理链投影后的原文, translation: 译文}` 推入 `prevPairs`，因此中断后续跑仍能从缓存按顺序重建本章前文。

### 3.3 执行纪律

- `segmentMode:'sakura'` 下强制 `concurrency=1`：同一章的分段严格串行（`prevPairs` 顺序确定）。单 job 内章节也逐章串行；**任务与任务之间**的并行由 `WorkspaceRunner` 的两条端点 lane 负责（§3.4），不在管线内部拆章。
- 上下文开启时（默认 2 段前文 + 1 段后文）每个段请求都会带上下文；`maxPromptChars`（默认 12000）仍生效，长章可调大上限或减小 `prevSegLength`。
- 段失败时不把失败段推入 `prevPairs`；整章中断后已成功段仍在段缓存，重跑时从缓存重放。

### 3.4 双端点：两个任务并行、各自启停

- 配置 `config.workspace.secondaryWorkerId`（默认空 = 只有端点 1）。非空时必须是**启用池里的另一个端点**，且不能等于当前生效的工作区端点 1（服务端 400；改端点 1 时也按保存后配置做合并校验）。端点 2 的语义是**第二条 job lane 的端点**，不是同一任务内两章并行。
- 共享一条 FIFO 队列，最多同时运行 **2 个 job**，每条 lane 各取一个；单 job 内章节、分段严格串行（`concurrency=1`）。整本书固定用一个端点。
- **同一 `bookKey` 不会同时跑**：`#claimNext(lane)` 排除另一条 lane 正在跑的任务与书；同书的下一条任务保持 `pending`，等当前书结束后再由任一 lane 领取。
- **原子领取**：`store.claimWorkspaceJob(task)` 用 `UPDATE ... WHERE state='pending'` 条件更新；两条 lane（以及多进程）不会重复领同一行。
- **各自启停**：`start(lane)/pause(lane)`（`lane` 0/1；不传 = 全部）。每条 lane 独立 `AbortController`；暂停只 abort 当前 lane，当前 job 回 `pending`、已完成章/段缓存保留，另一条 lane 继续。上传前管线检查 `shouldStop()`，未到上传点的不完整章不会上传（已在途的单次上传无法撤回）。
- **爬虫钩子串行化**：`beforeBook/beforeChapter` 经 runner 级 promise 链串行进入（外部 crawler 不保证可重入）；LLM 请求本身仍可并行。
- 调度器全局并发门默认 `maxInFlight=1`，两个 job 会被串起来；`POST /workspace/config` 保存端点 2 时若上限为 1 会**自动提到 2**（响应 `llmAdjusted:{from:1,to:2}`，控制台 toast 提示）。`0`（自动）或 ≥2 不动。
- 端点 2 未配置时：`start(1)` 返回失败；`start()` 只启动端点 1。端点 2 在运行中被清空 → 当前 job 跑完后该 lane 退出，不会把下一个任务回落到端点 1。
- 旧 alpha.4 的「同一任务两章并行」已移除；`translate-pipeline` 不再读取 `secondaryWorkerId`，也不会有第二条章节 lane。

### 3.5 术语表与段缓存键

- 注入：`chapter-task` 返回的 `dto.glossary` 每章取一次，`buildTranslateMessages` 只保留**当前分段正文里出现过**的条目（`activeGlossaryPairs`），渲染为「翻译的时候参考下面的术语表：」+ `词 => 译`。
- 段缓存键在「原文 + 处理链版本 + 上下文」之外追加 `|gl:<激活条目按词排序后的 JSON>`，**仅当本段命中术语时才追加**：
  - 术语表改动后，命中词的段缓存 miss、重新请求并带上新译法；
  - 没命中词的段键不变，继续命中缓存；
  - 不含术语的段与旧键逐字相同。
- 代价：升级后带术语命中的已缓存段首轮会重译一次（与后文进入缓存键的变更叠加），之后恢复命中。
- 站点 `oldGlossaryId === dto.glossaryId` 的整章跳过逻辑不变。
- 术语来源同源：`glossary-pipeline` 只把干净条目 PUT 到站点术语表，翻译读的是 `chapter-task` 的同一份快照；本地 proposals/快照不参与翻译。

## 4. 持久队列与串行执行器

`workspace_jobs` 表（SQLite，按 job 一行）：

- `task TEXT UNIQUE`、`description`、`bookKey`、`kind`、`volumeId`、`level`、`startIndex`、`endIndex`；
- `origin`：`site | daemon`（默认 `site`；旧库启动时 `ALTER TABLE` 补列并回填 `site`）。`site` 来自站点快照，`daemon` 是控制台/油猴直投的原生任务；
- `state`：`pending | running | done | failed | ignored`（`ignored` = 站点删除墓碑/不可执行）；
- `progressJson`（daemon 进度）、`siteProgressJson`（站点快照进度）、`siteCreateAt/siteFinishAt`、`currentChapter`、`error`、`logJson`（最近 **500** 条结构化日志）、`sortOrder`、各时间戳。

`WorkspaceRunner`：

- **自动导入**：收到快照后，未完成的 web/文库任务插入 `pending`；local 只出现在站点镜像里（UI 标「不可执行」）；已完成任务不导入。开关 `config.workspace.autoImport`（默认开）。
- **完成记录**：快照 `records`（站点 `uncompletedJobs`）先于 `jobs` 处理。无行的记录：已完成 → `done`，未完成 → `failed`（`progress.fromRecord=true`，可重试）；同一 task 同时出现在 jobs 与 records 时**以队列为准**（记录只是历史，未完成队列恢复为 pending）。
- **不自动开跑**：导入只入队。开始由两条 lane 各自手动触发（`start(0)` / `start(1)`）；不再需要勾选「已停止站点 GPT-pipeline worker」（站点 worker 默认不运行）。
- **墓碑**：站点快照里消失的非终态任务标 `ignored`（error=`站点任务已删除（同步墓碑）`，`TOMBSTONE_MARKER`），避免下一次同步把它当新任务复活；只有站点 `createAt` **变新**（删除后重建）才复活为 `pending`；更旧的 createAt（旧快照/缓存）不复活。快照 `truncated=true` 时跳过墓碑整轮（避免把第 501 条之后的任务误判为删除）。**保护区**：`seen jobs ∪ seen records ∪ 有 pending/inflight 写回操作的 task` 不墓碑——刚完成/刚操作的本地行不会被站点快照误杀。
- **墓碑 origin 守卫（2026-10-23 追加）**：墓碑只在「快照 origin 主机名 == 可信站点」时执行——可信站点取 `config.origin`（未配置时 `n.novelia.cc`），主机名比对、忽略协议差异；回环/私网/mock/他站（`isLocalOrPrivateHost`）与非法 origin**只镜像、绝不墓碑**（e2e 车道页面开着时推快照曾把 live 队列 500+ site 行全打成墓碑，2026-10-22 15:59）。浏览器的推送总带 origin（`body.origin`/HTTP Origin 头），**空 origin 走旧行为放行**（只出现在库调用/旧测试）。结果里 `tombstoneSkipped=true` 标明被守卫拦下，导入日志带 `origin <主机名>` 便于归因。
- **墓碑恢复**：`reviveTombstones()`（控制台「恢复墓碑任务」按钮 / `POST /workspace/control {action:'revive-tombstones'}`）把 error 带墓碑标记的 site 行恢复 `pending`（清 error/finishedAt，保留 `progress` 站点进度，不自动开跑）；带待写回 op 的行与 daemon 原生行、非墓碑原因的 ignored、done 都不动。`GET /workspace` 带 `tombstones` 计数，>0 时运行状态行提示可恢复。
- **站点已完成**：镜像里 `finishAt`/`progress` 判定完成的任务，若 daemon 行是 `pending/failed/ignored` → 标 `done`（不重复上传）；`running` 行不动。
- **站点重新入队**：已有行是 `done/failed/ignored` 且快照 `job.createAt > row.siteCreateAt` → 重置 `pending`（清 error/finishedAt，日志体现）。站点点「重试」也会同步回 daemon。
- **模式化导入（2026-10-23 追加：补抓 additive / 完成同步 doneSync）**：全量导入之外的受控入口——「手动同步工作区」的强推通道（`POST /workspace/request`）带 `mode` 参数，daemon 置一次性标记 `config.workspaceModesOnce`（15 分钟过期；`additive` 与 `doneSync` 互相独立、可并存，同一份快照上叠加执行）。**消费规则**：下一份「`readable !== false` 且 origin 可信（同一 `#snapshotOriginTrusted` 判定，含墓碑守卫的空 origin 旧行为）」的快照才按激活模式执行并消费标记（导入完成即清）；不可读快照（mock 车道页面应答）与 origin 不可信**不消费**——镜像照存，按钮可重试；全部过期时顺手清掉陈旧配置。
  - **补抓 additive**：`jobs[]`/`records[]` 里**任务串在 `workspace_jobs` 不存在**的条目走现有新增分支（jobs → `pending`；records → 完成 `done` / 未完成 `failed` fromRecord）；已存在行**任何字段都不动**（state/progress/siteProgress/siteCreateAt/siteFinishAt/description/sortOrder 全跳过，计数 `skippedExisting`）；整轮**不做墓碑、不复活、不重排**。任务串一字不差才算「已有」——站点重新切片/改档位 → 字符串变化 → 视为新任务照补。
  - **完成同步 doneSync（双向）**：拉回——快照 jobs/records 判定已完成 + daemon 行 `pending/failed` → 标 `done`（`running` 不动；jobs 与 records 双源都查，站点记录确认完成也收，计数 `doneMarked`）；写回——daemon 里**全部** `state=done` 的站点行（含 fromRecord 行）重发幂等 `complete` op（`completeResent`；站点侧幂等应用，浏览器离线挂 ops 队列等下次领取）。两种模式下都**不做墓碑、不复活、不按站点排序**、不覆盖其它字段（`originSkipped=true` 标明被 origin 拦截）。
  - **控制台入口**：共享操作行「从站点抓取新任务」（`#ws-fetch-new` → `mode:'additive'`）与「同步已完成·双向」（`#ws-sync-done` → `mode:'doneSync'`）；站点快照面板的上次导入行按模式渲染「补抓导入：新增 X / 记录新增 Y / 跳过已有 Z」「完成同步：站点已完成→done X / 完成写回 Y」与 origin 不可信提示。
  - **与墓碑守卫的关系**：正交——守卫管全量导入时 origin 不匹配不加墓碑；模式化导入额外要求可信 origin 才新增/对齐，且永不墓碑。
- **站点排序**：快照未截断时按 `snapshot.jobs` 顺序更新 **site 行**的 `sortOrder`；daemon 原生行保留它在当前队列中的槽位（只重排 site 行，不把原生任务挤到队尾），本地未写回的 site 行排后面。
- **原生任务隔离**：`origin='daemon'` 的行不被快照 jobs/records 覆盖状态或描述、不参与墓碑、不因站点排序丢失；`truncated=true` 时整轮排序/墓碑跳过。原生任务只通过 `/workspace/control {action:'add'}` 或控制台表单进入（§4.1）。
- **执行**：`start(lane)` 起一条或两条 lane 循环，各取 `pending` 最小 `sortOrder,id`（排除同书与另一条 lane 已领）；同一 job 内章节/分段串行。暂停 = abort 当前 lane，当前 job 回 `pending`，已完成章/段由 progress/segcache 续跑；另一条 lane 不受影响。重启时 `running → pending`，运行器默认停止。
- **失败**：`runBook` 有失败章 → job `failed`（可重试）；`uploaded>0` 的失败不会丢，重试只补未完成章。`stats.aborted` → `pending`。
- **目录时效（文库更新，2026-10-23 记录）**：任务串只是「选择器快照」，**目录在执行开始时现场获取**——`getNovel`/`getWenku` + `getTranslateTasks`（含各卷 toc）→ `planTargets`：
  - **排队中（pending）更新文库**：开跑时能看到新增章。web 任务按**当前目录索引**切片 `items.slice(startIndex, endIndex)`（新增/删除章会让区间索引漂移）；`level=normal` 只翻无译文、`expire` 翻无译文或 `glossaryUuid` 已变的章。文库单卷任务（`wenku/{id}/{卷ID}`）**忽略区间、整卷跑**，卷内新增章会被带上。爬虫任务（`useBrowserCrawler=true`）在取目录前先 `beforeBook` 把源站元数据/目录写回站点。
  - **卷 ID 失效**：任务串 pin 死 `volumeId`，文库重建换 ID 后运行时按 `task.volumeId !== opt.volumeId` 过滤得 **0 目标 → 任务以 `done`（0 章）收尾且不报错**（日志「计划 0 章」可辨）；新增卷不会被旧任务顺带覆盖，需要站点队列里出现新任务条目（正常导入自动入队，或「从站点抓取新任务」补抓）。
  - **运行中（running）更新**：目录在开始时一次性规划，运行中新增的章不在本次计划；完成后点「重试」（done 行可重试）重新现场拉目录，按 `level` + 断点（同 `glossaryUuid` 的 `progress.state==='done'` 章跳过）+ 站点「已有当前术语表译文」三层过滤，只补缺口章。
  - **快照同步侧不受影响**：文库更新不改站点 `workspace-gpt` 任务条目（`task`/`createAt` 不变）→ 下次导入对已有行是 no-op（只刷新 `siteProgress/siteCreateAt`）；站点重建任务（`createAt` 变新）→ revive/重新入队；站点删除任务 → 同步墓碑（进度保留，可恢复）；新增条目 → 正常导入/补抓。
  - **done 行不自动重跑**：文库更新后需手动「重试」。
- **操作**：
  - `retry`（failed/ignored → pending，可选 `top` 置顶）、`retry-all`（本地 **failed 与 ignored** 一起重置为 pending，可选 `top` 全部置顶 + 一条 `retry-all` 写回）、`delete`（运行中拒绝）、`clear-done`、
  - `move-top/move-bottom`、`move-up/move-down`；
  - `clear-queue`（清 pending/failed/ignored，不含 running）、`clear-records`（清 done，即完成记录）；
  - `reorder`（按提交的完整顺序重排 `sortOrder`，写回一条 `reorder` op）。
  每个操作本地改完即入队一条 `workspace_ops`（§5.2）。**原生任务（`origin='daemon'`）的 retry/delete/reorder/move/complete/progress 一律不生成 op**；`retry-all`/`clear-queue`/`clear-records`/`reorder` 的 payload 只包含 site 任务，站点队列不会看到原生任务。
- **链接**：`state()` 为 web/wenku 任务生成 `url`（web `/novel/{provider}/{id}`、wenku `/wenku/{id}`），local 无链接；UI 任务/项目名渲染为新标签链接。
  origin 由纯函数 `pickSiteOrigin(configOrigin, snapshotOrigin)` 决定：**先取 `config.origin`**（`/auth` 推来的真实站点），其次快照 origin；两者都必须是 http/https 且**主机不是 loopback/私网/`.local`/`.internal`**（`isLocalOrPrivateHost`），否则回退 `https://n.novelia.cc`。这样 live 库里残留的 mock 快照（`http://127.0.0.1:8790`）不会把用户看到的链接指到本地 mock。
- **执行选项**：`translatorId:'gpt'`、`segmentMode:'sakura'`、`segLength/segMaxLines/prevSegLength/prevSegCount/nextSegCount` 来自配置、`level/startIndex/endIndex/volumeId` 来自任务串、`concurrency:1`；**端点按 lane 固定**：lane 1 用 `config.workspace.workerId`（空值跟随 `config.llm.workerId`，spec-15 §4），lane 2 用 `config.workspace.secondaryWorkerId`；**不向管线传 `secondaryWorkerId`**。
- **重试/恢复清残留**：`retry`/`retry-all`/`recover`（启动时把 `running` 收成 `pending`）统一重置 `progress.phase='pending'`、清空 `progress.message`/`currentChapter`/`error`，但保留 `progress.finished/total` 与 `chapterIndex/segmentIndex`（进度条不倒退）。`recover` 另外清掉 **pending 行**上残留的 `need-auth` 文案（保留 finished/total；failed 行不动），并清理 holder 为 `daemon:<pid>` 且该 PID 已明确退出（`ESRCH`）的**死进程书锁**；PID 仍存活或无法判断时保守保留。历史日志（`logJson`）保留当时的 401 记录。
- **书登记**：job 首次运行时按任务串自动 `upsertBook`（web provider/novel，文库 novel）；两 job 并行时先靠领取阶段的同书排除，实际翻译仍由 `TranslationPipeline` 的 `acquireLock` 与 `/run` 互斥。
- **日志**：`translate-pipeline` 通过 `onLog` 上报结构化事件 `{at, level, scope, msg, chapter, chapterIndex, chapterTotal, segments}`，scope = `run|plan|chapter|segment|cache|retry|crawler|upload`；runner 与 store 都截到最近 500 条，旧字符串日志兼容。不落正文。

### 4.1 daemon 原生任务（`origin='daemon'`）

站点快照不是唯一入口：控制台和 n.novelia.cc 的 NTR ToolBox 都可以直接往 daemon 队列加任务，**不写站点 `workspace-gpt`**。

- **API**：`POST /workspace/control {action:'add', tasks:[string|{task,description}], top?, source?}`。一次最多 500 条；逐条 `parseWorkspaceTask`；`local/personal/personal2`、未知源站爬虫等 `supported=false` 的任务跳过并返回 `{task,reason}`。同批重复 task 去重；已存在的 task 不覆盖（返回 `existing`）。`top` 时整批插到队首，否则按递增 `sortOrder` 追加；写一条 `add` 日志，`source` 只影响日志文案（`userscript/browser` = 浏览器、`console` = 控制台、其它 = API）。
- **部分成功**：有新增或已存在 → 200 `{result:{added,existing,unsupported,tasks}}`；全部不可执行/空 → 400，`error` 带前三条原因和当前 state。
- **浏览器入口**：`排队GPT v2` 的「队列目标」默认 `站点`（旧 `workspace-gpt` 路径逐字不变）；选 `Daemon` 时复用同一套任务生成，只把任务缓冲后按 500 条批量提交，不调用 `StorageUtils.addJobs`。文库详情页在 Daemon 目标下改为拉卷目录生成任务，不点站点排队按钮；小说详情页拿不到统计 DOM 时按整本全区间入队。新增「加入 Daemon 队列」模块：任务串留空 = 当前 `/novel/{provider}/{id}`（整本）或 `/wenku/{id}`（全部卷）；也可填多行 `task | 说明`，支持通用说明/档位/置顶。离线与 HTTPS 页面 LNA 拦截都会给出明确 toast。
- **不自动开跑**：两个入口都只入队，开始仍由端点卡手动触发。

#### 4.1.1 油猴文库直投 daemon 的契约（2026-10-23 记录）

两个入口生成同一种任务串（站点契约，一字不差）：

```text
wenku/{系列ID}/{卷ID}?level={normal|expire|all}&forceMetadata=false&startIndex=0&endIndex=65536
web{path}?level={normal|expire|all}&forceMetadata=false&startIndex={from}&endIndex={to}
web{path}?level={normal|expire|all}&forceMetadata=false&useBrowserCrawler=true&startIndex={from}&endIndex={to}
```

- **浏览器爬虫标记**：`排队Sakura v2` / `排队GPT v2` 的面板设置项「浏览器爬虫」（boolean，默认关）勾上后，web 任务串在 `forceMetadata` 之后插入 `useBrowserCrawler=true`（第三条格式）；只对六个源站（`TaskUtils.CRAWLER_PROVIDERS`）生效，**文库任务永远不带**（站点对 wenku 恒写 false）。不勾/白名单外时任务串与旧版逐字节一致。勾上后站点目标需要页面装 addon 才能抓源站，Daemon 目标需要控制台「浏览器爬虫」已加载（加载不到逐章回退站点服务端同步）。

- **档位映射**：油猴设置里的「模式/档位」= 常规→`normal`（只翻无译文章）、过期→`expire`（无译文或 `glossaryUuid` 已变）、重翻→`all`（全部重翻）。UI 没有「全部」这个选项，`all` 对应「重翻」。
- **卷清单来源**：`GET /api/wenku/{id}` 的 `volumeJp[].volumeId`，失败重试 3 次（间隔 1s），仍失败则该书一条不加（弹错误提示，其余书继续）。文库串的 `0..65536` 区间只是格式对齐站点，daemon 解析 wenku 时**忽略区间整卷执行**（§3「目录时效」）。
- **提交路径**：`daemonAddTasks`（user.js）→ 先 `/ping` 探活（不可达 → `offline` + LNA 提示）→ 每 500 条一批 → `POST /workspace/control {action:'add', tasks, top, source:'userscript'}` → 汇总 `{added, existing, unsupported}` 并 toast「新增 N / 已存在 M / 跳过 K（前 3 条原因）」。`top:true` 时**各批倒序提交**（否则后一批会插到前一批之前）；15s 超时；HTTP 非 2xx、非 JSON、缺 `ok:true`、缺 `result` 一律按失败。
- **「本页/全部卷」语义**：`/wenku` 列表页 = 当前 DOM 内全部 `a[href^="/wenku/"]` 的书（`TaskUtils.wenkuIds()`，**不自动翻页**；DOM 未加载完就少抓），每本书的**每一卷一条任务**（一本书 N 卷 = N 条；无卷的书不加）；`/wenku/{id}` 详情页 = 该本全部卷。唯一例外是文库收藏页 `/favorite/wenku`：`排队GPT v2` 白名单按 `pathname.includes('/wenku')` 命中，走专门分支按 `pageSize=72` 循环翻完整个收藏夹。
- **判重**：daemon 按**任务串一字不差**判已有（包括 `origin=site` 的站点行也计入 `existing`，**不会**转成原生任务或改状态）；同书同卷但档位不同（`normal` vs `expire`）→ 字符串不同 → 视为新任务再加入。`normalizeAddInput` 另有每批 500 上限、批内去重、`task` 截 2000 字、`description` 截 300 字。
- **原生任务语义**：`origin='daemon'`——不写 `workspace-gpt`、不产生 `workspace_ops`、站点 worker 不执行、快照导入 `nativeSkipped` 跳过、不墓碑/不参与站点排序；站点侧的重试/删除不联动，只在控制台操作。
- **与「队列目标=站点」的分叉**：站点目标时文库详情页借站点自己的按钮（先按模式点一遍、再点「排队GPT」）→ 任务进 `workspace-gpt` 由站点 worker 执行，daemon 之后经快照导入（`origin=site`）参与双向同步；Daemon 目标时不点站点按钮，直接抓卷直投。

### 4.2 书锁可靠性（跨进程同书互斥）

- **唯一 holder**：`makeLockHolder(role)` → `daemon:<pid>:<role>:<uuid>`，translate / glossary / check 各自独立；同一本书的三种任务真正互斥，先结束的任务不会误删后者的锁。
- **原子获取**：`Store.acquireLock` 在 `BEGIN IMMEDIATE` 事务内「查锁 → 判断 → UPSERT」，消除跨进程竞态；同 holder 重入只刷新 `at`。
- **TTL 与心跳**：TTL **15 分钟**；`runBook` 启动 60 秒心跳 `refreshLock(bookKey, holder)`，`finally` 停心跳并按 holder 精确释放（release 幂等）。
- **死进程接管**：解析 holder 里的 PID；`ESRCH` 明确已退出 → 可立即接管，不必等 TTL；PID 仍存活或无法判断 → 拒绝。冲突错误带 bookKey、holder、持锁秒数、进程状态与「控制台 → GPT 工作区 → 运行锁」提示。
- **janitor**：`serve` 每 60 秒清理死进程锁 + 无 PID 且超过 TTL 的旧格式锁；启动 `recover()` 也清理一次。
- **单实例**：`serve` 在创建 Store 前获取 `<dbPath>.serve.lock`（写 PID）；另一个活进程用同一 DB 时拒绝启动，死 PID 旧锁自动接管。CLI/JobQueue 不受此锁限制，仍靠书锁互斥。
- **领取等待**：工作区 `#claimNext` 在内存同书排除之外再查 `store.isLockActive(bookKey)`，被外部运行器（JobQueue/CLI/另一进程）占用的行跳过；若仍有 pending 但都不可领，lane 进入 `waitingLock`，15 秒重试且可被暂停/新任务/任务完成唤醒，不再直接退出。
- **锁面板**：`GET /workspace` 返回 `locks[]`（bookKey/holder/pid/alive/ageMs/stale/current）；控制台「运行锁」表可清理（活锁拒绝）或强制清理（显式确认），另有「清理死锁/过期锁」；控制面 `clear-lock`（`force`）/`clear-dead-locks`。

## 5. 同步协议（双向）

### 5.1 站点 → daemon（快照上行）

油猴（仅站点域，另放行本机 mock）在现有 5s `/ping` tick 里：

1. 读 `workspace-gpt` 原始 JSON（**不调用**会做加载期迁移并写回的 `StorageUtils._getData`）；
2. 取 `jobs[]` 与 `uncompletedJobs[]` 的 `task/description/createAt/finishAt/progress`，各最多 500 条；分别作为 `jobs` / `records` 上行；只带 `workersCount`、`uncompletedCount`，**不带 workers 的 key/endpoint**；
3. 指纹 `ntr-daemon-workspace-fp`（含 records）变化才 `POST /workspace/snapshot`（`auto:true`），无变化零请求；
4. `/ping.pendingWorkspace`（控制台「手动同步工作区」置位，5 分钟 TTL）绕过指纹强推一次，快照到达 daemon 后清位；
5. 「Daemon 连接」手动按钮 = 凭据 + 工作区快照一起推（force）。

daemon 侧：`POST /workspace/snapshot` 归一化（jobs/records 各 ≤500 条 / 总 ≤1MB，`readable/truncated` 透传），保存站点镜像到 `config.workspaceSnapshot`，清同步标志，再按 §4 对账。`readable=false`（油猴读不到键）只更新镜像，不导入/不墓碑。快照只对账 `origin='site'` 的行；原生任务由 daemon 自己维护（§4.1）。

### 5.2 daemon → 站点（操作/完成状态下行）

`workspace_ops` 表（第 21 张表）：`id/kind/task/payloadJson/state/claimId/claimedAt/error/createAt/appliedAt`；`state ∈ pending|inflight|applied|failed`。启动时 `purgeWorkspaceOps` 把过期 inflight 回 pending、清理 7 天前 applied/failed。

- **入队**：本地 retry/retry-all/delete/clear-done/clear-queue/clear-records/reorder/move（含 ↑↓）/job 结束（complete/progress/pause）各写一条；`retry-all` 只写一条，不逐任务重复。**原生任务不写任何 op**（§4.1），因此站点侧不会收到它不认识的 task。
- **claim**：油猴看到 `/ping.pendingWorkspaceOps > 0` → `POST /workspace/ops/claim {claimId, limit}`；daemon 在事务里把 pending（或 60 秒租约过期的 inflight）标 inflight 并返回 `{id, kind, task, payload, createAt}`。
- **应用**：油猴按站点 `useWorkspaceStore` 的语义把这些操作应用到 `workspace-gpt`，最后一次 `StorageUtils._setData`（发合成 StorageEvent，站点 Vue 能感知；不碰 `workspace-gpt-pipeline`）。全部操作幂等：
  - `retry`：记录移回 `jobs`（新 `createAt`），删记录；
  - `retry-all`：未完成记录移回 jobs，已完成记录保留，local/personal/personal2 跳过；`payload.tasks` 非空时**只处理列出的任务**；`payload.top` 时重试的任务插到队首；
  - `move`：`up/down/top/bottom` 重排 jobs；
  - `delete`：删 job；`scope:'all'` 同时删记录；
  - `clear-done`：删已完成记录（及已完成 job 条目）；
  - `clear-queue`：删 `payload.tasks` 列出的未完成任务（jobs 与 uncompletedJobs 两侧都删）；
  - `clear-records`：删 `payload.tasks` 列出的完成记录（jobs 与 uncompletedJobs 两侧都删）；
  - `reorder`：按 `payload.tasks` 的顺序重排 `jobs`；不在列表里的任务保持原相对顺序排在后面；
  - `complete`：job 移出、记录 upsert（`done` 才写 `finishAt`；失败记录保持未完成，站点「重试未完成」会再次拾取）；
  - `progress`：更新对应 job（或记录）的 progress。
- **ack**：`POST /workspace/ops/ack {claimId, results:[{id, ok, error}]}`；失败项保留为 failed，控制台可「重试失败写回」（`POST /workspace/ops/retry`）。ack 丢失时 60 秒租约到期重新 claim，幂等保证不重复。
- **回推**：应用成功后油猴立即 force `POST /workspace/snapshot`，daemon 拿到规范状态（不依赖指纹）。
- **多标签页**：claimId + 租约保证同一时刻只有一个标签页拿到同一批 op；重复应用安全。

### 控制面

| 方法/路径 | 语义 |
|---|---|
| `GET /workspace` | 运行器状态/`lanes[]`（含 `waitingLock`）/当前任务/队列（含 `origin`）/站点快照/站点记录/配置/统计/上次导入/`ops`/`locks[]`/`crawler`/`auth`/`llm.maxInFlight` |
| `POST /workspace/snapshot` | 浏览器推送站点快照（jobs + records 镜像 + 自动入队；只对账 site 行） |
| `POST /workspace/request` | 置「请油猴强推一次」标志 |
| `POST /workspace/config` | `autoImport`、`segLength`（100–50000）、`segMaxLines`（1–200）、`prevSegLength`（0–100000）、`prevSegCount`（0–20）、`nextSegCount`（0–20）、`workerId`（空 = 跟随翻译设置；非空必须是启用端点，否则 400）、`secondaryWorkerId`（空 = 只有端点 1；非空必须是启用池里的**另一个**端点，否则 400；改 `workerId` 时也按保存后配置校验两者不同；`maxInFlight=1` 时自动提到 2 并返回 `llmAdjusted`） |
| `POST /workspace/control` | `start/pause/retry/retry-all/delete/clear-done/clear-queue/clear-records/reorder/move-top/move-bottom/move-up/move-down/reimport`；新增 `add`（`tasks/top/source`，原生任务入队）、`clear-lock`（`task/force`）、`clear-dead-locks`；`start/pause` 可带 `lane: 0|1`（不传 = 全部；非法 400）。`start lane=1` 前校验端点 2 已配置且不同于端点 1，否则 409 |
| `POST /workspace/ops/claim` | 领取待写回操作（60s 租约） |
| `POST /workspace/ops/ack` | 回报应用结果（applied/failed） |
| `POST /workspace/ops/retry` | 把 failed 重置为 pending |
| `POST /workspace/test-worker` | 对池内指定端点发一句 `ping`（`{id}`）；返回 `{ok,error,content,latencyMs,model,protocol,workerId}`；停用/不在池的也能测；未知 id → 404 `翻译器不存在`（spec-15 §5） |
| `GET /ping` | 增 `pendingWorkspace`、`pendingWorkspaceOps`（只返回布尔/计数） |

`/workspace` 响应增 `pool`：只读端点清单（`{id, model, endpoint, keyTail, off, protocol, profileLabel, stats}`）与 `selection: {translate, agent, workspace, workspaceOverride}`（spec-15 §5），另增 `auth`（`authSession.status()` 摘要，供工作区页显示账号续期状态）、`lanes[]`（每条 `{index,key,label,running,stopping,currentTask,currentChapter,progress,requests,workerId,startedAt,waitingLock,configured}`）、`locks[]`（每条 `{bookKey,holder,pid,alive,ageMs,stale,current}`）与 `llm.maxInFlight`（UI 提示全局并发门）。

> 端点**编辑**已统一到设置页（spec-15 §6.1）：工作区页不再渲染只读端点卡片，只保留「工作区端点」下拉与一个「端点池（设置）→」跳转按钮；`/workspace` 的 `pool` 字段保留给下拉与测试接口使用。

`/status` 增 `workspace: {running, stopping, currentTask, currentTasks, lanes[], stats}`。

## 6. 控制台页面

侧栏「GPT 工作区」：

- **两张端点卡**：
  - 端点 1（`#ws-lane-a`）：`#ws-worker` 下拉（「跟随翻译设置」或指定启用端点，存 `config.workspace.workerId`，只影响工作区队列）、`#ws-start-a` / `#ws-pause-a` / `#ws-stop-after-a`、`#ws-lane-a-state`、当前任务卡 `#ws-current-a`。
  - 端点 2（`#ws-lane-b`）：`#ws-worker2` 下拉（空 = 未配置/只跑端点 1；非空存 `config.workspace.secondaryWorkerId`）、`#ws-start-b` / `#ws-pause-b` / `#ws-stop-after-b`、`#ws-lane-b-state`、当前任务卡 `#ws-current-b`。未配置时开始按钮禁用；保存时若全局并发上限为 1 会提示已自动调到 2。
  - **跑完即停**（`POST /workspace/control {action:'stop-after-book', lane}`）：lane 级一次性标记（`WorkspaceRunner.setStopAfterBook`）——当前任务跑完（无论成败）后不再领取下一个，**不中断当前任务**（与「暂停」abort 当前 lane 相区分）；标记随后自动解除，`start`/`pause` 都会清掉它。状态行显示「跑完即停：当前任务结束后不再领取」；等待书锁的 lane 会被立即唤醒。
  - 每张当前任务卡显示书名/任务串、进度条、当前章、请求数与最近 **60** 条结构化日志（自动滚底）；两张卡各自更新，不复用 DOM id（`#ws-current-logs-a|b`）。`llm.maxInFlight===1` 且端点 2 已配置时提示「全局并发上限 1，两端点会被串行」。
- **共享操作行**：重试未完成/清空已完成/手动同步工作区/按最近快照重新导入/「**端点池（设置）→**」跳转/账号续期状态链接（`#ws-auth-link`，点击跳到设置页「站点与凭据 → 账号自动续期」）；下方显示全局运行状态（运行中 N 个任务 + 两条 lane 的任务串）、站点写回计数（待同步/进行中/失败 + 「重试失败写回」）与浏览器爬虫/Addon 通道状态（spec-16）。
- **分段设置**：`segLength`（默认 1500）、`segMaxLines`（默认 20）、`prevSegLength`（默认 3000）、`prevSegCount`（默认 2，0–20，0 = 不限段数）、`nextSegCount`（默认 1，0–20，0 = 关闭后文）、`autoImport`，说明 20 行打包/最后一段截断/普通翻译仍是 1500×30。
- **任务日志**：`#ws-job-log` 面板；队列行「日志」把该任务完整 500 条日志显示在这里，轮询保持选择；「关闭」回空态。
- **新建 daemon 原生任务**（`#ws-add-tasks`）：多行任务串（每行 `task` 或 `task | 说明`）、通用说明 `#ws-add-desc`、`#ws-add-top` 置顶、`#ws-add-submit`、结果行 `#ws-add-info`（`新增 N / 已存在 N / 跳过 N`）。提交 `POST /workspace/control {action:'add',source:'console'}`，不写站点；`local/personal` 会提示不可执行。
- **daemon 队列**（`#ws-queue`）：
  - **工具栏**（`.ws-queue-toolbar`）：筛选下拉（`#ws-queue-filter`：待处理+运行+失败（默认）/全部/待处理+运行/失败/已完成/不可执行/**仅 Daemon 原生**）、条数信息（`#ws-queue-info`，`共 N 条（全量 M）`）、`清空队列`、`清空完成记录`；不提供上一页/下一页；
  - **全量渲染**：筛选后所有行一次性进表（不分页、不截断）；表体容器固定高度 460px、可横向滚动，操作列 `position: sticky; right: 0`；
  - **签名跳过**：轮询先算队列签名（任务、state、sortOrder、progress、error + 筛选，覆盖全部筛选结果），**内容没变就不重建表格**——live 队列有近 500 行时不会每 1.5s 重建约 4000 个按钮，点击不会被重绘吞掉；
  - **排序**：每行左侧拖拽手柄（`≡`，`draggable=true`）支持 HTML5 拖拽排序（`dragstart` 记 task、`dragover` 高亮目标行、`drop` 按指针 Y 判断插入前/后）；另有 **↑/↓/置顶/置底** 按钮（`title` 说明），运行中的行禁用拖拽与移动；
  - 行内容：顺序、状态（记录来源标「站点记录」）、**来源标签（`daemon 原生` / `站点`）**、任务串/档位/区间/卷、进度条、当前章、错误、**重试/日志/删除**；任务名与项目名是可点击的 n.novelia.cc 链接（新标签，local 无链接；描述为空时用任务串做链接文本）；
  - **进度条语义**（对齐旧工作区）：百分比 = `(finished + error) / total`，`total = 0` 时显示 100%。
- **运行锁**（`#ws-locks`）：显示 bookKey/holder/持锁秒数/进程状态（存活/已退出/无 PID · 超过 TTL · 本进程运行中）；活锁「清理」会被拒绝，另给「强制」按钮（`confirm()` 后 `clear-lock force`）；底部「清理死锁/过期锁」(`clear-dead-locks`)。空态「没有运行中的书锁。」
- **站点快照（默认折叠）**：`<fieldset id="ws-mirror-fold">` 内用 `<details id="ws-mirror-details">` 包住快照元数据与任务/记录表，默认收起；摘要显示「只读、可能与执行队列暂时不一致」与最近推送时间（`#ws-mirror-age`）。折叠只影响显示，轮询继续更新内部内容，不会重置展开状态。快照元数据含时间/origin/page/workers/记录数/截断/可读性/上次导入统计；每任务显示站点进度、完成时间、导入状态；local/爬虫任务标「不可执行」；下方另有站点完成记录（`uncompletedJobs`）表。
- 轮询只在页面激活时进行（1.5s），离开停止。内嵌 JS 遵守 `UI_HTML` 模板约束（禁止反斜杠转义；图标 `String.fromCodePoint`）。

## 7. 与旧 auto-novel GPT 工作区的对齐清单

对照基准：旧 `web/src/pages/workspace/GptWorkspace.vue` / `JobQueue.vue` / `JobTaskLink.vue`（最后一版 `8f298282`）与 `workspaceJob.ts`。

### 7.1 已对齐（P0，本轮实现）

| 旧工作区行为 | 本实现 |
|---|---|
| 拖拽排序（`vue-draggable` + `.drag-trigger`） | HTML5 拖拽手柄 + `reorder` op；同时保留 ↑/↓/置顶/置底（旧版只有置顶/置底） |
| 任务名链接 `/novel/{provider}/{id}` / `/wenku/{id}` | 同；origin 改为「先 `config.origin`，拒绝 loopback/私网，否则回退 n.novelia.cc」 |
| 队列与完成记录分表 | 队列 + 站点完成记录两张表；筛选下拉（待处理+失败/全部/待处理/失败/已完成/不可执行） |
| 批量清理 | 「清空队列（不含运行中）」+「清空完成记录」→ `clear-queue` / `clear-records` op（带 task 列表，页面端只删这些任务） |
| 进度百分比 = `(finished + error) / total`，`total=0` 显示 100% | 同（`wsBar`） |
| 「重试未完成」覆盖 failed **与 ignored** | `retryAll` 同时重置 `failed` 与 `ignored`；支持 `top`（置顶） |
| 置顶/置底 | `retry`/`retry-all` 的 `top` 参数 + `move` op |
| `level=sync` 强制同步源文 | 有爬虫 → 爬虫写回 force；**无爬虫钩子时回退站点服务端 `chapter-task?sync=true`**（此前会静默退化成 `expire`） |
| GPT 模式过滤 `<图片>` 开头行 | `splitEmptyParagraphs` 的过滤条件改为「非空且不以 `<图片>` 开头」，提交前原位回填，段数与顺序不变 |

### 7.2 明确不做（并说明原因）

- **local / personal / personal2 任务**：浏览器 IndexedDB 不在 daemon 可读范围，只镜像不执行（重试与写回也跳过）。
- **任务级并发**：不做站点新 pipeline 的整池并发；daemon 是**共享 FIFO + 最多两个 job lane**（每个端点一个，同书不并发），单 job 内严格串行。旧 alpha.4 的「同一任务内两章并行」已移除，避免与双 job 叠加成 2×2。
- **旧 Sakura 退化路径、逐行翻译、模型白名单**：当前明确走 GPT 通道（`translatorId='gpt'`），不实现 Sakura 翻译器/模型探测/元数据翻译（spec-14 §3）。

### 7.3 已知 P1 差距（本轮不实现，只登记）

- 逐段详细日志（旧版每段一行翻译耗时/字符数；本实现是结构化 scope 级日志，段级信息在 `segments` 字段里）。
- 「清空段缓存」按钮（旧版有；本实现段缓存随书/任务的 `segcache` 表管理，暂不提供一键清空入口）。
- 自动模式开关（旧版有「自动开始/自动重试」类开关；本实现目前只有手动「开始/暂停」+ `autoImport`）。

## 8. 边界与风险

- **双向写回以最后写入为准**：站点与 daemon 不要同时跑同一队列；操作/完成状态会写回站点，但无法探测站点 worker 是否在跑。站点 worker 默认不运行；若同时运行，双方仍没有 claim/lease，可能重复上传同一章。
- **local 不可执行**：浏览器 IndexedDB 不在 daemon 可读范围；只镜像，重试/写回也跳过 local/personal/personal2。
- **`sync` 档**：有可用爬虫时强制同步源文；爬虫未加载时仍回退站点服务端 `chapter-task?sync=true`。
- **旧 job 无 `finishAt`**：完成判定兼容内存进度（`finished >= total`）。
- **站点快照必须完整**：只用 `jobs[] + records[]`；若页面只推送部分队列，daemon 会把缺失项当删除墓碑（快照显式 `truncated` 时跳过整轮墓碑）。
- **上下文是新增扩展**：旧 Sakura 只提交译文；这里按确认的语义提交「原文 + 译文」成对，并额外提供后文参考；范围仍限本章（默认前文 2 段、后文 1 段）。
- **两条 lane 的边界**：两个 job 同时运行（各固定一个端点），同一 `bookKey` 由领取阶段排除；暂停只 abort 当前 lane，job 回 `pending`，已完成章/段保留。已在途的单次 LLM 请求可能仍会完成（管线忽略结果），已在途的单次站点上传无法撤回；上传前的 `shouldStop()` 保证不会开始新的不完整章上传。
- **端点 2 需要并发上限 ≥2**：调度器全局门默认 1，两个 job 会退化成交替单请求；保存端点 2 时自动把 1 提到 2（用户事后手动改回 1 也能跑，只是变慢）。
- **缓存键变更是一次性成本**：20 行/1500 字、后文进入 `|post:`、术语表进入 `|gl:` 都会让已缓存段首轮 miss 重译一次；不会重复上传已完成章节。
- **队列里可能有几百行**：UI 按用户要求**不分页**，筛选后全量渲染 + 签名跳过重建；拖拽排序提交的是**当前完整顺序**（不受筛选影响），运行中的任务不参与重排。DOM 规模随队列增长，若将来出现上万行再考虑虚拟滚动。
- **端点管理只有一处**：工作区页不再有只读端点卡片，端点的编辑/启停/测试/统计统一在设置页（spec-15 §6.1）；工作区页只保留端点**选择**。
- **原生任务不同步回站点**：`origin='daemon'` 是刻意单向的——站点页面不会看到这些任务，站点 worker 也不会执行它们。需要站点可见时请把「队列目标」切回 `站点`，不要指望快照/写回替原生任务做镜像。
- **书锁不能防浏览器**：油猴页面不是 daemon 锁的持有者；锁只覆盖 daemon 进程（JobQueue/CLI/工作区/另一个 serve）。浏览器工作区与 daemon 同时跑同一本书仍可能重复上传，必须人工避让。
- **活进程的锁不会被 janitor 自动清**：holder 的 PID 仍存活时只能人工「强制清理」；这是为了避免误删另一个正常运行的 daemon。心跳/TTL 用来识别死进程与陈旧无 PID 旧格式。

## 9. 测试

- `daemon/workspace-test.mjs`（**57/0**）：任务串解析、web 区间/档位、文库忽略区间、完成判定、快照 jobs/records 归一化/上限、导入/记录/墓碑/复活/重排、暂停/恢复、重试/↑↓/排序/删除、写回操作 claim/ack/失败重试、链接、配置钳制与旧默认迁移、手动同步 TTL，reorder 顺序/未列出的任务保持原相对顺序、clearQueue/clearRecords、retryAll 覆盖 ignored 与 top、`pickSiteOrigin` 拒绝 loopback/私网、`syncSource` 透传，两个端点各跑一个 job、单 lane 内串行、暂停只停当前 lane、同 bookKey 不并发、端点 2 未配置时 `start(1)` 拒绝、`claimWorkspaceJob` 条件领取、`recover` 清 pending need-auth + 死进程锁 + 保留当前进程锁、`prevSegCount`(2)/`nextSegCount`(1)/`secondaryWorkerId` 默认与钳制，**+ 原生 add 批量/去重/不可执行/置顶/origin、输入 500 上限/截断/来源日志/重复添加、截断快照不重排不墓碑、native 槽位精确保留、记录状态机与复活规则、混合 origin 的 retry-all/clear-*/reorder/complete 写回过滤、外部书锁 waitingLock 唤醒、多连接原子领取、书锁唯一 holder/冲突/死 PID 接管/心跳/清理、快照墓碑 origin 守卫（mock/localhost/镜像域拒绝、站点照旧、空 origin 旧行为）+ reviveTombstones（op 阻塞/ack 后恢复/原生行不动/done 不恢复/计数归零）、模式化导入：additive 补抓（只增不覆盖逐字段断言/不墓碑不重排/标记一次性）、doneSync 完成·双向（jobs+records 双源拉回/全部 done 行重发 complete op）、模式并用叠加/15min 过期回落全量/mock origin 拦截不消费**。
- `daemon/locks-test.mjs`（**18/0**）：holder/PID/冲突文案、心跳丢失与异常、Store 锁 TTL/清理/错 holder、单实例锁（畸形文件/死 PID/真实子进程竞争）、旧库 `origin` 迁移幂等。
- `daemon/translate-test.mjs`（**43/0**）：1500 字/20 行/文末截断/超长行、GPT 1500×30 不变、空行与 `<图片>` 过滤回填、成对消息顺序、`prevSegLength` 整段截断、空上下文逐字兼容、管线 sakura 模式、GPT 模式 `<图片>` 行过滤、`syncSource` → `chapter-task?sync=true`、上下文 maxCount、`activeGlossaryPairs`、前文 2 段/后文 1 段、单 job 单 lane、术语表缓存键，**+ 书锁唯一 holder/冲突文案/心跳丢失/管线异常也释放锁**。
- `daemon/daemon-test.mjs`（**194 用例，193 过 / 1 失败——失败为环境敏感的 `/proxy/test`「死代理对比」既有项，基线同样失败，与守卫改动无关**）：`/workspace` 快照/请求/配置/控制面、records 镜像/导入、写回 claim/ack/retry、`/auth/*`、`/crawler/*`、`/browser/*`、站点完成不自动开跑、`/settings` 端点统计、`/ui` 脚本与新标记、调度器用量按端点分账、非空术语表端到端，**+ `add` 批量/重复/400/top 顺序/单数 task、原生快照隔离、`locks[]` 填充态/`clear-lock`（force）/`clear-dead-locks`、单实例锁（活 PID 拒绝/死 PID 接管/释放）、墓碑 origin 守卫（HTTP：mock/他站 skip + 计数 + revive API 幂等）、模式化导入（HTTP：`/workspace/request mode` 置位/400/pendingWorkspace、补抓一次消费后回落全量、不可读快照不消费）**。
- 浏览器：`tools/.e2e-daemon-sync.js`（52/52；手动 + 自动指纹 + `pendingWorkspace` 强推 + records 快照 + ops 应用/ack/回推 + reorder/clear-queue/clear-records/retry-all(top) + Addon fetch/tab 桥）；`tools/.e2e-daemon-queue-add.js`（**45/45**；解析边界/真实路径/文库/错误协议/501 分批与 top/离线）；`tools/.e2e-daemon-queue-live.js`（**12/12**；真 daemon 7372 + 临时 DB：当前页/文库解析、重复、置顶、finally 清理）；`tools/.e2e-workspace-gui.js`（**86/86**；两张端点卡与各自启停、快照折叠、120 行全量渲染/无分页、排序/拖拽/失败·完成·忽略筛选/清空/日志、设置页端点卡与账号块，**+ 原生表单边界/来源标签/锁面板填充态与强制清理**）。

### 9.1 真机只读验证（2026-10-20，n.novelia.cc）

- 测试 profile（TM 安装构建 sha256 与本地 `ntr-toolbox-alpha.dev.user.js` 整文件一致，版本 `0.8.0-alpha.3-dev`）；打开真实 `/workspace/gpt-pipeline`，`workspace-gpt` 可读，`workers/jobs/uncompletedJobs` 均为 0。
- 自动同步：页面加载后 daemon 收到 `{origin:'https://n.novelia.cc', page:'/', readable:true, workersCount:0, jobs:[]}`；在 pipeline 页停留时因指纹未变不重复推送。
- 手动同步：`POST /workspace/request` → `/ping.pendingWorkspace=true` → ≤5s 内页面强推一次，快照 `page:'/workspace/gpt-pipeline'`，标志清零。
- 写保护：CDP Network 监听强制同步窗口 7s，捕获到的请求只有 daemon `GET /ping` + `POST /workspace/snapshot`，**站点侧非 GET/HEAD 请求为 0**。
- 真实 toc/chapter（`web/kakuyomu/16817330657705436671`）：1279 条 toc、100 条缺 `chapterId` 被剔除；`normal/expire/all` 选中 168/1179/1179；实际章 112 段 → 81 非空行 → 6 个 Sakura 分段（最大 508 字）；第一段原文+模拟译文 851 字进入上下文，消息 `[system,user,assistant,user]`，当前分段仍带 `#1:` 协议，上下文行首 `#` 已转全角。
- 未覆盖：真实 `workspace-gpt` 队列为空，所以「非空任务导入/墓碑」只在 mock/GUI 套件验证；**没有为了测试向线上站点写 synthetic job**。
- 本次改造（1500 字 / 20 行）后，同一 81 非空行章在 mock 套件里压成 2 段左右（`translate-test` 用 40 行夹具验 20 行切分）；真实站点的 queue/ops 写回仍需在有真实任务时复核，当前未向线上写入任何测试任务。
