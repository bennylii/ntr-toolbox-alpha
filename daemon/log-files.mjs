// 任务和控制台共用的日志目录、逆向尾读与迁移校验。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const canonical = s => process.platform === 'win32' ? s.toLowerCase() : s;
const stem = name => name.replace(/\.(db|sqlite|sqlite3)$/i, '') || 'db';
export function logRootFor(dbPath) {
  if (dbPath === ':memory:') return fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-logs-'));
  const file = path.resolve(dbPath);
  const logs = path.join(path.dirname(file), 'logs');
  if (canonical(path.basename(file)) === 'daemon.db') return logs;
  const key = crypto.createHash('sha256').update(canonical(file)).digest('hex');
  return path.join(logs, 'by-db', key);
}

// 从末尾跳过空行后，每个 LF 都占一个位置（包括内部坏行）。计数模式仅保留一块。
function scan(file, limit, countOnly) {
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (e) { if (e.code === 'ENOENT') return { lines: 0, logs: [], complete: true }; throw e; }
  try {
    const chunks = [];
    const block = Buffer.allocUnsafe(64 * 1024);
    let pos = fs.fstatSync(fd).size, lines = 0, finished = false;
    while (pos > 0 && !finished) {
      const len = Math.min(pos, block.length);
      pos -= len;
      let read = 0;
      while (read < len) {
        const n = fs.readSync(fd, block, read, len - read, pos + read);
        if (!n) throw Error('日志文件在读取期间被截断');
        read += n;
      }
      let start = 0, end = len;
      for (let i = len - 1; i >= 0; i--) {
        if (!lines) {
          if (block[i] === 10 || block[i] === 13) { end = i; continue; }
          lines = 1;
        } else if (block[i] === 10) {
          if (limit && lines >= limit) { finished = true; start = i + 1; break; }
          lines++;
        }
      }
      if (!countOnly && end > start) chunks.push(Buffer.from(block.subarray(start, end)));
    }
    const logs = [];
    if (chunks.length) for (const line of Buffer.concat(chunks.reverse()).toString('utf8').split('\n')) {
      if (line) try { logs.push(JSON.parse(line)); } catch { /* 保留物理行计数 */ }
    }
    return { lines, logs, complete: !finished };
  } finally { fs.closeSync(fd); }
}

export const countLines = file => scan(file, 0, true).lines;
export function readTail(file, limit, knownCount) {
  const { logs, lines, complete } = scan(file, Math.max(0, Math.floor(Number(limit) || 0)), false);
  const count = complete ? lines : (knownCount > lines ? knownCount : countLines(file));
  return { count, logs };
}

// 同目录内发布。写入或校验失败时保留原件，重启可从头再做。
function publishFile(dest, prepare) {
  const tmp = dest + '.' + crypto.randomUUID() + '.tmp';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    prepare(tmp);
    if (!fs.existsSync(dest)) fs.renameSync(tmp, dest);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function copyVerified(source, dest) {
  const before = fs.statSync(source);
  publishFile(dest, tmp => {
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
    const after = fs.statSync(source);
    if (before.size !== fs.statSync(tmp).size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || countLines(tmp) !== countLines(source)) {
      throw Error('迁移时日志发生变化');
    }
    fs.utimesSync(tmp, before.atime, before.mtime);
  });
}

// 旧库内联日志有条数上限。仅当磁盘内容已经完整落地，才允许事务清空 logJson。
export function migrateInlineLogs(dest, raw) {
  let list;
  try { list = JSON.parse(raw); } catch { /* 无法解析的原始数据一并留档 */ }
  if (Array.isArray(list)) {
    if (!list.length) return { count: countLines(dest) };
    const text = list.map(entry => JSON.stringify(entry)).join('\n') + '\n';
    const size = Buffer.byteLength(text);
    if (!fs.existsSync(dest)) publishFile(dest, tmp => {
      fs.writeFileSync(tmp, text, { flag: 'wx', flush: true });
      if (fs.statSync(tmp).size !== size || countLines(tmp) !== list.length) throw Error('旧任务日志迁移校验失败');
    });
    if (fs.statSync(dest).size === size && fs.readFileSync(dest, 'utf8') === text) return { count: list.length };
  }
  // 目的文件可能已有更新的日志。单独保存旧数据，文件名可复用且不参与 NDJSON 清理。
  const backup = dest + '.legacy-' + crypto.createHash('sha256').update(raw).digest('hex') + '.json';
  if (!fs.existsSync(backup)) publishFile(backup, tmp => fs.writeFileSync(tmp, raw, { flag: 'wx', flush: true }));
  if (fs.readFileSync(backup, 'utf8') !== raw) throw Error('旧任务日志备份校验失败');
  return { count: countLines(dest), backup };
}

// 旧目录是多库共享的。只能迁移唯一归属的任务文件，UI 文件缺乏可核对的库标识。
export function migrateLogDirectory(store) {
  if (store.dbPath === ':memory:' || path.basename(store.logRoot) === 'logs') return;
  const file = path.resolve(store.dbPath);
  const name = stem(path.basename(file));
  const old = path.join(path.dirname(file), 'logs', name);
  if (!fs.existsSync(old)) return;
  const marker = 'logMigration:' + path.basename(store.logRoot);
  const previous = store.getConfig(marker);
  if (previous?.done) return;
  const siblings = fs.readdirSync(path.dirname(file), { withFileTypes: true }).filter(e => e.isFile() && canonical(stem(e.name)) === canonical(name));
  const shared = previous?.shared || siblings.length !== 1;
  const ui = path.join(old, 'ui');
  if (shared || fs.existsSync(ui)) store.logMigrationWarning = `旧日志目录归属待核对，保留原件 ${old}`;
  const rows = store.db.prepare("SELECT task FROM workspace_jobs WHERE COALESCE(logJson, '') = ''").all();
  for (const { task } of rows) {
    const dest = store.workspaceLogPath(task);
    const src = path.join(old, 'workspace', path.basename(dest));
    // 上次可能已改名，尚未提交计数和完成标记。以新文件为准，不再复制。
    if (fs.existsSync(dest)) {
      if (!shared && fs.existsSync(src)) store.setWorkspaceLogCount(task, countLines(dest));
      continue;
    }
    if (!fs.existsSync(src)) continue;
    if (shared) { store.pendingLogMigration.add(task); continue; }
    copyVerified(src, dest);
    store.setWorkspaceLogCount(task, countLines(dest));
  }
  store.setConfig(marker, { done: !shared, shared });
}
