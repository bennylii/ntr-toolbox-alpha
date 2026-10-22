// 真 daemon 集成：n.novelia.cc 的 userjs → 本机 daemon 原生队列（不写站点）
// 前置：node daemon/index.mjs serve --port 7372 --db daemon/.live-add-test.db（空库）
// 跑法：node tools/.run-suite.mjs tools/.e2e-daemon-queue-live.js \
//        "http://127.0.0.1:8790/novel/mock-src?daemon=7372&run=<ts>"
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(100); }
  return false;
};
const params = new URLSearchParams(location.search);
const PORT = params.get('daemon') || '7372';
const BASE = `http://127.0.0.1:${PORT}`;
const TASK = `web/mock/live-add-${Date.now()}?level=all&startIndex=0&endIndex=2`;
const setSetting = (mod, name, value) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; return s; };

try {
  const box = window._NTRToolBox;
  const modules = box.configuration.modules || [];
  const addMod = modules.find((m) => m.name === '加入 Daemon 队列');
  const daemonMod = modules.find((m) => m.name === 'Daemon 连接');
  check('真机：模块与 Daemon 连接都在', !!addMod && !!daemonMod);
  const origAddr = daemonMod ? (daemonMod.settings.find((x) => x.name === 'Daemon 地址') || {}).value : '';
  const origTasks = addMod ? (addMod.settings.find((x) => x.name === '任务串（留空=当前页）') || {}).value : '';
  const origDesc = addMod ? (addMod.settings.find((x) => x.name === '说明') || {}).value : '';
  const origGpt = localStorage.getItem('workspace-gpt');
  setSetting(daemonMod, 'Daemon 地址', BASE);
  setSetting(addMod, '任务串（留空=当前页）', TASK + ' | 真机集成');
  setSetting(addMod, '说明', '');
  const ping = await fetch(BASE + '/ping').then((r) => r.json());
  check('真 daemon /ping 可达', ping && ping.ok === true, ping);
  await addMod.run(addMod);
  check('提交后队列出现原生任务（origin=daemon）', await waitFor(async () => {
    const st = await fetch(BASE + '/workspace').then((r) => r.json());
    return (st.queue || []).some((j) => j.task === TASK && j.origin === 'daemon' && j.state === 'pending');
  }, 5000));
  const st = await fetch(BASE + '/workspace').then((r) => r.json());
  const row = (st.queue || []).find((j) => j.task === TASK);
  check('任务描述/可执行/未自动开跑', !!row && row.description === '真机集成' && st.running === false, row);
  check('原生任务不产生站点写回操作', st.ops.pending === 0 && st.ops.inflight === 0, st.ops);
  check('站点 workspace-gpt 没被本次添加改动', localStorage.getItem('workspace-gpt') === origGpt, {
    before: String(origGpt).slice(0, 80), after: String(localStorage.getItem('workspace-gpt')).slice(0, 80),
  });
  // 清理：从 daemon 删掉（不写站点）
  const del = await fetch(BASE + '/workspace/control', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', task: TASK }),
  }).then((r) => r.json());
  check('删除原生任务成功', del.ok === true, del);
  const st2 = await fetch(BASE + '/workspace').then((r) => r.json());
  check('清理后队列为空', (st2.queue || []).length === 0 && st2.ops.pending === 0, st2.queue);
  setSetting(daemonMod, 'Daemon 地址', origAddr);
  setSetting(addMod, '任务串（留空=当前页）', origTasks);
  setSetting(addMod, '说明', origDesc);
  if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
  out.notes.push('cleanup: 原生任务已删除、Daemon 地址/模块设置/workspace-gpt 已还原');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
