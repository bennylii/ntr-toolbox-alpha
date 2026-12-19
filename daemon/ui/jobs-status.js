// daemon/ui/jobs-status.js —— 任务派发/轮询/结构化展示 与 状态监控页
let JOBS_TIMER = null;
let STATUS_TIMER = null;

function statusStopPolling() {
  if (STATUS_TIMER) { clearInterval(STATUS_TIMER); STATUS_TIMER = null; }
}

function statusStartPolling() {
  statusStopPolling();
  const auto = $('status-autorefresh');
  if (auto && auto.checked) {
    STATUS_TIMER = setInterval(() => {
      if (TAB !== 'status' || !($('status-autorefresh') && $('status-autorefresh').checked)) {
        statusStopPolling();
        return;
      }
      refresh();
    }, 5000);
  }
}

function jobsStopPolling() {
  if (JOBS_TIMER) { clearInterval(JOBS_TIMER); JOBS_TIMER = null; }
}

function jobsStartPolling() {
  jobsStopPolling();
  JOBS_TIMER = setInterval(() => {
    if (TAB !== 'jobs') { jobsStopPolling(); return; }
    const hasActive = (STATE.queue || []).some((x) => x.state === 'running' || x.state === 'queued' || x.state === 'pending');
    if (hasActive) refresh();
  }, 3000);
}

function syncJobFormFields() {
  const kindEl = $('job-kind');
  if (!kindEl) return;
  const kind = kindEl.value;
  if ($('job-level-wrap')) $('job-level-wrap').style.display = kind === 'translate' ? '' : 'none';
  if ($('job-max-wrap')) $('job-max-wrap').style.display = kind === 'translate' ? '' : 'none';
  if ($('job-propose-wrap')) $('job-propose-wrap').style.display = kind === 'check' ? '' : 'none';
}

function fmtDurationMs(startedAt, finishedAt) {
  const a = Number(startedAt) || 0;
  const b = Number(finishedAt) || 0;
  if (!a || !b || b < a) return '—';
  const sec = Math.round((b - a) / 1000);
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + 'm' + (s ? s + 's' : '');
}

function fmtRunStats(stats) {
  if (!stats || typeof stats !== 'object') return '—';
  const parts = [];
  if (stats.uploaded != null) parts.push('上传 ' + stats.uploaded);
  if (stats.targets != null) parts.push('目标 ' + stats.targets);
  if (stats.skipped != null && stats.skipped > 0) parts.push('跳过 ' + stats.skipped);
  if (stats.failed != null && stats.failed > 0) parts.push('失败 ' + stats.failed);
  if (stats.ok != null && stats.total != null) parts.push('通过 ' + stats.ok + '/' + stats.total);
  if (stats.pairs != null) parts.push('句对 ' + stats.pairs);
  if (stats.warningsStored != null) parts.push('警告 ' + stats.warningsStored);
  if (stats.codes && typeof stats.codes === 'object') {
    const codeStr = Object.entries(stats.codes).filter(([, n]) => n > 0).map(([k, n]) => k + ':' + n).join(' ');
    if (codeStr) parts.push(codeStr);
  }
  if (stats.termsAdded != null) parts.push('新增术语 ' + stats.termsAdded);
  if (stats.proposalId) parts.push('提案 #' + stats.proposalId);
  if (stats.requests != null) parts.push('请求 ' + stats.requests);
  if (stats.untranslated != null && stats.untranslated > 0) parts.push('未翻 ' + stats.untranslated + ' 行');
  if (stats.error) parts.push('错误：' + String(stats.error).slice(0, 80));
  return parts.join(' · ') || '—';
}

let JOB_BOOK_SIG = '';
function renderJobs(status) {
  const bookSel = $('job-book');
  if (bookSel) {
    const prevBook = bookSel.value;
    // 项目很多时避免每次 refresh 重建上千个 <option>：列表不变则跳过 innerHTML。
    const books = STATE.books || [];
    const sig = books.map((b) => b.key + '\u0001' + (b.title || '')).join('\u0002');
    if (sig !== JOB_BOOK_SIG) {
      bookSel.innerHTML = books.map((b) =>
        '<option value="' + esc(b.key) + '">' + esc(b.title ? (String(b.title).slice(0, 28) + ' (' + b.key + ')') : b.key) + '</option>').join('');
      JOB_BOOK_SIG = sig;
    }
    if (prevBook && books.some((b) => b.key === prevBook)) {
      bookSel.value = prevBook;
    } else if (PROJECT && books.some((b) => b.key === PROJECT)) {
      bookSel.value = PROJECT;
    }
  }
  const runBtn = $('job-run');
  if (runBtn) {
    const empty = (STATE.books || []).length === 0;
    runBtn.disabled = empty;
    runBtn.title = empty ? '请先在「项目」页登记至少一本书' : '';
  }
  syncJobFormFields();

  const prog = (x) => {
    const p = x.progress;
    if (!p || !p.message) return '';
    const bad = p.phase === 'need-auth' || p.phase === 'error';
    return '<span class="' + (bad ? 'bad' : 'muted') + '">' + esc(String(p.message).slice(0, 120)) + '</span>';
  };

  const qRows = (status.queue || []).slice().reverse();
  $('queue').innerHTML = qRows.length
    ? '<table><tr><th>#</th><th>任务</th><th>项目</th><th>状态</th><th>进度 / 摘要</th></tr>' +
      qRows.map((x) => {
        const cls = x.state === 'done' ? 'ok' : (x.state === 'failed' ? 'bad' : '');
        const summaryBits = [prog(x), x.stats ? esc(fmtRunStats(x.stats)) : '', x.error ? '<span class="bad">' + esc(x.error) + '</span>' : ''].filter(Boolean);
        return '<tr><td>#' + esc(x.id) + '</td><td>' + esc(zhJobKind(x.job)) + '</td><td class="muted">' + esc(x.bookKey) + '</td>' +
          '<td><span class="ws-badge ' + cls + '">' + esc(zhStatus(x.state)) + '</span></td>' +
          '<td>' + (summaryBits.join(' · ') || '—') + '</td></tr>';
      }).join('') + '</table>'
    : '<span class="muted">空</span>';

  const runs = status.runs || [];
  $('runs').innerHTML = runs.length
    ? '<table><tr><th>ID</th><th>任务</th><th>项目</th><th>状态</th><th>耗时</th><th>摘要</th></tr>' +
      runs.map((r) => {
        const cls = r.state === 'done' ? 'ok' : (r.state === 'failed' ? 'bad' : '');
        return '<tr><td>#' + r.id + '</td><td>' + esc(zhJobKind(r.job)) + '</td><td class="muted">' + esc(r.bookKey) + '</td>' +
          '<td><span class="ws-badge ' + cls + '">' + esc(zhStatus(r.state)) + '</span></td>' +
          '<td class="muted">' + esc(fmtDurationMs(r.startedAt, r.finishedAt)) + '</td>' +
          '<td class="muted">' + esc(fmtRunStats(r.stats)) + '</td></tr>';
      }).join('') + '</table>'
    : '<span class="muted">暂无 run 记录</span>';
}

function renderStatus(status) {
  const m = (status.metrics || []).slice(-3).map((x) => 'RSS ' + x.rss.toFixed(1) + 'MB').join(' / ');
  const kv = (label, value) => '<tr><th style="width:180px">' + esc(label) + '</th><td>' + esc(value) + '</td></tr>';
  const poolRows = (name, s) => {
    if (!s) return kv(name, '未装配');
    const byW = Object.entries(s.byWorker || {});
    const cooling = byW.filter(([, w]) => (w.coolingMs || 0) > 0).length;
    let html = kv(name, (s.auto ? '并发自动（当前 ' + (s.maxInFlight == null ? '?' : s.maxInFlight) + '）' : '并发上限 ' + (s.maxInFlight == null ? '?' : s.maxInFlight)) +
      ' · 在途 ' + (s.inFlightNow || 0) +
      ' · 端点 ' + (s.workers || 0) + ' · 请求 ' + (s.requests || 0) + ' · 冷却 ' + cooling +
      ' · 传输重试 ' + (s.transportRetries || 0) +
      (s.maxObservedInFlight ? ' · 峰值 ' + s.maxObservedInFlight : '') +
      (s.lastError ? ' · 最近错误 ' + String(s.lastError).slice(0, 60) : ''));
    if (byW.length > 0) {
      const wText = byW.map(([id, w]) =>
        id + ': 请求 ' + (w.requests || 0) + ' / 失败 ' + (w.failures || 0) +
        ((w.coolingMs || 0) > 0 ? ' / 冷却 ' + Math.ceil(w.coolingMs / 1000) + 's' : '') +
        (w.lastAt ? ' / 最近 ' + new Date(w.lastAt).toLocaleTimeString() : '')
      ).join('；');
      html += kv(name + ' · 各端点', wText);
    }
    return html;
  };

  let pj = '';
  if (PROJECT) {
    const b = (STATE.books || []).find((x) => x.key === PROJECT) || {};
    const runs = (STATE.runs || []).filter((r) => r.bookKey === PROJECT).slice(0, 3)
      .map((r) => zhJobKind(r.job) + '/' + zhStatus(r.state)).join('、') || '—';
    pj = '<fieldset><legend>当前项目</legend><table>' +
      kv('项目', String(b.title || PROJECT).slice(0, 40) + '（' + PROJECT + '）') +
      kv('状态 / 已译', zhStatus(b.state || 'idle') + ' · ' + (b.progress || 0) + ' 章') +
      kv('待审校', ((b.reviews && b.reviews.pending) || 0) + ' 条') +
      kv('最近 run', runs) +
      '</table></fieldset>';
  }

  const ws = status.workspace;
  const wsHtml = ws
    ? '<fieldset><legend>GPT 工作区</legend><table>' +
      kv('运行状态', ws.running ? '运行中' : (ws.stopping ? '正在停止…' : '空闲')) +
      kv('队列统计', '待处理 ' + ((ws.stats && ws.stats.pending) || 0) +
        ' · 运行 ' + ((ws.stats && ws.stats.running) || 0) +
        ' · 失败 ' + ((ws.stats && ws.stats.failed) || 0) +
        ' · 完成 ' + ((ws.stats && ws.stats.done) || 0) +
        ' · 忽略 ' + ((ws.stats && ws.stats.ignored) || 0)) +
      kv('端点通道', (ws.lanes || []).map((l) => '端点 ' + (Number(l.index) + 1) + '：' + (l.running ? ('运行中 ' + (l.currentTask || '')) : '空闲')).join(' ｜ ') || '—') +
      '</table></fieldset>'
    : '';

  const rv = status.reviewSummary || {};
  const rvHtml = '<fieldset><legend>审校队列汇总</legend><table>' +
    kv('审校计数', '待审 ' + (rv.pending || 0) + ' · 已应用 ' + (rv.applied || 0) + ' · 已驳回 ' + (rv.rejected || 0) +
      ' · 失效 ' + (rv.stale || 0) + ' · 失败 ' + (rv.failed || 0) + ' · 总计 ' + (rv.total || 0)) +
    '</table></fieldset>';

  const px = status.proxy || {};
  const ls = status.lastSync || null;
  const netHtml = '<fieldset><legend>网络代理与站点同步</legend><table>' +
    kv('出网代理', px.enabled && px.url ? ('已启用：' + px.url + '（直连：' + (px.noProxy || '—') + (px.curlFallback !== false ? ' · curl 兜底开' : '') + '）') : '直连（代理未启用）') +
    kv('最近站点同步', ls ? (fmtTime(ls.at) + ' · ' + (ls.origin || '?') + ' · ' + (ls.ua || '?') + (ls.mode ? ' · ' + (ls.mode === 'auto' ? '自动' : '手动') : '')) : '从未同步') +
    '</table></fieldset>';

  const u = status.usage || {};
  $('status-box').innerHTML = pj +
    '<fieldset><legend>模型池</legend><table>' +
    poolRows('翻译端点', status.llm) +
    poolRows('Agent/术语端点', status.llmAgent) +
    '</table></fieldset>' +
    wsHtml + rvHtml + netHtml +
    '<fieldset><legend>用量与内存</legend><table>' +
    kv('用量', '请求 ' + (u.requests || 0) + ' · prompt ' + (u.promptTokens || 0) + ' · completion ' + (u.completionTokens || 0) + (u.rows ? ' · 轮次 ' + u.rows : '')) +
    kv('RSS 最近采样', m || '—') +
    '</table></fieldset>';
  if ($('status-updated-at')) $('status-updated-at').textContent = '更新于 ' + new Date().toLocaleTimeString();
}

function initJobsEvents() {
  if ($('status-refresh')) {
    $('status-refresh').addEventListener('click', async () => {
      await refresh();
      toast('状态已刷新');
    });
  }
  if ($('status-autorefresh')) {
    $('status-autorefresh').addEventListener('change', () => {
      if ($('status-autorefresh').checked && TAB === 'status') statusStartPolling();
      else statusStopPolling();
    });
  }
  $('job-kind').addEventListener('change', syncJobFormFields);
  $('job-run').addEventListener('click', async () => {
    try {
      const kind = $('job-kind').value;
      const body = { bookKey: $('job-book').value, job: kind };
      if (kind === 'translate') { body.level = $('job-level').value; body.options = { maxChapters: Number($('job-max').value) || 0 }; }
      if (kind === 'check') body.options = { propose: $('job-propose').checked };
      const r = await post('/run', body);
      toast('已入队 #' + r.id);
      refresh();
    } catch (e) { toast(e.message, true); }
  });
}
