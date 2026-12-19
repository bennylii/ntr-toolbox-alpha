# AGENTS.md — 给在此仓库工作的 AI 代理

## 项目概览

[n.novelia.cc](https://n.novelia.cc) 的 Tampermonkey 用户脚本 **ntr-toolbox-alpha**：对 TheNano 的 NTR ToolBox（GreasyFork 527754，All Rights Reserved）功能行为的 **clean-room 重构**，并新增 **AI 术语表提取 / 审核 / 队列** 管线；另带一个**本地 Node daemon**（GPT 翻译 worker、控制台 GUI、Agent、LG 互通——详见 `daemon/README.md`）。单文件用户脚本 + 零依赖 daemon，无构建步骤、无依赖安装。实现代码 MIT（见 README「clean-room 重构说明」）。

## 结构（从哪找什么）

```
ntr-toolbox-alpha.user.js      唯一源文件（改它；没有 src/）
ntr-toolbox-alpha.dev.user.js  由 .gen-dev.mjs 生成（@version 追加 -dev、@name 加 (dev)），不要手改
CHANGELOG.md                   版本记录（发布时与 @version / daemon/version.mjs 对齐）
mock-llm/server.mjs            假 LLM + 假站点（8788 主车道；daemon 测试用 8790）
debug-env/                     离线站点页面替身（无网络也能开发/截图）
tools/                         开发/测试脚本（.gen-dev/.engine-test/.run-suite/.run-daemon-stub/.probe-tm-hash-ws/.probe-empty-paragraphs/.probe-live-ui/.lg-import-sitefmt/.e2e-daemon-sync/.e2e-token-sync/.e2e-*/.pack-*）
docs/architecture.md           ★ 架构总览（组件图/数据模型/子系统/设计决策/测试矩阵）——新会话先读这个
docs/cleanroom/                行为规格 spec-01..18（全部已实施）
docs/upstream-sync.md          auto-novel 站点源码对齐基线（pin commit + 历次核对结论；「上游又更新了」先读这个再动手）
docs/epub-alignment.md         EPUB 段落对齐（跨译本）：算法 / 参数红线 / 定标证据（含洗牌假配对）/ 复跑步骤
docs/                          管线说明（html + png）
skills/                        Agent 技能包（SKILL.md；daemon 运行时读取）
keywordgacha/                  KeywordGacha 原项目（junction → C:\cache\keywordgacha；用户 fork 独立仓库，不入库）
linguagacha/                   LinguaGacha 上游参考（junction → C:\cache\linguagacha，pin MANUAL_BUILD_v0.125.0，另有 upstream-main 分支备查；独立仓库不入库）
daemon/                        本地 daemon（模块地图见下）
```

**daemon/ 模块地图**：

```
index.mjs                      入口/CLI（serve|translate|glossary|check|agent|export-src|import-lg|glossary-io|rules|prompt|auth|status…）
server.mjs                     控制面 HTTP（/ui 页面 + /status /run /auth /settings /rules /prompts /lg/* /warnings /workspace/* /agent/* …）
ui.mjs / ui/                   控制台组装器与分模块脚本、布局、样式。经典灰底直角、蓝色点缀，图标用 Segoe MDL2 Assets
site-client.mjs                站点 API 客户端（5 条契约；Bearer 鉴权；uploadChapter 带 sakuraVersion；传输层重试 3 次——HTTP 状态错误不重试）
engine.mjs                     从油猴脚本加载 GlossaryEngine（与浏览器同一份实现）
---- 管线 ----
translate-pipeline.mjs / translate.mjs      翻译 worker（toc 档位/分段/#编号协议/行数重试/段缓存/上传；普通 1500 字/30 行，工作区 Sakura 1500 字/20 行；单 job 内严格单 lane）
workspace-task.mjs / workspace-runner.mjs   GPT 工作区（任务串、持久队列、2–8 条通道、同书互斥、旧快照仅内部回放）
book-lock.mjs / instance-lock.mjs           书锁 holder（daemon:<pid>:<role>:<uuid>、TTL/心跳/死 PID 接管）与 serve 单实例锁（<dbPath>.serve.lock）
---- 爬虫与账号 ----
crawler-service.mjs                          外部 auto-novel GPL crawler 动态加载（六源站；direct/browser 传输；不复制源码）
crawler-writeback.mjs                        源站元数据/章节写回站点（目录仅追加、章节 PUT/POST 分流）
browser-bridge.mjs                           daemon→页面 Addon 抓取请求队列（白名单/90s/10MB/长轮询）
auth-session.mjs / auth-crypto.mjs           用户名密码登录 + refresh-token 自动续期（AES-256-GCM、单飞、401 重试）
auth-request.mjs                             「从站点同步」凭据请求的唯一入口（TTL 5 分钟）
glossary-pipeline.mjs                        术语管线（SCAN→EXTRACT→VERIFY→指南门槛→直写/提案）
check-pipeline.mjs / quality.mjs             质检 v2（七码判定 + warnings 落库）
processors.mjs / presets/                    文本处理链（资源投影/保留段/替换表/标点；base 开关）
preserve.mjs                                 内置保护预设（base/kag/renpy/rpgmaker/wolf + 用户规则合并）
lg-align.mjs                                 LG 译文对齐（导出/校验/应用 + lg-import 队列 runner；含站点 mode=jp 整本导出格式自动对齐）
lg-project.mjs                               LG 工程 .lg 解析（SQLite items/meta 按 row 还原 + LG 导出语义取译文）+ .lg → 契约 txt/manifest/回读清单
epub-import.mjs                              EPUB 整本导入（内存解 ZIP → 分组锚点章对齐（卷首/尾段尾部多余条目进 extras）→ 段落对齐铺槽位；站点未译章无桥接直铺）
---- 调度与存储 ----
llm-protocol.mjs            Completions / Responses / Anthropic / Google 原生 / ACP，模型规则、SSE 终态和工具回放
worker-pool.mjs             端点池、预设、选择、停用、迁移与保存合并
scheduler.mjs               翻译、Agent 两个调度器独立排队，实际发送时计算并发和 RPM，按用途定输出预算
job-queue.mjs                单队列 FIFO（四类任务共用；progress 通道）
store.mjs                    SQLite、会话与工作区数据、旧操作退役、内联日志迁移
log-files.mjs                按库隔离日志目录、迁移校验、逆向尾读和精确计数
review-service.mjs           审校队列唯一实现（propose/list/context/edit/reject/reopen/apply；apply 是唯一站点写入口，书锁 + 原文/旧译双校验）
review-test.mjs              审校队列单测（假 client，无需 mock）
---- Agent ----
agent-loop.mjs / agent-session.mjs           工具循环 / 会话与审批 broker / 摘要压缩
agent-llm.mjs / agent-events.mjs             模型调用规范化 / 事件流（SSE + 轮询回退）
agent-tools.mjs / -read / -write / -lg       工具（doing/ask_user；只读；写入审批；LG 互操作）
agent-workspace.mjs / workspace-bootstrap.mjs  CodeAct 沙箱工作区（workspace_run / workspace_apply）
agent-skills.mjs                             技能目录（skills/ 包发现与读取）
---- 其它 ----
daemon.cmd（仓库根）/ daemon/tray.cmd   Windows 双击入口：一键启动/重启/停止/状态（逻辑在 launch.ps1 + tray.ps1，无 vbs）
proxy.mjs                     出网代理（HTTP 绝对形式 + HTTPS CONNECT；站点 API/两个调度器/沙箱统一收口，保存即生效）
version.mjs                   daemon 版本（/ping 与 CHANGELOG/tag 对齐）
README.md                     使用说明（命令/控制台/托盘/各专项）
*-test.mjs                    纯函数与冒烟套件（daemon-test 为总入口）
```

## 新会话快速上手（按任务找入口）

| 要做什么 | 从哪开始 |
|---|---|
| 了解整体架构 / 设计决策 | `docs/architecture.md` |
| 改油猴功能 | `ntr-toolbox-alpha.user.js` → `tools/.gen-dev.mjs` → `tools/engine-test.mjs` + 相关 `.e2e-*` |
| 改 daemon 功能 | `daemon/index.mjs` + 对应模块 → `daemon/daemon-test.mjs`（先起 8790 mock） |
| 改审校队列 / 提案应用 | `daemon/review-service.mjs`（唯一实现）+ `store.mjs`（`chapter_edits`）+ `server.mjs`（`/reviews*`）+ `ui.mjs`（审校 tab）→ `daemon/review-test.mjs`；红线见 `docs/architecture.md` §4.12 |
| 找某个行为的规格 | `docs/cleanroom/spec-01..18` |
| 改 GPT 工作区 | `daemon/workspace-task.mjs`、`workspace-runner.mjs`、`translate-pipeline.mjs`、`ui/workspace.js` → `workspace-test.mjs`、`translate-test.mjs`、`.e2e-workspace-gui.js`。油猴直投入口 `moduleQueueGPTV2`、`moduleDaemonQueueAdd`、`daemonAddTasks`。见 spec-14 |
| 改旧操作退役、锁、爬虫、账号续期 | `daemon/store.mjs`、`workspace-runner.mjs` 与 `index.mjs`（spec-17），`book-lock.mjs`、`instance-lock.mjs`，`crawler-service.mjs`、`browser-bridge.mjs` 和油猴 `daemonBridgeLoop`（spec-16），`auth-session.mjs`（spec-18） |
| 改协议、调度、会话 | `docs/cleanroom/spec-06-llm-scheduler.md`、`spec-15-worker-pool-roles.md`、`docs/architecture.md` §4.7 → `protocol-test.mjs`、`pool-test.mjs`、`agent-test.mjs`、`daemon-test.mjs`。接口公共层还跑 `acp-test.mjs`、`chatgpt-oauth-test.mjs` |
| 改 EPUB 段落对齐 / 调匹配参数 | **`docs/epub-alignment.md`**（算法/红线/定标证据/复跑步骤）→ `daemon/epub-import.mjs`（`alignParagraphs` / `buildChapterParagraphs` / `EPUB_*`）→ `daemon/epub-import-test.mjs`；改完 bump `EPUB_PREP_CACHE_VERSION` |
| 测控制台 GUI（点击测试/查 UI 行为） | `tools/.e2e-lg-gui.js`（`window.__LG_GUI_TEST` 分阶段：export/open/verify-start/verify/apply/await）+ `tools/cdp.mjs setfiles`（CDP 原生塞真实文件）/`shot`；mock 车道一把跑完，真机跑法与端口见 `daemon/README.md` 车道清单 |
| 日常使用 / 命令 / 控制台 | `daemon/README.md`；控制台 <http://127.0.0.1:7331/ui>；双击仓库根 `daemon.cmd` 一键启动（`daemon.cmd restart` 换代码），或 `daemon/tray.cmd` 只起托盘 |
| 查版本 / 发布 | `CHANGELOG.md`；发布流程见下方「交付流程」 |
| KeywordGacha 上游（术语管线的出处，含 auto-novel 术语表导出） | `keywordgacha/`（junction 挂载的独立 fork 仓库，不入本库） |
| LinguaGacha 上游（调度/质检/处理链/提示词/LG 互通的借鉴出处） | `linguagacha/`（junction 挂载，pin `MANUAL_BUILD_v0.125.0`——spec-06..10 引用的就是这一版；源码在 `src/` 下） |
| auto-novel 站点源码（站点契约出处）／「上游更新了」怎么核对 | `docs/upstream-sync.md`（对齐基线 pin + 权威文件清单 + 历次结论与处置 + 下次同步步骤；本地 clone `%USERPROFILE%\auto-novel`，只 `git fetch` 不 merge） |
| 和 LG 流程做同文对比（管线行为/提示词证据/复跑） | `tools/lg-compare/`（两侧可复跑驱动 + 请求全量落盘的 artifacts；结论在 `docs/lg-compare.md`） |

## 常用命令

```sh
node mock-llm/server.mjs                     # 起 mock（8788）：假 /v1/chat/completions + 假站点 /novel /wenku /favorite
PORT=8789 node mock-llm/server.mjs           # 并行车道 mock（8789，另起端口避免与他人实例抢 8788）
node tools/.gen-dev.mjs                      # 生成 ntr-toolbox-alpha.dev.user.js（交付前必跑）
node tools/engine-test.mjs                   # GlossaryEngine 单测（需 mock 在跑）
node tools/.run-suite.mjs tools/.e2e-xxx.js "http://127.0.0.1:8788/wenku/mock-src"   # 跑 e2e 套件
node tools/cdp.mjs open <url> | inject | evalf <file> | shot <png> | logs   # 直接操作浏览器（CDP_PORT 环境变量换端口）
node tools/cdp.mjs setfiles "<css选择器>" <文件…>                                     # 给 <input type=file> 塞真实文件（CDP DOM.setFileInputFiles）

# daemon（详见 daemon/README.md）：
node daemon/index.mjs serve --port 7331      # 控制台 /ui + 控制面（或双击仓库根 daemon.cmd / daemon\tray.cmd）
PORT=8790 node mock-llm/server.mjs           # daemon 测试车道 mock（8790）
node daemon/daemon-test.mjs                  # daemon 冒烟（需 8790 mock）
node daemon/quality-test.mjs                 # 等纯函数套件（quality/translate/workspace/crawler/auth/processors/prompt/glossary-io/lg-align/lg-project/agent*，无需 mock）
node daemon/review-test.mjs                  # 审校队列单测（propose/apply 双校验/书锁/状态机；假 client，无需 mock）
```

测试用 Chrome（独立 profile，绝不用日常 Chrome）：

```sh
chrome.exe --remote-debugging-port=9333 --user-data-dir="<repo>\chrome-test-profile" \
  --proxy-server="http://127.0.0.1:6789" --no-first-run --no-default-browser-check
```

**并行测试车道**（有另一个会话/人在用 8788+9333 时用这套，完全隔离）：

```sh
PORT=8789 node mock-llm/server.mjs
chrome.exe --remote-debugging-port=9334 --user-data-dir="<repo>\chrome-e2e-profile" \
  --proxy-server="http://127.0.0.1:6789" --no-first-run --no-default-browser-check
CDP_PORT=9334 node tools/.run-suite.mjs tools/.e2e-xxx.js "http://127.0.0.1:8789/..."
```

注意：`chrome-e2e-profile/` 是全新 profile，**没有 TM、没有登录态**——mock e2e（走 inject）专用；TM 重装与实站验证仍走 9333 主车道。套件内把「临时端点」设到 8788 的（wenku-dryrun/tempendpoint 等）在车道上跑要先把该设置值改成 8789。

## 交付流程（改了 user.js 之后）

1. 跑相关 `.e2e-*` 套件（至少 queue 相关全绿），`node tools/engine-test.mjs` 也跑。
2. `node tools/.gen-dev.mjs` 生成 dev 构建。
3. Tampermonkey 里重装：**先确认 mock 在跑**（`node mock-llm/server.mjs`），打开 `http://127.0.0.1:8788/ntr-toolbox-alpha.dev.user.js`（或正式构建 `…/ntr-toolbox-alpha.user.js`，两个路径 mock 都路由）→ 点安装按钮（测试 profile 里装的是**篡改猴测试版/Beta**）。重装后**必须刷新页面**新代码才生效。自动化点「更新」注意：headless 车道下安装对话框落在 TM 扩展的 `ask.html` 页（targets[0]），按钮是 `<input value="更新">`——按 **value** 匹配后 `.click()`。脚本头没有 `@updateURL`，TM **不会自动更新**；且**测试 profile 里装完 ≠ 用户日常浏览器也更新了**（日常那份要自己再装一次并刷新，否则新功能（如控制台「从站点同步」）不会生效）。
4. 验证装上的版本 = 本地文件：`node tools/.probe-tm-hash-ws.mjs`（连 TM service worker 取存储正文 sha256），与 `ntr-toolbox-alpha.dev.user.js` **整文件** sha256 比对（去掉用户脚本头再算会不一致——TM 存的是整文件）。
5. 真机 HTTPS 页面访问本机 daemon 受 Chrome 本地网络访问（LNA）管辖：真实用户首次会看到授权提示；**headless 测试车道必须加 `--disable-features=LocalNetworkAccessChecks`** 才能自动化验证（否则 fetch 直接 Failed to fetch，daemon 侧一切正常也连不上）。

## clean-room 重构约定（已完成）

- 上游派生代码的 clean-room 重写**已全部完成**（spec-01 配置/通知/token → spec-02 helper 层 → spec-03 面板框架 → spec-04 模块定义 → spec-05 注入样式），上游原版备份 `tools/.t2s-backup.user.js` 已移除（需要行为对照时从 git 历史取回：`git show 4e993e8:tools/.t2s-backup.user.js`）。
- 若未来要从上游借鉴新功能：仍按「写行为规格 `docs/cleanroom/spec-*.md` →（缺测试则先补定格测试）→ 从 spec 独立实现 → 全套 e2e 等价验证」推进；**不逐行翻译**原版表达（结构/命名/注释全部另起）。
- 数据兼容红线（全项目期间不变）：`CONFIG_VERSION=23`、localStorage 键（`NTR_ToolBox_Config` 等）、IndexedDB 库名（`ntr-glossary`、`volumes`）、DOM id/class（`#ntr-panel` 等）、全局 API（`_NTRToolBox`、`_NTRGlossaryDev`、`_NTRToolBoxInstance`）、默认翻译器名前缀 `'NTR translator '`。

## 硬性约定（安全 / 数据）

- 外网仅走本地代理 `http://127.0.0.1:6789`（被测 Chrome 用 `--proxy-server`；daemon 自身出网在控制台「网络代理」区块配置，默认关闭、本机回环始终直连）。
- **绝不打开或读取用户的日常 Chrome profile / 数据**；浏览器测试只在 `chrome-test-profile/` 里做。
- 写入类 e2e 必须拦截 `PUT .../glossary`，**绝不向线上站点写 mock/测试数据**（站点规范：不要滥用术语表）。
- 每次测试后清理痕迹（队列任务、localStorage 键、弹层 DOM）。
- `chrome-test-profile/`（含登录态）永不提交；`.gitignore` 已覆盖。
- 不提交任何真实 API key；测试 key 用假值。

## 已知陷阱

- **Agent 绝不直写站点译文**（2026-11 审校队列决策）：daemon 的 Agent **没有、也不应该有** `write_chapter` / `apply` 工具。个别行修句只走 `propose_chapter_edits`（只读站点取快照 + 写本地 `chapter_edits`，**不需审批、不写站点**），站点译文只在控制台「审校」页人工点「应用」后由 `POST /reviews/apply` 写入（`review-service.mjs` 是唯一实现：书锁 + 逐行 `oldText`/`sourceHash` 双校验 + 完整数组合并上传）。`/lg/apply`、`run_translate`、工作区翻译是用户显式发起的整批直写，不受此限。别顺手给 Agent 加回写站点工具（§4.12）。
- **Agent 重复防护只在一次 `runTurn` 内生效**。`repeatSeen` 按工具名和稳定序列化参数计数。首次执行，第二次回 `repeated_tool_call` 告警，第三次终止。仅成功且实际修改数据时按 `changedScopes` 失效对应 `readScopes`，允许重读同书同章、目录或有新增提案的审校列表。拒绝、失败、无变化、无关书章和写工具自身的计数保留。范围声明只供内部使用。改动后跑 `daemon/agent-test.mjs`。
- **会话工具组须完整**。按声明顺序为每项留一条回执，未开始用 `skipped`，结果存疑用 `unknown`，不可自动重做写操作。旧历史在模型视图中修复。预算按实际端点、工具定义、回放和预留输出估算。摘要与裁剪限于已结束轮次，保留最新用户原文和其后的完整工具组，必需内容仍超限时返回 `context_budget_exceeded`。
- **站点会话键换过**：2026-10 起是 `web-kit:session:v1`（`{token, adminMode}`，无旧键迁移），旧键 `auth-v2` 只作回落。读 token 一律走 `readSiteToken()`（user.js）/ `SITE_SESSION_SOURCES`，**别再写死 `auth-v2`**——写死会让 daemon 拿不到凭据、全线 401。核对结论见 `docs/upstream-sync.md` ①。
- **站点列表分页是双结构、统计文案没有「百度」段**（2026-10-25 核对，`docs/upstream-sync.md` ③④）：`/novel` 列表页 2026-10 起用 web-kit **XPagination**（`nav[aria-label="分页"]` + 原生 `<button>`「上一页/下一页」，禁用=原生 `disabled`），评论区残留 naive-ui `.n-pagination`（禁用=class `--disabled`）——找下一页一律走共享 `SitePagination`（先 `.n-pagination` 再 nav），**别删任一回落**；详情页统计 span 自 2026-05（上游 `d5f259b2` 移除百度翻译）就是「总计 N / 有道 N / GPT N / Sakura N」，`statsRe` 的「百度」段是**可选组**（可选组下 total/GPT/Sakura 捕获组索引不变）。
- **旧 GPT 工作区已删除（2026-10 上游 `fd90b2d4`）**：`/workspace/gpt` 重定向到 `/workspace/gpt-pipeline`，`/workspace` 默认重定向到 `/workspace/sakura-pipeline`。GPT 翻译器**只在 `workspace-gpt-pipeline`**，任务队列仍与 `workspace-gpt` 共用；按路径取键一律用 `StorageUtils.keysForPath()`（过渡路径 `/workspace/gpt` 也映射到 pipeline workers）。普通链路只走 `readWorkspaceGptWorkers()`，**别再读 `workspace-gpt.workers`**——那是死数据，唯一入口是「合并旧工作区翻译器」模块。「复制翻译器到 BETA 工作区」「工作区翻译器自动同步」两个模块已删除（`docs/upstream-sync.md` ①②）。
- **工作区页面有两套 DOM，判断一律走 `TaskUtils.workspaceFlavor()`**（2026-10-30 上游 `ef1deeeb` 重写，`docs/upstream-sync.md` ①）：新页（`/workspace/{gpt,sakura}-pipeline`）是自绘 `.task-item` 任务卡——**没有 `.n-list-item` / `.n-thing-main__description` / `.n-thing-header__extra`**，进度是 `role="progressbar" aria-label="章节翻译进度"`（`aria-valuenow`/`aria-valuemax`），重试按钮是「重试失败」（一次覆盖全部失败章节，**不要连点**）；旧结构只剩下 `/workspace/sakura` 的 legacy 页（naive-ui + 「重试未完成任务」，按条数连点）。凡是按工作区 DOM 判断的功能（自动重试 / 置顶 / SiteCheck / 启动翻译器过滤）必须两个分支都写，测试也要两条都跑——别只测一条。上游一旦真删 legacy 页，`legacy` 分支可整段删。
- **新工作区不渲染 records（`uncompletedJobs`）区块**：站点自身仍写入 localStorage，但页面上没有「未完成」字样。新页的「未完成」只能按任务卡进度条或 `jobs[].finishAt` 推断，别去 DOM 里找文案。
- **新工作区的 icon-only 按钮没有文本**：`WorkspaceActionButton` 在 `icon-only` 时把文案只写进 `aria-label`（`textContent` 为空）。按文字找按钮（重试失败 / 移至队首 / 移至队尾 / 删除任务 / 更多任务操作）必须带 `[aria-label="…"]` 回落。
- **队列 init 的 2.5s 定时器**：初始化后约 2.5 秒会把 `running` 任务改成 `pending`（不受「自动续跑」设置门控），并可能触发 `runLoop()`。测试套件要么在内存里把「自动续跑」置 false 并还原，要么在开头 `await sleep(2800)` 等它先跑完。
- **并行只发生在不同任务间**。`config.workspace.lanes` 支持 2–8 条通道，`workerId`、`secondaryWorkerId` 兼容前两条。首条留空跟随翻译，其余留空禁用。单任务内章段串行，管线只接收本通道的 `workerId` 及可选 `workerIds`。
- **所有通道排除同书**。`#claimNext` 排除其它通道的 `currentTask/currentBookKey` 和外部书锁，调用 `claimWorkspaceJob()` 条件更新 `state='pending'` 的行。同书后续任务继续等待。
- **暂停只 abort 当前 lane**：`pause(0)` 只停端点 1，当前 job 回 `pending`、已完成章/段缓存保留，另一条 lane 继续。管线在上传前检查 `shouldStop()`，未到上传点的不完整章不会上传；已在途的单次上传无法撤回。改 runner 时别用全局 `AbortController` 或全局 `running` 判定，否则会误停另一条。
- **重试/恢复必须清 `progress.message`**：`retry`/`retry-all`/`recover` 走 `WorkspaceRunner.#resetRunState`，把 phase 归 `pending`、清 message/currentChapter/error，但保留 `finished/total`（进度条不倒退）。只改 `state` 不清 message 会让 `need-auth: 401 …` 一直挂在进度格，看着像重试没生效。
- **done 行重试恒置顶 + 空闲端点自动开跑；↑/↓ 按可见行移动**：`retry` 对 `done` 行 `queuedTop = top || wasDone`（历史 `sortOrder` 会把 done 留在上千条 pending 之后，看起来像没反应），并在所有 lane 空闲、端点 1 未 `userPaused`、任务可执行、书锁空闲时自动 `start(0)` + `stopAfterBook=true`，返回 `{wasDone,queuedTop,autoStarted,autoStartSkipped}`（跳过原因进 toast）；`pause()` 只给实际暂停的 lane 标 `userPaused`，`start()` 清除。控制台 ↑/↓ 必须走 `wsMoveOrder`（按当前筛选下可见的行定位，再提交完整 `reorder`），运行中相邻行拒绝并提示；别再改回服务端 `move-up/move-down`（只跨全量相邻行，隐藏的 done/ignored 会吃掉一步）。
- **段缓存统一使用 `v2:` 前缀**。旧键缺少终态证据，禁止回落。保留处理器版本、原文和非空上下文。旧完成章只通过 `GET /progress?candidates=1&book=…` 列出候选，可指定段试译后人工核对，禁止自动清进度或重写站点。
- **段缓存键必须含「本段激活的术语表」**：`translate-pipeline` 用 `activeGlossaryPairs(glossary, preLines)` 把命中词排序后追加 `|gl:...`（仅非空时）。漏掉它 → 改术语表后旧段仍命中缓存，新译法永远不生效；把整张术语表塞进键 → 任何无关改动都让全库缓存失效。后文同理（`nextSegCount` → `|post:`）。
- **mock 的 429 会触发引擎冷却**（几秒内不再发请求），想要"失败"请用 `?fail=empty`（不冷却）。
- **`Q.put()` 不会触发队列面板重绘**：写库后要 `await Q.openPanel(); await sleep(400);` 或 `refreshPanel()` 才能点到新行的按钮。
- `?run=` 参数防 URL 缓存：同一 mock 用例重复跑时带上 `Date.now()`。
- 批量跑多个套件时偶发 `CDP timeout: Runtime.evaluate`（抖动），单独重跑一次通常即好。
- `GlossaryQueue` 状态在 IndexedDB（库名见源码），用例结束记得 `Q.stop()` + 清任务 + 移除 `#ntr-queue-overlay`。
- 新设置行/按钮在「术语队列」右键设置面板，源码里 `queueSettings()` / `jobRuntime()` 是运行时覆盖入口（并发/RPM/逾时，0 = 跟随主设置）。
- TM 的 `@match` 只覆盖真实站点域名，不含 127.0.0.1 —— mock 页上装好的 TM 脚本**不会**注入（属正常），mock 测试一律走 `cdp.mjs inject`。
- **控制台页面**由 `daemon/ui.mjs` 组装 `ui/layout.html`、`ui/styles.css`、`ui/markdown.mjs` 与按 `JS_FILES` 排序的脚本。修改对应分文件，不在片段中嵌入 script 标签。图标用 `String.fromCodePoint` 或 `data-icon`。改 UI 后跑 `daemon-test` 的整页脚本解析及相关 GUI 套件。
- **协议转换集中在 `daemon/llm-protocol.mjs`**。内部 `tool_calls` 用 `{id,name,args,argsRaw}`，兼容旧嵌套形状，禁止改写原始消息。Google 的 `agent_messages.replayJson` 仅在组装模型视图时读取，须校验来源、工具与回执，按原位置回放签名和 ID，不进其它协议、公开消息、事件、摘要或诊断。
- **仅 Responses 支持 HTTP SSE**。必须有一致的 `response.completed`，局部结束和 `[DONE]` 不够。工具名、唯一 `call_id` 与对象参数整批校验。断流按传输预算重试，耗尽后 `retryExhausted` 直接结束该段。截断、拒译和损坏输出不能进入缓存、上传或执行。其它 HTTP 协议显式开流在发送前拒绝。
- **派发以实际发送为准**。每个 `LlmScheduler` 有独立队列、并发、冷却和 RPM。同一步占用全局及单端点许可。OAuth 准备不占名额，重发、探测和传输重试重新排队，取消在途请求须等传输结束。按 `purpose` 选择输出上限，按 `usageKey` 取回各自用量。
- **端点定义**只读 `config.workers` 和 `workerOff`。翻译与 Agent 各自点名一个启用端点，失效时回落到第一个，术语跟随 Agent。工作区可显式用 `__pool__` 轮转及 `workerIds` 限定子池。`workerRoles` 已废弃，`config.agent.workers` 只在一次性迁移读取。
- **页面只推凭据，端点池只在控制台维护（2026-12 起）**：油猴 `daemonFingerprint(token)` 只含 `token+origin`，`daemonPushCredentials` 的任何入口（手动/自动/控制台请求）都**不带 `workers`**；daemon `POST /auth` 对 `body.workers` 一律忽略（旧版页面也覆盖不了）。「从站点导入翻译器」按钮与 `workspace-gpt-pipeline` 清单上行已删除，`lastSync` 不再有 `workersCount`/`lastWorkersAt`。这样站内 token 每 2 小时刷新一次也不会再把设置页里改过的端点/模型整表覆盖。`.e2e-daemon-sync.js` 钉着「任何推送都不带 workers、不写工作区指纹」。
- **`pendingAuth` 只表示「刷 token」**：`POST /auth/request` 不再接受 `withWorkers`（旧参数丢弃），`/ping.pendingAuthWorkers` **恒 false**。401 自愈会**自动**置位 `authRequest`（LG 导入/回读、审校、翻译/术语/质检/工作区管线），项目卡「重新同步凭据」、设置页「从站点同步」也都走这条——它们只会刷新凭据，不会再顺带覆盖端点池。
- **请求标志只有一个实现 `daemon/auth-request.mjs`**：`requestAuth(store, { ua })` 是唯一写入入口（只记 `at/ua`，5 分钟 TTL；旧 `withWorkers` 字段不读不写），`server.mjs` `/auth/request` 和 `lg-align.mjs` 两处 401 自愈都必须走它，别再直接 `store.setConfig('authRequest', …)`。`/auth` 通过来源校验后才清位。推送来源只记入 `lastSync`，默认站点由 `/settings` 显式设置。本地测试页与正式站的隔离见 spec-11 §2。油猴入口同步：`daemonPushCredentials` 只接受 `{ intent: 'manual'|'auto'|'console-credentials' }`（别再加布尔参数），`daemonAutoSync` 按 `pendingAuth` 强制推一次；`ui.mjs` 一律走 `requestTokenSync()`（无 `withWorkers`）。单测在 `daemon/auth-request-test.mjs`。
- **同页凭据推送**共用 `daemonSyncInFlight`，以首次意图决定请求和提示。HTTP 成功且 JSON `ok:true` 才写指纹，失败保留原指纹。验证见 `.e2e-daemon-sync.js` 和 spec-11。
- **设置页端点草稿**由 `ui/pool.js` 的 `POOL_ITEMS` 管理。整池保存走 `collectWorkers()`，`workerOff` 全量提交。`_uid` 标识草稿，整池重载按已保存 ID 重绑，目标消失需保留输入并提示。快捷角色和前两个通道选择只更新 `POOL_SEL`、`POOL_LANES`、下拉与徽标。`effectiveEndpoint` 统一 OAuth 地址，`MODEL_RULES` 约束界面和最终请求。端点管理保留设置页单一入口，工作区页负责选择。改动后跑 `.e2e-pool-gui.js` 和 `.e2e-workspace-gui.js`。
- **API Key 一键复制只走回环控制台**：`POST /settings/worker-key {id}` 返回单个端点的明文 key（多行一起返回），仅在请求 Origin 为回环（`127.0.0.1`/`localhost`/`[::1]`，或无 Origin）时放行；站点白名单 Origin 一律 403。明文只进剪贴板，不写日志、不回显到 `GET /settings`、不落 DOM；基础设置弹窗的 `#pe-key-copy` 与胶囊菜单「复制 API Key」都走这条。**别把它改成 GET**（会被历史/日志/Referer 记录），也别恢复「显示」按钮把明文铺到页面上。
- **队列 UI 是全量渲染 + 签名跳过，别恢复分页、也别改回无签名整表重建**：用户明确要求不分页，`renderWsQueue` 会一次渲染**全部筛选结果**（队列可能几百行）。规矩：先算 `wsQueueSignature`（任务/state/sortOrder/progress/error + 筛选，覆盖全部行），**没变就不重建**；变了才整表 `innerHTML`。拖拽提交的是**完整顺序**（`POST /workspace/control {action:'reorder', tasks:[…]}`），运行中的任务不参与重排。若将来上万行卡顿，另开虚拟滚动，别偷偷加回分页。
- **`/workspace` 轮询必须瘦身：`logs` 模式 + `compact` + `logCount` + 单飞自适应轮询**：`GET /workspace` 默认 `logs=active`——只给运行中 lane 的当前任务带最近 120 条日志，其余行 `logs=[]` 但 `logCount` 准确（`logs=tail|all|full` 恢复旧口径所有行带最近 120 条，`logs=none|0` 不带）；`compact=1` 省去 `siteJobs/siteRecords/snapshot/ops/lastImport/tombstones`（空值占位，非 compact 字段不变），控制台轮询用 `/workspace?logs=active&compact=1`。`listWorkspaceJobsMeta()` 查询不读日志文件/不解析 `logJson`，`workspaceTombstoneCount()` 用 SQL `instr(error, ?)`。控制台 `wsRefresh()` **单飞无重叠**（共享在途 Promise，期间新请求在本次结束后补跑一轮），活动 1500ms / 空闲 3000ms；任务日志弹窗对非活动行懒拉 `GET /workspace/logs?task=` 并缓存最近 3 个任务（加载中显示「日志加载中…」，计数用服务器 `logCount` 显示「显示 X / 共 M 条」）。**别再恢复每 1.5s 全量带日志 + 整份站点镜像的轮询**——那是空闲 daemon RSS 500MB / CPU 顶满的根因。
- **任务与 UI 日志按库隔离**。`daemon/log-files.mjs` 的 `logRootFor` 让 `daemon.db` 沿用同级 `logs/`，其它文件库用 `logs/by-db/<规范化完整路径的 SHA-256>/`（含扩展名）。内存库每实例一个临时根。清理测试文件只操作该测试库的目录，禁止递归删除公共 `logs/` 或 `by-db/`。迁移先核对归属，保留原件，临时文件校验后同目录改名。归属有歧义时保留原计数和目录。
- **任务日志只追加 NDJSON**。SQLite 的 `logJson` 只用于旧库迁移。`activeLogs` 保存实时总数和最近 120 条，收尾写总数 `logCount`。尾读按 64 KiB 反向找行，精确重计才分块扫描全文件。恢复只重计遗留运行行。UI 日志总数按文件大小与修改时间缓存。清理跳过运行中任务，启动及每 6 小时清理过期（7 天）和孤儿任务文件。
- **任务链接的 origin 用 `pickSiteOrigin(configOrigin, snapshotOrigin)`**：**先取 `config.origin`**，其次快照 origin，且**拒绝 loopback/私网/`.local`/`.internal`**（`isLocalOrPrivateHost`），否则回退 `https://n.novelia.cc`——别再直接用快照 origin，库里残留的 mock 快照会把链接指到 `127.0.0.1:8790`。
- **浏览器批量直投 daemon：`top:true` 必须倒序提交各批**：daemon 的 `add` 每批置顶都会插到当前队首；userjs 超过 500 条分批时若正序提交，后一批会跑到前一批之前。`daemonAddTasks` 先切 chunk 再 `chunks.reverse()`；`top:false` 保持正序。另：200 响应不是合法 JSON / 缺 `ok:true` / 缺 `result` 一律按失败处理，别让 `data = {}` 伪装成“新增 0”。这两条都有 `.e2e-daemon-queue-add.js` 断言（501 条 + 非法 JSON/500/ok:false）。
- **`useBrowserCrawler` 只由面板设置写、只对 web 六源站生效**：排队Sakura v2 / 排队GPT v2 的「浏览器爬虫」是**面板 boolean（默认关）**，不读站点详情页那个勾选框的 DOM（用户 2026-10 明确不要读）。`TaskUtils.webLinkBuilder` 仅在 true **且** `url` 首段在 `TaskUtils.CRAWLER_PROVIDERS`（与 daemon `CRAWLER_PROVIDERS` 同一份）时插入 `&useBrowserCrawler=true`，位置对齐站点（level → forceMetadata → useBrowserCrawler → startIndex → endIndex）；false/白名单外必须与旧串**逐字节一致**（任务串按一字不差判重，`.e2e-collect-tasks` H 段与 `e2e-daemon-queue-add` 钉着）。文库任务永远不带（站点对 wenku 恒 false）；「加入 Daemon 队列」模块不自动加。
- **账号续期入口要显眼**：设置页「站点与凭据」分组的**第一个子块**就是「账号自动续期」（带状态徽标 `#auth-state-badge`）；「自动续期」勾选即存（`POST /auth/config` → `AuthSession.setAutoRefresh()`），不必重登；工作区页运行控制有「账号续期」状态链接（`#ws-auth-link`，数据来自 `GET /workspace` 的 `auth` 摘要）。
- **EPUB 准备缓存带版本号，改对齐算法要 bump**：契约落 `daemon/uploads/.epub-prep-<book>-<sha>.<ver>.json`（`EPUB_PREP_CACHE_VERSION` 在 `server.mjs` 的 `/lg/verify` 里，现为 `v8`）。缓存只按「书 + EPUB sha」原来会命中旧契约——改完门槛仍拿到旧结果，白跑一整轮校验。EPUB 段落匹配下限是 `EPUB_MATCH_FLOOR = 0.32`（`epub-import.mjs`），它是「相似度 + 长度加项」的**总分**门槛，不是相似度门槛：`EPUB_LEN_WEIGHT=0.25` / `EPUB_LEN_TAU=0.25` / `EPUB_LEN_GATE=0.8` / `EPUB_MIN_SIM=0.05` 与 `forceEqualGaps`（等段数强制 1:1，**必须有锚点才生效**，否则等于纯按位置猜）都只由 `buildChapterParagraphs` 开启；`alignParagraphs` 自身默认仍是 `floor=0.35` + 长度先验/等段数全关（LG 对齐等调用方语义），别把两者混成一个默认值。改这些参数或强制规则要同时 bump 缓存版本并重跑 `epub-import-test`（定标证据、洗牌假配对对照与参数红线见 **`docs/epub-alignment.md`**）。EPUB 卷首「目录/nav 页」是空正文条目，摘除方向必须先从头部（按 href/标题识别），一律从尾部 pop 会把最后一卷误当多余 → 后面所有段错开一位整本拒绝。
- **一个 xhtml 可能装多章（分组形态），`parseEpub` 按 nav 子锚点切分**：站点目录若是「40 个分组项（无 `chapterId`）+ 201 个内容章」，导出成 EPUB 会变成「40 个 xhtml，每个含 5~6 个 `<h2 id="chN-sM">`」，nav 里对应 `Text/chapter01.xhtml#ch1-s1` 子锚点。`parseEpub` 的 `navSections` 只在**三条同时成立**时按锚点切片：①某文件有 ≥2 个子锚点 ②nav 里存在该文件的**裸父条目**（不带 `#`，即「父条目 + 子锚点」的分组形态）③每个锚点 id 都能在正文里找到且**位置严格递增**；切完给文件本身补一个 `paragraphs: []` 的空正文分组项（对齐站点那个无 `chapterId` 的分组项），首个锚点前的正文（书名/简介头）丢掉记进 `droppedHeads`。**三条守卫都别删**：只有一串 `#fragment` 指向同一文件时那是**章内小标题**（poison sugar cookies 的 3 个 `TOC_*` 锚点是同一短篇的小节，切了会把一章拆成多章）；id 找不到可能只是站内链接；乱序会让切片重叠/丢段——都宁可退化成「一文件一条目」让 `alignEpubChapters` 整本拒绝。**NCX 的 `navPoint` 会嵌套**，取块必须按标签栈配对（不是惰性正则，否则父块吃掉第一个子 `</navPoint>`，中间兄弟条目整个漏掉：同一本书「１」小节消失、613 段被切成 351+262）。改这里要 bump `EPUB_PREP_CACHE_VERSION`（现 v8）。
- **站点导出的扁平 EPUB 要走「内容指纹」章节对齐兜底**：站点目录有分组项、EPUB 却没有任何空正文条目时（站点自己导出的形态：卷信息只写在每章的 `<div class="chapter-volume-tag">` 里，封面/简介/卷标题页都是有正文的普通条目），`alignEpubChapters` 的结构路径必拒（`第 N 段在 EPUB 里没有对应分组段`）。此时若调用方给了 `siteCounts`/`siteTexts`/`siteLens`，改走 `alignEpubChaptersByContent`（单调 DP：段数相等 +0.60、译文 Dice +0.40×sim、**段长相关性 +0.50×corr**、每次配对固定罚分 -0.25、跳过 -0.10）+ **双侧锚点间的等数区间按序 1:1 补齐**。四条红线：①兜底**只在结构路径已拒绝时**启用，结构成功的 EPUB 行为必须逐字节不变（18 本真实 EPUB 回归比对过）；②`EPUB_ALIGN_MATCH_PENALTY` 必须 > `2 × EPUB_ALIGN_SKIP`，否则零证据配对会被硬配成 1:1；③配对率 < 80% 或「段数相等」< 50% 一律整本拒绝（不猜）；④**段长先验与直铺段长闸门（`EPUB_ALIGN_LEN_FLOOR=0.60`）不能删**——站点未译章没有译文可比，段长是唯一结构证据。`buildChapterParagraphs` 的两条直铺路径（整章未译 / 部分槽位未译）铺完直接判 ok、**没有下游覆盖率校验**，漏掉闸门就会把「恰好同段数的相邻章」整章传错（真机：婚活圣女 `si=454` 段数同为 67、段长相关性仅 0.08）。代价是兜底路径要先全量抓一遍站点 chapter-task（`prepareEpubImport` 会缓存给铺位阶段复用，总请求数不翻倍）。详见 `docs/epub-alignment.md` §2.2。**另加两条（2026-11 ch1 事故后）**：⑤**救援配对**（`rescueAny`）只**逐空隙**做（相邻两锚点之间，书首/书尾各算一格），空隙内单侧 ≤ `EPUB_RESCUE_MAX_GAP=8` 条、两侧都 ≥ 12 非空段、站点段数 ≥ EPUB 且差 ≤ `EPUB_RESCUE_MAX_DELTA=24`、`windowCorrOf ≥ EPUB_ALIGN_WIN_FLOOR=0.80`——**不要改成全表贪心**（书首/书尾的 extras 会抢远处章节），也不要用「槽位拟合的 corr」当证据（随机错配也能到 0.74，窗口相关性真配 0.90 / 最强错误候选 0.64）；⑥**槽位拟合 `fitEpubToSlots`**（站点多出前書き/後記、EPUB 只有正文）：DP 在站点非空段里解「连续窗口 + 允许 1:k 合并（`EPUB_SLOT_GROUP_MAX=3`）」，每个**额外合并槽位**罚 `EPUB_SLOT_GROUP_PENALTY=0.05`（不罚时 DP 会顺手多并段——真机 ch1 解出 3 处假合并，罚后 1 处正确），窗口外留空的槽位进 manifest 的 `blankSlots` 白名单；任一侧 < 6 非空段且段数不等 → 直接拒绝（相关系数无统计意义）。`blankSlots` 只放行「站点有原文 + 译文为空」这一个方向，站点空段塞译文照旧判错。
- **桥接残缺 ≠ 不能铺位，但直铺必须过段长闸门**：`buildChapterParagraphs` 里「站点该章只有部分槽位有旧译」（`emptyBridge > 0`）原本一律整章跳过；现在若 `EPUB 非空段数 == 站点原文非空段数` 就走与「整章未译」相同的直铺（按序 1:1 进非空槽位，空段槽位保持空，`stats.directFill=true`）。段数不等仍拒绝。ひなととーか 真机因此从可提交 180/201 变成 **201/201**。**两条直铺路径都必须先过 `EPUB_ALIGN_LEN_FLOOR`（段长相关性 ≥ 0.60，非空段数 < 6 时跳过判断）**——直铺铺完直接判 `ok`，是全书唯一没有下游覆盖率校验的路径。
- **`.lg`（LinguaGacha 工程库）解析口径照抄 LG 自己的导出，别自创**：`daemon/lg-project.mjs` 只读主库（`items(id,data)` 按 `row` 还原；LG 未关闭时数据可能在 `-wal` 里，上传前先让 LG 正常关工程）。译文取值：`PROCESSED` → `dst`（**空串是译者有意留空，不要回退原文**）；`DUPLICATED` → 同组（`file_path` + `src` + 可见 `name_src`）首个 `PROCESSED` 的 `dst`；其余状态（NONE/RULE_SKIPPED/LANGUAGE_SKIPPED…）→ **回退 `src`**（LG 写出时就是这么做的，逐段空/非空模式才对得上）。`meta.remote_source` 是来源核对的唯一依据（`web:<provider>/<novel>` / `wenku:<id>`），与当前项目不一致默认硬拒（`lg_book_mismatch`）；**同书多站点**（kakuyomu 原站 / novelup 转载）用显式 `allowBookMismatch:true`（GUI 勾选）放行：来源核对降级为警告 + `diagnostics.remoteMismatch`，缓存键加 `-allow`（未勾选不得命中放行版本）。此时**禁用「折叠空行块序」**（按块下标取译文，目标站多一个卷/分组标题块就整体错位一章），改走 `alignLgByContent`：整章原文去空白后相等 → 配对；转载副本的零星修订 → 单调游标附近 Dice ≥ `LG_CONTENT_MATCH_FLOOR`（0.90）且**非空行数必须一致**；对不上/行数不等 → 该章铺空跳过（`contentMatched`/`contentFuzzy`/`contentSkipped`）。工程 `src` 就是站点 `mode=jp` 整本导出 → 优先当对齐基准（零请求），对不上再抓站点当前导出（跨项目不走这级回落）；**整章逐行仍是 `src`**（LG 里没翻）必须清空并跳过，否则会把日文原文 PUT 到站点中文译文上。**回读清单要重建**：有译文用本地行、没译文但有站点旧译用站点旧译、两边都没有补单行 `GPT翻译缺失。`（清单 `count=1`，与 `buildEpubReadbackManifest` 同一处理），否则「本地空 vs 站点标记」会把跳过章误报成不一致；站点导出标记实际是 `Gpt翻译缺失。`（Kotlin 枚举名 `Gpt`），`MISSING_TRANSLATION_MARKER` 必须大小写不敏感，`verifySubmitted` 比较时 `Gpt`/`GPT`、`Sakura`/`sakura` 归一（不同译者标记仍如实报不一致）。缓存 `.lg-prep-<book>-<sha>.v1.*`（含契约 txt/manifest/回读 txt），改对齐规则要 bump `LG_PREP_CACHE_VERSION`。上传 `.lg` 走 `POST /lg/upload?raw=1` 流式直传（512MB，别用 base64 塞几十 MB）；GUI 的回读/导入两个面板都收 `.lg`。
- mock 8788/8790 掉线时：engine-test 会**跳过**「请求层/编排」集成段（计数变少但 0 失败，别误判），daemon-test 则会卡住等 fetch——跑 daemon 系测试前先确认 mock 活着。
- **站点只能走代理且链路抖动**（墙内直连 ECONNRESET）：`SiteClient` 内建传输层重试（HTTP 状态错误不重试），次数在控制台设置页「站点与凭据 → 站点请求重试」可调 0–8（`config.site.retries`，默认 3，保存即生效）——整本 167 章逐章抓取实测约 1/3 请求首发失败，3 次重试每轮仍剩 2 章左右，8 次基本清零；自己写临时脚本直连站点时要带重试，别用裸 fetch。大文件/长响应（`file?mode=jp` 整本 2MB+、200+ 段大章）失败率更高，跑整本前先看链路（`/proxy/test` 或连打几次 chapter-task 数成功率）。
- TM 安装/重装对话框落在扩展的 `ask.html`（targets[0]），按钮是 `<input value="更新/重新安装">`——按 **value** 匹配点击；同版本重装按钮文案是「重新安装」。
- **生产队列只在本机操作**。油猴不推站点任务快照。快照、请求、`/workspace/ops/*`、`reimport` 与 `ops-retry` 均返回 `disabled:true`。`revive-tombstones` 可在本机恢复旧站点墓碑。`serve` 取得实例锁后才把 `pending/inflight/failed` 旧操作转为 `retired` 并存 `previousState`。保留时间和载荷，不领取、不重试、不计入待发或墓碑保护。CLI 查询不退役。历史导入、写回与租约维护仅供显式 `legacyReplay:true` 的内部夹具。
- **工作区停止优先级**先判断暂停或取消回 `pending`。之后 `stopped=memory` 即使已有失败章也标 `failed`，保留完成量与失败数，停当前通道，清 `stopAfterBook`，不设 `userPaused`。其余 `complete=false` 且未达到章节上限或有失败章均标失败。零目标和无失败的 `max-chapters` 可正常完成。旧库一次性修正见 `Store.repairIncompleteDoneWorkspaceJobs()`。修改后跑 `workspace-test` 和 `translate-test`。
- **工作区内部快照导入的守卫（历史语义，函数仍保留）**：`importSnapshot` 遇 `readable=false` 或 `truncated=true` 不做导入/墓碑；`local/personal/personal2` 只镜像、标「不可执行」；墓碑保护区 = `seen jobs ∪ seen records ∪ 有 pending/inflight 写回操作的 task ∪ 全部原生任务`；origin 与可信站点不匹配（mock/回环/私网/他站）时只镜像、绝不墓碑，**空 origin 保持旧行为放行**（库调用/旧测试依赖）。误伤用「恢复墓碑任务」（`revive-tombstones`，只认 `TOMBSTONE_MARKER` 文案、跳过带 op 的行）一键恢复。`/workspace/request` 的 `mode:'additive'|'doneSync'` 标记逻辑同样只在内部/旧测试路径存在。改这些内部函数要跑 `workspace-test`，但**别把它们接回 HTTP 路由**。
- **daemon 原生任务靠 `origin` 隔离**：`workspace_jobs.origin` = `site|daemon`（旧库启动时自动补列并回填 `site`）。内部历史回放生成站点操作、快照重排或墓碑时必须跳过或过滤 `origin='daemon'` 的行（保留原生行槽位）；快照导入内部函数遇到原生任务必须 `nativeSkipped++`。原生任务只从 `/workspace/control {action:'add'}`、控制台表单或油猴入口进入。**别把原生任务写回站点**；需要站点可见时用「队列目标：站点」。
- **书锁 holder 每次唯一、别退回 `daemon:<pid>`**：`book-lock.mjs` 的 holder 是 `daemon:<pid>:<role>:<uuid>`，translate/glossary/check 各自独立；`Store.acquireLock` 是 `BEGIN IMMEDIATE` 原子事务，TTL 15 分钟 + 60 秒心跳。旧版共用 holder 会让先结束的任务删掉后者的锁，把 6 小时 TTL 当兜底。浏览器/油猴页面**不是** daemon 锁的持有者；锁只覆盖 daemon 进程，别在错误文案里写「确认浏览器没在跑」。
- **`serve` 单实例锁是 `<dbPath>.serve.lock`**：第二个活进程共用同一 DB 会拒绝启动（PID 死了自动接管）。CLI/JobQueue 不拿这个锁，靠书锁互斥；测试并发 daemon 时记得用不同 `--db`。
- **工作区 lane 等待锁时不要当成挂死**：`#claimNext` 跳过 `store.isLockActive(bookKey)` 的行；全部 pending 都不可领时 lane 置 `waitingLock`，15 秒重试并可被暂停/新任务/完成唤醒。`workspace-test` 的「同 bookKey 不同时跑」断言的是 `running:true + waitingLock:true`，不是 `running:false`。
- **直投只入队**。油猴和控制台原生表单都不自动启动通道。已完成行的显式重试例外见上文。`autoImport` 只兼容旧配置。书锁不覆盖站点 worker，避免两边同时运行同一本书。
- 工作区上下文是**每章重置**的「原文 user + 译文 assistant」成对消息；`segLength` 默认 **1500**、`segMaxLines` 默认 **20**、`prevSegLength` 默认 **3000**（预算按原文+译文两边字符数计，0=关闭）；普通翻译仍是 1500 字/30 行。改默认值会改变段缓存键，`translate-test` 有逐字兼容用例。
- **daemon 自动续期**：daemon 用用户名密码登录 `auth.novelia.cc`，保存的是 **auth 服务的 HttpOnly refresh-token**（不是站点 API cookie）。密码/refresh 用 AES-256-GCM 加密存 `config.auth`，密钥 `daemon/.auth-key`（已 gitignore）。**日志、`/settings`、`/auth/status`、测试夹具绝不出现密码或 refresh token**；页面推送的 token 只有比当前更晚过期才接受（`acceptPushedToken`），否则会覆盖刚刷新的 token。
- **浏览器爬虫的 GPL 边界**：解析器是外部 `auto-novel/packages/crawler`（GPL-3.0），**只动态加载、不复制进仓库、不加 npm 依赖**；`ky` 从该包自己的 node_modules 解析。加载不到时回退站点服务端 `chapter-task?sync=true`。Addon 桥只允许六源站 + pximg 的 GET/HEAD/POST，**别为调试放开白名单**；页面必须开着 n.novelia.cc 且装 addon，否则 `auto` 走 direct。
- **`git pull` 上游爬虫后必须重建 `packages/crawler/dist`**：`crawler-service.mjs` 动态 import 的是 **`dist/index.js`**（包 `exports` 指向 dist），`src/` 改了不 build 就完全不生效（2026-10-30 就踩过：clone 快进到 `ef1deeeb` 拿到 alphapolis `isPublic === false` 修复，但 dist 还是 2026-10-20 的旧产物）。命令：`cd <clone>/packages/crawler && ./node_modules/.bin/rslib build`（包内自带 rslib/ky）。验证：`dist/index.js` 里 `grep isPublic` 有命中 + `node daemon/crawler-test.mjs` 12/0。

## 上游与许可

功能设计参考 TheNano 的 NTR ToolBox（GreasyFork 527754，All Rights Reserved），原作代码版权归原作者；本仓库实现代码（重构产出 + AI 术语表管线）以 MIT 许可发布，版权归仓库作者。

浏览器爬虫在**运行时**加载附属项目 auto-novel 的 `packages/crawler`（GPL-3.0），本仓库不包含其源码、不打包、不声明为其衍生作品；分发本仓库时该包需用户自备（或改用站点服务端同步）。
