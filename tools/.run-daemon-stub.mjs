// tools/.run-daemon-stub.mjs —— 「Daemon 连接 / GPT 工作区 / 写回 / Addon 桥」e2e 用的 stub（端口 7343）
// 路由：GET /ping、POST /auth、GET /last、POST /request-auth、POST /workspace/snapshot、POST /request-workspace、POST /reset
//       POST /workspace/control（action=add 记录 lastAdd；其它 action 返回 ok）
//       POST /workspace/ops/claim|ack|retry、POST /seed-ops
//       GET /browser/next、POST /browser/hello|result|seed
// 跑法：node tools/.run-daemon-stub.mjs （另开一个终端，与 e2e 同时运行）
import http from 'node:http';

let last = {};
let authCount = 0;
let pendingAuth = false;          // /request-auth 置位、/auth 清位
let pendingAuthWorkers = false;   // /request-auth 的 withWorkers（是否连带翻译器清单）
let lastWorkspace = {};           // 最近一次 /workspace/snapshot 请求体
let workspaceCount = 0;
let pendingWorkspace = false;     // /request-workspace 置位、快照到达清位
let ops = [];                     // {id,kind,task,payload,state,claimId,error}
let nextOpId = 1;
let ackCount = 0;
let ackResults = [];
let lastAdd = {};                 // 最近一次 /workspace/control action=add 的请求与响应
let addCount = 0;
let addAttempts = 0;
let addBehavior = null;           // 测试注入：{status, body, raw, okFalse, delayMs, onAttempt, once}
let addBodies = [];
let nativeTasks = [];             // action=add 已入队的任务（顺序即 daemon 队列；重复请求计 existing）
let bridgeOnline = false;
let bridgeVersion = '';
let bridgeQueue = [];
let bridgeResults = [];
let bridgeNextId = 1;
const bridgeWaiters = [];
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
};
const PNA = { 'Access-Control-Allow-Private-Network': 'true' };
const json = (res, code, body, headers) => {
  res.writeHead(code, { ...headers, 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readJson = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
};
const pendingOps = () => ops.filter((op) => op.state === 'pending');

http.createServer(async (req, res) => {
  const headers = { ...cors, ...PNA };
  if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }
  const url = new URL(req.url, 'http://127.0.0.1:7343');
  if (req.method === 'GET' && url.pathname === '/ping') {
    json(res, 200, {
      ok: true, name: 'ntr-daemon', port: 7343, version: 'v0.0.0-stub',
      pendingAuth, pendingWorkspace,
      pendingAuthWorkers,
      pendingWorkspaceOps: pendingOps().length,
      browserBridgeActive: bridgeQueue.length > 0,
      crawler: { loaded: false, providers: [], transport: 'auto' },
    }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/request-auth') {
    const body = await readJson(req).catch(() => ({}));
    pendingAuth = true;
    // 与真实 daemon 的 requestAuth 同语义：TTL 窗口内 withWorkers 取或，仅凭据请求不得降级挂起的导入
    pendingAuthWorkers = (body && body.withWorkers === true) || pendingAuthWorkers;
    json(res, 200, { ok: true, withWorkers: pendingAuthWorkers }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/request-workspace') {
    pendingWorkspace = true;
    json(res, 200, { ok: true }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/auth') {
    last = await readJson(req);
    authCount += 1;
    // 与真实 /auth 同语义：带清单的推送才满足挂起请求；只带 token 的推送留着 flag（TTL 兜底）
    if (Array.isArray(last && last.workers) || !pendingAuthWorkers) {
      pendingAuth = false;
      pendingAuthWorkers = false;
    }
    json(res, 200, { ok: true }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/workspace/snapshot') {
    lastWorkspace = await readJson(req);
    workspaceCount += 1;
    pendingWorkspace = false;
    json(res, 200, { ok: true, imported: 0, updated: 0, revived: 0, finished: 0, tombstoned: 0, unsupported: 0, records: 0 }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/workspace/control') {
    const body = await readJson(req);
    const action = String(body.action || '');
    if (action === 'add') {
      addAttempts += 1;
      addBodies.push({ at: Date.now(), body });
      const behavior = addBehavior && (!addBehavior.onAttempt || addBehavior.onAttempt === addAttempts)
        ? addBehavior
        : null;
      if (behavior) {
        if (behavior.delayMs) await new Promise((r) => setTimeout(r, Math.max(0, Number(behavior.delayMs) || 0)));
        if (behavior.once !== false) addBehavior = null;
        if (behavior.raw !== undefined) {
          res.writeHead(Number(behavior.status) || 200, { ...headers, 'content-type': 'application/json' });
          res.end(String(behavior.raw));
          return;
        }
        if (behavior.okFalse) {
          json(res, Number(behavior.status) || 200, { ok: false, error: String(behavior.error || 'stub 失败') }, headers);
          return;
        }
        if (behavior.status) {
          json(res, Number(behavior.status), behavior.body || { ok: false, error: `stub HTTP ${behavior.status}` }, headers);
          return;
        }
      }
      const raw = body.tasks !== undefined ? body.tasks : body.task;
      const list = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
      const seen = new Set();
      const unsupported = [];
      const accepted = [];
      let added = 0;
      let existing = 0;
      for (const item of list) {
        const task = String((item && typeof item === 'object' ? item.task : item) || '').trim();
        if (!task || seen.has(task)) continue;
        seen.add(task);
        if (/^(local|personal2?)\//.test(task)) {
          unsupported.push({ task, reason: '浏览器本地小说（IndexedDB），daemon 不可执行' });
        } else if (nativeTasks.includes(task)) {
          existing += 1;
        } else {
          accepted.push(task);
          added += 1;
        }
      }
      if (body.top === true) nativeTasks = accepted.concat(nativeTasks);
      else nativeTasks = nativeTasks.concat(accepted);
      lastAdd = { at: Date.now(), body, result: { added, existing, unsupported } };
      addCount += 1;
      if (added === 0 && existing === 0) {
        const reason = unsupported.length > 0
          ? `没有可执行任务：${unsupported.slice(0, 3).map((x) => `${x.task}（${x.reason}）`).join('；')}`
          : '没有任务（tasks 为空）';
        json(res, 400, { ok: false, error: reason, result: lastAdd.result }, headers);
        return;
      }
      json(res, 200, { ok: true, result: lastAdd.result }, headers);
      return;
    }
    json(res, 200, { ok: true, result: { removed: 0 } }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/seed-ops') {
    const body = await readJson(req);
    for (const item of Array.isArray(body.ops) ? body.ops : []) {
      ops.push({ id: nextOpId++, kind: String(item.kind || ''), task: String(item.task || ''), payload: item.payload || {}, state: 'pending', claimId: '', error: '' });
    }
    json(res, 200, { ok: true, ops: ops.length }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/workspace/ops/claim') {
    const body = await readJson(req);
    const claimId = String(body.claimId || 'stub-claim');
    const limit = Math.max(1, Math.min(200, Number(body.limit) || 50));
    const taken = pendingOps().slice(0, limit);
    for (const op of taken) { op.state = 'inflight'; op.claimId = claimId; }
    json(res, 200, { ok: true, claimId, ops: taken }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/workspace/ops/ack') {
    const body = await readJson(req);
    ackCount += 1;
    const results = Array.isArray(body.results) ? body.results : [];
    ackResults.push(...results);
    let applied = 0;
    let failed = 0;
    for (const item of results) {
      const op = ops.find((x) => x.id === Number(item.id));
      if (!op) continue;
      if (item.ok === true) { op.state = 'applied'; applied += 1; } else { op.state = 'failed'; op.error = String(item.error || ''); failed += 1; }
    }
    json(res, 200, { ok: true, applied, failed }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/workspace/ops/retry') {
    let retried = 0;
    for (const op of ops) { if (op.state === 'failed') { op.state = 'pending'; op.error = ''; retried += 1; } }
    json(res, 200, { ok: true, retried }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/browser/hello') {
    const body = await readJson(req);
    bridgeOnline = true;
    bridgeVersion = String(body.version || '');
    json(res, 200, { ok: true, bridge: { connected: true, version: bridgeVersion, pending: bridgeQueue.length } }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/browser/seed') {
    const body = await readJson(req);
    const request = {
      id: String(body.id || `req-${bridgeNextId++}`),
      url: String(body.url || ''), method: String(body.method || 'GET'),
      headers: body.headers || {}, bodyB64: String(body.bodyB64 || ''),
      transport: body.transport === 'tab' ? 'tab' : 'fetch',
      tabUrl: String(body.tabUrl || ''), provider: String(body.provider || ''),
      forceWaitForLoad: body.forceWaitForLoad === true,
    };
    bridgeQueue.push(request);
    // 只投给还活着的长轮询（页面刷新后旧 waiter 已死，投给它等于丢请求）
    while (bridgeWaiters.length && bridgeQueue.length) {
      const waiter = bridgeWaiters.shift();
      if (waiter.dead) continue;
      waiter.resolve(bridgeQueue.shift());
    }
    json(res, 200, { ok: true, request }, headers);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/browser/next') {
    const wait = Math.max(0, Math.min(30000, Number(url.searchParams.get('wait')) || 20000));
    if (bridgeQueue.length) { json(res, 200, { ok: true, request: bridgeQueue.shift() }, headers); return; }
    const item = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), wait || 1);
      const waiter = { resolve, dead: false };
      bridgeWaiters.push(waiter);
      res.on('close', () => { waiter.dead = true; });   // 页面关掉/刷新：标记 waiter 作废
    });
    if (!item) { res.writeHead(204, headers); res.end(); return; }
    json(res, 200, { ok: true, request: item }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/browser/result') {
    const body = await readJson(req);
    bridgeResults.push(body);
    json(res, 200, { ok: true }, headers);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/last') {
    json(res, 200, {
      ...last,
      __count: authCount,
      workspace: lastWorkspace,
      __workspaceCount: workspaceCount,
      __ops: ops,
      __opsApplied: ackResults.filter((x) => x.ok === true).length,
      __ackCount: ackCount,
      __ackResults: ackResults,
      __bridgeOnline: bridgeOnline,
      __bridgeVersion: bridgeVersion,
      __bridgeResults: bridgeResults,
      __lastAdd: lastAdd,
      __addCount: addCount,
      __addAttempts: addAttempts,
      __addBodies: addBodies,
      __nativeTasks: nativeTasks,
    }, headers);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/reset') {
    const body = await readJson(req);
    last = {}; authCount = 0; pendingAuth = false; pendingAuthWorkers = false;
    lastWorkspace = {}; workspaceCount = 0; pendingWorkspace = false;
    ops = []; nextOpId = 1; ackCount = 0; ackResults = [];
    lastAdd = {}; addCount = 0; addAttempts = 0; addBodies = []; nativeTasks = [];
    addBehavior = body.addBehavior || null;
    bridgeOnline = false; bridgeVersion = ''; bridgeQueue = []; bridgeResults = [];
    res.writeHead(200, { ...headers, 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  res.writeHead(404, headers);
  res.end();
}).listen(7343, '127.0.0.1', () => console.log('[stub] listening http://127.0.0.1:7343'));
