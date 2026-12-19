// 「Daemon 连接」：模块注册 + /ping 探测 + 站点会话凭据（web-kit:session:v1 → auth-v2 → auth 回落链）/凭据推送 + 状态行/角标（对测试 stub，端口 7343）
// 口径：只同步凭据（token + origin）。端点清单、工作区任务条目、双向写回都已停用——
//      手动推送、自动指纹、控制台「从站点同步」一律不带 workers，也不推 /workspace/snapshot。
//      旧版页面残留的 workers / withWorkers / workspace 数据会被忽略（stub 与真实 daemon 同语义）。
// 跑法（两步）：
//   1) 起 stub：node tools/.run-daemon-stub.mjs
//   2) cdp open http://127.0.0.1:8790/novel/mock-src + inject 后 evalf 本文件
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const toastTexts = [];
const mo = new MutationObserver((muts) => {
  muts.forEach((m) => m.addedNodes.forEach((n) => {
    if (n.nodeType !== 1) return;
    if (n.classList && n.classList.contains('ntr-notification-message')) toastTexts.push(n.textContent);
  }));
});
mo.observe(document.body, { childList: true, subtree: true });

const setSetting = (mod, name, value) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; return s; };
const stub = (p, init) => fetch('http://127.0.0.1:7343' + p, init);
const lastOf = () => stub('/last').then((r) => r.json());

try {
  const box = window._NTRToolBox;
  const mod = (box.configuration.modules || []).find((m) => m.name === 'Daemon 连接');
  check('模块「Daemon 连接」已注册（地址 + 自动同步 + 连接状态行）', !!mod && ['Daemon 地址', '自动同步', '连接状态'].every((n) => (mod.settings || []).some((s) => s.name === n)), mod && (mod.settings || []).map((s) => s.name));

  const origAuth = localStorage.getItem('auth-v2');
  const origAddr = mod ? (mod.settings.find((s) => s.name === 'Daemon 地址') || {}).value : '';
  const origAuto = mod.settings.find(s => s.name === '自动同步').value;
  const origGpt = localStorage.getItem('workspace-gpt');
  const origPipe = localStorage.getItem('workspace-gpt-pipeline');
  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-123' }));
  setSetting(mod, 'Daemon 地址', 'http://127.0.0.1:7343');

  // 0) 旧数据留在 localStorage 里也不得上行：workers 不推、jobs 不推
  //    历史版本留下的工作区同步指纹先清掉，本文件断言的是「新版页面不再写这个键」
  localStorage.removeItem('ntr-daemon-workspace-fp');
  localStorage.setItem('workspace-gpt-pipeline', JSON.stringify({ workers: [{ id: 'pipe-only', endpoint: 'http://127.0.0.1:8788/v1', model: 'm' }], jobs: [], uncompletedJobs: [] }));
  const wsTask = 'web/mock/e2e-ws?level=all&startIndex=0&endIndex=5';
  localStorage.setItem('workspace-gpt', JSON.stringify({
    workers: [{ id: 'legacy-only', endpoint: 'http://127.0.0.1:8788/v1', model: 'm' }],
    jobs: [
      { task: wsTask, description: 'e2e ws', createAt: 100, progress: { finished: 1, total: 3, error: 0 } },
      { task: 'local/v1', description: '本地卷', createAt: 101, progress: { finished: 0, total: 0, error: 0 } },
      { task: 'web/mock/e2e-done', description: '已完成', createAt: 102, finishAt: 103, progress: { finished: 1, total: 1, error: 0 } },
    ],
    uncompletedJobs: [
      { task: 'web/mock/e2e-rec', description: '记录', createAt: 1, finishAt: 2 },
      { task: 'web/mock/e2e-retry', description: '待重试', createAt: 2, progress: { finished: 1, total: 3 } },
    ],
  }));
  await mod.run(mod);
  await sleep(600);
  const seedPush = await lastOf();
  check('手动同步标记 auto=false', seedPush.auto === false);
  check('手动推送只带凭据：没有 workers 数组（端点池不再上行）',
    seedPush && seedPush.workers === undefined, seedPush && seedPush.workers);
  check('手动推送不推工作区快照（/workspace/snapshot 零调用）',
    seedPush.__workspaceCount === 0 && Object.keys(seedPush.workspace || {}).length === 0 && seedPush.jobs === undefined,
    { workspaceCount: seedPush.__workspaceCount, workspace: seedPush.workspace, hasJobs: seedPush.jobs !== undefined });
  check('页面不再写工作区同步指纹（ntr-daemon-workspace-fp）', localStorage.getItem('ntr-daemon-workspace-fp') === null, localStorage.getItem('ntr-daemon-workspace-fp'));

  // 1) 成功路径：ping → 推送 → 状态行更新
  await mod.run(mod);
  await sleep(700);
  check('成功通知出现（带 stub 版本）', toastTexts.some((t) => /已同步凭据到 Daemon/.test(t) && /v0\.0\.0-stub/.test(t)), toastTexts);
  const last = await lastOf();
  check('stub 收到 auth-v2 token', !!last && last.token === 'e2e-token-123', last && last.token);
  check('stub 收到站点 origin', !!last && typeof last.origin === 'string' && last.origin.startsWith('http'), last && last.origin);
  check('推送体只有凭据：没有 workers，也没有工作区字段', !!last && !('workers' in last) && !('jobs' in last) && !('uncompletedJobs' in last), Object.keys(last || {}));
  const statusText = (mod.settings.find((s) => s.name === '连接状态') || {}).value || '';
  check('连接状态行更新为 在线+已同步（仅凭据）', /在线 v0\.0\.0-stub · 已同步/.test(statusText) && /仅凭据/.test(statusText), statusText);

  // 2) 离线路径：地址指向无服务端口 → 错误通知 + 状态行离线
  toastTexts.length = 0;
  setSetting(mod, 'Daemon 地址', 'http://127.0.0.1:7999');
  await mod.run(mod);
  await sleep(500);
  check('离线通知出现', toastTexts.some((t) => /daemon 不可达/.test(t)), toastTexts);
  check('状态行置为 离线', ((mod.settings.find((s) => s.name === '连接状态') || {}).value || '') === '离线', (mod.settings.find((s) => s.name === '连接状态') || {}).value);

  // 3) 面板重建：状态行 span（data-role=daemon-status）与行尾角标存在
  const statusSpan = document.querySelector('[data-role="daemon-status"]');
  check('设置面板里有连接状态 span（data-role）', !!statusSpan, !!statusSpan && statusSpan.textContent);
  const glance = box.daemonGlanceEl || document.querySelector('.ntr-daemon-glance');
  check('行尾 daemon 角标存在（glance 已挂）', !!glance || typeof box.refreshDaemonGlance === 'function', !!box.daemonGlanceEl);

  // 4) 自动同步：指纹未变零推送 → token 变化自动重推（auto 标记）→ 再次 tick 不重复
  setSetting(mod, 'Daemon 地址', 'http://127.0.0.1:7343');
  setSetting(mod, '自动同步', true);
  await stub('/reset', { method: 'POST' });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const c0 = await lastOf();
  check('指纹未变 → 自动 tick 零推送（去重）', c0.__count === 0 && c0.__workspaceCount === 0, { auth: c0.__count, ws: c0.__workspaceCount });
  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-auto-1' }));
  box.refreshDaemonGlance(true);
  let pushed = null;
  for (let i = 0; i < 20 && !pushed; i += 1) {
    await sleep(300);
    const c = await lastOf();
    if (c.__count >= 1) pushed = c;
  }
  check('token 变化 → 自动重推（auto 标记 + 新 token）', !!pushed && pushed.token === 'e2e-token-auto-1' && pushed.auto === true, pushed && { token: pushed.token, auto: pushed.auto });
  check('自动重推不带翻译器清单 / 工作区快照', !!pushed && pushed.workers === undefined && pushed.__workspaceCount === 0, pushed && { workers: pushed.workers, ws: pushed.__workspaceCount });
  const fpNow = (() => { try { return JSON.parse(localStorage.getItem('ntr-daemon-auth-fp') || 'null'); } catch (e) { return null; } })();
  check('自动同步指纹只含 token+origin（workers/jobs 不参与去重）',
    !!fpNow && Object.keys(fpNow).sort().join(',') === 'origin,token', fpNow);
  check('自动更新提示出现', toastTexts.some((t) => /凭据已自动更新/.test(t)), toastTexts);
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const c2 = await lastOf();
  check('再次 tick 不重复推送（指纹已更新）', c2.__count === 1, c2.__count);

  // 4.5) 旧工作区数据变化（jobs 进度 / 旧 workers 清单）不得触发任何推送
  await stub('/reset', { method: 'POST' });
  toastTexts.length = 0;
  const ws2 = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  ws2.jobs[0].progress.finished = 2;
  ws2.workers = [{ id: 'legacy-changed', endpoint: 'http://127.0.0.1:8788/v1', model: 'm' }];
  localStorage.setItem('workspace-gpt', JSON.stringify(ws2));
  const pipe2 = JSON.parse(localStorage.getItem('workspace-gpt-pipeline') || '{}');
  pipe2.workers = [{ id: 'pipe-changed', endpoint: 'http://127.0.0.1:8788/v1', model: 'm' }];
  localStorage.setItem('workspace-gpt-pipeline', JSON.stringify(pipe2));
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const wp = await lastOf();
  check('工作区 jobs / 旧 workers 变化 → 不推快照、也不重推凭据',
    wp.__count === 0 && wp.__workspaceCount === 0, { auth: wp.__count, ws: wp.__workspaceCount });
  check('仍然没有任何工作区同步指纹键', localStorage.getItem('ntr-daemon-workspace-fp') === null, localStorage.getItem('ntr-daemon-workspace-fp'));

  // 5) 控制台「从站点同步」请求：/ping.pendingAuth → 指纹不变也强制推一次（推完 stub 清位）
  setSetting(mod, '自动同步', false);
  await stub('/reset', { method: 'POST' });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1200);
  const d0 = await lastOf();
  check('前置：指纹未变 → 无标志时仍零推送', d0.__count === 0 && d0.__workspaceCount === 0, { auth: d0.__count, ws: d0.__workspaceCount });
  // 旧版控制台/旧脚本可能带 withWorkers：stub 与真实 daemon 一样忽略
  const reqRes = await stub('/request-auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ withWorkers: true }),
  }).then((r) => r.json());
  check('旧版 withWorkers 请求被忽略（应答仅凭据）', reqRes.withWorkers === false, JSON.stringify(reqRes));
  const pingNow = await stub('/ping').then((r) => r.json());
  check('/ping.pendingAuth=true、pendingAuthWorkers=false', pingNow.pendingAuth === true && pingNow.pendingAuthWorkers === false, pingNow);
  box.refreshDaemonGlance(true);
  let forcedCred = null;
  for (let i = 0; i < 20 && !forcedCred; i += 1) {
    await sleep(300);
    const c = await lastOf();
    if (c.__count >= 1) forcedCred = c;
  }
  check('仅凭据请求 → 指纹不变也强制推一次（auto 标记）',
    !!forcedCred && forcedCred.auto === true && forcedCred.token === 'e2e-token-auto-1', forcedCred && forcedCred.token);
  check('仅凭据请求不带翻译器清单（body 省略 workers，不整表覆盖端点池）',
    !!forcedCred && forcedCred.workers === undefined, forcedCred && forcedCred.workers);
  check('关闭自动同步仍按控制台请求提示一次', toastTexts.filter((t) => /已按控制台请求同步凭据/.test(t)).length === 1, toastTexts);
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const d1 = await lastOf();
  check('标志已被推送清掉 → 再次 tick 不重复', d1.__count === 1, d1.__count);

  // 按实际发出的请求断言。用同步替身固定失败、重试与三入口重叠的时序。
  const originalFetch = window.fetch;
  const bodies = [];
  const fpKey = 'ntr-daemon-auth-fp';
  try {
    window.fetch = async (url, init) => {
      if (String(url) !== 'http://127.0.0.1:7343/auth') return originalFetch(url, init);
      bodies.push(JSON.parse(init.body));
      return Response.json({ ok: bodies.length !== 1, error: 'test' });
    };
    localStorage.removeItem(fpKey);
    toastTexts.length = 0;
    await box.daemonAutoSync(mod);
    check('关闭自动同步时指纹变化也不推送', bodies.length === 0);
    setSetting(mod, '自动同步', true);
    await box.daemonAutoSync(mod);
    check('200 但同步失败不写指纹', bodies.length === 1 && !localStorage.getItem(fpKey));
    await box.daemonAutoSync(mod);
    check('首次成功静默，失败后同一 token 可重试', bodies.length === 2 && bodies[1].auto === true && !!localStorage.getItem(fpKey) && toastTexts.length === 0, toastTexts);
    bodies.length = 0;
    localStorage.removeItem(fpKey);
    await Promise.all([mod.run(mod), mod.run(mod), box.daemonAutoSync(mod), box.daemonAutoSync(mod, { intent: 'console-credentials' })]);
    check('手动、自动、控制台并发只派发一次，手动先到', bodies.length === 1 && bodies[0].auto === false, bodies.length);
    check('传输只含三个凭据字段', bodies.every(b => Object.keys(b).sort().join() === 'auto,origin,token'));
  } finally {
    window.fetch = originalFetch;
    setSetting(mod, '自动同步', false);
  }

  // 5.5) 历史「同步工作区」请求不再被页面轮询：/ping.pendingWorkspace 恒 false
  const pingWs = await stub('/ping').then((r) => r.json());
  check('/ping.pendingWorkspace=false、pendingWorkspaceOps=0', pingWs.pendingWorkspace === false && pingWs.pendingWorkspaceOps === 0, pingWs);

  // 5.7) Addon 抓取桥：页面 Addon.fetch / tabFetch 搬运请求，base64 回填
  await stub('/reset', { method: 'POST' });
  const addonCalls = { fetch: [], tab: [], cookies: [] };
  window.Addon = {
    version: '1.9.3',
    compat: {},
    async fetch(input, init) {
      addonCalls.fetch.push({ url: String(input), init });
      return new Response('addon-body', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
    async tabFetch(opts, input, init) {
      addonCalls.tab.push({ opts, url: String(input), init });
      return new Response('tab-body', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
    async cookiesPatch(params) { addonCalls.cookies.push(params); },
  };
  const opBase = 'http://127.0.0.1:7343';
  const opPost = (p, body) => fetch(opBase + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  await opPost('/browser/seed', { id: 'fetch-req', url: 'https://syosetu.com/e2e/page', method: 'GET', provider: 'syosetu', transport: 'fetch' });
  box.daemonBridgeEnsure(opBase);
  let bridgeState = null;
  for (let i = 0; i < 40 && !bridgeState; i += 1) {
    await sleep(300);
    const c = await lastOf();
    if ((c.__bridgeResults || []).length >= 1) bridgeState = c;
  }
  const fetchResult = bridgeState && (bridgeState.__bridgeResults || []).find((x) => x.id === 'fetch-req');
  check('Addon 桥：hello 上线并记录版本', !!bridgeState && bridgeState.__bridgeOnline === true && bridgeState.__bridgeVersion === '1.9.3', bridgeState && { online: bridgeState.__bridgeOnline, version: bridgeState.__bridgeVersion });
  check('Addon 桥：fetch 请求被页面 Addon.fetch 执行', !!fetchResult && addonCalls.fetch.some((x) => x.url === 'https://syosetu.com/e2e/page'), addonCalls.fetch.map((x) => x.url));
  check('Addon 桥：响应体以 base64 回填', !!fetchResult && fetchResult.status === 200 && atob(fetchResult.bodyB64) === 'addon-body', fetchResult && { status: fetchResult.status, body: fetchResult.bodyB64 });

  await opPost('/browser/seed', { id: 'tab-req', url: 'https://syosetu.org/e2e/ch', method: 'GET', provider: 'hameln', transport: 'tab', tabUrl: 'https://syosetu.org' });
  let tabResult = null;
  for (let i = 0; i < 40 && !tabResult; i += 1) {
    await sleep(300);
    const c = await lastOf();
    tabResult = (c.__bridgeResults || []).find((x) => x.id === 'tab-req');
  }
  check('Addon 桥：tab 传输携带 tabUrl/provider', !!tabResult && addonCalls.tab.some((x) => x.opts.tabUrl === 'https://syosetu.org' && x.url === 'https://syosetu.org/e2e/ch'), addonCalls.tab.map((x) => x.opts && x.opts.tabUrl));
  check('Addon 桥：hameln 先 patch over18 cookie', addonCalls.cookies.length >= 2, addonCalls.cookies);
  check('Addon 桥：tab 响应体回填', !!tabResult && atob(tabResult.bodyB64) === 'tab-body', tabResult && tabResult.bodyB64);
  delete window.Addon;

  // 6) 会话键回落链（站点 2026-10 起用 web-kit:session:v1，见 docs/upstream-sync.md ①）：
  //    新键单独存在 → 读到它；新旧并存 → 新键优先；只剩历史 auth → 仍能读
  localStorage.removeItem('ntr-daemon-auth-fp');
  const origWk = localStorage.getItem('web-kit:session:v1');
  const origLegacy = localStorage.getItem('auth');
  const syncOnce = async () => {
    await stub('/reset', { method: 'POST' });
    await mod.run(mod);
    for (let i = 0; i < 20; i += 1) {
      await sleep(200);
      const c = await lastOf();
      if (c.__count >= 1) return c;
    }
    return null;
  };
  localStorage.removeItem('auth-v2');
  localStorage.setItem('web-kit:session:v1', JSON.stringify({ token: 'e2e-token-wk-1', adminMode: false }));
  check('新键 web-kit:session:v1 单独存在 → initToken 读到', box.initToken() === 'e2e-token-wk-1', box.initToken());
  const s1 = await syncOnce();
  check('推送用的是新键里的 token', !!s1 && s1.token === 'e2e-token-wk-1', s1 && s1.token);

  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-legacy-2' }));
  check('新旧并存 → 新键优先', box.initToken() === 'e2e-token-wk-1', box.initToken());
  localStorage.removeItem('web-kit:session:v1');
  check('新键消失 → 回落 auth-v2', box.initToken() === 'e2e-token-legacy-2', box.initToken());
  localStorage.removeItem('auth-v2');
  localStorage.setItem('auth', JSON.stringify({ profile: { token: 'e2e-token-ancient-3' } }));
  check('只剩历史 auth → 读 profile.token', box.initToken() === 'e2e-token-ancient-3', box.initToken());
  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-auto-1' }));
  localStorage.removeItem('auth');
  if (origWk === null) localStorage.removeItem('web-kit:session:v1'); else localStorage.setItem('web-kit:session:v1', origWk);
  if (origLegacy === null) localStorage.removeItem('auth'); else localStorage.setItem('auth', origLegacy);

  // 还原种子数据
  localStorage.removeItem('ntr-daemon-auth-fp');
  localStorage.removeItem('ntr-daemon-workspace-fp');
  if (origAuth === null) localStorage.removeItem('auth-v2'); else localStorage.setItem('auth-v2', origAuth);
  if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
  if (origPipe === null) localStorage.removeItem('workspace-gpt-pipeline'); else localStorage.setItem('workspace-gpt-pipeline', origPipe);
  if (mod) setSetting(mod, 'Daemon 地址', origAddr);
  setSetting(mod, '自动同步', origAuto);
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
} finally {
  mo.disconnect();
  out.notes.push('cleanup: 会话键（web-kit:session:v1 / auth-v2 / auth）、工作区键与 Daemon 地址已还原');
}
return JSON.stringify(out, null, 1);
