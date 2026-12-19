// 授权仅在本次 POST 发送。刷新页面只恢复日志与进度。
const RV_BATCH_KEY = 'ntr-daemon-review-session';
const RV_BATCH = { book: '', chapters: [], busy: false, watch: null };
const rvBatchBook = () => $('rv-book').value || PROJECT;
const rvBatchOrigin = book => (STATE.books || []).find(b => b.key === book)?.origin || STATE.defaultBookOrigin;
const rvPendingSelection = () => RV_ROWS.filter(r => RV_SELECTED.has(r.id) && r.state === 'pending');

function rvAutoControls() {
  const selected = rvPendingSelection();
  const byId = $('rv-auto-mode').value === 'ids';
  const sameBook = selected.length && selected.every(r => r.bookKey === selected[0].bookKey && r.translator === 'gpt');
  const book = byId ? selected[0]?.bookKey : rvBatchBook();
  const title = (STATE.books || []).find(b => b.key === book)?.title || book;
  const load = $('rv-auto-load');
  const loaded = !byId && book && book === RV_BATCH.book && RV_BATCH.chapters.length;
  $('rv-auto-selected').textContent = `自动复核选中（${selected.length}）`;
  $('rv-auto-selected').disabled = !selected.length || RV_BATCH.busy;
  const scope = [title, title !== book && book, rvBatchOrigin(book)].filter(Boolean).join(' · ');
  $('rv-auto-scope').textContent = byId
    ? (sameBook ? `${scope} · ${selected.length} 条` : '请勾选同一本书的待审 GPT 提案')
    : (title ? scope : '请在上方选择一本书');
  load.hidden = byId;
  load.disabled = !book || RV_BATCH.busy;
  $('rv-auto-range').hidden = !loaded;
  const count = Number($('rv-auto-to').value) - Number($('rv-auto-from').value) + 1;
  $('rv-auto-count').textContent = count > 0 ? `共 ${count} 章` : '结束章早于起始章';
  for (const input of document.querySelectorAll('#rv-auto-options input')) {
    const unavailable = (byId && input.value !== 'apply') || (input.value === 'sync_source' && !book?.startsWith('web:'));
    input.parentElement.hidden = unavailable;
    input.disabled = unavailable || RV_BATCH.busy;
    if (unavailable) input.checked = false;
  }
  const writes = document.querySelectorAll('#rv-auto-options input:checked').length;
  $('rv-auto-start').disabled = RV_BATCH.busy || (byId ? !sameBook : !loaded || count < 1);
  const applying = $('rv-auto-options').querySelector('[value="apply"]').checked;
  $('rv-auto-start').textContent = applying ? '授权并应用本批' : writes ? '授权并开始' : '仅本地审校';
  $('rv-auto-hint').textContent = '逐句核对日文、上下文和术语表。' + (applying
    ? '两轮复核都通过才自动应用，其余保留待审。' : '修订仅保存在本地。') +
    ($('rv-auto-options').querySelector('[value="run_glossary"]').checked ? ' 发布新词会更新全书术语版本。选中章节有待审提案，或要求应用修订但未授权整章重翻时，新词只进提案。' : '');
}

async function rvLoadChapters() {
  const book = rvBatchBook();
  if (!book) return;
  const btn = $('rv-auto-load');
  btn.disabled = true;
  btn.textContent = '读取中…';
  try {
    const { chapters } = await api('/reviews/auto/chapters?book=' + encodeURIComponent(book));
    if (book !== rvBatchBook()) return;
    RV_BATCH.book = book;
    RV_BATCH.chapters = chapters;
    const options = chapters.map((c, i) => '<option value="' + i + '">' + esc(`${i + 1}. ` +
      [c.volumeId, c.chapterId, c.titleZh || c.titleJp].filter(Boolean).join(' · ')) + '</option>').join('');
    $('rv-auto-from').innerHTML = $('rv-auto-to').innerHTML = options;
    if (!chapters.length) toast('这本书的目录里没有可审校章节', true);
  } catch (e) { toast('目录读取失败：' + e.message, true); }
  finally { btn.textContent = '读取目录'; rvAutoControls(); }
}

function rvAppendEvent(event) {
  const line = document.createElement('div');
  line.textContent = new Date(event.at).toLocaleTimeString() + '  ' + event.text;
  for (const row of event.decisions || []) {
    const diff = document.createElement('div');
    diff.className = 'rv-diff';
    diff.textContent = `#${row.id} · 第 ${row.n} 行 · ${row.accepted ? '通过' : '保留待审'} · ${row.reason}\n`;
    diff.insertAdjacentHTML('beforeend', rvDiffHtml(row.oldText, row.text));
    line.appendChild(diff);
  }
  if (event.terms?.length) line.appendChild(document.createTextNode('\n' + event.terms.map(t => t.src + ' → ' + t.dst).join('、')));
  if (event.snapshotId) line.appendChild(document.createTextNode(` · 术语快照 #${event.snapshotId}`));
  if (event.ids?.length) line.appendChild(document.createTextNode(' · ' + event.ids.map(id => '#' + id).join('、')));
  $('rv-auto-log').appendChild(line);
  $('rv-auto-progress').textContent = event.text;
  $('rv-auto-progress').style.color = event.stats?.error ? 'var(--bad)' : '';
}

function rvWatchBatch(session, batchId, expand = false) {
  const watch = { session, batchId, after: 0 };
  RV_BATCH.watch = watch;
  localStorage.setItem(RV_BATCH_KEY, JSON.stringify({ session, batchId }));
  $('rv-auto-stop').hidden = true;
  $('rv-auto-log').replaceChildren();
  $('rv-auto-session').hidden = $('rv-auto-progress').hidden = $('rv-auto-details').hidden = false;
  $('rv-auto-details').open = expand;
  $('rv-auto-progress').textContent = '正在读取进度…';
  if (expand) $('rv-auto').scrollIntoView({ block: 'nearest' });
  const poll = async () => {
    if (watch !== RV_BATCH.watch || TAB !== 'review') { watch.paused = true; return; }
    try {
      const data = await api('/reviews/auto?' + new URLSearchParams({ session, batch: batchId, after: watch.after }));
      if (watch !== RV_BATCH.watch) return;
      const log = $('rv-auto-log');
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
      for (const event of data.events) {
        rvAppendEvent(event);
        watch.after = event.id;
        watch.phase = event.phase;
      }
      if (follow) log.scrollTop = log.scrollHeight;
      const running = data.running;
      RV_BATCH.busy = running;
      $('rv-auto-stop').hidden = !running;
      rvAutoControls();
      if (data.more || running) setTimeout(poll, data.more ? 0 : 1500);
      else {
        if (watch.phase !== 'end') $('rv-auto-progress').textContent = '审校未完成，请查看助手会话。';
        if (!rvEditIsDirty()) {
          if (RV_CURRENT) { RV_CURRENT = 0; $('rv-detail').replaceChildren(); }
          await rvRefresh(true);
        }
      }
    } catch (e) {
      if (watch !== RV_BATCH.watch) return;
      $('rv-auto-progress').textContent = e.message;
      if (e.message.includes('会话不存在')) {
        localStorage.removeItem(RV_BATCH_KEY);
        RV_BATCH.watch = null; RV_BATCH.busy = false;
        $('rv-auto-session').hidden = $('rv-auto-stop').hidden = $('rv-auto-details').hidden = true;
        rvAutoControls();
      } else setTimeout(poll, 3000);
    }
  };
  poll();
}

function rvResumeBatch() {
  if (RV_BATCH.watch && !RV_BATCH.watch.paused) return;
  try {
    const saved = JSON.parse(localStorage.getItem(RV_BATCH_KEY));
    if (saved?.session && saved.batchId) rvWatchBatch(saved.session, saved.batchId);
  } catch { localStorage.removeItem(RV_BATCH_KEY); }
}

async function rvStartBatch() {
  if (RV_BATCH.busy || $('rv-auto-start').disabled) return;
  const byId = $('rv-auto-mode').value === 'ids';
  const selected = rvPendingSelection();
  const actions = [...document.querySelectorAll('#rv-auto-options input:checked:not(:disabled)')].map(el => el.value);
  const payload = byId ? { book: selected[0].bookKey, ids: selected.map(r => r.id), actions }
    : { book: rvBatchBook(), actions, chapters: RV_BATCH.chapters.slice(Number($('rv-auto-from').value), Number($('rv-auto-to').value) + 1)
      .map(c => ({ chapterId: c.chapterId, volumeId: c.volumeId })) };
  payload.origin = rvBatchOrigin(payload.book);
  RV_BATCH.busy = true;
  rvAutoControls();
  try {
    await rvFlushEditIfDirty();
    const result = actions.includes('apply') ? await post('/reviews/apply', { auto: payload }) : await post('/reviews/auto', payload);
    rvWatchBatch(result.sessionId, result.batchId, true);
  } catch (e) { RV_BATCH.busy = false; rvAutoControls(); toast(e.message, true); }
}

async function rvShowBatchApproval(decision) {
  const panel = $('rv-auto-confirm');
  const session = decision.sessionId;
  const batchId = decision.payload.batchId;
  await setTab('review');
  if (TAB !== 'review') return;
  if (AGENT.pending?.id !== decision.id || AGENT.session !== session) { toast('本次授权已失效', true); return; }
  panel.dataset.batch = batchId;
  $('rv-auto-countdown').textContent = $('agent-ask-countdown')?.textContent || '';
  $('rv-auto-preview').textContent = decision.payload.preview.summary;
  const approve = $('rv-auto-approve');
  const deny = $('rv-auto-deny');
  approve.disabled = deny.disabled = false;
  approve.onclick = async () => {
    approve.disabled = deny.disabled = true;
    try {
      await rvFlushEditIfDirty();
      const result = await post('/reviews/apply', { session, batchId, decisionId: decision.id });
      panel.hidden = true;
      rvWatchBatch(result.sessionId, result.batchId, true);
    } catch (e) { toast(e.message, true); }
    finally { approve.disabled = deny.disabled = false; agentRefresh(); }
  };
  deny.onclick = () => { panel.hidden = true; agentResolve(decision.id, 'rejected', { via: 'review' }); };
  panel.hidden = false;
  panel.scrollIntoView({ block: 'nearest' });
  approve.focus();
}

function initAutoReview() {
  $('rv-auto').addEventListener('change', rvAutoControls);
  $('rv-book').addEventListener('change', rvAutoControls);
  $('rv-auto-selected').addEventListener('click', () => {
    $('rv-auto-mode').value = 'ids'; rvAutoControls(); $('rv-auto-start').focus();
  });
  $('rv-auto-load').addEventListener('click', rvLoadChapters);
  $('rv-auto-from').addEventListener('change', () => { $('rv-auto-to').value = $('rv-auto-from').value; });
  $('rv-auto-all').addEventListener('click', () => {
    $('rv-auto-from').value = '0'; $('rv-auto-to').value = String(RV_BATCH.chapters.length - 1); rvAutoControls();
  });
  $('rv-auto-start').addEventListener('click', rvStartBatch);
  $('rv-auto-stop').addEventListener('click', async () => {
    try {
      const { session, batchId } = RV_BATCH.watch;
      const result = await post('/agent/stop', { session, batchId });
      toast(result.stopped ? '已请求停止本批审校' : '本批审校已结束');
    }
    catch (e) { toast(e.message, true); }
  });
  $('rv-auto-session').addEventListener('click', async () => {
    const session = RV_BATCH.watch.session;
    await setTab('agent'); await agentSetSession(session);
  });
}
