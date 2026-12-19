// tools/.e2e-workspace-gui.js —— 控制台「GPT 工作区」页 GUI 烟测（对真实 daemon /ui）
// 现状口径：站点快照同步 / 双向写回 / 端点清单导入已全部停用——任务只来自「加入 Daemon 队列」
//   与控制台原生表单，端点池只在设置页维护。历史快照相关控件必须不存在。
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
const TASK2 = 'web/mock/gui-ws-2?level=all&startIndex=0&endIndex=2';

try {
  // 0) 从干净状态开始（重复跑同一库时不留旧任务/旧端点）
  await postJson('/workspace/control', { action: 'clear-queue' });
  await postJson('/settings', { workers: [] });
  await postJson('/workspace/config', {
    lanes: [{ workerId: '' }, { workerId: '' }],
    segLength: 1500, segMaxLines: 20, prevSegLength: 3000, prevSegCount: 2, nextSegCount: 1,
  });

  // 1) 导航页存在并可切换
  const nav = document.querySelector('#side-nav button[data-tab="workspace"]');
  check('侧栏有「GPT 工作区」入口', !!nav, nav && nav.textContent);
  nav.click();
  check('工作区页激活', await waitFor(() => $('tab-workspace').classList.contains('active'), 1000));
  check('端点控制卡位于工作区队列上方（先控后队）',
    !!$('ws-lane-a') && !!$('ws-queue') && (($('ws-lane-a').compareDocumentPosition($('ws-queue')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0), null);
  check('页面包含两张端点卡/队列/分段设置（无常驻任务日志空框）', !!( $('ws-lane-a') && $('ws-lane-b') && $('ws-start-a') && $('ws-start-b') && $('ws-pause-a') && $('ws-pause-b') && $('ws-current-a') && $('ws-current-b') && $('ws-queue') && $('ws-seglen') && $('ws-seglines') && $('ws-prevlen') && $('ws-worker2') && $('ws-prevcount') && $('ws-nextcount') && $('ws-log-modal') && !document.querySelector('.ws-job-log-box') && !$('ws-log-modal').classList.contains('open')), null);
  check('不再有「已停止站点 worker」勾选', !$('ws-confirm'), null);
  check('站点快照同步/镜像/自动导入/写回恢复等控件全部移除',
    !$('ws-mirror') && !$('ws-mirror-details') && !$('ws-mirror-fold') && !$('ws-autoimport')
    && !$('ws-sync') && !$('ws-sync-details') && !$('ws-fetch-new') && !$('ws-sync-done')
    && !$('ws-revive-tombstones'), null);
  check('页面明确说明站点快照同步已停用', $('tab-workspace').textContent.includes('快照同步已停用'), $('tab-workspace').textContent.slice(0, 200));
  check('端点 2 未配置时自己的开始按钮禁用', await waitFor(() => $('ws-start-b').disabled === true && $('ws-lane-b-state').textContent.includes('未配置'), 4000), [$('ws-start-b').disabled, $('ws-lane-b-state').textContent]);
  check('底部 3 个低频折叠区（原生新建/分段参数/运行锁）默认全部收起',
    ['ws-add-details', 'ws-cfg-details', 'ws-locks-details']
      .every((id) => !!$(id) && $(id).open === false), null);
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

  // 2) 队列来源只剩「加入 Daemon 队列」直投 / 控制台原生表单：用控制面种两条任务
  const seed = await postJson('/workspace/control', {
    action: 'add', tasks: [{ task: TASK, description: 'GUI 烟测' }, { task: TASK2, description: 'GUI 次任务' }], source: 'console',
  });
  check('控制面加入两条任务（origin=daemon、pending）', seed.status === 200 && seed.data.result && seed.data.result.added === 2, seed.data.result || seed.data);
  check('队列轮询渲染出任务', await waitFor(() => $('ws-queue').textContent.includes('GUI 烟测') && $('ws-queue').textContent.includes('GUI 次任务') && $('ws-queue').textContent.includes('pending'), 4000), $('ws-queue').textContent.slice(0, 120));
  check('队列行显示「daemon 原生」标签', await waitFor(() => $('ws-queue').textContent.includes('daemon 原生'), 3000), null);
  // 2b) 不分页：超过旧上限 100 行也一次性渲染；随后等轮询恢复真实队列
  const bulk = [];
  for (let i = 0; i < 120; i += 1) {
    bulk.push({ task: 'web/mock/bulk-' + i + '?level=all&startIndex=0&endIndex=1', description: 'Bulk ' + i, state: 'pending', sortIndex: i, origin: 'daemon', kind: 'web', progress: { finished: 0, total: 1, error: 0 } });
  }
  renderWsQueue({ queue: bulk });
  await sleep(300);
  const bulkRows = document.querySelectorAll('#ws-queue tr[data-ws-task]').length;
  check('超过 100 行也全部渲染（不分页）', bulkRows === 120, bulkRows);
  check('队列信息只显示条数、没有页码', $('ws-queue-info').textContent.includes('共 120 条') && !$('ws-queue-info').textContent.includes('页'), $('ws-queue-info').textContent);
  check('不再有上一页/下一页按钮', !$('ws-queue-prev') && !$('ws-queue-next'), null);
  await sleep(1800);
  check('轮询恢复真实队列', await waitFor(() => $('ws-queue').textContent.includes('GUI 烟测') && !$('ws-queue-info').textContent.includes('共 120 条'), 4000), $('ws-queue-info').textContent);
  const taskLink = document.querySelector('#ws-queue a[href*="/novel/mock/gui-ws"]');
  check('任务名是 n.novelia.cc 链接且新标签打开', !!taskLink && taskLink.target === '_blank' && taskLink.textContent.includes('GUI 烟测'), taskLink && taskLink.outerHTML);
  const ws = await fetch('/workspace').then((r) => r.json());
  check('加入队列不会自动开跑', ws.running === false, ws.running);
  check('运行控制显示写回已停用与爬虫状态', $('ws-ops-info').textContent.includes('已停用') && $('ws-crawler-info').textContent.includes('浏览器爬虫'), [$('ws-ops-info').textContent, $('ws-crawler-info').textContent]);
  check('设置页有账号自动续期与爬虫配置', !!$('auth-username') && !!$('auth-password') && !!$('auth-login') && !!$('crawler-path') && !!$('crawler-transport'), null);
  check('账号续期块在「站点与凭据」最上面', !!$('auth-block') && $('auth-block').compareDocumentPosition($('set-origin')) === Node.DOCUMENT_POSITION_FOLLOWING, null);

  // 2c) 控制台新建 daemon 原生任务（展开折叠区 → 提交 / 不写站点 / 筛选）
  if ($('ws-add-details') && !$('ws-add-details').open) $('ws-add-details').querySelector('summary').click();
  if ($('ws-locks-details') && !$('ws-locks-details').open) $('ws-locks-details').querySelector('summary').click();
  if ($('ws-cfg-details') && !$('ws-cfg-details').open) $('ws-cfg-details').querySelector('summary').click();
  const NATIVE = 'web/mock/gui-native?level=all&startIndex=0&endIndex=2';
  $('ws-add-tasks').value = NATIVE + ' | 控制台原生\nlocal/not-runnable';
  $('ws-add-desc').value = '';
  $('ws-add-top').checked = false;
  $('ws-add-submit').click();
  check('控制台表单加入原生任务后队列出现 daemon 原生标签', await waitFor(() => $('ws-queue').textContent.includes('控制台原生') && $('ws-queue').textContent.includes('daemon 原生'), 4000), $('ws-queue').textContent.slice(0, 160));
  check('表单结果行显示新增/跳过', await waitFor(() => /新增 1 \/ 已存在 0 \/ 跳过 1/.test($('ws-add-info').textContent), 2000), $('ws-add-info').textContent);
  const nativeRow = (await fetch('/workspace').then((r) => r.json())).queue.find((x) => x.task === NATIVE);
  check('原生任务 origin=daemon、pending', !!nativeRow && nativeRow.origin === 'daemon' && nativeRow.state === 'pending', nativeRow);
  check('运行锁面板初始空态', $('ws-locks').textContent.includes('没有运行中的书锁') && $('ws-locks-info').textContent.includes('没有书锁'), [$('ws-locks').textContent, $('ws-locks-info').textContent]);
  $('ws-clear-dead-locks').click();
  check('「清理死锁/过期锁」可点击并提示结果', await waitFor(() => $('toast').textContent.includes('已清理死锁/过期锁'), 2000), $('toast').textContent);
  $('ws-queue-filter').value = 'daemon';
  $('ws-queue-filter').dispatchEvent(new Event('change'));
  await sleep(600);
  const allDaemonCount = (await fetch('/workspace').then((r) => r.json())).queue.length;
  check('筛选「仅 Daemon 原生」显示全部本地任务（当前无站点行）', $('ws-queue-info').textContent.includes('共 ' + allDaemonCount + ' 条'), $('ws-queue-info').textContent);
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
  const topOk = await (async () => {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      const q = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
      if (q[0] === TOP1 && q[1] === TOP2) return true;
      await sleep(150);
    }
    return false;
  })();
  check('原生表单置顶后任务出现在队首', topOk, (await fetch('/workspace').then((r) => r.json())).queue.slice(0, 3).map((x) => x.task));
  $('ws-add-top').checked = false;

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

  // 4) 配置保存（含每段行数；autoImport 已无入口，保存时固定 false）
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
  check('配置里不再有自动导入站点任务', cfg.config.autoImport !== true, cfg.config.autoImport);

  // 4b) 筛选/已完成/失败视图（用注入状态渲染：真实队列里已无法产生 site 完成记录）
  {
    const baseWs = await fetch('/workspace').then((r) => r.json());
    const fakeState = {
      ...baseWs,
      queue: [
        { task: TASK, description: 'GUI 烟测', state: 'running', origin: 'site', kind: 'web', level: 'all', startIndex: 0, endIndex: 3, url: 'https://n.novelia.cc/novel/mock/gui-ws', progress: { finished: 1, total: 3, error: 0 } },
        { task: 'web/mock/gui-failed', description: 'GUI 记录', state: 'failed', origin: 'site', kind: 'web', level: 'all', startIndex: 0, endIndex: 2, url: 'https://n.novelia.cc/novel/mock/gui-failed', progress: { finished: 1, total: 3, error: 1 } },
        { task: 'web/mock/gui-done', description: 'GUI 完成', state: 'done', origin: 'site', kind: 'web', level: 'all', startIndex: 0, endIndex: 2, url: 'https://n.novelia.cc/novel/mock/gui-done', progress: { finished: 2, total: 2, error: 0 } },
      ],
    };
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      const u = new URL(rawUrl, location.origin);
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (method === 'GET' && u.pathname === '/workspace') {
        return new Response(JSON.stringify(fakeState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(input, init);
    };
    try {
      $('ws-queue-filter').value = 'all';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await wsRefresh();
      await sleep(200);
      $('ws-queue-filter').value = 'failed';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await sleep(200);
      check('筛选「失败」只显示失败行', $('ws-queue').textContent.includes('GUI 记录') && !$('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 120));
      $('ws-queue-filter').value = 'done';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await sleep(200);
      check('筛选「已完成」只显示完成行、不显示 pending', $('ws-queue').textContent.includes('GUI 完成') && !$('ws-queue').textContent.includes('GUI 烟测'), $('ws-queue').textContent.slice(0, 80));
      check('队列信息显示条数、无页码', /\d+ 条/.test($('ws-queue-info').textContent) && !$('ws-queue-info').textContent.includes('页'), $('ws-queue-info').textContent);
      $('ws-queue-filter').value = 'ignored';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await sleep(200);
      check('筛选「不可执行」在无 ignored 行时显示空态', $('ws-queue').textContent.includes('当前筛选下没有任务'), $('ws-queue').textContent.slice(0, 80));
      // 本地书架条目（不来自站点）不生成链接
      fakeState.queue = [{ task: 'local/v1', description: '本地卷', state: 'pending', origin: 'site', kind: 'local', progress: { finished: 0, total: 1 } }];
      $('ws-queue-filter').value = 'all';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await wsRefresh();
      await sleep(200);
      check('本地任务不生成链接', !document.querySelector('#ws-queue a'), $('ws-queue').innerHTML.slice(0, 160));
    } finally {
      window.fetch = origFetch;
      $('ws-queue-filter').value = 'all';
      $('ws-queue-filter').dispatchEvent(new Event('change'));
      await wsRefresh();
      await sleep(300);
    }
  }

  // 5) 队列操作：↑/↓/置顶/置底/日志/删除（只动本地队列，不再有站点写回）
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
    await waitFor(() => $('ws-log-modal').classList.contains('open') && $('ws-log-modal-title').textContent.includes('GUI 烟测') && $('ws-log-modal-meta').textContent.includes(TASK) && ($('ws-job-log').textContent.includes('暂无日志') || $('ws-job-log').textContent.includes('加入队列')), 1500),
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
  check('写回状态行始终说明已停用', $('ws-ops-info').textContent.includes('已停用'), $('ws-ops-info').textContent);
  // 5b) ↑/↓ 真的改变顺序（不是「没做」）
  const orderBefore = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
  const upBtns = Array.from(document.querySelectorAll('#ws-queue button[data-ws-act="move-up"]'));
  const upBtn = upBtns.length > 1 ? upBtns[upBtns.length - 1] : upBtns[0];
  if (upBtn) upBtn.click();
  await sleep(900);
  const orderAfter = (await fetch('/workspace').then((r) => r.json())).queue.map((x) => x.task);
  check('「↑」改变队列顺序', JSON.stringify(orderBefore) !== JSON.stringify(orderAfter), [orderBefore.join(','), orderAfter.join(',')]);
  // 5b1) ↑/↓ 以当前筛选下可见的行为单位（隐藏的 done 行不再吃掉一步）
  const mvAll = [
    { task: 'A', state: 'done' }, { task: 'B', state: 'pending' },
    { task: 'C', state: 'done' }, { task: 'D', state: 'pending' },
  ];
  const mvVisible = [{ task: 'B', state: 'pending' }, { task: 'D', state: 'pending' }];
  const mvUp = wsMoveOrder(mvAll, mvVisible, 'D', 'up');
  check('「↑」按可见行跨过隐藏的 done 行', !!mvUp.tasks && mvUp.tasks.join(',') === 'A,D,B,C', mvUp.tasks ? mvUp.tasks.join(',') : mvUp.error);
  const mvDown = wsMoveOrder(mvAll, mvVisible, 'B', 'down');
  check('「↓」按可见行跨过隐藏的 done 行', !!mvDown.tasks && mvDown.tasks.join(',') === 'A,C,D,B', mvDown.tasks ? mvDown.tasks.join(',') : mvDown.error);
  const mvTop = wsMoveOrder([{ task: 'B', state: 'pending' }], [{ task: 'B', state: 'pending' }], 'B', 'up');
  check('「↑」在可见列表最前面时给出提示', !mvTop.tasks && mvTop.error === '已经在最前面', mvTop.error);
  const mvBottom = wsMoveOrder([{ task: 'B', state: 'pending' }], [{ task: 'B', state: 'pending' }], 'B', 'down');
  check('「↓」在可见列表最后面时给出提示', !mvBottom.tasks && mvBottom.error === '已经在最后面', mvBottom.error);
  const mvRun = wsMoveOrder(
    [{ task: 'R', state: 'running' }, { task: 'B', state: 'pending' }],
    [{ task: 'R', state: 'running' }, { task: 'B', state: 'pending' }],
    'B', 'up');
  check('「↑」不能越过运行中的行', !mvRun.tasks && /运行/.test(mvRun.error), mvRun.error);
  // 5b2) 拖拽排序（合成 drag 事件：把手柄拖到下一行）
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
  for (let i = 0; i < 20; i += 1) {
    const delBtn = document.querySelector('#ws-queue button[data-ws-act="delete"]');
    if (!delBtn) break;
    delBtn.click();
    await sleep(700);
  }
  check('删除后队列清空', await waitFor(() => $('ws-queue').textContent.includes('队列为空'), 4000), $('ws-queue').textContent.slice(0, 80));
  $('ws-start-a').click();
  check('端点 1 可独立启动（空队列立即回到空闲）', await waitFor(() => $('toast').textContent.includes('端点 1 已开始'), 2000), $('toast').textContent);

  // 6) 端点池只在设置页：卡片有测试与统计；工作区页下拉跟着走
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
    return !!ch && poolBox.querySelectorAll('.lgm-cat').length === 7 &&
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
  check('端点池没有「从站点导入翻译器」入口', !$('pool-import-workers') && !$('tab-settings').textContent.includes('从站点导入翻译器'), null);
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
  // 6b) 端点 2：与端点 1 各跑一个任务；启用时并发上限自动 1→2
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

  // 6c) 拖拽防重绘 / 批量清空 confirm vs 单行无 confirm / 「跑完即停」双向切换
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

    // 6d) 日志浮层详情展开/按章折叠/筛选/Esc关闭 & 端点卡实时日志放大与浮层联动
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
      // 下面手工渲染假状态：停轮询 + 接管 /workspace 的 fetch，避免「已经发出、尚未返回」的刷新
      // 在断言中途把 WS 覆盖成真实空队列（日志区随端点卡重绘消失）。
      const richFetch = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
        const u = new URL(rawUrl, location.origin);
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'GET' && u.pathname === '/workspace') {
          return new Response(JSON.stringify(sRich), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return richFetch(input, init);
      };
      WS = sRich;
      wsStopPolling();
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
      window.fetch = richFetch;
      await wsRefresh();
      wsStartPolling();
    }
  }

  // 7) 清理：先经控制面清空本地队列（不再 ack 站点写回），再还原配置与端点池
  await postJson('/workspace/control', { action: 'clear-queue' });
  await postJson('/workspace/control', { action: 'clear-records' });
  await postJson('/workspace/config', { workerId: '', secondaryWorkerId: '', segLength: 1500, segMaxLines: 20, prevSegLength: 3000, prevSegCount: 2, nextSegCount: 1 });
  // 旧版页面仍可能推快照/请求同步：路由应答 disabled，且绝不再入队
  const legacyReq = await postJson('/workspace/request', { mode: 'additive' });
  const legacySnap = await postJson('/workspace/snapshot', {
    origin: 'https://n.novelia.cc', readable: true,
    jobs: [{ task: 'web/mock/legacy-after-disable?level=all', description: '旧版推送', createAt: 99, progress: {} }],
  });
  check('旧版 /workspace/request 与 /workspace/snapshot 应答 disabled', legacyReq.data.disabled === true && legacySnap.data.disabled === true, [legacyReq.data, legacySnap.data]);
  const pingCleared = await fetch('/ping').then((r) => r.json());
  check('/ping 不再请求站点推快照/写回', pingCleared.pendingWorkspace === false && pingCleared.pendingWorkspaceOps === 0, pingCleared);
  await postJson('/settings', { workers: [], workerOff: {} });
  const cleared = await fetch('/settings').then((r) => r.json());
  check('清空端点池后翻译/Agent 选择为空', !cleared.settings.selection.translate && !cleared.settings.selection.agent, JSON.stringify(cleared.settings.selection));
  const wsCleared = await fetch('/workspace').then((r) => r.json());
  check('清理后本地队列为空（旧版快照也没能入队）', wsCleared.queue.length === 0, wsCleared.queue.map((x) => x.task));
  out.notes.push('cleanup: 测试任务/记录已删除、配置已还原、端点池与选择已清空（站点同步路由对旧版仍返回 disabled）');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
