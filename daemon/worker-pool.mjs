// daemon/worker-pool.mjs —— 端点池：单池数据模型 + 停用 + 选择解析 + 扩展配置 + 内置预设（零依赖纯函数）
// 规格：docs/cleanroom/spec-15-worker-pool-roles.md
//
// 数据模型（config）：
//   workers      [{ id, model, endpoint, key, concurrency, profile:{id,values}, authType, presetId, threshold, generation, request, agent }]
//   workerOff    { [id]: true }                          停用：不出现在选择下拉/调度池，UI 灰显
//   llm.workerId              翻译端点（空 = 第一个启用端点）
//   agent.llm.workerId        Agent/术语端点（空 = 第一个启用端点）
//   workspace.workerId        工作区覆盖（空 = 跟随翻译设置）
//   workerRoles               旧版「用途」映射，仅兼容保留，已不参与任何逻辑
// 旧的 config.agent.workers 只在迁移时读一次，之后不再有「独立助手池」这回事。

import { normalizeProfile } from './llm-protocol.mjs';

export const POOL_WORKER_ID = '__pool__';

const hasOwn = (obj, k) => Boolean(obj && Object.prototype.hasOwnProperty.call(obj, k));
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

const normConcurrency = (v) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(100, n) : 1;
};

const nonNegInt = (v, dflt = 0) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

const clampFloat = (v, min, max, dflt) => {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.round(Math.min(max, Math.max(min, n)) * 1000) / 1000;
};

const SPEED_LEVELS = new Set(['DEFAULT', 'STANDARD', 'FAST', 'ULTRAFAST']);

// 多行 API Key 拆分/掩码（每行一个 Key，轮询由 scheduler 负责）
export function parseApiKeys(raw) {
  return String(raw == null ? '' : raw)
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

const maskSingleKey = (k) => {
  const s = String(k || '');
  if (s === '') return '';
  return s.length <= 8 ? s.slice(0, 2) + '…' : s.slice(0, 4) + '…' + s.slice(-2);
};

export function maskApiKeyValue(raw) {
  const s = String(raw == null ? '' : raw);
  if (!s) return '';
  const keys = parseApiKeys(s);
  if (keys.length <= 1) return maskSingleKey(keys[0] || s.trim());
  return keys.map(maskSingleKey).join('\n');
}

export function normalizeThreshold(t) {
  const src = t && typeof t === 'object' ? t : {};
  return {
    inputTokenLimit: nonNegInt(src.inputTokenLimit, 0),
    outputTokenLimit: nonNegInt(src.outputTokenLimit, 0),
    concurrencyLimit: nonNegInt(src.concurrencyLimit, 0),
    rpmLimit: nonNegInt(src.rpmLimit, 0),
  };
}

export function normalizeGeneration(g) {
  const src = g && typeof g === 'object' ? g : {};
  return {
    temperature: clampFloat(src.temperature, 0, 2, 0.95),
    temperatureEnable: src.temperatureEnable === true,
    topP: clampFloat(src.topP, 0, 1, 0.95),
    topPEnable: src.topPEnable === true,
  };
}

export function normalizeRequestCfg(r) {
  const src = r && typeof r === 'object' ? r : {};
  const spd = String(src.speedLevel || '').toUpperCase();
  return {
    speedLevel: SPEED_LEVELS.has(spd) ? spd : 'DEFAULT',
    extraHeaders: isPlainObj(src.extraHeaders) ? { ...src.extraHeaders } : {},
    extraHeadersEnable: src.extraHeadersEnable === true,
    extraBody: isPlainObj(src.extraBody) ? { ...src.extraBody } : {},
    extraBodyEnable: src.extraBodyEnable === true,
  };
}

export function normalizeAgentCfg(a) {
  const src = a && typeof a === 'object' ? a : {};
  const contextWindow = nonNegInt(src.contextWindow, 0);
  let maxOutputTokens = nonNegInt(src.maxOutputTokens, 0);
  if (contextWindow > 0 && maxOutputTokens >= contextWindow) {
    maxOutputTokens = Math.max(0, contextWindow - 1);
  }
  return { contextWindow, maxOutputTokens };
}

const isAcpWorker = (w, profile) =>
  Boolean((profile && profile.id === 'antigravity-acp') || (w && w.profile && w.profile.id === 'antigravity-acp'));

// 单个 worker 归一化：补齐扩展配置，裁掉未知字段（workerOff 不在这里）
export const normalizeWorker = (w, index = 0) => {
  const src = w && typeof w === 'object' ? w : {};
  const profile = normalizeProfile(src.profile);
  const authType = src.authType === 'oauth' ? 'oauth' : 'api_key';
  const rawEndpoint = String(src.endpoint || '');
  const endpoint = (authType === 'oauth' && !rawEndpoint) ? 'https://api.openai.com/v1' : rawEndpoint;
  return {
    id: String(src.id || `w${index}`),
    model: String(src.model || ''),
    endpoint,
    key: authType === 'oauth' ? '' : String(src.key || ''),
    concurrency: normConcurrency(src.concurrency),
    profile,
    authType,
    presetId: String(src.presetId || ''),
    threshold: normalizeThreshold(src.threshold),
    generation: normalizeGeneration(src.generation),
    request: normalizeRequestCfg(src.request),
    agent: normalizeAgentCfg(src.agent),
  };
};

export function normalizeWorkers(list) {
  return (Array.isArray(list) ? list : [])
    .filter((w) => w && (w.endpoint || isAcpWorker(w) || w.authType === 'oauth'))
    .map(normalizeWorker);
}

const normalizeOffMap = (raw, ids) => {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const id of ids) if (src[id] === true) out[id] = true;
  return out;
};

// 带停用标记的完整视图（设置页与工作区卡片都读这个）
export function poolView(workers, off) {
  const list = normalizeWorkers(workers);
  const ids = list.map((w) => w.id);
  const o = normalizeOffMap(off, ids);
  return list.map((w) => ({ ...w, off: o[w.id] === true }));
}

// 调度器池：所有未停用端点（两个调度器拿同一份；具体用哪个由调用点 workerId 决定）
export function poolEnabled(workers, off) {
  return poolView(workers, off)
    .filter((w) => !w.off)
    .map((w) => {
      const { off: _ignored, ...rest } = w;
      return rest;
    });
}

// 按候选顺序取第一个「存在且未停用」的 id；都不命中则第一个启用端点；池空返回 ''
export function resolveWorkerId(workers, off, ...candidates) {
  const list = poolEnabled(workers, off);
  for (const c of candidates) {
    const id = String(c == null ? '' : c);
    if (id && list.some((w) => w.id === id)) return id;
  }
  return list.length > 0 ? list[0].id : '';
}

// 端点计数（设置页凭据摘要 / CLI status 用）
export function poolSummary(workers, off) {
  const view = poolView(workers, off);
  const offCount = view.filter((w) => w.off).length;
  return { total: view.length, enabled: view.length - offCount, off: offCount };
}

// 三个用途的生效选择（工作区空/失效 = 跟随翻译设置）
export function resolveSelections({ workers, off, llm, agentLlm, workspace } = {}) {
  const ids = poolEnabled(workers, off).map((w) => w.id);
  const pick = (id) => {
    const s = String(id == null ? '' : id);
    return ids.includes(s) ? s : (ids[0] || '');
  };
  const translate = pick(llm && llm.workerId);
  const agent = pick(agentLlm && agentLlm.workerId);
  const wsRaw = String((workspace && workspace.workerId) || '');
  const workspaceOverride = (ids.includes(wsRaw) || (wsRaw === POOL_WORKER_ID && ids.length > 0)) ? wsRaw : '';
  return { translate, agent, workspace: workspaceOverride || translate, workspaceOverride };
}

/**
 * 一次性迁移（幂等）：旧「翻译池 + 可选助手池」→ 单池。
 * 助手池独有的 worker 追加进池；旧 workerRoles 不再生成（已废弃）。
 */
export function migratePool({ workers, agentWorkers } = {}) {
  const base = normalizeWorkers(workers);
  const extra = normalizeWorkers(agentWorkers);
  const baseIds = new Set(base.map((w) => w.id));
  const merged = [...base];
  for (const w of extra) if (!baseIds.has(w.id)) merged.push(w);
  return { workers: merged, off: {}, changed: true };
}

/**
 * /auth 全量覆盖：站点清单为准，但按 id 沿用 daemon 侧自己维护的东西。
 * profile/concurrency 跟随站点推送（站点 GPT 工作区才是它们的出处），
 * 但同一 profile id 时 values 按 key 合并——站点默认档不带 reasoning_effort/
 * thinking_format，全量替换会把 daemon 本地思考设置抹掉；
 * 同时也保留 daemon 侧维护的 authType/presetId/threshold/generation/request/agent。
 */
export function mergeAuthWorkers({ incoming, existing, off }) {
  const prev = new Map(normalizeWorkers(existing).map((w) => [w.id, w]));
  const prevOff = off && typeof off === 'object' ? off : {};
  const workers = normalizeWorkers(incoming).map((w) => {
    const old = prev.get(w.id);
    if (!old) return w;
    const mergedProfile = old.profile.id === w.profile.id
      ? normalizeProfile({ id: w.profile.id, values: { ...old.profile.values, ...w.profile.values } })
      : w.profile;
    return {
      ...w,
      profile: mergedProfile,
      authType: old.authType,
      presetId: old.presetId,
      threshold: old.threshold,
      generation: old.generation,
      request: old.request,
      agent: old.agent,
    };
  });
  const nextOff = {};
  for (const w of workers) if (prevOff[w.id] === true) nextOff[w.id] = true;
  return { workers, off: nextOff, prev };
}

/**
 * 设置页保存合并：按 id 继承 key（留空或仍是掩码 = 沿用同 id 的既有明文），
 * 并保留 concurrency/profile 与扩展设置（未显式传入时沿用旧值）。
 */
export function mergeSavedWorkers({ incoming, existing, off, workerOff, magpieKey = '' } = {}) {
  const prev = new Map(normalizeWorkers(existing).map((w) => [w.id, w]));
  const rawById = new Map();
  (Array.isArray(incoming) ? incoming : []).forEach((raw, i) => {
    if (raw && typeof raw === 'object') rawById.set(String(raw.id || `w${i}`), raw);
  });
  const prevOff = off && typeof off === 'object' ? off : {};
  const workers = normalizeWorkers(incoming).map((w) => {
    const old = prev.get(w.id);
    const raw = rawById.get(w.id);
    const key = String((w && w.key) || '');
    const needInherit = key === '' || key.includes('…');
    if (!old) {
      if (w.authType === 'oauth') return w;
      if (needInherit && raw) {
        if (raw.copyKeyFrom) {
          const srcId = String(raw.copyKeyFrom);
          const batchSrc = rawById.get(srcId);
          const batchKey = String((batchSrc && batchSrc.key) || '');
          if (batchKey && !batchKey.includes('…')) return { ...w, key: batchKey };
          const src = prev.get(srcId);
          if (src && src.key) return { ...w, key: src.key };
        }
        if (raw.useMagpieKey === true && magpieKey) {
          return { ...w, key: String(magpieKey) };
        }
      }
      return w;
    }
    const hasProfile = hasOwn(raw, 'profile');
    let nextKey = key;
    if (needInherit) {
      if (old.key) nextKey = old.key;
      else if (raw && raw.useMagpieKey === true && magpieKey) nextKey = String(magpieKey);
    }
    return {
      ...w,
      key: (hasOwn(raw, 'authType') ? w.authType : old.authType) === 'oauth' ? '' : nextKey,
      // 请求明确带了 profile（含默认档 {id:''}）就用请求值；没带才沿用旧值
      profile: hasProfile ? w.profile : (old.profile || { id: '', values: {} }),
      concurrency: w.concurrency || old.concurrency || 1,
      authType: hasOwn(raw, 'authType') ? w.authType : old.authType,
      presetId: hasOwn(raw, 'presetId') ? w.presetId : old.presetId,
      threshold: hasOwn(raw, 'threshold') ? w.threshold : old.threshold,
      generation: hasOwn(raw, 'generation') ? w.generation : old.generation,
      request: hasOwn(raw, 'request') ? w.request : old.request,
      agent: hasOwn(raw, 'agent') ? w.agent : old.agent,
    };
  });
  const srcOff = workerOff && typeof workerOff === 'object' ? workerOff : prevOff;
  const nextOff = {};
  for (const w of workers) if (srcOff[w.id] === true) nextOff[w.id] = true;
  return { workers, off: nextOff };
}

// 工作区「测试」用的定位：包含停用与 ACP 等条目（test 不走轮转池）
export function findWorker(workers, id) {
  return normalizeWorkers(workers).find((w) => w.id === String(id || '')) || null;
}

// ---- 内置预设（对齐 LinguaGacha built-in preset_model_builtin.json，适配本仓库协议 ID） ----
const makePreset = ({ presetId, id, desc = '', model, endpoint, key = '', profile, authType = 'api_key', threshold }) => ({
  presetId,
  id,
  desc,
  model,
  endpoint,
  key,
  concurrency: 1,
  profile,
  authType,
  threshold: normalizeThreshold(threshold),
  generation: normalizeGeneration(),
  request: normalizeRequestCfg(),
  agent: normalizeAgentCfg(),
});

export const BUILTIN_PRESETS = Object.freeze([
  makePreset({
    presetId: 'preset-chatgpt',
    id: 'ChatGPT',
    desc: '通过 ChatGPT OAuth 订阅登录直连 OpenAI Responses API',
    authType: 'oauth',
    profile: { id: 'openai-responses', values: { reasoning_effort: 'none' } },
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
  }),
  makePreset({
    presetId: 'preset-antigravity',
    id: 'Antigravity',
    desc: '通过本机 Antigravity CLI（agy acp）调用官方大模型',
    profile: { id: 'antigravity-acp', values: {} },
    endpoint: '',
    model: 'gemini-2.5-pro',
  }),
  makePreset({
    presetId: 'preset-google',
    id: 'Google Gemini',
    desc: 'Google Gemini 原生 Generative Language API（v1beta）',
    profile: { id: 'google-native', values: { thinking_budget: 0 } },
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
  }),
  makePreset({
    presetId: 'preset-openai',
    id: 'OpenAI',
    desc: 'OpenAI Chat Completions 官方端点',
    profile: { id: 'openai', values: { reasoning_effort: 'minimal' } },
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-5-mini',
  }),
  makePreset({
    presetId: 'preset-deepseek',
    id: 'DeepSeek',
    desc: 'DeepSeek 官方 Chat 接口（含思考模式控制）',
    profile: { id: 'deepseek', values: { reasoning_effort: 'none' } },
    endpoint: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  }),
  makePreset({
    presetId: 'preset-anthropic',
    id: 'Anthropic',
    desc: 'Anthropic Claude Messages 官方端点',
    profile: { id: 'anthropic', values: {} },
    endpoint: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
  }),
  makePreset({
    presetId: 'preset-sakura',
    id: 'SakuraLLM',
    desc: '本地 SakuraLLM / llama.cpp 兼容服务（免密）',
    profile: { id: '', values: {} },
    endpoint: 'http://127.0.0.1:8080/v1',
    key: 'no_key_required',
    model: 'no_model_required',
    threshold: { inputTokenLimit: 384, outputTokenLimit: 768, concurrencyLimit: 0, rpmLimit: 0 },
  }),
  makePreset({
    presetId: 'preset-zhipu',
    id: '智谱',
    desc: '智谱开放平台 GLM 系列（含思考参数兼容）',
    profile: { id: '', values: { thinking_format: 'zai', reasoning_effort: 'none' } },
    endpoint: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.7',
  }),
  makePreset({
    presetId: 'preset-aliyun',
    id: '阿里云',
    desc: '阿里云百炼 Qwen 系列（OpenAI 兼容模式）',
    profile: { id: '', values: { thinking_format: 'qwen', reasoning_effort: 'none' } },
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-plus',
  }),
  makePreset({
    presetId: 'preset-moonshot',
    id: '月之暗面',
    desc: 'Moonshot Kimi 系列',
    profile: { id: '', values: { thinking_format: 'deepseek', reasoning_effort: 'none' } },
    endpoint: 'https://api.moonshot.cn/v1',
    model: 'kimi-k2',
  }),
  makePreset({
    presetId: 'preset-volcengine',
    id: '火山引擎',
    desc: '火山方舟 Doubao 系列（Responses 接口）',
    profile: { id: 'openai-responses', values: { reasoning_effort: 'none' } },
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seed-1-6',
  }),
]);

export function findBuiltinPreset(presetId) {
  const pid = String(presetId || '').trim();
  return BUILTIN_PRESETS.find((p) => p.presetId === pid) || null;
}

export function resetWorkerToPreset(worker, presetId) {
  const w = normalizeWorker(worker || {});
  const pid = String(presetId || w.presetId || '').trim();
  const preset = findBuiltinPreset(pid);
  if (!preset) return null;
  const nextKey = (preset.authType === 'oauth' || preset.key === 'no_key_required')
    ? (preset.authType === 'oauth' ? '' : preset.key)
    : (w.key || preset.key || '');
  return normalizeWorker({
    ...preset,
    id: w.id,
    key: nextKey,
  });
}
