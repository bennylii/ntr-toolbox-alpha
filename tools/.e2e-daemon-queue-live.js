// 真 daemon 集成：n.novelia.cc 的 userjs → 本机 daemon 原生队列（不写站点）
// 前置：node daemon/index.mjs serve --port 7372 --db daemon/.live-add-test.db（空库）
// 跑法：node tools/.run-suite.mjs tools/.e2e-daemon-queue-live.js \
//        "http://127.0.0.1:8790/novel/mock-src?daemon=7372&run=<ts>"
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(100); }
  return false;
};
const params = new URLSearchParams(location.search);
const PORT = params.get('daemon') || '7372';
const BASE = `http://127.0.0.1:${PORT}`;
const RUN = Date.now();
const setSetting = (mod, name, value) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; return s; };
const settingValue = (mod, name) => ((mod.settings.find((x) => x.name === name) || {}).value);
const wsGet = () => fetch(BASE + '/workspace').then((r) => r.json());
const control = (body) => fetch(BASE + '/workspace/control', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));
const findRow = async (task) => ((await wsGet()).queue || []).find((j) => j.task === task);
const waitRow = (task) => waitFor(async () => !!(await findRow(task)), 5000);
const created = [];
const cleanupTask = async (task) => {
  try { await control({ action: 'delete', task }); } catch { /* 已删/daemon 已停 */ }
};

let addMod = null;
let daemonMod = null;
let origAddr = '';
let origTasks = '';
let origDesc = '';
let origLevel = '';
let origTop = false;
let origGpt = null;
let origPath = '';
let origTitle = '';

try {
  const box = window._NTRToolBox;
  const modules = box.configuration.modules || [];
  addMod = modules.find((m) => m.name === '加入 Daemon 队列');
  daemonMod = modules.find((m) => m.name === 'Daemon 连接');
  check('真机：模块与 Daemon 连接都在', !!addMod && !!daemonMod);

  origAddr = daemonMod ? settingValue(daemonMod, 'Daemon 地址') : '';
  origTasks = addMod ? settingValue(addMod, '任务串（留空=当前页）') : '';
  origDesc = addMod ? settingValue(addMod, '说明') : '';
  origLevel = addMod ? settingValue(addMod, '档位') : '';
  origTop = addMod ? settingValue(addMod, '置顶') : false;
  origGpt = localStorage.getItem('workspace-gpt');
  origPath = location.pathname + location.search + location.hash;
  origTitle = document.title;

  setSetting(daemonMod, 'Daemon 地址', BASE);
  const ping = await fetch(BASE + '/ping').then((r) => r.json());
  check('真 daemon /ping 可达', ping && ping.ok === true, ping);

  // 1) 当前页 /novel/{provider}/{id}：留空自动整本，daemon 侧必须解析为可执行
  history.replaceState({}, '', '/novel/mock/provider/live-id');
  document.title = '真机当前页';
  setSetting(addMod, '任务串（留空=当前页）', '');
  setSetting(addMod, '说明', '真机当前页');
  setSetting(addMod, '档位', '常规');
  setSetting(addMod, '置顶', false);
  await addMod.run(addMod);
  const novelTask = `web/mock/provider/live-id?level=normal&forceMetadata=false&startIndex=0&endIndex=65536`;
  created.push(novelTask);
  check('当前页 /novel 整本任务进入真 daemon', await waitRow(novelTask), novelTask);
  const novelRow = await findRow(novelTask);
  check('当前页任务 origin/pending/说明正确', !!novelRow && novelRow.origin === 'daemon' && novelRow.state === 'pending' && novelRow.description === '真机当前页', novelRow);
  check('当前页任务 bookKey 解析正确', !!novelRow && novelRow.bookKey === 'web:mock/provider', novelRow && novelRow.bookKey);

  // 2) 文库详情：留空拉卷目录，真实 /api/wenku 返回 v1
  await cleanupTask(novelTask);
  await waitFor(async () => !(await findRow(novelTask)), 3000);
  history.replaceState({}, '', '/wenku/mock-src');
  setSetting(addMod, '任务串（留空=当前页）', '');
  setSetting(addMod, '说明', '真机文库');
  await addMod.run(addMod);
  const wenkuTask = `wenku/mock-src/v1?level=normal&forceMetadata=false&startIndex=0&endIndex=65536`;
  created.push(wenkuTask);
  check('文库详情按卷进入真 daemon', await waitRow(wenkuTask), wenkuTask);
  const wenkuRow = await findRow(wenkuTask);
  check('文库任务 origin/bookKey/卷正确', !!wenkuRow && wenkuRow.origin === 'daemon' && wenkuRow.bookKey === 'wenku:mock-src' && wenkuRow.volumeId === 'v1', wenkuRow);

  // 3) 重复添加：不新增第二行；top 多任务保持输入顺序
  await cleanupTask(wenkuTask);
  await waitFor(async () => !(await findRow(wenkuTask)), 3000);
  const dup = `web/mock/live-dup-${RUN}?level=all`;
  setSetting(addMod, '任务串（留空=当前页）', `${dup} | 重复测试`);
  setSetting(addMod, '置顶', false);
  await addMod.run(addMod);
  await waitRow(dup);
  await addMod.run(addMod);
  await sleep(400);
  const stDup = await wsGet();
  check('重复添加只保留一行', stDup.queue.filter((x) => x.task === dup).length === 1, stDup.queue.filter((x) => x.task === dup));
  created.push(dup);
  await cleanupTask(dup);
  await waitFor(async () => !(await findRow(dup)), 3000);

  const topA = `web/mock/live-top-a-${RUN}?level=all`;
  const topB = `web/mock/live-top-b-${RUN}?level=all`;
  setSetting(addMod, '任务串（留空=当前页）', `${topA}\n${topB}`);
  setSetting(addMod, '置顶', true);
  await addMod.run(addMod);
  await waitRow(topA); await waitRow(topB);
  const stTop = await wsGet();
  const topOrder = stTop.queue.map((x) => x.task).filter((x) => x === topA || x === topB);
  check('多任务置顶保持输入顺序', topOrder[0] === topA && topOrder[1] === topB, topOrder);
  created.push(topA, topB);

  // 4) 原生任务不产生站点写回，站点 localStorage 不被改动
  const st = await wsGet();
  check('原生任务不产生站点写回操作', st.ops.pending === 0 && st.ops.inflight === 0, st.ops);
  check('站点 workspace-gpt 没被本次添加改动', localStorage.getItem('workspace-gpt') === origGpt, {
    before: String(origGpt).slice(0, 80), after: String(localStorage.getItem('workspace-gpt')).slice(0, 80),
  });
  out.notes.push('cleanup: 原生任务会在 finally 删除；Daemon 地址/模块设置/标题/路径/workspace-gpt 还原');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
} finally {
  for (const task of created) await cleanupTask(task);
  try {
    const st = await wsGet();
    check('清理后队列与 ops 归零', (st.queue || []).length === 0 && st.ops.pending === 0 && st.ops.inflight === 0, {
      queue: (st.queue || []).map((x) => x.task), ops: st.ops,
    });
  } catch (e) {
    out.notes.push('cleanup state check skipped: ' + ((e && e.message) || e));
  }
  try {
    if (daemonMod) setSetting(daemonMod, 'Daemon 地址', origAddr);
    if (addMod) {
      setSetting(addMod, '任务串（留空=当前页）', origTasks);
      setSetting(addMod, '说明', origDesc);
      setSetting(addMod, '档位', origLevel);
      setSetting(addMod, '置顶', origTop);
    }
    if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
    document.title = origTitle;
    history.replaceState({}, '', origPath);
  } catch (e) {
    out.notes.push('cleanup error: ' + ((e && e.message) || e));
  }
}
return JSON.stringify(out, null, 1);
