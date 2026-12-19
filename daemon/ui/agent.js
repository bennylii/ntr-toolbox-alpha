// daemon/ui/agent.js —— 助手对话、会话管理、SSE 事件流、审批与 @技能 / 斜杠命令
let AGENT = {
  session: localStorage.getItem('ntr-daemon-agent-session') || '',
  es: null,
  polling: null,
  messages: [],
  queuedMessages: [],
  snapshotSeq: 0,
  pending: null,
  running: false,
  usage: null,
  transport: '',
  retry: null,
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
let agentCreating = null;
const agentPosts = new Map();
const agentFailedPosts = [];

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
// 调用 ID 的作用域是一次模型回复。只配对紧跟在该回复后的工具结果。
function agentToolResults(messages) {
  const results = new Map();
  let pending;
  for (const m of messages) {
    if (m.role !== 'tool') pending = new Map((m.toolCalls || []).map(tc => [tc.id, tc]));
    else if (pending?.has(m.toolCallId)) {
      const call = pending.get(m.toolCallId);
      if (!m.name || call.name === m.name) results.set(call, m);
      pending.delete(m.toolCallId);
    }
  }
  return results;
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
  '调起子 Agent 逐句复核本书第 1 章，自动批准并应用通过复核的修订',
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
function agentToolCard(tc, result) {
  const okFlag = result ? /"ok"\s*:\s*true/.test(String(result.content || '')) : false;
  const stopped = result && /"error"\s*:\s*"aborted"/.test(result.content);
  const denied = result && /"error"\s*:\s*"approval_denied"/.test(result.content);
  const card = document.createElement('details'); card.className = 'tool';
  const summary = document.createElement('summary');
  const name = document.createElement('span'); name.className = 't-name';
  name.appendChild(mdlIcon('0xE90F'));
  name.appendChild(document.createTextNode(' ' + tc.name));
  const state = document.createElement('span'); state.className = 'st ' + (result ? (okFlag ? 'ok' : 'bad') : 'run');
  state.textContent = stopped ? '● 已停止' : denied ? '● 未授权' : result ? (okFlag ? '● 完成' : '● 有异常') : '● 执行中';
  summary.appendChild(name); summary.appendChild(state);
  card.appendChild(summary);
  const body = document.createElement('div'); body.className = 'tool-body';
  body.appendChild(agentToolSec('参数', String(tc.argsRaw || JSON.stringify(tc.args || {}, null, 2))));
  if (result) body.appendChild(agentToolSec('结果', String(result.content || '')));
  if (tc.name === 'delegate_review' && tc.batchId && (!result || result.content.includes(tc.batchId))) {
    const log = document.createElement('button'); log.className = 'btn'; log.textContent = '查看逐章审校记录';
    log.addEventListener('click', async function () {
      const session = AGENT.session;
      await setTab('review');
      rvWatchBatch(session, tc.batchId, true);
    });
    body.appendChild(log);
  }
  card.appendChild(body);
  return card;
}
function agentMsgSig(m, isLastAssistant, results) {
  if (m.role === 'assistant') {
    const tools = (m.toolCalls || []).map(function (tc) {
      const r = results.get(tc);
      return tc.name + ':' + (tc.batchId || '') + ':' + String(tc.argsRaw || '').length + ':' + (r ? String(r.content || '').length : -1);
    }).join(',');
    return 'a|' + String(m.content || '').length + '|' + tools + '|' + (isLastAssistant ? 1 : 0);
  }
  return m.role + '|' + String(m.content || '').length;
}
function agentBuildMsg(m, results) {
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
    (m.toolCalls || []).forEach(function (tc) { row.appendChild(agentToolCard(tc, results.get(tc))); });
    return row;
  }
  return agentLine('msg system', '工具结果：' + String(m.content || '').slice(0, 200));
}

function agentStartEdit(m, row) {
  if (AGENT.running) { toast('该会话正在跑一轮，先停止再编辑', true); return; }
  if (AGENT.queuedMessages.length) { toast('请先发送或取消待发送消息', true); return; }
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
  if (AGENT.queuedMessages.length) { toast('请先发送或取消待发送消息', true); return; }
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
  if (!confirm('删除会话「' + name + '」？该会话的消息、待发送队列与审批记录都会从本地 daemon 删除（站点数据不动）。')) return;
  try {
    await post('/agent/session/delete', { session: target });
    for (let i = agentFailedPosts.length - 1; i >= 0; i--) if (agentFailedPosts[i].session === target) agentFailedPosts.splice(i, 1);
    if (AGENT.session === target) await agentSetSession('');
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
  const results = agentToolResults(AGENT.messages || []);
  (AGENT.messages || []).forEach(function (m) {
    const key = String(m.seq);
    seen[key] = true;
    const isLast = m.role === 'assistant' && m.seq === lastAssistantSeq;
    const sig = agentMsgSig(m, isLast, results);
    const node = AGENT.nodes.get(key);
    if (!node) {
      const fresh = agentBuildMsg(m, results); fresh.dataset.sig = sig;
      AGENT.nodes.set(key, fresh); box.appendChild(fresh);
    } else if (node.dataset.sig !== sig) {
      const fresh = agentBuildMsg(m, results); fresh.dataset.sig = sig;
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
  const queue = AGENT.running || AGENT.queuedMessages.length > 0;
  const action = input.value.trim().startsWith('/') ? '执行命令' : queue ? '加入待发送队列' : '发送';
  btn.title = action + '（Enter）';
  btn.setAttribute('aria-label', action);
  input.placeholder = queue ? '继续输入，Enter 加入待发送队列，Shift+Enter 换行' : '给助手发消息（Enter 发送，Shift+Enter 换行，/help 看命令）';
}

async function agentQueueAction(action, id, button) {
  const session = AGENT.session;
  button.disabled = true;
  try { await post('/agent/queue/' + action, { session, id }); }
  catch (e) { toast(e.message, true); }
  finally {
    if (session === AGENT.session) await agentRefresh();
    button.disabled = false;
  }
}

function renderAgentQueue() {
  const box = $('agent-queue');
  const list = $('agent-queue-list');
  const queued = AGENT.queuedMessages;
  const failed = agentFailedPosts.filter(m => m.session === AGENT.session);
  const paused = !AGENT.running && queued.length > 0;
  box.hidden = !queued.length && !failed.length;
  box.classList.toggle('paused', paused);
  $('agent-queue-title').textContent = queued.length ? '待发送 ' + queued.length + ' 条' : '发送未确认';
  $('agent-queue-hint').textContent = paused ? '已暂停' : queued.length ? '本轮结束后按顺序发送' : '请核对会话后取回原文';
  $('agent-queue-resume').hidden = !paused;
  // 同一批消息的多次快照保留展开状态、焦点和滚动位置。
  const sig = AGENT.session + ':' + queued.map(m => m.id).join(',') + ':' + failed.length;
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.textContent = '';
  queued.concat(failed).forEach(function (m, index) {
    const row = document.createElement('li');
    const label = document.createElement('span');
    label.className = m.id ? 'muted' : 'bad';
    label.textContent = m.id ? String(index + 1) + '.' : '未确认';
    const details = document.createElement('details');
    const preview = document.createElement('summary');
    preview.textContent = m.message;
    details.appendChild(preview);
    const mode = document.createElement('span'); mode.className = 'muted';
    mode.textContent = m.approvalMode === 'auto' ? '自动批准' : '手动审批';
    const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'icon-btn';
    btn.textContent = m.id ? '取消' : '取回';
    btn.setAttribute('aria-label', m.id ? '取消第 ' + (index + 1) + ' 条待发送消息' : '取回未确认的消息');
    btn.addEventListener('click', function () {
      if (m.id) return agentQueueAction('cancel', m.id, btn);
      const input = $('agent-input');
      if (input.value) { toast('请先处理输入框里的草稿'); return; }
      agentFailedPosts.splice(agentFailedPosts.indexOf(m), 1);
      input.value = m.message; input.focus(); agentGrowInput(); syncAgentSendBtn(); renderAgentQueue();
    });
    row.append(label, details, mode, btn);
    list.appendChild(row);
  });
}
function agentClearAskTimer() { if (AGENT.askTimer) { clearInterval(AGENT.askTimer); AGENT.askTimer = null; } }
function decisionSig(d) {
  return d ? (String(d.id || '') + ':' + String(d.kind || '') + ':' + String(d.status || '')) : '';
}

function renderAgentDecision() {
  const panel = $('agent-decision');
  if (!panel) return;
  const d = AGENT.pending;
  const reviewPanel = $('rv-auto-confirm');
  if (reviewPanel && reviewPanel.dataset.batch !== d?.payload?.batchId) reviewPanel.hidden = true;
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
  if (previewText) { const pre = document.createElement('pre'); pre.textContent = payload.tool === 'delegate_review' ? previewText : previewText.slice(0, 4000); panel.appendChild(pre); }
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
    const reviewApply = payload.tool === 'delegate_review' && payload.args.actions.includes('apply');
    const allow = document.createElement('button'); allow.className = 'btn'; allow.textContent = reviewApply ? '前往审校页确认' : '允许本次';
    allow.addEventListener('click', function () {
      if (reviewApply) rvShowBatchApproval(d);
      else agentResolve(d.id, 'allowed', { via: 'ui' });
    });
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
      if (payload.tool === 'delegate_review' && reviewPanel.dataset.batch === payload.batchId) {
        $('rv-auto-countdown').textContent = hint.textContent;
      }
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
    if (m.role !== 'assistant' && !(m.role === 'tool' && m.name === 'delegate_review')) continue;
    if (m.role === 'assistant') rounds += 1;
    const u = m.usage || {};
    tokens += (Number(u.promptTokens) || 0) + (Number(u.completionTokens) || 0);
    comp += Number(u.completionTokens) || 0;
    if (m.at) { if (!firstAt || m.at < firstAt) firstAt = m.at; if (m.at > lastAt) lastAt = m.at; }
  }
  const secs = firstAt && lastAt > firstAt ? (lastAt - firstAt) / 1000 : 0;
  return { rounds: rounds, tokens: tokens, tps: secs > 0 && comp > 0 ? Math.round(comp / secs) : 0 };
}

// 由 bookKey 生成站点页面链接：web:<provider>/<novelId> → /novel/<provider>/<novelId>；wenku:<novelId> → /wenku/<novelId>。
// origin 取书自带 origin（登记时存的站点 origin），回环/私网/mock 一律回退正式站点——避免把用户指到 127.0.0.1。
function agentBookSiteUrl(key) {
  if (!key) return '';
  const b = (STATE.books || []).find(function (x) { return x.key === key; }) || {};
  const isBadHost = function (h) {
    h = String(h || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    return !h || h === 'localhost' || /\.localhost$/.test(h) || /\.local$/.test(h) || /\.internal$/.test(h) ||
      h === '::1' || h === '0.0.0.0' || h === '::' || /^127\./.test(h) || /^10\./.test(h) ||
      /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  };
  let origin = String(b.origin || '').replace(/\/+$/, '');
  try {
    const u = new URL(origin);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || isBadHost(u.hostname)) origin = 'https://n.novelia.cc';
    else origin = u.origin;
  } catch (e) { origin = 'https://n.novelia.cc'; }
  let kind = b.kind, providerId = b.providerId, novelId = b.novelId;
  if (!kind || !novelId) {
    const m = /^(web|wenku):(.+)$/.exec(String(key));
    if (!m) return '';
    kind = m[1];
    if (kind === 'wenku') { novelId = m[2]; } else { const parts = m[2].split('/'); providerId = parts[0]; novelId = parts.slice(1).join('/'); }
  }
  if (kind === 'wenku') return novelId ? (origin + '/wenku/' + encodeURIComponent(novelId)) : '';
  return (providerId && novelId) ? (origin + '/novel/' + encodeURIComponent(providerId) + '/' + encodeURIComponent(novelId)) : '';
}

let agentRetryTicker = null;
function agentSyncRetryTicker() {
  if (AGENT.retry && !agentRetryTicker) {
    agentRetryTicker = setInterval(() => {
      if (!AGENT.retry) { clearInterval(agentRetryTicker); agentRetryTicker = null; return; }
      renderAgentStatus();
    }, 1000);
  } else if (!AGENT.retry && agentRetryTicker) {
    clearInterval(agentRetryTicker); agentRetryTicker = null;
  }
}

function renderAgentStatus() {
  const stEl = $('agent-status');
  if (!stEl) return;
  const spin = $('agent-runspin');
  if (spin) spin.style.display = AGENT.running ? '' : 'none';
  const us = agentUsageStats();
  const usageText = '请求 ' + (AGENT.usage ? AGENT.usage.requests : 0) +
    (us.rounds > 0
      ? ' · ' + us.rounds + ' 轮 / ' + us.tokens + ' tokens' + (us.tps > 0 ? ' / ~' + us.tps + ' tok/s' : '')
      : ' / ' + (AGENT.usage ? (AGENT.usage.promptTokens + AGENT.usage.completionTokens) : 0) + ' tokens');
  const retry = AGENT.retry;
  const retryLeft = retry ? Math.max(0, Math.ceil((Number(retry.until || 0) - Date.now()) / 1000)) : 0;
  let state = AGENT.running
    ? (retry ? '网络波动，等待重发…' : '进行中…')
    : AGENT.queuedMessages.length ? '发送已暂停' : '空闲';
  if (AGENT.running && !retry && AGENT.step) state += '（第 ' + AGENT.step + ' 步）';
  if (retry) {
    state += '（第 ' + retry.attempt + (retry.maxAttempts ? '/' + retry.maxAttempts : '') + ' 次'
      + (retryLeft > 0 ? '，约 ' + retryLeft + ' 秒后重发' : '，正在重发') + '）';
  }
  stEl.textContent = state + ' · ' + usageText;
  // 项目名做成可点击链接（新标签打开站点页面）；通用会话无绑定则不显示
  if (AGENT.sessionBook) {
    const b = (STATE.books || []).find((x) => x.key === AGENT.sessionBook);
    const title = String((b && b.title) || AGENT.sessionBook).slice(0, 16);
    stEl.appendChild(document.createTextNode(' · 项目 '));
    const url = agentBookSiteUrl(AGENT.sessionBook);
    if (url) {
      const a = document.createElement('a');
      a.className = 'agent-book-link';
      a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.textContent = title; a.title = '在站点打开：' + url;
      stEl.appendChild(a);
    } else {
      stEl.appendChild(document.createTextNode(title));
    }
  }
  if (AGENT.transport) stEl.appendChild(document.createTextNode(' · ' + AGENT.transport));
  agentSyncRetryTicker();
}

function agentSyncTitle() {
  const el = $('agent-title');
  if (el) {
    el.textContent = AGENT.session ? (AGENT.sessionTitle || '未命名会话') : '未选择会话';
    el.title = AGENT.sessionBook ? ('项目 ' + AGENT.sessionBook) : '';
  }
  const badge = $('agent-book-badge');
  if (badge) {
    badge.textContent = '';
    if (AGENT.session && AGENT.sessionBook) {
      const b = (STATE.books || []).find((x) => x.key === AGENT.sessionBook);
      const label = (b && b.title) ? b.title.slice(0, 14) : AGENT.sessionBook;
      const url = agentBookSiteUrl(AGENT.sessionBook);
      if (url) {
        // 书名做成新标签链接：点一下在站点打开该书页面
        const a = document.createElement('a');
        a.className = 'agent-book-link';
        a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.textContent = '绑定：' + label;
        a.title = '在站点打开：' + url;
        badge.appendChild(a);
        badge.removeAttribute('title');
      } else {
        badge.textContent = '绑定：' + label;
        badge.title = '当前会话绑定书籍：' + AGENT.sessionBook;
      }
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
  const seq = ++AGENT.snapshotSeq;
  const data = await api('/agent/snapshot?session=' + encodeURIComponent(reqSession));
  if (AGENT.session !== reqSession || seq !== AGENT.snapshotSeq) return;
  AGENT.messages = data.messages || [];
  AGENT.queuedMessages = data.queuedMessages || [];
  AGENT.pending = data.pendingDecision || null;
  AGENT.running = !!data.running;
  AGENT.retry = data.retry || null;
  AGENT.usage = data.usage || null;
  AGENT.revision = Number(data.revision) || 0;
  // 快照是运行状态的服务端权威值：同步侧栏该会话的转圈标记（只在变化时重渲染）
  agentMarkRunning(AGENT.session, AGENT.running, AGENT.queuedMessages.length);
  const prevBook = AGENT.sessionBook;
  const prevTitle = AGENT.sessionTitle;
  AGENT.sessionBook = (data.session && data.session.bookKey) || '';
  AGENT.sessionTitle = (data.session && data.session.title) || AGENT.sessionTitle;
  if (!AGENT.running) AGENT.step = 0;
  AGENT.transport = '在线';
  agentSyncTitle();
  // 所属项目或标题变了 → 侧栏分组/标题需要跟着更新（自动标题在轮询模式也走这条路刷新）
  if ((prevBook !== AGENT.sessionBook || prevTitle !== AGENT.sessionTitle) && Array.isArray(AGENT.lastSessions)) {
    const row = AGENT.lastSessions.find(function (x) { return x.id === AGENT.session; });
    if (row) { row.title = AGENT.sessionTitle || row.title; row.bookKey = AGENT.sessionBook; }
    renderAgentSessions(AGENT.lastSessions);
  }
  renderAgentQueue(); renderAgentMessages(); renderAgentDecision(); renderAgentStatus();
  syncAgentSendBtn();
  if ($('agent-stop')) $('agent-stop').disabled = !AGENT.running;
}

async function agentRefresh() {
  const sid = AGENT.session;
  try { await agentSnapshot(); }
  catch (e) {
    if (sid !== AGENT.session) return;
    AGENT.transport = '离线：' + e.message; renderAgentStatus();
    if (typeof uiLog === 'function') uiLog('warn', 'agent', 'refresh failed: ' + e.message);
  }
}

async function agentSetSession(id) {
  const target = id || '';
  agentCreating = null;
  AGENT.snapshotSeq++;
  AGENT.session = target;
  AGENT.revision = 0;
  AGENT.decisionSig = '';
  AGENT.sseBackoffMs = 2000;
  if ($('agent-syseditor')) $('agent-syseditor').style.display = 'none';
  if (target) localStorage.setItem('ntr-daemon-agent-session', target);
  else localStorage.removeItem('ntr-daemon-agent-session');
  const session = lastSessions.find(x => x.id === target);
  AGENT.sessionTitle = session?.title || ''; AGENT.sessionBook = session?.bookKey || '';
  AGENT.messages = []; AGENT.queuedMessages = []; AGENT.pending = null; AGENT.step = 0; AGENT.pinned = true;
  AGENT.running = !!session?.running; AGENT.usage = null; AGENT.transport = ''; AGENT.retry = null;
  $('agent-stop').disabled = !AGENT.running;
  if ($('agent-doing')) $('agent-doing').textContent = '';
  if (AGENT.sseRetryTimer) { clearTimeout(AGENT.sseRetryTimer); AGENT.sseRetryTimer = null; }
  if (AGENT.es) { AGENT.es.close(); AGENT.es = null; }
  if (AGENT.polling) { clearInterval(AGENT.polling); AGENT.polling = null; }
  agentSyncTitle();
  renderAgentQueue(); renderAgentStatus(); syncAgentSendBtn();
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
      if (AGENT.es !== es || AGENT.session !== targetSid) return;
      AGENT.sseBackoffMs = 2000;
      if (AGENT.sseRetryTimer) { clearTimeout(AGENT.sseRetryTimer); AGENT.sseRetryTimer = null; }
      if (AGENT.polling) { clearInterval(AGENT.polling); AGENT.polling = null; }
      AGENT.transport = '在线（SSE）';
      renderAgentStatus();
      if (typeof uiLog === 'function') uiLog('info', 'sse', 'open ' + String(targetSid).slice(0, 8));
    };
    es.onmessage = function (e) {
      if (AGENT.es !== es || AGENT.session !== targetSid) return;
      let ev = null; try { ev = JSON.parse(e.data); } catch (err) { return; }
      if (ev && ev.rev != null) AGENT.revision = Math.max(AGENT.revision, Number(ev.rev) || 0);
      if (typeof uiLog === 'function' && ev && ev.type) {
        if (ev.type === 'error') uiLog('warn', 'agent', 'event error' + (ev.message ? '：' + ev.message : ''), ev.rev != null ? { rev: ev.rev } : undefined);
        else uiLog('debug', 'sse', 'event ' + ev.type, ev.rev != null ? { rev: ev.rev } : undefined);
      }
      // 活动事件：立即给侧栏该会话点亮转圈（不必等下一次 /agent/config）
      if (ev.type === 'user_message' || ev.type === 'assistant_message' || ev.type === 'tool_result'
        || ev.type === 'step' || ev.type === 'doing' || ev.type === 'decision' || ev.type === 'question' || ev.type === 'retry') {
        agentMarkRunning(AGENT.session, true);
      }
      if (ev.type === 'turn_end') agentMarkRunning(AGENT.session, false);
      if (ev.type === 'retry') {
        AGENT.retry = {
          attempt: Number(ev.attempt) || 0,
          maxAttempts: Number(ev.maxAttempts) || 0,
          delayMs: Number(ev.delayMs) || 0,
          error: String(ev.error || ''),
          until: Date.now() + (Number(ev.delayMs) || 0),
        };
        renderAgentStatus();
        return;
      }
      if (ev.type === 'step' || ev.type === 'turn_end' || ev.type === 'assistant_message' || ev.type === 'error') AGENT.retry = null;
      if (ev.type === 'doing') { $('agent-doing').textContent = '进度：' + (ev.text || ''); return; }
      if (ev.type === 'step') { AGENT.step = Number(ev.step) || 0; renderAgentStatus(); return; }
      if (ev.type === 'title') {
        // 自动标题生成完成：更新顶栏标题、会话列表与移动端下拉
        const sid = ev.session || AGENT.session;
        if (sid === AGENT.session && ev.title) { AGENT.sessionTitle = ev.title; agentSyncTitle(); }
        if (Array.isArray(AGENT.lastSessions)) {
          const row = AGENT.lastSessions.find(function (x) { return x.id === sid; });
          if (row && ev.title) row.title = ev.title;
          renderAgentSessions(AGENT.lastSessions);
        }
        return;
      }
      if (ev.type === 'turn_end') {
        AGENT.step = 0;
        if ($('agent-doing')) $('agent-doing').textContent = '';
      }
      if (['user_message', 'assistant_message', 'tool_result', 'turn_end', 'decision', 'decision_resolved', 'question', 'error', 'queue_changed', 'compacted'].indexOf(ev.type) >= 0) agentRefresh();
    };
    es.onerror = function () {
      try { es.close(); } catch (err) { }
      if (AGENT.es !== es || AGENT.session !== targetSid) return;
      AGENT.es = null;
      agentStartPolling();
      if (typeof uiLog === 'function') uiLog('warn', 'sse', 'error → polling', { session: String(targetSid).slice(0, 8) });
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

// 侧栏「会话运行中」标记：只在状态变化时重渲染，避免事件流/快照每次刷新都整表重建
function agentMarkRunning(sid, running, queuedCount) {
  if (!sid || !Array.isArray(AGENT.lastSessions)) return false;
  const row = AGENT.lastSessions.find(function (x) { return x.id === sid; });
  if (!row || (!!row.running === !!running && (queuedCount === undefined || row.queuedCount === queuedCount))) return false;
  row.running = !!running;
  if (queuedCount !== undefined) row.queuedCount = queuedCount;
  renderAgentSessions(AGENT.lastSessions);
  return true;
}

function renderAgentSessions(list) {
  lastSessions = list || [];
  AGENT.lastSessions = lastSessions;
  const box = $('side-sessions');
  if (!box) return;
  const bookTitle = function (key) {
    const b = (STATE.books || []).find(function (b) { return b.key === key; });
    return b ? (b.title || b.key) : key;
  };
  const cnt = $('side-sessions-count');
  const queryEl = $('side-sessions-query');
  const q = (queryEl && queryEl.value ? String(queryEl.value) : '').trim().toLowerCase();
  const match = function (x) {
    if (!q) return true;
    const title = String(x.title || x.id || '');
    const book = String(x.bookKey || '');
    const btitle = x.bookKey ? String(bookTitle(x.bookKey)) : '';
    return title.toLowerCase().indexOf(q) >= 0 || book.toLowerCase().indexOf(q) >= 0 || btitle.toLowerCase().indexOf(q) >= 0;
  };
  // 侧栏只铺「当前项目 + 未绑定（通用）」的会话，其他项目不显示（项目多时可避免列表被塞满）。
  // 当前打开会话所属项目也始终保留：否则切到别的项目的会话后，该会话会从列表里消失。
  const scopeKeys = {};
  if (PROJECT) scopeKeys[PROJECT] = true;
  if (AGENT.sessionBook) scopeKeys[AGENT.sessionBook] = true;
  const scoped = lastSessions.filter(function (x) {
    const bk = x.bookKey || '';
    return !bk || !!scopeKeys[bk];
  });
  const visible = scoped.filter(match);
  if (cnt) cnt.textContent = q ? ('(' + visible.length + '/' + scoped.length + ')') : (scoped.length ? '(' + scoped.length + ')' : '');
  const groups = {};
  visible.forEach(function (x) {
    const g = x.bookKey || '';
    (groups[g] = groups[g] || []).push(x);
  });
  const keys = Object.keys(groups).sort(function (a, b) {
    if (!a) return 1;
    if (!b) return -1;
    return (groups[b][0].updatedAt || 0) - (groups[a][0].updatedAt || 0);
  });
  let html = '';
  keys.forEach(function (g) {
    const gTitle = esc(String(g ? bookTitle(g) : '通用（未绑定项目）').slice(0, 26));
    const gUrl = g ? agentBookSiteUrl(g) : '';
    if (g && gUrl) {
      html += '<div class="sess-group"><a class="agent-book-link" href="' + esc(gUrl) + '" target="_blank" rel="noopener noreferrer" title="在站点打开：' + esc(gUrl) + '">' + gTitle + '</a> <span style="opacity:.6">' + esc(g.slice(0, 20)) + '</span></div>';
    } else {
      html += '<div class="sess-group">' + gTitle + (g ? ' <span style="opacity:.6">' + esc(g.slice(0, 20)) + '</span>' : '') + '</div>';
    }
    html += groups[g].map(function (x) {
      const when = agentRelTime(x.updatedAt);
      return '<div class="sess-row' + (x.id === AGENT.session ? ' active' : '') + '" data-sid="' + esc(x.id) + '" tabindex="0" title="' + esc(String(x.title || x.id)) + '">' +
        '<span class="sess-name">' + esc(String(x.title || x.id).slice(0, 22)) + '</span>' +
        (x.queuedCount ? '<span>待发 ' + Number(x.queuedCount) + '</span>' : '') +
        (when ? '<span class="sess-when">' + esc(when) + '</span>' : '') +
        (x.running ? '<span class="sess-run" aria-hidden="true" title="会话进行中"></span>' : '') +
        '<span class="sess-ops">' +
        '<button type="button" class="icon-btn" data-srename="' + esc(x.id) + '" title="重命名">改</button>' +
        '<button type="button" class="icon-btn" data-sdel="' + esc(x.id) + '" title="删除会话">删</button>' +
        '</span></div>';
    }).join('');
  });
  box.innerHTML = html || ('<div class="muted" style="padding:4px 12px">' + (q ? '无匹配会话' : '无会话') + '</div>');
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
      const label = (x.queuedCount ? '待发 ' + x.queuedCount + ' · ' : '') + (x.bookKey ? '[' + String(bookTitle(x.bookKey)).slice(0, 8) + '] ' : '') + String(x.title || x.id).slice(0, 22);
      return '<option value="' + esc(x.id) + '"' + (x.id === AGENT.session ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
    mob.innerHTML = opts;
    mob.value = (list || []).some(function (x) { return x.id === AGENT.session; }) ? AGENT.session : '';
  }
}

async function agentInit() {
  try {
    const initial = AGENT.session;
    const cfg = await api('/agent/config');
    AGENT.cfg = cfg;
    if ($('agent-auto')) $('agent-auto').checked = cfg.approvalMode === 'auto';
    renderAgentSessions(cfg.sessions || []);
    if (AGENT.session && AGENT.session === initial && !lastSessions.some(x => x.id === initial)) {
      await agentSetSession('');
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

async function agentReloadSessions() {
  try { renderAgentSessions((await api('/agent/sessions')).sessions || []); }
  catch { /* 侧栏刷新失败不影响发送 */ }
}

// 建会话期间的连发共享目标。用户先切走时仍投递到原会话，迟到的响应不抢回焦点。
function agentCreateSession(title, autoTitle = true) {
  const creating = post('/agent/session', { title, bookKey: PROJECT || '', autoTitle }).then(function (r) {
    if (agentCreating === creating) agentSetSession(r.sessionId);
    agentReloadSessions();
    return r.sessionId;
  }).finally(function () { if (agentCreating === creating) agentCreating = null; });
  agentCreating = creating;
  return creating;
}

async function agentSend() {
  const input = $('agent-input');
  if (!input) return;
  const text = input.value.trim();
  if (text === '') return;
  let session = AGENT.session;
  const approvalMode = $('agent-auto').checked ? 'auto' : 'manual';
  agentMentionClose();
  input.value = '';
  agentGrowInput(); syncAgentSendBtn();
  if (text.startsWith('/')) {
    const ok = await agentCommand(text);
    if (ok === false && session === AGENT.session && !input.value) {
      input.value = text; agentGrowInput(); syncAgentSendBtn();
    }
    return;
  }
  let submitted;
  try {
    if (agentCreating || !session) session = await (agentCreating || agentCreateSession(text.slice(0, 30)));
    // 同一页面只串行等待 daemon 接收，模型执行和后续出队全由 daemon 负责。
    const deliver = () => post('/agent/message', { session, message: text, approvalMode });
    const previous = agentPosts.get(session);
    submitted = previous ? previous.then(deliver, deliver) : deliver();
    agentPosts.set(session, submitted);
    const result = await submitted;
    if (AGENT.session !== session) { agentReloadSessions(); return; }
    if (!result.queued) {
      $('agent-doing').textContent = '';
      AGENT.pinned = true;
    }
    agentRefresh();
  } catch (e) {
    toast(e.message, true);
    if (session === AGENT.session && !input.value) {
      input.value = text; agentGrowInput(); syncAgentSendBtn();
    } else {
      agentFailedPosts.push({ session, message: text, approvalMode });
      renderAgentQueue();
    }
  } finally {
    if (agentPosts.get(session) === submitted) agentPosts.delete(session);
  }
}

const AGENT_COMMANDS = [
  { cmd: '/help', desc: '命令表' },
  { cmd: '/new [标题]', desc: '新会话' },
  { cmd: '/stop', desc: '停止当前轮并暂停待发消息' },
  { cmd: '/compact', desc: '压缩上下文（旧轮次并入摘要）' },
  { cmd: '/auto [on|off]', desc: '审批模式' },
  { cmd: '/tools', desc: '列出工具' },
  { cmd: '/skills', desc: '列出技能' },
  { cmd: '/translate <book> [level] [max]', desc: '入队翻译' },
  { cmd: '/glossary <book>', desc: '入队术语管线' },
  { cmd: '/check <book> [propose]', desc: '入队质检' },
];

// 手动压缩失败原因 → 可操作提示（daemon 返回机器可读 reason）
const AGENT_COMPACT_REASONS = {
  no_session: '会话不存在',
  too_few: '历史太短，没有可压缩的旧轮次',
  below_threshold: '未达到压缩阈值',
  no_turn_boundary: '还没有完整结束的旧轮次可压缩',
  budget: '摘要请求超出上下文预算（先缩短输入或扩大窗口）',
  summary_failed: '摘要请求失败（检查端点后重试）',
};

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
      const sid = await agentCreateSession(args.join(' ') || '新会话', args.length === 0);
      if (AGENT.session === sid) agentLocalLine('已新建会话 ' + sid.slice(0, 8) + (PROJECT ? '（项目 ' + PROJECT.slice(0, 20) + '）' : ''));
      return true;
    } catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'stop') {
    const session = AGENT.session;
    try {
      await post('/agent/stop', { session });
      if (session === AGENT.session) { agentLocalLine('已请求停止'); agentRefresh(); }
      return true;
    }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
  }
  if (cmd === 'compact') {
    const session = AGENT.session;
    if (!session) { agentLocalLine('失败：还没有选择会话', 'bad'); return false; }
    try {
      const r = await post('/agent/compact', { session });
      if (session !== AGENT.session) return true;
      if (r.compacted) {
        agentLocalLine('已压缩：' + r.summarized + ' 条历史并入摘要（seq ≤ ' + r.upToSeq + '）');
        agentRefresh();
        return true;
      }
      const reason = AGENT_COMPACT_REASONS[r.reason] || r.reason || '没有可压缩的内容';
      const bad = r.reason === 'summary_failed' || r.reason === 'budget';
      agentLocalLine((bad ? '压缩失败：' : '未压缩：') + reason, bad ? 'bad' : '');
      return true;
    } catch (e) { agentLocalLine('失败：' + e.message, 'bad'); return false; }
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
  if ($('side-sessions-query')) {
    $('side-sessions-query').addEventListener('input', function () { renderAgentSessions(lastSessions); });
    $('side-sessions-query').addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && this.value) { e.stopPropagation(); this.value = ''; renderAgentSessions(lastSessions); }
    });
  }
  $('agent-new').addEventListener('click', async function () {
    try { await agentCreateSession('新会话'); }
    catch (e) { toast(e.message, true); }
  });
  $('agent-auto').addEventListener('change', async function () {
    try { await post('/agent/config', { approvalMode: $('agent-auto').checked ? 'auto' : 'manual' }); toast('审批模式已更新'); } catch (e) { toast(e.message, true); }
  });
  $('agent-stop').addEventListener('click', async function () {
    try { await post('/agent/stop', { session: AGENT.session }); toast('已请求停止'); agentRefresh(); } catch (e) { toast(e.message, true); }
  });
  $('agent-queue-resume').addEventListener('click', function () {
    const head = AGENT.queuedMessages[0];
    if (head && !AGENT.running) agentQueueAction('resume', head.id, this);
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
    if (TAB === 'agent' && lastSessions.some(x => x.id !== AGENT.session && x.running)) agentReloadSessions();
  }, 4000);
}
