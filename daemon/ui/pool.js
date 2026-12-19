// daemon/ui/pool.js —— LinguaGacha 风格分组胶囊模型管理 + Magpie + OAuth + ACP + 独立三弹窗
let POOL_PROFILES = [];
let POOL_MODEL_RULES = {};
let POOL_SETTINGS_SEQ = 0;
const POOL_ROLE_SEQ = new Map();
let POOL_BUILTIN_PRESETS = [];
let POOL_ITEMS = [];
let POOL_SEL = {};
let POOL_LANES = [];
let POOL_MAGPIE_CFG = { endpoint: 'http://127.0.0.1:3425/v1', key: '', keySet: false, protocol: '' };
let POOL_CHATGPT_AUTH = { connected: false, status: 'idle', email: '', accountId: '', expiresAt: 0, authorizeUrl: '', attemptId: '', error: '' };
let POOL_ACP_AUTH = { status: 'idle', revision: 0, error: '' };
let POOL_UID_SEQ = 0;
let POOL_MENU_UID = '';
let POOL_PRESET_MENU_OPEN = false;
let POOL_EDIT_CTX = null;
let POOL_TASK_CTX = null;
let POOL_ADV_CTX = null;
let POOL_MODELS_CTX = null;
let POOL_MAGPIE_CTX = { models: [], selected: new Set(), probing: false, url: '' };
let POOL_OAUTH_POLL = null;
let POOL_DRAG_UID = '';

const MAGPIE_DEFAULT_EP = 'http://127.0.0.1:3425/v1';
const CHATGPT_OAUTH_EP = 'https://api.openai.com/v1';

const POOL_CATEGORIES = [
  {
    id: 'preset',
    title: '内置预设',
    desc: 'ChatGPT OAuth / Antigravity ACP / 主流厂商官方预设，一键添加与还原默认',
    accent: '#0054a6',
    actionLabel: '＋ 添加预设',
    defaultProfileId: '',
  },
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
    desc: '兼容 OpenAI Responses API（/v1/responses）与 ChatGPT OAuth 订阅模式',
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
    desc: 'Google Gemini 原生 API（v1beta）与 OpenAI 兼容模式',
    accent: '#1a73e8',
    actionLabel: '＋ 添加',
    defaultProfileId: 'google-native',
  },
  {
    id: 'acp',
    title: 'Antigravity ACP（本机 CLI）',
    desc: '免填端点/Key，直接调度本机已登录的 agy acp 命令行会话',
    accent: '#7c3aed',
    actionLabel: '＋ 添加',
    defaultProfileId: 'antigravity-acp',
  },
];

const profileById = (id) => POOL_PROFILES.find((p) => p.id === (id || '')) || POOL_PROFILES[0] || { id: '', label: '默认', protocol: 'openai-completions', fields: [], endpoint: '' };

function parseApiKeysText(raw) {
  return String(raw == null ? '' : raw).split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
}

function normNum(v, dflt = 0) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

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
  if (item && item.presetId) return 'preset';
  const pid = String((item && item.profile && item.profile.id) || '');
  if (pid === 'antigravity-acp') return 'acp';
  if (item && (item.useMagpieKey || isMagpieEndpoint(item.endpoint))) return 'magpie';
  if (pid === 'openai-responses') return 'responses';
  if (pid === 'anthropic') return 'anthropic';
  if (pid === 'gemini' || pid === 'google-native') return 'gemini';
  return 'openai';
}

function previewRequestUrl(endpoint, profileId, model) {
  const proto = (profileById(profileId) || {}).protocol || 'openai-completions';
  if (proto === 'antigravity-acp') return 'acp://antigravity（本机 CLI stdio）';
  const raw = String(endpoint || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const search = u.search;
    u.search = '';
    let p = (u.pathname || '/').replace(/\/+$/, '');
    if (proto === 'google-generative-ai') {
      p = p.replace(/\/models(?:\/[^/]+(?::(?:stream)?generateContent)?)?$/i, '');
      if (!p || p === '/') p = '/v1beta';
      else if (!/\/v1(?:beta|alpha)?\d*$/i.test(p)) p = p + '/v1beta';
      u.pathname = p;
      const base = u.toString().replace(/\/$/, '');
      const cleanModel = String(model || '').trim().replace(/^models\//i, '') || 'gemini-2.5-flash';
      return base + '/models/' + cleanModel + ':generateContent' + search;
    }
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
  const authType = w.authType === 'oauth' ? 'oauth' : 'api_key';
  const th = (w.threshold && typeof w.threshold === 'object') ? w.threshold : {};
  const gen = (w.generation && typeof w.generation === 'object') ? w.generation : {};
  const req = (w.request && typeof w.request === 'object') ? w.request : {};
  const ag = (w.agent && typeof w.agent === 'object') ? w.agent : {};
  const keyStr = isUnsaved ? String(w.key || '') : '';
  const keyHint = isUnsaved ? String(w.keyHint || '') : String(w.key || '');
  const keyCount = isUnsaved
    ? (parseApiKeysText(keyStr).length || (w.copyKeyFrom ? (Number(w.keyCount) || 0) : 0))
    : Number(w.keyCount !== undefined ? w.keyCount : parseApiKeysText(keyHint).length);

  return {
    _uid: 'w_' + (++POOL_UID_SEQ),
    id: String(w.id || w.model || ''),
    model: String(w.model || ''),
    endpoint: String(w.endpoint || ''),
    key: keyStr,
    keyHint,
    keyCount,
    concurrency: Math.max(1, Math.min(100, parseInt(w.concurrency || 1, 10) || 1)),
    profile: { id: profId, values: { ...((w.profile && w.profile.values) || {}) } },
    authType,
    presetId: String(w.presetId || ''),
    threshold: {
      inputTokenLimit: normNum(th.inputTokenLimit, 0),
      outputTokenLimit: normNum(th.outputTokenLimit, 0),
      concurrencyLimit: normNum(th.concurrencyLimit, 0),
      rpmLimit: normNum(th.rpmLimit, 0),
    },
    generation: {
      temperature: Number.isFinite(Number(gen.temperature)) ? Number(gen.temperature) : 0.95,
      temperatureEnable: gen.temperatureEnable === true,
      topP: Number.isFinite(Number(gen.topP)) ? Number(gen.topP) : 0.95,
      topPEnable: gen.topPEnable === true,
    },
    request: {
      speedLevel: String(req.speedLevel || 'DEFAULT'),
      extraHeaders: (req.extraHeaders && typeof req.extraHeaders === 'object' && !Array.isArray(req.extraHeaders)) ? { ...req.extraHeaders } : {},
      extraHeadersEnable: req.extraHeadersEnable === true,
      extraBody: (req.extraBody && typeof req.extraBody === 'object' && !Array.isArray(req.extraBody)) ? { ...req.extraBody } : {},
      extraBodyEnable: req.extraBodyEnable === true,
    },
    agent: {
      contextWindow: normNum(ag.contextWindow, 0),
      maxOutputTokens: normNum(ag.maxOutputTokens, 0),
    },
    preserve: w.preserve !== undefined ? Boolean(w.preserve) : Boolean(w.endpoint),
    off: w.off === true,
    unsaved: isUnsaved,
    modified: opts.modified === true,
    copyKeyFrom: String(w.copyKeyFrom || ''),
    useMagpieKey: w.useMagpieKey === true,
    protocol: String(w.protocol || prof.protocol || 'openai-completions'),
    translate: w.translate || null,
    agentStats: w.agentStats || null,
    testResult: w.testResult || null,
  };
}

function formatWorkerRoles(w, sel, lanes) {
  if (!w || w.off) return '';
  const roles = [];
  if (w.id === sel.translate) roles.push('翻译');
  if (w.id === sel.agent) roles.push('Agent');
  let laneHit = false;
  const laneList = Array.isArray(lanes) ? lanes : [];
  laneList.forEach((l, idx) => {
    const wid = l && l.workerId;
    if (wid && wid !== '__pool__' && wid === w.id) {
      const label = '翻译区' + (idx + 1);
      if (!roles.includes(label)) roles.push(label);
      laneHit = true;
    }
  });
  if (!laneHit && w.id === sel.workspaceOverride) roles.push('工作区');
  if (roles.length === 0) return '';
  if (roles.length === 1) return /^翻译区\d+$/.test(roles[0]) ? roles[0] : (roles[0] + '端点');
  return roles.join(' + ');
}

function formatPoolStatsLine(item) {
  const fmt = (b) => (b
    ? ('请求 ' + (b.requests || 0) + ' / 失败 ' + (b.failures || 0) +
      (b.lastAt ? ' / 最近 ' + new Date(b.lastAt).toLocaleTimeString() : '') +
      (b.coolingMs > 0 ? ' / 冷却 ' + Math.ceil(b.coolingMs / 1000) + 's' : ''))
    : '未使用');
  const proto = (profileById(item.profile && item.profile.id) || {}).protocol || item.protocol || '—';
  const extras = [];
  if (item.authType === 'oauth') extras.push('OAuth');
  if (item.presetId) extras.push('预设');
  const th = item.threshold || {};
  if (th.rpmLimit > 0) extras.push('RPM ' + th.rpmLimit);
  if (th.concurrencyLimit > 0) extras.push('并发 ' + th.concurrencyLimit);
  return '协议 ' + proto + (extras.length ? '（' + extras.join(' · ') + '）' : '') + ' · 翻译 ' + fmt(item.translate) + ' · Agent ' + fmt(item.agentStats);
}

function effectiveKeyCount(item) {
  if (!item) return 0;
  const typed = parseApiKeysText(item.key).length;
  if (typed > 0) return typed;
  if (item.unsaved) return item.copyKeyFrom ? (Number(item.keyCount) || 0) : 0;
  return Number(item.keyCount || parseApiKeysText(item.keyHint).length) || 0;
}

function closePoolChipMenu() {
  const menu = $('pool-chip-menu');
  if (menu) menu.classList.remove('open');
  POOL_MENU_UID = '';
}

function closePoolPresetMenu() {
  const menu = $('pool-preset-menu');
  if (menu) menu.classList.remove('open');
  POOL_PRESET_MENU_OPEN = false;
}

function positionFloatingMenu(menu, anchorEl) {
  if (!menu || !anchorEl || !anchorEl.getBoundingClientRect) return;
  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 200;
  const mh = menu.offsetHeight || 220;
  const left = Math.max(6, Math.min(window.innerWidth - mw - 8, r.left));
  const top = (r.bottom + 2 + mh <= window.innerHeight - 6)
    ? (r.bottom + 2)
    : Math.max(6, r.top - mh - 2);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function openPoolPresetMenu(anchorEl) {
  closePoolChipMenu();
  const menu = $('pool-preset-menu');
  if (!menu) return;
  if (POOL_PRESET_MENU_OPEN && menu.classList.contains('open')) {
    closePoolPresetMenu();
    return;
  }
  POOL_PRESET_MENU_OPEN = true;
  menu.innerHTML = '';

  const presets = Array.isArray(POOL_BUILTIN_PRESETS) ? POOL_BUILTIN_PRESETS : [];
  if (presets.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.style.padding = '6px 10px';
    empty.textContent = '暂无可用内置预设';
    menu.appendChild(empty);
  } else {
    presets.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lgm-menu-item';
      b.dataset.presetId = p.presetId;
      const inPool = POOL_ITEMS.some((x) => x.presetId === p.presetId);
      const sp = document.createElement('span');
      sp.textContent = p.id;
      const hint = document.createElement('span');
      hint.className = 'muted';
      hint.style.fontSize = '10.5px';
      const tag = p.authType === 'oauth' ? 'OAuth' : (p.profile && p.profile.id === 'antigravity-acp' ? 'ACP' : (p.model || ''));
      hint.textContent = inPool ? (tag + ' · 已添加') : tag;
      b.append(sp, hint);
      b.title = p.desc || p.model || '';
      b.addEventListener('click', () => {
        closePoolPresetMenu();
        addBuiltinPresetItem(p);
      });
      menu.appendChild(b);
    });
  }
  menu.classList.add('open');
  positionFloatingMenu(menu, anchorEl);
}

function addBuiltinPresetItem(preset) {
  if (!preset) return null;
  const id = uniqueWorkerId(preset.id, '');
  const created = makePoolItem({
    ...JSON.parse(JSON.stringify(preset)),
    id,
    preserve: Boolean(preset.endpoint),
  }, { unsaved: true, modified: true });
  POOL_ITEMS.push(created);
  markPoolDirty(true);
  renderPoolList();
  toast('已添加内置预设「' + id + '」到草稿（记得点「保存端点池」）');
  return created;
}

function copyPoolText(text, okMsg) {
  if (!text) { toast('没有可复制的内容', true); return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(okMsg),
      () => toast('复制失败，请稍后再试', true),
    );
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  toast(ok ? okMsg : '复制失败，请稍后再试', !ok);
}

// 明文 key 只在本次剪贴板写入时经手，不落 DOM、不进日志。
async function copyPoolWorkerKey(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return;
  const typed = String(item.key || '').trim();
  if (typed) { copyPoolText(typed, '已复制 API Key'); return; }
  let targetId = (!item.unsaved && item.id) ? item.id : '';
  if (!targetId && item.copyKeyFrom) {
    const src = POOL_ITEMS.find((x) => x.id === item.copyKeyFrom);
    if (src && !src.unsaved) targetId = src.id;
    else if (src && String(src.key || '').trim()) { copyPoolText(String(src.key).trim(), '已复制 API Key'); return; }
  }
  if (!targetId) { toast('该端点还没有保存 API Key', true); return; }
  try {
    const data = await post('/settings/worker-key', { id: targetId });
    const n = Number(data.keyCount) || 1;
    copyPoolText(String(data.key || ''), '已复制 API Key（' + (n > 1 ? n + ' 个 Key · ' : '') + targetId + '）');
  } catch (e) {
    toast((e && e.message) || String(e), true);
  }
}

function openPoolChipMenu(uid, anchorEl) {
  closePoolPresetMenu();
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

  const isOAuth = item.authType === 'oauth';
  const isAcp = Boolean(item.profile && item.profile.id === 'antigravity-acp');

  if (isOAuth && !POOL_CHATGPT_AUTH.connected) {
    addItem('登录 ChatGPT…', { hint: 'OAuth' }, () => startChatGptOAuthFlow());
    addSep();
  }
  if (isAcp) {
    addItem('重新检测 CLI 连接', { hint: POOL_ACP_AUTH.status === 'connected' ? '已连接' : '未连接' }, () => checkAcpStatus(true));
    addSep();
  }

  const isTr = !item.off && item.id && POOL_SEL && POOL_SEL.translate === item.id;
  const isAg = !item.off && item.id && POOL_SEL && POOL_SEL.agent === item.id;
  const lane0Id = (POOL_LANES[0] && POOL_LANES[0].workerId) || '';
  const lane1Id = (POOL_LANES[1] && POOL_LANES[1].workerId) || '';
  const isLane1 = Boolean(!item.off && item.id && lane0Id === item.id);
  const isLane2 = Boolean(!item.off && item.id && lane1Id === item.id);
  const roleHint = (isCur) => (isCur ? '当前' : (item.unsaved ? '先保存' : (item.off ? '已停用' : '')));
  addItem('设为翻译端点', { disabled: Boolean(isTr || item.unsaved || item.off || !item.id), hint: roleHint(isTr) }, () => setPoolWorkerRole(uid, 'translate'));
  addItem('设为 Agent 端点', { disabled: Boolean(isAg || item.unsaved || item.off || !item.id), hint: roleHint(isAg) }, () => setPoolWorkerRole(uid, 'agent'));
  addItem('设为翻译区1', { disabled: Boolean(isLane1 || item.unsaved || item.off || !item.id), hint: roleHint(isLane1) }, () => setPoolWorkspaceLane(uid, 0));
  addItem('设为翻译区2', { disabled: Boolean(isLane2 || item.unsaved || item.off || !item.id), hint: roleHint(isLane2) }, () => setPoolWorkspaceLane(uid, 1));
  addSep();

  addItem('基础设置…', { hint: item.unsaved ? '未保存' : '' }, () => openPoolEditModal(uid));
  addItem('任务设置…', { hint: (item.threshold && (item.threshold.rpmLimit || item.threshold.concurrencyLimit || item.threshold.outputTokenLimit)) ? '已自定义' : '' }, () => openPoolTaskModal(uid));
  addItem('高级设置…', { hint: (item.generation?.temperatureEnable || item.generation?.topPEnable || item.request?.extraHeadersEnable || item.request?.extraBodyEnable || item.agent?.contextWindow) ? '已自定义' : '' }, () => openPoolAdvModal(uid));
  addItem('复制 API Key', { disabled: Boolean(isOAuth || isAcp), hint: (isOAuth || isAcp) ? '不使用 API Key' : '一键复制' }, () => copyPoolWorkerKey(uid));
  addItem('测试连通性', { hint: 'ping' }, () => testPoolItem(uid));
  addItem(item.off ? '启用该模型' : '停用该模型', {}, () => {
    item.off = !item.off;
    markPoolDirty(true);
    renderPoolList();
    toast((item.id || '(未命名)') + (item.off ? ' 已停用（保存后生效）' : ' 已启用（保存后生效）'));
  });
  addItem('改名…', { disabled: item.unsaved ? false : POOL_DIRTY, hint: (!item.unsaved && POOL_DIRTY) ? '先保存' : '' }, () => renamePoolItem(uid));
  addItem('生成副本', {}, () => clonePoolItem(uid));

  if (item.presetId) {
    addItem('重置模型', { hint: '恢复预设' }, () => resetPoolItem(uid));
  }
  addSep();
  addItem('删除模型', { danger: true }, () => {
    POOL_ITEMS = POOL_ITEMS.filter((x) => x._uid !== uid);
    markPoolDirty(true);
    renderPoolList();
  });

  if (isOAuth && POOL_CHATGPT_AUTH.connected) {
    addSep();
    addItem('退出 ChatGPT 登录', { hint: POOL_CHATGPT_AUTH.email || '已连接' }, () => logoutChatGptOAuth());
  }

  menu.classList.add('open');
  positionFloatingMenu(menu, anchorEl);
}

function renderPoolList() {
  const listBox = $('pool-list');
  if (!listBox) return;
  closePoolChipMenu();
  closePoolPresetMenu();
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
    if (cat.id === 'acp') {
      const stBadge = document.createElement('span');
      const st = POOL_ACP_AUTH.status || 'idle';
      stBadge.className = 'lgm-subtag ' + (st === 'connected' ? 'ok' : (st === 'checking' ? 'warn' : 'bad'));
      stBadge.textContent = st === 'connected' ? 'CLI 已连接' : (st === 'checking' ? '检测中…' : 'CLI 未连接');
      if (POOL_ACP_AUTH.error) stBadge.title = POOL_ACP_AUTH.error;
      title.appendChild(stBadge);
    }
    const desc = document.createElement('div');
    desc.className = 'lgm-cat-desc';
    desc.textContent = cat.desc;
    copy.append(title, desc);
    main.append(accent, copy);

    const actions = document.createElement('div');
    actions.className = 'lgm-cat-actions';
    if (cat.id === 'acp') {
      const chkBtn = document.createElement('button');
      chkBtn.type = 'button';
      chkBtn.className = 'btn ghost';
      chkBtn.id = 'pool-acp-check-btn';
      chkBtn.textContent = '检测连接';
      chkBtn.addEventListener('click', () => checkAcpStatus(true));
      actions.appendChild(chkBtn);
    }
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn ghost';
    addBtn.dataset.catAdd = cat.id;
    addBtn.textContent = cat.actionLabel;
    addBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (cat.id === 'preset') openPoolPresetMenu(addBtn);
      else if (cat.id === 'magpie') openMagpieModal();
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
        : (cat.id === 'preset'
          ? '尚未添加内置预设（点右侧「＋ 添加预设」一键导入 ChatGPT / Antigravity / 官方模型）'
          : (cat.id === 'acp'
            ? '暂无 Antigravity ACP 模型（点右侧「＋ 添加」或在内置预设中添加）'
            : '暂无该协议模型（点右侧「＋ 添加」）'));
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

        const role = formatWorkerRoles(item, POOL_SEL || {}, POOL_LANES);
        chip.title = (item.id || '(未命名)') + '\n' +
          (item.model ? '模型：' + item.model + '\n' : '') +
          formatPoolStatsLine(item) +
          (role ? '\n已分配：' + role : '') +
          (item.authType === 'oauth' && POOL_CHATGPT_AUTH.email ? ('\nOAuth 账号：' + POOL_CHATGPT_AUTH.email) : '') +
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
        if (item.authType === 'oauth') {
          const ob = document.createElement('span');
          ob.className = 'lgm-subtag ' + (POOL_CHATGPT_AUTH.connected ? 'ok' : 'warn');
          ob.textContent = POOL_CHATGPT_AUTH.connected ? '已登录' : '未登录';
          btn.appendChild(ob);
        } else if (item.profile && item.profile.id === 'antigravity-acp') {
          const st = POOL_ACP_AUTH.status || 'idle';
          const ab = document.createElement('span');
          ab.className = 'lgm-subtag ' + (st === 'connected' ? 'ok' : (st === 'checking' ? 'warn' : 'bad'));
          ab.textContent = st === 'connected' ? '已连接' : (st === 'checking' ? '检测中' : '未连接');
          btn.appendChild(ab);
        } else {
          const kc = effectiveKeyCount(item);
          if (kc > 1) {
            const kb = document.createElement('span');
            kb.className = 'lgm-subtag';
            kb.textContent = kc + ' Keys';
            btn.appendChild(kb);
          }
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

const effectiveEndpoint = (authType, endpoint) => authType === 'oauth' ? CHATGPT_OAUTH_EP : String(endpoint || '').trim();

function buildWorkerPayload(item, overrideId = null) {
  const id = overrideId !== null ? overrideId : (String(item.id || item.model || '').trim());
  const payload = {
    id,
    model: String(item.model || '').trim(),
    endpoint: effectiveEndpoint(item.authType, item.endpoint),
    key: item.authType === 'oauth' ? '' : String(item.key || ''),
    concurrency: Math.max(1, Math.min(100, parseInt(item.concurrency || '1', 10) || 1)),
    profile: {
      id: String((item.profile && item.profile.id) || ''),
      values: { ...((item.profile && item.profile.values) || {}) },
    },
    authType: item.authType === 'oauth' ? 'oauth' : 'api_key',
    presetId: String(item.presetId || ''),
    threshold: { ...(item.threshold || {}) },
    generation: { ...(item.generation || {}) },
    request: { ...(item.request || {}) },
    agent: { ...(item.agent || {}) },
    off: item.off === true,
  };
  if (payload.authType === 'oauth') {
    payload.generation.temperatureEnable = false;
    payload.generation.topPEnable = false;
    return payload;
  }
  if (item.copyKeyFrom && !payload.key) payload.copyKeyFrom = item.copyKeyFrom;
  if (item.useMagpieKey && !payload.key) payload.useMagpieKey = true;
  return payload;
}

async function testPoolItem(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return null;
  toast('正在测试 ' + (item.id || item.model || '(未命名)') + '…');
  try {
    let r;
    const payload = buildWorkerPayload(item);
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

async function resetPoolItem(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item || !item.presetId) return false;
  if (!item.unsaved && !POOL_DIRTY) {
    try {
      await post('/settings/reset-preset', { id: item.id, presetId: item.presetId });
      toast('已将「' + item.id + '」重置为内置预设默认配置');
      if (typeof loadSettings === 'function') await loadSettings({ skipPool: false });
      return true;
    } catch (e) {
      toast(e.message, true);
      return false;
    }
  }
  const preset = POOL_BUILTIN_PRESETS.find((p) => p.presetId === item.presetId);
  if (!preset) { toast('未找到对应的内置预设：' + item.presetId, true); return false; }
  const keepKey = (preset.authType === 'oauth' || preset.key === 'no_key_required') ? (preset.authType === 'oauth' ? '' : preset.key) : item.key;
  const reset = makePoolItem({
    ...JSON.parse(JSON.stringify(preset)),
    id: item.id,
    key: keepKey,
    keyHint: (preset.authType === 'oauth' || preset.key === 'no_key_required') ? '' : item.keyHint,
    keyCount: (preset.authType === 'oauth' || preset.key === 'no_key_required') ? (preset.key === 'no_key_required' ? 1 : 0) : item.keyCount,
    off: item.off,
  }, { unsaved: item.unsaved, modified: true });
  reset._uid = item._uid;
  const idx = POOL_ITEMS.findIndex((x) => x._uid === uid);
  if (idx >= 0) POOL_ITEMS[idx] = reset;
  markPoolDirty(true);
  renderPoolList();
  toast('已在草稿中重置「' + item.id + '」（记得点「保存端点池」）');
  return true;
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
    if (POOL_EDIT_CTX?.savedId === from) POOL_EDIT_CTX.savedId = to;
    toast('已改名：' + from + ' → ' + to + '（选择与停用态已迁移）');
    await loadSettings({ skipPool: POOL_DIRTY });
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
    keyCount: src.keyCount || 0,
    concurrency: src.concurrency,
    profile: { id: src.profile.id, values: { ...src.profile.values } },
    authType: src.authType,
    presetId: '',
    threshold: { ...(src.threshold || {}) },
    generation: { ...(src.generation || {}) },
    request: { ...(src.request || {}) },
    agent: { ...(src.agent || {}) },
    preserve: src.preserve,
    off: src.off,
    copyKeyFrom: (src.authType !== 'oauth' && !src.key) ? (src.unsaved ? src.copyKeyFrom : src.id) : '',
    useMagpieKey: (src.authType !== 'oauth' && !src.key && !src.copyKeyFrom && src.useMagpieKey),
  }, { unsaved: true, modified: true });
  const idx = POOL_ITEMS.findIndex((x) => x._uid === uid);
  if (idx >= 0) POOL_ITEMS.splice(idx + 1, 0, clone);
  else POOL_ITEMS.push(clone);
  markPoolDirty(true);
  renderPoolList();
  toast('已生成副本：' + copyId + '（记得保存端点池）');
  return clone;
}

function syncOAuthBannerUI() {
  const stEl = $('pe-oauth-status');
  const btn = $('pe-oauth-btn');
  if (!stEl || !btn) return;
  if (POOL_CHATGPT_AUTH.connected) {
    stEl.className = 'ok';
    stEl.textContent = '已登录：' + (POOL_CHATGPT_AUTH.email || 'ChatGPT 账号');
    btn.className = 'btn ghost';
    btn.textContent = '退出 ChatGPT';
  } else if (POOL_CHATGPT_AUTH.status === 'pending') {
    stEl.className = 'warn';
    stEl.textContent = '正在等待浏览器授权…';
    btn.className = 'btn primary';
    btn.textContent = '查看登录链接';
  } else {
    stEl.className = 'bad';
    stEl.textContent = POOL_CHATGPT_AUTH.error ? ('未登录（' + POOL_CHATGPT_AUTH.error + '）') : '未登录 ChatGPT 账号';
    btn.className = 'btn primary';
    btn.textContent = '登录 ChatGPT…';
  }
}

function syncAcpBannerUI() {
  const stEl = $('pe-acp-status');
  const hint = $('pe-acp-hint');
  if (!stEl) return;
  const st = POOL_ACP_AUTH.status || 'idle';
  stEl.className = st === 'connected' ? 'ok' : (st === 'checking' ? 'warn' : 'bad');
  stEl.textContent = st === 'connected' ? '已连接本机 agy CLI' : (st === 'checking' ? '正在检测…' : '未连接 / 未登录');
  if (hint && POOL_ACP_AUTH.error && st !== 'connected') {
    hint.textContent = POOL_ACP_AUTH.error;
  }
}

function updateEditKeyCount() {
  const el = $('pe-key-count');
  const ta = $('pe-key');
  if (!el || !ta) return;
  const nTyped = parseApiKeysText(ta.value).length;
  if (nTyped > 0) {
    el.textContent = '（已填 ' + nTyped + ' 个 Key' + (nTyped > 1 ? '，按行轮询' : '') + '）';
  } else if (POOL_EDIT_CTX && !POOL_EDIT_CTX.isUnsaved && POOL_EDIT_CTX.savedKeyCount > 0) {
    el.textContent = '（已保存 ' + POOL_EDIT_CTX.savedKeyCount + ' 个 Key，留空保持原值）';
  } else {
    el.textContent = '';
  }
}

function syncBasicModalMode() {
  const profileId = $('pe-profile') ? $('pe-profile').value : '';
  const proto = (profileById(profileId) || {}).protocol || 'openai-completions';
  const isResponses = proto === 'openai-responses';
  const isAcp = proto === 'antigravity-acp';
  const authSel = $('pe-auth-type');
  if (!isResponses && authSel) authSel.value = 'api_key';
  const isOAuth = isResponses && authSel && authSel.value === 'oauth';

  if ($('pe-auth-cell')) $('pe-auth-cell').style.display = isResponses ? '' : 'none';
  if ($('pe-speed-wrap')) $('pe-speed-wrap').style.display = isResponses ? '' : 'none';
  if ($('pe-oauth-box')) $('pe-oauth-box').style.display = isOAuth ? '' : 'none';
  if ($('pe-acp-box')) $('pe-acp-box').style.display = isAcp ? '' : 'none';
  if ($('pe-endpoint-wrap')) $('pe-endpoint-wrap').style.display = (isAcp || isOAuth) ? 'none' : '';
  if ($('pe-key-wrap')) $('pe-key-wrap').style.display = (isAcp || isOAuth) ? 'none' : '';

  syncOAuthBannerUI();
  syncAcpBannerUI();
  updateEditKeyCount();
  updateEditReqUrlPreview();
}

function readProfileFields() {
  const values = {};
  for (const el of document.querySelectorAll('#pe-profile-fields [data-pe-field]')) {
    if (el.value !== '') values[el.dataset.peField] = el.type === 'number' ? el.valueAsNumber : el.value;
  }
  return values;
}

function paintEditProfileFields(profileId, values = {}) {
  const box = $('pe-profile-fields');
  if (!box) return;
  box.innerHTML = '';
  const p = profileById(profileId);
  const model = $('pe-model').value.trim();
  const effort = values.reasoning_effort;
  const note = text => {
    const msg = document.createElement('span');
    msg.className = 'muted';
    msg.textContent = text;
    box.appendChild(msg);
  };
  let levels;
  if (profileId === 'google-native') {
    const id = model.replace(/^models\//, '').replace(/-preview$/, '');
    const rule = POOL_MODEL_RULES.google?.[id];
    if (!rule?.levels && rule?.min == null) return note('未识别该型号，使用模型默认思考设置');
    if (rule.min != null) {
      const label = document.createElement('label');
      label.textContent = '思考预算';
      const input = document.createElement('input');
      input.type = 'number';
      input.step = 1;
      input.min = -1;
      input.max = rule.max;
      input.dataset.peField = 'thinking_budget';
      input.placeholder = '默认';
      input.value = values.thinking_budget ?? (effort === 'none' && rule.min === 0 ? 0 : '');
      input.addEventListener('input', () => input.setCustomValidity(''));
      label.append(input);
      box.appendChild(label);
      note(`留空使用模型默认值，-1 动态，${rule.min}–${rule.max}${rule.min === 0 ? '（0 关闭）' : ''}`);
      if (effort && effort !== '__default__' && !input.value) note('旧强度无法换算，已选择模型默认值');
      return;
    }
    levels = rule.levels;
  } else if (['openai', 'openai-responses', ''].includes(profileId) && $('pe-auth-type').value !== 'oauth' && /^https:\/\/api\.openai\.com(?:\/|$)/i.test($('pe-endpoint').value.trim())) {
    levels = POOL_MODEL_RULES.openai?.[model];
    if (model === 'gpt-5-mini' && effort === 'none' && POOL_ITEMS.find(x => x._uid === POOL_EDIT_CTX?.uid)?.presetId === 'preset-openai') {
      values = { ...values, reasoning_effort: 'minimal' };
      note('旧预设的 none 已按 minimal 生效');
    }
  }
  for (const f of (p.fields || [])) {
    if (f.type !== 'select') continue;
    const lb = document.createElement('label');
    const sp = document.createElement('span');
    sp.textContent = f.label;
    const sel = document.createElement('select');
    sel.dataset.peField = f.key;
    for (const opt of (f.options || [])) {
      if (f.key === 'reasoning_effort' && Array.isArray(levels) && opt.value !== '__default__' && !levels.includes(opt.value)) continue;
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
  const full = previewRequestUrl(effectiveEndpoint($('pe-auth-type').value, $('pe-endpoint').value), $('pe-profile').value, $('pe-model').value.trim());
  const pid = $('pe-profile').value;
  if (pid === 'antigravity-acp') {
    el.textContent = '传输协议：本机 Antigravity CLI stdio（无需 HTTP 端点）';
  } else {
    el.textContent = full ? ('实际请求：' + full) : '请输入合法的 http:// 或 https:// 接口地址';
  }
}

function syncEditRoleButtons() {
  const trBtn = $('pe-set-translate');
  const agBtn = $('pe-set-agent');
  const hintEl = $('pe-role-hint');
  if (!trBtn || !agBtn) return;

  const ctx = POOL_EDIT_CTX || {};
  const item = (!ctx.create && ctx.uid) ? POOL_ITEMS.find((x) => x._uid === ctx.uid) : null;
  const isUnsaved = Boolean(ctx.create || !item || item.unsaved);
  const onChecked = !$('pe-on') || $('pe-on').checked;
  const isOffDraft = Boolean(item && item.off);
  const workerId = (!isUnsaved && item) ? item.id : '';
  const isTr = Boolean(!isOffDraft && onChecked && workerId && POOL_SEL && POOL_SEL.translate === workerId);
  const isAg = Boolean(!isOffDraft && onChecked && workerId && POOL_SEL && POOL_SEL.agent === workerId);
  const blocked = isUnsaved || isOffDraft || !onChecked || !workerId;

  trBtn.textContent = isTr ? '✓ 当前翻译端点' : '设为翻译端点';
  agBtn.textContent = isAg ? '✓ 当前 Agent 端点' : '设为 Agent 端点';
  trBtn.disabled = blocked || isTr;
  agBtn.disabled = blocked || isAg;

  if (hintEl) {
    if (ctx.conflict) hintEl.textContent = '原端点已删除或改名。已保留输入，请核对后再保存。';
    else if (isUnsaved) hintEl.textContent = '新模型/未保存条目请先点「确定并保存」后再设为用途';
    else if (isOffDraft || !onChecked) hintEl.textContent = '模型已停用，请先启用并保存后再设为用途';
    else if (isTr && isAg) hintEl.textContent = '当前同时担任翻译与 Agent 端点';
    else hintEl.textContent = '点击直接保存并同步下方「翻译/Agent 设置」与工作区';
  }
}

async function setPoolWorkerRole(uid, role) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return false;
  if (item.unsaved || !item.id) {
    toast('未保存的模型请先点「保存端点池」或「确定并保存」', true);
    return false;
  }
  if (item.off) {
    toast('模型已停用，请先启用并保存后再设为用途', true);
    return false;
  }
  const isTranslate = role === 'translate';
  const payload = isTranslate ? { llm: { workerId: item.id } } : { agent: { llm: { workerId: item.id } } };
  const label = isTranslate ? '翻译端点' : 'Agent 端点';
  const token = Symbol();
  POOL_ROLE_SEQ.set(role, token);
  try {
    await post('/settings', payload);
    if (POOL_ROLE_SEQ.get(role) !== token) return false;
    POOL_SETTINGS_SEQ++;
    POOL_SEL = { ...(POOL_SEL || {}), [role]: item.id };
    if (isTranslate && !POOL_SEL.workspaceOverride) POOL_SEL.workspace = item.id;
    const selEl = $(isTranslate ? 'llm-worker' : 'ag-worker');
    if (selEl && Array.from(selEl.options || []).some((o) => o.value === item.id)) {
      selEl.value = item.id;
    }
    renderPoolList();
    if (isTranslate && typeof wsRefresh === 'function') wsRefresh();
    if ($('pool-edit-modal') && $('pool-edit-modal').classList.contains('open')) syncEditRoleButtons();
    toast('已将「' + item.id + '」设为' + label);
    return true;
  } catch (e) {
    toast((e && e.message) || String(e), true);
    return false;
  }
}

async function setPoolWorkspaceLane(uid, laneIndex) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  if (!item) return false;
  if (item.unsaved || !item.id) {
    toast('未保存的模型请先点「保存端点池」或「确定并保存」', true);
    return false;
  }
  if (item.off) {
    toast('模型已停用，请先启用并保存后再设为翻译区', true);
    return false;
  }
  const idx = laneIndex === 1 ? 1 : 0;
  const label = '翻译区' + (idx + 1);
  const token = Symbol();
  POOL_ROLE_SEQ.set(idx, token);
  try {
    const r = await post('/workspace/config', { laneUpdate: { index: idx, workerId: item.id } });
    if (POOL_ROLE_SEQ.get(idx) !== token) return false;
    POOL_SETTINGS_SEQ++;
    if (r.config && Array.isArray(r.config.lanes)) {
      POOL_LANES = r.config.lanes.map((l) => ({ ...(l && typeof l === 'object' ? l : {}) }));
    }
    if (idx === 0) POOL_SEL = { ...(POOL_SEL || {}), workspace: item.id, workspaceOverride: item.id };
    if (r.config && typeof WS !== 'undefined' && WS) WS.config = r.config;
    if (r.llmAdjusted && !SETTINGS_DIRTY.translate) $('llm-max').value = r.llmAdjusted.to;
    renderPoolList();
    if (typeof wsRefresh === 'function') wsRefresh();
    const suffix = '（工作区端点 ' + (idx + 1) + '）';
    if (r.llmAdjusted) {
      toast('已将「' + item.id + '」设为' + label + suffix + '；已把设置页「并发上限」从 ' + r.llmAdjusted.from + ' 调到 ' + r.llmAdjusted.to + '（匹配 ' + r.llmAdjusted.to + ' 条通道）');
    } else {
      toast('已将「' + item.id + '」设为' + label + suffix);
    }
    return true;
  } catch (e) {
    toast((e && e.message) || String(e), true);
    return false;
  }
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
  const initAuth = isCreate ? (uidOrOpts.authType === 'oauth' ? 'oauth' : 'api_key') : (item.authType || 'api_key');

  POOL_EDIT_CTX = {
    create: isCreate,
    uid: item ? item._uid : '',
    savedId: (!isCreate && !item.unsaved) ? item.id : '',
    isUnsaved,
    savedKeyCount: item ? (item.keyCount || parseApiKeysText(item.keyHint).length) : 0,
    copyKeyFrom: item ? item.copyKeyFrom : '',
    useMagpieKey: item ? item.useMagpieKey : false,
    idAuto: isCreate || (!item.id || item.id === item.model),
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
  if ($('pe-auth-type')) $('pe-auth-type').value = initAuth;
  if ($('pe-speed')) $('pe-speed').value = isCreate ? 'DEFAULT' : ((item.request && item.request.speedLevel) || 'DEFAULT');
  $('pe-preserve').checked = isCreate ? Boolean(uidOrOpts.endpoint) : Boolean(item.preserve);
  $('pe-endpoint').value = initEp || '';
  $('pe-model').value = isCreate ? String(uidOrOpts.model || '') : (item.model || '');
  $('pe-test').disabled = false;

  const keyEl = $('pe-key');
  keyEl.classList.add('lgm-masked');
  keyEl.value = isCreate ? String(uidOrOpts.key || '') : (item.key || '');
  keyEl.placeholder = isUnsaved
    ? (item && item.copyKeyFrom ? '继承原端点 key（可留空或新填，每行一个）' : (item && item.useMagpieKey ? '继承 Magpie key（可留空或新填）' : '每行一个 API Key（多行按顺序轮询）'))
    : (item.keyHint ? ('已保存：' + item.keyHint.replace(/\n/g, ' / ') + '（留空保持原值）') : '每行一个 API Key；留空保持原值');

  paintEditProfileFields(initProfileId, item ? item.profile.values : {});
  syncBasicModalMode();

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
  syncEditRoleButtons();

  modal.classList.add('open');
  (isCreate ? $('pe-model') : (initProfileId === 'antigravity-acp' || initAuth === 'oauth' ? $('pe-model') : $('pe-endpoint'))).focus();
}

function closePoolEditModal() {
  if (POOL_MODELS_CTX) closeModelsSelectorModal();
  const modal = $('pool-edit-modal');
  if (modal) modal.classList.remove('open');
  POOL_EDIT_CTX = null;
}

function readPoolEditPayload() {
  const profileId = $('pe-profile').value || '';
  const isAcp = profileId === 'antigravity-acp';
  const isResponses = (profileById(profileId) || {}).protocol === 'openai-responses';
  const authType = (isResponses && $('pe-auth-type') && $('pe-auth-type').value === 'oauth') ? 'oauth' : 'api_key';
  const ep = isAcp ? '' : effectiveEndpoint(authType, $('pe-endpoint').value);
  if (!isAcp) {
    if (!ep || !isValidHttpUrl(ep)) {
      $('pe-endpoint').focus();
      throw new Error('API 端点为空或不合法（须为 http:// 或 https://）');
    }
  }

  const model = $('pe-model').value.trim();
  const values = readProfileFields();
  const input = document.querySelector('#pe-profile-fields [data-pe-field="thinking_budget"]');
  if (input) {
    const rule = POOL_MODEL_RULES.google[model.replace(/^models\//, '').replace(/-preview$/, '')];
    if (!input.checkValidity() || (values.thinking_budget != null && values.thinking_budget !== -1 && values.thinking_budget < rule.min)) {
      input.focus();
      throw new Error(`思考预算须为 -1 或 ${rule.min}–${rule.max} 的整数`);
    }
  }
  const ctx = POOL_EDIT_CTX || {};
  if (ctx.conflict) throw new Error('原端点已删除或改名，无法保存。请核对当前草稿。');
  const rawId = $('pe-id').value.trim();
  const id = rawId || uniqueWorkerId(model || (authType === 'oauth' ? 'ChatGPT' : (isAcp ? 'Antigravity' : 'model')), ctx.uid || '');
  const dup = POOL_ITEMS.find((x) => x._uid !== ctx.uid && x.id === id);
  if (dup) {
    $('pe-id').focus();
    throw new Error('端点名称重复：' + id + '（请修改显示名称）');
  }

  const speedLevel = (isResponses && $('pe-speed')) ? ($('pe-speed').value || 'DEFAULT') : 'DEFAULT';
  const key = (isAcp || authType === 'oauth') ? '' : ($('pe-key').value || '');
  return {
    id,
    model,
    endpoint: ep,
    key,
    concurrency: Math.max(1, Math.min(100, parseInt($('pe-conc').value || '1', 10) || 1)),
    profile: { id: profileId, values },
    authType,
    speedLevel,
    preserve: $('pe-preserve').checked,
    off: !$('pe-on').checked,
    ...(authType === 'oauth' ? {} : { copyKeyFrom: ctx.copyKeyFrom || '', useMagpieKey: ctx.useMagpieKey === true }),
  };
}

function applyPoolEditModal() {
  if (!POOL_EDIT_CTX) return false;
  let data;
  try { data = readPoolEditPayload(); } catch (e) { toast(e.message, true); return false; }

  if (POOL_EDIT_CTX.create) {
    const created = makePoolItem({
      ...data,
      request: { speedLevel: data.speedLevel },
    }, { unsaved: true, modified: true });
    POOL_ITEMS.push(created);
  } else {
    const item = POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid);
    if (!item) return false;
    if (item.unsaved) item.id = data.id;
    item.model = data.model;
    item.endpoint = data.endpoint;
    item.key = data.key;
    if (item.unsaved || data.key) item.keyCount = parseApiKeysText(data.key).length;
    item.concurrency = data.concurrency;
    item.profile = data.profile;
    item.authType = data.authType;
    if (data.authType === 'oauth') {
      item.generation.temperatureEnable = item.generation.topPEnable = false;
      item.keyCount = 0;
      item.keyHint = '';
    }
    item.request = { ...(item.request || {}), speedLevel: data.speedLevel };
    item.preserve = data.preserve;
    item.off = data.off;
    item.modified = true;
    item.protocol = (profileById(data.profile.id) || {}).protocol || item.protocol;
    if (data.key || data.authType === 'oauth') { item.copyKeyFrom = ''; item.useMagpieKey = false; }
  }
  markPoolDirty(true);
  renderPoolList();
  closePoolEditModal();
  return true;
}

// ---- 任务设置弹窗 ----
function openPoolTaskModal(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  const modal = $('pool-task-modal');
  if (!item || !modal) return;
  POOL_TASK_CTX = { uid };
  $('pt-title').textContent = '模型任务设置 · ' + (item.id || item.model || '(未命名)');
  const th = item.threshold || {};
  $('pt-in-tok').value = normNum(th.inputTokenLimit, 0);
  $('pt-out-tok').value = normNum(th.outputTokenLimit, 0);
  $('pt-conc').value = normNum(th.concurrencyLimit, 0);
  $('pt-rpm').value = normNum(th.rpmLimit, 0);
  modal.classList.add('open');
  $('pt-in-tok')?.focus();
}

function closePoolTaskModal() {
  const modal = $('pool-task-modal');
  if (modal) modal.classList.remove('open');
  POOL_TASK_CTX = null;
}

function applyPoolTaskModal() {
  if (!POOL_TASK_CTX) return false;
  const item = POOL_ITEMS.find((x) => x._uid === POOL_TASK_CTX.uid);
  if (!item) return false;
  item.threshold = {
    inputTokenLimit: normNum($('pt-in-tok').value, 0),
    outputTokenLimit: normNum($('pt-out-tok').value, 0),
    concurrencyLimit: normNum($('pt-conc').value, 0),
    rpmLimit: normNum($('pt-rpm').value, 0),
  };
  item.modified = true;
  markPoolDirty(true);
  renderPoolList();
  closePoolTaskModal();
  return true;
}

// ---- 高级设置弹窗 ----
function formatJsonBoxText(obj) {
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length === 0) return '';
  return JSON.stringify(obj, null, 2);
}

function parseJsonObjectField(ta, errEl, label) {
  const raw = String(ta ? ta.value : '').trim();
  if (!raw) {
    if (ta) ta.classList.remove('invalid');
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('必须是 JSON 对象（形如 {"key": value}）');
    }
    if (ta) ta.classList.remove('invalid');
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    return { ok: true, value: parsed };
  } catch (e) {
    const msg = label + ' JSON 格式错误：' + ((e && e.message) || '语法无效');
    if (ta) ta.classList.add('invalid');
    if (errEl) { errEl.style.display = ''; errEl.textContent = msg; }
    return { ok: false, error: msg };
  }
}

function syncAdvModalControls() {
  const tOn = $('pa-temp-on').checked;
  const pOn = $('pa-topp-on').checked;
  const hOn = $('pa-hdr-on').checked;
  const bOn = $('pa-body-on').checked;
  $('pa-temp').disabled = !tOn;
  $('pa-topp').disabled = !pOn;
  $('pa-hdr-json').disabled = !hOn;
  $('pa-body-json').disabled = !bOn;
}

function openPoolAdvModal(uid) {
  const item = POOL_ITEMS.find((x) => x._uid === uid);
  const modal = $('pool-adv-modal');
  if (!item || !modal) return;
  POOL_ADV_CTX = { uid };
  $('pa-title').textContent = '模型高级设置 · ' + (item.id || item.model || '(未命名)');

  const ag = item.agent || {};
  const gen = item.generation || {};
  const req = item.request || {};
  const isOAuth = item.authType === 'oauth';
  const isAcp = Boolean(item.profile && item.profile.id === 'antigravity-acp');

  $('pa-ctx-win').value = normNum(ag.contextWindow, 0);
  $('pa-max-out').value = normNum(ag.maxOutputTokens, 0);

  if ($('pa-gen-wrap')) $('pa-gen-wrap').style.display = (isOAuth || isAcp) ? 'none' : 'flex';
  if ($('pa-gen-note')) $('pa-gen-note').style.display = (isOAuth || isAcp) ? '' : 'none';
  if ($('pa-req-wrap')) $('pa-req-wrap').style.display = isAcp ? 'none' : 'flex';

  $('pa-temp').value = Number.isFinite(Number(gen.temperature)) ? Number(gen.temperature) : 0.95;
  $('pa-temp-on').checked = gen.temperatureEnable === true;
  $('pa-topp').value = Number.isFinite(Number(gen.topP)) ? Number(gen.topP) : 0.95;
  $('pa-topp-on').checked = gen.topPEnable === true;

  $('pa-hdr-on').checked = req.extraHeadersEnable === true;
  $('pa-hdr-json').value = formatJsonBoxText(req.extraHeaders);
  $('pa-body-on').checked = req.extraBodyEnable === true;
  $('pa-body-json').value = formatJsonBoxText(req.extraBody);
  [$('pa-hdr-json'), $('pa-body-json')].forEach((el) => el && el.classList.remove('invalid'));
  [$('pa-hdr-err'), $('pa-body-err')].forEach((el) => { if (el) { el.style.display = 'none'; el.textContent = ''; } });

  syncAdvModalControls();
  modal.classList.add('open');
  $('pa-ctx-win')?.focus();
}

function closePoolAdvModal() {
  const modal = $('pool-adv-modal');
  if (modal) modal.classList.remove('open');
  POOL_ADV_CTX = null;
}

function applyPoolAdvModal() {
  if (!POOL_ADV_CTX) return false;
  const item = POOL_ITEMS.find((x) => x._uid === POOL_ADV_CTX.uid);
  if (!item) return false;

  const isAcp = Boolean(item.profile && item.profile.id === 'antigravity-acp');
  let hdrObj = item.request?.extraHeaders || {};
  let bodyObj = item.request?.extraBody || {};
  if (!isAcp) {
    const hRes = parseJsonObjectField($('pa-hdr-json'), $('pa-hdr-err'), 'extra_headers');
    if (!hRes.ok) { toast(hRes.error, true); $('pa-hdr-json').focus(); return false; }
    const bRes = parseJsonObjectField($('pa-body-json'), $('pa-body-err'), 'extra_body');
    if (!bRes.ok) { toast(bRes.error, true); $('pa-body-json').focus(); return false; }
    hdrObj = hRes.value;
    bodyObj = bRes.value;
  }

  const ctxWin = normNum($('pa-ctx-win').value, 0);
  let maxOut = normNum($('pa-max-out').value, 0);
  if (ctxWin > 0 && maxOut >= ctxWin) {
    maxOut = Math.max(0, ctxWin - 1);
    toast('Agent 最大输出已收敛为 ' + maxOut + '（需小于上下文窗口 ' + ctxWin + '）');
  }
  const clampNum = (v, min, max, dflt) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.round(Math.min(max, Math.max(min, n)) * 1000) / 1000;
  };

  item.agent = { contextWindow: ctxWin, maxOutputTokens: maxOut };
  item.generation = {
    temperature: clampNum($('pa-temp').value, 0, 2, 0.95),
    temperatureEnable: $('pa-temp-on').checked,
    topP: clampNum($('pa-topp').value, 0, 1, 0.95),
    topPEnable: $('pa-topp-on').checked,
  };
  item.request = {
    ...(item.request || {}),
    extraHeaders: hdrObj,
    extraHeadersEnable: $('pa-hdr-on').checked,
    extraBody: bodyObj,
    extraBodyEnable: $('pa-body-on').checked,
  };
  item.modified = true;
  markPoolDirty(true);
  renderPoolList();
  closePoolAdvModal();
  return true;
}

// ---- ChatGPT OAuth & Antigravity ACP 操作 ----
function stopOAuthPoll() {
  if (POOL_OAUTH_POLL) {
    clearInterval(POOL_OAUTH_POLL);
    POOL_OAUTH_POLL = null;
  }
}

function closeOAuthModal() {
  stopOAuthPoll();
  const modal = $('pool-oauth-modal');
  if (modal) modal.classList.remove('open');
}

async function startChatGptOAuthFlow() {
  const modal = $('pool-oauth-modal');
  if (!modal) return;
  $('po-status').className = 'ws-preview-note';
  $('po-status').textContent = '正在向本机启动 OAuth 回调监听并生成官方授权链接…';
  $('po-url').value = '';
  $('po-attempt').textContent = '';
  modal.classList.add('open');

  try {
    const r = await post('/auth/chatgpt/login', {});
    POOL_CHATGPT_AUTH = r.auth || POOL_CHATGPT_AUTH;
    $('po-url').value = r.authorizeUrl || '';
    $('po-attempt').textContent = r.attemptId ? ('会话 ' + r.attemptId.slice(0, 8)) : '';
    $('po-status').textContent = '请在打开的 ChatGPT 授权页面登录并确认，等待回调返回…';
    syncOAuthBannerUI();
    renderPoolList();

    if (r.authorizeUrl) {
      try { window.open(r.authorizeUrl, '_blank', 'noopener'); } catch { /* 弹窗可能被拦截 */ }
    }
    stopOAuthPoll();
    POOL_OAUTH_POLL = setInterval(async () => {
      try {
        const stRes = await api('/auth/chatgpt/status');
        const auth = stRes.auth || {};
        POOL_CHATGPT_AUTH = auth;
        syncOAuthBannerUI();
        if (auth.connected && !auth.authorizeUrl) {
          stopOAuthPoll();
          closeOAuthModal();
          renderPoolList();
          toast('ChatGPT OAuth 登录成功：' + (auth.email || '已连接'));
        } else if (!auth.authorizeUrl && auth.status === 'error') {
          stopOAuthPoll();
          $('po-status').className = 'bad';
          $('po-status').textContent = '登录失败：' + (auth.error || '授权未完成');
          renderPoolList();
        }
      } catch { /* 轮询暂跳过 */ }
    }, 1500);
  } catch (e) {
    $('po-status').className = 'bad';
    $('po-status').textContent = '无法启动 OAuth 登录：' + e.message;
  }
}

async function cancelChatGptOAuthFlow() {
  stopOAuthPoll();
  try {
    const r = await post('/auth/chatgpt/cancel', {});
    if (r.auth) POOL_CHATGPT_AUTH = r.auth;
  } catch { /* ignore */ }
  closeOAuthModal();
  syncOAuthBannerUI();
  renderPoolList();
  toast('已取消 ChatGPT OAuth 登录');
}

async function logoutChatGptOAuth() {
  try {
    const r = await post('/auth/chatgpt/logout', {});
    POOL_CHATGPT_AUTH = r.auth || { connected: false, status: 'idle', email: '', accountId: '', expiresAt: 0, authorizeUrl: '', attemptId: '', error: '' };
    syncOAuthBannerUI();
    renderPoolList();
    toast('已退出 ChatGPT OAuth 登录');
  } catch (e) {
    toast(e.message, true);
  }
}

async function checkAcpStatus(force = true) {
  POOL_ACP_AUTH = { ...POOL_ACP_AUTH, status: 'checking' };
  syncAcpBannerUI();
  renderPoolList();
  try {
    const r = await post('/auth/acp/check', { force: force !== false });
    POOL_ACP_AUTH = r.auth || POOL_ACP_AUTH;
    syncAcpBannerUI();
    renderPoolList();
    toast(POOL_ACP_AUTH.status === 'connected' ? '本机 Antigravity CLI（agy）已连接' : ('CLI 未就绪：' + (POOL_ACP_AUTH.error || '请检查 agy CLI 安装与登录')), POOL_ACP_AUTH.status !== 'connected');
  } catch (e) {
    POOL_ACP_AUTH = { status: 'disconnected', revision: POOL_ACP_AUTH.revision, error: e.message };
    syncAcpBannerUI();
    renderPoolList();
    toast(e.message, true);
  }
}

// ---- 模型列表选择器 ----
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
      if (m.name && m.name !== m.id) b.title = m.name + (m.ownedBy ? ' · ' + m.ownedBy : '');
      else if (m.ownedBy) b.title = m.ownedBy;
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

async function openModelsSelectorModal({ id, copyKeyFrom, useMagpieKey, authType, endpoint, key, profileId, currentModel, onPick }) {
  const modal = $('pool-models-modal');
  if (!modal) return;
  const isOAuth = authType === 'oauth';
  const isAcp = profileId === 'antigravity-acp';
  if (!isOAuth && !isAcp && (!endpoint || !isValidHttpUrl(endpoint))) {
    toast('先填写合法的 http:// 或 https:// API 端点', true);
    return;
  }
  const reqSeq = Symbol();
  POOL_MODELS_CTX = { seq: reqSeq, models: [], selected: currentModel || '', onPick };
  if ($('pm-search')) $('pm-search').value = '';
  $('pm-status').textContent = isAcp ? '正在查询本机 Antigravity CLI 可用模型…' : '正在拉取模型目录…';
  $('pm-status').className = 'muted';
  if ($('pm-count')) $('pm-count').textContent = '';
  $('pm-list').innerHTML = '<div class="muted">加载中…</div>';
  $('pm-confirm').disabled = true;
  modal.classList.add('open');

  try {
    const r = await post('/models/list', {
      id: id || '',
      ...(isOAuth ? {} : { copyKeyFrom: copyKeyFrom || '', useMagpieSavedKey: Boolean(useMagpieKey), key: key || '' }),
      authType: authType || 'api_key',
      endpoint: effectiveEndpoint(authType, endpoint),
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

// ---- Magpie 弹窗 ----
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
  POOL_PROFILES.filter((p) => p.protocol !== 'antigravity-acp').forEach((p) => {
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
    const isAcp = Boolean(item.profile && item.profile.id === 'antigravity-acp');
    const ep = isAcp ? '' : effectiveEndpoint(item.authType, item.endpoint);
    if (!isAcp && (!ep || !isValidHttpUrl(ep))) {
      throw new Error('端点「' + id + '」的 API 端点为空或不合法（须为 http:// 或 https://）');
    }
    out.push(buildWorkerPayload({ ...item, endpoint: ep }, id));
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
  const ctx = POOL_EDIT_CTX;
  if (ctx && !ctx.create) {
    const target = ctx.savedId && POOL_ITEMS.find(item => item.id === ctx.savedId);
    ctx.conflict = !target;
    ctx.uid = target?._uid || '';
    syncEditRoleButtons();
  }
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
    if (!$('pe-preserve').checked && p.id !== 'antigravity-acp') $('pe-endpoint').value = p.endpoint || '';
    syncBasicModalMode();
    paintEditProfileFields(p.id, readProfileFields());
  });
  $('pe-auth-type')?.addEventListener('change', () => {
    syncBasicModalMode();
    paintEditProfileFields($('pe-profile').value, readProfileFields());
  });
  $('pe-oauth-btn')?.addEventListener('click', () => {
    if (POOL_CHATGPT_AUTH.connected) logoutChatGptOAuth();
    else startChatGptOAuthFlow();
  });
  $('pe-acp-check')?.addEventListener('click', () => checkAcpStatus(true));

  $('pe-endpoint')?.addEventListener('input', () => {
    $('pe-preserve').checked = true;
    updateEditReqUrlPreview();
    paintEditProfileFields($('pe-profile').value, readProfileFields());
  });
  $('pe-id')?.addEventListener('input', () => {
    if (POOL_EDIT_CTX) POOL_EDIT_CTX.idAuto = false;
  });
  $('pe-model')?.addEventListener('input', () => {
    updateEditReqUrlPreview();
    paintEditProfileFields($('pe-profile').value, readProfileFields());
    if (!POOL_EDIT_CTX || !POOL_EDIT_CTX.create) return;
    const raw = $('pe-model').value.trim();
    if (POOL_EDIT_CTX.idAuto || !$('pe-id').value.trim()) {
      $('pe-id').value = raw ? uniqueWorkerId(raw, POOL_EDIT_CTX.uid) : '';
      POOL_EDIT_CTX.idAuto = true;
    }
  });
  $('pe-key')?.addEventListener('input', updateEditKeyCount);
  $('pe-key-copy')?.addEventListener('click', () => {
    const typed = String(($('pe-key') && $('pe-key').value) || '').trim();
    if (typed) { copyPoolText(typed, '已复制 API Key'); return; }
    if (POOL_EDIT_CTX && POOL_EDIT_CTX.uid) copyPoolWorkerKey(POOL_EDIT_CTX.uid);
    else toast('该端点还没有保存 API Key', true);
  });
  $('pe-rename-btn')?.addEventListener('click', async () => {
    if (!POOL_EDIT_CTX || !POOL_EDIT_CTX.uid) return;
    const ctx = POOL_EDIT_CTX;
    const ok = await renamePoolItem(ctx.uid);
    if (ok && POOL_EDIT_CTX === ctx) {
      const it = POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid);
      if (it) {
        POOL_EDIT_CTX.savedId = it.id;
        $('pe-id').value = it.id;
        $('pe-title').textContent = '模型基础设置 · ' + it.id;
        syncEditRoleButtons();
      }
    }
  });
  $('pe-on')?.addEventListener('change', syncEditRoleButtons);
  ['translate', 'agent'].forEach((role) => {
    const btn = $(role === 'translate' ? 'pe-set-translate' : 'pe-set-agent');
    if (!btn) return;
    btn.addEventListener('click', async () => {
      if (!POOL_EDIT_CTX || !POOL_EDIT_CTX.uid) return;
      btn.disabled = true;
      try {
        await setPoolWorkerRole(POOL_EDIT_CTX.uid, role);
      } finally {
        syncEditRoleButtons();
      }
    });
  });
  $('pe-fetch-models')?.addEventListener('click', () => {
    if (!POOL_EDIT_CTX) return;
    const profileId = $('pe-profile').value;
    const isResponses = (profileById(profileId) || {}).protocol === 'openai-responses';
    const authType = (isResponses && $('pe-auth-type') && $('pe-auth-type').value === 'oauth') ? 'oauth' : 'api_key';
    const ctx = POOL_EDIT_CTX;
    openModelsSelectorModal({
      id: POOL_EDIT_CTX.savedId || '',
      copyKeyFrom: POOL_EDIT_CTX.copyKeyFrom || '',
      useMagpieKey: POOL_EDIT_CTX.useMagpieKey === true,
      authType,
      endpoint: $('pe-endpoint').value.trim(),
      key: $('pe-key').value,
      profileId,
      currentModel: $('pe-model').value.trim(),
      onPick: (modelId) => {
        if (ctx !== POOL_EDIT_CTX) return;
        $('pe-model').value = modelId;
        $('pe-model').dispatchEvent(new Event('input'));
      },
    });
  });
  $('pe-test')?.addEventListener('click', async () => {
    if (!POOL_EDIT_CTX) return;
    let payload;
    try { payload = readPoolEditPayload(); } catch (e) { toast(e.message, true); return; }
    const existing = POOL_EDIT_CTX.uid ? POOL_ITEMS.find((x) => x._uid === POOL_EDIT_CTX.uid) : null;
    const ctx = POOL_EDIT_CTX;
    const fullWorker = buildWorkerPayload({
      ...existing,
      ...payload,
      request: { ...((existing && existing.request) || {}), speedLevel: payload.speedLevel },
    });
    $('pe-test').disabled = true;
    $('pe-test-out').className = 'muted';
    $('pe-test-out').textContent = '测试中…';
    try {
      const body = POOL_EDIT_CTX.savedId
        ? { id: POOL_EDIT_CTX.savedId, worker: fullWorker }
        : { worker: { ...fullWorker, id: undefined } };
      const r = await post('/workspace/test-worker', body);
      if (ctx !== POOL_EDIT_CTX) return;
      const summary = r.ok
        ? ('通过 · ' + (r.model || '') + ' · ' + (r.protocol || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms · ' + String(r.content || '').slice(0, 60))
        : ('失败：' + (r.error || '未知错误'));
      $('pe-test-out').className = r.ok ? 'ok' : 'bad';
      $('pe-test-out').textContent = summary;
      if (existing) { existing.testResult = { ok: r.ok === true, text: summary }; renderPoolList(); }
    } catch (e) {
      if (ctx !== POOL_EDIT_CTX) return;
      $('pe-test-out').className = 'bad';
      $('pe-test-out').textContent = '失败：' + e.message;
    } finally {
      if (ctx === POOL_EDIT_CTX) $('pe-test').disabled = false;
    }
  });
  $('pe-apply')?.addEventListener('click', applyPoolEditModal);
  $('pe-apply-save')?.addEventListener('click', () => {
    if (applyPoolEditModal()) $('pool-save')?.click();
  });

  // 任务设置弹窗事件
  $('pt-close')?.addEventListener('click', closePoolTaskModal);
  $('pt-cancel')?.addEventListener('click', closePoolTaskModal);
  $('pool-task-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('pool-task-modal')) closePoolTaskModal();
  });
  $('pt-apply')?.addEventListener('click', applyPoolTaskModal);
  $('pt-apply-save')?.addEventListener('click', () => {
    if (applyPoolTaskModal()) $('pool-save')?.click();
  });

  // 高级设置弹窗事件
  $('pa-close')?.addEventListener('click', closePoolAdvModal);
  $('pa-cancel')?.addEventListener('click', closePoolAdvModal);
  $('pool-adv-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('pool-adv-modal')) closePoolAdvModal();
  });
  ['pa-temp-on', 'pa-topp-on', 'pa-hdr-on', 'pa-body-on'].forEach((id) => {
    $(id)?.addEventListener('change', syncAdvModalControls);
  });
  $('pa-hdr-json')?.addEventListener('input', () => parseJsonObjectField($('pa-hdr-json'), $('pa-hdr-err'), 'extra_headers'));
  $('pa-body-json')?.addEventListener('input', () => parseJsonObjectField($('pa-body-json'), $('pa-body-err'), 'extra_body'));
  $('pa-apply')?.addEventListener('click', applyPoolAdvModal);
  $('pa-apply-save')?.addEventListener('click', () => {
    if (applyPoolAdvModal()) $('pool-save')?.click();
  });

  // ChatGPT OAuth 弹窗事件
  $('po-close')?.addEventListener('click', cancelChatGptOAuthFlow);
  $('po-cancel')?.addEventListener('click', cancelChatGptOAuthFlow);
  $('po-open-url')?.addEventListener('click', () => {
    const url = $('po-url') ? $('po-url').value : '';
    if (url) window.open(url, '_blank', 'noopener');
  });
  $('po-copy-url')?.addEventListener('click', () => {
    const text = $('po-url') ? $('po-url').value : '';
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('已复制授权链接'), () => toast('复制失败，请手动选中复制', true));
    } else {
      $('po-url').select();
      try { document.execCommand('copy'); toast('已复制授权链接'); } catch { toast('复制失败', true); }
    }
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
