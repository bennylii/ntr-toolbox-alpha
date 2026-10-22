// tools/.e2e-pool-gui.js —— 控制台「设置 · 端点池」区块 GUI 烟测（单池 + 翻译/Agent 端点选择）
// 前置：node daemon/index.mjs serve --port 7371 --db daemon/.ws-gui-test.db
// 跑法：CDP_PORT=9334 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9334 node tools/cdp.mjs evalf tools/.e2e-pool-gui.js
// 覆盖：批量添加（模型×Key 笛卡尔积）、接口格式联动与默认端点、preserveEndpoint、无用途下拉、翻译/Agent 下拉保存、明文 key 不回显
const out = { checks: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(100); } return false; };
try {
  document.querySelector('#side-nav button[data-tab="settings"]').click();
  await sleep(1200);
  check('切到设置页', await waitFor(() => $('tab-settings').classList.contains('active'), 1000));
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

  $('pool-list').querySelectorAll('button.danger').forEach((b) => b.click());
  $('pool-save').click();
  await sleep(1000);
  const s2 = await fetch('/settings').then((r) => r.json());
  check('删光后池为空且选择清空', s2.settings.workers.length === 0 && !s2.settings.selection.translate && !s2.settings.selection.agent,
    JSON.stringify(s2.settings.selection));
} catch (e) { out.errors.push(String((e && e.stack) || e)); }
return JSON.stringify(out, null, 1);
