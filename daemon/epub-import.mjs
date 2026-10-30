// daemon/epub-import.mjs —— EPUB 译文导入：解析 EPUB → 与站点目录对齐章节 → 把译文铺回站点段落槽位
//
// 背景（站点契约，出处见 upstream auto-novel RouteWebNovel.updateChapterTranslation）：
//   上传章节译文时，站点强制 `chapter.paragraphs.size == paragraphsZh.size`，否则 400「翻译文本长度不匹配」。
//   站点槽位来自原文段落（paragraphJp，含空段）。EPUB 的 <p> 切分与站点槽位不一定一致
//   （EPUB 往往是「站点导出 txt → EPUB」的产物，空行被丢掉、少数行被合并/拆开），
//   所以不能把 EPUB 的 <p> 数组直接丢上去。
//
// 本模块做四件事（纯函数为主，便于单测）：
//   1) parseEpub：内存里解 ZIP（只用内置 zlib，不落盘、不解出整本），读 OPF/spine/nav，取每项的 <p> 段落；
//   2) alignEpubChapters：按「分组锚点」（无 chapterId 的卷/分组项 ↔ EPUB 空正文项）把 EPUB 项与站点章对齐；
//   3) alignParagraphs：章节内用「站点现有译文」当桥接文本，把 EPUB 段单调对齐到站点正文槽位
//      （精确锚点 + 锚点间带状 DP；Dice bigram + 可选的长度先验 / 等段数强制 1:1，见 alignParagraphs）；
//   4) buildChapterParagraphs：铺回 N 个槽位（长度必须与站点原文一致、空/非空模式必须一致），并给出置信度。
//
// 铺位策略（buildChapterParagraphs）：
//   - 命中的槽位 → 用 EPUB 段落（用户要的「覆盖」）；
//   - EPUB 没覆盖到的槽位 → 保留站点现有译文（bridge），保证不丢内容、长度与空/非空模式都合法；
//   - EPUB 多出来的段（站点没有对应槽位）→ 并到前一个槽位（不丢内容），并计数上报；
//   - 桥接文本缺失（该章站点还没有任何译文）→ 无法定位，整章跳过并上报（不猜）。
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { isRetryableFetchError, FETCH_RETRY_ROUNDS, FETCH_RETRY_DELAY_MS } from './lg-align.mjs';

const sha1 = (text) => crypto.createHash('sha1').update(String(text == null ? '' : text), 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

// ---------------------------------------------------------------- ZIP ----
// 只依赖内置 zlib：解析中央目录，按需读取单项（stored / deflate），不落盘、不解出整本。
const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

export function readZipIndex(buffer, { maxEntries = 8192 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  // 反向找 EOCD（末尾可能有注释）
  let eocd = -1;
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/EPUB（找不到中央目录结尾记录）');
  const count = buf.readUInt16LE(eocd + 10);
  const cenSize = buf.readUInt32LE(eocd + 12);
  const cenOff = buf.readUInt32LE(eocd + 16);
  if (cenOff + cenSize > buf.length) throw new Error('ZIP 中央目录越界（文件可能损坏）');
  if (count > maxEntries) throw new Error(`ZIP 条目过多（${count} > ${maxEntries}）`);
  const entries = new Map();
  let p = cenOff;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length) throw new Error('ZIP 中央目录损坏');
    if (buf.readUInt32LE(p) !== SIG_CEN) throw new Error('ZIP 中央目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    entries.set(name, { name, method, csize, usize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, entries };
}

export function readZipEntry(index, name, { maxBytes = 64 * 1024 * 1024 } = {}) {
  const e = index.entries.get(name);
  if (!e) return null;
  if (e.usize > maxBytes) throw new Error(`ZIP 项过大：${name}（${e.usize} > ${maxBytes}）`);
  const { buf } = index;
  const lo = e.localOff;
  if (lo + 30 > buf.length) throw new Error(`ZIP 本地头损坏：${name}`);
  if (buf.readUInt32LE(lo) !== SIG_LOC) throw new Error(`ZIP 本地头损坏：${name}`);
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const off = lo + 30 + nameLen + extraLen;
  if (off + e.csize > buf.length) throw new Error(`ZIP 数据越界：${name}`);
  const raw = buf.slice(off, off + e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) {
    try { return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes }); }
    catch (e2) { throw new Error(`ZIP 解压失败：${name}（${(e2 && e2.message) || e2}）`); }
  }
  throw new Error(`不支持的压缩方式：${name}（method=${e.method}）`);
}

// ------------------------------------------------------------ XHTML ----
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(text) {
  return String(text == null ? '' : text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const hit = ENTITIES[body.toLowerCase()];
    return hit === undefined ? m : hit;
  });
}

// 标签剥离（XHTML 片段 → 纯文本）；<br> 视为段落分隔（站点按行建槽位，一行一段）
export function xhtmlToParagraphs(html) {
  const body = String(html == null ? '' : html);
  const out = [];
  const re = /<p\b([^>]*)>([\s\S]*?)<\/p\s*>/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    let inner = m[2] || '';
    inner = inner.replace(/<!--[\s\S]*?-->/g, '');
    for (const chunk of inner.split(/<br\s*\/?\s*>/gi)) {
      const text = decodeEntities(chunk.replace(/<[^>]*>/g, '')).replace(/[\s　]+/g, ' ').trim();
      out.push(text);
    }
  }
  return out;
}

export function xhtmlTitle(html) {
  const m = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(String(html || ''));
  if (!m) return '';
  return decodeEntities(m[1].replace(/<[^>]*>/g, '')).replace(/[\s　]+/g, ' ').trim();
}

// 「X翻译缺失。」占位（站点导出器写的缺译标记，见 lg-align.mjs isMissingTranslationMarker）
const MISSING_MARKER = /^(?:(?:百度|有道|GPT|Gpt|Sakura)翻译缺失。|该章节缺失。)$/;
export const isMissingMarker = (line) => MISSING_MARKER.test(String(line == null ? '' : line).trim());

// ---------------------------------------------------------- EPUB ----
const resolvePath = (base, href) => {
  const clean = String(href || '').split('#')[0].replace(/^\.\//, '');
  const parts = String(base || '').split('/').filter((p) => p !== '');
  for (const seg of clean.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
};

const attrOf = (tag, name) => {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag);
  if (m) return m[1];
  const m2 = new RegExp(`${name}\\s*=\\s*'([^']*)'`, 'i').exec(tag);
  return m2 ? m2[1] : '';
};

// 解析 EPUB → { title, items: [{ href, title, paragraphs }] }（按 spine 阅读顺序）
export function parseEpub(buffer, { maxChapters = 20000, maxBytes = 64 * 1024 * 1024 } = {}) {
  const index = readZipIndex(buffer, { maxEntries: 8192 });
  const containerRaw = readZipEntry(index, 'META-INF/container.xml', { maxBytes: 4 * 1024 * 1024 });
  if (!containerRaw) throw new Error('EPUB 缺少 META-INF/container.xml');
  const container = containerRaw.toString('utf8');
  const rootMatch = /<rootfile\b([^>]*)\/?>/i.exec(container);
  if (!rootMatch) throw new Error('EPUB 的 container.xml 里没有 rootfile');
  const opfPath = resolvePath('', attrOf(rootMatch[0], 'full-path'));
  if (!opfPath) throw new Error('EPUB 的 container.xml 里 rootfile 没有 full-path');
  const opfRaw = readZipEntry(index, opfPath, { maxBytes: 16 * 1024 * 1024 });
  if (!opfRaw) throw new Error(`EPUB 缺少 OPF：${opfPath}`);
  const opf = opfRaw.toString('utf8');
  // 目录用带尾斜杠的形式（resolvePath 会 pop 掉 base 的最后一段）
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  // manifest：id → { href, mediaType, properties }
  const manifest = new Map();
  const itemRe = /<item\b([^>]*)\/?>/gi;
  let im;
  while ((im = itemRe.exec(opf)) !== null) {
    const tag = im[0];
    const id = attrOf(tag, 'id');
    const href = attrOf(tag, 'href');
    if (!id || !href) continue;
    manifest.set(id, {
      id,
      href: resolvePath(opfDir, href),
      mediaType: attrOf(tag, 'media-type'),
      properties: attrOf(tag, 'properties'),
    });
  }

  // spine：阅读顺序
  const spineIds = [];
  const spineRe = /<itemref\b([^>]*)\/?>/gi;
  let sm;
  while ((sm = spineRe.exec(opf)) !== null) {
    const idref = attrOf(sm[0], 'idref');
    if (idref) spineIds.push(idref);
  }
  if (spineIds.length === 0) throw new Error('EPUB 的 OPF 里没有 spine（无法确定阅读顺序）');

  const titleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf);
  const docTitle = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]*>/g, '')).trim() : '';

  // 目录标题：EPUB3 nav 优先，其次 toc.ncx（仅作证据/显示，不作匹配依据）
  const navTitles = new Map();
  // 子锚点：nav/ncx 里带 #fragment 的条目（一个 spine 文件被切成多「小节」的证据）。
  // 站点目录常见形态是「N 个分组项（无 chapterId） + 若干内容章」，而导出成 EPUB 时同一分组
  // 的各章会被合并进一个 xhtml（每组一个文件），只在 nav 里留子锚点、正文里留 <hN id="…">。
  // 按锚点切回逐章 + 给文件本身补一个空正文分组项，两边的分组数才对得上（见 alignEpubChapters）。
  const navSections = new Map();
  // 分组导出形态的父条目：nav 里对该文件还有一条「不带 #fragment」的顶层链接。
  // 只有「裸父条目 + 若干子锚点」才是「一个文件 = 站点一个分组」，见下面的切分守卫。
  const navBare = new Set();
  const addSection = (abs, href, label) => {
    const at = String(href || '').indexOf('#');
    if (at < 0) { if (abs) navBare.add(abs); return; }
    if (!label) return;
    const frag = String(href).slice(at + 1).trim();
    if (!frag) return;
    if (!navSections.has(abs)) navSections.set(abs, []);
    navSections.get(abs).push({ frag, label });
  };
  const navItem = [...manifest.values()].find((it) => /nav/i.test(it.properties) || /nav\.xhtml$/i.test(it.href));
  if (navItem) {
    const navRaw = readZipEntry(index, navItem.href, { maxBytes: 16 * 1024 * 1024 });
    if (navRaw) {
      const navHtml = navRaw.toString('utf8');
      const navDir = navItem.href.includes('/') ? navItem.href.slice(0, navItem.href.lastIndexOf('/') + 1) : '';
      const aRe = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
      let am;
      while ((am = aRe.exec(navHtml)) !== null) {
        const href = attrOf(am[0], 'href');
        if (!href) continue;
        const label = decodeEntities(am[2].replace(/<[^>]*>/g, '')).replace(/[\s　]+/g, ' ').trim();
        const abs = resolvePath(navDir, href);
        addSection(abs, href, label);
        if (label && !navTitles.has(abs)) navTitles.set(abs, label);
      }
    }
  }
  const ncxItem = [...manifest.values()].find((it) => /toc\.ncx$/i.test(it.href) || /ncx/i.test(it.mediaType));
  if (navTitles.size === 0 && ncxItem) {
    const ncxRaw = readZipEntry(index, ncxItem.href, { maxBytes: 16 * 1024 * 1024 });
    if (ncxRaw) {
      const ncx = ncxRaw.toString('utf8');
      const ncxDir = ncxItem.href.includes('/') ? ncxItem.href.slice(0, ncxItem.href.lastIndexOf('/') + 1) : '';
      // navPoint 可以嵌套（父章带子章），必须按标签配对切块：用惰性正则会把父块吃到
      // 第一个子 </navPoint>，中间的兄弟条目整个漏掉（回归：poison sugar cookies 的
      // 「１」小节消失，613 段被切成 351+262）。
      const blocks = [];
      const tagRe = /<navPoint\b[^>]*>|<\/navPoint\s*>/gi;
      const stack = [];
      let tm;
      while ((tm = tagRe.exec(ncx)) !== null) {
        if (tm[0][1] === '/') {
          const start = stack.pop();
          if (start === undefined) continue;
          blocks.push({ start, end: tm.index });
        } else {
          stack.push(tm.index);
        }
      }
      blocks.sort((a, b) => a.start - b.start);
      for (const b of blocks) {
        const blk = ncx.slice(b.start, b.end);
        const srcM = /<content\b([^>]*)\/?>/i.exec(blk);
        const labM = /<navLabel\b[^>]*>([\s\S]*?)<\/navLabel\s*>/i.exec(blk);
        if (!srcM || !labM) continue;
        const src = attrOf(srcM[0], 'src');
        const label = decodeEntities(labM[1].replace(/<[^>]*>/g, '')).replace(/[\s　]+/g, ' ').trim();
        const abs = resolvePath(ncxDir, src);
        addSection(abs, src, label);
        if (src && label && !navTitles.has(abs)) navTitles.set(abs, label);
      }
    }
  }

  const items = [];
  // 被丢弃的「首个锚点之前」的段落（书名/简介头部，站点目录里没有对应章），只作诊断
  const droppedHeads = [];
  const anchorAt = (html, frag) => {
    const esc = String(frag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`\\bid\\s*=\\s*["']${esc}["']`).exec(html);
    return m ? m.index : -1;
  };
  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;
    if (item.mediaType && !/xhtml|html/i.test(item.mediaType)) continue;
    const raw = readZipEntry(index, item.href, { maxBytes });
    if (!raw) throw new Error(`EPUB 正文缺失：${item.href}`);
    const html = raw.toString('utf8');
    // 一个文件里有多节（nav 子锚点）时按锚点切回逐章：站点侧每个分组下是独立章节，
    // 不切就只能拿「文件」当章用，分组数对不上 → alignEpubChapters 整本拒绝。
    // 文件本身补一个空正文条目当分组锚点（与站点「无 chapterId 的分组项」一一对应）。
    // 切分守卫（宁可整本拒绝，也不要错位切段）：
    //   ① nav 里该文件必须还有「裸父条目」——分组导出形态是「父条目 + 子锚点」；
    //      只有一串 #fragment（章内小标题，如 poison sugar cookies 的 3 个 TOC_ 锚点）
    //      → 那是同一章的层级结构，切了会把一章拆成多章；
    //   ② 锚点必须全部能在正文里定位到，且位置严格递增（否则切片会重叠/丢段）。
    const anchors = navSections.get(item.href) || [];
    const positions = anchors.length > 1 ? anchors.map((a) => anchorAt(html, a.frag)) : [];
    const monotonic = positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]));
    if (anchors.length > 1 && navBare.has(item.href) && monotonic) {
      items.push({
        href: item.href,
        title: navTitles.get(item.href) || xhtmlTitle(html) || '',
        paragraphs: [],
      });
      const head = xhtmlToParagraphs(html.slice(0, positions[0]));
      if (head.length) droppedHeads.push({ href: item.href, paragraphs: head.length });
      for (let k = 0; k < anchors.length; k += 1) {
        const end = k + 1 < positions.length ? positions[k + 1] : html.length;
        items.push({
          href: `${item.href}#${anchors[k].frag}`,
          title: anchors[k].label || '',
          paragraphs: xhtmlToParagraphs(html.slice(positions[k], end)),
        });
      }
      if (items.length > maxChapters) throw new Error(`EPUB 章节过多（> ${maxChapters}）`);
      continue;
    }
    const paragraphs = xhtmlToParagraphs(html);
    const title = navTitles.get(item.href) || xhtmlTitle(html) || '';
    items.push({ href: item.href, title, paragraphs });
    if (items.length > maxChapters) throw new Error(`EPUB 章节过多（> ${maxChapters}）`);
  }
  if (items.length === 0) throw new Error('EPUB 里没有可读的正文章节');
  return { title: docTitle, items, droppedHeads };
}

// ------------------------------------------------ 文本相似度 ----
// 归一化：NFKC + 只保留字母数字（中日韩也算字母），去掉空白与标点
export const normalizeForMatch = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');

const bigrams = (norm) => {
  const m = new Map();
  if (!norm) return m;
  if (norm.length < 2) { m.set(norm, 1); return m; }
  for (let i = 0; i + 1 < norm.length; i += 1) {
    const g = norm.slice(i, i + 2);
    m.set(g, (m.get(g) || 0) + 1);
  }
  return m;
};

// Dice 系数（字符 bigram）：0..1
export function textSimilarity(a, b) {
  const x = normalizeForMatch(a);
  const y = normalizeForMatch(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  for (const [g, n] of A) {
    const m = B.get(g);
    if (m) inter += Math.min(n, m);
  }
  return (2 * inter) / (x.length + y.length - 2);
}

// 短文本（「嗯？」「诶？！」这种）容易撞车：归一化后不足 4 字时只认完全相等
const SHORT_MIN = 4;
// 匹配键：长文本用归一化（去空白标点），短文本用原始文本
// —— 「嗯？」与「嗯。」归一化后都是「嗯」，会误判成同一句；短文本必须按原文比。
const keyOf = (s) => {
  const raw = String(s == null ? '' : s).trim();
  const norm = normalizeForMatch(raw);
  return norm.length < SHORT_MIN ? raw : norm;
};

// ------------------------------------------------ 章节对齐（分组锚点）----
// siteItems: [{ volumeId, chapterId, titleJp, titleZh }]，chapterId 为空 = 卷/分组项
// EPUB 侧「空正文项」= 站点导出转 EPUB 时分组标题没有正文留下的空项
// 返回 { pairs:[{ epubIndex, siteIndex, chapterId, volumeId, title }], extras:[], missing:[], errors:[] }
export function alignEpubChapters(epubItems, siteItems) {
  const epub = epubItems || [];
  const site = siteItems || [];
  const pairs = [];
  const extras = [];
  const missing = [];
  const errors = [];

  const isEpubGroup = (i) => !epub[i].paragraphs || epub[i].paragraphs.length === 0;
  const epubGroups = [];
  epub.forEach((c, i) => { if (!c.paragraphs || c.paragraphs.length === 0) epubGroups.push(i); });
  const siteGroups = [];
  site.forEach((s, i) => { if (!s.chapterId) siteGroups.push(i); });

  // EPUB 空正文条目有两种身份：站点有对应分组项（无 chapterId 条目）时是「分组锚点」；
  // 站点没有（web 目录每项都有 chapterId，天然没有分组条目）就只是封面/分卷页等结构页。
  // 组数对不上时不能让段循环越界（站点段少 → siteSegs[s] 为 undefined），也不能硬切段：
  // 先把 EPUB 多余的组边界 pop 掉，被 pop 的条目降级为 extras；
  // 收敛后按内容条目数配对，仍对不齐才报结构错误（整本拒绝）。
  // 摘除方向不能一律从尾部：front matter 里的「目录 / nav 页」也是空正文条目（它排在最前面，
  // 站点侧只有卷标题），从尾部 pop 会误删真正的卷边界，把后面所有段错开一位整本拒绝
  // （回归：鼬先生和飞猫先生 EPUB 190 条目 = 书名页 + 目录 + 13 卷 vs 站点 13 个卷条目）。
  const isTocPage = (it) => {
    const href = String((it && it.href) || '');
    const title = String((it && it.title) || '').trim();
    return /(^|\/)(nav|toc|contents?)([-_.][^/]*)?\.x?html?$/i.test(href)
      || /^(目录|目次|目錄|contents?|table of contents|toc|nav)$/i.test(title);
  };
  const poppedGroups = [];
  while (epubGroups.length > siteGroups.length && epubGroups.length && isTocPage(epub[epubGroups[0]])) {
    poppedGroups.push(epubGroups.shift());
  }
  while (epubGroups.length > siteGroups.length) poppedGroups.push(epubGroups.pop());
  for (const i of poppedGroups) {
    extras.push({ epubIndex: i, title: epub[i].title || '', paragraphs: 0, reason: 'EPUB 结构页（站点目录无对应分组条目，已跳过）' });
  }

  const segment = (groupIdx, total) => {
    const segs = [];
    let prev = -1;
    for (const g of groupIdx) { segs.push([prev + 1, g - 1]); prev = g; }
    segs.push([prev + 1, total - 1]);
    return segs;
  };

  const epubSegs = segment(epubGroups, epub.length);
  const siteSegs = segment(siteGroups, site.length);
  const contentOf = (list, isContent) => {
    const out = [];
    if (!list) return out;
    for (let i = list[0]; i <= list[1]; i += 1) {
      if (i < 0 || i >= (isContent.total || 0)) continue;
      if (isContent.test(i)) out.push(i);
    }
    return out;
  };

  const pairUp = (eContent, sContent) => {
    for (let k = 0; k < sContent.length; k += 1) {
      const ei = eContent[k];
      const si = sContent[k];
      pairs.push({
        epubIndex: ei,
        siteIndex: si,
        chapterId: String(site[si].chapterId),
        volumeId: site[si].volumeId || '',
        title: site[si].titleZh || site[si].titleJp || '',
        titleJp: site[si].titleJp || '',
        epubTitle: epub[ei].title || '',
      });
    }
  };

  for (let s = 0; s < siteSegs.length; s += 1) {
    // EPUB 侧段数可能仍多于站点段（真实结构差异）——循环以站点段为准，EPUB 多出的段整体报错
    const eSeg = epubSegs[s];
    const eContent = contentOf(eSeg, { total: epub.length, test: (i) => epub[i] && epub[i].paragraphs && epub[i].paragraphs.length > 0 });
    const sContent = contentOf(siteSegs[s], { total: site.length, test: (i) => site[i] && site[i].chapterId });
    if (!eSeg) {
      // EPUB 段已耗尽而站点还有带内容章的段：结构根本对不上（如站点有分组条目而 EPUB
      // 没做分卷页）。绝不空对空放行——那会让整本 0 配对还「看起来成功」。
      if (sContent.length) errors.push(`第 ${s + 1} 段在 EPUB 里没有对应分组段：站点有 ${sContent.length} 个可上传章（拒绝错位上传）`);
      break;
    }
    if (eContent.length === sContent.length) {
      pairUp(eContent, sContent);
      continue;
    }
    if (eContent.length > sContent.length && s === 0) {
      // 卷首多出来的条目（常见：站点导出 txt 转 EPUB 时的「书名/作者/简介」头部）→ 跳过并上报。
      // 站点首段是分组条目（无内容章）时 sContent 为空、全部 EPUB 内容进 extras——这是合法场景；
      // 结构是否真的对不上由后续段兜底（EPUB 段耗尽而站点段还有内容章 → 结构错误）。
      const diff = eContent.length - sContent.length;
      const rest = eContent.slice(diff);
      if (rest.length === sContent.length) {
        for (const ei of eContent.slice(0, diff)) {
          extras.push({ epubIndex: ei, title: epub[ei].title || '', paragraphs: epub[ei].paragraphs.length, reason: '站点目录里没有对应章节（多出条目，已跳过）' });
        }
        pairUp(rest, sContent);
        continue;
      }
    }
    if (eContent.length > sContent.length && s === epubSegs.length - 1 && sContent.length > 0) {
      // 尾段尾部多出来的条目（常见：EPUB 里站点目录没收的「后记/番外」）→ 跳过并上报。
      // 只在最后一段且站点侧确有内容章时生效；多余的在尾部（从尾巴上剥离）。
      // 安全性依赖后续逐章桥接对齐：若错位（多出的其实在中间），章内桥接/直铺会因
      // 段数或相似度对不上而低覆盖跳过，不会错传。
      const diff = eContent.length - sContent.length;
      const rest = eContent.slice(0, sContent.length);
      const tail = eContent.slice(eContent.length - diff);
      if (tail.length === diff) {
        for (const ei of tail) {
          extras.push({ epubIndex: ei, title: epub[ei].title || '', paragraphs: epub[ei].paragraphs.length, reason: '站点目录里没有对应章节（多出条目，已跳过）' });
        }
        pairUp(rest, sContent);
        continue;
      }
    }
    errors.push(`第 ${s + 1} 段结构对不上：EPUB 有 ${eContent.length} 个正文章 / 站点有 ${sContent.length} 个可上传章（拒绝错位上传）`);
    // 一段失配后后续段的对齐基准已失效（EPUB 侧可能已无对应段），再循环只会产生
    // 「EPUB 有 0 个正文章」这类噪音——整本反正要拒绝，报第一处就够定位问题。
    break;
  }
  // 任一段对不上就整本拒绝：只交出部分配对会让后面的章整体错位上传
  if (errors.length) return { pairs: [], extras, missing, errors };
  return { pairs, extras, missing, errors };
}

// ------------------------------------------------ 段落对齐（核心）----
// epubParas: EPUB 段落（M 个）
// slotTexts: 站点正文槽位的现有译文（K 个，与站点原文的非空槽位一一对应）
// 返回 { pairs: [[e, s]], unmatchedEpub: [], unmatchedSlots: [], sims: {} }
// 做法：精确锚点（LIS 保单调）→ 锚点之间做局部 DP（相似度 + gap 罚分）。
export function alignParagraphs(epubParas, slotTexts, opts = {}) {
  const nE = (epubParas || []).length;
  const nS = (slotTexts || []).length;
  const empty = { pairs: [], unmatchedEpub: [], unmatchedSlots: [], sims: {} };
  if (!nE || !nS) {
    empty.unmatchedEpub = epubParas ? epubParas.map((_, i) => i) : [];
    empty.unmatchedSlots = slotTexts ? slotTexts.map((_, i) => i) : [];
    return empty;
  }
  const floor = opts.floor === undefined ? 0.35 : opts.floor;
  const gap = opts.gap === undefined ? 0.30 : opts.gap;
  const maxCells = opts.maxCells === undefined ? 60000 : opts.maxCells;
  // 长度先验（默认全关，既有调用方/既有语义不变；EPUB 铺位由 buildChapterParagraphs 显式开启）：
  //   段长比 |ln((lenS+1)/(lenE+1))| —— 同一句的两次独立翻译，句子长短通常很接近；
  //   而错位配对（隔了 2~3 句、跨对白与叙述）长度差往往很大。
  //   lenWeight: 长度项权重（加在相似度上，参与 DP 打分）
  //   lenTau:    长度项衰减尺度（差 1 个 ln 单位 → 乘 e^-4）
  //   lenGate:   长度闸门，超过即认为不可能是同句（0 = 关闭）
  //   minSim:    文本证据下限，低于它一律不配（防止 sim≈0 的配对仅靠长度蒙过去）
  const lenWeight = opts.lenWeight === undefined ? 0 : opts.lenWeight;
  const lenTau = opts.lenTau === undefined ? 0.25 : opts.lenTau;
  const lenGate = opts.lenGate === undefined ? 0 : opts.lenGate;
  const minSim = opts.minSim === undefined ? 0 : opts.minSim;
  // 等段数强制 1:1（默认关闭）：有精确锚点时可省掉相似度判定，见 regionAlign
  const forceEqualGaps = opts.forceEqualGaps === true;

  const normE = epubParas.map(normalizeForMatch);
  const normS = slotTexts.map(normalizeForMatch);
  const gramE = normE.map(bigrams);
  const gramS = normS.map(bigrams);
  const simCache = new Map();
  const sim = (i, j) => {
    const key = i * 100000 + j;
    let v = simCache.get(key);
    if (v === undefined) {
      const a = normE[i];
      const b = normS[j];
      if (a === b) v = 1;
      else if (!a || !b || a.length < 2 || b.length < 2) v = 0;
      else {
        const A = gramE[i];
        const B = gramS[j];
        let inter = 0;
        for (const [g, n] of A) {
          const m = B.get(g);
          if (m) inter += Math.min(n, m);
        }
        v = (2 * inter) / (a.length + b.length - 2);
      }
      simCache.set(key, v);
    }
    return v;
  };
  // 返回 { ok, sim, score }：ok=false 表示被长度闸门/短句规则否决，不参与 DP
  const matchSim = (i, j) => {
    const a = normE[i];
    const b = normS[j];
    if (a.length < SHORT_MIN || b.length < SHORT_MIN) {
      // 短句不吃长度加分（「嗯？」「诶？！」这类长度普遍接近，加了只会涨误配）
      const ka = keyOf(epubParas[i]);
      const kb = keyOf(slotTexts[j]);
      return ka === kb ? { ok: true, sim: 1, score: 1 } : { ok: false, sim: 0, score: 0 };
    }
    const ratio = Math.abs(Math.log((b.length + 1) / (a.length + 1)));
    if (lenGate > 0 && ratio > lenGate) return { ok: false, sim: 0, score: 0 };
    const s = sim(i, j);
    return { ok: true, sim: s, score: s + lenWeight * Math.exp(-ratio / lenTau) };
  };

  // 1) 精确锚点：匹配键两边都只出现一次（避免重复短句乱锚），且按键长度 ≥ 2
  const byKeyE = new Map();
  for (let i = 0; i < nE; i += 1) {
    const k = keyOf(epubParas[i]);
    if (!k || k.length < 2) continue;
    if (!byKeyE.has(k)) byKeyE.set(k, []);
    byKeyE.get(k).push(i);
  }
  const byKeyS = new Map();
  for (let j = 0; j < nS; j += 1) {
    const k = keyOf(slotTexts[j]);
    if (!k || k.length < 2) continue;
    if (!byKeyS.has(k)) byKeyS.set(k, []);
    byKeyS.get(k).push(j);
  }
  const candAnchors = [];
  for (const [k, es] of byKeyE) {
    const ss = byKeyS.get(k);
    if (!ss || es.length !== 1 || ss.length !== 1) continue;
    candAnchors.push([es[0], ss[0]]);
  }
  candAnchors.sort((a, b) => a[1] - b[1]);
  // LIS（按 epub 下标严格递增）保单调
  const tails = [];
  const tailIdx = [];
  const prev = new Array(candAnchors.length).fill(-1);
  for (let i = 0; i < candAnchors.length; i += 1) {
    const e = candAnchors[i][0];
    let lo = 0; let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < e) lo = mid + 1; else hi = mid;
    }
    tails[lo] = e;
    tailIdx[lo] = i;
    prev[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const anchors = [];
  let ai = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1;
  while (ai >= 0) { anchors.push(candAnchors[ai]); ai = prev[ai]; }
  anchors.reverse();

  // 2) 锚点之间的局部 DP
  const pairs = [];
  const regionAlign = (eFrom, eTo, sFrom, sTo) => {
    const n = eTo - eFrom + 1;
    const m = sTo - sFrom + 1;
    if (n <= 0 || m <= 0) return;
    // 等段数强制：这段（锚点之间 / 锚点到章首章末）EPUB 段数与槽位数完全相等，且本章至少有一个
    // 精确锚点定住单调方向 —— 那么按序 1:1 是单调对齐的唯一解，不必再看相似度。
    // 跨译本常常整段内容都换了措辞（逐句相似度 0，DP 一个都配不上），但段数一致，靠这个救回来。
    // 整章一个锚点都没有时不做：那等于纯按位置猜。
    if (forceEqualGaps && anchors.length > 0 && n === m) {
      for (let k = 0; k < n; k += 1) pairs.push([eFrom + k, sFrom + k]);
      return;
    }
    if ((n + 1) * (m + 1) > maxCells) return;   // 区域太大 → 放弃匹配（宁可留空也不乱配）
    const w = m + 1;
    const F = new Float64Array((n + 1) * w);
    const P = new Uint8Array((n + 1) * w);   // 1=diag 2=skipE 3=skipS
    for (let i = 1; i <= n; i += 1) { F[i * w] = -gap * i; P[i * w] = 2; }
    for (let j = 1; j <= m; j += 1) { F[j] = -gap * j; P[j] = 3; }
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        let best = -Infinity;
        let bp = 0;
        const sc = matchSim(eFrom + i - 1, sFrom + j - 1);
        if (sc.ok && sc.score >= floor && sc.sim >= minSim) {
          const v = F[(i - 1) * w + (j - 1)] + sc.score;
          if (v > best) { best = v; bp = 1; }
        }
        const vE = F[(i - 1) * w + j] - gap;
        if (vE > best) { best = vE; bp = 2; }
        const vS = F[i * w + (j - 1)] - gap;
        if (vS > best) { best = vS; bp = 3; }
        F[i * w + j] = best;
        P[i * w + j] = bp;
      }
    }
    let i = n; let j = m;
    while (i > 0 || j > 0) {
      const p = P[i * w + j];
      if (p === 1) { pairs.push([eFrom + i - 1, sFrom + j - 1]); i -= 1; j -= 1; }
      else if (p === 2) i -= 1;
      else if (p === 3) j -= 1;
      else break;
    }
  };

  let prevE = -1; let prevS = -1;
  for (const [e, s] of anchors) {
    regionAlign(prevE + 1, e - 1, prevS + 1, s - 1);
    pairs.push([e, s]);
    prevE = e;
    prevS = s;
  }
  regionAlign(prevE + 1, nE - 1, prevS + 1, nS - 1);

  pairs.sort((a, b) => a[0] - b[0]);
  const usedE = new Set(pairs.map((p) => p[0]));
  const usedS = new Set(pairs.map((p) => p[1]));
  const unmatchedEpub = [];
  for (let e = 0; e < nE; e += 1) if (!usedE.has(e)) unmatchedEpub.push(e);
  const unmatchedSlots = [];
  for (let s = 0; s < nS; s += 1) if (!usedS.has(s)) unmatchedSlots.push(s);
  const sims = {};
  for (const [e, s] of pairs) {
    // 诊断用的相似度：始终报真实 Dice（被闸门否决后又被等段数强制配上的对也要能看出证据强弱）
    const m = matchSim(e, s);
    sims[`${e}:${s}`] = m.sim > 0 ? m.sim : sim(e, s);
  }
  return { pairs, unmatchedEpub, unmatchedSlots, sims };
}

// ------------------------------------------------ 铺位 ----
// 段落匹配下限（EPUB 译文 ↔ 站点现有译文）。默认 0.32 而不是 0.35：
// 同一本日文小说的两次独立翻译，逐句措辞不同（「其中之一，便是天生的容貌。」vs
// 「其中一道，就是与生俱来的容貌。」相似度 0.27），0.35 会把大量正确同句判成配不上 →
// 整章「对齐置信度不足」被跳过。实测 鼬先生和飞猫先生（175 章，站点旧译 vs EPUB 另一译本）：
// floor 0.35 只有 38 章可提交；0.20 时抽样覆盖率 39%→66% / 47%→77% / 26%→60%，
// 抽检 0.20~0.35 的低分对全部是正确同句。低于 0.15 开始出现跨句错配，故取 0.20。
// 2026-10 起这个下限是「相似度 + 长度加项」的总分（见 EPUB_LEN_*）：0.20 → 0.32，
// 因为长度项最多加 0.25 分；纯靠长度（sim≈0）的配对由 EPUB_MIN_SIM 挡掉，
// 所以「总分 ≥ 0.32 且 sim ≥ 0.05」等价于「文本证据 ≥ 0.07（完美等长时）」。
// 注意：alignParagraphs 的默认 floor 仍是 0.35、长度先验默认关闭（LG 对齐等调用方按原语义），
// 只有 EPUB 铺位走这里的参数。
export const EPUB_MATCH_FLOOR = 0.32;
// 长度先验（定参依据见 daemon/README.md「EPUB 对齐」）：
//   真机语料（3 章 257 槽位，站点旧译 vs EPUB 另一译本）上 99 → 113 个槽位配上，
//   其中「低文本证据（dice < 0.2）」的 8 对逐条核对全部是正确同句；
//   把语料随机洗牌后重跑，低证据配对只有 4 对（与不加长度项的基线同级），说明不会随长度乱配。
//   更激进的参数（w=0.30 / gate=0.6 / floor=0.30 / minSim=0）能到 127 槽位，
//   但洗牌后低证据配对涨到 41 对、实际出现 `原来这就是大家都走过的必经之路` ⟷
//   `可是，这种感觉…`（sim=0）这类错配，故不采用。
export const EPUB_LEN_WEIGHT = 0.25;   // 长度项权重（≤ 1）
export const EPUB_LEN_TAU = 0.25;      // 长度差衰减尺度
export const EPUB_LEN_GATE = 0.80;     // 段长比闸门（|ln| ≤ 0.8，约 2.2 倍以内）
export const EPUB_MIN_SIM = 0.05;      // 文本证据下限（防止纯长度配对）

// jp:      站点原文段落数组（长度 = 站点要求的槽位数，含空段）
// bridge:  站点该章现有译文数组（长度同 jp；缺失/为空 → 无法定位该槽位）
// epubParas: EPUB 该章的正文段落
// 返回 { status:'ok'|'skip', paragraphsZh, reason, stats }
export function buildChapterParagraphs({ epubParas, jp, bridge, minCoverage = 0.5, floor, gap } = {}) {
  const floorOpt = floor === undefined || floor === null ? EPUB_MATCH_FLOOR : floor;
  const jpList = (jp || []).map((p) => String(p == null ? '' : p));
  const total = jpList.length;
  const paras = (epubParas || []).map((p) => String(p == null ? '' : p));
  const stats = {
    slots: total, contentSlots: 0, epubParagraphs: paras.length,
    matched: 0, keptSite: 0, merged: 0, dropped: 0, coverage: 0, emptyBridgeSlots: 0,
  };
  const fail = (reason) => ({ status: 'skip', paragraphsZh: [], reason, stats });

  if (total === 0) return fail('站点该章没有段落槽位');
  if (paras.length === 0) return fail('EPUB 该章没有正文段落');
  if (paras.some((p) => isMissingMarker(p))) return fail('EPUB 该章是「翻译缺失」占位，没有可用译文');

  const contentIdx = [];
  for (let i = 0; i < total; i += 1) if (jpList[i].trim() !== '') contentIdx.push(i);
  stats.contentSlots = contentIdx.length;
  if (contentIdx.length === 0) return fail('站点该章原文没有非空段落');

  const bridgeList = Array.isArray(bridge) ? bridge.map((p) => String(p == null ? '' : p)) : [];

  // 无桥接直铺：站点该章还没有任何译文（bridge 全空，长度可能是 0 也可能是 [空串×n]）时
  // 没有旧译可定位。但若 EPUB 非空段数与站点原文非空段数完全相等，说明两者是同一渲染来源
  // ——按序 1:1 铺进非空槽位（空段槽位保持空，满足站点契约），不需要桥接猜测。
  // 数量对不上、或 bridge 非全空但长度不符（真拆行异常）仍然拒绝（不猜）。
  const epubContent = paras.filter((p) => p.trim() !== '');
  const bridgeAllEmpty = bridgeList.every((t) => t.trim() === '');
  const bridgeUsable = bridgeList.length === total && !bridgeAllEmpty;
  if (bridgeAllEmpty) {
    if (epubContent.length !== contentIdx.length) {
      return fail(`站点该章还没有译文且 EPUB 段数对不上（EPUB 非空 ${epubContent.length} / 站点原文非空 ${contentIdx.length}，无法定位）`);
    }
    const paragraphsZhDirect = new Array(total).fill('');
    for (let k = 0; k < contentIdx.length; k += 1) paragraphsZhDirect[contentIdx[k]] = epubContent[k];
    stats.matched = contentIdx.length;
    stats.coverage = 1;
    return { status: 'ok', paragraphsZh: paragraphsZhDirect, reason: '', stats };
  }
  if (bridgeList.length !== total) return fail('站点该章现有译文与原文段落数不一致（无法定位）');

  const slotTexts = contentIdx.map((i) => bridgeList[i]);
  const emptyBridge = slotTexts.filter((t) => t.trim() === '').length;
  stats.emptyBridgeSlots = emptyBridge;
  if (emptyBridge > 0) {
    // 部分槽位还没有译文：桥接文本无法定位。但若 EPUB 非空段数与站点原文非空段数完全相等，
    // 说明两者是同一渲染来源 —— 与上面「站点整章未译」用的是同一条直铺规则，按序 1:1 铺进
    // 非空槽位（空段槽位保持空），不需要桥接猜测。
    // 回归：ひなととーか EPUB 与站点 201 章段数逐章完全相等，站点 21 章只有部分槽位有旧译，
    // 旧逻辑把这些章整章跳过（180/201），白丢已完全对齐的译文。
    if (epubContent.length === contentIdx.length) {
      const paragraphsZhDirect = new Array(total).fill('');
      for (let k = 0; k < contentIdx.length; k += 1) paragraphsZhDirect[contentIdx[k]] = epubContent[k];
      stats.matched = contentIdx.length;
      stats.coverage = 1;
      stats.directFill = true;
      return { status: 'ok', paragraphsZh: paragraphsZhDirect, reason: '', stats };
    }
    return fail(`站点该章有 ${emptyBridge} 个正文槽位还没有译文，无法定位 EPUB 段落对应关系（整章跳过）`);
  }

  // 451 章逐章对齐太慢时退回位置对齐的前提：先看数量——EPUB 段数与正文槽位数完全相等时
  // 桥接相似度只做抽查验证（低相似比例过高说明两者不是同一渲染来源，仍按模糊对齐走）。
  const aligned = alignParagraphs(paras, slotTexts, {
    floor: floorOpt, gap,
    lenWeight: EPUB_LEN_WEIGHT, lenTau: EPUB_LEN_TAU, lenGate: EPUB_LEN_GATE, minSim: EPUB_MIN_SIM,
    forceEqualGaps: true,
  });
  const paragraphsZh = new Array(total).fill('');
  const slotOf = new Array(contentIdx.length).fill(-1);
  for (const [e, s] of aligned.pairs) {
    if (s < 0 || s >= contentIdx.length) continue;
    paragraphsZh[contentIdx[s]] = paras[e];
    slotOf[s] = e;
    stats.matched += 1;
  }
  // EPUB 没覆盖到的槽位 → 保留站点现有译文（不丢内容，长度/空模式都合法）
  for (let s = 0; s < contentIdx.length; s += 1) {
    if (slotOf[s] >= 0) continue;
    paragraphsZh[contentIdx[s]] = slotTexts[s];
    stats.keptSite += 1;
  }
  // EPUB 多出来的段（站点没有对应槽位）→ 并到它前面最近的已匹配槽位（不丢内容、不并进保留的桥接段：
  // 那是站点旧译文，混进 EPUB 新译文会在回读时看着像错位）。前面没有已匹配段（文件头多出来的）→
  // 并进第一个已填槽位；一个已填槽位都没有 → 计 dropped。
  const filledIdx = [];
  for (let s = 0; s < contentIdx.length; s += 1) if (slotOf[s] >= 0) filledIdx.push(contentIdx[s]);
  const filledSet = new Set(filledIdx);
  for (const e of aligned.unmatchedEpub) {
    if (!paras[e]) { stats.dropped += 1; continue; }
    // 找 unmatched 段在 EPUB 序列里的前一个已匹配段（单调顺序）
    let prevMatched = -1;
    for (let x = e - 1; x >= 0; x -= 1) {
      const hit = aligned.pairs.find((p) => p[0] === x);
      if (hit) { prevMatched = hit[1]; break; }
    }
    let target = prevMatched >= 0 ? contentIdx[prevMatched] : (filledIdx.length ? filledIdx[0] : -1);
    if (target >= 0 && filledSet.has(target)) {
      paragraphsZh[target] = paragraphsZh[target] ? `${paragraphsZh[target]}${paras[e]}` : paras[e];
      stats.merged += 1;
    } else {
      stats.dropped += 1;
    }
  }
  // 终检：长度与空/非空模式必须与站点原文一致（站点契约 + daemon 校验）
  if (paragraphsZh.length !== total) return fail('内部错误：铺位后长度与站点原文不一致');
  for (let i = 0; i < total; i += 1) {
    const srcEmpty = jpList[i].trim() === '';
    const dstEmpty = String(paragraphsZh[i] || '').trim() === '';
    if (srcEmpty !== dstEmpty) return fail(`第 ${i + 1} 段空/非空模式与站点原文不一致（拒绝上传）`);
  }
  stats.coverage = contentIdx.length ? stats.matched / contentIdx.length : 0;
  if (stats.coverage < minCoverage) {
    return fail(`对齐置信度不足：只有 ${stats.matched}/${contentIdx.length} 个槽位能对上 EPUB 译文（低于 ${Math.round(minCoverage * 100)}%），整章跳过`);
  }
  return { status: 'ok', paragraphsZh, reason: '', stats };
}

// ------------------------------------------------ 整本准备 ----
// 把 EPUB 变成「站点槽位对齐的段落数组」，供既有 verifyImport / applyImportReport 复用。
// 返回 { manifest, lines, chapters, diagnostics }
//   manifest.chapters[]: { chapterId, volumeId, title, start, count, jpSha1 }（与 export-src 清单同构）
export async function prepareEpubImport({
  client, book, buffer, translator = 'gpt', onProgress = null,
  minCoverage = 0.5, floor, gap, maxChapters = 20000,
  fetchRetryRounds = FETCH_RETRY_ROUNDS, fetchRetryDelayMs = FETCH_RETRY_DELAY_MS,
} = {}) {
  const say = (m) => { try { onProgress && onProgress(m); } catch { } };
  const parsed = parseEpub(buffer, { maxChapters });
  say(`EPUB 解析完成：${parsed.items.length} 个条目（书名：${parsed.title || '未标注'}）`);

  // 站点目录（有序）
  const tasks = await client.getTranslateTasks(book, translator);
  const siteItems = [];
  for (const task of tasks) {
    for (const item of task.toc || []) {
      siteItems.push({
        volumeId: task.volumeId || '',
        chapterId: item.chapterId ? String(item.chapterId) : '',
        titleJp: item.titleJp || item.title || '',
        titleZh: item.titleZh || '',
      });
    }
  }
  const align = alignEpubChapters(parsed.items, siteItems);
  if (align.errors.length) {
    const e = new Error(align.errors[0]);
    e.code = 'epub_align_failed';
    e.details = align.errors;
    throw e;
  }
  say(`章节对齐：${align.pairs.length} 章可提交 / 跳过 ${align.extras.length} 个多出条目`);

  const entries = [];
  const lines = [];
  const chapters = [];
  let cursor = 0;
  let needAuth = false;

  // 抓取阶段：先把每章 chapter-task 抓齐，再统一铺位。
  // 抓取失败（传输层重试已耗尽 / 5xx）不算「跳过」，先在收尾重拉几轮——EPUB 校验常要十几分钟，
  // 为几章链路抖动整本重跑太贵。仍失败才记 status:'skip' 并带上 fetch 标记（诊断里单列）。
  const fetchChapter = async (p) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return { dto: await client.getChapterTask(book, p.chapterId, translator, p.volumeId, { sync: false }) };
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/401|未授权|凭据/.test(msg)) return { needAuth: true, err: e };
        if (attempt === 0) { await sleep(1000); continue; }
        return { err: e };
      }
    }
    return { err: new Error('章节获取失败（未知）') };
  };
  const fetched = new Array(align.pairs.length).fill(null);
  for (let i = 0; i < align.pairs.length; i += 1) {
    const r = await fetchChapter(align.pairs[i]);
    if (r.needAuth) { needAuth = true; break; }
    fetched[i] = r;
    if ((i + 1) % 20 === 0) say(`抓取站点原文 ${i + 1}/${align.pairs.length}…`);
  }
  let fetchRounds = 0;
  const maxRounds = Math.max(0, Number(fetchRetryRounds) || 0);
  for (let round = 1; !needAuth && round <= maxRounds; round += 1) {
    const pending = [];
    for (let i = 0; i < fetched.length; i += 1) {
      const r = fetched[i];
      if (r && r.err && isRetryableFetchError(r.err)) pending.push(i);
    }
    if (!pending.length) break;
    fetchRounds = round;
    say(`连接失败 ${pending.length} 章，重试第 ${round}/${maxRounds} 轮…`);
    await sleep((Number(fetchRetryDelayMs) || 0) * round);
    for (const i of pending) {
      const r = await fetchChapter(align.pairs[i]);
      if (r.needAuth) { needAuth = true; break; }
      fetched[i] = r;
    }
  }
  if (needAuth) {
    const e = new Error('凭据失效（401）：EPUB 导入准备阶段被站点拒绝——重新同步凭据后重试');
    e.code = 'need_auth';
    throw e;
  }

  for (let i = 0; i < align.pairs.length; i += 1) {
    const p = align.pairs[i];
    const epubItem = parsed.items[p.epubIndex];
    const base = {
      chapterId: p.chapterId,
      volumeId: p.volumeId,
      title: p.title || '',
      epubTitle: p.epubTitle || '',
    };
    const got = fetched[i] || { err: new Error('章节获取失败（未知）') };
    if (got.err) {
      const retryable = isRetryableFetchError(got.err);
      const msg = String((got.err && got.err.message) || got.err).slice(0, 160);
      const reason = retryable
        ? `连接失败${fetchRounds ? `（已重试 ${fetchRounds} 轮）` : ''}：${msg}`
        : `获取失败（不可重试）：${msg}`;
      chapters.push({ ...base, status: 'skip', fetch: true, retryable, reason, bridgeLines: null });
      continue;
    }
    const dto = got.dto;
    const jp = (dto.paragraphJp || []).map((x) => String(x == null ? '' : x));
    const bridge = Array.isArray(dto.oldParagraphZh) ? dto.oldParagraphZh.map((x) => String(x == null ? '' : x)) : [];
    // 回读全书清单用：跳过章的站点现有译文就是 mode=zh 导出的块内容，原样保留（长度与 jp 不符也不影响回读）
    const bridgeLines = bridge.some((l) => l.trim() !== '') ? bridge : null;
    // 桥接长度不符不再在此直接跳过：bridge 全空（该章没译过）时 buildChapterParagraphs
    // 还能走「无桥接直铺」（EPUB 非空段数 = 原文非空段数 → 按序铺位），对不上它自会拒绝。
    const built = buildChapterParagraphs({ epubParas: epubItem.paragraphs, jp, bridge, minCoverage, floor, gap });
    if (built.status === 'skip') {
      chapters.push({ ...base, status: 'skip', reason: built.reason, stats: built.stats, bridgeLines });
      continue;
    }
    const paragraphsZh = built.paragraphsZh;
    entries.push({
      chapterId: p.chapterId,
      volumeId: p.volumeId,
      title: p.title || '',
      start: cursor,
      count: paragraphsZh.length,
      jpSha1: sha1(jp.join('\n')),
    });
    for (const line of paragraphsZh) lines.push(line);
    cursor += paragraphsZh.length;
    chapters.push({ ...base, status: built.status, reason: built.reason, stats: built.stats });
    if ((i + 1) % 20 === 0) say(`铺位中 ${i + 1}/${align.pairs.length}…`);
  }

  const manifest = {
    version: 1,
    book: { key: book.key, kind: book.kind, providerId: book.providerId || '', novelId: book.novelId },
    linesTotal: lines.length,
    chapters: entries,
    exportedAt: Date.now(),
    source: 'epub',
    epubTitle: parsed.title || '',
  };
  return {
    manifest,
    lines,
    chapters,
    diagnostics: {
      epubTitle: parsed.title || '',
      epubItems: parsed.items.length,
      siteItems: siteItems.length,
      paired: align.pairs.length,
      skipped: align.extras.length,
      extras: align.extras,
      usable: entries.length,
      rejected: chapters.filter((c) => c.status === 'skip').length,
      fetchRounds,
      fetchFailed: chapters.filter((c) => c.fetch)
        .map((c) => ({ chapterId: c.chapterId, title: c.title || '', reason: c.reason, retryable: !!c.retryable })),
      keptSiteTotal: chapters.reduce((a, c) => a + ((c.stats && c.stats.keptSite) || 0), 0),
      mergedTotal: chapters.reduce((a, c) => a + ((c.stats && c.stats.merged) || 0), 0),
    },
  };
}

// 回读用「全书清单」：EPUB 契约清单只含可提交章（421/451），而 lg-readback 的块数校验
// 要求清单章数与站点导出块数一致。这里把跳过章用「站点现有译文」（准备阶段已抓的 bridgeLines）
// 补成全书清单——这些章的内容本来就来自站点，回读必然一致、不会误报；EPUB 已提交章则用契约切片。
// 返回 { manifest, lines }，写入 uploads/ 后直接喂 /run lg-readback。
export function buildEpubReadbackManifest(prepareResult) {
  const chapters = [];
  const lines = [];
  let cursor = 0;
  for (const c of prepareResult.chapters) {
    // prepareResult.chapters 顺序 = 站点目录顺序；可提交章取契约行，跳过章取 bridgeLines
    const entry = (prepareResult.manifest.chapters || []).find((e) => e.chapterId === c.chapterId);
    let slice = null;
    if (entry) slice = prepareResult.lines.slice(entry.start, entry.start + entry.count);
    else slice = Array.isArray(c.bridgeLines) && c.bridgeLines.some((l) => String(l).trim() !== '')
      ? c.bridgeLines
      : ['GPT翻译缺失。'];   // 站点导出对未译章写的就是这行标记；回读 neNoMarker 对同标记判一致（站点若是别的标记会如实报不一致）
    for (const line of slice) lines.push(line);
    chapters.push({ chapterId: c.chapterId, volumeId: c.volumeId || '', title: c.title || '', start: cursor, count: slice.length });
    cursor += slice.length;
  }
  return {
    manifest: {
      version: 1,
      book: prepareResult.manifest.book,
      linesTotal: lines.length,
      chapters,
      exportedAt: Date.now(),
      source: 'epub-readback',
    },
    lines,
  };
}
