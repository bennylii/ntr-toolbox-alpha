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
export function alignEpubChapters(epubItems, siteItems, opts = {}) {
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
  if (errors.length) {
    // 结构路径拒绝时，若有站点段数/译文（调用方抓到了 chapter-task），再用内容指纹试一次。
    // 只在结构失败时启用 → 现有能走结构路径的 EPUB 行为逐字节不变。
    const byContent = alignEpubChaptersByContent(epub, site, opts);
    if (byContent) {
      if (!byContent.errors.length) return byContent;   // 结构失败时的 extras 不可信，用内容对齐自己的
      return { pairs: [], extras: byContent.extras, missing: byContent.missing, errors: byContent.errors, stats: byContent.stats };
    }
    return { pairs: [], extras, missing, errors };
  }
  return { pairs, extras, missing, errors };
}

// ------------------------------------------------ 章节对齐（内容指纹兜底）----
// 结构路径（分组锚点）失败时才走这里：站点目录有分组项、EPUB 却是「扁平 + 站点导出器」形态
// （每章内嵌 <div class="chapter-volume-tag">，没有空正文分组项），两边段结构根本对不上。
// 判据换成「内容指纹」：站点该章原文非空段数 + 站点现有译文，做单调 DP 求最优配对。
//   · 段数完全相等 = 同一渲染来源的强证据（站点导出 → EPUB → 再导回，段数几乎逐章相等）；
//   · 站点已有译文时再加文本相似度（跨译本 Dice 0.2~0.8，无关章 0.06~0.12，分得很开）；
//   · 站点未译章没有文本证据，只靠段数 + 单调性——下游 buildChapterParagraphs 还会独立校验。
// 安全阀：配对率 < 80% 或「段数相等」占比 < 50% 一律放弃（调用方保留原结构错误，整本拒绝）。
export const EPUB_ALIGN_SKIP = 0.10;        // 跳过一个条目的代价
export const EPUB_ALIGN_EQ_COUNT = 0.60;    // 段数完全相等的基础分
export const EPUB_ALIGN_SIM_WEIGHT = 0.40;  // 文本相似度权重
export const EPUB_ALIGN_LEN_WEIGHT = 0.50;  // 段长相关性权重（语言无关：译文与原文的段落长短分布同形）
export const EPUB_ALIGN_MATCH_PENALTY = 0.25; // 每次配对的固定罚分：没有任何证据的配对（-0.25）
                                              // 必须比「两边都跳过」（-0.20）更差，否则整本会被硬配成 1:1
export const EPUB_ALIGN_MIN_COVER = 0.80;   // 配对率下限
export const EPUB_ALIGN_MIN_ANCHOR = 0.50;  // 其中「段数相等」的比例下限
export const EPUB_ALIGN_LEN_FLOOR = 0.60;   // 直铺前的段长相关性下限（见 buildChapterParagraphs）
export const EPUB_ALIGN_WIN_FLOOR = 0.80;   // 章节级「救援配对」的窗口相关性下限（站点未译章的唯一证据）
export const EPUB_RESCUE_MAX_DELTA = 24;    // 救援配对只在「站点比 EPUB 多出这么多段」以内尝试（前書き/後記的量级）
export const EPUB_RESCUE_MAX_PAIRS = 64;    // 救援只在一小撮漏配条目之间做（空隙内两两组合上限）
export const EPUB_RESCUE_MAX_GAP = 8;       // 章节级「救援配对」只在两侧都不超过 8 个未配对条目时做

// 段长先验：同一章的两次独立翻译，段落长短分布几乎同形（同一批句子、同样的折行），
// 相关系数实测「正确配对 p05 ≈ 0.90 / 中位 0.94」，错位一格就掉到 0.2 以下。
// 与文本相似度互补：站点未译章没有译文可比（跨译本 Dice 用不上），但它有**日文原文段长**。
// 先取 log 压掉长段主导（否则一章里两三个超长段会把其余段的相关性淹掉）。
const logLens = (lens) => {
  const v = (lens || []).map((x) => Math.log(1 + Number(x) || 1));
  const mean = v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
  return { v, mean };
};
const corrOfLens = (a, b, minN = 6) => {
  if (!a || !b) return 0;
  const n = Math.min(a.v.length, b.v.length);
  if (n < minN) return 0;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let k = 0; k < n; k += 1) {
    const la = a.v[k] - a.mean;
    const lb = b.v[k] - b.mean;
    num += la * lb;
    da += la * la;
    db += lb * lb;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
};

// 段长「窗口相关性」：EPUB 的一整串段落 vs 站点某段**连续窗口**的相关系数。
// corrOfLens 按位置从头比，站点多出前書き/後記时窗口整体偏移，相关性会直接掉到 0；
// 这里把窗口起点也解出来（段数不等也能比）。用于章节级救援配对与槽位拟合的判据。
const windowCorrOf = (siteLens, epubLens, minN = 12) => {
  const S = (siteLens || []).map((x) => Number(x) || 0);
  const E = (epubLens || []).map((x) => Number(x) || 0);
  if (S.length < minN || E.length < minN) return 0;
  const zE = logLens(E);
  if (E.length > S.length) return Math.max(0, corrOfLens(zE, logLens(S), minN));
  let best = 0;
  for (let off = 0; off + E.length <= S.length; off += 1) {
    const c = corrOfLens(zE, logLens(S.slice(off, off + E.length)), minN);
    if (c > best) best = c;
  }
  return Math.max(0, best);
};

const normLen = (norm) => (norm.length < 2 ? 0 : norm.length - 1);
const diceOfMaps = (a, b) => {
  if (!a.norm || !b.norm) return 0;
  if (a.norm === b.norm) return 1;
  if (!a.map.size || !b.map.size) return 0;
  const [small, big] = a.map.size <= b.map.size ? [a, b] : [b, a];
  let inter = 0;
  for (const [g, n] of small.map) {
    const m = big.map.get(g);
    if (m) inter += Math.min(n, m);
  }
  return (2 * inter) / (a.norm.length + b.norm.length - 2);
};
const fingerprintOf = (text) => {
  const norm = normalizeForMatch(text);
  return { norm, map: normLen(norm) ? bigrams(norm) : new Map() };
};

// 返回 { pairs, extras, missing, errors, stats } —— 与 alignEpubChapters 同形状，多一个 stats
// siteLens（可选）：站点每章「原文非空段落的字符长度数组」，给了就启用段长先验
export function alignEpubChaptersByContent(epubItems, siteItems, { siteCounts, siteTexts, siteLens } = {}) {
  const epub = epubItems || [];
  const site = siteItems || [];
  const counts = Array.isArray(siteCounts) ? siteCounts : null;
  if (!counts) return null;
  const extras = [];
  const missing = [];

  // EPUB 侧：空正文项是结构页（封面/目录/分卷页），直接进 extras，不参与配对
  const E = [];
  epub.forEach((it, i) => {
    const paras = it.paragraphs || [];
    if (paras.length === 0) {
      extras.push({ epubIndex: i, title: it.title || '', paragraphs: 0, reason: 'EPUB 结构页（站点目录无对应分组条目，已跳过）' });
      return;
    }
    const content = paras.map((p) => String(p == null ? '' : p)).filter((p) => p.trim() !== '');
    E.push({
      index: i,
      count: paras.length,
      lens: logLens(content.map((p) => p.length)),
      raw: content.map((p) => p.length),
      fp: fingerprintOf(content.join('')),
    });
  });
  const S = [];
  site.forEach((s, j) => {
    if (!s.chapterId) return;
    const raw = Array.isArray(siteLens) && Array.isArray(siteLens[j]) ? siteLens[j] : [];
    S.push({
      index: j,
      count: Math.max(0, Math.floor(Number(counts[j]) || 0)),
      lens: logLens(raw),
      raw,
      fp: fingerprintOf(String((siteTexts && siteTexts[j]) || '')),
    });
  });
  if (E.length === 0 || S.length === 0) return null;

  // 单调 DP：三种走法（配对 / 跳过 EPUB 项 / 跳过站点章），取总分最高路径。
  // 段数相等的格子才算相似度（其余格子文本证据无意义，也省掉 20 万次 Dice）。
  const nE = E.length;
  const nS = S.length;
  const NEG = -Infinity;
  const score = new Float64Array((nE + 1) * (nS + 1)).fill(NEG);
  const from = new Uint8Array((nE + 1) * (nS + 1)); // 0=配对 1=跳 EPUB 2=跳站点
  const at = (a, b) => a * (nS + 1) + b;
  score[at(0, 0)] = 0;
  const matchScore = (a, b) => {
    const e = E[a];
    const s = S[b];
    const eq = e.count > 0 && e.count === s.count;
    let sim = 0;
    // 文本证据只在「段数接近」的格子上算：差太远的两章比对全文既慢又没意义
    //（跨译本正确配对的段数差实测 ≤ 20%，这里放到 35% 留余量）。
    const near = Math.abs(e.count - s.count) <= Math.max(6, 0.35 * Math.max(e.count, s.count));
    if (e.fp.norm && s.fp.norm && (eq || near)) sim = diceOfMaps(e.fp, s.fp);
    // 段长先验：站点未译章（没有译文可比）唯一的结构性证据，同时也压住「段数恰好相等」的假配对。
    // 只在段数接近时算——差得远的先验没有可比意义。
    const lenCorr = near ? Math.max(0, corrOfLens(e.lens, s.lens)) : 0;
    return {
      score: (eq ? EPUB_ALIGN_EQ_COUNT : 0) + EPUB_ALIGN_SIM_WEIGHT * sim
        + EPUB_ALIGN_LEN_WEIGHT * lenCorr - EPUB_ALIGN_MATCH_PENALTY,
      eq,
      lenCorr,
    };
  };
  for (let a = 0; a <= nE; a += 1) {
    for (let b = 0; b <= nS; b += 1) {
      if (a === 0 && b === 0) continue;
      let best = NEG;
      let dir = 0;
      if (a > 0 && b > 0) {
        const prev = score[at(a - 1, b - 1)];
        if (prev > NEG) { const v = prev + matchScore(a - 1, b - 1).score; if (v > best) { best = v; dir = 0; } }
      }
      if (a > 0) {
        const prev = score[at(a - 1, b)];
        if (prev > NEG) { const v = prev - EPUB_ALIGN_SKIP; if (v > best) { best = v; dir = 1; } }
      }
      if (b > 0) {
        const prev = score[at(a, b - 1)];
        if (prev > NEG) { const v = prev - EPUB_ALIGN_SKIP; if (v > best) { best = v; dir = 2; } }
      }
      if (best > NEG) { score[at(a, b)] = best; from[at(a, b)] = dir; }
    }
  }
  // 回溯
  const pairs = [];
  const eqPairs = [];
  let a = nE;
  let b = nS;
  const skippedE = [];
  const skippedS = [];
  while (a > 0 || b > 0) {
    const dir = from[at(a, b)];
    if (dir === 0) {
      const e = E[a - 1];
      const s = S[b - 1];
      const ms = matchScore(a - 1, b - 1);
      pairs.push({ epubIndex: e.index, siteIndex: s.index, eq: ms.eq, a: a - 1, b: b - 1 });
      if (ms.eq) eqPairs.push(pairs[pairs.length - 1]);
      a -= 1; b -= 1;
    } else if (dir === 1) {
      skippedE.push(a - 1);
      a -= 1;
    } else {
      skippedS.push(b - 1);
      b -= 1;
    }
  }
  pairs.reverse();

  // 区间填补：两个可信锚点之间，若两侧剩下的条目数正好相等，段数差异就只是「换行切分不同」，
  // 按序 1:1 补齐（与 alignParagraphs 的「等段数强制 1:1、必须有锚点才生效」同一原则）。
  // 只在「左右都有锚点」的区间填——书首/书尾的空隙不填，那正是最容易错位的地方。
  const pairAtA = new Set(pairs.map((p) => p.a));
  const pairAtB = new Set(pairs.map((p) => p.b));
  const boundsE = [-1, ...pairs.map((p) => p.a).sort((x, y) => x - y), nE];
  const boundsS = [-1, ...pairs.map((p) => p.b).sort((x, y) => x - y), nS];
  const gapFilled = [];
  const filledA = new Set();
  const filledB = new Set();
  for (let k = 1; k + 2 < boundsE.length; k += 1) {
    const loE = boundsE[k];
    const hiE = boundsE[k + 1];
    const loS = boundsS[k];
    const hiS = boundsS[k + 1];
    const gapE = [];
    const gapS = [];
    for (let a2 = loE + 1; a2 < hiE; a2 += 1) gapE.push(a2);
    for (let b2 = loS + 1; b2 < hiS; b2 += 1) gapS.push(b2);
    if (!gapE.length || gapE.length !== gapS.length) continue;
    for (let m = 0; m < gapE.length; m += 1) {
      const e = E[gapE[m]];
      const s = S[gapS[m]];
      if (pairAtA.has(gapE[m]) || pairAtB.has(gapS[m])) continue;
      const np = { epubIndex: e.index, siteIndex: s.index, eq: e.count === s.count, a: gapE[m], b: gapS[m], gapFilled: true };
      pairs.push(np);
      gapFilled.push(np);
      filledA.add(gapE[m]);
      filledB.add(gapS[m]);
      if (np.eq) eqPairs.push(np);
    }
  }
  pairs.sort((x, y) => x.a - y.a);

  // ---- 救援配对（单侧漏配）----
  // DP 里「配对」要扣固定罚分（EPUB_ALIGN_MATCH_PENALTY），一个「站点段数与 EPUB 差很多、
  // 又没有译文可比」的章会算不出任何证据 → 输给「两边都跳过」，直接被丢进 extras/missing。
  // 真机：婚活圣女 第 1 章源站更新后站点 111 非空段（新增前書き/後記）而 EPUB 只有 98 段，
  // 连文本证据都没有（站点四车道译文被清空），DP 判 extras——可它其实是**正确对应**的那一章。
  // 段数不等时位置相关的相关性没意义，但「EPUB 整串段长 vs 站点某连续窗口」的窗口相关性
  // 完全独立于语言（实测正确配对 0.90，错误候选中位 0.45，最差也留 0.15 余量）。
  // 只在**同一段空隙内**（两个已确认锚点之间，或书首/书尾的空隙）的漏配条目之间做，
  // 且要求过 WIN_FLOOR + 段数差在 RESCUE_MAX_DELTA 内，避免抢已配上的章、也避免跨几十章乱配。
  const rescueAny = (() => {
    const score = (ei, si) => {
      const e = E[ei];
      const s = S[si];
      // 一侧是「该章节缺失。」占位/结构页就没有段落可比
      if (e.raw.length < 12 || s.raw.length < 12) return 0;
      // 站点比 EPUB 少 = EPUB 多出的是别的章，不救（宁可留 missing）
      if (e.raw.length > s.raw.length) return 0;
      if (s.raw.length - e.raw.length > EPUB_RESCUE_MAX_DELTA) return 0;
      const c = windowCorrOf(s.raw, e.raw);
      return c >= EPUB_ALIGN_WIN_FLOOR ? c : 0;
    };
    let gained = 0;
    // 逐空隙：空隙边界就是相邻两个锚点（-1 / nE / nS 视为书首书尾）
    for (let k = 0; k + 1 < boundsE.length; k += 1) {
      const gapE = [];
      const gapS = [];
      for (let a2 = boundsE[k] + 1; a2 < boundsE[k + 1]; a2 += 1) {
        if (!pairAtA.has(a2) && !filledA.has(a2)) gapE.push(a2);
      }
      for (let b2 = boundsS[k] + 1; b2 < boundsS[k + 1]; b2 += 1) {
        if (!pairAtB.has(b2) && !filledB.has(b2)) gapS.push(b2);
      }
      if (!gapE.length || !gapS.length) continue;
      if (gapE.length > EPUB_RESCUE_MAX_GAP || gapS.length > EPUB_RESCUE_MAX_GAP) continue;
      if (gapE.length * gapS.length > EPUB_RESCUE_MAX_PAIRS) continue;
      // 贪心 + 取最高分：每轮取当前最高分，两侧同时划掉后重算（空隙小，暴力足够）
      for (;;) {
        let best = 0;
        let bi = -1;
        let bj = -1;
        for (let x = 0; x < gapE.length; x += 1) {
          const ei = gapE[x];
          if (ei < 0) continue;
          for (let y = 0; y < gapS.length; y += 1) {
            const si = gapS[y];
            if (si < 0) continue;
            const c = score(ei, si);
            if (c > best) { best = c; bi = x; bj = y; }
          }
        }
        if (bi < 0) break;
        const e = E[gapE[bi]];
        const s = S[gapS[bj]];
        const np = { epubIndex: e.index, siteIndex: s.index, eq: e.count === s.count, a: gapE[bi], b: gapS[bj], rescued: true };
        pairs.push(np);
        if (np.eq) eqPairs.push(np);
        pairAtA.add(gapE[bi]);
        pairAtB.add(gapS[bj]);
        gapE[bi] = -1;
        gapS[bj] = -1;
        gained += 1;
      }
    }
    if (gained) pairs.sort((x, y) => x.a - y.a);
    return gained;
  })();

  for (const ei of skippedE) {
    if (pairAtA.has(ei) || filledA.has(ei)) continue;
    const idx = E[ei].index;
    extras.push({ epubIndex: idx, title: epub[idx].title || '', paragraphs: epub[idx].paragraphs.length, reason: '未找到可信对应章（段数与文本证据都不足，已跳过）' });
  }
  for (const si of skippedS) {
    if (pairAtB.has(si) || filledB.has(si)) continue;
    const s = S[si];
    missing.push({ siteIndex: s.index, chapterId: site[s.index].chapterId, titleJp: site[s.index].titleJp || '', titleZh: site[s.index].titleZh || '', reason: 'EPUB 里没有对应章节（保留站点现有译文）' });
  }
  const stats = {
    epubContent: nE, siteContent: nS, paired: pairs.length,
    equalCount: eqPairs.length,
    rescued: rescueAny,
    gapFilled: gapFilled.length,
    coverage: pairs.length / Math.max(1, Math.min(nE, nS)),
    anchorRate: pairs.length ? eqPairs.length / pairs.length : 0,
  };
  // 安全阀：配对不足 / 段数相等证据不足 → 放弃（调用方沿用结构错误，整本拒绝，不猜）
  if (stats.coverage < EPUB_ALIGN_MIN_COVER || stats.anchorRate < EPUB_ALIGN_MIN_ANCHOR) {
    return {
      pairs: [], extras, missing, stats,
      errors: [`内容指纹对齐不可信：配对 ${pairs.length}/${Math.min(nE, nS)} 章（${(stats.coverage * 100).toFixed(0)}%），其中段数相等仅 ${eqPairs.length} 章（${(stats.anchorRate * 100).toFixed(0)}%）——拒绝错位上传`],
    };
  }
  const out = pairs.map((p) => ({
    epubIndex: p.epubIndex,
    siteIndex: p.siteIndex,
    chapterId: String(site[p.siteIndex].chapterId),
    volumeId: site[p.siteIndex].volumeId || '',
    title: site[p.siteIndex].titleZh || site[p.siteIndex].titleJp || '',
    titleJp: site[p.siteIndex].titleJp || '',
    epubTitle: epub[p.epubIndex].title || '',
  }));
  return { pairs: out, extras, missing, errors: [], stats, byContent: true };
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

// 「槽位拟合」：站点槽位数 ≠ EPUB 段数时的受控定位（只用于直铺路径，不参与桥接模糊对齐）。
// 两种真实形态都靠它救回来，判据统一是**段长相关性**（语言无关，见上面 logLens 的定标）：
//   ① 站点多出的段是作者后加的「前書き / 後記 / 插图链接」——EPUB 只覆盖其中一段**连续窗口**，
//      前后多出来的段按「站点没有对应 EPUB 段」保留空串（不猜内容、也不会错位）。
//   ② 站点把一句拆成了多段（换行切分不同）——窗口内允许把相邻 1~MAX 段合并回 EPUB 的一段，
//      合并后的译文按原文总长回填到这些槽位（拆开的槽位都拿到同一段译文会重复，故只放首个槽位、
//      其余留空；空/非空模式由调用方按站点原文校正）。
// 代价函数在「log 段长的章内 z-score」上做平方差之和：等价于最大化相关性，但不需要先知道
// 哪一段对哪一段（窗口位置由 DP 一起解出来）。
export const EPUB_SLOT_GROUP_MAX = 3;
// 合并惩罚：把 k 段并成一段要额外付 (k-1) × PENALTY 的代价。
// 没有它 DP 会倾向于「顺手并两段」——并段在长度上常常也能凑出不错的 z 匹配（真机 ch1 试过：
// 只有 1 处真实拆行，不惩罚时解出 3 处）。真实拆行的证据很强（两个半段各差 ~1 个标准差），
// 0.05 的量级足以让「可并可不并」的格子选择不并。
export const EPUB_SLOT_GROUP_PENALTY = 0.05;
export function fitEpubToSlots(siteLens, epubLens, { maxGroup = EPUB_SLOT_GROUP_MAX, groupPenalty = EPUB_SLOT_GROUP_PENALTY } = {}) {
  const S = (siteLens || []).map((x) => Number(x) || 0);
  const E = (epubLens || []).map((x) => Number(x) || 0);
  const nS = S.length;
  const nE = E.length;
  if (!nS || !nE) return null;
  const zS = logLens(S);
  const zE = logLens(E);
  // logLens 只给 v/mean，标准差在这里补（z-score 齐化后才能跨章比较「相对长短」）
  const sdOf = (v, mean) => {
    const n = v.length;
    if (n < 2) return 1;
    const s = Math.sqrt(v.reduce((acc, x) => acc + (x - mean) ** 2, 0) / n);
    return s > 0 ? s : 1;
  };
  const sdS = sdOf(zS.v, zS.mean);
  const sdE = sdOf(zE.v, zE.mean);
  const zOf = (rel) => (rel - zS.mean) / sdS;
  const zEi = E.map((x) => (Math.log(1 + x) - zE.mean) / sdE);
  const dp = Array.from({ length: nS + 1 }, () => new Float64Array(nE + 1).fill(Infinity));
  const back = Array.from({ length: nS + 1 }, () => new Int32Array(nE + 1));
  // 前导空档免费：EPUB 的正文不必从站点第 0 段开始（前書き）
  for (let i = 0; i <= nS; i += 1) dp[i][0] = 0;
  for (let j = 1; j <= nE; j += 1) {
    for (let i = j; i <= nS; i += 1) {
      for (let k = 1; k <= maxGroup && i - k >= j - 1; k += 1) {
        const prev = dp[i - k][j - 1];
        if (prev === Infinity) continue;
        const merged = Math.log(1 + S.slice(i - k, i).reduce((s, x) => s + x, 0));
        const c = prev + (zOf(merged) - zEi[j - 1]) ** 2 + (k - 1) * groupPenalty;
        if (c < dp[i][j]) { dp[i][j] = c; back[i][j] = k; }
      }
    }
  }
  // 尾部空档也免费（後記）：取「用完 nE 段」里代价最小的落点
  let bestEnd = -1;
  let bestCost = Infinity;
  for (let i = 0; i <= nS; i += 1) if (dp[i][nE] < bestCost) { bestCost = dp[i][nE]; bestEnd = i; }
  if (bestEnd < 0 || bestCost === Infinity) return null;
  const groups = [];
  let i = bestEnd;
  let j = nE;
  while (j > 0) {
    const k = back[i][j];
    if (!k) return null;
    groups.push({ from: i - k, to: i, k });
    i -= k;
    j -= 1;
  }
  groups.reverse();
  const groupLens = groups.map((g) => S.slice(g.from, g.to).reduce((s, x) => s + x, 0));
  return {
    groups,
    siteFrom: groups[0].from,
    siteTo: groups[groups.length - 1].to,
    corr: corrOfLens(logLens(groupLens), logLens(E)),
    mergedCount: groups.filter((g) => g.k > 1).length,
  };
}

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
  // 直铺前的段长校验：站点未译 / 部分槽位有译的章没有旧译可比，只能靠「段数相等」定位，
  // 这是唯一一条**没有下游校验**的路径（铺完直接判 ok）。同一章的日文原文与译文段落长短
  // 分布几乎同形（实测正确配对 p05≈0.90、中位 0.94；错位一格就掉到 0.2 以下），
  // 所以段数相等还不够——相关性也必须过闸，否则「恰好同段数的相邻章」会被错铺。
  // 回归：婚活圣女 si=454（EPUB 该章只是「该章节缺失。」占位）被错配到相邻章，段数同为 67，
  // 相关性仅 0.08，旧逻辑直接铺位判 ok。
  const lensOk = () => {
    const jpLens = contentIdx.map((i) => jpList[i].length);
    // 段数太少（<6）时相关系数没有统计意义，不做判断（保持旧行为：直接铺）
    if (jpLens.length < 6) return { corr: 0, ok: true, skipped: true };
    const corr = corrOfLens(logLens(jpLens), logLens(epubContent.map((p) => p.length)));
    return { corr, ok: corr >= EPUB_ALIGN_LEN_FLOOR };
  };
  // 站点非空段数与 EPUB 非空段数相等 → 按序 1:1 直铺（需过段长闸门）。
  // 不等时退回「槽位拟合」：允许 EPUB 只覆盖一段连续窗口（前書き/後記/插图是站点后加的），
  // 并允许窗口内把站点被拆开的相邻段合并回 EPUB 的一段。判据仍是段长相关性。
  const directPlan = () => {
    const jpLens = contentIdx.map((i) => jpList[i].length);
    const epubLens = epubContent.map((p) => p.length);
    if (epubContent.length === contentIdx.length) {
      const gate = lensOk();
      return { ok: gate.ok, corr: gate.corr, groups: null, skipped: gate.skipped };
    }
    // 段数不等时只有「两侧都够长」才允许槽位拟合：短章（任一侧 < 6 段）的相关系数没有统计意义，
    // 拟合出来的窗口/合并全是瞎猜——退回「段数必须相等」，可定位才铺（与旧行为一致）。
    if (jpLens.length < 6 || epubLens.length < 6) {
      return { ok: false, corr: 0, groups: null, short: true };
    }
    const fit = fitEpubToSlots(jpLens, epubLens);
    if (!fit) return { ok: false, corr: 0, groups: null };
    return { ok: fit.corr >= EPUB_ALIGN_LEN_FLOOR, corr: fit.corr, groups: fit.groups, fit };
  };
  // 按 groups（或等段数时的一一对应）把 EPUB 译文铺进站点槽位，并返回「有意留空的槽位」。
  // 合并组（k>1）：译文只能放首个槽位，其余留空——同一段译文重复贴在几个槽位上会在回读时
  // 看着像重复段落；空槽位在站点侧是合法取值（updateChapterTranslation 只校验段落数）。
  // 前書き/後記（EPUB 里没有的那些站点点缀段）也留空：没有译文可比就是没有，不拿日文原文冒充。
  // 这些槽位进 blankSlots 白名单，由终检与 verifyImport 放行（只放行白名单内的空，其余照旧严格）。
  const layDirect = (groups) => {
    const paragraphsZhDirect = new Array(total).fill('');
    const blank = new Set();
    if (!groups) {
      for (let k = 0; k < contentIdx.length; k += 1) paragraphsZhDirect[contentIdx[k]] = epubContent[k];
    } else {
      for (let g = 0; g < groups.length; g += 1) {
        const grp = groups[g];
        paragraphsZhDirect[contentIdx[grp.from]] = epubContent[g];
        for (let s = grp.from + 1; s < grp.to; s += 1) {
          paragraphsZhDirect[contentIdx[s]] = '';
          blank.add(contentIdx[s]);
        }
      }
      // 窗口外的前書き/後記：站点有原文但 EPUB 没有对应段 → 有意留空
      for (let s = 0; s < contentIdx.length; s += 1) {
        const covered = s >= groups[0].from && s < groups[groups.length - 1].to;
        if (!covered) blank.add(contentIdx[s]);
      }
    }
    for (const i of blank) {
      if (String(paragraphsZhDirect[i] || '').trim() !== '') blank.delete(i);
    }
    return { paragraphsZh: paragraphsZhDirect, blankSlots: [...blank].sort((a, b) => a - b) };
  };
  // 直铺结果统一收口：统计 + 终检（长度 / 白名单外的空模式）
  const finishDirect = (plan, extra) => {
    const laid = layDirect(plan.groups);
    stats.matched = contentIdx.length;
    stats.coverage = 1;
    stats.lenCorr = plan.corr;
    Object.assign(stats, extra || {});
    if (plan.groups) {
      stats.slotFit = true;
      stats.merged = plan.groups.filter((g) => g.k > 1).length;
      if (plan.fit) stats.trimmed = contentIdx.length - (plan.fit.siteTo - plan.fit.siteFrom);
    }
    stats.blankSlots = laid.blankSlots.length;
    if (laid.paragraphsZh.length !== total) return fail('内部错误：铺位后长度与站点原文不一致');
    const blankSet = new Set(laid.blankSlots);
    for (let i = 0; i < total; i += 1) {
      const srcEmpty = jpList[i].trim() === '';
      const dstEmpty = String(laid.paragraphsZh[i] || '').trim() === '';
      if (srcEmpty === dstEmpty) continue;
      // 站点有原文而译文空：只允许白名单（EPUB 未覆盖的前書き/後記/并段后续槽位）
      if (!srcEmpty && dstEmpty && blankSet.has(i)) continue;
      return fail(`第 ${i + 1} 段空/非空模式与站点原文不一致（拒绝上传）`);
    }
    return { status: 'ok', paragraphsZh: laid.paragraphsZh, blankSlots: laid.blankSlots, reason: '', stats };
  };
  if (bridgeAllEmpty) {
    const plan = directPlan();
    if (!plan.ok) {
      return fail(epubContent.length === contentIdx.length
        ? `站点该章还没有译文，且 EPUB 段落长短与原文对不上（相关性 ${plan.corr.toFixed(2)}，低于 ${EPUB_ALIGN_LEN_FLOOR}）——疑似章节错位，整章跳过`
        : (plan.short
          ? `站点该章还没有译文且 EPUB 段数对不上（EPUB 非空 ${epubContent.length} / 站点原文非空 ${contentIdx.length}），段数太少无法定位，整章跳过`
          : `站点该章还没有译文且 EPUB 段数对不上（EPUB 非空 ${epubContent.length} / 站点原文非空 ${contentIdx.length}），槽位拟合相关性只有 ${plan.corr.toFixed(3)}（低于 ${EPUB_ALIGN_LEN_FLOOR}）——无法定位，整章跳过`));
    }
    return finishDirect(plan);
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
    // 段数不等时同样走「槽位拟合」，与整章未译那条路径共用同一套判据。
    const plan = directPlan();
    if (plan.ok) return finishDirect(plan, { directFill: true });
    if (epubContent.length === contentIdx.length) {
      return fail(`站点该章有 ${emptyBridge} 个正文槽位还没有译文，且 EPUB 段落长短与原文对不上（相关性 ${plan.corr.toFixed(2)}，低于 ${EPUB_ALIGN_LEN_FLOOR}）——疑似章节错位，整章跳过`);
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

  // 内容指纹兜底要先拿到「站点每章原文段数 + 现有译文」才能配对，所以抓取顺序分两种：
  //   结构对齐成功（现有 EPUB 全部走这条）→ 只抓配对上的章，行为与以前完全一致；
  //   结构对齐失败（站点有分组条目、EPUB 是扁平导出形态）→ 先全量抓一遍再配对，
  //   抓到的 DTO 缓存下来给后面的铺位复用，总请求数与结构路径持平（不翻倍）。
  const prefetched = new Map();
  const coll = () => {
    const counts = new Array(siteItems.length).fill(0);
    const texts = new Array(siteItems.length).fill('');
    const lens = new Array(siteItems.length).fill(null);
    for (let j = 0; j < siteItems.length; j += 1) {
      const dto = prefetched.get(siteItems[j].chapterId);
      if (!dto) continue;
      const jp = (dto.paragraphJp || []).map((x) => String(x == null ? '' : x));
      const bridge = Array.isArray(dto.oldParagraphZh) ? dto.oldParagraphZh.map((x) => String(x == null ? '' : x)) : [];
      counts[j] = jp.filter((x) => x.trim() !== '').length;
      texts[j] = bridge.filter((x) => x.trim() !== '').join('');
      lens[j] = jp.filter((x) => x.trim() !== '').map((x) => x.length);
    }
    return { counts, texts, lens };
  };
  const prefetchAll = async () => {
    let done = 0;
    const total = siteItems.filter((s) => s.chapterId).length;
    for (const it of siteItems) {
      if (!it.chapterId) continue;
      const r = await fetchChapter(it);
      if (r.needAuth) { needAuth = true; return false; }
      if (r.dto) prefetched.set(it.chapterId, r.dto);
      done += 1;
      if (done % 20 === 0) say(`结构对齐未通过，改用内容指纹：抓取站点章节 ${done}/${total}…`);
    }
    return true;
  };
  let align = alignEpubChapters(parsed.items, siteItems);
  if (align.errors.length) {
    say(`结构对齐未通过（${align.errors[0]}），改按内容指纹配对…`);
    if (!await prefetchAll()) {
      const e = new Error('凭据失效（401）：EPUB 导入准备阶段被站点拒绝——重新同步凭据后重试');
      e.code = 'need_auth';
      throw e;
    }
    const { counts, texts, lens } = coll();
    align = alignEpubChapters(parsed.items, siteItems, { siteCounts: counts, siteTexts: texts, siteLens: lens });
  }
  if (align.errors.length) {
    const e = new Error(align.errors[0]);
    e.code = 'epub_align_failed';
    e.details = align.errors;
    throw e;
  }
  if (align.stats) say(`内容指纹配对：${align.stats.paired} 章（段数相等 ${align.stats.equalCount} 章 / 站点缺 ${(align.missing || []).length} 章）`);
  say(`章节对齐：${align.pairs.length} 章可提交 / 跳过 ${align.extras.length} 个多出条目`);

  const fetched = new Array(align.pairs.length).fill(null);
  for (let i = 0; i < align.pairs.length; i += 1) {
    const hit = prefetched.get(align.pairs[i].chapterId);
    if (hit) { fetched[i] = { dto: hit }; continue; }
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
      // 有意留空的槽位（EPUB 没覆盖的前書き/後記、并段后的后续槽位）：verifyImport 只对
      // 清单里声明过的这些行放行空/非空不一致，未声明的照旧严格判错。没有就不写这个键
      // （保持旧清单逐字节兼容）。
      ...(built.blankSlots && built.blankSlots.length ? { blankSlots: built.blankSlots } : {}),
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
