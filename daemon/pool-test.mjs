// daemon/pool-test.mjs —— 端点池：数据模型归一化 / 停用过滤 / 选择解析 / 一次性迁移 / 保存合并
// 跑法：node daemon/pool-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const W = await import(pathToFileURL(path.join(here, 'worker-pool.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); }
};

const w = (id, extra) => ({ id, model: 'm-' + id, endpoint: 'https://e.test', key: 'k-' + id, ...extra });
const ids = (list) => list.map((x) => x.id);

console.log('== 归一化 ==');
t('补齐 concurrency（缺省 1，越界收敛）与 profile', () => {
  const [a] = W.normalizeWorkers([w('a')]);
  assert.equal(a.concurrency, 1);
  assert.deepEqual(a.profile, { id: '', values: {} });
  const [b] = W.normalizeWorkers([w('b', { concurrency: 4, profile: { id: 'openai', values: { reasoning_effort: 'high' } } })]);
  assert.equal(b.concurrency, 4);
  assert.equal(b.profile.id, 'openai');
  assert.equal(b.profile.values.reasoning_effort, 'high');
  const [c] = W.normalizeWorkers([w('c', { concurrency: 0 })]);
  assert.equal(c.concurrency, 1);
  const [d] = W.normalizeWorkers([w('d', { concurrency: 9999 })]);
  assert.equal(d.concurrency, 100);
});
t('无端点的条目被剔除，缺 id 按下标补', () => {
  assert.equal(W.normalizeWorkers([{ id: 'x', endpoint: '' }, w('y')]).length, 1);
  assert.equal(W.normalizeWorkers([{ endpoint: 'https://e.test' }])[0].id, 'w0');
});
t('未知字段被裁掉（role/off 不混进 worker 本体）', () => {
  const [a] = W.normalizeWorkers([{ ...w('a'), role: 'agent', off: true, 乱填: 1 }]);
  assert.equal(a.role, undefined);
  assert.equal(a.off, undefined);
  assert.equal(a.乱填, undefined);
});

console.log('== 停用与视图 ==');
t('poolView 给每个 worker 补 off，缺省启用', () => {
  const v = W.poolView([w('a'), w('b')], { b: true });
  assert.deepEqual(v.map((x) => [x.id, x.off]), [['a', false], ['b', true]]);
});
t('停用表里的孤儿 id 不产生条目', () => {
  const v = W.poolView([w('a')], { a: false, 幽灵: true });
  assert.equal(v.length, 1);
  assert.equal(Object.keys(v[0]).includes('幽灵'), false);
});
t('poolEnabled 只保留启用项，并带 profile/concurrency', () => {
  const list = W.poolEnabled(
    [w('a', { profile: { id: 'anthropic' }, concurrency: 3 }), w('b')],
    { b: true },
  );
  assert.deepEqual(ids(list), ['a']);
  assert.equal(list[0].profile.id, 'anthropic');
  assert.equal(list[0].concurrency, 3);
  assert.equal('off' in list[0], false);
});
t('poolSummary 统计总数/启用/停用', () => {
  assert.deepEqual(W.poolSummary([w('a'), w('b'), w('c')], { b: true }), { total: 3, enabled: 2, off: 1 });
});

console.log('== 选择解析 ==');
t('resolveWorkerId：按候选顺序取第一个启用项', () => {
  const workers = [w('a'), w('b'), w('c')];
  assert.equal(W.resolveWorkerId(workers, {}, 'b', 'a'), 'b');
  assert.equal(W.resolveWorkerId(workers, {}, 'missing', 'c'), 'c');
});
t('resolveWorkerId：候选被停用则跳过', () => {
  assert.equal(W.resolveWorkerId([w('a'), w('b')], { a: true }, 'a', 'b'), 'b');
});
t('resolveWorkerId：都不命中/空选择 → 第一个启用项', () => {
  assert.equal(W.resolveWorkerId([w('a'), w('b')], { a: true }, '', 'missing'), 'b');
});
t('resolveWorkerId：全停用/空池 → 空串', () => {
  assert.equal(W.resolveWorkerId([w('a')], { a: true }, 'a'), '');
  assert.equal(W.resolveWorkerId([], {}, 'a'), '');
});
t('resolveSelections：翻译/Agent 各自保选择，工作区空 = 跟随翻译', () => {
  const sel = W.resolveSelections({
    workers: [w('a'), w('b')], off: {},
    llm: { workerId: 'a' }, agentLlm: { workerId: 'b' }, workspace: {},
  });
  assert.deepEqual(sel, { translate: 'a', agent: 'b', workspace: 'a', workspaceOverride: '' });
});
t('resolveSelections：工作区覆盖生效', () => {
  const sel = W.resolveSelections({
    workers: [w('a'), w('b')], off: {},
    llm: { workerId: 'a' }, agentLlm: { workerId: 'b' }, workspace: { workerId: 'b' },
  });
  assert.equal(sel.workspace, 'b');
  assert.equal(sel.workspaceOverride, 'b');
});
t('resolveSelections：选择缺失/停用 → 第一个启用端点；工作区失效 → 跟随翻译', () => {
  const sel = W.resolveSelections({
    workers: [w('a'), w('b')], off: { a: true },
    llm: { workerId: 'a' }, agentLlm: {}, workspace: { workerId: 'a' },
  });
  assert.equal(sel.translate, 'b');
  assert.equal(sel.agent, 'b');
  assert.equal(sel.workspace, 'b');
  assert.equal(sel.workspaceOverride, '');
});
t('resolveSelections：空池全部为空', () => {
  assert.deepEqual(
    W.resolveSelections({ workers: [], off: {}, llm: {}, agentLlm: {}, workspace: { workerId: 'x' } }),
    { translate: '', agent: '', workspace: '', workspaceOverride: '' },
  );
});

console.log('== 一次性迁移 ==');
t('助手池为空（跟随模式）→ 端点原样保留', () => {
  const r = W.migratePool({ workers: [w('a'), w('b')], agentWorkers: [] });
  assert.deepEqual(ids(r.workers), ['a', 'b']);
  assert.deepEqual(r.off, {});
  assert.equal('roles' in r, false);
});
t('助手池独有的 id 追加进池', () => {
  const r = W.migratePool({ workers: [w('a')], agentWorkers: [w('a'), w('z')] });
  assert.deepEqual(ids(r.workers), ['a', 'z']);
  assert.deepEqual(r.off, {});
});
t('迁移保留原字段并补齐新字段', () => {
  const r = W.migratePool({ workers: [{ ...w('a'), key: 'sk-real', model: 'gpt-5' }], agentWorkers: [] });
  assert.equal(r.workers[0].key, 'sk-real');
  assert.equal(r.workers[0].model, 'gpt-5');
  assert.equal(r.workers[0].concurrency, 1);
  assert.deepEqual(r.workers[0].profile, { id: '', values: {} });
});
t('空配置迁移不炸', () => {
  const r = W.migratePool({});
  assert.deepEqual(r.workers, []);
  assert.deepEqual(r.off, {});
});

console.log('== /auth 合并（站点清单为准） ==');
t('按 id 沿用 off，新 id 默认启用', () => {
  const r = W.mergeAuthWorkers({
    incoming: [w('a'), w('b'), w('c')],
    existing: [w('a'), w('b')],
    off: { b: true },
  });
  assert.deepEqual(r.off, { b: true });
  assert.equal('roles' in r, false);
});
t('profile/concurrency 跟随站点推送覆盖', () => {
  const r = W.mergeAuthWorkers({
    incoming: [w('a', { profile: { id: 'anthropic' }, concurrency: 8 })],
    existing: [w('a', { profile: { id: 'deepseek' }, concurrency: 2 })],
    off: {},
  });
  assert.equal(r.workers[0].profile.id, 'anthropic');
  assert.equal(r.workers[0].concurrency, 8);
});
t('key 由站点带来，不做掩码继承', () => {
  const r = W.mergeAuthWorkers({ incoming: [w('a', { key: 'sk-new' })], existing: [w('a', { key: 'sk-old' })], off: {} });
  assert.equal(r.workers[0].key, 'sk-new');
});
t('/auth：同 id 默认档按 key 合并，保留本地思考设置', () => {
  const r = W.mergeAuthWorkers({
    incoming: [w('a', { profile: { id: '', values: {} } })],
    existing: [w('a', { profile: { id: '', values: { thinking_format: 'zai', reasoning_effort: 'high' } } })],
    off: {},
  });
  assert.deepEqual(r.workers[0].profile.values, { thinking_format: 'zai', reasoning_effort: 'high' });
});
t('/auth：站点显式 __default__ 仍能覆盖本地值', () => {
  const r = W.mergeAuthWorkers({
    incoming: [w('a', { profile: { id: '', values: { reasoning_effort: '__default__' } } })],
    existing: [w('a', { profile: { id: '', values: { thinking_format: 'zai', reasoning_effort: 'high' } } })],
    off: {},
  });
  assert.deepEqual(r.workers[0].profile.values, { thinking_format: 'zai', reasoning_effort: '__default__' });
});

console.log('== 设置页保存合并 ==');
t('留空/掩码 key 按 id 沿用明文', () => {
  const r = W.mergeSavedWorkers({
    incoming: [{ ...w('a'), key: '' }, { ...w('b'), key: 'sk…xy' }],
    existing: [w('a', { key: 'sk-real-a' }), w('b', { key: 'sk-real-b' })],
  });
  assert.equal(r.workers[0].key, 'sk-real-a');
  assert.equal(r.workers[1].key, 'sk-real-b');
});
t('新 key 覆盖旧值', () => {
  const r = W.mergeSavedWorkers({ incoming: [w('a', { key: 'sk-new' })], existing: [w('a', { key: 'sk-old' })] });
  assert.equal(r.workers[0].key, 'sk-new');
});
t('整池保存：workerOff 以请求为准，false 能清掉旧停用状态', () => {
  const r = W.mergeSavedWorkers({
    incoming: [w('a'), w('b')],
    existing: [w('a'), w('b')],
    off: { a: true, b: true },
    workerOff: { a: false, b: true },
  });
  assert.deepEqual(r.off, { b: true });
});
t('请求不带 workerOff 时沿用旧停用表', () => {
  const r = W.mergeSavedWorkers({ incoming: [w('a'), w('b')], existing: [], off: { b: true } });
  assert.deepEqual(r.off, { b: true });
});
t('被删掉的 worker 从停用表里一并消失', () => {
  const r = W.mergeSavedWorkers({ incoming: [w('a')], existing: [w('a'), w('gone')], off: { gone: true } });
  assert.deepEqual(r.off, {});
});
t('保存保 concurrency/profile', () => {
  const r = W.mergeSavedWorkers({
    incoming: [w('a', { profile: { id: 'gemini', values: { reasoning_effort: 'high' } }, concurrency: 5 })],
  });
  assert.equal(r.workers[0].concurrency, 5);
  assert.equal(r.workers[0].profile.id, 'gemini');
});
t('保存默认档（profile.id 为空串）不丢思考字段', () => {
  const r = W.mergeSavedWorkers({
    incoming: [w('a', { key: '', profile: { id: '', values: { thinking_format: 'qwen', reasoning_effort: 'high' } } })],
    existing: [w('a', { key: 'sk-old', profile: { id: '', values: {} } })],
  });
  assert.equal(r.workers[0].key, 'sk-old');
  assert.deepEqual(r.workers[0].profile.values, { thinking_format: 'qwen', reasoning_effort: 'high' });
});
t('保存请求没带 profile 时沿用旧值', () => {
  const r = W.mergeSavedWorkers({
    incoming: [{ id: 'a', model: 'm-a', endpoint: 'https://e.test', key: '' }],
    existing: [w('a', { key: 'sk-old', profile: { id: '', values: { reasoning_effort: 'low' } } })],
  });
  assert.deepEqual(r.workers[0].profile.values, { reasoning_effort: 'low' });
});

console.log('== findWorker（工作区测试用，含停用条目） ==');
t('按 id 找得到，返回归一化形状', () => {
  const found = W.findWorker([w('a'), w('b', { profile: { id: 'anthropic' } })], 'b');
  assert.equal(found.id, 'b');
  assert.equal(found.profile.id, 'anthropic');
});
t('找不到返回 null', () => assert.equal(W.findWorker([w('a')], 'zzz'), null));

t('resolveSelections：__pool__ 在池非空时保留，空池时清空', () => {
  const s1 = W.resolveSelections({ workers: [w('a'), w('b')], off: {}, llm: { workerId: 'a' }, workspace: { workerId: W.POOL_WORKER_ID } });
  assert.equal(s1.workspaceOverride, W.POOL_WORKER_ID);
  assert.equal(s1.workspace, W.POOL_WORKER_ID);
  const s2 = W.resolveSelections({ workers: [], off: {}, llm: {}, workspace: { workerId: W.POOL_WORKER_ID } });
  assert.equal(s2.workspaceOverride, '');
  assert.equal(s2.workspace, '');
});

t('mergeSavedWorkers：copyKeyFrom 与 useMagpieKey 在 key 为空/掩码时继承且不落库临时字段', () => {
  const r = W.mergeSavedWorkers({
    incoming: [
      { id: 'orig', model: 'm1', endpoint: 'https://e.test/v1', key: '' },
      { id: 'orig (2)', model: 'm1', endpoint: 'https://e.test/v1', key: '', copyKeyFrom: 'orig' },
      { id: 'magpie/gpt-5', model: 'gpt-5', endpoint: 'http://127.0.0.1:3425/v1', key: '', useMagpieKey: true },
      { id: 'magpie/custom', model: 'm2', endpoint: 'http://127.0.0.1:3425/v1', key: 'explicit-k', useMagpieKey: true },
    ],
    existing: [w('orig', { key: 'sk-secret-orig' })],
    magpieKey: 'magpie-secret',
  });
  assert.equal(r.workers[0].key, 'sk-secret-orig');
  assert.equal(r.workers[1].key, 'sk-secret-orig');
  assert.equal('copyKeyFrom' in r.workers[1], false, '临时字段 copyKeyFrom 不入库');
  assert.equal(r.workers[2].key, 'magpie-secret');
  assert.equal('useMagpieKey' in r.workers[2], false, '临时字段 useMagpieKey 不入库');
  assert.equal(r.workers[3].key, 'explicit-k', '显式 key 优先');
});

console.log('== 多行 API Key / 扩展设置 / ACP / OAuth / 内置预设 ==');
const { buildRequest } = await import('./llm-protocol.mjs');
t('官方 OpenAI 预设新增、重载、重置均生成可用的 mini 请求', () => {
  const preset = W.BUILTIN_PRESETS.find(w => w.presetId === 'preset-openai');
  const saved = W.mergeSavedWorkers({ incoming: [preset] }).workers[0];
  for (const worker of [preset, W.normalizeWorker(JSON.parse(JSON.stringify(saved))), W.resetWorkerToPreset(saved)]) {
    const { body } = buildRequest({ worker });
    assert.equal(body.reasoning_effort, 'minimal');
    assert.ok(!('temperature' in body || 'top_p' in body));
  }
});
t('Google 数值预算重载保留 0 和动态，OAuth 不继承 Key', () => {
  const google = W.BUILTIN_PRESETS.find(w => w.presetId === 'preset-google');
  for (const thinking_budget of [0,-1,2048]) {
    const w = W.normalizeWorker({ ...google, profile: { id: 'google-native', values: { thinking_budget } } });
    assert.equal(buildRequest({ worker: w }).body.generationConfig.thinkingConfig.thinkingBudget, thinking_budget);
  }
  const oauth = W.BUILTIN_PRESETS.find(w => w.presetId === 'preset-chatgpt');
  assert.equal(W.mergeSavedWorkers({ existing: [{ ...oauth, authType: 'api_key', key: 'fake' }], incoming: [oauth] }).workers[0].key, '');
});
t('parseApiKeys 与 maskApiKeyValue：支持多行分割并遮蔽每行明文', () => {
  assert.deepEqual(W.parseApiKeys('  sk-aaa111222 \r\n\n sk-bbb333444 '), ['sk-aaa111222', 'sk-bbb333444']);
  const masked = W.maskApiKeyValue('sk-aaa111222\nsk-bbb333444');
  assert.equal(masked.split('\n').length, 2);
  assert.equal(masked.includes('111222'), false);
  assert.equal(masked.includes('333444'), false);
  assert.equal(W.maskApiKeyValue('short'), 'sh…');
});

t('阈值/生成/请求/Agent 归一化：边界钳制且 maxOutputTokens < contextWindow', () => {
  assert.deepEqual(
    W.normalizeThreshold({ inputTokenLimit: -5, outputTokenLimit: 4096.8, concurrencyLimit: '3', rpmLimit: 'bad' }),
    { inputTokenLimit: 0, outputTokenLimit: 4096, concurrencyLimit: 3, rpmLimit: 0 },
  );
  assert.deepEqual(
    W.normalizeGeneration({ temperature: 5, temperatureEnable: true, topP: -1, topPEnable: false }),
    { temperature: 2, temperatureEnable: true, topP: 0, topPEnable: false },
  );
  assert.equal(W.normalizeRequestCfg({ speedLevel: 'fast' }).speedLevel, 'FAST');
  assert.equal(W.normalizeRequestCfg({ speedLevel: 'NOPE' }).speedLevel, 'DEFAULT');
  assert.deepEqual(W.normalizeAgentCfg({ contextWindow: 8192, maxOutputTokens: 10000 }), {
    contextWindow: 8192,
    maxOutputTokens: 8191,
  });
});

t('antigravity-acp 允许空端点；oauth 空端点回落到 https://api.openai.com/v1', () => {
  const [acp, oa] = W.normalizeWorkers([
    { id: 'acp1', model: 'gemini-2.5-pro', endpoint: '', profile: { id: 'antigravity-acp' } },
    { id: 'oa1', model: 'gpt-5.4', endpoint: '', authType: 'oauth', profile: { id: 'openai-responses' } },
  ]);
  assert.equal(acp.endpoint, '');
  assert.equal(acp.profile.id, 'antigravity-acp');
  assert.equal(oa.authType, 'oauth');
  assert.equal(oa.endpoint, 'https://api.openai.com/v1');
});

t('BUILTIN_PRESETS 含 11 项且 resetWorkerToPreset 保留 id 与手填 Key（OAuth/免密预设清空或还原 Key）', () => {
  assert.equal(W.BUILTIN_PRESETS.length, 11);
  const ds = W.resetWorkerToPreset({
    id: '我的 DeepSeek',
    model: 'wrong-model',
    endpoint: 'https://wrong.test',
    key: 'sk-my-secret',
    presetId: 'preset-deepseek',
    threshold: { rpmLimit: 99 },
  });
  assert.equal(ds.id, '我的 DeepSeek');
  assert.equal(ds.model, 'deepseek-chat');
  assert.equal(ds.endpoint, 'https://api.deepseek.com');
  assert.equal(ds.key, 'sk-my-secret');
  assert.equal(ds.threshold.rpmLimit, 0);

  const oa = W.resetWorkerToPreset({ id: 'ChatGPT', key: 'stale', presetId: 'preset-chatgpt' });
  assert.equal(oa.key, '');
  assert.equal(oa.authType, 'oauth');

  const sak = W.resetWorkerToPreset({ id: 'Sakura', key: 'custom', presetId: 'preset-sakura' });
  assert.equal(sak.key, 'no_key_required');
  assert.equal(sak.threshold.outputTokenLimit, 768);
});

t('mergeAuthWorkers 与 mergeSavedWorkers 保留扩展设置（threshold/generation/request/agent/presetId/authType）', () => {
  const existing = [w('a', {
    authType: 'oauth',
    presetId: 'preset-chatgpt',
    threshold: { rpmLimit: 12 },
    generation: { temperature: 0.3, temperatureEnable: true },
    request: { speedLevel: 'FAST' },
    agent: { contextWindow: 64000, maxOutputTokens: 4096 },
  })];
  const authRes = W.mergeAuthWorkers({ incoming: [w('a', { concurrency: 4 })], existing, off: {} });
  assert.equal(authRes.workers[0].authType, 'oauth');
  assert.equal(authRes.workers[0].threshold.rpmLimit, 12);
  assert.equal(authRes.workers[0].agent.contextWindow, 64000);

  const saveRes = W.mergeSavedWorkers({ incoming: [{ id: 'a', model: 'm-a', endpoint: 'https://e.test', key: '' }], existing });
  assert.equal(saveRes.workers[0].presetId, 'preset-chatgpt');
  assert.equal(saveRes.workers[0].request.speedLevel, 'FAST');
  assert.equal(saveRes.workers[0].agent.maxOutputTokens, 4096);
});

console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
