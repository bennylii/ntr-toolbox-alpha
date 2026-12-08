// daemon/store.mjs —— SQLite 封装（node:sqlite，零依赖；接口做薄，必要时可换存储）
// 原则：进程内不驻留章节正文（工作区内存问题的正面修复）；进度/段缓存/指标全部落库。
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { LOCK_TTL_MS, lockPid, pidAlive } from './book-lock.mjs';

export const CHAPTER_PREVIEW_MAX_CHAPTERS = 15;
export const CHAPTER_PREVIEW_MAX_BYTES = 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS books (
  key TEXT PRIMARY KEY, kind TEXT, providerId TEXT, novelId TEXT, origin TEXT,
  title TEXT, sourceLanguage TEXT DEFAULT 'JA',
  lastTextHash TEXT, state TEXT DEFAULT 'idle', lastRunAt INTEGER
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT, job TEXT, startedAt INTEGER,
  finishedAt INTEGER, state TEXT, statsJson TEXT
);
CREATE TABLE IF NOT EXISTS progress (
  bookKey TEXT, chapterKey TEXT, glossaryUuid TEXT, state TEXT, updateAt INTEGER,
  PRIMARY KEY (bookKey, chapterKey)
);
CREATE TABLE IF NOT EXISTS segcache (
  bookKey TEXT, segKey TEXT, zhJson TEXT, updateAt INTEGER,
  PRIMARY KEY (bookKey, segKey)
);
CREATE TABLE IF NOT EXISTS chunks (
  bookKey TEXT, id TEXT, json TEXT, PRIMARY KEY (bookKey, id)
);
CREATE TABLE IF NOT EXISTS ledger (bookKey TEXT PRIMARY KEY, json TEXT, updateAt INTEGER);
CREATE TABLE IF NOT EXISTS chaptermeta (
  bookKey TEXT, chapterKey TEXT, retries INTEGER, updateAt INTEGER,
  PRIMARY KEY (bookKey, chapterKey)
);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT DEFAULT '', kind TEXT, pattern TEXT,
  replacement TEXT DEFAULT '', regex INTEGER DEFAULT 0, case_sensitive INTEGER DEFAULT 0,
  enabled INTEGER DEFAULT 1, priority INTEGER DEFAULT 100, note TEXT DEFAULT '', updateAt INTEGER
);
CREATE TABLE IF NOT EXISTS prompts (
  bookKey TEXT DEFAULT '', slot TEXT, text TEXT DEFAULT '', updateAt INTEGER,
  PRIMARY KEY (bookKey, slot)
);
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY, bookKey TEXT DEFAULT '', title TEXT DEFAULT '', state TEXT DEFAULT 'idle',
  personality TEXT DEFAULT '', summary TEXT DEFAULT '', summaryUpTo INTEGER DEFAULT 0,
  createdAt INTEGER, updatedAt INTEGER
);
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sessionId TEXT, seq INTEGER, role TEXT,
  content TEXT DEFAULT '', toolCallsJson TEXT DEFAULT '', toolCallId TEXT DEFAULT '',
  name TEXT DEFAULT '', usageJson TEXT DEFAULT '', at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_session ON agent_messages(sessionId, seq);
CREATE TABLE IF NOT EXISTS agent_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sessionId TEXT, kind TEXT, payloadJson TEXT DEFAULT '',
  status TEXT DEFAULT 'pending', at INTEGER, resolvedAt INTEGER, resolutionJson TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_agent_decisions_session ON agent_decisions(sessionId, status);
CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT, at INTEGER, glossaryJson TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT, at INTEGER, kind TEXT,
  entriesJson TEXT, note TEXT, status TEXT DEFAULT 'open'
);
CREATE TABLE IF NOT EXISTS metrics (ts INTEGER PRIMARY KEY, rss REAL, heap REAL);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT, runId INTEGER, job TEXT,
  requests INTEGER, promptTokens INTEGER, completionTokens INTEGER, at INTEGER
);
CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS locks (bookKey TEXT PRIMARY KEY, holder TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS warnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bookKey TEXT, chapterId TEXT, lineNo INTEGER,
  code TEXT, detail TEXT, evidenceJson TEXT, runId INTEGER, at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_warnings_book ON warnings(bookKey, code);
CREATE TABLE IF NOT EXISTS workspace_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  bookKey TEXT DEFAULT '',
  kind TEXT DEFAULT '',
  volumeId TEXT DEFAULT '',
  level TEXT DEFAULT '',
  startIndex INTEGER DEFAULT 0,
  endIndex INTEGER DEFAULT 65535,
  origin TEXT DEFAULT 'site',
  state TEXT DEFAULT 'pending',
  progressJson TEXT DEFAULT '',
  siteProgressJson TEXT DEFAULT '',
  siteCreateAt INTEGER DEFAULT 0,
  siteFinishAt INTEGER DEFAULT 0,
  currentChapter TEXT DEFAULT '',
  error TEXT DEFAULT '',
  logJson TEXT DEFAULT '',
  sortOrder INTEGER DEFAULT 0,
  createdAt INTEGER,
  updatedAt INTEGER,
  startedAt INTEGER DEFAULT 0,
  finishedAt INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_workspace_jobs_state ON workspace_jobs(state, sortOrder, id);

CREATE TABLE IF NOT EXISTS workspace_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  task TEXT NOT NULL,
  payloadJson TEXT DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending',
  claimId TEXT DEFAULT '',
  claimedAt INTEGER DEFAULT 0,
  error TEXT DEFAULT '',
  createAt INTEGER NOT NULL,
  appliedAt INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_workspace_ops_state ON workspace_ops(state, id);

-- 审校队列（Agent 只提案、人审后应用）：只存行级 diff，不存整章正文
CREATE TABLE IF NOT EXISTS chapter_edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bookKey TEXT NOT NULL, chapterId TEXT NOT NULL, volumeId TEXT DEFAULT '',
  translator TEXT DEFAULT 'gpt',
  lineNo INTEGER NOT NULL,
  oldText TEXT DEFAULT '', newText TEXT NOT NULL,
  sourceHash TEXT DEFAULT '',          -- 提案时 paragraphJp 的 sha1：原文变了就整批 stale
  state TEXT DEFAULT 'pending',        -- pending | applied | rejected | stale | failed | superseded
  source TEXT DEFAULT 'agent',         -- agent | check | manual
  note TEXT DEFAULT '', agentSession TEXT DEFAULT '',
  createdAt INTEGER, decidedAt INTEGER, appliedAt INTEGER, error TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_chapter_edits_book ON chapter_edits(bookKey, state, chapterId, lineNo);
CREATE TABLE IF NOT EXISTS memories (
  bookKey TEXT PRIMARY KEY,
  text TEXT NOT NULL DEFAULT '',
  updateAt INTEGER
);
-- 有界本地分段草稿缓存（供工作区预览进行中/中断段落；全局 LRU ≤15 章 / ≤1MB）
CREATE TABLE IF NOT EXISTS chapter_preview (
  bookKey TEXT NOT NULL,
  chapterKey TEXT NOT NULL,
  title TEXT DEFAULT '',
  state TEXT DEFAULT 'translating',
  segmentsTotal INTEGER DEFAULT 0,
  segmentsDone INTEGER DEFAULT 0,
  segmentsJson TEXT DEFAULT '[]',
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY (bookKey, chapterKey)
);
CREATE INDEX IF NOT EXISTS idx_chapter_preview_updated ON chapter_preview(updatedAt);
`;

const parseJson = (text, fallback) => {
  if (text === undefined || text === null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};

const workspaceJobRow = (row) => {
  if (!row) return null;
  const { progressJson, siteProgressJson, logJson, ...rest } = row;
  return {
    ...rest,
    progress: parseJson(progressJson, null),
    siteProgress: parseJson(siteProgressJson, null),
    logs: parseJson(logJson, []),
  };
};

const workspaceOpRow = (row) => {
  if (!row) return null;
  const { payloadJson, ...rest } = row;
  return { ...rest, payload: parseJson(payloadJson, null) };
};

const WS_UPDATABLE = new Set([
  'description', 'bookKey', 'kind', 'volumeId', 'level', 'startIndex', 'endIndex',
  'origin', 'state', 'siteCreateAt', 'siteFinishAt', 'currentChapter', 'error',
  'sortOrder', 'startedAt', 'finishedAt',
]);

export class Store {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    this.#migrate();
  }

  // 旧库就地补列：existing rows 一律视为站点快照来源
  #migrate() {
    const cols = this.db.prepare('PRAGMA table_info(workspace_jobs)').all();
    if (!cols.some((c) => c.name === 'origin')) {
      this.db.exec("ALTER TABLE workspace_jobs ADD COLUMN origin TEXT DEFAULT 'site'");
    }
    this.db.exec("UPDATE workspace_jobs SET origin = 'site' WHERE origin IS NULL OR origin = ''");
  }

  // ---- config（token / workers） ----
  getConfig(key) {
    const row = this.db.prepare('SELECT value FROM config WHERE key = ?').get(key);
    return row === undefined ? undefined : JSON.parse(row.value);
  }
  setConfig(key, value) {
    this.db.prepare('INSERT INTO config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  // ---- books ----
  upsertBook(book) {
    this.db.prepare(`
      INSERT INTO books(key, kind, providerId, novelId, origin, title, sourceLanguage, state)
      VALUES(?, ?, ?, ?, ?, ?, ?, 'idle')
      ON CONFLICT(key) DO UPDATE SET title = excluded.title, origin = excluded.origin
    `).run(book.key, book.kind, book.providerId, book.novelId, book.origin || '', book.title || '', book.sourceLanguage || 'JA');
  }
  getBook(key) { return this.db.prepare('SELECT * FROM books WHERE key = ?').get(key) || null; }
  listBooks() { return this.db.prepare('SELECT * FROM books ORDER BY key').all(); }
  setBookTitle(key, title) { this.db.prepare('UPDATE books SET title = ? WHERE key = ?').run(title, key); }
  setTextHash(key, hash) { this.db.prepare('UPDATE books SET lastTextHash = ? WHERE key = ?').run(hash, key); }
  setBookState(key, state) { this.db.prepare('UPDATE books SET state = ?, lastRunAt = ? WHERE key = ?').run(state, Date.now(), key); }
  forgetBook(key) {
    for (const sql of [
      'DELETE FROM books WHERE key = ?',
      'DELETE FROM progress WHERE bookKey = ?',
      'DELETE FROM segcache WHERE bookKey = ?',
      'DELETE FROM chunks WHERE bookKey = ?',
      'DELETE FROM ledger WHERE bookKey = ?',
      'DELETE FROM chaptermeta WHERE bookKey = ?',
      'DELETE FROM locks WHERE bookKey = ?',
      'DELETE FROM workspace_jobs WHERE bookKey = ?',
      'DELETE FROM chapter_edits WHERE bookKey = ?',
      'DELETE FROM memories WHERE bookKey = ?',
      'DELETE FROM chapter_preview WHERE bookKey = ?',
    ]) this.db.prepare(sql).run(key);
  }

  // ---- 章节进度（断点续跑） ----
  getProgress(bookKey, chapterKey) {
    return this.db.prepare('SELECT * FROM progress WHERE bookKey = ? AND chapterKey = ?').get(bookKey, chapterKey) || null;
  }
  listProgress(bookKey) {
    return this.db.prepare('SELECT * FROM progress WHERE bookKey = ? ORDER BY chapterKey').all(bookKey);
  }
  setProgress(bookKey, chapterKey, { glossaryUuid, state }) {
    this.db.prepare(`
      INSERT INTO progress(bookKey, chapterKey, glossaryUuid, state, updateAt) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(bookKey, chapterKey) DO UPDATE SET glossaryUuid = excluded.glossaryUuid, state = excluded.state, updateAt = excluded.updateAt
    `).run(bookKey, chapterKey, glossaryUuid || '', state || 'done', Date.now());
  }

  // ---- 段级翻译缓存 ----
  getSeg(bookKey, segKey) {
    const row = this.db.prepare('SELECT zhJson FROM segcache WHERE bookKey = ? AND segKey = ?').get(bookKey, segKey);
    return row ? JSON.parse(row.zhJson) : undefined;
  }
  putSeg(bookKey, segKey, zhLines) {
    this.db.prepare('INSERT INTO segcache(bookKey, segKey, zhJson, updateAt) VALUES(?, ?, ?, ?) ON CONFLICT(bookKey, segKey) DO UPDATE SET zhJson = excluded.zhJson, updateAt = excluded.updateAt')
      .run(bookKey, segKey, JSON.stringify(zhLines), Date.now());
  }
  segCount(bookKey) { return this.db.prepare('SELECT COUNT(*) c FROM segcache WHERE bookKey = ?').get(bookKey).c; }

  // ---- 分块缓存（daemon 侧断点续跑） ----
  getChunk(bookKey, id) {
    const row = this.db.prepare('SELECT json FROM chunks WHERE bookKey = ? AND id = ?').get(bookKey, id);
    return row ? JSON.parse(row.json) : undefined;
  }
  putChunk(bookKey, id, value) {
    this.db.prepare('INSERT INTO chunks(bookKey, id, json) VALUES(?, ?, ?) ON CONFLICT(bookKey, id) DO UPDATE SET json = excluded.json')
      .run(bookKey, id, JSON.stringify(value));
  }
  chunkCount(bookKey) { return this.db.prepare('SELECT COUNT(*) c FROM chunks WHERE bookKey = ?').get(bookKey).c; }

  // ---- 种子账本 ----
  getLedger(bookKey) {
    const row = this.db.prepare('SELECT json FROM ledger WHERE bookKey = ?').get(bookKey);
    return row ? JSON.parse(row.json) : null;
  }
  setLedger(bookKey, ledger) {
    this.db.prepare('INSERT INTO ledger(bookKey, json, updateAt) VALUES(?, ?, ?) ON CONFLICT(bookKey) DO UPDATE SET json = excluded.json, updateAt = excluded.updateAt')
      .run(bookKey, JSON.stringify(ledger), Date.now());
  }

  // ---- 文本处理规则（预处理/后处理链；bookKey='' 为全局规则） ----
  addRule({ bookKey = '', kind, pattern, replacement = '', regex = 0, case_sensitive = 0, enabled = 1, priority = 100, note = '' }) {
    const r = this.db.prepare(`
      INSERT INTO rules(bookKey, kind, pattern, replacement, regex, case_sensitive, enabled, priority, note, updateAt)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bookKey || '', kind || '', pattern || '', replacement || '', regex ? 1 : 0, case_sensitive ? 1 : 0, enabled ? 1 : 0, priority || 100, note || '', Date.now());
    return Number(r.lastInsertRowid);
  }
  listRules(bookKey = '') {
    return this.db.prepare("SELECT * FROM rules WHERE bookKey = '' OR bookKey = ? ORDER BY priority, id").all(bookKey || '');
  }
  setRuleEnabled(id, enabled) {
    this.db.prepare('UPDATE rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  }
  deleteRule(id) {
    this.db.prepare('DELETE FROM rules WHERE id = ?').run(id);
  }

  // ---- 提示词模板（prefix/base/thinking/suffix；bookKey='' 为全局） ----
  setPrompt(bookKey, slot, text) {
    this.db.prepare(`
      INSERT INTO prompts(bookKey, slot, text, updateAt) VALUES(?, ?, ?, ?)
      ON CONFLICT(bookKey, slot) DO UPDATE SET text = excluded.text, updateAt = excluded.updateAt
    `).run(bookKey || '', slot || '', String(text == null ? '' : text), Date.now());
  }
  listPrompts(bookKey = '') {
    return this.db.prepare("SELECT * FROM prompts WHERE bookKey = '' OR bookKey = ?").all(bookKey || '');
  }
  clearPrompt(bookKey, slot) {
    this.db.prepare('DELETE FROM prompts WHERE bookKey = ? AND slot = ?').run(bookKey || '', slot || '');
  }

  // ---- Agent 记忆（bookKey='' 为全局记忆，否则为单书记忆） ----
  getMemory(bookKey = '') {
    return this.db.prepare('SELECT bookKey, text, updateAt FROM memories WHERE bookKey = ?').get(String(bookKey || '')) || null;
  }
  listMemories(bookKey = '') {
    const k = String(bookKey || '');
    return k
      ? this.db.prepare("SELECT bookKey, text, updateAt FROM memories WHERE bookKey = '' OR bookKey = ? ORDER BY bookKey").all(k)
      : this.db.prepare('SELECT bookKey, text, updateAt FROM memories ORDER BY bookKey').all();
  }
  setMemory(bookKey = '', text = '') {
    const k = String(bookKey || '');
    const t = String(text == null ? '' : text);
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO memories(bookKey, text, updateAt) VALUES(?, ?, ?)
      ON CONFLICT(bookKey) DO UPDATE SET text = excluded.text, updateAt = excluded.updateAt
    `).run(k, t, now);
    return { bookKey: k, text: t, updateAt: now };
  }
  clearMemory(bookKey = '') {
    const r = this.db.prepare('DELETE FROM memories WHERE bookKey = ?').run(String(bookKey || ''));
    return (Number(r.changes) || 0) > 0;
  }

  // ---- Agent：会话 / 消息 / 决定（审批与追问） ----
  createAgentSession({ id, bookKey = '', title = '', personality = '' }) {
    const sid = id || crypto.randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO agent_sessions(id, bookKey, title, state, personality, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(sid, bookKey || '', title || '', 'idle', personality || '', now, now);
    return sid;
  }
  getAgentSession(id) {
    return this.db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(String(id || '')) || null;
  }
  listAgentSessions(limit = 20) {
    return this.db.prepare('SELECT * FROM agent_sessions ORDER BY updatedAt DESC LIMIT ?').all(limit);
  }
  touchAgentSession(id, { state, title } = {}) {
    const row = this.getAgentSession(id);
    if (!row) return;
    this.db.prepare('UPDATE agent_sessions SET updatedAt = ?, state = ?, title = ? WHERE id = ?')
      .run(Date.now(), state === undefined ? row.state : state, title === undefined ? row.title : title, id);
  }
  setAgentPersonality(id, text) {
    this.db.prepare('UPDATE agent_sessions SET personality = ?, updatedAt = ? WHERE id = ?')
      .run(String(text == null ? '' : text), Date.now(), String(id || ''));
  }
  setAgentSummary(id, { summary, summaryUpTo }) {
    this.db.prepare('UPDATE agent_sessions SET summary = ?, summaryUpTo = ?, updatedAt = ? WHERE id = ?')
      .run(String(summary || ''), Number(summaryUpTo) || 0, Date.now(), id);
  }
  appendAgentMessage({ sessionId, role, content = '', toolCalls = null, toolCallId = '', name = '', usage = null }) {
    const last = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM agent_messages WHERE sessionId = ?').get(sessionId);
    const seq = (last ? last.s : 0) + 1;
    const r = this.db.prepare(`
      INSERT INTO agent_messages(sessionId, seq, role, content, toolCallsJson, toolCallId, name, usageJson, at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, seq, role || '', String(content == null ? '' : content),
      toolCalls ? JSON.stringify(toolCalls) : '', toolCallId || '', name || '',
      usage ? JSON.stringify(usage) : '', Date.now());
    return { id: Number(r.lastInsertRowid), seq };
  }
  listAgentMessages(sessionId, { afterSeq = 0, limit = 0 } = {}) {
    const rows = limit > 0
      ? this.db.prepare('SELECT * FROM agent_messages WHERE sessionId = ? AND seq > ? ORDER BY seq LIMIT ?').all(sessionId, afterSeq, limit)
      : this.db.prepare('SELECT * FROM agent_messages WHERE sessionId = ? AND seq > ? ORDER BY seq').all(sessionId, afterSeq);
    return rows.map((r) => ({
      ...r,
      toolCalls: r.toolCallsJson ? JSON.parse(r.toolCallsJson) : null,
      usage: r.usageJson ? JSON.parse(r.usageJson) : null,
    }));
  }
  // 压缩后裁掉已被摘要覆盖的历史（保留 seq > upToSeq）
  trimAgentMessages(sessionId, upToSeq) {
    const r = this.db.prepare('DELETE FROM agent_messages WHERE sessionId = ? AND seq <= ?').run(sessionId, Number(upToSeq) || 0);
    return Number(r.changes) || 0;
  }
  // 截断到 fromSeq 之前（含该条）：重新生成 / 编辑重发用；删尾后新消息会复用 seq，调用方需整表重建 UI
  deleteAgentMessagesFrom(sessionId, fromSeq) {
    const r = this.db.prepare('DELETE FROM agent_messages WHERE sessionId = ? AND seq >= ?').run(sessionId, Number(fromSeq) || 0);
    return Number(r.changes) || 0;
  }
  // 删除会话：连带消息与决定（schema 无外键，手动三连）
  deleteAgentSession(id) {
    const sid = String(id || '');
    if (sid === '' || !this.getAgentSession(sid)) return false;
    this.db.prepare('DELETE FROM agent_messages WHERE sessionId = ?').run(sid);
    this.db.prepare('DELETE FROM agent_decisions WHERE sessionId = ?').run(sid);
    this.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sid);
    return true;
  }
  agentSessionUsage(sessionId) {
    const rows = this.db.prepare("SELECT usageJson FROM agent_messages WHERE sessionId = ? AND usageJson != ''").all(sessionId);
    const total = { promptTokens: 0, completionTokens: 0, requests: 0 };
    for (const row of rows) {
      try {
        const u = JSON.parse(row.usageJson);
        total.promptTokens += Number(u.promptTokens) || 0;
        total.completionTokens += Number(u.completionTokens) || 0;
        total.requests += Number(u.requests) || 0;
      } catch { /* 忽略坏行 */ }
    }
    return total;
  }
  createAgentDecision({ sessionId, kind, payload = null }) {
    const r = this.db.prepare('INSERT INTO agent_decisions(sessionId, kind, payloadJson, status, at) VALUES(?, ?, ?, ?, ?)')
      .run(sessionId, kind || '', payload ? JSON.stringify(payload) : '', 'pending', Date.now());
    return Number(r.lastInsertRowid);
  }
  getAgentDecision(id) {
    const row = this.db.prepare('SELECT * FROM agent_decisions WHERE id = ?').get(Number(id) || 0);
    if (!row) return null;
    return { ...row, payload: row.payloadJson ? JSON.parse(row.payloadJson) : null, resolution: row.resolutionJson ? JSON.parse(row.resolutionJson) : null };
  }
  getPendingAgentDecision(sessionId) {
    const row = this.db.prepare("SELECT * FROM agent_decisions WHERE sessionId = ? AND status = 'pending' ORDER BY id LIMIT 1").get(sessionId);
    if (!row) return null;
    return { ...row, payload: row.payloadJson ? JSON.parse(row.payloadJson) : null, resolution: null };
  }
  resolveAgentDecision(id, status, resolution = null) {
    const r = this.db.prepare('UPDATE agent_decisions SET status = ?, resolvedAt = ?, resolutionJson = ? WHERE id = ? AND status = ?')
      .run(status || 'rejected', Date.now(), resolution ? JSON.stringify(resolution) : '', Number(id) || 0, 'pending');
    return (Number(r.changes) || 0) > 0;
  }
  listAgentDecisions(sessionId, limit = 20) {
    return this.db.prepare('SELECT * FROM agent_decisions WHERE sessionId = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit)
      .map((r) => ({ ...r, payload: r.payloadJson ? JSON.parse(r.payloadJson) : null, resolution: r.resolutionJson ? JSON.parse(r.resolutionJson) : null }));
  }

  // ---- 章节级元数据（质检 RETRY_THRESHOLD 用；只有 daemon 自己翻的章才有记录） ----
  setChapterMeta(bookKey, chapterKey, { retries = 0 } = {}) {
    this.db.prepare(`
      INSERT INTO chaptermeta(bookKey, chapterKey, retries, updateAt) VALUES(?, ?, ?, ?)
      ON CONFLICT(bookKey, chapterKey) DO UPDATE SET retries = excluded.retries, updateAt = excluded.updateAt
    `).run(bookKey, chapterKey, retries || 0, Date.now());
  }
  getChapterMeta(bookKey, chapterKey) {
    return this.db.prepare('SELECT * FROM chaptermeta WHERE bookKey = ? AND chapterKey = ?').get(bookKey, chapterKey) || null;
  }
  listChapterMeta(bookKey) {
    return this.db.prepare('SELECT * FROM chaptermeta WHERE bookKey = ?').all(bookKey);
  }

  // ---- 有界本地分段草稿缓存（工作区实时预览；全局 LRU ≤15 章 / ≤1MB） ----
  upsertChapterPreview(bookKey, chapterKey, data = {}, limits = {}) {
    const bk = String(bookKey || '').trim();
    const ck = String(chapterKey || '').trim();
    if (!bk || !ck) return null;
    const maxChapters = Math.max(1, Math.floor(Number(limits.maxChapters) || CHAPTER_PREVIEW_MAX_CHAPTERS));
    const maxBytes = Math.max(256, Math.floor(Number(limits.maxBytes) || CHAPTER_PREVIEW_MAX_BYTES));
    const normSegs = (Array.isArray(data.segments) ? data.segments : [])
      .filter((s) => s && typeof s === 'object')
      .map((s) => ({
        index: Number(s.index) || 0,
        jp: Array.isArray(s.jp) ? s.jp.map((x) => String(x == null ? '' : x)) : [],
        zh: Array.isArray(s.zh) ? s.zh.map((x) => String(x == null ? '' : x)) : [],
      }))
      .sort((a, b) => a.index - b.index);
    let json = JSON.stringify(normSegs);
    while (normSegs.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
      normSegs.shift();
      json = JSON.stringify(normSegs);
    }
    const now = Number(data.updatedAt) > 0 ? Math.floor(Number(data.updatedAt)) : Date.now();
    const segTotal = Math.max(0, Math.floor(Number(data.segmentsTotal) || normSegs.length));
    const segDone = Math.max(0, Math.floor(Number(data.segmentsDone != null ? data.segmentsDone : normSegs.length)));
    const curBytes = Buffer.byteLength(json, 'utf8');
    this.db.prepare(`
      INSERT INTO chapter_preview(bookKey, chapterKey, title, state, segmentsTotal, segmentsDone, segmentsJson, updatedAt)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bookKey, chapterKey) DO UPDATE SET
        title = excluded.title,
        state = excluded.state,
        segmentsTotal = excluded.segmentsTotal,
        segmentsDone = excluded.segmentsDone,
        segmentsJson = excluded.segmentsJson,
        updatedAt = excluded.updatedAt
    `).run(bk, ck, String(data.title || '').slice(0, 300), String(data.state || 'translating'), segTotal, segDone, json, now);

    // 全局 LRU 淘汰：当前最新写入行保底留 1 条（除非其自身空置仍超限），其余按 updatedAt DESC 淘汰超出章数或总字节的旧条目
    const rows = this.db.prepare(
      'SELECT bookKey, chapterKey, LENGTH(CAST(segmentsJson AS BLOB)) AS bytes, updatedAt FROM chapter_preview ORDER BY updatedAt DESC, rowid DESC',
    ).all();
    let kept = 1;
    let totalBytes = curBytes;
    const delStmt = this.db.prepare('DELETE FROM chapter_preview WHERE bookKey = ? AND chapterKey = ?');
    for (const row of rows) {
      if (row.bookKey === bk && row.chapterKey === ck) continue;
      const b = Number(row.bytes) || 0;
      if (kept >= maxChapters || (totalBytes + b) > maxBytes) {
        delStmt.run(row.bookKey, row.chapterKey);
      } else {
        kept += 1;
        totalBytes += b;
      }
    }
    return { bookKey: bk, chapterKey: ck, segmentsTotal: segTotal, segmentsDone: segDone, bytes: curBytes, updatedAt: now };
  }

  getChapterPreview(bookKey, chapterKey) {
    const row = this.db.prepare('SELECT * FROM chapter_preview WHERE bookKey = ? AND chapterKey = ?')
      .get(String(bookKey || ''), String(chapterKey || ''));
    if (!row) return null;
    return {
      bookKey: row.bookKey,
      chapterKey: row.chapterKey,
      title: row.title || '',
      state: row.state || 'translating',
      segmentsTotal: Number(row.segmentsTotal) || 0,
      segmentsDone: Number(row.segmentsDone) || 0,
      segments: parseJson(row.segmentsJson, []),
      updatedAt: Number(row.updatedAt) || 0,
    };
  }

  listChapterPreviews(bookKey = '') {
    const bk = String(bookKey || '').trim();
    const sql = bk
      ? 'SELECT bookKey, chapterKey, title, state, segmentsTotal, segmentsDone, updatedAt, LENGTH(CAST(segmentsJson AS BLOB)) AS bytes FROM chapter_preview WHERE bookKey = ? ORDER BY updatedAt DESC, rowid DESC'
      : 'SELECT bookKey, chapterKey, title, state, segmentsTotal, segmentsDone, updatedAt, LENGTH(CAST(segmentsJson AS BLOB)) AS bytes FROM chapter_preview ORDER BY updatedAt DESC, rowid DESC';
    return bk ? this.db.prepare(sql).all(bk) : this.db.prepare(sql).all();
  }

  clearChapterPreviews(bookKey = '') {
    const bk = String(bookKey || '').trim();
    return bk
      ? Number(this.db.prepare('DELETE FROM chapter_preview WHERE bookKey = ?').run(bk).changes) || 0
      : Number(this.db.prepare('DELETE FROM chapter_preview').run().changes) || 0;
  }

  // ---- 串行工作区队列（旧 GPT/Sakura 工作区的 daemon 持久化） ----
  addWorkspaceJob(job) {
    const now = Date.now();
    const r = this.db.prepare(`
      INSERT OR IGNORE INTO workspace_jobs(
        task, description, bookKey, kind, volumeId, level, startIndex, endIndex, origin,
        state, progressJson, siteProgressJson, siteCreateAt, siteFinishAt,
        currentChapter, error, logJson, sortOrder, createdAt, updatedAt
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      job.task, job.description || '', job.bookKey || '', job.kind || '', job.volumeId || '',
      job.level || '', job.startIndex || 0, job.endIndex || 65535, job.origin === 'daemon' ? 'daemon' : 'site',
      job.state || 'pending', job.progress ? JSON.stringify(job.progress) : '',
      job.siteProgress ? JSON.stringify(job.siteProgress) : '',
      job.siteCreateAt || 0, job.siteFinishAt || 0, job.currentChapter || '', job.error || '',
      job.logs ? JSON.stringify(job.logs) : '', job.sortOrder || 0, job.createdAt || now, now,
    );
    return (Number(r.changes) || 0) > 0;
  }
  getWorkspaceJob(task) {
    return workspaceJobRow(this.db.prepare('SELECT * FROM workspace_jobs WHERE task = ?').get(String(task)));
  }
  getWorkspaceJobById(id) {
    return workspaceJobRow(this.db.prepare('SELECT * FROM workspace_jobs WHERE id = ?').get(Number(id) || 0));
  }
  listWorkspaceJobs() {
    return this.db.prepare('SELECT * FROM workspace_jobs ORDER BY sortOrder ASC, id ASC').all().map(workspaceJobRow);
  }
  nextWorkspaceJob() {
    return workspaceJobRow(this.db.prepare("SELECT * FROM workspace_jobs WHERE state = 'pending' ORDER BY sortOrder ASC, id ASC LIMIT 1").get());
  }
  listPendingWorkspaceJobs() {
    return this.db.prepare("SELECT * FROM workspace_jobs WHERE state = 'pending' ORDER BY sortOrder ASC, id ASC").all().map(workspaceJobRow);
  }
  // 原子领取：只有仍是 pending 的行才会被改成 running，两条 lane/多进程不会重复领同一行。
  claimWorkspaceJob(task, { startedAt = Date.now() } = {}) {
    const now = Date.now();
    const at = Number(startedAt) || now;
    const progress = { phase: 'start', finished: 0, total: 0, error: 0, at };
    const r = this.db.prepare(
      "UPDATE workspace_jobs SET state = 'running', startedAt = ?, finishedAt = 0, error = '', currentChapter = '', progressJson = ?, updatedAt = ? WHERE task = ? AND state = 'pending'"
    ).run(at, JSON.stringify(progress), now, String(task));
    return (Number(r.changes) || 0) > 0;
  }
  updateWorkspaceJob(task, patch = {}) {
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(patch || {})) {
      if (key === 'progress') { sets.push('progressJson = ?'); values.push(value ? JSON.stringify(value) : ''); continue; }
      if (key === 'siteProgress') { sets.push('siteProgressJson = ?'); values.push(value ? JSON.stringify(value) : ''); continue; }
      if (key === 'logs') { sets.push('logJson = ?'); values.push(value ? JSON.stringify(value.slice(-1000)) : ''); continue; }
      if (!WS_UPDATABLE.has(key)) continue;
      sets.push(`${key} = ?`);
      values.push(value);
    }
    if (sets.length === 0) return false;
    sets.push('updatedAt = ?');
    values.push(Date.now());
    values.push(String(task));
    const r = this.db.prepare(`UPDATE workspace_jobs SET ${sets.join(', ')} WHERE task = ?`).run(...values);
    return (Number(r.changes) || 0) > 0;
  }
  deleteWorkspaceJob(task) {
    return (Number(this.db.prepare('DELETE FROM workspace_jobs WHERE task = ?').run(String(task)).changes) || 0) > 0;
  }
  clearWorkspaceJobs(state) {
    return (Number(this.db.prepare('DELETE FROM workspace_jobs WHERE state = ?').run(String(state)).changes) || 0);
  }
  clearWorkspaceJobsByStates(states) {
    const list = (Array.isArray(states) ? states : [states]).map(String).filter(Boolean);
    if (list.length === 0) return 0;
    const marks = list.map(() => '?').join(', ');
    return (Number(this.db.prepare(`DELETE FROM workspace_jobs WHERE state IN (${marks})`).run(...list).changes) || 0);
  }
  // 全序写入：tasks 按数组顺序排在前，未列出的任务保持原相对顺序排在后面
  setWorkspaceJobOrder(tasks) {
    const rows = this.db.prepare('SELECT task, sortOrder FROM workspace_jobs ORDER BY sortOrder ASC, id ASC').all();
    if (rows.length === 0) return 0;
    const byTask = new Map(rows.map((r) => [String(r.task), r]));
    const order = [];
    const seen = new Set();
    for (const raw of Array.isArray(tasks) ? tasks : []) {
      const key = String(raw == null ? '' : raw);
      if (!key || seen.has(key) || !byTask.has(key)) continue;
      seen.add(key);
      order.push(key);
    }
    for (const r of rows) {
      const key = String(r.task);
      if (seen.has(key)) continue;
      seen.add(key);
      order.push(key);
    }
    const upd = this.db.prepare('UPDATE workspace_jobs SET sortOrder = ?, updatedAt = ? WHERE task = ?');
    const now = Date.now();
    let changed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      order.forEach((task, i) => {
        const row = byTask.get(task);
        if ((Number(row.sortOrder) || 0) === i + 1) return;
        upd.run(i + 1, now, task);
        changed += 1;
      });
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw e;
    }
    return changed;
  }
  recoverWorkspaceJobs() {
    return (Number(this.db.prepare("UPDATE workspace_jobs SET state = 'pending', error = '', updatedAt = ? WHERE state = 'running'").run(Date.now()).changes) || 0);
  }
  workspaceJobStats() {
    const counts = {};
    for (const row of this.db.prepare('SELECT state, COUNT(*) AS n FROM workspace_jobs GROUP BY state').all()) counts[row.state] = row.n;
    return counts;
  }

  // ---- 工作区写回操作（daemon → 站点 workspace-gpt） ----
  addWorkspaceOp(kind, task, payload = null) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO workspace_ops(kind, task, payloadJson, state, createAt)
      VALUES(?, ?, ?, 'pending', ?)
    `).run(String(kind || ''), String(task || ''), payload ? JSON.stringify(payload) : '', now);
    return Number(this.db.prepare('SELECT last_insert_rowid() AS id').get().id) || 0;
  }
  // 领用：pending 或租约过期的 inflight；同一个 claimId 可重复领取（网络重试安全）
  claimWorkspaceOps(claimId, limit = 50, leaseMs = 60000) {
    const n = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const now = Date.now();
    const staleBefore = now - Math.max(10000, Math.floor(Number(leaseMs) || 60000));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare(`
        SELECT * FROM workspace_ops
        WHERE state = 'pending' OR (state = 'inflight' AND claimedAt < ?)
        ORDER BY id ASC LIMIT ?
      `).all(staleBefore, n);
      const mark = this.db.prepare("UPDATE workspace_ops SET state = 'inflight', claimId = ?, claimedAt = ? WHERE id = ?");
      for (const row of rows) mark.run(String(claimId || ''), now, row.id);
      this.db.exec('COMMIT');
      return rows.map((row) => workspaceOpRow({ ...row, state: 'inflight', claimId, claimedAt: now }));
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw e;
    }
  }
  ackWorkspaceOps(claimId, results = []) {
    const now = Date.now();
    let applied = 0;
    let failed = 0;
    const upd = this.db.prepare(`
      UPDATE workspace_ops SET state = ?, error = ?, appliedAt = ?
      WHERE id = ? AND claimId = ? AND state = 'inflight'
    `);
    for (const item of Array.isArray(results) ? results : []) {
      const id = Number(item && item.id);
      if (!Number.isFinite(id)) continue;
      const ok = item && item.ok === true;
      const r = upd.run(ok ? 'applied' : 'failed', String((item && item.error) || '').slice(0, 500), now, id, String(claimId || ''));
      if (Number(r.changes) > 0) { if (ok) applied += 1; else failed += 1; }
    }
    return { applied, failed };
  }
  workspaceOpsStatus() {
    const out = { pending: 0, inflight: 0, failed: 0 };
    for (const row of this.db.prepare('SELECT state, COUNT(*) AS n FROM workspace_ops GROUP BY state').all()) {
      if (row.state in out) out[row.state] = Number(row.n) || 0;
    }
    return out;
  }
  workspaceOpTasks(states = ['pending', 'inflight']) {
    const allowed = new Set((Array.isArray(states) ? states : [states]).map(String));
    const out = new Set();
    for (const row of this.db.prepare('SELECT task, state FROM workspace_ops').all()) {
      if (allowed.has(String(row.state))) out.add(String(row.task));
    }
    return out;
  }
  lastWorkspaceOpError() {
    const row = this.db.prepare("SELECT error FROM workspace_ops WHERE state = 'failed' AND error <> '' ORDER BY id DESC LIMIT 1").get();
    return row ? String(row.error) : '';
  }
  retryFailedWorkspaceOps() {
    return Number(this.db.prepare("UPDATE workspace_ops SET state = 'pending', claimId = '', claimedAt = 0, error = '' WHERE state = 'failed'").run().changes) || 0;
  }
  // 启动/收尾清理：过期租约回到 pending；7 天前的 applied/failed 删除
  purgeWorkspaceOps({ maxAgeMs = 7 * 24 * 60 * 60 * 1000, leaseMs = 60000 } = {}) {
    const now = Date.now();
    const r1 = this.db.prepare("UPDATE workspace_ops SET state = 'pending', claimId = '', claimedAt = 0 WHERE state = 'inflight' AND claimedAt < ?")
      .run(now - Math.max(10000, Number(leaseMs) || 60000));
    const r2 = this.db.prepare("DELETE FROM workspace_ops WHERE state IN ('applied', 'failed') AND appliedAt > 0 AND appliedAt < ?")
      .run(now - Math.max(60000, Number(maxAgeMs) || 0));
    return { reset: Number(r1.changes) || 0, purged: Number(r2.changes) || 0 };
  }
  swapWorkspaceJobOrder(a, b) {
    const left = this.getWorkspaceJob(a);
    const right = this.getWorkspaceJob(b);
    if (!left || !right) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upd = this.db.prepare('UPDATE workspace_jobs SET sortOrder = ?, updatedAt = ? WHERE task = ?');
      const now = Date.now();
      upd.run(Number(right.sortOrder) || 0, now, String(a));
      upd.run(Number(left.sortOrder) || 0, now, String(b));
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { }
      throw e;
    }
  }

  // ---- 质检警告（check 任务全量替换；供 /warnings、agent 工具与工作区数据集消费） ----
  replaceWarnings(bookKey, runId, rows) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM warnings WHERE bookKey = ?').run(bookKey);
      const insert = this.db.prepare('INSERT INTO warnings(bookKey, chapterId, lineNo, code, detail, evidenceJson, runId, at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)');
      const now = Date.now();
      for (const w of rows || []) {
        insert.run(bookKey, String(w.chapterId || ''), Number(w.lineNo) || 0, String(w.code || ''),
          String(w.detail || ''), w.evidence ? JSON.stringify(w.evidence) : '', Number(runId) || 0, now);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return (rows || []).length;
  }
  listWarnings(bookKey, { code = '', limit = 200, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 200)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const rows = code
      ? this.db.prepare('SELECT * FROM warnings WHERE bookKey = ? AND code = ? ORDER BY chapterId, lineNo, id LIMIT ? OFFSET ?').all(bookKey, code, lim, off)
      : this.db.prepare('SELECT * FROM warnings WHERE bookKey = ? ORDER BY chapterId, lineNo, id LIMIT ? OFFSET ?').all(bookKey, lim, off);
    return rows.map((r) => ({ ...r, evidence: r.evidenceJson ? JSON.parse(r.evidenceJson) : null }));
  }
  warningSummary(bookKey) {
    const rows = this.db.prepare('SELECT code, COUNT(*) AS n FROM warnings WHERE bookKey = ? GROUP BY code').all(bookKey);
    const counts = {};
    let total = 0;
    for (const r of rows) { counts[r.code] = r.n; total += r.n; }
    const at = this.db.prepare('SELECT MAX(at) AS at FROM warnings WHERE bookKey = ?').get(bookKey);
    return { total, counts, at: (at && at.at) || 0 };
  }

  // ---- 快照（写回前自动留存，回滚用） ----
  addSnapshot(bookKey, glossary, note) {
    const r = this.db.prepare('INSERT INTO snapshots(bookKey, at, glossaryJson, note) VALUES(?, ?, ?, ?)')
      .run(bookKey, Date.now(), JSON.stringify(glossary), note || '');
    return Number(r.lastInsertRowid);
  }
  listSnapshots(bookKey) {
    return this.db.prepare('SELECT id, at, note FROM snapshots WHERE bookKey = ? ORDER BY id DESC').all(bookKey);
  }
  getSnapshot(id) {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id);
    return row ? { ...row, glossary: JSON.parse(row.glossaryJson) } : null;
  }

  // ---- 提案（未达标条目：人工复核通道） ----
  addProposal({ bookKey, kind, entries, note }) {
    const r = this.db.prepare('INSERT INTO proposals(bookKey, at, kind, entriesJson, note) VALUES(?, ?, ?, ?, ?)')
      .run(bookKey, Date.now(), kind || 'glossary', JSON.stringify(entries || []), note || '');
    return Number(r.lastInsertRowid);
  }
  listProposals(bookKey) {
    const rows = bookKey
      ? this.db.prepare("SELECT * FROM proposals WHERE bookKey = ? ORDER BY id DESC LIMIT 50").all(bookKey)
      : this.db.prepare("SELECT * FROM proposals ORDER BY id DESC LIMIT 50").all();
    return rows.map((r) => ({ ...r, entries: JSON.parse(r.entriesJson || '[]') }));
  }
  closeProposal(id) {
    this.db.prepare("UPDATE proposals SET status = 'closed' WHERE id = ?").run(id);
  }
  getProposal(id) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(Number(id) || 0);
    return row ? { ...row, entries: JSON.parse(row.entriesJson || '[]') } : null;
  }
  setProposalStatus(id, status) {
    this.db.prepare('UPDATE proposals SET status = ? WHERE id = ?').run(String(status || 'closed'), Number(id) || 0);
  }

  // ---- 审校队列（chapter_edits）：行级译文修订提案，人工在控制台审校页应用 ----
  // 只存 diff：oldText/newText/行号与校验快照，进程内不驻留章节正文。
  addChapterEdits(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) return [];
    const ids = [];
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const supersede = this.db.prepare(
        "UPDATE chapter_edits SET state = 'superseded', decidedAt = ? WHERE bookKey = ? AND chapterId = ? AND volumeId = ? AND translator = ? AND lineNo = ? AND state = 'pending'",
      );
      const insert = this.db.prepare(
        `INSERT INTO chapter_edits(bookKey, chapterId, volumeId, translator, lineNo, oldText, newText, sourceHash, state, source, note, agentSession, createdAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      );
      for (const r of list) {
        const bookKey = String(r.bookKey || '');
        const chapterId = String(r.chapterId || '');
        const volumeId = String(r.volumeId || '');
        const translator = String(r.translator || 'gpt');
        const lineNo = Number(r.lineNo) || 0;
        supersede.run(now, bookKey, chapterId, volumeId, translator, lineNo);
        const info = insert.run(
          bookKey, chapterId, volumeId, translator, lineNo,
          String(r.oldText == null ? '' : r.oldText), String(r.newText == null ? '' : r.newText),
          String(r.sourceHash || ''), String(r.source || 'agent'), String(r.note || ''), String(r.agentSession || ''), now,
        );
        ids.push(Number(info.lastInsertRowid));
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* 事务可能已结束 */ }
      throw e;
    }
    return ids;
  }

  listChapterEdits({ bookKey = '', state = '', source = '', q = '', limit = 200, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 200)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const where = [];
    const args = [];
    if (bookKey) { where.push('bookKey = ?'); args.push(String(bookKey)); }
    if (state && state !== 'all') { where.push('state = ?'); args.push(String(state)); }
    if (source) { where.push('source = ?'); args.push(String(source)); }
    if (q) {
      where.push('(oldText LIKE ? OR newText LIKE ? OR chapterId LIKE ?)');
      const like = '%' + String(q) + '%';
      args.push(like, like, like);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    // 固定排序：同章行号升序，审校时按章连续看；不按 createdAt（批次乱序会让同章行散开）
    const rows = this.db.prepare(
      `SELECT * FROM chapter_edits ${clause} ORDER BY bookKey, chapterId, lineNo, id LIMIT ? OFFSET ?`,
    ).all(...args, lim + 1, off);
    const hasMore = rows.length > lim;
    return { rows: hasMore ? rows.slice(0, lim) : rows, hasMore };
  }

  countChapterEdits({ bookKey = '', state = '', source = '', q = '' } = {}) {
    const where = [];
    const args = [];
    if (bookKey) { where.push('bookKey = ?'); args.push(String(bookKey)); }
    if (state && state !== 'all') { where.push('state = ?'); args.push(String(state)); }
    if (source) { where.push('source = ?'); args.push(String(source)); }
    if (q) {
      where.push('(oldText LIKE ? OR newText LIKE ? OR chapterId LIKE ?)');
      const like = '%' + String(q) + '%';
      args.push(like, like, like);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM chapter_edits ${clause}`).get(...args);
    return Number(row.n) || 0;
  }

  getChapterEdit(id) {
    return this.db.prepare('SELECT * FROM chapter_edits WHERE id = ?').get(Number(id) || 0) || null;
  }

  // 按 id 批量取（apply 分组用；不过滤 state，由服务层再筛 pending）
  getChapterEditsByIds(ids) {
    const list = (Array.isArray(ids) ? ids : []).map((x) => Number(x) || 0).filter((x) => x > 0);
    if (list.length === 0) return [];
    const ph = list.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM chapter_edits WHERE id IN (${ph}) ORDER BY bookKey, chapterId, lineNo, id`).all(...list);
  }

  updateChapterEditText(id, text) {
    const r = this.db.prepare("UPDATE chapter_edits SET newText = ? WHERE id = ? AND state = 'pending'")
      .run(String(text == null ? '' : text), Number(id) || 0);
    return (Number(r.changes) || 0) > 0;
  }

  // 批量改状态：from 守卫防止并发/双击把已 applied 的行改回 stale。
  // node:sqlite 没有数组绑定，按 ids 长度拼占位符。
  setChapterEditState(ids, state, { from = ['pending'], error = '' } = {}) {
    const list = (Array.isArray(ids) ? ids : []).map((x) => Number(x) || 0).filter((x) => x > 0);
    if (list.length === 0) return 0;
    const fromStates = Array.isArray(from) && from.length ? from.map(String) : ['pending'];
    const idPh = list.map(() => '?').join(',');
    const fromPh = fromStates.map(() => '?').join(',');
    const now = Date.now();
    const target = String(state);
    const sql = `UPDATE chapter_edits SET state = ?, error = ?, decidedAt = ?, appliedAt = ?
                 WHERE id IN (${idPh}) AND state IN (${fromPh})`;
    const appliedAt = target === 'applied' ? now : 0;
    const r = this.db.prepare(sql).run(target, String(error || ''), now, appliedAt, ...list, ...fromStates);
    return Number(r.changes) || 0;
  }

  // 恢复待审：清掉上一轮的应用/判定痕迹，只接受 rejected/failed（stale 不允许）
  reopenChapterEdits(ids) {
    const list = (Array.isArray(ids) ? ids : []).map((x) => Number(x) || 0).filter((x) => x > 0);
    if (list.length === 0) return 0;
    const ph = list.map(() => '?').join(',');
    const r = this.db.prepare(
      `UPDATE chapter_edits SET state = 'pending', error = '', decidedAt = 0, appliedAt = 0
       WHERE id IN (${ph}) AND state IN ('rejected','failed')`,
    ).run(...list);
    return Number(r.changes) || 0;
  }

  reviewSummary(bookKey = '') {
    const rows = bookKey
      ? this.db.prepare('SELECT state, COUNT(*) AS n FROM chapter_edits WHERE bookKey = ? GROUP BY state').all(String(bookKey))
      : this.db.prepare('SELECT state, COUNT(*) AS n FROM chapter_edits GROUP BY state').all();
    const out = { pending: 0, applied: 0, rejected: 0, stale: 0, failed: 0, superseded: 0, total: 0 };
    for (const r of rows) {
      if (Object.prototype.hasOwnProperty.call(out, r.state)) out[r.state] = Number(r.n) || 0;
      out.total += Number(r.n) || 0;
    }
    return out;
  }

  reviewCountsByBook() {
    const rows = this.db.prepare("SELECT bookKey, state, COUNT(*) AS n FROM chapter_edits WHERE state = 'pending' GROUP BY bookKey").all();
    const out = {};
    for (const r of rows) out[r.bookKey] = { pending: Number(r.n) || 0 };
    return out;
  }

  pruneChapterEdits(days = 90) {
    const cutoff = Date.now() - Math.max(1, Number(days) || 90) * 24 * 60 * 60 * 1000;
    const r = this.db.prepare(
      "DELETE FROM chapter_edits WHERE state IN ('applied','rejected','stale','failed','superseded') AND COALESCE(decidedAt, appliedAt, createdAt, 0) < ?",
    ).run(cutoff);
    return Number(r.changes) || 0;
  }

  // ---- runs / metrics ----
  startRun(bookKey, job) {
    const r = this.db.prepare('INSERT INTO runs(bookKey, job, startedAt, state) VALUES(?, ?, ?, ?)').run(bookKey, job || '', Date.now(), 'running');
    return Number(r.lastInsertRowid);
  }
  finishRun(id, state, stats) {
    this.db.prepare('UPDATE runs SET finishedAt = ?, state = ?, statsJson = ? WHERE id = ?')
      .run(Date.now(), state, JSON.stringify(stats || {}), id);
  }
  listRuns(limit = 10) {
    return this.db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit)
      .map((r) => ({ ...r, stats: JSON.parse(r.statsJson || '{}') }));
  }
  abortStaleRuns(reason = '进程异常退出或重启中断') {
    const r = this.db.prepare("UPDATE runs SET finishedAt = ?, state = 'aborted', statsJson = ? WHERE state = 'running'")
      .run(Date.now(), JSON.stringify({ error: String(reason || 'aborted') }));
    return Number(r.changes) || 0;
  }
  addMetrics({ rss, heap }) {
    this.db.prepare('INSERT OR REPLACE INTO metrics(ts, rss, heap) VALUES(?, ?, ?)').run(Date.now(), rss, heap);
    this.db.prepare('DELETE FROM metrics WHERE ts < ?').run(Date.now() - 7 * 24 * 60 * 60 * 1000);
  }
  metricsSummary() {
    return this.db.prepare('SELECT ts, rss, heap FROM metrics ORDER BY ts DESC LIMIT 24').all().reverse();
  }

  // ---- 用量（调度器记账；每轮 run 落一行） ----
  addUsage({ bookKey, runId = 0, job = '', requests = 0, promptTokens = 0, completionTokens = 0 }) {
    this.db.prepare('INSERT INTO usage(bookKey, runId, job, requests, promptTokens, completionTokens, at) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(bookKey || '', runId || 0, job || '', requests || 0, promptTokens || 0, completionTokens || 0, Date.now());
  }
  usageSummary(bookKey, limit = 20) {
    return bookKey
      ? this.db.prepare('SELECT * FROM usage WHERE bookKey = ? ORDER BY id DESC LIMIT ?').all(bookKey, limit)
      : this.db.prepare('SELECT * FROM usage ORDER BY id DESC LIMIT ?').all(limit);
  }
  usageTotals(bookKey) {
    const sql = 'SELECT COUNT(*) rows, COALESCE(SUM(requests), 0) requests, COALESCE(SUM(promptTokens), 0) promptTokens, COALESCE(SUM(completionTokens), 0) completionTokens FROM usage';
    return bookKey ? this.db.prepare(`${sql} WHERE bookKey = ?`).get(bookKey) : this.db.prepare(sql).get();
  }

  // ---- 锁（同书互斥；唯一 holder + 心跳 + 死进程接管） ----
  getLock(bookKey) {
    return this.db.prepare('SELECT bookKey, holder, at FROM locks WHERE bookKey = ?').get(String(bookKey)) || null;
  }
  listLocks() {
    return this.db.prepare('SELECT bookKey, holder, at FROM locks ORDER BY at ASC, bookKey ASC').all();
  }
  isLockActive(bookKey, now = Date.now()) {
    const row = this.getLock(bookKey);
    if (!row) return false;
    const pid = lockPid(row.holder);
    const alive = pid ? pidAlive(pid) : null;
    if (alive !== null) return alive;   // true = 活进程占用；false = 死进程已释放；null(无 PID / EPERM) = 按 TTL 兜底
    return now - Number(row.at || 0) < LOCK_TTL_MS;
  }
  // 原子获取：事务内查锁 → 判断 → UPSERT；死 PID 可立即接管，活 PID 永远拒绝。
  acquireLock(bookKey, holder) {
    const key = String(bookKey || '');
    const who = String(holder || '');
    if (!key || !who) return false;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT holder, at FROM locks WHERE bookKey = ?').get(key);
      if (row && row.holder !== who) {
        const pid = lockPid(row.holder);
        const alive = pid ? pidAlive(pid) : null;
        const stale = now - Number(row.at || 0) >= LOCK_TTL_MS;
        if (alive === true || (alive === null && !stale)) {
          this.db.exec('COMMIT');
          return false;
        }
      }
      this.db.prepare('INSERT INTO locks(bookKey, holder, at) VALUES(?, ?, ?) ON CONFLICT(bookKey) DO UPDATE SET holder = excluded.holder, at = excluded.at')
        .run(key, who, now);
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* 事务可能已结束 */ }
      throw e;
    }
  }
  refreshLock(bookKey, holder) {
    const r = this.db.prepare('UPDATE locks SET at = ? WHERE bookKey = ? AND holder = ?')
      .run(Date.now(), String(bookKey), String(holder));
    return (Number(r.changes) || 0) > 0;
  }
  releaseLock(bookKey, holder) {
    const row = this.db.prepare('SELECT holder FROM locks WHERE bookKey = ?').get(bookKey);
    if (row && row.holder === holder) this.db.prepare('DELETE FROM locks WHERE bookKey = ?').run(bookKey);
  }
  deleteLock(bookKey) {
    return (Number(this.db.prepare('DELETE FROM locks WHERE bookKey = ?').run(String(bookKey)).changes) || 0) > 0;
  }
  // 清理已退出 daemon 进程遗留的锁：只删 holder 里能解析出 PID 且该 PID 明确不存在（ESRCH）的行；
  // 不确定（EPERM/未知错误）时保守保留，避免误删另一个正在运行的 daemon。
  releaseLocksFromDeadProcesses(exceptPid = process.pid) {
    const rows = this.db.prepare('SELECT bookKey, holder FROM locks').all();
    let removed = 0;
    for (const row of rows) {
      const pid = lockPid(row.holder);
      if (!pid || pid === Number(exceptPid)) continue;
      if (pidAlive(pid) !== false) continue;
      removed += Number(this.db.prepare('DELETE FROM locks WHERE bookKey = ? AND holder = ?').run(row.bookKey, row.holder).changes) || 0;
    }
    return removed;
  }
  // 无 PID 或无法确认归属（如 Windows 重启后 EPERM 系统 PID 复用）且超过 TTL 才清理；存活进程不动。
  releaseStaleLocks(now = Date.now()) {
    let removed = 0;
    for (const row of this.listLocks()) {
      const pid = lockPid(row.holder);
      const alive = pid ? pidAlive(pid) : null;
      if (alive === true) continue;
      if (alive === null && now - Number(row.at || 0) < LOCK_TTL_MS) continue;
      removed += Number(this.db.prepare('DELETE FROM locks WHERE bookKey = ? AND holder = ?').run(row.bookKey, row.holder).changes) || 0;
    }
    return removed;
  }

  close() { this.db.close(); }
}
