# spec-11：连接与凭据同步（daemon ⇄ 油猴）（行为规格）

借鉴对象：无上游（自设计；「变化才推」的指纹去重与 keep 模块自节流同思路）。
实现位置：`daemon/server.mjs`（`GET /ping`、`POST /auth`、CORS 白名单）、`daemon/index.mjs`（端口解析、need-auth 文案）、`daemon/tray.ps1`（端口自读）、`ntr-toolbox-alpha.user.js`（Daemon 连接模块 + 自动同步）。
定位：浏览器端把站点凭据（站点会话键里的 token）喂给 daemon 的唯一通道；带可观测性与自愈（token 刷新后自动重推）。

> **现状（2026-12）**：**翻译器清单上行已撤销**——`POST /auth` 永久忽略任何 `workers` 数组（旧版页面推送也丢弃），端点池只在控制台设置页维护；`POST /auth/request` 只表示「刷凭据」（旧 `withWorkers` 被忽略，`/ping.pendingAuthWorkers` 恒 `false`）。下文凡涉及「带清单推送 / 从站点导入翻译器 / 不降级」的段落均为历史语义，保留作演进记录；token 同步、会话键回落、401 自愈仍按本规格生效。

> 翻译器来源（历史）：2026-10-20 起曾只读新 GPT 工作区的 `workspace-gpt-pipeline`（`readWorkspaceGptWorkers()`）；2026-12 起**这条上行通道整体撤销**，`workspace-gpt-pipeline` 与 `workspace-gpt.workers` 都不再被读取。端点池只在控制台设置页维护。

> 会话键：站点 2026-10 起改用 `@novelia/web-kit` 存会话，键名 `web-kit:session:v1`（值 `{token, adminMode}`，**无旧键迁移**）。我们按 `web-kit:session:v1` → `auth-v2` → `auth`（`auth.profile.token`）的顺序取 token，三处链路（`initToken()` / `daemonReadToken()` / 健康检查）共用同一个 `readSiteToken()`，读不到时的提示列出全部三个键名。证据与处置见 `docs/upstream-sync.md` ①。

## 1. 端点契约

- `GET /ping`：免凭据；返回 `{ok:true, name:'ntr-daemon', port, version}`；CORS 走同一白名单——油猴角标与外部脚本探测用；
- `POST /auth` 接收 `{token, origin, auto}`。
  - 先按 §2 核对来源，再处理 token。`origin` 只标识同步来源。默认站点 `config.origin` 由控制台通过 `/settings` 显式设置，未设置时使用 `https://n.novelia.cc`。忽略旧版页面的 `workers`，端点池只在控制台维护。
  - `config.lastSync = {at, origin, ua(浏览器名+版本主干), tokenSet, mode: 'auto'|'manual'}`——**只记元数据，不记 token**；不再有 `workersCount`/`lastWorkersAt`；
  - token 仅在比 daemon 当前 token 更晚过期时才接受（避免旧浏览器 token 覆盖自动续期的新 token，spec-18 §6）；
  - 来源通过校验后清除「凭据同步请求」标志，响应 `{ok:true, requestPending:false}`。来源被拒时返回 HTTP 403 和 `ok:false`，保留现有凭据、`lastSync` 和 `authRequest`。

> 翻译与 Agent 分别从同一启用池选择端点，工作区各通道可固定端点或选用轮转池。`workerRoles` 已退役。详见 [spec-15](spec-15-worker-pool-roles.md)。

## 2. 白名单（CORS）

- 内置默认：`n.novelia.cc` + `127.0.0.1`/`localhost`（http/https），**不可移除**；
- `config.serve.origins`：附加条目（hostname 或完整 origin），设置页可编辑（≤32 条），即时生效；非法条目忽略；
- 非 GET 请求/预检的 Origin 不在白名单 → 403；预检统一应答 `Access-Control-Allow-Private-Network: true`（Chrome LNA/PNA）。

`POST /auth` 还校验实际页面来源。跨站请求的 `Origin` 头和正文 `origin` 须一致，正文省略时使用请求头。只接受 HTTP(S) 来源。控制台同源请求和无 `Origin` 头的本机客户端可直接提交 token，若声明页面来源仍须校验。

正式站和白名单中的公网镜像可同步凭据。只要页面或默认站点位于回环或内网，两者的协议、主机、端口就必须全部相同。测试时先在独立 daemon 上显式配置模拟站地址。手动同步、自动同步和控制台请求的同步都执行同一校验。

## 3. 端口

- 解析顺序：`--port` 旗标 > `config.serve.port` > 7331；serve 启动即把实际端口写 `daemon/.serve-port`（托盘与脚本探测用）；
- 改端口（设置页「连接」区）**重启生效**；托盘默认不传 `--port`（自读 config），`-Port N` 显式覆盖。

## 4. 油猴侧凭据推送

面板 `refreshDaemonGlance` 每 5 秒探测一次。三个入口通过 `daemonPushCredentials(cfg, { intent })` 共用 `readSiteToken()`。`intent` 只在脚本内部使用，`/auth` 请求字段见 §1。

| 意图 | 触发条件 | `auto` | 提示 |
|---|---|---|---|
| `manual` | 点击「Daemon 连接」，跳过指纹和自动开关 | `false` | 显示成功或失败 |
| `auto` | 自动同步已开启（默认），有 token 且首次或指纹变化 | `true` | 首次静默，后续变化成功提示一次，失败静默 |
| `console-credentials` | `/ping.pendingAuth=true`，跳过指纹和自动开关 | `true` | 显示控制台请求的结果 |

同一页面的重叠调用共用 `daemonSyncInFlight`，按首个意图请求和提示，完成或失败后释放。只有 HTTP 成功且 JSON 明确返回 `ok:true` 才把 `JSON({token, origin})` 写入 `ntr-daemon-auth-fp`。网络失败、非 JSON、`ok:false` 或缺确认都保留旧指纹，允许用相同凭据重试。所有入口均不读取或推送翻译器清单和队列快照。

控制台 `POST /auth/request`、项目卡重同步与 401 自愈统一调用 `daemon/auth-request.mjs` 的 `requestAuth(store, {ua})`。请求标志只记 `at/ua`，有效期 5 分钟，`/auth` 通过来源校验后清位。旧参数 `withWorkers` 被忽略，`/ping.pendingAuthWorkers` 恒为 `false`。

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

- `daemon-test` 用独立内存库验证测试页与正式站双向隔离、请求头与正文不一致、拒绝后保留待同步状态、控制台输入、白名单镜像和显式配置的模拟站。
- daemon-test：`/ping` 形状（`pendingAuthWorkers` 恒 false、`pendingWorkspace*` 恒 false/0）、lastSync 字段与 auto/manual、`/auth` 忽略 `workers` 且不动端点池、`/auth/request` 容错、白名单放行/拒绝、`.serve-port` 落盘（子进程起于 config 端口）；
- 纯函数 `daemon/auth-request-test.mjs`：TTL 边界、旧 `withWorkers` 参数被忽略、过期后不继承；
- `tools/.e2e-daemon-sync.js` 使用 7343 本地替身核对三种意图的请求体、指纹、提示次数、重叠调用、失败后同凭据重试，以及工作区和端点池隔离。
- 浏览器 e2e `tools/.e2e-token-sync.js`：设置页「从站点同步」置位并等待凭据推送；旧版调用方带 `workers` 推送也被服务端忽略、端点池保持不变；按钮恢复与状态行只反映 token 同步（27 断言）。
