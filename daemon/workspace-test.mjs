// daemon/workspace-test.mjs —— 移植工作区：任务串/目标筛选/快照导入/串行执行
// 跑法：node daemon/workspace-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = await import(pathToFileURL(path.join(here, 'workspace-task.mjs')).href);
const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
const { WorkspaceRunner } = await import(pathToFileURL(path.join(here, 'workspace-runner.mjs')).href);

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
const makeRunner = (pipeline) => new WorkspaceRunner({ store, pipeline, log: quiet });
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
  const doneA = rows.find((x) => x.task === 'web/p/1?level=normal');
  const doneB = rows.find((x) => x.task === 'web/p/2?level=all');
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
  r.moveTop('web/p/4');
  r.moveBottom('web/p/4');
  r.delete('web/p/4');
  assert.equal(store.getWorkspaceJob('web/p/4'), null);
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
  r2.retry(task, { top: true });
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

store.close();
fs.rmSync(dir, { recursive: true, force: true });

console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
