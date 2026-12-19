// 控制台阶段 5 打磨检查：toast 5s / 重试日志分组 / waitingLock / 脏标 / 端口校验 / 状态页 / 窄屏会话元素，
// 外加评审回归：日志满 1000 条不冻结、试译结果按 task+章归属、送审失败保留草稿
// 前置：node daemon/index.mjs serve --port <p> --db <临时库>；CDP_PORT=<chrome> node tools/.run-suite.mjs tools/.e2e-console-polish.js "http://127.0.0.1:<p>/ui"
const out = { checks: [], errors: [] };
const check = (label, ok, extra) => out.checks.push({ ok: !!ok, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const tab = (name) => { const b = document.querySelector('#side-nav button[data-tab="' + name + '"]'); if (b) b.click(); };
try {
  // 1) 错误 toast 5 秒
  toast('p5-err', true);
  await sleep(2700);
  check('错误 toast 2.7s 后仍可见', $('toast').classList.contains('show') && $('toast').classList.contains('bad'));
  toast('ok-msg');
  check('普通 toast 不带 bad', !$('toast').classList.contains('bad'));

  // 2) renderWsLogEntries 重试分组
  const t0 = 1700000000000;
  const logs = [
    { at: t0, level: 'info', scope: 'plan', msg: '计划' },
    { at: t0 + 1, level: 'info', scope: 'chapter', msg: 'c1 ok', chapterIndex: 1, chapterTotal: 2, chapter: 'A' },
    { at: t0 + 2, level: 'error', scope: 'chapter', msg: 'c2 fail', chapterIndex: 2, chapterTotal: 2, chapter: 'B' },
    { at: t0 + 3, level: 'info', scope: 'plan', msg: '重试计划' },
    { at: t0 + 4, level: 'info', scope: 'chapter', msg: 'c2 ok', chapterIndex: 2, chapterTotal: 2, chapter: 'B' },
  ];
  const r = renderWsLogEntries(logs, { containerKey: 'p5t', filter: 'all', view: 'chapter' });
  check('重试 plan 产生「重试准备 #2」分组', /重试准备 #2/.test(r.html), r.chapterKeys);
  check('重试 plan 不并入「运行收尾」', !/运行收尾/.test(r.html));

  // 3) waitingLock 泳道卡
  tab('workspace');
  await sleep(300);
  const s = { lanes: [{ index: 0, configured: true, running: true, waitingLock: true, currentTask: 'x', workerId: 'w' }, { index: 1, configured: false }], queue: [{ task: 'x', logs: [], logCount: 0 }] };
  renderWsLaneCard(s, 0);
  const lanes = $('tab-workspace');
  check('waitingLock 泳道显示「等待书锁释放」', /等待书锁释放/.test(lanes.textContent));
  check('waitingLock 泳道含 .ws-lock-wait 与 jump-locks 按钮', !!lanes.querySelector('.ws-lock-wait') && !!lanes.querySelector('button[data-ws-act="jump-locks"]'));
  const jump = lanes.querySelector('button[data-ws-act="jump-locks"]');
  if (jump) jump.click();
  await sleep(200);
  const ld = $('ws-locks-details');
  check('点击「查看运行锁」展开 #ws-locks-details', !!ld && ld.open);

  // 4) WS_CFG_DIRTY
  const seg = $('ws-seglen');
  check('#ws-seglen 存在', !!seg);
  if (seg) {
    const orig = seg.value;
    seg.value = String((Number(orig) || 1500) + 100);
    seg.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(100);
    check('编辑后 WS_CFG_DIRTY = true', WS_CFG_DIRTY === true);
    check('workspace 侧栏出现 .nav-dirty.show', !!document.querySelector('#side-nav button[data-tab="workspace"] .nav-dirty.show'));
    check('#ws-cfg-summary 含「未保存」', /未保存/.test(($('ws-cfg-summary') || {}).textContent || ''));
    check('hasUnsavedChanges() 为 true（beforeunload 守卫）', hasUnsavedChanges() === true);
    WS_CFG_DIRTY = false; seg.value = orig; updateSideDirtyBadges();
    check('清除后 .nav-dirty 消失', !document.querySelector('#side-nav button[data-tab="workspace"] .nav-dirty.show'));
  }

  // 5) 预设脏标
  setPresetDirty(true);
  check('#preset-dirty-badge 可见', $('preset-dirty-badge') && $('preset-dirty-badge').style.display !== 'none');
  check('rules 侧栏 *', !!document.querySelector('#side-nav button[data-tab="rules"] .nav-dirty.show'));
  setPresetDirty(false);
  check('取消后 hasUnsavedChanges() 为 false', hasUnsavedChanges() === false);

  // 6) 提示词三类脏标独立
  MEMORY_DIRTY = true; syncPromptsDirty();
  check('MEMORY_DIRTY → PROMPTS_DIRTY 同步且不影响 PROMPT_TPL_DIRTY', PROMPTS_DIRTY === true && PROMPT_TPL_DIRTY === false);
  MEMORY_DIRTY = false; syncPromptsDirty();
  check('清除后 PROMPTS_DIRTY=false', PROMPTS_DIRTY === false);

  // 7) 审核徽标 99+
  rvUpdateBadge({ pending: 120 });
  check('审校徽标 99+', $('review-badge').textContent === '99+', $('review-badge').textContent);
  rvUpdateBadge({ pending: 0 });

  // 8) 端口校验：#conn-port=70000 不发 POST
  tab('settings');
  await sleep(300);
  const port = $('conn-port');
  check('#conn-port 存在', !!port);
  if (port && $('conn-save')) {
    const realFetch = window.fetch;
    let posted = 0;
    window.fetch = function (u, init) { if (init && init.method === 'POST' && /\/settings/.test(String(u))) posted += 1; return realFetch.apply(this, arguments); };
    const orig = port.value;
    port.value = '70000';
    $('conn-save').click();
    await sleep(400);
    window.fetch = realFetch;
    check('非法端口不发 POST /settings 且弹错误 toast', posted === 0 && $('toast').classList.contains('bad'), { posted, toast: $('toast').textContent });
    port.value = orig;
  }

  // 9) 作业页：空书库禁用开始
  tab('jobs');
  await sleep(200);
  const savedBooks = STATE.books;
  STATE.books = [];
  renderJobs({ queue: [], runs: [], books: [] });
  await sleep(200);
  check('书库为空时 #job-run 禁用', $('job-run') && $('job-run').disabled === true, $('job-run') && $('job-run').disabled);
  STATE.books = savedBooks;

  // 10) 状态页刷新控件
  tab('status');
  await sleep(300);
  check('状态页有 #status-refresh / #status-autorefresh / #status-updated-at', !!$('status-refresh') && !!$('status-autorefresh') && !!$('status-updated-at'));
  if ($('status-refresh')) {
    $('status-refresh').click();
    await sleep(800);
    check('点击刷新后 #status-updated-at 有时间', ($('status-updated-at').textContent || '').trim().length > 0, $('status-updated-at').textContent);
  }

  // 11) Agent 移动端元素
  tab('agent');
  await sleep(300);
  check('存在 #agent-sess-mobile / #agent-book-badge', !!$('agent-sess-mobile') && !!$('agent-book-badge'));
  check('桌面宽度下 #agent-sess-mobile 隐藏', getComputedStyle($('agent-sess-mobile')).display === 'none');

  // 12) 回归：任务日志满 1000 条后，浮层不冻结在旧内容
  tab('workspace');
  await sleep(300);
  const mkLog = (i) => ({ at: 1800000000000 + i, level: 'info', scope: 'run', msg: 'L' + i });
  const fullA = Array.from({ length: 1000 }, (_, i) => mkLog(i + 1));           // 1..1000
  const fullB = Array.from({ length: 1000 }, (_, i) => mkLog(i + 2));           // 2..1001（新增 1 条、挤掉最旧 1 条）
  const rowA = { task: 'ws-freeze', state: 'running', description: 'freeze', progress: {}, logCount: 1000, logs: fullA.slice(-120) };
  const rowB = { task: 'ws-freeze', state: 'running', description: 'freeze', progress: {}, logCount: 1000, logs: fullB.slice(-120) };
  const savedWs = WS;
  let mockWsState = { lanes: (savedWs && savedWs.lanes) || [], queue: [rowA] };
  const realFetch2 = window.fetch;
  let logFetches = 0;
  window.fetch = function (u, init) {
    const s = String(u);
    if (s.indexOf('/workspace/logs') >= 0) {
      logFetches += 1;
      return Promise.resolve(new Response(JSON.stringify({ ok: true, task: 'ws-freeze', logCount: 1000, logs: fullA }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    if (/\/workspace(\?|$)/.test(s) && (!init || !init.method || init.method === 'GET')) {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, state: mockWsState }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    return realFetch2.apply(this, arguments);
  };
  try {
    WS = mockWsState;
    WS_MODAL_FULL_LOGS.clear(); WS_MODAL_FULL_PENDING.clear();
    WS_LOG_TASK = 'ws-freeze';
    renderWsJobLog(WS, { force: true });
    await sleep(300);
    check('首次打开会拉取一次全量日志', logFetches === 1, logFetches);
    check('浮层显示最新一条 L1000', /L1000/.test($('ws-job-log').textContent), $('ws-job-log').textContent.slice(-60));
    // 之后后端又写了一条：logCount 仍是 1000（上限），但末条变了
    mockWsState = { lanes: mockWsState.lanes, queue: [rowB] };
    WS = mockWsState;
    renderWsJobLog(WS, {});
    await sleep(100);
    check('logCount 不变但末条变了：浮层立即出现新日志 L1001', /L1001/.test($('ws-job-log').textContent), $('ws-job-log').textContent.slice(-60));
    check('3 秒节流内不重复拉全量', logFetches === 1, logFetches);
  } finally {
    window.fetch = realFetch2;
    WS = savedWs;
    WS_LOG_TASK = '';
    renderWsJobLog(savedWs || { queue: [] }, { force: true });
    WS_MODAL_FULL_LOGS.clear();
  }

  // 13) 回归：送审失败后重绘保留用户输入的草稿
  WS_PREVIEW.open = true;
  WS_PREVIEW.loadingChapters = false;
  WS_PREVIEW.loadingChapter = false;
  WS_PREVIEW.error = '';
  WS_PREVIEW.tab = 'site';
  WS_PREVIEW.task = 'web/mock/draft-case?level=all&startIndex=0&endIndex=1';
  WS_PREVIEW.bookKey = 'web:mock/draft-case';
  WS_PREVIEW.chapterId = 'c1';
  WS_PREVIEW.volumeId = '';
  WS_PREVIEW.data = { site: { paragraphJp: ['原文1', '原文2'], paragraphZh: ['旧译1', '旧译2'], translatedCount: 2 }, pendingEdits: [] };
  WS_PREVIEW.editingLine = 2;
  WS_PREVIEW.editDraft = { line: 2, text: '我刚改的译文', note: '我的说明' };
  const pbody = $('ws-preview-body');
  check('预览弹窗 DOM 存在', !!pbody);
  if (pbody) {
    wsRenderPreviewBody();
    check('送审失败重绘：textarea 保留草稿译文', ($('ws-preview-edit-text') || {}).value === '我刚改的译文', ($('ws-preview-edit-text') || {}).value);
    check('送审失败重绘：说明输入框保留草稿', ($('ws-preview-edit-note') || {}).value === '我的说明', ($('ws-preview-edit-note') || {}).value);
    WS_PREVIEW.editDraft = { line: 1, text: '别的行', note: '' };
    wsRenderPreviewBody();
    check('草稿属于别的行时不串到当前编辑行', ($('ws-preview-edit-text') || {}).value === '旧译2', ($('ws-preview-edit-text') || {}).value);
  }

  // 14) 回归：试译途中切换另一本书（同 chapterId），旧书试译结果不串写
  const realFetch3 = window.fetch;
  let resolveDry = null;
  window.fetch = function (u, init) {
    if (String(u).indexOf('/workspace/chapter-dryrun') >= 0) {
      return new Promise((res) => { resolveDry = res; });
    }
    return realFetch3.apply(this, arguments);
  };
  try {
    WS_PREVIEW.open = true;
    WS_PREVIEW.tab = 'dryrun';
    WS_PREVIEW.task = 'web/mock/book-a?level=all&startIndex=0&endIndex=1';
    WS_PREVIEW.bookKey = 'web:mock/book-a';
    WS_PREVIEW.chapterId = '1';
    WS_PREVIEW.volumeId = '';
    WS_PREVIEW.dryRun = null;
    WS_PREVIEW.dryError = '';
    WS_PREVIEW.dryRunning = false;
    const p = wsRunPreviewDryRun();
    await sleep(50);
    // 试译在途时切到另一本书（同样 chapterId='1'）
    WS_PREVIEW.task = 'web/mock/book-b?level=all&startIndex=0&endIndex=1';
    WS_PREVIEW.bookKey = 'web:mock/book-b';
    if (resolveDry) {
      resolveDry(new Response(JSON.stringify({
        ok: true, bookKey: 'web:mock/book-a', chapterId: '1', volumeId: '',
        testedSegments: 1, totalSegments: 1, requests: 1, ms: 10, mode: 'sakura',
        segments: [{ index: 1, ms: 10, jp: ['a'], oldZh: ['b'], newZh: ['旧书试译不应串入'] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    await p;
    check('切换书籍后旧书试译结果被丢弃（WS_PREVIEW.dryRun 为空）', WS_PREVIEW.dryRun === null, WS_PREVIEW.dryRun);
    check('预览区不出现旧书试译内容', !/旧书试译不应串入/.test(($('ws-preview-body') || {}).textContent || ''));
    // 即便手动挂上旧 bookKey 结果，渲染层也会按 bookKey 拦截
    WS_PREVIEW.dryRun = { bookKey: 'web:mock/book-a', chapterId: '1', volumeId: '', testedSegments: 1, totalSegments: 1, segments: [{ index: 1, ms: 1, jp: ['a'], oldZh: ['b'], newZh: ['旧书渲染拦截'] }] };
    wsRenderPreviewBody();
    check('渲染层按 bookKey 拦截不同书同章试译结果', !/旧书渲染拦截/.test(($('ws-preview-body') || {}).textContent || ''));
  } finally {
    window.fetch = realFetch3;
    WS_PREVIEW.open = false; WS_PREVIEW.editingLine = 0; WS_PREVIEW.editDraft = null; WS_PREVIEW.data = null; WS_PREVIEW.dryRun = null;
  }
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
}
return JSON.stringify(out, null, 1);
