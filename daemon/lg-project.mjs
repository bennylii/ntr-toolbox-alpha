// daemon/lg-project.mjs —— LinguaGacha 工程文件（.lg）解析
// `.lg` 是 LinguaGacha 的工程库（SQLite）：`items(id, data)` 一行一个条目，`data` 是 JSON
// `{ src, dst, name_src, name_dst, extra_field, tag, file_type, file_path, status, skip_internal_filter, row }`；
// `meta(key, value)` 存工程级信息，其中 `remote_source` 是本工具推给 LG 的站点来源
// （`{origin, kind, provider_id, novel_id, url, title, asset_path, remote_hash, chapter_count}`）。
//
// 译文取值规则照抄 LG 自己的导出（`read_translation_for_generation` + `fill_duplicated_translations`）：
//   · `PROCESSED`               → 用 `dst`（含空串：译者有意留空）
//   · `DUPLICATED`（同文重复）  → 复用同组（file_path + src + 可见 name_src）首个 `PROCESSED` 的 dst
//   · 其余（NONE/ERROR/EXCLUDED/RULE_SKIPPED/LANGUAGE_SKIPPED）→ 回退 `src`
// 回退 `src` 而不是空串，是因为导入侧的 `convertSiteFormat` 要逐行比对空/非空模式：
// 铺空串会让整章被判「行错位」而拒绝，回退原文则只会计入「疑似未翻」，与 LG 导出的 txt 完全一致。
//
// 只读解析：调用方先把上传的文件落到 uploads/，这里以只读方式打开（不碰用户的 LG 工程）。
// 注意 WAL：LG 未正常关闭时最近条目可能还在 `-wal` 里；只上传主库文件会读到 checkpoint 之前的内容。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import {
  convertSiteFormat, convertSiteFormatLoose, collectChapters, buildSourceExport, manifestOf, fetchSiteExportLines,
} from './lg-align.mjs';

export const LG_PROJECT_VERSION = 1;
// 单个 .lg 的条目上限：正常工程 1~5 万行；超过说明不是（或不只是一本）工程的文本条目
export const LG_MAX_ITEMS = 500000;

const asText = (v) => String(v == null ? '' : v);
// 可见姓名 = 数组第 0 槽（LG `read_item_name_text`）；空名归一为 null
const nameText = (v) => {
  const s = Array.isArray(v) ? asText(v[0]) : asText(v);
  return s === '' ? null : s;
};

export function isLgProjectPath(p) {
  return /\.lg$/i.test(String(p || ''));
}

// 打开工程库并读出条目 + meta。返回：
//   { version, meta, items, lines:{src,dst}, stats, remote, warnings }
export function readLgProject(dbPath, { maxItems = LG_MAX_ITEMS } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) throw new Error(`文件不存在：${dbPath}`);
  const byteLen = fs.statSync(dbPath).size;
  // SQLite 魔数：拒掉把 txt 改名成 .lg 的情况（错误消息比 "file is not a database" 好懂）
  const head = Buffer.alloc(16);
  const fd = fs.openSync(dbPath, 'r');
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (head.toString('latin1', 0, 15) !== 'SQLite format 3') {
    throw new Error('不是 LinguaGacha 工程文件（.lg 应是 SQLite 库，文件头不是 "SQLite format 3"）');
  }

  const warnings = [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let meta = {};
  let rawItems = [];
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name));
    if (!tables.has('items')) throw new Error('不是 LinguaGacha 工程（缺少 items 表）');
    for (const row of db.prepare('SELECT key, value FROM meta').all()) {
      const v = row.value;
      // meta 里既有 JSON 值也有纯字符串（"JA"/"0.132.1"），能解析就解析，不能就原样留字符串
      try { meta[row.key] = JSON.parse(v); } catch { meta[row.key] = v; }
    }
    const count = db.prepare('SELECT COUNT(*) AS c FROM items').get();
    if (Number(count && count.c) > maxItems) {
      throw new Error(`工程条目 ${count.c} 条，超过上限 ${maxItems}（不是单本小说的 .lg？）`);
    }
    rawItems = db.prepare('SELECT id, data FROM items').all();
  } finally {
    db.close();
  }

  const items = [];
  let bad = 0;
  for (const row of rawItems) {
    let rec;
    try { rec = JSON.parse(row.data); } catch { bad += 1; continue; }
    if (!rec || typeof rec !== 'object') { bad += 1; continue; }
    const rowNo = Number(rec.row);
    items.push({
      id: Number(row.id) || 0,
      row: Number.isFinite(rowNo) ? rowNo : items.length,
      src: asText(rec.src),
      dst: asText(rec.dst),
      status: asText(rec.status) || 'NONE',
      filePath: asText(rec.file_path),
      nameSrc: nameText(rec.name_src),
    });
  }
  if (bad) warnings.push(`${bad} 条 items 的 data 不是合法 JSON，已跳过`);
  // 行号是「格式处理器提供的位置」，必须按 row 还原顺序（id 顺序在 LG 里通常一致，但不保证）
  items.sort((a, b) => (a.row - b.row) || (a.id - b.id));

  const dupKey = (it) => JSON.stringify([it.filePath, it.src, it.nameSrc]);
  // 同文重复：组内首个 PROCESSED 的 dst（LG `fill_duplicated_translations`：按库内 id 顺序取首个成果）
  const anchors = new Map();
  for (const it of items) {
    if (it.status !== 'PROCESSED') continue;
    const k = dupKey(it);
    if (!anchors.has(k)) anchors.set(k, it);
  }

  const srcLines = new Array(items.length);
  const dstLines = new Array(items.length);
  const stats = {
    items: items.length,
    processed: 0,
    duplicated: 0,
    duplicatedResolved: 0,
    fallbackSrc: 0,
    emptySrc: 0,
    files: 0,
  };
  const files = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    srcLines[i] = it.src;
    files.add(it.filePath);
    if (it.src.trim() === '') stats.emptySrc += 1;
    if (it.status === 'PROCESSED') {
      stats.processed += 1;
      dstLines[i] = it.dst;
      continue;
    }
    if (it.status === 'DUPLICATED') {
      stats.duplicated += 1;
      const anchor = anchors.get(dupKey(it));
      if (anchor) { dstLines[i] = anchor.dst; stats.duplicatedResolved += 1; continue; }
      // 组内没有已译锚点（译者把整组跳了）→ 与 LG 一致：回退原文
      dstLines[i] = it.src;
      stats.fallbackSrc += 1;
      continue;
    }
    dstLines[i] = it.src;
    if (it.src.trim() !== '') stats.fallbackSrc += 1;
  }
  stats.files = files.size;
  if (stats.files > 1) warnings.push(`工程含 ${stats.files} 个文件条目（只取第一个文件的行顺序，多文件工程请分开导入）`);

  const remote = parseRemoteSource(meta.remote_source);
  return {
    version: LG_PROJECT_VERSION,
    meta,
    items,
    lines: { src: srcLines, dst: dstLines },
    stats,
    remote,
    warnings,
    bytes: byteLen,
  };
}

// meta.remote_source（本工具推给 LG 的站点来源）→ 归一形状；缺失/非法返回 null
export function parseRemoteSource(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object') return null;
  const kind = asText(raw.kind || raw.type || '').toLowerCase();
  const providerId = asText(raw.provider_id || raw.providerId || '');
  const novelId = asText(raw.novel_id || raw.novelId || '');
  if (!novelId) return null;
  const key = kind === 'wenku' ? `wenku:${novelId}` : (providerId ? `web:${providerId}/${novelId}` : '');
  return {
    raw,
    kind: kind || 'web',
    providerId,
    novelId,
    key,
    url: asText(raw.url || ''),
    title: asText(raw.title || ''),
    assetPath: asText(raw.asset_path || ''),
    chapterCount: Number(raw.chapter_count) || 0,
    syncedAt: asText(raw.synced_at || ''),
  };
}

// 工程里的站点格式行数是否达到「看起来像站点导出」的判据（`############` 或 `# ` 标题行）
export function lgLooksLikeSiteFormat(lines) {
  const list = lines || [];
  return list.some((l) => String(l).trim() === '############') || list.some((l) => /^#\s/.test(String(l)));
}

// 章节标题行统计（诊断用）：`# ` 开头的行数与其中带正文的块数
export function lgChapterTitles(lines) {
  const heads = [];
  (lines || []).forEach((l, i) => { if (/^#\s/.test(String(l))) heads.push({ pos: i, title: String(l).replace(/^#\s*/, '').trim() }); });
  return heads;
}

// ---- 与导入链路对接：.lg → 契约 txt + 清单 ----
// .lg 里存的是站点「下载原文」（mode=jp）整本导出的逐行镜像：头部 → `############` → 简介 → 每章
// `# 标题` + 结构空行 + 逐段正文。因此这里不发明新格式，只做两件事：
//   ① 用站点当前目录（toc + chapter-task）建清单（契约：start/count/jpSha1）；
//   ② 把 .lg 的译文行折成契约行数组——优先拿 .lg 自带的原文（src）做对齐基准（零额外请求），
//      对不上再抓站点当前 mode=jp 导出（站点加更过章时 .lg 的原文必然缺行）。
// 返回 { lines, manifest, diagnostics, warnings } 或抛错（带 code 供端点分类）。
export async function prepareLgProjectImport({
  client, book, project, onProgress = null, countMismatch = 'fail',
} = {}) {
  const say = (m) => { try { onProgress && onProgress(m); } catch { } };
  const warnings = [...(project.warnings || [])];
  const remote = project.remote;

  // 来源校验：.lg 记的是哪本书，就只导入哪本书（别把别的书的译文灌进来）
  if (remote && remote.key && book && book.key && remote.key !== book.key) {
    const e = new Error(`这份 .lg 属于 ${remote.key}（${remote.title || remote.url || '未命名'}），与当前项目 ${book.key} 不一致（选错了工程文件？）`);
    e.code = 'lg_book_mismatch';
    throw e;
  }
  if (!remote) warnings.push('工程里没有 remote_source（不是本工具推给 LG 的工程）：按当前项目导入，来源无法核对');

  const srcLines = project.lines.src;
  const dstLines = project.lines.dst;
  const emptyZh = dstLines.filter((l) => String(l).trim() === '').length;
  say(`工程解析：${project.stats.items} 条 / 已译 ${project.stats.processed}（复用同文 ${project.stats.duplicatedResolved}）/ 回退原文 ${project.stats.fallbackSrc}`);

  // ① 站点当前目录 → 清单
  say('读取站点目录与逐章原文…');
  const chapters = await collectChapters(client, book, (n, t) => { if (n % 25 === 0) say(`抓取站点原文 ${n}：${t}`); }, {
    wantZh: true,
    onFetchRetry: (round, total, label, e) => say(`抓取失败重试 ${round}/${total}：${label}（${String((e && e.message) || e).slice(0, 80)}）`),
  });
  if (chapters.length === 0) {
    const e = new Error('站点目录为空（没有可导入的章节）');
    e.code = 'lg_no_chapters';
    throw e;
  }
  const built = buildSourceExport(chapters);
  const manifest = manifestOf(book, built);
  say(`站点目录 ${chapters.length} 章 / ${built.linesTotal} 行；工程 ${srcLines.length} 行`);

  // ② 对齐译文：先用 .lg 自带原文（零请求），失败再抓站点当前导出
  const attempts = [];
  const tryAlign = (jpLines, label) => {
    const strict = convertSiteFormat({ zhLines: dstLines, jpLines, manifest });
    if (strict.ok) return { ok: true, mode: 'strict', label, lines: strict.lines, chapters: strict.chapters, untranslated: strict.untranslated };
    const loose = convertSiteFormatLoose({ zhLines: dstLines, jpLines, manifest, countMismatch });
    if (loose.ok) {
      return {
        ok: true, mode: 'loose', label, lines: loose.lines, chapters: loose.chapters,
        untranslated: loose.untranslated, truncated: !!loose.truncated,
      };
    }
    attempts.push(`${label}：严格模式 ${strict.reason}；折叠空行版 ${loose.reason}`);
    return { ok: false };
  };

  let aligned = null;
  if (lgLooksLikeSiteFormat(srcLines)) {
    aligned = tryAlign(srcLines, '工程自带原文');
    if (aligned.ok) say(`按工程自带原文对齐成功（${aligned.mode === 'loose' ? '折叠空行块序' : '逐行 sha1'}）`);
    else say('工程自带原文与站点当前目录对不上（站点加了章/改了文？），改抓站点当前原文…');
  } else {
    attempts.push(`工程自带原文不像站点导出格式（无 "############" / "# " 标题行）`);
  }
  if (!aligned || !aligned.ok) {
    const siteLines = await fetchSiteExportLines(client, book);
    say(`站点原文导出 ${siteLines.length} 行，开始对齐…`);
    aligned = tryAlign(siteLines, '站点当前原文');
    if (!aligned.ok) {
      const e = new Error(`无法把工程译文对齐到站点目录：${attempts.join(' / ')}`);
      e.code = 'lg_align_failed';
      e.details = attempts;
      throw e;
    }
  }

  // ③ 整章「逐行都还是原文」= LG 里没翻（NONE/跳过状态回退成了 src）：清空该章并跳过上传。
  // 否则 verifyImport 只会计入「疑似未翻」，仍然照常 PUT——把日文原文覆盖到站点的中文译文上。
  let rawChapters = 0;
  aligned.chapters.forEach((c, idx) => {
    const entry = manifest.chapters[idx];
    if (!entry) return;
    const jp = (chapters[idx] && chapters[idx].paragraphs) || [];
    const filled = [];
    for (let i = 0; i < entry.count; i += 1) if (String(jp[i] || '').trim() !== '') filled.push(i);
    if (filled.length === 0 || c.missing) return;
    const block = aligned.lines.slice(entry.start, entry.start + entry.count);
    if (!filled.every((i) => String(block[i] || '') === String(jp[i] || ''))) return;
    for (const i of filled) aligned.lines[entry.start + i] = '';
    c.missing = true;
    c.rawUntranslated = true;
    rawChapters += 1;
  });
  if (rawChapters) say(`${rawChapters} 章逐行仍是原文（工程里没有该章译文），提交时自动跳过`);

  const missing = aligned.chapters.filter((c) => c.missing);
  // ④ 回读基准（重建清单）：本地有译文 → 本地行；没译文但有站点旧译 → 站点旧译；
  // 两边都没有（站点也没译过）→ 站点 mode=zh 导出对未译章只写一行「翻译缺失」标记，
  // 这里补同形单行 + 清单 count=1（与 buildEpubReadbackManifest 同一处理），
  // 否则回读会把「本地空 vs 站点标记」误报成跳过章不一致。
  const MISSING_MARKER = 'GPT翻译缺失。';
  const readbackLines = [];
  const readbackChapters = [];
  let readbackFilled = 0;
  let readbackMarkers = 0;
  for (let i = 0; i < manifest.chapters.length; i += 1) {
    const entry = manifest.chapters[i];
    const local = aligned.lines.slice(entry.start, entry.start + entry.count);
    let block;
    if (local.some((l) => String(l).trim() !== '')) block = local;
    else {
      const site = (chapters[i] && chapters[i].paragraphsZh) || [];
      if (site.some((l) => String(l).trim() !== '')) { block = site; readbackFilled += 1; }
      else { block = [MISSING_MARKER]; readbackMarkers += 1; }
    }
    readbackChapters.push({ ...entry, start: readbackLines.length, count: block.length });
    readbackLines.push(...block);
  }
  const readbackManifest = { ...manifest, linesTotal: readbackLines.length, chapters: readbackChapters, source: 'lg-readback' };

  const diagnostics = {
    projectItems: project.stats.items,
    projectLines: srcLines.length,
    projectProcessed: project.stats.processed,
    projectDuplicatedResolved: project.stats.duplicatedResolved,
    projectFallback: project.stats.fallbackSrc,
    projectEmptyZh: emptyZh,
    projectRawChapters: rawChapters,
    siteChapters: chapters.length,
    siteLines: built.linesTotal,
    alignedChapters: aligned.chapters.length,
    alignMode: aligned.mode,
    alignSource: aligned.label,
    truncated: !!aligned.truncated,
    untranslated: aligned.untranslated || 0,
    readbackFilled,
    readbackMarkers,
    missing: missing.map((c) => ({ chapterId: c.chapterId, title: c.title || '', reason: c.missing && c.noZhBlock ? '工程里没有该章译文（译文尾部截断）' : (c.rawUntranslated ? '工程里该章逐行仍是原文（未翻译）' : '工程里该章是缺译标记') })),
    remote: remote ? { key: remote.key, title: remote.title, chapterCount: remote.chapterCount, syncedAt: remote.syncedAt } : null,
  };
  if (aligned.truncated) warnings.push(`工程只覆盖到站点目录的一部分章节：${missing.length} 章没有译文，提交时自动跳过`);
  return {
    lines: aligned.lines,
    manifest,
    diagnostics,
    warnings,
    chapters: aligned.chapters,
    siteChapters: chapters,
    readback: readbackLines.length > 0
      ? { lines: readbackLines, manifest: readbackManifest, filledChapters: readbackFilled, markerChapters: readbackMarkers }
      : null,
    note: `LG 工程导入：按${aligned.label}对齐 ${aligned.chapters.length} 章`
      + `（${aligned.mode === 'loose' ? '折叠空行块序' : '逐行 sha1'}，` + `译文 ${aligned.lines.filter((l) => String(l).trim() !== '').length} 行` +
      `${missing.length ? `，${missing.length} 章无译文` : ''}）`,
  };
}
