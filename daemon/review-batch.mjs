// 一次授权只对应一本书和一组明确的 GPT 章节或待审行。子 Agent 的回执只能影响行级判断。
import { chapterSnapshot, checkPendingRows, sourceHashOf } from './review-service.mjs';
import { createReviewSubagent, editableLine, validLine } from './review-subagent.mjs';
import { glossaryMisses } from './quality.mjs';
import { requestAuth } from './auth-request.mjs';

const actions = {
  sync_source: '补齐缺失原文', run_glossary: '全书提取并发布已核实的新词',
  run_translate: '翻译并上传未译或术语过期的整章', apply: '自动批准并应用通过两轮复核的修订',
};
const invalid = message => Object.assign(new Error(message), { code: 'bad_arguments' });
const ident = c => JSON.stringify([c.volumeId || '', c.chapterId]);
const label = c => [c.volumeId, c.chapterId].filter(Boolean).join(' / ');
const activeBooks = new Map();
export const reviewBusy = book => activeBooks.has(book);
export const reviewRunning = (sessionId, batchId) => [...activeBooks.values()].some(active =>
  active.sessionId === sessionId && (!batchId || active.batchId === batchId));

export function planReview(args, store, boundBook = '') {
  const book = store.getBook(String(args?.book || ''));
  if (!book || (boundBook && book.key !== boundBook)) throw invalid('请选择当前会话绑定的书');
  const allowed = args.actions;
  if (!Array.isArray(allowed) || allowed.some(k => typeof k !== 'string' || !Object.hasOwn(actions, k))) throw invalid('请明确选择授权操作');
  const ids = args.ids ?? [];
  const requested = args.chapters ?? [];
  if (!Array.isArray(ids) || !Array.isArray(requested) || Boolean(ids.length) === Boolean(requested.length)) {
    throw invalid('请指定章节或勾选待审项，二选一');
  }
  if (ids.length > 1000 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw invalid('待审项编号无效或超过 1000 条');
  if (ids.length && allowed.some(k => k !== 'apply')) throw invalid('选中提案只允许复核和应用，不可重翻或更改术语与原文');
  const selected = store.getChapterEditsByIds(ids);
  if (selected.length !== ids.length || selected.some(r => r.bookKey !== book.key || r.state !== 'pending' || r.translator !== 'gpt')) {
    throw invalid('只能选择同一本书的待审 GPT 提案，请刷新后检查');
  }
  const scoped = new Map();
  for (const c of ids.length ? selected : requested) {
    const volumeId = c?.volumeId ?? '';
    if (typeof c?.chapterId !== 'string' || !c.chapterId.trim() || c.chapterId.trim() !== c.chapterId || typeof volumeId !== 'string'
      || (book.kind === 'wenku' ? !volumeId.trim() : volumeId !== '')) throw invalid('章节 ID 或卷 ID 无效，文库需指定卷');
    const key = ident(c);
    if (!scoped.has(key)) scoped.set(key, { chapterId: c.chapterId, volumeId, rows: [] });
    else if (!ids.length) throw invalid('请移除重复章节');
    if (ids.length) scoped.get(key).rows.push(c);
  }
  const chapters = [...scoped.values()];
  const permissions = [...new Set(allowed)];
  const origin = store.bookOrigin(book);
  const summary = [`${book.title || book.key}（${book.key}）· GPT · ${origin}`,
    `范围共 ${chapters.length} 章`, permissions.length ? `允许写入 ${permissions.map(k => actions[k]).join('、')}` : '仅本地提案，不写站点',
    ids.length ? `只复核选中 ${ids.length} 条提案（${ids.map(id => '#' + id).join('、')}）` : '逐句校对并复核章内待审提案',
    chapters.map(label).join('、')].join('\n');
  return { batchId: crypto.randomUUID(), book, origin, chapters, selectedOnly: Boolean(ids.length), allowed: permissions, summary };
}

export const reviewTool = {
  name: 'delegate_review',
  description: '调起独立子 Agent 按目录逐章逐句审校 GPT 译文。传 chapters（文库带卷）或已有待审 ids。actions 只填用户指定的操作，空数组只生成提案。应用修订由用户在审校页授权一次，随后自动完成两轮复核与获准的写入。',
  parameters: { type: 'object', properties: {
    book: { type: 'string' }, ids: { type: 'array', items: { type: 'integer' } },
    chapters: { type: 'array', items: { type: 'object', properties: { chapterId: { type: 'string' }, volumeId: { type: 'string' } }, required: ['chapterId'] } },
    actions: { type: 'array', description: Object.entries(actions).map(([id, text]) => `${id} ${text}`).join('，') + '。传 ids 时只允许 apply 或空数组。', items: { type: 'string', enum: Object.keys(actions) } },
  }, required: ['book', 'actions'] },
  requiresApproval: true,
  batchApproval: planReview,
  preview(_args, ctx) {
    return { action: '授权本次子 Agent 审校', summary: ctx.reviewPlan.summary };
  },
  async execute(args, ctx) {
    const plan = ctx.reviewPlan;
    if (!plan || plan.book.key !== args.book || !ctx.deps.review) throw invalid('缺少本次审校授权或审校服务');
    if (plan.allowed.includes('apply') && typeof plan.applyReviewed !== 'function') throw invalid('请在控制台审校页授权应用本批修订');
    if (reviewBusy(plan.book.key)) throw invalid('本书有自动审校批次正在运行');
    activeBooks.set(plan.book.key, { sessionId: ctx.sessionId, batchId: plan.batchId });
    try { return await runBatch(plan, ctx); }
    finally { activeBooks.delete(plan.book.key); }
  },
  changedScopes: r => [
    ...(r.proposed || r.applied ? [['reviews', r.book], ['reviews', '']] : []),
    ...r.chapters.map(c => ['chapter', r.book, c.volumeId, c.chapterId]),
  ],
};

function orderReviewChapters(catalog, wanted, origin) {
  const missing = new Map(wanted), duplicates = new Map();
  const ordered = [];
  for (const chapter of catalog) {
    const key = ident(chapter);
    if (!wanted.has(key)) continue;
    if (missing.delete(key)) ordered.push(chapter);
    else duplicates.set(key, chapter);
  }
  if (missing.size || duplicates.size) {
    const sample = group => [...group.values()].slice(0, 4).map(label).join('、') + (group.size > 4 ? ` 等 ${group.size} 章` : '');
    const issues = [];
    if (missing.size) issues.push(`缺失章节 ${sample(missing)}`);
    if (duplicates.size) issues.push(`重复章节 ${sample(duplicates)}`);
    const size = catalog.length ? `共 ${catalog.length} 章` : '为空（0 章）';
    throw invalid(`站点 ${origin} 的目录${size}，${issues.join('，')}。请核对站点地址并重新读取目录。`);
  }
  return ordered;
}

function summaryOf(stats) {
  const state = stats.aborted ? '已停止' : stats.error ? '中断' : '完成';
  const location = stats.current ? `（${label(stats.current)}）` : '';
  return `审校${state} ${stats.completed}/${stats.total} 章${location}。新建 ${stats.proposed} 条，复核通过 ${stats.approved} 条，已应用 ${stats.applied} 条，未通过 ${stats.held} 条。` +
    `同步原文 ${stats.synced} 章，发布术语 ${stats.published} 条，翻译上传 ${stats.translated} 章。` + (stats.error || '');
}

async function runBatch(plan, ctx) {
  const { store, deps, signal, sessionId, registry } = ctx;
  const { batchId, book, chapters, selectedOnly, allowed } = plan;
  const review = deps.review;
  const client = deps.makeClient(book);
  const worker = deps.getActiveWorker?.();
  const usage = ctx.reviewUsage;
  const stats = { batchId, book: book.key, total: chapters.length, completed: 0, proposed: 0, approved: 0, applied: 0, held: 0,
    translated: 0, published: 0, synced: 0 };
  let current = null;
  const report = (phase, text, data = {}) => {
    const prefix = current && phase !== 'end' ? `[${stats.completed + 1}/${chapters.length}] ${label(current)} · ` : '';
    const event = { batchId, phase, text: prefix + text, ...data };
    store.recordReviewEvent(sessionId, event);
    ctx.onEvent({ type: 'doing', text: event.text });
  };
  const wanted = new Map(chapters.map(c => [ident(c), c]));
  // 仅实际写入才允许同轮重读。发布新词会改变所选各章的 glossaryId。
  const changedChapters = new Set();
  const subagent = (dto, chapter) => createReviewSubagent({
    chat: ctx.chat, worker, maxTokens: ctx.options.maxContextTokens, ...deps.getAgentLimits?.(), signal, report, usage, chapter, dto,
  });
  const check = () => {
    if (signal.aborted) throw new Error('已停止');
    const live = store.getBook(book.key);
    if (!live || store.bookOrigin(live) !== plan.origin) throw new Error('项目站点已变化，请重新授权');
  };
  // 只传进程内守卫。排队等待和模型调用之后、实际写入之前都要重新检查。
  const reviewBatch = {
    check,
    judgeTerms: (targets, glossary) => subagent({ glossary }).judgeTerms(targets),
    deferGlossary() {
      if (store.pendingReviewChapters(book.key).some(c => wanted.has(ident(c)))) return '选中章节有待审提案，为保留旧译的术语版本，新词已转为提案。';
      if (allowed.includes('apply') && !allowed.includes('run_translate')) return '本批未授权整章重翻，为避免旧译过期，新词已转为提案。';
      return '';
    },
  };
  const invoke = async (name, args, expected) => {
    check();
    if (!allowed.includes(name) || !registry.has(name)) throw invalid(`未授权或未装配 ${name}`);
    report('execute', actions[name], { tool: name });
    const result = await registry.get(name).execute({ book: book.key, ...args }, { ...ctx, reviewBatch, expected });
    // 已发出的上传可能在取消信号之后返回，仍计入本批实际写入量。
    if (name === 'run_translate') stats.translated += result.stats?.uploaded || 0;
    if (name === 'run_glossary') {
      stats.published += result.stats?.published || 0;
      if (result.stats?.snapshotId) stats.snapshotId = result.stats.snapshotId;
    }
    if (name === 'sync_source' && result.changed) stats.synced++;
    if (name !== 'sync_source' && (result.state !== 'done' || !result.stats || result.stats.failed || result.stats.complete === false)) {
      throw new Error(result.stats?.failures?.[0]?.error || result.stats?.error || result.error || `${name} 未完成`);
    }
    return result;
  };
  try {
    report('start', plan.summary, { book: book.key, allowed, total: stats.total });
    check();
    const catalog = await client.getChapterCatalog(book, 'gpt');
    check();
    const ordered = orderReviewChapters(catalog.chapters, wanted, plan.origin);
    if (allowed.includes('run_glossary')) {
      const { stats: g } = await invoke('run_glossary', {});
      report('glossary', `已发布 ${g.published} 个新词，${g.proposed} 个进入提案。${g.deferred || ''}`, { terms: g.terms, snapshotId: g.snapshotId, proposalId: g.proposalId });
    }
    for (const chapter of ordered) {
      const { chapterId, volumeId = '' } = chapter;
      current = { chapterId, volumeId };
      check();
      if (stats.published) changedChapters.add(current);
      report('read', `读取原文、译文和术语表 ${chapter.titleZh || chapter.titleJp || ''}`);
      const read = () => client.getChapterTask(book, chapterId, 'gpt', volumeId, { sync: false });
      let dto = await read();
      check();
      const empty = () => !dto.paragraphJp?.some(p => String(p || '').trim());
      if (empty() && allowed.includes('sync_source')) {
        const sync = await invoke('sync_source', { scope: 'chapter', chapterId, force: false });
        try { dto = await read(); }
        catch (e) { throw Object.assign(new Error('原文同步后回读失败：' + e.message), { code: e.code }); }
        if (sync.changed && sourceHashOf(dto.paragraphJp || []) !== sync.sourceHash) throw new Error('原文已上传，回读内容不一致，请核对站点');
        if (sync.changed) changedChapters.add(current);
        report('sync', `原文同步结果 ${sync.action}，回读 ${dto.paragraphJp?.length || 0} 段`);
        check();
      }
      if (empty()) throw new Error('站点缺少原文，请先同步');
      let rows = selectedOnly ? wanted.get(ident(chapter)).rows : store.pendingChapterEdits(book.key, chapterId, volumeId);
      if (new Set(rows.map(r => r.lineNo)).size !== rows.length) throw invalid('同一行有多条待审提案，请先选定其中一条');
      const untranslated = () => !dto.oldParagraphZh?.some(p => String(p || '').trim());
      const expired = () => (dto.glossaryId ?? '') !== (dto.oldGlossaryId ?? '');
      if ((untranslated() || expired()) && allowed.includes('run_translate')) {
        if (rows.length) throw new Error('本章有待审提案，整章重翻会覆盖其旧译，请先处理提案');
        const result = await invoke('run_translate', { ...current, level: 'all' }, chapterSnapshot(dto));
        if (result.stats.uploaded !== 1) throw new Error('指定章节未完成翻译上传');
        changedChapters.add(current);
        report('translate', '已翻译并上传整章，回读一致');
        dto = await read();
      }
      check();
      if (untranslated() || dto.oldParagraphZh.length !== dto.paragraphJp.length) throw new Error('章节未译或段数不一致，请先补翻');
      if (expired() && allowed.includes('apply')) throw new Error('旧译术语版本不一致，自动审校不会强制应用');
      const expected = chapterSnapshot(dto);
      const hash = sourceHashOf(dto.paragraphJp);
      checkPendingRows(store, rows);
      const stale = rows.filter(r => r.sourceHash !== hash || r.oldText !== String(dto.oldParagraphZh[r.lineNo - 1] ?? ''));
      if (stale.length) {
        store.setChapterEditState(stale.map(r => r.id), 'stale', { error: '原文或旧译已变化' });
        throw new Error(`${stale.length} 条提案的原文或旧译已变化，请重新提案`);
      }
      const agent = subagent(dto, chapter);
      if (!selectedOnly) {
        const edits = await agent.draft(rows);
        if (edits.length) {
          check();
          const proposed = await review.propose({ book: book.key, ...current, edits, agentSession: sessionId, note: '子 Agent 逐句校对' }, { expected, check });
          rows = rows.concat(store.getChapterEditsByIds(proposed.ids));
          stats.proposed += proposed.count;
          report('draft', `新提案 ${proposed.count} 条`, { edits });
        }
      }
      checkPendingRows(store, rows);
      const first = await agent.judge(rows);
      const passed = new Set(first.filter(v => v.approve).map(v => v.id));
      const second = await agent.judge(rows.filter(r => passed.has(r.id)), true);
      const votes = new Map([...first, ...second].map(v => [v.id, v]));
      const approved = [];
      check();
      checkPendingRows(store, rows);
      const decisions = rows.map(r => {
        const vote = votes.get(r.id);
        const jp = dto.paragraphJp[r.lineNo - 1];
        let reason = vote.reason;
        let accepted = vote.approve;
        if (!validLine(r.newText) || !editableLine(jp) || r.newText === r.oldText) {
          accepted = false; reason = '空译、非正文行或无有效改动';
        } else if (glossaryMisses(jp, r.newText, dto.glossary, deps.engine).length) {
          accepted = false; reason = '新译未落实原文命中的术语';
        }
        if (accepted) approved.push(r);
        return { id: r.id, n: r.lineNo, oldText: r.oldText, text: r.newText, accepted, reason };
      });
      stats.approved += approved.length;
      stats.held += rows.length - approved.length;
      report('decision', `通过 ${approved.length} 条，保留待审 ${rows.length - approved.length} 条`, { first, second, decisions });
      if (approved.length && allowed.includes('apply')) {
        check();
        const [result] = await plan.applyReviewed({ ids: approved.map(r => r.id) }, { expected, approved, check });
        stats.applied += result?.applied || 0;
        if (result?.error || result?.applied !== approved.length || result.verifyMismatch.length) {
          throw Object.assign(new Error(result?.error || '未能确认全部修订已应用'), { code: result?.code || 'apply_failed' });
        }
        changedChapters.add(current);
        report('apply', `已应用 ${result.applied} 条，整章回读一致`, { ids: result.ids });
      }
      report('chapter', rows.length ? '本章审校完成' : '本章无需调整');
      stats.completed++;
    }
    current = null;
    check();
    return { ...stats, summary: summaryOf(stats), chapters: [...changedChapters] };
  } catch (e) {
    if (e.code === 'unauthorized' || (!['forbidden', 'review_model'].includes(e.code) && /\bHTTP\s*401\b|\b401 Unauthorized\b/.test(e.message))) requestAuth(store, { ua: 'daemon/auto-review' });
    stats.current = current;
    stats.aborted = signal.aborted;
    const message = String(e.message || e).slice(0, 600);
    stats.error = stats.aborted && !/回读|已上传|写入失败|上传失败/.test(message) ? '' : message;
    throw Object.assign(new Error(stats.error || '已停止'), {
      code: stats.aborted ? 'aborted' : (e.code || 'review_failed'), reviewStats: { ...stats, summary: summaryOf(stats) },
    });
  } finally {
    report('end', summaryOf(stats), { stats, usage });
  }
}
