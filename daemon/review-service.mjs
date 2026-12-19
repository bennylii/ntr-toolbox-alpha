// daemon/review-service.mjs —— 审校队列服务（server / Agent 工具 / 测试共用的唯一实现）
//
// 普通提案只写本地。人工应用和单独授权的自动复核批次共用 apply。
// 本模块是 apply 的唯一站点写入口；它同时持有书锁、原文/旧译双校验、按章合并上传。
//
// chapter_edits 只存行级 diff：oldText/newText/行号 + paragraphJp 的 sha1 快照（sourceHash）。
// 不写 progress/ledger/segcache —— 补一行 ≠ 整章完成，翻译管线靠 progress.state==='done' 跳过章节。
import crypto from 'node:crypto';
import { acquireBookLock } from './book-lock.mjs';

const MAX_EDITS = 500;          // propose 单次上限（也是 full 差异行上限）
const MAX_TEXT_LEN = 20000;     // 单行 newText 字符上限
const MAX_APPLY_CHAPTERS = 20;  // apply 单次上限
const MAX_APPLY_ROWS = 500;
const STATES = ['pending', 'applied', 'rejected', 'stale', 'failed', 'superseded'];

const bad = (message, code = 'bad_arguments') => Object.assign(new Error(message), { code });
const cut = (s, n) => {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
};
const sha1 = (v) => crypto.createHash('sha1').update(String(v)).digest('hex');
export const sourceHashOf = (paragraphJp) => sha1(JSON.stringify(paragraphJp));

// 队列等待和模型复核会跨越多次网络请求。锁内须确认上下文也没变，包括未改的行。
export function chapterSnapshot(dto) {
  return sha1(JSON.stringify([dto.paragraphJp, dto.oldParagraphZh, dto.glossaryId, dto.oldGlossaryId,
    Object.entries(dto.glossary || {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]));
}

export function checkPendingRows(store, rows) {
  const live = new Map(store.getChapterEditsByIds(rows.map(r => r.id)).map(r => [r.id, r]));
  for (const row of rows) {
    const current = live.get(row.id);
    if (current?.state !== 'pending' || ['bookKey', 'chapterId', 'volumeId', 'translator', 'lineNo', 'sourceHash', 'oldText', 'newText']
      .some(k => current[k] !== row[k])) throw bad(`提案 #${row.id} 在复核期间已变化，请重新复核`, 'review_changed');
  }
}

// 与 read_chapter 同判据：段数 0 或全部空白 = 站点还没同步原文
const sourceEmpty = (jp) => jp.length === 0 || jp.every((p) => String(p == null ? '' : p).trim() === '');

export function createReviewService({ store, makeClient, log = console } = {}) {
  if (!store || typeof makeClient !== 'function') throw bad('ReviewService 需要 store 与 makeClient', 'deps_unavailable');
  const uploading = new Set();
  const checkEditable = (ids) => {
    if (ids.some(id => uploading.has(Number(id)))) throw bad('该提案正在上传，请稍后刷新');
  };

  const getBook = (key) => {
    const book = store.getBook(String(key || ''));
    if (!book) throw bad(`book 不存在：${key || '(空)'}`, 'book_not_found');
    return book;
  };

  // 只读拉取章节契约；非数组一律按 []
  const readChapter = async ({ book, chapterId, volumeId, translator }) => {
    const client = makeClient(book);
    const dto = await client.getChapterTask(book, chapterId, translator, volumeId, { sync: false });
    const jp = Array.isArray(dto.paragraphJp) ? dto.paragraphJp : [];
    const zh = Array.isArray(dto.oldParagraphZh) ? dto.oldParagraphZh : [];
    return { client, dto, jp, zh };
  };

  const authHint = (err) => {
    const msg = String((err && err.message) || err);
    if ((err && (err.code === 'unauthorized' || err.code === 'forbidden')) || /401/.test(msg)) {
      return msg + '（到控制台「设置 → 站点与凭据 → 从站点同步」更新凭据后重试）';
    }
    return msg;
  };

  // ---- propose：读站点旧译做校验快照，只写本地队列，绝不调用 uploadChapter ----
  async function propose(args = {}, { expected, check } = {}) {
    const book = getBook(args.book);
    const chapterId = String(args.chapterId || '').trim();
    if (!chapterId) throw bad('缺少 chapterId（先用 list_chapters 拿到）', 'bad_arguments');
    const volumeId = String(args.volumeId || '');
    const translator = String(args.translator || 'gpt').trim() || 'gpt';
    if (book.kind === 'wenku' && !volumeId) throw bad('文库书必须提供 volumeId', 'bad_arguments');
    const hasEdits = Array.isArray(args.edits);
    const hasFull = typeof args.full === 'string';
    if (hasEdits === hasFull) throw bad('edits 与 full 必须二选一', 'bad_arguments');

    let read;
    try { read = await readChapter({ book, chapterId, volumeId, translator }); }
    catch (e) { throw bad('读取站点章节失败：' + authHint(e), 'site_read_failed'); }
    const { dto, jp, zh } = read;
    check?.();
    if (expected && chapterSnapshot(dto) !== expected) throw bad('起草期间章节或术语表已变化，未创建提案', 'chapter_changed');
    const N = jp.length;
    if (sourceEmpty(jp)) throw bad('站点原文为空，先用 sync_source 同步原文再提案', 'chapter_empty');
    if (zh.length !== N) throw bad(`站点契约异常：原文 ${N} 段 / 旧译 ${zh.length} 段`, 'bad_site_contract');

    // 归一成 [{ n, text }]
    let items;
    if (hasEdits) {
      if (args.edits.length > MAX_EDITS) throw bad(`edits 最多 ${MAX_EDITS} 条`, 'too_many');
      const byN = new Map();
      for (const it of args.edits) {
        const n = Number(it && it.n);
        if (!Number.isInteger(n) || n < 1 || n > N) throw bad(`行号 n 必须是 1..${N} 的整数`, 'line_out_of_range');
        byN.set(n, String(it.text == null ? '' : it.text));   // 同 n 去重：最后一条为准
      }
      items = [...byN.entries()].map(([n, text]) => ({ n, text }));
    } else {
      let full = args.full.replace(/\r\n/g, '\n');
      if (full.endsWith('\n')) full = full.slice(0, -1);       // 去掉恰好一个结尾换行
      const lines = full.split('\n');
      if (lines.length !== N) throw bad(`full 行数 ${lines.length} 与站点原文段数 ${N} 不一致`, 'line_count_mismatch');
      items = lines.map((text, i) => ({ n: i + 1, text }));
    }

    const glossaryId = dto.glossaryId == null ? '' : String(dto.glossaryId);
    const oldGlossaryId = dto.oldGlossaryId == null ? '' : String(dto.oldGlossaryId);
    const hash = sourceHashOf(jp);
    const rows = [];
    let skipped = 0;
    for (const it of items) {
      const oldText = String(zh[it.n - 1] == null ? '' : zh[it.n - 1]);
      if (it.text.length > MAX_TEXT_LEN) throw bad(`第 ${it.n} 行 newText 超过 ${MAX_TEXT_LEN} 字符`, 'text_too_long');
      if (it.text === oldText) { skipped += 1; continue; }   // no-op 行不进队列
      rows.push({
        bookKey: book.key, chapterId, volumeId, translator, lineNo: it.n,
        oldText, newText: it.text, sourceHash: hash,
        source: String(args.source || 'agent'), note: String(args.note || ''),
        agentSession: String(args.agentSession || ''),
      });
    }
    if (hasFull && rows.length > MAX_EDITS) {
      throw bad(`full 差异行 ${rows.length} 超过 ${MAX_EDITS}，这种规模请走 run_translate`, 'too_many');
    }
    if (uploading.size) {
      const lines = new Set(rows.map(r => r.lineNo));
      checkEditable(store.pendingChapterEdits(book.key, chapterId, volumeId, translator).filter(r => lines.has(r.lineNo)).map(r => r.id));
    }
    const ids = store.addChapterEdits(rows, { preservePending: Boolean(expected) });
    const summary = store.reviewSummary(book.key);
    return {
      ids, count: ids.length, skipped,
      book: book.key, chapterId, volumeId, translator,
      total: N, translatedBefore: zh.filter((z) => typeof z === 'string' && z !== '').length,
      glossaryId, oldGlossaryId, pending: summary.pending,
    };
  }

  // ---- list / summary ----
  function list(args = {}) {
    const opts = {
      bookKey: String(args.book || args.bookKey || ''),
      state: String(args.state || 'pending'),
      source: String(args.source || ''),
      q: String(args.q || ''),
      limit: args.limit, offset: args.offset,
    };
    const { rows, hasMore } = store.listChapterEdits(opts);
    return {
      rows,
      summary: store.reviewSummary(opts.bookKey),   // 全状态计数，不受筛选影响
      total: store.countChapterEdits(opts),
      hasMore,
    };
  }

  // ---- context：拉该行前后若干行的 jp/zh（原文不落库，按需现取） ----
  // 两种入口：传 id（审校页详情面板，按行补齐书/章/行号），或直接传 book+chapterId+line。
  async function context(args = {}) {
    const row = args.id ? store.getChapterEdit(args.id) : null;
    if (args.id && !row) throw bad('审校项不存在', 'not_found');
    const chapterId = String(args.chapterId || (row && row.chapterId) || '').trim();
    const line = Math.max(1, Math.floor(Number(args.line || (row && row.lineNo) || 1)));
    const radius = Math.max(0, Math.min(10, Math.floor(Number(args.radius) || 3)));
    const book = getBook(args.book || (row && row.bookKey));
    const volumeId = String(args.volumeId != null ? args.volumeId : ((row && row.volumeId) || ''));
    const translator = String(args.translator || (row && row.translator) || 'gpt');
    if (!chapterId) throw bad('缺少 chapterId', 'bad_arguments');
    let read;
    try { read = await readChapter({ book, chapterId, volumeId, translator }); }
    catch (e) { throw bad('读取站点章节失败：' + authHint(e), 'site_read_failed'); }
    const { jp, zh } = read;
    const from = Math.max(1, line - radius);
    const to = Math.min(jp.length, line + radius);
    const rows = [];
    for (let n = from; n <= to; n += 1) {
      rows.push({
        n, jp: String(jp[n - 1] == null ? '' : jp[n - 1]),
        zh: String(zh[n - 1] == null ? '' : zh[n - 1]),
        current: n === line,
      });
    }
    return { book: book.key, chapterId, volumeId, translator, line, from, to, total: jp.length, rows };
  }

  // ---- 行内编辑（仅 pending） ----
  function editText(args = {}) {
    const id = Number(args.id) || 0;
    checkEditable([id]);
    const row = store.getChapterEdit(id);
    if (!row) throw bad('审校项不存在', 'not_found');
    if (row.state !== 'pending') throw bad('只有待审项可以编辑', 'not_pending');
    const text = String(args.text == null ? '' : args.text);
    if (text.length > MAX_TEXT_LEN) throw bad(`newText 超过 ${MAX_TEXT_LEN} 字符`, 'text_too_long');
    if (!store.updateChapterEditText(id, text)) throw bad('编辑失败（可能已被其它操作改状态）', 'not_pending');
    return { id, ok: true };
  }

  function reject(args = {}) {
    const ids = Array.isArray(args.ids) ? args.ids : [];
    checkEditable(ids);
    return { changed: store.setChapterEditState(ids, 'rejected', { from: ['pending'] }) };
  }

  function reopen(args = {}) {
    const ids = Array.isArray(args.ids) ? args.ids : [];
    return { changed: store.reopenChapterEdits(ids) };   // stale / superseded 不允许
  }

  // ---- apply：唯一站点写入口 ----
  // 每组按章拿书锁 → 重读站点校验 sourceHash/oldText → 合并进完整数组 → 一次上传 → 回读。
  async function apply(args = {}, { expected, approved, check } = {}) {
    const ids = (Array.isArray(args.ids) ? args.ids : []).map((x) => Number(x) || 0).filter((x) => x > 0);
    if (ids.length === 0) throw bad('缺少 ids', 'bad_arguments');
    const force = !expected && args.force === true;
    if (expected) {
      if (!approved || approved.length !== ids.length || approved.some(r => !ids.includes(r.id))) throw bad('批准范围与应用范围不一致');
      checkPendingRows(store, approved);
    }
    const all = store.getChapterEditsByIds(ids).filter((r) => r.state === 'pending');
    if (all.length === 0) return [];

    const groups = new Map();
    for (const r of all) {
      const key = [r.bookKey, r.chapterId, r.translator, r.volumeId].join('\u0000');
      if (!groups.has(key)) groups.set(key, { bookKey: r.bookKey, chapterId: r.chapterId, translator: r.translator, volumeId: r.volumeId, rows: [] });
      groups.get(key).rows.push(r);
    }
    const groupList = [...groups.values()].sort((a, b) => a.bookKey.localeCompare(b.bookKey) || a.chapterId.localeCompare(b.chapterId));
    if (groupList.length > MAX_APPLY_CHAPTERS) throw bad(`一次最多应用 ${MAX_APPLY_CHAPTERS} 章，请分批`, 'too_many');
    if (all.length > MAX_APPLY_ROWS) throw bad(`一次最多应用 ${MAX_APPLY_ROWS} 行，请分批`, 'too_many');

    const results = [];
    for (const g of groupList) {
      const result = {
        bookKey: g.bookKey, chapterId: g.chapterId, volumeId: g.volumeId, translator: g.translator,
        ids: g.rows.map((r) => r.id), applied: 0, stale: 0, failed: 0, verifyMismatch: [],
      };
      results.push(result);
      let lock = null;
      try {
        const book = store.getBook(g.bookKey);
        if (!book) { result.code = 'book_not_found'; result.error = `book 不存在：${g.bookKey}`; continue; }
        try {
          lock = acquireBookLock({ store, bookKey: g.bookKey, role: 'review-apply', log });
        } catch (e) {
          result.code = 'lock-conflict';
          result.error = (e && e.message) || String(e);
          continue;
        }

        // 拿锁后重读本组每行：另一个 apply 已处理 / 用户刚驳回的剔除
        const live = store.getChapterEditsByIds(result.ids).filter((r) => r.state === 'pending');
        result.ids = live.map((r) => r.id);
        if (live.length === 0) continue;

        let read;
        try { read = await readChapter({ book, chapterId: g.chapterId, volumeId: g.volumeId, translator: g.translator }); }
        catch (e) {
          // 读取失败不判 stale（旧译还没变），整组 failed 可重试
          result.error = '读取站点章节失败：' + authHint(e);
          store.setChapterEditState(result.ids, 'failed', { from: ['pending'], error: cut(result.error, 300) });
          result.failed = live.length;
          continue;
        }
        const { client, dto, jp, zh } = read;
        check?.();
        if (expected) checkPendingRows(store, approved);

        if (zh.length !== jp.length) {
          store.setChapterEditState(result.ids, 'failed', { from: ['pending'], error: `站点契约异常：原文 ${jp.length} 段 / 旧译 ${zh.length} 段` });
          result.failed = live.length;
          result.error = '站点契约异常：原文与旧译段数不符';
          continue;
        }

        // 原文变了 → 该行基于的旧快照失效，单行 stale（同章不同批次提案可能带不同 hash）
        const currentHash = sourceHashOf(jp);
        const hashOk = [];
        for (const r of live) {
          if (String(r.sourceHash || '') !== currentHash) {
            store.setChapterEditState([r.id], 'stale', { from: ['pending'], error: 'source_changed' });
            result.stale += 1;
          } else {
            hashOk.push(r);
          }
        }
        if (hashOk.length === 0) {
          result.code = 'source_changed';
          result.error = '站点原文已变化，请重新提案';
          continue;
        }

        // 逐行 oldText 校验：不一致的行 stale 跳过
        const usable = [];
        for (const r of hashOk) {
          const siteOld = String(zh[r.lineNo - 1] == null ? '' : zh[r.lineNo - 1]);
          if (r.lineNo < 1 || r.lineNo > jp.length || siteOld !== String(r.oldText || '')) {
            store.setChapterEditState([r.id], 'stale', { from: ['pending'], error: 'oldText_changed' });
            result.stale += 1;
          } else {
            usable.push(r);
          }
        }
        if (expected && (chapterSnapshot(dto) !== expected || usable.length !== approved.length)) {
          result.code = 'chapter_changed';
          result.error = '复核后原文、旧译或术语表已变化，未上传';
          continue;
        }
        if (usable.length === 0) continue;

        // 术语表标记语义：有旧译但 oldGlossaryId 与当前不一致 → 整章会被标成「当前术语表产出」，需 force
        const glossaryId = dto.glossaryId == null ? '' : String(dto.glossaryId);
        const oldGlossaryId = dto.oldGlossaryId == null ? '' : String(dto.oldGlossaryId);
        const translatedBefore = zh.filter((z) => typeof z === 'string' && z !== '').length;
        if (!force && translatedBefore > 0 && oldGlossaryId !== glossaryId) {
          result.code = 'glossary_mismatch';
          result.error = '整章旧译的术语表与当前不一致；上传会把整章旧译标记为当前术语表产出，确认后请带 force 重发';
          result.ids = usable.map((r) => r.id);   // UI 只重发这些仍 pending 的行
          continue;
        }

        // 构造完整长度数组：其余行保持站点旧译/空串，不留 undefined 洞
        const paragraphsZh = jp.map((_, i) => String(zh[i] == null ? '' : zh[i]));
        for (const r of usable) paragraphsZh[r.lineNo - 1] = String(r.newText == null ? '' : r.newText);
        for (const r of usable) uploading.add(r.id);
        try {
          await client.uploadChapter(book, g.chapterId, { glossaryId: dto.glossaryId, paragraphsZh }, g.translator, g.volumeId);
        } catch (e) {
          const msg = '上传失败：' + authHint(e);
          store.setChapterEditState(usable.map((r) => r.id), 'failed', { from: ['pending'], error: cut(msg, 300) });
          result.failed = usable.length;
          result.error = msg;
          continue;
        }

        store.setChapterEditState(usable.map((r) => r.id), 'applied', { from: ['pending'] });
        result.applied = usable.length;
        result.ids = usable.map((r) => r.id);

        // 已发出的写入不可撤回。自动批次要求全章回读一致，异常时记录实际上传数并停止后续章。
        try {
          const back = await client.getChapterTask(book, g.chapterId, g.translator, g.volumeId, { sync: false });
          if (expected && chapterSnapshot(back) !== chapterSnapshot({ ...dto, oldParagraphZh: paragraphsZh, oldGlossaryId: dto.glossaryId })) {
            result.error = '已上传，整章回读不一致，请核对站点';
            result.code = 'verify_mismatch';
          }
          const backZh = Array.isArray(back.oldParagraphZh) ? back.oldParagraphZh : [];
          for (const r of usable) {
            const actual = String(backZh[r.lineNo - 1] == null ? '' : backZh[r.lineNo - 1]);
            const expect = paragraphsZh[r.lineNo - 1];
            if (actual !== expect) result.verifyMismatch.push({ n: r.lineNo, expect: cut(expect, 200), actual: cut(actual, 200) });
          }
        } catch (e) {
          if (expected) { result.code = 'verify_failed'; result.error = '已上传，回读失败：' + authHint(e); }
        }
      } finally {
        if (lock) for (const r of g.rows) uploading.delete(r.id);
        if (lock) { try { lock.release(); } catch { /* janitor 兜底 */ } }
      }
    }
    return results;
  }

  return { propose, list, summary: (bookKey = '') => store.reviewSummary(bookKey), context, editText, reject, reopen, apply, STATES };
}
