// daemon/lg-project-test.mjs —— LinguaGacha 工程（.lg，SQLite）解析 + 导入准备单测
// 无需 mock / 网络：站点侧用桩 client；工程侧在临时目录里建真 SQLite（node:sqlite 可写库）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readLgProject, parseRemoteSource, isLgProjectPath, lgLooksLikeSiteFormat, lgChapterTitles,
  prepareLgProjectImport, alignLgByContent, LG_PROJECT_VERSION,
} from './lg-project.mjs';
import { buildSourceExport, manifestOf, verifySubmitted } from './lg-align.mjs';

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  const run = async () => {
    try { await fn(); pass += 1; console.log('  ok  ' + name); } catch (e) { fail += 1; console.log('FAIL  ' + name + '\n      ' + ((e && e.message) || e)); }
  };
  return run();
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-project-test-'));
const DBS = [];
const mkDb = (items, meta = {}, { withItems = true, withMeta = true } = {}) => {
  const file = path.join(TMP, `p${DBS.length}.lg`);
  DBS.push(file);
  const db = new DatabaseSync(file);
  if (withItems) {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
    const ins = db.prepare('INSERT INTO items (id, data) VALUES (?, ?)');
    for (const it of items) ins.run(it.id, JSON.stringify(it.data));
  }
  if (withMeta) {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const ins = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(meta)) ins.run(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  db.close();
  return file;
};
const item = (row, src, dst, status = 'PROCESSED', extra = {}) => ({
  id: row + 1, data: { src, dst, name_src: [], name_dst: [], extra_field: {}, tag: '', file_path: 'book.txt', status, skip_internal_filter: false, row },
});

// 章节夹具（与站点目录一致）：t1 6 段（含空行）、t2 4 段、t3 3 段
const CHAPTERS = [
  { chapterId: 't1', volumeId: '', title: '第一章', paragraphs: ['　旅館の朝。', '', '　佳乃は忙しい。', '「おはよう」', '', '　今日も客が来る。'] },
  { chapterId: 't2', volumeId: '', title: '第二章', paragraphs: ['　ローズが来た。', '「どうしたの」', '', '　返事はない。'] },
  { chapterId: 't3', volumeId: '', title: '第三章', paragraphs: ['　魔王が現れた。', '', '　終わり。'] },
];
const BOOK = { key: 'web:mock/x', kind: 'web', providerId: 'mock', novelId: 'x', title: '测试书' };
const BUILT = buildSourceExport(CHAPTERS);
const MANIFEST = manifestOf(BOOK, BUILT);
const REMOTE = { origin: 'https://n.novelia.cc', kind: 'web', provider_id: 'mock', novel_id: 'x', url: 'https://n.novelia.cc/novel/mock/x', title: '测试书', chapter_count: 3 };
const translate = (lines) => lines.map((l) => (l.trim() === '' ? '' : `【译】${l}`));
// 站点整本导出（mode=jp）：头部 + ############ + 简介，之后每章「# 标题 + 空行 + 段落 + 3 空行」
const siteHead = ['测试书', '', '作者[mock]', '', '标签 / 测试 /', '总计: 3 / GPT: 3', '', '############', '简介一句。', '', '', ''];
const siteFormat = (paragraphsOf, { titles = [], missing = [] } = {}) => {
  const lines = [...siteHead];
  for (const ch of CHAPTERS) {
    if (titles.includes(ch.chapterId)) lines.push('', '# 卷 上', '');
    lines.push('', `# ${ch.title}`, '');
    if (missing.includes(ch.chapterId)) lines.push('GPT翻译缺失。', '');
    else for (const p of paragraphsOf(ch)) lines.push(p);
    lines.push('', '', '');
  }
  return lines;
};
// 把站点格式行按 row 拆成 items（.lg 就是这些行的 SQLite 存储）。
// 注意标题行：LG 翻译的是标题文本，`# ` 前缀要保留（否则 splitBlocks 认不出块）
const linesToItems = (lines, dstOf = (l) => l) => lines.map((src, row) => {
  const blank = src.trim() === '';
  const head = /^#\s/.test(src);
  const dst = blank ? '' : (head ? `# ${dstOf(src.replace(/^#\s*/, ''))}` : dstOf(src));
  return item(row, src, dst, blank ? 'RULE_SKIPPED' : 'PROCESSED');
});
// 桩站点：同一份 CHAPTERS + 可指定站点现有译文
const makeClient = ({ zhOf = (ch) => translate(ch.paragraphs) } = {}) => ({
  getTranslateTasks: async () => [{ volumeId: '', toc: CHAPTERS.map((c) => ({ chapterId: c.chapterId, titleJp: c.title })) }],
  getChapterTask: async (book, chapterId) => {
    const ch = CHAPTERS.find((c) => c.chapterId === chapterId);
    return { paragraphJp: ch.paragraphs, paragraphZh: zhOf(ch), glossaryId: `g-${chapterId}` };
  },
  // 站点整本原文导出（工程自带原文对不上时 prepare 的回落路径）
  getText: async () => siteFormat((ch) => ch.paragraphs).join('\n'),
});
const prep = (file, client = makeClient()) => prepareLgProjectImport({ client, book: BOOK, project: readLgProject(file) });

console.log('== .lg 解析：SQLite 工程结构 ==');
await t('按 row 还原顺序；PROCESSED 取 dst；DUPLICATED 复用同组首个已译；其余回退 src', () => {
  const file = mkDb([
    item(2, '三', '三译'),
    item(0, '一', '一译'),
    item(1, '二', '二译'),
    item(3, '四', ''),
    item(4, '', ''),
    item(5, '二', '', 'DUPLICATED'),
  ], { name: 'book.txt', source_language: 'JA', remote_source: REMOTE });
  const p = readLgProject(file);
  assert.equal(p.version, LG_PROJECT_VERSION);
  assert.deepEqual(p.lines.src, ['一', '二', '三', '四', '', '二']);
  assert.deepEqual(p.lines.dst, ['一译', '二译', '三译', '', '', '二译']);
  assert.equal(p.stats.processed, 5);
  assert.equal(p.stats.duplicated, 1);
  assert.equal(p.stats.duplicatedResolved, 1);
  assert.equal(p.stats.fallbackSrc, 0, 'PROCESSED 的空 dst 是译者有意留空，不回退原文');
  assert.equal(p.stats.emptySrc, 1);
  assert.equal(p.meta.source_language, 'JA');
  assert.equal(p.remote.key, 'web:mock/x');
  assert.deepEqual(p.warnings, []);
});
await t('DUPLICATED 组内没有已译锚点 → 回退原文（不发明译文）', () => {
  const file = mkDb([
    item(0, '甲', '', 'DUPLICATED'),
    item(1, '甲', '', 'DUPLICATED'),
  ]);
  const p = readLgProject(file);
  assert.equal(p.lines.dst[1], '甲');
  assert.equal(p.stats.duplicatedResolved, 0);
  assert.equal(p.stats.fallbackSrc, 2);
});
await t('非 SQLite 文件 → 明确报「不是 LinguaGacha 工程文件」', () => {
  const file = path.join(TMP, 'fake.lg');
  fs.writeFileSync(file, '这不是数据库\n', 'utf8');
  assert.throws(() => readLgProject(file), /不是 LinguaGacha 工程文件/);
});
await t('缺 items 表 → 明确报错', () => {
  const file = mkDb([], {}, { withItems: false });
  assert.throws(() => readLgProject(file), /缺少 items 表/);
});
await t('条目数超过上限 → 拒绝（防止误选整库导出）', () => {
  const file = mkDb([item(0, 'a', 'b')]);
  assert.throws(() => readLgProject(file, { maxItems: 0 }), /超过上限/);
});
await t('坏 data JSON 记 warning 并跳过，不影响其余行', () => {
  const file = mkDb([item(0, '一', '一译')]);
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO items (id, data) VALUES (?, ?)').run(99, '{not json');
  db.close();
  const p = readLgProject(file);
  assert.equal(p.items.length, 1);
  assert.ok(p.warnings.some((w) => /不是合法 JSON/.test(w)), JSON.stringify(p.warnings));
});

console.log('== .lg 解析：meta / remote_source ==');
await t('parseRemoteSource：web / wenku / 缺失 / 非法', () => {
  assert.equal(parseRemoteSource(REMOTE).key, 'web:mock/x');
  assert.equal(parseRemoteSource({ kind: 'wenku', provider_id: '', novel_id: 123 }).key, 'wenku:123');
  assert.equal(parseRemoteSource('{"kind":"web","provider_id":"novelup","novel_id":"42"}').key, 'web:novelup/42');
  assert.equal(parseRemoteSource(null), null);
  assert.equal(parseRemoteSource('{oops'), null);
  assert.equal(parseRemoteSource({ kind: 'web', provider_id: 'x' }), null, '缺 novel_id 不算');
});
await t('isLgProjectPath / lgLooksLikeSiteFormat / lgChapterTitles', () => {
  assert.equal(isLgProjectPath('a/b.LG'), true);
  assert.equal(isLgProjectPath('a/b.txt'), false);
  const lines = siteFormat((ch) => ch.paragraphs);
  assert.equal(lgLooksLikeSiteFormat(lines), true);
  assert.equal(lgLooksLikeSiteFormat(['正文', '一行一段']), false);
  assert.deepEqual(lgChapterTitles(lines).map((h) => h.title), CHAPTERS.map((c) => c.title));
});

console.log('== .lg 导入准备：与站点目录对齐 ==');
await t('严格模式：按工程自带原文逐章 sha1 对齐，译文行与清单一一对应', async () => {
  const file = mkDb(linesToItems(siteFormat((ch) => ch.paragraphs), (l) => `【译】${l}`), { remote_source: REMOTE });
  const r = await prep(file);
  assert.equal(r.diagnostics.alignMode, 'strict');
  assert.equal(r.diagnostics.alignSource, '工程自带原文');
  assert.equal(r.diagnostics.alignedChapters, 3);
  assert.equal(r.manifest.linesTotal, BUILT.linesTotal);
  assert.equal(r.lines.length, BUILT.linesTotal);
  assert.equal(r.lines[0], '【译】　旅館の朝。');
  assert.equal(r.lines[1], '', '空段落保持空');
  assert.equal(r.diagnostics.projectRawChapters, 0);
  assert.deepEqual(r.diagnostics.missing, []);
  assert.ok(/对齐 3 章/.test(r.note), r.note);
});
await t('卷/分组标题块（没有章节条目）不会让对齐错位', async () => {
  const file = mkDb(linesToItems(siteFormat((ch) => ch.paragraphs, { titles: ['t2'] }), (l) => `【译】${l}`), { remote_source: REMOTE });
  const r = await prep(file);
  assert.equal(r.diagnostics.alignMode, 'strict');
  assert.equal(r.diagnostics.alignedChapters, 3);
  assert.equal(r.lines.length, BUILT.linesTotal);
});
await t('工程属于别的书 → 拒绝（lg_book_mismatch）', async () => {
  const file = mkDb(linesToItems(siteFormat((ch) => ch.paragraphs), (l) => `【译】${l}`), { remote_source: { ...REMOTE, novel_id: 'other' } });
  await assert.rejects(() => prep(file), (e) => e.code === 'lg_book_mismatch' && /属于 web:mock\/other/.test(e.message));
});
await t('工程没有 remote_source → 只警告，仍按当前项目导入', async () => {
  const file = mkDb(linesToItems(siteFormat((ch) => ch.paragraphs), (l) => `【译】${l}`));
  const r = await prep(file);
  assert.ok(r.warnings.some((w) => /没有 remote_source/.test(w)), JSON.stringify(r.warnings));
  assert.equal(r.diagnostics.alignMode, 'strict');
});
await t('尾部截断（站点比工程多章）→ 折叠空行版块序对齐，缺译章铺空并上报', async () => {
  // 工程只覆盖前两章
  const lines = siteFormat((ch) => ch.paragraphs).slice(0, 12 + 2 + 6 + 3 + 2 + 4 + 3);
  const file = mkDb(linesToItems(lines, (l) => `【译】${l}`), { remote_source: REMOTE });
  const r = await prep(file);
  assert.equal(r.diagnostics.alignMode, 'loose');
  assert.equal(r.diagnostics.alignedChapters, 3);
  assert.equal(r.diagnostics.missing.length >= 1, true, JSON.stringify(r.diagnostics.missing));
  const t3 = r.diagnostics.missing.find((m) => m.chapterId === 't3');
  assert.ok(t3 && /尾部截断/.test(t3.reason), JSON.stringify(r.diagnostics.missing));
  assert.deepEqual(r.lines.slice(BUILT.chapters[2].start, BUILT.chapters[2].start + 3), ['', '', '']);
});
await t('整章逐行仍是原文（工程里没翻）→ 清空该章、跳过上传，且回读用站点现有译文', async () => {
  const src = siteFormat((ch) => ch.paragraphs);
  const items = linesToItems(src, (l) => `【译】${l}`);
  // t2 的正文行改成 dst = 原文（模拟 LG 里 NONE/跳过状态回退成 src）
  for (const it of items) {
    if (it.data.src.trim() === '' || !CHAPTERS[1].paragraphs.includes(it.data.src)) continue;
    it.data.dst = it.data.src;
    it.data.status = 'NONE';
  }
  const file = mkDb(items, { remote_source: REMOTE });
  const r = await prep(file);
  const start = BUILT.chapters[1].start;
  assert.deepEqual(r.lines.slice(start, start + 4), ['', '', '', ''], '未译章整章清空');
  assert.equal(r.diagnostics.projectRawChapters, 1);
  const m = r.diagnostics.missing.find((x) => x.chapterId === 't2');
  assert.ok(m && /逐行仍是原文/.test(m.reason), JSON.stringify(r.diagnostics.missing));
  assert.deepEqual(r.readback.lines.slice(start, start + 4), translate(CHAPTERS[1].paragraphs), '回读用站点现有译文');
  assert.equal(r.readback.filledChapters, 1);
});
await t('全部有译文时回读基准 = 本地译文（不掺站点旧译）', async () => {
  const file = mkDb(linesToItems(siteFormat((ch) => ch.paragraphs), (l) => `【译】${l}`), { remote_source: REMOTE });
  const r = await prep(file);
  assert.deepEqual(r.readback.lines, r.lines);
  assert.equal(r.readback.filledChapters, 0);
});
await t('跳过章站点也没译过 → 回读补「翻译缺失」标记（单行、清单重建），整本回读不误报', async () => {
  const src = siteFormat((ch) => ch.paragraphs);
  const items = linesToItems(src, (l) => `【译】${l}`);
  for (const it of items) {
    if (!CHAPTERS[1].paragraphs.includes(it.data.src)) continue;
    it.data.dst = it.data.src;
    it.data.status = 'NONE';
  }
  const file = mkDb(items, { remote_source: REMOTE });
  const client = makeClient({ zhOf: (ch) => (ch.chapterId === 't2' ? [] : translate(ch.paragraphs)) });
  const r = await prep(file, client);
  const start = BUILT.chapters[1].start;
  assert.deepEqual(r.readback.lines.slice(start, start + 1), ['GPT翻译缺失。']);
  assert.equal(r.readback.manifest.chapters[1].count, 1, '跳过章按站点标记块重建 count=1');
  assert.equal(r.readback.manifest.linesTotal, r.readback.lines.length);
  assert.equal(r.readback.markerChapters, 1);
  assert.equal(r.diagnostics.readbackMarkers, 1);
  // 站点 mode=zh 导出对未译章写的是「Gpt翻译缺失。」（Kotlin 枚举名 Gpt）——大小写不敏感，回读应 3/3
  const siteZh = siteFormat((ch) => translate(ch.paragraphs), { missing: ['t2'] }).map((l) => (l === 'GPT翻译缺失。' ? 'Gpt翻译缺失。' : l));
  const rb = await verifySubmitted({
    client: { getBookZhText: async () => siteZh.join('\n'), getTranslateTasks: async () => [] },
    book: BOOK, resultLines: r.readback.lines, manifest: r.readback.manifest,
  });
  assert.equal(rb.ok, true, JSON.stringify(rb.mismatches));
  assert.equal(rb.okCount, 3);
  assert.equal(rb.mode, 'contract');
});
await t('整章译文全空（LG 里整章没翻）→ 折叠空行版对齐、清空并上报，不铺原文', async () => {
  const src = siteFormat((ch) => ch.paragraphs);
  const items = linesToItems(src, (l) => `【译】${l}`);
  for (const it of items) {
    if (!CHAPTERS[1].paragraphs.includes(it.data.src)) continue;
    it.data.dst = '';
  }
  const file = mkDb(items, { remote_source: REMOTE });
  const r = await prep(file);
  assert.equal(r.diagnostics.alignMode, 'loose');
  const start = BUILT.chapters[1].start;
  assert.deepEqual(r.lines.slice(start, start + 4), ['', '', '', '']);
  const m = r.diagnostics.missing.find((x) => x.chapterId === 't2');
  assert.ok(m && /没有该章译文/.test(m.reason), JSON.stringify(r.diagnostics.missing));
  assert.deepEqual(r.readback.lines.slice(start, start + 4), translate(CHAPTERS[1].paragraphs), '回读用站点现有译文');
});

console.log('== .lg 跨项目导入：同书多站点（allowBookMismatch）==');
const BOOK_OTHER = { key: 'web:mock2/y', kind: 'web', providerId: 'mock2', novelId: 'y', title: '测试书（转载站）' };
// 转载站副本：目录/段落结构相同，正文只有空白差异（半角/全角空格位置不同）
const CHAPTERS_MIRROR = CHAPTERS.map((c) => ({
  ...c,
  paragraphs: c.paragraphs.map((p) => (p.trim() === '' ? p : ' ' + p)),
}));
const makeMirrorClient = (chapters = CHAPTERS_MIRROR) => ({
  getTranslateTasks: async () => [{ volumeId: '', toc: chapters.map((c) => ({ chapterId: c.chapterId, titleJp: c.title })) }],
  getChapterTask: async (book, chapterId) => {
    const ch = chapters.find((c) => c.chapterId === chapterId);
    return { paragraphJp: ch.paragraphs, paragraphZh: ch.paragraphs.map((p) => (p.trim() === '' ? '' : '站点旧译')), glossaryId: `g-${chapterId}` };
  },
  // 跨项目路径不应回落「站点整本原文的块序对齐」——一旦调用就说明走错了分支
  getText: async () => { throw new Error('跨项目导入不应抓站点整本导出'); },
});
const mkMirrorProject = () => mkDb(linesToItems(siteFormat((ch) => ch.paragraphs), (l) => `【译】${l}`), { remote_source: REMOTE });

await t('跨项目：不勾选「允许来源不一致」→ 仍硬拒（lg_book_mismatch）', async () => {
  const file = mkMirrorProject();
  await assert.rejects(
    () => prepareLgProjectImport({ client: makeMirrorClient(), book: BOOK_OTHER, project: readLgProject(file) }),
    (e) => e.code === 'lg_book_mismatch',
  );
});
await t('跨项目 + 放行：来源不符只警告；按整章内容（忽略空白）对齐，不再按块下标', async () => {
  const file = mkMirrorProject();
  const r = await prepareLgProjectImport({ client: makeMirrorClient(), book: BOOK_OTHER, project: readLgProject(file), allowBookMismatch: true });
  assert.equal(r.diagnostics.remoteMismatch, true);
  assert.equal(r.diagnostics.alignMode, 'content');
  assert.equal(r.diagnostics.contentMatched, 3);
  assert.equal(r.diagnostics.contentSkipped, 0);
  assert.ok(r.warnings.some((w) => /与当前项目 web:mock2\/y 不一致/.test(w)), JSON.stringify(r.warnings));
  assert.equal(r.manifest.book.key, BOOK_OTHER.key, '清单按目标项目重建');
  assert.deepEqual(r.lines, translate(CHAPTERS.flatMap((c) => c.paragraphs)), '译文按站点段落/空行模式铺回');
});
await t('跨项目 + 某章段落数不等 → 该章铺空跳过，其余章照常导入', async () => {
  const file = mkMirrorProject();
  const chapters = CHAPTERS_MIRROR.map((c) => (c.chapterId === 't2' ? { ...c, paragraphs: [...c.paragraphs, '　追加段落。'] } : c));
  const r = await prepareLgProjectImport({ client: makeMirrorClient(chapters), book: BOOK_OTHER, project: readLgProject(file), allowBookMismatch: true });
  assert.equal(r.diagnostics.alignMode, 'content');
  assert.equal(r.diagnostics.contentMatched, 2);
  assert.equal(r.diagnostics.contentSkipped, 1);
  const m = r.diagnostics.missing.find((x) => x.chapterId === 't2');
  assert.ok(m && /找不到内容相同的章节|段落数不一致/.test(m.reason), JSON.stringify(r.diagnostics.missing));
  assert.ok(r.warnings.some((w) => /找不到内容相同的原文/.test(w)), JSON.stringify(r.warnings));
  const e2 = r.manifest.chapters.find((x) => x.chapterId === 't2');
  assert.deepEqual(r.lines.slice(e2.start, e2.start + e2.count), ['', '', '', '', ''], '跳过章整章为空');
  const e3 = r.manifest.chapters.find((x) => x.chapterId === 't3');
  assert.equal(r.lines[e3.start], '【译】　魔王が現れた。', '其余章不受影响');
});
await t('跨项目 + 某章整章逐行仍是原文 → 清空跳过（按 .lg 自己的 src 判，不靠站点原文）', async () => {
  const src = siteFormat((ch) => ch.paragraphs);
  const items = linesToItems(src, (l) => `【译】${l}`);
  for (const it of items) {
    if (!CHAPTERS[1].paragraphs.includes(it.data.src)) continue;
    it.data.dst = it.data.src; // LG 里没翻，状态回退成了原文
  }
  const file = mkDb(items, { remote_source: REMOTE });
  const r = await prepareLgProjectImport({ client: makeMirrorClient(), book: BOOK_OTHER, project: readLgProject(file), allowBookMismatch: true });
  assert.equal(r.diagnostics.alignMode, 'content');
  assert.equal(r.diagnostics.contentRaw, 1);
  const m = r.diagnostics.missing.find((x) => x.chapterId === 't2');
  assert.ok(m && /未翻译/.test(m.reason), JSON.stringify(r.diagnostics.missing));
  const e2 = r.manifest.chapters.find((x) => x.chapterId === 't2');
  assert.deepEqual(r.lines.slice(e2.start, e2.start + e2.count), ['', '', '', ''], '未译章整章为空，绝不铺原文');
  const e1 = r.manifest.chapters.find((x) => x.chapterId === 't1');
  assert.equal(r.lines[e1.start], '【译】　旅館の朝。', '其余章照常导入');
});
await t('内容匹配的相似度兜底：整章有零星修订（行数一致、相似度 ≥0.90）→ 按相似度配对', () => {
  const jpParas = Array.from({ length: 8 }, (_, i) => `　第${i + 1}段のテキストです。` + 'あ'.repeat(12));
  const siteParas = jpParas.map((p, i) => (i === 3 ? p + '（改訂）' : p));
  const srcLines = ['书名', '', '############', '简介一句。', '', '', '# 第一章', '', ...jpParas, '', ''];
  const dstLines = srcLines.map((l) => (l.trim() === '' ? '' : `【译】${l}`));
  const chapters = [{ chapterId: 'f1', volumeId: '', title: '第一章', paragraphs: siteParas, paragraphsZh: [] }];
  const built = buildSourceExport(chapters);
  const res = alignLgByContent({ srcLines, dstLines, chapters, manifest: manifestOf(BOOK_OTHER, built) });
  assert.equal(res.ok, true);
  assert.equal(res.contentMatched, 1);
  assert.equal(res.contentFuzzy, 1);
  assert.equal(res.contentSkipped, 0);
  assert.equal(res.lines.length, built.linesTotal);
  assert.equal(res.lines[0], `【译】${jpParas[0]}`);
});

for (const file of DBS) { for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(file + suffix); } catch { } } }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { }
console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exitCode = fail ? 1 : 0;
