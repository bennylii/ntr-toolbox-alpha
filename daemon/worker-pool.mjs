// daemon/worker-pool.mjs —— 端点池：单池数据模型 + 停用 + 选择解析 + 一次性迁移（零依赖纯函数）
// 规格：docs/cleanroom/spec-15-worker-pool-roles.md
//
// 数据模型（config）：
//   workers      [{ id, model, endpoint, key, concurrency, profile:{id,values} }]  唯一事实源
//   workerOff    { [id]: true }                          停用：不出现在选择下拉/调度池，UI 灰显
//   llm.workerId              翻译端点（空 = 第一个启用端点）
//   agent.llm.workerId        Agent/术语端点（空 = 第一个启用端点）
//   workspace.workerId        工作区覆盖（空 = 跟随翻译设置）
//   workerRoles               旧版「用途」映射，仅兼容保留，已不参与任何逻辑
// 旧的 config.agent.workers 只在迁移时读一次，之后不再有「独立助手池」这回事。

import { normalizeProfile } from './llm-protocol.mjs';

export const POOL_WORKER_ID = '__pool__';

const normConcurrency = (v) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(100, n) : 1;
};

// 单个 worker 归一化：补齐 concurrency/profile，裁掉未知字段（workerOff 不在这里）
export const normalizeWorker = (w, index = 0) => ({
  id: String((w && w.id) || `w${index}`),
  model: String((w && w.model) || ''),
  endpoint: String((w && w.endpoint) || ''),
  key: String((w && w.key) || ''),
  concurrency: normConcurrency(w && w.concurrency),
  profile: normalizeProfile(w && w.profile),
});

export function normalizeWorkers(list) {
  return (Array.isArray(list) ? list : []).filter((w) => w && w.endpoint).map(normalizeWorker);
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
    .map((w) => ({
      id: w.id, model: w.model, endpoint: w.endpoint, key: w.key, concurrency: w.concurrency, profile: w.profile,
    }));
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
 * thinking_format，全量替换会把 daemon 本地思考设置抹掉。
 * off 是 daemon 独有概念，只按 id 继承。
 */
export function mergeAuthWorkers({ incoming, existing, off }) {
  const prev = new Map(normalizeWorkers(existing).map((w) => [w.id, w]));
  const prevOff = off && typeof off === 'object' ? off : {};
  const workers = normalizeWorkers(incoming).map((w) => {
    const old = prev.get(w.id);
    if (!old || old.profile.id !== w.profile.id) return w;
    return { ...w, profile: normalizeProfile({ id: w.profile.id, values: { ...old.profile.values, ...w.profile.values } }) };
  });
  const nextOff = {};
  for (const w of workers) if (prevOff[w.id] === true) nextOff[w.id] = true;
  return { workers, off: nextOff, prev };
}

/**
 * 设置页保存合并：按 id 继承 key（留空或仍是掩码 = 沿用同 id 的既有明文），
 * 并保留 concurrency/profile。
 * workerOff 传了就以它为准（整池保存：false 也要能清掉旧停用状态）；
 * 没传才沿用已有 off（工作区页只提交单 id 的增量开关）。
 * 注意默认档 profile.id 是空串（falsy），不能拿 id 真假判断「有没有带 profile」。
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
    const hasProfile = raw && Object.prototype.hasOwnProperty.call(raw, 'profile');
    let nextKey = key;
    if (needInherit) {
      if (old.key) nextKey = old.key;
      else if (raw && raw.useMagpieKey === true && magpieKey) nextKey = String(magpieKey);
    }
    return {
      ...w,
      key: nextKey,
      // 请求明确带了 profile（含默认档 {id:''}）就用请求值；没带才沿用旧值
      profile: hasProfile ? w.profile : (old.profile || { id: '', values: {} }),
      concurrency: w.concurrency || old.concurrency || 1,
    };
  });
  const srcOff = workerOff && typeof workerOff === 'object' ? workerOff : prevOff;
  const nextOff = {};
  for (const w of workers) if (srcOff[w.id] === true) nextOff[w.id] = true;
  return { workers, off: nextOff };
}

// 工作区「测试」用的定位：包含停用与无端点的（test 不走轮转池）
export function findWorker(workers, id) {
  return normalizeWorkers(workers).find((w) => w.id === String(id || '')) || null;
}
