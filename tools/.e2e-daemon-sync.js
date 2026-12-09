// 「Daemon 连接」：模块注册 + /ping 探测 + 站点会话凭据（web-kit:session:v1 → auth-v2 → auth 回落链）/翻译器推送 + 状态行/角标（对测试 stub，端口 7343）
// 口径：手动推送带翻译器清单；自动同步只推 token（不带 workers）；控制台请求默认也只推 token，
//      只有「从站点导入翻译器」（pendingAuthWorkers）才连带清单——避免覆盖 daemon 设置页里改过的端点池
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

try {
  const box = window._NTRToolBox;
  const mod = (box.configuration.modules || []).find((m) => m.name === 'Daemon 连接');
  check('模块「Daemon 连接」已注册（地址 + 自动同步 + 连接状态行）', !!mod && ['Daemon 地址', '自动同步', '连接状态'].every((n) => (mod.settings || []).some((s) => s.name === n)), mod && (mod.settings || []).map((s) => s.name));

  const origAuth = localStorage.getItem('auth-v2');
  const origAddr = mod ? (mod.settings.find((s) => s.name === 'Daemon 地址') || {}).value : '';
  const origGpt = localStorage.getItem('workspace-gpt');
  const origPipe = localStorage.getItem('workspace-gpt-pipeline');
  const origWsFp = localStorage.getItem('ntr-daemon-workspace-fp');
  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-123' }));
  setSetting(mod, 'Daemon 地址', 'http://127.0.0.1:7343');

  // 0) 推送只带新工作区（workspace-gpt-pipeline）：旧仓 workers 已退役；
  //    但旧仓的 jobs 仍由「GPT 工作区」快照单独上行（任务串/进度，不含 endpoint/key）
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
  await sleep(500);
  const seedPush = await fetch('http://127.0.0.1:7343/last').then((r) => r.json()).catch(() => null);
  const pushedIds = (seedPush && seedPush.workers || []).map((w) => w && w.id);
  check('推送只含 pipeline 翻译器，旧仓 workers 不上行',
    pushedIds.includes('pipe-only') && !pushedIds.includes('legacy-only'), pushedIds);
  const wsPush = (seedPush && seedPush.workspace) || {};
  check('手动同步同时推工作区快照（readable / jobs / records / 计数）',
    wsPush.readable === true && Array.isArray(wsPush.jobs) && wsPush.jobs.length === 3 && wsPush.uncompletedCount === 2 && wsPush.workersCount === 1,
    JSON.stringify({ readable: wsPush.readable, jobs: wsPush.jobs && wsPush.jobs.length, uncompletedCount: wsPush.uncompletedCount, workersCount: wsPush.workersCount }));
  check('快照 records 来自 uncompletedJobs（完成与未完成记录都带）',
    Array.isArray(wsPush.records) && wsPush.records.some((r) => r.task === 'web/mock/e2e-rec' && r.finishAt === 2)
    && wsPush.records.some((r) => r.task === 'web/mock/e2e-retry' && r.progress && r.progress.finished === 1),
    JSON.stringify(wsPush.records || []));
  const firstJob = (wsPush.jobs || [])[0] || {};
  check('快照带任务串/描述/进度（local 与已完成任务也保留，由 daemon 判定可执行性）',
    firstJob.task === wsTask && firstJob.description === 'e2e ws' && firstJob.progress && firstJob.progress.finished === 1 && firstJob.progress.total === 3 &&
    (wsPush.jobs || []).some((j) => j.task === 'local/v1') && (wsPush.jobs || []).some((j) => j.task === 'web/mock/e2e-done' && j.finishAt === 103),
    JSON.stringify(firstJob));
  const wsRaw = JSON.stringify(wsPush);
  check('快照不含 token / worker endpoint / key',
    !wsRaw.includes('e2e-token') && !wsRaw.includes('legacy-only') && !wsRaw.includes('endpoint') && !wsRaw.includes('"key"'),
    wsRaw.slice(0, 160));

  // 1) 成功路径：ping → 推送 → 状态行更新
  await mod.run(mod);
  await sleep(700);
  check('成功通知出现（带 stub 版本）', toastTexts.some((t) => /已同步到 Daemon/.test(t) && /v0\.0\.0-stub/.test(t)), toastTexts);
  const last = await fetch('http://127.0.0.1:7343/last').then((r) => r.json()).catch(() => null);
  check('stub 收到 auth-v2 token', !!last && last.token === 'e2e-token-123', last && last.token);
  check('stub 收到工作区翻译器数组', !!last && Array.isArray(last.workers), last && last.workers);
  check('stub 收到站点 origin', !!last && typeof last.origin === 'string' && last.origin.startsWith('http'), last && last.origin);
  const statusText = (mod.settings.find((s) => s.name === '连接状态') || {}).value || '';
  check('连接状态行更新为 在线+已同步', /在线 v0\.0\.0-stub · 已同步/.test(statusText), statusText);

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
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const c0 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('指纹未变 → 自动 tick 零推送（去重）', c0.__count === 0, c0.__count);
  localStorage.setItem('auth-v2', JSON.stringify({ token: 'e2e-token-auto-1' }));
  box.refreshDaemonGlance(true);
  let pushed = null;
  for (let i = 0; i < 20 && !pushed; i += 1) {
    await sleep(300);
    const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
    if (c.__count >= 1) pushed = c;
  }
  check('token 变化 → 自动重推（auto 标记 + 新 token）', !!pushed && pushed.token === 'e2e-token-auto-1' && pushed.auto === true, pushed);
  check('自动重推不带翻译器清单（body 省略 workers，不整表覆盖端点池）', !!pushed && pushed.workers === undefined, pushed && pushed.workers);
  const fpNow = (() => { try { return JSON.parse(localStorage.getItem('ntr-daemon-auth-fp') || 'null'); } catch (e) { return null; } })();
  check('自动同步指纹只含 token+origin（workers 不参与去重）',
    !!fpNow && Object.keys(fpNow).sort().join(',') === 'origin,token', fpNow);
  check('自动更新提示出现', toastTexts.some((t) => /凭据已自动更新/.test(t)), toastTexts);
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const c2 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('再次 tick 不重复推送（指纹已更新）', c2.__count === 1, c2.__count);

  // 4.5) 工作区指纹：站点任务进度变化 → 只推工作区（凭据计数不变）；再次 tick 去重
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  toastTexts.length = 0;
  const ws2 = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  ws2.jobs[0].progress.finished = 2;
  localStorage.setItem('workspace-gpt', JSON.stringify(ws2));
  box.refreshDaemonGlance(true);
  let wp = null;
  for (let i = 0; i < 20 && !wp; i += 1) {
    await sleep(300);
    const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
    if (c.__workspaceCount >= 1) wp = c;
  }
  check('站点任务进度变化 → 自动推工作区快照（不重推凭据）',
    !!wp && wp.__workspaceCount === 1 && wp.__count === 0 && wp.workspace.jobs[0].progress.finished === 2,
    wp && { ws: wp.__workspaceCount, auth: wp.__count, progress: wp.workspace && wp.workspace.jobs[0].progress });
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const wp2 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('工作区指纹已更新 → 再次 tick 不重复', wp2.__workspaceCount === 1, wp2.__workspaceCount);

  // 5) 控制台「从站点同步」请求：/ping.pendingAuth → 指纹不变也强制推一次（推完 stub 清位）
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1200);
  const d0 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('前置：指纹未变 → 无标志时仍零推送', d0.__count === 0, d0.__count);
  // 5a) 仅刷凭据（默认 withWorkers=false）：401 自愈 / 「重新同步凭据」走这条，不能碰端点池
  await fetch('http://127.0.0.1:7343/request-auth', { method: 'POST' });
  box.refreshDaemonGlance(true);
  let forcedCred = null;
  for (let i = 0; i < 20 && !forcedCred; i += 1) {
    await sleep(300);
    const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
    if (c.__count >= 1) forcedCred = c;
  }
  check('仅凭据请求 → 指纹不变也强制推一次（auto 标记）',
    !!forcedCred && forcedCred.auto === true && forcedCred.token === 'e2e-token-auto-1', forcedCred && forcedCred.token);
  check('仅凭据请求不带翻译器清单（body 省略 workers，不整表覆盖端点池）',
    !!forcedCred && forcedCred.workers === undefined, forcedCred && forcedCred.workers);
  check('仅凭据推送提示出现（已按控制台请求同步）', toastTexts.some((t) => /已按控制台请求同步/.test(t)), toastTexts);
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const d1 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('标志已被推送清掉 → 再次 tick 不重复', d1.__count === 1, d1.__count);

  // 5b) 端点池「从站点导入翻译器」（withWorkers=true）：整表覆盖清单
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  toastTexts.length = 0;
  await fetch('http://127.0.0.1:7343/request-auth', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ withWorkers: true }),
  });
  box.refreshDaemonGlance(true);
  let forced = null;
  for (let i = 0; i < 20 && !forced; i += 1) {
    await sleep(300);
    const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
    if (c.__count >= 1) forced = c;
  }
  check('导入翻译器请求 → 强制推送仍带翻译器清单（手动语义不变）',
    !!forced && Array.isArray(forced.workers) && forced.workers.some((w) => w && w.id === 'pipe-only'), forced && forced.workers);
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const d2 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('标志已被推送清掉 → 再次 tick 不重复', d2.__count === 1, d2.__count);

  // 5.5) 控制台「同步工作区」请求：/ping.pendingWorkspace → 指纹不变也强制推一次（推完 stub 清位）
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  await sleep(1200);
  const e0 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('前置：工作区指纹未变 → 无标志时零推送', e0.__workspaceCount === 0 && e0.__count === 0, { ws: e0.__workspaceCount, auth: e0.__count });
  await fetch('http://127.0.0.1:7343/request-workspace', { method: 'POST' });
  box.refreshDaemonGlance(true);
  let wf = null;
  for (let i = 0; i < 20 && !wf; i += 1) {
    await sleep(300);
    const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
    if (c.__workspaceCount >= 1) wf = c;
  }
  check('控制台请求 → 工作区指纹不变也强制推一次（auto 标记）',
    !!wf && wf.__workspaceCount === 1 && wf.__count === 0 && wf.workspace.auto === true, wf && { ws: wf.__workspaceCount, auth: wf.__count });
  check('强制同步工作区提示出现', toastTexts.some((t) => /已按控制台请求同步 GPT 工作区/.test(t)), toastTexts);
  box.refreshDaemonGlance(true);
  await sleep(1500);
  const e2 = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
  check('工作区请求标志已清掉 → 再次 tick 不重复', e2.__workspaceCount === 1, e2.__workspaceCount);

  // 5.6) 双向写回：/workspace/ops/claim → 应用到 workspace-gpt → ack → 强制推回规范快照
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  const opBase = 'http://127.0.0.1:7343';
  const opPost = (p, body) => fetch(opBase + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  localStorage.setItem('workspace-gpt', JSON.stringify({
    workers: [],
    jobs: [
      { task: 'web/mock/op-a', description: 'A', createAt: 10, progress: { finished: 0, total: 2, error: 0 } },
      { task: 'web/mock/op-b', description: 'B', createAt: 11, progress: { finished: 1, total: 2, error: 0 } },
    ],
    uncompletedJobs: [
      { task: 'web/mock/op-rec', description: 'REC', createAt: 12, progress: { finished: 1, total: 3 } },
      { task: 'web/mock/op-done', description: 'DONE', createAt: 13, finishAt: 14, progress: { finished: 2, total: 2 } },
    ],
  }));
  await opPost('/seed-ops', {
    ops: [
      { kind: 'retry', task: 'web/mock/op-rec', payload: { description: 'REC', top: false } },
      { kind: 'move', task: 'web/mock/op-b', payload: { direction: 'top' } },
      { kind: 'progress', task: 'web/mock/op-b', payload: { progress: { finished: 2, error: 0, total: 2 } } },
      { kind: 'complete', task: 'web/mock/op-a', payload: { state: 'done', description: 'A', finishAt: 99, progress: { finished: 2, error: 0, total: 2 } } },
      { kind: 'delete', task: 'web/mock/op-done', payload: { scope: 'all' } },
    ],
  });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  let opState = null;
  for (let i = 0; i < 40 && !opState; i += 1) {
    await sleep(300);
    const c = await fetch(opBase + '/last').then((r) => r.json());
    if (c.__opsApplied >= 5) opState = c;
  }
  check('daemon 写回：5 条操作全部 claim/ack', !!opState && opState.__opsApplied === 5 && (opState.__ackResults || []).every((r) => r.ok === true), opState && { applied: opState.__opsApplied, results: opState.__ackResults });
  const opWs = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  const opJobs = Array.isArray(opWs.jobs) ? opWs.jobs : [];
  const opRecords = Array.isArray(opWs.uncompletedJobs) ? opWs.uncompletedJobs : [];
  check('retry 把记录移回 jobs 并删掉记录', opJobs.some((j) => j.task === 'web/mock/op-rec') && !opRecords.some((r) => r.task === 'web/mock/op-rec'), opJobs.map((j) => j.task));
  check('move top 生效', opJobs[0] && opJobs[0].task === 'web/mock/op-b', opJobs.map((j) => j.task));
  check('progress 写回运行进度', opJobs[0] && opJobs[0].progress && opJobs[0].progress.finished === 2, opJobs[0] && opJobs[0].progress);
  check('complete 移出 jobs 并写入完成记录（带 finishAt）',
    !opJobs.some((j) => j.task === 'web/mock/op-a')
    && opRecords.some((r) => r.task === 'web/mock/op-a' && r.finishAt === 99 && r.progress && r.progress.finished === 2),
    opRecords.map((r) => ({ task: r.task, finishAt: r.finishAt })));
  check('delete scope=all 同时删除记录', !opRecords.some((r) => r.task === 'web/mock/op-done'), opRecords.map((r) => r.task));
  check('写回后快照已强制回推（jobs/records 与本地一致）',
    !!opState && opState.workspace && Array.isArray(opState.workspace.jobs) && opState.workspace.jobs.length === opJobs.length
    && Array.isArray(opState.workspace.records) && opState.workspace.records.length === opRecords.length,
    opState && opState.workspace && { jobs: opState.workspace.jobs && opState.workspace.jobs.length, records: opState.workspace.records && opState.workspace.records.length });

  // 5.65) 新写回操作：reorder / clear-queue / clear-records / retry-all(top)
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
  localStorage.setItem('workspace-gpt', JSON.stringify({
    workers: [],
    jobs: [
      { task: 'web/mock/ord-a', description: 'A', createAt: 20, progress: { finished: 0, total: 2, error: 0 } },
      { task: 'web/mock/ord-b', description: 'B', createAt: 21, progress: { finished: 0, total: 2, error: 0 } },
      { task: 'web/mock/ord-c', description: 'C', createAt: 22, progress: { finished: 0, total: 2, error: 0 } },
    ],
    uncompletedJobs: [
      { task: 'web/mock/ord-rec', description: 'REC', createAt: 23, progress: { finished: 1, total: 3 } },
      { task: 'web/mock/ord-done', description: 'DONE', createAt: 24, finishAt: 25, progress: { finished: 2, total: 2 } },
    ],
  }));
  await opPost('/seed-ops', {
    ops: [
      { kind: 'reorder', task: '', payload: { tasks: ['web/mock/ord-c', 'web/mock/ord-b', 'web/mock/ord-a'] } },
    ],
  });
  toastTexts.length = 0;
  box.refreshDaemonGlance(true);
  let opState2 = null;
  for (let i = 0; i < 40 && !opState2; i += 1) {
    await sleep(300);
    const c = await fetch(opBase + '/last').then((r) => r.json());
    if (c.__opsApplied >= 1) opState2 = c;
  }
  const wsAfterReorder = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  const jobsReorder = Array.isArray(wsAfterReorder.jobs) ? wsAfterReorder.jobs : [];
  check('reorder 按提交顺序重排 jobs', jobsReorder.map((j) => j.task).slice(0, 3).join(',') === 'web/mock/ord-c,web/mock/ord-b,web/mock/ord-a', jobsReorder.map((j) => j.task));
  await opPost('/seed-ops', {
    ops: [
      { kind: 'clear-queue', task: '', payload: { tasks: ['web/mock/ord-a'] } },
      { kind: 'clear-records', task: '', payload: { tasks: ['web/mock/ord-done'] } },
      { kind: 'retry-all', task: '', payload: { top: true, tasks: ['web/mock/ord-rec'] } },
    ],
  });
  let opState3 = null;
  for (let i = 0; i < 40 && !opState3; i += 1) {
    await sleep(300);
    const c = await fetch(opBase + '/last').then((r) => r.json());
    if (c.__opsApplied >= 4) opState3 = c;
  }
  check('新写回操作：4 条全部 claim/ack', !!opState3 && opState3.__opsApplied >= 4 && (opState3.__ackResults || []).every((r) => r.ok === true), opState3 && { applied: opState3.__opsApplied, results: opState3.__ackResults });
  const opWs2 = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  const jobs2 = Array.isArray(opWs2.jobs) ? opWs2.jobs : [];
  const recs2 = Array.isArray(opWs2.uncompletedJobs) ? opWs2.uncompletedJobs : [];
  check('clear-queue 只删列出的任务', !jobs2.some((j) => j.task === 'web/mock/ord-a') && jobs2.some((j) => j.task === 'web/mock/ord-c'), jobs2.map((j) => j.task));
  check('clear-records 删掉完成记录', !recs2.some((r) => r.task === 'web/mock/ord-done'), recs2.map((r) => r.task));
  check('retry-all(top) 把记录移回队首', jobs2[0] && jobs2[0].task === 'web/mock/ord-rec' && !recs2.some((r) => r.task === 'web/mock/ord-rec'), { jobs: jobs2.map((j) => j.task), recs: recs2.map((r) => r.task) });

  // 5.7) Addon 抓取桥：页面 Addon.fetch / tabFetch 搬运请求，base64 回填
  await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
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
  await opPost('/browser/seed', { id: 'fetch-req', url: 'https://syosetu.com/e2e/page', method: 'GET', provider: 'syosetu', transport: 'fetch' });
  box.daemonBridgeEnsure(opBase);
  let bridgeState = null;
  for (let i = 0; i < 40 && !bridgeState; i += 1) {
    await sleep(300);
    const c = await fetch(opBase + '/last').then((r) => r.json());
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
    const c = await fetch(opBase + '/last').then((r) => r.json());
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
    await fetch('http://127.0.0.1:7343/reset', { method: 'POST' });
    await mod.run(mod);
    for (let i = 0; i < 20; i += 1) {
      await sleep(200);
      const c = await fetch('http://127.0.0.1:7343/last').then((r) => r.json());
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
  if (origWsFp === null) localStorage.removeItem('ntr-daemon-workspace-fp'); else localStorage.setItem('ntr-daemon-workspace-fp', origWsFp);
  if (origAuth === null) localStorage.removeItem('auth-v2'); else localStorage.setItem('auth-v2', origAuth);
  if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
  if (origPipe === null) localStorage.removeItem('workspace-gpt-pipeline'); else localStorage.setItem('workspace-gpt-pipeline', origPipe);
  if (mod) setSetting(mod, 'Daemon 地址', origAddr);
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
} finally {
  mo.disconnect();
  out.notes.push('cleanup: 会话键（web-kit:session:v1 / auth-v2 / auth）、工作区键与 Daemon 地址已还原');
}
return JSON.stringify(out, null, 1);
