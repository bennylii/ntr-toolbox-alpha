// node daemon/review-batch-test.mjs。--ui 在 7397 提供内存站点与假模型，用于控制台点击测试。
import assert from 'node:assert/strict';
import { Store } from './store.mjs';
import { createAgentLoop } from './agent-loop.mjs';
import { createAgentEvents } from './agent-events.mjs';
import { createSkillCatalog } from './agent-skills.mjs';
import { createReadTools } from './agent-tools-read.mjs';
import { createWriteTools } from './agent-tools-write.mjs';
import { createReviewService } from './review-service.mjs';
import { createJobQueue } from './job-queue.mjs';
import { planReview } from './review-batch.mjs';
import { TranslationPipeline } from './translate-pipeline.mjs';
import { GlossaryPipeline } from './glossary-pipeline.mjs';
import { loadEngine } from './engine.mjs';

const log = { log() {}, error() {}, warn() {} };
const engine = await loadEngine();
const book = { key: 'web:syosetu/autotest', kind: 'web', providerId: 'syosetu', novelId: 'autotest', title: '审校测试书', origin: 'http://127.0.0.1:7397' };
const chapters = ['a', 'b', 'c'].map(chapterId => ({ chapterId, volumeId: '', titleJp: '第 ' + chapterId + ' 章' }));
const payload = { book: book.key, chapters: [chapters[0]], actions: ['apply'] };
const call = (name, args) => ({ ok: true, toolCalls: [{ id: 't', name, args, argsRaw: JSON.stringify(args) }], usage: { requests: 1 } });
const newText = '爱丽丝正在读魔导书。';
const source = () => ({ paragraphJp: ['アリスが魔導書を読む。', '風が吹いた。', ''], oldParagraphZh: ['爱丽丝读书。', '起风了。', ''],
  glossary: { アリス: '爱丽丝', ローズ: '罗丝' }, glossaryId: 'g1', oldGlossaryId: 'g1' });

function fixture() {
  const store = new Store(':memory:');
  store.upsertBook(book);
  const site = { a: source(), b: source(), c: source() };
  const uploads = [], calls = [], jobs = [];
  const client = {
    async getChapterCatalog() { return { chapters }; },
    async getNovel() { return { title: book.title, glossary: site.a.glossary }; },
    async getTranslateTasks() { return [{ volumeId: '', glossaryUuid: 'g1', toc: chapters }]; },
    async getChapterTask(b, id, translator, volume, opts) {
      assert.equal(b.key, book.key); assert.equal(translator, 'gpt'); assert.equal(volume, ''); assert.equal(opts.sync, false);
      return structuredClone(site[id]);
    },
    async uploadChapter(b, id, data, translator, volume) {
      assert.equal(b.key, book.key); assert.equal(translator, 'gpt'); assert.equal(volume, '');
      uploads.push(id); site[id].oldParagraphZh = data.paragraphsZh.slice(); site[id].oldGlossaryId = data.glossaryId;
    },
  };
  const makeClient = () => client;
  const review = createReviewService({ store, makeClient, log });
  const hooks = {};
  const chat = async ({ messages, tools, signal }) => {
    if (tools.length !== 1) return hooks.parent(messages);
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    const name = tools[0].function.name;
    const input = JSON.parse(messages[1].content);
    const item = { name, input, signal, final: messages[0].content.includes('中文读者') };
    calls.push(item);
    const override = await hooks.model?.(item);
    if (override) return override;
    return call(name, { results: input.targets.map(r => name === 'submit_edits'
      ? (r.n === 1 ? { n: 1, text: newText, reason: '补出魔导书' } : { n: r.n })
      : { id: r.id, approve: true, reason: '原文确指魔导书' }) });
  };
  const scheduler = { call: async () => ({ ok: true, content: '#1:爱丽丝在读魔导书。\n#2:起风了。' }), takeUsage: () => ({ requests: 0 }) };
  const pipeline = new TranslationPipeline({ store, makeClient, scheduler, log });
  const queue = createJobQueue({ resolveRunner: job => job === 'translate' ? pipeline : hooks.glossary, log });
  const deps = { makeClient, review, engine, skills: createSkillCatalog({ roots: [], log }), enqueue: job => { jobs.push(job); return queue.enqueue(job); } };
  const tools = [...createReadTools({ store, engine, makeClient, log }), ...createWriteTools()];
  const agentLoop = createAgentLoop({ store, chat, tools, log, options: { deps } });
  const sid = store.createAgentSession({ bookKey: book.key, title: '测试' });
  const run = (args = payload) => agentLoop.runTurn(sid, '审校', { reviewPlan: { ...planReview(args, store), applyReviewed: review.apply } });
  const propose = (edits = [{ n: 1, text: newText }]) => review.propose({ book: book.key, chapterId: 'a', edits });
  const events = () => store.reviewEvents(sid);
  return { store, site, client, makeClient, review, uploads, calls, hooks, deps, agentLoop, sid, jobs, run, events, propose, queue, pipeline, scheduler };
}

if (process.argv.includes('--ui')) {
  const { startServer } = await import('./server.mjs');
  const f = fixture();
  await f.propose([{ n: 1, text: newText }, { n: 2, text: '一阵风吹来。' }]);
  f.hooks.parent = messages => messages.at(-1).role === 'tool' ? { ok: true, content: '审校完成' } : call('delegate_review', payload);
  f.hooks.model = async ({ input, signal }) => {
    if (input.chapter.chapterId === 'c') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  };
  await startServer({ ...f, scheduler: null, engine, agentEvents: createAgentEvents(), reviewService: f.review, port: 7397, log });
  console.log('http://127.0.0.1:7397/ui#review · 选 c 章可测试停止');
} else {
  let pass = 0;
  const test = async (name, fn) => {
    const f = fixture();
    try { await fn(f); pass++; console.log('  ok  ' + name); }
    catch (e) { console.error('FAIL ' + name, e, f.events().at(-1)); process.exitCode = 1; }
    finally { f.store.close(); }
  };

  await test('按目录串行逐句起草、双复核、单章合并上传，子 Agent 上下文独立', async f => {
    const r = await f.run({ ...payload, chapters: [chapters[1], chapters[0]] });
    assert.equal(r.ok, true);
    assert.deepEqual(f.uploads, ['a', 'b']);
    assert.deepEqual(f.calls.map(c => c.name), ['submit_edits', 'judge_edits', 'judge_edits', 'submit_edits', 'judge_edits', 'judge_edits']);
    assert.deepEqual(f.calls[0].input.glossary, [['アリス', '爱丽丝']]);
    assert.deepEqual(f.calls[0].input.targets, [{ n: 1 }, { n: 2 }]);
    assert.deepEqual(f.calls[2].input, f.calls[1].input);
    assert.equal(f.site.a.oldParagraphZh[0], newText);
    assert.equal(f.events().at(-1).stats.applied, 2);
    assert.equal(f.store.agentSessionUsage(f.sid).requests, 6);
    assert.equal(f.store.getPendingAgentDecision(f.sid), null);
  });
  await test('空目录指出实际站点与目标章节，保留选中提案', async f => {
    const { ids } = await f.propose();
    f.client.getChapterCatalog = async () => ({ chapters: [] });
    const r = await f.run({ book: book.key, ids, actions: ['apply'] });
    assert.equal(r.ok, false);
    const end = f.events().at(-1);
    assert.ok(end.text.includes(book.origin));
    assert.match(end.text, /目录为空.*章节 a/);
    assert.equal(f.store.getChapterEdit(ids[0]).state, 'pending');
    assert.equal(f.calls.length + f.jobs.length + f.uploads.length, 0);
  });
  await test('目录中缺失与重复同时出现时分别列出章节，执行任何操作前中断', async f => {
    f.client.getChapterCatalog = async () => ({ chapters: [chapters[0], chapters[0], chapters[2]] });
    const r = await f.run({ ...payload, chapters, actions: ['run_glossary', 'apply'] });
    assert.equal(r.ok, false);
    assert.ok(r.content.includes(book.origin));
    assert.match(r.content, /缺失章节 b/);
    assert.match(r.content, /重复章节 a/);
    assert.equal(f.calls.length + f.jobs.length + f.uploads.length, 0);
  });
  await test('对话工具只批一次，普通自动批准不会扩大批次授权，拒绝后不执行', async f => {
    f.hooks.parent = messages => messages.at(-1).role === 'tool' ? { ok: true, content: '完成' } : call('delegate_review', payload);
    const decisions = [];
    for (const status of ['rejected', 'allowed']) {
      const result = await f.agentLoop.runTurn(f.sid, '自动审校', { approvalMode: 'auto', onEvent: e => {
        if (e.type === 'decision') { decisions.push(e.preview); f.agentLoop.resolveDecision(e.decisionId, status, null, f.review.apply); }
      } });
      assert.equal(result.ok, status === 'allowed');
      if (status === 'rejected') assert.equal(result.error, 'approval_denied');
      assert.equal(f.uploads.length, status === 'allowed' ? 1 : 0);
    }
    assert.equal(decisions.length, 2);
    assert.match(decisions[1].summary, /自动批准/);
  });
  await test('普通批准或 JSON 里的标志不能替代审校页提交，未授权时整批不运行', async f => {
    f.hooks.parent = () => call('delegate_review', { ...payload, actions: ['apply', 'run_glossary'], applyReviewed: true });
    const result = await f.agentLoop.runTurn(f.sid, '审校', { onEvent: e => {
      if (e.type === 'decision') f.agentLoop.resolveDecision(e.decisionId, 'allowed', { via: 'review', applyReviewed: true });
    } });
    assert.equal(result.ok, false);
    assert.equal(f.calls.length + f.jobs.length + f.uploads.length, 0);
  });
  await test('批次确认超时自动拒绝，事后确认不能触发任何操作', async f => {
    f.agentLoop.session.options.decisionTimeoutMs = 1000;
    f.hooks.parent = () => call('delegate_review', payload);
    let decisionId;
    const r = await f.agentLoop.runTurn(f.sid, '开始', { approvalMode: 'auto', onEvent: e => {
      if (e.type === 'decision') decisionId = e.decisionId;
    } });
    assert.equal(r.error, 'approval_denied');
    assert.equal(f.store.getAgentDecision(decisionId).resolution.reason, 'timeout');
    assert.equal(f.agentLoop.resolveDecision(decisionId, 'allowed', null, f.review.apply), false);
    assert.equal(f.calls.length + f.jobs.length + f.uploads.length, 0);
  });
  await test('拒绝批次后，后续并列工具不能继续写入或继承授权', async f => {
    f.hooks.parent = () => ({ ok: true, toolCalls: [call('delegate_review', payload).toolCalls[0],
      { id: 't2', name: 'run_translate', args: { book: book.key } }] });
    const out = await f.agentLoop.runTurn(f.sid, '审校', { approvalMode: 'auto', onEvent: e => {
      if (e.type === 'decision') f.agentLoop.resolveDecision(e.decisionId, 'rejected');
    } });
    assert.equal(out.error, 'approval_denied');
    assert.equal(f.jobs.length, 0);
    assert.deepEqual(f.store.listAgentMessages(f.sid).filter(m => m.role === 'tool').map(m => JSON.parse(m.content).error), ['approval_denied', 'skipped']);
  });
  await test('同会话复用调用 ID 的两个批次各自保存进度、判断与用量', async f => {
    for (const chapter of chapters.slice(0, 2)) {
      f.hooks.parent = messages => messages.at(-1).role === 'tool' ? { ok: true, content: '完成' } : call('delegate_review', { ...payload, chapters: [chapter] });
      const r = await f.agentLoop.runTurn(f.sid, '审校', { onEvent: e => {
        if (e.type === 'decision') f.agentLoop.resolveDecision(e.decisionId, 'allowed', null, f.review.apply);
      } });
      assert.ok(r.ok);
    }
    const messages = f.store.listAgentMessages(f.sid);
    const calls = messages.flatMap(m => m.toolCalls || []);
    assert.equal(calls.length, 2); assert.equal(calls[0].id, calls[1].id);
    assert.notEqual(calls[0].batchId, calls[1].batchId);
    const receipts = messages.filter(m => m.role === 'tool');
    calls.forEach(({ batchId }, i) => {
      const log = f.store.reviewEvents(f.sid, 0, batchId);
      assert.equal(log.filter(e => e.phase === 'start').length, 1);
      assert.equal(log.at(-1).stats.completed, 1); assert.equal(log.at(-1).usage.requests, 3);
      assert.ok(log.every(e => e.batchId === batchId));
      const { result } = JSON.parse(receipts[i].content);
      assert.equal(result.batchId, batchId); assert.equal(result.chapters, undefined);
    });
  });
  await test('停止时保留前一章实际进度，释放同书批次', async f => {
    f.hooks.model = ({ input }) => { if (input.chapter.chapterId === 'b') f.agentLoop.stop(f.sid); };
    const stopped = await f.run({ ...payload, chapters });
    assert.equal(stopped.error, 'aborted'); assert.match(stopped.content, /已停止 1\/3 章.*已应用 1 条/);
    const last = f.events().at(-1);
    assert.equal(last.stats.aborted, true); assert.equal(last.stats.error, '');
    assert.equal(last.text, stopped.content); assert.deepEqual(f.uploads, ['a']);
    assert.equal(JSON.parse(f.store.listAgentMessages(f.sid).at(-2).content).error, 'aborted');
    delete f.hooks.model;
    assert.ok((await f.run({ ...payload, chapters: [chapters[1]] })).ok);
  });
  await test('仅复核指定提案，终审否决或未命中术语时留在待审', async f => {
    const { ids } = await f.propose([{ n: 1, text: '她正在看书。' }, { n: 2, text: '风起。' }]);
    f.hooks.model = ({ name, final }) => final && call(name, { results: ids.map((id, i) => ({ id, approve: !i, reason: '独立判断' })) });
    const r = await f.run({ book: book.key, ids, actions: ['apply'] });
    assert.equal(r.ok, true); assert.equal(f.calls.length, 2);
    assert.equal(f.uploads.length, 0); assert.equal(f.review.summary().pending, 2);
    assert.equal(f.events().at(-1).stats.held, 2);
  });
  await test('只生成本地提案，复核通过也不上传', async f => {
    await f.run({ ...payload, actions: [] });
    assert.equal(f.review.summary().pending, 1); assert.equal(f.uploads.length, 0);
  });
  for (const mode of ['无改动', '仅提案', '已应用']) await test(`批次${mode}时仅允许重读实际变化的章节和审校列表`, async f => {
    f.site.b.oldParagraphZh[0] = newText;
    if (mode === '无改动') f.site.a.oldParagraphZh[0] = newText;
    const reads = ['a', 'b'].map(chapterId => call('read_chapter', { book: book.key, chapterId }));
    reads.push(call('list_reviews', { book: book.key }));
    const batch = call('delegate_review', { ...payload, chapters: chapters.slice(0, 2), actions: mode === '仅提案' ? [] : ['apply'] });
    const script = [...reads, batch, ...reads, { ok: true, content: '完成' }];
    f.hooks.parent = () => script.shift();
    const turn = await f.agentLoop.runTurn(f.sid, '审校', { onEvent: e => {
      if (e.type === 'decision') f.agentLoop.resolveDecision(e.decisionId, 'allowed', null, f.review.apply);
    } });
    assert.ok(turn.ok, turn.error);
    const replies = f.store.listAgentMessages(f.sid).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    assert.ok(replies.slice(0, 4).every(r => r.ok));
    assert.deepEqual(replies.slice(4).map(r => r.error || 'ok'), [
      mode === '已应用' ? 'ok' : 'repeated_tool_call', 'repeated_tool_call', mode === '无改动' ? 'repeated_tool_call' : 'ok',
    ]);
    if (mode === '已应用') assert.equal(replies[4].result.paragraphs[0].zh, newText);
  });
  await test('授权拒绝跨书、跨卷、越权工具与选中行附带全章写入', async f => {
    const { ids } = await f.propose();
    assert.throws(() => planReview(payload, f.store, 'web:mock/other'));
    assert.throws(() => planReview({ ...payload, chapters: [{ chapterId: 'a', volumeId: 'v2' }] }, f.store));
    assert.throws(() => planReview({ ...payload, actions: ['workspace_apply'] }, f.store));
    assert.throws(() => planReview({ book: book.key, ids, actions: ['run_glossary'] }, f.store));
    assert.equal((await f.run({ ...payload, chapters: [{ chapterId: 'fake' }], actions: ['run_glossary'] })).ok, false);
    assert.equal(f.jobs.length, 0);
  });
  for (const [name, result] of [
    ['越权调用', call('run_translate', payload)], ['漏项', call('submit_edits', { results: [{ n: 1 }] })],
    ['越界', call('submit_edits', { results: [{ n: 1 }, { n: 3 }] })], ['重复', call('submit_edits', { results: [{ n: 1 }, { n: 1 }] })],
    ['多行', call('submit_edits', { results: [{ n: 1, text: '一\n二', reason: 'x' }, { n: 2 }] })],
    ['截断但 JSON 完整', { ...call('submit_edits', { results: [{ n: 1 }, { n: 2 }] }), truncated: true }],
    ['未正常结束', { ...call('submit_edits', { results: [{ n: 1 }, { n: 2 }] }), finishReason: 'length' }],
  ]) await test(`子 Agent ${name}时停止且不写入`, async f => {
    f.hooks.model = () => result;
    assert.equal((await f.run()).ok, false); assert.equal(f.uploads.length, 0); assert.equal(f.review.summary().pending, 0);
  });
  await test('长章分窗逐行覆盖，窗口交界有上下文，合并后只上传一次', async f => {
    f.site.a.paragraphJp = Array(73).fill('アリスが魔導書を読む。');
    f.site.a.oldParagraphZh = Array(73).fill('爱丽丝读书。');
    await f.run();
    const windows = f.calls.filter(c => c.name === 'submit_edits');
    assert.deepEqual(windows.flatMap(w => w.input.targets.map(t => t.n)), Array.from({ length: 73 }, (_, i) => i + 1));
    assert.ok(windows[1].input.context[0].n < 33); assert.deepEqual(f.uploads, ['a']);
  });
  await test('端点输出预算不足时缩窗，单项输入预算不足时停止，保留上下文', async f => {
    f.deps.getActiveWorker = () => ({ agent: { maxOutputTokens: 120 } });
    assert.ok((await f.run()).ok);
    assert.deepEqual(f.calls.filter(c => c.name === 'submit_edits').map(c => c.input.targets), [[{ n: 1 }], [{ n: 2 }]]);
    f.deps.getActiveWorker = () => ({ threshold: { inputTokenLimit: 50 } });
    const r = await f.run({ ...payload, chapters: [chapters[1]] });
    assert.equal(r.ok, false); assert.match(r.content, /超出端点预算/); assert.deepEqual(f.uploads, ['a']);
  });
  for (const custom of [false, true]) await test(`按${custom ? '自定义请求体' : '调度器默认'}的输出上限缩窗`, async f => {
    f.deps.getAgentLimits = () => ({ defaultOutput: custom ? 2048 : 120 });
    f.deps.getActiveWorker = () => ({ id: 'test', endpoint: 'http://localhost',
      request: { extraBodyEnable: custom, extraBody: { max_tokens: 120 } } });
    const r = await f.run();
    assert.ok(r.ok, r.content);
    assert.deepEqual(f.calls.filter(c => c.name === 'submit_edits').map(c => c.input.targets), [[{ n: 1 }], [{ n: 2 }]]);
    assert.deepEqual(f.uploads, ['a']);
  });
  await test('模型端点 401 不触发站点凭据同步', async f => {
    f.hooks.model = () => ({ ok: false, error: 'HTTP 401 Unauthorized' });
    assert.equal((await f.run()).error, 'review_model');
    assert.ok(!f.store.getConfig('authRequest'));
  });
  for (const [what, alter] of [
    ['原文', f => { f.site.a.paragraphJp[0] += '…'; }], ['旧译', f => { f.site.a.oldParagraphZh[0] += '…'; }],
    ['相邻行', f => { f.site.a.oldParagraphZh[1] += '…'; }], ['术语', f => { f.site.a.glossaryId = 'g2'; }],
    ['提案', (f, id) => f.review.editText({ id, text: '换掉已批准的译文' })],
    ['书锁', f => f.store.acquireLock(book.key, `daemon:${process.pid}:test:external`)],
    ['停止', f => f.agentLoop.stop(f.sid)],
  ]) await test(`终审中断（${what}），不上传也不进入下一章`, async f => {
    f.hooks.model = ({ final, input }) => { if (final) alter(f, input.targets[0].id); };
    assert.equal((await f.run({ ...payload, chapters })).ok, false);
    assert.deepEqual(f.uploads, []); assert.equal(f.calls.length, 3);
  });
  await test('锁内读站点时编辑提案，拒绝套用原批准', async f => {
    const { ids } = await f.propose();
    const read = f.client.getChapterTask;
    f.hooks.model = ({ final }) => { if (final) f.client.getChapterTask = async (...args) => {
      f.review.editText({ id: ids[0], text: '并发编辑' }); return read(...args);
    }; };
    assert.equal((await f.run({ book: book.key, ids, actions: ['apply'] })).ok, false);
    assert.deepEqual(f.uploads, []);
  });
  await test('上传已发出时保护提案，回读不符保留已传数并中断', async f => {
    const upload = f.client.uploadChapter;
    f.client.uploadChapter = async (...args) => {
      assert.throws(() => f.review.editText({ id: f.review.list().rows[0].id, text: '覆盖' }), /正在上传/);
      await upload(...args); f.site.a.oldParagraphZh[1] = '非预期变化';
    };
    assert.equal((await f.run({ ...payload, chapters })).ok, false); assert.deepEqual(f.uploads, ['a']);
    const last = f.events().at(-1); assert.match(last.text, /回读/); assert.equal(last.stats.applied, 1);
  });
  await test('只在缺少原文时同步本章，随后定向翻译、上传并复核', async f => {
    f.site.a.paragraphJp = []; f.site.a.oldParagraphZh = null; f.site.a.oldGlossaryId = null;
    f.deps.crawler = { async syncChapter({ chapterId, force, beforeWrite }) {
      assert.equal(chapterId, 'a'); assert.equal(force, false); f.site.a.paragraphJp = source().paragraphJp;
      beforeWrite(f.site.a.paragraphJp);
      return { action: 'created', paragraphs: 3 };
    } };
    const r = await f.run({ ...payload, actions: ['apply', 'sync_source', 'run_translate'] });
    assert.equal(r.ok, true); assert.deepEqual(f.uploads, ['a', 'a']);
    assert.equal(f.jobs.length, 1); assert.equal(f.jobs[0].options.onlyChapter.chapterId, 'a');
    assert.equal(f.events().at(-1).stats.synced, 1);
  });
  await test('同批授权四项操作，先核实并发布新词，只同步、补译和修订选中章', async f => {
    const candidate = { src: 'カレン', dst: '卡莲' };
    const fakeEngine = { ...engine,
      runJob: async () => ({ glossary: [candidate], seedLedger: {} }),
      verifyEntries: async () => ({ entries: [{ ...candidate, verified: { keep: true } }] }),
    };
    f.hooks.glossary = new GlossaryPipeline({ store: f.store, engine: fakeEngine, scheduler: f.scheduler, makeClient: f.makeClient, log });
    f.client.getBookText = async () => 'カレンが魔導書を読む。\nカレンが戻った。';
    f.client.getAlignedPairs = async () => ({ pairs: [] });
    f.client.getGlossary = async () => f.site.a.glossary;
    f.client.putGlossaryRaw = async (_, next) => {
      for (const dto of Object.values(f.site)) { dto.glossary = next; dto.glossaryId = 'g2'; }
    };
    f.site.a.paragraphJp = []; f.site.a.oldParagraphZh = null;
    f.deps.crawler = { async syncChapter({ chapterId, beforeWrite }) {
      assert.equal(chapterId, 'a'); assert.equal(f.site.a.glossary['カレン'], '卡莲');
      beforeWrite(source().paragraphJp);
      f.site.a.paragraphJp = source().paragraphJp;
      return { action: 'created' };
    } };
    const r = await f.run({ ...payload, actions: ['sync_source', 'run_glossary', 'run_translate', 'apply'] });
    assert.ok(r.ok, r.content);
    const stats = f.events().at(-1).stats;
    assert.deepEqual([stats.published, stats.synced, stats.translated, stats.applied], [1, 1, 1, 1]);
    assert.deepEqual(f.calls.map(c => c.name), ['judge_terms', 'submit_edits', 'judge_edits', 'judge_edits']);
    assert.deepEqual(f.uploads, ['a', 'a']);
    assert.equal(f.site.a.oldGlossaryId, 'g2'); assert.equal(f.site.b.oldGlossaryId, 'g1');
  });
  await test('原文上传后回读同段数但内容有误，保留同步计数并停止翻译', async f => {
    f.site.a.paragraphJp = [];
    f.deps.crawler = { async syncChapter({ beforeWrite }) {
      beforeWrite(source().paragraphJp); f.site.a.paragraphJp = ['別の文章', '風が吹いた。', ''];
      return { action: 'created', paragraphs: 3 };
    } };
    const r = await f.run({ ...payload, actions: ['sync_source', 'run_translate', 'apply'] });
    assert.equal(r.ok, false); assert.match(r.content, /回读内容不一致/);
    assert.equal(f.events().at(-1).stats.synced, 1); assert.equal(f.jobs.length, 0);
  });
  for (const mode of ['提案', '站点']) await test(`整章翻译中${mode}发生变化，上传前重新检查`, async f => {
    f.site.a.oldGlossaryId = 'g0';
    const translate = f.scheduler.call;
    f.scheduler.call = async () => {
      if (mode === '提案') await f.propose();
      else f.store.upsertBook({ ...book, origin: 'http://127.0.0.1:7398' });
      return translate();
    };
    const r = await f.run({ ...payload, actions: ['run_translate', 'apply'] });
    assert.equal(r.ok, false); assert.match(r.content, mode === '提案' ? /新增了待审提案/ : /项目站点已变化/);
    assert.equal(f.uploads.length, 0);
  });
  for (const mode of ['cancel', 'mismatch', 'read-error']) await test(`整章翻译已上传时 ${mode} 仍记录上传量，不进入下一章`, async f => {
    f.site.a.oldParagraphZh = ['', '', ''];
    const upload = f.client.uploadChapter;
    f.client.uploadChapter = async (...args) => {
      await upload(...args);
      if (mode === 'cancel') f.agentLoop.stop(f.sid);
      if (mode === 'mismatch') f.site.a.oldParagraphZh[0] = '变化';
      if (mode === 'read-error') f.client.getChapterTask = async () => { throw new Error('连接失败'); };
    };
    const r = await f.run({ ...payload, chapters, actions: ['run_translate', 'apply'] });
    assert.equal(r.ok, false); assert.deepEqual(f.uploads, ['a']);
    assert.equal(f.events().at(-1).stats.translated, 1);
    assert.match(r.content, mode === 'cancel' ? /已停止/ : /已上传，回读/);
  });
  await test('文库多卷同章号只写所选卷，等待期间的变化阻止上传', async f => {
    const wenku = { key: 'wenku:test', kind: 'wenku', providerId: '', novelId: 'test' };
    f.store.upsertBook(wenku);
    const dto = { ...source(), oldParagraphZh: null, oldGlossaryId: null };
    f.client.getWenku = async () => ({ title: 't' });
    f.client.getTranslateTasks = async () => ['v1', 'v2'].map(volumeId => ({ volumeId, glossaryUuid: 'g1', toc: chapters }));
    f.client.getChapterTask = async (b, id, tr, v) => { assert.equal(id, 'b'); assert.equal(v, 'v2'); return structuredClone(dto); };
    f.client.uploadChapter = async (b, id, data, tr, v) => { f.uploads.push([v, id]); dto.oldParagraphZh = data.paragraphsZh; dto.oldGlossaryId = 'g1'; };
    const options = { level: 'all', onlyChapter: { chapterId: 'b', volumeId: 'v2' } };
    const r = await f.pipeline.runBook(wenku.key, { options });
    assert.equal(r.stats.uploaded, 1, JSON.stringify(r.stats)); assert.deepEqual(f.uploads, [['v2', 'b']]);
    options.onlyChapter.expected = 'changed';
    assert.equal((await f.pipeline.runBook(wenku.key, { options })).stats.failed, 1);
    assert.equal(f.uploads.length, 1);
  });
  await test('单任务取消：排队取消不影响前后任务，运行中止不误伤另一项', async () => {
    let release;
    const started = [];
    const q = createJobQueue({ cap: 1, log, resolveRunner: () => ({ async runBook(key, { signal }) {
      started.push(key);
      if (key === 'a') await new Promise(resolve => { release = resolve; });
      if (key === 'c') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } }) });
    const add = key => { const ctl = new AbortController(); return { ctl, ...q.enqueue({ bookKey: key, signal: ctl.signal }) }; };
    const a = add('a'), b = add('b'), c = add('c'), d = add('d');
    b.ctl.abort(); assert.equal((await b.done).state, 'aborted'); release();
    assert.equal((await a.done).state, 'done'); c.ctl.abort();
    assert.equal((await c.done).state, 'aborted'); assert.equal((await d.done).state, 'done');
    assert.deepEqual(started, ['a', 'c', 'd']);
  });
  for (const mode of ['ok', 'missing', 'invalid', 'single', 'uncertain', 'pending', 'concurrent', 'changed', 'mismatch', 'read-error', 'cancel', 'stop-after-write']) await test(`术语发布保护 ${mode}`, async f => {
    let current = { ...f.site.a.glossary };
    const candidate = { src: 'カレン', dst: '卡莲' };
    const fakeEngine = { ...engine,
      runJob: async () => ({ glossary: [candidate], seedLedger: {} }),
      verifyEntries: async () => ({ entries: [{ ...candidate, verified: mode === 'missing' ? null : { keep: true } }], failedBatches: 0, invalid: mode === 'invalid' ? 1 : 0 }),
    };
    let writes = 0;
    f.client.getBookText = async () => mode === 'single' ? 'カレンが魔導書を読む。' : 'カレンが魔導書を読む。\nカレンが戻った。';
    if (mode === 'pending') await f.propose();
    f.hooks.model = ({ name, input }) => {
      if (name !== 'judge_terms') return;
      assert.equal(input.targets[0].dst, '卡莲'); assert.equal(input.targets[0].count, 2);
      return call(name, { results: [{ id: 1, approve: mode !== 'uncertain', reason: '核对原文例句' }] });
    };
    f.client.getAlignedPairs = async () => ({ pairs: [] });
    f.client.getGlossary = async () => {
      if (mode === 'cancel') f.agentLoop.stop(f.sid);
      if (mode === 'concurrent') await f.propose();
      if (mode === 'read-error' && writes) throw new Error('连接失败');
      return mode === 'changed' ? { ...current, extra: '新增' } : current;
    };
    f.client.putGlossaryRaw = async (b, next) => {
      writes++; if (mode !== 'mismatch') current = next;
      if (mode === 'stop-after-write') f.agentLoop.stop(f.sid);
    };
    f.hooks.glossary = new GlossaryPipeline({ store: f.store, engine: fakeEngine, scheduler: f.scheduler, makeClient: f.makeClient, log });
    const result = await f.run({ ...payload, actions: ['run_glossary'] });
    const proposal = ['missing', 'invalid', 'single', 'uncertain', 'pending', 'concurrent'].includes(mode);
    assert.equal(result.ok, mode === 'ok' || proposal, result.content);
    assert.equal(writes, ['ok', 'mismatch', 'read-error', 'stop-after-write'].includes(mode) ? 1 : 0);
    assert.equal(f.events().at(-1).stats.published, writes);
    if (['mismatch', 'read-error'].includes(mode)) assert.match(result.content, /已上传.*快照/);
    if (mode === 'ok') {
      assert.equal(current['カレン'], '卡莲'); assert.equal(current['アリス'], '爱丽丝');
      assert.ok(f.events().find(e => e.phase === 'glossary').snapshotId);
    }
    if (proposal) assert.equal(f.store.listProposals(book.key).length, 1);
    assert.equal(f.uploads.length, 0);
  });
  console.log(`自动审校 ${pass} 项通过`);
}
