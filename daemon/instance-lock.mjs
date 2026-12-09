// daemon/instance-lock.mjs —— serve 单实例锁（同一 SQLite 只允许一个 serve）
// 锁文件是 <dbPath>.serve.lock；PID 明确已退出时自动接管，避免崩溃后必须手动删文件。
import fs from 'node:fs';
import path from 'node:path';
import { pidAlive } from './book-lock.mjs';

export function instanceLockPath(dbPath) {
  return `${path.resolve(dbPath)}.serve.lock`;
}

export function acquireInstanceLock(dbPath, { label = 'daemon' } = {}) {
  const lockPath = instanceLockPath(dbPath);
  const body = (pid) => JSON.stringify({ pid, at: Date.now(), dbPath: path.resolve(dbPath), label });
  const read = () => {
    try { return JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return null; }
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, body(process.pid), 'utf8');
      fs.closeSync(fd);
      return {
        path: lockPath,
        release() {
          try {
            const current = read();
            if (current && Number(current.pid) === process.pid) fs.unlinkSync(lockPath);
          } catch { /* 已被清理/无权删除都不影响退出 */ }
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const current = read();
      const pid = Number(current && current.pid) || 0;
      if (pid && pid !== process.pid && pidAlive(pid) !== false) {
        throw new Error(`另一个 daemon 正在使用同一数据库（PID ${pid}，锁文件 ${lockPath}）；请先停止它，或使用 --db 指定另一个数据库`);
      }
      try { fs.unlinkSync(lockPath); } catch { /* 另一个进程可能刚删掉 */ }
    }
  }
  throw new Error(`无法获取 daemon 单实例锁：${lockPath}`);
}
