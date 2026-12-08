// daemon/translate.mjs —— GPT 翻译核心（纯函数 + 单段执行；镜像站点 packages/translator 语义）
// 语义已对照 auto-novel 源码逐条核对：
// - 分段：createLineSegmenter(1500, 30)（长度含换行 +1；超长单行自成一段）
// - 提示词：openai-prompt.ts —— 系统提示固定文本；术语表仅当"段内任一行包含 src"时注入
//   （表头 + "jp => zh"）；正文为 "#${i+1}:${line}"；单行段追加"原文到此为止"
// - 解析：/^#(\d+)(?:[:：]|\s+)(.*)/；空行保留原文；缺失编号抛"行数不匹配"；保留原行前导空白
// - 免译行：空行、`<图片>` 行（管线预过滤）、纯符号/装饰行、只剩预处理占位符的行——它们
//   **不占 `#n` 编号、不发请求、按原文原位回填**；整段全是这类行时 0 请求直接返回。
//   因此模型看到的 `#n` 与 `lines` 数组下标不是同一映射（解析只对 pending 重编号）。
// - 重试：≤3 次；"输出语言不是中文"用 detectChinese 判定（utils.ts 的阈值）
// - 二分拆分：站点版仅在「连续 3 次显式行数检查失败且行数>1」触发；本实现改为条目级补发
//   （缺行只补发缺失行），该触发条件从未成立，因此 translateSegment 不再调用 binaryTranslate。
//   binaryTranslate 仍导出，供逐行兜底/调试与测试显式调用。
// - 相邻段上下文：可选的「参考上文/参考下文」块（默认 0 行 = 关闭，与现状逐字相同）。
//   上文镜像 LinguaGacha 的 preceding_lines_threshold（含"句末标点门槛"）；下文是本仓库的对称扩展。

// 预处理占位符的剥离逻辑单一定义在 processors.mjs（编码是那边的私有约定，别在这里重写区间）。
// 判「有没有可翻译文字」、算中文占比之前必须先剥：占位符里的 ASCII 序号会被当成数字，
// 纯链接行/`<hr>` 行会被当正文发出去，模型丢掉 PUA 占位符后整段必挂（processor.post 本可无损还原）。
import { stripProcessTokens } from './processors.mjs';

export const TRANSLATE_SYSTEM_PROMPT =
  '你是一个轻小说翻译者，将下面的轻小说翻译成简体中文。要求翻译准确，译文流畅，尽量保持原文写作风格。要求人名和专有名词也要翻译成中文。既不要漏掉任何一句，也不要增加额外的说明。注意保持换行格式，译文的行数必须要和原文相等。';

export const SEGMENT_MAX_LEN = 1500;
export const SEGMENT_MAX_LINES = 30;

// ---- 分段（镜像 createLineSegmenter）----
export function segmentLines(lines, options = {}) {
  const maxLen = options.maxLen ?? SEGMENT_MAX_LEN;
  const maxLines = options.maxLines ?? SEGMENT_MAX_LINES;
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const ranges = [];
  let segStart = 0;
  let segChars = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const isLastLine = i === lines.length - 1;
    const lineLen = lines[i].length + (isLastLine ? 0 : 1);
    const isCharLimitReached = segChars + lineLen > maxLen;
    const isLineLimitReached = i - segStart >= maxLines;
    if ((isCharLimitReached || isLineLimitReached) && i > segStart) {
      ranges.push({ start: segStart, end: i });
      segStart = i;
      segChars = 0;
    }
    segChars += lineLen;
  }
  if (segStart < lines.length) ranges.push({ start: segStart, end: lines.length });
  return ranges.map((r) => lines.slice(r.start, r.end));
}

// ---- 旧 Sakura 工作区分段（TranslatorSakura / createLengthSegmentor）----
// 按每行原文长度累加，不含换行；加入下一行会超限时切段。
// options.maxLines > 0 时再加行数上限（daemon 工作区默认 20 行）；缺省/0 = 旧行为（无行数上限）。
// 单个超长行仍可独占一段；末段按剩余行结束，不补空行、不跨章借行。
export function segmentLinesByLength(lines, maxChars = 500, options = {}) {
  const limit = Math.max(1, Math.floor(Number(maxChars) || 500));
  const maxLines = Math.max(0, Math.floor(Number(options && options.maxLines) || 0));
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const out = [];
  let current = [];
  let chars = 0;
  for (const line of lines) {
    const text = String(line == null ? '' : line);
    const overChars = current.length > 0 && chars + text.length > limit;
    const overLines = maxLines > 0 && current.length >= maxLines;
    if (current.length > 0 && (overChars || overLines)) {
      out.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length > 0) out.push(current);
  return out;
}

// 旧 Sakura 的 emptyLineFilterWrapper：空行与 <图片> 开头的行不进分段/请求，翻译后原位回填。
export function isSakuraTranslatableLine(line) {
  return isTranslatableParagraph(line);
}

export function splitSakuraParagraphs(paragraphs) {
  const filled = [];
  const map = [];
  for (const raw of paragraphs || []) {
    const text = String(raw == null ? '' : raw);
    if (!isSakuraTranslatableLine(text)) { map.push(-1); continue; }
    map.push(filled.length);
    filled.push(text);
  }
  return { filled, map };
}

export function mergeSakuraParagraphs(paragraphs, filledZh) {
  const { map } = splitSakuraParagraphs(paragraphs);
  const out = [];
  let k = 0;
  (paragraphs || []).forEach((raw, i) => {
    if (map[i] < 0) { out.push(String(raw == null ? '' : raw)); return; }
    out.push(filledZh[k]);
    k += 1;
  });
  return out;
}

// 旧 Sakura 的 prevSegs 窗口：从最新分段向前按“原文+译文”总字符数整段截断。
// maxChars=0 关闭；整段不切开（与 truncatePrevSegs 的整段语义一致）。
// maxCount>0 时限段数（0 = 不限，保持旧的纯预算语义）：预算改为“单段上限”，
// 从最新往前最多取 maxCount 段，某段自身超预算即停（不拿更旧的凑数）。
export function truncateContextPairs(pairs, maxChars = 500, maxCount = 0) {
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  const count = Math.max(0, Math.floor(Number(maxCount) || 0));
  if (limit === 0 || !Array.isArray(pairs) || pairs.length === 0) return [];
  const out = [];
  let total = 0;
  for (let i = pairs.length - 1; i >= 0; i -= 1) {
    if (count > 0 && out.length >= count) break;
    const pair = pairs[i];
    if (!pair || !Array.isArray(pair.source) || !Array.isArray(pair.translation)) continue;
    const len = pair.source.join('\n').length + pair.translation.join('\n').length;
    if (count > 0) { if (len > limit) break; }
    else if (total + len > limit) break;
    total += len;
    out.unshift(pair);
  }
  return out;
}

// ---- 相邻段上下文（参考上文/参考下文）----
// 上文语义镜像 LinguaGacha v0.125.0 `src/backend/batch-translation/planning/translation-planner.ts:21,265-293`：
// 从段首往前收集「以句末标点结尾」的连续行，遇到不以句末标点结尾的行即停（因此可能一行都不带）；
// 下文（LG 没有的方向）对称：从段尾往后收，收到句末标点为止。都在本章 lines 内走，不跨章。
export const CONTEXT_END_PUNCTUATION = new Set(['.', '。', '?', '？', '!', '！', '…', '\'', '"', '」', '』']);

export function collectContextLines(lines, { start, end } = {}, { before = 0, after = 0 } = {}) {
  const src = Array.isArray(lines) ? lines : [];
  const from = Number.isFinite(start) ? start : 0;
  const to = Number.isFinite(end) ? end : src.length;
  const preceding = [];
  const following = [];
  const isEmpty = (line) => String(line == null ? '' : line).trim() === '';
  const endsSentence = (line) => CONTEXT_END_PUNCTUATION.has(String(line == null ? '' : line).trim().slice(-1));
  if (before > 0) {
    for (let i = from - 1; i >= 0 && preceding.length < before; i -= 1) {
      const line = src[i];
      if (line === undefined) break;
      if (isEmpty(line)) continue;        // 空行不进上下文（真站点空段已在分段前过滤，这里只做防御）
      if (!endsSentence(line)) break;     // LG 语义：遇到非句末行就停（不是跳过）
      preceding.unshift(line);
    }
  }
  if (after > 0) {
    for (let i = to; i < src.length && following.length < after; i += 1) {
      const line = src[i];
      if (line === undefined) break;
      if (isEmpty(line)) continue;
      following.push(line);
      if (endsSentence(line)) break;      // 收到句末标点为止（含该行）
    }
  }
  return { preceding, following };
}

// 上下文行：行首 # 转全角，防止模型把参考行回显成 "#n:" 被 parseTranslateAnswer 误认成正文行（静默串位）
const contextLine = (line) => String(line == null ? '' : line).replace(/^(\s*)#/, '$1＃');

// ---- 空段预过滤（④ 探针实测真站点 paragraphJp 含空段：空段不占编号/token，提交前原位回填）----
// 旧 Sakura 的 emptyLineFilterWrapper 对 GPT 也过滤 <图片> 开头行：图片占位行不送模型，原位保留
export function isTranslatableParagraph(text) {
  const s = String(text == null ? '' : text);
  return s.trim() !== '' && !s.startsWith('<图片>');
}
// splitEmptyParagraphs：filled = 参与翻译的段（原序）；map[i] = 该段在 filled 中的下标（跳过行 -1）
export function splitEmptyParagraphs(paragraphs) {
  const filled = [];
  const map = [];
  for (const raw of paragraphs || []) {
    const text = String(raw == null ? '' : raw);
    if (!isTranslatableParagraph(text)) { map.push(-1); continue; }
    map.push(filled.length);
    filled.push(text);
  }
  return { filled, map };
}

// mergeEmptyParagraphs：filledZh 按 filled 顺序回填；跳过的行原样保留（段数/顺序 = 上传契约）
export function mergeEmptyParagraphs(paragraphs, filledZh) {
  const { map } = splitEmptyParagraphs(paragraphs);
  const out = [];
  let k = 0;
  (paragraphs || []).forEach((raw, i) => {
    if (map[i] < 0) { out.push(String(raw == null ? '' : raw)); return; }
    out.push(filledZh[k]);
    k += 1;
  });
  return out;
}

// ---- 提示词（镜像 openai-prompt.ts；systemPrompt/thinking 可由模板注入，协议段不可改）----
// 术语表激活只看正文行命中（上下文不参与，避免把无关术语拉进请求）。
// 段缓存键复用同一判定：只有命中条目变化才需要重译该段。
export function activeGlossaryPairs(glossary, lines) {
  const body = Array.isArray(lines) ? lines : [];
  return Object.entries(glossary || {}).filter(([jp]) => body.some((line) => String(line).includes(jp)));
}

// preceding/following（默认 0 行）：已由调用方投影过的相邻段文本，渲染成「参考上文/参考下文」块；
// 都为空时用户消息与旧实现逐字相同（回归红线，translate-test 钉死）
export function buildTranslateMessages(lines, glossary, options = {}) {
  const opts = options || {};
  const systemPrompt = (typeof opts.systemPrompt === 'string' && opts.systemPrompt.trim() !== '')
    ? opts.systemPrompt
    : TRANSLATE_SYSTEM_PROMPT;
  const messages = [{ role: 'system', content: systemPrompt }];
  const parts = [];
  const thinking = String(opts.thinking || '').trim();
  if (thinking !== '') parts.push(`【思考指引】\n${thinking}\n`);
  // Sakura 式关联上下文：每个前序分段是一对 user（原文）+ assistant（译文）。
  // 只有 GPT 的当前分段仍走 #编号协议；contextPairs 为空时消息与旧实现逐字相同。
  const contextPairs = Array.isArray(opts.contextPairs) ? opts.contextPairs : [];
  const renderedPairs = [];
  for (const pair of contextPairs) {
    if (!pair || !Array.isArray(pair.source) || !Array.isArray(pair.translation)) continue;
    if (pair.source.length === 0 || pair.translation.length === 0) continue;
    renderedPairs.push({
      source: pair.source.map(contextLine).join('\n'),
      translation: pair.translation.map(contextLine).join('\n'),
    });
  }
  if (renderedPairs.length > 0) {
    for (const pair of renderedPairs) {
      messages.push({ role: 'user', content: pair.source });
      messages.push({ role: 'assistant', content: pair.translation });
    }
    parts.push('以上是前文原文与译文对照，只用于理解语境；请只翻译下面的原文。');
  }
  const preceding = (Array.isArray(opts.preceding) ? opts.preceding : []).filter((line) => String(line == null ? '' : line).trim() !== '');
  const following = (Array.isArray(opts.following) ? opts.following : []).filter((line) => String(line == null ? '' : line).trim() !== '');
  if (preceding.length > 0) {
    parts.push('【参考上文】（只用于理解语境，不要翻译，也不要出现在输出里）：');
    preceding.forEach((line) => parts.push(contextLine(line)));
  }
  if (following.length > 0) {
    parts.push('【参考下文】（同上）：');
    following.forEach((line) => parts.push(contextLine(line)));
  }
  // 术语表激活只看正文行命中（上下文不参与，避免把无关术语拉进请求）
  const pairs = activeGlossaryPairs(glossary, lines);
  if (pairs.length > 0) {
    parts.push('翻译的时候参考下面的术语表：');
    for (const [jp, zh] of pairs) parts.push(`${jp} => ${zh}`);
  }
  parts.push('小说原文如下，注意要保留每一段开头的编号：');
  lines.forEach((line, i) => parts.push(`#${i + 1}:${line}`));
  if (lines.length === 1) parts.push('原文到此为止');   // 防止乱编
  messages.push({ role: 'user', content: parts.join('\n') });
  return messages;
}

// ---- 中文检测（镜像 utils.ts detectChinese）----
const RE_CHINESE = /[:|#| |0-9|\u4e00-\u9fa5|\u3002|\uff1f|\uff01|\uff0c|\u3001|\uff1b|\uff1a|\u201c|\u201d|\u2018|\u2019|\uff08|\uff09|\u300a|\u300b|\u3008|\u3009|\u3010|\u3011|\u300e|\u300f|\u300c|\u300d|\ufe43|\ufe44|\u3014|\u3015|\u2026|\u2014|\uff5e|\ufe4f|\uffe5]/;
const RE_KANA = /[\u3041-\u3096]|[\u30A1-\u30FA]/;
const RE_ENGLISH = /[a-zA-Z]/;

// 「可翻译文字」：汉字/假名/谚文/拉丁字母/数字。空白、标点、装饰符号（♡※★☆・ー～…）不算。
// 罗马数字（Ⅰ Ⅱ，Unicode 归 Latin 的 Nl）、带圈数字（①，No）也不算：整行只有它时模型
// 只会原样回抄，回抄结果既不在 RE_CHINESE 也不是汉字，会被判「输出不是中文」白跑 3 次。
const RE_TEXT_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Latin}\p{Nd}]/u;
const RE_NUMERAL = /\p{Nl}|\p{No}/u;

const isTextChar = (c) => RE_TEXT_CHAR.test(c) && !RE_NUMERAL.test(c);

export function hasTranslatableText(text) {
  return Array.from(stripProcessTokens(text)).some(isTextChar);
}

// 整段（多行拼接）是否可翻译：任意一行有文字即可。空行/纯符号行本身不参与请求。
export function segmentHasTranslatableText(lines) {
  return (Array.isArray(lines) ? lines : []).some((line) => hasTranslatableText(line));
}

// 纯符号/纯装饰行：请求前按原样回填，不参与编号对账（模型无从翻译，也避免触发「输出不是中文」误判）。
export function isSymbolOnlyLine(line) {
  const s = String(line == null ? '' : line).trim();
  return s !== '' && !hasTranslatableText(s);
}

// 免译行 = 空行 ∪ 纯符号行（含只剩预处理占位符的行）。全项目只有这一个谓词；
// 别在调用点手写 `trim()==='' || isSymbolOnlyLine(...)`——后者对空串恒 false，漏掉前半句
// 就会把空行当待翻译行发出去。
export function isPassthroughLine(line) {
  const raw = String(line == null ? '' : line);
  return raw.trim() === '' || isSymbolOnlyLine(raw);
}

export function detectChinese(text) {
  const cleaned = stripProcessTokens(String(text || '')).replace(/(https?:\/\/[^\s]+)/g, '');
  if (cleaned.length === 0) return false;
  let zh = 0;
  let jp = 0;
  let en = 0;
  for (const c of cleaned) {
    if (RE_CHINESE.test(c)) zh += 1;
    else if (RE_KANA.test(c)) jp += 1;
    else if (RE_ENGLISH.test(c)) en += 1;
  }
  const pZh = zh / cleaned.length;
  const pJp = jp / cleaned.length;
  const pEn = en / cleaned.length;
  if (pZh > 0.75 || (pZh > pJp && pZh > pEn * 2 && pJp < 0.1)) return true;
  // 退化兜底：装饰符号（♡※★・ー）既不算汉字也不算标点，会把汉字占比稀释到阈值以下。
  // 只有「剥掉符号后以汉字为主且无假名」才放行——否则英文输出里夹一个汉字
  // （术语表人名 / 章节标题的一条 `#n:` 行）会整段被判中文，把未翻译内容上传。
  const letters = Array.from(cleaned).filter(isTextChar);
  if (letters.length === 0) return false;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(letters.join(''))) return false;
  const han = letters.filter((c) => /\p{Script=Han}/u.test(c)).length;
  return han / letters.length >= 0.5;
}

// ---- 解析（镜像 openai-prompt.ts parseAnswer）----
export function parseTranslateAnswer(answer, originalLines) {
  const lineContentMap = new Map();
  for (const rawLine of String(answer || '').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^#(\d+)(?:[:：]|\s+)(.*)/);
    if (match) lineContentMap.set(Number.parseInt(match[1], 10), match[2]);
  }
  const result = [];
  for (let i = 0; i < originalLines.length; i += 1) {
    const originalLine = originalLines[i];
    if (originalLine.trim().length === 0) {
      result.push(originalLine);
      continue;
    }
    const translated = lineContentMap.get(i + 1);
    if (translated === undefined) throw new Error('行数不匹配');
    const heading = originalLine.match(/^(\s*)/)?.[1] ?? '';
    result.push(heading + translated.trimStart());
  }
  return result;
}

// ---- 条目级对账解析（③ 补发重试用；语义与 parseTranslateAnswer 逐条一致，缺行不抛）----
// 返回 { map: Map<index0, 已含前导空白的译文>, missing: number[]（缺失行 index0） }；
// 空行不进 map/missing（调用方原样保留原文）。
export function parseTranslateAnswerPartial(answer, originalLines) {
  const lineContentMap = new Map();
  for (const rawLine of String(answer || '').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^#(\d+)(?:[:：]|\s+)(.*)/);
    if (match) lineContentMap.set(Number.parseInt(match[1], 10), match[2]);
  }
  const map = new Map();
  const missing = [];
  for (let i = 0; i < originalLines.length; i += 1) {
    const originalLine = originalLines[i];
    if (originalLine.trim().length === 0) continue;
    const translated = lineContentMap.get(i + 1);
    if (translated === undefined) { missing.push(i); continue; }
    const heading = originalLine.match(/^(\s*)/)?.[1] ?? '';
    map.set(i, heading + translated.trimStart());
  }
  return { map, missing };
}

// ---- 单段翻译（镜像 openai-translator 的重试/二分语义）----
// call: (messages) => Promise<{ ok, content?, error? }>（由管线注入，测试可桩）
// context.preceding / context.following：相邻段上下文（可选；补发请求同样带上——刻意偏离 LG 的"重试丢上下文"：
// 补发只剩缺行，上下文此时最有用于对齐人称/指代）
async function translateLines(lines, context) {
  if (lines.length === 0) return [];
  // 免译行（空行 / 纯符号 / 只剩占位符；binaryTranslate 逐行兜底时可能只剩一行）：原样返回，不发请求
  if (!segmentHasTranslatableText(lines)) return [...lines];
  if (context.signal && context.signal.aborted) throw new Error('aborted');
  const messages = buildTranslateMessages(lines, context.glossary, {
    systemPrompt: context.systemPrompt,
    thinking: context.thinking,
    preceding: context.preceding,
    following: context.following,
    contextPairs: context.contextPairs,
  });
  const result = await context.call(messages);
  if (!result || !result.ok) {
    const err = new Error((result && result.error) || '请求失败');
    if (result && result.retryAfterMs) err.retryAfterMs = result.retryAfterMs;   // 调度器重试耗尽后仍失败：给调用方等待依据
    throw err;
  }
  return parseTranslateAnswer(String(result.content || ''), lines);
}

// 条目级对账单次请求：返回 { map, missing }（缺行不抛，供补发模式使用；请求失败仍抛）
async function translateLinesPartial(lines, context) {
  // 免译行（空行 / 纯符号 / 只剩占位符；如补发阶段只剩符号行）：视为已就位，不请求；
  // 否则模型必然返回无编号文本 → 误报「未按 #编号 格式输出」并耗尽重试。
  if (!segmentHasTranslatableText(lines)) return { map: new Map(), missing: [], raw: '' };
  if (context.signal && context.signal.aborted) throw new Error('aborted');
  const messages = buildTranslateMessages(lines, context.glossary, {
    systemPrompt: context.systemPrompt,
    thinking: context.thinking,
    preceding: context.preceding,
    following: context.following,
    contextPairs: context.contextPairs,
  });
  const result = await context.call(messages);
  if (!result || !result.ok) {
    const err = new Error((result && result.error) || '请求失败');
    if (result && result.retryAfterMs) err.retryAfterMs = result.retryAfterMs;   // 调度器重试耗尽后仍失败：给调用方等待依据
    throw err;
  }
  return { ...parseTranslateAnswerPartial(String(result.content || ''), lines), raw: String(result.content || '') };
}

// 二分拆分（对单行失败回退原文；与站点 binaryTranslate 相同）
export async function binaryTranslate(lines, context) {
  const binary = async (left, right) => {
    if (context.signal && context.signal.aborted) throw new Error('aborted');
    if (left >= right) return [];
    if (right - left === 1) {
      const result = await translateLines([lines[left]], context);
      return result.length === 1 ? result : [lines[left]];
    }
    const mid = Math.floor((left + right) / 2);
    const [partLeft, partRight] = await Promise.all([binary(left, mid), binary(mid, right)]);
    const expectedLeftLen = mid - left;
    const expectedRightLen = right - mid;
    const fixedLeft = partLeft.length === expectedLeftLen ? partLeft : await binary(left, mid);
    const fixedRight = partRight.length === expectedRightLen ? partRight : await binary(mid, right);
    return fixedLeft.concat(fixedRight);
  };
  return binary(0, lines.length);
}

export async function translateSegment(lines, context) {
  if (lines.length === 0) return [];
  // 整段都是免译行（空行 / 纯符号 / 只剩占位符，如 ※※※ ♡♡♡ ――――）：
  // 模型无从翻译，发出去只会被判「输出不是中文」并白白重试 3 次 —— 直接原样返回。
  if (!segmentHasTranslatableText(lines)) return [...lines];
  const log = context.log || (() => { });
  let retry = 0;
  const bump = (detail) => { retry += 1; if (context.onRetry) context.onRetry(retry, detail || null); };
  // 条目级补发（③）：已拿到的行按原位保存；免译行原样保留、不占编号。整段重试时重置回全量。
  const resetPending = () => {
    const got = lines.map((line) => (isPassthroughLine(line) ? line : null));
    return { got, pending: lines.map((line, idx) => ({ idx, line })).filter((p) => got[p.idx] === null) };
  };
  let { got, pending } = resetPending();
  while (retry < 3) {
    let parsed;
    try {
      // 只对缺失行重编号组段（buildTranslateMessages 语义不变：段内 #1..#M）
      parsed = await translateLinesPartial(pending.map((p) => p.line), context);
    } catch (err) {
      const message = (err && err.message) || String(err);
      if (context.signal && context.signal.aborted) throw err;
      log(`翻译错误：${message}`);
      // 上游限流/超时（带 retryAfterMs）时先按给出时间等待再重试，避免连续重锤
      if (context.wait && err && err.retryAfterMs) {
        try { await context.wait(err.retryAfterMs); } catch (e) { throw err; }
      }
      bump({ reason: 'error', error: message, retryAfterMs: Number(err && err.retryAfterMs) || 0 });
      continue;
    }
    let hit = 0;
    for (const [i, text] of parsed.map) {
      if (i < 0 || i >= pending.length) continue;   // 越界编号忽略（模型多编/错编）
      got[pending[i].idx] = text;
      hit += 1;
    }
    if (hit === 0) {
      // 全失败（一条编号都没对账上）：真实原因常是模型改说「抱歉我无法翻译这段」，
      // 不是行数差一。带上模型原文前几十字，一眼能分清是「拒译」还是「格式不守」。
      const rawText = String((parsed && parsed.raw) || '');
      const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 80);
      log(snippet
        ? `输出错误：未按 #编号 格式输出（模型返回：${snippet}）`
        : '输出错误：未按 #编号 格式输出（模型返回为空）');
      ({ got, pending } = resetPending());
      bump({ reason: 'format', snippet, raw: rawText.slice(0, 400) });
      continue;
    }
    pending = lines.map((line, idx) => ({ idx, line })).filter((p) => got[p.idx] === null);
    if (pending.length > 0) {
      log(`输出错误：缺少 ${pending.length} 行，下一轮只补发缺失行`);
      bump({ reason: 'missing', missing: pending.length, total: lines.length });
      continue;
    }
    // 只看真正送译的行：免译行（分隔线里的 …/— 与 join 空格都算在 RE_CHINESE 里）会把
    // 漏译日文稀释到 pZh>0.75 以下阈值以上，误判成中文放行。
    const zhSample = got.filter((line) => !isPassthroughLine(line)).join(' ');
    if (!detectChinese(zhSample)) {
      log('输出错误：输出语言不是中文');
      ({ got, pending } = resetPending());
      bump({ reason: 'not-chinese', sample: zhSample.slice(0, 200) });
      continue;
    }
    return got;
  }
  throw new Error('翻译失败：重试次数过多');
}
