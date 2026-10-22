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
const stubReset = () => fetch(STUB + '/reset', { method: 'POST' });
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
  const origTop = addMod ? settingValue(addMod, '置顶') : false;
  const origTarget = qMod ? settingValue(qMod, '队列目标') : '';
  const origGpt = localStorage.getItem('workspace-gpt');
  const origTitle = document.title;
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

  // 6) 离线：明确提示 daemon 不可达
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
    if (addMod) {
      setSetting(addMod, '任务串（留空=当前页）', origTasks);
      setSetting(addMod, '说明', origDesc);
      setSetting(addMod, '档位', origLevel);
      setSetting(addMod, '置顶', origTop);
    }
    if (qMod) setSetting(qMod, '队列目标', origTarget);
    if (daemonMod) setSetting(daemonMod, 'Daemon 地址', origAddr);
    if (origGpt === null) localStorage.removeItem('workspace-gpt'); else localStorage.setItem('workspace-gpt', origGpt);
    document.title = origTitle;
    document.querySelectorAll('span.n-text').forEach((el) => {
      if (el.textContent === '总计 10 / 百度 0 / 有道 0 / GPT 0 / Sakura 0') el.remove();
    });
  } catch (e) { out.notes.push('cleanup error: ' + e.message); }
  mo.disconnect();
}
return JSON.stringify(out, null, 1);
