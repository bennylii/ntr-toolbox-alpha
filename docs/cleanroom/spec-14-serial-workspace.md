# spec-14　GPT 工作区（本机队列、多通道与串行分段）

上游 `fd90b2d4` 删除旧 `/workspace/gpt` 后，daemon 沿用了任务串、档位、区间和 Sakura 分段语义。`workspace-task.mjs` 解析任务，`workspace-runner.mjs` 按书互斥领取，`translate-pipeline.mjs` 按 `translatorId=gpt` 串行翻译每个任务。爬虫和账号续期分别见 spec-16、spec-18。

任务由油猴「加入 Daemon 队列 / 队列目标 Daemon」或控制台表单直投。站点队列同步已停用，旧数据与内部回放约定见 [spec-17](spec-17-workspace-two-way.md)。

## 1. 为什么要移植

- 新 GPT-pipeline 工作区是**并发**模型，行为与旧串行工作区差异大；旧工作区在章节级上传/术语表版本/区间选择上的语义更可控。
- daemon 已有单队列、书锁、段缓存、章节进度、提示词/处理链/单池 + 端点选择的调度；移植旧工作区无需新翻译通道。

## 2. 任务模型（旧 TranslateTaskDescriptor）

`parseWorkspaceTask(task)`：

| 任务串 | 解析结果 |
|---|---|
| `web/{providerId}/{novelId}?...` | `kind='web'`、`bookKey='web:{provider}/{id}'`；`startIndex/endIndex/level/forceMetadata` 从 query 读取 |
| `wenku/{novelId}/{volumeId}?...` | `kind='wenku'`、`bookKey='wenku:{novelId}'`、`volumeId=decodeURIComponent(...)` |
| `local/{volumeId}`、`personal/{volumeId}`、`personal2/{volumeId}` | 数据在浏览器 IndexedDB，`supported=false`，直投时跳过 |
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
- 普通翻译与工作区共用 `v2:` 段键。摘要输入包含原文行、处理链版本、非空的 `|pre:`、`|post:` 或 `|pairs:` 以及本段命中的 `|gl:`。旧键没有响应完成证据，保留原记录，禁止回落读取。
- 缓存命中重建上下文：每段完成后（新翻译或命中段缓存）都把 `{source: 处理链投影后的原文, translation: 译文}` 推入 `prevPairs`，因此中断后续跑仍能从缓存按顺序重建本章前文。

### 3.3 执行纪律

- `segmentMode:'sakura'` 下强制 `concurrency=1`：同一章的分段严格串行（`prevPairs` 顺序确定）。单 job 内章节也逐章串行；**任务与任务之间**的并行由 `WorkspaceRunner` 的任务通道负责（§3.4），不在管线内部拆章。
- 上下文开启时（默认 2 段前文 + 1 段后文）每个段请求都会带上下文；`maxPromptChars`（默认 12000）仍生效，长章可调大上限或减小 `prevSegLength`。
- 段失败时不把失败段推入 `prevPairs`；整章中断后已成功段仍在段缓存，重跑时从缓存重放。

### 3.4 多通道领取与启停

- `config.workspace.lanes` 设 2–8 条通道，每条同一时刻只跑一个任务。第一条留空跟随翻译设置，后续留空表示未启用。`workerId` 和 `secondaryWorkerId` 兼容前两条的旧配置。固定端点不能重复，显式 `__pool__` 可共享，`workerIds` 可限定轮转子池。
- 所有通道共享 FIFO，按 `sortOrder,id` 领取。`#claimNext` 排除其它通道的任务和 `bookKey`，也跳过外部书锁。`UPDATE ... WHERE state='pending'` 防止重复领取。没有可领任务时见 §4.2。
- `start(lane)`、`pause(lane)` 的下标从 0 开始，省略时作用于全部通道。每条通道有独立的 `AbortController`。暂停时保留已完成章和已缓存段。运行中清空额外通道的配置时，该通道完成当前任务后退出。
- `beforeBook` 和 `beforeChapter` 共用运行器的串行队列，避免并发调用外部爬虫。单任务内章节和段始终串行。
- `/workspace/config` 保存后若翻译调度器的固定并发上限大于 0 且小于启用通道数，会提升到启用通道数并返回 `llmAdjusted`。自动档 0 保持不变。实际发送还受端点上限、冷却和 RPM 约束，见 [spec-06](spec-06-llm-scheduler.md)。

### 3.5 术语表与段缓存键

- 注入：`chapter-task` 返回的 `dto.glossary` 每章取一次，`buildTranslateMessages` 只保留**当前分段正文里出现过**的条目（`activeGlossaryPairs`），渲染为「翻译的时候参考下面的术语表：」+ `词 => 译`。
- 段缓存键在「原文 + 处理链版本 + 上下文」之外追加 `|gl:<激活条目按词排序后的 JSON>`，**仅当本段命中术语时才追加**：
  - 术语表改动后，命中词的段缓存 miss、重新请求并带上新译法；
  - 没命中词的段键不变，继续命中缓存；
  - 未命中任何术语的段省略 `|gl:`，仍带 `v2:` 前缀。
- 升级后首次需要处理旧缓存段时会增加模型调用。已有完成章继续按原规则跳过，已上传的旧译文需单独核对。
- 站点 `oldGlossaryId === dto.glossaryId` 的整章跳过逻辑不变。
- 术语来源同源：`glossary-pipeline` 只把干净条目 PUT 到站点术语表，翻译读的是 `chapter-task` 的同一份快照；本地 proposals/快照不参与翻译。

### 3.6 段内缺行补发与二分兜底

- 免译行不参与编号、请求或中文判定，按原下标保留。先按 `#编号` 对账；补发收到无编号响应时不清空前几轮已经匹配的译文。截断和拒译响应不入账；拒译由上游标记或未编号的拒译文案识别，编号译文中的拒绝台词不算拒译。
- 明确截断或拒译且还有至少两行待译时，立即把剩余行按顺序对半、串行请求，不原样重发。若只是部分缺行，则先补发；三次尝试均因部分缺行失败且还剩至少两行，才进入二分。每个子段用原有提示词、术语表和外部上下文重新编号；部分缺行时只处理剩余行，截断或拒译时继续拆。每个原始段最多额外发起 8 次子段调用（不含调度器的传输层重试）。
- HTTP 传输/网络错误、未识别为截断或拒译的无编号响应、非中文输出不触发二分；但端点把拒译作为 HTTP 错误返回时按拒译处理（400 `content_policy_refusal` / `error.code=content_filter`）。403 `soft_refusal` 是带抑制窗口的暂时状态，仍按普通错误重试，不拆段绕过冷却。单行拒译直接报错；进入二分后，单行仍截断或无法对账、遇到不可重试的错误、中止或预算耗尽时，整段失败：不以原文冒充译文，不缓存未完成段，也不上传不完整的章节。正常翻译和单章试译共用这条路径。

- Responses 的 EOF、坏帧和缺全局完成事件使用调度器传输重试。`retryExhausted` 直接结束该段，避免再次按内容重试或执行二分。
- 整段、补发及二分子段统一按原译行配对。只有原文与译文整行相同的单个拉丁字素或 2–4 位大写缩写才从中文检测样本中排除。全部豁免时通过，剩余行仍需通过 `detectChinese`。换成模型凭空输出的 `OK` 不享受豁免。

### 3.7 历史译文复核

`GET /progress?candidates=1&book=…&from=…&to=…` 按毫秒时间范围列出相交的翻译运行、区间内的完成记录和现存章日志。旧进度可能已覆盖，日志可能已过期，缺少记录不能证明译文完整。

`POST /workspace/chapter-dryrun` 接受 `book` 或 `task`、`chapterId`、文库的 `volumeId`、从 1 开始的 `startSegment` 及 `maxSegments`（1–5）。起始段超过章尾则拒绝，返回原章段号与行号。成对前文从试译范围内累积。试译会调用模型，但不占书锁、不写段缓存、进度和站点。核对有误后走审校提案和人工应用。

## 4. 持久队列与串行执行器

`workspace_jobs` 表（SQLite，按 job 一行）：

- `task TEXT UNIQUE`、`description`、`bookKey`、`kind`、`volumeId`、`level`、`startIndex`、`endIndex`；
- `origin`：`site | daemon`（默认 `site`；旧库启动时 `ALTER TABLE` 补列并回填 `site`）。`site` 来自站点快照，`daemon` 是控制台/油猴直投的原生任务；
- `state`：`pending | running | done | failed | ignored`（`ignored` = 站点删除墓碑/不可执行）；
- `progressJson` 保存本机进度，`siteProgressJson`、`siteCreateAt/siteFinishAt` 保留历史站点数据。另存 `currentChapter`、`error`、`sortOrder` 和各时间戳。`logJson` 仅供旧库迁移，成功后清空。`logCount` 保存日志总条数，可超过 1000。

`WorkspaceRunner`：

- **入队**只写本地 `workspace_jobs`。`autoImport` 是历史配置，生产环境无自动导入或站点写回。新增任务由用户启动，已完成行的显式重试例外见下文。
- **墓碑恢复**通过 `POST /workspace/control {action:'revive-tombstones'}` 在本机执行。仅恢复带同步墓碑标记、无待写回操作的 `site` 来源 `ignored` 行。清除错误和起止时间，保留进度，回到 `pending` 等待手动启动。非精简的 `GET /workspace` 返回 `tombstones` 计数。
- **结果按顺序判定**。暂停或取消回 `pending`。随后优先检查 `stopped=memory`，即使已有失败章也标 `failed`，记录已完成数、目标数和失败章数，停当前通道并清 `stopAfterBook`，不设 `userPaused`，其它通道继续。其它提前停止（`complete=false` 且非 `max-chapters`）和 `failed>0` 都标失败。无失败的章节上限停止、正常完成或零目标可标 `done`。
- **历史误报完成修正（2026-12）**：启动时一次性（`config.workspaceIncompleteDoneMigrated`）把 `state='done'` 且 `progress.total>0 && progress.finished<progress.total` 的历史行改为 `failed`（清 `finishedAt`，error「历史误报完成：进度未完成（x/y），已改为失败可重试」）；完整完成与 `total=0` 保留 `done`。
- **目录时效（文库更新，2026-10-23 记录）**：任务串只是「选择器快照」，**目录在执行开始时现场获取**——`getNovel`/`getWenku` + `getTranslateTasks`（含各卷 toc）→ `planTargets`：
  - **排队中（pending）更新文库**：开跑时能看到新增章。web 任务按**当前目录索引**切片 `items.slice(startIndex, endIndex)`（新增/删除章会让区间索引漂移）；`level=normal` 只翻无译文、`expire` 翻无译文或 `glossaryUuid` 已变的章。文库单卷任务（`wenku/{id}/{卷ID}`）**忽略区间、整卷跑**，卷内新增章会被带上。爬虫任务（`useBrowserCrawler=true`）在取目录前先 `beforeBook` 把源站元数据/目录写回站点。
  - **卷 ID 失效**：任务串 pin 死 `volumeId`，文库重建换 ID 后运行时按 `task.volumeId !== opt.volumeId` 过滤得 **0 目标 → 任务以 `done`（0 章）收尾且不报错**（日志「计划 0 章」可辨）；新增卷不会被旧任务顺带覆盖，需要用新的卷 ID 重新投递。
  - **运行中（running）更新**：目录在开始时一次性规划，运行中新增的章不在本次计划；完成后点「重试」（done 行可重试）重新现场拉目录，按 `level` + 断点（同 `glossaryUuid` 的 `progress.state==='done'` 章跳过）+ 站点「已有当前术语表译文」三层过滤，只补缺口章。
  - **done 行可重试（2026-12 修正）**：文库更新后手动「重试」即可补缺口。**`done` 行重试一律重新排到队首**（`queuedTop = top || wasDone`；历史 `sortOrder` 会把 done 留在上千条 pending 之后，看起来像「重试无效」），并在**所有 lane 空闲、端点 1 未被用户显式暂停、任务可执行、书锁空闲**时自动开跑端点 1（`stopAfterBook=true`，只跑这本，跑完即停）；返回 `{wasDone, queuedTop, autoStarted, autoStartSkipped}`，跳过原因（已有端点运行 / 端点暂停 / 正在停止 / 任务不可执行 / 书锁被占用）由控制台 toast 显示。`failed`/`ignored` 行重试保持原语义（只重置为 pending，等用户点「开始」）。`pause()` 只给实际暂停的 lane 标 `userPaused=true`，`start()` 清除。
- **操作**：
  - `retry`（failed/ignored → pending，可选 `top` 置顶；done 恒置顶 + 可能自动开跑，见上）、`retry-all`（本地 **failed 与 ignored** 一起重置为 pending，可选 `top` 全部置顶）、`delete`（运行中拒绝）、`clear-done`、
  - `move-top/move-bottom`、`move-up/move-down`（**↑/↓ 由控制台按当前筛选下可见的行移动**：以相邻可见行定位，再提交完整顺序 `reorder`，隐藏的 done/ignored 行不再吃掉一步；相邻行正在运行时拒绝并提示，可见列表首/尾给边界提示）；
  - `clear-queue`（清 pending/failed/ignored，不含 running）、`clear-records`（清 done，即完成记录）；
  - `reorder` 按提交的完整顺序重排，保留运行中的行。两种来源的本机操作均不新增 `workspace_ops`，旧记录退役见 §5。
- **链接**：`state()` 为 web/wenku 任务生成 `url`（web `/novel/{provider}/{id}`、wenku `/wenku/{id}`），local 无链接；UI 任务/项目名渲染为新标签链接。
  `pickSiteOrigin(configOrigin, snapshotOrigin)` 优先使用控制台设置的 `config.origin`，其次使用快照 origin。两者都必须使用 HTTP(S)，并通过 `isLocalOrPrivateHost` 排除回环、私网、`.local` 和 `.internal`。都不适用时回退到 `https://n.novelia.cc`，避免残留的测试快照把任务链接指向本地模拟站。
- **执行选项**按任务串解析档位、区间和卷，分段与上下文取工作区配置。每个任务按所属通道传入 `workerId` 和可选的 `workerIds`，管线不接收 `secondaryWorkerId`。
- **重试/恢复清残留**：`retry`/`retry-all`/`recover`（启动时把 `running` 收成 `pending`）统一重置 `progress.phase='pending'`、清空 `progress.message`/`currentChapter`/`error`，但保留 `progress.finished/total` 与 `chapterIndex/segmentIndex`（进度条不倒退）。`recover` 另外清掉 **pending 行**上残留的 `need-auth` 文案（保留 finished/total；failed 行不动），并清理 holder 为 `daemon:<pid>` 且该 PID 已明确退出（`ESRCH`）的**死进程书锁**；PID 仍存活或无法判断时保守保留。`recover` 对 `running` 行先按磁盘日志文件重算 `logCount`（`recountWorkspaceLog`，文件缺失则归零）再重置为 `pending`；历史日志（磁盘 NDJSON）保留当时的 401 记录。
- **书登记**：job 首次运行时按任务串自动 `upsertBook`（web provider/novel，文库 novel）；跨任务并行时先靠领取阶段的同书排除，实际翻译仍由 `TranslationPipeline` 的 `acquireLock` 与 `/run` 互斥。
- **日志目录**由 `log-files.mjs` 统一解析。`daemon.db` 沿用同级 `logs/`，其它文件库用 `logs/by-db/<规范化完整路径的 SHA-256>/`（含扩展名），每个内存库独享临时根。任务和控制台诊断分存 `workspace/`、`ui/`。
- **迁移**只复制归属唯一且任务匹配的旧文件，保留原件和修改时间。临时文件通过长度、行数核对后同目录改名。已有目的文件优先，重启补计数。冲突或异常的旧 `logJson` 原样留在 `*.legacy-<sha256>.json`，确认落盘后才清旧字段。归属不明的目录和旧 UI 日志保留待核对，待迁移任务保留原计数。
- **写入与读取**按任务追加 `sha1(task).ndjson`，`activeLogs` 保留最近 120 条和实时总数，收尾一次写 `logCount`。详情最多 1000 条。每次从末尾逆读 64 KiB，拼齐 UTF-8 行后按时间正序解析。末尾空行忽略，内部坏行占位置，`limit=0` 读全部。精确重计单独分块扫描，UI 总数按文件大小与修改时间缓存。
- **清理**启动时和每 6 小时按修改时间处理超过 7 天及孤儿任务日志，跳过活动任务。删除任务或 `forgetBook` 同步清理对应文件。清理、清空和恢复只操作当前库的目录。
- **状态查询**用 `listWorkspaceJobsMeta()` 读取行和 `logCount`。运行任务优先取 `activeLogs` 的最近记录和总数，缺失时才读文件尾。墓碑数通过 SQL `instr(error, ?)` 统计。`logs`、`compact` 和日志详情见 §5。

### 4.1 daemon 原生任务（`origin='daemon'`）

控制台和 n.novelia.cc 的 NTR ToolBox 都可以直接往 daemon 队列加任务，**不写站点 `workspace-gpt`**。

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
- **卷清单来源**为 `GET /api/wenku/{id}` 的 `volumeJp[].volumeId`。失败重试 3 次，间隔 1 秒，仍失败则提示并跳过该书。文库串的 `0..65536` 用于对齐站点格式，daemon 按卷执行，见 §4「目录时效」。
- **提交路径**：`daemonAddTasks`（user.js）→ 先 `/ping` 探活（不可达 → `offline` + LNA 提示）→ 每 500 条一批 → `POST /workspace/control {action:'add', tasks, top, source:'userscript'}` → 汇总 `{added, existing, unsupported}` 并 toast「新增 N / 已存在 M / 跳过 K（前 3 条原因）」。`top:true` 时**各批倒序提交**（否则后一批会插到前一批之前）；15s 超时；HTTP 非 2xx、非 JSON、缺 `ok:true`、缺 `result` 一律按失败。
- **「本页/全部卷」语义**：`/wenku` 列表页 = 当前 DOM 内全部 `a[href^="/wenku/"]` 的书（`TaskUtils.wenkuIds()`，**不自动翻页**；DOM 未加载完就少抓），每本书的**每一卷一条任务**（一本书 N 卷 = N 条；无卷的书不加）；`/wenku/{id}` 详情页 = 该本全部卷。唯一例外是文库收藏页 `/favorite/wenku`：`排队GPT v2` 白名单按 `pathname.includes('/wenku')` 命中，走专门分支按 `pageSize=72` 循环翻完整个收藏夹。
- **判重**：daemon 按**任务串一字不差**判已有（包括 `origin=site` 的站点行也计入 `existing`，**不会**转成原生任务或改状态）；同书同卷但档位不同（`normal` vs `expire`）→ 字符串不同 → 视为新任务再加入。`normalizeAddInput` 另有每批 500 上限、批内去重、`task` 截 2000 字、`description` 截 300 字。
- **原生任务语义**：`origin='daemon'`——不写 `workspace-gpt`、不产生 `workspace_ops`、站点 worker 不执行、快照导入 `nativeSkipped` 跳过、不墓碑/不参与站点排序；站点侧的重试/删除不联动，只在控制台操作。
- **与「队列目标=站点」的分叉**：站点目标时文库详情页借站点自己的按钮（先按模式点一遍、再点「排队GPT」）→ 任务进 `workspace-gpt` 由站点 worker 执行，不会同步到 daemon；Daemon 目标时不点站点按钮，直接抓卷直投。

### 4.2 书锁可靠性（跨进程同书互斥）

- **唯一 holder**：`makeLockHolder(role)` → `daemon:<pid>:<role>:<uuid>`，translate / glossary / check 各自独立；同一本书的三种任务真正互斥，先结束的任务不会误删后者的锁。
- **原子获取**：`Store.acquireLock` 在 `BEGIN IMMEDIATE` 事务内「查锁 → 判断 → UPSERT」，消除跨进程竞态；同 holder 重入只刷新 `at`。
- **TTL 与心跳**：TTL **15 分钟**；`runBook` 启动 60 秒心跳 `refreshLock(bookKey, holder)`，`finally` 停心跳并按 holder 精确释放（release 幂等）。
- **死进程接管**：解析 holder 里的 PID；`ESRCH` 明确已退出 → 可立即接管，不必等 TTL；PID 仍存活或无法判断 → 拒绝。冲突错误带 bookKey、holder、持锁秒数、进程状态与「控制台 → GPT 工作区 → 运行锁」提示。
- **janitor**：`serve` 每 60 秒清理死进程锁 + 无 PID 且超过 TTL 的旧格式锁；启动 `recover()` 也清理一次。
- **单实例**：`serve` 在创建 Store 前获取 `<dbPath>.serve.lock`（写 PID）；另一个活进程用同一 DB 时拒绝启动，死 PID 旧锁自动接管。CLI/JobQueue 不受此锁限制，仍靠书锁互斥。
- **领取等待**：工作区 `#claimNext` 在内存同书排除之外再查 `store.isLockActive(bookKey)`，被外部运行器（JobQueue/CLI/另一进程）占用的行跳过；若仍有 pending 但都不可领，lane 进入 `waitingLock`，15 秒重试且可被暂停/新任务/任务完成唤醒，不再直接退出。
- **锁面板**：`GET /workspace` 返回 `locks[]`（bookKey/holder/pid/alive/ageMs/stale/current）；控制台「运行锁」表可清理（活锁拒绝）或强制清理（显式确认），另有「清理死锁/过期锁」；控制面 `clear-lock`（`force`）/`clear-dead-locks`。

## 5. 控制面与旧接口

生产 `serve` 在取得实例锁后，将旧 `pending/inflight/failed` 写回操作转为 `retired` 并保存 `previousState`。CLI 查询不会触发退役。只有显式 `legacyReplay:true` 的内部夹具可以回放历史操作。旧同步协议保存在 [spec-17](spec-17-workspace-two-way.md)。

| 方法/路径 | 语义 |
|---|---|
| `GET /workspace` | 运行器状态、`lanes[]`（含 `waitingLock`）、本机队列、配置、统计、锁、爬虫和账号状态。非精简模式保留旧快照和写回统计等兼容字段，详见下文 |
| `POST /workspace/snapshot`、`/workspace/request`、`/workspace/ops/*` | 旧入口返回 `disabled:true`，领取返回空数组 |
| `POST /workspace/config` | 分段、上下文及 `lanes`，可按 `laneUpdate:{index,workerId,workerIds}` 更新。启用校验与并发调整见 §3.4 |
| `POST /workspace/control` | 任务增删、启停、重试、排序、清理、书锁、`add-lane`、`remove-lane`、`revive-tombstones`。`ops-retry` 和 `reimport` 返回 `disabled:true` |
| `POST /workspace/chapter-dryrun` | 指定起始段和段数试译，见 §3.7 |
| `GET /workspace/logs` | 查询参数 `task=`；返回该任务 `{ok:true,task,logCount,logs}`：`logCount` 为磁盘文件总条数（可 >1000），`logs` 为最近至多 1000 条；任务不存在 → 404 |
| `POST /workspace/test-worker` | 按 `id` 测试已保存端点，或传 `worker` 测试草稿。允许探测停用端点。未知 ID 返回 404，见 spec-15 §5 |
| `GET /ping` | `pendingWorkspace=false`、`pendingWorkspaceOps=0` |

`/workspace` 响应含只读端点清单 `pool`（密钥掩码、停用状态、协议、`translate` 和 `agentStats` 统计），以及 `selection: {translate, agent, workspace, workspaceOverride}`（spec-15 §5）。`auth` 提供账号续期状态，`lanes[]` 提供每条通道的选择、执行状态和进度，`locks[]` 提供持锁进程与存活状态，`llm.maxInFlight` 为翻译调度器的全局并发设置。

`/workspace` 默认 `logs=active`：队列行恒带 `logCount`，但只有正在运行的 lane 当前任务带最近 120 条 `logs`，其余行 `logs=[]`（旧控制台页默认也安全）。`logs=tail|all|full` 兼容旧版全量口径（所有带日志的行各带最近 120 条），`logs=none|0` 强制不带日志。`compact=1` 供控制台轮询，省略 UI 不用的字段（`siteJobs:[]`、`siteRecords:[]`、`snapshot:null`、`ops` 零值、`tombstones:0`、`lastImport:null`）；非 compact 响应字段保持不变。

> 端点**编辑**已统一到设置页（spec-15 §6.1）：工作区页不再渲染只读端点卡片，只保留「工作区端点」下拉与一个「端点池（设置）→」跳转按钮；`/workspace` 的 `pool` 字段保留给下拉与测试接口使用。

`/status` 增 `workspace: {running, stopping, currentTask, currentTasks, lanes[], stats}`。

## 6. 控制台页面

侧栏「GPT 工作区」：

- **通道卡**按配置显示端点或子池选择、开始、暂停、跑完即停、当前任务和日志。未配置的额外通道不能启动。
  - **跑完即停**（`POST /workspace/control {action:'stop-after-book', lane}`）：lane 级一次性标记（`WorkspaceRunner.setStopAfterBook`）——当前任务跑完（无论成败）后不再领取下一个，**不中断当前任务**（与「暂停」abort 当前 lane 相区分）；标记随后自动解除，`start`/`pause` 都会清掉它。状态行显示「跑完即停：当前任务结束后不再领取」；等待书锁的 lane 会被立即唤醒。
- **共享操作行**提供重试、清理、端点池设置跳转及账号续期状态。控制台显示运行任务和浏览器爬虫/Addon 状态。
- **分段设置**：`segLength`（默认 1500）、`segMaxLines`（默认 20）、`prevSegLength`（默认 3000）、`prevSegCount`（默认 2，0–20，0 = 不限段数）、`nextSegCount`（默认 1，0–20，0 = 关闭后文），说明 20 行打包/最后一段截断/普通翻译仍是 1500×30。
- **任务日志**：`#ws-job-log` 面板；队列行「日志」把该任务最近 1000 条日志显示在这里，计数文案用服务器 `logCount` 显示「显示 X / 共 M 条（仅显示最近 1000 条）」（总数 >1000 时仍显示真实总数，加载中显示「共 M 条（日志加载中…）」），轮询保持选择；「关闭」回空态。轮询响应默认只给活动任务带日志，打开非活动任务时按需 `GET /workspace/logs?task=` 懒加载并缓存（仅保留最近看过的 3 个任务；非活动行按 `updatedAt`/`logCount` 判缓存过期，活动行按末条日志签名；加载中显示「日志加载中…」）。
- **新建 daemon 原生任务**（`#ws-add-tasks`）：多行任务串（每行 `task` 或 `task | 说明`）、通用说明 `#ws-add-desc`、`#ws-add-top` 置顶、`#ws-add-submit`、结果行 `#ws-add-info`（`新增 N / 已存在 N / 跳过 N`）。提交 `POST /workspace/control {action:'add',source:'console'}`，不写站点；`local/personal` 会提示不可执行。
- **daemon 队列**（`#ws-queue`）：
  - **工具栏**（`.ws-queue-toolbar`）：筛选下拉（`#ws-queue-filter`：待处理+运行+失败（默认）/全部/待处理+运行/失败/已完成/不可执行/**仅 Daemon 原生**）、条数信息（`#ws-queue-info`，`共 N 条（全量 M）`）、`清空队列`、`清空完成记录`；不提供上一页/下一页；
  - **全量渲染**：筛选后所有行一次性进表（不分页、不截断）；表体容器固定高度 460px、可横向滚动，操作列 `position: sticky; right: 0`；
  - **签名跳过**：轮询先算队列签名（任务、state、sortOrder、progress、error + 筛选，覆盖全部筛选结果），**内容没变就不重建表格**——live 队列有近 500 行时不会每次轮询重建约 4000 个按钮，点击不会被重绘吞掉；
  - **排序**：每行左侧拖拽手柄（`≡`，`draggable=true`）支持 HTML5 拖拽排序（`dragstart` 记 task、`dragover` 高亮目标行、`drop` 按指针 Y 判断插入前/后）；另有 **↑/↓/置顶/置底** 按钮（`title` 说明），运行中的行禁用拖拽与移动；
  - 行内容：顺序、状态（记录来源标「站点记录」）、**来源标签（`daemon 原生` / `站点`）**、任务串/档位/区间/卷、进度条、当前章、错误、**重试/日志/删除**；任务名与项目名是可点击的 n.novelia.cc 链接（新标签，local 无链接；描述为空时用任务串做链接文本）；
  - **进度条语义**（对齐旧工作区）：百分比 = `(finished + error) / total`，`total = 0` 时显示 100%。
- **运行锁**（`#ws-locks`）：显示 bookKey/holder/持锁秒数/进程状态（存活/已退出/无 PID · 超过 TTL · 本进程运行中）；活锁「清理」会被拒绝，另给「强制」按钮（`confirm()` 后 `clear-lock force`）；底部「清理死锁/过期锁」(`clear-dead-locks`)。空态「没有运行中的书锁。」
- **章节预览**可对照原文、旧译、实时分段草稿，或使用「指定段试译」核对章中和章尾。
- 页面激活时轮询 `GET /workspace?logs=active&compact=1`，离开时停止。`wsRefresh()` 共享在途 Promise，期间收到新请求则在本次结束后补跑一轮。通道运行、停止中或等锁时每 1500 ms 刷新，空闲时每 3000 ms 刷新。

## 7. 与旧 auto-novel GPT 工作区的对齐清单

对照基准：旧 `web/src/pages/workspace/GptWorkspace.vue` / `JobQueue.vue` / `JobTaskLink.vue`（最后一版 `8f298282`）与 `workspaceJob.ts`。

### 7.1 已对齐（P0，本轮实现）

| 旧工作区行为 | 本实现 |
|---|---|
| 拖拽排序（`vue-draggable` + `.drag-trigger`） | HTML5 拖拽手柄 + 本地 `reorder`；同时保留 ↑/↓/置顶/置底（旧版只有置顶/置底） |
| 任务名链接 `/novel/{provider}/{id}` / `/wenku/{id}` | 同；origin 改为「先 `config.origin`，拒绝 loopback/私网，否则回退 n.novelia.cc」 |
| 队列与完成记录分表 | 本机队列按状态筛选（待处理+失败/全部/待处理/失败/已完成/不可执行） |
| 批量清理 | 「清空队列（不含运行中）」+「清空完成记录」→ 本地 `clear-queue` / `clear-records` |
| 进度百分比 = `(finished + error) / total`，`total=0` 显示 100% | 同（`wsBar`） |
| 「重试未完成」覆盖 failed **与 ignored** | `retryAll` 同时重置 `failed` 与 `ignored`；支持 `top`（置顶） |
| 置顶/置底 | `retry`/`retry-all` 的 `top` 参数 + 本地移动 |
| `level=sync` 强制同步源文 | 有爬虫 → 爬虫写回 force；**无爬虫钩子时回退站点服务端 `chapter-task?sync=true`**（此前会静默退化成 `expire`） |
| GPT 模式过滤 `<图片>` 开头行 | `splitEmptyParagraphs` 的过滤条件改为「非空且不以 `<图片>` 开头」，提交前原位回填，段数与顺序不变 |

### 7.2 明确不做（并说明原因）

- **local / personal / personal2 任务**依赖浏览器 IndexedDB，直投时跳过。仅在内部回放旧快照时保留不可执行的镜像行。
- **同任务并发**受成对上下文顺序约束，只允许跨书并行。
- **旧 Sakura 退化路径、逐行翻译、模型白名单**：当前明确走 GPT 通道（`translatorId='gpt'`），不实现 Sakura 翻译器/模型探测/元数据翻译（spec-14 §3）。

### 7.3 已知 P1 差距（本轮不实现，只登记）

- 逐段详细日志（旧版每段一行翻译耗时/字符数；本实现是结构化 scope 级日志，段级信息在 `segments` 字段里）。
- 「清空段缓存」按钮（旧版有；本实现段缓存随书/任务的 `segcache` 表管理，暂不提供一键清空入口）。
- 自动模式开关（旧版有「自动开始/自动重试」类开关；本实现目前只有手动「开始/暂停」及已完成行重试时的单次启动）。

## 8. 边界与风险

- **`sync` 档**：有可用爬虫时强制同步源文；爬虫未加载时仍回退站点服务端 `chapter-task?sync=true`。
- **旧 job 无 `finishAt`**：完成判定兼容内存进度（`finished >= total`）。
- **上下文是新增扩展**：旧 Sakura 只提交译文；这里按确认的语义提交「原文 + 译文」成对，并额外提供后文参考；范围仍限本章（默认前文 2 段、后文 1 段）。
- **停止边界**在上传前检查 `shouldStop()`。暂停后已在途的单次上传无法撤回，未完成的章不会开始上传。并发边界见 §3.4，缓存升级成本见 §3.5。
- **队列里可能有几百行**：UI 按用户要求**不分页**，筛选后全量渲染 + 签名跳过重建；拖拽排序提交的是**当前完整顺序**（不受筛选影响），运行中的任务不参与重排。DOM 规模随队列增长，若将来出现上万行再考虑虚拟滚动。
- **端点管理只有一处**：工作区页不再有只读端点卡片，端点的编辑/启停/测试/统计统一在设置页（spec-15 §6.1）；工作区页只保留端点**选择**。
- **原生任务不同步回站点**：`origin='daemon'` 是刻意单向的——站点页面不会看到这些任务，站点 worker 也不会执行它们。需要站点可见时请把「队列目标」切回 `站点`，不要指望快照/写回替原生任务做镜像。
- **书锁不能防浏览器**：油猴页面不是 daemon 锁的持有者；锁只覆盖 daemon 进程（JobQueue/CLI/工作区/另一个 serve）。浏览器工作区与 daemon 同时跑同一本书仍可能重复上传，必须人工避让。
- **活进程的锁不会被 janitor 自动清**：holder 的 PID 仍存活时只能人工「强制清理」；这是为了避免误删另一个正常运行的 daemon。心跳/TTL 用来识别死进程与陈旧无 PID 旧格式。

## 9. 测试

- `workspace-test.mjs` 覆盖原子领取、同书隔离、通道停止优先级、任务恢复、生产零写回、旧库退役、显式历史回放、多库日志隔离、迁移中断和十万行尾读。`locks-test.mjs` 单独验证书锁与实例锁。
- `translate-test.mjs` 与 `quality-test.mjs` 覆盖分段、上下文、术语命中、缩写、二分、内存停止、断流后换端点与旧缓存隔离。
- `daemon-test.mjs` 验证生产控制面、候选清单、试译范围和日志读量。`tools/.e2e-workspace-gui.js`、`.e2e-daemon-queue-add.js`、`.e2e-daemon-queue-live.js`、`.e2e-daemon-sync.js` 验证浏览器端控制与直投。

### 9.1 历史真机只读验证（2026-10-20，旧同步路径）

- 测试 profile（TM 安装构建 sha256 与本地 `ntr-toolbox-alpha.dev.user.js` 整文件一致，版本 `0.8.0-alpha.3-dev`）；打开真实 `/workspace/gpt-pipeline`，`workspace-gpt` 可读，`workers/jobs/uncompletedJobs` 均为 0。
- 自动同步：页面加载后 daemon 收到 `{origin:'https://n.novelia.cc', page:'/', readable:true, workersCount:0, jobs:[]}`；在 pipeline 页停留时因指纹未变不重复推送。
- 手动同步：`POST /workspace/request` → `/ping.pendingWorkspace=true` → ≤5s 内页面强推一次，快照 `page:'/workspace/gpt-pipeline'`，标志清零。
- 写保护：CDP Network 监听强制同步窗口 7s，捕获到的请求只有 daemon `GET /ping` + `POST /workspace/snapshot`，**站点侧非 GET/HEAD 请求为 0**。
- 真实 toc/chapter（`web/kakuyomu/16817330657705436671`）：1279 条 toc、100 条缺 `chapterId` 被剔除；`normal/expire/all` 选中 168/1179/1179；实际章 112 段 → 81 非空行 → 6 个 Sakura 分段（最大 508 字）；第一段原文+模拟译文 851 字进入上下文，消息 `[system,user,assistant,user]`，当前分段仍带 `#1:` 协议，上下文行首 `#` 已转全角。
- 未覆盖：真实 `workspace-gpt` 队列为空，所以「非空任务导入/墓碑」只在 mock/GUI 套件验证；**没有为了测试向线上站点写 synthetic job**。
- 本次改造（1500 字 / 20 行）后，同一 81 非空行章在 mock 套件里压成 2 段左右（`translate-test` 用 40 行夹具验 20 行切分）；后续版本已停用站点队列写回。
