# spec-13：LG 译文对齐导入（export-src / import-lg / GUI）（行为规格）

借鉴对象：LinguaGacha `src/backend/file/txt/txt-format.ts`（TXT 一行一 item、空行亦 item、写出逐行 join、空译文回退原文——**结果行号与输入天然一致**，这是对齐成立的前提）。
实现位置：`daemon/lg-align.mjs`（纯函数 + 队列 runner）+ CLI `export-src` / `import-lg` + 控制面 `POST /lg/export|upload|verify`、`/run job=lg-import` + Agent 工具 `export_lg_source` / `import_lg_result`。
定位：不用 daemon 内置翻译时，把站点原文导出给 LinguaGacha 翻整本，再把结果**按行号对齐**导回站点 GPT 端；对不上就拒绝，杜绝错位提交。

## 1. 导出（export-src / /lg/export / export_lg_source）

- `collectChapters`：按 translate-v2 toc 顺序取全章 `paragraphJp`（与翻译器无关）；
- `buildSourceExport`：全书段落按序拼接为「一行一段」纯文本（`linesTotal`）+ 清单 `manifest {version, book:{key,kind,providerId,novelId}, linesTotal, chapters:[{chapterId, volumeId, title, start, count, jpSha1}]}`（jpSha1 = 该章原文 join 后 sha1）；
- 文件：`daemon/exports/lg-src-<书名>.txt` + 同名 `.manifest.json`（同名覆盖，清单同步更新）；单队列忙时拒绝导出。

## 2. 导入校验（import-lg dry-run / /lg/verify）

结果行解析 `splitResultLines`：容忍 BOM / CRLF / 末尾换行。三层校验：

1. **总行数** = 清单 `linesTotal`，不符 → 全局拒绝（`globalError`，无任何章映射）；
2. **每章**：切片行数 = 清单 count，且空/非空模式与站点当前 `paragraphJp` 逐行一致（行错位检测）；
3. **每章源 sha1** 与导出时一致（源站更新/漂移 → 该章拒绝）。

附加统计：`疑似未翻` = 结果行 === 原文行且非空（LG 空译文回退原文的特性）——dry-run 报告先看这个数再提交。
通过章携带 `{glossaryId(站点当前), paragraphsZh}` 供提交；未过章 `paragraphsZh=null`。

**未过章分两型（2026-10-29 追加）**：`status:'mismatch'`（行数/空模式/源 sha1 对不上——内容问题，重拉也一样）与 `status:'fetch'`（**连接失败**：`HTTP 5xx|429` 或传输层耗尽后的 `fetch failed`/ECONNRESET/超时/代理错误）。判据见 `isRetryableFetchError`：凭据 `unauthorized` / 权限 `forbidden` / 4xx 一律不重试，其余连接类在校验阶段**只重拉失败章 2 轮**（`FETCH_RETRY_ROUNDS=2`，间隔 2s 递增；成功章不重拉）——仍失败才算 `fetch`。报告用 `mismatchCount` / `fetchFailed[]` / `fetchRounds` 分账，不再用「未过校验 = total - ok」把链路抖动算成译文错误；有 `fetch` 章时 run 记 `failed` 并提示「重跑即续传（已上传章不重复）」。

### 2.1 站点「下载原文」格式（mode=jp）自动对齐

站点简介页「下载原文」拿到的是另一种 txt：头部（书名/作者/标签/统计）→ `############` → 简介，之后每章 = **两个空行 + `# 标题`** + 1 结构空行 + 逐段正文，章块之间还有结构空行；卷/分组标题自身也占「`# 标题` + 空行」两行（它们没有章条目）。经 LinguaGacha 翻译后仍是同格式（LG 保行数），所以可以折回契约行数组：

> 上游 `11fbbb9f`（2026-10）起章标题前多了两个空行（`makeTxt.kt` 的 `writeTocItemTitle()` 首行 `write("\n\n")`）；旧版没有。我们两种都能对齐——定位不靠固定偏移，见下。

- **触发条件（保守，不误伤契约格式）**：结果行数 ≠ 清单 `linesTotal`，且文本里出现 `############` 或 `^# ` 标题行；满足才抓站点原文（`GET .../file?mode=jp&filename=jp.<novelId>.txt`，一次 2MB 级请求）；
- **对齐规则** `convertSiteFormat({zhLines, jpLines, manifest})`：从首个 `# ` 行起逐章定位——**块作用域前向扫描**：在「本标题行到下一个标题行」之间逐位置试切 `count` 行、用**逐章 sha1** 命中为止（命中位置反推标题偏移）。标题前空行数（0/1/2）、卷/分组标题块、首段本身是空段都能吸收；随后逐段比对空/非空模式。**任一章对不上即整体失败**（返回 `{ok:false, reason}`），绝不输出错位数据；
- **缺译标记章**（上游部分翻译时常见）：整章未译 → web 写成 `GPT翻译缺失。`/`百度|有道|Sakura翻译缺失。`（正文 0 行），丢章写成 `该章节缺失。`；文库写成一行 `// 该分段翻译缺失。`。这些章按清单 `count` 展开成等量空行（严格模式另记 `zhDrift`，否则后续章整体错位），提交侧判为「该章没有译文…跳过上传」——**不会污染已译章**；正文里正常出现的「…翻译缺失。」文本不会误判（整行 trim 后全等才命中）；
- **尾部新章（2026-10-27 追加，真实来路 n8024hk）**：译文下载后站点又连载 → 折叠空行版译文块数 < 原文块数。`convertSiteFormatLoose` 不再要求两侧块数相等：已译章照常对齐，译文耗尽后的清单章按「无译文」铺空行（verifyImport 判「该章没有译文…跳过上传」），返回 `truncated:true`；译文块数**多于**原文仍拒绝（中途错位）；
- **译者拆行章（2026-10-27 追加，`countMismatch:'skip'`）**：个别章译者把一行拆成两行/多写一行（非空行数差 ±N，无法自动归位——错一行则全章逐行错位）。默认仍整本拒绝；`alignLgResult`/`convertSiteFormatLoose` 传 `countMismatch:'skip'` 时这类章铺空行并标 `missing:true, countMismatch:true`（提交侧跳过），其余章照常导入。n8024hk 实测 241 章中 2 章拆行、4 章站点新章，235 章正常导入；
- **输出**：与 `export-src` 契约完全等价的「一行一段」行数组（内存，不落盘），交给同一套三层校验与提交路径；
- **失败语义**：抓原文是 2MB 级请求，代理链路抖动时容易整场失败 → `alignLgResult` 按轮次重试（默认 3 轮 + 轮间歇），全轮失败把原因放进 `alignError`：runner 抛「…（站点格式自动对齐失败：fetch failed——代理链路抖动时稍后重跑）」、`/lg/verify` 回 `convertError` 由面板显示，而不是只报「行数不符」；
- **Callers 一致**：`/lg/verify`、`lg-import` runner、CLI `import-lg`、Agent `import_lg_result` 共用 `alignLgResult`；契约格式路径**零额外请求**；
- **清单归属**：`manifest.book.key` 与当前项目不一致时直接拒绝（防串项目）；
- **文库不适用**：站点对文库**禁用 `mode=jp`**（服务端直接抛「文库小说不允许日语下载」）、下载是**逐卷**端点 `/api/wenku/{id}/file/{volumeId}`（无整本），且文库导出无标题无头部、章序为 `sorted()`（toc 是未排序的）——与 web 的块结构不同构。因此文库命中站点格式时**不发请求**，直接报错提示改用本工具「导出原文」的契约格式 txt（该提示同时出现在 `verifyImport` 的行数不符报告里）。文库的导入路径就是契约格式；
- 离线转换 / 逐章诊断：`node tools/.lg-import-sitefmt.mjs --book <key> --zh <LG译文.txt> --manifest <清单.json> [--jp 快照] [--out 结果] [--report 诊断.json]`（与 daemon 同一内核）。

### 2.2 LinguaGacha 工程 `.lg` 直接导入（2026-11 追加）

用户手里常常只有 LG 的**工程库**（`.lg`），没有导出 txt。`.lg` 是 SQLite：`items(id, data)` 一行一条（`data = {src, dst, name_src, name_dst, file_path, status, row, …}`），`meta(key, value)` 存工程级信息。`daemon/lg-project.mjs` 只读打开上传的副本（绝不碰用户的工程），把它折成与 `export-src` 等价的契约行数组：

- **行序**：按 `data.row` 排序还原（`row` 是 LG 的行号；`id` 是自增主键，两者同序但以 `row` 为准）；
- **译文取值（照抄 LG 自己的导出语义，别自创）**：`PROCESSED` → `dst`（**空串是译者有意留空，不回退**）；`DUPLICATED`（同文重复）→ 同组（`file_path` + `src` + 可见 `name_src`）**首个 `PROCESSED`** 的 `dst`；其余状态（`NONE` / `ERROR` / `EXCLUDED` / `RULE_SKIPPED` / `LANGUAGE_SKIPPED` …）→ **回退 `src`**。回退而不是填空，是为了让「逐段空/非空模式」与 LG 写出 txt 时完全一致（LG 的 `effective_dst()` 就是空译文回退原文）；`DUPLICATED` 找不到锚点也回退 `src`，不发明译文；
- **来源核对**：`meta.remote_source`（本工具推给 LG 的 `{origin, kind, provider_id, novel_id, url, title, chapter_count}`）归一成 `web:<provider>/<novel>` / `wenku:<id>`；与当前项目 `book.key` 不一致 → `lg_book_mismatch`（防串项目）；没有该键 → 只警告「来源无法核对」，仍可导入；**同一本书发多个站点**（kakuyomu 原站 / novelup 转载）时显式 `allowBookMismatch:true`（GUI 勾选「允许工程来源与当前项目不一致」）：来源核对降级为警告 + `diagnostics.remoteMismatch`，且缓存键带 `-allow`（未勾选不会命中放行版本）；
- **对齐基准**：工程 `src` 就是站点 `mode=jp` 整本导出的镜像 → **优先拿它当 jpLines（零额外请求）**；对不上（站点后来加更/改文）再抓站点当前导出（`fetchSiteExportLines`）。同项目两条路都先试严格 sha1、再试折叠空行块序；
- **跨项目对齐只能用内容匹配**：`allowBookMismatch` 时禁用「折叠空行块序」（它按块下标取译文，只对同一站点的导出结构成立；目标站多一个卷/分组标题块就会整体错位一章）。严格 sha1 失败后走 `alignLgByContent`：整章原文去掉空白后相等 → 直接配对；转载副本的零星修订 → 同一单调游标附近按 Dice 相似度 ≥ `LG_CONTENT_MATCH_FLOOR`（0.90）兜底，且非空行数必须一致；配不上/行数不等 → 该章铺空并 `missing`（提交侧跳过），诊断记 `contentMatched` / `contentFuzzy` / `contentSkipped`；
- **整章未译必须清空**：LG 里没翻的章会因状态回退而「逐行等于原文」。若整章非空行全部与站点原文逐行相同 → 清空该章并标 `missing`（提交侧跳过），否则 `verifyImport` 只会计入「疑似未翻」而照常 PUT，把日文原文覆盖到站点中文译文上；
- **回读基准（重建清单）**：同一份 `chapter-task` 响应里顺带保留站点现有译文（`collectChapters` 的 `wantZh`，站点字段是 `oldParagraphZh`）——有译文的章用本地行；没译文但有站点旧译的章用站点旧译；**站点也没译过**（`mode=zh` 导出只写一行 `Gpt翻译缺失。`）则补单行 `GPT翻译缺失。` 并把清单 `count` 重建为 1（与 `buildEpubReadbackManifest` 同一处理），否则「本地空 vs 站点标记」会把这章误报成不一致；`verifySubmitted` 比较时把 `Gpt`/`GPT`、`Sakura`/`sakura` 归一（不同译者标记仍如实报不一致）；
- **缓存**：准备结果（契约 txt / manifest / 回读 txt）落 `uploads/.lg-prep-<book>-<sha>.v1.*`，键含 `LG_PREP_CACHE_VERSION`（现 `v1`）；改对齐规则/回退语义必须 bump，否则同 sha 一直命中旧契约；
- **上传**：`POST /lg/upload?raw=1`（`application/octet-stream` 流式直传，上限 512MB；GUI 不再 base64 几十 MB）——base64 字段仍兼容；
- **WAL**：只上传主库。LG 未正常关闭时最近数据可能还在 `-wal` 里，先在 LG 里关掉/切走工程再传；
- **真机对照（`web:novelup/708130486`，2026-11）**：`items 11637 / PROCESSED 7545 / DUPLICATED 复用 171 / 回退原文 10 / 空 src 3911`；站点当前 138 章 / 10782 行；工程自带原文与站点已不同步（`remote.chapter_count 139`）→ 回落到「站点当前原文 + 折叠空行块序」，`alignMode:'loose'`、`alignedChapters 138`、`okCount 136`；未过 2 章 = 缺译标记章 + 工程无该章译文（尾部截断），提交时跳过。真机提交 **136/136 成功（0 失败）**，`import-state doneCount 136`；随后回读 **138/138 一致**（`readbackMarkers:2`，跳过章以「翻译缺失」单行标记对齐；`sync:false` 抽查第 1/70/136 章逐行一致，第 137/138 章站点译文仍为空、未被覆盖）。
- **真机对照（`web:kakuyomu/16817330667252358272`，同书 kakuyomu 原站）**：工程来源是 `web:novelup/708130486`，勾选放行 → `alignMode:'content'`、`remoteMismatch:true`；站点 138 章 / 10761 行，`contentMatched 136`（119 章忽略空白整章相等 + 17 章 Dice ≥0.979 且行数一致）/ `contentSkipped 2`（第 136/137 話 らぶ・ファントム（８）（９），工程里没有对应内容）。校验 **136/138**，提交 **136/136 成功（0 失败）**，回读 **138/138 一致**（`readbackMarkers:2`）；`sync:false` 抽查第 1/15/53/70/120/136 章（含 3 个相似度配对章）逐行一致，跳过 2 章站点译文仍为空、未被覆盖。

## 3. 提交（import-lg --apply / /run job=lg-import / import_lg_result）

- 逐章 `uploadChapter`（spec 契约：`{glossaryId, paragraphsZh, sakuraVersion:'0.9'}`，段落数严格一致）→ 站点与 daemon 均视为「GPT 工作区已译」；
- `limit N` 限量；失败章记录并继续；`mismatch`/`fetch`（内容不符 / 连接失败）章跳过上传；**连接类失败在提交阶段再兜 1 轮**（只重传失败章，`PUT chapter` 幂等，仍失败进 `fetchFailed` 提示重跑续传）；
- **GUI 路径**：`/lg/export` → 用户在 LG 翻完 → 面板上传结果 txt（`/lg/upload`：≤20MB、扩展名 txt/json/md、文件名消毒 → `uploads/`）→ `/lg/verify` 渲染逐章报告 → 「提交通过章」入队 `lg-import`；
- 队列 runner（`createLgImportRunner`）：读文件 → 校验（复检）→ 逐章提交（进度经 job-queue `progress` 通道：verify → 提交中 x/y（失败继续）→ done 摘要）→ run 记录落库；
- 单队列与翻译互斥；文件路径白名单：`exports/` 与 `uploads/` 之下（防任意文件读）。

## 4. Agent 工具

- `export_lg_source({book, out?})` 自动执行（写 `exports/`，返回路径与行数）；
- `import_lg_result({book, txtPath, manifestPath, apply, limit})` **需审批**：preview = 完整校验报告（不下发译文全文），execute = 校验 + 逐章提交。

## 5. 边界

- 前提是「LG 不增删行」；任何行数/空行模式/漂移都会被三层校验拦下，**宁可拒绝不错位**；
- 上传的副本保留在 `uploads/` 供复核（手动清）；`exports/` 同名导出覆盖；
- 章节译文提交只走本规格或翻译管线（spec-06 关联），工作区 CodeAct 不做章节写。

## 6. 验证对照

- 纯函数 `lg-align-test.mjs` 63 例（导出行映射、清单结构、解析容忍、全对齐、疑似未翻、三类拒绝、漂移、章失败 + 站点格式 20+ 例：识别/头部与卷标题不误伤/空行模式拒绝/sha1 漂移拒绝/行数符零请求/不像站点格式不转换/清单串项目 fatal/新旧两种标题前空行/缺译标记章展开且后续章不错位/非标记「翻译缺失」文本不误判/标记章跳过上传/提交回读双侧剥离标记/文库站点导出明确报错且 0 请求/文库行数提示/权限类 401 不当中止/整行标记后瞻不误判/文库命中站点格式短路（0 请求）/回读双侧标记不同如实报不一致/**缺译标记大小写（站点 `Gpt` / 本地 `GPT`）仍算一致**/尾部新章对齐（truncated）/清单内尾部缺章铺空行/译者拆行 countMismatch:skip/collectChapters 5xx 分轮重拉且 401 不重试）；
- 纯函数 `lg-project-test.mjs` 22 例（`.lg` SQLite 行序/状态回退/DUPLICATED 锚点/坏 JSON/非 SQLite/缺表/上限、`parseRemoteSource`、来源不一致拒绝、无 remote 警告、工程原文严格对齐、卷标题块、尾部截断回落站点原文、整章未译清空、回读基准补站点旧译、**站点也无译文时回读补缺失标记并重建清单（verifySubmitted 3/3）**、**跨项目放行后按整章内容对齐（忽略空白 / 相似度兜底 / 段落数不等跳过 / 整章仍是工程原文时清空跳过）**）；
- daemon-test「LG 导入」12 例（端点/上传白名单/校验/队列全流程/进度断言 + 站点格式两例：`/lg/verify` 自动对齐 3/3、`/run lg-import` 站点格式全量提交且 `stats.converted=true` + `.lg` 三例：`?raw=1` 直传落盘/非包扩展名拒绝、`/lg/verify` 解析工程对齐 3/3 与缓存命中/清单参数与坏库/串项目拒绝、`/run lg-import` 契约文件提交 3 章 + 回读 3/3）；
- 浏览器 e2e `tools/.e2e-lg-gui.js`：mock 车道一把跑完（契约格式 + 站点格式自动对齐两段，51 项断言）；真机车道用 `window.__LG_GUI_TEST` 分阶段（`export/open/verify-start/verify/apply/await`）+ `node tools/cdp.mjs setfiles "<选择器>" <真实 txt>` 塞盘上文件，长流程不受单条 CDP 命令超时限制。**同书重复跑会全章「断点跳过」**（上传 0 / 跳过 N），`uploaded + skipped = 应提交章数` 仍成立，但「面板摘要显示上传 N」那类断言要换一本新 novelId 再跑。
