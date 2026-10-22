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
} from './translate.mjs';
import { selectTargets } from './workspace-task.mjs';
import { LlmScheduler } from './scheduler.mjs';
import { resolveWorkerId } from './worker-pool.mjs';
import { processorFromStore } from './processors.mjs';
import { templateFromStore, renderSystemPrompt } from './prompt.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      rssLimitMB: 500,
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

  async runBook(bookKey, { signal, options, progress, onLog, beforeBook, beforeChapter } = {}) {
    const opt = { ...this.options, ...(options || {}) };
    const { translatorId, level } = opt;
    // 本次 run 固定一个端点：工作区覆盖 > 翻译设置 > 第一个启用端点（跑动中改设置从下一轮生效）
    const configuredWorkerId = (this.store.getConfig('llm') || {}).workerId || '';
    const selectedWorkerId = resolveWorkerId(
      this.store.getConfig('workers'),
      this.store.getConfig('workerOff'),
      opt.workerId,
      configuredWorkerId,
    );
    // 以调度器实际持有的池为准（自定义/测试调度器可能只含子集）
    const schedulerWorkers = Array.isArray(this.scheduler.workers) ? this.scheduler.workers : [];
    const workerId = selectedWorkerId && schedulerWorkers.some((w) => w.id === selectedWorkerId)
      ? selectedWorkerId
      : (schedulerWorkers[0] ? schedulerWorkers[0].id : '');
    if (opt.workerId && workerId !== String(opt.workerId)) {
      this.log.log(`[llm] 工作区端点 ${opt.workerId} 不可用，改用 ${workerId || '（无可用端点）'}`);
    }
    const useSakura = opt.segmentMode === 'sakura';
    // Sakura 式上下文要求段间串行（prevPairs 顺序确定）；workspace 自己也会传 1。
    const concurrency = useSakura ? 1 : opt.concurrency;
    // 相邻段上下文（参考上文/参考下文行数）：sakura 模式使用前段原文+译文对照，二者互斥。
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
    // 前文对照段数（0 = 不限，只受 prevSegLength 约束）；后文参考段数（0 = 关闭）
    const prevSegCount = Math.max(0, Math.floor(Number(opt.prevSegCount) || 0));
    const nextSegCount = Math.max(0, Math.floor(Number(opt.nextSegCount) || 0));
    // 章级并行端点：同一任务内两章分别由主/并行端点处理（章内仍串行）；失效则退回单 lane
    const secondaryRaw = String(opt.secondaryWorkerId || '').trim();
    const secondaryWorkerId = (useSakura && secondaryRaw && secondaryRaw !== workerId
      && schedulerWorkers.some((w) => w.id === secondaryRaw)) ? secondaryRaw : '';
    if (secondaryRaw && !secondaryWorkerId && useSakura) {
      this.log.log(`[llm] 并行端点 ${secondaryRaw} 不可用，章级并行关闭`);
    }
    const report = (p) => {
      if (typeof progress !== 'function') return;
      try { progress(p); } catch { /* UI 回调异常不能打断翻译 */ }
    };
    // 结构化细粒度日志（工作区落库；CLI 不传则只有 console）。msg 截断避免单条撑爆 DB。
    const emitLog = (entry) => {
      if (typeof onLog !== 'function' || !entry) return;
      try {
        onLog({
          at: Date.now(),
          level: entry.level || 'info',
          scope: entry.scope || 'run',
          msg: String(entry.msg == null ? '' : entry.msg).slice(0, 500),
          ...(entry.chapter !== undefined ? { chapter: entry.chapter } : {}),
          ...(entry.chapterIndex !== undefined ? { chapterIndex: entry.chapterIndex } : {}),
          ...(entry.chapterTotal !== undefined ? { chapterTotal: entry.chapterTotal } : {}),
          ...(entry.segments !== undefined ? { segments: entry.segments } : {}),
        });
      } catch { /* UI 回调异常不能打断翻译 */ }
    };
    const holder = `daemon:${process.pid}`;
    if (!this.store.acquireLock(bookKey, holder)) throw new Error('同书已有运行器在跑（锁被占用）；确认浏览器/其他会话没在跑同一本');
    const runId = this.store.startRun(bookKey, 'translate');
    const t0 = Date.now();
    let requests = 0;
    let uploads = 0;
    const shouldStop = () => (signal ? signal.aborted : false)
      || !this.memoryOk(opt.rssLimitMB)
      || (opt.maxChapters > 0 && uploads >= opt.maxChapters);
    try {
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
        targets.push(...this.planTargets(task.toc, {
          glossaryUuid: task.glossaryUuid,
          volumeId: book.kind === 'wenku' ? task.volumeId : '',
          level,
          kind: book.kind,
          startIndex: opt.startIndex,
          endIndex: opt.endIndex,
        }));
      }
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
      emitLog({
        scope: 'plan',
        msg: `计划 ${chaptersTotal} 章（level=${level}${useSakura ? `，sakura 分段 ${segLength} 字/${segMaxLines || '∞'} 行` : ''}；目录共 ${tasks.reduce((n, t) => n + (t.toc || []).length, 0)} 章）`,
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

      // 章级并行：每条 lane 绑定一个端点，共享章节游标；章内仍串行（sakura 的 prevPairs 每章重置）。
      // beforeChapter 可能调外部爬虫（不保证可重入），用 promise 链串行化。
      let prepChain = Promise.resolve();
      const withPrepLock = (fn) => {
        const run = prepChain.then(fn, fn);
        prepChain = run.then(() => {}, () => {});
        return run;
      };

      const processChapter = async (chapterIndex, target, laneWorkerId) => {
        const chapterKey = target.volumeId ? `${target.volumeId}/${target.chapterId}` : target.chapterId;
        const chapterLabel = target.titleJp || target.chapterId;
        const call = (messages) => { requests += 1; return this.scheduler.call(messages, { signal, workerId: laneWorkerId }); };

        // 断点续跑：该章已按同一 glossaryUuid 完成 → 跳过
        const prog = this.store.getProgress(bookKey, chapterKey);
        if (prog && prog.state === 'done' && prog.glossaryUuid === target.glossaryUuid) {
          skipped += 1;
          report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（断点已完成）` });
          return;
        }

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
          // 站点同款跳过：已有译文且用的就是当前术语表
          if (Array.isArray(dto.oldParagraphZh) && dto.oldGlossaryId === dto.glossaryId) {
            this.store.setProgress(bookKey, chapterKey, { glossaryUuid: target.glossaryUuid, state: 'done' });
            skipped += 1;
            report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（站点已有当前术语表译文）` });
            return;
          }
          const paragraphs = dto.paragraphJp || [];
          if (paragraphs.length === 0) {
            skipped += 1;
            report({ ...baseProgress(), chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `跳过 ${chapterLabel}（空章）` });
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
          emitLog({
            scope: 'chapter',
            msg: `${chapterLabel}：原文 ${paragraphs.length} 段 → 可译 ${filled.length} 行 → ${segments.length} 个请求段`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal, segments: segments.length,
          });
          // 段偏移（segments 是 filled 的连续切片）：GPT 上下文收集要按本章原位往前/往后走
          const segOffsets = [];
          { let off = 0; for (const seg of segments) { segOffsets.push(off); off += seg.length; } }
          const zhParts = new Array(segments.length).fill(null);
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
              // 上下文参与段缓存键——但仅在非空时追加，保证「关闭/空上下文」与旧键逐字相同（零缓存流失）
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
              const segKey = crypto.createHash('sha1')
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
              emitLog({
                scope: 'segment',
                msg: `${chapterLabel} 段 ${index + 1}/${segments.length}：${seg.length} 行 / ${segChars} 字（${ctxLog}）`,
                chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal, segments: segments.length,
              });
              const cached = this.store.getSeg(bookKey, segKey);
              if (Array.isArray(cached) && cached.length === seg.length) {
                zhParts[index] = cached;
                if (useSakura) prevPairs.push({ source: preLines, translation: cached });
                emitLog({
                  scope: 'cache',
                  msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 命中缓存（${seg.length} 行）`,
                  chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                });
                if (!useSakura && (contextBefore > 0 || contextAfter > 0)) this.log.log(`[translate] ${chapterKey} 段 ${index + 1}/${segments.length}：${ctxLog}（段缓存命中）`);
                continue;
              }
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
                onRetry: (n) => {
                  segRetries = n;
                  emitLog({
                    scope: 'retry', level: 'warn',
                    msg: `${chapterLabel} 段 ${index + 1}/${segments.length} 第 ${n} 次重试`,
                    chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
                  });
                },
                log: (msg) => this.log.log(`[translate] ${chapterKey} ${msg}`),
              });
              const zh = rawZh.map((line, i) => {
                const restored = processor.post(line, prepared[i].ctx);
                if (restored.warnings.length > 0) this.log.log(`[translate] ${chapterKey} ${restored.warnings.join('；')}`);
                return restored.fellBack ? seg[i] : restored.text;   // 还原失败 → 该行回退原文
              });
              chapterRetries = Math.max(chapterRetries, segRetries);
              this.store.putSeg(bookKey, segKey, zh);
              zhParts[index] = zh;
              if (useSakura) prevPairs.push({ source: preLines, translation: zh });
              if (!useSakura && (contextBefore > 0 || contextAfter > 0)) this.log.log(`[translate] ${chapterKey} 段 ${index + 1}/${segments.length}：${ctxLog}`);
            }
          };
          await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, () => lane()));
          if (shouldStop()) return;   // 本轮未跑完 → 不整章上传（已完成的段已缓存，续跑复用）

          const filledZh = zhParts.flat();
          if (filledZh.length !== filled.length) {
            throw new Error(`段落数不匹配：${filledZh.length}/${filled.length}`);
          }
          const paragraphsZh = useSakura ? mergeSakuraParagraphs(paragraphs, filledZh) : mergeEmptyParagraphs(paragraphs, filledZh);
          await client.uploadChapter(book, target.chapterId, { glossaryId: dto.glossaryId, paragraphsZh }, translatorId, target.volumeId);
          this.store.setProgress(bookKey, chapterKey, { glossaryUuid: target.glossaryUuid, state: 'done' });
          this.store.setChapterMeta(bookKey, chapterKey, { retries: chapterRetries });
          uploads += 1;
          report({ ...baseProgress(), phase: 'upload', chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `已上传 ${chapterLabel}（${paragraphsZh.length} 段）` });
          emitLog({
            scope: 'chapter',
            msg: `完成第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel}（上传 ${paragraphsZh.length} 段，${segments.length} 段请求，${Date.now() - t0}ms 累计）`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal, segments: segments.length,
          });
          this.log.log(`[translate] ${chapterKey} 已上传（${paragraphsZh.length} 段）`);
          // 段落/译文引用在本轮作用域内，进入下一章自然释放
        } catch (err) {
          if (err && err.code === 'unauthorized') throw err;   // 凭据问题：整轮终止
          failures.push({ chapterKey, error: (err && err.message) || String(err) });
          report({ ...baseProgress(), phase: 'error', chapterIndex: chapterIndex + 1, currentChapter: chapterLabel, message: `失败 ${chapterLabel}：${failures[failures.length - 1].error}` });
          emitLog({
            scope: 'chapter', level: 'error',
            msg: `失败第 ${chapterIndex + 1}/${chaptersTotal} 章：${chapterLabel} —— ${failures[failures.length - 1].error}`,
            chapter: chapterLabel, chapterIndex: chapterIndex + 1, chapterTotal: chaptersTotal,
          });
          this.log.log(`[translate] ${chapterKey} 失败：${failures[failures.length - 1].error}`);
        }
      };

      // 章级并行：两条 lane 共享章节游标，各绑定一个端点；队列/任务层面仍是串行。
      const laneWorkers = secondaryWorkerId ? [workerId, secondaryWorkerId] : [workerId];
      let chapterCursor = 0;
      const chapterLane = async (laneWorkerId) => {
        for (;;) {
          const chapterIndex = chapterCursor;
          chapterCursor += 1;
          if (chapterIndex >= targets.length) return;
          if (shouldStop()) return;
          await processChapter(chapterIndex, targets[chapterIndex], laneWorkerId);
        }
      };
      const settled = await Promise.allSettled(laneWorkers.map((laneWorkerId) => chapterLane(laneWorkerId)));
      const rejected = settled.find((r) => r.status === 'rejected');
      // 401 等整轮错误：等所有 lane 收尾再抛，避免提前 releaseLock 后另一条还在写
      if (rejected) throw rejected.reason;

      const stats = {
        level, translatorId, mode: useSakura ? 'sakura' : 'gpt', targets: targets.length, uploaded: uploads,
        skipped, failed: failures.length, failures: failures.slice(0, 10),
        requests, ms: Date.now() - t0,
      };
      const aborted = Boolean(signal && signal.aborted);
      const state = aborted ? 'aborted' : (failures.length > 0 && uploads === 0 && !shouldStop() ? 'failed' : 'done');
      report({
        ...baseProgress(),
        phase: aborted ? 'aborted' : 'done',
        finished: uploads + skipped,
        error: failures.length,
        message: aborted ? '已暂停' : `完成：上传 ${uploads} / 跳过 ${skipped} / 失败 ${failures.length}`,
      });
      emitLog({
        scope: 'run', level: aborted ? 'warn' : (failures.length ? 'warn' : 'info'),
        msg: aborted
          ? `已暂停：上传 ${uploads} / 跳过 ${skipped} / 失败 ${failures.length}`
          : `结束：上传 ${uploads} / 跳过 ${skipped} / 失败 ${failures.length} / 请求 ${requests}（${Date.now() - t0}ms）`,
      });
      this.store.finishRun(runId, state, stats);
      this.store.setBookState(bookKey, state === 'aborted' ? 'idle' : state);
      return { stats };
    } catch (err) {
      if (signal && signal.aborted) {
        this.store.finishRun(runId, 'aborted', { error: 'aborted' });
        this.store.setBookState(bookKey, 'idle');
        return { stats: { aborted: true } };
      }
      const state = err && err.code === 'unauthorized' ? 'need-auth' : 'failed';
      report({ phase: state, message: (err && err.message) || String(err) });
      emitLog({ scope: 'run', level: 'error', msg: `${state}: ${(err && err.message) || String(err)}` });
      this.store.finishRun(runId, state, { error: (err && err.message) || String(err) });
      this.store.setBookState(bookKey, state);
      throw err;
    } finally {
      const usage = this.scheduler.takeUsage();
      if (usage.requests > 0) this.store.addUsage({ bookKey, runId, job: 'translate', ...usage });
      this.store.releaseLock(bookKey, holder);
    }
  }
}
