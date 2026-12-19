// daemon/translate-pipeline.mjs —— GPT 翻译 worker（站点工作区浏览器 worker 的 Node 替代）
// 流程：getTranslateTask → pin glossaryUuid → 逐章：chapter-task → 分段翻译（段缓存落库，经全局调度器）
//        → 合并 → 上传（带当前 glossaryId）→ 进度落库 → 丢弃本章文本
// 语义与站点一致：expire/normal/all 档位、oldGlossaryId === glossaryId 的章节跳过、401 → need-auth。
// 内存纪律：段落/译文只在单章作用域内存在，上传后随作用域释放（工作区泄漏的正面修复）。
// 调度纪律：所有 LLM 请求经 LlmScheduler（默认全局单线程）；本次 run 的选项以参数覆盖，不改共享配置。
import crypto from 'node:crypto';
import {
  segmentLines, segmentLinesByLength, translateSegment,
  splitEmptyParagraphs, mergeEmptyParagraphs, splitSakuraParagraphs, mergeSakuraParagraphs,
  collectContextLines, truncateContextPairs, activeGlossaryPairs,
  hasTranslatableText,
} from './translate.mjs';
import { selectTargets } from './workspace-task.mjs';
import { LlmScheduler } from './scheduler.mjs';
import { resolveWorkerId, POOL_WORKER_ID } from './worker-pool.mjs';
import { processorFromStore } from './processors.mjs';
import { templateFromStore, renderSystemPrompt } from './prompt.mjs';
import { acquireBookLock } from './book-lock.mjs';
import { requestAuth } from './auth-request.mjs';
import { chapterSnapshot } from './review-service.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const splitReasonLabel = { refused: '拒译', truncated: '截断', missing: '缺行' };

export class TranslationPipeline {
  constructor({ store, engine, workers, scheduler, makeClient, log = console, options = {} }) {
    this.store = store;
    this.engine = engine;
    this.workers = workers || [];
    this.makeClient = makeClient;
    this.log = log;
    this.options = {
      translatorId: 'gpt',
      level: 'expire',        // expire | normal | all
      concurrency: 2,         // 段级并发（受调度器全局在途上限约束）
      maxChapters: 0,         // >0 时本次最多上传 N 章（测试钩子/小步快跑）
      startIndex: 0,
      endIndex: 65535,
      volumeId: '',           // 仅文库：只跑指定卷
      segmentMode: 'gpt',     // gpt = 现有 1500 字/30 行；sakura = 旧 Sakura 分段 + 前段对照
      segLength: 500,         // sakura 模式的分段字符上限
      segMaxLines: 0,         // sakura 模式的分段行数上限（0 = 旧行为不限；工作区传 20）
      prevSegLength: 1000,    // sakura 模式的前文对照总字符预算（原文+译文合计；0 = 关闭）
      rssLimitMB: 2048,
      timeoutMs: 300000,
      ...options,
    };
    this.scheduler = scheduler || new LlmScheduler({
      engine,
      store,
      log,
      options: { timeoutMs: this.options.timeoutMs, workers: this.workers },
    });
  }

  memoryOk(limitMB) {
    return process.memoryUsage().rss / 1e6 <= (limitMB || this.options.rssLimitMB);
  }

  // 目标筛选（与站点 TranslateWeb/Wenku 的档位语义一致；workspace 另带区间/卷）
  planTargets(toc, { glossaryUuid, volumeId, level, kind = 'web', startIndex = 0, endIndex = 65535 }) {
    return selectTargets(toc, { glossaryUuid, volumeId, level, kind, startIndex, endIndex });
  }

  // 解析本次运行的端点/子池策略（runBook 与 dryRunChapter 共用）
  #resolveWorkerPlan(opt) {
    const schedulerWorkers = Array.isArray(this.scheduler.workers) ? this.scheduler.workers : [];
    const rawSubpool = Array.isArray(opt.workerIds)
      ? opt.workerIds.map((x) => String(x || '').trim()).filter((id) => id && schedulerWorkers.some((w) => w.id === id))
      : [];
    const poolMode = opt.workerId === POOL_WORKER_ID || rawSubpool.length > 0;
    const effectiveWorkerIds = poolMode && rawSubpool.length > 0 ? rawSubpool : null;
    const cfgLlm = (this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig('llm') : null) || {};
    const cfgWorkers = this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig('workers') : null;
    const cfgOff = this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig('workerOff') : null;
    const configuredWorkerId = cfgLlm.workerId || '';
    const selectedWorkerId = poolMode ? '' : resolveWorkerId(
      cfgWorkers,
      cfgOff,
      opt.workerId,
      configuredWorkerId,
    );
    const workerId = poolMode
      ? POOL_WORKER_ID
      : (selectedWorkerId && schedulerWorkers.some((w) => w.id === selectedWorkerId)
        ? selectedWorkerId
        : (schedulerWorkers[0] ? schedulerWorkers[0].id : ''));
    return { poolMode, effectiveWorkerIds, workerId };
  }

  // 解析分段与上下文策略（runBook 与 dryRunChapter 共用）
  #resolveSegmentConfig(opt) {
    const useSakura = opt.segmentMode === 'sakura';
    const concurrency = useSakura ? 1 : opt.concurrency;
    const txCfg = (this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig('translate') : null) || {};
    const ctxLines = (runValue, cfgValue) => {
      const n = Number(runValue !== undefined ? runValue : cfgValue);
      return Number.isFinite(n) && n > 0 ? Math.min(20, Math.floor(n)) : 0;
    };
    const contextBefore = useSakura ? 0 : ctxLines(opt.contextBefore, txCfg.contextBefore);
    const contextAfter = useSakura ? 0 : ctxLines(opt.contextAfter, txCfg.contextAfter);
    const segLength = Math.max(1, Math.floor(Number(opt.segLength) || 500));
    const segMaxLines = Math.max(0, Math.floor(Number(opt.segMaxLines) || 0));
    const prevSegLength = Math.max(0, Math.floor(Number(opt.prevSegLength) || 0));
    const prevSegCount = Math.max(0, Math.floor(Number(opt.prevSegCount) || 0));
    const nextSegCount = Math.max(0, Math.floor(Number(opt.nextSegCount) || 0));
    return { useSakura, concurrency, contextBefore, contextAfter, segLength, segMaxLines, prevSegLength, prevSegCount, nextSegCount };
  }

  async runBook(bookKey, { signal, options, progress, onLog, beforeBook, beforeChapter, reviewBatch } = {}) {
    const opt = { ...this.options, ...(options || {}) };
    const { translatorId, level } = opt;
    // 本次 run 固定一个端点，或使用 '__pool__' / workerIds 子池自动轮转与故障转移
    const { poolMode, effectiveWorkerIds, workerId } = this.#resolveWorkerPlan(opt);
    if (!poolMode && opt.workerId && workerId !== String(opt.workerId)) {
      this.log.log(`[llm] 工作区端点 ${opt.workerId} 不可用，改用 ${workerId || '（无可用端点）'}`);
    }
    const {
      useSakura, concurrency, contextBefore, contextAfter,
      segLength, segMaxLines, prevSegLength, prevSegCount, nextSegCount,
    } = this.#resolveSegmentConfig(opt);
    // 单 job 单 lane：章节逐章串行；两个 job 的并行由 WorkspaceRunner 的两条 lane 负责。
    const report = (p) => {
      if (typeof progress !== 'function') return;
      try { progress(p); } catch { /* UI 回调异常不能打断翻译 */ }
    };
    // 结构化细粒度日志（工作区落库；CLI 不传则只有 console）。msg/detail 截断避免单条撑爆 DB。
    const emitLog = (entry) => {
      if (typeof onLog !== 'function' || !entry) return;
      try {
        const msNum = Number(entry.ms);
        onLog({
          at: Date.now(),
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
        });
      } catch { /* UI 回调异常不能打断翻译 */ }
    };
    const lock = acquireBookLock({ store: this.store, bookKey, role: 'translate', log: this.log });
    const runId = this.store.startRun(bookKey, 'translate');
    const usageKey = `run:${runId}`;
    const t0 = Date.now();
    let requests = 0;
    let uploads = 0;
    // 提前停止原因：aborted（暂停信号）/ memory（RSS 超限）/ max-chapters（本次章节上限）
    let stopReason = '';
    const stopNow = () => {
      if (signal ? signal.aborted : false) return 'aborted';
      if (!this.memoryOk(opt.rssLimitMB)) return 'memory';
      if (opt.maxChapters > 0 && uploads >= opt.maxChapters) return 'max-chapters';
      return '';
    };
    const shouldStop = () => {
      const reason = stopNow();
      if (reason && !stopReason) stopReason = reason;
      return Boolean(reason);
    };
    try {
      reviewBatch?.check();
      const book = this.store.getBook(bookKey);
      if (!book) throw new Error(`book 不存在: ${bookKey}`);
      const client = this.makeClient(book);

      // 工作区浏览器爬虫：先更新源站元数据/目录，再取翻译任务（旧 GPT 工作区同序）
      if (typeof beforeBook === 'function') {
        await beforeBook({ book, client, signal, log: emitLog });
      }

      // ---- 任务与目标 ----
      const meta = book.kind === 'web'
        ? await client.getNovel(book.providerId, book.novelId)
        : await client.getWenku(book.novelId);
      const title = meta.titleZh || meta.titleJp || meta.title || book.novelId;
      if (title !== book.title) this.store.setBookTitle(bookKey, title);

      const tasks = await client.getTranslateTasks(book, translatorId);
      const targets = [];
      for (const task of tasks) {
        // 文库任务按卷返回；workspace 指定 volumeId 时只跑该卷。web 的 volumeId 恒为 ''。
        if (book.kind === 'wenku' && opt.volumeId && task.volumeId !== opt.volumeId) continue;
        const planned = this.planTargets(task.toc, {
          glossaryUuid: task.glossaryUuid,
          volumeId: book.kind === 'wenku' ? task.volumeId : '',
          level,
          kind: book.kind,
          startIndex: opt.startIndex,
          endIndex: opt.endIndex,
        });
        // 文库按卷取目录，不能用 startIndex 或 maxChapters 代替精确的单章授权。
        targets.push(...(opt.onlyChapter ? planned.filter(t =>
          String(t.chapterId) === opt.onlyChapter.chapterId && t.volumeId === opt.onlyChapter.volumeId) : planned));
      }
      if (opt.onlyChapter && targets.length > 1) throw new Error('目录存在重复章节，已停止单章翻译');
      const chaptersTotal = targets.length;
      const baseProgress = () => ({
        phase: 'translate',
        mode: useSakura ? 'sakura' : 'gpt',
        level,
        chaptersTotal,
        uploaded: uploads,
        failed: failures.length,
        finished: uploads + skipped,
        total: chaptersTotal,
        error: failures.length,
        requests,
      });
      let skipped = 0;
      let failures = [];
      report({ ...baseProgress(), phase: 'plan', message: `计划 ${chaptersTotal} 章（level=${level}）` });
      const poolDesc = poolMode ? `池轮转（${effectiveWorkerIds ? effectiveWorkerIds.join(', ') : '全部启用端点'}）` : '';
      emitLog({
        scope: 'plan',
        msg: `计划 ${chaptersTotal} 章（level=${level}${useSakura ? `，sakura 分段 ${segLength} 字/${segMaxLines || '∞'} 行` : ''}；目录共 ${tasks.reduce((n, t) => n + (t.toc || []).length, 0)} 章${poolDesc ? `；${poolDesc}` : ''}）`,
      });
      this.log.log(`[translate] ${book.key}：level=${level}${useSakura ? ` sakura 分段 ${segLength}/${segMaxLines || '∞'}/${prevSegLength}（${prevSegCount}前/${nextSegCount}后）` : ''} 目标 ${targets.length} 章（合计 ${tasks.reduce((n, t) => n + (t.toc || []).length, 0)} 章）`);

      // 文本处理链（资源占位符/保留段/替换表/标点；版本参与段缓存键）
      const processor = processorFromStore(this.store, bookKey, opt.processors || {});
      if (processor.skipped.length > 0) this.log.log(`[proc] 跳过无效规则 ${processor.skipped.length} 条`);

      // 提示词模板（协议段由代码注入；缺 {format_rules} 自动回退默认）
      const template = templateFromStore(this.store, bookKey);
      const rendered = renderSystemPrompt(template, {
        sourceLanguage: book.sourceLanguage === 'JA' || !book.sourceLanguage ? '日文' : '中文',
        targetLanguage: '简体中文',
      });
      if (rendered.warnings.length > 0) this.log.log(`[prompt] ${rendered.warnings.join('；')}`);

      // beforeChapter 可能调外部爬虫（不保证可重入），用 promise 链串行化；单 job 内仍逐章串行。
      let prepChain = Promise.resolve();
      const withPrepLock = (fn) => {
        const run = prepChain.then(fn, fn);
        prepChain = run.then(() => {}, () => {});
        return run;
      };

      const processChapter = async (chapterIndex, target, laneWorkerId) => {
        const chapterKey = target.volumeId ? `${target.volumeId}/${target.chapterId}` : target.chapterId;
        const chapterLabel = target.titleJp || target.chapterId;
        const call = (messages) => {
          requests += 1;
          return poolMode
            ? this.scheduler.call(messages, { signal, workerId: POOL_WORKER_ID, workerIds: effectiveWorkerIds, usageKey, purpose: 'translate' })
            : this.scheduler.call(messages, { signal, workerId: laneWorkerId, usageKey, purpose: 'translate' });
        };

        // 断点续跑：该章已按同一 glossaryUuid 完成 → 跳过
        const prog = this.store.getProgress(bookKey, chapterKey);
        if (!opt.onlyChapter && prog && prog.state === 'done' && prog.glossaryUuid === target.glossaryUuid) {
          skipped += 1;
          report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（断点已完成）` });
          emitLog({
            scope: 'chapter', level: 'info',
            msg: `跳过第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}（断点已完成）`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
          });
          return;
        }

        const chapterT0 = Date.now();
        let markPreview = null;
        try {
          report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `翻译 ${chapterLabel}` });
          emitLog({
            scope: 'chapter', level: 'info',
            msg: `开始第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
          });
          // 浏览器爬虫：先确保站点已有该章源文；返回 sync=true 时让站点服务端抓源
          let chapterSync = false;
          if (typeof beforeChapter === 'function') {
            const prep = await withPrepLock(() => beforeChapter({ book, client, target, chapterIndex, chaptersTotal, signal, log: emitLog }));
            chapterSync = Boolean(prep && prep.sync === true);
          } else if (opt.syncSource === true) {
            // 没有爬虫钩子时，sync 档仍要站点服务端抓源（旧工作区的 syncSource 语义）
            chapterSync = true;
          }
          const dto = await client.getChapterTask(book, target.chapterId, translatorId, target.volumeId, { sync: chapterSync });
          if (opt.onlyChapter?.expected && chapterSnapshot(dto) !== opt.onlyChapter.expected) throw new Error('排队期间章节或术语表已变化，停止翻译');
          // 站点同款跳过：已有译文且用的就是当前术语表
          if (Array.isArray(dto.oldParagraphZh) && dto.oldGlossaryId === dto.glossaryId
              && (!opt.onlyChapter || dto.oldParagraphZh.some(p => String(p || '').trim()))) {
            this.store.setProgress(bookKey, chapterKey, { glossaryUuid: target.glossaryUuid, state: 'done' });
            skipped += 1;
            report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（站点已有当前术语表译文）` });
            emitLog({
              scope: 'chapter', level: 'info',
              msg: `跳过第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}（站点已有当前术语表译文）`,
              chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
            });
            return;
          }
          const paragraphs = dto.paragraphJp || [];
          if (paragraphs.length === 0) {
            skipped += 1;
            report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（空章）` });
            emitLog({
              scope: 'chapter', level: 'info',
              msg: `跳过第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}（空章）`,
              chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
            });
            return;
          }
          // 空段预过滤（GPT）/ 空段+<图片> 预过滤（Sakura 旧工作区）；提交前原位回填
          const { filled } = useSakura ? splitSakuraParagraphs(paragraphs) : splitEmptyParagraphs(paragraphs);
          // 本章术语表（chapter-task 快照）；激活判定与段缓存键共用同一过滤
          const glossary = (dto.glossary && Object.keys(dto.glossary).length > 0) ? dto.glossary : {};

          // 分段 → 逐段翻译（sakura 强制串行；gpt 可并发）
          const segments = useSakura
            ? segmentLinesByLength(filled, segLength, { maxLines: segMaxLines })
            : segmentLines(filled);
          // 日志的「可发请求行/段」与实际发送同源：判断必须用预处理后的文本（资源/保留段已投影成占位符，
          // 如纯链接行投影后没有任何文字 → translateSegment 会 0 请求直接回填）。未投影的原文会高估。
          // 只有结构化日志的消费者（工作区 UI）需要，CLI 不传 onLog 就跳过这次预投影。
          let sendableLines = filled.length;
          let sendableSegments = segments.length;
          if (typeof onLog === 'function') {
            sendableLines = 0;
            sendableSegments = 0;
            for (const seg of segments) {
              const pre = seg.map((line) => processor.pre(line).text);
              const n = pre.filter((line) => hasTranslatableText(line)).length;
              sendableLines += n;
              if (n > 0) sendableSegments += 1;
            }
          }
          emitLog({
            scope: 'chapter',
            msg: `${chapterLabel}：原文 ${paragraphs.length} 段 → 可译 ${sendableLines} 行 → ${segments.length} 段（可发请求 ${sendableSegments} / 免译 ${segments.length - sendableSegments}）`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal, segments: segments.length,
          });
          // 段偏移（segments 是 filled 的连续切片）：GPT 上下文收集要按本章原位往前/往后走
          const segOffsets = [];
          { let off = 0; for (const seg of segments) { segOffsets.push(off); off += seg.length; } }
          const zhParts = new Array(segments.length).fill(null);
          markPreview = (state) => {
            if (!this.store || typeof this.store.upsertChapterPreview !== 'function') return;
            try {
              const doneSegs = [];
              for (let i = 0; i < segments.length; i += 1) {
                if (Array.isArray(zhParts[i])) {
                  doneSegs.push({ index: i + 1, jp: segments[i], zh: zhParts[i] });
                }
              }
              this.store.upsertChapterPreview(bookKey, chapterKey, {
                title: chapterLabel,
                state,
                segmentsTotal: segments.length,
                segmentsDone: doneSegs.length,
                segments: doneSegs,
              });
            } catch { /* 预览草稿落库异常不得中断翻译 */ }
          };
          markPreview('translating');
          let cursor = 0;
          let chapterRetries = 0;   // 本章各段重试次数取最大（质检 RETRY_THRESHOLD 用）
          // 每章重置：旧 Sakura 的 prevSegs 不跨章（daemon 靠段缓存重放来恢复本章上下文）
          let prevPairs = [];
          const lane = async () => {
            for (;;) {
              const index = cursor;
              cursor += 1;
              if (index >= segments.length) return;
              if (shouldStop()) return;
              const seg = segments[index];
              const prepared = seg.map((line) => processor.pre(line));
              const preLines = prepared.map((p) => p.text);
              // 参考上文/下文（仅 GPT 模式）：按本章原位收集（LG 的句末标点门槛语义）
              let preceding = [];
              let following = [];
              let followingSegCount = 0;
              if (!useSakura && (contextBefore > 0 || contextAfter > 0)) {
                const segStart = segOffsets[index];
                const got = collectContextLines(filled, { start: segStart, end: segStart + seg.length }, { before: contextBefore, after: contextAfter });
                preceding = got.preceding.map((line) => processor.pre(line).text);
                following = got.following.map((line) => processor.pre(line).text);
              } else if (useSakura && nextSegCount > 0) {
                // 后文：本章后续 N 段原文（最后一段自然为空），只用于理解语境
                const rest = segments.slice(index + 1, index + 1 + nextSegCount);
                followingSegCount = rest.length;
                following = rest.flat().map((line) => processor.pre(line).text);
              }
              // Sakura 式关联上下文：前序分段原文+译文成对，从最新分段向前按段数/单段预算整段截断
              const contextPairs = useSakura ? truncateContextPairs(prevPairs, prevSegLength, prevSegCount) : undefined;
              // 仅追加非空上下文。v2 前缀隔离未校验响应完整性的历史段。
              const ctxKey = (preceding.length > 0 || following.length > 0)
                ? `|pre:${JSON.stringify(preceding)}|post:${JSON.stringify(following)}`
                : '';
              const pairKey = (contextPairs && contextPairs.length > 0)
                ? `|pairs:${JSON.stringify(contextPairs.map((p) => ({ s: p.source, t: p.translation })))}`
                : '';
              // 术语表同样参与缓存键：只有本段正文命中的条目变化才重译（未命中不影响缓存）
              const activeGlossary = activeGlossaryPairs(glossary, preLines);
              const glossaryKey = activeGlossary.length > 0
                ? '|gl:' + JSON.stringify(activeGlossary.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
                : '';
              const segKey = 'v2:' + crypto.createHash('sha1')
                .update(JSON.stringify(preLines)).update('|').update(processor.version)
                .update(ctxKey).update(pairKey).update(glossaryKey)
                .digest('hex');
              const ctxLog = useSakura
                ? `前文对照 ${contextPairs ? contextPairs.length : 0} 段 / 下文 ${followingSegCount} 段`
                : `参考上文 ${preceding.length} 行 / 下文 ${following.length} 行`;
              report({
                ...baseProgress(),
                phase: 'segment',
                chapterIndex: chapterIndex + 1,
                currentChapter: chapterLabel,
                segmentIndex: index + 1,
                segmentsTotal: segments.length,
                message: `${chapterLabel} 段 ${index + 1}/${segments.length}${useSakura ? `（${ctxLog}）` : ''}`,
              });
              const segChars = preLines.reduce((n, line) => n + String(line).length, 0);
              const workerLabel = poolMode
                ? `池轮转（${effectiveWorkerIds ? effectiveWorkerIds.join(', ') : '全部启用'}）`
                : laneWorkerId;
              const segDetailBits = [workerLabel ? `端点：${workerLabel}` : '', `语境：${ctxLog}`].filter(Boolean);
              if (activeGlossary.length > 0) {
                const glSample = activeGlossary.slice(0, 20).map(([jp, zh]) => `${jp} => ${zh}`).join('；');
                segDetailBits.push(`命中术语 (${activeGlossary.length})：${glSample}${activeGlossary.length > 20 ? ` …（共 ${activeGlossary.length} 条）` : ''}`);
              }
              emitLog({
                scope: 'segment',
                msg: `${chapterLabel} 段 ${index + 1}/${segments.length}：${seg.length} 行 / ${segChars} 字（${ctxLog}${activeGlossary.length > 0 ? ` · 术语 ${activeGlossary.length}` : ''}）`,
                ...(segDetailBits.length ? { detail: segDetailBits.join('\n') } : {}),
                chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                segmentIndex: index + 1, segmentsTotal: segments.length, segments: segments.length,
              });
              const cached = this.store.getSeg(bookKey, segKey);
              if (Array.isArray(cached) && cached.length === seg.length) {
                zhParts[index] = cached;
                if (useSakura) prevPairs.push({ source: preLines, translation: cached });
                markPreview('translating');
                emitLog({
                  scope: 'cache',
                  msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 命中缓存（${seg.length} 行）`,
                  chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                  segmentIndex: index + 1, segmentsTotal: segments.length,
                });
                if (!useSakura && (contextBefore > 0 || contextAfter > 0)) this.log.log(`[translate] ${chapterKey} 段 ${index + 1}/${segments.length}：${ctxLog}（段缓存命中）`);
                continue;
              }
              const segT0 = Date.now();
              let segRetries = 0;
              const rawZh = await translateSegment(preLines, {
                call,
                glossary,
                signal,
                systemPrompt: rendered.text,
                thinking: template.thinking,
                preceding,
                following,
                contextPairs,
                wait: (ms) => sleep(ms),   // 传输层重试耗尽后的等待（调度器也会在派发前按冷却等待）
                onRetry: (n, info) => {
                  segRetries = n;
                  let reasonSummary = '';
                  const detailLines = [];
                  if (info && info.reason === 'error') {
                    reasonSummary = `请求错误：${String(info.error || '').slice(0, 60)}`;
                    detailLines.push(`[错误] ${info.error || ''}`);
                    if (info.retryAfterMs) detailLines.push(`[Retry-After] ${info.retryAfterMs}ms`);
                  } else if (info && info.reason === 'format') {
                    reasonSummary = '未按 #编号 输出';
                    detailLines.push((info.raw || info.snippet) ? `[模型返回片段]\n${info.raw || info.snippet}` : '[模型返回为空]');
                  } else if (info && info.reason === 'missing') {
                    reasonSummary = `缺少 ${info.missing}/${info.total} 行`;
                  } else if (info && info.reason === 'truncated') {
                    reasonSummary = '上游输出截断，丢弃本次输出';
                  } else if (info && info.reason === 'refused') {
                    reasonSummary = '模型拒绝翻译';
                  } else if (info && info.reason === 'not-chinese') {
                    reasonSummary = '输出非中文，整段重译';
                    if (info.sample) detailLines.push(`[输出片段]\n${info.sample}`);
                  }
                  emitLog({
                    scope: 'retry', level: 'warn',
                    msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 第 ${n} 次重试${reasonSummary ? `（${reasonSummary}）` : ''}`,
                    ...(detailLines.length ? { detail: detailLines.join('\n') } : {}),
                    chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                    segmentIndex: index + 1, segmentsTotal: segments.length,
                  });
                },
                onSplit: ({ total, left, right, reason }) => emitLog({
                  scope: 'retry', level: 'warn',
                  msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 二分重试（${splitReasonLabel[reason]}）：${total} 行拆为 ${left} + ${right} 行`,
                  chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                  segmentIndex: index + 1, segmentsTotal: segments.length,
                }),
                log: (msg) => this.log.log(`[translate] ${chapterKey} ${msg}`),
              });
              const postWarnings = [];
              let fallbacks = 0;
              const zh = rawZh.map((line, i) => {
                const restored = processor.post(line, prepared[i].ctx);
                if (restored.warnings.length > 0) {
                  this.log.log(`[translate] ${chapterKey} ${restored.warnings.join('；')}`);
                  postWarnings.push(...restored.warnings);
                }
                if (restored.fellBack) fallbacks += 1;
                return restored.fellBack ? seg[i] : restored.text;   // 还原失败 → 该行回退原文
              });
              if (postWarnings.length > 0 || fallbacks > 0) {
                emitLog({
                  scope: 'post', level: 'warn',
                  msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 后处理提示：警告 ${postWarnings.length} 条 / 原文回退 ${fallbacks} 行`,
                  ...(postWarnings.length ? { detail: postWarnings.slice(0, 12).join('\n') } : {}),
                  chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                  segmentIndex: index + 1, segmentsTotal: segments.length,
                });
              }
              const segMs = Date.now() - segT0;
              emitLog({
                scope: 'segment',
                msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 完成（${seg.length} 行${segRetries ? ` · 重试 ${segRetries} 次` : ''}）`,
                chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                segmentIndex: index + 1, segmentsTotal: segments.length, ms: segMs,
              });
              chapterRetries = Math.max(chapterRetries, segRetries);
              this.store.putSeg(bookKey, segKey, zh);
              zhParts[index] = zh;
              if (useSakura) prevPairs.push({ source: preLines, translation: zh });
              markPreview('translating');
              if (!useSakura && (contextBefore > 0 || contextAfter > 0)) this.log.log(`[translate] ${chapterKey} 段 ${index + 1}/${segments.length}：${ctxLog}`);
            }
          };
          await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, () => lane()));
          if (shouldStop()) {
            markPreview('paused');
            return false;   // 本轮未跑完 → 不整章上传（已完成的段已缓存，续跑复用）
          }

          const filledZh = zhParts.flat();
          if (filledZh.length !== filled.length) {
            throw new Error(`段落数不匹配：${filledZh.length}/${filled.length}`);
          }
          const paragraphsZh = useSakura ? mergeSakuraParagraphs(paragraphs, filledZh) : mergeEmptyParagraphs(paragraphs, filledZh);
          if (opt.onlyChapter) {
            const fresh = await client.getChapterTask(book, target.chapterId, translatorId, target.volumeId, { sync: false });
            if (chapterSnapshot(fresh) !== chapterSnapshot(dto)) {
              throw new Error('翻译期间原文、旧译或术语表已变化，已停止上传');
            }
            reviewBatch?.check();
            if (this.store.pendingChapterEdits(bookKey, target.chapterId, target.volumeId, translatorId).length) {
              throw new Error('翻译期间新增了待审提案，未上传整章译文');
            }
            if (shouldStop()) { markPreview('paused'); return false; }
          }
          await client.uploadChapter(book, target.chapterId, { glossaryId: dto.glossaryId, paragraphsZh }, translatorId, target.volumeId);
          uploads += 1;
          if (opt.onlyChapter) {
            let back;
            try { back = await client.getChapterTask(book, target.chapterId, translatorId, target.volumeId, { sync: false }); }
            catch (e) {
              throw Object.assign(new Error('翻译已上传，回读失败：' + e.message), { code: e.code });
            }
            if (chapterSnapshot(back) !== chapterSnapshot({ ...dto, oldParagraphZh: paragraphsZh, oldGlossaryId: dto.glossaryId })) {
              throw new Error('翻译已上传，回读不一致，请核对站点');
            }
          }
          this.store.setProgress(bookKey, chapterKey, { glossaryUuid: target.glossaryUuid, state: 'done' });
          this.store.setChapterMeta(bookKey, chapterKey, { retries: chapterRetries });
          markPreview('uploaded');
          const chapterMs = Date.now() - chapterT0;
          report({ ...baseProgress(), phase: 'upload', chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `已上传 ${chapterLabel}（${paragraphsZh.length} 段）` });
          emitLog({
            scope: 'chapter',
            msg: `完成第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}（上传 ${paragraphsZh.length} 段，${segments.length} 段，本章 ${chapterMs}ms）`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal, segments: segments.length, ms: chapterMs,
          });
          this.log.log(`[translate] ${chapterKey} 已上传（${paragraphsZh.length} 段）`);
          // 段落/译文引用在本轮作用域内，进入下一章自然释放
        } catch (err) {
          if (markPreview) markPreview((signal && signal.aborted) ? 'paused' : 'failed');
          if (err && err.code === 'unauthorized') throw err;   // 凭据问题：整轮终止
          failures.push({ chapterKey, error: (err && err.message) || String(err) });
          report({ ...baseProgress(), phase: 'error', chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `失败 ${chapterLabel}：${failures[failures.length - 1].error}` });
          emitLog({
            scope: 'chapter', level: 'error',
            msg: `失败第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel} —— ${failures[failures.length - 1].error}`,
            detail: failures[failures.length - 1].error,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
            ms: Date.now() - chapterT0,
          });
          this.log.log(`[translate] ${chapterKey} 失败：${failures[failures.length - 1].error}`);
        }
      };

      // 单 job 单 lane：章节逐章串行；跨 job 的并行由 WorkspaceRunner 两条 lane 负责。
      let chaptersDone = 0;
      for (let chapterIndex = 0; chapterIndex < targets.length; chapterIndex += 1) {
        if (shouldStop()) break;
        const ok = await processChapter(chapterIndex, targets[chapterIndex], workerId);
        if (ok === false) break;
        chaptersDone += 1;
      }

      const aborted = Boolean((signal && signal.aborted) || stopReason === 'aborted');
      const incomplete = chaptersDone < targets.length;
      const stopped = aborted ? 'aborted' : (incomplete ? (stopReason || 'stopped') : '');
      const complete = !stopped;
      const stats = {
        level, translatorId, mode: useSakura ? 'sakura' : 'gpt', targets: targets.length, uploaded: uploads,
        skipped, failed: failures.length, failures: failures.slice(0, 10),
        requests, ms: Date.now() - t0,
        aborted, stopped, complete, chaptersDone,
      };
      const state = aborted ? 'aborted' : (stopped === 'memory' ? 'failed' : (failures.length > 0 && (uploads === 0 || opt.onlyChapter) && !stopped ? 'failed' : 'done'));
      const finishText = `上传 ${uploads} / 跳过 ${skipped} / 失败 ${failures.length}`;
      const stopMessage = aborted ? '已暂停'
        : (stopped === 'memory' ? `内存超过上限（${Math.round(opt.rssLimitMB || this.options.rssLimitMB)}MB），已提前停止：上传 ${uploads} / 跳过 ${skipped}，目标 ${targets.length} 章只处理了 ${chaptersDone} 章`
          : (stopped === 'max-chapters' ? `已达本次上限（${opt.maxChapters} 章），提前结束：${finishText}`
            : `完成：${finishText}`));
      report({
        ...baseProgress(),
        phase: state,
        finished: uploads + skipped,
        error: failures.length,
        message: stopMessage,
      });
      emitLog({
        scope: 'run', level: aborted || stopped === 'memory' || failures.length ? 'warn' : 'info',
        msg: aborted
          ? `已暂停：${finishText}`
          : (stopped === 'memory'
            ? `提前停止（内存超限，未完成）：${finishText} / 请求 ${requests}（${Date.now() - t0}ms，目标 ${targets.length} 章，已处理 ${chaptersDone} 章）`
            : (stopped === 'max-chapters'
              ? `结束（本次上限 ${opt.maxChapters} 章）：${finishText} / 请求 ${requests}（${Date.now() - t0}ms）`
              : `结束：${finishText} / 请求 ${requests}（${Date.now() - t0}ms）`)),
      });
      this.store.finishRun(runId, state, stats);
      this.store.setBookState(bookKey, state === 'aborted' ? 'idle' : state);
      return { stats };
    } catch (err) {
      const stats = { uploaded: uploads, error: (err && err.message) || String(err), complete: false };
      if (signal && signal.aborted) {
        stats.aborted = true;
        this.store.finishRun(runId, 'aborted', stats);
        this.store.setBookState(bookKey, 'idle');
        return { stats };
      }
      const state = err && err.code === 'unauthorized' ? 'need-auth' : 'failed';
      if (state === 'need-auth') { try { requestAuth(this.store, { ua: 'daemon/translate' }); } catch { } }
      report({ phase: state, message: (err && err.message) || String(err) });
      emitLog({ scope: 'run', level: 'error', msg: `${state}: ${(err && err.message) || String(err)}` });
      this.store.finishRun(runId, state, stats);
      this.store.setBookState(bookKey, state);
      if (reviewBatch) err.stats = stats;
      throw err;
    } finally {
      const usage = this.scheduler.takeUsage(usageKey);
      if (usage.requests > 0) this.store.addUsage({ bookKey, runId, job: 'translate', ...usage });
      lock.release();
    }
  }

  // ---- 单章指定范围试译（Dry-Run）：仅返回内存双语对照，严禁写站点或进度 ----
  async dryRunChapter(bookKey, opts = {}) {
    const wsCfg = (this.store && typeof this.store.getConfig === 'function' ? this.store.getConfig('workspace') : null) || {};
    const opt = {
      ...this.options,
      segmentMode: 'sakura',
      segLength: wsCfg.segLength == null ? 1500 : wsCfg.segLength,
      segMaxLines: wsCfg.segMaxLines == null ? 20 : wsCfg.segMaxLines,
      prevSegLength: wsCfg.prevSegLength == null ? 3000 : wsCfg.prevSegLength,
      prevSegCount: wsCfg.prevSegCount == null ? 2 : wsCfg.prevSegCount,
      nextSegCount: wsCfg.nextSegCount == null ? 1 : wsCfg.nextSegCount,
      ...opts,
    };
    const book = opt.book || (this.store && typeof this.store.getBook === 'function' ? this.store.getBook(bookKey) : null);
    if (!book) throw new Error(`book 不存在: ${bookKey}`);
    const chapterId = String(opt.chapterId || '').trim();
    if (!chapterId) throw new Error('缺少 chapterId');
    const volumeId = String(opt.volumeId || '');
    if (book.kind === 'wenku' && !volumeId) throw new Error('文库书试译必须提供 volumeId');
    const translatorId = String(opt.translatorId || 'gpt').trim() || 'gpt';
    const maxSeg = Math.max(1, Math.min(5, Math.floor(Number(opt.maxSegments) || 2)));
    const { poolMode, effectiveWorkerIds, workerId } = this.#resolveWorkerPlan(opt);
    if (!workerId) throw new Error('没有可用的翻译端点，请先在设置页配置并启用端点');
    const {
      useSakura, contextBefore, contextAfter,
      segLength, segMaxLines, prevSegLength, prevSegCount, nextSegCount,
    } = this.#resolveSegmentConfig(opt);

    const t0 = Date.now();
    const signal = opt.signal;
    const usageKey = `dryrun:${crypto.randomUUID()}`;
    let requests = 0;
    try {
      const client = this.makeClient(book);
      const dto = await client.getChapterTask(book, chapterId, translatorId, volumeId, { sync: false });
      const paragraphs = Array.isArray(dto.paragraphJp) ? dto.paragraphJp : [];
      const oldZh = Array.isArray(dto.oldParagraphZh) ? dto.oldParagraphZh : [];
      if (paragraphs.length === 0) {
        return {
          bookKey: book.key, chapterId, volumeId, translatorId,
          mode: useSakura ? 'sakura' : 'gpt', empty: true,
          totalParagraphs: 0, totalSegments: 0, testedSegments: 0, requests: 0,
          ms: Date.now() - t0, glossaryCount: 0, segments: [],
        };
      }
      const { filled, map } = useSakura ? splitSakuraParagraphs(paragraphs) : splitEmptyParagraphs(paragraphs);
      const filledToOrig = [];
      for (let i = 0; i < map.length; i += 1) {
        if (map[i] >= 0) filledToOrig[map[i]] = i;
      }
      if (filled.length === 0) {
        return {
          bookKey: book.key, chapterId, volumeId, translatorId,
          mode: useSakura ? 'sakura' : 'gpt', empty: true,
          totalParagraphs: paragraphs.length, totalSegments: 0, testedSegments: 0, requests: 0,
          ms: Date.now() - t0, glossaryCount: 0, segments: [],
        };
      }
      const glossary = (dto.glossary && Object.keys(dto.glossary).length > 0) ? dto.glossary : {};
      const segments = useSakura
        ? segmentLinesByLength(filled, segLength, { maxLines: segMaxLines })
        : segmentLines(filled);
      const segOffsets = [];
      { let off = 0; for (const seg of segments) { segOffsets.push(off); off += seg.length; } }

      const processor = processorFromStore(this.store, book.key, opt.processors || {});
      const template = templateFromStore(this.store, book.key);
      const rendered = renderSystemPrompt(template, {
        sourceLanguage: book.sourceLanguage === 'JA' || !book.sourceLanguage ? '日文' : '中文',
        targetLanguage: '简体中文',
      });
      const call = (messages) => {
        requests += 1;
        return poolMode
          ? this.scheduler.call(messages, { signal, workerId: POOL_WORKER_ID, workerIds: effectiveWorkerIds, usageKey, purpose: 'dryrun' })
          : this.scheduler.call(messages, { signal, workerId, usageKey, purpose: 'dryrun' });
      };

      const start = Math.max(0, Math.floor(Number(opt.startSegment) || 1) - 1);
      if (start >= segments.length) throw new Error(`起始段超出本章范围（共 ${segments.length} 段）`);
      const end = Math.min(start + maxSeg, segments.length);
      const outSegments = [];
      const prevPairs = [];
      for (let index = start; index < end; index += 1) {
        if (signal && signal.aborted) break;
        const seg = segments[index];
        const prepared = seg.map((line) => processor.pre(line));
        const preLines = prepared.map((p) => p.text);
        let preceding = [];
        let following = [];
        if (!useSakura && (contextBefore > 0 || contextAfter > 0)) {
          const segStart = segOffsets[index];
          const got = collectContextLines(filled, { start: segStart, end: segStart + seg.length }, { before: contextBefore, after: contextAfter });
          preceding = got.preceding.map((line) => processor.pre(line).text);
          following = got.following.map((line) => processor.pre(line).text);
        } else if (useSakura && nextSegCount > 0) {
          const rest = segments.slice(index + 1, index + 1 + nextSegCount);
          following = rest.flat().map((line) => processor.pre(line).text);
        }
        const contextPairs = useSakura ? truncateContextPairs(prevPairs, prevSegLength, prevSegCount) : undefined;
        const segT0 = Date.now();
        const rawZh = await translateSegment(preLines, {
          call,
          glossary,
          signal,
          systemPrompt: rendered.text,
          thinking: template.thinking,
          preceding,
          following,
          contextPairs,
          wait: (ms) => sleep(ms),
          onSplit: ({ total, left, right, reason }) => this.log.log(`[dryrun] ${book.key}/${chapterId} 二分重试（${splitReasonLabel[reason]}）：${total} 行拆为 ${left} + ${right} 行`),
          log: (msg) => this.log.log(`[dryrun] ${book.key}/${chapterId} ${msg}`),
        });
        const postWarnings = [];
        let fallbacks = 0;
        const zh = rawZh.map((line, i) => {
          const restored = processor.post(line, prepared[i].ctx);
          if (restored.warnings.length > 0) postWarnings.push(...restored.warnings);
          if (restored.fellBack) fallbacks += 1;
          return restored.fellBack ? seg[i] : restored.text;
        });
        if (useSakura) prevPairs.push({ source: preLines, translation: zh });
        outSegments.push({
          index: index + 1,
          ms: Date.now() - segT0,
          warnings: postWarnings.slice(0, 20),
          fallbacks,
          lines: seg.map((jpLine, i) => {
            const origIdx = filledToOrig[segOffsets[index] + i];
            return {
              lineNo: origIdx + 1,
              jp: jpLine,
              oldZh: typeof oldZh[origIdx] === 'string' ? oldZh[origIdx] : '',
              dryZh: zh[i],
            };
          }),
        });
      }
      const usage = this.scheduler.takeUsage(usageKey);
      return {
        bookKey: book.key,
        chapterId,
        volumeId,
        translatorId,
        mode: useSakura ? 'sakura' : 'gpt',
        workerLabel: poolMode
          ? `池轮转（${effectiveWorkerIds ? effectiveWorkerIds.join(', ') : '全部启用'}）`
          : workerId,
        totalParagraphs: paragraphs.length,
        totalSegments: segments.length,
        testedSegments: outSegments.length,
        requests,
        usage,
        ms: Date.now() - t0,
        glossaryCount: Object.keys(glossary).length,
        segments: outSegments,
      };
    } catch (err) {
      if (err && err.code === 'unauthorized') {
        try { requestAuth(this.store, { ua: 'daemon/dryrun' }); } catch { }
      }
      this.scheduler.takeUsage(usageKey);
      throw err;
    }
  }
}
