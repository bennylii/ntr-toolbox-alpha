// daemon/acp-test.mjs —— Antigravity ACP 环境准备 / 斜杠中和 / 通知分类 / JSON-RPC stdio / MCP 桥接 单测
// 跑法：node daemon/acp-test.mjs（用子进程假 agy 脚本验证完整协议栈，不依赖本机 CLI）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const {
  buildAcpProcessEnv,
  prepareAcpDir,
  neutralizeSlashCommands,
  classifyAcpNotice,
  extractModelOptions,
  openMcpBridge,
  createAcpService,
} = await import(pathToFileURL(path.join(here, 'acp-service.mjs')).href);

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + ((e && e.stack) || (e && e.message) || e));
  }
};

console.log('== ACP 纯函数 ==');
await t('buildAcpProcessEnv 合并 NO_PROXY 并按需注入代理与禁用自动更新', () => {
  const noProxy = buildAcpProcessEnv({ FOO: '1', NO_PROXY: 'internal.local, localhost', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, '');
  assert.equal(noProxy.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(noProxy.FOO, '1');
  assert.ok(noProxy.NO_PROXY.includes('127.0.0.1') && noProxy.NO_PROXY.includes('internal.local'));
  assert.equal(noProxy.NO_PROXY, noProxy.no_proxy);

  const withProxy = buildAcpProcessEnv({ HTTP_PROXY: 'http://old:1', NO_PROXY: 'corp.test' }, 'http://127.0.0.1:6789');
  assert.equal(withProxy.HTTP_PROXY, 'http://127.0.0.1:6789');
  assert.equal(withProxy.HTTPS_PROXY, 'http://127.0.0.1:6789');
  assert.equal(withProxy.ALL_PROXY, 'http://127.0.0.1:6789');
  assert.equal(withProxy.NO_PROXY, '127.0.0.1,localhost,::1');
});

await t('neutralizeSlashCommands 只对行首/空白后斜杠命令插零宽字符', () => {
  assert.equal(neutralizeSlashCommands('/plan hello'), '\u200b/plan hello');
  assert.equal(neutralizeSlashCommands('hi /usage now'), 'hi \u200b/usage now');
  assert.equal(neutralizeSlashCommands('https://a.test/plan'), 'https://a.test/plan');
});

await t('classifyAcpNotice 识别 retry_noise / 429 resets in / 503 致命错误 / 普通文本', () => {
  assert.equal(classifyAcpNotice('⚠ Model produced invalid output.'), 'retry_noise');
  const q = classifyAcpNotice('⚠ Individual quota reached, resets in 1m 30s');
  assert.equal(q.status, 429);
  assert.equal(q.retryAfterMs, 90_000);
  const fatal = classifyAcpNotice('⚠ agent executor error: request failed (code 503): bad gateway');
  assert.equal(fatal.status, 503);
  assert.equal(classifyAcpNotice('普通正文输出'), null);
});

await t('extractModelOptions 过滤占位模型并兼容分组与 availableModels', () => {
  const fromConfig = extractModelOptions({
    configOptions: [{
      id: 'model',
      options: [
        { value: 'MODEL_PLACEHOLDER_HIDDEN', name: 'Hidden' },
        { options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }, { value: 'claude-4', name: 'Claude 4' }] },
        { value: 'gemini-3-flash', name: 'Dup' },
      ],
    }],
  });
  assert.deepEqual(fromConfig.map((m) => m.id), ['gemini-3-flash', 'claude-4']);

  const fromAvail = extractModelOptions({
    models: { availableModels: [{ modelId: 'm1', name: 'M1' }, { modelId: 'MODEL_PLACEHOLDER_1', name: 'P' }] },
  });
  assert.deepEqual(fromAvail.map((m) => m.id), ['m1']);
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-acp-test-'));
const runtimeRoot = path.join(tmpDir, 'runtime');
const stateFile = path.join(tmpDir, 'fake-mode.json');
const fakeScript = path.join(tmpDir, 'fake-agy.mjs');

fs.writeFileSync(fakeScript, `
import fs from 'node:fs';
import readline from 'node:readline';

const stateFile = ${JSON.stringify(stateFile)};
const argv = process.argv.slice(2);
const readCtrl = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
const writeLog = (evt) => {
  const cur = readCtrl();
  cur.events = cur.events || [];
  cur.events.push({ ...evt, isolated: argv.includes('--process-per-session') });
  fs.writeFileSync(stateFile, JSON.stringify(cur), 'utf8');
};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');

let modelVal = 'gemini-3-flash';
let thoughtVal = 'medium';
const mcpBySession = new Map();
const prompts = new Map();
const configOpts = () => [
  {
    id: 'model',
    currentValue: modelVal,
    options: [
      { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      { value: 'MODEL_PLACEHOLDER_X', name: 'Placeholder' },
      { value: 'claude-4-sonnet', name: 'Claude 4 Sonnet' },
    ],
  },
  {
    id: 'thought_level',
    category: 'thought_level',
    currentValue: thoughtVal,
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  const ctrl = readCtrl();
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: { antigravity: { systemPrompt: { append: true } } },
          sessionCapabilities: { list: true, close: true },
        },
      },
    });
  } else if (method === 'session/list') {
    if (ctrl.authRequired) {
      send({ id, error: { code: -32000, message: 'Auth required' } });
    } else {
      send({ id, result: { sessions: [] } });
    }
  } else if (method === 'session/new') {
    const sid = '11111111-1111-4111-8111-111111111111';
    mcpBySession.set(sid, params.mcpServers || []);
    writeLog({ type: 'new_session', append: params._meta?.antigravity?.systemPrompt?.append || '' });
    send({ id, result: { sessionId: sid, configOptions: configOpts() } });
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'model') modelVal = params.value;
    if (params.configId === 'thought_level') thoughtVal = params.value;
    send({ id, result: { configOptions: configOpts() } });
  } else if (method === 'session/prompt') {
    const sid = params.sessionId;
    if (ctrl.mode === 'notice_429') {
      send({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: '⚠ Individual quota reached, resets in 1m 30s' } } },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (ctrl.mode === 'tools') {
      const mcp = (mcpBySession.get(sid) || [])[0];
      prompts.set(sid, id);
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
      await fetch(mcp.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lookup_term', arguments: { term: '勇者' } } }) });
      return;
    }
    send({
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { text: '先核对术语' } } },
    });
    send({
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Model=' + modelVal + ';Thought=' + thoughtVal } } },
    });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } } });
  } else if (method === 'session/cancel') {
    const pid = prompts.get(params.sessionId);
    if (pid !== undefined) {
      prompts.delete(params.sessionId);
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
  } else if (method === 'session/close') {
    send({ id, result: {} });
  }
});
rl.on('close', () => process.exit(0));
`, 'utf8');

try {
  console.log('== 目录清扫与 MCP 桥接 ==');
  await t('prepareAcpDir 创建必需结构并清理超期孤儿 UUID 目录/文件', async () => {
    const prepRoot = path.join(tmpDir, 'prep');
    const brainOld = path.join(prepRoot, 'gemini', 'antigravity-cli', 'brain', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const brainNew = path.join(prepRoot, 'gemini', 'antigravity-cli', 'brain', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    fs.mkdirSync(brainOld, { recursive: true });
    fs.mkdirSync(brainNew, { recursive: true });
    const oldTime = new Date(Date.now() - Math.max(48 * 3600_000, os.uptime() * 1000 + 60_000));
    fs.utimesSync(brainOld, oldTime, oldTime);

    await prepareAcpDir(prepRoot);
    assert.ok(fs.existsSync(path.join(prepRoot, 'cwd', '.git')));
    assert.ok(fs.existsSync(path.join(prepRoot, 'gemini', 'config', 'agents', 'ntr', 'agent.md')));
    assert.equal(fs.existsSync(brainOld), false, '超时孤儿目录应被清理');
    assert.equal(fs.existsSync(brainNew), true, '新目录应保留');
  });

  await t('openMcpBridge 校验 Bearer、列举工具、拦截未知工具', async () => {
    const bridge = await openMcpBridge(
      [{ type: 'function', function: { name: 'doing', description: 'step', parameters: { type: 'object' } } }],
      '1.0.0',
      async (call) => ({ content: [{ type: 'text', text: call.name }], isError: false }),
    );
    try {
      const url = bridge.descriptor.url;
      const auth = bridge.descriptor.headers[0].value;
      const unauth = await fetch(url, { method: 'POST', body: '{}' });
      assert.equal(unauth.status, 401);
      const list = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: auth },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }).then((r) => r.json());
      assert.equal(list.result.tools[0].name, 'doing');
      const unknown = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: auth },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } }),
      }).then((r) => r.json());
      assert.equal(unknown.error.code, -32602);
    } finally {
      await bridge.close();
    }
  });

  console.log('== ACP Service 进程池与 MCP Tool 批处理 ==');
  const spawnCount = { total: 0, isolated: 0 };
  const acp = createAcpService({
    rootDir: runtimeRoot,
    binaryPath: 'fake-agy',
    log: { error: () => {}, log: () => {} },
    spawnImpl: (_bin, args, opts) => {
      spawnCount.total += 1;
      if (args.includes('--process-per-session')) spawnCount.isolated += 1;
      return spawn(process.execPath, [fakeScript, ...args], opts);
    },
  });

  await t('checkStatus 探测已登录态与 -32000 未登录态', async () => {
    fs.writeFileSync(stateFile, JSON.stringify({ authRequired: false }), 'utf8');
    const ok = await acp.checkStatus(true);
    assert.equal(ok.status, 'connected');

    fs.writeFileSync(stateFile, JSON.stringify({ authRequired: true }), 'utf8');
    const needAuth = await acp.checkStatus(true);
    assert.equal(needAuth.status, 'disconnected');
    assert.ok(needAuth.error.includes('未登录'));
    fs.writeFileSync(stateFile, JSON.stringify({ authRequired: false }), 'utf8');
  });

  await t('listModels 复用共享进程并过滤占位模型', async () => {
    const models = await acp.listModels();
    assert.deepEqual(models.map((m) => m.id), ['gemini-3-flash', 'claude-4-sonnet']);
  });

  await t('complete 传递系统提示词、切换模型与思考档位并归并 reasoning/text/usage', async () => {
    const out = await acp.complete({
      model: 'claude-4-sonnet',
      thinkingLevel: 'high',
      messages: [
        { role: 'system', content: 'SYSTEM RULE' },
        { role: 'user', content: '/plan 翻译第一段' },
      ],
    });
    assert.equal(out.finishReason, 'end_turn');
    assert.equal(out.reasoning, '先核对术语');
    assert.equal(out.content, 'Model=claude-4-sonnet;Thought=high');
    assert.deepEqual(out.usage, { promptTokens: 12, completionTokens: 8 });
    const logData = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const lastEvt = logData.events[logData.events.length - 1];
    assert.equal(lastEvt.append, 'SYSTEM RULE');
    assert.equal(lastEvt.isolated, false);
  });

  await t('complete 识别 429 配额通知并抛出带 retryAfterMs 的错误', async () => {
    fs.writeFileSync(stateFile, JSON.stringify({ mode: 'notice_429' }), 'utf8');
    let caught = null;
    try {
      await acp.complete({ model: 'gemini-3-flash', messages: [{ role: 'user', content: 'hi' }] });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught);
    assert.equal(caught.status, 429);
    assert.equal(caught.retryAfterMs, 90_000);
    fs.writeFileSync(stateFile, JSON.stringify({ mode: 'text' }), 'utf8');
  });

  await t('complete 带 tools 时启隔离进程经 MCP 桥回收 toolCalls 并中止当轮 prompt', async () => {
    const prevIsolated = spawnCount.isolated;
    fs.writeFileSync(stateFile, JSON.stringify({ mode: 'tools' }), 'utf8');
    const out = await acp.complete({
      model: 'gemini-3-flash',
      messages: [{ role: 'user', content: '查术语' }],
      tools: [{ type: 'function', function: { name: 'lookup_term', description: '查术语', parameters: { type: 'object' } } }],
    });
    assert.equal(spawnCount.isolated, prevIsolated + 1);
    assert.equal(out.finishReason, 'tool_calls');
    assert.equal(out.toolCalls.length, 1);
    assert.equal(out.toolCalls[0].name, 'lookup_term');
    assert.deepEqual(out.toolCalls[0].args, { term: '勇者' });
  });

  await acp.dispose();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nacp-test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
