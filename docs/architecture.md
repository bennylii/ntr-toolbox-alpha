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
│   │    ├─ Daemon 连接模块 ──── 自动刷新凭据（/ping 探测 + /auth，指纹去重；只推 token）│
│   │    ├─ 加入 Daemon 队列 ─── 任务直投 /workspace/control（快照/ops 同步已停用）  │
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
                                                           │  ├─ SQLite + 日志文件            │
                                                           │  └─ Windows 托盘（tray.ps1）      │
                                                           └──────────────┬───────────────────┘
                                                                          ▼
                                                  LLM 端点（OpenAI / Anthropic / Google）与本机 ACP
```

分工：**浏览器端**负责「拿站点数据 + 写站点术语表 + 把凭据喂给 daemon + 执行页面侧抓取」；**daemon** 负责「调 LLM 干活 + 按站点契约回写 + 提供控制台/Agent」。书锁只覆盖 daemon 侧的执行器，同书的站点 worker 与 daemon 需要错开运行。daemon 的出网（站点 API 与 LLM 端点）可经「网络代理」走本机代理——默认关闭、控制台保存即生效（§4.10）。站点工作区的**翻译器与任务队列**都只存在浏览器 localStorage（GPT 翻译器在 `workspace-gpt-pipeline`、共享任务队列在 `workspace-gpt`，Sakura 在 `workspace-sakura`；站点自身没有任何导出/备份功能），脚本的「工作区备份」模块负责它们的导出/导入（契约见 `cleanroom/spec-02-helper-layer.md` §5.1/§5.2；旧 GPT 仓只备份队列，遗留翻译器用「合并旧工作区翻译器」迁移）；daemon 侧的端点池**只在控制台设置页维护**（`/auth` 永久忽略页面推送的 `workers`），**停用 + 翻译/Agent 各选一个端点 + 工作区覆盖**是 daemon 独有维度（§4.2）。站点 ↔ daemon 的任务队列同步已停用：油猴不再上行 `workspace-gpt` 快照、daemon 也不再下发 `workspace_ops`；任务只走「加入 Daemon 队列」直投与控制台原生表单（§4.3.1、spec-17 顶部停用说明）。

## 2. 进程与目录

- **油猴**：`ntr-toolbox-alpha.user.js` 单文件；dev 构建由 `tools/.gen-dev.mjs` 生成。
- **daemon**：`daemon/index.mjs` 入口（CLI 子命令 + `serve` 常驻）；`serve` 托管控制面 HTTP、管线、Agent；启动入口 = 仓库根 `daemon.cmd`（一键：start/restart/stop/status）或 `daemon/tray.cmd`，实现全在 PowerShell（`launch.ps1` / `tray.ps1`），可选拉起隐藏进程。
- **存储**使用 SQLite（默认 `daemon/daemon.db`，可用 `--db` 切换）。`logs/` 保存任务与控制台诊断日志，`exports/`、`uploads/` 保存导入导出文件，`work/<sessionId>/` 是 Agent 工作区。
- **mock**：`mock-llm/server.mjs` 一个进程同时模拟 LLM 上游与站点 API（8788 主车道 / 8790 daemon 车道）。
- **KeywordGacha 原项目**：`keywordgacha/`（junction → `C:\cache\keywordgacha`，用户 fork 独立 git 仓库，已 gitignore 不入库）——术语管线提示词与轮次收敛的出处，含「分析结果 → auto-novel 术语表」导出。

## 3. 数据模型（SQLite）

| 归属 | 表 | 说明 |
|---|---|---|
| 项目 | `books` | 项目 = 登记的书（key/kind/origin/title/state） |
| 翻译 | `progress` `segcache` `chaptermeta` `chapter_preview` | 章级进度和重试、`v2:` 段缓存、预览草稿 |
| GPT 工作区 | `workspace_jobs` `workspace_ops` | 本机持久队列、来源与日志总数。旧写回操作以 `retired` 和 `previousState` 保留历史证据 |
| 术语 | `ledger` `chunks` `snapshots` `proposals` | 种子账本、块缓存、写入前快照和提案 |
| 规则/提示词 | `rules` `prompts` | 文本处理链规则、提示词四槽（bookKey='' 为全局） |
| 质检 | `warnings` | 七码警告逐条落库（check 任务全量替换该书） |
| 审校 | `chapter_edits` | 逐行修订提案，含 `oldText/newText/lineNo` 和原文 `sourceHash`。人工应用和授权批次共用 `pending→applied/rejected/stale/failed/superseded` 状态机 |
| Agent | `agent_sessions` `agent_messages` `agent_outbox` `agent_decisions` `memories` | 会话、时间线、待发送队列、审批与追问、全局与单书记忆。可空 `replayJson` 仅供内部协议回放 |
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

### 4.2 LlmScheduler 与端点池

控制台维护 `config.workers` 与停用表 `workerOff`，`/auth` 只同步站点凭据。翻译和 Agent 各选一个端点，配置失效时回落到首个启用端点。术语跟随 Agent。工作区按通道选固定端点，或显式选择 `__pool__` 并用 `workerIds` 限定轮转范围。见 [spec-15](cleanroom/spec-15-worker-pool-roles.md)。

- **调度范围**。翻译与 Agent 各有一个 `LlmScheduler`，共享启用清单，各自计算并发、冷却和 RPM。同一端点在两个实例中的实际峰值可以相加。`maxInFlight` 默认 1，0 表示自动档。端点限制取 `threshold.concurrencyLimit` 和 `rpmLimit`，旧 `concurrency` 仅保留配置。
- **派发顺序**。每个实例按入队顺序寻找可发请求，阻塞的端点不占用名额。OAuth 准备完成后重检，发送前同步占用全局和端点名额，按实际发送时间计算 RPM。401 重发、探测和传输重试也重新排队。在途取消等传输结束再释放，降限后不会超额补发。详见 [spec-06](cleanroom/spec-06-llm-scheduler.md)。
- **预算和用量**。`purpose` 为主对话、摘要或标题时优先用 `agent.maxOutputTokens`，其它调用从 `threshold.outputTokenLimit` 开始。0 逐级回落到调度器或协议默认值。翻译与术语按运行、试译按操作、Agent 按调用分别取回 `usageKey` 对应的用量。
- **协议边界**。`llm-protocol.mjs` 负责 Completions、Responses、Anthropic Messages、Google 原生和 ACP 请求转换，`MODEL_RULES` 同时提供控制台选项及最终请求校验。仅 Responses 支持 HTTP SSE，OAuth 强制开流。其它协议强开流在派发前拒绝，意外 SSE 报 `protocol_mismatch`。
- **完成条件**。流式输出须有一致的 `response.completed`。优先取最终快照，空快照只接受逐项完整结束的数据。工具名、唯一 ID 和对象参数整批校验。损坏或缺终态按 `stream_incomplete` 使用传输预算，耗尽后直接结束该段。拒译优先于长度判定，截断、失败和取消不向调用方交付部分正文或工具。非流式 Responses 也检查明确的失败与未完成状态。

### 4.3 翻译管线

`runBook` 生命周期：取 toc（按 glossaryUuid 判 expire/normal/all）→ 逐章 chapter-task → 行分段（普通翻译 1500 字/30 行；`segmentMode:'sakura'` 时工作区默认 1500 字/20 行、最后一段截断，见 §4.3.1）→ 段缓存命中检查 → LLM（`#编号` 协议 + 行数校验重试）→ 合并 → 处理链（资源投影/保留段/替换表/标点）→ 上传（§4.1-3 契约）→ 进度落库 → **丢弃本章文本**（内存纪律：浏览器工作区的泄漏修复）。断点续跑靠 progress + segcache。每次运行开始时确定固定端点或轮转范围。

普通翻译和工作区统一使用 `v2:` 前缀。段键包含原文、处理器版本、非空上下文和本段激活的术语。旧记录缺少响应终态证据，保留但不回读。独立的章级跳过规则仍然生效。历史完成章可按时间列出候选，指定段试译核对后由人工审校，见 [升级与历史译文复核](../daemon/README.md#升级与历史译文复核)。

整段、补发和二分统一按原译行校验。仅整行一致的单个拉丁字素或 2–4 位大写缩写可豁免中文检测。

段内优先按编号补缺。明确截断或拒译且还有至少两行待译时，立即串行二分；只有部分缺行时，先用完三次尝试再拆。每段最多 8 次额外子段调用。单行拒译报错，网络错误不触发二分；HTTP 400 明确拒译（`content_policy_refusal`）按拒译立即拆分，403 `soft_refusal` 仍按普通错误重试；整段完整后才写入缓存。见 [spec-14 §3.6](cleanroom/spec-14-serial-workspace.md#36-段内缺行补发与二分兜底)。

#### 4.3.1 GPT 工作区（共享 FIFO 和多通道）

`workspace-task.mjs` 解析 `normal/expire/all/sync` 档位，web 先过滤无 `chapterId` 项再按区间切片，文库按卷。`workspace-runner.mjs` 按 `config.workspace.lanes` 管理 2–8 条通道。首条留空跟随翻译选择，其余留空不启动。`workerId` 和 `secondaryWorkerId` 兼容前两条。保存工作区配置时，若固定并发上限低于启用通道数，自动调至该数，自动档保持不变。

通道各自启停，每条一次只取一个任务，按 `bookKey` 排除同书并跳过外部锁。`claimWorkspaceJob` 条件更新原子领取，全被占用时进入 `waitingLock`，15 秒后或收到唤醒时重试。每个任务内逐章、逐段串行。Sakura 式分段跳过空行和图片行并原位回填，前文按章重置，默认最多 2 对原文和译文，每对预算 3000 字，另带 1 段后文原文。

用户暂停优先，任务回 `pending`。随后先判 `stopped=memory`，即使已有失败章也要记为 `failed` 并停当前通道，保留完成数、失败数与停止原因。其它未完成且非 `max-chapters` 或有失败章的任务记失败，零目标可正常完成。详见 [spec-14](cleanroom/spec-14-serial-workspace.md)。

**daemon 原生任务**：`workspace_jobs.origin` 区分 `site`（快照导入）与 `daemon`（控制台表单 / `POST /workspace/control {action:'add'}` / n.novelia.cc 的 NTR ToolBox 直投）。原生任务不写 `workspace-gpt`、不被快照覆盖或墓碑、不参与站点排序（保留槽位）、所有操作不产生 `workspace_ops`；`local/personal*` 与未知源站爬虫任务在入队时即拒绝。浏览器「排队GPT v2」有「队列目标：站点/Daemon」，默认站点保持旧路径；新模块「加入 Daemon 队列」支持当前页整本/文库全部卷与多行 `task | 说明`。两个入口都只入队，不自动开跑。

**书锁可靠性**：`book-lock.mjs` 的 holder 为 `daemon:<pid>:<role>:<uuid>`（translate/glossary/check 各自唯一），`Store.acquireLock` 用 `BEGIN IMMEDIATE` 原子获取；TTL 15 分钟，管线 60 秒心跳续租，`release()` 幂等且按 holder 精确删除；死 PID（ESRCH）可立即接管，活 PID 拒绝，冲突文案带 bookKey/holder/持锁时长。`serve` 另用 `<dbPath>.serve.lock` 保证单实例（死 PID 旧锁自动接管），启动与每 60 秒 janitor 清理死锁/过期无 PID 锁。控制台「运行锁」面板与 `clear-lock`/`clear-dead-locks` 提供人工清理（活锁需 force）。

站点 ↔ daemon 的任务队列同步**已停用**（`spec-17` 顶部）：油猴不再推 `workspace-gpt` 快照，`POST /workspace/snapshot|request` 与 `/workspace/ops/claim|ack|retry` 对旧版页面只回 `{ok:true,disabled:true}`（数据丢弃、不入队、不墓碑、不写回），`/ping.pendingWorkspace=false`、`pendingWorkspaceOps=0`。本机队列仍保留完整能力：retry/retry-all/↑↓/置顶置底/拖拽重排/删除/清空已完成/清空队列/清空完成记录都直接操作 `workspace_jobs`；历史墓碑数据仍可用 `revive-tombstones` 一键恢复（只认同步墓碑文案、跳过原生任务、保留进度、不自动开跑）。任务名/项目名在 UI 里链到 n.novelia.cc（local 无链接）——链接 origin 由 `pickSiteOrigin(configOrigin, snapshotOrigin)` 决定：**先取 `config.origin`**，拒绝 loopback/私网主机，否则回退 `https://n.novelia.cc`（避免把用户指向本地 mock 快照）。

**旧操作退役**。`serve` 取得实例锁后，以事务将 `pending/inflight/failed` 退役，并保留原状态、载荷和时间。CLI 查询不退役。生产环境两种来源的任务都不生成写回，`ops-retry` 和 `reimport` 返回停用。仅内部 `legacyReplay:true` 夹具可测试旧导入、领取和租约。

**日志**。`log-files.mjs` 为每个库解析同一个任务和 UI 日志根。`daemon.db` 用同级 `logs/`，其它文件库用 `logs/by-db/<规范化完整路径的 SHA-256>/`，内存库各自分配临时根。旧任务文件归属唯一时先复制校验再改名，已有目标保留并核对计数。歧义目录和旧 UI 日志保留待核对，冲突的内联记录另存 `*.legacy-*.json`。正常尾读按 64 KiB 逆向找行，精确重计另行分块扫描。任务日志追加写，活动时内存记数，收尾持久化，重启只重计崩溃遗留的运行行。UI 日志按文件大小和修改时间缓存总数。

**队列 UI**。`GET /workspace?logs=active&compact=1` 单飞轮询，活动 1.5 秒、空闲 3 秒。仅活动行附最近 120 条，空闲轮询不读任务日志文件。详情按需读最近 1000 条和总数。队列不分页，签名变化才重绘全部筛选结果。拖拽提交完整顺序，运行中的行不参与重排。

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

- **待发送队列**。控制台按会话串行派发。普通消息、编辑重发、重新生成和审校页发起的轮次共用收尾逻辑。运行期间提交的普通消息按 `agent_outbox.id` 先进先出，保留提交时的审批模式和点名技能名。开始时才在同一事务内出队并写入 `agent_messages`，待发项不参与历史、摘要和用量。仅当前轮成功后自动取下一条。空闲且有待发项表示暂停，重启、停止和失败后由用户核对队首再继续。编辑历史和重新生成要求队列为空。控制台用 `queue_changed`、`user_message`、`turn_end` 刷新快照，多个页面共用后台队列。
- **手动压缩**。`/compact` 调 `POST /agent/compact`，运行中返回 409。强制压缩跳过 token 阈值，但仍保留 `keepRecentMessages` 且只切在已结束轮次的边界；成功后发布 `compacted` 事件。失败返回机器可读 `reason`（`too_few`/`no_turn_boundary`/`budget`/`summary_failed`），控制台据此提示。压缩只改 `summary + summaryUpTo`，不删除时间线。
- **自动重发**。模型调用耗尽调度器的传输重试后，主循环按会话策略等待并重发同一轮：只覆盖传输失败、429/5xx、超时等可恢复错误，内容过滤、拒译、截断、凭据和参数错误直接失败。默认启用、首次 5 秒、指数退避封顶 300 秒、次数 0 = 不限，可在设置页调整。等待期间 `/stop` 立即打断；重发不写用户消息或失败说明，只有最终失败才落一条失败说明。`retry` 事件与快照 `retry` 字段供控制台显示等待状态。
- **循环与回执**。每轮按工具声明顺序执行并记录结果。审批拒绝保留真实原因，中途停止为未开始项补 `skipped`，无法确认的结果记 `unknown`。续聊时旧批次缺失结果仅在模型视图补齐，冲突和孤立记录转文字。结果未知时不自动重做写操作。
- **重复防护**。单次 `runTurn` 按工具名和稳定序列化的参数计数，第二次给 `repeated_tool_call` 警告，第三次结束本轮。成功同步或审校后只允许重读实际发生变化的章节或目录。新增或应用修订后可重查对应审校列表。拒绝、失败、未变化或无关书章不清计数。写工具自身仍计数，新一轮重新开始。
- **上下文**按生效端点的最终请求体估算输入，计入工具定义、回放和回执。窗口优先取端点设置，缺省时取助手全局值。主对话、摘要与标题各自预留输出空间，计入调度器回落和协议层最终上限。启动和热更新共用助手参数校验。优先压缩或裁掉已结束的旧轮次，再减少可选记忆、目录及摘要。保留核心指令、最新用户原文和当前完整工具组。仍超限则在主请求发出前返回 `context_budget_exceeded` 和需求、上限，保留本地原文。摘要与标题失败时保留旧值。
- **Google 原生**。`replayJson` 仅在组装模型消息时读取。核对协议、地址、型号、调用与回执后按原顺序回放 `parts`、签名和服务端 ID。缺必需签名时旧轮用文字，当前轮报 `invalid_replay`。跨协议、公开消息、事件、摘要与诊断排除专用回放字段。
- **历史回放形状（红线）**：`agent-session.buildMessages` 的 assistant `tool_calls` 必须用内部中立形状 `{ id, name, args, argsRaw }`（与 `agent-llm` / `llm-protocol.parseResponse` 同源）；**不要**写成 OpenAI 线上形状 `{ type:'function', function:{ name, arguments } }`。`buildRequest` 会在边界统一归一化并兼容旧形状，但生产端仍应输出中立形状——2026-12 的 live 会话正是因此把历史工具名发成空串（`function.name:""` / `function.arguments:"{}"`），模型看不到自己调用过 `read_skill`，连续 101 次重读同一技能直到步数上限。回归：`agent-test` 的 `buildMessages → buildRequest` 用例 + `protocol-test` 的旧形状兼容用例。
- **工具分层**。只读工具自动执行，管线任务经队列派发，普通写入由审批代理处理（`workspace_apply` 的预览与提交使用同一份差异）。`propose_chapter_edits` 读取校验快照并写本地 `chapter_edits`，`list_reviews` 只读提案。`delegate_review` 按批委派子 Agent，应用修订的授权来自审校页 `POST /reviews/apply`。模型工具集不提供 `apply` 或 `write_chapter`（§4.12）。
- **章节级只读**：`list_chapters`（目录：章数/`chapterId`/标题/卷归属/原文 `createAt`/书籍更新时间；web = 站点 `syncAt`，文库 = `latestPublishAt`，站点没给就是 `null`——**不用 daemon 本地进度时间冒充**）与 `read_chapter`（单章原文+译文按段对齐，缺译处空串、空段保留、段号不塌陷；`translationCurrent` 用站点同款判据 `oldGlossaryId === glossaryId`；原文为空返回 `sourceEmpty` + 提示调 `sync_source`）。两者只复用 `SiteClient.getChapterCatalog()` / `getChapterTask(..., {sync:false})`，**不抓整本正文、不写库、不写站点、不需审批**——CodeAct 沙箱里的 `ws.read({subkind:'chapter'})` 之外，普通工具循环也有章节粒度的入口。
- **源文同步（写）**：`sync_source({book, scope:'meta'|'chapter', chapterId?, force?})`（需审批）——官方爬虫抓源站写回站点，**只同步原文不翻译**。`meta` 走 `writeNovelMetadata`（仅追加语义）、`chapter` 走 `writeChapterSource`（`force=false` 已存在跳过 / `force=true` 覆盖）；守卫限 web 六源站，空章节（0 段）写前拒绝，写回失败**不回退站点服务端同步**。并发两层：同书**书锁**（`agent-sync` holder，与翻译运行器互斥）+ `CrawlerService.runExclusive()` **共享爬虫锁**（工作区钩子与 Agent 抓取全串行）。
- **项目绑定**：会话绑书（控制台新会话挂当前项目）；每轮注入【当前项目】，工具 book 参数缺省即此书。
- **会话标题**：`agent_sessions.titleAuto` 标记标题是否为占位（`1` = 可在首轮结束后自动生成一次，`0` = 固定/用户命名）。生成用**第一条用户消息**（`TITLE_SYSTEM`），清洗去引号/书名号/首尾标点并限长 30，成功后写库、置 0 并发 `title` 事件（SSE → 顶栏/侧栏即时更新）；失败保留占位下轮重试；用户重命名与显式 `/new <标题>` 置 0，之后不再覆盖；旧库占位标题（`''`/`agent`/`新会话`）启动迁移为待生成。
- **会话操作**：重命名（写 title）、删除（连带 messages/decisions，内存事件桶 `agentEvents.forget`；跑轮次中 409）、重新生成与编辑重发——两者都按**截断点**重跑：重新生成保留该条用户消息、只删其后的助手/工具消息并以原文续跑（`runTurn({appendUserMessage:false})`），编辑重发删 `seq ≥ 目标` 后用新文本走正常轮次；摘要若跨过截断点则整段清掉（`resetSummaryIfBeyond`，摘要由模型生成无法重算）；`agent_decisions` 与消息无关联字段，不按消息清理。截断会让 seq 复用 → 控制台在这两类操作后整表重建消息节点。
- **技能**：`skills/` SKILL.md 包（含隐藏前置 writing-guide / agent-charter），`read_skill` + `@点名`。
- **前端日志（诊断）**：`daemon/ui/diag.js`（随控制台页内联，无页面面板）在设置页「本地服务 → 前端日志」开启后，把 console/未捕获异常/`fetch` 失败与慢请求/SSE 连接重连与 agent 事件（debug）/长任务与内存采样打到 DevTools 并批量 `POST /ui-log` 落 `daemon/logs/ui/*.ndjson`（`uiLogDirFor` 按 DB 派生、启动清理 3 天）；开关/级别/类别存前端 localStorage，`GET /ui-log?list|download|file`、`POST /ui-log{action:clear}` 供设置页读取/下载/清空。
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

「项目」为一级容器：侧栏「当前项目」切换器全站跟随（通用 = 全局视角）；项目页卡片（进度/最近 run/队列/提案 + 导出/导入 LG 按钮；**项目多时列表窗口化**：搜索框按标题/key 过滤、默认渲染前 60 张 + 「显示更多」翻页、按签名增量更新卡片、窗口外卡片连同定时器销毁——避免上千项目一次性铺卡片与重复重建导致卡死；`/status` 的每书进度计数走单次 `GROUP BY`（`progressCountsByBook`）而非逐书 `listProgress`；空标题书（切换器回退显示 key/地址）可由「一键刷新文件名」/单卡「获取标题」经 `POST /books {action:'refresh-titles'}` 从站点补书名——按 keys 快照 + offset 分页、有界并发、401 停批，避免对站点没标题的书空转）；任务/规则/提示词/助手/状态默认作用于当前项目；规则页另含「内置保护预设」选择器。提示词与技能是**全局资源**（LG 式）。设置页八个区块（连接 / **端点池（唯一的端点管理入口：编辑、启停、测试、统计、角色徽标；胶囊左键菜单可快捷「设为翻译端点 / 设为 Agent 端点 / 设为翻译区1 / 设为翻译区2」，后两者直接写入 GPT 工作区两条 lane）** / 翻译设置（端点 + 调度限流）/ Agent 设置（端点 + 调度限流）/ 助手参数 / 站点与凭据——**账号自动续期（用户名/密码/刷新，该分组的第一个子块，带状态徽标）**、origin、从站点同步、token、站点请求重试 0–8、浏览器爬虫（模块路径/传输/重载）/ 网络代理）。工作区页只保留**端点选择**与「端点池（设置）→」跳转，不再渲染只读端点卡。

页头显示 daemon 版本，`/ui` 响应带 `Cache-Control: no-store`——重启后不会看到旧页面。

外观：**Windows 经典（PB/VB 年代）** —— **灰打底**（工作区/侧栏/分组框/表格皆 `#c0c0c0`，字段白底，对话区是白底"文档窗口"浮在灰工作区上）、1px `#808080` 描边、**零圆角**；**经典蓝只做点缀**（窗口标题栏与侧栏页眉 VB6/Office97 蓝渐变 `#0a246a → #a6caf0`、悬停/选中藏青 `#000080` 白字、表格行浅蓝 `#d6e2f5`、主按钮与焦点）、经典提示条配色（`#ffffe1`）、16px 方块滚动条（窄屏 10px）；图标用系统自带 **Segoe MDL2 Assets** 单色字形（JS `String.fromCodePoint(0xE8BD)` 生成，不写 `\u`/CSS `content` 转义）。经典体系只有浅色，**无深色主题**。滚动条两侧对称预留（`scrollbar-gutter: stable both-edges`）——聊天区与各页内容列因此与滚动条无关，不会出现"右侧多半个滚动条宽"的错位。

`daemon/ui.mjs` 读取 `ui/layout.html` 和 `ui/styles.css`，把 `ui/markdown.mjs` 的 `renderMarkdown.toString()` 与按 `JS_FILES` 排序的脚本组装成单页。Markdown 渲染器也可在 Node 中单独测试。

会话消息按 `seq` 增量更新，保留滚动位置与 `<details>` 展开状态。助手文本整段到达。侧栏和标题的运行指示以快照为准，SSE 活动事件即时点亮，`turn_end` 熄灭。`agentMarkRunning` 只在状态改变时重绘，`prefers-reduced-motion` 可停止旋转。消息悬停可复制、编辑重发和重新生成，顶栏与侧栏可重命名、删除会话，见 §4.7。

书名通过 `agentBookSiteUrl(bookKey)` 链接到 `/novel` 或 `/wenku`，回环、私网和模拟来源回退到 `https://n.novelia.cc`。侧栏显示当前项目和未绑定的会话，另保留当前打开会话所属项目。

### 4.10 连接与凭据

- `GET /ping` 供免凭据探测。`POST /auth` 收 `{token, origin, auto}`，忽略 `workers`。`origin` 只记录同步来源，默认站点由 `/settings` 显式修改。回环或内网站点须与页面同源，拒绝时保留凭据、`lastSync` 和同步请求。见 [spec-11 §2](cleanroom/spec-11-connection-credentials.md#2-白名单cors)。
- **凭据推送**。`manual` 强制同步并提示，`auto` 在开关开启且指纹变化时发送，首次静默，`console-credentials` 即使关闭自动同步也响应控制台请求。三者合并同页在途请求，以首个意图决定提示。HTTP 成功且 JSON `ok:true` 后才更新 `token+origin` 指纹。
- **控制台请求同步**：设置页「从站点同步」只刷 token → `POST /auth/request` 置位（5 分钟过期）→ 油猴从 `/ping.pendingAuth` 看到标志后绕过指纹去重强推一次 → `/auth` 清位。请求标志的唯一实现在 `daemon/auth-request.mjs`，**只表示「刷凭据」**：旧版传入的 `withWorkers` 被丢弃，`/ping.pendingAuthWorkers` 恒 `false`，不存在「导入翻译器」路径。401 自愈（LG 导入/回读、审校、`need-auth` 项目卡）全部走这条仅凭据路径（token 只存在站点页面 localStorage，daemon 无法自取）；
- **账号自动续期**：设置页填用户名/密码 → daemon 调 `auth.novelia.cc` 登录，AES-256-GCM（密钥 `daemon/.auth-key`，已 gitignore）保存密码与 HttpOnly refresh-token；access 剩余 <20 分钟或站点 401 时单飞刷新，refresh 失效回退密码重登；`/auth/status` 只回脱敏摘要（spec-18）；
- **抓取桥**：页面开着且装了 addon 时，油猴长轮询 `/browser/next` 执行源站请求并回传；`/ping.browserBridgeActive` 只表示 90 秒内有心跳（spec-16）；
- CORS：内置 `n.novelia.cc` + localhost（不可移除）+ `config.serve.origins` 附加条目；仅监听 127.0.0.1；LNA/PNA 头已应答（真实用户首次需浏览器授权一次；headless 车道需禁用 LocalNetworkAccessChecks）。（规格 `docs/cleanroom/spec-11`）
- **出网代理**：`config.proxy = { enabled, url, noProxy, curlFallback }`；站点 API 与两个调度器的 LLM 调用统一经 `daemon/proxy.mjs` 注入的 fetch（http 目标走代理绝对形式，https 目标走 CONNECT 隧道，支持 `user:pass@` 凭据）；**每次请求现读配置 → 控制台保存即生效**；直连列表默认 `127.0.0.1,localhost,::1`（mock/测试零影响），代理关闭时全部直连（与旧版一致）；不支持 SOCKS5；`POST /proxy/test` 对同一目标做「直连 vs 代理」双探测并报告 `curlFallback`/`curlAvailable`。工作区沙箱在 fork 时注入 `HTTP_PROXY/HTTPS_PROXY/NO_PROXY/NODE_USE_ENV_PROXY`，脚本出网与 daemon 同路。
- **curl 传输兜底**：个别站点对 Node/undici 指纹稳定 `ECONNRESET`（实测 `n.novelia.cc` 经 Clash 6789：undici 8/8 失败、同代理 curl ~85% 成功）。`daemon/curl-fetch.mjs` 用**异步 spawn**（同步 spawn 会阻塞事件循环）把同一请求交给 curl（`-L`/`--retry`/`--max-time`/同代理判定/signal kill），`isTransportError` 只对传输层失败触发（HTTP 状态错误与调用方 abort 不触发），默认开、可关，回落时打日志。

### 4.11 托盘

`daemon.cmd` / `tray.cmd` → `launch.ps1` / `tray.ps1`（PowerShell NotifyIcon，零依赖）：一键启动/重启（按端口定位进程）/停止/状态；托盘隐藏拉起 daemon（端口自读 `config.serve.port`/`.serve-port`），菜单 = 控制台/状态/日志/重启/退出，意外退出气泡提醒；日志按端口分文件（`.tray-<端口>.log`）。

### 4.12 审校队列与自动审校批次

`review-service.mjs` 统一处理提案、编辑和应用。`ui/review.js` 提供逐条人工核对，`ui/review-auto.js` 提供批次授权和进度。修订只通过审校页的 `POST /reviews/apply` 提交。

1. **限定范围**。`review-batch.mjs` 的 `planReview` 固定书、实际站点、GPT 译文、卷章或待审 ID 和允许的操作。按目录顺序串行处理，同书只运行一个批次。指定 ID 时仅复核同书待审 GPT 行，最多 1000 条，只能附带 `apply`。每个目标卷章在目录中须恰好出现一次。空目录、缺失或重复时，批次在调用模型和执行写入前停止，保留待审提案，报告站点、目录章数和异常卷章 ID。
2. **一次授权**。审校页直接发起的批次使用页面选定的范围。对话中的 `delegate_review` 即使在普通自动批准模式下也要单独确认。含 `apply` 的请求须核对仍在等待的会话、决定 ID 与 `batchId`。只有 `/reviews/apply` 会把进程内 `applyReviewed` 函数交给本次调用。函数不序列化，CLI、模型参数及 `/agent/decision` 均不能授予此权限。拒绝、超时或执行异常会停止本轮后续调用。
3. **可选管线**。`run_glossary` 在逐章处理前运行一次。候选须为干净新增、至少出现两行、通过核实及独立 `judge_terms` 才能留快照发布并回读。选中章有待审项，或授权应用却未授权重翻时，新词转本地提案。逐章 `sync_source` 仅补缺失原文并按内容回读。`run_translate` 只在未译或术语过期时按 `volumeId + chapterId` 上传整章，入队前、上传前都检查待审冲突，排队及翻译期间校验章节快照。两条管线复用任务队列和本批取消信号。
4. **逐句复核**。`review-subagent.mjs` 每窗使用独立上下文，含日文、旧译和命中术语。每窗最多 32 个目标，前后各带最多 8 行，按实际输入、输出及上下文预算缩窗。`submit_edits` 跳过已有提案的行，`judge_edits` 分独立复核与终审两次调用，终审只看初审通过项。校验完成状态、工具、编号、字段与覆盖率。两次明确批准且通过术语检查的行才可自动应用，其余保留待审。
5. **应用与回读**。按 `(bookKey, chapterId, translator, volumeId)` 分组，每组取得 `review-apply` 书锁，逐行核对 `sourceHash` 和 `oldText`，合并完整译文数组并上传一次。一次应用最多 20 章、500 行。自动批次逐章提交，还会比对本地提案和全章原文、旧译、术语内容与版本，上传期间禁止改动相关提案。人工应用回读差异供提示，自动应用要求整章回读一致。取消或回读异常都保留已确认上传的数量。
6. **批次记录**。独立 `batchId` 区分同会话不同批次，模型工具调用 ID 可以重复。逐章事件写入 `agent_decisions`（`kind='review'`、`status='recorded'`），不占用待审批队列。助手回执只带汇总和用量。刷新页面恢复查看，删除会话一并清理记录。停止只针对匹配的活动批次，已发出的上传无法撤回。

- **状态机**：`pending → applied | rejected | stale | failed | superseded`；`reopen` 只接 rejected/failed（stale 旧译已过期不可恢复）；`setChapterEditState` 带 `from` 守卫防并发/双击把已 applied 改回 stale。
- **术语表版本**。已有译文且 `oldGlossaryId !== glossaryId` 时，手动应用须二次确认带 `force` 重发。自动批次禁止强制应用。
- **不写进度**：应用不碰 `progress/ledger/segcache`——补一行 ≠ 整章完成，否则翻译管线（`translate-pipeline.mjs` 的 `state==='done'` 判据）会永久跳过该章。
- **边界**：`/lg/apply`、LG 导入 runner、工作区翻译、`run_translate` 仍是用户显式发起的整批直写，不经审校页；排队的同书翻译任务若之后运行仍会覆盖已应用编辑，确认面板会警告。

## 5. 控制面 API 速查

| 方法/路径 | 用途 |
|---|---|
| `GET /ping` `/status` `/settings` `/rules` `/prompts` `/books` `/progress` `/runs` `/proposals` `/snapshots` `/warnings` `/agent/*` | 只读面（探测/状态/配置回读/列表） |
| `POST /auth` | 核对来源，通过后按 token 的 exp 仲裁、记录 `lastSync` 并清除同步请求。站点地址和端点池由 `/settings` 维护。 |
| `POST /auth/request` | 控制台请求站点页面立刻推一次凭据（油猴经 `/ping.pendingAuth` 响应）；唯一实现 `auth-request.mjs`，只表示「刷凭据」（旧 `withWorkers` 被忽略，`/ping.pendingAuthWorkers` 恒 false） |
| `GET /auth/status`、`POST /auth/login\|refresh\|clear\|config` | 账号自动续期：脱敏状态、登录（保存加密凭据）、立即刷新、清除凭据、**只切换自动续期开关**（勾选即存，不必重登）（spec-18） |
| `GET /crawler/status`、`POST /crawler/config\|reload` | 浏览器爬虫：加载状态/六源站/有效传输/Addon 连接；保存路径与传输并热重载（spec-16） |
| `POST /browser/hello\|result`、`GET /browser/next` | 页面 Addon 抓取桥：心跳、长轮询取请求（204 空闲）、回填响应（spec-16） |
| `GET /workspace`、`GET /workspace/logs` | 队列、通道、锁、配置和日志。轮询传 `logs=active&compact=1`，详情传 `task` |
| `POST /workspace/config`、`/workspace/control`、`/workspace/test-worker` | 配置分段和通道、启停与本机队列操作、探测端点。旧快照、请求、重导入和写回重试均返回停用 |
| `GET /progress?candidates=1&book=…&from=…&to=…` | 毫秒范围内的翻译运行、当前完成记录、存留章日志和证据局限 |
| `GET /workspace/chapter-preview`、`POST /workspace/chapter-dryrun` | 双语预览与从 `startSegment`（1 起）开始的 `maxSegments`（1–5）段试译 |
| `POST /workspace/ops/claim\|ack\|retry` | **已停用**：一律回 `{ok:true,disabled:true}`（claim 空列表），daemon 不再向站点写回队列操作（spec-17 顶部） |
| `POST /run` | 派发 `translate / glossary / check / lg-import / lg-readback`（单队列，lg-import/lg-readback 路径白名单） |
| `POST /settings` | llm / agent（含 llm 子对象）/ **workerOff** / origin / serve（port、origins）/ textPreserve.preset / proxy（enabled、url、noProxy）；workers 整池保存，`llm.workerId` 与 `agent.llm.workerId` 一并写入，末尾统一校正失效选择（`workerRoles` 已忽略） |
| `POST /settings/worker-key` | 一键复制 API Key：按 `{id}` 返回单个端点明文（多行一起返回，带 `keyCount`）；仅回环 Origin（`127.0.0.1`/`localhost`/`[::1]` 或无 Origin）放行，站点白名单 Origin 一律 403；不写日志、不回显到 `GET /settings` |
| `POST /proxy/test` | 出网代理探测：同一目标「直连 / 代理」各一次，返回状态与耗时（判断是否被墙）+ `curlFallback`/`curlAvailable` |
| `POST /books` `/rules` `/prompts` `/snapshots/restore` `/proposals/close\|apply` `/lg/export\|upload\|verify` | 项目、规则、提示词、快照、提案和导入导出操作 |
| `GET /reviews` `/reviews/context`、`POST /reviews/edit` `/reviews/decide` | 提案筛选、摘要、行上下文、编辑、驳回和恢复 |
| `GET /reviews/auto/chapters?book=` | 本机控制台读取 GPT 章节目录。直接启动时 `origin` 取项目站点或 `/status.defaultBookOrigin` |
| `POST /reviews/apply` | 人工应用传 `{ids,force}`。自动应用从审校页传 `{auto:{book,origin,chapters,actions}}`，对话确认传 `{session,batchId,decisionId}`。自动批次返回 `202` 和 `sessionId`、`batchId` |
| `POST /reviews/auto` | 不含 `apply` 的批次传 `{book,origin,chapters,actions}`。两个直接启动入口均可用 `ids` 替换 `chapters`。`actions:[]` 只在本地审校 |
| `GET /reviews/auto?session=&batch=&after=` | 按事件 ID 增量读取 `events`、`running`、`more`，每次最多 200 条。自动审校接口仅允许回环 Origin 或无 Origin |
| `POST /agent/message` | 立即开始或追加到本会话队尾，返回 `queued`，排队时另带 `queueId`。快照返回 `queuedMessages`，会话列表返回 `queuedCount` |
| `POST /agent/queue/cancel` `/agent/queue/resume` | 按 `{session,id}` 取消一条或从指定队首继续，已开始或队首过期返回 409 |
| `POST /agent/compact` | 强制压缩会话历史（跳过阈值、保留最近消息）。运行中返回 409；失败返回 `reason`，成功发布 `compacted` 事件 |
| `POST /agent/stop` | 传 `{session,batchId}` 仅停止该批，省略 `batchId` 停止会话当前轮次。剩余消息保留并暂停 |
| `POST /agent/session/rename` `/agent/session/delete` | 会话重命名 / 删除（连带历史、待发消息与决定，运行中返回 409） |
| `POST /agent/message/regenerate` `/agent/message/edit` | 重新生成该轮回答 / 编辑用户消息后重发（均按截断点重跑，见 §4.7） |

写请求的 Origin 必须在白名单内；`/lg/verify` 与 `lg-import` 的文件路径必须在 `exports/` 或 `uploads/` 下（防任意文件读）。

## 6. 设计决策记录（为什么）

| 决策 | 理由 |
|---|---|
| daemon 零 npm 依赖（node:sqlite / Intl.Segmenter / 内置 fetch） | 个人工具可移植性优先；Node ≥ 24 内置能力足够 |
| 共享 FIFO、通道与书锁 | 同一任务保持章段顺序，跨书可并行。领取阶段过滤同书，运行时用唯一 holder 和心跳防止其它进程同时写入 |
| daemon 原生任务与站点快照完全隔离 | 用户需要从浏览器/控制台直接补任务，但站点 `workspace-gpt` 只服务于站点 worker。用 `origin='daemon'` 在快照/墓碑/排序/写回四条路径全部隔离，避免「加进去被下一次快照标 ignored」或「完成状态写回站点」；需要站点可见时显式切回队列目标=站点 |
| 共用端点池，按用途和通道选择 | 保持端点定义唯一，普通翻译和 Agent 各有可预测的选择，工作区可显式轮转 |
| 协议由 `llm-protocol.mjs` 转换 | 保留中立工具历史和可验证的 Google 原始回放。浏览器侧引擎与 daemon 各走自己的发送路径 |
| 项目 = 书，不建新实体 | 数据层天然按 bookKey 分账；「项目化」是组织层，不动 schema |
| 质检 = 确定性启发式 + 落库，无 LLM | 与 LG 对齐且可重复；证据（片段/行号）直接可定位 |
| warnings 全量替换而非增量 | 源译文随时变，增量难保一致；全量 + 事务简单可靠 |
| 工作区 CodeAct 用文件（JSONL）跨调用 | 与 LG 契约一致；脚本无状态、可审计（changes 文件即提交意图） |
| 爬虫解析器动态加载外部 GPL 包，不复制源码 | auto-novel 的 crawler 是现成、持续维护的六源站解析器；复制进 MIT 仓库既有许可污染又失去上游修复。运行时按用户路径加载、`ky` 从该包解析，加载不到就回退站点服务端同步，daemon 保持零依赖 |
| 本机工作区独立排队 | 浏览器队列和 daemon 队列分别管理。旧 `workspace_ops` 退役保留证据，避免重发历史操作 |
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
| 控制台分文件维护，运行时组装 | 保留普通 JS 和 CSS 的转义语义。组装器拒绝含脚本标签的片段，`daemon-test` 验证整页脚本可解析 |

## 7. 测试矩阵

| 层 | 套件 | 依赖 |
|---|---|---|
| 用户脚本引擎 | `tools/engine-test.mjs` | mock 8788 |
| 油猴页面流 | `tools/.e2e-*.js`（inject）+ `tools/.run-suite.mjs` | mock 8788/8790 + CDP 车道 |
| daemon 纯函数 | quality / translate / **protocol** / **pool** / workspace / **locks** / **crawler** / **auth** / processors / prompt / glossary-io / lg-align / **epub-import** / agent / agent-skills `-test.mjs` | 无 |
| daemon 代理 | `daemon/proxy-test.mjs`（本地回环测试代理 + 自签证书 fixture；含 curl 兜底：回落成功 / 开关关闭 / noRetry 不触发 / curl 走代理） | 无 |
| 审校 | `daemon/review-test.mjs` 和 `daemon/review-batch-test.mjs` 覆盖书锁、提案快照、双复核、分窗、授权、取消、术语与译文回读。后者加 `--ui` 可在 7397 验证浏览器流程 | 内存站点 |
| daemon 冒烟 | `daemon/daemon-test.mjs` 覆盖协议、派发、配置、Agent 续聊、审校授权与跨批停止、站点契约、工作区、日志、试译与导入。每轮独立临时库 | mock 8790 |
| 端点与会话 | `protocol-test`、`pool-test`、`chatgpt-oauth-test`、`acp-test`、`agent-test` | 注入的请求替身与本机服务 |
| 浏览器 e2e | `tools/.e2e-*.js` 的 pool-gui、workspace-gui、agent-ui、agent-session-ops、lg-gui、daemon-sync、token-sync、daemon-queue-add、daemon-queue-live、workspace-backup、workspace-migrate | 隔离 Chrome、临时 daemon、mock 8788/8790、stub 7343 |
| 真机 | TM 重装（sha256 整文件比对）→ 实站全流程 | 测试 profile + LNA 旗标 |

## 8. 版本与发布

`@version`（userscript）与 `daemon/version.mjs` 同步；发布 = CHANGELOG 未发布段转正 + 打 tag `v*` + GitHub Release（附 userscript 资产）。dev 构建 `@version` 带 `-dev`、无更新 URL。
