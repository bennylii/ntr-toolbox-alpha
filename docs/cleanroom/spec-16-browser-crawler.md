# spec-16 浏览器爬虫（外部解析器 + Addon 抓取通道）

状态：**已实施**（v0.8.0-alpha.3 未发布批次）。上游参考：`auto-novel/packages/crawler`（GPL-3.0，独立仓库）与 auto-novel addon 1.9.x 的传输 API。本仓库**不复制、不打包、不新增 npm 依赖**，只做运行时动态加载与协议转换。

实现文件：`daemon/crawler-service.mjs`（加载/调度/传输选择）、`daemon/crawler-writeback.mjs`（源站数据写回站点）、`daemon/browser-bridge.mjs`（daemon 侧请求队列）、`daemon/server.mjs`（`/crawler/*`、`/browser/*`）、`daemon/workspace-runner.mjs` + `translate-pipeline.mjs`（钩子）、`ntr-toolbox-alpha.user.js`（页面侧 Addon 桥）、`daemon/ui.mjs`（状态与设置）。

---

## 1. 为什么不是「重写爬虫」

addon 1.9.3 本体只提供 `Addon.fetch / tabFetch / tabDomQuery / cookiesStatus / cookiesPatch`，是浏览器跨域抓取与绕 Cloudflare 的**传输层**；真正的站点解析器在 `auto-novel/packages/crawler`（`WebNovelCrawler` + 六个 provider）。

因此本实现把两件事分开：

- **解析**：动态加载现成 GPL 包，绝不复制源码；
- **传输**：`direct`（Node 经本地代理）或 `browser`（把请求交给页面 addon），由配置决定。

加载不到时，任务仍可执行：逐章回退站点服务端同步（`chapter-task?sync=true`）。

## 2. 动态加载

`CrawlerService.reload()` 的候选路径（按顺序，存在即试）：

1. 环境变量 `AUTO_NOVEL_CRAWLER`；
2. 配置 `config.crawler.modulePath`；
3. `%USERPROFILE%/auto-novel/packages/crawler/dist/index.js`（或 `$HOME/...`）；
4. `<repo>/../auto-novel/packages/crawler/dist/index.js`、`<repo>/auto-novel/packages/crawler/dist/index.js`。

加载要求模块导出 `WebNovelCrawler` 类；`ky` 用 `createRequire(modulePath).resolve('ky')` **从爬虫包自己的 node_modules** 解析，因此 daemon 仍保持零依赖。任一候选失败都记录 `lastError`，继续试下一个；全部失败时 `reload()` 抛错，UI/接口返回明确原因。

`status()`：

```js
{ loaded, modulePath, providers: ['syosetu','kakuyomu','novelup','hameln','alphapolis','pixiv'],
  transport: 'auto'|'direct'|'browser', effectiveTransport: 'browser'|'direct',
  addonVersion, addonConnected, lastError, loadedAt }
```

## 3. provider 与传输

| provider | direct/browser fetch | tab 通道 | 备注 |
|---|---|---|---|
| syosetu | `ky(fetch)` | — | 构造时 `{concurrency: 2}` |
| kakuyomu / novelup / pixiv | `ky(fetch)` | — | pixiv 需要 DOMParser shim |
| hameln | — | `tabFetch` | 先 `cookiesPatch` 写 `over18=off`（`syosetu.org` + `h.syosetu.org`） |
| alphapolis | — | `tabFetch` | `forceWaitForLoad=true`（Cloudflare 等待） |

`#useBrowser()`：

- `transport='direct'` → 永远 direct；
- `transport='browser'` → 永远 browser（未连接时会失败并回退服务端同步）；
- `transport='auto'`（默认）→ Addon 通道 90 秒内有心跳则 browser，否则 direct。

`direct` 使用 daemon 的统一 `proxyFetch`（遵循控制台「网络代理」，默认关闭、回环直连）。

## 4. pixiv DOMParser shim

爬虫的 pixiv 实现用 `DOMParser` 读取账号设置页的 `input[name=...].checked`。Node 没有 DOMParser，`installDomParserShim()` 在**单次调用期间**安装一个极简实现（仅支持 `input[name="..."]`，用正则识别 `checked`），调用结束立即恢复（原本不存在则删除全局属性）。纯函数 `parsePixivSettings(html, name)` 可单测。

## 5. Addon 浏览器桥

### 5.1 daemon 侧（`browser-bridge.mjs`）

内存队列，不落盘、不记录 body。

- `request({url, method, headers, bodyB64|body, transport:'fetch'|'tab', tabUrl, provider, forceWaitForLoad})` → `Promise<Response>`；
- `next(waitMs)`：长轮询取一条；无请求时挂起，`wait` 上限 30 秒；
- `resolve({id,status,statusText,headers,bodyB64,error})`：回填为真正的 `Response`（Node 全局）；
- `hello({version})`：记录页面通道在线（90 秒窗口）；
- `close()`：进程收尾时让所有等待请求立即失败；
- 超时 90 秒/条，请求体上限 10MB。

**白名单**（`hostAllowed`）：只允许 http/https，主机必须是以下之一或其子域：

`syosetu.com`、`kakuyomu.jp`、`novelup.plus`、`syosetu.org`、`h.syosetu.org`、`alphapolis.co.jp`、`www.alphapolis.co.jp`、`pixiv.net`、`www.pixiv.net`、`i.pximg.net`。

**方法**：`GET / HEAD / POST`。其他方法（PUT/DELETE 等）直接拒绝——爬虫只需要读源站。

### 5.2 页面侧（油猴）

`daemonBridgeEnsure(base)` 单飞；`daemonBridgeLoop(base)`：

1. 等 `unsafeWindow.Addon` 就绪（最多 3 秒；`data-auto-novel-addon` 属性或 `auto-novel-addon-ready` 事件）；
2. `POST /browser/hello {version}`；
3. 循环 `GET /browser/next?wait=20000`（客户端 35 秒 abort）：
   - `204` = 空闲，连续 15 次（约 5 分钟）退出，下次 `/ping.browserBridgeActive` 再拉起；
   - `200` → `daemonBridgePerform(request)` → `POST /browser/result`。

`daemonBridgePerform`：

- `fetch` → `Addon.fetch(url, init)`；
- `tab` → hameln 先 `cookiesPatch`；`Addon.tabFetch({tabUrl, forceWaitForLoad}, url, init)`；若响应带 `redirected`，按 `redirectUrls`/`redirectUrl` 跟随最多 5 跳；
- 响应头转普通对象；`arrayBuffer()` 转 base64（分块 `btoa`，避免大响应爆栈）；
- 任一步失败回传 `{id, error}`，daemon 侧 reject，爬虫按章回退服务端同步。

不新增 `GM_xmlhttpRequest`/grant；桥只在站点域（或放行的本机 mock）运行。

## 6. 写回站点

`crawler-writeback.mjs` 按站点契约写：

- 小说：`POST/PUT /api/novel/{provider}/{novel}`，body 严格为 `{title,authors,type,attentions,keywords,points,totalCharacters,introduction,toc}`；
- 章节：`POST/PUT /api/novel/{provider}/{novel}/chapter/{chapterId}`，body `{paragraphs}`。

### 6.1 目录规则

`writeNovelMetadata`：

1. 源站目录为空 → `skipped`；
2. 站点小说不存在（404/5xx）→ `POST` 创建；若返回 400「小说已存在」则重读后走更新；
3. 存在 → 全量比较（`currentNovelBody` 归一化，toc `createAt` 兼容 epoch 秒与 ISO 字符串）：
   - 完全一致 → `unchanged`；
   - **非 sync** 且新目录更短 → `skipped`；
   - **非 sync** 且 `classifyTocUpdate` 判定 `existing-updated`（已有条目标题/ID/顺序变化）→ `skipped`（只允许追加）；
   - **非 sync** 且无新增 → `skipped`；
   - 其余（sync，或仅追加）→ `PUT`。

`classifyTocUpdate` 是独立实现，只按行为对齐：已有章集合、逐项相等、旧目录必须是新目录的子序列。

### 6.2 章节规则

`writeChapterSource`：

- `force`（任务档位 `sync`）→ 先 `PUT`；404/「章节不存在」→ `POST`；
- 非 force → 直接 `POST`；400「章节已存在」→ `exists`（视为跳过，使用站点现有内容）；
- 其他错误 → `error`，管线收到 `{sync:true}` 回退服务端同步。

## 7. 管线钩子

`translate-pipeline.runBook(..., {beforeBook, beforeChapter})`：

- `beforeBook`：取翻译任务之前调用一次，先抓元数据/更新目录，这样后续 toc 是新的；
- `beforeChapter({target, chapterIndex, chaptersTotal})`：每章取 task 之前调用，返回 `{sync}`；`true` 时站点 `chapter-task?sync=true` 会服务端抓源。

**没有爬虫钩子时的服务端回退**：`translate-pipeline` 收到 `options.syncSource === true`（任务档位 `sync`）但**没有** `beforeChapter` 钩子时，仍然把 `chapterSync` 置为 true，改为调用站点服务端 `chapter-task?sync=true` 抓源；此前这一档会静默退化成 `expire`（不抓源）而只在日志里留痕。

`workspace-runner` 仅在 `parsed.useBrowserCrawler === true` 且任务为 web 时注入；`sync` 档把 `syncSource` 传给写回（force），译文档位仍按 `expire`。

日志走结构化 `scope:'crawler'`：元数据、目录动作（created/updated/skipped/error）、章节抓取、回退原因。

## 8. 配置与 UI

`config.crawler = { modulePath: '', transport: 'auto' }`。

控制面：

| 方法/路径 | 语义 |
|---|---|
| `GET /crawler/status` | `{crawler, bridge}`（不含任何凭据） |
| `POST /crawler/config` | `{modulePath, transport}`，保存并立即 reload；未知 transport 400 |
| `POST /crawler/reload` | 按当前配置重新加载 |

设置页「站点与凭据 → 浏览器爬虫」：模块路径、传输方式（auto/direct/browser）、保存、重新加载、状态行（已加载/未加载、六个 provider、有效传输、Addon 版本/连接、错误）。工作区运行控制显示同一状态摘要。

## 9. 边界与风险

- **GPL 边界**：本仓库不包含任何 crawler 源码；用户需自备 auto-novel checkout 或通过 `AUTO_NOVEL_CRAWLER` 指向模块。没有该包时只能走站点服务端同步。
- **Addon 通道依赖打开的站点标签页**：没有 n.novelia.cc 标签页（且未装 addon）时，`auto` 会退回 direct；Cloudflare/登录失败按章回退服务端。
- **白名单是安全边界**：只允许六个源站与 pximg，只允许 GET/HEAD/POST；不要为方便放开任意主机。
- **pixiv 未登录**会抓取失败，按章回退；不在 daemon 保存源站账号。
- **目录写回**：非 sync 只允许追加，源站删章不会同步删站点；需要覆盖时使用任务档位 `sync`。
- **Addon tab 可能弹可见标签页**；hameln/alphapolis 走 tab 是上游行为，日志会标注回退原因。

## 10. 测试

- `daemon/crawler-test.mjs`（12/0）：临时假 crawler 模块 + 假 ky（覆盖模块加载、`WebNovelCrawler` 缺失、transport 选择、pixiv shim、目录创建/更新/仅追加/缩短拒绝、章节 force PUT→POST、非 force 已存在跳过、`prepareBook`/`prepareChapter` 失败回退 `{sync:true}`）。
- `daemon/daemon-test.mjs`（182/0）：`/crawler/status|config|reload` 与 `/browser/hello|next|result`（含 204 空闲与白名单拒绝）。
- `daemon/translate-test.mjs`（35/0）：**无爬虫钩子时 `syncSource` 仍走站点服务端 `chapter-task?sync=true`**。
- `tools/.e2e-daemon-sync.js`（52/52）：页面注入假 `window.Addon`，验证 `fetch`/`tabFetch`、hameln `cookiesPatch`、base64 回传与结果回填。
