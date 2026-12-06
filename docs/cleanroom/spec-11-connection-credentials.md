# spec-11：连接与凭据同步（daemon ⇄ 油猴）（行为规格）

借鉴对象：无上游（自设计；「变化才推」的指纹去重与 keep 模块自节流同思路）。
实现位置：`daemon/server.mjs`（`GET /ping`、`POST /auth`、CORS 白名单）、`daemon/index.mjs`（端口解析、need-auth 文案）、`daemon/tray.ps1`（端口自读）、`ntr-toolbox-alpha.user.js`（Daemon 连接模块 + 自动同步）。
定位：浏览器端把站点凭据（站点会话键里的 token）与 GPT 工作区翻译器喂给 daemon 的唯一通道；带可观测性与自愈（token 刷新后自动重推）。

> 翻译器来源：2026-10-20 起只读新 GPT 工作区的 `workspace-gpt-pipeline`（`readWorkspaceGptWorkers()`）；旧 `workspace-gpt.workers` 已随上游删除旧工作区退役，不再上行（需要保留请用「合并旧工作区翻译器」模块迁移）。上行条目透传站点的 `{id, model, endpoint, key, concurrency, profile}` 六字段（profile 即站点 `GptPipelineWorker.profile`），站点配好的接口格式/思考参数因此能带进 daemon。证据见 `docs/upstream-sync.md` ①。

> 会话键：站点 2026-10 起改用 `@novelia/web-kit` 存会话，键名 `web-kit:session:v1`（值 `{token, adminMode}`，**无旧键迁移**）。我们按 `web-kit:session:v1` → `auth-v2` → `auth`（`auth.profile.token`）的顺序取 token，三处链路（`initToken()` / `daemonReadToken()` / 健康检查）共用同一个 `readSiteToken()`，读不到时的提示列出全部三个键名。证据与处置见 `docs/upstream-sync.md` ①。

## 1. 端点契约

- `GET /ping`：免凭据；返回 `{ok:true, name:'ntr-daemon', port, version}`；CORS 走同一白名单——油猴角标与外部脚本探测用；
- `POST /auth`：body `{token, workers?, origin, auto}`（`workers` 来自 `workspace-gpt-pipeline`，**可选**——省略时只更新凭据，不碰端点池）→
  - `config.token/origin` 落库；仅在带 `workers` 数组时整表覆盖端点池（站点清单为准），**按 id 沿用 daemon 独有字段**：`workerOff[id]`、以及旧条目里的 `concurrency`/`profile`（新 id 缺省未停用、`profile={id:'',values:{}}`；同 profile id 的 `values` 按 key 合并，站点空 values 不抹掉本地思考设置）；随后两个调度器（翻译 / Agent）都 `setWorkers` 全部启用端点热更新，并重算 `llm.workerId` / `agent.llm.workerId` / `workspace.workerId`（失效选择回落到第一个启用端点）——见 spec-15 §5；
  - `config.lastSync = {at, origin, ua(浏览器名+版本主干), workersCount, lastWorkersAt, lastWorkersCount, tokenSet, mode: 'auto'|'manual'}`——**只记元数据，不记 token**；`workersCount=null` 表示这次只同步了凭据；`lastWorkersAt/lastWorkersCount` 只在**带清单的推送**里推进（控制台「导入翻译器」据此判断「清单已到达」，不会被后续仅凭据推送覆盖）；
  - token 仅在比 daemon 当前 token 更晚过期时才接受（避免旧浏览器 token 覆盖自动续期的新 token，spec-18 §6）；
  - 响应 `{ok:true, workers?:n, requestPending:boolean}`（`requestPending` = 本次推送后仍有未满足的同步请求）。

> v0.8.0-alpha.3 起没有「助手池跟随/显式」这套概念：只有一个端点池，翻译/Agent/工作区由三个 `workerId` 选择（spec-15）。`/auth` 全量覆盖不会打掉选择与停用状态，因为这些都按 id 独立存储；旧 `workerRoles` 已被忽略。

## 2. 白名单（CORS）

- 内置默认：`n.novelia.cc` + `127.0.0.1`/`localhost`（http/https），**不可移除**；
- `config.serve.origins`：附加条目（hostname 或完整 origin），设置页可编辑（≤32 条），即时生效；非法条目忽略；
- 非 GET 请求/预检的 Origin 不在白名单 → 403；预检统一应答 `Access-Control-Allow-Private-Network: true`（Chrome LNA/PNA）。

## 3. 端口

- 解析顺序：`--port` 旗标 > `config.serve.port` > 7331；serve 启动即把实际端口写 `daemon/.serve-port`（托盘与脚本探测用）；
- 改端口（设置页「连接」区）**重启生效**；托盘默认不传 `--port`（自读 config），`-Port N` 显式覆盖。

## 4. 油猴侧自动同步

- 挂点：面板主循环每 tick 调用的 `refreshDaemonGlance`（**5s 节流**——原为 30s；改 5s 是为了让控制台「从站点同步」按钮几秒内生效，仍是免凭据的本机回环请求）；「自动同步」开关默认**开**；
- 流程：ping 在线 → 指纹 `JSON({token, origin})` 与 `localStorage['ntr-daemon-auth-fp']` 比较 →（**指纹不再包含 workers**）
  - 未变：零网络请求（短路）；
  - 首次（无存档指纹）：静默推送（仅状态行更新）；
  - 有旧指纹且变化（站内 token 刷新）：推送 + 一次性提示「凭据已自动更新到 Daemon」；
- **自动推送只带 token，不带翻译器清单**（2026-11 修正）：否则站内 token 定期刷新会顺带推站点侧旧 workers，把 daemon 设置页里改过的端点/模型整表覆盖回去。翻译器清单只在**手动**「Daemon 连接」或控制台端点池的「从站点导入翻译器」（`pendingAuthWorkers` 强制推送）时上行；
- **`pendingAuth` 不再隐式带清单**：控制台 `POST /auth/request {withWorkers:false}` 只置「刷 token」标志，`/ping.pendingAuthWorkers` 区分是否连带翻译器清单。401 自愈（`lg-import`/`lg-readback` 自动置位）、项目卡「重新同步凭据」、设置页「从站点同步」全部走仅凭据路径——否则一次 token 过期就会把端点池清成站点旧清单；只有端点池区块的「从站点导入翻译器」传 `withWorkers:true`；
- **请求标志的唯一实现是 `daemon/auth-request.mjs`（多写入方共用，带清单的请求不可降级）**：`requestAuth(store, {withWorkers})` 置位/刷新；5 分钟 TTL 窗口内 `withWorkers` **取或**，所以 `lg-import`/`lg-readback` 的 401 自愈无法抹掉用户刚点的「导入翻译器」。`/auth` 推送按 `isAuthRequestSatisfied(req, body.workers)` 清位：仅凭据请求任何推送都算完成，带清单请求必须真的收到 `workers` 数组，否则**保留**到下一次推送（TTL 兜底）——只带 token 的自动同步不会吞掉导入请求；
- token 读取走 `initToken()` 回落链（`web-kit:session:v1` → `auth-v2` → `auth.profile`）；推送失败静默（状态行/角标已表达）；
- 手动「Daemon 连接」与自动同步共用 `daemonPushCredentials`，入参只有语义化 `intent`（`manual` / `auto` / `console-credentials` / `console-workers`）——`manual` 带清单 + 工作区快照 + 通知；其余三个 `silent`，其中 `console-workers` 是唯一带清单的非手动入口。

## 5. LNA/PNA 与故障语义

- 真实用户首次从 HTTPS 页面访问本机 daemon 会有浏览器「本地网络访问」授权（一次性）；模块错误提示含该指引；
- headless 测试车道必须 `--disable-features=LocalNetworkAccessChecks`，否则 fetch 直接失败（daemon 侧一切正常）；
- daemon 收到 401（need-auth）时的自愈路径：页面开着 ≤5s 自动重推；或手动点「Daemon 连接」；或控制台「站点与凭据 → 从站点同步」（`POST /auth/request` → 油猴经 `/ping.pendingAuth` 强推一次）；或 `daemon auth <token>`。

### 5.1 站点侧 401 的两种含义（站点客户端分流）

上游的 401 一码三义：真 token 问题（带 `WWW-Authenticate: Bearer error="invalid_token"` + 正文 `Token不合法或者过期`）、封禁、权限不足（术语表写入需 member 且注册满 30 天）。`SiteClient.#unauthorizedError` 按响应头分流：

- 带该头 → `code='unauthorized'`（「站点凭据失效，请重新同步凭据」）→ 触发上面第 5 条的 need-auth 自愈链路；
- 无该头 → `code='forbidden'`（「账号被限制或权限不足」）→ **不触发 need-auth、不中止、不重试**，按普通业务失败报原由（`lg-align.mjs` 的 `isUnauthorized` 只认 `unauthorized`）。

证据见 `docs/upstream-sync.md` ⑧；测试：daemon-test 的 401 分类用例（带/不带 `WWW-Authenticate`）、lg-align-test 的「权限类 401 不当成凭据失效」。

### 5.2 daemon 侧自动续期（spec-18）

浏览器推送只能覆盖页面开着的时段。v0.8.0-alpha.3 起 daemon 还能用站点账号自行续期：设置页填用户名/密码 → daemon 调 `auth.novelia.cc` 登录，AES-GCM 保存密码与 HttpOnly refresh-token，access 剩余 <20 分钟或站点 401 时单飞刷新，刷新失败回退密码重登。`SiteClient` 的 `onUnauthorized` 只对带 Bearer 挑战的 401 生效（见 §5.1），每次请求最多重发一次。详见 spec-18。

## 6. 边界与刻意差异

- **不做浏览器 cookie 通道**：站点 API 只认 Bearer；refresh cookie 是 HttpOnly，页面读不到。续期由 daemon 自己用账号登录取得 refresh cookie（spec-18），页面不推送也不接触 refresh token；
- lastSync 只存元数据；多浏览器推送按 lastSync 的 origin/UA/mode 分辨（auto/manual）；
- 无长连接/无服务端推送：全部为浏览器侧主动 HTTP（ping/auth + 控制面轮询 + 抓取桥长轮询）。

## 7. 验证对照

- daemon-test：`/ping` 形状（含 `pendingAuthWorkers`）、lastSync 字段与 auto/manual、`/auth/request` 的 `withWorkers` 缺省 false 与坏 JSON 容错、仅凭据写入不降级、只带 token 的推送不清「要清单」的位、白名单放行/拒绝、`.serve-port` 落盘（子进程起于 config 端口）；
- 纯函数 `daemon/auth-request-test.mjs`：TTL 边界、`withWorkers` 取或不降级、过期后不继承、`isAuthRequestSatisfied` 两分支；
- 浏览器 e2e `tools/.e2e-daemon-sync.js`（stub 7343 提供 /ping、/auth 计数、/reset）：手动推送含 pipeline 翻译器（旧仓 id 不上行）→ 去重零推送 → token 变化自动重推（auto 标记 + 提示，**只带 token 不带 workers**）→ 再 tick 不重复；`pendingAuth`（仅凭据）强制推送仍不含 workers；`pendingAuthWorkers`（导入翻译器）强制推送含 workers；手动流保持。
- 浏览器 e2e `tools/.e2e-token-sync.js`：设置页「从站点同步」只发 `{withWorkers:false}`，`pendingAuthWorkers=false`；随后端点池「从站点导入翻译器」置 `withWorkers:true`，一次仅凭据推送**不**结束等待（`lastSync.at` 推进不算成功）、服务端保留请求、无成功 toast；真正带 `workers` 的推送到达后才恢复按钮并显示「N 个端点」；成功后再来一次仅凭据推送不回退 `lastWorkersAt`，状态行显示「上次清单 N 个」，再点一次导入不会被上一轮证据误判成功；端点池有未保存编辑（`POOL_DIRTY`）时，仅凭据同步结束不重载、卡片编辑保留且基准 `LAST_SYNC_AT` 自行推进，导入成功才重载为站点清单（38 断言）。
