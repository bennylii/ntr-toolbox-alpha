// daemon/ui/diag.js —— 前端日志采集（DevTools console + 批量落盘 daemon/logs/ui）
// 定位 agent 轨迹 / 前端性能问题：无页面面板，只把关键事件打到浏览器控制台并上报 daemon。
// 开关/级别/类别存本浏览器 localStorage（设置页「本地服务 → 前端日志」读写）；daemon 侧只负责追加落盘。
const UILOG_KEY = 'ntr-daemon-ui-log';
const UILOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const UILOG = {
  enabled: false,
  level: 'warn',
  net: true,
  sse: true,
  perf: true,
  max: 400,
  buf: [],
  flushTimer: null,
  flushing: false,
  sent: 0,
  dropped: 0,
  slowMs: 2000,
  memTimer: null,
  lastHeap: 0,
  perfInstalled: false,
  lastFlushErr: '',
};
// 原始 console/fetch：用于「回声到 DevTools」与「上报」，避免与自身包装相互递归。
const UILOG_ORIG = {
  error: console.error.bind(console),
  warn: console.warn.bind(console),
  info: console.info.bind(console),
  log: console.log.bind(console),
};
const UILOG_FETCH = window.fetch ? window.fetch.bind(window) : null;

function uiLogLoad() {
  try {
    const s = JSON.parse(localStorage.getItem(UILOG_KEY) || '{}');
    if (typeof s.enabled === 'boolean') UILOG.enabled = s.enabled;
    if (UILOG_LEVELS[s.level]) UILOG.level = s.level;
    if (typeof s.net === 'boolean') UILOG.net = s.net;
    if (typeof s.sse === 'boolean') UILOG.sse = s.sse;
    if (typeof s.perf === 'boolean') UILOG.perf = s.perf;
  } catch (e) { /* 配置损坏则用默认 */ }
}
function uiLogSave() {
  try {
    localStorage.setItem(UILOG_KEY, JSON.stringify({
      enabled: UILOG.enabled, level: UILOG.level, net: UILOG.net, sse: UILOG.sse, perf: UILOG.perf,
    }));
  } catch (e) { /* 忽略 */ }
}
function uiLogActive(level) {
  return UILOG.enabled && (UILOG_LEVELS[level] || 0) >= (UILOG_LEVELS[UILOG.level] || UILOG_LEVELS.warn);
}
function uiLogFmt(args) {
  return args.map(function (a) {
    if (a instanceof Error) return a.message + (a.stack ? '\n' + a.stack : '');
    if (a && typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
    return String(a);
  }).join(' ');
}
function uiLogPush(entry) {
  if (!uiLogActive(entry.lvl)) return;
  entry.t = entry.t || Date.now();
  // 单条封顶：message / data 过长会撑爆 keepalive 64KB 上限，截断保留可读前缀
  if (entry.msg != null) {
    const s = String(entry.msg);
    if (s.length > 4000) entry.msg = s.slice(0, 4000) + '…';
  }
  if (entry.data !== undefined) {
    try {
      const dj = JSON.stringify(entry.data);
      if (dj && dj.length > 4000) entry.data = dj.slice(0, 4000) + '…';
    } catch (e) { entry.data = String(entry.data); }
  }
  UILOG.buf.push(entry);
  if (UILOG.buf.length > UILOG.max) {
    UILOG.dropped += UILOG.buf.length - UILOG.max;
    UILOG.buf.splice(0, UILOG.buf.length - UILOG.max);
  }
  uiLogScheduleFlush();
}
function uiLogScheduleFlush(delay) {
  if (UILOG.flushTimer || UILOG.flushing) return;
  UILOG.flushTimer = setTimeout(function () { UILOG.flushTimer = null; uiLogFlush(); }, delay == null ? 800 : delay);
}
async function uiLogFlush() {
  if (UILOG.flushing || UILOG.buf.length === 0 || !UILOG_FETCH) return;
  UILOG.flushing = true;
  // 按 keepalive 64KB 上限裁剪批次；单条过大直接丢弃（截断后仍超限的极端情形）
  const batch = [];
  let bytes = 0;
  while (UILOG.buf.length > 0 && batch.length < 200) {
    const next = UILOG.buf[0];
    let sz = 0;
    try { sz = JSON.stringify(next).length; } catch (e) { sz = 0; }
    if (batch.length > 0 && bytes + sz > 56000) break;
    if (sz > 56000) { UILOG.buf.shift(); UILOG.dropped += 1; continue; }
    batch.push(next);
    UILOG.buf.shift();
    bytes += sz;
  }
  if (batch.length === 0) {
    UILOG.flushing = false;
    if (UILOG.buf.length > 0) uiLogScheduleFlush(800);
    return;
  }
  let ok = false;
  try {
    const body = JSON.stringify({ entries: batch, ua: navigator.userAgent, url: location.href, sentAt: Date.now() });
    const res = await UILOG_FETCH('/ui-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    UILOG.sent += batch.length;
    UILOG.lastFlushErr = '';
    ok = true;
  } catch (e) {
    UILOG.lastFlushErr = String((e && e.message) || e);
    // 失败放回缓冲（有上限），稍后重试；daemon 不在时不会无限增长
    UILOG.buf = batch.concat(UILOG.buf);
    if (UILOG.buf.length > UILOG.max) {
      UILOG.dropped += UILOG.buf.length - UILOG.max;
      UILOG.buf.splice(0, UILOG.buf.length - UILOG.max);
    }
  } finally {
    UILOG.flushing = false;
    if (UILOG.buf.length > 0) uiLogScheduleFlush(ok ? 800 : 5000);
  }
}
// 供内部埋点用：同时回声到 DevTools（原始 console）+ 入队上报
function uiLog(lvl, cat, msg, data) {
  if (!UILOG.enabled || !uiLogActive(lvl)) return;
  const fn = UILOG_ORIG[lvl] || UILOG_ORIG.log;
  try { fn.call(console, '[ui:' + cat + ']', msg, data === undefined ? '' : data); } catch (e) { /* 忽略 */ }
  uiLogPush({ lvl: lvl, cat: cat, msg: String(msg == null ? '' : msg), data: data === undefined ? undefined : data });
}

// ---- 采集接线（仅安装一次；是否生效由 UILOG.enabled 在运行时判定） ----
function uiLogInstallConsole() {
  ['error', 'warn', 'info'].forEach(function (level) {
    const orig = UILOG_ORIG[level];
    console[level] = function () {
      const args = Array.prototype.slice.call(arguments);
      try { orig.apply(console, args); } catch (e) { /* 忽略 */ }
      if (UILOG.enabled) uiLogPush({ lvl: level, cat: 'console', msg: uiLogFmt(args) });
    };
  });
}
function uiLogInstallErrorHooks() {
  window.addEventListener('error', function (e) {
    if (!UILOG.enabled || !e) return;
    if (!e.message) return;
    uiLog('error', 'js', e.message, {
      source: e.filename, line: e.lineno, col: e.colno,
      stack: e.error && e.error.stack,
    });
  });
  window.addEventListener('unhandledrejection', function (e) {
    if (!UILOG.enabled) return;
    const r = e && e.reason;
    uiLog('error', 'js', 'unhandledrejection: ' + (r && r.message ? r.message : String(r)), { stack: r && r.stack });
  });
}
function uiLogInstallFetch() {
  if (!window.fetch) return;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : ((input && input.url) || '');
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (!UILOG.enabled || !UILOG.net || url.indexOf('/ui-log') >= 0 || typeof url !== 'string') {
      return UILOG_FETCH(input, init);
    }
    const now = function () { return (performance && performance.now) ? performance.now() : Date.now(); };
    const started = now();
    return UILOG_FETCH(input, init).then(function (res) {
      const ms = Math.round(now() - started);
      if (!res.ok) uiLog('warn', 'net', method + ' ' + url + ' → ' + res.status, { ms: ms });
      else if (ms >= UILOG.slowMs) uiLog('info', 'net', 'slow ' + method + ' ' + url + ' → ' + res.status, { ms: ms });
      return res;
    }, function (err) {
      const ms = Math.round(now() - started);
      uiLog('error', 'net', method + ' ' + url + ' failed', { ms: ms, error: String((err && err.message) || err) });
      throw err;
    });
  };
}
function uiLogInstallPerf() {
  if (UILOG.perfInstalled) return;
  UILOG.perfInstalled = true;
  try {
    if (typeof PerformanceObserver === 'function') {
      const po = new PerformanceObserver(function (list) {
        if (!UILOG.enabled || !UILOG.perf) return;
        list.getEntries().forEach(function (en) {
          if (en.duration >= 50) {
            const attr = (en.attribution && en.attribution[0]) || null;
            uiLog('warn', 'perf', 'longtask ' + Math.round(en.duration) + 'ms', attr ? { name: attr.name, containerType: attr.containerType } : {});
          }
        });
      });
      try { po.observe({ type: 'longtask', buffered: true }); } catch (e) { try { po.observe({ entryTypes: ['longtask'] }); } catch (e2) { /* 不支持 longtask */ } }
    }
  } catch (e) { /* 忽略 */ }
  if (UILOG.memTimer) clearInterval(UILOG.memTimer);
  UILOG.memTimer = setInterval(function () {
    if (!UILOG.enabled || !UILOG.perf) return;
    const m = performance && performance.memory;
    if (!m) return;
    const mb = Math.round((m.usedJSHeapSize || 0) / 1048576);
    const delta = mb - (UILOG.lastHeap || 0);
    UILOG.lastHeap = mb;
    if (mb >= 1500 || delta >= 200) uiLog('warn', 'perf', 'heap ' + mb + 'MB (+' + delta + ')', { limit: Math.round((m.jsHeapSizeLimit || 0) / 1048576) });
    else uiLog('debug', 'perf', 'heap ' + mb + 'MB (+' + delta + ')', {});
  }, 10000);
}
function uiLogNavTiming() {
  try {
    const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    if (nav) uiLog('info', 'perf', 'page load: DCL ' + Math.round(nav.domContentLoadedEventEnd || 0) + 'ms · load ' + Math.round(nav.loadEventEnd || 0) + 'ms', {});
  } catch (e) { /* 忽略 */ }
}
function uiLogApply() {
  uiLogSave();
  if (UILOG.enabled) uiLogInstallPerf();
}

// ---- 设置页「前端日志」区块读写 ----
async function uiLogLoadFiles() {
  const box = $('uilog-files');
  const dirEl = $('uilog-dir');
  if (!box) return;
  try {
    const r = await api('/ui-log?list=1');
    if (dirEl) dirEl.textContent = '目录：' + (r.dir || '—');
    const files = r.files || [];
    const total = files.reduce(function (a, f) { return a + (f.size || 0); }, 0);
    box.textContent = files.length
      ? ('日志文件（' + files.length + ' 个 / ' + Math.round(total / 1024) + 'KB）：' + files.map(function (f) { return f.name + '（' + Math.round((f.size || 0) / 1024) + 'KB）'; }).join(' · '))
      : '暂无日志文件（开启并产生日志后会出现在这里）';
  } catch (e) {
    box.textContent = '读取日志目录失败：' + ((e && e.message) || e);
  }
}
function uiLogRefreshSettings() {
  const en = $('uilog-enable');
  if (!en) return;
  en.checked = UILOG.enabled;
  if ($('uilog-level')) $('uilog-level').value = UILOG.level;
  if ($('uilog-net')) $('uilog-net').checked = UILOG.net;
  if ($('uilog-sse')) $('uilog-sse').checked = UILOG.sse;
  if ($('uilog-perf')) $('uilog-perf').checked = UILOG.perf;
  uiLogLoadFiles();
}
function initUiLogEvents() {
  const bind = function (id, key, isCheck) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', function () {
      if (isCheck) UILOG[key] = el.checked;
      else UILOG[key] = el.value;
      uiLogApply();
    });
  };
  bind('uilog-enable', 'enabled', true);
  bind('uilog-level', 'level', false);
  bind('uilog-net', 'net', true);
  bind('uilog-sse', 'sse', true);
  bind('uilog-perf', 'perf', true);
  if ($('uilog-refresh')) $('uilog-refresh').addEventListener('click', uiLogLoadFiles);
  if ($('uilog-download')) $('uilog-download').addEventListener('click', function () { window.open('/ui-log?download=1', '_blank'); });
  if ($('uilog-clear')) {
    $('uilog-clear').addEventListener('click', async function () {
      try { await post('/ui-log', { action: 'clear' }); toast('已清空 daemon 前端日志'); uiLogLoadFiles(); }
      catch (e) { toast(e.message, true); }
    });
  }
}

// ---- 启动：读配置、安装接线、页面卸载前补发 ----
uiLogLoad();
uiLogInstallConsole();
uiLogInstallErrorHooks();
uiLogInstallFetch();
uiLogInstallPerf();
window.addEventListener('load', uiLogNavTiming);
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'hidden' && UILOG.buf.length > 0) uiLogFlush();
});
window.addEventListener('pagehide', function () { if (UILOG.buf.length > 0) uiLogFlush(); });
