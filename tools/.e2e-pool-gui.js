// tools/.e2e-pool-gui.js —— 控制台「设置 · 端点与模型」LinguaGacha 风格分组胶囊 + Magpie 接入 GUI E2E
// 前置：PORT=8790 node mock-llm/server.mjs && node daemon/index.mjs serve --port 7371 --db daemon/.ws-gui-test.db
// 跑法：CDP_PORT=9335 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9335 node tools/cdp.mjs evalf tools/.e2e-pool-gui.js
// 覆盖：5 分组卡片、批量添加、未保存直测、/models 远程选择器、preserveEndpoint、默认档思考参数、生成副本、Magpie 探测批量导入、跨子标签脏保护
const out = { checks: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const origConfirm = window.confirm;
const openEdit = async (id) => {
  const ch = document.querySelector('#pool-list .lgm-chip[data-id="' + id + '"] .lgm-chip-btn');
  if (!ch) throw new Error('missing chip ' + id);
  ch.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await waitFor(() => $('pool-edit-modal').classList.contains('open'), 1500);
};
try {
  // 清场确保从空池起步（不污染既有配置以外状态）
  await fetch('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workers: [], workerOff: {}, magpie: { endpoint: 'http://127.0.0.1:3425/v1', key: 'magpie', protocol: '' } }) });
  if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
  await sleep(400);

  document.querySelector('#side-nav button[data-tab="settings"]').click();
  await sleep(1200);
  check('切到设置页', await waitFor(() => $('tab-settings').classList.contains('active'), 1000));
  const subtabs = Array.from(document.querySelectorAll('#settings-subtabs .settings-tab[data-stab]'));
  const sitePanel = document.querySelector('#tab-settings .settings-panel[data-spanel="site"]');
  const poolPanel = document.querySelector('#tab-settings .settings-panel[data-spanel="pool"]');
  check('设置页有 4 个子标签且默认激活「站点与网络」（爬虫默认折叠）',
    subtabs.map((b) => b.dataset.stab).join(',') === 'site,pool,behavior,service' &&
    !!sitePanel && sitePanel.classList.contains('active') &&
    !!poolPanel && !poolPanel.classList.contains('active') &&
    !!$('crawler-details') && $('crawler-details').open === false,
    subtabs.map((b) => b.dataset.stab));

  const poolTabBtn = document.querySelector('#settings-subtabs .settings-tab[data-stab="pool"]');
  if (poolTabBtn) poolTabBtn.click();
  check('点「端点与模型」子标签切换到端点池面板',
    await waitFor(() => !!poolTabBtn && poolTabBtn.classList.contains('active') && !!poolPanel && poolPanel.classList.contains('active'), 1000));
  check('批量添加默认折叠、自动测试默认关闭',
    !!$('pool-bulk-details') && $('pool-bulk-details').open === false &&
    !!$('bulk-autotest') && $('bulk-autotest').checked === false,
    { open: $('pool-bulk-details') && $('pool-bulk-details').open, autoTest: $('bulk-autotest') && $('bulk-autotest').checked });
  if ($('pool-bulk-details') && !$('pool-bulk-details').open) {
    $('pool-bulk-details').querySelector('summary').click();
    await sleep(100);
  }
  check('点击展开批量添加面板', !!$('pool-bulk-details') && $('pool-bulk-details').open === true);
  check('新分组胶囊容器与接入 Magpie 按钮存在，旧的两个池已消失',
    !!$('pool-list') && !!$('pool-magpie-open') && !$('pool-tl') && !$('pool-ag') && !$('ag-clear'), null);
  check('7 个协议分组卡片（内置预设 / Magpie / OpenAI / Responses / Anthropic / Gemini / ACP）齐全',
    Array.from(document.querySelectorAll('#pool-list .lgm-cat')).map((c) => c.dataset.cat).join(',') === 'preset,magpie,openai,responses,anthropic,gemini,acp',
    Array.from(document.querySelectorAll('#pool-list .lgm-cat')).map((c) => c.dataset.cat));
  check('翻译/Agent 两个端点下拉存在', !!$('llm-worker') && !!$('ag-worker'), [$('llm-worker') && $('llm-worker').options.length, $('ag-worker') && $('ag-worker').options.length]);

  const prof = $('bulk-profile');
  check('接口格式下拉有 8 档', prof && prof.options.length >= 8, prof && Array.from(prof.options).map((o) => o.value));
  check('选 anthropic 时批量端点自动填 DeepSeek 的 /anthropic', (() => {
    prof.value = 'anthropic'; prof.dispatchEvent(new Event('change'));
    return $('bulk-endpoint').value === 'https://api.deepseek.com/anthropic';
  })(), $('bulk-endpoint').value);

  $('bulk-models').value = 'm-a\nm-b';
  $('bulk-keys').value = 'sk-one\nsk-two';
  $('pool-bulk-add').click();
  await sleep(300);
  const chips = () => Array.from(document.querySelectorAll('#pool-list .lgm-chip'));
  check('批量生成 2×2=4 个胶囊（位于 Anthropic 分组）',
    chips().length === 4 && document.querySelectorAll('#pool-list .lgm-cat[data-cat="anthropic"] .lgm-chip').length === 4,
    chips().length);
  check('胶囊名称跟模型名且带重名后缀',
    chips().some((c) => c.dataset.id === 'm-a') &&
    chips().some((c) => c.dataset.id === 'm-b') &&
    chips().some((c) => c.dataset.id === 'm-a (2)'),
    chips().map((c) => c.dataset.id));

  const first = document.querySelector('#pool-list .lgm-chip[data-id="m-a"]');
  check('批量生成胶囊未保存：unsaved=1、脏态徽标与放弃按钮可见、DOM 不漏明文 key',
    first && first.dataset.unsaved === '1' &&
    !$('pool-list').textContent.includes('sk-one') &&
    $('pool-dirty-badge').style.display !== 'none' && $('pool-discard').style.display !== 'none',
    { unsaved: first && first.dataset.unsaved });

  // 未保存空模型打开基础设置弹窗直测 + 远程 /models 选择器，测完取消以免影响后续 4 卡保存断言
  $('pool-add').click();
  await sleep(150);
  check('点「＋ 新增模型」弹出基础设置弹窗', $('pool-edit-modal').classList.contains('open'));
  $('pe-profile').value = '';
  $('pe-profile').dispatchEvent(new Event('change', { bubbles: true }));
  $('pe-endpoint').value = 'http://127.0.0.1:8790/v1?models=pick-a,pick-b';
  $('pe-endpoint').dispatchEvent(new Event('input', { bubbles: true }));
  check('端点 URL 预览正确拼接 /chat/completions 并保留查询串',
    $('pe-req-url').textContent.includes('http://127.0.0.1:8790/v1/chat/completions?models=pick-a,pick-b'),
    $('pe-req-url').textContent);

  $('pe-fetch-models').click();
  await sleep(500);
  check('点「获取模型…」弹出远端模型选择器并列出 /models 结果',
    $('pool-models-modal').classList.contains('open') &&
    Array.from(document.querySelectorAll('#pm-list .lgm-selector-item')).map((b) => b.textContent).join(',') === 'pick-a,pick-b',
    Array.from(document.querySelectorAll('#pm-list .lgm-selector-item')).map((b) => b.textContent));
  const pickB = Array.from(document.querySelectorAll('#pm-list .lgm-selector-item')).find((b) => b.textContent === 'pick-b');
  if (pickB) pickB.click();
  $('pm-confirm').click();
  await sleep(100);
  check('确认选中模型后回填 #pe-model 与显示名', $('pe-model').value === 'pick-b' && $('pe-id').value === 'pick-b', [$('pe-model').value, $('pe-id').value]);

  $('pe-endpoint').value = 'http://127.0.0.1:8790/v1';
  $('pe-model').value = 'mock-glossary-1';
  $('pe-key').value = 'sk-unsaved-test';
  $('pe-test').click();
  check('未保存弹窗点「测试连通性」直发成功（不报 404）', await waitFor(() => $('pe-test-out').textContent.includes('通过'), 8000), $('pe-test-out').textContent);
  $('pe-cancel').click();
  await sleep(100);

  // 打开 m-a 验证控件、preserveEndpoint、concurrency，并将 m-a 转入 Responses 分组
  await openEdit('m-a');
  check('基础设置弹窗字段齐全',
    !!$('pe-id') && !!$('pe-profile') && !!$('pe-endpoint') && !!$('pe-preserve') && !!$('pe-model') && !!$('pe-key') && !!$('pe-conc') && !!$('pe-on'),
    null);
  $('pe-preserve').checked = true;
  const epBefore = $('pe-endpoint').value;
  $('pe-profile').value = 'openai-responses';
  $('pe-profile').dispatchEvent(new Event('change'));
  check('端点已手工指定 → preserveEndpoint 勾上，切格式不改端点', $('pe-endpoint').value === epBefore, [$('pe-endpoint').value, epBefore]);
  $('pe-conc').value = '6';
  $('pe-apply').click();
  await sleep(150);
  check('m-a 切到 Responses 后自动落入「OpenAI Responses」分组卡片',
    !!document.querySelector('#pool-list .lgm-cat[data-cat="responses"] .lgm-chip[data-id="m-a"]'),
    null);

  await openEdit('m-a (2)');
  $('pe-preserve').checked = false;
  $('pe-profile').value = 'gemini';
  $('pe-profile').dispatchEvent(new Event('change'));
  check('取消 preserveEndpoint 后切格式会重写端点，并落入 Gemini 分组',
    $('pe-endpoint').value === 'https://generativelanguage.googleapis.com/v1beta/openai',
    $('pe-endpoint').value);
  $('pe-apply').click();
  await sleep(150);

  $('pool-save').click();
  await sleep(1200);
  check('保存 toast', await waitFor(() => $('toast').textContent.includes('已保存并生效'), 3000), $('toast').textContent);
  const s = await fetch('/settings').then((r) => r.json());
  const byId = Object.fromEntries(s.settings.workers.map((w) => [w.id, w]));
  check('落库 4 个端点', s.settings.workers.length === 4, s.settings.workers.length);
  check('端点不再带 role 字段', Object.values(byId).every((w) => !('role' in w)), Object.keys(byId['m-a'] || {}));
  check('接口格式/并发保存下来', byId['m-a'].profile.id === 'openai-responses' && byId['m-a'].concurrency === 6, [byId['m-a'].profile.id, byId['m-a'].concurrency]);
  check('明文 key 不回显', Object.values(byId).every((w) => !w.key.includes('sk-one') && !w.key.includes('sk-two')), Object.values(byId).map((w) => w.key));
  check('凭据摘要显示端点启用/停用计数', $('cred').textContent.includes('端点池 4 个（启用 4）'), $('cred').textContent);

  // 翻译/Agent 各选一个端点并保存
  await waitFor(() => $('llm-worker').options.length >= 4 && $('ag-worker').options.length >= 4, 3000);
  check('两个下拉都列出 4 个启用端点', $('llm-worker').options.length === 4 && $('ag-worker').options.length === 4,
    [$('llm-worker').options.length, $('ag-worker').options.length]);
  $('llm-worker').value = 'm-b';
  $('ag-worker').value = 'm-a';
  $('settings-save').click();
  await sleep(600);
  $('ag-llm-save').click();
  await sleep(1200);
  const sSel = await fetch('/settings').then((r) => r.json());
  check('翻译/Agent 选择落库', sSel.settings.selection.translate === 'm-b' && sSel.settings.selection.agent === 'm-a',
    JSON.stringify(sSel.settings.selection));

  // 快捷分配：胶囊菜单「设为翻译端点 / 设为 Agent 端点」与基础设置弹窗快捷按钮
  const openChipMenuOn = async (id) => {
    const chBtn = document.querySelector('#pool-list .lgm-chip[data-id="' + id + '"] .lgm-chip-btn');
    if (!chBtn) throw new Error('missing chip ' + id);
    chBtn.click();
    await waitFor(() => $('pool-chip-menu').classList.contains('open'), 1500);
    return {
      tr: Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /设为翻译端点/.test(b.textContent)),
      ag: Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /设为 Agent 端点/.test(b.textContent)),
      z1: Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /设为翻译区1/.test(b.textContent)),
      z2: Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /设为翻译区2/.test(b.textContent)),
    };
  };
  let mMenu = await openChipMenuOn('m-a');
  check('胶囊菜单含「设为翻译端点/设为 Agent 端点」且当前项禁用',
    !!mMenu.tr && !mMenu.tr.disabled && !!mMenu.ag && mMenu.ag.disabled && /当前/.test(mMenu.ag.textContent),
    [mMenu.tr && mMenu.tr.disabled, mMenu.ag && mMenu.ag.disabled, mMenu.ag && mMenu.ag.textContent]);
  mMenu.tr.click();
  await waitFor(async () => {
    const r = await fetch('/settings').then((x) => x.json());
    return r.settings.selection.translate === 'm-a';
  }, 3000);
  await sleep(250);
  check('点胶囊菜单「设为翻译端点」后落库并同步下拉与胶囊徽标',
    $('llm-worker').value === 'm-a' &&
    document.querySelector('#pool-list .lgm-chip[data-id="m-a"]').textContent.includes('翻译 + Agent'),
    [$('llm-worker').value, document.querySelector('#pool-list .lgm-chip[data-id="m-a"]').textContent]);
  mMenu = await openChipMenuOn('m-a');
  check('重开 m-a 胶囊菜单两个角色均标当前并禁用',
    !!mMenu.tr && mMenu.tr.disabled && !!mMenu.ag && mMenu.ag.disabled,
    [mMenu.tr && mMenu.tr.disabled, mMenu.ag && mMenu.ag.disabled]);
  document.body.click();
  await sleep(100);

  // 快捷分配：胶囊菜单「设为翻译区1 / 设为翻译区2」写入 GPT 工作区两条 lane
  const wsBeforeLane = await fetch('/workspace').then((r) => r.json());
  const sBeforeLane = await fetch('/settings').then((r) => r.json());
  const maxBeforeLane = sBeforeLane.settings.llm && sBeforeLane.settings.llm.maxInFlight;
  let zMenu = await openChipMenuOn('m-b');
  check('胶囊菜单含「设为翻译区1 / 设为翻译区2」且未占用的通道可点',
    !!zMenu.z1 && !zMenu.z1.disabled && !!zMenu.z2 && !zMenu.z2.disabled,
    [zMenu.z1 && zMenu.z1.disabled, zMenu.z2 && zMenu.z2.disabled]);
  zMenu.z1.click();
  let lane1Ok = false;
  for (let i = 0; i < 25; i += 1) {
    const w = await fetch('/workspace').then((r) => r.json());
    if (w.config && Array.isArray(w.config.lanes) && w.config.lanes[0] && w.config.lanes[0].workerId === 'm-b') { lane1Ok = true; break; }
    await sleep(150);
  }
  check('点「设为翻译区1」落库到工作区端点 1 且胶囊标出翻译区1',
    lane1Ok && await waitFor(() => {
      const ch = document.querySelector('#pool-list .lgm-chip[data-id="m-b"]');
      return !!ch && ch.textContent.includes('翻译区1');
    }, 3000),
    { lane1Ok, chip: document.querySelector('#pool-list .lgm-chip[data-id="m-b"]') && document.querySelector('#pool-list .lgm-chip[data-id="m-b"]').textContent });
  zMenu = await openChipMenuOn('m-b');
  check('重开 m-b 菜单「设为翻译区1」标当前并禁用、翻译区2 仍可用',
    !!zMenu.z1 && zMenu.z1.disabled && /当前/.test(zMenu.z1.textContent) && !!zMenu.z2 && !zMenu.z2.disabled,
    [zMenu.z1 && zMenu.z1.textContent, zMenu.z2 && zMenu.z2.disabled]);
  document.body.click();
  await sleep(100);
  zMenu = await openChipMenuOn('m-a');
  zMenu.z2.click();
  let lane2Ok = false;
  for (let i = 0; i < 25; i += 1) {
    const w = await fetch('/workspace').then((r) => r.json());
    if (w.config && Array.isArray(w.config.lanes) && w.config.lanes[1] && w.config.lanes[1].workerId === 'm-a') { lane2Ok = true; break; }
    await sleep(150);
  }
  check('点「设为翻译区2」落库到工作区端点 2 且胶囊标出翻译区2',
    lane2Ok && await waitFor(() => {
      const ch = document.querySelector('#pool-list .lgm-chip[data-id="m-a"]');
      return !!ch && ch.textContent.includes('翻译区2');
    }, 3000),
    { lane2Ok, chip: document.querySelector('#pool-list .lgm-chip[data-id="m-a"]') && document.querySelector('#pool-list .lgm-chip[data-id="m-a"]').textContent });
  zMenu = await openChipMenuOn('m-a');
  check('重开 m-a 菜单「设为翻译区2」标当前并禁用',
    !!zMenu.z2 && zMenu.z2.disabled && /当前/.test(zMenu.z2.textContent),
    zMenu.z2 && zMenu.z2.textContent);
  document.body.click();
  await sleep(100);
  // 还原工作区通道与并发上限，避免影响后续用例
  const oldLanes = Array.isArray(wsBeforeLane.config && wsBeforeLane.config.lanes)
    ? wsBeforeLane.config.lanes.map((l) => ({ workerId: (l && l.workerId) || '', ...(l && Array.isArray(l.workerIds) && l.workerIds.length ? { workerIds: l.workerIds.slice() } : {}) }))
    : [{ workerId: '' }, { workerId: '' }];
  await fetch('/workspace/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lanes: oldLanes }) });
  if (maxBeforeLane !== undefined) {
    await fetch('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ llm: { maxInFlight: maxBeforeLane } }) });
  }
  if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
  await sleep(300);

  await openEdit('m-a (2)');
  check('基础设置弹窗含 #pe-set-translate / #pe-set-agent 且非当前角色可用',
    !!$('pe-set-translate') && !$('pe-set-translate').disabled && !!$('pe-set-agent') && !$('pe-set-agent').disabled,
    null);
  $('pe-model').value = 'draft-before-role';
  $('pe-set-agent').click();
  await waitFor(() => $('pe-set-agent').textContent.includes('当前 Agent 端点') && $('pe-set-agent').disabled, 3000);
  const sPopRole = await fetch('/settings').then((r) => r.json());
  check('弹窗点「设为 Agent 端点」立即落库并同步 #ag-worker',
    sPopRole.settings.selection.agent === 'm-a (2)' && $('ag-worker').value === 'm-a (2)',
    [sPopRole.settings.selection.agent, $('ag-worker').value]);
  $('pe-on').checked = false;
  $('pe-on').dispatchEvent(new Event('change'));
  await sleep(60);
  check('弹窗取消「启用该模型」时快捷分配按钮同步禁用',
    $('pe-set-translate').disabled && $('pe-set-agent').disabled,
    [$('pe-set-translate').disabled, $('pe-set-agent').disabled]);
  $('pe-on').checked = true;
  $('pe-on').dispatchEvent(new Event('change'));
  await sleep(60);
  check('分配角色后弹窗草稿仍在', $('pe-model').value === 'draft-before-role');
  $('pe-model').value = 'after-role';
  $('pe-apply-save').click();
  const savedModel = async (id) => (await (await fetch('/settings')).json()).settings.workers.find(w => w.id === id);
  check('快捷角色设置后仍能保存原模型', await waitFor(async () => (await savedModel('m-a (2)'))?.model === 'after-role', 2000));
  if ($('pool-edit-modal').classList.contains('open')) $('pe-cancel').click();
  await sleep(100);

  // 恢复 translate=m-b / agent=m-a 供后续断言沿用
  (await openChipMenuOn('m-b')).tr.click();
  await sleep(400);
  (await openChipMenuOn('m-a')).ag.click();
  await sleep(400);

  // 默认档（profile.id='') 露出思考参数格式 + 思考强度，保存后落库
  await openEdit('m-a');
  $('pe-profile').value = '';
  $('pe-profile').dispatchEvent(new Event('change'));
  await sleep(150);
  const tfSel = document.querySelector('#pe-profile-fields select[data-pe-field="thinking_format"]');
  const reSel = document.querySelector('#pe-profile-fields select[data-pe-field="reasoning_effort"]');
  check('默认档露出思考参数格式与强度', !!tfSel && !!reSel, !!tfSel && !!reSel);
  if (tfSel) tfSel.value = 'zai';
  if (reSel) reSel.value = 'high';
  $('pe-apply-save').click();
  await sleep(1200);
  const s3 = await fetch('/settings').then((r) => r.json());
  const w3 = s3.settings.workers.find((w) => w.id === 'm-a');
  check('默认档思考设置落库', w3 && w3.profile.id === '' && w3.profile.values.thinking_format === 'zai' && w3.profile.values.reasoning_effort === 'high',
    w3 && w3.profile);
  check('池保存后选择仍保留', s3.settings.selection.translate === 'm-b' && s3.settings.selection.agent === 'm-a', JSON.stringify(s3.settings.selection));

  // 清空端点确定被校验拦截 + 取消改写并通过「生成副本」产生副本
  await openEdit('m-a');
  $('pe-endpoint').value = '';
  $('pe-apply').click();
  check('清空端点确定被校验拦截', await waitFor(() => $('toast').textContent.includes('API 端点为空或不合法'), 2500), $('toast').textContent);
  $('pe-cancel').click();
  await sleep(100);

  // 通过浮动菜单「生成副本」生成不重名副本，再点「放弃修改」恢复
  document.querySelector('#pool-list .lgm-chip[data-id="m-a"] .lgm-chip-btn').click();
  await sleep(150);
  const cloneBtn = Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /生成副本/.test(b.textContent));
  if (cloneBtn) cloneBtn.click();
  await sleep(150);
  check('生成副本新增 m-a (3) 且点亮脏标', chips().length === 5 && chips().some((c) => c.dataset.id === 'm-a (3)') && $('pool-dirty-badge').style.display !== 'none', chips().map((c) => c.dataset.id));
  const unsavedMenu = await openChipMenuOn('m-a (3)');
  check('未保存副本胶囊菜单「设为翻译/Agent 端点」「设为翻译区1/2」禁用且提示先保存',
    !!unsavedMenu.tr && unsavedMenu.tr.disabled && /先保存/.test(unsavedMenu.tr.textContent) &&
    !!unsavedMenu.ag && unsavedMenu.ag.disabled && /先保存/.test(unsavedMenu.ag.textContent) &&
    !!unsavedMenu.z1 && unsavedMenu.z1.disabled && /先保存/.test(unsavedMenu.z1.textContent) &&
    !!unsavedMenu.z2 && unsavedMenu.z2.disabled && /先保存/.test(unsavedMenu.z2.textContent),
    [unsavedMenu.tr && unsavedMenu.tr.textContent, unsavedMenu.ag && unsavedMenu.ag.textContent,
      unsavedMenu.z1 && unsavedMenu.z1.textContent, unsavedMenu.z2 && unsavedMenu.z2.textContent]);
  document.body.click();
  await openEdit('m-a (3)');
  check('未保存副本弹窗内「设为翻译/Agent 端点」同样禁用',
    $('pe-set-translate').disabled && $('pe-set-agent').disabled,
    [$('pe-set-translate').disabled, $('pe-set-agent').disabled]);
  $('pe-cancel').click();
  await sleep(100);
  window.confirm = () => true;
  $('pool-discard').click();
  check('点「放弃修改」后脏态清除且数量恢复服务器 4 个', await waitFor(() => chips().length === 4 && $('pool-dirty-badge').style.display === 'none', 4000), chips().length);

  // Magpie 本地网关一键接入：探测并批量勾选导入
  $('pool-magpie-open').click();
  await sleep(150);
  check('点击「⚡ 接入 Magpie」打开 Magpie 弹窗（默认 127.0.0.1:3425）',
    $('pool-magpie-modal').classList.contains('open') && $('mp-endpoint').value.includes('127.0.0.1:3425'),
    $('mp-endpoint').value);
  $('mp-endpoint').value = 'http://127.0.0.1:8790/v1?models=claude-sonnet-4-5,deepseek-chat,gpt-5';
  $('mp-key').value = 'magpie';
  $('mp-probe').click();
  check('探测 Magpie 列出 3 个可用模型并预选', await waitFor(() => $('mp-status').textContent.includes('Magpie 在线') && document.querySelectorAll('#mp-list .lgm-mp-row').length === 3, 5000), $('mp-status').textContent);
  $('mp-import-save').click();
  await sleep(1200);
  const sMp = await fetch('/settings').then((r) => r.json());
  check('Magpie 导入并保存 3 个模型（总共 7 个），均归入「Magpie 本地网关」分组卡片',
    sMp.settings.workers.length === 7 &&
    document.querySelectorAll('#pool-list .lgm-cat[data-cat="magpie"] .lgm-chip[data-id^="magpie/"]').length === 3,
    { total: sMp.settings.workers.length, magpieChips: document.querySelectorAll('#pool-list .lgm-cat[data-cat="magpie"] .lgm-chip[data-id^="magpie/"]').length });

  // 通过浮动菜单逐个删光所有模型并保存为空
  while (chips().length > 0) {
    chips()[0].querySelector('.lgm-chip-btn').click();
    await sleep(60);
    const delBtn = Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => /删除模型/.test(b.textContent));
    if (!delBtn) break;
    delBtn.click();
    await sleep(60);
  }
  $('pool-save').click();
  await sleep(1000);
  const s2 = await fetch('/settings').then((r) => r.json());
  check('删光后池为空且选择清空', s2.settings.workers.length === 0 && !s2.settings.selection.translate && !s2.settings.selection.agent,
    JSON.stringify(s2.settings.selection));

  // ---- 扩展覆盖：内置预设 + 重置模型 + 多行 Key / OAuth / ACP + 任务设置 + 高级设置（含 JSON 校验与 agent 重载持久化） ----
  const addPreset = async (presetId) => {
    const btn = document.querySelector('#pool-list .lgm-cat[data-cat="preset"] [data-cat-add="preset"]');
    if (!btn) throw new Error('missing preset add btn');
    btn.click();
    await waitFor(() => $('pool-preset-menu').classList.contains('open'), 1500);
    const item = document.querySelector('#pool-preset-menu button[data-preset-id="' + presetId + '"]');
    if (!item) throw new Error('missing preset item ' + presetId);
    item.click();
    await sleep(120);
  };
  const openChipMenuItem = async (id, regex) => {
    const chBtn = document.querySelector('#pool-list .lgm-chip[data-id="' + id + '"] .lgm-chip-btn');
    if (!chBtn) throw new Error('missing chip btn ' + id);
    chBtn.click();
    await waitFor(() => $('pool-chip-menu').classList.contains('open'), 1500);
    const mi = Array.from(document.querySelectorAll('#pool-chip-menu button')).find((b) => regex.test(b.textContent));
    if (!mi) throw new Error('missing menu item ' + regex + ' for ' + id);
    mi.click();
    await sleep(120);
  };

  const presetMenuBtn = document.querySelector('#pool-list .lgm-cat[data-cat="preset"] [data-cat-add="preset"]');
  if (presetMenuBtn) presetMenuBtn.click();
  await waitFor(() => $('pool-preset-menu').classList.contains('open'), 1500);
  check('内置预设菜单列出 11 项', document.querySelectorAll('#pool-preset-menu .lgm-menu-item').length === 11, document.querySelectorAll('#pool-preset-menu .lgm-menu-item').length);
  document.body.click();
  await sleep(80);

  await addPreset('preset-deepseek');
  await addPreset('preset-chatgpt');
  await addPreset('preset-antigravity');
  $('pool-save').click();
  await sleep(1000);
  const sPre = await fetch('/settings').then((r) => r.json());
  check('3 个内置预设落库且归属「内置预设」卡片',
    sPre.settings.workers.length === 3 &&
    document.querySelectorAll('#pool-list .lgm-cat[data-cat="preset"] .lgm-chip').length === 3,
    sPre.settings.workers.map((w) => [w.id, w.presetId]));

  // 修改 DeepSeek 后通过菜单「重置模型」恢复默认
  await openEdit('DeepSeek');
  $('pe-model').value = 'dirty-model-x';
  $('pe-endpoint').value = 'http://127.0.0.1:8790/v1';
  $('pe-apply-save').click();
  await sleep(900);
  await openChipMenuItem('DeepSeek', /重置模型/);
  await sleep(900);
  const sReset = await fetch('/settings').then((r) => r.json());
  const wDsReset = sReset.settings.workers.find((w) => w.id === 'DeepSeek');
  check('「重置模型」恢复 DeepSeek 默认模型与官方端点',
    wDsReset && wDsReset.model === 'deepseek-chat' && wDsReset.endpoint === 'https://api.deepseek.com',
    wDsReset);

  // ChatGPT OAuth 胶囊与基础设置（隐藏端点/Key + speedLevel + 登录链接弹窗 + 取消）
  const chatGptBadge = Array.from(document.querySelectorAll('#pool-list .lgm-chip[data-id="ChatGPT"] .lgm-subtag')).map((x) => x.textContent).join(',');
  const acpBadge = Array.from(document.querySelectorAll('#pool-list .lgm-chip[data-id="Antigravity"] .lgm-subtag')).map((x) => x.textContent).join(',');
  check('ChatGPT 显示 OAuth 登录态徽标，Antigravity 显示 ACP 连接态徽标',
    chatGptBadge.includes('未登录') && (acpBadge.includes('未连接') || acpBadge.includes('已连接')),
    { chatGptBadge, acpBadge });

  await openEdit('ChatGPT');
  check('OAuth 基础设置隐藏端点/Key 并显示 OAuth 状态条与速度档位',
    $('pe-oauth-box').style.display !== 'none' &&
    $('pe-endpoint-wrap').style.display === 'none' &&
    $('pe-key-wrap').style.display === 'none' &&
    $('pe-speed-wrap').style.display !== 'none',
    null);
  $('pe-speed').value = 'FAST';
  $('pe-apply-save').click();
  await sleep(900);
  const sOAuthSpeed = await fetch('/settings').then((r) => r.json());
  const wCg = sOAuthSpeed.settings.workers.find((w) => w.id === 'ChatGPT');
  check('OAuth speedLevel=FAST 保存落库且 authType=oauth',
    wCg && wCg.authType === 'oauth' && wCg.request && wCg.request.speedLevel === 'FAST',
    wCg);

  await openEdit('ChatGPT');
  $('pe-oauth-btn').click();
  check('点击登录 ChatGPT 打开 OAuth 登录弹窗并拿到授权链接',
    await waitFor(() => $('pool-oauth-modal').classList.contains('open') && $('po-url').value.includes('https://auth.openai.com/') && $('po-url').value.includes('code_challenge_method=S256'), 4000),
    $('po-url').value.slice(0, 100));
  $('po-cancel').click();
  await waitFor(() => !$('pool-oauth-modal').classList.contains('open'), 2000);
  $('pe-cancel').click();
  await sleep(100);

  await openEdit('Antigravity');
  check('ACP 基础设置隐藏端点/Key 并展示 CLI 检测条',
    $('pe-acp-box').style.display !== 'none' &&
    $('pe-endpoint-wrap').style.display === 'none' &&
    $('pe-key-wrap').style.display === 'none',
    null);
  $('pe-cancel').click();
  await sleep(100);

  // 多行 API Key（textarea #pe-key）保存、2 Keys 徽标、不泄明文与掩码提示回显
  await openEdit('DeepSeek');
  $('pe-key').value = 'sk-multi-line-1\nsk-multi-line-2';
  $('pe-key').dispatchEvent(new Event('input', { bubbles: true }));
  check('基础设置输入 2 行 Key 时实时统计「2 个 Key」', $('pe-key-count').textContent.includes('2 个 Key'), $('pe-key-count').textContent);
  $('pe-apply-save').click();
  await sleep(900);
  const dsTags = Array.from(document.querySelectorAll('#pool-list .lgm-chip[data-id="DeepSeek"] .lgm-subtag')).map((x) => x.textContent);
  check('多行 Key 保存后胶囊显示「2 Keys」徽标且页面不露明文',
    dsTags.includes('2 Keys') && !$('pool-list').textContent.includes('sk-multi-line'),
    dsTags);
  await openEdit('DeepSeek');
  check('重开多行 Key 模型留空保持原值且提示「已保存 2 个 Key」',
    $('pe-key').value === '' && $('pe-key-count').textContent.includes('已保存 2 个 Key'),
    $('pe-key-count').textContent);
  check('基础设置用「复制」替代明文显示，Key 输入框仍为掩码',
    !!$('pe-key-copy') && !$('pe-key-toggle') && $('pe-key').classList.contains('lgm-masked'),
    { copy: !!$('pe-key-copy'), toggle: !!$('pe-key-toggle'), masked: $('pe-key').classList.contains('lgm-masked') });
  $('pe-cancel').click();
  await sleep(100);

  // 一键复制：回环控制台拿到明文，但明文不落 DOM
  const reveal = await fetch('/settings/worker-key', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'DeepSeek' }),
  }).then((r) => r.json());
  check('复制接口返回已保存明文 key，且页面 DOM 不出现明文',
    reveal && reveal.ok === true && String(reveal.key || '').indexOf('sk-multi-line-1') === 0 &&
    document.body.innerHTML.indexOf('sk-multi-line-1') < 0,
    { ok: reveal && reveal.ok, keyCount: reveal && reveal.keyCount });

  const chipBtnDs = document.querySelector('#pool-list .lgm-chip[data-id="DeepSeek"] .lgm-chip-btn');
  if (chipBtnDs) {
    chipBtnDs.click();
    await waitFor(() => $('pool-chip-menu').classList.contains('open'), 1500);
    const menuLabels = Array.from(document.querySelectorAll('#pool-chip-menu button')).map((b) => b.textContent);
    check('端点胶囊菜单提供「复制 API Key」', menuLabels.some((x) => /复制 API Key/.test(x)), menuLabels.join(' | '));
    document.body.click();
    await sleep(100);
  }

  // 任务设置弹窗（#pool-task-modal）
  await openChipMenuItem('DeepSeek', /任务设置/);
  check('打开模型任务设置弹窗 #pool-task-modal', $('pool-task-modal').classList.contains('open'));
  $('pt-in-tok').value = '16000';
  $('pt-out-tok').value = '4096';
  $('pt-conc').value = '2';
  $('pt-rpm').value = '30';
  $('pt-apply-save').click();
  await sleep(900);
  const sTask = await fetch('/settings').then((r) => r.json());
  const wTask = sTask.settings.workers.find((w) => w.id === 'DeepSeek');
  check('任务设置 4 项阈值保存落库',
    wTask && wTask.threshold && wTask.threshold.inputTokenLimit === 16000 && wTask.threshold.outputTokenLimit === 4096 && wTask.threshold.concurrencyLimit === 2 && wTask.threshold.rpmLimit === 30,
    wTask && wTask.threshold);

  // 高级设置弹窗（#pool-adv-modal）：非法 JSON 拦截 + w.agent 重载不丢失
  await openChipMenuItem('DeepSeek', /高级设置/);
  check('打开模型高级设置弹窗 #pool-adv-modal', $('pool-adv-modal').classList.contains('open'));
  $('pa-ctx-win').value = '128000';
  $('pa-max-out').value = '8192';
  $('pa-temp-on').checked = true;
  $('pa-temp').value = '0.4';
  $('pa-topp-on').checked = true;
  $('pa-topp').value = '0.85';
  $('pa-hdr-on').checked = true;
  $('pa-hdr-json').disabled = false;
  $('pa-hdr-json').value = '{broken json';
  $('pa-apply-save').click();
  await sleep(150);
  check('extra_headers 非法 JSON 被拦截：弹窗不关闭并标红提示',
    $('pool-adv-modal').classList.contains('open') &&
    $('pa-hdr-json').classList.contains('invalid') &&
    $('pa-hdr-err').style.display !== 'none',
    $('pa-hdr-err').textContent);

  $('pa-hdr-json').value = '{"X-App-Test":"1"}';
  $('pa-body-on').checked = true;
  $('pa-body-json').disabled = false;
  $('pa-body-json').value = '{"seed":77}';
  $('pa-apply-save').click();
  check('合法高级设置保存后弹窗关闭', await waitFor(() => !$('pool-adv-modal').classList.contains('open'), 2500));
  await sleep(500);

  if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
  await sleep(300);
  const sAdv = await fetch('/settings').then((r) => r.json());
  const wAdv = sAdv.settings.workers.find((w) => w.id === 'DeepSeek');
  check('重载后 GET /settings 完整保留 w.agent（不被 agentStats 覆盖）与 generation/request',
    wAdv && wAdv.agent && wAdv.agent.contextWindow === 128000 && wAdv.agent.maxOutputTokens === 8192 &&
    wAdv.generation && wAdv.generation.temperature === 0.4 && wAdv.generation.temperatureEnable === true && wAdv.generation.topPEnable === true &&
    wAdv.request && wAdv.request.extraHeadersEnable === true && wAdv.request.extraHeaders['X-App-Test'] === '1' &&
    wAdv.request.extraBodyEnable === true && wAdv.request.extraBody.seed === 77,
    wAdv && { agent: wAdv.agent, agentStats: wAdv.agentStats, generation: wAdv.generation, request: wAdv.request });

  await openChipMenuItem('DeepSeek', /高级设置/);
  check('重载后再开高级设置弹窗回显完整',
    $('pa-ctx-win').value === '128000' && $('pa-max-out').value === '8192' && $('pa-hdr-json').value.includes('X-App-Test'),
    [$('pa-ctx-win').value, $('pa-max-out').value, $('pa-hdr-json').value]);
  $('pa-cancel').click();
  await sleep(100);

  const change = (id, val, ev = 'change') => { $(id).value = val; $(id).dispatchEvent(new Event(ev, { bubbles: true })); };
  await openEdit('DeepSeek');
  $('pe-preserve').checked = true;
  change('pe-profile', 'openai-responses');
  change('pe-auth-type', 'oauth');
  const official = 'https://api.openai.com/v1';
  check('OAuth 预览始终显示官方端点', $('pe-req-url').textContent.includes(official));
  change('pe-auth-type', 'api_key');
  check('切回 Key 恢复原地址', $('pe-endpoint').value === 'https://api.deepseek.com');
  change('pe-auth-type', 'oauth');
  const origFetch = window.fetch;
  const observed = [];
  try {
    window.fetch = async (url, opts) => {
      if (['/models/list','/workspace/test-worker'].includes(url)) {
        const body = JSON.parse(opts.body);
        observed.push(body.worker || body);
        return Response.json({ ok: true, models: [] });
      }
      return origFetch(url, opts);
    };
    $('pe-key').value = 'fake-uncommitted-key';
    $('pe-fetch-models').click();
    await waitFor(() => observed.length === 1, 1000);
    closeModelsSelectorModal();
    $('pe-test').click();
    await waitFor(() => observed.length === 2, 1000);
    check('OAuth 目录与测试只提交官方地址，无普通 Key 或继承标志', observed.length === 2 && observed.every(w => w.endpoint === official && !w.key && !w.copyKeyFrom && !w.useMagpieKey));
  } finally { window.fetch = origFetch; }
  $('pe-apply-save').click();
  check('OAuth 保存为官方地址并清除旧 Key', await waitFor(async () => { const w = await savedModel('DeepSeek'); return w.endpoint === official && w.authType === 'oauth' && !w.key; }, 2000));
  await openEdit('DeepSeek');
  check('重开 OAuth 仍显示官方地址', $('pe-req-url').textContent.includes(official));
  $('pe-cancel').click();
  await addPreset('preset-google');
  await openEdit('Google Gemini');
  change('pe-model', 'gemini-3-pro-preview', 'input');
  const levels = () => Array.from(document.querySelectorAll('#pe-profile-fields [data-pe-field="reasoning_effort"] option')).map(o => o.value);
  check('3 Pro 仅提供默认、low、high', levels().join(',') === '__default__,low,high', levels());
  change('pe-model', 'gemini-2.5-pro', 'input');
  const budget = document.querySelector('#pe-profile-fields [data-pe-field="thinking_budget"]');
  check('2.5 Pro 显示动态和数值预算', !!budget);
  if (budget) {
    budget.value = '1024';
    $('pe-apply-save').click();
    check('保存数值预算后重载', await waitFor(async () => POOL_ITEMS.some(w => !w.unsaved && w.id === 'Google Gemini') && (await savedModel('Google Gemini'))?.profile.values.thinking_budget === 1024));
    await openEdit('Google Gemini');
    check('重开数值预算', document.querySelector('#pe-profile-fields [data-pe-field="thinking_budget"]')?.value === '1024');
  }
  $('pe-cancel').click();
  const googleId = 'Google Gemini';
  const itemById = id => POOL_ITEMS.find(w => w.id === id);
  const clone = clonePoolItem(itemById(googleId)._uid);
  await openEdit(googleId);
  change('pe-model', 'gemini-2.5-flash', 'input');
  $('pe-set-translate').click();
  check('有副本草稿时切换翻译角色', await waitFor(() => $('llm-worker').value === googleId), [$('pe-role-hint').textContent, $('llm-worker').value]);
  await setPoolWorkspaceLane(itemById(googleId)._uid, 0);
  await loadSettings({ skipPool: false });
  check('通道切换与刷新保留弹窗和未保存副本', POOL_LANES[0].workerId === googleId && $('pe-model').value === 'gemini-2.5-flash' && itemById(clone.id) === clone && !(await savedModel(clone.id)), [POOL_LANES[0].workerId, $('pe-model').value, POOL_DIRTY]);
  $('pe-conc').value = '7';
  $('pe-apply-save').click();
  check('保存时仅编辑目标改变，副本仍保留原值', await waitFor(async () => itemById(clone.id)?.unsaved === false && (await savedModel(googleId))?.concurrency === 7 && (await savedModel(clone.id))?.model === 'gemini-2.5-pro'));
  await openEdit(googleId);
  change('pe-model', 'draft-across-reload', 'input');
  await loadSettings({ skipPool: false });
  const oldPrompt = window.prompt;
  try {
    window.prompt = () => 'renamed-google';
    $('pe-rename-btn').click();
    check('重载后改名保留弹窗输入和角色', await waitFor(() => $('pe-id').value === 'renamed-google' && $('pe-model').value === 'draft-across-reload' && $('llm-worker').value === 'renamed-google'), [$('pe-id').value, $('pe-model').value, $('llm-worker').value]);
  } finally { window.prompt = oldPrompt; }
  $('pe-apply-save').click();
  check('改名后保存到新 ID', await waitFor(async () => !POOL_DIRTY && (await savedModel('renamed-google'))?.model === 'draft-across-reload' && !(await savedModel(googleId))));
  await openEdit('renamed-google');
  let finishTest;
  try {
    window.fetch = (path, opts) => path === '/workspace/test-worker' ? new Promise(resolve => { finishTest = resolve; }) : origFetch(path, opts);
    $('pe-test').click();
    $('pe-cancel').click();
    await openEdit(clone.id);
    $('pe-model').value = 'keep-me';
    finishTest(Response.json({ ok: true, content: 'obsolete-test' }));
    await sleep(50);
    check('前一弹窗的测试结果不能污染新弹窗', !$('pe-test-out').textContent.includes('obsolete-test') && !$('pe-test').disabled);
  } finally { window.fetch = origFetch; }
  await post('/settings', { workers: collectWorkers().filter(w => w.id !== clone.id) });
  await loadSettings({ skipPool: false });
  $('pe-apply-save').click();
  check('被删目标提示冲突，保留草稿且不复活', $('pe-role-hint').textContent.includes('已删除') && $('pe-model').value === 'keep-me' && $('pool-edit-modal').classList.contains('open') && !(await savedModel(clone.id)));
  $('pe-cancel').click();
  itemById('DeepSeek').endpoint = 'https://api.deepseek.com';
  await openEdit('DeepSeek');
  check('旧 OAuth 错配记录预览、测试草稿和整池保存地址相同', $('pe-req-url').textContent.includes(official) && readPoolEditPayload().endpoint === official && collectWorkers().find(w => w.id === 'DeepSeek').endpoint === official);
  change('pe-auth-type', 'api_key');
  $('pe-cancel').click();
  check('取消切换不修改已存 OAuth 配置', (await savedModel('DeepSeek')).authType === 'oauth');
  // 清空本次测试产生的预设再进入后续跨子标签测试
  await fetch('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workers: [], workerOff: {} }) });
  if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
  await sleep(300);

  // 跨子标签未保存修改保护：在「端点与模型」改 #llm-max 未保存，切「本地服务」保存 #conn-save 后不得被重置
  const origLlmMax = $('llm-max').value;
  $('llm-max').value = '9';
  $('llm-max').dispatchEvent(new Event('input', { bubbles: true }));
  const poolDirtyDot = document.querySelector('#settings-subtabs [data-stab-dirty="pool"]');
  check('修改翻译并发后「端点与模型」子标签显示未保存标记',
    !!poolDirtyDot && poolDirtyDot.classList.contains('show') && poolDirtyDot.textContent === '*');
  document.querySelector('#settings-subtabs .settings-tab[data-stab="service"]').click();
  await sleep(150);
  check('切到「本地服务」子标签显示连接设置', document.querySelector('#tab-settings .settings-panel[data-spanel="service"]').classList.contains('active'));
  $('conn-save').click();
  await sleep(600);
  document.querySelector('#settings-subtabs .settings-tab[data-stab="pool"]').click();
  await sleep(150);
  check('保存「本地服务」后「翻译设置」未保存草稿不被静默覆盖', $('llm-max').value === '9', $('llm-max').value);
  $('llm-max').value = origLlmMax;
  $('settings-save').click();
  await sleep(600);
  check('保存翻译设置后子标签未保存标记清除', !poolDirtyDot.classList.contains('show'));
} catch (e) { out.errors.push(String((e && e.stack) || e)); } finally {
  window.confirm = origConfirm;
  try { await fetch('/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workers: [], workerOff: {}, magpie: { endpoint: 'http://127.0.0.1:3425/v1', key: 'magpie', protocol: '' } }) }); if (typeof loadSettings === 'function') await loadSettings({ skipPool: false }); } catch { }
}
return JSON.stringify(out, null, 1);
