// daemon/protocol-test.mjs —— 三协议请求/响应层（端点归一化/请求头/请求体/响应解析/profile 参数）
// 跑法：node daemon/protocol-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const P = await import(pathToFileURL(path.join(here, 'llm-protocol.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); }
};

const W = (extra) => ({ id: 'w1', model: 'gpt-x', endpoint: 'https://api.example.test', key: 'sk-test', ...extra });
// 与 daemon/agent-tools.mjs 的 toolSchemas() 同形：OpenAI 嵌套 function
const SCHEMA = (name) => ({ type: 'function', function: { name, description: 'd', parameters: { type: 'object', properties: {} } } });
const MSGS = [
  { role: 'system', content: '你是一个翻译者' },
  { role: 'user', content: '#1:原文' },
];

console.log('== 端点归一化 ==');
t('openai：空路径补 /v1', () => {
  assert.equal(P.requestUrl('https://api.example.test', P.P_COMPLETIONS), 'https://api.example.test/v1/chat/completions');
  assert.equal(P.requestUrl('https://api.example.test/', P.P_COMPLETIONS), 'https://api.example.test/v1/chat/completions');
});
t('openai：带 /v1 与尾斜杠不重复', () => {
  assert.equal(P.requestUrl('https://api.example.test/v1', P.P_COMPLETIONS), 'https://api.example.test/v1/chat/completions');
  assert.equal(P.requestUrl('https://api.example.test/v1/', P.P_COMPLETIONS), 'https://api.example.test/v1/chat/completions');
});
t('openai：非空路径不补 /v1（上游反直觉点）', () => {
  assert.equal(P.requestUrl('https://gw.example.test/openai', P.P_COMPLETIONS), 'https://gw.example.test/openai/chat/completions');
});
t('openai：已带 chat/completions 不重复拼', () => {
  assert.equal(P.requestUrl('https://x.cn/v1/chat/completions', P.P_COMPLETIONS), 'https://x.cn/v1/chat/completions');
  assert.equal(P.requestUrl('https://x.cn/v1/chat/completions/', P.P_COMPLETIONS), 'https://x.cn/v1/chat/completions');
});
t('responses：同一 baseURL 换路径', () => {
  assert.equal(P.requestUrl('https://api.example.test', P.P_RESPONSES), 'https://api.example.test/v1/responses');
  assert.equal(P.requestUrl('https://api.example.test/v1/responses', P.P_RESPONSES), 'https://api.example.test/v1/responses');
  assert.equal(P.requestUrl('https://api.example.test/v1/chat/completions', P.P_RESPONSES), 'https://api.example.test/v1/responses');
});
t('anthropic：必须剥掉 /v1，否则会 /v1/v1/messages', () => {
  assert.equal(P.requestUrl('https://api.anthropic.com', P.P_ANTHROPIC), 'https://api.anthropic.com/v1/messages');
  assert.equal(P.requestUrl('https://api.anthropic.com/v1', P.P_ANTHROPIC), 'https://api.anthropic.com/v1/messages');
  assert.equal(P.requestUrl('https://api.anthropic.com/v1/messages', P.P_ANTHROPIC), 'https://api.anthropic.com/v1/messages');
  assert.equal(P.requestUrl('https://api.anthropic.com/messages/', P.P_ANTHROPIC), 'https://api.anthropic.com/v1/messages');
});
t('anthropic：网关子路径保留', () => {
  assert.equal(P.requestUrl('https://api.deepseek.com/anthropic', P.P_ANTHROPIC), 'https://api.deepseek.com/anthropic/v1/messages');
});
t('端点自带查询串时留在路径末尾（不保会拼成 base?query/chat/completions）', () => {
  assert.equal(P.requestUrl('http://127.0.0.1:8790/v1?toolcall=doing', P.P_COMPLETIONS), 'http://127.0.0.1:8790/v1/chat/completions?toolcall=doing');
  assert.equal(P.requestUrl('http://127.0.0.1:8790/v1?toolcall=doing', P.P_ANTHROPIC), 'http://127.0.0.1:8790/v1/messages?toolcall=doing');
});

console.log('== 请求头 ==');
t('openai 两协议：Bearer', () => {
  const h = P.headersFor(P.P_COMPLETIONS, 'sk-a');
  assert.equal(h.Authorization, 'Bearer sk-a');
  assert.equal(h['x-api-key'], undefined);
  const h2 = P.headersFor(P.P_RESPONSES, 'sk-a');
  assert.equal(h2.Authorization, 'Bearer sk-a');
});
t('anthropic：x-api-key + anthropic-version，无 Authorization', () => {
  const h = P.headersFor(P.P_ANTHROPIC, 'sk-b', 'https://api.anthropic.com');
  assert.equal(h['x-api-key'], 'sk-b');
  assert.equal(h['anthropic-version'], '2023-06-01');
  assert.equal(h.Authorization, undefined);
});
t('anthropic + openrouter.ai：换 Bearer 并摘掉专属头', () => {
  const h = P.headersFor(P.P_ANTHROPIC, 'sk-c', 'https://openrouter.ai/api/v1');
  assert.equal(h.Authorization, 'Bearer sk-c');
  assert.equal(h['x-api-key'], undefined);
  assert.equal(h['anthropic-version'], undefined);
});
t('anthropic + 其它 host 保持 x-api-key', () => {
  const h = P.headersFor(P.P_ANTHROPIC, 'sk-c', 'https://gw.example.test/anthropic');
  assert.equal(h['x-api-key'], 'sk-c');
  assert.equal(h.Authorization, undefined);
});
t('无 key 时用占位符（本地无鉴权端点）', () => {
  assert.equal(P.headersFor(P.P_COMPLETIONS, '').Authorization, 'Bearer no_key_required');
});
t('OpenCode Go：补 x-opencode-session + UA，会话 id 稳定', () => {
  const ep = 'https://opencode.ai/inference/go/openai/v1';
  const h = P.headersFor(P.P_COMPLETIONS, 'oc_sk_x', ep, 'sess-1');
  assert.equal(h['x-opencode-session'], 'sess-1');
  assert.match(h['User-Agent'], /^ntr-toolbox-daemon\//);
  assert.equal(h.Authorization, 'Bearer oc_sk_x');
  // buildRequest 未显式传 session 时按 worker 派生，两次调用必须一致
  const a = P.buildRequest({ worker: W({ endpoint: ep, model: 'beam-free', key: 'oc_sk_x' }), messages: MSGS });
  const b = P.buildRequest({ worker: W({ endpoint: ep, model: 'beam-free', key: 'oc_sk_x' }), messages: MSGS });
  assert.match(a.headers['x-opencode-session'], /^ntr-[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(a.headers['x-opencode-session'], b.headers['x-opencode-session']);
  // 普通端点不受影响（仍然不发 UA / session）
  const c = P.buildRequest({ worker: W({ endpoint: 'https://api.deepseek.com' }), messages: MSGS });
  assert.equal(c.headers['User-Agent'], undefined);
  assert.equal(c.headers['x-opencode-session'], undefined);
  // 端点串带前后空格仍要命中（否则漏加 session → 400 MissingSessionID）
  const s = P.buildRequest({ worker: W({ endpoint: '  https://opencode.ai/inference/go/openai/v1  ' }), messages: MSGS });
  assert.match(s.headers['x-opencode-session'], /^ntr-/);
  assert.match(s.headers['User-Agent'], /ntr-toolbox-daemon/);
  // 会话派生只有一处：直接传 worker 与显式 opencodeSessionId(worker) 必须逐字一致
  const wk = W({ id: 'wk1', endpoint: ep, model: 'beam-free', key: 'oc_sk_x' });
  const viaWorker = P.headersFor(P.P_COMPLETIONS, wk.key, wk.endpoint, wk);
  assert.equal(viaWorker['x-opencode-session'], P.opencodeSessionId(wk));
  // 缺 session 时不许「按 key 猜一个」（会与 buildRequest 派生的 id 不同 → 会话被拆散）
  assert.throws(() => P.headersFor(P.P_COMPLETIONS, 'oc_sk_x', ep), /必须提供 sessionId/);
  assert.throws(() => P.headersFor(P.P_COMPLETIONS, 'oc_sk_x', ep, ''), /必须提供 sessionId/, '空串等同于缺失');
  assert.throws(() => P.headersFor(P.P_COMPLETIONS, 'oc_sk_x', ep, '   '), /必须提供 sessionId/, '纯空白等同于缺失');
  // 传对象时按 worker 派生；不同 worker 必须分桶，同 worker 必须稳定
  const w2 = W({ id: 'wk2', endpoint: ep, model: 'beam-free', key: 'oc_sk_x' });
  assert.notEqual(P.headersFor(P.P_COMPLETIONS, w2.key, w2.endpoint, w2)['x-opencode-session'],
    P.headersFor(P.P_COMPLETIONS, wk.key, wk.endpoint, wk)['x-opencode-session'], '不同 worker 走不同 session');
  // 非 OpenCode 端点即使没 session 也不该抛（普通端点不依赖它）
  assert.equal(P.headersFor(P.P_COMPLETIONS, 'sk-a', 'https://api.example.test')['x-opencode-session'], undefined);
});

console.log('== 请求体：openai-completions ==');
t('system 留在 messages[0]', () => {
  const r = P.buildRequest({ worker: W(), messages: MSGS });
  assert.equal(r.protocol, P.P_COMPLETIONS);
  assert.equal(r.body.messages[0].role, 'system');
  assert.equal(r.body.messages[1].content, '#1:原文');
  assert.equal(r.body.system, undefined);
});
t('默认温度与不设上限', () => {
  const r = P.buildRequest({ worker: W(), messages: MSGS });
  assert.equal(r.body.temperature, 0.3);
  assert.equal(r.body.max_tokens, undefined);
  assert.equal(r.body.max_completion_tokens, undefined);
});
t('o 系列 / api.openai.com 用 max_completion_tokens', () => {
  const a = P.buildRequest({ worker: W({ model: 'o3-mini' }), messages: MSGS, maxTokens: 4096 });
  assert.equal(a.body.max_completion_tokens, 4096);
  assert.equal(a.body.max_tokens, undefined);
  const b = P.buildRequest({ worker: W({ endpoint: 'https://api.openai.com/v1' }), messages: MSGS, maxTokens: 4096 });
  assert.equal(b.body.max_completion_tokens, 4096);
});
t('工具用嵌套 function 形状', () => {
  const r = P.buildRequest({ worker: W(), messages: MSGS, tools: [SCHEMA('f')] });
  assert.equal(r.body.tools[0].type, 'function');
  assert.equal(r.body.tools[0].function.name, 'f');
});
t('tool_calls 往返：assistant 带 calls + tool 结果', () => {
  const hist = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'f', argsRaw: '{"a":1}' }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ];
  const m = P.buildRequest({ worker: W(), messages: hist }).body.messages;
  assert.equal(m[2].content, null);
  assert.equal(m[2].tool_calls[0].id, 'call_1');
  assert.equal(m[2].tool_calls[0].function.name, 'f');
  assert.equal(m[2].tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(m[3].role, 'tool');
  assert.equal(m[3].tool_call_id, 'call_1');
});
t('兼容 OpenAI 线上 tool_calls 形状：回放不丢工具名/参数', () => {
  const hist = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'lookup', arguments: '{"q":"hero"}' } }] },
    { role: 'tool', tool_call_id: 'call_2', content: 'ok' },
  ];
  const m = P.buildRequest({ worker: W(), messages: hist }).body.messages;
  assert.equal(m[0].tool_calls[0].function.name, 'lookup');
  assert.equal(m[0].tool_calls[0].function.arguments, '{"q":"hero"}');
});
t('qwen3 关思考追加 /no_think', () => {
  const r = P.buildRequest({ worker: W({ model: 'qwen3-max' }), messages: [{ role: 'user', content: 'x' }], thinking: false });
  assert.ok(String(r.body.messages[0].content).includes('/no_think'));
  const r2 = P.buildRequest({ worker: W({ model: 'qwen3-max' }), messages: [{ role: 'user', content: 'x' }], thinking: true });
  assert.ok(!String(r2.body.messages[0].content).includes('/no_think'));
});

console.log('== 请求体：openai-responses ==');
t('用 input 而非 messages，user 包 input_text', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'openai-responses' } }), messages: MSGS });
  assert.equal(r.protocol, P.P_RESPONSES);
  assert.equal(r.body.messages, undefined);
  assert.equal(r.body.input[0].role, 'system');
  assert.equal(r.body.input[0].content, '你是一个翻译者');
  assert.equal(r.body.input[1].content[0].type, 'input_text');
  assert.equal(r.body.input[1].content[0].text, '#1:原文');
});
t('恒带 store:false，上限字段名 max_output_tokens 且下限 16', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'openai-responses' } }), messages: MSGS, maxTokens: 4 });
  assert.equal(r.body.store, false);
  assert.equal(r.body.max_output_tokens, 16);
  assert.equal(r.body.max_tokens, undefined);
});
t('工具是扁平形状（无 function 嵌套）', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'openai-responses' } }), messages: MSGS, tools: [SCHEMA('f')] });
  assert.equal(r.body.tools[0].type, 'function');
  assert.equal(r.body.tools[0].name, 'f');
  assert.equal(r.body.tools[0].function, undefined);
});
t('function_call 与 function_call_output 用 call_id 关联', () => {
  const hist = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'f', argsRaw: '{"a":1}' }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ];
  const inp = P.buildRequest({ worker: W({ profile: { id: 'openai-responses' } }), messages: hist }).body.input;
  const fc = inp.find((x) => x.type === 'function_call');
  assert.equal(fc.call_id, 'call_1');
  assert.equal(fc.name, 'f');
  const out = inp.find((x) => x.type === 'function_call_output');
  assert.equal(out.call_id, 'call_1');
  assert.equal(out.output, 'ok');
  assert.equal(out.role, undefined);
});

console.log('== 请求体：anthropic-messages ==');
t('system 提到顶层，messages 里不再有 system', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: MSGS });
  assert.equal(r.protocol, P.P_ANTHROPIC);
  assert.equal(r.body.system[0].type, 'text');
  assert.equal(r.body.system[0].text, '你是一个翻译者');
  assert.equal(r.body.messages.length, 1);
  assert.equal(r.body.messages[0].role, 'user');
  assert.equal(r.body.messages[0].content, '#1:原文');
});
t('max_tokens 必填（无上限时用 16384）', () => {
  const a = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: MSGS });
  assert.equal(a.body.max_tokens, 16384);
  const b = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: MSGS, maxTokens: 2048 });
  assert.equal(b.body.max_tokens, 2048);
});
t('工具无 type 字段，参数容器叫 input_schema', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: MSGS, tools: [SCHEMA('f')] });
  assert.equal(r.body.tools[0].type, undefined);
  assert.equal(r.body.tools[0].name, 'f');
  assert.deepEqual(r.body.tools[0].input_schema, { type: 'object', properties: {} });
});
t('tool_use（assistant）与 tool_result（user）往返', () => {
  const hist = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'toolu_1', name: 'f', argsRaw: '{"a":1}' }] },
    { role: 'tool', tool_call_id: 'toolu_1', content: 'ok' },
  ];
  const m = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: hist }).body.messages;
  assert.equal(m[1].role, 'assistant');
  assert.equal(m[1].content[0].type, 'tool_use');
  assert.equal(m[1].content[0].id, 'toolu_1');
  assert.deepEqual(m[1].content[0].input, { a: 1 });
  assert.equal(m[2].role, 'user');
  assert.equal(m[2].content[0].type, 'tool_result');
  assert.equal(m[2].content[0].tool_use_id, 'toolu_1');
});
t('同角色连续消息合并（Anthropic 要求交替）', () => {
  const m = P.buildRequest({ worker: W({ profile: { id: 'anthropic' } }), messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }] }).body.messages;
  assert.equal(m.length, 2);
  assert.equal(m[0].content[0].text, 'a');
  assert.equal(m[0].content[1].text, 'b');
});

console.log('== profile 参数注入 ==');
t('__default__ / 空值一律不发', () => {
  assert.deepEqual(P.profileParams({ id: 'openai', values: { reasoning_effort: '__default__' } }), {});
  assert.deepEqual(P.profileParams({ id: 'openai', values: {} }), {});
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: '__default__' } }), {});
  assert.deepEqual(P.profileParams({ id: '', values: {} }), {});
});
t('默认档：显式 effort 走兼容层（无端点/模型时兜底 openai）', () => {
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: 'high' } }), { reasoning_effort: 'high' });
});
t('openai → reasoning_effort', () => {
  assert.deepEqual(P.profileParams({ id: 'openai', values: { reasoning_effort: 'high' } }), { reasoning_effort: 'high' });
});
t('deepseek：none = 关闭思考', () => {
  assert.deepEqual(P.profileParams({ id: 'deepseek', values: { reasoning_effort: 'none' } }), { thinking: { type: 'disabled' } });
  assert.deepEqual(P.profileParams({ id: 'deepseek', values: { reasoning_effort: 'low' } }), { thinking: { type: 'enabled' }, reasoning_effort: 'low' });
});
t('gemini：原样透传', () => {
  assert.deepEqual(P.profileParams({ id: 'gemini', values: { reasoning_effort: 'medium' } }), { reasoning_effort: 'medium' });
});
t('openai-responses → reasoning.effort', () => {
  assert.deepEqual(P.profileParams({ id: 'openai-responses', values: { reasoning_effort: 'high' } }), { reasoning: { effort: 'high' } });
});
t('anthropic → thinking adaptive + output_config.effort', () => {
  assert.deepEqual(P.profileParams({ id: 'anthropic', values: { reasoning_effort: 'high' } }), { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
});
t('注入到请求体顶层（顶层浅覆盖）', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'openai-responses', values: { reasoning_effort: 'high' } } }), messages: MSGS });
  assert.deepEqual(r.body.reasoning, { effort: 'high' });
});
t('anthropic 开思考时不发 temperature', () => {
  const r = P.buildRequest({ worker: W({ profile: { id: 'anthropic', values: { reasoning_effort: 'high' } } }), messages: MSGS, temperature: 0.3 });
  assert.equal(r.body.temperature, undefined);
  assert.deepEqual(r.body.thinking, { type: 'adaptive' });
});
t('normalizeProfile 丢弃非法选项值与未知 profile id', () => {
  assert.deepEqual(P.normalizeProfile({ id: 'openai', values: { reasoning_effort: '乱填' } }), { id: 'openai', values: {} });
  assert.equal(P.normalizeProfile({ id: '不存在' }).id, '');
  assert.deepEqual(P.normalizeProfile(undefined), { id: '', values: {} });
});
t('默认端点：gemini / anthropic 有特例，其余 DeepSeek', () => {
  assert.equal(P.defaultEndpoint('gemini'), 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(P.defaultEndpoint('anthropic'), 'https://api.deepseek.com/anthropic');
  assert.equal(P.defaultEndpoint('deepseek'), 'https://api.deepseek.com');
  assert.equal(P.defaultEndpoint('openai-responses'), 'https://api.deepseek.com');
  assert.equal(P.defaultEndpoint(''), 'https://api.deepseek.com');
});
t('默认档声明 thinking_format / reasoning_effort 两个字段', () => {
  const def = P.PROFILES.find((p) => p.id === '');
  assert.deepEqual(def.fields.map((f) => f.key), ['thinking_format', 'reasoning_effort']);
  assert.ok(def.fields[0].options.some((o) => o.value === 'auto'));
  assert.ok(def.fields[0].options.some((o) => o.value === 'qwen-chat-template'));
});
t('normalizeProfile 保留默认档思考字段 / 丢弃非法格式', () => {
  assert.deepEqual(P.normalizeProfile({ id: '', values: { thinking_format: 'zai', reasoning_effort: 'high' } }), { id: '', values: { thinking_format: 'zai', reasoning_effort: 'high' } });
  assert.deepEqual(P.normalizeProfile({ id: '', values: { thinking_format: '乱填', reasoning_effort: '乱填' } }), { id: '', values: {} });
});

console.log('== 思考参数格式 ==');
t('thinkingParams：空/默认不发，none = 显式关闭', () => {
  assert.deepEqual(P.thinkingParams('openai', ''), {});
  assert.deepEqual(P.thinkingParams('openai', P.DEFAULT_FIELD_VALUE), {});
  assert.deepEqual(P.thinkingParams('openai', 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(P.thinkingParams('openai', 'none'), { reasoning_effort: 'none' });
  assert.deepEqual(P.thinkingParams('none', 'high'), {});
});
t('deepseek：thinking 开关 + 强度收敛', () => {
  assert.deepEqual(P.thinkingParams('deepseek', 'none'), { thinking: { type: 'disabled' } });
  assert.deepEqual(P.thinkingParams('deepseek', 'low'), { thinking: { type: 'enabled' }, reasoning_effort: 'low' });
  assert.deepEqual(P.thinkingParams('deepseek', 'medium'), { thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  assert.deepEqual(P.thinkingParams('deepseek', 'xhigh'), { thinking: { type: 'enabled' }, reasoning_effort: 'max' });
});
t('zai：低强度只开思考，不透传非法 effort', () => {
  assert.deepEqual(P.thinkingParams('zai', 'none'), { thinking: { type: 'disabled' } });
  assert.deepEqual(P.thinkingParams('zai', 'low'), { thinking: { type: 'enabled', clear_thinking: false } });
  assert.deepEqual(P.thinkingParams('zai', 'high'), { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'high' });
  assert.deepEqual(P.thinkingParams('zai', 'xhigh'), { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'max' });
});
t('qwen / qwen-chat-template：布尔开关', () => {
  assert.deepEqual(P.thinkingParams('qwen', 'high'), { enable_thinking: true });
  assert.deepEqual(P.thinkingParams('qwen', 'none'), { enable_thinking: false });
  assert.deepEqual(P.thinkingParams('qwen-chat-template', 'high'), { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } });
  assert.deepEqual(P.thinkingParams('qwen-chat-template', 'none'), { chat_template_kwargs: { enable_thinking: false, preserve_thinking: true } });
});
t('openrouter / together / doubao / gemini', () => {
  assert.deepEqual(P.thinkingParams('openrouter', 'high'), { reasoning: { effort: 'high' } });
  assert.deepEqual(P.thinkingParams('openrouter', 'xhigh'), { reasoning: { effort: 'high' } });
  assert.deepEqual(P.thinkingParams('openrouter', 'none'), { reasoning: { effort: 'none' } });
  assert.deepEqual(P.thinkingParams('together', 'high'), { reasoning: { enabled: true } });
  assert.deepEqual(P.thinkingParams('together', 'none'), { reasoning: { enabled: false } });
  assert.deepEqual(P.thinkingParams('doubao', 'none'), { reasoning_effort: 'minimal' });
  assert.deepEqual(P.thinkingParams('doubao', 'max'), { reasoning_effort: 'high' });
  assert.deepEqual(P.thinkingParams('gemini', 'minimal'), { reasoning_effort: 'low' });
  assert.deepEqual(P.thinkingParams('gemini', 'xhigh'), { reasoning_effort: 'high' });
});
t('detectThinkingFormat：端点优先', () => {
  const d = (endpoint, model = '') => P.detectThinkingFormat({ endpoint, model });
  assert.equal(d('https://api.deepseek.com'), 'deepseek');
  assert.equal(d('https://api.z.ai/api/paas/v4'), 'zai');
  assert.equal(d('https://open.bigmodel.cn/api/paas/v4'), 'zai');
  assert.equal(d('https://openrouter.ai/api/v1'), 'openrouter');
  assert.equal(d('https://api.together.ai/v1'), 'together');
  assert.equal(d('https://api.moonshot.ai/v1'), 'deepseek');
  assert.equal(d('https://api.xiaomimimo.com/v1'), 'deepseek');
  assert.equal(d('https://gw.example.test', 'deepseek-chat'), 'deepseek');
});
t('detectThinkingFormat：模型名兜底', () => {
  const d = (model, endpoint = 'https://gw.example.test/v1') => P.detectThinkingFormat({ endpoint, model });
  assert.equal(d('qwen3-235b'), 'qwen');
  assert.equal(d('glm-4.7'), 'zai');
  assert.equal(d('deepseek-r1'), 'deepseek');
  assert.equal(d('doubao-seed-1.6'), 'doubao');
  assert.equal(d('kimi-k2'), 'deepseek');
  assert.equal(d('gemini-2.5-pro'), 'gemini');
  assert.equal(d('grok-4'), 'openai');
  assert.equal(d('some-model'), 'openai');
});
t('显式 thinking_format 覆盖端点/模型识别', () => {
  assert.equal(P.detectThinkingFormat({ endpoint: 'https://api.deepseek.com', thinkingFormat: 'qwen' }), 'qwen');
  assert.equal(P.detectThinkingFormat({ endpoint: 'https://openrouter.ai/api/v1', thinkingFormat: 'none' }), 'none');
  assert.equal(P.detectThinkingFormat({ endpoint: 'https://gw.example.test', thinkingFormat: '乱填' }), 'openai');
});
t('profileParams 默认档：端点/模型自动选格式', () => {
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: 'high' } }, { endpoint: 'https://api.deepseek.com', model: 'deepseek-chat' }), { thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: 'high' } }, { endpoint: 'https://gw.example.test', model: 'qwen3-235b' }), { enable_thinking: true });
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: 'none' } }, { endpoint: 'https://openrouter.ai/api/v1', model: 'x' }), { reasoning: { effort: 'none' } });
  assert.deepEqual(P.profileParams({ id: '', values: { reasoning_effort: 'high', thinking_format: 'zai' } }, { endpoint: 'https://gw.example.test', model: 'qwen3' }), { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'high' });
});
t('qwen3 /no_think 与显式强度互斥', () => {
  const qwen = W({ model: 'qwen3-235b', profile: { id: '', values: {} } });
  const plain = P.buildRequest({ worker: qwen, messages: [{ role: 'user', content: '译' }] });
  assert.ok(plain.body.messages[0].content.endsWith('/no_think'));

  const on = P.buildRequest({ worker: W({ model: 'qwen3-235b', profile: { id: '', values: { reasoning_effort: 'high' } } }), messages: [{ role: 'user', content: '译' }] });
  assert.equal(on.body.enable_thinking, true);
  assert.ok(!on.body.messages[0].content.includes('/no_think'));

  const off = P.buildRequest({ worker: W({ model: 'qwen3-235b', profile: { id: '', values: { reasoning_effort: 'none' } } }), messages: [{ role: 'user', content: '译' }] });
  assert.equal(off.body.enable_thinking, false);
  assert.ok(off.body.messages[0].content.includes('/no_think'));
});
t('gpt-5 用 max_completion_tokens', () => {
  const r = P.buildRequest({ worker: W({ model: 'gpt-5.1' }), messages: MSGS, maxTokens: 4096 });
  assert.equal(r.body.max_completion_tokens, 4096);
  assert.equal(r.body.max_tokens, undefined);
});

console.log('== 响应解析 ==');
t('completions：文本 + finish_reason + usage', () => {
  const r = P.parseResponse({
    choices: [{ finish_reason: 'stop', message: { content: '译文' } }],
    usage: { prompt_tokens: 11, completion_tokens: 22 },
  }, P.P_COMPLETIONS);
  assert.equal(r.content, '译文');
  assert.equal(r.finishReason, 'stop');
  assert.deepEqual(r.usage, { promptTokens: 11, completionTokens: 22 });
  assert.equal(r.truncated, false);
});
t('completions：reasoning_content + 剥 <think>', () => {
  const r = P.parseResponse({
    choices: [{ finish_reason: 'stop', message: { content: '<think>内联</think>正文', reasoning_content: '推理' } }],
  }, P.P_COMPLETIONS);
  assert.equal(r.content, '正文');
  assert.ok(r.reasoning.includes('推理'));
});
t('completions：tool_calls 归一', () => {
  const r = P.parseResponse({
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }] } }],
  }, P.P_COMPLETIONS);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].id, 'c1');
  assert.deepEqual(r.toolCalls[0].args, { a: 1 });
});
t('completions：length 记为截断', () => {
  const r = P.parseResponse({ choices: [{ finish_reason: 'length', message: { content: '半句' } }] }, P.P_COMPLETIONS);
  assert.equal(r.truncated, true);
});
t('各协议的结构化拒译标记不误标为截断', () => {
  const cases = [
    [P.P_COMPLETIONS, { choices: [{ finish_reason: 'length', message: { refusal: 'Refused' } }] }, 'refusal'],
    [P.P_RESPONSES, { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Refused' }] }] }, 'refusal'],
    [P.P_RESPONSES, { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }, 'content_filter'],
    [P.P_ANTHROPIC, { stop_reason: 'refusal' }, 'refusal'],
    [P.P_GOOGLE, { promptFeedback: { blockReason: 'SAFETY' } }, 'safety'],
  ];
  for (const [protocol, data, reason] of cases) {
    const r = P.parseResponse(data, protocol);
    assert.equal(r.finishReason, reason);
    assert.equal(r.truncated, false);
  }
  const r = P.parseResponsesSse('data: {"type":"response.refusal.delta","delta":"Refused"}\n\n');
  assert.equal(r.finishReason, 'refusal');
  assert.equal(r.truncated, false);
});
t('responses：output_text + reasoning + usage 字段名', () => {
  const r = P.parseResponse({
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '想' }] },
      { type: 'message', content: [{ type: 'output_text', text: '译文' }] },
    ],
    usage: { input_tokens: 5, output_tokens: 6 },
  }, P.P_RESPONSES);
  assert.equal(r.content, '译文');
  assert.equal(r.reasoning, '想');
  assert.deepEqual(r.usage, { promptTokens: 5, completionTokens: 6 });
  assert.equal(r.truncated, false);
});
t('responses：function_call 用 call_id 关联', () => {
  const r = P.parseResponse({ status: 'completed', output: [{ type: 'function_call', id: 'fc1', call_id: 'call_9', name: 'f', arguments: '{"b":2}' }] }, P.P_RESPONSES);
  assert.equal(r.toolCalls[0].id, 'call_9');
  assert.deepEqual(r.toolCalls[0].args, { b: 2 });
});
t('responses：incomplete + max_output_tokens 记为截断', () => {
  const r = P.parseResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }, P.P_RESPONSES);
  assert.equal(r.truncated, true);
  assert.equal(r.finishReason, 'length');
});
t('anthropic：text + thinking + usage', () => {
  const r = P.parseResponse({
    stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '思' }, { type: 'text', text: '译文' }],
    usage: { input_tokens: 7, output_tokens: 8 },
  }, P.P_ANTHROPIC);
  assert.equal(r.content, '译文');
  assert.equal(r.reasoning, '思');
  assert.deepEqual(r.usage, { promptTokens: 7, completionTokens: 8 });
});
t('anthropic：tool_use 的 input 对象转成 args', () => {
  const r = P.parseResponse({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: { a: 1 } }] }, P.P_ANTHROPIC);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].id, 'toolu_1');
  assert.deepEqual(r.toolCalls[0].args, { a: 1 });
  assert.equal(r.toolCalls[0].argsRaw, '{"a":1}');
  assert.equal(r.finishReason, 'tool_use');
});
t('anthropic：max_tokens 记为截断', () => {
  const r = P.parseResponse({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '半' }] }, P.P_ANTHROPIC);
  assert.equal(r.truncated, true);
});
t('completions：reasoning 字段回落（reasoning / reasoning_text / thinking）', () => {
  const a = P.parseResponse({ choices: [{ message: { content: '正文', reasoning: '想A' } }] }, P.P_COMPLETIONS);
  assert.equal(a.reasoning, '想A');
  const b = P.parseResponse({ choices: [{ message: { content: '正文', reasoning_text: '想B' } }] }, P.P_COMPLETIONS);
  assert.equal(b.reasoning, '想B');
  const c = P.parseResponse({ choices: [{ message: { content: '正文', thinking: '想C' } }] }, P.P_COMPLETIONS);
  assert.equal(c.reasoning, '想C');
});
t('completions：reasoning_details 只取可见文本', () => {
  const r = P.parseResponse({
    choices: [{ message: { content: '正文', reasoning_details: [{ type: 'reasoning.text', text: '细节' }, { type: 'signature', data: '加密' }] } }],
  }, P.P_COMPLETIONS);
  assert.equal(r.reasoning, '细节');
});
t('completions：content 数组 / choices[0].text 兜底', () => {
  const a = P.parseResponse({ choices: [{ message: { content: [{ type: 'text', text: '数组正文' }] } }] }, P.P_COMPLETIONS);
  assert.equal(a.content, '数组正文');
  const b = P.parseResponse({ choices: [{ text: '旧格式正文' }] }, P.P_COMPLETIONS);
  assert.equal(b.content, '旧格式正文');
});
t('completions：没有 reasoning 字段也剥 think 框', () => {
  const r = P.parseResponse({ choices: [{ message: { content: '<thinking>想</thinking>正文' } }] }, P.P_COMPLETIONS);
  assert.equal(r.content, '正文');
  assert.equal(r.reasoning, '想');
});
t('responses：reasoning_text content + output_text 兜底', () => {
  const a = P.parseResponse({
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '完整推理' }] },
      { type: 'message', content: [{ type: 'output_text', text: '正文' }] },
    ],
  }, P.P_RESPONSES);
  assert.equal(a.reasoning, '完整推理');
  assert.equal(a.content, '正文');
  const b = P.parseResponse({ status: 'completed', output: [], output_text: '顶层正文' }, P.P_RESPONSES);
  assert.equal(b.content, '顶层正文');
});
t('anthropic：redacted_thinking 占位', () => {
  const r = P.parseResponse({ stop_reason: 'end_turn', content: [{ type: 'redacted_thinking', data: 'xx' }, { type: 'text', text: '正文' }] }, P.P_ANTHROPIC);
  assert.equal(r.reasoning, '[Reasoning redacted]');
  assert.equal(r.content, '正文');
});
t('空响应不炸，返回空正文', () => {
  assert.equal(P.parseResponse({}, P.P_COMPLETIONS).content, '');
  assert.equal(P.parseResponse(null, P.P_RESPONSES).content, '');
  assert.equal(P.parseResponse({ content: [] }, P.P_ANTHROPIC).content, '');
  assert.equal(P.parseResponse({ choices: [] }, P.P_COMPLETIONS).usage, null);
});
t('非法 arguments 不炸，退化成空对象', () => {
  const r = P.parseResponse({ choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{坏' } }] } }] }, P.P_COMPLETIONS);
  assert.deepEqual(r.toolCalls[0].args, {});
});

console.log('== splitThink ==');
t('无标签原样返回', () => assert.deepEqual(P.splitThink('abc'), { think: '', result: 'abc' }));
t('完整标签剥离', () => assert.deepEqual(P.splitThink('<think>x</think>abc'), { think: 'x', result: 'abc' }));
t('未闭合：标签之后都算思考', () => assert.deepEqual(P.splitThink('<think>x'), { think: 'x', result: '' }));
t('多标签：thinking / reasoning / analysis', () => {
  assert.deepEqual(P.splitThink('<thinking>A</thinking>正文'), { think: 'A', result: '正文' });
  assert.deepEqual(P.splitThink('<reasoning>B</reasoning>正文'), { think: 'B', result: '正文' });
  assert.deepEqual(P.splitThink('前言<analysis>C</analysis>正文'), { think: 'C', result: '前言正文' });
});
t('[THINK] 与 <|thinking|> 变体', () => {
  assert.deepEqual(P.splitThink('前言[THINK]D[/THINK]正文'), { think: 'D', result: '前言正文' });
  assert.deepEqual(P.splitThink('<|thinking|>E<|/thinking|>正文'), { think: 'E', result: '正文' });
});
t('开标签带属性 / 大小写', () => {
  assert.deepEqual(P.splitThink('<think time="1s">F</think>正文'), { think: 'F', result: '正文' });
  assert.deepEqual(P.splitThink('<THINK>G</THINK>正文'), { think: 'G', result: '正文' });
});
t('多个块依次剥离并合并', () => {
  assert.deepEqual(P.splitThink('<think>A</think>中间<thinking>B</thinking>尾'), { think: 'A\nB', result: '中间尾' });
});
t('普通尖括号文本不误伤', () => {
  assert.deepEqual(P.splitThink('a < b && c > d'), { think: '', result: 'a < b && c > d' });
  assert.deepEqual(P.splitThink('用 <br> 换行'), { think: '', result: '用 <br> 换行' });
});

console.log('== modelsListUrl / parseModelsListResponse ==');
t('modelsListUrl：OpenAI/Responses 补 /v1 与 /models，保留查询串；Anthropic 走 /v1/models', () => {
  assert.equal(P.modelsListUrl(P.MAGPIE_DEFAULT_ENDPOINT, P.P_COMPLETIONS), 'http://127.0.0.1:3425/v1/models');
  assert.equal(P.modelsListUrl('http://127.0.0.1:3425', P.P_COMPLETIONS), 'http://127.0.0.1:3425/v1/models');
  assert.equal(P.modelsListUrl('http://127.0.0.1:3425/v1/models', P.P_RESPONSES), 'http://127.0.0.1:3425/v1/models');
  assert.equal(P.modelsListUrl('http://127.0.0.1:3425', P.P_ANTHROPIC), 'http://127.0.0.1:3425/v1/models');
  assert.equal(P.modelsListUrl('http://127.0.0.1:3425/v1', P.P_ANTHROPIC), 'http://127.0.0.1:3425/v1/models');
  assert.equal(P.modelsListUrl('https://generativelanguage.googleapis.com/v1beta/openai', P.P_COMPLETIONS), 'https://generativelanguage.googleapis.com/v1beta/openai/models');
  assert.equal(P.modelsListUrl('http://127.0.0.1:8790/v1?models=a,b', P.P_COMPLETIONS), 'http://127.0.0.1:8790/v1/models?models=a,b');
});
t('parseModelsListResponse：兼容 OpenAI data / Google models / 裸数组并去重排序', () => {
  const openai = P.parseModelsListResponse({
    data: [{ id: 'gpt-5', owned_by: 'openai' }, { id: 'claude-sonnet-4-5' }, { id: 'gpt-5' }],
  });
  assert.deepEqual(openai, [
    { id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', ownedBy: '' },
    { id: 'gpt-5', name: 'gpt-5', ownedBy: 'openai' },
  ]);
  const google = P.parseModelsListResponse({
    models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' }, { name: 'models/gemini-2.5-flash' }],
  });
  assert.deepEqual(google, [
    { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash', ownedBy: '' },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', ownedBy: '' },
  ]);
  const arr = P.parseModelsListResponse(['z-model', 'a-model', 'z-model', '']);
  assert.deepEqual(arr.map((x) => x.id), ['a-model', 'z-model']);
  const filtered = P.parseModelsListResponse({
    data: [{ id: 'shown', visibility: 'list' }, { id: 'hidden', visibility: 'hidden' }, { id: 'legacy' }],
  });
  assert.deepEqual(filtered.map((x) => x.id), ['legacy', 'shown']);
});

console.log('== Google Gemini 原生 (google-native) ==');
t('只对官方 GPT-5 约束最终推理档位和采样，旧 mini 预设自动兼容', () => {
  const base = { endpoint: 'https://api.openai.com/v1', model: 'gpt-5-mini', presetId: 'preset-openai', profile: { id: 'openai', values: { reasoning_effort: 'none' } } };
  const body = patch => P.buildRequest({ worker: { ...base, ...patch } }).body;
  const extra = extraBody => ({ request: { extraBodyEnable: true, extraBody } });
  assert.equal(body({}).reasoning_effort, 'minimal');
  assert.equal(body({}).temperature, undefined);
  assert.throws(() => body({ generation: { temperatureEnable: true, temperature: 0.4 } }), /temperature/);
  assert.throws(() => body(extra({ top_p: 0.4 })), /top_p/);
  assert.throws(() => body(extra({ reasoning_effort: 'none' })), /reasoning_effort/);
  assert.equal(body({ model: 'gpt-5.2', ...extra({ top_p: 0.5 }) }).top_p, 0.5);
  assert.equal(body({ model: 'gpt-5.2', ...extra({ reasoning_effort: 'high' }) }).temperature, undefined);
  assert.equal(body({ endpoint: 'https://api.openai.com.example/v1' }).temperature, 0.3);
  assert.equal(body({ endpoint: 'http://localhost/v1' }).reasoning_effort, 'none');
});
t('Google 2.5、3 系列、未知型号与最终 extraBody 思考配置矩阵', () => {
  const config = (model, values, thinkingConfig) => P.buildRequest({ worker: {
    endpoint: 'http://localhost', profile: { id: 'google-native', values }, model: 'gemini-' + model,
    request: { extraBodyEnable: !!thinkingConfig, extraBody: { generationConfig: { thinkingConfig } } },
  } }).body.generationConfig.thinkingConfig;
  for (const [model, lo, hi] of [['2.5-pro',128,32768], ['2.5-flash',0,24576]]) {
    for (const n of [-1,lo,hi]) assert.equal(config(model, { thinking_budget: n }).thinkingBudget, n);
    for (const n of [-2,0.5,hi+1]) assert.throws(() => config(model, { thinking_budget: n }), /thinkingBudget/);
    assert.equal(config(model, { reasoning_effort: 'high' }), undefined);
    assert.throws(() => config(model, {}, { thinkingLevel: 'LOW' }), /thinkingLevel/);
  }
  assert.throws(() => config('2.5-pro', { reasoning_effort: 'none' }), /thinkingBudget/);
  assert.throws(() => config('2.5-pro', { thinking_budget: 127 }), /thinkingBudget/);
  for (const [model, levels] of [['3-pro-preview',['low','high']],['3.1-pro-preview',['low','medium','high']],['3-flash-preview',['minimal','low','medium','high']],['3.1-flash-lite',['minimal','low','medium','high']],['3.5-flash',['minimal','low','medium','high']]]) {
    for (const reasoning_effort of ['none','minimal','low','medium','high']) {
      if (levels.includes(reasoning_effort)) assert.equal(config(model, { reasoning_effort }).thinkingLevel, reasoning_effort.toUpperCase());
      else assert.throws(() => config(model, { reasoning_effort }), /thinkingLevel/);
    }
    assert.equal(config(model, {}), undefined);
    assert.throws(() => config(model, {}, { thinkingLevel: 'HIGH', thinkingBudget: 128 }), /thinking/);
  }
  assert.equal(config('unknown', { reasoning_effort: 'low' }), undefined);
});
t('Qwen3 后缀不会污染调用方原文和备用模型', () => {
  const messages = [{ role: 'user', content: '原文' }];
  const send = model => P.buildRequest({ worker: { endpoint: 'http://localhost', model }, messages }).body.messages[0].content;
  assert.match(send('qwen3'), /no_think/);
  assert.equal(send('fallback'), '原文');
  assert.equal(messages[0].content, '原文');
});
t('google-native：defaultEndpoint / normalizeEndpoint / requestUrl / modelsListUrl', () => {
  assert.equal(P.defaultEndpoint('google-native'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(P.normalizeEndpoint('https://generativelanguage.googleapis.com', P.P_GOOGLE), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(P.normalizeEndpoint('https://gw.test/gem/v1beta/models/gemini-2.5-flash:generateContent', P.P_GOOGLE), 'https://gw.test/gem/v1beta');
  assert.equal(
    P.requestUrl('https://generativelanguage.googleapis.com/v1beta', P.P_GOOGLE, 'models/gemini-2.5-flash'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    P.modelsListUrl('https://generativelanguage.googleapis.com', P.P_GOOGLE),
    'https://generativelanguage.googleapis.com/v1beta/models',
  );
});

t('google-native：buildRequest 请求头、systemInstruction、tools 清洗、thinkingConfig 与 BLOCK_NONE', () => {
  const req = P.buildRequest({
    worker: {
      id: 'g1',
      model: 'gemini-2.5-pro',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta',
      key: 'gk-1\ngk-2',
      profile: { id: 'google-native', values: { reasoning_effort: 'high' } },
      generation: { temperature: 0.4, temperatureEnable: true, topP: 0.8, topPEnable: true },
    },
    messages: [
      { role: 'system', content: '术语专家' },
      { role: 'user', content: '翻译第1句' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'lookup', args: { q: 'hero' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '勇者' },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'lookup',
        description: '查术语',
        parameters: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          additionalProperties: false,
          properties: { q: { type: 'string' } },
        },
      },
    }],
    maxTokens: 2048,
  });
  assert.equal(req.headers['x-goog-api-key'], 'gk-1');
  assert.equal('Authorization' in req.headers, false);
  assert.deepEqual(req.body.systemInstruction, { parts: [{ text: '术语专家' }] });
  assert.equal(req.body.contents[0].role, 'user');
  assert.equal(req.body.contents[1].role, 'model');
  assert.deepEqual(req.body.contents[2].parts[0].functionResponse, { name: 'lookup', response: { result: '勇者' } });
  assert.equal(req.body.generationConfig.thinkingConfig, undefined, '旧 2.5 文本强度无可比数值，回落模型默认');
  assert.equal(req.body.generationConfig.temperature, 0.4);
  assert.equal(req.body.generationConfig.topP, 0.8);
  assert.equal(req.body.safetySettings.length, 4);
  assert.ok(req.body.safetySettings.every((s) => s.threshold === 'BLOCK_NONE'));
  const decl = req.body.tools[0].functionDeclarations[0];
  assert.equal('$schema' in decl.parameters, false);
  assert.equal('additionalProperties' in decl.parameters, false);
});

t('google-native：effort=none 传 thinkingBudget:0 且 parseResponse 归并 thought/functionCall/usageMetadata', () => {
  const req = P.buildRequest({
    worker: { model: 'gemini-2.5-flash', endpoint: 'https://generativelanguage.googleapis.com/v1beta', key: 'gk', profile: { id: 'google-native', values: { reasoning_effort: 'none' } } },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });

  const parsed = P.parseResponse({
    candidates: [{
      finishReason: 'STOP',
      content: {
        parts: [
          { thought: true, text: '先思考' },
          { text: '再输出' },
          { functionCall: { name: 'edit_line', args: { line: 3 } } },
        ],
      },
    }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 15 },
  }, P.P_GOOGLE);
  assert.equal(parsed.reasoning, '先思考');
  assert.equal(parsed.content, '再输出');
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, 'edit_line');
  assert.deepEqual(parsed.toolCalls[0].args, { line: 3 });
  assert.equal(parsed.finishReason, 'tool_calls');
  assert.deepEqual(parsed.usage, { promptTokens: 100, completionTokens: 35 });

  const trunc = P.parseResponse({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '半' }] } }] }, P.P_GOOGLE);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.finishReason, 'length');
});

console.log('== OpenAI Responses SSE 与 ChatGPT OAuth 约束 ==');
const events = (...items) => items.map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\r\n\r\n`).join('');
const complete = (output = []) => ({ type: 'response.completed', response: { status: 'completed', output } });
const half = { type: 'response.output_text.delta', delta: '#1:他还没' };
const fnItem = { type: 'function_call', name: 'lookup', call_id: 'c', arguments: '{}' };
t('SSE 丢尾、坏帧、矛盾终态和未闭合局部输出全部拒收', () => {
  for (const frames of [[half], ['[DONE]'], [half, complete()], ['{', complete([fnItem])], [complete([fnItem]), { type: 'response.incomplete' }],
    [{ type: 'response.output_item.done', item: fnItem }], [half, { type: 'response.output_text.done', output_index: 2, text: '另一段' }, complete()]]) {
    assert.throws(() => P.parseResponsesSse(events(...frames)), { code: 'stream_incomplete', retryable: true });
  }
});
t('Responses 整批工具校验、完整快照优先且去重', () => {
  for (const bad of [{ arguments: '{' }, { arguments: '[]' }, { name: '' }, { call_id: '' }, { call_id: 'c' }]) {
    assert.throws(() => P.parseResponsesSse(events(complete([fnItem, { ...fnItem, call_id: 'b', ...bad }]))), { code: 'stream_incomplete' });
  }
  const last = complete([{ type: 'message', content: [{ type: 'output_text', text: '完整' }] }, fnItem]);
  const result = P.parseResponsesSse(':keepalive\r\n\r\n' + events(half, last, last).replace(',"response"', ',\r\ndata: "response"'));
  assert.equal(result.content, '完整');
  assert.deepEqual(result.toolCalls.map(t => t.args), [{}]);
});
t('SSE 局部结束后又有增量、参数和事件 ID 矛盾、损坏的终态均拒收', () => {
  const done = { type: 'response.output_text.done', text: '前半' };
  for (const frames of [[done, half, complete()],
    [{ type: 'response.output_item.done', item_id: 'a', item: { ...fnItem, id: 'b' } }, complete()],
    [done, { type: 'response.completed', response: { output: {} } }],
    [done, { type: 'response.completed', response: 'broken' }]]) {
    assert.throws(() => P.parseResponsesSse(events(...frames)), { code: 'stream_incomplete' });
  }
  const refusal = P.parseResponsesSse(events(half, { type: 'response.refusal.delta', delta: '拒绝' }));
  assert.deepEqual([refusal.finishReason, refusal.content, refusal.toolCalls], ['refusal','',[]]);
});
t('Responses 非流式失败与未知未完成不得透传正文', () => {
  for (const status of ['failed', 'cancelled', 'incomplete', 'in_progress']) {
    assert.throws(() => P.parseResponse({ status, output_text: '残句' }, P.P_RESPONSES));
  }
  const r = P.parseResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [fnItem], output_text: '半句' }, P.P_RESPONSES);
  assert.deepEqual([r.truncated, r.content, r.toolCalls], [true, '', []]);
});
t('Responses 成功与未完成原因矛盾时拒收，拒译优先，取消和业务错误保留原错误码', () => {
  const mixed = { status: 'completed', output_text: '#1:残句', incomplete_details: { reason: 'max_output_tokens' } };
  assert.throws(() => P.parseResponsesSse(events({ type: 'response.completed', response: mixed })), { code: 'stream_incomplete' });
  assert.throws(() => P.parseResponse(mixed, P.P_RESPONSES), { code: 'stream_incomplete' });
  const refused = P.parseResponse({ ...mixed, status: 'incomplete', error: { code: 'content_filter' } }, P.P_RESPONSES);
  assert.deepEqual([refused.finishReason,refused.content,refused.truncated], ['content_filter','',false]);
  for (const status of ['cancelled','failed']) {
    const data = { status, error: { code: 'request_stopped', message: '测试停止' }, output_text: '残句' };
    assert.throws(() => P.parseResponsesSse(events({ type: 'response.' + status, response: data })),
      { code: 'request_stopped', responseStatus: status, retryable: false });
  }
});
t('非 Responses 协议不允许通过 extraBody 开流', () => {
  for (const id of ['openai','anthropic','google-native']) assert.throws(() => P.buildRequest({ worker: { endpoint: 'http://localhost', profile: { id }, request: { extraBodyEnable: true, extraBody: { stream: true } } } }), /stream/);
});
t('parseResponsesSse 合并增量文本 / 推理 / function_call 与 completed usage', () => {
  const sse = [
    'data: {"type":"response.reasoning_summary_text.delta","delta":"想一下"}',
    '',
    'data: {"type":"response.output_text.delta","delta":"你好"}',
    '',
    'data: {"type":"response.output_text.delta","delta":"世界"}',
    '',
    'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"search","arguments":""}}',
    '',
    'data: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"{\\"q\\":"}',
    '',
    'data: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"\\"勇者\\"}"}',
    '',
    'data: {"type":"response.output_text.done","text":"你好世界"}',
    '',
    'data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"q\\":\\"勇者\\"}"}',
    '',
    'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":50,"output_tokens":12}}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const r = P.parseResponsesSse(sse);
  assert.equal(r.reasoning, '想一下');
  assert.equal(r.content, '你好世界');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].id, 'call_1');
  assert.deepEqual(r.toolCalls[0].args, { q: '勇者' });
  assert.deepEqual(r.usage, { promptTokens: 50, completionTokens: 12 });
});

t('parseResponsesSse 在 response.failed 或 error 事件时抛错', () => {
  assert.throws(() => P.parseResponsesSse('data: {"type":"response.failed","response":{"error":{"message":"boom","status":502}}}\n\n'), /boom/);
  assert.throws(() => P.parseResponsesSse('data: {"type":"error","error":{"message":"bad req","status":400}}\n\n'), /bad req/);
});

t('ChatGPT OAuth：developer 角色 / store:false / stream:true / ntr_tools 命名空间 / 禁用字段与保留头校验', () => {
  const req = P.buildRequest({
    worker: {
      id: 'chatgpt',
      model: 'gpt-5.4',
      endpoint: '',
      authType: 'oauth',
      profile: { id: 'openai-responses', values: { reasoning_effort: 'medium' } },
      request: { speedLevel: 'FAST' },
    },
    oauthToken: 'oauth-tok-1',
    messages: MSGS,
    tools: [SCHEMA('lookup')],
    toolChoice: { type: 'function', name: 'lookup' },
    maxTokens: 500,
    temperature: 0.7,
  });
  assert.equal(req.url, 'https://api.openai.com/v1/responses');
  assert.equal(req.stream, true);
  assert.equal(req.headers.Accept, 'text/event-stream');
  assert.equal(req.headers.Authorization, 'Bearer oauth-tok-1');
  assert.equal(req.body.store, false);
  assert.equal(req.body.stream, true);
  assert.equal(req.body.input[0].role, 'developer');
  assert.equal('temperature' in req.body, false);
  assert.equal('top_p' in req.body, false);
  assert.equal('max_output_tokens' in req.body, false);
  assert.equal(req.body.service_tier, 'priority');
  assert.equal(req.body.tools[0].type, 'namespace');
  assert.equal(req.body.tools[0].name, 'ntr_tools');
  assert.equal(req.body.tools[0].tools[0].name, 'lookup');
  assert.deepEqual(req.body.tool_choice, { type: 'function', name: 'lookup', namespace: 'ntr_tools' });

  assert.throws(() => P.buildRequest({
    worker: { model: 'gpt-5.4', endpoint: 'https://custom.proxy/v1', authType: 'oauth', profile: { id: 'openai-responses' } },
    messages: MSGS,
  }), /官方端点/);

  assert.throws(() => P.buildRequest({
    worker: {
      model: 'gpt-5.4',
      endpoint: 'https://api.openai.com/v1',
      authType: 'oauth',
      profile: { id: 'openai-responses' },
      request: { extraHeadersEnable: true, extraHeaders: { 'ChatGPT-Account-Id': 'evil' } },
    },
    messages: MSGS,
  }), /保留请求头/);
});

console.log('== 速度档位 / 自定义采样 / 额外头体 / 多行 Key ==');
t('speedLevel 映射 Responses service_tier；generation 覆盖 temperature/topP 且 Anthropic 思考时互斥', () => {
  const fast = P.buildRequest({
    worker: W({ profile: { id: 'openai-responses' }, request: { speedLevel: 'FAST' }, generation: { temperature: 0.2, temperatureEnable: true, topP: 0.6, topPEnable: true } }),
    messages: MSGS,
    temperature: 0.9,
  });
  assert.equal(fast.body.service_tier, 'priority');
  assert.equal(fast.body.temperature, 0.2);
  assert.equal(fast.body.top_p, 0.6);

  const anth = P.buildRequest({
    worker: W({ profile: { id: 'anthropic', values: { reasoning_effort: 'high' } }, generation: { temperature: 0.5, temperatureEnable: true, topP: 0.7, topPEnable: true } }),
    messages: MSGS,
  });
  assert.equal('temperature' in anth.body, false);
  assert.equal('top_p' in anth.body, false);
});

t('extraHeaders 大小写覆盖、extraBody 合并与多行 Key 默认取首行', () => {
  const req = P.buildRequest({
    worker: W({
      key: 'sk-first\nsk-second',
      request: {
        extraHeadersEnable: true,
        extraHeaders: { authorization: 'Bearer custom', 'X-Trace': '1' },
        extraBodyEnable: true,
        extraBody: { seed: 42 },
      },
    }),
    messages: MSGS,
  });
  assert.equal(req.headers.authorization, 'Bearer custom');
  assert.equal('Authorization' in req.headers, false);
  assert.equal(req.headers['X-Trace'], '1');
  assert.equal(req.body.seed, 42);

  const reqFirst = P.buildRequest({ worker: W({ key: '\n sk-alpha \n sk-beta ' }), messages: MSGS });
  assert.equal(reqFirst.headers.Authorization, 'Bearer sk-alpha');
});

console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
