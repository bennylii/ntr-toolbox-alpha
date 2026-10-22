# spec-18 站点账号自动续期（用户名密码 + refresh-token）

状态：**已实施**（v0.8.0-alpha.3 未发布批次）。上游事实来自 `C:\Users\bennyli\auth`（auth.novelia.cc）与站点会话键（spec-11）。

实现文件：`daemon/auth-crypto.mjs`（纯函数/加密）、`daemon/auth-session.mjs`（登录/刷新/调度）、`daemon/site-client.mjs`（401 单飞重试）、`daemon/server.mjs`（`/auth/status|login|refresh|clear`）、`daemon/index.mjs`（装配与启动）、`daemon/ui.mjs`（设置页区块）。

---

## 1. 为什么需要

站点 access JWT 只有 **2 小时**；油猴 5 秒 tick 会推新 token，但 daemon 独立运行（CLI/工作区/Agent）时，2 小时后会全线 401。长效凭据是 `auth.novelia.cc` 的 **HttpOnly `refresh-token` cookie（100 天）**，页面 JS 读不到，因此由 daemon 自己用用户名密码登录并保存 refresh cookie，之后自动刷新。

不采用 legado 的 100 天 access token 绕过策略。

## 2. 上游契约

| 动作 | 请求 | 响应 |
|---|---|---|
| 登录 | `POST {base}/api/v1/auth/login`，JSON `{app:'n', username, password}` | 裸 access JWT（text/plain）+ `Set-Cookie: refresh-token=...` |
| 刷新 | `POST {base}/api/v1/auth/refresh?app=n`，`Cookie: refresh-token=...` | 新 access JWT；refresh **不轮换、不续期** |

- access 有效期 2 小时；站点只校验签名/sub/role/crat，不校验 aud；
- `base` 默认 `https://auth.novelia.cc`，可用 `NTR_AUTH_BASE` 或构造参数覆盖（测试用）；
- 所有请求走 daemon 的 `proxyFetch`（控制台「网络代理」现读；默认关闭、回环直连），30 秒超时，传输失败重试 2 次（指数退避 500ms/1000ms）。

## 3. 存储与加密

`config.auth`：

```js
{ username, passwordEnc, refreshTokenEnc, autoRefresh, refreshExp, baseUrl }
```

- `passwordEnc` / `refreshTokenEnc`：AES-256-GCM，格式 `v1:{iv}:{tag}:{data}`（base64）；
- 密钥文件 `daemon/.auth-key`：32 随机字节，首次使用创建（`0600`）；已在 `.gitignore`（`daemon/.auth-key`、`daemon/.auth-key.*`）；
- access token 仍写 `config.token`（短命，可被油猴覆盖）；`config.tokenMeta = {source, exp, at}`；
- `config.authMeta = {lastRefreshAt, lastError, refreshExp}`。

**日志/接口永不返回密码、refresh token 或完整 access token**。`status()` 只返回：

```js
{ configured, username, passwordSet, autoRefresh, tokenSet, tokenExp,
  tokenSource, refreshExp, lastRefreshAt, lastError, baseUrl }
```

密钥文件丢失/损坏时解密抛明确错误（“请重新输入密码”），不静默失败；用户可 `clear` 后重新登录。

## 4. 生命周期

- **登录**：`login({username, password, autoRefresh})`。密码留空 = 沿用已保存密码；用户名必填。成功后保存 username/加密密码/加密 refresh/`refreshExp`，写 access 与 `tokenMeta.source='login'`。
- **刷新**：`refresh({forceLogin:true})`：
  1. 有 refresh → 调 refresh 接口；2xx 保存新 access（source `'refresh'`）；
  2. 401/403/404 或网络失败 → 清 refresh（仅 401/403/404），若保存了密码则回退用户名密码重登；否则报错；
  3. 没有 refresh → 直接用保存的密码重登；都没有 → 明确报错。
- **启动**：`serve/translate/watch` 时 `authSession.start()`：配置过用户名或密码才动作；立即 `ensureFresh()`，之后每 **15 分钟**检查一次（`unref`，不阻止进程退出）。
- **刷新阈值**：access 缺失、无法解析或剩余 < **20 分钟** 即刷新。
- **单飞**：`#exclusive` 保证登录/刷新同一时刻只跑一个 Promise；并发 401 共享结果。

## 5. 401 自动重试

`SiteClient` 构造参数新增 `onUnauthorized`；`#withAuthRetry` 包裹 `#json`、`request`、`getText`、`putGlossaryRaw`：

1. 请求遇 `code==='unauthorized'`（401 且带 `WWW-Authenticate: Bearer` / “Token不合法或者过期”）→ 调 `onUnauthorized()` **一次**；
2. 返回新 token → `setToken` 后重发**一次**；
3. 返回 false/抛错 → 保留原 401；
4. 403/权限不足（裸 401，无 Bearer 挑战）不刷新——避免把权限问题误判为凭据过期。

`daemon/index.mjs` 的 `makeClient` 注入：

```js
onUnauthorized: async () => {
  if (!authSession.status().configured) return '';
  return authSession.ensureFresh({ force: true });
}
```

## 6. 与油猴 token 推送的优先级

`POST /auth` 仍接收页面推送：

- `authSession.acceptPushedToken(token)` 解析 exp；只有**比当前 token 晚 60 秒以上**过期才接受（source `'userscript'`）；
- 否则忽略，避免旧浏览器 token 覆盖 daemon 刚刷新的 token；
- 推送不清除 daemon 的 refresh/密码；daemon 刷新也不回写站点 localStorage。

## 7. API 与 UI

| 方法/路径 | 语义 |
|---|---|
| `GET /auth/status` | 摘要（无 secret） |
| `POST /auth/login` | `{username,password,autoRefresh}`；密码留空沿用已保存；失败 400 + 当前摘要 |
| `POST /auth/refresh` | 立即刷新（失败回退密码重登） |
| `POST /auth/config` | `{autoRefresh}`——只切换自动续期开关并立即落库（不必重新登录） |
| `POST /auth/clear` | 清空用户名/密码/refresh 与 authMeta |

设置页「站点与凭据 → 账号自动续期」：

- **位置**：该块是「站点与凭据」分组的**第一个子块**（原来排在第 6 位、默认要往下滚才看得到）；标题加状态徽标（`#auth-state-badge`：已配置=绿、未配置=橙、错误=红）。
- 状态行：自动续期、用户名、token 到期时间、来源（login/refresh/userscript）、上次刷新、refresh 到期、错误；
- 用户名、密码（留空=不修改）、自动续期开关、「保存并登录」「立即刷新」「清除凭据」；
- **「自动续期」勾选/取消立即保存**（`POST /auth/config {autoRefresh}`），不再必须点「保存并登录」；
- 所有按钮结果走 toast；错误只显示服务端已脱敏的 message。

**可发现性**：GPT 工作区页运行控制里有「账号续期：未配置/已配置（用户名·token 到期）→」链接（`#ws-auth-link`），点一下跳到设置页并滚动到该块。数据来源是 `GET /workspace` 响应里新增的 `auth` 摘要（复用 `authSession.status()`）。

CLI `status` 同时打印 auth 摘要（无 secret）。

## 8. 边界与风险

- **本地静态保护**：加密密钥与密文都在 daemon 目录，不是 OS 级钥匙串；能读目录的人可解密。清除凭据或换机需重新输入密码。
- **refresh 100 天且不轮换**：长期不用会失效，需要重新登录；refresh 失效且没有保存密码时只能重新输入。
- **用户名密码登录会新增 refresh cookie**：与浏览器会话相互独立；改密码后 daemon 需重新登录。
- **auth 服务不可达**：15 分钟定时器与启动检查都会记录 `lastError`，但不会阻塞翻译/工作区；已有 access 到期后请求会 401 并尝试强制刷新。
- **不记录 secret**：不要在日志、错误消息、测试夹具里输出密码/refresh；测试只用假值，且断言 `/settings`、`/auth/status`、`/ui` 内嵌状态不含 secret。

## 9. 测试

- `daemon/auth-test.mjs`（11/0）：AES-GCM 往返、JWT payload/exp、刷新阈值、Set-Cookie 解析、登录保存加密凭据、refresh 成功、refresh 失效回退密码登录、token 优先级（更晚过期才接受）、`ensureFresh`、`clear`，**+ `setAutoRefresh` 即时落库**。
- `daemon/daemon-test.mjs`（182/0）：`/auth/status|login|refresh|clear`、**`/auth/config`**、`/auth` 推送优先级、401 自动刷新后重发一次、刷新失败保留原 401、设置页控件存在且无 secret、**`/workspace` 响应含 auth 摘要**。
