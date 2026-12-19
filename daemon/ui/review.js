// daemon/ui/review.js —— 审校队列（人工复核、行内 diff、双校验应用）
const RV_STATE = { rows: [], filteredRows: [], selected: new Set(), sig: '' };
let RV_ROWS = RV_STATE.rows;
let RV_SELECTED = RV_STATE.selected;
let RV_SIG = '';
let RV_CURRENT = 0;
let RV_APPLY_STAGE = null;
let RV_FORCE_TIMER = null;
let RV_REFRESH_TIMER = null;
function rvClearPendingTimers() {
  if (RV_FORCE_TIMER) { clearTimeout(RV_FORCE_TIMER); RV_FORCE_TIMER = null; }
  if (RV_REFRESH_TIMER) { clearTimeout(RV_REFRESH_TIMER); RV_REFRESH_TIMER = null; }
}
const RV_FILTER_KEY = 'ntr-daemon-review-filter';
const rvStateLabel = { pending: '待审', applied: '已应用', rejected: '已驳回', stale: '失效', failed: '失败', superseded: '被取代' };
const rvSourceLabel = { agent: '助手', check: '质检', manual: '手工' };
const rvBadgeClass = (s) => (s === 'applied' ? 'ok' : (s === 'failed' || s === 'stale' ? 'bad' : ''));
const rvTime = (t) => (t ? new Date(t).toLocaleString() : '—');

function rvDiffHtml(oldStr, newStr) {
  const a = Array.from(String(oldStr == null ? '' : oldStr));
  const b = Array.from(String(newStr == null ? '' : newStr));
  if (a.length === 0 && b.length === 0) return '<span class="muted">（空）</span>';
  if (a.join('') === b.join('')) return '<span class="muted">（无改动）</span>';
  // 过长文本用公共前后缀简化，防止 O(N*M) DP 卡顿
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let sa = a.length - 1;
  let sb = b.length - 1;
  while (sa >= p && sb >= p && a[sa] === b[sb]) { sa -= 1; sb -= 1; }
  const midA = a.slice(p, sa + 1);
  const midB = b.slice(p, sb + 1);
  const prefix = esc(a.slice(0, p).join(''));
  const suffix = esc(a.slice(sa + 1).join(''));
  if (midA.length * midB.length > 40000) {
    return prefix + (midA.length ? '<del>' + esc(midA.join('')) + '</del>' : '') +
      (midB.length ? '<ins>' + esc(midB.join('')) + '</ins>' : '') + suffix;
  }
  const m = midA.length;
  const n = midB.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0; let j = 0;
  const pushOp = (t, ch) => {
    if (ops.length && ops[ops.length - 1].t === t) ops[ops.length - 1].s += ch;
    else ops.push({ t, s: ch });
  };
  while (i < m && j < n) {
    if (midA[i] === midB[j]) { pushOp('eq', midA[i]); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { pushOp('del', midA[i]); i += 1; }
    else { pushOp('ins', midB[j]); j += 1; }
  }
  while (i < m) { pushOp('del', midA[i]); i += 1; }
  while (j < n) { pushOp('ins', midB[j]); j += 1; }
  const body = ops.map((op) => {
    if (op.t === 'del') return '<del>' + esc(op.s) + '</del>';
    if (op.t === 'ins') return '<ins>' + esc(op.s) + '</ins>';
    return esc(op.s);
  }).join('');
  return prefix + body + suffix;
}

function rvRenderInlineDiff(oldText, newText, targetEl) {
  const el = targetEl || $('rv-diff');
  if (!el) return;
  el.innerHTML = rvDiffHtml(oldText, newText);
}

const rvRestoreFilter = () => {
  try {
    const f = JSON.parse(localStorage.getItem(RV_FILTER_KEY) || '{}');
    const bsel = $('rv-book');
    if (f.book !== undefined && bsel) {
      if (f.book && ![...bsel.options].some((o) => o.value === f.book)) {
        const opt = document.createElement('option');
        opt.value = f.book;
        opt.textContent = f.book;
        bsel.appendChild(opt);
      }
      bsel.value = f.book;
    }
    if (f.state !== undefined && $('rv-state')) $('rv-state').value = f.state;
    if (f.source !== undefined && $('rv-source')) $('rv-source').value = f.source;
  } catch (e) { }
};

const rvSaveFilter = () => {
  try { localStorage.setItem(RV_FILTER_KEY, JSON.stringify({ book: $('rv-book').value, state: $('rv-state').value, source: $('rv-source').value })); } catch (e) { }
};

const rvFilterQuery = () => {
  const p = new URLSearchParams();
  const book = $('rv-book').value, state = $('rv-state').value, source = $('rv-source').value, q = $('rv-q').value.trim();
  if (book) p.set('book', book);
  p.set('state', state || 'pending');
  if (source) p.set('source', source);
  if (q) p.set('q', q);
  p.set('limit', '1000');
  return p.toString();
};

function rvSignature(data) {
  let sig = rvFilterQuery() + '|' + (data.rows || []).length + '|' + (data.hasMore ? 1 : 0) + '|';
  for (const r of data.rows || []) {
    sig += r.id + ':' + r.state + ':' + r.newText + ':' + r.error + ':' + r.chapterId + ':' + r.lineNo + '|';
  }
  return sig;
}

function rvRender(data) {
  const sig = rvSignature(data);
  if (sig === RV_SIG) { rvUpdateApplyCount(); return; }
  RV_SIG = sig;
  RV_STATE.sig = sig;
  RV_ROWS = data.rows || [];
  RV_STATE.rows = RV_ROWS;
  RV_STATE.filteredRows = RV_ROWS;
  const live = new Set(RV_ROWS.map((r) => r.id));
  RV_SELECTED = new Set([...RV_SELECTED].filter((id) => live.has(id)));
  RV_STATE.selected = RV_SELECTED;
  const tbody = $('rv-tbody');
  tbody.innerHTML = RV_ROWS.map(function (r) {
    const sel = RV_SELECTED.has(r.id) ? ' checked' : '';
    const cur = r.id === RV_CURRENT ? ' class="rv-current"' : '';
    return '<tr' + cur + ' data-rv="' + r.id + '">' +
      '<td><input type="checkbox" data-rv-check="' + r.id + '"' + sel + '></td>' +
      '<td title="' + esc(r.bookKey) + '">' + esc(String(r.bookKey).split('/').pop() || r.bookKey) + '</td>' +
      '<td title="' + esc(r.chapterId) + '">' + esc(r.chapterId) + '</td>' +
      '<td>' + r.lineNo + '</td>' +
      '<td title="' + esc(r.oldText) + '">' + esc(r.oldText) + '</td>' +
      '<td data-rv-newtext title="' + esc(r.newText) + '">' + esc(r.newText) + '</td>' +
      '<td>' + esc(rvSourceLabel[r.source] || r.source) + '</td>' +
      '<td><span class="ws-badge ' + rvBadgeClass(r.state) + '">' + (rvStateLabel[r.state] || esc(r.state)) + '</span></td>' +
      '<td>' + rvTime(r.createdAt) + '</td></tr>';
  }).join('') || '<tr><td colspan="9"><span class="muted">当前筛选下没有审校项。</span></td></tr>';
  const sum = data.summary || {};
  $('rv-info').textContent = '显示 ' + RV_ROWS.length + ' 条 / 本次筛选共 ' + (data.total != null ? data.total : RV_ROWS.length) +
    ' 条 · 待审 ' + (sum.pending || 0) + ' / 已应用 ' + (sum.applied || 0) + ' / 失效 ' + (sum.stale || 0) + ' / 失败 ' + (sum.failed || 0);
  const more = $('rv-more');
  if (data.hasMore) { more.style.display = 'block'; more.textContent = '仅显示前 1000 条，请收窄筛选（书 / 状态 / 关键词）；不做分页以免漏看。'; }
  else { more.style.display = 'none'; more.textContent = ''; }

  const bsel = $('rv-book');
  const curBook = bsel.value;
  const known = new Set([...bsel.options].map((o) => o.value).filter(Boolean));
  const titles = {};
  for (const b of (STATE.books || [])) titles[b.key] = b.title || b.key;
  const keys = new Set(Object.keys(titles));
  for (const r of RV_ROWS) keys.add(r.bookKey);
  for (const key of keys) {
    if (!key) continue;
    const label = titles[key] || key;
    if (known.has(key)) {
      const opt = [...bsel.options].find((o) => o.value === key);
      if (opt && opt.textContent === key && label !== key) opt.textContent = label;
      continue;
    }
    const o = document.createElement('option');
    o.value = key;
    o.textContent = label;
    bsel.appendChild(o);
  }
  if (curBook) bsel.value = curBook;

  document.querySelectorAll('#rv-tbody [data-rv-check]').forEach(function (cb) {
    cb.addEventListener('change', function () {
      const id = Number(cb.dataset.rvCheck);
      if (cb.checked) RV_SELECTED.add(id); else RV_SELECTED.delete(id);
      rvUpdateApplyCount();
    });
  });
  document.querySelectorAll('#rv-tbody tr[data-rv]').forEach(function (tr) {
    tr.addEventListener('click', function (ev) {
      if (ev.target && ev.target.tagName === 'INPUT') return;
      rvOpenDetail(Number(tr.dataset.rv));
    });
  });
  rvUpdateApplyCount();
  rvUpdateBadge(data.summary || {});
}

function rvUpdateApplyCount() {
  const btn = $('rv-apply');
  if (!btn) return [];
  const pendingIds = RV_ROWS.filter((r) => r.state === 'pending' && RV_SELECTED.has(r.id)).map((r) => r.id);
  btn.textContent = '应用选中（' + pendingIds.length + '）';
  btn.disabled = pendingIds.length === 0;
  if ($('rv-select-all')) {
    $('rv-select-all').checked = RV_ROWS.length > 0 && RV_ROWS.every((r) => RV_SELECTED.has(r.id));
  }
  rvAutoControls();
  return pendingIds;
}

function rvUpdateBadge(summary) {
  const el = $('review-badge');
  if (!el) return;
  const n = Number(summary.pending) || 0;
  if (n > 0) {
    el.style.display = '';
    el.textContent = n > 99 ? '99+' : String(n);
    el.title = '待审 ' + n + ' 条';
    el.className = 'ws-badge ok rv-badge-count';
  } else {
    el.style.display = 'none';
    el.textContent = '';
    el.title = '';
  }
}

async function rvRefresh(force) {
  rvClearPendingTimers();
  try {
    const data = await api('/reviews?' + rvFilterQuery());
    if (force) RV_SIG = '';
    rvRender(data);
    rvSaveFilter();
  } catch (e) { toast('审校列表加载失败：' + e.message, true); }
}

function rvEditIsDirty() {
  if (!RV_CURRENT) return false;
  const ed = $('rv-edit-text');
  if (!ed || ed.readOnly) return false;
  const row = RV_ROWS.find((r) => r.id === RV_CURRENT);
  if (!row || row.state !== 'pending') return false;
  return ed.value !== row.newText;
}
async function rvFlushEditIfDirty() {
  if (!rvEditIsDirty()) return false;
  const ed = $('rv-edit-text');
  const row = RV_ROWS.find((r) => r.id === RV_CURRENT);
  await post('/reviews/edit', { id: row.id, text: ed.value });
  row.newText = ed.value;
  const tr = document.querySelector('#rv-tbody tr[data-rv="' + row.id + '"]');
  const cell = tr && tr.querySelector('[data-rv-newtext]');
  if (cell) { cell.textContent = ed.value; cell.title = ed.value; }
  RV_SIG = '';
  return true;
}
const rvSaveEditIfDirty = rvFlushEditIfDirty;

async function rvOpenDetail(id) {
  // 仅在确有未保存编辑时才 await（否则保持同步切换，高亮立即转移）
  if (RV_CURRENT && RV_CURRENT !== id && rvEditIsDirty()) {
    try { await rvFlushEditIfDirty(); }
    catch (e) { toast('保存上一条未保存编辑失败：' + e.message, true); return; }
  }
  RV_CURRENT = id;
  document.querySelectorAll('#rv-tbody tr[data-rv]').forEach(function (tr) {
    tr.classList.toggle('rv-current', Number(tr.dataset.rv) === id);
  });
  const activeTr = document.querySelector('#rv-tbody tr[data-rv="' + id + '"]');
  if (activeTr && activeTr.scrollIntoView) activeTr.scrollIntoView({ block: 'nearest' });

  const row = RV_ROWS.find((r) => r.id === id);
  const box = $('rv-detail');
  if (!row) { box.innerHTML = ''; return; }
  const isPending = row.state === 'pending';
  box.innerHTML = '<div class="rv-detail"><h3>审校 #' + id + ' · ' + esc(row.bookKey) + ' / ' + esc(row.chapterId) + ' / 第 ' + row.lineNo + ' 行 · <span class="ws-badge ' + rvBadgeClass(row.state) + '">' + (rvStateLabel[row.state] || esc(row.state)) + '</span></h3>' +
    '<div class="muted" id="rv-ctx-hint">加载上下文…</div><div id="rv-ctx"></div>' +
    '<div style="margin-top:6px"><b>行内差异（旧译 → 建议译文）</b><div id="rv-diff" class="rv-diff"></div></div>' +
    '<div style="margin-top:6px"><label style="display:block">建议译文（可改，仅待审项可编辑保存）<br><textarea id="rv-edit-text" rows="3"></textarea></label></div>' +
    '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">' +
    '<button class="btn primary" id="rv-save">保存修改</button>' +
    '<button class="btn" id="rv-one-reject">驳回这一条</button>' +
    '<button class="btn" id="rv-one-apply">应用这一条</button>' +
    '<button class="btn ghost" id="rv-close">关闭</button></div>' +
    (row.error ? '<div class="muted bad" style="margin-top:6px">上次结果：' + esc(row.error) + '</div>' : '') +
    '<div id="rv-one-result" class="muted" style="margin-top:6px"></div></div>';

  const ed = $('rv-edit-text');
  ed.value = row.newText || '';
  ed.readOnly = !isPending;
  rvRenderInlineDiff(row.oldText || '', ed.value, $('rv-diff'));
  ed.addEventListener('input', () => rvRenderInlineDiff(row.oldText || '', ed.value, $('rv-diff')));

  $('rv-save').disabled = !isPending;
  $('rv-one-reject').disabled = !isPending;
  $('rv-one-apply').disabled = !isPending;
  $('rv-close').addEventListener('click', function () {
    RV_CURRENT = 0;
    box.innerHTML = '';
    document.querySelectorAll('#rv-tbody tr.rv-current').forEach((tr) => tr.classList.remove('rv-current'));
    RV_SIG = '';
    rvRefresh(false);
  });
  $('rv-save').addEventListener('click', async function () {
    try {
      await post('/reviews/edit', { id: id, text: ed.value });
      row.newText = ed.value;
      toast('已保存');
      RV_SIG = '';
      rvRefresh(false);
    } catch (e) { toast(e.message, true); }
  });
  $('rv-one-reject').addEventListener('click', async function () {
    try {
      const res = await rvDecide([id], 'reject');
      RV_CURRENT = 0;
      box.innerHTML = '';
      RV_SIG = '';
      toast(res && res.changed ? ('已驳回 ' + res.changed + ' 条') : '无待审项可驳回');
      rvRefresh(false);
    } catch (e) { toast(e.message, true); }
  });
  $('rv-one-apply').addEventListener('click', async function () {
    try {
      await rvFlushEditIfDirty();
      rvShowApply([id], false, null, id);
    } catch (e) { toast('保存修改失败：' + e.message, true); }
  });
  if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    const c = await api('/reviews/context?id=' + id + '&radius=3');
    if (RV_CURRENT !== id || !$('rv-ctx-hint')) return;
    $('rv-ctx-hint').textContent = '上下文（原文 / 站点当前译文，第 ' + c.line + ' 行高亮，共 ' + c.total + ' 段）：';
    $('rv-ctx').innerHTML = '<table class="rv-ctx">' + (c.rows || []).map(function (r) {
      return '<tr class="' + (r.current ? 'rv-hit' : '') + '"><td>' + r.n + '</td><td class="jp">' + esc(r.jp) + '</td><td>' + esc(r.zh) + '</td></tr>';
    }).join('') + '</table>';
  } catch (e) {
    if (RV_CURRENT === id && $('rv-ctx-hint')) $('rv-ctx-hint').textContent = '上下文加载失败：' + e.message;
  }
}

async function rvDecide(ids, decision) {
  const r = await post('/reviews/decide', { ids: ids, decision: decision });
  for (const id of ids) RV_SELECTED.delete(id);
  RV_SIG = '';
  return r;
}

function rvShowApply(ids, force, mismatchGroups, fromDetailId, prevSummaryText) {
  rvClearPendingTimers();
  const groups = new Map();
  for (const r of RV_ROWS) {
    if (!ids.includes(r.id) || r.state !== 'pending') continue;
    const key = r.bookKey + ' / ' + r.chapterId;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  const box = $('rv-detail');
  let html = '<div class="rv-apply-box"><b>确认应用</b><div class="muted">会覆盖站点对应行的译文，其余行保持站点现状。按章合并，一次上传一章。</div>';
  for (const [k, n] of groups) html += '<div class="muted">· ' + esc(k) + '：' + n + ' 行</div>';
  const books = new Set([...groups.keys()].map((k) => k.split(' / ')[0]));
  const busy = (STATE.queue || []).filter((q) => (q.state === 'running' || q.state === 'queued') && books.has(q.bookKey));
  if (busy.length) html += '<div class="muted rv-warn">注意：队列里还有同书翻译任务，应用后运行可能会覆盖本次修改。</div>';
  if (mismatchGroups && mismatchGroups.length) html += '<div class="muted rv-warn">其中 ' + mismatchGroups.length + ' 章的旧译术语表与当前不一致；强制应用会把整章旧译标记为当前术语表产出。</div>';
  html += '<div style="display:flex;gap:6px;margin-top:8px"><button class="btn primary" id="rv-confirm">' + (force ? '强制应用' : '确认应用') + '</button>' +
    '<button class="btn ghost" id="rv-cancel">取消</button></div><div id="rv-apply-result" class="muted" style="margin-top:6px">' +
    (prevSummaryText ? ('首轮结果：' + esc(prevSummaryText)) : '') + '</div></div>';
  box.innerHTML = html;
  const detailOwner = Number(fromDetailId) || 0;
  RV_APPLY_STAGE = { ids: ids, force: !!force, fromDetailId: detailOwner, acted: !!(force || (mismatchGroups && mismatchGroups.length)) };
  $('rv-cancel').addEventListener('click', async function () {
    rvClearPendingTimers();
    const stage = RV_APPLY_STAGE;
    RV_APPLY_STAGE = null;
    if (stage && stage.fromDetailId && !stage.acted) {
      await rvOpenDetail(stage.fromDetailId);
    } else {
      RV_CURRENT = 0;
      box.innerHTML = '';
      document.querySelectorAll('#rv-tbody tr.rv-current').forEach((tr) => tr.classList.remove('rv-current'));
    }
    if (stage && stage.acted) await rvRefresh(true);
  });
  $('rv-confirm').addEventListener('click', async function () {
    const stage = RV_APPLY_STAGE;
    if (!stage) return;
    $('rv-confirm').disabled = true;
    try {
      const r = await post('/reviews/apply', { ids: stage.ids, force: stage.force });
      stage.acted = true;
      const results = r.results || [];
      let applied = 0, stale = 0, failed = 0;
      const mismatch = [];
      for (const g of results) {
        applied += g.applied || 0; stale += g.stale || 0; failed += g.failed || 0;
        if (g.code === 'glossary_mismatch') mismatch.push(g);
      }
      let msg = '已应用 ' + applied + ' / 失效 ' + stale + ' / 失败 ' + failed;
      const errs = results.filter((g) => g.error).map((g) => g.code + '：' + g.error);
      if (errs.length) msg += '。' + errs.join('；');
      msg += '。建议重跑 run_check 复核。';
      $('rv-apply-result').textContent = msg;
      $('rv-confirm').disabled = false;
      $('rv-cancel').textContent = '完成';
      RV_SELECTED = new Set();
      RV_STATE.selected = RV_SELECTED;
      RV_CURRENT = 0;
      RV_SIG = '';
      if (mismatch.length && !stage.force) {
        const reIds = mismatch.reduce((acc, g) => acc.concat(g.ids || []), []);
        RV_APPLY_STAGE = null;
        RV_FORCE_TIMER = setTimeout(function () { RV_FORCE_TIMER = null; rvShowApply(reIds, true, mismatch, 0, msg); }, 400);
        return;
      }
      RV_APPLY_STAGE = null;
      RV_REFRESH_TIMER = setTimeout(function () { RV_REFRESH_TIMER = null; rvRefresh(false); }, 300);
    } catch (e) {
      $('rv-apply-result').textContent = '应用失败：' + e.message;
      $('rv-confirm').disabled = false;
    }
  });
}

function rvJumpToBook(bookKey) {
  const bsel = $('rv-book');
  if (bsel) {
    if (bookKey && ![...bsel.options].some((o) => o.value === bookKey)) {
      const opt = document.createElement('option');
      opt.value = bookKey;
      opt.textContent = bookKey;
      bsel.appendChild(opt);
    }
    bsel.value = bookKey || '';
  }
  if ($('rv-state')) $('rv-state').value = 'pending';
  RV_SIG = '';
  setTab('review');
}

function rvBadgeTick() {
  api('/reviews?limit=1').then(function (d) { rvUpdateBadge(d.summary || {}); }).catch(function () { });
}

function initReviewEvents() {
  initAutoReview();
  $('rv-book').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
  $('rv-state').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
  $('rv-source').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
  $('rv-q').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
  $('rv-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); RV_SIG = ''; rvRefresh(false); } });
  $('rv-refresh').addEventListener('click', function () { RV_SIG = ''; rvRefresh(true); });
  $('rv-select-all').addEventListener('change', function () {
    const on = this.checked;
    for (const r of RV_ROWS) {
      if (on) RV_SELECTED.add(r.id);
      else RV_SELECTED.delete(r.id);
    }
    document.querySelectorAll('#rv-tbody [data-rv-check]').forEach(function (cb) {
      cb.checked = on && RV_SELECTED.has(Number(cb.dataset.rvCheck));
    });
    rvUpdateApplyCount();
  });
  $('rv-reject').addEventListener('click', async function () {
    const ids = [...RV_SELECTED];
    if (!ids.length) { toast('先勾选要驳回的项', true); return; }
    try {
      const r = await rvDecide(ids, 'reject');
      const changed = Number(r && r.changed) || 0;
      toast(changed > 0 ? ('已驳回 ' + changed + ' 条') : '没有可驳回的待审项');
      RV_SIG = '';
      rvRefresh(false);
    } catch (e) { toast(e.message, true); }
  });
  $('rv-reopen').addEventListener('click', async function () {
    const ids = [...RV_SELECTED];
    if (!ids.length) { toast('先勾选要恢复的项', true); return; }
    try {
      const r = await rvDecide(ids, 'reopen');
      const changed = Number(r && r.changed) || 0;
      toast(changed > 0 ? ('已恢复待审 ' + changed + ' 条') : '没有可恢复为待审的项');
      RV_SIG = '';
      rvRefresh(false);
    } catch (e) { toast(e.message, true); }
  });
  $('rv-apply').addEventListener('click', async function () {
    const ids = rvUpdateApplyCount();
    if (!ids.length) { toast('先勾选待审项', true); return; }
    try {
      await rvFlushEditIfDirty();
      rvShowApply(ids, false, null, 0);
    } catch (e) { toast('保存修改失败：' + e.message, true); }
  });
  setInterval(rvBadgeTick, 15000);
}
