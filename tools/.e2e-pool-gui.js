// tools/.e2e-pool-gui.js —— 控制台「设置 · 端点池」区块 GUI 烟测（单池 + 翻译/Agent 端点选择）
// 前置：node daemon/index.mjs serve --port 7371 --db daemon/.ws-gui-test.db
// 跑法：CDP_PORT=9334 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9334 node tools/cdp.mjs evalf tools/.e2e-pool-gui.js
// 覆盖：批量添加（模型×Key 笛卡尔积）、接口格式联动与默认端点、preserveEndpoint、无用途下拉、翻译/Agent 下拉保存、明文 key 不回显
const out = { checks: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(100); } return false; };
const origConfirm = window.confirm;
try {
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
  check('端点池区块存在，旧的两个池已消失', !!$('pool-list') && !$('pool-tl') && !$('pool-ag') && !$('ag-clear'), null);
  check('标题与文案使用「端点池」', $('tab-settings').textContent.includes('端点池') && !$('tab-settings').textContent.includes('翻译器池'), null);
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
  check('批量生成 2×2=4 张卡片', $('pool-list').children.length === 4, $('pool-list').children.length);
  check('卡片标题跟模型名', $('pool-list').textContent.includes('m-a') && $('pool-list').textContent.includes('m-b'), null);
  check('重名自动加后缀', Array.from($('pool-list').children).some((c) => /m-a \(2\)/.test(c.textContent)), null);

  const first = $('pool-list').children[0];
  const firstRenameBtn = Array.from(first.querySelectorAll('button')).find((b) => b.textContent === '改名');
  const firstKeyInput = first.querySelector('[data-f="key"]');
  check('批量生成卡未保存：unsaved=1、改名禁用、placeholder 不漏明文、脏态徽标与放弃按钮可见',
    first.dataset.unsaved === '1' && !!firstRenameBtn && firstRenameBtn.disabled === true &&
    !(firstKeyInput && /sk-one|sk-two/.test(firstKeyInput.placeholder || '')) &&
    $('pool-dirty-badge').style.display !== 'none' && $('pool-discard').style.display !== 'none',
    { unsaved: first.dataset.unsaved, renameDisabled: firstRenameBtn && firstRenameBtn.disabled, placeholder: firstKeyInput && firstKeyInput.placeholder });

  // 未保存空卡直测：填 8790 mock 端点不保存直接点「测试」，应通过而非 404，测完删掉以免影响后续 4 卡保存断言
  $('pool-add').click();
  await sleep(100);
  const extraCard = $('pool-list').lastElementChild;
  extraCard.querySelector('[data-f="profile"]').value = '';
  extraCard.querySelector('[data-f="profile"]').dispatchEvent(new Event('change', { bubbles: true }));
  extraCard.querySelector('[data-f="endpoint"]').value = 'http://127.0.0.1:8790/v1';
  extraCard.querySelector('[data-f="model"]').value = 'mock-glossary-1';
  extraCard.querySelector('[data-f="key"]').value = 'sk-unsaved-test';
  const extraTestBtn = Array.from(extraCard.querySelectorAll('button')).find((b) => b.textContent === '测试');
  if (extraTestBtn) extraTestBtn.click();
  check('未保存新卡点「测试」直发成功（不报 404）', await waitFor(() => {
    const t = (extraCard.querySelector('[data-f="testOut"]') || {}).textContent || '';
    return t.includes('通过');
  }, 8000), (extraCard.querySelector('[data-f="testOut"]') || {}).textContent);
  extraCard.querySelector('button.danger').click();
  await sleep(100);

  check('卡片控件齐全且没有用途下拉（接口格式/思考/并发/端点/模型/key/启用）', (() => {
    const f = Array.from(first.querySelectorAll('[data-f]')).map((e) => e.dataset.f);
    return !f.includes('role') && ['profile', 'on', 'concurrency', 'endpoint', 'model', 'key'].every((k) => f.includes(k)) && f.some((k) => k.startsWith('pvalue:'));
  })(), Array.from(first.querySelectorAll('[data-f]')).map((e) => e.dataset.f));
  check('端点已手工指定 → preserveEndpoint 勾上，切格式不改端点', (() => {
    first.querySelector('[data-f="preserve"]').checked = true;
    const ep = first.querySelector('[data-f="endpoint"]');
    const before = ep.value;
    const ps = first.querySelector('[data-f="profile"]');
    ps.value = 'openai-responses'; ps.dispatchEvent(new Event('change'));
    return ep.value === before;
  })(), null);
  check('取消 preserveEndpoint 后切格式会重写端点', (() => {
    const first2 = $('pool-list').children[1];
    first2.querySelector('[data-f="preserve"]').checked = false;
    const ep = first2.querySelector('[data-f="endpoint"]');
    const ps = first2.querySelector('[data-f="profile"]');
    ps.value = 'gemini'; ps.dispatchEvent(new Event('change'));
    return ep.value === 'https://generativelanguage.googleapis.com/v1beta/openai';
  })(), null);

  first.querySelector('[data-f="concurrency"]').value = '6';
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

  // 翻译/Agent 各选一个端点并保存（必须选一个，没有「自动」项）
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
  const dcard = $('pool-list').children[0];
  const dps = dcard.querySelector('[data-f="profile"]');
  dps.value = ''; dps.dispatchEvent(new Event('change'));
  await sleep(150);
  check('默认档露出思考参数格式与强度', !!dcard.querySelector('[data-f="pvalue:thinking_format"]') && !!dcard.querySelector('[data-f="pvalue:reasoning_effort"]'),
    Array.from(dcard.querySelectorAll('[data-f]')).map((e) => e.dataset.f));
  dcard.querySelector('[data-f="pvalue:thinking_format"]').value = 'zai';
  dcard.querySelector('[data-f="pvalue:reasoning_effort"]').value = 'high';
  $('pool-save').click();
  await sleep(1200);
  const s3 = await fetch('/settings').then((r) => r.json());
  const w3 = s3.settings.workers.find((w) => w.id === 'm-a');
  check('默认档思考设置落库', w3 && w3.profile.id === '' && w3.profile.values.thinking_format === 'zai' && w3.profile.values.reasoning_effort === 'high',
    w3 && w3.profile);
  check('池保存后选择仍保留', s3.settings.selection.translate === 'm-b' && s3.settings.selection.agent === 'm-a', JSON.stringify(s3.settings.selection));

  // 空端点保存拦截 + 放弃修改恢复
  const savedCard0 = $('pool-list').children[0];
  const epInput0 = savedCard0.querySelector('[data-f="endpoint"]');
  const prevEp0 = epInput0.value;
  epInput0.value = '';
  epInput0.dispatchEvent(new Event('input', { bubbles: true }));
  $('pool-save').click();
  check('清空端点后保存被校验拦截（不静默丢弃）', await waitFor(() => $('toast').textContent.includes('API 端点为空或不合法'), 2500) &&
    $('pool-list').children.length === 4, $('toast').textContent);
  const sAfterFail = await fetch('/settings').then((r) => r.json());
  check('校验失败后后端 4 个端点完好保留', sAfterFail.settings.workers.length === 4, sAfterFail.settings.workers.length);
  window.confirm = () => true;
  $('pool-discard').click();
  check('点「放弃修改」后脏态清除且端点恢复服务器值', await waitFor(() => {
    const c = $('pool-list').children[0];
    const ep = c && c.querySelector('[data-f="endpoint"]');
    return $('pool-dirty-badge').style.display === 'none' && !!ep && ep.value === prevEp0;
  }, 4000), $('pool-list').children[0] && $('pool-list').children[0].querySelector('[data-f="endpoint"]').value);

  $('pool-list').querySelectorAll('button.danger').forEach((b) => b.click());
  $('pool-save').click();
  await sleep(1000);
  const s2 = await fetch('/settings').then((r) => r.json());
  check('删光后池为空且选择清空', s2.settings.workers.length === 0 && !s2.settings.selection.translate && !s2.settings.selection.agent,
    JSON.stringify(s2.settings.selection));

  // 跨区块未保存修改保护：在「端点与模型」改 #llm-max 未保存，切「本地服务」保存 #conn-save 后不得被重置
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
}
return JSON.stringify(out, null, 1);
