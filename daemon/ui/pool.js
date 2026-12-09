// daemon/ui/pool.js —— LinguaGacha 风格分组胶囊模型管理 + Magpie 兼容 + 弹窗编辑/远程拉取
let POOL_PROFILES = [];
let POOL_ITEMS = [];
let POOL_SEL = {};
let POOL_MAGPIE_CFG = { endpoint: 'http://127.0.0.1:3425/v1', key: '', keySet: false, protocol: '' };
let POOL_UID_SEQ = 0;
let POOL_MENU_UID = '';
let POOL_EDIT_CTX = null;
let POOL_MODELS_CTX = null;
let POOL_MAGPIE_CTX = { models: [], selected: new Set(), probing: false, url: '' };
let POOL_DRAG_UID = '';

const MAGPIE_DEFAULT_EP = 'http://127.0.0.1:3425/v1';
const MAGPIE_DEFAULT_ANTHROPIC_EP = 'http://127.0.0.1:3425';

const POOL_CATEGORIES = [
  {
    id: 'magpie',
    title: 'Magpie 本地网关',
    desc: '通过本机 yetone/magpie（默认 127.0.0.1:3425）统一路由与池化模型',
    accent: '#6b46c1',
    actionLabel: '⚡ 拉取 / 导入',
    defaultProfileId: '',
  },
  {
    id: 'openai',
    title: 'OpenAI 兼容',
    desc: '默认 OpenAI 兼容 / DeepSeek / OpenRouter / 本地 Ollama 等 Chat Completions 接口',
    accent: '#10a37f',
    actionLabel: '＋ 添加',
    defaultProfileId: '',
  },
  {
    id: 'responses',
    title: 'OpenAI Responses',
    desc: '兼容 OpenAI Responses API（/v1/responses）的模型',
    accent: '#0d9488',
    actionLabel: '＋ 添加',
    defaultProfileId: 'openai-responses',
  },
  {
    id: 'anthropic',
    title: 'Anthropic Claude',
    desc: '兼容 Anthropic Messages API（/v1/messages）的模型',
    accent: '#c25934',
    actionLabel: '＋ 添加',
    defaultProfileId: 'anthropic',
  },
  {
    id: 'gemini',
    title: 'Google Gemini',
    desc: '兼容 Gemini OpenAI 接口格式（/v1beta/openai）的模型',
    accent: '#1a73e8',
    actionLabel: '＋ 添加',
    defaultProfileId: 'gemini',
  },
];

const profileById = (id) => POOL_PROFILES.find((p) => p.id === (id || '')) || POOL_PROFILES[0] || { id: '', label: '默认', protocol: 'openai-completions', fields: [], endpoint: '' };

function markPoolDirty(dirty) {
  POOL_DIRTY = !!dirty;
  const badge = $('pool-dirty-badge');
  const discard = $('pool-discard');
  if (badge) badge.style.display = POOL_DIRTY ? '' : 'none';
  if (discard) discard.style.display = POOL_DIRTY ? '' : 'none';
  if (typeof updateSettingsSubtabBadges === 'function') updateSettingsSubtabBadges();
  if (typeof updateSideDirtyBadges === 'function') updateSideDirtyBadges();
}

function isMagpieEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint || '').trim());
    const hp = u.host.toLowerCase();
    if (hp === '127.0.0.1:3425' || hp === 'localhost:3425') return true;
    const savedEp = POOL_MAGPIE_CFG && POOL_MAGPIE_CFG.endpoint;
    if (savedEp) {
      const su = new URL(String(savedEp).trim());
      if (su.host && su.host.toLowerCase() !== '127.0.0.1:3425' && su.host.toLowerCase() !== 'localhost:3425') {
        if (hp === su.host.toLowerCase()) return true;
      }
    }
    return false;
  } catch { return false; }
}

function poolCategoryOf(item) {
  if (item && (item.useMagpieKey || isMagpieEndpoint(item.endpoint))) return 'magpie';
  const pid = String((item && item.profile && item.profile.id) || '');
  if (pid === 'openai-responses') return 'responses';
  if (pid === 'anthropic') return 'anthropic';
  if (pid === 'gemini') return 'gemini';
  return 'openai';
}

function previewRequestUrl(endpoint, profileId) {
  const raw = String(endpoint || '').trim();
  if (!raw) return '';
  const proto = (profileById(profileId) || {}).protocol || 'openai-completions';
  try {
    const u = new URL(raw);
    const search = u.search;
    u.search = '';
    let p = (u.pathname || '/').replace(/\/+$/, '');
    if (proto === 'anthropic-messages') {
      p = p.replace(/\/(?:v1\/)?messages$/, '').replace(/\/v1$/, '');
    } else {
      p = p.replace(/\/(?:chat\/completions|responses)$/, '');
      if (!p || p === '/') p = '/v1';
    }
    u.pathname = p || '/';
    const base = u.toString().replace(/\/$/, '');
    const suffix = proto === 'anthropic-messages' ? '/v1/messages'
      : (proto === 'openai-responses' ? '/responses' : '/chat/completions');
    return base + suffix + search;
  } catch { return ''; }
}

function uniqueWorkerId(base, excludeUid) {
  const raw = String(base || '').trim() || 'model';
  const taken = new Set(
    POOL_ITEMS
      .filter((it) => it._uid !== excludeUid)
      .map((it) => String(it.id || '').trim())
      .filter(Boolean),
  );
  let name = raw;
  let suffix = 2;
  while (taken.has(name)) {
    name = raw + ' (' + suffix + ')';
    suffix += 1;
  }
  return name;
}

function makePoolItem(raw, opts = {}) {
  const w = raw && typeof raw === 'object' ? raw : {};
  const isUnsaved = opts.unsaved !== undefined ? !!opts.unsaved : !w.id;
  const profId = String((w.profile && w.profile.id) || '');
  const prof = profileById(profId);
  return {
    _uid: 'w_' + (++POOL_UID_SEQ),
    id: String(w.id || w.model || ''),
    model: String(w.model || ''),
    endpoint: String(w.endpoint || ''),
    key: isUnsaved ? String(w.key || '') : '',
    keyHint: isUnsaved ? String(w.keyHint || '') : String(w.key || ''),
    concurrency: Math.max(1, Math.min(100, parseInt(w.concurrency || 1, 10) || 1)),
    profile: { id: profId, values: { ...((w.profile && w.profile.values) || {}) } },
    preserve: w.preserve !== undefined ? Boolean(w.preserve) : Boolean(w.endpoint),
    off: w.off === true,
    unsaved: isUnsaved,
    modified: opts.modified === true,
    copyKeyFrom: String(w.copyKeyFrom || ''),
    useMagpieKey: w.useMagpieKey === true,
    protocol: String(w.protocol || prof.protocol || 'openai-completions'),
    translate: w.translate || null,
    agent: w.agent || null,
    testResult: w.testResult || null,
  };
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

function formatPoolStatsLine(item) {
  const fmt = (b) => (b
    ? ('请求 ' + (b.requests || 0) + ' / 失败 ' + (b.failures || 0) +
      (b.lastAt ? ' / 最近 ' + new Date(b.lastAt).toLocaleTimeString() : '') +
      (b.coolingMs > 0 ? ' / 冷却 ' + Math.ceil(b.coolingMs / 1000) + 's' : ''))
    : '未使用');
  const proto = (profileById(item.profile && item.profile.id) || {}).protocol || item.protocol || '—';
  return '协议 ' + proto + ' · 翻译 ' + fmt(item.translate) + ' · Agent ' + fmt(item.agent);
}

function closePoolChipMenu() {
  const menu = $('pool-chip-menu');
  if (menu) menu.classList.remove('open');
  POOL_MENU_UID = '';
}

function openPoolChipMenu(uid, anchorEl) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  const menu = $('pool-chip-menu');
  if (!item || !menu) return;
  if (POOL_MENU_UID === uid && menu.classList.contains('open')) {
    closePoolChipMenu();
    return;
  }
  POOL_MENU_UID = uid;
  menu.innerHTML = '';

  const addItem = (label, opts, fn) => {
    const o = opts || {};
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lgm-menu-item' + (o.danger ? ' danger' : '');
    if (o.disabled) b.disabled = true;
    const sp = document.createElement('span');
    sp.textContent = label;
    b.appendChild(sp);
    if (o.hint) {
      const h = document.createElement('span');
      h.className = 'muted';
      h.style.fontSize = '10.5px';
      h.textContent = o.hint;
      b.appendChild(h);
    }
    b.addEventListener('click', () => {
      closePoolChipMenu();
      fn();
    });
    menu.appendChild(b);
  };
  const addSep = () => {
    const d = document.createElement('div');
    d.className = 'lgm-menu-sep';
    menu.appendChild(d);
  };

  addItem('基础设置…', { hint: item.unsaved ? '未保存' : '' }, () => openPoolEditModal(uid));
  addItem('测试连通性', { hint: 'ping' }, () => testPoolItem(uid));
  addItem(item.off ? '启用该模型' : '停用该模型', {}, () => {
    item.off = !item.off;
    markPoolDirty(true);
    renderPoolList();
    toast((item.id || '(未命名)') + (item.off ? ' 已停用（保存后生效）' : ' 已启用（保存后生效）'));
  });
  addItem('改名…', { disabled: item.unsaved ? false : POOL_DIRTY, hint: (!item.unsaved && POOL_DIRTY) ? '先保存' : '' }, () => renamePoolItem(uid));
  addItem('生成副本', {}, () => clonePoolItem(uid));
  addSep();
  addItem('删除模型', { danger: true }, () => {
    POOL_ITEMS = POOL_ITEMS.filter((x) => x._uid !== uid);
    markPoolDirty(true);
    renderPoolList();
  });

  menu.classList.add('open');
  if (anchorEl && anchorEl.getBoundingClientRect) {
    const r = anchorEl.getBoundingClientRect();
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 200;
    const left = Math.max(6, Math.min(window.innerWidth - mw - 8, r.left));
    const top = (r.bottom + 2 + mh <= window.innerHeight - 6)
      ? (r.bottom + 2)
      : Math.max(6, r.top - mh - 2);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }
}

function renderPoolList() {
  const listBox = $('pool-list');
  if (!listBox) return;
  closePoolChipMenu();
  listBox.innerHTML = '';
  const hasAny = POOL_ITEMS.length > 0;
  if ($('pool-empty')) $('pool-empty').style.display = hasAny ? 'none' : '';

  const grouped = new Map(POOL_CATEGORIES.map((c) => [c.id, []]));
  POOL_ITEMS.forEach((item) => {
    const catId = poolCategoryOf(item);
    (grouped.get(catId) || grouped.get('openai')).push(item);
  });

  POOL_CATEGORIES.forEach((cat) => {
    const items = grouped.get(cat.id) || [];
    const card = document.createElement('div');
    card.className = 'lgm-cat';
    card.dataset.cat = cat.id;

    const head = document.createElement('div');
    head.className = 'lgm-cat-head';

    const main = document.createElement('div');
    main.className = 'lgm-cat-main';
    const accent = document.createElement('div');
    accent.className = 'lgm-accent';
    accent.style.backgroundColor = cat.accent;
    const copy = document.createElement('div');
    copy.className = 'lgm-cat-copy';
    const title = document.createElement('div');
    title.className = 'lgm-cat-title';
    const titleText = document.createElement('span');
    titleText.textContent = cat.title;
    const cnt = document.createElement('span');
    cnt.className = 'ws-badge';
    cnt.textContent = items.length + ' 个';
    title.append(titleText, cnt);
    const desc = document.createElement('div');
    desc.className = 'lgm-cat-desc';
    desc.textContent = cat.desc;
    copy.append(title, desc);
    main.append(accent, copy);

    const actions = document.createElement('div');
    actions.className = 'lgm-cat-actions';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn ghost';
    addBtn.dataset.catAdd = cat.id;
    addBtn.textContent = cat.actionLabel;
    addBtn.addEventListener('click', () => {
      if (cat.id === 'magpie') openMagpieModal();
      else openPoolEditModal({ create: true, profileId: cat.defaultProfileId });
    });
    actions.appendChild(addBtn);

    head.append(main, actions);
    card.appendChild(head);

    const flow = document.createElement('div');
    flow.className = 'lgm-flow';
    if (items.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'lgm-flow-empty';
      empty.textContent = cat.id === 'magpie'
        ? '未接入 Magpie 模型（点右侧「拉取 / 导入」一键探测本机 127.0.0.1:3425）'
        : '暂无该协议模型（点右侧「添加」）';
      flow.appendChild(empty);
    } else {
      items.forEach((item) => {
        const chip = document.createElement('div');
        chip.className = 'lgm-chip';
        chip.dataset.uid = item._uid;
        chip.dataset.id = item.id || '';
        chip.dataset.unsaved = item.unsaved ? '1' : '0';
        chip.dataset.off = item.off ? '1' : '0';
        chip.draggable = true;

        const role = formatWorkerRoles(item, POOL_SEL || {});
        chip.title = (item.id || '(未命名)') + '\n' +
          (item.model ? '模型：' + item.model + '\n' : '') +
          formatPoolStatsLine(item) +
          (role ? '\n已分配：' + role : '') +
          '\n点击打开菜单 · 双击基础设置 · 左侧 ≡ 可拖拽排序';

        const drag = document.createElement('span');
        drag.className = 'lgm-drag';
        drag.textContent = '≡';
        drag.title = '拖拽调整顺序';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lgm-chip-btn';
        btn.dataset.uid = item._uid;

        const dot = document.createElement('span');
        dot.className = 'lgm-dot ' + (item.off ? 'off' : (item.testResult ? (item.testResult.ok ? 'ok' : 'bad') : 'on'));
        btn.appendChild(dot);

        const nm = document.createElement('span');
        nm.className = 'lgm-chip-name';
        nm.textContent = item.id || item.model || '(未命名)';
        btn.appendChild(nm);

        if (item.model && item.model !== item.id) {
          const md = document.createElement('span');
          md.className = 'lgm-chip-model';
          md.textContent = item.model;
          btn.appendChild(md);
        }
        if (role) {
          const rb = document.createElement('span');
          rb.className = 'pool-badge';
          rb.textContent = role;
          btn.appendChild(rb);
        }
        if (item.off) {
          const ob = document.createElement('span');
          ob.className = 'pool-badge off';
          ob.textContent = '停用';
          btn.appendChild(ob);
        } else if (item.unsaved) {
          const ub = document.createElement('span');
          ub.className = 'ws-badge warn';
          ub.textContent = '未保存';
          btn.appendChild(ub);
        }
        if (item.testResult) {
          const tb = document.createElement('span');
          tb.className = 'ws-badge ' + (item.testResult.ok ? 'ok' : 'bad');
          tb.textContent = item.testResult.ok ? '通过' : '失败';
          btn.appendChild(tb);
        }

        const caret = document.createElement('span');
        caret.className = 'lgm-chip-caret';
        caret.textContent = '▾';
        btn.appendChild(caret);

        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openPoolChipMenu(item._uid, chip);
        });
        btn.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          closePoolChipMenu();
          openPoolEditModal(item._uid);
        });

        chip.addEventListener('dragstart', (ev) => {
          POOL_DRAG_UID = item._uid;
          closePoolChipMenu();
          if (ev.dataTransfer) {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', item._uid);
          }
        });
        chip.addEventListener('dragend', () => {
          POOL_DRAG_UID = '';
          listBox.querySelectorAll('.lgm-drop').forEach((x) => x.classList.remove('lgm-drop'));
        });
        chip.addEventListener('dragover', (ev) => {
          if (!POOL_DRAG_UID || POOL_DRAG_UID === item._uid) return;
          ev.preventDefault();
          chip.classList.add('lgm-drop');
        });
        chip.addEventListener('dragleave', () => chip.classList.remove('lgm-drop'));
        chip.addEventListener('drop', (ev) => {
          ev.preventDefault();
          chip.classList.remove('lgm-drop');
          const fromIdx = POOL_ITEMS.findIndex((x) => x._uid === POOL_DRAG_UID);
          const toIdx = POOL_ITEMS.findIndex((x) => x._uid === item._uid);
          if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
          const [moved] = POOL_ITEMS.splice(fromIdx, 1);
          POOL_ITEMS.splice(toIdx, 0, moved);
          markPoolDirty(true);
          renderPoolList();
        });

        chip.append(drag, btn);
        flow.appendChild(chip);
      });
    }
    card.appendChild(flow);
    listBox.appendChild(card);
  });
}

async function testPoolItem(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return null;
  toast('正在测试 ' + (item.id || item.model || '(未命名)') + '…');
  try {
    let r;
    const payload = {
      id: item.id,
      model: item.model,
      endpoint: item.endpoint,
      key: item.key,
      profile: item.profile,
      copyKeyFrom: item.copyKeyFrom || undefined,
      useMagpieKey: item.useMagpieKey || undefined,
    };
    if (item.unsaved) {
      delete payload.id;
      r = await post('/workspace/test-worker', { worker: payload });
    } else if (item.modified) {
      r = await post('/workspace/test-worker', { id: item.id, worker: payload });
    } else {
      r = await post('/workspace/test-worker', { id: item.id });
    }
    const summary = r.ok
      ? ('通过 · ' + (r.model || '') + ' · ' + (r.protocol || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms · ' + String(r.content || '').slice(0, 60))
      : ('失败：' + (r.error || '未知错误'));
    item.testResult = { ok: r.ok === true, text: summary };
    renderPoolList();
    toast((item.id || '端点') + '：' + summary, !r.ok);
    return item.testResult;
  } catch (e) {
    const summary = '失败：' + ((e && e.message) || '未知错误');
    item.testResult = { ok: false, text: summary };
    renderPoolList();
    toast((item.id || '端点') + '：' + summary, true);
    return item.testResult;
  }
}

async function renamePoolItem(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return false;
  if (!item.unsaved && POOL_DIRTY) {
    toast('端点池有未保存改动：先「保存端点池」再改名（改名会重载整池）', true);
    return false;
  }
  const from = item.id || '';
  const input = prompt('显示名称（翻译/Agent/工作区的选择会跟着迁移）', from);
  if (input == null) return false;
  const to = input.trim();
  if (!to || to === from) return false;
  if (to.length > 200) { toast('名称最长 200 字', true); return false; }

  if (item.unsaved) {
    if (POOL_ITEMS.some((x) => x._uid !== uid && x.id === to)) {
      toast('已存在同名端点：' + to, true);
      return false;
    }
    item.id = to;
    markPoolDirty(true);
    renderPoolList();
    toast('已改为：' + to);
    return true;
  }
  try {
    await post('/settings/rename-worker', { from, to });
    item.id = to;
    markPoolDirty(false);
    toast('已改名：' + from + ' → ' + to + '（选择与停用态已迁移）');
    if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
    const reloaded = POOL_ITEMS.find((x) => x.id === to);
    if (reloaded && POOL_EDIT_CTX && (POOL_EDIT_CTX.uid === uid || POOL_EDIT_CTX.savedId === from)) {
      POOL_EDIT_CTX.uid = reloaded._uid;
      POOL_EDIT_CTX.savedId = reloaded.id;
    }
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

function clonePoolItem(uid) {
  const src = POOL_ITEMS.find((x) => x._uid === uid);
  if (!src) return null;
  const copyId = uniqueWorkerId(src.id || src.model || 'model', '');
  const clone = makePoolItem({
    id: copyId,
    model: src.model,
    endpoint: src.endpoint,
    key: src.key || '',
    keyHint: src.keyHint || '',
    concurrency: src.concurrency,
    profile: { id: src.profile.id, values: { ...src.profile.values } },
    preserve: src.preserve,
    off: src.off,
    copyKeyFrom: !src.key ? (src.unsaved ? src.copyKeyFrom : src.id) : '',
    useMagpieKey: !src.key && !src.copyKeyFrom && src.useMagpieKey,
  }, { unsaved: true, modified: true });
  const idx = POOL_ITEMS.findIndex((x) => x._uid === uid);
  if (idx >= 0) POOL_ITEMS.splice(idx + 1, 0, clone);
  else POOL_ITEMS.push(clone);
  markPoolDirty(true);
  renderPoolList();
  toast('已生成副本：' + copyId + '（记得保存端点池）');
  return clone;
}

function paintEditProfileFields(profileId, values) {
  const box = $('pe-profile-fields');
  if (!box) return;
  box.innerHTML = '';
  const p = profileById(profileId);
  for (const f of (p.fields || [])) {
    if (f.type !== 'select') continue;
    const lb = document.createElement('label');
    const sp = document.createElement('span');
    sp.textContent = f.label;
    const sel = document.createElement('select');
    sel.dataset.peField = f.key;
    for (const opt of (f.options || [])) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (String(opt.value) === String((values && values[f.key]) || '')) o.selected = true;
      sel.appendChild(o);
    }
    if (f.key === 'thinking_format') sel.title = '自动识别按 API 端点与模型名选择；识别不准时可强制指定';
    lb.append(sp, sel);
    box.appendChild(lb);
  }
}

function updateEditReqUrlPreview() {
  const el = $('pe-req-url');
  if (!el) return;
  const full = previewRequestUrl($('pe-endpoint').value.trim(), $('pe-profile').value);
  el.textContent = full ? ('实际请求：' + full) : '请输入合法的 http:// 或 https:// 接口地址';
}

function openPoolEditModal(uidOrOpts) {
  const modal = $('pool-edit-modal');
  if (!modal) return;
  const isCreate = Boolean(uidOrOpts && typeof uidOrOpts === 'object' && uidOrOpts.create);
  const item = isCreate ? null : POOL_ITEMS.find((x) => x._uid === uidOrOpts);
  if (!isCreate && !item) return;

  const initProfileId = isCreate
    ? String(uidOrOpts.profileId || '')
    : String((item.profile && item.profile.id) || '');
  const defEp = (profileById(initProfileId) || {}).endpoint || '';
  const initEp = isCreate ? String(uidOrOpts.endpoint || defEp) : item.endpoint;
  const isUnsaved = isCreate || item.unsaved;

  POOL_EDIT_CTX = {
    create: isCreate,
    uid: item ? item._uid : '',
    savedId: (!isCreate && !item.unsaved) ? item.id : '',
    copyKeyFrom: item ? item.copyKeyFrom : '',
    useMagpieKey: item ? item.useMagpieKey : false,
    idAuto: isCreate || (!item.id || item.id === item.model),
    lastAutoModelId: isCreate ? '' : item.id,
  };

  $('pe-title').textContent = isCreate ? '新增模型端点' : ('模型基础设置 · ' + (item.id || '(未命名)'));
  const pSel = $('pe-profile');
  pSel.innerHTML = '';
  POOL_PROFILES.forEach((p) => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label;
    if (p.id === initProfileId) o.selected = true;
    pSel.appendChild(o);
  });

  const idEl = $('pe-id');
  idEl.value = isCreate ? '' : (item.id || '');
  idEl.readOnly = !isUnsaved;
  idEl.title = isUnsaved ? '显示名称也是翻译/Agent/工作区的选择键' : '已保存端点请点右侧「改名」原子迁移';
  const renameBtn = $('pe-rename-btn');
  if (renameBtn) {
    renameBtn.style.display = isUnsaved ? 'none' : '';
    renameBtn.disabled = POOL_DIRTY;
  }

  $('pe-on').checked = isCreate ? true : !item.off;
  $('pe-conc').value = isCreate ? 1 : (item.concurrency || 1);
  $('pe-preserve').checked = isCreate ? Boolean(uidOrOpts.endpoint) : Boolean(item.preserve);
  $('pe-endpoint').value = initEp || '';
  $('pe-model').value = isCreate ? String(uidOrOpts.model || '') : (item.model || '');

  const keyEl = $('pe-key');
  keyEl.type = 'password';
  if ($('pe-key-toggle')) $('pe-key-toggle').textContent = '显示';
  keyEl.value = isCreate ? String(uidOrOpts.key || '') : (item.key || '');
  keyEl.placeholder = isUnsaved
    ? (item && item.copyKeyFrom ? '继承原端点 key（可留空或新填）' : (item && item.useMagpieKey ? '继承 Magpie key（可留空或新填）' : '输入 API Key'))
    : (item.keyHint ? ('保持 ' + item.keyHint) : '留空保持原值');

  paintEditProfileFields(initProfileId, item ? item.profile.values : {});
  updateEditReqUrlPreview();
  $('pe-stats').textContent = item ? formatPoolStatsLine(item) : '新端点（尚未保存）';
  const out = $('pe-test-out');
  if (out) {
    if (item && item.testResult) {
      out.innerHTML = '<span class="' + (item.testResult.ok ? 'ok' : 'bad') + '">' + esc(item.testResult.text) + '</span>';
    } else {
      out.textContent = '';
    }
  }
  $('pe-foot-hint').textContent = isCreate ? '点「确定」加入草稿，或「确定并保存」直接生效' : (isUnsaved ? '未保存条目' : '已保存条目');

  modal.classList.add('open');
  (isCreate ? $('pe-model') : $('pe-endpoint')).focus();
}

function closePoolEditModal() {
  const modal = $('pool-edit-modal');
  if (modal) modal.classList.remove('open');
  POOL_EDIT_CTX = null;
}

function readPoolEditPayload() {
  const ep = $('pe-endpoint').value.trim();
  if (!ep || !isValidHttpUrl(ep)) {
    $('pe-endpoint').focus();
    throw new Error('API 端点为空或不合法（须为 http:// 或 https://）');
  }
  const model = $('pe-model').value.trim();
  const profileId = $('pe-profile').value || '';
  const values = {};
  document.querySelectorAll('#pe-profile-fields select[data-pe-field]').forEach((s) => {
    values[s.dataset.peField] = s.value;
  });
  const ctx = POOL_EDIT_CTX || {};
  const rawId = $('pe-id').value.trim();
  const id = rawId || uniqueWorkerId(model || 'model', ctx.uid || '');
  const dup = POOL_ITEMS.find((x) => x._uid !== ctx.uid && x.id === id);
  if (dup) {
    $('pe-id').focus();
    throw new Error('端点名称重复：' + id + '（请修改显示名称）');
  }
  return {
    id,
    model,
    endpoint: ep,
    key: $('pe-key').value || '',
    concurrency: Math.max(1, Math.min(100, parseInt($('pe-conc').value || '1', 10) || 1)),
    profile: { id: profileId, values },
    preserve: $('pe-preserve').checked,
    off: !$('pe-on').checked,
    copyKeyFrom: ctx.copyKeyFrom || '',
    useMagpieKey: ctx.useMagpieKey === true,
  };
}

function applyPoolEditModal() {
  if (!POOL_EDIT_CTX) return false;
  let data;
  try { data = readPoolEditPayload(); } catch (e) { toast(e.message, true); return false; }

  if (POOL_EDIT_CTX.create) {
    const created = makePoolItem(data, { unsaved: true, modified: true });
    POOL_ITEMS.push(created);
  } else {
    const item = POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid);
    if (!item) return false;
    if (item.unsaved) item.id = data.id;
    item.model = data.model;
    item.endpoint = data.endpoint;
    item.key = data.key;
    item.concurrency = data.concurrency;
    item.profile = data.profile;
    item.preserve = data.preserve;
    item.off = data.off;
    item.modified = true;
    item.protocol = (profileById(data.profile.id) || {}).protocol || item.protocol;
    if (data.key) { item.copyKeyFrom = ''; item.useMagpieKey = false; }
  }
  markPoolDirty(true);
  renderPoolList();
  closePoolEditModal();
  return true;
}

function closeModelsSelectorModal() {
  const m = $('pool-models-modal');
  if (m) m.classList.remove('open');
  POOL_MODELS_CTX = null;
}

function renderModelsSelectorList() {
  const listEl = $('pm-list');
  const btn = $('pm-confirm');
  if (!listEl || !POOL_MODELS_CTX) return;
  const q = ($('pm-search') ? $('pm-search').value : '').trim().toLowerCase();
  const filtered = q
    ? POOL_MODELS_CTX.models.filter((m) => m.id.toLowerCase().includes(q) || (m.ownedBy && m.ownedBy.toLowerCase().includes(q)))
    : POOL_MODELS_CTX.models;
  listEl.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = POOL_MODELS_CTX.models.length === 0 ? '服务端返回的模型列表为空' : '没有匹配的模型';
    listEl.appendChild(empty);
  } else {
    filtered.forEach((m) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lgm-selector-item' + (m.id === POOL_MODELS_CTX.selected ? ' sel' : '');
      b.textContent = m.id;
      if (m.ownedBy) b.title = m.ownedBy;
      b.addEventListener('click', () => {
        POOL_MODELS_CTX.selected = m.id;
        renderModelsSelectorList();
      });
      b.addEventListener('dblclick', () => {
        POOL_MODELS_CTX.selected = m.id;
        confirmModelsSelector();
      });
      listEl.appendChild(b);
    });
  }
  if ($('pm-count')) $('pm-count').textContent = '共 ' + POOL_MODELS_CTX.models.length + ' 个（显示 ' + filtered.length + '）';
  if (btn) btn.disabled = !POOL_MODELS_CTX.selected;
}

function confirmModelsSelector() {
  if (!POOL_MODELS_CTX || !POOL_MODELS_CTX.selected) return;
  const cb = POOL_MODELS_CTX.onPick;
  const val = POOL_MODELS_CTX.selected;
  closeModelsSelectorModal();
  if (typeof cb === 'function') cb(val);
}

async function openModelsSelectorModal({ id, copyKeyFrom, useMagpieKey, endpoint, key, profileId, currentModel, onPick }) {
  const modal = $('pool-models-modal');
  if (!modal) return;
  if (!endpoint || !isValidHttpUrl(endpoint)) {
    toast('先填写合法的 http:// 或 https:// API 端点', true);
    return;
  }
  const reqSeq = ((POOL_MODELS_CTX && POOL_MODELS_CTX.seq) || 0) + 1;
  POOL_MODELS_CTX = { seq: reqSeq, models: [], selected: currentModel || '', onPick };
  if ($('pm-search')) $('pm-search').value = '';
  $('pm-status').textContent = '正在从服务端拉取模型目录…';
  $('pm-status').className = 'muted';
  if ($('pm-count')) $('pm-count').textContent = '';
  $('pm-list').innerHTML = '<div class="muted">加载中…</div>';
  $('pm-confirm').disabled = true;
  modal.classList.add('open');

  try {
    const r = await post('/models/list', {
      id: id || '',
      copyKeyFrom: copyKeyFrom || '',
      useMagpieSavedKey: Boolean(useMagpieKey),
      endpoint,
      key: key || '',
      profileId: profileId || '',
    });
    if (!POOL_MODELS_CTX || POOL_MODELS_CTX.seq !== reqSeq || !modal.classList.contains('open')) return;
    POOL_MODELS_CTX.models = Array.isArray(r.models) ? r.models : [];
    if (!POOL_MODELS_CTX.models.some((m) => m.id === POOL_MODELS_CTX.selected) && POOL_MODELS_CTX.models[0]) {
      POOL_MODELS_CTX.selected = POOL_MODELS_CTX.models[0].id;
    }
    $('pm-status').textContent = '已获取 ' + POOL_MODELS_CTX.models.length + ' 个模型 · ' + (r.url || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms';
    $('pm-status').className = 'ok';
    renderModelsSelectorList();
    $('pm-search')?.focus();
  } catch (e) {
    if (!POOL_MODELS_CTX || POOL_MODELS_CTX.seq !== reqSeq) return;
    $('pm-status').textContent = '拉取失败：' + e.message;
    $('pm-status').className = 'bad';
    $('pm-list').innerHTML = '<div class="bad">' + esc(e.message) + '</div>';
  }
}

function closeMagpieModal() {
  const modal = $('pool-magpie-modal');
  if (modal) modal.classList.remove('open');
}

function isAlreadyInPoolFromMagpie(ep, modelId) {
  const epClean = String(ep || '').trim().replace(/\/+$/, '');
  return POOL_ITEMS.some((it) => it.model === modelId && String(it.endpoint || '').trim().replace(/\/+$/, '') === epClean);
}

function renderMagpieModelsList() {
  const box = $('mp-list');
  if (!box) return;
  const q = ($('mp-search') ? $('mp-search').value : '').trim().toLowerCase();
  const ep = $('mp-endpoint') ? $('mp-endpoint').value.trim() : '';
  const all = POOL_MAGPIE_CTX.models || [];
  const filtered = q ? all.filter((m) => m.id.toLowerCase().includes(q) || (m.ownedBy && m.ownedBy.toLowerCase().includes(q))) : all;

  box.innerHTML = '';
  if (all.length === 0) {
    const emp = document.createElement('div');
    emp.className = 'muted';
    emp.style.padding = '8px';
    emp.textContent = '暂无列表：请先点击「探测并拉取模型」。';
    box.appendChild(emp);
  } else if (filtered.length === 0) {
    const emp = document.createElement('div');
    emp.className = 'muted';
    emp.style.padding = '8px';
    emp.textContent = '没有匹配的模型';
    box.appendChild(emp);
  } else {
    filtered.forEach((m) => {
      const exists = isAlreadyInPoolFromMagpie(ep, m.id);
      const row = document.createElement('label');
      row.className = 'lgm-mp-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = POOL_MAGPIE_CTX.selected.has(m.id);
      cb.addEventListener('change', () => {
        if (cb.checked) POOL_MAGPIE_CTX.selected.add(m.id);
        else POOL_MAGPIE_CTX.selected.delete(m.id);
        updateMagpieButtons();
      });
      const code = document.createElement('code');
      code.textContent = m.id;
      row.append(cb, code);
      if (m.ownedBy) {
        const own = document.createElement('span');
        own.className = 'muted';
        own.textContent = m.ownedBy;
        row.appendChild(own);
      }
      if (exists) {
        const ex = document.createElement('span');
        ex.className = 'ws-badge';
        ex.style.marginLeft = 'auto';
        ex.textContent = '已在池中';
        row.appendChild(ex);
      }
      box.appendChild(row);
    });
  }
  updateMagpieButtons();
}

function updateMagpieButtons() {
  const nSel = POOL_MAGPIE_CTX.selected.size;
  const nAll = (POOL_MAGPIE_CTX.models || []).length;
  if ($('mp-count')) $('mp-count').textContent = nAll > 0 ? ('已选 ' + nSel + ' / 共 ' + nAll + ' 个模型') : '未拉取';
  if ($('mp-import')) $('mp-import').disabled = nSel === 0;
  if ($('mp-import-save')) $('mp-import-save').disabled = nSel === 0;
}

function openMagpieModal() {
  const modal = $('pool-magpie-modal');
  if (!modal) return;
  const pSel = $('mp-profile');
  pSel.innerHTML = '';
  POOL_PROFILES.forEach((p) => {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label;
    if (p.id === (POOL_MAGPIE_CFG.protocol || '')) o.selected = true;
    pSel.appendChild(o);
  });
  $('mp-endpoint').value = POOL_MAGPIE_CFG.endpoint || MAGPIE_DEFAULT_EP;
  const keyEl = $('mp-key');
  if (POOL_MAGPIE_CFG.keySet && POOL_MAGPIE_CFG.key) {
    keyEl.value = '';
    keyEl.placeholder = '保持 ' + POOL_MAGPIE_CFG.key + '（留空使用已存 Key）';
  } else {
    keyEl.value = 'magpie';
    keyEl.placeholder = '默认 magpie';
  }
  if ($('mp-search')) $('mp-search').value = '';
  $('mp-status').className = 'muted';
  $('mp-status').textContent = '点击「探测并拉取模型」检查本机 Magpie 服务并读取可用模型目录。';
  renderMagpieModelsList();
  modal.classList.add('open');
  $('mp-probe')?.focus();
}

async function probeMagpieModels() {
  const ep = $('mp-endpoint').value.trim();
  const profileId = $('mp-profile').value || '';
  const key = $('mp-key').value;
  if (!ep || !isValidHttpUrl(ep)) {
    toast('Magpie 网关地址不合法（须为 http:// 或 https://）', true);
    $('mp-endpoint').focus();
    return;
  }
  $('mp-probe').disabled = true;
  $('mp-status').className = 'muted';
  $('mp-status').textContent = '正在探测 Magpie（' + ep + '）…';
  try {
    const r = await post('/models/list', {
      endpoint: ep,
      key,
      profileId,
      useMagpieSavedKey: true,
      timeoutMs: 5000,
    });
    const list = Array.isArray(r.models) ? r.models : [];
    POOL_MAGPIE_CTX.models = list;
    POOL_MAGPIE_CTX.url = r.url || ep;
    const unimported = list.filter((m) => !isAlreadyInPoolFromMagpie(ep, m.id));
    POOL_MAGPIE_CTX.selected = new Set((unimported.length > 0 ? unimported : []).map((m) => m.id));
    $('mp-status').className = 'ok';
    $('mp-status').textContent = 'Magpie 在线 · ' + list.length + ' 个模型 · ' + (Number(r.latencyMs) || 0) + 'ms · ' + (r.url || '');
    renderMagpieModelsList();
    // 后台记住用户的 Magpie 地址/协议/key，不影响端点池草稿态
    try {
      await post('/settings', { magpie: { endpoint: ep, protocol: profileId, key } });
      POOL_MAGPIE_CFG = {
        endpoint: ep,
        protocol: profileId,
        key: (key && !key.includes('…')) ? (key.length <= 8 ? key.slice(0, 2) + '…' : key.slice(0, 4) + '…' + key.slice(-2)) : POOL_MAGPIE_CFG.key,
        keySet: true,
      };
    } catch { /* 保存提示忽略 */ }
  } catch (e) {
    POOL_MAGPIE_CTX.models = [];
    POOL_MAGPIE_CTX.selected = new Set();
    $('mp-status').className = 'bad';
    $('mp-status').textContent = '探测失败：' + e.message + '（请确认 Magpie 本地网关已启动，默认端口 3425）';
    renderMagpieModelsList();
  } finally {
    $('mp-probe').disabled = false;
  }
}

function importSelectedMagpieModels(andSave) {
  const pickedIds = Array.from(POOL_MAGPIE_CTX.selected);
  if (pickedIds.length === 0) return;
  const ep = $('mp-endpoint').value.trim();
  if (!ep || !isValidHttpUrl(ep)) {
    toast('Magpie 网关地址不合法', true);
    return;
  }
  const profileId = $('mp-profile').value || '';
  const prefix = $('mp-prefix') ? $('mp-prefix').value : 'magpie/';
  const rawKey = $('mp-key').value;
  const explicitKey = (rawKey && !rawKey.includes('…')) ? rawKey : '';

  pickedIds.forEach((modelId) => {
    const id = uniqueWorkerId((prefix || '') + modelId, '');
    POOL_ITEMS.push(makePoolItem({
      id,
      model: modelId,
      endpoint: ep,
      key: explicitKey,
      keyHint: explicitKey ? '' : (POOL_MAGPIE_CFG.key || 'ma…'),
      concurrency: 1,
      profile: { id: profileId, values: {} },
      preserve: true,
      off: false,
      useMagpieKey: !explicitKey,
    }, { unsaved: true, modified: true }));
  });
  markPoolDirty(true);
  renderPoolList();
  closeMagpieModal();
  if (andSave) {
    $('pool-save')?.click();
  } else {
    toast('已导入 ' + pickedIds.length + ' 个 Magpie 模型到草稿（记得点「保存端点池」）');
  }
}

function collectWorkers() {
  const out = [];
  const seenIds = new Map();
  for (let i = 0; i < POOL_ITEMS.length; i += 1) {
    const item = POOL_ITEMS[i];
    const id = String(item.id || item.model || '').trim() || ('w' + i);
    if (seenIds.has(id)) {
      throw new Error('端点名称重复：' + id + '（请点击「改名」或修改模型名使其唯一）');
    }
    seenIds.set(id, item);
    const ep = String(item.endpoint || '').trim();
    if (!ep || !isValidHttpUrl(ep)) {
      throw new Error('端点「' + id + '」的 API 端点为空或不合法（须为 http:// 或 https://）');
    }
    const payload = {
      id,
      model: String(item.model || '').trim(),
      endpoint: ep,
      key: String(item.key || ''),
      concurrency: Math.max(1, Math.min(100, parseInt(item.concurrency || '1', 10) || 1)),
      profile: {
        id: String((item.profile && item.profile.id) || ''),
        values: { ...((item.profile && item.profile.values) || {}) },
      },
      off: item.off === true,
    };
    if (item.copyKeyFrom && !payload.key) payload.copyKeyFrom = item.copyKeyFrom;
    if (item.useMagpieKey && !payload.key) payload.useMagpieKey = true;
    out.push(payload);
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

function renderWorkers(pool, sel) {
  POOL_SEL = sel || {};
  POOL_ITEMS = (pool || []).map((w) => makePoolItem(w, { unsaved: false, modified: false }));
  renderPoolList();
  markPoolDirty(false);
}

function discardPoolChanges() {
  if (!POOL_DIRTY) return;
  if (!confirm('放弃未保存的端点池修改并从服务器重新加载？')) return;
  markPoolDirty(false);
  if (typeof loadSettings === 'function') loadSettings({ skipPool: false });
  toast('已放弃未保存的端点池修改');
}

function initPoolModalEvents() {
  if ($('pool-magpie-open')) $('pool-magpie-open').addEventListener('click', openMagpieModal);

  $('pe-close')?.addEventListener('click', closePoolEditModal);
  $('pe-cancel')?.addEventListener('click', closePoolEditModal);
  $('pool-edit-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('pool-edit-modal')) closePoolEditModal();
  });
  $('pe-profile')?.addEventListener('change', () => {
    const p = profileById($('pe-profile').value);
    if (!$('pe-preserve').checked) $('pe-endpoint').value = p.endpoint || '';
    const vals = {};
    document.querySelectorAll('#pe-profile-fields select[data-pe-field]').forEach((s) => { vals[s.dataset.peField] = s.value; });
    paintEditProfileFields($('pe-profile').value, vals);
    updateEditReqUrlPreview();
  });
  $('pe-endpoint')?.addEventListener('input', () => {
    $('pe-preserve').checked = true;
    updateEditReqUrlPreview();
  });
  $('pe-id')?.addEventListener('input', () => {
    if (POOL_EDIT_CTX) POOL_EDIT_CTX.idAuto = false;
  });
  $('pe-model')?.addEventListener('input', () => {
    if (!POOL_EDIT_CTX || !POOL_EDIT_CTX.create) return;
    const raw = $('pe-model').value.trim();
    if (POOL_EDIT_CTX.idAuto || !$('pe-id').value.trim()) {
      $('pe-id').value = raw ? uniqueWorkerId(raw, POOL_EDIT_CTX.uid) : '';
      POOL_EDIT_CTX.idAuto = true;
    }
  });
  $('pe-key-toggle')?.addEventListener('click', () => {
    const k = $('pe-key');
    if (!k) return;
    const show = k.type === 'password';
    k.type = show ? 'text' : 'password';
    $('pe-key-toggle').textContent = show ? '隐藏' : '显示';
  });
  $('pe-rename-btn')?.addEventListener('click', async () => {
    if (!POOL_EDIT_CTX || !POOL_EDIT_CTX.uid) return;
    const ok = await renamePoolItem(POOL_EDIT_CTX.uid);
    if (ok) {
      const it = POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid);
      if (it) {
        POOL_EDIT_CTX.savedId = it.id;
        $('pe-id').value = it.id;
        $('pe-title').textContent = '模型基础设置 · ' + it.id;
      }
    }
  });
  $('pe-fetch-models')?.addEventListener('click', () => {
    if (!POOL_EDIT_CTX) return;
    openModelsSelectorModal({
      id: POOL_EDIT_CTX.savedId || '',
      copyKeyFrom: POOL_EDIT_CTX.copyKeyFrom || '',
      useMagpieKey: POOL_EDIT_CTX.useMagpieKey === true,
      endpoint: $('pe-endpoint').value.trim(),
      key: $('pe-key').value,
      profileId: $('pe-profile').value,
      currentModel: $('pe-model').value.trim(),
      onPick: (modelId) => {
        $('pe-model').value = modelId;
        if (POOL_EDIT_CTX && POOL_EDIT_CTX.create && (POOL_EDIT_CTX.idAuto || !$('pe-id').value.trim())) {
          $('pe-id').value = uniqueWorkerId(modelId, POOL_EDIT_CTX.uid);
          POOL_EDIT_CTX.idAuto = true;
        }
      },
    });
  });
  $('pe-test')?.addEventListener('click', async () => {
    if (!POOL_EDIT_CTX) return;
    let payload;
    try { payload = readPoolEditPayload(); } catch (e) { toast(e.message, true); return; }
    $('pe-test').disabled = true;
    $('pe-test-out').className = 'muted';
    $('pe-test-out').textContent = '测试中…';
    try {
      const body = POOL_EDIT_CTX.savedId
        ? { id: POOL_EDIT_CTX.savedId, worker: payload }
        : { worker: { ...payload, id: undefined } };
      const r = await post('/workspace/test-worker', body);
      const summary = r.ok
        ? ('通过 · ' + (r.model || '') + ' · ' + (r.protocol || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms · ' + String(r.content || '').slice(0, 60))
        : ('失败：' + (r.error || '未知错误'));
      $('pe-test-out').className = r.ok ? 'ok' : 'bad';
      $('pe-test-out').textContent = summary;
      const it = POOL_EDIT_CTX.uid ? POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid) : null;
      if (it) { it.testResult = { ok: r.ok === true, text: summary }; renderPoolList(); }
    } catch (e) {
      $('pe-test-out').className = 'bad';
      $('pe-test-out').textContent = '失败：' + e.message;
    } finally {
      $('pe-test').disabled = false;
    }
  });
  $('pe-apply')?.addEventListener('click', applyPoolEditModal);
  $('pe-apply-save')?.addEventListener('click', () => {
    if (applyPoolEditModal()) $('pool-save')?.click();
  });

  $('pm-close')?.addEventListener('click', closeModelsSelectorModal);
  $('pm-cancel')?.addEventListener('click', closeModelsSelectorModal);
  $('pool-models-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('pool-models-modal')) closeModelsSelectorModal();
  });
  $('pm-search')?.addEventListener('input', renderModelsSelectorList);
  $('pm-confirm')?.addEventListener('click', confirmModelsSelector);

  $('mp-close')?.addEventListener('click', closeMagpieModal);
  $('mp-cancel')?.addEventListener('click', closeMagpieModal);
  $('pool-magpie-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('pool-magpie-modal')) closeMagpieModal();
  });
  $('mp-profile')?.addEventListener('change', () => {
    const p = profileById($('mp-profile').value);
    const ep = $('mp-endpoint').value.trim().replace(/\/+$/, '');
    const isDef = !ep || ep === 'http://127.0.0.1:3425' || ep === 'http://127.0.0.1:3425/v1'
      || ep === 'http://localhost:3425' || ep === 'http://localhost:3425/v1';
    if (isDef) {
      const hostBase = ep.includes('localhost:3425') ? 'http://localhost:3425' : 'http://127.0.0.1:3425';
      $('mp-endpoint').value = p.protocol === 'anthropic-messages' ? hostBase : (hostBase + '/v1');
    }
  });
  $('mp-probe')?.addEventListener('click', probeMagpieModels);
  $('mp-search')?.addEventListener('input', renderMagpieModelsList);
  $('mp-sel-all')?.addEventListener('click', () => {
    (POOL_MAGPIE_CTX.models || []).forEach((m) => POOL_MAGPIE_CTX.selected.add(m.id));
    renderMagpieModelsList();
  });
  $('mp-sel-new')?.addEventListener('click', () => {
    const ep = $('mp-endpoint').value.trim();
    POOL_MAGPIE_CTX.selected = new Set((POOL_MAGPIE_CTX.models || []).filter((m) => !isAlreadyInPoolFromMagpie(ep, m.id)).map((m) => m.id));
    renderMagpieModelsList();
  });
  $('mp-sel-none')?.addEventListener('click', () => {
    POOL_MAGPIE_CTX.selected.clear();
    renderMagpieModelsList();
  });
  $('mp-import')?.addEventListener('click', () => importSelectedMagpieModels(false));
  $('mp-import-save')?.addEventListener('click', () => importSelectedMagpieModels(true));
}
