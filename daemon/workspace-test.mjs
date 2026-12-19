// daemon/workspace-test.mjs —— 移植工作区：任务串/目标筛选/快照导入/串行执行
// 跑法：node daemon/workspace-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = await import(pathToFileURL(path.join(here, 'workspace-task.mjs')).href);
const { Store, workspaceLogDirFor, WORKSPACE_LOG_RETENTION_MS } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
const { WorkspaceRunner } = await import(pathToFileURL(path.join(here, 'workspace-runner.mjs')).href);
const { TOMBSTONE_MARKER } = await import(pathToFileURL(path.join(here, 'workspace-runner.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => { pass++; console.log('  ok  ' + name); })
        .catch((e) => { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); });
    }
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + (e && e.message));
  }
  return Promise.resolve();
};

const quiet = { log() { }, error() { } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(10); }
  return false;
};

console.log('== 任务串解析（旧 TranslateTaskDescriptor） ==');
await t('web：bookKey/区间/level/forceMetadata', () => {
  const p = T.parseWorkspaceTask('web/syosetu/n123?startIndex=5&endIndex=9&level=normal&forceMetadata=true');
  assert.equal(p.type, 'web');
  assert.equal(p.bookKey, 'web:syosetu/n123');
  assert.equal(p.startIndex, 5);
  assert.equal(p.endIndex, 9);
  assert.equal(p.level, 'normal');
  assert.equal(p.forceMetadata, true);
  assert.equal(p.supported, true);
});
await t('wenku：卷 ID 解码；缺省 level=all、end=65535', () => {
  const p = T.parseWorkspaceTask('wenku/77/%E7%AC%AC%E4%B8%80%E5%8D%B7');
  assert.equal(p.bookKey, 'wenku:77');
  assert.equal(p.volumeId, '第一卷');
  assert.equal(p.level, 'all');
  assert.equal(p.endIndex, T.DEFAULT_END_INDEX);
  assert.equal(p.supported, true);
});
await t('sync 档降级 expire 并带提示', () => {
  const p = T.parseWorkspaceTask('web/p/1?level=sync');
  assert.equal(p.level, 'expire');
  assert.ok(p.warning.includes('sync'));
});
await t('local 不可执行；浏览器爬虫只支持已知源站', () => {
  const local = T.parseWorkspaceTask('local/vol-1');
  assert.equal(local.type, 'local');
  assert.equal(local.supported, false);
  const crawler = T.parseWorkspaceTask('web/syosetu/n1?useBrowserCrawler=true');
  assert.equal(crawler.supported, true);
  assert.equal(crawler.useBrowserCrawler, true);
  const unknown = T.parseWorkspaceTask('web/unknown/n1?useBrowserCrawler=true');
  assert.equal(unknown.supported, false);
  assert.ok(unknown.reason.includes('爬虫'));
});
await t('sync 档：syncSource 标记 + 译文档位仍是 expire', () => {
  const p = T.parseWorkspaceTask('web/syosetu/n1?level=sync');
  assert.equal(p.syncSource, true);
  assert.equal(p.level, 'expire');
});
await t('非法任务串抛错', () => {
  assert.throws(() => T.parseWorkspaceTask('garbage'), /无法解析/);
  assert.throws(() => T.parseWorkspaceTask(''), /为空/);
});

console.log('== 章节选择（旧 TranslateWeb/Wenku） ==');
const toc = [
  { chapterId: 'a', glossaryUuid: undefined },
  { chapterId: '', glossaryUuid: 'x' },
  { chapterId: 'b', glossaryUuid: 'old' },
  { chapterId: 'c', glossaryUuid: 'cur' },
];
await t('web：先剔除无 chapterId，再按过滤后下标切片，最后按档位过滤', () => {
  const targets = T.selectTargets(toc, { level: 'all', glossaryUuid: 'cur', startIndex: 1, endIndex: 3 });
  assert.deepEqual(targets.map((x) => x.chapterId), ['b', 'c']);
  assert.deepEqual(targets.map((x) => x.tocIndex), [1, 2]);
});
await t('normal 只选从未翻译；expire = 未译 + 非当前术语表', () => {
  assert.deepEqual(T.selectTargets(toc, { level: 'normal', glossaryUuid: 'cur' }).map((x) => x.chapterId), ['a']);
  assert.deepEqual(T.selectTargets(toc, { level: 'expire', glossaryUuid: 'cur' }).map((x) => x.chapterId), ['a', 'b']);
  assert.deepEqual(T.selectTargets(toc, { level: 'all', glossaryUuid: 'cur' }).map((x) => x.chapterId), ['a', 'b', 'c']);
});
await t('wenku 忽略 start/end（旧实现语义）', () => {
  const targets = T.selectTargets(toc, { kind: 'wenku', level: 'all', startIndex: 2, endIndex: 3, volumeId: 'v1' });
  assert.deepEqual(targets.map((x) => x.chapterId), ['a', 'b', 'c']);
  assert.equal(targets[0].volumeId, 'v1');
});
await t('finished 判定：finishAt / progress；total=0 不算完成', () => {
  assert.equal(T.isWorkspaceJobFinished({ finishAt: 1 }), true);
  assert.equal(T.isWorkspaceJobFinished({ progress: { finished: 3, total: 3 } }), true);
  assert.equal(T.isWorkspaceJobFinished({ progress: { finished: 0, total: 0 } }), false);
  assert.equal(T.isWorkspaceJobFinished({ progress: { finished: 1, total: 2 } }), false);
});

console.log('== 快照归一化 ==');
await t('只保留最小字段、去重、上限、hash', () => {
  const snap = T.normalizeWorkspaceSnapshot({
    origin: 'https://n.novelia.cc', page: '/workspace/gpt-pipeline', readable: true,
    workersCount: 2, uncompletedCount: 7,
    jobs: [
      { task: 'web/p/1', description: 'd', createAt: 1, finishAt: 0, progress: { finished: 1, total: 3, error: 0 }, secret: 'x' },
      { task: 'web/p/1', description: 'dup' },
      { task: 'local/v1', description: 'local' },
    ],
  }, { maxJobs: 2 });
  assert.equal(snap.jobs.length, 2);
  assert.equal(snap.jobs[0].task, 'web/p/1');
  assert.equal(snap.jobs[0].secret, undefined);
  assert.equal(snap.truncated, true);
  assert.equal(snap.readable, true);
  assert.ok(snap.hash && snap.hash.length === 40);
});
await t('readable=false 保留；字节上限抛错', () => {
  const snap = T.normalizeWorkspaceSnapshot({ readable: false, jobs: [] });
  assert.equal(snap.readable, false);
  assert.equal(T.normalizeWorkspaceSnapshot({ truncated: true, jobs: [] }).truncated, true, '油猴侧已截断时保留标记（避免误墓碑）');
  const many = Array.from({ length: 500 }, (_, i) => ({ task: 'web/p/' + i, description: 'x'.repeat(300) }));
  assert.throws(() => T.normalizeWorkspaceSnapshot({ jobs: many }, { maxBytes: 1024 }), /过大/);
});

console.log('== 运行器：快照导入 / 墓碑 / 配置 ==');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-ws-test-'));
const store = new Store(path.join(dir, 'ws.db'));
const makeRunner = (pipeline) => new WorkspaceRunner({ store, pipeline, log: quiet, legacyReplay: true });
const runner = makeRunner({ async runBook() { return { stats: {} }; } });

await t('未完成 web/文库任务入队；local/已完成不入队', async () => {
  const r = runner.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/p/1?level=normal&startIndex=2&endIndex=4', description: 'web 1', createAt: 10, progress: { finished: 1, total: 4, error: 0 } },
      { task: 'wenku/9/%E5%8D%B701?level=all', description: 'wenku 1', createAt: 11, progress: { finished: 0, total: 2, error: 0 } },
      { task: 'local/v1', description: '本地' },
      { task: 'web/p/2', description: 'done', createAt: 12, finishAt: 99, progress: { finished: 2, total: 2 } },
    ],
  });
  assert.equal(r.imported, 2, JSON.stringify(r));
  assert.equal(r.unsupported, 1, JSON.stringify(r));
  const rows = store.listWorkspaceJobs();
  assert.deepEqual(rows.map((x) => x.task), ['web/p/1?level=normal&startIndex=2&endIndex=4', 'wenku/9/%E5%8D%B701?level=all']);
  assert.equal(rows[0].level, 'normal');
  assert.equal(rows[0].startIndex, 2);
  assert.equal(rows[0].bookKey, 'web:p/1');
  assert.equal(rows[1].volumeId, '卷01');
  assert.equal(rows[1].kind, 'wenku');
  const state = runner.state();
  assert.equal(state.siteJobs.length, 4);
  assert.equal(state.siteJobs.find((j) => j.task === 'local/v1').supported, false);
  assert.equal(state.stats.pending, 2);
});
await t('重复导入幂等；站点完成 → daemon 行标 done', async () => {
  const r1 = runner.importSnapshot({
    readable: true,
    jobs: [{ task: 'web/p/1?level=normal&startIndex=2&endIndex=4', description: 'web 1', createAt: 10, progress: { finished: 1, total: 4 } }],
  });
  assert.equal(r1.imported, 0);
  assert.equal(store.listWorkspaceJobs().filter((x) => x.state === 'pending').length, 1, '缺失的任务被墓碑，不会复活');
  assert.equal(store.getWorkspaceJob('wenku/9/%E5%8D%B701?level=all').state, 'ignored');
});
await t('站点完成任务不会复活墓碑；createAt 变化才复活', () => {
  const task = 'wenku/9/%E5%8D%B701?level=all';
  const base = { description: 'wenku 1', createAt: 11, progress: { finished: 0, total: 2 } };
  runner.importSnapshot({ readable: true, jobs: [{ task, ...base }] });
  assert.equal(store.getWorkspaceJob(task).state, 'ignored');
  runner.importSnapshot({ readable: true, jobs: [{ task, ...base, createAt: 99 }] });
  assert.equal(store.getWorkspaceJob(task).state, 'pending');
  runner.importSnapshot({ readable: true, jobs: [{ task: 'web/p/1?level=normal&startIndex=2&endIndex=4', description: 'web 1', createAt: 10, finishAt: 123, progress: { finished: 4, total: 4 } }] });
  assert.equal(store.getWorkspaceJob('web/p/1?level=normal&startIndex=2&endIndex=4').state, 'done');
});
await t('readable=false / autoImport=false：只更新镜像，不动队列', () => {
  store.clearWorkspaceJobs('pending');
  const before = store.listWorkspaceJobs().length;
  const r = runner.importSnapshot({ readable: false, jobs: [{ task: 'web/p/9', description: 'x', createAt: 1 }] });
  assert.equal(r.skipped, true);
  assert.equal(store.listWorkspaceJobs().length, before);
  runner.setConfig({ autoImport: false });
  const r2 = runner.importSnapshot({ readable: true, jobs: [{ task: 'web/p/9', description: 'x', createAt: 1 }] });
  assert.equal(r2.skipped, true);
  assert.equal(store.listWorkspaceJobs().length, before);
  runner.setConfig({ autoImport: true });
});
await t('配置范围钳制；手动同步标志 TTL', () => {
  const cfg = runner.setConfig({ segLength: 1, prevSegLength: -5, autoImport: true });
  assert.equal(cfg.segLength, 100);
  assert.equal(cfg.prevSegLength, 0);
  const cfg2 = runner.setConfig({ prevSegCount: -1, nextSegCount: 99, secondaryWorkerId: ' B ' });
  assert.equal(cfg2.prevSegCount, 0);
  assert.equal(cfg2.nextSegCount, 20);
  assert.equal(cfg2.secondaryWorkerId, 'B');
  const defaults = runner.setConfig({ prevSegCount: 2, nextSegCount: 1, secondaryWorkerId: '' });
  assert.equal(defaults.prevSegCount, 2);
  assert.equal(defaults.nextSegCount, 1);
  assert.equal(defaults.secondaryWorkerId, '');
  const at = runner.requestSync();
  assert.equal(runner.pendingSync(), at);
  store.setConfig('workspaceRequest', { at: Date.now() - 6 * 60 * 1000 });
  assert.equal(runner.pendingSync(), 0);
});

console.log('== 运行器：串行执行 / 进度 / 暂停 / 恢复 ==');
await t('两个端点各跑一个 job；单 job 内 sakura 选项与进度落库', async () => {
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  const calls = [];
  let releaseHold;
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  const timer = setTimeout(releaseHold, 2000);
  const pipeline = {
    async runBook(bookKey, ctx) {
      calls.push({ bookKey, options: ctx.options });
      ctx.progress({ phase: 'plan', chaptersTotal: 2, finished: 0, total: 2, message: '计划 2 章' });
      ctx.progress({ phase: 'segment', chapterIndex: 1, chaptersTotal: 2, segmentIndex: 1, segmentsTotal: 3, finished: 0, total: 2, currentChapter: '第一章', message: '章 1 段 1/3' });
      if (calls.length === 2) releaseHold();
      await hold;
      ctx.progress({ phase: 'done', chaptersTotal: 2, finished: 2, total: 2, uploaded: 2, skipped: 0, failed: 0, requests: 5, message: '完成' });
      return { stats: { uploaded: 2, skipped: 0, failed: 0, targets: 2, requests: 5 } };
    },
  };
  const r = makeRunner(pipeline);
  r.setConfig({ segLength: 600, prevSegLength: 1200, prevSegCount: 3, nextSegCount: 0, secondaryWorkerId: 'B' });
  r.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/p/1?level=normal', description: 'A', createAt: 1, progress: { finished: 0, total: 2 } },
      { task: 'web/p/2?level=all', description: 'B', createAt: 2, progress: { finished: 0, total: 1 } },
    ],
  });
  r.start();
  assert.equal(await waitUntil(() => calls.length === 2, 1500), true, '两条 lane 没有同时开跑');
  const mid = r.state();
  assert.equal(mid.running, true);
  assert.equal(mid.stats.running, 2);
  assert.equal(mid.lanes.length, 2);
  assert.equal(mid.lanes[0].running, true);
  assert.equal(mid.lanes[1].running, true);
  assert.equal(mid.lanes[0].currentTask, 'web/p/1?level=normal');
  assert.equal(mid.lanes[1].currentTask, 'web/p/2?level=all');
  assert.equal(mid.lanes[1].workerId, 'B');
  releaseHold();
  clearTimeout(timer);
  assert.equal(await waitUntil(() => !r.running, 4000), true, '运行器未结束');
  assert.equal(calls.length, 2, JSON.stringify(calls));
  const a = calls.find((c) => c.bookKey === 'web:p/1');
  const b = calls.find((c) => c.bookKey === 'web:p/2');
  assert.ok(a && b, '每个端点各领到一个任务');
  assert.equal(a.options.segmentMode, 'sakura');
  assert.equal(a.options.concurrency, 1);
  assert.equal(a.options.segLength, 600);
  assert.equal(a.options.prevSegLength, 1200);
  assert.equal(a.options.prevSegCount, 3);
  assert.equal(a.options.nextSegCount, 0);
  assert.equal(a.options.workerId, undefined, '端点 1 未覆盖 → 跟随翻译设置');
  assert.equal(b.options.workerId, 'B', '端点 2 固定用配置端点');
  assert.equal('secondaryWorkerId' in a.options, false, '旧章级并行参数已移除');
  assert.equal('secondaryWorkerId' in b.options, false);
  assert.equal(a.options.level, 'normal');
  const rows = store.listWorkspaceJobs();
  const metaA = rows.find((x) => x.task === 'web/p/1?level=normal');
  const doneA = store.getWorkspaceJob('web/p/1?level=normal');
  const doneB = store.getWorkspaceJob('web/p/2?level=all');
  assert.equal(metaA.state, 'done');
  assert.deepEqual(metaA.logs, [], '列表查询不读日志文件/logJson');
  assert.equal(doneA.state, 'done');
  assert.equal(doneB.state, 'done');
  assert.equal(doneA.progress.finished, 2);
  const logText = (entry) => (typeof entry === 'string' ? entry : String((entry && entry.msg) || ''));
  assert.ok(doneA.logs.some((x) => logText(x).includes('完成')));
  assert.ok(store.getBook('web:p/1'), '书自动登记');
});
await t('暂停：当前 job 回 pending，已完成进度保留；重跑继续执行', async () => {
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('done');
  let started = 0;
  const pipeline = {
    runBook(bookKey, ctx) {
      started += 1;
      ctx.progress({ phase: 'segment', finished: 0, total: 1, chapterIndex: 1, chaptersTotal: 1, message: '段 1/1' });
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve({ stats: { aborted: true } }));
      });
    },
  };
  const r = makeRunner(pipeline);
  r.importSnapshot({ readable: true, jobs: [{ task: 'web/p/3', description: 'pause', createAt: 3, progress: { finished: 0, total: 1 } }] });
  r.start(0);
  assert.equal(await waitUntil(() => started === 1, 1000), true, '未开始');
  r.pause(0);
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 2000), true, '未暂停');
  const row = store.getWorkspaceJob('web/p/3');
  assert.equal(row.state, 'pending');
  assert.equal(row.progress.phase, 'aborted');
  assert.ok(row.progress.total === 1);
  // 重跑：fake pipeline 继续挂起 → 立刻暂停，避免测试卡住
  r.start(0);
  assert.equal(await waitUntil(() => started === 2, 1000), true, '未重跑');
  r.pause(0);
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 2000), true);
});
await t('暂停只停当前端点：该 job 回 pending，另一端点继续完成', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const started = [];
  const releases = {};
  const pipeline = {
    runBook(bookKey, ctx) {
      started.push(bookKey);
      return new Promise((resolve) => {
        ctx.progress({ phase: 'segment', finished: 0, total: 1, chapterIndex: 1, chaptersTotal: 1, message: '段 1/1' });
        releases[bookKey] = () => resolve({ stats: { uploaded: 0, skipped: 0, failed: 0, targets: 1 } });
        ctx.signal.addEventListener('abort', () => resolve({ stats: { aborted: true } }));
      });
    },
  };
  const r = makeRunner(pipeline);
  r.setConfig({ secondaryWorkerId: 'B' });
  store.addWorkspaceJob({ task: 'web/pa/1?level=all', description: 'A', bookKey: 'web:pa/1', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/pa/2?level=all', description: 'B', bookKey: 'web:pa/2', state: 'pending', sortOrder: 2 });
  r.start();
  assert.equal(await waitUntil(() => started.length === 2, 1500), true, '两条 lane 未同时开跑');
  const firstTask = r.state().lanes[0].currentTask;
  const secondTask = r.state().lanes[1].currentTask;
  assert.ok(firstTask && secondTask && firstTask !== secondTask, JSON.stringify([firstTask, secondTask]));
  assert.equal(r.pause(0).ok, true);
  assert.equal(await waitUntil(() => !r.state().lanes[0].running && !r.state().lanes[0].stopping, 2000), true, '端点 1 未停');
  assert.equal(store.getWorkspaceJob(firstTask).state, 'pending', '暂停的 job 回 pending');
  assert.equal(store.getWorkspaceJob(firstTask).progress.phase, 'aborted');
  assert.equal(r.state().lanes[1].running, true, '端点 2 不受影响');
  assert.equal(store.getWorkspaceJob(secondTask).state, 'running');
  // 删掉暂停的 pending 行，避免端点 2 完成后又把它领走（否则运行器不会回到空闲）
  store.deleteWorkspaceJob(firstTask);
  releases[T.parseWorkspaceTask(secondTask).bookKey]();
  assert.equal(await waitUntil(() => !r.running, 2000), true, '端点 2 未完成');
  assert.equal(store.getWorkspaceJob(secondTask).state, 'done');
});
await t('跑完即停：当前任务结束后不再领取，标记自动解除', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const started = [];
  const releases = {};
  const pipeline = {
    runBook(bookKey, ctx) {
      started.push(bookKey);
      return new Promise((resolve) => {
        ctx.progress({ phase: 'segment', finished: 0, total: 1, chapterIndex: 1, chaptersTotal: 1, message: '段 1/1' });
        releases[bookKey] = () => resolve({ stats: { uploaded: 0, skipped: 0, failed: 0, targets: 1 } });
        ctx.signal.addEventListener('abort', () => resolve({ stats: { aborted: true } }));
      });
    },
  };
  const r = makeRunner(pipeline);
  store.addWorkspaceJob({ task: 'web/sa/1?level=all', description: 'A', bookKey: 'web:sa/1', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/sa/2?level=all', description: 'B', bookKey: 'web:sa/2', state: 'pending', sortOrder: 2 });
  r.start(0);
  assert.equal(await waitUntil(() => started.length === 1, 1500), true, '第一个任务未开始');
  assert.equal(r.setStopAfterBook(0).ok, true);
  assert.equal(r.state().lanes[0].stopAfterBook, true);
  assert.equal(r.setStopAfterBook(1).ok, false, '未运行的端点不接受标记');
  releases['web:sa/1']();
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 2000), true, '第一个任务结束后未停止');
  assert.equal(store.getWorkspaceJob('web/sa/1?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/sa/2?level=all').state, 'pending', '第二个任务不应被领取');
  assert.equal(r.state().lanes[0].stopAfterBook, false, '标记已自动解除');
});
await t('跑完即停可取消：恢复领取下一个任务', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const started = [];
  const releases = {};
  const pipeline = {
    runBook(bookKey, ctx) {
      started.push(bookKey);
      return new Promise((resolve) => {
        releases[bookKey] = () => resolve({ stats: { uploaded: 0, skipped: 0, failed: 0, targets: 1 } });
        ctx.signal.addEventListener('abort', () => resolve({ stats: { aborted: true } }));
      });
    },
  };
  const r = makeRunner(pipeline);
  store.addWorkspaceJob({ task: 'web/sb/1?level=all', description: 'A', bookKey: 'web:sb/1', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/sb/2?level=all', description: 'B', bookKey: 'web:sb/2', state: 'pending', sortOrder: 2 });
  r.start(0);
  assert.equal(await waitUntil(() => started.length === 1, 1500), true, '第一个任务未开始');
  assert.equal(r.setStopAfterBook(0).ok, true);
  assert.equal(r.setStopAfterBook(0, false).ok, true, '取消标记');
  assert.equal(r.state().lanes[0].stopAfterBook, false);
  releases['web:sb/1']();
  assert.equal(await waitUntil(() => started.length === 2, 2500), true, '取消后未领取第二个任务');
  releases['web:sb/2']();
  assert.equal(await waitUntil(() => !r.running, 2000), true, '运行器未结束');
  assert.equal(store.getWorkspaceJob('web/sb/2?level=all').state, 'done');
});
await t('同 bookKey 不同时跑：第二条保持 pending，等前一条结束后再领取', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const started = [];
  let releaseFirst;
  const firstHold = new Promise((resolve) => { releaseFirst = resolve; });
  const pipeline = {
    async runBook(bookKey) {
      started.push(bookKey);
      if (started.length === 1) await firstHold;
      return { stats: { uploaded: 0, skipped: 0, failed: 0, targets: 1 } };
    },
  };
  const r = makeRunner(pipeline);
  r.setConfig({ secondaryWorkerId: 'B' });
  store.addWorkspaceJob({ task: 'web/same/a?level=normal', description: 'A', bookKey: 'web:same/a', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/same/a?level=all', description: 'B', bookKey: 'web:same/a', state: 'pending', sortOrder: 2 });
  r.start();
  assert.equal(await waitUntil(() => started.length === 1 && r.state().stats.running === 1, 1500), true, '第一条未开始');
  await sleep(80);
  assert.equal(started.length, 1, '同书第二条不应并发开始');
  const mid = r.state();
  assert.equal(mid.lanes[0].currentTask, 'web/same/a?level=normal');
  assert.equal(mid.lanes[1].running, true, '端点 2 应等待同书任务，而不是直接退出');
  assert.equal(mid.lanes[1].waitingLock, true, '端点 2 标记为等待锁/队列');
  assert.equal(store.getWorkspaceJob('web/same/a?level=all').state, 'pending');
  releaseFirst();
  assert.equal(await waitUntil(() => started.length === 2 && !r.running, 3000), true, '第二条未串行接上');
  assert.equal(r.state().stats.done, 2);
});
await t('端点 2 未配置：start(1) 拒绝；start() 只启动端点 1', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const r = makeRunner({ async runBook() { return { stats: {} }; } });
  r.setConfig({ secondaryWorkerId: '' });
  const one = r.start(1);
  assert.equal(one.ok, false);
  assert.ok(String(one.error).includes('未配置'));
  const all = r.start();
  assert.equal(all.ok, true);
  assert.deepEqual(all.started, [0]);
  await waitUntil(() => !r.running, 1000);
});
await t('claimWorkspaceJob 条件领取：同一行只能领一次', () => {
  store.db.exec('DELETE FROM workspace_jobs');
  store.addWorkspaceJob({ task: 'web/claim/1', state: 'pending', sortOrder: 1 });
  assert.equal(store.claimWorkspaceJob('web/claim/1'), true);
  assert.equal(store.claimWorkspaceJob('web/claim/1'), false);
  assert.equal(store.getWorkspaceJob('web/claim/1').state, 'running');
});
await t('失败章标记 failed + 可重试；retry/置顶/置底/删除', async () => {
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  const pipeline = {
    async runBook() { return { stats: { uploaded: 0, skipped: 0, failed: 2, targets: 2, requests: 3 } }; },
  };
  const r = makeRunner(pipeline);
  r.importSnapshot({ readable: true, jobs: [{ task: 'web/p/4', description: 'fail', createAt: 4, progress: { finished: 0, total: 2 } }] });
  // 快照里的未完成任务在第二次导入时不能被当成“站点已完成”
  r.start();
  assert.equal(await waitUntil(() => !r.running, 3000), true);
  let row = store.getWorkspaceJob('web/p/4');
  assert.equal(row.state, 'failed');
  assert.ok(row.error.includes('2'));
  r.retry('web/p/4');
  assert.equal(store.getWorkspaceJob('web/p/4').state, 'pending');
  assert.equal(r.running, false, '失败任务重试不自动开跑（仍等用户点开始）');
  r.moveTop('web/p/4');
  r.moveBottom('web/p/4');
  r.delete('web/p/4');
  assert.equal(store.getWorkspaceJob('web/p/4'), null);
});
await t('已完成任务重试：默认置顶 + 空闲端点自动开跑且只跑这本', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const runs = [];
  const r = makeRunner({
    async runBook(bookKey) {
      runs.push(bookKey);
      return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1, requests: 1 } };
    },
  });
  store.addWorkspaceJob({ task: 'web/dr/done?level=all', bookKey: 'web:dr/done', kind: 'web', state: 'done', sortOrder: 1, origin: 'daemon' });
  store.addWorkspaceJob({ task: 'web/dr/a?level=all', bookKey: 'web:dr/a', kind: 'web', state: 'pending', sortOrder: 10, origin: 'daemon' });
  store.addWorkspaceJob({ task: 'web/dr/b?level=all', bookKey: 'web:dr/b', kind: 'web', state: 'pending', sortOrder: 11, origin: 'daemon' });
  const res = r.retry('web/dr/done?level=all');
  assert.equal(res.wasDone, true);
  assert.equal(res.queuedTop, true);
  assert.equal(res.autoStarted, true);
  assert.equal(r.state().queue[0].task, 'web/dr/done?level=all', '重试的已完成任务排到队首');
  assert.equal(await waitUntil(() => runs.length === 1, 1500), true, '空闲端点未自动开跑');
  assert.equal(await waitUntil(() => !r.running, 2000), true, '自动开跑未结束');
  assert.deepEqual(runs, ['web:dr/done'], '只跑重试的这本');
  assert.equal(store.getWorkspaceJob('web/dr/done?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/dr/a?level=all').state, 'pending', '跑完即停，不顺手跑其它任务');
  assert.equal(store.getWorkspaceJob('web/dr/b?level=all').state, 'pending');
  assert.equal(r.state().lanes[0].stopAfterBook, false);
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('已完成任务重试：用户显式暂停过的端点不自动开跑', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  let release = null;
  const r = makeRunner({
    runBook(bookKey, ctx) {
      return new Promise((resolve) => {
        release = () => resolve({ stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1 } });
        if (ctx.signal) ctx.signal.addEventListener('abort', () => resolve({ stats: { aborted: true } }));
      });
    },
  });
  store.addWorkspaceJob({ task: 'web/dp/1?level=all', bookKey: 'web:dp/1', kind: 'web', state: 'pending', sortOrder: 1, origin: 'daemon' });
  r.start(0);
  assert.equal(await waitUntil(() => typeof release === 'function', 1500), true, '任务未开始');
  assert.equal(r.pause(0).ok, true);
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 2000), true, '暂停未完成');
  store.updateWorkspaceJob('web/dp/1?level=all', { state: 'done', finishedAt: Date.now() });
  const res = r.retry('web/dp/1?level=all');
  assert.equal(res.wasDone, true);
  assert.equal(res.autoStarted, false, '显式暂停后重试不自动开跑');
  assert.ok(String(res.autoStartSkipped).includes('暂停'), res.autoStartSkipped);
  assert.equal(r.running, false);
  assert.equal(store.getWorkspaceJob('web/dp/1?level=all').state, 'pending');
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('401 失败标记 progress.phase=need-auth 并置 authRequest', async () => {
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.setConfig('authRequest', null);
  const pipeline = {
    async runBook() { throw Object.assign(new Error('HTTP 401 未授权'), { code: 'unauthorized' }); },
  };
  const r = makeRunner(pipeline);
  r.importSnapshot({ readable: true, jobs: [{ task: 'web/p/401', description: 'unauth', createAt: 1, progress: { finished: 0, total: 2 } }] });
  r.start();
  assert.equal(await waitUntil(() => !r.running, 3000), true);
  const row = store.getWorkspaceJob('web/p/401');
  assert.equal(row.state, 'failed');
  assert.equal(row.progress.phase, 'need-auth');
  assert.ok(store.getConfig('authRequest') && store.getConfig('authRequest').at, '工作区 401 置 authRequest');
  assert.equal(store.getConfig('authRequest').withWorkers, undefined, '只写凭据，不携带清单语义');
  store.setConfig('authRequest', null);
  store.clearWorkspaceJobs('failed');
});
await t('动态 3 通道：异书 3 并发 / 同书互斥 / __pool__ 与 workerIds 透传 / addLane 与 removeLane', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM locks;');
  const seenOpts = [];
  const active = new Set();
  let peak = 0;
  let releaseAll;
  const barrier = new Promise((res) => { releaseAll = res; });
  const pipeline = {
    async runBook(bookKey, { options }) {
      seenOpts.push({ bookKey, workerId: options.workerId, workerIds: options.workerIds || null });
      active.add(bookKey);
      peak = Math.max(peak, active.size);
      await barrier;
      active.delete(bookKey);
      return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1, requests: 1 } };
    },
  };
  const r = makeRunner(pipeline);
  const addRes = r.addLane();
  assert.equal(addRes.ok, true);
  assert.equal(r.state().lanes.length, 3);
  r.setConfig({
    lanes: [
      { workerId: '__pool__', workerIds: ['w1', 'w2'] },
      { workerId: '__pool__' },
      { workerId: 'w3' },
    ],
  });
  // 验证双向兼容旧字段 workerId / secondaryWorkerId
  const cfg = r.getConfig();
  assert.equal(cfg.workerId, '__pool__');
  assert.equal(cfg.secondaryWorkerId, '__pool__');
  assert.equal(cfg.lanes[2].workerId, 'w3');

  // 4 个任务：两本不同书 + 第 3 本异书 + 与书1同书的任务
  r.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/d3/b1?level=normal', description: 'b1', createAt: 1, progress: { finished: 0, total: 1 } },
      { task: 'web/d3/b2?level=normal', description: 'b2', createAt: 2, progress: { finished: 0, total: 1 } },
      { task: 'web/d3/b3?level=normal', description: 'b3', createAt: 3, progress: { finished: 0, total: 1 } },
      { task: 'web/d3/b1?level=all', description: 'b1b', createAt: 4, progress: { finished: 0, total: 1 } },
    ],
  });
  const started = r.start();
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.deepEqual(started.started, [0, 1, 2]);
  assert.equal(await waitUntil(() => peak === 3, 2000), true, '3 条通道应同时跑 3 本不同书，峰值=' + peak);
  // 运行中不允许移除正在运行的第 3 通道
  assert.equal(r.removeLane(2).ok, false);
  releaseAll();
  assert.equal(await waitUntil(() => !r.running, 3000), true);
  assert.equal(r.state().stats.done, 4);
  const firstRun = seenOpts.find((x) => x.bookKey === 'web:d3/b1');
  assert.equal(firstRun.workerId, '__pool__');
  assert.deepEqual(firstRun.workerIds, ['w1', 'w2']);

  // 移除第 3 通道回到默认 2 条；第 1/2 通道不可移除
  assert.equal(r.removeLane(2).ok, true);
  assert.equal(r.state().lanes.length, 2);
  assert.equal(r.removeLane(0).ok, false);
  assert.equal(r.removeLane(1).ok, false);
  r.setConfig({ lanes: [{ workerId: '' }, { workerId: '' }] });
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM locks;');
});
await t('recover：running → pending、陈旧 need-auth 清空、死进程锁清理；运行中删除被拒', () => {
  store.db.exec('DELETE FROM workspace_jobs');
  store.db.exec('DELETE FROM locks');
  store.addWorkspaceJob({ task: 'web/p/5', description: 'r', bookKey: 'web:p/5', kind: 'web', state: 'running' });
  store.updateWorkspaceJob('web/p/5', {
    currentChapter: '第五章',
    progress: { phase: 'need-auth', message: 'need-auth: 401 未授权：站点凭据失效，请重新同步凭据', finished: 3, total: 7, at: Date.now() },
  });
  store.addWorkspaceJob({ task: 'web/p/6', description: 'p', bookKey: 'web:p/6', kind: 'web', state: 'pending' });
  store.updateWorkspaceJob('web/p/6', {
    progress: { phase: 'need-auth', message: 'need-auth: 401 未授权：站点凭据失效，请重新同步凭据', finished: 1, total: 2, at: Date.now() },
  });
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(dead.pid > 0, '需要拿到一个已退出进程的 PID');
  store.acquireLock('lock:dead', 'daemon:' + dead.pid);
  store.acquireLock('lock:live', 'daemon:' + process.pid);
  assert.equal(runner.recover(), 1);
  const recovered = store.getWorkspaceJob('web/p/5');
  assert.equal(recovered.state, 'pending');
  assert.equal(recovered.currentChapter, '');
  assert.equal(recovered.progress.message, '', '重启恢复也要清 need-auth 文案');
  assert.equal(recovered.progress.phase, 'pending');
  assert.equal(recovered.progress.finished, 3);
  assert.equal(recovered.progress.total, 7);
  const stale = store.getWorkspaceJob('web/p/6');
  assert.equal(stale.state, 'pending');
  assert.equal(stale.progress.message, '', 'pending 行上的陈旧 need-auth 文案也要清');
  assert.equal(stale.progress.phase, 'pending');
  assert.equal(stale.progress.finished, 1, '进度计数保留');
  const holders = store.db.prepare('SELECT bookKey FROM locks ORDER BY bookKey').all().map((x) => x.bookKey);
  assert.deepEqual(holders, ['lock:live'], '只清死进程锁，保留当前进程锁');
  const r = makeRunner({ async runBook() { return { stats: {} }; } });
  r.lanes[0].currentTask = 'web/p/6';
  assert.throws(() => r.delete('web/p/6'), /正在运行/);
  r.lanes[0].currentTask = '';
  store.deleteWorkspaceJob('web/p/5');
  store.deleteWorkspaceJob('web/p/6');
  store.db.exec('DELETE FROM locks');
});

console.log('== 站点记录 / 双向写回 / 链接 ==');
await t('快照 records：uncompletedJobs 别名、去重、计入截断与 hash', () => {
  const a = T.normalizeWorkspaceSnapshot({
    origin: 'https://n.novelia.cc', readable: true,
    jobs: [{ task: 'web/p/1', createAt: 1 }],
    uncompletedJobs: [
      { task: 'web/p/1', finishAt: 2, progress: { finished: 1, total: 1 } },
      { task: 'web/p/1', finishAt: 3 },
      { task: 'web/p/2', finishAt: 4, progress: { finished: 0, total: 2 } },
    ],
  }, { maxJobs: 2 });
  assert.equal(a.records.length, 2);
  assert.equal(a.records[1].task, 'web/p/2');
  assert.equal(a.truncated, true);
  const b = T.normalizeWorkspaceSnapshot({ readable: true, jobs: [], records: [{ task: 'web/p/9', finishAt: 1 }] });
  assert.equal(b.records.length, 1);
  assert.notEqual(a.hash, b.hash);
});
await t('站点记录导入：完成 → done、未完成 → failed；已有 pending 不被覆盖', () => {
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  const r = runner.importSnapshot({
    readable: true, origin: 'https://n.novelia.cc',
    jobs: [{ task: 'web/rec/live', description: 'live', createAt: 20, progress: { finished: 0, total: 2 } }],
    records: [
      { task: 'web/rec/done', description: 'd', createAt: 21, finishAt: 30, progress: { finished: 2, total: 2 } },
      { task: 'web/rec/partial', description: 'p', createAt: 22, progress: { finished: 1, total: 3, error: 1 } },
      { task: 'web/rec/live', description: 'dup', createAt: 20, progress: { finished: 0, total: 2 } },
    ],
  });
  assert.equal(r.records, 3);
  assert.equal(store.getWorkspaceJob('web/rec/done').state, 'done');
  const partial = store.getWorkspaceJob('web/rec/partial');
  assert.equal(partial.state, 'failed');
  assert.equal(partial.progress.fromRecord, true);
  assert.equal(store.getWorkspaceJob('web/rec/live').state, 'pending');
});
await t('state 链接：web → /novel、wenku → /wenku，local 无链接', () => {
  const state = runner.state();
  assert.equal(state.siteJobs.find((j) => j.task === 'web/rec/live').url, 'https://n.novelia.cc/novel/rec/live');
  assert.equal(state.siteRecords.find((j) => j.task === 'web/rec/done').url, 'https://n.novelia.cc/novel/rec/done');
  runner.importSnapshot({ readable: true, origin: 'https://n.novelia.cc', jobs: [{ task: 'wenku/9/v1', createAt: 40 }] });
  assert.equal(runner.state().queue.find((j) => j.task === 'wenku/9/v1').url, 'https://n.novelia.cc/wenku/9');
  assert.equal(runner.state().siteJobs.find((j) => j.task === 'wenku/9/v1').url, 'https://n.novelia.cc/wenku/9');
});
await t('写回操作：retry / retry-all / move / delete / clear-done 入队并可 claim/ack', () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  runner.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/op/a', description: 'A', createAt: 51, progress: { finished: 0, total: 2 } },
      { task: 'web/op/b', description: 'B', createAt: 52, progress: { finished: 0, total: 2 } },
    ],
    records: [{ task: 'web/op/old', description: 'O', createAt: 50, progress: { finished: 1, total: 3 } }],
  });
  assert.equal(store.getWorkspaceJob('web/op/old').state, 'failed');
  runner.retry('web/op/old');
  let claim = runner.claimOps('claim-1');
  assert.equal(claim.length, 1);
  assert.equal(claim[0].kind, 'retry');
  assert.equal(claim[0].task, 'web/op/old');
  assert.deepEqual(runner.ackOps('claim-1', [{ id: claim[0].id, ok: true }]), { applied: 1, failed: 0 });
  assert.equal(runner.opsStatus().pending, 0);

  runner.retryAll();
  claim = runner.claimOps('claim-2');
  assert.deepEqual(claim.map((x) => x.kind), ['retry-all']);
  runner.ackOps('claim-2', claim.map((x) => ({ id: x.id, ok: true })));

  const before = runner.state().queue.map((x) => x.task);
  const idx = before.indexOf('web/op/a');
  assert.ok(idx >= 0);
  runner.moveDown('web/op/a');
  const afterDown = runner.state().queue.map((x) => x.task);
  assert.equal(afterDown[idx + 1], 'web/op/a');
  runner.moveUp('web/op/a');
  assert.deepEqual(runner.state().queue.map((x) => x.task), before);

  runner.delete('web/op/old');
  claim = runner.claimOps('claim-3');
  const del = claim.find((x) => x.kind === 'delete');
  assert.equal(del.payload.scope, 'all', '记录来源的删除同时清站点记录');
  runner.ackOps('claim-3', claim.map((x) => ({ id: x.id, ok: true })));

  store.updateWorkspaceJob('web/op/b', { state: 'done', finishedAt: 60 });
  runner.clearDone();
  claim = runner.claimOps('claim-4');
  assert.ok(claim.some((x) => x.kind === 'clear-done'));
  runner.ackOps('claim-4', claim.map((x) => ({ id: x.id, ok: true })));
  assert.equal(store.getWorkspaceJob('web/op/b'), null);
});
await t('待写回任务不会被墓碑；失败写回可重置', () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('ignored');
  const task = 'web/op/protect';
  store.addWorkspaceJob({ task, description: 'p', bookKey: 'web:op/protect', kind: 'web', state: 'pending' });
  const opId = store.addWorkspaceOp('progress', task, { progress: { finished: 1, error: 0, total: 3 } });
  const r = runner.importSnapshot({ readable: true, jobs: [] });
  assert.equal(store.getWorkspaceJob(task).state, 'pending', '有 pending op 的任务不墓碑');
  assert.equal(r.tombstoned, 0);
  const claim = runner.claimOps('claim-5');
  runner.ackOps('claim-5', claim.map((x) => ({ id: x.id, ok: false, error: '站点不可用' })));
  assert.equal(runner.opsStatus().failed, 1);
  assert.equal(runner.opsStatus().lastError, '站点不可用');
  assert.equal(runner.retryOps(), 1);
  assert.equal(runner.opsStatus().failed, 0);
  assert.ok(opId > 0);
  store.deleteWorkspaceJob(task);
});
await t('配置迁移：旧默认 500/1000 → 1500/3000/20，用户自定义值不动', () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-ws-migrate-'));
  const store2 = new Store(path.join(dir2, 'ws.db'));
  store2.setConfig('workspace', { segLength: 500, prevSegLength: 1000, autoImport: true });
  const r1 = new WorkspaceRunner({ store: store2, pipeline: {}, log: quiet });
  const cfg1 = r1.getConfig();
  assert.equal(cfg1.segLength, 1500);
  assert.equal(cfg1.prevSegLength, 3000);
  assert.equal(cfg1.segMaxLines, 20);
  store2.setConfig('workspace', { segLength: 800, prevSegLength: 1200 });
  store2.setConfig('workspaceSegMigrated', false);
  const r2 = new WorkspaceRunner({ store: store2, pipeline: {}, log: quiet });
  const cfg2 = r2.getConfig();
  assert.equal(cfg2.segLength, 800);
  assert.equal(cfg2.prevSegLength, 1200);
  assert.equal(cfg2.segMaxLines, 20);
  store2.close();
  fs.rmSync(dir2, { recursive: true, force: true });
});

console.log('== 队列排序 / 清理 / origin（旧 GPT 工作区 P0 对齐） ==');
await t('reorder：按提交顺序重排；未知任务忽略；运行中任务钉在原位', () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  store.clearWorkspaceJobs('ignored');
  store.addWorkspaceJob({ task: 'web/r/a', description: 'A', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/r/b', description: 'B', state: 'pending', sortOrder: 2 });
  store.addWorkspaceJob({ task: 'web/r/c', description: 'C', state: 'pending', sortOrder: 3 });
  const r = runner.reorder(['web/r/c', 'web/r/a', 'web/r/b']);
  assert.deepEqual(runner.state().queue.map((x) => x.task), ['web/r/c', 'web/r/a', 'web/r/b']);
  assert.equal(r.changed > 0, true);
  // 第一次重排的写回 op 带当时顺序
  let claim = runner.claimOps('claim-reorder-1');
  let op = claim.find((x) => x.kind === 'reorder');
  assert.ok(op, 'reorder op 已入队');
  assert.deepEqual(op.payload.tasks, ['web/r/c', 'web/r/a', 'web/r/b']);
  runner.ackOps('claim-reorder-1', claim.map((x) => ({ id: x.id, ok: true })));
  // 未知任务被忽略，其余保持相对顺序
  const r2 = runner.reorder(['web/r/zzz', 'web/r/b', 'web/r/c', 'web/r/a']);
  assert.deepEqual(runner.state().queue.map((x) => x.task), ['web/r/b', 'web/r/c', 'web/r/a']);
  assert.equal(r2.tasks.length, 3);
  claim = runner.claimOps('claim-reorder-2');
  op = claim.find((x) => x.kind === 'reorder');
  assert.deepEqual(op.payload.tasks, ['web/r/b', 'web/r/c', 'web/r/a']);
  runner.ackOps('claim-reorder-2', claim.map((x) => ({ id: x.id, ok: true })));
  // 运行中的任务不参与重排
  store.updateWorkspaceJob('web/r/a', { state: 'running' });
  runner.reorder(['web/r/c', 'web/r/b', 'web/r/a']);
  const order = runner.state().queue.map((x) => x.task);
  assert.equal(order[order.length - 1], 'web/r/a', '运行中任务被钉住');
  store.updateWorkspaceJob('web/r/a', { state: 'pending' });
});
await t('clearQueue：清待处理/失败/不可执行，保留运行中；clearRecords：清已完成', () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  store.clearWorkspaceJobs('ignored');
  store.addWorkspaceJob({ task: 'web/c/pending', state: 'pending' });
  store.addWorkspaceJob({ task: 'web/c/failed', state: 'failed' });
  store.addWorkspaceJob({ task: 'web/c/ignored', state: 'ignored' });
  store.addWorkspaceJob({ task: 'web/c/done', state: 'done' });
  store.addWorkspaceJob({ task: 'web/c/running', state: 'running' });
  const n = runner.clearQueue();
  assert.equal(n, 3, 'pending/failed/ignored 被清');
  assert.equal(store.getWorkspaceJob('web/c/running').state, 'running');
  assert.equal(store.getWorkspaceJob('web/c/done').state, 'done');
  const claim = runner.claimOps('claim-clearq');
  const op = claim.find((x) => x.kind === 'clear-queue');
  assert.ok(op, 'clear-queue op 已入队');
  assert.ok(op.payload.tasks.includes('web/c/pending'));
  runner.ackOps('claim-clearq', claim.map((x) => ({ id: x.id, ok: true })));
  const m = runner.clearRecords();
  assert.equal(m, 1);
  assert.equal(store.getWorkspaceJob('web/c/done'), null);
  const claim2 = runner.claimOps('claim-clearr');
  assert.ok(claim2.some((x) => x.kind === 'clear-records'));
  runner.ackOps('claim-clearr', claim2.map((x) => ({ id: x.id, ok: true })));
  store.clearWorkspaceJobs('running');
});
await t('retryAll：failed 与 ignored 一起重置；top = 置顶', () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  store.clearWorkspaceJobs('ignored');
  store.addWorkspaceJob({ task: 'web/ra/keep', state: 'pending', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/ra/fail', state: 'failed', sortOrder: 2 });
  store.addWorkspaceJob({ task: 'web/ra/ign', state: 'ignored', sortOrder: 3 });
  // 401 失败留存：重试必须把进度格的 need-auth 文案清掉，但保留进度计数
  store.updateWorkspaceJob('web/ra/fail', {
    currentChapter: '第三章',
    progress: { phase: 'need-auth', message: 'need-auth: 401 未授权：站点凭据失效，请重新同步凭据', finished: 2, total: 9, at: Date.now() },
  });
  const n = runner.retryAll();
  assert.equal(n, 2, 'failed + ignored 都重置');
  assert.equal(store.getWorkspaceJob('web/ra/ign').state, 'pending');
  const retried = store.getWorkspaceJob('web/ra/fail');
  assert.equal(retried.error, '');
  assert.equal(retried.currentChapter, '');
  assert.equal(retried.progress.message, '', 'need-auth 文案已清');
  assert.equal(retried.progress.phase, 'pending');
  assert.equal(retried.progress.finished, 2, '进度条不倒退');
  assert.equal(retried.progress.total, 9);
  const claim = runner.claimOps('claim-retryall');
  const op = claim.find((x) => x.kind === 'retry-all');
  assert.equal(op.payload.top, false);
  assert.deepEqual(op.payload.tasks.sort(), ['web/ra/fail', 'web/ra/ign']);
  runner.ackOps('claim-retryall', claim.map((x) => ({ id: x.id, ok: true })));
  // top：重置后放到队首
  store.updateWorkspaceJob('web/ra/fail', { state: 'failed' });
  store.updateWorkspaceJob('web/ra/ign', { state: 'ignored' });
  runner.retryAll({ top: true });
  const order = runner.state().queue.map((x) => x.task);
  assert.ok(order.indexOf('web/ra/fail') < order.indexOf('web/ra/keep'), 'top 后重试项在队首');
  const claim2 = runner.claimOps('claim-retryall2');
  assert.equal(claim2.find((x) => x.kind === 'retry-all').payload.top, true);
  runner.ackOps('claim-retryall2', claim2.map((x) => ({ id: x.id, ok: true })));
  // 单条重试置顶
  store.updateWorkspaceJob('web/ra/ign', {
    state: 'failed',
    currentChapter: '第二章',
    progress: { phase: 'need-auth', message: 'need-auth: 401 x', finished: 1, total: 4, at: Date.now() },
  });
  runner.retry('web/ra/ign', { top: true });
  const single = store.getWorkspaceJob('web/ra/ign');
  assert.equal(single.progress.message, '');
  assert.equal(single.currentChapter, '');
  assert.equal(single.progress.finished, 1);
  assert.equal(runner.state().queue[0].task, 'web/ra/ign');
  const claim3 = runner.claimOps('claim-retry1');
  assert.equal(claim3.find((x) => x.kind === 'retry').payload.top, true);
  runner.ackOps('claim-retry1', claim3.map((x) => ({ id: x.id, ok: true })));
});
await t('链接 origin：优先配置 origin；快照是 mock/回环时回退默认站点', async () => {
  const R = await import(pathToFileURL(path.join(here, 'workspace-runner.mjs')).href);
  assert.equal(R.pickSiteOrigin('https://n.novelia.cc', 'http://127.0.0.1:8790'), 'https://n.novelia.cc');
  assert.equal(R.pickSiteOrigin('', 'http://127.0.0.1:8790'), 'https://n.novelia.cc', 'mock 快照不外泄');
  assert.equal(R.pickSiteOrigin('', 'http://localhost:8788'), 'https://n.novelia.cc');
  assert.equal(R.pickSiteOrigin('', 'https://mirror.example.com'), 'https://mirror.example.com');
  assert.equal(R.pickSiteOrigin('https://n.novelia.cc', ''), 'https://n.novelia.cc');
  assert.equal(R.pickSiteOrigin('not a url', 'also bad'), 'https://n.novelia.cc');
  // 真实链路：配置 origin 优先于快照 origin
  store.setConfig('origin', 'https://n.novelia.cc');
  runner.importSnapshot({ readable: true, origin: 'http://127.0.0.1:8790', jobs: [{ task: 'web/o/1', createAt: 5 }] });
  const url = runner.state().queue.find((j) => j.task === 'web/o/1').url;
  assert.ok(String(url).startsWith('https://n.novelia.cc/'), url);
  store.clearWorkspaceJobs('pending');
});
await t('sync 档无爬虫时仍请求站点服务端抓源（syncSource 回退）', async () => {
  store.db.exec('DELETE FROM workspace_jobs');
  const seen = [];
  const runner2 = new WorkspaceRunner({
    store,
    log: quiet,
    pipeline: {
      async runBook(bookKey, opts) {
        seen.push(opts.options || {});
        return { stats: {} };
      },
    },
  });
  store.addWorkspaceJob({ task: 'web/s/1?level=sync', state: 'pending', sortOrder: 1 });
  await runner2.start();
  await waitUntil(() => seen.length > 0, 3000);
  assert.ok(seen.length > 0, '任务已派发');
  assert.equal(seen[0].syncSource, true, 'syncSource 透传给管线');
  assert.equal(seen[0].level, 'expire', '译文档位仍是 expire');
  store.db.exec('DELETE FROM workspace_jobs');
});

console.log('== daemon 原生任务（origin=daemon） ==');
await t('addTasks：批量/去重/不可执行/置顶/origin', () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
  const r = runner.addTasks([
    { task: 'web/native/a?level=all', description: 'A' },
    'web/native/b?level=all',
    'local/vol-1',
    { task: 'web/native/a?level=all', description: '重复' },
  ], { source: 'browser' });
  assert.equal(r.added, 2, JSON.stringify(r));
  assert.equal(r.existing, 0);
  assert.equal(r.unsupported.length, 1);
  assert.equal(r.unsupported[0].task, 'local/vol-1');
  const a = store.getWorkspaceJob('web/native/a?level=all');
  assert.equal(a.origin, 'daemon');
  assert.equal(a.state, 'pending');
  assert.equal(a.description, 'A');
  assert.ok(a.logs.some((x) => String(x.msg).includes('n.novelia.cc')), JSON.stringify(a.logs));
  const again = runner.addTasks(['web/native/a?level=all']);
  assert.equal(again.added, 0);
  assert.equal(again.existing, 1);
  const top = runner.addTasks(['web/native/top?level=all'], { top: true });
  assert.equal(top.added, 1);
  assert.equal(runner.state().queue[0].task, 'web/native/top?level=all');
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('原生任务：快照记录不覆盖、不墓碑、不因站点排序丢失', () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
  const native = 'web/native/keep?level=all';
  runner.addTasks([native], { source: 'browser' });
  const site = 'web/site/sync?level=all';
  store.addWorkspaceJob({ task: site, description: 'site', bookKey: 'web:site/sync', kind: 'web', state: 'pending', origin: 'site', sortOrder: 99 });
  const first = runner.importSnapshot({
    readable: true,
    jobs: [{ task: site, description: 'site', createAt: 1, progress: { finished: 0, total: 2, error: 0 } }],
    records: [{ task: native, description: 'native', createAt: 2, progress: { finished: 1, total: 1 } }],
  });
  assert.equal(store.getWorkspaceJob(native).state, 'pending', '站点记录不能把原生任务改成 done');
  assert.equal(store.getWorkspaceJob(native).origin, 'daemon');
  assert.equal(first.nativeSkipped >= 1, true, JSON.stringify(first));
  assert.equal(first.tombstoned, 0);
  // 空快照也不能把原生任务墓碑掉
  const second = runner.importSnapshot({ readable: true, jobs: [], records: [] });
  assert.equal(store.getWorkspaceJob(native).state, 'pending');
  assert.equal(second.tombstoned, 1, '只墓碑 site 任务');
  assert.equal(store.getWorkspaceJob(site).state, 'ignored');
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('原生任务完成/重试/删除不产生站点写回操作', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
  const task = 'web/native/run?level=all';
  runner.addTasks([task], { source: 'browser' });
  const r2 = makeRunner({
    async runBook() { return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1 } }; },
  });
  await r2.start();
  await waitUntil(() => !r2.running, 3000);
  assert.equal(store.getWorkspaceJob(task).state, 'done');
  assert.equal(store.workspaceOpsStatus().pending, 0, '完成不写 complete op');
  const retried = r2.retry(task, { top: true });
  assert.equal(retried.autoStarted, true, '空闲端点重试已完成任务应自动开跑');
  assert.equal(await waitUntil(() => !r2.running, 3000), true, '自动重试未结束');
  r2.reorder(r2.state().queue.map((x) => x.task));
  r2.delete(task);
  assert.equal(store.workspaceOpsStatus().pending, 0, '重试/重排/删除都不写 op');
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('书锁：唯一 holder/原子冲突/死 PID 接管/心跳/清理', async () => {
  const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
  store.db.exec('DELETE FROM locks');
  const h1 = L.makeLockHolder('translate');
  const h2 = L.makeLockHolder('glossary');
  assert.notEqual(h1, h2);
  assert.ok(h1.startsWith(`daemon:${process.pid}:translate:`), h1);
  assert.equal(L.lockPid(h1), process.pid);
  assert.equal(store.acquireLock('book:lock/one', h1), true);
  assert.equal(store.acquireLock('book:lock/one', h2), false, '活 holder 互斥');
  assert.equal(store.isLockActive('book:lock/one'), true);
  assert.equal(store.refreshLock('book:lock/one', h1), true);
  assert.equal(store.refreshLock('book:lock/one', h2), false);
  assert.equal(store.acquireLock('book:lock/one', h1), true, '同 holder 重入刷新');
  // 死 PID 立即接管（无需等 TTL）
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = child.pid;
  const deadHolder = `daemon:${deadPid}:translate:dead`;
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run('book:lock/dead', deadHolder, Date.now());
  assert.equal(store.acquireLock('book:lock/dead', h2), true, '死进程锁立即接管');
  assert.equal(store.getLock('book:lock/dead').holder, h2);
  // 活进程锁不能被抢
  const aliveHolder = `daemon:${process.pid}:check:alive`;
  assert.equal(store.acquireLock('book:lock/alive', aliveHolder), true);
  assert.equal(store.acquireLock('book:lock/alive', h2), false);
  // 心跳续租
  const hbHolder = L.makeLockHolder('translate');
  assert.equal(store.acquireLock('book:lock/hb', hbHolder), true);
  const before = store.getLock('book:lock/hb').at;
  let lost = false;
  const stop = L.startLockHeartbeat({ store, bookKey: 'book:lock/hb', holder: hbHolder, intervalMs: 20, onLost: () => { lost = true; } });
  await sleep(70);
  stop();
  assert.ok(store.getLock('book:lock/hb').at >= before);
  assert.equal(lost, false);
  // 清理：死进程 + 过期无 PID；活锁保留
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run('book:lock/dead2', `daemon:${deadPid}:translate:dead2`, Date.now());
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run('book:lock/stale', 'legacy-holder', Date.now() - L.LOCK_TTL_MS - 1000);
  const cleared = runner.clearDeadLocks();
  assert.equal(cleared.dead, 1, JSON.stringify(cleared));
  assert.equal(cleared.stale, 1, JSON.stringify(cleared));
  assert.equal(store.getLock('book:lock/dead2'), null);
  assert.equal(store.getLock('book:lock/alive') !== null, true, '活锁保留');
  assert.equal(store.getLock('book:lock/stale'), null);
  // 清理活锁必须 force；本进程运行的 lane 拒绝
  assert.equal(store.acquireLock('book:lock/force', aliveHolder), true);
  assert.throws(() => runner.clearLock('book:lock/force'), /仍存活/);
  assert.equal(runner.clearLock('book:lock/force', { force: true }).removed, 1);
  store.db.exec('DELETE FROM locks');
});

console.log('== daemon 原生任务：输入边界 / 来源 / 重复添加 ==');
const clearWs = () => store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
const rawOps = () => store.db.prepare('SELECT kind, task, payloadJson, state FROM workspace_ops ORDER BY id').all()
  .map((r) => ({ ...r, payload: r.payloadJson ? JSON.parse(r.payloadJson) : null }));
const makeTask = (task, extra = {}) => store.addWorkspaceJob({
  task, bookKey: task.startsWith('web/') ? 'web:' + task.split('?')[0].split('/').slice(1, 3).join('/') : '',
  kind: task.startsWith('web/') ? 'web' : 'wenku', state: 'pending', sortOrder: 1, ...extra,
});

await t('normalizeAddInput：500 上限 / 非法条目 / 批内去重 / 长度截断', () => {
  const many = runner.normalizeAddInput(Array.from({ length: 501 }, (_, i) => `web/p/${i}`));
  assert.equal(many.length, 500);
  assert.equal(many[0].task, 'web/p/0');
  assert.equal(many[499].task, 'web/p/499');

  const mixed = runner.normalizeAddInput([
    null, 42, { description: '没有 task' }, '   ',
    { task: '  web/p/ok  ', description: '  说明  ' },
  ]);
  assert.deepEqual(mixed, [{ task: 'web/p/ok', description: '说明' }]);

  const dup = runner.normalizeAddInput(['web/p/dup', ' web/p/dup ', 'WEB/P/DUP']);
  assert.deepEqual(dup.map((x) => x.task), ['web/p/dup', 'WEB/P/DUP'], '大小写不同不算重复');

  const long = runner.normalizeAddInput([{ task: 'web/p/' + 'a'.repeat(3000), description: 'd'.repeat(400) }]);
  assert.equal(long[0].task.length, 2000);
  assert.equal(long[0].description.length, 300);
});

await t('addTasks：多任务置顶精确顺序 / 已有 site 行返回 existing / source 日志', () => {
  clearWs();
  store.addWorkspaceJob({ task: 'web/site/seed?level=all', bookKey: 'web:site/seed', kind: 'web', state: 'pending', origin: 'site', sortOrder: 10 });
  const r = runner.addTasks([
    'web/native/t1?level=all',
    'web/native/t2?level=all',
    'web/native/t3?level=all',
  ], { top: true, source: 'console' });
  assert.equal(r.added, 3, JSON.stringify(r));
  const first = runner.state().queue.slice(0, 3).map((x) => x.task);
  assert.deepEqual(first, ['web/native/t1?level=all', 'web/native/t2?level=all', 'web/native/t3?level=all']);
  assert.equal(store.getWorkspaceJob('web/native/t1?level=all').logs[0].msg.includes('控制台'), true);

  const existingSite = runner.addTasks(['web/site/seed?level=all'], { source: 'api' });
  assert.equal(existingSite.added, 0);
  assert.equal(existingSite.existing, 1);
  assert.equal(existingSite.tasks[0].origin, 'site');
  assert.equal(store.getWorkspaceJob('web/site/seed?level=all').origin, 'site');

  runner.addTasks(['web/native/src-user?level=all'], { source: 'userscript' });
  runner.addTasks(['web/native/src-browser?level=all'], { source: 'browser' });
  runner.addTasks(['web/native/src-api?level=all'], { source: 'api' });
  assert.match(store.getWorkspaceJob('web/native/src-user?level=all').logs[0].msg, /n\.novelia\.cc/);
  assert.match(store.getWorkspaceJob('web/native/src-browser?level=all').logs[0].msg, /n\.novelia\.cc/);
  assert.match(store.getWorkspaceJob('web/native/src-api?level=all').logs[0].msg, /API/);
});

await t('addTasks：删除后可重加；ignored 仍计 existing 且不自动复活', () => {
  clearWs();
  runner.addTasks(['web/native/readd?level=all']);
  runner.delete('web/native/readd?level=all');
  assert.equal(store.getWorkspaceJob('web/native/readd?level=all'), null);
  const again = runner.addTasks(['web/native/readd?level=all']);
  assert.equal(again.added, 1);

  store.updateWorkspaceJob('web/native/readd?level=all', { state: 'ignored', error: '墓碑' });
  const ignored = runner.addTasks(['web/native/readd?level=all']);
  assert.equal(ignored.added, 0);
  assert.equal(ignored.existing, 1);
  assert.equal(store.getWorkspaceJob('web/native/readd?level=all').state, 'ignored');
});

console.log('== 快照隔离：截断 / 槽位 / 记录状态机 ==');
await t('truncated=true：不重排、不墓碑，site/native 都保持原样', () => {
  clearWs();
  makeTask('web/site/a?level=all', { origin: 'site', bookKey: 'web:site/a', sortOrder: 1 });
  makeTask('web/native/n?level=all', { origin: 'daemon', bookKey: 'web:native/n', sortOrder: 2 });
  makeTask('web/site/b?level=all', { origin: 'site', bookKey: 'web:site/b', sortOrder: 3 });
  const before = store.listWorkspaceJobs().map((r) => `${r.task}@${r.sortOrder}:${r.state}`);
  const r = runner.importSnapshot({
    readable: true, truncated: true,
    jobs: [{ task: 'web/site/b?level=all', description: 'B', createAt: 9, progress: { finished: 0, total: 1 } }],
    records: [],
  });
  const after = store.listWorkspaceJobs().map((r2) => `${r2.task}@${r2.sortOrder}:${r2.state}`);
  assert.deepEqual(after, before);
  assert.equal(r.tombstoned, 0);
});

await t('交错队列：只重排 site 行，native 精确保留槽位', () => {
  clearWs();
  makeTask('web/site/a?level=all', { origin: 'site', bookKey: 'web:site/a', sortOrder: 1 });
  makeTask('web/native/n?level=all', { origin: 'daemon', bookKey: 'web:native/n', sortOrder: 2 });
  makeTask('web/site/b?level=all', { origin: 'site', bookKey: 'web:site/b', sortOrder: 3 });
  runner.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/site/b?level=all', description: 'B', createAt: 9, progress: { finished: 0, total: 1 } },
      { task: 'web/site/a?level=all', description: 'A', createAt: 9, progress: { finished: 0, total: 1 } },
    ],
    records: [],
  });
  assert.deepEqual(store.listWorkspaceJobs().map((r) => [r.task, r.sortOrder]), [
    ['web/site/b?level=all', 1],
    ['web/native/n?level=all', 2],
    ['web/site/a?level=all', 3],
  ]);
});

await t('记录状态机：不降级 daemon 完成、不碰 running、pending 只更新 siteProgress', () => {
  clearWs();
  const doneTask = 'web/site/done?level=all';
  const runningTask = 'web/site/running?level=all';
  const pendingTask = 'web/site/pending?level=all';
  makeTask(doneTask, { origin: 'site', bookKey: 'web:site/done', state: 'done', progress: { finished: 2, total: 2, phase: 'done' } });
  makeTask(runningTask, { origin: 'site', bookKey: 'web:site/running', state: 'running', progress: { finished: 0, total: 2 } });
  makeTask(pendingTask, { origin: 'site', bookKey: 'web:site/pending', state: 'pending', progress: { finished: 0, total: 2 } });

  runner.importSnapshot({
    readable: true, jobs: [],
    records: [
      { task: doneTask, description: 'done', createAt: 1, progress: { finished: 1, total: 2 } },
      { task: runningTask, description: 'running', createAt: 2, progress: { finished: 1, total: 2 } },
      { task: pendingTask, description: 'pending', createAt: 3, progress: { finished: 1, total: 2 } },
    ],
  });
  assert.equal(store.getWorkspaceJob(doneTask).state, 'done', '未完成 record 不能降级 daemon 自己的完成');
  assert.equal(store.getWorkspaceJob(doneTask).progress.fromRecord, undefined);
  assert.equal(store.getWorkspaceJob(runningTask).state, 'running');
  assert.equal(store.getWorkspaceJob(runningTask).siteProgress.finished, 1);
  assert.equal(store.getWorkspaceJob(pendingTask).state, 'pending');
  assert.equal(store.getWorkspaceJob(pendingTask).progress.finished, 0, 'pending 的本地进度不被记录覆盖');
  assert.equal(store.getWorkspaceJob(pendingTask).siteProgress.finished, 1);
});

await t('记录复活：shadowedByRecord / createAt 变化；更旧 createAt 不复活', () => {
  clearWs();
  const shadow = 'web/site/shadow?level=all';
  const ignored = 'web/site/ignored?level=all';
  makeTask(shadow, {
    origin: 'site', bookKey: 'web:site/shadow', state: 'failed',
    progress: { finished: 0, total: 2, fromRecord: true }, siteCreateAt: 5,
  });
  makeTask(ignored, { origin: 'site', bookKey: 'web:site/ignored', state: 'ignored', siteCreateAt: 5 });

  let r = runner.importSnapshot({ readable: true, jobs: [{ task: shadow, description: 's', createAt: 5, progress: { finished: 0, total: 2 } }], records: [] });
  assert.equal(store.getWorkspaceJob(shadow).state, 'pending');
  assert.equal(r.revived >= 1, true, JSON.stringify(r));

  r = runner.importSnapshot({ readable: true, jobs: [{ task: ignored, description: 'i', createAt: 4, progress: { finished: 0, total: 2 } }], records: [] });
  assert.equal(store.getWorkspaceJob(ignored).state, 'ignored', '更旧 createAt 不复活');
  r = runner.importSnapshot({ readable: true, jobs: [{ task: ignored, description: 'i', createAt: 6, progress: { finished: 0, total: 2 } }], records: [] });
  assert.equal(store.getWorkspaceJob(ignored).state, 'pending', 'createAt 变化复活');
  assert.equal(r.revived >= 1, true, JSON.stringify(r));
});

console.log('== 混合 origin：写回 payload 只含站点任务 ==');
await t('retry-all / clear-queue / clear-records / clear-done：本地全处理、op 只带 site', () => {
  clearWs();
  const add = (task, origin, state, order) => store.addWorkspaceJob({
    task, bookKey: 'web:' + task.split('?')[0].split('/').slice(1, 3).join('/'),
    kind: 'web', origin, state, sortOrder: order,
  });
  add('web/site/fail?level=all', 'site', 'failed', 1);
  add('web/native/fail?level=all', 'daemon', 'failed', 2);
  add('web/site/done?level=all', 'site', 'done', 3);
  add('web/native/done?level=all', 'daemon', 'done', 4);
  add('web/site/ign?level=all', 'site', 'ignored', 5);
  add('web/native/ign?level=all', 'daemon', 'ignored', 6);

  assert.equal(runner.retryAll({ top: true }), 4);
  let ops = rawOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'retry-all');
  assert.deepEqual(ops[0].payload.tasks, ['web/site/fail?level=all', 'web/site/ign?level=all']);
  assert.deepEqual(store.listWorkspaceJobs().slice(0, 4).map((r) => r.task), [
    'web/site/fail?level=all', 'web/native/fail?level=all', 'web/site/ign?level=all', 'web/native/ign?level=all',
  ]);

  store.db.exec('DELETE FROM workspace_ops');
  assert.equal(runner.clearQueue(), 4);
  ops = rawOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'clear-queue');
  assert.deepEqual(ops[0].payload.tasks, [
    'web/site/fail?level=all', 'web/site/ign?level=all',
  ]);

  clearWs();
  add('web/site/done?level=all', 'site', 'done', 1);
  add('web/native/done?level=all', 'daemon', 'done', 2);
  assert.equal(runner.clearDone(), 2);
  ops = rawOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'clear-done');

  clearWs();
  add('web/site/done?level=all', 'site', 'done', 1);
  add('web/native/done?level=all', 'daemon', 'done', 2);
  assert.equal(runner.clearRecords(), 2);
  ops = rawOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'clear-records');
  assert.deepEqual(ops[0].payload.tasks, ['web/site/done?level=all']);
});

await t('混合 reorder：native 本地重排、op 只提交 site 顺序', () => {
  clearWs();
  const add = (task, origin, state, order) => store.addWorkspaceJob({
    task, bookKey: 'web:' + task.split('?')[0].split('/').slice(1, 3).join('/'),
    kind: 'web', origin, state, sortOrder: order,
  });
  add('web/site/a?level=all', 'site', 'pending', 1);
  add('web/native/n1?level=all', 'daemon', 'pending', 2);
  add('web/site/b?level=all', 'site', 'pending', 3);
  add('web/native/n2?level=all', 'daemon', 'pending', 4);
  runner.reorder([
    'web/native/n2?level=all', 'web/site/b?level=all', 'web/native/n1?level=all', 'web/site/a?level=all',
  ]);
  assert.deepEqual(store.listWorkspaceJobs().map((r) => r.task), [
    'web/native/n2?level=all', 'web/site/b?level=all', 'web/native/n1?level=all', 'web/site/a?level=all',
  ]);
  const ops = rawOps();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'reorder');
  assert.deepEqual(ops[0].payload.tasks, ['web/site/b?level=all', 'web/site/a?level=all']);
});

await t('完成/失败：site 产生 complete op，native 零 op', async () => {
  clearWs();
  const pipeline = {
    async runBook(bookKey) {
      if (/fail/.test(bookKey)) throw new Error('boom');
      return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1 } };
    },
  };
  const r = makeRunner(pipeline);
  r.setConfig({ autoImport: true, secondaryWorkerId: '' });
  store.addWorkspaceJob({ task: 'web/site/ok?level=all', bookKey: 'web:site/ok', kind: 'web', state: 'pending', origin: 'site', sortOrder: 1 });
  runner.addTasks(['web/native/ok?level=all'], {});
  await r.start(0);
  await waitUntil(() => !r.running, 3000);
  assert.equal(store.getWorkspaceJob('web/site/ok?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/native/ok?level=all').state, 'done');
  let ops = rawOps().filter((x) => x.kind === 'complete');
  assert.deepEqual(ops.map((x) => x.task), ['web/site/ok?level=all']);
  assert.equal(ops[0].payload.state, 'done');
  assert.equal(ops[0].payload.progress.finished, 1);
  assert.ok(ops[0].payload.finishAt > 0);

  store.db.exec('DELETE FROM workspace_ops; DELETE FROM workspace_jobs');
  store.addWorkspaceJob({ task: 'web/site/fail?level=all', bookKey: 'web:site/fail', kind: 'web', state: 'pending', origin: 'site', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/native/fail?level=all', bookKey: 'web:native/fail', kind: 'web', state: 'pending', origin: 'daemon', sortOrder: 2 });
  await r.start(0);
  await waitUntil(() => !r.running, 3000);
  ops = rawOps().filter((x) => x.kind === 'complete');
  assert.deepEqual(ops.map((x) => x.task), ['web/site/fail?level=all']);
  assert.equal(ops[0].payload.state, 'failed');
  assert.equal(ops[0].payload.finishAt, 0);
});

console.log('== 领取：外部书锁等待 / 多连接原子领取 ==');
await t('外部活锁：不领取并 waitingLock；释放后 addTasks 立即唤醒执行', async () => {
  clearWs();
  const holder = `daemon:${process.pid}:translate:external`;
  assert.equal(store.acquireLock('web:lock/book', holder), true);
  let started = 0;
  let releaseHold;
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  const r = makeRunner({
    async runBook() {
      started += 1;
      await hold;
      return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1 } };
    },
  });
  r.setConfig({ autoImport: true, secondaryWorkerId: '' });
  store.addWorkspaceJob({ task: 'web/lock/book?level=all', bookKey: 'web:lock/book', kind: 'web', state: 'pending', origin: 'daemon', sortOrder: 1 });
  await r.start(0);
  assert.equal(await waitUntil(() => r.state().lanes[0].waitingLock === true, 1000), true, '应进入 waitingLock');
  assert.equal(started, 0);
  assert.equal(store.getWorkspaceJob('web/lock/book?level=all').state, 'pending');

  store.releaseLock('web:lock/book', holder);
  r.addTasks(['web/lock/wake?level=all']);
  assert.equal(await waitUntil(() => started > 0, 2000), true, '释放锁后应被唤醒');
  assert.equal(r.state().lanes[0].waitingLock, false);
  releaseHold();
  await waitUntil(() => !r.running, 3000);
  assert.equal(store.getWorkspaceJob('web/lock/book?level=all').state, 'done');
});

await t('两个 Store 连接：同一行只有第一个 claim 成功', () => {
  clearWs();
  store.addWorkspaceJob({ task: 'web/claim/one?level=all', bookKey: 'web:claim/one', kind: 'web', state: 'pending', origin: 'daemon', sortOrder: 1 });
  const other = new Store(path.join(dir, 'locks.db'));
  try {
    assert.equal(store.claimWorkspaceJob('web/claim/one?level=all'), true);
    assert.equal(other.claimWorkspaceJob('web/claim/one?level=all'), false);
    assert.equal(store.getWorkspaceJob('web/claim/one?level=all').state, 'running');
  } finally {
    other.close();
  }
});

console.log('== 快照墓碑 origin 守卫 + 墓碑清理 ==');
await t('墓碑 origin 守卫：mock/回环/他站快照不打墓碑；站点快照照旧（空 origin 保持旧行为）', () => {
  clearWs();
  store.setConfig('origin', '');
  // 1) mock origin（昨天 7331 生产事故的形态）：可读、0 jobs —— 绝不能把 site 行打成 ignored
  makeTask('web/g/site-a?level=all', { origin: 'site', bookKey: 'web:g/site-a', sortOrder: 1 });
  let r = runner.importSnapshot({ readable: true, origin: 'http://127.0.0.1:8788', jobs: [], records: [] });
  assert.equal(r.tombstoned, 0, JSON.stringify(r));
  assert.equal(r.tombstoneSkipped, true, '结果里标明跳过原因');
  assert.equal(store.getWorkspaceJob('web/g/site-a?level=all').state, 'pending', 'mock 快照不墓碑');
  // 2) localhost 同样被拒
  r = runner.importSnapshot({ readable: true, origin: 'http://localhost:8790', jobs: [], records: [] });
  assert.equal(r.tombstoneSkipped, true, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob('web/g/site-a?level=all').state, 'pending');
  // 3) 用户界面上可见的 site origin（默认站点的镜像域）不碰墓碑
  r = runner.importSnapshot({ readable: true, origin: 'https://mirror.example.com', jobs: [], records: [] });
  assert.equal(r.tombstoneSkipped, true, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob('web/g/site-a?level=all').state, 'pending');
  // 4) 站点 origin：正常墓碑
  r = runner.importSnapshot({ readable: true, origin: 'https://n.novelia.cc', jobs: [], records: [] });
  assert.equal(r.tombstoned, 1, JSON.stringify(r));
  assert.notEqual(r.tombstoneSkipped, true);
  const row = store.getWorkspaceJob('web/g/site-a?level=all');
  assert.equal(row.state, 'ignored');
  assert.ok(row.error.includes('同步墓碑'), row.error);
  // 5) 配置 origin 指向站点时按配置匹配；空 origin 保持旧行为（放行）
  store.setConfig('origin', 'https://n.novelia.cc');
  assert.equal(typeof runner.importSnapshot({ readable: true, jobs: [], records: [] }).tombstoneSkipped, 'undefined', '空 origin 走旧行为');
  store.setConfig('origin', '');
  clearWs();
});
await t('reviveTombstones：恢复墓碑行；带待写回 op 的行保留；daemon 原生行不动', () => {
  clearWs();
  const tomb1 = 'web/g/r1?level=all';
  const tomb2 = 'web/g/r2?level=all';
  const other = 'web/g/keep?level=all';
  makeTask(tomb1, { origin: 'site', bookKey: 'web:g/r1', sortOrder: 1, progress: { finished: 1, total: 3, phase: 'site' } });
  makeTask(tomb2, { origin: 'site', bookKey: 'web:g/r2', sortOrder: 2 });
  makeTask(other, { origin: 'site', bookKey: 'web:g/keep', state: 'ignored', error: '不可执行：本地书', sortOrder: 3 });
  // 先按旧行为把待处理行墓碑掉，再给其中一个直接挂一条待写回 op（模拟浏览器离线时队列里已有的 op）
  const tombResult = runner.importSnapshot({ readable: true, jobs: [], records: [] });
  assert.equal(tombResult.tombstoned, 2, JSON.stringify(tombResult));
  store.addWorkspaceOp('retry', tomb2, { description: '', top: false });
  const r = runner.reviveTombstones();
  assert.equal(r.revived, 1, JSON.stringify(r));
  assert.equal(r.kept, 2, JSON.stringify(r));
  const row = store.getWorkspaceJob(tomb1);
  assert.equal(row.state, 'pending', '墓碑行恢复待处理');
  assert.equal(row.error, '');
  assert.equal(row.progress.finished, 1, '进度保留');
  assert.equal(row.progress.total, 3);
  assert.equal(row.finishedAt, 0);
  assert.equal(store.getWorkspaceJob(tomb2).state, 'ignored', '有待写回 op 的行保留（避免与写回打架）');
  assert.equal(store.getWorkspaceJob(other).state, 'ignored', '非墓碑原因的 ignored 不动');
  // daemon 原生行即使带同样 error 文案也不恢复（tomb2 仍被 op 挡着、other 非墓碑原因 → kept=2）
  const native = 'web/g/native?level=all';
  runner.addTasks([native], { source: 'console' });
  store.updateWorkspaceJob(native, { state: 'ignored', error: TOMBSTONE_MARKER });
  const r2 = runner.reviveTombstones();
  assert.equal(r2.revived, 0, JSON.stringify(r2));
  assert.equal(r2.kept, 2, JSON.stringify(r2));
  assert.equal(store.getWorkspaceJob(native).state, 'ignored', '原生行不在恢复范围');
  // ack 掉 op 后第二次就能恢复
  const claim = runner.claimOps('claim-revive');
  runner.ackOps('claim-revive', claim.map((x) => ({ id: x.id, ok: true })));
  const r3 = runner.reviveTombstones();
  assert.equal(r3.revived, 1, JSON.stringify(r3));
  assert.equal(store.getWorkspaceJob(tomb2).state, 'pending', '写回 op 确认后可恢复');
  // done 行永不恢复
  makeTask('web/g/done?level=all', { origin: 'site', bookKey: 'web:g/done', state: 'done', sortOrder: 4, progress: { finished: 2, total: 2 } });
  const r4 = runner.reviveTombstones();
  assert.equal(r4.revived, 0, JSON.stringify(r4));
  assert.equal(store.getWorkspaceJob('web/g/done?level=all').state, 'done');
  assert.equal(runner.tombstoneCount(), 0);
  clearWs();
});

console.log('== 模式化导入：补抓新任务（additive）/ 完成同步·双向（doneSync）==');
await t('补抓 additive：只补队列里没有的任务/记录；已有行原样；不打墓碑、不重排；标记一次性消费', () => {
  clearWs();
  store.setConfig('origin', '');
  makeTask('web/m/a?level=all', { origin: 'site', bookKey: 'web:m/a', sortOrder: 1, siteProgress: { finished: 1, total: 5 }, progress: { finished: 1, total: 5, phase: 'run' } });
  makeTask('web/m/d?level=all', { origin: 'site', bookKey: 'web:m/d', sortOrder: 3 });
  runner.addTasks(['web/m/n?level=all'], { source: 'console' });
  store.setConfig('workspaceModesOnce', { additive: Date.now() });
  const r = runner.importSnapshot({
    readable: true, origin: 'https://n.novelia.cc',
    jobs: [
      { task: 'web/m/a?level=all', description: 'A 站点改名了', createAt: 1, finishAt: 0, progress: { finished: 4, total: 5 } },
      { task: 'web/m/c?level=all', description: 'C 新任务', createAt: 9, progress: { finished: 0, total: 7 } },
    ],
    records: [
      { task: 'web/m/e?level=all', description: 'E 完成记录', createAt: 2, finishAt: 3, progress: { finished: 2, total: 2 } },
      { task: 'web/m/f?level=all', description: 'F 未完成记录', createAt: 4, finishAt: 0, progress: { finished: 1, total: 9 } },
    ],
  });
  assert.equal(r.additive, true, JSON.stringify(r));
  assert.equal(r.imported, 1, JSON.stringify(r));
  assert.equal(r.records, 2, JSON.stringify(r));
  assert.equal(r.skippedExisting, 1, JSON.stringify(r));
  assert.equal(r.tombstoned, 0, JSON.stringify(r));
  assert.equal(r.updated, 0, JSON.stringify(r));
  // 已有行 A 原样：状态/本地进度/站点进度/描述/顺序都没被快照覆盖
  const a = store.getWorkspaceJob('web/m/a?level=all');
  assert.equal(a.state, 'pending');
  assert.notEqual(a.description, 'A 站点改名了', '已有行的描述不被快照覆盖');
  assert.equal(a.progress.finished, 1);
  assert.equal(a.siteProgress.total, 5);
  assert.equal(a.siteProgress.finished, 1);
  assert.equal(a.sortOrder, 1);
  // 新任务 C 补进队列（追加在后面）、缺席任务的行 D 不打墓碑
  const c = store.getWorkspaceJob('web/m/c?level=all');
  assert.equal(c.state, 'pending');
  assert.ok(c.sortOrder > 3, JSON.stringify(c));
  const d = store.getWorkspaceJob('web/m/d?level=all');
  assert.equal(d.state, 'pending', '缺席任务不打墓碑');
  // 未见记录照补：E done、F failed（daemon 原生行不受影响）
  assert.equal(store.getWorkspaceJob('web/m/e?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/m/f?level=all').state, 'failed');
  assert.equal(store.getWorkspaceJob('web/m/n?level=all').origin, 'daemon');
  // 一次性：标记已消费；lastImport 带模式标志
  assert.deepEqual(store.getConfig('workspaceModesOnce'), {}, JSON.stringify(store.getConfig('workspaceModesOnce')));
  const li = store.getConfig('workspaceLastImport');
  assert.equal(li.additive, true, JSON.stringify(li));
  assert.notEqual(li.doneSync, true, JSON.stringify(li));
  store.setConfig('origin', '');
  clearWs();
});
await t('完成同步 doneSync：拉回站点已完成（pending/failed→done，jobs 与 records 双源）+ 全部 done 行重发 complete 写回', () => {
  clearWs();
  store.setConfig('origin', '');
  const base = (task) => ({ origin: 'site', bookKey: 'web:s/' + task.split('/')[2].split('?')[0] });
  makeTask('web/s/p?level=all', { ...base('web/s/p?level=all'), sortOrder: 1, progress: { finished: 2, total: 6 } });
  makeTask('web/s/f?level=all', { ...base('web/s/f?level=all'), state: 'failed', sortOrder: 2, error: '失败 1 章', progress: { finished: 1, total: 6, error: 1 } });
  makeTask('web/s/d?level=all', { ...base('web/s/d?level=all'), state: 'done', sortOrder: 3, finishedAt: 77, progress: { finished: 5, total: 5 } });
  makeTask('web/s/r?level=all', { ...base('web/s/r?level=all'), state: 'running', sortOrder: 4 });
  makeTask('web/s/g?level=all', { ...base('web/s/g?level=all'), sortOrder: 5, progress: { finished: 1, total: 4 } });
  makeTask('web/s/m?level=all', { ...base('web/s/m?level=all'), sortOrder: 6 }); // 快照缺席 → 不墓碑
  store.setConfig('workspaceModesOnce', { doneSync: Date.now() });
  const r = runner.importSnapshot({
    readable: true, origin: 'https://n.novelia.cc',
    jobs: [
      { task: 'web/s/p?level=all', description: 'P', createAt: 1, finishAt: 42, progress: { finished: 6, total: 6 } },
      { task: 'web/s/f?level=all', description: 'F', createAt: 2, finishAt: 0, progress: { finished: 1, total: 6 } },
      { task: 'web/s/r?level=all', description: 'R', createAt: 3, finishAt: 0, progress: { finished: 0, total: 3 } },
      { task: 'web/s/d?level=all', description: 'D', createAt: 4, finishAt: 0, progress: { finished: 2, total: 5 } },
    ],
    records: [
      { task: 'web/s/g?level=all', description: 'G', createAt: 5, finishAt: 60, progress: { finished: 4, total: 4 } },
    ],
  });
  assert.equal(r.doneSync, true, JSON.stringify(r));
  assert.equal(r.additive, false, JSON.stringify(r));
  assert.equal(r.doneMarked, 2, JSON.stringify(r)); // P（jobs）+ G（records）
  assert.equal(r.skippedExisting, 3, JSON.stringify(r)); // F / R / D 原样跳过
  assert.equal(r.tombstoned, 0, JSON.stringify(r));
  assert.equal(r.completeResent, 3, JSON.stringify(r)); // 原 done 行 D + P + G（fromRecord 也重发，用户选定全量）
  const p = store.getWorkspaceJob('web/s/p?level=all');
  assert.equal(p.state, 'done');
  assert.equal(p.finishedAt, 42, JSON.stringify(p));
  assert.equal(p.progress.finished, 2, '本地进度保留（无本地进度时才用站点数）');
  assert.equal(p.sortOrder, 1, '不重排');
  assert.equal(store.getWorkspaceJob('web/s/g?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/s/g?level=all').progress.fromRecord, true);
  const f = store.getWorkspaceJob('web/s/f?level=all');
  assert.equal(f.state, 'failed', JSON.stringify(f));
  assert.equal(f.error, '失败 1 章');
  assert.equal(store.getWorkspaceJob('web/s/d?level=all').state, 'done');
  assert.equal(store.getWorkspaceJob('web/s/r?level=all').state, 'running', '运行中不动');
  assert.equal(store.getWorkspaceJob('web/s/m?level=all').state, 'pending', '缺席任务不打墓碑');
  const ops = rawOps();
  assert.equal(ops.filter((o) => o.kind === 'complete').length, 3, JSON.stringify(ops));
  // 标记已消费
  assert.deepEqual(store.getConfig('workspaceModesOnce'), {});
  store.setConfig('origin', '');
  clearWs();
});
await t('模式标记：可并用（同一份快照叠加两步）；过期回落正常导入；origin 不可信不消费', () => {
  clearWs();
  store.setConfig('origin', '');
  // 1) 两个标记并存：既有行站点已完成→done（doneSync），新任务补入（additive），缺席行不打墓碑
  makeTask('web/x/p?level=all', { origin: 'site', bookKey: 'web:x/p', sortOrder: 1 });
  makeTask('web/x/z?level=all', { origin: 'site', bookKey: 'web:x/z', sortOrder: 2 });
  store.setConfig('workspaceModesOnce', { additive: Date.now(), doneSync: Date.now() });
  let r = runner.importSnapshot({
    readable: true, origin: 'https://n.novelia.cc',
    jobs: [
      { task: 'web/x/p?level=all', description: 'P', createAt: 1, finishAt: 9, progress: { finished: 3, total: 3 } },
      { task: 'web/x/new?level=all', description: '新', createAt: 2, progress: { finished: 0, total: 4 } },
    ],
    records: [],
  });
  assert.equal(r.additive && r.doneSync, true, JSON.stringify(r));
  assert.equal(r.doneMarked, 1, JSON.stringify(r));
  assert.equal(r.imported, 1, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob('web/x/z?level=all').state, 'pending', '模式导入不墓碑');
  assert.deepEqual(store.getConfig('workspaceModesOnce'), {}, '双双消费');
  // 2) 过期标记 → 正常全量导入语义（缺席任务会打墓碑），且标记被顺手清掉
  store.setConfig('workspaceModesOnce', { additive: Date.now() - 16 * 60 * 1000 });
  r = runner.importSnapshot({ readable: true, origin: 'https://n.novelia.cc', jobs: [], records: [] });
  assert.equal(r.tombstoned, 2, JSON.stringify(r));
  assert.notEqual(r.additive, true, '过期标记不生效');
  assert.deepEqual(store.getConfig('workspaceModesOnce'), {}, '过期标记被清掉');
  // 3) mock origin：标记在但不可信 → 一条不补，标记保留（可信推送再来时生效）
  makeTask('web/x/k?level=all', { origin: 'site', bookKey: 'web:x/k', sortOrder: 1 });
  store.updateWorkspaceJob('web/x/k?level=all', { state: 'pending' });
  const flagAt = Date.now();
  store.setConfig('workspaceModesOnce', { additive: flagAt });
  r = runner.importSnapshot({ readable: true, origin: 'http://127.0.0.1:8788', jobs: [], records: [] });
  assert.equal(r.originSkipped, true, JSON.stringify(r));
  assert.notEqual(r.additive, true, JSON.stringify(r));
  assert.deepEqual(store.getConfig('workspaceModesOnce'), { additive: flagAt }, JSON.stringify(store.getConfig('workspaceModesOnce')));
  // 之后可信 origin 的快照消费标记
  r = runner.importSnapshot({ readable: true, origin: 'https://n.novelia.cc', jobs: [], records: [] });
  assert.deepEqual(store.getConfig('workspaceModesOnce'), {}, JSON.stringify(store.getConfig('workspaceModesOnce')));
  store.setConfig('origin', '');
  clearWs();
});

await t('空快照守卫：auto=true 且全空（含 workersCount=0）时不墓碑现存站点任务；手动(auto=false)照旧墓碑', () => {
  clearWs();
  store.setConfig('origin', '');
  const task = 'web/g/keep-alive?level=all';
  makeTask(task, { origin: 'site', bookKey: 'web:g/keep-alive', sortOrder: 1 });
  let r = runner.importSnapshot({
    origin: 'https://n.novelia.cc',
    auto: true,
    readable: true,
    workersCount: 0,
    jobs: [],
    records: [],
  });
  assert.equal(r.tombstoneSkipped, true, JSON.stringify(r));
  assert.equal(r.tombstoned, 0, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob(task).state, 'pending', '新浏览器自动空快照绝不能清空待办');

  // 若携带 workersCount > 0，说明是站点工作区正常清空而非全新浏览器
  r = runner.importSnapshot({
    origin: 'https://n.novelia.cc',
    auto: true,
    readable: true,
    workersCount: 1,
    jobs: [],
    records: [],
  });
  assert.equal(r.tombstoned, 1, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob(task).state, 'ignored');

  // auto=false（手动同步）即使 workersCount=0 也允许墓碑
  store.updateWorkspaceJob(task, { state: 'pending', error: '' });
  r = runner.importSnapshot({
    origin: 'https://n.novelia.cc',
    auto: false,
    readable: true,
    workersCount: 0,
    jobs: [],
    records: [],
  });
  assert.equal(r.tombstoned, 1, JSON.stringify(r));
  assert.equal(store.getWorkspaceJob(task).state, 'ignored');
  clearWs();
});

console.log('== 未完成即停止：不得标 done（内存超限等提前停止） ==');
for (const failed of [0,1]) await t(`内存提前停止，已有 ${failed} 章失败时仅停该端点，后续任务保持 pending`, async () => {
  clearWs();
  const pipeline = {
    async runBook() {
      return { stats: { uploaded: 1, skipped: 0, failed, targets: 3 + failed, requests: 4, aborted: false, stopped: 'memory', complete: false, chaptersDone: 1 + failed } };
    },
  };
  const r = makeRunner(pipeline);
  store.addWorkspaceJob({ task: 'web/mem/1?level=all', description: 'A', bookKey: 'web:mem/1', state: 'pending', sortOrder: 1, origin: 'daemon' });
  store.addWorkspaceJob({ task: 'web/mem/2?level=all', description: 'B', bookKey: 'web:mem/2', state: 'pending', sortOrder: 2, origin: 'daemon' });
  r.start(0);
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 3000), true, '未停止');
  const row = store.getWorkspaceJob('web/mem/1?level=all');
  assert.equal(row.state, 'failed');
  assert.ok(row.error.includes('内存'), row.error);
  if (failed) assert.match(row.progress.message, /失败 1/);
  assert.equal(row.progress.phase, 'failed');
  assert.equal(row.progress.finished, 1);
  assert.equal(row.progress.total, 3 + failed);
  assert.equal(row.progress.error, 1);
  assert.equal(store.getWorkspaceJob('web/mem/2?level=all').state, 'pending', '内存停止后不继续领取下一个任务');
  assert.equal(r.state().lanes[0].running, false);
  assert.equal(r.state().lanes[0].userPaused, false, '不标用户暂停（重试/手动开始仍可用）');
  clearWs();
});
await t('已有章节失败再超内存只停所在通道，另一条在途任务仍可完成', async () => {
  clearWs();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const r = new WorkspaceRunner({ store, log: quiet, pipeline: { async runBook(key, ctx) {
    if (key === 'web:mem/a') return { stats: { failed: 1, uploaded: 1, targets: 4, complete: false, stopped: 'memory' } };
    await wait;
    return { stats: { aborted: ctx.signal.aborted, complete: true, targets: 1, uploaded: 1, failed: 0 } };
  } } });
  r.setConfig({ secondaryWorkerId: 'B' });
  const tasks = ['a','b'].map(id => `web/mem/${id}?level=all`);
  tasks.forEach((task, i) => store.addWorkspaceJob({ task, bookKey: `web:mem/${'ab'[i]}`, sortOrder: i + 1, origin: 'daemon' }));
  r.start();
  try {
    assert.ok(await waitUntil(() => !r.lanes[0].running && r.lanes[1].running));
    assert.deepEqual(tasks.map(task => store.getWorkspaceJobMeta(task).state), ['failed','running']);
    assert.equal(r.state().lanes[0].userPaused, false);
    assert.equal(r.state().lanes[0].stopAfterBook, false);
  } finally { release(); await waitUntil(() => !r.running); }
  assert.equal(store.getWorkspaceJobMeta(tasks[1]).state, 'done');
  clearWs();
});
await t('生产重排零写回，旧操作仅退役一次，载荷保留且不可领取', () => {
  clearWs();
  const prod = new WorkspaceRunner({ store, pipeline: {}, log: quiet });
  const tasks = ['web/mix/1','web/mix/2','web/mix/3'];
  tasks.forEach((task, i) => store.addWorkspaceJob({ task, state: i === 1 ? 'running' : 'pending', origin: i ? 'site' : 'daemon', sortOrder: i }));
  for (let i = 0; i < 10; i++) assert.equal(prod.reorder(tasks.slice().reverse()).tasks[1], tasks[1]);
  assert.equal(store.workspaceOpsStatus().pending, 0);
  for (const state of ['pending','inflight','failed']) {
    const id = store.addWorkspaceOp('retry', tasks[2], { state });
    store.db.prepare('UPDATE workspace_ops SET state=? WHERE id=?').run(state, id);
  }
  assert.equal(store.retireWorkspaceOps(), 3);
  assert.equal(store.retireWorkspaceOps(), 0);
  assert.equal(store.retryFailedWorkspaceOps(), 0);
  assert.equal(store.claimWorkspaceOps('retired').length, 0);
  assert.equal(store.workspaceOpTasks().size, 0);
  for (const row of store.db.prepare('SELECT * FROM workspace_ops').all()) {
    assert.equal(row.state, 'retired');
    assert.equal(row.previousState, JSON.parse(row.payloadJson).state);
  }
  clearWs();
});
await t('非内存的提前停止（complete=false）同样标 failed，不自动停端点', async () => {
  clearWs();
  let n = 0;
  const pipeline = {
    async runBook() {
      n += 1;
      return { stats: { uploaded: 0, skipped: 1, failed: 0, targets: 2, stopped: 'unknown-stop', complete: false, aborted: false } };
    },
  };
  const r = makeRunner(pipeline);
  store.addWorkspaceJob({ task: 'web/inc/1?level=all', description: 'A', bookKey: 'web:inc/1', state: 'pending', sortOrder: 1, origin: 'daemon' });
  store.addWorkspaceJob({ task: 'web/inc/2?level=all', description: 'B', bookKey: 'web:inc/2', state: 'pending', sortOrder: 2, origin: 'daemon' });
  r.start(0);
  assert.equal(await waitUntil(() => !r.running && !r.state().stopping, 3000), true, '未停止');
  const a = store.getWorkspaceJob('web/inc/1?level=all');
  assert.equal(a.state, 'failed');
  assert.ok(a.error.includes('1/2'), a.error);
  const b = store.getWorkspaceJob('web/inc/2?level=all');
  assert.equal(b.state, 'failed', '端点未停，继续处理下一个（同样不完整 → failed）');
  assert.equal(n, 2);
  clearWs();
});
await t('历史误报完成一次性修正：total>0 且 finished<total 的 done → failed；完整完成/total=0 保留', () => {
  const mdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-ws-mig-'));
  const ms = new Store(path.join(mdir, 'm.db'));
  try {
    ms.addWorkspaceJob({ task: 'web/mig/partial?level=all', bookKey: 'web:mig/partial', state: 'done', finishedAt: 123, progress: { finished: 14, total: 18, phase: 'done', uploaded: 14 }, origin: 'daemon', sortOrder: 1 });
    ms.addWorkspaceJob({ task: 'web/mig/full?level=all', bookKey: 'web:mig/full', state: 'done', finishedAt: 123, progress: { finished: 3, total: 3, phase: 'done' }, origin: 'daemon', sortOrder: 2 });
    ms.addWorkspaceJob({ task: 'web/mig/zero?level=all', bookKey: 'web:mig/zero', state: 'done', finishedAt: 123, progress: { finished: 0, total: 0, phase: 'done' }, origin: 'daemon', sortOrder: 3 });
    ms.addWorkspaceJob({ task: 'web/mig/none?level=all', bookKey: 'web:mig/none', state: 'done', finishedAt: 123, origin: 'daemon', sortOrder: 4 });
    let logged = 0;
    new WorkspaceRunner({
      store: ms,
      pipeline: { async runBook() { return { stats: {} }; } },
      log: { log(m) { if (String(m).includes('修正历史误报完成')) logged += 1; }, error() { } },
    });
    const partial = ms.getWorkspaceJob('web/mig/partial?level=all');
    assert.equal(partial.state, 'failed');
    assert.equal(partial.finishedAt, 0);
    assert.ok(partial.error.includes('历史误报完成') && partial.error.includes('14/18'), partial.error);
    assert.equal(partial.progress.phase, 'failed');
    assert.equal(partial.progress.finished, 14);
    assert.equal(partial.progress.total, 18);
    assert.equal(ms.getWorkspaceJob('web/mig/full?level=all').state, 'done');
    assert.equal(ms.getWorkspaceJob('web/mig/zero?level=all').state, 'done');
    assert.equal(ms.getWorkspaceJob('web/mig/none?level=all').state, 'done');
    assert.equal(logged, 1);
    assert.equal(ms.getConfig('workspaceIncompleteDoneMigrated').fixed, 1);
    // 一次性：后续新增的同类形态不再被启动修正（新代码也不会再产生）
    ms.addWorkspaceJob({ task: 'web/mig/late?level=all', bookKey: 'web:mig/late', state: 'done', finishedAt: 1, progress: { finished: 1, total: 2, phase: 'done' }, origin: 'daemon', sortOrder: 5 });
    new WorkspaceRunner({ store: ms, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
    assert.equal(ms.getWorkspaceJob('web/mig/late?level=all').state, 'done');
  } finally {
    ms.close();
    fs.rmSync(mdir, { recursive: true, force: true });
  }
});

console.log('== /workspace 瘦身：logCount / logs 模式 / compact ==');
await t('logCount：add/update 维护、meta 查询不解析 logJson、旧库迁移回填', () => {
  clearWs();
  store.addWorkspaceJob({
    task: 'web/logc/a?level=all', bookKey: 'web:logc/a', state: 'pending', sortOrder: 1,
    logs: [{ at: 1, msg: 'a' }, { at: 2, msg: 'b' }],
  });
  let metaRow = store.listWorkspaceJobsMeta().find((x) => x.task === 'web/logc/a?level=all');
  assert.equal(metaRow.logCount, 2);
  assert.deepEqual(metaRow.logs, []);
  assert.equal(store.getWorkspaceJob('web/logc/a?level=all').logCount, 2);
  store.updateWorkspaceJob('web/logc/a?level=all', { logs: [{ at: 3, msg: 'c' }] });
  metaRow = store.listWorkspaceJobsMeta().find((x) => x.task === 'web/logc/a?level=all');
  assert.equal(metaRow.logCount, 1);
  store.updateWorkspaceJob('web/logc/a?level=all', { logs: Array.from({ length: 1005 }, (_, i) => ({ at: i, msg: 'm' + i })) });
  metaRow = store.listWorkspaceJobsMeta().find((x) => x.task === 'web/logc/a?level=all');
  assert.equal(metaRow.logCount, 1000, '按落库上限 1000 条计');
  assert.equal(store.getWorkspaceJob('web/logc/a?level=all').logs.length, 1000);
  clearWs();
  // 旧库（无 logCount 列）启动时补列并一次性回填历史行
  const ldir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-ws-logc-'));
  const lpath = path.join(ldir, 'old.db');
  try {
    const raw = new DatabaseSync(lpath);
    raw.exec(`CREATE TABLE workspace_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT UNIQUE NOT NULL, description TEXT DEFAULT '',
      bookKey TEXT DEFAULT '', kind TEXT DEFAULT '', volumeId TEXT DEFAULT '', level TEXT DEFAULT '',
      startIndex INTEGER DEFAULT 0, endIndex INTEGER DEFAULT 65535, origin TEXT DEFAULT 'site',
      state TEXT DEFAULT 'pending', progressJson TEXT DEFAULT '', siteProgressJson TEXT DEFAULT '',
      siteCreateAt INTEGER DEFAULT 0, siteFinishAt INTEGER DEFAULT 0, currentChapter TEXT DEFAULT '',
      error TEXT DEFAULT '', logJson TEXT DEFAULT '', sortOrder INTEGER DEFAULT 0,
      createdAt INTEGER, updatedAt INTEGER, startedAt INTEGER DEFAULT 0, finishedAt INTEGER DEFAULT 0
    )`);
    const ins = raw.prepare('INSERT INTO workspace_jobs(task, state, logJson, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?)');
    ins.run('web/old/a?level=all', 'done', JSON.stringify([{ at: 1, msg: 'x' }, { at: 2, msg: 'y' }, { at: 3, msg: 'z' }]), 1, 1);
    ins.run('web/old/b?level=all', 'pending', '', 2, 2);
    raw.close();
    const old = new Store(lpath);
    try {
      const rows = old.listWorkspaceJobsMeta();
      assert.equal(rows.find((x) => x.task === 'web/old/a?level=all').logCount, 3);
      assert.deepEqual(rows.find((x) => x.task === 'web/old/a?level=all').logs, []);
      assert.equal(rows.find((x) => x.task === 'web/old/b?level=all').logCount, 0);
      assert.equal(old.getWorkspaceJob('web/old/a?level=all').logs.length, 3);
      // 旧日志已搬到磁盘 NDJSON，logJson 清空，记录迁移统计
      assert.deepEqual(old.lastLogMigration, { rows: 1, logs: 3 });
      assert.equal(old.logDir, workspaceLogDirFor(lpath));
      const rawRead = new DatabaseSync(lpath);
      let rawRow;
      try {
        rawRow = rawRead.prepare('SELECT logJson, logCount FROM workspace_jobs WHERE task = ?').get('web/old/a?level=all');
      } finally { rawRead.close(); }
      assert.equal(rawRow.logJson, '', '迁移后 SQLite 不再保存日志正文');
      assert.equal(rawRow.logCount, 3);
      const logFile = old.workspaceLogPath('web/old/a?level=all');
      assert.ok(fs.existsSync(logFile), '应写出 NDJSON 日志文件');
      assert.equal(fs.readFileSync(logFile, 'utf8').trim().split('\n').length, 3);
      assert.equal(old.readWorkspaceLogs('web/old/a?level=all').count, 3);
    } finally { old.close(); }
    // 再次启动不重复迁移
    const again = new Store(lpath);
    try {
      assert.equal(again.lastLogMigration.rows, 0);
      assert.equal(again.getWorkspaceJob('web/old/a?level=all').logs.length, 3);
    } finally { again.close(); }
  } finally {
    fs.rmSync(ldir, { recursive: true, force: true });
  }
});
await t('state：默认仅活动通道任务带日志；tail/none/compact 语义', () => {
  clearWs();
  const sr = new WorkspaceRunner({ store, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
  const logs = Array.from({ length: 130 }, (_, i) => ({ at: 1000 + i, level: 'info', scope: 'run', msg: 'L' + (i + 1) }));
  store.addWorkspaceJob({ task: 'web/state/a?level=all', bookKey: 'web:state/a', state: 'done', logs, origin: 'daemon', sortOrder: 1 });
  store.addWorkspaceJob({ task: 'web/state/b?level=all', bookKey: 'web:state/b', state: 'pending', logs: logs.slice(0, 5), origin: 'daemon', sortOrder: 2 });
  store.setConfig('workspaceSnapshot', { at: 1, origin: 'https://n.novelia.cc', jobs: [{ task: 'web/state/a?level=all' }], records: [] });
  store.setConfig('workspaceLastImport', { at: 1, imported: 1 });
  store.addWorkspaceOp('retry', 'web/state/a?level=all');

  const def = sr.state();
  const defA = def.queue.find((x) => x.task === 'web/state/a?level=all');
  assert.equal(defA.logCount, 130);
  assert.deepEqual(defA.logs, []);
  assert.equal(def.siteJobs.length, 1);
  assert.ok(def.snapshot && def.snapshot.records === 0);
  assert.equal(def.lastImport.imported, 1);
  assert.equal(def.ops.pending, 1);

  sr.lanes[0].currentTask = 'web/state/a?level=all';
  try {
    const act = sr.state();
    const actA = act.queue.find((x) => x.task === 'web/state/a?level=all');
    assert.equal(actA.logCount, 130);
    assert.equal(actA.logs.length, 120);
    assert.equal(actA.logs[119].msg, 'L130');
    const none = sr.state({ logs: 'none' });
    const noneA = none.queue.find((x) => x.task === 'web/state/a?level=all');
    assert.equal(noneA.logCount, 130);
    assert.deepEqual(noneA.logs, []);
  } finally {
    sr.lanes[0].currentTask = '';
  }

  const tail = sr.state({ logs: 'tail' });
  const tailB = tail.queue.find((x) => x.task === 'web/state/b?level=all');
  assert.equal(tailB.logCount, 5);
  assert.equal(tailB.logs.length, 5);
  assert.equal(tail.queue.find((x) => x.task === 'web/state/a?level=all').logs.length, 120);

  const slim = sr.state({ logs: 'active', compact: true });
  assert.deepEqual(slim.siteJobs, []);
  assert.deepEqual(slim.siteRecords, []);
  assert.equal(slim.snapshot, null);
  assert.equal(slim.lastImport, null);
  assert.deepEqual(slim.ops, { pending: 0, inflight: 0, failed: 0, lastError: '' });
  assert.equal(slim.tombstones, 0);
  assert.equal(slim.queue.length, 2);
  assert.equal(slim.queue.find((x) => x.task === 'web/state/a?level=all').logCount, 130);
  assert.equal(slim.stats.done, 1);
  assert.equal(slim.stats.pending, 1);

  store.updateWorkspaceJob('web/state/a?level=all', { state: 'ignored', error: TOMBSTONE_MARKER });
  assert.equal(sr.tombstoneCount(), 0, 'daemon 原生行不算同步墓碑');
  store.updateWorkspaceJob('web/state/a?level=all', { origin: 'site' });
  assert.equal(sr.tombstoneCount(), 1);
  clearWs();
});

console.log('== 工作区日志磁盘化 / 追加写 / 清理 ==');
const dlogRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-ws-dlog-'));
const dstore = new Store(path.join(dlogRoot, 'disk.db'));
await t('同名不同扩展与双内存库，任务和 UI 清理互不影响', () => {
  const stores = ['project.db','project.sqlite','project.sqlite3',':memory:',':memory:'].map(name => new Store(name === ':memory:' ? name : path.join(dlogRoot, name)));
  try {
    const task = 'web/shared/task';
    for (const [i, s] of stores.entries()) {
      if (i === 2) continue;
      s.addWorkspaceJob({ task, logs: [{ i }] });
      s.appendUiLogs([{ i }]);
    }
    stores[2].pruneWorkspaceLogs(); stores[2].clearUiLogs();
    stores[1].deleteWorkspaceJob(task); stores[1].clearUiLogs();
    for (const i of [0,3,4]) {
      assert.deepEqual(stores[i].getWorkspaceJob(task).logs, [{ i }]);
      assert.equal(stores[i].readUiLogs().logs[0].i, i);
      assert.equal(path.dirname(stores[i].logDir), path.dirname(stores[i].uiLogDir));
    }
  } finally { for (const s of stores) s.close(); }
  assert.ok(!fs.existsSync(path.dirname(stores[3].logDir)));
});
await t('旧磁盘目录唯一归属可重复迁移，歧义保留旧计数和原件', () => {
  for (const ambiguous of [false,true]) {
    const stem = ambiguous ? 'ambiguous' : 'unique';
    const db = path.join(dlogRoot, stem + '.db');
    const task = 'web/legacy/a';
    let s = new Store(db);
    s.addWorkspaceJob({ task, logs: [{ msg: '旧' }] });
    const file = s.workspaceLogPath(task);
    s.close();
    const legacy = path.join(dlogRoot, 'logs', stem, 'workspace');
    fs.mkdirSync(legacy, { recursive: true });
    const old = path.join(legacy, path.basename(file));
    if (old !== file) fs.renameSync(file, old);
    if (ambiguous) new Store(path.join(dlogRoot, stem + '.sqlite')).close();
    for (let i = 0; i < 2; i++) {
      s = new Store(db);
      try {
        assert.notEqual(s.logDir, legacy);
        s.pruneWorkspaceLogs();
        assert.equal(s.getWorkspaceJobMeta(task).logCount, 1);
        assert.equal(s.getWorkspaceJob(task).logs.length, ambiguous ? 0 : 1);
        assert.ok(fs.existsSync(old));
      } finally { s.close(); }
    }
  }
});
await t('迁移在文件改名后中断，重启补计数但不覆盖新增内容', () => {
  const db = path.join(dlogRoot, 'interrupted.db');
  const task = 'web/interrupt/1';
  const first = new Store(db);
  const dest = first.workspaceLogPath(task);
  const legacy = path.join(dlogRoot, 'logs', 'interrupted', 'workspace');
  fs.mkdirSync(legacy, { recursive: true });
  const src = path.join(legacy, path.basename(dest));
  try {
    first.addWorkspaceJob({ task, logs: [{ i: 1 }] });
    fs.copyFileSync(dest, src);
    first.appendWorkspaceLogs(task, [{ i: 2 }]);
    first.setWorkspaceLogCount(task, 0);
  } finally { first.close(); }
  for (let i = 0; i < 2; i++) {
    const reopened = new Store(db);
    try {
      assert.equal(reopened.getWorkspaceJobMeta(task).logCount, 2);
      assert.deepEqual(reopened.getWorkspaceJob(task).logs, [{ i: 1 }, { i: 2 }]);
      assert.equal(fs.readFileSync(src, 'utf8'), '{"i":1}\n');
    } finally { reopened.close(); }
  }
});
await t('旧 logJson 迁移写临时文件失败仍能重试，冲突时保留两份证据', () => {
  const db = path.join(dlogRoot, 'inline.db');
  const first = new Store(db);
  const task = 'web/inline/a', conflict = 'web/inline/b';
  const file = first.workspaceLogPath(task), other = first.workspaceLogPath(conflict);
  const raw = JSON.stringify([{ msg: '旧甲' }, { msg: '旧乙' }]);
  try {
    first.addWorkspaceJob({ task });
    first.addWorkspaceJob({ task: conflict, logs: [{ msg: '新' }] });
    first.db.prepare('UPDATE workspace_jobs SET logJson=?').run(raw);
  } finally { first.close(); }
  const rename = fs.renameSync;
  try {
    fs.renameSync = (src, dest) => { if (dest === file) throw Error('模拟中断'); return rename(src, dest); };
    assert.throws(() => new Store(db).close(), /模拟中断/);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.renameSync = rename; }
  const reopened = new Store(db);
  try {
    assert.deepEqual(reopened.getWorkspaceJob(task).logs, JSON.parse(raw));
    assert.deepEqual(reopened.getWorkspaceJob(conflict).logs, [{ msg: '新' }]);
    assert.match(reopened.logMigrationWarning, /冲突/);
    const backup = fs.readdirSync(reopened.logDir).find(n => n.startsWith(path.basename(other) + '.legacy-'));
    assert.equal(fs.readFileSync(path.join(reopened.logDir, backup), 'utf8'), raw);
    assert.ok(!fs.readdirSync(reopened.logDir).some(n => n.endsWith('.tmp')));
  } finally { reopened.close(); }
});
await t('UI 日志追加递增总数，外部改写后重计一次，后续只读尾块', () => {
  const s = new Store(':memory:');
  const read = fs.readSync;
  try {
    s.appendUiLogs([{ msg: '开始' }]);
    const file = path.join(s.uiLogDir, s.uiLogFiles()[0].name);
    const prefix = '{"i":1}\n'.repeat(100000);
    fs.writeFileSync(file, prefix);
    let bytes = 0;
    fs.readSync = (...args) => { const n = read(...args); bytes += n; return n; };
    assert.equal(s.readUiLogs({ limit: 120 }).count, 100000);
    assert.ok(bytes >= prefix.length);
    bytes = 0;
    s.appendUiLogs([{ i: 2 }]);
    const tail = s.readUiLogs({ limit: 120 });
    assert.deepEqual([tail.count, tail.logs.length, tail.logs.at(-1).i], [100001,120,2]);
    assert.ok(bytes <= 65536);
    fs.writeFileSync(file, '{"i":3}\n');
    assert.equal(s.readUiLogs().count, 1);
    fs.unlinkSync(file);
    assert.equal(s.readUiLogs().count, 0);
  } finally { fs.readSync = read; s.close(); }
});
await t('十万条 NDJSON 尾读字节有界，跨块汉字、坏行、空行和无换行末条', () => {
  const task = 'web/tail/a';
  dstore.addWorkspaceJob({ task, logs: [{ i: 0 }] });
  const file = dstore.workspaceLogPath(task);
  const read = fs.readSync, full = fs.readFileSync;
  let bytes = 0;
  try {
    fs.readSync = (...args) => { const n = read(...args); bytes += n; return n; };
    fs.readFileSync = (p, ...args) => { assert.notEqual(p, file, '不应全文读取'); return full(p, ...args); };
    for (const n of [10000,100000]) {
      fs.writeFileSync(file, Array.from({ length: n }, (_, i) => JSON.stringify({ i, msg: '汉字'.repeat(10) })).join('\n'));
      dstore.setWorkspaceLogCount(task, n);
      for (const limit of [120,1000]) {
        bytes = 0;
        const tail = dstore.readWorkspaceLogs(task, { limit });
        assert.deepEqual([tail.count, tail.logs.length, tail.logs[0].i, tail.logs.at(-1).i], [n,limit,n-limit,n-1]);
        assert.ok(bytes > 0 && bytes <= 196608, `读取 ${bytes} 字节`);
      }
    }
    const msg = '章'.repeat(90000);
    fs.writeFileSync(file, '{"x":0}\n\n坏行\n' + JSON.stringify({ msg }) + '\n\n');
    assert.equal(dstore.recountWorkspaceLog(task), 4);
    assert.deepEqual(dstore.readWorkspaceLogs(task, { limit: 3 }).logs, [{ msg }]);
    fs.unlinkSync(file);
    assert.deepEqual(dstore.readWorkspaceLogs(task), { count: 0, logs: [] });
    const runner = new WorkspaceRunner({ store: dstore, pipeline: {}, log: quiet });
    assert.equal(runner.getJobLogs(task).logCount, 0);
    assert.equal(runner.state({ logs: 'tail' }).queue.find(row => row.task === task).logCount, 0);
  } finally { fs.readSync = read; fs.readFileSync = full; dstore.deleteWorkspaceJob(task); }
});
const mkDiskRunner = (pipeline) => new WorkspaceRunner({ store: dstore, pipeline, log: quiet });
const dclear = () => {
  for (const row of dstore.listWorkspaceJobs()) dstore.deleteWorkspaceJob(row.task);
  dstore.db.exec('DELETE FROM workspace_ops; DELETE FROM locks;');
};
await t('日志磁盘化：add/update 写 NDJSON、SQLite logJson 恒空、上限 1000', () => {
  dclear();
  assert.equal(path.basename(workspaceLogDirFor(path.join('/x', 'daemon.db'))), 'workspace');
  assert.equal(path.basename(path.dirname(workspaceLogDirFor(path.join('/x', 'daemon.db')))), 'logs');
  assert.equal(path.basename(path.dirname(path.dirname(workspaceLogDirFor(path.join('/x', '.test.db'))))), 'by-db');
  const task = 'web/dlog/a?level=all';
  const logs = Array.from({ length: 1005 }, (_, i) => ({ at: i + 1, level: 'info', scope: 'run', msg: 'M' + (i + 1) }));
  dstore.addWorkspaceJob({ task, bookKey: 'web:dlog/a', state: 'pending', logs });
  const raw = dstore.db.prepare('SELECT logJson, logCount FROM workspace_jobs WHERE task = ?').get(task);
  assert.equal(raw.logJson, '', 'SQLite 不保存日志正文');
  assert.equal(raw.logCount, 1005, 'add 保留全部传入条数');
  const file = dstore.workspaceLogPath(task);
  assert.ok(fs.existsSync(file), '磁盘 NDJSON 已生成');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1005);
  assert.equal(JSON.parse(lines[1004]).msg, 'M1005');
  const meta = dstore.listWorkspaceJobsMeta().find((x) => x.task === task);
  assert.deepEqual(meta.logs, []);
  assert.equal(meta.logCount, 1005);
  assert.equal(dstore.getWorkspaceJob(task).logs.length, 1000, '兼容读取水合最近 1000 条');
  const got = mkDiskRunner({ async runBook() { return { stats: {} }; } }).getJobLogs(task);
  assert.equal(got.logCount, 1005, '总数可超过 1000');
  assert.equal(got.logs.length, 1000);
  assert.equal(got.logs[999].msg, 'M1005');
  // update logs：截断最近 1000 并覆盖文件
  dstore.updateWorkspaceJob(task, { logs: logs.slice(0, 3) });
  assert.equal(dstore.getWorkspaceJobMeta(task).logCount, 3);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3);
  // 空 logs 删除文件
  dstore.updateWorkspaceJob(task, { logs: [] });
  assert.equal(fs.existsSync(file), false);
  assert.equal(dstore.getWorkspaceJobMeta(task).logCount, 0);
  dclear();
});
await t('运行期日志只追加文件：不逐条 UPDATE logs/logJson，收尾一次写回 logCount', async () => {
  dclear();
  const task = 'web/dlog/run?level=all';
  const totalPush = 1105;
  let mid = null;
  const pipeline = {
    async runBook(bookKey, ctx) {
      for (let i = 1; i <= totalPush; i += 1) {
        ctx.onLog({ at: 5000 + i, level: 'info', scope: 'run', msg: 'RUN' + i });
        if (i === 150) {
          const row = runner.state().queue.find((x) => x.task === task);
          mid = {
            count: row.logCount,
            len: row.logs.length,
            last: row.logs.length > 0 ? row.logs[row.logs.length - 1].msg : '',
            first: row.logs.length > 0 ? row.logs[0].msg : '',
            dbCount: dstore.getWorkspaceJobMeta(task).logCount,
            dbLogJson: dstore.db.prepare('SELECT logJson FROM workspace_jobs WHERE task = ?').get(task).logJson,
          };
        }
      }
      return { stats: { uploaded: 1, skipped: 0, failed: 0, targets: 1, requests: 1 } };
    },
  };
  const runner = new WorkspaceRunner({ store: dstore, pipeline, log: quiet });
  const origUpdate = dstore.updateWorkspaceJob.bind(dstore);
  const origAppend = dstore.appendWorkspaceLogs.bind(dstore);
  const origSetCount = dstore.setWorkspaceLogCount.bind(dstore);
  let logPatches = 0;
  let appendCalls = 0;
  let countWrites = 0;
  dstore.updateWorkspaceJob = (t, patch) => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'logs')) logPatches += 1;
    return origUpdate(t, patch);
  };
  dstore.appendWorkspaceLogs = (t, entries) => { appendCalls += 1; return origAppend(t, entries); };
  dstore.setWorkspaceLogCount = (t, count) => { countWrites += 1; return origSetCount(t, count); };
  try {
    dstore.addWorkspaceJob({ task, bookKey: 'web:dlog/run', state: 'pending', origin: 'daemon', sortOrder: 1 });
    runner.start(0);
    assert.equal(await waitUntil(() => !runner.running && !runner.state().stopping, 3000), true, '未结束');
  } finally {
    dstore.updateWorkspaceJob = origUpdate;
    dstore.appendWorkspaceLogs = origAppend;
    dstore.setWorkspaceLogCount = origSetCount;
  }
  assert.ok(mid, '运行中应取到状态');
  assert.equal(mid.count, 151, '运行中内存计数实时增长（开始 1 + 150）');
  assert.equal(mid.len, 120, '运行中只保留最近 120 条日志尾');
  assert.equal(mid.last, 'RUN150');
  assert.equal(mid.first, 'RUN31', '最旧日志被滑出 tail');
  assert.equal(mid.dbCount, 0, '运行中不逐条更新 SQLite logCount');
  assert.equal(mid.dbLogJson, '');
  assert.equal(logPatches, 0, '运行期不得用 updateWorkspaceJob({logs}) 重写日志');
  assert.equal(appendCalls, 1107, '开始 1 + 运行 1105 + 完成 1 条，全部只追加');
  assert.equal(countWrites, 1, '只在收尾写一次 logCount');
  const raw = dstore.db.prepare('SELECT logJson, logCount FROM workspace_jobs WHERE task = ?').get(task);
  assert.equal(raw.logJson, '');
  assert.equal(raw.logCount, 1107, '总条数可超过 1000，不被截断');
  assert.equal(fs.readFileSync(dstore.workspaceLogPath(task), 'utf8').trim().split('\n').length, 1107);
  assert.equal(dstore.getWorkspaceJob(task).logs.length, 1000);
  const got = runner.getJobLogs(task);
  assert.equal(got.logCount, 1107);
  assert.equal(got.logs.length, 1000);
  assert.ok(got.logs[999].msg.includes('完成'), got.logs[999].msg);
  const tail = runner.state({ logs: 'tail' }).queue.find((x) => x.task === task);
  assert.equal(tail.logCount, 1107);
  assert.equal(tail.logs.length, 120);
  assert.ok(tail.logs[119].msg.includes('完成'), tail.logs[119].msg);
  assert.equal(runner.activeLogs.size, 0, '任务结束后清空运行态日志缓存');
  assert.equal(runner.state().queue.find((x) => x.task === task).logCount, 1107);
  dclear();
});
await t('pruneLogs：过期/孤儿清理、keepTasks 与运行中跳过、残留计数归零', () => {
  dclear();
  const mk = (task, state = 'done') => dstore.addWorkspaceJob({
    task, bookKey: 'web:dlog/' + task.slice(9).split('?')[0], state,
    logs: [{ at: 1, msg: 'x' }, { at: 2, msg: 'y' }], origin: 'daemon', sortOrder: 1,
  });
  const expired = 'web/dlog/expired?level=all';
  const fresh = 'web/dlog/fresh?level=all';
  const keep = 'web/dlog/keep?level=all';
  const running = 'web/dlog/running?level=all';
  const stale = 'web/dlog/stale?level=all';
  const orphan = 'web/dlog/orphan?level=all';
  mk(expired); mk(fresh); mk(keep); mk(running, 'running'); mk(stale); mk(orphan);
  fs.unlinkSync(dstore.workspaceLogPath(stale));
  dstore.db.prepare('DELETE FROM workspace_jobs WHERE task = ?').run(orphan);
  const old = new Date(Date.now() - 60 * 1000);
  for (const task of [expired, keep, running]) fs.utimesSync(dstore.workspaceLogPath(task), old, old);
  const runner = mkDiskRunner({ async runBook() { return { stats: {} }; } });
  runner.lanes[0].currentTask = running;
  const res = runner.pruneLogs({ maxAgeMs: 1000, keepTasks: [keep] });
  assert.equal(res.expired, 1, JSON.stringify(res));
  assert.equal(res.orphans, 1, JSON.stringify(res));
  assert.equal(res.removed, 2, JSON.stringify(res));
  assert.ok(res.freedBytes > 0, JSON.stringify(res));
  assert.equal(fs.existsSync(dstore.workspaceLogPath(expired)), false);
  assert.equal(fs.existsSync(dstore.workspaceLogPath(orphan)), false);
  assert.equal(fs.existsSync(dstore.workspaceLogPath(keep)), true, 'keepTasks 跳过');
  assert.equal(fs.existsSync(dstore.workspaceLogPath(running)), true, '运行中任务跳过');
  assert.equal(fs.existsSync(dstore.workspaceLogPath(fresh)), true, '未过期保留');
  assert.equal(dstore.getWorkspaceJobMeta(expired).logCount, 0, '被清理任务计数归零');
  assert.equal(dstore.getWorkspaceJobMeta(stale).logCount, 0, '文件缺失的残留计数归零');
  assert.equal(dstore.getWorkspaceJobMeta(keep).logCount, 2);
  assert.equal(dstore.getWorkspaceJobMeta(fresh).logCount, 2);
  assert.equal(WORKSPACE_LOG_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  // 解除运行中后按默认 7 天保留期清理
  runner.lanes[0].currentTask = '';
  const old2 = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(dstore.workspaceLogPath(fresh), old2, old2);
  const res2 = dstore.pruneWorkspaceLogs();
  assert.equal(res2.expired, 1, JSON.stringify(res2));
  assert.equal(fs.existsSync(dstore.workspaceLogPath(fresh)), false);
  assert.equal(dstore.getWorkspaceJobMeta(fresh).logCount, 0);
  dclear();
});
await t('删除/清空/forget 同步删日志文件；recover 按磁盘重算 running 行计数', () => {
  dclear();
  const mk = (task, opts = {}) => dstore.addWorkspaceJob({
    task, bookKey: opts.bookKey || 'web:dlog/' + task.slice(9).split('?')[0],
    state: opts.state || 'done', logs: [{ at: 1, msg: 'x' }], origin: 'daemon', sortOrder: 1,
  });
  const t1 = 'web/dlog/del?level=all';
  mk(t1);
  assert.ok(fs.existsSync(dstore.workspaceLogPath(t1)));
  dstore.deleteWorkspaceJob(t1);
  assert.equal(fs.existsSync(dstore.workspaceLogPath(t1)), false);
  const t2 = 'web/dlog/cdone?level=all';
  mk(t2);
  dstore.clearWorkspaceJobs('done');
  assert.equal(fs.existsSync(dstore.workspaceLogPath(t2)), false);
  const t3 = 'web/dlog/cstates?level=all';
  mk(t3, { state: 'failed' });
  dstore.clearWorkspaceJobsByStates(['failed', 'ignored']);
  assert.equal(fs.existsSync(dstore.workspaceLogPath(t3)), false);
  const t4 = 'web/dlog/forget?level=all';
  const bk = 'web:dlog/forget';
  mk(t4, { bookKey: bk });
  assert.ok(fs.existsSync(dstore.workspaceLogPath(t4)));
  dstore.forgetBook(bk);
  assert.equal(fs.existsSync(dstore.workspaceLogPath(t4)), false);
  // recover：running 行崩溃时 logCount 落后于文件（追加了但没来得及写回）→ 按文件重算
  const t5 = 'web/dlog/rec?level=all';
  mk(t5, { state: 'running' });
  dstore.appendWorkspaceLogs(t5, [{ at: 2, msg: 'b' }, { at: 3, msg: 'c' }]);
  assert.equal(dstore.getWorkspaceJobMeta(t5).logCount, 1);
  const runner = mkDiskRunner({ async runBook() { return { stats: {} }; } });
  assert.equal(runner.recover(), 1);
  const rec = dstore.getWorkspaceJobMeta(t5);
  assert.equal(rec.state, 'pending');
  assert.equal(rec.logCount, 3, '按磁盘文件重算');
  assert.equal(dstore.getWorkspaceJob(t5).logs.length, 3);
  const missing = 'web/dlog/lost?level=all';
  mk(missing, { state: 'running' });
  fs.unlinkSync(dstore.workspaceLogPath(missing));
  runner.recover();
  assert.equal(dstore.getWorkspaceJobMeta(missing).logCount, 0, '文件丢失时计数归零');
  dclear();
});

dstore.close();
fs.rmSync(dlogRoot, { recursive: true, force: true });
store.close();
fs.rmSync(dir, { recursive: true, force: true });

console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
