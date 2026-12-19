// daemon/daemon-test.mjs —— 翻译 worker 冒烟（对 mock：需 PORT=8790 node mock-llm/server.mjs）
// 覆盖：全管线上传/站点跳过/断点续跑/段缓存复用/控制面
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MOCK = process.env.MOCK_ORIGIN || 'http://127.0.0.1:8790';
const here = path.dirname(fileURLToPath(import.meta.url));
// 并行会话曾共用 .test.db，互相清空进度、留下书锁。每轮只操作自己的目录。
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-daemon-test-'));
const TEST_DB = path.join(TEST_ROOT, 'test.db');

const imp = (name) => import(pathToFileURL(path.join(here, name)).href);
const { Store } = await imp('store.mjs');
const { loadEngine, repoRoot } = await imp('engine.mjs');
const { SiteClient } = await imp('site-client.mjs');
const { TranslationPipeline } = await imp('translate-pipeline.mjs');
const { GlossaryPipeline } = await imp('glossary-pipeline.mjs');
const { CheckPipeline } = await imp('check-pipeline.mjs');
const { createAgentLlm } = await imp('agent-llm.mjs');
const { createAgentLoop } = await imp('agent-loop.mjs');
const { doingTool, askUserTool } = await imp('agent-tools.mjs');
const { createReadTools } = await imp('agent-tools-read.mjs');
const { createWriteTools } = await imp('agent-tools-write.mjs');
const { createSkillCatalog } = await imp('agent-skills.mjs');
const { createAgentEvents } = await imp('agent-events.mjs');
const { createJobQueue } = await imp('job-queue.mjs');
const { WorkspaceRunner, TOMBSTONE_MARKER } = await imp('workspace-runner.mjs');
const { parseLgGlossary, planImport, applyImport, toLgGlossary } = await imp('glossary-io.mjs');
const { collectChapters, buildSourceExport, manifestOf, splitResultLines, verifyImport, createLgImportRunner, createLgReadbackRunner } = await imp('lg-align.mjs');
const { parseEpub, prepareEpubImport } = await imp('epub-import.mjs');
const { effectivePreserveRules, presetRules } = await imp('preserve.mjs');
const { processorFromStore } = await imp('processors.mjs');
const { checkAligned } = await imp('quality.mjs');
const { createWorkspaceTools } = await imp('agent-workspace.mjs');
const { LlmScheduler } = await imp('scheduler.mjs');
const { createProxyFetch, DEFAULT_NO_PROXY } = await imp('proxy.mjs');
const { startServer, isAuthError } = await imp('server.mjs');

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

const store = new Store(TEST_DB);
const engine = await loadEngine();
const RUN = Date.now().toString(36);   // 每次运行独立书 id：对暖 mock 幂等
const TRANS_BOOK = `mock-trans-${RUN}`;
const TRANS_R_BOOK = `mock-trans-r-${RUN}`;
const workers = [{ id: 'mock', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'x' }];
store.setConfig('token', 'test-token');
store.setConfig('workers', workers);
const makeClient = (book) => new SiteClient({ origin: book.origin || MOCK, token: store.getConfig('token'), engine });
const mkPipeline = (options) => new TranslationPipeline({
  store, engine, workers, makeClient,
  log: { log: () => { }, error: () => { } },
  options: { level: 'expire', concurrency: 2, ...options },
});

console.log('== 全管线：expire 档翻译 + 站点跳过 ==');
let run1 = null;
await t('runBook：t1/t2 翻译上传、t3（已用当前术语表）被跳过', async () => {
  store.upsertBook({ key: `web:mock/${TRANS_BOOK}`, kind: 'web', providerId: 'mock', novelId: TRANS_BOOK, origin: MOCK, title: '' });
  run1 = await mkPipeline({}).runBook(`web:mock/${TRANS_BOOK}`);
  assert.equal(run1.stats.uploaded, 2, JSON.stringify(run1.stats));
  assert.equal(run1.stats.targets, 2, 't3 在任务 toc 上已是当前术语表 → 不进入目标');
  assert.ok(run1.stats.requests >= 2);
});
await t('上传体：章节段落数正确、带当前 glossaryId、内容来自翻译协议', async () => {
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  const up = stats.lastChapterUpload;
  assert.ok(up && up.chapterId === 't2', JSON.stringify(up));
  assert.equal(up.glossaryId, 'g-current');
  assert.equal(up.count, 4, 't2 为 4 段');
  assert.ok(String(up.preview[0]).includes('模拟译'), up.preview[0]);
});
await t('进度与段缓存落库', () => {
  const progress = store.listProgress(`web:mock/${TRANS_BOOK}`);
  assert.equal(progress.length, 2);
  assert.ok(progress.every((p) => p.state === 'done' && p.glossaryUuid === 'g-current'));
  assert.ok(store.segCount(`web:mock/${TRANS_BOOK}`) >= 2);
});
await t('重跑：toc 已标记当前术语表 → 无目标、零请求', async () => {
  const run2 = await mkPipeline({}).runBook(`web:mock/${TRANS_BOOK}`);
  assert.equal(run2.stats.uploaded, 0);
  assert.equal(run2.stats.targets, 0);
  assert.equal(run2.stats.requests, 0);
});
await t('Sakura 式分段（真实 mock 线格式）：第 2 段起带前段原文 user + 译文 assistant', async () => {
  const book = `mock-trans-sak-${RUN}`;
  const key = `web:mock/${book}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: book, origin: MOCK, title: '' });
  const r = await mkPipeline({
    segmentMode: 'sakura', segLength: 40, prevSegLength: 1000,
    level: 'all', startIndex: 0, endIndex: 1, concurrency: 4,
  }).runBook(key);
  assert.equal(r.stats.uploaded, 1, JSON.stringify(r.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((res) => res.json());
  // translateLog 是全局最近 5 条；sakura 串行追加，最后 3 条就是本轮 t1 的三段
  const log = (stats.translateLog || []).slice(-3);
  assert.equal(log.length, 3, 't1 六行按 40 字切成 3 段：' + log.length);
  assert.deepEqual(log[0].messages.map((m) => m.role), ['system', 'user'], '首段无前文');
  assert.deepEqual(log[1].messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(log[1].assistantCount, 1);
  assert.ok(log[1].messages[1].content.includes('第1行'), '前文 user = 上一段原文');
  assert.ok(log[1].messages[2].content.includes('模拟译'), '前文 assistant = 上一段译文');
  assert.ok(log[1].messages[3].content.includes('#1:第3行'), '当前段仍是 #编号 协议');
  assert.ok(log[2].messages[2].content.includes('模拟译'));
  assert.equal(stats.lastChapterUpload.count, 6, '上传段数仍为原段落数');
});

console.log('== 术语表进翻译请求（chapter-task.glossary 非空） ==');
await t('runBook：命中正文的术语以「词 => 译」进入 LLM 请求', async () => {
  const book = `mock-trans-gloss-${RUN}`;
  const key = `web:mock/${book}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: book, origin: MOCK, title: '' });
  const r = await mkPipeline({ level: 'all', startIndex: 0, endIndex: 1 }).runBook(key);
  assert.equal(r.stats.uploaded, 1, JSON.stringify(r.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((res) => res.json());
  const rec = (stats.translateLog || []).slice(-1)[0];
  assert.equal(rec.glossaryLines, 1, '术语表行进入请求：' + JSON.stringify(rec));
});

console.log('== 断点续跑：maxChapters 中途停止 → 再跑只补剩余 ==');
await t('首个半程：只上传 1 章（停止时后续章不进入）', async () => {
  store.upsertBook({ key: `web:mock/${TRANS_R_BOOK}`, kind: 'web', providerId: 'mock', novelId: TRANS_R_BOOK, origin: MOCK, title: '' });
  const half = await mkPipeline({ maxChapters: 1 }).runBook(`web:mock/${TRANS_R_BOOK}`);
  assert.equal(half.stats.uploaded, 1, JSON.stringify(half.stats));
});
await t('续跑：仅补剩余 2 章，段缓存复用（已完成章的段不再请求）', async () => {
  const rest = await mkPipeline({}).runBook(`web:mock/${TRANS_R_BOOK}`);
  assert.equal(rest.stats.uploaded, 2, JSON.stringify(rest.stats));
  const again = await mkPipeline({}).runBook(`web:mock/${TRANS_R_BOOK}`);
  assert.equal(again.stats.uploaded, 0);
  assert.equal(again.stats.requests, 0, '全部完成 + toc 已当前 → 零请求');
});

console.log('== 空段预过滤（④：真站点实测含空段 → 空段不进请求、提交前原位回填） ==');
await t('runBook：含空段的章只把非空段送进请求；上传段数/顺序不变（空段原样回填）', async () => {
  const bookKey = `web:mock/mock-empty-${RUN}`;
  store.upsertBook({ key: bookKey, kind: 'web', providerId: 'mock', novelId: `mock-empty-${RUN}`, origin: MOCK, title: '' });
  const r = await mkPipeline({}).runBook(bookKey);
  assert.equal(r.stats.uploaded, 1, JSON.stringify(r.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((res) => res.json());
  const up = stats.lastChapterUpload;
  assert.equal(up.chapterId, 'e1');
  assert.equal(up.count, 4, '上传段数 = 原段落数（含空段，上传契约不变）');
  assert.equal(up.preview[1], '', '空段原位回填');
  assert.equal(up.preview[2], '   ', '空白段原样保留');
  assert.ok(String(up.preview[0]).includes('模拟译'), up.preview[0]);
  assert.equal(stats.lastTranslate.lines, 2, '只有非空段进请求（编号/token 不花在空段上）');
});

console.log('== 相邻段上下文（参考上文/参考下文：LG 句末门槛 + 段缓存键随上下文变化） ==');
const CTX_BOOK = `mock-ctx-${RUN}`;
const CTX_KEY = `web:mock/${CTX_BOOK}`;
const ctxStats = () => fetch(`${MOCK}/__stats`).then((r) => r.json());
// level=all（重翻档）保证每轮都是目标；再用「重置进度」绕过断点续跑，专测段缓存键
const resetCtxProgress = () => store.setProgress(CTX_KEY, 'c1', { glossaryUuid: 'g-current', state: 'pending' });
await t('关闭态：跑一遍 → 重置进度重跑 → 零请求（键与旧实现逐字相同、零缓存流失）', async () => {
  store.upsertBook({ key: CTX_KEY, kind: 'web', providerId: 'mock', novelId: CTX_BOOK, origin: MOCK, title: '' });
  const first = await mkPipeline({ level: 'all', concurrency: 1 }).runBook(CTX_KEY);
  assert.equal(first.stats.uploaded, 1, JSON.stringify(first.stats));
  const stats1 = await ctxStats();
  assert.deepEqual(stats1.lastTranslate.context, { preceding: 0, following: 0 }, '关闭态不带上下文块');
  assert.deepEqual((stats1.translateLog || []).slice(-2).map((r) => r.lines).sort((a, b) => b - a), [30, 10], '40 段按 30 行/段切成 30 + 10（末两条 = 本轮两段）');
  resetCtxProgress();
  const again = await mkPipeline({ level: 'all', concurrency: 1 }).runBook(CTX_KEY);
  assert.equal(again.stats.uploaded, 1);
  assert.equal(again.stats.requests, 0, '同源同处理链 + 无上下文 → 段缓存命中');
});
await t('开上下文：键随上下文变化（命中 → 重新请求），各段上下文行数正确、上传段数不变', async () => {
  resetCtxProgress();
  const withCtx = await mkPipeline({ level: 'all', concurrency: 1, contextBefore: 2, contextAfter: 2 }).runBook(CTX_KEY);
  assert.equal(withCtx.stats.uploaded, 1);
  assert.ok(withCtx.stats.requests >= 2, `上下文变了 → 两段都要重新请求：${JSON.stringify(withCtx.stats)}`);
  const stats = await ctxStats();
  const tail = (stats.translateLog || []).slice(-2);
  const seg0 = tail.find((r) => r.context && r.context.preceding === 0 && r.context.following === 1);
  const seg1 = tail.find((r) => r.context && r.context.preceding === 2 && r.context.following === 0);
  // 下文语义：往后收到句末标点为止（含该行）——40 段全都以 。 结尾，所以段 0 的下文 = 1 行完整句
  assert.ok(seg0, `段 0：章首无上文、有下文 1 行（log=${JSON.stringify(tail.map((r) => r.context))}）`);
  assert.ok(seg1, '段 1：有上文 2 行、章末无下文');
  assert.equal(seg0.lines, 30);
  assert.equal(seg1.lines, 10);
  assert.equal(stats.lastChapterUpload.count, 40, '上传段数不变（上下文不进正文）');
  assert.ok(String(stats.lastChapterUpload.preview[0]).includes('模拟译'));
});
await t('同设置重跑：上下文相同 → 键稳定 → 段缓存命中', async () => {
  resetCtxProgress();
  const again = await mkPipeline({ level: 'all', concurrency: 1, contextBefore: 2, contextAfter: 2 }).runBook(CTX_KEY);
  assert.equal(again.stats.uploaded, 1);
  assert.equal(again.stats.requests, 0, '同上下文 → 键相同 → 命中');
});
await t('config.translate 生效（控制台保存路径）：不给运行选项时按 config；关回去旧键仍命中', async () => {
  resetCtxProgress();
  // 3/0：段 1 的上文从 2 行变 3 行（新键 → 请求）；段 0 在章首且 after=0（无上下文 → 与关闭态同键 → 命中）。
  // 这同时钉住「只有上下文真正变化的段才重发」这条缓存语义。
  store.setConfig('translate', { contextBefore: 3, contextAfter: 0 });
  const viaConfig = await mkPipeline({ level: 'all', concurrency: 1 }).runBook(CTX_KEY);
  assert.equal(viaConfig.stats.uploaded, 1);
  assert.equal(viaConfig.stats.requests, 1, `按 config 生效：只有上下文变化的段 1 需要请求：${JSON.stringify(viaConfig.stats)}`);
  const stats = await ctxStats();
  assert.deepEqual(stats.lastTranslate.context, { preceding: 3, following: 0 }, '段 1 按 config：上文 3 行 / 下文 0 行');
  store.setConfig('translate', { contextBefore: 0, contextAfter: 0 });
  resetCtxProgress();
  const backOff = await mkPipeline({ level: 'all', concurrency: 1 }).runBook(CTX_KEY);
  assert.equal(backOff.stats.requests, 0, '关回去 → 旧键（无上下文）仍命中（零缓存流失）');
});

console.log('== 调度器（P1：全局并发门 / key 池 / 限流 / 用量） ==');
await t('非 Responses 强开流零派发，服务端意外返回 SSE 只派发一次', async () => {
  let n = 0;
  const sch = new LlmScheduler({ options: { transportRetries: 2, maxCooldownMs: 1, cooldownSteps: [1] }, fetchImpl: async () => {
    n++;
    return new Response('data: {"choices":[{"delta":{"content":"半"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  for (const id of ['openai', 'anthropic', 'google-native']) {
    sch.setWorkers([{ id, endpoint: 'http://localhost', profile: { id }, request: { extraBodyEnable: true, extraBody: { stream: true } } }]);
    assert.equal((await sch.call([])).ok, false);
    assert.equal(n, 0);
  }
  sch.setWorkers([{ id: 'a', endpoint: 'http://localhost' }]);
  assert.equal((await sch.call([])).errorCode, 'protocol_mismatch');
  assert.equal(n, 1);
});
const quiet = { log: () => { }, error: () => { } };
const mkW = (id, key, extra = '') => ({ id, model: 'mock-glossary-1', endpoint: `${MOCK}/v1${extra}`, key });
const mockStats = () => fetch(`${MOCK}/__stats`).then((r) => r.json());
const resetMock = () => fetch(`${MOCK}/v1/chat/completions?reset=1`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer reset-key' },
  body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'reset' }] }),
});
const HELLO = [{ role: 'user', content: 'hello' }];
const fakeAnswer = () => Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
const flushCalls = () => new Promise(resolve => setImmediate(resolve));
for (const limit of [1, 2, 0]) await t(`单端点上限 ${limit}，逐次释放只补一个`, async () => {
  const active = [], counts = [];
  const sch = new LlmScheduler({ options: { maxInFlight: 5, workers: [{ ...mkW('a'), threshold: { concurrencyLimit: limit } }] },
    fetchImpl: () => new Promise(resolve => active.push(() => resolve(fakeAnswer()))) });
  const calls = Array.from({ length: 5 }, () => sch.call(HELLO));
  for (let i = 0; i < 5; i++) {
    await flushCalls();
    counts.push(active.length);
    active.shift()();
  }
  await Promise.all(calls);
  assert.deepEqual(counts, [5,4,3,2,1].map(n => Math.min(limit || 5, n)));
  assert.equal(sch.stats().inFlightNow, 0);
  assert.equal(sch._waiters.length, 0);
});
await t('自动档在途 4 降 2 后等空位再补，回升及热更新不超发', async () => {
  const active = [], sent = [];
  const worker = limit => ({ ...mkW('a'), threshold: { concurrencyLimit: limit } });
  const sch = new LlmScheduler({ options: { maxInFlight: 0, autoRampEvery: 3, transportRetries: 0,
    cooldownSteps: [0], maxCooldownMs: 0, workers: [worker(0)] },
    fetchImpl: (_, init) => new Promise(resolve => {
      sent.push(JSON.parse(init.body).messages[0].content);
      active.push(resolve);
    }) });
  const calls = Array.from({ length: 10 }, (_, i) => sch.call([{ role: 'user', content: String(i) }], { workerId: 'a' }));
  const release = async (response = fakeAnswer()) => { active.shift()(response); await flushCalls(); };
  const counts = () => [sch.stats().maxInFlight, active.length, sch.stats().waiting];
  assert.deepEqual(counts(), [4,4,6]);
  await release(new Response('', { status: 429 }));
  assert.deepEqual(counts(), [2,3,6]);
  await release();
  assert.deepEqual(counts(), [2,2,6]);
  await release();
  assert.deepEqual(counts(), [2,2,5]);
  await release();
  assert.deepEqual(counts(), [3,3,3]);
  sch.setWorkers([worker(1)]);
  await release();
  await release();
  assert.deepEqual(counts(), [3,1,3]);
  sch.setOptions({ maxInFlight: 2 });
  sch.setWorkers([worker(5)]);
  assert.deepEqual(counts(), [2,2,2]);
  sch.setOptions({ maxInFlight: 1 });
  await release();
  assert.deepEqual(counts(), [1,1,2]);
  while (active.length) await release();
  assert.equal((await Promise.all(calls)).filter(r => r.ok).length, 9);
  assert.equal(sent.join(''), '0123456789');
  assert.deepEqual(counts(), [1,0,0]);
  assert.equal(sch.stats().inFlightNow, 0);
});
await t('许可等待期间不积攒 RPM 配额，按真实发送间隔限速', async () => {
  const times = [];
  const sch = new LlmScheduler({ options: { maxInFlight: 1, workers: [mkW('a'), { ...mkW('b'), threshold: { rpmLimit: 300 } }] },
    fetchImpl: async () => { times.push(Date.now()); if (times.length === 1) await new Promise(r => setTimeout(r, 520)); return fakeAnswer(); } });
  await Promise.all(['a','b','b','b'].map(workerId => sch.call(HELLO, { workerId })));
  assert.ok(times[2] - times[1] >= 200 && times[3] - times[2] >= 200, JSON.stringify(times.map(t => t - times[0])));
});
await t('模拟时钟，慢 OAuth 准备、401 重发及探测都按全局实际派发限速', async () => {
  const now = Date.now;
  let clock = 0, refresh = 0;
  const times = [];
  const oauth = { id: 'oauth', profile: { id: 'openai-responses' }, authType: 'oauth', endpoint: 'https://api.openai.com/v1' };
  const sch = new LlmScheduler({ options: { workers: [oauth], rpm: 300 }, chatgptOAuth: {
    async getAccessToken({ forceRefresh }) { if (forceRefresh) refresh++; else clock = 520; return 'fake'; },
  }, fetchImpl: async () => {
    times.push(clock);
    if (times.length === 1) return new Response('', { status: 401 });
    if (times.length === 2) return new Response('data: {"type":"response.completed","response":{"output_text":"ok"}}\n\n');
    return fakeAnswer();
  } });
  try {
    Date.now = () => clock;
    const p = sch.call(HELLO);
    await flushCalls();
    for (const n of [719,720]) { clock = n; sch._drain(); await flushCalls(); }
    assert.equal((await p).ok, true);
    const test = sch.testWorker(mkW('probe'), HELLO);
    for (const n of [919,920]) { clock = n; sch._drain(); await flushCalls(); }
    assert.equal((await test).ok, true);
    assert.deepEqual([refresh, ...times], [1,520,720,920]);
  } finally { Date.now = now; }
});
await t('OAuth 准备失败只取一次，取消和移除后的迟到结果不派发', async () => {
  for (const condition of ['reject', 'abort', 'remove']) {
    let prepared = 0, posted = 0, release;
    const token = new Promise(resolve => { release = resolve; });
    const ctrl = new AbortController();
    const worker = { id: 'w', profile: { id: 'openai-responses' }, authType: 'oauth' };
    const sch = new LlmScheduler({ options: { workers: [worker] }, chatgptOAuth: {
      async getAccessToken() { prepared++; if (condition === 'reject') throw Error('模拟无法准备'); return token; },
    }, fetchImpl: async () => { posted++; return fakeAnswer(); } });
    const result = sch.call(HELLO, { signal: ctrl.signal, workerId: worker.id });
    if (condition === 'abort') ctrl.abort();
    if (condition === 'remove') sch.setWorkers([]);
    release('fake');
    assert.equal((await result).ok, false);
    await flushCalls();
    assert.deepEqual([prepared, posted, sch.stats().inFlightNow, sch.stats().waiting], [1,0,0,0]);
  }
});
await t('模拟时钟，端点限速在延迟唤醒后重算，取消不预占下一次派发', async () => {
  const now = Date.now, times = [];
  let clock = 0;
  const worker = { ...mkW('B'), threshold: { rpmLimit: 300 } };
  const sch = new LlmScheduler({ options: { workers: [worker], maxInFlight: 4 },
    fetchImpl: async () => { times.push(clock); return fakeAnswer(); } });
  const ctrl = new AbortController();
  try {
    Date.now = () => clock;
    const pending = [sch.call(HELLO), sch.call(HELLO, { signal: ctrl.signal }), sch.call(HELLO), sch.call(HELLO)];
    ctrl.abort();
    for (const t of [670, 869, 870]) { clock = t; sch._drain(); await flushCalls(); }
    assert.deepEqual(times, [0,670,870]);
    assert.deepEqual((await Promise.all(pending)).map(r => r.ok), [true,false,true,true]);
  } finally { Date.now = now; }
});
await t('在途取消等传输真正结束，排队取消和热移除不派发', async () => {
  const hold = [], ctrl = new AbortController(), queued = new AbortController();
  const sch = new LlmScheduler({ options: { workers: [mkW('a'), mkW('b')] }, fetchImpl: () => new Promise(r => hold.push(r)) });
  const p = sch.call(HELLO, { workerId: 'a', signal: ctrl.signal });
  await flushCalls();
  const pending = sch.call(HELLO, { workerId: 'b' });
  const cancel = sch.call(HELLO, { workerId: 'a', signal: queued.signal });
  await flushCalls();
  ctrl.abort(); queued.abort();
  await flushCalls();
  sch.setWorkers([mkW('a')]);
  for (const r of hold) r(fakeAnswer());
  const results = await Promise.all([p, pending, cancel]);
  assert.equal(hold.length, 1);
  assert.ok(results.every(r => !r.ok));
  assert.equal(sch.stats().inFlightNow, 0);
});
await t('Agent 与术语共用端点时按用途选择预算并独立取回用量', async () => {
  const budgets = [];
  const sch = new LlmScheduler({ options: { isAgent: true, maxInFlight: 5, workers: [{ ...mkW('w'), threshold: { outputTokenLimit: 4096 }, agent: { maxOutputTokens: 128 } }] },
    fetchImpl: async (_, init) => { budgets.push(JSON.parse(init.body).max_tokens); return fakeAnswer(); } });
  const llm = (await imp('agent-llm.mjs')).createAgentLlm({ scheduler: sch });
  const replies = await Promise.all(['extract','verify','agent','summary','title'].map((purpose, i) => i < 2
    ? sch.call(HELLO, { purpose, usageKey: 'run:x' }) : llm.chat({ messages: HELLO, purpose })));
  assert.deepEqual(budgets, [4096,4096,128,128,128]);
  assert.deepEqual(replies.slice(2).map(r => r.usage.requests), [1,1,1]);
  assert.equal(sch.takeUsage('run:x').requests, 2);
  assert.equal(sch.takeUsage().requests, 0);
  sch.setWorkers([{ ...mkW('w'), threshold: { outputTokenLimit: 2048 }, agent: { maxOutputTokens: 0 } }]);
  await llm.chat({ messages: HELLO });
  sch.setOptions({ maxTokens: 512 });
  sch.setWorkers([mkW('w')]);
  await llm.chat({ messages: HELLO, purpose: 'title' });
  assert.deepEqual(budgets.slice(-2), [2048,512]);
});

await t('调度器：模拟服务重置统计后，上一轮慢请求结束不影响本轮计数', async () => {
  const model = `slow-${RUN}`;
  const previous = fetch(`${MOCK}/v1/chat/completions?slow=350&fail=thinkbudget`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: HELLO, max_tokens: 10 }),
  });
  try {
    const deadline = Date.now() + 3000;
    while ((await mockStats()).lastBody?.model !== model) {
      if (Date.now() >= deadline) throw Error('模拟服务未收到慢请求');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await resetMock();
  } finally { await (await previous).text(); }
  const stats = await mockStats();
  assert.deepEqual([stats.requests, stats.inflightNow, stats.jobsNow, stats.emptyBudget || 0], [1, 0, 0, 0]);
});
await t('调度器：全局并发峰值 = 1（5 个并发请求）', async () => {
  await resetMock();
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('s1', 'sk1', '?slow=250')], maxInFlight: 1, transportRetries: 0 } });
  await Promise.all(Array.from({ length: 5 }, () => sch.call(HELLO)));
  const stats = await mockStats();
  assert.equal(stats.maxInflight, 1, JSON.stringify({ maxInflight: stats.maxInflight }));
  assert.equal(sch.stats().maxObservedInFlight, 1);
});
await t('调度器：对照组 maxInFlight=2 时峰值为 2（探针有效）', async () => {
  await resetMock();
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('s2', 'sk2', '?slow=250')], maxInFlight: 2, transportRetries: 0 } });
  await Promise.all(Array.from({ length: 4 }, () => sch.call(HELLO)));
  const stats = await mockStats();
  assert.equal(stats.maxInflight, 2, JSON.stringify({ maxInflight: stats.maxInflight }));
});
await t('调度器：key 冷却轮换（k1 被限流 → 重试换 k2）', async () => {
  await resetMock();
  const sch = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('a', 'k1', '?failkey=k1&fail=429ra&n=1'), { ...mkW('b', 'k2', '?failkey=k1&fail=429ra&n=1') }], maxInFlight: 1, transportRetries: 1, cooldownSteps: [60000] },
  });
  const res = await sch.call(HELLO);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.workerId, 'b', '限流后应换到 k2');
  const stats = await mockStats();
  assert.equal(stats.keys.k1, 1, JSON.stringify(stats.keys));
  assert.equal(stats.keys.k2, 1, JSON.stringify(stats.keys));
  assert.equal(sch.stats().byWorker.a.failures, 1, JSON.stringify(sch.stats().byWorker));
});
await t('调度器：遵循 Retry-After（429ra 一次 → 等待后重试成功）', async () => {
  const sch = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('r', 'rk', '?fail=429ra&n=1')], maxInFlight: 1, transportRetries: 2, cooldownSteps: [1500] },
  });
  const t0 = Date.now();
  const res = await sch.call(HELLO);
  const ms = Date.now() - t0;
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(ms >= 900, `应等待 Retry-After（实测 ${ms}ms）`);
  assert.equal(sch.stats().transportRetries, 1, JSON.stringify(sch.stats()));
});
await t('调度器：传输重试耗尽即失败（不无限重试）', async () => {
  const sch = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('x', 'xk', '?fail=429ra')], maxInFlight: 1, transportRetries: 1, cooldownSteps: [800] },
  });
  const res = await sch.call(HELLO);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(/429/.test(res.error || ''), JSON.stringify(res));
  assert.equal(sch.stats().transportRetries, 1, JSON.stringify(sch.stats()));
});
await t('调度器：RPM 节流（120 rpm → 两次派发间隔 ≥ 0.35s）', async () => {
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('p', 'pk')], maxInFlight: 1, rpm: 120 } });
  await sch.call(HELLO);
  const t0 = Date.now();
  await sch.call(HELLO);
  const ms = Date.now() - t0;
  assert.ok(ms >= 350, `节流未生效（实测 ${ms}ms）`);
});
await t('调度器：提示词超限（严格模式直接失败、不发请求）', async () => {
  await resetMock();
  const before = (await mockStats()).requests;
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('g', 'gk')], maxInFlight: 1, maxPromptChars: 100, strictPrompt: true } });
  const res = await sch.call([{ role: 'user', content: 'x'.repeat(500) }]);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(/prompt-too-long/.test(res.error || ''), JSON.stringify(res));
  assert.equal((await mockStats()).requests, before, '严格模式不应发出请求');
  assert.ok(sch.stats().promptTooLong >= 1);
});
await t('调度器：用量按 run 落库（usage 表）', async () => {
  const bookKey = `web:mock/mock-trans-u-${RUN}`;
  store.upsertBook({ key: bookKey, kind: 'web', providerId: 'mock', novelId: `mock-trans-u-${RUN}`, origin: MOCK, title: '' });
  const p = mkPipeline({});
  await p.runBook(bookKey);
  const rows = store.usageSummary(bookKey);
  assert.ok(rows.length >= 1 && rows[0].requests > 0 && rows[0].promptTokens > 0, JSON.stringify(rows));
  const totals = store.usageTotals(bookKey);
  assert.ok(totals.rows >= 1 && totals.requests > 0, JSON.stringify(totals));
});
await t('调度器：用量按端点分账（takeUsage(workerId) 各取各的桶）', async () => {
  await resetMock();
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('ua', 'uak'), mkW('ub', 'ubk')], maxInFlight: 2, transportRetries: 0 } });
  await Promise.all([
    sch.call(HELLO, { workerId: 'ua' }),
    sch.call(HELLO, { workerId: 'ub' }),
  ]);
  const a = sch.takeUsage('ua');
  const b = sch.takeUsage('ub');
  assert.equal(a.requests, 1, JSON.stringify(a));
  assert.equal(b.requests, 1, JSON.stringify(b));
  assert.ok(a.promptTokens > 0 && b.promptTokens > 0, JSON.stringify({ a, b }));
  assert.equal(sch.takeUsage().requests, 0, '分账取完后全局余额为 0');
});
await t('调度器：auto 档（maxInFlight=0）429 后许可减半（起步 4 → 2）', async () => {
  await resetMock();
  const sch = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('au1', 'auk1', '?fail=429')], maxInFlight: 0, transportRetries: 0, cooldownSteps: [800] },
  });
  assert.equal(sch.stats().auto, true);
  assert.equal(sch.stats().maxInFlight, 4, '自动档起步 4');
  const res = await sch.call(HELLO);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(/429/.test(res.error || ''), JSON.stringify(res));
  assert.equal(sch.stats().maxInFlight, 2, JSON.stringify(sch.stats()));
});
await t('调度器：auto 档连续成功回升（autoRampEvery=2 → 3 次成功到 5）', async () => {
  await resetMock();
  const sch = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('au2', 'auk2')], maxInFlight: 0, autoRampEvery: 2, transportRetries: 0 },
  });
  assert.equal(sch.stats().maxInFlight, 4);
  for (let i = 0; i < 3; i += 1) {
    const res = await sch.call(HELLO);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  assert.equal(sch.stats().maxInFlight, 5, JSON.stringify(sch.stats()));
  // 热切换回固定档：0 → 2 立即生效（不被 `|| 1` 吞）
  sch.setOptions({ maxInFlight: 2 });
  assert.equal(sch.stats().auto, false);
  assert.equal(sch.stats().maxInFlight, 2);
});
await t('控制面：/auth 只刷新凭据、不改 workers；/run 单队列串行', async () => {
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('z', 'zk')], maxInFlight: 1 } });
  const server = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, scheduler: sch, port: 7346, log: quiet });
  const beforeWorkers = store.getConfig('workers');
  const auth = await fetch('http://127.0.0.1:7346/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'test-token', workers: [mkW('h1', 'hk1'), mkW('h2', 'hk2')] }),
  }).then((r) => r.json());
  assert.equal(auth.ok, true, JSON.stringify(auth));
  assert.equal(auth.workers, undefined, '应答不再回传端点数量：' + JSON.stringify(auth));
  assert.equal(sch.stats().workers, 1, '/auth 不再热更新端点池');
  assert.deepEqual(store.getConfig('workers'), beforeWorkers, '端点池不被旧版清单覆盖');
  const bookKey = `web:mock/${TRANS_BOOK}`;
  const post = (b) => fetch('http://127.0.0.1:7346/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
  }).then((r) => r.json());
  const r1 = await post({ bookKey, job: 'translate' });
  const r2 = await post({ bookKey, job: 'translate' });
  assert.ok(r1.id > 0 && r2.id > r1.id, JSON.stringify({ r1, r2 }));
  let states = [];
  for (let i = 0; i < 100; i += 1) {
    const list = await fetch('http://127.0.0.1:7346/runs').then((r) => r.json());
    const items = list.runs.filter((x) => x.id === r1.id || x.id === r2.id);
    if (items.length === 2 && items.every((x) => x.state === 'done' || x.state === 'failed')) { states = items.map((x) => x.state); break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(states.length, 2, '两个 run 都应到达终态（队列串行执行）');
  server.close();
});

console.log('== 质检（check job） ==');
const CHECK_KEY = `web:mock/mock-check-${RUN}`;
await t('check：mock-check 出报告（v2 计数与样例 + 警告落库）', async () => {
  store.upsertBook({ key: CHECK_KEY, kind: 'web', providerId: 'mock', novelId: `mock-check-${RUN}`, origin: MOCK, title: '' });
  const cp = new CheckPipeline({ store, engine, makeClient, log: quiet });
  const r = await cp.runBook(CHECK_KEY);
  assert.equal(r.stats.pairs, 6, JSON.stringify(r.stats));
  assert.deepEqual(r.stats.codes, {
    FOREIGN_CHAR_RESIDUE: 1,
    SIMILARITY: 1,
    GLOSSARY: 1,
    LINE_COUNT_MISMATCH: 1,
  }, JSON.stringify(r.stats.codes));
  assert.ok(r.stats.samples.length >= 4, JSON.stringify(r.stats.samples.length));
  assert.equal(r.stats.warningsStored, 4, JSON.stringify(r.stats));
  const runs = store.listRuns(10).filter((x) => x.job === 'check');
  assert.ok(runs.length >= 1 && runs[0].stats.codes, JSON.stringify(runs.map((x) => x.job)));
});
await t('check：警告落库可查（summary + 明细 + 重跑全量替换）', async () => {
  const summary = store.warningSummary(CHECK_KEY);
  assert.equal(summary.total, 4, JSON.stringify(summary));
  assert.equal(summary.counts.GLOSSARY, 1, JSON.stringify(summary.counts));
  const rows = store.listWarnings(CHECK_KEY, { limit: 50 });
  assert.equal(rows.length, 4);
  const g = rows.find((w) => w.code === 'GLOSSARY');
  assert.ok(g && g.lineNo >= 1 && g.detail === 'ローズ', JSON.stringify(g));
  const residue = rows.find((w) => w.code === 'FOREIGN_CHAR_RESIDUE');
  assert.ok(residue && residue.evidence && Array.isArray(residue.evidence.fragments), JSON.stringify(residue));
  // 重跑（只过滤 GLOSSARY）→ 落库仍为全量（onHit 不受 codes 过滤）
  const cp = new CheckPipeline({ store, engine, makeClient, log: quiet });
  await cp.runBook(CHECK_KEY, { options: { codes: ['GLOSSARY'] } });
  assert.equal(store.warningSummary(CHECK_KEY).total, 4, JSON.stringify(store.warningSummary(CHECK_KEY)));
});
await t('check：--propose 出 quality 提案、--codes 过滤', async () => {
  const cp = new CheckPipeline({ store, engine, makeClient, log: quiet });
  const r = await cp.runBook(CHECK_KEY, { options: { propose: true, codes: ['GLOSSARY'], limit: 10 } });
  assert.deepEqual(r.stats.codes, { GLOSSARY: 1 }, JSON.stringify(r.stats.codes));
  assert.ok(r.proposalId > 0, JSON.stringify(r));
  assert.ok(store.listProposals(CHECK_KEY).some((x) => x.kind === 'quality'));
});
await t('控制面：/run 支持 job=check', async () => {
  const cp = new CheckPipeline({ store, engine, makeClient, log: quiet });
  const server = await startServer({ store, pipeline: null, glossaryPipeline: null, checkPipeline: cp, scheduler: null, port: 7347, log: quiet });
  const r = await fetch('http://127.0.0.1:7347/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookKey: CHECK_KEY, job: 'check' }),
  }).then((x) => x.json());
  assert.equal(r.job, 'check', JSON.stringify(r));
  let state = '';
  for (let i = 0; i < 60; i += 1) {
    const list = await fetch('http://127.0.0.1:7347/runs').then((x) => x.json());
    const item = list.runs.find((x) => x.id === r.id);
    if (item && (item.state === 'done' || item.state === 'failed')) { state = item.state; break; }
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(state, 'done');
  server.close();
});

console.log('== 保护规则预设（对齐 LG text_preserve 库） ==');
const PRESET_KEY = `web:mock/preset-${RUN}`;
await t('默认 base 生效；prep 版剔除 checkOnly（空白符/URI 不进预处理链）', () => {
  const all = effectivePreserveRules(store, PRESET_KEY);
  assert.equal(all.preset, 'base', JSON.stringify(all.preset));
  assert.ok(all.rules.some((r) => r.preset === 'base' && r.pattern === '<br>'), JSON.stringify(all.rules.map((r) => r.pattern)));
  assert.ok(all.rules.some((r) => r.checkOnly), '检查版含 checkOnly 项');
  const prep = effectivePreserveRules(store, PRESET_KEY, { forPrep: true });
  assert.ok(prep.rules.some((r) => r.pattern === '<br>'), 'prep 保留 <br>');
  assert.ok(!prep.rules.some((r) => r.checkOnly), 'prep 剔除 checkOnly');
});
await t('用户规则叠加；同 pattern 以用户规则为准', () => {
  const userRuleId = store.addRule({ bookKey: PRESET_KEY, kind: 'text_preserve', pattern: '【用户段】', replacement: '', regex: 0, case_sensitive: 0, enabled: 1, priority: 50 });
  const overrideId = store.addRule({ bookKey: PRESET_KEY, kind: 'text_preserve', pattern: '<br>', replacement: '', regex: 0, case_sensitive: 0, enabled: 1, priority: 50 });
  const eff = effectivePreserveRules(store, PRESET_KEY);
  assert.ok(eff.rules.some((r) => r.pattern === '【用户段】' && !r.preset), '用户规则并入');
  const br = eff.rules.filter((r) => r.pattern === '<br>');
  assert.equal(br.length, 1, '同 pattern 去重');
  assert.ok(!br[0].preset, '用户规则覆盖预设条目');
  store.deleteRule(userRuleId);
  store.deleteRule(overrideId);
});
await t("preset:'none' → 只剩用户规则（预设全关）", () => {
  const id = store.addRule({ bookKey: PRESET_KEY, kind: 'text_preserve', pattern: '【仅用户】', replacement: '', regex: 0, case_sensitive: 0, enabled: 1, priority: 50 });
  store.setConfig('textPreserve', { preset: 'none' });
  const eff = effectivePreserveRules(store, PRESET_KEY);
  assert.equal(eff.preset, 'none');
  assert.ok(eff.rules.every((r) => !r.preset), JSON.stringify(eff.rules));
  assert.ok(eff.rules.some((r) => r.pattern === '【仅用户】'));
  store.deleteRule(id);
});
await t('kag 层可选叠加（base + kag；含 \\p{Script} 的 unicode 规则）', () => {
  store.setConfig('textPreserve', { preset: 'kag' });
  const eff = effectivePreserveRules(store, PRESET_KEY);
  assert.equal(eff.preset, 'kag');
  assert.ok(eff.rules.some((r) => r.pattern === '<br>' && r.preset === 'base'), 'base 恒用');
  assert.ok(eff.rules.some((r) => r.preset === 'kag' && r.unicode === true), JSON.stringify(eff.rules.filter((r) => r.preset === 'kag').map((r) => r.pattern)));
  store.setConfig('textPreserve', { preset: 'base' });
});
await t('processorFromStore：所选预设进入预处理链（kag {} 命令保护、post 还原）', () => {
  store.setConfig('textPreserve', { preset: 'kag' });
  const proc = processorFromStore(store, PRESET_KEY);
  const pre = proc.pre('前{=2.3}后');
  assert.ok(pre.ctx && pre.ctx.preserves.includes('{=2.3}'), JSON.stringify(pre));
  assert.ok(pre.text.includes('\uE100'), pre.text);
  const post = proc.post(pre.text.replace('\uE1000\uE101', 'X'), pre.ctx);   // 模拟译文带回占位符
  assert.ok(post.text.includes('{=2.3}'), post.text);
  assert.equal(post.fellBack, false, JSON.stringify(post));
  store.setConfig('textPreserve', { preset: 'base' });
});
await t('/settings 预设往返：合法保存、非法回退 base', async () => {
  const srv = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, makeClient, engine, port: 7373, log: quiet });
  const S2 = 'http://127.0.0.1:7373';
  await fetch(`${S2}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ textPreserve: { preset: 'rpgmaker' } }) });
  let s = await fetch(`${S2}/settings`).then((r) => r.json());
  assert.equal(s.settings.textPreserve.preset, 'rpgmaker', JSON.stringify(s.settings.textPreserve));
  assert.ok(s.settings.textPreserve.presets.some((p) => p.name === 'rpgmaker' && p.count === 18), JSON.stringify(s.settings.textPreserve.presets));
  await fetch(`${S2}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ textPreserve: { preset: 'bogus' } }) });
  s = await fetch(`${S2}/settings`).then((r) => r.json());
  assert.equal(s.settings.textPreserve.preset, 'base', '非法值回退 base');
  const rulesResp = await fetch(`${S2}/rules`).then((r) => r.json());
  assert.ok(rulesResp.textPreserve && Array.isArray(rulesResp.textPreserve.presets), 'GET /rules 带预设清单');
  srv.close();
});
await t('/settings 翻译上下文往返 + 取值夹紧（0–20；非法忽略）', async () => {
  const srv = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, makeClient, engine, port: 7376, log: quiet });
  const S3 = 'http://127.0.0.1:7376';
  const postCtx = (body) => fetch(`${S3}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ translate: body }) });
  const getCtx = async () => (await fetch(`${S3}/settings`).then((r) => r.json())).settings.translate;
  // 「全新实例默认 0/0」由纯函数与管线用例覆盖（关闭态用户消息逐字一致）；这里先归零再验往返与夹紧
  await postCtx({ contextBefore: 0, contextAfter: 0 });
  let tx = await getCtx();
  assert.deepEqual(tx, { contextBefore: 0, contextAfter: 0 }, '0 = 关闭');
  await postCtx({ contextBefore: 2, contextAfter: 1 });
  tx = await getCtx();
  assert.deepEqual(tx, { contextBefore: 2, contextAfter: 1 });
  await postCtx({ contextBefore: 999, contextAfter: -5 });
  tx = await getCtx();
  assert.deepEqual(tx, { contextBefore: 20, contextAfter: 0 }, '999→20、-5→0');
  await postCtx({ contextBefore: 'x' });
  tx = await getCtx();
  assert.deepEqual(tx, { contextBefore: 20, contextAfter: 0 }, '非法值忽略（保留原值）');
  await postCtx({ contextBefore: 0, contextAfter: 0 });
  assert.deepEqual(await getCtx(), { contextBefore: 0, contextAfter: 0 }, '关回去');
  assert.equal(store.getConfig('translate').contextBefore, 0, '落 config.translate');
  srv.close();
});
await t('质检集成：默认预设下 <br> 丢失 → TEXT_PRESERVE（无需用户规则）', () => {
  const rules = effectivePreserveRules(store, PRESET_KEY).rules;
  const report = checkAligned({
    pairs: [{ jp: '甲<br>乙', zh: '甲乙', chapterId: 'x', chapter: 'x' }],
    glossary: {}, rules, limit: 5,
  });
  assert.equal(report.codes.TEXT_PRESERVE, 1, JSON.stringify(report.codes));
});

console.log('== 文本处理链（P3：规则接线） ==');
await t('后替换规则在翻译落库前生效（【模拟译】→【译】）', async () => {
  const key = `web:mock/mock-trans-proc-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-proc-${RUN}`, origin: MOCK, title: '' });
  const ruleId = store.addRule({ bookKey: '', kind: 'post_replacement', pattern: '【模拟译】', replacement: '【译】', regex: 0, enabled: 1, priority: 10 });
  try {
    const p = mkPipeline({});
    const r = await p.runBook(key);
    assert.ok(r.stats.uploaded >= 1, JSON.stringify(r.stats));
    const stats = await mockStats();
    const preview = (stats.lastChapterUpload && stats.lastChapterUpload.preview) || [];
    assert.ok(preview.length > 0 && preview.every((line) => line.includes('【译】') && !line.includes('【模拟译】')), JSON.stringify(preview));
  } finally {
    store.deleteRule(ruleId);
  }
});
console.log('== 提示词模板（P4） ==');
await t('全局 base 覆盖生效（协议段仍由代码注入），clear 后回默认', async () => {
  const key = `web:mock/mock-trans-prompt-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-prompt-${RUN}`, origin: MOCK, title: '' });
  store.setPrompt('', 'base', '【自定义风格】{format_rules}');
  try {
    await mkPipeline({}).runBook(key);
    const stats = await mockStats();
    assert.ok(stats.lastTranslate.system.includes('【自定义风格】'), stats.lastTranslate.system);
    assert.ok(stats.lastTranslate.system.includes('行数必须要和原文相等'), stats.lastTranslate.system);
  } finally {
    store.clearPrompt('', 'base');
  }
  const key2 = `web:mock/mock-trans-prompt2-${RUN}`;
  store.upsertBook({ key: key2, kind: 'web', providerId: 'mock', novelId: `mock-trans-prompt2-${RUN}`, origin: MOCK, title: '' });
  await mkPipeline({}).runBook(key2);
  const stats2 = await mockStats();
  assert.ok(!stats2.lastTranslate.system.includes('【自定义风格】'), stats2.lastTranslate.system);
  assert.ok(stats2.lastTranslate.system.includes('轻小说翻译者'), stats2.lastTranslate.system);
});
await t('thinking 槽注入用户消息（mock 侧可见）', async () => {
  const key = `web:mock/mock-trans-prompt3-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-prompt3-${RUN}`, origin: MOCK, title: '' });
  store.setPrompt('', 'thinking', '先在心里分析，不要输出分析过程。');
  try {
    await mkPipeline({}).runBook(key);
    const stats = await mockStats();
    assert.ok(stats.lastTranslate.userHead.includes('思考指引'), stats.lastTranslate.userHead);
    assert.ok(stats.lastTranslate.userHead.includes('#1:'), stats.lastTranslate.userHead);
  } finally {
    store.clearPrompt('', 'thinking');
  }
});

console.log('== LG 术语表互通（P5） ==');
const IMPORT_KEY = `web:mock/mock-import-${RUN}`;
await t('import：分辨率/门槛/regex 分流；dry-run 不写站点', async () => {
  const book = { key: IMPORT_KEY, kind: 'web', providerId: 'mock', novelId: `mock-import-${RUN}`, origin: MOCK, title: '' };
  store.upsertBook(book);
  const client = makeClient(book);
  const file = path.join(TEST_ROOT, 'lg-import.json');
  fs.writeFileSync(file, JSON.stringify([
    { src: 'アルテ', dst: '阿尔蒂', info: '女性' },
    { src: 'ローズ', dst: '罗丝琳', info: '女性', case_sensitive: true },
    { src: 'rem0', dst: 'XX', info: '' },
    { src: 'レ.*ス', dst: '替换', regex: true },
  ]), 'utf8');
  try {
    const parsed = parseLgGlossary(fs.readFileSync(file, 'utf8'));
    const current = await client.getGlossary(book);
    const plan = planImport({ entries: parsed.entries, currentGlossary: current, engine });
    assert.equal(plan.additions.length, 2, JSON.stringify(plan));
    assert.equal(plan.skipped.length, 1, JSON.stringify(plan.skipped));
    assert.equal(plan.regexRules.length, 1, JSON.stringify(plan.regexRules));
    const stats = await mockStats();
    assert.notEqual(stats.lastGlossaryPut && stats.lastGlossaryPut.path, `/api/novel/mock/mock-import-${RUN}/glossary`, 'dry-run 不应写站点');
  } finally {
    fs.unlinkSync(file);
  }
});
await t('import：apply 快照 + PUT + 回读校验（值带 #备注）', async () => {
  const book = store.getBook(IMPORT_KEY);
  const client = makeClient(book);
  const file = path.join(TEST_ROOT, 'lg-import2.json');
  fs.writeFileSync(file, JSON.stringify([
    { src: 'アルテ', dst: '阿尔蒂', info: '女性' },
    { src: 'ローズ', dst: '罗丝琳', info: '女性', case_sensitive: true },
  ]), 'utf8');
  try {
    const parsed = parseLgGlossary(fs.readFileSync(file, 'utf8'));
    const current = await client.getGlossary(book);
    const plan = planImport({ entries: parsed.entries, currentGlossary: current, engine });
    const result = await applyImport({ store, client, book, plan, currentGlossary: current, note: 'e2e' });
    assert.equal(result.applied, 2, JSON.stringify(result));
    assert.equal(result.verified, true, JSON.stringify(result));
    assert.ok(store.listSnapshots(IMPORT_KEY).length >= 1);
    const stats = await mockStats();
    assert.equal(stats.lastGlossaryPut.body['アルテ'], '阿尔蒂 #女性', JSON.stringify(stats.lastGlossaryPut.body));
  } finally {
    fs.unlinkSync(file);
  }
});
await t('export：现术语表 → LG JSON，往返导入 diff 为空', async () => {
  const book = store.getBook(IMPORT_KEY);
  const client = makeClient(book);
  const current = await client.getGlossary(book);
  const list = toLgGlossary(current, engine);
  const alice = list.find((x) => x.src === 'アルテ');
  assert.ok(alice && alice.dst === '阿尔蒂' && alice.info === '女性', JSON.stringify(list));
  const { entries } = parseLgGlossary(JSON.stringify(list));
  const plan = planImport({ entries, currentGlossary: current, engine });
  assert.equal(plan.additions.length + plan.updates.length, 0, JSON.stringify(plan));
});

console.log('== 控制台 GUI（/ui + 设置/规则/提示词/书籍 CRUD + CORS 白名单） ==');
await t('/ui 返回页面；设置读写热更新调度器', async () => {
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('u1', 'uk1')], maxInFlight: 1 } });
  const server = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, scheduler: sch, port: 7348, log: quiet });
  try {
    const ui = await fetch('http://127.0.0.1:7348/ui');
    assert.equal(ui.status, 200);
    const uiHtml = await ui.text();
    assert.ok(uiHtml.includes('NTR Daemon'), '页面内容');
    // 助手界面书籍名可点击打开站点页面（agentBookSiteUrl 生成链接 + .agent-book-link 样式）
    assert.ok(uiHtml.includes('function agentBookSiteUrl') && uiHtml.includes('agent-book-link'), '助手书籍名链接');
    const settings = await fetch('http://127.0.0.1:7348/settings').then((r) => r.json());
    assert.equal(settings.ok, true);
    assert.ok(Array.isArray(settings.settings.workers) && settings.settings.workers[0].key.includes('…'), JSON.stringify(settings.settings.workers));
    const saved = await fetch('http://127.0.0.1:7348/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llm: { maxInFlight: 3, transportRetries: 2, maxPromptChars: 9000, strictPrompt: false, rpm: 0 } }),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.equal(sch.stats().maxInFlight, 3, '调度器热更新');
    assert.equal(store.getConfig('llm').maxPromptChars, 9000);
  } finally { server.close(); }
});
await t('规则 / 提示词 / 书籍 的 HTTP CRUD', async () => {
  const server = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, scheduler: null, port: 7349, log: quiet });
  const base = 'http://127.0.0.1:7349';
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const added = await post('/rules', { action: 'add', kind: 'post_replacement', pattern: 'GUI_X', replacement: 'GUI_Y' });
    assert.ok(added.id > 0);
    let rules = (await fetch(base + '/rules').then((r) => r.json())).rules;
    assert.ok(rules.some((x) => x.id === added.id && x.enabled === 1));
    await post('/rules', { action: 'toggle', id: added.id, enabled: false });
    rules = (await fetch(base + '/rules').then((r) => r.json())).rules;
    assert.equal(rules.find((x) => x.id === added.id).enabled, 0);
    await post('/rules', { action: 'delete', id: added.id });
    rules = (await fetch(base + '/rules').then((r) => r.json())).rules;
    assert.ok(!rules.some((x) => x.id === added.id));

    await post('/prompts', { bookKey: '', slot: 'base', text: '界面风格。{format_rules}' });
    const prompts = await fetch(base + '/prompts?book=').then((r) => r.json());
    assert.ok(prompts.rows.some((x) => x.slot === 'base' && x.text.includes('界面风格')));
    assert.ok(prompts.formatRules && prompts.defaults.base.includes('{format_rules}'));
    await post('/prompts', { action: 'clear', bookKey: '', slot: 'base' });
    assert.ok(!(await fetch(base + '/prompts?book=').then((r) => r.json())).rows.some((x) => x.slot === 'base'));

    const bad = await post('/prompts', { bookKey: '', slot: 'nope', text: 'x' });
    assert.equal(bad.ok, false, '非法 slot 拒绝');

    const bookAdded = await post('/books', { action: 'add', url: 'https://n.novelia.cc/novel/syosetu/n0000gui' });
    assert.equal(bookAdded.key, 'web:syosetu/n0000gui');
    assert.ok(store.getBook('web:syosetu/n0000gui'), '登记落库');
    await post('/books', { action: 'forget', key: 'web:syosetu/n0000gui' });
    assert.equal(store.getBook('web:syosetu/n0000gui'), null, '忘记生效');
  } finally { server.close(); }
});
await t('/books refresh-titles：按 keys+offset 分页从站点补空标题', async () => {
  const RUNB = 'titlerefresh' + Date.now();
  const k1 = 'web:mock/' + RUNB + '-a';
  const k2 = 'web:mock/' + RUNB + '-b';
  const k3 = 'wenku:wk-' + RUNB;
  store.upsertBook({ key: k1, kind: 'web', providerId: 'mock', novelId: RUNB + '-a', origin: MOCK, title: '' });
  store.upsertBook({ key: k2, kind: 'web', providerId: 'mock', novelId: RUNB + '-b', origin: MOCK, title: '' });
  store.upsertBook({ key: k3, kind: 'wenku', providerId: '', novelId: 'wk-' + RUNB, origin: MOCK, title: '' });
  const srv = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, scheduler: null, makeClient, engine, port: 7383, log: quiet });
  const bs = 'http://127.0.0.1:7383';
  const postB = (body) => fetch(bs + '/books', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const keys = [k1, k2, k3];
    let offset = 0, calls = 0, updated = 0;
    while (calls++ < 10) {
      const r = await postB({ action: 'refresh-titles', keys, offset, limit: 2 });
      assert.equal(r.ok, true);
      updated += r.updated;
      offset = r.nextOffset;
      if (r.done) break;
    }
    assert.equal(updated, 3, '三本都应从站点补上标题');
    assert.equal(store.getBook(k1).title, 'mock 测试书', 'web 书名已补');
    assert.equal(store.getBook(k3).title, 'mock 测试书', '文库书名已补');
    // 已补过的再刷 → unchanged（不会反复重选空标题书）
    const again = await postB({ action: 'refresh-titles', keys: [k1] });
    assert.equal(again.updated, 0);
    assert.equal(again.unchanged, 1);
    // 缺 keys → 400
    const badB = await postB({ action: 'refresh-titles', keys: [] });
    assert.equal(badB.ok, false);
  } finally {
    srv.close();
    store.forgetBook(k1); store.forgetBook(k2); store.forgetBook(k3);
  }
});
await t('CORS 白名单：站点/本机放行，其它 Origin 的写请求 403', async () => {
  const server = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, scheduler: null, port: 7350, log: quiet });
  const base = 'http://127.0.0.1:7350';
  try {
    const allowed = await fetch(base + '/settings', { headers: { Origin: 'https://n.novelia.cc' } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://n.novelia.cc');
    const denied = await fetch(base + '/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}',
    });
    assert.equal(denied.status, 403, JSON.stringify(await denied.json()));
    const pre = await fetch(base + '/run', {
      method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(pre.status, 403);
    const okRead = await fetch(base + '/ui');
    assert.equal(okRead.status, 200, '同源/无 Origin 直连不受影响');
  } finally { server.close(); }
});

console.log('== Agent（A1：循环 / 工具派发 / 审批 / 中止，真实 HTTP） ==');
await t('新进程从数据库恢复助手全局窗口，超限先于模型调用失败', async () => {
  const db = path.join(TEST_ROOT, 'agent-budget.db');
  const saved = new Store(db);
  saved.setConfig('agent', { maxContextTokens: 2048 });
  const session = saved.createAgentSession({ title: '预算' });
  saved.close();
  const input = '文'.repeat(2100);
  const child = spawn(process.execPath, ['daemon/index.mjs', 'agent', '--db', db, '--session', session, '--message', input],
    { cwd: repoRoot, stdio: 'ignore', timeout: 15000 });
  assert.equal(await new Promise((resolve, reject) => child.on('error', reject).on('exit', resolve)), 0);
  const reopened = new Store(db);
  try {
    const rows = reopened.listAgentMessages(session);
    assert.equal(rows[0].content, input);
    assert.match(rows.at(-1).content, /可用上限 2048/);
  } finally { reopened.close(); }
});
await t('agent：模型返回 tool_calls → 执行工具 → 最终答复（用量落库、mock 记录 tools 请求体）', async () => {
  const scheduler = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('ag1', 'agkey1', `?toolcall=doing&toolargs=${encodeURIComponent('{"text":"mock 进度"}')}`)], maxInFlight: 1 },
  });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({ store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [doingTool], log: quiet });
  const sessionId = store.createAgentSession({ bookKey: '', title: 'e2e' });
  const events = [];
  const r = await loop.runTurn(sessionId, '打个招呼', { onEvent: (e) => events.push(e) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(String(r.content).includes('完成（mock）'), r.content);
  const stats = await mockStats();
  assert.equal(stats.lastToolTurn.hasTools, true, JSON.stringify(stats.lastToolTurn));
  assert.ok(stats.lastTools.includes('doing'), JSON.stringify(stats.lastTools));
  assert.equal(stats.lastToolCall.name, 'doing');
  const doingEvent = events.find((e) => e.type === 'doing');
  assert.ok(doingEvent && doingEvent.text === 'mock 进度', JSON.stringify(events.map((e) => e.type)));
  const roles = store.listAgentMessages(sessionId).map((x) => x.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'assistant'], JSON.stringify(roles));
  assert.ok(store.agentSessionUsage(sessionId).requests >= 1, JSON.stringify(store.agentSessionUsage(sessionId)));
});
await t('agent：审批 allow → 执行；reject → approval_denied 且不执行', async () => {
  let executed = 0;
  const writeTool = {
    name: 'write_probe', description: '写探针', parameters: { type: 'object', properties: {} },
    requiresApproval: true, preview: () => ({ diff: 'probe' }),
    async execute() { executed += 1; return { ok: true, wrote: 1 }; },
  };
  const scheduler = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('ag2', 'agkey2', '?toolcall=write_probe')], maxInFlight: 1 },
  });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({ store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [writeTool], log: quiet });
  const allowSession = store.createAgentSession({ bookKey: '', title: 'allow' });
  const allowEvents = [];
  await loop.runTurn(allowSession, '写一下', {
    onEvent: (e) => { allowEvents.push(e.type); if (e.type === 'decision') setTimeout(() => loop.resolveDecision(e.decisionId, 'allowed'), 0); },
  });
  assert.equal(executed, 1, JSON.stringify(allowEvents));
  const rejectSession = store.createAgentSession({ bookKey: '', title: 'reject' });
  await loop.runTurn(rejectSession, '再写', {
    onEvent: (e) => { if (e.type === 'decision') setTimeout(() => loop.resolveDecision(e.decisionId, 'rejected'), 0); },
  });
  assert.equal(executed, 1, '拒绝后不应执行');
  const toolRow = store.listAgentMessages(rejectSession).find((x) => x.role === 'tool');
  assert.ok(toolRow.content.includes('approval_denied'), toolRow.content);
  assert.ok(!allowEvents.includes('question'));
});
await t('agent：stop() 中止挂起中的追问（decision 取消 + 轮次 aborted）', async () => {
  const scheduler = new LlmScheduler({
    engine, store, log: quiet,
    options: { workers: [mkW('ag3', 'agkey3', '?toolcall=ask_user&toolargs=' + encodeURIComponent('{"question":"选哪个？","options":[{"id":"a","label":"A"}]}'))], maxInFlight: 1 },
  });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({ store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [askUserTool], log: quiet });
  const sessionId = store.createAgentSession({ bookKey: '', title: 'abort' });
  let questionId = null;
  const pending = loop.runTurn(sessionId, '问一下', { onEvent: (e) => { if (e.type === 'question') questionId = e.decisionId; } });
  for (let i = 0; i < 50 && questionId === null; i += 1) await new Promise((res) => setTimeout(res, 50));
  assert.ok(questionId, '应产生提问');
  assert.equal(loop.stop(sessionId), true);
  const r = await pending;
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(/abort/i.test(r.error), JSON.stringify(r));
  assert.equal(store.getPendingAgentDecision(sessionId), null, '决定应被取消');
  assert.equal(store.getAgentSession(sessionId).state, 'idle');
});
await t('agent：ask_user 超时默认选第一项（LG 行为：decision allowed + 回填 selected）', async () => {
  const q = '?toolcall=ask_user&toolargs=' + encodeURIComponent('{"question":"选哪个？","options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}');
  const scheduler = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('ag4', 'agkey4', q)], maxInFlight: 1 } });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({
    store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [askUserTool], log: quiet,
    options: { decisionTimeoutMs: 1500 },   // 默认 questionDefaultFirst=true
  });
  const sessionId = store.createAgentSession({ bookKey: '', title: 'timeout-default' });
  let questionId = null;
  const r = await loop.runTurn(sessionId, '问一下', { onEvent: (e) => { if (e.type === 'question') questionId = e.decisionId; } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(questionId, '应产生提问');
  const toolRow = store.listAgentMessages(sessionId).find((x) => x.role === 'tool');
  const parsed = JSON.parse(toolRow.content);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.result.answer.selected, 'a', JSON.stringify(parsed.result));
  assert.equal(parsed.result.answer.reason, 'timeout_default', JSON.stringify(parsed.result));
  assert.equal(store.getAgentDecision(questionId).status, 'allowed');
  assert.equal(store.getPendingAgentDecision(sessionId), null);
});
await t('agent：ask_user 超时关闭默认项 → 维持取消（ask_cancelled）', async () => {
  const q = '?toolcall=ask_user&toolargs=' + encodeURIComponent('{"question":"选哪个？","options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}');
  const scheduler = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('ag5', 'agkey5', q)], maxInFlight: 1 } });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({
    store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [askUserTool], log: quiet,
    options: { decisionTimeoutMs: 1500, questionDefaultFirst: false },
  });
  const sessionId = store.createAgentSession({ bookKey: '', title: 'timeout-cancel' });
  let questionId = null;
  const r = await loop.runTurn(sessionId, '问一下', { onEvent: (e) => { if (e.type === 'question') questionId = e.decisionId; } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const toolRow = store.listAgentMessages(sessionId).find((x) => x.role === 'tool');
  const parsed = JSON.parse(toolRow.content);
  assert.equal(parsed.result.ok, false, JSON.stringify(parsed));
  assert.equal(parsed.result.error, 'ask_cancelled', JSON.stringify(parsed));
  assert.equal(store.getAgentDecision(questionId).status, 'cancelled');
});

console.log('== Agent 只读工具（A2：技能目录 + 书/正文/译文/质检，真实 HTTP） ==');
const readToolSet = [...createReadTools({ store, engine, makeClient, log: quiet }), doingTool, askUserTool];
const skillCatalog = createSkillCatalog({ roots: [path.join(repoRoot, 'skills')], log: quiet });
const runToolOnce = async (toolName, args, { books = null } = {}) => {
  const q = `?toolcall=${toolName}&toolargs=${encodeURIComponent(JSON.stringify(args || {}))}`;
  const scheduler = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW(`rt-${toolName}`, 'rtkey', q)], maxInFlight: 1 } });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({
    store, chat: llm.chat, takeUsage: llm.takeUsage, tools: readToolSet, log: quiet,
    options: { deps: { engine, makeClient, skills: skillCatalog } },
  });
  const sessionId = store.createAgentSession({ bookKey: '', title: `tool:${toolName}` });
  const r = await loop.runTurn(sessionId, `执行 ${toolName}`, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const toolRow = store.listAgentMessages(sessionId).find((x) => x.role === 'tool');
  const parsed = JSON.parse(toolRow.content);
  if (books) assert.ok(parsed.ok === true, JSON.stringify(parsed));
  return parsed;
};
await t('list_books：返回已登记书目（含 key/进度）', async () => {
  const parsed = await runToolOnce('list_books', {}, { books: true });
  assert.ok(parsed.result.count >= 1, JSON.stringify(parsed));
  assert.ok(parsed.result.books.some((b) => b.key === `web:mock/${TRANS_BOOK}`), JSON.stringify(parsed.result.books.map((b) => b.key)));
});
await t('list_chapters：web 目录（章数/chapterId/标题/原文时间/书籍同步时间）', async () => {
  const catBook = `mock-trans-cat-${RUN}`;
  store.upsertBook({ key: `web:mock/${catBook}`, kind: 'web', providerId: 'mock', novelId: catBook, origin: MOCK, title: '' });
  const parsed = await runToolOnce('list_chapters', { book: `web:mock/${catBook}`, limit: 10 }, { books: true });
  assert.equal(parsed.result.totalChapters, 3, JSON.stringify(parsed.result));
  assert.equal(parsed.result.count, 3);
  assert.equal(parsed.result.truncated, false);
  assert.equal(parsed.result.bookUpdatedAt, 1700000000, JSON.stringify(parsed.result));
  const first = parsed.result.chapters[0];
  assert.equal(first.chapterId, 't1', JSON.stringify(first));
  assert.ok(first.titleJp.includes('章 t1'), JSON.stringify(first));
  assert.ok(Number.isFinite(Number(first.sourceCreateAt)), JSON.stringify(first));
});
await t('list_chapters：分页与截断标记', async () => {
  const catBook = `mock-trans-cat-${RUN}`;
  const parsed = await runToolOnce('list_chapters', { book: `web:mock/${catBook}`, offset: 1, limit: 1 }, { books: true });
  assert.equal(parsed.result.totalChapters, 3);
  assert.equal(parsed.result.count, 1);
  assert.equal(parsed.result.truncated, true);
  assert.equal(parsed.result.chapters[0].chapterId, 't2', JSON.stringify(parsed.result.chapters));
});
await t('list_chapters：文库卷过滤（volumeId）', async () => {
  store.upsertBook({ key: 'wenku:mock-src', kind: 'wenku', providerId: '', novelId: 'mock-src', origin: MOCK, title: '' });
  const parsed = await runToolOnce('list_chapters', { book: 'wenku:mock-src' }, { books: true });
  assert.equal(parsed.result.totalChapters, 2, JSON.stringify(parsed.result));
  assert.ok(parsed.result.chapters.every((c) => c.volumeId === 'v1'), '文库目录带卷归属');
  const one = await runToolOnce('list_chapters', { book: 'wenku:mock-src', volumeId: 'v1' }, { books: true });
  assert.equal(one.result.totalChapters, 2, JSON.stringify(one.result));
  const other = await runToolOnce('list_chapters', { book: 'wenku:mock-src', volumeId: 'v9' }, { books: true });
  assert.equal(other.result.totalChapters, 0);
  assert.equal(other.result.count, 0);
});
await t('read_chapter：单章原文+译文（按段对齐）', async () => {
  const catBook = `mock-trans-cat-${RUN}`;
  store.upsertBook({ key: `web:mock/${catBook}`, kind: 'web', providerId: 'mock', novelId: catBook, origin: MOCK, title: '' });
  const parsed = await runToolOnce('read_chapter', { book: `web:mock/${catBook}`, chapterId: 't1', limit: 10 }, { books: true });
  assert.equal(parsed.result.totalParagraphs, 6, JSON.stringify(parsed.result));
  assert.equal(parsed.result.count, 6);
  assert.equal(parsed.result.paragraphs[0].n, 1);
  assert.ok(parsed.result.paragraphs[0].jp.includes('アリス'), JSON.stringify(parsed.result.paragraphs[0]));
  assert.equal(parsed.result.paragraphs[0].zh, '', '未译章译文为空串');
  assert.equal(parsed.result.glossaryId, 'g-current');
  assert.equal(parsed.result.translationCurrent, false, '未译章不是当前术语表译文');
});
await t('read_chapter：已译章回读提交内容并判定 translationCurrent', async () => {
  const catBook = `mock-trans-cat-${RUN}`;
  store.upsertBook({ key: `web:mock/${catBook}`, kind: 'web', providerId: 'mock', novelId: catBook, origin: MOCK, title: '' });
  await mkPipeline({}).runBook(`web:mock/${catBook}`);
  const parsed = await runToolOnce('read_chapter', { book: `web:mock/${catBook}`, chapterId: 't1', limit: 10 }, { books: true });
  assert.ok(parsed.result.paragraphs[0].zh.includes('模拟译'), JSON.stringify(parsed.result.paragraphs[0]));
  assert.equal(parsed.result.translationCurrent, true, '已用当前术语表 → translationCurrent=true');
});
await t('read_book：文库逐章取文并按行窗口返回（带总行数/截断标记）', async () => {
  store.upsertBook({ key: 'wenku:mock-src', kind: 'wenku', providerId: '', novelId: 'mock-src', origin: MOCK, title: '' });
  const parsed = await runToolOnce('read_book', { book: 'wenku:mock-src', offset: 0, limit: 5, maxChars: 4000 }, { books: true });
  assert.ok(parsed.result.totalLines >= 30, JSON.stringify(parsed.result));
  assert.equal(parsed.result.lines[0].n, 1);
  assert.ok(parsed.result.lines[0].text.includes('アリス'), JSON.stringify(parsed.result.lines[0]));
  assert.ok(parsed.result.count >= 1 && parsed.result.count <= 5);
});
await t('read_translations：返回对齐对窗口（原文+译文）', async () => {
  const parsed = await runToolOnce('read_translations', { book: 'wenku:mock-src', offset: 0, limit: 3 }, { books: true });
  assert.ok(parsed.result.total >= 20, JSON.stringify(parsed.result));
  assert.equal(parsed.result.pairs.length, 3);
  assert.ok(parsed.result.pairs[0].jp && parsed.result.pairs[0].zh, JSON.stringify(parsed.result.pairs[0]));
});
await t('quality_report：对 mock-check 出七码报告（只读）', async () => {
  const parsed = await runToolOnce('quality_report', { book: CHECK_KEY, limit: 5 }, { books: true });
  assert.ok(parsed.result.codes.GLOSSARY >= 1, JSON.stringify(parsed.result.codes));
  assert.ok(parsed.result.samples.length >= 1);
});
await t('list_warnings：读落库警告（摘要 + 明细 + 证据；无需重跑）', async () => {
  const parsed = await runToolOnce('list_warnings', { book: CHECK_KEY, limit: 10 }, { books: true });
  assert.equal(parsed.result.summary.total, 4, JSON.stringify(parsed.result.summary));
  assert.equal(parsed.result.summary.counts.GLOSSARY, 1, JSON.stringify(parsed.result.summary));
  const g = parsed.result.warnings.find((w) => w.code === 'GLOSSARY');
  assert.ok(g && g.detail === 'ローズ' && g.lineNo >= 1, JSON.stringify(g));
  const residue = parsed.result.warnings.find((w) => w.code === 'FOREIGN_CHAR_RESIDUE');
  assert.ok(residue && residue.evidence && Array.isArray(residue.evidence.fragments), JSON.stringify(residue));
});
await t('read_skill / list_skills：技能目录注入与读取（含 references 防护）', async () => {
  const list = await runToolOnce('list_skills', {}, { books: true });
  assert.ok(list.result.skills.some((s) => s.name === 'glossary-workflow'), JSON.stringify(list.result.skills.map((s) => s.name)));
  const read = await runToolOnce('read_skill', { name: 'glossary-workflow' }, { books: true });
  assert.ok(read.result.content.includes('写入门槛'), read.result.content.slice(0, 200));
  assert.ok(String(read.result.baseUrl).startsWith('file:'), JSON.stringify(read.result.baseUrl));
  assert.ok(read.result.baseUrl.endsWith('/'), read.result.baseUrl);
  const escape = await runToolOnce('read_skill', { name: 'glossary-workflow', path: '../x' });
  assert.equal(escape.ok, false, JSON.stringify(escape));
  assert.equal(escape.error, 'bad_path');
});
await t('list_snapshots：返回某书快照列表', async () => {
  store.upsertBook({ key: 'wenku:mock-boost', kind: 'wenku', providerId: '', novelId: 'mock-boost', origin: MOCK, title: '' });
  store.addSnapshot('wenku:mock-boost', { 'テスト': '测试' }, 'a2-e2e');
  const parsed = await runToolOnce('list_snapshots', { book: 'wenku:mock-boost' }, { books: true });
  assert.ok(parsed.result.count >= 1, JSON.stringify(parsed.result));
});

console.log('== Agent 执行/写入工具（A3：审批 + 单队列 + 快照/回读） ==');
const writeTools = createWriteTools();
const qTranslate = mkPipeline({});
const qCheck = new CheckPipeline({ store, engine, makeClient, log: quiet });
const qGlossary = new GlossaryPipeline({ store, engine, workers, makeClient, log: quiet });
const agentQueue = createJobQueue({
  resolveRunner: (job) => ({ translate: qTranslate, check: qCheck, glossary: qGlossary }[job]),
  log: quiet,
});
const agentSkills = createSkillCatalog({
  roots: [{ dir: path.join(TEST_ROOT, 'skills-user'), source: 'user' }, { dir: path.join(repoRoot, 'skills'), source: 'builtin' }],
  log: quiet,
});
const runWriteToolOnce = async (toolName, args, { approve = true, tools = writeTools } = {}) => {
  const q = `?toolcall=${toolName}&toolargs=${encodeURIComponent(JSON.stringify(args))}`;
  const scheduler = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW(`wt-${toolName}`, 'wtkey', q)], maxInFlight: 1 } });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const loop = createAgentLoop({
    store, chat: llm.chat, takeUsage: llm.takeUsage, tools: [...tools, doingTool], log: quiet,
    options: {
      deps: { engine, makeClient, skills: agentSkills, enqueue: (payload) => agentQueue.enqueue(payload) },
    },
  });
  const sessionId = store.createAgentSession({ bookKey: '', title: `wt:${toolName}` });
  const events = [];
  const r = await loop.runTurn(sessionId, `执行 ${toolName}`, {
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'decision') setTimeout(() => loop.resolveDecision(e.decisionId, approve ? 'allowed' : 'rejected'), 0);
    },
  });
  const toolRow = store.listAgentMessages(sessionId).find((x) => x.role === 'tool');
  return { r, parsed: JSON.parse(toolRow.content), events, sessionId };
};
await t('run_check：只读质检经单队列执行（无需审批）', async () => {
  const { parsed, events } = await runWriteToolOnce('run_check', { book: CHECK_KEY, limit: 5 });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.result.state, 'done', JSON.stringify(parsed.result));
  assert.ok(parsed.result.stats.codes.GLOSSARY >= 1, JSON.stringify(parsed.result.stats));
  assert.ok(!events.some((e) => e.type === 'decision'), '只读工具不应产生审批');
});
await t('run_translate：拒绝审批 → 不入队、不执行', async () => {
  const key = `web:mock/mock-trans-w-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-w-${RUN}`, origin: MOCK, title: '' });
  const before = agentQueue.list().length;
  const { parsed, events } = await runWriteToolOnce('run_translate', { book: key, level: 'expire', maxChapters: 1 }, { approve: false });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'approval_denied', JSON.stringify(parsed));
  assert.equal(agentQueue.list().length, before, '拒绝后不应入队');
  assert.ok(events.some((e) => e.type === 'decision' && e.preview && e.preview.action === '翻译并上传译文'));
});
await t('run_translate：放行 → 入队执行并回传 stats', async () => {
  const key = `web:mock/mock-trans-w-${RUN}`;
  const { parsed } = await runWriteToolOnce('run_translate', { book: key, level: 'expire', maxChapters: 1 });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.result.state, 'done', JSON.stringify(parsed.result));
  assert.ok(parsed.result.stats.uploaded >= 1, JSON.stringify(parsed.result.stats));
});
await t('glossary_apply：preview 给出真实 diff；放行后快照+写入+回读校验；拦截条目跳过', async () => {
  const key = `web:mock/mock-import-w-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-import-w-${RUN}`, origin: MOCK, title: '' });
  const { parsed, events } = await runWriteToolOnce('glossary_apply', {
    book: key,
    entries: [
      { src: 'アルテ', dst: '阿尔蒂', info: '女性' },
      { src: 'rem0', dst: '不该写', info: '' },
    ],
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.result.applied, 1, JSON.stringify(parsed.result));
  assert.equal(parsed.result.verified, true, JSON.stringify(parsed.result));
  assert.equal(parsed.result.skipped.length, 1, JSON.stringify(parsed.result.skipped));
  const decision = events.find((e) => e.type === 'decision');
  assert.ok(decision && decision.preview && decision.preview.additionsTotal === 1, JSON.stringify(decision && decision.preview));
  const stats = await mockStats();
  assert.ok(/mock-import-w/.test(stats.lastGlossaryPut.path) && stats.lastGlossaryPut.body['アルテ'] === '阿尔蒂 #女性', JSON.stringify(stats.lastGlossaryPut.body));
});
await t('glossary_rollback：回滚到先前快照（写前自动再存一份）', async () => {
  const key = `web:mock/mock-import-w-${RUN}`;
  const client = makeClient(store.getBook(key));
  const applied = await runWriteToolOnce('glossary_apply', { book: key, entries: [{ src: 'ローズ', dst: '罗丝琳', info: '' }] });
  assert.equal(applied.parsed.result.applied, 1, JSON.stringify(applied.parsed));
  const beforeRollback = await client.getGlossary(store.getBook(key));
  assert.ok(Object.keys(beforeRollback).includes('ローズ') && beforeRollback['アルテ'], JSON.stringify(beforeRollback));
  const targetId = store.listSnapshots(key)[0].id;   // 「ローズ」写入前的快照 = { アルテ }
  const rolled = await runWriteToolOnce('glossary_rollback', { book: key, snapshotId: targetId });
  assert.equal(rolled.parsed.ok, true, JSON.stringify(rolled.parsed));
  assert.equal(rolled.parsed.result.verified, true, JSON.stringify(rolled.parsed.result));
  assert.ok(rolled.parsed.result.autoSnapshotId > 0, '回滚前应自动存快照');
  const now = await client.getGlossary(store.getBook(key));
  assert.ok(!Object.keys(now).includes('ローズ'), JSON.stringify(now));
  assert.equal(now['アルテ'], '阿尔蒂 #女性', JSON.stringify(now));
});
await t('set_prompt / set_rule / delete_rule / close_proposal：本地写操作走审批或自动', async () => {
  const promptRun = await runWriteToolOnce('set_prompt', { bookKey: '', slot: 'thinking', text: '先自查一遍再回答。' });
  assert.equal(promptRun.parsed.ok, true, JSON.stringify(promptRun.parsed));
  assert.ok(store.listPrompts('').some((r) => r.slot === 'thinking' && r.text.includes('自查')), JSON.stringify(store.listPrompts('')));
  store.clearPrompt('', 'thinking');

  const ruleRun = await runWriteToolOnce('set_rule', { kind: 'post_replacement', pattern: '统一检查词', replacement: '统一检查词' });
  assert.ok(ruleRun.parsed.result.id > 0, JSON.stringify(ruleRun.parsed));
  const ruleId = ruleRun.parsed.result.id;
  assert.ok(store.listRules('').some((r) => r.id === ruleId));
  const delRun = await runWriteToolOnce('delete_rule', { id: ruleId });
  assert.equal(delRun.parsed.ok, true, JSON.stringify(delRun.parsed));
  assert.ok(!store.listRules('').some((r) => r.id === ruleId));

  const proposalId = store.addProposal({ bookKey: 'wenku:mock-boost', kind: 'glossary', entries: [{ src: 'x', dst: 'y' }], note: 'a3' });
  const closeRun = await runWriteToolOnce('close_proposal', { id: proposalId });
  assert.equal(closeRun.parsed.ok, true, JSON.stringify(closeRun.parsed));
  assert.equal(store.getProposal(proposalId).status, 'closed');
  assert.ok(!closeRun.events.some((e) => e.type === 'decision'), 'close_proposal 为本地状态，自动执行');
});
await t('控制面：/snapshots/restore 与 /proposals/close|apply', async () => {
  const bookKey = `web:mock/mock-import-h-${RUN}`;
  store.upsertBook({ key: bookKey, kind: 'web', providerId: 'mock', novelId: `mock-import-h-${RUN}`, origin: MOCK, title: '' });
  const client = makeClient(store.getBook(bookKey));
  await client.putGlossaryRaw(store.getBook(bookKey), { '基': '基准值' });
  const snapId = store.addSnapshot(bookKey, { '基': '基准值' }, 'http-e2e');
  await client.putGlossaryRaw(store.getBook(bookKey), { '基': '被改' });
  const proposalId = store.addProposal({ bookKey, kind: 'glossary', entries: [{ src: '追加', dst: '追加译', type: '女性人名' }], note: 'http' });
  const server = await startServer({
    store, pipeline: mkPipeline({}), glossaryPipeline: null, checkPipeline: null, scheduler: null,
    queue: agentQueue, makeClient, engine, port: 7351, log: quiet,
  });
  const post = (path, body) => fetch(`http://127.0.0.1:7351${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json());
  try {
    const restored = await post('/snapshots/restore', { book: bookKey, snapshotId: snapId });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.verified, true, JSON.stringify(restored));
    assert.deepEqual(await client.getGlossary(store.getBook(bookKey)), { '基': '基准值' });

    const applied = await post('/proposals/apply', { id: proposalId });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.applied, 1, JSON.stringify(applied));
    assert.equal(store.getProposal(proposalId).status, 'applied');
    assert.ok(Object.keys(await client.getGlossary(store.getBook(bookKey))).includes('追加'));

    const closed = await post('/proposals/close', { id: proposalId, status: 'closed' });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(store.getProposal(proposalId).status, 'closed');
  } finally { server.close(); }
});

console.log('== Agent 控制台（A4：HTTP/SSE/审批/停止） ==');
const pollUntil = async (fn, ms = 12000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await new Promise((r) => setTimeout(r, 120));
  }
};
const mkAgentServer = async (port, toolcallQuery, tools, fetchImpl, extra = {}) => {
  const scheduler = new LlmScheduler({
    engine, store, log: quiet, fetchImpl,
    options: { workers: [mkW(`au${port}`, 'aukey', toolcallQuery)], maxInFlight: 1, ...(extra.schedulerOptions || {}) },
  });
  const llm = createAgentLlm({ scheduler, log: quiet });
  const events = createAgentEvents();
  const loop = createAgentLoop({
    store, chat: llm.chat, takeUsage: llm.takeUsage, tools, log: quiet,
    options: { deps: { engine, makeClient, skills: agentSkills, enqueue: (p) => agentQueue.enqueue(p) } },
  });
  const server = await startServer({
    store, pipeline: null, glossaryPipeline: null, checkPipeline: null, scheduler: null,
    queue: agentQueue, makeClient, engine, agentLoop: loop, agentEvents: events, port, log: quiet,
  });
  return { server, loop, events };
};
const agentFetch = (port, path, body) => fetch(`http://127.0.0.1:${port}${path}`, body === undefined
  ? undefined
  : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

await t('HTTP：建会话 → 发消息 → 轮询到终态（工具调用与用量可见）', async () => {
  const { server } = await mkAgentServer(7360, '?toolcall=doing', [...writeTools, doingTool]);
  try {
    const cfg = await agentFetch(7360, '/agent/config');
    assert.equal(cfg.ok, true);
    assert.ok(Array.isArray(cfg.tools) && cfg.tools.includes('doing') && cfg.tools.includes('glossary_apply'), JSON.stringify(cfg.tools));
    const created = await agentFetch(7360, '/agent/session', { title: 'a4' });
    const sessionId = created.sessionId;
    assert.ok(sessionId);
    const accepted = await agentFetch(7360, '/agent/message', { session: sessionId, message: '你好', approvalMode: 'auto' });
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    const snap = await pollUntil(async () => {
      const s = await agentFetch(7360, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return (!s.running && s.messages.length >= 4) ? s : null;
    });
    assert.ok(snap, '应到达终态');
    assert.deepEqual(snap.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.ok(String(snap.messages[3].content).includes('完成（mock）'), snap.messages[3].content);
    assert.ok(snap.usage.requests >= 1, JSON.stringify(snap.usage));
    store.appendAgentMessage({ sessionId, role: 'assistant', content: '公开内容', replay: { parts: [{ thoughtSignature: 'TEST_PRIVATE_SIG' }] } });
    const publicSnap = await agentFetch(7360, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
    assert.equal(publicSnap.messages.at(-1).content, '公开内容');
    assert.doesNotMatch(JSON.stringify(publicSnap), /replayJson|TEST_PRIVATE_SIG|thoughtSignature/);
    const sessions = await agentFetch(7360, '/agent/sessions');
    assert.ok(sessions.sessions.some((x) => x.id === sessionId));
  } finally { server.close(); }
});
await t('助手待发送：审批中连发、跨会话隔离、取消、按序逐轮派发并保留各自的审批模式和技能', async () => {
  const requests = [], writes = [];
  const probe = { name: 'write_probe', description: '写探针', requiresApproval: true, execute({ text }) { writes.push(text); } };
  const { server, events } = await mkAgentServer(0, '', [probe], async (_, init) => {
    const { messages } = JSON.parse(init.body);
    if (messages.at(-1).role === 'tool') return fakeAnswer();
    const users = messages.filter(m => m.role === 'user').map(m => m.content);
    requests.push(users);
    const text = users.at(-1);
    if (text === '另一会话') return fakeAnswer();
    const call = { type: 'function', id: 'probe' + requests.length, function: { name: probe.name, arguments: JSON.stringify({ text }) } };
    return Response.json({ choices: [{ message: { tool_calls: [call] }, finish_reason: 'tool_calls' }] });
  });
  const api = (url, body) => agentFetch(server.address().port, '/agent/' + url, body);
  const { sessionId: session } = await api('session', { title: '待发送' });
  const snapshot = () => api('snapshot?session=' + session);
  try {
    assert.equal((await api('message', { session, message: '第一条', approvalMode: 'manual' })).accepted, true);
    const first = await pollUntil(async () => (await snapshot()).pendingDecision);
    assert.ok(first);
    const second = await api('message', { session, message: '@glossary-workflow 第二条', approvalMode: 'auto' });
    assert.equal(second.queued, true, JSON.stringify(second));
    assert.equal((await api('message', { session, message: '@nope-skill 拒收' })).ok, false);
    const cancel = await api('message', { session, message: '删除这条' });
    const third = await api('message', { session, message: '第三条', approvalMode: 'manual' });
    const { sessionId: other } = await api('session', { title: '无关' });
    assert.equal((await api('queue/cancel', { session: other, id: cancel.queueId })).ok, false);
    assert.equal((await api('queue/cancel', { session, id: cancel.queueId })).ok, true);
    assert.equal((await api('queue/resume', { session, id: second.queueId })).ok, false);
    await api('message', { session: other, message: '另一会话' });
    assert.ok(await pollUntil(async () => !(await api('snapshot?session=' + other)).running));
    const waiting = await snapshot();
    assert.deepEqual(waiting.queuedMessages.map(m => [m.id, m.message, m.approvalMode]), [
      [second.queueId, '@glossary-workflow 第二条', 'auto'], [third.queueId, '第三条', 'manual'],
    ]);
    assert.deepEqual(waiting.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(waiting.pendingDecision.id, first.id);
    assert.equal(events.since(session, 0).some(e => e.type === 'skill_pinned'), false);
    assert.ok(events.since(session, 0).some(e => e.type === 'queue_changed'));
    assert.equal((await api('decision', { id: first.id, status: 'allowed' })).ok, true);
    const last = await pollUntil(async () => (await snapshot()).pendingDecision);
    assert.equal(last?.payload.args.text, '第三条');
    assert.deepEqual(writes, ['第一条', '@glossary-workflow 第二条']);
    assert.equal((await api('queue/cancel', { session, id: third.queueId })).ok, false);
    assert.equal((await api('decision', { id: last.id, status: 'rejected' })).ok, true);
    assert.ok(await pollUntil(async () => !(await snapshot()).running));
    assert.deepEqual(requests, [['第一条'], ['另一会话'], ['第一条', '@glossary-workflow 第二条'], ['第一条', '@glossary-workflow 第二条', '第三条']]);
    assert.equal((await snapshot()).queuedMessages.length, 0);
    const history = events.since(session, 0);
    assert.ok(history.some(e => e.type === 'skill_pinned' && e.name === 'glossary-workflow'));
    assert.deepEqual(history.filter(e => ['user_message', 'turn_end'].includes(e.type)).map(e => e.text || e.type),
      ['第一条', 'turn_end', '@glossary-workflow 第二条', 'turn_end', '第三条', 'turn_end']);
  } finally { await api('stop', { session }); server.close(); }
});
await t('助手待发送：停止、失败后保留余项，旧页面不能恢复错误的队首，删除一并清理', async () => {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const called = [];
  const chat = async ({ messages }) => {
    called.push(messages.at(-1).content);
    if (called.length === 1) return first;
    return { ok: false, error: '测试失败' };
  };
  const loop = createAgentLoop({ store, chat, tools: [], log: quiet });
  const server = await startServer({ store, agentLoop: loop, agentEvents: createAgentEvents(), port: 0, log: quiet });
  const api = (url, body) => agentFetch(server.address().port, '/agent/' + url, body);
  const { sessionId: session } = await api('session', { title: '暂停' });
  const snapshot = () => api('snapshot?session=' + session);
  try {
    await api('message', { session, message: '停止我' });
    const queued = await api('message', { session, message: '模型失败' });
    assert.equal(queued.queued, true, JSON.stringify(queued));
    assert.equal((await api('stop', { session })).stopped, true);
    release({ ok: true, content: '停止后迟到的响应' });
    assert.ok(await pollUntil(async () => !(await snapshot()).running));
    const tail = await api('message', { session, message: '继续等待' });
    assert.equal(tail.queued, true);
    assert.deepEqual(called, ['停止我']);
    assert.equal((await api('message/edit', { session, seq: 1, message: '改写' })).ok, false);
    assert.equal((await api('message/regenerate', { session })).ok, false);
    assert.equal((await api('queue/resume', { session, id: tail.queueId })).ok, false);
    assert.equal((await api('queue/resume', { session, id: queued.queueId })).ok, true);
    assert.ok(await pollUntil(async () => !(await snapshot()).running));
    assert.equal((await api('queue/resume', { session, id: queued.queueId })).ok, false);
    assert.deepEqual(called, ['停止我', '模型失败']);
    const paused = await snapshot();
    assert.deepEqual(paused.messages.map(m => m.role), ['user', 'user', 'assistant']);
    assert.deepEqual(paused.queuedMessages.map(m => m.message), ['继续等待']);
    assert.equal((await api('session/delete', { session })).ok, true);
    assert.deepEqual(store.listQueuedAgentMessages(session), []);
  } finally { release({ ok: false }); server.close(); }
});
await t('SSE：/agent/events 重放历史事件（含 user/assistant/tool 事件）', async () => {
  const { server } = await mkAgentServer(7361, '?toolcall=doing', [...writeTools, doingTool]);
  try {
    const { sessionId } = await agentFetch(7361, '/agent/session', { title: 'sse' });
    await agentFetch(7361, '/agent/message', { session: sessionId, message: '走一遍', approvalMode: 'auto' });
    await pollUntil(async () => {
      const s = await agentFetch(7361, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return !s.running && s.messages.length >= 4;
    });
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:7361/agent/events?session=${encodeURIComponent(sessionId)}&since=0`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.ok(String(res.headers.get('content-type')).includes('text/event-stream'), res.headers.get('content-type'));
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const chunk = Buffer.from(value || []).toString('utf8');
    controller.abort();
    assert.ok(chunk.includes('"type":"user_message"'), chunk.slice(0, 300));
    assert.ok(chunk.includes('"type":"assistant_message"'), chunk.slice(0, 300));
    assert.ok(chunk.includes('"type":"tool_result"'), chunk.slice(0, 300));
  } finally { server.close(); }
});
await t('HTTP：/agent/compact 强制压缩并广播 compacted；运行中 409', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { server, events } = await mkAgentServer(0, '', [], async () => {
    await gate;
    return Response.json({ choices: [{ message: { content: '摘要要点' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } });
  });
  const port = server.address().port;
  const api = (path, body) => agentFetch(port, path, body);
  try {
    const { sessionId } = await api('/agent/session', { title: 'compact' });
    for (let i = 0; i < 30; i += 1) store.appendAgentMessage({ sessionId, role: i % 2 ? 'assistant' : 'user', content: `m${i}` });
    // 运行中拒绝：先发一条消息让模型请求挂在 gate 上
    const runningTurn = api('/agent/message', { session: sessionId, message: '正在跑', approvalMode: 'auto' });
    assert.ok(await pollUntil(async () => (await api(`/agent/snapshot?session=${encodeURIComponent(sessionId)}`)).running));
    const busy = await fetch(`http://127.0.0.1:${port}/agent/compact`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: sessionId }),
    });
    assert.equal(busy.status, 409);
    release();
    await runningTurn;
    await pollUntil(async () => { const s = await api(`/agent/snapshot?session=${encodeURIComponent(sessionId)}`); return !s.running ? s : null; });
    const compacted = await api('/agent/compact', { session: sessionId });
    assert.equal(compacted.ok, true, JSON.stringify(compacted));
    assert.equal(compacted.compacted, true, JSON.stringify(compacted));
    assert.ok(compacted.summarized > 0 && compacted.upToSeq > 0, JSON.stringify(compacted));
    const snap = await api(`/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
    assert.ok(snap.session.summaryUpTo > 0, JSON.stringify(snap.session));
    assert.ok(events.since(sessionId, 0).some((e) => e.type === 'compacted'), JSON.stringify(events.since(sessionId, 0).map((e) => e.type)));
  } finally { server.close(); }
});
await t('HTTP：网络失败自动重发事件、快照等待态与设置持久化', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls <= 3) return new Response('upstream boom', { status: 500 });
    return Response.json({ choices: [{ message: { content: '重试成功' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
  };
  const { server, events, loop } = await mkAgentServer(0, '', [], fetchImpl, { schedulerOptions: { transportRetries: 0, cooldownSteps: [100] } });
  const port = server.address().port;
  const api = (path, body) => agentFetch(port, path, body);
  try {
    const setting = await api('/settings', { agent: {
      autoResume: { enabled: true, initialDelayMs: 400, maxDelayMs: 400, maxAttempts: 3 },
    } });
    assert.equal(setting.ok, true, JSON.stringify(setting));
    const cfg = await api('/settings');
    assert.deepEqual(cfg.settings.agent.autoResume, { enabled: true, initialDelayMs: 400, maxDelayMs: 400, maxAttempts: 3 }, JSON.stringify(cfg.settings.agent.autoResume));
    assert.deepEqual(loop.options.autoResume, { enabled: true, initialDelayMs: 400, maxDelayMs: 400, maxAttempts: 3 }, JSON.stringify(loop.options.autoResume));
    const { sessionId } = await api('/agent/session', { title: 'retry' });
    await api('/agent/message', { session: sessionId, message: '你好', approvalMode: 'auto' });
    const waiting = await pollUntil(async () => {
      const s = await api(`/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return s.retry || null;
    });
    assert.ok(waiting && waiting.attempt >= 1 && waiting.maxAttempts === 3, JSON.stringify(waiting));
    const snap = await pollUntil(async () => {
      const s = await api(`/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return (!s.running && s.messages.length >= 2) ? s : null;
    });
    assert.ok(snap, '应到达终态');
    assert.equal(calls, 4, '初次请求 + 三次自动重发');
    assert.equal(snap.retry, null);
    assert.equal(snap.messages.at(-1).content, '重试成功');
    assert.ok(!snap.messages.some((m) => String(m.content).includes('模型请求失败')));
    assert.equal(events.since(sessionId, 0).filter((e) => e.type === 'retry').length, 3, JSON.stringify(events.since(sessionId, 0).map((e) => e.type)));
  } finally { server.close(); }
});
await t('HTTP：autoTitle 会话首轮结束后自动生成标题；用户重命名后不再覆盖', async () => {
  // 假 chat：标题请求（system 含「标题生成器」）返回短标题，普通轮次直接收尾
  const chat = async ({ messages }) => {
    const sys = String((messages[0] && messages[0].content) || '');
    if (sys.includes('标题生成器')) return { ok: true, content: '《测试书》术语整理' };
    return { ok: true, content: '好的。' };
  };
  const events = createAgentEvents();
  const loop = createAgentLoop({ store, chat, log: quiet, tools: [] });
  const server = await startServer({
    store, pipeline: null, glossaryPipeline: null, checkPipeline: null, scheduler: null,
    queue: agentQueue, makeClient, engine, agentLoop: loop, agentEvents: events, port: 7364, log: quiet,
  });
  try {
    const created = await agentFetch(7364, '/agent/session', { autoTitle: true });
    const sid = created.sessionId;
    assert.ok(sid);
    assert.equal(Number(store.getAgentSession(sid).titleAuto), 1);
    const accepted = await agentFetch(7364, '/agent/message', { session: sid, message: '帮我整理术语表', approvalMode: 'auto' });
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    const titled = await pollUntil(() => {
      const s = store.getAgentSession(sid);
      return Number(s.titleAuto) === 0 && s.title ? s : null;
    });
    assert.ok(titled, '应自动生成标题并清 titleAuto');
    assert.equal(titled.title, '测试书术语整理', titled.title); // cleanAgentTitle 去掉书名号
    const replayed = events.since(sid, 0);
    assert.ok(replayed.some((e) => e.type === 'title' && e.title === '测试书术语整理'), JSON.stringify(replayed.map((e) => e.type)));

    // 用户手动重命名 → titleAuto=0，后续轮次完成时不得被模型标题覆盖
    const created2 = await agentFetch(7364, '/agent/session', { autoTitle: true });
    const sid2 = created2.sessionId;
    const renamed = await agentFetch(7364, '/agent/session/rename', { session: sid2, title: '我的会话名' });
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    assert.equal(Number(store.getAgentSession(sid2).titleAuto), 0);
    await agentFetch(7364, '/agent/message', { session: sid2, message: '随便聊聊', approvalMode: 'auto' });
    await pollUntil(async () => {
      const s = await agentFetch(7364, `/agent/snapshot?session=${encodeURIComponent(sid2)}`);
      return !s.running && s.messages.length >= 2;
    });
    assert.equal(store.getAgentSession(sid2).title, '我的会话名');
  } finally { server.close(); }
});
await t('审批：manual 模式挂起 → GUI 决定 allowed 后执行，rejected 不执行', async () => {
  let executed = 0;
  const probe = {
    name: 'write_probe', description: '写探针', parameters: { type: 'object', properties: {} },
    requiresApproval: true, preview: () => ({ action: '写探针', diff: 'probe' }),
    async execute() { executed += 1; return { ok: true, wrote: 1 }; },
  };
  const { server } = await mkAgentServer(7362, '?toolcall=write_probe', [probe]);
  try {
    const { sessionId } = await agentFetch(7362, '/agent/session', { title: 'approve' });
    await agentFetch(7362, '/agent/message', { session: sessionId, message: '写一下', approvalMode: 'manual' });
    const pending = await pollUntil(async () => {
      const s = await agentFetch(7362, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return s.pendingDecision || null;
    });
    assert.ok(pending && pending.kind === 'write', JSON.stringify(pending));
    assert.equal(pending.payload.preview.action, '写探针');
    const resolved = await agentFetch(7362, '/agent/decision', { id: pending.id, status: 'allowed', resolution: { via: 'test' } });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    const done = await pollUntil(async () => {
      const s = await agentFetch(7362, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return (!s.running && s.pendingDecision === null && s.messages.some((m) => m.role === 'tool')) ? s : null;
    });
    assert.ok(done, '审批后应执行完成');
    assert.equal(executed, 1);
    assert.ok(done.messages.some((m) => m.role === 'tool' && m.content.includes('"wrote":1')), JSON.stringify(done.messages.map((m) => m.content)));

    const { sessionId: s2 } = await agentFetch(7362, '/agent/session', { title: 'reject' });
    await agentFetch(7362, '/agent/message', { session: s2, message: '再写', approvalMode: 'manual' });
    const pending2 = await pollUntil(async () => {
      const s = await agentFetch(7362, `/agent/snapshot?session=${encodeURIComponent(s2)}`);
      return s.pendingDecision || null;
    });
    await agentFetch(7362, '/agent/decision', { id: pending2.id, status: 'rejected' });
    const done2 = await pollUntil(async () => {
      const s = await agentFetch(7362, `/agent/snapshot?session=${encodeURIComponent(s2)}`);
      return (!s.running && s.pendingDecision === null && s.messages.some((m) => m.role === 'tool')) ? s : null;
    });
    assert.ok(done2, '拒绝后也应结束');
    assert.equal(executed, 1, '拒绝后不应执行');
    assert.ok(done2.messages.some((m) => m.role === 'tool' && m.content.includes('approval_denied')), JSON.stringify(done2.messages.map((m) => m.content)));
  } finally { server.close(); }
});
await t('停止：/agent/stop 取消挂起追问与当前轮', async () => {
  const question = '{"question":"选哪个？","options":[{"id":"a","label":"A"}]}';
  const { server } = await mkAgentServer(7363, `?toolcall=ask_user&toolargs=${encodeURIComponent(question)}`, [askUserTool]);
  try {
    const { sessionId } = await agentFetch(7363, '/agent/session', { title: 'stop' });
    await agentFetch(7363, '/agent/message', { session: sessionId, message: '问一下', approvalMode: 'manual' });
    const pending = await pollUntil(async () => {
      const s = await agentFetch(7363, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return s.pendingDecision || null;
    });
    assert.ok(pending && pending.kind === 'question', JSON.stringify(pending));
    const stopped = await agentFetch(7363, '/agent/stop', { session: sessionId });
    assert.equal(stopped.stopped, true);
    const after = await pollUntil(async () => {
      const s = await agentFetch(7363, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return (!s.running && s.pendingDecision === null) ? s : null;
    });
    assert.ok(after, '停止后应回到空闲');
  } finally { server.close(); }
});

await t('审批中停止并列工具后续聊，实际请求与事件都保留成对回执', async () => {
  const requests = [];
  let writes = 0;
  const tool = { name: 'write_probe', description: '写探针', requiresApproval: true, execute() { writes++; } };
  const { server, events } = await mkAgentServer(0, '', [tool], async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length > 1) return fakeAnswer();
    const calls = ['one', 'two'].map(id => ({ type: 'function', id, function: { name: tool.name, arguments: JSON.stringify({ id }) } }));
    return Response.json({ choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }] });
  });
  try {
    const api = (url, body) => agentFetch(server.address().port, '/agent/' + url, body);
    const { sessionId: session } = await api('session', { title: '并列停止' });
    const snapshot = () => api('snapshot?session=' + session);
    await api('message', { session, message: '模拟写操作', approvalMode: 'manual' });
    assert.ok(await pollUntil(async () => (await snapshot()).pendingDecision));
    assert.equal((await api('stop', { session })).stopped, true);
    assert.ok(await pollUntil(async () => !(await snapshot()).running));
    await api('message', { session, message: '只查看结果', approvalMode: 'manual' });
    assert.ok(await pollUntil(async () => requests.length === 2 && !(await snapshot()).running));
    assert.equal(writes, 0);
    assert.deepEqual(requests[1].messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, JSON.parse(m.content).error]),
      [['one','approval_denied'],['two','skipped']]);
    assert.equal(requests[1].messages.at(-1).content, '只查看结果');
    assert.deepEqual(events.since(session, 0).filter(e => e.type === 'tool_result').map(e => e.error), ['approval_denied','skipped']);
  } finally { server.close(); }
});

console.log('== Agent 输入框指令（@技能 / 系统指令） ==');
await t('/agent/skills 列出目录；未知 @ → 400 带清单', async () => {
  const { server } = await mkAgentServer(7364, '', [...writeTools, doingTool]);
  try {
    const skills = await agentFetch(7364, '/agent/skills');
    assert.equal(skills.ok, true);
    assert.ok(skills.skills.some((x) => x.name === 'glossary-workflow'), JSON.stringify(skills.skills.map((x) => x.name)));
    assert.ok(Array.isArray(skills.skills[0].files), 'files 应为路径数组（技能面板用）');
    assert.equal(skills.skills.find((x) => x.name === 'agent-charter').hidden, true, '隐藏技能应带 hidden 标注');
    const { sessionId } = await agentFetch(7364, '/agent/session', { title: 'bad' });
    const bad = await agentFetch(7364, '/agent/message', { session: sessionId, message: '@nope-skill 看看' });
    assert.equal(bad.ok, false, JSON.stringify(bad));
    assert.ok(bad.error.includes('nope-skill') && Array.isArray(bad.knownSkills), JSON.stringify(bad));
    const snap = await agentFetch(7364, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
    assert.equal(snap.messages.length, 0, '400 时不落消息');
  } finally { server.close(); }
});
await t('/agent/skill/file：读技能原文（404 文件不存在 / 400 路径越界 / 404 未知技能）', async () => {
  const { server } = await mkAgentServer(7367, '', [doingTool]);
  try {
    const ok = await agentFetch(7367, '/agent/skill/file?name=glossary-workflow');
    assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 200));
    assert.equal(ok.path, 'SKILL.md');
    assert.ok(String(ok.content).includes('name: glossary-workflow'), '应返回 SKILL.md 原文');
    const ref = await agentFetch(7367, '/agent/skill/file?name=glossary-extract&path=' + encodeURIComponent('references/extract.md'));
    assert.equal(ref.ok, true, JSON.stringify(ref).slice(0, 200));
    assert.ok(String(ref.content).length > 100, 'references 文件应有正文');
    const missing = await agentFetch(7367, '/agent/skill/file?name=glossary-workflow&path=nope.md');
    assert.equal(missing.ok, false, JSON.stringify(missing));
    const evil = await agentFetch(7367, '/agent/skill/file?name=glossary-workflow&path=' + encodeURIComponent('../store.mjs'));
    assert.equal(evil.ok, false, JSON.stringify(evil));
    const unknown = await agentFetch(7367, '/agent/skill/file?name=nope-skill');
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
  } finally { server.close(); }
});
await t('/agent/skill create|save|delete：用户技能免重启生效，内置只读', async () => {
  const { server } = await mkAgentServer(7368, '', [doingTool]);
  const userRoot = path.join(TEST_ROOT, 'skills-user');
  const rmTmp = () => { try { fs.rmSync(userRoot, { recursive: true, force: true }); } catch { /* ignore */ } };
  rmTmp();
  try {
    const created = await agentFetch(7368, '/agent/skill/create', { name: 'e2e-user-skill', description: '测试用用户技能' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const listed = await agentFetch(7368, '/agent/skills');
    const entry = listed.skills.find((x) => x.name === 'e2e-user-skill');
    assert.ok(entry, 'create 后免重启即可见（refresh 生效）: ' + JSON.stringify(listed.skills.map((x) => x.name)));
    assert.equal(entry.source, 'user');
    assert.equal(entry.writable, true);
    const builtin = listed.skills.find((x) => x.name === 'glossary-workflow');
    assert.equal(builtin.source, 'builtin');
    assert.equal(builtin.writable, false);
    const dup = await agentFetch(7368, '/agent/skill/create', { name: 'e2e-user-skill' });
    assert.equal(dup.ok, false, '重复创建应 409: ' + JSON.stringify(dup));
    const badName = await agentFetch(7368, '/agent/skill/create', { name: 'Bad_Name!' });
    assert.equal(badName.ok, false, JSON.stringify(badName));
    const saved = await agentFetch(7368, '/agent/skill/save', { name: 'e2e-user-skill', path: 'SKILL.md', content: '---\nname: e2e-user-skill\ndescription: 改过的描述\n---\n\n新正文' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const readBack = await agentFetch(7368, '/agent/skill/file?name=e2e-user-skill');
    assert.ok(String(readBack.content).includes('改过的描述'), String(readBack.content).slice(0, 80));
    const ro = await agentFetch(7368, '/agent/skill/save', { name: 'glossary-workflow', path: 'SKILL.md', content: 'x' });
    assert.equal(ro.ok, false, '内置技能保存应被拒: ' + JSON.stringify(ro));
    const roDel = await agentFetch(7368, '/agent/skill/delete', { name: 'glossary-workflow' });
    assert.equal(roDel.ok, false, '内置技能删除应被拒: ' + JSON.stringify(roDel));
    const delSkillMd = await agentFetch(7368, '/agent/skill/delete', { name: 'e2e-user-skill', path: 'SKILL.md' });
    assert.equal(delSkillMd.ok, false, 'SKILL.md 单删应被拒（包边界）: ' + JSON.stringify(delSkillMd));
    const escape = await agentFetch(7368, '/agent/skill/save', { name: 'e2e-user-skill', path: '../evil.md', content: 'x' });
    assert.equal(escape.ok, false, '路径越界应被拒: ' + JSON.stringify(escape));
    const mention = await agentFetch(7368, '/agent/session', { title: 'pin2' })
      .then((r) => agentFetch(7368, '/agent/message', { session: r.sessionId, message: '@e2e-user-skill 看一眼', approvalMode: 'auto' }));
    assert.notEqual(mention.ok, false, '新建技能应可被 @点名（mentions 走 refresh）: ' + JSON.stringify(mention));
    const del = await agentFetch(7368, '/agent/skill/delete', { name: 'e2e-user-skill' });
    assert.equal(del.ok, true, JSON.stringify(del));
    const after = await agentFetch(7368, '/agent/skills');
    assert.ok(!after.skills.some((x) => x.name === 'e2e-user-skill'), '删除后应消失');
  } finally { server.close(); rmTmp(); }
});
await t('@技能名：该轮系统提示注入技能正文（mock lastSystem 断言）', async () => {
  const { server } = await mkAgentServer(7365, '', [...writeTools, doingTool]);
  try {
    const { sessionId } = await agentFetch(7365, '/agent/session', { title: 'pin' });
    await agentFetch(7365, '/agent/message', { session: sessionId, message: '@glossary-workflow 看一眼', approvalMode: 'auto' });
    await pollUntil(async () => {
      const s = await agentFetch(7365, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return !s.running && s.messages.length >= 2;
    });
    const stats = await mockStats();
    assert.ok(stats.lastSystem.includes('【用户点名技能：glossary-workflow】'), stats.lastSystem);
    assert.ok(stats.lastSystem.includes('写入门槛') || stats.lastSystem.includes('术语表工作流'), stats.lastSystem.slice(0, 200));
  } finally { server.close(); }
});
await t('系统指令：保存 → 下一轮系统提示携带【用户系统指令】', async () => {
  const { server } = await mkAgentServer(7366, '', [...writeTools, doingTool]);
  try {
    const { sessionId } = await agentFetch(7366, '/agent/session', { title: 'sys' });
    const saved = await agentFetch(7366, '/agent/personality', { session: sessionId, text: '回答要短，先结论。' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const snap0 = await agentFetch(7366, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
    assert.equal(snap0.session.personality, '回答要短，先结论。');
    await agentFetch(7366, '/agent/message', { session: sessionId, message: '普通消息', approvalMode: 'auto' });
    await pollUntil(async () => {
      const s = await agentFetch(7366, `/agent/snapshot?session=${encodeURIComponent(sessionId)}`);
      return !s.running && s.messages.length >= 2;
    });
    const stats = await mockStats();
    assert.ok(stats.lastSystem.includes('【用户系统指令】'), stats.lastSystem);
    assert.ok(stats.lastSystem.includes('先结论'), stats.lastSystem);
  } finally { server.close(); }
});

console.log('== Agent 会话操作：重命名 / 删除 / 重新生成 / 编辑重发 ==');
const opsServer = await mkAgentServer(7375, '', [doingTool]);
const opsSnap = (sid) => agentFetch(7375, `/agent/snapshot?session=${encodeURIComponent(sid)}`);
const opsTurn = async (sid, message) => {
  await agentFetch(7375, '/agent/message', { session: sid, message, approvalMode: 'auto' });
  await pollUntil(async () => { const s = await opsSnap(sid); return !s.running && s.messages.some((m) => m.role === 'assistant'); });
};
await t('重命名：POST /agent/session/rename → /agent/config 回读新标题；空标题 400', async () => {
  const { sessionId } = await agentFetch(7375, '/agent/session', { title: '旧名' });
  const r = await agentFetch(7375, '/agent/session/rename', { session: sessionId, title: '新名字' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.title, '新名字');
  const cfg = await agentFetch(7375, '/agent/config');
  assert.equal((cfg.sessions || []).find((x) => x.id === sessionId).title, '新名字');
  const bad = await agentFetch(7375, '/agent/session/rename', { session: sessionId, title: '   ' });
  assert.equal(bad.ok, false, JSON.stringify(bad));
});
await t('编辑重发：截断到该条（其后全删）并用新文本重跑', async () => {
  const { sessionId } = await agentFetch(7375, '/agent/session', { title: 'edit' });
  await opsTurn(sessionId, '第一问');
  await opsTurn(sessionId, '第二问');
  const snap0 = await opsSnap(sessionId);
  const first = snap0.messages.find((m) => m.role === 'user');
  const r = await agentFetch(7375, '/agent/message/edit', { session: sessionId, seq: first.seq, message: '改写后的问题' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.dropped >= 4, '应截断其后全部消息：' + JSON.stringify(r));
  await pollUntil(async () => { const s = await opsSnap(sessionId); return !s.running && s.messages.some((m) => m.content === '改写后的问题'); });
  const snap1 = await opsSnap(sessionId);
  assert.deepEqual(snap1.messages.filter((m) => m.role === 'user').map((m) => m.content), ['改写后的问题']);
  assert.equal(snap1.messages.filter((m) => m.role === 'assistant').length, 1, '新一轮只剩一条助手回复');
});
await t('编辑重发：非 user 消息 / 非法 seq → 400', async () => {
  const { sessionId } = await agentFetch(7375, '/agent/session', { title: 'edit-bad' });
  await opsTurn(sessionId, '问题');
  const snap = await opsSnap(sessionId);
  const assistant = snap.messages.find((m) => m.role === 'assistant');
  const r1 = await agentFetch(7375, '/agent/message/edit', { session: sessionId, seq: assistant.seq, message: 'x' });
  assert.equal(r1.ok, false, JSON.stringify(r1));
  const r2 = await agentFetch(7375, '/agent/message/edit', { session: sessionId, seq: 0, message: 'x' });
  assert.equal(r2.ok, false, JSON.stringify(r2));
});
await t('重新生成：用户消息不重复、该轮助手回复被重新生成', async () => {
  const { sessionId } = await agentFetch(7375, '/agent/session', { title: 'regen' });
  await opsTurn(sessionId, '唯一问题');
  const r = await agentFetch(7375, '/agent/message/regenerate', { session: sessionId });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.dropped >= 1, '应丢弃该轮的助手/工具消息：' + JSON.stringify(r));
  await pollUntil(async () => { const s = await opsSnap(sessionId); return !s.running && s.messages.some((m) => m.role === 'assistant'); });
  const snap = await opsSnap(sessionId);
  const users = snap.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 1, '用户消息不重复：' + JSON.stringify(snap.messages.map((m) => m.role)));
  assert.equal(users[0].content, '唯一问题');
});
await t('删除会话：messages/decisions 一并清掉，会话列表不再列出；重复删除失败', async () => {
  const { sessionId } = await agentFetch(7375, '/agent/session', { title: 'to-delete' });
  await opsTurn(sessionId, '待删');
  const del = await agentFetch(7375, '/agent/session/delete', { session: sessionId });
  assert.equal(del.ok, true, JSON.stringify(del));
  const cfg = await agentFetch(7375, '/agent/config');
  assert.ok(!(cfg.sessions || []).some((x) => x.id === sessionId), '已从会话列表消失');
  assert.equal(store.listAgentMessages(sessionId).length, 0);
  assert.equal(store.listAgentDecisions(sessionId).length, 0);
  const again = await agentFetch(7375, '/agent/session/delete', { session: sessionId });
  assert.equal(again.ok, false, JSON.stringify(again));
});
await t('清理：会话操作服务器', () => { opsServer.server.close(); });

console.log('== 控制面 ==');
await t('server：/status 有书与进度、/auth 更新凭据', async () => {
  const server = await startServer({ store, pipeline: mkPipeline({}), port: 7342, log: { log: () => { }, error: () => { } } });
  const status = await fetch('http://127.0.0.1:7342/status').then((r) => r.json());
  assert.equal(status.ok, true);
  const book = status.books.find((b) => b.key === `web:mock/${TRANS_BOOK}`);
  assert.ok(book && book.progress === 2, JSON.stringify(status.books));
  const auth = await fetch('http://127.0.0.1:7342/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'fresh-token', workers }),
  }).then((r) => r.json());
  assert.equal(auth.ok, true);
  assert.equal(store.getConfig('token'), 'fresh-token');
  server.close();
});

console.log('== 术语管线：全流程（提取→核实→指南门槛→直写/提案） ==');
const glossaryPipeline = new GlossaryPipeline({
  store, engine, workers, makeClient,
  log: { log: () => { }, error: () => { } },
  options: {
    budgetChars: 3000, maxRounds: 2, concurrency: 2,
    seedPolish: true, maxSeedRounds: 3, verify: true,
    // 测试钩子：塞一条「改原文」条目驱动提案分支
    testExtraEntries: [{ src: 'rem0', dst: '真白萌有翻译', type: '' }],
  },
});
let gResult = null;
await t('runBook 端到端（SCAN→EXTRACT→VERIFY→MERGE→ACCEPT→PUBLISH|PROPOSE）', async () => {
  store.upsertBook({ key: 'wenku:mock-boost', kind: 'wenku', providerId: '', novelId: 'mock-boost', origin: MOCK, title: '' });
  gResult = await glossaryPipeline.runBook('wenku:mock-boost');
  assert.ok(gResult.stats.requests >= 2, JSON.stringify(gResult.stats));
  assert.ok(gResult.stats.added >= 2, JSON.stringify(gResult.stats));
});
await t('种子账本落库（可序列化续跑）', () => {
  const ledger = store.getLedger('wenku:mock-boost');
  assert.ok(ledger && Array.isArray(ledger.rounds), JSON.stringify(ledger));
});
await t('指南门槛：改原文条目进提案、不进站点写入', async () => {
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  const put = stats.lastGlossaryPut;
  assert.ok(put && /mock-boost/.test(put.path), 'PUT 已发生');
  assert.equal(put.body['rem0'], undefined, '改原文条目不写入');
  const proposals = store.listProposals('wenku:mock-boost').filter((x) => x.status === 'open');
  assert.ok(proposals.some((x) => x.entries.some((e) => e.src === 'rem0')), JSON.stringify(proposals.map((x) => x.entries)));
});
await t('写入值带指南备注格式（非空字符串）', async () => {
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  const values = Object.values(stats.lastGlossaryPut.body);
  assert.ok(values.length >= 2 && values.every((v) => typeof v === 'string' && v.trim() !== ''), JSON.stringify(values));
});
await t('无译文时 ACCEPT 自动跳过（mock-boost 无 oldParagraphZh）', () => {
  assert.equal(gResult.stats.acceptRate, null, JSON.stringify(gResult.stats));
});
await t('写入前快照落库（可回滚）', () => {
  assert.ok(store.listSnapshots('wenku:mock-boost').length >= 1);
});
console.log('== 术语管线：断点续跑 ==');
await t('中途停止：分块缓存与账本保留', async () => {
  const small = new GlossaryPipeline({
    store, engine, workers, makeClient, log: { log: () => { }, error: () => { } },
    options: { budgetChars: 200, maxRequests: 1, seedPolish: true, maxSeedRounds: 3, verify: false },
  });
  await small.runBook('wenku:mock-boost');
  assert.ok(store.chunkCount('wenku:mock-boost') >= 1, '分块缓存已落库');
});
await t('续跑：缓存复用，请求量远小于全量重跑', async () => {
  const resume = new GlossaryPipeline({
    store, engine, workers, makeClient, log: { log: () => { }, error: () => { } },
    options: { budgetChars: 200, seedPolish: true, maxSeedRounds: 3, verify: true },
  });
  const r = await resume.runBook('wenku:mock-boost');
  assert.ok(r.stats.requests < 12, JSON.stringify(r.stats));
});
await t('控制面：/proposals 可见提案、/run 支持 job=glossary', async () => {
  const server = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, port: 7344, log: { log: () => { }, error: () => { } } });
  const props = await fetch('http://127.0.0.1:7344/proposals?book=wenku:mock-boost').then((r) => r.json());
  assert.equal(props.ok, true);
  assert.ok(props.proposals.length >= 1);
  const run = await fetch('http://127.0.0.1:7344/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookKey: 'wenku:mock-boost', job: 'glossary' }),
  }).then((r) => r.json());
  assert.equal(run.job, 'glossary');
  server.close();
});

console.log('== LG 译文对齐导入（export-src → LG 结果 → import-lg --apply） ==');
const LG_TXT = path.join(TEST_ROOT, 'exports', `lg-src-${RUN}.txt`);
const uploadSnapshot = async () => (await fetch(`${MOCK}/__stats`).then((r) => r.json())).lastChapterUpload || null;
await t('导出：collectChapters 3 章 12 段，txt + 清单落盘（CLI 同路径）', async () => {
  const key = `web:mock/mock-trans-lg-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-lg-${RUN}`, origin: MOCK, title: '' });
  const book = store.getBook(key);
  const chapters = await collectChapters(makeClient(book), book);
  assert.equal(chapters.length, 3, JSON.stringify(chapters.map((c) => c.chapterId)));
  assert.deepEqual(chapters.map((c) => c.paragraphs.length), [6, 4, 2]);
  const built = buildSourceExport(chapters);
  assert.equal(built.linesTotal, 12);
  fs.mkdirSync(path.dirname(LG_TXT), { recursive: true });
  fs.writeFileSync(LG_TXT, built.text, 'utf8');
  fs.writeFileSync(`${LG_TXT}.manifest.json`, JSON.stringify(manifestOf(book, built), null, 2), 'utf8');
  assert.equal(splitResultLines(fs.readFileSync(LG_TXT, 'utf8')).length, 12, '导出文本按行读取行数一致');
});
await t('dry-run：LG 结果行（逐行替换、行号不变）校验逐章 ✓、glossaryId 带出、不上传', async () => {
  const book = store.getBook(`web:mock/mock-trans-lg-${RUN}`);
  const client = makeClient(book);
  const resultText = fs.readFileSync(LG_TXT, 'utf8').split('\n').map((l) => `【LG译】${l}`).join('\n');
  fs.writeFileSync(`${LG_TXT}.result.txt`, resultText, 'utf8');
  const before = await uploadSnapshot();
  const report = await verifyImport({
    resultLines: splitResultLines(resultText),
    manifest: JSON.parse(fs.readFileSync(`${LG_TXT}.manifest.json`, 'utf8')),
    getChapter: (chapterId, volumeId) => client.getChapterTask(book, chapterId, 'gpt', volumeId),
  });
  assert.equal(report.ok, true, JSON.stringify(report.chapters.filter((c) => !c.ok)));
  assert.equal(report.untranslated, 0);
  assert.ok(report.chapters.every((c) => c.glossaryId === 'g-current'), JSON.stringify(report.chapters.map((c) => c.glossaryId)));
  assert.deepEqual(await uploadSnapshot(), before, 'dry-run 不产生章节上传');
});
await t('--apply：通过章逐章提交 GPT 槽（glossaryId + 段数严格一致）→ 站点视为已译', async () => {
  const book = store.getBook(`web:mock/mock-trans-lg-${RUN}`);
  const client = makeClient(book);
  const report = await verifyImport({
    resultLines: splitResultLines(fs.readFileSync(`${LG_TXT}.result.txt`, 'utf8')),
    manifest: JSON.parse(fs.readFileSync(`${LG_TXT}.manifest.json`, 'utf8')),
    getChapter: (chapterId, volumeId) => client.getChapterTask(book, chapterId, 'gpt', volumeId),
  });
  let uploaded = 0;
  for (const c of report.chapters) {
    if (!c.ok) continue;
    await client.uploadChapter(book, c.chapterId, { glossaryId: c.glossaryId, paragraphsZh: c.paragraphsZh }, 'gpt', c.volumeId);
    uploaded += 1;
    const up = await uploadSnapshot();
    assert.equal(up.chapterId, c.chapterId, `第 ${uploaded} 次提交落错章`);
    assert.equal(up.glossaryId, 'g-current');
    assert.equal(up.count, c.count, '段落数与站点原文严格一致');
    assert.ok(String(up.preview[0]).startsWith('【LG译】'), up.preview[0]);
  }
  assert.equal(uploaded, 3);
  const rerun = await mkPipeline({}).runBook(`web:mock/mock-trans-lg-${RUN}`);
  assert.equal(rerun.stats.uploaded + rerun.stats.targets + rerun.stats.requests, 0, `导入后站点视为已译：管线零目标 ${JSON.stringify(rerun.stats)}`);
});
await t('源漂移章跳过：t2 清单 sha1 过期 → 该章 ✗ 不提交，其余正常入站', async () => {
  const key = `web:mock/mock-trans-lg2-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-trans-lg2-${RUN}`, origin: MOCK, title: '' });
  const book = store.getBook(key);
  const client = makeClient(book);
  const built = buildSourceExport(await collectChapters(client, book));
  const manifest = JSON.parse(JSON.stringify(manifestOf(book, built)));
  manifest.chapters.find((c) => c.chapterId === 't2').jpSha1 = '0'.repeat(40);
  const resultLines = splitResultLines(built.text.split('\n').map((l) => `【LG译】${l}`).join('\n'));
  const report = await verifyImport({ resultLines, manifest, getChapter: (chapterId, volumeId) => client.getChapterTask(book, chapterId, 'gpt', volumeId) });
  assert.equal(report.okCount, 2, JSON.stringify(report.chapters.map((c) => [c.chapterId, c.ok, c.reason])));
  const t2 = report.chapters.find((c) => c.chapterId === 't2');
  assert.equal(t2.ok, false);
  assert.ok(/不一致（源站更新|漂移）/.test(t2.reason), t2.reason);
  assert.equal(t2.paragraphsZh, null);
  for (const c of report.chapters) {
    if (!c.ok) continue;
    await client.uploadChapter(book, c.chapterId, { glossaryId: c.glossaryId, paragraphsZh: c.paragraphsZh }, 'gpt', c.volumeId);
  }
  const rerun = await mkPipeline({}).runBook(key);
  assert.equal(rerun.stats.targets, 1, JSON.stringify(rerun.stats), '只剩漂移的 t2 需要翻译');
});
await t('清理：exports 测试文件', () => {
  for (const f of [LG_TXT, `${LG_TXT}.manifest.json`, `${LG_TXT}.result.txt`]) { try { fs.unlinkSync(f); } catch { } }
  assert.ok(!fs.existsSync(LG_TXT));
});

console.log('== 设置页 v3：端点池 / 翻译与 Agent 端点选择 / 接口格式 / 助手参数 ==');
const setSched = new LlmScheduler({ engine, store, log: quiet, options: { workers: [] } });
const setAgSched = new LlmScheduler({ engine, store, log: quiet, options: { workers: [] } });
const setServer = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, scheduler: setSched, agentScheduler: setAgSched, makeClient, engine, port: 7367, log: quiet });
const sGet = async (p) => fetch(`http://127.0.0.1:7367${p}`).then((r) => r.json());
const sPost = async (p, body) => fetch(`http://127.0.0.1:7367${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
// 从零开始：先清空整池，避免受前面用例的遗留配置影响
await sPost('/settings', { workers: [], workerOff: {} });
const TLW = (id, key, extra = {}) => ({ id, model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key, concurrency: 1, profile: { id: '', values: {} }, ...extra });
await t('key 合并：端点池保存（同 id 留空保 key、新行写新 key）→ 掩码回显、明文不漏', async () => {
  await sPost('/settings', { workers: [TLW('tl0', 'key-AAAA1111', { profile: { id: 'deepseek', values: { reasoning_effort: 'low' } }, concurrency: 4 })] });
  await sPost('/settings', { workers: [TLW('tl0', '', { profile: { id: 'deepseek', values: { reasoning_effort: 'low' } }, concurrency: 4 }), TLW('tl1', 'key-CCCC3333')] });
  const s = await sGet('/settings');
  assert.equal(s.settings.workers.length, 2, JSON.stringify(s.settings.workers));
  assert.equal(s.settings.workers[0].key, 'key-…11', 'tl0 留空 → 沿用原 key 的掩码');
  assert.equal(s.settings.workers[1].key, 'key-…33', 'tl1 新 key 的掩码');
  assert.equal(s.settings.workers[0].profile.id, 'deepseek', '接口格式跟着保存走');
  assert.equal(s.settings.workers[0].concurrency, 4, '并发数跟着保存走（只存不生效）');
  assert.equal(s.settings.selection.translate, 'tl0', '未指定时翻译默认第一个启用端点');
  assert.equal(s.settings.selection.agent, 'tl0', '未指定时 Agent 默认第一个启用端点');
  assert.ok(Array.isArray(s.settings.workerProfiles) && s.settings.workerProfiles.length >= 6, '接口格式表随 /settings 下发');
  const defProfile = s.settings.workerProfiles.find((p) => p.id === '');
  assert.ok(defProfile.fields.some((f) => f.key === 'thinking_format'), '默认档带思考参数格式：' + JSON.stringify(defProfile));
  assert.ok(defProfile.fields.some((f) => f.key === 'reasoning_effort'), '默认档带思考强度');
  const raw = JSON.stringify(s);
  assert.ok(!raw.includes('key-AAAA1111') && !raw.includes('key-CCCC3333'), '明文 key 不得出现在 GET /settings');
});
await t('/settings/worker-key：仅回环控制台可读明文 key，站点白名单 Origin 被拒', async () => {
  await sPost('/settings', { workers: [TLW('tl0', 'key-AAAA1111'), TLW('nokey', ''), TLW('acp1', '', { profile: { id: 'antigravity-acp', values: {} } })] });
  const call = (body, origin) => fetch('http://127.0.0.1:7367/settings/worker-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const ok = await call({ id: 'tl0' }, 'http://127.0.0.1:7367');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.key, 'key-AAAA1111', '回环控制台应拿到明文 key');
  const local = await call({ id: 'tl0' }, 'http://localhost:7367');
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(local.body.key, 'key-AAAA1111', 'localhost 也算回环');
  const site = await call({ id: 'tl0' }, 'https://n.novelia.cc');
  assert.equal(site.status, 403, '站点白名单 Origin 不得读明文 key：' + JSON.stringify(site.body));
  assert.ok(!site.body.key, JSON.stringify(site.body));
  const miss = await call({ id: 'nope' });
  assert.equal(miss.status, 404, JSON.stringify(miss.body));
  const noKey = await call({ id: 'nokey' });
  assert.equal(noKey.status, 404, JSON.stringify(noKey.body));
  const acp = await call({ id: 'acp1' });
  assert.equal(acp.status, 400, JSON.stringify(acp.body));
  const raw = JSON.stringify(await sGet('/settings'));
  assert.ok(!raw.includes('key-AAAA1111'), '明文 key 不得回显到 GET /settings');
});
await t('翻译 / Agent 端点选择：各选一个，Agent 请求带它自己的 key', async () => {
  await sPost('/settings', { workers: [TLW('tl0', 'key-AAAA1111'), TLW('ag0', 'key-BBBB2222')] });
  await sPost('/settings', { llm: { workerId: 'tl0' }, agent: { llm: { workerId: 'ag0' } } });
  const s = await sGet('/settings');
  assert.equal(s.settings.selection.translate, 'tl0', JSON.stringify(s.settings.selection));
  assert.equal(s.settings.selection.agent, 'ag0', JSON.stringify(s.settings.selection));
  assert.equal(store.getConfig('llm').workerId, 'tl0');
  assert.equal((store.getConfig('agent') || {}).llm.workerId, 'ag0');
  const agLlm = createAgentLlm({
    scheduler: setAgSched,
    log: quiet,
    getWorkerId: () => ((store.getConfig('agent') || {}).llm || {}).workerId,
  });
  const chat = await agLlm.chat({ messages: [{ role: 'user', content: 'ping' }] });
  assert.equal(chat.ok, true, JSON.stringify(chat));
  assert.equal(chat.workerId, 'ag0', 'Agent 应点名 ag0：' + JSON.stringify(chat));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.ok((stats.keys['key-BBBB2222'] || 0) >= 1, 'Agent 请求应带 ag0 的 key：' + JSON.stringify(stats.keys));
});
await t('/auth 带 workers 也被忽略：端点/停用/选择一律不动（旧版页面推送不得再覆盖端点池）', async () => {
  // 先把翻译/Agent 都指到 ag0，再停用 tl0（选择仍有效）
  await sPost('/settings', { llm: { workerId: 'ag0' }, agent: { llm: { workerId: 'ag0' } }, workerOff: { tl0: true } });
  let s = await sGet('/settings');
  assert.equal(s.settings.selection.translate, 'ag0');
  assert.equal(s.settings.selection.agent, 'ag0');
  const before = s.settings.workers.map((w) => ({ id: w.id, model: w.model, key: w.key, off: w.off }));
  // 旧版油猴仍可能带 workers 推送：服务端必须整段忽略
  await sPost('/auth', { token: 'tok-ignored-workers', workers: [TLW('tl0', 'key-AAAA1111'), TLW('ag0', 'key-BBBB2222'), TLW('zz', 'key-9999aaaa')] });
  s = await sGet('/settings');
  assert.deepEqual(s.settings.workers.map((w) => ({ id: w.id, model: w.model, key: w.key, off: w.off })), before,
    '/auth 不得增删/改动端点：' + JSON.stringify(s.settings.workers));
  assert.equal(s.settings.selection.translate, 'ag0', '选择不受影响');
  assert.equal(s.settings.selection.agent, 'ag0');
  assert.equal(store.getConfig('token'), 'tok-ignored-workers', '凭据仍然更新');
  await sPost('/settings', { workerOff: { tl0: false } });
});
await t('/auth 只刷新凭据：lastSync 不再带 workersCount/lastWorkersAt', async () => {
  const before = await sGet('/settings');
  const ids = before.settings.workers.map((w) => w.id);
  assert.ok(ids.length >= 2, JSON.stringify(ids));
  const orig = before.settings.workers.map((w) => ({
    id: w.id, model: w.model, endpoint: w.endpoint, concurrency: w.concurrency, profile: w.profile || { id: '', values: {} },
  }));
  // 模拟设置页把模型改掉（key 留空 = 保持原值）
  await sPost('/settings', {
    workers: before.settings.workers.map((w) => ({
      id: w.id, model: 'mock-glossary-2', endpoint: `${MOCK}/v1`, key: '',
      concurrency: 1, profile: w.profile || { id: '', values: {} },
    })),
  });
  // 油猴自动同步只推 token / origin（不带 workers）
  await sPost('/auth', { token: 'tok-auto-only', origin: 'https://n.novelia.cc', auto: true });
  const s = await sGet('/settings');
  assert.equal(s.settings.workers.length, ids.length, '端点数量不变：' + JSON.stringify(s.settings.workers));
  assert.ok(s.settings.workers.every((w) => w.model === 'mock-glossary-2'), '不带 workers 的 /auth 不得改动端点池：' + JSON.stringify(s.settings.workers));
  assert.equal(s.settings.lastSync.workersCount, undefined, 'lastSync 不再记录 workersCount（清单同步已停用）');
  assert.equal(s.settings.lastSync.lastWorkersAt, undefined, 'lastSync 不再记录 lastWorkersAt');
  assert.equal(s.settings.lastSync.mode, 'auto');
  assert.equal(store.getConfig('token'), 'tok-auto-only', '凭据仍要更新');
  // 还原端点池（不依赖下一条用例的 /auth 全量覆盖）：后续用例单独跑也要看到干净池
  await sPost('/settings', { workers: orig.map((w) => ({ ...w, key: '' })) });
  const back = await sGet('/settings');
  assert.deepEqual(back.settings.workers.map((w) => w.model), orig.map((w) => w.model), '端点池已还原');
});
await t('停用的端点不进调度池；单 id 开关与整池保存都能重新启用', async () => {
  await sPost('/settings', { workers: [TLW('tl0', 'key-AAAA1111'), TLW('ag0', 'key-BBBB2222'), TLW('zz', 'key-9999aaaa')] });
  await sPost('/settings', { workerOff: { zz: true } });
  const off = await sGet('/status');
  assert.equal(off.llm.workers, 2, '停用的 zz 退出调度池：' + JSON.stringify(off.llm));
  assert.equal(off.llmAgent.workers, 2, '两个调度器共享启用池：' + JSON.stringify(off.llmAgent));
  await sPost('/settings', { workerOff: { zz: false } });
  const on = await sGet('/status');
  assert.equal(on.llm.workers, 3, '单 id 开关启用后回到池里');
  // 整池保存：同时提交 true/false，重新勾选的端点要能清掉旧停用状态
  await sPost('/settings', { workerOff: { tl0: true, ag0: true } });
  await sPost('/settings', {
    workers: [TLW('tl0', ''), TLW('ag0', ''), TLW('zz', '')],
    workerOff: { tl0: false, ag0: false, zz: false },
  });
  const back = await sGet('/settings');
  assert.deepEqual(back.settings.workers.map((w) => [w.id, w.off]), [['tl0', false], ['ag0', false], ['zz', false]], JSON.stringify(back.settings.workers));
  assert.equal(back.settings.selection.translate, 'zz', '选择 zz 仍然有效，不应被整池保存重置');
});
await t('翻译管线按「翻译端点」点名：只打中选中的 key', async () => {
  await sPost('/settings', { llm: { workerId: 'ag0' } });
  const bookId = `mock-trans-sel-${RUN}`;
  store.upsertBook({ key: `web:mock/${bookId}`, kind: 'web', providerId: 'mock', novelId: bookId, origin: MOCK, title: '' });
  const before = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  const selPipe = new TranslationPipeline({
    store, engine, workers: [], scheduler: setSched, makeClient, log: quiet,
    options: { level: 'expire', concurrency: 1 },
  });
  const r = await selPipe.runBook(`web:mock/${bookId}`);
  assert.ok(r.stats.requests > 0, JSON.stringify(r.stats));
  const after = await fetch(`${MOCK}/__stats`).then((x) => x.json());
  assert.ok((after.keys['key-BBBB2222'] || 0) > (before.keys['key-BBBB2222'] || 0), '应使用 ag0 的 key：' + JSON.stringify(after.keys));
  assert.equal(after.keys['key-AAAA1111'] || 0, before.keys['key-AAAA1111'] || 0, '不应打 tl0 的 key');
  assert.equal(after.keys['key-9999aaaa'] || 0, before.keys['key-9999aaaa'] || 0, '不应打 zz 的 key');
});
await t('三协议：同一个翻译请求按接口格式分别走 chat/completions、responses、messages', async () => {
  const want = [['deepseek', 'openai-completions'], ['openai-responses', 'openai-responses'], ['anthropic', 'anthropic-messages']];
  for (const [pid, proto] of want) {
    const sch = new LlmScheduler({ engine, store, log: quiet, options: { maxInFlight: 1, workers: [{ id: 'p-' + pid, model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'k-proto', profile: { id: pid, values: {} } }] } });
    const r = await sch.call([{ role: 'user', content: 'ping' }]);
    assert.equal(r.ok, true, pid + '：' + JSON.stringify(r));
    assert.equal(r.protocol, proto, pid + ' 走的协议');
    const st = await fetch(`${MOCK}/__stats`).then((x) => x.json());
    assert.equal(st.lastProtocol, proto, pid + ' mock 侧看到的协议');
  }
  const st = await fetch(`${MOCK}/__stats`).then((x) => x.json());
  assert.equal(st.lastBody.anthropicVersion, '2023-06-01', 'anthropic 请求带版本头');
});
await t('三协议：Agent 工具往返（responses 的 function_call_output / anthropic 的 tool_result）', async () => {
  const TOOLS = [{ type: 'function', function: { name: 'doing', description: '标记进行中', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }];
  for (const pid of ['openai-responses', 'anthropic']) {
    const sch = new LlmScheduler({ engine, store, log: quiet, options: { maxInFlight: 1, transportRetries: 0, workers: [{ id: 't-' + pid, model: 'mock-glossary-1', endpoint: `${MOCK}/v1?toolcall=doing`, key: 'k-tool', profile: { id: pid, values: {} } }] } });
    const llm = createAgentLlm({ scheduler: sch, log: quiet });
    const r1 = await llm.chat({ messages: [{ role: 'user', content: '干活' }], tools: TOOLS });
    assert.equal(r1.ok, true, pid + ' 第一轮：' + JSON.stringify(r1));
    assert.equal(r1.toolCalls.length, 1, pid + ' 应返回 1 个工具调用：' + JSON.stringify(r1));
    assert.equal(r1.toolCalls[0].name, 'doing');
    const r2 = await llm.chat({
      messages: [
        { role: 'user', content: '干活' },
        { role: 'assistant', content: '', toolCalls: [{ id: r1.toolCalls[0].id, name: 'doing', args: {}, argsRaw: r1.toolCalls[0].argsRaw }] },
        { role: 'tool', toolCallId: r1.toolCalls[0].id, content: '已记录' },
      ],
      tools: TOOLS,
    });
    assert.equal(r2.ok, true, pid + ' 第二轮：' + JSON.stringify(r2));
    assert.equal((r2.toolCalls || []).length, 0, pid + ' 回填工具结果后应给最终答复：' + JSON.stringify(r2));
    const st = await fetch(`${MOCK}/__stats`).then((x) => x.json());
    assert.deepEqual(st.lastTools, ['doing'], pid + ' mock 侧看到的工具名');
  }
});
await t('/auth 不覆盖本地端点池（旧版清单里的空 values 也不能抹掉思考设置）', async () => {
  const local = TLW('th0', 'key-TH000000', { profile: { id: '', values: { thinking_format: 'zai', reasoning_effort: 'high' } } });
  await sPost('/settings', { workers: [local] });
  await sPost('/auth', { workers: [TLW('th0', 'key-TH000000', { profile: { id: '', values: {} } })] });
  const s = await sGet('/settings');
  const w = s.settings.workers.find((x) => x.id === 'th0');
  assert.deepEqual(w.profile.values, { thinking_format: 'zai', reasoning_effort: 'high' }, '端点池只由设置页维护，/auth 一律不改');
  await sPost('/settings', { workers: [], workerOff: {} });
});
await t('思考兼容：默认档按显式格式发出各家参数（真实 mock 请求体）', async () => {
  const cases = [
    ['qwen', 'high', (b) => assert.equal(b.enable_thinking, true)],
    ['qwen-chat-template', 'high', (b) => assert.deepEqual(b.chat_template_kwargs, { enable_thinking: true, preserve_thinking: true })],
    ['deepseek', 'low', (b) => { assert.deepEqual(b.thinking, { type: 'enabled' }); assert.equal(b.reasoning_effort, 'low'); }],
    ['zai', 'high', (b) => { assert.deepEqual(b.thinking, { type: 'enabled', clear_thinking: false }); assert.equal(b.reasoning_effort, 'high'); }],
    ['openrouter', 'high', (b) => assert.deepEqual(b.reasoning, { effort: 'high' })],
    ['together', 'high', (b) => assert.deepEqual(b.reasoning, { enabled: true })],
    ['doubao', 'none', (b) => assert.equal(b.reasoning_effort, 'minimal')],
    ['gemini', 'minimal', (b) => assert.equal(b.reasoning_effort, 'low')],
  ];
  for (const [format, effort, check] of cases) {
    const sch = new LlmScheduler({
      engine, store, log: quiet,
      options: { maxInFlight: 1, workers: [{ id: 'th-' + format, model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'k-th', profile: { id: '', values: { thinking_format: format, reasoning_effort: effort } } }] },
    });
    const r = await sch.call([{ role: 'user', content: 'ping' }]);
    assert.equal(r.ok, true, format + '：' + JSON.stringify(r));
    const st = await fetch(`${MOCK}/__stats`).then((x) => x.json());
    check(st.lastBody);
  }
});
await t('think 框：内联多标签剥离后正文干净、reasoning 回传', async () => {
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { maxInFlight: 1, workers: [{ id: 'th-tag', model: 'mock-glossary-1', endpoint: `${MOCK}/v1?fail=thinktags`, key: 'k-th' }] } });
  const r = await sch.call([{ role: 'user', content: 'ping' }]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.content, '前言正文一正文二');
  assert.equal(r.reasoning, '思考A\n思考B');
});
await t('reasoning 字段回落：只有 message.reasoning 也能带回', async () => {
  const sch = new LlmScheduler({ engine, store, log: quiet, options: { maxInFlight: 1, workers: [{ id: 'th-r', model: 'mock-glossary-1', endpoint: `${MOCK}/v1?fail=reasoning`, key: 'k-th' }] } });
  const r = await sch.call([{ role: 'user', content: 'ping' }]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reasoning, '想过了');
  assert.ok(r.content.includes('jsonline'));
});
await t('助手参数：agent.llm 热更新 + maxSteps/toolResultMaxChars/approvalMode 回读', async () => {
  await sPost('/settings', { agent: { llm: { maxInFlight: 3 } } });
  const st = await sGet('/status');
  assert.equal(st.llmAgent.maxInFlight, 3, '助手池并发上限热更新');
  await sPost('/settings', { agent: { maxSteps: 13, toolResultMaxChars: 999, approvalMode: 'auto' } });
  const s2 = await sGet('/settings');
  assert.equal(s2.settings.agent.maxSteps, 13);
  assert.equal(s2.settings.agent.toolResultMaxChars, 999);
  assert.equal(s2.settings.agent.approvalMode, 'auto');
  const cfg = await sGet('/agent/config');
  assert.equal(cfg.approvalMode, 'auto');
});
await t('清理：设置页 v2 服务器', () => { setServer.close(); });

console.log('== 网络代理（出网）：设置回读 / 非法值 / 回环直连 / 探测端点 ==');
const pxServer = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, scheduler: setSched, agentScheduler: setAgSched, makeClient, engine, port: 7374, log: quiet });
const pGet = async (p) => fetch(`http://127.0.0.1:7374${p}`).then((r) => r.json());
const pPost = async (p, body) => fetch(`http://127.0.0.1:7374${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
await t('代理默认关闭；保存后 /settings 与 /status 回读一致（立即生效，无需重启）', async () => {
  const d0 = await pGet('/settings');
  assert.equal(d0.settings.proxy.enabled, false, JSON.stringify(d0.settings.proxy));
  assert.equal(d0.settings.proxy.noProxy, DEFAULT_NO_PROXY);
  const saved = await pPost('/settings', { proxy: { enabled: true, url: 'http://127.0.0.1:1', noProxy: '127.0.0.1,localhost,::1' } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const s = await pGet('/settings');
  assert.equal(s.settings.proxy.enabled, true);
  assert.equal(s.settings.proxy.url, 'http://127.0.0.1:1');
  const st = await pGet('/status');
  assert.equal(st.proxy.enabled, true, JSON.stringify(st.proxy));
});
await t('非法代理地址（socks5）→ 400 且不落库（保留上一个合法值）', async () => {
  const r = await pPost('/settings', { proxy: { enabled: true, url: 'socks5://127.0.0.1:1080' } });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(String(r.error), /只支持 http/);
  const s = await pGet('/settings');
  assert.equal(s.settings.proxy.url, 'http://127.0.0.1:1', '非法保存不应改动已存配置');
});
await t('代理启用（指向死代理）时回环仍直连：mock 流程不受影响', async () => {
  const proxyFetch = createProxyFetch({ getProxy: () => store.getConfig('proxy') });
  const res = await proxyFetch(`${MOCK}/__stats`);
  assert.equal(res.status, 200, '默认直连列表含 127.0.0.1，mock 不应被代理');
  const body = await res.json();
  assert.ok(Number(body.requests) >= 0, 'mock /__stats 应能正常解析：' + JSON.stringify(body).slice(0, 120));
});
await t('POST /proxy/test：直连成功 / 死代理失败（对比语义）', async () => {
  const r = await pPost('/proxy/test', { proxy: { enabled: true, url: 'http://127.0.0.1:1', noProxy: '' }, targetUrl: `${MOCK}/__stats` });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.direct.ok, true, JSON.stringify(r.direct));
  assert.equal(r.direct.status, 200);
  assert.equal(r.proxied.ok, false, JSON.stringify(r.proxied));
  assert.ok(r.proxied.error, '失败时应带错误原因');
});
await t('POST /proxy/test：代理未启用 → 两侧都直连', async () => {
  const r = await pPost('/proxy/test', { proxy: { enabled: false, url: '' }, targetUrl: `${MOCK}/__stats` });
  assert.equal(r.direct.ok, true, JSON.stringify(r.direct));
  assert.equal(r.proxied.ok, true, JSON.stringify(r.proxied));
});
await t('POST /proxy/test：非法 targetUrl → 400', async () => {
  const r = await pPost('/proxy/test', { targetUrl: 'ftp://example.com/x' });
  assert.equal(r.ok, false, JSON.stringify(r));
});
await t('清理：恢复默认（关闭代理）并关闭服务器', async () => {
  await pPost('/settings', { proxy: { enabled: false, url: '', noProxy: DEFAULT_NO_PROXY } });
  const s = await pGet('/settings');
  assert.equal(s.settings.proxy.enabled, false);
  pxServer.close();
});

console.log('== 项目化：会话绑定项目 + 系统提示注入 ==');
const projBook = `web:mock/${TRANS_BOOK}`;
const projSched = new LlmScheduler({ engine, store, log: quiet, options: { workers: [mkW('proj', 'projkey', '')], maxInFlight: 1 } });
const projLlm = createAgentLlm({ scheduler: projSched, log: quiet });
const projLoop = createAgentLoop({ store, chat: projLlm.chat, takeUsage: projLlm.takeUsage, tools: [doingTool], log: quiet });
const projServer = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, scheduler: projSched, agentScheduler: projSched, agentLoop: projLoop, makeClient, engine, port: 7368, log: quiet });
await t('会话绑书：创建带 bookKey → /agent/config 回读', async () => {
  const r = await fetch('http://127.0.0.1:7368/agent/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'proj-session', bookKey: projBook }) }).then((x) => x.json());
  assert.ok(r.sessionId, JSON.stringify(r));
  globalThis.__projSession = r.sessionId;
  const cfg = await fetch('http://127.0.0.1:7368/agent/config').then((x) => x.json());
  const row = (cfg.sessions || []).find((x) => x.id === r.sessionId);
  assert.ok(row, '会话应在列表中（上限 100）');
  assert.equal(row.bookKey, projBook, JSON.stringify(row));
});
await t('绑书会话系统提示含【当前项目】；无书会话不含', async () => {
  const r1 = await projLoop.runTurn(globalThis.__projSession, '你好', {});
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const st1 = await fetch(`${MOCK}/__stats`).then((x) => x.json());
  assert.ok(String(st1.lastSystem || '').includes('【当前项目】'), String(st1.lastSystem || '').slice(0, 240));
  assert.ok(String(st1.lastSystem).includes(projBook), '应含项目 key');
  const sid2 = store.createAgentSession({ title: 'plain-session' });
  const r2 = await projLoop.runTurn(sid2, '你好', {});
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const st2 = await fetch(`${MOCK}/__stats`).then((x) => x.json());
  assert.ok(!String(st2.lastSystem || '').includes('【当前项目】'), String(st2.lastSystem || '').slice(0, 240));
});
await t('清理：项目化测试服务器', () => { projServer.close(); });

console.log('== Agent 工作区（workspace_run / workspace_apply） ==');
const WS_ROOT = path.join(TEST_ROOT, 'ws-root');
const WS_BOOK_KEY = `web:mock/mock-import-ws-${RUN}`;
store.upsertBook({ key: WS_BOOK_KEY, kind: 'web', providerId: 'mock', novelId: `mock-import-ws-${RUN}`, origin: MOCK, title: '工作区测试书' });
const wsDoing = [];
const wsCtx = {
  store,
  sessionId: 'ws-test-session',
  bookKey: WS_BOOK_KEY,
  book: store.getBook(WS_BOOK_KEY),
  onEvent: (e) => { if (e.type === 'doing') wsDoing.push(e.text); },
  options: {},
  approvalMode: 'auto',
  deps: { engine, makeClient, workspaceRoot: WS_ROOT, queueBusy: () => false },
};
const [wsRunTool, wsApplyTool] = createWorkspaceTools();
const wsApplyPreviewAndExecute = async () => {
  const preview = await wsApplyTool.preview({}, wsCtx);
  const result = await wsApplyTool.execute({}, wsCtx);
  return { preview, result };
};
await t('run：脚本读数据集 + ws.doing + ws.read 章节 + 写变更文件', async () => {
  const record = await wsRunTool.execute({ script: [
    'const fs = await import("node:fs");',
    'const rules = fs.readFileSync("rules/entries.jsonl", "utf8").trim().split("\\n").filter(Boolean);',
    'await ws.doing("已读 " + rules.length + " 条规则");',
    'const ch = await ws.read({ kind: "read", subkind: "chapter", chapterId: "ch1" });',
    'console.log("WS-OK rules=" + rules.length + " jpLines=" + ch.paragraphJp.length);',
    'fs.writeFileSync("changes/rules/creates.jsonl", JSON.stringify({ kind: "post_replacement", pattern: "【工作区】", replacement: "【译】" }) + "\\n");',
  ].join('\n') }, wsCtx);
  assert.equal(record.exitCode, 0, JSON.stringify(record));
  assert.equal(record.stderr.bytes, 0, JSON.stringify(record.stderr));
  assert.ok(String(record.stdout.content).includes('WS-OK'), JSON.stringify(record.stdout));
  assert.ok(wsDoing.some((t) => t.includes('条规则')), JSON.stringify(wsDoing));
  assert.ok(fs.existsSync(path.join(WS_ROOT, 'ws-test-session', 'changes', 'rules', 'creates.jsonl')), '变更文件已写');
  assert.ok(fs.existsSync(path.join(WS_ROOT, 'ws-test-session', 'contract.json')), '契约已落盘');
  assert.ok(fs.existsSync(path.join(WS_ROOT, 'ws-test-session', 'reference', 'workspace.md')), '参考文档已生成');
  assert.ok(fs.existsSync(path.join(WS_ROOT, 'ws-test-session', 'warnings', 'entries.jsonl')), 'warnings 数据集已生成');
});
await t('沙箱：写工作区外 / 子进程 被权限模型拒绝', async () => {
  const record = await wsRunTool.execute({ script: [
    'const fs = await import("node:fs");',
    'try { fs.writeFileSync("../outside.txt", "x"); console.log("WROTE-OUTSIDE"); } catch (e) { console.log("FS-DENIED"); }',
    'try { const cp = await import("node:child_process"); cp.execSync("echo hi"); console.log("CHILD-OK"); } catch (e) { console.log("CHILD-DENIED"); }',
  ].join('\n') }, wsCtx);
  assert.equal(record.exitCode, 0, JSON.stringify(record));
  const text = String(record.stdout.content || '');
  assert.ok(text.includes('FS-DENIED'), text);
  assert.ok(text.includes('CHILD-DENIED'), text);
  assert.ok(!text.includes('WROTE-OUTSIDE') && !text.includes('CHILD-OK'), text);
});
await t('apply 全绿批（auto）：规则 + 术语 + 提示词 → applied、回读校验过', async () => {
  const root = path.join(WS_ROOT, 'ws-test-session');
  const promptFp = JSON.parse(fs.readFileSync(path.join(root, 'prompts.json'), 'utf8')).thinking.fp;
  fs.writeFileSync(path.join(root, 'changes', 'rules', 'creates.jsonl'), JSON.stringify({ kind: 'post_replacement', pattern: '【工作区】', replacement: '【译】' }) + '\n', 'utf8');
  fs.writeFileSync(path.join(root, 'changes', 'glossary', 'creates.jsonl'), JSON.stringify({ src: 'アルテ', dst: '阿尔缇', info: '主角' }) + '\n', 'utf8');
  fs.writeFileSync(path.join(root, 'changes', 'prompts', 'updates.jsonl'), JSON.stringify({ kind: 'thinking', fp: promptFp, text: '{format_rules} 工作区测试' }) + '\n', 'utf8');
  const { preview, result } = await wsApplyPreviewAndExecute();
  assert.equal(preview.counts.rules, 1, JSON.stringify(preview));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.ok(result.applied.rules === 1 && result.applied.glossary === 1 && result.applied.prompts === 1, JSON.stringify(result.applied));
  assert.ok((store.listRules(WS_BOOK_KEY) || []).some((r) => r.pattern === '【工作区】'), '规则已入库');
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.equal(stats.lastGlossaryPut.body['アルテ'], '阿尔缇 #主角', JSON.stringify(stats.lastGlossaryPut));
  assert.ok((store.listPrompts('') || []).some((p) => p.slot === 'thinking' && p.text.includes('工作区测试')), '提示词已写入');
});
await t('apply fp 漂移：rejected + destroyed + changes 清空', async () => {
  const root = path.join(WS_ROOT, 'ws-test-session');
  fs.writeFileSync(path.join(root, 'changes', 'glossary', 'updates.jsonl'), JSON.stringify({ src: 'アルテ', fp: 'zzzz', dst: '错译' }) + '\n', 'utf8');
  const { result } = await wsApplyPreviewAndExecute();
  assert.equal(result.status, 'rejected', JSON.stringify(result));
  assert.equal(result.destroyed, true);
  assert.ok(result.rejected.some((r) => r.reason === 'fp_mismatch'), JSON.stringify(result.rejected));
  assert.equal(fs.readFileSync(path.join(root, 'changes', 'glossary', 'updates.jsonl'), 'utf8'), '', 'changes 已清空');
});
await t('apply partial：合法规则 + 漂移提示词 → 部分提交', async () => {
  const root = path.join(WS_ROOT, 'ws-test-session');
  fs.writeFileSync(path.join(root, 'changes', 'rules', 'creates.jsonl'), JSON.stringify({ kind: 'pre_replacement', pattern: '部分提交', replacement: 'OK' }) + '\n', 'utf8');
  fs.writeFileSync(path.join(root, 'changes', 'prompts', 'updates.jsonl'), JSON.stringify({ kind: 'base', fp: 'aaaa', text: '{format_rules} 漂移' }) + '\n', 'utf8');
  const { result } = await wsApplyPreviewAndExecute();
  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.ok((store.listRules(WS_BOOK_KEY) || []).some((r) => r.pattern === '部分提交'), '合法规则已入库');
  assert.equal(result.destroyed, true);
});
await t('apply 坏 JSONL：invalid_change 行被拒、好行照常', async () => {
  const root = path.join(WS_ROOT, 'ws-test-session');
  fs.writeFileSync(path.join(root, 'changes', 'rules', 'creates.jsonl'), 'not-json\n' + JSON.stringify({ kind: 'post_replacement', pattern: '坏行邻居' }) + '\n', 'utf8');
  const { result } = await wsApplyPreviewAndExecute();
  assert.equal(result.status, 'partial', JSON.stringify(result));
  assert.ok(result.rejected.some((r) => r.reason === 'invalid_change'), JSON.stringify(result.rejected));
  assert.ok((store.listRules(WS_BOOK_KEY) || []).some((r) => r.pattern === '坏行邻居'), '好行已入库');
});
await t('清理：工作区测试目录 + 工具元数据', () => {
  fs.rmSync(WS_ROOT, { recursive: true, force: true });
  assert.ok(wsRunTool.requiresApproval !== true, 'workspace_run 自动执行');
  assert.equal(wsApplyTool.requiresApproval, true, 'workspace_apply 需审批');
  assert.ok(!fs.existsSync(WS_ROOT));
});

console.log('== 连接配置：/ping、lastSync、白名单、端口持久化 ==');
const wsRunner = new WorkspaceRunner({ store, pipeline: mkPipeline({}), log: quiet });
const legacyFixture = new WorkspaceRunner({ store, pipeline: {}, log: quiet, legacyReplay: true });
// 新增控制面用假实现：只验证路由/状态透传；登录/刷新算法在 auth-test，爬虫加载/回写在 crawler-test。
const authState = { tokenExp: Date.now() + 7200 * 1000, cleared: false, pushed: [], autoRefresh: true };
const authSession = {
  status() {
    return {
      configured: true, username: 'alice', passwordSet: true, autoRefresh: authState.autoRefresh, tokenSet: true,
      tokenExp: authState.tokenExp, tokenSource: 'login', lastRefreshAt: 0, lastError: '', baseUrl: 'https://auth.test',
    };
  },
  async login({ username, password }) {
    if (!username) throw new Error('用户名不能为空');
    if (password === 'bad') throw new Error('登录失败 HTTP 401');
    return { tokenExp: authState.tokenExp, auth: this.status() };
  },
  async refresh() { return { tokenExp: authState.tokenExp, auth: this.status() }; },
  clear() { authState.cleared = true; return { cleared: true }; },
  setAutoRefresh(on) { authState.autoRefresh = on === true; return this.status(); },
  acceptPushedToken(token) { authState.pushed.push(token); return token === 'later-token'; },
};
const crawlerState = { loaded: false, modulePath: '', transport: 'auto', lastError: '', providers: [] };
const crawlerService = {
  status() { return { ...crawlerState }; },
  async configure({ modulePath, transport }) {
    if (transport === 'bad') throw new Error('未知抓取传输方式：bad');
    crawlerState.transport = transport || 'auto';
    crawlerState.modulePath = modulePath || '';
    crawlerState.loaded = Boolean(modulePath);
    crawlerState.providers = crawlerState.loaded ? ['syosetu', 'kakuyomu'] : [];
    return { modulePath: crawlerState.modulePath, transport: crawlerState.transport };
  },
  async reload() { crawlerState.loaded = true; crawlerState.providers = ['syosetu']; return this.status(); },
};
const { BrowserBridge } = await imp('browser-bridge.mjs');
const browserBridge = new BrowserBridge({ log: quiet });
const connServer = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, scheduler: setSched, agentScheduler: setAgSched, makeClient, engine, port: 7369, log: quiet, workspaceRunner: wsRunner, authSession, crawlerService, browserBridge });
const C = 'http://127.0.0.1:7369';
await t('/ping：无需凭据、带版本', async () => {
  const ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.ok, true, JSON.stringify(ping));
  assert.equal(ping.name, 'ntr-daemon');
  assert.equal(ping.port, 7369);
  assert.ok(String(ping.version).startsWith('v0.8.'));
});
await t('/auth 记录 lastSync（origin/UA 摘要/auto 标记；不再记 workers 数）→ /status 暴露', async () => {
  await fetch(`${C}/auth`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT) Chrome/140.0.0.0' },
    body: JSON.stringify({ token: 'tok-conn', workers: [TLW('w0', 'k0')], origin: 'https://n.novelia.cc' }),
  });
  let status = await fetch(`${C}/status`).then((r) => r.json());
  let ls = status.lastSync;
  assert.ok(ls && ls.at > 0, JSON.stringify(ls));
  assert.equal(ls.origin, 'https://n.novelia.cc');
  assert.equal(ls.ua, 'Chrome/140', JSON.stringify(ls));
  assert.equal(ls.workersCount, undefined, '端点清单同步已停用');
  assert.equal(ls.tokenSet, true);
  assert.equal(ls.mode, 'manual', '不带 auto 的推送记 manual');
  await fetch(`${C}/auth`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'tok-conn2', workers: [TLW('w0', 'k0')], origin: 'https://n.novelia.cc', auto: true }),
  });
  status = await fetch(`${C}/status`).then((r) => r.json());
  ls = status.lastSync;
  assert.equal(ls.mode, 'auto', 'auto:true 记自动同步');
  const settings = await fetch(`${C}/settings`).then((r) => r.json());
  assert.ok(settings.settings.lastSync && settings.settings.lastSync.at > 0, 'GET /settings 也带 lastSync');
});
await t('/auth 隔离测试站与正式站，拒绝时不碰凭据、同步记录或待同步请求', async () => {
  const db = new Store(':memory:');
  const server = await startServer({ store: db, port: 0, log: quiet, authSession });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, origin) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) }, body: JSON.stringify(body),
  });
  const site = 'https://n.novelia.cc', mirror = 'https://mirror.example.com';
  const snapshot = () => ['origin', 'token', 'tokenMeta', 'lastSync', 'authRequest'].map(k => db.getConfig(k));
  try {
    assert.equal((await post('/auth', { token: 'site-token', origin: site, auto: true }, site)).status, 200);
    assert.equal(db.bookOrigin({}), site);
    assert.equal(db.getConfig('token'), 'site-token');
    await post('/auth/request', {});
    const before = snapshot(), pushed = authState.pushed.length;
    for (const [header, origin, auto] of [
      [MOCK, MOCK, true], ['http://localhost:19234', 'http://localhost:19234', false],
      [MOCK, undefined, true], [MOCK, site, true], [site, MOCK, true],
      [undefined, MOCK, true], [undefined, 'http://192.168.1.2', true], [undefined, 'not a URL', true],
    ]) {
      const res = await post('/auth', { token: 'test-page', origin, auto }, header);
      assert.equal(res.status, 403, `${header} / ${origin}`);
      assert.equal((await res.json()).ok, false);
      assert.deepEqual(snapshot(), before);
      assert.equal(authState.pushed.length, pushed, '应在凭据仲裁前拒绝');
    }
    assert.equal((await fetch(base + '/ping').then(r => r.json())).pendingAuth, true);
    assert.equal((await post('/auth', { token: 'console-token' }, base)).status, 200);
    assert.equal(db.getConfig('token'), 'console-token');
    assert.equal(db.getConfig('authRequest'), null);
    await post('/settings', { origin: site, serve: { origins: [mirror] } });
    assert.equal((await post('/auth', { token: 'mirror-token', origin: mirror, auto: true }, mirror)).status, 200);
    assert.equal(db.getConfig('lastSync').origin, mirror);
    assert.equal(db.bookOrigin({}), site, '镜像同步不切换默认站点');
    await post('/settings', { origin: MOCK + '/' });
    assert.equal((await post('/auth', { token: 'mock-token', origin: MOCK, auto: true }, MOCK)).status, 200);
    assert.equal(db.getConfig('token'), 'mock-token');
    const mockState = snapshot();
    assert.equal((await post('/auth', { token: 'site-token', origin: site }, site)).status, 403);
    assert.equal((await post('/auth', { token: 'other-test' }, 'http://127.0.0.1:19234')).status, 403);
    assert.deepEqual(snapshot(), mockState, '显式测试库只接收同源测试页面的推送');
  } finally { server.close(); db.close(); }
});
await t('同步请求标志：/auth/request 置位 → /ping.pendingAuth → /auth 清位 → 过期失效（永远不含清单）', async () => {
  const req = await fetch(`${C}/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.json());
  assert.equal(req.ok, true, JSON.stringify(req));
  assert.ok(req.at > 0, JSON.stringify(req));
  assert.equal(req.withWorkers, false, '只刷凭据');
  let st = await fetch(`${C}/settings`).then((r) => r.json());
  assert.ok(st.settings.authRequest && st.settings.authRequest.at > 0, 'settings 暴露 authRequest：' + JSON.stringify(st.settings.authRequest));
  assert.equal(st.settings.authRequest.withWorkers, undefined, 'authRequest 不再带清单语义');
  let ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuth, true, 'ping 报 pendingAuth');
  assert.equal(ping.pendingAuthWorkers, false, '永久 false：没有清单同步');
  await fetch(`${C}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'tok-sync-req' }) });
  ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuth, false, '收到推送后清位');
  st = await fetch(`${C}/settings`).then((r) => r.json());
  assert.equal(st.settings.authRequest, null);
  // 旧版控制台/旧版脚本仍传 withWorkers=true：服务端明确忽略
  const legacy = await fetch(`${C}/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ withWorkers: true }) }).then((r) => r.json());
  assert.equal(legacy.withWorkers, false, 'withWorkers 请求被忽略');
  ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuth, true);
  assert.equal(ping.pendingAuthWorkers, false, '即使请求带 withWorkers，/ping 也不报清单同步');
  st = await fetch(`${C}/settings`).then((r) => r.json());
  assert.equal(st.settings.authRequest.withWorkers, undefined);
  // 无论带不带 workers，/auth 都清位且不动端点池
  const beforePool = (await fetch(`${C}/settings`).then((r) => r.json())).settings.workers.map((w) => w.id);
  await fetch(`${C}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'tok-sync-req-2', workers: [TLW('w0', 'k0')] }) });
  ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuth, false, '带 workers 的旧版推送同样清位');
  st = await fetch(`${C}/settings`).then((r) => r.json());
  assert.deepEqual(st.settings.workers.map((w) => w.id), beforePool, '端点池不被旧版推送改动');
  // 过期语义：5 分钟前的请求不再算数（防陈旧请求把 token 又推一遍）
  await fetch(`${C}/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  store.setConfig('authRequest', { at: Date.now() - 6 * 60 * 1000 });
  ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuth, false, '过期请求不算数');
  assert.equal(ping.pendingAuthWorkers, false);
  store.setConfig('authRequest', null);
});
await t('/auth/request 空 body / 坏 JSON 按仅凭据处理，不 500', async () => {
  const r1 = await fetch(`${C}/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r1.status, 200, '无 body 不报错');
  const bad = await fetch(`${C}/auth/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 200, '坏 JSON 不 500');
  const j = await bad.json();
  assert.equal(j.withWorkers, false);
  const ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingAuthWorkers, false);
  store.setConfig('authRequest', null);
});

console.log('== 移植工作区：/workspace 快照 / 手动同步 / 配置 / 控制面 ==');
const WS_TASK = 'web/mock/ws-sync-1?level=all&startIndex=0&endIndex=10';
const wsPost = (p, body) => fetch(`${C}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));
const wsGet = () => fetch(`${C}/workspace`).then((r) => r.json());
await t('/workspace 初始：空队列、默认分段/上下文、/ping.pendingWorkspace=false', async () => {
  const st = await wsGet();
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.running, false);
  assert.equal(st.queue.length, 0);
  assert.equal(st.config.segLength, 1500);
  assert.equal(st.config.segMaxLines, 20, '工作区 Sakura 默认每段最多 20 行');
  assert.equal(st.config.prevSegLength, 3000, '前文预算按原文+译文合计，默认 3000');
  assert.equal(st.config.prevSegCount, 2, '前文对照最多 2 段');
  assert.equal(st.config.nextSegCount, 1, '后文参考 1 段');
  assert.equal(st.config.secondaryWorkerId, '', '端点 2 默认关闭');
  assert.equal(st.config.autoImport, true);
  assert.equal(st.lanes.length, 2, '两条端点 lane');
  assert.equal(st.currentTask, '');
  assert.ok(st.lanes.every((l) => l.running === false && l.currentTask === ''));
  assert.equal(st.lanes[1].configured, false, '端点 2 未配置');
  assert.deepEqual(st.locks, [], '初始无运行锁');
  assert.equal(typeof st.llm.maxInFlight, 'number', '返回全局并发上限');
  const ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingWorkspace, false);
  assert.equal(ping.pendingWorkspaceOps, 0);
});
await t('站点快照同步已停用：/workspace/snapshot 返回 disabled，不入队、不写镜像、不墓碑', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const r = await wsPost('/workspace/snapshot', {
    origin: 'https://n.novelia.cc', page: '/workspace/gpt-pipeline', auto: true, readable: true,
    workersCount: 2, uncompletedCount: 2,
    jobs: [
      { task: WS_TASK, description: 'web sync', createAt: 1, progress: { finished: 1, total: 4, error: 0 } },
      { task: 'local/v1', description: '本地书架', createAt: 2, progress: {} },
    ],
    records: [{ task: 'web/mock/ws-done', description: 'done', createAt: 3, finishAt: 4, progress: { finished: 1, total: 1 } }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.disabled, true, '快照导入已停用：' + JSON.stringify(r.data));
  assert.equal(r.data.imported, 0);
  const st = await wsGet();
  assert.equal(st.queue.length, 0, '不得从快照入队');
  assert.equal((st.siteJobs || []).length, 0, '不再保留站点快照镜像');
  assert.equal((st.siteRecords || []).length, 0);
  assert.equal(st.snapshot, null, '不再记录快照');
  const persistedSnap = store.getConfig('workspaceSnapshot');
  assert.ok(persistedSnap === null || persistedSnap === undefined, '快照不落库：' + JSON.stringify(persistedSnap));
});
await t('手动同步已停用：/workspace/request 返回 disabled，且不会置 pendingWorkspace', async () => {
  const req = await wsPost('/workspace/request', {});
  assert.equal(req.status, 200, JSON.stringify(req.data));
  assert.equal(req.data.disabled, true);
  const req2 = await wsPost('/workspace/request', { mode: 'additive' });
  assert.equal(req2.status, 200, '旧 mode 也照常应答，不再校验：' + JSON.stringify(req2.data));
  assert.equal(req2.data.disabled, true);
  const ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingWorkspace, false, '/ping 不再请求站点推快照');
  assert.equal(store.getConfig('workspaceSyncRequest'), undefined, '不落同步请求标记');
});
await t('配置：segLength 最小 100、segMaxLines 1..200、prevSegLength 可为 0、段数 0..20、autoImport 开关', async () => {
  const r = await wsPost('/workspace/config', { segLength: 5, segMaxLines: 0, prevSegLength: -1, prevSegCount: -1, nextSegCount: 99, autoImport: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.config.segLength, 100);
  assert.equal(r.data.config.segMaxLines, 1);
  assert.equal(r.data.config.prevSegLength, 0);
  assert.equal(r.data.config.prevSegCount, 0);
  assert.equal(r.data.config.nextSegCount, 20);
  assert.equal(r.data.config.autoImport, false);
  const r2 = await wsPost('/workspace/config', { segMaxLines: 9999 });
  assert.equal(r2.data.config.segMaxLines, 200);
  const st = await wsGet();
  assert.equal(st.config.segLength, 100);
  await wsPost('/workspace/config', { segLength: 1500, segMaxLines: 20, prevSegLength: 3000, prevSegCount: 2, nextSegCount: 1, autoImport: true });
});
await t('控制面：重试/置顶/置底/删除；运行中删除 400', async () => {
  wsRunner.addTasks([WS_TASK]);
  store.updateWorkspaceJob(WS_TASK, { state: 'failed', error: 'mock fail' });
  let r = await wsPost('/workspace/control', { action: 'retry', task: WS_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob(WS_TASK).state, 'pending');
  r = await wsPost('/workspace/control', { action: 'move-top', task: WS_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await wsPost('/workspace/control', { action: 'move-bottom', task: WS_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  legacyFixture.importSnapshot({
    readable: true,
    jobs: [
      { task: WS_TASK, description: 'web sync', createAt: 1, progress: { finished: 1, total: 4, error: 0 } },
      { task: 'web/mock/ws-move', description: 'move', createAt: 7, progress: { finished: 0, total: 2 } },
    ],
  });
  r = await wsPost('/workspace/control', { action: 'move-up', task: 'web/mock/ws-move' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(wsRunner.state().queue.map((x) => x.task).slice(0, 2), ['web/mock/ws-move', WS_TASK]);
  r = await wsPost('/workspace/control', { action: 'move-down', task: 'web/mock/ws-move' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(wsRunner.state().queue.map((x) => x.task).slice(0, 2), [WS_TASK, 'web/mock/ws-move']);
  wsRunner.lanes[0].currentTask = WS_TASK;
  r = await wsPost('/workspace/control', { action: 'delete', task: WS_TASK });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.ok(String(r.data.error).includes('正在运行'));
  wsRunner.lanes[0].currentTask = '';
  r = await wsPost('/workspace/control', { action: 'delete', task: WS_TASK });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob(WS_TASK), null);
  r = await wsPost('/workspace/control', { action: 'delete', task: 'web/mock/ws-move' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await wsPost('/workspace/control', { action: 'nope' });
  assert.equal(r.status, 400);
});
await t('控制面：reorder / clear-queue / clear-records（对齐旧 GPT 工作区）', async () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  store.clearWorkspaceJobs('ignored');
  legacyFixture.importSnapshot({
    readable: true,
    jobs: [
      { task: 'web/mock/ws-o1', description: 'o1', createAt: 11, progress: { finished: 0, total: 2 } },
      { task: 'web/mock/ws-o2', description: 'o2', createAt: 12, progress: { finished: 0, total: 2 } },
      { task: 'web/mock/ws-o3', description: 'o3', createAt: 13, progress: { finished: 0, total: 2 } },
    ],
  });
  let r = await wsPost('/workspace/control', { action: 'reorder', tasks: ['web/mock/ws-o3', 'web/mock/ws-o1', 'web/mock/ws-o2'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(wsRunner.state().queue.map((x) => x.task).slice(0, 3), ['web/mock/ws-o3', 'web/mock/ws-o1', 'web/mock/ws-o2']);
  // 未知任务被忽略
  r = await wsPost('/workspace/control', { action: 'reorder', tasks: ['web/mock/ws-nope', 'web/mock/ws-o2', 'web/mock/ws-o3', 'web/mock/ws-o1'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(wsRunner.state().queue.map((x) => x.task).slice(0, 3), ['web/mock/ws-o2', 'web/mock/ws-o3', 'web/mock/ws-o1']);
  // 清空队列：不含运行中
  store.updateWorkspaceJob('web/mock/ws-o1', { state: 'running' });
  r = await wsPost('/workspace/control', { action: 'clear-queue' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob('web/mock/ws-o1').state, 'running', '运行中保留');
  assert.equal(store.getWorkspaceJob('web/mock/ws-o2'), null);
  assert.equal(store.getWorkspaceJob('web/mock/ws-o3'), null);
  store.updateWorkspaceJob('web/mock/ws-o1', { state: 'pending' });
  // 清空完成记录
  store.updateWorkspaceJob('web/mock/ws-o1', { state: 'done' });
  r = await wsPost('/workspace/control', { action: 'clear-records' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob('web/mock/ws-o1'), null);
  assert.deepEqual(store.db.prepare('SELECT kind FROM workspace_ops').all(), []);
  for (const action of ['ops-retry', 'reimport']) assert.equal((await wsPost('/workspace/control', { action })).data.disabled, true);
});
await t('控制面：retry-all 覆盖 ignored；top 参数置顶', async () => {
  store.db.exec('DELETE FROM workspace_ops');
  store.clearWorkspaceJobs('pending');
  store.clearWorkspaceJobs('failed');
  store.clearWorkspaceJobs('done');
  store.clearWorkspaceJobs('ignored');
  legacyFixture.importSnapshot({
    readable: true,
    jobs: [{ task: 'web/mock/ws-r1', description: 'r1', createAt: 21, progress: { finished: 0, total: 2 } }],
  });
  store.updateWorkspaceJob('web/mock/ws-r1', { state: 'ignored', error: '不可执行' });
  let r = await wsPost('/workspace/control', { action: 'retry-all' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob('web/mock/ws-r1').state, 'pending', 'ignored 也被重置');
  let ops = store.db.prepare("SELECT payloadJson FROM workspace_ops WHERE kind='retry-all'").all();
  assert.equal(ops.length, 0);
  store.db.exec('DELETE FROM workspace_ops');
  store.updateWorkspaceJob('web/mock/ws-r1', { state: 'failed' });
  r = await wsPost('/workspace/control', { action: 'retry-all', top: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  ops = store.db.prepare("SELECT payloadJson FROM workspace_ops WHERE kind='retry-all'").all();
  assert.equal(ops.length, 0);
});
await t('控制面 add：批量/对象/去重/不可执行/重复；origin=daemon', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const a = `web/mock/native-a-${RUN}?level=all`;
  const b = `web/mock/native-b-${RUN}?level=all`;
  let r = await wsPost('/workspace/control', {
    action: 'add', source: 'browser',
    tasks: [{ task: a, description: '原生 A' }, b, `${a}`, { task: 'local/nope', description: '本地' }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.added, 2, JSON.stringify(r.data.result));
  assert.equal(r.data.result.unsupported.length, 1);
  assert.equal(r.data.result.unsupported[0].task, 'local/nope');
  const st = await wsGet();
  const rowA = st.queue.find((x) => x.task === a);
  assert.equal(rowA.origin, 'daemon');
  assert.equal(rowA.state, 'pending');
  assert.equal(rowA.description, '原生 A');
  assert.equal(rowA.logCount, 1, JSON.stringify(rowA));
  assert.deepEqual(rowA.logs, [], '轮询默认不给非活动行带日志');
  const stTail = await fetch(`${C}/workspace?logs=tail`).then((r) => r.json());
  assert.ok(stTail.queue.find((x) => x.task === a).logs.some((x) => String(x.msg).includes('n.novelia.cc')), 'logs=tail 可取回日志');
  r = await wsPost('/workspace/control', { action: 'add', tasks: [a] });
  assert.equal(r.data.result.added, 0);
  assert.equal(r.data.result.existing, 1);
  r = await wsPost('/workspace/control', { action: 'add', tasks: ['local/only'] });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.ok(String(r.data.error).includes('不可执行'), JSON.stringify(r.data));
});
await t('控制面 add：top 精确顺序 / 单数 task / 空任务 400 / 混合结果', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const a = `web/mock/top-a-${RUN}?level=all`;
  const b = `web/mock/top-b-${RUN}?level=all`;
  const c = `web/mock/top-c-${RUN}?level=all`;
  let r = await wsPost('/workspace/control', { action: 'add', tasks: [a, b, c], top: true, source: 'console' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.added, 3, JSON.stringify(r.data.result));
  assert.deepEqual((await wsGet()).queue.slice(0, 3).map((x) => x.task), [a, b, c]);

  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
  r = await wsPost('/workspace/control', { action: 'add', task: a });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.added, 1);

  r = await wsPost('/workspace/control', { action: 'add', tasks: [] });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(String(r.data.error), /没有任务/);
  r = await wsPost('/workspace/control', { action: 'add', tasks: null });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.equal((await wsGet()).queue.length, 1, '空请求不能改动队列');

  r = await wsPost('/workspace/control', { action: 'add', tasks: [a, 'local/nope'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.added, 0);
  assert.equal(r.data.result.existing, 1);
  assert.equal(r.data.result.unsupported.length, 1);
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('控制面 clear-done：site/native 都删，零写回', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const site = `web/mock/done-site-${RUN}?level=all`;
  const native = `web/mock/done-native-${RUN}?level=all`;
  store.addWorkspaceJob({ task: site, bookKey: 'web:mock/done-site', kind: 'web', origin: 'site', state: 'done', sortOrder: 1 });
  wsRunner.addTasks([native]);
  store.updateWorkspaceJob(native, { state: 'done' });
  const r = await wsPost('/workspace/control', { action: 'clear-done' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result, 2);
  const st = await wsGet();
  assert.equal(st.queue.some((x) => x.task === site || x.task === native), false);
  const ops = store.db.prepare('SELECT kind, task, payloadJson FROM workspace_ops').all();
  assert.equal(ops.length, 0, JSON.stringify(ops));
  store.db.exec('DELETE FROM workspace_ops');
});
await t('原生任务：快照停用后不入队、不覆盖、不墓碑；控制面操作不对外宣称写回', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
  const native = `web/mock/native-keep-${RUN}?level=all`;
  await wsPost('/workspace/control', { action: 'add', tasks: [native] });
  const r0 = await wsPost('/workspace/snapshot', {
    readable: true,
    jobs: [{ task: `web/mock/native-site-${RUN}?level=all`, description: 'site', createAt: 40, progress: { finished: 0, total: 2 } }],
    records: [{ task: native, description: 'site record', createAt: 41, finishAt: 42, progress: { finished: 1, total: 1 } }],
  });
  assert.equal(r0.data.disabled, true);
  assert.equal(store.getWorkspaceJob(native).state, 'pending', '快照已停用：原生任务不被站点完成记录覆盖');
  assert.notEqual(store.getWorkspaceJob(native).description, 'site record', '描述也不被快照改');
  assert.equal(store.getWorkspaceJob(`web/mock/native-site-${RUN}?level=all`), null, '站点任务不会从快照入队');
  // 原生任务的操作只动本地队列；/ping 永远不报站点写回
  let r = await wsPost('/workspace/control', { action: 'retry', task: native });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await wsPost('/workspace/control', { action: 'reorder', tasks: [native] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ping = await fetch(`${C}/ping`).then((x) => x.json());
  assert.equal(ping.pendingWorkspaceOps, 0, '不再向站点写回');
  r = await wsPost('/workspace/control', { action: 'delete', task: native });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getWorkspaceJob(native), null);
  store.db.exec('DELETE FROM workspace_ops');
});
await t('书锁 API：/workspace.locks 摘要；clear-lock 需 force；clear-dead-locks 只清死/过期', async () => {
  const { makeLockHolder } = await imp('book-lock.mjs');
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM locks;');
  const key = `web:mock/lock-${RUN}`;
  const holder = makeLockHolder('translate');
  assert.equal(store.acquireLock(key, holder), true);
  let st = await wsGet();
  const lock = st.locks.find((x) => x.bookKey === key);
  assert.ok(lock, JSON.stringify(st.locks));
  assert.equal(lock.alive, true);
  assert.equal(lock.current, false);
  assert.equal(typeof lock.ageMs, 'number');
  let r = await wsPost('/workspace/control', { action: 'clear-lock', task: key });
  assert.equal(r.status, 400, '活锁必须 force');
  assert.ok(String(r.data.error).includes('仍存活'), JSON.stringify(r.data));
  r = await wsPost('/workspace/control', { action: 'clear-lock', task: key, force: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getLock(key), null);
  // 死 PID 与过期锁
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = child.pid;
  await new Promise((resolve) => child.on('exit', resolve));
  store.acquireLock(`web:mock/dead-${RUN}`, `daemon:${deadPid}:translate:x`);
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run(`web:mock/stale-${RUN}`, 'legacy', Date.now() - 16 * 60 * 1000);
  r = await wsPost('/workspace/control', { action: 'clear-dead-locks' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.result.dead >= 1, JSON.stringify(r.data.result));
  assert.ok(r.data.result.stale >= 1, JSON.stringify(r.data.result));
  st = await wsGet();
  assert.equal(st.locks.filter((x) => String(x.bookKey).includes(RUN)).length, 0);
});
await t('/workspace.locks 填充态：alive/dead/无 PID/过期/current；clear-lock 边界', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM locks;');
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  const liveKey = `web:mock/live-lock-${RUN}`;
  const deadKey = `web:mock/dead-lock-${RUN}`;
  const freshKey = `web:mock/fresh-lock-${RUN}`;
  const staleKey = `web:mock/stale-lock-${RUN}`;
  const currentKey = `web:mock/current-lock-${RUN}`;
  store.acquireLock(liveKey, `daemon:${process.pid}:translate:live`);
  store.acquireLock(deadKey, `daemon:${deadPid}:translate:dead`);
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run(freshKey, 'legacy-fresh', Date.now() - 1000);
  store.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run(staleKey, 'legacy-stale', Date.now() - 16 * 60 * 1000);
  store.acquireLock(currentKey, `daemon:${process.pid}:translate:cur`);
  wsRunner.lanes[0].running = true;
  wsRunner.lanes[0].currentBookKey = currentKey;
  try {
    const st = await wsGet();
    const byKey = new Map(st.locks.map((x) => [x.bookKey, x]));
    assert.equal(byKey.get(liveKey).alive, true);
    assert.equal(byKey.get(liveKey).current, false);
    assert.equal(byKey.get(liveKey).stale, false);
    assert.equal(byKey.get(deadKey).alive, false);
    assert.equal(byKey.get(freshKey).alive, null);
    assert.equal(byKey.get(freshKey).stale, false);
    assert.equal(byKey.get(staleKey).alive, null);
    assert.equal(byKey.get(staleKey).stale, true);
    assert.equal(byKey.get(currentKey).current, true);
    assert.equal(typeof byKey.get(liveKey).ageMs, 'number');
  } finally {
    wsRunner.lanes[0].running = false;
    wsRunner.lanes[0].currentBookKey = '';
  }

  let r = await wsPost('/workspace/control', { action: 'clear-lock', task: `web:mock/none-${RUN}` });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.removed, 0);
  r = await wsPost('/workspace/control', { action: 'clear-lock', task: deadKey });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getLock(deadKey), null, '死 PID 无需 force');
  r = await wsPost('/workspace/control', { action: 'clear-lock', task: liveKey });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  r = await wsPost('/workspace/control', { action: 'clear-lock', task: liveKey, force: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(store.getLock(liveKey), null);

  r = await wsPost('/workspace/control', { action: 'clear-dead-locks' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.dead, 0);
  assert.equal(r.data.result.stale, 1, JSON.stringify(r.data.result));
  assert.notEqual(store.getLock(freshKey), null, '新鲜无 PID 锁保留');
  r = await wsPost('/workspace/control', { action: 'clear-dead-locks' });
  assert.equal(r.data.result.removed, 0, '干净库返回全 0');
  store.db.exec('DELETE FROM locks');
});
await t('单实例锁：同库第二次获取被拒；释放后可用；死 PID 旧锁自动接管', async () => {
  const { acquireInstanceLock, instanceLockPath } = await imp('instance-lock.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-instance-'));
  const db = path.join(dir, 'instance.db');
  const lockPath = instanceLockPath(db);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, at: Date.now(), dbPath: db, label: 'other' }));
    assert.throws(() => acquireInstanceLock(db), /另一个 daemon/);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now(), dbPath: db, label: 'dead' }));
    const taken = acquireInstanceLock(db);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
    taken.release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    try { child.kill(); } catch { }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
await t('/workspace 暴露 auth 摘要；/auth/config 立即保存自动续期开关', async () => {
  const st = await wsGet();
  assert.ok(st.auth && st.auth.configured === true, JSON.stringify(st.auth));
  const r = await wsPost('/auth/config', { autoRefresh: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.auth.autoRefresh, false);
  const r2 = await wsPost('/auth/config', { autoRefresh: true });
  assert.equal(r2.data.auth.autoRefresh, true);
});
await t('/settings 的 workers 带协议与调度统计（设置页端点卡片用）', async () => {
  // /auth 已不再写端点池：这里自己种一个端点（随后清掉，避免影响后续用例）
  await fetch(`${C}/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workers: [mkW('stat-w', 'stat-k')], workerOff: {} }),
  });
  const settings = await fetch(`${C}/settings`).then((r) => r.json());
  assert.equal(settings.ok, true);
  const w = (settings.settings.workers || [])[0];
  assert.ok(w, '有端点');
  assert.ok(typeof w.protocol === 'string' && w.protocol.length > 0, JSON.stringify(w));
  assert.ok('translate' in w && 'agent' in w, '带两个调度器的观测：' + JSON.stringify(Object.keys(w)));
  await fetch(`${C}/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workers: [], workerOff: {} }),
  });
});
await t('/ui 不缓存；页面含账号块与队列工具条、不含已删的端点折叠', async () => {
  const res = await fetch(`${C}/ui`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store', '页面不缓存：' + res.headers.get('cache-control'));
  const html = await res.text();
  assert.ok(html.includes('id="auth-block"'), '账号续期块在设置页');
  assert.ok(html.includes('id="auth-username"') && html.includes('id="auth-password"'), '用户名/密码输入框在');
  assert.ok(html.includes('id="ws-auth-link"'), '工作区页有账号续期入口');
  assert.ok(html.includes('id="ws-queue-filter"') && html.includes('id="ws-clear-queue"') && html.includes('id="ws-clear-records"'), '队列筛选/清空按钮在');
  assert.ok(!html.includes('ws-pool-fold'), '工作区页不再有只读端点折叠');
  assert.ok(html.includes('id="ws-pool-manage"'), '改为跳设置页端点池');
  assert.ok(!html.includes('id="ws-revive-tombstones"'), '墓碑恢复按钮随快照同步一起移除');
  assert.ok(!html.includes('id="ws-sync-fold"') && !html.includes('id="ws-fetch-new"'), '同步与恢复折叠已移除');
});

await t('墓碑恢复 API 仍可用（历史数据）：只恢复墓碑文案的站点行，原生行不动', async () => {
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops; DELETE FROM locks;');
  const siteTask = `web/mock/tomb-site-${RUN}?level=all`;
  const nativeTask = `web/mock/tomb-native-${RUN}?level=all`;
  store.addWorkspaceJob({ task: siteTask, bookKey: 'web:mock/tomb-site', kind: 'web', origin: 'site', state: 'ignored', sortOrder: 1 });
  store.updateWorkspaceJob(siteTask, { state: 'ignored', error: TOMBSTONE_MARKER });
  wsRunner.addTasks([nativeTask]);
  store.updateWorkspaceJob(nativeTask, { state: 'ignored', error: TOMBSTONE_MARKER });
  const rv = await wsPost('/workspace/control', { action: 'revive-tombstones' });
  assert.equal(rv.status, 200, JSON.stringify(rv.data));
  assert.equal(rv.data.result.revived, 1, JSON.stringify(rv.data.result));
  assert.equal(store.getWorkspaceJob(siteTask).state, 'pending', '站点墓碑行已恢复');
  assert.equal(store.getWorkspaceJob(nativeTask).state, 'ignored', '原生行不参与恢复');
  const rv2 = await wsPost('/workspace/control', { action: 'revive-tombstones' });
  assert.equal(rv2.data.result.revived, 0, JSON.stringify(rv2.data.result));
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('站点写回路由已停用：claim 永远空、ack/retry 幂等 200、/ping 恒 0', async () => {
  store.db.exec('DELETE FROM workspace_ops');
  legacyFixture.importSnapshot({ readable: true, jobs: [{ task: 'web/mock/ws-ops', description: 'ops', createAt: 30, progress: { finished: 0, total: 2 } }] });
  store.updateWorkspaceJob('web/mock/ws-ops', { state: 'failed', error: 'x' });
  await wsPost('/workspace/control', { action: 'retry', task: 'web/mock/ws-ops' });
  const ping = await fetch(`${C}/ping`).then((r) => r.json());
  assert.equal(ping.pendingWorkspaceOps, 0, '/ping 不再播报写回队列');
  const claim = await wsPost('/workspace/ops/claim', { claimId: 'tm-test-1', limit: 10 });
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.disabled, true);
  assert.deepEqual(claim.data.ops, [], '旧版页面拿不到任何写回操作');
  const ack = await wsPost('/workspace/ops/ack', { claimId: 'tm-test-1', results: [] });
  assert.equal(ack.status, 200, '缺 claimId 也不再 400（路由已停用）');
  assert.equal(ack.data.disabled, true);
  const retry = await wsPost('/workspace/ops/retry', {});
  assert.equal(retry.status, 200);
  assert.equal(retry.data.disabled, true);
  assert.equal(retry.data.retried, 0);
  const st = await wsGet();
  assert.equal(st.pendingSyncAt, 0);
  store.db.exec('DELETE FROM workspace_jobs; DELETE FROM workspace_ops;');
});
await t('站点账号：/auth/status、登录成功/失败、立即刷新、清除；/auth 推送走优先级钩子', async () => {
  let st = await fetch(`${C}/auth/status`).then((r) => r.json());
  assert.equal(st.ok, true);
  assert.equal(st.auth.username, 'alice');
  assert.ok(!JSON.stringify(st).includes('passwordEnc'), '状态不含密文');
  let r = await wsPost('/auth/login', { username: 'alice', password: 'bad' });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error, /401/);
  r = await wsPost('/auth/login', { username: 'alice', password: 'good' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.tokenExp > 0);
  r = await wsPost('/auth/login', { username: '', password: 'x' });
  assert.equal(r.status, 400);
  r = await wsPost('/auth/refresh', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await wsPost('/auth/clear', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(authState.cleared, true);
  await wsPost('/auth', { token: 'earlier-token' });
  await wsPost('/auth', { token: 'later-token' });
  assert.deepEqual(authState.pushed.slice(-2), ['earlier-token', 'later-token']);
  const settings = await fetch(`${C}/settings`).then((r) => r.json());
  assert.equal(settings.settings.auth.username, 'alice');
  assert.ok(settings.settings.crawler && settings.settings.crawler.transport, 'settings 暴露爬虫状态');
});
await t('浏览器爬虫：/crawler/status、配置/重新加载、坏传输 400', async () => {
  let st = await fetch(`${C}/crawler/status`).then((r) => r.json());
  assert.equal(st.ok, true);
  assert.equal(st.crawler.loaded, false);
  assert.ok(st.bridge && typeof st.bridge.connected === 'boolean');
  let r = await wsPost('/crawler/config', { modulePath: 'C:/fake/crawler.js', transport: 'browser' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.crawler.loaded, true);
  assert.equal(r.data.crawler.transport, 'browser');
  r = await wsPost('/crawler/config', { transport: 'bad' });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  r = await wsPost('/crawler/reload', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await wsPost('/crawler/config', { modulePath: '', transport: 'direct' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});
await t('Addon 桥：hello 标记在线；next 取队列 → result 回填 Response；非白名单拒绝', async () => {
  let r = await wsPost('/browser/hello', { version: '1.9.3' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.bridge.connected, true);
  const ping = await fetch(`${C}/ping`).then((x) => x.json());
  assert.equal(ping.browserBridgeActive, false);
  const nextRes = fetch(`${C}/browser/next?wait=5000`).then((x) => x.json());
  const pending = browserBridge.request({ url: 'https://syosetu.com/test/1', method: 'GET', headers: { 'x-test': '1' }, transport: 'fetch' });
  const next = await nextRes;
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.request.url, 'https://syosetu.com/test/1');
  const body = Buffer.from('hello bridge').toString('base64');
  r = await wsPost('/browser/result', { id: next.request.id, status: 200, headers: { 'content-type': 'text/plain' }, bodyB64: body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'hello bridge');
  await assert.rejects(() => browserBridge.request({ url: 'https://evil.example/x', method: 'GET' }), /不允许/);
  const empty = await fetch(`${C}/browser/next?wait=20`);
  assert.equal(empty.status, 204, '无请求时长轮询返回 204');
  r = await wsPost('/browser/result', { id: 'missing', status: 200 });
  assert.equal(r.status, 400, JSON.stringify(r.data));
});
await t('Addon 桥：204/304 空响应可回填（HEAD/条件请求）', async () => {
  for (const status of [204, 304]) {
    const pending = browserBridge.request({ url: 'https://syosetu.com/head/1', method: 'HEAD', transport: 'fetch' });
    const item = await browserBridge.next(1000);
    assert.ok(item && item.method === 'HEAD', JSON.stringify(item));
    browserBridge.resolve({ id: item.id, status, headers: {}, bodyB64: '' });
    const res = await pending;
    assert.equal(res.status, status);
    assert.equal(await res.text(), '');
  }
});
await t('/ui：GPT 工作区页与控制按钮存在；内嵌脚本可解析', async () => {
  const html = await fetch(`${C}/ui`).then((r) => r.text());
  assert.ok(html.includes('tab-workspace'));
  assert.ok(html.includes('id="ws-lane-a"') && html.includes('id="ws-lane-b"'), '两张完整端点卡');
  assert.ok(html.includes('id="ws-start-a"') && html.includes('id="ws-start-b"') && html.includes('id="ws-pause-a"') && html.includes('id="ws-pause-b"'), '两端点各自启停');
  assert.ok(html.includes('id="ws-current-a"') && html.includes('id="ws-current-b"'), '两端点各自当前任务');
  assert.ok(!html.includes('id="ws-confirm"'), '不再要求勾选停止站点 worker');
  assert.ok(html.includes('共享 FIFO · 最多 2 个运行'), '队列说明');
  assert.ok(html.includes('id="ws-queue"'));
  assert.ok(!html.includes('id="ws-mirror"'), '站点快照镜像区块已移除');
  assert.ok(html.includes('id="ws-seglines"'), '每段行数输入');
  assert.ok(html.includes('id="ws-job-log"') && html.includes('id="ws-ops-info"') && html.includes('id="ws-crawler-info"'), '日志/写回/爬虫状态');
  // 端点池已并入设置页：工作区页只留跳转按钮，不再有只读折叠卡
  assert.ok(!html.includes('id="ws-pool-fold"'), '工作区页不再有只读端点折叠');
  assert.ok(html.includes('id="ws-pool-manage"'), '工作区页保留跳设置页的入口');
  // 队列工具条：筛选 / 清空 / 全量条数（不再分页）
  assert.ok(html.includes('id="ws-queue-filter"') && html.includes('id="ws-queue-info"'), '队列筛选与条数');
  assert.ok(!html.includes('id="ws-queue-prev"') && !html.includes('id="ws-queue-next"'), '不再有上一页/下一页');
  assert.ok(html.includes('id="ws-add-tasks"') && html.includes('id="ws-add-submit"') && html.includes('id="ws-add-top"'), 'daemon 原生任务表单');
  assert.ok(html.includes('data-force="1"') && html.includes('data-ws-act="clear-lock"'), '运行锁强制清理按钮');
  assert.ok(html.includes("'daemon 原生'") && html.includes("'站点'"), '队列来源标签');
  assert.ok(html.includes('从 n.novelia.cc 的 NTR ToolBox'), '页面提示浏览器入口');
  assert.ok(html.includes('<option value="daemon">'), '队列筛选含仅 Daemon 原生');
  assert.ok(html.includes('id="ws-locks"') && html.includes('id="ws-clear-dead-locks"'), '运行锁面板');
  assert.ok(html.includes('id="ws-clear-queue"') && html.includes('id="ws-clear-records"'), '清空队列/完成记录');
  assert.ok(!html.includes('id="ws-mirror-fold"') && !html.includes('id="ws-mirror-details"'), '站点快照同步已停用，折叠容器移除');
  assert.ok(html.includes('站点快照同步已停用') || html.includes('站点 workspace 快照同步已停用'), '页面明确说明快照同步已停用');
  assert.ok(!html.includes('id="ws-autoimport"'), '自动导入站点任务的开关已移除');
  assert.ok(!html.includes('从站点导入翻译器') && !html.includes('id="pool-import-workers"'), '端点池不再有站点导入入口');
  const script = html.split('<script>')[1].split('</script>')[0];
  new Function(script);
});
await t('/ui：端点池 + 翻译/Agent/工作区三个端点下拉；端点编辑与测试都在设置页', async () => {
  const html = await fetch(`${C}/ui`).then((r) => r.text());
  assert.ok(html.includes('id="pool-list"') && html.includes('id="bulk-models"') && html.includes('id="pool-save"'), '端点池区块');
  assert.ok(html.includes('端点池') && !html.includes('翻译器池'), '池的标题改叫端点池');
  assert.ok(html.includes('id="llm-worker"') && html.includes('id="ag-worker"') && html.includes('id="ws-worker"'), '三个端点下拉');
  assert.ok(html.includes('id="ws-worker2"') && html.includes('id="ws-prevcount"') && html.includes('id="ws-nextcount"'), '工作区并行端点与前后文段数输入');
  assert.ok(!html.includes("mkSel('role'") && !html.includes('用途：'), '端点卡片不再有用途下拉');
  assert.ok(!html.includes('id="pool-tl"') && !html.includes('id="pool-ag"'), '旧的两个池字段集应已删除');
  assert.ok(!html.includes('id="ag-clear"'), '「清空助手池」按钮应已删除');
  assert.ok(html.includes('id="ws-pool"') === false, '工作区页不再有只读端点卡片容器');
  assert.ok(html.includes('/workspace/test-worker'), '设置页端点卡片有测试能力');
  assert.ok(html.includes('端点池（设置）'), '提供跳设置页的入口');
  const script = html.split('<script>')[1].split('</script>')[0];
  new Function(script);
});
await t('/workspace：返回端点池与当前选择；工作区端点覆盖可保存/清空；test-worker 可测停用端点', async () => {
  const savedPool = [
    store.getConfig('workers'), store.getConfig('workerOff'),
    store.getConfig('llm'), store.getConfig('agent'), store.getConfig('workspace'),
  ];
  store.setConfig('workers', [
    { id: 'ws-t0', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'ws-key-1111', concurrency: 1, profile: { id: 'anthropic', values: {} } },
    { id: 'ws-t1', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'ws-key-2222', concurrency: 1, profile: { id: '', values: {} } },
  ]);
  store.setConfig('workerOff', { 'ws-t1': true });
  store.setConfig('llm', { ...(store.getConfig('llm') || {}), workerId: 'ws-t0' });
  store.setConfig('agent', { ...(store.getConfig('agent') || {}), llm: { ...((store.getConfig('agent') || {}).llm || {}), workerId: 'ws-t0' } });
  store.setConfig('workspace', { ...(store.getConfig('workspace') || {}), workerId: '' });
  try {
    const st = await wsGet();
    assert.equal(st.pool.length, 2, JSON.stringify(st.pool));
    const byId = Object.fromEntries(st.pool.map((w) => [w.id, w]));
    assert.equal(byId['ws-t0'].protocol, 'anthropic-messages', '卡片带接口格式');
    assert.equal(byId['ws-t0'].off, false);
    assert.equal(byId['ws-t1'].off, true);
    assert.equal('role' in byId['ws-t0'], false, '不再返回 role');
    assert.deepEqual(st.selection, { translate: 'ws-t0', agent: 'ws-t0', workspace: 'ws-t0', workspaceOverride: '' }, JSON.stringify(st.selection));
    assert.ok(byId['ws-t1'].key.includes('…'), 'key 掩码：' + byId['ws-t1'].key);
    assert.ok(!JSON.stringify(st.pool).includes('ws-key-1111'), '明文 key 不外泄');
    // 工作区端点覆盖：保存 → 回读；空串 = 跟随翻译；停用/不存在 → 400
    const set = await wsPost('/workspace/config', { workerId: 'ws-t0' });
    assert.equal(set.data.ok, true, JSON.stringify(set.data));
    let after = await wsGet();
    assert.equal(after.config.workerId, 'ws-t0');
    assert.equal(after.selection.workspaceOverride, 'ws-t0');
    await wsPost('/workspace/config', { workerId: '' });
    after = await wsGet();
    assert.equal(after.config.workerId, '');
    assert.equal(after.selection.workspaceOverride, '');
    const bad = await wsPost('/workspace/config', { workerId: 'ws-t1' });
    assert.equal(bad.status, 400, '停用端点不能作为工作区覆盖：' + JSON.stringify(bad));
    const ghost = await wsPost('/workspace/config', { workerId: '不存在' });
    assert.equal(ghost.status, 400);
    const r = await wsPost('/workspace/test-worker', { id: 'ws-t0' });
    assert.equal(r.data.ok, true, JSON.stringify(r.data));
    assert.equal(r.data.protocol, 'anthropic-messages');
    assert.equal(typeof r.data.latencyMs, 'number');
    const off = await wsPost('/workspace/test-worker', { id: 'ws-t1' });
    assert.equal(off.data.ok, true, '停用的端点也能测：' + JSON.stringify(off.data));
    const miss = await wsPost('/workspace/test-worker', { id: '不存在' });
    assert.equal(miss.status, 404, String(miss.status));
    // 并行端点：必须在池里、不同于主端点；启用时把 maxInFlight 1→2
    store.setConfig('workerOff', {});
    store.setConfig('llm', { ...(store.getConfig('llm') || {}), workerId: 'ws-t0', maxInFlight: 1 });
    await wsPost('/workspace/config', { workerId: 'ws-t0' });
    const same = await wsPost('/workspace/config', { secondaryWorkerId: 'ws-t0' });
    assert.equal(same.status, 400, '并行端点不能与主端点相同：' + JSON.stringify(same));
    const ghost2 = await wsPost('/workspace/config', { secondaryWorkerId: '不存在' });
    assert.equal(ghost2.status, 400, '并行端点必须在池里');
    const par = await wsPost('/workspace/config', { secondaryWorkerId: 'ws-t1' });
    assert.equal(par.data.ok, true, JSON.stringify(par.data));
    assert.equal(par.data.config.secondaryWorkerId, 'ws-t1');
    assert.deepEqual(par.data.llmAdjusted, { from: 1, to: 2 });
    assert.equal(store.getConfig('llm').maxInFlight, 2, '并发上限自动提到 2');
    const st2 = await wsGet();
    assert.equal(st2.config.secondaryWorkerId, 'ws-t1');
    const stSettings = await fetch(`${C}/settings`).then((r) => r.json());
    assert.deepEqual(
      (stSettings.settings.workspaceLanes || []).map((l) => l && l.workerId),
      ['ws-t0', 'ws-t1'],
      'GET /settings 下发工作区通道当前端点（设置页胶囊菜单用）：' + JSON.stringify(stSettings.settings.workspaceLanes),
    );
    const collide = await wsPost('/workspace/config', { workerId: 'ws-t1' });
    assert.equal(collide.status, 400, '端点 1 也不能改成与端点 2 相同：' + JSON.stringify(collide));
    assert.equal(wsRunner.getConfig().workerId, 'ws-t0', '冲突时保存不生效');
    await wsPost('/workspace/config', { secondaryWorkerId: '' });
    assert.equal(wsRunner.getConfig().secondaryWorkerId, '');
    // 停用并行端点后由 sanitizeSelections 清空
    await wsPost('/workspace/config', { secondaryWorkerId: 'ws-t1' });
    store.setConfig('workerOff', { 'ws-t1': true });
    await wsPost('/workspace/config', { autoImport: true });
    assert.equal(wsRunner.getConfig().secondaryWorkerId, '', '端点停用后自动清空并行端点');
    // 未显式设置 maxInFlight 时默认也是 1：同样要提到 2
    await wsPost('/workspace/config', { secondaryWorkerId: '' });
    store.setConfig('workerOff', {});
    store.setConfig('llm', { workerId: 'ws-t0' });
    const parDefault = await wsPost('/workspace/config', { secondaryWorkerId: 'ws-t1' });
    assert.equal(parDefault.data.ok, true, JSON.stringify(parDefault.data));
    assert.deepEqual(parDefault.data.llmAdjusted, { from: 1, to: 2 }, '默认 1 也要提到 2');
    assert.equal(store.getConfig('llm').maxInFlight, 2);
  } finally {
    store.setConfig('workers', savedPool[0]);
    store.setConfig('workerOff', savedPool[1]);
    store.setConfig('llm', savedPool[2]);
    store.setConfig('agent', savedPool[3]);
    store.setConfig('workspace', savedPool[4]);
  }
});
await t('/workspace/control：lane 校验；端点 2 未配置时 start lane 1 → 409', async () => {
  await wsPost('/workspace/config', { secondaryWorkerId: '' });
  for (const row of store.listWorkspaceJobs()) if (row.state !== 'running') store.deleteWorkspaceJob(row.task);
  const bad = await wsPost('/workspace/control', { action: 'start', lane: 9 });
  assert.equal(bad.status, 400, JSON.stringify(bad));
  const badText = await wsPost('/workspace/control', { action: 'pause', lane: 'x' });
  assert.equal(badText.status, 400, JSON.stringify(badText));
  const laneB = await wsPost('/workspace/control', { action: 'start', lane: 1 });
  assert.equal(laneB.status, 409, JSON.stringify(laneB));
  const laneA = await wsPost('/workspace/control', { action: 'start', lane: 0 });
  assert.equal(laneA.status, 200, JSON.stringify(laneA));
  await new Promise((r) => setTimeout(r, 100));
  const st = await wsGet();
  assert.equal(st.lanes[0].configured, true);
  assert.equal(st.lanes[0].running, false, '空队列启动后立即回到空闲');
});
await t('清理工作区测试数据', () => {
  for (const row of store.listWorkspaceJobs()) store.deleteWorkspaceJob(row.task);
  store.setConfig('workspace', null);
  store.setConfig('workspaceSnapshot', null);
  store.setConfig('workspaceRequest', null);
  store.setConfig('workspaceLastImport', null);
  assert.equal(store.listWorkspaceJobs().length, 0);
});
await t('/settings/rename-worker：选择键与停用态原子迁移；重名/缺端点拒改', async () => {
  const saved = [
    store.getConfig('workers'), store.getConfig('workerOff'),
    store.getConfig('llm'), store.getConfig('agent'), store.getConfig('workspace'),
  ];
  store.setConfig('workers', [
    { id: 'rn-a', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'rn-key-a', concurrency: 1, profile: { id: '', values: {} } },
    { id: 'rn-b', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'rn-key-b', concurrency: 1, profile: { id: '', values: {} } },
  ]);
  store.setConfig('workerOff', { 'rn-b': true });
  store.setConfig('llm', { ...(store.getConfig('llm') || {}), workerId: 'rn-a' });
  store.setConfig('agent', { ...(store.getConfig('agent') || {}), llm: { ...((store.getConfig('agent') || {}).llm || {}), workerId: 'rn-a' } });
  store.setConfig('workspace', { ...(store.getConfig('workspace') || {}), workerId: 'rn-a', secondaryWorkerId: '' });
  try {
    const dup = await wsPost('/settings/rename-worker', { from: 'rn-a', to: 'rn-b' });
    assert.equal(dup.status, 409, JSON.stringify(dup));
    const miss = await wsPost('/settings/rename-worker', { from: '不存在', to: 'x' });
    assert.equal(miss.status, 404, String(miss.status));
    const empty = await wsPost('/settings/rename-worker', { from: 'rn-a', to: '' });
    assert.equal(empty.status, 400, JSON.stringify(empty));
    const same = await wsPost('/settings/rename-worker', { from: 'rn-a', to: 'rn-a' });
    assert.equal(same.status, 200, JSON.stringify(same));
    assert.equal(store.getConfig('workers')[0].id, 'rn-a', '同名改名不写库');
    const ok = await wsPost('/settings/rename-worker', { from: 'rn-b', to: 'rn-b2' });
    assert.equal(ok.status, 200, JSON.stringify(ok));
    assert.deepEqual(store.getConfig('workers').map((w) => w.id), ['rn-a', 'rn-b2']);
    assert.equal(store.getConfig('workerOff')['rn-b'], undefined, '旧停用键已移除');
    assert.equal(store.getConfig('workerOff')['rn-b2'], true, '停用态跟到新名');
    assert.equal(store.getConfig('llm').workerId, 'rn-a', '无关选择不动');
    assert.equal(((store.getConfig('agent') || {}).llm || {}).workerId, 'rn-a', 'Agent 选择仍是 rn-a（rn-b 已停用、未指向它）');
    const ok2 = await wsPost('/settings/rename-worker', { from: 'rn-a', to: 'rn-main' });
    assert.equal(ok2.status, 200, JSON.stringify(ok2));
    assert.equal(store.getConfig('llm').workerId, 'rn-main', '翻译选择迁移');
    assert.equal(((store.getConfig('agent') || {}).llm || {}).workerId, 'rn-main', 'Agent 选择迁移');
    assert.equal((store.getConfig('workspace') || {}).workerId, 'rn-main', '工作区覆盖迁移');
    assert.deepEqual(ok2.data.selection, { translate: 'rn-main', agent: 'rn-main', workspace: 'rn-main', workspaceOverride: 'rn-main' }, JSON.stringify(ok2.data.selection));
  } finally {
    store.setConfig('workers', saved[0]);
    store.setConfig('workerOff', saved[1]);
    store.setConfig('llm', saved[2]);
    store.setConfig('agent', saved[3]);
    store.setConfig('workspace', saved[4]);
  }
});
await t('/workspace/test-worker：内联 worker（未保存端点）可直测；缺端点 404', async () => {
  const inline = await wsPost('/workspace/test-worker', {
    worker: { id: '', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'inline-key', profile: { id: '', values: {} } },
  });
  assert.equal(inline.status, 200, JSON.stringify(inline));
  assert.equal(inline.data.ok, true, JSON.stringify(inline.data));
  assert.equal(inline.data.unsaved, true);
  const bad = await wsPost('/workspace/test-worker', { worker: { id: '', model: 'm', endpoint: '' } });
  assert.equal(bad.status, 404, JSON.stringify(bad));
});
await t('/workspace/test-worker：已保存端点带 worker 且 key 留空时回落已存 key', async () => {
  const saved = store.getConfig('workers');
  store.setConfig('workers', [
    { id: 'fb-w1', model: 'mock-glossary-1', endpoint: `${MOCK}/v1?requirekey=saved-secret-key`, key: 'saved-secret-key', concurrency: 1, profile: { id: '', values: {} } },
  ]);
  try {
    const res = await wsPost('/workspace/test-worker', {
      id: 'fb-w1',
      worker: { id: 'fb-w1', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: '', profile: { id: '', values: {} } },
    });
    assert.equal(res.status, 200, JSON.stringify(res));
    assert.equal(res.data.ok, true, JSON.stringify(res.data));
    assert.equal(res.data.workerId, 'fb-w1');
  } finally {
    store.setConfig('workers', saved);
  }
});
await t('/workspace/control stop-after-book：未运行 409；lane 校验沿用', async () => {
  const none = await wsPost('/workspace/control', { action: 'stop-after-book', lane: 0 });
  assert.equal(none.status, 409, JSON.stringify(none));
  const badLane = await wsPost('/workspace/control', { action: 'stop-after-book', lane: 5 });
  assert.equal(badLane.status, 400, JSON.stringify(badLane));
});
await t('跨域白名单：内置默认保留 + serve.origins 附加生效', async () => {
  // 未配置附加条目：其它 origin 的 POST 403
  const deny = await fetch(`${C}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://mirror.example.com' }, body: '{}' });
  assert.equal(deny.status, 403, String(deny.status));
  // 预检（OPTIONS 带 Origin）在白名单外也 403
  const pre = await fetch(`${C}/auth`, { method: 'OPTIONS', headers: { Origin: 'https://mirror.example.com', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 403, String(pre.status));
  // 配置附加条目 → 立即放行；预检也过
  await fetch(`${C}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serve: { origins: ['mirror.example.com'] } }) });
  const okPost = await fetch(`${C}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://mirror.example.com' }, body: '{}' });
  assert.equal(okPost.status, 200, String(okPost.status));
  const okPre = await fetch(`${C}/auth`, { method: 'OPTIONS', headers: { Origin: 'https://mirror.example.com', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(okPre.status, 204, String(okPre.status));
  // 内置默认不可移除：清空附加条目后 n.novelia.cc 依旧放行
  await fetch(`${C}/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serve: { origins: [] } }) });
  const builtin = await fetch(`${C}/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://n.novelia.cc' }, body: '{}' });
  assert.equal(builtin.status, 200, String(builtin.status));
});
await t('serve 端口持久化：config.serve.port + .serve-port 落盘（子进程验证）', async () => {
  const tmpDb = path.join(TEST_ROOT, 'conn-test.db');
  const { Store: TmpStore } = await imp('store.mjs');
  const tmpStore = new TmpStore(tmpDb);
  tmpStore.setConfig('serve', { port: 7371 });
  tmpStore.close();
  const portFile = path.join(repoRoot, 'daemon', '.serve-port');
  const prevPortFile = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8') : null;
  const child = spawn(process.execPath, ['daemon/index.mjs', 'serve', '--db', tmpDb], { cwd: repoRoot, stdio: 'ignore' });
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    await new Promise((r) => setTimeout(r, 300));
    try { const p = await fetch('http://127.0.0.1:7371/ping', { signal: AbortSignal.timeout(800) }).then((r) => r.json()); ready = p.ok === true && p.port === 7371; } catch { }
  }
  const portOnDisk = fs.existsSync(portFile) ? Number(fs.readFileSync(portFile, 'utf8').trim()) : 0;
  try { child.kill('SIGKILL'); } catch { }
  await new Promise((r) => setTimeout(r, 300));
  if (portOnDisk === 7371) {
    if (prevPortFile !== null) fs.writeFileSync(portFile, prevPortFile, 'utf8');
    else { try { fs.unlinkSync(portFile); } catch { } }
  }
  assert.ok(ready, 'daemon 应起在 config.serve.port=7371');
  assert.equal(portOnDisk, 7371, '.serve-port 已写实际端口');
});
await t('清理：连接配置服务器', () => { browserBridge.close(); connServer.close(); });

const { UI_HTML, renderMarkdown } = await imp('ui.mjs');
console.log('== LG 导入 GUI：/lg/export、/lg/upload、/lg/verify、/run lg-import ==');
await t('/ui 内嵌脚本可解析（防 UI_HTML 模板字面量转义回归）', () => {
  const html = UI_HTML;
  const body = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.ok(body.length > 1000, '脚本体存在');
  // 注意：模板字面量里写 '\n' 会被外层吃掉成真换行 → 内嵌脚本语法错误（页面静默失效）
  new Function(body);
});
console.log('== 控制台助手页：markdown 渲染（纯函数，块级/行内/安全） ==');
await t('转义：模型输出里的原始 HTML 一律不生效', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> 与 <script>b</script>');
  assert.ok(!html.includes('<img') && !html.includes('<script'), html);
  assert.ok(html.includes('&lt;img'), html);
});
await t('围栏代码块：语言标签 + 复制按钮 + 内容转义', () => {
  const html = renderMarkdown('```js\nconst a = "<b>";\n```');
  assert.ok(html.includes('class="code-block"') && html.includes('>js<'), html);
  assert.ok(html.includes('data-copy'), html);
  assert.ok(html.includes('&lt;b&gt;'), html);
});
await t('未闭合围栏按已解析部分渲染（不吞后续内容）', () => {
  const html = renderMarkdown('```py\nprint(1)');
  assert.ok(html.includes('class="code-body"') && html.includes('print(1)'), html);
});
await t('表格 / 列表 / 引用 / 标题 / 分割线', () => {
  const html = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\n- x\n- y\n\n> q\n\n## h\n\n---');
  assert.ok(html.includes('<table>') && html.includes('<th>a</th>') && html.includes('<td>1</td>'), html);
  assert.ok(html.includes('<ul><li>x</li><li>y</li></ul>'), html);
  assert.ok(html.includes('<blockquote>'), html);
  assert.ok(html.includes('<h2>h</h2>') && html.includes('<hr>'), html);
});
await t('链接白名单：只有 http(s) 变链接，其它只留文字', () => {
  const ok = renderMarkdown('见 [站点](https://n.novelia.cc/)');
  assert.ok(ok.includes('<a href="https://n.novelia.cc/"') && ok.includes('rel="noopener"'), ok);
  const bad = renderMarkdown('[坏](javascript:alert(1))');
  assert.ok(!bad.includes('javascript:'), bad);
  assert.ok(bad.includes('坏'), bad);
});
await t('行内：粗体/斜体/行内代码；裸 URL 自动链接且不吞尾标点', () => {
  const html = renderMarkdown('**粗** *斜* `x<y` 见 https://example.com/a 。');
  assert.ok(html.includes('<strong>粗</strong>') && html.includes('<em>斜</em>') && html.includes('x&lt;y'), html);
  assert.ok(html.includes('<a href="https://example.com/a"') && html.includes('https://example.com/a</a> 。'), html);
});
await t('/ui 新结构标记：回到底部、空态容器、内联 markdown 实现、消息 class 契约', () => {
  assert.ok(UI_HTML.includes('id="agent-bottom"'), '回到底部按钮');
  assert.ok(UI_HTML.includes('class="composer"') && UI_HTML.includes('id="agent-input"'), '输入区');
  assert.ok(UI_HTML.includes('function renderMarkdown'), 'markdown 实现已内联进页面');
  assert.ok(UI_HTML.includes("'msg assistant'") && UI_HTML.includes("'tool'") && UI_HTML.includes("'msg system'"), '消息/工具卡 class 契约');
});const LGG_BOOK = `mock-trans-lg3-${RUN}`;
store.upsertBook({ key: `web:mock/${LGG_BOOK}`, kind: 'web', providerId: 'mock', novelId: LGG_BOOK, origin: MOCK, title: 'LG GUI 测试' });
const lgTmp = { exportsDir: path.join(TEST_ROOT, 'lg-exports'), uploadsDir: path.join(TEST_ROOT, 'lg-uploads') };
for (const d of [lgTmp.exportsDir, lgTmp.uploadsDir]) fs.rmSync(d, { recursive: true, force: true });
const lgRunner = createLgImportRunner({ store, makeClient, log: quiet });
const lgReadback = createLgReadbackRunner({ store, makeClient, log: quiet });
const lgQueue = createJobQueue({
  resolveRunner: (job) => ({ glossary: glossaryPipeline, check: null, translate: mkPipeline({}), 'lg-import': lgRunner, 'lg-readback': lgReadback }[job]),
  log: quiet,
});
const lgServer = await startServer({ store, pipeline: mkPipeline({}), glossaryPipeline, scheduler: setSched, agentScheduler: setAgSched, queue: lgQueue, makeClient, engine, port: 7372, log: quiet, lgImportRunner: lgRunner, lgReadbackRunner: lgReadback, lgDirs: lgTmp });
const LG = 'http://127.0.0.1:7372';
const lgPost = async (p, body) => fetch(LG + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
let lgExport = null;
await t('/lg/export：导出 txt + 清单落盘（测试目录）', async () => {
  const r = await lgPost('/lg/export', { bookKey: `web:mock/${LGG_BOOK}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.linesTotal, 12, JSON.stringify(r.body));
  assert.equal(r.body.chapters, 3);
  assert.ok(r.body.file.startsWith(lgTmp.exportsDir), r.body.file);
  assert.ok(fs.existsSync(r.body.file) && fs.existsSync(r.body.manifestFile), '两个文件都应存在');
  lgExport = r.body;
});
await t('/lg/upload：内容落盘；扩展名白名单与越界路径被拒', async () => {
  const manifest = JSON.parse(fs.readFileSync(lgExport.manifestFile, 'utf8'));
  const resultText = fs.readFileSync(lgExport.file, 'utf8').split('\n').map((l) => `【译】${l}`).join('\n');
  const up = await lgPost('/lg/upload', { filename: 'lg-result.txt', content: resultText });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.ok(up.body.path.startsWith(lgTmp.uploadsDir) && fs.existsSync(up.body.path), up.body.path);
  globalThis.__lgResult = up.body.path;
  const badExt = await lgPost('/lg/upload', { filename: 'evil.exe', content: 'x' });
  assert.equal(badExt.status, 400, JSON.stringify(badExt.body));
  const escape = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: 'C:/Windows/win.ini', manifestPath: lgExport.manifestFile });
  assert.equal(escape.status, 400, JSON.stringify(escape.body));
  assert.ok(/exports|uploads/.test(escape.body.error), escape.body.error);
  assert.equal(manifest.linesTotal, 12);
});
await t('/lg/verify：全对齐 3/3；缺一行 → 全局拒绝', async () => {
  const good = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: globalThis.__lgResult, manifestPath: lgExport.manifestFile });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.ok(!good.body.globalError, good.body.globalError);
  assert.equal(good.body.okCount, 3, JSON.stringify(good.body));
  assert.equal(good.body.untranslated, 0);
  const shortText = fs.readFileSync(globalThis.__lgResult, 'utf8').split('\n').slice(0, -1).join('\n');
  const shortUp = await lgPost('/lg/upload', { filename: 'short.txt', content: shortText });
  const short = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: shortUp.body.path, manifestPath: lgExport.manifestFile });
  assert.equal(short.status, 200, JSON.stringify(short.body));
  assert.ok(/行数不符/.test(short.body.globalError), short.body.globalError);
});
await t('/run lg-import：入队 → 队列执行 → 逐章提交（limit=1 只传 t1）', async () => {
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__lgResult, manifestPath: lgExport.manifestFile, limit: 1 } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  let item = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 200));
    item = lgQueue.get(run.body.id);
    if (item && (item.state === 'done' || item.state === 'failed')) break;
  }
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  assert.equal(item.stats.uploaded, 1, JSON.stringify(item.stats));
  assert.ok(item.progress && item.progress.phase === 'done' && item.progress.uploaded === 1, '队列项带进度终态：' + JSON.stringify(item.progress));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.equal(stats.lastChapterUpload.chapterId, 't1', JSON.stringify(stats.lastChapterUpload));
  const runs = store.listRuns(20).filter((r) => r.job === 'lg-import' && r.bookKey === `web:mock/${LGG_BOOK}`);
  assert.ok(runs.length >= 1, 'runs 表应有 lg-import 记录');
});
await t('/run lg-import：全量提交 t2/t3；越界 options 被拒', async () => {
  const bad = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: 'C:/Windows/win.ini', manifestPath: lgExport.manifestFile } });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__lgResult, manifestPath: lgExport.manifestFile, limit: 0 } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  let item = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 200));
    item = lgQueue.get(run.body.id);
    if (item && (item.state === 'done' || item.state === 'failed')) break;
  }
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  // 断点续跑：t1 已按同一内容提交过 → 跳过，只传 t2/t3
  assert.equal(item.stats.uploaded, 2, JSON.stringify(item.stats));
  assert.equal(item.stats.skipped, 1, JSON.stringify(item.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.equal(stats.lastChapterUpload.chapterId, 't3', JSON.stringify(stats.lastChapterUpload));
});
await t('/lg/verify：站点导出格式（mode=jp）的 LG 译文 → 自动识别并对齐 3/3', async () => {
  // 站点「下载原文」格式夹具：头部 → ############ → 简介，之后每章 `# 标题` + 空行 + 正文，章块间 3 空行
  const transCount = (id) => (id.endsWith('1') ? 6 : id.endsWith('2') ? 4 : 2);
  const mkSite = (pre) => {
    const lines = [`书名 ${LGG_BOOK}`, '', '作者[mock]', '', '标签 / 测试 /', '总计: 3 / GPT: 3', '', '############', '简介。', '', '', ''];
    for (const id of ['t1', 't2', 't3']) {
      lines.push(`# 章 ${id}`, '');
      for (let i = 0; i < transCount(id); i += 1) lines.push(`${pre}第${i + 1}行：アリスが魔導書を読む。`);
      lines.push('', '', '');
    }
    return lines.join('\n');
  };
  const mockJp = await fetch(`${MOCK}/api/novel/mock/${LGG_BOOK}/file?mode=jp&translationsMode=parallel&type=txt&filename=jp.${LGG_BOOK}.txt`).then((r) => r.text());
  const mockJpLines = mockJp.split('\n');
  assert.ok(mockJpLines.includes('############') && mockJpLines.includes('# 章 t1'), 'mock 的 mode=jp 夹具应是站点导出结构：' + JSON.stringify(mockJpLines.slice(0, 14)));
  assert.equal(mockJpLines.filter((l) => l.startsWith('第')).length, 12, '与 chapter-task 同源（6+4+2 段）');
  const up = await lgPost('/lg/upload', { filename: 'lg-result-sitefmt.txt', content: mkSite('【译】') });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const r = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: up.body.path, manifestPath: lgExport.manifestFile });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!r.body.globalError, r.body.globalError);
  assert.equal(r.body.converted, true, '应识别为站点导出格式并自动对齐：' + JSON.stringify(r.body));
  assert.ok(/站点导出格式/.test(r.body.convertNote || ''), r.body.convertNote);
  assert.equal(r.body.okCount, 3, JSON.stringify(r.body));
  assert.ok(r.body.linesIn > r.body.linesTotal, `站点格式原文件行数(${r.body.linesIn}) 应多于清单契约行数(${r.body.linesTotal})`);
  globalThis.__lgSiteFmt = up.body.path;
  globalThis.__lgSiteFmtContent = mkSite('【译】');
});
const lgWait = async (id) => {
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 200));
    const item = lgQueue.get(id);
    if (item && (item.state === 'done' || item.state === 'failed')) return item;
  }
  return lgQueue.get(id);
};
await t('/run lg-import：站点格式 txt（内容与已提交一致）→ 自动对齐 + 断点全跳过', async () => {
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__lgSiteFmt, manifestPath: lgExport.manifestFile, limit: 0 } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const item = await lgWait(run.body.id);
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  assert.equal(item.stats.uploaded, 0, JSON.stringify(item.stats));
  assert.equal(item.stats.skipped, 3, '同一内容重跑应全部跳过（断点续跑）：' + JSON.stringify(item.stats));
  assert.equal(item.stats.converted, true, '队列统计应标注自动对齐：' + JSON.stringify(item.stats));
  assert.ok(item.progress && item.progress.phase === 'done' && /断点跳过 3/.test(item.progress.message || ''), JSON.stringify(item.progress));
});
await t('/run lg-import：译文内容变化 → 断点不拦（全部重新上传）', async () => {
  const up = await lgPost('/lg/upload', { filename: 'lg-result-changed.txt', content: globalThis.__lgSiteFmtContent.replace(/【译】/g, '【改】') });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  globalThis.__lgChanged = up.body.path;
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__lgChanged, manifestPath: lgExport.manifestFile, limit: 0 } });
  const item = await lgWait(run.body.id);
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  assert.equal(item.stats.uploaded, 3, JSON.stringify(item.stats));
  assert.equal(item.stats.skipped, 0, JSON.stringify(item.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.equal(stats.lastChapterUpload.chapterId, 't3', JSON.stringify(stats.lastChapterUpload));
  assert.ok((stats.lastChapterUpload.preview || []).every((l) => String(l).startsWith('【改】')), JSON.stringify(stats.lastChapterUpload));
});
await t('GET /lg/import-state：断点状态（已提交章数 / 清单指纹）', async () => {
  const r = await fetch(`${LG}/lg/import-state?book=${encodeURIComponent(`web:mock/${LGG_BOOK}`)}`).then((x) => x.json());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.doneCount, 3, JSON.stringify(r));
  assert.ok(r.updatedAt > 0 && r.manifestId, JSON.stringify(r));
  const bad = await fetch(`${LG}/lg/import-state?book=nope`).then((x) => x.json());
  assert.equal(bad.ok, false);
});
await t('/run lg-readback：站点已提交译文 vs 本地 txt → 3/3 一致', async () => {
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-readback', options: { txtPath: globalThis.__lgChanged, manifestPath: lgExport.manifestFile } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const item = await lgWait(run.body.id);
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  assert.equal(item.stats.ok, 3, JSON.stringify(item.stats));
  assert.equal(item.stats.total, 3);
  assert.equal(item.stats.mode, 'site-format');
  assert.ok(item.progress && item.progress.phase === 'done' && /回读校验：3\/3/.test(item.progress.message || ''), JSON.stringify(item.progress));
  const runs = store.listRuns(20).filter((r) => r.job === 'lg-readback' && r.bookKey === `web:mock/${LGG_BOOK}`);
  assert.ok(runs.length >= 1 && runs[0].state === 'done', 'runs 表应有 lg-readback 记录：' + JSON.stringify(runs[0]));
});
await t('/run lg-readback：本地某章被改 → 只报该章不一致（带首差行）', async () => {
  const up = await lgPost('/lg/upload', { filename: 'lg-readback-diff.txt', content: globalThis.__lgSiteFmtContent.replace(/【译】/g, '【改】').replace('【改】第1行：', '【走样】第1行：') });
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-readback', options: { txtPath: up.body.path, manifestPath: lgExport.manifestFile } });
  const item = await lgWait(run.body.id);
  // 校验本身跑完（队列 done），差异体现在 stats：不一致 1 章 + 首差证据
  assert.equal(item && item.state, 'done', JSON.stringify(item));
  assert.equal(item.stats.ok, 2, JSON.stringify(item.stats));
  assert.equal(item.stats.mismatches.length, 1, JSON.stringify(item.stats.mismatches));
  assert.equal(item.stats.mismatches[0].chapterId, 't1');
  assert.ok(item.stats.mismatches[0].first && /走样/.test(item.stats.mismatches[0].first.local), JSON.stringify(item.stats.mismatches[0]));
});

// ---- EPUB 译文导入（GUI）：/lg/upload(.epub base64) → /lg/verify 自动生成契约 txt+manifest → /run lg-import ----
// mock 书 t1=6 段 / t2=4 段 / t3=2 段；EPUB 译文与 mock 原文同主题、行文不同（模拟「人翻/别的引擎出的 EPUB」）
const epubChapterXhtml = (title, paras) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head>
<body><h1>${title}</h1>${paras.map((p) => `<p>${p}</p>`).join('')}</body></html>`;
const buildTestEpub = (chapters) => {
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
  const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const entries = [];
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const manifest = chapters.map((_, i) => `<item id="c${i + 1}" href="Text/ch${String(i + 1).padStart(3, '0')}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const spine = chapters.map((_, i) => `<itemref idref="c${i + 1}"/>`).join('');
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB 测试书</dc:title></metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`;
  entries.push({ name: 'mimetype', data: Buffer.from('application/epub+zip') });
  chapters.forEach((ch, i) => entries.push({ name: `OEBPS/Text/ch${String(i + 1).padStart(3, '0')}.xhtml`, data: Buffer.from(epubChapterXhtml(ch.title, ch.paragraphs), 'utf8') }));
  entries.push({ name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8') });
  entries.push({ name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8') });
  const locals = []; const central = []; let off = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const lfh = Buffer.alloc(30); lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(e.data.length, 18); lfh.writeUInt32LE(e.data.length, 22); lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, e.data);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(e.data.length, 20); cen.writeUInt32LE(e.data.length, 24); cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(off, 42);
    central.push(cen, nameBuf);
    off += 30 + nameBuf.length + e.data.length;
  }
  const cenBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cenBuf, eocd]);
};
const EPUB_BOOK = `mock-trans-epub-${RUN}`;
store.upsertBook({ key: `web:mock/${EPUB_BOOK}`, kind: 'web', providerId: 'mock', novelId: EPUB_BOOK, origin: MOCK, title: 'EPUB 导入测试' });
// 桥接夹具：mock 的 chapter-task 只有「已提交过译文」才回 oldParagraphZh——先直接上传一版旧译
// （行文与 EPUB 译文相近但不相同，模拟「站点上已有别的引擎的译文」）
await t('种桥接：给 mock 书逐章上传一版旧译（供 EPUB 对齐当桥）', async () => {
  const book = store.getBook(`web:mock/${EPUB_BOOK}`);
  const client = makeClient(book);
  for (const [ch, n] of [['t1', 6], ['t2', 4], ['t3', 2]]) {
    await client.uploadChapter(book, ch, {
      glossaryId: 'seed-gloss',
      paragraphsZh: Array.from({ length: n }, (_, i) => `旧译第${i + 1}行：爱丽丝正在阅读魔导书。`),
    }, 'gpt', '');
  }
});
await t('prepareEpubImport：合成 EPUB 对齐 mock 站点（直接调管线，作 /lg/verify 的预期基线）', async () => {
  const epub = buildTestEpub([
    { title: '章 t1', paragraphs: Array.from({ length: 6 }, (_, i) => `EPUB译第${i + 1}行：爱丽丝正在阅读魔导书。`) },
    { title: '章 t2', paragraphs: Array.from({ length: 4 }, (_, i) => `EPUB译第${i + 1}行：爱丽丝正在阅读魔导书。`) },
    { title: '章 t3', paragraphs: Array.from({ length: 2 }, (_, i) => `EPUB译第${i + 1}行：爱丽丝正在阅读魔导书。`) },
  ]);
  const book = store.getBook(`web:mock/${EPUB_BOOK}`);
  const prep = await prepareEpubImport({ client: makeClient(book), book, buffer: epub });
  assert.equal(prep.diagnostics.usable, 3, JSON.stringify(prep.diagnostics));
  assert.equal(prep.manifest.linesTotal, 12, JSON.stringify(prep.manifest));
  assert.ok(prep.diagnostics.keptSiteTotal === 0 && prep.diagnostics.mergedTotal === 0, JSON.stringify(prep.diagnostics));
  globalThis.__epubBuffer = epub;
});
await t('/lg/upload：.epub base64 落盘；解码超限被拒', async () => {
  const up = await lgPost('/lg/upload', { filename: 'test.epub', content: globalThis.__epubBuffer.toString('base64') });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.ok(/\.epub$/.test(up.body.path) && fs.existsSync(up.body.path), up.body.path);
  globalThis.__epubPath = up.body.path;
  const fake = Buffer.alloc(21 * 1024 * 1024, 7).toString('base64');
  const over = await lgPost('/lg/upload', { filename: 'big.epub', content: fake });
  assert.equal(over.status, 400, JSON.stringify(over.body));
  assert.ok(/20MB/.test(over.body.error), over.body.error);
  const evil = await lgPost('/lg/verify', { bookKey: `web:mock/${EPUB_BOOK}`, txtPath: 'C:/Windows/win.ini' });
  assert.equal(evil.status, 400, JSON.stringify(evil.body));
  const noMf = await lgPost('/lg/verify', { bookKey: `web:mock/${EPUB_BOOK}`, txtPath: globalThis.__epubPath, manifestPath: 'x.json' });
  assert.equal(noMf.status, 400, JSON.stringify(noMf.body));
});
await t('/lg/verify：EPUB → 自动生成契约 txt+manifest → 校验 3/3（缓存命中）', async () => {
  const r1 = await lgPost('/lg/verify', { bookKey: `web:mock/${EPUB_BOOK}`, txtPath: globalThis.__epubPath });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.ok(!r1.body.globalError, r1.body.globalError);
  assert.equal(r1.body.convertMode, 'epub', JSON.stringify(r1.body));
  assert.equal(r1.body.okCount, 3, JSON.stringify(r1.body));
  assert.ok(r1.body.txtPath && fs.existsSync(r1.body.txtPath), r1.body.txtPath);
  assert.ok(r1.body.manifestPath && fs.existsSync(r1.body.manifestPath), r1.body.manifestPath);
  assert.equal(r1.body.linesTotal, 12, JSON.stringify(r1.body));
  globalThis.__epubTxt = r1.body.txtPath;
  globalThis.__epubManifest = r1.body.manifestPath;
  const r2 = await lgPost('/lg/verify', { bookKey: `web:mock/${EPUB_BOOK}`, txtPath: globalThis.__epubPath });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.cached, true, JSON.stringify(r2.body));
  assert.equal(r2.body.okCount, 3);
  assert.equal(r2.body.txtPath, r1.body.txtPath, '缓存命中应返回同一份契约文件');
});
await t('/run lg-import：EPUB 生成的契约文件可提交（limit=1 → 只传 t1）', async () => {
  const run = await lgPost('/run', { bookKey: `web:mock/${EPUB_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__epubTxt, manifestPath: globalThis.__epubManifest, limit: 1 } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const item = await lgWait(run.body.id);
  assert.equal(item && item.state, 'done', JSON.stringify(item && item.stats));
  assert.equal(item.stats.uploaded, 1, JSON.stringify(item.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.equal(stats.lastChapterUpload.chapterId, 't1', JSON.stringify(stats.lastChapterUpload));
  assert.ok((stats.lastChapterUpload.preview || []).every((l) => /EPUB译/.test(l)), JSON.stringify(stats.lastChapterUpload));
});
// ---- .lg 工程直接导入（GUI）：/lg/upload?raw=1 直传 → /lg/verify 解析 SQLite 并对齐 → /run lg-import ----
const lgProjSite = (pre) => {
  const lines = [`书名 ${LGG_BOOK}`, '', '作者[mock]', '', '标签 / 测试 /', '总计: 3 / GPT: 3', '', '############', '简介。', '', '', ''];
  const count = (id) => (id.endsWith('1') ? 6 : id.endsWith('2') ? 4 : 2);
  for (const id of ['t1', 't2', 't3']) {
    lines.push(`# 章 ${id}`, '');
    for (let i = 0; i < count(id); i += 1) lines.push(`${pre}第${i + 1}行：アリスが魔導書を読む。`);
    lines.push('', '', '');
  }
  return lines;
};
const buildLgProject = (file, srcLines, dstLines, remote) => {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const insItem = db.prepare('INSERT INTO items (id, data) VALUES (?, ?)');
  srcLines.forEach((src, row) => {
    insItem.run(row + 1, JSON.stringify({
      src, dst: dstLines[row] == null ? src : dstLines[row], name_src: [], name_dst: [], extra_field: {}, tag: '',
      file_path: 'lg-project.txt', status: src.trim() === '' ? 'RULE_SKIPPED' : 'PROCESSED', skip_internal_filter: false, row,
    }));
  });
  const insMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  insMeta.run('name', 'lg-project.txt');
  insMeta.run('source_language', 'JA');
  if (remote) insMeta.run('remote_source', JSON.stringify(remote));
  db.close();
  return file;
};
const lgProjSrc = lgProjSite('');
const lgProjDst = lgProjSite('【工程】');
const lgProjFile = path.join(lgTmp.uploadsDir, 'lg-project.lg');
const lgProjRemote = { origin: MOCK, kind: 'web', provider_id: 'mock', novel_id: LGG_BOOK, url: `${MOCK}/novel/mock/${LGG_BOOK}`, title: 'LG 工程测试', chapter_count: 3 };
await t('/lg/upload?raw=1：.lg 二进制直传落盘；非 .lg/.epub 被拒', async () => {
  fs.mkdirSync(lgTmp.uploadsDir, { recursive: true });
  buildLgProject(lgProjFile, lgProjSrc, lgProjDst, lgProjRemote);
  const buf = fs.readFileSync(lgProjFile);
  const up = await fetch(`${LG}/lg/upload?raw=1&filename=${encodeURIComponent('lg-project.lg')}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.ok(/\.lg$/.test(up.body.path) && fs.existsSync(up.body.path), up.body.path);
  assert.equal(up.body.bytes, buf.length, JSON.stringify(up.body));
  globalThis.__lgProjPath = up.body.path;
  const bad = await fetch(`${LG}/lg/upload?raw=1&filename=evil.txt`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('x'),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
});
await t('/lg/verify：.lg → 解析 SQLite、按工程原文对齐 → 3/3（缓存命中）；清单参数与坏文件被拒', async () => {
  const r1 = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: globalThis.__lgProjPath });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.ok(!r1.body.globalError, r1.body.globalError);
  assert.equal(r1.body.convertMode, 'lg', JSON.stringify(r1.body));
  assert.equal(r1.body.okCount, 3, JSON.stringify(r1.body));
  assert.equal(r1.body.linesTotal, 12, JSON.stringify(r1.body));
  assert.equal(r1.body.diagnostics.projectItems, lgProjSrc.length, JSON.stringify(r1.body.diagnostics));
  assert.equal(r1.body.diagnostics.projectRawChapters, 0, JSON.stringify(r1.body.diagnostics));
  assert.ok(r1.body.diagnostics.remote && /mock/.test(r1.body.diagnostics.remote.key), JSON.stringify(r1.body.diagnostics));
  assert.ok(r1.body.txtPath && fs.existsSync(r1.body.txtPath), r1.body.txtPath);
  assert.ok(r1.body.manifestPath && fs.existsSync(r1.body.manifestPath), r1.body.manifestPath);
  assert.ok(r1.body.readbackTxtPath && fs.existsSync(r1.body.readbackTxtPath), r1.body.readbackTxtPath);
  globalThis.__lgProjTxt = r1.body.txtPath;
  globalThis.__lgProjManifest = r1.body.manifestPath;
  globalThis.__lgProjReadback = r1.body.readbackTxtPath;
  const r2 = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: globalThis.__lgProjPath });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.cached, true, JSON.stringify(r2.body));
  assert.equal(r2.body.txtPath, r1.body.txtPath, '缓存命中应返回同一份契约文件');
  const noMf = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: globalThis.__lgProjPath, manifestPath: lgExport.manifestFile });
  assert.equal(noMf.status, 400, JSON.stringify(noMf.body));
  const fake = await lgPost('/lg/upload', { filename: 'not-a-db.lg', content: 'plain text' });
  const bad = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: fake.body.path });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.ok(/不是 LinguaGacha 工程文件/.test(bad.body.error), bad.body.error);
  const other = path.join(lgTmp.uploadsDir, 'lg-other.lg');
  buildLgProject(other, lgProjSrc, lgProjDst, { ...lgProjRemote, novel_id: 'someone-else' });
  const upOther = await lgPost('/lg/upload', { filename: 'lg-other.lg', content: fs.readFileSync(other).toString('base64') });
  const mismatch = await lgPost('/lg/verify', { bookKey: `web:mock/${LGG_BOOK}`, txtPath: upOther.body.path });
  assert.equal(mismatch.status, 400, JSON.stringify(mismatch.body));
  assert.ok(/属于 web:mock\/someone-else/.test(mismatch.body.error), mismatch.body.error);
});
await t('/run lg-import：.lg 生成的契约文件可提交 3 章；回读 3/3 一致', async () => {
  const run = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-import', options: { txtPath: globalThis.__lgProjTxt, manifestPath: globalThis.__lgProjManifest, limit: 0 } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const item = await lgWait(run.body.id);
  assert.equal(item && item.state, 'done', JSON.stringify(item && item.stats));
  assert.equal(item.stats.uploaded, 3, JSON.stringify(item.stats));
  assert.equal(item.stats.failed, 0, JSON.stringify(item.stats));
  const stats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.ok((stats.lastChapterUpload.preview || []).every((l) => /【工程】/.test(l)), JSON.stringify(stats.lastChapterUpload));
  const rb = await lgPost('/run', { bookKey: `web:mock/${LGG_BOOK}`, job: 'lg-readback', options: { txtPath: globalThis.__lgProjReadback, manifestPath: globalThis.__lgProjManifest } });
  assert.equal(rb.status, 202, JSON.stringify(rb.body));
  const rbItem = await lgWait(rb.body.id);
  assert.equal(rbItem && rbItem.state, 'done', JSON.stringify(rbItem && rbItem.stats));
  assert.equal(rbItem.stats.ok, 3, JSON.stringify(rbItem.stats));
});
await t('GET /warnings：质检警告端点（摘要 + 明细）', async () => {
  const r = await fetch(`${LG}/warnings?book=${encodeURIComponent(CHECK_KEY)}&limit=10`).then((x) => x.json());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.summary.total, 4, JSON.stringify(r.summary));
  assert.equal(r.warnings.length, 4);
  assert.ok(r.warnings.every((w) => w.code && w.chapterId !== undefined), JSON.stringify(r.warnings));
});
await t('清理：LG GUI 测试目录与服务器', () => {
  lgServer.close();
  fs.rmSync(lgTmp.exportsDir, { recursive: true, force: true });
  fs.rmSync(lgTmp.uploadsDir, { recursive: true, force: true });
  assert.ok(!fs.existsSync(lgTmp.exportsDir));
});

// ---- SiteClient 传输层重试（代理链路抖动；纯假 fetch，不需要 mock） ----
const flakyFetch = (script) => {
  let calls = 0;
  const fn = async () => {
    const step = script[Math.min(calls, script.length - 1)];
    calls += 1;
    const value = typeof step === 'function' ? step() : step;
    if (value instanceof Error) throw value;   // 传输层失败：fetch 抛出
    return value;
  };
  return { fn, calls: () => calls };
};
const netErr = () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; return e; };
const okJson = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

await t('SiteClient 重试：传输失败 2 次后成功（第 3 次返回数据，重试可观测）', async () => {
  const seq = flakyFetch([netErr, netErr, okJson({ titleJp: 'x' })]);
  const retried = [];
  const c = new SiteClient({
    origin: 'https://example.test', token: 't', engine, fetchImpl: seq.fn, retries: 3, retryDelayMs: 1,
    onRetry: (e, n, label) => retried.push([n, String(label)]),
  });
  const dto = await c.getNovel('syosetu', 'n1');
  assert.equal(seq.calls(), 3);
  assert.equal(dto.titleJp, 'x');
  assert.equal(retried.length, 2, JSON.stringify(retried));
  assert.equal(retried[1][0], 2, JSON.stringify(retried));
  assert.ok(/novel\/syosetu\/n1/.test(retried[1][1]), JSON.stringify(retried[1]));
});

await t('SiteClient 重试：耗尽即抛（不无限重试）', async () => {
  const seq = flakyFetch([netErr]);
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: seq.fn, retries: 2, retryDelayMs: 1 });
  await assert.rejects(() => c.getNovel('s', 'n'), /fetch failed/);
  assert.equal(seq.calls(), 3, '1 次原始 + 2 次重试');
});

await t('SiteClient 重试：HTTP 状态错误不重试（裸 401 → forbidden 码，只发 1 次）', async () => {
  // 上游 401 三义：只有带 WWW-Authenticate invalid_token 的才算凭据问题（见下一条），裸 401 按权限/封禁
  const seq = flakyFetch([new Response('无权限', { status: 401 })]);
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: seq.fn, retries: 3, retryDelayMs: 1 });
  await assert.rejects(() => c.getNovel('s', 'n'), (e) => e.code === 'forbidden');
  assert.equal(seq.calls(), 1);
});

await t('SiteClient 重试：写术语表 PUT 传输失败重试后成功', async () => {
  const seq = flakyFetch([netErr, new Response('', { status: 200 })]);
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: seq.fn, retries: 2, retryDelayMs: 1 });
  const ok = await c.putGlossaryRaw({ kind: 'web', providerId: 'syosetu', novelId: 'n1' }, { a: 'b' });
  assert.equal(ok, true);
  assert.equal(seq.calls(), 2);
});

await t('SiteClient：术语表 PUT「内容没变」400（修改为空 / 术语表没有改变）按成功处理', async () => {
  const web = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => new Response('修改为空', { status: 400 }), retries: 0 });
  assert.equal(await web.putGlossaryRaw({ kind: 'web', providerId: 's', novelId: 'n1' }, { a: 'b' }), true);
  const wk = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => new Response('术语表没有改变', { status: 400 }), retries: 0 });
  assert.equal(await wk.putGlossaryRaw({ kind: 'wenku', novelId: 'w1' }, { a: 'b' }), true);
  // 其它 400 仍是失败（别把真错误吞掉）
  const other = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => new Response('术语表条目过长', { status: 400 }), retries: 0 });
  await assert.rejects(() => other.putGlossaryRaw({ kind: 'web', providerId: 's', novelId: 'n1' }, { a: 'b' }), /HTTP 400/);
});

await t('SiteClient：401 带 WWW-Authenticate invalid_token → unauthorized（凭据问题，走 need-auth）', async () => {
  const res = new Response('Token不合法或者过期', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => res.clone(), retries: 0 });
  await assert.rejects(() => c.getNovel('s', 'n1'), (e) => e.code === 'unauthorized' && /重新同步凭据/.test(e.message));
});

await t('SiteClient：401 不带该头 → forbidden（封禁/权限不足，不误导去重同步凭据）', async () => {
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => new Response('无权限', { status: 401 }), retries: 0 });
  await assert.rejects(() => c.getNovel('s', 'n1'), (e) => e.code === 'forbidden' && /无权限/.test(e.message) && /30 天/.test(e.message));
});

await t('SiteClient：401 裸 Bearer 挑战（缺 Authorization 头的变体）也算 unauthorized', async () => {
  const res = new Response('Token不合法或者过期', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
  const c = new SiteClient({ origin: 'https://example.test', token: '', engine, fetchImpl: async () => res.clone(), retries: 0 });
  await assert.rejects(() => c.getNovel('s', 'n1'), (e) => e.code === 'unauthorized' && /重新同步凭据/.test(e.message));
});

await t('SiteClient：401 自动刷新后重发一次（用新 token，只重试一次）', async () => {
  const calls = [];
  let n = 0;
  const c = new SiteClient({
    origin: 'https://example.test', token: 'old-token', engine, retries: 0,
    onUnauthorized: async () => 'new-token',
    fetchImpl: async (url, init = {}) => {
      calls.push(String((init.headers && (init.headers.authorization || init.headers.Authorization)) || ''));
      n += 1;
      if (n === 1) return new Response('Token不合法或者过期', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
      return okJson({ titleJp: 'x' });
    },
  });
  const dto = await c.getNovel('syosetu', 'n1');
  assert.equal(dto.titleJp, 'x');
  assert.equal(n, 2, '原请求 + 刷新后重发一次');
  assert.deepEqual(calls, ['Bearer old-token', 'Bearer new-token']);
});

await t('SiteClient：刷新拿不到新 token 时保留原 401（不无限重发）', async () => {
  let n = 0;
  const c = new SiteClient({
    origin: 'https://example.test', token: 'old-token', engine, retries: 0,
    onUnauthorized: async () => '',
    fetchImpl: async () => {
      n += 1;
      return new Response('Token不合法或者过期', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
    },
  });
  await assert.rejects(() => c.getNovel('s', 'n1'), (e) => e.code === 'unauthorized');
  assert.equal(n, 1);
});

await t('mock 保真：两条 401 车道经真实 HTTP 分流（mock-token-bad → unauthorized / mock-forbidden → forbidden）', async () => {
  const bad = new SiteClient({ origin: MOCK, token: 'x', engine, retries: 0 });
  await assert.rejects(() => bad.getNovel('mock', 'mock-token-bad'), (e) => e.code === 'unauthorized' && /重新同步凭据/.test(e.message));
  const forb = new SiteClient({ origin: MOCK, token: 'x', engine, retries: 0 });
  await assert.rejects(() => forb.getNovel('mock', 'mock-forbidden'), (e) => e.code === 'forbidden' && /无权限/.test(e.message));
});

await t('mock 保真：术语表 PUT 内容未变 → 400，客户端按成功处理（真实站点语义）', async () => {
  const key = `web:mock/mock-import-put-${RUN}`;
  store.upsertBook({ key, kind: 'web', providerId: 'mock', novelId: `mock-import-put-${RUN}`, origin: MOCK, title: '' });
  const client = makeClient(store.getBook(key));
  const glossary = { 'アリス': '爱丽丝' };
  assert.equal(await client.putGlossaryRaw(store.getBook(key), glossary), true);
  assert.equal(await client.putGlossaryRaw(store.getBook(key), glossary), true, '第二次同内容 → 400「修改为空」也算成功');
  const put = await fetch(`${MOCK}/__stats`).then((r) => r.json());
  assert.deepEqual(put.lastGlossaryPut.body, glossary);
});

// ---- 审校队列 HTTP 全链路（/reviews*；真 SiteClient → 8790 mock，回读 oldParagraphZh 验证落行） ----
console.log('== 审校队列：/reviews API（edit → decide → apply → 回读） ==');
{
  const { createReviewService } = await imp('review-service.mjs');
  const RV_BOOK = `mock-trans-review-${RUN}`;   // uploadsOf 回读只在这个家族生效
  const rvKey = `web:mock/${RV_BOOK}`;
  store.upsertBook({ key: rvKey, kind: 'web', providerId: 'mock', novelId: RV_BOOK, origin: MOCK, title: '审校 HTTP 测试' });
  store.db.prepare('DELETE FROM chapter_edits WHERE bookKey = ?').run(rvKey);
  const rvBook = store.getBook(rvKey);
  const rvClient = makeClient(rvBook);
  // 先铺一版旧译，让 chapter-task 回读 oldParagraphZh（mock 只在上传过之后给）
  await t('审校夹具：给 mock 书铺一版旧译（chapter-task 才会回读）', async () => {
    await rvClient.uploadChapter(rvBook, 'c1', {
      glossaryId: 'g-current',   // 与 mock 的 TRANS_GLOSSARY_ID 一致，避免 glossary_mismatch 门槛
      paragraphsZh: Array.from({ length: 6 }, (_, i) => `旧译第${i + 1}行：爱丽丝在读魔导书。`),
    }, 'gpt', '');
    const dto = await rvClient.getChapterTask(rvBook, 'c1', 'gpt', '', { sync: false });
    assert.equal(dto.paragraphJp.length, 6);
    assert.equal(dto.oldParagraphZh.length, 6, JSON.stringify(dto.oldParagraphZh));
  });
  const rvService = createReviewService({ store, makeClient, log: quiet });
  const rvEvents = createAgentEvents();
  const rvScheduler = new LlmScheduler({ engine, store, log: quiet, options: { workers: [] } });
  const rvLoop = createAgentLoop({ store, chat: createAgentLlm({ scheduler: rvScheduler }).chat, tools: createWriteTools(), log: quiet,
    options: { deps: { engine, makeClient, review: rvService, enqueue: p => agentQueue.enqueue(p) } } });
  const rvServer = await startServer({ store, pipeline: null, glossaryPipeline: null, scheduler: null, queue: agentQueue,
    makeClient, engine, port: 7373, log: quiet, reviewService: rvService, agentLoop: rvLoop, agentEvents: rvEvents });
  const RV = 'http://127.0.0.1:7373';
  const rvGet = async (p) => fetch(RV + p).then(async (r) => ({ status: r.status, body: await r.json() }));
  const rvPost = async (p, body) => fetch(RV + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

  let rvIds = [];
  await t('/reviews propose（经同款服务）→ GET /reviews 列表 + summary + 排序', async () => {
    const p = await rvService.propose({ book: rvKey, chapterId: 'c1', edits: [
      { n: 2, text: '新译第2行：修订过的译文。' },
      { n: 4, text: '新译第4行：修订过的译文。' },
    ], note: '质检修句' });
    rvIds = p.ids;
    assert.equal(p.count, 2);
    const list = await rvGet('/reviews?book=' + encodeURIComponent(rvKey) + '&state=all');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.rows.length, 2);
    assert.equal(list.body.rows[0].lineNo, 2, '按行号升序');
    assert.equal(list.body.rows[1].lineNo, 4);
    assert.equal(list.body.summary.pending, 2);
    assert.equal(list.body.total, 2);
    assert.equal(list.body.hasMore, false);
    const pendingOnly = await rvGet('/reviews?book=' + encodeURIComponent(rvKey));
    assert.equal(pendingOnly.body.rows.length, 2, '默认只列 pending');
  });

  await t('/reviews/context：拉第 2 行前后 3 行，当前行高亮', async () => {
    const c = await rvGet('/reviews/context?id=' + rvIds[0] + '&radius=2');
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.from, 1);
    assert.equal(c.body.to, 4);
    assert.equal(c.body.rows.find((r) => r.current).n, 2);
    assert.ok(c.body.rows.every((r) => r.jp.includes('アリス')), '原文按段返回');
  });

  await t('/reviews/edit → 行内改新译；校验基准不动', async () => {
    const e = await rvPost('/reviews/edit', { id: rvIds[0], text: '新译第2行：人审后再改一版。' });
    assert.equal(e.status, 200, JSON.stringify(e.body));
    const row = store.getChapterEdit(rvIds[0]);
    assert.equal(row.newText, '新译第2行：人审后再改一版。');
    assert.equal(row.oldText, '旧译第2行：爱丽丝在读魔导书。', '编辑不动校验基准');
  });

  await t('/reviews/decide：reject → rejected；reopen → pending', async () => {
    const rj = await rvPost('/reviews/decide', { ids: [rvIds[1]], decision: 'reject' });
    assert.equal(rj.body.changed, 1);
    assert.equal(store.getChapterEdit(rvIds[1]).state, 'rejected');
    const ro = await rvPost('/reviews/decide', { ids: [rvIds[1]], decision: 'reopen' });
    assert.equal(ro.body.changed, 1);
    assert.equal(store.getChapterEdit(rvIds[1]).state, 'pending');
    const bad = await rvPost('/reviews/decide', { ids: [rvIds[1]], decision: 'nope' });
    assert.equal(bad.status, 400);
  });

  await t('/reviews/apply：回读站点落行，未涉及行保持旧译；/status 带 reviews.pending', async () => {
    const ap = await rvPost('/reviews/apply', { ids: rvIds });
    assert.equal(ap.status, 200, JSON.stringify(ap.body));
    assert.equal(ap.body.results.length, 1);
    assert.equal(ap.body.results[0].applied, 2, JSON.stringify(ap.body.results[0]));
    const dto = await rvClient.getChapterTask(rvBook, 'c1', 'gpt', '', { sync: false });
    assert.equal(dto.oldParagraphZh[1], '新译第2行：人审后再改一版。', '第 2 行已落站点');
    assert.equal(dto.oldParagraphZh[3], '新译第4行：修订过的译文。', '第 4 行已落站点');
    assert.equal(dto.oldParagraphZh[0], '旧译第1行：爱丽丝在读魔导书。', '未涉及行保持站点旧译');
    assert.equal(dto.oldParagraphZh.length, 6, '上传完整 6 段');
    const st = await rvGet('/status');
    const b = st.body.books.find((x) => x.key === rvKey);
    assert.equal(b.reviews.pending, 0, '应用后无待审');
    assert.equal(st.body.reviewSummary.applied, 2);
  });

  await t('/reviews/apply：站点旧译已变 → stale=1 且不上传该行', async () => {
    // c3 在 mock 里是 2 段（c2 是 4 段），按 paragraphJp 长度铺旧译
    await rvClient.uploadChapter(rvBook, 'c3', { glossaryId: 'g-current', paragraphsZh: ['旧译1', '旧译2'] }, 'gpt', '');
    const p = await rvService.propose({ book: rvKey, chapterId: 'c3', edits: [{ n: 2, text: '新译2' }] });
    const cur = await rvClient.getChapterTask(rvBook, 'c3', 'gpt', '', { sync: false });
    const changed = cur.oldParagraphZh.slice();
    changed[1] = '站点中途改过的第2行';
    await rvClient.uploadChapter(rvBook, 'c3', { glossaryId: cur.glossaryId, paragraphsZh: changed }, 'gpt', '');
    const ap = await rvPost('/reviews/apply', { ids: p.ids });
    assert.equal(ap.status, 200, JSON.stringify(ap.body));
    assert.equal(ap.body.results[0].applied, 0);
    assert.equal(ap.body.results[0].stale, 1, JSON.stringify(ap.body.results[0]));
    assert.equal(store.getChapterEdit(p.ids[0]).state, 'stale');
  });

  await t('/reviews 参数守卫：缺 ids → 400；未装配服务 → 500', async () => {
    const noIds = await rvPost('/reviews/apply', {});
    assert.equal(noIds.status, 400, JSON.stringify(noIds.body));
    const noSvc = await startServer({ store, pipeline: null, glossaryPipeline: null, scheduler: null, queue: createJobQueue({ resolveRunner: () => null, log: quiet }), makeClient, engine, port: 7374, log: quiet });
    try {
      const r = await fetch('http://127.0.0.1:7374/reviews?book=x').then(async (x) => ({ status: x.status, body: await x.json() }));
      assert.equal(r.status, 500, JSON.stringify(r.body));
      assert.ok(r.body.error.includes('未装配'));
    } finally { noSvc.close(); }
  });

  await t('自动审校 HTTP：回环授权、选中行独立复核、实传到 mock、回读与助手记录', async () => {
    const book = { ...rvBook, novelId: `mock-trans-auto-${RUN}`, key: `web:mock/mock-trans-auto-${RUN}` };
    store.upsertBook(book);
    const chapters = await rvGet('/reviews/auto/chapters?book=' + encodeURIComponent(book.key));
    assert.deepEqual(chapters.body.chapters.map(c => c.chapterId), ['t1', 't2', 't3']);
    const p = await rvService.propose({ book: book.key, chapterId: 't3', edits: [{ n: 1, text: '爱丽丝正在读魔导书。' }, { n: 2, text: '未选中' }] });
    const id = p.ids[0];
    const answer = encodeURIComponent(JSON.stringify({ results: [{ id, approve: true, reason: '符合原文及语境' }] }));
    rvScheduler.setWorkers([mkW('review', 'fake', `?toolcall=judge_edits&toolargs=${answer}`)]);
    const input = { book: book.key, ids: [id], actions: ['apply'], origin: MOCK };
    const foreign = await fetch(RV + '/reviews/auto', { method: 'POST', headers: { Origin: 'https://n.novelia.cc' }, body: JSON.stringify(input) });
    assert.equal(foreign.status, 403);
    assert.equal((await rvPost('/reviews/auto', { ...input, actions: ['run_translate'] })).status, 400);
    assert.equal((await rvPost('/reviews/auto', input)).status, 400);
    assert.equal((await rvPost('/reviews/apply', { auto: { ...input, origin: 'https://example.test' } })).status, 409);
    const foreignApply = await fetch(RV + '/reviews/apply', { method: 'POST', headers: { Origin: 'https://n.novelia.cc' }, body: JSON.stringify({ auto: input }) });
    assert.equal(foreignApply.status, 403);
    const resp = await rvPost('/reviews/apply', { auto: input });
    assert.equal(resp.status, 202, JSON.stringify(resp.body));
    const sid = resp.body.sessionId;
    const { batchId } = resp.body;
    assert.ok(batchId);
    if (rvLoop.running(sid)) await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsub(); reject(new Error('自动审校超时')); }, 15000);
      const unsub = rvEvents.subscribe(sid, ev => { if (ev.type === 'turn_end') { clearTimeout(timer); unsub(); resolve(); } });
    });
    const log = (await rvGet('/reviews/auto?session=' + sid + '&batch=' + batchId)).body;
    assert.equal(log.running, false);
    assert.ok(log.events.every(e => e.batchId === batchId));
    assert.equal(log.events.at(-1)?.stats?.applied, 1, JSON.stringify(log.events));
    assert.equal(log.events.filter(e => e.phase === 'step').length, 2);
    assert.equal((await rvGet('/reviews/auto?session=' + sid + '&after=' + log.events.at(-1).id)).body.events.length, 0);
    const back = await rvClient.getChapterTask(book, 't3', 'gpt', '', { sync: false });
    assert.deepEqual(back.oldParagraphZh, ['爱丽丝正在读魔导书。', '【已译】第2行']);
    assert.equal(store.getChapterEdit(p.ids[1]).state, 'pending');
    const snap = (await rvGet('/agent/snapshot?session=' + sid)).body;
    assert.equal(snap.messages[1].toolCalls[0].name, 'delegate_review');
    assert.equal(snap.messages[1].toolCalls[0].batchId, batchId);
    assert.equal(snap.messages[2].toolCallId, snap.messages[1].toolCalls[0].id);
    assert.equal(snap.pendingDecision, null);
    assert.equal(snap.usage.requests, 2);
    // 同会话再发一批，确认审批、互斥、分批记录和旧页面的停止按钮互不干扰。
    const next = { ...input, ids: [p.ids[1]] };
    // mock 按历史 tool 消息数取下标，第一批的工具回执已占第一个位置。
    rvScheduler.setWorkers([mkW('review', 'fake', `?toolcall=delegate_review,delegate_review&toolargs=${encodeURIComponent(JSON.stringify(next))}`)]);
    const parent = await rvPost('/agent/message', { session: sid, message: '继续复核', approvalMode: 'auto' });
    assert.equal(parent.status, 202);
    const pending = await pollUntil(() => store.getPendingAgentDecision(sid));
    assert.ok(pending, '第二批应在等待单独授权');
    assert.equal(pending.payload.tool, 'delegate_review');
    const decision = { id: pending.id, status: 'allowed' };
    const blocked = await fetch(RV + '/agent/decision', { method: 'POST', headers: { Origin: 'https://n.novelia.cc' }, body: JSON.stringify(decision) });
    assert.equal(blocked.status, 403);
    assert.equal((await rvPost('/agent/decision', decision)).status, 403);
    const approval = { session: sid, batchId: pending.payload.batchId, decisionId: pending.id };
    assert.equal((await rvPost('/reviews/apply', { ...approval, batchId })).status, 409);
    assert.equal((await rvPost('/reviews/apply', { ...approval, force: true })).status, 409);
    const call = rvScheduler.call;
    rvScheduler.call = async (_, { signal }) => {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, error: 'aborted' };
    };
    try {
      const authorized = await rvPost('/reviews/apply', approval);
      assert.equal(authorized.status, 202, JSON.stringify(authorized.body));
      assert.equal(authorized.body.batchId, approval.batchId);
      assert.equal((await rvPost('/reviews/apply', approval)).status, 409);
      const step = await pollUntil(() => store.reviewEvents(sid).find(e => e.batchId !== batchId && e.phase === 'step'));
      assert.ok(step, '第二批应进入子 Agent 复核');
      const current = step.batchId;
      assert.ok(current && current !== batchId);
      assert.equal((await rvGet(`/reviews/auto?session=${sid}&batch=${batchId}`)).body.running, false);
      assert.equal((await rvGet(`/reviews/auto?session=${sid}&batch=${current}`)).body.running, true);
      assert.equal((await rvPost('/reviews/apply', { auto: next })).status, 409);
      assert.equal((await rvPost('/reviews/auto', { ...next, actions: [] })).status, 409);
      assert.equal((await rvPost('/agent/stop', { session: sid, batchId })).body.stopped, false);
      assert.equal((await rvPost('/agent/stop', { session: sid, batchId: current })).body.stopped, true);
      assert.ok(await pollUntil(() => !rvLoop.running(sid)));
      const stopped = (await rvGet(`/reviews/auto?session=${sid}&batch=${current}`)).body;
      assert.ok(stopped.events.every(e => e.batchId === current));
      assert.equal(stopped.events.at(-1).stats.aborted, true);
      assert.equal(store.getChapterEdit(p.ids[1]).state, 'pending');
      assert.equal((await rvGet(`/reviews/auto?session=${sid}&batch=${batchId}`)).body.events.length, log.events.length);
    } finally { rvLoop.stop(sid); rvScheduler.call = call; }
    store.deleteAgentSession(sid);
    store.forgetBook(book.key);
  });
  await t('清理：审校测试服务器', () => { rvServer.close(); });
  store.db.prepare('DELETE FROM chapter_edits WHERE bookKey = ?').run(rvKey);
}

console.log('== Agent 记忆（/agent/memory + agent-loop 注入 + forgetBook 清理） ==');
{
  const MEM_BOOK = `web:mock/mock-mem-${RUN}`;
  store.upsertBook({ key: MEM_BOOK, kind: 'web', providerId: 'mock', novelId: `mock-mem-${RUN}`, origin: MOCK, title: '记忆测试书' });
  let seenSystem = '';
  const memLoop = createAgentLoop({
    store,
    chat: async (params) => { seenSystem = String(params.messages[0].content || ''); return { ok: true, content: '收到记忆。', toolCalls: [], finishReason: 'stop' }; },
    tools: [doingTool],
    log: quiet,
  });
  const memSrv = await startServer({ store, pipeline: null, glossaryPipeline: null, scheduler: null, queue: createJobQueue({ resolveRunner: () => null, log: quiet }), makeClient, engine, agentLoop: memLoop, port: 7375, log: quiet });
  const MEM_URL = 'http://127.0.0.1:7375';
  const memGet = (p) => fetch(MEM_URL + p).then(async (r) => ({ status: r.status, body: await r.json() }));
  const memPost = (p, body) => fetch(MEM_URL + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    await t('/agent/memory：保存、超长 400、清空与读取', async () => {
      const init = await memGet('/agent/memory?book=' + encodeURIComponent(MEM_BOOK));
      assert.equal(init.status, 200);
      assert.equal(init.body.global, '');
      assert.equal(init.body.book, '');

      const over = await memPost('/agent/memory', { bookKey: '', text: 'x'.repeat(32769) });
      assert.equal(over.status, 400, JSON.stringify(over.body));

      const sg = await memPost('/agent/memory', { bookKey: '', text: '全局规范：人名保持片假名音译。' });
      assert.equal(sg.status, 200);
      const sb = await memPost('/agent/memory', { bookKey: MEM_BOOK, text: '本书主角译为亚历克斯。' });
      assert.equal(sb.status, 200);

      const got = await memGet('/agent/memory?book=' + encodeURIComponent(MEM_BOOK));
      assert.equal(got.body.global, '全局规范：人名保持片假名音译。');
      assert.equal(got.body.book, '本书主角译为亚历克斯。');
    });

    await t('agent-loop：runTurn 注入【全局记忆】与【本书记忆】', async () => {
      const sidM = store.createAgentSession({ bookKey: MEM_BOOK, title: 'mem-loop' });
      const res = await memLoop.runTurn(sidM, '测试记忆注入');
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.ok(seenSystem.includes('【全局记忆】') && seenSystem.includes('人名保持片假名音译'), seenSystem);
      assert.ok(seenSystem.includes(`【本书记忆：${MEM_BOOK}】`) && seenSystem.includes('亚历克斯'), seenSystem);
    });

    await t('/agent/memory clear 与 forgetBook 清理', async () => {
      const clrBook = await memPost('/agent/memory', { bookKey: MEM_BOOK, action: 'clear' });
      assert.equal(clrBook.status, 200);
      assert.equal(store.getMemory(MEM_BOOK), null);

      await memPost('/agent/memory', { bookKey: MEM_BOOK, text: '待遗忘' });
      assert.ok(store.getMemory(MEM_BOOK));
      store.forgetBook(MEM_BOOK);
      assert.equal(store.getMemory(MEM_BOOK), null, 'forgetBook 应清掉单书记忆');
      assert.ok(store.getMemory(''), 'forgetBook 不应清掉全局记忆');

      const clrGlobal = await memPost('/agent/memory', { bookKey: '', action: 'clear' });
      assert.equal(clrGlobal.status, 200);
      assert.equal(store.getMemory(''), null);
    });
  } finally {
    memSrv.close();
  }
}

console.log('== Phase 1 P0 回归：JWT 防回退、401 自愈与端点重复 ID 拦截 ==');
{
  const { AuthSession } = await imp('auth-session.mjs');
  const p1Db = path.join(TEST_ROOT, 'p1.db');
  const p1Key = path.join(TEST_ROOT, 'p1.key');
  const p1Store = new Store(p1Db);
  const realAuth = new AuthSession({ store: p1Store, keyPath: p1Key, log: quiet });
  const p1Srv = await startServer({
    store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
    queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
    makeClient, engine, authSession: realAuth, port: 7376, log: quiet,
  });
  const P1_URL = 'http://127.0.0.1:7376';
  const p1Post = (p, body) => fetch(P1_URL + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const makeJwt = (expSec) => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u1', role: 'normal', exp: expSec })}.sig`;
  };
  try {
    await t('/auth：已存较新 JWT 时，拒绝旧 JWT 推送且绝不覆盖', async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const newerJwt = makeJwt(nowSec + 7200);
      const olderJwt = makeJwt(nowSec + 1800);
      const newestJwt = makeJwt(nowSec + 10800);

      let r = await p1Post('/auth', { token: newerJwt, origin: 'https://n.novelia.cc' });
      assert.equal(r.status, 200);
      assert.equal(p1Store.getConfig('token'), newerJwt);

      r = await p1Post('/auth', { token: olderJwt, auto: true });
      assert.equal(r.status, 200);
      assert.equal(p1Store.getConfig('token'), newerJwt, '旧 JWT 被 authSession 拒收后绝不能覆盖已存新 JWT');

      r = await p1Post('/auth', { token: newestJwt });
      assert.equal(r.status, 200);
      assert.equal(p1Store.getConfig('token'), newestJwt);

      // 无 authSession 的无头实例同样保护较新 JWT
      const noSessSrv = await startServer({
        store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
        queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
        makeClient, engine, port: 7377, log: quiet,
      });
      try {
        const r2 = await fetch('http://127.0.0.1:7377/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: olderJwt }) });
        assert.equal(r2.status, 200);
        assert.equal(p1Store.getConfig('token'), newestJwt);
      } finally {
        noSessSrv.close();
      }
    });

    await t('/settings：重复端点 ID 返回 400 并保留原端点列表', async () => {
      const prevWorkers = [{ id: 'keep-w', endpoint: 'http://127.0.0.1:8790/v1', model: 'm0', key: 'k', concurrency: 1 }];
      let r = await p1Post('/settings', { workers: prevWorkers });
      assert.equal(r.status, 200, JSON.stringify(r.body));

      r = await p1Post('/settings', {
        workers: [
          { id: 'dup-id', endpoint: 'http://127.0.0.1:8790/v1', model: 'm1', key: 'k1', concurrency: 1 },
          { id: 'dup-id', endpoint: 'http://127.0.0.1:8790/v1', model: 'm2', key: 'k2', concurrency: 1 },
        ],
      });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(r.body.error, /重复/);
      assert.equal(p1Store.getConfig('workers').length, 1);
      assert.equal(p1Store.getConfig('workers')[0].id, 'keep-w');
    });

    await t('401 自愈：翻译/术语/质检/工作区遇到 unauthorized 自动置仅凭据 authRequest', async () => {
      const bKey = 'web:syosetu/unauth401';
      p1Store.upsertBook({ key: bKey, kind: 'web', providerId: 'syosetu', novelId: 'unauth401', origin: MOCK, title: '401测试' });
      const err401 = () => Object.assign(new Error('HTTP 401 未授权'), { code: 'unauthorized' });
      const unauthMakeClient = () => ({
        getTranslateTask: async () => { throw err401(); },
        getNovel: async () => { throw err401(); },
        getGlossary: async () => { throw err401(); },
      });

      const schedStub = new LlmScheduler([], { log: quiet });
      const tp = new TranslationPipeline({ store: p1Store, engine, scheduler: schedStub, makeClient: unauthMakeClient, log: quiet });
      p1Store.setConfig('authRequest', null);
      await assert.rejects(() => tp.runBook(bKey, { options: { translatorId: 'gpt', level: 'normal' } }), /401/);
      assert.ok(p1Store.getConfig('authRequest') && p1Store.getConfig('authRequest').at > 0, 'TranslationPipeline 401 置 authRequest');
      assert.equal(p1Store.getConfig('authRequest').withWorkers, undefined, '只写凭据');

      // 旧记录里残留的 withWorkers 会被新的写入覆盖为空（端点池同步已停用）
      p1Store.setConfig('authRequest', { at: Date.now(), ua: 'ui', withWorkers: true });
      const gp = new GlossaryPipeline({ store: p1Store, engine, scheduler: schedStub, makeClient: unauthMakeClient, log: quiet });
      await assert.rejects(() => gp.runBook(bKey), /401/);
      assert.equal(p1Store.getConfig('authRequest').withWorkers, undefined, 'GlossaryPipeline 401 只写凭据');

      p1Store.setConfig('authRequest', null);
      const cp = new CheckPipeline({ store: p1Store, engine, makeClient: unauthMakeClient, log: quiet });
      await assert.rejects(() => cp.runBook(bKey), /401/);
      assert.equal(p1Store.getConfig('authRequest').withWorkers, undefined, 'CheckPipeline 401 只写凭据');
    });

    await t('Phase 2 生命周期：abortStaleRuns / abortAll / POST /shutdown / EADDRINUSE 抛错', async () => {
      const rRunning = p1Store.startRun('web:syosetu/unauth401', 'translate');
      const rDone = p1Store.startRun('web:syosetu/unauth401', 'check');
      p1Store.finishRun(rDone, 'done', { ok: true });
      const changed = p1Store.abortStaleRuns('crash-cleanup');
      assert.equal(changed, 1);
      const runs = p1Store.listRuns(10);
      assert.equal(runs.find((x) => x.id === rRunning).state, 'aborted');
      assert.equal(runs.find((x) => x.id === rRunning).stats.error, 'crash-cleanup');
      assert.equal(runs.find((x) => x.id === rDone).state, 'done');

      const aq = createJobQueue({
        resolveRunner: () => ({
          runBook: (_bk, { signal }) => new Promise((resolve, reject) => {
            if (signal.aborted) { reject(new Error('already aborted')); return; }
            signal.addEventListener('abort', () => reject(new Error('signal aborted')), { once: true });
          }),
        }),
        log: quiet,
      });
      const j1 = aq.enqueue({ bookKey: 'b1', job: 'translate' });
      const j2 = aq.enqueue({ bookKey: 'b2', job: 'check' });
      await new Promise((r) => setTimeout(r, 30));
      const ab = await aq.abortAll('unit-stop');
      await ab.currentDone;
      const d1 = await j1.done;
      const d2 = await j2.done;
      assert.equal(d1.state, 'aborted', JSON.stringify(d1));
      assert.equal(d2.state, 'aborted', JSON.stringify(d2));

      // 未传 onShutdown 的服务器（p1Srv）：POST /shutdown 返回 501
      const noCb = await p1Post('/shutdown', {});
      assert.equal(noCb.status, 501);

      // 带 onShutdown 的服务器：非回环 Origin → 403；本机/无 Origin → 200 并异步触发回调；同端口 EADDRINUSE → reject
      let shutdownReason = '';
      const shutSrv = await startServer({
        store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
        queue: aq, makeClient, engine, port: 7378, log: quiet,
        onShutdown: (why) => { shutdownReason = why; },
      });
      try {
        await assert.rejects(() => startServer({
          store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
          queue: aq, makeClient, engine, port: 7378, log: quiet,
        }), (e) => e && e.code === 'EADDRINUSE');

        const badOrigin = await fetch('http://127.0.0.1:7378/shutdown', {
          method: 'POST', headers: { Origin: 'https://n.novelia.cc' },
        });
        assert.equal(badOrigin.status, 403, '外站 Origin 禁止关闭本机 daemon');

        const okShut = await fetch('http://127.0.0.1:7378/shutdown', { method: 'POST' }).then((r) => r.json());
        assert.equal(okShut.ok, true);
        assert.equal(okShut.shuttingDown, true);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(shutdownReason, 'http');
      } finally {
        shutSrv.close();
      }
    });

    await t('Phase 3 痛点 1：调度器池轮转 / 子池白名单 / 429 零等待秒切 / usageKey 独立记账', async () => {
      const w1 = { id: 'p3-w1', model: 'm1', endpoint: 'http://127.0.0.1:8790/v1', key: 'k1', concurrency: 1 };
      const w2 = { id: 'p3-w2', model: 'm2', endpoint: 'http://127.0.0.1:8790/v1', key: 'k2', concurrency: 1 };
      const w3 = { id: 'p3-w3', model: 'm3', endpoint: 'http://127.0.0.1:8790/v1', key: 'k3', concurrency: 1 };
      const sc = new LlmScheduler({
        engine, log: quiet,
        options: { workers: [w1, w2, w3], maxInFlight: 3, transportRetries: 3, minRetryWaitMs: 5000 },
      });
      const seenWorkers = [];
      sc._request = async (worker) => {
        seenWorkers.push(worker.id);
        if (worker.id === 'p3-w1') {
          return { ok: false, status: 429, error: 'rate limit 429', retryAfterMs: 30000, workerId: worker.id };
        }
        return { ok: true, content: 'ok-' + worker.id, workerId: worker.id, usage: { promptTokens: 10, completionTokens: 5 } };
      };
      const t0 = Date.now();
      const res = await sc.call([{ role: 'user', content: 'hi' }], {
        workerId: '__pool__', workerIds: ['p3-w1', 'p3-w2'], usageKey: 'run:p3-1',
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.workerId, 'p3-w2');
      assert.deepEqual(seenWorkers, ['p3-w1', 'p3-w2'], '只能在子池 [w1, w2] 内轮转，绝不落到 w3');
      assert.ok(elapsed < 1000, '429 秒切备用不得睡眠 minRetryWaitMs(5s) 或 30s，耗时=' + elapsed);
      const u1 = sc.takeUsage('run:p3-1');
      assert.equal(u1.requests, 1);
      assert.equal(sc.takeUsage('p3-w2').requests, 0, 'usageKey 与固定 worker 桶不重复记账');
      assert.equal(sc.takeUsage('').requests, 0, '全局余量已归零');
    });

    await t('Phase 3 痛点 1：动态 N 通道配置 / 并发自动抬升 / add-lane 与 remove-lane', async () => {
      const wPool = [
        { id: 'c1', model: 'm1', endpoint: 'http://127.0.0.1:8790/v1', key: 'k1', concurrency: 1 },
        { id: 'c2', model: 'm2', endpoint: 'http://127.0.0.1:8790/v1', key: 'k2', concurrency: 1 },
        { id: 'c3', model: 'm3', endpoint: 'http://127.0.0.1:8790/v1', key: 'k3', concurrency: 1 },
      ];
      p1Store.setConfig('workers', wPool);
      p1Store.setConfig('workerOff', {});
      p1Store.setConfig('llm', { workerId: 'c1', maxInFlight: 1 });
      const p3Sched = new LlmScheduler({ engine, store: p1Store, log: quiet, options: { maxInFlight: 1, workers: wPool } });
      const p3Runner = new WorkspaceRunner({ store: p1Store, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
      const p3Srv = await startServer({
        store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: p3Sched,
        queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
        makeClient, engine, workspaceRunner: p3Runner, port: 7379, log: quiet,
      });
      const P3 = 'http://127.0.0.1:7379';
      const postP3 = (u, b) => fetch(P3 + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));
      try {
        // 1) 添加第 3 条通道
        let r = await postP3('/workspace/control', { action: 'add-lane' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.state.lanes.length, 3);

        // 2) 允许多个通道同时使用 __pool__，但固定同一单端点被拒
        r = await postP3('/workspace/config', {
          lanes: [
            { workerId: '__pool__', workerIds: ['c1', 'c2'] },
            { workerId: 'c2' },
            { workerId: 'c2' },
          ],
        });
        assert.equal(r.status, 400);
        assert.match(r.body.error, /不能与端点/);

        r = await postP3('/workspace/config', {
          lanes: [
            { workerId: '__pool__', workerIds: ['c1', 'c2'] },
            { workerId: '__pool__' },
            { workerId: 'c3' },
          ],
        });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.llmAdjusted, { from: 1, to: 3 }, '3 条活跃通道将 maxInFlight 1 → 3');
        assert.equal(p3Sched.options.maxInFlight, 3);

        // 3) maxInFlight=0（自动档）保持 0 不动
        await postP3('/settings', { llm: { maxInFlight: 0 } });
        r = await postP3('/workspace/config', { laneUpdate: { index: 1, workerId: 'c2' } });
        assert.equal(r.status, 200);
        assert.equal(r.body.llmAdjusted, undefined, 'maxInFlight=0 自动档不改写');
        assert.equal(p3Sched.options.maxInFlight, 0);

        // 4) 移除第 3 条通道；不能移除基础 0/1 通道
        r = await postP3('/workspace/control', { action: 'remove-lane', lane: 2 });
        assert.equal(r.status, 200);
        assert.equal(r.body.state.lanes.length, 2);
        const badRm = await postP3('/workspace/control', { action: 'remove-lane', lane: 0 });
        assert.equal(badRm.status, 409);
      } finally {
        p3Srv.close();
      }
    });

    await t('Phase 4 痛点 2：chapter_preview 有界 LRU（≤15 章 / ≤1MB）与 forgetBook 联动', async () => {
      p1Store.clearChapterPreviews();
      for (let i = 1; i <= 18; i += 1) {
        p1Store.upsertChapterPreview('web:lru/1', `c${i}`, {
          title: `章${i}`, state: 'translating', segmentsTotal: 2, segmentsDone: 1,
          segments: [{ index: 1, jp: [`jp-${i}`], zh: [`zh-${i}`] }],
          updatedAt: 1000 + i,
        });
      }
      const kept = p1Store.listChapterPreviews('web:lru/1');
      assert.equal(kept.length, 15, '全局最多保留 15 章');
      assert.equal(p1Store.getChapterPreview('web:lru/1', 'c1'), null, '最早的 c1 已淘汰');
      assert.ok(p1Store.getChapterPreview('web:lru/1', 'c18'), '最新的 c18 保留');

      p1Store.clearChapterPreviews();
      p1Store.upsertChapterPreview('web:lru/2', 'old', {
        segments: [{ index: 1, jp: ['a'.repeat(1500)], zh: ['b'.repeat(1500)] }],
        updatedAt: 2000,
      }, { maxChapters: 15, maxBytes: 4096 });
      p1Store.upsertChapterPreview('web:lru/2', 'new', {
        segments: [{ index: 1, jp: ['c'.repeat(1200)], zh: ['d'.repeat(1200)] }],
        updatedAt: 2001,
      }, { maxChapters: 15, maxBytes: 4096 });
      assert.equal(p1Store.getChapterPreview('web:lru/2', 'old'), null, '总字节超 4096 时优先淘汰旧章');
      assert.ok(p1Store.getChapterPreview('web:lru/2', 'new'));

      p1Store.upsertBook({ key: 'web:lru/forget', kind: 'web', providerId: 'mock', novelId: 'forget-1', origin: MOCK, title: 'f' });
      p1Store.upsertChapterPreview('web:lru/forget', 'c1', { segments: [{ index: 1, jp: ['x'], zh: ['y'] }] });
      assert.equal(p1Store.listChapterPreviews('web:lru/forget').length, 1);
      p1Store.forgetBook('web:lru/forget');
      assert.equal(p1Store.listChapterPreviews('web:lru/forget').length, 0, 'forgetBook 联动清空 chapter_preview');
      p1Store.clearChapterPreviews();
    });

    await t('Phase 4 痛点 2：工作区预览全链路（只读目录/双语预览+草稿/手工送审/非写入试译，零书锁零上传）', async () => {
      const { createReviewService } = await imp('review-service.mjs');
      const { TranslationPipeline } = await imp('translate-pipeline.mjs');
      const { acquireBookLock } = await imp('book-lock.mjs');
      const P4_BOOK = `mock-trans-p4-${RUN}`;
      const p4Key = `web:mock/${P4_BOOK}`;
      const p4Task = `web/mock/${P4_BOOK}?level=all&startIndex=0&endIndex=2`;
      p1Store.setConfig('origin', MOCK);
      const mockBook = { key: p4Key, kind: 'web', providerId: 'mock', novelId: P4_BOOK, origin: MOCK, title: '' };
      await makeClient(mockBook).uploadChapter(mockBook, 't1', {
        glossaryId: 'g-current',
        paragraphsZh: Array.from({ length: 6 }, (_, i) => `旧译第${i + 1}行`),
      }, 'gpt', '');
      p1Store.upsertChapterPreview(p4Key, 't2', {
        title: '第二章草稿', state: 'paused', segmentsTotal: 2, segmentsDone: 1,
        segments: [{ index: 1, jp: ['草稿原文1', '草稿原文2'], zh: ['草稿译文1', '草稿译文2'] }],
      });
      const lock = acquireBookLock({ store: p1Store, bookKey: p4Key, role: 'translate' });

      const wPool = [{ id: 'p4-w', model: 'm4', endpoint: `${MOCK}/v1`, key: 'k4', concurrency: 1 }];
      p1Store.setConfig('workers', wPool);
      p1Store.setConfig('workerOff', {});
      const p4Sched = new LlmScheduler({ engine, store: p1Store, log: quiet, options: { workers: wPool, maxInFlight: 2 } });
      p4Sched._request = async () => ({
        ok: true,
        content: '#1:试译行1\n#2:试译行2\n#3:试译行3\n#4:试译行4\n#5:试译行5\n#6:试译行6',
        workerId: 'p4-w',
        usage: { promptTokens: 9, completionTokens: 6 },
      });
      const p4Pipe = new TranslationPipeline({ store: p1Store, scheduler: p4Sched, makeClient, log: quiet });
      const p4Review = createReviewService({ store: p1Store, makeClient, log: quiet });
      const p4Runner = new WorkspaceRunner({ store: p1Store, pipeline: p4Pipe, log: quiet });
      p4Runner.setConfig({ lanes: [{ workerId: 'p4-w' }, { workerId: '' }] });
      const p4Srv = await startServer({
        store: p1Store, pipeline: p4Pipe, glossaryPipeline: null, scheduler: p4Sched,
        queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
        makeClient, engine, workspaceRunner: p4Runner, reviewService: p4Review, port: 7380, log: quiet,
      });
      const P4 = 'http://127.0.0.1:7380';
      const get4 = (u) => fetch(P4 + u).then(async (r) => ({ status: r.status, body: await r.json() }));
      const post4 = (u, b) => fetch(P4 + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));
      try {
        const chRes = await get4('/workspace/chapters?task=' + encodeURIComponent(p4Task));
        assert.equal(chRes.status, 200, JSON.stringify(chRes.body));
        assert.equal(chRes.body.bookKey, p4Key);
        assert.equal(chRes.body.chapters.length, 2, 'startIndex=0&endIndex=2 应切片成 2 章');
        assert.equal(chRes.body.chapters[1].draft.state, 'paused');

        const prevRes = await get4(`/workspace/chapter-preview?task=${encodeURIComponent(p4Task)}&chapterId=t1`);
        assert.equal(prevRes.status, 200, JSON.stringify(prevRes.body));
        assert.equal(prevRes.body.site.paragraphJp.length, 6);
        assert.equal(prevRes.body.site.paragraphZh[0], '旧译第1行');
        const draftRes = await get4(`/workspace/chapter-preview?task=${encodeURIComponent(p4Task)}&chapterId=t2&mode=draft`);
        assert.equal(draftRes.status, 200);
        assert.equal(draftRes.body.site, null, 'mode=draft 不发站点请求');
        assert.equal(draftRes.body.draft.segments[0].zh[1], '草稿译文2');

        const beforeStats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
        const propRes = await post4('/reviews/propose', {
          task: p4Task, chapterId: 't1', edits: [{ n: 1, text: '手工改写第1行' }], note: 'P4 预览送审',
        });
        assert.equal(propRes.status, 200, JSON.stringify(propRes.body));
        assert.equal(propRes.body.count, 1);
        const siteAfterProp = await makeClient(mockBook).getChapterTask(mockBook, 't1', 'gpt', '', { sync: false });
        assert.equal(siteAfterProp.oldParagraphZh[0], '旧译第1行', '送审绝不直接改写站点译文');
        const afterPrev = await get4(`/workspace/chapter-preview?task=${encodeURIComponent(p4Task)}&chapterId=t1&mode=draft`);
        assert.equal(afterPrev.body.pendingEdits.length, 1);
        assert.equal(afterPrev.body.pendingEdits[0].lineNo, 1);

        const dryRes = await post4('/workspace/chapter-dryrun', {
          task: p4Task, chapterId: 't1', maxSegments: 1,
        });
        assert.equal(dryRes.status, 200, JSON.stringify(dryRes.body));
        assert.equal(dryRes.body.testedSegments, 1);
        assert.equal(dryRes.body.segments[0].lines.length, 6);
        assert.equal(dryRes.body.segments[0].lines[0].dryZh, '试译行1');
        assert.equal(dryRes.body.segments[0].lines[0].oldZh, '旧译第1行');
        const runId = p1Store.startRun(p4Key, 'translate');
        p1Store.setProgress(p4Key, 't1', { state: 'done' });
        p1Store.finishRun(runId, 'done', {});
        const done = p1Store.getProgress(p4Key, 't1');
        const at = done.updateAt;
        p1Store.addWorkspaceJob({ task: p4Task, bookKey: p4Key, state: 'done', logs: [
          { at, scope: 'chapter', msg: '完成第 1/2 章', chapter: '第一章', segments: 3 },
          { at: at - 1, scope: 'chapter', msg: '完成第 2/2 章', chapter: '范围外' },
        ] });
        const url = '/progress?candidates=1&book=' + encodeURIComponent(p4Key);
        const candidates = await get4(`${url}&from=${at}&to=${at}`);
        assert.equal(candidates.status, 200);
        assert.deepEqual(candidates.body.runs.map(r => r.id), [runId]);
        assert.deepEqual(candidates.body.chapters, [{ chapterKey: 't1', updateAt: at }]);
        assert.deepEqual(candidates.body.logs, [{ at, chapter: '第一章', segments: 3 }]);
        assert.match(candidates.body.uncertainty, /复核/);
        assert.equal((await get4(url + '&from=2&to=1')).status, 400);
        assert.equal((await get4('/progress?candidates=1')).status, 400);
        p4Runner.setConfig({ segMaxLines: 2 });
        p4Sched._request = async () => ({ ok: true, content: '#1:尾段首行\n#2:尾段末行', workerId: 'p4-w' });
        const tailRes = await post4('/workspace/chapter-dryrun', { task: p4Task, chapterId: 't1', startSegment: 3, maxSegments: 2 });
        assert.equal(tailRes.status, 200, JSON.stringify(tailRes.body));
        assert.deepEqual(tailRes.body.segments.map(s => s.index), [3]);
        assert.deepEqual(tailRes.body.segments[0].lines.map(l => [l.lineNo, l.oldZh, l.dryZh]),
          [[5,'旧译第5行','尾段首行'],[6,'旧译第6行','尾段末行']]);
        assert.equal((await post4('/workspace/chapter-dryrun', { task: p4Task, chapterId: 't1', startSegment: 4 })).status, 400);
        assert.deepEqual(p1Store.getProgress(p4Key, 't1'), done);
        assert.equal(p1Store.segCount(p4Key), 0);
        const siteAfterDry = await makeClient(mockBook).getChapterTask(mockBook, 't1', 'gpt', '', { sync: false });
        assert.deepEqual(siteAfterDry.oldParagraphZh, siteAfterProp.oldParagraphZh, 'dryrun 绝不上传站点');
        const afterStats = await fetch(`${MOCK}/__stats`).then((r) => r.json());
        assert.deepEqual(afterStats.lastChapterUpload, beforeStats.lastChapterUpload, '站点最近上传记录保持不变');
      } finally {
        lock.release();
        p4Srv.close();
        p1Store.forgetBook(p4Key);
      }
    });

    await t('Phase 5 控制台后端契约：/workspace 默认仅活动任务带 logs / logs 模式 / compact / /workspace/logs 全量 / serve.port 校验 / regenerate approvalMode', async () => {
      const p5Task = `web/mock/p5-logs-${Date.now()}?level=all&startIndex=0&endIndex=1`;
      const p5Logs = Array.from({ length: 150 }, (_, i) => ({ at: 1700000000000 + i, level: 'info', scope: 'run', msg: `日志#${i + 1}` }));
      p1Store.addWorkspaceJob({ task: p5Task, description: 'p5 logs', bookKey: 'web:mock/p5-logs', state: 'done', logs: p5Logs });
      const recorded = [];
      const p5Loop = {
        registry: new Map(),
        options: {},
        running: () => false,
        skills: null,
        runTurn: async (sessionId, text, opts) => { recorded.push({ sessionId, text, opts }); return { ok: true, steps: 0 }; },
      };
      const p5Runner = new WorkspaceRunner({ store: p1Store, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
      const p5Srv = await startServer({
        store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
        queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
        makeClient, engine, workspaceRunner: p5Runner, agentLoop: p5Loop, port: 7381, log: quiet,
      });
      const P5 = 'http://127.0.0.1:7381';
      const get5 = (u) => fetch(P5 + u).then(async (r) => ({ status: r.status, body: await r.json() }));
      const post5 = (u, b) => fetch(P5 + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));
      let sid = '';
      try {
        // 1) serve.port 非法值 400（且不落库）
        for (const bad of [0, 70000, 'abc', 1.5]) {
          const r = await post5('/settings', { serve: { port: bad } });
          assert.equal(r.status, 400, `port=${bad}: ${JSON.stringify(r.body)}`);
          assert.match(r.body.error, /1–65535/);
        }
        // 2) /workspace 默认只给运行中通道的当前任务带日志：非活动行 logs=[] 但保留 logCount
        const rowsOf = (r) => (r.body.state && r.body.state.queue) || r.body.queue || [];
        const ws = await get5('/workspace');
        assert.equal(ws.status, 200, JSON.stringify(ws.body).slice(0, 200));
        const rows = rowsOf(ws);
        const row = rows.find((x) => x.task === p5Task);
        assert.ok(row, '队列里应有 p5 任务：' + JSON.stringify(Object.keys(ws.body)));
        assert.equal(row.logCount, 150);
        assert.deepEqual(row.logs, []);
        // 2b) logs=tail 兼容旧口径：所有行带最近 120 条
        const wsTail = await get5('/workspace?logs=tail');
        assert.equal(wsTail.status, 200);
        const tailRow = rowsOf(wsTail).find((x) => x.task === p5Task);
        assert.equal(tailRow.logCount, 150);
        assert.equal(tailRow.logs.length, 120);
        assert.equal(tailRow.logs[119].msg, '日志#150');
        // 2c) 运行中通道的当前任务默认带日志；logs=none 强制不带
        p5Runner.lanes[0].currentTask = p5Task;
        try {
          const wsActive = await get5('/workspace');
          const activeRow = rowsOf(wsActive).find((x) => x.task === p5Task);
          assert.equal(activeRow.logCount, 150);
          assert.equal(activeRow.logs.length, 120);
          assert.equal(activeRow.logs[119].msg, '日志#150');
          const wsNone = await get5('/workspace?logs=none');
          const noneRow = rowsOf(wsNone).find((x) => x.task === p5Task);
          assert.equal(noneRow.logCount, 150);
          assert.deepEqual(noneRow.logs, []);
        } finally {
          p5Runner.lanes[0].currentTask = '';
        }
        // 2d) compact=1 省略站点快照镜像与写回统计（控制台轮询用）
        const open = fs.openSync;
        let wsCompact, reads = 0;
        try {
          fs.openSync = (file, ...args) => {
            if (String(file).startsWith(p1Store.logDir + path.sep)) reads++;
            return open(file, ...args);
          };
          wsCompact = await get5('/workspace?logs=active&compact=1');
          assert.equal(reads, 0, '空闲轮询不打开任务日志文件');
        } finally { fs.openSync = open; }
        assert.equal(wsCompact.status, 200);
        assert.deepEqual(wsCompact.body.siteJobs, []);
        assert.deepEqual(wsCompact.body.siteRecords, []);
        assert.equal(wsCompact.body.snapshot, null);
        assert.deepEqual(wsCompact.body.ops, { pending: 0, inflight: 0, failed: 0, lastError: '' });
        assert.equal(wsCompact.body.tombstones, 0);
        assert.equal(wsCompact.body.lastImport, null);
        const compactRow = rowsOf(wsCompact).find((x) => x.task === p5Task);
        assert.equal(compactRow.logCount, 150);
        assert.deepEqual(compactRow.logs, []);
        assert.ok(wsCompact.body.stats && wsCompact.body.lanes && Array.isArray(wsCompact.body.queue));
        // 3) /workspace/logs 全量
        const full = await get5('/workspace/logs?task=' + encodeURIComponent(p5Task));
        assert.equal(full.status, 200, JSON.stringify(full.body).slice(0, 200));
        assert.equal(full.body.logCount, 150);
        assert.equal(full.body.logs.length, 150);
        assert.equal((await get5('/workspace/logs')).status, 400);
        assert.equal((await get5('/workspace/logs?task=nope')).status, 404);
        // 4) regenerate 透传 approvalMode
        sid = p1Store.createAgentSession({ bookKey: '', title: 'p5' });
        p1Store.appendAgentMessage({ sessionId: sid, role: 'user', content: '重跑这句' });
        const rg = await post5('/agent/message/regenerate', { session: sid, approvalMode: 'auto' });
        assert.equal(rg.status, 202, JSON.stringify(rg.body));
        for (let i = 0; i < 20 && recorded.length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0].text, '重跑这句');
        assert.equal(recorded[0].opts.approvalMode, 'auto');
        assert.equal(recorded[0].opts.appendUserMessage, false);
        const rg2 = await post5('/agent/message/regenerate', { session: sid, approvalMode: 'bogus' });
        assert.equal(rg2.status, 202);
        for (let i = 0; i < 20 && recorded.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
        assert.equal(recorded[1].opts.approvalMode, undefined);
      } finally {
        p5Srv.close();
        p1Store.deleteWorkspaceJob(p5Task);
        if (sid) p1Store.deleteAgentSession(sid);
      }
    });

    await t('评审回归：isAuthError 不把「第 401 行」当鉴权失败 / propose 失败不留孤儿书 / ping.workspaceRunning', async () => {
      assert.equal(isAuthError(new Error('第 401 行 newText 超过上限')), false);
      assert.equal(isAuthError(new Error('行号 n 必须是 1..401')), false);
      assert.equal(isAuthError(new Error('full 行数 401 与站点不一致')), false);
      assert.equal(isAuthError(new Error('HTTP 401')), true);
      assert.equal(isAuthError(new Error('请求失败：状态码 401')), true);
      assert.equal(isAuthError(new Error('Token不合法或者过期，请重新同步凭据')), true);
      assert.equal(isAuthError(Object.assign(new Error('x'), { code: 'unauthorized' })), true);
      assert.equal(isAuthError(Object.assign(new Error('x'), { code: 'forbidden' })), true);

      p1Store.setConfig('origin', MOCK);
      const orphanNovel = `p6-orphan-${Date.now()}`;
      const orphanKey = `web:mock/${orphanNovel}`;
      const { createReviewService: mkReviewSvc } = await imp('review-service.mjs');
      const rsvc = mkReviewSvc({ store: p1Store, makeClient, log: quiet });
      const rRunner = new WorkspaceRunner({ store: p1Store, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
      const rSrv = await startServer({
        store: p1Store, pipeline: null, glossaryPipeline: null, scheduler: null,
        queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
        makeClient, engine, workspaceRunner: rRunner, reviewService: rsvc, port: 7382, log: quiet,
      });
      const R = 'http://127.0.0.1:7382';
      try {
        const ping = await fetch(R + '/ping').then((r) => r.json());
        assert.equal(ping.workspaceRunning, false, '空闲时 workspaceRunning=false');
        assert.equal(p1Store.getBook(orphanKey), null);
        const res = await fetch(R + '/reviews/propose', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            task: `web/mock/${orphanNovel}?level=all&startIndex=0&endIndex=1`,
            chapterId: 'no-such-chapter', translator: 'gpt', edits: [{ n: 9999, text: 'x' }],
          }),
        });
        assert.notEqual(res.status, 200, '越界/读不到的提案必须失败');
        assert.equal(p1Store.getBook(orphanKey), null, '失败的提案不得在书库留下孤儿书');
        assert.equal(p1Store.listChapterEdits({ bookKey: orphanKey }).rows.length, 0);
      } finally {
        rSrv.close();
        p1Store.forgetBook(orphanKey);
      }
    });

    await t('模型目录与 Magpie 配置：POST /models/list / config.magpie 掩码回显与不覆写已存 key / copyKeyFrom', async () => {
      const p1Get = (u) => fetch(P1_URL + u).then(async (r) => ({ status: r.status, body: await r.json() }));
      try {
        // 1) POST /models/list：直传 endpoint + ?models=，含去重与排序
        const r1 = await p1Post('/models/list', { endpoint: `${MOCK}/v1?models=z-model,a-model,z-model`, key: 'k-direct' });
        assert.equal(r1.status, 200);
        assert.equal(r1.body.ok, true, JSON.stringify(r1.body));
        assert.deepEqual(r1.body.models.map((m) => m.id), ['a-model', 'z-model']);

        // 2) 非法 endpoint → 400；不可达端口 → 200 { ok: false }
        const rBad = await p1Post('/models/list', { endpoint: 'ftp://bad.local/v1' });
        assert.equal(rBad.status, 400);
        const rDead = await p1Post('/models/list', { endpoint: 'http://127.0.0.1:1/v1', timeoutMs: 2000 });
        assert.equal(rDead.status, 200);
        assert.equal(rDead.body.ok, false);
        assert.ok(rDead.body.error, '不可达端点应返回明确错误说明');

        // 3) config.magpie 保存非法地址 400；合法保存后 GET 仅返回掩码且留空不覆盖明文 key
        const mBad = await p1Post('/settings', { magpie: { endpoint: 'not-a-url' } });
        assert.equal(mBad.status, 400);
        const mSave = await p1Post('/settings', { magpie: { endpoint: `${MOCK}/v1?models=claude-sonnet-4-5,gpt-5`, key: 'mp-secret-9988', protocol: '' } });
        assert.equal(mSave.status, 200);
        const gs1 = await p1Get('/settings');
        assert.equal(gs1.body.settings.magpie.endpoint, `${MOCK}/v1?models=claude-sonnet-4-5,gpt-5`);
        assert.equal(gs1.body.settings.magpie.keySet, true);
        assert.ok(!String(gs1.body.settings.magpie.key).includes('9988'), 'Magpie key 不回显明文');
        assert.ok(String(gs1.body.settings.magpie.key).includes('…'), JSON.stringify(gs1.body.settings.magpie));

        // 留空或传掩码再保存，已存明文 key 不丢失
        await p1Post('/settings', { magpie: { endpoint: `${MOCK}/v1?models=gpt-5`, key: '' } });
        assert.equal(p1Store.getConfig('magpie').key, 'mp-secret-9988');

        // 4) useMagpieSavedKey 与 copyKeyFrom + workerOff + POST /models/list 按 id 继承 key
        const saveW = await p1Post('/settings', {
          workers: [
            { id: 'orig-w', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: 'sk-orig-7766', profile: { id: 'anthropic', values: {} } },
            { id: 'dup-w', model: 'mock-glossary-1', endpoint: `${MOCK}/v1`, key: '', copyKeyFrom: 'orig-w', profile: { id: 'anthropic', values: {} } },
            { id: 'magpie/gpt-5', model: 'gpt-5', endpoint: `${MOCK}/v1`, key: '', useMagpieKey: true, profile: { id: '', values: {} } },
          ],
          workerOff: { 'orig-w': false, 'dup-w': false, 'magpie/gpt-5': false },
        });
        assert.equal(saveW.status, 200);
        const storedWorkers = p1Store.getConfig('workers') || [];
        assert.equal(storedWorkers.find((w) => w.id === 'dup-w').key, 'sk-orig-7766');
        assert.equal(storedWorkers.find((w) => w.id === 'magpie/gpt-5').key, 'mp-secret-9988');

        const rById = await p1Post('/models/list', { id: 'orig-w' });
        assert.equal(rById.status, 200);
        assert.equal(rById.body.ok, true, JSON.stringify(rById.body));
        assert.equal(rById.body.protocol, 'anthropic-messages');
        assert.match(rById.body.url, /\/v1\/models$/);
      } finally {
        p1Store.setConfig('magpie', null);
        p1Store.setConfig('workers', []);
        p1Store.setConfig('workerOff', {});
      }
    });
  } finally {
    p1Srv.close();
    p1Store.close();
  }
}

console.log('== 模型扩展设置 / 多 Key 轮询 / 单模型限流 / OAuth & ACP 控制面 ==');
{
  const httpMod = await import('node:http');
  const { createChatGptOAuth } = await imp('chatgpt-oauth.mjs');
  const mDb = path.join(TEST_ROOT, 'model-ext.db');
  const mKey = path.join(TEST_ROOT, 'model-ext.key');

  const mStore = new Store(mDb);
  const authHeadersSeen = [];
  const bodiesSeen = [];
  const callTimestamps = [];
  let inFlightNow = 0;
  let maxInFlightSeen = 0;
  let slowMs = 0;

  const capSrv = httpMod.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/v1beta/models' && req.method === 'GET') {
      authHeadersSeen.push({ path: req.url, xGoog: req.headers['x-goog-api-key'] || '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      inFlightNow += 1;
      maxInFlightSeen = Math.max(maxInFlightSeen, inFlightNow);
      callTimestamps.push(Date.now());
      authHeadersSeen.push({ path: req.url, auth: req.headers.authorization || '' });
      try { bodiesSeen.push(JSON.parse(bodyText || '{}')); } catch { bodiesSeen.push({}); }
      if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
      inFlightNow -= 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => capSrv.listen(0, '127.0.0.1', resolve));
  const capBase = `http://127.0.0.1:${capSrv.address().port}`;

  const oauthSvc = createChatGptOAuth({ store: mStore, keyPath: mKey, log: quiet });
  let acpCheckCalls = 0;
  const fakeAcpSvc = {
    snapshot: () => ({ status: 'connected', revision: 1, error: '' }),
    checkStatus: async () => { acpCheckCalls += 1; return { status: 'connected', revision: 2, error: '' }; },
    listModels: async () => [{ id: 'gemini-3-flash', name: 'Gemini 3 Flash', ownedBy: 'antigravity-acp' }],
    complete: async () => ({ content: 'acp-ok', reasoning: '', toolCalls: [], finishReason: 'end_turn', truncated: false, usage: null }),
    dispose: async () => {},
  };

  const mSched = new LlmScheduler({ engine, store: mStore, log: quiet, chatgptOAuth: oauthSvc, acpService: fakeAcpSvc, options: { maxInFlight: 8 } });
  const mAgSched = new LlmScheduler({ engine, store: mStore, log: quiet, chatgptOAuth: oauthSvc, acpService: fakeAcpSvc, options: { maxInFlight: 8, isAgent: true } });
  const mRunner = new WorkspaceRunner({ store: mStore, pipeline: { async runBook() { return { stats: {} }; } }, log: quiet });
  const mSrv = await startServer({
    store: mStore,
    pipeline: null,
    glossaryPipeline: null,
    scheduler: mSched,
    agentScheduler: mAgSched,
    queue: createJobQueue({ resolveRunner: () => null, log: quiet }),
    makeClient,
    engine,
    workspaceRunner: mRunner,
    chatgptOAuth: oauthSvc,
    acpService: fakeAcpSvc,
    port: 7384,
    log: quiet,
  });
  const M_URL = 'http://127.0.0.1:7384';
  const mGet = (u) => fetch(M_URL + u).then(async (r) => ({ status: r.status, body: await r.json() }));
  const mPost = (u, b = {}) => fetch(M_URL + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));

  try {
    await t('模型设置与直测在派发前拒绝错配，拒绝时不更新其它配置', async () => {
      const before = (await mGet('/settings')).body.settings;
      for (const [w, field] of [
        [{ profile: { id: 'openai-responses' }, endpoint: capBase, authType: 'oauth' }, '官方端点'],
        [{ profile: { id: 'google-native', values: { thinking_budget: 0 } }, model: 'gemini-2.5-pro', endpoint: capBase }, 'thinkingBudget'],
        [{ profile: { id: 'openai' }, endpoint: 'https://api.openai.com/v1', model: 'gpt-5-mini', generation: { topPEnable: true, topP: 0.2 } }, 'top_p'],
      ]) {
        const r = await mPost('/settings', { workers: [w], llm: { rpm: 456 } });
        assert.equal(r.status, 400);
        assert.ok(r.body.error.includes(field), r.body.error);
        const probe = await mPost('/workspace/test-worker', { worker: w });
        assert.ok(!probe.body.ok && probe.body.error.includes(field), probe.body.error);
      }
      const after = (await mGet('/settings')).body.settings;
      assert.deepEqual(after.workers, before.workers);
      assert.equal(after.llm.rpm, before.llm.rpm);
      assert.equal((await mPost('/models/list', { authType: 'oauth', endpoint: capBase, profileId: 'openai-responses' })).status, 400);
    });
    await t('GET /settings 与 /workspace 保留 w.agent 配置并分离 agentStats（不冲突）', async () => {
      const save = await mPost('/settings', {
        workers: [{
          id: 'ag-win',
          model: 'mock-glossary-1',
          endpoint: `${capBase}/v1`,
          key: 'sk-1\nsk-2',
          concurrency: 4,
          profile: { id: 'openai', values: {} },
          presetId: 'preset-openai',
          threshold: { inputTokenLimit: 1000, outputTokenLimit: 640, concurrencyLimit: 1, rpmLimit: 0 },
          agent: { contextWindow: 128000, maxOutputTokens: 8192 },
        }],
        workerOff: {},
      });
      assert.equal(save.status, 200);
      await mAgSched.call([{ role: 'user', content: 'ping' }], { workerId: 'ag-win' });
      const gs = await mGet('/settings');
      assert.equal(gs.body.settings.builtinPresets.length, 11);
      assert.ok(gs.body.settings.chatgptAuth && gs.body.settings.acpAuth);
      const wSet = gs.body.settings.workers.find((w) => w.id === 'ag-win');
      assert.deepEqual(wSet.agent, { contextWindow: 128000, maxOutputTokens: 8192 });
      assert.equal(wSet.agentStats.requests, 1);

      const ws = await mGet('/workspace');
      const wWs = ws.body.pool.find((w) => w.id === 'ag-win');
      assert.deepEqual(wWs.agent, { contextWindow: 128000, maxOutputTokens: 8192 });
      assert.equal(wWs.agentStats.requests, 1);
    });

    await t('ChatGPT OAuth 与 ACP 状态/登录/取消/注销/探测接口', async () => {
      const s0 = await mGet('/auth/chatgpt/status');
      assert.equal(s0.status, 200);
      assert.equal(s0.body.auth.connected, false);
      const lg = await mPost('/auth/chatgpt/login');
      assert.equal(lg.status, 200);
      assert.ok(String(lg.body.authorizeUrl).includes('code_challenge_method=S256'));
      const cn = await mPost('/auth/chatgpt/cancel');
      assert.equal(cn.body.auth.status, 'idle');
      const lo = await mPost('/auth/chatgpt/logout');
      assert.equal(lo.body.auth.connected, false);

      const as0 = await mGet('/auth/acp/status');
      assert.equal(as0.body.auth.status, 'connected');
      const ac = await mPost('/auth/acp/check', { force: true });
      assert.equal(ac.status, 200);
      assert.equal(acpCheckCalls, 1);
      assert.equal(ac.body.auth.revision, 2);
    });

    await t('POST /settings/reset-preset 重置内置预设并保留用户 API Key', async () => {
      await mPost('/settings', {
        workers: [{
          id: '我的DS',
          model: 'wrong-m',
          endpoint: `${capBase}/v1`,
          key: 'sk-keep-me',
          presetId: 'preset-deepseek',
          profile: { id: '', values: {} },
          threshold: { rpmLimit: 55 },
        }],
      });
      const r = await mPost('/settings/reset-preset', { id: '我的DS' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.worker.model, 'deepseek-chat');
      assert.equal(r.body.worker.endpoint, 'https://api.deepseek.com');
      assert.equal(r.body.worker.threshold.rpmLimit, 0);
      const stored = mStore.getConfig('workers').find((w) => w.id === '我的DS');
      assert.equal(stored.key, 'sk-keep-me');
    });

    await t('POST /models/list 多行 Key 取首行且 google-native 走 x-goog-api-key', async () => {
      await mPost('/settings', {
        workers: [{
          id: 'gem-nat',
          model: 'gemini-2.5-flash',
          endpoint: `${capBase}/v1beta`,
          key: 'gk-alpha\ngk-beta',
          profile: { id: 'google-native', values: {} },
        }],
      });
      authHeadersSeen.length = 0;
      const r = await mPost('/models/list', { id: 'gem-nat' });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true, JSON.stringify(r.body));
      assert.deepEqual(r.body.models.map((m) => m.id), ['gemini-2.5-flash']);
      assert.equal(authHeadersSeen[0].xGoog, 'gk-alpha');
    });

    await t('调度器：多行 Key 轮询、单模型 concurrencyLimit/rpmLimit/outputTokenLimit/inputTokenLimit 生效', async () => {
      authHeadersSeen.length = 0;
      bodiesSeen.length = 0;
      callTimestamps.length = 0;
      inFlightNow = 0;
      maxInFlightSeen = 0;
      slowMs = 80;

      const sch = new LlmScheduler({
        engine,
        store: mStore,
        log: quiet,
        options: {
          maxInFlight: 8,
          strictPrompt: true,
          workers: [{
            id: 'multi-k',
            model: 'm1',
            endpoint: `${capBase}/v1`,
            key: 'sk-first\nsk-second',
            concurrency: 10,
            threshold: { inputTokenLimit: 50, outputTokenLimit: 640, concurrencyLimit: 1, rpmLimit: 400 },
          }],
        },
      });
      const rAll = await Promise.all([
        sch.call([{ role: 'user', content: 'one' }], { workerId: 'multi-k' }),
        sch.call([{ role: 'user', content: 'two' }], { workerId: 'multi-k' }),
        sch.call([{ role: 'user', content: 'three' }], { workerId: 'multi-k' }),
      ]);
      assert.ok(rAll.every((x) => x.ok), JSON.stringify(rAll));
      assert.equal(maxInFlightSeen, 1, 'concurrencyLimit=1 应强制串行');
      assert.deepEqual(authHeadersSeen.map((h) => h.auth), ['Bearer sk-first', 'Bearer sk-second', 'Bearer sk-first']);
      assert.ok(bodiesSeen.every((b) => b.max_tokens === 640), JSON.stringify(bodiesSeen));
      // rpmLimit=400 -> 每请求间隔至少 ~150ms；3 次请求首尾至少 >= 250ms
      assert.ok(callTimestamps[2] - callTimestamps[0] >= 250, JSON.stringify(callTimestamps));

      const over = await sch.call([{ role: 'user', content: '一二三四五六七八九十'.repeat(6) }], { workerId: 'multi-k' });
      assert.equal(over.ok, false);
      assert.match(over.error, /prompt-too-long/);
    });
  } finally {
    slowMs = 0;
    await oauthSvc.dispose();
    await fakeAcpSvc.dispose();
    mSrv.close();
    capSrv.close();
    capSrv.closeAllConnections?.();
    mStore.close();
  }
}

console.log(`\n通过 ${pass}，失败 ${fail}`);
store.close();
fs.rmSync(TEST_ROOT, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
