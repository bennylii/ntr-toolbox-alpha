// 油猴 Phase 6 辅助函数检查：TaskUtils.wenkuIds 去重 / mapLimit 限流保序 / novelBookPath 源站截断
// 跑法：node tools/.run-suite.mjs tools/.e2e-userscript-p6.js "http://127.0.0.1:8788/wenku/mock-src"
const out = { checks: [], errors: [] };
const check = (label, ok, extra) => out.checks.push({ ok: !!ok, label, extra });
try {
  const TU = window._NTRGlossaryDev.TaskUtils;
  check('TaskUtils 已暴露', !!TU);
  // wenkuIds 去重 + 去子路径/查询串
  const box = document.createElement('div');
  box.innerHTML = '<a href="/wenku/abc">1</a><a href="/wenku/abc">2</a><a href="/wenku/abc/vol1?x=1">3</a><a href="/wenku/def?q=1">4</a>';
  document.body.appendChild(box);
  const ids = TU.wenkuIds();
  box.remove();
  check('wenkuIds 去重并剥参', JSON.stringify(ids) === JSON.stringify(['abc', 'def']), ids);
  // mapLimit：限流 + 保序
  let cur = 0, peak = 0;
  const res = await TU.mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (n) => {
    cur += 1; peak = Math.max(peak, cur);
    await new Promise((r) => setTimeout(r, 20 + (9 - n) * 3));
    cur -= 1;
    return n * 2;
  });
  check('mapLimit 并发上限 3', peak === 3, peak);
  check('mapLimit 保序', JSON.stringify(res) === JSON.stringify([2, 4, 6, 8, 10, 12, 14, 16, 18]), res);
  check('mapLimit 空数组', (await TU.mapLimit([], 4, async () => 1)).length === 0);
  // novelBookPath
  check('已知源站阅读页截到两段', TU.novelBookPath('/novel/syosetu/n123/456') === '/syosetu/n123', TU.novelBookPath('/novel/syosetu/n123/456'));
  check('详情页原样', TU.novelBookPath('/novel/kakuyomu/999') === '/kakuyomu/999');
  check('未知源站不截断', TU.novelBookPath('/novel/mock/provider/real-id') === '/mock/provider/real-id');
  check('列表页为空', TU.novelBookPath('/novel') === '');

  // 术语合并审核：单行勾选实时刷新底部预估与表头半选态（不重建表格）
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const UI = window._NTRGlossaryDev.GlossaryUI;
  UI.open({
    title: 'Phase 6 勾选联动用例',
    target: { kind: 'web', providerId: 'mock', novelId: 'p6-sel' },
    entries: [
      { src: 'アリス', dst: '爱丽丝', type: '女性人名', count: 5 },
      { src: 'ボブ', dst: '鲍勃', type: '男性人名', count: 4 },
    ],
    existing: {},
    mode: 'merge',
    onWrite: async () => { },
  });
  await sleep(200);
  const ov = document.getElementById('ntr-glossary-overlay');
  try {
    const warn = ov && ov.querySelector('.ntr-g-warn');
    const headCb = ov && ov.querySelector('thead input[type=checkbox]');
    const rowsBefore = ov ? Array.from(ov.querySelectorAll('tbody tr')) : [];
    const firstRow = rowsBefore[0];
    const firstCb = firstRow && firstRow.querySelector('input[type=checkbox]');
    check('审核弹窗打开且初始预估为 2 条', !!warn && /写入预估：2 条/.test(warn.textContent), warn && warn.textContent);
    check('初始表头全选、非半选', !!headCb && headCb.checked === true && headCb.indeterminate === false);
    if (firstCb) {
      firstCb.checked = false;
      firstCb.dispatchEvent(new Event('change', { bubbles: true }));
    }
    check('取消单行勾选后预估立即变为 1 条', !!warn && /写入预估：1 条/.test(warn.textContent), warn && warn.textContent);
    check('取消单行勾选后表头进入半选态', !!headCb && headCb.indeterminate === true && headCb.checked === false);
    check('单行勾选不重建 tbody 行节点', ov && ov.querySelector('tbody tr') === firstRow);
  } finally {
    const closeBtn = ov && Array.from(ov.querySelectorAll('.ntr-g-btn')).find((b) => b.textContent === '关闭');
    if (closeBtn) closeBtn.click();
    else if (ov) ov.remove();
  }

  // 术语队列面板：任务无变化时 1.5s 轮询不重建 tbody 行节点（防止点击按钮丢失）
  const Q = window._NTRGlossaryDev.GlossaryQueue;
  const clearQ = async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('ntr-glossary', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const names = ['jobs', 'chunks'].filter((n) => db.objectStoreNames.contains(n));
    const tx = db.transaction(names, 'readwrite');
    names.forEach((n) => tx.objectStore(n).clear());
    await new Promise((res) => { tx.oncomplete = res; tx.onerror = res; });
    db.close();
  };
  try {
    Q.stop();
    await clearQ();
    await Q.put({
      id: 'p6-stable-row',
      title: '稳定行测试书',
      target: { kind: 'web', providerId: 'mock', novelId: 'p6-q' },
      state: 'review',
      resultCount: 1,
      entries: [{ src: 'a', dst: 'b', count: 1 }],
      options: {},
      createdAt: Date.now(),
    });
    await Q.openPanel();
    await sleep(300);
    const qOv = document.getElementById('ntr-queue-overlay');
    const trBefore = qOv && qOv.querySelector('tbody tr');
    check('队列面板渲染出稳定行', !!trBefore && /稳定行测试书/.test(trBefore.textContent));
    // 等过一轮 1.5s 定时刷新
    await sleep(1750);
    const trAfter = qOv && qOv.querySelector('tbody tr');
    check('1.5s 轮询后行节点引用未重建（防丢点击）', !!trBefore && trAfter === trBefore);
  } finally {
    Q.stop();
    const qOv = document.getElementById('ntr-queue-overlay');
    if (qOv) qOv.remove();
    await clearQ();
  }
} catch (e) { out.errors.push(String((e && e.stack) || e)); }
return JSON.stringify(out, null, 1);
