// 控制台「从站点同步」按钮 e2e：点按钮 → 进入等待态 + daemon 置同步请求 → 模拟站点推送 /auth → 按钮恢复 + 状态行/toast 显示已同步
// 现状口径：只同步凭据（token）。端点池只在控制台维护，任务条目只走「加入 Daemon 队列」——
//   旧版页面即便带 workers 推送也会被服务端忽略；「从站点导入翻译器」已从 UI 删除。
// 依赖：临时 daemon 在 7359（--db daemon/.tmp-token-sync.db）；不需要 mock 站点
// 跑法：
//   node daemon/index.mjs serve --port 7359 --db daemon/.tmp-token-sync.db   （后台）
//   CDP_PORT=9334 node tools/cdp.mjs open http://127.0.0.1:7359/ui && node tools/cdp.mjs evalf tools/.e2e-token-sync.js
// 说明：真实场景里推送由站点页面（油猴）在 ≤5s 的 daemon 探测里完成；这里用 fetch 直接 POST /auth 模拟。
//       35s 超时路径不在本车道跑（太长），由 daemon-test 的「过期语义」用例覆盖。
const out = { checks: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const btn = () => document.getElementById('token-sync');
const hint = () => document.getElementById('token-sync-hint');
const settings = () => fetch('/settings').then((r) => r.json());
const ping = () => fetch('/ping').then((r) => r.json());
const serverModel = async () => (((await settings()).settings || {}).workers || []).map((w) => w.model);
const pushToken = (token) => fetch('/auth', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token, origin: 'https://n.novelia.cc', auto: true }),
});

try {
  check('「从站点同步」按钮存在且初始可用', !!btn() && btn().textContent.includes('从站点同步') && !btn().disabled, btn() && btn().textContent);
  check('提示行初始为用法说明（提到油猴）', /油猴/.test(hint().textContent), hint().textContent);
  check('端点池不再有「从站点导入翻译器」入口', !document.getElementById('pool-import-workers'), null);
  const before = await settings();
  const beforeAt = ((before.settings || {}).lastSync || {}).at || 0;
  const beforePool = JSON.stringify(((before.settings || {}).workers || []).map((w) => ({ id: w.id, model: w.model })));

  btn().click();
  await sleep(700);
  check('点击后进入等待态（禁用 + 「等待站点推送…」）', btn().disabled && /等待站点推送/.test(btn().textContent), btn().textContent);
  const mid = await settings();
  check('daemon 已置同步请求（/settings.authRequest）', !!((mid.settings || {}).authRequest || {}).at, JSON.stringify((mid.settings || {}).authRequest));
  check('同步请求不再带清单语义（authRequest.withWorkers 不存在）', ((mid.settings || {}).authRequest || {}).withWorkers === undefined, JSON.stringify((mid.settings || {}).authRequest));
  const ping1 = await ping();
  check('/ping.pendingAuth = true（油猴据此绕过指纹去重）', ping1.pendingAuth === true, JSON.stringify(ping1));
  check('/ping.pendingAuthWorkers = false（永远不会再推翻译器清单）', ping1.pendingAuthWorkers === false, JSON.stringify(ping1));

  // 模拟站点页面推送（真实场景：油猴 ≤5s 探测到 pendingAuth 后推一次）。
  // 故意带 workers：旧版油猴会这么推，服务端必须忽略。
  await fetch('/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-sync', workers: [{ id: 'w0', model: 'm-imported', endpoint: 'http://127.0.0.1:9/v1', key: 'k' }], origin: 'https://n.novelia.cc', auto: true }),
  });
  let restored = false;
  for (let i = 0; i < 25 && !restored; i += 1) {
    await sleep(400);
    if (!btn().disabled) restored = true;
  }
  check('推送到达 → 按钮恢复可用', restored, btn().textContent);
  check('成功 toast 含同步来源（已同步（… · 仅凭据））', /已同步（/.test(document.getElementById('toast').textContent), document.getElementById('toast').textContent);
  check('提示行回到用法说明（只刷新 token、不改端点池）', /只刷新 token/.test(hint().textContent) || /取当前 token/.test(hint().textContent), hint().textContent);
  const after = await settings();
  check('lastSync 已推进（按钮判据成立）', (((after.settings || {}).lastSync || {}).at || 0) > beforeAt, JSON.stringify((after.settings || {}).lastSync));
  check('同步请求已清位', !(after.settings || {}).authRequest, JSON.stringify((after.settings || {}).authRequest));
  check('状态行显示 token：已同步', /token：已同步/.test(document.getElementById('cred').textContent), document.getElementById('cred').textContent);
  check('旧版推送携带的 workers 被忽略：端点池原样', JSON.stringify(((after.settings || {}).workers || []).map((w) => ({ id: w.id, model: w.model }))) === beforePool,
    JSON.stringify(((after.settings || {}).workers || []).map((w) => w.id)));

  // ---- 第二段：旧版「导入翻译器」请求（withWorkers=true）被服务端忽略 ----
  const legacyReq = await fetch('/auth/request', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ withWorkers: true }),
  }).then((r) => r.json());
  check('旧版 withWorkers 请求返回 withWorkers=false', legacyReq.withWorkers === false, JSON.stringify(legacyReq));
  const reqState = await settings();
  check('服务端 authRequest 不再记录 withWorkers', (((reqState.settings || {}).authRequest || {}).withWorkers) === undefined, JSON.stringify((reqState.settings || {}).authRequest));
  const ping2 = await ping();
  check('/ping.pendingAuthWorkers 仍为 false', ping2.pendingAuthWorkers === false, JSON.stringify(ping2));
  await pushToken('e2e-token-legacy-clear');
  const cleared = await settings();
  check('任意 /auth 推送都清位（不再等清单）', !(cleared.settings || {}).authRequest, JSON.stringify((cleared.settings || {}).authRequest));

  // ---- 第三段：端点池有未保存编辑（POOL_DIRTY）时，同步结束不能静默清掉用户的卡片 ----
  await sleep(600);
  const w0Chip = () => document.querySelector('#pool-list .lgm-chip[data-id="w0"]');
  const poolModel = (id) => {
    const it = Array.isArray(POOL_ITEMS) ? POOL_ITEMS.find((x) => x.id === id) : null;
    return it ? it.model : '';
  };
  if (!w0Chip()) {
    // 临时库可能从空池开始：先经设置页保存一个端点，保证有卡片可改
    await fetch('/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workers: [{ id: 'w0', model: 'm', endpoint: 'http://127.0.0.1:9/v1', key: 'k', concurrency: 1, profile: { id: '', values: {} } }] }),
    });
    const nav = [...document.querySelectorAll('#side-nav button')].find((b) => b.dataset.tab === 'settings');
    nav.click();
    await sleep(800);
  }
  check('端点池里有一个模型胶囊（w0）', !!w0Chip(), document.querySelectorAll('#pool-list .lgm-chip').length);
  w0Chip().querySelector('.lgm-chip-btn').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await sleep(150);
  $('pe-model').value = 'e2e-unsaved-model';
  $('pe-apply').click();   // applyPoolEditModal 把 POOL_DIRTY 置真
  await sleep(150);
  const waitEnabled = async (b) => {
    for (let i = 0; i < 25; i += 1) { await sleep(300); if (!b.disabled) return true; }
    return false;
  };

  btn().click();
  await sleep(700);
  await pushToken('e2e-token-dirty-1');
  check('脏池 + 仅凭据同步：按钮恢复', await waitEnabled(btn()), btn().textContent);
  await sleep(500);
  check('脏池 + 仅凭据同步：未保存的模型编辑仍在（没被 loadSettings 清掉）', poolModel('w0') === 'e2e-unsaved-model', poolModel('w0'));
  check('脏池 + 仅凭据同步：服务端端点池未被改动', JSON.stringify(await serverModel()) === JSON.stringify(['m']), JSON.stringify(await serverModel()));

  // 再点一次「从站点同步」：跳过重载时 LAST_SYNC_AT 必须已推进，否则第一个 1.5s 轮询就拿上一轮推送判成功
  btn().click();
  await sleep(2400);
  check('脏池 + 再次同步：基准已推进，不会被上一轮推送立刻判成功（按钮仍在等待）', btn().disabled, btn().textContent);
  await pushToken('e2e-token-dirty-2');
  check('脏池 + 再次同步：新推送到达后恢复', await waitEnabled(btn()), btn().textContent);
  await sleep(500);
  check('脏池 + 再次同步：未保存编辑依旧保留', poolModel('w0') === 'e2e-unsaved-model', poolModel('w0'));
  check('脏池 + 再次同步：服务端端点池仍未被改动', JSON.stringify(await serverModel()) === JSON.stringify(['m']), JSON.stringify(await serverModel()));
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
