// 「加入 Daemon 队列 / 排队GPT 队列目标」e2e（对 stub：端口 7343）
// 跑法：
//   1) 起 stub：node tools/.run-daemon-stub.mjs
//   2) node tools/.run-suite.mjs tools/.e2e-daemon-queue-add.js "http://127.0.0.1:8790/novel/mock-src?run=<ts>"
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const toastTexts = [];
const mo = new MutationObserver((muts) => {
  muts.forEach((m) => m.addedNodes.forEach((n) => {
    if (n.nodeType !== 1) return;
    if (n.classList && n.classList.contains('ntr-notification-message')) toastTexts.push(n.textContent);
  }));
});
mo.observe(document.body, { childList: true, subtree: true });

const STUB = 'http://127.0.0.1:7343';
const setSetting = (mod, name, value) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; return s; };
const settingValue = (mod, name) => ((mod.settings.find((x) => x.name === name) || {}).value);
const stubReset = (opts) => fetch(STUB + '/reset', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(opts || {}),
});
const stubLast = () => fetch(STUB + '/last').then((r) => r.json());

try {
  const box = window._NTRToolBox;
  const modules = (box && box.configuration && box.configuration.modules) || [];
  const addMod = modules.find((m) => m.name === '加入 Daemon 队列');
  const qMod = modules.find((m) => m.name === '排队GPT v2');
  const daemonMod = modules.find((m) => m.name === 'Daemon 连接');
  check('模块「加入 Daemon 队列」已注册（任务串/说明/档位/置顶）', !!addMod &&
    ['任务串（留空=当前页）', '说明', '档位', '置顶'].every((n) => addMod.settings.some((s) => s.name === n)),
    addMod && addMod.settings.map((s) => s.name));
  check('排队GPT v2 有「队列目标」设置，默认站点', !!qMod && settingValue(qMod, '队列目标') === '站点', qMod && settingValue(qMod, '队列目标'));

  const origAddr = daemonMod ? settingValue(daemonMod, 'Daemon 地址') : '';
  const origTasks = addMod ? settingValue(addMod, '任务串（留空=当前页）') : '';
  const origDesc = addMod ? settingValue(addMod, '说明') : '';
  const origLevel = addMod ? settingValue(addMod, '档位') : '';
  const origWebLimit = addMod ? settingValue(addMod, '单次撷取web数量(可破限)') : 20;
  const origR18 = addMod ? settingValue(addMod, 'R18(需登入)') : true;
  const origTop = addMod ? settingValue(addMod, '置顶') : false;
  const origTarget = qMod ? settingValue(qMod, '队列目标') : '';
  const origGpt = localStorage.getItem('workspace-gpt');
  const origTitle = document.title;
  const origPath = location.pathname + location.search + location.hash;
  const origFetch = window.fetch;
  if (daemonMod) setSetting(daemonMod, 'Daemon 地址', STUB);
  check('Daemon 地址设置可写到 stub', daemonMod && settingValue(daemonMod, 'Daemon 地址') === STUB);

  // 1) 手动多行：task | 说明；无竖线用通用说明；不可执行行计入跳过；重复行去重
  await stubReset();
  setSetting(addMod, '任务串（留空=当前页）', [
    'web/mock/e2e-native-1?level=all | 手动一',
    'local/not-runnable',
    'web/mock/e2e-native-1?level=all | 重复',
    'web/mock/e2e-native-2?level=expire',
  ].join('\n'));
  setSetting(addMod, '说明', '通用说明');
  setSetting(addMod, '档位', '常规');
  setSetting(addMod, '置顶', true);
  await addMod.run(addMod);
  await sleep(300);
  let last = await stubLast();
  check('手动多行只发一次 add 请求（source=userscript）', last.__addCount === 1 && last.__lastAdd.body.action === 'add' && last.__lastAdd.body.source === 'userscript', last.__lastAdd);
  check('手动多行：新增 2 / 跳过 1（local 不可执行）', last.__lastAdd.result.added === 2 && last.__lastAdd.result.unsupported.length === 1,
    last.__lastAdd.result);
  const sent1 = (last.__lastAdd.body.tasks || []).find((x) => x.task === 'web/mock/e2e-native-1?level=all');
  const sent2 = (last.__lastAdd.body.tasks || []).find((x) => x.task === 'web/mock/e2e-native-2?level=expire');
  check('任务行支持 task | 说明；无竖线用通用说明', sent1 && sent1.description === '手动一' && sent2 && sent2.description === '通用说明', { sent1, sent2 });
  check('置顶参数透传', last.__lastAdd.body.top === true, last.__lastAdd.body.top);
  check('成功提示带新增/已存在/跳过计数', toastTexts.some((t) => /已加入 Daemon 队列：新增 2 个，已存在 0 个，跳过 1 个/.test(t)), toastTexts);

  // 2) 再跑同一批：stub 记住已入队 → existing 计数
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  check('重复添加返回 existing，不重复新增', last.__lastAdd.result.added === 0 && last.__lastAdd.result.existing === 2, last.__lastAdd.result);

  // 3) 留空 = 当前页 /novel/mock-src → 整本 web 任务；档位映射
  await stubReset();
  setSetting(addMod, '任务串（留空=当前页）', '');
  setSetting(addMod, '说明', '当前页说明');
  setSetting(addMod, '档位', '重翻');
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  const pageTask = (last.__lastAdd.body.tasks || [])[0] || {};
  check('当前页 /novel/... 自动生成整本任务', /^web\/mock-src\?level=all&forceMetadata=false&startIndex=0&endIndex=65536$/.test(pageTask.task), pageTask);
  check('当前页任务带说明', pageTask.description === '当前页说明', pageTask.description);

  // 4) 排队GPT v2 目标 Daemon：不写 workspace-gpt，只 POST /workspace/control
  await stubReset();
  localStorage.removeItem('workspace-gpt');
  const stats = document.createElement('span');
  stats.className = 'n-text';
  stats.textContent = '总计 10 / 百度 0 / 有道 0 / GPT 0 / Sakura 0';
  document.body.appendChild(stats);
  document.title = 'e2e novel';
  setSetting(qMod, '队列目标', 'Daemon');
  setSetting(qMod, '模式', '常规');
  await qMod.run(qMod);
  await sleep(300);
  last = await stubLast();
  check('队列目标 Daemon：站内 workspace-gpt 完全没写', localStorage.getItem('workspace-gpt') === null, localStorage.getItem('workspace-gpt'));
  check('队列目标 Daemon：任务直接进 daemon 队列', last.__addCount === 1 && last.__lastAdd.body.source === 'userscript' && (last.__lastAdd.body.tasks || []).length >= 1,
    last.__lastAdd);
  const qTask = (last.__lastAdd.body.tasks || [])[0] || {};
  check('排队GPT Daemon 任务串来自当前页且含档位', /^web\/mock-src\?level=normal/.test(qTask.task), qTask);
  check('排队GPT Daemon 成功提示出现', toastTexts.some((t) => /已加入 Daemon 队列：新增/.test(t)), toastTexts);

  // 5) 目标站点：旧行为不变（写 workspace-gpt，不发 daemon add）
  await stubReset();
  localStorage.removeItem('workspace-gpt');
  setSetting(qMod, '队列目标', '站点');
  await qMod.run(qMod);
  await sleep(500);
  const siteWs = JSON.parse(localStorage.getItem('workspace-gpt') || '{}');
  check('队列目标 站点：仍写 workspace-gpt.jobs', Array.isArray(siteWs.jobs) && siteWs.jobs.length >= 1, siteWs.jobs && siteWs.jobs.map((j) => j.task));
  last = await stubLast();
  check('队列目标 站点：不发 /workspace/control add', last.__addCount === 0, last.__addCount);

  // 6) 解析边界：CRLF / 空行 / 多竖线 / 无空格竖线 / 重复行
  await stubReset();
  toastTexts.length = 0;
  setSetting(addMod, '任务串（留空=当前页）', [
    '  ',
    'web/mock/parse-1?level=all | 说明一 | 尾巴',
    '',
    'web/mock/parse-2?level=all|无空格',
    'web/mock/parse-3?level=all',
    'web/mock/parse-1?level=all | 重复说明',
    '  ',
  ].join('\r\n'));
  setSetting(addMod, '说明', '通用');
  setSetting(addMod, '档位', '常规');
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  const parseTasks = last.__lastAdd.body.tasks || [];
  const p1 = parseTasks.find((x) => x.task === 'web/mock/parse-1?level=all');
  const p2 = parseTasks.find((x) => x.task === 'web/mock/parse-2?level=all|无空格');
  const p3 = parseTasks.find((x) => x.task === 'web/mock/parse-3?level=all');
  check('解析：CRLF/空行/首尾空白正常，重复行交 daemon 去重', parseTasks.length === 4 && last.__nativeTasks.length === 3 && p1 && p2 && p3,
    { sent: parseTasks.map((x) => x.task), queued: last.__nativeTasks });
  check('解析：多个竖线只拆第一个，说明保留后续内容', p1 && p1.description === '说明一 | 尾巴', p1);
  check('解析：无空格竖线不拆（按原任务串发送）', p2 && p2.description === '通用', p2);
  check('解析：重复行首次说明生效', p1 && p1.description !== '重复说明', p1);

  // 7) 纯空白 textarea = 当前页；说明为空时回落到 document.title
  await stubReset();
  history.replaceState({}, '', '/novel/mock/provider/real-id');
  setSetting(addMod, '任务串（留空=当前页）', '   \r\n  ');
  setSetting(addMod, '说明', '');
  document.title = '当前页标题';
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  const realPage = (last.__lastAdd.body.tasks || [])[0] || {};
  check('纯空白输入按当前页处理', /^web\/mock\/provider\/real-id\?level=normal/.test(realPage.task), realPage.task);
  check('说明为空时回落到 document.title', realPage.description === '当前页标题', realPage.description);

  // 8) 文库详情：留空拉卷目录；排队GPT 目标 Daemon 同样拉卷且不写站点
  await stubReset();
  history.replaceState({}, '', '/wenku/mock-src');
  setSetting(addMod, '任务串（留空=当前页）', '');
  setSetting(addMod, '说明', '文库说明');
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  const wenkuTask = (last.__lastAdd.body.tasks || [])[0] || {};
  check('文库详情当前页：按卷目录生成 wenku 任务', /^wenku\/mock-src\/v1\?level=normal/.test(wenkuTask.task), wenkuTask.task);
  check('文库任务使用通用说明', wenkuTask.description === '文库说明', wenkuTask.description);

  await stubReset();
  localStorage.removeItem('workspace-gpt');
  setSetting(qMod, '队列目标', 'Daemon');
  setSetting(qMod, '模式', '常规');
  await qMod.run(qMod);
  await sleep(400);
  last = await stubLast();
  check('排队GPT 文库详情目标 Daemon：只发 daemon add', last.__addCount === 1 && /^wenku\/mock-src\/v1\?/.test(((last.__lastAdd.body.tasks || [])[0] || {}).task || ''),
    last.__lastAdd);
  check('排队GPT 文库详情目标 Daemon：不写 workspace-gpt', localStorage.getItem('workspace-gpt') === null, localStorage.getItem('workspace-gpt'));

  // 9) 文库列表页：多个 /wenku/{id} 链接逐个拉卷
  await stubReset();
  history.replaceState({}, '', '/wenku');
  const lisA = document.createElement('a'); lisA.href = '/wenku/mock-src'; lisA.textContent = 'A';
  const lisB = document.createElement('a'); lisB.href = '/wenku/mock-boost'; lisB.textContent = 'B';
  document.body.appendChild(lisA); document.body.appendChild(lisB);
  setSetting(addMod, '任务串（留空=当前页）', '');
  setSetting(addMod, '说明', '');
  await addMod.run(addMod);
  await sleep(600);
  last = await stubLast();
  const listTasks = (last.__lastAdd.body.tasks || []).map((x) => x.task);
  check('文库列表页：每个链接都生成卷任务', listTasks.some((t) => /^wenku\/mock-src\/v1\?/.test(t)) && listTasks.some((t) => /^wenku\/mock-boost\/vb1\?/.test(t)), listTasks);
  lisA.remove(); lisB.remove();

  // 9b) 网络小说搜索/列表页 /novel：抓当前页条目，常规模式跳过已翻完与无章节，重翻模式保留已翻完
  {
    const fetchedNovelUrls = [];
    let novelMode = 'list'; // 'list' | 'paged' | 'error'
    let novelItems = [
      { providerId: 'syosetu', novelId: 'n111', titleJp: 'A本', total: 20, gpt: 4 },
      { providerId: 'kakuyomu', novelId: 'k222', titleZh: 'B本', total: 12, gpt: 12 },
      { providerId: 'novelup', novelId: 'u333', titleJp: 'C本', total: 0, gpt: 0 },
    ];
    window.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('/api/novel?')) {
        fetchedNovelUrls.push(u);
        if (novelMode === 'error') {
          return new Response('boom', { status: 500 });
        }
        if (novelMode === 'paged') {
          const q = new URL(u, location.origin).searchParams;
          const page = Number(q.get('page')) || 0;
          const size = Number(q.get('pageSize')) || 20;
          const items = [];
          for (let i = 0; i < size; i += 1) {
            const n = page * size + i;
            items.push({ providerId: 'mock', novelId: 'p' + n, titleJp: 'P' + n, total: 10, gpt: 0 });
          }
          return new Response(JSON.stringify({ items }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ items: novelItems }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, opts);
    };
    try {
      await stubReset();
      toastTexts.length = 0;
      history.replaceState({}, '', '/novel');
      setSetting(addMod, '任务串（留空=当前页）', '');
      setSetting(addMod, '说明', '');
      setSetting(addMod, '档位', '常规');
      setSetting(addMod, '单次撷取web数量(可破限)', 20);
      setSetting(addMod, 'R18(需登入)', true);
      setSetting(addMod, '置顶', false);
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      const sentNormal = last.__lastAdd ? (last.__lastAdd.body.tasks || []) : [];
      check('网络小说列表页：调用 /api/novel?page=0&pageSize=20', fetchedNovelUrls.some((u) => /\/api\/novel\?page=0&pageSize=20\b/.test(u)), fetchedNovelUrls);
      check('网络小说列表页（常规）：跳过已翻完与无章节，只送未翻完整本任务', last.__addCount === 1 && sentNormal.length === 1 &&
        sentNormal[0].task === 'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=0&endIndex=65536' &&
        !sentNormal[0].task.includes('useBrowserCrawler') && sentNormal[0].description === 'A本',
        { addCount: last.__addCount, sentNormal });
      check('网络小说列表页（常规）：成功提示附带跳过统计', toastTexts.some((t) => /已加入 Daemon 队列：新增 1 个，已存在 0 个/.test(t) &&
        /常规模式已翻完跳过 1 本/.test(t) && /无章节跳过 1 本/.test(t)), toastTexts);

      await stubReset();
      setSetting(addMod, '说明', '列表统一说明');
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      const sentDesc = last.__lastAdd ? (last.__lastAdd.body.tasks || []) : [];
      check('网络小说列表页：填写「说明」时覆盖书名', sentDesc.length === 1 && sentDesc[0].description === '列表统一说明', sentDesc);

      await stubReset();
      setSetting(addMod, '说明', '');
      setSetting(addMod, '档位', '重翻');
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      const sentAll = last.__lastAdd ? (last.__lastAdd.body.tasks || []) : [];
      check('网络小说列表页（重翻）：包含已翻完小说且仍跳过无章节', sentAll.length === 2 &&
        sentAll[0].task === 'web/syosetu/n111?level=all&forceMetadata=false&startIndex=0&endIndex=65536' &&
        sentAll[1].task === 'web/kakuyomu/k222?level=all&forceMetadata=false&startIndex=0&endIndex=65536' &&
        sentAll[1].description === 'B本',
        sentAll);

      await stubReset();
      fetchedNovelUrls.length = 0;
      history.replaceState({}, '', '/novel?page=2&query=foo');
      setSetting(addMod, '档位', '常规');
      await addMod.run(addMod);
      await sleep(300);
      check('网络小说列表页：带 ?page=2&query=foo 时正确对齐分页与搜索词', fetchedNovelUrls.some((u) => /\/api\/novel\?page=1&pageSize=20&query=foo\b/.test(u)), fetchedNovelUrls);

      // 破限跨页切片：page=2 + webLimit=35 → 跨 API page=0/1 拉取并从 p20 切到 p54
      await stubReset();
      fetchedNovelUrls.length = 0;
      novelMode = 'paged';
      history.replaceState({}, '', '/novel?page=2');
      setSetting(addMod, '单次撷取web数量(可破限)', 35);
      setSetting(addMod, '档位', '常规');
      await addMod.run(addMod);
      await sleep(350);
      last = await stubLast();
      const sentPaged = last.__lastAdd ? (last.__lastAdd.body.tasks || []) : [];
      check('网络小说列表页（破限 35 条 + page=2）：跨页切片对齐 p20..p54', last.__addCount === 1 && sentPaged.length === 35 &&
        sentPaged[0].task === 'web/mock/p20?level=normal&forceMetadata=false&startIndex=0&endIndex=65536' &&
        sentPaged[34].task === 'web/mock/p54?level=normal&forceMetadata=false&startIndex=0&endIndex=65536',
        { addCount: last.__addCount, len: sentPaged.length, first: sentPaged[0], last: sentPaged[34], urls: fetchedNovelUrls });

      // 过期档 + selected= 筛选参数透传
      await stubReset();
      fetchedNovelUrls.length = 0;
      novelMode = 'list';
      history.replaceState({}, '', '/novel?selected=3&selected=1&selected=2&selected=1&selected=2');
      setSetting(addMod, '单次撷取web数量(可破限)', 20);
      setSetting(addMod, '档位', '过期');
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      const sentExpire = last.__lastAdd ? (last.__lastAdd.body.tasks || []) : [];
      check('网络小说列表页（过期档 + selected 筛选）：筛选参数透传且保留已翻完、跳过无章节',
        fetchedNovelUrls.some((u) => u.includes('provider=kakuyomu%2Csyosetu') && u.includes('&type=1&level=2&translate=1&sort=2')) &&
        sentExpire.length === 2 &&
        sentExpire[0].task === 'web/syosetu/n111?level=expire&forceMetadata=false&startIndex=0&endIndex=65536' &&
        sentExpire[1].task === 'web/kakuyomu/k222?level=expire&forceMetadata=false&startIndex=0&endIndex=65536',
        { fetchedNovelUrls, sentExpire });

      // 搜索接口 HTTP 500 失败
      await stubReset();
      toastTexts.length = 0;
      novelMode = 'error';
      history.replaceState({}, '', '/novel');
      setSetting(addMod, '档位', '常规');
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      check('网络小说列表页（接口 500）：报错提示且不落入空任务串提示、不发 add', last.__addCount === 0 &&
        toastTexts.some((t) => /获取网络小说搜索结果失败/.test(t)) &&
        !toastTexts.some((t) => /已加入 Daemon 队列|请填任务串/.test(t)),
        { addCount: last.__addCount, toastTexts });

      // 搜索返回空列表 items: []
      await stubReset();
      toastTexts.length = 0;
      novelMode = 'list';
      novelItems = [];
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      check('网络小说列表页（空结果 items:[]）：明确提示无任务且不发 add', last.__addCount === 0 &&
        toastTexts.some((t) => /当前页没有可加入的任务/.test(t)) &&
        !toastTexts.some((t) => /已加入 Daemon 队列/.test(t)),
        { addCount: last.__addCount, toastTexts });

      await stubReset();
      toastTexts.length = 0;
      history.replaceState({}, '', '/novel');
      novelItems = [{ providerId: 'kakuyomu', novelId: 'k222', titleZh: 'B本', total: 12, gpt: 12 }];
      setSetting(addMod, '档位', '常规');
      await addMod.run(addMod);
      await sleep(300);
      last = await stubLast();
      check('网络小说列表页（全已翻完）：给出提示且不发送 add', last.__addCount === 0 &&
        toastTexts.some((t) => /当前页没有需要加入 Daemon 的任务/.test(t)) &&
        !toastTexts.some((t) => /已加入 Daemon 队列/.test(t)),
        { addCount: last.__addCount, toastTexts });
    } finally {
      window.fetch = origFetch;
      setSetting(addMod, '说明', '');
      setSetting(addMod, '档位', '常规');
      setSetting(addMod, '单次撷取web数量(可破限)', 20);
    }
  }

  // 10) 排队GPT 详情页无统计：Daemon 目标按整本全区间入队
  await stubReset();
  history.replaceState({}, '', '/novel/mock/provider/no-stats');
  document.querySelectorAll('span.n-text').forEach((el) => {
    if (/总计 \d+/.test(el.textContent)) el.remove();
  });
  document.title = '无统计小说';
  setSetting(qMod, '队列目标', 'Daemon');
  await qMod.run(qMod);
  await sleep(300);
  last = await stubLast();
  const noStats = (last.__lastAdd.body.tasks || [])[0] || {};
  check('排队GPT 无统计时 Daemon 按整本区间入队', /^web\/mock\/provider\/no-stats\?level=normal&forceMetadata=false&startIndex=0&endIndex=65536$/.test(noStats.task), noStats.task);
  check('排队GPT 无统计时说明用标题', noStats.description === '无统计小说', noStats.description);

  // 10b) 统计 span 两种格式：站点 2026-05 起没有「百度」段（上游 d5f259b2），两种格式解析必须等价
  const runQWithStats = async (statsText) => {
    await stubReset();
    history.replaceState({}, '', '/novel/mock/provider/fmt-new');
    document.querySelectorAll('span.n-text').forEach((el) => { if (/总计 \d+/.test(el.textContent)) el.remove(); });
    const sp = document.createElement('span');
    sp.className = 'n-text';
    sp.textContent = statsText;
    document.body.appendChild(sp);
    document.title = '统计格式小说';
    setSetting(qMod, '队列目标', 'Daemon');
    setSetting(qMod, '模式', '常规');
    await qMod.run(qMod);
    await sleep(300);
    const l = await stubLast();
    const tasks = (l.__lastAdd.body.tasks || []).map((x) => x.task);
    return { first: tasks[0] || '', all: tasks.join(';'), count: tasks.length };
  };
  const tBaidu = await runQWithStats('总计 10 / 百度 0 / 有道 0 / GPT 0 / Sakura 0');
  const tNoBaidu = await runQWithStats('总计 10 / 有道 0 / GPT 0 / Sakura 0');
  const tNoBaidu25 = await runQWithStats('总计 25 / 有道 0 / GPT 0 / Sakura 0');
  check('统计格式：无「百度」段与有「百度」段解析等价', tBaidu.all === tNoBaidu.all && /^web\/mock\/provider\/fmt-new\?level=normal/.test(tNoBaidu.first), { baidu: tBaidu.all, noBaidu: tNoBaidu.all });
  check('统计格式：统计值确实参与分段（total 变化 → 分块变化，不是整本回落）', tNoBaidu.all !== tNoBaidu25.all && !/endIndex=65536/.test(tNoBaidu.all), { noBaidu: tNoBaidu.all, noBaidu25: tNoBaidu25.all });

  // 11) 不可执行：部分跳过有 warning；全部跳过 400 且没有假成功
  await stubReset();
  toastTexts.length = 0;
  setSetting(addMod, '任务串（留空=当前页）', [
    'local/a', 'personal/b', 'personal2/c', 'web/mock/ok?level=all',
  ].join('\n'));
  setSetting(addMod, '说明', '');
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  check('部分不可执行：新增 1 / 跳过 3', last.__lastAdd.result.added === 1 && last.__lastAdd.result.unsupported.length === 3,
    last.__lastAdd.result);
  check('跳过 warning 展示前三条原因', toastTexts.some((t) => /Daemon 跳过/.test(t) && /local\/a/.test(t) && /personal\/b/.test(t) && /personal2\/c/.test(t)), toastTexts);

  await stubReset();
  toastTexts.length = 0;
  setSetting(addMod, '任务串（留空=当前页）', 'local/only\npersonal/only');
  await addMod.run(addMod);
  await sleep(300);
  last = await stubLast();
  check('全部不可执行：返回错误提示', toastTexts.some((t) => /加入 Daemon 队列失败/.test(t) && /没有可执行任务/.test(t)), toastTexts);
  check('全部不可执行：不出现成功提示、队列不变', !toastTexts.some((t) => /已加入 Daemon 队列/.test(t)) && last.__nativeTasks.length === 0, last.__nativeTasks);

  // 12) 网络/协议失败：500 / 200 非法 JSON / ok:false 都不能当成功
  const expectFailure = async (behavior, label, pattern) => {
    await stubReset({ addBehavior: behavior });
    toastTexts.length = 0;
    setSetting(addMod, '任务串（留空=当前页）', 'web/mock/error?level=all');
    await addMod.run(addMod);
    await sleep(300);
    check(label, toastTexts.some((t) => /加入 Daemon 队列失败/.test(t) && pattern.test(t)) &&
      !toastTexts.some((t) => /已加入 Daemon 队列/.test(t)), toastTexts);
  };
  await expectFailure({ status: 500, body: { ok: false, error: 'stub-500' } }, 'HTTP 500：显示错误', /stub-500/);
  await expectFailure({ raw: '<html>not json</html>', status: 200 }, '200 非法 JSON：显示解析错误', /无法解析/);
  await expectFailure({ okFalse: true, error: 'stub-ok-false' }, '200 ok:false：显示错误', /stub-ok-false/);

  // 13) 分批：501 条两次请求；top 倒序提交但最终队列顺序与输入一致
  const batch = Array.from({ length: 501 }, (_, i) => `web/mock/chunk-${i}?level=all`);
  await stubReset();
  toastTexts.length = 0;
  setSetting(addMod, '任务串（留空=当前页）', batch.join('\n'));
  setSetting(addMod, '说明', '');
  setSetting(addMod, '置顶', false);
  await addMod.run(addMod);
  await sleep(500);
  last = await stubLast();
  check('501 条分两批提交（500 + 1）', last.__addAttempts === 2 && last.__addBodies[0].body.tasks.length === 500 && last.__addBodies[1].body.tasks.length === 1,
    last.__addBodies.map((x) => x.body.tasks.length));
  check('分批结果计数汇总', toastTexts.some((t) => /新增 501 个/.test(t)) && last.__nativeTasks.length === 501, toastTexts);
  check('top=false：最终顺序与输入一致', last.__nativeTasks[0] === batch[0] && last.__nativeTasks[500] === batch[500], last.__nativeTasks.slice(0, 2).concat(last.__nativeTasks.slice(-2)));

  await stubReset();
  toastTexts.length = 0;
  setSetting(addMod, '置顶', true);
  await addMod.run(addMod);
  await sleep(500);
  last = await stubLast();
  check('top=true：首批是最后 1 条（倒序分批）', last.__addBodies[0].body.tasks.length === 1 && last.__addBodies[1].body.tasks.length === 500,
    last.__addBodies.map((x) => x.body.tasks.length));
  check('top=true：最终队列顺序仍与输入一致', last.__nativeTasks.length === 501 && last.__nativeTasks[0] === batch[0] && last.__nativeTasks[500] === batch[500],
    last.__nativeTasks.slice(0, 2).concat(last.__nativeTasks.slice(-2)));

  // 14) Daemon 地址容忍尾部斜杠
  await stubReset();
  setSetting(daemonMod, 'Daemon 地址', STUB + '/');
  setSetting(addMod, '任务串（留空=当前页）', 'web/mock/slash?level=all');
  setSetting(addMod, '置顶', false);
  await addMod.run(addMod);
  await sleep(300);
  check('Daemon 地址尾部斜杠被归一化', (await stubLast()).__lastAdd.result.added === 1, (await stubLast()).__lastAdd);

  // 恢复页面路径 / 地址，离线用例依赖原来的 mock 页
  history.replaceState({}, '', '/novel/mock-src');
  setSetting(daemonMod, 'Daemon 地址', STUB);
  setSetting(addMod, '档位', '常规');

  // 15) 离线：明确提示 daemon 不可达
  await stubReset();
  toastTexts.length = 0;
  setSetting(daemonMod, 'Daemon 地址', 'http://127.0.0.1:7999');
  setSetting(addMod, '任务串（留空=当前页）', 'web/mock/e2e-offline?level=all');
  setSetting(addMod, '档位', '常规');
  await addMod.run(addMod);
  await sleep(500);
  check('离线时提示 daemon 不可达（不再静默失败）', toastTexts.some((t) => /加入 Daemon 队列失败/.test(t) && /daemon 不可达/.test(t)), toastTexts);
  check('离线时没有发出 add', (await stubLast()).__addCount === 0);
  out.notes.push('cleanup: Daemon 地址、任务串/说明/档位/置顶、队列目标、workspace-gpt、title 与临时统计 span 已还原');
} catch (e) {
  out.errors.push(String((e && e.stack) || e));
} finally {
  // 还原
  try {
    const addMod = (window._NTRToolBox.configuration.modules || []).find((m) => m.name === '加入 Daemon 队列');
    const qMod = (window._NTRToolBox.configuration.modules || []).find((m) => m.name === '排队GPT v2');
    const daemonMod = (window._NTRToolBox.configuration.modules || []).find((m) => m.name === 'Daemon 连接');
    window.fetch = origFetch;
    if (addMod) {
      setSetting(addMod, '任务串（留空=当前页）', origTasks);
      setSetting(addMod, '说明', origDesc);
      setSetting(addMod, '档位', origLevel);
      setSetting(addMod, '单次撷取web数量(可破限)', origWebLimit);
      setSetting(addMod, 'R18(需登入)', origR18);
      setSetting(addMod, '置顶', origTop);
    }
    if (qMod) setSetting(qMod, '队列目标', origTarget);
    if (daemonMod) setSetting(daemonMod, 'Daemon 地址', origAddr);
    if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
    document.title = origTitle;
    history.replaceState({}, '', origPath);
    document.querySelectorAll('span.n-text').forEach((el) => {
      if (/总计 \d+/.test(el.textContent)) el.remove();
    });
  } catch (e) { out.notes.push('cleanup error: ' + e.message); }
  mo.disconnect();
}
return JSON.stringify(out, null, 1);
