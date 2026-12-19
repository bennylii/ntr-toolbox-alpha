# spec-17 工作区双向同步（快照上行 + 操作/完成状态下行）

状态：**已停用**（2026-12 起任务队列同步撤销）。关联：spec-14（串行工作区执行器）、spec-11（凭据/连接通道）。

> **现状**：油猴不再推 `workspace-gpt` 快照、也不再应用 daemon 下发的 `workspace_ops`；`POST /workspace/snapshot|request` 与 `/workspace/ops/claim|ack|retry` 对旧版页面只回 `{ok:true,disabled:true}`（数据丢弃、不入队、不墓碑、不写回），`/ping.pendingWorkspace=false`、`pendingWorkspaceOps=0`。任务只走「加入 Daemon 队列」直投与控制台原生表单。下文为历史实现记录（`workspace_jobs`/`workspace_ops` 表、runner 内部导入/墓碑逻辑仍保留用于旧库数据与测试）。

## 现行约定与旧库升级

- 默认 `WorkspaceRunner` 禁用回放，`site` 和 `daemon` 两种来源的排序、重试、清空、暂停、失败和完成都只更新本机队列。重排也跳过站点写回载荷构造。只有内部测试夹具可显式传入 `legacyReplay:true` 来验证历史快照、租约和来源隔离。
- `POST /workspace/control` 的 `ops-retry`、`reimport` 返回 `disabled:true`。`revive-tombstones` 仅恢复带指定墓碑标记的旧站点行，跳过原生行和有待写回操作的行。旧页面领取结果为 `ops:[]`。
- `serve` 取得数据库实例锁后、构造运行器前执行 `Store.retireWorkspaceOps()`。同一事务内按需补可空列 `previousState`，把 `pending`、`inflight`、`failed` 原状态存入该列并转为 `retired`。原载荷、时间及已应用记录保留。重复启动不复制记录，CLI 查询不执行退役。
- `retired` 不参与领取、重试、待发计数和墓碑保护。过期租约重置和旧操作清理只在显式回放时执行。回退程序时保留退役状态，不重新投递。

## 历史实现记录（以下各节均已停用）

旧版实现涉及 `daemon/store.mjs`、`daemon/workspace-runner.mjs`、`daemon/workspace-task.mjs`、`daemon/server.mjs` 和油猴的快照与操作桥。现行队列执行规则见 [spec-14](spec-14-serial-workspace.md)。

---

## 1. 目标与边界

旧 GPT 工作区只被 daemon **只读镜像**：daemon 的重试/排序/完成状态只影响自己的队列，站点看不到。本规格把同步改为双向：

- **站点 → daemon**：`workspace-gpt` 的 `jobs[]` 与 `uncompletedJobs[]`（完成/失败记录）随快照上行；
- **daemon → 站点**：daemon 的队列操作与完成状态经 `workspace_ops` 队列写回 `workspace-gpt`。

明确不做：

- 不写 `workspace-gpt-pipeline`（新并发工作区）；
- 不同步 `workers`（端点池仍走 `/auth`，spec-11/spec-15）；
- 不执行 local/personal/personal2 任务，也不把它们的操作写回站点；
- **不双向同步 daemon 原生任务**（`workspace_jobs.origin='daemon'`）：它们不写 `workspace-gpt`，站点快照也不会覆盖/墓碑它们；需要站点可见时改用「队列目标：站点」；
- 不做冲突合并：**最后写入为准**，两侧不要同时跑同一队列。

## 2. 数据模型

### 2.1 快照（上行）

`POST /workspace/snapshot` body：

```js
{
  origin, page, auto, readable, truncated,
  workersCount, uncompletedCount,
  jobs:    [{ task, description, createAt, finishAt?, progress:{finished,total,error} }],
  records: [{ task, description, createAt, finishAt?, progress:{finished,total,error} }]
}
```

- `jobs` 来自 `workspace-gpt.jobs`，`records` 来自 `workspace-gpt.uncompletedJobs`；
- `normalizeWorkspaceSnapshot` 各自去重、截到 500 条，计入 1MB 上限；`truncated` 透传；
- 指纹 `ntr-daemon-workspace-fp` 包含两者，任一变化才自动推送；
- 快照只带任务元数据，**不带 workers 的 key/endpoint**。

### 2.2 操作队列（下行）

`workspace_ops`（第 21 张表，`CREATE TABLE IF NOT EXISTS` 对旧库自动生效）：

```sql
id INTEGER PRIMARY KEY AUTOINCREMENT,
kind TEXT NOT NULL,                 -- retry|retry-all|move|delete|clear-done|clear-queue|clear-records|reorder|complete|progress
task TEXT NOT NULL,
payloadJson TEXT DEFAULT '',
state TEXT NOT NULL DEFAULT 'pending',  -- pending|inflight|applied|failed
claimId TEXT DEFAULT '',
claimedAt INTEGER DEFAULT 0,
error TEXT DEFAULT '',
createAt INTEGER NOT NULL,
appliedAt INTEGER DEFAULT 0
```

启动时 `purgeWorkspaceOps`：过期 `inflight` 回 `pending`，清理 7 天前 `applied/failed`。

## 3. daemon 侧

### 3.1 何时入队

| 动作 | kind | payload |
|---|---|---|
| 单任务重试（failed/ignored → pending） | `retry` | `{description, top:false\|true}` |
| 重试未完成（本地 **failed 与 ignored** → pending） | `retry-all` | `{top:false\|true, tasks?:[…]}`（一条，不逐任务） |
| 上移/下移/置顶/置底 | `move` | `{direction:'up'\|'down'\|'top'\|'bottom'}` |
| 删除 | `delete` | `{scope:'jobs'\|'all'}`（done/failed/记录来源才删记录） |
| 清空已完成 | `clear-done` | `{}` |
| 清空队列（不含运行中） | `clear-queue` | `{tasks:[…]}` |
| 清空完成记录 | `clear-records` | `{tasks:[…]}` |
| 重排顺序（拖拽/批量） | `reorder` | `{tasks:[…]}`（完整顺序） |
| 任务完成/失败 | `complete` | `{state:'done'\|'failed', progress, description, finishAt}` |
| 暂停/中断 | `progress` | `{progress, description?}` |

`retry` 是**单任务**；`retry-all` 只写一条，由页面一次处理所有未完成记录，避免 N 条重复。
`retry-all` 的 `top=true` 表示「重试并置顶」，页面侧把重试出来的任务插到 `jobs` 队首；`tasks` 非空时**只处理列出的任务**。
`clear-queue` / `clear-records` 带上被清掉的 task 列表，页面侧只删这些任务（`jobs` 与 `uncompletedJobs` 两侧都删），避免整池清空误伤站点上的其它任务。

### 3.2 claim / ack / retry

- `POST /workspace/ops/claim {claimId, limit}`：事务内把 `pending`（或 60 秒租约过期的 `inflight`）标 `inflight`，返回 `{claimId, ops:[{id,kind,task,payload,createAt}]}`；无操作时 `ops:[]`；
- `POST /workspace/ops/ack {claimId, results:[{id,ok,error}]}`：`ok` → `applied`，否则 `failed`（保留错误，不无限重放）；
- `POST /workspace/ops/retry`：把所有 `failed` 重置 `pending`（控制台「重试失败写回」）；
- `/ping.pendingWorkspaceOps` 只返回计数；控制台队列页显示待同步/进行中/失败。

租约语义：同一时刻只有一个标签页能拿到同一批 op；ack 丢失时 60 秒后重新 claim，页面侧操作幂等，重放安全。

## 4. 页面侧应用

`daemonApplyWorkspaceOps(base)`：

1. 读 `workspace-gpt` 原始 JSON（不调用会写回迁移的 `StorageUtils._getData`）；读不到则所有 op 标失败，不写；
2. 逐条应用（幂等）：
   - `retry`：从 `uncompletedJobs` 找描述；`jobs` 里没有同 task（或旧条目已 `finishAt`）时追加；`payload.top` 时置顶；删除同 task 记录；
   - `retry-all`：未完成且非 local 的记录移回 `jobs`，已完成记录与 local 记录保留；`payload.tasks` 非空时**只处理列出的任务**；`payload.top` 时重试出来的任务插到队首；
   - `move`：按 direction 重排 `jobs`；
   - `delete`：删 `jobs` 同 task；`scope:'all'` 同时删记录；
   - `clear-done`：删已完成 job 与已完成记录；
   - `clear-queue`：删 `payload.tasks` 列出的未完成任务（`jobs` 与 `uncompletedJobs` 两侧都删）；
   - `clear-records`：删 `payload.tasks` 列出的完成记录（`jobs` 与 `uncompletedJobs` 两侧都删）；
   - `reorder`：按 `payload.tasks` 的顺序重排 `jobs`；不在列表里的任务保持原相对顺序排在后面；
   - `complete`：从 `jobs` 删除；记录 upsert（`done` 才写 `finishAt`；`failed` 保持未完成，站点「重试未完成」还能再次拾取）；
   - `progress`：更新对应 job（或记录）的 progress/description；
3. 有变化才 `StorageUtils._setData('workspace-gpt', data)`（发合成 StorageEvent，站点 Vue 感知）；
4. `POST /workspace/ops/ack`；
5. 有变化立即 `daemonPushWorkspace(force:true)`，daemon 不依赖指纹即可拿到规范状态。

`workspaceAddJob` 对齐站点语义：同 task 已存在且旧条目没有 `finishAt` 时不重复追加；已完成旧条目允许被新任务替换。

## 5. 导入对账（站点 → daemon）

`importSnapshot` 顺序：**records → jobs**。

- 无行记录：已完成 → `done`；未完成 → `failed`，`progress.fromRecord=true`，可重试；
- 同一 task 同时出现在 records 与 jobs：以队列为准；记录只是历史，未完成 job 恢复 `pending`；
- 站点重新入队：已有行是 `done/failed/ignored` 且 `job.createAt > row.siteCreateAt` → 重置 `pending`（重置日志“站点重新入队”）；
- 站点排序：未截断时按 `snapshot.jobs` 顺序更新 **site 行**的 `sortOrder`；daemon 原生行保留当前槽位；本地未写回的行排后面；
- **原生任务隔离**：`origin='daemon'` 的行在 records/jobs 两个循环里直接跳过（`nativeSkipped` 计数），不更新状态/描述，也不参与墓碑与站点排序；
- **墓碑保护**：`seen jobs ∪ seen records ∪ 有 pending/inflight 写回操作的 task ∪ 全部原生任务` 不墓碑；`failed` 行只要还在站点记录里就保留。避免「刚完成写回、快照还没刷新」被误判删除；
- `truncated=true` 时跳过整轮墓碑。

## 6. 控制面

| 方法/路径 | 语义 |
|---|---|
| `POST /workspace/snapshot` | jobs + records 上行；保存镜像、清同步标志、对账 |
| `POST /workspace/request` | 置「请油猴强推一次」标志（5 分钟 TTL） |
| `GET /workspace` | `ops:{pending,inflight,failed,lastError}`、`records`、队列/镜像 |
| `POST /workspace/control` | 见 §3.1；另含 `start/pause/reimport/move-up/move-down/...` |
| `POST /workspace/ops/claim` | 领取（60 秒租约） |
| `POST /workspace/ops/ack` | 回报结果 |
| `POST /workspace/ops/retry` | failed → pending |
| `GET /ping` | `pendingWorkspaceOps`（计数） |

## 7. 边界与风险

- **两侧同时运行**：站点 worker 与 daemon runner 同时跑同一队列会重复上传；站点 worker 默认不运行，启动 daemon 端点前确认站点侧没有手动开跑。无法从 daemon 探测站点 worker。
- **最后写入为准**：站点队列在 daemon 应用 op 后被站点其它标签页改动，可能被快照覆盖；不做字段级合并。
- **`retry-all` 的 local 保护**：本地任务不会移回 `jobs`；daemon 也不会为 local 生成操作。
- **原生任务没有站点副本**：`origin='daemon'` 的任务只活在 daemon，站点队列/记录/墓碑都看不到；所有操作也不产生 `workspace_ops`。
- **记录无进度**：`progress` 缺失时完成判定为 false（视为未完成），可重试。
- **`workspace-gpt` 不可读**（隐私模式/键结构异常）：ops 全部标失败，快照 `readable=false` 时 daemon 只更新镜像、不导入/不墓碑。
- **多标签页**：claimId + 租约避免并发领取；重复应用幂等；ack 丢失可安全重放。

## 8. 测试

- `daemon/workspace-test.mjs`（52/0）：records 归一化/导入、job 优先、站点重新入队、排序、墓碑保护、写回 claim/ack/失败重试、reorder/clearQueue/clearRecords/retryAll，**+ 原生 add/origin、截断快照/交错槽位、记录状态机与复活、混合 origin 写回过滤、外部书锁唤醒、多连接原子领取、书锁**。
- `daemon/locks-test.mjs`（18/0）：锁 holder/PID/冲突文案、心跳异常、Store TTL/清理、单实例锁与真实子进程竞争、旧库 `origin` 迁移。
- `daemon/daemon-test.mjs`（192/0）：快照 records、`/workspace/ops/*`、`/ping.pendingWorkspaceOps`、控制面、records 镜像，**+ `add`（top 顺序/单数/400）、原生隔离、`locks[]` 填充态/`clear-lock`（force）/`clear-dead-locks`、单实例锁**。
- `tools/.e2e-daemon-sync.js`（52/52）：records 快照、5 类 op 在真实 `workspace-gpt` 上的应用、ack、应用后强推，**+ reorder/clear-queue/clear-records/retry-all(top)**；Addon 桥同套件覆盖。
- `tools/.e2e-daemon-queue-add.js`（45/45）：`排队GPT v2` 目标 Daemon 不写站点、站点目标旧行为不变、新模块手动/当前页/文库/错误协议/501 分批置顶/离线；`tools/.e2e-daemon-queue-live.js`（12/12）：真 daemon + userjs 直投 + `finally` 清理。
- `tools/.e2e-workspace-gui.js`（86/86）：写回计数、↑↓、日志面板、记录表、分页/筛选/拖拽/清空，**+ 原生表单边界/来源标签/锁面板填充态与强制清理**。
