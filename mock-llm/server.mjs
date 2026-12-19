// Mock LLM 端点：OpenAI 兼容 /v1/chat/completions，用于 ntr-toolbox-alpha 术语提取功能的本地测试
// 零依赖（node 内置 http），默认端口 8788
//
// 用法：
//   node server.mjs            # 监听 127.0.0.1:8788
//   PORT=8899 node server.mjs
//
// 故障注入（可加在 endpoint URL 上，也可用请求头 x-mock-fail）：
//   ?fail=429              总是回 429（带 Retry-After: 2）
//   ?fail=429&n=2          前 2 次 429，之后正常（n 对任意 fail 模式生效）
//   ?fail=429ra            429 但正文不含 rate-limit 关键词（Retry-After: 1，调度器用例）
//   ?failkey=k1&fail=...   仅当 Authorization 的 key 等于 k1 时应用该故障（key 池用例）
//   ?fail=timeout          永不响应（客户端超时）
//   ?fail=abort            回一半断流
//   ?fail=truncate         最后一行 JSON 被截断
//   ?fail=badjson          返回畸形 JSON（单引号/尾逗号/闲聊包裹）
//   ?fail=empty            返回空内容
//   ?fail=think            返回含 <think> 段与推理前缀
//   ?slow=1500             延迟 1.5s 再响应
//   ?script=429,429,ok,truncate,ok   按请求顺序消费的脚本（第 N 次请求用第 N 项）
//   ?toolcall=a,b   Agent 工具调用用例：按已出现的 tool 结果数返回下一个工具调用；用完则给最终文本
//   ?toolargs={...} 或 [ {...}, {...} ]   工具参数（对象共用/数组按轮次）；?toolargraw=<raw> 造非法 JSON
//   ?variant=unstable      每次请求对部分条目换一个 dst（测多轮投票）
//   ?reset=1               重置统计
// 统计：GET /__stats
//
// 环境变量（全局生效，模拟"慢/单槽位"上游，复现 KWG 单线程卡请求类问题）：
//   MOCK_SLOW_MS=8000   所有请求延迟 8s 再响应
//   MOCK_SLOW_JITTER=4000  任务时长抖动：slow ± jitter（确定性伪随机，模拟时长波动的上游）
//   MOCK_FAIL=timeout   所有请求进入指定故障模式
//   MOCK_SLOTS=1        单槽位上游：已有任务在跑时新请求 429 busy（带 Retry-After），
//                       槽位按任务工时占用，客户端超时放弃也不会提前释放
//   MOCK_BUSY_AFTER=3   busy 时返回的 Retry-After 秒数

import http from 'node:http';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '127.0.0.1';

// 全局故障/模拟参数（环境变量，作用于所有请求；查询串/请求头优先级更高）
//   MOCK_SLOW_MS=8000   所有请求延迟 8s 再响应（模拟慢上游）
//   MOCK_FAIL=timeout   所有请求进入指定故障模式
//   MOCK_SLOTS=1        单槽位上游：同一时刻已有一个任务在跑时，新请求直接 429 busy（模拟浏览器 UI 中继）
//   MOCK_BUSY_AFTER=3   busy 拒绝时返回的 Retry-After 秒数（默认 3）
const GLOBAL_SLOW_MS = Number(process.env.MOCK_SLOW_MS || 0);
const GLOBAL_SLOW_JITTER = Number(process.env.MOCK_SLOW_JITTER || 0);
const GLOBAL_FAIL = process.env.MOCK_FAIL || '';
const SLOTS = Number(process.env.MOCK_SLOTS || 0);
const BUSY_RETRY_AFTER = Number(process.env.MOCK_BUSY_AFTER || 3);

// ---------------- 工具 ----------------

const rnd = (() => {
  let s = 0x9e3779b9;
  return () => {
    // xorshift32，固定种子 → 输出可复现
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0xffffffff;
  };
})();

const hash = (str) => {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

const ZI = '蕾娜莉丝薇奥拉瑟琳缇亚朵蔷薇娼馆暗夜狼牙月影绯红苍银龙姬骑士団长魔导书妖精森罗';
const pickZh = (seed, n) => {
  let out = '';
  let h = seed;
  for (let i = 0; i < n; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    out += ZI[h % ZI.length];
  }
  return out;
};

const TYPES = ['男性人名', '女性人名', '未知性别人名', '地名', '家族', '组织', '特殊物品', '特殊生物', '其他'];

// ---------------- 伪造提取结果 ----------------

// 从片段里挑“看起来像术语”的词：片假名串、被引号包裹的词、重复出现的汉字串
function extractFakeTerms(text) {
  const terms = new Map(); // src -> type
  const push = (w, type) => {
    w = w.trim();
    if (w.length < 2 || w.length > 12) return;
    if (!terms.has(w)) terms.set(w, type);
  };

  for (const m of text.matchAll(/[\u30A0-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]{2,}/g)) {
    push(m[0], TYPES[hash(m[0]) % 6]); // 人名/地名/家族/组织/物品/生物
  }
  for (const m of text.matchAll(/[「『]([^」』\n]{2,10})[」』]/g)) {
    push(m[1], TYPES[(hash(m[1]) + 3) % 6]);
  }
  // 重复出现 >=2 次的 2-4 字汉字串
  const counts = new Map();
  for (const m of text.matchAll(/[\u4E00-\u9FFF]{2,4}/g)) {
    counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  }
  for (const [w, c] of counts) {
    if (c >= 2 && c <= 20) push(w, TYPES[(hash(w) + 1) % 6]);
  }

  return [...terms.entries()];
}

function buildJsonline(terms, opts) {
  const { variant = false, noisy = false } = opts;
  const lines = [];
  terms.forEach(([src, type], i) => {
    let dst = pickZh(hash(src), 2 + (hash(src + 'len') % 3));
    // 每 5 条制造一条“其他”类（应被清洗掉）
    let t = type;
    if (i % 5 === 4) t = '其他';
    // 每 7 条制造 src==dst（应被清洗掉）
    if (i % 7 === 6) dst = src;
    // 每 11 条制造空 dst（应被清洗掉）
    if (i % 11 === 10) dst = '';
    // 每 13 条制造超长 src（>32 显示宽度，应被清洗掉）
    let s = src;
    if (i % 13 === 12) s = src + 'の' + '超长'.repeat(20);
    // 不稳定模式：偶数次出现的条目换一个候选译文（测投票）
    if (variant && i % 3 === 1) dst = pickZh(hash(src + 'B'), 3) + '·改';
    lines.push(JSON.stringify({ src: s, dst, type: t }));
  });
  if (noisy) {
    return [
      '好的，以下是从文本片段中提取的术语表：',
      '```jsonline',
      ...lines,
      '```',
      '以上共计 ' + lines.length + ' 条，请查收。',
    ].join('\n');
  }
  return ['```jsonline', ...lines, '```'].join('\n');
}

// ---------------- 故障注入 ----------------

const scriptCounters = new Map(); // key -> index
const freshStats = () => ({
  requests: 0, byMode: {}, keys: {}, entries: 0, inflightNow: 0, maxInflight: 0,
  jobsNow: 0, maxJobs: 0, busyRejects: 0, startedAt: Date.now(),
});
let currentStats = freshStats();

function decideFault(url, headers) {
  const q = url.searchParams;
  if (q.get('reset') === '1') {
    scriptCounters.clear();
    glossaryStore.clear();
    currentStats = freshStats();
    return { mode: 'ok' };
  }

  const script = q.get('script');
  if (script) {
    // key 带上完整 query，便于给每次测试加唯一 run= token 得到独立的计数
    const key = 'script:' + url.search;
    const i = scriptCounters.get(key) || 0;
    scriptCounters.set(key, i + 1);
    const arr = script.split(',');
    const mode = arr[Math.min(i, arr.length - 1)].trim() || 'ok';
    return { mode };
  }

  const headerFault = headers['x-mock-fail'];
  const fail = headerFault || q.get('fail') || GLOBAL_FAIL || 'ok';
  const n = Number(q.get('n') || 0);

  // 只对指定 key 生效的故障（调度器 key 池用例）：?failkey=k1&fail=429ra
  const failKey = q.get('failkey');
  if (failKey && String(headers.authorization || '').replace(/^Bearer\s+/i, '') !== failKey) return { mode: 'ok' };

  if (n > 0) {
    const key = 'n:' + url.search;   // 按完整 query 计数（同 URL 共享，不同用例互不干扰）
    const i = scriptCounters.get(key) || 0;
    scriptCounters.set(key, i + 1);
    if (i >= n) return { mode: 'ok' };
  }
  return { mode: fail };
}

// ---------------- HTTP ----------------

// PUT 过的术语表按书路径持久（GET DTO 回读；仅 mock，进程内）
const glossaryStore = new Map();

// 翻译 worker 用例的假站点状态（模块级：跨请求持久）：
// - 章节 t1/t2/t3（或 -r 系列的 r1/r2/r3）；预置 t3 = 已用当前术语表翻译（应被跳过）
// - 上传会把章节标记为「已用当前术语表」，重跑即跳过；换一个 novelId 即全新状态
const TRANS_GLOSSARY_ID = 'g-current';
const transStates = new Map();
const transBook = (novelId) => {
  if (!transStates.has(novelId)) {
    const state = new Map();
    if (!/mock-trans-r/.test(novelId)) state.set('t3', TRANS_GLOSSARY_ID);
    transStates.set(novelId, state);
  }
  return transStates.get(novelId);
};
const transChapters = (novelId) => (/mock-trans-r/.test(novelId) ? ['r1', 'r2', 'r3'] : ['t1', 't2', 't3']);
// 已提交译文（POST /chapter/ 的 paragraphsZh 原样存下来）：mode=zh 整本导出与 chapter-task 的
// oldParagraphZh 都回读它 —— 回读校验（本地 txt vs 站点已提交内容）用例靠这份数据做闭环。
const transUploads = new Map();
const uploadsOf = (novelId) => {
  if (!transUploads.has(novelId)) transUploads.set(novelId, new Map());
  return transUploads.get(novelId);
};
const transParagraphCount = (chapterId) => (chapterId.endsWith('1') ? 6 : chapterId.endsWith('2') ? 4 : 2);
const transParagraphs = (chapterId) => Array.from({ length: transParagraphCount(chapterId) }, (_, i) => `第${i + 1}行：アリスが魔導書を読む。`);
// 空段夹具（④）：真站点 paragraphJp 含空段/空白段——验证 daemon「空段不进请求 + 提交前原位回填」
const emptyParagraphs = () => ['第1行：アリスが魔導書を読む。', '', '   ', '第4行：ローズも来た。'];
// 上下文夹具：40 段短句（每段都以句末标点结尾）→ daemon 按 30 行/段切成 2 段，
// 正好覆盖「章首无上文 / 段间有上文 / 段末无下文」；且 chapter-task 永远报「未译」，
// 便于用「重置进度」造重跑（验证段缓存键随上下文变化）。上传仍会记录 lastChapterUpload。
const ctxParagraphs = () => Array.from({ length: 40 }, (_, i) => `第${i + 1}段：アリスが魔導書を読む。`);
const isCtxBook = (novelId) => /mock-ctx/.test(String(novelId || ''));
const chaptersFor = (novelId) => (/mock-empty/.test(novelId) ? ['e1'] : (isCtxBook(novelId) ? ['c1'] : transChapters(novelId)));
const paragraphsFor = (novelId, chapterId) => (/mock-empty/.test(novelId) ? emptyParagraphs() : (isCtxBook(novelId) ? ctxParagraphs() : transParagraphs(chapterId)));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  const headers = req.headers;

  const cors = {
    'Access-Control-Allow-Origin': headers.origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-mock-fail, accept',
    'Access-Control-Max-Age': '600',
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  // 供 Tampermonkey 安装的用户脚本：
  //  - /ntr-toolbox-alpha.dev.user.js → 直接给生成好的 dev 文件（@name/@version 与本地文件一致）
  //  - /ntr-toolbox-alpha.user.js     → 主文件（若还留着 updateURL/downloadURL 就地注释掉，防止装完被自动更新顶掉）
  if (url.pathname === '/ntr-toolbox-alpha.dev.user.js' || url.pathname === '/ntr-toolbox-alpha.user.js') {
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      const root = pathMod.join(pathMod.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
      const isDev = url.pathname.endsWith('.dev.user.js');
      const file = pathMod.join(root, isDev ? 'ntr-toolbox-alpha.dev.user.js' : 'ntr-toolbox-alpha.user.js');
      let src = fsMod.readFileSync(file, 'utf8');
      if (!isDev) {
        src = src.replace(/^\/\/ @(downloadURL|updateURL).*$/gm, '// @$1  (disabled in mock build)');
      }
      res.writeHead(200, { ...cors, 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(src);
    } catch (e) {
      res.writeHead(500, { ...cors, 'content-type': 'text/plain' });
      res.end('read userscript failed: ' + e.message);
    }
    return;
  }

  if (url.pathname === '/__stats') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify(currentStats, null, 2));
    return;
  }

  // 401 语义用例（上游 Authentication.kt 同一状态码三义）：
  //   mock-token-bad → 带 WWW-Authenticate: Bearer error="invalid_token"（真凭据问题）
  //   mock-forbidden → 不带该头（封禁 / 权限不足，术语表写入要求 member 且注册满 30 天）
  if (/^\/api\//.test(url.pathname) && /mock-token-bad|mock-forbidden/.test(url.pathname)) {
    const bad = /mock-token-bad/.test(url.pathname);
    res.writeHead(401, {
      ...cors,
      'content-type': 'text/plain; charset=utf-8',
      ...(bad ? { 'www-authenticate': 'Bearer error="invalid_token"' } : {}),
      'cache-control': 'no-store',
    });
    res.end(bad ? 'Token不合法或者过期' : '无权限');
    return;
  }

  // 指南合规用例：PUT 术语表 → 记录写入体（断言 #备注 写入/保留）
  if (req.method === 'PUT' && /\/glossary$/.test(url.pathname)) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    currentStats.lastGlossaryPut = { path: url.pathname, body };
    const storeKey = url.pathname.replace(/\/glossary$/, '');
    // 与真实站点一致：内容没变时主动 400（web「修改为空」/文库「术语表没有改变」）
    const prev = glossaryStore.get(storeKey);
    if (prev && JSON.stringify(prev) === JSON.stringify(body)) {
      res.writeHead(400, { ...cors, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(/\/wenku\//.test(url.pathname) ? '术语表没有改变' : '修改为空');
      return;
    }
    // 只对 glossary-io 用例家族持久（回读校验）；其它书保持静态夹具（套件顺序无关）
    if (/mock-import/.test(url.pathname)) glossaryStore.set(storeKey, body);
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end('{}');
    return;
  }

  // 翻译 worker 用例：mock-trans* 家族的 translate-v2 契约（web 版：POST chapter-task / POST chapter 上传）
  if (req.method === 'POST' && url.pathname.startsWith('/api/') && /\/translate-v2\//.test(url.pathname)) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    // 与真实站点一致：web 版 chapter-task 路由的 sync 参数必填（缺了 404）
    if (/\/chapter-task\//.test(url.pathname) && !url.searchParams.has('sync')) { res.writeHead(404, cors); res.end(''); return; }
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    const novelId = /mock-trans[^/]*/.exec(url.pathname)?.[0] || (url.pathname.split('/').filter(Boolean)[3] || 'mock-novel');
    const state = transBook(novelId);
    if (/\/chapter-task\//.test(url.pathname) && !/mock-trans/.test(novelId) && !/mock-empty/.test(novelId) && !isCtxBook(novelId)) {
      // 非 mock-trans 的书：rich 风格（25/12 段 + 对齐旧译，供修句/回扫用例）
      const ch = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      const n = ch === 'ch2' ? 12 : 25;
      const paragraphJp = Array.from({ length: n }, (_, i) => `第${i + 1}行：アリスが魔導書を読む。ローズも来た。`);
      res.end(JSON.stringify({
        paragraphJp,
        oldParagraphZh: paragraphJp.map((_, i) => `第${i + 1}行：爱丽丝在阅读魔导书。罗丝也来了。`),
        glossaryId: 'mock-gloss',
        glossary: {},
        oldGlossaryId: 'mock-gloss',
        oldGlossary: {},
      }));
      return;
    }
    if (/\/chapter-task\//.test(url.pathname)) {
      const chapterId = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      // mock-ctx：永远当「未译」（不返回旧译）→ 便于重置进度后重跑，验证上下文参与的段缓存键
      const done = isCtxBook(novelId) ? undefined : state.get(chapterId);
      const paragraphs = paragraphsFor(novelId, chapterId);
      const uploaded = uploadsOf(novelId).get(chapterId);
      // mock-trans-gloss：非空术语表（正文含 アリス）→ 验证 glossary 真的进了请求
      const gloss = /mock-trans-gloss/.test(novelId);
      res.end(JSON.stringify({
        paragraphJp: paragraphs,
        // 提交过就回读提交内容（与真站点一致）；没提交但标记为已译时给合成旧译
        oldParagraphZh: uploaded || (done ? paragraphs.map((_, i) => `【已译】第${i + 1}行`) : null),
        glossaryId: TRANS_GLOSSARY_ID,
        glossary: gloss ? { 'アリス': '爱丽丝' } : {},
        oldGlossaryId: done || null,
        oldGlossary: {},
      }));
      return;
    }
    if (/\/chapter\//.test(url.pathname)) {
      const chapterId = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      state.set(chapterId, body.glossaryId || TRANS_GLOSSARY_ID);
      if (Array.isArray(body.paragraphsZh)) uploadsOf(novelId).set(chapterId, body.paragraphsZh.map((p) => String(p == null ? '' : p)));
      currentStats.lastChapterUpload = {
        path: url.pathname,
        chapterId,
        glossaryId: body.glossaryId,
        count: Array.isArray(body.paragraphsZh) ? body.paragraphsZh.length : 0,
        preview: Array.isArray(body.paragraphsZh) ? body.paragraphsZh.slice(0, 8) : [],
      };
      res.end(JSON.stringify({ jp: 1, zh: 1 }));
      return;
    }
    res.end('{}');
    return;
  }

  // 离线 e2e 用：站点的小说 DTO 假数据（读术语表走这里）。只处理 GET，写入永远不落到这里。
  // 特例：novelId = mock-src 的文库书带「一卷一章」的假正文（针对取文链路/队列跑的用例），别的仍是空 DTO
  if (req.method === 'GET' && /^\/api\/(novel|wenku)\//.test(url.pathname)) {
    const segs = url.pathname.split('/').filter(Boolean);
    const rich = /mock-src/.test(url.pathname);
    const trans = /mock-trans/.test(url.pathname) || /mock-empty/.test(url.pathname) || /mock-ctx/.test(url.pathname);   // mock-empty：空段夹具（④）；mock-ctx：上下文夹具
    const boost = /mock-boost/.test(url.pathname);
    const noted = /mock-noted/.test(url.pathname);
    const check = /mock-check/.test(url.pathname);
    if (/\/file$/.test(url.pathname)) {
      // 与真实站点一致：/file 必须带 filename，缺了 404（真机测试发现的契约）
      if (!url.searchParams.get('filename')) { res.writeHead(404, cors); res.end(''); return; }
      res.writeHead(200, { ...cors, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      if (check) {
        // 质检用例：jp-zh 平行文本（含 5 类缺陷：术语未落地/假名残留+直抄/标点缺失/缺译）
        res.end([
          '# 第一章',
          'アリスは魔導書を読んだ。',
          '爱丽丝读了魔导书。',
          'ローズは微笑んだ。',
          '罗丝微微一笑。',
          'アルテは剣を抜いた。',
          '阿尔蒂拔出了剑。',
          'オルトは大声で叫んだ。',
          'オルトは大声で叫んだ。',
          '彼女は静かに言った。',
          '她静静地低语',
          '# 第二章',
          '魔王が現れた。',
          '魔王出现了。',
          '# 第三章',
          '勇者が立ち上がった。',
          '（翻译缺失）',
          '',
        ].join('\n'));
        return;
      }
      if (trans && url.searchParams.get('mode') === 'zh') {
        // 站点「整本译文」导出（mode=zh&translations=gpt）：与 mode=jp 同构，正文换成该译者的当前译文
        // （提交过就用提交内容；没提交过的章回落到原文，模拟站点「该译者没有译文」的实况）。
        const novelId = /mock-trans[^/]*/.exec(url.pathname)?.[0] || (url.pathname.split('/').filter(Boolean)[3] || 'mock-novel');
        const chapters = chaptersFor(novelId);
        const state = transBook(novelId);
        const lines = [
          `书名 ${novelId}（译）`,
          '',
          '作者[mock]',
          '',
          '标签 / 测试 / ',
          `总计: ${chapters.length} / GPT: ${chapters.length}`,
          '',
          '############',
          '简介：这是 mock 的站点译文导出夹具。',
          '',
          '',
          '',
        ];
        for (const chapterId of chapters) {
          // 上游 makeTxt.kt（c11cdbfe）：每个 toc 项标题前先写两个空行，标题后一个结构空行，章尾 3 空行
          lines.push('', '', `# 章 ${chapterId}`, '');
          const paragraphs = paragraphsFor(novelId, chapterId);
          const uploaded = uploadsOf(novelId).get(chapterId);
          const zh = uploaded || (isCtxBook(novelId) ? null : (state.get(chapterId) ? paragraphs.map((_, i) => `【已译】第${i + 1}行`) : null));
          // 没有该译者的译文时站点写占位标记、正文一行不写（不是回落到原文）
          if (!zh) { lines.push('GPT翻译缺失。', ''); continue; }
          for (const p of zh) lines.push(p);
          lines.push('', '', '');
        }
        res.end(lines.join('\n'));
        return;
      }
      if (trans && url.searchParams.get('mode') === 'jp') {
        // 站点「下载原文」格式（mode=jp）：头部 → ############ → 简介，之后每章 = `# 标题` + 空行 + 逐段正文，
        // 章块之间 3 行结构空行；段落与 chapter-task 同源（transParagraphs），保证 daemon 的 sha1 对齐能过。
        const novelId = /mock-trans[^/]*/.exec(url.pathname)?.[0] || (url.pathname.split('/').filter(Boolean)[3] || 'mock-novel');
        const chapters = chaptersFor(novelId);
        const lines = [
          `书名 ${novelId}`,
          '',
          '作者[mock]',
          '',
          '标签 / 测试 / ',
          `总计: ${chapters.length} / GPT: ${chapters.length}`,
          '',
          '############',
          '简介：这是 mock 的站点导出格式夹具。',
          '',
          '',
          '',
        ];
        for (const chapterId of chapters) {
          lines.push('', '', `# 章 ${chapterId}`, '');
          for (const p of paragraphsFor(novelId, chapterId)) lines.push(p);
          lines.push('', '', '');
        }
        res.end(lines.join('\n'));
        return;
      }
      res.end('アルテは笑った\nオルトが来た\nアリスが魔導書を読む。\nローズも来た。\n');
      return;
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    if (trans && /\/translate-v2\//.test(url.pathname)) {
      const novelId = /mock-trans[^/]*/.exec(url.pathname)?.[0] || (url.pathname.split('/').filter(Boolean)[3] || 'mock-novel');
      const state = transBook(novelId);
      // 文库与 web 的形状不同（上游 RouteWenkuNovel.getTranslateTask）：只有书级 glossaryId + 逐章 glossaryId，
      // 没有 title/glossary；未译章省略该键（explicitNulls=false）。见 docs/upstream-sync.md ⑥
      if (/^\/api\/wenku\//.test(url.pathname)) {
        res.end(JSON.stringify({
          glossaryId: TRANS_GLOSSARY_ID,
          toc: chaptersFor(novelId).map((chapterId) => {
            const g = state.get(chapterId);
            return g ? { chapterId, glossaryId: g } : { chapterId };
          }),
        }));
        return;
      }
      res.end(JSON.stringify({
        toc: chaptersFor(novelId).map((chapterId) => ({ chapterId, titleJp: `章 ${chapterId}`, glossaryUuid: state.get(chapterId) || undefined })),
        glossaryUuid: TRANS_GLOSSARY_ID,
        glossary: {},
      }));
      return;
    }
    if (boost && /\/chapter-task\//.test(url.pathname)) {
      res.end(JSON.stringify({ paragraphJp: Array.from({ length: 20 }, () => 'アリスさんとローズちゃんが来た。') }));
      return;
    }
    if (boost && /\/translate-v2\//.test(url.pathname)) {
      res.end(JSON.stringify({ toc: [{ chapterId: 'cb1' }] }));
      return;
    }
    if (rich && /\/chapter-task\//.test(url.pathname)) {
      const ch = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      const n = ch === 'ch2' ? 12 : 25;
      const paragraphJp = Array.from({ length: n }, (_, i) => `第${i + 1}行：アリスが魔導書を読む。ローズも来た。`);
      res.end(JSON.stringify({
        chapterId: ch,
        paragraphJp,
        // 对齐旧译（read_translations / ACCEPT 用例）：段数一致
        oldParagraphZh: paragraphJp.map((_, i) => `第${i + 1}行：爱丽丝在阅读魔导书。罗丝也来了。`),
        glossaryId: 'mock-gloss',
        glossary: {},
        oldGlossaryId: 'mock-gloss',
        oldGlossary: {},
      }));
      return;
    }
    if (rich && /\/translate-v2\//.test(url.pathname)) {
      res.end(JSON.stringify({ toc: [{ chapterId: 'ch1' }, { chapterId: 'ch2' }] }));
      return;
    }
      // mock-trans-cat：目录带原文时间（createAt）与书籍同步时间（syncAt）→ 供 list_chapters 的时间字段用例
      const catalogToc = /mock-trans-cat/.test(url.pathname)
        ? chaptersFor(/mock-trans[^/]*/.exec(url.pathname)?.[0] || 'mock-trans-cat')
          .map((id, i) => ({ titleJp: `章 ${id}`, chapterId: id, createAt: 1690000000 + i }))
        : [];
      res.end(JSON.stringify({
        providerId: segs[2] || 'mock', novelId: segs[segs.length - 1] || 'mock-novel',
        titleZh: 'mock 测试书', titleJp: 'モックテスト',
        syncAt: /mock-trans-cat/.test(url.pathname) ? 1700000000 : undefined,
      // mock-noted：带站点约定 "译名 #备注" 的术语表（指南合规用例）；mock-check：质检用例术语表
      // PUT 过的书优先回读持久值（glossary-io 回读校验用例）
      glossary: glossaryStore.get(url.pathname.replace(/\/$/, ''))
        || (check
          ? { 'アルテ': '阿尔蒂 #女性', 'ローズ': '罗丝琳 #女性' }
          : (noted ? { 'アルテ': '阿尔蒂 #女性', 'オルト': '欧尔特 #男性' } : {})),
      volumeJp: (rich || boost) ? [{ volumeId: rich ? 'v1' : 'vb1', total: 2 }] : [], toc: catalogToc,
    }));
    return;
  }

  // 离线 e2e 用：给油猴脚本一个 /novel、/wenku、/favorite 下的空白文档（不依赖外网就能跑用例）
  if (req.method === 'GET' && /^\/(novel|wenku|favorite)(\/|$)/.test(url.pathname)) {
    res.writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>mock 测试页</title></head><body><div id="app"></div></body></html>');
    return;
  }

  if (url.pathname.endsWith('/models')) {
    const rawList = String(url.searchParams.get('models') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const data = rawList.length > 0
      ? rawList.map((id) => ({ id, object: 'model', owned_by: 'mock' }))
      : [{ id: 'mock-glossary-1', object: 'model', owned_by: 'mock' }];
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data }));
    return;
  }

  // 三条协议路由：Chat Completions（默认）/ Responses / Anthropic Messages。
  // 后两条进来时先归一成 messages 让下面的老逻辑复用，出应答时再转回各自形状（见 toWire）。
  const PROTOCOL_BY_PATH = [
    ['/chat/completions', 'openai-completions'],
    ['/responses', 'openai-responses'],
    ['/messages', 'anthropic-messages'],
  ];
  const protocol = PROTOCOL_BY_PATH.find(([suffix]) => url.pathname.endsWith(suffix))?.[1] || '';
  if (!protocol || req.method !== 'POST') {
    res.writeHead(404, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found: ' + url.pathname } }));
    return;
  }

  // 读取 body
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyText = Buffer.concat(chunks).toString('utf8');
  let body = {};
  try { body = JSON.parse(bodyText); } catch { /* ignore */ }

  // 非 completions 协议：把线上请求体归一成 Chat Completions 形状，让下游老逻辑零改动
  if (protocol === 'openai-responses') {
    const input = Array.isArray(body.input) ? body.input : [];
    const msgs = [];
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call_output') {
        msgs.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
        continue;
      }
      if (item.type === 'function_call') {
        msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: item.arguments } }] });
        continue;
      }
      const text = typeof item.content === 'string'
        ? item.content
        : (Array.isArray(item.content) ? item.content.map((c) => c.text || '').join('') : '');
      msgs.push({ role: item.role === 'developer' ? 'system' : (item.role || 'user'), content: text });
    }
    body.messages = msgs;
    body.tools = (body.tools || []).map((t) => (t.function ? t : { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    if (body.max_output_tokens != null) body.max_tokens = body.max_output_tokens;
  } else if (protocol === 'anthropic-messages') {
    const sysText = (Array.isArray(body.system) ? body.system : []).map((c) => c.text || '').join('\n');
    const msgs = sysText ? [{ role: 'system', content: sysText }] : [];
    for (const m of (body.messages || [])) {
      if (Array.isArray(m.content)) {
        const texts = m.content.filter((c) => c.type === 'text').map((c) => c.text || '').join('');
        const uses = m.content.filter((c) => c.type === 'tool_use');
        const results = m.content.filter((c) => c.type === 'tool_result');
        for (const r of results) msgs.push({ role: 'tool', tool_call_id: r.tool_use_id, content: r.content });
        if (uses.length > 0) msgs.push({ role: 'assistant', content: texts || null, tool_calls: uses.map((u) => ({ id: u.id, type: 'function', function: { name: u.name, arguments: JSON.stringify(u.input || {}) } })) });
        else if (texts) msgs.push({ role: m.role, content: texts });
      } else msgs.push({ role: m.role, content: m.content });
    }
    body.messages = msgs;
    body.tools = (body.tools || []).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
  }

  const { mode } = decideFault(url, headers);
  // reset 会切换统计对象。慢请求、断开回调和槽位计时器始终记到接收请求时的那一轮。
  const stats = currentStats;
  const slow = Number(url.searchParams.get('slow') || 0) || GLOBAL_SLOW_MS;
  const jitter = Number(url.searchParams.get('jitter') || 0) || GLOBAL_SLOW_JITTER;
  // 有效任务时长 = slow ± jitter（确定性伪随机），模拟时长波动的上游
  const jobMs = slow > 0 ? Math.max(0, Math.round(slow + (jitter > 0 ? (rnd() * 2 - 1) * jitter : 0))) : 0;
  const variant = url.searchParams.get('variant') === 'unstable';
  const noisy = url.searchParams.get('style') === 'chatty';

  stats.requests += 1;
  stats.byMode[mode] = (stats.byMode[mode] || 0) + 1;
  stats.inflightNow = (stats.inflightNow || 0) + 1;
  stats.maxInflight = Math.max(stats.maxInflight || 0, stats.inflightNow);
  // 按 key 计数（调度器接口池用例；测试用假 key，真 key 不会出现在这里）
  const authKey = String(headers.authorization || headers['x-api-key'] || '').replace(/^Bearer\s+/i, '') || '(none)';
  stats.keys = stats.keys || {};
  stats.keys[authKey] = (stats.keys[authKey] || 0) + 1;
  // 供测试断言请求体形状（例如「输出上限」不发送时不带 max_tokens）与协议分流。
  // 助手自动标题是每会话一次的后台请求：不覆盖 lastSystem，否则 e2e 读到的会是标题系统提示。
  const systemText = String(((body.messages || []).find((m) => m.role === 'system') || {}).content || '');
  if (!systemText.includes('会话标题生成器')) stats.lastSystem = systemText.slice(0, 2000);
  stats.lastProtocol = protocol;
  stats.lastBody = {
    model: body.model,
    temperature: body.temperature,
    max_tokens: body.max_tokens,
    max_completion_tokens: body.max_completion_tokens,
    thinking: body.thinking,
    reasoning_effort: body.reasoning_effort,
    reasoning: body.reasoning,
    enable_thinking: body.enable_thinking,
    chat_template_kwargs: body.chat_template_kwargs,
    output_config: body.output_config,
    anthropicVersion: headers['anthropic-version'] || '',
    store: body.store,
  };
  res.on('close', () => {
    stats.inflightNow -= 1;
    // 客户端在响应前断开（超时放弃）——上游的活其实还在跑
    if (!res.writableEnded) console.log(`[mock] client abandoned before response (inflight=${stats.inflightNow})`);
  });

  const userContent = (body.messages || []).filter((m) => m.role === 'user').map((m) => m.content || '').join('\n');
  // 宽松查找“文本片段”标记：取标记后的第一行开始的内容（不依赖冒号是全角还是半角）
  let clip = userContent;
  const clipIdx = userContent.indexOf('文本片段');
  if (clipIdx >= 0) {
    const nl = userContent.indexOf('\n', clipIdx);
    clip = nl >= 0 ? userContent.slice(nl + 1) : userContent.slice(clipIdx + 4);
  }
  const terms = extractFakeTerms(clip);

  console.log(`[mock] ${new Date().toISOString()} mode=${mode} model=${body.model} chars=${clip.length} terms=${terms.length} variant=${variant} job=${jobMs}ms`);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 应答形状转换：下游老逻辑一律产出 Chat Completions，这里按当前协议转回线上形状
  const toWire = (obj) => {
    if (protocol === 'openai-completions' || !obj || typeof obj !== 'object' || !Array.isArray(obj.choices)) return obj;
    const choice = obj.choices[0] || {};
    const msg = choice.message || {};
    const usage = obj.usage || {};
    if (protocol === 'openai-responses') {
      const output = [];
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (calls.length === 0 && msg.content) {
        output.push({ type: 'message', id: 'msg_mock', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: msg.content, annotations: [] }] });
      }
      for (const tc of calls) {
        output.push({ type: 'function_call', id: 'fc_' + tc.id, call_id: tc.id, name: (tc.function || {}).name, arguments: (tc.function || {}).arguments });
      }
      return {
        id: 'resp_mock', object: 'response', status: 'completed', model: obj.model,
        output,
        usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0, total_tokens: 0 },
      };
    }
    // anthropic-messages
    const content = [];
    for (const tc of (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])) {
      let input = {};
      try { input = JSON.parse((tc.function || {}).arguments || '{}'); } catch { input = {}; }
      content.push({ type: 'tool_use', id: tc.id, name: (tc.function || {}).name, input });
    }
    if (msg.content) content.push({ type: 'text', text: msg.content });
    const stop = (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) ? 'tool_use' : ((choice.finish_reason === 'length') ? 'max_tokens' : 'end_turn');
    return {
      id: 'msg_mock', type: 'message', role: 'assistant', model: obj.model,
      content, stop_reason: stop, stop_sequence: null,
      usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
    };
  };

  const sendJson = (code, obj, extra = {}) => {
    res.writeHead(code, { ...cors, 'content-type': 'application/json', ...extra });
    res.end(JSON.stringify(toWire(obj), null, protocol === 'openai-completions' ? 0 : 2));
  };

  const okBody = (content) => ({
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model || 'mock-glossary-1',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: Math.ceil(clip.length / 1.5), completion_tokens: content.length, total_tokens: 0 },
  });

  // 增强管线：核实请求（提示词含"术语核实员"）→ 逐候选回判定。
  // 默认全部保留；端点带 ?verify=drop-first 时首条判剔除（观察剔除链路用）
  if (userContent.includes('术语核实员')) {
    const candidates = [...userContent.matchAll(/^- (.+?)（出现 \d+ 行）/gm)].map((m) => m[1]);
    const dropFirst = url.searchParams.get('verify') === 'drop-first';
    const lines = candidates.map((src, i) => JSON.stringify({
      src,
      keep: !(dropFirst && i === 0),
      type: '其他',
      reason: dropFirst && i === 0 ? 'mock 首条剔除' : 'mock',
    }));
    sendJson(200, okBody(['```jsonline', ...lines, '```'].join('\n')));
    return;
  }

  // Agent 工具调用用例：?toolcall=doing,ask_user（按已出现的 tool 结果数决定本轮返回哪个工具调用；没有下一个则给最终答复）
  //   ?toolargs={"text":"..."}（对象=所有调用共用；数组=按轮次取）  ?toolargraw=<原样字符串>（造非法 JSON 用）
  const toolScript = url.searchParams.get('toolcall');
  if (toolScript) {
    const names = toolScript.split(',').map((s) => s.trim()).filter(Boolean);
    const toolRounds = (body.messages || []).filter((m) => m.role === 'tool').length;
    stats.lastTools = (body.tools || []).map((t) => (t.function && t.function.name) || '');
    stats.lastToolTurn = {
      rounds: toolRounds,
      hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      toolChoice: body.tool_choice || null,
    };
    const name = names[toolRounds];
    if (name) {
      let argsText = '{}';
      const argRaw = url.searchParams.get('toolargraw');
      if (argRaw != null) argsText = argRaw;
      else {
        const argParam = url.searchParams.get('toolargs');
        if (argParam) {
          try {
            const parsed = JSON.parse(argParam);
            argsText = JSON.stringify(Array.isArray(parsed) ? (parsed[toolRounds] || {}) : parsed);
          } catch { argsText = '{}'; }
        }
      }
      stats.lastToolCall = { name, args: argsText };
      sendJson(200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model || 'mock-glossary-1',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `call_mock_${toolRounds + 1}`, type: 'function', function: { name, arguments: argsText } }],
          },
        }],
      });
      return;
    }
    sendJson(200, okBody(`完成（mock）：经过 ${toolRounds} 次工具调用。`));
    return;
  }

  // 翻译 worker 用例：翻译提示词分支（镜像站点协议：输入 "#n:原文" 行，输出等量 "#n:译文" 行）
  if (userContent.includes('你是一个轻小说翻译者') || userContent.includes('注意要保留每一段开头的编号')) {
    const numbered = [...userContent.matchAll(/^#(\d+)[:：](.*)$/gm)].map((m) => ({ id: Number(m[1]), text: m[2] }));
    const glossaryLines = [...userContent.matchAll(/^.+ => .+$/gm)].length;
    // 相邻段上下文块（daemon 的「参考上文/参考下文」）：数块内行数，供 e2e/daemon-test 断言请求形状
    const countContextBlock = (text, marker) => {
      const lines = String(text || '').split('\n');
      const start = lines.findIndex((line) => line.startsWith(marker));
      if (start < 0) return 0;
      let n = 0;
      for (let i = start + 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.startsWith('【') || line.startsWith('#') || line.startsWith('翻译的时候参考下面的术语表') || line.startsWith('小说原文如下')) break;
        if (line.trim() === '') continue;
        n += 1;
      }
      return n;
    };
    const record = {
      lines: numbered.length,
      glossaryLines,
      context: { preceding: countContextBlock(userContent, '【参考上文】'), following: countContextBlock(userContent, '【参考下文】') },
      assistantCount: (body.messages || []).filter((m) => m.role === 'assistant').length,
      messages: (body.messages || []).map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 160) })),
      system: String(((body.messages || []).find((m) => m.role === 'system') || {}).content || '').slice(0, 300),
      userHead: String(userContent || '').slice(0, 160),
    };
    stats.lastTranslate = record;
    stats.translateLog = [...(stats.translateLog || []), record].slice(-5);   // 最近 5 条（多段并发/重跑用）
    const out = numbered.length > 0
      ? numbered.map((line) => `#${line.id}:【模拟译】第${line.id}段：这是由本地模拟端点生成的译文。`)
      : ['#1:【模拟译】这是由本地模拟端点生成的译文。'];
    sendJson(200, okBody(out.join('\n')));
    return;
  }

  // 单槽位上游：一个任务占槽期间，新请求直接 429"busy"（模拟浏览器 UI 中继 / 单并发本地模型）
  // 槽位按"任务工时"（slow 毫秒）计时：即使客户端提前超时放弃，槽位仍被继续占用——真实上游的活不会因客户端断开而停止
  if (SLOTS > 0 && stats.jobsNow >= SLOTS) {
    stats.busyRejects += 1;
    console.log(`[mock] busy reject (jobs=${stats.jobsNow}/${SLOTS})`);
    sendJson(429, { error: { message: 'UI generate error: extension busy with another job', type: 'RuntimeError' } }, { 'retry-after': String(BUSY_RETRY_AFTER) });
    return;
  }
  stats.jobsNow += 1;
  stats.maxJobs = Math.max(stats.maxJobs || 0, stats.jobsNow);
  setTimeout(() => { stats.jobsNow -= 1; }, Math.max(jobMs, 0));

  if (jobMs > 0) await sleep(Math.min(jobMs, 30000));

  switch (mode) {
    case '429': {
      sendJson(429, { error: { message: 'mock rate limit', type: 'rate_limit_exceeded' } }, { 'retry-after': '2' });
      return;
    }
    case '429ra': {
      // 429 但正文不含 rate-limit 关键词：引擎按 Retry-After 原值等待（调度器限流/重试用例，快）
      sendJson(429, { error: { message: 'mock throttled' } }, { 'retry-after': '1' });
      return;
    }
    case 'timeout': {
      // 保持连接不响应，由客户端超时
      console.log('[mock] holding socket for timeout test');
      return;
    }
    case 'abort': {
      const text = buildJsonline(terms, { variant, noisy });
      const half = Math.floor(text.length / 2);
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.write(JSON.stringify(okBody(text.slice(0, half))).slice(0, 200));
      setTimeout(() => res.destroy(), 50);
      return;
    }
    case 'truncate': {
      const text = buildJsonline(terms, { variant, noisy });
      const cut = text.lastIndexOf('\n');
      const cutText = text.slice(0, cut) + '\n{"src":"' + (terms[0]?.[0] || 'x') + '","dst":"半截';
      sendJson(200, okBody(cutText));
      return;
    }
    case 'badjson': {
      const lines = terms.map(([src]) => `{'src': '${src}', 'dst': '${pickZh(hash(src), 2)}', 'type': '地名',}`);
      const text = ['当然可以：', '```jsonline', ...lines.slice(0, Math.max(1, lines.length - 1)), '```'].join('\n');
      sendJson(200, okBody(text));
      return;
    }
    case 'empty': {
      sendJson(200, okBody(''));
      return;
    }
    case 'think': {
      const text = `用户希望我提取术语……\n<think>让我仔细分析这段文本，先看人名，再看地名。（推理过程略）</think>\n` + buildJsonline(terms, { variant, noisy });
      sendJson(200, okBody(text));
      return;
    }
    case 'thinktags': {
      // 多标签兼容：<thinking> + [THINK] 内联在正文里，验证解析层全部剥离
      sendJson(200, okBody('前言<thinking>思考A</thinking>正文一[THINK]思考B[/THINK]正文二'));
      return;
    }
    case 'reasoning': {
      // 只给 message.reasoning（没有 reasoning_content），验证字段回落
      const out = okBody(buildJsonline(terms, { variant, noisy }));
      out.choices[0].message.reasoning = '想过了';
      sendJson(200, out);
      return;
    }
    case 'thinkbudget': {
      // 模拟「思考也算进 max_tokens」的上游（deepseek 新版 / o 系列之类）：
      // 只要客户端发了输出上限且不够大 → 思考吃满预算、正文为空（finish_reason=length）
      const budget = Number(body.max_tokens || body.max_completion_tokens || 0) || 0;
      if (budget > 0 && budget < 20000) {
        stats.emptyBudget = (stats.emptyBudget || 0) + 1;
        sendJson(200, {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'mock-glossary-1',
          choices: [{
            index: 0,
            finish_reason: 'length',
            message: { role: 'assistant', content: '', reasoning_content: '思考一下。'.repeat(3000) },
          }],
          usage: { prompt_tokens: 100, completion_tokens: budget, total_tokens: 0 },
        });
        return;
      }
      const text = buildJsonline(terms, { variant, noisy });
      stats.entries += terms.length;
      sendJson(200, okBody(text));
      return;
    }
    default: {
      // 审计（再次筛选）模式：认出审核提示词 → 按 ?audit=N 把列表里前 N 条判为「建议删」
      //   ?auditErr=1 → 回一段没有 JSONLINE 的话（测 fail-open）
      if (userContent.includes('术语表审核员')) {
        stats.auditRequests = (stats.auditRequests || 0) + 1;
        if (url.searchParams.get('auditErr') === '1') {
          sendJson(200, okBody('好的，我看完了，感觉都还行。'));
          return;
        }
        const auditN = Math.max(0, Number(url.searchParams.get('audit') || 0) || 0);
        const list = [];
        userContent.split(/\r?\n/).forEach((line) => {
          const t = line.trim();
          if (!t.startsWith('{')) return;
          try {
            const obj = JSON.parse(t);
            if (obj && typeof obj.src === 'string' && 'dst' in obj) list.push(obj);
          } catch { /* 不是 JSON 行，跳过 */ }
        });
        const drop = list.slice(0, auditN);
        stats.auditSeen = (stats.auditSeen || 0) + list.length;
        const text = ['```jsonline', ...drop.map((e, i) => JSON.stringify({
          src: e.src, why: String(1 + (i % 5)), note: `mock 判废#${i + 1}`,
        })), '```'].join('\n');
        console.log(`[mock] audit: seen=${list.length} drop=${drop.length}`);
        sendJson(200, okBody(text));
        return;
      }
      const text = buildJsonline(terms, { variant, noisy });
      stats.entries += terms.length;
      sendJson(200, okBody(text));
      return;
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mock] listening on http://${HOST}:${PORT}  (chat: /v1/chat/completions · /v1/responses · /v1/messages, stats: /__stats)`);
});
