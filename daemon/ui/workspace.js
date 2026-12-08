// daemon/ui/workspace.js —— GPT 工作区（双端点并行队列、拖拽排序、搜索、写回与运行锁）
let WS = null;
let WS_TIMER = null;
let WS_LOG_TASK = '';
let WS_QUEUE_SIG = '';
let WS_QUEUE_ALL = [];
let WS_QUEUE_ROWS = [];
let WS_DRAG_TASK = '';
let WS_SEARCH = '';
const WS_POOL_ID = '__pool__';
const WS_WORKER_SIGS = ['', ''];
const WS_SUBPOOL_DOM_SIGS = ['', ''];
const WS_SUBPOOL_BUSY = {};
const WS_LANE_LOG_UI = [
  { filter: 'all', view: 'stream', expanded: false },
  { filter: 'all', view: 'stream', expanded: false },
];
const wsLaneLogUi = (idx) => {
  if (!WS_LANE_LOG_UI[idx]) WS_LANE_LOG_UI[idx] = { filter: 'all', view: 'stream', expanded: false };
  return WS_LANE_LOG_UI[idx];
};
const WS_MODAL_UI = { filter: 'all', view: 'stream' };
const WS_LOG_OPEN_DETAILS = new Set();
const WS_LOG_OPEN_CHAPTERS = new Set();
const WS_LANE_SIGS = ['', ''];
let WS_LOG_MODAL_SIG = '';
let WS_LAST_MODAL_ITEMS = [];
const WS_MODAL_FULL_LOGS = new Map();
const WS_MODAL_FULL_PENDING = new Set();
const WS_PREVIEW = {
  open: false,
  task: '',
  bookKey: '',
  description: '',
  tab: 'site',
  filter: 'all',
  chapters: [],
  catalogTotal: 0,
  drafts: [],
  chapterId: '',
  volumeId: '',
  loadingChapters: false,
  loadingChapter: false,
  error: '',
  data: null,
  dryRun: null,
  dryRunning: false,
  dryError: '',
  editingLine: 0,
  submittingEdit: false,
  editDraft: null,
  draftSig: '',
  draftFetching: false,
  lastDraftFetchAt: 0,
  reqSeq: 0,
};

function wsLaneEls(laneIndex) {
  if (laneIndex === 0) {
    return {
      sel: $('ws-worker'),
      subpool: $('ws-subpool-0'),
      info: $('ws-worker-info'),
      start: $('ws-start-a'),
      pause: $('ws-pause-a'),
      stopAfter: $('ws-stop-after-a'),
      state: $('ws-lane-a-state'),
      current: $('ws-current-a'),
      key: 'a',
    };
  }
  if (laneIndex === 1) {
    return {
      sel: $('ws-worker2'),
      subpool: $('ws-subpool-1'),
      info: $('ws-worker2-info'),
      start: $('ws-start-b'),
      pause: $('ws-pause-b'),
      stopAfter: $('ws-stop-after-b'),
      state: $('ws-lane-b-state'),
      current: $('ws-current-b'),
      key: 'b',
    };
  }
  const row = $('ws-lanes-row');
  const fs = row ? row.querySelector('fieldset.ws-extra-lane[data-lane="' + laneIndex + '"]') : null;
  if (!fs) return null;
  return {
    sel: fs.querySelector('select[data-ws-lane-sel]'),
    subpool: fs.querySelector('.ws-subpool'),
    info: fs.querySelector('[data-ws-lane-info]'),
    start: fs.querySelector('[data-ws-extra-act="start"]'),
    pause: fs.querySelector('[data-ws-extra-act="pause"]'),
    stopAfter: fs.querySelector('[data-ws-extra-act="stop-after-book"]'),
    removeBtn: fs.querySelector('[data-ws-extra-act="remove-lane"]'),
    state: fs.querySelector('[data-ws-lane-state]'),
    current: fs.querySelector('[data-ws-lane-current]'),
    key: String.fromCharCode(97 + laneIndex),
  };
}

function syncExtraLaneFieldsets(s) {
  const row = $('ws-lanes-row');
  if (!row) return;
  const lanes = Array.isArray(s && s.lanes) ? s.lanes : [];
  Array.from(row.querySelectorAll('fieldset.ws-extra-lane')).forEach(function (el) {
    const idx = Number(el.dataset.lane);
    if (!Number.isInteger(idx) || idx < 2 || idx >= lanes.length) {
      el.remove();
      WS_WORKER_SIGS[idx] = '';
      WS_SUBPOOL_DOM_SIGS[idx] = '';
      WS_LANE_SIGS[idx] = '';
    }
  });
  for (let i = 2; i < lanes.length; i += 1) {
    if (row.querySelector('fieldset.ws-extra-lane[data-lane="' + i + '"]')) continue;
    const key = String.fromCharCode(97 + i);
    const fs = document.createElement('fieldset');
    fs.className = 'ws-extra-lane';
    fs.dataset.lane = String(i);
    fs.style.cssText = 'flex:1;min-width:340px;margin-bottom:0';
    fs.innerHTML = '<legend>端点 ' + (i + 1) + ' · 并行通道 ' +
      '<button type="button" class="btn ghost" style="min-height:18px;padding:0 5px;font-size:11px;margin-left:6px" data-ws-extra-act="remove-lane" data-lane="' + i + '">移除</button></legend>' +
      '<label>端点 <select data-ws-lane-sel="' + i + '" aria-label="端点 ' + (i + 1) + ' 端点"></select></label>' +
      '<div id="ws-subpool-' + i + '" class="ws-subpool" data-ws-subpool-lane="' + i + '" style="display:none"></div>' +
      '<div class="muted" data-ws-lane-info="' + i + '" style="margin:4px 0 6px"></div>' +
      '<div class="ws-actions">' +
        '<button type="button" class="btn primary" data-ws-extra-act="start" data-lane="' + i + '">开始端点 ' + (i + 1) + '</button>' +
        '<button type="button" class="btn" data-ws-extra-act="pause" data-lane="' + i + '">暂停端点 ' + (i + 1) + '</button>' +
        '<button type="button" class="btn" data-ws-extra-act="stop-after-book" data-lane="' + i + '" title="当前任务跑完后不再领取下一个，自动停下">跑完即停</button>' +
        '<span class="muted" data-ws-lane-state="' + i + '">未配置端点</span>' +
      '</div>' +
      '<div id="ws-current-' + key + '" data-ws-lane-current="' + i + '" data-ws-lane-idx="' + i + '"></div>';
    row.appendChild(fs);
  }
}

function wsStopPolling() {
  if (WS_TIMER) { clearInterval(WS_TIMER); WS_TIMER = null; }
}

function wsStartPolling() {
  wsStopPolling();
  wsRefresh();
  WS_TIMER = setInterval(function () {
    const page = $('tab-workspace');
    if (!page || !page.classList.contains('active')) { wsStopPolling(); return; }
    wsRefresh();
  }, 1500);
}

async function wsRefresh() {
  try {
    const data = await api('/workspace');
    WS = data;
    renderWorkspace(data);
  } catch (e) {
    const box = $('ws-run-state');
    if (box) box.textContent = '工作区不可用：' + e.message;
  }
}

function wsBar(p) {
  if (!p || (!p.total && !p.finished && !p.error)) return '<span class="ws-bar"><i style="width:0%"></i></span>—';
  const total = Number(p && p.total) || 0;
  const finished = Number(p && p.finished) || 0;
  const error = Number(p && p.error) || 0;
  const done = finished + error;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : 100;
  const label = total > 0 ? (done + '/' + total) : '100%';
  return '<span class="ws-bar"><i style="width:' + pct + '%"></i></span>' + label;
}

function wsProgressLine(p) {
  if (!p) return '';
  const parts = [];
  if (p.phase) parts.push(p.phase);
  if (p.chapterIndex || p.chaptersTotal) parts.push('章 ' + (Number(p.chapterIndex) || 0) + '/' + (Number(p.chaptersTotal) || 0));
  if (p.segmentIndex || p.segmentsTotal) parts.push('段 ' + (Number(p.segmentIndex) || 0) + '/' + (Number(p.segmentsTotal) || 0));
  if (p.requests) parts.push('请求 ' + p.requests);
  if (p.message) parts.push(p.message);
  return parts.join(' · ');
}

function wsLogItem(line) {
  if (line == null) return null;
  if (typeof line === 'string') return { at: 0, level: 'info', scope: 'run', msg: line, detail: '', ms: null };
  const msNum = Number(line.ms);
  return {
    at: Number(line.at) || 0,
    level: line.level || 'info',
    scope: line.scope || 'run',
    msg: String(line.msg == null ? '' : line.msg),
    detail: line.detail ? String(line.detail) : '',
    chapter: line.chapter,
    chapterIndex: line.chapterIndex,
    chapterTotal: line.chapterTotal,
    segmentIndex: line.segmentIndex,
    segmentsTotal: line.segmentsTotal,
    segments: line.segments,
    ms: Number.isFinite(msNum) && msNum >= 0 ? Math.round(msNum) : null,
  };
}

function wsFmtMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + 's';
}

function wsLogMatchesFilter(item, filter) {
  if (!item) return false;
  if (filter === 'chapter') {
    return item.scope === 'run' || item.scope === 'plan' || item.scope === 'chapter' ||
      item.scope === 'crawler' || item.scope === 'add' || item.scope === 'sync' ||
      item.scope === 'record' || item.level === 'error';
  }
  if (filter === 'warn') {
    return item.level === 'warn' || item.level === 'error' || item.scope === 'retry' || item.scope === 'post';
  }
  return true;
}

function wsKeyedLogs(rawLogs, containerKey) {
  const seen = new Map();
  const out = [];
  for (let i = 0; i < (rawLogs || []).length; i += 1) {
    const it = wsLogItem(rawLogs[i]);
    if (!it) continue;
    const base = it.at + '|' + it.scope + '|' + it.msg.slice(0, 48);
    const occ = (seen.get(base) || 0) + 1;
    seen.set(base, occ);
    it._key = containerKey + '|' + base + '#' + occ;
    out.push(it);
  }
  return out;
}

function wsRenderLogRow(item, detailKeys) {
  const hasDetail = !!item.detail;
  const isOpen = hasDetail && WS_LOG_OPEN_DETAILS.has(item._key);
  if (hasDetail && detailKeys) detailKeys.push(item._key);
  const time = item.at ? new Date(item.at).toLocaleTimeString() : '';
  const cls = item.level === 'error' ? ' error' : (item.level === 'warn' ? ' warn' : '');
  const scope = item.scope || 'run';
  const msStr = item.ms != null ? '<span class="ws-log-ms">' + esc(wsFmtMs(item.ms)) + '</span>' : '';
  const toggleHtml = hasDetail
    ? '<button type="button" class="ws-log-toggle" data-log-detail-key="' + esc(item._key) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '" title="' + (isOpen ? '收起详情' : '展开详情') + '">' + (isOpen ? '▾' : '▸') + '</button>'
    : '<span class="ws-log-spacer"></span>';
  const detailHtml = (hasDetail && isOpen)
    ? '<pre class="ws-log-detail">' + esc(item.detail) + '</pre>'
    : '';
  return '<div class="ws-log-row">' +
    '<div class="ws-log-line' + cls + (hasDetail ? ' has-detail' : '') + '">' +
      toggleHtml +
      '<div class="ws-log-main"><span class="t">' + esc(time) + '</span><span class="s">' + esc(scope) + '</span>' + esc(String(item.msg).slice(0, 500)) + msStr + '</div>' +
    '</div>' +
    detailHtml +
  '</div>';
}

function renderWsLogEntries(rawLogs, opts) {
  const o = opts || {};
  const containerKey = o.containerKey || 'ws';
  const filter = o.filter || 'all';
  const view = o.view || 'stream';
  const all = wsKeyedLogs(rawLogs, containerKey);
  const filtered = all.filter(function (it) { return wsLogMatchesFilter(it, filter); });
  const detailKeys = [];
  const chapterKeys = [];
  if (filtered.length === 0) {
    const emptyMsg = all.length === 0 ? (o.emptyText || '暂无日志') : '当前筛选下没有匹配的日志。';
    return { html: '<span class="ws-log-empty">' + esc(emptyMsg) + '</span>', totalCount: all.length, shownCount: 0, items: filtered, detailKeys, chapterKeys };
  }
  if (view === 'chapter') {
    const groups = [];
    const byId = new Map();
    let sawChapter = false;
    let runAttempt = 0;
    for (let i = 0; i < filtered.length; i += 1) {
      const it = filtered[i];
      const hasChap = (it.chapterIndex != null && it.chapterIndex !== '') || (it.chapter != null && it.chapter !== '');
      const isRunStart = !hasChap && (it.scope === 'plan' || (it.scope === 'run' && /开始运行|开始执行|启动/.test(it.msg || '')));
      if (isRunStart && sawChapter) {
        runAttempt += 1;
        sawChapter = false;
      }
      if (hasChap) sawChapter = true;
      const runPrefix = runAttempt > 0 ? ('r' + runAttempt + ':') : '';
      const gid = hasChap
        ? (runPrefix + 'ch:' + (it.chapterIndex || '') + ':' + (it.chapter || ''))
        : (sawChapter ? (runPrefix + 'tail') : (runPrefix + 'prep'));
      let grp = byId.get(gid);
      if (!grp) {
        const title = hasChap
          ? ((it.chapterIndex ? '第 ' + it.chapterIndex + (it.chapterTotal ? '/' + it.chapterTotal : '') + ' 章 · ' : '') + (it.chapter || '章节'))
          : (gid.endsWith('prep') ? (runAttempt > 0 ? '重试准备 #' + (runAttempt + 1) : '任务与准备') : '运行收尾');
        grp = { id: gid, title: title, items: [], warns: 0, errs: 0, chapterMs: null };
        byId.set(gid, grp);
        groups.push(grp);
      }
      grp.items.push(it);
      if (it.level === 'error') grp.errs += 1;
      else if (it.level === 'warn' || it.scope === 'retry' || it.scope === 'post') grp.warns += 1;
      if (it.scope === 'chapter' && it.ms != null) grp.chapterMs = it.ms;
    }
    const html = groups.map(function (grp) {
      const fullKey = containerKey + '|' + grp.id;
      chapterKeys.push(fullKey);
      const isOpen = WS_LOG_OPEN_CHAPTERS.has(fullKey);
      const cls = grp.errs > 0 ? ' has-err' : (grp.warns > 0 ? ' has-warn' : '');
      const meta = grp.items.length + ' 条' + (grp.chapterMs != null ? ' · ' + wsFmtMs(grp.chapterMs) : '');
      const badges = (grp.errs ? '<span class="ws-badge bad">错误 ' + grp.errs + '</span>' : '') +
        (grp.warns ? '<span class="ws-badge warn">告警 ' + grp.warns + '</span>' : '');
      const body = grp.items.map(function (it) { return wsRenderLogRow(it, detailKeys); }).join('');
      return '<details class="ws-log-group' + cls + '" data-log-chapter-key="' + esc(fullKey) + '"' + (isOpen ? ' open' : '') + '>' +
        '<summary><b>' + esc(grp.title) + '</b> <span class="muted">(' + esc(meta) + ')</span> ' + badges + '</summary>' +
        '<div class="ws-log-group-body">' + body + '</div>' +
      '</details>';
    }).join('');
    return { html, totalCount: all.length, shownCount: filtered.length, items: filtered, detailKeys, chapterKeys };
  }
  const html = filtered.map(function (it) { return wsRenderLogRow(it, detailKeys); }).join('');
  return { html, totalCount: all.length, shownCount: filtered.length, items: filtered, detailKeys, chapterKeys };
}

function wsOpenStateSig(prefix) {
  const d = [];
  WS_LOG_OPEN_DETAILS.forEach(function (k) { if (k.indexOf(prefix) === 0) d.push(k); });
  const c = [];
  WS_LOG_OPEN_CHAPTERS.forEach(function (k) { if (k.indexOf(prefix) === 0) c.push(k); });
  return d.length + '|' + c.length + '|' + d.join(',') + '|' + c.join(',');
}

function wsLink(row, text) {
  if (!row) return esc(text || '');
  if (row.url) return '<a href="' + esc(row.url) + '" target="_blank" rel="noopener noreferrer">' + esc(text || row.url) + '</a>';
  return esc(text || '');
}

function wsFmtTime(ms) {
  return ms ? new Date(Number(ms)).toLocaleString() : '—';
}

function renderWsLaneCard(s, laneIndex, opts) {
  const els = wsLaneEls(laneIndex);
  if (!els) return;
  const key = els.key;
  const lane = (s.lanes || [])[laneIndex] || null;
  const stateEl = els.state;
  if (stateEl) {
    let text = '空闲';
    if (!lane) text = '状态不可用';
    else if (!lane.configured) text = '未配置端点';
    else if (lane.stopping) text = '正在暂停…';
    else if (lane.stopAfterBook) text = '跑完即停：当前任务结束后不再领取';
    else if (lane.waitingLock) text = '运行中（等待书锁释放）';
    else if (lane.running) text = lane.currentTask ? '运行中' : '运行中（等待任务）';
    if (lane && lane.workerId === WS_POOL_ID) text += ' · 池轮转';
    else if (lane && lane.workerId) text += ' · ' + lane.workerId;
    stateEl.textContent = text;
  }
  const start = els.start;
  if (start) start.disabled = !lane || !lane.configured || !!lane.running || !!lane.stopping;
  const pause = els.pause;
  if (pause) pause.disabled = !lane || !lane.running;
  const stopAfter = els.stopAfter;
  if (stopAfter) {
    const active = !!(lane && lane.stopAfterBook);
    stopAfter.disabled = !lane || !lane.running;
    stopAfter.classList.toggle('primary', active);
    stopAfter.textContent = active ? '✓ 跑完即停（点此取消）' : '跑完即停';
  }
  if (els.removeBtn) els.removeBtn.disabled = !!(lane && (lane.running || lane.stopping));
  const box = els.current;
  if (!box) return;
  const waitLockHtml = (lane && lane.waitingLock)
    ? '<div class="ws-lock-wait"><span>正在等待外部书锁释放（释放后自动继续领取）</span><button type="button" class="btn ghost" data-ws-act="jump-locks">查看运行锁 ↓</button></div>'
    : '';
  const row = lane && lane.currentTask
    ? (s.queue || []).find(function (r) { return r.task === lane.currentTask; })
    : null;
  if (!row) {
    const emptySig = (lane && lane.running ? 'wait' : (lane && !lane.configured ? 'unconf' : 'empty')) + (lane && lane.waitingLock ? ':lock' : '');
    if (!opts?.force && WS_LANE_SIGS[laneIndex] === emptySig) return;
    WS_LANE_SIGS[laneIndex] = emptySig;
    if (lane && lane.running) box.innerHTML = '<div class="ws-current muted">' + (lane.waitingLock ? '正在等待外部书锁释放…' : '等待下一个任务…') + waitLockHtml + '</div>';
    else if (lane && !lane.configured) {
      box.innerHTML = '<div class="ws-current muted">端点 ' + (laneIndex + 1) + ' 未配置：请在上方选择端点或「⚡ 端点池自动轮转」。' + waitLockHtml + '</div>';
    } else box.innerHTML = waitLockHtml;
    return;
  }
  const ui = wsLaneLogUi(laneIndex);
  const p = row.progress || {};
  const rawLogs = (row.logs || []).slice(-120);
  const lastLog = rawLogs.length ? rawLogs[rawLogs.length - 1] : null;
  const lastSig = lastLog ? ((lastLog.at || '') + ':' + (lastLog.msg || '')) : '';
  const containerKey = 'lane-' + key + ':' + row.task;
  const reqNum = Number(lane.requests) || Number(p.requests) || 0;
  const sig = [
    row.task, row.state, wsProgressLine(p), p.finished || 0, p.total || 0, p.error || 0,
    reqNum, row.currentChapter || '', rawLogs.length, lastSig, (lane && lane.waitingLock ? '1' : '0'),
    ui.filter, ui.view, ui.expanded ? '1' : '0', wsOpenStateSig(containerKey + '|'),
  ].join('|');
  if (!opts?.force && sig === WS_LANE_SIGS[laneIndex]) return;
  WS_LANE_SIGS[laneIndex] = sig;

  const logId = 'ws-current-logs-' + key;
  const oldLog = $(logId);
  const hadOld = !!oldLog;
  const stick = oldLog ? (oldLog.scrollTop + oldLog.clientHeight >= oldLog.scrollHeight - 24) : true;
  const keepScroll = oldLog ? oldLog.scrollTop : 0;
  const rendered = renderWsLogEntries(rawLogs, { containerKey, filter: ui.filter, view: ui.view, emptyText: '等待日志输出…' });
  const optSel = function (val, cur, text) {
    return '<option value="' + val + '"' + (val === cur ? ' selected' : '') + '>' + text + '</option>';
  };
  const logBar = '<div class="ws-lane-log-bar">' +
    '<select data-ws-lane-act="filter" data-lane="' + laneIndex + '" aria-label="端点日志筛选">' +
      optSel('all', ui.filter, '全部') + optSel('chapter', ui.filter, '章节') + optSel('warn', ui.filter, '告警/错') +
    '</select>' +
    '<select data-ws-lane-act="view" data-lane="' + laneIndex + '" aria-label="端点日志视图">' +
      optSel('stream', ui.view, '实时流') + optSel('chapter', ui.view, '按章折叠') +
    '</select>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="btn ghost" data-ws-lane-act="toggle-expand" data-lane="' + laneIndex + '">' + (ui.expanded ? '收起' : '展开') + '</button>' +
    '<button type="button" class="btn ghost" data-ws-act="logs" data-task="' + esc(row.task) + '">浮层查看 ↗</button>' +
    '<button type="button" class="btn ghost" data-ws-act="preview" data-task="' + esc(row.task) + '">译文预览</button>' +
  '</div>';

  box.innerHTML = '<div class="ws-current">' +
    '<div><b>' + wsLink(row, row.description || row.task) + '</b> <span class="ws-badge">' + esc(zhStatus(row.state)) + ' (' + esc(row.state) + ')</span></div>' +
    '<div class="ws-task">' + wsLink(row, row.task) + '</div>' +
    '<div style="margin-top:2px">' + wsBar(p) + ' · ' + esc(wsProgressLine(p)) + ' · 请求 ' + reqNum + '</div>' +
    (row.currentChapter ? '<div class="muted">当前章：' + esc(row.currentChapter) + '</div>' : '') +
    waitLockHtml +
    logBar +
    '<div class="ws-logs' + (ui.expanded ? ' expanded' : '') + '" id="' + logId + '">' + rendered.html + '</div>' +
    '</div>';
  const el = $(logId);
  if (el) {
    if (stick || !hadOld) el.scrollTop = el.scrollHeight;
    else el.scrollTop = keepScroll;
  }
}

function renderWsJobLog(s, opts) {
  const modal = $('ws-log-modal');
  const box = $('ws-job-log');
  if (!box) return;
  if (!WS_LOG_TASK) {
    WS_LOG_MODAL_SIG = '';
    WS_LAST_MODAL_ITEMS = [];
    if (modal) modal.classList.remove('open');
    box.innerHTML = '';
    return;
  }
  const row = (s && s.queue || []).find(function (r) { return r.task === WS_LOG_TASK; });
  if (!row) {
    WS_LOG_TASK = '';
    WS_LOG_MODAL_SIG = '';
    WS_LAST_MODAL_ITEMS = [];
    if (modal) modal.classList.remove('open');
    box.innerHTML = '';
    return;
  }
  if (modal) modal.classList.add('open');
  const p = row.progress || row.siteProgress || {};
  const rowLogs = row.logs || [];
  const totalLogsCount = row.logCount != null ? Number(row.logCount) : rowLogs.length;
  const cachedFull = WS_MODAL_FULL_LOGS.get(row.task);
  // 用「末条日志签名」判断缓存是否过期（日志满 1000 条后 logCount 不再变化，不能按条数比）；
  // 过期期间用 row.logs（最近 120 条）拼在缓存尾部，全量重拉最多每 3 秒一次
  const logSigOf = function (x) { return x ? ((x.at || '') + ':' + (x.msg || '')) : ''; };
  const tailSig = logSigOf(rowLogs[rowLogs.length - 1]);
  const cachedSig = cachedFull && cachedFull.logs ? logSigOf(cachedFull.logs[cachedFull.logs.length - 1]) : '';
  const cacheStale = !cachedFull || cachedSig !== tailSig;
  if (totalLogsCount > rowLogs.length && cacheStale && !WS_MODAL_FULL_PENDING.has(row.task)
    && (!cachedFull || Date.now() - (cachedFull.fetchedAt || 0) > 3000)) {
    WS_MODAL_FULL_PENDING.add(row.task);
    api('/workspace/logs?task=' + encodeURIComponent(row.task)).then(function (r) {
      WS_MODAL_FULL_PENDING.delete(row.task);
      if (r && Array.isArray(r.logs)) {
        WS_MODAL_FULL_LOGS.set(row.task, { logCount: Number(r.logCount) || r.logs.length, logs: r.logs, fetchedAt: Date.now() });
        // 只留最近看过的 3 个任务，避免长期开着控制台时缓存无限增长
        while (WS_MODAL_FULL_LOGS.size > 3) WS_MODAL_FULL_LOGS.delete(WS_MODAL_FULL_LOGS.keys().next().value);
        if (WS_LOG_TASK === row.task && WS) renderWsJobLog(WS, { force: true });
      }
    }).catch(function () { WS_MODAL_FULL_PENDING.delete(row.task); });
  }
  let rawLogs = rowLogs;
  if (cachedFull && Array.isArray(cachedFull.logs) && cachedFull.logs.length >= rowLogs.length) {
    rawLogs = cachedFull.logs;
    if (cacheStale) {
      let at = -1;
      for (let i = rowLogs.length - 1; i >= 0; i -= 1) { if (logSigOf(rowLogs[i]) === cachedSig) { at = i; break; } }
      rawLogs = cachedFull.logs.concat(at >= 0 ? rowLogs.slice(at + 1) : rowLogs).slice(-1000);
    }
  }
  const lastLog = rawLogs.length ? rawLogs[rawLogs.length - 1] : null;
  const lastSig = lastLog ? ((lastLog.at || '') + ':' + (lastLog.msg || '')) : '';
  const containerKey = 'modal:' + row.task;
  const sig = [
    row.task, row.state, wsProgressLine(p), p.finished || 0, p.total || 0, p.error || 0,
    rawLogs.length, lastSig, WS_MODAL_UI.filter, WS_MODAL_UI.view, wsOpenStateSig(containerKey + '|'),
  ].join('|');
  if (!opts?.force && sig === WS_LOG_MODAL_SIG) return;
  const wasOpenSig = !!WS_LOG_MODAL_SIG;
  WS_LOG_MODAL_SIG = sig;

  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  const keepScroll = box.scrollTop;
  const titleEl = $('ws-log-modal-title');
  if (titleEl) titleEl.textContent = '任务日志 · ' + (row.description || row.task);
  const metaEl = $('ws-log-modal-meta');
  if (metaEl) {
    metaEl.innerHTML = '<div><b>' + wsLink(row, row.description || row.task) + '</b> <span class="ws-badge">' + esc(zhStatus(row.state)) + ' (' + esc(row.state) + ')</span></div>' +
      '<div class="ws-task">' + wsLink(row, row.task) + '</div>' +
      '<div class="muted" style="margin-top:2px">' + wsBar(p) + ' · ' + esc(wsProgressLine(p) || '—') + (row.error ? ' · <span class="bad">' + esc(row.error) + '</span>' : '') + '</div>';
  }
  const fSel = $('ws-log-filter');
  if (fSel && document.activeElement !== fSel) fSel.value = WS_MODAL_UI.filter;
  const vSel = $('ws-log-view');
  if (vSel && document.activeElement !== vSel) vSel.value = WS_MODAL_UI.view;
  const rendered = renderWsLogEntries(rawLogs, {
    containerKey, filter: WS_MODAL_UI.filter, view: WS_MODAL_UI.view, emptyText: '暂无日志',
  });
  WS_LAST_MODAL_ITEMS = rendered.items;
  const cnt = $('ws-log-count');
  if (cnt) {
    cnt.textContent = '显示 ' + rendered.shownCount + ' / 共 ' + rendered.totalCount + ' 条' +
      (rendered.totalCount >= 1000 ? '（保留最近 1000 条）' : '');
  }
  box.innerHTML = rendered.html;
  if (opts?.resetScroll || !wasOpenSig || atBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = keepScroll;
}

const wsFilterMatch = (row, filter) => {
  const st = String(row.state || '');
  if (filter === 'active') return st === 'pending' || st === 'running' || st === 'failed';
  if (filter === 'pending') return st === 'pending' || st === 'running';
  if (filter === 'failed') return st === 'failed';
  if (filter === 'done') return st === 'done';
  if (filter === 'ignored') return st === 'ignored';
  if (filter === 'daemon') return row.origin === 'daemon';
  return true;
};

const wsSearchMatch = (row, search) => {
  if (!search) return true;
  const q = search.toLowerCase();
  return [row.task, row.description, row.bookKey, row.currentChapter]
    .some((x) => String(x || '').toLowerCase().includes(q));
};

function wsQueueSignature(rows, filter, search) {
  let sig = filter + '|' + (search || '') + '|' + rows.length + '|';
  for (const r of rows) {
    const p = r.progress || r.siteProgress || {};
    sig += r.task + ':' + r.state + ':' + (r.origin || '') + ':' + (r.sortOrder || 0) +
      ':' + (p.phase || '') + ':' + (p.chapterIndex || 0) + ':' + (p.segmentIndex || 0) +
      ':' + (p.finished || 0) + '/' + (p.total || 0) + '/' + (p.error || 0) +
      ':' + (p.message || '') + ':' + (r.error || '') + ':' + (r.currentChapter || '') + '|';
  }
  return sig;
}

function renderWsQueue(s) {
  const box = $('ws-queue');
  if (!box) return;
  const all = s.queue || [];
  WS_QUEUE_ALL = all;
  const filter = ($('ws-queue-filter') && $('ws-queue-filter').value) || 'active';
  const search = ($('ws-search') && $('ws-search').value || WS_SEARCH || '').trim();
  WS_SEARCH = search;
  const rows = all.filter(function (row) { return wsFilterMatch(row, filter) && wsSearchMatch(row, search); });
  WS_QUEUE_ROWS = rows;
  const info = $('ws-queue-info');
  if (info) info.textContent = '共 ' + rows.length + ' 条（全量 ' + all.length + '）';
  if (rows.length === 0) {
    WS_QUEUE_SIG = '';
    box.innerHTML = '<span class="muted">' + (all.length ? '当前筛选下没有任务。' : '队列为空：等站点快照自动导入、在下方新建 daemon 原生任务，或从 n.novelia.cc 的 NTR ToolBox 加入。') + '</span>';
    return;
  }
  const sig = wsQueueSignature(rows, filter, search);
  if (sig === WS_QUEUE_SIG) return;
  WS_QUEUE_SIG = sig;
  const wrap = box.parentElement;
  const keepTop = wrap && wrap.scrollTop ? wrap.scrollTop : 0;
  const body = rows.map(function (row) {
    const running = row.state === 'running';
    const p = row.progress || row.siteProgress || {};
    const tags = [row.origin === 'daemon' ? 'daemon 原生' : '站点', row.kind, row.level, row.volumeId ? '卷 ' + row.volumeId : '', row.kind === 'web' ? '区间 [' + row.startIndex + ',' + row.endIndex + ')' : '', row.fromRecord ? '站点记录' : ''].filter(Boolean).join(' · ');
    let actions = '<button class="btn ghost" title="上移一行" data-ws-act="move-up" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>↑</button>' +
      '<button class="btn ghost" title="下移一行" data-ws-act="move-down" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>↓</button>' +
      '<button class="btn ghost" title="移到队首" data-ws-act="move-top" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>置顶</button>' +
      '<button class="btn ghost" title="移到队尾" data-ws-act="move-bottom" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>置底</button>';
    if (row.state === 'failed' || row.state === 'ignored' || row.state === 'done') {
      actions += '<button class="btn" title="Ctrl/Cmd + 点击 = 置顶重试" data-ws-act="retry" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>重试</button>';
    }
    if (row.kind === 'web' || row.kind === 'wenku') {
      actions += '<button class="btn ghost" data-ws-act="preview" data-task="' + esc(row.task) + '">预览</button>';
    }
    actions += '<button class="btn ghost" data-ws-act="logs" data-task="' + esc(row.task) + '">日志</button>' +
      '<button class="btn danger" data-ws-act="delete" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>删除</button>';
    const stateCls = row.state === 'done' ? ' ok' : (row.state === 'failed' ? ' bad' : '');
    const stateLabel = zhStatus(row.state) === row.state ? row.state : (zhStatus(row.state) + ' (' + row.state + ')');
    const handle = running
      ? '<span class="ws-drag" style="cursor:not-allowed" title="运行中不能调整顺序">≡</span>'
      : '<span class="ws-drag" draggable="true" data-ws-drag="' + esc(row.task) + '" title="拖动排序">≡</span>';
    return '<tr data-ws-task="' + esc(row.task) + '">' +
      '<td style="width:22px">' + handle + '</td>' +
      '<td style="width:116px"><span class="ws-badge' + stateCls + '">' + esc(stateLabel) + '</span></td>' +
      '<td><div><b>' + wsLink(row, row.description || row.task) + '</b></div><div class="ws-task">' + wsLink(row, row.task) + '</div><div class="muted">' + esc(tags) + '</div></td>' +
      '<td style="width:230px">' + wsBar(p) + '<div class="muted">' + esc(wsProgressLine(p)) + '</div>' +
      (row.currentChapter ? '<div class="muted">当前章：' + esc(row.currentChapter) + '</div>' : '') +
      (row.error ? '<div class="bad">' + esc(row.error) + '</div>' : '') + '</td>' +
      '<td class="ws-act-cell" style="width:230px"><div class="ws-actions">' + actions + '</div></td></tr>';
  }).join('');
  box.innerHTML = '<table><thead><tr><th style="width:22px"></th><th style="width:116px">状态</th><th>任务</th><th style="width:230px">进度</th><th style="width:230px">操作</th></tr></thead><tbody>' + body + '</tbody></table>';
  if (wrap && keepTop) wrap.scrollTop = keepTop;
}

async function wsDropReorder(dragTask, targetTask, after) {
  const all = (WS_QUEUE_ALL || []).map(function (r) { return r.task; });
  const from = all.indexOf(dragTask);
  if (from < 0 || dragTask === targetTask) return;
  all.splice(from, 1);
  let to = all.indexOf(targetTask);
  if (to < 0) return;
  if (after) to += 1;
  all.splice(to, 0, dragTask);
  try {
    const r = await post('/workspace/control', { action: 'reorder', tasks: all });
    if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
    toast('顺序已更新并写回站点');
  } catch (e) { toast(e.message, true); }
}

function renderWsMirror(s) {
  const info = $('ws-mirror-info');
  const box = $('ws-mirror');
  const age = $('ws-mirror-age');
  const snap = s.snapshot;
  if (age) age.textContent = snap ? ' · 最近推送 ' + fmtTime(snap.at) : ' · 尚未收到';
  if (!info || !box) return;
  if (!snap) {
    info.textContent = '还没有收到站点快照：打开 n.novelia.cc 页面并保持油猴「Daemon 连接 → 自动同步」开启，或点上方「手动同步工作区」。';
    box.innerHTML = '';
    return;
  }
  const li = s.lastImport || {};
  const bits = [
    '快照 ' + fmtTime(snap.at),
    snap.origin || '?',
    snap.page || '',
    'workers ' + (snap.workersCount || 0),
    '站点记录/已完成 ' + (snap.uncompletedCount || 0) + '（快照 ' + (snap.records || 0) + '）',
    snap.truncated ? '已截断（仅前 500 条）' : '',
    snap.readable ? '' : '不可读（只更新镜像，不做导入/墓碑）',
    li.at ? '上次导入：新增 ' + (li.imported || 0) + ' / 更新 ' + (li.updated || 0) + ' / 复活 ' + (li.revived || 0) + ' / 站点已完成 ' + (li.finished || 0) + ' / 墓碑 ' + (li.tombstoned || 0) + ' / 不可执行 ' + (li.unsupported || 0) + ' / 原生保留 ' + (li.nativeSkipped || 0) : '',
    li.originSkipped ? '本次快照 origin 不可信（模式标记已保留，等可信站点页面推送）' : '',
  ].filter(Boolean);
  const modeBits = [];
  if (li.additive) modeBits.push('补抓导入：新增 ' + (li.imported || 0) + ' / 记录新增 ' + (li.records || 0) + ' / 跳过已有 ' + (li.skippedExisting || 0) + ' / 不可执行 ' + (li.unsupported || 0));
  if (li.doneSync) modeBits.push('完成同步：站点已完成→done ' + (li.doneMarked || 0) + ' / 完成写回 ' + (li.completeResent || 0) + ' / 跳过已有 ' + (li.skippedExisting || 0));
  if (modeBits.length && li.at) bits[bits.length ? bits.length - 1 : 0] = modeBits.join(' · ') + ' · 快照时间 ' + fmtTime(li.at);
  else if (modeBits.length) bits.push(modeBits.join(' · '));
  info.textContent = bits.join(' · ');
  const jobs = s.siteJobs || [];
  if (jobs.length === 0) { box.innerHTML = '<span class="muted">站点队列为空。</span>'; return; }
  const shown = jobs.slice(0, 200);
  const body = shown.map(function (job) {
    const p = job.progress || {};
    let status = '';
    if (!job.supported) status = '<span class="ws-badge bad">不可执行</span>' + esc(job.reason || '');
    else if (job.daemonState) status = '<span class="ws-badge ok">daemon ' + esc(zhStatus(job.daemonState)) + '</span>';
    else if (job.finished) status = '<span class="ws-badge">站点已完成</span>';
    else status = '<span class="ws-badge">未导入</span>';
    return '<tr><td><div class="ws-task">' + wsLink(job, job.task) + '</div><div class="muted">' + wsLink(job, job.description || '') + '</div></td>' +
      '<td>' + wsBar(p) + '<div class="muted">' + esc(wsProgressLine(p)) + '</div></td>' +
      '<td>' + (job.finishAt ? fmtTime(job.finishAt) : '—') + '</td>' +
      '<td>' + status + (job.bookKey ? '<div class="muted">' + esc(job.bookKey) + '</div>' : '') + '</td></tr>';
  }).join('');
  box.innerHTML = '<table><tr><th>任务</th><th style="width:160px">站点进度</th><th style="width:140px">完成时间</th><th style="width:200px">导入状态</th></tr>' + body + '</table>' +
    (jobs.length > shown.length ? '<div class="muted" style="margin-top:4px">只显示前 ' + shown.length + ' 条（共 ' + jobs.length + '）。</div>' : '');
  const recs = s.siteRecords || [];
  if (recs.length > 0) {
    box.innerHTML += '<div class="muted" style="margin-top:8px">站点完成记录（uncompletedJobs，共 ' + recs.length + '）：</div>' +
      '<table><tr><th>任务</th><th style="width:160px">进度</th><th style="width:140px">完成时间</th></tr>' +
      recs.slice(0, 200).map(function (rec) {
        return '<tr><td><div class="ws-task">' + wsLink(rec, rec.task) + '</div><div class="muted">' + wsLink(rec, rec.description || '') + '</div></td>' +
          '<td>' + wsBar(rec.progress || {}) + '</td>' +
          '<td>' + (rec.finishAt ? fmtTime(rec.finishAt) : '—') + '</td></tr>';
      }).join('') + '</table>';
  }
}

function renderWsWorker(s, laneIndex) {
  const els = wsLaneEls(laneIndex);
  if (!els || !els.sel) return;
  const el = els.sel;
  const pool = (s.pool || []).filter(function (w) { return !w.off; });
  const sel = s.selection || {};
  const cfg = s.config || {};
  const lanesCfg = Array.isArray(cfg.lanes) ? cfg.lanes : [{ workerId: cfg.workerId || '' }, { workerId: cfg.secondaryWorkerId || '' }];
  const laneCfg = lanesCfg[laneIndex] || { workerId: '' };
  const override = laneCfg.workerId || '';
  const selectedIds = Array.isArray(laneCfg.workerIds) ? laneCfg.workerIds : [];
  // 排除被其他通道固定的单端点（'__pool__' 允许多通道共用）
  const takenFixed = new Set();
  lanesCfg.forEach(function (lc, idx) {
    if (idx === laneIndex) return;
    const raw = (lc && lc.workerId) || '';
    const eff = idx === 0 ? (raw === WS_POOL_ID ? '' : (raw || sel.translate || '')) : (raw === WS_POOL_ID ? '' : raw);
    if (eff) takenFixed.add(eff);
  });
  const options = pool.filter(function (w) { return !takenFixed.has(w.id); });
  const emptyLabel = laneIndex === 0
    ? '跟随翻译设置（当前：' + (sel.translate || '无') + '）'
    : (laneIndex === 1 && lanesCfg.length === 2 ? '未配置端点（只跑端点 1）' : '未配置端点');
  const poolSig = pool.map(function (w) { return w.id + ':' + (w.model || ''); }).join(',');
  const sig = laneIndex + '|' + emptyLabel + '|' + options.map(function (w) { return w.id + ':' + (w.model || ''); }).join(',') + '|' + override + '|' + pool.length;
  if (sig !== WS_WORKER_SIGS[laneIndex]) {
    WS_WORKER_SIGS[laneIndex] = sig;
    el.innerHTML = '';
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = emptyLabel;
    el.appendChild(empty);
    if (pool.length > 0) {
      const po = document.createElement('option');
      po.value = WS_POOL_ID;
      po.textContent = '⚡ 端点池自动轮转（429 秒切备用）';
      el.appendChild(po);
    }
    options.forEach(function (w) {
      const o = document.createElement('option');
      o.value = w.id;
      o.textContent = w.model ? w.id + '（' + w.model + '）' : w.id;
      el.appendChild(o);
    });
    const valid = override === WS_POOL_ID ? pool.length > 0 : options.some(function (w) { return w.id === override; });
    el.value = (override && valid) ? override : '';
  }
  el.disabled = pool.length === 0;

  if (els.subpool) {
    const showSub = override === WS_POOL_ID && pool.length > 0;
    els.subpool.style.display = showSub ? 'block' : 'none';
    if (showSub) {
      const domSig = laneIndex + '|' + poolSig;
      if (domSig !== WS_SUBPOOL_DOM_SIGS[laneIndex]) {
        WS_SUBPOOL_DOM_SIGS[laneIndex] = domSig;
        const boxes = pool.map(function (w) {
          const title = w.model ? (w.id + ' (' + w.model + ')') : w.id;
          return '<label><input type="checkbox" value="' + esc(w.id) + '"><span>' + esc(title) + '</span></label>';
        }).join('');
        els.subpool.innerHTML = '<div class="muted">轮转子池（全不勾 = 全部启用端点）：</div><div class="ws-subpool-items">' + boxes + '</div>';
      }
      if (!WS_SUBPOOL_BUSY[laneIndex]) {
        const selSet = new Set(selectedIds);
        els.subpool.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
          cb.checked = selSet.has(cb.value);
        });
      }
    } else {
      WS_SUBPOOL_DOM_SIGS[laneIndex] = '';
      if (els.subpool.innerHTML) els.subpool.innerHTML = '';
    }
  }

  const info = els.info;
  if (info) {
    const bits = [];
    if (override === WS_POOL_ID) {
      bits.push(selectedIds.length > 0
        ? ('池轮转（子池 ' + selectedIds.length + ' 个端点：' + selectedIds.join(', ') + '）')
        : ('池轮转（全部 ' + pool.length + ' 个启用端点，429 自动秒切）'));
    } else if (laneIndex === 0) {
      bits.push(override
        ? '当前覆盖：' + override + '（仅工作区队列；下一个任务生效）'
        : '默认跟随「翻译设置」的端点' + (sel.translate ? '（当前：' + sel.translate + '）' : '') + '；只影响工作区队列。');
    } else if (override) {
      bits.push('端点 ' + (laneIndex + 1) + '：' + override + '（独立任务流，任务内串行）');
    } else {
      bits.push('未配置端点：当前通道待命。');
    }
    const configuredLanes = lanesCfg.filter(function (lc, idx) { return idx === 0 || Boolean(lc && lc.workerId); }).length;
    if (configuredLanes > 1 && s.llm && Number(s.llm.maxInFlight) > 0 && Number(s.llm.maxInFlight) < configuredLanes) {
      bits.push('全局并发上限 ' + s.llm.maxInFlight + ' < ' + configuredLanes + ' 条通道，会被串行。');
    }
    info.textContent = bits.join(' ');
  }
}

function renderWsLocks(s) {
  const box = $('ws-locks');
  if (!box) return;
  const locks = Array.isArray(s.locks) ? s.locks : [];
  const info = $('ws-locks-info');
  if (info) {
    info.textContent = locks.length ? ('当前 ' + locks.length + ' 个书锁') : '当前没有书锁';
    info.classList.toggle('warn', locks.length > 0);
  }
  if (locks.length === 0) {
    box.innerHTML = '<span class="muted">没有运行中的书锁。</span>';
    return;
  }
  const body = locks.map(function (lock) {
    const alive = lock.alive === true ? '进程存活' : (lock.alive === false ? '进程已退出' : '无 PID');
    const tags = [alive, lock.stale ? '超过 TTL' : '', lock.current ? '本进程运行中' : ''].filter(Boolean).join(' · ');
    const actions = '<button class="btn ghost" data-ws-act="clear-lock" data-task="' + esc(lock.bookKey) + '">清理</button>' +
      (lock.alive === true && !lock.current
        ? '<button class="btn danger" data-ws-act="clear-lock" data-force="1" data-task="' + esc(lock.bookKey) + '" title="持有进程仍存活，确认卡死再强制清理">强制</button>'
        : '');
    return '<tr><td>' + esc(lock.bookKey) + '</td><td class="muted">' + esc(lock.holder) + '</td><td>' + Math.round((Number(lock.ageMs) || 0) / 1000) + 's</td><td>' + esc(tags) + '</td><td class="ws-act-cell"><div class="ws-actions">' + actions + '</div></td></tr>';
  }).join('');
  box.innerHTML = '<table><tr><th>书</th><th>holder</th><th style="width:80px">持锁</th><th style="width:180px">状态</th><th style="width:130px">操作</th></tr>' + body + '</table>';
}

function renderWsAuthLink(s) {
  const el = $('ws-auth-link');
  if (!el) return;
  const a = s && s.auth;
  if (!a) { el.textContent = '账号续期：未装配'; return; }
  el.textContent = a.configured
    ? ('账号续期：已配置（' + (a.username || '未填用户名') + ' · ' + (a.tokenSet ? 'token 有效至 ' + wsFmtTime(a.tokenExp) : '无 token') + '）→')
    : '账号续期：未配置（用户名/密码在设置页）→';
}

function renderWorkspace(s) {
  const run = $('ws-run-state');
  if (run) {
    const stats = s.stats || {};
    const lanes = Array.isArray(s.lanes) ? s.lanes : [];
    const active = lanes.filter(function (l) { return l.currentTask; });
    const bits = [s.running ? ('运行中 ' + Math.max(1, active.length) + ' 个任务') : (s.stopping ? '正在停止…' : '空闲（未开跑）')];
    bits.push('待处理 ' + (stats.pending || 0) + ' / 运行 ' + (stats.running || 0) + ' / 失败 ' + (stats.failed || 0) + ' / 完成 ' + (stats.done || 0) + ' / 忽略 ' + (stats.ignored || 0));
    if (Number(s.tombstones) > 0) bits.push('同步墓碑 ' + s.tombstones + ' 条（可点「恢复墓碑任务」还原）');
    if (active.length > 0) bits.push(active.map(function (l) { return l.label + '：' + l.currentTask; }).join(' · '));
    if ((s.config || {}).secondaryWorkerId && s.llm && Number(s.llm.maxInFlight) === 1) bits.push('全局并发上限 1，两端点会被串行');
    if (s.pendingSyncAt) bits.push('已请求站点强推，等待油猴探测（≤5s）');
    run.textContent = bits.join(' · ');
  }
  const ops = s.ops || {};
  const opsInfo = $('ws-ops-info');
  if (opsInfo) {
    const bits = ['站点写回：待同步 ' + (ops.pending || 0) + ' / 进行中 ' + (ops.inflight || 0) + ' / 失败 ' + (ops.failed || 0)];
    if (ops.lastError) bits.push('最近错误：' + esc(ops.lastError));
    if ((ops.failed || 0) > 0) bits.push('<button class="btn ghost" data-ws-act="ops-retry">重试失败写回</button>');
    opsInfo.innerHTML = bits.join(' · ');
  }
  const crawlerInfo = $('ws-crawler-info');
  if (crawlerInfo) {
    const cr = s.crawler || {};
    const bits = [
      '浏览器爬虫：' + (cr.loaded ? '已加载 ' + ((cr.providers || []).length || 0) + ' 个源站' : '未加载（回退站点服务端同步）'),
      'Addon 通道：' + (cr.addonConnected ? '已连接' + (cr.addonVersion ? ' v' + cr.addonVersion : '') : '未连接（打开 n.novelia.cc 可启用）'),
    ];
    if (cr.effectiveTransport) bits.push('传输：' + cr.effectiveTransport);
    if (cr.lastError) bits.push('错误：' + cr.lastError);
    crawlerInfo.textContent = bits.join(' · ');
  }
  const cfg = s.config || {};
  if (!WS_CFG_DIRTY) {
    const idle = function (id) { return document.activeElement !== $(id); };
    if (idle('ws-seglen')) $('ws-seglen').value = cfg.segLength == null ? 1500 : cfg.segLength;
    if (idle('ws-seglines')) $('ws-seglines').value = cfg.segMaxLines == null ? 20 : cfg.segMaxLines;
    if (idle('ws-prevlen')) $('ws-prevlen').value = cfg.prevSegLength == null ? 3000 : cfg.prevSegLength;
    if (idle('ws-prevcount')) $('ws-prevcount').value = cfg.prevSegCount == null ? 2 : cfg.prevSegCount;
    if (idle('ws-nextcount')) $('ws-nextcount').value = cfg.nextSegCount == null ? 1 : cfg.nextSegCount;
    if (idle('ws-autoimport')) $('ws-autoimport').checked = cfg.autoImport !== false;
  }
  const syncSummary = $('ws-sync-summary');
  if (syncSummary) {
    const tomb = Number(s.tombstones) || 0;
    const snapAt = s.snapshot && s.snapshot.at ? fmtTime(s.snapshot.at) : '';
    const bits = [];
    if (tomb > 0) bits.push('有 ' + tomb + ' 条墓碑可恢复');
    if (snapAt) bits.push('最近快照 ' + snapAt);
    syncSummary.textContent = bits.length ? ('· ' + bits.join(' · ')) : '';
    syncSummary.classList.toggle('warn', tomb > 0);
  }
  const cfgSummary = $('ws-cfg-summary');
  if (cfgSummary) {
    const sl = cfg.segLength == null ? 1500 : cfg.segLength;
    const ml = cfg.segMaxLines == null ? 20 : cfg.segMaxLines;
    const pc = cfg.prevSegCount == null ? 2 : cfg.prevSegCount;
    const nc = cfg.nextSegCount == null ? 1 : cfg.nextSegCount;
    cfgSummary.textContent = '· ' + sl + ' 字 / ' + ml + ' 行 · 前 ' + pc + ' 段 / 后 ' + nc + ' 段 · ' + (cfg.autoImport !== false ? '自动导入开' : '自动导入关') +
      (WS_CFG_DIRTY ? ' · * 未保存' : '');
    cfgSummary.classList.toggle('warn', !!WS_CFG_DIRTY);
  }
  syncExtraLaneFieldsets(s);
  const lanesList = Array.isArray(s.lanes) ? s.lanes : [];
  const configuredLanes = lanesList.filter(function (l) { return l && l.configured; }).length;
  const runningLanes = lanesList.filter(function (l) { return l && l.running; }).length;
  if ($('ws-lanes-summary')) {
    $('ws-lanes-summary').textContent = lanesList.length + ' 条通道（已配置 ' + configuredLanes + ' · 运行中 ' + runningLanes + '）';
  }
  if ($('ws-add-lane')) $('ws-add-lane').disabled = lanesList.length >= 8;
  if ($('ws-start-all')) $('ws-start-all').disabled = configuredLanes === 0;
  if ($('ws-pause-all')) $('ws-pause-all').disabled = runningLanes === 0;
  if ($('ws-queue-legend')) {
    $('ws-queue-legend').textContent = 'daemon 工作区队列（共享 FIFO · 最多 ' + Math.max(1, configuredLanes) + ' 个运行）';
  }
  for (let i = 0; i < lanesList.length; i += 1) {
    renderWsWorker(s, i);
    renderWsLaneCard(s, i);
  }
  renderWsJobLog(s);
  if (!WS_DRAG_TASK) renderWsQueue(s);
  renderWsLocks(s);
  renderWsMirror(s);
  renderWsAuthLink(s);
  if (WS_PREVIEW.open) wsSyncPreviewOnTick(s);
}

async function wsAction(action, task, opts) {
  const top = !!(opts && opts.top);
  const force = !!(opts && opts.force);
  const lane = opts && Number.isInteger(opts.lane) ? opts.lane : null;
  if (action === 'jump-locks') {
    const det = $('ws-locks-details');
    if (det) det.open = true;
    const fold = $('ws-locks-fold');
    if (fold && fold.scrollIntoView) fold.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (action === 'preview') {
    wsOpenPreview(task);
    return;
  }
  if (action === 'logs') {
    WS_LOG_TASK = task || '';
    if (WS) renderWsJobLog(WS, { force: true, resetScroll: true });
    return;
  }
  if (action === 'close-log') {
    WS_LOG_TASK = '';
    WS_MODAL_FULL_LOGS.clear();
    if (WS) renderWsJobLog(WS, { force: true });
    return;
  }
  if (action === 'ops-retry') {
    try {
      const r = await post('/workspace/ops/retry', {});
      toast('已重置 ' + (r.retried || 0) + ' 条失败写回为待同步');
      wsRefresh();
    } catch (e) { toast(e.message, true); }
    return;
  }
  if (action === 'start' && lane !== null && lane >= 1 && WS && WS.lanes) {
    const l = (WS.lanes || [])[lane];
    if (l && !l.configured) {
      toast('端点 ' + (lane + 1) + ' 未配置端点：先在卡片里选择端点或「⚡ 端点池自动轮转」', true);
      return;
    }
  }
  if (action === 'stop-after-book' && lane !== null && WS && WS.lanes) {
    const l = (WS.lanes || [])[lane];
    if (!l || !l.running) { toast('端点 ' + (lane + 1) + ' 未在运行', true); return; }
  }
  try {
    const body = { action: action, task: task || '', top: top };
    if (lane !== null) body.lane = lane;
    if (force) body.force = true;
    if (opts && typeof opts.stop === 'boolean') body.stop = opts.stop;
    const r = await post('/workspace/control', body);
    if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
    const done = {
      start: lane === null ? '已开始：各端点各取一个任务，任务内串行' : ('端点 ' + (lane + 1) + ' 已开始'),
      pause: lane === null ? '正在暂停：已完成的章/段会缓存' : ('端点 ' + (lane + 1) + ' 正在暂停；未到上传点的章不会上传'),
      'stop-after-book': opts && opts.stop === false
        ? ('端点 ' + (lane + 1) + ' 已取消跑完即停')
        : ('端点 ' + (lane + 1) + ' 将在当前任务跑完后停止'),
      'retry-all': top ? '已重置未完成任务并置顶' : '已把失败任务与站点未完成记录重置为待处理',
      'clear-done': '已清空已完成任务',
      'clear-queue': '已清空队列（运行中的任务保留）',
      'clear-records': '已清空完成记录',
      reimport: '已按最近快照重新导入',
      retry: top ? '已重置为待处理并置顶' : '已重置为待处理',
      delete: '已删除',
      'move-top': '已置顶',
      'move-bottom': '已置底',
      'move-up': '已上移',
      'move-down': '已下移',
      'clear-lock': force ? '已强制清理书锁' : '已清理书锁',
      'clear-dead-locks': '已清理死锁/过期锁',
    }[action];
    if (done) toast(done);
  } catch (e) {
    toast(e.message, true);
  }
}

async function wsManualSync(mode) {
  try {
    await post('/workspace/request', mode ? { mode: mode } : {});
    if (mode === 'additive') {
      toast('已请求站点页面推送；到达后按补抓模式：只新增队列里没有的任务/记录，已有行与顺序不动');
    } else if (mode === 'doneSync') {
      toast('已请求站点页面推送；到达后双向对齐完成状态：拉回站点已完成 + 重发已完成行的完成写回');
    } else {
      toast('已请求：站点页面会在几秒内推送工作区快照');
    }
    setTimeout(wsRefresh, 2500);
    setTimeout(wsRefresh, 6000);
  } catch (e) {
    toast(e.message, true);
  }
}

async function wsSaveConfig() {
  try {
    const config = {
      segLength: Number($('ws-seglen').value),
      segMaxLines: Number($('ws-seglines').value),
      prevSegLength: Number($('ws-prevlen').value),
      prevSegCount: Number($('ws-prevcount').value),
      nextSegCount: Number($('ws-nextcount').value),
      autoImport: $('ws-autoimport').checked,
    };
    await post('/workspace/config', config);
    WS_CFG_DIRTY = false;
    if (typeof updateSideDirtyBadges === 'function') updateSideDirtyBadges();
    toast('工作区设置已保存（下一轮任务生效）');
    wsRefresh();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---- GPT 工作区译文预览弹窗（站点双语 / 本地分段草稿 / 单章试译） ----
const wsDraftStateLabel = (st) => ({
  translating: '翻译中',
  paused: '已暂停',
  uploaded: '已上传',
  failed: '失败中断',
}[st] || st || '草稿');

function wsPreviewFilteredChapters() {
  const list = Array.isArray(WS_PREVIEW.chapters) ? WS_PREVIEW.chapters : [];
  const f = WS_PREVIEW.filter || 'all';
  if (f === 'translated') return list.filter(function (c) { return c.translated; });
  if (f === 'untranslated') return list.filter(function (c) { return !c.translated; });
  if (f === 'retries') return list.filter(function (c) { return Number(c.retries) > 0; });
  if (f === 'draft') return list.filter(function (c) { return !!c.draft; });
  return list;
}

function wsPreviewFindSelectedChapter() {
  const ch = WS_PREVIEW.chapterId;
  const vol = WS_PREVIEW.volumeId || '';
  if (!ch) return null;
  return (WS_PREVIEW.chapters || []).find(function (c) {
    return c.chapterId === ch && (c.volumeId || '') === vol;
  }) || null;
}

function wsRenderPreviewChrome() {
  const modal = $('ws-preview-modal');
  if (!modal) return;
  modal.classList.toggle('open', !!WS_PREVIEW.open);
  if (!WS_PREVIEW.open) return;

  const titleEl = $('ws-preview-title');
  if (titleEl) titleEl.textContent = '译文预览 · ' + (WS_PREVIEW.description || WS_PREVIEW.task || WS_PREVIEW.bookKey);
  const metaEl = $('ws-preview-meta');
  if (metaEl) {
    const ch = wsPreviewFindSelectedChapter();
    const bits = [
      '任务：' + esc(WS_PREVIEW.task || '—'),
      '书籍：' + esc(WS_PREVIEW.bookKey || '—'),
      '目录：' + (WS_PREVIEW.chapters ? WS_PREVIEW.chapters.length : 0) + ' 章' +
        (WS_PREVIEW.catalogTotal && WS_PREVIEW.catalogTotal !== (WS_PREVIEW.chapters || []).length ? '（全书 ' + WS_PREVIEW.catalogTotal + ' 章）' : ''),
    ];
    if (ch) bits.push('当前章：' + esc(ch.titleJp || ch.chapterId));
    metaEl.innerHTML = '<div>' + bits.join(' <span class="ws-sep">|</span> ') + '</div>';
  }

  document.querySelectorAll('#ws-preview-modal [data-ws-preview-tab]').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.wsPreviewTab === WS_PREVIEW.tab);
  });
  const badge = $('ws-preview-draft-badge');
  if (badge) {
    const n = (WS_PREVIEW.drafts || []).length;
    badge.textContent = n > 0 ? '(' + n + ')' : '';
  }
  const dryBar = $('ws-preview-dryrun-bar');
  if (dryBar) dryBar.style.display = WS_PREVIEW.tab === 'dryrun' ? 'inline-flex' : 'none';

  const fSel = $('ws-preview-filter');
  if (fSel && document.activeElement !== fSel) fSel.value = WS_PREVIEW.filter;

  const cSel = $('ws-preview-chapter');
  if (cSel) {
    const filtered = wsPreviewFilteredChapters();
    const curVal = WS_PREVIEW.chapterId ? (encodeURIComponent(WS_PREVIEW.volumeId || '') + '|' + encodeURIComponent(WS_PREVIEW.chapterId)) : '';
    const html = filtered.length === 0
      ? '<option value="">（当前筛选下无章节）</option>'
      : filtered.map(function (c, i) {
          const val = encodeURIComponent(c.volumeId || '') + '|' + encodeURIComponent(c.chapterId);
          const mark = [
            c.translated ? '已译' : '未译',
            c.draft ? '草稿 ' + c.draft.segmentsDone + '/' + c.draft.segmentsTotal : '',
            c.retries ? '重试 ' + c.retries : '',
          ].filter(Boolean).join(' · ');
          const name = (i + 1) + '. ' + (c.titleZh || c.titleJp || c.chapterId) + (mark ? ' [' + mark + ']' : '');
          return '<option value="' + esc(val) + '"' + (val === curVal ? ' selected' : '') + '>' + esc(name) + '</option>';
        }).join('');
    cSel.innerHTML = html;
    if (curVal && filtered.some(function (c) { return (encodeURIComponent(c.volumeId || '') + '|' + encodeURIComponent(c.chapterId)) === curVal; })) {
      cSel.value = curVal;
    }
  }
}

function wsRenderPreviewBody() {
  const body = $('ws-preview-body');
  const cnt = $('ws-preview-count');
  if (!body || !WS_PREVIEW.open) return;

  if (WS_PREVIEW.loadingChapters) {
    body.innerHTML = '<div class="muted">正在读取站点章节目录…</div>';
    if (cnt) cnt.textContent = '加载目录中…';
    return;
  }
  if (WS_PREVIEW.error && !WS_PREVIEW.data) {
    body.innerHTML = '<div class="bad">' + esc(WS_PREVIEW.error) + '</div>';
    if (cnt) cnt.textContent = '';
    return;
  }

  if (WS_PREVIEW.tab === 'draft') {
    const d = WS_PREVIEW.data;
    const draft = d && d.draft;
    const drafts = (d && Array.isArray(d.drafts) ? d.drafts : WS_PREVIEW.drafts) || [];
    const jumpHtml = drafts.length > 0
      ? '<div class="ws-preview-draft-jumps"><span class="muted">本地草稿章（全局 LRU ≤15 章 / ≤1MB）：</span>' +
        drafts.map(function (it) {
          const parts = String(it.chapterKey || '').split('/');
          const vol = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
          const chId = parts[parts.length - 1];
          const active = it.chapterKey === (d && d.chapterKey);
          return '<button type="button" class="btn ' + (active ? 'primary' : 'ghost') + '" data-ws-preview-act="jump-draft" data-ch="' + esc(chId) + '" data-vol="' + esc(vol) + '">' +
            esc(it.title || it.chapterKey) + ' · ' + esc(wsDraftStateLabel(it.state)) + ' (' + it.segmentsDone + '/' + it.segmentsTotal + ')</button>';
        }).join('') + '</div>'
      : '';
    if (!draft) {
      body.innerHTML = '<div class="ws-preview-note">当前章节暂无本地实时分段草稿（翻译进行中每翻完一段会自动写入有界草稿表，暂停/出错也保留已翻段落；切换左侧章节或点上方已有草稿章查看）。</div>' + jumpHtml;
      if (cnt) cnt.textContent = drafts.length ? ('全书共有 ' + drafts.length + ' 章草稿') : '暂无草稿';
      return;
    }
    const segs = Array.isArray(draft.segments) ? draft.segments : [];
    if (cnt) cnt.textContent = wsDraftStateLabel(draft.state) + ' · ' + draft.segmentsDone + '/' + draft.segmentsTotal + ' 段 · 更新于 ' + wsFmtTime(draft.updatedAt);
    const segsHtml = segs.length === 0
      ? '<div class="muted">本章节已开始翻译，正在等待第一段完成…</div>'
      : segs.map(function (seg) {
          const jp = Array.isArray(seg.jp) ? seg.jp : [];
          const zh = Array.isArray(seg.zh) ? seg.zh : [];
          const rows = jp.map(function (line, i) {
            return '<tr><td class="ws-preview-ln">' + (i + 1) + '</td><td>' + esc(line) + '</td><td>' + esc(zh[i] == null ? '' : zh[i]) + '</td></tr>';
          }).join('');
          return '<div class="ws-preview-seg">' +
            '<div class="ws-preview-seg-head">第 ' + esc(seg.index) + ' 段（' + jp.length + ' 行）</div>' +
            '<table class="ws-preview-table"><thead><tr><th class="ws-preview-ln">#</th><th>原文</th><th>草稿译文</th></tr></thead><tbody>' + rows + '</tbody></table>' +
          '</div>';
        }).join('');
    body.innerHTML = '<div class="ws-preview-note"><b>实时草稿状态：</b>' + esc(wsDraftStateLabel(draft.state)) + ' · 已完成 ' + draft.segmentsDone + ' / 共 ' + draft.segmentsTotal + ' 段 · 更新于 ' + esc(wsFmtTime(draft.updatedAt)) + '</div>' +
      jumpHtml + '<div style="margin-top:6px">' + segsHtml + '</div>';
    return;
  }

  if (WS_PREVIEW.tab === 'dryrun') {
    const tip = '<div class="ws-preview-note"><b>非写入试译说明：</b>复用当前工作区分段、提示词与术语表规则，仅试译本章前 N 段并直接在内存中展示对照；<b>绝不上传站点，也不写进度/段缓存</b>。</div>';
    if (WS_PREVIEW.dryRunning) {
      body.innerHTML = tip + '<div class="muted">正在调用模型试译当前章节前 ' + esc(($('ws-preview-dryrun-n') && $('ws-preview-dryrun-n').value) || 2) + ' 段…</div>';
      if (cnt) cnt.textContent = '试译运行中…';
      return;
    }
    if (WS_PREVIEW.dryError) {
      body.innerHTML = tip + '<div class="bad">' + esc(WS_PREVIEW.dryError) + '</div>';
      if (cnt) cnt.textContent = '试译失败';
      return;
    }
    const r = WS_PREVIEW.dryRun;
    if (!r || (r.bookKey && WS_PREVIEW.bookKey && r.bookKey !== WS_PREVIEW.bookKey) || r.chapterId !== WS_PREVIEW.chapterId || (r.volumeId || '') !== (WS_PREVIEW.volumeId || '')) {
      body.innerHTML = tip + '<div class="muted">选择上方章节和段数后，点「开始试译（不上传）」即可对比站点旧译与新译效果。</div>';
      if (cnt) cnt.textContent = '就绪（不写入站点）';
      return;
    }
    if (r.empty || !Array.isArray(r.segments) || r.segments.length === 0) {
      body.innerHTML = tip + '<div class="muted">本章无可译文本段落。</div>';
      if (cnt) cnt.textContent = '空章';
      return;
    }
    const usageStr = r.usage && (r.usage.promptTokens || r.usage.completionTokens)
      ? ' · token ' + ((r.usage.promptTokens || 0) + (r.usage.completionTokens || 0))
      : '';
    if (cnt) cnt.textContent = '已试译 ' + r.testedSegments + '/' + r.totalSegments + ' 段 · ' + r.requests + ' 请求 · ' + r.ms + 'ms' + usageStr;
    const html = r.segments.map(function (seg) {
      const warnTag = (seg.warnings && seg.warnings.length) ? ' <span class="ws-badge warn">后处理告警 ' + seg.warnings.length + '</span>' : '';
      const fbTag = seg.fallbacks ? ' <span class="ws-badge bad">原文回退 ' + seg.fallbacks + ' 行</span>' : '';
      const rows = (seg.lines || []).map(function (ln) {
        const diff = ln.oldZh && ln.oldZh !== ln.dryZh ? ' class="ws-preview-diff"' : '';
        return '<tr' + diff + '><td class="ws-preview-ln">' + ln.lineNo + '</td><td>' + esc(ln.jp) + '</td><td>' + esc(ln.oldZh || '—') + '</td><td>' + esc(ln.dryZh || '') + '</td></tr>';
      }).join('');
      return '<div class="ws-preview-seg">' +
        '<div class="ws-preview-seg-head">第 ' + seg.index + ' 段 · 耗时 ' + seg.ms + 'ms' + warnTag + fbTag + '</div>' +
        '<table class="ws-preview-table"><thead><tr><th class="ws-preview-ln">行</th><th>原文</th><th>站点旧译</th><th>试译结果（不上传）</th></tr></thead><tbody>' + rows + '</tbody></table>' +
      '</div>';
    }).join('');
    body.innerHTML = tip + '<div class="muted" style="margin-bottom:6px">端点：' + esc(r.workerLabel || '默认') + ' · 模式：' + esc(r.mode) + ' · 本章命中术语：' + (r.glossaryCount || 0) + ' · 总段数：' + r.totalSegments + '</div>' + html;
    return;
  }

  // site Tab：站点双语对照 + 送入审校队列
  if (WS_PREVIEW.loadingChapter) {
    body.innerHTML = '<div class="muted">正在读取站点章节正文与译文（只读，不加锁）…</div>';
    if (cnt) cnt.textContent = '加载中…';
    return;
  }
  const d = WS_PREVIEW.data;
  if (!d) {
    body.innerHTML = '<div class="muted">请选择章节查看站点双语对照。</div>';
    if (cnt) cnt.textContent = '';
    return;
  }
  if (!d.site) {
    body.innerHTML = '<div class="bad">站点正文读取失败：' + esc(d.siteError || '未知错误') + '</div>' +
      (d.draft ? '<div class="ws-preview-note" style="margin-top:6px">本地存在该章实时分段草稿，可切换到「实时分段草稿」查看。</div>' : '');
    if (cnt) cnt.textContent = '站点读取失败';
    return;
  }
  const jp = Array.isArray(d.site.paragraphJp) ? d.site.paragraphJp : [];
  const zh = Array.isArray(d.site.paragraphZh) ? d.site.paragraphZh : [];
  const aligned = zh.length === jp.length && jp.length > 0;
  const pendingMap = new Map();
  (d.pendingEdits || []).forEach(function (pe) { pendingMap.set(Number(pe.lineNo), pe); });
  if (cnt) {
    cnt.textContent = '原文 ' + jp.length + ' 段 · 已译 ' + (d.site.translatedCount || 0) + ' 段 · 待审 ' + pendingMap.size + ' 条';
  }
  if (jp.length === 0) {
    body.innerHTML = '<div class="muted">该章节站点原文为空（可能尚未从源站同步）。</div>';
    return;
  }
  const banner = !aligned
    ? '<div class="ws-preview-note">当前章节在站点尚无对齐译文（原文 ' + jp.length + ' 段 / 站点译文 ' + zh.length + ' 段），暂不可手工送审；可等待翻译完成一轮后对照，或切到「实时分段草稿 / 试译前 N 段」。</div>'
    : '<div class="ws-preview-note">点击任意行「送审」修改译文并存入本地审校队列（<b>不会直接修改站点</b>，需到侧栏「审校」页核对后点「应用」才写入站点）。</div>';

  const rowsHtml = jp.map(function (src, i) {
    const lineNo = i + 1;
    const dst = i < zh.length ? zh[i] : '';
    const pe = pendingMap.get(lineNo);
    const badge = pe ? ' <span class="ws-badge warn" title="已有待审提案">待审</span>' : '';
    const btn = '<button type="button" class="btn ghost" data-ws-preview-act="edit-line" data-line="' + lineNo + '"' +
      (aligned ? '' : ' disabled title="站点尚无对齐旧译"') + '>' + (WS_PREVIEW.editingLine === lineNo ? '收起' : '送审') + '</button>';
    let rowHtml = '<tr><td class="ws-preview-ln">' + lineNo + '</td><td>' + esc(src) + '</td><td>' + esc(dst) + badge + '</td><td class="ws-preview-act">' + btn + '</td></tr>';
    if (WS_PREVIEW.editingLine === lineNo && aligned) {
      // 提交失败后重绘时保留用户刚改的译文/说明；切行或收起后草稿自动作废
      const draft = WS_PREVIEW.editDraft && WS_PREVIEW.editDraft.line === lineNo ? WS_PREVIEW.editDraft : null;
      const initText = draft ? draft.text : (pe ? pe.newText : dst);
      const initNote = draft ? draft.note : ((pe && pe.note) || '');
      rowHtml += '<tr class="ws-preview-edit-row"><td class="ws-preview-ln">改 #' + lineNo + '</td><td colspan="3">' +
        '<div class="ws-preview-edit-box">' +
          '<textarea id="ws-preview-edit-text" placeholder="输入修改后的译文…">' + esc(initText) + '</textarea>' +
          '<div class="ws-preview-edit-bar">' +
            '<input type="text" id="ws-preview-edit-note" placeholder="审校说明（可选）" value="' + esc(initNote) + '">' +
            '<button type="button" class="btn primary" data-ws-preview-act="submit-propose" data-line="' + lineNo + '"' + (WS_PREVIEW.submittingEdit ? ' disabled' : '') + '>提交审校提案</button>' +
            '<button type="button" class="btn ghost" data-ws-preview-act="cancel-edit">取消</button>' +
          '</div>' +
        '</div>' +
      '</td></tr>';
    }
    return rowHtml;
  }).join('');

  body.innerHTML = banner +
    '<table class="ws-preview-table"><thead><tr><th class="ws-preview-ln">行</th><th>原文</th><th>站点译文</th><th class="ws-preview-act">审校</th></tr></thead><tbody>' + rowsHtml + '</tbody></table>';
}

async function wsLoadPreviewChapter(mode) {
  if (!WS_PREVIEW.open || !WS_PREVIEW.chapterId) {
    wsRenderPreviewChrome();
    wsRenderPreviewBody();
    return;
  }
  const reqSeq = ++WS_PREVIEW.reqSeq;
  if (mode !== 'draft') {
    WS_PREVIEW.loadingChapter = true;
    WS_PREVIEW.editingLine = 0;
    wsRenderPreviewChrome();
    wsRenderPreviewBody();
  }
  try {
    const qs = new URLSearchParams({
      task: WS_PREVIEW.task,
      chapterId: WS_PREVIEW.chapterId,
      volumeId: WS_PREVIEW.volumeId || '',
      mode: mode || 'both',
    });
    const r = await api('/workspace/chapter-preview?' + qs.toString());
    if (!WS_PREVIEW.open || WS_PREVIEW.reqSeq !== reqSeq) return;
    WS_PREVIEW.loadingChapter = false;
    WS_PREVIEW.error = '';
    if (mode === 'draft' && WS_PREVIEW.data && WS_PREVIEW.data.chapterKey === r.chapterKey) {
      WS_PREVIEW.data.draft = r.draft;
      WS_PREVIEW.data.drafts = r.drafts;
      WS_PREVIEW.data.pendingEdits = r.pendingEdits;
    } else {
      WS_PREVIEW.data = r;
    }
    WS_PREVIEW.drafts = r.drafts || WS_PREVIEW.drafts;
    WS_PREVIEW.draftSig = r.draft ? (r.chapterKey + ':' + r.draft.state + ':' + r.draft.segmentsDone + ':' + r.draft.updatedAt) : '';
  } catch (e) {
    if (!WS_PREVIEW.open || WS_PREVIEW.reqSeq !== reqSeq) return;
    WS_PREVIEW.loadingChapter = false;
    if (mode !== 'draft') {
      WS_PREVIEW.error = e.message;
      WS_PREVIEW.data = null;
    }
  }
  wsRenderPreviewChrome();
  wsRenderPreviewBody();
}

async function wsOpenPreview(task, opts) {
  const row = (WS && WS.queue || []).find(function (r) { return r.task === task; })
    || (WS_QUEUE_ALL || []).find(function (r) { return r.task === task; });
  WS_PREVIEW.open = true;
  WS_PREVIEW.task = String(task || '');
  WS_PREVIEW.bookKey = (row && row.bookKey) || '';
  WS_PREVIEW.description = (row && row.description) || '';
  WS_PREVIEW.tab = (opts && opts.tab) || WS_PREVIEW.tab || 'site';
  if (!['site', 'draft', 'dryrun'].includes(WS_PREVIEW.tab)) WS_PREVIEW.tab = 'site';
  WS_PREVIEW.filter = 'all';
  WS_PREVIEW.chapters = [];
  WS_PREVIEW.drafts = [];
  WS_PREVIEW.chapterId = '';
  WS_PREVIEW.volumeId = '';
  WS_PREVIEW.loadingChapters = true;
  WS_PREVIEW.loadingChapter = false;
  WS_PREVIEW.error = '';
  WS_PREVIEW.data = null;
  WS_PREVIEW.dryRun = null;
  WS_PREVIEW.dryError = '';
  WS_PREVIEW.editingLine = 0;
  WS_PREVIEW.draftSig = '';
  WS_PREVIEW.reqSeq += 1;
  const seq = WS_PREVIEW.reqSeq;
  wsRenderPreviewChrome();
  wsRenderPreviewBody();

  try {
    const r = await api('/workspace/chapters?task=' + encodeURIComponent(WS_PREVIEW.task));
    if (!WS_PREVIEW.open || WS_PREVIEW.reqSeq !== seq) return;
    WS_PREVIEW.loadingChapters = false;
    WS_PREVIEW.bookKey = r.bookKey || WS_PREVIEW.bookKey;
    WS_PREVIEW.chapters = Array.isArray(r.chapters) ? r.chapters : [];
    WS_PREVIEW.catalogTotal = Number(r.catalogTotal) || WS_PREVIEW.chapters.length;
    WS_PREVIEW.drafts = Array.isArray(r.drafts) ? r.drafts : [];
    // 默认选章：优先最新有草稿的章节（translating 或最近更新），否则选第一章
    const latestDraft = WS_PREVIEW.drafts[0];
    let pick = WS_PREVIEW.chapters.find(function (c) { return c.draft && c.draft.state === 'translating'; })
      || (latestDraft && WS_PREVIEW.chapters.find(function (c) { return c.chapterKey === latestDraft.chapterKey; }))
      || WS_PREVIEW.chapters.find(function (c) { return !!c.draft; })
      || WS_PREVIEW.chapters[0]
      || null;
    if (pick) {
      WS_PREVIEW.chapterId = pick.chapterId;
      WS_PREVIEW.volumeId = pick.volumeId || '';
    }
    wsRenderPreviewChrome();
    if (pick) await wsLoadPreviewChapter('both');
    else wsRenderPreviewBody();
  } catch (e) {
    if (!WS_PREVIEW.open || WS_PREVIEW.reqSeq !== seq) return;
    WS_PREVIEW.loadingChapters = false;
    WS_PREVIEW.error = '读取章节目录失败：' + e.message;
    wsRenderPreviewChrome();
    wsRenderPreviewBody();
  }
}

function wsClosePreview() {
  WS_PREVIEW.open = false;
  WS_PREVIEW.editingLine = 0;
  wsRenderPreviewChrome();
}

async function wsSyncPreviewOnTick() {
  if (!WS_PREVIEW.open || WS_PREVIEW.tab !== 'draft' || !WS_PREVIEW.chapterId || WS_PREVIEW.draftFetching) return;
  const now = Date.now();
  if (now - WS_PREVIEW.lastDraftFetchAt < 1200) return;
  WS_PREVIEW.draftFetching = true;
  WS_PREVIEW.lastDraftFetchAt = now;
  const targetTask = WS_PREVIEW.task;
  const targetChap = WS_PREVIEW.chapterId;
  const targetVol = WS_PREVIEW.volumeId || '';
  try {
    const qs = new URLSearchParams({ task: targetTask, chapterId: targetChap, volumeId: targetVol, mode: 'draft' });
    const r = await api('/workspace/chapter-preview?' + qs.toString());
    if (!WS_PREVIEW.open || WS_PREVIEW.task !== targetTask || WS_PREVIEW.chapterId !== targetChap || (WS_PREVIEW.volumeId || '') !== targetVol) return;
    const nextSig = r.draft ? (r.chapterKey + ':' + r.draft.state + ':' + r.draft.segmentsDone + ':' + r.draft.updatedAt) : '';
    const draftsChanged = JSON.stringify((r.drafts || []).map(function (x) { return x.chapterKey + ':' + x.segmentsDone + ':' + x.updatedAt; })) !==
      JSON.stringify((WS_PREVIEW.drafts || []).map(function (x) { return x.chapterKey + ':' + x.segmentsDone + ':' + x.updatedAt; }));
    if (nextSig !== WS_PREVIEW.draftSig || draftsChanged) {
      WS_PREVIEW.draftSig = nextSig;
      WS_PREVIEW.drafts = r.drafts || [];
      if (WS_PREVIEW.data && WS_PREVIEW.data.chapterKey === r.chapterKey) {
        WS_PREVIEW.data.draft = r.draft;
        WS_PREVIEW.data.drafts = r.drafts;
      } else {
        WS_PREVIEW.data = r;
      }
      wsRenderPreviewChrome();
      if (WS_PREVIEW.tab === 'draft') {
        const box = $('ws-preview-body');
        const stick = box ? (box.scrollTop + box.clientHeight >= box.scrollHeight - 24) : false;
        const keep = box ? box.scrollTop : 0;
        wsRenderPreviewBody();
        if (box) {
          if (stick) box.scrollTop = box.scrollHeight;
          else box.scrollTop = keep;
        }
      }
    }
  } catch { /* 轮询失败静默保留当前视图 */ }
  finally { WS_PREVIEW.draftFetching = false; }
}

async function wsRunPreviewDryRun() {
  if (!WS_PREVIEW.open || !WS_PREVIEW.chapterId || WS_PREVIEW.dryRunning) return;
  const nEl = $('ws-preview-dryrun-n');
  const maxSegments = Math.max(1, Math.min(5, Math.floor(Number(nEl && nEl.value) || 2)));
  if (nEl) nEl.value = maxSegments;
  WS_PREVIEW.dryRunning = true;
  WS_PREVIEW.dryError = '';
  const dryTask = WS_PREVIEW.task;
  const dryChapter = WS_PREVIEW.chapterId;
  const dryVolume = WS_PREVIEW.volumeId || '';
  // await 期间用户可能关掉预览、换书或换章：结果只属于发起时的 task+章，对不上就丢弃
  const sameCtx = () => WS_PREVIEW.open && WS_PREVIEW.task === dryTask
    && WS_PREVIEW.chapterId === dryChapter && (WS_PREVIEW.volumeId || '') === dryVolume;
  const goBtn = $('ws-preview-dryrun-go');
  if (goBtn) goBtn.disabled = true;
  wsRenderPreviewBody();
  try {
    const r = await post('/workspace/chapter-dryrun', {
      task: WS_PREVIEW.task,
      book: WS_PREVIEW.bookKey,
      chapterId: WS_PREVIEW.chapterId,
      volumeId: WS_PREVIEW.volumeId || '',
      maxSegments: maxSegments,
    });
    if (sameCtx()) {
      WS_PREVIEW.dryRun = r;
      toast('试译完成（共 ' + (r.testedSegments || 0) + ' 段，未写入站点）');
    }
  } catch (e) {
    if (sameCtx()) {
      WS_PREVIEW.dryError = '试译失败：' + e.message;
      toast(e.message, true);
    }
  } finally {
    WS_PREVIEW.dryRunning = false;
    if (goBtn) goBtn.disabled = false;
    if (WS_PREVIEW.open) wsRenderPreviewBody();
  }
}

async function wsSubmitPreviewPropose(lineNo) {
  if (!WS_PREVIEW.open || !WS_PREVIEW.chapterId || WS_PREVIEW.submittingEdit) return;
  const ta = $('ws-preview-edit-text');
  const noteEl = $('ws-preview-edit-note');
  if (!ta) return;
  const text = ta.value;
  const note = noteEl ? noteEl.value.trim() : '';
  WS_PREVIEW.editDraft = { line: lineNo, text: text, note: noteEl ? noteEl.value : '' };
  WS_PREVIEW.submittingEdit = true;
  wsRenderPreviewBody();
  try {
    const r = await post('/reviews/propose', {
      task: WS_PREVIEW.task,
      book: WS_PREVIEW.bookKey,
      chapterId: WS_PREVIEW.chapterId,
      volumeId: WS_PREVIEW.volumeId || '',
      translator: 'gpt',
      edits: [{ n: lineNo, text: text }],
      source: 'manual',
      note: note || '工作区预览手工提案',
    });
    if (r.count > 0) {
      toast('已送入审校队列（未改写站点；请到「审校」页点应用）');
    } else {
      toast('第 ' + lineNo + ' 行译文与站点一致，未入队');
    }
    WS_PREVIEW.editingLine = 0;
    WS_PREVIEW.editDraft = null;
    if (typeof rvBadgeTick === 'function') rvBadgeTick();
    await wsLoadPreviewChapter('site');
  } catch (e) {
    toast(e.message, true);
  } finally {
    WS_PREVIEW.submittingEdit = false;
    if (WS_PREVIEW.open) wsRenderPreviewBody();
  }
}
