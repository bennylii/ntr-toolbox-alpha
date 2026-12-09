// daemon/ui/init.js —— 工作区/书籍/导航事件接线、Hash 深链与启动初始化
function initWorkspaceEvents() {
  if ($('ws-start-all')) $('ws-start-all').addEventListener('click', function () { wsAction('start'); });
  if ($('ws-pause-all')) $('ws-pause-all').addEventListener('click', function () { wsAction('pause'); });
  if ($('ws-add-lane')) {
    $('ws-add-lane').addEventListener('click', async function () {
      try {
        const r = await post('/workspace/control', { action: 'add-lane' });
        if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
        toast('已添加第 ' + ((r.state && r.state.lanes && r.state.lanes.length) || 3) + ' 条并发通道');
      } catch (e) { toast(e.message, true); }
    });
  }
  const wsUpdateLaneWorker = async (idx, wid) => {
    try {
      const r = await post('/workspace/config', { laneUpdate: { index: idx, workerId: wid } });
      if (r.config && WS) WS.config = r.config;
      if (r.llmAdjusted) {
        toast((idx === 1 ? '端点 2 已启用' : '端点 ' + (idx + 1) + ' 已启用') + '；已把设置页「并发上限」从 ' + r.llmAdjusted.from + ' 调到 ' + r.llmAdjusted.to + '（匹配 ' + r.llmAdjusted.to + ' 条通道）');
      } else if (wid === WS_POOL_ID) {
        toast('端点 ' + (idx + 1) + ' 已开启端点池自动轮转（429 秒切备用）');
      } else if (idx === 0) {
        toast(wid ? ('端点 1 已切换：' + wid + '（下一个任务生效）') : '端点 1 已改为跟随翻译设置');
      } else if (idx === 1) {
        toast(wid ? ('端点 2 已启用：' + wid + '（与端点 1 各跑一个任务，下一个任务生效）') : '端点 2 已关闭（只跑端点 1）');
      } else {
        toast(wid ? ('端点 ' + (idx + 1) + ' 已启用：' + wid) : ('端点 ' + (idx + 1) + ' 已清空'));
      }
      wsRefresh();
    } catch (e) { toast(e.message, true); wsRefresh(); }
  };
  $('ws-start-a').addEventListener('click', function () { wsAction('start', '', { lane: 0 }); });
  $('ws-pause-a').addEventListener('click', function () { wsAction('pause', '', { lane: 0 }); });
  $('ws-stop-after-a').addEventListener('click', function () {
    const laneObj = WS && WS.lanes && WS.lanes[0];
    wsAction('stop-after-book', '', { lane: 0, stop: !(laneObj && laneObj.stopAfterBook) });
  });
  $('ws-start-b').addEventListener('click', function () { wsAction('start', '', { lane: 1 }); });
  $('ws-pause-b').addEventListener('click', function () { wsAction('pause', '', { lane: 1 }); });
  $('ws-stop-after-b').addEventListener('click', function () {
    const laneObj = WS && WS.lanes && WS.lanes[1];
    wsAction('stop-after-book', '', { lane: 1, stop: !(laneObj && laneObj.stopAfterBook) });
  });
  $('ws-retry-all').addEventListener('click', function (ev) { wsAction('retry-all', '', { top: !!(ev.ctrlKey || ev.metaKey) }); });
  $('ws-clear-done').addEventListener('click', function () {
    if (!confirm('确认清空已完成任务？')) return;
    wsAction('clear-done');
  });
  $('ws-clear-queue').addEventListener('click', function () {
    if (!confirm('确认清空队列中的待处理/失败/不可执行任务？（运行中的任务保留）')) return;
    wsAction('clear-queue');
  });
  $('ws-clear-records').addEventListener('click', function () {
    if (!confirm('确认清空已完成记录？')) return;
    wsAction('clear-records');
  });
  $('ws-reimport').addEventListener('click', function () { wsAction('reimport'); });
  $('ws-revive-tombstones').addEventListener('click', async function () {
    try {
      const r = await post('/workspace/control', { action: 'revive-tombstones' });
      const res = r.result || {};
      if (res.revived) {
        toast('已把 ' + res.revived + ' 条墓碑任务恢复为待处理（保留进度' + (res.kept ? '，保留 ' + res.kept + ' 条不动' : '') + '）');
      } else {
        toast('没有需要恢复的墓碑任务');
      }
      await wsRefresh();
    } catch (e) { toast(e.message, true); }
  });
  $('ws-sync').addEventListener('click', function () { wsManualSync(''); });
  $('ws-fetch-new').addEventListener('click', function () { wsManualSync('additive'); });
  $('ws-sync-done').addEventListener('click', function () { wsManualSync('doneSync'); });
  $('ws-config-save').addEventListener('click', wsSaveConfig);
  ['ws-seglen', 'ws-seglines', 'ws-prevlen', 'ws-prevcount', 'ws-nextcount', 'ws-autoimport'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    const mark = () => {
      WS_CFG_DIRTY = true;
      if (typeof updateSideDirtyBadges === 'function') updateSideDirtyBadges();
      const cfgSummary = $('ws-cfg-summary');
      if (cfgSummary && !cfgSummary.textContent.includes('未保存')) {
        cfgSummary.textContent += ' · * 未保存';
        cfgSummary.classList.add('warn');
      }
    };
    el.addEventListener('input', mark);
    el.addEventListener('change', mark);
  });
  $('ws-worker').addEventListener('change', function () { wsUpdateLaneWorker(0, $('ws-worker').value); });
  $('ws-worker2').addEventListener('change', function () { wsUpdateLaneWorker(1, $('ws-worker2').value); });
  $('ws-queue').addEventListener('click', function (ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
    if (!btn) return;
    const top = !!(ev.ctrlKey || ev.metaKey);
    // 单行删除严格一键直删（不弹 confirm）
    wsAction(btn.dataset.wsAct, btn.dataset.task, { top: top });
  });
  $('ws-queue').addEventListener('dragstart', function (ev) {
    const handle = ev.target && ev.target.closest ? ev.target.closest('[data-ws-drag]') : null;
    if (!handle) return;
    WS_DRAG_TASK = handle.dataset.wsDrag;
    if (ev.dataTransfer) {
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', WS_DRAG_TASK); } catch (e) { }
    }
  });
  $('ws-queue').addEventListener('dragover', function (ev) {
    if (!WS_DRAG_TASK) return;
    const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
    if (!row) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    $('ws-queue').querySelectorAll('tr.ws-drop').forEach(function (el) { el.classList.remove('ws-drop'); });
    row.classList.add('ws-drop');
  });
  $('ws-queue').addEventListener('dragleave', function (ev) {
    const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
    if (row) row.classList.remove('ws-drop');
  });
  $('ws-queue').addEventListener('drop', function (ev) {
    if (!WS_DRAG_TASK) return;
    const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
    if (!row) return;
    ev.preventDefault();
    const target = row.dataset.wsTask;
    const rect = row.getBoundingClientRect();
    const after = (ev.clientY - rect.top) > (rect.height / 2);
    const drag = WS_DRAG_TASK;
    WS_DRAG_TASK = '';
    $('ws-queue').querySelectorAll('tr.ws-drop').forEach(function (el) { el.classList.remove('ws-drop'); });
    wsDropReorder(drag, target, after);
  });
  $('ws-queue').addEventListener('dragend', function () {
    WS_DRAG_TASK = '';
    $('ws-queue').querySelectorAll('tr.ws-drop').forEach(function (el) { el.classList.remove('ws-drop'); });
  });
  $('ws-queue-filter').addEventListener('change', function () {
    WS_QUEUE_SIG = '';
    if (WS) renderWsQueue(WS);
  });
  if ($('ws-search')) {
    $('ws-search').addEventListener('input', function () {
      WS_SEARCH = $('ws-search').value.trim();
      WS_QUEUE_SIG = '';
      if (WS) renderWsQueue(WS);
    });
  }
  $('ws-add-submit').addEventListener('click', async function () {
    const raw = ($('ws-add-tasks') && $('ws-add-tasks').value) || '';
    const common = (($('ws-add-desc') && $('ws-add-desc').value) || '').trim();
    const lines = raw.split('\n');
    const tasks = [];
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      const at = text.indexOf(' | ');
      const task = at >= 0 ? text.slice(0, at).trim() : text;
      const description = at >= 0 ? text.slice(at + 3).trim() : common;
      if (task) tasks.push({ task: task, description: description });
    }
    if (tasks.length === 0) { toast('填一个任务串（每行一个）', true); return; }
    try {
      const r = await post('/workspace/control', { action: 'add', tasks: tasks, top: $('ws-add-top').checked, source: 'console' });
      const result = r.result || {};
      const unsupported = Array.isArray(result.unsupported) ? result.unsupported : [];
      const info = $('ws-add-info');
      if (info) info.textContent = '新增 ' + (result.added || 0) + ' / 已存在 ' + (result.existing || 0) + ' / 跳过 ' + unsupported.length;
      if (unsupported.length > 0) {
        toast('部分任务不可执行：' + unsupported.slice(0, 2).map(function (x) { return x.task + '（' + x.reason + '）'; }).join('；'), true);
      } else {
        toast('已加入 daemon 队列：新增 ' + (result.added || 0) + '，已存在 ' + (result.existing || 0));
        $('ws-add-tasks').value = '';
      }
      if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
    } catch (e) { toast(e.message, true); }
  });
  $('ws-clear-dead-locks').addEventListener('click', function () { wsAction('clear-dead-locks'); });
  $('ws-locks').addEventListener('click', function (ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
    if (!btn) return;
    const force = btn.dataset.force === '1';
    if (force && !confirm('强制清理存活进程持有的书锁？可能造成同一本书被两个运行器同时改写。')) return;
    wsAction(btn.dataset.wsAct, btn.dataset.task, { force: force });
  });
  const bindLogEvents = (el, onDetailOrGroup) => {
    if (!el) return;
    el.addEventListener('click', function (ev) {
      const detBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-log-detail-key]') : null;
      if (detBtn) {
        const key = detBtn.dataset.logDetailKey;
        if (WS_LOG_OPEN_DETAILS.has(key)) WS_LOG_OPEN_DETAILS.delete(key);
        else WS_LOG_OPEN_DETAILS.add(key);
        onDetailOrGroup();
        return;
      }
    });
    el.addEventListener('toggle', function (ev) {
      const grp = ev.target;
      if (!grp || !grp.classList || !grp.classList.contains('ws-log-group')) return;
      const key = grp.dataset.logChapterKey;
      if (!key) return;
      if (grp.open) WS_LOG_OPEN_CHAPTERS.add(key);
      else WS_LOG_OPEN_CHAPTERS.delete(key);
    }, true);
  };
  bindLogEvents($('ws-job-log'), function () { if (WS) renderWsJobLog(WS, { force: true }); });
  const lanesRow = $('ws-lanes-row');
  if (lanesRow) {
    lanesRow.addEventListener('click', async function (ev) {
      const extraBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-extra-act]') : null;
      if (extraBtn) {
        const idx = Number(extraBtn.dataset.lane);
        const act = extraBtn.dataset.wsExtraAct;
        if (act === 'remove-lane') {
          try {
            const r = await post('/workspace/control', { action: 'remove-lane', lane: idx });
            if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
            toast('已移除通道 ' + (idx + 1));
          } catch (e) { toast(e.message, true); }
          return;
        }
        if (act === 'stop-after-book') {
          const laneObj = WS && WS.lanes && WS.lanes[idx];
          wsAction('stop-after-book', '', { lane: idx, stop: !(laneObj && laneObj.stopAfterBook) });
          return;
        }
        wsAction(act, '', { lane: idx });
        return;
      }
      const detBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-log-detail-key]') : null;
      if (detBtn) {
        const key = detBtn.dataset.logDetailKey;
        if (WS_LOG_OPEN_DETAILS.has(key)) WS_LOG_OPEN_DETAILS.delete(key);
        else WS_LOG_OPEN_DETAILS.add(key);
        const cur = detBtn.closest('[data-ws-lane-idx]');
        if (cur && WS) renderWsLaneCard(WS, Number(cur.dataset.wsLaneIdx), { force: true });
        return;
      }
      const actBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
      if (actBtn) { wsAction(actBtn.dataset.wsAct, actBtn.dataset.task); return; }
      const laneBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-lane-act]') : null;
      if (laneBtn && laneBtn.dataset.wsLaneAct === 'toggle-expand') {
        const idx = Number(laneBtn.dataset.lane);
        const ui = wsLaneLogUi(idx);
        ui.expanded = !ui.expanded;
        if (WS) renderWsLaneCard(WS, idx, { force: true });
      }
    });
    lanesRow.addEventListener('toggle', function (ev) {
      const grp = ev.target;
      if (!grp || !grp.classList || !grp.classList.contains('ws-log-group')) return;
      const key = grp.dataset.logChapterKey;
      if (!key) return;
      if (grp.open) WS_LOG_OPEN_CHAPTERS.add(key);
      else WS_LOG_OPEN_CHAPTERS.delete(key);
    }, true);
    lanesRow.addEventListener('change', async function (ev) {
      const laneSel = ev.target && ev.target.closest ? ev.target.closest('select[data-ws-lane-sel]') : null;
      if (laneSel) {
        wsUpdateLaneWorker(Number(laneSel.dataset.wsLaneSel), laneSel.value);
        return;
      }
      const subBox = ev.target && ev.target.closest ? ev.target.closest('[data-ws-subpool-lane]') : null;
      if (subBox && ev.target.type === 'checkbox') {
        const idx = Number(subBox.dataset.wsSubpoolLane);
        const seq = (WS_SUBPOOL_BUSY[idx] = (WS_SUBPOOL_BUSY[idx] || 0) + 1);
        const picked = Array.from(subBox.querySelectorAll('input[type="checkbox"]:checked')).map(function (cb) { return cb.value; });
        try {
          const r = await post('/workspace/config', { laneUpdate: { index: idx, workerId: WS_POOL_ID, workerIds: picked } });
          if (WS_SUBPOOL_BUSY[idx] !== seq) return;
          if (r.config && WS) WS.config = r.config;
          toast(picked.length ? ('端点 ' + (idx + 1) + ' 子池已更新（' + picked.length + ' 个端点）') : ('端点 ' + (idx + 1) + ' 已设为全部启用端点轮转'));
          wsRefresh();
        } catch (e) { toast(e.message, true); wsRefresh(); }
        finally { if (WS_SUBPOOL_BUSY[idx] === seq) WS_SUBPOOL_BUSY[idx] = 0; }
        return;
      }
      const sel = ev.target && ev.target.closest ? ev.target.closest('select[data-ws-lane-act]') : null;
      if (!sel) return;
      const idx = Number(sel.dataset.lane);
      const ui = wsLaneLogUi(idx);
      if (sel.dataset.wsLaneAct === 'filter') ui.filter = sel.value || 'all';
      else if (sel.dataset.wsLaneAct === 'view') ui.view = sel.value || 'stream';
      if (WS) renderWsLaneCard(WS, idx, { force: true });
    });
  }

  const modal = $('ws-log-modal');
  if (modal) {
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) { wsAction('close-log'); return; }
      const actBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
      if (actBtn) { wsAction(actBtn.dataset.wsAct, actBtn.dataset.task); return; }
      const logBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-log-act]') : null;
      if (!logBtn) return;
      const act = logBtn.dataset.wsLogAct;
      const body = $('ws-job-log');
      if (act === 'expand-all' && body) {
        body.querySelectorAll('details.ws-log-group[data-log-chapter-key]').forEach(function (g) { WS_LOG_OPEN_CHAPTERS.add(g.dataset.logChapterKey); });
        if (WS) renderWsJobLog(WS, { force: true });
        body.querySelectorAll('button[data-log-detail-key]').forEach(function (b) { WS_LOG_OPEN_DETAILS.add(b.dataset.logDetailKey); });
        if (WS) renderWsJobLog(WS, { force: true });
      } else if (act === 'collapse-all' && WS_LOG_TASK) {
        const prefix = 'modal:' + WS_LOG_TASK + '|';
        WS_LOG_OPEN_DETAILS.forEach(function (k) { if (k.indexOf(prefix) === 0) WS_LOG_OPEN_DETAILS.delete(k); });
        WS_LOG_OPEN_CHAPTERS.forEach(function (k) { if (k.indexOf(prefix) === 0) WS_LOG_OPEN_CHAPTERS.delete(k); });
        if (WS) renderWsJobLog(WS, { force: true });
      } else if (act === 'copy') {
        const lines = (WS_LAST_MODAL_ITEMS || []).map(function (it) {
          const time = it.at ? new Date(it.at).toLocaleTimeString() : '';
          const head = '[' + time + '] [' + it.scope + '/' + it.level + '] ' + it.msg + (it.ms != null ? ' (' + wsFmtMs(it.ms) + ')' : '');
          return it.detail ? head + '\n  ' + it.detail.replace(/\n/g, '\n  ') : head;
        });
        const text = lines.join('\n');
        const okMsg = '已复制 ' + lines.length + ' 条日志';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, function () { toast('复制失败，请手动选中复制', true); });
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); toast(okMsg); } catch (e) { toast('复制失败', true); }
          ta.remove();
        }
      }
    });
  }
  if ($('ws-log-filter')) {
    $('ws-log-filter').addEventListener('change', function () {
      WS_MODAL_UI.filter = $('ws-log-filter').value || 'all';
      if (WS) renderWsJobLog(WS, { force: true });
    });
  }
  if ($('ws-log-view')) {
    $('ws-log-view').addEventListener('change', function () {
      WS_MODAL_UI.view = $('ws-log-view').value || 'stream';
      if (WS) renderWsJobLog(WS, { force: true });
    });
  }
  document.addEventListener('click', function (ev) {
    if (POOL_MENU_UID && ev.target && (!ev.target.closest || !ev.target.closest('#pool-chip-menu'))) {
      closePoolChipMenu();
    }
  });
  window.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    if ($('pool-models-modal')?.classList.contains('open')) { closeModelsSelectorModal(); return; }
    if ($('pool-edit-modal')?.classList.contains('open')) { closePoolEditModal(); return; }
    if ($('pool-magpie-modal')?.classList.contains('open')) { closeMagpieModal(); return; }
    if (POOL_MENU_UID) { closePoolChipMenu(); return; }
    if (WS_PREVIEW.open) { wsClosePreview(); return; }
    if (WS_LOG_TASK) wsAction('close-log');
  });
  const pModal = $('ws-preview-modal');
  if (pModal) {
    pModal.addEventListener('click', function (ev) {
      if (ev.target === pModal) { wsClosePreview(); return; }
      const tabBtn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-preview-tab]') : null;
      if (tabBtn) {
        const nextTab = tabBtn.dataset.wsPreviewTab;
        if (nextTab && ['site', 'draft', 'dryrun'].includes(nextTab)) {
          WS_PREVIEW.tab = nextTab;
          WS_PREVIEW.editingLine = 0;
          wsRenderPreviewChrome();
          wsRenderPreviewBody();
          if (nextTab === 'draft' && WS_PREVIEW.chapterId) wsLoadPreviewChapter('draft');
        }
        return;
      }
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-preview-act]') : null;
      if (!btn) return;
      const act = btn.dataset.wsPreviewAct;
      if (act === 'close') { wsClosePreview(); return; }
      if (act === 'refresh') { wsOpenPreview(WS_PREVIEW.task, { tab: WS_PREVIEW.tab }); return; }
      if (act === 'dryrun') { wsRunPreviewDryRun(); return; }
      if (act === 'edit-line') {
        const line = Number(btn.dataset.line) || 0;
        WS_PREVIEW.editingLine = (WS_PREVIEW.editingLine === line) ? 0 : line;
        WS_PREVIEW.editDraft = null;
        wsRenderPreviewBody();
        if (WS_PREVIEW.editingLine) $('ws-preview-edit-text')?.focus();
        return;
      }
      if (act === 'cancel-edit') {
        WS_PREVIEW.editingLine = 0;
        WS_PREVIEW.editDraft = null;
        wsRenderPreviewBody();
        return;
      }
      if (act === 'submit-propose') {
        wsSubmitPreviewPropose(Number(btn.dataset.line) || 0);
        return;
      }
      if (act === 'jump-draft') {
        const ch = btn.dataset.ch || '';
        const vol = btn.dataset.vol || '';
        if (ch) {
          WS_PREVIEW.chapterId = ch;
          WS_PREVIEW.volumeId = vol;
          wsRenderPreviewChrome();
          wsLoadPreviewChapter('both');
        }
      }
    });
  }
  if ($('ws-preview-filter')) {
    $('ws-preview-filter').addEventListener('change', function () {
      WS_PREVIEW.filter = $('ws-preview-filter').value || 'all';
      const filtered = wsPreviewFilteredChapters();
      const stillIn = filtered.some(function (c) {
        return c.chapterId === WS_PREVIEW.chapterId && (c.volumeId || '') === (WS_PREVIEW.volumeId || '');
      });
      if (!stillIn && filtered[0]) {
        WS_PREVIEW.chapterId = filtered[0].chapterId;
        WS_PREVIEW.volumeId = filtered[0].volumeId || '';
        wsRenderPreviewChrome();
        wsLoadPreviewChapter('both');
      } else {
        wsRenderPreviewChrome();
        wsRenderPreviewBody();
      }
    });
  }
  if ($('ws-preview-chapter')) {
    $('ws-preview-chapter').addEventListener('change', function () {
      const v = String($('ws-preview-chapter').value || '');
      const sep = v.indexOf('|');
      if (sep < 0) return;
      WS_PREVIEW.volumeId = decodeURIComponent(v.slice(0, sep));
      WS_PREVIEW.chapterId = decodeURIComponent(v.slice(sep + 1));
      WS_PREVIEW.editingLine = 0;
      wsRenderPreviewChrome();
      wsLoadPreviewChapter('both');
    });
  }
  $('ws-ops-info').addEventListener('click', function (ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
    if (!btn) return;
    wsAction(btn.dataset.wsAct, btn.dataset.task);
  });
  $('ws-pool-manage').addEventListener('click', async () => {
    await setTab('settings');
    if (typeof setSettingsSubtab === 'function') setSettingsSubtab('pool');
    requestAnimationFrame(() => { $('pool-block')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  });
  $('ws-auth-link').addEventListener('click', async (ev) => {
    ev.preventDefault();
    await setTab('settings');
    if (typeof setSettingsSubtab === 'function') setSettingsSubtab('site');
    requestAnimationFrame(() => {
      const block = $('auth-block');
      if (block) block.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
}

(function bootstrapUi() {
  document.querySelectorAll('#side-nav button[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });
  const applySideSessCollapsed = (collapsed) => {
    const wrap = $('side-sessions-wrap');
    const btn = $('side-sessions-toggle');
    const caret = $('side-sessions-caret');
    if (wrap) wrap.classList.toggle('collapsed', !!collapsed);
    if (btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (caret) caret.textContent = collapsed ? '▸' : '▾';
  };
  applySideSessCollapsed(localStorage.getItem('ntr-daemon-side-sess-collapsed') === '1');
  if ($('side-sessions-toggle')) {
    $('side-sessions-toggle').addEventListener('click', () => {
      const wrap = $('side-sessions-wrap');
      const next = !(wrap && wrap.classList.contains('collapsed'));
      localStorage.setItem('ntr-daemon-side-sess-collapsed', next ? '1' : '0');
      applySideSessCollapsed(next);
    });
  }
  $('project-select').addEventListener('change', function () { onProjectChange(this.value); });
  if ($('topbar-book')) {
    $('topbar-book').addEventListener('change', function () { onProjectChange(this.value); });
  }
  $('book-add').addEventListener('click', async () => {
    try {
      await post('/books', { action: 'add', url: $('book-url').value.trim() });
      $('book-url').value = '';
      toast('已登记');
      refresh();
    } catch (e) { toast(e.message, true); }
  });

  initWorkspaceEvents();
  initSettingsEvents();
  initRulesPromptsEvents();
  initJobsEvents();
  initAgentEvents();
  initReviewEvents();

  window.addEventListener('hashchange', () => {
    const h = String(location.hash || '').replace(/^#/, '');
    const next = VALID_TABS.has(h) ? h : 'agent';
    if (next !== TAB) setTab(next, { updateHash: false });
  });

  agentGrowInput();
  paintIcons();
  rvRestoreFilter();

  const rawHash = String(location.hash || '').replace(/^#/, '');
  const initialTab = VALID_TABS.has(rawHash) ? rawHash : 'agent';
  setTab(initialTab, { updateHash: false });

  refresh();
  loadSettings();
  loadRules();
  loadPromptsTab();
  if (initialTab !== 'agent') agentInit();
  if (initialTab !== 'review') rvBadgeTick();
})();
