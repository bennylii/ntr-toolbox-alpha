// daemon/ui/settings.js —— 设置页子标签、分块脏状态、URL 校验与各区块保存
let SETTINGS_SUBTAB = 'site';
const VALID_SETTINGS_STABS = new Set(['site', 'pool', 'behavior', 'service']);
const SETTINGS_DIRTY = {
  proxy: false,
  siteConn: false,
  crawler: false,
  translate: false,
  txCtx: false,
  agentLlm: false,
  agentBudget: false,
  conn: false,
};

function updateSettingsSubtabBadges() {
  const dirtyByTab = {
    site: SETTINGS_DIRTY.proxy || SETTINGS_DIRTY.siteConn || SETTINGS_DIRTY.crawler,
    pool: POOL_DIRTY || SETTINGS_DIRTY.translate || SETTINGS_DIRTY.agentLlm,
    behavior: SETTINGS_DIRTY.txCtx || SETTINGS_DIRTY.agentBudget,
    service: SETTINGS_DIRTY.conn,
  };
  document.querySelectorAll('#settings-subtabs .settings-tab[data-stab]').forEach((btn) => {
    const stab = btn.dataset.stab;
    const dirty = !!dirtyByTab[stab];
    const badge = btn.querySelector('[data-stab-dirty]');
    if (badge) {
      badge.classList.toggle('show', dirty);
      badge.textContent = dirty ? '*' : '';
    }
    btn.title = dirty ? '有未保存修改' : '';
  });
  if (typeof updateSideDirtyBadges === 'function') updateSideDirtyBadges();
}

function markSettingsDirty(group, dirty) {
  if (group in SETTINGS_DIRTY) SETTINGS_DIRTY[group] = !!dirty;
  updateSettingsSubtabBadges();
}

function setSettingsSubtab(name) {
  const stab = VALID_SETTINGS_STABS.has(name) ? name : 'site';
  SETTINGS_SUBTAB = stab;
  document.querySelectorAll('#settings-subtabs .settings-tab[data-stab]').forEach((btn) => {
    const on = btn.dataset.stab === stab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('#tab-settings .settings-panel[data-spanel]').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.spanel === stab);
  });
  if (stab === 'service' && typeof uiLogRefreshSettings === 'function') uiLogRefreshSettings();
}

function bindDirtyGroup(group, ids) {
  for (const id of ids) {
    const el = $(id);
    if (!el) continue;
    const onEdit = () => markSettingsDirty(group, true);
    el.addEventListener('input', onEdit);
    el.addEventListener('change', onEdit);
  }
}

function renderAuthSettings(auth) {
  if (!auth) return;
  const auto = $('auth-auto');
  if (auto) auto.checked = auth.autoRefresh !== false;
  const user = $('auth-username');
  if (user && document.activeElement !== user) user.value = auth.username || '';
  const badge = $('auth-state-badge');
  if (badge) {
    badge.textContent = auth.configured ? '已配置' : '未配置';
    badge.className = auth.configured ? 'ok' : 'bad';
  }
  const bits = [
    auth.configured ? '已配置' : '未配置',
    auth.passwordSet ? '密码已保存' : '密码未保存',
    auth.tokenSet ? 'token 有效至 ' + fmtTime(auth.tokenExp) : '无 access token',
    auth.tokenSource ? '来源 ' + auth.tokenSource : '',
    auth.lastRefreshAt ? '上次刷新 ' + fmtTime(auth.lastRefreshAt) : '',
    (auth.autoRefresh === false ? '自动续期已关' : '自动续期已开'),
    auth.lastError ? '错误：' + auth.lastError : '',
  ].filter(Boolean);
  const info = $('auth-info');
  if (info) info.textContent = bits.join(' · ');
}

function renderCrawlerSettings(cr, opts = {}) {
  if (!cr) return;
  const fillCrawler = Boolean(opts.forceAll || opts.forceGroup === 'crawler' || !SETTINGS_DIRTY.crawler);
  const pathEl = $('crawler-path');
  if (pathEl && fillCrawler && document.activeElement !== pathEl) pathEl.value = cr.modulePath || '';
  const tr = $('crawler-transport');
  if (tr && fillCrawler && document.activeElement !== tr && cr.transport) tr.value = cr.transport;
  const sum = $('crawler-summary');
  if (sum) {
    sum.textContent = '· ' + (cr.loaded ? ('已加载 ' + ((cr.providers || []).length) + ' 源站') : '未加载（回退服务端同步）') +
      ' · ' + (cr.addonConnected ? 'Addon 已连接' : 'Addon 未连接');
  }
  const bits = [
    cr.loaded ? '解析器已加载（' + ((cr.providers || []).length) + ' 源站）' : '解析器未加载',
    '传输 ' + (cr.effectiveTransport || cr.transport || 'auto'),
    cr.addonConnected ? 'Addon 已连接' + (cr.addonVersion ? ' v' + cr.addonVersion : '') : 'Addon 未连接（打开 n.novelia.cc 可启用浏览器通道）',
    cr.loadedAt ? '加载于 ' + fmtTime(cr.loadedAt) : '',
    cr.lastError ? '错误：' + cr.lastError : '',
  ].filter(Boolean);
  const info = $('crawler-info');
  if (info) info.textContent = bits.join(' · ');
}

async function loadSettings(opts = {}) {
  const seq = ++POOL_SETTINGS_SEQ;
  const skipPool = opts.skipPool !== undefined ? !!opts.skipPool : POOL_DIRTY;
  const shouldFill = (group) => Boolean(opts.forceAll || opts.forceGroup === group || !SETTINGS_DIRTY[group]);
  try {
    const s = await api('/settings');
    if (seq !== POOL_SETTINGS_SEQ) return;
    const llm = (s.settings && s.settings.llm) || {};
    if (shouldFill('translate')) {
      $('llm-max').value = llm.maxInFlight != null ? llm.maxInFlight : 1;
      $('llm-rpm').value = llm.rpm || 0;
      $('llm-retries').value = llm.transportRetries != null ? llm.transportRetries : 3;
      $('llm-prompt').value = llm.maxPromptChars || 12000;
      $('llm-strict').checked = llm.strictPrompt === true;
    }
    const agent = (s.settings && s.settings.agent) || {};
    if (shouldFill('agentBudget')) {
      $('ag-ctx').value = agent.maxContextTokens || 200000;
      $('ag-compact').value = agent.compactThresholdTokens || 120000;
      $('ag-keep').value = agent.keepRecentMessages || 12;
      $('ag-auto-mode').checked = agent.approvalMode === 'auto';
      $('ag-ask-default').checked = agent.questionDefaultFirst !== false;
      $('ag-steps').value = agent.maxSteps || 24;
      $('ag-toolmax').value = agent.toolResultMaxChars || 12000;
    }
    const agLlm = agent.llm || {};
    if (shouldFill('agentLlm')) {
      $('ag-max').value = agLlm.maxInFlight != null ? agLlm.maxInFlight : 1;
      $('ag-rpm').value = agLlm.rpm || 0;
      $('ag-retries').value = agLlm.transportRetries != null ? agLlm.transportRetries : 3;
      // 自动重发（轮次级）：默认启用、首次 5 秒、指数退避封顶 300 秒、次数 0 = 不限
      const resume = agent.autoResume || {};
      $('ag-auto-resume').checked = resume.enabled !== false;
      $('ag-resume-initial').value = Math.max(1, Math.round((Number(resume.initialDelayMs) || 5000) / 1000));
      $('ag-resume-max').value = Math.max(1, Math.round((Number(resume.maxDelayMs) || 300000) / 1000));
      $('ag-resume-attempts').value = Math.max(0, Math.floor(Number(resume.maxAttempts) || 0));
      $('ag-prompt').value = agLlm.maxPromptChars || 12000;
      $('ag-strict').checked = agLlm.strictPrompt === true;
    }
    if (shouldFill('siteConn')) {
      $('set-origin').value = (s.settings && s.settings.origin) || '';
    }
    const serve = (s.settings && s.settings.serve) || {};
    if (shouldFill('conn')) {
      $('conn-port').value = serve.port || 7331;
      $('conn-origins').value = (serve.origins || []).join('\n');
    }
    const ls = (s.settings && s.settings.lastSync) || null;
    $('conn-info').textContent = '当前监听 127.0.0.1:' + (serve.port || 7331) + ' · ' +
      (ls ? '上次凭据同步 ' + fmtTime(ls.at) + ' · ' + (ls.origin || '?') + ' · ' + (ls.ua || '?') +
        (ls.mode ? ' · ' + (ls.mode === 'auto' ? '自动' : '手动') : '')
        : '从未同步（站点页面点「Daemon 连接」，或开着页面等自动同步；只刷新 token，端点池只在本页维护）');
    const px = (s.settings && s.settings.proxy) || {};
    if (shouldFill('proxy')) {
      $('proxy-enable').checked = px.enabled === true;
      $('proxy-url').value = px.url || '';
      $('proxy-noproxy').value = px.noProxy || '127.0.0.1,localhost,::1';
      $('proxy-curlfallback').checked = px.curlFallback !== false;
    }
    $('proxy-info').textContent = px.enabled && px.url
      ? ('当前：经 ' + px.url + ' 出网 · 直连 ' + (px.noProxy || '—'))
      : '当前：全部直连（代理未启用）';
    const site = (s.settings && s.settings.site) || {};
    const siteRetriesVal = site.retries == null ? 3 : site.retries;
    if (shouldFill('siteConn')) $('site-retries').value = siteRetriesVal;
    $('site-retries-info').textContent = '站点请求（抓原文/章节提交/术语表）传输层失败最多重试 ' + siteRetriesVal +
      ' 次——墙内走代理链路抖动大时可加档；整本抓取 167 章实测约 1/3 请求首发失败，3 次重试仍有零星章失败，8 次基本清零。';
    renderAuthSettings(s.settings && s.settings.auth);
    renderCrawlerSettings(s.settings && s.settings.crawler, opts);
    const tx = (s.settings && s.settings.translate) || {};
    const txBeforeVal = tx.contextBefore == null ? 0 : tx.contextBefore;
    const txAfterVal = tx.contextAfter == null ? 0 : tx.contextAfter;
    if (shouldFill('txCtx')) {
      $('tx-ctx-before').value = txBeforeVal;
      $('tx-ctx-after').value = txAfterVal;
    }
    $('tx-ctx-info').textContent = (Number(txBeforeVal) > 0 || Number(txAfterVal) > 0)
      ? '当前：上文 ' + txBeforeVal + ' 行 / 下文 ' + txAfterVal + ' 行（0 = 关闭）。开启后段缓存键随上下文变化，已缓存的段会重译一次；上下文计入「提示词上限」，触上限就调大上限或减行数。'
      : '当前：关闭（0 行）。填 0 = 关闭（与旧行为逐字一致）。上文照 LinguaGacha 的「句末标点门槛」语义：从上一段末尾往前收以句末标点结尾的连续行，遇到不达标的行就停——所以有时一行都不带；下文是对称设计（LG 没有）。上下文行本身不会被翻译，只作语境提示。';
    const pool = s.settings.workers || [];
    const enabledCount = pool.filter((w) => !w.off).length;
    const offCount = pool.length - enabledCount;
    const sel = (s.settings && s.settings.selection) || {};
    if (Array.isArray(s.settings && s.settings.workspaceLanes)) {
      POOL_LANES = s.settings.workspaceLanes.map((l) => ({ ...(l && typeof l === 'object' ? l : {}) }));
    }
    const wantTr = shouldFill('translate') ? (llm.workerId || sel.translate || '') : (($('llm-worker') && $('llm-worker').value) || llm.workerId || sel.translate || '');
    const wantAg = shouldFill('agentLlm') ? (agLlm.workerId || sel.agent || '') : (($('ag-worker') && $('ag-worker').value) || agLlm.workerId || sel.agent || '');
    const trId = fillWorkerSelect('llm-worker', pool, wantTr);
    const agId = fillWorkerSelect('ag-worker', pool, wantAg);
    const shownTr = shouldFill('translate') ? trId : (sel.translate || llm.workerId || trId);
    const shownAg = shouldFill('agentLlm') ? agId : (sel.agent || agLlm.workerId || agId);
    $('cred').textContent = 'token：' + (s.settings.tokenSet ? '已同步' : '未同步') +
      ' · 端点池 ' + pool.length + ' 个（启用 ' + enabledCount +
      (offCount ? ' / 停用 ' + offCount : '') + '）' +
      ' · 翻译：' + (shownTr || '—') + ' · Agent：' + (shownAg || '—') +
      (s.settings.authRequest ? ' · 等待站点推送' : '');
    LAST_SYNC_AT = (ls && ls.at) || 0;

    POOL_PROFILES = s.settings.workerProfiles || [];
    POOL_MODEL_RULES = s.settings.modelRules || {};
    POOL_BUILTIN_PRESETS = s.settings.builtinPresets || [];
    if (s.settings && s.settings.magpie) POOL_MAGPIE_CFG = s.settings.magpie;
    if (s.settings && s.settings.chatgptAuth) POOL_CHATGPT_AUTH = s.settings.chatgptAuth;
    if (s.settings && s.settings.acpAuth) POOL_ACP_AUTH = s.settings.acpAuth;
    if (typeof syncOAuthBannerUI === 'function') syncOAuthBannerUI();
    if (typeof syncAcpBannerUI === 'function') syncAcpBannerUI();
    const bp = $('bulk-profile');
    const keepBulk = bp.value;
    bp.innerHTML = '';
    POOL_PROFILES.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.label;
      bp.appendChild(o);
    });
    if (POOL_PROFILES.some((p) => p.id === keepBulk)) bp.value = keepBulk;
    if (!$('bulk-endpoint').value.trim()) $('bulk-endpoint').placeholder = profileById(bp.value).endpoint || '';

    if (!skipPool && !POOL_DIRTY) renderWorkers(pool, sel);
    if (typeof uiLogRefreshSettings === 'function') uiLogRefreshSettings();
    updateSettingsSubtabBadges();
  } catch (e) { toast(e.message, true); }
}

function initSettingsEvents() {
  const subtabs = $('settings-subtabs');
  if (subtabs) {
    subtabs.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-stab]') : null;
      if (!btn) return;
      setSettingsSubtab(btn.dataset.stab);
    });
  }
  bindDirtyGroup('proxy', ['proxy-enable', 'proxy-url', 'proxy-noproxy', 'proxy-curlfallback']);
  bindDirtyGroup('siteConn', ['set-origin', 'site-retries']);
  bindDirtyGroup('crawler', ['crawler-path', 'crawler-transport']);
  bindDirtyGroup('translate', ['llm-worker', 'llm-max', 'llm-rpm', 'llm-retries', 'llm-prompt', 'llm-strict']);
  bindDirtyGroup('txCtx', ['tx-ctx-before', 'tx-ctx-after']);
  bindDirtyGroup('agentLlm', ['ag-worker', 'ag-max', 'ag-rpm', 'ag-retries', 'ag-prompt', 'ag-strict',
    'ag-auto-resume', 'ag-resume-initial', 'ag-resume-max', 'ag-resume-attempts']);
  bindDirtyGroup('agentBudget', ['ag-auto-mode', 'ag-ask-default', 'ag-steps', 'ag-toolmax', 'ag-ctx', 'ag-compact', 'ag-keep']);
  bindDirtyGroup('conn', ['conn-port', 'conn-origins']);
  if (typeof initUiLogEvents === 'function') initUiLogEvents();

  const gotoWs = $('tx-ctx-goto-ws');
  if (gotoWs) {
    gotoWs.addEventListener('click', async () => {
      await setTab('workspace');
      requestAnimationFrame(() => {
        const det = $('ws-cfg-details');
        if (det) det.open = true;
        const fold = $('ws-cfg-fold');
        if (fold) fold.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  initPoolModalEvents();

  $('pool-add').addEventListener('click', () => {
    openPoolEditModal({ create: true, profileId: '' });
  });

  $('pool-discard').addEventListener('click', discardPoolChanges);

  let lastAutoBulkEp = '';
  $('bulk-profile').addEventListener('change', () => {
    const epEl = $('bulk-endpoint');
    const cur = epEl.value.trim();
    const isAuto = !cur || cur === lastAutoBulkEp || POOL_PROFILES.some((p) => p.endpoint === cur);
    if (isAuto) {
      const nextEp = profileById($('bulk-profile').value).endpoint || '';
      epEl.value = nextEp;
      epEl.placeholder = nextEp || '按接口格式自动填默认端点';
      lastAutoBulkEp = nextEp;
      if (nextEp) $('bulk-hint').textContent = '已按接口格式更新默认端点';
    }
  });
  $('bulk-endpoint').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    if (v && v !== lastAutoBulkEp) $('bulk-hint').textContent = '端点已手工指定，生成后不会随接口格式变化';
  });

  $('pool-bulk-add').addEventListener('click', async () => {
    const pid = $('bulk-profile').value;
    const endpoint = $('bulk-endpoint').value.trim() || profileById(pid).endpoint || '';
    if (!isValidHttpUrl(endpoint)) { toast('API端点不合法（须为 http:// 或 https://）', true); return; }
    const models = $('bulk-models').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const keys = $('bulk-keys').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!models.length) { toast('请至少输入一个模型', true); return; }
    if (new Set(models).size !== models.length) { toast('存在重复的模型名', true); return; }
    if (!keys.length) { toast('请至少输入一个 Key', true); return; }
    if (new Set(keys).size !== keys.length) { toast('存在重复的 Key', true); return; }

    $('pool-empty').style.display = 'none';
    const created = [];
    let n = 0;
    for (const model of models) {
      for (const key of keys) {
        const id = uniqueWorkerId(model, '');
        const item = makePoolItem({
          id, model, endpoint, key,
          profile: { id: pid, values: {} }, off: false, concurrency: 1, preserve: true,
        }, { unsaved: true, modified: true });
        POOL_ITEMS.push(item);
        created.push(item);
        n += 1;
      }
    }
    markPoolDirty(true);
    renderPoolList();
    if ($('bulk-autotest') && $('bulk-autotest').checked) {
      $('bulk-hint').textContent = '已生成 ' + n + ' 个（自动测试中…），记得点「保存端点池」';
      toast('已添加 ' + n + ' 个端点，正在逐个测试');
      let okCount = 0;
      for (const item of created) {
        const r = await testPoolItem(item._uid);
        if (r && r.ok) okCount += 1;
      }
      $('bulk-hint').textContent = '已生成 ' + n + ' 个，测试通过 ' + okCount + ' / ' + n + '；记得点「保存端点池」';
    } else {
      $('bulk-hint').textContent = '已生成 ' + n + ' 个端点（可按需点击胶囊测试），记得点「保存端点池」';
      toast('已添加 ' + n + ' 个端点，记得点「保存端点池」');
    }
  });

  $('pool-save').addEventListener('click', async () => {
    try {
      const list = collectWorkers();
      const off = {};
      for (const w of list) off[w.id] = w.off === true;
      const enabledIds = new Set(list.filter((w) => !w.off).map((w) => w.id));
      const oldTr = $('llm-worker') ? $('llm-worker').value : '';
      const oldAg = $('ag-worker') ? $('ag-worker').value : '';
      const oldWsLanes = (typeof WS === 'object' && WS && WS.config && Array.isArray(WS.config.lanes))
        ? WS.config.lanes.map((l) => l && l.workerId).filter((id) => id && id !== '__pool__')
        : [];
      await post('/settings', { workers: list, workerOff: off });
      markPoolDirty(false);
      await loadSettings({ skipPool: false });
      if (Array.isArray(WS_WORKER_SIGS)) WS_WORKER_SIGS.fill('');
      if (typeof wsRefresh === 'function') wsRefresh();
      const fellBack = (oldTr && !enabledIds.has(oldTr))
        || (oldAg && !enabledIds.has(oldAg))
        || oldWsLanes.some((id) => !enabledIds.has(id));
      toast(fellBack ? '端点池已保存；停用/移除端点的选择已自动回退' : '端点池已保存并生效');
    } catch (e) { toast(e.message, true); }
  });

  $('ag-llm-save').addEventListener('click', async () => {
    try {
      await post('/settings', { agent: {
        llm: {
          workerId: $('ag-worker').value,
          maxInFlight: Math.max(0, Math.floor(Number($('ag-max').value) || 0)),
          rpm: Number($('ag-rpm').value) || 0,
          transportRetries: Number($('ag-retries').value) || 0,
          maxPromptChars: Number($('ag-prompt').value) || 12000,
          strictPrompt: $('ag-strict').checked,
        },
        autoResume: {
          enabled: $('ag-auto-resume').checked,
          initialDelayMs: Math.max(1, Math.round((Number($('ag-resume-initial').value) || 5) * 1000)),
          maxDelayMs: Math.max(1, Math.round((Number($('ag-resume-max').value) || 300) * 1000)),
          maxAttempts: Math.max(0, Math.floor(Number($('ag-resume-attempts').value) || 0)),
        },
      } });
      markSettingsDirty('agentLlm', false);
      toast('Agent 设置已保存并生效');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'agentLlm' });
    } catch (e) { toast(e.message, true); }
  });

  $('settings-save').addEventListener('click', async () => {
    try {
      await post('/settings', { llm: {
        workerId: $('llm-worker').value,
        maxInFlight: Math.max(0, Math.floor(Number($('llm-max').value) || 0)),
        rpm: Number($('llm-rpm').value) || 0,
        transportRetries: Number($('llm-retries').value) || 0,
        maxPromptChars: Number($('llm-prompt').value) || 12000,
        strictPrompt: $('llm-strict').checked,
      } });
      markSettingsDirty('translate', false);
      toast('设置已保存并生效');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'translate' });
    } catch (e) { toast(e.message, true); }
  });

  $('agent-budget-save').addEventListener('click', async () => {
    try {
      await post('/settings', { agent: {
        approvalMode: $('ag-auto-mode').checked ? 'auto' : 'manual',
        questionDefaultFirst: $('ag-ask-default').checked,
        maxSteps: Number($('ag-steps').value) || 24,
        toolResultMaxChars: Number($('ag-toolmax').value) || 12000,
        maxContextTokens: Number($('ag-ctx').value) || 200000,
        compactThresholdTokens: Number($('ag-compact').value) || 120000,
        keepRecentMessages: Number($('ag-keep').value) || 12,
      } });
      markSettingsDirty('agentBudget', false);
      const agAuto = $('agent-auto');
      if (agAuto) agAuto.checked = $('ag-auto-mode').checked;
      toast('助手参数已保存并生效');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'agentBudget' });
    } catch (e) { toast(e.message, true); }
  });

  $('site-conn-save').addEventListener('click', async () => {
    const val = $('set-origin').value.trim();
    if (!isValidHttpUrl(val)) { toast('origin 不合法（须为 http:// 或 https://）', true); $('set-origin').focus(); return; }
    const n = Math.max(0, Math.min(8, Math.floor(Number($('site-retries').value) || 0)));
    try {
      await post('/settings', { origin: val, site: { retries: n } });
      markSettingsDirty('siteConn', false);
      toast('站点连接设置已保存（重试 ' + n + ' 次，立即生效）');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'siteConn' });
    } catch (e) { toast(e.message, true); }
  });

  $('conn-save').addEventListener('click', async () => {
    const rawPort = $('conn-port').value.trim();
    const portNum = Number(rawPort);
    if (!rawPort || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      toast('默认端口必须是 1–65535 之间的整数', true);
      $('conn-port').focus();
      return;
    }
    try {
      const origins = $('conn-origins').value.split('\n').map((x) => x.trim()).filter(Boolean);
      await post('/settings', { serve: { port: portNum, origins } });
      markSettingsDirty('conn', false);
      toast('连接设置已保存（端口重启后生效）');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'conn' });
    } catch (e) { toast(e.message, true); }
  });

  $('token-save').addEventListener('click', async () => {
    try {
      const tok = $('set-token').value.trim();
      if (!tok) { toast('token 为空', true); return; }
      await post('/auth', { token: tok });
      $('set-token').value = '';
      toast('token 已保存');
      loadSettings({ skipPool: POOL_DIRTY });
    } catch (e) { toast(e.message, true); }
  });

  $('auth-auto').addEventListener('change', async () => {
    const on = $('auth-auto').checked;
    try {
      await post('/auth/config', { autoRefresh: on });
      toast('自动续期已' + (on ? '开启' : '关闭'));
    } catch (e) { toast(e.message, true); }
    loadSettings({ skipPool: POOL_DIRTY });
  });
  $('auth-login').addEventListener('click', async () => {
    try {
      const username = $('auth-username').value.trim();
      const password = $('auth-password').value;
      const r = await post('/auth/login', { username, password, autoRefresh: $('auth-auto').checked });
      $('auth-password').value = '';
      toast('登录成功 · token 有效至 ' + fmtTime(r.tokenExp));
      loadSettings({ skipPool: POOL_DIRTY });
    } catch (e) { toast(e.message, true); loadSettings({ skipPool: POOL_DIRTY }); }
  });
  $('auth-refresh').addEventListener('click', async () => {
    try {
      const r = await post('/auth/refresh', {});
      toast('已刷新 · token 有效至 ' + fmtTime(r.tokenExp));
      loadSettings({ skipPool: POOL_DIRTY });
    } catch (e) { toast(e.message, true); loadSettings({ skipPool: POOL_DIRTY }); }
  });
  $('auth-clear').addEventListener('click', async () => {
    try {
      await post('/auth/clear', {});
      $('auth-password').value = '';
      toast('已清除用户名/密码/refresh token（access token 未动）');
      loadSettings({ skipPool: POOL_DIRTY });
    } catch (e) { toast(e.message, true); }
  });

  $('crawler-save').addEventListener('click', async () => {
    try {
      const r = await post('/crawler/config', {
        modulePath: $('crawler-path').value.trim(),
        transport: $('crawler-transport').value,
      });
      markSettingsDirty('crawler', false);
      toast(r.crawler && r.crawler.loaded ? '爬虫已加载（' + (r.crawler.providers || []).length + ' 源站）' : '配置已保存，但爬虫未加载');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'crawler' });
    } catch (e) { toast(e.message, true); loadSettings({ skipPool: POOL_DIRTY }); }
  });
  $('crawler-reload').addEventListener('click', async () => {
    try {
      const r = await post('/crawler/reload', {});
      toast(r.crawler && r.crawler.loaded ? '爬虫已重新加载' : '重新加载完成（仍未加载）');
      loadSettings({ skipPool: POOL_DIRTY });
    } catch (e) { toast(e.message, true); loadSettings({ skipPool: POOL_DIRTY }); }
  });

  $('tx-ctx-save').addEventListener('click', async () => {
    try {
      const clamp = (el) => Math.max(0, Math.min(20, Math.floor(Number(el.value) || 0)));
      const before = clamp($('tx-ctx-before'));
      const after = clamp($('tx-ctx-after'));
      await post('/settings', { translate: { contextBefore: before, contextAfter: after } });
      markSettingsDirty('txCtx', false);
      toast('翻译上下文已保存（上文 ' + before + ' 行 / 下文 ' + after + ' 行，下一轮翻译生效）');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'txCtx' });
    } catch (e) { toast(e.message, true); }
  });

  $('token-sync').addEventListener('click', () => requestTokenSync({ btn: $('token-sync'), hint: $('token-sync-hint') }));

  $('proxy-save').addEventListener('click', async () => {
    const enabled = $('proxy-enable').checked;
    const url = $('proxy-url').value.trim();
    if ((enabled || url) && !isValidHttpUrl(url)) {
      toast('代理地址不合法（须为 http:// 或 https://）', true);
      $('proxy-url').focus();
      return;
    }
    try {
      await post('/settings', { proxy: {
        enabled: enabled,
        url: url,
        noProxy: $('proxy-noproxy').value.trim(),
        curlFallback: $('proxy-curlfallback').checked,
      } });
      markSettingsDirty('proxy', false);
      toast('代理设置已保存并生效');
      loadSettings({ skipPool: POOL_DIRTY, forceGroup: 'proxy' });
    } catch (e) { toast(e.message, true); }
  });

  $('proxy-test').addEventListener('click', async () => {
    const url = $('proxy-url').value.trim();
    if (url && !isValidHttpUrl(url)) {
      toast('代理地址不合法（须为 http:// 或 https://）', true);
      $('proxy-url').focus();
      return;
    }
    try {
      const out = $('proxy-test-result') || $('proxy-info');
      if (out) out.textContent = '测试中…（直连 / 代理，各 8s 超时）';
      const r = await post('/proxy/test', { proxy: {
        enabled: true,
        url: url,
        noProxy: $('proxy-noproxy').value.trim(),
        curlFallback: $('proxy-curlfallback') ? $('proxy-curlfallback').checked : true,
      } });
      const fmt = (x) => (x && x.ok) ? ('HTTP ' + x.status + ' · ' + x.ms + 'ms') : ('失败：' + ((x && x.error) || '未知'));
      if (out) {
        out.textContent = '本次测试（' + r.target + '，curl 兜底 ' + (r.curlFallback ? '开' : '关') + '）→ 直连：' + fmt(r.direct) + ' ／ 代理：' + fmt(r.proxied);
      }
    } catch (e) { toast(e.message, true); }
  });
}
