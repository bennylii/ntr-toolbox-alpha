// tools/.e2e-pool-gui.js —— 控制台「设置 · 端点与模型」LinguaGacha 风格分组胶囊 + Magpie 接入 GUI E2E
// 前置：PORT=8790 node mock-llm/server.mjs && node daemon/index.mjs serve --port 7371 --db daemon/.ws-gui-test.db
// 跑法：CDP_PORT=9335 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9335 node tools/cdp.mjs evalf tools/.e2e-pool-gui.js
// 覆盖：5 分组卡片、批量添加、未保存直测、/models 远程选择器、preserveEndpoint、默认档思考参数、生成副本、Magpie 探测批量导入、跨子标签脏保护
const out = { checks: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(100); } return false; };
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
  check('5 个协议分组卡片（含 Magpie / OpenAI / Responses / Anthropic / Gemini）齐全',
    document.querySelectorAll('#pool-list .lgm-cat').length === 5,
    Array.from(document.querySelectorAll('#pool-list .lgm-cat')).map((c) => c.dataset.cat));
  check('翻译/Agent 两个端点下拉存在', !!$('llm-worker') && !!$('ag-worker'), [$('llm-worker') && $('llm-worker').options.length, $('ag-worker') && $('ag-worker').options.length]);

  const prof = $('bulk-profile');
  check('接口格式下拉有 6 档', prof && prof.options.length >= 6, prof && Array.from(prof.options).map((o) => o.value));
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
