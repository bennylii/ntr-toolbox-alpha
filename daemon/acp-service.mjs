// daemon/acp-service.mjs —— Antigravity ACP（agy acp）本机 CLI stdio JSON-RPC 2.0 客户端与进程池（零依赖）
// 行为参考 linguagacha/src/backend/acp/{acp-process,acp-client,acp-mcp-bridge,acp-service}.ts
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VERSION } from './version.mjs';

export const ACP_MCP_BRIDGE_NAME = 'ntr-bridge';

const EOF_GRACE_MS = 300;
const FORCE_GRACE_MS = 1500;
const RPC_TIMEOUT_MS = 60_000;
const IDLE_MS = 600_000;
const SHARED_MAX_SESSIONS = 200;
const CALL_GROUP_MS = 50;
const ORPHAN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NOTICE_CHARS = 16_384;
const MAX_STDERR_CHARS = 16_384;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MCP_MAX_BYTES = 16 * 1024 * 1024;
const ACP_AUTH_REQUIRED_CODE = -32000;

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const PLACEHOLDER_MODEL = /^MODEL_PLACEHOLDER_[A-Za-z0-9_]+$/u;
const RATE_LIMIT_RE = /(?:^|\D)429(?:$|\D)|RESOURCE_EXHAUSTED/iu;
const DB_SUFFIXES = ['.db', '.db-wal', '.db-shm', '.db-journal'];
const LOCAL_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1'];
const LOCAL_NO_PROXY = LOCAL_NO_PROXY_HOSTS.join(',');
const PROXY_ENV_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

const AGENT_DECLARATION = [
  '---',
  'name: ntr',
  'description: NTR ToolBox Daemon host agent',
  'mainAgent: true',
  'subagent: false',
  'tools: []',
  '---',
  '',
].join('\n');

const acpError = (msg, status = undefined, extra = {}) =>
  Object.assign(new Error(String(msg || 'ACP 请求失败')), { status, ...extra });

const safeJsonObj = (raw) => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const p = JSON.parse(String(raw == null ? '{}' : raw));
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
};

const rec = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const recArr = (v) => (Array.isArray(v) ? v.map(rec) : []);

export const neutralizeSlashCommands = (text) =>
  String(text == null ? '' : text).replace(/(^\/|(?<!\S)\/(?:plan|usage|logout)\b)/gu, (m) => '\u200b' + m);

export function buildAcpProcessEnv(sourceEnv = process.env, proxyUrl = '') {
  const env = { ...sourceEnv };
  const normalizedProxy = String(proxyUrl || '').trim();
  const existingNoProxy = [];

  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'AGY_CLI_DISABLE_AUTO_UPDATE') {
      delete env[key];
      continue;
    }
    if (upper === 'NO_PROXY') {
      const val = env[key];
      if (typeof val === 'string' && val.trim() !== '') {
        for (const item of val.split(',')) {
          const trimmed = item.trim();
          if (trimmed) existingNoProxy.push(trimmed);
        }
      }
      delete env[key];
      continue;
    }
    if (normalizedProxy && PROXY_ENV_KEYS.has(upper)) {
      delete env[key];
    }
  }

  if (normalizedProxy) {
    Object.assign(env, {
      HTTP_PROXY: normalizedProxy,
      http_proxy: normalizedProxy,
      HTTPS_PROXY: normalizedProxy,
      https_proxy: normalizedProxy,
      ALL_PROXY: normalizedProxy,
      all_proxy: normalizedProxy,
      NO_PROXY: LOCAL_NO_PROXY,
      no_proxy: LOCAL_NO_PROXY,
    });
  } else {
    const mergedNoProxy = [...new Set([...LOCAL_NO_PROXY_HOSTS, ...existingNoProxy])].join(',');
    Object.assign(env, { NO_PROXY: mergedNoProxy, no_proxy: mergedNoProxy });
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return env;
}

export async function prepareAcpDir(root) {
  const cwdDir = path.join(root, 'cwd');
  await fsp.mkdir(cwdDir, { recursive: true });
  const marker = path.join(cwdDir, '.git');
  if (!fs.existsSync(marker)) await fsp.writeFile(marker, '', 'utf8');

  const agentDir = path.join(root, 'gemini', 'config', 'agents', 'ntr');
  await fsp.mkdir(agentDir, { recursive: true });
  const agentFile = path.join(agentDir, 'agent.md');
  if (!fs.existsSync(agentFile) || fs.readFileSync(agentFile, 'utf8') !== AGENT_DECLARATION) {
    await fsp.writeFile(agentFile, AGENT_DECLARATION, 'utf8');
  }

  const cutoff = Date.now() - Math.max(ORPHAN_SESSION_TTL_MS, os.uptime() * 1000);
  const dataDir = path.join(root, 'gemini', 'antigravity-cli');
  const sweep = async (dir, matchFn) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e && e.code === 'ENOENT') return;
      throw e;
    }
    for (const entry of entries) {
      if (!matchFn(entry)) continue;
      const target = path.join(dir, entry.name);
      try {
        const st = await fsp.lstat(target);
        if (st.mtimeMs < cutoff) {
          await fsp.rm(target, { recursive: entry.isDirectory(), force: true });
        }
      } catch (e) {
        if (!e || !['ENOENT', 'EBUSY', 'EPERM', 'ENOTEMPTY'].includes(e.code || '')) throw e;
      }
    }
  };
  await sweep(path.join(dataDir, 'brain'), (e) => e.isDirectory() && UUID_RE.test(e.name));
  await sweep(path.join(dataDir, 'conversations'), (e) =>
    e.isFile() && DB_SUFFIXES.some((s) => e.name.endsWith(s) && UUID_RE.test(e.name.slice(0, -s.length))));
  await sweep(path.join(dataDir, 'annotations'), (e) =>
    e.isFile() && e.name.endsWith('.pbtxt') && UUID_RE.test(e.name.slice(0, -6)));
  await sweep(path.join(dataDir, 'crashes'), (e) =>
    e.isFile() && e.name.startsWith('crash_') && e.name.endsWith('.log'));
}

function parseRetryAfterMs(text) {
  const m = /(?:resets?\s+in|after|\bin|retry[^\r\n\d]*)\s*((?:\d+(?:\.\d+)?\s*[hms])(?:\s*\d+(?:\.\d+)?\s*[hms])*)\b/iu.exec(text);
  if (!m) return 0;
  let ms = 0;
  for (const [, value, unit] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/giu)) {
    const u = unit.toLowerCase();
    ms += Number(value) * (u === 'h' ? 3_600_000 : u === 'm' ? 60_000 : 1_000);
  }
  return ms > 0 ? Math.round(ms) : 0;
}

export function classifyAcpNotice(text) {
  const notice = String(text || '').trim();
  if (!notice.startsWith('⚠ ') || notice.length > MAX_NOTICE_CHARS || /\r?\n[ \t]*\r?\n/u.test(notice)) return null;
  const body = notice.slice(2);
  if (body === 'Model produced invalid output.') return 'retry_noise';
  const quota = /^(?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model\b|RESOURCE_EXHAUSTED \(code (?:429|8)\)(?::|$|\s))/iu.test(body);
  const fatal =
    /^(?:agent executor error:|failed to construct executor:|request failed (?:\(code [45]\d{2}\):|with status [45]\d{2}:|with empty body \(code [45]\d{2}\)$))/iu.test(body) ||
    /^[A-Z][A-Z0-9_]{2,} \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::|$|\s)/u.test(body);
  if (!quota && !fatal) return null;
  const codeMatch = /(?:Error|code|status)\s*\(?([45]\d{2})\)?/iu.exec(body);
  const codeNum = codeMatch ? Number(codeMatch[1]) : 0;
  const status = (quota || codeNum === 429 || /\bRESOURCE_EXHAUSTED\b/u.test(body)) ? 429 : (codeNum || undefined);
  const retryAfterMs = status === 429 ? parseRetryAfterMs(body) : 0;
  return acpError(body, status, { retryAfterMs });
}

const redactDiagnostic = (line) => String(line || '')
  .replace(/(Bearer\s+)[^\s"']+/giu, '$1[redacted]')
  .replace(/((?:access_token|refresh_token|api_key|password|client_secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/giu, '$1[redacted]');

export function extractModelOptions(session) {
  const options = recArr(session && session.configOptions);
  const modelOpt = options.find((o) => o.id === 'model');
  const rawValues = recArr(modelOpt && modelOpt.options).flatMap((o) => (o.options ? recArr(o.options) : [o]));
  const items = rawValues.length ? rawValues : recArr(rec(session && session.models).availableModels);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = item.value ?? item.modelId;
    if (typeof id !== 'string' || !id || PLACEHOLDER_MODEL.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(item.name || id), ownedBy: 'antigravity-acp' });
  }
  return out;
}

const findThoughtOption = (options) =>
  options.find((o) => o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'thinking_level');

const currentModelOf = (options) => {
  const id = (options || []).find((o) => o.id === 'model')?.currentValue;
  return typeof id === 'string' && !PLACEHOLDER_MODEL.test(id) ? id : '';
};

const normalizeAcpUsage = (usage) => {
  const u = rec(usage);
  const num = (k) => Math.max(0, Math.floor(Number(u[k]) || 0));
  const promptTokens = num('inputTokens') + num('cachedReadTokens') + num('cachedWriteTokens');
  const completionTokens = num('outputTokens');
  return (promptTokens || completionTokens) ? { promptTokens, completionTokens } : null;
};

export async function openMcpBridge(tools, version, onCall) {
  const token = crypto.randomBytes(16).toString('hex');
  const credential = 'Bearer ' + token;
  const flatTools = (Array.isArray(tools) ? tools : []).map((t) => {
    const fn = (t && t.function) || t || {};
    return {
      name: String(fn.name || ''),
      description: String(fn.description || ''),
      parameters: fn.parameters || { type: 'object', properties: {} },
    };
  });

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== credential) {
      res.writeHead(401).end();
      return;
    }
    let id = null;
    const respond = (payload) => {
      if (!res.destroyed && !res.headersSent) {
        res.writeHead(200, { 'content-type': 'application/json' });
      }
      if (!res.destroyed) res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    };
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MCP_MAX_BYTES) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const frame = rec(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      const params = rec(frame.params);
      id = frame.id;
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (frame.method === 'initialize') {
        respond({
          result: {
            protocolVersion: params.protocolVersion ?? '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: ACP_MCP_BRIDGE_NAME, version },
          },
        });
      } else if (frame.method === 'tools/list') {
        respond({
          result: {
            tools: flatTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })),
          },
        });
      } else if (frame.method === 'tools/call') {
        const tool = flatTools.find((t) => t.name === params.name);
        if (!tool) {
          respond({ error: { code: -32602, message: `Unknown tool: ${params.name || ''}` } });
          return;
        }
        const args = safeJsonObj(params.arguments);
        const result = await onCall({ id: 'acp_' + crypto.randomUUID(), name: tool.name, args });
        respond({ result });
      } else {
        respond({ error: { code: -32601, message: 'Method not found' } });
      }
    } catch (e) {
      if (!res.destroyed && !res.headersSent) {
        respond({ error: { code: -32603, message: (e && e.message) || 'MCP request failed' } });
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw acpError('无法启动 ACP MCP 桥接服务');

  return {
    descriptor: {
      type: 'http',
      name: ACP_MCP_BRIDGE_NAME,
      url: `http://127.0.0.1:${addr.port}/mcp`,
      headers: [{ name: 'Authorization', value: credential }],
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      try { server.closeAllConnections(); } catch { /* ignore */ }
    }),
  };
}

function fallbackAgyBinary() {
  const root = process.env[process.platform === 'win32' ? 'LOCALAPPDATA' : 'HOME'];
  if (!root) return '';
  return process.platform === 'win32'
    ? path.join(root, 'agy', 'bin', 'agy.exe')
    : path.join(root, '.local', 'bin', 'agy');
}

async function startAcpProcess({ root, isolated, proxyUrl, report, binaryPath = '', spawnImpl = null }) {
  const cwd = path.join(root, 'cwd');
  const dataDir = path.join(root, 'gemini', 'antigravity-cli');
  const windows = process.platform === 'win32';
  const args = [
    'acp',
    ...(isolated ? ['--process-per-session'] : []),
    '--include-default-customizations=false',
    '--disable-telemetry',
    '--gemini-dir',
    path.join(root, 'gemini'),
    '--agent',
    'ntr',
    '--log-file',
    windows ? 'NUL' : '/dev/null',
  ];
  const env = buildAcpProcessEnv(process.env, proxyUrl);
  const doSpawn = typeof spawnImpl === 'function' ? spawnImpl : spawn;

  const spawnOnce = async (bin) => {
    const child = doSpawn(bin, args, {
      cwd,
      env,
      windowsHide: true,
      detached: !windows,
      stdio: 'pipe',
    });
    const exited = new Promise((resolve) => child.once('close', () => resolve()));
    await once(child, 'spawn');
    return { child, exited };
  };

  let handle;
  const primary = binaryPath || (windows ? 'agy.exe' : 'agy');
  try {
    handle = await spawnOnce(primary);
  } catch (err) {
    if (!err || err.code !== 'ENOENT' || binaryPath) {
      if (err && err.code === 'ENOENT') {
        throw acpError('未找到本机 Antigravity CLI（agy）', undefined, { reason: 'acp_binary_not_found' });
      }
      throw err;
    }
    const fb = fallbackAgyBinary();
    if (!fb || !fs.existsSync(fb)) {
      throw acpError('未找到本机 Antigravity CLI（agy）', undefined, { reason: 'acp_binary_not_found' });
    }
    try {
      handle = await spawnOnce(fb);
    } catch (fbErr) {
      if (fbErr && fbErr.code === 'ENOENT') {
        throw acpError('未找到本机 Antigravity CLI（agy）', undefined, { reason: 'acp_binary_not_found' });
      }
      throw fbErr;
    }
  }

  const { child, exited } = handle;
  const sessions = new Set();
  let closing = null;

  const waitForExit = (ms) => Promise.race([
    exited.then(() => true),
    delay(ms, false, { ref: false }),
  ]);

  const forceExit = async () => {
    if (child.pid === undefined) return;
    if (windows) {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => execFile(
          'taskkill',
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: FORCE_GRACE_MS },
          () => resolve(),
        ));
      }
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e && e.code !== 'ESRCH') throw e; }
    }
  };

  const close = async () => {
    try { if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end(); } catch { /* ignore */ }
    try {
      if (!(await waitForExit(EOF_GRACE_MS))) {
        await forceExit();
        await waitForExit(FORCE_GRACE_MS);
      }
    } finally {
      for (const id of [...sessions]) {
        let ok = true;
        const rm = async (target, recursive = false) => {
          try { await fsp.rm(target, { recursive, force: true }); }
          catch (e) { ok = false; report(e); }
        };
        for (const suffix of DB_SUFFIXES) await rm(path.join(dataDir, 'conversations', id + suffix));
        await rm(path.join(dataDir, 'brain', id), true);
        await rm(path.join(dataDir, 'annotations', id + '.pbtxt'));
        if (ok) sessions.delete(id);
      }
    }
  };

  return {
    child,
    cwd,
    exited,
    get shouldRotate() { return sessions.size >= SHARED_MAX_SESSIONS; },
    trackSession(id) { if (UUID_RE.test(id)) sessions.add(id); },
    close: () => {
      if (closing) return closing;
      let failed = false;
      closing = close()
        .catch((e) => { failed = true; throw e; })
        .finally(() => { if (failed || sessions.size > 0) closing = null; });
      return closing;
    },
  };
}

export class AcpClient {
  constructor(proc, { observeAuth = () => {}, report = () => {} } = {}) {
    this.process = proc;
    this.observeAuth = observeAuth;
    this.report = report;
    this.appendSupported = false;
    this.listSupported = false;
    this.closeSupported = false;
    this.options = new Map();
    this.prompts = new Map();
    this.nextId = 0;
    this.pending = new Map();
    this.failure = null;
    this.writableError = null;
    this.closeTimer = null;

    const { child } = proc;
    let parts = [];
    let bytes = 0;
    child.stdout.on('data', (chunk) => {
      if (this.failure) return;
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(0x0a, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        bytes += part.length;
        if (bytes > MAX_FRAME_BYTES) {
          parts = [];
          this._fail(acpError('ACP 协议帧超出长度上限'));
          return;
        }
        if (end < 0) {
          parts.push(part);
          return;
        }
        const line = parts.length ? Buffer.concat([...parts, part], bytes) : part;
        parts = [];
        bytes = 0;
        start = end + 1;
        let msg;
        try { msg = rec(JSON.parse(line.toString('utf8'))); } catch { continue; }
        this._receive(msg);
      }
    });

    let stderrTail = '';
    let stderrLine = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderrLine += chunk;
      const lines = stderrLine.split(/\r?\n/u);
      stderrLine = lines.pop() ?? '';
      for (const l of lines) {
        stderrTail = (stderrTail + redactDiagnostic(l) + '\n').slice(-MAX_STDERR_CHARS);
      }
      if (stderrLine.length > MAX_STDERR_CHARS) stderrLine = '';
    });

    child.stdin.on('error', (err) => {
      if (this.writableError) return;
      this.writableError = err;
      this.closeTimer = setTimeout(() => this._fail(err), FORCE_GRACE_MS);
      if (typeof this.closeTimer.unref === 'function') this.closeTimer.unref();
    });

    void proc.exited.then(() => {
      const stderr = (stderrTail + redactDiagnostic(stderrLine)).slice(-MAX_STDERR_CHARS);
      this._fail(acpError('Antigravity CLI 进程已退出' + (stderr ? `：${stderr.trim()}` : '')));
    });
  }

  _fail(error) {
    clearTimeout(this.closeTimer);
    this.closeTimer = null;
    if (this.failure) return;
    this.failure = error;
    for (const d of this.pending.values()) d.reject(error);
    this.pending.clear();
    void this.process.close().catch(this.report);
  }

  _send(frame) {
    if (this.failure) throw this.failure;
    if (this.writableError) throw this.writableError;
    if (this.process.child.stdin.destroyed || this.process.child.stdin.writableEnded) {
      throw acpError('ACP 连接已关闭');
    }
    this.process.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  _observeOptions(sessionId, result) {
    const opts = recArr(result && result.configOptions);
    if (opts.length > 0) this.options.set(sessionId, opts);
  }

  _receive(msg) {
    if (this.failure) return;
    const method = msg.method;
    const id = msg.id;
    const params = rec(msg.params);

    if (typeof method === 'string') {
      if (method === 'session/update') {
        const sid = params.sessionId;
        if (typeof sid !== 'string') return;
        const p = this.prompts.get(sid);
        if (p) p.update(rec(params.update));
        return;
      }
      if (this.writableError || this.process.child.stdin.destroyed || this.process.child.stdin.writableEnded) return;
      if (id === undefined) return;
      if (method === 'session/request_permission') {
        const toolName = String(rec(params.toolCall).name || '');
        const allow = toolName.startsWith('mcp_' + ACP_MCP_BRIDGE_NAME + '_')
          ? recArr(params.options).find((o) => o.kind === 'allow_once' || o.optionId === 'allow')
          : null;
        this._send({
          id,
          result: {
            outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' },
          },
        });
      } else if (method === 'elicitation/create') {
        this._send({ id, result: { action: 'cancel' } });
      } else {
        this._send({ id, error: { code: -32601, message: 'Method not found' } });
      }
      return;
    }

    if (typeof id !== 'number') return;
    const reply = this.pending.get(id);
    if (!reply) return;
    if (msg.error) {
      const err = rec(msg.error);
      if (err.code === ACP_AUTH_REQUIRED_CODE) {
        this.observeAuth('disconnected', 'Antigravity CLI 未登录，请在终端运行 agy 或 agy acp --login');
        reply.reject(acpError('Antigravity CLI 未登录，请在终端运行 agy 或 agy acp --login', 401, {
          reason: 'auth_required',
        }));
        return;
      }
      const errMsg = String(err.message || err.code || 'ACP 调用错误');
      const status = RATE_LIMIT_RE.test(errMsg) ? 429 : Number(err.status || 0) || undefined;
      reply.reject(acpError(errMsg, status, { retryAfterMs: status === 429 ? parseRetryAfterMs(errMsg) : 0 }));
    } else {
      reply.resolve(rec(msg.result));
    }
  }

  async _call(method, params, signal) {
    if (signal && signal.aborted) throw signal.reason || acpError('aborted');
    const id = ++this.nextId;
    const reply = Promise.withResolvers();
    const timer = method === 'session/prompt'
      ? null
      : setTimeout(
          () => reply.reject(acpError('ACP 请求超时：' + method)),
          method === 'session/close' ? FORCE_GRACE_MS : RPC_TIMEOUT_MS,
        );
    const onAbort = () => reply.reject((signal && signal.reason) || acpError('aborted'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    this.pending.set(id, reply);
    try {
      this._send({ id, method, params });
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      this.pending.delete(id);
    }
  }

  async initialize(version, signal) {
    const result = await this._call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'ntr-toolbox-daemon', version },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, signal);
    if (result.protocolVersion !== 1) throw acpError('不支持的 ACP 协议版本');
    const caps = rec(result.agentCapabilities);
    const meta = rec(caps._meta);
    this.appendSupported = rec(rec(meta.antigravity).systemPrompt).append === true;
    const sessions = rec(caps.sessionCapabilities ?? caps.session_capabilities);
    this.closeSupported = Boolean(sessions.close);
    this.listSupported = Boolean(sessions.list);
  }

  async checkAuth(signal) {
    if (this.listSupported) {
      await this._call('session/list', { cwd: this.process.cwd }, signal);
      this.observeAuth('connected', '');
      return;
    }
    const session = await this.newSession([], signal);
    await this.closeSession(session.sessionId).catch(this.report);
  }

  async newSession(mcpServers, signal, system = '') {
    if (system && !this.appendSupported) {
      throw acpError('当前 Antigravity CLI 版本不支持系统提示词注入，请更新 CLI', 400);
    }
    const result = await this._call('session/new', {
      cwd: this.process.cwd,
      mcpServers,
      ...(system ? { _meta: { antigravity: { systemPrompt: { append: system } } } } : {}),
    }, signal);
    const sid = result.sessionId;
    if (typeof sid !== 'string' || !sid) throw acpError('ACP 未返回 sessionId');
    this.process.trackSession(sid);
    this.observeAuth('connected', '');
    const curMode = rec(result.modes).currentModeId;
    if (typeof curMode === 'string' && curMode !== 'default') {
      try {
        await this._call('session/set_mode', { sessionId: sid, modeId: 'default' }, signal);
      } catch (e) {
        await this.closeSession(sid).catch(this.report);
        throw e;
      }
    }
    this._observeOptions(sid, result);
    return { ...result, sessionId: sid };
  }

  async select(sessionId, model, thinkingLevel, signal) {
    const setOpt = async (configId, value) => {
      const result = await this._call('session/set_config_option', { sessionId, configId, value }, signal);
      this._observeOptions(sessionId, result);
      const opts = this.options.get(sessionId) || [];
      if (!opts.some((o) => o.id === configId && o.currentValue === value)) {
        throw acpError(`Antigravity 未接受配置 ${configId}=${value}`, 400);
      }
    };
    const opts = this.options.get(sessionId) || [];
    if (model && currentModelOf(opts) !== model) {
      await setOpt('model', model);
    }
    const lvl = String(thinkingLevel || '').trim().toLowerCase();
    if (!lvl || lvl === 'default' || lvl === '__default__') return;
    const thought = findThoughtOption(this.options.get(sessionId) || []);
    const thoughtId = thought && thought.id;
    if (!thought || typeof thoughtId !== 'string' || !recArr(thought.options).some((o) => o.value === lvl)) {
      throw acpError(`Antigravity 模型 ${model || ''} 不支持思考档位：${lvl}`, 400);
    }
    if (thought.currentValue !== lvl) await setOpt(thoughtId, lvl);
  }

  async prompt(sessionId, promptBlocks, signal, onChunk) {
    if (signal && signal.aborted) throw signal.reason || acpError('aborted');
    let noticeError = null;
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(acpError('Antigravity 响应超时')), IDLE_MS);
    if (typeof timer.unref === 'function') timer.unref();

    this.prompts.set(sessionId, {
      update: (raw) => {
        timer.refresh();
        const text = rec(raw.content).text;
        if (typeof text !== 'string') return;
        const kind = raw.sessionUpdate;
        if (kind === 'agent_message_chunk') {
          const notice = classifyAcpNotice(text);
          if (notice === 'retry_noise') return;
          if (notice) {
            if (!noticeError) noticeError = notice;
            return;
          }
          onChunk({ type: 'text', text });
        } else if (kind === 'agent_thought_chunk') {
          onChunk({ type: 'thinking', text });
        }
      },
    });

    const combined = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
    const grace = new AbortController();
    let killTimer = null;
    const onCancel = () => {
      try { this._send({ method: 'session/cancel', params: { sessionId } }); }
      catch (e) { grace.abort(e); return; }
      killTimer = setTimeout(() => grace.abort(combined.reason || acpError('aborted')), FORCE_GRACE_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    };
    combined.addEventListener('abort', onCancel, { once: true });
    try {
      const result = await this._call('session/prompt', { sessionId, prompt: promptBlocks }, grace.signal);
      if (combined.aborted) throw combined.reason || acpError('aborted');
      if (noticeError) throw noticeError;
      return result;
    } finally {
      clearTimeout(killTimer);
      clearTimeout(timer);
      combined.removeEventListener('abort', onCancel);
      this.prompts.delete(sessionId);
    }
  }

  async closeSession(sessionId) {
    this.options.delete(sessionId);
    if (!this.closeSupported) return;
    await this._call('session/close', { sessionId });
  }
}

const textOfMsg = (content) => (Array.isArray(content)
  ? content.map((c) => (c && typeof c === 'object' ? (c.text || '') : String(c == null ? '' : c))).join('')
  : String(content == null ? '' : content));

function messagesToAcp(messages) {
  const systemParts = [];
  const conv = [];
  for (const m of messages || []) {
    if (!m) continue;
    const text = textOfMsg(m.content);
    if (m.role === 'system' || m.role === 'developer') {
      if (text) systemParts.push(text);
    } else {
      conv.push(m);
    }
  }
  let blocks;
  if (conv.length === 1 && conv[0].role === 'user') {
    blocks = [{ type: 'text', text: neutralizeSlashCommands(textOfMsg(conv[0].content)) }];
  } else {
    blocks = conv.map((m) => {
      const body = textOfMsg(m.content);
      const calls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        ? '\n' + m.tool_calls.map((tc) => JSON.stringify(tc)).join('\n')
        : '';
      const prefix = m.role === 'tool'
        ? `${m.name || 'tool'} (${m.tool_call_id || ''}) result`
        : m.role;
      return { type: 'text', text: `${prefix}\n${neutralizeSlashCommands(body + calls)}` };
    });
  }
  return { system: systemParts.join('\n\n'), promptBlocks: blocks.length ? blocks : [{ type: 'text', text: 'ping' }] };
}

export function createAcpService({
  rootDir,
  getProxyUrl = () => '',
  version = VERSION,
  log = console,
  binaryPath = '',
  spawnImpl = null,
} = {}) {
  let setupPromise = null;
  let shared = null; // { client: Promise<AcpClient>, active: number, timer }
  let probed = false;
  let checkingPromise = null;
  let disposed = false;
  const activeOps = new Set();
  const state = { status: 'idle', revision: 0, error: '' };
  const stopCtrl = new AbortController();

  const report = (err) => {
    if (err && log && log.error) log.error('[acp]', (err && err.message) || err);
  };

  const setStatus = (nextStatus, nextError = '', confirmed = false) => {
    if (disposed) return;
    if (confirmed) probed = true;
    const errText = String(nextError || '');
    if (state.status === nextStatus && state.error === errText) return;
    state.status = nextStatus;
    state.error = errText;
    state.revision += 1;
  };

  const track = async (promise) => {
    activeOps.add(promise);
    try { return await promise; } finally { activeOps.delete(promise); }
  };

  const openClient = async (isolated, signal) => {
    if (signal && signal.aborted) throw signal.reason || acpError('aborted');
    if (!setupPromise) {
      setupPromise = prepareAcpDir(rootDir).catch((e) => { setupPromise = null; throw e; });
    }
    await setupPromise;
    if (signal && signal.aborted) throw signal.reason || acpError('aborted');
    const proxyUrl = typeof getProxyUrl === 'function' ? String(getProxyUrl() || '') : '';
    let proc;
    try {
      proc = await startAcpProcess({ root: rootDir, isolated, proxyUrl, report, binaryPath, spawnImpl });
    } catch (e) {
      if (e && e.reason === 'acp_binary_not_found') {
        setStatus('disconnected', e.message, true);
      }
      throw e;
    }
    const client = new AcpClient(proc, {
      observeAuth: (st, msg) => setStatus(st, msg, true),
      report,
    });
    try {
      await client.initialize(version, signal);
      return client;
    } catch (e) {
      await proc.close();
      throw e;
    }
  };

  const acquire = async (isolated, signal) => {
    if (isolated) {
      const client = await openClient(true, signal);
      return { client, release: () => client.process.close() };
    }
    if (!shared) {
      const entry = { client: openClient(false, stopCtrl.signal), active: 0, timer: null };
      shared = entry;
      const forget = () => {
        clearTimeout(entry.timer);
        if (shared === entry) shared = null;
      };
      void entry.client.then((c) => c.process.exited).then(forget, forget);
    }
    const entry = shared;
    clearTimeout(entry.timer);
    entry.active += 1;
    const release = (client) => {
      entry.active -= 1;
      if (entry.active > 0 || shared !== entry || disposed) return;
      const retire = () => {
        if (shared === entry) shared = null;
        return track(entry.client.then((c) => c.process.close(), () => {}));
      };
      if (client && client.process.shouldRotate) {
        void retire().catch(report);
      } else {
        entry.timer = setTimeout(() => { void retire().catch(report); }, IDLE_MS);
        if (typeof entry.timer.unref === 'function') entry.timer.unref();
      }
    };
    try {
      const client = signal
        ? await Promise.race([
            entry.client,
            new Promise((_, reject) => {
              if (signal.aborted) { reject(signal.reason || acpError('aborted')); return; }
              signal.addEventListener('abort', () => reject(signal.reason || acpError('aborted')), { once: true });
            }),
          ])
        : await entry.client;
      return { client, release: async () => release(client) };
    } catch (e) {
      release();
      throw e;
    }
  };

  const withSession = async (system, signal, isolated, mcpServers, fn) => {
    const { client, release } = await acquire(isolated, signal);
    try {
      const session = await client.newSession(mcpServers, signal, system);
      try {
        return await fn(client, session);
      } finally {
        await client.closeSession(session.sessionId).catch(report);
      }
    } finally {
      await release();
    }
  };

  function snapshot() {
    return { ...state };
  }

  async function checkStatus(force = false) {
    if (disposed) return snapshot();
    if (checkingPromise) return checkingPromise;
    if (!force && probed) return snapshot();
    if (force) probed = false;
    setStatus('checking', '');
    checkingPromise = track((async () => {
      const { client, release } = await acquire(false, stopCtrl.signal);
      try {
        await client.checkAuth(stopCtrl.signal);
      } finally {
        await release();
      }
    })()).catch((e) => {
      const msg = (e && e.message) || String(e);
      if (!probed || state.status === 'checking') setStatus('disconnected', msg, true);
      return snapshot();
    }).then(() => snapshot()).finally(() => { checkingPromise = null; });
    return checkingPromise;
  }

  function listModels() {
    return track(withSession('', stopCtrl.signal, false, [], (_client, session) => extractModelOptions(session)));
  }

  function complete({ model = '', thinkingLevel = '', messages = [], tools = null, signal = null } = {}) {
    return track((async () => {
      const combinedSig = signal ? AbortSignal.any([signal, stopCtrl.signal]) : stopCtrl.signal;
      const { system, promptBlocks } = messagesToAcp(messages);
      const hasTools = Array.isArray(tools) && tools.length > 0;
      let bridge = null;
      const collectedCalls = [];
      const pendingReplies = [];
      const toolCtrl = new AbortController();
      let groupTimer = null;

      if (hasTools) {
        bridge = await openMcpBridge(tools, version, (call) => {
          collectedCalls.push({
            id: call.id,
            name: call.name,
            args: call.args,
            argsRaw: JSON.stringify(call.args || {}),
          });
          clearTimeout(groupTimer);
          groupTimer = setTimeout(() => { toolCtrl.abort(acpError('tool_batch_ready')); }, CALL_GROUP_MS);
          return new Promise((resolve) => pendingReplies.push(resolve));
        });
      }

      const promptSig = hasTools ? AbortSignal.any([combinedSig, toolCtrl.signal]) : combinedSig;
      try {
        return await withSession(
          system,
          combinedSig,
          hasTools,
          bridge ? [bridge.descriptor] : [],
          async (client, session) => {
            await client.select(session.sessionId, model, thinkingLevel, combinedSig);
            let content = '';
            let reasoning = '';
            let rawResult = null;
            try {
              rawResult = await client.prompt(session.sessionId, promptBlocks, promptSig, (chunk) => {
                if (chunk.type === 'text') content += chunk.text;
                else if (chunk.type === 'thinking') reasoning += chunk.text;
              });
            } catch (e) {
              if (hasTools && toolCtrl.signal.aborted && collectedCalls.length > 0 && !(signal && signal.aborted) && !stopCtrl.signal.aborted) {
                return {
                  content,
                  reasoning,
                  toolCalls: collectedCalls,
                  finishReason: 'tool_calls',
                  truncated: false,
                  usage: null,
                };
              }
              throw e;
            }
            const reason = String((rawResult && rawResult.stopReason) || 'end_turn');
            const usage = normalizeAcpUsage(rawResult && rawResult.usage);
            if (collectedCalls.length > 0) {
              return { content, reasoning, toolCalls: collectedCalls, finishReason: 'tool_calls', truncated: false, usage };
            }
            const truncated = reason === 'max_tokens';
            if (!['end_turn', 'max_tokens', 'refusal'].includes(reason)) {
              throw acpError(`Antigravity 异常停止：${reason}`);
            }
            return {
              content,
              reasoning,
              toolCalls: [],
              finishReason: truncated ? 'length' : reason,
              truncated,
              usage,
            };
          },
        );
      } finally {
        clearTimeout(groupTimer);
        while (pendingReplies.length > 0) {
          pendingReplies.shift()({ content: [{ type: 'text', text: 'Cancelled' }], isError: true });
        }
        if (bridge) await bridge.close().catch(report);
      }
    })());
  }

  async function dispose() {
    disposed = true;
    stopCtrl.abort();
    while (activeOps.size > 0) await Promise.allSettled([...activeOps]);
    const s = shared;
    shared = null;
    if (s) {
      clearTimeout(s.timer);
      await s.client.then((c) => c.process.close(), () => {});
    }
    setupPromise = null;
  }

  return {
    snapshot,
    checkStatus,
    listModels,
    complete,
    dispose,
  };
}
