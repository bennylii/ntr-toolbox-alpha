// daemon/ui/pool.js —— 端点池卡片、脏状态保护、校验与批量生成
let POOL_PROFILES = [];
const profileById = (id) => POOL_PROFILES.find((p) => p.id === (id || '')) || POOL_PROFILES[0] || { id: '', label: '默认', fields: [], endpoint: '' };

function markPoolDirty(dirty) {
  POOL_DIRTY = !!dirty;
  const badge = $('pool-dirty-badge');
  const discard = $('pool-discard');
  if (badge) badge.style.display = POOL_DIRTY ? '' : 'none';
  if (discard) discard.style.display = POOL_DIRTY ? '' : 'none';
  if (typeof updateSettingsSubtabBadges === 'function') updateSettingsSubtabBadges();
  if (typeof updateSideDirtyBadges === 'function') updateSideDirtyBadges();
}

function collectCardPayload(card) {
  const vals = {};
  for (const el of Array.from(card.querySelectorAll('[data-f^="pvalue:"]'))) {
    vals[el.dataset.f.slice(7)] = el.value;
  }
  return {
    id: card.dataset.id || '',
    model: ((card.querySelector('[data-f="model"]') || {}).value || '').trim(),
    endpoint: ((card.querySelector('[data-f="endpoint"]') || {}).value || '').trim(),
    key: (card.querySelector('[data-f="key"]') || {}).value || '',
    profile: {
      id: (card.querySelector('[data-f="profile"]') || {}).value || '',
      values: vals,
    },
  };
}

function workerCard(container, w) {
  const init = w || {};
  const isNew = !init.id;
  const isUnsaved = isNew || init.unsaved === true;
  const card = document.createElement('div');
  card.className = 'pool-card' + (init.off ? ' off' : '');
  card.dataset.unsaved = isUnsaved ? '1' : '0';
  card.dataset.modified = '0';
  if (init.id) card.dataset.id = init.id;
  const profileId = (init.profile && init.profile.id) || '';
  const values = (init.profile && init.profile.values) || {};

  const mkLabel = (text, control, spanCls) => {
    const lb = document.createElement('label');
    if (text) {
      const sp = document.createElement('span');
      if (spanCls) sp.className = spanCls;
      sp.textContent = text;
      lb.appendChild(sp);
    }
    lb.appendChild(control);
    return lb;
  };
  const mkSel = (f, items, value) => {
    const s = document.createElement('select');
    s.dataset.f = f;
    for (const it of items) {
      const op = document.createElement('option');
      op.value = it.value;
      op.textContent = it.label;
      if (String(it.value) === String(value)) op.selected = true;
      s.appendChild(op);
    }
    return s;
  };
  const mkInput = (f, ph, val, type) => {
    const i = document.createElement('input');
    i.type = type || 'text';
    i.dataset.f = f;
    i.placeholder = ph;
    if (val != null) i.value = val;
    return i;
  };

  const head = document.createElement('div');
  head.className = 'pool-head';
  const name = document.createElement('span');
  name.className = 'pool-name';
  name.textContent = init.id || init.model || '(未命名)';
  const on = document.createElement('input');
  on.type = 'checkbox';
  on.dataset.f = 'on';
  on.checked = !init.off;
  const spacer = document.createElement('span');
  spacer.className = 'pool-spacer';
  const test = document.createElement('button');
  test.className = 'btn ghost';
  test.textContent = '测试';
  test.title = '直发一次 ping（未保存/修改过/停用/池外的端点也能测）';
  const rename = document.createElement('button');
  rename.className = 'btn ghost';
  rename.textContent = '改名';
  rename.title = '显示名称是端点的关联键：改名会同步迁移停用状态与翻译/Agent/工作区选择';
  rename.disabled = isUnsaved;
  rename.addEventListener('click', async () => {
    if (card.dataset.unsaved === '1') return;
    const from = card.dataset.id;
    if (!from) return;
    if (POOL_DIRTY) { toast('端点池有未保存改动：先「保存端点池」再改名（改名会重载整池）', true); return; }
    const input = prompt('显示名称（翻译/Agent/工作区的选择会跟着迁移）', from);
    if (input == null) return;
    const to = input.trim();
    if (!to || to === from) return;
    if (to.length > 200) { toast('名称最长 200 字', true); return; }
    rename.disabled = true;
    try {
      await post('/settings/rename-worker', { from: from, to: to });
      card.dataset.id = to;
      name.textContent = to;
      markPoolDirty(false);
      toast('已改名：' + from + ' → ' + to + '（选择与停用态已迁移）');
      if (typeof loadSettings === 'function') loadSettings({ skipPool: false });
    } catch (e) { toast(e.message, true); rename.disabled = false; }
  });
  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = '删';
  del.addEventListener('click', () => { card.remove(); markPoolDirty(true); });
  head.append(name, mkLabel('启用', on));
  if (init.role) {
    const role = document.createElement('span');
    role.className = 'pool-badge';
    role.textContent = init.role;
    head.appendChild(role);
  }
  head.append(spacer, rename, test, del);
  card.appendChild(head);

  const stats = document.createElement('div');
  stats.className = 'muted';
  const fmtStats = (b) => (b
    ? ('请求 ' + (b.requests || 0) + ' / 失败 ' + (b.failures || 0) + (b.lastAt ? ' / 最近 ' + new Date(b.lastAt).toLocaleTimeString() : '') + (b.coolingMs > 0 ? ' / 冷却 ' + Math.ceil(b.coolingMs / 1000) + 's' : ''))
    : '未使用');
  stats.textContent = '协议 ' + (init.protocol || '—') + ' · 翻译 ' + fmtStats(init.translate) + ' · Agent ' + fmtStats(init.agent);
  card.appendChild(stats);
  const testOut = document.createElement('div');
  testOut.className = 'muted';
  testOut.dataset.f = 'testOut';
  card.appendChild(testOut);

  test.addEventListener('click', async () => {
    test.disabled = true;
    testOut.textContent = '测试中…';
    try {
      let r;
      if (card.dataset.unsaved === '1') {
        const payload = collectCardPayload(card);
        delete payload.id;
        r = await post('/workspace/test-worker', { worker: payload });
      } else if (card.dataset.modified === '1') {
        r = await post('/workspace/test-worker', { id: card.dataset.id, worker: collectCardPayload(card) });
      } else {
        r = await post('/workspace/test-worker', { id: card.dataset.id });
      }
      if (r.ok) testOut.innerHTML = '<span class="ok">通过</span> · ' + esc(r.model || '') + ' · ' + esc(r.protocol || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms · ' + esc(String(r.content || '').slice(0, 60));
      else testOut.innerHTML = '<span class="bad">失败：' + esc(r.error || '未知错误') + '</span>';
    } catch (e) {
      testOut.innerHTML = '<span class="bad">失败：' + esc(e.message || '未知错误') + '</span>';
    }
    test.disabled = false;
  });

  const fields = document.createElement('div');
  fields.className = 'pool-fields';
  const profileSel = mkSel('profile', POOL_PROFILES.map((p) => ({ value: p.id, label: p.label })), profileId);
  const extra = document.createElement('span');
  extra.dataset.f = 'profileFields';
  const conc = mkInput('concurrency', '', init.concurrency || 1, 'number');
  conc.min = '1';
  conc.max = '100';
  conc.style.width = '64px';
  conc.title = '仅记录；实际并发由下面的「翻译设置 / Agent 设置」决定';
  const endpoint = mkInput('endpoint', profileById(profileId).endpoint || 'https://…', init.endpoint, 'text');
  const model = mkInput('model', 'model 名', init.model, 'text');
  const keyPh = isUnsaved ? '新 key' : (init.key ? '保持 ' + init.key : '新 key');
  const keyVal = isUnsaved ? (init.key || '') : '';
  const key = mkInput('key', keyPh, keyVal, 'password');
  const preserve = document.createElement('input');
  preserve.type = 'checkbox';
  preserve.dataset.f = 'preserve';
  preserve.checked = Boolean(init.endpoint);
  preserve.title = '勾上以后切换接口格式不会重写端点';
  fields.append(
    mkLabel('接口格式', profileSel),
    extra,
    mkLabel('API端点', endpoint),
    mkLabel('模型', model),
    mkLabel('Key', key),
  );
  card.appendChild(fields);
  const subFields = document.createElement('div');
  subFields.className = 'pool-fields-sub muted';
  subFields.append(
    mkLabel('并发（仅记录）', conc, 'conc-muted'),
    mkLabel('保持端点', preserve),
  );
  card.appendChild(subFields);

  const markModified = () => {
    if (card.dataset.unsaved !== '1') card.dataset.modified = '1';
  };

  const paintExtra = () => {
    const p = profileById(profileSel.value);
    extra.innerHTML = '';
    for (const f of (p.fields || [])) {
      if (f.type !== 'select') continue;
      const sel = mkSel('pvalue:' + f.key, f.options, values[f.key]);
      if (f.key === 'thinking_format') sel.title = '自动识别按 API 端点与模型名选择；识别不准时可强制指定';
      sel.addEventListener('change', markModified);
      extra.appendChild(mkLabel(f.label, sel));
    }
    if (!endpoint.value.trim() && !preserve.checked) endpoint.value = p.endpoint || '';
  };
  profileSel.addEventListener('change', () => {
    if (!preserve.checked) endpoint.value = profileById(profileSel.value).endpoint || '';
    paintExtra();
    markModified();
  });
  endpoint.addEventListener('input', () => {
    preserve.checked = true;
    endpoint.style.borderColor = '';
    markModified();
  });
  model.addEventListener('input', () => {
    markModified();
    card.style.borderColor = '';
    model.style.borderColor = '';
    if (!isNew) return;
    const raw = model.value.trim();
    if (!raw) {
      name.textContent = '(未命名)';
      card.dataset.id = '';
      return;
    }
    const taken = new Set(
      Array.from(container.children)
        .filter((c) => c !== card)
        .map((c) => c.dataset.id || '')
        .filter(Boolean)
    );
    let unique = raw;
    let suffix = 2;
    while (taken.has(unique)) {
      unique = raw + ' (' + suffix + ')';
      suffix += 1;
    }
    name.textContent = unique;
    card.dataset.id = unique;
  });
  key.addEventListener('input', markModified);
  on.addEventListener('change', () => { card.classList.toggle('off', !on.checked); markPoolDirty(true); });
  card.addEventListener('input', () => { markPoolDirty(true); });
  card.addEventListener('change', () => { markPoolDirty(true); });
  paintExtra();

  container.appendChild(card);
  return card;
}

function collectWorkers(container) {
  const cards = Array.from(container.children);
  const out = [];
  const seenIds = new Map();
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    const get = (f) => card.querySelector('[data-f="' + f + '"]');
    const psel = get('profile');
    const vals = {};
    for (const el of Array.from(card.querySelectorAll('[data-f^="pvalue:"]'))) {
      vals[el.dataset.f.slice(7)] = el.value;
    }
    const onEl = get('on');
    const modelEl = get('model');
    const epEl = get('endpoint');
    const keyEl = get('key');
    const concEl = get('concurrency');
    const id = card.dataset.id || (modelEl && modelEl.value.trim()) || ('w' + i);
    card.style.borderColor = '';
    if (modelEl) modelEl.style.borderColor = '';
    if (epEl) epEl.style.borderColor = '';
    if (seenIds.has(id)) {
      const prevCard = seenIds.get(id);
      if (prevCard) prevCard.style.borderColor = 'var(--bad)';
      card.style.borderColor = 'var(--bad)';
      if (modelEl) { modelEl.style.borderColor = 'var(--bad)'; modelEl.focus(); }
      throw new Error('端点名称重复：' + id + '（请点击「改名」或修改模型名使其唯一）');
    }
    seenIds.set(id, card);
    const ep = epEl ? epEl.value.trim() : '';
    if (!ep || !isValidHttpUrl(ep)) {
      if (epEl) { epEl.style.borderColor = 'var(--bad)'; epEl.focus(); }
      throw new Error('端点「' + id + '」的 API 端点为空或不合法（须为 http:// 或 https://）');
    }
    out.push({
      id: id,
      model: modelEl ? modelEl.value.trim() : '',
      endpoint: ep,
      key: keyEl ? keyEl.value : '',
      concurrency: Math.max(1, Math.min(100, parseInt(concEl ? concEl.value : '1', 10) || 1)),
      profile: { id: psel ? psel.value : '', values: vals },
      off: onEl ? !onEl.checked : false,
    });
  }
  return out;
}

function fillWorkerSelect(id, workers, selected) {
  const el = $(id);
  if (!el) return '';
  const list = (workers || []).filter((w) => !w.off);
  el.innerHTML = '';
  if (list.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '（端点池为空）';
    el.appendChild(o);
    el.disabled = true;
    return '';
  }
  el.disabled = false;
  list.forEach((w) => {
    const o = document.createElement('option');
    o.value = w.id;
    o.textContent = w.model ? w.id + '（' + w.model + '）' : w.id;
    el.appendChild(o);
  });
  const hit = list.some((w) => w.id === selected) ? selected : list[0].id;
  el.value = hit;
  return hit;
}

function formatWorkerRoles(w, sel) {
  if (!w || w.off) return '';
  const roles = [];
  if (w.id === sel.translate) roles.push('翻译');
  if (w.id === sel.agent) roles.push('Agent');
  if (w.id === sel.workspaceOverride) roles.push('工作区');
  if (roles.length === 0) return '';
  if (roles.length === 1) return roles[0] + '端点';
  return roles.join(' + ');
}

function renderWorkers(pool, sel) {
  const listBox = $('pool-list');
  if (!listBox) return;
  listBox.innerHTML = '';
  (pool || []).forEach((w) => {
    workerCard(listBox, { ...w, role: formatWorkerRoles(w, sel || {}), unsaved: false });
  });
  markPoolDirty(false);
  if ($('pool-empty')) $('pool-empty').style.display = (pool || []).length === 0 ? '' : 'none';
}

function discardPoolChanges() {
  if (!POOL_DIRTY) return;
  if (!confirm('放弃未保存的端点池修改并从服务器重新加载？')) return;
  markPoolDirty(false);
  if (typeof loadSettings === 'function') loadSettings({ skipPool: false });
  toast('已放弃未保存的端点池修改');
}
