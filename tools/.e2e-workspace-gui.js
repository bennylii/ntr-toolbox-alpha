// tools/.e2e-workspace-gui.js —— 控制台「GPT 工作区」页 GUI 烟测（对真实 daemon /ui）
// 前置：PORT=8790 node mock-llm/server.mjs（端点「测试」按钮要真发一次请求）
//      node daemon/index.mjs serve --port 7371 --db daemon/.ws-gui-test.db（空库）
// 跑法：CDP_PORT=9334 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9334 node tools/cdp.mjs evalf tools/.e2e-workspace-gui.js
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const postJson = (p, body) => fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) }));
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  return false;
};
const TASK = 'web/mock/gui-ws?level=all&startIndex=0&endIndex=3';

try {
  // 1) 导航页存在并可切换
  const nav = document.querySelector('#side-nav button[data-tab="workspace"]');
  check('侧栏有「GPT 工作区」入口', !!nav, nav && nav.textContent);
  nav.click();
  check('工作区页激活', await waitFor(() => $('tab-workspace').classList.contains('active'), 1000));
  check('端点控制卡位于工作区队列上方（先控后队）',
    !!$('ws-lane-a') && !!$('ws-queue') && (($('ws-lane-a').compareDocumentPosition($('ws-queue')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0), null);
  check('页面包含两张端点卡/队列/快照/分段设置（无常驻任务日志空框）', !!( $('ws-lane-a') && $('ws-lane-b') && $('ws-start-a') && $('ws-start-b') && $('ws-pause-a') && $('ws-pause-b') && $('ws-current-a') && $('ws-current-b') && $('ws-queue') && $('ws-mirror') && $('ws-seglen') && $('ws-seglines') && $('ws-prevlen') && $('ws-autoimport') && $('ws-worker2') && $('ws-prevcount') && $('ws-nextcount') && $('ws-log-modal') && !document.querySelector('.ws-job-log-box') && !$('ws-log-modal').classList.contains('open')), null);
  check('不再有「已停止站点 worker」勾选', !$('ws-confirm'), null);
  check('端点 2 未配置时自己的开始按钮禁用', await waitFor(() => $('ws-start-b').disabled === true && $('ws-lane-b-state').textContent.includes('未配置'), 4000), [$('ws-start-b').disabled, $('ws-lane-b-state').textContent]);
  const mirrorDetails = $('ws-mirror-details');
  check('底部 5 个低频折叠区（同步/原生新建/分段参数/运行锁/站点快照）默认全部收起',
    ['ws-sync-details', 'ws-add-details', 'ws-cfg-details', 'ws-locks-details', 'ws-mirror-details']
      .every((id) => !!$(id) && $(id).open === false), null);
  check('站点快照标题/只读说明', !!$('ws-mirror-fold') && $('ws-mirror-fold').textContent.includes('站点快照') && $('ws-mirror-fold').textContent.includes('只读'), $('ws-mirror-fold') && $('ws-mirror-fold').textContent.slice(0, 120));
  check('默认分段 1500 字 / 20 行 / 前文预算 3000 / 前 2 后 1（摘要可见）',
    await waitFor(() => String($('ws-seglen').value) === '1500' && String($('ws-seglines').value) === '20' && String($('ws-prevlen').value) === '3000' && String($('ws-prevcount').value) === '2' && String($('ws-nextcount').value) === '1' && $('ws-cfg-summary').textContent.includes('1500 字 / 20 行'), 4000),
    [$('ws-seglen').value, $('ws-seglines').value, $('ws-cfg-summary').textContent]);

  // 1b) 端点池已并入设置页：工作区页跳设置页对应子标签
  check('工作区页不再有只读端点折叠块', !$('ws-pool-fold') && !$('ws-pool'), null);
  check('工作区页有「端点池（设置）→」入口与账号续期入口', !!$('ws-pool-manage') && !!$('ws-auth-link'), null);
  $('ws-pool-manage').click();
  check('点「端点池（设置）→」直达设置页「端点与模型」子标签',
    await waitFor(() => $('tab-settings').classList.contains('active') && document.querySelector('#settings-subtabs .settings-tab[data-stab="pool"]').classList.contains('active'), 1500));
  nav.click();
  await waitFor(() => $('tab-workspace').classList.contains('active'), 1000);
  $('ws-auth-link').click();
  check('点「账号续期」直达设置页「站点与网络」子标签',
    await waitFor(() => $('tab-settings').classList.contains('active') && document.querySelector('#settings-subtabs .settings-tab[data-stab="site"]').classList.contains('active'), 1500));
  nav.click();
  await waitFor(() => $('tab-workspace').classList.contains('active'), 1000);
  check('队列工具条有筛选/清空/条数信息（无分页）', !!$('ws-queue-filter') && !!$('ws-clear-queue') && !!$('ws-clear-records') && !!$('ws-queue-info'), null);
  check('有 daemon 原生任务表单与运行锁面板', !!$('ws-add-tasks') && !!$('ws-add-submit') && !!$('ws-add-desc') && !!$('ws-add-top') && !!$('ws-locks') && !!$('ws-clear-dead-locks'), null);
  check('队列筛选含「仅 Daemon 原生」', Array.from($('ws-queue-filter').options).some((o) => o.value === 'daemon'), Array.from($('ws-queue-filter').options).map((o) => o.value));

  // 2) 快照导入（web 未完成 + local 镜像 + 完成记录）→ 轮询渲染
  const snap = await postJson('/workspace/snapshot', {
    origin: 'https://n.novelia.cc', page: '/workspace/gpt-pipeline', auto: true, readable: true,
    workersCount: 1, uncompletedCount: 2,
    jobs: [
      { task: TASK, description: 'GUI 烟测', createAt: 1, progress: { finished: 0, total: 3, error: 0 } },
      { task: 'local/v1', description: '本地卷', createAt: 2, progress: {} },
    ],
    records: [
      { task: 'web/mock/gui-rec', description: 'GUI 记录', createAt: 3, progress: { finished: 1, total: 3 } },
      { task: 'web/mock/gui-done', description: 'GUI 完成', createAt: 4, finishAt: 5, progress: { finished: 2, total: 2 } },
    ],
  });
  check('快照导入：web 入队、local 仅镜像、记录计数', snap.status === 200 && snap.data.unsupported === 1 && (snap.data.records === 2 || snap.data.updated >= 2), snap.data);
  if (mirrorDetails) mirrorDetails.querySelector('summary').click();
  check('点击 summary 展开站点快照', await waitFor(() => mirrorDetails.open === true, 1000), mirrorDetails && mirrorDetails.open);
  check('快照摘要显示最近推送时间', await waitFor(() => $('ws-mirror-age') && $('ws-mirror-age').textContent.includes('最近推送'), 4000), $('ws-mirror-age') && $('ws-mirror-age').textContent);
  check('队列轮询渲染出 web 任务', await waitFor(() => $('ws-queue').textContent.includes('GUI 烟测') && $('ws-queue').textContent.includes('pending'), 4000), $('ws-queue').textContent.slice(0, 120));
  // 2b) 不分页：超过旧上限 100 行也一次性渲染；随后等轮询恢复真实队列
  const bulk = [];
  for (let i = 0; i < 120; i += 1) {
    bulk.push({ task: 'web/mock/bulk-' + i + '?level=all&startIndex=0&endIndex=1', description: 'Bulk ' + i, state: 'pending', sortOrder: i, progress: { finished: 0, total: 1, error: 0 } });
  }
  renderWsQueue({ queue: bulk });
  await sleep(300);
  const bulkRows = document.querySelectorAll('#ws-queue tr[data-ws-task]').length;
  check('超过 100 行也全部渲染（不分页）', bulkRows === 120, bulkRows);
  check('队列信息只显示条数、没有页码', $('ws-queue-info').textContent.includes('共 120 条') && !$('ws-queue-info').textContent.includes('页'), $('ws-queue-info').textContent);
  check('不再有上一页/下一页按钮', !$('ws-queue-prev') && !$('ws-queue-next'), null);
  await sleep(1800);
  check('站点镜像显示 local「不可执行」', await waitFor(() => $('ws-mirror').textContent.includes('不可执行') && $('ws-mirror').textContent.includes('local/v1'), 4000), $('ws-mirror').textContent.slice(0, 160));
  check('站点镜像渲染完成记录表', await waitFor(() => $('ws-mirror').textContent.includes('uncompletedJobs') && $('ws-mirror').textContent.includes('GUI 记录'), 4000), $('ws-mirror').textContent.slice(0, 200));
  if (mirrorDetails) mirrorDetails.querySelector('summary').click();
  await sleep(200);
  check('再次点击收起站点快照', mirrorDetails.open === false, mirrorDetails && mirrorDetails.open);
  const taskLink = document.querySelector('#ws-queue a[href*="/novel/mock/gui-ws"]');
  check('任务名是 n.novelia.cc 链接且新标签打开', !!taskLink && taskLink.target === '_blank' && taskLink.textContent.includes('GUI 烟测'), taskLink && taskLink.outerHTML);
  check('local 任务不生成链接', !$('ws-mirror').querySelector('a[href*="local/v1"]'), null);
  const ws = await fetch('/workspace').then((r) => r.json());
  check('导入不会自动开跑', ws.running === false, ws.running);
  check('运行控制显示写回与爬虫状态', $('ws-ops-info').textContent.includes('站点写回') && $('ws-crawler-info').textContent.includes('浏览器爬虫'), [$('ws-ops-info').textContent, $('ws-crawler-info').textContent]);
  check('设置页有账号自动续期与爬虫配置', !!$('auth-username') && !!$('auth-password') && !!$('auth-login') && !!$('crawler-path') && !!$('crawler-transport'), null);
  check('账号续期块在「站点与凭据」最上面', !!$('auth-block') && $('auth-block').compareDocumentPosition($('set-origin')) === Node.DOCUMENT_POSITION_FOLLOWING, null);

  // 2c) 控制台新建 daemon 原生任务（展开折叠区 → 提交 / 不写站点 / 筛选）
  if ($('ws-add-details') && !$('ws-add-details').open) $('ws-add-details').querySelector('summary').click();
  if ($('ws-locks-details') && !$('ws-locks-details').open) $('ws-locks-details').querySelector('summary').click();
  if ($('ws-cfg-details') && !$('ws-cfg-details').open) $('ws-cfg-details').querySelector('summary').click();
  if ($('ws-sync-details') && !$('ws-sync-details').open) $('ws-sync-details').querySelector('summary').click();
  const NATIVE = 'web/mock/gui-native?level=all&startIndex=0&endIndex=2';
  $('ws-add-tasks').value = NATIVE + ' | 控制台原生\nlocal/not-runnable';
  $('ws-add-desc').value = '';
  $('ws-add-top').checked = false;
  $('ws-add-submit').click();
  check('控制台表单加入原生任务后队列出现 daemon 原生标签', await waitFor(() => $('ws-queue').textContent.includes('控制台原生') && $('ws-queue').textContent.includes('daemon 原生'), 4000), $('ws-queue').textContent.slice(0, 160));
  check('表单结果行显示新增/跳过', await waitFor(() => /新增 1 \/ 已存在 0 \/ 跳过 1/.test($('ws-add-info').textContent), 2000), $('ws-add-info').textContent);
  const nativeRow = (await fetch('/workspace').then((r) => r.json())).queue.find((x) => x.task === NATIVE);
  check('原生任务 origin=daemon、pending', !!nativeRow && nativeRow.origin === 'daemon' && nativeRow.state === 'pending', nativeRow);
  const nativeState = await fetch('/workspace').then((r) => r.json());
  check('原生任务不产生站点写回', nativeState.ops.pending === 0, nativeState.ops);
  check('运行锁面板初始空态', $('ws-locks').textContent.includes('没有运行中的书锁') && $('ws-locks-info').textContent.includes('没有书锁'), [$('ws-locks').textContent, $('ws-locks-info').textContent]);
  $('ws-clear-dead-locks').click();
  check('「清理死锁/过期锁」可点击并提示结果', await waitFor(() => $('toast').textContent.includes('已清理死锁/过期锁'), 2000), $('toast').textContent);
  $('ws-queue-filter').value = 'daemon';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  check('筛选「仅 Daemon 原生」只显示原生任务', $('ws-queue').textContent.includes('控制台原生') && !$('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 160));
  $('ws-queue-filter').value = 'active';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);

  // 2d) 原生表单边界：空提交 / 多竖线 / 重复 / 全部不可执行 / 置顶顺序
  $('ws-add-tasks').value = '';
  $('ws-add-submit').click();
  check('原生表单空提交给出提示', await waitFor(() => $('toast').textContent.includes('填一个任务串'), 1500), $('toast').textContent);

  const NATIVE2 = 'web/mock/gui-native-2?level=all&startIndex=0&endIndex=2';
  $('ws-add-tasks').value = NATIVE2 + ' | 第一说明 | 尾巴\n' + NATIVE2 + ' | 重复说明\nlocal/x';
  $('ws-add-desc').value = '通用说明';
  $('ws-add-top').checked = false;
  $('ws-add-submit').click();
  check('原生表单多竖线只拆第一个、批内去重', await waitFor(() => /新增 1 \/ 已存在 0 \/ 跳过 1/.test($('ws-add-info').textContent), 2500), $('ws-add-info').textContent);
  let native2Row = (await fetch('/workspace').then((r) => r.json())).queue.find((x) => x.task === NATIVE2);
  check('原生表单说明保留后续竖线内容', !!native2Row && native2Row.description === '第一说明 | 尾巴', native2Row && native2Row.description);
  check('批内重复只落一行', (await fetch('/workspace').then((r) => r.json())).queue.filter((x) => x.task === NATIVE2).length === 1, null);

  $('ws-add-submit').click();
  check('重复提交计已存在、不新增', await waitFor(() => /新增 0 \/ 已存在 1 \/ 跳过 1/.test($('ws-add-info').textContent), 2500), $('ws-add-info').textContent);

  const beforeUnsupported = (await fetch('/workspace').then((r) => r.json())).queue.length;
  $('ws-add-tasks').value = 'local/a\npersonal/b\npersonal2/c';
  $('ws-add-submit').click();
  check('全部不可执行时显示错误且队列不变', await waitFor(() => /没有可执行任务/.test($('toast').textContent), 2500)
    && (await fetch('/workspace').then((r) => r.json())).queue.length === beforeUnsupported, $('toast').textContent);

  const TOP1 = 'web/mock/gui-top-1?level=all&startIndex=0&endIndex=1';
  const TOP2 = 'web/mock/gui-top-2?level=all&startIndex=0&endIndex=1';
  $('ws-add-tasks').value = TOP1 + '\n' + TOP2;
  $('ws-add-desc').value = '';
  $('ws-add-top').checked = true;
  $('ws-add-submit').click();
  check('原生表单置顶后任务出现在队首', await waitFor(async () => {
    const q = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
    return q[0] === TOP1 && q[1] === TOP2;
  }, 3000), (await fetch('/workspace').then((r) => r.json())).queue.slice(0, 3).map((x) => x.task));
  $('ws-add-top').checked = false;

  const siteTagRow = document.querySelector('#ws-queue tr[data-ws-task="' + TASK + '"]');
  check('站点任务行显示「站点」标签', !!siteTagRow && siteTagRow.textContent.includes('站点') && !siteTagRow.textContent.includes('daemon 原生'),
    siteTagRow && siteTagRow.textContent.slice(0, 100));

  // 2e) 锁面板填充态（直接调用页面渲染函数，避免依赖真实进程锁）
  const realRenderState = await fetch('/workspace').then((r) => r.json());
  renderWsLocks({ locks: [
    { bookKey: 'web:mock/live-lock', holder: 'daemon:12345:translate:live', pid: 12345, alive: true, ageMs: 61000, stale: false, current: false },
    { bookKey: 'web:mock/dead-lock', holder: 'daemon:999999:translate:dead', pid: 999999, alive: false, ageMs: 1000, stale: false, current: false },
    { bookKey: 'web:mock/nopid-lock', holder: 'legacy-holder', pid: 0, alive: null, ageMs: 16 * 60 * 1000, stale: true, current: false },
    { bookKey: 'web:mock/current-lock', holder: 'daemon:12345:translate:cur', pid: 12345, alive: true, ageMs: 2000, stale: false, current: true },
  ] });
  const lockText = $('ws-locks').textContent;
  check('锁面板渲染存活/已退出/无 PID/TTL/本进程标签', lockText.includes('进程存活') && lockText.includes('进程已退出')
    && lockText.includes('无 PID') && lockText.includes('超过 TTL') && lockText.includes('本进程运行中'), lockText.slice(0, 220));
  const forceBtn = document.querySelector('#ws-locks button[data-force="1"]');
  check('只有存活且非当前任务显示强制清理', !!forceBtn && forceBtn.dataset.task === 'web:mock/live-lock'
    && document.querySelectorAll('#ws-locks button[data-force="1"]').length === 1, forceBtn && forceBtn.dataset.task);
  const realConfirm = window.confirm;
  const realFetch = window.fetch;
  let asked = 0;
  let captured = null;
  try {
    window.confirm = () => { asked += 1; return false; };
    if (forceBtn) forceBtn.click();
    await sleep(200);
    check('强制清理取消后不发请求', asked === 1 && captured === null, { asked, captured });
    window.confirm = () => true;
    window.fetch = (input, init) => {
      if (String(input).includes('/workspace/control') && init && init.method === 'POST') {
        captured = JSON.parse(init.body);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return realFetch.apply(this, arguments);
    };
    const forceBtn2 = document.querySelector('#ws-locks button[data-force="1"]');
    if (forceBtn2) forceBtn2.click();
    await sleep(300);
    check('强制清理确认后带 force=true 提交', !!captured && captured.action === 'clear-lock' && captured.force === true && captured.task === 'web:mock/live-lock', captured);
  } finally {
    window.confirm = realConfirm;
    window.fetch = realFetch;
  }
  renderWsLocks(realRenderState);
  check('锁面板恢复真实空态', $('ws-locks').textContent.includes('没有运行中的书锁') || $('ws-locks').textContent.includes('当前没有书锁') || $('ws-locks-info').textContent.includes('没有书锁'), [$('ws-locks').textContent.slice(0, 80), $('ws-locks-info').textContent]);

  // 3) 两端点各自启停：队列先留到后面的删除用例，这里只验证按钮契约
  check('两张卡各自有开始/暂停按钮与状态行', !!$('ws-lane-a-state') && !!$('ws-lane-b-state') && !$('ws-start-a').disabled, [$('ws-lane-a-state').textContent, $('ws-lane-b-state').textContent]);

  // 4) 配置保存（含每段行数）
  $('ws-seglen').value = '600';
  $('ws-seglines').value = '25';
  $('ws-prevlen').value = '0';
  $('ws-prevcount').value = '3';
  $('ws-nextcount').value = '0';
  $('ws-config-save').click();
  await sleep(900);
  let cfg = await fetch('/workspace').then((r) => r.json());
  check('segLength=600 / segMaxLines=25 / prevSegLength=0 / 前 3 后 0 已落库',
    cfg.config.segLength === 600 && cfg.config.segMaxLines === 25 && cfg.config.prevSegLength === 0
    && cfg.config.prevSegCount === 3 && cfg.config.nextSegCount === 0, cfg.config);

  // 5) 控制台手动同步：置位 pendingWorkspace → 页面推快照后清位
  $('ws-sync').click();
  await sleep(500);
  const ping = await fetch('/ping').then((r) => r.json());
  check('手动同步置位 /ping.pendingWorkspace', ping.pendingWorkspace === true, ping);
  await postJson('/workspace/snapshot', { readable: false, jobs: [] });
  const ping2 = await fetch('/ping').then((r) => r.json());
  check('快照到达后清位', ping2.pendingWorkspace === false, ping2);
  // 5b) 模式化导入入口：两个新按钮同走强推通道（mock 车道 readable:false 不消费一次性标记）
  check('共享操作含「从站点抓取新任务」「同步已完成·双向」', !!$('ws-fetch-new') && !!$('ws-sync-done'));
  $('ws-fetch-new').click();
  await sleep(400);
  check('补抓按钮置位 pendingWorkspace', (await fetch('/ping').then((r) => r.json())).pendingWorkspace === true);
  $('ws-sync-done').click();
  await sleep(400);
  check('完成同步按钮置位 pendingWorkspace', (await fetch('/ping').then((r) => r.json())).pendingWorkspace === true);
  await postJson('/workspace/request', { mode: 'bad' });
  // 非法 mode 400 不破坏置位（仍是 doneSync 标记在等推送）
  check('非法 mode 后置位仍在', (await fetch('/ping').then((r) => r.json())).pendingWorkspace === true);
  // 可信 origin 的可读空快照把两个标记一并消费（空 jobs/records → 0 新增），避免污染后面的墓碑用例
  await postJson('/workspace/snapshot', { origin: 'https://n.novelia.cc', readable: true, jobs: [], records: [] });
  const wsAfter = await fetch('/workspace').then((r) => r.json());
  check('补抓+完成同步标记一并消费', wsAfter.lastImport.additive === true && wsAfter.lastImport.doneSync === true, wsAfter.lastImport);
  check('模式请求同样推送后清位', (await fetch('/ping').then((r) => r.json())).pendingWorkspace === false);

  // 6) 队列操作：↑/↓/置顶/置底/日志/删除；操作会入队站点写回
  const moveBtn = document.querySelector('#ws-queue button[data-ws-act="move-bottom"]');
  check('队列行有 ↑/↓/置顶/置底/日志/删除按钮',
    !!moveBtn && !!document.querySelector('#ws-queue button[data-ws-act="move-top"]')
    && !!document.querySelector('#ws-queue button[data-ws-act="move-up"]')
    && !!document.querySelector('#ws-queue button[data-ws-act="move-down"]')
    && !!document.querySelector('#ws-queue button[data-ws-act="logs"]')
    && !!document.querySelector('#ws-queue button[data-ws-act="delete"]'), null);
  check('队列行有拖拽手柄', !!document.querySelector('#ws-queue .ws-drag[data-ws-drag]'), null);
  const logsBtn = document.querySelector('#ws-queue tr[data-ws-task="' + TASK + '"] button[data-ws-act="logs"]');
  if (logsBtn) logsBtn.click();
  check('点「日志」弹出日志浮层并填充任务内容',
    await waitFor(() => $('ws-log-modal').classList.contains('open') && $('ws-log-modal-title').textContent.includes('GUI 烟测') && $('ws-log-modal-meta').textContent.includes(TASK) && $('ws-job-log').textContent.includes('暂无日志'), 1500),
    [$('ws-log-modal').className, $('ws-log-modal-meta').textContent.slice(0, 80), $('ws-job-log').textContent.slice(0, 80)]);
  const closeLog = document.querySelector('#ws-log-modal button[data-ws-act="close-log"]');
  check('日志浮层有关闭按钮', !!closeLog, null);
  if (closeLog) closeLog.click();
  await sleep(250);
  check('关闭浮层后隐藏且清空正文', !$('ws-log-modal').classList.contains('open') && $('ws-job-log').innerHTML === '', [$('ws-log-modal').className, $('ws-job-log').innerHTML.length]);
  // 轮询会重绘队列：每次操作前重新取按钮，避免点到已脱离 DOM 的旧节点
  const freshMove = document.querySelector('#ws-queue tr[data-ws-task="' + TASK + '"] button[data-ws-act="move-bottom"]');
  check('重绘后仍能取到置底按钮', !!freshMove, null);
  if (freshMove) freshMove.click();
  await sleep(800);
  check('置底后仍显示任务', $('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 80));
  check('写回操作进入待同步队列', await waitFor(() => /待同步 [1-9]/.test($('ws-ops-info').textContent), 4000), $('ws-ops-info').textContent);
  // 6b) ↑/↓ 真的改变顺序（不是「没做」）
  const orderBefore = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
  const upBtns = Array.from(document.querySelectorAll('#ws-queue button[data-ws-act="move-up"]'));
  const upBtn = upBtns.length > 1 ? upBtns[upBtns.length - 1] : upBtns[0];
  if (upBtn) upBtn.click();
  await sleep(900);
  const orderAfter = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
  check('「↑」改变队列顺序', JSON.stringify(orderBefore) !== JSON.stringify(orderAfter), [orderBefore.join(','), orderAfter.join(',')]);
  // 6b2) 拖拽排序（合成 drag 事件：把手柄拖到下一行）
  const dragRows = Array.from(document.querySelectorAll('#ws-queue tr[data-ws-task]'));
  if (dragRows.length >= 2) {
    const handle = dragRows[0].querySelector('.ws-drag[data-ws-drag]');
    const targetRow = dragRows[1];
    const rect = targetRow.getBoundingClientRect();
    const dt = new DataTransfer();
    handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    targetRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, clientY: rect.top + rect.height - 2 }));
    targetRow.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, clientY: rect.top + rect.height - 2 }));
    await sleep(1000);
    const orderDrag = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
    check('拖拽后顺序改变', JSON.stringify(orderDrag) !== JSON.stringify(orderAfter), [orderAfter.join(','), orderDrag.join(',')]);
  } else {
    check('拖拽后顺序改变', false, '队列行不足两行');
  }
  // 6c) 筛选：已完成 / 失败 / 全部
  $('ws-queue-filter').value = 'failed';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  check('筛选「失败」显示站点记录任务、不显示 pending', $('ws-queue').textContent.includes('GUI 记录') && !$('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 120));
  $('ws-queue-filter').value = 'done';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  check('筛选「已完成」后队列不显示 pending 任务', !$('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 80));
  check('队列信息显示条数、无页码', /\d+ 条/.test($('ws-queue-info').textContent) && !$('ws-queue-info').textContent.includes('页'), $('ws-queue-info').textContent);
  $('ws-queue-filter').value = 'all';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  for (let i = 0; i < 20; i += 1) {
    const delBtn = document.querySelector('#ws-queue button[data-ws-act="delete"]');
    if (!delBtn) break;
    delBtn.click();
    await sleep(700);
  }
  check('删除后队列清空', await waitFor(() => $('ws-queue').textContent.includes('队列为空'), 4000), $('ws-queue').textContent.slice(0, 80));
  // 6d) 墓碑行 → 「忽略」筛选（mock 车道要显式声明站点 origin 才会进墓碑守卫）
  const IGN = 'web/mock/gui-ignored?level=all&startIndex=0&endIndex=1';
  await postJson('/workspace/snapshot', {
    origin: 'https://n.novelia.cc',
    readable: true,
    jobs: [{ task: IGN, description: '墓碑候选', createAt: 1, progress: { finished: 0, total: 1 } }],
    records: [],
  });
  await sleep(700);
  await postJson('/workspace/snapshot', { origin: 'https://n.novelia.cc', readable: true, jobs: [], records: [] });
  await sleep(700);
  wsRefresh();
  await sleep(900);
  $('ws-queue-filter').value = 'ignored';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  check('筛选「忽略」显示墓碑任务', await waitFor(() => $('ws-queue').textContent.includes('墓碑候选') && $('ws-queue').textContent.includes('ignored'), 3000), $('ws-queue').textContent.slice(0, 120));
  await postJson('/workspace/control', { action: 'delete', task: IGN });
  $('ws-queue-filter').value = 'all';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  $('ws-start-a').click();
  check('端点 1 可独立启动（空队列立即回到空闲）', await waitFor(() => $('toast').textContent.includes('端点 1 已开始'), 2000), $('toast').textContent);

  // 7) 端点池只在设置页：卡片有测试与统计；工作区页下拉跟着走
  check('工作区页无端点卡片容器，只有跳设置页的入口', !$('ws-pool') && !!$('ws-pool-manage') && !!$('ws-worker'), null);
  await postJson('/settings', {
    workers: [
      { id: 'gui-w0', model: 'mock-glossary-1', endpoint: 'http://127.0.0.1:8790/v1', key: 'gui-key-1111', concurrency: 1, profile: { id: 'anthropic', values: {} } },
      { id: 'gui-w1', model: 'mock-glossary-1', endpoint: 'http://127.0.0.1:8790/v1', key: 'gui-key-2222', concurrency: 1, profile: { id: '', values: {} } },
    ],
    llm: { workerId: 'gui-w0', maxInFlight: 1 },
    agent: { llm: { workerId: 'gui-w0' } },
  });
  document.querySelector('#side-nav button[data-tab="settings"]').click();
  await sleep(800);
  const poolTabBtn2 = document.querySelector('#settings-subtabs .settings-tab[data-stab="pool"]');
  if (poolTabBtn2) poolTabBtn2.click();
  await sleep(600);
  const poolBox = $('pool-list');
  const firstChip = () => poolBox.querySelector('.lgm-chip[data-id="gui-w0"]');
  check('设置页胶囊与分组渲染出 id/模型/角色，且不出现明文 key', await waitFor(() => {
    const ch = firstChip();
    return !!ch && poolBox.querySelectorAll('.lgm-cat').length === 5 &&
      poolBox.textContent.includes('gui-w0') &&
      poolBox.textContent.includes('mock-glossary-1') &&
      ch.textContent.includes('翻译 + Agent') &&
      (ch.title || '').includes('anthropic-messages') &&
      (ch.title || '').includes('请求 0') &&
      !poolBox.textContent.includes('gui-key-1111');
  }, 4000), { text: poolBox.textContent.slice(0, 220), title: firstChip() && firstChip().title });
  const chipBtn = firstChip() && firstChip().querySelector('.lgm-chip-btn');
  if (chipBtn) chipBtn.click();
  await sleep(150);
  const chipMenu = $('pool-chip-menu');
  const testBtn = chipMenu && Array.from(chipMenu.querySelectorAll('button')).find((b) => /测试连通性/.test(b.textContent));
  const renameMenuBtn = chipMenu && Array.from(chipMenu.querySelectorAll('button')).find((b) => /改名/.test(b.textContent));
  check('胶囊菜单有测试连通性选项', !!testBtn, chipMenu && chipMenu.textContent);
  check('胶囊菜单有改名选项', !!renameMenuBtn, chipMenu && chipMenu.textContent);
  if (testBtn) testBtn.click();
  check('点「测试连通性」在胶囊上显示结果', await waitFor(() => {
    const ch = firstChip();
    return !!ch && (ch.textContent.includes('通过') || ch.textContent.includes('失败'));
  }, 8000), firstChip() && firstChip().textContent);
  // 也验证基础设置弹窗可回显统计、模型名且不漏明文 key
  if (firstChip()) {
    firstChip().querySelector('.lgm-chip-btn').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await sleep(150);
    check('基础设置弹窗回显模型名且隐藏明文 key', $('pool-edit-modal').classList.contains('open') && $('pe-model').value === 'mock-glossary-1' && !$('pe-key').value && $('pe-stats').textContent.includes('请求 0'), { model: $('pe-model').value, stats: $('pe-stats').textContent });
    $('pe-close').click();
  }
  document.querySelector('#side-nav button[data-tab="workspace"]').click();
  await sleep(600);
  check('运行控制下拉出现端点选项', await waitFor(() => Array.from($('ws-worker').options).some((o) => o.value === 'gui-w0'), 4000), Array.from($('ws-worker').options).map((o) => o.value));
  $('ws-worker').value = 'gui-w0';
  $('ws-worker').dispatchEvent(new Event('change'));
  let wsState = null;
  for (let i = 0; i < 25; i += 1) {
    wsState = await fetch('/workspace').then((r) => r.json());
    if (wsState.config.workerId === 'gui-w0' && wsState.selection.workspaceOverride === 'gui-w0') break;
    await sleep(150);
  }
  check('工作区端点覆盖落库', wsState && wsState.config.workerId === 'gui-w0' && wsState.selection.workspaceOverride === 'gui-w0', wsState && wsState.config);
  check('工作区页显示账号续期状态', /账号续期/.test($('ws-auth-link').textContent), $('ws-auth-link').textContent);
  // 7b) 端点 2：与端点 1 各跑一个任务；启用时并发上限自动 1→2
  check('端点 2 下拉列出另一个端点', await waitFor(() => Array.from($('ws-worker2').options).some((o) => o.value === 'gui-w1'), 4000), Array.from($('ws-worker2').options).map((o) => o.value));
  $('ws-worker2').value = 'gui-w1';
  $('ws-worker2').dispatchEvent(new Event('change'));
  check('启用端点 2 提示并发上限已调整', await waitFor(() => $('toast').textContent.includes('并发上限'), 3000), $('toast').textContent);
  let parState = null;
  for (let i = 0; i < 25; i += 1) {
    parState = await fetch('/workspace').then((r) => r.json());
    if (parState.config.secondaryWorkerId === 'gui-w1') break;
    await sleep(150);
  }
  check('端点 2 落库', parState && parState.config.secondaryWorkerId === 'gui-w1', parState && parState.config);
  check('端点 2 配置后自己的开始按钮可用', await waitFor(() => $('ws-start-b').disabled === false && $('ws-lane-b-state').textContent.includes('空闲'), 4000), [$('ws-start-b').disabled, $('ws-lane-b-state').textContent]);
  $('ws-start-b').click();
  check('端点 2 可独立启动', await waitFor(() => $('toast').textContent.includes('端点 2 已开始'), 2000), $('toast').textContent);
  const stPar = await fetch('/settings').then((r) => r.json());
  check('启用端点 2 后并发上限从 1 提到 2', stPar.settings.llm.maxInFlight === 2, stPar.settings.llm && stPar.settings.llm.maxInFlight);
  await postJson('/workspace/config', { secondaryWorkerId: '' });
  await postJson('/settings', { workerOff: { 'gui-w0': false } });

  // 7c) 拖拽防重绘 / 批量清空 confirm vs 单行无 confirm / 「跑完即停」双向切换
  {
    const D1 = 'web/mock/gui-drag-1?level=all&startIndex=0&endIndex=1';
    const D2 = 'web/mock/gui-drag-2?level=all&startIndex=0&endIndex=1';
    await postJson('/workspace/control', { action: 'add', tasks: [{ task: D1, description: '拖拽一' }, { task: D2, description: '拖拽二' }], source: 'console' });
    await wsRefresh();
    check('拖拽测试用临时任务渲染就绪', await waitFor(() => document.querySelectorAll('#ws-queue tr[data-ws-task]').length >= 2, 4000));
    const firstHandle = document.querySelector('#ws-queue [data-ws-drag]');
    const rowRef = document.querySelector('#ws-queue tr[data-ws-task]');
    if (firstHandle) firstHandle.dispatchEvent(new Event('dragstart', { bubbles: true }));
    renderWorkspace({
      ...WS,
      queue: (WS.queue || []).map((r, i) => i === 0 ? { ...r, progress: { finished: 99, total: 100, error: 0 } } : r),
    });
    check('拖拽中途触发 renderWorkspace 不重建表格销毁行节点', !!rowRef && rowRef.isConnected === true, rowRef && rowRef.isConnected);
    $('ws-queue').dispatchEvent(new Event('dragend', { bubbles: true }));
    await wsRefresh();

    const origConfirm = window.confirm;
    const confirmMsgs = [];
    window.confirm = (msg) => { confirmMsgs.push(String(msg || '')); return false; };
    try {
      $('ws-clear-queue').click();
      $('ws-clear-done').click();
      $('ws-clear-records').click();
      await sleep(200);
      check('三个批量清空按钮均触发 confirm 且取消后任务保留', confirmMsgs.length === 3 &&
        document.querySelectorAll('#ws-queue tr[data-ws-task]').length === 2,
        { confirmCount: confirmMsgs.length, rows: document.querySelectorAll('#ws-queue tr[data-ws-task]').length });
      const oneDel = document.querySelector('#ws-queue button[data-ws-act="delete"]');
      if (oneDel) oneDel.click();
      await sleep(500);
      check('单行删除不触发 confirm 且直接删掉该行', confirmMsgs.length === 3 &&
        await waitFor(() => document.querySelectorAll('#ws-queue tr[data-ws-task]').length === 1, 3000),
        { confirmCount: confirmMsgs.length, rows: document.querySelectorAll('#ws-queue tr[data-ws-task]').length });
    } finally {
      window.confirm = origConfirm;
    }
    const remDel = document.querySelector('#ws-queue button[data-ws-act="delete"]');
    if (remDel) remDel.click();
    await waitFor(() => document.querySelectorAll('#ws-queue tr[data-ws-task]').length === 0, 3000);

    // 「跑完即停」双向切换：开启传 stop:true 并高亮，再点传 stop:false 取消并去高亮
    const origFetch = window.fetch.bind(window);
    const baseWs = await origFetch('/workspace').then((r) => r.json());
    let stopAfterFlag = false;
    const stopPayloads = [];
    const buildRunningWs = () => ({
      ...baseWs,
      running: true,
      lanes: (baseWs.lanes || []).map((l, idx) => idx === 0
        ? { ...l, configured: true, running: true, stopping: false, stopAfterBook: stopAfterFlag, currentTask: 'web/mock/stop-test' }
        : l),
    });
    window.fetch = async (input, init = {}) => {
      const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      const u = new URL(rawUrl, location.origin);
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (method === 'GET' && u.pathname === '/workspace') {
        return new Response(JSON.stringify(buildRunningWs()), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && u.pathname === '/workspace/control') {
        const body = JSON.parse(init.body || '{}');
        if (body.action === 'stop-after-book') {
          stopPayloads.push(body);
          stopAfterFlag = body.stop !== false;
          return new Response(JSON.stringify({ ok: true, state: buildRunningWs() }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return origFetch(input, init);
    };
    try {
      const s0 = buildRunningWs();
      WS = s0;
      renderWorkspace(s0);
      $('ws-stop-after-a').click();
      const step1Ok = await waitFor(() => stopPayloads.length === 1 &&
        $('ws-stop-after-a').classList.contains('primary') === true &&
        $('ws-stop-after-a').textContent.includes('取消') &&
        $('ws-lane-a-state').textContent.includes('跑完即停'), 2000);
      check('「跑完即停」首次点击发 stop:true、高亮并改文为可取消', step1Ok && stopPayloads[0] && stopPayloads[0].stop === true,
        { payload: stopPayloads[0], primary: $('ws-stop-after-a').classList.contains('primary'), text: $('ws-stop-after-a').textContent, state: $('ws-lane-a-state').textContent });
      $('ws-stop-after-a').click();
      const step2Ok = await waitFor(() => stopPayloads.length === 2 &&
        $('ws-stop-after-a').classList.contains('primary') === false &&
        $('ws-stop-after-a').textContent === '跑完即停' &&
        $('toast').textContent.includes('已取消跑完即停'), 2000);
      check('「跑完即停」再次点击发 stop:false 取消、去高亮并恢复按钮文案', step2Ok && stopPayloads[1] && stopPayloads[1].stop === false,
        { payload: stopPayloads[1], primary: $('ws-stop-after-a').classList.contains('primary'), text: $('ws-stop-after-a').textContent, toast: $('toast').textContent });
    } finally {
      window.fetch = origFetch;
      await wsRefresh();
    }

    // 7d) 日志浮层详情展开/按章折叠/筛选/Esc关闭 & 端点卡实时日志放大与浮层联动
    {
      const LOG_TASK = 'web/mock/log-rich?level=all&startIndex=0&endIndex=2';
      const now = Date.now();
      const sRich = {
        ...baseWs,
        running: true,
        lanes: (baseWs.lanes || []).map((l, idx) => idx === 0
          ? { ...l, configured: true, running: true, stopping: false, stopAfterBook: false, currentTask: LOG_TASK, requests: 3 }
          : l),
        queue: [{
          task: LOG_TASK,
          description: '详细日志示例',
          url: 'https://n.novelia.cc/novel/mock/log-rich',
          state: 'running',
          origin: 'site',
          kind: 'web',
          level: 'all',
          startIndex: 0,
          endIndex: 2,
          progress: { phase: 'segment', finished: 1, total: 2, error: 0, chapterIndex: 2, chaptersTotal: 2, requests: 3 },
          logs: [
            { at: now - 5000, level: 'info', scope: 'plan', msg: '计划 2 章（level=all，sakura 分段 1500 字/20 行）' },
            { at: now - 4000, level: 'info', scope: 'chapter', msg: '开始第 1/2 章：第一章', chapter: '第一章', chapterIndex: 1, chapterTotal: 2 },
            { at: now - 3000, level: 'info', scope: 'segment', msg: '第一章 段 1/1：5 行 / 120 字（术语 1）', detail: '端点：gui-w0\n命中术语 (1)：アルテ => 阿尔特', chapter: '第一章', chapterIndex: 1, chapterTotal: 2, segmentIndex: 1, segmentsTotal: 1 },
            { at: now - 2000, level: 'warn', scope: 'retry', msg: '第一章 段 1/1 第 1 次重试（未按 #编号 输出）', detail: '[模型返回片段]\nSorry, refused.', chapter: '第一章', chapterIndex: 1, chapterTotal: 2, segmentIndex: 1, segmentsTotal: 1 },
            { at: now - 1000, level: 'info', scope: 'chapter', msg: '完成第 1/2 章：第一章', chapter: '第一章', chapterIndex: 1, chapterTotal: 2, ms: 3000 },
            { at: now - 500, level: 'error', scope: 'chapter', msg: '失败第 2/2 章：第二章 —— HTTP 500', detail: 'HTTP 500 upstream error', chapter: '第二章', chapterIndex: 2, chapterTotal: 2, ms: 500 },
          ],
        }],
      };
      WS = sRich;
      renderWorkspace(sRich);
      const laneBar = $('ws-current-a').querySelector('.ws-lane-log-bar');
      const laneLogs = $('ws-current-logs-a');
      check('端点卡运行中渲染日志工具条且默认非放大态', !!laneBar && !!laneLogs && !laneLogs.classList.contains('expanded'));
      const expandBtn = $('ws-current-a').querySelector('button[data-ws-lane-act="toggle-expand"]');
      if (expandBtn) expandBtn.click();
      await sleep(100);
      check('点端点卡「展开」放大实时日志区', $('ws-current-logs-a').classList.contains('expanded'));
      const modalFromLaneBtn = $('ws-current-a').querySelector('button[data-ws-act="logs"]');
      if (modalFromLaneBtn) modalFromLaneBtn.click();
      await sleep(150);
      check('点端点卡「浮层查看 ↗」弹出日志浮层', $('ws-log-modal').classList.contains('open') && $('ws-job-log').textContent.includes('计划 2 章'));
      const toggleDet = $('ws-job-log').querySelector('button[data-log-detail-key]');
      if (toggleDet) toggleDet.click();
      await sleep(100);
      const detBeforePoll = $('ws-job-log').querySelector('.ws-log-detail');
      check('点击带详情日志行原地展开详情块', !!detBeforePoll && detBeforePoll.textContent.includes('アルテ => 阿尔特'), detBeforePoll && detBeforePoll.textContent);
      renderWorkspace(sRich);
      const detAfterPoll = $('ws-job-log').querySelector('.ws-log-detail');
      check('轮询重绘后已展开的详情块不折叠', !!detAfterPoll && detAfterPoll.textContent.includes('アルテ => 阿尔特'));
      $('ws-log-view').value = 'chapter';
      $('ws-log-view').dispatchEvent(new Event('change'));
      await sleep(100);
      check('切换「按章折叠」视图渲染章节分组与告警/错误标签',
        document.querySelectorAll('#ws-job-log details.ws-log-group').length >= 2 &&
        !!document.querySelector('#ws-job-log .ws-log-group.has-warn') &&
        !!document.querySelector('#ws-job-log .ws-log-group.has-err'));
      const expAllBtn = document.querySelector('#ws-log-modal button[data-ws-log-act="expand-all"]');
      if (expAllBtn) expAllBtn.click();
      await sleep(100);
      check('点「展开全部详情」同时展开章组与明细',
        Array.from(document.querySelectorAll('#ws-job-log details.ws-log-group')).every((d) => d.open) &&
        document.querySelectorAll('#ws-job-log .ws-log-detail').length >= 3);
      $('ws-log-filter').value = 'warn';
      $('ws-log-filter').dispatchEvent(new Event('change'));
      await sleep(100);
      check('筛选「仅警告与错误」只保留告警/错误事件',
        $('ws-log-count').textContent.includes('显示 2 / 共 6 条') &&
        !$('ws-job-log').textContent.includes('计划 2 章'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await sleep(100);
      check('按 Escape 键关闭日志浮层', !$('ws-log-modal').classList.contains('open'));
      WS_MODAL_UI.filter = 'all';
      WS_MODAL_UI.view = 'stream';
      WS_LANE_LOG_UI[0].expanded = false;
      WS_LOG_OPEN_DETAILS.clear();
      WS_LOG_OPEN_CHAPTERS.clear();
      await wsRefresh();
    }
  }

  // 8) 清理镜像、写回操作与配置（端点选择随空池一起清空）
  const claimed = await postJson('/workspace/ops/claim', { claimId: 'gui-e2e-cleanup', limit: 200 });
  if (claimed.data && Array.isArray(claimed.data.ops) && claimed.data.ops.length > 0) {
    await postJson('/workspace/ops/ack', { claimId: claimed.data.claimId, results: claimed.data.ops.map((x) => ({ id: x.id, ok: true })) });
  }
  await postJson('/workspace/config', { workerId: '', secondaryWorkerId: '', segLength: 1500, segMaxLines: 20, prevSegLength: 3000, prevSegCount: 2, nextSegCount: 1, autoImport: true });
  await postJson('/workspace/snapshot', { readable: false, jobs: [], records: [] });
  await postJson('/settings', { workers: [], workerOff: {} });
  const cleared = await fetch('/settings').then((r) => r.json());
  check('清空端点池后翻译/Agent 选择为空', !cleared.settings.selection.translate && !cleared.settings.selection.agent, JSON.stringify(cleared.settings.selection));
  check('清理后写回队列为空', (await fetch('/workspace').then((r) => r.json())).ops.pending === 0, null);
  out.notes.push('cleanup: 测试任务/记录已删除、写回队列已 ack、配置已还原、镜像为不可读空快照、端点池与选择已清空');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
