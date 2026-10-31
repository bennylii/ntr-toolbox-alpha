# 上游同步记录（auto-novel 站点源码）

本文件记录**我们与上游站点源码 auto-novel 的对齐基线**：每次同步在这里钉一个 commit + 日期 + 核对结论，避免"上游又更新了"变成考古。

> 与 LinguaGacha 的关系：LG 侧 pin 在 `README.md` / `AGENTS.md`（`MANUAL_BUILD_v0.125.0`，spec-06..10 逐条引用文件行号）。本文件是 auto-novel 侧的对应物。

## 基线

| 项 | 值 |
|---|---|
| 上游仓库 | `https://github.com/auto-novel/auto-novel`（本地 clone `C:\Users\bennyli\auto-novel`，`upstream` 远端） |
| 本次核对 commit | **`ef1deeeb`**（`fix(web): 修复登录恢复后分级筛选未更新`；**站点已部署**——`https://n.novelia.cc/assets/chunk-BQ4pSZTu.js` 里 `gitCommit:ef1deeeb2c62bd2bf63d37772f4e87368a9eaa70`） |
| 抓取日期 | 2026-10-30（`git fetch upstream --prune`，走 6789 代理） |
| 上一次核对 | `1975630d`（2026-10-25） |
| 增量 | 33 个提交；**`server/src` 整目录零 diff**，`web/src/{api,model,stores,webKit.ts}` 零 diff；变化集中在 `web/src/pages/workspace/**`（工作区整体重写）与 web-kit pin |
| 核对方式 | `git show upstream/main:<path>` 读内容，**不 merge、不改上游工作树**；`@novelia/web-kit` 按 pin 取 codeload tarball 比对源码（`c477d4e4` → `9c479ae7`，解包在 `%TEMP%\wk-pag\`） |
| 本轮处置 | **一处 user.js 功能增强**（工作区任务卡改双结构识别，见下节 ①）；daemon 代码零改动；文档/测试同步 |

## 权威文件清单（站点契约的源头）

| 面 | 文件 |
|---|---|
| HTTP 端点 | `web/src/api/{client,WebNovelApi,WenkuNovelApi}.ts`；服务端 `server/src/main/kotlin/api/Route*.kt` |
| 导出文本格式 | `server/src/main/kotlin/infra/web/repository/makeTxt.kt`、`infra/wenku/repository/WenkuNovelVolumeRepository.kt` |
| 工作区/任务数据 | `web/src/model/Translator.ts`、`web/src/stores/{key,useWorkspaceStore,workspaceJob}.ts`、`web/src/pages/workspace/{WorkspaceView.vue,useWorkspaceRuntime.ts,task/**,worker/**}` |
| 术语表 | `web/src/model/Glossary.ts`、`web/src/components/NovelGlossaryEditor.vue`、服务端 `Route*Novel.kt` 的 `glossary` 路由 |
| 认证 | `web/src/webKit.ts` + 外部包 `@novelia/web-kit`（独立仓库 `auto-novel/web-kit`，仓库根即包根，源码在 `src/`；按 `web/package.json` 的 pin 取 `https://codeload.github.com/auto-novel/web-kit/tar.gz/<sha>` 解包读 `src/auth/session.ts`） |

## 2026-10-30 核对结论（增量 33 提交，工作区前端整体重写，daemon 零改动）

> 线上已部署 `ef1deeeb`。**契约面（5 条 HTTP / 上传 body / 导出格式 / 术语表 PUT / 401 分流 / 工作区存储键与形状 / 会话键）全部未变**；破坏点全在**工作区页面的 DOM**：naive-ui 结构被换成自绘任务卡。

### ① 【中·已修】工作区页面重写：naive-ui 结构 → `.task-item` 自绘卡

- 证据：新增 `web/src/pages/workspace/{WorkspaceView.vue,useWorkspaceRuntime.ts}` + `task/{TaskSection,TaskCard,TaskProgress,ChapterGrid,ChapterPreviewDialog,TaskLink}.vue` + `worker/{WorkerSection,WorkerCard}.vue`，`/workspace/gpt-pipeline` 与 `/workspace/sakura-pipeline` 都改用它；旧 `SakuraWorkspace.vue` 移到 `legacy/`（路由 `/workspace/sakura` 保留但标「待废弃」）。新页**不再引入 naive-ui 的 `n-list`/`n-thing`**：任务卡是 `<div class="task-item">`，动作按钮是 `WorkspaceActionButton`（`icon-only` 时**文案只在 `aria-label` 上**，`textContent` 为空），进度是 `role="progressbar" aria-label="章节翻译进度"`（`aria-valuenow`/`aria-valuemax`/`aria-valuetext`）。
- 后果：user.js 里三处 DOM 依赖在新页失配——「自动重试」的 `.n-list-item` + `.n-thing-main__description`「未完成」判定与「重试未完成任务」按钮、「置顶重试任务」的 `.n-thing-header__extra`、WorkareaCheck 的 `workspace-items` 检查；「启动翻译器」的 `.n-list-item` 无效启动过滤也降级为不过滤。另外新页**不再渲染 records（`uncompletedJobs`）区块**，「未完成」这个概念在 UI 上已不存在。
- 按钮文案改名：`重试未完成任务` → **`重试失败`**（仅 `hasFailedTasks` 时出现，一次重试全部失败章节，不再需要按条数连点）；新增 `清理已完成`、`更多任务操作`（下拉 `清空队列`）、`全部启动/全部停止`、`试译`。
- ✅ 处置：user.js 新增 `TaskUtils.workspaceFlavor()` / `workspaceJobState()` / `workspaceUnfinishedCount()` / `findWorkspaceRetryButton()`，`clickTaskMoveToTop` 与「启动翻译器」过滤、SiteCheck 都改成**双结构**：
  - `workspaceFlavor()`：有 `.task-item` → `pipeline`（新）；有 `.n-list-item` → `legacy`（老）；都没有 → `none`。
  - `workspaceUnfinishedCount()`：`legacy` 仍按 `.n-thing-main__description` 含「未完成」计数；`pipeline` 按任务卡进度条 `aria-valuenow < aria-valuemax` 计数（卡片未渲染时回落 localStorage `jobs` 的 `finishAt`）。
  - `findWorkspaceRetryButton()`：先找「重试未完成任务」（legacy），再找 `[aria-label="重试失败"]`——**优先取不在 `.task-item` 里的那个**（区段级批量按钮，一次点击覆盖全部失败任务；卡内同名按钮是单任务级）。
  - 点法：`pipeline` 每轮只点 1 下（批量语义），`legacy` 保持按未完成条目数连点（旧语义不变）。
  - 置顶：新页认 `.task-item [aria-label="移至队首"]`，旧页仍是 `.n-thing-header__extra` 第一个按钮，语义一致（从最后一个往前数）。
  - SiteCheck `workspace-items`：新结构检查 `.task-item` 里有没有 `[aria-label="章节翻译进度"]`，旧结构检查 `.n-thing-main__description`，两者各自给 ok/warn。
- 测试：`.e2e-auto-retry.js` 17→**21**（新增「新结构」段：`.task-item` + 进度条 + 区段级「重试失败」只点 1 下、置顶按未完成数点、无失败按钮时不推进计数但重启仍触发、`aria-label="停止"` 也抑制 retry）、`.e2e-sitecheck.js` 36→**38**（新结构有/无进度条各一项）、`.e2e-translator-mgmt.js` 21→**23**（`.task-item` 卡片的无效启动跳过）。

### ② 【核对通过】契约面零 diff，daemon 无需改

- 证据：`git diff --stat 1975630d..upstream/main -- server/src web/src/api web/src/model web/src/stores web/src/webKit.ts` **输出为空**（`server/src` 整目录、`web/src/api/{client,WebNovelApi,WenkuNovelApi}.ts`、`model/{Translator,Glossary}.ts`、`stores/{key,useWorkspaceStore,workspaceJob}.ts`、`webKit.ts` 全 same）。
- 覆盖含义：5 条契约（translate-v2 / chapter-task / 章节上传 / `/file` 导出 / 术语表 PUT）、上传 body `{glossaryId, paragraphsZh, sakuraVersion}`、`makeTxt.kt` 导出格式、401 分流判据、工作区存储键（`workspace-gpt` / `workspace-gpt-pipeline` / `workspace-sakura`）、`TranslateJob` 形状（`task/description/createAt/finishAt/progress{finished,error,total}`）、`uncompletedJobs`（`useWorkspaceStore.ts` 注释写明「为了兼容性」仍保留）**全部未变**。
- 详情页统计文案 `WebTranslate.vue:157` 仍是「总计 / 有道 / GPT / Sakura」（无百度），与现有可选组 `statsRe` 一致。

### ③ 【核对通过】web-kit pin `c477d4e4` → `9c479ae7`，会话键/形状未变

- 证据：按 codeload tarball 比对两个 pin 的 `src/`：`auth/session.ts` **逐字零 diff**（`SESSION_STORAGE_KEY='web-kit:session:v1'`、`StoredSession={token,adminMode}`）、`src/api/*` 零 diff；唯一改动是 `auth/whoami.ts` 把 `roleLabels` 改成 `Object.freeze`（内部重构）。
- 我们：`readSiteToken()` / `SITE_SESSION_SOURCES` 三键回落链**不动**。

### ④ 【记录】列表页：条目容器未变，分页仍是 XPagination

- `NovelListWeb.vue` 零 diff（`n-list-item` 仍在）；`WebNovelList.vue` 换用 `XEmpty/XError/XPagination/XSeparator`、列表容器加 `role="region" aria-label="网络小说列表"`，分页上下各一处，翻页加载期用 `(previous)` 保留旧 `pageCount` 不卸载。
- 我们：`SitePagination`（先 `.n-pagination` 再 `nav[aria-label="分页"]`）与半年前的加固继续命中——`PaginationRoot → nav[aria-label="分页"]`（`rootAttrs()` 透传，`reservedAttrs` 不含该属性）、上一页/下一页是 `XButton`（文案在 `<span class="hidden sm:inline">` 里，`textContent` 仍含中文；新 pin 还补了中文 `aria-label`）、禁用是原生 `disabled`。**无需改代码**。
- 注意新 pin 的 `XButton` 语义微调：`loading-auto` 期间 `disabled` + `aria-busy`、`onClick` 被 `await`；`icon-size` 加载态不渲染文本。按 `textContent` 找按钮时优先 `aria-label` 兜底（本轮新增的选择器都已改用 `aria-label`）。

### ⑤ 【记录】`packages/` 变化：无影响（crawler 有收益）

- `packages/translator`：只有 `translation_pipeline.ts`（`highWaterMark:'auto'`）、`segment/segment_queue.ts`（`setHighWaterMark`）、`types.ts`（接口加方法）——daemon 自建管线，**无关**；`package.json` 未变。
- `packages/crawler`：只有 `src/web/alphapolis.ts` 增加 `isPublic === false` 过滤（锁定话跳过、不阻断后续免费话）+ fixture/测试。daemon 动态加载该包，属**收益**；本仓库不复制其源码。**2026-10-30 已在本机生效**：本地 clone 快进 `1975630d → ef1deeeb`（`--ff-only`，本地 `CONTRIBUTING.md`/`README.md` 改动与未跟踪文件均无冲突、原样保留），并用包内 `rslib build` 重建 `dist/`——daemon 加载的是 `dist/index.js` 而非 `src/`，**只 pull 不 build 不生效**（当时 dist 还是 2026-10-20 的旧产物）。`crawler-test` 12/0、包内 `alphapolis.test.ts` 6 passed/2 skipped。

### ⑥ 【记录】路由与「/workspace/toolbox」

- `/workspace` → `/workspace/sakura-pipeline`；`/workspace/gpt` → `/workspace/gpt-pipeline`（均未变）；`/workspace/sakura` 指 `legacy/SakuraWorkspace.vue`（待废弃）；`/workspace/toolbox` 路径不变但标题改「处理」、组件换 `pages/toolbox/process/ProcessView.vue` —— user.js 与 daemon **均未引用**该路径。

### ⑦ 版本与验证

- 版本 bump 见 `CHANGELOG.md`；`node tools/.gen-dev.mjs` 已重建。
- 回归：`.e2e-auto-retry` 21/21、`.e2e-sitecheck` 38/38、`.e2e-translator-mgmt` 23/23、`.e2e-fill-paginate` 24/24、`.e2e-storage-utils` 8/8、`.e2e-collect-tasks` 16/16、`.e2e-workspace-backup` 53/53、`.e2e-daemon-sync` 52/52（需先起 7343 stub）、`.e2e-panel-basics` 30/30、`engine-test` 98/0。
- **真机只读验证（2026-10-30，9333 测试 profile，dev 构建 sha256 与 TM 存储一致 `dffd0d4f…`）**：
  - `/workspace/gpt-pipeline`（线上 `ef1deeeb`）：面板显示 `v0.8.0-alpha.16`；当前账号队列为空（`workspace-gpt.jobs = []`），页面无 `.task-item`，SiteCheck `workspace-items` 报 `info`「没看到任务条目」——符合预期（不算变动）。
  - 线上 chunk 核对（`chunk-BQ4pSZTu.js`，即部署产物）：`task-item`、`章节翻译进度`、`重试失败`、`移至队首` **字符串全部在位**，`n-thing-main__description` 不在（新页已不引用）→ 本轮新增选择器在线上确实命中。
  - `/workspace/sakura`（legacy）：`.n-list-item` = 3（翻译器）、`.n-thing-main__description` 均在、`重试未完成任务` 按钮在位 → legacy 分支未被误伤；SiteCheck 无 warn。
  - 未做：真机造真实任务来点「重试失败」/「移至队首」属**写操作**（会把任务真排进站点队列），按规矩只做只读核对；这两条路径由 `.e2e-auto-retry.js` 的 J 段（mock 页面渲染同结构）覆盖。


## 2026-10-25 核对结论（增量 18 提交，两处 user.js 兼容修复，daemon 零改动）

> 线上已部署 `1975630d`。契约面零变化；两处破坏都在**站点前端 DOM**：列表分页组件整体替换（新结构已上线）、详情页统计文案其实早在 2026-05 就没了「百度」段（存量断裂，本轮一并修）。

### ① 【核对通过】契约面零变化，daemon 无需改

- 证据：`git diff --stat 4f3f8e43..upstream/main -- web/src/api web/src/stores web/src/domain web/src/model server/src packages/translator web/src/router.ts web/src/webKit.ts` 只命中 `api/CommentApi.ts`（import 改自 web-kit）、`api/commentSubject.ts`（新文件，评论 subject key 内联）、`router.ts`（仅 scrollBehavior 换 `restoreScrollPosition`，**路由表零变化**）、`webKit.ts`（仅 repository url 改引 config）。`server/src` 与 `packages/` 整目录零 diff。
- 含义：站点 5 条契约、工作区存储键、`TranslateTaskDescriptor`、GPT `#编号` 协议、Sakura 分段/上下文、`page` 查询参数（`onUpdatePage` 仍写 `router.query.page`，`web/src/pages/list/option.ts` 零 diff）全部未变。
- auth 服务端点复核（web-kit `src/create.ts`）：`POST {auth}/api/v1/auth/login`（json `{username,password,app}`，text 响应）与 `POST {auth}/api/v1/auth/refresh?app=n`（`credentials:'include'`，浏览器自动带 HttpOnly refresh-token cookie）与 `daemon/auth-session.mjs` 的实现逐项一致。

### ② 【核对通过】web-kit 搬进独立仓库，会话键/形状未变

- 证据：pin 从 `github:auto-novel/auth#68abcb37&path:packages/web-kit` 换成 `github:auto-novel/web-kit#c477d4e`（仓库根即包根）。按 codeload tarball 逐行核对 `src/auth/session.ts`：`SESSION_STORAGE_KEY='web-kit:session:v1'`、`StoredSession={token,adminMode}` **均未变**；新增的是读取侧校验（token 必须是可解析 JWT 且未过期，否则存储层删键；`adminMode` 仅 admin 角色保留）与 15min 定时刷新——我们只读 `token`，无影响。
- `src/api/client.ts` 的 `Authorization: Bearer` 注入不变（无 token 不加头）；401 只在响应带 `WWW-Authenticate: Bearer error="invalid_token"` 时刷新重试一次，与我们 daemon 侧的 401 分流判据同源。
- 我们：`SITE_SESSION_SOURCES` 三键回落链**不动**。

### ③ 【高·已修】列表分页 DOM 整体替换：CPage(naive-ui) → web-kit XPagination

- 证据：`fc933a18 refactor(web): 分页改用 web-kit 组件` 删除 `CPage.vue`（内部即 `n-pagination`），`/novel` 搜索列表（`WebNovelList.vue`，正是我们「填充术语表·自动翻页」跑的页面）改为 `<XPagination>`。新 DOM（web-kit `src/ui/pagination/XPagination.vue`，reka-ui）：根 `<nav aria-label="分页">`，上一页/下一页是**原生 `<button>`（文案即「上一页/下一页」，aria-label 是英文 Previous/Next Page）**，禁用态是**原生 `disabled` 属性**，当前页靠 `data-selected`/`aria-current`——**没有任何 `.n-pagination` 类名**。评论区回复分页（`CommentThread.vue`）仍是 `n-pagination`。
- 后果：旧选择器（`.n-pagination` + `.n-pagination-item--button` + `--disabled` class）在 `/novel` 列表页**全部失配** → 自动翻页找不到下一页（只填第一页）、SiteCheck 分页检查误报。
- ✅ 处置：user.js 模块作用域新增共享 `SitePagination`（`findRoot`/`findNextButton`/`isDisabled`，**先认旧 `.n-pagination` 再认新 `nav[aria-label="分页"]`**，两种都保留——评论区还是旧结构）；「填充术语表」与「站点自检·列表页分页结构」（检查改为报命中结构 + 「下一页」按钮在位）同走它。测试：`.e2e-fill-paginate.js` 21→**24**（XPagination 三页翻完/末页原生 disabled 停/单页不翻）、`.e2e-sitecheck.js` 33→**36**（XPagination ok 报新结构、缺下一页 warn）；探针 `.probe-real-fill-recon.js` 改双结构识别。

### ④ 【中·存量断裂·已修】详情页统计文案 2026-05 起就没有「百度」段

- 证据：上游 `d5f259b2 feat(web): 移除百度翻译入口`（**2026-05-13**，早于我们历次核对基线）把 `WebTranslate.vue`/`WenkuVolume.vue` 的统计文案从「总计 / 百度 / 有道 / GPT / Sakura」改成「总计 / 有道 / GPT / Sakura」，并删除 `BaiduApi.ts`/`TranslatorBaidu.ts`。我们的 `statsRe` 硬要求「百度」段 → **线上五个月来一直不匹配**：排队Sakura v2（站点目标）抛「无法找到统计信息」、排队GPT v2（Daemon 目标）静默回落整本全区间。
- ✅ 处置：两处 `statsRe` 的「百度」段改为**可选组** `/总计 (\d+)(?: \/ 百度 (\d+))? \/ 有道 (\d+) \/ GPT (\d+) \/ Sakura (\d+)/`——可选组下 `matched[1]`=total、`matched[4]`=GPT、`matched[5]`=Sakura 的索引两种格式下不变，其余逻辑零改动。测试：`.e2e-daemon-queue-add.js` 45→**47**（无百度与有百度解析等价、统计值确实驱动分段而非整本回落）。

### ⑤ 【记录】与本项目无关 / 无影响的改动

- 详情页/阅读器**骨架屏**（`NovelDetailSkeleton` 等新组件）：加载期统计 span 本就不存在（异步加载一直如此）、`index.html` 的 `<title>轻小说机翻机器人</title>` 与判载依据未变；文库详情页仅加评论区公告 alert、封面占位换 CDN webp。
- 简介折叠重写（`WebNovelIntroduction.vue`）：我们不读简介。
- 文库排队按钮/「常规·过期·重翻」：`WenkuVolume.vue`/`TranslateOptions.vue` 零 diff，`clickButtons` 契约不变。
- 列表条目容器 `n-list-item`（`NovelListWeb.vue` 零 diff）、`XAsyncContent` 包裹、评论区迁移 web-kit、banner/后台/骨架屏测试、`siteUrls` 配置抽取（auth URL 未动）——均无影响。

### ⑥ 版本与验证

- user.js 与 daemon `version.mjs` 对齐 `v0.8.0-alpha.11`（alpha.9/alpha.10 已被同期 daemon 修复占用；daemon 本轮无代码改动，仅版本号）；`node tools/.gen-dev.mjs` 已重建。
- 回归：`.e2e-fill-paginate` 24/24、`.e2e-sitecheck` 36/36、`.e2e-daemon-queue-add` 47/47、`.e2e-collect-tasks` 16/16、`.e2e-daemon-sync` 52/52、`engine-test` 98/0、`daemon-test` 见 CHANGELOG（含 alpha.10 新用例）。
- 真机只读验证：测试 profile 装构建后线上 `/novel` 列表跑 `.probe-real-fill-recon.js`（报 `pagination.flavor=XPagination`、双结构点得到「下一页」），详情页验证无百度统计解析与 SiteCheck 全绿。

## 2026-10-21 核对结论（增量 9 提交，**无需改动本项目**）

> 站点已部署到 `4f3f8e43`；刚做完的只读真机验证（spec-14 §9.1）就跑在这个版本上。结论：契约面零变化，唯一沾边的 web-kit 升级经源码核对也不影响我们。

### ① 【核对通过】契约面零变化

- 证据：`git diff --stat fd90b2d4..upstream/main -- web/src/api web/src/stores web/src/domain web/src/model server/src packages/translator web/src/router.ts web/src/webKit.ts` **输出为空**。
- 覆盖含义：站点 5 条契约（translate-v2 / chapter-task / 章节上传 / `/file` 导出 / 术语表 PUT）、认证三键回落链、工作区存储键（`workspace-gpt` / `workspace-gpt-pipeline` / `workspace-sakura`）、任务串 `TranslateTaskDescriptor`、GPT `#编号` 协议、Sakura 分段/上下文实现，全部未变。
- 我们：新移植的串行工作区（spec-14）不受影响，**无需改代码**。

### ② 【记录】`@novelia/web-kit` pin 变更（上次 401 的同款风险点，逐行核对通过）

- 证据：`4f3f8e43 chore(web): 升级 web-kit` 把 pin 从 `auto-novel/auth#3da4894f` 换到 `#68abcb37`（`web/package.json` 与 `pnpm-lock.yaml`）。按 codeload tarball 逐文件 diff 两个 pin 的 `packages/web-kit/src`：
  - `auth/session.ts`：`SESSION_STORAGE_KEY = 'web-kit:session:v1'` **未变**；`StoredSession = { token, adminMode }` **未变**；`validate()` 的「过期令牌按无效值处理、由存储层删除」也未变（这条我们早已按「站点会清掉失效会话」设计，见 §「遗留风险」）。
  - 差异只有内部重构：`createAuthSession(options)` → `createAuthSession(requests)`（登录请求并入）、用户快照从 `shallowRef` 改为 `computed` 派生、新增 `watch(stored)` 使跨标签页变更作废在途刷新。
  - `api/client.ts`：`createAuthAwareApiClientInner` → `withAuth`（改名），`Authorization: Bearer` 逻辑不变；`api/requests.ts` 相应少传一个参数；`auth/login.ts` 合并进 `session.ts`。
- 我们：`SITE_SESSION_SOURCES` / `readSiteToken()`（`web-kit:session:v1` → `auth-v2` → `auth.profile.token`）**无需改动**。
- 真机交叉验证：页面底部 `Commit 4f3f8e`，测试 profile 的 localStorage 命中 `web-kit:session:v1`，该 token 调 translate-v2 / chapter-task 均 200，工作区快照同步正常。

### ③ 【记录】与本项目无关的改动

- 论坛评论交互/样式/权限与封禁弹窗（`components/comment/**`、`commentPermissions.ts`、`useComment.ts`，新增两个 vitest）、Markdown 编辑器换成共享组件（`markdown.ts` 抽公共逻辑）、文库封面链接增加图片扩展名校验（`WenkuNovelEdit.vue` + `RegexUtil.isImageUrl`）、`WebNovel.vue` 的 `computedAsync` 补第二参数、样式 token 化、`apps/admin` 与 forum-api 依赖升级。
- 我们不读写评论/封面包/后台管理接口，**无影响**。

## 2026-10-20 核对结论

> 本轮契约面无破坏性变化；真正影响我们的是**旧 GPT 工作区被上游删除**。① ② 已实施，③–⑦ 记录/护栏，⑧ 是逐项确认「未变」。

### ① 【高】旧 GPT 工作区删除：路由重定向 + worker 仓退役

- 证据：
  - `8e724719 refactor(web): 移除旧版GPT工作区及专属组件` 删除 `web/src/pages/workspace/GptWorkspace.vue`、`components/GptWorkerModal.vue`；`77404b8b` 同时删除 `Interactive.vue`（交互翻译）。
  - `web/src/router.ts`：`/workspace` 默认重定向从 `/workspace/sakura` 改成 **`/workspace/sakura-pipeline`**；`/workspace/gpt` 不再有组件，改成 **`redirect: '/workspace/gpt-pipeline'`**；`/workspace/sakura` 保留但标题标「待废弃」；页面标题里的「BETA」后缀全部去掉。
  - `GptPipelineWorkspace.vue:41-45` 的存储归属未变：`workerStore = useWorkspaceStore(isSakura ? 'sakura' : 'gpt-pipeline')`，`jobStore = useWorkspaceStore(props.translatorId)` → **GPT workers 只在 `workspace-gpt-pipeline`，jobs 仍与 `workspace-gpt` 共用**；Sakura pipeline 两个仓都是 `workspace-sakura`。`web/src/stores/key.ts` 未改。
- 后果：普通链路若继续合并读 `workspace-gpt.workers`，会把**上游已不再展示、也不会再更新**的死数据当成可用翻译器；旧的「复制翻译器到 BETA 工作区」「工作区翻译器自动同步」两个模块也失去了存在意义（旧工作区页面已没有入口）。
- ✅ 处置：
  - **普通读取只认 pipeline**：`readWorkspaceGptWorkers()` 只读 `workspace-gpt-pipeline`（按 id 去重、丢弃缺 id/endpoint 的条目）；翻译器下拉、术语提取、Daemon 凭据推送、站点自检全部走它。
  - **删掉两个同步模块**：`复制翻译器到BETA工作区`、`工作区翻译器自动同步` 及 `WORKSPACE_SYNC_STATE`/`WORKSPACE_PAIR`/三路合并等辅助函数一并移除；历史快照键 `ntr-workspace-sync` 不再读写（保留原值，可手动清理）。
  - **只留一个迁移入口**：新模块 `合并旧工作区翻译器` 是唯一按需读取旧 `workspace-gpt.workers` 的代码路径——跳过缺 id/endpoint 与 `type:'web'`，默认只追加新 id、同名跳过（可勾选「覆盖同名翻译器」），保留目标仓的 jobs/uncompletedJobs，旧仓一个字节不改；可重复执行且幂等。
  - `StorageUtils.addGPTWorker` 缺省目标改为 `workspace-gpt-pipeline`；`keysForPath` 把 `/workspace/gpt`（过渡期重定向）也映射到 `{workers: pipeline, jobs: gpt}`，避免写回已死的旧 worker 仓。
  - 测试：新增 `tools/.e2e-workspace-migrate.js`（新增/跳过/覆盖、旧 web/无效条目、目标 jobs 保留、旧仓不改、StorageEvent、空旧仓提示、目标键不存在时创建、普通读取不含旧仓）；重写 `.e2e-translator-select.js`（只列 pipeline、旧仓同 id/独有 id 都不出现）、`.e2e-translator-mgmt.js`（默认写 pipeline、`/workspace/gpt-pipeline` 与过渡期 `/workspace/gpt` 删除、新增 `/workspace/sakura-pipeline` 删除）、`.e2e-storage-utils.js`（D/E 改用 pipeline + 双仓归一化）、`.e2e-daemon-sync.js`（推送只含 pipeline）；`.e2e-translator-copy.js`、`.e2e-workspace-sync.js` 删除。

### ② 【中】`workspace-gpt` 只剩共享任务队列：备份改为 jobOnly

- 证据：同上，GPT pipeline 的 `jobStore` 仍是 `useWorkspaceStore('gpt')`，所以 `workspace-gpt.jobs / uncompletedJobs` 还必须保留；但 `workspace-gpt.workers` 已无页面维护。
- ✅ 处置：备份分区 `gpt` 标记 `jobOnly: true`——导出时 `workers` 恒为 `[]`，导入时忽略备份里的旧 workers、保留本机现有值，并在预览提示「备份里的 N 个旧 GPT 翻译器已忽略；需要迁移请用『合并旧工作区翻译器』」。文件格式仍是 v1，旧备份可直接导入。面板该行翻译器列显示 `—（不备份）`，标签改为「GPT 共享任务队列（workspace-gpt）」。测试：`.e2e-workspace-backup.js` 覆盖导出恒空、导入忽略、jobOnly 整表替换仍保留本地 workers、面板显示与导入落键。

### ③ 【中】web 元数据 V1 接口改按 `chapterId` 取标题（`5fb97ab5`）

- 证据：`server/src/main/kotlin/api/RouteWebNovel.kt:850` 同一轮里 `toc[item.titleJp]` → **`toc[item.chapterId ?: item.titleJp]`**；`translate-v2/metadata` 仍按 `titleJp`（`:1073`）。这是为了区分同名章节（前端镜像 `web/src/pages/novel/WebNovelEdit.vue:38` 同步改成 `key: item.chapterId ?? item.titleJp`）。
- 我们：不调用 `PUT /api/novel/{provider}/{id}/translation`（web 元数据写入），只读 `translate-v2` / `chapter-task` / 上传章节 / `/file` / 术语表。**无需改代码**；若将来接元数据写入，必须按 `chapterId ?: titleJp` 组 key，不能假设标题唯一。注意两个端点现在键约定不一致（V1 `translation` 优先 chapterId，`translate-v2/metadata` 仍 titleJp）。

### ④ 【记录】会话键复核：仍是 `web-kit:session:v1`

- 证据：`ed1697a3 chore(web): 升级web-kit依赖并适配` 只升级依赖；`auto-novel/auth` 的 `packages/web-kit/src/auth/session.ts` 仍未变：`SESSION_STORAGE_KEY = 'web-kit:session:v1'`，存 `{ token, adminMode }`，无旧键迁移。
- 我们：`SITE_SESSION_SOURCES` / `readSiteToken()` 的三键回落链（`web-kit:session:v1` → `auth-v2` → `auth.profile.token`）不变；`.e2e-daemon-sync.js` 第六段继续钉住「新键单独存在 / 新旧并存 / 只剩历史键」三种情况。

### ⑤ 【记录】`useWorkspaceStore` 从 `lazy` 换成 `createGlobalState`（`3caf772a`）

- 证据：`web/src/stores/useWorkspaceStore.ts` 顶部改为 `import { createGlobalState } from '@vueuse/core'`，三个 store 用 `createGlobalState(...)` 包一层；注释写明目的是「保存与跨标签页同步需要在页面卸载后继续运行」。
- 存储语义未变：仍是 `useLocalStorage(LSKey...)`，键名、三段数组形状、加载期迁移（GPT 丢 `type:'web'`、Sakura 删 `testContext`/`testSegLength→segLength`）全部保留。我们的备份导入镜像迁移逻辑无需调整。

### ⑥ 【记录】pipeline 工作区新增「任务准备」与模型白名单

- `GptPipelineWorkspace.vue` 新增 `prepareExecution` / `needsPreparation` / `preparationTasks`：插件类翻译任务先做准备工作，准备期间 `getNextJob` 跳过该任务；`runProcessLoop` 的可上传判定收窄为「signal 未中止 + task/state 仍是当前 + job 仍存在 + canUpload」。
- `@auto-novel/translator` 新增 `allowModels`（页面用它做模型公告/下拉约束）。
- 这些都在站点前端内部，不影响我们读写 localStorage 或 daemon 的五条 HTTP 契约；`profile` 字段的取值集合仍按上轮记录处理（我们写 worker 时不写 `profile`）。

### ⑦ 【记录】浏览器爬虫 / Pixiv / 目录编辑

- `f78271c9` 给大模型翻译工作区补浏览器爬虫支持；`2256446f` 检测插件自动启用浏览器爬虫；`7eb85ee6` 优化「需要 addon 才能更新的小说站」章节报错。
- `71e86c89` / `f3576b04`：Pixiv 系列目录改用 `series_content` 全量翻页，服务端补单章与目录章节时间。
- `5fb97ab5` 同时修目录翻译编辑按 `chapterId` 区分同名章节（见 ③）。
- 站点侧「浏览器爬虫」是 `/novel/{provider}/{id}` 的详情页选项（`TranslateOptions.vue` 的 `tag-button`，检测到 addon 时默认勾上），勾选后任务串输出 `useBrowserCrawler=true`（`TranslateTaskDescriptor` 位置：level → forceMetadata → useBrowserCrawler → startIndex → endIndex），且**文库恒为 false**。我们的对接：daemon 见 spec-16；油猴 `排队Sakura v2` / `排队GPT v2` 用**面板设置项**写这个标记（不读站点 DOM），只对六个源站生效，详见 `docs/cleanroom/spec-02 §4` 与 `spec-14 §4.1.1`。

### ⑧ 【记录】本轮确认未变的契约

- `GET/POST/PUT /api/novel/{provider}/{id}/chapters/translate-v2`（web 与文库的形状差异仍按 2026-10-17 ⑥ 的归一处理）。
- `chapter-task` 的请求/响应、章节上传（带 `sakuraVersion`）、`/file?mode=...` 的 web 整本导出、术语表 `PUT`（内容未变仍返 400）。
- 认证头（`Bearer`）、401 分流所需 `WWW-Authenticate`、`key.ts` 的三个工作区键名。
- 导出文本格式（标题前两空行、缺译标记）与上轮一致，`lg-align` 无需再动。

## 2026-10-20 后端 API（`server/src`）差异明细

本轮对 `server/src` 做了全量 diff：**只有 3 个文件变化**（`RouteWebNovel.kt`、`Pixiv.kt`、`WebNovelMetadataRepository.kt`），`RouteWenkuNovel.kt`、`Authentication.kt`、`HttpException.kt` 等均无 diff。逐项结论：

| # | 端点/行为 | 变化 | 提交 | 对本项目 |
|---|---|---|---|---|
| 1 | `PUT /api/novel/{provider}/{id}/translation` | toc map 的 key 从 `titleJp` 改为 `chapterId ?: titleJp`（`RouteWebNovel.kt:850`）。请求体/路由/状态码不变；带 `chapterId` 的目录项继续用 `titleJp` 提交不会报错，但译名静默不更新 | `5fb97ab5` | **不调用该接口**；将来接入必须按 chapterId 优先组 key |
| 2 | `GET /api/novel/{provider}/{id}` | toc 合并从「按 titleJp 取第一个同名项」改为 `mergeUpdatedToc()`：`chapterId` 优先、`titleJp` 兜底，同名章节各自保留译名（`WebNovelMetadataRepository.kt:582-621`）。字段/类型/状态码不变，只是 `toc[].titleZh` 与章节详情 `titleZh` 的值可能不同 | `5fb97ab5` | 我们只按 `toc[].titleJp` / `toc[].chapterId` 映射，不依赖同名项共用译名，无影响 |
| 3 | Pixiv 目录/单章 `createAt` | 由 `null` 改为从 `createDate` / `uploadTimestamp` 解析出时间戳（`Pixiv.kt:90,150-151`）；`toc[].createAt` 字段本来就有，类型仍是 `Long?`（epoch seconds） | `f3576b04` | 我们没用 `createAt` 做逻辑判断，无影响 |
| 4 | Go Banner API（`apps/api`） | 公开列表新增 `focalX/focalY` 与缓存头；管理端上传限制收紧到 500 KiB、PUT 不允许换 `key` 等 | `bb5afa52` / `b3a2cf8d` / `e33692d8` / `aa4bc2d2` | 不调用 banner 端点，忽略 |

**我们实际依赖的站点 API 全部未变**（区间内无 diff）：

- Web/文库 `translate-v2`（`RouteWebNovel.kt:929-1001`、`RouteWenkuNovel.kt:584-594`；web 的 `glossaryUuid`/`glossary`、文库的 `glossaryId` 归一逻辑保持上轮结论）。
- `chapter-task`（web `POST ...?sync=<bool>`、文库 `GET`；web 的 `sync` 仍是必填 query，缺了站点返回 404）。
- 章节上传（body 仍是 `{glossaryId, paragraphsZh, sakuraVersion}`；`sakuraVersion != '0.9'`、术语表失效、行数不匹配仍返 400，章节不存在仍 404）。
- `/file?mode=jp|zh|jp-zh&translationsMode=...&type=txt&filename=...`（web 整本、文库逐卷；文库仍拒绝 `mode=jp`）。
- 术语表 `PUT .../glossary`（body 为 `Map<String,String>`；内容未变仍返 400 的既有行为）。
- 认证：缺少 token → 401 + `WWW-Authenticate: Bearer`；非法 token → 401 + `Bearer error="invalid_token"`；封禁/权限语义未变。
- 错误体仍是纯文本、状态码仍是 400/401/404/409/500；成功空响应仍是 200 空 body，`/file` 仍是 302 重定向。

**本项目 daemon 自身的控制面 API 未改**：`/ping`、`/auth`、`/run`、`/settings`、`/lg/*` 的请求/响应契约不变。本轮唯一相关变化是浏览器推给 `POST /auth` 的 `workers` 来源改为只读 `workspace-gpt-pipeline`；body 形状仍是 `{token, workers, origin, auto}`，daemon 无需改动。回归：`daemon-test 151/0`、`.e2e-daemon-sync.js 24/24`（含「旧仓 workers 不上行」用例）。

## 2026-10-17 核对结论（历史，基线 `c11cdbfe`）

> ①–⑧ 均已处置（同日实施 + 测试），逐条见各小节末尾的「✅ 处置」。⑨ 为无需动作的记录。

### ① 【致命】会话存储键变更：`auth-v2` → `web-kit:session:v1`

- 证据：本次删除了 `web/src/api/auth/session.ts`（原来持有 `auth-v2` 键）；新认证入口 `web/src/webKit.ts` 调 `createWebKit({auth:{app:'n',url:__AUTH_URL__}})`，实现在外部包 `@novelia/web-kit`（`auto-novel/auth@f3db8de`，`packages/web-kit/src/auth/session.ts`）里：`const SESSION_STORAGE_KEY = 'web-kit:session:v1'`，存 `{ token, adminMode }`，**无旧键迁移**。
- 我们：`ntr-toolbox-alpha.user.js:1909`、`:8428-8435` 只读 `auth-v2`（回落 `auth.profile`）；健康检查模块 `:2550-2553` 也只认 `auth-v2`。
- 后果：站点一旦部署这版，**脚本读不到 token → daemon 拿不到凭据 → 全线 401**。这很可能就是 2026-10-16 真站 401「查不出原因」的成因（当时 daemon 用的是 localStorage 里遗留的旧 `auth-v2` 值）。
- 处置：**读 `web-kit:session:v1` → `auth-v2` → `auth`（按此顺序）**，三处一并改（取 token 链、健康检查、面板文案/诊断）。
- ✅ 处置：`user.js:83-96` 抽出 `SITE_SESSION_SOURCES` + `readSiteToken()`（三键按序取 token，返回 `{token, key}`），`initToken()`（`:8463-8466`）、`daemonReadToken()`（`:1925-1957`）、健康检查条目（`:2574-2579`，改名「会话存储（站点会话键）」并回报命中的键名）三处全部改走它；读不到时的提示文案列出三个键名。测试：`tools/.e2e-daemon-sync.js` 第 6 段 5 项（三键各自命中 + 优先级 + 都缺时回落空），浏览器车道 23/23 通过。

### ② 【高】BETA 工作区的 worker/队列归属在上游改了（`64d6f805`，10-16）

- 证据：`GptPipelineWorkspace.vue:41-45` —— `workerStore = useWorkspaceStore(isSakura ? 'sakura' : 'gpt-pipeline')`，而 `jobStore = useWorkspaceStore(props.translatorId)`（BETA 页 `translatorId='gpt'`）→ **worker 读 `workspace-gpt-pipeline`，任务队列读 `workspace-gpt`（共用）**。这与 `5fc49d30` 时"整仓都用 `gpt-pipeline`"不同，提交标题即「修复 Sakura pipeline 翻译与共享队列状态」。
- 我们：`StorageUtils.update():7522-7527` 用 `pathname.includes('workspace/gpt')`，在 BETA 页整仓读写 **`workspace-gpt`** → 队列正确、**worker 错**（pipeline 仓从不被我们的 round-trip 触碰）；`moduleDeleteTranslator:172-173` 用 `endsWith('gpt')` → BETA 页静默失效；`moduleClearJobs:687-688` 同判定 → 行为恰好正确。
- 处置：抽出 `workspaceKeysForPath(path)` 返回 `{workers, jobs}`；BETA 页 workers 走 pipeline 仓、jobs 走 `workspace-gpt`。
- 我们 `user.js:7971` 的提示文案「BETA 的任务队列与老工作区共用 workspace-gpt」**现在是对的**，不必改（`2096` 注释要一起对齐）。
- ✅ 处置：`user.js:7547-7560` 新增 `StorageUtils.gptPipeline = 'workspace-gpt-pipeline'` 与 `keysForPath(pathname)`（sakura 页两仓都 sakura；`workspace/gpt-pipeline` 页 workers=pipeline / jobs=gpt；`workspace/gpt` 页两仓都 gpt；其它返回 null 表示不改动）；`update()`（`:7562-7570`）先写 workers 仓、不同则再写 jobs 仓；`addGPTWorker(..., storeKey)` 由调用方传 `keysForPath().workers`；删除翻译器（`:197`）与清空任务（`:712`）各取自己那半；删除成功提示按 `keysForPath` 判定是否 sakura。测试：`tools/.e2e-workspace-backup.js` B0 段 7 项（含 `history.pushState` 切到 BETA 页后 `update()` 双仓分写、`addGPTWorker` 落在 pipeline 仓），浏览器车道 48/48 通过。

### ③ 【高】导出格式变更：章节标题前多两个空行（`11fbbb9f`）

- 证据：`makeTxt.kt:76-78` `writeTocItemTitle()` 首行新增 `write("\n\n")`，即每个 toc 项标题（章与卷/分组项都是）前多两个空行。
- 我们：**兼容，无需改逻辑**——`convertSiteFormat` 靠扫描 `^#\s` 定位标题、其后仍固定 1 个结构空行（`pos + 2` 仍是首段正文）；`convertSiteFormatLoose` 的块内边界只要求尾部全空，多两个空行不影响。
- 处置：mock 夹具要跟上（否则测试验的是旧格式）；加一条「两种章块间空行数都能对齐」的回归用例。
- ✅ 处置：**不能只改夹具**——原实现的「标题后固定偏移 + ±2 窗口」在新格式（标题前两空行）+ 卷/分组标题块（它们也占一个 `# 标题` 块却没有章节条目）下必然失配。改成块作用域前向扫描：`daemon/lg-align.mjs:127-155` 逐标题定位、在「本标题到下一个标题之间」按 sha1 命中切原文块，标题位置由命中反推（不再假设偏移）。测试：`daemon/lg-align-test.mjs` 新增旧/新两种空行变体 + 卷标题块的用例；mock 夹具（`mock-llm/server.mjs` 的 `mode=zh`/`mode=jp` 导出）已同步改成「标题前两空行」，49/0 通过。

### ④ 【中】缺译标记未识别 —— 站点导出的第三种结构差异

- web（`makeTxt.kt:82-87,108-131`）：整章未译 → 该章写成 `GPT翻译缺失。\n\n`（或 `百度/有道/Sakura翻译缺失。`）且正文 0 行；站点丢章 → `该章节缺失。\n\n`。随后仍写 `\n\n\n`。
- 文库（`WenkuNovelVolumeRepository.kt:109-130`）：整卷下载为**逐行正文、无标题无头部**；某章无译文 → 整章只写一行 `// 该分段翻译缺失。`。
- 我们：`looksLikeSiteFormat()`（`lg-align.mjs:96-99`）只看 `############` 与 `^#\s`，文库文件两者皆无 → 直接判定"不是站点格式"；web 文件则进了对齐但只要有一章带标记，严格/宽松两种模式都会因非空行数对不上而**整体拒绝**。
- 处置：新增「标记展开」—— 识别上述标记并按清单 `entry.count` 展开成等量空行（未译章随后由 `verifyImport` 的空/非空模式校验正常判为不可提交，不会污染已译章）。
- ✅ 处置：`daemon/lg-align.mjs:109-110` 新增 `MISSING_TRANSLATION_MARKER` / `isMissingTranslationMarker`（`百度|有道|GPT|Sakura翻译缺失。`、`该章节缺失。`、`// 该分段翻译缺失。`，且只在整行 trim 后全等时命中——正文里正常出现的「…翻译缺失。」不误判）。严格模式：标记章按 `entry.count` 补空串、并累加 `zhDrift`（否则后面所有章的译文切片整体错位）；宽松模式：`marked` 章跳过非空行数校验同样补空。提交侧：`verifyImport` 对全空 dst 的章给原因「该章没有译文（站点导出里是「翻译缺失」标记），跳过上传」；`verifySubmitted` 比对前 `neNoMarker()` 双侧剥离孤立标记行。测试：lg-align-test 8 项（严格/宽松的标记章、标记后章不错位、非标记文本不误判、标记章跳过上传、提交回读双侧剥离）。

### ⑤ 【中】文库「站点导出格式自动对齐」这条路本身走不通（本次确认）

- 证据（`c11cdbfe` 基线，与 10-11 版一致）：服务端 `WenkuNovelVolumeRepository.kt:119-121` 对 `mode=Jp` 直接 `throw RuntimeException("文库小说不允许日语下载")`；前端 `WenkuNovelApi.ts:109-140` 的 `mode` 类型就是 `'zh' | 'zh-jp' | 'jp-zh'`，且 **URL 是逐卷的** `/api/wenku/{novelId}/file/{volumeId}?...`（无整本端点）。
- 我们：`lg-align.mjs:229-235 fetchSiteExportLines` 的文库分支拼 `/api/wenku/{id}/file?mode=jp…` → 既缺 `volumeId`（404）又用被禁的 `mode`（400），而且即便通了，假设的「`############` + `# 标题` 块」结构在文库导出里根本不存在。
- 处置：删掉该死分支，文库命中站点格式时给明确提示（"文库无整本导出接口且不支持 mode=jp，请用本工具「导出原文」得到的契约格式 txt"）。若要支持"文库单卷站点导出"，需按 `volumeId` 过滤清单 + 让用户选卷，另开一轮。
- ✅ 处置：`daemon/lg-align.mjs:274` 的文库分支不再发请求，直接抛上述提示；`verifyImport` 行数不符时追加文库专属提示（`:332`）。测试：lg-align-test「文库站点导出 → 明确报错且 0 请求」+ 文库提示用例。**文库的导入路径就是契约格式 txt（本工具「导出原文」产物）**，这条已在 `docs/cleanroom/spec-13` 写明。

### ⑥ 【中】文库 `translate-v2` 响应字段（仍未变，我们仍错）

- 证据：`RouteWenkuNovel.kt:584-594` 只返回 `{glossaryId, toc:[{chapterId, glossaryId?}]}`；`glossaryUuid`/`glossary`/标题是 web 专有（`RouteWebNovel.kt:929-946`）。
- 我们：`site-client.mjs:121` 照抄 web 形状 → 文库 `glossaryUuid` 恒 `''` → `translate-pipeline.mjs:48-50` 判 `fresh=true, expired=false` → **`normal`/`expire` 档在文库上每次全量重翻**；`item.title` 恒空 → 导出清单章名为空。
- ✅ 处置：`daemon/site-client.mjs` 的 `getTranslateTasks` 文库分支归一字段——toc 项的 `glossaryId`（上游省略键=未译，Kotlinx `explicitNulls=false`，所以用 `=== undefined` 判定）映射到 `glossaryUuid`、书级 `glossaryId` 作为当前版本 `glossaryUuid`、`glossary` 补 `{}`；web 分支不动。测试：`daemon/translate-test.mjs` 新增文库用例（未译章判 fresh / 已译章带 uuid / 书级 glossaryId 作为当前版本），并覆盖 `planTargets` 的 normal·expire·all 三档。

### ⑦ 【低】术语表 PUT「内容未变 → 400」

- `RouteWebNovel.kt:887-888`「修改为空」、`RouteWenkuNovel.kt:474-476`「术语表没有改变」。我们 `site-client.mjs:87-89` 的注释「内容幂等：重试安全」是错的。
- ✅ 处置：`daemon/site-client.mjs:105-112` —— 400 且响应体命中 `修改为空|术语表没有改变` 时按**已达成目标状态**返回成功（内容一致），其它 400 照旧抛错；注释改成「整表替换 + 传输失败重试安全；上游对『内容没变』主动返 400，按幂等成功处理」。测试：`daemon/daemon-test.mjs` 新增「PUT 内容未变 → 400 视为成功」+「其它 400 仍失败」两项；mock（`mock-llm/server.mjs:300`）按 web/wenku 分别回这两种文案。

### ⑧ 【低】401 三义混用

- `Authentication.kt`：真 token 问题带 `WWW-Authenticate: Bearer error="invalid_token"` + 纯文本 `Token不合法或者过期`；但 401 也用于封禁与权限不足（术语表 PUT 需 member 且注册满 30 天）。web-kit 的 whoami 角色集为 `admin/trusted/member/restricted/banned`。
- 我们三处 401 一律提示"token 失效"并触发 need-auth 链路。
- ✅ 处置：`daemon/site-client.mjs:65-72` 新增 `#unauthorizedError(res)` —— 读 `www-authenticate`（含 `error="invalid_token"`）与响应体：真 token 问题 → `code='unauthorized'`（「401 未授权：站点凭据失效，请重新同步凭据」）；无该头 → `code='forbidden'`（「401 无权限：账号被限制或权限不足——术语表写入需 member 且注册满 30 天」）。`#json` / `getText` / `putGlossaryRaw` 三处统一走它。消费侧：`lg-align.mjs:14-15` 的 `isUnauthorized` 只认 `code==='unauthorized'`（或老式无 code 的 401 文案），**forbidden 不再触发 need-auth、不中止不重试**。测试：daemon-test 新增「401 带 `WWW-Authenticate` → unauthorized / 裸 401 → forbidden」分类用例（原裸 401 用例同步改名）；lg-align-test 新增「权限类 401 → 不当成凭据失效（不中止、不重试、报原由）」。mock 新增两条车道（`/api/**` 路径含 `mock-token-bad` 带该头、`mock-forbidden` 不带）。

### ⑨ 【记录】其它上游变化，对我们无影响

- `web/src/stores/key.ts` 移除 `Blacklist` / `ReadPosition`（黑名单与阅读位置改为服务端）——我们不读写这两个键。
- API 层 `web/src/api/**` 只是文件搬家（`novel/` 子目录扁平化）+ 认证客户端换成 `webKit`，**URL 与超时（60s）均未变**。
- `workspaceJob.ts` 新增 `summarizeQueueResults()`（排队结果提示文案，可借用到我们 GUI 的排队反馈）；`GptWorkspace/SakuraWorkspace` 的 `getNextJob` 增加 `finishAt === undefined` 过滤（已完成任务留在 jobs 里但被跳过）。
- `packages/translator` 接入 pi-ai 多协议（新增 `responses` profile / anthropic / OpenRouter 请求头修复）。自 v0.8.0-alpha.3 起油猴 `readWorkspaceGptWorkers()` **只读透传** 站点的 `{concurrency, profile}`（不写站点），daemon 按 spec-15 实现三协议；`profile.id` 取值集合以上游为准（详见 ⑩）。
- 新增 Go 后端骨架与横幅管理后台 —— 与我们无关。

### ⑩ 【记录】三协议行为规格出处（daemon 实现依据）

- 权威文件：`packages/translator/src/translator/profiles/openai/**`（6 档 profile：`''` 默认 / deepseek / openai / gemini / openai-responses / anthropic，含露出字段与默认端点）、`packages/translator/src/translator/pi-ai-api.ts`（协议 → URL/头/请求体）、`pi-ai-fetch.ts`（fetch 层与 OpenRouter 头修正）。
- 我们：`daemon/llm-protocol.mjs` 按上述行为**独立实现**三协议（契约见 `docs/cleanroom/spec-15-worker-pool-roles.md` §3），只在 daemon 侧落地——浏览器直连 Anthropic 类端点会被 CORS 拦，daemon 出网统一经 `proxy.mjs`。油猴侧仍只发 openai-completions，`GlossaryEngine` 不再参与 daemon 请求。
- 照做的语义（易错点，改协议层前先核对这些）：
  - `profile.values` 里 `__default__`（`DEFAULT_FIELD_VALUE`）或空值 → **不发**该参数；`preserveEndpoint` 勾选时切 profile 不重置 endpoint。
  - `defaultEndpoint` 只特判 **gemini**（`generativelanguage.googleapis.com/v1beta/openai`）与 **anthropic**（`api.deepseek.com/anthropic`），其余用 `https://api.deepseek.com`。
  - openrouter.ai 特例：`protocol='anthropic-messages'` 且 host 精确等于 `openrouter.ai` → 改用 `Authorization: Bearer`，删 `x-api-key`/`anthropic-version`。
  - 端点归一化：OpenAI 两协议**仅当路径为空才补 `/v1`**；anthropic 先剥 `/(v1/)?messages$` 再剥尾部 `/v1`，最终固定拼 `/v1/messages`（不带 SDK 的 `?beta=true`）。
  - responses：`input[]`、扁平 tools、`store:false`、`max_output_tokens`（下限 16）、工具往返用 `function_call` / `function_call_output`（`call_id`）。
  - anthropic：顶层 `system:[{type:'text'}]`、tools 用 `input_schema`、`tool_result` 走 **user** 角色（`tool_use_id`）、`max_tokens` 必填（缺省 16384）、连续同角色消息合并、开思考时不发 `temperature`。
- 我方刻意差异：三协议都非流式（沿用 daemon 现状）；内部消息保持 OpenAI 中立形状，只在 `buildRequest` 边界转换。
- **daemon 额外扩展（站点没有的）**：默认档（`profile.id=''`）新增 `thinking_format` / `reasoning_effort`，覆盖 openai / deepseek / zai / qwen / qwen-chat-template / openrouter / together / doubao / gemini / none 十种思考参数形状，并按端点 host + 模型名自动识别；站点 6 档 profile 的语义与上游逐字一致。`/auth` 对同 id 的 `profile.values` 按 key 合并，所以站点推送空 values 不会抹掉 daemon 本地思考设置（详见 spec-15 §3.4/§5）。
- think 框解析在 daemon 侧扩展为多标签 + 任意位置 + 未闭合（§3.5）；上游 pi-ai 本身不解析正文标签，只认结构化 reasoning 字段。
- 本轮上游契约面零变化，本节只是把「实现依据」钉住；上游再动 `packages/translator` 时按 ⑩ 清单逐条复核。

## 旧 GPT/Sakura 工作区语义（daemon 移植依据）

上游在 `8e724719` 删除旧 GPT 工作区前，旧串行语义的权威文件（用 `git show 8e724719^:<path>` 读取，当前工作树已不存在）：

| 面 | 文件 | 我们移植的点 |
|---|---|---|
| 任务串/执行 | `web/src/domain/translator/TranslationTask/{WebTranslationTask,WenkuTranslationTask,LocalTranslationTask,createTranslationTask}.ts`、`utils.ts` | web 先 `.filter(chapterId !== undefined)` 再 `.slice(startIndex,endIndex)`；`normal` = 跳过已译、`expire` = 已译且版本不同才列入、`all`/`sync` = 全列；文库任务按卷、忽略区间；local/personal 属浏览器 IndexedDB |
| 完成/队列 | `web/src/stores/workspaceJob.ts`、`GptWorkspace.vue` 的 `getNextJob` | `finishAt` 或 `progress.finished>=total` 视为完成；`uncompletedJobs` 是已完成/重试记录而非待办 |
| 分段 | `web/src/domain/translate/Common.ts:createLengthSegmentor`、`TranslatorSakura.ts` | Sakura `segLength=500`、无 30 行上限（maxLine 默认 65536）、单个超长行独占一段；GPT 才是 1500 字/30 行。**我们按用户要求改成 1500 字 / 20 行**（见下「有意偏离」④） |
| 过滤回填 | `Translator.ts`、`packages/translator/src/translator/sakura-translator.ts` | 空行与 `<图片>` 前缀行不进请求，译文按原下标回填 |
| 上下文 | `packages/translator/src/pipeline/translation_pipeline.ts:87-131`、`sakura-translator.ts:169-186`、`sakura-prompt.ts:61-80` | `prevSegs` 仅在章内（`concurrencyLevel==='chapter'`）、只累积**译文**、从最新向旧按译文长度截断（`prevSegLength`，默认 500），旧实现作为一条 `assistant` 提交 |
| 档位 `sync` | `WebTranslationTask.prepareExecution` | 先经浏览器爬虫同步源站再取 toc；daemon 有浏览器爬虫（spec-16）时同语义；**无爬虫时回退站点服务端 `chapter-task?sync=true` 抓源**，不再静默降级为 `expire` |

本次移植的**有意偏离**（已与用户确认）：① 上下文提交为「原文 `user` + 译文 `assistant`」成对消息，而不是只提交译文；② `prevSegLength` 预算按原文+译文两边字符数计，默认 **3000**（1500 字原文 + 译文大致等长），否则默认预算装不进最近一段；③ 通道仍是 GPT `#n:` 协议，不做 Sakura 翻译器/模型探测/元数据翻译；④ 分段由 500 字改成 **1500 字 / 20 行**（用户要求「按旧 Sakura 工作区的方式」打包 20 行），普通翻译仍是 1500 字 / 30 行。规格与边界见 `docs/cleanroom/spec-14-serial-workspace.md`。

> 2026-10-20 复核修正：原文写「默认 1000」有误——按两边字符数计，1000 装不下任何一段 1500 字的原文，实现与文档统一为 **3000**。

## 遗留风险（复核后仍保留的已知点）

兼容性复核（2026-10-20，提交前）逐条过了一遍改动面，下列为**明知而保留**的点——都只影响「报错/告警/提示」而不产生错位数据，出现时再处理：

- **块作用域扫描不能跨过正文里以 `# ` 开头的段落**：站点格式对齐按「本标题 → 下一个标题」划块，若某章正文段落本身以 `# ` 开头，该章的搜索窗口会被截断 → 结果是**明确拒绝**（「原文块对不上」），不会错位。
- **回读校验的假一致**：`verifySubmitted` 只在两侧都是「整章唯一一行标记」时按标记文本比对（不同标记会报不一致）；若两侧标记文本相同但内容其实都缺失，仍会报「一致」——回读只是校验工具，不写任何数据。
- **401 分流依赖 `WWW-Authenticate`/正文**：真凭据失效带 `Bearer …invalid_token`（或裸 `Bearer`）挑战、正文 `Token不合法或者过期`；若中间层把两者都改掉，会被归为 `forbidden`（不触发 need-auth 自愈）。上游当前实现不会出现这种情况。
- **旧 GPT 仓成为孤儿键**：上游不再有页面维护 `workspace-gpt.workers`，但键本身仍被 pipeline 复用为任务队列。我们只保留它、不主动删除；其中的 `workers` 只能通过「合并旧工作区翻译器」手动迁移。若用户从不清，键会一直留着（无害，最多几 KB）。
- **旧备份里的 GPT 翻译器被忽略**：v1 备份格式不变，但 `gpt.workers` 不再导入，只给提示；需要迁移时必须用模块。这样避免「恢复一份旧备份」把已退役的翻译器又悄悄写回新仓。
- **pipeline 页 DOM 无浏览器级覆盖**：mock 没有 `/workspace/gpt-pipeline` 页面，`keysForPath` 的双仓分写只有 API 级用例（`.e2e-workspace-backup.js` B0）；真机验证靠 `tools/.probe-wb-live.js`（已改到 `/workspace/gpt-pipeline`，workers 写 pipeline、jobs 写 `workspace-gpt`）。
- **工作区两套 DOM 会长期共存**：新页（`*-pipeline`）是 `.task-item` + `aria-label` 自绘卡，老页（`/workspace/sakura`，上游标「待废弃」）仍是 naive-ui。凡是按工作区 DOM 做判断的功能，必须两个分支都写（`TaskUtils.workspaceFlavor()` 已封装），**别只测一条**。上游一旦真删 legacy 页，`legacy` 分支可整段删；只要有 `.task-item` 就优先走新分支。（真机核对 2026-10-30：`/workspace/sakura` 仍是 `.n-list-item`×3 + 「重试未完成任务」，legacy 分支未误伤。）
- **新页没有 records 区块**：`uncompletedJobs` 仍写进 localStorage（daemon 同步还在用），但页面不再渲染，所以「未完成条目」这个概念在新 UI 只能按任务卡进度条 / `jobs.finishAt` 推断——不要试图在新页找「未完成」字样。
- **新页的 icon-only 按钮拿不到文案**：`WorkspaceActionButton` 在 `icon-only` 时只把文案写进 `aria-label`，`textContent` 为空；按文字找按钮一律加 `[aria-label="…"]` 回落（本轮新增的 `重试失败`/`移至队首` 选择器都是这么写的）。

## 下次同步怎么做

1. `https_proxy=http://127.0.0.1:6789 git -C C:\Users\bennyli\auto-novel fetch upstream --prune`
2. `git log <本文件记录的基线>..upstream/main` + `git diff --stat <旧>..<新> -- web/src server/src packages/translator`
3. 只深挖改动落在「权威文件清单」里的部分；用 `git show upstream/main:<path>` 读，**不 merge**
4. 逐条更新本文件的结论表 → 需要改代码的写进 `docs/cleanroom/spec-*.md` → 改 → 测试 → 把新 commit 写回本文件「基线」表
