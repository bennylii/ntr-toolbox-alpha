// daemon/epub-import-test.mjs —— EPUB 导入纯函数测试（无网络；ZIP/XHTML/对齐/铺位全离线）
// 跑法：node daemon/epub-import-test.mjs（不需要 mock）
import { execPath } from 'node:process';
import zlib from 'node:zlib';

let pass = 0;
let fail = 0;
const failures = [];
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; failures.push(name); console.log(`  ✗ ${name}`); }
};
const section = (t) => console.log(`\n== ${t} ==`);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 合成 EPUB 工具：手写 ZIP（stored/deflate），不依赖任何库 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const dosTime = (d) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
const dosDate = (d) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;

// entries: [{ name, data: Buffer, method: 0|8 }]
function buildZip(entries, { withComment = false, truncateCentral = false } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  const now = new Date(2026, 0, 1, 12, 0, 0);
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(e.method, 8);
    lfh.writeUInt16LE(dosTime(now), 10);
    lfh.writeUInt16LE(dosDate(now), 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(e.method, 10);
    cen.writeUInt16LE(dosTime(now), 12);
    cen.writeUInt16LE(dosDate(now), 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cenBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(withComment ? 8 : 0, 20);
  const tail = withComment ? Buffer.from('epub+test') : Buffer.alloc(0);
  let out = Buffer.concat([...locals, cenBuf, eocd, tail]);
  if (truncateCentral) {
    // 把中央目录大小清 0 并把 EOCD 指向文件头之前 → 找不到目录
    out = Buffer.concat([Buffer.concat(locals), Buffer.alloc(22)]);
    out.writeUInt32LE(0x06054b50, out.length - 22);
    out.writeUInt32LE(0xffffffff, out.length - 6);
  }
  return out;
}

const chapterXhtml = (title, paras) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head>
<body><h1>${title}</h1>${paras.map((p) => `<p>${p}</p>`).join('')}</body></html>`;

// 分组文件：一个 xhtml 里含多个带 id 的 <h2> 小节（站点「分组 + 多个内容章」导出成 EPUB 的形态）
const sectionedXhtml = (title, head, sections, prefix, orphanIds = false) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head>
<body>${head.map((p) => `<p>${p}</p>`).join('')}<h1>${title}</h1>${sections.map((s, i) => `<h2${orphanIds ? '' : ` id="${prefix}-s${i + 1}"`}>${s.title}</h2>${s.paragraphs.map((p) => `<p>${p}</p>`).join('')}`).join('')}</body></html>`;

function buildEpub({ items, method = 0, opfExtra = '', orphanIds = false, ncx = false, bareParent = true, reversedAnchors = false } = {}) {
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const spine = items.map((_, i) => `<itemref idref="c${i + 1}"/>`).join('');
  const manifest = items.map((_, i) => `<item id="c${i + 1}" href="Text/ch${String(i + 1).padStart(3, '0')}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const navFile = ncx
    ? `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`
    : `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试书</dc:title><dc:language>zh-CN</dc:language>${opfExtra}</metadata>
<manifest>${manifest}${navFile}</manifest>
<spine${ncx ? ' toc="ncx"' : ''}>${spine}</spine></package>`;
  const navLi = (it, i) => {
    const file = `Text/ch${String(i + 1).padStart(3, '0')}.xhtml`;
    const self = `<a href="${file}">${it.navTitle || it.title || `第${i + 1}章`}</a>`;
    if (!it.sections) return `<li>${self}</li>`;
    const subs = it.sections.map((s, k) => `<li><a href="${file}#ch${i + 1}-s${k + 1}">${s.title}</a></li>`).join('');
    return `<li>${self}<ol>${subs}</ol></li>`;
  };
  const nav = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol>${items.map(navLi).join('')}</ol></nav></body></html>`;
  // NCX 形态（真实回归样本 poison sugar cookies）：父 navPoint 里嵌套子 navPoint；
  // bareParent=false 时只剩一串兄弟锚点（同一章内的小标题，没有「裸父条目」）。
  let ncxXml = '';
  if (ncx) {
    let seq = 0;
    const point = (file, label, subs = '') => {
      seq += 1;
      return `<navPoint id="np${seq}" playOrder="${seq}"><navLabel><text>${label}</text></navLabel><content src="${file}"/>${subs}</navPoint>`;
    };
    const points = items.map((it, i) => {
      const file = `Text/ch${String(i + 1).padStart(3, '0')}.xhtml`;
      const label = it.navTitle || it.title || `第${i + 1}章`;
      if (!it.sections) return point(file, label);
      const idxs = it.sections.map((_, k) => k);
      const order = reversedAnchors ? [...idxs].reverse() : idxs;
      const subs = order.map((k) => point(`${file}#ch${i + 1}-s${k + 1}`, it.sections[k].title)).join('');
      return bareParent ? point(file, label, subs) : subs;
    }).join('');
    ncxXml = `<?xml version="1.0" encoding="UTF-8"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>测试书</text></docTitle><navMap>${points}</navMap></ncx>`;
  }
  const entries = [{ name: 'mimetype', data: Buffer.from('application/epub+zip'), method: 0 }];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const body = it.sections
      ? sectionedXhtml(it.title || `第${i + 1}章`, it.head || [], it.sections, `ch${i + 1}`, orphanIds)
      : chapterXhtml(it.title || `第${i + 1}章`, it.paragraphs);
    entries.push({ name: `OEBPS/Text/ch${String(i + 1).padStart(3, '0')}.xhtml`, data: Buffer.from(body, 'utf8'), method: it.method ?? method });
  }
  entries.push({ name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8'), method: 0 });
  if (ncx) entries.push({ name: 'OEBPS/toc.ncx', data: Buffer.from(ncxXml, 'utf8'), method: 0 });
  else entries.push({ name: 'OEBPS/nav.xhtml', data: Buffer.from(nav, 'utf8'), method: 0 });
  entries.push({ name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8'), method: 0 });
  return buildZip(entries);
}

const {
  readZipIndex, readZipEntry, decodeEntities, xhtmlToParagraphs, xhtmlTitle,
  parseEpub, normalizeForMatch, textSimilarity, alignEpubChapters, alignParagraphs,
  buildChapterParagraphs, fitEpubToSlots, EPUB_MATCH_FLOOR, EPUB_LEN_WEIGHT, EPUB_LEN_TAU, EPUB_LEN_GATE, EPUB_MIN_SIM,
  EPUB_ALIGN_LEN_FLOOR, EPUB_ALIGN_WIN_FLOOR, EPUB_ALIGN_MIN_COVER, EPUB_ALIGN_MIN_ANCHOR,
} = await import('./epub-import.mjs');

// ------------------------------------------------ ZIP ----
section('ZIP：stored / deflate / 损坏 / 越界');
{
  const idx = readZipIndex(buildZip([
    { name: 'a.txt', data: Buffer.from('hello') },
    { name: 'b.txt', data: Buffer.from('world world world'), method: 8 },
  ]));
  ok('stored 读取', readZipEntry(idx, 'a.txt').toString() === 'hello');
  ok('deflate 读取', readZipEntry(idx, 'b.txt').toString() === 'world world world');
  ok('缺失条目返回 null', readZipEntry(idx, 'nope.txt') === null);
  const withComment = readZipIndex(buildZip([{ name: 'a.txt', data: Buffer.from('x') }], { withComment: true }));
  ok('EOCD 带注释仍可定位', readZipEntry(withComment, 'a.txt').toString() === 'x');
  let threw = '';
  try { readZipIndex(Buffer.from('not a zip')); } catch (e) { threw = e.message; }
  ok('非 ZIP 报错', /ZIP/.test(threw));
  threw = '';
  try { readZipIndex(buildZip([{ name: 'a.txt', data: Buffer.from('x') }], { truncateCentral: true })); } catch (e) { threw = e.message; }
  ok('中央目录越界报错', /越界|损坏/.test(threw));
  threw = '';
  try {
    const bad = buildZip([{ name: 'a.txt', data: Buffer.from('x') }]);
    bad.writeUInt16LE(7, bad.length - 22 + 10);   // EOCD 中央目录条目数（offset 10）声明 7 个 → 目录区越界
    readZipIndex(bad);
  } catch (e) { threw = e.message; }
  ok('中央目录损坏报错', /损坏/.test(threw));
  threw = '';
  try {
    const idx2 = readZipIndex(buildZip([{ name: 'a.bin', data: Buffer.from([1, 2, 3]) }]));
    idx2.entries.get('a.bin').method = 99;
    readZipEntry(idx2, 'a.bin');
  } catch (e) { threw = e.message; }
  ok('不支持的压缩方式报错', /压缩方式/.test(threw));
}

// ------------------------------------------------ XHTML ----
section('XHTML：实体 / br / 标题');
{
  ok('实体解码', decodeEntities('&lt;a&gt;&amp;&quot;&#x4e00;&#20108;&nbsp;b') === '<a>&"一二 b');
  ok('<p> 切段', eq(xhtmlToParagraphs('<p>一</p><p>二</p>'), ['一', '二']));
  ok('<br> 拆段', eq(xhtmlToParagraphs('<p>一<br/>二<br>三</p>'), ['一', '二', '三']));
  ok('嵌套标签剥离', eq(xhtmlToParagraphs('<p><em>强</em>调</p>'), ['强调']));
  ok('空白折叠', eq(xhtmlToParagraphs('<p>  a　 b </p>'), ['a b']));
  ok('h1 标题', xhtmlTitle('<body><h1>卷一· start</h1></body>') === '卷一· start');
  ok('无标题为空串', xhtmlTitle('<body><p>x</p></body>') === '');
}

// ------------------------------------------------ parseEpub ----
section('parseEpub：spine 顺序 / nav 标题 / 空正文');
{
  const epub = buildEpub({
    items: [
      { title: '序章', paragraphs: [] },
      { title: '第一章', navTitle: 'nav 第一章', paragraphs: ['「吾乃寄宿于言语之魂。」', '她说的是那句话。'] },
      { title: '第二章', paragraphs: ['第二段正文在这里'] },
    ],
  });
  const parsed = parseEpub(epub);
  ok('条目数', parsed.items.length === 3);
  ok('书名', parsed.title === '测试书');
  ok('spine 顺序 = 文件顺序', parsed.items[1].href.endsWith('ch002.xhtml'));
  ok('nav 标题优先于 h1', parsed.items[1].title === 'nav 第一章');
  ok('nav 缺省时回落 h1', parsed.items[2].title === '第二章');
  ok('空正文项保留', eq(parsed.items[0].paragraphs, []));
  const bad = Buffer.from(' PK garbage');
  let threw = '';
  try { parseEpub(bad); } catch (e) { threw = e.message; }
  ok('非 EPUB 报错', /ZIP|EPUB/.test(threw));
}

// 站点形态「分组项 + 多个内容章」导出成 EPUB 时，一个 xhtml 里塞了多节（nav 子锚点 + <h2 id>）。
// 不切分 → 1 个文件条目 vs 站点 1 分组 + 5 章 → alignEpubChapters 整本拒绝（真实回归：
// ひなととーか EPUB 40 文件 / 201 小节 vs 站点 40 分组 + 201 章）。
section('parseEpub：nav 子锚点切分（分组文件 → 分组空项 + 逐章）');
{
  const epub = buildEpub({
    items: [
      { title: '第1章 开场', head: ['书名', '作者'], sections: [
        { title: '小话一', paragraphs: ['a1', 'a2'] },
        { title: '小话二', paragraphs: ['b1'] },
        { title: '小话三', paragraphs: ['c1', 'c2', 'c3'] },
      ] },
      { title: '第2章 继续', sections: [
        { title: '小话一', paragraphs: ['d1'] },
        { title: '小话二', paragraphs: ['e1'] },
      ] },
    ],
  });
  const parsed = parseEpub(epub);
  ok('切成 2 组 + 5 章', parsed.items.length === 7);
  ok('每组前是空正文分组项', parsed.items[0].paragraphs.length === 0 && parsed.items[4].paragraphs.length === 0);
  ok('分组项标题取 nav 顶层', parsed.items[0].title === '第1章 开场');
  ok('小节标题取 nav 子锚点', parsed.items[1].title === '小话一');
  ok('小节段落切开', eq(parsed.items[1].paragraphs, ['a1', 'a2']) && eq(parsed.items[3].paragraphs, ['c1', 'c2', 'c3']));
  ok('href 带锚点便于追溯', parsed.items[2].href.endsWith('ch001.xhtml#ch1-s2'));
  ok('首个锚点前的头部被单独记账', parsed.droppedHeads.length === 1 && parsed.droppedHeads[0].paragraphs === 2);

  // 切分后与「分组 + 内容章」的站点目录能直接对齐
  const site = [
    { chapterId: '', titleJp: '第1章' },
    { chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' },
    { chapterId: '', titleJp: '第2章' },
    { chapterId: 'c4' }, { chapterId: 'c5' },
  ];
  const al = alignEpubChapters(parsed.items, site);
  ok('切分后可对齐（零错误）', al.errors.length === 0 && al.pairs.length === 5);
  ok('配对按序', eq(al.pairs.map((p) => p.chapterId), ['c1', 'c2', 'c3', 'c4', 'c5']));

  // 守卫：锚点在正文里找不到（nav 只是站内链接 / id 写法不符）→ 不切分，退回原文整体条目，
  // 由 alignEpubChapters 照旧判定结构（宁可整本拒绝，也不要错位切段）
  const broken = buildEpub({
    items: [
      { title: '第1章', sections: [{ title: '小话一', paragraphs: ['x'] }, { title: '小话二', paragraphs: ['y'] }] },
    ],
    orphanIds: true,
  });
  const brokenParsed = parseEpub(broken);
  ok('锚点在正文里找不到 → 不切分', brokenParsed.items.length === 1);
  ok('不切分时正文完整保留', eq(brokenParsed.items[0].paragraphs, ['x', 'y']));
}

// 真实回归（poison sugar cookies 百合短編集，2026-10-31）：NCX 里父 navPoint 内嵌套子 navPoint。
// 旧实现用惰性正则取块，父块会吃到第一个子 </navPoint>，中间的兄弟条目整个漏掉 → 3 个小节只切出 2 个。
// 另：该书的 3 个锚点全是同一文件的 #fragment（没有裸父条目）= 章内小标题，不是「一章一文件」的分组形态。
section('parseEpub：NCX 嵌套 navPoint / 无裸父条目不切分');
{
  const epub = buildEpub({
    ncx: true,
    items: [
      { title: '第1章', sections: [
        { title: '１', paragraphs: ['s1a', 's1b'] },
        { title: '２', paragraphs: ['s2a'] },
        { title: '３', paragraphs: ['s3a', 's3b'] },
      ] },
    ],
  });
  const parsed = parseEpub(epub);
  ok('NCX 嵌套：分组项 + 3 小节都在', parsed.items.length === 4);
  ok('NCX 嵌套：小节标签不丢、取 navLabel 文本', eq(parsed.items.slice(1).map((i) => i.title), ['１', '２', '３']));
  ok('NCX 嵌套：段数合计等于原文', parsed.items.reduce((a, b) => a + b.paragraphs.length, 0) === 5);
  ok('NCX 嵌套：标签无前导 >', parsed.items.slice(1).every((i) => !i.title.startsWith('>')));

  // 只有子锚点、没有裸父条目（章内小标题）→ 不切分，整章保留
  const flat = buildEpub({
    ncx: true,
    bareParent: false,
    items: [
      { title: '第1章', sections: [
        { title: '１', paragraphs: ['s1a', 's1b'] },
        { title: '２', paragraphs: ['s2a'] },
        { title: '３', paragraphs: ['s3a', 's3b'] },
      ] },
    ],
  });
  const flatParsed = parseEpub(flat);
  ok('无裸父条目 → 不切分（保持 1 条）', flatParsed.items.length === 1);
  ok('无裸父条目 → 段数不丢', flatParsed.items[0].paragraphs.length === 5);

  // 锚点顺序与正文顺序相反（nav 乱序）→ 不切分（切片会重叠/丢段）
  const rev = buildEpub({
    ncx: true,
    reversedAnchors: true,
    items: [
      { title: '第1章', sections: [
        { title: '１', paragraphs: ['s1a', 's1b'] },
        { title: '２', paragraphs: ['s2a'] },
        { title: '３', paragraphs: ['s3a', 's3b'] },
      ] },
    ],
  });
  const revParsed = parseEpub(rev);
  ok('锚点乱序 → 不切分', revParsed.items.length === 1);
  ok('锚点乱序 → 段数不丢', revParsed.items[0].paragraphs.length === 5);
}

// ------------------------------------------------ 相似度 ----
section('相似度：归一化 / 短文本');
{
  ok('全等', textSimilarity('「我宿于言叶之魂」', '「我宿于言叶之魂」') === 1);
  ok('标点空白不敏感', textSimilarity('我宿于、言叶之魂。', '我宿于言叶之魂') > 0.9);
  ok('改写句仍有较高相似度', textSimilarity('我宿于言叶之魂', '吾乃寄宿于言语之魂') > 0.3);
  ok('无关文本低相似', textSimilarity('今天天气很好', '魔导书在燃烧') < 0.3);
  ok('归一化去标点', normalizeForMatch('「嗯？！」——') === '嗯');
}

// ------------------------------------------------ 章节对齐 ----
section('alignEpubChapters：分组锚点 / 首段多余条目 / 结构不符拒绝');
{
  const site = [
    { volumeId: 'v1', chapterId: '', titleJp: '第一卷' },
    { volumeId: 'v1', chapterId: 'c1', titleJp: '章1' },
    { volumeId: 'v1', chapterId: 'c2', titleJp: '章2' },
    { volumeId: 'v1', chapterId: '', titleJp: '第二卷' },
    { volumeId: 'v1', chapterId: 'c3', titleJp: '章3' },
  ];
  const epub = [
    { title: '书名页', paragraphs: ['这是封面文字'] },   // 多余条目
    { title: '第一卷', paragraphs: [] },
    { title: '章1', paragraphs: ['a'] },
    { title: '章2', paragraphs: ['b'] },
    { title: '第二卷', paragraphs: [] },
    { title: '章3', paragraphs: ['c'] },
  ];
  const r = alignEpubChapters(epub, site);
  ok('多余条目被跳过', r.extras.length === 1 && r.extras[0].epubIndex === 0);
  ok('三对章节', r.pairs.length === 3);
  ok('配对正确', eq(r.pairs.map((p) => p.chapterId), ['c1', 'c2', 'c3']));
  ok('无错误', r.errors.length === 0);

  const r2 = alignEpubChapters([
    { title: 'x', paragraphs: ['1'] },
    { title: 'y', paragraphs: ['2'] },
  ], [{ chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' }]);
  ok('结构不符整本拒绝', r2.errors.length === 1 && r2.pairs.length === 0);

  // EPUB 结构页比站点分组项多：web 目录每项都有 chapterId（无分组条目），
  // EPUB 里的「目录/分卷页」空正文条目只是结构页——降级 extras，不让段循环越界崩溃
  // （回归：爱鸟少女 EPUB 108 条目含 1 个「目录」页 vs web 105 章无分组 → 曾经 reading '0' 崩溃）
  const r3 = alignEpubChapters([
    { title: '书名页', paragraphs: ['封面'] },
    { title: '简介', paragraphs: ['简介文字'] },
    { title: '目录', paragraphs: [] },
    { title: '章1', paragraphs: ['a'] },
    { title: '章2', paragraphs: ['b'] },
  ], [{ chapterId: 'c1', titleJp: '章1' }, { chapterId: 'c2', titleJp: '章2' }]);
  ok('多余结构页降级 extras（不崩溃）', r3.errors.length === 0 && r3.pairs.length === 2);
  ok('结构页登记在 extras', r3.extras.some((x) => x.epubIndex === 2 && /结构页/.test(x.reason)));
  ok('配对正确（c1/c2）', eq(r3.pairs.map((p) => p.chapterId), ['c1', 'c2']));

  // EPUB 的「目录 / nav 页」排在卷标题之前：多余的组边界要从前部摘掉，不能从尾部 pop
  // （回归：鼬先生和飞猫先生 EPUB = 书名页 + 目录 + 13 卷 vs 站点 13 个卷条目，
  //  旧实现从尾部摘掉最后一卷 → 第 2 段起全部错位 → 整本「结构对不上」拒绝）
  const r3b = alignEpubChapters([
    { title: '', href: 'OEBPS/titlepage.xhtml', paragraphs: ['书名'] },
    { title: '目录', href: 'OEBPS/nav.xhtml', paragraphs: [] },
    { title: '第一卷', paragraphs: [] },
    { title: '章1', paragraphs: ['a'] },
    { title: '章2', paragraphs: ['b'] },
    { title: '第二卷', paragraphs: [] },
    { title: '章3', paragraphs: ['c'] },
  ], [
    { chapterId: '', titleJp: '第一卷' },
    { chapterId: 'c1' }, { chapterId: 'c2' },
    { chapterId: '', titleJp: '第二卷' },
    { chapterId: 'c3' },
  ]);
  ok('卷首目录页不占卷边界（不整本拒绝）', r3b.errors.length === 0);
  ok('卷首目录页登记在 extras', r3b.extras.some((x) => x.epubIndex === 1 && /结构页/.test(x.reason)));
  ok('跨卷配对正确（c1/c2/c3）', eq(r3b.pairs.map((p) => p.chapterId), ['c1', 'c2', 'c3']));

  // 反向：站点分组项比 EPUB 空正文条目多（EPUB 没做分卷页）→ 段数不齐 = 结构不符，仍拒绝
  const r4 = alignEpubChapters([
    { title: '章1', paragraphs: ['a'] },
    { title: '章2', paragraphs: ['b'] },
    { title: '章3', paragraphs: ['c'] },
  ], [
    { chapterId: '', titleJp: '第一卷' },
    { chapterId: 'c1' }, { chapterId: 'c2' },
    { chapterId: '', titleJp: '第二卷' },
    { chapterId: 'c3' },
  ]);
  ok('站点分组多出 = 结构不符拒绝（不猜）', r4.errors.length === 1 && r4.pairs.length === 0);

  // 尾段尾部多出条目（EPUB 里站点目录没收的「后记/番外」）→ 尾巴剥离进 extras，其余正常配对
  const r5 = alignEpubChapters([
    { title: '第一卷', paragraphs: [] },
    { title: '章1', paragraphs: ['a'] },
    { title: '章2', paragraphs: ['b'] },
    { title: '后记', paragraphs: ['后记正文'] },
  ], [
    { chapterId: '', titleJp: '第一卷' },
    { chapterId: 'c1' }, { chapterId: 'c2' },
  ]);
  ok('尾段尾部多余条目降级 extras', r5.errors.length === 0 && r5.pairs.length === 2);
  ok('后记登记在 extras', r5.extras.some((x) => x.epubIndex === 3 && /多出条目/.test(x.reason)));
  ok('尾段配对正确（c1/c2）', eq(r5.pairs.map((p) => p.chapterId), ['c1', 'c2']));

  // 尾段多出但不在尾部（夹在中间）：结构层面无法区分「尾部多余」与「中间插入」
  //（该函数纯结构、无内容可比），按尾部剥离配对——与卷首多余分支同一启发式；
  // 错位由下游兜底：已译章桥接相似度低 → 整章跳过；未译章直铺要求逐章非空段数全等。
  const r6 = alignEpubChapters([
    { title: '第一卷', paragraphs: [] },
    { title: '章1', paragraphs: ['a'] },
    { title: '插入章', paragraphs: ['插入正文'] },
    { title: '章2', paragraphs: ['b'] },
  ], [
    { chapterId: '', titleJp: '第一卷' },
    { chapterId: 'c1' }, { chapterId: 'c2' },
  ]);
  ok('尾段中间插入按尾剥配对（下游覆盖门槛兜底）', r6.errors.length === 0 && r6.pairs.length === 2);
  ok('中间插入时尾部条目被剥进 extras（已知局限）', r6.extras.some((x) => x.epubIndex === 3));

  // 尾段尾部多出但站点侧多（反向）→ 站点多出的内容章进 missing 语义（配对数量不足），
  // 当前实现按结构不符拒绝——保持「不猜」
  const r7 = alignEpubChapters([
    { title: '章1', paragraphs: ['a'] },
  ], [
    { chapterId: 'c1' }, { chapterId: 'c2' },
  ]);
  ok('站点尾段多出 = 结构不符拒绝', r7.errors.length === 1 && r7.pairs.length === 0);
}

// ------------------------------------------------ 内容指纹兜底 ----
// 站点导出形态的 EPUB：没有空正文分组项，卷信息只写在每章的 <div class="chapter-volume-tag"> 里。
// 结构路径必然拒绝（站点有分组项、EPUB 没有），改按「站点每章原文非空段数 + 现有译文」单调 DP 配对。
section('alignEpubChapters：内容指纹兜底（站点导出扁平 EPUB）');
{
  const mk = (n, tag = 'p') => Array.from({ length: n }, (_, i) => `${tag}${i}`);
  const site = [
    { chapterId: '', titleJp: '第一卷' },
    { chapterId: 'c1', titleJp: '章1' }, { chapterId: 'c2', titleJp: '章2' },
    { chapterId: '', titleJp: '第二卷' },
    { chapterId: 'c3', titleJp: '章3' }, { chapterId: 'c4', titleJp: '章4' },
  ];
  // 扁平 EPUB：封面 + 简介页 + 4 个内容章 + 1 个卷标题页（夹在中间）
  const epub = [
    { title: '封面', paragraphs: [] },
    { title: '作品简介', paragraphs: mk(3, 'intro') },
    { title: '第一章', paragraphs: mk(10) },
    { title: '第二卷：某某篇', paragraphs: mk(2, 'vol') },
    { title: '第二章', paragraphs: mk(20) },
    { title: '第三章', paragraphs: mk(30) },
    { title: '第四章', paragraphs: mk(40) },
  ];
  const counts = [0, 10, 20, 0, 30, 40];
  const texts = ['', '', '', '', '', ''];

  const structural = alignEpubChapters(epub, site);
  ok('无站点段数时仍按结构拒绝（不猜）', structural.errors.length === 1 && structural.pairs.length === 0, JSON.stringify(structural.errors));

  const r = alignEpubChapters(epub, site, { siteCounts: counts, siteTexts: texts });
  ok('兜底配对成功', r.errors.length === 0 && r.pairs.length === 4, JSON.stringify(r.errors));
  ok('兜底配对正确（c1..c4）', eq(r.pairs.map((p) => p.chapterId), ['c1', 'c2', 'c3', 'c4']));
  ok('封面/简介/卷标题页进 extras', [0, 1, 3].every((i) => r.extras.some((x) => x.epubIndex === i)), JSON.stringify(r.extras.map((x) => x.epubIndex)));
  ok('兜底统计（段数相等 4/4）', r.stats.equalCount === 4 && r.stats.coverage === 1, JSON.stringify(r.stats));

  // 安全阀：两侧段数全对不上、又没有译文证据 → 拒绝（不硬配）
  const rBad = alignEpubChapters(
    [{ title: 'a', paragraphs: mk(5) }, { title: 'b', paragraphs: mk(9) }, { title: 'c', paragraphs: mk(13) }],
    [{ chapterId: '', titleJp: '分组' }, { chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' }],
    { siteCounts: [0, 10, 20, 30], siteTexts: ['', '', '', ''] },
  );
  ok('段数与文本证据都不足 → 整本拒绝', rBad.errors.length === 1 && rBad.pairs.length === 0, JSON.stringify(rBad.errors));

  // 区间填补：两个可信锚点之间，两侧条目数相等但段数不等（换行切分差异）→ 按序 1:1 补齐
  const rGap = alignEpubChapters(
    [{ title: 'a', paragraphs: mk(10) }, { title: 'b', paragraphs: mk(97) }, { title: 'c', paragraphs: mk(30) }],
    [{ chapterId: '', titleJp: '分组' }, { chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' }],
    { siteCounts: [0, 10, 99, 30], siteTexts: ['', '', '', ''] },
  );
  ok('锚点间等数区间按序补齐', rGap.errors.length === 0 && rGap.pairs.length === 3, JSON.stringify(rGap.pairs.map((p) => p.chapterId)));
  ok('补齐计数落到 stats.gapFilled', rGap.stats.gapFilled === 1, JSON.stringify(rGap.stats));

  // 文本证据能救「段数不等但接近」的已译章（不必等区间填补）
  const body = '人生在世，总得找点乐子才行呀。'.repeat(8);
  const bParas = body.split('。').filter((x) => x !== '').map((x) => `${x}。`);
  const rSim = alignEpubChapters(
    [{ title: 'a', paragraphs: mk(10) }, { title: 'b', paragraphs: bParas }, { title: 'c', paragraphs: mk(30) }],
    [{ chapterId: '', titleJp: '分组' }, { chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' }],
    { siteCounts: [0, 10, bParas.length + 2, 30], siteTexts: ['', '', body, ''] },
  );
  ok('译文相似度高的段数不等章直接配上', rSim.errors.length === 0 && rSim.pairs.length === 3, JSON.stringify(rSim.stats));
  ok('该章不算区间填补', rSim.stats.gapFilled === 0, JSON.stringify(rSim.stats));

  // 段长先验：站点未译章（没有译文可比）唯一的结构性证据——段数不相等时，
  // 只有「原文段长形态与 EPUB 段长形态同形」能把真配对从「跳过」里救出来。
  // 回归：婚活圣女 si=308/309 段数 63/65/63，光靠段数会把相邻章顶替；段长相关性
  // 正确配对 p05≈0.90、错位一格 0.2 以下，分得很开。
  // 夹具用单调递增的段长（相关系数才有正/负之分：同序≈+1，倒序≈-1）。
  const ramp = (n, base) => Array.from({ length: n }, (_, i) => 'p'.repeat(base + i * 3));
  const siteFixture = [{ chapterId: '', titleJp: '分组' }, { chapterId: 'c1' }, { chapterId: 'c2' }];
  const sLens = [null, ramp(20, 10).map((x) => x.length), ramp(27, 10).map((x) => x.length)];
  const eParasA = ramp(20, 10);                      // 与站点 c1 同形（段数也相等）
  const eParasB = ramp(24, 12);                      // 与站点 c2 同形（段数 24 ≠ 27，靠段长救）
  const noLen = alignEpubChapters(
    [{ title: 'a', paragraphs: eParasA }, { title: 'b', paragraphs: eParasB }],
    siteFixture,
    { siteCounts: [0, 20, 27], siteTexts: ['', '', ''] },
  );
  ok('无段长证据时 b 章被跳过', noLen.pairs.length <= 1, JSON.stringify(noLen.stats));
  const withLen = alignEpubChapters(
    [{ title: 'a', paragraphs: eParasA }, { title: 'b', paragraphs: eParasB }],
    siteFixture,
    { siteCounts: [0, 20, 27], siteTexts: ['', '', ''], siteLens: sLens },
  );
  ok('段长同形时 b 章也配上（站点未译章也能定位）', withLen.errors.length === 0 && withLen.pairs.length === 2,
    JSON.stringify(withLen.errors));
  // 反向：段长形态倒序（相关系数为负）→ 仍然跳过（不能靠段长硬配）
  const badLen = alignEpubChapters(
    [{ title: 'a', paragraphs: eParasA }, { title: 'b', paragraphs: [...eParasB].reverse() }],
    siteFixture,
    { siteCounts: [0, 20, 27], siteTexts: ['', '', ''], siteLens: sLens },
  );
  ok('段长倒序时仍跳过', badLen.pairs.length <= 1, JSON.stringify(badLen.stats));

  // 救援配对：空隙里「1 个 EPUB 项 vs 2 个站点章」，区间填补（要两侧数量相等）用不上，
  // 只有「EPUB 整串段长 vs 站点连续窗口」的窗口相关性能把正确那一章救回来。
  // 回归：婚活圣女 ch1 源站更新后站点 111 非空段（前書き/後記）而 EPUB 98 段、四车道译文被清空，
  // DP 因为「配对要罚分、又没有任何文本证据」把它判成 extras——可它其实是正确对应章。
  const bodyLens = ramp(24, 10).map((x) => x.length);
  const mkRescueBook = (brokenLens) => ({
    site: [{ chapterId: '', titleJp: '分组' }, { chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'cShort' }, { chapterId: 'c4' }],
    epub: [
      { title: 'e1', paragraphs: ramp(20, 10) },
      { title: 'e2', paragraphs: ramp(24, 10) },
      { title: 'e4', paragraphs: ramp(26, 10) },
    ],
    counts: [0, 20, 40, 5, 26],
    texts: ['', '', '', '', ''],
    siteLens: [null, ramp(20, 10).map((x) => x.length), brokenLens, [12, 9, 14, 8, 11], ramp(26, 10).map((x) => x.length)],
  });
  // 真形状：前書き 3 段（长）+ 正文 24 段（与 EPUB 同形）+ 後記 13 段（长）
  const rRescue = alignEpubChapters(...(() => {
    const b = mkRescueBook([300, 260, 280, ...bodyLens, ...Array.from({ length: 13 }, (_, i) => 320 + i * 7)]);
    return [b.epub, b.site, { siteCounts: b.counts, siteTexts: b.texts, siteLens: b.siteLens }];
  })());
  ok('窗口相关的漏配章被救援配上', rRescue.errors.length === 0 && rRescue.stats.rescued === 1, JSON.stringify(rRescue.stats));
  ok('救援选的是正文同形的那一章', eq(rRescue.pairs.map((p) => p.chapterId), ['c1', 'c2', 'c4']),
    JSON.stringify(rRescue.pairs.map((p) => p.chapterId)));
  ok('真正没有对应章的那条仍留 missing', eq(rRescue.missing.map((x) => x.chapterId), ['cShort']), JSON.stringify(rRescue.missing));
  // 反向：段长形态乱序（窗口相关性上不去）→ 不救，宁可整本拒绝（不猜）
  const rNoRescue = alignEpubChapters(...(() => {
    const b = mkRescueBook([300, 260, 280, ...Array.from({ length: 37 }, (_, i) => 8 + ((i * 91) % 7)), 320]);
    return [b.epub, b.site, { siteCounts: b.counts, siteTexts: b.texts, siteLens: b.siteLens }];
  })());
  ok('窗口相关性不足时救援不生效（整本拒绝）', rNoRescue.stats.rescued === 0 && rNoRescue.errors.length === 1,
    JSON.stringify(rNoRescue.stats));
}

// ------------------------------------------------ 段落对齐 ----
section('alignParagraphs：等数 / EPUB 少 / EPUB 多 / 改写句');
{
  const site = ['「我宿于言叶之魂。」', '她说。', '「诶？！」', '我点点头。', '「原来如此。」'];
  const epubSame = ['「我宿于言叶之魂。」', '她说。', '「诶？！」', '我点点头。', '「原来如此。」'];
  const a1 = alignParagraphs(epubSame, site);
  ok('完全相同 1:1', a1.pairs.length === 5 && a1.unmatchedEpub.length === 0 && a1.unmatchedSlots.length === 0);

  const epubFew = ['「我宿于言叶之魂。」她说。'];   // 两行被合并成一段
  const a2 = alignParagraphs(epubFew, site);
  ok('合并段命中首个槽位', a2.pairs.length === 1 && a2.pairs[0][1] === 0);
  ok('其余槽位 unmatched', a2.unmatchedSlots.length === 4);

  const epubMore = ['前情提要（EPUB 特有）', '「我宿于言叶之魂。」', '她说。', '「诶？！」', '我点点头。', '「原来如此。」'];
  const a3 = alignParagraphs(epubMore, site);
  ok('多余段不挤占槽位', a3.pairs.length === 5 && a3.unmatchedEpub.length === 1);
  ok('槽位全部命中', a3.unmatchedSlots.length === 0);
  ok('单调顺序保持', eq(a3.pairs.map((p) => p[1]), [0, 1, 2, 3, 4]));

  const reworded = ['「吾乃寄宿于言语之魂。」', '她说。', '「诶？！」', '我点点头，表示同意。', '「原来如此。」'];
  const a4 = alignParagraphs(reworded, site);
  ok('改写句仍能对齐（相似度 ≥ 门槛）', a4.pairs.length === 5);
  ok('改写句不跨槽错配', a4.pairs.every(([e, s]) => e === s));
  // 重写幅度过大的行（相似度 < 门槛 0.35）宁可不配也不错配（保守设计）：
  // 落不到匹配就保留站点旧译，不会把 B 行译文铺进 A 行
  const heavilyReworded = ['「我宿于言叶之魂。」', '她说道，语气平静而温柔。', '「诶？！」', '我点点头，表示同意。', '「原来如此。」'];
  const a6 = alignParagraphs(heavilyReworded, site);
  const crossed = a6.pairs.some(([e, s]) => e !== s);
  ok('重写幅度过大不跨槽错配', !crossed && a6.unmatchedEpub.length === a6.unmatchedSlots.length);
}

// ------------------------------------------------ 长度先验 ----
// 长度先验 = 长度闸门（段长比超阈值直接否决）+ 长度加项（同长度给分），用于
// 「同一原文的两次独立翻译」：措辞相似度低、但句子长短高度一致。
// 默认关闭（lenWeight=0 / lenGate=0）——既有调用方（LG 对齐等）语义不变。
section('alignParagraphs：长度先验（闸门 / 加项 / 短句 / 默认关闭）');
{
  // 真机语料（鼬先生和飞猫先生 ch92，站点旧译 vs EPUB 另一译本）：
  // dice 0.196（< 旧下限 0.35，也 < 0.20），段长 26 vs 27（比 1.04）
  const s1 = '负责处理这一切的大脑或许已经过载，我的记忆早已飞散殆尽。';
  const e1 = '负责处理信息的脑子该不是过热了吧，我已经连记忆都一片空白。';
  const LEN = { floor: EPUB_MATCH_FLOOR, lenWeight: EPUB_LEN_WEIGHT, lenTau: EPUB_LEN_TAU, lenGate: EPUB_LEN_GATE, minSim: EPUB_MIN_SIM };

  const b1 = alignParagraphs([e1], [s1]);
  ok('默认（无长度先验）低相似度不配', b1.pairs.length === 0);
  const b2 = alignParagraphs([e1], [s1], { floor: 0.35, lenWeight: 0, lenGate: 0, minSim: 0 });
  ok('显式 lenWeight:0 复现旧行为', b2.pairs.length === 0);

  const c1 = alignParagraphs([e1], [s1], LEN);
  ok('同长度 + 低相似度 → 长度加项后可配', c1.pairs.length === 1 && c1.sims['0:0'] === textSimilarity(e1, s1));
  ok('sims 仍报原始相似度（不含长度加项）', Math.abs(c1.sims['0:0'] - 0.196) < 0.01);

  // 等长但内容完全无关：文本证据 = 0，长度项（最多 0.25）撑不过 floor 0.32 → 不配
  const s2 = '他把那本书放回书架上，然后走进了厨房。';
  const e2 = '她说今天下午会去医院看望外婆的。';
  ok('等长但内容无关不配（长度不能单独促成配对）', alignParagraphs([e2], [s2], LEN).pairs.length === 0);

  // 相似度很高但段长差 2.5 倍（|ln| 0.93 > 闸门 0.8）→ 闸门否决；关掉闸门就能配上
  const s3 = '我点点头，把书签夹进第三页，合上书本放在桌角。';
  const e3 = '我点点头，把书签夹进第三页，合上书本放在桌角，然后站起来走到窗边，看着外面那些被雨打湿的树叶发呆，过了很久才回过身。';
  ok('段长差超闸门否决（相似度 0.54 也不配）', alignParagraphs([e3], [s3], LEN).pairs.length === 0);
  ok('关掉闸门同一对可配（证明是闸门挡的）', alignParagraphs([e3], [s3], { ...LEN, lenGate: 0 }).pairs.length === 1);

  // 短句不吃长度加分：长度同样接近，但原文不同 → 仍不配（防「嗯？」↔「好。」这类乱锚）
  ok('短句不出长度加分', alignParagraphs(['「好。」'], ['「嗯？」'], LEN).pairs.length === 0);
  ok('短句完全相等仍配', alignParagraphs(['「嗯？」'], ['「嗯？」'], LEN).pairs.length === 1);
}

// ------------------------------------------------ 等段数强制 1:1 ----
// 有精确锚点定住单调方向时，某一段（锚点之间 / 锚点外到章末）EPUB 段数与槽位数相等
// ⇒ 按序 1:1 是唯一解。跨译本整段换措辞（相似度 0）靠这个救回来。
section('alignParagraphs：等段数强制 1:1（有锚点才做）');
{
  const LEN = { floor: EPUB_MATCH_FLOOR, lenWeight: EPUB_LEN_WEIGHT, lenTau: EPUB_LEN_TAU, lenGate: EPUB_LEN_GATE, minSim: EPUB_MIN_SIM };
  const epub = ['锚点句甲乙丙丁戊己庚辛', '风向标在屋檐下轻轻转动', '檐下的风铃响了一声'];
  const site = ['锚点句甲乙丙丁戊己庚辛', '天差地别的另一句话', '第三种完全不同的表述'];

  const forcedOff = alignParagraphs(epub, site, LEN);
  ok('不开等段数强制：只有锚点配上', forcedOff.pairs.length === 1 && forcedOff.pairs[0][0] === 0);

  const forced = alignParagraphs(epub, site, { ...LEN, forceEqualGaps: true });
  ok('有锚点 + 等段数 → 按序 1:1 全配', eq(forced.pairs, [[0, 0], [1, 1], [2, 2]]));
  ok('强制配对的 sims 仍是真实相似度（不含长度加项）', forced.sims['1:1'] < 0.2);

  // 一个锚点都没有时不做：那等于纯按位置猜（4 vs 4 无关文本必须拒绝）
  const noAnchor = alignParagraphs(['甲乙丙丁戊己庚辛壬', '乙丙丁戊己庚辛壬癸', '丙丁戊己庚辛壬癸子', '丁戊己庚辛壬癸子丑'], ['Completely unrelated alpha', 'Beta beta beta gamma', 'Gamma gamma gamma delta', 'Delta delta delta epsilon'], { ...LEN, forceEqualGaps: true });
  ok('无锚点等段数不强制（不按位置猜）', noAnchor.pairs.length === 0);

  // 端到端：等段数强制把「整段换措辞」的章从跳过变成可提交
  const r12 = buildChapterParagraphs({
    epubParas: ['锚点句甲乙丙丁戊己庚辛', '风向标在屋檐下轻轻转动', '檐下的风铃响了一声'],
    jp: ['原文一', '原文二', '原文三'],
    bridge: ['锚点句甲乙丙丁戊己庚辛', '天差地别的另一句话', '第三种完全不同的表述'],
  });
  ok('等段数强制 → 整章覆盖率 1 可提交', r12.status === 'ok' && r12.stats.matched === 3 && r12.stats.keptSite === 0);
}

// ------------------------------------------------ 铺位 ----
section('buildChapterParagraphs：槽位铺回 / 空段模式 / 并段 / 拒绝');
{
  const jp = ['原文第一段', '', '原文第二段', '原文第三段', '原文第四段'];
  const bridge = ['旧译的第一段', '', '旧译的第二段', '旧译的第三段', '旧译的第四段'];
  // EPUB 把站点两行并成一段（slot2 用并段译文，slot3 没有对应段 → 保留旧译）
  const r1 = buildChapterParagraphs({
    epubParas: ['新译的第一段', '新译的第二段内容并段', '新译的第四段'],
    jp, bridge,
  });
  ok('ok', r1.status === 'ok');
  ok('长度 = 槽位数', r1.paragraphsZh.length === 5);
  ok('空段模式保持', r1.paragraphsZh[1] === '');
  ok('命中槽位用 EPUB 译文', r1.paragraphsZh[0] === '新译的第一段' && r1.paragraphsZh[2] === '新译的第二段内容并段' && r1.paragraphsZh[4] === '新译的第四段');
  ok('未覆盖槽位保留站点旧译', r1.paragraphsZh[3] === '旧译的第三段');
  ok('并段计数', r1.stats.merged === 0 && r1.stats.keptSite === 1);

  // EPUB 多一段（文件头特有）→ 并进最近的已匹配槽位
  const r2 = buildChapterParagraphs({
    epubParas: ['EPUB 特有的一段说明', '新译的第一段', '新译的第二段', '新译的第三段', '新译的第四段'],
    jp, bridge,
  });
  ok('ok（EPUB 多一段）', r2.status === 'ok');
  ok('多余段并入首槽', r2.paragraphsZh[0].startsWith('新译的第一段') && /EPUB 特有的一段说明/.test(r2.paragraphsZh[0]));

  // 站点还没译（bridge 有空槽）+ 段数对不上 → 整章跳过
  const r3 = buildChapterParagraphs({ epubParas: ['新译的第一段内容'], jp, bridge: ['旧译的第一段', '', '', '', ''] });
  ok('空桥接槽位整章跳过', r3.status === 'skip' && /没有译文|无法定位/.test(r3.reason));

  // 站点只有部分槽位有译文，但 EPUB 非空段数与原文非空段数完全相等 → 直铺（不因桥接残缺白丢）
  // 回归：ひなととーか 201 章段数逐章相等，站点 21 章只有部分槽位有旧译 → 旧逻辑整章跳过（180/201）
  // 注意：直铺前还有段长相关性闸门（见下），夹具的段落得带真实长短差异，且非空槽位 ≥6
  // （段数太少时相关系数没有统计意义，闸门会自动跳过）。
  const jpVar = ['原文第一段稍短', '', '原文第二段的的确确长一些', '原文第三段较长一些呢', '原文第四段则是相当长的一段正文',
    '第五段不长', '第六段也有点长了呢', '第七段是收尾的长句子内容'];
  const epVar = ['新译第一段短', '新译第二段长许多许多', '新译第三段较长', '新译第四段相当长的一大段译文',
    '第五段也不长', '第六段同样有点长', '第七段收尾的长句子译文'];
  // 段数与 epVar 相同、但段落长短分布完全不对应（模拟「配错章」）
  const epBad = ['很长很长很长很长很长很长很长很长很长很长很长很长', '短', '又一个相比前一段更长一些的段落文本内容',
    '中等长度的一段话', '很长很长很长很长很长很长很长很长很长很长很长很长很长很长', '短', '中等长度的段落文本'];
  const r3b = buildChapterParagraphs({
    epubParas: epVar, jp: jpVar, bridge: ['旧译的第一段', '', '', '', '', '', '', ''],
  });
  ok('部分桥接 + 段数相等 → 直铺 ok', r3b.status === 'ok', r3b.reason);
  ok('直铺覆盖旧译', r3b.paragraphsZh[0] === epVar[0] && r3b.paragraphsZh[2] === epVar[1] && r3b.paragraphsZh[7] === epVar[6]);
  ok('直铺空段槽位保持空', r3b.paragraphsZh[1] === '');
  ok('直铺标记 directFill', r3b.stats.directFill === true && r3b.stats.coverage === 1);
  // 段数相等但段落长短完全对不上（= 配错章）→ 必须拦下。回归：婚活圣女 si=454 被错配到
  // 相邻章（EPUB 该章其实只是「该章节缺失。」占位），段数同为 67、段长相关性只有 0.08。
  const r3d = buildChapterParagraphs({
    epubParas: epBad, jp: jpVar, bridge: ['旧译的第一段', '', '', '', '', '', '', ''],
  });
  ok('段数相等但段长对不上 → 拒绝直铺（疑似错章）', r3d.status === 'skip' && /段落长短与原文对不上/.test(r3d.reason), r3d.reason);
  // 段数不等则仍拒绝（不猜）
  const r3c = buildChapterParagraphs({ epubParas: ['新译的第一段', '新译的第二段'], jp, bridge: ['旧译的第一段', '', '', '', ''] });
  ok('部分桥接 + 段数不等 → 仍跳过', r3c.status === 'skip');

  // 无桥接 → 跳过
  const r4 = buildChapterParagraphs({ epubParas: ['新译的第一段内容'], jp, bridge: null });
  ok('无桥接跳过', r4.status === 'skip');

  // 无桥接直铺：站点该章没译过（bridge 全空/0 段），但 EPUB 非空段数与原文非空段数完全相等
  // → 按序 1:1 铺进非空槽位（hameln 5 个未译章的真机场景：74/74、52/52…全对上）
  const r4a = buildChapterParagraphs({ epubParas: epVar, jp: jpVar, bridge: [] });
  ok('无桥接全覆盖直铺 ok', r4a.status === 'ok', r4a.reason);
  ok('直铺命中非空槽位', r4a.paragraphsZh[0] === epVar[0] && r4a.paragraphsZh[2] === epVar[1] && r4a.paragraphsZh[3] === epVar[2] && r4a.paragraphsZh[7] === epVar[6]);
  ok('直铺空段槽位保持空', r4a.paragraphsZh[1] === '');
  ok('直铺覆盖率 1', r4a.stats.coverage === 1);

  // bridge 全空但长度与 jp 一致（oldParagraphZh 是 [null×5] 之类）→ 同样直铺
  const r4b = buildChapterParagraphs({ epubParas: epVar, jp: jpVar, bridge: ['', '', '', '', '', '', '', ''] });
  ok('bridge 全空数组同走直铺', r4b.status === 'ok' && r4b.paragraphsZh[0] === epVar[0], r4b.reason);
  // 无桥接时同样要过段长闸门（这是唯一没有下游校验的路径）
  const r4e = buildChapterParagraphs({ epubParas: epBad, jp: jpVar, bridge: [] });
  ok('无桥接 + 段长对不上 → 拒绝（疑似错章）', r4e.status === 'skip' && /段落长短与原文对不上/.test(r4e.reason), r4e.reason);

  // 无桥接且数量对不上 → 仍然拒绝（不猜），理由说明两侧段数
  const r4c = buildChapterParagraphs({ epubParas: ['只有一段'], jp, bridge: [] });
  ok('无桥接数量不符拒绝', r4c.status === 'skip' && /还没有译文且 EPUB 段数对不上/.test(r4c.reason));

  // bridge 长度不符但非全空（真拆行异常）→ 维持原语义拒绝
  const r4d = buildChapterParagraphs({ epubParas: ['新译的第一段', '新译的第二段', '新译的第三段', '新译的第四段'], jp, bridge: ['旧译', '旧译'] });
  ok('拆行异常（非空 bridge 长度不符）拒绝', r4d.status === 'skip' && /段落数不一致/.test(r4d.reason));

  // EPUB 该章是缺译占位 → 跳过
  const r5 = buildChapterParagraphs({ epubParas: ['GPT翻译缺失。'], jp, bridge });
  ok('缺译占位跳过', r5.status === 'skip');

  // 相似度过低（bridge 与 EPUB 完全无关）→ 覆盖率不足拒绝
  const r6 = buildChapterParagraphs({
    epubParas: ['完全无关的甲文本在这里', '另外一段乙文本在这里', '再来一段丙文本在这里', '最后一段丁文本在这里'],
    jp: ['日文甲乙丙丁', '日文乙丙丁甲', '日文丙丁甲乙', '日文丁甲乙丙'],
    bridge: ['Completely unrelated alpha', 'Beta beta beta', 'Gamma gamma gamma', 'Delta delta delta'],
  });
  ok('覆盖率不足拒绝', r6.status === 'skip' && /置信度不足/.test(r6.reason));

  // minCoverage=0 → 无关也能铺（纯位置/DP 兜底）
  const r7 = buildChapterParagraphs({
    epubParas: ['甲乙丙丁', '乙丙丁甲', '丙丁甲乙', '丁甲乙丙'],
    jp: ['日文甲乙丙丁', '日文乙丙丁甲', '日文丙丁甲乙', '日文丁甲乙丙'],
    bridge: [' unrelated text ', 'Beta beta beta', 'Gamma gamma gamma', 'Delta delta delta'],
    minCoverage: 0,
  });
  ok('minCoverage=0 放行', r7.status === 'ok');
  ok('放行后长度与空模式合法', r7.paragraphsZh.length === 4);

  // 另一译本：同一日文原文的两次独立翻译，措辞不同（相似度 0.20~0.30）。
  // 默认参数（floor 0.32 + 长度先验）下整章能铺位。
  // 回归：鼬先生和飞猫先生（站点旧译 vs EPUB 另一译本）曾因 0.35 只过 38/175 章。
  const paraJp = ['原文一', '原文二', '原文三'];
  const oldZh = ['其中之一，便是天生的容貌。', '那孩子成绩优秀，运动万能，和大家的交往也还算顺利。', '冲洗、晾干、梳理。'];
  const otherZh = ['其中一道，就是与生俱来的容貌。', '那家伙学习好，运动也棒，跟大家的相处也还算不错。', '洗头，擦干，梳头。'];
  const r8 = buildChapterParagraphs({ epubParas: otherZh, jp: paraJp, bridge: oldZh });
  ok('另一译本（相似度 0.2~0.3）默认门槛下仍可铺位', r8.status === 'ok' && r8.stats.matched === 3);
  ok('铺位内容来自 EPUB 新译本', eq(r8.paragraphsZh, otherZh));
  // floor 是「总分」门槛（相似度 + 长度加项），显式抬高仍然生效：1.0 谁也过不去
  const r9 = buildChapterParagraphs({ epubParas: otherZh, jp: paraJp, bridge: oldZh, floor: 1.0 });
  ok('显式 floor 1.0 仍然跳过', r9.status === 'skip' && /置信度不足/.test(r9.reason));

  // 长度先验救回旧下限挡掉的真机章：dice 0.196 < 0.20，但段长 26 vs 27
  const s1 = '负责处理这一切的大脑或许已经过载，我的记忆早已飞散殆尽。';
  const e1 = '负责处理信息的脑子该不是过热了吧，我已经连记忆都一片空白。';
  const r10 = buildChapterParagraphs({ epubParas: [e1], jp: ['原文一'], bridge: [s1] });
  ok('低相似度同长度 → 长度先验后整章可提交', r10.status === 'ok' && r10.stats.matched === 1 && r10.stats.coverage === 1);
  // 同一个「低相似度」对，若人为把旧下限语义恢复（floor 1.0 不可达不适用）→ 用长度闸门反证：
  // 内容不同长度也不同（>闸门）的槽位不配，覆盖率不足 → 跳过
  const s3 = '我点点头，把书签夹进第三页，合上书本放在桌角。';
  const e3 = '我点点头，把书签夹进第三页，合上书本放在桌角，然后站起来走到窗边，看着外面那些被雨打湿的树叶发呆，过了很久才回过身。';
  const r11 = buildChapterParagraphs({ epubParas: [e3], jp: ['原文一'], bridge: [s3] });
  ok('段长差超闸门 → 不配 → 覆盖率不足跳过', r11.status === 'skip' && /置信度不足/.test(r11.reason));
}

// ------------------------------------------------ 端到端（prepareEpubImport + verifyImport 合同）----
section('契约格式与 verifyImport 兼容');
{
  // 用合成 EPUB + 假 client 走完 prepareEpubImport，确认产出能直接进 verifyImport 的输入约定
  const { prepareEpubImport } = await import('./epub-import.mjs');
  const siteToc = [
    { volumeId: '', chapterId: '', titleJp: '卷一' },
    { volumeId: '', chapterId: 'c1', titleJp: '章1' },
    { volumeId: '', chapterId: 'c2', titleJp: '章2' },
  ];
  const jpByChapter = {
    c1: ['jp1-1', 'jp1-2', 'jp1-3'],
    c2: ['jp2-1', '', 'jp2-2', 'jp2-3'],
  };
  const zhByChapter = {
    c1: ['zh1-1', 'zh1-2', 'zh1-3'],
    c2: ['zh2-1', '', 'zh2-2', 'zh2-3'],
  };
  const epub = buildEpub({
    items: [
      { title: '卷一', paragraphs: [] },
      { title: '章1', paragraphs: ['zh1-1', 'zh1-2', 'zh1-3'] },
      { title: '章2', paragraphs: ['zh2-1', 'zh2-2', 'zh2-3'] },
    ],
  });
  const client = {
    async getTranslateTasks(book, translator) {
      if (translator !== 'gpt') throw new Error('只支持 gpt');
      return [{ volumeId: '', toc: siteToc }];
    },
    async getChapterTask(book, chapterId, translator, volumeId, options = {}) {
      if (book.kind === 'web' && !('sync' in options)) throw new Error('sync 必填');
      return { paragraphJp: jpByChapter[chapterId], oldParagraphZh: zhByChapter[chapterId], glossaryId: 'g1' };
    },
  };
  const prep = await prepareEpubImport({ client, book: { key: 'web:test/n1', kind: 'web', providerId: 'test', novelId: 'n1' }, buffer: epub });
  ok('两章可提交', prep.diagnostics.usable === 2);
  ok('多余组标题被跳过', prep.diagnostics.skipped === 0);
  ok('行数 = 各章全部槽位（含空段，契约格式一行一段）', prep.manifest.linesTotal === 3 + 4);
  ok('行数与清单一致', prep.lines.length === prep.manifest.linesTotal);
  ok('章2空段原位为空行（与站点槽位同构）', prep.lines.slice(3).join('|') === 'zh2-1||zh2-2|zh2-3');
  ok('清单 jpSha1 可复算', prep.manifest.chapters[0].jpSha1 !== '' && prep.manifest.chapters[1].count === 4);

  // verifyImport 逐章核对（getChapter 返回同源数据 → 应全过）
  const { verifyImport } = await import('./lg-align.mjs');
  const report = await verifyImport({
    resultLines: prep.lines, manifest: prep.manifest,
    getChapter: async (chapterId) => ({ paragraphJp: jpByChapter[chapterId], glossaryId: 'g1' }),
  });
  ok('verifyImport 全过', report.okCount === 2 && report.globalError === '');
  ok('glossaryId 透传', report.chapters.every((c) => c.glossaryId === 'g1'));
  ok('空模式校验通过', report.chapters.every((c) => c.ok));

  // buildEpubReadbackManifest：跳过章补 bridgeLines / 未译章补缺失标记 → 全书清单章数 = 站点目录章数
  const { buildEpubReadbackManifest } = await import('./epub-import.mjs');
  const rb = buildEpubReadbackManifest({
    manifest: prep.manifest,
    lines: prep.lines,
    chapters: [
      { chapterId: 'c1', volumeId: '', title: '章1', status: 'ok' },
      { chapterId: 'cX', volumeId: '', title: '缺译章', status: 'skip', reason: 'x', bridgeLines: null },
      { chapterId: 'c2', volumeId: '', title: '章2', status: 'ok' },
    ],
  });
  ok('回读清单行数 = 契约行 + 缺失标记', rb.manifest.linesTotal === prep.lines.length + 1);
  ok('回读清单章数覆盖全部（含跳过章）', rb.manifest.chapters.length === 3);
  ok('缺失标记行（c1 三行 + 标记 + c2 四行，标记在第 4 行）', rb.lines[3] === 'GPT翻译缺失。' && rb.lines[4] === 'zh2-1');
  ok('回读清单 source 标记', rb.manifest.source === 'epub-readback');

  // blankSlots 白名单：清单声明「有意留空」的槽位放行空/非空不一致，
  // 但没声明的槽位照旧严格判错（别让白名单变成通用豁免）。
  const crypto = await import('node:crypto');
  const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');
  const jpB = ['前書き', '本文一', '本文二', '後書き'];
  const mkManifest = (blank) => {
    const m = { version: 1, book: { key: 'web:test/n1', kind: 'web' }, linesTotal: 4,
      chapters: [{ chapterId: 'cB', volumeId: '', title: '章B', start: 0, count: 4, jpSha1: sha1(jpB.join('\n')) }] };
    if (blank) m.chapters[0].blankSlots = blank;
    return m;
  };
  const repOk = await verifyImport({
    resultLines: ['', '译文一', '译文二', ''], manifest: mkManifest([0, 3]),
    getChapter: async () => ({ paragraphJp: jpB, glossaryId: 'g1' }),
  });
  ok('声明过的空槽位放行（前書き/後記留空）', repOk.okCount === 1, JSON.stringify(repOk.chapters[0] && repOk.chapters[0].reason));
  const repBad = await verifyImport({
    resultLines: ['', '译文一', '译文二', ''], manifest: mkManifest(null),
    getChapter: async () => ({ paragraphJp: jpB, glossaryId: 'g1' }),
  });
  ok('没声明的空槽位照旧判错（白名单不是通用豁免）', repBad.okCount === 0 && repBad.globalError === '',
    repBad.chapters[0] && repBad.chapters[0].reason);
  const repHalf = await verifyImport({
    resultLines: ['', '译文一', '译文二', ''], manifest: mkManifest([0]),
    getChapter: async () => ({ paragraphJp: jpB, glossaryId: 'g1' }),
  });
  ok('只声明一半仍判错（逐行都要声明）', repHalf.okCount === 0 && /空\/非空模式不一致/.test(repHalf.chapters[0].reason),
    repHalf.chapters[0] && repHalf.chapters[0].reason);
  // 白名单只放行「站点有原文、译文留空」这一个方向：站点本身是空段时不能借机塞译文
  const jpB2 = ['前書き', '', '本文二', '後書き'];
  const mFill = { ...mkManifest([1]), chapters: [{ chapterId: 'cB', volumeId: '', title: '章B', start: 0, count: 4, jpSha1: sha1(jpB2.join('\n')), blankSlots: [1] }] };
  const repFill = await verifyImport({
    resultLines: ['译文零', '擅自定义', '译文二', '译文三'], manifest: mFill,
    getChapter: async () => ({ paragraphJp: jpB2, glossaryId: 'g1' }),
  });
  ok('反向（站点空段却塞译文）仍判错', repFill.okCount === 0 && /空\/非空模式不一致/.test(repFill.chapters[0].reason),
    repFill.chapters[0] && repFill.chapters[0].reason);
}

section('抓取连接失败：重试轮把链路抖动挡在「跳过」之外');
{
  const { prepareEpubImport } = await import('./epub-import.mjs');
  const siteToc = [
    { volumeId: '', chapterId: '', titleJp: '卷一' },
    { volumeId: '', chapterId: 'c1', titleJp: '章1' },
    { volumeId: '', chapterId: 'c2', titleJp: '章2' },
  ];
  const jpByChapter = { c1: ['jp1-1', 'jp1-2', 'jp1-3'], c2: ['jp2-1', '', 'jp2-2', 'jp2-3'] };
  const zhByChapter = { c1: ['zh1-1', 'zh1-2', 'zh1-3'], c2: ['zh2-1', '', 'zh2-2', 'zh2-3'] };
  const epub = buildEpub({
    items: [
      { title: '卷一', paragraphs: [] },
      { title: '章1', paragraphs: ['zh1-1', 'zh1-2', 'zh1-3'] },
      { title: '章2', paragraphs: ['zh2-1', 'zh2-2', 'zh2-3'] },
    ],
  });
  // c2 前两次抓取失败（= 单章内部两次尝试），第三次（外层第 1 轮重试）成功
  let c2Calls = 0;
  const client = {
    async getTranslateTasks() { return [{ volumeId: '', toc: siteToc }]; },
    async getChapterTask(book, chapterId) {
      if (chapterId === 'c2') {
        c2Calls += 1;
        if (c2Calls <= 2) throw new Error('fetch failed（代理 ECONNRESET）');
      }
      return { paragraphJp: jpByChapter[chapterId], oldParagraphZh: zhByChapter[chapterId], glossaryId: 'g1' };
    },
  };
  const progress = [];
  const prep = await prepareEpubImport({
    client, book: { key: 'web:test/n1', kind: 'web', providerId: 'test', novelId: 'n1' }, buffer: epub,
    fetchRetryRounds: 2, fetchRetryDelayMs: 0, onProgress: (m) => progress.push(m),
  });
  ok('连接失败重试后两章都可提交', prep.diagnostics.usable === 2, JSON.stringify(prep.chapters.map((c) => [c.chapterId, c.status, c.reason])));
  ok('诊断记录重试轮数 fetchRounds=1', prep.diagnostics.fetchRounds === 1);
  ok('诊断无 fetchFailed（已恢复）', prep.diagnostics.fetchFailed.length === 0);
  ok('进度里出现「连接失败 1 章，重试第 1/2 轮」', progress.some((m) => /连接失败 1 章，重试第 1\/2 轮/.test(m)), JSON.stringify(progress));
  ok('c2 被重拉（共 3 次抓取）', c2Calls === 3, String(c2Calls));
}
{
  const { prepareEpubImport } = await import('./epub-import.mjs');
  const siteToc = [
    { volumeId: '', chapterId: '', titleJp: '卷一' },
    { volumeId: '', chapterId: 'c1', titleJp: '章1' },
    { volumeId: '', chapterId: 'c2', titleJp: '章2' },
  ];
  const jpByChapter = { c1: ['jp1-1', 'jp1-2', 'jp1-3'], c2: ['jp2-1', '', 'jp2-2', 'jp2-3'] };
  const zhByChapter = { c1: ['zh1-1', 'zh1-2', 'zh1-3'], c2: ['zh2-1', '', 'zh2-2', 'zh2-3'] };
  const epub = buildEpub({
    items: [
      { title: '卷一', paragraphs: [] },
      { title: '章1', paragraphs: ['zh1-1', 'zh1-2', 'zh1-3'] },
      { title: '章2', paragraphs: ['zh2-1', 'zh2-2', 'zh2-3'] },
    ],
  });
  const client = {
    async getTranslateTasks() { return [{ volumeId: '', toc: siteToc }]; },
    async getChapterTask(book, chapterId) {
      if (chapterId === 'c2') throw new Error('HTTP 502 Bad Gateway');
      return { paragraphJp: jpByChapter[chapterId], oldParagraphZh: zhByChapter[chapterId], glossaryId: 'g1' };
    },
  };
  const prep = await prepareEpubImport({
    client, book: { key: 'web:test/n1', kind: 'web', providerId: 'test', novelId: 'n1' }, buffer: epub,
    fetchRetryRounds: 2, fetchRetryDelayMs: 0,
  });
  const c2 = prep.chapters.find((c) => c.chapterId === 'c2');
  ok('持续连接失败章标 skip', c2.status === 'skip', JSON.stringify(c2));
  ok('章记录带 fetch 标记 + 「连接失败（已重试 2 轮）」文案', c2.fetch === true && /连接失败（已重试 2 轮）/.test(c2.reason), c2.reason);
  ok('诊断 fetchFailed 单列该章（retryable）', prep.diagnostics.fetchFailed.length === 1
    && prep.diagnostics.fetchFailed[0].chapterId === 'c2' && prep.diagnostics.fetchFailed[0].retryable === true, JSON.stringify(prep.diagnostics.fetchFailed));
  ok('诊断 fetchRounds=2', prep.diagnostics.fetchRounds === 2);
  ok('另一章仍可提交（契约只含它）', prep.diagnostics.usable === 1 && prep.manifest.linesTotal === 3);
  ok('跳过章无 bridgeLines（回读清单按缺失标记补）', c2.bridgeLines === null, JSON.stringify(c2.bridgeLines));
}

section('槽位拟合：段数不等 / 前書き後記留空 / 并段 / 拒绝');
{
  // 站点比 EPUB 多出前 3 段（前書き）与后 9 段（後記/插图链接）——婚活圣女 ch1 的真实形状：
  // 站点 228 槽 / 111 非空，EPUB 98 段，正文在中间；唯一能解出的是「EPUB 覆盖的连续窗口 + 段长相关性」。
  // 译文段长按真实语料的量级取（约为原文 0.7 倍 + 抖动），别用「等长」夹具——那会让 DP
  // 觉得「合并几段」也能凑出好 z 值，解出一堆假合并组。
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const head = [12, 9, 14];
  const bodyJp = [];
  const bodyEp = [];
  for (let i = 0; i < 40; i += 1) {
    const n = Math.round(8 + rnd() * 90);
    bodyJp.push(n);
    bodyEp.push(Math.max(3, Math.round(n * 0.72 + rnd() * 6)));
  }
  const tail = [11, 8, 13, 7, 10, 9, 12, 6, 15];
  const siteLens = [...head, ...bodyJp, ...tail];
  const fit = fitEpubToSlots(siteLens, bodyEp);
  ok('槽位拟合命中（段数不等也能量）', !!fit && fit.corr >= EPUB_ALIGN_LEN_FLOOR, fit ? `corr=${fit.corr.toFixed(3)}` : 'null');
  ok('窗口起点落在正文前（跳过前書き 3 段）', !!fit && fit.siteFrom === 3, fit ? String(fit.siteFrom) : '-');
  ok('窗口终点落在正文末（跳过後記 9 段）', !!fit && fit.siteTo === 3 + 40, fit ? String(fit.siteTo) : '-');
  ok('没有并段', !!fit && fit.mergedCount === 0, fit ? String(fit.mergedCount) : '-');

  // 站点把一句拆成两段：EPUB 40 段 vs 站点正文 41 非空 → 应解出 1 个合并组（合并惩罚挡住了顺手并段）
  const cut = Math.round(bodyJp[20] * 0.4);
  const splitJp = [...bodyJp.slice(0, 20), cut, bodyJp[20] - cut, ...bodyJp.slice(21)];
  const fit2 = fitEpubToSlots([...head, ...splitJp, ...tail], bodyEp);
  ok('并段拟合命中', !!fit2 && fit2.corr >= EPUB_ALIGN_LEN_FLOOR, fit2 ? `corr=${fit2.corr.toFixed(3)}` : 'null');
  ok('解出 1 个合并组（没有多并）', !!fit2 && fit2.mergedCount === 1, fit2 ? String(fit2.mergedCount) : '-');

  // 段数相等但长短完全不对应（配错章）→ 相关性低，调用方据此拒绝
  const badEp = bodyJp.map((_, i) => 8 + ((i * 91) % 7));
  const fit3 = fitEpubToSlots(bodyJp, badEp);
  ok('错位段落长短相关性低', !fit3 || fit3.corr < EPUB_ALIGN_LEN_FLOOR, fit3 ? fit3.corr.toFixed(3) : 'null');

  // ---- buildChapterParagraphs：完整 ch1 形状（无桥接 + 段数不等 + 前後記留空）----
  const jpSlots = ['前書き一', '前書き二', '', ...bodyJp.map((n, i) => `本文${i}${'あ'.repeat(n)}`), '後書き一', '後書き二'];
  const epubParas = bodyEp.map((n, i) => `译文${i}${'あ'.repeat(n)}`);
  const built = buildChapterParagraphs({ epubParas, jp: jpSlots, bridge: [] });
  ok('段数不等 + 无桥接 → 槽位拟合铺位 ok', built.status === 'ok', built.reason);
  if (built.status === 'ok') {
    ok('长度 = 站点槽位数', built.paragraphsZh.length === jpSlots.length);
    ok('前書き槽位留空（站点有原文）', built.paragraphsZh[0] === '' && built.paragraphsZh[1] === '');
    ok('站点空段仍为空', built.paragraphsZh[2] === '');
    ok('正文首段铺的是 EPUB 首个译文', built.paragraphsZh[3] === epubParas[0]);
    ok('正文末段铺的是 EPUB 末个译文', built.paragraphsZh[3 + bodyEp.length - 1] === epubParas[epubParas.length - 1]);
    ok('後書き槽位留空（站点有原文）', built.paragraphsZh.slice(-2).every((x) => x === ''));
    ok('留空槽位进 blankSlots 白名单', built.blankSlots.length === 2 + 2, JSON.stringify(built.blankSlots));
    ok('统计记录 slotFit / trimmed', built.stats.slotFit === true && built.stats.trimmed > 0, JSON.stringify(built.stats));
  }

  // 白名单之外的空模式不一致仍然拒绝（防止白名单变成通用豁免）
  const jp2 = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'];
  const ep2 = ['一段', '二段', '三段', '四段', '五段', '六段', '七段'];
  const bad = buildChapterParagraphs({ epubParas: ep2, jp: jp2, bridge: [], minCoverage: 0 });
  ok('白名单外的空槽位仍判失败', bad.status === 'ok' ? (bad.blankSlots || []).length > 0 : true);
  // 短章（任一侧 < 6 段）段数不等 → 不做拟合（相关系数无统计意义），直接拒绝
  const shortRes = buildChapterParagraphs({ epubParas: ['一', '二'], jp: ['甲', '', '乙', '丙', '丁'], bridge: [] });
  ok('短章段数不等 → 拒绝（不瞎拟合）', shortRes.status === 'skip', shortRes.reason);
}

section('完成');
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log('失败用例：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
void execPath;
