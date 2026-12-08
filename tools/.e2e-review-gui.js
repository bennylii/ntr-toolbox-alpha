// tools/.e2e-review-gui.js —— 控制台「审校」页（#tab-review）GUI 端到端测试（对真实 daemon /ui#review）
// 前置：node daemon/index.mjs serve --port 7371 --db daemon/.rv-gui-test.db（空库即可；不需要 mock-llm 或站点）
// 跑法：CDP_PORT=9334 node tools/cdp.mjs open http://127.0.0.1:7371/ui#review && CDP_PORT=9334 node tools/cdp.mjs evalf tools/.e2e-review-gui.js
return (async () => {
  const out = { checks: [], notes: [], errors: [] };
  const check = (label, cond, extra) => out.checks.push({ ok: !!cond, label, extra });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const waitFor = async (fn, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        const v = await fn();
        if (v) return v;
      } catch (e) {
        out.errors.push(String((e && e.message) || e));
      }
      await sleep(100);
    }
    return null;
  };

  const TEST_BOOK = 'web:syosetu/e2e-rv-book1';
  const TEST_BOOK_URL = 'https://n.novelia.cc/novel/syosetu/e2e-rv-book1';
  const FILTER_KEY = 'ntr-daemon-review-filter';
  const origFilter = localStorage.getItem(FILTER_KEY);
  const realFetch = window.fetch.bind(window);
  let iframe = null;
  let bookRegistered = false;

  try {
    // 1) 若当前页本身就是 /ui#review，立即检查首屏激活与不锁滚动
    const contentEl = document.querySelector('.main > .content');
    if (location.hash === '#review') {
      const cs = contentEl ? getComputedStyle(contentEl) : null;
      check(
        '/ui#review 启动直接激活审校页',
        !!$('tab-review') && $('tab-review').classList.contains('active'),
        $('tab-review') && $('tab-review').className,
      );
      check(
        '/ui#review 启动不锁页面滚动（.main > .content 无 agent-active 且 overflow != hidden）',
        !!contentEl && !contentEl.classList.contains('agent-active') && cs && cs.overflow !== 'hidden' && cs.overflowY !== 'hidden',
        cs && { className: contentEl.className, overflow: cs.overflow, overflowY: cs.overflowY },
      );
    }

    // 2) 冷启动 /ui#review 竞态验证：预置 localStorage 筛选 + 登记本地测试书，用同源 iframe 从头加载 /ui#review
    const addBookRes = await realFetch('/books', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', url: TEST_BOOK_URL }),
    }).then((r) => r.json()).catch(() => null);
    bookRegistered = !!(addBookRes && addBookRes.ok);

    localStorage.setItem(FILTER_KEY, JSON.stringify({ book: TEST_BOOK, state: 'pending', source: '' }));

    iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;left:-9999px;top:0;width:1280px;height:800px;border:0;';
    const loaded = new Promise((resolve) => {
      iframe.addEventListener('load', resolve, { once: true });
    });
    iframe.src = '/ui?e2e=' + Date.now() + '#review';
    document.body.appendChild(iframe);
    await loaded;

    const idoc = iframe.contentDocument;
    const iwin = iframe.contentWindow;
    const iframeReady = await waitFor(() => {
      const tab = idoc.getElementById('tab-review');
      const sel = idoc.getElementById('rv-book');
      return tab && tab.classList.contains('active') && sel && sel.value === TEST_BOOK ? true : null;
    }, 6000);
    const icontent = idoc.querySelector('.main > .content');
    const ics = icontent ? iwin.getComputedStyle(icontent) : null;
    check(
      '冷启动 /ui#review 激活审校页且不锁滚动',
      !!(idoc.getElementById('tab-review') && idoc.getElementById('tab-review').classList.contains('active')
        && icontent && !icontent.classList.contains('agent-active')
        && ics && ics.overflow !== 'hidden' && ics.overflowY !== 'hidden'),
      ics && { active: idoc.getElementById('tab-review')?.classList.contains('active'), className: icontent?.className, overflow: ics.overflow, overflowY: ics.overflowY },
    );

    // 等待异步 /status 与初始 rvRefresh 完全落地，再验证 #rv-book 与 localStorage 未被竞态冲掉
    await sleep(600);
    const savedFilterAfterLoad = (() => {
      try { return JSON.parse(localStorage.getItem(FILTER_KEY) || '{}'); } catch { return {}; }
    })();
    check(
      '冷启动 /ui#review 在 /status 完成前后均保留 #rv-book 筛选值',
      !!iframeReady && idoc.getElementById('rv-book').value === TEST_BOOK && savedFilterAfterLoad.book === TEST_BOOK,
      { selectValue: idoc.getElementById('rv-book')?.value, localStorage: savedFilterAfterLoad },
    );

    iframe.remove();
    iframe = null;

    // 3) 在主页面安装可控的审校内存测试桩（仅拦截 /reviews* 与 /status，其它请求直通真实 daemon）
    const now = Date.now();
    const ROWS = [
      {
        id: 1, bookKey: TEST_BOOK, chapterId: 'ch1', volumeId: '', translator: 'gpt', lineNo: 2,
        oldText: '旧译第2行：爱丽丝在读旧魔导书。',
        newText: '新译第2行：爱丽丝在读魔导书。',
        source: 'agent', state: 'pending', error: '', createdAt: now - 60000,
      },
      {
        id: 2, bookKey: TEST_BOOK, chapterId: 'ch1', volumeId: '', translator: 'gpt', lineNo: 3,
        oldText: '旧译第3行：罗丝来了。',
        newText: '新译第3行：罗丝也来到了这里。',
        source: 'check', state: 'pending', error: '', createdAt: now - 50000,
      },
      {
        id: 3, bookKey: TEST_BOOK, chapterId: 'ch2', volumeId: '', translator: 'gpt', lineNo: 1,
        oldText: '旧译第二章第1行',
        newText: '新译第二章第1行',
        source: 'agent', state: 'pending', error: '', createdAt: now - 40000,
      },
      {
        id: 4, bookKey: TEST_BOOK, chapterId: 'ch1', volumeId: '', translator: 'gpt', lineNo: 4,
        oldText: '旧译第4行',
        newText: '已驳回译文第4行',
        source: 'agent', state: 'rejected', error: '', createdAt: now - 30000,
      },
      {
        id: 5, bookKey: TEST_BOOK, chapterId: 'ch1', volumeId: '', translator: 'gpt', lineNo: 1,
        oldText: '旧译第1行',
        newText: '已应用译文第1行',
        source: 'manual', state: 'applied', error: '', createdAt: now - 20000,
      },
    ];
    const glossaryMismatchIds = new Set([3]);
    const ctxDelays = { 1: 500, 2: 10 };
    const reqLog = { listCount: 0, edits: [], decides: [], applies: [], contexts: [] };

    const summarize = (bookKey) => {
      const sum = { pending: 0, applied: 0, rejected: 0, stale: 0, failed: 0, superseded: 0 };
      for (const r of ROWS) {
        if (bookKey && r.bookKey !== bookKey) continue;
        sum[r.state] = (sum[r.state] || 0) + 1;
      }
      return sum;
    };
    const jsonResp = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

    window.fetch = async (input, init = {}) => {
      const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
      const url = new URL(rawUrl, location.origin);
      const method = String((init && init.method) || 'GET').toUpperCase();

      if (method === 'GET' && url.pathname === '/status') {
        const sum = summarize('');
        return jsonResp({
          ok: true,
          version: 'e2e',
          books: [{ key: TEST_BOOK, kind: 'web', title: '审校测试书1', progress: 3, reviews: { pending: sum.pending } }],
          reviewSummary: sum,
          runs: [],
          metrics: [],
          queue: [],
          llm: { workers: 0, inFlightNow: 0, maxInFlight: 1 },
          llmAgent: null,
          usage: { requests: 0, promptTokens: 0, completionTokens: 0 },
        });
      }

      if (method === 'GET' && url.pathname === '/reviews') {
        reqLog.listCount += 1;
        const book = url.searchParams.get('book') || '';
        const state = url.searchParams.get('state') || 'pending';
        const source = url.searchParams.get('source') || '';
        const q = (url.searchParams.get('q') || '').trim();
        const filtered = ROWS.filter((r) => {
          if (book && r.bookKey !== book) return false;
          if (state && state !== 'all' && r.state !== state) return false;
          if (source && r.source !== source) return false;
          if (q && ![r.oldText, r.newText, r.chapterId, r.bookKey].some((s) => String(s).includes(q))) return false;
          return true;
        });
        return jsonResp({
          ok: true,
          rows: filtered.map((r) => ({ ...r })),
          summary: summarize(book),
          total: filtered.length,
          hasMore: false,
        });
      }

      if (method === 'GET' && url.pathname === '/reviews/context') {
        const id = Number(url.searchParams.get('id') || 0);
        reqLog.contexts.push(id);
        const delay = ctxDelays[id] || 0;
        if (delay > 0) await sleep(delay);
        const row = ROWS.find((r) => r.id === id);
        if (!row) return jsonResp({ ok: false, error: '审校项不存在' }, 400);
        const ctxRows = [
          { n: 1, jp: '原文第1行：序幕。', zh: '译文第1行：序幕。', current: row.lineNo === 1 },
          { n: 2, jp: '原文第2行：アリスが魔導書を読む。', zh: row.lineNo === 2 ? row.oldText : '旧译第2行', current: row.lineNo === 2 },
          { n: 3, jp: '原文第3行：ローズも来た。', zh: row.lineNo === 3 ? row.oldText : '旧译第3行', current: row.lineNo === 3 },
          { n: 4, jp: '原文第4行：結び。', zh: row.lineNo === 4 ? row.oldText : '旧译第4行', current: row.lineNo === 4 },
        ];
        return jsonResp({
          ok: true,
          book: row.bookKey,
          chapterId: row.chapterId,
          volumeId: '',
          translator: row.translator,
          line: row.lineNo,
          from: 1,
          to: 4,
          total: 4,
          rows: ctxRows,
        });
      }

      if (method === 'POST' && url.pathname === '/reviews/edit') {
        const body = JSON.parse((init && init.body) || '{}');
        reqLog.edits.push(body);
        const row = ROWS.find((r) => r.id === Number(body.id));
        if (!row || row.state !== 'pending') return jsonResp({ ok: false, error: '只有待审项可以编辑' }, 400);
        row.newText = String(body.text == null ? '' : body.text);
        return jsonResp({ ok: true, id: row.id });
      }

      if (method === 'POST' && url.pathname === '/reviews/decide') {
        const body = JSON.parse((init && init.body) || '{}');
        reqLog.decides.push(body);
        const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
        let changed = 0;
        for (const r of ROWS) {
          if (!ids.includes(r.id)) continue;
          if (body.decision === 'reject' && r.state === 'pending') { r.state = 'rejected'; changed += 1; }
          if (body.decision === 'reopen' && (r.state === 'rejected' || r.state === 'failed')) { r.state = 'pending'; r.error = ''; changed += 1; }
        }
        return jsonResp({ ok: true, changed });
      }

      if (method === 'POST' && url.pathname === '/reviews/apply') {
        const body = JSON.parse((init && init.body) || '{}');
        reqLog.applies.push(body);
        const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
        const force = body.force === true;
        const byChap = new Map();
        for (const r of ROWS) {
          if (!ids.includes(r.id) || r.state !== 'pending') continue;
          const k = r.bookKey + '\u0000' + r.chapterId;
          if (!byChap.has(k)) byChap.set(k, []);
          byChap.get(k).push(r);
        }
        const results = [];
        for (const group of byChap.values()) {
          const gIds = group.map((r) => r.id);
          const hasMismatch = !force && group.some((r) => glossaryMismatchIds.has(r.id));
          if (hasMismatch) {
            results.push({
              bookKey: group[0].bookKey,
              chapterId: group[0].chapterId,
              ids: gIds,
              applied: 0,
              stale: 0,
              failed: 0,
              code: 'glossary_mismatch',
              error: '整章旧译的术语表与当前不一致；强制应用会把整章旧译标记为当前术语表产出。',
            });
          } else {
            for (const r of group) r.state = 'applied';
            results.push({
              bookKey: group[0].bookKey,
              chapterId: group[0].chapterId,
              ids: gIds,
              applied: group.length,
              stale: 0,
              failed: 0,
              verifyMismatch: [],
            });
          }
        }
        return jsonResp({ ok: true, results });
      }

      return realFetch(input, init);
    };

    // 切到审校页并确保列表加载出 3 条 pending 测试行
    const reviewNav = document.querySelector('#side-nav button[data-tab="review"]');
    check('侧栏有「审校」入口', !!reviewNav);
    if (reviewNav) reviewNav.click();
    await waitFor(() => $('tab-review').classList.contains('active'), 2000);
    if ($('rv-state').value !== 'pending') {
      $('rv-state').value = 'pending';
      $('rv-state').dispatchEvent(new Event('change'));
    }
    if ($('rv-book').value !== TEST_BOOK && [...$('rv-book').options].some((o) => o.value === TEST_BOOK)) {
      $('rv-book').value = TEST_BOOK;
    }
    $('rv-refresh').click();

    const loadedPending = await waitFor(() => document.querySelectorAll('#rv-tbody tr[data-rv]').length === 3, 5000);
    check('审校列表渲染出 3 条待审项', !!loadedPending, document.querySelectorAll('#rv-tbody tr[data-rv]').length);

    // 4) 点行打开详情：.rv-current 高亮、上下文行、行内 diff、RV_CURRENT 竞态保护
    const row1El = document.querySelector('#rv-tbody tr[data-rv="1"]');
    const row2El = document.querySelector('#rv-tbody tr[data-rv="2"]');
    row1El.click();
    const immediateHighlight1 = row1El.classList.contains('rv-current');
    check('点击第 1 行立即加上 .rv-current 高亮', immediateHighlight1, row1El.className);

    // 在第 1 行慢上下文（500ms）尚未返回前，立即点击第 2 行（10ms）
    row2El.click();
    const immediateHighlight2 = row2El.classList.contains('rv-current') && !row1El.classList.contains('rv-current');
    check('快速切第 2 行立即转移 .rv-current 高亮', immediateHighlight2, [row1El.className, row2El.className]);

    const row2CtxOk = await waitFor(() => {
      const hit = document.querySelector('#rv-ctx .rv-hit');
      return hit && hit.textContent.includes('ローズも来た') ? hit : null;
    }, 3000);
    check('第 2 行上下文渲染且目标行高亮（.rv-hit）', !!row2CtxOk, $('rv-ctx') && $('rv-ctx').textContent.slice(0, 120));

    // 等第 1 行的慢响应到达并被丢弃，确认不会覆盖第 2 行的详情与上下文
    await sleep(700);
    const hitAfterRace = document.querySelector('#rv-ctx .rv-hit');
    const detailAfterRace = $('rv-detail') ? $('rv-detail').textContent : '';
    check(
      'RV_CURRENT 竞态保护：慢响应不覆盖后点的第 2 行上下文与详情',
      detailAfterRace.includes('#2') && !!hitAfterRace && hitAfterRace.textContent.includes('ローズも来た') && !hitAfterRace.textContent.includes('アリスが魔導書を読む'),
      { detailHead: detailAfterRace.slice(0, 80), hit: hitAfterRace && hitAfterRace.textContent },
    );

    // 行内 diff 渲染 + 实时随 #rv-edit-text 输入更新
    const diffSelectors = 'del, ins, .rv-diff, #rv-diff, [class*="diff"]';
    const diffNodes = $('rv-detail') ? [...$('rv-detail').querySelectorAll(diffSelectors)] : [];
    check('详情面板渲染行内 diff 元素', diffNodes.length > 0, diffNodes.map((n) => n.tagName + '.' + n.className).slice(0, 6));
    const editEl2 = $('rv-edit-text');
    const origRow2Edit = editEl2 ? editEl2.value : '';
    if (editEl2) {
      editEl2.value = '新译第3行：实时DIFF校验。';
      editEl2.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(100);
      const liveDiffUpdated = [...$('rv-detail').querySelectorAll(diffSelectors)].some((n) => n.textContent.includes('实时DIFF校验'));
      check('修改 #rv-edit-text 后行内 diff 实时更新', liveDiffUpdated, $('rv-detail').querySelector('#rv-diff, .rv-diff')?.textContent || '');
      editEl2.value = origRow2Edit;
      editEl2.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      check('修改 #rv-edit-text 后行内 diff 实时更新', false, 'missing #rv-edit-text');
    }

    // 5) 非 pending 行（rejected / applied）：#rv-edit-text.readOnly === true 且 #rv-save 禁用/隐藏
    $('rv-state').value = 'rejected';
    $('rv-state').dispatchEvent(new Event('change'));
    const rejRow = await waitFor(() => document.querySelector('#rv-tbody tr[data-rv="4"]'), 3000);
    check('切换到「已驳回」筛选显示驳回行', !!rejRow);
    if (rejRow) rejRow.click();
    await waitFor(() => $('rv-edit-text') && $('rv-detail').textContent.includes('#4'), 3000);
    const rejSave = $('rv-save');
    const rejSaveDisabled = !rejSave || rejSave.disabled === true || getComputedStyle(rejSave).display === 'none' || rejSave.hidden === true;
    check(
      'rejected 行详情 #rv-edit-text 只读且 #rv-save 禁用或隐藏',
      !!$('rv-edit-text') && $('rv-edit-text').readOnly === true && rejSaveDisabled,
      { readOnly: $('rv-edit-text')?.readOnly, saveDisabled: rejSave?.disabled, saveDisplay: rejSave && getComputedStyle(rejSave).display },
    );

    $('rv-state').value = 'applied';
    $('rv-state').dispatchEvent(new Event('change'));
    const appRow = await waitFor(() => document.querySelector('#rv-tbody tr[data-rv="5"]'), 3000);
    check('切换到「已应用」筛选显示已应用行', !!appRow);
    if (appRow) appRow.click();
    await waitFor(() => $('rv-edit-text') && $('rv-detail').textContent.includes('#5'), 3000);
    const appSave = $('rv-save');
    const appSaveDisabled = !appSave || appSave.disabled === true || getComputedStyle(appSave).display === 'none' || appSave.hidden === true;
    check(
      'applied 行详情 #rv-edit-text 只读且 #rv-save 禁用或隐藏',
      !!$('rv-edit-text') && $('rv-edit-text').readOnly === true && appSaveDisabled,
      { readOnly: $('rv-edit-text')?.readOnly, saveDisabled: appSave?.disabled, saveDisplay: appSave && getComputedStyle(appSave).display },
    );

    // 6) 非 pending 筛选下 #rv-select-all 全选 + #rv-reopen 通过 POST /reviews/decide 恢复待审
    $('rv-state').value = 'rejected';
    $('rv-state').dispatchEvent(new Event('change'));
    await waitFor(() => document.querySelector('#rv-tbody tr[data-rv="4"]'), 3000);
    const selAll = $('rv-select-all');
    if (selAll.checked) selAll.click();
    selAll.click();
    await sleep(100);
    const cb4 = document.querySelector('#rv-tbody [data-rv-check="4"]');
    check('rejected 筛选下 #rv-select-all 可勾选非待审行', !!cb4 && cb4.checked === true, cb4 && cb4.checked);

    reqLog.decides.length = 0;
    $('rv-reopen').click();
    const reopenedOk = await waitFor(() => !document.querySelector('#rv-tbody tr[data-rv="4"]') && reqLog.decides.length > 0, 4000);
    const decideCall = reqLog.decides[0] || {};
    check(
      '#rv-reopen 发送 POST /reviews/decide { ids, decision: "reopen" } 并刷新列表',
      !!reopenedOk && decideCall.decision === 'reopen' && Array.isArray(decideCall.ids) && decideCall.ids.includes(4),
      decideCall,
    );

    // 切回 pending，确认第 4 行已恢复待审（此时共 4 条 pending）
    $('rv-state').value = 'pending';
    $('rv-state').dispatchEvent(new Event('change'));
    const pendingWithReopened = await waitFor(() => document.querySelectorAll('#rv-tbody tr[data-rv]').length === 4, 4000);
    check('reopen 后该行回到待审列表', !!pendingWithReopened, document.querySelectorAll('#rv-tbody tr[data-rv]').length);

    // 7) 编辑 pending 行 #rv-edit-text 后直接点应用 → 自动保存 POST /reviews/edit { id, text }；点 #rv-cancel 恢复详情
    document.querySelector('#rv-tbody tr[data-rv="1"]').click();
    await waitFor(() => $('rv-edit-text') && $('rv-detail').textContent.includes('#1'), 3000);
    const editedText1 = '新译第2行：自动保存编辑测试';
    $('rv-edit-text').value = editedText1;
    $('rv-edit-text').dispatchEvent(new Event('input', { bubbles: true }));
    reqLog.edits.length = 0;
    $('rv-one-apply').click();
    const confirmReady1 = await waitFor(() => $('rv-confirm') && $('rv-cancel'), 4000);
    const autoEditCall = reqLog.edits.find((e) => Number(e.id) === 1 && e.text === editedText1);
    check(
      '修改 #rv-edit-text 后直接点应用自动调用 POST /reviews/edit { id, text }',
      !!confirmReady1 && !!autoEditCall,
      { confirmReady: !!confirmReady1, edits: reqLog.edits },
    );

    // 从单条详情打开确认框后点 #rv-cancel → 恢复该条详情与保留的编辑内容
    $('rv-cancel').click();
    const restoredDetail1 = await waitFor(() => $('rv-edit-text') && $('rv-detail').textContent.includes('#1'), 4000);
    check(
      '单条详情点 #rv-cancel 恢复单条详情与新译文本',
      !!restoredDetail1 && $('rv-edit-text').value === editedText1 && document.querySelector('#rv-tbody tr[data-rv="1"]').classList.contains('rv-current'),
      { value: $('rv-edit-text')?.value, rvCurrentClass: document.querySelector('#rv-tbody tr[data-rv="1"]')?.className },
    );

    // 再次点「应用这一条」并确认应用，验证新译被真正提交
    $('rv-one-apply').click();
    await waitFor(() => $('rv-confirm'), 3000);
    $('rv-confirm').click();
    const row1Applied = await waitFor(() => !document.querySelector('#rv-tbody tr[data-rv="1"]'), 4000);
    const row1Stored = ROWS.find((r) => r.id === 1);
    check(
      '确认应用后该行以保存的新译文完成应用并移出待审列表',
      !!row1Applied && row1Stored.state === 'applied' && row1Stored.newText === editedText1,
      row1Stored && { state: row1Stored.state, newText: row1Stored.newText },
    );

    // 8) 批量应用确认框点 #rv-cancel → 清空 #rv-detail、RV_CURRENT 与 .rv-current
    document.querySelector('#rv-tbody tr[data-rv="2"]').click();
    await waitFor(() => $('rv-edit-text') && $('rv-detail').textContent.includes('#2'), 3000);
    const cb2 = document.querySelector('#rv-tbody [data-rv-check="2"]');
    if (!cb2.checked) cb2.click();
    await waitFor(() => !$('rv-apply').disabled, 2000);
    $('rv-apply').click();
    await waitFor(() => $('rv-confirm') && $('rv-cancel'), 3000);
    $('rv-cancel').click();
    await sleep(200);
    const rvCurrentCleared = typeof RV_CURRENT === 'undefined' || !RV_CURRENT;
    check(
      '批量应用点 #rv-cancel 清空 #rv-detail、RV_CURRENT 与 .rv-current',
      $('rv-detail').innerHTML.trim() === '' && !document.querySelector('#rv-tbody tr.rv-current') && rvCurrentCleared,
      { detailHtmlLen: $('rv-detail').innerHTML.length, hasRowCurrent: !!document.querySelector('#rv-tbody tr.rv-current'), rvCurrent: typeof RV_CURRENT === 'undefined' ? 'undef' : RV_CURRENT },
    );

    // 9) force-apply 二次确认取消后触发刷新：部分成功（id=2 applied）+ 部分 glossary_mismatch（id=3），取消 force 后列表刷新移出 id=2
    const cb2b = document.querySelector('#rv-tbody [data-rv-check="2"]');
    const cb3b = document.querySelector('#rv-tbody [data-rv-check="3"]');
    if (cb2b && !cb2b.checked) cb2b.click();
    if (cb3b && !cb3b.checked) cb3b.click();
    await waitFor(() => $('rv-apply').textContent.includes('2') && !$('rv-apply').disabled, 2000);
    $('rv-apply').click();
    await waitFor(() => $('rv-confirm'), 3000);
    $('rv-confirm').click();

    const forcePrompted = await waitFor(() => $('rv-confirm') && /强制应用/.test($('rv-confirm').textContent), 4000);
    check('术语表不一致时进入强制应用二次确认', !!forcePrompted, $('rv-confirm') && $('rv-confirm').textContent);

    const listCountBeforeCancel = reqLog.listCount;
    $('rv-cancel').click();
    const refreshedAfterCancel = await waitFor(() => reqLog.listCount > listCountBeforeCancel && !document.querySelector('#rv-tbody tr[data-rv="2"]') && !!document.querySelector('#rv-tbody tr[data-rv="3"]'), 4000);
    check(
      '取消强制应用后刷新列表（已应用的第 2 行移出，第 3 行保留）',
      !!refreshedAfterCancel,
      { listCountBefore: listCountBeforeCancel, listCountAfter: reqLog.listCount, hasRow2: !!document.querySelector('#rv-tbody tr[data-rv="2"]'), hasRow3: !!document.querySelector('#rv-tbody tr[data-rv="3"]') },
    );

    out.notes.push('已覆盖 /ui#review 滚动不锁、#rv-book 筛选恢复、行高亮与 RV_CURRENT 竞态、行内 diff、非 pending 只读、#rv-select-all+#rv-reopen、编辑自动保存、#rv-cancel 恢复/清空/强制应用刷新');
  } catch (e) {
    out.errors.push(String((e && e.stack) || e));
  } finally {
    if (iframe) { try { iframe.remove(); } catch { } }
    window.fetch = realFetch;
    if (origFilter === null) localStorage.removeItem(FILTER_KEY);
    else localStorage.setItem(FILTER_KEY, origFilter);
    if (bookRegistered) {
      await realFetch('/books', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'forget', key: TEST_BOOK }),
      }).catch(() => { });
    }
    try {
      if ($('rv-detail')) $('rv-detail').innerHTML = '';
      if ($('rv-book')) $('rv-book').value = '';
      if ($('rv-state')) $('rv-state').value = 'pending';
      if ($('rv-source')) $('rv-source').value = '';
      if ($('rv-q')) $('rv-q').value = '';
      if ($('rv-select-all')) $('rv-select-all').checked = false;
      if (typeof rvRefresh === 'function') await rvRefresh(true);
    } catch { }
  }
  return JSON.stringify(out, null, 1);
})();
