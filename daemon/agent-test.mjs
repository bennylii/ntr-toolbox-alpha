// daemon/agent-test.mjs —— Agent 纯函数/回路单测（DI：假 chat，不需要 mock/网络）
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const imp = (name) => import(pathToFileURL(path.join(here, name)).href);
const { Store, workspaceLogDirFor } = await imp('store.mjs');
const { parseToolArguments, trimToBudget, agentBudget, normalizeAgentAutoResume, autoResumeDelayMs, isRetryableModelError } = await imp('agent-llm.mjs');
const { buildRequest } = await imp('llm-protocol.mjs');
const { createAgentSession, DEFAULT_AGENT_SYSTEM, resetSummaryIfBeyond } = await imp('agent-session.mjs');
const { createAgentLoop, MEMORY_INJECT_LIMIT } = await imp('agent-loop.mjs');
const { doingTool, askUserTool } = await imp('agent-tools.mjs');

const TEST_DB = path.join(here, '.test-agent.db');
const removeLogDirFor = (dbPath) => {
  const logDir = workspaceLogDirFor(dbPath);
  const parent = path.dirname(logDir);
  if (path.basename(parent) === 'logs') return;
  try { fs.rmSync(parent, { recursive: true, force: true }); } catch { }
};
for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(TEST_DB + suffix); } catch { } }
removeLogDirFor(TEST_DB);
const store = new Store(TEST_DB);
const quiet = { log: () => { }, error: () => { } };

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  const run = async () => {
    try { await fn(); pass += 1; console.log('  ok  ' + name); } catch (e) { fail += 1; console.log('FAIL  ' + name + '\n      ' + ((e && e.message) || e)); }
  };
  return run();
};

// ---- 假 chat：按脚本返回；脚本项用完则重复最后一项 ----
const scriptChat = (script, { onCall = null } = {}) => {
  let i = 0;
  return async (params) => {
    const item = script[Math.min(i, script.length - 1)];
    i += 1;
    if (onCall) onCall(params, i);
    if (typeof item === 'function') return item(params);
    return item;
  };
};
const text = (content) => ({ ok: true, content, toolCalls: [], finishReason: 'stop' });
const call = (name, args, { raw = null, id = `call_${name}` } = {}) => ({
  ok: true,
  content: '',
  toolCalls: [{ id, name, args: raw === null ? args : null, argsRaw: raw === null ? JSON.stringify(args) : raw }],
  finishReason: 'tool_calls',
});

console.log('== Agent：工具参数解析 ==');
await t('合法 JSON / 代码围栏 / 前后夹杂 / 单引号+尾逗号 / 非法', () => {
  assert.deepEqual(parseToolArguments('{"a":1}'), { a: 1 });
  assert.deepEqual(parseToolArguments('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseToolArguments('好的：{"a":3} 以上'), { a: 3 });
  assert.deepEqual(parseToolArguments("{'a': 4,}"), { a: 4 });
  assert.deepEqual(parseToolArguments(''), {});
  assert.equal(parseToolArguments('{oops'), null);
});

console.log('== Agent：历史裁剪 ==');
await t('未超预算不动；超预算丢最旧且保留 system；工具组整组丢（不出现半截）', () => {
  const msgs = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'x', args: {}, argsRaw: '{}' }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ];
  const keep = trimToBudget(msgs, { maxTokens: 10000 });
  assert.equal(keep.dropped, 0);
  const tight = trimToBudget(msgs, { maxTokens: 6 });
  assert.equal(tight.messages[0].role, 'system');
  assert.ok(!tight.messages.some((m) => m.content === 'u1'), JSON.stringify(tight.messages));
  assert.ok(tight.messages.some((m) => m.content === 'u2'), JSON.stringify(tight.messages));
  // 工具组完整性：有 tool_calls 就必有对应 tool 结果（反之亦然）
  const hasCall = tight.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
  const hasResult = tight.messages.some((m) => m.role === 'tool');
  assert.equal(hasCall, hasResult, JSON.stringify(tight.messages));
});

console.log('== Agent：会话存储与历史组装 ==');
const sid = store.createAgentSession({ bookKey: 'web:mock/x', title: 't' });
await t('会话 CRUD / 消息 seq / 用量累计', () => {
  assert.ok(store.getAgentSession(sid));
  assert.equal(store.listAgentSessions(5).length, 1);
  const m1 = store.appendAgentMessage({ sessionId: sid, role: 'user', content: '你好' });
  const m2 = store.appendAgentMessage({ sessionId: sid, role: 'assistant', content: '在', usage: { requests: 1, promptTokens: 10, completionTokens: 5 } });
  assert.equal(m2.seq, m1.seq + 1);
  const usage = store.agentSessionUsage(sid);
  assert.deepEqual(usage, { requests: 1, promptTokens: 10, completionTokens: 5 });
  assert.equal(store.listAgentMessages(sid).length, 2);
});
await t('buildMessages：角色映射 + assistant tool_calls 内部中立格式', () => {
  store.appendAgentMessage({ sessionId: sid, role: 'assistant', content: '', toolCalls: [{ id: 'c9', name: 'doing', args: { text: 'x' }, argsRaw: '{"text":"x"}' }] });
  store.appendAgentMessage({ sessionId: sid, role: 'tool', content: '{"ok":true}', toolCallId: 'c9', name: 'doing' });
  const api = createAgentSession({ store, chat: null, log: quiet });
  const messages = api.buildMessages(sid);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.startsWith(DEFAULT_AGENT_SYSTEM.slice(0, 10)));
  const assistant = messages.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(assistant.tool_calls[0].name, 'doing');
  assert.equal(assistant.tool_calls[0].argsRaw, '{"text":"x"}');
  assert.deepEqual(assistant.tool_calls[0].args, { text: 'x' });
  assert.equal(assistant.content, null);
  const tool = messages.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'c9');
});
await t('buildMessages → buildRequest：历史工具调用名/参数不丢失（死循环回归）', () => {
  const api = createAgentSession({ store, chat: null, log: quiet });
  const messages = api.buildMessages(sid);
  const req = buildRequest({
    worker: { endpoint: 'http://127.0.0.1:1/v1', model: 'm', key: 'k' },
    messages,
  });
  const wire = req.body.messages.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
  assert.ok(wire, JSON.stringify(req.body.messages));
  assert.equal(wire.tool_calls[0].function.name, 'doing');
  assert.equal(wire.tool_calls[0].function.arguments, '{"text":"x"}');
});
await t('摘要注入 + summaryUpTo 之前的消息不再进模型历史', () => {
  const rows = store.listAgentMessages(sid);
  store.setAgentSummary(sid, { summary: '早前：用户打了招呼。', summaryUpTo: rows[0].seq });
  const api = createAgentSession({ store, chat: null, log: quiet });
  const messages = api.buildMessages(sid);
  assert.ok(messages[0].content.includes('早前：用户打了招呼。'), messages[0].content);
  assert.ok(!messages.some((m) => m.role === 'user' && m.content === '你好'), JSON.stringify(messages));
});

console.log('== Agent：压缩 ==');
await t('maybeCompact：旧段并入摘要、retain 最近消息、摘要请求失败则不动', async () => {
  const sid2 = store.createAgentSession({ bookKey: '', title: 'compact' });
  for (let i = 0; i < 20; i += 1) {
    store.appendAgentMessage({ sessionId: sid2, role: 'user', content: `问题${i}` });
    store.appendAgentMessage({ sessionId: sid2, role: 'assistant', content: `回答${i}` });
  }
  let summaryCalls = 0;
  const chat = async ({ messages }) => {
    assert.ok(String(messages[0].content).includes('压缩'));
    summaryCalls += 1;
    return text('要点：用户问了 0-15 号问题。');
  };
  const api = createAgentSession({ store, chat, log: quiet, options: { keepRecentMessages: 4, compactThresholdTokens: 1 } });
  const r = await api.maybeCompact(sid2, { tokens: 999999 });
  assert.equal(r.compacted, true, JSON.stringify(r));
  assert.equal(summaryCalls, 1);
  const session = store.getAgentSession(sid2);
  assert.ok(session.summary.includes('0-15'));
  assert.ok(session.summaryUpTo > 0);
  const kept = store.listAgentMessages(sid2, { afterSeq: session.summaryUpTo });
  assert.equal(kept.length, 4, JSON.stringify(kept.map((k) => k.content)));
  // 全量历史仍在（时间线不删）
  assert.equal(store.listAgentMessages(sid2).length, 40);
  // 失败路径
  const api2 = createAgentSession({ store, chat: async () => ({ ok: false, error: 'x' }), log: quiet, options: { keepRecentMessages: 4, compactThresholdTokens: 1 } });
  const sid3 = store.createAgentSession({ bookKey: '', title: 'fail' });
  for (let i = 0; i < 10; i += 1) store.appendAgentMessage({ sessionId: sid3, role: 'user', content: `u${i}` });
  const r2 = await api2.maybeCompact(sid3, { tokens: 999999 });
  assert.equal(r2.compacted, false);
  assert.equal(store.getAgentSession(sid3).summaryUpTo, 0);
});

await t('maybeCompact：force 跳过阈值；消息不足/未达阈值返回机器可读 reason', async () => {
  const sid = store.createAgentSession({ bookKey: '', title: 'force' });
  for (let i = 0; i < 6; i += 1) store.appendAgentMessage({ sessionId: sid, role: i % 2 ? 'assistant' : 'user', content: `m${i}` });
  const api = createAgentSession({ store, chat: async () => text('摘要正文'), log: quiet, options: { keepRecentMessages: 4, compactThresholdTokens: 999999 } });
  const below = await api.maybeCompact(sid, { tokens: 1 });
  assert.deepEqual([below.compacted, below.reason], [false, 'below_threshold'], JSON.stringify(below));
  const forced = await api.maybeCompact(sid, { tokens: 1, force: true });
  assert.equal(forced.compacted, true, JSON.stringify(forced));
  assert.equal(forced.summarized, 2);
  const few = store.createAgentSession({ bookKey: '', title: 'few' });
  store.appendAgentMessage({ sessionId: few, role: 'user', content: '只有一条' });
  const rFew = await api.maybeCompact(few, { force: true });
  assert.deepEqual([rFew.compacted, rFew.reason], [false, 'too_few'], JSON.stringify(rFew));
  const onlyOneTurn = store.createAgentSession({ bookKey: '', title: 'one-turn' });
  store.appendAgentMessage({ sessionId: onlyOneTurn, role: 'user', content: '只有一轮' });
  for (let i = 0; i < 5; i += 1) store.appendAgentMessage({ sessionId: onlyOneTurn, role: 'assistant', content: `a${i}` });
  const rOne = await api.maybeCompact(onlyOneTurn, { force: true });
  assert.deepEqual([rOne.compacted, rOne.reason], [false, 'no_turn_boundary'], JSON.stringify(rOne));
});

console.log('== Agent：自动会话标题 ==');
await t('generateTitle：占位标题用首条用户消息生成并清洗；成功后 titleAuto=0', async () => {
  const sidAuto = store.createAgentSession({ bookKey: '', title: '新会话', titleAuto: 1 });
  store.appendAgentMessage({ sessionId: sidAuto, role: 'user', content: '帮我把《堤亚穆帝国物语》的术语表整理一下' });
  store.appendAgentMessage({ sessionId: sidAuto, role: 'assistant', content: '好的。' });
  let seen = null;
  const api = createAgentSession({ store, chat: async ({ messages }) => { seen = messages; return text('《堤亚穆帝国物语》术语整理。'); }, log: quiet });
  const title = await api.generateTitle(sidAuto);
  assert.equal(title, '堤亚穆帝国物语术语整理');
  assert.ok(String(seen[0].content).includes('标题生成器'), String(seen[0].content).slice(0, 40));
  assert.ok(String(seen[1].content).includes('术语表'), '应使用第一条用户消息');
  const s = store.getAgentSession(sidAuto);
  assert.equal(s.title, '堤亚穆帝国物语术语整理');
  assert.equal(Number(s.titleAuto), 0);
});

await t('generateTitle：用户命名（titleAuto=0）不调用模型、不覆盖标题', async () => {
  const sidFixed = store.createAgentSession({ bookKey: '', title: '我的标题' });
  store.appendAgentMessage({ sessionId: sidFixed, role: 'user', content: '随便' });
  let calls = 0;
  const api = createAgentSession({ store, chat: async () => { calls += 1; return text('x'); }, log: quiet });
  const r = await api.generateTitle(sidFixed);
  assert.equal(r, null);
  assert.equal(calls, 0);
  assert.equal(store.getAgentSession(sidFixed).title, '我的标题');
});

await t('runTurn：首轮成功结束自动生成标题并发出 title 事件', async () => {
  const sid = store.createAgentSession({ bookKey: '', title: '新会话', titleAuto: 1 });
  const events = [];
  const loop = createAgentLoop({
    store,
    chat: async ({ messages }) => {
      const sys = String((messages[0] && messages[0].content) || '');
      if (sys.includes('标题生成器')) return text('自动标题测试');
      return text('好的。');
    },
    log: quiet,
  });
  const r = await loop.runTurn(sid, '你好', { onEvent: (e) => events.push(e) });
  assert.equal(r.ok, true);
  // generateTitle 是异步火并的：轮询到 title 事件/标题落库为止
  for (let i = 0; i < 50 && !events.some((e) => e.type === 'title'); i += 1) {
    await new Promise((res) => setTimeout(res, 10));
  }
  assert.equal(store.getAgentSession(sid).title, '自动标题测试');
  assert.equal(Number(store.getAgentSession(sid).titleAuto), 0);
  assert.ok(events.some((e) => e.type === 'title' && e.title === '自动标题测试'), JSON.stringify(events.map((e) => e.type)));
});

console.log('== Agent：系统指令与点名技能 ==');
await t('buildMessages：会话 personality 注入【用户系统指令】', () => {
  const sidP = store.createAgentSession({ bookKey: '', title: 'p' });
  store.setAgentPersonality(sidP, '回答风格：短句、先结论。');
  const api = createAgentSession({ store, chat: null, log: quiet });
  const messages = api.buildMessages(sidP);
  assert.ok(messages[0].content.includes('【用户系统指令】'), messages[0].content);
  assert.ok(messages[0].content.includes('先结论'), messages[0].content);
});
await t('runTurn：pinnedSkills 注入系统提示（假 chat 捕获）', async () => {
  const skillsFake = { read: (name) => ({ skill: name, path: 'SKILL.md', basePath: '/x', content: `【技能正文 ${name}】请按流程执行。` }) };
  let seenSystem = '';
  const ses2 = store.createAgentSession({ bookKey: '', title: 'pin' });
  const loop = createAgentLoop({
    store,
    chat: async (params) => { seenSystem = String(params.messages[0].content || ''); return text('好的。'); },
    tools: [doingTool], log: quiet,
    options: { deps: { skills: skillsFake } },
  });
  const r = await loop.runTurn(ses2, '按 @glossary-workflow 来', { pinnedSkills: ['glossary-workflow'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(seenSystem.includes('【用户点名技能：glossary-workflow】'), seenSystem.slice(0, 200));
  assert.ok(seenSystem.includes('请按流程执行'), seenSystem.slice(0, 200));
});

console.log('== Agent：任务宪章接线 ==');
t('DEFAULT_AGENT_SYSTEM 要求先加载 agent-charter', () => {
  assert.ok(DEFAULT_AGENT_SYSTEM.includes('agent-charter'), DEFAULT_AGENT_SYSTEM);
  assert.ok(DEFAULT_AGENT_SYSTEM.includes('read_skill'), '应指明用 read_skill 加载');
});

console.log('== Agent：决策（审批/追问） ==');
await t('ask → 挂起 → resolve allowed；超时按 kind 拒绝/取消', async () => {
  const api = createAgentSession({ store, chat: null, log: quiet, options: { decisionTimeoutMs: 60000 } });
  const w = api.ask({ sessionId: sid, kind: 'write', payload: { tool: 'x' } });
  const pending = store.getPendingAgentDecision(sid);
  assert.ok(pending && pending.payload.tool === 'x');
  api.resolveDecision(w.id, 'allowed', { via: 'test' });
  const d = await w.promise;
  assert.equal(d.status, 'allowed');
  assert.equal(store.getPendingAgentDecision(sid), null);

  const q = api.ask({ sessionId: sid, kind: 'question', payload: { question: 'q' }, timeoutMs: 60 });
  const dq = await q.promise;
  assert.equal(dq.status, 'cancelled');
  assert.equal(dq.resolution.reason, 'timeout');
  const w2 = api.ask({ sessionId: sid, kind: 'write', payload: {}, timeoutMs: 60 });
  const dw = await w2.promise;
  assert.equal(dw.status, 'rejected');
});

console.log('== Agent：主循环 ==');
const mkLoop = ({ script, tools, options = {}, onEvent = null }) => {
  const ses = store.createAgentSession({ bookKey: '', title: 'loop' });
  const loop = createAgentLoop({
    store, chat: scriptChat(script), takeUsage: () => ({ requests: 1, promptTokens: 3, completionTokens: 2 }),
    tools, log: quiet, options: { maxSteps: 4, approvalMode: 'manual', autoResume: { enabled: false }, ...options },
  });
  return { ses, loop, events: () => loop.__events || [] };
};

await t('autoResume：默认值、指数退避封顶与可重试分类', () => {
  assert.deepEqual(normalizeAgentAutoResume({}), { enabled: true, initialDelayMs: 5000, maxDelayMs: 300000, maxAttempts: 0 });
  const policy = { initialDelayMs: 5000, maxDelayMs: 12000 };
  assert.deepEqual([1, 2, 3, 4].map((n) => autoResumeDelayMs(n, policy)), [5000, 10000, 12000, 12000]);
  assert.equal(normalizeAgentAutoResume({ initialDelayMs: 10000, maxDelayMs: 1000 }).maxDelayMs, 10000);
  assert.equal(isRetryableModelError({ ok: false, error: 'fetch failed' }), true);
  assert.equal(isRetryableModelError({ ok: false, error: 'HTTP 500', status: 500, retryable: true }), true);
  assert.equal(isRetryableModelError({ ok: false, error: 'content_filter', retryable: false }), false);
  assert.equal(isRetryableModelError({ ok: false, error: 'aborted' }), false);
  assert.equal(isRetryableModelError({ ok: false, error: '工具调用被截断，未执行' }), false);
});
await t('runTurn：网络失败按退避自动重发，成功后只保留一条用户消息与最终回复', async () => {
  const ses = store.createAgentSession({ bookKey: '', title: 'retry-ok' });
  let calls = 0;
  const events = [];
  const loop = createAgentLoop({
    store, log: quiet, tools: [doingTool],
    options: { autoResume: { enabled: true, initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 0 } },
    chat: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, error: 'fetch failed', retryable: true };
      return text('恢复成功');
    },
  });
  const r = await loop.runTurn(ses, '你好', { onEvent: (e) => events.push(e) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls, 3);
  assert.deepEqual(events.filter((e) => e.type === 'retry').map((e) => [e.attempt, e.maxAttempts]), [[1, 0], [2, 0]]);
  const msgs = store.listAgentMessages(ses);
  assert.equal(msgs.filter((m) => m.role === 'user').length, 1);
  assert.equal(msgs.filter((m) => m.role === 'assistant').length, 1);
  assert.equal(msgs.at(-1).content, '恢复成功');
  assert.ok(!msgs.some((m) => String(m.content).includes('模型请求失败')));
});
await t('runTurn：内容过滤等确定性失败不自动重发', async () => {
  const ses = store.createAgentSession({ bookKey: '', title: 'retry-no' });
  let calls = 0;
  const events = [];
  const loop = createAgentLoop({
    store, log: quiet, tools: [doingTool],
    options: { autoResume: { enabled: true, initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 0 } },
    chat: async () => { calls += 1; return { ok: false, error: 'content_filter', retryable: false }; },
  });
  const r = await loop.runTurn(ses, '你好', { onEvent: (e) => events.push(e) });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
  assert.equal(events.filter((e) => e.type === 'retry').length, 0);
  assert.ok(store.listAgentMessages(ses).some((m) => m.role === 'assistant' && m.content.includes('（模型请求失败：content_filter）')));
});
await t('runTurn：自动重发次数耗尽后落一条失败说明', async () => {
  const ses = store.createAgentSession({ bookKey: '', title: 'retry-limit' });
  let calls = 0;
  const events = [];
  const loop = createAgentLoop({
    store, log: quiet, tools: [doingTool],
    options: { autoResume: { enabled: true, initialDelayMs: 1, maxDelayMs: 1, maxAttempts: 2 } },
    chat: async () => { calls += 1; return { ok: false, error: 'HTTP 500', status: 500, retryable: true, retryExhausted: true }; },
  });
  const r = await loop.runTurn(ses, '你好', { onEvent: (e) => events.push(e) });
  assert.equal(r.ok, false);
  assert.equal(calls, 3);
  assert.equal(events.filter((e) => e.type === 'retry').length, 2);
  const failures = store.listAgentMessages(ses).filter((m) => m.role === 'assistant' && String(m.content).includes('模型请求失败'));
  assert.equal(failures.length, 1, JSON.stringify(failures));
  assert.ok(failures[0].content.includes('自动重发 2 次后仍失败'), failures[0].content);
});
await t('runTurn：自动重发等待中 /stop 立即中止且不再请求', async () => {
  const ses = store.createAgentSession({ bookKey: '', title: 'retry-abort' });
  let calls = 0;
  const loop = createAgentLoop({
    store, log: quiet, tools: [doingTool],
    options: { autoResume: { enabled: true, initialDelayMs: 5000, maxDelayMs: 5000, maxAttempts: 0 } },
    chat: async () => { calls += 1; return { ok: false, error: 'fetch failed', retryable: true }; },
  });
  const t0 = Date.now();
  const r = await loop.runTurn(ses, '你好', { onEvent: (e) => { if (e.type === 'retry') loop.stop(ses); } });
  assert.equal(r.error, 'aborted');
  assert.equal(calls, 1);
  assert.ok(Date.now() - t0 < 2000, '停止应打断等待');
});
await t('Google 两步工具回放保留所有原始 parts 和服务端 ID，事件和其它协议没有签名', async () => {
  const { LlmScheduler } = await imp('scheduler.mjs');
  const { createAgentLlm } = await imp('agent-llm.mjs');
  const w = { id: 'google', endpoint: 'http://localhost', model: 'gemini-3-flash-preview', profile: { id: 'google-native' } };
  const parts = [{ text: 'before' }, { functionCall: { id: 'srv-A', name: 'lookup', args: { q: 'A' } }, thoughtSignature: 'SIG_A' },
    { functionCall: { id: 'srv-B', name: 'lookup', args: { q: 'B' } } }, { text: 'after' }];
  const next = [{ functionCall: { name: 'lookup', args: { q: 'C' } }, thoughtSignature: 'SIG_C' }];
  const requests = [], events = [];
  const scheduler = new LlmScheduler({ options: { workers: [w] }, fetchImpl: async (_, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [parts, next, [{ text: 'done' }]][requests.length-1] } }] });
  } });
  const sessionId = store.createAgentSession({ title: 'google' });
  const loop = createAgentLoop({ store, chat: createAgentLlm({ scheduler }).chat, tools: [{ name: 'lookup', execute: ({ q }) => q }] });
  assert.equal((await loop.runTurn(sessionId, '查询', { onEvent: e => events.push(e) })).ok, true);
  assert.deepEqual(requests[1].contents[1].parts, parts);
  assert.deepEqual(requests[1].contents[2].parts.map(({ functionResponse: r }) => [r.id, JSON.parse(r.response.result).result]), [['srv-A','A'],['srv-B','B']]);
  assert.deepEqual(requests[2].contents[1].parts, parts);
  assert.deepEqual(requests[2].contents[3].parts, next);
  assert.ok(!('id' in requests[2].contents[4].parts[0].functionResponse));
  const reopened = new Store(TEST_DB);
  try {
    const messages = createAgentSession({ store: reopened }).buildMessages(sessionId);
    assert.deepEqual(buildRequest({ worker: w, messages }).body.contents[1].parts, parts);
    for (const id of ['openai', 'anthropic', 'openai-responses', 'antigravity-acp']) {
      assert.doesNotMatch(JSON.stringify(buildRequest({ worker: { ...w, profile: { id } }, messages })), /SIG_/);
    }
    assert.doesNotMatch(JSON.stringify(events), /SIG_/);
    assert.doesNotMatch(JSON.stringify(reopened.listAgentMessages(sessionId)), /SIG_|replayJson/);
    const old = messages.map(({ replay, ...m }) => m);
    assert.throws(() => buildRequest({ worker: w, messages: old }), /签名/);
    assert.doesNotThrow(() => buildRequest({ worker: w, messages: [...old, { role: 'user', content: '继续' }] }));
  } finally { reopened.close(); }
});
await t('Responses 缺全局终态或并列参数损坏时整批零执行', async () => {
  const { LlmScheduler } = await imp('scheduler.mjs');
  const { createAgentLlm } = await imp('agent-llm.mjs');
  const item = { type: 'function_call', name: 'change', call_id: 'server', arguments: '{}' };
  for (const event of [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { output: [item, { ...item, call_id: 'bad', arguments: '{' }] } }]) {
    const worker = { id: 'w', endpoint: 'http://localhost', profile: { id: 'openai-responses' } };
    const scheduler = new LlmScheduler({ options: { workers: [worker], transportRetries: 0 }, fetchImpl: async () =>
      new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
    const sessionId = store.createAgentSession({ title: 'bad stream' });
    let writes = 0;
    const loop = createAgentLoop({ store, chat: createAgentLlm({ scheduler }).chat, tools: [{ name: 'change', execute() { writes++; } }], options: { autoResume: { enabled: false } } });
    const result = await loop.runTurn(sessionId, '测试');
    assert.deepEqual([result.ok, writes, scheduler.stats().inFlightNow], [false,0,0]);
    assert.ok(!store.listAgentMessages(sessionId).some(m => m.toolCalls));
  }
});
await t('并列工具第三次重复时跳过所有剩余写操作，历史逐项匹配', async () => {
  let writes = 0;
  const batch = { ok: true, toolCalls: ['x','x','x','write'].map((name, i) => ({ id: String(i), name, args: {} })) };
  const { ses, loop } = mkLoop({ script: [batch], tools: [{ name: 'x', execute() {} }, { name: 'write', execute() { writes++; } }] });
  assert.equal((await loop.runTurn(ses, 'go')).error, 'repeated_tool_call');
  const receipts = store.listAgentMessages(ses).filter(m => m.role === 'tool');
  assert.deepEqual(receipts.map(r => r.toolCallId), ['0','1','2','3']);
  assert.equal(JSON.parse(receipts[3].content).error, 'skipped');
  assert.equal(writes, 0);
  assert.equal(store.getAgentSession(ses).state, 'idle');
});
await t('并列中断保留已执行结果，余项按序 skipped', async () => {
  for (const reason of ['abort','throw','approval']) {
    const ctrl = new AbortController();
    let writes = 0;
    const batch = { ok: true, toolCalls: ['first','second','third'].map(name => ({ id: name, name, args: {} })) };
    const { ses, loop } = mkLoop({ script: [batch, text('完成')], tools: [
      { name: 'first', requiresApproval: reason === 'approval', execute() {
        if (reason === 'throw') throw Error('unknown');
        ctrl.abort(); return '已执行';
      } }, ...['second','third'].map(name => ({ name, execute() { writes++; } })),
    ] });
    await loop.runTurn(ses, 'go', { signal: ctrl.signal, onEvent: e => { if (e.type === 'decision') loop.stop(ses); } });
    const rows = store.listAgentMessages(ses).filter(m => m.role === 'tool');
    assert.deepEqual(rows.map(r => r.toolCallId), ['first','second','third']);
    assert.deepEqual(rows.map(r => { const v = JSON.parse(r.content); return v.error || v.result; }),
      [{ abort: '已执行', throw: 'unknown', approval: 'approval_denied' }[reason], 'skipped', 'skipped']);
    assert.equal(writes, 0);
    assert.equal(store.getAgentSession(ses).state, 'idle');
  }
});
await t('旧历史只在模型视图补 unknown 回执', () => {
  const sessionId = store.createAgentSession({ title: 'orphan' });
  store.appendAgentMessage({ sessionId, role: 'assistant', toolCalls: call('x', {}).toolCalls });
  const view = createAgentSession({ store }).buildMessages(sessionId);
  assert.equal(view.at(-1).tool_call_id, 'call_x');
  assert.match(view.at(-1).content, /unknown/);
  assert.equal(store.listAgentMessages(sessionId).length, 1);
});
await t('当前用户原文或工具定义超预算时零请求，保留原文', async () => {
  for (const longText of [true,false]) {
    let n = 0;
    const input = longText ? '文'.repeat(2100) : '原文';
    const { ses, loop } = mkLoop({ script: [() => { n++; return text('不应发送'); }],
      tools: longText ? [] : [{ name: 'huge', description: '文'.repeat(2200), execute() {} }], options: { maxContextTokens: 2048 } });
    const r = await loop.runTurn(ses, input);
    assert.deepEqual([n, r.error], [0, 'context_budget_exceeded']);
    assert.equal(store.listAgentMessages(ses)[0].content, input);
  }
});
await t('恰好容纳时保留最新原文和工具组，输出预留超一 token 就拒绝', () => {
  const worker = { id: 'w', endpoint: 'http://localhost', agent: { maxOutputTokens: 128 } };
  const current = [{ role: 'user', content: '最新原文' }, { role: 'assistant', tool_calls: call('read', { n: 1 }).toolCalls },
    { role: 'tool', name: 'read', tool_call_id: 'call_read', content: '结果' }];
  const core = { role: 'system', content: '核心' };
  const rows = [core, { role: 'user', content: '前文'.repeat(900) }, { role: 'assistant', content: '旧答' }, ...current];
  const maxTokens = agentBudget([core, ...current], { worker }).required;
  const fit = trimToBudget(rows, { worker, maxTokens });
  assert.deepEqual(fit.messages, [core, ...current]);
  assert.equal(fit.exceeded, false);
  worker.agent.maxOutputTokens++;
  assert.equal(trimToBudget(rows, { worker, maxTokens }).exceeded, true);
});
await t('上下文预留包含调度器回落上限和最终请求体中的自定义输出上限', async () => {
  const { LlmScheduler } = await imp('scheduler.mjs');
  const { createAgentLlm } = await imp('agent-llm.mjs');
  for (const custom of [false, true]) {
    let sent = 0;
    const worker = { id: 'w', endpoint: 'http://localhost', agent: { contextWindow: 2048 },
      request: { extraBodyEnable: custom, extraBody: { max_tokens: 2000 } } };
    const scheduler = new LlmScheduler({ options: { workers: [worker], maxTokens: custom ? 10 : 2000 },
      fetchImpl: async () => { sent++; return Response.json({ choices: [{ message: { content: '意外请求' } }] }); } });
    const result = await createAgentLlm({ scheduler }).chat({ messages: [{ role: 'user', content: '甲'.repeat(100) }] });
    assert.deepEqual([sent,result.error,result.available], [0,'context_budget_exceeded',2048]);
    assert.ok(result.required >= 2100);
  }
});
await t('端点未设窗口时，对话、摘要和标题都按当前调度器输出上限预留全局窗口', async () => {
  const { LlmScheduler } = await imp('scheduler.mjs');
  const { createAgentLlm } = await imp('agent-llm.mjs');
  const sent = [];
  const scheduler = new LlmScheduler({ options: { workers: [{ id: 'w', endpoint: 'http://localhost' }], maxTokens: 2048 },
    fetchImpl: async (_, init) => {
      sent.push(JSON.parse(init.body).max_tokens);
      return Response.json({ choices: [{ message: { content: '简短答复' }, finish_reason: 'stop' }] });
    } });
  const loop = createAgentLoop({ store, log: quiet, chat: createAgentLlm({ scheduler }).chat,
    options: { maxContextTokens: 2048, compactThresholdTokens: 1, keepRecentMessages: 1, deps: {
      getActiveWorker: () => scheduler.workers[0], getAgentLimits: () => ({ defaultOutput: scheduler.options.maxTokens }),
    } } });
  const sessionId = store.createAgentSession({ title: '占位', titleAuto: 1 });
  store.appendAgentMessage({ sessionId, role: 'user', content: '第一问' });
  store.appendAgentMessage({ sessionId, role: 'assistant', content: '前文' });
  const result = await loop.runTurn(sessionId, '第二问');
  await loop.generateTitle(sessionId);
  assert.deepEqual(sent, []);
  assert.equal(result.error, 'context_budget_exceeded');
  assert.ok(result.required > result.available && result.available === 2048);
  assert.equal(store.getAgentSession(sessionId).summaryUpTo, 0);
  assert.equal(store.getAgentSession(sessionId).title, '占位');
  scheduler.setOptions({ maxTokens: 128 });
  assert.equal(await loop.generateTitle(sessionId), '简短答复');
  assert.equal((await loop.runTurn(sessionId, '第三问')).ok, true);
  assert.ok(store.getAgentSession(sessionId).summaryUpTo > 0);
  assert.deepEqual(sent, [128, 128, 128]);
});
await t('热更新后的同一窗口也约束自动标题和摘要', async () => {
  const sent = [];
  const sessionId = store.createAgentSession({ title: '占位', titleAuto: 1 });
  store.appendAgentMessage({ sessionId, role: 'user', content: '甲'.repeat(2300) });
  store.appendAgentMessage({ sessionId, role: 'assistant', content: '先前答复' });
  const loop = createAgentLoop({ store, chat: async p => { sent.push(p); return text('答复'); }, log: quiet,
    options: { compactThresholdTokens: 1, keepRecentMessages: 1 } });
  loop.setOptions({ maxContextTokens: 2048 });
  assert.equal((await loop.runTurn(sessionId, '新问题')).ok, true);
  assert.deepEqual(sent.map(p => p.purpose), ['agent']);
  assert.equal(sent[0].messages.at(-1).content, '新问题');
  assert.equal(store.getAgentSession(sessionId).summaryUpTo, 0);
  assert.equal(store.getAgentSession(sessionId).title, '占位');
});
await t('工具调用 → 回填 → 最终文本；消息与事件序列正确', async () => {
  const { ses, loop } = mkLoop({
    script: [call('doing', { text: '第一步' }), text('完成了。')],
    tools: [doingTool],
  });
  const events = [];
  const r = await loop.runTurn(ses, '开始', { onEvent: (e) => events.push(e.type) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.content, '完成了。');
  assert.deepEqual(events, ['user_message', 'step', 'assistant_message', 'doing', 'tool_result', 'step', 'assistant_message']);
  const rows = store.listAgentMessages(ses);
  assert.deepEqual(rows.map((x) => x.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(rows[2].name, 'doing');
  assert.equal(rows[3].content, '完成了。');
  assert.equal(store.agentSessionUsage(ses).requests, 2, 'usage 每次模型调用落库');
});
await t('审批拒绝 → approval_denied 回填，模拟不执行', async () => {
  let executed = 0;
  const writeTool = {
    name: 'write_x', description: '写', parameters: { type: 'object', properties: {} }, requiresApproval: true,
    preview: () => ({ diff: 'x' }),
    async execute() { executed += 1; return { ok: true }; },
  };
  const { ses, loop } = mkLoop({ script: [call('write_x', {}), text('好，已放弃。')], tools: [writeTool] });
  const r = await loop.runTurn(ses, '写点东西', {
    onEvent: (e) => { if (e.type === 'decision') setTimeout(() => loop.resolveDecision(e.decisionId, 'rejected'), 0); },
  });
  assert.equal(r.ok, true);
  assert.equal(executed, 0);
  const toolRow = store.listAgentMessages(ses).find((x) => x.role === 'tool');
  assert.ok(toolRow.content.includes('approval_denied'), toolRow.content);
});
await t('审批放行 → 执行；auto 模式跳过审批', async () => {
  let executed = 0;
  const writeTool = {
    name: 'write_y', description: '写', parameters: { type: 'object', properties: {} }, requiresApproval: true,
    async execute() { executed += 1; return { ok: true, wrote: 1 }; },
  };
  const manual = mkLoop({ script: [call('write_y', {}), text('完成。')], tools: [writeTool] });
  await manual.loop.runTurn(manual.ses, 'go', {
    onEvent: (e) => { if (e.type === 'decision') setTimeout(() => manual.loop.resolveDecision(e.decisionId, 'allowed'), 0); },
  });
  assert.equal(executed, 1);
  const auto = mkLoop({ script: [call('write_y', {}), text('完成。')], tools: [writeTool], options: { approvalMode: 'auto' } });
  const events = [];
  await auto.loop.runTurn(auto.ses, 'go', { onEvent: (e) => events.push(e.type) });
  assert.equal(executed, 2);
  assert.ok(!events.includes('decision'), 'auto 模式不应产生审批事件');
});
await t('未知工具 / 非法参数 → 归一化错误回填后继续', async () => {
  const { ses, loop } = mkLoop({
    script: [
      { ok: true, content: '', toolCalls: [{ id: 'u1', name: 'nope', args: {}, argsRaw: '{}' }, { id: 'u2', name: 'doing', args: null, argsRaw: '{bad' }], finishReason: 'tool_calls' },
      text('知道了。'),
    ],
    tools: [doingTool],
  });
  const r = await loop.runTurn(ses, 'x', {});
  assert.equal(r.ok, true);
  const tools = store.listAgentMessages(ses).filter((x) => x.role === 'tool');
  assert.ok(tools[0].content.includes('unknown_tool'));
  assert.ok(tools[1].content.includes('bad_arguments'));
});
await t('超步数终止（max_steps）', async () => {
  // 脚本项轮转（不同参数，不触发重复调用防护），专门验证步数预算
  const { ses, loop } = mkLoop({ script: [call('doing', { text: 'x' }), call('doing', { text: 'y' })], tools: [doingTool], options: { maxSteps: 3 } });
  const r = await loop.runTurn(ses, 'go', {});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'max_steps');
  assert.equal(r.steps, 3);
});
await t('重复工具调用防护：同工具同参数第二次警告不执行、第三次终止本轮', async () => {
  let executed = 0;
  const loopTool = {
    name: 'read_skill',
    description: '读技能',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async execute() { executed += 1; return { ok: true, skill: 'agent-charter' }; },
  };
  const { ses, loop } = mkLoop({
    // 脚本最后一项被重复：模型会反复发起同参数 read_skill 调用
    script: [call('read_skill', { name: 'agent-charter' })],
    tools: [loopTool],
    options: { maxSteps: 10 },
  });
  const events = [];
  const r = await loop.runTurn(ses, '读宪章', { onEvent: (e) => events.push(e.type) });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'repeated_tool_call');
  assert.equal(executed, 1, '同参数只执行一次（第二次警告、第三次终止）');
  const tools = store.listAgentMessages(ses).filter((x) => x.role === 'tool');
  assert.ok(tools[0].content.includes('"ok":true'), '第一次正常执行并回填');
  assert.ok(tools[1].content.includes('repeated_tool_call'), '第二次回填警告');
  assert.ok(tools[2].content.includes('repeated_tool_call'), '第三次回填后终止');
  const lastAssistant = store.listAgentMessages(ses).filter((x) => x.role === 'assistant').at(-1);
  assert.ok(lastAssistant.content.includes('重复工具调用'), lastAssistant.content);
  assert.ok(events.includes('error'), JSON.stringify(events));
});
await t('参数键顺序、无关的 doing 不影响重复判定，下一轮重新计数', async () => {
  let reads = 0;
  const read = call('lookup', { id: 1, window: { start: 2, end: 3 } });
  const reversed = call('lookup', { window: { end: 3, start: 2 }, id: 1 });
  const { ses, loop } = mkLoop({ tools: [doingTool, { name: 'lookup', execute: () => ++reads }],
    script: [read, call('doing', { text: '核实' }), reversed, text('好'), reversed, text('好')] });
  assert.equal((await loop.runTurn(ses, '查')).ok, true);
  assert.equal(reads, 1);
  assert.match(store.listAgentMessages(ses).at(-2).content, /repeated_tool_call/);
  assert.equal((await loop.runTurn(ses, '重查')).ok, true);
  assert.equal(reads, 2);
});
await t('重复调用防护：同工具不同参数各自独立计数', async () => {
  let executed = 0;
  const loopTool = {
    name: 'read_skill',
    description: '读技能',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async execute(args) { executed += 1; return { ok: true, skill: args.name }; },
  };
  const { ses, loop } = mkLoop({
    // 两个不同参数各调用一次后正常收尾：不同签名互不干扰，不会误判为重复
    script: [call('read_skill', { name: 'a' }), call('read_skill', { name: 'b' }), text('读完了。')],
    tools: [loopTool],
    options: { maxSteps: 10 },
  });
  const r = await loop.runTurn(ses, '读技能', {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(executed, 2, '不同参数各自执行一次，互不影响');
});
await t('stop() 中止在途轮次（aborted）', async () => {
  const sesAbort = store.createAgentSession({ bookKey: '', title: 'abort' });
  const loop = createAgentLoop({
    store,
    chat: async ({ signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(text('太慢了')), 5000);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    }),
    tools: [doingTool], log: quiet, options: { maxSteps: 2 },
  });
  const pending = loop.runTurn(sesAbort, '慢任务', {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(loop.stop(sesAbort), true);
  const r = await pending;
  assert.equal(r.ok, false);
  assert.ok(/abort/i.test(r.error), JSON.stringify(r));
  assert.equal(store.getAgentSession(sesAbort).state, 'idle');
});
await t('模型失败 → 落一条说明并返回错误', async () => {
  const { ses, loop } = mkLoop({ script: [{ ok: false, error: 'HTTP 500' }], tools: [doingTool] });
  const r = await loop.runTurn(ses, 'x', {});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'HTTP 500');
  const last = store.listAgentMessages(ses).at(-1);
  assert.ok(last.role === 'assistant' && last.content.includes('HTTP 500'));
});
await t('ask_user：提问事件 → 回答回填工具结果', async () => {
  const { ses, loop } = mkLoop({
    script: [call('ask_user', { question: '选哪个？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }), text('收到。')],
    tools: [askUserTool],
  });
  const r = await loop.runTurn(ses, '问一下', {
    onEvent: (e) => { if (e.type === 'question') setTimeout(() => loop.resolveDecision(e.decisionId, 'allowed', { selected: 'b' }), 0); },
  });
  assert.equal(r.ok, true);
  const toolRow = store.listAgentMessages(ses).find((x) => x.role === 'tool');
  assert.ok(toolRow.content.includes('"selected":"b"'), toolRow.content);
});

console.log('== Agent：会话截断/重跑原语（重新生成与编辑重发的地基） ==');
await t('appendUserMessage:false → 不落重复用户消息，直接以既有历史续跑', async () => {
  const { ses, loop } = mkLoop({ script: [text('第一版回复'), text('第二版回复')] });
  const r1 = await loop.runTurn(ses, '原始问题', {});
  assert.equal(r1.ok, true);
  assert.deepEqual(store.listAgentMessages(ses).map((x) => x.role), ['user', 'assistant']);
  const userSeq = store.listAgentMessages(ses)[0].seq;
  assert.equal(store.deleteAgentMessagesFrom(ses, userSeq + 1), 1, '只丢该轮助手/工具消息（保留用户消息）');
  const r2 = await loop.runTurn(ses, '原始问题', { appendUserMessage: false });
  assert.equal(r2.ok, true);
  const rows = store.listAgentMessages(ses);
  assert.deepEqual(rows.map((x) => x.role), ['user', 'assistant'], '重跑不再落重复的用户消息');
  assert.equal(rows[0].content, '原始问题');
  assert.equal(rows[1].content, '第二版回复');
  assert.equal(rows.filter((x) => x.role === 'user').length, 1);
});
await t('resetSummaryIfBeyond：跨过截断点才清摘要（摘要正文引用被删消息）', () => {
  const ses = store.createAgentSession({ title: 'sum' });
  store.appendAgentMessage({ sessionId: ses, role: 'user', content: 'a' });
  store.appendAgentMessage({ sessionId: ses, role: 'assistant', content: 'b' });
  store.setAgentSummary(ses, { summary: '摘要', summaryUpTo: 1 });
  assert.equal(resetSummaryIfBeyond(store, ses, 2), false, '截断点在摘要覆盖之外 → 保留');
  assert.equal(store.getAgentSession(ses).summary, '摘要');
  assert.equal(resetSummaryIfBeyond(store, ses, 1), true, '截断点落在摘要覆盖内 → 清空');
  assert.equal(store.getAgentSession(ses).summary, '');
  assert.equal(store.getAgentSession(ses).summaryUpTo, 0);
  assert.equal(resetSummaryIfBeyond(store, ses, 1), false, '已清空后再调用不重复动作');
});
await t('deleteAgentMessagesFrom：含边界 seq 起全部删除、越界不误删', () => {
  const ses = store.createAgentSession({ title: 'trunc' });
  for (const role of ['user', 'assistant', 'tool', 'assistant']) store.appendAgentMessage({ sessionId: ses, role, content: role });
  assert.equal(store.deleteAgentMessagesFrom(ses, 3), 2);
  assert.deepEqual(store.listAgentMessages(ses).map((x) => x.seq), [1, 2]);
  assert.equal(store.deleteAgentMessagesFrom(ses, 99), 0);
});
await t('deleteAgentSession：会话/消息/决定三连清，且不再出现在列表', () => {
  const ses = store.createAgentSession({ title: 'del' });
  store.appendAgentMessage({ sessionId: ses, role: 'user', content: 'x' });
  store.createAgentDecision({ sessionId: ses, kind: 'write', payload: { tool: 't' } });
  assert.equal(store.deleteAgentSession(ses), true);
  assert.equal(store.getAgentSession(ses), null);
  assert.equal(store.listAgentMessages(ses).length, 0);
  assert.equal(store.listAgentDecisions(ses).length, 0);
  assert.ok(!store.listAgentSessions(100).some((s) => s.id === ses));
  assert.equal(store.deleteAgentSession(ses), false, '重复删除返回 false');
});
await t('待发送跨重启保留，旧审批失效，写历史失败时回滚出队，已开始项不会再次发送', async () => {
  const sessionId = store.createAgentSession({ title: '重启保留' });
  store.touchAgentSession(sessionId, { state: 'running' });
  store.appendAgentMessage({ sessionId, role: 'user', content: '上轮' });
  const pending = store.createAgentDecision({ sessionId, kind: 'write' });
  const id = store.queueAgentMessage(sessionId, '下一轮', { approvalMode: 'manual', pinnedSkills: [] });
  const reopened = new Store(TEST_DB);
  try {
    assert.equal(reopened.getAgentDecision(pending).status, 'pending', '普通打开库不能替 serve 清理审批');
    reopened.recoverAgentOutbox();
    assert.equal(reopened.getAgentDecision(pending).status, 'rejected');
    assert.equal(reopened.getAgentSession(sessionId).state, 'idle');
    const item = reopened.nextQueuedAgentMessage(sessionId);
    assert.equal(item.queuedId, id);
    const seen = [];
    const loop = createAgentLoop({ store: reopened, tools: [], chat: async ({ messages }) => {
      seen.push(messages.at(-1).content);
      return text('答复');
    } });
    reopened.db.exec("CREATE TEMP TRIGGER fail_send BEFORE INSERT ON agent_messages BEGIN SELECT RAISE(ABORT, 'test interrupted'); END");
    await assert.rejects(loop.runTurn(sessionId, item.message, item), /test interrupted/);
    assert.equal(loop.running(sessionId), false);
    assert.equal(reopened.nextQueuedAgentMessage(sessionId).queuedId, id);
    assert.deepEqual(reopened.listAgentMessages(sessionId).map(m => m.content), ['上轮']);
    reopened.db.exec('DROP TRIGGER fail_send');
    assert.ok((await loop.runTurn(sessionId, item.message, item)).ok);
    reopened.recoverAgentOutbox();
    await assert.rejects(loop.runTurn(sessionId, item.message, item), /已被处理/);
    assert.deepEqual(seen, ['下一轮']);
    assert.deepEqual(reopened.listQueuedAgentMessages(sessionId), []);
    assert.deepEqual(reopened.listAgentMessages(sessionId).map(m => m.content), ['上轮', '下一轮', '答复']);
  } finally { reopened.close(); }
});
await t('agent-events.forget：丢弃该会话的事件历史与 revision', async () => {
  const { createAgentEvents } = await imp('agent-events.mjs');
  const bus = createAgentEvents({});
  bus.publish('s1', { type: 'x' });
  assert.equal(bus.since('s1', 0).length, 1);
  bus.forget('s1');
  assert.equal(bus.since('s1', 0).length, 0);
  assert.equal(bus.revision('s1'), 0);
});

console.log('== Agent：章节级只读工具（list_chapters / read_chapter；假 client） ==');
{
  const { createReadTools } = await imp('agent-tools-read.mjs');
  const localStore = store;
  localStore.upsertBook({ key: 'web:cat/book', kind: 'web', providerId: 'cat', novelId: 'book', origin: 'http://x', title: '' });
  localStore.upsertBook({ key: 'wenku:cat/book', kind: 'wenku', providerId: '', novelId: 'book', origin: 'http://x', title: '' });
  const calls = [];
  const fakeClient = {
    getChapterCatalog: async (book, translatorId) => {
      calls.push(['getChapterCatalog', book.key, translatorId]);
      if (book.kind === 'web') {
        return {
          bookUpdatedAt: 1700000000,
          chapters: [
            { chapterId: 'c1', volumeId: '', titleJp: '第一章', titleZh: '第1章', glossaryUuid: 'g1', sourceCreateAt: 1690000001 },
            { chapterId: 'c2', volumeId: '', titleJp: '第二章', titleZh: '', glossaryUuid: null, sourceCreateAt: null },
            { chapterId: 'c3', volumeId: '', titleJp: '第三章', titleZh: '', glossaryUuid: undefined, sourceCreateAt: null },
          ],
        };
      }
      return {
        bookUpdatedAt: null,
        chapters: [
          { chapterId: 'w1', volumeId: 'v1', titleJp: '卷一章', titleZh: '', glossaryUuid: 'g1', sourceCreateAt: null },
          { chapterId: 'w2', volumeId: 'v1', titleJp: '卷一章', titleZh: '', glossaryUuid: null, sourceCreateAt: null },
          { chapterId: 'x1', volumeId: 'v2', titleJp: '卷二章', titleZh: '', glossaryUuid: null, sourceCreateAt: null },
        ],
      };
    },
    getChapterTask: async (book, chapterId, translatorId, volumeId, options) => {
      calls.push(['getChapterTask', book.key, chapterId, translatorId, volumeId, JSON.stringify(options)]);
      return {
        paragraphJp: ['原文一', '', '原文三'],
        oldParagraphZh: ['译文一'],
        glossaryId: 'g-current',
        oldGlossaryId: 'g-old',
      };
    },
    getBookText: async () => { throw new Error('不应抓整本正文'); },
    getAlignedPairs: async () => { throw new Error('不应抓整本对齐对'); },
    uploadChapter: async () => { throw new Error('不应上传'); },
    putGlossaryRaw: async () => { throw new Error('不应写术语表'); },
  };
  const tools = createReadTools({ store: localStore, engine: null, makeClient: () => fakeClient, log: quiet });
  const byName = new Map(tools.map((x) => [x.name, x]));
  const listChapters = byName.get('list_chapters');
  const readChapter = byName.get('read_chapter');
  const run = async (tool, args) => tool.execute(args, { deps: { engine: null } });

  await t('list_chapters：web 目录（章数/chapterId/标题/时间）', async () => {
    const r = await run(listChapters, { book: 'web:cat/book' });
    assert.equal(r.totalChapters, 3, JSON.stringify(r));
    assert.equal(r.allChapters, 3);
    assert.equal(r.count, 3);
    assert.equal(r.truncated, false);
    assert.equal(r.bookUpdatedAt, 1700000000);
    assert.equal(r.chapters[0].chapterId, 'c1');
    assert.equal(r.chapters[0].titleJp, '第一章');
    assert.equal(r.chapters[0].sourceCreateAt, 1690000001);
    assert.equal(r.chapters[1].sourceCreateAt, null, '站点没给时间就是 null');
    assert.equal(r.chapters[2].glossaryUuid, null, 'undefined 归一成 null');
  });
  await t('list_chapters：分页（offset/limit）与截断标记', async () => {
    const r = await run(listChapters, { book: 'web:cat/book', offset: 1, limit: 1 });
    assert.equal(r.totalChapters, 3);
    assert.equal(r.count, 1);
    assert.equal(r.truncated, true);
    assert.equal(r.chapters[0].chapterId, 'c2');
    const last = await run(listChapters, { book: 'web:cat/book', offset: 2, limit: 10 });
    assert.equal(last.truncated, false);
    assert.equal(last.chapters[0].chapterId, 'c3');
  });
  await t('list_chapters：非法 offset/limit 归一化', async () => {
    const r = await run(listChapters, { book: 'web:cat/book', offset: -5, limit: 99999 });
    assert.equal(r.offset, 0);
    assert.equal(r.count, 3);
    const bad = await run(listChapters, { book: 'web:cat/book', limit: 'x' });
    assert.equal(bad.count, 3, 'limit 非数字 → 用默认 100');
  });
  await t('list_chapters：文库按 volumeId 过滤（保留卷归属）', async () => {
    const all = await run(listChapters, { book: 'wenku:cat/book' });
    assert.equal(all.totalChapters, 3);
    assert.equal(all.bookUpdatedAt, null);
    assert.equal(all.chapters[0].volumeId, 'v1');
    const v1 = await run(listChapters, { book: 'wenku:cat/book', volumeId: 'v1' });
    assert.equal(v1.totalChapters, 2);
    assert.equal(v1.count, 2);
    assert.ok(v1.chapters.every((c) => c.volumeId === 'v1'));
    const v2 = await run(listChapters, { book: 'wenku:cat/book', volumeId: 'v2' });
    assert.equal(v2.totalChapters, 1);
    assert.equal(v2.chapters[0].chapterId, 'x1');
  });
  await t('list_chapters：只取目录，不抓整本正文/译文', async () => {
    calls.length = 0;
    await run(listChapters, { book: 'web:cat/book' });
    assert.deepEqual(calls.map((c) => c[0]), ['getChapterCatalog']);
  });
  await t('read_chapter：原文/译文按段对齐（缺译为空串、空段保留）', async () => {
    const r = await run(readChapter, { book: 'web:cat/book', chapterId: 'c1' });
    assert.equal(r.totalParagraphs, 3);
    assert.equal(r.count, 3);
    assert.equal(r.paragraphs[0].n, 1);
    assert.equal(r.paragraphs[0].jp, '原文一');
    assert.equal(r.paragraphs[0].zh, '译文一');
    assert.equal(r.paragraphs[1].jp, '', '空段保留、段号不塌陷');
    assert.equal(r.paragraphs[1].zh, '');
    assert.equal(r.paragraphs[2].jp, '原文三');
    assert.equal(r.paragraphs[2].zh, '', '缺译处为空串');
    assert.equal(r.translatedParagraphs, 1);
  });
  await t('read_chapter：translationCurrent 按 oldGlossaryId === glossaryId 判', async () => {
    const r = await run(readChapter, { book: 'web:cat/book', chapterId: 'c1' });
    assert.equal(r.glossaryId, 'g-current');
    assert.equal(r.oldGlossaryId, 'g-old');
    assert.equal(r.translationCurrent, false);
  });
  await t('read_chapter：只请求该章，sync 固定 false，参数透传', async () => {
    calls.length = 0;
    await run(readChapter, { book: 'wenku:cat/book', chapterId: 'w1', volumeId: 'v1', translator: 'gpt' });
    assert.equal(calls.length, 1);
    const c = calls[0];
    assert.equal(c[0], 'getChapterTask');
    assert.equal(c[2], 'w1');
    assert.equal(c[3], 'gpt');
    assert.equal(c[4], 'v1');
    assert.ok(c[5].includes('"sync":false'), c[5]);
  });
  await t('read_chapter：offset/limit 切片，totalParagraphs 仍是全章段数', async () => {
    const r = await run(readChapter, { book: 'web:cat/book', chapterId: 'c1', offset: 1, limit: 1 });
    assert.equal(r.totalParagraphs, 3);
    assert.equal(r.count, 1);
    assert.equal(r.paragraphs[0].n, 2);
  });
  await t('read_chapter：缺 chapterId → 报错；不存在的书 → 报错', async () => {
    await assert.rejects(() => run(readChapter, { book: 'web:cat/book' }), /chapterId/);
    await assert.rejects(() => run(readChapter, { book: 'web:cat/none', chapterId: 'c1' }), /book 不存在/);
  });
  await t('两个工具都不需要审批（只读）', () => {
    assert.ok(!listChapters.requiresApproval);
    assert.ok(!readChapter.requiresApproval);
  });
}

console.log('== Agent：sync_source（假 crawler + 假 client；书锁/守卫/审批） ==');
{
  const { createWriteTools } = await imp('agent-tools-write.mjs');
  const localStore = store;
  localStore.upsertBook({ key: 'web:syosetu/book', kind: 'web', providerId: 'syosetu', novelId: 'book', origin: 'http://x', title: '测试书' });
  localStore.upsertBook({ key: 'web:othersite/book', kind: 'web', providerId: 'othersite', novelId: 'book', origin: 'http://x', title: '' });
  localStore.upsertBook({ key: 'wenku:book', kind: 'wenku', providerId: '', novelId: 'book', origin: 'http://x', title: '' });
  const crawlerCalls = [];
  const fakeCrawler = {
    status: () => ({ effectiveTransport: 'direct', addonConnected: false }),
    syncChapter: async (a) => { crawlerCalls.push(['syncChapter', a.chapterId, a.force]); return a.respond || { action: 'created', status: 200, paragraphs: 15 }; },
    syncMeta: async () => { crawlerCalls.push(['syncMeta']); return { action: 'updated', tocCount: 12 }; },
  };
  const fakeClient = {};
  const tools = createWriteTools();
  const byName = new Map(tools.map((x) => [x.name, x]));
  const syncSource = byName.get('sync_source');
  const ctxBase = {
    store: localStore,
    deps: { engine: null, makeClient: () => fakeClient, crawler: fakeCrawler },
  };
  const run = async (args, ctx = ctxBase) => syncSource.execute(args, ctx);
  const respondChapter = (action = 'created') => ({ action, status: 200, paragraphs: 15 });
  await t('同章审批后变更可重读，拒绝、失败、未变或另一章继续防重复', async () => {
    const { createReadTools } = await imp('agent-tools-read.mjs');
    for (const [chapterId, action, expected] of [['1','created',2],['1','exists',1],['2','updated',1],['1','denied',1],['1','error',1]]) {
      let reads = 0, writes = 0;
      const makeClient = () => ({ getChapterTask() { return { paragraphJp: ++reads === 1 ? [] : ['新正文'] }; } });
      const reader = createReadTools({ store, makeClient }).find(t => t.name === 'read_chapter');
      const read = call('read_chapter', { book: 'web:syosetu/book', chapterId: '1' });
      const { ses, loop } = mkLoop({ tools: [reader, syncSource], script: [read, call('sync_source', { ...read.toolCalls[0].args, chapterId, scope: 'chapter' }), read, text('完成')],
        options: { deps: { makeClient, crawler: { ...fakeCrawler, syncChapter: async () => { writes++; return respondChapter(action); } } } } });
      const result = await loop.runTurn(ses, '核对', { onEvent: e => {
        if (e.type === 'decision') loop.resolveDecision(e.decisionId, action === 'denied' ? 'rejected' : 'allowed');
      } });
      assert.equal(result.ok, true, action);
      assert.equal(writes, action === 'denied' ? 0 : 1);
      assert.equal(reads, expected);
      assert.match(store.listAgentMessages(ses).at(-2).content, expected === 2 ? /新正文/ : /repeated_tool_call/);
    }
  });
  await t('目录同步只重置同书目录读取，保留其它书和同步工具本身的计数', async () => {
    const { createReadTools } = await imp('agent-tools-read.mjs');
    const book = 'web:syosetu/book', other = 'web:othersite/book';
    let updates = 0;
    const reads = [];
    const makeClient = b => ({ getChapterCatalog() { reads.push(b.key); return { chapters: [] }; } });
    const reader = createReadTools({ store, makeClient }).find(t => t.name === 'list_chapters');
    const a = call('list_chapters', { book }), b = call('list_chapters', { book: other });
    const write = call('sync_source', { book, scope: 'meta' });
    const { ses, loop } = mkLoop({ tools: [reader, syncSource], script: [a, b, write, a, b, write, text('完成')],
      options: { maxSteps: 8, approvalMode: 'auto', deps: { makeClient, crawler: { ...fakeCrawler,
        syncMeta: async () => { updates++; return { action: 'updated', tocCount: 1 }; } } } } });
    assert.equal((await loop.runTurn(ses, '同步目录')).ok, true);
    assert.deepEqual(reads, [book, other, book]);
    assert.equal(updates, 1);
    assert.deepEqual(store.listAgentMessages(ses).filter(r => r.content.includes('repeated_tool_call')).map(r => r.name), ['list_chapters', 'sync_source']);
  });

  await t('sync_source：单章 created（书锁取放、参数透传、返回结构）', async () => {
    crawlerCalls.length = 0;
    const r = await run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '450' });
    assert.deepEqual(crawlerCalls, [['syncChapter', '450', false]]);
    assert.equal(r.action, 'created');
    assert.equal(r.changed, true);
    assert.equal(r.paragraphs, 15);
    assert.equal(r.force, false);
    assert.equal(r.scope, 'chapter');
    assert.ok(r.next.includes('read_chapter'));
  });
  await t('sync_source：exists 时 changed=false，不抛错', async () => {
    const r = await run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '450', force: true }, {
      ...ctxBase, deps: { ...ctxBase.deps, crawler: { ...fakeCrawler, syncChapter: async () => ({ action: 'exists', status: 400, paragraphs: 15 }) } },
    });
    assert.equal(r.action, 'exists');
    assert.equal(r.changed, false);
  });
  await t('sync_source：写回 error → 抛 site_write_failed', async () => {
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '1' }, {
      ...ctxBase, deps: { ...ctxBase.deps, crawler: { ...fakeCrawler, syncChapter: async () => ({ action: 'error', status: 500, reason: 'boom' }) } },
    }), /源文写入失败/);
  });
  await t('sync_source：meta 目录 updated（tocCount 透传）', async () => {
    crawlerCalls.length = 0;
    const r = await run({ book: 'web:syosetu/book', scope: 'meta' });
    assert.deepEqual(crawlerCalls, [['syncMeta']]);
    assert.equal(r.action, 'updated');
    assert.equal(r.changed, true);
    assert.equal(r.tocCount, 12);
  });
  await t('sync_source：爬虫空章节 → 拒绝（crawler_empty_chapter）', async () => {
    const empty = Object.assign(new Error('源站章节为空（0 段），拒绝写入站点'), { code: 'crawler_empty_chapter' });
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '1' }, {
      ...ctxBase, deps: { ...ctxBase.deps, crawler: { ...fakeCrawler, syncChapter: async () => { throw empty; } } },
    }), /源站章节为空/);
  });
  await t('sync_source：守卫——非六源站/文库/scope 非法/缺 chapterId/meta 带 chapterId', async () => {
    await assert.rejects(() => run({ book: 'web:othersite/book', scope: 'chapter', chapterId: '1' }), /六源站/);
    await assert.rejects(() => run({ book: 'wenku:book', scope: 'chapter', chapterId: '1' }), /六源站/);
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'volume' }), /scope/);
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'chapter' }), /chapterId/);
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'meta', chapterId: '1' }), /不接受 chapterId/);
  });
  await t('sync_source：爬虫未装配 → crawler_unavailable', async () => {
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'meta' }, {
      ...ctxBase, deps: { engine: null, makeClient: () => fakeClient },
    }), /爬虫服务未装配/);
  });
  await t('sync_source：书锁冲突 → 不发起抓取、报 lock-conflict', async () => {
    const holder = `daemon:${process.pid}:translate:external`;
    assert.equal(localStore.acquireLock('web:syosetu/book', holder), true);
    try {
      crawlerCalls.length = 0;
      await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '450' }), /锁被占用/);
      assert.deepEqual(crawlerCalls, [], '冲突时不应调用爬虫');
    } finally {
      localStore.releaseLock('web:syosetu/book', holder);
    }
  });
  await t('sync_source：执行失败后书锁已释放（finally）', async () => {
    const boom = Object.assign(new Error('抓取失败'), { code: 'crawler_fetch_failed' });
    await assert.rejects(() => run({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '1' }, {
      ...ctxBase, deps: { ...ctxBase.deps, crawler: { ...fakeCrawler, syncChapter: async () => { throw boom; } } },
    }), /抓取失败/);
    assert.equal(localStore.acquireLock('web:syosetu/book', `daemon:${process.pid}:translate:probe`), true, '锁应已释放');
    localStore.releaseLock('web:syosetu/book', `daemon:${process.pid}:translate:probe`);
  });
  await t('sync_source：需要审批；preview 只读本地状态（不调爬虫）', async () => {
    assert.ok(syncSource.requiresApproval);
    crawlerCalls.length = 0;
    const p = await syncSource.preview({ book: 'web:syosetu/book', scope: 'chapter', chapterId: '450', force: true }, ctxBase);
    assert.deepEqual(crawlerCalls, [], 'preview 不应触发抓取');
    assert.equal(p.overwrite, true);
    assert.equal(p.scope, 'chapter');
    assert.equal(p.crawler.transport, 'direct');
    assert.ok(String(p.warn).includes('覆盖'));
    const pm = await syncSource.preview({ book: 'web:syosetu/book', scope: 'meta' }, ctxBase);
    assert.ok(String(pm.action).includes('仅追加'));
  });
  await t('read_chapter：sourceEmpty 判据与提示（空数组/全空白段）', async () => {
    const { createReadTools } = await imp('agent-tools-read.mjs');
    const reader = createReadTools({ store: localStore, engine: null, makeClient: () => ({
      getChapterCatalog: async () => ({ bookUpdatedAt: null, chapters: [] }),
      getChapterTask: async (book, chapterId) => {
        if (chapterId === 'empty') return { paragraphJp: [], oldParagraphZh: [], glossaryId: 'g', oldGlossaryId: null };
        if (chapterId === 'blank') return { paragraphJp: ['', '  '], oldParagraphZh: [], glossaryId: 'g', oldGlossaryId: null };
        return { paragraphJp: ['原文'], oldParagraphZh: [], glossaryId: 'g', oldGlossaryId: null };
      },
    }), log: quiet });
    const readChapter = new Map(reader.map((x) => [x.name, x])).get('read_chapter');
    const empty = await readChapter.execute({ book: 'web:syosetu/book', chapterId: 'empty' }, { deps: { engine: null } });
    assert.equal(empty.sourceEmpty, true);
    assert.ok(empty.hint.includes('sync_source'));
    const blank = await readChapter.execute({ book: 'web:syosetu/book', chapterId: 'blank' }, { deps: { engine: null } });
    assert.equal(blank.sourceEmpty, true);
    const full = await readChapter.execute({ book: 'web:syosetu/book', chapterId: 'c1' }, { deps: { engine: null } });
    assert.equal(full.sourceEmpty, false);
    assert.equal(full.hint, undefined);
  });
  await t('read_chapter：非空原文仍 sync:false（回归）', async () => {
    const calls2 = [];
    const { createReadTools } = await imp('agent-tools-read.mjs');
    const reader = createReadTools({ store: localStore, engine: null, makeClient: () => ({
      getChapterCatalog: async () => ({ bookUpdatedAt: null, chapters: [] }),
      getChapterTask: async (...a) => { calls2.push(a); return { paragraphJp: ['あ'], oldParagraphZh: [], glossaryId: 'g', oldGlossaryId: null }; },
    }), log: quiet });
    const readChapter = new Map(reader.map((x) => [x.name, x])).get('read_chapter');
    await readChapter.execute({ book: 'web:syosetu/book', chapterId: 'c1' }, { deps: { engine: null } });
    assert.ok(JSON.stringify(calls2[0][4]).includes('"sync":false'));
  });
}

console.log('== Agent：审校提案/列表工具（只写本地，不写站点；无需审批） ==');
{
  const { createWriteTools } = await imp('agent-tools-write.mjs');
  const { createReadTools } = await imp('agent-tools-read.mjs');
  const { createReviewService } = await imp('review-service.mjs');
  const localStore = store;
  localStore.upsertBook({ key: 'web:syosetu/reviewtool', kind: 'web', providerId: 'syosetu', novelId: 'reviewtool', origin: 'http://x', title: '审校工具书' });
  localStore.db.prepare('DELETE FROM chapter_edits WHERE bookKey = ?').run('web:syosetu/reviewtool');
  let uploads = 0;
  const fakeClient = {
    getChapterTask: async () => ({
      paragraphJp: ['原文1', '原文2', '原文3'],
      oldParagraphZh: ['旧译1', '旧译2', '旧译3'],
      glossaryId: 'g1', glossary: {}, oldGlossaryId: 'g1', oldGlossary: {},
    }),
    uploadChapter: async () => { uploads += 1; return {}; },
  };
  const makeClient = () => fakeClient;
  const svc = createReviewService({ store: localStore, makeClient, log: quiet });
  const ctx = { store: localStore, sessionId: 'sess-review', log: quiet, deps: { engine: null, makeClient, review: svc, uiBase: 'http://127.0.0.1:7331' } };
  const writeTools = createWriteTools();
  const readTools = createReadTools({ store: localStore, engine: null, makeClient, log: quiet });
  const propose = new Map(writeTools.map((x) => [x.name, x])).get('propose_chapter_edits');
  const listReviews = new Map(readTools.map((x) => [x.name, x])).get('list_reviews');

  await t('propose_chapter_edits：无需审批；提案只写本地、uploadChapter 计数为 0', async () => {
    assert.equal(propose.requiresApproval, false, '本地队列写入不触发审批');
    const r = await propose.execute({ book: 'web:syosetu/reviewtool', chapterId: 'c1', edits: [{ n: 2, text: '新译2' }], note: '质检假名残留' }, ctx);
    assert.equal(r.ok, true);
    assert.equal(r.created, 1);
    assert.equal(r.book, 'web:syosetu/reviewtool');
    assert.equal(r.uiUrl, 'http://127.0.0.1:7331/ui#review', '回执给控制台深链');
    assert.ok(r.next.includes('不') && r.next.includes('站点'), 'next 说明不写站点');
    assert.equal(uploads, 0, 'propose 绝不上传');
    const rows = localStore.listChapterEdits({ bookKey: 'web:syosetu/reviewtool', state: 'pending' }).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'agent');
    assert.equal(rows[0].note, '质检假名残留');
    assert.equal(rows[0].agentSession, 'sess-review');
  });

  await t('propose_chapter_edits：注入缺省时按 ctx 惰性装配 review 服务（agent-test 无需改装配）', async () => {
    const ctx2 = { store: localStore, sessionId: 's2', log: quiet, deps: { engine: null, makeClient } };
    const r = await propose.execute({ book: 'web:syosetu/reviewtool', chapterId: 'c2', edits: [{ n: 1, text: '新译1' }] }, ctx2);
    assert.equal(r.ok, true);
    assert.equal(r.uiUrl, '', 'CLI 模式没有 uiBase');
  });

  await t('list_reviews：摘要与筛选（默认 pending / state=all / q）', async () => {
    const pending = await listReviews.execute({ book: 'web:syosetu/reviewtool' }, ctx);
    assert.equal(pending.count, 2);
    assert.equal(pending.summary.pending, 2);
    assert.equal(pending.total, 2);
    const all = await listReviews.execute({ book: 'web:syosetu/reviewtool', state: 'all' }, ctx);
    assert.equal(all.count, 2);
    const q = await listReviews.execute({ q: '新译2', state: 'all' }, ctx);
    assert.equal(q.count, 1, 'q 命中新译文本');
    assert.equal(uploads, 0, 'list_reviews 只读');
  });
  await t('有新提案才重查本书与全局审校列表，同一修改不重复执行', async () => {
    const book = 'web:syosetu/reviewtool';
    const mine = call('list_reviews', { book }), all = call('list_reviews', {}), other = call('list_reviews', { book: 'web:othersite/book' });
    for (const [value, created] of [['旧译3',0],['新译3',1]]) {
      const proposal = call('propose_chapter_edits', { book, chapterId: 'c3', edits: [{ n: 3, text: value }] });
      const { ses, loop } = mkLoop({ tools: [listReviews, propose], options: { deps: ctx.deps, maxSteps: 9 },
        script: [mine, all, other, proposal, mine, all, other, proposal, text('完成')] });
      assert.equal((await loop.runTurn(ses, '审校')).ok, true);
      const replies = store.listAgentMessages(ses).filter(r => r.role === 'tool').map(r => JSON.parse(r.content));
      assert.equal(replies[3].result.created, created);
      assert.deepEqual(replies.slice(4).map(r => r.ok), [!!created, !!created, false, false]);
      if (created) assert.equal(replies[4].result.total, replies[0].result.total + 1);
      assert.equal(uploads, 0);
    }
  });
  localStore.db.prepare('DELETE FROM chapter_edits WHERE bookKey = ?').run('web:syosetu/reviewtool');
}

console.log('== Agent：记忆注入上限（8000 字符） ==');
{
  const MEM_LIMIT_BOOK = 'web:syosetu/mem-limit';
  store.upsertBook({ key: MEM_LIMIT_BOOK, kind: 'web', providerId: 'syosetu', novelId: 'mem-limit', origin: 'http://x', title: '记忆上限测试' });
  let capturedSystem = '';
  const memLoop = createAgentLoop({
    store,
    chat: async (params) => { capturedSystem = String(params.messages[0].content || ''); return text('ok'); },
    tools: [],
    log: quiet,
  });
  await t('记忆注入：5000 字完整保留，超出 8000 字截断到 MEMORY_INJECT_LIMIT', async () => {
    assert.equal(MEMORY_INJECT_LIMIT, 8000);
    const midGlobal = 'G'.repeat(5000);
    const overBook = 'B'.repeat(9000);
    store.setMemory('', midGlobal);
    store.setMemory(MEM_LIMIT_BOOK, overBook);
    const sid = store.createAgentSession({ bookKey: MEM_LIMIT_BOOK, title: 'mem-8000' });
    const res = await memLoop.runTurn(sid, 'hello');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(capturedSystem.includes(midGlobal), '5000 字不应被旧 4000 上限截断');
    const bookPart = capturedSystem.split(`【本书记忆：${MEM_LIMIT_BOOK}】\n`)[1] || '';
    const bMatch = bookPart.match(/^B+/);
    assert.equal(bMatch ? bMatch[0].length : 0, 8000, '单块注入应截断在 8000 字');
    store.clearMemory('');
    store.clearMemory(MEM_LIMIT_BOOK);
  });
  await t('收缩超长记忆后多步请求及重新生成都保留当前指令和完整工具组', async () => {
    const sessionId = store.createAgentSession({ bookKey: MEM_LIMIT_BOOK, title: '预算' });
    const input = '核实这段原文', sent = [];
    const loop = createAgentLoop({ store, tools: [doingTool], log: quiet, options: { maxContextTokens: 2048 },
      chat: async ({ messages }) => { sent.push(messages); return sent.length === 1 ? call('doing', { text: '开始' }) : text('好'); } });
    store.setMemory(MEM_LIMIT_BOOK, '旧'.repeat(5000));
    try {
      assert.equal((await loop.runTurn(sessionId, input)).ok, true);
      assert.deepEqual(sent[1].map(m => m.role), ['system','user','assistant','tool']);
      assert.equal(sent[1][2].tool_calls[0].id, sent[1][3].tool_call_id);
      store.deleteAgentMessagesFrom(sessionId, 2);
      assert.equal((await loop.runTurn(sessionId, '', { appendUserMessage: false })).ok, true);
      assert.equal(sent.length, 3);
      for (const messages of sent) {
        assert.equal(messages[1].content, input);
        assert.ok(!messages[0].content.includes('旧'.repeat(5000)));
      }
    } finally { store.clearMemory(MEM_LIMIT_BOOK); }
  });
}

console.log(`\n通过 ${pass}，失败 ${fail}`);
store.close();
removeLogDirFor(TEST_DB);
process.exit(fail === 0 ? 0 : 1);
