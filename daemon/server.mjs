// daemon/server.mjs —— 本机控制面（默认 127.0.0.1:7331）+ 设置控制台页面（/ui）
// 给油猴「同步 Daemon」推凭据；给浏览器看状态/改设置/派任务。
// 安全：跨域仅放行 站点域名 与 本机；非白名单 Origin 的写请求/预检一律 403（页面自身同源访问不受影响）。
// /run 为单队列（FIFO 串行）——同一时刻最多一个 runBook；每次 run 的选项按次传入，不改共享配置。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBookUrl } from './book-url.mjs';
import { parseWorkspaceTask } from './workspace-task.mjs';
import { PROMPT_SLOTS, DEFAULT_TEMPLATE, FORMAT_RULES } from './prompt.mjs';
import { UI_HTML } from './ui.mjs';
import { createJobQueue } from './job-queue.mjs';
import { restoreSnapshot, applyProposal } from './glossary-io.mjs';
import { exportBookSource, splitResultLines, verifyImport, alignLgResult, readImportState } from './lg-align.mjs';
import { prepareEpubImport, buildEpubReadbackManifest } from './epub-import.mjs';
import { readLgProject, prepareLgProjectImport, isLgProjectPath } from './lg-project.mjs';
import { PRESET_NAMES, presetInfo, readTextPreserveConfig } from './preserve.mjs';
import { VERSION } from './version.mjs';
import { authRequestFresh, requestAuth, isAuthRequestSatisfied, describeAuthRequest } from './auth-request.mjs';
import { tokenExpiry } from './auth-crypto.mjs';
import { createProxyFetch, normalizeProxyConfig, assertProxyConfig, curlAvailable } from './proxy.mjs';
import { resetSummaryIfBeyond } from './agent-session.mjs';
import { poolView, poolEnabled, resolveSelections, mergeSavedWorkers, mergeAuthWorkers, findWorker, normalizeWorkers, POOL_WORKER_ID } from './worker-pool.mjs';
import { PROFILES, findProfile, defaultEndpoint, modelsListUrl, parseModelsListResponse, MAGPIE_DEFAULT_ENDPOINT, MAGPIE_DEFAULT_KEY, headersFor } from './llm-protocol.mjs';

const DAEMON_DIR = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
// LG 工程库是 SQLite 主库全文（几十 MB 起，`items` 表把整本书逐段落库），与 txt/EPUB 的 20MB 不是一个量级
const UPLOAD_MAX_LG_BYTES = 512 * 1024 * 1024;

// 鉴权类错误判定：优先看错误码；消息兜底只认带上下文的写法（HTTP 401 / 状态码 401 / unauthorized / 凭据失效），
// 不能裸匹配 "401"——「第 401 行」「共 401 段」这类业务错误会被误判成登录失效并无谓触发凭据重推。
const AUTH_MSG_RE = /\bHTTP\s*401\b|状态码\s*401|\b401\s+Unauthorized\b|\bunauthorized\b|重新同步凭据|凭据失效/i;
export const isAuthError = (e, msg) => {
  if (e && (e.code === 'unauthorized' || e.code === 'forbidden')) return true;
  return AUTH_MSG_RE.test(String(msg !== undefined ? msg : ((e && e.message) || '')));
};

const CORS_BASE = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Max-Age': '600',
  // HTTPS 站点页面访问本机 daemon 走 Chrome 本地网络访问（LNA/PNA）预检：应答同意头
  'Access-Control-Allow-Private-Network': 'true',
};

const cut0 = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const sha1Buf = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

const originAllowed = (origin, extraOrigins = []) => {
  if (!origin) return true;   // curl/Node 直连（无 Origin）
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.hostname === 'n.novelia.cc') return true;   // 内置默认，不可移除
  if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.protocol === 'http:' || u.protocol === 'https:')) return true;
  for (const item of extraOrigins || []) {
    const entry = String(item || '').trim();
    if (entry === '') continue;
    if (entry === u.hostname || entry === origin) return true;
    try { if (new URL(entry).hostname === u.hostname) return true; } catch { /* 非法条目忽略 */ }
  }
  return false;
};

// UA 摘要（只记浏览器名+版本主干，用于"上次同步是谁推的"）
const uaSummary = (ua) => {
  const s = String(ua || '');
  const m = /(Edg|OPR|Chrome|Firefox|Version)\/(\d+)/.exec(s);
  if (!m) return cut0(s, 40) || '未知';
  const name = m[1] === 'Edg' ? 'Edge' : m[1] === 'OPR' ? 'Opera' : m[1] === 'Version' ? 'Safari' : m[1];
  return `${name}/${m[2]}`;
};

const maskKey = (key) => {
  const s = String(key || '');
  if (s === '') return '';
  return s.length <= 8 ? s.slice(0, 2) + '…' : s.slice(0, 4) + '…' + s.slice(-2);
};

// 站点请求传输层重试次数（config.site.retries；默认 3，0–8）
const normalizeSiteRetries = (raw) => {
  const n = Math.floor(Number(raw && raw.retries));
  return Number.isFinite(n) ? Math.max(0, Math.min(8, n)) : 3;
};

// 翻译上下文行数（config.translate.contextBefore/contextAfter；默认 0 = 关闭，0–20）
const normalizeContextLines = (raw, field) => {
  const n = Math.floor(Number(raw && raw[field]));
  return Number.isFinite(n) ? Math.max(0, Math.min(20, n)) : 0;
};

// 只读解析任务串或 bookKey 为站点客户端可用的 book 对象（不写入 store.books）
const resolvePreviewBookRef = ({ store, task = '', bookKey = '' }) => {
  const t = String(task || '').trim();
  if (t) {
    const parsed = parseWorkspaceTask(t);
    if (!parsed.supported) {
      throw Object.assign(new Error(parsed.reason || '该任务类型不支持预览'), { code: 'bad_arguments' });
    }
    const stored = store.getBook(parsed.bookKey);
    const book = stored || {
      key: parsed.bookKey,
      kind: parsed.type,
      providerId: parsed.providerId || '',
      novelId: parsed.novelId || '',
      origin: store.getConfig('origin') || '',
      title: '',
      sourceLanguage: 'JA',
    };
    return { book, parsed };
  }
  const bk = String(bookKey || '').trim();
  if (!bk) throw Object.assign(new Error('缺少 task 或 book 参数'), { code: 'bad_arguments' });
  const stored = store.getBook(bk);
  if (stored) return { book: stored, parsed: null };
  const webM = /^web:([^/]+)\/(.+)$/.exec(bk);
  if (webM) {
    return {
      book: { key: bk, kind: 'web', providerId: webM[1], novelId: webM[2], origin: store.getConfig('origin') || '', title: '', sourceLanguage: 'JA' },
      parsed: null,
    };
  }
  const wenkuM = /^wenku:(.+)$/.exec(bk);
  if (wenkuM) {
    return {
      book: { key: bk, kind: 'wenku', providerId: '', novelId: wenkuM[1], origin: store.getConfig('origin') || '', title: '', sourceLanguage: 'JA' },
      parsed: null,
    };
  }
  throw Object.assign(new Error(`未知书籍标识：${bk}`), { code: 'bad_arguments' });
};

export function startServer({ store, pipeline, glossaryPipeline, checkPipeline, scheduler, agentScheduler = null, queue, makeClient, engine, agentLoop, agentEvents, port = 7331, log = console, lgImportRunner = null, lgReadbackRunner = null, lgDirs = null, workspaceRunner = null, authSession = null, crawlerService = null, browserBridge = null, reviewService = null, onShutdown = null }) {
  // 单队列（控制面 /run 与 Agent 工具共用；未传入时按本进程管线自建）
  const jobQueue = queue || createJobQueue({
    resolveRunner: (job) => ({ glossary: glossaryPipeline, check: checkPipeline, translate: pipeline }[job]),
    log,
  });

  const llmConfig = () => store.getConfig('llm') || {};
  const isHttpUrl = (v) => { try { const u = new URL(String(v || '').trim()); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } };
  const magpieConfig = () => {
    const raw = store.getConfig('magpie');
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      endpoint: String(src.endpoint || '').trim() || MAGPIE_DEFAULT_ENDPOINT,
      key: src.key !== undefined ? String(src.key) : MAGPIE_DEFAULT_KEY,
      protocol: String(src.protocol || '').trim(),
    };
  };
  const modelsFetch = createProxyFetch({ getProxy: () => store.getConfig('proxy'), log: (m) => log.log(m) });
  const schedulerOptionsFrom = (llm) => ({
    // maxInFlight 0 = 自动伸缩（起步 4，429/503 减半，上限 16）——不能被 `|| 1` 吞成 1
    ...(llm.maxInFlight !== undefined ? { maxInFlight: Math.max(0, Math.floor(Number(llm.maxInFlight) || 0)) } : {}),
    ...(llm.rpm !== undefined ? { rpm: Math.max(0, Number(llm.rpm) || 0) } : {}),
    ...(llm.transportRetries !== undefined ? { transportRetries: Math.max(0, Number(llm.transportRetries) || 0) } : {}),
    ...(llm.maxPromptChars !== undefined ? { maxPromptChars: Math.max(1000, Number(llm.maxPromptChars) || 12000) } : {}),
    ...(llm.strictPrompt !== undefined ? { strictPrompt: llm.strictPrompt === true } : {}),
  });

  // 端点池：单池 + 停用（workerOff）。调度器拿全部启用端点；本次用哪个由 llm/agent/workspace 的 workerId 决定。
  const poolSnapshot = () => ({
    workers: store.getConfig('workers'),
    off: store.getConfig('workerOff'),
    llm: llmConfig(),
    agentLlm: (store.getConfig('agent') || {}).llm || {},
    workspace: store.getConfig('workspace') || {},
  });
  const currentSelection = () => {
    const p = poolSnapshot();
    return resolveSelections({ workers: p.workers, off: p.off, llm: p.llm, agentLlm: p.agentLlm, workspace: p.workspace });
  };
  // 端点被删/停用后把选择落到第一个启用端点；工作区失效则回「跟随翻译设置」
  const sanitizeSelections = () => {
    const sel = currentSelection();
    const llm = llmConfig();
    if ((llm.workerId || '') !== sel.translate) store.setConfig('llm', { ...llm, workerId: sel.translate });
    const cfgAgent = store.getConfig('agent') || {};
    const agentLlm = cfgAgent.llm || {};
    if ((agentLlm.workerId || '') !== sel.agent) {
      store.setConfig('agent', { ...cfgAgent, llm: { ...agentLlm, workerId: sel.agent } });
    }
    const enabledIds = new Set(poolEnabled(store.getConfig('workers'), store.getConfig('workerOff')).map((w) => w.id));
    const ws = store.getConfig('workspace') || {};
    const rawLanes = Array.isArray(ws.lanes) && ws.lanes.length > 0
      ? ws.lanes
      : [{ workerId: ws.workerId || '' }, { workerId: ws.secondaryWorkerId || '' }];
    let lanesChanged = false;
    const nextLanes = rawLanes.slice(0, 8).map((l, idx) => {
      const src = l && typeof l === 'object' ? l : {};
      let wid = String(src.workerId || '').trim();
      if (wid) {
        if (wid === POOL_WORKER_ID && enabledIds.size > 0) wid = POOL_WORKER_ID;
        else if (!enabledIds.has(wid)) wid = '';
      }
      const prevSub = Array.isArray(src.workerIds) ? src.workerIds : [];
      const nextSub = prevSub.filter((id) => enabledIds.has(id));
      if (wid !== String(src.workerId || '') || nextSub.length !== prevSub.length) lanesChanged = true;
      return { workerId: wid, ...(nextSub.length > 0 ? { workerIds: nextSub } : {}) };
    });
    while (nextLanes.length < 2) nextLanes.push({ workerId: '' });
    const fixedSeen = new Set();
    const firstEff = (nextLanes[0].workerId && nextLanes[0].workerId !== POOL_WORKER_ID)
      ? nextLanes[0].workerId
      : (nextLanes[0].workerId === POOL_WORKER_ID ? '' : sel.translate);
    if (firstEff) fixedSeen.add(firstEff);
    for (let i = 1; i < nextLanes.length; i += 1) {
      const wid = nextLanes[i].workerId;
      if (wid && wid !== POOL_WORKER_ID) {
        if (fixedSeen.has(wid)) { nextLanes[i] = { ...nextLanes[i], workerId: '' }; lanesChanged = true; }
        else fixedSeen.add(wid);
      }
    }
    const patch = {};
    const firstWid = nextLanes[0].workerId || '';
    const secondWid = nextLanes[1].workerId || '';
    if ((ws.workerId || '') !== firstWid) patch.workerId = firstWid;
    if ((ws.secondaryWorkerId || '') !== secondWid) patch.secondaryWorkerId = secondWid;
    if (lanesChanged || !Array.isArray(ws.lanes)) patch.lanes = nextLanes;
    if (Object.keys(patch).length > 0) store.setConfig('workspace', { ...ws, ...patch });
    return sel;
  };
  const applyPool = () => {
    const p = poolSnapshot();
    const pool = poolEnabled(p.workers, p.off);
    if (scheduler) scheduler.setWorkers(pool);
    if (agentScheduler) agentScheduler.setWorkers(pool);
    sanitizeSelections();
  };
  const protocolOf = (profileId) => (PROFILES.find((p) => p.id === (profileId || '')) || PROFILES[0]).protocol;
  // 端点池视图（控制台读）：key 掩码 + 协议 + 两个调度器的 per-worker 观测（请求/失败/冷却/最近使用）
  const poolForWorkspace = () => {
    const st = scheduler ? scheduler.stats() : null;
    const ag = agentScheduler ? agentScheduler.stats() : null;
    return poolView(store.getConfig('workers'), store.getConfig('workerOff')).map((w) => {
      const pick = (src) => {
        const b = src && src.byWorker ? src.byWorker[w.id] : null;
        return b ? { requests: b.requests || 0, failures: b.failures || 0, coolingMs: b.coolingMs || 0, lastAt: b.lastAt || 0 } : null;
      };
      return { ...w, key: maskKey(w.key), protocol: protocolOf(w.profile && w.profile.id), translate: pick(st), agent: pick(ag) };
    });
  };

  // @技能点名：解析文本里的技能；未知名返回错误与可用清单（发送/重发/编辑共用）
  // 查询前重扫技能目录（用户技能可被面板/沙箱运行时增改，对齐 LG「每查询现扫磁盘」）
  const agentMentions = (text) => {
    const s = String(text == null ? '' : text);
    if (!s.includes('@') || !agentLoop || !agentLoop.skills) return { skills: [] };
    try { agentLoop.skills.refresh?.(); } catch { /* 沿用上次快照 */ }
    const m = agentLoop.skills.mentions(s);
    if (m.unknown.length > 0) return { error: `未知技能：${m.unknown.join('、')}`, knownSkills: agentLoop.skills.list().map((x) => x.name) };
    return { skills: m.skills };
  };

  const serveConfig = () => store.getConfig('serve') || {};
  const extraOrigins = () => (Array.isArray(serveConfig().origins) ? serveConfig().origins : []);

  // 「从站点同步」请求标志：控制台置位 → 油猴在 /ping 里看到 → 推一次凭据（/auth 满足后清位）；
  // 5 分钟过期防陈旧请求。唯一实现在 auth-request.mjs（多写入方共用，带清单的请求不可被仅凭据降级）。
  const authReqNow = () => authRequestFresh(store);

  // LG 译文导入（GUI 与 CLI 同一套函数）：文件只在 exports/ 与 uploads/ 流转
  const lgDirsResolved = {
    exportsDir: (lgDirs && lgDirs.exportsDir) || path.join(DAEMON_DIR, 'exports'),
    uploadsDir: (lgDirs && lgDirs.uploadsDir) || path.join(DAEMON_DIR, 'uploads'),
  };
  const safeFilename = (name) => String(name || 'file').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80) || 'file';
  // 路径白名单：只允许 exports/ 与 uploads/ 下的文件（防任意文件读取）
  const resolveLgPath = (p) => {
    const abs = path.resolve(String(p || ''));
    for (const root of [lgDirsResolved.exportsDir, lgDirsResolved.uploadsDir]) {
      const rootAbs = path.resolve(root) + path.sep;
      if (abs.startsWith(rootAbs)) return abs;
    }
    return null;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const origin = req.headers.origin;
    const allowed = originAllowed(origin, extraOrigins());
    const cors = { ...CORS_BASE, ...(allowed && origin ? { 'Access-Control-Allow-Origin': origin } : (allowed ? { 'Access-Control-Allow-Origin': '*' } : {})) };
    const send = (code, obj) => { res.writeHead(code, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };
    const html = (code, text) => {
      res.writeHead(code, { ...cors, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
    };

    if (!allowed) {
      if (req.method === 'OPTIONS' || req.method === 'POST') { send(403, { ok: false, error: `Origin 不在白名单：${origin}` }); return; }
    }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new Error('请求体不是合法 JSON'); }
    };

    try {
      if (req.method === 'GET' && (url.pathname === '/ui' || url.pathname === '/')) {
        html(200, UI_HTML);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/ping') {
        // pendingAuth：控制台请求了「从站点同步」，等油猴下次探测时推凭据（免凭据接口，别泄露别的）
        // pendingAuthWorkers：这次请求是否连带站点翻译器清单（默认 false = 只刷 token，不动端点池）
        // pendingWorkspace：控制台请求了「同步工作区」，油猴即使指纹未变也强推一次 workspace-gpt 快照
        const authReq = authReqNow();
        const wsOps = workspaceRunner ? workspaceRunner.opsStatus() : null;
        send(200, {
          ok: true, name: 'ntr-daemon', port, version: VERSION,
          pendingAuth: Boolean(authReq),
          pendingAuthWorkers: Boolean(authReq && authReq.withWorkers),
          pendingWorkspace: Boolean(workspaceRunner && workspaceRunner.pendingSync()),
          pendingWorkspaceOps: wsOps ? Number(wsOps.pending) || 0 : 0,
          workspaceRunning: Boolean(workspaceRunner && workspaceRunner.running),
          browserBridgeActive: Boolean(browserBridge && browserBridge.pendingCount && browserBridge.pendingCount() > 0),
          crawler: crawlerService ? crawlerService.status() : null,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const reviewCounts = store.reviewCountsByBook();
        const books = store.listBooks().map((b) => ({
          ...b,
          progress: store.listProgress(b.key).length,
          reviews: reviewCounts[b.key] || { pending: 0 },
        }));
        send(200, {
          ok: true,
          version: VERSION,
          books,
          reviewSummary: store.reviewSummary(),
          runs: store.listRuns(10),
          metrics: store.metricsSummary().slice(-6),
          queue: jobQueue.list().slice(-20),
          llm: scheduler ? scheduler.stats() : null,
          llmAgent: agentScheduler ? agentScheduler.stats() : null,
          usage: store.usageTotals(),
          lastSync: store.getConfig('lastSync') || null,
          workspace: workspaceRunner ? {
            running: workspaceRunner.running,
            stopping: workspaceRunner.stopping,
            currentTask: workspaceRunner.currentTask,
            currentTasks: workspaceRunner.currentTasks,
            lanes: workspaceRunner.lanes.map((l) => ({
              index: l.index, running: l.running, stopping: l.stopping, currentTask: l.currentTask,
            })),
            stats: store.workspaceJobStats(),
          } : null,
          serve: { port, ...serveConfig() },
          proxy: normalizeProxyConfig(store.getConfig('proxy')),
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/settings') {
        const cfgAgent = store.getConfig('agent') || {};
        send(200, {
          ok: true,
          settings: {
            llm: llmConfig(),
            agent: { ...cfgAgent, workers: undefined },
            origin: store.getConfig('origin') || 'https://n.novelia.cc',
            tokenSet: Boolean(store.getConfig('token')),
            workers: poolForWorkspace(),
            // 当前生效选择：translate/agent 各一个端点，workspace 为工作区覆盖（空 = 跟随翻译）
            selection: currentSelection(),
            // 设置页渲染「接口格式 / 思考强度」下拉与默认端点用（形状同 llm-protocol 的 PROFILES）
            workerProfiles: PROFILES.map((p) => ({ ...p, endpoint: defaultEndpoint(p.id) })),
            lastSync: store.getConfig('lastSync') || null,
            authRequest: authReqNow(),
            serve: { port, ...serveConfig() },
            proxy: normalizeProxyConfig(store.getConfig('proxy')),
            site: { retries: normalizeSiteRetries(store.getConfig('site')) },
            translate: {
              contextBefore: normalizeContextLines(store.getConfig('translate'), 'contextBefore'),
              contextAfter: normalizeContextLines(store.getConfig('translate'), 'contextAfter'),
            },
            textPreserve: { ...readTextPreserveConfig(store), presets: presetInfo() },
            auth: authSession ? authSession.status() : null,
            crawler: crawlerService ? crawlerService.status() : null,
            magpie: (() => {
              const m = magpieConfig();
              return { endpoint: m.endpoint, protocol: m.protocol, key: maskKey(m.key), keySet: Boolean(m.key) };
            })(),
          },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/settings') {
        const body = await readBody();
        if (Array.isArray(body.workers)) {
          const seenIds = new Set();
          for (const w of normalizeWorkers(body.workers)) {
            if (seenIds.has(w.id)) {
              send(400, { ok: false, error: `端点名称重复：${w.id}（请修改名称或模型名使其唯一）` });
              return;
            }
            seenIds.add(w.id);
          }
        }
        if (body.serve && typeof body.serve === 'object' && body.serve.port !== undefined) {
          const portNum = Number(body.serve.port);
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            send(400, { ok: false, error: '端口必须是 1–65535 之间的整数' });
            return;
          }
        }
        if (body.magpie && typeof body.magpie === 'object' && body.magpie.endpoint !== undefined) {
          const ep = String(body.magpie.endpoint || '').trim();
          if (ep && !isHttpUrl(ep)) {
            send(400, { ok: false, error: 'Magpie 地址不合法（须为 http:// 或 https://）' });
            return;
          }
        }
        if (body.magpie && typeof body.magpie === 'object') {
          const prevM = magpieConfig();
          const nextEp = body.magpie.endpoint !== undefined ? String(body.magpie.endpoint || '').trim() : prevM.endpoint;
          const nextProto = body.magpie.protocol !== undefined ? String(body.magpie.protocol || '').trim() : prevM.protocol;
          const rawKey = body.magpie.key !== undefined ? String(body.magpie.key || '') : undefined;
          const nextKey = rawKey === undefined || rawKey === '' || rawKey.includes('…') ? prevM.key : rawKey;
          store.setConfig('magpie', { endpoint: nextEp || MAGPIE_DEFAULT_ENDPOINT, key: nextKey, protocol: nextProto });
        }
        if (body.llm && typeof body.llm === 'object') {
          const merged = { ...llmConfig(), ...body.llm };
          store.setConfig('llm', merged);
          if (scheduler) scheduler.setOptions(schedulerOptionsFrom(merged));
        }
        // 端点池：workers（整池保存）+ workerOff（工作区页的启用开关只提交单 id 增量；
        // 整池保存时以本次提交为准，false 才能清掉旧的停用状态）
        const curOff = store.getConfig('workerOff') || {};
        let off = curOff;
        if (body.workerOff && typeof body.workerOff === 'object') {
          off = Array.isArray(body.workers) ? { ...body.workerOff } : { ...curOff, ...body.workerOff };
        }
        if (Array.isArray(body.workers)) {
          const merged = mergeSavedWorkers({
            incoming: body.workers,
            existing: store.getConfig('workers'),
            off: curOff,
            workerOff: off,
            magpieKey: magpieConfig().key || MAGPIE_DEFAULT_KEY,
          });
          store.setConfig('workers', merged.workers);
          off = merged.off;
        }
        if (Array.isArray(body.workers) || body.workerOff) {
          store.setConfig('workerOff', off);
          applyPool();
        }
        if (body.agent && typeof body.agent === 'object') {
          const cfgAgent = store.getConfig('agent') || {};
          const incoming = { ...body.agent, workers: undefined };   // 助手池已并入单池，不再单独存
          if (incoming.llm && typeof incoming.llm === 'object') {
            incoming.llm = { ...(cfgAgent.llm || {}), ...incoming.llm };
            if (agentScheduler) agentScheduler.setOptions(schedulerOptionsFrom(incoming.llm));
          }
          const merged = { ...cfgAgent, ...incoming, workers: [] };
          store.setConfig('agent', merged);
          if (agentLoop && agentLoop.setOptions) agentLoop.setOptions(merged);
        }
        // 选择项（llm.workerId / agent.llm.workerId / workspace.workerId）保存后统一校验；
        // 端点被删/停用时落到第一个启用端点（工作区回到「跟随翻译」）
        if (body.llm || body.agent || Array.isArray(body.workers) || body.workerOff) sanitizeSelections();
        if (typeof body.origin === 'string' && body.origin.trim() !== '') store.setConfig('origin', body.origin.trim());
        if (body.serve && typeof body.serve === 'object') {
          const cur = serveConfig();
          const next = { ...cur };
          if (body.serve.port !== undefined) {
            const portNum = Math.floor(Number(body.serve.port));
            if (Number.isFinite(portNum) && portNum >= 1 && portNum <= 65535) next.port = portNum;
          }
          if (Array.isArray(body.serve.origins)) {
            next.origins = body.serve.origins.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 32);
          }
          store.setConfig('serve', next);
        }
        if (body.site && typeof body.site === 'object') {
          const cur = store.getConfig('site') || {};
          const n = Math.floor(Number(body.site.retries));
          if (Number.isFinite(n)) {
            // 站点请求传输层重试次数（墙内代理链路抖动大时加档；0=不重试，上限 8）
            store.setConfig('site', { ...cur, retries: Math.max(0, Math.min(8, n)) });
          }
        }
        if (body.translate && typeof body.translate === 'object') {
          const cur = store.getConfig('translate') || {};
          const next = { ...cur };
          // 相邻段上下文行数（0 = 关闭；0–20）。管线每轮现读，保存即生效
          for (const field of ['contextBefore', 'contextAfter']) {
            if (body.translate[field] === undefined) continue;
            const n = Math.floor(Number(body.translate[field]));
            if (Number.isFinite(n)) next[field] = Math.max(0, Math.min(20, n));
          }
          store.setConfig('translate', next);
        }
        if (body.textPreserve && typeof body.textPreserve === 'object') {
          const cur = store.getConfig('textPreserve') || {};
          const raw = String(body.textPreserve.preset || '');
          const preset = raw === 'none' || PRESET_NAMES.includes(raw) ? raw : 'base';   // 非法值回退 base
          store.setConfig('textPreserve', { ...cur, preset });
        }
        if (body.proxy && typeof body.proxy === 'object') {
          let next;
          try { next = assertProxyConfig(body.proxy); } catch (e) { send(400, { ok: false, error: e.message }); return; }
          store.setConfig('proxy', next);   // 每次请求现读 → 立即生效，无需重启
        }
        log.log('[settings] 设置已更新');
        send(200, { ok: true });
        return;
      }
      // 端点改名：id 是停用表与三个选择键（llm/agent.llm/workspace）的关联键，
      // 必须原子迁移，否则改名后选择落空、停用态丢失。
      if (req.method === 'POST' && url.pathname === '/settings/rename-worker') {
        const body = await readBody();
        const from = String(body.from || '').trim();
        const to = String(body.to || '').trim().slice(0, 200);
        const workers = store.getConfig('workers') || [];
        const src = workers.find((w) => w && w.id === from);
        if (!from || !to) { send(400, { ok: false, error: '缺少 from/to' }); return; }
        if (!src) { send(404, { ok: false, error: `端点不存在：${from}` }); return; }
        if (to === from) { send(200, { ok: true, unchanged: true }); return; }
        if (workers.some((w) => w && w.id === to)) { send(409, { ok: false, error: `已存在同名端点：${to}` }); return; }
        const renamed = workers.map((w) => (w.id === from ? { ...w, id: to } : w));
        let off = store.getConfig('workerOff') || {};
        if (off[from] === true) { off = { ...off, [from]: undefined, [to]: true }; }
        const fix = (id) => (id === from ? to : id);
        const llm = llmConfig();
        if (llm.workerId === from) store.setConfig('llm', { ...llm, workerId: to });
        const cfgAgent = store.getConfig('agent') || {};
        const agentLlm = cfgAgent.llm || {};
        if (agentLlm.workerId === from) store.setConfig('agent', { ...cfgAgent, llm: { ...agentLlm, workerId: to } });
        const ws = store.getConfig('workspace') || {};
        const wsHasRef = ws.workerId === from || ws.secondaryWorkerId === from
          || (Array.isArray(ws.lanes) && ws.lanes.some((l) => l && (l.workerId === from || (Array.isArray(l.workerIds) && l.workerIds.includes(from)))));
        if (wsHasRef) {
          const nextLanes = Array.isArray(ws.lanes)
            ? ws.lanes.map((l) => (l && typeof l === 'object' ? {
              ...l,
              workerId: fix(l.workerId),
              ...(Array.isArray(l.workerIds) ? { workerIds: l.workerIds.map(fix) } : {}),
            } : l))
            : undefined;
          store.setConfig('workspace', {
            ...ws,
            workerId: fix(ws.workerId),
            secondaryWorkerId: fix(ws.secondaryWorkerId),
            ...(nextLanes ? { lanes: nextLanes } : {}),
          });
        }
        store.setConfig('workers', renamed);
        store.setConfig('workerOff', off);
        applyPool();
        log.log(`[settings] 端点改名：${from} → ${to}（选择键/停用态已迁移）`);
        send(200, { ok: true, from, to, selection: currentSelection() });
        return;
      }
      // 代理探测：同一目标跑两次（直连 / 走代理），供控制台「测试」按钮判断是否被墙
      if (req.method === 'POST' && url.pathname === '/proxy/test') {
        const body = await readBody();
        let cfg;
        try { cfg = assertProxyConfig(body.proxy === undefined ? store.getConfig('proxy') : body.proxy); } catch (e) { send(400, { ok: false, error: e.message }); return; }
        let target;
        try { target = new URL(String(body.targetUrl || store.getConfig('origin') || 'https://n.novelia.cc')); } catch { send(400, { ok: false, error: 'targetUrl 不是合法 URL' }); return; }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') { send(400, { ok: false, error: 'targetUrl 只支持 http:// 或 https://' }); return; }
        const probe = async (fetchImpl) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          const started = Date.now();
          try {
            const res = await fetchImpl(target.href, { method: 'GET', signal: controller.signal, redirect: 'manual' });
            return { ok: true, status: res.status, ms: Date.now() - started };
          } catch (e) {
            const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')));
            const cause = e && e.cause && e.cause.code ? e.cause.code : null;
            return { ok: false, ms: Date.now() - started, error: aborted ? '超时（8s）' : (cause || String((e && e.message) || e)) };
          } finally { clearTimeout(timer); }
        };
        const [direct, proxied] = await Promise.all([
          probe((...args) => globalThis.fetch(...args)),
          probe(createProxyFetch({ getProxy: () => cfg, log: (m) => log.log(m) })),
        ]);
        send(200, { ok: true, target: target.href, config: cfg, direct, proxied, curlFallback: cfg.curlFallback !== false, curlAvailable: curlAvailable() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rules') {
        send(200, {
          ok: true,
          rules: store.listRules(url.searchParams.get('book') || ''),
          textPreserve: { ...readTextPreserveConfig(store), presets: presetInfo() },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rules') {
        const body = await readBody();
        if (body.action === 'add') {
          if (!body.kind || !body.pattern) { send(400, { ok: false, error: '缺少 kind/pattern' }); return; }
          if (!['text_preserve', 'pre_replacement', 'post_replacement'].includes(body.kind)) { send(400, { ok: false, error: 'kind 不合法' }); return; }
          const id = store.addRule({
            bookKey: String(body.bookKey || ''),
            kind: body.kind,
            pattern: String(body.pattern),
            replacement: body.replacement === undefined ? '' : String(body.replacement),
            regex: body.regex ? 1 : 0,
            case_sensitive: body.case_sensitive ? 1 : 0,
            enabled: body.enabled === false ? 0 : 1,
            priority: Number(body.priority) || 100,
          });
          send(200, { ok: true, id });
          return;
        }
        if (body.action === 'toggle') { store.setRuleEnabled(Number(body.id), body.enabled !== false); send(200, { ok: true }); return; }
        if (body.action === 'delete') { store.deleteRule(Number(body.id)); send(200, { ok: true }); return; }
        send(400, { ok: false, error: '未知 action' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/prompts') {
        const book = url.searchParams.get('book') || '';
        send(200, { ok: true, rows: store.listPrompts(book), defaults: DEFAULT_TEMPLATE, formatRules: FORMAT_RULES, slots: PROMPT_SLOTS });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/prompts') {
        const body = await readBody();
        const book = String(body.bookKey || '');
        if (body.action === 'clear') {
          if (!PROMPT_SLOTS.includes(body.slot)) { send(400, { ok: false, error: 'slot 不合法' }); return; }
          store.clearPrompt(book, body.slot);
          send(200, { ok: true });
          return;
        }
        if (body.action === 'clear-all') {
          for (const slot of PROMPT_SLOTS) store.clearPrompt(book, slot);
          send(200, { ok: true });
          return;
        }
        if (!PROMPT_SLOTS.includes(body.slot)) { send(400, { ok: false, error: 'slot 不合法' }); return; }
        store.setPrompt(book, body.slot, String(body.text == null ? '' : body.text));
        send(200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/books') {
        const body = await readBody();
        if (body.action === 'add') {
          const raw = String(body.url || '').trim();
          const info = parseBookUrl(raw);
          const origin = (() => { try { return new URL(raw).origin; } catch { return undefined; } })();
          store.upsertBook({ ...info, origin, title: '' });
          log.log(`[books] 已登记 ${info.key}`);
          send(200, { ok: true, key: info.key });
          return;
        }
        if (body.action === 'forget') {
          store.forgetBook(String(body.key || ''));
          log.log(`[books] 已忘记 ${body.key}`);
          send(200, { ok: true });
          return;
        }
        send(400, { ok: false, error: '未知 action' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/runs') {
        const id = Number(url.searchParams.get('id') || 0);
        if (id > 0) {
          const item = jobQueue.get(id);
          send(item ? 200 : 404, item ? { ok: true, run: item } : { ok: false, error: 'run 不存在' });
          return;
        }
        send(200, { ok: true, runs: jobQueue.list().slice(-20).reverse() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/progress') {
        send(200, { ok: true, progress: store.listProgress(url.searchParams.get('book') || '') });
        return;
      }
      // ---- 审校队列（Agent 只提案；/reviews/apply 是唯一站点写入口，人工确认后触发） ----
      if (url.pathname.startsWith('/reviews')) {
        if (!reviewService) { send(500, { ok: false, error: '审校服务未装配' }); return; }
        const num = (name, def, lo, hi) => {
          if (!url.searchParams.has(name)) return def;
          const n = Number(url.searchParams.get(name));
          return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : def;
        };
        try {
          if (req.method === 'GET' && url.pathname === '/reviews') {
            const data = reviewService.list({
              book: url.searchParams.get('book') || '',
              state: url.searchParams.get('state') || 'pending',
              source: url.searchParams.get('source') || '',
              q: url.searchParams.get('q') || '',
              limit: num('limit', 200, 1, 1000),
              offset: num('offset', 0, 0, Number.MAX_SAFE_INTEGER),
            });
            send(200, { ok: true, ...data });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/reviews/context') {
            const data = await reviewService.context({
              id: url.searchParams.get('id') || 0,
              book: url.searchParams.get('book') || '',
              chapterId: url.searchParams.get('chapterId') || '',
              volumeId: url.searchParams.get('volumeId') || '',
              translator: url.searchParams.get('translator') || 'gpt',
              // 不带 line 时让服务层按审校项的 lineNo 推导（不要硬塞 1 覆盖行号）
              ...(url.searchParams.has('line') ? { line: num('line', 1, 1, Number.MAX_SAFE_INTEGER) } : {}),
              radius: num('radius', 3, 0, 10),
            });
            send(200, { ok: true, ...data });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/reviews/edit') {
            const body = await readBody();
            send(200, { ok: true, ...reviewService.editText({ id: body.id, text: body.text }) });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/reviews/propose') {
            const body = await readBody();
            const { book } = resolvePreviewBookRef({ store, task: body.task, bookKey: body.book });
            // 本次请求才登记的书：提案失败（站点读不到/行号越界等）要撤回，别在书库里留空标题孤儿
            const registeredNow = !store.getBook(book.key);
            if (registeredNow) store.upsertBook(book);
            const source = ['manual', 'check'].includes(body.source) ? body.source : 'manual';
            let result;
            try {
              result = await reviewService.propose({
                book: book.key,
                chapterId: body.chapterId,
                volumeId: body.volumeId || '',
                translator: body.translator || 'gpt',
                edits: body.edits,
                full: body.full,
                source,
                note: String(body.note || '工作区预览手工提案'),
              });
            } catch (e) {
              if (registeredNow) { try { store.forgetBook(book.key); } catch { /* 撤回失败不掩盖原错误 */ } }
              throw e;
            }
            send(200, { ok: true, ...result });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/reviews/decide') {
            const body = await readBody();
            const decision = String(body.decision || '');
            if (!['reject', 'reopen'].includes(decision)) { send(400, { ok: false, error: 'decision 必须是 reject 或 reopen' }); return; }
            const result = decision === 'reject' ? reviewService.reject({ ids: body.ids }) : reviewService.reopen({ ids: body.ids });
            send(200, { ok: true, ...result });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/reviews/apply') {
            const body = await readBody();
            const results = await reviewService.apply({ ids: body.ids, force: body.force === true });
            send(200, { ok: true, results });
            return;
          }
        } catch (e) {
          const code = (e && e.code) || 'review_error';
          const msg = String((e && e.message) || e);
          const isAuth = isAuthError(e, msg) && code !== 'forbidden';
          if (isAuth) { try { requestAuth(store, { withWorkers: false, ua: 'daemon/review' }); } catch { } }
          const badCodes = new Set(['bad_arguments', 'not_found', 'book_not_found', 'too_many', 'chapter_empty', 'bad_site_contract', 'line_out_of_range', 'line_count_mismatch', 'text_too_long', 'site_read_failed']);
          send(isAuth ? 401 : (badCodes.has(code) ? 400 : 500), { ok: false, error: msg, code, ...(isAuth ? { needAuth: true } : {}) });
          return;
        }
        send(404, { ok: false, error: '未知审校接口' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/proposals') {
        send(200, { ok: true, proposals: store.listProposals(url.searchParams.get('book')) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/warnings') {
        const book = String(url.searchParams.get('book') || '');
        if (!book) { send(400, { ok: false, error: '缺少 book' }); return; }
        const code = String(url.searchParams.get('code') || '');
        const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get('limit')) || 200));
        send(200, {
          ok: true,
          summary: store.warningSummary(book),
          warnings: store.listWarnings(book, { code, limit }),
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/snapshots') {
        send(200, { ok: true, snapshots: store.listSnapshots(url.searchParams.get('book') || '') });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/snapshots/restore') {
        const body = await readBody();
        const book = store.getBook(String(body.book || ''));
        if (!book) { send(400, { ok: false, error: 'book 不存在' }); return; }
        if (!makeClient) { send(500, { ok: false, error: 'makeClient 未装配' }); return; }
        const result = await restoreSnapshot({ store, client: makeClient(book), book, snapshotId: body.snapshotId });
        send(200, { ok: true, ...result });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/proposals/close') {
        const body = await readBody();
        const proposal = store.getProposal(body.id);
        if (!proposal) { send(404, { ok: false, error: '提案不存在' }); return; }
        store.setProposalStatus(proposal.id, String(body.status || 'closed'));
        send(200, { ok: true, id: proposal.id, status: String(body.status || 'closed') });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/proposals/apply') {
        const body = await readBody();
        const proposal = store.getProposal(body.id);
        if (!proposal) { send(404, { ok: false, error: '提案不存在' }); return; }
        const book = store.getBook(String(body.book || proposal.bookKey || ''));
        if (!book) { send(400, { ok: false, error: 'book 不存在（提案缺 bookKey 时需传 book）' }); return; }
        if (!makeClient || !engine) { send(500, { ok: false, error: 'makeClient/engine 未装配' }); return; }
        const result = await applyProposal({ store, client: makeClient(book), book, proposal, engine });
        if (result.applied > 0) store.setProposalStatus(proposal.id, 'applied');
        send(200, { ok: true, ...result });
        return;
      }
      // 控制台「从站点同步」：置一条同步请求，油猴下次探测（≤5s）看到 pendingAuth 就推一次凭据
      // withWorkers=true 才会连带站点翻译器清单（端点池区块的「导入翻译器」专用）；
      // 缺省/其它入口一律只刷 token（否则 401 自愈会把设置页里改过的端点池整表覆盖）。
      // 多写入方共用 requestAuth：同一窗口内已挂起的 withWorkers 请求不会被这次仅凭据请求降级。
      if (req.method === 'POST' && url.pathname === '/auth/request') {
        let body = {};
        try { body = await readBody(); } catch { body = {}; }   // 空 body/坏 JSON 按「仅凭据」处理，别 500
        const record = requestAuth(store, { withWorkers: (body || {}).withWorkers === true, ua: uaSummary(req.headers['user-agent']) });
        log.log(`[auth] 已请求站点页面同步${describeAuthRequest(record)}（等待推送）`);
        send(200, { ok: true, at: record.at, withWorkers: record.withWorkers });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/auth/status') {
        send(200, { ok: true, auth: authSession ? authSession.status() : { configured: false } });
        return;
      }
      // 自动续期开关：勾选即保存，不再必须点「保存并登录」
      if (req.method === 'POST' && url.pathname === '/auth/config') {
        if (!authSession) { send(503, { ok: false, error: '自动续期未装配' }); return; }
        const body = await readBody();
        const auth = authSession.setAutoRefresh(body.autoRefresh === true);
        send(200, { ok: true, auth });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auth/login') {
        if (!authSession) { send(503, { ok: false, error: '自动续期未装配' }); return; }
        const body = await readBody();
        try {
          const result = await authSession.login({ username: body.username, password: body.password, autoRefresh: body.autoRefresh });
          send(200, { ok: true, ...result, auth: authSession.status() });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err), auth: authSession.status() });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auth/refresh') {
        if (!authSession) { send(503, { ok: false, error: '自动续期未装配' }); return; }
        await readBody();
        try {
          const result = await authSession.refresh({ forceLogin: true });
          send(200, { ok: true, ...result, auth: authSession.status() });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err), auth: authSession.status() });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auth/clear') {
        if (!authSession) { send(503, { ok: false, error: '自动续期未装配' }); return; }
        await readBody();
        const result = authSession.clear();
        send(200, { ok: true, ...result, auth: authSession.status() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/crawler/status') {
        send(200, { ok: true, crawler: crawlerService ? crawlerService.status() : { loaded: false }, bridge: browserBridge ? browserBridge.status() : null });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/crawler/config') {
        if (!crawlerService) { send(503, { ok: false, error: '爬虫服务未装配' }); return; }
        const body = await readBody();
        try {
          const cfg = await crawlerService.configure({ modulePath: body.modulePath, transport: body.transport });
          send(200, { ok: true, config: cfg, crawler: crawlerService.status() });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err), crawler: crawlerService.status() });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/crawler/reload') {
        if (!crawlerService) { send(503, { ok: false, error: '爬虫服务未装配' }); return; }
        await readBody();
        try {
          await crawlerService.reload();
          send(200, { ok: true, crawler: crawlerService.status() });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err), crawler: crawlerService.status() });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/browser/hello') {
        if (!browserBridge) { send(503, { ok: false, error: '浏览器通道未装配' }); return; }
        const body = await readBody();
        send(200, { ok: true, bridge: browserBridge.hello(body || {}) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/browser/next') {
        if (!browserBridge) { send(503, { ok: false, error: '浏览器通道未装配' }); return; }
        const wait = Math.max(0, Math.min(30000, Math.floor(Number(url.searchParams.get('wait')) || 20000)));
        const item = await browserBridge.next(wait);
        if (!item) { res.writeHead(204, cors); res.end(); return; }
        send(200, { ok: true, request: item });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/browser/result') {
        if (!browserBridge) { send(503, { ok: false, error: '浏览器通道未装配' }); return; }
        const body = await readBody();
        try {
          browserBridge.resolve(body || {});
          send(200, { ok: true });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/auth') {
        const body = await readBody();
        if (body.token) {
          const currentExp = tokenExpiry(store.getConfig('token'));
          const incomingExp = tokenExpiry(body.token);
          if (authSession) {
            // 有 authSession 时，JWT 严格由 acceptPushedToken 按 exp 仲裁；被拒时绝不覆盖已有有效 JWT
            if (!authSession.acceptPushedToken(body.token) && !currentExp && !incomingExp) {
              store.setConfig('token', body.token);
            }
          } else if (!(currentExp > 0 && (!incomingExp || incomingExp <= currentExp + 60 * 1000))) {
            store.setConfig('token', body.token);
          }
        }
        if (body.origin) store.setConfig('origin', body.origin);
        // 站点清单为准（连 profile/concurrency 一起），但停用是 daemon 独有的概念，只按 id 沿用
        if (Array.isArray(body.workers)) {
          const merged = mergeAuthWorkers({
            incoming: body.workers,
            existing: store.getConfig('workers'),
            off: store.getConfig('workerOff'),
          });
          store.setConfig('workers', merged.workers);
          store.setConfig('workerOff', merged.off);
          applyPool();   // 热更新 + 选择项校验，无需重启
        }
        // 同步来源可观测：只记元数据，不记 token；mode 区分手动点按与油猴自动同步
        const authReq = authReqNow();
        const prevSync = store.getConfig('lastSync') || {};
        const workersCount = Array.isArray(body.workers) ? body.workers.length : null;
        store.setConfig('lastSync', {
          at: Date.now(),
          origin: String(body.origin || ''),
          ua: uaSummary(req.headers['user-agent']),
          workersCount,
          // 只有真的带了清单的推送才推进 lastWorkersAt：控制台「导入翻译器」按它判断「清单已到」。
          // 只看 lastSync.at 会被随后插入的仅凭据推送覆盖成 workersCount=null（假阴性）。
          lastWorkersAt: workersCount == null ? (Number(prevSync.lastWorkersAt) || null) : Date.now(),
          lastWorkersCount: workersCount == null ? (prevSync.lastWorkersCount == null ? null : prevSync.lastWorkersCount) : workersCount,
          tokenSet: Boolean(body.token),
          mode: body.auto === true ? 'auto' : 'manual',
        });
        // 「推送已到」≠「请求已满足」：挂起的是「凭据 + 翻译器清单」而这次只带了 token 时，
        // 保留请求等下一次（TTL 兜底），否则用户的「导入翻译器」会被一次自动同步静默吞掉。
        if (isAuthRequestSatisfied(authReq, body.workers)) {
          store.setConfig('authRequest', null);
        } else {
          log.log(`[auth] 本次推送未携带翻译器清单，保留 ${describeAuthRequest(authReq)} 请求等待下一次推送`);
        }
        log.log('[auth] ' + (Array.isArray(body.workers) ? `凭据 + ${body.workers.length} 个翻译器已更新` : '凭据已更新（未携带翻译器清单）'));
        send(200, {
          ok: true,
          workers: Array.isArray(body.workers) ? body.workers.length : undefined,
          requestPending: Boolean(authReqNow()),
        });
        return;
      }
      // 远程模型目录拉取（支持 Magpie / OpenAI / Responses / Anthropic / Gemini；按已存端点继承掩码 key）
      if (req.method === 'POST' && url.pathname === '/models/list') {
        const body = await readBody();
        const saved = body.id ? findWorker(store.getConfig('workers'), body.id) : null;
        const copySrc = (!saved && body.copyKeyFrom) ? findWorker(store.getConfig('workers'), body.copyKeyFrom) : null;
        const endpoint = String(body.endpoint || (saved && saved.endpoint) || '').trim();
        if (!endpoint || !isHttpUrl(endpoint)) {
          send(400, { ok: false, error: 'API 端点为空或不合法（须为 http:// 或 https://）' });
          return;
        }
        const profileId = body.profileId !== undefined
          ? String(body.profileId || '')
          : (saved && saved.profile ? saved.profile.id : '');
        const protocol = findProfile(profileId).protocol;
        const rawKey = body.key !== undefined ? String(body.key || '') : '';
        const needInherit = rawKey === '' || rawKey.includes('…');
        const effectiveKey = !needInherit
          ? rawKey
          : ((saved && saved.key)
            ? saved.key
            : ((copySrc && copySrc.key) ? copySrc.key : (body.useMagpieSavedKey === true ? (magpieConfig().key || MAGPIE_DEFAULT_KEY) : '')));
        const targetUrl = modelsListUrl(endpoint, protocol);
        const headers = headersFor(
          protocol,
          effectiveKey || 'no_key_required',
          endpoint,
          { id: body.id || 'models-list', endpoint, model: '', key: effectiveKey || '' },
        );
        delete headers['Content-Type'];
        const timeoutMs = Math.min(20000, Math.max(2000, Math.floor(Number(body.timeoutMs) || 8000)));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const started = Date.now();
        try {
          const res = await modelsFetch(targetUrl, { method: 'GET', headers, signal: controller.signal });
          const text = await res.text();
          let data = null;
          try { data = JSON.parse(text); } catch { data = null; }
          if (!res.ok) {
            const errMsg = (data && ((data.error && data.error.message) || data.message || (typeof data.error === 'string' ? data.error : '')))
              || cut0(text.trim(), 200)
              || `HTTP ${res.status}`;
            send(200, { ok: false, status: res.status, error: `HTTP ${res.status}：${errMsg}`, url: targetUrl, protocol, latencyMs: Date.now() - started });
            return;
          }
          if (!data || typeof data !== 'object') {
            send(200, { ok: false, status: res.status, error: '返回不是合法 JSON（确认接口地址是否完整，例如是否需要 /v1）', url: targetUrl, protocol, latencyMs: Date.now() - started });
            return;
          }
          const models = parseModelsListResponse(data);
          send(200, { ok: true, models, count: models.length, url: targetUrl, protocol, latencyMs: Date.now() - started });
        } catch (e) {
          const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')));
          const cause = e && e.cause && e.cause.code ? e.cause.code : '';
          const msg = aborted
            ? `请求超时（${Math.round(timeoutMs / 1000)}s）`
            : (cause === 'ECONNREFUSED' ? `连接被拒绝（${targetUrl}，服务是否已启动？）` : (cause || String((e && e.message) || e)));
          send(200, { ok: false, status: 0, error: msg, url: targetUrl, protocol, latencyMs: Date.now() - started });
        } finally {
          clearTimeout(timer);
        }
        return;
      }
      // 翻译器测试（设置/工作区页「测试」按钮）：点名直发一次，停用/池外的也能测；
      // 传 worker 对象则不查池直测（批量添加/未保存的新卡片先用后存）
      if (req.method === 'POST' && url.pathname === '/workspace/test-worker') {
        const body = await readBody();
        let w = null;
        if (body.worker && typeof body.worker === 'object') {
          const raw = { ...body.worker };
          if ((!raw.key || String(raw.key).includes('…')) && body.id) {
            const saved = findWorker(store.getConfig('workers'), body.id);
            if (saved && saved.key) raw.key = saved.key;
            if (!raw.id && saved) raw.id = saved.id;
          }
          if ((!raw.key || String(raw.key).includes('…')) && raw.copyKeyFrom) {
            const src = findWorker(store.getConfig('workers'), raw.copyKeyFrom);
            if (src && src.key) raw.key = src.key;
          }
          if ((!raw.key || String(raw.key).includes('…')) && raw.useMagpieKey === true) {
            raw.key = magpieConfig().key || MAGPIE_DEFAULT_KEY;
          }
          w = normalizeWorkers([raw])[0] || null;
        } else {
          w = findWorker(store.getConfig('workers'), body.id);
        }
        if (!w) {
          send(404, { ok: false, error: body.worker && typeof body.worker === 'object' ? '端点不合法（缺少 API 端点）' : '翻译器不存在' });
          return;
        }
        const pool = poolSnapshot();
        const inPool = poolEnabled(pool.workers, pool.off).some((x) => x.id === w.id);
        const target = (inPool && scheduler) || agentScheduler || scheduler;
        if (!target) { send(503, { ok: false, error: '调度器未装配' }); return; }
        const r = await target.testWorker(w, [{ role: 'user', content: 'ping' }]);
        send(200, {
          ok: r.ok === true,
          error: String(r.error || ''),
          content: String(r.content || '').slice(0, 300),
          latencyMs: Number(r.latencyMs) || 0,
          model: w.model,
          protocol: r.protocol || (PROFILES.find((p) => p.id === w.profile.id) || PROFILES[0]).protocol,
          workerId: w.id,
          unsaved: body.worker && typeof body.worker === 'object' ? true : undefined,
        });
        return;
      }
      // ---- 移植的串行 GPT 工作区（站点快照单向同步 + daemon 持久队列）----
      const fullWorkspaceState = () => {
        const llmNow = llmConfig();
        return {
          ...workspaceRunner.state(),
          pool: poolForWorkspace(),
          selection: currentSelection(),
          auth: authSession ? authSession.status() : null,
          llm: {
            maxInFlight: scheduler
              ? Number(scheduler.options.maxInFlight) || 0
              : (llmNow.maxInFlight === undefined ? 1 : Number(llmNow.maxInFlight)),
          },
        };
      };
      if (req.method === 'GET' && url.pathname === '/workspace') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        send(200, { ok: true, ...fullWorkspaceState() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/snapshot') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const declared = Number(req.headers['content-length'] || 0);
        if (declared > 2 * 1024 * 1024) { send(413, { ok: false, error: '快照过大' }); return; }
        const body = await readBody();
        try {
          const result = workspaceRunner.importSnapshot(body, {
            origin: body.origin || req.headers.origin || '',
            page: body.page || '',
          });
          send(200, { ok: true, ...result });
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/request') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const body = await readBody();
        const mode = String((body && body.mode) || '').trim();
        if (mode && !['additive', 'doneSync'].includes(mode)) {
          send(400, { ok: false, error: `未知同步模式：${mode}（可选 additive=补抓新任务 / doneSync=完成同步·双向）` });
          return;
        }
        const at = workspaceRunner.requestSync(mode);
        log.log(mode === 'additive' ? '[workspace] 已请求站点页面强推快照（补抓模式：只补队列里没有的任务）'
          : mode === 'doneSync' ? '[workspace] 已请求站点页面强推快照（完成同步：拉回站点已完成 + 重发完成写回）'
            : '[workspace] 已请求站点页面强推一次工作区快照');
        send(200, { ok: true, at, mode });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/config') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const body = await readBody();
        const enabled = poolEnabled(store.getConfig('workers'), store.getConfig('workerOff'));
        const enabledSet = new Set(enabled.map((w) => w.id));
        const wsCur = workspaceRunner.getConfig();
        let nextLanes = (Array.isArray(wsCur.lanes) ? wsCur.lanes : [{ workerId: wsCur.workerId || '' }, { workerId: wsCur.secondaryWorkerId || '' }])
          .map((l) => ({
            workerId: String((l && l.workerId) || '').trim(),
            ...(l && Array.isArray(l.workerIds) && l.workerIds.length ? { workerIds: l.workerIds.slice() } : {}),
          }));
        const validateWorkerRef = (wid, label) => {
          const id = String(wid || '').trim();
          if (!id || id === POOL_WORKER_ID) return id;
          if (!enabledSet.has(id)) throw new Error(`${label}不在池里：${id}`);
          return id;
        };
        const validateSubpool = (rawList, label) => {
          if (!Array.isArray(rawList)) return [];
          const out = [];
          const seen = new Set();
          for (const rawId of rawList) {
            const id = String(rawId || '').trim();
            if (!id || seen.has(id)) continue;
            if (!enabledSet.has(id)) throw new Error(`${label}子池端点不在池里：${id}`);
            seen.add(id);
            out.push(id);
          }
          return out;
        };
        try {
          if (Array.isArray(body.lanes)) {
            if (body.lanes.length < 2 || body.lanes.length > 8) throw new Error('并发通道数必须为 2–8 条');
            nextLanes = body.lanes.map((l, idx) => {
              const s = l && typeof l === 'object' ? l : {};
              const wid = validateWorkerRef(s.workerId, idx === 0 ? '端点 ' : `端点 ${idx + 1} `);
              const sub = validateSubpool(s.workerIds, `通道 ${idx + 1} `);
              return { workerId: wid, ...(sub.length > 0 ? { workerIds: sub } : {}) };
            });
          }
          if (body.laneUpdate && typeof body.laneUpdate === 'object') {
            const idx = Number(body.laneUpdate.index);
            if (!Number.isInteger(idx) || idx < 0 || idx >= nextLanes.length) throw new Error(`无效的通道编号：${body.laneUpdate.index}`);
            const curLane = nextLanes[idx] || { workerId: '' };
            const wid = body.laneUpdate.workerId !== undefined
              ? validateWorkerRef(body.laneUpdate.workerId, idx === 0 ? '端点 ' : `端点 ${idx + 1} `)
              : curLane.workerId;
            const sub = body.laneUpdate.workerIds !== undefined
              ? validateSubpool(body.laneUpdate.workerIds, `通道 ${idx + 1} `)
              : (curLane.workerIds || []);
            nextLanes[idx] = { workerId: wid, ...(sub.length > 0 ? { workerIds: sub } : {}) };
          }
          if (body.workerId !== undefined) {
            body.workerId = validateWorkerRef(body.workerId, '端点');
            nextLanes[0] = { ...nextLanes[0], workerId: body.workerId };
          }
          if (body.secondaryWorkerId !== undefined) {
            body.secondaryWorkerId = validateWorkerRef(body.secondaryWorkerId, '端点 2 ');
            nextLanes[1] = { ...nextLanes[1], workerId: body.secondaryWorkerId };
          }
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err) });
          return;
        }
        // 多通道不得固定同一单端点（'__pool__' 池轮转允许被多条通道同时选用）
        const primaryEff = nextLanes[0].workerId === POOL_WORKER_ID
          ? ''
          : (nextLanes[0].workerId || currentSelection().translate || '');
        const fixedOwner = new Map();
        if (primaryEff) fixedOwner.set(primaryEff, 0);
        for (let i = 1; i < nextLanes.length; i += 1) {
          const wid = nextLanes[i].workerId;
          if (!wid || wid === POOL_WORKER_ID) continue;
          if (fixedOwner.has(wid)) {
            const prevIdx = fixedOwner.get(wid);
            const msg = (i === 1 && prevIdx === 0)
              ? `端点 2 不能与端点 1 相同：${wid}`
              : `端点 ${i + 1} 不能与端点 ${prevIdx + 1} 固定同一端点：${wid}`;
            send(400, { ok: false, error: msg });
            return;
          }
          fixedOwner.set(wid, i);
        }
        const config = workspaceRunner.setConfig({
          ...(body || {}),
          lanes: nextLanes,
          workerId: nextLanes[0].workerId,
          secondaryWorkerId: nextLanes[1].workerId,
        });
        // 已启用的通道各有独立在途请求：llm.maxInFlight > 0 且 < 活跃通道数时自动抬高（0 = 自动档不动）
        const activeLanes = config.lanes.filter((l, i) => i === 0 || Boolean(l && l.workerId)).length;
        let llmAdjusted = null;
        const llm = llmConfig();
        const inFlight = llm.maxInFlight === undefined ? 1 : Number(llm.maxInFlight);
        if (inFlight > 0 && inFlight < activeLanes) {
          const merged = { ...llm, maxInFlight: activeLanes };
          store.setConfig('llm', merged);
          if (scheduler) scheduler.setOptions(schedulerOptionsFrom(merged));
          llmAdjusted = { from: inFlight, to: activeLanes };
        }
        sanitizeSelections();
        send(200, { ok: true, config: workspaceRunner.getConfig(), ...(llmAdjusted ? { llmAdjusted } : {}) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/control') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const body = await readBody();
        const action = String(body.action || '');
        const task = String(body.task || '');
        let lane = null;
        if (body.lane !== undefined && body.lane !== null && body.lane !== '') {
          lane = Number(body.lane);
          if (!Number.isInteger(lane) || lane < 0 || lane >= workspaceRunner.lanes.length) {
            send(400, { ok: false, error: `无效的端点（lane 范围 0–${workspaceRunner.lanes.length - 1}）` });
            return;
          }
        }
        if (action === 'start') {
          const ws = workspaceRunner.getConfig();
          const lanesCfg = Array.isArray(ws.lanes) ? ws.lanes : [];
          if (lane !== null && lane >= 1 && !(lanesCfg[lane] && lanesCfg[lane].workerId)) {
            send(409, { ok: false, error: `端点 ${lane + 1} 未配置端点` });
            return;
          }
          const primaryEff = lanesCfg[0] && lanesCfg[0].workerId === POOL_WORKER_ID
            ? ''
            : ((lanesCfg[0] && lanesCfg[0].workerId) || currentSelection().translate || '');
          const targets = lane === null ? lanesCfg.map((_, i) => i) : [lane];
          for (const idx of targets) {
            if (idx < 1) continue;
            const wid = lanesCfg[idx] && lanesCfg[idx].workerId;
            if (wid && wid !== POOL_WORKER_ID && primaryEff && wid === primaryEff) {
              send(409, { ok: false, error: `端点 ${idx + 1} 与端点 1 相同，请先更换` });
              return;
            }
          }
        }
        let result;
        try {
          if (action === 'start') result = workspaceRunner.start(lane);
          else if (action === 'pause') result = workspaceRunner.pause(lane);
          else if (action === 'stop-after-book') result = workspaceRunner.setStopAfterBook(lane, body.stop !== false);
          else if (action === 'add-lane') result = workspaceRunner.addLane();
          else if (action === 'remove-lane') result = workspaceRunner.removeLane(lane);
          else if (action === 'retry') result = workspaceRunner.retry(task, { top: body.top === true });
          else if (action === 'retry-all') result = workspaceRunner.retryAll({ top: body.top === true });
          else if (action === 'delete') result = workspaceRunner.delete(task);
          else if (action === 'clear-done') result = workspaceRunner.clearDone();
          else if (action === 'clear-queue') result = workspaceRunner.clearQueue();
          else if (action === 'clear-records') result = workspaceRunner.clearRecords();
          else if (action === 'reorder') result = workspaceRunner.reorder(body.tasks);
          else if (action === 'move-top') result = workspaceRunner.moveTop(task);
          else if (action === 'move-bottom') result = workspaceRunner.moveBottom(task);
          else if (action === 'move-up') result = workspaceRunner.moveUp(task);
          else if (action === 'move-down') result = workspaceRunner.moveDown(task);
          else if (action === 'ops-retry') result = { retried: workspaceRunner.retryOps() };
          else if (action === 'reimport') result = workspaceRunner.reimport();
          else if (action === 'add') result = workspaceRunner.addTasks(body.tasks !== undefined ? body.tasks : body.task, { top: body.top === true, source: String(body.source || 'api') });
          else if (action === 'clear-lock') result = workspaceRunner.clearLock(task, { force: body.force === true });
          else if (action === 'clear-dead-locks') result = workspaceRunner.clearDeadLocks();
          else if (action === 'revive-tombstones') result = { ...workspaceRunner.reviveTombstones(), tombstones: workspaceRunner.tombstoneCount() };
          else { send(400, { ok: false, error: `未知动作：${action}` }); return; }
        } catch (err) {
          send(400, { ok: false, error: (err && err.message) || String(err) });
          return;
        }
        if (result && result.ok === false) { send(409, { ok: false, ...result }); return; }
        if (action === 'add' && result && result.added === 0 && result.existing === 0) {
          const reason = result.unsupported && result.unsupported.length > 0
            ? `没有可执行任务：${result.unsupported.slice(0, 3).map((x) => `${x.task}（${x.reason}）`).join('；')}`
            : '没有任务（tasks 为空）';
          send(400, { ok: false, error: reason, result, state: fullWorkspaceState() });
          return;
        }
        send(200, { ok: true, result, state: fullWorkspaceState() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/workspace/logs') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const task = url.searchParams.get('task') || '';
        if (!task) { send(400, { ok: false, error: '缺少 task 参数' }); return; }
        const got = workspaceRunner.getJobLogs(task);
        if (!got) { send(404, { ok: false, error: '任务不存在' }); return; }
        send(200, { ok: true, ...got });
        return;
      }
      // ---- 工作区预览（只读章节目录 / 站点双语+草稿预览 / 单章非写入试译，绝不拿书锁/绝不写站点） ----
      if (req.method === 'GET' && url.pathname === '/workspace/chapters') {
        if (!makeClient) { send(500, { ok: false, error: 'makeClient 未装配' }); return; }
        const task = url.searchParams.get('task') || '';
        const bookParam = url.searchParams.get('book') || '';
        const translator = String(url.searchParams.get('translator') || 'gpt').trim() || 'gpt';
        let book;
        let parsed;
        try { ({ book, parsed } = resolvePreviewBookRef({ store, task, bookKey: bookParam })); }
        catch (e) { send(400, { ok: false, error: (e && e.message) || String(e) }); return; }
        let catalog;
        try {
          catalog = await makeClient(book).getChapterCatalog(book, translator);
        } catch (e) {
          const isAuth = isAuthError(e);
          if (isAuth) { try { requestAuth(store, { withWorkers: false, ua: 'daemon/preview' }); } catch { } }
          send(isAuth ? 401 : 400, { ok: false, error: (e && e.message) || String(e), needAuth: isAuth });
          return;
        }
        const all = Array.isArray(catalog.chapters) ? catalog.chapters : [];
        let list = all;
        if (parsed) {
          if (parsed.type === 'web') list = all.slice(parsed.startIndex, parsed.endIndex);
          else if (parsed.type === 'wenku' && parsed.volumeId) list = all.filter((c) => (c.volumeId || '') === parsed.volumeId);
        }
        const progMap = new Map(store.listProgress(book.key).map((p) => [p.chapterKey, p]));
        const metaMap = new Map(store.listChapterMeta(book.key).map((m) => [m.chapterKey, m]));
        const previews = store.listChapterPreviews(book.key);
        const previewMap = new Map(previews.map((d) => [d.chapterKey, d]));
        send(200, {
          ok: true,
          bookKey: book.key,
          kind: book.kind,
          task,
          volumeId: parsed ? parsed.volumeId : '',
          translator,
          catalogTotal: all.length,
          bookUpdatedAt: catalog.bookUpdatedAt,
          chapters: list.map((c) => {
            const vol = c.volumeId || '';
            const chapterKey = vol ? `${vol}/${c.chapterId}` : String(c.chapterId);
            const prog = progMap.get(chapterKey);
            const meta = metaMap.get(chapterKey);
            const prev = previewMap.get(chapterKey);
            return {
              chapterId: String(c.chapterId),
              volumeId: vol,
              chapterKey,
              titleJp: c.titleJp || '',
              titleZh: c.titleZh || '',
              glossaryUuid: c.glossaryUuid,
              translated: c.glossaryUuid != null && String(c.glossaryUuid) !== '',
              retries: Number(meta && meta.retries) || 0,
              progressState: prog ? prog.state : '',
              draft: prev ? { state: prev.state, segmentsDone: prev.segmentsDone, segmentsTotal: prev.segmentsTotal, updatedAt: prev.updatedAt } : null,
            };
          }),
          drafts: previews,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/workspace/chapter-preview') {
        const task = url.searchParams.get('task') || '';
        const bookParam = url.searchParams.get('book') || '';
        const chapterId = String(url.searchParams.get('chapterId') || '').trim();
        const translator = String(url.searchParams.get('translator') || 'gpt').trim() || 'gpt';
        const mode = ['both', 'site', 'draft'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'both';
        let book;
        let parsed;
        try { ({ book, parsed } = resolvePreviewBookRef({ store, task, bookKey: bookParam })); }
        catch (e) { send(400, { ok: false, error: (e && e.message) || String(e) }); return; }
        if (!chapterId) { send(400, { ok: false, error: '缺少 chapterId' }); return; }
        const volumeId = String(url.searchParams.get('volumeId') || (parsed && parsed.volumeId) || '');
        if (book.kind === 'wenku' && !volumeId) { send(400, { ok: false, error: '文库书预览必须提供 volumeId' }); return; }
        const chapterKey = volumeId ? `${volumeId}/${chapterId}` : chapterId;
        const draft = store.getChapterPreview(book.key, chapterKey);
        const allDrafts = store.listChapterPreviews(book.key);
        const pendingEdits = store.listChapterEdits({ bookKey: book.key, state: 'pending', limit: 500 }).rows
          .filter((e) => e.chapterId === chapterId && (e.volumeId || '') === volumeId)
          .map((e) => ({ id: e.id, lineNo: e.lineNo, newText: e.newText, note: e.note || '' }));

        let site = null;
        let siteError = '';
        let needAuth = false;
        if (mode !== 'draft') {
          if (!makeClient) {
            siteError = 'makeClient 未装配';
          } else {
            try {
              const dto = await makeClient(book).getChapterTask(book, chapterId, translator, volumeId, { sync: false });
              const jp = Array.isArray(dto.paragraphJp) ? dto.paragraphJp : [];
              const zh = Array.isArray(dto.oldParagraphZh) ? dto.oldParagraphZh : [];
              const glossary = dto.glossary && typeof dto.glossary === 'object' ? dto.glossary : {};
              site = {
                paragraphJp: jp,
                paragraphZh: zh,
                glossaryId: dto.glossaryId == null ? '' : String(dto.glossaryId),
                oldGlossaryId: dto.oldGlossaryId == null ? '' : String(dto.oldGlossaryId),
                glossaryCount: Object.keys(glossary).length,
                translatedCount: zh.filter((z) => typeof z === 'string' && z !== '').length,
              };
            } catch (e) {
              siteError = (e && e.message) || String(e);
              needAuth = isAuthError(e, siteError);
              if (needAuth) { try { requestAuth(store, { withWorkers: false, ua: 'daemon/preview' }); } catch { } }
              if (mode === 'site' || !draft) {
                send(needAuth ? 401 : 400, { ok: false, error: siteError, needAuth, bookKey: book.key, chapterId, volumeId, chapterKey });
                return;
              }
            }
          }
        }
        send(200, {
          ok: true,
          bookKey: book.key,
          chapterId,
          volumeId,
          chapterKey,
          translator,
          site,
          siteError,
          needAuth,
          draft,
          drafts: allDrafts,
          pendingEdits,
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/chapter-dryrun') {
        if (!pipeline || typeof pipeline.dryRunChapter !== 'function') {
          send(500, { ok: false, error: '翻译管线未装配试译功能' });
          return;
        }
        const body = await readBody();
        let book;
        let parsed;
        try { ({ book, parsed } = resolvePreviewBookRef({ store, task: body.task, bookKey: body.book })); }
        catch (e) { send(400, { ok: false, error: (e && e.message) || String(e) }); return; }
        const chapterId = String(body.chapterId || '').trim();
        if (!chapterId) { send(400, { ok: false, error: '缺少 chapterId' }); return; }
        const volumeId = String(body.volumeId || (parsed && parsed.volumeId) || '');
        if (book.kind === 'wenku' && !volumeId) { send(400, { ok: false, error: '文库书试译必须提供 volumeId' }); return; }
        const wsCfg = workspaceRunner ? workspaceRunner.getConfig() : (store.getConfig('workspace') || {});
        const lane0 = Array.isArray(wsCfg.lanes) && wsCfg.lanes[0] ? wsCfg.lanes[0] : {};
        const workerId = body.workerId !== undefined ? String(body.workerId || '') : String(lane0.workerId || wsCfg.workerId || '');
        const workerIds = Array.isArray(body.workerIds) ? body.workerIds : (Array.isArray(lane0.workerIds) ? lane0.workerIds : null);
        try {
          const result = await pipeline.dryRunChapter(book.key, {
            book,
            chapterId,
            volumeId,
            translatorId: String(body.translator || 'gpt'),
            maxSegments: body.maxSegments,
            workerId,
            workerIds,
            segmentMode: body.segmentMode === 'gpt' ? 'gpt' : 'sakura',
            segLength: wsCfg.segLength,
            segMaxLines: wsCfg.segMaxLines,
            prevSegLength: wsCfg.prevSegLength,
            prevSegCount: wsCfg.prevSegCount,
            nextSegCount: wsCfg.nextSegCount,
          });
          send(200, { ok: true, ...result });
        } catch (e) {
          const msg = (e && e.message) || String(e);
          const isAuth = isAuthError(e, msg);
          send(isAuth ? 401 : 400, { ok: false, error: msg, needAuth: isAuth });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/ops/claim') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const body = await readBody();
        const claimId = String(body.claimId || crypto.randomUUID());
        const ops = workspaceRunner.claimOps(claimId, body.limit);
        send(200, { ok: true, claimId, ops });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/ops/ack') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        const body = await readBody();
        const claimId = String(body.claimId || '');
        if (!claimId) { send(400, { ok: false, error: '缺少 claimId' }); return; }
        const result = workspaceRunner.ackOps(claimId, body.results);
        send(200, { ok: true, ...result, ops: workspaceRunner.opsStatus() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/ops/retry') {
        if (!workspaceRunner) { send(503, { ok: false, error: '工作区运行器未装配' }); return; }
        await readBody();
        const retried = workspaceRunner.retryOps();
        send(200, { ok: true, retried, ops: workspaceRunner.opsStatus() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/run') {
        const body = await readBody();
        if (!body.bookKey) { send(400, { ok: false, error: '缺少 bookKey' }); return; }
        const job = ['glossary', 'check', 'translate', 'lg-import', 'lg-readback'].includes(body.job) ? body.job : 'translate';
        const runner = { glossary: glossaryPipeline, check: checkPipeline, translate: pipeline, 'lg-import': lgImportRunner, 'lg-readback': lgReadbackRunner }[job];
        if (!runner) { send(400, { ok: false, error: `${job} 管线未装配` }); return; }
        const options = { ...(body.options || {}) };
        if (job === 'translate' && body.level) options.level = body.level;
        if (job === 'lg-import') {
          options.txtPath = resolveLgPath(options.txtPath);
          options.manifestPath = resolveLgPath(options.manifestPath);
          if (!options.txtPath || !options.manifestPath) { send(400, { ok: false, error: 'lg-import 的 txtPath/manifestPath 必须位于 exports/ 或 uploads/ 下' }); return; }
        }
        if (job === 'lg-readback') {
          options.txtPath = resolveLgPath(options.txtPath);
          options.manifestPath = options.manifestPath ? resolveLgPath(options.manifestPath) : '';
          if (!options.txtPath) { send(400, { ok: false, error: 'lg-readback 的 txtPath 必须位于 exports/ 或 uploads/ 下' }); return; }
        }
        const { id } = jobQueue.enqueue({ bookKey: body.bookKey, job, options });
        send(202, { ok: true, accepted: true, queued: true, id, bookKey: body.bookKey, job });
        return;
      }
      // ---- LG 译文导入（GUI）：导出 / 上传 / 校验（apply 走 /run job=lg-import） ----
      if (req.method === 'POST' && url.pathname === '/lg/export') {
        const body = await readBody();
        const book = store.getBook(String(body.bookKey || ''));
        if (!book) { send(400, { ok: false, error: 'book 不存在' }); return; }
        if (jobQueue.busy()) { send(409, { ok: false, error: '有翻译任务正在运行（单队列占用中），稍后再导出' }); return; }
        try {
          const exported = await exportBookSource(makeClient(book), book, { exportsDir: lgDirsResolved.exportsDir });
          log.log(`[lg] 已导出 ${book.key}：${exported.linesTotal} 行 / ${exported.chapters} 章`);
          send(200, { ok: true, ...exported });
        } catch (e) {
          send(400, { ok: false, error: (e && e.message) || String(e) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/lg/upload') {
        // 流式直传（Content-Type: application/octet-stream）：二进制大文件（.lg 工程库几十 MB）
        // 走 base64 会在 Node 侧同时压三份（chunk 数组 + 字符串 + 解码缓冲），这里直接落盘。
        const rawName = String(url.searchParams.get('filename') || '');
        if (url.searchParams.get('raw') === '1' || /^application\/octet-stream/i.test(String(req.headers['content-type'] || ''))) {
          const ext = path.extname(rawName).toLowerCase();
          if (!['.lg', '.epub'].includes(ext)) { send(400, { ok: false, error: '直传只支持 .lg / .epub' }); return; }
          const declared = Number(req.headers['content-length'] || 0);
          if (declared > UPLOAD_MAX_LG_BYTES) { send(400, { ok: false, error: `文件超过 ${Math.round(UPLOAD_MAX_LG_BYTES / 1048576)}MB 上限` }); return; }
          fs.mkdirSync(lgDirsResolved.uploadsDir, { recursive: true });
          const file = path.join(lgDirsResolved.uploadsDir, `upload-${Date.now()}-${safeFilename(rawName)}`);
          let bytes = 0;
          try {
            await new Promise((resolve, reject) => {
              const out = fs.createWriteStream(file);
              req.on('data', (c) => { bytes += c.length; });
              req.pipe(out);
              out.on('finish', resolve);
              out.on('error', reject);
              req.on('error', reject);
            });
            if (bytes > UPLOAD_MAX_LG_BYTES) { try { fs.unlinkSync(file); } catch { } send(400, { ok: false, error: '文件超过上限' }); return; }
            if (bytes === 0) { try { fs.unlinkSync(file); } catch { } send(400, { ok: false, error: '空文件' }); return; }
            send(200, { ok: true, path: file, bytes });
          } catch (e) {
            try { fs.unlinkSync(file); } catch { }
            send(400, { ok: false, error: `接收文件失败：${(e && e.message) || e}` });
          }
          return;
        }
        const body = await readBody();
        const ext0 = path.extname(String(body.filename || '')).toLowerCase();
        const isEpub = ext0 === '.epub';
        const isLg = ext0 === '.lg';
        const limit = isLg ? UPLOAD_MAX_LG_BYTES : UPLOAD_MAX_BYTES;
        let buf = null;
        if (isEpub || isLg) {
          // 二进制：前端 base64 送来，落盘前限宽（解码后）
          const raw = String(body.content == null ? '' : body.content);
          const b64 = raw.includes(',') && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
          const approx = Math.floor(b64.length * 3 / 4);
          if (approx > limit) { send(400, { ok: false, error: `${isLg ? 'LG 工程' : 'EPUB'} 超过 ${Math.round(limit / 1048576)}MB 上限（大文件请用 ?raw=1 直传）` }); return; }
          try { buf = Buffer.from(b64, 'base64'); } catch { send(400, { ok: false, error: `${isLg ? 'LG 工程' : 'EPUB'} 内容不是合法 base64` }); return; }
          if (buf.length > limit) { send(400, { ok: false, error: `${isLg ? 'LG 工程' : 'EPUB'} 超过 ${Math.round(limit / 1048576)}MB 上限` }); return; }
        } else {
          const content = String(body.content == null ? '' : body.content);
          if (Buffer.byteLength(content, 'utf8') > UPLOAD_MAX_BYTES) { send(400, { ok: false, error: '文件超过 20MB 上限' }); return; }
          buf = Buffer.from(content, 'utf8');
        }
        const ext = path.extname(String(body.filename || '')).toLowerCase();
        if (!['.txt', '.json', '.md', '.epub', '.lg'].includes(ext)) { send(400, { ok: false, error: '仅支持 .txt / .json / .md / .epub / .lg' }); return; }
        fs.mkdirSync(lgDirsResolved.uploadsDir, { recursive: true });
        const file = path.join(lgDirsResolved.uploadsDir, `upload-${Date.now()}-${safeFilename(body.filename)}`);
        fs.writeFileSync(file, buf);
        send(200, { ok: true, path: file, bytes: buf.length });
        return;
      }
      // EPUB 译文导入：解析 EPUB → 站点目录对齐 → 桥接对齐铺位 → 生成契约 txt + manifest 落 uploads/，
      // 之后走与 txt 完全相同的 verifyImport / lg-import 断点续跑链路（server 不重复实现校验）。
      // 缓存键带上版本号：对齐算法/门槛（floor 0.32 + 长度先验、卷首目录页）改动后旧缓存必须失效，
      // 否则同一份 EPUB 会一直复用旧契约（曾经改完门槛仍拿到 38 章的旧结果）。
      // v4：parseEpub 支持 nav 子锚点切分（分组文件 → 空正文分组项 + 逐章小节）——旧缓存是
      // 「一文件一条目」的 40 条目契约（对不上站点的 40 分组 + 201 章），必须失效。
      // v5：桥接残缺但段数完全相等时改走直铺（部分槽位有旧译的章不再整章跳过）。
      // v6：切分守卫加「nav 裸父条目 + 锚点严格递增」，NCX 嵌套 navPoint 不再漏条目
      //     （回归：poison sugar cookies 把一章切成 351+262 并丢掉中间小节）。
      // v7：新增「内容指纹」章节对齐兜底——站点导出形态的扁平 EPUB（无空正文分组项）不再整本拒绝。
      // v8：槽位拟合（段数不等也能定位）+ 直铺段长闸门 + 章节级救援配对 + 清单可声明「有意留空」槽位
      //     （回归：婚活圣女 ch1 源站更新后 228 段/111 非空 vs EPUB 98 段，旧逻辑整章丢弃）。
      const EPUB_PREP_CACHE_VERSION = 'v8';
      const runEpubPrepare = async (book, epubPath) => {
        const buffer = fs.readFileSync(epubPath);
        const fileSha = sha1Buf(buffer);
        const cachePath = path.join(lgDirsResolved.uploadsDir, `.epub-prep-${book.key.replace(/[^\w.-]/g, '_')}-${fileSha}.${EPUB_PREP_CACHE_VERSION}.json`);
        const txtPath = cachePath.replace(/\.json$/, '.txt');
        const manifestPath = `${txtPath}.manifest.json`;
        const rbTxt = txtPath.replace(/\.txt$/, '.readback.txt');
        let payload;
        let cached = false;
        if (fs.existsSync(txtPath) && fs.existsSync(manifestPath) && fs.existsSync(cachePath)) {
          payload = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
          cached = true;
        } else {
          const prepared = await prepareEpubImport({
            client: makeClient(book), book, buffer,
            onProgress: (m) => log.log(`[epub] ${m}`),
          });
          fs.writeFileSync(txtPath, prepared.lines.join('\n') + (prepared.lines.length ? '\n' : ''), 'utf8');
          fs.writeFileSync(manifestPath, JSON.stringify(prepared.manifest, null, 2), 'utf8');
          payload = {
            converted: true, convertMode: 'epub', note: `EPUB 导入：对齐 ${prepared.diagnostics.paired} 章，可提交 ${prepared.diagnostics.usable} 章（保留站点旧译 ${prepared.diagnostics.keptSiteTotal} 段 / 并段 ${prepared.diagnostics.mergedTotal} 段）`,
            diagnostics: prepared.diagnostics, chapters: prepared.chapters,
          };
          fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
        }
        // 回读全书清单（幂等）：EPUB 契约清单只含可提交章，而 lg-readback 按块数与站点导出硬核对——
        // 用准备阶段抓到的「站点现有译文」把跳过章补齐（这些章本地切片本就来自站点，回读必然一致）。
        if (!fs.existsSync(rbTxt) && Array.isArray(payload.chapters) && payload.chapters.some((c) => Array.isArray(c.bridgeLines) && c.bridgeLines.some((l) => String(l).trim() !== ''))) {
          const rb = buildEpubReadbackManifest({
            manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
            lines: splitResultLines(fs.readFileSync(txtPath, 'utf8')),
            chapters: payload.chapters,
          });
          if (rb) {
            fs.writeFileSync(rbTxt, rb.lines.join('\n') + (rb.lines.length ? '\n' : ''), 'utf8');
            fs.writeFileSync(`${rbTxt}.manifest.json`, JSON.stringify(rb.manifest, null, 2), 'utf8');
          }
        }
        return {
          ...payload, txtPath, manifestPath, cached,
          readbackTxtPath: fs.existsSync(rbTxt) ? rbTxt : '',
          readbackManifestPath: fs.existsSync(`${rbTxt}.manifest.json`) ? `${rbTxt}.manifest.json` : '',
        };
      };
      const manifestLinesOf = (prep) => {
        try { return JSON.parse(fs.readFileSync(prep.manifestPath, 'utf8')).linesTotal || 0; } catch { return 0; }
      };
      // 契约 txt + manifest 就绪后的逐章校验（EPUB / .lg 共用）；dtoById 是准备阶段已抓到的
      // chapter-task 响应（.lg 导入用它免掉第二次整本抓取）。
      const verifyPreparedFiles = async (book, prep) => {
        const lines = splitResultLines(fs.readFileSync(prep.txtPath, 'utf8'));
        const manifest = JSON.parse(fs.readFileSync(prep.manifestPath, 'utf8'));
        const client = makeClient(book);
        const dtoById = prep.dtoById && typeof prep.dtoById.get === 'function' ? prep.dtoById : null;
        return verifyImport({
          resultLines: lines, manifest,
          getChapter: (chapterId, volumeId) => (dtoById && dtoById.has(String(chapterId)))
            ? dtoById.get(String(chapterId))
            : client.getChapterTask(book, chapterId, 'gpt', volumeId),
        });
      };
      // .lg 入口：解析 LG 工程（SQLite）→ 与站点当前目录/原文对齐 → 契约 txt + manifest 落 uploads/，
      // 之后走与 txt 完全相同的 verifyImport / lg-import 链路。缓存键带版本号：对齐规则改动后
      // （回退原文的判定、整章未译清空）旧契约必须失效。
      const LG_PREP_CACHE_VERSION = 'v1';
      const runLgProjectPrepare = async (book, lgPath, allowBookMismatch = false) => {
        const fileSha = sha1Buf(fs.readFileSync(lgPath));
        // 来源不一致的放行是显式确认：缓存键带 -allow，避免「先放行校验」后「未勾选校验」误命中缓存绕过核对。
        const flagSuffix = allowBookMismatch ? '-allow' : '';
        const cachePath = path.join(lgDirsResolved.uploadsDir, `.lg-prep-${book.key.replace(/[^\w.-]/g, '_')}-${fileSha}.${LG_PREP_CACHE_VERSION}${flagSuffix}.json`);
        const txtPath = cachePath.replace(/\.json$/, '.txt');
        const manifestPath = `${txtPath}.manifest.json`;
        const rbTxt = txtPath.replace(/\.txt$/, '.readback.txt');
        let payload;
        let cached = false;
        let dtoById = null;
        if (fs.existsSync(txtPath) && fs.existsSync(manifestPath) && fs.existsSync(cachePath)) {
          payload = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
          cached = true;
        } else {
          const project = readLgProject(lgPath);
          log.log(`[lg] 工程 ${project.stats.items} 条 / 已译 ${project.stats.processed} / 来源 ${project.remote ? project.remote.key : '未登记'}${allowBookMismatch ? '（允许来源不一致）' : ''}`);
          const prepared = await prepareLgProjectImport({
            client: makeClient(book), book, project,
            allowBookMismatch: !!allowBookMismatch,
            onProgress: (m) => log.log(`[lg] ${m}`),
          });
          fs.writeFileSync(txtPath, prepared.lines.join('\n') + (prepared.lines.length ? '\n' : ''), 'utf8');
          fs.writeFileSync(manifestPath, JSON.stringify(prepared.manifest, null, 2), 'utf8');
          if (prepared.readback) {
            fs.writeFileSync(rbTxt, prepared.readback.lines.join('\n') + (prepared.readback.lines.length ? '\n' : ''), 'utf8');
            fs.writeFileSync(`${rbTxt}.manifest.json`, JSON.stringify(prepared.readback.manifest, null, 2), 'utf8');
          }
          payload = {
            converted: true, convertMode: 'lg', note: prepared.note,
            diagnostics: prepared.diagnostics, chapters: prepared.chapters, warnings: prepared.warnings,
            project: { items: project.stats.items, processed: project.stats.processed, bytes: project.bytes },
          };
          fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
          dtoById = new Map((prepared.siteChapters || []).map((c) => [String(c.chapterId), {
            paragraphJp: c.paragraphs || [], paragraphsZh: c.paragraphsZh || [], glossaryId: c.glossaryId || '',
          }]));
        }
        return {
          ...payload, txtPath, manifestPath, cached, dtoById,
          readbackTxtPath: fs.existsSync(rbTxt) ? rbTxt : '',
          readbackManifestPath: fs.existsSync(`${rbTxt}.manifest.json`) ? `${rbTxt}.manifest.json` : '',
        };
      };
      if (req.method === 'POST' && url.pathname === '/lg/verify') {
        const body = await readBody();
        const book = store.getBook(String(body.bookKey || ''));
        if (!book) { send(400, { ok: false, error: 'book 不存在' }); return; }
        // EPUB 入口：txtPath 指向 .epub（/lg/upload 已按扩展名落盘），没有用户清单——先生成契约 txt + manifest
        if (/\.epub$/i.test(String(body.txtPath || ''))) {
          if (body.manifestPath) { send(400, { ok: false, error: 'EPUB 导入不需要清单（daemon 按站点目录自动生成）' }); return; }
          try {
            const prep = await runEpubPrepare(book, resolveLgPath(body.txtPath));
            const verified = await verifyPreparedFiles(book, prep);
            send(200, {
              ok: true,
              globalError: verified.globalError,
              converted: prep.converted, convertMode: prep.convertMode, convertNote: prep.note,
              cached: !!prep.cached,
              convertError: '',
              diagnostics: prep.diagnostics || null,
              warnings: prep.warnings || (prep.diagnostics && prep.diagnostics.warnings) || [],
              prepChapters: (prep.chapters || []).filter((c) => c.status === 'skip').slice(0, 60).map((c) => ({ chapterId: c.chapterId, title: c.title || '', reason: c.reason || '', fetch: !!c.fetch })),
              okCount: verified.okCount, total: verified.total, untranslated: verified.untranslated,
              needAuth: !!verified.needAuth,
              mismatchCount: verified.mismatchCount || 0,
              fetchFailed: verified.fetchFailed || [],
              fetchRounds: verified.fetchRounds || 0,
              linesIn: manifestLinesOf(prep),
              linesTotal: manifestLinesOf(prep),
              chapters: verified.chapters.map((c) => ({ chapterId: c.chapterId, title: c.title || '', count: c.count, start: c.start, ok: c.ok, status: c.status || (c.ok ? 'ok' : 'mismatch'), reason: c.reason || '' })),
              note: verified.globalError
                ? '校验未通过'
                : (verified.okCount === verified.total
                  ? '全部章节通过，可提交'
                  : `部分章节未通过，提交时自动跳过（内容不符 ${verified.mismatchCount || 0} · 连接失败 ${(verified.fetchFailed || []).length}）`),
              txtPath: prep.txtPath, manifestPath: prep.manifestPath,
              readbackTxtPath: prep.readbackTxtPath || '', readbackManifestPath: prep.readbackManifestPath || '',
            });
            return;
          } catch (e) {
            const code = (e && e.code) === 'need_auth' ? 401 : 400;
            send(code, { ok: false, error: (e && e.message) || String(e), needAuth: (e && e.code) === 'need_auth' });
            return;
          }
        }
        // .lg 入口：txtPath 指向 LinguaGacha 工程库（/lg/upload 已按扩展名落盘），同样不需要清单
        if (/\.lg$/i.test(String(body.txtPath || ''))) {
          if (body.manifestPath) { send(400, { ok: false, error: '.lg 导入不需要清单（daemon 按站点目录自动生成）' }); return; }
          const lgPath = resolveLgPath(body.txtPath);
          if (!lgPath || !fs.existsSync(lgPath)) { send(400, { ok: false, error: '找不到 .lg 工程文件（先上传工程，或路径不在 exports/uploads 下）' }); return; }
          try {
            const prep = await runLgProjectPrepare(book, lgPath, body.allowBookMismatch === true);
            const verified = await verifyPreparedFiles(book, prep);
            send(200, {
              ok: true,
              globalError: verified.globalError,
              converted: prep.converted, convertMode: prep.convertMode, convertNote: prep.note,
              cached: !!prep.cached,
              convertError: '',
              diagnostics: prep.diagnostics || null,
              warnings: prep.warnings || [],
              prepChapters: ((prep.diagnostics && prep.diagnostics.missing) || []).slice(0, 60),
              okCount: verified.okCount, total: verified.total, untranslated: verified.untranslated,
              needAuth: !!verified.needAuth,
              mismatchCount: verified.mismatchCount || 0,
              fetchFailed: verified.fetchFailed || [],
              fetchRounds: verified.fetchRounds || 0,
              linesIn: manifestLinesOf(prep),
              linesTotal: manifestLinesOf(prep),
              chapters: verified.chapters.map((c) => ({ chapterId: c.chapterId, title: c.title || '', count: c.count, start: c.start, ok: c.ok, status: c.status || (c.ok ? 'ok' : 'mismatch'), reason: c.reason || '' })),
              note: verified.globalError
                ? '校验未通过'
                : (verified.okCount === verified.total
                  ? '全部章节通过，可提交'
                  : `部分章节未通过，提交时自动跳过（内容不符 ${verified.mismatchCount || 0} · 连接失败 ${(verified.fetchFailed || []).length}）`),
              txtPath: prep.txtPath, manifestPath: prep.manifestPath,
              readbackTxtPath: prep.readbackTxtPath || '', readbackManifestPath: prep.readbackManifestPath || '',
            });
            return;
          } catch (e) {
            const code = (e && e.code) === 'need_auth' ? 401 : 400;
            send(code, { ok: false, error: (e && e.message) || String(e), needAuth: (e && e.code) === 'need_auth' });
            return;
          }
        }
        const txtPath = resolveLgPath(body.txtPath);
        const manifestPath = resolveLgPath(body.manifestPath || `${body.txtPath || ''}.manifest.json`);
        if (!txtPath) { send(400, { ok: false, error: 'txtPath 必须位于 exports/ 或 uploads/ 下' }); return; }
        if (!manifestPath || !fs.existsSync(manifestPath)) { send(400, { ok: false, error: '找不到清单：请上传或指定 .manifest.json', manifestPath: manifestPath || '' }); return; }
        try {
          const lines = splitResultLines(fs.readFileSync(txtPath, 'utf8'));
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          const client = makeClient(book);
          // 站点「下载原文」经 LG 翻译的 txt 是另一种格式：行数不符且像站点导出时自动抓原文对齐
          const aligned = await alignLgResult({ client, book, manifest, resultLines: lines, log: (m) => log.log(m) });
          const report = aligned.fatal
            ? { globalError: aligned.fatal, okCount: 0, total: 0, untranslated: 0, chapters: [] }
            : await verifyImport({
              resultLines: aligned.lines,
              manifest,
              getChapter: (chapterId, volumeId) => client.getChapterTask(book, chapterId, 'gpt', volumeId),
            });
          send(200, {
            ok: true,
            globalError: report.globalError,
            converted: aligned.converted,
            convertMode: aligned.convertMode || '',
            convertNote: aligned.note || '',
            convertError: aligned.alignError || '',
            okCount: report.okCount,
            total: report.total,
            untranslated: report.untranslated,
            needAuth: !!report.needAuth,
            mismatchCount: report.mismatchCount || 0,
            fetchFailed: report.fetchFailed || [],
            fetchRounds: report.fetchRounds || 0,
            linesIn: lines.length,
            linesTotal: manifest.linesTotal || 0,
            chapters: report.chapters.map((c) => ({ chapterId: c.chapterId, title: c.title || '', count: c.count, start: c.start, ok: c.ok, status: c.status || (c.ok ? 'ok' : 'mismatch'), reason: c.reason || '' })),
            note: report.globalError
              ? '行数无法对齐，拒绝导入'
              : (report.okCount === report.total
                ? '全部章节通过，可提交'
                : `部分章节未通过，提交时自动跳过（内容不符 ${report.mismatchCount || 0} · 连接失败 ${(report.fetchFailed || []).length}）`),
          });
        } catch (e) {
          send(400, { ok: false, error: (e && e.message) || String(e) });
        }
        return;
      }
      // 断点续跑状态（lg-import）：已提交章数 + 最近更新（GUI 显示「断点：已提交 N 章」）
      if (req.method === 'GET' && url.pathname === '/lg/import-state') {
        const key = url.searchParams.get('book') || '';
        const book = store.getBook(key);
        if (!book) { send(400, { ok: false, error: 'book 不存在' }); return; }
        const st = readImportState(store, key);
        send(200, { ok: true, bookKey: key, doneCount: Object.keys(st.done).length, manifestId: st.manifestId, updatedAt: st.updatedAt });
        return;
      }
      // ---- Agent（本地助手） ----
      if (req.method === 'GET' && url.pathname === '/agent/config') {
        const cfg = store.getConfig('agent') || {};
        const live = (agentLoop && agentLoop.options) || {};
        send(200, {
          ok: true,
          approvalMode: cfg.approvalMode === 'auto' ? 'auto' : 'manual',
          // 追问超时策略：优先回读循环层现值（保存即生效），未装配时回退配置/默认
          questionDefaultFirst: live.questionDefaultFirst !== undefined ? live.questionDefaultFirst === true : cfg.questionDefaultFirst !== false,
          decisionTimeoutMs: Math.max(5000, Number(live.decisionTimeoutMs) || Number(cfg.decisionTimeoutMs) || 300000),
          tools: agentLoop ? [...agentLoop.registry.keys()] : [],
          sessions: store.listAgentSessions(100).map((x) => ({ id: x.id, bookKey: x.bookKey, title: x.title, state: x.state, updatedAt: x.updatedAt, running: agentLoop ? agentLoop.running(x.id) : false })),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/config') {
        const body = await readBody();
        const cfg = store.getConfig('agent') || {};
        const next = { ...cfg };
        if (body.approvalMode === 'auto' || body.approvalMode === 'manual') next.approvalMode = body.approvalMode;
        store.setConfig('agent', next);
        send(200, { ok: true, approvalMode: next.approvalMode || 'manual' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/skills') {
        if (!agentLoop || !agentLoop.skills) { send(400, { ok: false, error: '技能目录未装配' }); return; }
        try { agentLoop.skills.refresh?.(); } catch { /* 沿用上次快照 */ }
        send(200, {
          ok: true,
          skills: agentLoop.skills.list().map((s) => ({
            name: s.name, description: s.description, files: s.files,
            hidden: s.disableModelInvocation === true,
            source: s.source === 'user' ? 'user' : 'builtin',
            writable: s.source === 'user',
          })),
        });
        return;
      }
      // 技能面板读单文件：read() 自带防逃逸（拒绝 .. / 绝对路径 / 越界），端点只做封装与截断
      if (req.method === 'GET' && url.pathname === '/agent/skill/file') {
        if (!agentLoop || !agentLoop.skills) { send(400, { ok: false, error: '技能目录未装配' }); return; }
        try { agentLoop.skills.refresh?.(); } catch { /* 沿用上次快照 */ }
        const name = url.searchParams.get('name') || '';
        const relPath = url.searchParams.get('path') || 'SKILL.md';
        try {
          const r = agentLoop.skills.read(name, relPath);
          const content = String(r.content || '');
          send(200, { ok: true, name: r.skill, path: r.path, content: content.slice(0, 100000), truncated: content.length > 100000 });
        } catch (e) {
          const code = (e && e.code) || '';
          send(code === 'skill_not_found' || code === 'file_not_found' ? 404 : 400, { ok: false, error: (e && e.message) || String(e) });
        }
        return;
      }
      // ---- 技能写端点（面板/人工用；agent 生成技能走沙箱写 daemon/skills-user）----
      // 写守卫对称于 read()：仅 user 根、拒绝 .. / 绝对路径 / 越界；保存 tmp+rename 原子写
      if (req.method === 'POST' && url.pathname === '/agent/skill/save') {
        if (!agentLoop || !agentLoop.skills) { send(400, { ok: false, error: '技能目录未装配' }); return; }
        const body = await readBody();
        try { agentLoop.skills.refresh?.(); } catch { /* ignore */ }
        const skill = agentLoop.skills.get(String(body.name || ''));
        if (!skill) { send(404, { ok: false, error: `技能不存在：${body.name}` }); return; }
        if (skill.source !== 'user') { send(403, { ok: false, error: '内置技能只读（保存到用户技能目录可覆盖同名内置）' }); return; }
        const rel = String(body.path || 'SKILL.md').replace(/\\/g, '/');
        if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) { send(400, { ok: false, error: `非法路径：${body.path}` }); return; }
        const full = path.resolve(skill.dir, rel);
        if (full !== skill.dir && !full.startsWith(skill.dir + path.sep)) { send(400, { ok: false, error: `路径越界：${body.path}` }); return; }
        const content = String(body.content == null ? '' : body.content);
        if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) { send(400, { ok: false, error: '内容超过 2MB 上限' }); return; }
        if (!fs.existsSync(path.dirname(full))) fs.mkdirSync(path.dirname(full), { recursive: true });
        const tmp = full + '.tmp-' + Date.now();
        fs.writeFileSync(tmp, content, 'utf8');
        fs.renameSync(tmp, full);
        log.log(`[skills] 保存 ${skill.name}/${rel}（${Buffer.byteLength(content, 'utf8')}B）`);
        send(200, { ok: true, name: skill.name, path: rel });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/skill/create') {
        if (!agentLoop || !agentLoop.skills) { send(400, { ok: false, error: '技能目录未装配' }); return; }
        const body = await readBody();
        const userRoot = agentLoop.skills.roots.find((r) => r.source === 'user');
        if (!userRoot) { send(400, { ok: false, error: '未装配用户技能根' }); return; }
        const name = String(body.name || '').trim();
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) {
          send(400, { ok: false, error: '技能名只允许小写字母/数字/中划线（如 my-skill），≤64 字符' }); return;
        }
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name) || /[. ]$/.test(name)) { send(400, { ok: false, error: '该名称是 Windows 保留名或以点/空格结尾' }); return; }
        const dir = path.join(userRoot.dir, name);
        if (fs.existsSync(path.join(dir, 'SKILL.md'))) { send(409, { ok: false, error: `技能已存在：${name}` }); return; }
        const description = String(body.description == null ? '' : body.description).trim().replace(/[\r\n]+/g, ' ').slice(0, 200);
        const content = `---\nname: ${name}\ndescription: ${description || '（一句话描述这个技能什么时候用）'}\n---\n\n（在这里写技能正文：步骤、判据、注意事项…）\n`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
        log.log(`[skills] 新建用户技能 ${name}`);
        send(200, { ok: true, name });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/skill/delete') {
        if (!agentLoop || !agentLoop.skills) { send(400, { ok: false, error: '技能目录未装配' }); return; }
        const body = await readBody();
        try { agentLoop.skills.refresh?.(); } catch { /* ignore */ }
        const skill = agentLoop.skills.get(String(body.name || ''));
        if (!skill) { send(404, { ok: false, error: `技能不存在：${body.name}` }); return; }
        if (skill.source !== 'user') { send(403, { ok: false, error: '内置技能只读，不可删除' }); return; }
        const rel = String(body.path || '').replace(/\\/g, '/');
        if (rel === '') {
          // 删整包：解析后必须仍在用户根内（双保险；目录来自 catalog 本身，正常不会越界）
          const resolved = path.resolve(skill.dir);
          const userRoot = agentLoop.skills.roots.find((r) => r.source === 'user');
          if (!resolved.startsWith(path.resolve(userRoot.dir) + path.sep)) { send(400, { ok: false, error: '目录越界' }); return; }
          fs.rmSync(resolved, { recursive: true, force: true });
          log.log(`[skills] 删除用户技能 ${skill.name}`);
          send(200, { ok: true, deleted: 'skill', name: skill.name });
          return;
        }
        if (rel === 'SKILL.md') { send(400, { ok: false, error: 'SKILL.md 是技能包边界，不能单独删除（要删请删整个技能）' }); return; }
        if (rel.startsWith('/') || rel.split('/').includes('..')) { send(400, { ok: false, error: `非法路径：${body.path}` }); return; }
        const full = path.resolve(skill.dir, rel);
        if (!full.startsWith(path.resolve(skill.dir) + path.sep)) { send(400, { ok: false, error: `路径越界：${body.path}` }); return; }
        if (!fs.existsSync(full)) { send(404, { ok: false, error: `文件不存在：${rel}` }); return; }
        fs.rmSync(full, { force: true });
        log.log(`[skills] 删除文件 ${skill.name}/${rel}`);
        send(200, { ok: true, deleted: 'file', name: skill.name, path: rel });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/personality') {
        const body = await readBody();
        const sessionId = String(body.session || '');
        if (!store.getAgentSession(sessionId)) { send(404, { ok: false, error: '会话不存在' }); return; }
        store.setAgentPersonality(sessionId, String(body.text == null ? '' : body.text));
        send(200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/memory') {
        const book = url.searchParams.get('book') || '';
        const globalRow = store.getMemory('');
        const bookRow = book ? store.getMemory(book) : null;
        send(200, {
          ok: true,
          bookKey: book,
          global: (globalRow && globalRow.text) || '',
          book: (bookRow && bookRow.text) || '',
          globalRow,
          bookRow,
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/memory') {
        const body = await readBody();
        const bookKey = String(body.bookKey || '');
        const action = String(body.action || 'save');
        const text = String(body.text == null ? '' : body.text);
        if (action !== 'clear' && text.length > 32768) {
          send(400, { ok: false, error: '记忆内容过长（上限 32768 字符）' });
          return;
        }
        if (action === 'clear') {
          store.clearMemory(bookKey);
          send(200, { ok: true, cleared: true, bookKey });
          return;
        }
        const row = store.setMemory(bookKey, text);
        send(200, { ok: true, bookKey, updateAt: row.updateAt });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/sessions') {
        send(200, { ok: true, sessions: store.listAgentSessions(100).map((x) => ({ id: x.id, bookKey: x.bookKey, title: x.title, state: x.state, updatedAt: x.updatedAt, running: agentLoop ? agentLoop.running(x.id) : false })) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/session') {
        const body = await readBody();
        const sid = store.createAgentSession({ bookKey: String(body.bookKey || ''), title: String(body.title || 'agent').slice(0, 60) });
        send(200, { ok: true, sessionId: sid });
        return;
      }
      // 会话重命名（写 title 走 touchAgentSession，无独立 store 方法）
      if (req.method === 'POST' && url.pathname === '/agent/session/rename') {
        const body = await readBody();
        const sid = String(body.session || '');
        if (!sid || !store.getAgentSession(sid)) { send(404, { ok: false, error: '会话不存在' }); return; }
        const title = String(body.title == null ? '' : body.title).trim().slice(0, 60);
        if (title === '') { send(400, { ok: false, error: '标题不能为空' }); return; }
        store.touchAgentSession(sid, { title });
        send(200, { ok: true, title });
        return;
      }
      // 删除会话：连带消息/决定；正在跑一轮则拒绝；挂起的决定先按拒绝收尾
      if (req.method === 'POST' && url.pathname === '/agent/session/delete') {
        const body = await readBody();
        const sid = String(body.session || '');
        if (!sid || !store.getAgentSession(sid)) { send(404, { ok: false, error: '会话不存在' }); return; }
        if (agentLoop && agentLoop.running(sid)) { send(409, { ok: false, error: '该会话正在跑一轮（先停止再删除）' }); return; }
        const pending = store.getPendingAgentDecision(sid);
        if (pending) store.resolveAgentDecision(pending.id, 'rejected', { via: 'session_delete' });
        if (agentEvents && agentEvents.forget) agentEvents.forget(sid);
        store.deleteAgentSession(sid);
        log.log(`[agent] 已删除会话 ${sid.slice(0, 8)}`);
        send(200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/snapshot') {
        const sessionId = url.searchParams.get('session') || '';
        const session = store.getAgentSession(sessionId);
        if (!session) { send(404, { ok: false, error: '会话不存在' }); return; }
        send(200, {
          ok: true,
          session: { id: session.id, bookKey: session.bookKey, title: session.title, state: session.state, personality: session.personality || '', summaryUpTo: session.summaryUpTo, updatedAt: session.updatedAt },
          running: agentLoop ? agentLoop.running(sessionId) : false,
          messages: store.listAgentMessages(sessionId).map((m) => ({ seq: m.seq, role: m.role, content: m.content, toolCalls: m.toolCalls, toolCallId: m.toolCallId, name: m.name, at: m.at, usage: m.usage })),
          pendingDecision: store.getPendingAgentDecision(sessionId),
          usage: store.agentSessionUsage(sessionId),
          revision: agentEvents ? agentEvents.revision(sessionId) : 0,
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/message') {
        if (!agentLoop) { send(400, { ok: false, error: 'agent 未装配' }); return; }
        const body = await readBody();
        const text = String(body.message || '').trim();
        if (text === '') { send(400, { ok: false, error: '缺少 message' }); return; }
        let sessionId = String(body.session || '');
        if (!sessionId) sessionId = store.createAgentSession({ bookKey: String(body.bookKey || ''), title: text.slice(0, 40) });
        if (!store.getAgentSession(sessionId)) { send(404, { ok: false, error: '会话不存在' }); return; }
        if (agentLoop.running(sessionId)) { send(409, { ok: false, error: '该会话上一轮还在进行（可先停止）' }); return; }
        const m = agentMentions(text);
        if (m.error) { send(400, { ok: false, error: m.error, knownSkills: m.knownSkills }); return; }
        const pinnedSkills = m.skills;
        const onEvent = (ev) => { if (agentEvents) agentEvents.publish(sessionId, ev); };
        agentLoop.runTurn(sessionId, text, {
          onEvent,
          approvalMode: body.approvalMode === 'auto' || body.approvalMode === 'manual' ? body.approvalMode : undefined,
          pinnedSkills,
        }).then((result) => onEvent({ type: 'turn_end', ok: result.ok, error: result.error || '', steps: result.steps || 0 }))
          .catch((e) => onEvent({ type: 'turn_end', ok: false, error: String((e && e.message) || e) }));
        send(202, { ok: true, accepted: true, sessionId });
        return;
      }
      // 重新生成：回退到最后一条用户消息处截断，删掉该轮全部消息后以原文重跑（不落重复的用户消息）
      if (req.method === 'POST' && url.pathname === '/agent/message/regenerate') {
        if (!agentLoop) { send(400, { ok: false, error: 'agent 未装配' }); return; }
        const body = await readBody();
        const sid = String(body.session || '');
        if (!store.getAgentSession(sid)) { send(404, { ok: false, error: '会话不存在' }); return; }
        if (agentLoop.running(sid)) { send(409, { ok: false, error: '该会话上一轮还在进行（可先停止）' }); return; }
        const rows = store.listAgentMessages(sid);
        let anchor = -1;
        for (let i = rows.length - 1; i >= 0; i -= 1) { if (rows[i].role === 'user') { anchor = i; break; } }
        if (anchor < 0) { send(400, { ok: false, error: '没有可重跑的轮次（会话里没有用户消息）' }); return; }
        const text = String(rows[anchor].content || '');
        // 保留这条用户消息本身，只丢弃它之后的助手/工具消息（否则界面上会"只有答案没有问题"）
        const fromSeq = (Number(rows[anchor].seq) || 0) + 1;
        const m = agentMentions(text);
        if (m.error) { send(400, { ok: false, error: m.error, knownSkills: m.knownSkills }); return; }
        resetSummaryIfBeyond(store, sid, fromSeq);
        const dropped = store.deleteAgentMessagesFrom(sid, fromSeq);
        const onEvent = (ev) => { if (agentEvents) agentEvents.publish(sid, ev); };
        agentLoop.runTurn(sid, text, {
          onEvent,
          appendUserMessage: false,
          pinnedSkills: m.skills,
          approvalMode: body.approvalMode === 'auto' || body.approvalMode === 'manual' ? body.approvalMode : undefined,
        })
          .then((result) => onEvent({ type: 'turn_end', ok: result.ok, error: result.error || '', steps: result.steps || 0 }))
          .catch((e) => onEvent({ type: 'turn_end', ok: false, error: String((e && e.message) || e) }));
        log.log(`[agent] 重新生成：丢弃 seq ≥ ${fromSeq} 的 ${dropped} 条消息`);
        send(202, { ok: true, accepted: true, sessionId: sid, dropped });
        return;
      }
      // 编辑某条用户消息后重发：截断到该条（含）并用新文本重跑
      if (req.method === 'POST' && url.pathname === '/agent/message/edit') {
        if (!agentLoop) { send(400, { ok: false, error: 'agent 未装配' }); return; }
        const body = await readBody();
        const sid = String(body.session || '');
        if (!store.getAgentSession(sid)) { send(404, { ok: false, error: '会话不存在' }); return; }
        if (agentLoop.running(sid)) { send(409, { ok: false, error: '该会话上一轮还在进行（可先停止）' }); return; }
        const text = String(body.message == null ? '' : body.message).trim();
        if (text === '') { send(400, { ok: false, error: '缺少 message' }); return; }
        const seq = Number(body.seq);
        if (!Number.isInteger(seq) || seq <= 0) { send(400, { ok: false, error: 'seq 非法（需为正整数）' }); return; }
        const row = store.listAgentMessages(sid).find((x) => Number(x.seq) === seq);
        if (!row) { send(400, { ok: false, error: `消息不存在：seq=${seq}` }); return; }
        if (row.role !== 'user') { send(400, { ok: false, error: '只能编辑用户消息' }); return; }
        const m = agentMentions(text);
        if (m.error) { send(400, { ok: false, error: m.error, knownSkills: m.knownSkills }); return; }
        resetSummaryIfBeyond(store, sid, seq);
        const dropped = store.deleteAgentMessagesFrom(sid, seq);
        const onEvent = (ev) => { if (agentEvents) agentEvents.publish(sid, ev); };
        agentLoop.runTurn(sid, text, {
          onEvent,
          pinnedSkills: m.skills,
          approvalMode: body.approvalMode === 'auto' || body.approvalMode === 'manual' ? body.approvalMode : undefined,
        }).then((result) => onEvent({ type: 'turn_end', ok: result.ok, error: result.error || '', steps: result.steps || 0 }))
          .catch((e) => onEvent({ type: 'turn_end', ok: false, error: String((e && e.message) || e) }));
        log.log(`[agent] 编辑重发：seq ${seq} 起丢弃 ${dropped} 条消息`);
        send(202, { ok: true, accepted: true, sessionId: sid, dropped });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/decision') {
        if (!agentLoop) { send(400, { ok: false, error: 'agent 未装配' }); return; }
        const body = await readBody();
        const okDecision = agentLoop.resolveDecision(body.id, String(body.status || 'rejected'), body.resolution || null);
        send(okDecision ? 200 : 404, okDecision ? { ok: true } : { ok: false, error: '决定不存在或已处理' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/agent/stop') {
        if (!agentLoop) { send(400, { ok: false, error: 'agent 未装配' }); return; }
        const body = await readBody();
        send(200, { ok: true, stopped: agentLoop.stop(String(body.session || '')) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/events') {
        if (!agentEvents) { send(400, { ok: false, error: 'agent 事件总线未装配' }); return; }
        const sessionId = url.searchParams.get('session') || '';
        const since = Number(url.searchParams.get('since') || 0);
        res.writeHead(200, { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
        const write = (event) => { try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* 连接已断 */ } };
        for (const ev of agentEvents.since(sessionId, since)) write(ev);
        const unsubscribe = agentEvents.subscribe(sessionId, write);
        const keepalive = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* ignore */ } }, 15000);
        const cleanup = () => { clearInterval(keepalive); unsubscribe(); try { res.end(); } catch { /* ignore */ } };
        req.on('close', cleanup);
        req.on('error', cleanup);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        if (origin) {
          let isLocal = false;
          try {
            const u = new URL(origin);
            isLocal = (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.protocol === 'http:' || u.protocol === 'https:');
          } catch { isLocal = false; }
          if (!isLocal) { send(403, { ok: false, error: '仅本机回环页面或本地工具允许调用 /shutdown' }); return; }
        }
        if (typeof onShutdown !== 'function') { send(501, { ok: false, error: '当前运行模式不支持远程停止' }); return; }
        log.log('[serve] 收到 /shutdown 请求，准备优雅退出…');
        send(200, { ok: true, shuttingDown: true });
        setImmediate(() => {
          try { onShutdown('http'); } catch (err) { log.error('[serve] shutdown 回调异常：', err); }
        });
        return;
      }
      send(404, { ok: false, error: `not found: ${url.pathname}` });
    } catch (e) {
      send(500, { ok: false, error: String((e && e.message) || e) });
    }
  });
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      log.log(`[serve] http://127.0.0.1:${port}（控制台 /ui；API /status /runs /progress /proposals /snapshots /settings /rules /prompts /books /auth /run /agent/*）`);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}
