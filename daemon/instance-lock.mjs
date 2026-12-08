// daemon/instance-lock.mjs —— serve 单实例锁（同一 SQLite 只允许一个 serve）
// 锁文件是 <dbPath>.serve.lock；PID 明确已退出时自动接管，避免崩溃后必须手动删文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pidAlive } from './book-lock.mjs';

const currentBootTimeSec = () => Math.round((Date.now() - os.uptime() * 1000) / 1000);

export function instanceLockPath(dbPath) {
  return `${path.resolve(dbPath)}.serve.lock`;
}

export function acquireInstanceLock(dbPath, { label = 'daemon', bootTime = null } = {}) {
  const lockPath = instanceLockPath(dbPath);
  const myBoot = bootTime != null && Number.isFinite(Number(bootTime)) ? Number(bootTime) : currentBootTimeSec();
  const body = (pid) => JSON.stringify({
    pid, at: Date.now(), bootTime: myBoot, dbPath: path.resolve(dbPath), label,
  });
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
      const lockBoot = Number(current && current.bootTime) || 0;
      const crossedReboot = lockBoot > 0 && Math.abs(lockBoot - myBoot) > 60;
      const alive = pid ? pidAlive(pid) : false;
      // 跨系统重启（bootTime 不一致）或 PID 明确已退出（false）才接管；
      // 同一开机周期内 EPERM（null，如管理员权限启动的 daemon）保守拒绝，避免双 serve 抢同一 SQLite
      if (!crossedReboot && pid && pid !== process.pid && alive !== false) {
        throw new Error(`另一个 daemon 正在使用同一数据库（PID ${pid}，锁文件 ${lockPath}）；请先停止它，或使用 --db 指定另一个数据库`);
      }
      try { fs.unlinkSync(lockPath); } catch { /* 另一个进程可能刚删掉 */ }
    }
  }
  throw new Error(`无法获取 daemon 单实例锁：${lockPath}`);
}
