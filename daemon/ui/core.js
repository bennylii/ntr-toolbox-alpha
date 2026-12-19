// daemon/ui/core.js —— 基础工具、全局状态、导航切换与项目选择同步
const $ = (id) => document.getElementById(id);
const api = async (path, options) => {
  const res = await fetch(path, options);
  let data = null;
  try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
  if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
};
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const rawUpload = async (file) => {
  const res = await fetch('/lg/upload?raw=1&filename=' + encodeURIComponent(file.name), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
  if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
};

let TOAST_TIMER = null;
const toast = (msg, bad) => {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('bad', !!bad);
  el.classList.add('show');
  if (TOAST_TIMER) clearTimeout(TOAST_TIMER);
  TOAST_TIMER = setTimeout(() => {
    el.classList.remove('show');
    TOAST_TIMER = null;
  }, bad ? 5000 : 2200);
};

// Segoe MDL2 Assets 字形：用 String.fromCodePoint 生成
const mdlCp = (code) => String.fromCodePoint(typeof code === 'string' && code.indexOf('0x') === 0 ? parseInt(code, 16) : code);
const mdlIcon = (code, cls) => {
  const span = document.createElement('span');
  span.className = 'ico-mdl' + (cls ? ' ' + cls : '');
  span.textContent = mdlCp(code);
  return span;
};
const paintIcons = (root) => {
  (root || document).querySelectorAll('[data-icon]').forEach((el) => {
    if (!el.textContent) el.textContent = mdlCp(el.dataset.icon);
  });
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = (ms) => (ms ? new Date(Number(ms)).toLocaleString() : '—');
const isValidHttpUrl = (v) => /^https?:\/\/\S+/i.test(String(v || '').trim());

const STATUS_ZH = {
  pending: '待处理',
  running: '运行中',
  queued: '排队中',
  done: '已完成',
  failed: '失败',
  applied: '已应用',
  rejected: '已驳回',
  stale: '失效',
  superseded: '被取代',
  stopped: '已停止',
  ignored: '忽略',
  idle: '空闲',
  'need-auth': '凭据失效',
};
const JOB_KIND_ZH = {
  translate: '翻译',
  glossary: '术语管线',
  check: '质检',
  'lg-import': 'LG 导入',
  'lg-readback': '回读校验',
};
const zhStatus = (st) => STATUS_ZH[String(st || '')] || String(st || '—');
const zhJobKind = (k) => JOB_KIND_ZH[String(k || '')] || String(k || '—');

const VALID_TABS = new Set(['agent', 'workspace', 'books', 'review', 'rules', 'prompts', 'settings', 'jobs', 'status']);
let TAB = 'agent';
let STATE = { books: [], runs: [], queue: [] };
let LAST_SYNC_AT = 0;
let PROJECT = localStorage.getItem('ntr-daemon-project') || '';
let POOL_DIRTY = false;
let WS_CFG_DIRTY = false;
let PROMPT_TPL_DIRTY = false;
let MEMORY_DIRTY = false;
let SKILL_DIRTY = false;
let PROMPTS_DIRTY = false;
let PRESET_DIRTY = false;

function hasUnsavedChanges() {
  const settingsDirty = typeof SETTINGS_DIRTY === 'object' && SETTINGS_DIRTY && Object.values(SETTINGS_DIRTY).some(Boolean);
  return Boolean(POOL_DIRTY || settingsDirty || WS_CFG_DIRTY || PROMPT_TPL_DIRTY || MEMORY_DIRTY || SKILL_DIRTY || PROMPTS_DIRTY || PRESET_DIRTY);
}

function updateSideDirtyBadges() {
  const settingsDirty = Boolean(POOL_DIRTY || (typeof SETTINGS_DIRTY === 'object' && SETTINGS_DIRTY && Object.values(SETTINGS_DIRTY).some(Boolean)));
  const byTab = {
    workspace: !!WS_CFG_DIRTY,
    rules: !!PRESET_DIRTY,
    prompts: Boolean(PROMPT_TPL_DIRTY || MEMORY_DIRTY || SKILL_DIRTY || PROMPTS_DIRTY),
    settings: settingsDirty,
  };
  document.querySelectorAll('#side-nav button[data-tab]').forEach((btn) => {
    const tab = btn.dataset.tab;
    if (!(tab in byTab)) return;
    let badge = btn.querySelector('.nav-dirty');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'nav-dirty';
      btn.appendChild(badge);
    }
    const dirty = !!byTab[tab];
    badge.classList.toggle('show', dirty);
    badge.textContent = dirty ? '*' : '';
  });
}

function syncPromptsDirty() {
  PROMPTS_DIRTY = Boolean(PROMPT_TPL_DIRTY || MEMORY_DIRTY || SKILL_DIRTY);
  updateSideDirtyBadges();
}

function setPresetDirty(dirty) {
  PRESET_DIRTY = !!dirty;
  const badge = $('preset-dirty-badge');
  if (badge) badge.style.display = PRESET_DIRTY ? 'inline-block' : 'none';
  updateSideDirtyBadges();
}

window.addEventListener('beforeunload', (ev) => {
  if (hasUnsavedChanges()) {
    ev.preventDefault();
    ev.returnValue = '';
  }
});

function setContentMode(tab) {
  const box = document.querySelector('.main > .content');
  if (box) box.classList.toggle('agent-active', tab === 'agent');
}

async function setTab(name, opts) {
  const tab = VALID_TABS.has(name) ? name : 'agent';
  const updateHash = !opts || opts.updateHash !== false;
  TAB = tab;
  let activeTitle = '';
  document.querySelectorAll('#side-nav button[data-tab]').forEach((b) => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    if (on) {
      b.setAttribute('aria-current', 'page');
      activeTitle = b.dataset.title || b.textContent.trim();
    } else {
      b.removeAttribute('aria-current');
    }
  });
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + tab));
  if ($('page-title') && activeTitle) $('page-title').textContent = activeTitle;
  setContentMode(tab);
  if (updateHash && location.hash !== '#' + tab) {
    try { history.replaceState(null, '', '#' + tab); } catch (e) { location.hash = '#' + tab; }
  }

  if (tab === 'workspace') {
    if (typeof jobsStopPolling === 'function') jobsStopPolling();
    if (typeof statusStopPolling === 'function') statusStopPolling();
    if (typeof wsStartPolling === 'function') wsStartPolling();
    return;
  }
  if (typeof wsStopPolling === 'function') wsStopPolling();
  if (tab !== 'status' && typeof statusStopPolling === 'function') statusStopPolling();
  if (tab === 'jobs') {
    await refresh();
    if (typeof jobsStartPolling === 'function') jobsStartPolling();
    return;
  }
  if (typeof jobsStopPolling === 'function') jobsStopPolling();
  if (tab === 'agent') {
    if (typeof agentInit === 'function') await agentInit();
    return;
  }
  if (tab === 'settings') {
    if (typeof loadSettings === 'function') await loadSettings();
    await refresh();
    return;
  }
  if (tab === 'review') {
    await refresh();
    if (typeof rvRefresh === 'function') await rvRefresh(true);
    rvResumeBatch();
    return;
  }
  if (tab === 'rules') {
    if (!PRESET_DIRTY && typeof loadRules === 'function') await loadRules();
    await refresh();
    return;
  }
  if (tab === 'prompts') {
    if (typeof loadPromptsTab === 'function') await loadPromptsTab();
    await refresh();
    return;
  }
  if (tab === 'status') {
    await refresh();
    if (typeof statusStartPolling === 'function') statusStartPolling();
    return;
  }
  await refresh();
}

let PROJECT_SELECT_SIG = '';
function renderProjectSelect() {
  if (PROJECT && !(STATE.books || []).some((b) => b.key === PROJECT)) {
    PROJECT = '';
    localStorage.removeItem('ntr-daemon-project');
  }
  // 项目很多时（数千本）每次 refresh 重建上千 <option> 很贵：按书籍列表 + 当前选择做签名缓存，
  // 内容不变则只同步 value，不重写 innerHTML。
  const books = STATE.books || [];
  const sig = books.map((b) => b.key + '\u0001' + (b.title || '')).join('\u0002') + '\u0003' + PROJECT;
  if (sig !== PROJECT_SELECT_SIG) {
    const html = '<option value="">通用（全局视角）</option>' + books.map((b) =>
      '<option value="' + esc(b.key) + '"' + (b.key === PROJECT ? ' selected' : '') + '>' + esc(String(b.title || b.key).slice(0, 30)) + '</option>').join('');
    for (const id of ['project-select', 'topbar-book']) {
      const sel = $(id);
      if (!sel) continue;
      sel.innerHTML = html;
    }
    PROJECT_SELECT_SIG = sig;
  }
  for (const id of ['project-select', 'topbar-book']) {
    const sel = $(id);
    if (sel) sel.value = PROJECT;
  }
  const scope = $('rule-scope');
  if (scope) scope.value = PROJECT ? 'project' : 'global';
}

function onProjectChange(val) {
  PROJECT = val || '';
  if (PROJECT) localStorage.setItem('ntr-daemon-project', PROJECT);
  else localStorage.removeItem('ntr-daemon-project');
  renderProjectSelect();
  if (TAB === 'review') rvAutoControls();
  refresh();
  if (!PRESET_DIRTY && typeof loadRules === 'function') loadRules();
  if (!MEMORY_DIRTY && typeof loadPromptsMemory === 'function') loadPromptsMemory();
  if (!PROMPT_TPL_DIRTY && typeof loadPromptOverrides === 'function') loadPromptOverrides();
}

async function refresh() {
  try {
    const status = await api('/status');
    STATE.books = status.books || [];
    STATE.defaultBookOrigin = status.defaultBookOrigin;
    STATE.runs = status.runs || [];
    const q = status.queue || [];
    STATE.queue = q;
    renderProjectSelect();
    const hdrParts = [];
    hdrParts.push('v' + (status.version || '?'));
    if (PROJECT) hdrParts.push('项目 ' + String(((STATE.books || []).find((b) => b.key === PROJECT) || {}).title || PROJECT).slice(0, 18));
    hdrParts.push('队列 ' + q.filter((x) => x.state === 'running' || x.state === 'queued').length);
    hdrParts.push('在途 ' + ((status.llm && status.llm.inFlightNow) || 0) + '/' + ((status.llm && status.llm.maxInFlight) || '?'));
    hdrParts.push('端点 ' + ((status.llm && status.llm.workers) || 0));
    hdrParts.push('用量 ' + ((status.usage && status.usage.requests) || 0) + ' req / ' + ((status.usage && (status.usage.promptTokens + status.usage.completionTokens)) || 0) + ' tok');
    $('hdr').textContent = hdrParts.join(' · ');
    $('side-status').textContent = '队列 ' + q.filter((x) => x.state !== 'done' && x.state !== 'failed').length +
      ' · 在途 ' + ((status.llm && status.llm.inFlightNow) || 0) +
      ' · RSS ' + ((status.metrics || []).length ? (status.metrics[status.metrics.length - 1].rss || 0).toFixed(0) + 'MB' : '—');
    if (typeof renderJobs === 'function') renderJobs(status);
    if (typeof renderStatus === 'function') renderStatus(status);
    if (TAB === 'books' && typeof renderBooks === 'function') renderBooks();
    if (typeof rvUpdateBadge === 'function' && status.reviewSummary) rvUpdateBadge(status.reviewSummary);
    if (typeof renderAgentSessions === 'function' && typeof AGENT === 'object' && AGENT && Array.isArray(AGENT.lastSessions)) {
      renderAgentSessions(AGENT.lastSessions);
    }
  } catch (e) {
    if ($('hdr')) $('hdr').textContent = 'daemon 不可达：' + e.message;
  }
}
