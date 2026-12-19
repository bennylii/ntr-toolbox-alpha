// daemon/ui/books.js —— 项目卡片、详情（进度/警告/术语提案/术语快照）、LG 导入导出/回读与从站点同步
const LG_LAST = {};
const LG_TIMERS = new Map(); // bookKey -> Map<panelKind, timerId>

function clearLgTimer(bookKey, kind) {
  const m = LG_TIMERS.get(bookKey);
  if (!m) return;
  if (kind) {
    const id = m.get(kind);
    if (id) { clearInterval(id); m.delete(kind); }
    if (m.size === 0) LG_TIMERS.delete(bookKey);
    return;
  }
  for (const id of m.values()) clearInterval(id);
  LG_TIMERS.delete(bookKey);
}

function registerLgTimer(bookKey, kind, timerId) {
  clearLgTimer(bookKey, kind);
  let m = LG_TIMERS.get(bookKey);
  if (!m) { m = new Map(); LG_TIMERS.set(bookKey, m); }
  m.set(kind, timerId);
}

// 「从站点同步」：置同步请求 → 站点页面（油猴）≤5s 探测到 pendingAuth 就推一次凭据 → 等 lastSync 变化。
// 只同步 token：端点池只在控制台维护，任务条目只走「加入 Daemon 队列」。
async function requestTokenSync({ btn = null, hint = null, label = '从站点同步' } = {}) {
  if (btn && btn.disabled) return;
  const beforeAt = LAST_SYNC_AT;
  if (btn) { btn.disabled = true; btn.textContent = '等待站点推送…'; }
  if (hint) hint.textContent = '已请求，站点页面会在几秒内推送（需页面开着且已登录）；只刷新 token，不改端点池';
  try {
    await post('/auth/request', {});
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (hint) hint.textContent = '';
    toast(e.message, true);
    return;
  }
  const done = (okMsg, badMsg, syncAt = 0) => {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (hint) hint.textContent = badMsg || '从站点页面（油猴）取当前 token；需站点页面开着且已登录';
    if (okMsg) toast(okMsg); else toast(badMsg, true);
    if (!POOL_DIRTY && typeof loadSettings === 'function') loadSettings({ skipPool: false });
    else if (syncAt) LAST_SYNC_AT = Math.max(LAST_SYNC_AT, syncAt);
    refresh();
  };
  const arrived = (s) => {
    const st = (s && s.settings) || {};
    const ls = st.lastSync || null;
    return Boolean(ls && (ls.at || 0) > beforeAt);
  };
  const deadline = Date.now() + 35000;
  const timer = setInterval(async () => {
    let s = null;
    try { s = await api('/settings'); } catch (e) { /* 瞬时错误继续等 */ }
    if (arrived(s)) {
      clearInterval(timer);
      const ls = s.settings.lastSync;
      done('已同步（' + (ls.ua || '?') + ' · 仅凭据）', null, ls.at || 0);
      return;
    }
    if (Date.now() > deadline) {
      clearInterval(timer);
      const st = (s && s.settings) || {};
      done(null, '未收到推送：确认站点页面已打开并且已登录', (st.lastSync && st.lastSync.at) || 0);
    }
  }, 1500);
}

function buildBookSummaryHtml(b, { run, queueCount, openProposals }) {
  const needAuth = String(b.state || '') === 'need-auth';
  const pendingRv = Number((b.reviews && b.reviews.pending) || 0);
  const rvLink = '<a href="#review" class="proj-rv-link" data-rvbook="' + esc(b.key) + '">待审校 ' + pendingRv + ' 条</a>';
  return '<div class="proj-head">' +
    '<div><b>' + esc(String(b.title || b.key).slice(0, 46)) + '</b>' + (b.key === PROJECT ? ' <span class="ok">当前</span>' : '') + '</div>' +
    '<div class="muted">' + esc(b.key) + ' · ' + esc(zhStatus(b.state || 'idle')) +
    (needAuth ? ' · <span class="bad">凭据失效：点「重新同步凭据」，或打开站点页面等它自动重推</span>' : '') + '</div>' +
    '<div class="muted">已译 ' + (b.progress || 0) + ' 章 · 最近 run ' + (run ? esc(zhJobKind(run.job) + '/' + zhStatus(run.state)) : '—') +
    ' · 队列 ' + queueCount + ' · 术语提案 ' + openProposals + ' · ' + rvLink + '</div>' +
    '<div class="proj-actions">' +
    '<button class="btn ghost" data-cur="' + esc(b.key) + '">设为当前</button> ' +
    '<button class="btn" data-run="' + esc(b.key) + '">派发任务</button> ' +
    '<button class="btn ghost" data-lgexport="' + esc(b.key) + '">导出 LG 源文</button> ' +
    '<button class="btn ghost" data-lgimport="' + esc(b.key) + '">导入 LG 译文</button> ' +
    '<button class="btn ghost" data-lgreadback="' + esc(b.key) + '">回读校验</button> ' +
    (!String(b.title || '').trim() ? '<button class="btn ghost" data-fetchtitle="' + esc(b.key) + '">获取标题</button> ' : '') +
    (needAuth ? '<button class="btn" data-tokensync="' + esc(b.key) + '">重新同步凭据</button> ' : '') +
    '<button class="btn danger" data-forget="' + esc(b.key) + '">忘记</button></div>' +
    '</div>';
}

function bindBookSummaryHandlers(card) {
  const head = card.querySelector('.proj-head');
  if (!head) return;
  const curBtn = head.querySelector('[data-cur]');
  if (curBtn) curBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onProjectChange(curBtn.dataset.cur);
    toast('当前项目：' + PROJECT);
  });
  const runBtn = head.querySelector('[data-run]');
  if (runBtn) runBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setTab('jobs').then(() => { if ($('job-book')) $('job-book').value = runBtn.dataset.run; });
  });
  const rvLink = head.querySelector('[data-rvbook]');
  if (rvLink) rvLink.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof rvJumpToBook === 'function') rvJumpToBook(rvLink.dataset.rvbook);
    else setTab('review');
  });
  const forgetBtn = head.querySelector('[data-forget]');
  if (forgetBtn) forgetBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const key = forgetBtn.dataset.forget;
    if (!confirm('从本地 daemon 忘记 ' + key + '？（站点数据不动）')) return;
    try {
      clearLgTimer(key);
      await post('/books', { action: 'forget', key });
      toast('已忘记');
      refresh();
    } catch (e) { toast(e.message, true); }
  });
  const expBtn = head.querySelector('[data-lgexport]');
  if (expBtn) expBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const bookKey = expBtn.dataset.lgexport;
    clearLgTimer(bookKey);
    const box = card.querySelector('.proj-detail');
    box.style.display = 'block';
    box.dataset.panelMode = 'export';
    box.textContent = '导出中（逐章取原文）…';
    try {
      const r = await post('/lg/export', { bookKey });
      LG_LAST[bookKey] = { file: r.file, manifestFile: r.manifestFile };
      box.innerHTML = '<div><b>已导出 ' + esc(String(r.linesTotal)) + ' 行 / ' + esc(String(r.chapters)) + ' 章</b></div>' +
        '<div>源文：<code>' + esc(r.file) + '</code>（交给 LinguaGacha 建项目翻译，保持行数）</div>' +
        '<div>清单：<code>' + esc(r.manifestFile) + '</code>（导入时用；已为本项目记住）</div>' +
        '<div class="muted">翻译完成后点「导入 LG 译文」，选择 LG 导出的结果 txt 即可。</div>';
      toast('已导出 ' + r.linesTotal + ' 行');
    } catch (e) { box.textContent = ''; box.style.display = 'none'; toast(e.message, true); }
  });
  const impBtn = head.querySelector('[data-lgimport]');
  if (impBtn) impBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openLgImportPanel(card, impBtn.dataset.lgimport);
  });
  const rbBtn = head.querySelector('[data-lgreadback]');
  if (rbBtn) rbBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openLgReadbackPanel(card, rbBtn.dataset.lgreadback);
  });
  const syncBtn = head.querySelector('[data-tokensync]');
  if (syncBtn) syncBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    requestTokenSync({ btn: syncBtn, label: '重新同步凭据' });
  });
  // 单本「获取标题」：从站点拉一次书名补上，避免切换器一直显示 book key（像地址）
  const fetchTitleBtn = head.querySelector('[data-fetchtitle]');
  if (fetchTitleBtn) fetchTitleBtn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const key = fetchTitleBtn.dataset.fetchtitle;
    const oldText = fetchTitleBtn.textContent;
    fetchTitleBtn.disabled = true;
    fetchTitleBtn.textContent = '获取中…';
    try {
      const r = await post('/books', { action: 'refresh-titles', keys: [key] });
      if (r.needAuth) toast('凭据失效：请先在站点页面同步凭据', true);
      else if (r.updated) toast('已获取书名');
      else if (r.failed) toast('获取失败：' + ((r.errors && r.errors[0] && r.errors[0].error) || '站点读取失败'), true);
      else toast('站点没有可用标题');
      refresh();
    } catch (e) { toast(e.message, true); }
    finally { fetchTitleBtn.disabled = false; fetchTitleBtn.textContent = oldText; }
  });
}

// 项目列表渲染规模控制：一次只渲染窗口内的 N 张卡片（其余靠搜索 / 「显示更多」），
// 避免几千个项目时一次性铺全部卡片 + 重新绑定上千个监听造成主线程长时间卡死。
const BOOKS_RENDER_PAGE = 60;
let BOOKS_VISIBLE = BOOKS_RENDER_PAGE;
let BOOKS_QUERY = '';
let BOOKS_RENDER_SEQ = 0;

// 卡片摘要签名：只有在这些字段变化时才重建 head，避免每次 refresh 都重解析全部卡片 HTML。
function bookSummarySig(b, info) {
  return [
    String(b.title || b.key),
    String(b.key),
    String(b.state || ''),
    Number(b.progress || 0),
    info.run ? (String(info.run.job) + '/' + String(info.run.state)) : '',
    Number(info.queueCount || 0),
    Number(info.openProposals || 0),
    Number((b.reviews && b.reviews.pending) || 0),
    b.key === PROJECT ? 'cur' : '',
  ].join('\u0001');
}

function updateBooksCount(total, matched, shown) {
  const el = $('books-count');
  if (!el) return;
  let s = '共 ' + total + ' 个项目';
  if (BOOKS_QUERY.trim()) s += ' · 匹配 ' + matched;
  if (matched > shown) s += ' · 当前显示前 ' + shown;
  el.textContent = s;
}

function updateBooksMore(matched, shown) {
  const wrap = $('books-more-wrap');
  if (!wrap) return;
  const rest = matched - shown;
  if (rest <= 0) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = '<button class="btn ghost" id="books-more">显示更多（剩余 ' + rest + '）</button>';
  const btn = $('books-more');
  if (btn) btn.addEventListener('click', () => { BOOKS_VISIBLE += BOOKS_RENDER_PAGE; renderBooks(); });
}

let BOOKS_FETCHING_TITLES = false;
// 一键刷新文件名：先把「当前没有标题的书 key」拍个快照，再按 offset/limit 分页拉站点元数据补标题。
// 用快照 + offset 推进，避免「站点也没标题的书」被反复重选导致空转；每批后刷新列表显示进度。
async function refreshAllBookTitles() {
  if (BOOKS_FETCHING_TITLES) return;
  const btn = $('books-fetch-titles');
  const st = $('books-fetch-status');
  const targets = (STATE.books || []).filter((b) => !String(b.title || '').trim()).map((b) => b.key);
  if (targets.length === 0) { if (st) st.textContent = '所有项目都已有标题'; toast('所有项目都已有标题'); return; }
  BOOKS_FETCHING_TITLES = true;
  if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
  let offset = 0, updated = 0, failed = 0, checked = 0, guard = 0;
  const total = targets.length;
  try {
    while (offset < total) {
      const r = await post('/books', { action: 'refresh-titles', keys: targets, offset, limit: 40 });
      if (r.needAuth) {
        if (st) st.textContent = '凭据失效：请先在站点页面同步凭据后再刷新';
        toast('凭据失效：先同步凭据再刷新文件名', true);
        break;
      }
      updated += r.updated || 0;
      failed += r.failed || 0;
      checked += r.checked || 0;
      offset = r.nextOffset != null ? r.nextOffset : (offset + 40);
      if (st) st.textContent = '已检查 ' + Math.min(offset, total) + '/' + total + '，更新 ' + updated + '，失败 ' + failed;
      try { await refresh(); } catch (e) { /* 进度刷新失败不打断批量 */ }
      if (r.done) break;
      if (++guard > 2000) break; // 安全阀
    }
    if (st) st.textContent = '完成：共 ' + total + ' 本无标题，更新 ' + updated + '，失败 ' + failed;
    toast('文件名刷新完成：更新 ' + updated + (failed ? ('，失败 ' + failed) : ''));
  } catch (e) {
    if (st) st.textContent = '刷新失败：' + e.message;
    toast(e.message, true);
  } finally {
    BOOKS_FETCHING_TITLES = false;
    if (btn) { btn.disabled = false; btn.textContent = '一键刷新文件名'; }
    refresh();
  }
}

function initBooksEvents() {
  const q = $('books-query');
  if (q) {
    let timer = null;
    q.addEventListener('input', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        BOOKS_QUERY = q.value || '';
        BOOKS_VISIBLE = BOOKS_RENDER_PAGE;
        renderBooks();
      }, 150);
    });
  }
  const fetchBtn = $('books-fetch-titles');
  if (fetchBtn) fetchBtn.addEventListener('click', refreshAllBookTitles);
}

async function renderBooks() {
  const table = $('books-table');
  if (!table) return;
  const seq = ++BOOKS_RENDER_SEQ;
  let openByBook = {};
  try {
    const pr = await api('/proposals');
    (pr.proposals || []).forEach((p) => { if (p.status === 'open') openByBook[p.bookKey] = (openByBook[p.bookKey] || 0) + 1; });
  } catch (e) { }
  if (seq !== BOOKS_RENDER_SEQ) return; // 期间又发起了一次渲染，丢弃本次（防止旧结果覆盖新结果）
  const queueByBook = {};
  (STATE.queue || []).forEach((q) => { if (q.state !== 'done' && q.state !== 'failed') queueByBook[q.bookKey] = (queueByBook[q.bookKey] || 0) + 1; });
  const runsByBook = {};
  (STATE.runs || []).forEach((r) => { if (!runsByBook[r.bookKey]) runsByBook[r.bookKey] = r; });

  const books = STATE.books || [];
  const existing = new Map();
  table.querySelectorAll('.proj-card[data-pk]').forEach((card) => existing.set(card.dataset.pk, card));
  if (books.length === 0) {
    for (const k of existing.keys()) clearLgTimer(k);
    table.innerHTML = '<span class="muted">还没有项目：用上方 URL 登记一本书。</span>';
    updateBooksCount(0, 0, 0);
    updateBooksMore(0, 0);
    return;
  }

  // 过滤（标题 / key，大小写不敏感），再只取渲染窗口内的前 N 个
  const q = BOOKS_QUERY.trim().toLowerCase();
  const matched = q
    ? books.filter((b) => String(b.title || '').toLowerCase().includes(q) || String(b.key || '').toLowerCase().includes(q))
    : books;
  const shown = matched.slice(0, BOOKS_VISIBLE);
  updateBooksCount(books.length, matched.length, shown.length);
  updateBooksMore(matched.length, shown.length);

  const wanted = new Set(shown.map((b) => b.key));
  // 销毁不在本次窗口内的卡片（含其定时器），避免 DOM 无限增长
  for (const [k, c] of Array.from(existing)) {
    if (!wanted.has(k)) { clearLgTimer(k); c.remove(); existing.delete(k); }
  }
  // 首次渲染/窗口变化后，清掉旧的空态占位
  if (existing.size === 0 && shown.length > 0) table.innerHTML = '';

  const frag = document.createDocumentFragment();
  for (const b of shown) {
    const info = {
      run: runsByBook[b.key],
      queueCount: queueByBook[b.key] || 0,
      openProposals: openByBook[b.key] || 0,
    };
    const sig = bookSummarySig(b, info);
    let card = existing.get(b.key);
    if (!card) {
      card = document.createElement('div');
      card.className = 'proj-card' + (b.key === PROJECT ? ' current' : '');
      card.dataset.pk = b.key;
      card.dataset.sig = sig;
      card.innerHTML = buildBookSummaryHtml(b, info) + '<div class="proj-detail" style="display:none"></div>';
      card.addEventListener('click', (ev) => {
        if (ev.target && (ev.target.closest('.proj-detail') || ev.target.closest('button, a, input, select, textarea, label'))) return;
        toggleProjectDetail(card);
      });
      bindBookSummaryHandlers(card);
    } else if (card.dataset.sig !== sig) {
      // 仅当摘要变化时才替换 head（保留已展开的 .proj-detail 内容与状态）
      card.className = 'proj-card' + (b.key === PROJECT ? ' current' : '');
      const oldHead = card.querySelector('.proj-head');
      const tmp = document.createElement('div');
      tmp.innerHTML = buildBookSummaryHtml(b, info);
      const newHead = tmp.firstElementChild;
      if (oldHead && newHead) {
        oldHead.replaceWith(newHead);
        bindBookSummaryHandlers(card);
      }
      card.dataset.sig = sig;
    }
    frag.appendChild(card);
  }
  table.appendChild(frag);
}

// 项目页：提交后回读校验
function openLgReadbackPanel(card, bookKey, preset = {}) {
  clearLgTimer(bookKey);
  const box = card.querySelector('.proj-detail');
  box.style.display = 'block';
  box.dataset.panelMode = 'readback';
  box.innerHTML = '';
  const state = { txtPath: preset.txtPath || '', manifestPath: preset.manifestPath || (LG_LAST[bookKey] || {}).manifestFile || '' };
  const mkRow = () => { const row = document.createElement('div'); row.style.cssText = 'margin:4px 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap'; return row; };
  const head = document.createElement('div');
  head.innerHTML = '<b>回读校验</b><span class="muted">：把站点已提交的整本译文拉回来（mode=zh），与本地 txt 逐章比对；站点标题与本地译名不同译法也能对上（按块序 + 非空行比对）</span>';
  const txtRow = mkRow();
  const txtLabel = document.createElement('span'); txtLabel.textContent = '本地译文 txt：';
  const txtInput = document.createElement('input'); txtInput.type = 'file'; txtInput.accept = '.txt,.epub,.lg,text/plain';
  txtRow.append(txtLabel, txtInput);
  const epubHint = document.createElement('span'); epubHint.className = 'muted';
  epubHint.textContent = '也可选 .epub / .lg：daemon 会先按站点目录生成契约译文，再与站点回读比对';
  txtRow.append(epubHint);
  const rbAllowLabel = document.createElement('label'); rbAllowLabel.className = 'muted';
  const rbAllowInput = document.createElement('input'); rbAllowInput.type = 'checkbox';
  rbAllowLabel.append(rbAllowInput, document.createTextNode(' 允许工程来源与当前项目不一致（同书多站点）'));
  txtRow.append(rbAllowLabel);
  const mfRow = mkRow();
  const mfLabel = document.createElement('span'); mfLabel.textContent = '清单 json（可选）：';
  const mfInput = document.createElement('input'); mfInput.type = 'file'; mfInput.accept = '.json,application/json';
  const mfHint = document.createElement('span'); mfHint.className = 'muted';
  mfHint.textContent = state.manifestPath ? ('默认用本会话导出时的清单：' + state.manifestPath) : '不给清单也能比对（章节顺序取站点 TOC）；给了清单则契约格式（一行一段）的 txt 也能逐章切';
  mfRow.append(mfLabel, mfInput, mfHint);
  const opRow = mkRow();
  const runBtn = document.createElement('button'); runBtn.className = 'btn'; runBtn.textContent = '开始回读校验';
  const stateLine = document.createElement('span'); stateLine.className = 'muted';
  stateLine.textContent = '断点状态查询中…';
  opRow.append(runBtn, stateLine);
  const report = document.createElement('div'); report.className = 'muted';
  report.textContent = '选好本地译文 txt 后点「开始回读校验」。';
  box.append(head, txtRow, mfRow, opRow, report);
  api('/lg/import-state?book=' + encodeURIComponent(bookKey)).then((r) => {
    stateLine.textContent = (r && r.doneCount) ? ('断点：已提交 ' + r.doneCount + ' 章（' + fmtTime(r.updatedAt) + '）') : '断点：无（还没提交过）';
  }).catch(() => { stateLine.textContent = ''; });
  runBtn.addEventListener('click', async () => {
    try {
      const txtFile = txtInput.files && txtInput.files[0];
      if (!txtFile && !state.txtPath) { toast('请先选择本地译文 txt / EPUB / .lg', true); return; }
      runBtn.disabled = true;
      report.textContent = '上传并启动…';
      const uploadFile = async (file) => {
        if (/\.(epub|lg)$/i.test(file.name)) {
          const r = await rawUpload(file);
          return r.path;
        }
        const text = await file.text();
        const r = await post('/lg/upload', { filename: file.name, content: text });
        return r.path;
      };
      if (txtFile) state.txtPath = await uploadFile(txtFile);
      const mfFile = mfInput.files && mfInput.files[0];
      if (mfFile) state.manifestPath = await uploadFile(mfFile);
      if (/\.(epub|lg)$/i.test(state.txtPath)) {
        const prep = await post('/lg/verify', { bookKey, txtPath: state.txtPath, allowBookMismatch: rbAllowInput.checked });
        if (prep.globalError || !prep.txtPath) { report.textContent = '转换失败：' + (prep.globalError || '未知错误'); runBtn.disabled = false; return; }
        state.txtPath = prep.readbackTxtPath || prep.txtPath;
        state.manifestPath = prep.readbackManifestPath || prep.manifestPath;
      }
      const r = await post('/run', { bookKey, job: 'lg-readback', options: { txtPath: state.txtPath, manifestPath: state.manifestPath || '' } });
      report.textContent = '已入队 lg-readback #' + r.id + '，等待执行…';
      toast('已入队 lg-readback（#' + r.id + '）');
      const timer = setInterval(async () => {
        if (!document.body.contains(report)) { clearLgTimer(bookKey, 'readback'); return; }
        try {
          const st = await api('/status');
          const item = (st.queue || []).find((x) => x.id === r.id);
          if (!item) { report.textContent = '队列已滚动出最近 20 条；完整结果看「任务」页最近 run。'; clearLgTimer(bookKey, 'readback'); runBtn.disabled = false; return; }
          const p = item.progress || null;
          let html = '<div><b>lg-readback #' + r.id + ' · ' + esc(zhStatus(item.state)) + '</b> ' + (p && p.message ? esc(p.message) : '') + '</div>';
          if (item.stats && (item.state === 'done' || item.state === 'failed')) {
            const s = item.stats;
            if (Array.isArray(s.mismatches)) {
              const rows = s.mismatches.map((m) => '<div><span class="bad">✗</span> ' + esc(m.title || m.chapterId) +
                '（本地 ' + m.localLines + ' 行 / 站点 ' + m.siteLines + ' 行，命中 ' + m.hits + '）' +
                (m.first ? ' · 首差第 ' + m.first.line + ' 行：' + esc(String(m.first.local).slice(0, 40)) + ' ↔ ' + esc(String(m.first.site).slice(0, 40)) : '') + '</div>').join('');
              html += '<div><b>' + (s.ok === s.total ? '<span class="ok">回读：' + s.ok + '/' + s.total + ' 章一致</span>' : '回读：' + s.ok + '/' + s.total + ' 章一致') + '</b>' +
                (s.kanaLines ? ' · 站点侧假名残留 ' + s.kanaLines + ' 行' : '') + '</div>' + rows;
            } else if (s.error) {
              html += '<div class="bad">' + esc(s.error) + '</div>';
            }
          }
          report.innerHTML = html;
          if (item.state === 'done' || item.state === 'failed') { clearLgTimer(bookKey, 'readback'); runBtn.disabled = false; refresh(); }
        } catch (e) { report.textContent = '进度查询失败：' + e.message; }
      }, 1000);
      registerLgTimer(bookKey, 'readback', timer);
    } catch (e) { report.textContent = '启动失败：' + e.message; runBtn.disabled = false; }
  });
}

function openLgImportPanel(card, bookKey) {
  clearLgTimer(bookKey);
  const box = card.querySelector('.proj-detail');
  box.style.display = 'block';
  box.dataset.panelMode = 'import';
  box.innerHTML = '';
  const state = { txtPath: '', manifestPath: (LG_LAST[bookKey] || {}).manifestFile || '', isPack: false, readbackTxtPath: '', readbackManifestPath: '' };
  const mkRow = () => { const row = document.createElement('div'); row.style.cssText = 'margin:4px 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap'; return row; };
  const txtRow = mkRow();
  const txtLabel = document.createElement('span'); txtLabel.textContent = 'LG 结果 txt：';
  const txtInput = document.createElement('input'); txtInput.type = 'file'; txtInput.accept = '.txt,.epub,.lg,text/plain';
  txtRow.append(txtLabel, txtInput);
  const epubHint = document.createElement('span'); epubHint.className = 'muted';
  epubHint.textContent = '也可选 .epub / .lg（daemon 解析并与站点章节/段落自动对齐，无需清单）';
  txtRow.append(epubHint);
  const allowLabel = document.createElement('label'); allowLabel.className = 'muted';
  const allowInput = document.createElement('input'); allowInput.type = 'checkbox';
  allowLabel.append(allowInput, document.createTextNode(' 允许工程来源与当前项目不一致（同书多站点）'));
  txtRow.append(allowLabel);
  const mfRow = mkRow();
  const mfLabel = document.createElement('span'); mfLabel.textContent = '清单 json：';
  const mfInput = document.createElement('input'); mfInput.type = 'file'; mfInput.accept = '.json,application/json';
  const mfHint = document.createElement('span'); mfHint.className = 'muted';
  mfHint.textContent = state.manifestPath
    ? ('默认用本会话导出时的清单：' + state.manifestPath + '（可另选覆盖）')
    : '未记住清单，请选择导出时生成的 .manifest.json（站点「下载原文」经 LG 翻译的 txt 也可直接选，会按站点格式自动对齐）';
  mfRow.append(mfLabel, mfInput, mfHint);
  const setPackMode = (on) => {
    state.isPack = on;
    mfInput.disabled = on;
    mfLabel.style.opacity = on ? '0.4' : '1';
    mfHint.textContent = on
      ? 'EPUB / .lg 模式：不需要清单（daemon 生成），忽略此处选择'
      : (state.manifestPath
        ? ('默认用本会话导出时的清单：' + state.manifestPath + '（可另选覆盖）')
        : '未记住清单，请选择导出时生成的 .manifest.json（站点「下载原文」经 LG 翻译的 txt 也可直接选，会按站点格式自动对齐）');
  };
  txtInput.addEventListener('change', () => {
    const f = txtInput.files && txtInput.files[0];
    setPackMode(!!f && /\.(epub|lg)$/i.test(f.name));
  });
  const opRow = mkRow();
  const verifyBtn = document.createElement('button'); verifyBtn.className = 'btn'; verifyBtn.textContent = '校验';
  const limitLabel = document.createElement('span'); limitLabel.textContent = '限章数';
  const limitInput = document.createElement('input'); limitInput.type = 'number'; limitInput.min = '0'; limitInput.value = '0';
  const applyBtn = document.createElement('button'); applyBtn.className = 'btn'; applyBtn.textContent = '提交通过章'; applyBtn.disabled = true;
  const readbackBtn = document.createElement('button'); readbackBtn.className = 'btn ghost'; readbackBtn.textContent = '回读校验';
  opRow.append(verifyBtn, limitLabel, limitInput, applyBtn, readbackBtn);
  const report = document.createElement('div'); report.className = 'muted';
  report.textContent = '选好文件后点「校验」：逐章核对行数/空行模式/源 sha1，再决定提交。站点「下载原文」经 LG 翻译的整本 txt（含 # 标题行）会自动识别并对齐。注意：提交会覆盖站点现有译文。';
  box.append(txtRow, mfRow, opRow, report);
  const uploadFile = async (file) => {
    if (/\.(epub|lg)$/i.test(file.name)) {
      const r = await rawUpload(file);
      return r.path;
    }
    const text = await file.text();
    const r = await post('/lg/upload', { filename: file.name, content: text });
    return r.path;
  };
  verifyBtn.addEventListener('click', async () => {
    const tVerify0 = Date.now();
    try {
      const txtFile = txtInput.files && txtInput.files[0];
      if (!txtFile) { toast('请先选择 LG 结果 txt 或 EPUB / .lg', true); return; }
      verifyBtn.disabled = true;
      verifyBtn.textContent = '校验中…';
      report.textContent = '正在上传并逐章核对校验（大文件或数百章可能需要数秒至数十秒）…';
      state.txtPath = await uploadFile(txtFile);
      const mfFile = mfInput.files && mfInput.files[0];
      if (mfFile && !state.isPack) state.manifestPath = await uploadFile(mfFile);
      const v = await post('/lg/verify', { bookKey, txtPath: state.txtPath, manifestPath: state.isPack ? undefined : (state.manifestPath || undefined), allowBookMismatch: state.isPack && allowInput.checked });
      if (state.isPack) {
        if (v.txtPath) state.txtPath = v.txtPath;
        if (v.manifestPath) state.manifestPath = v.manifestPath;
        state.readbackTxtPath = v.readbackTxtPath || '';
        state.readbackManifestPath = v.readbackManifestPath || '';
      }
      if (v.globalError) {
        applyBtn.disabled = true;
        report.innerHTML = '<div class="bad">' + esc(v.globalError) + '</div>' +
          (v.convertError ? '<div class="muted">站点格式自动对齐失败：' + esc(v.convertError) + '（代理链路抖动时可稍后重试「校验」）</div>' : '') +
          '<div class="muted">结果 ' + v.linesIn + ' 行 / 清单 ' + v.linesTotal + ' 行</div>';
        return;
      }
      const rows = (v.chapters || []).map((c) =>
        '<div>' + (c.ok ? '<span class="ok">✓</span>' : (c.status === 'fetch' ? '<span class="warn">⚠</span>' : '<span class="bad">✗</span>')) + ' ' +
        esc(c.title || c.chapterId) + '（' + c.count + ' 段）' + (c.ok ? '' : '：' + esc(c.reason)) + '</div>').join('');
      const convNote = v.converted ? ('<div class="muted">↻ ' + esc(v.convertNote || '已识别文件格式并自动对齐') + '</div>') : '';
      const diag = v.diagnostics
        ? (v.diagnostics.projectItems != null
          ? ('<div class="muted">.lg 诊断：条目 ' + v.diagnostics.projectItems + ' / 已译 ' + v.diagnostics.projectProcessed +
            (v.diagnostics.projectDuplicatedResolved ? '（复用同文 ' + v.diagnostics.projectDuplicatedResolved + '）' : '') +
            ' · 站点 ' + v.diagnostics.siteChapters + ' 章 · 按' + esc(v.diagnostics.alignSource || '') + '对齐 · 无译文自动跳过 ' + ((v.diagnostics.missing || []).length) + ' 章' +
            (v.diagnostics.readbackFilled ? ' · 回读补站点旧译 ' + v.diagnostics.readbackFilled + ' 章' : '') +
            (v.diagnostics.readbackMarkers ? ' · 回读用缺失标记 ' + v.diagnostics.readbackMarkers + ' 章' : '') +
            (v.cached ? '（本次命中转换缓存）' : '') + '</div>')
          : ('<div class="muted">EPUB 诊断：条目 ' + v.diagnostics.epubItems + ' / 站点 ' + v.diagnostics.siteItems +
            ' · 对齐 ' + v.diagnostics.paired + ' 章 · 保留站点旧译 ' + v.diagnostics.keptSiteTotal + ' 段 · 并段 ' + v.diagnostics.mergedTotal + ' 段' +
            (v.cached ? '（本次命中转换缓存）' : '') + '</div>'))
        : '';
      const warnList = Array.isArray(v.warnings) && v.warnings.length
        ? '<div class="warn" style="margin:4px 0;padding:4px 6px;border:1px solid var(--warn);background:var(--info)"><b>对齐告警（' + v.warnings.length + ' 条）：</b>' +
          v.warnings.map((w) => '<div>· ' + esc(typeof w === 'string' ? w : (w.message || w.reason || JSON.stringify(w))) + '</div>').join('') + '</div>'
        : '';
      const prepSkips = Array.isArray(v.prepChapters) && v.prepChapters.length
        ? '<details style="margin:4px 0"><summary class="muted" style="cursor:pointer">预处理跳过章节（' + v.prepChapters.length + ' 章）</summary>' +
          '<div class="muted" style="padding-left:10px">' + v.prepChapters.map((c) => {
            if (typeof c === 'string') return '<div>· ' + esc(c) + '</div>';
            return '<div>· ' + esc(c.title || c.chapterId || '?') + (c.reason ? '：' + esc(c.reason) : '') + '</div>';
          }).join('') + '</div></details>'
        : '';
      const authNote = v.needAuth ? '<div class="bad">凭据失效（401）：点「重新同步凭据」后再校验/提交</div>' : '';
      const vConn = (v.fetchFailed || []).length;
      const vMis = v.mismatchCount != null ? v.mismatchCount : Math.max(0, v.total - v.okCount - vConn);
      const elapsedSec = ((Date.now() - tVerify0) / 1000).toFixed(1);
      report.innerHTML = convNote + diag + warnList + prepSkips + authNote + '<div><b>校验：' + v.okCount + '/' + v.total + ' 章通过 · 内容不符 ' + vMis +
        (vConn ? ' · 连接失败 ' + vConn + (v.fetchRounds ? '（已重试 ' + v.fetchRounds + ' 轮）' : '') : '') +
        ' · 疑似未翻 ' + v.untranslated + ' 行 · 用时 ' + elapsedSec + 's</b>（' + esc(v.note) + '）</div>' + rows;
      applyBtn.disabled = !(v.okCount > 0);
      toast('校验完成：' + v.okCount + '/' + v.total + ' 章通过（' + elapsedSec + 's）');
    } catch (e) { report.textContent = '校验失败：' + e.message; applyBtn.disabled = true; }
    finally { verifyBtn.disabled = false; verifyBtn.textContent = '校验'; }
  });
  const submitImport = async () => {
    const limit = Math.max(0, Number(limitInput.value) || 0);
    try {
      const r = await post('/run', { bookKey, job: 'lg-import', options: { txtPath: state.txtPath, manifestPath: state.manifestPath, limit } });
      applyBtn.disabled = true;
      const progressBox = document.createElement('div');
      progressBox.style.cssText = 'margin-top:6px; border-top:1px dashed var(--line); padding-top:6px';
      progressBox.textContent = '已入队 lg-import #' + r.id + '，等待执行…';
      box.appendChild(progressBox);
      toast('已入队 lg-import（#' + r.id + '）');
      const timer = setInterval(async () => {
        if (!document.body.contains(progressBox)) { clearLgTimer(bookKey, 'import'); return; }
        try {
          const st = await api('/status');
          const item = (st.queue || []).find((x) => x.id === r.id);
          if (!item) { progressBox.textContent = '队列已滚动出最近 20 条；完整结果看「任务」页最近 run。'; clearLgTimer(bookKey, 'import'); return; }
          const p = item.progress || null;
          const head = 'lg-import #' + r.id + ' · ' + esc(zhStatus(item.state));
          if (item.state === 'queued') { progressBox.innerHTML = head + '（排队中）'; return; }
          let body = '';
          let needAuth = false;
          if (p) {
            if (p.phase === 'verify') body = esc(p.message || '校验中…');
            else if (p.phase === 'apply') body = esc(p.message || '提交中…') + (p.failed ? ' · 失败 ' + p.failed : '');
            else if (p.phase === 'done') body = esc(p.message || '完成');
            else if (p.phase === 'need-auth') { body = '<span class="bad">' + esc(p.message || '凭据失效') + '</span>'; needAuth = true; }
            else if (p.phase === 'error') body = '<span class="bad">' + esc(p.message || '失败') + '</span>';
          }
          let results = '';
          if ((item.state === 'done' || item.state === 'failed') && item.stats) {
            const s = item.stats;
            const list = (s.results || []).map((x) =>
              '<div>' + (x.status === 'uploaded' ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>') + ' ' +
              esc(x.title || x.chapterId) + (x.status === 'uploaded' ? '（' + x.count + ' 段）' : '：' + esc(x.error || '')) + '</div>').join('');
            const connCount = ((s.fetchFailed && s.fetchFailed.count) || 0) + ((s.uploadFetchFailed && s.uploadFetchFailed.count) || 0);
            const mismatch = s.mismatch != null ? s.mismatch : Math.max(0, (s.total - s.ok) - connCount);
            const connRows = [
              ...(((s.fetchFailed && s.fetchFailed.chapters) || [])),
              ...(((s.uploadFetchFailed && s.uploadFetchFailed.chapters) || [])),
            ].slice(0, 20).map((x) =>
              '<div><span class="warn">⚠</span> ' + esc(x.title || x.chapterId) + '：' + esc(x.reason || x.error || '') + '</div>').join('');
            results = '<div>上传 ' + s.uploaded + ' · 失败 ' + s.failed + ' · 断点跳过 ' + (s.skipped || 0) + ' · 内容不符 ' + mismatch + (connCount ? ' · 连接失败 ' + connCount : '') + ' · 疑似未翻 ' + s.untranslated + ' 行</div>' + connRows + list;
          }
          progressBox.innerHTML = '<div><b>' + head + '</b> ' + body + '</div>' + results;
          if (needAuth) {
            if (!progressBox.querySelector('[data-lg-resume]')) {
              const resumeBtn = document.createElement('button');
              resumeBtn.className = 'btn';
              resumeBtn.dataset.lgResume = '1';
              resumeBtn.textContent = '继续提交（跳过已完成章）';
              resumeBtn.addEventListener('click', () => { progressBox.remove(); submitImport(); });
              const syncBtn = document.createElement('button');
              syncBtn.className = 'btn ghost';
              syncBtn.textContent = '重新同步凭据';
              syncBtn.style.marginLeft = '6px';
              syncBtn.addEventListener('click', () => requestTokenSync({ btn: syncBtn, label: '重新同步凭据' }));
              progressBox.append(resumeBtn, syncBtn);
            }
          }
          if (item.state === 'done' || item.state === 'failed') {
            clearLgTimer(bookKey, 'import');
            if (!needAuth) refresh();
          }
        } catch (e) { progressBox.textContent = '进度查询失败：' + e.message; }
      }, 1000);
      registerLgTimer(bookKey, 'import', timer);
    } catch (e) { toast(e.message, true); applyBtn.disabled = false; }
  };
  applyBtn.addEventListener('click', () => { submitImport(); });
  readbackBtn.addEventListener('click', () => openLgReadbackPanel(card, bookKey, {
    txtPath: state.readbackTxtPath || state.txtPath,
    manifestPath: state.readbackManifestPath || state.manifestPath,
  }));
}

async function renderBookDetailContent(card, key) {
  const box = card.querySelector('.proj-detail');
  if (!box) return;
  box.textContent = '加载详情…';
  const [prog, rules, sessions, warnings, propRes, snapRes] = await Promise.all([
    api('/progress?book=' + encodeURIComponent(key)).catch(() => null),
    api('/rules?book=' + encodeURIComponent(key)).catch(() => null),
    api('/agent/sessions').catch(() => null),
    api('/warnings?book=' + encodeURIComponent(key) + '&limit=20').catch(() => null),
    api('/proposals?book=' + encodeURIComponent(key)).catch(() => null),
    api('/snapshots?book=' + encodeURIComponent(key)).catch(() => null),
  ]);
  const rows = (prog && prog.progress) || [];
  const byState = {};
  rows.forEach((p) => { byState[p.state] = (byState[p.state] || 0) + 1; });
  const ruleCount = ((rules && rules.rules) || []).filter((r) => (r.bookKey || '') === key).length;
  const sessList = ((sessions && sessions.sessions) || []).filter((x) => (x.bookKey || '') === key);
  const recent = (STATE.runs || []).filter((r) => r.bookKey === key).slice(0, 3)
    .map((r) => esc(zhJobKind(r.job) + '/' + zhStatus(r.state))).join('、') || '—';
  const warnSummary = (warnings && warnings.summary) || null;
  const warnRows = (warnings && warnings.warnings) || [];
  const warnLine = warnSummary && warnSummary.total > 0
    ? '<div>质检警告 ' + warnSummary.total + ' 条（' + Object.entries(warnSummary.counts).map(([c, n]) => esc(c) + ' ' + n).join(' / ') + '）'
      + (warnSummary.at ? ' · ' + fmtTime(warnSummary.at) : '') + '</div>'
    : '<div class="muted">质检警告：暂无（跑一次「派发任务 → 质检 check」后更新）</div>';

  const proposals = (propRes && propRes.proposals) || [];
  const snapshots = (snapRes && snapRes.snapshots) || [];

  box.innerHTML =
    '<div>进度：' + rows.length + ' 章' + (Object.keys(byState).length ? '（' + Object.keys(byState).map((s) => esc(zhStatus(s)) + ' ' + byState[s]).join(' / ') + '）' : '') + ' · 最近 run：' + recent + '</div>' +
    '<div>本项目规则覆盖 ' + ruleCount + ' 条 · 助手会话 ' + sessList.length + ' 个</div>' +
    warnLine +
    (warnRows.length ? '<table><tr><th>章节</th><th>行</th><th>码</th><th>细节</th></tr>' +
      warnRows.slice(0, 20).map((w) => '<tr><td>' + esc(w.chapterId) + '</td><td>' + w.lineNo + '</td><td>' + esc(w.code) + '</td><td class="muted">' + esc(w.detail || '') + '</td></tr>').join('') + '</table>' : '') +
    (sessList.length ? '<div style="margin-top:4px">' + sessList.slice(0, 5).map((x) => '<span class="sess-row" data-jumpsess="' + esc(x.id) + '" style="display:inline-block;padding:2px 8px">' + esc(String(x.title || x.id).slice(0, 20)) + '</span>').join(' ') + '</div>' : '') +
    '<div class="muted" style="margin-top:6px">进度明细（前 8）：</div>' +
    '<table><tr><th>章节</th><th>状态</th><th>glossaryUuid</th></tr>' +
    rows.slice(0, 8).map((p) => '<tr><td>' + esc(p.chapterKey) + '</td><td>' + esc(zhStatus(p.state)) + '</td><td class="muted">' + esc(p.glossaryUuid || '—') + '</td></tr>').join('') + '</table>' +
    (rows.length > 8 ? '<div class="muted">…其余 ' + (rows.length - 8) + ' 章略</div>' : '') +
    '<div class="proj-subbox" id="proj-proposals-' + esc(key) + '" data-proj-proposals>' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px"><b>术语提案</b> <span class="muted">（' + proposals.length + ' 条记录）</span>' +
      '<label class="muted"><input type="checkbox" data-hide-vdrop> 隐藏 verifyDrop 条目</label></div>' +
      '<div data-prop-list></div>' +
    '</div>' +
    '<div class="proj-subbox" id="proj-snapshots-' + esc(key) + '" data-proj-snapshots>' +
      '<div><b>术语快照</b> <span class="muted">（写回前自动留存，共 ' + snapshots.length + ' 个）</span></div>' +
      (snapshots.length
        ? '<table><tr><th>ID</th><th>时间</th><th>备注</th><th>操作</th></tr>' +
          snapshots.slice(0, 15).map((s) => '<tr><td>#' + s.id + '</td><td>' + esc(fmtTime(s.at)) + '</td><td class="muted">' + esc(s.note || '—') + '</td>' +
            '<td><button class="btn ghost" data-snap-restore="' + s.id + '">恢复快照</button></td></tr>').join('') + '</table>'
        : '<div class="muted">暂无快照。</div>') +
    '</div>';

  const propListEl = box.querySelector('[data-prop-list]');
  const hideVdropEl = box.querySelector('[data-hide-vdrop]');
  const paintProposals = () => {
    const hideDrop = !!(hideVdropEl && hideVdropEl.checked);
    if (!proposals.length) {
      propListEl.innerHTML = '<div class="muted">暂无术语提案。</div>';
      return;
    }
    propListEl.innerHTML = proposals.slice(0, 20).map((p) => {
      const entries = Array.isArray(p.entries) ? p.entries : [];
      const shown = hideDrop ? entries.filter((e) => !e.verifyDrop) : entries;
      const dropCount = entries.filter((e) => e.verifyDrop).length;
      const rowsHtml = shown.slice(0, 30).map((e) =>
        '<tr><td>' + esc(e.jp || e.src || '') + '</td><td>' + esc(e.zh || e.dst || '') + '</td>' +
        '<td class="muted">' + esc(e.info || e.note || '') + (e.verifyDrop ? ' <span class="ws-badge warn">verifyDrop</span>' : '') + '</td></tr>').join('');
      return '<div style="border:1px solid var(--line);background:var(--window);padding:5px 7px;margin:4px 0">' +
        '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
        '<b>提案 #' + p.id + '</b> <span class="ws-badge">' + esc(p.kind || 'glossary') + '</span>' +
        '<span class="ws-badge ' + (p.status === 'open' ? 'ok' : '') + '">' + esc(p.status === 'open' ? '待处理' : (p.status === 'applied' ? '已应用' : '已关闭')) + '</span>' +
        '<span class="muted">' + fmtTime(p.at) + (p.note ? ' · ' + esc(p.note) : '') + ' · 条目 ' + entries.length + (dropCount ? '（verifyDrop ' + dropCount + '）' : '') + '</span>' +
        '<span style="flex:1"></span>' +
        (p.status === 'open'
          ? '<button class="btn primary" data-prop-apply="' + p.id + '">应用提案</button> <button class="btn ghost" data-prop-close="' + p.id + '">关闭提案</button>'
          : '') +
        '</div>' +
        (shown.length
          ? '<table style="margin-top:4px"><tr><th>原文</th><th>译文</th><th>备注/标记</th></tr>' + rowsHtml + '</table>' +
            (shown.length > 30 ? '<div class="muted">…其余 ' + (shown.length - 30) + ' 条略</div>' : '')
          : '<div class="muted" style="margin-top:3px">（筛选后无显示条目）</div>') +
        '</div>';
    }).join('');
    propListEl.querySelectorAll('[data-prop-apply]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        const r = await post('/proposals/apply', { id: Number(btn.dataset.propApply), book: key });
        toast('已应用术语提案：新增/更新 ' + (r.applied || 0) + ' 条');
        await renderBookDetailContent(card, key);
        refresh();
      } catch (e) { btn.disabled = false; toast(e.message, true); }
    }));
    propListEl.querySelectorAll('[data-prop-close]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        btn.disabled = true;
        await post('/proposals/close', { id: Number(btn.dataset.propClose), status: 'closed' });
        toast('已关闭提案 #' + btn.dataset.propClose);
        await renderBookDetailContent(card, key);
        refresh();
      } catch (e) { btn.disabled = false; toast(e.message, true); }
    }));
  };
  if (hideVdropEl) hideVdropEl.addEventListener('change', paintProposals);
  paintProposals();

  box.querySelectorAll('[data-snap-restore]').forEach((btn) => btn.addEventListener('click', async () => {
    const sid = Number(btn.dataset.snapRestore);
    if (!confirm('确认恢复快照 #' + sid + '？这会覆盖站点上的当前术语表。')) return;
    try {
      btn.disabled = true;
      await post('/snapshots/restore', { book: key, snapshotId: sid });
      toast('已恢复快照 #' + sid);
      await renderBookDetailContent(card, key);
      refresh();
    } catch (e) { btn.disabled = false; toast(e.message, true); }
  }));

  box.querySelectorAll('[data-jumpsess]').forEach((el) => el.addEventListener('click', async () => {
    await setTab('agent');
    if (typeof agentSetSession === 'function') agentSetSession(el.dataset.jumpsess);
  }));
}

async function toggleProjectDetail(card) {
  const box = card.querySelector('.proj-detail');
  if (!box) return;
  const key = card.dataset.pk;
  if (box.style.display !== 'none') {
    clearLgTimer(key);
    box.style.display = 'none';
    box.dataset.panelMode = '';
    return;
  }
  box.style.display = 'block';
  box.dataset.panelMode = 'detail';
  await renderBookDetailContent(card, key);
}
