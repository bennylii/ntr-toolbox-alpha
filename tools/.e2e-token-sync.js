// 控制台「从站点同步」按钮 e2e：点按钮 → 进入等待态 + daemon 置同步请求 → 模拟站点推送 /auth → 按钮恢复 + 状态行/toast 显示已同步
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

try {
  check('「从站点同步」按钮存在且初始可用', !!btn() && btn().textContent.includes('从站点同步') && !btn().disabled, btn() && btn().textContent);
  check('提示行初始为用法说明（提到油猴）', /油猴/.test(hint().textContent), hint().textContent);
  const before = await fetch('/settings').then((r) => r.json());
  const beforeAt = ((before.settings || {}).lastSync || {}).at || 0;

  btn().click();
  await sleep(700);
  check('点击后进入等待态（禁用 + 「等待站点推送…」）', btn().disabled && /等待站点推送/.test(btn().textContent), btn().textContent);
  const mid = await fetch('/settings').then((r) => r.json());
  check('daemon 已置同步请求（/settings.authRequest）', !!((mid.settings || {}).authRequest || {}).at, JSON.stringify((mid.settings || {}).authRequest));
  check('「从站点同步」只刷凭据（withWorkers=false，不碰端点池）', (((mid.settings || {}).authRequest || {}).withWorkers) === false, JSON.stringify((mid.settings || {}).authRequest));
  const ping = await fetch('/ping').then((r) => r.json());
  check('/ping.pendingAuth = true（油猴据此绕过指纹去重）', ping.pendingAuth === true, JSON.stringify(ping));
  check('/ping.pendingAuthWorkers = false（自动推送不带翻译器清单）', ping.pendingAuthWorkers === false, JSON.stringify(ping));

  // 模拟站点页面推送（真实场景：油猴 ≤5s 探测到 pendingAuth 后推一次）
  await fetch('/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-sync', workers: [{ id: 'w0', model: 'm', endpoint: 'http://127.0.0.1:9/v1', key: 'k' }], origin: 'https://n.novelia.cc', auto: true }),
  });
  let restored = false;
  for (let i = 0; i < 25 && !restored; i += 1) {
    await sleep(400);
    if (!btn().disabled) restored = true;
  }
  check('推送到达 → 按钮恢复可用', restored, btn().textContent);
  check('成功 toast 含同步来源（已同步（UA · N 个翻译器））', /已同步（/.test(document.getElementById('toast').textContent), document.getElementById('toast').textContent);
  check('提示行回到用法说明（只刷 token、不改端点池）', /只刷新凭据/.test(hint().textContent) || /取当前 token/.test(hint().textContent), hint().textContent);
  const after = await fetch('/settings').then((r) => r.json());
  check('lastSync 已推进（按钮判据成立）', (((after.settings || {}).lastSync || {}).at || 0) > beforeAt, JSON.stringify((after.settings || {}).lastSync));
  check('同步请求已清位', !(after.settings || {}).authRequest, JSON.stringify((after.settings || {}).authRequest));
  check('状态行显示 token：已同步', /token：已同步/.test(document.getElementById('cred').textContent), document.getElementById('cred').textContent);

  // ---- 第二段：端点池「从站点导入翻译器」不能被一次仅凭据推送误判成已完成 ----
  const impBtn = () => document.getElementById('pool-import-workers');
  // toast 元素隐藏后 textContent 仍留着上次文案（只有 .show 被移除）：先清空，避免读到第一段的残留
  const toastText = () => {
    const el = document.getElementById('toast');
    return el.classList.contains('show') ? el.textContent : '';
  };
  document.getElementById('toast').textContent = '';
  const beforeAt2 = (((await fetch('/settings').then((r) => r.json())).settings || {}).lastSync || {}).at || 0;
  impBtn().click();
  await sleep(700);
  check('导入翻译器：按钮进入等待态', impBtn().disabled && /等待站点推送/.test(impBtn().textContent), impBtn().textContent);
  const impReq = await fetch('/settings').then((r) => r.json());
  check('导入翻译器：请求带 withWorkers=true', (((impReq.settings || {}).authRequest || {}).withWorkers) === true, JSON.stringify((impReq.settings || {}).authRequest));
  // 自动同步插队：只推 token（推进 lastSync.at，但不带清单）
  await fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-token-only', origin: 'https://n.novelia.cc', auto: true }),
  });
  await sleep(2000);
  check('仅凭据推送不结束「导入翻译器」等待（只有 at 推进不算成功）', impBtn().disabled, impBtn().textContent);
  const mid2 = await fetch('/settings').then((r) => r.json());
  check('服务端保留带清单请求（等下一次推送）', (((mid2.settings || {}).authRequest || {}).withWorkers) === true, JSON.stringify((mid2.settings || {}).authRequest));
  check('未弹出「已同步」成功 toast', !/已同步（/.test(toastText()), toastText());
  // 真正的导入推送：带 workers
  await fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-token-only', workers: [{ id: 'w1', model: 'm', endpoint: 'http://127.0.0.1:9/v1', key: 'k' }], origin: 'https://n.novelia.cc', auto: true }),
  });
  let impDone = false;
  for (let i = 0; i < 25 && !impDone; i += 1) {
    await sleep(300);
    if (!impBtn().disabled) impDone = true;
  }
  check('带清单推送到达后按钮恢复', impDone, impBtn().textContent);
  check('导入成功 toast 显示端点数量（不是「仅凭据」）', /已同步（.*1 个端点/.test(toastText()), toastText());
  const after2 = await fetch('/settings').then((r) => r.json());
  check('导入后请求清位', !(after2.settings || {}).authRequest, JSON.stringify((after2.settings || {}).authRequest));
  check('导入只发生一次：lastSync 已推进', (((after2.settings || {}).lastSync || {}).at || 0) > beforeAt2, JSON.stringify((after2.settings || {}).lastSync));
  check('导入记录 lastWorkersAt / lastWorkersCount（控制台判据的证据）',
    Number((after2.settings.lastSync || {}).lastWorkersAt) > beforeAt2 && (after2.settings.lastSync || {}).lastWorkersCount === 1,
    JSON.stringify(after2.settings.lastSync));

  // 导入刚成功，紧接着一次自动同步（只推 token）：不能把「上次清单」抹成「清单未推送」，
  // 也不能让状态行显示出错的结论（statusline 读 lastWorkersCount 而不是 workersCount）。
  await fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-after', origin: 'https://n.novelia.cc', auto: true }),
  });
  await sleep(500);
  const after3 = await fetch('/settings').then((r) => r.json());
  const ls3 = after3.settings.lastSync || {};
  check('仅凭据推送不清 lastWorkersAt（导入判据不会回退）',
    Number(ls3.lastWorkersAt) === Number(after2.settings.lastSync.lastWorkersAt), JSON.stringify(ls3));
  check('本次推送 workersCount=null 但仍记住上次清单数量', ls3.workersCount === null && ls3.lastWorkersCount === 1, JSON.stringify(ls3));
  await sleep(1500);
  // conn-info 只在 loadSettings() 里刷新（后台 /auth 不会重绘页面）：切一次设置页触发重载再断言
  const settingsNav = [...document.querySelectorAll('#side-nav button')].find((b) => b.dataset.tab === 'settings');
  settingsNav.click();
  await sleep(800);
  check('状态行显示「上次清单 1 个」而不是「清单未推送」', /上次清单 1 个/.test(document.getElementById('conn-info').textContent), document.getElementById('conn-info').textContent);
  // 再点一次导入：beforeAt 已推进到上一轮成功之后，必须真的等新一轮推送（不能拿旧证据直接判成功）
  document.getElementById('toast').textContent = '';
  impBtn().click();
  await sleep(1200);
  check('再次导入：不会因上一轮清单立刻判成功（按钮仍在等待）', impBtn().disabled, impBtn().textContent);
  await fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-after', workers: [{ id: 'w1', model: 'm', endpoint: 'http://127.0.0.1:9/v1', key: 'k' }], origin: 'https://n.novelia.cc', auto: true }),
  });
  let done2 = false;
  for (let i = 0; i < 25 && !done2; i += 1) {
    await sleep(300);
    if (!impBtn().disabled) done2 = true;
  }
  check('再次导入：带清单推送到达后恢复', done2, impBtn().textContent);

  // ---- 第三段：端点池有未保存编辑（POOL_DIRTY）时，同步结束不能静默清掉用户的卡片 ----
  // done() 的守卫：只有「导入翻译器且成功」才重载（服务端确实覆盖了池）；仅凭据成功不重载，
  // 且跳过重载时要自己推进 LAST_SYNC_AT，否则下一次点击拿旧基准会被上一轮推送误判成功。
  await sleep(600);
  const w1Chip = () => document.querySelector('#pool-list .lgm-chip[data-id="w1"]');
  const w1Model = () => {
    const it = Array.isArray(POOL_ITEMS) ? POOL_ITEMS.find((x) => x.id === 'w1') : null;
    return it ? it.model : '';
  };
  check('端点池里有一个模型胶囊（来自上一段导入）', !!w1Chip(), document.querySelectorAll('#pool-list .lgm-chip').length);
  w1Chip().querySelector('.lgm-chip-btn').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await sleep(150);
  $('pe-model').value = 'e2e-unsaved-model';
  $('pe-apply').click();   // applyPoolEditModal 把 POOL_DIRTY 置真
  await sleep(150);
  const serverModel = async () => (((await fetch('/settings').then((r) => r.json())).settings || {}).workers || []).map((w) => w.model);
  const pushTokenOnly = (token) => fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, origin: 'https://n.novelia.cc', auto: true }),
  });
  const waitEnabled = async (b) => {
    for (let i = 0; i < 25; i += 1) { await sleep(300); if (!b.disabled) return true; }
    return false;
  };

  btn().click();
  await sleep(700);
  await pushTokenOnly('e2e-token-dirty-1');
  check('脏池 + 仅凭据同步：按钮恢复', await waitEnabled(btn()), btn().textContent);
  await sleep(500);
  check('脏池 + 仅凭据同步：未保存的模型编辑仍在（没被 loadSettings 清掉）', w1Model() === 'e2e-unsaved-model', w1Model());
  check('脏池 + 仅凭据同步：服务端端点池未被改动', JSON.stringify(await serverModel()) === JSON.stringify(['m']), JSON.stringify(await serverModel()));

  // 再点一次「从站点同步」：跳过重载时 LAST_SYNC_AT 必须已推进，否则第一个 1.5s 轮询就拿上一轮推送判成功
  btn().click();
  await sleep(2400);
  check('脏池 + 再次同步：基准已推进，不会被上一轮推送立刻判成功（按钮仍在等待）', btn().disabled, btn().textContent);
  await pushTokenOnly('e2e-token-dirty-2');
  check('脏池 + 再次同步：新推送到达后恢复', await waitEnabled(btn()), btn().textContent);
  await sleep(500);
  check('脏池 + 再次同步：未保存编辑依旧保留', w1Model() === 'e2e-unsaved-model', w1Model());

  // 脏池 + 导入翻译器成功：服务端已整表覆盖，必须重载成站点清单（否则用户看到的是不存在于服务端的旧卡）
  impBtn().click();
  await sleep(700);
  await fetch('/auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'e2e-token-dirty-3', workers: [{ id: 'w1', model: 'm-imported', endpoint: 'http://127.0.0.1:9/v1', key: 'k' }], origin: 'https://n.novelia.cc', auto: true }),
  });
  check('脏池 + 导入成功：按钮恢复', await waitEnabled(impBtn()), impBtn().textContent);
  await sleep(800);
  check('脏池 + 导入成功：服务端端点池已被站点清单覆盖', JSON.stringify(await serverModel()) === JSON.stringify(['m-imported']), JSON.stringify(await serverModel()));
  check('脏池 + 导入成功：胶囊已重载为站点清单（未保存编辑按设计被覆盖）', w1Model() === 'm-imported', w1Model());
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
