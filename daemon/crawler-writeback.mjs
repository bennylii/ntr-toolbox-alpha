// daemon/crawler-writeback.mjs —— 把爬虫抓到的源站数据写回站点（原创实现，行为对齐旧 GPT 工作区）
//
// 契约（auto-novel 站点）：
// - POST/PUT /api/novel/{provider}/{novel}
// - POST/PUT /api/novel/{provider}/{novel}/chapter/{chapterId}
// 目录规则：非 sync 模式只允许“仅追加”；不允许缩短/改动已有条目；空目录拒绝。
// 章节规则：sync 模式先 PUT、404/章节不存在再 POST；非 sync 直接 POST，章节已存在视为跳过。

const detailOf = (res) => String((res && res.text) || '').trim().slice(0, 200);
const isStatus = (res, code) => Number(res && res.status) === Number(code);
const includesAny = (res, words) => words.some((word) => detailOf(res).includes(word));

export function toNovelBody(meta) {
  return {
    title: String(meta && meta.title || ''),
    authors: (Array.isArray(meta && meta.authors) ? meta.authors : []).map((author) => ({
      name: String(author && author.name || ''),
      link: author && author.link != null ? String(author.link) : null,
    })),
    type: meta && meta.type,
    attentions: Array.isArray(meta && meta.attentions) ? [...meta.attentions] : [],
    keywords: Array.isArray(meta && meta.keywords) ? [...meta.keywords] : [],
    points: meta && meta.points != null ? Number(meta.points) : null,
    totalCharacters: Number(meta && meta.totalCharacters) || 0,
    introduction: String(meta && meta.introduction || ''),
    toc: (Array.isArray(meta && meta.toc) ? meta.toc : []).map((item) => ({
      title: String(item && item.title || ''),
      chapterId: item && item.chapterId != null ? String(item.chapterId) : null,
      createAt: item && item.createAt != null ? String(item.createAt) : null,
    })),
  };
}

// 站点返回的小说 → 与 toNovelBody 同形（toc 的 createAt 支持 epoch 秒或 ISO 字符串）
export function currentNovelBody(novel) {
  if (!novel) return null;
  const isoOf = (value) => {
    if (value == null || value === '') return null;
    const n = Number(value);
    const date = Number.isFinite(n) ? new Date(n * 1000) : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  return {
    title: String(novel.titleJp || novel.title || ''),
    authors: (Array.isArray(novel.authors) ? novel.authors : []).map((author) => ({
      name: String(author && author.name || ''),
      link: author && author.link != null ? String(author.link) : null,
    })),
    type: novel.type,
    attentions: Array.isArray(novel.attentions) ? [...novel.attentions] : [],
    keywords: Array.isArray(novel.keywords) ? [...novel.keywords] : [],
    points: novel.points != null ? Number(novel.points) : null,
    totalCharacters: Number(novel.totalCharacters) || 0,
    introduction: String(novel.introductionJp || novel.introduction || ''),
    toc: (Array.isArray(novel.toc) ? novel.toc : []).map((item) => ({
      title: String(item && (item.titleJp != null ? item.titleJp : item.title) || ''),
      chapterId: item && item.chapterId != null ? String(item.chapterId) : null,
      createAt: item && item.createAt != null ? isoOf(item.createAt) : null,
    })),
  };
}

const sameTocItem = (a, b) => Boolean(a && b)
  && String(a.title || '') === String(b.title || '')
  && String(a.chapterId == null ? '' : a.chapterId) === String(b.chapterId == null ? '' : b.chapterId)
  && String(a.createAt == null ? '' : a.createAt) === String(b.createAt == null ? '' : b.createAt);

// 独立实现：返回 unchanged | append-only | existing-updated
export function classifyTocUpdate(currentToc = [], newToc = []) {
  const current = Array.isArray(currentToc) ? currentToc : [];
  const next = Array.isArray(newToc) ? newToc : [];
  const currentChapters = current.filter((item) => item && item.chapterId != null);
  const currentIds = new Set(currentChapters.map((item) => String(item.chapterId)));
  const nextExisting = next.filter((item) => item && item.chapterId != null && currentIds.has(String(item.chapterId)));
  if (currentChapters.length !== nextExisting.length) return 'existing-updated';
  for (let i = 0; i < currentChapters.length; i += 1) {
    if (!sameTocItem(currentChapters[i], nextExisting[i])) return 'existing-updated';
  }
  // 顺序：旧目录必须作为新目录的子序列出现
  let cursor = 0;
  for (const item of next) {
    if (cursor < current.length && sameTocItem(current[cursor], item)) cursor += 1;
  }
  if (cursor !== current.length) return 'existing-updated';
  const hasNewChapter = next.some((item) => item && item.chapterId != null && !currentIds.has(String(item.chapterId)));
  return hasNewChapter ? 'append-only' : 'unchanged';
}

const sameNovel = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function writeNovelMetadata({ client, providerId, novelId, meta, sync = false }) {
  const body = toNovelBody(meta);
  if (body.toc.length === 0) return { action: 'skipped', reason: '源站目录为空' };
  const currentResult = await client.getNovelResult(providerId, novelId);
  if (!currentResult.exists) {
    const res = await client.createNovel(providerId, novelId, body);
    if (res.ok) return { action: 'created', status: res.status };
    if (isStatus(res, 400) && includesAny(res, ['小说已存在'])) {
      const current = await client.getNovelResult(providerId, novelId);
      if (!current.exists) return { action: 'error', status: res.status, reason: detailOf(res) || '创建失败' };
      return writeNovelUpdate({ client, providerId, novelId, body, current: current.novel, sync });
    }
    return { action: 'error', status: res.status, reason: detailOf(res) || `HTTP ${res.status}` };
  }
  return writeNovelUpdate({ client, providerId, novelId, body, current: currentResult.novel, sync });
}

async function writeNovelUpdate({ client, providerId, novelId, body, current, sync }) {
  const currentBody = currentNovelBody(current);
  if (currentBody && sameNovel(body, currentBody)) return { action: 'unchanged' };
  if (currentBody) {
    const currentCount = currentBody.toc.filter((item) => item.chapterId != null).length;
    const nextCount = body.toc.filter((item) => item.chapterId != null).length;
    if (!sync && nextCount < currentCount) {
      return { action: 'skipped', reason: `源站目录更短（${nextCount} < ${currentCount}）` };
    }
    if (!sync) {
      const kind = classifyTocUpdate(currentBody.toc, body.toc);
      if (kind === 'existing-updated') return { action: 'skipped', reason: '已有目录条目发生变化，非 sync 模式仅允许新增' };
      if (kind === 'unchanged') return { action: 'skipped', reason: '没有新增章节' };
    }
  }
  const res = await client.updateNovel(providerId, novelId, body);
  if (res.ok) return { action: 'updated', status: res.status };
  return { action: 'error', status: res.status, reason: detailOf(res) || `HTTP ${res.status}` };
}

export async function writeChapterSource({ client, providerId, novelId, chapterId, paragraphs, force = false }) {
  const body = { paragraphs: Array.isArray(paragraphs) ? paragraphs.map((p) => String(p == null ? '' : p)) : [] };
  if (force) {
    const put = await client.updateChapter(providerId, novelId, chapterId, body);
    if (put.ok) return { action: 'updated', status: put.status };
    if (isStatus(put, 404) || includesAny(put, ['章节不存在'])) {
      const post = await client.createChapter(providerId, novelId, chapterId, body);
      if (post.ok) return { action: 'created', status: post.status };
      return { action: 'error', status: post.status, reason: detailOf(post) || `HTTP ${post.status}` };
    }
    return { action: 'error', status: put.status, reason: detailOf(put) || `HTTP ${put.status}` };
  }
  const post = await client.createChapter(providerId, novelId, chapterId, body);
  if (post.ok) return { action: 'created', status: post.status };
  if (isStatus(post, 400) && includesAny(post, ['章节已存在'])) return { action: 'exists', status: post.status };
  return { action: 'error', status: post.status, reason: detailOf(post) || `HTTP ${post.status}` };
}
