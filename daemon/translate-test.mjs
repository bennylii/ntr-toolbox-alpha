// daemon/translate-test.mjs —— 翻译核心纯函数单测（镜像站点语义的关键行为）
// 跑法：node daemon/translate-test.mjs（不需要 mock）
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = await import(pathToFileURL(path.join(here, 'translate.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => { pass++; console.log('  ok  ' + name); })
        .catch((e) => { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); });
    }
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + (e && e.message));
  }
  return Promise.resolve();
};

console.log('== 分段（镜像 createLineSegmenter） ==');
await t('默认 1500 字/30 行：短章一段、超行数拆分', () => {
  const short = Array.from({ length: 10 }, (_, i) => `第${i}行`);
  assert.equal(T.segmentLines(short).length, 1);
  const many = Array.from({ length: 65 }, (_, i) => `第${i}行`);
  const segs = T.segmentLines(many, { maxLines: 30 });
  assert.deepEqual(segs.map((s) => s.length), [30, 30, 5]);
});
await t('超长单行自成一段；字符预算按含换行 +1 计', () => {
  const long = 'あ'.repeat(1600);
  const segs = T.segmentLines(['短行', long, '短行'], { maxLen: 1500 });
  assert.equal(segs.length, 3, JSON.stringify(segs.map((s) => s.length)));
  assert.equal(segs[1][0], long);
});

console.log('== 提示词（镜像 openai-prompt） ==');
await t('系统提示固定文本；术语表仅注入"段内行命中"的条目', () => {
  const messages = T.buildTranslateMessages(['アリスが来た', 'ボブが寝た'], { 'アリス': '爱丽丝', 'ボブ': '鲍勃', 'キャロル': '卡罗尔' });
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, T.TRANSLATE_SYSTEM_PROMPT);
  const user = messages[1].content;
  assert.ok(user.includes('翻译的时候参考下面的术语表：'));
  assert.ok(user.includes('アリス => 爱丽丝'));
  assert.ok(user.includes('ボブ => 鲍勃'));
  assert.ok(!user.includes('キャロル'), '段内未命中的术语不注入');
  assert.ok(user.includes('#1:アリスが来た') && user.includes('#2:ボブが寝た'));
});
await t('无命中术语时不出现术语表段；单行段追加"原文到此为止"', () => {
  const user = T.buildTranslateMessages(['こんにちは'], { 'アリス': '爱丽丝' })[1].content;
  assert.ok(!user.includes('术语表'));
  assert.ok(user.includes('#1:こんにちは'));
  assert.ok(user.endsWith('原文到此为止'));
});

console.log('== 解析 / 中文检测 ==');
await t('解析 #n: 行（含全角冒号）、保留前导空白、空行回原文', () => {
  const answer = '#1:甲\n#2：乙\n#3:  丙';
  const result = T.parseTranslateAnswer(answer, ['  a', 'b', 'c']);
  assert.deepEqual(result, ['  甲', '乙', '丙']);
  const withBlank = T.parseTranslateAnswer('#1:甲', ['a', '   ']);
  assert.deepEqual(withBlank, ['甲', '   '], '空行保留原文');
});
await t('缺失编号 → 抛"行数不匹配"', () => {
  assert.throws(() => T.parseTranslateAnswer('#1:甲', ['a', 'b']), /行数不匹配/);
});
await t('parseTranslateAnswerPartial：命中/缺失/空行语义与 parseTranslateAnswer 一致', () => {
  const { map, missing } = T.parseTranslateAnswerPartial('#1:甲\n#3：丙', ['  a', 'b', '   ']);
  assert.equal(map.get(0), '  甲', '保留原文前导空白');
  assert.deepEqual(missing, [1], '空行不进缺失清单');
  const full = T.parseTranslateAnswer('#1:甲\n#2:乙', ['  a', 'b']);
  const part = T.parseTranslateAnswerPartial('#1:甲\n#2:乙', ['  a', 'b']);
  assert.deepEqual([part.map.get(0), part.map.get(1)], full);
  assert.deepEqual(part.missing, []);
});
await t('detectChinese：中文真、日文假、混排阈值', () => {
  assert.equal(T.detectChinese('你好，世界！'), true);
  assert.equal(T.detectChinese('こんにちは、世界'), false);
  assert.equal(T.detectChinese('第1行：アリスが来た'), false);
});
await t('detectChinese：符号装饰不参与比例（少量汉字不被判非中文）', () => {
  // 历史语义：符号装饰把汉字占比稀释后仍要放行（`※※※啊※※※` 旧公式本就返回 true——那是
  // 无假名 + 有汉字的组合；这里钉住它，防止「收紧兜底」时误伤）
  assert.equal(T.detectChinese('※※※啊※※※'), true);
  assert.equal(T.detectChinese('♡她♡'), true);
  // 仍是日文就不能放行（含假名）
  assert.equal(T.detectChinese('※※※あ※※※'), false);
  assert.equal(T.detectChinese('ドドドド'), false);
  // 纯符号无文字
  assert.equal(T.hasTranslatableText('♡♡♡'), false);
  assert.equal(T.hasTranslatableText('♡她♡'), true);
  assert.equal(T.hasTranslatableText('１２３'), true, '全角/半角数字算文字（不是纯符号）');
});
await t('detectChinese：英文输出夹一个汉字仍判非中文（不得因兜底放行未翻译内容）', () => {
  // 回归：兜底一度是「无假名 + 任意一个汉字 → true」，让原公式的 pEn 约束变成死代码
  assert.equal(T.detectChinese('爱丽丝: Sorry, I cannot translate this chapter into Chinese because it violates content policy.'), false);
  assert.equal(T.detectChinese('第一章: Alice drew her sword and ran into the forest.'), false);
  // 汉字为主的正常译文仍放行（含少量拉丁词）
  assert.equal(T.detectChinese('她用了 OpenAI 的接口，然后继续写小说。'), true);
  assert.equal(T.detectChinese('爱丽丝拔出了剑。'), true);
});
await t('hasTranslatableText：预处理占位符不算文字（纯链接 / <hr> 行 0 请求）', () => {
  assert.equal(T.hasTranslatableText('\uE0000\uE001'), false, '纯资源占位符');
  assert.equal(T.hasTranslatableText('※※※\uE0000\uE001※※※'), false, '符号 + 资源占位符');
  assert.equal(T.hasTranslatableText('\uE1000\uE101'), false, '纯保留段占位符');
  // 罗马数字（Ⅰ/Ⅱ）不算可翻译文字：模型只会原样回抄，回抄结果又不在中文集里
  assert.equal(T.hasTranslatableText('Ⅰ'), false);
  assert.equal(T.hasTranslatableText('Ⅱ'), false);
  assert.equal(T.hasTranslatableText('Ⅰ Ⅱ Ⅲ'), false);
  assert.equal(T.hasTranslatableText('①'), false, '带圈数字（No 类别）也只会被原样回抄，按免译处理');
  assert.equal(T.hasTranslatableText('① 她笑了'), true, '混在正常正文里仍算可翻译');
});
await t('isPassthroughLine：空行 ∪ 纯符号行（含占位符行），其余为可翻译', () => {
  // 空行（含纯空白）必须算免译：isSymbolOnlyLine 对空串恒 false，这里刻意把两者合成一个谓词
  for (const blank of ['', '   ', '\t', '\n']) assert.equal(T.isPassthroughLine(blank), true, JSON.stringify(blank));
  for (const sym of ['※※※', '♡♡♡', '――――', 'Ⅰ', '\uE0000\uE001', '※※※\uE0000\uE001※※※']) {
    assert.equal(T.isPassthroughLine(sym), true, sym + ' 应算免译行');
  }
  // 有任何文字就是可翻译（混入符号/占位符不影响）
  for (const text of ['她笑了', '① 她笑了', '对不起', 'a', '１２３']) {
    assert.equal(T.isPassthroughLine(text), false, text + ' 不是免译行');
  }
  // null/undefined 归一成空行，不抛
  assert.equal(T.isPassthroughLine(null), true);
  assert.equal(T.isPassthroughLine(undefined), true);
});
await t('segmentHasTranslatableText：整段没有任何文字（全空/全符号）→ false', () => {
  assert.equal(T.segmentHasTranslatableText([]), false);
  assert.equal(T.segmentHasTranslatableText(['', '  ']), false);
  assert.equal(T.segmentHasTranslatableText(['※※※', '', 'Ⅱ', '\uE0000\uE001']), false);
  assert.equal(T.segmentHasTranslatableText(['※※※', '她笑了']), true, '任意一行有文字即可');
  assert.equal(T.segmentHasTranslatableText(null), false, '非数组按空段处理');
});

console.log('== 纯符号段（不请求、原样回填） ==');
await t('translateSegment：单行纯符号段直接返回（0 请求、0 重试）', async () => {
  let calls = 0;
  for (const sym of ['※※※', '♡♡♡', '★☆★', '・・・', 'ーーー', '・', '――――――', 'Ⅰ', 'Ⅱ', 'Ⅲ', '\uE0000\uE001', '※※※\uE0000\uE001※※※']) {
    const out = await T.translateSegment([sym], { call: async () => { calls += 1; return { ok: true, content: '' }; }, glossary: {} });
    assert.deepEqual(out, [sym], sym + ' 应原样返回');
  }
  assert.equal(calls, 0, '纯符号/占位符段不发请求');
});
await t('translateSegment：多行段里的纯符号行不占编号、原位回填', async () => {
  const sent = [];
  const out = await T.translateSegment(['她哭了', '※※※', '他笑了'], {
    call: async (messages) => {
      sent.push(messages[messages.length - 1].content);
      return { ok: true, content: '#1:她哭了\n#2:他笑了' };
    }, glossary: {},
  });
  assert.deepEqual(out, ['她哭了', '※※※', '他笑了'], '符号行原位保留，不串位');
  assert.equal([...sent[0].matchAll(/^#\d+:/gm)].length, 2, '只发 2 个正文行');
});
await t('binaryTranslate：免译段不请求、原样返回', async () => {
  let symbolCalls = 0;
  const out = await T.binaryTranslate(['※※※'], {
    call: async () => { symbolCalls += 1; return { ok: true, content: '' }; }, glossary: {},
  });
  assert.deepEqual(out, ['※※※']);
  assert.equal(symbolCalls, 0);
});
await t('translateSegment：段内纯符号行不参与中文判定（日文漏译不被空格/标点稀释放行）', async () => {
  // 20 行分隔线（…/— 都在 RE_CHINESE 里）+ 1 行漏译日文：旧逻辑 join(' ') 后 pZh>0.75 会误放行
  const lines = Array.from({ length: 20 }, () => '………………………');
  lines.push('こんにちは');
  let calls = 0;
  await assert.rejects(
    () => T.translateSegment(lines, {
      call: async () => {
        calls += 1;
        return { ok: true, content: '#1:こんにちは' + lines.slice(0, 20).map((l, i) => `\n#${i + 2}:${l}`).join('') };
      },
      glossary: {},
    }),
    /翻译失败：重试次数过多/,
  );
  assert.equal(calls, 3, '未翻译的日文仍要判非中文（符号行不计入占比）');
});

console.log('== 重试 / 二分 ==');
await t('完整、补发、二分一律只豁免原文原样短拉丁串', async () => {
  for (const token of ['OK','AI','USA','X','é']) {
    for (const first of [{ content: '#1:你好\n#2:' + token }, { content: '#1:你好' }, { truncated: true }]) {
      const replies = [first, ...(first.truncated ? [{ content: '#1:你好' }] : []), { content: '#1:' + token }];
      const result = await T.translateSegment(['こんにちは', token], { call: () => ({ ok: true, ...replies.shift() }) });
      assert.deepEqual(result, ['你好', token]);
    }
  }
  for (const [src, dst] of [['こんにちは','OK'],['Hello world','Hello world'],['こんにちは','こんにちは'],['冷','A']]) {
    await assert.rejects(T.translateSegment([src], { call: () => ({ ok: true, content: '#1:' + dst }) }));
  }
});
await t('translateSegment：成功后返回；行数不匹配 → 只补缺失行后成功', async () => {
  let calls = 0;
  const ok = await T.translateSegment(['a', 'b'], { call: async () => ({ ok: true, content: '#1:甲\n#2:乙' }) });
  assert.deepEqual(ok, ['甲', '乙']);
  const flaky = await T.translateSegment(['a', 'b'], {
    call: async () => {
      calls += 1;
      return calls === 1 ? { ok: true, content: '#1:甲' } : { ok: true, content: '#1:乙' };
    },
  });
  assert.deepEqual(flaky, ['甲', '乙']);
  assert.equal(calls, 2, '第一次缺 #2 → 第二轮只补发缺失行');
});
await t('translateSegment：部分缺失只补缺失行（首轮 #1/#3 命中 → 补发请求只有 1 行）', async () => {
  const users = [];
  let retries = 0;
  const result = await T.translateSegment(['a', 'b', 'c'], {
    onRetry: (n) => { retries = n; },
    call: async (messages) => {
      users.push(messages[1].content);
      if (users.length === 1) return { ok: true, content: '#1:甲\n#3:丙' };
      return { ok: true, content: '#1:乙' };
    },
  });
  assert.deepEqual(result, ['甲', '乙', '丙'], '输出长度恒等输入、顺序正确');
  assert.equal(users.length, 2);
  assert.equal([...users[1].matchAll(/^#\d+:/gm)].length, 1, users[1]);
  assert.ok(users[1].includes('#1:b'), users[1]);
  assert.equal(retries, 1);
});
await t('translateSegment：全失败（无编号）走旧路径 → 3 次整段重试后失败', async () => {
  let calls = 0;
  await assert.rejects(
    () => T.translateSegment(['a', 'b'], { call: async () => { calls += 1; return { ok: true, content: '没有编号的散文' }; } }),
    /翻译失败：重试次数过多/,
  );
  assert.equal(calls, 3);
});
await t('报错文案：无编号时带出模型原文，不笼统报「行数不匹配」', async () => {
  const logs = [];
  await assert.rejects(
    () => T.translateSegment(['甲', '乙'], {
      call: async () => ({ ok: true, content: '没有按要求编号的说明。' }),
      log: (m) => logs.push(m),
    }),
    /翻译失败：重试次数过多/,
  );
  assert.equal(logs.length, 3);
  assert.ok(logs.every((l) => l.includes('未按 #编号 格式输出')), '不再笼统报「行数不匹配」');
  assert.ok(logs[0].includes('没有按要求编号的说明'), '带出模型原文：' + logs[0]);
});
await t('translateSegment：补发耗尽（单行补发仍拿不到）→ 3 次调用后失败', async () => {
  let calls = 0;
  await assert.rejects(
    () => T.translateSegment(['a', 'b'], {
      call: async (messages) => {
        calls += 1;
        const count = [...messages[1].content.matchAll(/^#\d+:/gm)].length;
        return count >= 2 ? { ok: true, content: '#1:甲' } : { ok: true, content: '无编号' };
      },
    }),
    /翻译失败：重试次数过多/,
  );
  assert.equal(calls, 3);
});
await t('translateSegment：空行原样保留、不占补发编号', async () => {
  const users = [];
  const result = await T.translateSegment(['a', '   ', 'c'], {
    call: async (messages) => {
      users.push(messages[1].content);
      return { ok: true, content: '#1:甲\n#2:丙' };
    },
  });
  assert.deepEqual(result, ['甲', '   ', '丙']);
  assert.equal(users.length, 1, '空行不参与对账，无需补发');
});
await t('translateSegment：非中文输出重试（3 次后失败）', async () => {
  let calls = 0;
  await assert.rejects(
    () => T.translateSegment(['a'], { call: async () => { calls += 1; return { ok: true, content: '#1:こんにちは' }; } }),
    /翻译失败：重试次数过多/,
  );
  assert.equal(calls, 3);
});
await t('binaryTranslate：子段先按半批翻译，部分缺行时只补缺行', async () => {
  const sizes = [];
  const result = await T.binaryTranslate(['a', 'b', 'c'], {
    call: async (messages) => {
      const user = messages[1].content;
      const count = [...user.matchAll(/^#\d+:/gm)].length;
      sizes.push(count);
      return { ok: true, content: '#1:好' };
    },
  });
  assert.deepEqual(result, ['好', '好', '好']);
  assert.deepEqual(sizes, [1, 2, 1]);
});

const sentLines = (messages) => Array.from(messages.at(-1).content.matchAll(/^#\d+:(.*)$/gm), (m) => m[1]);

await t('translateSegment：连续缺行才拆剩余行，已译行与免译行原位保留', async () => {
  const sent = [];
  const splits = [];
  const output = await T.translateSegment(['a', '※※※', 'b', 'c', '\uE0000\uE001', 'd', 'e'], {
    onSplit: (info) => splits.push(info),
    call: async (messages) => {
      sent.push(sentLines(messages));
      return { ok: true, content: ['#3:丙', '#2:乙', '#3:戊', '#1:甲', '#1:丁'][sent.length - 1] };
    },
  });
  assert.deepEqual(sent, [['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'd', 'e'], ['a', 'd', 'e'], ['a'], ['d']]);
  assert.deepEqual(splits, [{ total: 2, left: 1, right: 1, reason: 'missing' }]);
  assert.deepEqual(output, ['甲', '※※※', '乙', '丙', '\uE0000\uE001', '丁', '戊']);
});

await t('translateSegment：截断即使编号齐全也不采信；先试两半，再递归失败的半段', async () => {
  const sent = [];
  const splits = [];
  const out = await T.translateSegment(['a', 'b', 'c', 'd'], {
    glossary: { c: '丙' },
    following: ['参考内容'],
    onSplit: (info) => splits.push(info),
    call: async (messages) => {
      const group = sentLines(messages);
      sent.push(group);
      const user = messages.at(-1).content;
      assert.ok(user.includes('参考内容'));
      assert.equal(user.includes('c => 丙'), group.includes('c'));
      if (group.length > 1 && group[0] === 'a') return { ok: true, finishReason: 'length', content: group.map((_, i) => `#${i + 1}:残`).join('\n') };
      return { ok: true, content: group.map((src, i) => `#${i + 1}:${({ a: '甲', b: '乙', c: '丙', d: '丁' })[src]}`).join('\n') };
    },
  });
  assert.deepEqual(sent, [['a', 'b', 'c', 'd'], ['a', 'b'], ['a'], ['b'], ['c', 'd']]);
  assert.deepEqual(splits, [
    { total: 4, left: 2, right: 2, reason: 'truncated' },
    { total: 2, left: 1, right: 1, reason: 'truncated' },
  ]);
  assert.deepEqual(out, ['甲', '乙', '丙', '丁']);
});

await t('translateSegment：结构化和中英文拒译都立即二分，不原样重发', async () => {
  for (const response of [
    { finishReason: 'content_filter', truncated: true, content: '#1:错\n#2:错' },
    { content: '抱歉，这段内容违反相关政策，我无法翻译。' },
    { content: '#1:错\nSorry, I cannot translate this text.' },
  ]) {
    const sent = [];
    const splits = [];
    const out = await T.translateSegment(['a', 'b'], {
      onSplit: (info) => splits.push(info),
      call: async (messages) => {
        const group = sentLines(messages);
        sent.push(group);
        if (group.length > 1) return { ok: true, ...response };
        return { ok: true, content: group[0] === 'a' ? '#1:甲' : '#1:乙' };
      },
    });
    assert.deepEqual(sent, [['a', 'b'], ['a'], ['b']]);
    assert.deepEqual(splits, [{ total: 2, left: 1, right: 1, reason: 'refused' }]);
    assert.deepEqual(out, ['甲', '乙']);
  }
});

await t('translateSegment：单行收到明确拒译直接失败', async () => {
  for (const response of [
    { finishReason: 'content_filter', content: '#1:甲' },
    { finishReason: 'refusal', content: '' },
    { finishReason: 'safety', content: '' },
    { content: '抱歉，这段内容违反相关政策，我无法翻译。' },
  ]) {
    let calls = 0;
    await assert.rejects(() => T.translateSegment(['a'], {
      call: async () => { calls += 1; return { ok: true, ...response }; },
    }), /单行仍未译完整.*模型拒绝翻译/);
    assert.equal(calls, 1);
  }
});

await t('translateSegment：HTTP 400 硬拒译立即二分，不按普通请求错误重试', async () => {
  const refusal = 'HTTP 400：{"error":{"message":"input previously refused by upstream content policy (content_filter)","type":"invalid_request_error","param":null,"code":"content_policy_refusal","retry_after":null},"finish_reason":"content_filter","choices":[{"index":0,"message":{"role":"assistant","content":null},"finish_reason":"content_filter"}]}';
  const sent = [];
  const splits = [];
  const out = await T.translateSegment(['a', 'b'], {
    onSplit: (info) => splits.push(info),
    call: async (messages) => {
      const group = sentLines(messages);
      sent.push(group);
      if (group.length > 1) return { ok: false, error: refusal };
      return { ok: true, content: group[0] === 'a' ? '#1:甲' : '#1:乙' };
    },
  });
  assert.deepEqual(sent, [['a', 'b'], ['a'], ['b']]);
  assert.deepEqual(splits, [{ total: 2, left: 1, right: 1, reason: 'refused' }]);
  assert.deepEqual(out, ['甲', '乙']);
});

await t('translateSegment：HTTP 400 错误体被截断时按 errorCode / finish_reason 识别拒译', async () => {
  const truncated = 'HTTP 400：{"error":{"message":"[safety] 抱歉，' + '这是一段很长的拒绝说明'.repeat(20) + '…';
  for (const meta of [{ errorCode: 'content_policy_refusal' }, { errorFinishReason: 'content_filter' }]) {
    const sent = [];
    const splits = [];
    const out = await T.translateSegment(['a', 'b'], {
      onSplit: (info) => splits.push(info),
      call: async (messages) => {
        const group = sentLines(messages);
        sent.push(group);
        if (group.length > 1) return { ok: false, error: truncated, ...meta };
        return { ok: true, content: group[0] === 'a' ? '#1:甲' : '#1:乙' };
      },
    });
    assert.deepEqual(sent, [['a', 'b'], ['a'], ['b']]);
    assert.deepEqual(splits, [{ total: 2, left: 1, right: 1, reason: 'refused' }]);
    assert.deepEqual(out, ['甲', '乙']);
  }
});

await t('translateSegment：二分后的子段再遇 HTTP 400 拒译继续拆分', async () => {
  const refusal = 'HTTP 400：{"error":{"code":"content_policy_refusal","message":"input previously refused by upstream content policy (content_filter)"},"finish_reason":"content_filter"}';
  const sent = [];
  const splits = [];
  const out = await T.translateSegment(['a', 'b', 'c', 'd'], {
    onSplit: (info) => splits.push(info),
    call: async (messages) => {
      const group = sentLines(messages);
      sent.push(group);
      if (group.length > 1) return { ok: false, error: refusal };
      const zh = { a: '甲', b: '乙', c: '丙', d: '丁' }[group[0]];
      return { ok: true, content: `#1:${zh}` };
    },
  });
  assert.deepEqual(sent, [['a', 'b', 'c', 'd'], ['a', 'b'], ['a'], ['b'], ['c', 'd'], ['c'], ['d']]);
  assert.deepEqual(splits, [
    { total: 4, left: 2, right: 2, reason: 'refused' },
    { total: 2, left: 1, right: 1, reason: 'refused' },
    { total: 2, left: 1, right: 1, reason: 'refused' },
  ]);
  assert.deepEqual(out, ['甲', '乙', '丙', '丁']);
});

await t('translateSegment：单行 HTTP 400 硬拒译直接失败（只发 1 次）', async () => {
  const refusal = 'HTTP 400：{"error":{"message":"input previously refused by upstream content policy (content_filter)","code":"content_policy_refusal"},"finish_reason":"content_filter"}';
  let calls = 0;
  await assert.rejects(() => T.translateSegment(['a'], {
    call: async () => { calls += 1; return { ok: false, error: refusal }; },
  }), /翻译失败：单行仍未译完整.*模型拒绝翻译/);
  assert.equal(calls, 1);
});

await t('translateSegment：HTTP 403 soft_refusal 不按内容拒译拆分，仍走普通重试', async () => {
  const soft = 'HTTP 403：{"error":{"message":"input soft-refused by upstream recently (retryable after the suppression window)","code":"soft_refusal","category":"soft"},"finish_reason":"content_filter"}';
  let calls = 0;
  const splits = [];
  await assert.rejects(() => T.translateSegment(['a', 'b'], {
    onSplit: (info) => splits.push(info),
    call: async () => { calls += 1; return { ok: false, error: soft, errorCode: 'soft_refusal', errorFinishReason: 'content_filter' }; },
  }), /翻译失败：重试次数过多/);
  assert.equal(calls, 3);
  assert.deepEqual(splits, []);
});

await t('translateSegment：编号正文里的拒绝台词仍是译文', async () => {
  assert.deepEqual(await T.translateSegment(['a'], {
    call: async () => ({ ok: true, content: '#1:抱歉，我无法翻译这句话。' }),
  }), ['抱歉，我无法翻译这句话。']);
});

await t('translateSegment：子段截断/拒译也继续二分，直到单行仍失败', async () => {
  // 截断场景：多行截断立即二分；单行截断直接抛错（无法再分）
  const sentTrunc = [];
  await assert.rejects(() => T.translateSegment(['a', 'b'], {
    call: async (messages) => {
      sentTrunc.push(sentLines(messages));
      return { ok: true, truncated: true };
    },
  }), /单行仍未译完整/);
  assert.deepEqual(sentTrunc, [['a', 'b'], ['a']], '截断应触发二分');

  // 拒译场景：多行拒译立即二分；单行拒译直接抛错
  const sentRef = [];
  await assert.rejects(() => T.translateSegment(['a', 'b'], {
    call: async (messages) => {
      sentRef.push(sentLines(messages));
      return { ok: true, finishReason: 'refusal' };
    },
  }), /模型拒绝翻译/);
  assert.deepEqual(sentRef, [['a', 'b'], ['a']], '拒译应触发二分');
});

await t('translateSegment：子段二分后成功', async () => {
  const sent = [];
  const out = await T.translateSegment(['a', 'b'], {
    call: async (messages) => {
      sent.push(sentLines(messages));
      if (sent.length === 1) return { ok: true, finishReason: 'refusal' };
      return { ok: true, content: sent.length === 2 ? '#1:甲' : '#1:乙' };
    },
  });
  assert.deepEqual(sent, [['a', 'b'], ['a'], ['b']]);
  assert.deepEqual(out, ['甲', '乙']);
});

await t('translateSegment：请求错误、无编号或非中文本身不触发二分', async () => {
  for (const fail of [
    { ok: false, error: 'HTTP 429' },
    { ok: false, error: 'HTTP 400：{"error":{"code":"invalid_request_error","message":"bad request"}}' },
    { ok: true, content: '无编号' },
    { ok: true, content: '#1:こんにちは\n#2:こんにちは\n#3:こんにちは' },
  ]) {
    let calls = 0;
    const splits = [];
    await assert.rejects(() => T.translateSegment(['a', 'b', 'c'], {
      onSplit: (info) => splits.push(info),
      call: async () => { calls += 1; return fail; },
    }), /翻译失败：重试次数过多/);
    assert.equal(calls, 3);
    assert.deepEqual(splits, []);
  }
});

await t('translateSegment：本来就只有一行时，截断可重试但不记录拆分', async () => {
  const sent = [];
  const splits = [];
  const out = await T.translateSegment(['a'], {
    onSplit: (info) => splits.push(info),
    call: async (messages) => {
      sent.push(sentLines(messages));
      return sent.length === 1 ? { ok: true, truncated: true } : { ok: true, content: '#1:甲' };
    },
  });
  assert.deepEqual(sent, [['a'], ['a']]);
  assert.deepEqual(splits, []);
  assert.deepEqual(out, ['甲']);
});

await t('translateSegment：补发无编号不丢已译行，随后拒译只拆仍缺的行', async () => {
  const sent = [];
  const out = await T.translateSegment(['a', '※※※', 'b', '', 'c'], {
    call: async (messages) => {
      sent.push(sentLines(messages));
      return [
        { ok: true, content: '#2:乙' },
        { ok: true, content: '没有编号的说明' },
        { ok: true, finishReason: 'refusal' },
        { ok: true, content: '#1:甲' },
        { ok: true, content: '#1:丙' },
      ][sent.length - 1];
    },
  });
  assert.deepEqual(sent, [['a', 'b', 'c'], ['a', 'c'], ['a', 'c'], ['a'], ['c']]);
  assert.deepEqual(out, ['甲', '※※※', '乙', '', '丙']);
});

await t('translateSegment：子段失败或中止时不发另一半，不记录不存在的拆分', async () => {
  for (const [response, error] of [
    [{ ok: true, truncated: true }, /单行仍未译完整/],
    [{ ok: true, finishReason: 'refusal' }, /单行仍未译完整.*模型拒绝翻译/],
    [{ ok: true, content: '#1:こんにちは' }, /子段输出非中文/],
    [{ ok: false, error: 'HTTP 500' }, /HTTP 500/],
    [null, /abort/i],
  ]) {
    const controller = new AbortController();
    const sent = [];
    const splits = [];
    await assert.rejects(() => T.translateSegment(['a', 'b'], {
      signal: controller.signal,
      onSplit: (info) => splits.push(info),
      call: async (messages) => {
        const group = sentLines(messages);
        sent.push(group);
        if (group.length > 1) return { ok: true, truncated: true };
        if (!response) controller.abort();
        return response || { ok: true, content: '#1:甲' };
      },
    }), error);
    assert.deepEqual(sent, [['a', 'b'], ['a']]);
    assert.deepEqual(splits, [{ total: 2, left: 1, right: 1, reason: 'truncated' }]);
  }
});

await t('translateSegment：二分预算按原始段共用，最多额外调用 8 次', async () => {
  const sent = [];
  await assert.rejects(() => T.translateSegment(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], {
    call: async (messages) => {
      const group = sentLines(messages);
      sent.push(group.join(''));
      return group.length > 1 ? { ok: true, truncated: true } : { ok: true, content: '#1:译文' };
    },
  }), /8 次子段调用上限/);
  assert.deepEqual(sent, ['abcdefgh', 'abcd', 'ab', 'a', 'b', 'cd', 'c', 'd', 'efgh']);
});
await t('全空段直接返回（不请求）', async () => {
  let calls = 0;
  const result = await T.translateSegment(['', '  '], { call: async () => { calls += 1; return { ok: true, content: '' }; } });
  assert.deepEqual(result, ['', '  ']);
  assert.equal(calls, 0);
});
await t('空段预过滤（④）：空段不进分段/请求；原位回填后段数与顺序不变', () => {
  const paragraphs = ['a', '', '  ', 'b'];
  const { filled, map } = T.splitEmptyParagraphs(paragraphs);
  assert.deepEqual(filled, ['a', 'b'], '空段不进请求');
  assert.deepEqual(map, [0, -1, -1, 1]);
  assert.equal(T.segmentLines(filled).length, 1);
  assert.deepEqual(T.mergeEmptyParagraphs(paragraphs, ['甲', '乙']), ['甲', '', '  ', '乙'], '原位回填（空段原样保留）');
  const allEmpty = T.splitEmptyParagraphs(['', '  ']);
  assert.equal(allEmpty.filled.length, 0, '全空章：零请求（filled 为空）');
  assert.deepEqual(T.mergeEmptyParagraphs(['', '  '], []), ['', '  ']);
});
await t('GPT 模式也过滤 <图片> 行（旧工作区 emptyLineFilterWrapper 语义）', () => {
  const src = ['一', '<图片>插图', '二'];
  const { filled, map } = T.splitEmptyParagraphs(src);
  assert.deepEqual(filled, ['一', '二'], '<图片> 行不进请求');
  assert.deepEqual(map, [0, -1, 1]);
  assert.deepEqual(T.mergeEmptyParagraphs(src, ['甲', '乙']), ['甲', '<图片>插图', '乙'], '原位回填，段数/顺序不变');
  assert.equal(T.isTranslatableParagraph('<图片>插图'), false);
  assert.equal(T.isTranslatableParagraph('正文'), true);
  assert.equal(T.isTranslatableParagraph('   '), false);
});

console.log('== 相邻段上下文（参考上文/参考下文：LG 句末门槛 + 对称下文） ==');
await t('关闭态：用户消息与旧实现逐字一致（不带任何上下文块）', () => {
  const expected = [
    '翻译的时候参考下面的术语表：',
    'アリス => 爱丽丝',
    '小说原文如下，注意要保留每一段开头的编号：',
    '#1:アリスが来た',
    '#2:ボブが寝た',
  ].join('\n');
  const user = T.buildTranslateMessages(['アリスが来た', 'ボブが寝た'], { 'アリス': '爱丽丝' })[1].content;
  assert.equal(user, expected);
  // 空数组/空白串等同未传
  const same = T.buildTranslateMessages(['アリスが来た', 'ボブが寝た'], { 'アリス': '爱丽丝' }, { preceding: [], following: ['  '] })[1].content;
  assert.equal(same, expected);
});

await t('上下文块渲染：位置在术语表之前、块头与「不要翻译」指令、行首 # 转全角', () => {
  const user = T.buildTranslateMessages(['本文'], {}, {
    preceding: ['上文一。', '  #12:像是编号的行'],
    following: ['下文一。'],
  })[1].content;
  const lines = user.split('\n');
  const iPre = lines.indexOf('【参考上文】（只用于理解语境，不要翻译，也不要出现在输出里）：');
  const iFol = lines.indexOf('【参考下文】（同上）：');
  const iGloss = lines.findIndex((l) => l.startsWith('小说原文如下'));
  assert.ok(iPre >= 0 && iFol > iPre && iGloss > iFol, user);
  assert.equal(lines[iPre + 1], '上文一。');
  assert.equal(lines[iPre + 2], '  ＃12:像是编号的行', '行首 # 转全角，防止被解析器当成正文 #n: 行');
  assert.equal(lines[iFol + 1], '下文一。');
  assert.ok(user.includes('#1:本文'), '正文编号不受影响');
  assert.ok(!/^#12:/m.test(user), '上下文里的 #12: 不会以半角 # 出现在行首');
});

await t('单行段：上下文存在时仍追加「原文到此为止」', () => {
  const user = T.buildTranslateMessages(['本文'], {}, { preceding: ['上文。'] })[1].content;
  assert.ok(user.endsWith('原文到此为止'), user);
});

await t('collectContextLines：句末门槛（遇非句末行即停，不跳过）+ 上限', () => {
  const lines = ['一。', '二。', '三。', '未完的句子', '五。', '六。'];
  // 段 = ['六。']（start=5）
  const got = T.collectContextLines(lines, { start: 5, end: 6 }, { before: 3, after: 0 });
  assert.deepEqual(got.preceding, ['五。'], '只收紧邻的句末行；再往上碰到「未完的句子」就停（LG 语义），不继续收');
  assert.deepEqual(got.following, []);
  const more = T.collectContextLines(['一。', '二。', '三。', '四。'], { start: 4, end: 4 }, { before: 2 });
  assert.deepEqual(more.preceding, ['三。', '四。'], '最多 before 行，且按原序');
});

await t('collectContextLines：跨段回溯（从上一段末尾继续往前）+ 章首边界 + 空行跳过', () => {
  // 模拟 3 段：seg0 = 0..1，seg1 = 2..3，seg2 = 4..5；seg2 的上文应跨过 seg1 的末尾继续收
  const lines = ['s0a。', 's0b。', 's1a。', 's1b。', 's2a。', 's2b。'];
  const got = T.collectContextLines(lines, { start: 4, end: 6 }, { before: 3 });
  assert.deepEqual(got.preceding, ['s0b。', 's1a。', 's1b。'].slice(0, 3), '按原序、最多 3 行');
  const head = T.collectContextLines(lines, { start: 0, end: 2 }, { before: 3, after: 0 });
  assert.deepEqual(head.preceding, [], '章首无上文');
  const withBlank = T.collectContextLines(['一。', '', '  ', '三。'], { start: 4, end: 4 }, { before: 2 });
  assert.deepEqual(withBlank.preceding, ['一。', '三。'], '空行跳过、不占上限，顺序与原章一致');
});

await t('collectContextLines：下文对称（收到句末标点为止）+ 章末边界', () => {
  const lines = ['a。', 'b1', 'b2。', 'c。', 'd。'];
  const got = T.collectContextLines(lines, { start: 0, end: 1 }, { after: 3 });
  assert.deepEqual(got.following, ['b1', 'b2。'], '收到句末标点（含该行）就停');
  const tail = T.collectContextLines(lines, { start: 4, end: 5 }, { after: 3 });
  assert.deepEqual(tail.following, [], '章末无下文');
  const zero = T.collectContextLines(lines, { start: 0, end: 1 }, { before: 0, after: 0 });
  assert.deepEqual([zero.preceding, zero.following], [[], []], '0 = 关闭');
  assert.deepEqual(T.CONTEXT_END_PUNCTUATION.has('」'), true);
});

await t('translateSegment：首轮与补发请求都带上下文（③ 补发也保留）', async () => {
  const users = [];
  const result = await T.translateSegment(['a', 'b'], {
    preceding: ['上文。'],
    following: ['下文。'],
    call: async (messages) => {
      users.push(messages[1].content);
      return users.length === 1
        ? { ok: true, content: '#1:甲' }                     // 首轮缺 #2 → 走补发
        : { ok: true, content: '#1:乙' };
    },
  });
  assert.deepEqual(result, ['甲', '乙']);
  assert.equal(users.length, 2);
  assert.ok(users[0].includes('【参考上文】（') && users[0].includes('【参考下文】（同上）'), users[0].slice(0, 200));
  assert.ok(users[1].includes('【参考上文】（'), '补发请求同样带上下文');
  assert.ok(users[1].includes('#1:b'), '补发只含缺失行（重编号）');
});

console.log('== 站点客户端：文库 translate-v2 字段归一（glossaryId → glossaryUuid） ==');
await t('文库：未译章（上游省略键）判 fresh、已译章带 uuid、书级 glossaryId 作为当前版本', async () => {
  const { SiteClient } = await import(pathToFileURL(path.join(here, 'site-client.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/wenku/wk1') return json({ volumeJp: [{ volumeId: 'v1' }, { volumeId: 'v2' }] });
    if (pathname === '/api/wenku/wk1/translate-v2/gpt/v1') {
      // 真实文库形状：书级 glossaryId + 逐章 glossaryId；未译章（c2）上游 explicitNulls=false → 键被省略
      return json({ glossaryId: 'g-current', toc: [{ chapterId: 'c1', glossaryId: 'g-old' }, { chapterId: 'c2' }] });
    }
    if (pathname === '/api/wenku/wk1/translate-v2/gpt/v2') {
      return json({ glossaryId: 'g-current', toc: [{ chapterId: 'c3', glossaryId: 'g-current' }] });
    }
    return new Response('', { status: 404 });
  };
  const client = new SiteClient({ origin: 'http://site', token: 't', fetchImpl, retries: 0 });
  const tasks = await client.getTranslateTasks({ kind: 'wenku', novelId: 'wk1' }, 'gpt');
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].volumeId, 'v1');
  assert.equal(tasks[0].glossaryUuid, 'g-current', '书级 glossaryId 当作当前术语表版本');
  assert.equal(tasks[0].toc[0].glossaryUuid, 'g-old');
  assert.equal(tasks[0].toc[1].glossaryUuid, undefined, '未译章保持「无键」= fresh');

  const p = new TranslationPipeline({ options: {} });
  const normal = p.planTargets(tasks[0].toc, { glossaryUuid: tasks[0].glossaryUuid, volumeId: 'v1', level: 'normal' });
  assert.deepEqual(normal.map((x) => x.chapterId), ['c2'], 'normal 档只翻没翻过的');
  assert.equal(normal[0].glossaryUuid, 'g-current', '目标带本次任务的当前术语表（进度落库用）');
  const expire = p.planTargets(tasks[0].toc, { glossaryUuid: tasks[0].glossaryUuid, volumeId: 'v1', level: 'expire' });
  assert.deepEqual(expire.map((x) => x.chapterId), ['c1', 'c2'], 'expire 档把用旧术语表翻过的也算上');
  const all = p.planTargets(tasks[0].toc, { glossaryUuid: tasks[0].glossaryUuid, volumeId: 'v1', level: 'all' });
  assert.deepEqual(all.map((x) => x.chapterId), ['c1', 'c2']);
  const v2 = p.planTargets(tasks[1].toc, { glossaryUuid: tasks[1].glossaryUuid, volumeId: 'v2', level: 'expire' });
  assert.deepEqual(v2.map((x) => x.chapterId), [], '术语表没变过的章不进 expire 档');
});

console.log('== Sakura 式分段 / 空行与 <图片> / 前文成对上下文 ==');
await t('segmentLinesByLength：按行字符累加（不含换行）、无行数上限、超长行独占一段', () => {
  const segs = T.segmentLinesByLength(['aa', 'bb', 'cc'], 4);
  assert.deepEqual(segs, [['aa', 'bb'], ['cc']]);
  const long = 'あ'.repeat(800);
  const one = T.segmentLinesByLength([long, '短'], 500);
  assert.deepEqual(one, [[long], ['短']]);
  const many = Array.from({ length: 40 }, () => 'x');
  assert.equal(T.segmentLinesByLength(many, 500).length, 1, '没有 30 行上限');
});
await t('segmentLinesByLength：工作区 20 行上限、文末截断、超长行仍独占', () => {
  const short = Array.from({ length: 21 }, () => 'x');
  assert.deepEqual(T.segmentLinesByLength(short, 1500, { maxLines: 20 }).map((s) => s.length), [20, 1]);
  const forty = Array.from({ length: 40 }, (_, i) => `line-${i}`);
  const segs = T.segmentLinesByLength(forty, 1500, { maxLines: 20 });
  assert.deepEqual(segs.map((s) => s.length), [20, 20]);
  assert.equal(segs[1][19], 'line-39');
  const long = 'あ'.repeat(2000);
  assert.deepEqual(T.segmentLinesByLength([long, 'a', 'b'], 1500, { maxLines: 20 }).map((s) => s.length), [1, 2]);
  assert.deepEqual(T.segmentLinesByLength(short, 1500, { maxLines: 0 }).map((s) => s.length), [21], '0 = 不限行数');
});
await t('GPT 分段器保持 1500 字 / 30 行不变', () => {
  const lines = Array.from({ length: 61 }, (_, i) => `l${i}`);
  assert.deepEqual(T.segmentLines(lines).map((s) => s.length), [30, 30, 1]);
});
await t('splitSakuraParagraphs/mergeSakuraParagraphs：空行与 <图片> 过滤、原位回填', () => {
  const src = ['一', '', '<图片>插图', '二', '   '];
  const { filled, map } = T.splitSakuraParagraphs(src);
  assert.deepEqual(filled, ['一', '二']);
  assert.deepEqual(map, [0, -1, -1, 1, -1]);
  assert.deepEqual(T.mergeSakuraParagraphs(src, ['甲', '乙']), ['甲', '', '<图片>插图', '乙', '   ']);
});
await t('truncateContextPairs：从最新往前、整段、按原文+译文总长、0=关闭', () => {
  const pairs = [
    { source: ['aa'], translation: ['甲甲'] },   // 6
    { source: ['bb'], translation: ['乙乙'] },   // 6
  ];
  assert.deepEqual(T.truncateContextPairs(pairs, 0), []);
  assert.equal(T.truncateContextPairs(pairs, 4).length, 1, '只装得下最新一段');
  assert.deepEqual(T.truncateContextPairs(pairs, 4)[0], pairs[1]);
  assert.equal(T.truncateContextPairs(pairs, 8).length, 2);
  assert.equal(T.truncateContextPairs(pairs, 3).length, 0, '最新一段超预算就停');
});
await t('truncateContextPairs：maxCount 段数封顶（预算变单段上限；0 = 旧纯预算语义）', () => {
  const pairs = [
    { source: ['aa'], translation: ['甲甲'] },   // 6
    { source: ['bb'], translation: ['乙乙'] },   // 6
    { source: ['cc'], translation: ['丙丙'] },   // 6
  ];
  const got = T.truncateContextPairs(pairs, 100, 2);
  assert.equal(got.length, 2, '最多两段');
  assert.deepEqual(got, [pairs[1], pairs[2]], '取最新的两段');
  assert.deepEqual(T.truncateContextPairs(pairs, 100, 1), [pairs[2]]);
  assert.equal(T.truncateContextPairs(pairs, 100, 0).length, 3, '0 = 不限段数');
  assert.equal(T.truncateContextPairs(pairs, 8, 2).length, 2, '段数模式用单段预算：两段 4+4 都装得下');
  assert.equal(T.truncateContextPairs(pairs, 3, 2).length, 0, '最新一段自身超单段预算即停');
});
await t('activeGlossaryPairs：只激活正文命中的条目（提示词与缓存键共用）', () => {
  const pairs = T.activeGlossaryPairs({ アリス: '爱丽丝', ボブ: '鲍勃' }, ['アリスが来た']);
  assert.deepEqual(pairs, [['アリス', '爱丽丝']]);
  assert.deepEqual(T.activeGlossaryPairs({ アリス: '爱丽丝' }, []), []);
});
await t('buildTranslateMessages：前文成对 user/assistant，位于当前 #编号 user 之前；行首 # 转全角', () => {
  const messages = T.buildTranslateMessages(['当前'], {}, {
    contextPairs: [{ source: ['#前文'], translation: ['#译文'] }],
  });
  assert.deepEqual(messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(messages[1].content, '＃前文');
  assert.equal(messages[2].content, '＃译文');
  assert.ok(messages[3].content.includes('#1:当前'));
  assert.ok(messages[3].content.includes('前文原文与译文对照'));
});
await t('contextPairs 为空时消息与旧实现逐字相同', () => {
  const a = T.buildTranslateMessages(['x'], { 甲: '乙' }, {});
  const b = T.buildTranslateMessages(['x'], { 甲: '乙' }, { contextPairs: [] });
  assert.deepEqual(a, b);
});

console.log('== 管线 sakura 模式（假客户端：上下文成对 / 每章重置 / 缓存重建） ==');
await t('逐段串行提交前段原文+译文；下一章首段不带上一章', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const crypto = await import('node:crypto');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { processorFromStore } = await import(pathToFileURL(path.join(here, 'processors.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-tr-sakura-'));
  const store = new Store(path.join(dir, 't.db'));
  const key = 'web:p/1';
  store.upsertBook({ key, kind: 'web', providerId: 'p', novelId: '1', title: 't', sourceLanguage: 'JA' });
  const calls = [];
  const uploads = [];
  const zhOf = { 一: '译一', 二: '译二', 三: '译三', 四: '译四' };
  const fakeClient = {
    async getNovel() { return { title: 't' }; },
    async getTranslateTasks() { return [{ glossaryUuid: 'g', toc: [{ chapterId: 'c1', glossaryUuid: undefined }, { chapterId: 'c2', glossaryUuid: undefined }] }]; },
    async getChapterTask(book, chapterId) {
      return { chapterId, glossary: {}, glossaryId: 'g', paragraphJp: chapterId === 'c1' ? ['一', '二'] : ['三', '四'] };
    },
    async uploadChapter(book, chapterId, payload) { uploads.push({ chapterId, paragraphsZh: payload.paragraphsZh }); },
  };
  const scheduler = {
    async call(messages) {
      calls.push(messages);
      const final = messages[messages.length - 1].content;
      const n = (final.match(/#\d+:/g) || []).length;
      const src = final.split('\n').filter((x) => /^#\d+:/.test(x)).map((x) => x.replace(/^#\d+:/, ''));
      return { ok: true, content: src.map((s, i) => '#' + (i + 1) + ':' + (zhOf[s] || ('译' + s))).join('\n') };
    },
    takeUsage() { return { requests: calls.length, promptTokens: 0, completionTokens: 0 }; },
  };
  const pipeline = new TranslationPipeline({
    store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } },
    options: { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, concurrency: 4 },
  });
  await pipeline.runBook(key, { options: { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, concurrency: 4 } });
  assert.equal(calls.length, 4, '每行一段，共 4 段');
  assert.equal(calls[0].length, 2, '本章首段无前文（system + user）');
  assert.deepEqual(calls[1].slice(1, 3).map((m) => [m.role, m.content]), [['user', '一'], ['assistant', '译一']]);
  assert.equal(calls[2].length, 2, '第二章首段不带上章上下文');
  assert.deepEqual(calls[3].slice(1, 3).map((m) => [m.role, m.content]), [['user', '三'], ['assistant', '译三']]);
  assert.equal(calls[1][calls[1].length - 1].content.includes('#1:二'), true);
  assert.deepEqual(uploads.map((u) => u.paragraphsZh), [['译一', '译二'], ['译三', '译四']]);

  // 缓存重建：清进度 + 删掉 c1 第二段的段缓存 → 只剩它发请求，且带由缓存第一段重建的成对上下文
  store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run(key);
  const version = processorFromStore(store, key, {}).version;
  const segKey = 'v2:' + crypto.createHash('sha1')
    .update(JSON.stringify(['二'])).update('|').update(version)
    .update('|pairs:' + JSON.stringify([{ s: ['一'], t: ['译一'] }]))
    .digest('hex');
  store.db.prepare('DELETE FROM segcache WHERE bookKey = ? AND segKey = ?').run(key, segKey);
  calls.length = 0;
  uploads.length = 0;
  await pipeline.runBook(key, { options: { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, concurrency: 4 } });
  assert.equal(calls.length, 1, '只有被删缓存的那一段发请求：' + calls.length);
  assert.deepEqual(calls[0].slice(1, 3).map((m) => [m.role, m.content]), [['user', '一'], ['assistant', '译一']], '前段译文来自缓存，上下文仍然重建');
  assert.deepEqual(uploads.map((u) => u.paragraphsZh), [['译一', '译二'], ['译三', '译四']]);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log('== 管线 sakura 上下文窗口：前 2 段 + 后 1 段 / 术语表进缓存键 ==');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const makeTr = async (key, paragraphs, extra = {}) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-tr-win-'));
  const store = new Store(path.join(dir, 't.db'));
  store.upsertBook({ key, kind: 'web', providerId: 'v', novelId: '1', title: 't', sourceLanguage: 'JA' });
  const calls = [];
  const uploads = [];
  const logs = [];
  let glossary = extra.glossary || {};
  let inflight = 0;
  let peak = 0;
  const fakeClient = {
    async getNovel() { return { title: 't' }; },
    async getTranslateTasks() {
      return [{ glossaryUuid: 'g', toc: (extra.chapters || [{ chapterId: 'c1' }]).map((c) => ({ ...c, glossaryUuid: undefined })) }];
    },
    async getChapterTask(book, chapterId) {
      const p = extra.byChapter ? extra.byChapter[chapterId] : paragraphs;
      if (extra.delayChapter) await tick(extra.delayChapter);
      return { chapterId, glossary: { ...glossary }, glossaryId: 'g', paragraphJp: p };
    },
    async uploadChapter(book, chapterId, payload) { uploads.push({ chapterId, paragraphsZh: payload.paragraphsZh }); },
  };
  const scheduler = {
    workers: extra.workers || [],
    async call(messages, opts) {
      calls.push({ messages, workerId: opts && opts.workerId });
      inflight += 1;
      peak = Math.max(peak, inflight);
      try {
        if (extra.delayCall) await tick(extra.delayCall);
        const src = sentLines(messages);
        if (extra.reply) return extra.reply(src);
        const render = extra.translate || ((s, i) => '译' + s);
        return { ok: true, content: src.map((s, i) => '#' + (i + 1) + ':' + render(s, i)).join('\n') };
      } finally { inflight -= 1; }
    },
    takeUsage() { return { requests: calls.length, promptTokens: 0, completionTokens: 0 }; },
  };
  const pipeline = new TranslationPipeline({ store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } } });
  const run = (options, runOpts = {}) => pipeline.runBook(key, {
    options,
    ...(extra.withLog === false ? runOpts : { onLog: (e) => logs.push(e), ...runOpts }),
  });
  return {
    store, pipeline, calls, uploads, logs, run,
    peak: () => peak,
    setGlossary(next) { glossary = next; },
    close() { store.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
};

await t('工作区 Responses 断流耗尽后任务失败，换端点跳过旧缓存，恢复后只上传完整译文', async () => {
  const { LlmScheduler } = await import('./scheduler.mjs');
  const { WorkspaceRunner } = await import('./workspace-runner.mjs');
  const { processorFromStore } = await import('./processors.mjs');
  const { createHash } = await import('node:crypto');
  const key = 'web:sse/1';
  const h = await makeTr(key, ['こんにちは']);
  const sent = [], task = 'web/sse/1?level=all';
  const workers = ['a', 'b'].map(id => ({ id, model: id, endpoint: 'http://localhost/' + id, profile: { id: 'openai-responses' } }));
  h.store.setConfig('workers', workers);
  h.pipeline.scheduler = new LlmScheduler({
    options: { workers, transportRetries: 1, cooldownSteps: [1], minRetryWaitMs: 1, maxCooldownMs: 1 },
    fetchImpl: async (_, init) => {
      sent.push(JSON.parse(init.body).model);
      return new Response(sent.length === 4
        ? 'data: {"type":"response.completed","response":{"output_text":"#1:他还没回来"}}\n\n'
        : 'data: {"type":"response.output_text.delta","delta":"#1:他还没"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const runner = new WorkspaceRunner({ store: h.store, pipeline: h.pipeline, log: { log() {}, error() {} } });
  const run = async workerId => {
    runner.setConfig({ laneUpdate: { index: 0, workerId } });
    assert.ok(runner.start(0).ok);
    await runner.lanes[0].loopPromise;
    return h.store.getWorkspaceJob(task);
  };
  const old = createHash('sha1').update(JSON.stringify(['こんにちは'])).update('|').update(processorFromStore(h.store, key, {}).version).digest('hex');
  try {
    h.store.putSeg(key, old, ['他还没']);
    runner.addTasks([task]);
    const failed = await run('a');
    assert.deepEqual([failed.state, failed.progress.error, failed.progress.finished], ['failed', 1, 0]);
    assert.deepEqual(sent, ['a', 'a']);
    assert.deepEqual([h.store.listRuns(1)[0].stats.failed, h.uploads.length, h.store.segCount(key), h.store.listProgress(key).filter(x => x.state === 'done').length], [1, 0, 1, 0]);
    assert.equal(h.store.isLockActive(key), false);
    runner.retry(task);
    assert.equal((await run('b')).state, 'done');
    assert.deepEqual(sent, ['a', 'a', 'b', 'b']);
    assert.deepEqual(h.uploads.map(u => u.paragraphsZh), [['他还没回来']]);
    assert.deepEqual(h.store.getSeg(key, 'v2:' + old), ['他还没回来']);
    assert.deepEqual(h.store.getSeg(key, old), ['他还没']);
    assert.deepEqual(h.store.translationCandidates(key).chapters.map(c => c.chapterKey), ['c1']);
    assert.equal(h.uploads.length, 1);
  } finally { h.close(); }
});

await t('工作区管线：截断和拒译按实际子段二分，跑完整章才缓存/上传', async () => {
  const full = ['甲', '乙', '丙', '丁'];
  for (const [mode, failed, expectedCalls, expectedLogs] of [
    ['truncated', false, [full, ['甲', '乙'], ['丙', '丁']], ['二分重试（截断）：4 行拆为 2 + 2 行']],
    ['refused', false, [full, ['甲', '乙'], ['丙', '丁'], ['丙'], ['丁']],
      ['二分重试（拒译）：4 行拆为 2 + 2 行', '二分重试（拒译）：2 行拆为 1 + 1 行']],
    ['refused', true, [full, ['甲', '乙'], ['丙', '丁'], ['丙']],
      ['二分重试（拒译）：4 行拆为 2 + 2 行', '二分重试（拒译）：2 行拆为 1 + 1 行']],
  ]) {
    const key = 'web:split/1';
    const h = await makeTr(key, ['甲', '※※※', '乙', '丙', '丁'], {
      delayCall: 1,
      reply: (lines) => {
        if (mode === 'truncated' && lines.length === 4) return { ok: true, truncated: true };
        if (mode === 'refused' && (lines.length === 4 || (lines[0] === '丙' && (lines.length > 1 || failed)))) {
          return { ok: true, finishReason: 'refusal' };
        }
        return { ok: true, content: lines.map((s, i) => `#${i + 1}:译${s}`).join('\n') };
      },
    });
    try {
      const { stats } = await h.run({ translatorId: 'gpt', level: 'all', segmentMode: 'sakura' });
      assert.deepEqual(h.calls.map((c) => sentLines(c.messages)), expectedCalls);
      assert.equal(h.peak(), 1, '子段不得并发派发');
      assert.equal(stats.requests, expectedCalls.length);
      assert.equal(stats.uploaded, failed ? 0 : 1);
      assert.equal(stats.failed, failed ? 1 : 0);
      assert.equal(h.store.segCount(key), failed ? 0 : 1);
      assert.deepEqual(h.uploads, failed ? [] : [{ chapterId: 'c1', paragraphsZh: ['译甲', '※※※', '译乙', '译丙', '译丁'] }]);
      assert.deepEqual(h.logs.filter((e) => e.scope === 'retry' && e.msg.includes('二分重试'))
        .map((e) => e.msg.slice(e.msg.indexOf('二分重试'))), expectedLogs);
      if (failed) assert.match(stats.failures[0].error, /模型拒绝翻译/);
    } finally { h.close(); }
  }
});

await t('前文最多 2 段、后文取下 1 段原文；段缓存键随上下文变化', async () => {
  const h = await makeTr('web:w/1', ['一', '二', '三', '四']);
  const base = { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, prevSegCount: 2, nextSegCount: 1, concurrency: 1 };
  await h.run(base);
  assert.equal(h.calls.length, 4, '四行四段');
  const final = (i) => h.calls[i].messages[h.calls[i].messages.length - 1].content;
  assert.equal(h.calls[0].messages.length, 2, '首段无前文');
  assert.ok(final(0).includes('【参考下文】') && final(0).includes('二'), '首段带下一段原文');
  assert.deepEqual(h.calls[1].messages.slice(1, 3).map((m) => [m.role, m.content]), [['user', '一'], ['assistant', '译一']]);
  assert.ok(final(1).includes('【参考下文】') && final(1).includes('三'), '第二段后文是第三段');
  assert.deepEqual(h.calls[2].messages.slice(1, 5).map((m) => [m.role, m.content]),
    [['user', '一'], ['assistant', '译一'], ['user', '二'], ['assistant', '译二']], '第三段带两段前文');
  assert.deepEqual(h.calls[3].messages.slice(1, 5).map((m) => [m.role, m.content]),
    [['user', '二'], ['assistant', '译二'], ['user', '三'], ['assistant', '译三']], '第四段取最新两段');
  assert.ok(!final(3).includes('【参考下文】'), '末段无后文');

  h.store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run('web:w/1');
  h.calls.length = 0;
  await h.run(base);
  assert.equal(h.calls.length, 0, '上下文不变 → 全部命中缓存');

  h.store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run('web:w/1');
  h.calls.length = 0;
  await h.run({ ...base, nextSegCount: 0 });
  assert.equal(h.calls.length, 3, '关掉后文 → 只有原本带后文的三段 miss');
  h.close();
});
await t('章节日志：可译行/可发请求段按预处理后文本计数（纯符号段不冒充请求段）', async () => {
  // 纯符号行（※※※）与纯链接行都投影成占位符 → translateSegment 0 请求；
  // 日志必须区分「段数」与「可发请求段数」，否则进度条/统计会高估请求量。
  const h = await makeTr('web:log/1', ['她哭了', '※※※', 'https://a.example/x', '他笑了'], {
    translate: () => '中文',
  });
  await h.run({ translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, prevSegCount: 0, nextSegCount: 0, concurrency: 1 });
  const chapterLog = h.logs.find((e) => e.scope === 'chapter' && /可发请求/.test(e.msg));
  assert.ok(chapterLog, '应有一条带计数的章节日志：' + JSON.stringify(h.logs.filter((e) => e.scope === 'chapter').map((e) => e.msg)));
  // 4 段里 2 段可发请求（正文），2 段免译（符号 + 纯链接）
  assert.match(chapterLog.msg, /（可发请求 2 \/ 免译 2）/, chapterLog.msg);
  assert.equal(h.calls.length, 2, '实际只发 2 个请求（与日志的可发请求段数一致）：' + h.calls.length);
  h.close();
});
await t('章节日志：CLI 不传 onLog 时跳过预投影，实际请求数不变', async () => {
  const h = await makeTr('web:log/2', ['她哭了', '※※※'], { translate: () => '中文', withLog: false });
  const r = await h.run({ translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, prevSegCount: 0, nextSegCount: 0, concurrency: 1 });
  assert.equal(r.stats.uploaded, 1, '无 onLog 的 run 正常完成：' + JSON.stringify(r.stats));
  assert.equal(h.logs.length, 0, '不传 onLog 时不产生结构化日志');
  assert.equal(h.calls.length, 1, '免译段仍 0 请求（只有 1 个正文请求）');
  h.close();
});
await t('单 job 单 lane：三章依次执行、峰值 1、固定端点 1；secondaryWorkerId 不再开第二条 lane', async () => {  const h = await makeTr('web:par/1', null, {
    chapters: [{ chapterId: 'c1' }, { chapterId: 'c2' }, { chapterId: 'c3' }],
    byChapter: { c1: ['c1-a', 'c1-b'], c2: ['c2-a', 'c2-b'], c3: ['c3-a', 'c3-b'] },
    delayChapter: 5, delayCall: 5,
    workers: [{ id: 'A' }, { id: 'B' }],
    translate: () => '中文',
  });
  h.store.setConfig('workers', [{ id: 'A' }, { id: 'B' }]);
  const opts = { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, prevSegCount: 2, nextSegCount: 0, concurrency: 1, workerId: 'A', secondaryWorkerId: 'B' };
  await h.run(opts);
  assert.equal(h.calls.length, 6, '三章 × 两段');
  assert.equal(h.peak(), 1, '单 job 内请求串行');
  const workers = new Set(h.calls.map((c) => c.workerId));
  assert.deepEqual([...workers], ['A'], '所有请求固定端点 1（跨 job 并行由 WorkspaceRunner 负责）');
  assert.equal(h.uploads.length, 3);
  assert.deepEqual(h.uploads.map((u) => u.chapterId).sort(), ['c1', 'c2', 'c3']);
  // 每章首段的请求不含前文对照；章内第二段带本章第一段
  for (const chapter of ['c1', 'c2', 'c3']) {
    const mine = h.calls.filter((c) => c.messages[0].content !== undefined && c.messages[c.messages.length - 1].content.includes('#' + 1 + ':' + chapter + '-a'));
    assert.equal(mine.length, 1, chapter + ' 首段请求唯一');
    assert.ok(!mine[0].messages[mine[0].messages.length - 1].content.includes('前文原文与译文对照'), chapter + ' 首段无前文');
    const second = h.calls.find((c) => c.messages[c.messages.length - 1].content.includes('#1:' + chapter + '-b'));
    assert.ok(second, chapter + ' 第二段有请求');
    assert.deepEqual(second.messages.slice(1, 3).map((m) => [m.role, m.content]),
      [['user', chapter + '-a'], ['assistant', '中文']], chapter + ' 章内前文来自本章');
  }
  h.close();
});
await t('术语表进段缓存键：命中词变化才重译，未命中段仍复用', async () => {
  const h = await makeTr('web:gl/1', ['アリスが来た', 'こんにちは'], { glossary: { 'アリス': '爱丽丝' }, translate: () => '中文' });
  const base = { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, prevSegLength: 100, prevSegCount: 2, nextSegCount: 0, concurrency: 1 };
  await h.run(base);
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls[0].messages[h.calls[0].messages.length - 1].content.includes('アリス => 爱丽丝'));

  h.store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run('web:gl/1');
  h.calls.length = 0;
  await h.run(base);
  assert.equal(h.calls.length, 0, '术语表不变 → 命中缓存');

  h.store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run('web:gl/1');
  h.calls.length = 0;
  h.setGlossary({ 'アリス': '艾丽丝' });
  await h.run(base);
  assert.equal(h.calls.length, 1, '只有命中术语的那一段 miss');
  assert.ok(h.calls[0].messages[h.calls[0].messages.length - 1].content.includes('アリス => 艾丽丝'));
  assert.ok(h.calls[0].messages[h.calls[0].messages.length - 1].content.includes('#1:アリスが来た'));
  h.close();
});

console.log('== 管线 sync 档：无爬虫钩子时仍让站点服务端抓源 ==');
await t('syncSource=true 且无 beforeChapter → getChapterTask(sync=true)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-tr-sync-'));
  const store = new Store(path.join(dir, 't.db'));
  const key = 'web:s/1';
  store.upsertBook({ key, kind: 'web', providerId: 's', novelId: '1', title: 't', sourceLanguage: 'JA' });
  const seen = [];
  const fakeClient = {
    async getNovel() { return { title: 't' }; },
    async getTranslateTasks() { return [{ glossaryUuid: 'g', toc: [{ chapterId: 'c1', glossaryUuid: undefined }] }]; },
    async getChapterTask(book, chapterId, translatorId, volumeId, opts) {
      seen.push(opts || {});
      return { chapterId, glossary: {}, glossaryId: 'g', paragraphJp: ['一'] };
    },
    async uploadChapter() { },
  };
  const scheduler = {
    async call(messages) {
      const final = messages[messages.length - 1].content;
      const src = final.split('\n').filter((x) => /^#\d+:/.test(x)).map((x) => x.replace(/^#\d+:/, ''));
      return { ok: true, content: src.map((s) => '#1:' + ('译' + s)).join('\n') };
    },
    takeUsage() { return { requests: 1, promptTokens: 0, completionTokens: 0 }; },
  };
  const pipeline = new TranslationPipeline({
    store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } },
    options: { translatorId: 'gpt', level: 'all' },
  });
  // 无 beforeChapter + syncSource → 仍要站点抓源
  await pipeline.runBook(key, { options: { translatorId: 'gpt', level: 'all', syncSource: true } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sync, true, 'sync 档回退站点服务端抓源');
  // 默认不带 sync
  seen.length = 0;
  store.db.prepare('DELETE FROM progress WHERE bookKey = ?').run(key);
  await pipeline.runBook(key, { options: { translatorId: 'gpt', level: 'all' } });
  assert.equal(seen[0].sync, false, '普通档不触发抓源');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log('== 书锁：唯一 holder / 冲突文案 / 心跳 / 管线释放 ==');
await t('acquireBookLock：每次唯一 holder；同书不同角色互斥；冲突文案带 holder 与清理入口', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-lock-'));
  const store = new Store(path.join(dir, 'lock.db'));
  const key = 'web:lock/book';
  const a = L.acquireBookLock({ store, bookKey: key, role: 'translate' });
  assert.match(a.holder, new RegExp(`^daemon:${process.pid}:translate:[0-9a-f-]{36}$`));
  let err = null;
  try { L.acquireBookLock({ store, bookKey: key, role: 'glossary' }); } catch (e) { err = e; }
  assert.ok(err, '第二个角色必须被拒绝');
  assert.equal(err.code, 'lock-conflict');
  assert.ok(err.message.includes(key), err.message);
  assert.ok(err.message.includes(a.holder), err.message);
  assert.ok(err.message.includes('进程仍存活'), err.message);
  assert.ok(err.message.includes('运行锁'), err.message);
  assert.equal(store.getLock(key).holder, a.holder, '冲突失败不覆盖原 holder');
  a.release();
  a.release();
  assert.equal(store.getLock(key), null, 'release 幂等');
  const b = L.acquireBookLock({ store, bookKey: key, role: 'check' });
  assert.notEqual(b.holder, a.holder, '每次 holder 唯一');
  assert.equal(L.lockPid(b.holder), process.pid);
  b.release();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
await t('心跳：短 interval 续租；锁被删后触发 onLost 并自停', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-lock-hb-'));
  const store = new Store(path.join(dir, 'hb.db'));
  const key = 'web:lock/hb';
  const holder = L.makeLockHolder('translate');
  assert.equal(store.acquireLock(key, holder), true);
  const at0 = store.getLock(key).at;
  let lost = 0;
  const stop = L.startLockHeartbeat({ store, bookKey: key, holder, intervalMs: 20, onLost: () => { lost += 1; } });
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(store.getLock(key).at >= at0, '心跳刷新 at');
  store.deleteLock(key);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(lost >= 1, '锁丢失触发 onLost');
  stop();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
await t('TranslationPipeline：锁冲突时不开跑；runBook 异常也会释放锁', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-lock-pipe-'));
  const store = new Store(path.join(dir, 'pipe.db'));
  const key = 'web:lock/pipe';
  const quiet = { log() { }, error() { } };
  const pipeline = new TranslationPipeline({
    store,
    makeClient: () => ({}),
    scheduler: { workers: [], takeUsage() { return { requests: 0, promptTokens: 0, completionTokens: 0 }; } },
    log: quiet,
    options: { translatorId: 'gpt', level: 'all' },
  });
  const held = L.acquireBookLock({ store, bookKey: key, role: 'glossary' });
  await assert.rejects(pipeline.runBook(key), /锁被占用/);
  held.release();
  await assert.rejects(pipeline.runBook(key), /book 不存在/);
  assert.equal(store.getLock(key), null, '异常路径也释放锁');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

await t('结构化详细日志：重试原因+detail / 章节跳过原因 / 术语命中与单段耗时', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-log-detail-'));
  const store = new Store(path.join(dir, 'd.db'));
  const key = 'web:log/detail';
  store.upsertBook({ key, kind: 'web', providerId: 'v', novelId: '1', title: 'detail-test', sourceLanguage: 'JA' });
  store.setConfig('workers', [{ id: 'w-test' }]);
  store.setProgress(key, 'c_ckpt', { glossaryUuid: 'g', state: 'done' });
  const logs = [];
  let segCalls = 0;
  const fakeClient = {
    async getNovel() { return { title: 'detail-test' }; },
    async getTranslateTasks() {
      return [{
        glossaryUuid: 'g',
        toc: [
          { chapterId: 'c_ckpt', titleJp: '断点章' },
          { chapterId: 'c_done', titleJp: '站点已译章' },
          { chapterId: 'c_empty', titleJp: '空章' },
          { chapterId: 'c_run', titleJp: '正文含术语章' },
          { chapterId: 'c_nc', titleJp: '非中文重试章' },
        ],
      }];
    },
    async getChapterTask(book, cid) {
      if (cid === 'c_done') return { chapterId: cid, glossary: {}, glossaryId: 'g', oldGlossaryId: 'g', oldParagraphZh: ['旧译'], paragraphJp: ['原文'] };
      if (cid === 'c_empty') return { chapterId: cid, glossary: {}, glossaryId: 'g', paragraphJp: [] };
      if (cid === 'c_nc') return { chapterId: cid, glossary: {}, glossaryId: 'g', paragraphJp: ['テスト'] };
      return { chapterId: cid, glossary: { 'アルテ': '阿尔特' }, glossaryId: 'g', paragraphJp: ['アルテが笑った', '彼女も笑った'] };
    },
    async uploadChapter() {},
  };
  const scheduler = {
    workers: [{ id: 'w-test' }],
    async call(messages) {
      segCalls += 1;
      const body = messages[messages.length - 1].content;
      if (body.includes('テスト')) {
        if (segCalls === 4) return { ok: true, content: '#1:English only output' };
        return { ok: true, content: '#1:测试译文' };
      }
      if (segCalls === 1) return { ok: true, content: 'Unnumbered response.' };
      if (segCalls === 2) return { ok: true, content: '#1:阿尔特笑了' };
      return { ok: true, content: '#1:她也笑了' };
    },
    takeUsage() { return { requests: segCalls, promptTokens: 0, completionTokens: 0 }; },
  };
  const pipeline = new TranslationPipeline({ store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } } });
  const r = await pipeline.runBook(key, {
    options: { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1000, workerId: 'w-test' },
    onLog: (e) => logs.push(e),
  });
  assert.equal(r.stats.uploaded, 2, JSON.stringify(r.stats));
  const retryLogs = logs.filter((e) => e.scope === 'retry');
  assert.equal(retryLogs.length, 3, JSON.stringify(retryLogs));
  assert.ok(retryLogs[0].msg.includes('未按 #编号 输出') && (retryLogs[0].detail || '').includes('Unnumbered response.'), JSON.stringify(retryLogs[0]));
  assert.ok(retryLogs[1].msg.includes('缺少 1/2 行'), JSON.stringify(retryLogs[1]));
  assert.ok(retryLogs[2].msg.includes('输出非中文') && (retryLogs[2].detail || '').includes('English only output'), JSON.stringify(retryLogs[2]));
  const chapMsgs = logs.filter((e) => e.scope === 'chapter').map((e) => e.msg);
  assert.ok(chapMsgs.some((m) => m.includes('跳过') && m.includes('断点已完成')), JSON.stringify(chapMsgs));
  assert.ok(chapMsgs.some((m) => m.includes('跳过') && m.includes('站点已有当前术语表译文')), JSON.stringify(chapMsgs));
  assert.ok(chapMsgs.some((m) => m.includes('跳过') && m.includes('空章')), JSON.stringify(chapMsgs));
  const segStart = logs.find((e) => e.scope === 'segment' && (e.detail || '').includes('アルテ => 阿尔特'));
  assert.ok(segStart && segStart.segmentIndex === 1 && segStart.detail.includes('端点：w-test'), JSON.stringify(segStart));
  const segDone = logs.find((e) => e.scope === 'segment' && e.msg.includes('完成') && e.chapter === '正文含术语章');
  assert.ok(segDone && typeof segDone.ms === 'number' && segDone.msg.includes('重试 2 次'), JSON.stringify(segDone));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

await t('chapter_preview 实时草稿：逐段写入并于 uploaded/paused 保留终态', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-preview-draft-'));
  const store = new Store(path.join(dir, 'p.db'));
  const key = 'web:prev/1';
  store.upsertBook({ key, kind: 'web', providerId: 'v', novelId: '1', title: 'preview-draft', sourceLanguage: 'JA' });
  store.setConfig('workers', [{ id: 'w-test' }]);
  const ac = new AbortController();
  let callN = 0;
  let uploads = 0;
  const fakeClient = {
    async getNovel() { return { title: 'preview-draft' }; },
    async getTranslateTasks() {
      return [{
        glossaryUuid: 'g',
        toc: [{ chapterId: 'c1', titleJp: '第一章' }, { chapterId: 'c2', titleJp: '第二章' }],
      }];
    },
    async getChapterTask(book, cid) {
      return { chapterId: cid, glossary: {}, glossaryId: 'g', paragraphJp: [`${cid}第一行`, `${cid}第二行`, `${cid}第三行`] };
    },
    async uploadChapter() { uploads += 1; },
  };
  const scheduler = {
    workers: [{ id: 'w-test' }],
    async call() {
      callN += 1;
      // c2 的第 3 段请求中暂停；即使有迟到的结果，也不应纳入草稿。
      if (callN === 6) ac.abort();
      return { ok: true, content: `#1:译文${callN}` };
    },
    takeUsage() { return { requests: callN, promptTokens: 1, completionTokens: 1 }; },
  };
  const pipeline = new TranslationPipeline({ store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } } });
  const r = await pipeline.runBook(key, {
    signal: ac.signal,
    options: { translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1, workerId: 'w-test' },
  });
  assert.equal(callN, 6);
  assert.equal(uploads, 1, '仅上传完 c1，c2 在第 2 段完成后暂停未上传');
  assert.ok(r.stats);
  const p1 = store.getChapterPreview(key, 'c1');
  assert.equal(p1.state, 'uploaded');
  assert.equal(p1.segmentsDone, 3);
  assert.equal(p1.segments.length, 3);
  assert.equal(p1.segments[0].zh[0], '译文1');
  const p2 = store.getChapterPreview(key, 'c2');
  assert.equal(p2.state, 'paused');
  assert.equal(p2.segmentsTotal, 3);
  assert.equal(p2.segmentsDone, 2);
  assert.equal(p2.segments.length, 2);
  assert.equal(p2.segments[1].zh[0], '译文5');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

await t('dryRunChapter：只翻前 N 段且零上传/零落盘/零书锁', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { Store } = await import(pathToFileURL(path.join(here, 'store.mjs')).href);
  const { TranslationPipeline } = await import(pathToFileURL(path.join(here, 'translate-pipeline.mjs')).href);
  const L = await import(pathToFileURL(path.join(here, 'book-lock.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-dryrun-'));
  const store = new Store(path.join(dir, 'dry.db'));
  const key = 'web:dry/1';
  store.upsertBook({ key, kind: 'web', providerId: 'v', novelId: '1', title: 'dry-test', sourceLanguage: 'JA' });
  store.setConfig('workers', [{ id: 'w-test' }]);
  // 故意让外部持有该书锁，验证 dryRunChapter 不拿书锁也能运行
  const held = L.acquireBookLock({ store, bookKey: key, role: 'translate' });
  let uploadCalls = 0;
  let llmCalls = 0;
  const fakeClient = {
    async getChapterTask() {
      return {
        chapterId: 'c1', glossary: { 'アリス': '爱丽丝' }, glossaryId: 'g',
        paragraphJp: ['アリス1', '', 'アリス2', 'アリス3', 'アリス4'],
        oldParagraphZh: ['旧1', '', '旧2', '旧3', '旧4'],
      };
    },
    async uploadChapter() { uploadCalls += 1; },
  };
  const scheduler = {
    workers: [{ id: 'w-test' }],
    async call() {
      llmCalls += 1;
      return { ok: true, content: `#1:试译${llmCalls}`, usage: { promptTokens: 5, completionTokens: 3 } };
    },
    takeUsage() { return { requests: llmCalls, promptTokens: llmCalls * 5, completionTokens: llmCalls * 3 }; },
  };
  const pipeline = new TranslationPipeline({ store, makeClient: () => fakeClient, scheduler, log: { log() { }, error() { } } });
  const res = await pipeline.dryRunChapter(key, {
    chapterId: 'c1', segmentMode: 'sakura', segLength: 1, maxSegments: 2, workerId: 'w-test',
  });
  assert.equal(uploadCalls, 0, '严禁调用 uploadChapter');
  assert.equal(llmCalls, 2, '4 个可译段只翻前 2 段');
  assert.equal(res.totalSegments, 4);
  assert.equal(res.testedSegments, 2);
  assert.equal(res.segments[1].lines[0].lineNo, 3, '跳过空行精确映射 1-based 原文行号');
  assert.equal(res.segments[1].lines[0].oldZh, '旧2');
  assert.equal(res.segments[1].lines[0].dryZh, '试译2');
  const tail = await pipeline.dryRunChapter(key, { chapterId: 'c1', segLength: 1, startSegment: 4, maxSegments: 2, workerId: 'w-test' });
  assert.deepEqual(tail.segments.map(s => [s.index, s.lines[0].oldZh]), [[4, '旧4']]);
  assert.equal(store.listProgress(key).length, 0, '不写 progress');
  assert.equal(store.segCount(key), 0, '不写 segcache');
  assert.equal(store.listChapterPreviews(key).length, 0, '不写 chapter_preview');
  held.release();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

await t('首章失败后内存超限，未完成章零上传并释放书锁', async () => {
  const key = 'web:mem/2';
  const h = await makeTr(key, ['甲'], { chapters: [{ chapterId: 'a' }, { chapterId: 'b' }], reply: () => ({ ok: false, retryExhausted: true }) });
  h.pipeline.memoryOk = () => !h.calls.length;
  try {
    const { stats } = await h.run({ level: 'all' });
    assert.deepEqual([stats.failed, stats.stopped, stats.complete, stats.chaptersDone, h.uploads.length, h.store.isLockActive(key)], [1, 'memory', false, 1, 0, false]);
    assert.equal(h.store.listRuns(1)[0].state, 'failed');
  } finally { h.close(); }
});
await t('内存超限提前停止：stats 明确 stopped/complete/aborted，未处理任何章不谎报完成', async () => {
  const h = await makeTr('web:mem/1', null, {
    chapters: [{ chapterId: 'c1' }, { chapterId: 'c2' }],
    byChapter: { c1: ['甲'], c2: ['乙'] },
    translate: () => '中文',
  });
  const { stats } = await h.run({
    translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1,
    prevSegLength: 100, prevSegCount: 0, nextSegCount: 0, concurrency: 1,
    rssLimitMB: 0.000001,
  });
  assert.equal(stats.stopped, 'memory');
  assert.equal(stats.complete, false);
  assert.equal(stats.aborted, false);
  assert.equal(stats.chaptersDone, 0);
  assert.equal(stats.targets, 2);
  assert.equal(stats.uploaded, 0);
  assert.equal(h.uploads.length, 0, '提前停止时不上传任何章');
  const run = h.store.listRuns(1)[0];
  assert.equal(run.state, 'failed', '内存提前停止的运行记录标 failed 而非 done');
  assert.equal(run.stats.stopped, 'memory');
  h.close();
});

await t('maxChapters 上限：未处理完标 stopped=max-chapters/complete=false；恰好处理完最后一章算 complete', async () => {
  const h = await makeTr('web:max/1', null, {
    chapters: [{ chapterId: 'c1' }, { chapterId: 'c2' }],
    byChapter: { c1: ['甲'], c2: ['乙'] },
    translate: () => '中文',
  });
  const half = await h.run({
    translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1,
    prevSegLength: 100, prevSegCount: 0, nextSegCount: 0, concurrency: 1, maxChapters: 1,
  });
  assert.equal(half.stats.uploaded, 1);
  assert.equal(half.stats.complete, false);
  assert.equal(half.stats.stopped, 'max-chapters');
  assert.equal(half.stats.chaptersDone, 1);
  h.close();

  const one = await makeTr('web:max/2', ['甲'], { translate: () => '中文' });
  const full = await one.run({
    translatorId: 'gpt', level: 'all', segmentMode: 'sakura', segLength: 1,
    prevSegLength: 100, prevSegCount: 0, nextSegCount: 0, concurrency: 1, maxChapters: 1,
  });
  assert.equal(full.stats.uploaded, 1);
  assert.equal(full.stats.complete, true);
  assert.equal(full.stats.stopped, '');
  one.close();
});

console.log(`\n通过 ${pass}，失败 ${fail}`);
if (fail > 0) process.exit(1);
