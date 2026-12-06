# daemon —— GPT 翻译 worker（站点工作区兼容）

> 架构与设计决策总览见 [`docs/architecture.md`](../docs/architecture.md)（组件图/数据模型/子系统/ADR/测试矩阵）。

本地常驻进程：用 Node 替代 auto-novel「GPT 工作区」的浏览器 worker——逐章翻译并回传，
语义与站点完全一致（分段 1500 字/30 行、`#编号` 协议、术语表按命中行注入、行数不匹配重试、
expire/normal/all 档位、`oldGlossaryId === glossaryId` 跳过），并修复工作区的内存问题：
**译文上传后立刻释放章节文本**（浏览器工作区把每章原文+译文留在 Map 里是泄漏源头），
进度与段级缓存放 SQLite，任意中断可续。

## 前置

- Node ≥ 24（用内置 `node:sqlite`；实验性警告无害）；
- 一个 OpenAI 兼容的 LLM 端点（与工作区 GPT 翻译器同源即可）；
- 站点凭据：在站点页面点油猴模块「**Daemon 连接**」（推荐），或 `node daemon/index.mjs auth <token>`。站点 2026-10 起会话键是 `web-kit:session:v1`（旧 `auth-v2` 只作回落），油猴侧按 `web-kit:session:v1` → `auth-v2` → `auth` 顺序取——读到的是哪个键，控制台站点自检与提示里会写出来（见 `docs/upstream-sync.md` ①）。

## 命令

```
node daemon/index.mjs add       <novel-url>        # 登记（/novel/{provider}/{id} 或 /wenku/{id}）
node daemon/index.mjs run       [--book key]       # 术语管线：提取→核实→回扫→直写/提案（含快照）
node daemon/index.mjs check     [--book key] [--codes A,B] [--limit N] [--propose] [--tsv]   # 质检：七码报告（v2 对齐 LG；结果落 warnings 表）
node daemon/index.mjs rules     list|add|rm|enable|disable   # 文本处理链规则（pre/post 替换、保留段）
node daemon/index.mjs prompt    show|set|clear               # 提示词模板（prefix/base/thinking/suffix）
node daemon/index.mjs glossary-io import|export              # LG 术语表互通（JSON；写站点=快照+回读校验）
node daemon/index.mjs export-src --book key [--out file]     # 导出站点原文为 LG 可译纯文本（+对齐清单）
node daemon/index.mjs import-lg --book key --txt file --manifest file [--apply] [--limit N]   # LG 译文结果对齐导入（gpt 端）
node daemon/index.mjs agent     [--book key] [--message "..."] [--session id] [--auto]   # 本地助手（工具调用）
node daemon/index.mjs translate [--book key] [--level expire|normal|all] [--concurrency 2] [--max-chapters N]
node daemon/index.mjs watch     [--interval 30]    # 常驻：定期按 expire 档补翻
node daemon/index.mjs serve     [--port N]        # 控制台 /ui + 控制面；端口 = 旗标 > config.serve.port > 7331，实际端口写 daemon/.serve-port
node daemon/index.mjs status
node daemon/index.mjs forget    <bookKey>
```

全局旗标（调度器，见下节）：`--max-in-flight N`、`--rpm N`、`--transport-retries N`、`--max-prompt-chars N`、`--strict-prompt`。

典型流程：`serve`（或 `watch`）常驻 → 浏览器点「Daemon 连接」推凭据与翻译器 → `add` 登记书 → `translate`。

### 连接（端口 / 探测 / 同步来源）
- **端口**：设置页「连接」区改默认端口（**重启生效**）；托盘 `tray.ps1` 默认不传 `--port`（自读 config），`Wait-Ready` 跟随 `.serve-port`；显式 `-Port N` 仍可覆盖；
- **`GET /ping`**：无需凭据，返回 `{ ok, name, port, version }`——油猴角标与外部脚本探测用（带 CORS，走同一白名单）；
- **同步来源**：`POST /auth` 记录 `lastSync { at, origin, UA 摘要, workersCount, mode: auto|manual }`（只记元数据不记 token）→ `/status` 与设置页「连接」区可见（自动/手动）——多浏览器推送时一眼分辨是谁在生效；**油猴「Daemon 连接」开启「自动同步」（默认开）后**：页面加载即自动推送，站内 token 刷新后 ≤5s 自动重推（指纹去重，无变化零请求），不再需要手动点；daemon 报 401（need-auth）时页面开着即可自愈。**自动同步只推 token，不推翻译器清单**（`workersCount=null`）：否则站内 token 定期刷新会顺带推一份站点侧旧 workers，把设置页里改过的端点/模型整表覆盖回去；要同步翻译器清单请手动点油猴「Daemon 连接」或控制台端点池的「从站点导入翻译器」；
- **从站点同步（控制台按钮）**：设置页「站点与凭据」的「从站点同步」→ `POST /auth/request` 置一条同步请求（5 分钟过期）→ 油猴在 ≤5s 的 daemon 探测里从 `/ping.pendingAuth` 看到标志，**绕过指纹去重**立即推一次凭据 → daemon 收到 `/auth` 清位；按钮会在 35s 内等推送到达并回报结果（前提：站点页面开着且已登录——token 只在站点页面 localStorage 里；**日常浏览器里的用户脚本也要更新到含此功能的版本并刷新页面**，测试 profile 里装的不算）。**这个按钮只刷 token，不动端点池**（`withWorkers:false`）：401 自愈（LG 导入/回读自动置位、项目卡「重新同步凭据」、审校报错引导）都走同一条路，否则一次 token 过期就会把设置页里改过的端点覆盖回站点旧清单；要导入站点翻译器用端点池区块的「从站点导入翻译器」（`withWorkers:true`，`/ping.pendingAuthWorkers`）；
- **跨域白名单**：内置默认 `n.novelia.cc` + `127.0.0.1/localhost`（不可移除）；设置页「连接」区可加附加条目（hostname 或 origin，即时生效）。
- **账号自动续期**：站点 access token 只有 2 小时，浏览器不在时 daemon 会过期。设置页「站点与凭据 → 账号自动续期」（该分组的**第一个子块**，带状态徽标）填用户名/密码并「保存并登录」：daemon 调 `auth.novelia.cc` 拿 access + HttpOnly refresh-token（AES-256-GCM 加密存 `config.auth`，密钥 `daemon/.auth-key`，已 gitignore），之后每 15 分钟检查、剩余 <20 分钟或站点 401 时自动刷新，refresh 失效则用保存的密码重登；「自动续期」勾选/取消**立即生效**（`POST /auth/config`，不必重新登录）；`GET /auth/status` 只返回脱敏摘要，日志/界面不出现密码或 refresh token。换机或删了 `.auth-key` 需要重新输入密码（spec-18）。

## 控制台（设置 GUI）

`node daemon/index.mjs serve` 后打开 <http://127.0.0.1:7331/ui>。组织方式（LG 式）：

- 外观：**Windows 经典（PB/VB 年代）+ 扁平直角**——**灰打底**：工作区、侧栏、分组框、表格都是 `#c0c0c0`，字段白底（对话区是一块白底"文档窗口"浮在灰工作区上），1px `#808080` 描边、零圆角；**经典蓝只做点缀**：窗口标题栏与侧栏页眉用 VB6/Office97 蓝渐变 `#0a246a → #a6caf0`，悬停/选中藏青 `#000080` + 白字（导航、会话行、表格行浅蓝 `#d6e2f5`），主按钮与输入焦点藏青，经典提示条 `#ffffe1`。图标用系统自带的 Segoe MDL2 Assets 单色字形；经典体系只有浅色，**没有深色主题**；字体 Tahoma + Microsoft YaHei UI。滚动条两侧对称预留（`scrollbar-gutter: stable both-edges`）：助手页的消息列与输入框、以及各页的 980px 内容列都不会因滚动条出现而横移（否则右边会多出半条滚动条的空白）。

- **项目 = 登记的书**，是一级容器：任务派发、规则覆盖、助手会话都挂在项目下；
- 侧栏顶部「**当前项目**」切换器全站跟随（`通用` = 全局视角），选择持久化；顶栏显示当前项目；
- **项目**页：项目卡片（标题 / 来源 / 状态 / 已译章数 / 最近 run / 队列 / open 提案），操作 = 设为当前 / 派发任务 / **导出 LG 源文** / **导入 LG 译文** / 忘记；点卡片展开详情（进度明细、规则覆盖数、绑定会话可跳助手页）；URL 登记新项目也在此页；
  - **导出 LG 源文**：逐章取原文写成纯文本 + 对齐清单（落 `daemon/exports/`，路径显示在卡片里；交给 LinguaGacha 建项目翻译，保持行数）；
  - **导入 LG 译文**：选 LG 导出的结果 txt（清单默认用本会话导出时那份，可另选覆盖）→「校验」逐章核对（行数/空行模式/源 sha1；连接类抖动标 ⚠「连接失败」并自动重拉 2 轮，内容不符才是 ✗；卡片里直接看到报告与「疑似未翻」行数）→「提交通过章」（可限 N 章）入队 `lg-import`，进度看任务页；上传的副本存 `daemon/uploads/`（可手动清）。与 CLI 的 `export-src`/`import-lg` 是同一套函数，行为完全一致；**站点简介页「下载原文」经 LG 翻译的整本 txt 也能直接选**（自动识别 `mode=jp` 导出格式并抓站点原文对齐，报告里会标注「↻ 已识别站点导出格式」）；**EPUB 译文也能直接选**（无需清单，daemon 自动与站点章节/段落对齐——详见下方「也吃 EPUB」）；**LinguaGacha 工程 `.lg` 也能直接选**（SQLite 工程库原生解析，按工程自带原文对齐——详见下方「也吃 `.lg` 工程」）；
- **任务**：派发 `translate / glossary / check`（档位、限章数、提案开关），书下拉默认当前项目；
- **GPT 工作区**：移植旧串行 GPT 工作区的持久队列——自动导入站点 `workspace-gpt` 任务与完成记录（手动开跑）、**两张端点卡各自启停**（最多两个 job 同时运行，任务内章/段串行，同书不并发）、当前任务/章段进度、结构化日志（最近 500 条，可按任务查看）、**队列不分页**（筛选后全量渲染，签名没变就不重建）、**拖拽手柄 + ↑/↓/置顶/置底**排序、筛选下拉、清空队列/清空完成记录、重试/删除、站点快照（默认折叠）与手动同步；任务名/项目名可点开 n.novelia.cc 链接；共享操作行另有「**从站点抓取新任务**」（置位后到站的可信快照只补队列里没有的任务/记录，已有行与顺序一概不动）、「**同步已完成·双向**」（到站的可信快照只对齐完成状态：拉回站点已完成 + 重发已完成行的完成写回 op）、「**恢复墓碑任务**」（把被误标同步墓碑的行恢复为待处理，保留进度；墓碑计数 >0 时运行状态行提示）、「端点池（设置）→」跳转与「账号续期」状态链接，站点写回计数（待同步/进行中/失败 + 重试）与爬虫/Addon 状态；见下方「GPT 工作区」；
- **规则**：pre/post 替换、保留段——列表 = 全局 + 当前项目条目（标注来源）；新增默认作用当前项目，「作用域」可切全局；
- **提示词**：**全局模板**（所有项目共用，LG 式）四槽编辑；按书覆盖仅 API/CLI 保留（高级用法，UI 不暴露）；
- **助手**：新会话自动挂当前项目；侧栏会话按项目分组（「通用」组收无书会话）；绑书会话的系统提示注入【当前项目】，工具的 book 参数缺省即此书；对话区支持 markdown 渲染（代码块带语言标签与复制按钮）、每条消息的时间/token、工具调用折叠卡（状态点 + 参数/结果分区）、审批面板结构化预览、生成中光标与步数、智能跟随滚动 +「回到底部」、空态建议提示；窄窗口下侧栏自动收成图标条；
- **会话操作**：消息悬停可「复制」「编辑」（用户消息 → 内联编辑器「保存并重发/取消」）与「重新生成」（仅末条助手消息，丢弃该轮回答后以原文重跑，用户消息保留）；顶栏与侧栏会话行可「重命名 / 删除」（删除连带该会话的消息与审批记录；跑轮次中会被拒绝）。语义：编辑/重新生成都按截断点重跑（删除 seq ≥ 截断点的消息），若历史摘要跨过截断点则整段清掉（摘要由模型生成，无法重算）；
- **设置**：全局设置（作用于所有项目）——八个区块：**连接**（端口 / 跨域白名单附加条目 / 上次同步来源）／**端点池**（**端点管理的唯一入口**：一个池，只负责保存端点配置；批量添加 = models × keys 笛卡尔积，**生成后自动逐个直发测试**；每卡可设接口格式（6 档 profile）、默认档额外有「思考参数格式」（自动识别/OpenAI/DeepSeek/GLM/Qwen/OpenRouter/Together/豆包/Gemini/不发）与「思考强度」，并发数（**只记录不生效**）、端点、模型、key；key 只写不回显、留空 = 按 id 保持原值；每卡另有**改名**按钮（`/settings/rename-worker`，停用态与翻译/Agent/工作区选择键原子迁移）、**角色徽标**（翻译 + Agent / 翻译端点 / Agent 端点 / 工作区端点 / 未使用）、**统计**（协议 + 翻译/Agent 请求与失败数）与**测试**按钮（结果直接显示在卡内；停用端点与未保存的新卡都能测——后者拿当前表单值内联直测））／**翻译设置**（选择翻译端点 + 调度限流）／**Agent 设置**（选择 Agent 端点 + 调度限流）／**助手参数**（审批模式、maxSteps、工具结果截断、上下文预算）／**站点与凭据**（**账号自动续期**——该分组的**第一个子块**，用户名/密码/自动续期（勾选即存，不必重登）/保存并登录/立即刷新/清除，带状态徽标；origin + 「从站点同步」按钮 + token 直填 + **站点请求重试次数** 0–8 + **浏览器爬虫**（模块路径/传输 auto·direct·browser/保存/重新加载/状态））／**网络代理**（出网代理开关 / 地址 / 直连列表 / 直连-代理对比测试）。站点「Daemon 连接」**手动推送**仍会整表覆盖池的 `{endpoint, model, key, concurrency, profile}`（最后写入者赢；自动同步只刷新凭据、不推清单，所以设置页里改过的端点/模型不会再被定时覆盖），但**停用状态与三处端点选择**按 id 保留（daemon 独有，站点没有这些概念）；**默认档的思考参数**也按 id/key 合并保留（站点空 values 不会抹掉本地设置）；
- **状态**：当前项目概要 + llm 两调度器统计（并发峰值/冷却/重试/最近协议）、用量、RSS 采样；
- **技能**：全局资源（`skills/` 目录，LG 式 SKILL.md 包），不随项目变化。

安全：跨域仅放行 `n.novelia.cc` 与 `127.0.0.1/localhost`（其它 Origin 的写请求与预检直接 403）；服务只监听 127.0.0.1。

### 启动 / 托盘（Windows，零依赖，全 PowerShell）

**一键入口**（双击即用，无 vbs）：

- 仓库根 **`daemon.cmd`**：双击 = 启动（端口没有 daemon 就拉起托盘并等就绪，然后打开控制台；已在跑则只打开控制台）；也支持 `daemon.cmd restart|stop|status|console [端口]`——`restart` 按端口定位进程后重启（用于换新代码），`status` 打印书数/已译/队列与网络代理状态；
- **`daemon\tray.cmd`**：只要托盘（静默，无窗口），可选端口参数 `tray.cmd 7331`。
- **托盘唯一（不叠加）**：`start` 只在没有托盘时拉起（daemon 没跑但有残留托盘时，先清掉再拉一个，保证最后一个托盘一定管着新 daemon）；`restart` 先清旧托盘再换新 daemon；`stop` 连托盘一起收。所以反复 `daemon.cmd restart` 不会出现「托盘里两个 7331 实例」。

实现都是 PowerShell：`daemon/launch.ps1`（启动/重启/停止/状态）+ `daemon/tray.ps1`（托盘本体）。不想留终端窗口时用它们；托盘区出现蓝色 **N** 图标，daemon 以隐藏进程跑在它手下，控制台照常 <http://127.0.0.1:7331/ui>。

- 菜单：**打开控制台**（双击图标同效）、**状态**（书数 / 已译章数 / 队列 / RSS 气泡）、**打开日志**（`daemon/.tray-<端口>.log`）、**重启 daemon**、**退出**（一并停掉托盘拉起的 daemon）；
- 启动时若端口已有 daemon 在跑，托盘只接管显示（不持有进程，退出仅关托盘）；daemon 意外退出会弹气泡提醒；
- 端口：默认跟随 `config.serve.port`（读 `daemon/.serve-port`）；`-Port N` 显式传参可覆盖；
- 日志：daemon 输出追加到 `daemon/.tray-<端口>.log`（按端口分文件——cmd 的 `>>` 会独占文件句柄，共用一份会让「另一个端口」的实例起不来；已被 `*.log` 忽略，需要时手动清）；
- 开机自启：`Win+R` → `shell:startup` → 放入 **`daemon\tray.cmd`** 的快捷方式；
- 实现是 PowerShell NotifyIcon（WinForms），无 npm 依赖、无编译步骤；测试口：`-TestSpawn`（拉起临时 db 的 daemon → 等就绪 → 杀掉）与 `-SmokeGui N`（只初始化托盘 GUI，N 秒后自退）。

## 网络代理（出网）

站点 `n.novelia.cc` 在墙内需要代理才能访问；daemon 的出网（站点 API、两个 LLM 调度器）与控制台设置页「**网络代理**」区块共用一份配置：

- **配置形状**：`config.proxy = { enabled, url, noProxy }`——`url` 只支持 `http://` / `https://`（可带 `user:pass@` 凭据），**不支持 SOCKS5**；`noProxy` 是逗号分隔的直连列表（默认 `127.0.0.1,localhost,::1`，也可写域名，命中本域与其子域）；
- **保存即生效**：不重启 daemon（每次请求现读配置；这也是没有用 Node 内置 `NODE_USE_ENV_PROXY` 的原因——内置开关只在进程启动前解析环境变量且首值终身缓存）；
- **对比测试**：设置页「测试（对比直连 / 代理）」按当前填写的值各探测一次站点 origin（各 8s 超时），直接看到「直连失败 / 代理成功」——也可直接调 `POST /proxy/test { proxy, targetUrl? }`；
- **工作区脚本**：`workspace_run` 的沙箱子进程在 fork 时注入 `HTTP_PROXY/HTTPS_PROXY/NO_PROXY/NODE_USE_ENV_PROXY`，模型脚本自己的 fetch 与 daemon 走同一代理（代理关闭时不注入，保持原样）；
- **不影响本机**：直连列表默认含回环地址，mock（8788/8790）、托盘 `/status`、控制台自身流量都不经代理；代理关闭时全部直连，行为与旧版一致；
- **传输层重试**：站点请求（`SiteClient`）对网络层失败默认重试 3 次（退避 300ms×n），CLI 打「站点请求失败，重试 n/3」；HTTP 状态错误（401/404/…）不重试。次数在控制台设置页「站点与凭据 → 站点请求重试」可调（0–8，保存即生效）——墙内代理链路抖动（`ECONNRESET` / `fetch failed`）很常见：实测整本 167 章逐章抓取约 1/3 请求首发失败，3 次重试每轮仍有 2 章左右失败，调到 8 次基本清零；
- **curl 兜底（默认开）**：实测**个别站点对 Node/undici 的指纹会稳定 ECONNRESET**（`n.novelia.cc` 经 Clash 6789：undici 连打 8 次全失败、同代理 curl 成功率约 85%，`/proxy/test` 的直连/代理两列都红），重试到顶也过不去。开启后：传输层失败（`ECONNRESET` / `fetch failed` / 超时等，`isTransportError` 判定；HTTP 状态错误与调用方主动 abort 不触发）时，用 **curl 子进程**把同一个请求重发一次（`-L` 跟 302、`--retry`、`--max-time`、走同一代理/直连判定、`signal` 中止会 kill 子进程），日志打「回落 curl 传输（经代理 …）」；curl 不存在或也失败时保持原错误。开关在「网络代理」区块（`config.proxy.curlFallback`，默认开），`POST /proxy/test` 返回值带 `curlFallback` / `curlAvailable`。实现用**异步 spawn**（同步 `spawnSync` 会阻塞事件循环 → daemon 自己的 HTTP 服务与同进程测试假服务器都收不到请求）；
- CLI（`translate` / `run` / `check` / `agent` / `status`）读同一份配置，`status` 会打印当前代理状态。

## 调度与限流（默认单线程，适配 Gemini 逆向 / 单槽上游）

所有 LLM 调用都经 `daemon/scheduler.mjs`（规格 `docs/cleanroom/spec-06-llm-scheduler.md`；端点池/选择/三协议见 `spec-15-worker-pool-roles.md`）：

- **一个端点池**（`config.workers` + `config.workerOff`）：油猴「Daemon 连接」推送与设置页编辑都写这里；端点池只负责配置，不再有「用途/角色」字段（旧 `config.workerRoles` 保留但忽略）；
- **三处选择**：翻译设置 `config.llm.workerId`、Agent 设置 `config.agent.llm.workerId`、工作区覆盖 `config.workspace.workerId`（空 = 跟随翻译）。**必须选一个**：空/失效时回落到第一个启用端点，不做全池轮转；术语提取/审核跟随 Agent 端点；
- **两个调度器实例，同一份启用池**：翻译调度器（`config.llm`）与 Agent 调度器（`config.agent.llm`）各有**独立的并发门/冷却/RPM，互不抢在途额度**；每次调用由管线显式点名 `workerId`（同一 id 两套冷却状态各自记账）。停用（`workerOff`）的端点不进入下拉与调度池，但工作区「测试」仍可单独打它；
- **三协议**（`daemon/llm-protocol.mjs`，请求形态唯一实现）：每行的「接口格式」决定 URL / 认证头 / 请求体 / 响应解析——`openai-completions`（默认）、`openai-responses`（`/responses`，`input[]` + 扁平 tools + `store:false`）、`anthropic-messages`（`/v1/messages` + `x-api-key` + 顶层 system + `tool_use`/`tool_result`）；openrouter.ai 走 anthropic 形态时自动切 Bearer。profile 的「思考/思考强度」按上游语义注入顶层参数（`deepseek` → `thinking`+`reasoning_effort`，`openai-responses` → `reasoning.effort`，`anthropic` → `thinking`+`output_config.effort`）。`https://opencode.ai/inference/*`（OpenCode Go 的 free 模型也走这里）自动补 `x-opencode-session`（按端点/模型/凭据派生的稳定 id）与 `User-Agent: ntr-toolbox-daemon/<version>`——Go 网关缺 session 头直接 400 `MissingSessionID`；其余端点仍不发 UA。**引擎（`GlossaryEngine`）只服务油猴浏览器侧**，daemon 不再经 `engine.createRequester`；

- **全局并发门**：`--max-in-flight N`（默认 1）——同刻最多 N 个在途请求、FIFO 排队；劈半重试、提取、核实同样受管；
- **接口池**：多端点（同端点多 key）在调度器底层仍可轮转；daemon 的正式调用按三处选择点名，选中端点冷却时等待它恢复（15s/30s/60s 阶梯，成功清零），不会自动切到其它端点；
- **上游限流**：遵循 Retry-After / `retryAfterMs`（下限 1s、上限 300s）；传输层最多 `--transport-retries N`（默认 3）次，等待发生在并发额度之外；凭据类错误不重试；
- **RPM 节流**：`--rpm N`（默认 0 = 不限）；
- **上下文守卫**：`--max-prompt-chars N`（默认 12000，≈16K token 内）超限只告警；`--strict-prompt` 时直接失败、不发请求；
- **用量记账**：上游 `usage` 优先、缺失按字符估算；每轮 run 落 `usage` 表，`status` 汇总；
- 持久配置：`config.llm = { maxInFlight, rpm, transportRetries, maxPromptChars, strictPrompt }`（CLI 旗标优先）。

## Agent（本地助手，工具调用）

`node daemon/index.mjs agent`（缺 `--message` 进交互模式；`/stop` 中止当前轮、`/exit` 退出）。

- **模型要求**：设置页「Agent 设置」选中的端点必须支持工具调用（三种接口格式都可：completions 的 `tool_calls` / responses 的 `function_call` / anthropic 的 `tool_use`）；Agent 调度器（`config.agent.llm`）与翻译调度器**并发额度独立**，但两者共享同一个启用池——把翻译换到别的端点即可让 Agent 用自己的模型；请求同样经调度器（并发门/冷却/限速/RPM 与用量记账）。
- **循环**：系统提示 + 历史 → 模型 → 顺序派发工具 → 回填 `role:'tool'` 结果 → 直到无工具调用；单轮步数上限 24（可配）、支持中止与失败续聊。
- **会话**：`agent_sessions/agent_messages/agent_decisions` 落 SQLite；时间线全量保留，超阈值时把旧段摘要化（`summaryUpTo` 之后才进模型）。`--session <id>` 续用上次会话。
- **项目绑定**：会话可绑书（控制台新会话挂「当前项目」；`POST /agent/session {bookKey}`、CLI `agent --book` 同效）；绑书会话每轮注入【当前项目】上下文——工具的 book 参数缺省即此书，操作其它书需用户明说；侧栏会话按项目分组，「通用」组收无书会话。
- **工作区（CodeAct，LG 同款）**：
  - `workspace_run {script}`：把模型写的 JS（ESM）丢进沙箱子进程跑——`fork` + `node --permission`（可读工作区、可写 `changes/` 与 `work/`，禁子进程/worker/原生扩展；网络可用；120s 超时 SIGKILL）。全局 `ws` 经 IPC 桥接：`ws.contract`（契约）、`ws.doing(text)`（进度直达助手页）、`ws.read({kind:'read', subkind:'chapter', chapterId})`（站点章节按需拉取，不落盘）。stdout/stderr 全量落 `work/runs/<id>/`，进模型上下文每流截 64KiB；返回 `{scriptPath, exitCode, signal, stdout, stderr}`；
  - 数据集快照（每次 run 重建）：`project_meta.json`、`progress/`、`rules/`、`glossary/`、`prompts.json`、`runs/`（JSONL 行内带 fp）+ `reference/workspace.md`；`changes/` 也在 run 前清空重置（LG 同款）；
  - `workspace_apply {}`（需审批）：提交 `changes/**.jsonl` 变更清单——解析 → fp 漂移/缺失/冲突检测 → 预览摘要（审批预览=实际提交差异）→ 逐 op 提交 → 回执 `{status: applied|partial|rejected|unchanged, applied, rejected, destroyed, results}`；`destroyed`（有漂移/缺失）或全量成功后清空清单；glossary 域合并后走"快照 → 全量替换 → 回读校验"；与翻译任务单队列互斥；
  - 变更域 v1：rules / glossary / prompts；章节译文提交不经过工作区（用 run_translate / import_lg_result）；
  - 目录：`daemon/work/<sessionId>/`（已 gitignore）；通用会话（未绑书）没有工作区。
- **审批**：默认 manual —— 标记 `requiresApproval` 的工具（写术语表/回滚/改规则与提示词等）会挂起为 decision，CLI 里 y/N 确认；`--auto` 跳过审批（等价 auto 模式）。追问（`ask_user`）同样是 decision。
- **工具（A1–A3）**：
  - 只读（自动）：`list_books`、`book_status`、`read_book`（按行窗口）、`read_translations`（对齐对窗口）、**`list_chapters`（章节目录：章数/chapterId/标题/卷归属/原文时间/书籍更新时间；文库可按 `volumeId` 过滤；只取目录不抓整本）**、**`read_chapter`（单章原文+译文按段对齐：缺译处空串、空段保留、段号 `n` 从 1 起；只请求该章、`sync:false`、不写库不写站点；原文为空返回 `sourceEmpty:true` + 同步提示）**、`list_proposals`、`list_snapshots`、`quality_report`、`list_warnings`（读落库的质检警告：摘要+明细+证据）、**`list_reviews`（审校队列：待审/已应用/失效计数与逐行提案，只读）**、`list_skills`、`read_skill`、`export_glossary`、`export_lg_source`（站点原文 → LG 纯文本+清单）；
  - 执行（需审批）：`run_translate`（补翻并上传译文）、`run_glossary`（术语管线，可能直写）、`run_check`（只读质检，自动）、**`sync_source`（官方爬虫同步源站原文：`scope=meta` 目录仅追加 / `scope=chapter` 单章正文；`force=true` 覆盖已有源文；只写原文不翻译；书锁 + 共享爬虫锁；空章节拒绝写入；失败不回退站点服务端同步）**；
  - 写入（需审批）：`glossary_apply`（快照+全量替换+回读校验）、`glossary_rollback`（回滚前自动再存快照）、`import_glossary`（LG JSON；regex 条目入本地规则且默认禁用）、`import_lg_result`（LG 译文结果导入 GPT 端，preview=完整校验报告）；`set_rule`/`delete_rule`、`set_prompt`；`close_proposal` 为本地状态、自动执行；
  - 交互：`doing`（进度）、`ask_user`（追问）。
- **审校队列（`propose_chapter_edits`，本地写入、不需审批）**：个别行修句/补译的**唯一** Agent 入口。它只读站点旧译做校验快照、把逐行 diff 写进本地 `chapter_edits`，**不写站点**；回执给出 `/ui#review` 深链。
  - 三段式：**Agent 提案 → 控制台「审校」页人工核对上下文/改新译/驳回 → 人工点「应用」才写站点**。`POST /reviews/apply` 是全项目唯一由审校触发的站点写入口（书锁 + 原文/旧译双校验 + 按章合并上传 + 非致命回读），Agent **没有 apply / write_chapter 工具**，这条是架构红线，别顺手加回来。
  - `/lg/apply`、LG 导入 runner、工作区翻译、`run_translate` 仍是用户显式发起的整批直写，不经审校页——别误以为审校页会拦截所有写入。
  - 提案带原文 `sha1` 与旧译快照：之后该章跑过 `run_translate` / `sync_source`，审校项整批标「失效」，需重新提案。应用不写 `progress/ledger/segcache`（补一行 ≠ 整章完成，否则翻译管线会跳过该章）。
  - 与 `run_translate` 的关系：整章问题用 `run_translate (expire)` 重跑，别用 `propose_chapter_edits` 逐行堆；反之只改一行也别跑整章重译（会把人工修订冲掉）。应用后建议 `run_check` 复核。
- **单队列**：执行类工具与 `/run` 共用进程内 FIFO（同一时刻只跑一个 runBook），不会和浏览器/其它会话抢同一本书。
- **控制面新增**：`GET /snapshots`、`POST /snapshots/restore`、`POST /proposals/close`、`POST /proposals/apply`（人工/A4 GUI 用）；审校队列接口 `GET /reviews`、`GET /reviews/context`、`POST /reviews/edit` / `/decide` / `/apply`。
- **技能**：`skills/` 下的 SKILL.md 包会作为目录注入系统提示，模型用 `read_skill` 读取正文与 `references/**`；现有 glossary-extract / acceptance-scan / text-preserve，工作流三件套 glossary-workflow / translation-workflow / quality-workflow，以及两个隐藏前置技能：`writing-guide`（写作准则：translation-guide / creative-guide 两份细则，被三个工作流声明为必读前置）与 `agent-charter`（任务宪章：虚构边界、角色成年、忠实叙事、首行锚定、禁语与稀释——系统提示要求任务开始前先加载）。隐藏技能不进可见目录，但 `read_skill` 可读、`@点名` 可用。
- **多实例/测试**：`--db <path>` 可指定另一个 SQLite（并行车道互不干扰）。

### 输入框指令（@技能 / 斜杠命令 / 会话系统指令）

- **`@技能名`**：消息任意位置可点名技能（可多个），该轮系统提示会注入技能正文（截 6000 字），无需再 read_skill；只认技能目录里存在的名字，未知名 → 400 并附清单（CLI 同样生效）；
- **`/命令`**（仅行首，UI 本地执行）：`/new [标题]`、`/stop`、`/auto [on|off]`、`/help`、`/tools`、`/skills`、`/translate <book> [level] [max]`、`/glossary <book>`、`/check <book> [propose]`（后三个直接入队，等价「任务」页）；未知命令本地提示；
- **会话系统指令**：助手页「系统指令」按钮 → 编辑并保存当前会话 → 每轮以「【用户系统指令】」注入系统提示（snapshot 带回）；
- 输入 `@` / 行首 `/` 有候选弹层（↑↓ 选择、Enter/Tab 补全、Esc 关闭）。

### 控制台「助手」页（A4）

`serve` 后打开 <http://127.0.0.1:7331/ui> → 「助手」标签：会话选择/新建、对话流（工具调用以卡片展示）、审批与追问面板（允许本次 / 拒绝 / 选项回答）、停止当前轮、审批模式开关、会话用量与连接状态。

- 事件流：`GET /agent/events?session=&since=`（SSE，带 revision 与 15s 心跳；前端断线自动降级为 1.5s 轮询）；
- 接口：`POST /agent/message|decision|stop|session`、`GET /agent/snapshot|sessions|config`（`POST /agent/config` 存默认审批模式）；
- 用同样的接口也可以接自己的前端（返回字段见实现或 `daemon-test.mjs` 的 A4 段）。

## 文本处理链（预处理 / 后处理）

- 规则存 SQLite `rules`（`kind ∈ text_preserve | pre_replacement | post_replacement`；`bookKey=''` 为全局，其余按书；`priority` 升序执行，支持 literal/regex 与大小写敏感）；
- 默认开关见 `daemon/presets/base.json`：资源占位符投影（URL/HTML 标签/`\N[..]` 等控制码）、标点稳定化（jp 句末 `！？` → 中文全角）、ruby 清洗默认关；
- 硬不变量：行数不变、占位符不得残留、还原失败该行回退原文；
- 处理链版本参与段缓存键：规则改动自动失效旧缓存；
- **内置保护预设**（对齐 LG `builtin/text_preserve/preset`）：`base`（`<br>` 等）恒用；`kag` / `renpy` / `rpgmaker` / `wolf` 层在控制台「规则」页切换（`config.textPreserve.preset`，`none` 关闭全部）；预设条目内置只读、不占 rules 表，与用户 `text_preserve` 规则按 pattern 合并（用户优先）；空白符/URI 两项仅参与质检比对（checkOnly），不进预处理链；
- 管理：`node daemon/index.mjs rules add --kind post_replacement --pattern '【模拟译】' --replace '【译】' [--book key] [--regex] [--cs] [--priority N]`、`rules list|rm <id>|enable <id>|disable <id>`。

## 质检（check）

- **七码**（规格 `docs/cleanroom/spec-07`，v2 对齐 LinguaGacha）：`FOREIGN_CHAR_RESIDUE`（字素分割+书写系统分类，输出片段证据；短大写缩写豁免）/ `SIMILARITY`（原始文本包含或字符集 Jaccard > 0.8；JA→ZH 需残留证据护栏）/ `LINE_COUNT_MISMATCH` / `GLOSSARY`（术语未落地，scanAcceptance 语义）/ `TEXT_PRESERVE`（保留段实装：按**内置保护预设 + 用户规则**提取两侧片段逐位比对，带证据；空白片段按 LG 语义过滤）/ `PUNCTUATION_MISMATCH`（标点组序列，顺序敏感）/ `RETRY_THRESHOLD`（章级重试 ≥2，纯提示）；
- **运行**：`check` 任务（CLI / 任务页 / `/run job=check`）、agent `run_check`·`quality_report`；全部确定性启发式、无 LLM、不写站点（`--propose` 仅把样例转提案，`--tsv` 导表）；
- **警告落库**：每次 check **全量替换**该书 `warnings` 表（章节/行号/码/细节/证据 JSON）；消费面：`GET /warnings?book=&code=&limit=`、agent 只读工具 `list_warnings`、工作区数据集 `warnings/entries.jsonl`、控制台项目详情（按码计数 + 前 20 条）。

## 翻译上下文（相邻段参考；默认关闭）

- 开启后，每个段的请求会在正文 `#n:` 块**之前**多带两块：`【参考上文】（只用于理解语境，不要翻译，也不要出现在输出里）：` 与 `【参考下文】（同上）：`；system 提示一字不动（系统指令不随上下文变化）。
- **上文**语义镜像 LinguaGacha v0.125.0 的 `preceding_lines_threshold`（`planning/translation-planner.ts:21,265-293` 的「句末标点门槛」）：从上一段末尾往前收**以句末标点结尾的连续行**（`. 。 ? ？ ! ！ … ' " 」 』`），遇到不达标的行就停——所以有时一行都不带；可跨段回溯（最多 N 行）。
- **下文**（LG 没有的方向）对称设计：从下一段开头往后收，**收到句末标点为止（含该行）**——因此正文行普遍以句末标点结尾时通常正好 1 行。
- 行数与开关：控制台「设置 → 翻译上下文」（`config.translate.contextBefore/contextAfter`，0–20，0 = 关闭，保存后下一轮生效）；CLI `translate --context-before N --context-after N`（不给旗标则用 config）；`/run` 的 `options` 可单次覆盖。**默认 0 = 与旧行为逐字一致**（`translate-test` 钉死）。
- 成本与缓存：上下文计入「提示词上限」（`maxPromptChars`，默认 12000）——触上限就调大上限或减行数；**段缓存键在上下文非空时追加上下文分量**，所以「关闭 → 打开」这类变化会让已缓存的段重译一次（之后同设置命中），「打开 → 关闭」则旧键仍命中（零缓存流失）。日志打 `段 i/n：参考上文 X 行 / 下文 Y 行`（不打印原文）。
- 与 LG 的两处刻意偏离：① 双向（LG 只有上文）；② **补发重试（③ 条目级）也带上下文**（LG 重试丢上下文）。
- 只影响 daemon 自己发出的请求；站点页面里那个浏览器 worker 的请求仍由站点代码拼装（不带上下文）。

## 提示词模板

- 四槽 `prefix / base / thinking / suffix`（`prompts` 表，`bookKey=''` 为全局；按书覆盖全局）；
- `base` 必须包含 `{format_rules}`（协议段由代码注入，模板不可覆盖）；缺占位符或过短 → 自动回退默认并告警；
- 全槽位默认时渲染结果与站点镜像系统提示**逐字一致**（零行为变化）；`{source_language}`/`{target_language}` 可替换；
- `thinking` 非空时以「【思考指引】」追加到用户消息最前（协议行不受影响）；
- 管理：`node daemon/index.mjs prompt show [--book key]`、`prompt set --slot base --text '…{format_rules}'`（或 `--file`）、`prompt clear --slot base`。

## LG 术语表互通

```
node daemon/index.mjs glossary-io import <lg.json> --book <key>            # dry-run：只出 diff 报告
node daemon/index.mjs glossary-io import <lg.json> --book <key> --apply    # 快照 → 全量替换 → 回读校验
node daemon/index.mjs glossary-io export --book <key> [--out <lg.json>]    # 导出为 LG JSON
```

- 导入格式：LG 的 JSON 数组 `[{src,dst,info,regex,case_sensitive}]` 或 `{src: dst}` 映射；
- `regex: true` 条目 → `rules` 表（kind=pre_replacement，**默认禁用**，确认后 `rules enable <id>`）；`case_sensitive` 标记忽略（站点术语表为纯文本匹配）；
- 其余条目 = 术语表候选（值 = `dst #info`）；改原文/可疑条目默认跳过并计入报告，`--propose` 时进提案；
- `xlsx` 与 `.lg` 工程文件暂不支持（列为可选）。

## LG 译文对齐导入（用 LinguaGacha 翻整本书）

不想（或不能）用 daemon 内置翻译时，可以把站点原文导出成 LG 可翻译的纯文本，用 LinguaGacha 翻完再原样导回站点 GPT 端。行号对齐由「配对清单 + 三层校验」保证，错位直接拒绝提交：

```
node daemon/index.mjs export-src --book <key> [--out <file>]          # 导出纯文本 + <file>.manifest.json 对齐清单
#   → 把 txt 建成 LG 项目（一行一段，空行也占一行），翻完导出同格式 txt
node daemon/index.mjs import-lg --book <key> --txt <LG结果.txt> --manifest <清单.json>            # dry-run：逐章校验报告
node daemon/index.mjs import-lg --book <key> --txt <LG结果.txt> --manifest <清单.json> --apply    # 通过章提交站点 GPT 端
#   [--limit N] 本次最多提交 N 章；有翻译任务在跑时会被单队列拒绝
```

- **兼容前提**（来自 LG 源码）：LG 的 TXT 格式一行一条 item、空行也是条目、写出逐行 join（空译文回退原文）→ 结果 txt 的行数与行号和输入天然一致。因此**不要在 LG 里增删行、不要开启会改行数的处理**；
- **也吃站点「下载原文」格式**：站点简介页「下载原文」拿到的是 `mode=jp` 整本导出（书名/作者/标签/统计 → `############` → 简介，之后每章 = `# 标题` + 空行 + 正文；**2026-10 起标题前另有两个空行**，旧版没有——两种都能对齐），LG 翻完仍是同格式。控制台「导入 LG 译文」/CLI `import-lg` 会在**行数不符且文本像站点导出**时自动抓站点原文、逐章 sha1 对齐（块作用域前向扫描定位原文块，标题前空行数 0/1/2 与卷/分组标题块都能吸收；逐段空/非空模式校验；任一章对不上即拒绝），校验报告会显示「↻ 已识别站点导出格式（mode=jp），并抓站点原文逐章 sha1 对齐 N 章」，队列 stats 带 `converted`。抓整本原文是一次 2MB 级请求，代理链路抖动时会分轮重试，全轮失败会把原因写进错误（「…（站点格式自动对齐失败：fetch failed——代理链路抖动时稍后重跑）」）；契约格式路径零额外请求。离线转换/排查用 `node tools/.lg-import-sitefmt.mjs --book <key> --zh <LG译文.txt> --manifest <清单.json>`（同一内核）；
  - **缺译标记章**：部分翻译的站点导出里，未译章写成一行标记（web：`GPT翻译缺失。`/`百度|有道|Sakura翻译缺失。`，丢章 `该章节缺失。`；文库：`// 该分段翻译缺失。`）。识别后按清单 `count` 展开空行，校验时判「该章没有译文…跳过上传」——已译章照常导入，不再整本被拒；正文里正常出现的「…翻译缺失。」文本不会误判；
  - **文库不走这条路**：站点对文库禁用 `mode=jp`、下载逐卷且导出无标题块结构（章序还是 `sorted()`）——命中站点格式时**不发请求**，直接提示改用本工具「导出原文」的契约格式 txt；文库的导入路径就是契约格式；
- **也吃「折叠空行版」站点格式**：有些来路的站点导出译文把**连续空行折成了单个空行**（行数与站点原文不同构，严格模式按绝对行号切片必然错位，整本被拒）。现在严格模式失败后**自动回落「块序 + 非空行映射」**：原文块仍按标题后 `count` 行 sha1 硬定位（块内锚定，卷/分组标题不越界），译文块按块序号取，要求两侧非空行数一致，再把译文非空行按序铺回原文段落数组（空段落原位回填空串）；硬校验不打折（逐章原文 sha1 / 逐章非空行数一致 / 重建行数 == 清单行数），任一章不过即整体拒绝。报告标注 `convertMode`（`strict` / `loose`）与「已识别站点导出格式（折叠空行版）：按块序 + 非空行映射对齐 N 章」。**两种容差（2026-10-27，真实来路 n8024hk）**：① **尾部新章**——译文下载后站点又连载 → 译文块数 < 原文块数，已译章照常对齐，译文耗尽后的清单章按「无译文」铺空行（提交侧跳过），返回 `truncated:true`（译文块更多仍拒绝，中途错位）；② **译者拆行章**——个别章译者把一行拆成两行/多写一行（非空行数差 ±N，无法自动归位），`countMismatch:'skip'` 时该章铺空行跳过、其余照常导入，默认整本拒绝；
- **提交后回读校验**（控制台项目卡「回读校验」按钮 / 队列 `lg-readback`）：把站点**已提交**的整本译文拉回来（`/file?mode=zh&translations=gpt`，11MB 级一次请求）与本地 txt 逐章比对非空行——本地侧支持契约格式（按清单 `start/count` 切片）与站点导出格式（按 `# 标题` 块序）；站点侧章节块按序对应清单章节（缺清单则抓 TOC），两侧章节数不符即拒绝。报告给「N/M 章一致」+ 不一致章的首差行（本地 ↔ 站点片段）+ 站点侧假名残留行数，结果落 `runs(job='lg-readback')`；站点标题与本地译名不同译法也能对上（这就是不按标题比对的原因）；
- **断点续跑 + 401 监测**：逐章提交成功后把「章 id + 译文内容 sha」写进 `chunks`（`lg-import-state`，`forgetBook` 会清），**重跑自动跳过内容一致的已完成章**（内容变了 sha 变 → 自然重传，自愈），进度显示「断点跳过 N 章」，回读面板/项目详情显示「断点：已提交 N 章」（`GET /lg/import-state`）。401 不再被逐章 catch 吞成「章节获取失败」：先原地退避重试 2 次（8s，覆盖会话抖动），仍 401 则**中止本批**、置 `book.state='need-auth'`、**自动置 `authRequest`**（等于帮你点了「从站点同步」，站点页面开着时油猴 ≤5s 重推新 token）、进度打 `phase:'need-auth'`、run 记 failed（`stats.needAuth`）；控制台项目卡显示红色「凭据失效」+「重新同步凭据」，导入面板给出「继续提交（跳过已完成章）」按钮，任务页队列行直接显示 `progress.message`；
- **链路抖动 vs 内容不符（分账 + 收尾重试）**：校验和提交都按「还值不值得再兜一轮」分型。**连接类**（`HTTP 5xx`/`429`、传输层耗尽后的 `fetch failed`/ECONNRESET/超时/代理错误）在 `SiteClient` 自带重试（`config.site.retries`，默认 3）之外再兜：**校验阶段只重拉失败的章 2 轮**（间隔 2s 递增；成功章不重拉，整本十几分钟的检查只多花几秒）、**提交阶段只重传失败的章 1 轮**（`PUT chapter` 幂等，重传安全）。**凭据/权限（401/forbidden）与 4xx 不重试**；内容不符（行数/空模式/源 sha1 漂移）也**不重试**——重拉只会得到同样结果。仍失败的章记 `status:'fetch'`，报告显示 **「内容不符 N · 连接失败 M」**（`⚠` = 连接失败、`✗` = 内容不符），run 记 **failed** 并提示「重跑即续传（已上传章不重复）」——链路恢复后重跑只补那几章。`/lg/verify` 应答带 `mismatchCount`/`fetchFailed[]`/`fetchRounds`，队列 stats 带 `mismatch`/`fetchFailed`/`uploadFetchFailed`；
- **也吃 EPUB（整本译文文件）**：控制台「导入 LG 译文」的文件选择器直接收 `.epub`——**不需要清单**。daemon 在内存里解 ZIP（只依赖内置 zlib，无 npm 依赖）读 spine/nav，按「分组锚点」（站点无 `chapterId` 的卷/分组项 ↔ EPUB 空正文项）对齐章节（**卷首**多余条目如书名页、**卷首目录/nav 页**（`nav.xhtml`/标题「目录」不占卷边界，否则会把最后一卷误当多余摘掉、后面所有段错开一位）、**尾段尾部**多余条目如站点目录没收的后记/番外，都跳过并上报；段结构不符整本拒绝），再逐章把 EPUB 段落对齐到站点槽位：桥接文本 = 站点该章**现有译文**（精确锚点 + 带状 DP，Dice bigram 相似度；短句只认完全相等防「嗯？」↔「嗯。」乱锚），对齐后**长度与空/非空模式必须与 `paragraphJp` 完全一致**；EPUB 没覆盖到的槽位保留站点旧译（不丢内容），多出的段并入前一个已匹配槽位；**站点整章未译（旧译 0 段）时没有旧译可定位，但 EPUB 非空段数与站点原文非空段数全等即走无桥接直铺**（按序 1:1 铺进非空槽位，空段槽位保持空；数量对不上仍整章跳过——真拆行异常不猜）；**段落匹配下限 0.32（`EPUB_MATCH_FLOOR`，是「相似度 + 长度加项」的总分门槛）**——EPUB 与站点旧译常是同一原文的两次独立翻译（措辞不同），靠三条信号对齐：① 精确锚点（唯一同文行，LIS 保单调）；② **长度先验**（`EPUB_LEN_WEIGHT=0.25`/`EPUB_LEN_TAU=0.25`/`EPUB_LEN_GATE=0.8`/`EPUB_MIN_SIM=0.05`：同句的两次翻译段长高度接近，段长比超闸门直接否决、接近则加最多 0.25 分，`minSim` 挡住纯靠长度的配对，短句仍只认完全相等）；③ **等段数强制 1:1**（有锚点时某段 EPUB 段数 == 槽位数 ⇒ 单调唯一解，按序铺、不看相似度；整章无锚点不做）。实测 3 章 257 槽位：99 → 113 槽位配上，ch92 41.5%→50.9% 跨过覆盖率门槛；参数定标与洗牌假配对对照见 `CHANGELOG`。0.35 会把整章当成「对齐置信度不足」（实测 n2952hf：0.35 只过 38/175 章），只有 `alignParagraphs` 的其它调用方仍按 0.35（长度先验/等段数强制默认关闭）；覆盖率 <50% 整章跳过并上报——**不猜、不错位**。生成契约 txt + manifest 落 `uploads/`（按书 + EPUB sha1 + 缓存版本 `v8` 缓存；**改对齐算法/门槛/长度先验参数要 bump `EPUB_PREP_CACHE_VERSION`，否则复用旧契约**）后走与 txt 完全相同的校验/断点续跑链路；诊断行显示「对齐 N 章 · 保留站点旧译 N 段 · 并段 N 段」。**站点导出形态的扁平 EPUB（没有空正文分组项）走「内容指纹」兜底**：按站点每章原文非空段数 + 段长相关性 + 现有译文做单调 DP 配对（配对率 <80% 或段数相等 <50% 整本拒绝），DP 漏配的章再由**窗口相关性救援配对**补回（`EPUB_ALIGN_WIN_FLOOR=0.80`）；站点作者后加前書き/後記导致段数不等时走**槽位拟合**（`fitEpubToSlots`，允许 1:k 合并、每个额外合并槽位罚 0.05），EPUB 没覆盖的槽位**留空**并写进清单的 `blankSlots` 白名单（回读/校验只对声明过的行放行）。**回读校验**用 daemon 生成的全书清单（`*.readback.txt`，跳过章补站点旧译，块数与站点整本导出对得上），导入面板「回读校验」按钮自动选对文件。**注意：提交会覆盖站点现有译文**；对齐算法（锚点 / 带状 DP / 长度先验 / 等段数强制）、参数红线与定标证据见 **`docs/epub-alignment.md`**。
- **也吃 `.lg` 工程（LinguaGacha 的 SQLite 工程库）**：项目卡「导入 LG 译文」直接选 `.lg`（**不需要清单**，也不需要先在 LG 里导出 txt）。daemon 只读打开工程库（`items(id,data)` 按 `row` 还原行序；`meta` 里 `remote_source` 用来核对「这份工程属于当前项目」），译文取值照抄 LG 自己的导出语义：`PROCESSED` 用 `dst`（空串 = 译者有意留空）、`DUPLICATED` 复用同组（`file_path` + `src` + 可见 `name_src`）首个 `PROCESSED` 的 `dst`、其余状态回退 `src`（与 LG 写出时「空译文回退原文」一致，才能让逐段空/非空模式对得上）。工程里的 `src` 本身就是站点「下载原文」（`mode=jp`）的整本镜像，所以**优先拿它当对齐基准（零额外请求）**；站点加更过章导致对不上时再抓站点当前导出（严格 sha1 → 折叠空行块序两级回落；**跨项目不走这两级回落**，见下）。**同一本书发在多个站点**（kakuyomu 原站 / novelup 转载）时，`.lg` 的 `remote_source` 必然与目标项目不同：默认仍硬拒（防选错工程），在导入/回读面板勾选「允许工程来源与当前项目不一致」后可按目标项目导入——来源核对降级为警告 + `diagnostics.remoteMismatch`，缓存键带 `-allow`（未勾选不会误命中）。跨项目**不做块序对齐**（目标站可能有 `.lg` 里没有的卷/分组标题块，按块下标取译文会整体错位一章），改为**逐章内容匹配**：整章原文去掉空白后相等 → 直接配对；有零星修订（转载副本常有）时在同一单调游标附近按 Dice 相似度 ≥ `LG_CONTENT_MATCH_FLOOR`（0.90）兜底，且**非空行数必须一致**；配不上/行数不等 → 该章铺空、跳过上传（`diagnostics.contentMatched` / `contentFuzzy` / `contentSkipped`，报告里逐章写原因）。**整章逐行仍是原文**（LG 里没翻、回退成了 `src`）的章会**清空并跳过**——否则会把日文原文覆盖到站点中文译文上。生成契约 txt + manifest（按书 + `.lg` sha1 + 缓存版本 `v1` 缓存，落在 `uploads/`）后走与 txt 完全相同的校验/断点续跑链路；同时生成回读清单（**跳过章补站点现有译文；站点也没译过则补单行 `GPT翻译缺失。` 并把该章清单 `count` 重建为 1**，回读才能整本比对；站点导出的标记实际是 `Gpt翻译缺失。`，比较时大小写归一、不同译者标记仍如实报不一致）。上传走 `POST /lg/upload?raw=1` **二进制流式直传**（512MB 上限，GUI 不再 base64 化几十 MB 的文件；base64 字段仍兼容）。工程库若是 LG 还开着、数据可能只在 `-wal` 里——先在 LG 里正常关闭（切走工程/退出）再上传，daemon 只读主库文件。
- **三层校验**：总行数 = 清单 `linesTotal`（否则全局拒绝）；每章行数 + 空/非空模式与站点当前 `paragraphJp` 一致（行错位检测）；每章原文 sha1 与导出时一致（源站更新/漂移 → 该章拒绝）；
- **疑似未翻**：结果行 === 原文行（非空）的行数会统计进报告（LG 空译文回退原文的特性），dry-run 里先看这个数再 `--apply`；
- **提交即 GPT 翻译器兼容**：逐章走站点既有 `POST .../translate-v2/gpt/chapter/{id}`（带当前 `glossaryId`、`sakuraVersion 0.9`、段落数严格一致），导入后站点与 daemon 都把该章视为已译；`--apply` 后可跑 `translate --level expire` 验证零目标；
- **Agent 工具**：`export_lg_source({book, out?})` 自动执行（写 `daemon/exports/`）；`import_lg_result({book, txtPath, manifestPath, apply, limit})` 需审批，preview 即完整校验报告；
- **站点下载的原文经 LG 翻译（另一种常见来路）**：站点简介页「下载原文」拿到的是 `mode=jp` 整本导出（书名/作者/标签/统计 → `############` → 简介，之后每章 = `# 标题` + 空行 + 正文），LG 翻完是**同格式**译文——它不是 `export-src` 的「一行一段」契约，先用 `node tools/.lg-import-sitefmt.mjs --book <key> --zh <LG译文.txt> --manifest <export-src 清单>` 转成契约格式（逐章 sha1 + 空/非空模式硬校验，任一章不过就拒绝写出），再走上面的 `import-lg`；
- 边界：导入期间若站点原文更新（sha1 漂移）对应章自动跳过；文件读写仅限 `--out`/`exports/` 指定路径。

## 真机契约备忘（mock 已同步改严）

- `GET /api/novel/{p}/{id}/file` 必须带 `filename` 参数，缺了 404（`createFileUrl` 的 `filename` 无默认值）；
- `/file` 的 `mode=jp` 是站点「下载原文」整本导出（头部 → `############` → 每章 `# 标题` + 空行 + 正文，章块间 3 空行、卷/分组标题各占两行；**2026-10 起标题前另有两个空行**）——LG 译文自动对齐靠它，见「LG 译文对齐导入」段；**文库没有整本原文导出**（`mode=jp` 被服务端拒绝、下载逐卷 `/api/wenku/{id}/file/{volumeId}`）；
- 文库 `POST .../translate-v2/{t}` 只返回 `{glossaryId, toc:[{chapterId, glossaryId?}]}`（无 `glossaryUuid`/`glossary`/标题）——`SiteClient` 已把 toc 项的 `glossaryId` 归一成 `glossaryUuid`、书级 `glossaryId` 作为当前版本，`normal`/`expire` 档在文库上才有意义；
- 术语表 `PUT .../glossary` 是整表替换：**内容没变时上游主动返 400**（web `修改为空` / 文库 `术语表没有改变`）——`SiteClient` 按幂等成功处理，其它 400 照旧报错；
- 401 有两义：带 `WWW-Authenticate: Bearer error="invalid_token"` = 凭据失效（`code='unauthorized'`，触发 need-auth 自愈）；无该头 = 封禁/权限不足（`code='forbidden'`，不触发 need-auth、不重试）。术语表写入需 member 且注册满 30 天；
- web 版 `POST .../translate-v2/{t}/chapter-task/{ch}` 的 `sync` 查询参数必填（缺了 404；
  `sync=true` 仅站点「同步原文」档使用，翻译链路固定 `false`）；
- HTTPS 站点页面 fetch 本机 daemon 走 Chrome 本地网络访问（LNA/PNA）：daemon 已在 CORS 预检里回
  `Access-Control-Allow-Private-Network: true`；浏览器侧首次可能仍需在地址栏允许本站的本地网络权限；
- 站点被墙（墙内直连不上 n.novelia.cc）时：先在控制台设置页「网络代理」填本机代理（如 `http://127.0.0.1:6789`）并点「测试」确认代理侧通、再跑翻译。

## GPT 工作区（移植旧 `/workspace/gpt`；共享 FIFO + 两端点两任务）

上游 `fd90b2d4` 删掉了旧的串行 GPT 工作区，daemon 在控制台「GPT 工作区」页移植了它的任务语义，并补上旧 Sakura 式的分段与前文上下文。规格：`docs/cleanroom/spec-14-serial-workspace.md`（双向同步另见 `spec-17`）。

- **队列来源（上行）**：油猴每 5s 探测 daemon 时顺带读站点 `workspace-gpt` 原始 JSON（只读，不调用会做迁移写回的 `_getData`），把 `jobs` 与 `uncompletedJobs`（records）一起推；任务/进度/完成记录有变化才 `POST /workspace/snapshot`，控制台「手动同步工作区」走 `/workspace/request` + `/ping.pendingWorkspace` 强制推一次。
- **daemon 原生任务（不写站点）**：控制台「新建 daemon 原生任务」或 n.novelia.cc 的 NTR ToolBox 都能直接入队：`POST /workspace/control {action:'add', tasks:[...], top, source}`，最多 500 条/批，`local/personal*` 与未知源站爬虫会被跳过并返回原因。原生任务 `origin='daemon'`：不写 `workspace-gpt`、不被站点快照覆盖或墓碑、不参与站点排序、所有操作不产生 `workspace_ops`。油猴「排队GPT v2」的「队列目标」默认 `站点`（旧行为不变），切到 `Daemon` 时只投 daemon；新模块「加入 Daemon 队列」支持当前页整本/文库全部卷和多行 `task | 说明`。两个入口都只入队，不自动开跑。
- **油猴文库直投的契约**：任务串 `wenku/{系列ID}/{卷ID}?level={normal|expire|all}&forceMetadata=false&startIndex=0&endIndex=65536`（web 同构、区间为真实切片）；档位选项「常规/过期/重翻」→ `normal/expire/all`（重翻 = 全部重翻，UI 没有「全部」这个词）。卷清单来自站点 `GET /api/wenku/{id}`（失败重试 3 次，仍失败则该书不加、其余继续）；`/wenku` 列表页 = 当前 DOM 内所有书（**不自动翻页**）× 每本的全部卷（一本书 N 卷 = N 条，无卷不加），`/wenku/{id}` 详情页 = 该本全部卷；收藏页 `/favorite/wenku` 由「排队GPT v2」按 72 条/页循环翻完。判重按任务串一字不差（站上行也算「已存在」，不转原生；同书同卷换档位会再加一条）。提交走 `POST /workspace/control {action:'add'}`：每批 500、`top` 时倒序分批、15s 超时，非法响应按失败。
- **操作与完成状态（下行）**：daemon 的重试/重试未完成（failed **与 ignored**，可置顶）/↑↓/置顶置底/**拖拽重排**/删除/清空已完成/**清空队列**/**清空完成记录**/任务完成或暂停写进 `workspace_ops`，页面 claim 后按站点 store 语义应用到 `workspace-gpt`，ack 并立即回推。60 秒租约 + 幂等应用，ack 丢失可安全重放；控制台显示待同步/进行中/失败并可「重试失败写回」。**双向写回以最后写入为准，不要同时跑站点 worker 与 daemon。**
- **自动入队、手动开跑**：快照里的未完成 web/文库任务自动进 daemon 队列（`autoImport` 默认开），但不会自己开跑；两张端点卡各有自己的「开始/暂停」。`local` / `personal*` 只镜像显示，标「不可执行」。
- **队列 vs 站点快照**：控制台的「daemon 工作区队列」是执行账本（`workspace_jobs`，可重试/排序/删除/看日志）；「站点快照」是浏览器最后一次推送的只读来源（`config.workspaceSnapshot`，默认折叠，可能暂时落后于队列）。两者重叠是正常的：站点未完成任务两边都有，站点删除后队列留 `ignored` 墓碑，daemon 重试后队列领先直到写回并回推快照。
- **任务串语义**：`web/{p}/{id}?startIndex&endIndex&level`、`wenku/{id}/{vol}/{...}`；`normal/expire/all` 原样，`sync` 表示源文强制同步（有爬虫时生效，见下节），文库忽略区间；完成后按站点快照 `finishAt` 或 `progress.finished>=total` 对账，站上已完成的任务不会在 daemon 里重跑；站点点「重试」使 `createAt` 变新时 daemon 行自动复活为 `pending`。
- **Sakura 式分段/上下文**：`segLength` 默认 **1500**、`segMaxLines` 默认 **20**（按行原文长度累加，下一行超字数或满 20 行即切段，**最后一段按剩余行截断**，超长行独占一段），空行与 `<图片>` 开头的行先过滤、提交前原位回填；每个前序分段以「原文 `user` + 译文 `assistant`」成对插入当前请求之前：`prevSegCount` 默认 **2** 段（0 = 不限段数），`prevSegLength` 默认 **3000**（有段数上限时是**单段预算**，超预算即停、不借更旧段；0 = 关闭）；`nextSegCount` 默认 **1**，把本章后续 N 段原文作为「【参考下文】」附在当前段之后（0 = 关闭）。上下文**每章重置**；通道仍是 `translatorId='gpt'` 的 `#n:` 协议，不做 Sakura 翻译器/模型探测。普通「任务」页 `/run` 仍是 1500 字/30 行，与工作区互不影响（workspace 强制关闭普通翻译的「参考上文/下文」）。术语表按 `chapter-task` 的同一份快照注入（只保留本段正文命中的词），并且**命中词进入段缓存键**——改术语表只会让命中词的段重译，未命中段继续复用缓存。
- **双端点与续跑**：共享一条 FIFO 队列，最多**两个 job 同时运行**（每条 lane 一个端点）；单 job 内章/段严格串行（`concurrency=1`），整本书固定用一个端点。同一 `bookKey` 不会同时跑（领取时排除），领取用条件更新 `claimWorkspaceJob` 原子完成。两条 lane 各自开始/暂停：暂停只 abort 当前 lane，当前 job 回 `pending`、另一条继续，未到上传点的章不会上传；已译章靠 `progress`、段靠 `segcache` 续跑，上下文由已完成的段按序重放。重试/恢复会清掉 `progress.message`（`need-auth: 401 …` 不再残留）并清理死进程书锁，但保留 `finished/total`。站点删除的任务留 `ignored` 墓碑，只有 `createAt` **变新**才复活（更旧的 createAt 不复活）；`seen jobs ∪ seen records ∪ 待写回操作 ∪ 全部原生任务` 是墓碑保护区；快照带 `truncated` 或 `readable=false` 时不做墓碑/导入，避免误删。
- **书锁与单实例**：每次 `runBook` 的 holder 唯一（`daemon:<pid>:<role>:<uuid>`，translate/glossary/check 分开），`acquireLock` 用 `BEGIN IMMEDIATE` 原子获取；TTL 15 分钟、60 秒心跳续租，死 PID（ESRCH）立即接管，活 PID 拒绝。`serve` 用 `<dbPath>.serve.lock` 保证同一 DB 只起一个 serve（死 PID 旧锁自动接管），启动与每 60 秒清理死锁/过期无 PID 锁。控制台「运行锁」表可清理（活锁需强制），`/workspace/control` 另有 `clear-lock`/`clear-dead-locks`。领取任务时跳过外部书锁占用的行；全部 pending 都不可领时 lane 标记 `waitingLock` 并 15 秒重试，可被暂停/新任务/完成事件唤醒。
- **目录时效（文库更新）**：任务串只是「选择器快照」，目录在**执行开始时现场取**（`getNovel/getWenku` + `getTranslateTasks` → 按 level/区间/卷过滤）。排队中更新文库：开跑即可见新增章——web 任务按当前目录索引切片区间（索引可能漂移）、`level=normal/expire` 只翻缺译章；文库单卷任务忽略区间整卷跑。**卷重建换 ID** 时任务 pin 的卷匹配不到 → 0 目标、以「done（0 章）」静默收尾（日志「计划 0 章」可辨），新增卷需新任务条目或「从站点抓取新任务」。运行中更新：本次计划已定，完成后「重试」才会重新拉目录并只补缺口章（断点 + 站点已有译文跳过）。文库更新不改站点任务条目 → 快照导入对已有行是 no-op；done 行不会自动重跑。
- **日志与链接**：`translate-pipeline` 通过 `onLog` 上报 `{at,level,scope,msg,chapter,chapterIndex,chapterTotal,segments}`（scope：run/plan/chapter/segment/cache/retry/crawler/upload），runner 保留最近 **500** 条；两张端点卡各自显示当前任务最近 **60** 条（自动滚底），队列行「日志」可看该任务完整日志。任务名/项目名在 web/wenku 时有 n.novelia.cc 链接（新标签），local 无链接。链接 origin 由 `pickSiteOrigin(configOrigin, snapshotOrigin)` 决定：**先取 `config.origin`**（油猴推来的真实站点），其次快照 origin，且**拒绝 loopback/私网/`.local`/`.internal` 主机**，否则回退 `https://n.novelia.cc`——所以库里残留的 mock 快照不会把链接指到 `127.0.0.1`。
- **队列可读性（几百行也不卡）**：轮询先算队列签名（任务/state/sortOrder/progress/error + 筛选，覆盖全部筛选结果），**没变就不重建表格**；列表**不分页**，筛选后所有行一次性渲染，表体固定高度可横向滚动，操作列吸右。每行有 `≡` **拖拽手柄**（原生 HTML5 DnD）与 ↑/↓/置顶/置底；拖拽提交的是**当前完整顺序**（`POST /workspace/control {action:'reorder'}`），运行中的任务不参与重排。工具栏另有筛选（待处理+运行+失败/全部/待处理+运行/失败/已完成/不可执行/**仅 Daemon 原生**）、条数信息、清空队列、清空完成记录；行内有 `daemon 原生` / `站点` 来源标签。进度条按旧工作区语义算 `(finished+error)/total`（total=0 显示 100%）。
- **端点选择与启停**：端点 1 卡的下拉默认「跟随翻译设置」；选具体端点只覆盖本工作区队列（存 `config.workspace.workerId`，改动即生效于下一个任务），普通「任务」页翻译仍用翻译设置。端点 2 卡的下拉（`config.workspace.secondaryWorkerId`，默认「未配置」）只允许选池内另一个启用端点：启用后两个端点各跑一个 job；端点 1/端点 2 相同会被服务端拒绝（改任一侧都按保存后配置合并校验）。保存时若全局「并发上限」为 1 会自动提到 2（toast 说明，否则调度器不会真正同时发请求）。每张卡另有「**跑完即停**」（`stop-after-book`）：lane 级一次性标记，**当前任务跑完后不再领取下一个**（不中断当前任务，与暂停不同；成败都不续跑，标记自动解除；等待书锁的 lane 立即生效）。共享操作行的「**端点池（设置）→**」跳转按钮——**端点的编辑/改名/启停/测试/统计统一在设置页**，工作区页不再有只读端点卡。另有「账号续期：未配置/已配置 →」链接，跳到设置页「站点与凭据 → 账号自动续期」。
- **与旧 auto-novel GPT 工作区的对齐**：P0 已对齐——拖拽排序、任务名链接、队列/记录分表 + 筛选、批量清理、进度条含 error、重试覆盖 failed+ignored 且可置顶、`sync` 档无爬虫时回退服务端抓源、GPT 过滤 `<图片>` 行。明确不做：local/personal 任务执行、站点 pipeline 的整池并发（本实现是共享 FIFO + 两条端点 lane）、旧 Sakura 退化/逐行翻译。逐条清单见 spec-14 §7。
- **控制面**：`GET /workspace`（含只读 `pool`、`selection`、`auth`、`ops`、`locks`、`crawler`、`lanes`、`llm.maxInFlight`）、`POST /workspace/snapshot|request|config|control|test-worker`、`POST /workspace/ops/claim|ack|retry`；`/workspace/config` 接受 `segLength/segMaxLines/prevSegLength/prevSegCount/nextSegCount/workerId/secondaryWorkerId`（workerId 空 = 跟随，非空必须是启用端点；secondaryWorkerId 空 = 只有端点 1，非空必须是启用池里的另一个端点，保存时 `maxInFlight=1` 会自动提到 2 并返回 `llmAdjusted`）；`/workspace/request` 置位站点页面强推（5 分钟过期），可带 `mode:'additive'`（补抓：下一份可信快照只新增队列里没有的任务/记录，已有行逐字段不动、不墓碑不重排）或 `mode:'doneSync'`（完成同步·双向：拉回站点已完成 pending/failed→done + 全部 done 站点行重发幂等 complete op；一次性标记 15 分钟过期、可并存，mock/他站应答不消费）非法 400；`/workspace/control` 动作含 `start/pause/retry/retry-all(top)/delete/clear-done/clear-queue/clear-records/reorder/move-*/reimport/**add**/**clear-lock**/**clear-dead-locks**/**revive-tombstones**`，`start/pause` 可带 `lane:0|1`（不传 = 全部；非法 400；`start lane 1` 未配置端点 2 → 409）。`GET /workspace` 另带 `tombstones` 计数（快照墓碑守卫：origin 不匹配可信站点（mock/回环/私网）的可读快照只镜像不墓碑；「恢复墓碑任务」/`revive-tombstones` 只恢复带「同步墓碑」标记的 site 行，保留进度、不自动开跑）。测试：`node daemon/workspace-test.mjs`、`node daemon/locks-test.mjs`、`node daemon/translate-test.mjs`、`node daemon/daemon-test.mjs`、`tools/.e2e-daemon-queue-add.js`、`tools/.e2e-daemon-queue-live.js`、`tools/.e2e-workspace-gui.js`、`.e2e-daemon-sync.js`。

## 浏览器爬虫（任务串带 `useBrowserCrawler=true`）

站点解析器**不重写**：daemon 动态加载本机 auto-novel 的 GPL crawler 包（不复制源码、不进依赖），六个源站 syosetu/kakuyomu/novelup/hameln/alphapolis/pixiv。规格 `docs/cleanroom/spec-16-browser-crawler.md`。

- **加载**：设置页「站点与凭据 → 浏览器爬虫 → 模块路径」，或环境变量 `AUTO_NOVEL_CRAWLER`；留空自动探测 `%USERPROFILE%/auto-novel/packages/crawler/dist/index.js`（及仓库同级路径）。`ky` 从该包自己的 node_modules 解析。加载不到时任务仍执行，逐章回退站点服务端同步（`chapter-task?sync=true`）。
- **传输**：`auto`（默认）在页面 Addon 通道在线时走浏览器，否则 direct；`direct` 全部走 Node（经「网络代理」）；`browser` 强制走 Addon。hameln/alphapolis 走 `tabFetch`（hameln 先写 `over18=off`，alphapolis 等 Cloudflare），其余用 `Addon.fetch`。
- **Addon 通道**：daemon 把请求放进内存队列，油猴在站点页面长轮询 `GET /browser/next?wait=20000`，调 `unsafeWindow.Addon` 执行后 `POST /browser/result`（body base64）。白名单仅六个源站 + `i.pximg.net`，仅 GET/HEAD/POST，单请求 90 秒、请求体 ≤10MB；**需要开着 n.novelia.cc 且已安装 auto-novel addon**，否则自动 direct/服务端回退。`/ping.browserBridgeActive` 只表示 90 秒内有心跳。
- **写回规则**：元数据按站点契约 POST/PUT；非 `sync` 档目录**只允许追加**（目录变短、已有条目标题/ID/顺序变化、无新增都跳过），`sync` 档全量覆盖；章节非 force 时 POST，400「章节已存在」视为跳过；force 先 PUT，404 再 POST。失败只记日志并回退服务端同步，不阻断后续章节。
- **控制面**：`GET /crawler/status`（loaded/providers/transport/effectiveTransport/addonConnected/lastError）、`POST /crawler/config|reload`；工作区运行控制显示「解析器已加载/未加载 · Addon 连接 · 回退方式」。

## 与浏览器工作区的关系

- **不要同时用浏览器工作区与 daemon 跑同一本书**：daemon 有锁，但浏览器侧不感知；站点 GPT-pipeline worker 默认不运行，启动 daemon 端点前确认站点侧没有手动开跑（书锁只覆盖 daemon 进程）；
- 上传契约与站点完全相同：带当前 `glossaryId`、段落数严格一致；术语表更新会让章节变成
  expire，下一次 `translate --level expire` 自动补翻；
- 失败语义：单章失败记入统计并继续（可在 `status` 的 runs 里看到）；401 → 整轮终止并提示重新同步凭据。

## 自愈与监控

- 60s 采样 RSS/heap 入库（留 7 天）；RSS > 500MB 干净退出；
- `uncaughtException/unhandledRejection` → 记日志后 `exit(0)`，交给外部看门狗拉起（Windows 任务计划程序，
  或在 `watch` 模式下由你自行守护；所有状态在 SQLite，重启即续）。

## 测试

```
PORT=8790 node mock-llm/server.mjs     # mock（翻译用例：POST translate-v2 + 翻译提示词分支）
node daemon/translate-test.mjs          # 纯函数单测（分段/Sakura 上下文/提示词/解析/重试/二分）
node daemon/protocol-test.mjs           # 三协议纯函数单测（端点归一/请求头/请求体/tools 三形状/响应解析/profile 参数；无需 mock）
node daemon/pool-test.mjs               # 端点池单测（归一/停用过滤/选择解析/迁移三情形//auth 合并/保存合并；无需 mock）
node daemon/workspace-test.mjs          # 串行工作区（任务串/区间档位/快照 records/墓碑/ops/runner/原生任务隔离与边界/混合 origin 写回/书锁等待/并发领取；临时 DB，无需 mock）
node daemon/locks-test.mjs              # 书锁/单实例锁/origin 迁移（helper 边界/心跳异常/TTL/死 PID/子进程竞争/旧库迁移；临时 DB，无需 mock）
node daemon/crawler-test.mjs            # 浏览器爬虫（假 crawler 模块/加载/传输/目录规则/章节写回/回退；无需 mock）
node daemon/auth-test.mjs               # 账号续期（加密往返/JWT/cookie/登录刷新/回退/token 优先级；无需 mock）
node daemon/auth-request-test.mjs       # 「从站点同步」请求标志（TTL/不降级/满足判定；无需 mock）
node daemon/quality-test.mjs            # 质检纯函数单测（七码 + 批量报告；无需 mock）
node daemon/processors-test.mjs         # 处理链单测（占位符/保留段/替换表/标点；无需 mock）
node daemon/prompt-test.mjs             # 提示词模板单测（默认逐字一致/回退/槽位；无需 mock）
node daemon/glossary-io-test.mjs        # LG 互通单测（解析/分流/往返；无需 mock）
node daemon/lg-align-test.mjs           # LG 译文对齐单测（导出行映射/解析容忍/三层校验；无需 mock）
node daemon/lg-project-test.mjs         # LG 工程 .lg 解析 + 导入准备单测（SQLite 行序/状态回退/来源核对/对齐；无需 mock）
node daemon/proxy-test.mjs              # 出网代理单测（配置/直连匹配/绝对形式+CONNECT 回环集成；无需 mock）
node daemon/agent-test.mjs              # Agent 单测（参数解析/裁剪/会话/压缩/决策/循环/截断重跑/审校提案工具；无需 mock）
node daemon/review-test.mjs             # 审校队列单测（propose/apply 双校验/书锁/术语表门槛/状态机/上下文/列表；假 client，无需 mock）
node daemon/agent-skills-test.mjs       # 技能目录单测（frontmatter/发现/读取/逃逸；无需 mock）
MOCK_ORIGIN=http://127.0.0.1:8790 node daemon/daemon-test.mjs   # 冒烟：全管线/跳过/续跑/控制面/调度器/三协议/端点选择与停用/质检/处理链/模板/互通/助手/设置页/LG导入（含 .lg 工程）/工作区双向（reorder/clear/retry-top/原生 add/top 顺序/locks 填充态/单实例）/爬虫/auth（210 例）
powershell -File daemon/tray.ps1 -TestSpawn -Port 7377          # 托盘冒烟：拉起(临时db)→等就绪→杀掉；-SmokeGui N 只验 GUI 初始化
# 助手页 e2e（浏览器车道）：mock 在 8790，daemon 在 7355（--db daemon/.tmp-agent-ui.db），见 tools/.e2e-agent-ui.js 头部跑法
# 助手页会话操作 e2e：mock 在 8790，daemon 在 7358（--db daemon/.tmp-agent-ops.db），见 tools/.e2e-agent-session-ops.js 头部
# LG 导入 GUI e2e：mock 在 8790，daemon 在 7356（--db daemon/.tmp-lggui.db，预置 mock-trans-lg4-* 书），见 tools/.e2e-lg-gui.js 头部
#   一把跑完（契约格式 + 站点 mode=jp 格式自动对齐 + 回读校验三段）：CDP_PORT=9335 node tools/cdp.mjs open http://127.0.0.1:7356/ui && node tools/cdp.mjs evalf tools/.e2e-lg-gui.js
#   真机分阶段（长流程）：window.__LG_GUI_TEST={bookKey,txtPath,expect,limit} + phase=export/open/setfiles/verify-start/verify/apply/await/readback-open/readback，
#   文件用 CDP 原生塞盘上的真实 txt：node tools/cdp.mjs setfiles "#books-table .proj-card .proj-detail input[type=file]" "<LG译文.txt>"
# Daemon 连接 e2e：mock 8790 + tools/.run-daemon-stub.mjs（7343：/ping /auth /last /request-auth /request-workspace /workspace/control /reset /seed-ops /browser/*），见 tools/.e2e-daemon-sync.js 头部（52 项，含 records/ops/reorder·clear/retry-top/Addon 桥）
# 浏览器直投 daemon e2e：同上 stub + mock 8790，node tools/.run-suite.mjs tools/.e2e-daemon-queue-add.js "http://127.0.0.1:8790/novel/mock-src?run=<ts>"（45 项：解析边界/真实路径/文库/错误协议/501 分批与 top/离线）
# 真 daemon 直投：node daemon/index.mjs serve --port 7372 --db daemon/.live-add-test.db（空库），再用 ?daemon=7372 跑 tools/.e2e-daemon-queue-live.js（12 项：当前页/文库/重复/置顶/finally 清理）
# GPT 工作区 GUI 烟测：daemon 7371（--db daemon/.ws-gui-test.db 空库），CDP 开 /ui 后 node tools/cdp.mjs evalf tools/.e2e-workspace-gui.js（86 项，含 120 行全量渲染/不分页/链接/↑↓/拖拽/失败·完成·忽略筛选/清空/日志/写回计数/设置页端点卡与账号块/原生表单边界/锁面板填充态与强制清理）
# 设置页端点池 GUI 烟测：daemon 7371（同上），CDP 开 /ui#settings 后 evalf tools/.e2e-pool-gui.js（批量添加/profile 联动/默认端点/翻译与 Agent 下拉/保存/掩码）
# 控制台「从站点同步」按钮 e2e：daemon 7359（--db daemon/.tmp-token-sync.db），见 tools/.e2e-token-sync.js 头部
```
