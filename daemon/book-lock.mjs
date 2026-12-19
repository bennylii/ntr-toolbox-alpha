// daemon/book-lock.mjs —— 同书互斥锁：唯一 holder、心跳、死进程接管、冲突文案
// holder 形如 daemon:<pid>:<role>:<uuid>；PID 用于跨进程判断锁持有者是否还活着。
import crypto from 'node:crypto';

export const LOCK_TTL_MS = 15 * 60 * 1000;
export const LOCK_HEARTBEAT_MS = 60 * 1000;

export function makeLockHolder(role = 'run') {
  const clean = String(role || 'run').replace(/[^a-z0-9_-]/gi, '') || 'run';
  return `daemon:${process.pid}:${clean}:${crypto.randomUUID()}`;
}

export function lockPid(holder) {
  const m = /^daemon:(\d+)(?::|$)/.exec(String(holder || ''));
  return m ? Number(m[1]) : 0;
}

// true=存活；false=明确已退出（ESRCH）；null=无法判断（没有 PID / EPERM 权限不足或系统 PID 复用等）
export function pidAlive(pid) {
  const n = Number(pid) || 0;
  if (!n) return null;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    if (e && e.code === 'ESRCH') return false;
    return null;   // EPERM 等无法确认归属：由 TTL / bootTime 接管，防止 PID 复用永不释放
  }
}

export function lockAlive(holder) {
  const pid = lockPid(holder);
  return pid ? pidAlive(pid) : null;
}

export function lockConflictText(store, bookKey) {
  const key = String(bookKey || '');
  const lock = store && typeof store.getLock === 'function' ? store.getLock(key) : null;
  if (!lock) return `同书已有运行器在跑（锁被占用）：${key}`;
  const ageMs = Math.max(0, Date.now() - Number(lock.at || 0));
  const alive = lockAlive(lock.holder);
  return [
    `同书已有运行器在跑（锁被占用）：${key}`,
    `holder=${lock.holder}`,
    `持锁 ${Math.round(ageMs / 1000)}s`,
    alive === true ? '进程仍存活' : (alive === false ? '进程已退出' : '无 PID'),
    '可在控制台「GPT 工作区 → 运行锁」清理',
  ].join('；');
}

export function startLockHeartbeat({ store, bookKey, holder, intervalMs = LOCK_HEARTBEAT_MS, onLost = null, log = null } = {}) {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    let ok = false;
    try {
      ok = store.refreshLock(bookKey, holder);
    } catch (e) {
      if (log && typeof log.warn === 'function') log.warn(`[lock] 心跳失败 ${bookKey}：${(e && e.message) || e}`);
      return;
    }
    if (ok) return;
    if (log && typeof log.warn === 'function') log.warn(`[lock] 锁已丢失 ${bookKey}（${holder}）`);
    if (typeof onLost === 'function') {
      try { onLost(); } catch { /* 回调异常不能打断进程 */ }
    }
    stop();
  }, Math.max(10, Number(intervalMs) || LOCK_HEARTBEAT_MS));
  if (timer.unref) timer.unref();
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}

// 获取锁 + 启心跳；release() 幂等，先停心跳再按 holder 精确释放。
export function acquireBookLock({ store, bookKey, role = 'run', log = null, onLost = null } = {}) {
  const holder = makeLockHolder(role);
  if (!store.acquireLock(bookKey, holder)) {
    const err = new Error(lockConflictText(store, bookKey));
    err.code = 'lock-conflict';
    throw err;
  }
  const stop = startLockHeartbeat({ store, bookKey, holder, log, onLost });
  let released = false;
  return {
    holder,
    touch() { return store.refreshLock(bookKey, holder); },
    release() {
      stop();
      if (released) return;
      released = true;
      try { store.releaseLock(bookKey, holder); } catch { /* 清理失败交给 janitor */ }
    },
  };
}
