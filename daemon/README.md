# daemon —— GPT 翻译 worker（站点工作区兼容）

> 架构与设计决策总览见 [`docs/architecture.md`](../docs/architecture.md)（组件图/数据模型/子系统/ADR/测试矩阵）。

daemon 按章获取原文、分段翻译并上传，沿用站点的 `normal/expire/all` 档位、`#编号` 协议和术语表版本检查。普通翻译默认每段 1500 字、30 行，GPT 工作区默认 1500 字、20 行。上传后释放正文，SQLite 中的章进度和已验证的段缓存供续跑使用。

从旧版升级请先看[升级与历史译文复核](#升级与历史译文复核)，尤其是使用 Responses 流式翻译或在同一目录运行多个数据库时。

## 前置

- Node ≥ 24（用内置 `node:sqlite`；实验性警告无害）；
- 在控制台「设置 → 端点池」配置可用的模型。接口和限额见[调度与限流](#调度与限流)。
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

启动 `serve`，在控制台设置端点，用站点页面的「Daemon 连接」同步凭据。登记书籍后可用 `translate` 翻译，或向 GPT 工作区投递任务。

### 连接（端口 / 探测 / 同步来源）
- **端口**：设置页「连接」区改默认端口（**重启生效**）；托盘 `tray.ps1` 默认不传 `--port`（自读 config），`Wait-Ready` 跟随 `.serve-port`；显式 `-Port N` 仍可覆盖；
- **`GET /ping`**：无需凭据，返回 `{ ok, name, port, version }`——油猴角标与外部脚本探测用（带 CORS，走同一白名单）；
- **手动连接**会立即推送并提示结果。**自动同步**默认开启，首次静默推送，之后只有 token 或页面来源变化才推送，成功后提示一次。`/status` 和设置页能查看上次同步时间、来源和方式。
- **从站点同步**位于「设置 → 站点与凭据」。保持已登录的站点页面打开，安装新版脚本后刷新。控制台发出 5 分钟内有效的请求，页面约每 5 秒探测一次。即使关闭自动同步或指纹未变，页面收到请求后也会推送。遇到 401 也可通过这条路径刷新凭据。
- 同页重叠操作共用一次请求，按首次触发的方式提示。只有 HTTP 成功且 JSON 返回 `ok:true` 才更新指纹，失败后可用相同凭据重试。`POST /auth` 只接收 `{token, origin, auto}`，旧客户端附带的翻译器清单会被忽略。
- **站点地址**由控制台设置，默认 `https://n.novelia.cc`。同步凭据时，「上次凭据同步」记录的是页面来源，切换默认站点请在设置页修改 `origin`。使用本地模拟站时，先在独立测试 daemon 设置与页面完全相同的协议、主机和端口。地址不匹配时，正式 daemon 会拒绝测试页的凭据并继续等候正式站同步。
- **跨域白名单**：内置默认 `n.novelia.cc` + `127.0.0.1/localhost`（不可移除）；设置页「连接」区可加附加条目（hostname 或 origin，即时生效）。
- **账号自动续期**：站点 access token 只有 2 小时，浏览器不在时 daemon 会过期。设置页「站点与凭据 → 账号自动续期」（该分组的**第一个子块**，带状态徽标）填用户名/密码并「保存并登录」：daemon 调 `auth.novelia.cc` 拿 access + HttpOnly refresh-token（AES-256-GCM 加密存 `config.auth`，密钥 `daemon/.auth-key`，已 gitignore），之后每 15 分钟检查、剩余 <20 分钟或站点 401 时自动刷新，refresh 失效则用保存的密码重登；「自动续期」勾选/取消**立即生效**（`POST /auth/config`，不必重新登录）；`GET /auth/status` 只返回脱敏摘要，日志/界面不出现密码或 refresh token。换机或删了 `.auth-key` 需要重新输入密码（spec-18）。

## 控制台（设置 GUI）

`node daemon/index.mjs serve` 后打开 <http://127.0.0.1:7331/ui>。组织方式（LG 式）：

- 外观：**Windows 经典（PB/VB 年代）+ 扁平直角**——**灰打底**：工作区、侧栏、分组框、表格都是 `#c0c0c0`，字段白底（对话区是一块白底"文档窗口"浮在灰工作区上），1px `#808080` 描边、零圆角；**经典蓝只做点缀**：窗口标题栏与侧栏页眉用 VB6/Office97 蓝渐变 `#0a246a → #a6caf0`，悬停/选中藏青 `#000080` + 白字（导航、会话行、表格行浅蓝 `#d6e2f5`），主按钮与输入焦点藏青，经典提示条 `#ffffe1`。图标用系统自带的 Segoe MDL2 Assets 单色字形；经典体系只有浅色，**没有深色主题**；字体 Tahoma + Microsoft YaHei UI。滚动条两侧对称预留（`scrollbar-gutter: stable both-edges`）：助手页的消息列与输入框、以及各页的 980px 内容列都不会因滚动条出现而横移（否则右边会多出半条滚动条的空白）。

- **项目 = 登记的书**，是一级容器：任务派发、规则覆盖、助手会话都挂在项目下；
- 侧栏顶部「**当前项目**」切换器全站跟随（`通用` = 全局视角），选择持久化；顶栏显示当前项目；
- **项目**页：项目卡片（标题 / 来源 / 状态 / 已译章数 / 最近 run / 队列 / open 提案），操作 = 设为当前 / 派发任务 / **导出 LG 源文** / **导入 LG 译文** / 忘记；点卡片展开详情（进度明细、规则覆盖数、绑定会话可跳助手页）；URL 登记新项目也在此页；**项目很多时（可达上千本）列表窗口化**：顶部搜索框按标题 / key 过滤、默认只渲染前 60 张卡片（「共 N 个项目 · 当前显示前 M」，点「显示更多」翻页），避免一次性铺全部卡片+监听导致打开/展开卡死；卡片仅在摘要变化时才重建、窗口外的卡片连同定时器销毁；**无标题的书（切换器里显示成 `web:provider/id` 这类地址）**可在工具栏点「**一键刷新文件名**」从站点批量补书名（分批、带进度、凭据失效即停），或单卡点「**获取标题**」只补该本；
  - **导出 LG 源文**：逐章取原文写成纯文本 + 对齐清单（落 `daemon/exports/`，路径显示在卡片里；交给 LinguaGacha 建项目翻译，保持行数）；
  - **导入 LG 译文**：选 LG 导出的结果 txt（清单默认用本会话导出时那份，可另选覆盖）→「校验」逐章核对（行数/空行模式/源 sha1；连接类抖动标 ⚠「连接失败」并自动重拉 2 轮，内容不符才是 ✗；卡片里直接看到报告与「疑似未翻」行数）→「提交通过章」（可限 N 章）入队 `lg-import`，进度看任务页；上传的副本存 `daemon/uploads/`（可手动清）。与 CLI 的 `export-src`/`import-lg` 是同一套函数，行为完全一致；**站点简介页「下载原文」经 LG 翻译的整本 txt 也能直接选**（自动识别 `mode=jp` 导出格式并抓站点原文对齐，报告里会标注「↻ 已识别站点导出格式」）；**EPUB 译文也能直接选**（无需清单，daemon 自动与站点章节/段落对齐——详见下方「也吃 EPUB」）；**LinguaGacha 工程 `.lg` 也能直接选**（SQLite 工程库原生解析，按工程自带原文对齐——详见下方「也吃 `.lg` 工程」）；
- **任务**：派发 `translate / glossary / check`（档位、限章数、提案开关），书下拉默认当前项目；
- **审校**页可手动核对和应用修订，也可[授权子 Agent 逐章审校](#子-agent-自动审校)。可按目录选章、选整本或只复核勾选的待审提案。
- **GPT 工作区**使用本机队列，支持 2–8 条独立通道。同书互斥，每个任务内按章和段串行执行。可筛选、拖拽排序、预览、指定段试译、重试及查看日志。任务通过控制台表单或油猴直接加入。
- **规则**：pre/post 替换、保留段——列表 = 全局 + 当前项目条目（标注来源）；新增默认作用当前项目，「作用域」可切全局；
- **提示词**：**全局模板**（所有项目共用，LG 式）四槽编辑；按书覆盖仅 API/CLI 保留（高级用法，UI 不暴露）；
- **助手**：新会话自动挂当前项目；侧栏**只显示当前项目 + 未绑定（通用）的会话**（其他项目切到该当前项目才出现；当前打开会话所属项目始终保留），按项目分组；**运行中的会话行显示旋转圆环**（当前会话标题前也有小转圈；快照/SSE 活动事件即时点亮、`turn_end` 熄灭，既有会话再次运行同样生效；`prefers-reduced-motion` 时停止旋转）；顶部「项目 / 会话」下带搜索框（按会话标题/项目实时过滤，匹配数/总数、Esc 清空、折叠侧栏时隐藏）；绑书会话的系统提示注入【当前项目】，工具的 book 参数缺省即此书；对话区支持 markdown 渲染（代码块带语言标签与复制按钮）、每条消息的时间/token、工具调用折叠卡（状态点 + 参数/结果分区）、审批面板结构化预览、生成中光标与步数、智能跟随滚动 +「回到底部」、空态建议提示；窄窗口下侧栏自动收成图标条；顶栏「绑定：<书名>」徽标、状态栏「项目 <书名>」与侧栏会话分组标题里的书名都是**链接**（新标签打开对应站点页面；`bookKey` 生成 `/novel/{provider}/{id}` 或 `/wenku/{id}`，origin 取书自带 origin，回环/私网/mock 自动回退 `https://n.novelia.cc`）；
- **会话操作**：消息悬停可「复制」「编辑」（用户消息 → 内联编辑器「保存并重发/取消」）与「重新生成」（仅末条助手消息，丢弃该轮回答后以原文重跑，用户消息保留）；顶栏与侧栏会话行可「重命名 / 删除」（删除连带该会话的消息与审批记录；跑轮次中会被拒绝）。语义：编辑/重新生成都按截断点重跑（删除 seq ≥ 截断点的消息），若历史摘要跨过截断点则整段清掉（摘要由模型生成，无法重算）；
- **设置**对所有项目生效。可配置控制台端口和跨域来源、端点池、翻译和 Agent 的限额、助手审批与上下文、站点账号续期和请求重试次数、浏览器爬虫、网络代理及前端诊断。
  - 在端点池添加、复制、改名、停用或测试模型。测试可使用未保存的草稿。API Key 留空时按已保存的端点 ID 保留原值。「复制 API Key」仅供回环控制台使用，明文只写入剪贴板。
  - 点端点名称可快速分配给翻译、Agent 或前两个工作区通道。操作只更新选择和徽标，保留弹窗与其它草稿。重载时按已保存 ID 重新关联编辑目标。若目标已被删除，弹窗保留输入并提示冲突。修改后记得保存端点池。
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

## 调度与限流

翻译与 Agent 共用「设置 → 端点池」中的启用清单，各选自己的端点。选择失效时回落到首个启用端点。术语提取和核实跟随 Agent。固定端点遇到冷却时等待恢复，工作区也可显式选择轮转并限定子池。

**翻译与 Agent 分别计算并发、冷却和 RPM。** 两边都选同一端点时，峰值可能相加。例如两边各限 1 个在途请求，该端点仍可能同时收到 2 个。

| 设置 | 生效方式 |
|---|---|
| 并发上限 `maxInFlight` | 每个调度器默认 1。0 启用自动档，从 4 开始，限流时减半，连续成功逐步升至 16。降限时等待在途请求自然结束 |
| 单模型并发 `threshold.concurrencyLimit` | 和本调度器的并发上限同时生效，0 取消额外限制。旧 `concurrency` 字段只保留配置 |
| `rpm` 与单模型 `threshold.rpmLimit` | 各自按实际发送间隔计，0 不限。等待期间不占并发名额。探测、传输重试和 OAuth 刷新后的重发都重新排队 |
| 传输重试 `transportRetries` | 默认 3 次，等待时间同时满足上游重试提示、冷却与 RPM。取消排队立即生效，在途请求等传输结束才释放名额 |
| 提示词 `maxPromptChars` | 默认 12000 字符，超限告警。开启 `strictPrompt` 后超限会在发送前失败 |
| 输出上限 | 翻译、试译、术语和探测使用 `threshold.outputTokenLimit`。对话、摘要与标题优先用 `agent.maxOutputTokens`。0 逐级回落到任务、调度器及协议默认值 |

用量优先取模型返回值，缺失时估算。翻译和术语按运行、试译按操作、对话与摘要及标题按单次调用分开记录。OAuth 和 ACP 的服务端限制取决于实际发送的字段。

### 接口与模型设置

- **流式输出**仅支持 Responses。ChatGPT OAuth 强制使用流式。Completions、Anthropic Messages 和 Google 原生格式若在自定义请求体开启 `stream`，保存或测试时会指出冲突。意外返回 SSE 会报 `protocol_mismatch`。本机 ACP 单独调用。
- **Responses 断流**缺少完整终态时按传输预算重试，耗尽后该段失败。局部结束、`[DONE]` 或连接断开都不能确认整份响应已完成。残句和不完整的工具批次会被丢弃。明确拒译和长度截断由翻译管线处理，见 [spec-14 §3.6](../docs/cleanroom/spec-14-serial-workspace.md#36-段内缺行补发与二分兜底)。
- **OpenAI 官方预设**使用 `gpt-5-mini` 和 `minimal`，旧预设的 `none` 按 `minimal` 生效。遇到 `temperature` 或 `top_p` 冲突，检查采样设置及自定义请求体。第三方同名模型保留网关自身的配置。
- **Google 原生**的 Gemini 2.5 可留空使用默认，填 `-1` 动态调节，或指定预算。Flash 支持 0–24576，Pro 支持 128–32768。旧文字档位无法换算时回到模型默认并提示。3 系列按具体型号选择强度，`minimal` 表示最低强度。
- **Responses OAuth**在预览、获取模型、测试与保存时都使用 `https://api.openai.com/v1`，即使勾选「保持端点」也生效。同次编辑切回 API Key 时恢复原地址。
- `openrouter.ai` 的 Anthropic 格式使用 Bearer。`https://opencode.ai/inference/*` 自动补 `x-opencode-session` 与 `User-Agent`。详见 [spec-06](../docs/cleanroom/spec-06-llm-scheduler.md) 和 [spec-15](../docs/cleanroom/spec-15-worker-pool-roles.md)。

## Agent（本地助手，工具调用）

`node daemon/index.mjs agent`（缺 `--message` 进交互模式；`/stop` 中止当前轮、`/exit` 退出）。

- **工具调用**需要选择支持相应工具格式的模型。每轮默认最多 24 步，按顺序执行。中止后已执行项保留回执，未开始项标 `skipped`。遇到 `unknown` 时先核对执行结果，避免重复提交。会话存入本地 SQLite，可用 `--session <id>` 续聊。
- **重复调用**在同一轮、同一工具和相同参数下，第二次告警，第三次停止。同步实际改变正文或目录后可重读对应章或目录，新增审校提案后可重查对应列表。拒绝、失败或数据无变化时保留计数。
- **上下文预算**计入工具定义、参数、回执及输出上限。优先压缩已结束的轮次或减少可选记忆。最新指令与当前工具组仍放不下时返回 `context_budget_exceeded`，显示预计需求和上限，原文留在本机。可缩短输入或调整窗口再重试。
- **手动压缩**：控制台输入 `/compact`（或 `POST /agent/compact {session}`）把已结束的旧轮次并入摘要；运行中拒绝（409）。强制压缩跳过 token 阈值，但仍保留最近消息、只切在完整轮次边界；历史太短或没有旧轮次时返回原因，不删除时间线。
- **自动重发**：模型请求遇到传输失败、429/5xx、超时等可恢复错误时，按指数退避自动重发同一轮（默认启用，首次 5 秒、封顶 300 秒、0 = 不限次数）。内容过滤、拒译、截断、凭据或参数错误不重发；等待中可用 `/stop` 打断。设置页「Agent 设置」可调整开关、首次/最长等待和次数。
- **Google 原生工具历史**在同一协议、地址和型号下保留原始顺序、签名与服务端 ID。更换协议只传通用历史。旧轮缺少必要信息时用文字说明，当前轮缺少必需签名时返回 `invalid_replay`。
- **自动标题**：新建会话的标题是占位（`titleAuto=1`）；首轮成功结束后用**第一条用户消息**让模型生成一次短标题（≤20 汉字，去引号/书名号/首尾标点），写库并置 `titleAuto=0`，SSE 推 `title` 事件让控制台顶栏/侧栏即时更新。用户手动重命名置 0，之后不再被覆盖；生成失败保留占位、下轮重试；旧库的 `''`/`agent`/`新会话` 启动时升级为待生成。
- **项目绑定**：会话可绑书（控制台新会话挂「当前项目」；`POST /agent/session {bookKey}`、CLI `agent --book` 同效）；绑书会话每轮注入【当前项目】上下文——工具的 book 参数缺省即此书，操作其它书需用户明说；侧栏会话按项目分组，但只显示**当前项目 + 未绑定（通用）**的会话（其他项目不铺出来；当前打开会话所属项目始终保留）。
- **工作区（CodeAct，LG 同款）**：
  - `workspace_run {script}`：把模型写的 JS（ESM）丢进沙箱子进程跑——`fork` + `node --permission`（可读工作区、可写 `changes/` 与 `work/`，禁子进程/worker/原生扩展；网络可用；120s 超时 SIGKILL）。全局 `ws` 经 IPC 桥接：`ws.contract`（契约）、`ws.doing(text)`（进度直达助手页）、`ws.read({kind:'read', subkind:'chapter', chapterId})`（站点章节按需拉取，不落盘）。stdout/stderr 全量落 `work/runs/<id>/`，进模型上下文每流截 64KiB；返回 `{scriptPath, exitCode, signal, stdout, stderr}`；
  - 数据集快照（每次 run 重建）：`project_meta.json`、`progress/`、`rules/`、`glossary/`、`prompts.json`、`runs/`（JSONL 行内带 fp）+ `reference/workspace.md`；`changes/` 也在 run 前清空重置（LG 同款）；
  - `workspace_apply {}`（需审批）：提交 `changes/**.jsonl` 变更清单——解析 → fp 漂移/缺失/冲突检测 → 预览摘要（审批预览=实际提交差异）→ 逐 op 提交 → 回执 `{status: applied|partial|rejected|unchanged, applied, rejected, destroyed, results}`；`destroyed`（有漂移/缺失）或全量成功后清空清单；glossary 域合并后走"快照 → 全量替换 → 回读校验"；与翻译任务单队列互斥；
  - 变更域 v1：rules / glossary / prompts；章节译文提交不经过工作区（用 run_translate / import_lg_result）；
  - 目录：`daemon/work/<sessionId>/`（已 gitignore）；通用会话（未绑书）没有工作区。
- **审批**默认逐次确认。普通写入可在控制台开启「自动批准普通写入」或使用 CLI 的 `--auto`。`delegate_review` 每批单独确认，批次内按授权自动执行。应用修订需要在本机控制台「审校」页确认，CLI 不能授权应用修订。
- **工具（A1–A3）**：
  - 只读（自动）：`list_books`、`book_status`、`read_book`（按行窗口）、`read_translations`（对齐对窗口）、**`list_chapters`（章节目录：章数/chapterId/标题/卷归属/原文时间/书籍更新时间；文库可按 `volumeId` 过滤；只取目录不抓整本）**、**`read_chapter`（单章原文+译文按段对齐：缺译处空串、空段保留、段号 `n` 从 1 起；只请求该章、`sync:false`、不写库不写站点；原文为空返回 `sourceEmpty:true` + 同步提示）**、`list_proposals`、`list_snapshots`、`quality_report`、`list_warnings`（读落库的质检警告：摘要+明细+证据）、**`list_reviews`（审校队列：待审/已应用/失效计数与逐行提案，只读）**、`list_skills`、`read_skill`、`export_glossary`、`export_lg_source`（站点原文 → LG 纯文本+清单）；
  - 执行（需审批）：`run_translate`（补翻并上传译文）、`run_glossary`（术语管线，可能直写）、`run_check`（只读质检，自动）、**`sync_source`（官方爬虫同步源站原文：`scope=meta` 目录仅追加 / `scope=chapter` 单章正文；`force=true` 覆盖已有源文；只写原文不翻译；书锁 + 共享爬虫锁；空章节拒绝写入；失败不回退站点服务端同步）**；
  - 写入（需审批）：`glossary_apply`（快照+全量替换+回读校验）、`glossary_rollback`（回滚前自动再存快照）、`import_glossary`（LG JSON；regex 条目入本地规则且默认禁用）、`import_lg_result`（LG 译文结果导入 GPT 端，preview=完整校验报告）；`set_rule`/`delete_rule`、`set_prompt`；`close_proposal` 为本地状态、自动执行；
  - 交互：`doing`（进度）、`ask_user`（追问）。
- **审校工具**包括 `propose_chapter_edits`（读取站点快照，免审批写入本地逐行提案）、`list_reviews`（查看提案）和 `delegate_review`（委派子 Agent 复核）。可在「审校」页核对上下文、编辑新译、驳回、手动应用或授权自动复核并应用。修订统一由 `POST /reviews/apply` 提交，模型没有 `apply` 或 `write_chapter` 工具。
  - `/lg/apply`、LG 导入 runner、工作区翻译、`run_translate` 仍是用户显式发起的整批直写，不经审校页——别误以为审校页会拦截所有写入。
  - 提案保留原文 `sha1` 与旧译快照。重新校验时，原文或对应旧译已变化的提案会标为「失效」，需重新提案。应用修订不改变整章翻译进度或段缓存。
  - 与 `run_translate` 的关系：整章问题用 `run_translate (expire)` 重跑，别用 `propose_chapter_edits` 逐行堆；反之只改一行也别跑整章重译（会把人工修订冲掉）。应用后建议 `run_check` 复核。
- **任务队列**由执行类工具与 `/run` 共用。工作区另有任务通道，共用 daemon 书锁。浏览器站点 worker 不受该锁约束。
- **控制面新增**：`GET /snapshots`、`POST /snapshots/restore`、`POST /proposals/close`、`POST /proposals/apply`（人工/A4 GUI 用）；审校队列接口 `GET /reviews`、`GET /reviews/context`、`POST /reviews/edit` / `/decide` / `/apply`。
- **技能**：`skills/` 下的 SKILL.md 包会作为目录注入系统提示，模型用 `read_skill` 读取正文与 `references/**`；现有 glossary-extract / acceptance-scan / text-preserve，工作流三件套 glossary-workflow / translation-workflow / quality-workflow，以及两个隐藏前置技能：`writing-guide`（写作准则：translation-guide / creative-guide 两份细则，被三个工作流声明为必读前置）与 `agent-charter`（任务宪章：虚构边界、角色成年、忠实叙事、首行锚定、禁语与稀释——系统提示要求任务开始前先加载）。隐藏技能不进可见目录，但 `read_skill` 可读、`@点名` 可用。
- **多实例/测试**：`--db <path>` 可指定另一个 SQLite（并行车道互不干扰）。

### 子 Agent 自动审校

使用支持工具调用的 Agent 端点。每批限定一本书、实际站点、GPT 译文和所选范围。可从两个入口启动。

1. **助手对话**。在绑定项目的会话里发送「调起子 Agent 逐句审校第 1 至 3 章，尊重术语表，自动批准并应用通过两轮复核的修订」。需要补原文、发布新词或翻译上传时，在同一条消息里列明。助手通过 `delegate_review` 提出批次。点击「前往审校页确认」，核对书名、站点、卷章或提案编号及写入范围，再点「授权并应用本批」。不含应用修订的请求可在助手页点「允许本次」。拒绝或超时会结束本轮。
2. **[审校页](http://127.0.0.1:7331/ui#review)**。选择书，点「读取目录」，选起止章或「选整本」。也可勾选同一本书的待审 GPT 提案，点「自动复核选中」，此时只复核所选行，可选是否应用。核对勾选项后按按钮启动。全部取消勾选时，「仅本地审校」会生成提案及复核记录，站点内容保持原样。

| 授权操作 | 执行范围 |
|---|---|
| 自动批准并应用修订 `apply` | 逐章逐句对照日文、前后文、旧译和术语表，检查指代、口吻和中文轻小说表达。仅在独立复核、终审都通过且术语检查通过后合并上传。其余修订保留待审。 |
| 同步缺失原文 `sync_source` | 仅补齐所选章节的缺失原文，需支持的 web 源站和已装配的爬虫。写入后核对整章原文。 |
| 全书提取并发布新词 `run_glossary` | 作用于全书。只发布至少在两行原文中出现、通过核实并另经子 Agent 确认译名和备注的新词，保留已有词条。发布前留快照，发布后回读。 |
| 翻译上传未译或术语过期的整章 `run_translate` | 仅对选中范围内未译或术语版本过期的章节执行整章翻译和上传，再以回读的译文为准逐句审校。有待审提案的章节禁止整章重翻。 |

**四项全部勾选**即可一次授权全流程。术语发布先于逐章处理，会更新全书的术语版本。选中章节已有待审提案，或勾选应用修订却未授权整章重翻时，新增术语只进本地提案。仅取消 `apply` 时，其他已勾选操作仍可写入站点。

打开「逐章记录与修改依据」可查看进度、差异和判定。助手的工具卡也能跳到对应批次。刷新页面可以恢复查看进度。点「停止本批」会取消等待中的任务并停止后续处理，已经发出的上传可能完成。原文、旧译、术语或提案在复核中变化，或上传后回读异常时，批次会中断并报告已写入数量。核对站点后可重新选择剩余章节发起下一批。删除助手会话会同时删除该会话的审校记录。

### 输入框指令（@技能 / 斜杠命令 / 会话系统指令）

- **`@技能名`**：消息任意位置可点名技能（可多个），该轮系统提示会注入技能正文（截 6000 字），无需再 read_skill；只认技能目录里存在的名字，未知名 → 400 并附清单（CLI 同样生效）；
- **`/命令`**（仅行首，UI 本地执行）：`/new [标题]`、`/stop`、`/auto [on|off]`、`/help`、`/tools`、`/skills`、`/translate <book> [level] [max]`、`/glossary <book>`、`/check <book> [propose]`（后三个直接入队，等价「任务」页）；未知命令本地提示；
- **会话系统指令**：助手页「系统指令」按钮 → 编辑并保存当前会话 → 每轮以「【用户系统指令】」注入系统提示（snapshot 带回）；
- 输入 `@` / 行首 `/` 有候选弹层（↑↓ 选择、Enter/Tab 补全、Esc 关闭）。

### 控制台「助手」页（A4）

`serve` 后打开 <http://127.0.0.1:7331/ui> → 「助手」标签：会话选择/新建、对话流（工具调用以卡片展示）、审批与追问面板（允许本次 / 拒绝 / 选项回答）、停止当前轮、审批模式开关、会话用量与连接状态。

**待发送队列**。助手在回复、执行工具、等待审批或追问时，可以继续按 Enter 或点发送。每条消息各占一轮，上一轮成功后按提交顺序发送下一条。输入框上方可展开原文、查看提交时的审批模式或单条取消。多个会话各自排队。斜杠命令即时执行，审批和追问仍在原面板操作。

后台接收的待发消息保存在本地，切换会话、刷新或关闭页面都能保留。点「停止」、输入 `/stop`、本轮失败或重启 daemon 后，剩余消息暂停。此时新消息追加到队尾，点「继续发送」从队首接着发。编辑历史或重新生成前先发完或取消待发消息。删除会话会一起删除队列。若提交未获确认，请先核对会话和队列，再使用输入框里恢复的原文或「取回」。未确认的文本只在当前页面保留。

- `POST /agent/message` 接收后返回 202，`queued: true` 和 `queueId` 表示已排队。`GET /agent/snapshot` 的 `queuedMessages` 按发送顺序排列，`running: false` 且队列非空表示暂停。`POST /agent/queue/cancel` 和 `POST /agent/queue/resume` 均传 `{session, id}`，取消指定项或从指定队首继续。消息已开始或队首已变化时请刷新快照。
- 事件流：`GET /agent/events?session=&since=`（SSE，带 revision 与 15s 心跳；前端断线自动降级为 1.5s 轮询）；
- 接口：`POST /agent/message|decision|stop|session`、`GET /agent/snapshot|sessions|config`（`POST /agent/config` 存默认审批模式）；
- 用同样的接口也可以接自己的前端（返回字段见实现或 `daemon-test.mjs` 的 A4 段）。

### 前端日志（诊断）

设置 → 本地服务 → **前端日志**：开启后浏览器 DevTools 控制台实时打印前端事件（`console.error/warn/info`、未捕获异常 / promise、`fetch` 失败与慢请求、SSE 连接/重连与每条 agent 事件[debug 级]、长任务 / 内存采样），同时批量 `POST /ui-log` 落盘到[当前数据库日志根](#升级与历史译文复核)下的 `ui/ui-YYYYMMDD.ndjson`（保留 3 天、启动时清理）。设置页可调最低级别与网络 / SSE / 性能开关，以及下载 / 清空日志；开关只存本浏览器 localStorage（不写 daemon 设置）。无页面内面板——只在 DevTools + daemon 落盘。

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
- 上下文计入提示词上限和 `v2:` 段缓存键。上下文改变时可能需要重译，恢复相同输入和设置后可复用对应的新缓存。日志只记上文和下文的行数。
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

## 升级与历史译文复核

### 升级前后

1. 等待当前上传完成，停止使用该库的 daemon 与 CLI。首次用新版打开库前，一起备份数据库、仍存在的 `-wal` 和 `-shm` 文件及同级 `logs/`，保存原路径和修改时间。即使只运行 `status`，打开旧库时也可能补列和迁移日志。
2. 更新后启动 `serve`，检查启动日志中的迁移数量和归属提示。取得实例锁后会把遗留的 `pending`、`inflight`、`failed` 写回操作改为 `retired`，在 `previousState` 保存原状态，保留时间和载荷。再次启动不会重复退役。CLI 查询不执行退役。
3. 更新日常浏览器中的用户脚本并刷新站点页。面板版本应与脚本头一致，开发版另带 `-dev`。用 `/ping` 核对 daemon 版本。

**日志位置**取决于数据库。`daemon.db` 沿用同级 `logs/`，其它库使用同级 `logs/by-db/<规范化完整数据库路径的 SHA-256>/`，扩展名也参与计算。任务和前端日志分别位于根下的 `workspace/` 与 `ui/`。迁移或改名数据库时要一起保留对应日志，换路径会改变标识。

旧任务文件只有在归属唯一且匹配当前任务时才复制，校验后保留原件。已有目的文件优先。旧内联日志冲突或格式异常时另存为 `*.legacy-<sha256>.json`。若提示「旧日志目录归属待核对」，保留旧目录和备份，按库和任务核对文件。旧共享目录里的 UI 日志无法确定来源，需在原目录查看。

### 复核可能受断流影响的章节

新版只复用 `v2:` 段缓存。旧缓存保留在库内，首次再次处理这些段会增加模型调用。已完成章仍按原规则跳过。**升级不会清空进度、重译整本或修正已上传的旧译文。**

1. 按书和疑似断流时段查询只读清单。将 `book` 换成项目键并进行 URL 编码。`from` 和 `to` 是包含两端的 Unix 毫秒时间戳，省略时从 0 到当前时间。

   ```text
   GET /progress?candidates=1&book=web%3Amock%2Fexample&from=1797638400000&to=1797724799999
   ```

2. `runs` 是与时段相交的翻译运行，`chapters` 是当前仍可见的完成记录，`logs` 是留存的工作区完成日志。文库 `chapterKey` 为 `卷ID/章ID`。旧记录缺少协议和终态，进度可能被覆盖，日志可能过期。空清单也无法排除断流。
3. 在「GPT 工作区 → 预览 → 站点双语对照」选章，检查原文与旧译，尤其是每段末行。需要对照时切换到「指定段试译」，用工作区当前分段设置，从第 1 段或指定段起试译 1–5 段。**试译消耗模型额度**，前文译文只从试译范围内累积，不上传、不写进度或段缓存。没有队列行时也可向 `POST /workspace/chapter-dryrun` 提交 `book`、`chapterId`、`startSegment`、`maxSegments`，文库另传 `volumeId`。
4. 确认有误后，在「站点双语对照」逐行点「送审」，填写修订并提交本地提案。在「审校」页人工核对上下文，确认后点「应用」。原文或旧译已变化时需重新核对。

### 回退

停止新版进程，再单独保存升级后的数据库和新增日志。保留 `agent_messages.replayJson`、`workspace_ops.previousState` 和退役记录，切勿将旧操作批量改回待发送。先用独立副本核对旧程序能否读取所需数据。旧版可能再次使用旧段键、清理共享日志目录。回退期间停用受影响的流式翻译及旧目录自动清理。若无法关闭清理，只在隔离副本上读取，保留原库和日志供重新升级。

## GPT 工作区

工作区沿用旧 `/workspace/gpt` 的任务语义和 Sakura 式分段。详见 [spec-14](../docs/cleanroom/spec-14-serial-workspace.md) 与[旧接口退役说明](../docs/cleanroom/spec-17-workspace-two-way.md)。

- **队列来源（上行）**：**站点快照同步已停用**。油猴不再读 `workspace-gpt`、不再推 `jobs/records`；`POST /workspace/snapshot` 与 `/workspace/request` 对旧版页面只回 `{ok:true,disabled:true}`（数据丢弃、不入队、不墓碑、不置 `pendingWorkspace`）。任务只来自「加入 Daemon 队列 / 排队GPT v2 → 队列目标 Daemon」直投与控制台原生表单。
- **daemon 原生任务（不写站点）**：控制台「新建 daemon 原生任务」或 n.novelia.cc 的 NTR ToolBox 都能直接入队：`POST /workspace/control {action:'add', tasks:[...], top, source}`，最多 500 条/批，`local/personal*` 与未知源站爬虫会被跳过并返回原因。原生任务 `origin='daemon'`：不写 `workspace-gpt`、不被站点快照覆盖或墓碑、不参与站点排序、所有操作不产生 `workspace_ops`。油猴「排队GPT v2」的「队列目标」默认 `站点`（旧行为不变），切到 `Daemon` 时只投 daemon；新模块「加入 Daemon 队列」支持当前页整本/文库全部卷和多行 `task | 说明`。两个入口都只入队，不自动开跑。
- **油猴文库直投的契约**：任务串 `wenku/{系列ID}/{卷ID}?level={normal|expire|all}&forceMetadata=false&startIndex=0&endIndex=65536`（web 同构、区间为真实切片）；档位选项「常规/过期/重翻」→ `normal/expire/all`（重翻 = 全部重翻，UI 没有「全部」这个词）。卷清单来自站点 `GET /api/wenku/{id}`（失败重试 3 次，仍失败则该书不加、其余继续）；`/wenku` 列表页 = 当前 DOM 内所有书（**不自动翻页**）× 每本的全部卷（一本书 N 卷 = N 条，无卷不加），`/wenku/{id}` 详情页 = 该本全部卷；收藏页 `/favorite/wenku` 由「排队GPT v2」按 72 条/页循环翻完。判重按任务串一字不差（站上行也算「已存在」，不转原生；同书同卷换档位会再加一条）。提交走 `POST /workspace/control {action:'add'}`：每批 500、`top` 时倒序分批、15s 超时，非法响应按失败。
- **操作与完成状态（只在本机）**：daemon 的重试/重试未完成（failed **与 ignored**，可置顶）/↑↓/置顶置底/**拖拽重排**/删除/清空已完成/**清空队列**/**清空完成记录**都只改 `workspace_jobs`；不再生成 `workspace_ops`、不再向站点写回（`/workspace/ops/*` 对旧版页面返回 `disabled`）。**不要同时跑站点 worker 与 daemon**（最后写入为准，会重复上传）。
- **只入队、手动开跑**：任务经「加入 Daemon 队列 / 队列目标 Daemon」或控制台原生表单进入 `workspace_jobs` 后保持 `pending`，不会自己开跑；各通道可单独「开始/暂停」。`local` / `personal*` 不执行。
- **队列是唯一执行账本**：控制台「daemon 工作区队列」就是 `workspace_jobs`；站点快照不再上行、`config.workspaceSnapshot` 不再写（旧库残留仅作历史数据）。
- **任务串语义**：`web/{p}/{id}?startIndex&endIndex&level`、`wenku/{id}/{vol}/{...}`；`normal/expire/all` 原样，`sync` 表示源文强制同步（有爬虫时生效，见下节），文库忽略区间；完成状态只按本机执行结果记录（`finishAt`/`progress`），不再与站点快照对账。
- **Sakura 式分段/上下文**：`segLength` 默认 **1500**、`segMaxLines` 默认 **20**（按行原文长度累加，下一行超字数或满 20 行即切段，**最后一段按剩余行截断**，超长行独占一段），空行与 `<图片>` 开头的行先过滤、提交前原位回填；每个前序分段以「原文 `user` + 译文 `assistant`」成对插入当前请求之前：`prevSegCount` 默认 **2** 段（0 = 不限段数），`prevSegLength` 默认 **3000**（有段数上限时是**单段预算**，超预算即停、不借更旧段；0 = 关闭）；`nextSegCount` 默认 **1**，把本章后续 N 段原文作为「【参考下文】」附在当前段之后（0 = 关闭）。上下文**每章重置**；通道仍是 `translatorId='gpt'` 的 `#n:` 协议，不做 Sakura 翻译器/模型探测。普通「任务」页 `/run` 仍是 1500 字/30 行，与工作区互不影响（workspace 强制关闭普通翻译的「参考上文/下文」）。术语表按 `chapter-task` 的同一份快照注入（只保留本段正文命中的词），并且**命中词进入段缓存键**——改术语表只会让命中词的段重译，未命中段继续复用缓存。
- **并行与续跑**采用 2–8 条通道共享一个队列。每条通道一次领取一个任务，跳过其它通道正在处理的书。暂停后任务回到 `pending`，其它通道继续。已完成章和已验证的段可复用，重试时清除旧提示，保留进度。已在途的上传无法撤回。
- **内存超限**优先于普通章节失败。任务标为 `failed` 并记录完成量和已有失败数，停止当前通道，下一本继续等待。用户暂停或取消优先回到 `pending`。
- **书锁与单实例**：每次 `runBook` 的 holder 唯一（`daemon:<pid>:<role>:<uuid>`，translate/glossary/check 分开），`acquireLock` 用 `BEGIN IMMEDIATE` 原子获取；TTL 15 分钟、60 秒心跳续租，死 PID（ESRCH）立即接管，活 PID 拒绝。`serve` 用 `<dbPath>.serve.lock` 保证同一 DB 只起一个 serve（死 PID 旧锁自动接管），启动与每 60 秒清理死锁/过期无 PID 锁。控制台「运行锁」表可清理（活锁需强制），`/workspace/control` 另有 `clear-lock`/`clear-dead-locks`。领取任务时跳过外部书锁占用的行；全部 pending 都不可领时 lane 标记 `waitingLock` 并 15 秒重试，可被暂停/新任务/完成事件唤醒。
- **目录更新**在启动任务时读取。运行中新增的章节下次重试才会进入计划。旧卷 ID 已失效时可能显示完成 0 章，需用新卷 ID 重新投递。已完成行的显式重试会置顶，在通道空闲、主通道未手动暂停且书锁可用时自动启动一次。
- **日志**按任务追加写 NDJSON，目录见[升级说明](#升级与历史译文复核)。任务运行期间在内存中累加总数，收尾写入 `logCount`。重启后只重计遗留的运行行。启动和每 6 小时清理过期（7 天）和孤儿日志，跳过活动任务。清空、删除任务和忘记书会同时删除当前库对应的任务日志。
- **查看日志**时按 64 KiB 从末尾分块读取。`GET /workspace?logs=active&compact=1` 仅附运行任务最近 120 条，空闲时不读任务日志文件。`logs=tail|all|full` 给所有任务附最近 120 条，`logs=none|0` 省略日志。行内「日志」按需取最近 1000 条及总数，显示「显示 X / 共 M 条」。
- **任务链接**优先使用站点配置，再看历史快照，排除回环及私网地址，缺省使用 `https://n.novelia.cc`。
- **队列可读性（几百行也不卡）**：轮询只在工作区页激活时进行，**单飞无重叠**（`wsRefresh()` 共享在途 Promise，期间的新刷新在本次结束后补跑一轮），请求 `/workspace?logs=active&compact=1`，空闲间隔 3000ms、有 lane 运行/等待锁时 1500ms；先算队列签名（任务/state/sortOrder/progress/error + 筛选，覆盖全部筛选结果），**没变就不重建表格**；列表**不分页**，筛选后所有行一次性渲染，表体固定高度可横向滚动，操作列吸右。每行有 `≡` **拖拽手柄**（原生 HTML5 DnD）与 ↑/↓/置顶/置底；拖拽提交的是**当前完整顺序**（`POST /workspace/control {action:'reorder'}`），运行中的任务不参与重排。工具栏另有筛选（待处理+运行+失败/全部/待处理+运行/失败/已完成/不可执行/**仅 Daemon 原生**）、条数信息、清空队列、清空完成记录；行内有 `daemon 原生` / `站点` 来源标签。进度条按旧工作区语义算 `(finished+error)/total`（total=0 显示 100%）。
- **端点选择**首通道默认跟随翻译设置，其它通道留空时禁用。固定端点不能重复，选择轮转可限定子池。改动从下一任务起生效。保存工作区配置时，如翻译固定并发上限低于启用通道数，自动提高到该数并返回 `llmAdjusted`。自动档 0 保持不变。点「跑完即停」后完成当前任务就停止领取，等待书锁的通道立即停止。
- **控制面**使用 `POST /workspace/config` 保存分段和 `lanes` 或单个 `laneUpdate`，`POST /workspace/control` 操作任务、增减通道与清理锁。`start/pause` 的 `lane` 从 0 开始，省略表示全部通道。`GET /workspace/logs?task=…` 查询详情。
- **旧接口**的快照、请求、操作领取与重试，以及 `ops-retry`、`reimport` 均返回 `disabled:true`。`revive-tombstones` 仅在本机恢复带同步墓碑标记的旧站点行，保留进度，等待手动启动。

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
- 失败语义：单章失败记入统计并继续（可在 `status` 的 runs 里看到）；401 → 整轮终止并提示重新同步凭据；内存超限等提前停止会带 `stats.stopped/complete=false`，工作区任务标 `failed` 可重试（不会误报 `done`）。

## 自愈与监控

- 60s 采样 RSS/heap 入库（留 7 天）；翻译管线单 job RSS 上限 2048MB、术语管线 500MB（`TRANSLATE_RSS_LIMIT_MB` / `GLOSSARY_RSS_LIMIT_MB`），超限时提前停止当前任务并标 `failed`，不会静默当作完成；
- 未捕获异常或未处理的 Promise 拒绝会写入日志，进程以 `exit(1)` 退出。重启后工作区将中断的任务恢复为待处理，保留已完成章和有效段缓存。

## 测试

```
PORT=8790 node mock-llm/server.mjs     # mock（翻译用例：POST translate-v2 + 翻译提示词分支）
node daemon/translate-test.mjs          # 纯函数单测（分段/Sakura 上下文/提示词/解析/重试/二分）
node daemon/protocol-test.mjs           # 请求、工具、Responses 完整性及型号限制
node daemon/chatgpt-oauth-test.mjs      # 本地 OAuth 替身
node daemon/acp-test.mjs                # 本机 ACP
node daemon/pool-test.mjs               # 端点池单测（归一/停用过滤/选择解析/迁移三情形//auth 合并/保存合并；无需 mock）
node daemon/workspace-test.mjs          # 并发领取、内存停止、退役与内部回放、日志隔离及尾读
node daemon/locks-test.mjs              # 书锁/单实例锁/origin 迁移（helper 边界/心跳异常/TTL/死 PID/子进程竞争/旧库迁移；临时 DB，无需 mock）
node daemon/crawler-test.mjs            # 浏览器爬虫（假 crawler 模块/加载/传输/目录规则/章节写回/回退；无需 mock）
node daemon/auth-test.mjs               # 账号续期（加密往返/JWT/cookie/登录刷新/回退/token 优先级；无需 mock）
node daemon/auth-request-test.mjs       # 凭据请求标志、TTL 与旧参数兼容
node daemon/quality-test.mjs            # 质检纯函数单测（七码 + 批量报告；无需 mock）
node daemon/processors-test.mjs         # 处理链单测（占位符/保留段/替换表/标点；无需 mock）
node daemon/prompt-test.mjs             # 提示词模板单测（默认逐字一致/回退/槽位；无需 mock）
node daemon/glossary-io-test.mjs        # LG 互通单测（解析/分流/往返；无需 mock）
node daemon/lg-align-test.mjs           # LG 译文对齐单测（导出行映射/解析容忍/三层校验；无需 mock）
node daemon/lg-project-test.mjs         # LG 工程 .lg 解析 + 导入准备单测（SQLite 行序/状态回退/来源核对/对齐；无需 mock）
node daemon/proxy-test.mjs              # 出网代理单测（配置/直连匹配/绝对形式+CONNECT 回环集成；无需 mock）
node daemon/agent-test.mjs              # Agent 单测（参数解析/裁剪/会话/压缩/决策/循环/截断重跑/审校提案工具；无需 mock）
node daemon/review-test.mjs             # 审校队列单测（propose/apply 双校验/书锁/术语表门槛/状态机/上下文/列表；假 client，无需 mock）
node daemon/review-batch-test.mjs       # 子 Agent 审校、授权与停止、分窗、复核、定向翻译、术语与原文回读（内存站点）
node daemon/review-batch-test.mjs --ui  # 浏览器验证用 http://127.0.0.1:7397/ui#review，a 章有待审提案，c 章等待停止
node daemon/agent-skills-test.mjs       # 技能目录单测（frontmatter/发现/读取/逃逸；无需 mock）
node daemon/daemon-test.mjs             # mock 8790，独立临时库。协议、调度、管线、会话、控制面与工作区
powershell -File daemon/tray.ps1 -TestSpawn -Port 7377          # 托盘冒烟：拉起(临时db)→等就绪→杀掉；-SmokeGui N 只验 GUI 初始化
# 助手页 e2e（浏览器车道）：mock 在 8790，daemon 在 7355（--db daemon/.tmp-agent-ui.db），见 tools/.e2e-agent-ui.js 头部跑法
# 待发送队列沿用上述临时库与工具脚本，手动审批。evalf tools/.e2e-agent-queue.js，刷新同一标签，再 evalf 一次。
# 助手页会话操作 e2e：mock 在 8790，daemon 在 7358（--db daemon/.tmp-agent-ops.db），见 tools/.e2e-agent-session-ops.js 头部
# LG 导入 GUI e2e：mock 在 8790，daemon 在 7356（--db daemon/.tmp-lggui.db，预置 mock-trans-lg4-* 书），见 tools/.e2e-lg-gui.js 头部
#   一把跑完（契约格式 + 站点 mode=jp 格式自动对齐 + 回读校验三段）：CDP_PORT=9335 node tools/cdp.mjs open http://127.0.0.1:7356/ui && node tools/cdp.mjs evalf tools/.e2e-lg-gui.js
#   真机分阶段（长流程）：window.__LG_GUI_TEST={bookKey,txtPath,expect,limit} + phase=export/open/setfiles/verify-start/verify/apply/await/readback-open/readback，
#   文件用 CDP 原生塞盘上的真实 txt：node tools/cdp.mjs setfiles "#books-table .proj-card .proj-detail input[type=file]" "<LG译文.txt>"
# 凭据 e2e 见 tools/.e2e-daemon-sync.js，使用 mock 和 tools/.run-daemon-stub.mjs（7343）
# 浏览器直投 daemon e2e：同上 stub + mock 8790，node tools/.run-suite.mjs tools/.e2e-daemon-queue-add.js "http://127.0.0.1:8790/novel/mock-src?run=<ts>"（文库、错误响应、501 条置顶分批、离线）
# 真 daemon 直投：node daemon/index.mjs serve --port 7372 --db daemon/.live-add-test.db（空库），再用 ?daemon=7372 跑 tools/.e2e-daemon-queue-live.js（12 项：当前页/文库/重复/置顶/finally 清理）
# GPT 工作区 GUI 烟测：daemon 7371（--db daemon/.ws-gui-test.db 空库），CDP 开 /ui 后 node tools/cdp.mjs evalf tools/.e2e-workspace-gui.js（含 120 行全量渲染/不分页/链接/↑↓/拖拽/失败·完成·忽略筛选/清空/日志/写回计数/设置页端点卡与账号块/原生表单边界/锁面板填充态与强制清理）
# 设置页端点池 GUI 烟测：daemon 7371（同上），CDP 开 /ui#settings 后 evalf tools/.e2e-pool-gui.js（批量添加/profile 联动/默认端点/翻译与 Agent 下拉/保存/掩码）
# 控制台「从站点同步」按钮 e2e：daemon 7359（--db daemon/.tmp-token-sync.db），见 tools/.e2e-token-sync.js 头部
```
