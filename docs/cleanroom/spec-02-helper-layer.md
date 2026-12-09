# spec-02：helper 层（设置工厂 / 白名单 / SettingUtils / TaskUtils / StorageUtils）

重构对象：上游四个工具类 + 顶层设置工厂与白名单函数（约 400 行）。
等价验证：`.e2e-auto-retry.js`、`.e2e-storage-utils.js`、`.e2e-panel-basics.js`、`.e2e-translator-mgmt.js`、`.e2e-collect-tasks.js` + 全套 e2e；`keysForPath` 的 pipeline 双仓分写由 `.e2e-workspace-backup.js` B0 段定格（含 `history.pushState` 切页后 `update()` 双仓分写、`addGPTWorker` 默认落到 pipeline 仓）。
公共 API 名全部保留（模块定义与面板直接调用）：`new*Setting`、`getModuleSetting`、`isModuleEnabledByWhitelist`、`SettingUtils`、`TaskUtils`、`StorageUtils`。

## 1. 设置工厂与读取
- `newBooleanSetting(name, def)` → `{name, type:'boolean', value:Boolean(def)}`
- `newNumberSetting(name, def)` → `{name, type:'number', value:Number(def || 0)}`（缺省/0 归 0）
- `newStringSetting(name, def)` → `{name, type:'string', value:String(def ?? '')}`
- `newSelectSetting(name, options, value)` → `{name, type:'select', value, options}`（options 按引用保留）
- `newTextareaSetting(name, def)` → `{name, type:'textarea', value:String(def ?? '')}`
- `getModuleSetting(mod, key)` → `mod.settings` 里按 name 找到的第一项 `value`；无 settings/无匹配 → `undefined`

## 2. 模块启用判定 isModuleEnabledByWhitelist(mod)
1. `mod.needsTarget` 且当前页不是「术语表目标页」（/novel/{p}/{id}、/wenku/{id}、/favorite/local）→ false。
2. 无 whitelist → 直接返回 `domainAllowed`。
3. 有 whitelist（字符串或数组）：`domainAllowed && 存在一条路由匹配`。路由匹配规则：
   - 以 `/*` 结尾：pathname === 前缀 或 pathname 以该前缀开头（`/workspace/*` 命中 /workspace 与 /workspace/任意）；
   - 其他：pathname **includes** 该串（`/workspace/sakura` 命中 /workspace/sakuraBETA 之类）。

## 3. SettingUtils.getTranslateMode(mode)
映射：`常规→normal`、`过期→expire`、`重翻→all`；其他 → undefined。

## 4. TaskUtils（全部静态）
- `getTypeString(url)`：按序匹配并返回第一个命中的页型：`/wenku`(无子路径)→`wenkus`、`/wenku/*`→`wenku`、`/novel`→`novels`、`/novel/*`→`novel`、`/favorite/web*`→`favorite-web`、`/favorite/wenku*`→`favorite-wenku`、`/favorite/local*`→`favorite-local`；都不中 → null。
- `wenkuLinkBuilder(series, name, mode)` → `` `wenku/${series}/${name}?level=${mode}&forceMetadata=false&startIndex=0&endIndex=65536` ``
- `webLinkBuilder(url, from=0, to=65536, mode, useBrowserCrawler=false)` → `` `web${url}?level=${mode}&forceMetadata=false&startIndex=${from}&endIndex=${to}` ``；`useBrowserCrawler===true` 且 `url` 首段在 `CRAWLER_PROVIDERS` 内时改成 `` `web${url}?level=${mode}&forceMetadata=false&useBrowserCrawler=true&startIndex=${from}&endIndex=${to}` ``（参数顺序对齐站点 `TranslateTaskDescriptor`：level → forceMetadata → useBrowserCrawler → startIndex → endIndex）。**为 false 或源站不在白名单时与旧版逐字节一致**（daemon/站点都把「缺省」当 false）。
- `CRAWLER_PROVIDERS`：`['syosetu','kakuyomu','novelup','hameln','alphapolis','pixiv']`——浏览器爬虫支持的六个 web 源站，与 `daemon/workspace-task.mjs` 同名常量同一份白名单（白名单外的书即使勾了「浏览器爬虫」也不写标记，否则 daemon 会判 `supported=false`）。
- `wenkuIds()`：页面上所有 `a[href^="/wenku/"]` 的 href 取 `/wenku/` 之后的部分（可含子路径）。
- `webSearchApi(limit=20, level=null, apiPage=null)`：由当前 URL 参数拼 `/api/novel?page=&pageSize=&query=&provider=&type=&level=&translate=&sort=`。`page` = `apiPage`（省略时 ⌊站点页首条 / limit⌋）；`selected[0..4]` 分别是 provider 位掩码/类型/分级/翻译/排序（缺省 0xff/0/1 或 0/0/0——分级缺省复刻站点 `whoami.hasNsfwAccess`：有权限=0「全部」，否则=1「一般向」，`level=0` 在服务端算 NSFW，游客会 401）；provider 位掩码 kakuyomu=1、syosetu=2、novelup=4、hameln=8、pixiv=16、alphapolis=32，掩码为 0xff 或解出空 → 全部六个。
- `siteHasNsfwAccess()`：读 `readSiteToken()` 的 JWT（`web-kit:session:v1`），解 `role`/`crat`，复刻站点 `roleLevel(role) >= restricted 且账号满 30 天`（roleLevels：admin 4 / trusted 3 / member 2 / restricted 1 / banned 0；`crat` 是秒）。读不到/解析失败 → false。
- `fetchWebList(limit=20, r18Bypass)`：取「从当前站点页首条开始」的 limit 条。站点分页步长固定 `WEB_LIST_PAGE_SIZE=20`，API 只能按 `page×pageSize` 定位——`limit≠20` 时跨页取（`firstPage=⌊start/limit⌋`）再按 `start` 在窗口里的偏移切片，避免第 2 页起漏掉可见页前几条；pageSize 夹到 1..100（服务端 `validatePageSize` 上限 100）。缺省分级遇 401/403 且 URL 没有显式 `selected[2]` 时回退 `level=1` 重试一次。
- `bookQueueSkip(books, mode)`：排队提示用的统计——`{completed, empty}`：`empty` = `total<=0`（切分会跳过）；`completed` = 常规档 `total-(sakura??gpt) <= 0` 的本数（其余档恒 0）。不改变切分行为。
- `queueSuffix(stats)`：把 `{added, existing, completed, empty}` 拼成提示尾缀 `（新增 N 个任务，已在队列跳过 M 个，常规模式已翻完跳过 K 本，无章节跳过 J 本）`（为 0 的项不出现）。
- `assignTasksSmart(novels, jobLimit, chapterLimit, mode, useBrowserCrawler=false)`：
  - undone：normal 模式 `max(total - (sakura ?? gpt), 0)`，否则 `total`；
  - 总未完成 0 → `[]`；任务数 = min(⌊总未完成/chapterLimit⌋, jobLimit)，若 ≤0 且有未完成 → jobLimit；块大小 = ⌈总未完成/任务数⌉；
  - 按 undone 降序逐本切（normal 起点 = total-undone，否则 0），全局计数到 jobLimit 即止。
  - 结果项 `{task, description, bookKey}`：`bookKey` 取 `novel.bookKey || novel.url`，供提示按「本」计数（同名不同书不会被并成一本）。
- `assignTasksStatic(novels, parts, mode, useBrowserCrawler=false)`：逐本 undone（normal：`total-(sakura??gpt)`，可为负 → ≤0 跳过）；块大小 ⌈undone/parts⌉，起点 normal=total-undone 否则 0；i=0..parts-1，块起点 ≥ 本末尾则跳过，末块的终点一律 = 本的终点；结果项同样带 `bookKey`。`useBrowserCrawler` 原样透传给 `webLinkBuilder`。
- `clickTaskMoveToTop(count, reserve=true)`：**两套工作区 DOM 都认**（2026-10-30 上游重写）——新页取 `.task-item [aria-label="移至队首"]`（icon-only，文案只在 aria-label），旧页取 `.n-thing-header__extra` 内部第一个 button；reserve 时**从最后一个往前**取第 i 个（无按钮跳过）。
- `workspaceFlavor()`：`.task-item` → `'pipeline'`（新页 `/workspace/{gpt,sakura}-pipeline`）；否则 `.n-list-item` → `'legacy'`（只剩 `/workspace/sakura`）；都没有 → `'none'`。
- `workspaceJobState()`：按 `keysForPath(pathname)` 读 `jobs` 仓，返回 `{jobs, records}`（非工作区页 / 解析失败 → `null` / 空数组）。
- `clickButtons(name='')`：页面全部 button，`name===''` 或 textContent includes(name) 时派发可冒泡 click。

## 5. StorageUtils（全部静态；数据键与站点工作区约定对齐）
- 键名域名分支：`sakura` = hostname 是 n.novelia.cc → `workspace-sakura`，否则 `sakura-workspace`；`gpt` → 恒 `workspace-gpt`（2026-10-20 起只承载共享任务队列/记录）；`gptPipeline` → 恒 `workspace-gpt-pipeline`（GPT 翻译器）。
- `keysForPath(pathname)`（2026-10-20 按上游 `fd90b2d4` 修订）：按路径返回该页 **worker 仓 / 任务仓** 两个键——`workspace/sakura` 与 `workspace/sakura-pipeline` → `{workers: sakura, jobs: sakura}`；`workspace/gpt-pipeline` 与过渡期 `workspace/gpt`（现在只是重定向）→ `{workers: gptPipeline, jobs: gpt}`；其它路径 → `null`（不改动任何仓）。上游旧 GPT 工作区已删除，`/workspace/gpt` 不再是独立页面；证据见 `docs/upstream-sync.md` ①②。
- `_getData(key)`：JSON.parse 失败 → console.error + **移除损坏键**；返回结构永远补齐 `{workers:[], jobs:[], uncompletedJobs:[]}` 三个数组字段。
- `_setData(key, data)`：序列化写回 + 派发合成 `StorageEvent`（带 key/newValue/url/storageArea）——站点页与同页监听者靠它感知变更。
- `update()`：取 `keysForPath(pathname)`；`null` → no-op；否则**先写 workers 仓**，与 jobs 仓不同时**再写 jobs 仓**（内容读出再写回，等价于一次归一化 round-trip）。由主循环在 href 变化时调用。
- `addSakuraWorker(id, endpoint, amount=null, prevSegLength=500, segLength=500)`：amount null/-1 → 单个 `id`；否则 `id+1..id+amount` 逐个。worker 形状 `{id, endpoint, prevSegLength, segLength}`；**同 id 覆盖不新增**。
- `addGPTWorker(id, model, endpoint, key, amount=null, storeKey=null)`：同上，worker 形状 `{id, type:'api', model, endpoint, key}`；`storeKey` 缺省时写 **`workspace-gpt-pipeline`**（不再随页面/旧仓变化），显式传入则用传入值。
- `removeWorker(key, id)`：删单个 id。`removeAllWorkers(key, exclude=[])`：**只保留 id 在 exclude 里的**。
- `addJob(key, task, description, createAt=now)`：无条件追加 `{task, description, createAt}`。
- `addJobs(key, jobs=[], createAt=now)`：**同 task 语义对齐站点 `addWorkspaceJob`**（`web/src/stores/workspaceJob.ts`）——同 task 未完成（无 `finishAt`）→ 跳过；已完成（`finishAt` 有值）→ 覆盖成 `{task, description, createAt}` 重新排队；新 task → 追加（`createAt` 统一为调用时刻）。返回 `{added, skipped}` 供提示用。**不能**改回「一律跳过」：队列没清空时，已跑完的书会永远回不到任务队列。
- `getUncompletedJobs(key)`：返回归一化后的 `uncompletedJobs` 数组。

### 5.1 工作区备份（导出/导入；2026-10-12 追加，本仓库自研）
站点侧权威定义：auto-novel `web/src/stores/key.ts`（键名）、`web/src/stores/useWorkspaceStore.ts`（形状与加载期迁移）、`web/src/model/Translator.ts`（worker/job 字段）、`web/src/stores/workspaceJob.ts`（同名任务语义）。
- `WORKSPACE_SECTIONS` / `sectionByName(name)` / `workspaceStoreKey(name)`：分区表（`gpt`→`workspace-gpt`、`gptPipeline`→`workspace-gpt-pipeline`、`sakura`→`workspace-sakura` 且兼容老镜像域名键 `sakura-workspace`）。`workspaceStoreKey` 取「本域已存在的候选」，都不存在时 Sakura 用上面的域名分支常量、其余用第一个候选——导入永远落到本域实际在用的键。
  - `gpt` 分区自 2026-10-20 起标记 **`jobOnly: true`**：旧 GPT 工作区被上游删除，`workspace-gpt.workers` 不再由任何页面维护，备份只带 `jobs`/`uncompletedJobs`。
- `readWorkspaceRaw(name)` / `normalizeWorkspace(data)`：读 + 归一化（三个数组必在，与 `_getData` 同容忍策略）。
- `deepEqual(a, b)`：顺序无关深比较（`JSON.stringify` 比键序，会把「同一份数据、换个写入顺序」误判成覆盖并白写一遍）。
- `exportWorkspace({sections, includeKeys})`：产出备份 bundle（格式见 §5.2）；`jobOnly` 分区导出时 `workers = []`；`includeKeys=false` 时 worker 的 `key` 置空并置 `keysOmitted: true`。
- `assertWorkspaceBundle(raw)`：整体校验（kind/version/stores/分区名/三个数组必须是数组），不合法即抛——调用方据此保证「一个字节都不写」。
- `migrateImportedWorker(section, worker)`：站点加载期迁移的镜像——GPT 分区丢 `type:'web'`，Sakura 分区删 `testContext`、`testSegLength`→`segLength`。
- `planWorkspaceImport(bundle, {mode})`：纯计算的导入计划（预览与实际写入共用同一份，保证「预览即所得」），含分类计数与提示（跨域键映射、跳过项、保留 key、越界值仅提示等）。`jobOnly` 分区忽略备份 workers、保留本地 workers（replace 模式也一样），并提示「需要迁移请用『合并旧工作区翻译器』」。
- `importWorkspace(bundle, {mode})`：校验 → 计划 → 逐键 `_getData`（三个数组之外的原样字段保留本地）+ 改写三个数组 + `_setData`（自带合成 StorageEvent）；返回分类计数与 `keysWritten`。

### 5.2 工作区备份文件格式（v1）
```
{ kind: 'ntr-workspace-backup', version: 1, exportedAt, origin, hostname,
  sourceKeys: { gpt, gptPipeline, sakura }, keysOmitted,
  stores: { gpt: { workers, jobs, uncompletedJobs }, gptPipeline: {…}, sakura: {…} },
  scriptQueue?: { version, exportedAt, jobs } }
```
- 分区名用语义名，实际 localStorage 键名记在 `sourceKeys`（导入按语义名落到**本域**的键 → 跨镜像域迁移天然可用，也不会凭空多建一个键）。
- `gpt` 分区只承载 `workspace-gpt` 的 `jobs`/`uncompletedJobs`；导出时 `workers` 恒为 `[]`，导入时即使备份里带 `workers` 也忽略（v1 文件格式不变，旧备份仍可导入）。
- 数组元素**逐字段原样带出**（含 `concurrency`、`profile`、legacy `type`、record 的 `progress`/`finishAt`）；除掩码外不做任何规范化。
- 队列身份 = `task` 串；合并语义对齐站点：同名且本地未完成 → 跳过，同名已完成 → 覆盖；`uncompletedJobs` 按站点 `addJobRecord` 语义（同 task 覆盖）。
- 掩码备份导入时：空 key 且本地同 id 有 key → **保留本地 key**（不覆盖成空）。
- `scriptQueue` = 脚本自身术语队列（IndexedDB）既有 `exportBackup()` 的产物，导入复用 `importBackup()`。
- 导入只写本机 localStorage，不向站点发任何写请求。

## 6. 与旧实现的刻意差异
- 仅结构与命名另起；可观测行为（含 `removeAllWorkers` 只保留排除名单这一反直觉语义、`newNumberSetting` 的 `||0`）逐条保持——都有定格测试钉住。
- 死代码移除：`StorageUtils.updateUrl`（零引用）、`webSearchApi` 里四个从未使用的文案映射表（typeMap/levelMap/translateMap/sortMap）。
- 加固：`clickTaskMoveToTop` 对越界的 extra 静默跳过（旧实现会 TypeError 中断置顶流程）；`getModuleSetting` 容忍 mod 为空。
- `getTypeString` 由「对象 + 正则」改为「有序数组」，匹配顺序与语义逐条不变（列表页先于详情页）。
