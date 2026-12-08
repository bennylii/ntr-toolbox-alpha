// daemon/ui/agent.js —— 助手对话、会话管理、SSE 事件流、审批与 @技能 / 斜杠命令
let AGENT = {
  session: localStorage.getItem('ntr-daemon-agent-session') || '',
  es: null,
  polling: null,
  messages: [],
  pending: null,
  running: false,
  usage: null,
  transport: '',
  sessionBook: '',
  sessionTitle: '',
  step: 0,
  revision: 0,
  decisionSig: '',
  lastSessions: [],
  nodes: new Map(),
  localCount: 0,
  pinned: true,
  lockScroll: false,
  cfg: null,
  askTimer: null,
  sseBackoffMs: 2000,
  sseRetryTimer: null,
};
let lastSessions = [];
let AGENT_MENTION = { active: false, items: [], index: 0, kind: '', from: 0 };
let AGENT_SKILLS = null;
let agentSkillEdit = null;

function agentLine(cls, text) { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; }
function agentRelTime(at) {
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return Math.floor(diff / 86400000) + ' 天前';
}
function agentClock(at) {
  if (!at) return '';
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}
function agentToolResult(tc) {
  return (AGENT.messages || []).find(function (x) { return x.role === 'tool' && x.toolCallId === tc.id; }) || null;
}
function agentCopyFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
  ta.remove();
}
function agentCopy(text, btn) {
  const done = function () {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(function () { btn.textContent = old; }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, function () { agentCopyFallback(text); done(); });
    return;
  }
  agentCopyFallback(text); done();
}

const AGENT_SUGGESTIONS = [
  '盘点这本书的术语落地情况，列出未落地清单',
  '跑一次质检，汇总七码分布',
  '整理术语表（先给提案，不要直接写）',
  '看看最近一次翻译 run 的失败章节',
];

function agentEmptyHero() {
  const wrap = document.createElement('div'); wrap.className = 'empty-hero';
  const logo = document.createElement('div'); logo.className = 'eh-logo'; logo.textContent = mdlCp('0xE8BD');
  const h = document.createElement('h2'); h.textContent = '要做什么？';
  const p = document.createElement('p'); p.textContent = '让助手查书、跑质检、整理术语表，或改规则与提示词；@技能名 可点名技能，/help 看命令。';
  const sug = document.createElement('div'); sug.className = 'suggest';
  AGENT_SUGGESTIONS.forEach(function (text) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'sug'; b.textContent = text;
    b.addEventListener('click', function () { const input = $('agent-input'); input.value = text; input.focus(); agentGrowInput(); syncAgentSendBtn(); });
    sug.appendChild(b);
  });
  wrap.appendChild(logo); wrap.appendChild(h); wrap.appendChild(p); wrap.appendChild(sug);
  return wrap;
}
function agentEnsureHero(show) {
  const box = $('agent-log');
  if (!box) return;
  const hero = AGENT.nodes.get('hero');
  if (show && !hero) { const node = agentEmptyHero(); AGENT.nodes.set('hero', node); box.appendChild(node); return; }
  if (!show && hero) { hero.remove(); AGENT.nodes.delete('hero'); }
}
function agentToolSec(title, text) {
  const sec = document.createElement('div'); sec.className = 'tool-sec';
  const label = document.createElement('b'); label.textContent = title;
  const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'icon-btn cp'; cp.textContent = '复制'; cp.dataset.copy = text;
  const pre = document.createElement('pre'); pre.className = 'tool-pre'; pre.textContent = String(text).slice(0, 4000);
  sec.appendChild(label); sec.appendChild(cp); sec.appendChild(pre);
  return sec;
}
function agentToolCard(tc) {
  const result = agentToolResult(tc);
  const okFlag = result ? /"ok"\s*:\s*true/.test(String(result.content || '')) : false;
  const card = document.createElement('details'); card.className = 'tool';
  const summary = document.createElement('summary');
  const name = document.createElement('span'); name.className = 't-name';
  name.appendChild(mdlIcon('0xE90F'));
  name.appendChild(document.createTextNode(' ' + tc.name));
  const state = document.createElement('span'); state.className = 'st ' + (result ? (okFlag ? 'ok' : 'bad') : 'run');
  state.textContent = result ? (okFlag ? '● 完成' : '● 有异常') : '● 执行中';
  summary.appendChild(name); summary.appendChild(state);
  card.appendChild(summary);
  const body = document.createElement('div'); body.className = 'tool-body';
  body.appendChild(agentToolSec('参数', String(tc.argsRaw || JSON.stringify(tc.args || {}, null, 2))));
  if (result) body.appendChild(agentToolSec('结果', String(result.content || '')));
  card.appendChild(body);
  return card;
}
function agentMsgSig(m, isLastAssistant) {
  if (m.role === 'assistant') {
    const tools = (m.toolCalls || []).map(function (tc) {
      const r = agentToolResult(tc);
      return tc.name + ':' + String(tc.argsRaw || '').length + ':' + (r ? String(r.content || '').length : -1);
    }).join(',');
    return 'a|' + String(m.content || '').length + '|' + tools + '|' + (isLastAssistant ? 1 : 0);
  }
  return m.role + '|' + String(m.content || '').length;
}
function agentBuildMsg(m) {
  if (m.role === 'user') {
    const row = document.createElement('div'); row.className = 'msg user';
    const acts = document.createElement('div'); acts.className = 'msg-actions';
    const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'icon-btn'; edit.textContent = '编辑';
    edit.addEventListener('click', function () { agentStartEdit(m, row); });
    acts.appendChild(edit);
    row.appendChild(acts);
    const bubble = document.createElement('div'); bubble.className = 'bubble md';
    bubble.innerHTML = renderMarkdown(m.content || '');
    row.appendChild(bubble);
    return row;
  }
  if (m.role === 'assistant') {
    const row = document.createElement('div'); row.className = 'msg assistant';
    const meta = document.createElement('div'); meta.className = 'msg-meta';
    const toks = m.usage ? ((m.usage.promptTokens || 0) + (m.usage.completionTokens || 0)) : 0;
    const label = document.createElement('span');
    label.textContent = '助手' + (m.at ? ' · ' + agentClock(m.at) : '') + (toks ? ' · ' + toks + ' tok' : '');
    meta.appendChild(label);
    const acts = document.createElement('div'); acts.className = 'msg-actions';
    const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'icon-btn'; cp.textContent = '复制';
    cp.dataset.copy = String(m.content || '');
    acts.appendChild(cp);
    const lastAssistant = (AGENT.messages || []).filter(function (x) { return x.role === 'assistant'; }).pop();
    if (lastAssistant && lastAssistant.seq === m.seq) {
      const redo = document.createElement('button'); redo.type = 'button'; redo.className = 'icon-btn'; redo.textContent = '重新生成';
      redo.title = '丢弃这一轮的回答重跑（用户消息保留）';
      redo.addEventListener('click', agentRegenerate);
      acts.appendChild(redo);
    }
    meta.appendChild(acts);
    row.appendChild(meta);
    if (m.content) { const content = document.createElement('div'); content.className = 'content md'; content.innerHTML = renderMarkdown(m.content); row.appendChild(content); }
    (m.toolCalls || []).forEach(function (tc) { row.appendChild(agentToolCard(tc)); });
    return row;
  }
  return agentLine('msg system', '工具结果：' + String(m.content || '').slice(0, 200));
}

function agentStartEdit(m, row) {
  if (AGENT.running) { toast('该会话正在跑一轮，先停止再编辑', true); return; }
  row.innerHTML = '';
  const box = document.createElement('div'); box.className = 'edit-box';
  const ta = document.createElement('textarea'); ta.value = String(m.content || '');
  const bar = document.createElement('div'); bar.className = 'edit-bar';
  const save = document.createElement('button'); save.type = 'button'; save.className = 'btn'; save.textContent = '保存并重发';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn ghost'; cancel.textContent = '取消';
  save.addEventListener('click', async function () {
    const text = ta.value.trim();
    if (text === '') { toast('内容不能为空', true); return; }
    try {
      await post('/agent/message/edit', { session: AGENT.session, seq: m.seq, message: text, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
      renderAgentMessages(true);
      agentRefresh();
    } catch (e) { toast(e.message, true); }
  });
  cancel.addEventListener('click', function () { renderAgentMessages(true); });
  bar.appendChild(save); bar.appendChild(cancel);
  box.appendChild(ta); box.appendChild(bar);
  row.appendChild(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

async function agentRegenerate() {
  if (!AGENT.session || AGENT.running) return;
  try {
    await post('/agent/message/regenerate', { session: AGENT.session, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
    renderAgentMessages(true);
    toast('已重新生成');
    agentRefresh();
  } catch (e) { toast(e.message, true); }
}

async function agentRenameSession(sid) {
  const target = sid || AGENT.session;
  if (!target) { toast('先选择会话', true); return; }
  if (AGENT.running && target === AGENT.session) { toast('该会话正在跑一轮，先停止再重命名', true); return; }
  const cur = (lastSessions.find(function (x) { return x.id === target; }) || {}).title || '';
  const input = prompt('会话标题', cur);
  if (input == null) return;
  const title = input.trim();
  if (title === '') { toast('标题不能为空', true); return; }
  try { await post('/agent/session/rename', { session: target, title: title }); toast('已重命名'); await agentInit(); }
  catch (e) { toast(e.message, true); }
}

async function agentDeleteSession(sid) {
  const target = sid || AGENT.session;
  if (!target) { toast('先选择会话', true); return; }
  if (AGENT.running && target === AGENT.session) { toast('该会话正在跑一轮，先停止再删除', true); return; }
  const name = (lastSessions.find(function (x) { return x.id === target; }) || {}).title || target.slice(0, 8);
  if (!confirm('删除会话「' + name + '」？该会话的消息与审批记录都会从本地 daemon 删除（站点数据不动）。')) return;
  try {
    await post('/agent/session/delete', { session: target });
    if (AGENT.session === target) {
      AGENT.session = '';
      AGENT.revision = 0;
      localStorage.removeItem('ntr-daemon-agent-session');
      AGENT.messages = []; AGENT.pending = null; AGENT.localCount = 0; AGENT.decisionSig = '';
      if ($('agent-doing')) $('agent-doing').textContent = '';
      agentSyncTitle();
      renderAgentMessages(true); renderAgentDecision();
    }
    toast('已删除会话');
    await agentInit();
  } catch (e) { toast(e.message, true); }
}

function renderAgentMessages(reset) {
  const box = $('agent-log');
  if (!box) return;
  if (reset) { box.innerHTML = ''; AGENT.nodes = new Map(); AGENT.localCount = 0; }
  const seen = {};
  const lastAssistant = (AGENT.messages || []).filter(function (x) { return x.role === 'assistant'; }).pop();
  const lastAssistantSeq = lastAssistant ? lastAssistant.seq : -1;
  (AGENT.messages || []).forEach(function (m) {
    const key = String(m.seq);
    seen[key] = true;
    const isLast = m.role === 'assistant' && m.seq === lastAssistantSeq;
    const sig = agentMsgSig(m, isLast);
    const node = AGENT.nodes.get(key);
    if (!node) {
      const fresh = agentBuildMsg(m); fresh.dataset.sig = sig;
      AGENT.nodes.set(key, fresh); box.appendChild(fresh);
    } else if (node.dataset.sig !== sig) {
      const fresh = agentBuildMsg(m); fresh.dataset.sig = sig;
      node.replaceWith(fresh); AGENT.nodes.set(key, fresh);
    }
  });
  AGENT.nodes.forEach(function (node, key) {
    const k = String(key);
    if (k === 'hero' || k.charAt(0) === 'l') return;
    if (!seen[k]) { node.remove(); AGENT.nodes.delete(key); }
  });
  agentEnsureHero((AGENT.messages || []).length === 0 && AGENT.localCount === 0);
  agentSyncCursor();
  agentMaybeScroll();
}

function agentSyncCursor() {
  const box = $('agent-log');
  if (!box) return;
  const old = box.querySelector('.cursor');
  if (old) old.remove();
  if (!AGENT.running) return;
  const rows = box.querySelectorAll('.msg.assistant');
  const last = rows[rows.length - 1];
  if (!last) return;
  const cursor = document.createElement('span'); cursor.className = 'cursor';
  (last.querySelector('.content') || last).appendChild(cursor);
}
function agentAtBottom() { const box = $('agent-log'); return box.scrollHeight - box.scrollTop - box.clientHeight < 80; }
function agentShowBottom(show) { const b = $('agent-bottom'); if (b) b.style.display = show ? 'block' : 'none'; }
function agentScrollBottom() {
  const box = $('agent-log');
  AGENT.pinned = true; agentShowBottom(false);
  AGENT.lockScroll = true;
  box.scrollTop = box.scrollHeight;
  requestAnimationFrame(function () {
    if (AGENT.pinned) box.scrollTop = box.scrollHeight;
    setTimeout(function () { AGENT.lockScroll = false; }, 80);
  });
}
function agentMaybeScroll() { if (AGENT.pinned) agentScrollBottom(); else agentShowBottom(true); }
function agentGrowInput() {
  const t = $('agent-input');
  if (!t) return;
  t.style.height = 'auto';
  t.style.height = Math.min(200, Math.max(26, t.scrollHeight)) + 'px';
}
function syncAgentSendBtn() {
  const btn = $('agent-send');
  const input = $('agent-input');
  if (!btn) return;
  const isCmd = input && input.value.trim().startsWith('/');
  btn.disabled = AGENT.running && !isCmd;
}
function agentClearAskTimer() { if (AGENT.askTimer) { clearInterval(AGENT.askTimer); AGENT.askTimer = null; } }
function decisionSig(d) {
  return d ? (String(d.id || '') + ':' + String(d.kind || '') + ':' + String(d.status || '')) : '';
}

function renderAgentDecision() {
  const panel = $('agent-decision');
  if (!panel) return;
  const d = AGENT.pending;
  const sig = decisionSig(d);
  if (!d) {
    agentClearAskTimer();
    AGENT.decisionSig = '';
    panel.style.display = 'none';
    panel.innerHTML = '';
    return;
  }
  if (sig === AGENT.decisionSig && panel.style.display !== 'none') return;
  agentClearAskTimer();
  AGENT.decisionSig = sig;
  panel.style.display = 'block';
  panel.innerHTML = '';
  const payload = d.payload || {};
  const preview = payload.preview || {};
  panel.appendChild(agentLine('d-title', d.kind === 'write' ? '需要审批' : '需要回答'));
  const subText = [payload.tool ? '工具 ' + payload.tool : '', String(preview.action || '')].filter(function (x) { return x !== ''; }).join(' · ');
  if (subText) panel.appendChild(agentLine('d-sub', subText));
  const previewText = typeof preview === 'string' ? preview : String(preview.diff || preview.text || preview.summary || '');
  if (previewText) { const pre = document.createElement('pre'); pre.textContent = previewText.slice(0, 4000); panel.appendChild(pre); }
  const raw = document.createElement('details'); raw.className = 'raw';
  const rawHead = document.createElement('summary'); rawHead.textContent = '原始 payload';
  raw.appendChild(rawHead);
  const rawBody = document.createElement('pre'); rawBody.textContent = JSON.stringify(payload, null, 2);
  raw.appendChild(rawBody);
  panel.appendChild(raw);
  const row = document.createElement('div'); row.className = 'd-row';
  if (d.kind === 'question') {
    ((d.payload && d.payload.options) || []).forEach(function (o) {
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = o.label || o.id;
      b.addEventListener('click', function () { agentResolve(d.id, 'allowed', { selected: o.id }); });
      row.appendChild(b);
    });
    const custom = document.createElement('input'); custom.type = 'text'; custom.placeholder = '或直接输入回答（Enter 发送）';
    const sendCustom = document.createElement('button'); sendCustom.className = 'btn ghost'; sendCustom.textContent = '回答';
    const submitCustom = function () { if (custom.value.trim() !== '') agentResolve(d.id, 'allowed', { custom: custom.value.trim() }); };
    sendCustom.addEventListener('click', submitCustom);
    custom.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitCustom(); }
    });
    row.appendChild(custom); row.appendChild(sendCustom);
  } else {
    const allow = document.createElement('button'); allow.className = 'btn'; allow.textContent = '允许本次';
    allow.addEventListener('click', function () { agentResolve(d.id, 'allowed', { via: 'ui' }); });
    const reject = document.createElement('button'); reject.className = 'btn danger'; reject.textContent = '拒绝';
    reject.addEventListener('click', function () { agentResolve(d.id, 'rejected', { via: 'ui' }); });
    row.appendChild(allow); row.appendChild(reject);
  }
  panel.appendChild(row);
  const askCfg = AGENT.cfg || {};
  const timeoutMs = Number(askCfg.decisionTimeoutMs) >= 5000 ? Number(askCfg.decisionTimeoutMs) : 300000;
  const deadline = (Number(d.at) || Date.now()) + timeoutMs;
  const askOptions = (d.payload && d.payload.options) || [];
  if (d.kind === 'question' && askCfg.questionDefaultFirst !== false && askOptions.length > 0) {
    const first = askOptions[0];
    const hint = document.createElement('div'); hint.className = 'muted'; hint.id = 'agent-ask-countdown';
    const tick = function () {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      hint.textContent = left > 0
        ? (left + ' 秒后将默认选：' + (first.label || first.id))
        : '正在按默认项继续…';
    };
    tick();
    AGENT.askTimer = setInterval(tick, 1000);
    panel.appendChild(hint);
  } else if (d.kind === 'write') {
    const hint = document.createElement('div'); hint.className = 'muted'; hint.id = 'agent-ask-countdown';
    const tick = function () {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      hint.textContent = left > 0
        ? (left + ' 秒后未操作将自动拒绝')
        : '审批已超时，请等待处理…';
    };
    tick();
    AGENT.askTimer = setInterval(tick, 1000);
    panel.appendChild(hint);
  }
}

async function agentResolve(id, status, resolution) {
  try { await post('/agent/decision', { id: id, status: status, resolution: resolution || null }); toast(status === 'allowed' ? '已允许' : '已拒绝'); }
  catch (e) { toast(e.message, true); }
  agentRefresh();
}

function agentUsageStats() {
  let rounds = 0; let tokens = 0; let comp = 0; let firstAt = 0; let lastAt = 0;
  for (const m of (AGENT.messages || [])) {
    if (m.role !== 'assistant') continue;
    rounds += 1;
    const u = m.usage || {};
    tokens += (Number(u.promptTokens) || 0) + (Number(u.completionTokens) || 0);
    comp += Number(u.completionTokens) || 0;
    if (m.at) { if (!firstAt || m.at < firstAt) firstAt = m.at; if (m.at > lastAt) lastAt = m.at; }
  }
  const secs = firstAt && lastAt > firstAt ? (lastAt - firstAt) / 1000 : 0;
  return { rounds: rounds, tokens: tokens, tps: secs > 0 && comp > 0 ? Math.round(comp / secs) : 0 };
}

function renderAgentStatus() {
  const stEl = $('agent-status');
  if (!stEl) return;
  const pj = AGENT.sessionBook ? ' · 项目 ' + String(((STATE.books || []).find((b) => b.key === AGENT.sessionBook) || {}).title || AGENT.sessionBook).slice(0, 16) : '';
  const us = agentUsageStats();
  const usageText = '请求 ' + (AGENT.usage ? AGENT.usage.requests : 0) +
    (us.rounds > 0
      ? ' · ' + us.rounds + ' 轮 / ' + us.tokens + ' tokens' + (us.tps > 0 ? ' / ~' + us.tps + ' tok/s' : '')
      : ' / ' + (AGENT.usage ? (AGENT.usage.promptTokens + AGENT.usage.completionTokens) : 0) + ' tokens');
  stEl.textContent = (AGENT.running ? '进行中…' : '空闲') +
    (AGENT.running && AGENT.step ? '（第 ' + AGENT.step + ' 步）' : '') +
    ' · ' + usageText +
    pj +
    (AGENT.transport ? ' · ' + AGENT.transport : '');
}

function agentSyncTitle() {
  const el = $('agent-title');
  if (el) {
    el.textContent = AGENT.session ? (AGENT.sessionTitle || '未命名会话') : '未选择会话';
    el.title = AGENT.sessionBook ? ('项目 ' + AGENT.sessionBook) : '';
  }
  const badge = $('agent-book-badge');
  if (badge) {
    if (AGENT.session && AGENT.sessionBook) {
      const b = (STATE.books || []).find((x) => x.key === AGENT.sessionBook);
      const label = (b && b.title) ? b.title.slice(0, 14) : AGENT.sessionBook;
      badge.textContent = '绑定：' + label;
      badge.title = '当前会话绑定书籍：' + AGENT.sessionBook;
      badge.style.display = 'inline-block';
    } else if (AGENT.session) {
      badge.textContent = '通用会话';
      badge.title = '未绑定具体书籍（通用视角）';
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }
}

async function agentSnapshot() {
  if (!AGENT.session) return;
  const reqSession = AGENT.session;
  const data = await api('/agent/snapshot?session=' + encodeURIComponent(reqSession));
  if (AGENT.session !== reqSession) return;
  AGENT.messages = data.messages || [];
  AGENT.pending = data.pendingDecision || null;
  AGENT.running = !!data.running;
  AGENT.usage = data.usage || null;
  AGENT.revision = Number(data.revision) || 0;
  AGENT.sessionBook = (data.session && data.session.bookKey) || '';
  AGENT.sessionTitle = (data.session && data.session.title) || AGENT.sessionTitle;
  if (!AGENT.running) AGENT.step = 0;
  AGENT.transport = '在线';
  agentSyncTitle();
  renderAgentMessages(); renderAgentDecision(); renderAgentStatus();
  syncAgentSendBtn();
  if ($('agent-stop')) $('agent-stop').disabled = !AGENT.running;
}

async function agentRefresh() {
  try { await agentSnapshot(); }
  catch (e) { AGENT.transport = '离线：' + e.message; renderAgentStatus(); }
}

async function agentSetSession(id) {
  const target = id || '';
  AGENT.session = target;
  AGENT.revision = 0;
  AGENT.decisionSig = '';
  AGENT.sseBackoffMs = 2000;
  if ($('agent-syseditor')) $('agent-syseditor').style.display = 'none';
  if (target) localStorage.setItem('ntr-daemon-agent-session', target);
  else localStorage.removeItem('ntr-daemon-agent-session');
  AGENT.messages = []; AGENT.pending = null; AGENT.step = 0; AGENT.pinned = true;
  if ($('agent-doing')) $('agent-doing').textContent = '';
  if (AGENT.sseRetryTimer) { clearTimeout(AGENT.sseRetryTimer); AGENT.sseRetryTimer = null; }
  if (AGENT.es) { AGENT.es.close(); AGENT.es = null; }
  if (AGENT.polling) { clearInterval(AGENT.polling); AGENT.polling = null; }
  agentSyncTitle();
  renderAgentMessages(true);
  renderAgentDecision();
  renderAgentSessions(lastSessions);
  if (target) {
    await agentRefresh();
    if (AGENT.session === target) agentOpenStream();
  }
}

function agentOpenStream() {
  if (!AGENT.session || typeof EventSource === 'undefined') { agentStartPolling(); return; }
  if (AGENT.sseRetryTimer) { clearTimeout(AGENT.sseRetryTimer); AGENT.sseRetryTimer = null; }
  if (AGENT.es) { try { AGENT.es.close(); } catch (e) { } AGENT.es = null; }
  const targetSid = AGENT.session;
  try {
    const since = Number(AGENT.revision) || 0;
    const es = new EventSource('/agent/events?session=' + encodeURIComponent(targetSid) + '&since=' + since);
    AGENT.es = es;
    es.onopen = function () {
      if (AGENT.session !== targetSid) return;
      AGENT.sseBackoffMs = 2000;
      if (AGENT.sseRetryTimer) { clearTimeout(AGENT.sseRetryTimer); AGENT.sseRetryTimer = null; }
      if (AGENT.polling) { clearInterval(AGENT.polling); AGENT.polling = null; }
      AGENT.transport = '在线（SSE）';
      renderAgentStatus();
    };
    es.onmessage = function (e) {
      let ev = null; try { ev = JSON.parse(e.data); } catch (err) { return; }
      if (ev && ev.rev != null) AGENT.revision = Math.max(AGENT.revision, Number(ev.rev) || 0);
      if (ev.type === 'doing') { $('agent-doing').textContent = '进度：' + (ev.text || ''); return; }
      if (ev.type === 'step') { AGENT.step = Number(ev.step) || 0; renderAgentStatus(); return; }
      if (ev.type === 'turn_end') {
        AGENT.step = 0;
        if ($('agent-doing')) $('agent-doing').textContent = '';
      }
      if (['user_message', 'assistant_message', 'tool_result', 'turn_end', 'decision', 'decision_resolved', 'question', 'error'].indexOf(ev.type) >= 0) agentRefresh();
    };
    es.onerror = function () {
      try { es.close(); } catch (err) { }
      if (AGENT.es === es) AGENT.es = null;
      agentStartPolling();
      if (AGENT.session === targetSid && !AGENT.sseRetryTimer) {
        const delay = Math.min(30000, AGENT.sseBackoffMs || 2000);
        AGENT.sseBackoffMs = Math.min(30000, delay * 2);
        AGENT.sseRetryTimer = setTimeout(function () {
          AGENT.sseRetryTimer = null;
          if (AGENT.session === targetSid && !AGENT.es) agentOpenStream();
        }, delay);
      }
    };
  } catch (e) { agentStartPolling(); }
}

function agentStartPolling() {
  if (AGENT.polling) return;
  AGENT.polling = setInterval(agentRefresh, 1500);
  agentRefresh();
}

function renderAgentSessions(list) {
  lastSessions = list || [];
  AGENT.lastSessions = lastSessions;
  const cnt = $('side-sessions-count');
  if (cnt) cnt.textContent = lastSessions.length ? '(' + lastSessions.length + ')' : '';
  const box = $('side-sessions');
  if (!box) return;
  const groups = {};
  (list || []).forEach(function (x) {
    const g = x.bookKey || '';
    (groups[g] = groups[g] || []).push(x);
  });
  const bookTitle = function (key) {
    const b = (STATE.books || []).find(function (b) { return b.key === key; });
    return b ? (b.title || b.key) : key;
  };
  const keys = Object.keys(groups).sort(function (a, b) {
    if (!a) return 1;
    if (!b) return -1;
    return (groups[b][0].updatedAt || 0) - (groups[a][0].updatedAt || 0);
  });
  let html = '';
  keys.forEach(function (g) {
    html += '<div class="sess-group">' + esc(String(g ? bookTitle(g) : '通用（未绑定项目）').slice(0, 26)) + (g ? ' <span style="opacity:.6">' + esc(g.slice(0, 20)) + '</span>' : '') + '</div>';
    html += groups[g].map(function (x) {
      const when = agentRelTime(x.updatedAt);
      return '<div class="sess-row' + (x.id === AGENT.session ? ' active' : '') + '" data-sid="' + esc(x.id) + '" tabindex="0" title="' + esc(String(x.title || x.id)) + '">' +
        '<span class="sess-name">' + esc(String(x.title || x.id).slice(0, 22)) + '</span>' +
        (when ? '<span class="sess-when">' + esc(when) + '</span>' : '') +
        (x.running ? '<span class="sess-dot"></span>' : '') +
        '<span class="sess-ops">' +
        '<button type="button" class="icon-btn" data-srename="' + esc(x.id) + '" title="重命名">改</button>' +
        '<button type="button" class="icon-btn" data-sdel="' + esc(x.id) + '" title="删除会话">删</button>' +
        '</span></div>';
    }).join('');
  });
  box.innerHTML = html || '<div class="muted" style="padding:4px 12px">无会话</div>';
  box.querySelectorAll('[data-sid]').forEach(function (rowEl) {
    const open = async function () {
      const sid = rowEl.dataset.sid;
      if (TAB !== 'agent') await setTab('agent');
      await agentSetSession(sid);
    };
    rowEl.addEventListener('click', open);
    rowEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
  });
  box.querySelectorAll('[data-srename]').forEach(function (el) {
    el.addEventListener('click', function (e) { e.stopPropagation(); agentRenameSession(el.dataset.srename); });
  });
  box.querySelectorAll('[data-sdel]').forEach(function (el) {
    el.addEventListener('click', function (e) { e.stopPropagation(); agentDeleteSession(el.dataset.sdel); });
  });
  const mob = $('agent-sess-mobile');
  if (mob) {
    const opts = '<option value="">选择历史会话…</option>' + (list || []).map(function (x) {
      const label = (x.bookKey ? '[' + String(bookTitle(x.bookKey)).slice(0, 8) + '] ' : '') + String(x.title || x.id).slice(0, 22);
      return '<option value="' + esc(x.id) + '"' + (x.id === AGENT.session ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
    mob.innerHTML = opts;
    mob.value = (list || []).some(function (x) { return x.id === AGENT.session; }) ? AGENT.session : '';
  }
}

async function agentInit() {
  try {
    const cfg = await api('/agent/config');
    AGENT.cfg = cfg;
    if ($('agent-auto')) $('agent-auto').checked = cfg.approvalMode === 'auto';
    renderAgentSessions(cfg.sessions || []);
    if (AGENT.session && !(cfg.sessions || []).some(function (x) { return x.id === AGENT.session; })) {
      AGENT.session = '';
      AGENT.revision = 0;
      localStorage.removeItem('ntr-daemon-agent-session');
      AGENT.messages = []; AGENT.pending = null;
    }
    agentSyncTitle();
    if (AGENT.session) {
      await agentRefresh();
      if (!AGENT.es && !AGENT.polling) agentOpenStream();
    } else {
      AGENT.localCount = 0;
      renderAgentMessages(true);
    }
  } catch (e) { toast(e.message, true); }
}

async function agentSend() {
  const input = $('agent-input');
  if (!input) return;
  const text = input.value.trim();
  if (text === '') return;
  agentMentionClose();
  if (text.startsWith('/')) {
    const ok = await agentCommand(text);
    if (ok !== false) {
      input.value = '';
      agentGrowInput();
      syncAgentSendBtn();
    }
    return;
  }
  if (AGENT.running) {
    toast('该会话正在跑一轮（可输入 /stop 停止）', true);
    return;
  }
  try {
    let createdNew = false;
    if (!AGENT.session) {
      const r = await post('/agent/session', { title: text.slice(0, 30), bookKey: PROJECT || '' });
      await agentSetSession(r.sessionId);
      createdNew = true;
    }
    await post('/agent/message', { session: AGENT.session, message: text, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
    input.value = '';
    agentGrowInput();
    syncAgentSendBtn();
    if ($('agent-doing')) $('agent-doing').textContent = '';
    AGENT.pinned = true;
    if (createdNew) {
      api('/agent/config').then(function (cfg) {
        if (cfg && Array.isArray(cfg.sessions)) renderAgentSessions(cfg.sessions);
      }).catch(function () { });
    }
    agentRefresh();
  } catch (e) { toast(e.message, true); }
}

const AGENT_COMMANDS = [
  { cmd: '/help', desc: '命令表' },
  { cmd: '/new [标题]', desc: '新会话' },
  { cmd: '/stop', desc: '停止当前轮' },
  { cmd: '/auto [on|off]', desc: '审批模式' },
  { cmd: '/tools', desc: '列出工具' },
  { cmd: '/skills', desc: '列出技能' },
  { cmd: '/translate <book> [level] [max]', desc: '入队翻译' },
  { cmd: '/glossary <book>', desc: '入队术语管线' },
  { cmd: '/check <book> [propose]', desc: '入队质检' },
];

function agentLocalLine(text, cls) {
  const box = $('agent-log');
  if (!box) return;
  const key = 'l' + (AGENT.localCount += 1);
  const node = agentLine('msg system' + (cls ? ' ' + cls : ''), text);
  AGENT.nodes.set(key, node);
  agentEnsureHero(false);
  box.appendChild(node);
  agentScrollBottom();
}
function agentMentionClose() {
  AGENT_MENTION.active = false;
  const box = $('agent-mention');
  if (box) { box.style.display = 'none'; box.innerHTML = ''; }
}
function agentMentionRender() {
  const box = $('agent-mention');
  box.innerHTML = AGENT_MENTION.items.map(function (it, i) {
    return '<div class="mi' + (i === AGENT_MENTION.index ? ' sel' : '') + '" data-i="' + i + '">' + esc(it.label) + '</div>';
  }).join('');
  box.style.display = 'block';
  box.querySelectorAll('.mi').forEach(function (el) {
    el.addEventListener('mousedown', function (e) { e.preventDefault(); agentMentionPick(Number(el.dataset.i)); });
  });
}
function agentMentionMove(delta) {
  const n = AGENT_MENTION.items.length;
  AGENT_MENTION.index = (AGENT_MENTION.index + delta + n) % n;
  const box = $('agent-mention');
  box.querySelectorAll('.mi').forEach(function (el, i) { el.classList.toggle('sel', i === AGENT_MENTION.index); });
}
function agentMentionPick(i) {
  const input = $('agent-input');
  const it = AGENT_MENTION.items[i];
  const caret = input.selectionStart;
  const before = input.value.slice(0, AGENT_MENTION.from);
  const after = input.value.slice(caret);
  input.value = before + it.token + ' ' + after;
  const pos = (before + it.token + ' ').length;
  input.setSelectionRange(pos, pos);
  agentMentionClose();
  input.focus();
  syncAgentSendBtn();
}
async function agentSkillsCache() {
  if (!AGENT_SKILLS) {
    try { AGENT_SKILLS = (await api('/agent/skills')).skills || []; } catch (e) { AGENT_SKILLS = []; }
  }
  return AGENT_SKILLS;
}
function agentMentionUpdate() {
  const input = $('agent-input');
  const caret = input.selectionStart;
  const before = input.value.slice(0, caret);
  const atMatch = /(?:^|[^A-Za-z0-9_@])@([A-Za-z0-9_-]*)$/.exec(before);
  const slashMatch = /^\/([A-Za-z]*)$/.exec(before);
  let kind = null; let query = ''; let from = 0;
  if (atMatch) { kind = 'skill'; query = atMatch[1]; from = caret - atMatch[1].length - 1; }
  else if (slashMatch) { kind = 'cmd'; query = slashMatch[1]; from = 0; }
  if (!kind) { agentMentionClose(); return; }
  let items = [];
  if (kind === 'skill') {
    items = (AGENT_SKILLS || []).filter(function (s) { return s.name.startsWith(query); }).slice(0, 8)
      .map(function (s) { return { token: '@' + s.name, label: '@' + s.name + '  ' + String(s.description || '').slice(0, 46) }; });
  } else {
    items = AGENT_COMMANDS.filter(function (c) { return c.cmd.slice(1).startsWith(query); }).slice(0, 8)
      .map(function (c) { return { token: c.cmd, label: c.cmd + '  ' + c.desc }; });
  }
  if (items.length === 0) { agentMentionClose(); return; }
  AGENT_MENTION = { active: true, items: items, index: 0, kind: kind, from: from };
  agentMentionRender();
}

async function agentCommand(text) {
  const parts = text.slice(1).split(' ').filter((x) => x !== '');
  const cmd = parts[0];
  const args = parts.slice(1);
  const needBook = function () { if (!args[0]) { agentLocalLine('缺少 bookKey：' + cmd + ' <bookKey> …', 'bad'); return true; } return false; };
  if (cmd === 'help') {
    agentLocalLine('命令：' + AGENT_COMMANDS.map(function (c) { return c.cmd; }).join('  ') + '；消息里 @技能名 可点名技能');
    return true;
  }
  if (cmd === 'new') {
    try {
      const r = await post('/agent/session', { title: args.join(' ') || '新会话', bookKey: PROJECT || '' });
      await agentSetSession(r.sessionId);
      await agentInit();
      agentLocalLine('已新建会话 ' + r.sessionId.slice(0, 8) + (PROJECT ? '（项目 ' + PROJECT.slice(0, 20) + '）' : ''));
      return true;
    } catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'stop') {
    try { await post('/agent/stop', { session: AGENT.session }); agentLocalLine('已请求停止'); agentRefresh(); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'auto') {
    const on = args[0] ? args[0] === 'on' : !$('agent-auto').checked;
    $('agent-auto').checked = on;
    try { await post('/agent/config', { approvalMode: on ? 'auto' : 'manual' }); agentLocalLine('审批模式：' + (on ? 'auto' : 'manual')); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'tools') {
    try { const c = await api('/agent/config'); agentLocalLine('工具：' + (c.tools || []).join('、')); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'skills') {
    try { const c = await api('/agent/skills'); agentLocalLine('技能：' + (c.skills || []).map(function (x) { return x.name; }).join('、')); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'translate') {
    if (needBook()) return false;
    try {
      const r = await post('/run', { bookKey: args[0], job: 'translate', options: { level: ['expire', 'normal', 'all'].indexOf(args[1]) >= 0 ? args[1] : 'expire', maxChapters: Number(args[2]) || 0 } });
      agentLocalLine('已入队 #' + r.id + '（translate ' + args[0] + '）；「任务」页看进度');
      return true;
    } catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'glossary') {
    if (needBook()) return false;
    try { const r = await post('/run', { bookKey: args[0], job: 'glossary' }); agentLocalLine('已入队 #' + r.id + '（glossary ' + args[0] + '）'); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'check') {
    if (needBook()) return false;
    try { const r = await post('/run', { bookKey: args[0], job: 'check', options: { propose: args[1] === 'propose' } }); agentLocalLine('已入队 #' + r.id + '（check ' + args[0] + '）'); return true; }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  agentLocalLine('未知命令 /' + cmd + '；/help 查看命令表', 'bad');
  return false;
}

const skillWritable = (name) => ((AGENT_SKILLS || []).find((s) => s.name === name) || {}).writable === true;
function agentSkillViewHead(name, relPath) {
  const head = $('agent-skill-view-head');
  head.textContent = '';
  const label = document.createElement('b'); label.textContent = name + '/' + relPath; head.appendChild(label);
  if (!skillWritable(name)) {
    const ro = document.createElement('span'); ro.className = 'muted'; ro.textContent = '（内置，只读）'; head.appendChild(ro);
    return;
  }
  const editBtn = document.createElement('button'); editBtn.className = 'btn ghost'; editBtn.textContent = '编辑';
  editBtn.addEventListener('click', function () {
    $('agent-skill-view').style.display = 'none';
    $('agent-skill-editor').style.display = 'block';
    $('agent-skill-edit-text').value = agentSkillEdit ? agentSkillEdit.content : '';
    $('agent-skill-edit-text').focus();
  });
  head.appendChild(editBtn);
  if (relPath !== 'SKILL.md') {
    const delFile = document.createElement('button'); delFile.className = 'btn ghost'; delFile.textContent = '删除此文件';
    delFile.addEventListener('click', async function () {
      if (!confirm('删除 ' + name + '/' + relPath + '？')) return;
      try { await post('/agent/skill/delete', { name: name, path: relPath }); toast('文件已删除'); await renderSkillsPanel(); agentOpenSkillFile(name, 'SKILL.md'); }
      catch (e) { toast(e.message, true); }
    });
    head.appendChild(delFile);
  }
  const delSkill = document.createElement('button'); delSkill.className = 'btn danger'; delSkill.textContent = '删除技能';
  delSkill.addEventListener('click', async function () {
    if (!confirm('删除整个技能 ' + name + '（含全部文件）？')) return;
    try { await post('/agent/skill/delete', { name: name }); toast('技能已删除'); $('agent-skill-viewbox').style.display = 'none'; await renderSkillsPanel(); }
    catch (e) { toast(e.message, true); }
  });
  head.appendChild(delSkill);
}
async function agentOpenSkillFile(name, relPath) {
  const box = $('agent-skill-viewbox');
  const view = $('agent-skill-view');
  $('agent-skill-editor').style.display = 'none';
  view.style.display = 'block';
  box.style.display = 'block';
  view.textContent = '加载中…';
  try {
    const r = await api('/agent/skill/file?name=' + encodeURIComponent(name) + '&path=' + encodeURIComponent(relPath));
    agentSkillEdit = { name: name, path: r.path, content: r.content };
    agentSkillViewHead(name, r.path);
    view.textContent = (r.truncated ? '（内容过长，已截断到前 100000 字）' : '') + r.content;
  } catch (e) { view.textContent = '读取失败：' + e.message; }
}
async function renderSkillsPanel() {
  const list = $('agent-skills-list');
  list.innerHTML = '<div class="muted">加载中…</div>';
  let skills = [];
  try { skills = (await api('/agent/skills')).skills || []; } catch (e) { list.textContent = '读取失败：' + e.message; return; }
  AGENT_SKILLS = skills;
  if (skills.length === 0) { list.textContent = '技能目录为空'; return; }
  list.textContent = '';
  for (const s of skills) {
    const row = document.createElement('div'); row.className = 'skill-row';
    const head = document.createElement('div');
    const name = document.createElement('b'); name.textContent = s.name; head.appendChild(name);
    const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = s.source === 'user' ? '用户' : '内置';
    if (s.source === 'user') badge.style.fontWeight = '700';
    head.appendChild(badge);
    if (s.hidden) { const h = document.createElement('span'); h.className = 'badge'; h.textContent = '隐藏'; head.appendChild(h); }
    row.appendChild(head);
    if (s.description) { const d = document.createElement('div'); d.className = 'muted'; d.textContent = s.description; row.appendChild(d); }
    const files = document.createElement('div'); files.className = 'skill-files';
    for (const f of (s.files || [])) {
      const chip = document.createElement('span'); chip.className = 'skill-file'; chip.textContent = f;
      chip.addEventListener('click', function (ev) { ev.stopPropagation(); agentOpenSkillFile(s.name, f); });
      files.appendChild(chip);
    }
    row.appendChild(files);
    row.addEventListener('click', function () {
      const open = row.classList.contains('open');
      list.querySelectorAll('.skill-row').forEach(function (r) { r.classList.remove('open', 'sel'); });
      if (!open) row.classList.add('open', 'sel');
      $('agent-skill-viewbox').style.display = 'none';
    });
    list.appendChild(row);
  }
}

function initAgentEvents() {
  document.addEventListener('click', function (e) {
    const t = e.target;
    const btn = t && t.closest ? t.closest('[data-copy]') : null;
    if (!btn) return;
    const host = btn.closest('.code-block') || btn.closest('.tool-sec') || btn.closest('.msg');
    const pre = host ? host.querySelector('pre') : null;
    agentCopy(pre ? pre.textContent : (btn.dataset.copy || ''), btn);
  });

  if ($('agent-sess-mobile')) {
    $('agent-sess-mobile').addEventListener('change', function () {
      const v = $('agent-sess-mobile').value;
      if (v && v !== AGENT.session) agentSetSession(v);
    });
  }
  $('agent-new').addEventListener('click', async function () {
    try { const r = await post('/agent/session', { title: '新会话', bookKey: PROJECT || '' }); await agentSetSession(r.sessionId); agentInit(); }
    catch (e) { toast(e.message, true); }
  });
  $('agent-auto').addEventListener('change', async function () {
    try { await post('/agent/config', { approvalMode: $('agent-auto').checked ? 'auto' : 'manual' }); toast('审批模式已更新'); } catch (e) { toast(e.message, true); }
  });
  $('agent-stop').addEventListener('click', async function () {
    try { await post('/agent/stop', { session: AGENT.session }); toast('已请求停止'); agentRefresh(); } catch (e) { toast(e.message, true); }
  });
  $('agent-send').addEventListener('click', agentSend);
  $('agent-input').addEventListener('keydown', function (e) {
    if (AGENT_MENTION.active) {
      if (e.key === 'ArrowDown') { e.preventDefault(); agentMentionMove(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); agentMentionMove(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); agentMentionPick(AGENT_MENTION.index); return; }
      if (e.key === 'Escape') { e.preventDefault(); agentMentionClose(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); agentSend(); }
  });
  $('agent-input').addEventListener('input', function () {
    agentSkillsCache().then(function () { agentMentionUpdate(); });
    agentGrowInput();
    syncAgentSendBtn();
  });
  window.addEventListener('resize', agentGrowInput);
  $('agent-log').addEventListener('scroll', function () {
    if (AGENT.lockScroll) return;
    AGENT.pinned = agentAtBottom();
    agentShowBottom(!AGENT.pinned);
  });
  $('agent-bottom').addEventListener('click', agentScrollBottom);

  $('agent-rename').addEventListener('click', function () { agentRenameSession(''); });
  $('agent-delete').addEventListener('click', function () { agentDeleteSession(''); });
  $('agent-sys').addEventListener('click', async function () {
    const panel = $('agent-syseditor');
    if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
    if (!AGENT.session) { toast('先新建会话'); return; }
    $('agent-skillspanel').style.display = 'none';
    try {
      const snap = await api('/agent/snapshot?session=' + encodeURIComponent(AGENT.session));
      $('agent-sys-text').value = (snap.session && snap.session.personality) || '';
      panel.style.display = 'block';
      $('agent-sys-text').focus();
    } catch (e) { toast(e.message, true); }
  });
  $('agent-sys-save').addEventListener('click', async function () {
    try {
      await post('/agent/personality', { session: AGENT.session, text: $('agent-sys-text').value });
      toast('系统指令已保存（下一轮生效）');
      $('agent-syseditor').style.display = 'none';
    } catch (e) { toast(e.message, true); }
  });
  $('agent-sys-close').addEventListener('click', function () { $('agent-syseditor').style.display = 'none'; });

  $('agent-skills-btn').addEventListener('click', async function () {
    const panel = $('agent-skillspanel');
    if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
    $('agent-syseditor').style.display = 'none';
    panel.style.display = 'block';
    $('agent-skill-viewbox').style.display = 'none';
    $('agent-skill-create').style.display = 'none';
    await renderSkillsPanel();
  });
  $('agent-skills-close').addEventListener('click', function () { $('agent-skillspanel').style.display = 'none'; });
  $('agent-skill-new').addEventListener('click', function () {
    const form = $('agent-skill-create');
    form.style.display = form.style.display === 'block' ? 'none' : 'block';
    $('agent-skill-new-name').focus();
  });
  $('agent-skill-create-cancel').addEventListener('click', function () { $('agent-skill-create').style.display = 'none'; });
  $('agent-skill-create-save').addEventListener('click', async function () {
    try {
      await post('/agent/skill/create', { name: $('agent-skill-new-name').value.trim(), description: $('agent-skill-new-desc').value.trim() });
      toast('技能已创建（用户技能，可编辑）');
      $('agent-skill-create').style.display = 'none';
      $('agent-skill-new-name').value = ''; $('agent-skill-new-desc').value = '';
      await renderSkillsPanel();
    } catch (e) { toast(e.message, true); }
  });
  $('agent-skill-edit-save').addEventListener('click', async function () {
    if (!agentSkillEdit) return;
    try {
      await post('/agent/skill/save', { name: agentSkillEdit.name, path: agentSkillEdit.path, content: $('agent-skill-edit-text').value });
      toast('已保存（无需重启，下轮对话即生效）');
      agentSkillEdit.content = $('agent-skill-edit-text').value;
      $('agent-skill-editor').style.display = 'none';
      $('agent-skill-view').style.display = 'block';
      $('agent-skill-view').textContent = agentSkillEdit.content;
    } catch (e) { toast(e.message, true); }
  });
  $('agent-skill-edit-cancel').addEventListener('click', function () {
    $('agent-skill-editor').style.display = 'none';
    $('agent-skill-view').style.display = 'block';
  });

  setInterval(function () {
    const sseOpen = typeof EventSource !== 'undefined' && AGENT.es && AGENT.es.readyState === 1;
    if (TAB === 'agent' && AGENT.session && !AGENT.polling && !sseOpen) agentRefresh();
  }, 4000);
}
