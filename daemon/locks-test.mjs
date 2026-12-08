// daemon/locks-test.mjs —— 书锁 / 单实例锁 / origin 迁移（纯函数 + 临时库 + 子进程）
// 跑法：node daemon/locks-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
const I = await import(pathToFileURL(path.join(here, 'instance-lock.mjs')).href);
const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => { pass++; console.log('  ok  ' + name); })
        .catch((e) => { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); });
    }
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + (e && e.message));
  }
  return Promise.resolve();
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(20); }
  return false;
};
const deadPid = () => spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
const aliveChild = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
const legacyTable = `CREATE TABLE workspace_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  bookKey TEXT DEFAULT '',
  kind TEXT DEFAULT '',
  volumeId TEXT DEFAULT '',
  level TEXT DEFAULT '',
  startIndex INTEGER DEFAULT 0,
  endIndex INTEGER DEFAULT 65535,
  state TEXT DEFAULT 'pending',
  progressJson TEXT DEFAULT '',
  siteProgressJson TEXT DEFAULT '',
  siteCreateAt INTEGER DEFAULT 0,
  siteFinishAt INTEGER DEFAULT 0,
  currentChapter TEXT DEFAULT '',
  error TEXT DEFAULT '',
  logJson TEXT DEFAULT '',
  sortOrder INTEGER DEFAULT 0,
  createdAt INTEGER,
  updatedAt INTEGER,
  startedAt INTEGER DEFAULT 0,
  finishedAt INTEGER DEFAULT 0
)`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-locks-test-'));
const store = new Store(path.join(dir, 'locks.db'));
const reset = () => store.db.exec('DELETE FROM locks');
const insertLock = (key, holder, at = Date.now()) => store.db
  .prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?)').run(key, holder, at);

console.log('== helper：holder / PID / 冲突文案 ==');
await t('makeLockHolder：role 清洗、空值回落、UUID 唯一', () => {
  const a = L.makeLockHolder('translate');
  const b = L.makeLockHolder('translate');
  assert.notEqual(a, b);
  assert.match(a, new RegExp(`^daemon:${process.pid}:translate:[0-9a-f-]{36}$`));
  assert.equal(L.makeLockHolder('a b!').split(':')[2], 'ab');
  assert.equal(L.makeLockHolder('__x-1').split(':')[2], '__x-1');
  assert.equal(L.makeLockHolder('').split(':')[2], 'run');
  assert.equal(L.makeLockHolder(null).split(':')[2], 'run');
});

await t('lockPid：完整 holder / 裸 PID / 非 daemon / 非数字', () => {
  assert.equal(L.lockPid('daemon:123:translate:x'), 123);
  assert.equal(L.lockPid('daemon:123'), 123);
  assert.equal(L.lockPid('daemon:00012:x'), 12);
  assert.equal(L.lockPid('daemon:123x'), 0);
  assert.equal(L.lockPid('daemon:abc'), 0);
  assert.equal(L.lockPid('daemon:0'), 0);
  assert.equal(L.lockPid('legacy-holder'), 0);
  assert.equal(L.lockPid(' daemon:123'), 0);
  assert.equal(L.lockPid(''), 0);
  assert.equal(L.lockPid(null), 0);
});

await t('pidAlive / lockAlive：存活、明确退出、无法判断', () => {
  const dead = deadPid();
  assert.equal(L.pidAlive(process.pid), true);
  assert.equal(L.pidAlive(dead), false);
  assert.equal(L.pidAlive(0), null);
  assert.equal(L.pidAlive(null), null);
  assert.equal(L.pidAlive('abc'), null);
  assert.equal(L.lockAlive(`daemon:${process.pid}:run:x`), true);
  assert.equal(L.lockAlive(`daemon:${dead}:run:x`), false);
  assert.equal(L.lockAlive('legacy-holder'), null);
});

await t('lockConflictText：无锁 / 活 / 死 / 无 PID 的新鲜与过期', () => {
  reset();
  assert.match(L.lockConflictText(store, 'book:txt/none'), /同书已有运行器在跑/);
  assert.equal(L.lockConflictText(null, 'book:txt/none'), '同书已有运行器在跑（锁被占用）：book:txt/none');

  const live = `daemon:${process.pid}:translate:x`;
  insertLock('book:txt/live', live);
  const liveText = L.lockConflictText(store, 'book:txt/live');
  assert.match(liveText, /holder=daemon:/);
  assert.match(liveText, /进程仍存活/);
  assert.match(liveText, /可在控制台「GPT 工作区 → 运行锁」清理/);

  const dead = deadPid();
  insertLock('book:txt/dead', `daemon:${dead}:translate:x`);
  assert.match(L.lockConflictText(store, 'book:txt/dead'), /进程已退出/);

  insertLock('book:txt/nopid', 'legacy-holder');
  assert.match(L.lockConflictText(store, 'book:txt/nopid'), /无 PID/);

  insertLock('book:txt/old', 'legacy-holder', Date.now() - 65000);
  assert.match(L.lockConflictText(store, 'book:txt/old'), /持锁 6[0-9]s/);
  reset();
});

console.log('== 心跳 / acquireBookLock ==');
await t('acquireBookLock：冲突 code；release 幂等；不会删掉接管者的锁', async () => {
  reset();
  const a = L.acquireBookLock({ store, bookKey: 'book:hb/release', role: 'translate' });
  assert.throws(() => L.acquireBookLock({ store, bookKey: 'book:hb/release', role: 'glossary' }),
    (e) => e && e.code === 'lock-conflict' && /holder=/.test(e.message));
  store.deleteLock('book:hb/release');
  const b = L.acquireBookLock({ store, bookKey: 'book:hb/release', role: 'glossary' });
  const holderB = store.getLock('book:hb/release').holder;
  a.release();
  a.release();
  assert.equal(store.getLock('book:hb/release').holder, holderB, '旧 handle 不能删新锁');
  b.release();
  assert.equal(store.getLock('book:hb/release'), null);
});

await t('心跳：at 确实前进；锁丢失只回调一次并自停', async () => {
  reset();
  const holder = L.makeLockHolder('translate');
  assert.equal(store.acquireLock('book:hb/tick', holder), true);
  const before = store.getLock('book:hb/tick').at;
  let lost = 0;
  const stop = L.startLockHeartbeat({ store, bookKey: 'book:hb/tick', holder, intervalMs: 25, onLost: () => { lost += 1; } });
  assert.equal(await waitUntil(() => store.getLock('book:hb/tick').at > before, 500), true, '心跳未刷新 at');
  store.deleteLock('book:hb/tick');
  assert.equal(await waitUntil(() => lost > 0, 500), true);
  await sleep(90);
  assert.equal(lost, 1, 'onLost 不应重复触发');
  stop();
});

await t('心跳：refresh 抛错只 warn、不触发 onLost；onLost 抛错不打断进程', async () => {
  const warnings = [];
  let lost = 0;
  const stop1 = L.startLockHeartbeat({
    store: { refreshLock() { throw new Error('db closed'); } },
    bookKey: 'book:hb/throw', holder: 'daemon:1:x', intervalMs: 20,
    onLost: () => { lost += 1; },
    log: { warn: (m) => warnings.push(m) },
  });
  await sleep(70);
  stop1();
  assert.ok(warnings.some((m) => /心跳失败/.test(m) && /db closed/.test(m)), JSON.stringify(warnings));
  assert.equal(lost, 0);

  const stop2 = L.startLockHeartbeat({
    store: { refreshLock() { return false; } },
    bookKey: 'book:hb/cb', holder: 'daemon:1:x', intervalMs: 20,
    onLost: () => { throw new Error('callback boom'); },
  });
  await sleep(70);
  stop2();
  assert.equal(typeof stop2, 'function');
});

console.log('== Store：锁语义 ==');
await t('acquireLock：空值拒绝 / 同 holder 重入 / 活 holder 互斥 / 死 PID 接管', () => {
  reset();
  assert.equal(store.acquireLock('', 'daemon:1:x'), false);
  assert.equal(store.acquireLock('book:s/a', ''), false);
  const h1 = `daemon:${process.pid}:translate:a`;
  const h2 = `daemon:${process.pid}:glossary:b`;
  assert.equal(store.acquireLock('book:s/a', h1), true);
  const at1 = store.getLock('book:s/a').at;
  store.db.prepare('UPDATE locks SET at = ? WHERE bookKey = ?').run(at1 - 50, 'book:s/a');
  assert.equal(store.acquireLock('book:s/a', h1), true);
  assert.ok(store.getLock('book:s/a').at > at1 - 50, '同 holder 重入应刷新 at');
  assert.equal(store.acquireLock('book:s/a', h2), false);
  const dead = deadPid();
  insertLock('book:s/dead', `daemon:${dead}:check:x`);
  assert.equal(store.acquireLock('book:s/dead', h2), true);
  assert.equal(store.getLock('book:s/dead').holder, h2);
  reset();
});

await t('acquireLock：无 PID 锁 TTL 前后 / 未来时间戳', () => {
  reset();
  insertLock('book:s/legacy-fresh', 'legacy', Date.now() - 1000);
  assert.equal(store.acquireLock('book:s/legacy-fresh', 'daemon:1:x'), false);
  insertLock('book:s/legacy-edge', 'legacy', Date.now() - L.LOCK_TTL_MS);
  assert.equal(store.acquireLock('book:s/legacy-edge', 'daemon:1:x'), true, 'TTL 边界可接管');
  insertLock('book:s/future', 'legacy', Date.now() + 60000);
  assert.equal(store.acquireLock('book:s/future', 'daemon:1:x'), false, '未来时间戳不算过期');
  reset();
});

await t('isLockActive：死 PID false / 活 PID true / 无 PID 看 TTL', () => {
  reset();
  assert.equal(store.isLockActive('book:s/none'), false);
  const dead = deadPid();
  insertLock('book:s/deadpid', `daemon:${dead}:run:x`);
  assert.equal(store.isLockActive('book:s/deadpid'), false);
  insertLock('book:s/livepid', `daemon:${process.pid}:run:x`);
  assert.equal(store.isLockActive('book:s/livepid'), true);
  insertLock('book:s/nopid-fresh', 'legacy', Date.now() - 1000);
  assert.equal(store.isLockActive('book:s/nopid-fresh'), true);
  insertLock('book:s/nopid-old', 'legacy', Date.now() - L.LOCK_TTL_MS - 1);
  assert.equal(store.isLockActive('book:s/nopid-old'), false);
  reset();
});

await t('refresh/release/delete/list：错 holder 不生效、排序稳定', () => {
  reset();
  const h = `daemon:${process.pid}:run:x`;
  assert.equal(store.acquireLock('book:s/rw', h), true);
  assert.equal(store.refreshLock('book:s/rw', 'daemon:999:run:y'), false);
  store.releaseLock('book:s/rw', 'daemon:999:run:y');
  assert.notEqual(store.getLock('book:s/rw'), null, '错 holder release 不能删锁');
  assert.equal(store.deleteLock('book:s/rw'), true);
  assert.equal(store.deleteLock('book:s/rw'), false);
  insertLock('book:s/z', 'legacy-z', 1000);
  insertLock('book:s/a', 'legacy-a', 1000);
  insertLock('book:s/m', 'legacy-m', 2000);
  assert.deepEqual(store.listLocks().map((x) => x.bookKey), ['book:s/a', 'book:s/z', 'book:s/m']);
  reset();
});

await t('清理：死进程锁忽略 exceptPid / 不碰无 PID；过期清理只清无 PID', () => {
  reset();
  const dead = deadPid();
  insertLock('book:s/dead', `daemon:${dead}:run:x`);
  insertLock('book:s/self', `daemon:${process.pid}:run:x`);
  insertLock('book:s/legacy', 'legacy');
  assert.equal(store.releaseLocksFromDeadProcesses(), 1);
  assert.equal(store.getLock('book:s/dead'), null);
  assert.notEqual(store.getLock('book:s/self'), null);
  assert.notEqual(store.getLock('book:s/legacy'), null);

  reset();
  insertLock('book:s/old-nopid', 'legacy', Date.now() - L.LOCK_TTL_MS - 5000);
  insertLock('book:s/fresh-nopid', 'legacy', Date.now() - 1000);
  insertLock('book:s/old-live-pid', `daemon:${process.pid}:run:x`, Date.now() - L.LOCK_TTL_MS - 5000);
  assert.equal(store.releaseStaleLocks(), 1);
  assert.equal(store.getLock('book:s/old-nopid'), null);
  assert.notEqual(store.getLock('book:s/fresh-nopid'), null);
  assert.notEqual(store.getLock('book:s/old-live-pid'), null, 'PID holder 由死进程清理负责');
  reset();
});

console.log('== 单实例锁 ==');
await t('instanceLockPath：相对路径解析成绝对路径', () => {
  const rel = path.relative(process.cwd(), path.join(dir, 'rel.db'));
  assert.equal(I.instanceLockPath(rel), path.resolve(rel) + '.serve.lock');
  assert.ok(path.isAbsolute(I.instanceLockPath(rel)));
  assert.equal(I.instanceLockPath(path.join(dir, 'abs.db')), path.join(dir, 'abs.db') + '.serve.lock');
});

await t('instance lock：写入 body；同进程二次获取；release 不误删他人', () => {
  const db = path.join(dir, 'inst-a.db');
  const a = I.acquireInstanceLock(db, { label: 'first' });
  const body = JSON.parse(fs.readFileSync(a.path, 'utf8'));
  assert.equal(body.pid, process.pid);
  assert.equal(body.dbPath, path.resolve(db));
  assert.equal(body.label, 'first');
  assert.ok(body.at > 0);
  const b = I.acquireInstanceLock(db, { label: 'second' });
  assert.equal(JSON.parse(fs.readFileSync(a.path, 'utf8')).label, 'second');
  a.release();
  assert.equal(fs.existsSync(a.path), false, '同 PID 的旧 handle 会删掉当前文件');
  b.release();
  assert.equal(fs.existsSync(a.path), false);

  const c = I.acquireInstanceLock(db, { label: 'owner' });
  fs.writeFileSync(c.path, JSON.stringify({ pid: process.pid + 1, at: Date.now(), dbPath: db, label: 'foreign' }), 'utf8');
  c.release();
  assert.equal(fs.existsSync(c.path), true, 'PID 不匹配时 release 不能删');
  fs.rmSync(c.path, { force: true });
});

await t('instance lock：畸形/空文件、死 PID 自动接管', () => {
  const db = path.join(dir, 'inst-b.db');
  const lockPath = I.instanceLockPath(db);
  fs.writeFileSync(lockPath, 'not-json', 'utf8');
  const a = I.acquireInstanceLock(db);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  a.release();

  fs.writeFileSync(lockPath, '', 'utf8');
  const b = I.acquireInstanceLock(db);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  b.release();

  const dead = deadPid();
  fs.writeFileSync(lockPath, JSON.stringify({ pid: dead, at: Date.now() }), 'utf8');
  const c = I.acquireInstanceLock(db);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  c.release();
});

await t('instance lock：活的外部 PID 拒绝，错误带 PID 与锁路径', async () => {
  const db = path.join(dir, 'inst-live.db');
  const child = aliveChild();
  try {
    const lockPath = I.instanceLockPath(db);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, at: Date.now() }), 'utf8');
    assert.throws(() => I.acquireInstanceLock(db), (e) => {
      assert.match(e.message, new RegExp(String(child.pid)));
      assert.match(e.message, /另一个 daemon 正在使用同一数据库/);
      assert.ok(e.message.includes(lockPath));
      return true;
    });
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(I.instanceLockPath(db), { force: true });
  }
});

await t('instance lock：真实子进程持有 → 拒绝；退出后可接管', async () => {
  const db = path.join(dir, 'inst-child.db');
  const childFile = path.join(dir, 'hold-lock.mjs');
  const modUrl = pathToFileURL(path.join(here, 'instance-lock.mjs')).href;
  fs.writeFileSync(childFile, [
    `import { acquireInstanceLock } from ${JSON.stringify(modUrl)};`,
    `const lock = acquireInstanceLock(${JSON.stringify(db)}, { label: 'child' });`,
    `console.log('READY');`,
    `setTimeout(() => { lock.release(); process.exit(0); }, 10000);`,
  ].join('\n'), 'utf8');
  const child = spawn(process.execPath, [childFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  try {
    assert.equal(await waitUntil(() => /READY/.test(out), 5000), true, '子进程未就绪：' + out);
    assert.throws(() => I.acquireInstanceLock(db), /另一个 daemon 正在使用同一数据库/);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  assert.equal(await waitUntil(() => !L.pidAlive(child.pid), 3000), true, '子进程 PID 仍被判定存活');
  const lock = I.acquireInstanceLock(db, { label: 'parent' });
  const lockBody = JSON.parse(fs.readFileSync(lock.path, 'utf8'));
  assert.equal(lockBody.label, 'parent');
  assert.ok(Number(lockBody.bootTime) > 0, '单实例锁记录开机时间戳 bootTime');
  lock.release();
});

await t('instance lock：跨系统重启（bootTime 偏差 > 60s）即使旧 PID 碰巧存活也可接管', async () => {
  const db = path.join(dir, 'inst-reboot.db');
  const lockPath = I.instanceLockPath(db);
  const child = aliveChild();
  try {
    const staleBoot = Math.round((Date.now() - os.uptime() * 1000) / 1000) - 3600;
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: child.pid, at: Date.now(), bootTime: staleBoot, dbPath: db, label: 'pre-reboot',
    }), 'utf8');
    const lock = I.acquireInstanceLock(db, { label: 'post-reboot' });
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
    lock.release();
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(lockPath, { force: true });
  }
});

console.log('== origin 迁移 ==');
await t('旧库补 origin 列并回填 site；重开幂等；daemon 行保留', () => {
  const dbPath = path.join(dir, 'legacy.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec(legacyTable);
  raw.prepare('INSERT INTO workspace_jobs(task, description, state, sortOrder, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)')
    .run('web/p/legacy', '旧行', 'pending', 1, 1, 1);
  raw.close();

  const s1 = new Store(dbPath);
  const row1 = s1.getWorkspaceJob('web/p/legacy');
  assert.equal(row1.origin, 'site');
  s1.addWorkspaceJob({ task: 'web/p/native', origin: 'daemon', state: 'pending', sortOrder: 2 });
  s1.close();

  const s2 = new Store(dbPath);
  assert.equal(s2.getWorkspaceJob('web/p/legacy').origin, 'site');
  assert.equal(s2.getWorkspaceJob('web/p/native').origin, 'daemon');
  s2.close();

  const s3 = new Store(dbPath);
  assert.equal(s3.getWorkspaceJob('web/p/legacy').origin, 'site');
  assert.equal(s3.getWorkspaceJob('web/p/native').origin, 'daemon');
  s3.close();
});

store.close();
fs.rmSync(dir, { recursive: true, force: true });

console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
