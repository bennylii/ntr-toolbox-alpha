# 架构总览 —— ntr-toolbox-alpha（油猴 + 本地 daemon）

> 本文是**设计架构总览**：组件、数据流、关键决策与契约速查。模块级行为规格在 `docs/cleanroom/spec-01..18`，
> daemon 逐命令/逐页面的操作说明在 `daemon/README.md`，版本记录在 `CHANGELOG.md`。
> 三份文档的分工：本文讲「为什么这样设计 + 怎么拼起来」，spec 讲「行为契约」，daemon/README 讲「怎么用」。

## 1. 一页总览

```
┌─────────────────────────── 浏览器（用户 Chrome）────────────────────────────┐
│  n.novelia.cc 页面                                                          │
│   ├─ 油猴 ntr-toolbox-alpha                                                 │
│   │    ├─ 术语管线 UI（提取/队列/回滚/导入）──── 走站点 API（Bearer）          │
│   │    ├─ Daemon 连接模块 ──── 自动刷新凭据（/ping 探测 + /auth，指纹去重；清单仅手动推）│
│   │    ├─ 工作区同步 ──────── 快照上行 + 操作/完成状态应用（/workspace/ops/*）   │
│   │    ├─ Addon 抓取桥 ────── 长轮询 /browser/next，搬运源站请求与响应           │
│   │    └─ 面板角标 ────────── daemon 在线/离线                                 │
│   └─ 站点 GPT/Sakura 工作区（gpt-pipeline / sakura-pipeline；旧 /workspace/gpt 已重定向）│
└──────────────┬──────────────────────────────────────────┬───────────────────┘
               │ HTTPS（经本地代理 6789 出网）               │ http://127.0.0.1:7331
               ▼                                          ▼ （CORS 白名单 + LNA 授权）
┌───────────────────────── 站点 n.novelia.cc ───────────┐  ┌──────────────────────────────────┐
│ /api/novel|wenku/...  translate-v2  glossary  file    │  │  daemon（Node ≥ 24，零 npm 依赖）  │
└───────────────────────────────────────────────────────┘  │  ├─ 控制面 HTTP（/ui + REST）      │
                                                           │  ├─ pipelines（单队列 FIFO）       │
                                                           │  │   ├─ translate（GPT worker）    │
                                                           │  │   ├─ glossary（术语管线）       │
                                                           │  │   ├─ check（质检 v2）          │
                                                           │  │   └─ lg-import（LG 结果导入）   │
                                                           │  ├─ Agent（工具循环 + 工作区）      │
                                                           │  ├─ LlmScheduler ×2（启用池）      │
                                                           │  ├─ 爬虫（外部 GPL 包，动态加载）   │
                                                           │  ├─ 账号续期（auth.novelia.cc）    │
                                                           │  ├─ SQLite（22 张表）             │
                                                           │  └─ Windows 托盘（tray.ps1）      │
                                                           └──────────────┬───────────────────┘
                                                                          ▼
                                                  LLM 端点（completions / responses / anthropic messages）
```

分工：**浏览器端**负责「拿站点数据 + 写站点术语表 + 把凭据喂给 daemon + 执行页面侧同步/抓取」；**daemon** 负责「调 LLM 干活 + 按站点契约回写 + 提供控制台/Agent」。两者对同一本书互斥（单队列 + 书锁），避免双写。daemon 的出网（站点 API 与 LLM 端点）可经「网络代理」走本机代理——默认关闭、控制台保存即生效（§4.10）。站点工作区的**翻译器与任务队列**都只存在浏览器 localStorage（GPT 翻译器在 `workspace-gpt-pipeline`、共享任务队列在 `workspace-gpt`，Sakura 在 `workspace-sakura`；站点自身没有任何导出/备份功能），脚本的「工作区备份」模块负责它们的导出/导入（契约见 `cleanroom/spec-02-helper-layer.md` §5.1/§5.2；旧 GPT 仓只备份队列，遗留翻译器用「合并旧工作区翻译器」迁移）；daemon 侧的端点池由油猴 `/auth` 推送（只读透传 `{id, model, endpoint, key, concurrency, profile}`）与设置页共同维护，**停用 + 翻译/Agent 各选一个端点 + 工作区覆盖**是 daemon 独有维度（§4.2）。工作区同步是**双向**的：油猴上行 `workspace-gpt` 的 jobs/records 快照，daemon 把队列操作与完成状态经 `workspace_ops` 下发，由页面幂等应用后回推（§4.3.1、spec-17）。

## 2. 进程与目录

- **油猴**：`ntr-toolbox-alpha.user.js` 单文件；dev 构建由 `tools/.gen-dev.mjs` 生成。
- **daemon**：`daemon/index.mjs` 入口（CLI 子命令 + `serve` 常驻）；`serve` 托管控制面 HTTP、管线、Agent；启动入口 = 仓库根 `daemon.cmd`（一键：start/restart/stop/status）或 `daemon/tray.cmd`，实现全在 PowerShell（`launch.ps1` / `tray.ps1`），可选拉起隐藏进程。
- **存储**：一个 SQLite（默认 `daemon/daemon.db`，`--db` 可换）——全部状态可序列化、可续跑；文件系统只有三类产物：`exports/`（LG 导出）、`uploads/`（LG 结果上传）、`work/<sessionId>/`（Agent 工作区，已 gitignore）。
- **mock**：`mock-llm/server.mjs` 一个进程同时模拟 LLM 上游与站点 API（8788 主车道 / 8790 daemon 车道）。
- **KeywordGacha 原项目**：`keywordgacha/`（junction → `C:\cache\keywordgacha`，用户 fork 独立 git 仓库，已 gitignore 不入库）——术语管线提示词与轮次收敛的出处，含「分析结果 → auto-novel 术语表」导出。

## 3. 数据模型（SQLite，22 张表）

| 归属 | 表 | 说明 |
|---|---|---|
| 项目 | `books` | 项目 = 登记的书（key/kind/origin/title/state） |
| 翻译 | `progress` `segcache` `chaptermeta` | 章/段级进度、段缓存（含处理链版本键）、章级重试计数 |
| GPT 工作区（两 lane） | `workspace_jobs` `workspace_ops` | 移植旧 GPT 工作区的持久队列（任务串/档位/区间/状态/进度/日志/站点快照字段/`sortOrder`/`origin`）；`origin=site` 来自快照、`origin=daemon` 来自控制台或 n.novelia.cc 的 NTR ToolBox（不写站点、不产生 ops、不被墓碑）；共享 FIFO 由两条端点 lane 领取（同书排除、条件更新、外部书锁跳过）；下行操作队列（retry/retry-all/move/reorder/delete/clear-done/clear-queue/clear-records/complete/progress，claim/ack/租约） |
| 术语 | `ledger` `chunks` `snapshots` | 术语管线账本、分块缓存、写回前快照（回滚用） |
| 规则/提示词 | `rules` `prompts` | 文本处理链规则、提示词四槽（bookKey='' 为全局） |
| 质检 | `warnings` | 七码警告逐条落库（check 任务全量替换该书） |
| 审校 | `chapter_edits` | 逐行译文修订提案（Agent 只写本地、人审后应用）；只存 diff：`oldText/newText/lineNo` + 原文 `sourceHash` 快照 + 状态机 `pending→applied/rejected/stale/failed/superseded` |
| Agent | `agent_sessions` `agent_messages` `agent_decisions` | 会话/时间线/审批与追问（绑书 = 项目绑定） |
| 运维 | `runs` `usage` `metrics` `locks` `config` | run 记录、用量、RSS 采样、书锁（唯一 holder + 心跳 + 死 PID 接管、TTL 15 分钟）、全局配置（唯一的「全局层」） |

设计要点：**一切工作数据按 bookKey 分账**，`config` 是唯一全局层（凭据/端点池/调度器/serve/提示词全局槽/lastSync）。这使「项目一级化」不需要任何数据迁移。

## 4. 关键子系统

### 4.1 站点契约（真机核对，mock 同步改严）

1. `GET /api/novel|wenku/{...}/translate-v2/{translator}` → 任务 toc（含各章 glossaryUuid）+ glossary；
2. `POST .../translate-v2/{t}/chapter-task/{ch}?sync=false` → `paragraphJp` + 旧译（`sync` 必填，缺了 404）；
3. `POST .../translate-v2/gpt/chapter/{id}` body `{glossaryId, paragraphsZh, sakuraVersion:'0.9'}` → 章节提交（`sakuraVersion` 是站点工作区客户端的固定常量，段落数严格一致）；
4. `PUT .../glossary` 全量替换（写前快照 + 写后回读校验）；
5. `GET .../file?mode=jp-zh&filename=…`（`filename` 必填，缺了 404；另有 `mode=jp`（站点「下载原文」整本导出）与 `mode=zh`（整本译文，回扫/验收用），daemon 用它们做站点格式自动对齐与导入后比对）。

鉴权 = `Authorization: Bearer <站点会话 token>`。会话键：站点 2026-10 起改用 `@novelia/web-kit` 存会话（键名 `web-kit:session:v1`，值 `{token, adminMode}`，**无旧键迁移**），我们按 `web-kit:session:v1` → `auth-v2` → `auth`（`auth.profile.token`）的顺序取（油猴侧 `readSiteToken()`，三处链路共用；见 spec-11）；站点 API **不使用 Cookie**。daemon 自己持有的是 **auth 服务**的 HttpOnly `refresh-token`（登录时由 auth.novelia.cc 下发，加密存本地），只用于换取新 access token，不参与站点 API 请求（spec-18）。

2026-10-20 上游 `fd90b2d4` 复核：`server/src` 只有 3 个文件变化，**上面 1–5 条契约全部未变**。变化的是 `PUT /api/novel/{provider}/{id}/translation`（元数据写入，toc key 改为 `chapterId ?: titleJp`，本项目不调用）、`GET /api/novel/{provider}/{id}` 的同名章节 toc 合并值（结构不变）、Pixiv `createAt` 开始有值；Go Banner API 另一组变化与本项目无关。明细见 `docs/upstream-sync.md`「2026-10-20 后端 API 差异明细」。

401 有两义：带 `WWW-Authenticate: Bearer error="invalid_token"` → 真凭据失效（`code='unauthorized'`，触发 need-auth 自愈链路）；无该头 → 封禁/权限不足（`code='forbidden'`，不触发 need-auth、不中止不重试）。术语表 PUT 的「内容没变 → 400」（web `修改为空` / 文库 `术语表没有改变`）按**幂等成功**处理。证据与处置见 `docs/upstream-sync.md` ⑦⑧。

凭据过期还有一条**主动续期**路径：daemon 用站点账号登录 auth 服务，access 剩余 <20 分钟或站点 401 时单飞刷新（refresh 失败回退密码重登），`SiteClient` 的 `onUnauthorized` 在带 Bearer 挑战时最多重发一次（spec-18）。浏览器推送的 token 只有比当前 token 更晚过期才被接受，避免覆盖刚刷新的 token。

传输层重试：站点在墙内只经代理可达、链路抖动（`ECONNRESET` / `fetch failed` / 超时）频繁，`SiteClient` 对**网络层失败**默认重试 3 次（退避 300ms×n，`onRetry` 回调让 CLI 打出「站点请求失败，重试 n/3」；次数在控制台「站点与凭据」可调 0–8，存 `config.site.retries`）；**HTTP 状态错误（401/400/404/5xx 响应）不重试**，语义不变——章节提交与术语表 PUT 都是内容幂等的整章/整表写，重试安全。实测整本导入的校验通过率由此从 115/167 章升到 165–167/167（同一代理链路）。

### 4.2 LlmScheduler 与端点池（翻译/Agent 各选一个端点）

所有 LLM 调用（翻译分段、术语提取/核实、Agent）都过一个调度器抽象，进程内有**两个实例**，但只有一个端点池（规格 `docs/cleanroom/spec-15-worker-pool-roles.md`）：

- **一个池**：`config.workers = [{id, model, endpoint, key, concurrency, profile}]`——唯一定义源，站点「Daemon 连接」推送与设置页都写这里（最后写入者赢）；`config.workerOff[id]` 控制停用（不进入下拉与调度池）。
- **三处选择**：`config.llm.workerId`（翻译）、`config.agent.llm.workerId`（Agent/术语）、`config.workspace.workerId`（工作区覆盖，空 = 跟随翻译）。**必须选一个**：空/失效 → 第一个启用端点；不做全池轮转。`config.workerRoles` 是遗留键，不读不写。
- **两个实例、同一份启用池**：翻译调度器（`config.llm`）与 Agent 调度器（`config.agent.llm`）各有**独立的并发门/冷却/RPM**，与彼此互不抢在途额度；每次调用由管线显式传 `workerId` 点名。工作区覆盖只在 `runBook` 的 `options.workerId` 上生效，不需要临时改全局池。旧的「助手池显式/跟随」与 `config.agent.workers` 已废弃（启动时一次性迁移，`config.poolMigrated` 守卫）。

池内语义：全局并发门 `maxInFlight`（默认 1 = 单线程逆向 Gemini）、冷却阶梯（15s/30s/60s，业务错误不重试）、Retry-After 遵循、RPM、提示词预算（strict 可选）、用量记账。选中端点冷却时**等它恢复**，不会自动切到其它端点。

**请求形态**全部由 `daemon/llm-protocol.mjs` 承担（三协议：`openai-completions` / `openai-responses` / `anthropic-messages`）——URL、认证头、请求体、tools 三形状、响应解析都在这一处；`scheduler.mjs` 不再经 `engine.createRequester`，`GlossaryEngine` 只服务油猴浏览器侧。`profile`（6 档，与站点 GPT-pipeline 同构）决定思考参数注入；`concurrency` **只记录不生效**（实际并发由全局门决定）。

### 4.3 翻译管线

`runBook` 生命周期：取 toc（按 glossaryUuid 判 expire/normal/all）→ 逐章 chapter-task → 行分段（普通翻译 1500 字/30 行；`segmentMode:'sakura'` 时工作区默认 1500 字/20 行、最后一段截断，见 §4.3.1）→ 段缓存命中检查 → LLM（`#编号` 协议 + 行数校验重试）→ 合并 → 处理链（资源投影/保留段/替换表/标点）→ 上传（§4.1-3 契约）→ 进度落库 → **丢弃本章文本**（内存纪律：浏览器工作区的泄漏修复）。断点续跑靠 progress + segcache。整本沿用 `runBook` 开始时解析出的端点：工作区 `options.workerId` → `config.llm.workerId` → 第一个启用端点。

#### 4.3.1 GPT 工作区（移植旧 `/workspace/gpt`；共享 FIFO + 两端点两任务）

上游 `fd90b2d4` 删除旧串行工作区后，daemon 在控制台「GPT 工作区」页移植其任务语义（规格 `docs/cleanroom/spec-14-serial-workspace.md`）：`workspace-task.mjs` 解析旧任务串（web/wenku/local；`level normal|expire|all|sync`；web 先剔缺 chapterId 再按区间切片，文库忽略区间），`workspace-runner.mjs` 用 `workspace_jobs` 表维护持久队列并驱动**两条端点 lane**（共享 FIFO，最多两个 job 同时运行，每个端点一个；同一 `bookKey` 领取时排除；条件更新 `claimWorkspaceJob` 原子领取；外部书锁占用的行跳过，全部不可领时 lane 进入 `waitingLock` 15s 重试；单 job 内章/段严格串行）；`translate-pipeline.mjs` 的 `segmentMode:'sakura'` 提供 **1500 字 / 20 行**按行分段（最后一段按剩余行截断）、空行/`<图片>` 过滤回填、每章重置的「原文 user + 译文 assistant」成对上下文（默认前文 **2 段**、单段预算 3000；另有 **1 段**后文原文作参考），通道仍是 GPT `#n:` 协议。两张端点卡各自选择端点并各自启停：端点 1 用 `config.workspace.workerId`（空 = 跟随翻译设置），端点 2 用 `config.workspace.secondaryWorkerId`（空 = 只跑端点 1）；暂停只 abort 当前 lane，job 回 `pending`，另一条继续。端点 2 启用时全局并发上限 1 自动提到 2。术语表只保留本段正文命中的条目，且命中词进入段缓存键（改术语表只重译命中段）。日志是结构化对象（scope/章/段/等级），runner 保留最近 500 条，每张卡显示当前任务最近 60 条。

**daemon 原生任务**：`workspace_jobs.origin` 区分 `site`（快照导入）与 `daemon`（控制台表单 / `POST /workspace/control {action:'add'}` / n.novelia.cc 的 NTR ToolBox 直投）。原生任务不写 `workspace-gpt`、不被快照覆盖或墓碑、不参与站点排序（保留槽位）、所有操作不产生 `workspace_ops`；`local/personal*` 与未知源站爬虫任务在入队时即拒绝。浏览器「排队GPT v2」有「队列目标：站点/Daemon」，默认站点保持旧路径；新模块「加入 Daemon 队列」支持当前页整本/文库全部卷与多行 `task | 说明`。两个入口都只入队，不自动开跑。

**书锁可靠性**：`book-lock.mjs` 的 holder 为 `daemon:<pid>:<role>:<uuid>`（translate/glossary/check 各自唯一），`Store.acquireLock` 用 `BEGIN IMMEDIATE` 原子获取；TTL 15 分钟，管线 60 秒心跳续租，`release()` 幂等且按 holder 精确删除；死 PID（ESRCH）可立即接管，活 PID 拒绝，冲突文案带 bookKey/holder/持锁时长。`serve` 另用 `<dbPath>.serve.lock` 保证单实例（死 PID 旧锁自动接管），启动与每 60 秒 janitor 清理死锁/过期无 PID 锁。控制台「运行锁」面板与 `clear-lock`/`clear-dead-locks` 提供人工清理（活锁需 force）。

同步是**双向**的（`spec-17`）：油猴把 `workspace-gpt` 的 `jobs[]` 与 `uncompletedJobs[]`（records）随快照上行（任务/进度/完成记录变化才推，`pendingWorkspace` 可强推）；daemon 的 retry/retry-all（含 ignored、含置顶）/↑↓/置顶置底/拖拽重排(reorder)/删除/清空已完成/清空队列/清空完成记录/job 完成或暂停经 `workspace_ops` 下发，页面按站点 store 语义幂等应用、ack 后立即强推。站点删除的任务留 `ignored` 墓碑（seen jobs ∪ records ∪ 待写回操作 ∪ 全部原生任务 是保护区）；local 任务只镜像不可执行；原生任务不参与双向同步。**墓碑有 origin 守卫**（2026-10-23）：快照 origin 主机名与可信站点（`config.origin`，未配置时 `n.novelia.cc`）不匹配——mock/回环/私网/他站——只镜像、绝不墓碑（测试车道页面开着推快照曾把 live 队列 503 行全打成墓碑）；空 origin（库调用/旧测试路径）保持旧行为；误伤由控制台「恢复墓碑任务」（`revive-tombstones`，保留进度、不自动开跑）一键恢复。**模式化导入**（2026-10-23）：控制台「从站点抓取新任务」（`mode:'additive'`，只补队列里没有的任务/记录，已有行逐字段不动、不墓碑不重排）与「同步已完成·双向」（`mode:'doneSync'`，拉回站点已完成 pending/failed→done + 全部 done 站点行重发幂等 complete op）；两按钮共用 `/workspace/request` 强推通道与一次性 `workspaceModesOnce` 标记（15 分钟过期、可并存），仅对 origin 可信的可读快照生效。任务名/项目名在 UI 里链到 n.novelia.cc（local 无链接）——链接 origin 由 `pickSiteOrigin(configOrigin, snapshotOrigin)` 决定：**先取 `config.origin`**，拒绝 loopback/私网主机，否则回退 `https://n.novelia.cc`（避免把用户指向本地 mock 快照）。

**队列 UI 的可用性约束**（实机验收后定的规矩）：live 队列可能几百行且用户要求**不分页**，所以控制台每 1.5s 轮询**先算签名**（任务/state/sortOrder/progress/error + 筛选，覆盖全部筛选结果），没变就不重建表格；筛选后所有行一次性渲染（容器固定 460px 滚动），拖拽排序提交的是**当前完整顺序**，运行中的任务不参与重排。端点的编辑/启停/测试/统计**只在设置页**（工作区页只做「选择」）。

#### 4.3.2 浏览器爬虫（`useBrowserCrawler`）

站点解析器来自外部 `auto-novel/packages/crawler`（GPL-3.0，不入库）：`crawler-service.mjs` 按 `AUTO_NOVEL_CRAWLER` → 配置路径 → 本机默认路径动态 `import()`，`ky` 从该包自己的 node_modules 解析；加载不到时逐章回退站点服务端同步（`chapter-task?sync=true`）。六个源站（syosetu/kakuyomu/novelup/hameln/alphapolis/pixiv）；传输可选 `direct`（Node 经代理）或 `browser`（页面 addon 通道：daemon 把请求放进 `BrowserBridge`，油猴长轮询 `/browser/next` 调 `Addon.fetch/tabFetch` 并回传 base64，白名单仅六源站 + pximg、仅 GET/HEAD/POST）。抓到的元数据/章节由 `crawler-writeback.mjs` 按站点契约写回：非 `sync` 档目录**仅允许追加**（缩短/改动已有条目跳过），章节非 force 时 `POST`、已存在视为跳过；force 先 `PUT`、404 再 `POST`。规格 `docs/cleanroom/spec-16`。

### 4.4 术语管线

SCAN（分块缓存）→ EXTRACT（爬楼式轮次收敛）→ VERIFY（证据核实）→ 指南门槛 → 直写（快照+回读校验）或进 `proposals`（人工复核）。中断可续（chunks + ledger）。

### 4.5 质检 v2（对齐 LinguaGacha，确定性启发式、无 LLM）

七码：`FOREIGN_CHAR_RESIDUE`（字素分割 + 书写系统分类，片段证据，拉丁短串豁免）、`SIMILARITY`（原始文本包含或字符集 Jaccard>0.8；**JA→ZH 需残留证据护栏**）、`LINE_COUNT_MISMATCH`、`GLOSSARY`（scanAcceptance 语义）、`TEXT_PRESERVE`（保留段两侧提取逐位比对）、`PUNCTUATION_MISMATCH`（标点组序列）、`RETRY_THRESHOLD`（章级重试 ≥2）。
运行：`check` 任务 / agent `run_check`·`quality_report`；结果 **全量替换落 `warnings` 表**（不受 `--codes` 过滤影响），消费面：`GET /warnings`、agent `list_warnings`、工作区 `warnings/entries.jsonl`、控制台项目详情；`--propose` 可转提案，`--tsv` 导表。规格见 `docs/cleanroom/spec-07` §6-7。

### 4.6 保护规则（内置预设库 + 用户规则）

- 库：`presets/text_preserve.json` 五层——`base`（恒用：`<br>` 等）＋ `kag`/`renpy`/`rpgmaker`/`wolf`（引擎控制码，规则页可切换；`none` 全关）；
- 合并：`preserve.mjs effectivePreserveRules` = 预设层 + 用户 `text_preserve` 规则，**按 pattern 去重、用户优先**；
- 两个消费面用不同裁剪：**预处理链（prep）** 剔除 checkOnly 项（空白符/URI 逐字符占位会污染提示词），**质检** 全量并过滤空白片段（LG 语义）；
- 预设条目内置只读、不落 rules 表。

### 4.7 Agent（本地助手）

- **循环**：系统提示（含【当前项目】与技能目录）→ 模型 → 顺序派发工具 → `role:'tool'` 回填 → 至无工具调用或 `maxSteps`；支持中止/失败续聊/摘要压缩（`summaryUpTo` 切点）。
- **工具分层**：只读（自动）/ 执行（队列）/ 写入（审批）/ **提案（本地）**。审批 = decision broker（预览即真实 diff；GUI 卡片/CLI y/N；`workspace_apply` 的批次预览与实际提交是同一份差异）。`propose_chapter_edits` 属「提案」层：只读站点取校验快照、只写本地 `chapter_edits`、不需审批、**不写站点**；`list_reviews` 是它的只读配套。**不提供 apply / write_chapter 工具**——站点译文的单行写入只发生在控制台审校页人工点「应用」之后（§4.12，架构红线）。
- **章节级只读**：`list_chapters`（目录：章数/`chapterId`/标题/卷归属/原文 `createAt`/书籍更新时间；web = 站点 `syncAt`，文库 = `latestPublishAt`，站点没给就是 `null`——**不用 daemon 本地进度时间冒充**）与 `read_chapter`（单章原文+译文按段对齐，缺译处空串、空段保留、段号不塌陷；`translationCurrent` 用站点同款判据 `oldGlossaryId === glossaryId`；原文为空返回 `sourceEmpty` + 提示调 `sync_source`）。两者只复用 `SiteClient.getChapterCatalog()` / `getChapterTask(..., {sync:false})`，**不抓整本正文、不写库、不写站点、不需审批**——CodeAct 沙箱里的 `ws.read({subkind:'chapter'})` 之外，普通工具循环也有章节粒度的入口。
- **源文同步（写）**：`sync_source({book, scope:'meta'|'chapter', chapterId?, force?})`（需审批）——官方爬虫抓源站写回站点，**只同步原文不翻译**。`meta` 走 `writeNovelMetadata`（仅追加语义）、`chapter` 走 `writeChapterSource`（`force=false` 已存在跳过 / `force=true` 覆盖）；守卫限 web 六源站，空章节（0 段）写前拒绝，写回失败**不回退站点服务端同步**。并发两层：同书**书锁**（`agent-sync` holder，与翻译运行器互斥）+ `CrawlerService.runExclusive()` **共享爬虫锁**（工作区钩子与 Agent 抓取全串行）。
- **项目绑定**：会话绑书（控制台新会话挂当前项目）；每轮注入【当前项目】，工具 book 参数缺省即此书。
- **会话操作**：重命名（写 title）、删除（连带 messages/decisions，内存事件桶 `agentEvents.forget`；跑轮次中 409）、重新生成与编辑重发——两者都按**截断点**重跑：重新生成保留该条用户消息、只删其后的助手/工具消息并以原文续跑（`runTurn({appendUserMessage:false})`），编辑重发删 `seq ≥ 目标` 后用新文本走正常轮次；摘要若跨过截断点则整段清掉（`resetSummaryIfBeyond`，摘要由模型生成无法重算）；`agent_decisions` 与消息无关联字段，不按消息清理。截断会让 seq 复用 → 控制台在这两类操作后整表重建消息节点。
- **技能**：`skills/` SKILL.md 包（含隐藏前置 writing-guide / agent-charter），`read_skill` + `@点名`。
- **工作区（CodeAct，LG 同款）**：`workspace_run {script}` 在 `--permission` 沙箱子进程执行模型脚本（fs 限工作区、禁子进程/worker，网络开放；120s 超时）；`ws` API = `contract`（数据集/变更契约）+ `doing`（进度）+ `read`（站点章节按需拉取）。数据集/变更清单是 JSONL 文件（`changes/**`），`workspace_apply {}` 解析→fp 漂移检测→审批→逐 op 提交→回执 `{status, applied, rejected, destroyed}`。变更域 v1 = rules / glossary / prompts；章节译文不走工作区。（规格 `docs/cleanroom/spec-12`）

### 4.8 LG 互通

- **术语表**：`glossary-io` 双向 JSON（导入含引擎审计与 regex→规则分流）。
- **译文**：`export-src`（GUI 同款）导出「一行一段」纯文本 + 对齐清单（每章 `start/count/jpSha1`）→ LinguaGacha 翻译（txt 天然保行号）→ `import-lg`/GUI「导入 LG 译文」按清单切片回章，**三层校验**（总行数 / 每章行数+空行模式 / 源 sha1）后按 §4.1-3 契约提交；GUI 里以 `lg-import` 队列任务跑，进度经队列 progress 通道实时回显。（规格 `docs/cleanroom/spec-13`）
- **也接受站点「下载原文」格式**：站点 `mode=jp` 整本导出（头部 → `############` → 简介，之后每章 `# 标题` + 空行 + 正文；上游 `11fbbb9f` 起标题前另有两个空行）经 LG 翻译后仍是同格式，会在「行数不符 + 文本像站点导出」时自动抓原文逐章 sha1 对齐（**块作用域前向扫描**定位原文块——标题前空行数 0/1/2 与卷/分组标题块都能吸收；逐段空/非空模式；任一章不过即拒绝），契约格式路径零额外请求；抓原文是 2MB 级请求，失败分轮重试并把原因带进错误。纯函数 `convertSiteFormat`/`fetchSiteExportLines`/`alignLgResult` 在 `lg-align.mjs`（四处调用点共用：`/lg/verify`、`lg-import` runner、CLI、Agent 工具）。**缺译标记章**（`GPT/百度/有道/Sakura翻译缺失。`、`该章节缺失。`、文库的 `// 该分段翻译缺失。`）按清单 `count` 展开空行、提交侧跳过（不污染已译章）。**文库不走这条路**：站点禁用 `mode=jp`、下载逐卷且无标题块结构 → 命中即报错提示改用契约格式 txt。
- **折叠空行版回落（`convertSiteFormatLoose`）**：有些来路的站点格式译文把连续空行折成单个空行（与站点原文不同构，绝对行号切片必然错位）。严格模式失败后自动回落「块序 + 非空行映射」：`splitBlocks` 按 `# 标题` 切块、块内锚定定位原文块（sha1 命中且块内剩余行全空）、译文块按块序号取、要求两侧非空行数一致，再把译文非空行按序铺回原文段落数组（空段落回填空串）；块数/逐章 sha1/非空行数/重建行数四项硬校验不打折，报告带 `convertMode: 'strict'|'loose'`。真数据实测：`web:syosetu/n5731ie`（449 章 / 462 块）折叠空行版译文经此路径重建，与站点实际内容逐章 **449/449 一致**。
- **EPUB 整本导入（`epub-import.mjs`，GUI「导入 LG 译文」直接收 `.epub`，无需清单）**：内存解 ZIP（只依赖内置 zlib，中央目录 + stored/deflate，条目/字节上限）→ spine/nav 解析 → `alignEpubChapters` 按**分组锚点**对齐章节（站点无 `chapterId` 的卷/分组项 ↔ EPUB 空正文项；卷首书名页与**目录/nav 页**（先摘可识别的目录页、再退回尾部 pop——否则最后一卷会被误当多余，后面所有段错开一位）、**尾段尾部多余条目（站点目录没收的后记/番外）**跳过上报；段结构不符**整本拒绝**——除非调用方给了站点段数/译文，此时走 `alignEpubChaptersByContent` 内容指纹兜底：单调 DP（段数相等 +0.60 / 译文 Dice +0.40×sim / 段长相关性 +0.50×corr / 配对罚分 -0.25 / 跳过 -0.10）+ 双锚点间等数区间按序补齐 + **窗口相关性救援配对**（逐空隙、`EPUB_ALIGN_WIN_FLOOR=0.80`），配对率 <80% 或段数相等 <50% 整本拒绝）→ `alignParagraphs` 段落对齐（精确锚点 LIS 保单调 + 锚点间带状 NW；Dice bigram + **长度先验**（段长比闸门 + 同长度加分，`EPUB_LEN_*`）+ **等段数强制 1:1**（有锚点时等长区间按序铺，整章无锚点不做）；短句归一化 <4 字只认完全相等；EPUB 铺位门槛 `EPUB_MATCH_FLOOR = 0.32` 是「相似度 + 长度加项」的**总分**，`alignParagraphs` 其它调用方仍按 0.35 且新信号默认关闭——算法、参数红线、定标证据见 **`docs/epub-alignment.md`**）→ `buildChapterParagraphs` 铺回站点槽位：**长度与空/非空模式与 `paragraphJp` 完全一致**（站点契约），EPUB 未覆盖槽位保留站点旧译（bridge），多出段并入前一个已匹配槽位；**站点未译章（bridge 全空）且 EPUB 非空段数与站点原文非空段数全等时走无桥接直铺**（按序 1:1 铺进非空槽位，hameln/n4022fq 全书未译场景），覆盖率 <50% 或数量对不上（真拆行异常）整章跳过；**段数不等时走槽位拟合**（`fitEpubToSlots`：站点非空段里解「连续窗口 + 1:k 合并（`EPUB_SLOT_GROUP_MAX=3`）」，每个额外合并槽位罚 `EPUB_SLOT_GROUP_PENALTY=0.05`，窗口外的前書き/後記留空并写入 manifest 的 `blankSlots` 白名单——`verifyImport` 只对声明过的行放行「站点有原文 + 译文为空」；任一侧 <6 非空段且段数不等直接拒绝）。`prepareEpubImport` 产出契约 txt + manifest（`source:'epub'`）落 `uploads/`（书 key + EPUB sha1 + **缓存版本 `EPUB_PREP_CACHE_VERSION`＝`v8`** 缓存；改对齐算法/参数/门槛要 bump，否则复用旧契约），之后**完全复用** `verifyImport` / `lg-import` 断点续跑链路——server/UI 不重复实现任何校验。`/lg/upload` 加 `.epub` 二进制分支（base64，解码后限 20MB）。回读用 `buildEpubReadbackManifest` 生成**全书清单**（契约清单只含可提交章，`lg-readback` 按块数硬核对；跳过章用准备期抓的站点旧译 `bridgeLines` 补齐、缺译章补缺失标记，幂等落 `*.readback.txt(.manifest.json)`，UI 回读入口优先用它）。真机闭环三本：`web:hameln/312927`（105/105 上传、回读 105/105）、`web:syosetu/n4022fq`（142 自动 + ch143「站点原文 = EPUB 完。+ 后记合并」人工确认后单章补传、回读 143/143）、`web:syosetu/n2952hf`（控制台经 CDP 全程 UI：175 章对齐 → 171 章校验全过 → 171/171 上传 0 失败；随后加长度先验 + 等段数强制，本书语料 3 章 257 槽位 99 → 113、ch92 41.5% → 50.9%，**同一 UI 链路复跑（v3 缓存重算）确认可提交 171 → 172 章、172/172 校验通过**，跳过 3 章 = ch42 25/62、ch139 34/89、ch157「EPUB 非空 232 / 站点原文非空 241」；站点已有另一版译文时逐槽覆盖、未覆盖槽位保留旧译）。
- **LinguaGacha 工程 `.lg` 直接导入（`lg-project.mjs`，GUI 两个面板都收 `.lg`，无需清单/无需先导出 txt）**：`.lg` 是 LG 的 SQLite 工程库，只读打开上传副本——`items(id,data)` 按 `data.row` 还原行序、`meta.remote_source` 核对来源（`web:<provider>/<novel>` / `wenku:<id>`，不一致 `lg_book_mismatch`；**同书多站点**显式 `allowBookMismatch` 放行 → 警告 + `remoteMismatch`，缓存键带 `-allow`）。译文取值照抄 LG 导出语义：`PROCESSED`→`dst`（空串保留）、`DUPLICATED`→同组首个 `PROCESSED` 的 `dst`、其余状态**回退 `src`**（LG 写出时就是空译文回退原文，逐段空/非空模式才对得上）。工程 `src` 是站点 `mode=jp` 整本镜像 → 优先当对齐基准（零请求），失效再抓站点当前导出；严格 sha1 → 折叠空行块序两级（跨项目不走块序：按 `alignLgByContent` 整章内容配对，忽略空白 + Dice ≥0.90 兜底、非空行数必须一致，对不上跳过）。**整章逐行仍是 `src` 的章清空并跳过**（否则日文原文会覆盖站点中文）；**回读清单重建**：有译文用本地行、没译文但有站点旧译用站点旧译、两边都没有补单行 `GPT翻译缺失。`（`count=1`）——否则「本地空 vs 站点标记」会把跳过章误报成不一致；站点导出标记是 `Gpt翻译缺失。`，标记识别与回读比较都按大小写归一。准备结果落 `uploads/.lg-prep-<book>-<sha>.v1.*`（`LG_PREP_CACHE_VERSION`），之后复用 `verifyImport`/`lg-import` 链路。上传走 `POST /lg/upload?raw=1` 流式直传（512MB）。真机 `web:novelup/708130486`：11637 条 / 已译 7545 / 138 章对齐 / 136 章校验通过（2 章缺译跳过）。细节见 `docs/cleanroom/spec-13` §2.2。
- **提交后回读校验（`verifySubmitted` + `lg-readback` 队列任务）**：抓站点 `mode=zh&translations=gpt` 整本译文（`getBookZhText`，一次 11MB 级请求）与本地 txt 逐章比对非空行——本地侧支持契约格式（按清单切片）与站点导出格式（块序），站点侧「有正文的块」按序对应章节（缺清单抓 TOC），两侧章节数不符即拒绝；输出 N/M 章一致 + 不一致章首差行 + 站点侧假名残留行数，落 `runs(job='lg-readback')`，GUI 项目卡「回读校验」按钮/导入面板入口，`GET /lg/import-state` 回显断点（已提交 N 章）。
- **断点续跑与 401 收口**：逐章提交成功后把「章 id + 译文内容 sha」写 `chunks`（`lg-import-state`），重跑跳过内容一致的已完成章（内容变则 sha 变 → 自动重传）；`verifyImport`/`applyImportReport` 对 401 先退避重试 2 次，仍失败即中止本批并返回 `needAuth`/`stopped:'need-auth'`（不再逐章吞成「章节获取失败」），runner 置 `book.state='need-auth'`、自动置 `authRequest`（触发油猴重推凭据）、进度打 `phase:'need-auth'`，GUI 出「继续提交」入口。
- **连接失败 vs 内容不符（2026-10-29）**：`verifyImport` 未过章分三态 `status:'ok'|'mismatch'|'fetch'`，`isRetryableFetchError` 判定「还值不值得再兜」（`HTTP 5xx|429` 与传输层耗尽类可重试；凭据/权限/4xx 与内容不符不重试），校验阶段只重拉失败章 2 轮、提交阶段只重传失败章 1 轮（PUT 幂等），仍失败进 `fetchFailed`/`stats.mismatch` 并让 run 记 `failed`（提示「重跑即续传（已上传章不重复）」）。`prepareEpubImport` 同样「抓取阶段（含重试轮）+ 铺位阶段」，诊断带 `fetchFailed`/`fetchRounds`。

### 4.9 控制台（`/ui`，Windows 经典灰 + 扁平直角）

「项目」为一级容器：侧栏「当前项目」切换器全站跟随（通用 = 全局视角）；项目页卡片（进度/最近 run/队列/提案 + 导出/导入 LG 按钮）；任务/规则/提示词/助手/状态默认作用于当前项目；规则页另含「内置保护预设」选择器。提示词与技能是**全局资源**（LG 式）。设置页八个区块（连接 / **端点池（唯一的端点管理入口：编辑、启停、测试、统计、角色徽标）** / 翻译设置（端点 + 调度限流）/ Agent 设置（端点 + 调度限流）/ 助手参数 / 站点与凭据——**账号自动续期（用户名/密码/刷新，该分组的第一个子块，带状态徽标）**、origin、从站点同步、token、站点请求重试 0–8、浏览器爬虫（模块路径/传输/重载）/ 网络代理）。工作区页只保留**端点选择**与「端点池（设置）→」跳转，不再渲染只读端点卡。

页头显示 daemon 版本，`/ui` 响应带 `Cache-Control: no-store`——重启后不会看到旧页面。

外观：**Windows 经典（PB/VB 年代）** —— **灰打底**（工作区/侧栏/分组框/表格皆 `#c0c0c0`，字段白底，对话区是白底"文档窗口"浮在灰工作区上）、1px `#808080` 描边、**零圆角**；**经典蓝只做点缀**（窗口标题栏与侧栏页眉 VB6/Office97 蓝渐变 `#0a246a → #a6caf0`、悬停/选中藏青 `#000080` 白字、表格行浅蓝 `#d6e2f5`、主按钮与焦点）、经典提示条配色（`#ffffe1`）、16px 方块滚动条（窄屏 10px）；图标用系统自带 **Segoe MDL2 Assets** 单色字形（JS `String.fromCodePoint(0xE8BD)` 生成，不写 `\u`/CSS `content` 转义）。经典体系只有浅色，**无深色主题**。滚动条两侧对称预留（`scrollbar-gutter: stable both-edges`）——聊天区与各页内容列因此与滚动条无关，不会出现"右侧多半个滚动条宽"的错位。

会话界面是纯前端渲染：单文件内嵌 CSS/JS + 模块作用域的极简 markdown 渲染器（`renderMarkdown` 经 `${MD_SOURCE}` toString 内联进页面——既避开模板字面量的转义陷阱，又能在 Node 侧单测），消息按 `seq` 增量 diff 更新（保住滚动位置与 `<details>` 展开态）；**没有逐字流式**（助手文本整段到达，只以闪烁光标 + 步数指示表意）；消息悬停提供 复制/编辑（内联重发）/重新生成，顶栏与侧栏提供 会话重命名/删除（见 §4.7 会话操作语义）。

### 4.10 连接与凭据

- `GET /ping`（免凭据，带版本）供探测；`POST /auth` 收 `{token, workers, origin, auto}`，只回元数据不回 token；
- **自动同步**：油猴侧 5s glance tick 顺带做「指纹（token+origin）变化才推」，页面加载即推、token 刷新 ≤5s 自愈，无变化零请求；**自动推送只带 token，不带翻译器清单**——站点侧 workers 只在手动「Daemon 连接」/控制台端点池「从站点导入翻译器」时上行，避免覆盖 daemon 设置页里改过的端点池；`lastSync.mode = auto|manual` 可观测（`workersCount=null` 表示仅凭据）；
- **控制台请求同步**：设置页「从站点同步」只刷 token → `POST /auth/request {withWorkers:false}` 置位（5 分钟过期）→ 油猴从 `/ping.pendingAuth` 看到标志后绕过指纹去重强推一次 → `/auth` 满足后清位；端点池「从站点导入翻译器」传 `withWorkers:true`，`/ping.pendingAuthWorkers` 告知油猴这次要带清单。请求标志的唯一实现在 `daemon/auth-request.mjs`：窗口内 `withWorkers` 取或（401 自愈不能把「导入翻译器」降级），且带清单的请求只有真的收到 `workers` 数组才算满足（只带 token 的自动同步不会吞掉它，控制台也按这个判成功）。401 自愈（LG 导入/回读、审校、`need-auth` 项目卡）全部走仅凭据路径，不会顺带覆盖端点池（token 只存在站点页面 localStorage，daemon 无法自取）；
- **账号自动续期**：设置页填用户名/密码 → daemon 调 `auth.novelia.cc` 登录，AES-256-GCM（密钥 `daemon/.auth-key`，已 gitignore）保存密码与 HttpOnly refresh-token；access 剩余 <20 分钟或站点 401 时单飞刷新，refresh 失效回退密码重登；`/auth/status` 只回脱敏摘要（spec-18）；
- **抓取桥**：页面开着且装了 addon 时，油猴长轮询 `/browser/next` 执行源站请求并回传；`/ping.browserBridgeActive` 只表示 90 秒内有心跳（spec-16）；
- CORS：内置 `n.novelia.cc` + localhost（不可移除）+ `config.serve.origins` 附加条目；仅监听 127.0.0.1；LNA/PNA 头已应答（真实用户首次需浏览器授权一次；headless 车道需禁用 LocalNetworkAccessChecks）。（规格 `docs/cleanroom/spec-11`）
- **出网代理**：`config.proxy = { enabled, url, noProxy, curlFallback }`；站点 API 与两个调度器的 LLM 调用统一经 `daemon/proxy.mjs` 注入的 fetch（http 目标走代理绝对形式，https 目标走 CONNECT 隧道，支持 `user:pass@` 凭据）；**每次请求现读配置 → 控制台保存即生效**；直连列表默认 `127.0.0.1,localhost,::1`（mock/测试零影响），代理关闭时全部直连（与旧版一致）；不支持 SOCKS5；`POST /proxy/test` 对同一目标做「直连 vs 代理」双探测并报告 `curlFallback`/`curlAvailable`。工作区沙箱在 fork 时注入 `HTTP_PROXY/HTTPS_PROXY/NO_PROXY/NODE_USE_ENV_PROXY`，脚本出网与 daemon 同路。
- **curl 传输兜底**：个别站点对 Node/undici 指纹稳定 `ECONNRESET`（实测 `n.novelia.cc` 经 Clash 6789：undici 8/8 失败、同代理 curl ~85% 成功）。`daemon/curl-fetch.mjs` 用**异步 spawn**（同步 spawn 会阻塞事件循环）把同一请求交给 curl（`-L`/`--retry`/`--max-time`/同代理判定/signal kill），`isTransportError` 只对传输层失败触发（HTTP 状态错误与调用方 abort 不触发），默认开、可关，回落时打日志。

### 4.11 托盘

`daemon.cmd` / `tray.cmd` → `launch.ps1` / `tray.ps1`（PowerShell NotifyIcon，零依赖）：一键启动/重启（按端口定位进程）/停止/状态；托盘隐藏拉起 daemon（端口自读 `config.serve.port`/`.serve-port`），菜单 = 控制台/状态/日志/重启/退出，意外退出气泡提醒；日志按端口分文件（`.tray-<端口>.log`）。

### 4.12 审校队列（Agent 提案 → 人审 → 应用）

LG 的 Agent 能直接改 `items`；本项目**不允许 Agent 直写站点译文**，改为三段式（2026-11 决策）：

```
Agent propose_chapter_edits ──(只读站点取旧译快照 + 写本地 chapter_edits)──▶ 审校队列
                                                                              │
控制台「审校」页（/ui#review）：核对上下文 / 改新译 / 驳回 / 恢复              │
                                                                              ▼
                                        人工点「应用」─▶ POST /reviews/apply ──▶ 站点 uploadChapter
```

- **四层**：`store.mjs`（`chapter_edits`，只存行级 diff：不驻留整章正文）→ `review-service.mjs`（server / Agent 工具 / 测试共用唯一实现）→ `server.mjs` 的 5 条 `/reviews*` 路由 → `ui.mjs` 的审校 tab。
- **校验**：提案快照 `oldText`（旧译）与 `sourceHash`（`paragraphJp` 的 sha1）；应用时逐行复核，原文或旧译变了就标 `stale` 不上传。按 `(bookKey, chapterId, translator, volumeId)` 分组，每组 `acquireBookLock(review-apply)` + 一次 `uploadChapter`（构造**完整长度**数组，未选中行保持站点旧译）+ 非致命回读。单次上限 20 章 / 500 行。
- **状态机**：`pending → applied | rejected | stale | failed | superseded`；`reopen` 只接 rejected/failed（stale 旧译已过期不可恢复）；`setChapterEditState` 带 `from` 守卫防并发/双击把已 applied 改回 stale。
- **术语表标记门槛**：整章有旧译但 `oldGlossaryId !== glossaryId` 时，上传会把整章旧译标成当前术语表产出，需 UI 二次确认带 `force` 重发。
- **不写进度**：应用不碰 `progress/ledger/segcache`——补一行 ≠ 整章完成，否则翻译管线（`translate-pipeline.mjs` 的 `state==='done'` 判据）会永久跳过该章。
- **边界**：`/lg/apply`、LG 导入 runner、工作区翻译、`run_translate` 仍是用户显式发起的整批直写，不经审校页；排队的同书翻译任务若之后运行仍会覆盖已应用编辑，确认面板会警告。

## 5. 控制面 API 速查

| 方法/路径 | 用途 |
|---|---|
| `GET /ping` `/status` `/settings` `/rules` `/prompts` `/books` `/progress` `/runs` `/proposals` `/snapshots` `/warnings` `/agent/*` | 只读面（探测/状态/配置回读/列表） |
| `POST /auth` | 凭据 + 端点推送（油猴自动/手动共用，带 auto 标记；端点/model/key/接口格式以站点为准，停用状态按 id 保留）；按「请求是否满足」清「同步请求」标志（仅凭据推送不清带清单的请求），并重算三处端点选择；token 只在更晚过期时接受（spec-18） |
| `POST /auth/request` | 控制台请求站点页面立刻推一次凭据（油猴经 `/ping.pendingAuth` 响应）；`{withWorkers}` 决定是否连带翻译器清单，唯一实现 `auth-request.mjs`（不降级、满足才清位） |
| `GET /auth/status`、`POST /auth/login\|refresh\|clear\|config` | 账号自动续期：脱敏状态、登录（保存加密凭据）、立即刷新、清除凭据、**只切换自动续期开关**（勾选即存，不必重登）（spec-18） |
| `GET /crawler/status`、`POST /crawler/config\|reload` | 浏览器爬虫：加载状态/六源站/有效传输/Addon 连接；保存路径与传输并热重载（spec-16） |
| `POST /browser/hello\|result`、`GET /browser/next` | 页面 Addon 抓取桥：心跳、长轮询取请求（204 空闲）、回填响应（spec-16） |
| `GET /workspace`、`POST /workspace/snapshot\|request\|config\|control\|test-worker` | GPT 工作区：状态/`lanes[]`（含 `waitingLock`）/`locks[]`/队列（含 `origin`、只读 `pool`、`selection`、`auth`、`llm.maxInFlight`）、站点快照（jobs + records，自动入队）、请求油猴强推（`/ping.pendingWorkspace`）、分段配置 + 两个端点选择、start/pause(lane 0/1)/retry/retry-all(top)/↑↓/reorder/delete/clear-done/clear-queue/clear-records/**add**（原生任务）/**clear-lock**/**clear-dead-locks** 等、单端点测试（停用的也能测） |
| `POST /workspace/ops/claim\|ack\|retry` | 工作区下行操作：领取（60s 租约）、回报应用结果、失败重试（spec-17） |
| `POST /run` | 派发 `translate / glossary / check / lg-import / lg-readback`（单队列，lg-import/lg-readback 路径白名单） |
| `POST /settings` | llm / agent（含 llm 子对象）/ **workerOff** / origin / serve（port、origins）/ textPreserve.preset / proxy（enabled、url、noProxy）；workers 整池保存，`llm.workerId` 与 `agent.llm.workerId` 一并写入，末尾统一校正失效选择（`workerRoles` 已忽略） |
| `POST /proxy/test` | 出网代理探测：同一目标「直连 / 代理」各一次，返回状态与耗时（判断是否被墙）+ `curlFallback`/`curlAvailable` |
| `POST /books` `/rules` `/prompts` `/snapshots/restore` `/proposals/close|apply` `/lg/export|upload|verify` | 各域写操作 |
| `GET /reviews` `/reviews/context`、`POST /reviews/edit` `/decide` `/apply` | 审校队列：列表/筛选/摘要、行上下文、行内编辑、驳回/恢复、**人工应用**（唯一站点写入口，§4.12） |
| `POST /agent/session/rename` `/agent/session/delete` | 会话重命名 / 删除（删除连带消息与决定；跑轮次中 409） |
| `POST /agent/message/regenerate` `/agent/message/edit` | 重新生成该轮回答 / 编辑用户消息后重发（均按截断点重跑，见 §4.7） |

写请求的 Origin 必须在白名单内；`/lg/verify` 与 `lg-import` 的文件路径必须在 `exports/` 或 `uploads/` 下（防任意文件读）。

## 6. 设计决策记录（为什么）

| 决策 | 理由 |
|---|---|
| daemon 零 npm 依赖（node:sqlite / Intl.Segmenter / 内置 fetch） | 个人工具可移植性优先；Node ≥ 24 内置能力足够 |
| 单队列 FIFO + 两条端点 lane（同书排除）+ 书锁 | 站点多写者会互相覆盖 glossaryUuid/章节；单 job 内必须串行。工作区允许两个 job 同时跑以吃满两个端点，但领取阶段排除同一 `bookKey` 并跳过外部书锁，实际翻译仍由书锁互斥。锁 holder 每次运行唯一（`daemon:<pid>:<role>:<uuid>`），15 分钟 TTL + 60 秒心跳 + 死 PID 立即接管，避免旧版共用 holder 互删锁与 6 小时僵死 |
| daemon 原生任务与站点快照完全隔离 | 用户需要从浏览器/控制台直接补任务，但站点 `workspace-gpt` 只服务于站点 worker。用 `origin='daemon'` 在快照/墓碑/排序/写回四条路径全部隔离，避免「加进去被下一次快照标 ignored」或「完成状态写回站点」；需要站点可见时显式切回队列目标=站点 |
| 单池 + 三处端点选择（而非翻译池/助手池两套） | 站点 GPT-pipeline 就是「一个池、每 worker 带协议/思考参数」；两套池会让「同一端点只想给 Agent 用」变成复制粘贴。单池 + `llm.workerId` / `agent.llm.workerId` / `workspace.workerId` 表达力等价，且 `/auth` 全量覆盖不会打乱选择（按 id 独立存储）。「必须选一个」让成本与行为可预测；停用与选择失效统一回落到第一个启用端点。逆向 Gemini 单线程的约束由调度器的全局并发门承担，与池的划分无关 |
| 三协议只在 daemon 实现（`llm-protocol.mjs`），引擎只服务浏览器 | 浏览器直连 Anthropic 类端点会被 CORS 拦，而 daemon 所有出网都经 `proxy.mjs` 收口；把协议放在边界层后，内部消息保持 OpenAI 中立形状，`agent-tools/session/loop` 与 `estimateTokens` 零改动，油猴侧（只发 completions）与 `engine-test` 也不受影响 |
| 项目 = 书，不建新实体 | 数据层天然按 bookKey 分账；「项目化」是组织层，不动 schema |
| 质检 = 确定性启发式 + 落库，无 LLM | 与 LG 对齐且可重复；证据（片段/行号）直接可定位 |
| warnings 全量替换而非增量 | 源译文随时变，增量难保一致；全量 + 事务简单可靠 |
| 工作区 CodeAct 用文件（JSONL）跨调用 | 与 LG 契约一致；脚本无状态、可审计（changes 文件即提交意图） |
| 爬虫解析器动态加载外部 GPL 包，不复制源码 | auto-novel 的 crawler 是现成、持续维护的六源站解析器；复制进 MIT 仓库既有许可污染又失去上游修复。运行时按用户路径加载、`ky` 从该包解析，加载不到就回退站点服务端同步，daemon 保持零依赖 |
| 工作区操作走 DB 队列 + 页面幂等应用 | daemon 不能直接写浏览器 localStorage；`workspace_ops` 提供持久、可审计、可重试的下行通道，claim/60s 租约解决多标签页并发，幂等让 ack 丢失可安全重放（spec-17） |
| 账号密码换 refresh-token，而不是伪造长寿命 access | 站点 access 只有 2 小时；refresh 是 auth 服务的 HttpOnly cookie（100 天），页面 JS 拿不到。daemon 自己登录并加密保存，属于正常续期路径，不采用 legado 的 100 天长 token 绕过 |
| 端点管理只有设置页一个入口 | 同一件事（端点）两套 UI 会让用户不知道该在哪改：工作区页原本的只读折叠卡与设置页端点池重复。合并后端点的编辑/启停/测试/统计都在设置页，工作区页只做「选择」 |
| 队列全量渲染 + 签名跳过，而不是分页/加大轮询间隔 | 用户明确要求一眼看全队列，所以不做分页；但 live 队列近 500 行时无签名整表重建会吞掉点击（用户反馈「上下移动没做」的真正原因）。签名跳过让没变化的轮询零重建，只有筛选/数据变化才整表渲染；拖拽提交完整顺序，排序语义不受筛选影响。若将来上万行再考虑虚拟滚动 |
| 链接 origin 先取 `config.origin` 且拒绝私网主机 | 快照 origin 可能残留 mock 站（`127.0.0.1:8790`），直接用会把用户点进本地假站；私网/回环一律拒绝并回退真实站点 |
| 沙箱网络开放 | 与 LG 一致；fs 由 `--permission` 收紧，子进程/worker 被默认拒绝 |
| 自动同步挂 5s glance tick | 零新增定时器；指纹短路保证无变化零请求；5s 才能让控制台「从站点同步」按钮几秒内生效（探测是免凭据的本机回环请求，代价可忽略） |
| 出网代理自研转发（而非 Node `NODE_USE_ENV_PROXY`） | 内置开关只在进程启动前解析代理环境变量、首值终身缓存，做不到「保存即生效」；自研转发挂在既有 fetchImpl 收口（site-client + scheduler 两条请求路径），配置每请求现读，且无 Node 版本门槛 |
| 站点请求带传输层重试（默认 3 次退避） | 站点只经代理可达、链路抖动频繁（整本导入实测约 1/3 请求首发出错）；只重试网络层失败、HTTP 状态错误照旧直抛，且章/术语表写都是内容幂等的，重试不改语义。次数在控制台「站点与凭据」可调 0–8（默认 3：整本 167 章逐章抓取每轮约 2 章失败，8 次基本清零） |
| cookie 通道不做（浏览器推送） | 站点 API 只认 Bearer；refresh cookie 是 HttpOnly，页面读不到。续期由 daemon 用账号自行登录取得 refresh cookie（spec-18），不经浏览器转发 |
| 滚动条两侧对称预留（`scrollbar-gutter: stable both-edges`） | 聊天区滚动条占在窗口内部，会把居中的 928px 消息列挤偏半个滚动条宽（8px），而输入框/审批面板在窗口外不跟着动 → 一长对话就错位；两侧预留后内容盒宽度恒定，布局与滚动条有无无关（各页内容列同理保持居中） |
| UI_HTML 内嵌脚本禁反斜杠转义 | 模板字面量会吃掉 `\n` → 整页静默失效；连正则里的 `\/` 也会被吃掉（`/^https?:\/\//i` 变成除号链），所以内嵌脚本里别写正则字面量转义——用 `startsWith` 判断，或把带转义的代码放模块作用域再 `${…}` 内联。守卫测试在 daemon-test |

## 7. 测试矩阵

| 层 | 套件 | 依赖 |
|---|---|---|
| 用户脚本引擎 | `tools/engine-test.mjs` | mock 8788 |
| 油猴页面流 | `tools/.e2e-*.js`（inject）+ `tools/.run-suite.mjs` | mock 8788/8790 + CDP 车道 |
| daemon 纯函数 | quality / translate / **protocol** / **pool** / workspace / **locks** / **crawler** / **auth** / processors / prompt / glossary-io / lg-align / **epub-import** / agent / agent-skills `-test.mjs` | 无 |
| daemon 代理 | `daemon/proxy-test.mjs`（本地回环测试代理 + 自签证书 fixture；含 curl 兜底：回落成功 / 开关关闭 / noRetry 不触发 / curl 走代理） | 无 |
| daemon 冒烟 | `daemon/daemon-test.mjs`（**200 例**（2 例基线既有失败：`/proxy/test` 死代理对比的环境敏感例、`serve` 端口持久化子进程例）：管线/调度/三协议/端点选择与停用/质检/Agent/**会话操作/章节级只读工具（list_chapters·read_chapter）**/工作区（双 lane/records/ops/↑↓/reorder/clear-queue/clear-records/retry-all top/**原生 add/top 顺序/隔离/locks 填充态/单实例锁/墓碑 origin 守卫/tombstones 计数/revive API 幂等/模式化导入 mode：补抓·完成同步置位消费/400**）/浏览器爬虫/auth 续期（含 401 刷新重发与 `/auth/config`）/Addon 桥空响应/LG 导入（含站点 mode=jp 自动对齐）/站点请求重试/连接/术语表 400 幂等/401 分类/托盘端口；1 例环境敏感的 `/proxy/test` 死代理对比基线即失败） | mock 8790 |
| 浏览器 e2e | `.e2e-agent-ui.js`（助手页）、`.e2e-agent-session-ops.js`（会话操作）、`.e2e-lg-gui.js`（导入 GUI：mock 车道一把 51 项；真机分阶段 `__LG_GUI_TEST` + `cdp setfiles` 真实文件）、`.e2e-daemon-sync.js`（连接/自动同步、工作区 records/ops/reorder/clear/Addon 桥，52 项）、`.e2e-daemon-queue-add.js`（新模块/队列目标 Daemon/解析边界/错误协议/501 分批与 top/当前页与文库/离线，45 项）、`.e2e-daemon-queue-live.js`（真 daemon 7372 + userjs 直投，12 项）、`.e2e-workspace-gui.js`（GPT 工作区控制台烟测：两张端点卡/各自启停/快照折叠/120 行全量渲染/无分页/签名跳过/链接/↑↓/拖拽/失败·完成·忽略筛选/清空/日志/写回计数/设置页端点统计与测试/账号块/**原生表单边界/锁面板填充态与强制清理/模式化导入按钮置位与消费**，92 项）、`.e2e-pool-gui.js`（设置页端点池：批量添加/profile 联动/默认端点/翻译与 Agent 下拉/保存/掩码）、`.e2e-workspace-backup.js`（工作区备份 + pipeline 双仓/jobOnly）、`.e2e-workspace-migrate.js`（旧仓翻译器迁移） | mock 8790 + stub 7343 + CDP 车道 |
| 真机 | TM 重装（sha256 整文件比对）→ 实站全流程 | 测试 profile + LNA 旗标 |

## 8. 版本与发布

`@version`（userscript）与 `daemon/version.mjs` 同步；发布 = CHANGELOG 未发布段转正 + 打 tag `v*` + GitHub Release（附 userscript 资产）。dev 构建 `@version` 带 `-dev`、无更新 URL。
