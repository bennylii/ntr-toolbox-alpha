// daemon/agent-tools-write.mjs —— Agent 执行/写入工具（A3）：管线派发 + 术语写入/回滚 + 规则/提示词 + 审校提案
// 审批：写站点或改本地配置的工具都带 requiresApproval（manual 模式下先出 decision，预览含真实 diff）；
//       只读 / 仅本地队列写入（propose_chapter_edits、close_proposal、run_check 等）自动执行。
//       例外说明：propose_chapter_edits 只写本地 chapter_edits、不写站点，因此不加审批——
//       自动审校单独授权，由审校服务按已复核的快照应用。
// 依赖注入：ctx.deps = { engine, makeClient, enqueue, crawler?, review? }
import { planImport, applyImport, toLgGlossary, restoreSnapshot } from './glossary-io.mjs';
import { CRAWLER_PROVIDER_IDS } from './crawler-service.mjs';
import { acquireBookLock } from './book-lock.mjs';
import { createReviewService, sourceHashOf } from './review-service.mjs';
import { reviewTool } from './review-batch.mjs';

const cut = (text, n) => {
  const s = String(text == null ? '' : text);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

export function createWriteTools() {
  const getDeps = (ctx) => {
    const deps = ctx && ctx.deps;
    if (!deps || !deps.makeClient) throw Object.assign(new Error('Agent 依赖未装配（makeClient）'), { code: 'deps_unavailable' });
    return deps;
  };
  const getBook = (store, key) => {
    const book = store.getBook(String(key || ''));
    if (!book) throw Object.assign(new Error(`book 不存在：${key || '(空)'}`), { code: 'book_not_found' });
    return book;
  };
  // 审校服务：index.mjs 注入同一个实例；测试/CLI 没注入时按 ctx 惰性建一个（无需改装配）
  const getReview = (ctx) => {
    const deps = getDeps(ctx);
    if (deps.review) return deps.review;
    if (!ctx.__review) ctx.__review = createReviewService({ store: ctx.store, makeClient: deps.makeClient, log: (ctx.log || console) });
    return ctx.__review;
  };
  const runQueued = async (ctx, job, bookKey, options) => {
    const deps = getDeps(ctx);
    if (typeof deps.enqueue !== 'function') throw Object.assign(new Error('任务队列未装配'), { code: 'queue_unavailable' });
    const { id, done } = deps.enqueue({ bookKey, job, options, signal: ctx.signal, reviewBatch: ctx.reviewBatch });
    const item = await done;
    return { jobId: id, state: item.state, error: item.error || '', stats: item.stats || null };
  };

  // sync_source 共用守卫：web + 六源站 + 爬虫已装配；scope/chapterId/force 参数归一
  const syncSourceArgs = (ctx, args) => {
    const deps = getDeps(ctx);
    const scope = String(args.scope || '').trim();
    if (!['meta', 'chapter'].includes(scope)) {
      throw Object.assign(new Error("scope 必须是 'meta' 或 'chapter'"), { code: 'bad_arguments' });
    }
    let chapterId = '';
    if (scope === 'chapter') {
      chapterId = String(args.chapterId || '').trim();
      if (!chapterId) throw Object.assign(new Error("scope=chapter 时必须提供 chapterId（先用 list_chapters 拿到）"), { code: 'bad_arguments' });
    } else if (args.chapterId !== undefined) {
      throw Object.assign(new Error("scope=meta 时不接受 chapterId"), { code: 'bad_arguments' });
    }
    const book = getBook(ctx.store, args.book);
    if (book.kind !== 'web' || !CRAWLER_PROVIDER_IDS.includes(String(book.providerId))) {
      throw Object.assign(new Error(`sync_source 只支持 web 六源站（${CRAWLER_PROVIDER_IDS.join('/')}），当前书：${book.key}`), { code: 'bad_arguments' });
    }
    const crawler = deps.crawler;
    if (!crawler || typeof crawler.syncChapter !== 'function') {
      throw Object.assign(new Error('爬虫服务未装配（daemon 需配置 auto-novel 路径并重启）'), { code: 'crawler_unavailable' });
    }
    return { deps, scope, chapterId, book, crawler, force: args.force === true };
  };

  return [
    reviewTool,
    {
      name: 'run_check',
      description: '对一本书跑只读质检（七码：假名残留/相似度/术语未落地/标点/缺译/保留段/重试阈值）。propose=true 时把命中样例生成提案。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string' },
          propose: { type: 'boolean', description: '默认 false' },
          limit: { type: 'number', description: '样例上限，默认 20' },
        },
        required: ['book'],
      },
      async execute(args, ctx) {
        getBook(ctx.store, args.book);
        return runQueued(ctx, 'check', String(args.book), {
          propose: args.propose === true,
          limit: Math.min(50, Math.max(1, Math.floor(Number(args.limit) || 20))),
        });
      },
    },
    {
      name: 'propose_chapter_edits',
      changedScopes: r => r.created > 0 ? [['reviews', r.book], ['reviews', '']] : [],
      description: '把个别行的修句/补译作为审校提案写入本地队列（chapter_edits），可在审校页手动应用或授权 delegate_review 复核应用。'
        + '**不写站点**：本工具只读取站点旧译做校验快照，不上传任何译文；也没有 apply/write_chapter 工具。'
        + '两种输入二选一：edits:[{n,text}] 定点修句（n 从 1 开始，可用 read_chapter 拿段号），或 full 整章译文（行数必须与原文段数一致，只对差异行建提案）。'
        + '批量整章重译请用 run_translate，不要用本工具。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string', description: '书的 key（先用 list_books）' },
          chapterId: { type: 'string', description: '章节 id（先用 list_chapters）' },
          volumeId: { type: 'string', description: '文库必填：卷 id；web 忽略' },
          translator: { type: 'string', description: '译者，默认 gpt' },
          edits: {
            type: 'array',
            description: '定点修改（与 full 二选一）；text 是建议译文',
            items: { type: 'object', properties: { n: { type: 'number' }, text: { type: 'string' } }, required: ['n', 'text'] },
          },
          full: { type: 'string', description: '整章译文（与 edits 二选一），按 \\n 分行；未改动的行不会进队列' },
          note: { type: 'string', description: '可选：给审校人的备注（问题类型/依据）' },
        },
        required: ['book', 'chapterId'],
      },
      // 只写本地队列，不写站点。
      requiresApproval: false,
      async execute(args, ctx) {
        const svc = getReview(ctx);
        const bookKey = String(args.book || '');
        const r = await svc.propose({
          book: bookKey,
          chapterId: String(args.chapterId || ''),
          volumeId: String(args.volumeId || ''),
          translator: String(args.translator || 'gpt'),
          edits: args.edits,
          full: args.full,
          note: String(args.note || ''),
          source: 'agent',
          agentSession: String((ctx && ctx.sessionId) || ''),
        });
        const deps = getDeps(ctx);
        const uiBase = String((deps && deps.uiBase) || '');
        return {
          ok: true,
          book: r.book, chapterId: r.chapterId, created: r.count, skipped: r.skipped,
          ids: r.ids, pending: r.pending,
          uiUrl: uiBase ? uiBase + '/ui#review' : '',
          next: '提案已进入控制台「审校」页，本工具不会写站点。用户要求自动审校时可将 ids 交给 delegate_review 复核并应用。'
            + (uiBase ? '' : '（当前是 CLI 模式，打开控制台 /ui#review 查看）'),
        };
      },
    },
    {
      name: 'run_translate',
      description: '给一本书补翻/重翻章节（把译文上传到站点，属于写操作，需要用户审批）。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string' },
          level: { type: 'string', description: 'expire（默认）/ normal / all' },
          maxChapters: { type: 'number', description: '本次最多上传 N 章，默认 0=不限' },
        },
        required: ['book'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const book = getBook(ctx.store, args.book);
        const level = ['expire', 'normal', 'all'].includes(args.level) ? args.level : 'expire';
        return {
          action: '翻译并上传译文',
          book: book.key, title: book.title || '', level,
          maxChapters: Math.max(0, Math.floor(Number(args.maxChapters) || 0)),
          note: '单队列串行执行；上传的段落数必须与原文一致。',
        };
      },
      async execute(args, ctx) {
        const level = ['expire', 'normal', 'all'].includes(args.level) ? args.level : 'expire';
        return runQueued(ctx, 'translate', String(args.book), {
          level,
          ...(ctx.reviewBatch ? { onlyChapter: { chapterId: args.chapterId, volumeId: args.volumeId, expected: ctx.expected }, translatorId: 'gpt', syncSource: false } : {}),
          maxChapters: Math.max(0, Math.floor(Number(args.maxChapters) || 0)),
        });
      },
    },
    {
      name: 'sync_source',
      changedScopes: r => !r.changed ? [] : [r.scope === 'chapter' ? ['chapter', r.book, '', r.chapterId] : ['catalog', r.book]],
      description: '用官方爬虫同步源站原文到站点（只同步原文，不翻译不上传译文）：scope=meta 同步目录（仅追加），'
        + 'scope=chapter 抓单章正文写回站点。写站点操作，需要用户审批。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string' },
          scope: { type: 'string', description: 'meta（目录，仅追加）/ chapter（单章正文）' },
          chapterId: { type: 'string', description: 'scope=chapter 必填：章节 id（先用 list_chapters 拿到）' },
          force: { type: 'boolean', description: '仅 chapter：true=覆盖站点已有原文（先 PUT 后 POST），默认 false=已存在则跳过' },
        },
        required: ['book', 'scope'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const { scope, chapterId, book, crawler, force } = syncSourceArgs(ctx, args);
        const status = typeof crawler.status === 'function' ? crawler.status() : {};
        return {
          action: scope === 'chapter' ? `同步源站原文（章 ${chapterId}）` : '同步源站元数据/目录（仅追加）',
          book: book.key, title: book.title || '', scope,
          ...(scope === 'chapter' ? { chapterId, overwrite: force } : {}),
          crawler: { transport: status.effectiveTransport || '?', addonConnected: status.addonConnected === true },
          note: '只写原文，不上传译文；force=false 时站点已有源文则跳过。',
          ...(force ? { warn: 'force=true 会覆盖站点已有原文' } : {}),
        };
      },
      async execute(args, ctx) {
        const { scope, chapterId, book, crawler, force } = syncSourceArgs(ctx, args);
        const client = getDeps(ctx).makeClient(book);
        // 书锁：与翻译/其它运行器同书互斥（agent-sync holder；异常路径 finally 释放）
        const lock = acquireBookLock({ store: ctx.store, bookKey: book.key, role: 'agent-sync' });
        try {
          if (scope === 'chapter') {
            let sourceHash;
            const beforeWrite = ctx.reviewBatch && (lines => {
              ctx.reviewBatch.check();
              sourceHash = sourceHashOf(lines);
            });
            const result = await crawler.syncChapter({ providerId: book.providerId, novelId: book.novelId, chapterId, client, force, signal: ctx.signal, beforeWrite });
            if (result.action === 'error') {
              throw Object.assign(new Error(`源文写入失败（HTTP ${result.status || '?'}${result.reason ? `：${result.reason}` : ''}）`), { code: 'site_write_failed' });
            }
            return {
              book: book.key, scope, chapterId,
              action: result.action, changed: result.action === 'created' || result.action === 'updated',
              paragraphs: result.paragraphs, force, ...(sourceHash ? { sourceHash } : {}),
              next: '用 read_chapter 重新读取核对原文；需要补翻时另调 run_translate（会再次审批）。',
            };
          }
          const result = await crawler.syncMeta({ providerId: book.providerId, novelId: book.novelId, client });
          if (result.action === 'error') {
            throw Object.assign(new Error(`目录写入失败（HTTP ${result.status || '?'}${result.reason ? `：${result.reason}` : ''}）`), { code: 'site_write_failed' });
          }
          return {
            book: book.key, scope,
            action: result.action, changed: result.action === 'created' || result.action === 'updated',
            tocCount: result.tocCount,
            ...(result.reason ? { reason: result.reason } : {}),
            next: '用 list_chapters 查看目录；新章需要原文时逐章 sync_source(scope=chapter)。',
          };
        } finally {
          lock.release();
        }
      },
    },
    {
      name: 'run_glossary',
      description: '跑一遍术语管线（提取→核实→回扫→直写/提案）。干净的纯新增会直接写入站点术语表（写操作，需要审批），其余进提案。',
      parameters: { type: 'object', properties: { book: { type: 'string' } }, required: ['book'] },
      requiresApproval: true,
      async preview(args, ctx) {
        const book = getBook(ctx.store, args.book);
        return { action: '术语管线（可能直写术语表）', book: book.key, title: book.title || '', note: '写入前自动快照；不达标条目进提案。' };
      },
      async execute(args, ctx) {
        return runQueued(ctx, 'glossary', String(args.book), {});
      },
    },
    {
      name: 'glossary_apply',
      description: '把一批术语条目写入站点术语表（值格式 = dst + " #备注"）。写前给出新增/更新/拦截 diff，写入走快照 + 全量替换 + 回读校验；需要用户审批。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string' },
          entries: {
            type: 'array',
            description: '条目数组',
            items: {
              type: 'object',
              properties: {
                src: { type: 'string' }, dst: { type: 'string' }, info: { type: 'string', description: '备注（≤8 字）' },
              },
              required: ['src', 'dst'],
            },
          },
          note: { type: 'string' },
        },
        required: ['book', 'entries'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const client = deps.makeClient(book);
        const current = await client.getGlossary(book);
        const entries = (Array.isArray(args.entries) ? args.entries : []).map((e) => ({
          src: String((e && e.src) || ''), dst: String((e && e.dst) || ''), info: String((e && e.info) || ''), regex: false, caseSensitive: false,
        }));
        const plan = planImport({ entries, currentGlossary: current, engine: deps.engine });
        return {
          action: '写入站点术语表', book: book.key,
          currentCount: Object.keys(current).length,
          additions: plan.additions.slice(0, 20), additionsTotal: plan.additions.length,
          updates: plan.updates.slice(0, 20), updatesTotal: plan.updates.length,
          skipped: plan.skipped.map((s) => ({ src: s.src, reasons: s.reasons })),
          same: plan.same.length,
          note: '写入前自动快照；被拦截条目不会写入。',
        };
      },
      async execute(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const client = deps.makeClient(book);
        const current = await client.getGlossary(book);
        const entries = (Array.isArray(args.entries) ? args.entries : []).map((e) => ({
          src: String((e && e.src) || ''), dst: String((e && e.dst) || ''), info: String((e && e.info) || ''), regex: false, caseSensitive: false,
        }));
        const plan = planImport({ entries, currentGlossary: current, engine: deps.engine });
        const result = await applyImport({ store: ctx.store, client, book, plan, currentGlossary: current, note: String(args.note || 'agent 写入') });
        return { ...result, skipped: plan.skipped.map((s) => ({ src: s.src, reasons: s.reasons })) };
      },
    },
    {
      name: 'glossary_rollback',
      description: '把站点术语表回滚到某个快照（list_snapshots 查看 id）。写前自动为当前状态再存一份快照；需要用户审批。',
      parameters: {
        type: 'object',
        properties: { book: { type: 'string' }, snapshotId: { type: 'number' } },
        required: ['book', 'snapshotId'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const book = getBook(ctx.store, args.book);
        const snap = ctx.store.getSnapshot(Number(args.snapshotId));
        if (!snap) throw Object.assign(new Error(`快照不存在：${args.snapshotId}`), { code: 'snapshot_not_found' });
        return {
          action: '回滚站点术语表', book: book.key, snapshotId: snap.id, snapshotAt: snap.at, note: snap.note,
          targetCount: Object.keys(snap.glossary || {}).length,
          targetHead: Object.entries(snap.glossary || {}).slice(0, 10),
        };
      },
      async execute(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const client = deps.makeClient(book);
        return restoreSnapshot({ store: ctx.store, client, book, snapshotId: args.snapshotId });
      },
    },
    {
      name: 'export_glossary',
      description: '把站点术语表导出为 LG JSON（数组，含 src/dst/info）。只读。',
      parameters: { type: 'object', properties: { book: { type: 'string' } }, required: ['book'] },
      async execute(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const current = await deps.makeClient(book).getGlossary(book);
        const list = toLgGlossary(current, deps.engine);
        return { book: book.key, count: list.length, glossary: list };
      },
    },
    {
      name: 'import_glossary',
      description: '导入 LG JSON 术语表（数组或 {src:dst} 映射）。apply=false 时只回 diff；apply=true 时写入站点（需要审批）。regex 条目会分流到本地规则（默认禁用）。',
      parameters: {
        type: 'object',
        properties: {
          book: { type: 'string' },
          json: { type: 'string', description: 'LG JSON 文本' },
          apply: { type: 'boolean', description: '默认 false（只回 diff）' },
          propose: { type: 'boolean', description: 'apply=false 时把拦截/更新条目存成提案' },
        },
        required: ['book', 'json'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const client = deps.makeClient(book);
        const current = await client.getGlossary(book);
        const { parseLgGlossary } = await import('./glossary-io.mjs');
        const parsed = parseLgGlossary(String(args.json || ''));
        const plan = planImport({ entries: parsed.entries, currentGlossary: current, engine: deps.engine });
        return {
          action: args.apply === false ? '导入（只出 diff，不写入）' : '导入并写入站点术语表',
          book: book.key, entries: parsed.entries.length,
          additions: plan.additions.length, updates: plan.updates.length, same: plan.same.length,
          skipped: plan.skipped.map((s) => ({ src: s.src, reasons: s.reasons })),
          regexRules: plan.regexRules.length,
          note: args.apply === false ? '不写站点' : '写入前自动快照 + 回读校验；regex 条目入本地规则（默认禁用）。',
        };
      },
      async execute(args, ctx) {
        const deps = getDeps(ctx);
        const book = getBook(ctx.store, args.book);
        const client = deps.makeClient(book);
        const current = await client.getGlossary(book);
        const { parseLgGlossary } = await import('./glossary-io.mjs');
        const parsed = parseLgGlossary(String(args.json || ''));
        const plan = planImport({ entries: parsed.entries, currentGlossary: current, engine: deps.engine });
        let regexRuleIds = [];
        if (args.apply !== false && plan.regexRules.length > 0) {
          for (const r of plan.regexRules) {
            regexRuleIds.push(ctx.store.addRule({ bookKey: '', kind: 'pre_replacement', pattern: r.src, replacement: r.dst, regex: 1, enabled: 0, note: 'agent 导入（默认禁用）' }));
          }
        }
        if (args.apply === false) {
          if (args.propose === true && (plan.skipped.length > 0 || plan.updates.length > 0)) {
            ctx.store.addProposal({
              bookKey: book.key, kind: 'import',
              entries: [...plan.skipped.map((s) => ({ src: s.src, dst: s.dst, type: s.info, suspect: s.reasons }))],
              note: 'agent 导入待审',
            });
          }
          return { applied: 0, additions: plan.additions.length, updates: plan.updates.length, same: plan.same.length, skipped: plan.skipped.length, regexRules: plan.regexRules.length, regexRuleIds: [] };
        }
        const result = await applyImport({ store: ctx.store, client, book, plan, currentGlossary: current, note: 'agent 导入' });
        return { ...result, skipped: plan.skipped.map((s) => ({ src: s.src, reasons: s.reasons })), regexRuleIds };
      },
    },
    {
      name: 'set_rule',
      description: '新增一条文本处理规则（pre/post 替换或保留段）。改本地配置，需要审批。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', description: 'pre_replacement / post_replacement / text_preserve' },
          pattern: { type: 'string' },
          replacement: { type: 'string' },
          regex: { type: 'boolean' },
          case_sensitive: { type: 'boolean' },
          priority: { type: 'number', description: '默认 100，越小越先执行' },
          bookKey: { type: 'string', description: '留空 = 全局' },
        },
        required: ['kind', 'pattern'],
      },
      requiresApproval: true,
      async preview(args) {
        return { action: '新增规则', kind: args.kind, pattern: cut(args.pattern, 120), replacement: cut(args.replacement, 120), regex: args.regex === true, case_sensitive: args.case_sensitive === true, priority: Number(args.priority) || 100, bookKey: String(args.bookKey || '') };
      },
      async execute(args, ctx) {
        if (!['text_preserve', 'pre_replacement', 'post_replacement'].includes(String(args.kind))) {
          throw Object.assign(new Error('kind 不合法'), { code: 'bad_arguments' });
        }
        const id = ctx.store.addRule({
          bookKey: String(args.bookKey || ''),
          kind: String(args.kind),
          pattern: String(args.pattern),
          replacement: String(args.replacement == null ? '' : args.replacement),
          regex: args.regex === true ? 1 : 0,
          case_sensitive: args.case_sensitive === true ? 1 : 0,
          priority: Number(args.priority) || 100,
          note: 'agent',
        });
        return { id };
      },
    },
    {
      name: 'delete_rule',
      description: '删除一条文本处理规则（按 id）。需要审批。',
      parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
      requiresApproval: true,
      async preview(args, ctx) {
        const rule = ctx.store.listRules().find((r) => r.id === Number(args.id));
        if (!rule) throw Object.assign(new Error(`规则不存在：${args.id}`), { code: 'rule_not_found' });
        return { action: '删除规则', rule: { id: rule.id, kind: rule.kind, pattern: cut(rule.pattern, 120), bookKey: rule.bookKey || '' } };
      },
      async execute(args, ctx) {
        ctx.store.deleteRule(Number(args.id));
        return { ok: true };
      },
    },
    {
      name: 'set_prompt',
      description: '设置某本书（或全局）的提示词模板槽位（prefix/base/thinking/suffix）。base 必须含 {format_rules}。需要审批。',
      parameters: {
        type: 'object',
        properties: {
          bookKey: { type: 'string', description: '留空 = 全局' },
          slot: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['slot', 'text'],
      },
      requiresApproval: true,
      async preview(args, ctx) {
        const bookKey = String(args.bookKey || '');
        const current = ctx.store.listPrompts(bookKey).find((r) => r.slot === args.slot && (r.bookKey || '') === bookKey);
        return {
          action: '设置提示词模板', bookKey: bookKey || '(全局)', slot: String(args.slot),
          currentHead: cut(current ? current.text : '(默认)', 200),
          newHead: cut(args.text, 400),
          warn: String(args.slot) === 'base' && !String(args.text || '').includes('{format_rules}') ? 'base 缺少 {format_rules}，运行时将回退默认模板' : '',
        };
      },
      async execute(args, ctx) {
        const { PROMPT_SLOTS } = await import('./prompt.mjs');
        if (!PROMPT_SLOTS.includes(String(args.slot))) throw Object.assign(new Error('slot 不合法'), { code: 'bad_arguments' });
        ctx.store.setPrompt(String(args.bookKey || ''), String(args.slot), String(args.text == null ? '' : args.text));
        return { ok: true };
      },
    },
    {
      name: 'close_proposal',
      description: '关闭（标记为已处理）一条提案。仅改本地状态，自动执行。',
      parameters: { type: 'object', properties: { id: { type: 'number' }, status: { type: 'string', description: 'closed（默认）/ rejected' } }, required: ['id'] },
      async execute(args, ctx) {
        const proposal = ctx.store.getProposal(args.id);
        if (!proposal) throw Object.assign(new Error(`提案不存在：${args.id}`), { code: 'proposal_not_found' });
        ctx.store.setProposalStatus(proposal.id, String(args.status || 'closed'));
        return { id: proposal.id, status: String(args.status || 'closed') };
      },
    },
  ];
}
