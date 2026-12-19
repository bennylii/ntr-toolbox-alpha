// tools/.e2e-books-prompts-gui.js —— 项目详情（防冒泡/提案/快照）与提示词页 3 域（Skill/记忆/提示词覆盖）GUI E2E
// 前置：node daemon/index.mjs serve --port 7371 --db daemon/.bp-gui-test.db
// 跑法：CDP_PORT=9335 node tools/cdp.mjs open http://127.0.0.1:7371/ui && CDP_PORT=9335 node tools/cdp.mjs evalf tools/.e2e-books-prompts-gui.js
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (id) => document.getElementById(id);
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      out.errors.push(String((e && e.message) || e));
    }
    await sleep(100);
  }
  return null;
};

const BOOK_URL = 'https://n.novelia.cc/novel/syosetu/e2e-bp-book';
const BOOK_KEY = 'web:syosetu/e2e-bp-book';
const origFetch = window.fetch.bind(window);
const origConfirm = window.confirm;
const origProject = localStorage.getItem('ntr-daemon-project');

try {
  // ---------------- A. 项目卡防冒泡 + refresh() 不销毁展开面板 ----------------
  const addRes = await origFetch('/books', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'add', url: BOOK_URL }),
  }).then((r) => r.json());
  check('登记测试项目成功', !!(addRes && addRes.ok && addRes.key === BOOK_KEY), addRes);

  document.querySelector('#side-nav button[data-tab="books"]').click();
  await waitFor(() => $('tab-books').classList.contains('active') && document.querySelector(`.proj-card[data-pk="${BOOK_KEY}"]`), 5000);

  const card = document.querySelector(`.proj-card[data-pk="${BOOK_KEY}"]`);
  const impBtn = card && card.querySelector('[data-lgimport]');
  if (impBtn) impBtn.click();
  await waitFor(() => {
    const d = card && card.querySelector('.proj-detail');
    return d && d.style.display !== 'none' && d.querySelector('input[type="number"]');
  }, 3000);

  const detail = card.querySelector('.proj-detail');
  const numInput = detail.querySelector('input[type="number"]');
  const cbLabel = detail.querySelector('label');
  const cbInput = detail.querySelector('input[type="checkbox"]');
  if (numInput) numInput.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  if (cbLabel) cbLabel.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  if (cbInput) cbInput.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  await sleep(150);
  check('点击 .proj-detail 内 input/label 不冒泡收起面板', detail.style.display !== 'none', detail.style.display);

  await refresh();
  await sleep(150);
  check('refresh() 后已展开的 .proj-detail 节点不被销毁且保持可见', detail.isConnected === true && detail.style.display !== 'none', {
    isConnected: detail.isConnected,
    display: detail.style.display,
  });

  // ---------------- B. 项目详情：/proposals* 与 /snapshots* 闭环 ----------------
  const stubState = {
    proposals: [
      {
        id: 701,
        bookKey: BOOK_KEY,
        kind: 'glossary',
        status: 'open',
        at: Date.now() - 20000,
        note: '测试提案一',
        entries: [
          { jp: 'アルテ', zh: '阿尔特', info: '人名' },
          { jp: '捨て', zh: '丢弃', info: '待剔除', verifyDrop: true },
        ],
      },
      {
        id: 702,
        bookKey: BOOK_KEY,
        kind: 'glossary',
        status: 'open',
        at: Date.now() - 10000,
        note: '测试提案二',
        entries: [{ jp: 'ローズ', zh: '罗丝', info: '人名' }],
      },
    ],
    snapshots: [
      { id: 801, bookKey: BOOK_KEY, at: Date.now() - 30000, note: 'before-apply' },
    ],
    applyCalls: [],
    closeCalls: [],
    restoreCalls: [],
  };

  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
    const u = new URL(rawUrl, location.origin);
    const method = String((init && init.method) || 'GET').toUpperCase();
    const jsonResp = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

    if (method === 'GET' && u.pathname === '/proposals') {
      const bk = u.searchParams.get('book') || '';
      const list = bk ? stubState.proposals.filter((p) => p.bookKey === bk) : stubState.proposals;
      return jsonResp({ ok: true, proposals: list.map((p) => ({ ...p })) });
    }
    if (method === 'POST' && u.pathname === '/proposals/apply') {
      const body = JSON.parse(init.body || '{}');
      stubState.applyCalls.push(body);
      const hit = stubState.proposals.find((p) => p.id === body.id);
      if (hit) hit.status = 'applied';
      return jsonResp({ ok: true, applied: 1 });
    }
    if (method === 'POST' && u.pathname === '/proposals/close') {
      const body = JSON.parse(init.body || '{}');
      stubState.closeCalls.push(body);
      const hit = stubState.proposals.find((p) => p.id === body.id);
      if (hit) hit.status = body.status || 'closed';
      return jsonResp({ ok: true, id: body.id, status: body.status || 'closed' });
    }
    if (method === 'GET' && u.pathname === '/snapshots') {
      const bk = u.searchParams.get('book') || '';
      const list = bk ? stubState.snapshots.filter((s) => s.bookKey === bk) : stubState.snapshots;
      return jsonResp({ ok: true, snapshots: list.map((s) => ({ ...s })) });
    }
    if (method === 'POST' && u.pathname === '/snapshots/restore') {
      const body = JSON.parse(init.body || '{}');
      stubState.restoreCalls.push(body);
      return jsonResp({ ok: true, restored: true });
    }
    return origFetch(input, init);
  };

  // 收起 LG 导入面板，再点头部展开项目详情（触发 /proposals 与 /snapshots 拉取）
  card.querySelector('.proj-head').click();
  await waitFor(() => detail.style.display === 'none', 1500);
  card.querySelector('.proj-head').click();
  await waitFor(() => !!detail.querySelector('[data-proj-proposals]') && !!detail.querySelector('[data-prop-apply="701"]'), 4000);

  check('项目详情渲染术语提案（含 verifyDrop）与快照列表',
    detail.textContent.includes('アルテ') && detail.textContent.includes('捨て') && detail.textContent.includes('before-apply'),
    detail.textContent.slice(0, 260));

  const vdropCb = detail.querySelector('[data-hide-vdrop]');
  if (vdropCb) {
    vdropCb.checked = true;
    vdropCb.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(100);
  check('勾选「隐藏 verifyDrop」后隐藏捨て、保留アルテ且不折叠详情',
    detail.style.display !== 'none' && detail.textContent.includes('アルテ') && !detail.textContent.includes('捨て'),
    { display: detail.style.display, hasArte: detail.textContent.includes('アルテ'), hasDrop: detail.textContent.includes('捨て') });

  detail.querySelector('[data-prop-apply="701"]').click();
  check('点「应用提案」调用 POST /proposals/apply 并更新状态',
    await waitFor(() => stubState.applyCalls.length === 1 && detail.textContent.includes('已应用'), 4000) &&
    stubState.applyCalls[0].id === 701 && stubState.applyCalls[0].book === BOOK_KEY &&
    $('toast').textContent.includes('已应用术语提案'),
    { applyCalls: stubState.applyCalls, toast: $('toast').textContent });

  await waitFor(() => !!detail.querySelector('[data-prop-close="702"]'), 3000);
  detail.querySelector('[data-prop-close="702"]').click();
  check('点「关闭提案」调用 POST /proposals/close',
    await waitFor(() => stubState.closeCalls.length === 1 && !detail.querySelector('[data-prop-close="702"]'), 4000) &&
    stubState.closeCalls[0].id === 702 && stubState.closeCalls[0].status === 'closed',
    stubState.closeCalls);

  // 快照恢复二次确认：取消不发请求，确认才 POST /snapshots/restore
  window.confirm = () => false;
  detail.querySelector('[data-snap-restore="801"]').click();
  await sleep(200);
  check('恢复快照取消 confirm 时不发请求', stubState.restoreCalls.length === 0, stubState.restoreCalls);

  window.confirm = () => true;
  detail.querySelector('[data-snap-restore="801"]').click();
  check('恢复快照确认后调用 POST /snapshots/restore',
    await waitFor(() => stubState.restoreCalls.length === 1, 4000) &&
    stubState.restoreCalls[0].book === BOOK_KEY && stubState.restoreCalls[0].snapshotId === 801,
    stubState.restoreCalls);

  // 恢复真实 fetch，进入提示词页 3 域实机测试
  window.fetch = origFetch;

  // ---------------- C. #tab-prompts 3 域 UI：全局 Skill / 全局+单书记忆 / 全局+单书提示词覆盖 ----------------
  $('project-select').value = BOOK_KEY;
  $('project-select').dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(200);
  document.querySelector('#side-nav button[data-tab="prompts"]').click();
  await waitFor(() => $('tab-prompts').classList.contains('active') && document.querySelector('#pm-skills-list .skill-row'), 5000);

  // 1) 全局 Skill 展开与文件预览
  const firstSkill = document.querySelector('#pm-skills-list .skill-row');
  firstSkill.click();
  await sleep(100);
  const firstChip = firstSkill.querySelector('.skill-file');
  if (firstChip) firstChip.click();
  check('1. 全局 Skill 点击可查看正文文件',
    await waitFor(() => $('pm-skill-viewbox').style.display !== 'none' && $('pm-skill-view').textContent.trim().length > 10, 4000),
    $('pm-skill-view').textContent.slice(0, 80));

  // 2) 全局 / 单书记忆保存、未选项目禁用、清空
  $('mem-global-text').value = 'e2e 全局记忆';
  $('mem-global-save').click();
  await waitFor(() => $('toast').textContent.includes('全局记忆已保存'), 3000);
  $('mem-book-text').value = 'e2e 本书记忆';
  $('mem-book-save').click();
  await waitFor(() => $('toast').textContent.includes('本书记忆已保存'), 3000);

  const mem1 = await origFetch('/agent/memory?book=' + encodeURIComponent(BOOK_KEY)).then((r) => r.json());
  check('2. 全局与单书记忆均落库且按书区分', mem1.global === 'e2e 全局记忆' && mem1.book === 'e2e 本书记忆', mem1);

  $('project-select').value = '';
  $('project-select').dispatchEvent(new Event('change', { bubbles: true }));
  check('未选项目（通用视角）时单书记忆输入框与保存键禁用',
    await waitFor(() => $('mem-book-text').disabled === true && $('mem-book-save').disabled === true, 4000),
    { textDisabled: $('mem-book-text').disabled, saveDisabled: $('mem-book-save').disabled });

  $('project-select').value = BOOK_KEY;
  $('project-select').dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => $('mem-book-save').disabled === false && $('mem-book-text').value === 'e2e 本书记忆', 4000);
  window.confirm = () => true;
  $('mem-book-clear').click();
  await waitFor(() => $('toast').textContent.includes('本书记忆已清空'), 3000);
  $('mem-global-clear').click();
  await waitFor(() => $('toast').textContent.includes('全局记忆已清空'), 3000);
  const mem2 = await origFetch('/agent/memory?book=' + encodeURIComponent(BOOK_KEY)).then((r) => r.json());
  check('清空后全局与单书记忆均归空', mem2.global === '' && mem2.book === '', mem2);

  // 3) 全局 / 单书提示词覆盖 + {format_rules} 校验 + PROMPTS_DIRTY 防冲
  await waitFor(() => !!$('prompt-base') && !!$('prompt-prefix'), 3000);
  $('prompt-base').value = 'missing placeholder';
  $('prompt-save').click();
  check('3. base 缺失 {format_rules} 时拦截并提示',
    await waitFor(() => $('toast').textContent.includes('{format_rules}'), 2500),
    $('toast').textContent);

  $('prompt-prefix').value = 'unsaved-dirty-draft';
  $('prompt-prefix').dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#side-nav button[data-tab="status"]').click();
  await waitFor(() => $('tab-status').classList.contains('active'), 2000);
  document.querySelector('#side-nav button[data-tab="prompts"]').click();
  await waitFor(() => $('tab-prompts').classList.contains('active'), 2000);
  await sleep(200);
  check('PROMPTS_DIRTY 保护：切 tab 往返不冲掉未保存草稿', $('prompt-prefix').value === 'unsaved-dirty-draft', $('prompt-prefix').value);

  $('prompt-scope').value = 'project';
  $('prompt-scope').dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => $('prompt-scope-info').textContent.includes(BOOK_KEY), 3000);
  $('prompt-prefix').value = '单书前缀';
  $('prompt-base').value = '单书主指令 {format_rules}';
  $('prompt-save').click();
  await waitFor(() => $('toast').textContent.includes('单书提示词覆盖已保存'), 3000);

  const prAfterSave = await origFetch('/prompts?book=' + encodeURIComponent(BOOK_KEY)).then((r) => r.json());
  const rowsAfterSave = prAfterSave.rows || [];
  check('单书提示词覆盖落库且不污染全局槽位',
    rowsAfterSave.some((r) => r.bookKey === BOOK_KEY && r.slot === 'prefix' && r.text === '单书前缀') &&
    rowsAfterSave.some((r) => r.bookKey === BOOK_KEY && r.slot === 'base' && r.text === '单书主指令 {format_rules}') &&
    !rowsAfterSave.some((r) => (r.bookKey || '') === '' && r.slot === 'prefix' && r.text === '单书前缀'),
    rowsAfterSave);

  $('prompt-clear').click();
  await waitFor(() => $('toast').textContent.includes('已清除覆盖'), 3000);
  const prAfterClear = await origFetch('/prompts?book=' + encodeURIComponent(BOOK_KEY)).then((r) => r.json());
  check('清除单书提示词覆盖成功',
    !(prAfterClear.rows || []).some((r) => r.bookKey === BOOK_KEY),
    prAfterClear.rows);

  out.notes.push('cleanup: 测试记忆/提示词/书籍记录将于 finally 清理');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
} finally {
  window.fetch = origFetch;
  window.confirm = origConfirm;
  try {
    await origFetch('/agent/memory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bookKey: '', action: 'clear' }) });
    await origFetch('/agent/memory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bookKey: BOOK_KEY, action: 'clear' }) });
    await origFetch('/prompts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'clear-all', bookKey: BOOK_KEY }) });
    await origFetch('/books', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'forget', key: BOOK_KEY }) });
  } catch (e) { out.notes.push('cleanup api error: ' + e.message); }
  if (origProject) localStorage.setItem('ntr-daemon-project', origProject);
  else localStorage.removeItem('ntr-daemon-project');
  if (typeof onProjectChange === 'function') onProjectChange(origProject || '');
}
return JSON.stringify(out, null, 1);
