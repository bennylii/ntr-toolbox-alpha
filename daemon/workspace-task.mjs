// daemon/workspace-task.mjs —— 旧站点工作区任务串解析、目标筛选、快照归一化（纯函数）
// 语义锚点（auto-novel c11cdbfe）：
// - TranslateTaskDescriptor.parse: web/{provider}/{id}、wenku/{id}/{volume}、local|personal|personal2/{volume}
// - TranslateWeb: 剔除无 chapterId → filter 后下标 slice(start,end) → level 过滤
// - TranslateWenku: 任务本身已限定卷，旧实现忽略 start/end
// 这里不碰 localStorage / 网络，便于单测与 daemon 两侧复用。
import crypto from 'node:crypto';

export const DEFAULT_END_INDEX = 65535;
export const WORKSPACE_LEVELS = ['normal', 'expire', 'all'];
// auto-novel/packages/crawler 的六个 web provider；浏览器爬虫任务只支持这些源站。
export const CRAWLER_PROVIDERS = ['syosetu', 'kakuyomu', 'novelup', 'hameln', 'alphapolis', 'pixiv'];

const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const toBool = (value) => String(value) === 'true';

// 解析旧工作区任务串。返回 supported=false 的任务只做镜像，不进入 daemon 执行队列。
export function parseWorkspaceTask(task) {
  const raw = String(task == null ? '' : task).trim();
  if (raw === '') throw new Error('任务串为空');
  const hashAt = raw.indexOf('#');
  const withoutHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const queryAt = withoutHash.indexOf('?');
  const pathPart = queryAt >= 0 ? withoutHash.slice(0, queryAt) : withoutHash;
  const queryPart = queryAt >= 0 ? withoutHash.slice(queryAt + 1) : '';
  const parts = pathPart.split('/').filter(Boolean);
  const query = new URLSearchParams(queryPart);

  let type = '';
  let providerId = '';
  let novelId = '';
  let volumeId = '';
  let bookKey = '';
  let supported = true;
  let reason = '';

  if (parts[0] === 'web' && parts.length >= 3) {
    type = 'web';
    providerId = parts[1];
    novelId = parts[2];
    bookKey = `web:${providerId}/${novelId}`;
  } else if (parts[0] === 'wenku' && parts.length >= 3) {
    type = 'wenku';
    novelId = parts[1];
    try { volumeId = decodeURIComponent(parts[2]); } catch { volumeId = parts[2]; }
    bookKey = `wenku:${novelId}`;
  } else if ((parts[0] === 'local' || parts[0] === 'personal' || parts[0] === 'personal2') && parts.length >= 2) {
    type = 'local';
    try { volumeId = decodeURIComponent(parts[1]); } catch { volumeId = parts[1]; }
    supported = false;
    reason = '浏览器本地小说（IndexedDB），daemon 不可执行';
  } else {
    throw new Error(`无法解析任务串：${raw.slice(0, 120)}`);
  }

  const rawLevel = query.get('level') || '';
  let level = rawLevel || 'all';
  let warning = '';
  const syncSource = rawLevel === 'sync';
  if (level === 'sync') {
    // 源文同步/强制覆盖由 syncSource 驱动；译文档位仍按 expire（已有当前术语表译文跳过）。
    level = 'expire';
    warning = 'sync 档：源文强制同步，译文按 expire 选择';
  }
  if (!WORKSPACE_LEVELS.includes(level)) level = 'all';

  const startIndex = Math.max(0, toInt(query.get('startIndex'), 0));
  const endIndex = Math.max(startIndex, toInt(query.get('endIndex'), DEFAULT_END_INDEX));
  const forceMetadata = toBool(query.get('forceMetadata'));
  const useBrowserCrawler = toBool(query.get('useBrowserCrawler'));
  if (useBrowserCrawler && type === 'web' && !CRAWLER_PROVIDERS.includes(providerId)) {
    supported = false;
    reason = `浏览器爬虫不支持源站 ${providerId || '（空）'}`;
  }

  return {
    task: raw,
    type,
    providerId,
    novelId,
    volumeId,
    bookKey,
    level,
    rawLevel,
    syncSource,
    startIndex,
    endIndex,
    forceMetadata,
    useBrowserCrawler,
    supported,
    reason,
    warning,
  };
}

// 旧 TranslateWeb/Wenku 的 level 过滤（undefined = 从未翻译；不等于当前 glossary = 过期）。
export function levelWanted(item, level, currentGlossaryUuid) {
  const uuid = item ? item.glossaryUuid : undefined;
  if (level === 'normal') return uuid === undefined;
  if (level === 'expire') return uuid === undefined || uuid !== currentGlossaryUuid;
  return true;
}

// 单个 translate-v2 task（web 全书；wenku 单卷）→ 本次要跑的章节。
// 返回项带 tocIndex（过滤后、切片前的绝对位置），供断点/日志使用。
export function selectTargets(toc, options = {}) {
  const { level = 'expire', glossaryUuid = '', kind = 'web', startIndex = 0, endIndex = DEFAULT_END_INDEX, volumeId = '' } = options;
  const items = (Array.isArray(toc) ? toc : [])
    .filter((item) => item && item.chapterId !== undefined && item.chapterId !== null && String(item.chapterId) !== '')
    .map((item, tocIndex) => ({ ...item, tocIndex }));
  // 旧 TranslateWeb 先切片再按 level 过滤；wenku 旧实现忽略区间。
  const ranged = kind === 'wenku' ? items : items.slice(startIndex, endIndex);
  return ranged
    .filter((item) => levelWanted(item, level, glossaryUuid))
    .map((item) => ({
      chapterId: item.chapterId,
      volumeId,
      // 这里存「本次任务使用的当前术语表版本」（断点续跑/进度落库用），不是该章上次用的 uuid
      glossaryUuid,
      titleJp: item.titleJp || item.title || '',
      tocIndex: item.tocIndex,
    }));
}

// 旧 TranslateJob.isFinished：finished >= total（不看 error）；新 pipeline 另有 finishAt。
export function isWorkspaceJobFinished(job) {
  if (!job) return false;
  if (Number(job.finishAt) > 0) return true;
  const p = job.progress || {};
  const total = Number(p.total);
  const finished = Number(p.finished);
  return Number.isFinite(total) && total > 0 && Number.isFinite(finished) && finished >= total;
}

const clampInt = (value, fallback = 0, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(n)));
};

// 浏览器推送的快照：只保留队列/进度需要的最小字段，杜绝 token/key/整章正文。
export function normalizeWorkspaceSnapshot(body, { maxJobs = 500, maxBytes = 1024 * 1024 } = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const normalizeList = (list) => {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      if (out.length >= maxJobs) break;
      if (!raw || typeof raw !== 'object') continue;
      const task = String(raw.task == null ? '' : raw.task).trim().slice(0, 2000);
      if (!task || seen.has(task)) continue;
      seen.add(task);
      const p = raw.progress && typeof raw.progress === 'object' ? raw.progress : {};
      out.push({
        task,
        description: String(raw.description == null ? '' : raw.description).slice(0, 300),
        createAt: clampInt(raw.createAt),
        finishAt: clampInt(raw.finishAt),
        progress: {
          finished: clampInt(p.finished),
          error: clampInt(p.error),
          total: clampInt(p.total),
        },
      });
    }
    return out;
  };
  const sourceJobs = Array.isArray(source.jobs) ? source.jobs : [];
  const sourceRecords = Array.isArray(source.records)
    ? source.records
    : (Array.isArray(source.uncompletedJobs) ? source.uncompletedJobs : []);
  const jobs = normalizeList(sourceJobs);
  const records = normalizeList(sourceRecords);
  const snapshot = {
    at: Date.now(),
    origin: String(source.origin == null ? '' : source.origin).slice(0, 200),
    page: String(source.page == null ? '' : source.page).slice(0, 200),
    auto: source.auto === true,
    readable: source.readable !== false,   // 油猴读不到存储键时显式 false：只更新镜像，不做墓碑对账
    workersCount: clampInt(source.workersCount, 0, 10000),
    uncompletedCount: clampInt(source.uncompletedCount, 0, 100000),
    truncated: source.truncated === true || sourceJobs.length > jobs.length || sourceRecords.length > records.length,
    jobs,
    records,
  };
  const encoded = JSON.stringify(snapshot);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) throw new Error(`工作区快照过大（>${maxBytes} 字节）`);
  snapshot.hash = crypto.createHash('sha1').update(encoded).digest('hex');
  return snapshot;
}
