// daemon/job-queue.mjs —— 进程级单队列（FIFO 串行跑 runBook；控制面 /run 与 Agent 工具共用）
// 语义：同一时刻最多一个 runBook（避免并发改写共享配置/抢锁）；每项都有状态与终态快照。
export function createJobQueue({ resolveRunner, log = console, cap = 50 } = {}) {
  const items = [];
  let seq = 0;
  let pumping = false;
  let activeItem = null;
  let activeController = null;
  let activeDone = null;

  const publicItem = (it) => ({
    id: it.id, bookKey: it.bookKey, job: it.job, state: it.state,
    enqueuedAt: it.enqueuedAt, startedAt: it.startedAt || 0, finishedAt: it.finishedAt || 0,
    error: it.error || '', stats: it.stats || null, options: it.options || {},
    progress: it.progress || null,
  });

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const item = items.find((q) => q.state === 'queued');
        if (!item) break;
        item.state = 'running';
        item.startedAt = Date.now();
        activeItem = item;
        activeController = new AbortController();
        let settleRun;
        activeDone = new Promise((r) => { settleRun = r; });
        try {
          const runner = resolveRunner ? resolveRunner(item.job) : null;
          if (!runner) throw new Error(`${item.job} 管线未装配`);
          // progress：runner 可在执行中持续上报（publicItem 暴露给前端轮询）；不用的 runner 忽略即可
          const result = await runner.runBook(item.bookKey, {
            signal: activeController.signal,
            options: item.options,
            reviewBatch: item.reviewBatch,
            progress: (p) => { item.progress = p; },
          });
          item.stats = result?.stats || null;
          if (activeController.signal.aborted && item.state !== 'done') {
            item.state = 'aborted';
            item.error = item.error || '服务已请求中止';
          } else {
            item.state = 'done';
          }
        } catch (e) {
          item.state = activeController && activeController.signal.aborted ? 'aborted' : 'failed';
          item.stats = e.stats || null;
          item.error = (e && e.message) || String(e);
          log.log(`[queue] ${item.job} ${item.bookKey} 失败: ${item.error}`);
        } finally {
          item.finishedAt = Date.now();
          if (item._settle) item._settle(publicItem(item));
          activeItem = null;
          activeController = null;
          settleRun();
          activeDone = null;
        }
        // 限制的是历史记录，未开始的任务仍要能被领取和单独取消。
        while (items.length > cap && items[0].state !== 'queued') items.shift();
      }
    } finally {
      pumping = false;
    }
  }

  return {
    // 入队并返回 { item, id, done }：done 在该项到达终态时 resolve（失败也 resolve，带 error/state）
    enqueue({ bookKey, job, options = {}, signal, reviewBatch }) {
      const item = { id: (seq += 1), bookKey, job, options, reviewBatch, state: 'queued', enqueuedAt: Date.now() };
      const cancel = () => {
        if (item === activeItem) activeController.abort();
        else if (item.state === 'queued') {
          item.state = 'aborted';
          item.error = '任务已取消';
          item.finishedAt = Date.now();
          item._settle(publicItem(item));
        }
      };
      const done = new Promise((resolve) => {
        item._settle = (result) => {
          signal?.removeEventListener('abort', cancel);
          delete item.reviewBatch;
          item._settle = null;
          resolve(result);
        };
      });
      items.push(item);
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      pump();
      return { id: item.id, item, done };
    },
    async abortAll(reason = '服务正在停止') {
      let cancelled = 0;
      for (const q of items) {
        if (q.state === 'queued') {
          q.state = 'aborted';
          q.error = reason;
          q.finishedAt = Date.now();
          if (q._settle) q._settle(publicItem(q));
          cancelled += 1;
        }
      }
      if (activeController && activeItem) {
        activeItem.error = reason;
        try { activeController.abort(); } catch { /* ignore */ }
        cancelled += 1;
      }
      return { cancelled, currentDone: activeDone || Promise.resolve() };
    },
    list: () => items.map(publicItem),
    get: (id) => {
      const item = items.find((q) => q.id === Number(id));
      return item ? publicItem(item) : null;
    },
    size: () => items.length,
    busy: () => pumping,
  };
}
