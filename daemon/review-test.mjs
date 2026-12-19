// daemon/review-test.mjs —— 审校队列服务纯函数/集成单测（假 client 注入，无需 mock/网络）
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const imp = (name) => import(pathToFileURL(path.join(here, name)).href);
const { Store, workspaceLogDirFor } = await imp('store.mjs');
const { createReviewService } = await imp('review-service.mjs');

const TEST_DB = path.join(here, '.test-review.db');
const removeLogDirFor = (dbPath) => {
  const logDir = workspaceLogDirFor(dbPath);
  const parent = path.dirname(logDir);
  if (path.basename(parent) === 'logs') return;
  try { fs.rmSync(parent, { recursive: true, force: true }); } catch { }
};
for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(TEST_DB + suffix); } catch { } }
removeLogDirFor(TEST_DB);
const store = new Store(TEST_DB);
const quiet = { log: () => { }, error: () => { }, warn: () => { } };

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  const run = async () => {
    try { await fn(); pass += 1; console.log('  ok  ' + name); }
    catch (e) { fail += 1; console.log('FAIL  ' + name + '\n      ' + ((e && e.stack) || e)); }
  };
  return run();
};

// ---- 假站点：按 (bookKey/chapterId/translator/volumeId) 存一份可变章节状态 ----
const KEY_DELIM = '\u0000';
const siteKey = (book, chapterId, translator, volumeId) =>
  [book.key, chapterId, translator, volumeId].join(KEY_DELIM);

function makeFakeSite() {
  const chapters = new Map();
  const flags = { failUpload: false, readbackOverride: null };
  const seed = (book, chapterId, { jp, zh, glossaryId = 'g1', oldGlossaryId = 'g1', translator = 'gpt', volumeId = '' } = {}) => {
    chapters.set(siteKey(book, chapterId, translator, volumeId), {
      jp: jp.slice(), zh: zh.slice(), glossaryId, oldGlossaryId, uploads: 0, lastUpload: null,
    });
  };
  const state = (book, chapterId, translator = 'gpt', volumeId = '') => chapters.get(siteKey(book, chapterId, translator, volumeId));
  const makeClient = (book) => ({
    async getChapterTask(b, chapterId, translator, volumeId) {
      const st = state(b, chapterId, translator, volumeId);
      if (!st) return { paragraphJp: [], oldParagraphZh: null };
      // readbackOverride 只在「已上传之后」的回读生效，不能污染 apply 时的校验读取
      const zh = (flags.readbackOverride && st.uploads > 0) ? flags.readbackOverride(st.zh.slice()) : st.zh.slice();
      return {
        paragraphJp: st.jp.slice(),
        oldParagraphZh: zh,
        glossaryId: st.glossaryId,
        glossary: {},
        oldGlossaryId: st.oldGlossaryId,
        oldGlossary: {},
      };
    },
    async uploadChapter(b, chapterId, { glossaryId, paragraphsZh }, translator, volumeId) {
      if (flags.failUpload) throw Object.assign(new Error('HTTP 400 bad paragraphs'), { code: 'http' });
      const st = state(b, chapterId, translator, volumeId);
      st.uploads += 1;
      st.lastUpload = paragraphsZh.slice();
      st.zh = paragraphsZh.slice();
      st.glossaryId = glossaryId;
      st.oldGlossaryId = glossaryId;   // 站点把整章旧译标成本次术语表产出
      return {};
    },
  });
  return { seed, state, flags, makeClient };
}

const JP = (n) => Array.from({ length: n }, (_, i) => `第${i + 1}行：アリスが魔導書を読む。`);
const ZH = (n) => Array.from({ length: n }, (_, i) => `第${i + 1}行：爱丽丝在读魔导书。`);

const book = { key: 'web:syosetu/review1', kind: 'web', providerId: 'syosetu', novelId: 'review1', origin: 'x', title: '审校测试' };
store.upsertBook(book);

const site = makeFakeSite();
const review = createReviewService({ store, makeClient: site.makeClient, log: quiet });

// 每个用例前清空队列（保留 book 行），并重置假站点标志
const reset = () => {
  store.db.prepare('DELETE FROM chapter_edits').run();
  store.db.prepare('DELETE FROM locks').run();
  site.flags.failUpload = false;
  site.flags.readbackOverride = null;
};
const row = (id) => store.getChapterEdit(id);
const baseSeed = (chapterId, n = 3, extra = {}) => site.seed(book, chapterId, { jp: JP(n), zh: ZH(n), ...extra });

console.log('== 审校队列：propose（只写本地，不碰站点） ==');

await t('propose 行号越界 / 空章 → 拒绝且不写库', async () => {
  reset();
  baseSeed('c1', 3);
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 0, text: 'x' }] }),
    (e) => e.code === 'line_out_of_range',
  );
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 4, text: 'x' }] }),
    (e) => e.code === 'line_out_of_range',
  );
  site.seed(book, 'empty', { jp: [], zh: [] });
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'empty', edits: [{ n: 1, text: 'x' }] }),
    (e) => e.code === 'chapter_empty',
  );
  assert.equal(store.countChapterEdits({}), 0, '失败提案不落库');
  assert.equal(site.state(book, 'c1').uploads, 0, 'propose 从不上传');
});

await t('propose 同章同行再次提案 → 旧行 superseded，只剩一条 pending', async () => {
  reset();
  baseSeed('c1', 3);
  const a = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: '第一版' }] });
  const b = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: '第二版' }] });
  assert.equal(a.count, 1);
  assert.equal(b.count, 1);
  assert.equal(row(a.ids[0]).state, 'superseded', '旧行被取代');
  assert.equal(row(b.ids[0]).state, 'pending');
  assert.equal(review.list({ book: book.key }).summary.pending, 1);
  assert.equal(review.list({ book: book.key }).summary.superseded, 1);
});

await t('propose full：行数不符→拒绝；相等→只建差异行（含 CRLF/结尾换行归一）', async () => {
  reset();
  baseSeed('c1', 3);
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'c1', full: '只有两行\n第二行' }),
    (e) => e.code === 'line_count_mismatch',
  );
  const lines = ZH(3);
  lines[1] = '第2行：改过的译文。';
  const full = lines.join('\r\n') + '\r\n';   // CRLF + 恰好一个结尾换行
  const r = await review.propose({ book: book.key, chapterId: 'c1', full });
  assert.equal(r.count, 1, '只有一行不同');
  assert.equal(r.skipped, 2, '未改的两行跳过');
  assert.equal(row(r.ids[0]).lineNo, 2);
  assert.equal(row(r.ids[0]).newText, lines[1]);
});

await t('propose：站点契约异常 / 单行超长 / no-op 跳过', async () => {
  reset();
  site.seed(book, 'bad', { jp: JP(3), zh: ZH(2) });
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'bad', edits: [{ n: 1, text: 'x' }] }),
    (e) => e.code === 'bad_site_contract',
  );
  baseSeed('c1', 3);
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: 'x'.repeat(20001) }] }),
    (e) => e.code === 'text_too_long',
  );
  const noop = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: ZH(3)[0] }] });
  assert.equal(noop.count, 0);
  assert.equal(noop.skipped, 1);
  assert.equal(store.countChapterEdits({}), 0, 'no-op 不落库');
});

await t('propose：edits 与 full 二选一；同 n 去重取最后一条', async () => {
  reset();
  baseSeed('c1', 3);
  await assert.rejects(() => review.propose({ book: book.key, chapterId: 'c1' }), (e) => e.code === 'bad_arguments');
  await assert.rejects(
    () => review.propose({ book: book.key, chapterId: 'c1', edits: [], full: 'a\nb\nc' }),
    (e) => e.code === 'bad_arguments',
  );
  const r = await review.propose({
    book: book.key, chapterId: 'c1',
    edits: [{ n: 1, text: '第一次' }, { n: 1, text: '第二次' }],
  });
  assert.equal(r.count, 1);
  assert.equal(row(r.ids[0]).newText, '第二次');
});

console.log('== 审校队列：apply（唯一站点写入口） ==');

await t('apply：oldText 一致 → 上传一次、行 applied、其余行保持站点旧译', async () => {
  reset();
  baseSeed('c1', 3);
  const before = ZH(3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: '第2行：改过的译文。' }] });
  const res = await review.apply({ ids: p.ids });
  assert.equal(res.length, 1);
  assert.equal(res[0].applied, 1);
  assert.equal(res[0].stale, 0);
  assert.equal(res[0].failed, 0);
  assert.equal(row(p.ids[0]).state, 'applied');
  const st = site.state(book, 'c1');
  assert.equal(st.uploads, 1, '只上传一次');
  assert.equal(st.lastUpload.length, 3, '上传完整 3 段');
  assert.equal(st.lastUpload[0], before[0], '未涉及行保持站点旧译');
  assert.equal(st.lastUpload[1], '第2行：改过的译文。');
  assert.equal(st.lastUpload[2], before[2], '未涉及行保持站点旧译');
  assert.equal(store.listProgress(book.key).length, 0, '不写 progress（否则翻译会跳过整章）');
});

await t('apply：某行 oldText 已变 → 该行 stale，其余照写', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({
    book: book.key, chapterId: 'c1',
    edits: [{ n: 1, text: '新1' }, { n: 2, text: '新2' }],
  });
  const st = site.state(book, 'c1');
  st.zh[1] = '站点把第2行改掉了';
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].applied, 1);
  assert.equal(res[0].stale, 1);
  assert.equal(row(p.ids[0]).state, 'applied');
  assert.equal(row(p.ids[1]).state, 'stale');
  assert.equal(st.lastUpload[0], '新1');
  assert.equal(st.lastUpload[1], '站点把第2行改掉了', 'stale 行不写新译');
});

await t('apply：sourceHash 变了 → 整组 stale、不上传', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const st = site.state(book, 'c1');
  st.jp[0] = '原文第1行被源站改写了';
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].stale, 1);
  assert.equal(res[0].code, 'source_changed');
  assert.equal(row(p.ids[0]).state, 'stale');
  assert.equal(st.uploads, 0, '原文变了绝不上传');
});

await t('apply：整组都 oldText 过期 → 不上传，全 stale', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }, { n: 3, text: '新3' }] });
  const st = site.state(book, 'c1');
  st.zh[0] = '改了1'; st.zh[2] = '改了3';
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].stale, 2);
  assert.equal(res[0].applied, 0);
  assert.equal(st.uploads, 0, '没有可用行就不上传');
});

await t('apply：书锁被占 → 整组 lock-conflict、行仍 pending、锁未泄漏', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const probe = `daemon:${process.pid}:translate:probe`;
  assert.equal(store.acquireLock(book.key, probe), true);
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].code, 'lock-conflict');
  assert.equal(row(p.ids[0]).state, 'pending', '冲突不改行状态，可重试');
  assert.equal(store.getLock(book.key).holder, probe, '锁仍是占用者的，没被 review-apply 抢走/泄漏');
  assert.equal(site.state(book, 'c1').uploads, 0);
  store.deleteLock(book.key);
});

await t('apply：站点 400 → 行 failed + error', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  site.flags.failUpload = true;
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].failed, 1);
  assert.equal(row(p.ids[0]).state, 'failed');
  assert.match(row(p.ids[0]).error, /400/);
});

await t('apply：术语表标记不一致 → glossary_mismatch 且行保持 pending；force 放行', async () => {
  reset();
  baseSeed('c1', 3, { glossaryId: 'g2', oldGlossaryId: 'g1' });
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const r1 = await review.apply({ ids: p.ids });
  assert.equal(r1[0].code, 'glossary_mismatch');
  assert.equal(row(p.ids[0]).state, 'pending', '未确认前不上传、不改状态');
  assert.equal(site.state(book, 'c1').uploads, 0);
  const r2 = await review.apply({ ids: p.ids, force: true });
  assert.equal(r2[0].applied, 1);
  assert.equal(row(p.ids[0]).state, 'applied');
});

await t('apply：无旧译（translatedBefore=0）不算 mismatch，直接放行', async () => {
  reset();
  site.seed(book, 'c1', { jp: JP(3), zh: ['', '', ''], glossaryId: 'g2', oldGlossaryId: '' });
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const r = await review.apply({ ids: p.ids });
  assert.equal(r[0].applied, 1, '没有旧译就无需 force');
});

await t('apply：回读不一致只进 verifyMismatch，状态仍是 applied', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: '第2行：改过的译文。' }] });
  site.flags.readbackOverride = (zh) => { zh[1] = '站点归一化后的文本'; return zh; };
  const res = await review.apply({ ids: p.ids });
  assert.equal(res[0].applied, 1);
  assert.equal(res[0].verifyMismatch.length, 1);
  assert.equal(res[0].verifyMismatch[0].n, 2);
  assert.equal(row(p.ids[0]).state, 'applied', '回读差异不翻转状态');
});

await t('apply：同一批 ids 连跑两次 → 不重复上传、不把 applied 改回 stale', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  await review.apply({ ids: p.ids });
  const st = site.state(book, 'c1');
  const res2 = await review.apply({ ids: p.ids });
  assert.equal(res2.length, 0, '没有 pending 行，直接返回空');
  assert.equal(st.uploads, 1, '第二次不上传');
  assert.equal(row(p.ids[0]).state, 'applied');
});

await t('apply：分批上限（>20 章 / >500 行）直接拒绝', async () => {
  reset();
  // 造 21 章各 1 行 pending
  const rows = [];
  for (let i = 0; i < 21; i += 1) {
    rows.push({ bookKey: book.key, chapterId: 'ch' + i, volumeId: '', translator: 'gpt', lineNo: 1, oldText: '', newText: 'x', sourceHash: 'h', state: 'pending' });
  }
  const ids = store.addChapterEdits(rows);
  await assert.rejects(() => review.apply({ ids }), (e) => e.code === 'too_many');
  // 行数上限：一章 501 行
  store.db.prepare('DELETE FROM chapter_edits').run();
  const many = Array.from({ length: 501 }, (_, i) => ({
    bookKey: book.key, chapterId: 'big', volumeId: '', translator: 'gpt', lineNo: i + 1,
    oldText: '', newText: 'x', sourceHash: 'h', state: 'pending',
  }));
  const ids2 = store.addChapterEdits(many);
  await assert.rejects(() => review.apply({ ids: ids2 }), (e) => e.code === 'too_many');
});

await t('apply：拿锁后重读 → 处理 A 章期间 B 章行被驳回，B 不上传', async () => {
  reset();
  baseSeed('c1', 3);
  baseSeed('c2', 3);
  const a = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const b = await review.propose({ book: book.key, chapterId: 'c2', edits: [{ n: 1, text: '新2' }] });
  // 组按 chapterId 排序：c1 先处理。让 c1 的 getChapterTask 副作用把 c2 的行驳回，
  // 这样轮到 c2 组做「拿锁后重读」时就会剔除它（模拟两个 apply 并发/用户中途驳回）。
  let fired = false;
  const origMakeClient = site.makeClient;
  const hooked = (bk) => {
    const client = origMakeClient(bk);
    return {
      ...client,
      async getChapterTask(bk2, chapterId, tr, vol) {
        if (!fired && chapterId === 'c1') {
          fired = true;
          store.setChapterEditState(b.ids, 'rejected', { from: ['pending'] });
        }
        return client.getChapterTask(bk2, chapterId, tr, vol);
      },
    };
  };
  const review2 = createReviewService({ store, makeClient: hooked, log: quiet });
  const res = await review2.apply({ ids: [...a.ids, ...b.ids] });
  assert.equal(res.length, 2, '两组都返回结果');
  assert.equal(res[0].applied, 1, 'c1 正常应用');
  assert.equal(res[1].applied + res[1].stale + res[1].failed, 0, 'c2 重读后剔除');
  assert.equal(site.state(book, 'c2').uploads, 0, 'c2 不上传');
});

console.log('== 审校队列：行编辑 / 状态机 / 上下文 / 列表 ==');

await t('editText：pending 可改，applied 不可改', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '原提案' }] });
  const r = review.editText({ id: p.ids[0], text: '人审改过' });
  assert.equal(r.ok, true);
  assert.equal(row(p.ids[0]).newText, '人审改过');
  assert.equal(row(p.ids[0]).oldText, ZH(3)[0], '编辑不动 oldText 校验基准');
  await review.apply({ ids: p.ids });
  assert.throws(() => review.editText({ id: p.ids[0], text: '再改' }), (e) => e.code === 'not_pending');
});

await t('reject / reopen：状态机，stale 不允许 reopen', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  const rj = review.reject({ ids: p.ids });
  assert.equal(rj.changed, 1);
  assert.equal(row(p.ids[0]).state, 'rejected');
  const ro = review.reopen({ ids: p.ids });
  assert.equal(ro.changed, 1);
  assert.equal(row(p.ids[0]).state, 'pending');
  assert.equal(row(p.ids[0]).error, '', 'reopen 清掉 error/decidedAt/appliedAt');
  // stale 不允许 reopen
  store.setChapterEditState(p.ids, 'stale', { from: ['pending'], error: 'x' });
  assert.equal(review.reopen({ ids: p.ids }).changed, 0);
  assert.equal(row(p.ids[0]).state, 'stale');
});

await t('context：首行 / 末行 / radius 边界不越界', async () => {
  reset();
  site.seed(book, 'c1', { jp: JP(5), zh: ZH(5) });
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }, { n: 5, text: '新5' }] });
  const head = await review.context({ id: p.ids[0], radius: 3 });
  assert.equal(head.from, 1);
  assert.equal(head.to, 4);
  assert.equal(head.rows[0].current, true);
  assert.equal(head.rows[0].jp, JP(5)[0]);
  const tail = await review.context({ id: p.ids[1], radius: 3 });
  assert.equal(tail.from, 2);
  assert.equal(tail.to, 5);
  assert.equal(tail.rows[tail.rows.length - 1].current, true);
  const direct = await review.context({ book: book.key, chapterId: 'c1', line: 3, radius: 2 });
  assert.deepEqual(direct.rows.map((r) => r.n), [1, 2, 3, 4, 5]);
});

await t('list：排序稳定、hasMore 哨兵、state/source/q 组合筛选', async () => {
  reset();
  const b2 = { key: 'web:syosetu/review2', kind: 'web', providerId: 'syosetu', novelId: 'review2', origin: 'x', title: 'B' };
  store.upsertBook(b2);
  site.seed(book, 'c2', { jp: JP(2), zh: ZH(2) });
  site.seed(book, 'c1', { jp: JP(2), zh: ZH(2) });
  site.seed(b2, 'c1', { jp: JP(2), zh: ZH(2) });
  await review.propose({ book: b2.key, chapterId: 'c1', edits: [{ n: 1, text: 'B-c1-1 关键词QQQ' }] });
  await review.propose({ book: book.key, chapterId: 'c2', edits: [{ n: 2, text: 'A-c2-2' }] });
  await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: 'A-c1-2' }, { n: 1, text: 'A-c1-1' }] });
  const all = review.list({ state: 'all' });
  assert.equal(all.rows.length, 4, '4 条提案（b2×1 + c2×1 + c1×2）');
  const keys = all.rows.map((r) => `${r.bookKey}/${r.chapterId}/${r.lineNo}`);
  assert.deepEqual(keys, [
    'web:syosetu/review1/c1/1', 'web:syosetu/review1/c1/2',
    'web:syosetu/review1/c2/2', 'web:syosetu/review2/c1/1',
  ], '同章按行号升序、按书/章有序');
  const page = review.list({ state: 'all', limit: 2 });
  assert.equal(page.rows.length, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.total, 4);
  assert.equal(review.list({ state: 'all', limit: 4 }).hasMore, false);
  const q = review.list({ state: 'all', q: '关键词QQQ' });
  assert.equal(q.rows.length, 1);
  const byBook = review.list({ book: b2.key, state: 'all' });
  assert.equal(byBook.rows.length, 1);
  assert.equal(byBook.summary.pending, 1, 'summary 按书过滤');
  store.forgetBook(b2.key);
  assert.equal(store.countChapterEdits({ bookKey: b2.key }), 0, 'forgetBook 清掉 chapter_edits');
});

await t('默认只列 pending；prune 只删终态且超期行', async () => {
  reset();
  baseSeed('c1', 3);
  const p = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 1, text: '新1' }] });
  assert.equal(review.list({ book: book.key }).rows.length, 1, '默认 pending');
  await review.apply({ ids: p.ids });
  assert.equal(review.list({ book: book.key }).rows.length, 0, 'applied 不在默认列表');
  assert.equal(review.list({ book: book.key, state: 'all' }).rows.length, 1, 'state=all 才全量');
  const fresh = await review.propose({ book: book.key, chapterId: 'c1', edits: [{ n: 2, text: '新2' }] });
  // 把 applied 行改成 91 天前，pending 行保持新
  store.db.prepare('UPDATE chapter_edits SET decidedAt = ? WHERE id = ?').run(Date.now() - 91 * 86400000, p.ids[0]);
  assert.equal(store.pruneChapterEdits(90), 1, '只删超期的终态行');
  assert.equal(row(p.ids[0]), null);
  assert.equal(row(fresh.ids[0]).state, 'pending', 'pending 永不清理');
});

console.log('== 审校队列：装配守卫 ==');
await t('缺少 store/makeClient → deps_unavailable', () => {
  assert.throws(() => createReviewService({ store: null }), (e) => e.code === 'deps_unavailable');
  assert.throws(() => createReviewService({ store }), (e) => e.code === 'deps_unavailable');
});

store.close();
for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(TEST_DB + suffix); } catch { } }
removeLogDirFor(TEST_DB);
console.log(`\n审校队列：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
