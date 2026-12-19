// daemon/workspace-runner.mjs —— 移植的旧「串行 GPT 工作区」：持久队列 + 快照同步 + 逐 job/章/段执行
// 语义锚点（auto-novel c11cdbfe 的旧 GptWorkspace/JobWorker）：
// - 队列 FIFO，一个 job 跑完才跑下一个；job 内逐章、章内逐段（Sakura 式分段 + 前段对照，强制串行）。
// - 任务串与档位/区间语义由 workspace-task.mjs 解析（web 区间、文库按卷、local 仅镜像）。
// - 双向：浏览器把 workspace-gpt 快照推到 daemon；daemon 的队列操作/完成状态经 workspace_ops
//   由油猴 claim/apply/ack 写回站点 localStorage（见 spec-17/18）。
// - 自动导入未完成任务，但不自动开跑；开始前由 UI 要求确认站点 GPT-pipeline worker 已停止。
import {
  normalizeWorkspaceSnapshot, parseWorkspaceTask, isWorkspaceJobFinished,
} from './workspace-task.mjs';
import { LOCK_TTL_MS, lockPid, pidAlive } from './book-lock.mjs';
import { requestAuth } from './auth-request.mjs';

const SYNC_TTL_MS = 5 * 60 * 1000;
// 模式化导入（补抓/完成同步）的一次性标记有效期：点击后站点页面迟迟不推送就自动作废
const MODE_TTL_MS = 15 * 60 * 1000;
const IMPORT_MODES = ['additive', 'doneSync'];
// 工作区 Sakura：1500 字 / 20 行；前段对照最多 2 段（单段预算 3000）、后文参考 1 段
export const POOL_WORKER_ID = '__pool__';
export const MIN_LANES = 2;
export const MAX_LANES = 8;
const laneKeyAt = (index) => String.fromCharCode(97 + index);
const normalizeLaneCfg = (raw) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const workerId = String(src.workerId || '').trim().slice(0, 200);
  const workerIds = Array.isArray(src.workerIds)
    ? Array.from(new Set(src.workerIds.map((x) => String(x || '').trim().slice(0, 200)).filter(Boolean))).slice(0, 50)
    : [];
  return {
    workerId,
    ...(workerIds.length > 0 ? { workerIds } : {}),
  };
};
const DEFAULT_CONFIG = {
  autoImport: true, segLength: 1500, segMaxLines: 20,
  prevSegLength: 3000, prevSegCount: 2, nextSegCount: 1,
  workerId: '', secondaryWorkerId: '',
  lanes: [{ workerId: '' }, { workerId: '' }],
};
const TERMINAL = new Set(['done', 'ignored']);
const nowLog = (scope, msg, level = 'info', extra = null) => ({
  at: Date.now(), level, scope, msg: String(msg == null ? '' : msg).slice(0, 500), ...(extra || {}),
});

const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
};

const safeParse = (task) => {
  try { return parseWorkspaceTask(task); } catch (err) {
    return { task: String(task || ''), supported: false, reason: (err && err.message) || String(err), type: '', bookKey: '' };
  }
};

// 快照 origin 只做日志/守卫展示：取主机名，非法标 invalid，空标 -
const snapshotOriginLabel = (raw) => {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  try { const u = new URL(text); return u.hostname || 'invalid'; } catch { return 'invalid'; }
};

export const TOMBSTONE_MARKER = '站点任务已删除（同步墓碑）';

export const SITE_ORIGIN_FALLBACK = 'https://n.novelia.cc';
// 用户可见链接绝不指向本机/内网/mock：快照 origin 可能来自测试车道（127.0.0.1:8790）
export function isLocalOrPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^(fc|fd|fe8|fe9|fea|feb)[0-9a-f]{2}:/.test(host)) return true;
  if (/^::ffff:(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
  return false;
}
// 链接源站点：优先控制台保存的站点 origin，其次快照 origin；私网/回环一律回退默认站点
export function pickSiteOrigin(configOrigin, snapshotOrigin) {
  for (const raw of [configOrigin, snapshotOrigin]) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) continue;
    try {
      const u = new URL(text);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (isLocalOrPrivateHost(u.hostname)) continue;
      return u.origin;
    } catch { /* 非法 URL 继续看下一个候选 */ }
  }
  return SITE_ORIGIN_FALLBACK;
}

export class WorkspaceRunner {
  constructor({ store, pipeline, crawler = null, log = console, legacyReplay = false }) {
    this.legacyReplay = legacyReplay === true;
    this.store = store;
    this.pipeline = pipeline;
    this.crawler = crawler;
    this.log = log;
    this.lanes = [0, 1].map((index) => this.#makeLane(index));
    this.crawlerChain = Promise.resolve();
    this.laneWaiters = new Set();
    // 运行中任务的日志尾（最近 120 条）+ 实时总数：/workspace 默认轮询直接走内存，避免读盘
    this.activeLogs = new Map();
    this.#migrateConfig();
    this.#syncLanes(this.getConfig().lanes.length);
    if (this.legacyReplay) this.store.purgeWorkspaceOps();
    try {
      if (typeof this.store.repairIncompleteDoneWorkspaceJobs === 'function' && !this.store.getConfig('workspaceIncompleteDoneMigrated')) {
        const fixed = this.store.repairIncompleteDoneWorkspaceJobs();
        this.store.setConfig('workspaceIncompleteDoneMigrated', { at: Date.now(), fixed });
        if (fixed > 0) this.log.log(`[workspace] 修正历史误报完成任务 ${fixed} 个（进度未完成 → failed，可重试）`);
      }
    } catch (e) {
      try { this.log.error(`[workspace] 历史误报完成修正失败：${(e && e.message) || e}`); } catch { }
    }
  }

  #makeLane(index) {
    return {
      index,
      key: laneKeyAt(index),
      running: false,
      stopping: false,
      stopAfterBook: false,
      // 用户显式暂停过这条 lane：重试已完成任务时不再自动开跑，必须手动点「开始」
      userPaused: false,
      currentTask: '',
      currentBookKey: '',
      activeWorkerId: '',
      activeWorkerIds: null,
      startedAt: 0,
      waitingLock: false,
      abortController: null,
      loopPromise: null,
    };
  }

  #syncLanes(targetCount) {
    const desired = Math.max(MIN_LANES, Math.min(MAX_LANES, Math.floor(Number(targetCount) || MIN_LANES)));
    while (this.lanes.length < desired) {
      this.lanes.push(this.#makeLane(this.lanes.length));
    }
    while (this.lanes.length > desired) {
      const tail = this.lanes[this.lanes.length - 1];
      if (tail.running || tail.stopping || tail.loopPromise) break;
      this.lanes.pop();
    }
  }

  get running() { return this.lanes.some((lane) => lane.running); }
  get stopping() { return this.lanes.some((lane) => lane.stopping); }
  get currentTask() { return (this.lanes.find((lane) => lane.currentTask) || {}).currentTask || ''; }
  get currentTasks() { return this.lanes.map((lane) => lane.currentTask).filter(Boolean); }

  // 热路径只取行元数据（不读日志文件）；旧/桩 store 没有 getWorkspaceJobMeta 时回退
  #getJobMeta(task) {
    if (typeof this.store.getWorkspaceJobMeta === 'function') return this.store.getWorkspaceJobMeta(task);
    return this.store.getWorkspaceJob(task);
  }

  // 旧默认 500/1000 → 新默认 1500/3000/20 行；用户手动改过的值不覆盖
  #migrateConfig() {
    if (this.store.getConfig('workspaceSegMigrated') === true) return;
    const saved = this.store.getConfig('workspace');
    const cfg = saved && typeof saved === 'object' ? saved : {};
    const patch = {};
    if (cfg.segLength === undefined || Number(cfg.segLength) === 500) patch.segLength = 1500;
    if (cfg.prevSegLength === undefined || Number(cfg.prevSegLength) === 1000) patch.prevSegLength = 3000;
    if (cfg.segMaxLines === undefined) patch.segMaxLines = 20;
    if (Object.keys(patch).length > 0) this.setConfig(patch);
    this.store.setConfig('workspaceSegMigrated', true);
  }

  // ---- 配置 ----
  getConfig() {
    const saved = this.store.getConfig('workspace');
    const src = saved && typeof saved === 'object' ? saved : {};
    let lanes;
    if (Array.isArray(src.lanes) && src.lanes.length > 0) {
      lanes = src.lanes.slice(0, MAX_LANES).map(normalizeLaneCfg);
      while (lanes.length < MIN_LANES) lanes.push({ workerId: '' });
    } else {
      lanes = [
        normalizeLaneCfg({ workerId: src.workerId || '' }),
        normalizeLaneCfg({ workerId: src.secondaryWorkerId || '' }),
      ];
    }
    return {
      ...DEFAULT_CONFIG,
      ...src,
      lanes,
      workerId: lanes[0].workerId,
      secondaryWorkerId: lanes[1].workerId,
    };
  }
  setConfig(patch = {}) {
    const current = this.getConfig();
    const next = { ...current, lanes: current.lanes.map((l) => normalizeLaneCfg(l)) };
    if (patch.autoImport !== undefined) next.autoImport = patch.autoImport === true;
    if (patch.segLength !== undefined) next.segLength = clampInt(patch.segLength, current.segLength, 100, 50000);
    if (patch.segMaxLines !== undefined) next.segMaxLines = clampInt(patch.segMaxLines, current.segMaxLines, 1, 200);
    if (patch.prevSegLength !== undefined) next.prevSegLength = clampInt(patch.prevSegLength, current.prevSegLength, 0, 100000);
    if (patch.prevSegCount !== undefined) next.prevSegCount = clampInt(patch.prevSegCount, current.prevSegCount, 0, 20);
    if (patch.nextSegCount !== undefined) next.nextSegCount = clampInt(patch.nextSegCount, current.nextSegCount, 0, 20);
    if (Array.isArray(patch.lanes)) {
      const norm = patch.lanes.slice(0, MAX_LANES).map(normalizeLaneCfg);
      while (norm.length < MIN_LANES) norm.push({ workerId: '' });
      next.lanes = norm;
    }
    if (patch.laneUpdate && typeof patch.laneUpdate === 'object') {
      const idx = Number(patch.laneUpdate.index);
      if (Number.isInteger(idx) && idx >= 0 && idx < next.lanes.length) {
        next.lanes[idx] = normalizeLaneCfg({
          ...next.lanes[idx],
          ...(patch.laneUpdate.workerId !== undefined ? { workerId: patch.laneUpdate.workerId } : {}),
          ...(patch.laneUpdate.workerIds !== undefined ? { workerIds: patch.laneUpdate.workerIds } : {}),
        });
      }
    }
    // 双向兼容旧 字段 workerId / secondaryWorkerId
    if (patch.workerId !== undefined) {
      next.lanes[0] = normalizeLaneCfg({ ...next.lanes[0], workerId: patch.workerId });
    }
    if (patch.secondaryWorkerId !== undefined) {
      next.lanes[1] = normalizeLaneCfg({ ...next.lanes[1], workerId: patch.secondaryWorkerId });
    }
    next.workerId = next.lanes[0].workerId;
    next.secondaryWorkerId = next.lanes[1].workerId;
    this.store.setConfig('workspace', next);
    this.#syncLanes(next.lanes.length);
    return next;
  }

  addLane() {
    const cfg = this.getConfig();
    if (cfg.lanes.length >= MAX_LANES) {
      return { ok: false, error: `最多支持 ${MAX_LANES} 个并发通道` };
    }
    const config = this.setConfig({ lanes: [...cfg.lanes, { workerId: '' }] });
    return { ok: true, index: config.lanes.length - 1, config };
  }

  removeLane(laneIndex) {
    const idx = Number(laneIndex);
    const cfg = this.getConfig();
    if (!Number.isInteger(idx) || idx < MIN_LANES || idx >= cfg.lanes.length) {
      return { ok: false, error: `只能移除第 ${MIN_LANES + 1}–${cfg.lanes.length} 号通道（端点 1 和 2 为基础通道）` };
    }
    const lane = this.lanes[idx];
    if (lane && (lane.running || lane.stopping || lane.loopPromise)) {
      return { ok: false, error: `通道 ${idx + 1} 正在运行中，请先暂停再移除` };
    }
    const nextLanes = cfg.lanes.filter((_, i) => i !== idx);
    this.lanes.splice(idx, 1);
    for (let i = 0; i < this.lanes.length; i += 1) {
      this.lanes[i].index = i;
      this.lanes[i].key = laneKeyAt(i);
    }
    const config = this.setConfig({ lanes: nextLanes });
    return { ok: true, removed: idx, config };
  }

  // ---- 手动同步请求（/workspace/request → /ping.pendingWorkspace → 油猴强推）----
  // mode：''（正常全量导入）| 'additive'（补抓新任务）| 'doneSync'（完成同步·双向）。
  // 模式标记是一次性的：下一份可读且 origin 可信的快照消费它，15 分钟过期，互相独立、可并存。
  requestSync(mode = '') {
    const at = Date.now();
    this.store.setConfig('workspaceRequest', { at });
    const key = IMPORT_MODES.includes(mode) ? mode : '';
    if (key) {
      const modes = this.#importModes();
      modes[key] = at;
      this.store.setConfig('workspaceModesOnce', modes);
    }
    return at;
  }
  pendingSync() {
    const req = this.store.getConfig('workspaceRequest');
    const at = req && Number(req.at) || 0;
    return at > 0 && Date.now() - at < SYNC_TTL_MS ? at : 0;
  }
  clearSyncRequest() { this.store.setConfig('workspaceRequest', null); }

  // 读取仍有效的模式标记（读到就丢弃过期项，避免陈旧标记永久横跳）
  #importModes() {
    const saved = this.store.getConfig('workspaceModesOnce');
    const savedModes = saved && typeof saved === 'object' ? saved : {};
    const modes = {};
    const now = Date.now();
    for (const key of IMPORT_MODES) {
      const at = Number(savedModes[key]) || 0;
      if (at > 0 && now - at < MODE_TTL_MS) modes[key] = at;
    }
    return modes;
  }

  // ---- 快照 origin 守卫（墓碑 / 模式化导入共用）----
  // 可信站点 = 控制台保存的 origin（config.origin），未配置时用默认站点。
  // 带 origin 的快照按主机名比对（忽略协议差异）；回环/私网/mock 一律不可信。
  // 空 origin = 库调用/旧测试路径，保持旧行为（浏览器推送总带 origin）。
  #snapshotOriginTrusted(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return true;
    let host = '';
    try {
      const u = new URL(text);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      host = u.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    } catch { return false; }
    if (!host || isLocalOrPrivateHost(host)) return false;
    let trustedHost = '';
    try {
      trustedHost = new URL(String(this.store.getConfig('origin') || '').trim() || SITE_ORIGIN_FALLBACK).hostname.toLowerCase();
    } catch { return false; }
    return host === trustedHost;
  }

  // ---- 手动清理同步墓碑（revive）：恢复被误标 ignored 的 site 行 ----
  // 只恢复 error 带 TOMBSTONE 标记的行；有 pending/inflight 写回 op 的行保留（避免与写回打架）。
  reviveTombstones() {
    const blocked = new Set(this.store.workspaceOpTasks());
    let revived = 0;
    let kept = 0;
    for (const row of this.store.listWorkspaceJobs()) {
      if (row.origin === 'daemon') continue;
      if (row.state !== 'ignored') continue;
      if (!String(row.error || '').includes(TOMBSTONE_MARKER)) { kept += 1; continue; }
      if (blocked.has(row.task)) { kept += 1; continue; }
      this.store.updateWorkspaceJob(row.task, {
        state: 'pending',
        error: '',
        finishedAt: 0,
        startedAt: 0,
        logs: [nowLog('sync', '清除同步墓碑：恢复待处理（保留章节进度，不自动开跑）')],
      });
      revived += 1;
    }
    this.log.log(`[workspace] 墓碑清理：恢复 ${revived} / 保留 ${kept}`);
    return { revived, kept };
  }

  // 计数：当前带墓碑标记的 site 行（控制台徽标用；不含 daemon 原生行与其它 ignored 原因）
  tombstoneCount() {
    if (typeof this.store.workspaceTombstoneCount === 'function') {
      return this.store.workspaceTombstoneCount(TOMBSTONE_MARKER);
    }
    return this.store.listWorkspaceJobs().filter((row) => row.origin !== 'daemon'
      && row.state === 'ignored'
      && String(row.error || '').includes(TOMBSTONE_MARKER)).length;
  }


  // ---- 快照导入（幂等；不自动开跑）----
  importSnapshot(body, meta = {}) {
    if (!this.legacyReplay) return { disabled: true };
    const snapshot = normalizeWorkspaceSnapshot(body);
    if (!snapshot.origin && meta.origin) snapshot.origin = String(meta.origin).slice(0, 200);
    if (!snapshot.page && meta.page) snapshot.page = String(meta.page).slice(0, 200);
    this.store.setConfig('workspaceSnapshot', snapshot);
    this.clearSyncRequest();
    const result = {
      imported: 0, updated: 0, revived: 0, finished: 0, tombstoned: 0,
      unsupported: 0, records: 0, requeued: 0, nativeSkipped: 0, skipped: false,
      additive: false, doneSync: false, originSkipped: false,
      skippedExisting: 0, doneMarked: 0, completeResent: 0,
    };
    const config = this.getConfig();
    if (!config.autoImport) {
      result.skipped = true;
      this.store.setConfig('workspaceLastImport', { at: Date.now(), ...result });
      return result;
    }
    if (snapshot.readable === false) {
      result.skipped = true;
      result.reason = '快照不可读（油猴未能读取 workspace-gpt），只更新镜像';
      this.store.setConfig('workspaceLastImport', { at: Date.now(), ...result });
      return result;
    }

    // 模式化导入（补抓新任务 / 完成同步·双向）：一次性标记，只在可读快照上消费。
    // 两种模式都只对可信站点 origin 生效；mock/他站应答只镜像、不消费标记（按钮可重试）。
    const modes = this.#importModes();
    const modeOriginAllowed = this.#snapshotOriginTrusted(snapshot.origin);
    const additive = Number(modes.additive) > 0 && modeOriginAllowed;
    const doneSync = Number(modes.doneSync) > 0 && modeOriginAllowed;
    const modeActive = additive || doneSync;
    if ((Number(modes.additive) > 0 || Number(modes.doneSync) > 0) && !modeOriginAllowed) {
      result.originSkipped = true;
    }

    const seenJobs = new Set();
    const seenRecords = new Set();
    // daemon 原生任务不来自站点快照：站点 jobs/records/墓碑/排序都不能碰它们
    const nativeTasks = new Set(
      this.store.listWorkspaceJobs().filter((row) => row.origin === 'daemon').map((row) => row.task),
    );
    let order = this.#nextSortOrder();

    // 1) 站点完成记录（uncompletedJobs）：先于 jobs，避免同一 task 被当成新任务
    for (const rec of snapshot.records || []) {
      const parsed = safeParse(rec.task);
      if (!parsed.supported) { result.unsupported += 1; continue; }
      seenRecords.add(rec.task);
      const finished = isWorkspaceJobFinished(rec);
      const row = this.#getJobMeta(rec.task);
      if (row && row.origin === 'daemon') { result.nativeSkipped += 1; continue; }
      if (modeActive && row) {
        // 完成同步：站点记录确认完成 → 已有 pending/failed 行标 done（其它字段不动）
        if (doneSync && finished && (row.state === 'pending' || row.state === 'failed')) {
          this.store.updateWorkspaceJob(rec.task, {
            state: 'done', error: '', finishedAt: Number(rec.finishAt) || Date.now(),
            siteProgress: rec.progress, siteCreateAt: rec.createAt, siteFinishAt: rec.finishAt,
            progress: { ...rec.progress, fromRecord: true },
          });
          result.doneMarked += 1;
        } else {
          result.skippedExisting += 1;
        }
        continue;
      }
      if (!row && doneSync && !additive) continue; // 只按完成同步：未见记录不补
      if (!row) {
        this.store.addWorkspaceJob({
          task: rec.task,
          description: rec.description,
          bookKey: parsed.bookKey,
          kind: parsed.type,
          volumeId: parsed.volumeId,
          level: parsed.level,
          startIndex: parsed.startIndex,
          endIndex: parsed.endIndex,
          state: finished ? 'done' : 'failed',
          siteProgress: rec.progress,
          siteCreateAt: rec.createAt,
          siteFinishAt: rec.finishAt,
          progress: { ...rec.progress, fromRecord: true, ...(finished ? {} : { phase: 'record' }) },
          error: finished ? '' : `站点记录未完成：${rec.progress.finished}/${rec.progress.total}`,
          logs: [nowLog('record', `站点记录导入：${finished ? '已完成' : `未完成 ${rec.progress.finished}/${rec.progress.total}`}`)],
          sortOrder: order,
        });
        order += 1;
        result.records += 1;
        continue;
      }
      const patch = {
        description: rec.description || row.description,
        siteProgress: rec.progress,
        siteCreateAt: rec.createAt,
        siteFinishAt: rec.finishAt,
      };
      if (row.state !== 'running' && row.state !== 'pending') {
        if (finished && row.state !== 'done') {
          patch.state = 'done';
          patch.error = '';
          patch.finishedAt = row.finishedAt || rec.finishAt || Date.now();
          patch.progress = { ...rec.progress, fromRecord: true };
          result.finished += 1;
        } else if (!finished && row.state === 'done' && row.progress && row.progress.fromRecord) {
          // 记录回退：只在它本来就是站点记录时降级，绝不覆盖 daemon 自己的完成结果
          patch.state = 'failed';
          patch.error = `站点记录未完成：${rec.progress.finished}/${rec.progress.total}`;
          patch.progress = { ...rec.progress, fromRecord: true, phase: 'record' };
        }
        this.store.updateWorkspaceJob(rec.task, patch);
      } else {
        this.store.updateWorkspaceJob(rec.task, { siteProgress: rec.progress, siteCreateAt: rec.createAt, siteFinishAt: rec.finishAt });
      }
      result.updated += 1;
    }

    // 2) 站点队列 jobs
    for (const job of snapshot.jobs) {
      const parsed = safeParse(job.task);
      if (!parsed.supported) { result.unsupported += 1; continue; }
      seenJobs.add(job.task);
      const row = this.#getJobMeta(job.task);
      if (row && row.origin === 'daemon') { result.nativeSkipped += 1; continue; }
      const finished = isWorkspaceJobFinished(job);
      if (modeActive && row) {
        // 完成同步：站点队列判定已完成 → 已有 pending/failed 行标 done（只动完成状态）
        if (doneSync && finished && (row.state === 'pending' || row.state === 'failed')) {
          this.store.updateWorkspaceJob(job.task, {
            state: 'done', error: '', finishedAt: Number(job.finishAt) || Date.now(),
            siteProgress: job.progress, siteCreateAt: job.createAt, siteFinishAt: job.finishAt,
            progress: row.progress || { finished: job.progress.total, total: job.progress.total, error: job.progress.error },
          });
          result.doneMarked += 1;
        } else {
          result.skippedExisting += 1;
        }
        continue;
      }
      if (!row && doneSync && !additive) continue; // 只按完成同步：未见任务不补
      if (finished) {
        if (row && row.state !== 'running' && row.state !== 'done') {
          this.store.updateWorkspaceJob(job.task, {
            state: 'done', error: '站点已完成（同步）', finishedAt: Date.now(),
            siteProgress: job.progress, siteCreateAt: job.createAt, siteFinishAt: job.finishAt,
            progress: row.progress || { finished: job.progress.total, total: job.progress.total, error: job.progress.error },
          });
          result.finished += 1;
        }
        continue;
      }
      if (!row) {
        this.store.addWorkspaceJob({
          task: job.task,
          description: job.description,
          bookKey: parsed.bookKey,
          kind: parsed.type,
          volumeId: parsed.volumeId,
          level: parsed.level,
          startIndex: parsed.startIndex,
          endIndex: parsed.endIndex,
          state: 'pending',
          siteProgress: job.progress,
          siteCreateAt: job.createAt,
          siteFinishAt: job.finishAt,
          logs: parsed.warning ? [nowLog('run', parsed.warning)] : [],
          sortOrder: order,
        });
        order += 1;
        result.imported += 1;
        continue;
      }
      const patch = {
        description: job.description || row.description,
        siteProgress: job.progress,
        siteCreateAt: job.createAt,
        siteFinishAt: job.finishAt,
      };
      // 同一 task 同时出现在 jobs 与 records 时以队列为准：记录只是历史，未完成队列才是待办
      const shadowedByRecord = row.progress && row.progress.fromRecord === true;
      if (shadowedByRecord && (row.state === 'failed' || row.state === 'done')) {
        patch.state = 'pending';
        patch.error = '';
        patch.finishedAt = 0;
        patch.startedAt = 0;
        patch.progress = { finished: 0, total: job.progress.total, error: 0, fromSite: true, at: Date.now() };
        result.revived += 1;
      }
      const requeued = !shadowedByRecord && Number(job.createAt) > Number(row.siteCreateAt || 0)
        && ['done', 'failed', 'ignored'].includes(row.state)
        && row.state !== 'running';
      if (requeued) {
        // 站点重试/重新入队：createAt 变了 → daemon 行恢复 pending
        patch.state = 'pending';
        patch.error = '';
        patch.finishedAt = 0;
        patch.startedAt = 0;
        patch.progress = { finished: 0, total: job.progress.total, error: 0, fromSite: true, at: Date.now() };
        result.requeued += 1;
        result.revived += 1;
      } else if (row.state === 'ignored' && Number(job.createAt) > Number(row.siteCreateAt || 0)) {
        patch.state = 'pending';
        patch.error = '';
        patch.finishedAt = 0;
        result.revived += 1;
      } else {
        result.updated += 1;
      }
      this.store.updateWorkspaceJob(job.task, patch);
    }

    // 3) 站点顺序 → site 行 sortOrder；daemon 原生行保留当前槽位
    // 模式化导入（补抓/完成同步）不重排——只加/只对齐，绝不搅动现有顺序
    if (!snapshot.truncated && !modeActive) {
      const rows = this.store.listWorkspaceJobs();
      const siteRows = rows.filter((row) => row.origin !== 'daemon');
      const siteByTask = new Map(siteRows.map((row) => [row.task, row]));
      const orderedSite = [];
      const orderedSeen = new Set();
      for (const job of snapshot.jobs) {
        if (!siteByTask.has(job.task) || orderedSeen.has(job.task)) continue;
        orderedSeen.add(job.task);
        orderedSite.push(job.task);
      }
      for (const row of siteRows) {
        if (orderedSeen.has(row.task)) continue;
        orderedSeen.add(row.task);
        orderedSite.push(row.task);
      }
      let siteIndex = 0;
      let rank = 1;
      for (const row of rows) {
        const task = row.origin === 'daemon' ? row.task : orderedSite[siteIndex++];
        if (!task) continue;
        const current = this.#getJobMeta(task);
        if (current && Number(current.sortOrder) !== rank) this.store.updateWorkspaceJob(task, { sortOrder: rank });
        rank += 1;
      }
    }

    // 3.5) 完成同步（双向）的写回方向：daemon 里 done 的站点行重发 complete op
    // （站点侧幂等应用；浏览器离线时挂在 ops 队列，之后领取——事故窗口期漏写的完成状态由此补齐）
    if (doneSync && modeOriginAllowed) {
      for (const row of this.store.listWorkspaceJobs()) {
        if (row.origin === 'daemon' || row.state !== 'done') continue;
        const progress = row.progress || {};
        const opId = this.#queueOpForRow('complete', row, {
          state: 'done', description: row.description,
          progress: {
            finished: Number(progress.finished) || 0,
            error: 0,
            total: Number(progress.total) || 0,
          },
          finishAt: Number(row.finishedAt) || Date.now(),
        });
        if (opId) result.completeResent += 1;
      }
    }

    // 4) 站点已删除的任务 → 墓碑；记录/待写回/daemon 原生任务不墓碑
    // 墓碑 origin 守卫（2026-10-23 修复：e2e/测试页面推来的可读快照曾把 500+ site 任务打成 ignored）：
    // 带着与可信站点不匹配的 origin（mock/回环/私网/任意他站）的快照只镜像、绝不墓碑；
    // 空 origin 走旧行为（浏览器推送总带 origin；空 origin 只出现在库调用/旧测试）。
    // 模式化导入不做墓碑——补抓/完成同步绝不删改现有队列。
    const blankAutoSnapshot = snapshot.auto === true
      && snapshot.jobs.length === 0
      && snapshot.records.length === 0
      && Number(snapshot.workersCount || 0) === 0;
    const allJobsForTombstone = this.store.listWorkspaceJobs();
    const hasActiveSiteJobs = allJobsForTombstone.some((row) => row.origin !== 'daemon' && !TERMINAL.has(row.state));
    const blankAutoGuarded = blankAutoSnapshot && hasActiveSiteJobs;
    if (blankAutoGuarded) {
      this.log.log('[workspace] 跳过自动空快照墓碑（浏览器端队列为空且翻译器数为 0）；如需同步清零请在站点点手动同步或在控制台操作');
    }
    const tombstoneAllowed = !snapshot.truncated && !modeActive && !blankAutoGuarded && this.#snapshotOriginTrusted(snapshot.origin);
    if (tombstoneAllowed) {
      const protectedTasks = new Set([...seenJobs, ...seenRecords, ...nativeTasks, ...this.store.workspaceOpTasks()]);
      for (const row of allJobsForTombstone) {
        if (row.origin === 'daemon') continue;
        if (protectedTasks.has(row.task)) continue;
        if (row.state === 'running' || TERMINAL.has(row.state)) continue;
        this.store.updateWorkspaceJob(row.task, { state: 'ignored', error: TOMBSTONE_MARKER });
        result.tombstoned += 1;
      }
    } else {
      result.tombstoneSkipped = true;
    }

    // 模式标记是一次性的：激活的模式本次已执行（origin 可信）→ 消费掉；被 origin 拦则保留等可信推送；
    // 全部过期 → 顺手清掉陈旧配置
    if (additive && doneSync) {
      result.additive = true;
      result.doneSync = true;
    } else if (additive) {
      result.additive = true;
    } else if (doneSync) {
      result.doneSync = true;
    }
    const rawModes = this.store.getConfig('workspaceModesOnce');
    const rawModeKeys = rawModes && typeof rawModes === 'object'
      ? IMPORT_MODES.filter((k) => Number(rawModes[k]) > 0) : [];
    if (rawModeKeys.length > 0) {
      if (modeActive || Object.keys(modes).length === 0) this.store.setConfig('workspaceModesOnce', {});
    }

    this.store.setConfig('workspaceLastImport', { at: Date.now(), origin: snapshot.origin, ...result });
    if (modeActive) {
      const label = [additive ? '补抓导入' : '', doneSync ? '完成同步' : ''].filter(Boolean).join(' + ');
      this.log.log(`[workspace] ${label}（origin ${snapshotOriginLabel(snapshot.origin)}）：新增 ${result.imported} / 记录新增 ${result.records} / 跳过已有 ${result.skippedExisting} / 站点已完成→done ${result.doneMarked} / 完成写回 ${result.completeResent} / 不可执行 ${result.unsupported}${result.originSkipped ? ' / origin 不可信（标记保留）' : ''}`);
    } else {
      this.log.log(`[workspace] 快照导入：新增 ${result.imported} / 记录 ${result.records} / 更新 ${result.updated} / 重新入队 ${result.requeued} / 站点已完成 ${result.finished} / 墓碑 ${result.tombstoneSkipped ? `${result.tombstoned}（origin 跳过）` : result.tombstoned} / 不可执行 ${result.unsupported} / 原生保留 ${result.nativeSkipped} / origin ${snapshotOriginLabel(snapshot.origin)}`);
    }
    return result;
  }

  // ---- 手动重放最近一次镜像（reimport）----
  reimport() {
    const snapshot = this.store.getConfig('workspaceSnapshot');
    if (!snapshot || !Array.isArray(snapshot.jobs)) throw new Error('还没有收到浏览器快照');
    return this.importSnapshot(snapshot);
  }

  // ---- daemon 原生任务：控制台 / n.novelia.cc 的 NTR ToolBox 直投 ----
  // 不写站点 localStorage；origin='daemon' 的行在快照导入/墓碑/写回中完全隔离。
  normalizeAddInput(input) {
    const list = Array.isArray(input) ? input : (input == null ? [] : [input]);
    const out = [];
    const seen = new Set();
    for (const item of list.slice(0, 500)) {
      let task = '';
      let description = '';
      if (typeof item === 'string') {
        task = item;
      } else if (item && typeof item === 'object') {
        task = item.task;
        description = item.description;
      }
      task = String(task == null ? '' : task).trim().slice(0, 2000);
      description = String(description == null ? '' : description).trim().slice(0, 300);
      if (!task || seen.has(task)) continue;
      seen.add(task);
      out.push({ task, description });
    }
    return out;
  }
  addTasks(input, { top = false, source = 'api' } = {}) {
    const items = this.normalizeAddInput(input);
    const result = { added: 0, existing: 0, unsupported: [], tasks: [] };
    if (items.length === 0) return result;
    const parsedItems = [];
    for (const item of items) {
      const parsed = safeParse(item.task);
      if (!parsed.supported) {
        result.unsupported.push({ task: item.task, reason: parsed.reason || '不可执行' });
        continue;
      }
      const row = this.#getJobMeta(item.task);
      if (row) {
        result.existing += 1;
        result.tasks.push({ task: row.task, state: row.state, existing: true, origin: row.origin });
        continue;
      }
      parsedItems.push({ ...item, parsed });
    }
    let order = top
      ? this.store.listWorkspaceJobs().reduce((min, row) => Math.min(min, Number(row.sortOrder) || 0), 0) - parsedItems.length
      : this.#nextSortOrder();
    const sourceText = (source === 'browser' || source === 'userscript')
      ? '从 n.novelia.cc 的 NTR ToolBox 加入 daemon 队列'
      : (source === 'console' ? '从 daemon 控制台加入队列' : '通过 API 加入 daemon 队列');
    for (const item of parsedItems) {
      const inserted = this.store.addWorkspaceJob({
        task: item.task,
        description: item.description,
        bookKey: item.parsed.bookKey,
        kind: item.parsed.type,
        volumeId: item.parsed.volumeId,
        level: item.parsed.level,
        startIndex: item.parsed.startIndex,
        endIndex: item.parsed.endIndex,
        state: 'pending',
        origin: 'daemon',
        logs: [nowLog('add', sourceText)],
        sortOrder: order,
      });
      if (inserted) {
        result.added += 1;
        result.tasks.push({ task: item.task, state: 'pending', existing: false, origin: 'daemon' });
      } else {
        result.existing += 1;
        const row = this.#getJobMeta(item.task);
        result.tasks.push({ task: item.task, state: row ? row.state : '', existing: true, origin: row ? row.origin : 'site' });
      }
      order += 1;
    }
    this.log.log(`[workspace] 原生任务（${sourceText}）：新增 ${result.added} / 已存在 ${result.existing} / 跳过 ${result.unsupported.length}`);
    if (result.added > 0) this.#wakeWaitingLanes();
    return result;
  }

  // ---- 多 lane 并发：共享 FIFO，每条通道各跑一个 job（同书绝不并发）----
  start(laneIndex = null) {
    const config = this.getConfig();
    this.#syncLanes(config.lanes.length);
    const indices = laneIndex == null ? this.lanes.map((_, i) => i) : [Number(laneIndex)];
    if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= this.lanes.length)) {
      return { ok: false, error: `无效的端点：${laneIndex}` };
    }
    const started = [];
    const skipped = [];
    for (const index of indices) {
      const lane = this.lanes[index];
      if (lane.running || lane.loopPromise) {
        skipped.push({ lane: index, reason: lane.loopPromise ? '上一轮仍在停止中' : '已在运行' });
        continue;
      }
      const laneCfg = (config.lanes && config.lanes[index]) || {};
      if (index >= 1 && !laneCfg.workerId) {
        skipped.push({ lane: index, reason: `端点 ${index + 1} 未配置端点` });
        continue;
      }
      lane.running = true;
      lane.stopping = false;
      lane.stopAfterBook = false;
      lane.userPaused = false;
      lane.abortController = new AbortController();
      lane.loopPromise = this.#runLoop(lane)
        .catch((err) => { this.log.error(`[workspace] 端点 ${lane.index + 1} 循环异常：${(err && err.message) || err}`); })
        .finally(() => {
          lane.running = false;
          lane.stopping = false;
          lane.stopAfterBook = false;
          lane.currentTask = '';
          lane.currentBookKey = '';
          lane.activeWorkerId = '';
          lane.activeWorkerIds = null;
          lane.startedAt = 0;
          lane.waitingLock = false;
          lane.abortController = null;
          lane.loopPromise = null;
        });
      started.push(index);
    }
    if (started.length === 0) {
      return { ok: false, error: skipped.map((x) => `端点 ${x.lane + 1}：${x.reason}`).join('；') || '没有可启动的端点' };
    }
    return { ok: true, started, ...(skipped.length > 0 ? { skipped } : {}) };
  }

  // 「跑完即停」：一次性开关——当前任务结束后不再领取下一个，然后自动解除。
  // 中途改主意可再调一次带 false 的 start 或 pause。
  setStopAfterBook(laneIndex, stop = true) {
    if (!Number.isInteger(laneIndex) || laneIndex < 0 || laneIndex >= this.lanes.length) {
      return { ok: false, error: `无效的端点：${laneIndex}` };
    }
    const lane = this.lanes[laneIndex];
    if (!lane.running && !lane.loopPromise) {
      return { ok: false, error: '未在运行' };
    }
    lane.stopAfterBook = stop === true;
    if (!lane.stopAfterBook) {
      this.log.log(`[workspace] 端点 ${laneIndex + 1}：取消「跑完即停」，继续领取任务`);
    } else {
      this.#wakeWaitingLanes();   // 正在等书锁的 lane 立刻醒来看标记，不用干等 15s
    }
    return { ok: true, lane: laneIndex, stopAfterBook: lane.stopAfterBook };
  }

  pause(laneIndex = null) {
    const indices = laneIndex == null ? this.lanes.map((_, i) => i) : [Number(laneIndex)];
    if (indices.some((i) => !Number.isInteger(i) || i < 0 || i >= this.lanes.length)) {
      return { ok: false, error: `无效的端点：${laneIndex}` };
    }
    const paused = [];
    const skipped = [];
    for (const index of indices) {
      const lane = this.lanes[index];
      if (!lane.running && !lane.loopPromise) {
        skipped.push({ lane: index, reason: '未在运行' });
        continue;
      }
      lane.running = false;
      lane.stopping = Boolean(lane.loopPromise);
      lane.stopAfterBook = false;
      lane.userPaused = true;
      if (lane.abortController) lane.abortController.abort();
      this.#wakeWaitingLanes();
      paused.push(index);
    }
    if (paused.length === 0) {
      return { ok: false, error: skipped.map((x) => `端点 ${x.lane + 1}：${x.reason}`).join('；') || '没有在运行的端点' };
    }
    return { ok: true, paused, ...(skipped.length > 0 ? { skipped } : {}) };
  }

  async #runLoop(lane) {
    for (;;) {
      if (!lane.running) break;
      // 「跑完即停」：当前 job 已结束（无论成败），不再领取下一个
      if (lane.stopAfterBook) {
        this.log.log(`[workspace] 端点 ${lane.index + 1}：跑完当前任务后停止`);
        break;
      }
      const config = this.getConfig();
      const laneCfg = (config.lanes && config.lanes[lane.index]) || {};
      const laneWorkerId = lane.index === 0 ? (laneCfg.workerId || config.workerId || '') : (laneCfg.workerId || '');
      // 额外通道的配置被清空后，当前 job 跑完就停，避免回落到默认端点。
      if (lane.index >= 1 && !laneWorkerId) break;
      const job = this.#claimNext(lane);
      if (!job) {
        const pending = this.store.listPendingWorkspaceJobs();
        if (pending.length === 0 || !lane.running) break;
        if (!lane.waitingLock) {
          lane.waitingLock = true;
          this.log.log(`[workspace] 端点 ${lane.index + 1}：${pending.length} 个待处理任务暂时被书锁/另一端点占用，15s 后重试`);
        }
        await this.#waitLane(lane, 15000);
        continue;
      }
      lane.waitingLock = false;
      lane.currentTask = job.task;
      lane.currentBookKey = job.bookKey || '';
      lane.activeWorkerId = laneWorkerId;
      lane.activeWorkerIds = laneWorkerId === POOL_WORKER_ID && Array.isArray(laneCfg.workerIds) && laneCfg.workerIds.length > 0
        ? [...laneCfg.workerIds]
        : null;
      lane.startedAt = Number(job.startedAt) || Date.now();
      await this.#runJob(job, lane);
      lane.currentTask = '';
      lane.currentBookKey = '';
      lane.activeWorkerId = '';
      lane.activeWorkerIds = null;
      lane.startedAt = 0;
      this.#wakeWaitingLanes();
    }
  }

  #wakeWaitingLanes() {
    for (const wake of [...this.laneWaiters]) {
      try { wake(); } catch { /* 单个 waiter 异常不影响其他 lane */ }
    }
  }

  async #waitLane(lane, ms) {
    if (!lane.running) return;
    await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => done(), Math.max(0, Number(ms) || 0));
      const wake = () => done();
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.laneWaiters.delete(wake);
        resolve();
      };
      this.laneWaiters.add(wake);
    });
  }

  #claimNext(lane) {
    const excludeTasks = new Set();
    const excludeBooks = new Set();
    for (const other of this.lanes) {
      if (other === lane) continue;
      if (other.currentTask) excludeTasks.add(other.currentTask);
      if (other.currentBookKey) excludeBooks.add(other.currentBookKey);
    }
    for (const row of this.store.listPendingWorkspaceJobs()) {
      if (excludeTasks.has(row.task)) continue;
      const parsed = safeParse(row.task);
      const bookKey = parsed.bookKey || row.bookKey || '';
      if (bookKey && excludeBooks.has(bookKey)) continue;
      // 外部运行器（JobQueue/CLI/另一个进程）可能正持有书锁；跳过，等它释放
      if (bookKey && this.store.isLockActive(bookKey)) continue;
      const startedAt = Date.now();
      if (!this.store.claimWorkspaceJob(row.task, { startedAt })) continue;
      return { ...row, state: 'running', bookKey, parsed, startedAt };
    }
    return null;
  }

  // 外部 crawler 不保证可重入：两条 lane 的 prepareBook/prepareChapter 串行进入，
  // 翻译请求本身仍可并行。
  #withCrawlerLock(fn) {
    const run = this.crawlerChain.then(fn, fn);
    this.crawlerChain = run.then(() => {}, () => {});
    return run;
  }

  // 运行中任务的日志状态：启动时读文件尾（120 条）与总条数，运行期只追加文件 + 更新内存，
  // 任务收尾再一次性把 logCount 写回 SQLite（避免每条日志重写整段 JSON / 频繁写库）。
  #beginActiveLogs(job) {
    const task = String((job && job.task) || '');
    let tail = [];
    let count = 0;
    if (typeof this.store.readWorkspaceLogs === 'function') {
      try {
        const got = this.store.readWorkspaceLogs(task, { limit: 120, knownCount: job.logCount });
        tail = Array.isArray(got.logs) ? got.logs : [];
        count = Number(got.count) || 0;
      } catch { /* 文件读失败按空日志起步 */ }
    } else if (Array.isArray(job && job.logs)) {
      tail = job.logs.slice(-120);
      count = job.logs.length;
    }
    const entry = { tail: [...tail], count };
    this.activeLogs.set(task, entry);
    return entry;
  }
  #flushActiveLogs(task) {
    const key = String(task || '');
    const entry = this.activeLogs.get(key);
    if (!entry) return;
    try {
      if (typeof this.store.setWorkspaceLogCount === 'function') this.store.setWorkspaceLogCount(key, entry.count);
    } catch { /* 计数写回失败不阻塞任务收尾 */ }
    this.activeLogs.delete(key);
  }
  async #runJob(job, lane) {
    this.#beginActiveLogs(job);
    try {
      return await this.#runJobBody(job, lane);
    } finally {
      this.#flushActiveLogs(job.task);
    }
  }
  async #runJobBody(job, lane) {
    if (!lane.running) {
      const current = this.#getJobMeta(job.task) || job;
      const progress = { ...(current.progress || {}), phase: 'aborted', message: '已暂停', at: Date.now() };
      this.store.updateWorkspaceJob(job.task, { state: 'pending', startedAt: 0, currentChapter: '', error: '', progress });
      return;
    }
    // 捕获本 job 自己的取消控制器：暂停→立刻重新开始会换掉 lane.abortController，
    // 旧 job 收尾时不能再拿 lane.running / 新 controller 判断自己的归属。
    const jobAbort = lane.abortController;
    const parsed = safeParse(job.task);
    if (!parsed.supported) {
      this.store.updateWorkspaceJob(job.task, { state: 'ignored', error: parsed.reason || '不可执行', finishedAt: Date.now() });
      return;
    }
    if (!this.store.getBook(parsed.bookKey)) {
      this.store.upsertBook({
        key: parsed.bookKey,
        kind: parsed.type,
        providerId: parsed.providerId || '',
        novelId: parsed.novelId || '',
        origin: '',
        title: '',
        sourceLanguage: 'JA',
      });
    }
    const config = this.getConfig();
    const appendToDisk = typeof this.store.appendWorkspaceLogs === 'function';
    let legacyLogs = appendToDisk ? null : (Array.isArray(job.logs) ? [...job.logs] : []);
    const pushLog = (entry) => {
      if (!entry) return;
      const msNum = entry && typeof entry === 'object' ? Number(entry.ms) : NaN;
      const item = typeof entry === 'string'
        ? nowLog('run', entry)
        : {
          at: Number(entry.at) || Date.now(),
          level: entry.level || 'info',
          scope: entry.scope || 'run',
          msg: String(entry.msg == null ? '' : entry.msg).slice(0, 500),
          ...(entry.detail ? { detail: String(entry.detail).slice(0, 1200) } : {}),
          ...(entry.chapter !== undefined ? { chapter: entry.chapter } : {}),
          ...(entry.chapterIndex !== undefined ? { chapterIndex: entry.chapterIndex } : {}),
          ...(entry.chapterTotal !== undefined ? { chapterTotal: entry.chapterTotal } : {}),
          ...(entry.segmentIndex !== undefined ? { segmentIndex: entry.segmentIndex } : {}),
          ...(entry.segmentsTotal !== undefined ? { segmentsTotal: entry.segmentsTotal } : {}),
          ...(entry.segments !== undefined ? { segments: entry.segments } : {}),
          ...(Number.isFinite(msNum) && msNum >= 0 ? { ms: Math.round(msNum) } : {}),
        };
      const active = this.activeLogs.get(job.task) || this.#beginActiveLogs(job);
      active.tail.push(item);
      if (active.tail.length > 120) active.tail.splice(0, active.tail.length - 120);
      active.count += 1;
      if (appendToDisk) {
        // 热路径只追加 NDJSON 文件，不逐条 UPDATE SQLite（logCount 收尾一次写回）
        try { this.store.appendWorkspaceLogs(job.task, [item]); } catch { /* 日志写失败不阻塞翻译 */ }
      } else {
        legacyLogs = [...legacyLogs, item].slice(-1000);
        this.store.updateWorkspaceJob(job.task, { logs: legacyLogs });
      }
    };
    const startedAt = Number(job.startedAt) || Date.now();
    this.store.updateWorkspaceJob(job.task, {
      state: 'running', startedAt, finishedAt: 0, error: '', currentChapter: '',
      progress: { phase: 'start', finished: 0, total: 0, error: 0, at: startedAt },
    });
    pushLog(nowLog('run', `开始：${parsed.bookKey} level=${parsed.level}${parsed.type === 'web' ? ` 区间 [${parsed.startIndex},${parsed.endIndex})` : ` 卷 ${parsed.volumeId}`}`));
    if (parsed.warning) pushLog(nowLog('run', parsed.warning, 'warn'));

    let lastLog = '';
    const onProgress = (p) => {
      const progress = {
        phase: p.phase || '',
        finished: Number(p.finished) || 0,
        total: Number(p.total) || 0,
        error: Number(p.error) || 0,
        uploaded: Number(p.uploaded) || 0,
        chaptersTotal: Number(p.chaptersTotal) || 0,
        chapterIndex: Number(p.chapterIndex) || 0,
        segmentIndex: Number(p.segmentIndex) || 0,
        segmentsTotal: Number(p.segmentsTotal) || 0,
        requests: Number(p.requests) || 0,
        mode: p.mode || '',
        message: String(p.message || ''),
        at: Date.now(),
      };
      this.store.updateWorkspaceJob(job.task, {
        progress,
        currentChapter: p.currentChapter || '',
      });
      // 细粒度日志由 pipeline 的 onLog 落库；这里只兜底终止类事件
      const phaseWantsLog = ['aborted', 'failed', 'need-auth'].includes(progress.phase);
      if (phaseWantsLog && progress.message && progress.message !== lastLog) {
        lastLog = progress.message;
        pushLog(nowLog('run', progress.message, progress.phase === 'need-auth' ? 'error' : 'warn'));
      }
    };

    const crawler = this.crawler;
    const beforeBook = parsed.useBrowserCrawler
      ? async (ctx) => {
        if (!crawler) { pushLog(nowLog('crawler', '浏览器爬虫未加载：元数据/目录交给站点服务端处理', 'warn')); return; }
        await this.#withCrawlerLock(() => crawler.prepareBook({ ...ctx, parsed, log: (e) => pushLog({ ...e, scope: e.scope || 'crawler' }) }));
      }
      : undefined;
    const beforeChapter = parsed.useBrowserCrawler
      ? async (ctx) => {
        if (!crawler) {
          pushLog(nowLog('crawler', `浏览器爬虫未加载：第 ${ctx.chapterIndex + 1}/${ctx.chaptersTotal} 章回退站点服务端同步`, 'warn'));
          return { sync: true };
        }
        return this.#withCrawlerLock(() => crawler.prepareChapter({ ...ctx, parsed, log: (e) => pushLog({ ...e, scope: e.scope || 'crawler' }) }));
      }
      : undefined;

    try {
      const result = await this.pipeline.runBook(parsed.bookKey, {
        signal: jobAbort ? jobAbort.signal : undefined,
        options: {
          translatorId: 'gpt',
          level: parsed.level,
          startIndex: parsed.startIndex,
          endIndex: parsed.endIndex,
          volumeId: parsed.volumeId,
          segmentMode: 'sakura',
          segLength: config.segLength,
          segMaxLines: config.segMaxLines,
          prevSegLength: config.prevSegLength,
          prevSegCount: config.prevSegCount,
          nextSegCount: config.nextSegCount,
          concurrency: 1,
          // sync 档：没有爬虫钩子时也让站点服务端抓源（旧工作区的 syncSource 语义）
          syncSource: parsed.syncSource === true,
          // 本 job 固定端点或 '__pool__' 池轮转（含可选 workerIds 子池）；空值跟随翻译设置
          ...(lane.activeWorkerId ? { workerId: lane.activeWorkerId } : {}),
          ...(Array.isArray(lane.activeWorkerIds) && lane.activeWorkerIds.length > 0 ? { workerIds: lane.activeWorkerIds } : {}),
        },
        progress: onProgress,
        onLog: pushLog,
        beforeBook,
        beforeChapter,
      });
      const stats = (result && result.stats) || {};
      const jobAborted = Boolean(stats.aborted || stats.stopped === 'aborted' || jobAbort?.signal.aborted);
      if (jobAborted || !lane.running) {
        const current = this.#getJobMeta(job.task) || job;
        const progress = { ...(current.progress || {}), phase: 'aborted', message: '已暂停', at: Date.now() };
        this.store.updateWorkspaceJob(job.task, {
          state: 'pending', startedAt: 0, currentChapter: '', error: '', progress,
        });
        this.#queueOpForRow('progress', job, {
          description: job.description, progress: {
            finished: Number(progress.finished) || 0,
            error: Number(progress.error) || 0,
            total: Number(progress.total) || 0,
          },
        });
        pushLog(nowLog('run', '已暂停（已完成的章/段已缓存，继续时复用）', 'warn'));
        return;
      }
      const targets = Number(stats.targets) || 0;
      const finished = (Number(stats.uploaded) || 0) + (Number(stats.skipped) || 0);
      const stopped = String(stats.stopped || '');
      const incomplete = stopped === 'memory' || (stats.complete === false && stopped !== 'max-chapters');
      const failed = Number(stats.failed) || 0;
      if (incomplete || failed > 0) {
        const cause = stopped === 'memory' ? '内存超过上限，' : (stopped ? `${stopped}，` : '');
        const reason = incomplete ? `${cause}任务提前停止（未完成：${finished}/${targets}，失败 ${failed} 章）` : `失败 ${failed} 章（可重试）`;
        const progress = {
          phase: 'failed', finished, total: targets,
          error: Math.max(1, Number(stats.failed) || 0),
          uploaded: Number(stats.uploaded) || 0, requests: Number(stats.requests) || 0,
          message: reason, at: Date.now(),
        };
        this.store.updateWorkspaceJob(job.task, {
          state: 'failed', error: reason, finishedAt: 0, progress,
        });
        this.#queueOpForRow('complete', job, {
          state: 'failed', description: job.description, progress: {
            finished: Number(progress.finished) || 0,
            error: Number(progress.error) || 0,
            total: Number(progress.total) || 0,
          },
          finishAt: 0,
        });
        pushLog(nowLog('run', reason, 'error'));
        if (stopped === 'memory') {
          // 内存已超限，继续领取下一个只会连环失败：主动停这条 lane（不标 userPaused，手动/重试仍可再开）
          lane.running = false;
          lane.stopAfterBook = false;
          pushLog(nowLog('run', '已自动停止该端点（避免后续任务连环失败）', 'warn'));
          try { this.log.log(`[workspace] 端点 ${lane.index + 1}：${reason}，已自动停止`); } catch { }
        }
        return;
      }
      const finishedAt = Date.now();
      const progress = {
        phase: 'done', finished: (stats.uploaded || 0) + (stats.skipped || 0), total: stats.targets || 0,
        error: 0, uploaded: stats.uploaded || 0, requests: stats.requests || 0, at: finishedAt,
      };
      this.store.updateWorkspaceJob(job.task, {
        state: 'done', error: '', finishedAt, progress,
      });
      this.#queueOpForRow('complete', job, {
        state: 'done', description: job.description,
        progress: {
          finished: Number(progress.finished) || 0,
          error: 0,
          total: Number(progress.total) || 0,
        },
        finishAt: finishedAt,
      });
      pushLog(nowLog('run', `完成：上传 ${stats.uploaded || 0} / 跳过 ${stats.skipped || 0} / 请求 ${stats.requests || 0}`));
    } catch (err) {
      const message = (err && err.message) || String(err);
      if ((jobAbort && jobAbort.signal.aborted) || !lane.running) {
        const current = this.#getJobMeta(job.task) || job;
        const progress = { ...(current.progress || {}), phase: 'aborted', message: '已暂停', at: Date.now() };
        this.store.updateWorkspaceJob(job.task, {
          state: 'pending', startedAt: 0, currentChapter: '', error: '', progress,
        });
        this.#queueOpForRow('progress', job, {
          description: job.description,
          progress: {
            finished: Number(progress.finished) || 0,
            error: Number(progress.error) || 0,
            total: Number(progress.total) || 0,
          },
        });
        pushLog(nowLog('run', '已暂停（已完成的章/段已缓存，继续时复用）', 'warn'));
        return;
      }
      const needAuth = Boolean(err && err.code === 'unauthorized');
      if (needAuth) { try { requestAuth(this.store, { ua: 'daemon/workspace' }); } catch { } }
      const current = this.#getJobMeta(job.task) || job;
      const progress = {
        ...(current.progress || {}),
        phase: needAuth ? 'need-auth' : 'failed', message, at: Date.now(),
      };
      this.store.updateWorkspaceJob(job.task, { state: 'failed', error: message, finishedAt: 0, progress });
      this.#queueOpForRow('complete', job, {
        state: 'failed', description: job.description,
        progress: {
          finished: Number(progress.finished) || 0,
          error: Math.max(1, Number(progress.error) || 0),
          total: Number(progress.total) || 0,
        },
        finishAt: 0,
      });
      pushLog(nowLog('run', `失败：${message}`, 'error'));
    }
  }

  // ---- 写回操作（daemon → 站点）----
  #queueOp(kind, task, payload = null) {
    if (!this.legacyReplay) return 0;
    try { return this.store.addWorkspaceOp(kind, task || '', payload); } catch (e) {
      this.log.error(`[workspace] 写回操作入队失败：${(e && e.message) || e}`);
      return 0;
    }
  }
  // daemon 原生任务只存在于本地：所有站点写回操作一律跳过
  #queueOpForRow(kind, row, payload = null) {
    if (!row || row.origin === 'daemon') return 0;
    return this.#queueOp(kind, row.task, payload);
  }
  opsStatus() {
    return {
      ...this.store.workspaceOpsStatus(),
      lastError: this.store.lastWorkspaceOpError ? this.store.lastWorkspaceOpError() : '',
    };
  }
  claimOps(claimId, limit = 50) {
    if (!this.legacyReplay) return [];
    return this.store.claimWorkspaceOps(claimId, limit);
  }
  ackOps(claimId, results) {
    return this.store.ackWorkspaceOps(claimId, results);
  }
  retryOps() {
    if (!this.legacyReplay) return 0;
    return this.store.retryFailedWorkspaceOps();
  }

  // ---- 运行锁 ----
  clearLock(bookKey, { force = false } = {}) {
    const key = String(bookKey || '').trim();
    const lock = this.store.getLock(key);
    if (!lock) return { removed: 0 };
    if (this.lanes.some((lane) => lane.running && lane.currentBookKey === key)) {
      throw new Error('该书正在本进程运行，请先暂停对应端点');
    }
    const pid = lockPid(lock.holder);
    const alive = pid ? pidAlive(pid) : null;
    if (alive === true && !force) {
      throw new Error(`锁持有进程仍存活（${lock.holder}）；确认卡死请用「强制清理」`);
    }
    this.store.deleteLock(key);
    this.log.log(`[workspace] 已清理书锁 ${key}（${lock.holder}${force ? '，强制' : ''}）`);
    return { removed: 1, holder: lock.holder, forced: Boolean(force) };
  }
  clearDeadLocks() {
    const dead = this.store.releaseLocksFromDeadProcesses();
    const stale = this.store.releaseStaleLocks();
    const removed = dead + stale;
    if (removed > 0) this.log.log(`[workspace] 清理死锁/过期锁 ${removed} 个（死进程 ${dead} / 无 PID 过期 ${stale}）`);
    return { removed, dead, stale };
  }

  // ---- 队列操作 ----
  #runningTasks() {
    return new Set(this.lanes.map((lane) => lane.currentTask).filter(Boolean));
  }
  // 重试/恢复时重置运行态：只清本次运行的相位与文案，保留 finished/total（进度条不倒退）
  #resetRunState(row) {
    const p = (row && row.progress && typeof row.progress === 'object') ? row.progress : {};
    return {
      state: 'pending', error: '', finishedAt: 0, startedAt: 0, currentChapter: '',
      progress: { ...p, phase: 'pending', message: '', at: Date.now() },
    };
  }
  retry(task, { top = false } = {}) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running' || this.#runningTasks().has(row.task)) throw new Error('任务正在运行');
    // 已完成任务重试 = 重新排队：默认放到队首。否则它保留历史 sortOrder，排在全部 pending 之后
    //（实测 done 最大 1707、pending 1784 条），看起来就像「重试无效」。
    const wasDone = row.state === 'done';
    const queuedTop = top || wasDone;
    this.store.updateWorkspaceJob(task, this.#resetRunState(row));
    if (queuedTop) {
      const min = this.store.listWorkspaceJobs().reduce((m, j) => Math.min(m, Number(j.sortOrder) || 0), 0);
      this.store.updateWorkspaceJob(task, { sortOrder: min - 1 });
    }
    this.#queueOpForRow('retry', row, { description: row.description, top: Boolean(queuedTop) });
    this.#wakeWaitingLanes();
    const auto = wasDone ? this.#maybeAutoStartRetry(row) : { autoStarted: false, autoStartSkipped: '' };
    return { ...this.store.getWorkspaceJob(task), wasDone, queuedTop, ...auto };
  }

  // 已完成任务重试：所有 lane 都空闲且用户没显式暂停端点 1 时，直接开跑这一本（跑完即停）。
  // 失败/忽略行的重试保持原语义：只重置为待处理，等用户点「开始」。
  #maybeAutoStartRetry(row) {
    if (this.running) return { autoStarted: false, autoStartSkipped: '已有端点在运行' };
    const lane = this.lanes[0];
    if (!lane) return { autoStarted: false, autoStartSkipped: '' };
    if (lane.userPaused) return { autoStarted: false, autoStartSkipped: '端点 1 已暂停，点「开始」后运行' };
    if (lane.loopPromise) return { autoStarted: false, autoStartSkipped: '端点 1 正在停止' };
    const parsed = safeParse(row.task);
    if (!parsed.supported) return { autoStarted: false, autoStartSkipped: '任务不可执行' };
    if (parsed.bookKey && this.store.isLockActive(parsed.bookKey)) {
      return { autoStarted: false, autoStartSkipped: '书锁被占用' };
    }
    const started = this.start(0);
    if (!started.ok) return { autoStarted: false, autoStartSkipped: started.error || '端点 1 未能启动' };
    this.setStopAfterBook(0, true);
    return { autoStarted: true, autoStartSkipped: '' };
  }
  retryAll({ top = false } = {}) {
    const reset = [];
    const siteReset = [];
    for (const row of this.store.listWorkspaceJobs()) {
      if (row.state === 'failed' || row.state === 'ignored') {
        this.store.updateWorkspaceJob(row.task, this.#resetRunState(row));
        reset.push(row.task);
        if (row.origin !== 'daemon') siteReset.push(row.task);
      }
    }
    if (top && reset.length > 0) {
      const wanted = new Set(reset);
      const rest = this.store.listWorkspaceJobs().filter((r) => !wanted.has(r.task)).map((r) => r.task);
      this.store.setWorkspaceJobOrder(reset.concat(rest));
    }
    if (siteReset.length > 0) this.#queueOp('retry-all', '', { top: Boolean(top), tasks: siteReset });
    if (reset.length > 0) this.#wakeWaitingLanes();
    return reset.length;
  }
  delete(task) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running' || this.#runningTasks().has(row.task)) throw new Error('任务正在运行，先暂停');
    const scope = (row.state === 'done' || row.state === 'failed' || (row.progress && row.progress.fromRecord)) ? 'all' : 'jobs';
    const siteRow = row.origin !== 'daemon';
    this.store.deleteWorkspaceJob(task);
    if (siteRow) this.#queueOp('delete', task, { scope });
    return true;
  }
  clearDone() {
    const tasks = this.store.listWorkspaceJobs().filter((r) => r.state === 'done').map((r) => r.task);
    const siteTasks = this.store.listWorkspaceJobs()
      .filter((r) => r.state === 'done' && r.origin !== 'daemon').map((r) => r.task);
    const n = tasks.length > 0 ? this.store.clearWorkspaceJobs('done') : 0;
    if (siteTasks.length > 0) this.#queueOp('clear-done', '', {});
    return n;
  }
  // 清空队列：pending/failed/ignored（绝不删运行中）；写回 op 带任务列表，页面端只删这些
  clearQueue() {
    const rows = this.store.listWorkspaceJobs()
      .filter((r) => r.state === 'pending' || r.state === 'failed' || r.state === 'ignored');
    const tasks = rows.map((r) => r.task);
    const siteTasks = rows.filter((r) => r.origin !== 'daemon').map((r) => r.task);
    const n = tasks.length > 0 ? this.store.clearWorkspaceJobsByStates(['pending', 'failed', 'ignored']) : 0;
    if (siteTasks.length > 0) this.#queueOp('clear-queue', '', { tasks: siteTasks });
    return n;
  }
  // 清空完成记录：只删 done；站点 records 与队列里的历史一并由页面端移除
  clearRecords() {
    const rows = this.store.listWorkspaceJobs().filter((r) => r.state === 'done');
    const tasks = rows.map((r) => r.task);
    const siteTasks = rows.filter((r) => r.origin !== 'daemon').map((r) => r.task);
    const n = tasks.length > 0 ? this.store.clearWorkspaceJobsByStates(['done']) : 0;
    if (siteTasks.length > 0) this.#queueOp('clear-records', '', { tasks: siteTasks });
    return n;
  }
  // 拖拽排序：按提交的完整顺序重排；运行中任务钉在原位置，未提交任务保持原相对顺序
  reorder(tasks) {
    const rows = this.store.listWorkspaceJobs();
    if (rows.length === 0) return { changed: 0, tasks: [] };
    const byTask = new Map(rows.map((r) => [r.task, r]));
    const runningTasks = this.#runningTasks();
    const locked = new Set(rows
      .filter((r) => r.state === 'running' || runningTasks.has(r.task))
      .map((r) => r.task));
    const slots = rows.map((r, index) => ({ task: r.task, index })).filter((s) => locked.has(s.task));
    const order = [];
    const seen = new Set();
    for (const raw of Array.isArray(tasks) ? tasks : []) {
      const key = String(raw == null ? '' : raw);
      if (!key || seen.has(key) || !byTask.has(key) || locked.has(key)) continue;
      seen.add(key);
      order.push(key);
    }
    for (const row of rows) {
      if (seen.has(row.task) || locked.has(row.task)) continue;
      seen.add(row.task);
      order.push(row.task);
    }
    for (const slot of slots) order.splice(Math.min(slot.index, order.length), 0, slot.task);
    const changed = this.store.setWorkspaceJobOrder(order);
    if (!this.legacyReplay) return { changed, tasks: order };
    const siteOrder = order.filter((task) => {
      const row = byTask.get(task);
      return row && row.origin !== 'daemon';
    });
    if (siteOrder.length > 0) this.#queueOp('reorder', '', { tasks: siteOrder });
    return { changed, tasks: order };
  }
  moveTop(task) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running') throw new Error('任务正在运行');
    const jobs = this.store.listWorkspaceJobs();
    const min = jobs.reduce((m, j) => Math.min(m, Number(j.sortOrder) || 0), 0);
    this.store.updateWorkspaceJob(task, { sortOrder: min - 1 });
    this.#queueOpForRow('move', row, { direction: 'top' });
    return this.store.getWorkspaceJob(task);
  }
  moveBottom(task) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running') throw new Error('任务正在运行');
    const jobs = this.store.listWorkspaceJobs();
    const max = jobs.reduce((m, j) => Math.max(m, Number(j.sortOrder) || 0), 0);
    this.store.updateWorkspaceJob(task, { sortOrder: max + 1 });
    this.#queueOpForRow('move', row, { direction: 'bottom' });
    return this.store.getWorkspaceJob(task);
  }
  moveUp(task) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running') throw new Error('任务正在运行');
    const jobs = this.store.listWorkspaceJobs();
    const index = jobs.findIndex((j) => j.task === task);
    let prev = -1;
    for (let i = index - 1; i >= 0; i -= 1) {
      if (jobs[i].state !== 'running') { prev = i; break; }
    }
    if (prev < 0) throw new Error('已经在最前面');
    this.store.swapWorkspaceJobOrder(jobs[prev].task, task);
    this.#queueOpForRow('move', row, { direction: 'up' });
    return this.store.getWorkspaceJob(task);
  }
  moveDown(task) {
    const row = this.#getJobMeta(task);
    if (!row) throw new Error('任务不存在');
    if (row.state === 'running') throw new Error('任务正在运行');
    const jobs = this.store.listWorkspaceJobs();
    const index = jobs.findIndex((j) => j.task === task);
    let next = -1;
    for (let i = index + 1; i < jobs.length; i += 1) {
      if (jobs[i].state !== 'running') { next = i; break; }
    }
    if (next < 0) throw new Error('已经在最后面');
    this.store.swapWorkspaceJobOrder(jobs[next].task, task);
    this.#queueOpForRow('move', row, { direction: 'down' });
    return this.store.getWorkspaceJob(task);
  }

  #nextSortOrder() {
    const jobs = this.store.listWorkspaceJobs();
    return jobs.reduce((m, j) => Math.max(m, Number(j.sortOrder) || 0), 0) + 1;
  }

  // ---- 状态（/workspace）----
  #siteOrigin(snapshot) {
    return pickSiteOrigin(this.store.getConfig('origin'), snapshot && snapshot.origin);
  }
  #urlFor(parsed, origin) {
    if (!parsed || !parsed.supported) return '';
    try {
      if (parsed.type === 'web' && parsed.providerId && parsed.novelId) {
        return `${origin}/novel/${encodeURIComponent(parsed.providerId)}/${encodeURIComponent(parsed.novelId)}`;
      }
      if (parsed.type === 'wenku' && parsed.novelId) {
        return `${origin}/wenku/${encodeURIComponent(parsed.novelId)}`;
      }
    } catch { /* 编码失败不生成链接 */ }
    return '';
  }
  // logs 模式：active（默认，仅运行中通道当前任务带最近 120 条）/ tail（所有行带 120 条）/
  // none（都不带）；compact=true 时省略站点快照镜像与写回统计（控制台 UI 轮询用）。
  state(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const logsMode = String(opts.logs == null ? 'active' : opts.logs).toLowerCase();
    const compact = opts.compact === true || opts.compact === 1 || opts.compact === '1' || opts.compact === 'true';
    const includeAllLogs = logsMode === 'tail' || logsMode === 'all' || logsMode === 'full' || logsMode === '1' || logsMode === 'true';
    const includeActiveLogs = !includeAllLogs && !['none', '0', 'false'].includes(logsMode);
    const activeTasks = includeActiveLogs && !includeAllLogs
      ? new Set(this.lanes.map((lane) => lane.currentTask).filter(Boolean))
      : new Set();
    const rows = typeof this.store.listWorkspaceJobsMeta === 'function'
      ? this.store.listWorkspaceJobsMeta()
      : this.store.listWorkspaceJobs();
    const byTask = new Map(rows.map((r) => [r.task, r]));
    const snapshot = this.store.getConfig('workspaceSnapshot') || null;
    const origin = this.#siteOrigin(snapshot);
    const withMeta = (job, row, parsedInput) => {
      const parsed = parsedInput || safeParse(job.task);
      return {
        ...job,
        supported: Boolean(parsed.supported),
        reason: parsed.reason || parsed.warning || '',
        bookKey: parsed.bookKey || '',
        providerId: parsed.providerId || '',
        novelId: parsed.novelId || '',
        level: parsed.level || '',
        volumeId: parsed.volumeId || '',
        startIndex: parsed.startIndex ?? 0,
        endIndex: parsed.endIndex ?? 0,
        url: this.#urlFor(parsed, origin),
        ...(row ? { fromRecord: Boolean(row.progress && row.progress.fromRecord) } : {}),
      };
    };
    const siteJobs = compact
      ? []
      : (snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : []).map((job) => {
        const row = byTask.get(job.task);
        return {
          ...withMeta(job, row),
          finished: isWorkspaceJobFinished(job),
          daemonState: row ? row.state : '',
        };
      });
    const siteRecords = compact
      ? []
      : (snapshot && Array.isArray(snapshot.records) ? snapshot.records : []).map((rec) => ({
        ...withMeta(rec, byTask.get(rec.task)),
        finished: isWorkspaceJobFinished(rec),
      }));
    const cfg = this.getConfig();
    const lanesCfg = Array.isArray(cfg.lanes) ? cfg.lanes : [];
    const lanes = this.lanes.map((lane) => {
      const row = lane.currentTask ? byTask.get(lane.currentTask) : null;
      const p = row && row.progress ? row.progress : null;
      const laneCfg = lanesCfg[lane.index] || {};
      const configuredWorkerId = lane.index === 0
        ? (laneCfg.workerId || cfg.workerId || '')
        : (laneCfg.workerId || '');
      const effectiveWorkerId = lane.activeWorkerId || configuredWorkerId;
      const workerIds = lane.running && Array.isArray(lane.activeWorkerIds)
        ? lane.activeWorkerIds
        : (Array.isArray(laneCfg.workerIds) ? laneCfg.workerIds : []);
      return {
        index: lane.index,
        key: lane.key,
        label: `端点 ${lane.index + 1}`,
        running: lane.running,
        stopping: lane.stopping,
        stopAfterBook: lane.stopAfterBook,
        userPaused: lane.userPaused,
        currentTask: lane.currentTask,
        currentChapter: row ? row.currentChapter : '',
        progress: p,
        requests: p ? Number(p.requests) || 0 : 0,
        workerId: effectiveWorkerId,
        workerIds,
        poolMode: effectiveWorkerId === POOL_WORKER_ID,
        startedAt: lane.startedAt,
        waitingLock: lane.waitingLock,
        configured: lane.index === 0 || Boolean(configuredWorkerId),
      };
    });
    return {
      running: this.running,
      stopping: this.stopping,
      currentTask: this.currentTask,
      currentTasks: this.currentTasks,
      lanes,
      config: cfg,
      pendingSyncAt: compact ? 0 : this.pendingSync(),
      ops: compact ? { pending: 0, inflight: 0, failed: 0, lastError: '' } : this.opsStatus(),
      locks: this.store.listLocks().map((lock) => {
        const pid = lockPid(lock.holder);
        const alive = pid ? pidAlive(pid) : null;
        const ageMs = Math.max(0, Date.now() - Number(lock.at || 0));
        return {
          ...lock,
          pid,
          alive,
          ageMs,
          stale: ageMs >= LOCK_TTL_MS,
          current: this.lanes.some((lane) => lane.running && lane.currentBookKey === lock.bookKey),
        };
      }),
      crawler: this.crawler && typeof this.crawler.status === 'function'
        ? this.crawler.status()
        : { loaded: false, modulePath: '', providers: [], transport: 'direct', addonVersion: '', lastError: '' },
      snapshot: !compact && snapshot ? {
        at: snapshot.at, origin: snapshot.origin, page: snapshot.page, auto: snapshot.auto,
        readable: snapshot.readable, truncated: snapshot.truncated,
        workersCount: snapshot.workersCount, uncompletedCount: snapshot.uncompletedCount,
        records: Array.isArray(snapshot.records) ? snapshot.records.length : 0,
        hash: snapshot.hash,
      } : null,
      siteJobs,
      siteRecords,
      queue: rows.map((row) => {
        const parsed = safeParse(row.task);
        const active = this.activeLogs.get(row.task);
        let logCount = active
          ? (Number(active.count) || 0)
          : (row.logCount != null ? (Number(row.logCount) || 0) : (Array.isArray(row.logs) ? row.logs.length : 0));
        const showLogs = includeAllLogs || (includeActiveLogs && activeTasks.has(row.task));
        let logs = [];
        if (showLogs) {
          if (active) {
            logs = active.tail.slice(-120);
            logCount = Math.max(logCount, Number(active.count) || 0);
          } else if (typeof this.store.readWorkspaceLogs === 'function') {
            try {
              const file = this.store.readWorkspaceLogs(row.task, { limit: 120, knownCount: logCount });
              logs = Array.isArray(file.logs) ? file.logs.slice(-120) : [];
              logCount = Number(file.count) || 0;
            } catch { logs = []; }
          } else if (Array.isArray(row.logs)) {
            logs = row.logs.slice(-120);
            logCount = Math.max(logCount, row.logs.length);
          }
        }
        const meta = withMeta(row, row, parsed);
        return {
          ...meta,
          logCount,
          logs,
          reason: parsed.reason || parsed.warning || '',
          bookKey: parsed.bookKey || row.bookKey,
        };
      }),
      stats: this.store.workspaceJobStats(),
      tombstones: compact ? 0 : this.tombstoneCount(),
      lastImport: compact ? null : (this.store.getConfig('workspaceLastImport') || null),
    };
  }

  // 日志浮层按需加载：总数以文件/运行态为准，logs 最多返回最近 1000 条
  getJobLogs(task) {
    const key = String(task || '');
    const row = this.#getJobMeta(key);
    if (!row) return null;
    let logs = [];
    let count = Number(row.logCount) || 0;
    if (typeof this.store.readWorkspaceLogs === 'function') {
      try {
        const got = this.store.readWorkspaceLogs(row.task, { limit: 1000, knownCount: this.activeLogs.get(row.task)?.count ?? count });
        logs = Array.isArray(got.logs) ? got.logs : [];
        count = Number(got.count) || 0;
      } catch { logs = []; }
    } else if (typeof this.store.getWorkspaceJob === 'function') {
      const full = this.store.getWorkspaceJob(row.task);
      logs = Array.isArray(full && full.logs) ? full.logs : [];
      count = Math.max(count, logs.length);
    }
    const active = this.activeLogs.get(row.task);
    if (active) count = Math.max(count, Number(active.count) || 0);
    return { task: row.task, logCount: count, logs };
  }

  // 定期清理磁盘日志：过期文件与孤儿文件；运行中/活动任务自动跳过
  pruneLogs(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (typeof this.store.pruneWorkspaceLogs !== 'function') {
      return { removed: 0, orphans: 0, expired: 0, freedBytes: 0, kept: 0 };
    }
    const keep = new Set(this.#runningTasks());
    for (const task of this.activeLogs.keys()) keep.add(task);
    const extra = Array.isArray(opts.keepTasks) ? opts.keepTasks : (opts.keepTasks ? [opts.keepTasks] : []);
    for (const task of extra) if (task) keep.add(String(task));
    const res = this.store.pruneWorkspaceLogs({ ...opts, keepTasks: [...keep] });
    if (res && res.removed > 0) {
      const kb = Math.round((Number(res.freedBytes) || 0) / 1024);
      this.log.log(`[workspace] 清理旧日志 ${res.removed} 个（过期 ${res.expired} / 孤儿 ${res.orphans}，释放 ${kb}KB）`);
    }
    return res;
  }

  recover() {
    let locks = 0;
    try { locks = this.store.releaseLocksFromDeadProcesses() + this.store.releaseStaleLocks(); } catch { /* 旧库/测试桩可能没有锁清理 */ }
    // 崩溃/重启遗留的 running → pending；同时清掉上次运行的相位/文案（need-auth 等不再残留）
    const all = this.store.listWorkspaceJobsMeta();
    const rows = all.filter((r) => r.state === 'running');
    for (const row of rows) {
      // 运行中日志在磁盘，异常退出后 logCount 可能停在启动/收尾值：按文件重算一次
      try {
        if (typeof this.store.recountWorkspaceLog === 'function') this.store.recountWorkspaceLog(row.task, { update: true });
      } catch { /* 日志文件缺失等忽略，下次 prune 归零 */ }
      this.store.updateWorkspaceJob(row.task, this.#resetRunState(row));
    }
    // pending 行上残留的 need-auth 文案也清掉（下一轮会重新判断鉴权）；failed 行保留，重试逻辑负责
    const pendingAuth = all.filter((r) => r.state === 'pending' && r.progress && r.progress.phase === 'need-auth');
    for (const row of pendingAuth) {
      this.store.updateWorkspaceJob(row.task, {
        progress: { ...row.progress, phase: 'pending', message: '', at: Date.now() },
      });
    }
    if (rows.length > 0) this.log.log(`[workspace] 恢复 ${rows.length} 个中断的 running 任务为 pending`);
    if (pendingAuth.length > 0) this.log.log(`[workspace] 清理 ${pendingAuth.length} 个 pending 任务上的陈旧 need-auth 文案`);
    if (locks > 0) this.log.log(`[workspace] 清理 ${locks} 个死进程/过期书锁`);
    return rows.length;
  }
}

export function createWorkspaceRunner(options) {
  return new WorkspaceRunner(options);
}
