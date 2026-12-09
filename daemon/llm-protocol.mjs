// daemon/llm-protocol.mjs —— 三种 LLM 协议的统一请求/响应层（零依赖纯函数）
// 规格：docs/cleanroom/spec-15-worker-pool-roles.md §3（行为对齐上游 auto-novel 的
// packages/translator/src/translator/pi-ai-api.ts + pi-ai-fetch.ts，见 docs/upstream-sync.md）
//
// 职责边界：本模块只在**出网那一刻**把内部中立消息形状转成各协议的线上格式，
// 返回时再把各协议的响应形状归一成 { content, reasoning, toolCalls, finishReason, usage }。
// 内部一律用 OpenAI 中立形状（{ role, content, tool_calls, tool_call_id }），
// 所以 agent 落库/回放、token 估算、上下文裁剪一律不用改。
//
// 不负责：轮转、冷却、RPM、并发门、重试 —— 那些是 daemon/scheduler.mjs 的事。

import { VERSION } from './version.mjs';

export const P_COMPLETIONS = 'openai-completions';
export const P_RESPONSES = 'openai-responses';
export const P_ANTHROPIC = 'anthropic-messages';
export const DEFAULT_PROTOCOL = P_COMPLETIONS;

// yetone/magpie 本地网关默认值（http://127.0.0.1:3425）
export const MAGPIE_DEFAULT_ENDPOINT = 'http://127.0.0.1:3425/v1';
export const MAGPIE_DEFAULT_ANTHROPIC_ENDPOINT = 'http://127.0.0.1:3425';
export const MAGPIE_DEFAULT_KEY = 'magpie';

// 与站点 TranslatorProfile 的 DEFAULT_FIELD_VALUE 同值：选「默认」= 不发这个参数
export const DEFAULT_FIELD_VALUE = '__default__';

const RE_O_SERIES = /o\d($|-)/i;
const RE_GPT5 = /gpt-5/i;
const RE_QWEN3 = /qwen3/i;
const RE_OPENAI_HOST = /^https:\/\/api\.openai\.com/i;

const effortField = (values) => ({
  key: 'reasoning_effort',
  label: '思考强度',
  type: 'select',
  options: [{ label: '默认', value: DEFAULT_FIELD_VALUE }, ...values.map((v) => ({ label: v, value: v }))],
});

const EFFORT_FULL = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// 默认档的「思考参数格式」：auto 按端点/模型名识别，其余强制指定。
// 这些是 daemon 自己的兼容层，站点 GPT-pipeline 的 6 档 profile 仍按原语义工作。
export const THINKING_FORMATS = [
  'openai', 'deepseek', 'zai', 'qwen', 'qwen-chat-template', 'openrouter', 'together', 'doubao', 'gemini', 'none',
];
export const THINKING_FORMAT_LABELS = {
  auto: '自动识别',
  openai: 'OpenAI（reasoning_effort）',
  deepseek: 'DeepSeek（thinking）',
  zai: 'GLM / Z.AI（thinking）',
  qwen: 'Qwen（enable_thinking）',
  'qwen-chat-template': 'Qwen/vLLM（chat_template_kwargs）',
  openrouter: 'OpenRouter（reasoning.effort）',
  together: 'Together（reasoning.enabled）',
  doubao: '豆包（reasoning_effort）',
  gemini: 'Gemini（reasoning_effort）',
  none: '不发思考参数',
};

const thinkingFormatField = () => ({
  key: 'thinking_format',
  label: '思考参数',
  type: 'select',
  options: Object.entries(THINKING_FORMAT_LABELS).map(([value, label]) => ({ value, label })),
});

// 默认端点与站点 GptPipelineWorkerModal.vue 一致：只有 gemini / anthropic 有特例
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com';
const DEEPSEEK_ANTHROPIC_ENDPOINT = 'https://api.deepseek.com/anthropic';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai';

// 接口格式表：id 既是 UI 下拉的 value，也是 worker.profile.id 的取值
export const PROFILES = [
  { id: '', label: '默认（OpenAI 兼容）', protocol: P_COMPLETIONS, fields: [thinkingFormatField(), effortField(EFFORT_FULL)] },
  { id: 'deepseek', label: 'DeepSeek', protocol: P_COMPLETIONS, fields: [effortField(['none', 'low', 'high', 'max'])] },
  { id: 'openai', label: 'OpenAI Chat Completions', protocol: P_COMPLETIONS, fields: [effortField(EFFORT_FULL)] },
  { id: 'gemini', label: 'Gemini', protocol: P_COMPLETIONS, fields: [effortField(['low', 'medium', 'high'])] },
  { id: 'openai-responses', label: 'OpenAI Responses', protocol: P_RESPONSES, fields: [effortField(EFFORT_FULL)] },
  { id: 'anthropic', label: 'Anthropic Messages', protocol: P_ANTHROPIC, fields: [effortField(['low', 'medium', 'high', 'xhigh', 'max'])] },
];

const profileById = new Map(PROFILES.map((p) => [p.id, p]));

export const findProfile = (id) => profileById.get(String(id == null ? '' : id)) || profileById.get('');

export const defaultEndpoint = (profileId) => {
  const p = findProfile(profileId);
  if (p.id === 'gemini') return GEMINI_ENDPOINT;
  if (p.id === 'anthropic') return DEEPSEEK_ANTHROPIC_ENDPOINT;
  return DEEPSEEK_ENDPOINT;
};

// 归一化 worker.profile：{ id, values }；未知 id 退回默认档，values 只保留该档声明过的字段
export function normalizeProfile(profile) {
  const raw = profile && typeof profile === 'object' ? profile : {};
  const def = findProfile(raw.id);
  const values = {};
  for (const field of def.fields) {
    if (field.type !== 'select') continue;
    const v = raw.values ? raw.values[field.key] : undefined;
    if (v === undefined || v === null || v === '') continue;
    // 只接受该档真实声明过的选项，避免手改配置塞进非法值
    if (field.options.some((o) => o.value === v)) values[field.key] = v;
  }
  return { id: def.id, values };
}

// 站点 stripDefault：undefined / null / 空串 / __default__ 一律不发
const stripDefault = (values) => {
  const out = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (v === undefined || v === null || v === '' || v === DEFAULT_FIELD_VALUE) continue;
    out[k] = v;
  }
  return out;
};

// ---- 思考参数兼容层（只服务默认档；站点 6 档 profile 语义不变）----
// 按端点优先、模型名兜底识别供应商的思考参数形状。显式 thinking_format 覆盖一切。
const HOST_THINKING_FORMATS = [
  [/(^|\.)deepseek\.com$/i, 'deepseek'],
  [/(^|\.)z\.ai$/i, 'zai'],
  [/(^|\.)bigmodel\.cn$/i, 'zai'],
  [/(^|\.)openrouter\.ai$/i, 'openrouter'],
  [/(^|\.)together\.(ai|xyz)$/i, 'together'],
  [/(^|\.)moonshot\.(ai|cn)$/i, 'deepseek'],
  [/(^|\.)xiaomimimo\.com$/i, 'deepseek'],
];

const MODEL_THINKING_FORMATS = [
  [/qwen3/i, 'qwen'],
  [/glm/i, 'zai'],
  [/deepseek/i, 'deepseek'],
  [/doubao/i, 'doubao'],
  [/kimi|moonshot/i, 'deepseek'],
  [/gemini/i, 'gemini'],
  [/grok/i, 'openai'],
];

const hostOf = (endpoint) => {
  try { return new URL(String(endpoint || '')).hostname.toLowerCase(); } catch { return ''; }
};

export function detectThinkingFormat({ endpoint, model, thinkingFormat } = {}) {
  const explicit = String(thinkingFormat == null ? '' : thinkingFormat);
  if (explicit && explicit !== 'auto') return THINKING_FORMATS.includes(explicit) ? explicit : 'openai';
  const host = hostOf(endpoint);
  for (const [re, format] of HOST_THINKING_FORMATS) if (re.test(host)) return format;
  const name = String(model || '');
  for (const [re, format] of MODEL_THINKING_FORMATS) if (re.test(name)) return format;
  return 'openai';
}

// 强度值收敛：把默认档的完整枚举映射到各供应商实际接受的子集。
const clampEffort = (format, effort) => {
  const e = String(effort || '');
  const map = {
    deepseek: { minimal: 'low', medium: 'high', xhigh: 'max' },
    openrouter: { xhigh: 'high', max: 'high' },
    doubao: { xhigh: 'high', max: 'high' },
    gemini: { minimal: 'low', xhigh: 'high', max: 'high' },
  }[format];
  return (map && map[e]) || e;
};

// 线上形状。effort 为空/__default__ → 什么都不发；none = 显式关闭。
export function thinkingParams(format, effort) {
  const raw = String(effort == null ? '' : effort);
  if (!raw || raw === DEFAULT_FIELD_VALUE) return {};
  const f = THINKING_FORMATS.includes(format) ? format : 'openai';
  if (f === 'none') return {};
  const off = raw === 'none';
  const e = clampEffort(f, raw);
  if (f === 'deepseek') {
    return off
      ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'enabled' }, reasoning_effort: e };
  }
  if (f === 'zai') {
    if (off) return { thinking: { type: 'disabled' } };
    const body = { thinking: { type: 'enabled', clear_thinking: false } };
    // GLM 只有部分型号接受 reasoning_effort；low/medium 只表达「开思考」，不透传非法值
    if (raw === 'high' || raw === 'max' || raw === 'xhigh') body.reasoning_effort = raw === 'xhigh' ? 'max' : raw;
    return body;
  }
  if (f === 'qwen') return { enable_thinking: !off };
  if (f === 'qwen-chat-template') {
    return { chat_template_kwargs: { enable_thinking: !off, preserve_thinking: true } };
  }
  if (f === 'openrouter') return { reasoning: { effort: off ? 'none' : e } };
  if (f === 'together') return { reasoning: { enabled: !off } };
  if (f === 'doubao') return { reasoning_effort: off ? 'minimal' : e };
  if (f === 'gemini') return { reasoning_effort: off ? 'none' : e };
  return { reasoning_effort: off ? 'none' : e };   // openai
}

// profile → 顶层浅合并的请求参数（与站点 buildRequestParams + onPayload 语义一致）
export function profileParams(profile, worker = {}) {
  const p = normalizeProfile(profile);
  const v = stripDefault(p.values);
  const effort = v.reasoning_effort;
  if (!effort) return {};
  if (p.id === 'deepseek') {
    return effort === 'none'
      ? { thinking: { type: 'disabled' } }
      : { thinking: { type: 'enabled' }, reasoning_effort: effort };
  }
  if (p.id === 'gemini') return v;                                  // 透传，不改名
  if (p.id === 'openai-responses') return { reasoning: { effort } };
  if (p.id === 'anthropic') return { thinking: { type: 'adaptive' }, output_config: { effort } };
  if (p.id === 'openai') return { reasoning_effort: effort };
  // 默认档：显式格式 / 端点 / 模型名三选一
  const format = detectThinkingFormat({ endpoint: worker.endpoint, model: worker.model, thinkingFormat: v.thinking_format });
  return thinkingParams(format, effort);
}

// ---- 端点归一化 ----
// 反直觉但必须对齐上游：openai 两协议只在路径为空时补 /v1（非空路径原样保留）；
// anthropic 反过来必须剥掉尾部 /v1（因为最终要拼 /v1/messages，否则会变成 /v1/v1/messages）。
export function normalizeEndpoint(endpoint, protocol) {
  const url = new URL(String(endpoint || '').trim());
  let pathname = url.pathname.replace(/\/+$/, '');
  if (protocol === P_ANTHROPIC) {
    pathname = pathname.replace(/\/(?:v1\/)?messages$/, '').replace(/\/v1$/, '');
  } else {
    pathname = pathname.replace(/\/(?:chat\/completions|responses)$/, '');
    if (!pathname || pathname === '/') pathname = '/v1';
  }
  url.pathname = pathname || '/';
  return url.toString().replace(/\/$/, '');
}

const PATH_SUFFIX = {
  [P_COMPLETIONS]: '/chat/completions',
  [P_RESPONSES]: '/responses',
  [P_ANTHROPIC]: '/v1/messages',
};

export const requestUrl = (endpoint, protocol) => {
  const p = protocol || DEFAULT_PROTOCOL;
  // 端点自带的查询串要保住并留在最后（?toolcall=… 之类；不保的话会在 base 中间断开路径）
  const url = new URL(String(endpoint || '').trim());
  const search = url.search;
  url.search = '';
  return normalizeEndpoint(url.toString(), p) + (PATH_SUFFIX[p] || PATH_SUFFIX[DEFAULT_PROTOCOL]) + search;
};

// 远程模型列表地址：与 requestUrl 共用 normalizeEndpoint / 查询串保留语义
export function modelsListUrl(endpoint, protocol) {
  const p = protocol || DEFAULT_PROTOCOL;
  const url = new URL(String(endpoint || '').trim());
  const search = url.search;
  url.search = '';
  url.pathname = (url.pathname || '/').replace(/\/+$/, '').replace(p === P_ANTHROPIC ? /\/(?:v1\/)?models$/ : /\/models$/, '') || '/';
  const suffix = p === P_ANTHROPIC ? '/v1/models' : '/models';
  return normalizeEndpoint(url.toString(), p) + suffix + search;
}

// 解析 /v1/models 或 Gemini /models 响应 → [{ id, name, ownedBy }]，去重并升序排列
export function parseModelsListResponse(data) {
  let raw = [];
  if (Array.isArray(data)) raw = data;
  else if (data && Array.isArray(data.data)) raw = data.data;
  else if (data && Array.isArray(data.models)) raw = data.models;
  const seen = new Map();
  for (const item of raw) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !seen.has(id)) seen.set(id, { id, name: id, ownedBy: '' });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    let id = String(item.id || item.slug || item.name || '').trim();
    if (!id) continue;
    if (id.startsWith('models/')) id = id.slice(7);
    if (!id || seen.has(id)) continue;
    const rawName = String(item.display_name || item.displayName || item.name || id).trim();
    const name = rawName.startsWith('models/') ? rawName.slice(7) : (rawName || id);
    seen.set(id, { id, name, ownedBy: String(item.owned_by || item.ownedBy || '').trim() });
  }
  return Array.from(seen.values()).sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
}

// ---- 请求头 ----
// 刻意不发 user-agent / x-stainless-*：那是 SDK 元数据，网关 CORS 会直接拒（对齐 pi-ai-fetch.ts）。
// openrouter.ai 走 anthropic-messages 时要换回 Bearer 并摘掉 Anthropic 专属头（pi-ai-fetch.ts 同款特例）。
//
// 特例：OpenCode Go（https://opencode.ai/inference/go/…）网关强制要求 x-opencode-session
// （缺失直接 400 MissingSessionID），并要求客户端自报身份。只对这一个域名加头，其余端点
// 保持「不发 UA」的原语义。
const RE_OPENCODE_INFERENCE = /^https:\/\/opencode\.ai\/inference\//i;
const OPENCODE_UA = `ntr-toolbox-daemon/${VERSION.replace(/^v/, '')}`;

export const isOpencodeInference = (endpoint) => RE_OPENCODE_INFERENCE.test(String(endpoint || '').trim());

// 同一条会话要稳定（网关按它做路由与提示词缓存）。按端点/模型/凭据派生，
// 进程重启后不变；不同 worker 天然分桶。FNV-1a 足够，不需要 crypto。
const hash32 = (s) => {
  let h = 0x811c9dc5;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
};

export const opencodeSessionId = (worker = {}) => 'ntr-'
  + hash32([worker.id, worker.endpoint, worker.model].join('|'))
  + '-' + hash32(worker.key).slice(0, 8);

export function headersFor(protocol, key, endpoint, sessionOrWorker) {
  const k = String(key || 'no_key_required');
  const h = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (isOpencodeInference(endpoint)) {
    // 会话 id 只在这里派生一次：调用方要么传 worker（推荐），要么传已派生好的字符串。
    // 刻意不提供「只按 key 猜一个」的回落——那会生成与 buildRequest 不同的 id，网关会把同一
    // worker 的请求分进两个会话（提示词缓存命中率下降，日志里还看不出来）。
    const sid = (sessionOrWorker && typeof sessionOrWorker === 'object')
      ? opencodeSessionId(sessionOrWorker)
      : String(sessionOrWorker || '').trim();
    if (!sid) throw new Error('headersFor：OpenCode Go 端点必须提供 sessionId（传 worker 或 opencodeSessionId(worker)）');
    h['User-Agent'] = OPENCODE_UA;
    h['x-opencode-session'] = sid;
  }
  if (protocol !== P_ANTHROPIC) { h.Authorization = 'Bearer ' + k; return h; }
  let host = '';
  try { host = new URL(String(endpoint || '')).hostname; } catch { host = ''; }
  if (host === 'openrouter.ai') { h.Authorization = 'Bearer ' + k; return h; }
  h['x-api-key'] = k;
  h['anthropic-version'] = '2023-06-01';
  return h;
}

// ---- 消息转换 ----
const textOf = (content) => (Array.isArray(content)
  ? content.map((c) => (c && typeof c === 'object' ? (c.text || '') : String(c == null ? '' : c))).join('')
  : String(content == null ? '' : content));

const safeArgs = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  try { const p = JSON.parse(String(raw == null ? '{}' : raw)); return p && typeof p === 'object' ? p : {}; } catch { return {}; }
};

const toCompletionsMessages = (messages) => (messages || []).map((m) => {
  const out = { role: m.role, content: typeof m.content === 'string' ? m.content : textOf(m.content) };
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
    out.content = out.content || null;
    out.tool_calls = m.tool_calls.map((tc) => ({
      id: String(tc.id || ''),
      type: 'function',
      function: { name: String(tc.name || ''), arguments: String(tc.argsRaw == null ? JSON.stringify(tc.args || {}) : tc.argsRaw) },
    }));
  }
  if (m.role === 'tool') { out.tool_call_id = String(m.tool_call_id || ''); if (m.name) out.name = m.name; }
  return out;
});

const toResponsesInput = (messages) => {
  const input = [];
  for (const m of messages || []) {
    const text = typeof m.content === 'string' ? m.content : textOf(m.content);
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id || ''), output: text });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      if (text) input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
      for (const tc of m.tool_calls) {
        const callId = String(tc.id || '');
        input.push({
          type: 'function_call',
          id: 'fc_' + callId,
          call_id: callId,
          name: String(tc.name || ''),
          arguments: String(tc.argsRaw == null ? JSON.stringify(tc.args || {}) : tc.argsRaw),
        });
      }
      continue;
    }
    if (m.role === 'system' || m.role === 'developer') { input.push({ role: 'system', content: text }); continue; }
    if (m.role === 'assistant') { input.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }); continue; }
    input.push({ role: 'user', content: [{ type: 'input_text', text }] });
  }
  return input;
};

const toAnthropicMessages = (messages) => {
  const system = [];
  const out = [];
  for (const m of messages || []) {
    const text = typeof m.content === 'string' ? m.content : textOf(m.content);
    if (m.role === 'system' || m.role === 'developer') { system.push({ type: 'text', text }); continue; }
    if (m.role === 'tool') {
      // Anthropic 的 tool_result 必须是 user 角色，关联键是 tool_use_id
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: String(m.tool_call_id || ''), content: text }] });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const blocks = [];
      if (text) blocks.push({ type: 'text', text });
      for (const tc of m.tool_calls) {
        blocks.push({ type: 'tool_use', id: String(tc.id || ''), name: String(tc.name || ''), input: safeArgs(tc.argsRaw == null ? tc.args : tc.argsRaw) });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: text });
  }
  // Anthropic 要求 user/assistant 严格交替：同角色的连续消息合成一条（tool_result 也算 user）
  const merged = [];
  for (const m of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const pack = (v) => (Array.isArray(v) ? v : [{ type: 'text', text: String(v == null ? '' : v) }]);
      prev.content = [...pack(prev.content), ...pack(m.content)];
    } else merged.push({ ...m });
  }
  return { system, messages: merged };
};

// 入参是 agent-tools.toolSchemas() 的产物（OpenAI 嵌套形状 {type,function:{name,description,parameters}}），
// 三协议各自转换；给什么就发什么的不做「智能兼容」——形状只有一个入参形态。
const toolsFor = (protocol, tools) => {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  if (protocol === P_COMPLETIONS) return tools;
  const flat = tools.map((t) => {
    const fn = (t && t.function) || t || {};
    return {
      name: String(fn.name || ''),
      description: fn.description || '',
      parameters: fn.parameters || { type: 'object', properties: {} },
    };
  });
  if (protocol === P_ANTHROPIC) {
    // Anthropic 的工具没有 type 字段，参数容器叫 input_schema
    return flat.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }
  // Responses 的工具是扁平的：{ type:'function', name, description, parameters }
  return flat.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
};

const toolChoiceFor = (protocol, toolChoice) => {
  if (!toolChoice) return undefined;
  if (protocol === P_ANTHROPIC) return typeof toolChoice === 'string' ? { type: toolChoice } : toolChoice;
  return toolChoice;
};

// ---- think 框兼容 ----
// 各家的「思考框」标签五花八门：<think>/<thinking>/<reasoning>/<analysis>、[THINK]、
// <|thinking|>。这里按完整块删除（可出现在正文任意位置），未闭合的开标签视为
// 「从该标签到结尾都是思考」。块外文本原样保留。
const THINK_BLOCK_PATTERNS = [
  /<think\b[^>]*>([\s\S]*?)<\/think\s*>/gi,
  /<thinking\b[^>]*>([\s\S]*?)<\/thinking\s*>/gi,
  /<reasoning\b[^>]*>([\s\S]*?)<\/reasoning\s*>/gi,
  /<analysis\b[^>]*>([\s\S]*?)<\/analysis\s*>/gi,
  /<\|thinking\|>([\s\S]*?)<\|(?:\/)?thinking\|>/gi,
  /\[THINK\]([\s\S]*?)\[\/THINK\]/gi,
  /\[THINKING\]([\s\S]*?)\[\/THINKING\]/gi,
];
const THINK_OPEN_PATTERNS = [
  /<think\b[^>]*>/i,
  /<thinking\b[^>]*>/i,
  /<reasoning\b[^>]*>/i,
  /<analysis\b[^>]*>/i,
  /<\|thinking\|>/i,
  /\[THINK\]/i,
  /\[THINKING\]/i,
];

export function splitThink(text) {
  let result = String(text == null ? '' : text);
  const thinks = [];
  for (const re of THINK_BLOCK_PATTERNS) {
    result = result.replace(re, (_m, inner) => {
      const t = String(inner == null ? '' : inner).trim();
      if (t) thinks.push(t);
      return '';
    });
  }
  // 未闭合：最早的残留开标签到结尾都算思考
  let open = null;
  for (const re of THINK_OPEN_PATTERNS) {
    const m = re.exec(result);
    if (m && (!open || m.index < open.index)) open = m;
  }
  if (open) {
    const tail = result.slice(open.index + open[0].length).trim();
    if (tail) thinks.push(tail);
    result = result.slice(0, open.index);
  }
  return { think: thinks.join('\n').trim(), result: result.trim() };
}

// 造一次请求：url + headers + body。内部中立形状在这里转成线上格式。
export function buildRequest({ worker = {}, messages = [], tools = null, toolChoice = null, temperature = 0.3, maxTokens = 0, thinking = false } = {}) {
  const profile = normalizeProfile(worker.profile);
  const protocol = findProfile(profile.id).protocol;
  const url = requestUrl(worker.endpoint, protocol);
  const headers = headersFor(protocol, worker.key, worker.endpoint, worker);
  const params = profileParams(profile, worker);

  const msgs = (messages || []).map((m) => ({ ...m }));
  // qwen3 关思考：显式努力值（非 none）时不追加，避免和 enable_thinking 冲突；
  // 默认档/显式 none 仍走提示词兜底（部分网关不认 enable_thinking）。
  const effort = stripDefault(profile.values).reasoning_effort;
  const formatChoice = stripDefault(profile.values).thinking_format;
  const thinkingOn = thinking === true || (effort && effort !== 'none' && formatChoice !== 'none');
  if (protocol === P_COMPLETIONS && RE_QWEN3.test(worker.model || '') && !thinkingOn) {
    const last = msgs[msgs.length - 1];
    if (last && last.role !== 'tool' && !String(last.content || '').includes('/no_think')) {
      last.content = String(last.content || '') + '\n/no_think';
    }
  }

  const max = Number(maxTokens) || 0;
  const body = { model: worker.model };
  const toolList = toolsFor(protocol, tools);
  const choice = toolChoiceFor(protocol, toolChoice);

  if (protocol === P_ANTHROPIC) {
    const { system, messages: conv } = toAnthropicMessages(msgs);
    body.messages = conv;
    if (system.length > 0) body.system = system;
    // Anthropic 的 max_tokens 必填；站点恒 16384
    body.max_tokens = max > 0 ? max : 16384;
    if (temperature !== undefined && temperature !== null && !params.thinking) body.temperature = temperature;
  } else if (protocol === P_RESPONSES) {
    body.input = toResponsesInput(msgs);
    body.store = false;                       // 与上游一致：多轮无状态
    if (max > 0) body.max_output_tokens = Math.max(max, 16);   // Responses 拒绝 < 16
    if (temperature !== undefined && temperature !== null) body.temperature = temperature;
  } else {
    body.messages = toCompletionsMessages(msgs);
    if (max > 0) {
      // o 系列 / gpt-5 / api.openai.com 用 max_completion_tokens，其余用 max_tokens
      if (RE_OPENAI_HOST.test(String(worker.endpoint || '')) || RE_O_SERIES.test(worker.model || '') || RE_GPT5.test(worker.model || '')) body.max_completion_tokens = max;
      else body.max_tokens = max;
    }
    if (temperature !== undefined && temperature !== null) body.temperature = temperature;
  }
  if (toolList) body.tools = toolList;
  if (choice !== undefined) body.tool_choice = choice;

  // profile 参数顶层浅覆盖（与站点 onPayload 一致）
  Object.assign(body, params);
  return { url, headers, body, protocol };
}

// ---- 响应归一化 ----
const readUsage = (data) => {
  const u = data && data.usage;
  if (!u) return null;
  const promptTokens = Number(u.prompt_tokens ?? u.input_tokens) || 0;
  const completionTokens = Number(u.completion_tokens ?? u.output_tokens) || 0;
  return (promptTokens || completionTokens) ? { promptTokens, completionTokens } : null;
};

// 把各家的 reasoning 形状统一成字符串：字符串 / {text|thinking|content} / 内容块数组
const textValue = (v) => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textValue).join('');
  if (v && typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.thinking === 'string') return v.thinking;
    if (typeof v.content === 'string') return v.content;
    if (Array.isArray(v.content)) return v.content.map(textValue).join('');
    if (Array.isArray(v.summary)) return v.summary.map(textValue).join('');
  }
  return '';
};

const pickReasoning = (...vals) => {
  for (const v of vals) {
    const t = textValue(v);
    if (t) return t;
  }
  return '';
};

// OpenRouter 的 reasoning_details：只取可见文本/摘要，不碰加密签名
const reasoningFromDetails = (details) => {
  if (!Array.isArray(details)) return '';
  return details.map((d) => {
    if (typeof d === 'string') return d;
    if (!d || typeof d !== 'object') return '';
    if (typeof d.text === 'string') return d.text;
    if (typeof d.summary === 'string') return d.summary;
    return textValue(d.summary || d.content);
  }).join('');
};

// 统一出口：{ content, reasoning, toolCalls:[{id,name,args,argsRaw}], finishReason, usage, truncated }
export function parseResponse(data, protocol) {
  const p = protocol || DEFAULT_PROTOCOL;
  let content = '';
  let reasoning = '';
  let toolCalls = [];
  let finishReason = '';
  let truncated = false;

  if (p === P_ANTHROPIC) {
    for (const block of (data && Array.isArray(data.content) ? data.content : [])) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') content += String(block.text || '');
      else if (block.type === 'thinking') reasoning += String(block.thinking || '');
      else if (block.type === 'redacted_thinking') reasoning += '[Reasoning redacted]';
      else if (block.type === 'tool_use') {
        toolCalls.push({ id: String(block.id || ''), name: String(block.name || ''), args: safeArgs(block.input), argsRaw: JSON.stringify(block.input == null ? {} : block.input) });
      }
    }
    finishReason = String((data && data.stop_reason) || '');
    truncated = finishReason === 'max_tokens';
  } else if (p === P_RESPONSES) {
    for (const item of (data && Array.isArray(data.output) ? data.output : [])) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'message') {
        for (const c of (Array.isArray(item.content) ? item.content : [])) {
          if (c && c.type === 'output_text') content += String(c.text || '');
        }
      } else if (item.type === 'reasoning') {
        let summary = '';
        for (const s of (Array.isArray(item.summary) ? item.summary : [])) {
          if (s && typeof s.text === 'string') summary += s.text;
        }
        reasoning += summary;
        // summary 缺失时，部分网关把完整推理放在 content[].reasoning_text
        if (!summary) {
          for (const c of (Array.isArray(item.content) ? item.content : [])) {
            if (c && (c.type === 'reasoning_text' || c.type === 'text')) reasoning += String(c.text || '');
          }
        }
      } else if (item.type === 'function_call') {
        const raw = String(item.arguments == null ? '{}' : item.arguments);
        toolCalls.push({ id: String(item.call_id || item.id || ''), name: String(item.name || ''), args: safeArgs(raw), argsRaw: raw });
      }
    }
    if (!content && data && typeof data.output_text === 'string') content = data.output_text;
    const status = String((data && data.status) || '');
    const reason = String(((data && data.incomplete_details) || {}).reason || '');
    truncated = status === 'incomplete' && reason === 'max_output_tokens';
    finishReason = truncated ? 'length' : (status || '');
  } else {
    const choice = (data && data.choices && data.choices[0]) || {};
    const message = choice.message || {};
    content = typeof message.content === 'string' ? message.content : textOf(message.content);
    if (!content && typeof choice.text === 'string') content = choice.text;
    // 字段优先级：reasoning_content → reasoning → reasoning_text → thinking → reasoning_details
    reasoning = pickReasoning(message.reasoning_content, message.reasoning, message.reasoning_text, message.thinking);
    if (!reasoning) reasoning = reasoningFromDetails(message.reasoning_details);
    toolCalls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((tc) => {
      const fn = (tc && tc.function) || {};
      const raw = String(fn.arguments == null ? '{}' : fn.arguments);
      return { id: String(tc.id || ''), name: String(fn.name || ''), args: safeArgs(raw), argsRaw: raw };
    });
    finishReason = String(choice.finish_reason || '');
    truncated = finishReason === 'length';
  }

  // 无条件剥 think 框（有些端点把思考直接内联在正文里，且没有 reasoning 字段）
  const split = splitThink(content);
  if (split.think) reasoning = [reasoning, split.think].filter(Boolean).join('\n');
  content = split.result;

  return { content, reasoning, toolCalls, finishReason, usage: readUsage(data), truncated };
}