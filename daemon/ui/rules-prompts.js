// daemon/ui/rules-prompts.js —— 规则管理（预设/替换）与 3 域提示词/记忆/技能面板
const RULE_KIND_ZH = {
  post_replacement: '后替换',
  pre_replacement: '前替换',
  text_preserve: '保护',
};

async function loadRules() {
  try {
    const data = await api('/rules?book=' + encodeURIComponent(PROJECT));
    const tp = data.textPreserve || {};
    const counts = {};
    (tp.presets || []).forEach((p) => { counts[p.name] = p.count; });
    const sel = $('preset-select');
    if (sel) {
      sel.innerHTML = ['base', 'kag', 'renpy', 'rpgmaker', 'wolf', 'none'].map((n) =>
        '<option value="' + n + '"' + (n === (tp.preset || 'base') ? ' selected' : '') + '>' + n + (counts[n] ? '（' + counts[n] + ' 条）' : '') + '</option>').join('');
      $('preset-hint').textContent = '当前生效：' + (tp.preset || 'base') + '。预设条目为内置只读（不占规则表）；base 恒用，none = 完全关闭预设。';
    }
    setPresetDirty(false);
    $('rules-table').innerHTML = '<div class="muted" style="margin-bottom:4px">展示：全局 + ' + (PROJECT ? '当前项目' : '通用视角仅全局；在侧栏选项目后可看项目覆盖') + '</div>' +
      '<table><tr><th>id</th><th>状态</th><th>类型</th><th>匹配</th><th>替换</th><th>选项</th><th>优先级</th><th>来源</th><th>操作</th></tr>' +
      (data.rules || []).map((r) => '<tr><td>' + r.id + '</td><td>' + (r.enabled ? '<span class="ok">✓ 启用</span>' : '<span class="muted">停用</span>') + '</td><td>' + esc(RULE_KIND_ZH[r.kind] || r.kind) + '</td><td><code>' + esc(r.pattern) + '</code></td><td>' + esc(r.replacement) + '</td><td>' + (r.regex ? '正则 ' : '') + (r.case_sensitive ? '区分大小写' : '') + '</td><td>' + r.priority + '</td><td>' + (r.bookKey ? '<span class="ok">项目</span> ' + esc(r.bookKey.slice(0, 16)) : '全局') + '</td>' +
        '<td><button class="btn ghost" data-toggle="' + r.id + '" data-on="' + (r.enabled ? 1 : 0) + '">' + (r.enabled ? '禁用' : '启用') + '</button> ' +
        '<button class="btn danger" data-del="' + r.id + '">删除</button></td></tr>').join('') + '</table>';
    document.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      try { await post('/rules', { action: 'toggle', id: Number(b.dataset.toggle), enabled: b.dataset.on !== '1' }); loadRules(); } catch (e) { toast(e.message, true); }
    }));
    document.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('确认删除规则 #' + b.dataset.del + '？')) return;
      try { await post('/rules', { action: 'delete', id: Number(b.dataset.del) }); toast('规则已删除'); loadRules(); } catch (e) { toast(e.message, true); }
    }));
  } catch (e) { toast(e.message, true); }
}

// ---- 提示词页 3 域：1. 全局 Skill / 2. 全局或单书记忆 / 3. 全局或单书提示词覆盖 ----
let PROMPT_DEFAULTS = {};
let PM_SKILLS_CACHE = [];
let PM_SKILL_EDIT = null;

function pmSkillWritable(name) {
  return ((PM_SKILLS_CACHE || []).find((s) => s.name === name) || {}).writable === true;
}

function pmRenderSkillViewHead(name, relPath) {
  const head = $('pm-skill-view-head');
  if (!head) return;
  head.textContent = '';
  const label = document.createElement('b');
  label.textContent = name + '/' + relPath;
  head.appendChild(label);
  if (!pmSkillWritable(name)) {
    const ro = document.createElement('span');
    ro.className = 'muted';
    ro.textContent = '（内置，只读）';
    head.appendChild(ro);
    return;
  }
  const editBtn = document.createElement('button');
  editBtn.className = 'btn ghost';
  editBtn.textContent = '编辑';
  editBtn.addEventListener('click', () => {
    $('pm-skill-view').style.display = 'none';
    $('pm-skill-editor').style.display = 'block';
    $('pm-skill-edit-text').value = PM_SKILL_EDIT ? PM_SKILL_EDIT.content : '';
    $('pm-skill-edit-text').focus();
  });
  head.appendChild(editBtn);
  if (relPath !== 'SKILL.md') {
    const delFile = document.createElement('button');
    delFile.className = 'btn ghost';
    delFile.textContent = '删除此文件';
    delFile.addEventListener('click', async () => {
      if (!confirm('删除 ' + name + '/' + relPath + '？')) return;
      try {
        await post('/agent/skill/delete', { name, path: relPath });
        toast('文件已删除');
        SKILL_DIRTY = false;
        syncPromptsDirty();
        await loadPromptsSkills();
        pmOpenSkillFile(name, 'SKILL.md');
      } catch (e) { toast(e.message, true); }
    });
    head.appendChild(delFile);
  }
  const delSkill = document.createElement('button');
  delSkill.className = 'btn danger';
  delSkill.textContent = '删除技能';
  delSkill.addEventListener('click', async () => {
    if (!confirm('删除整个技能 ' + name + '（含全部文件）？')) return;
    try {
      await post('/agent/skill/delete', { name });
      toast('技能已删除');
      $('pm-skill-viewbox').style.display = 'none';
      SKILL_DIRTY = false;
      syncPromptsDirty();
      await loadPromptsSkills();
    } catch (e) { toast(e.message, true); }
  });
  head.appendChild(delSkill);
}

async function pmOpenSkillFile(name, relPath) {
  const box = $('pm-skill-viewbox');
  const view = $('pm-skill-view');
  if (!box || !view) return;
  $('pm-skill-editor').style.display = 'none';
  view.style.display = 'block';
  box.style.display = 'block';
  view.textContent = '加载中…';
  try {
    const r = await api('/agent/skill/file?name=' + encodeURIComponent(name) + '&path=' + encodeURIComponent(relPath));
    PM_SKILL_EDIT = { name, path: r.path, content: r.content };
    pmRenderSkillViewHead(name, r.path);
    view.textContent = (r.truncated ? '（内容过长，已截断到前 100000 字）' : '') + r.content;
  } catch (e) { view.textContent = '读取失败：' + e.message; }
}

async function loadPromptsSkills() {
  const list = $('pm-skills-list');
  if (!list) return;
  list.innerHTML = '<div class="muted">加载中…</div>';
  try {
    const res = await api('/agent/skills');
    const skills = res.skills || [];
    PM_SKILLS_CACHE = skills;
    if (typeof AGENT_SKILLS !== 'undefined') AGENT_SKILLS = skills;
    if (skills.length === 0) { list.textContent = '技能目录为空'; return; }
    list.textContent = '';
    for (const s of skills) {
      const row = document.createElement('div');
      row.className = 'skill-row';
      const head = document.createElement('div');
      const name = document.createElement('b');
      name.textContent = s.name;
      head.appendChild(name);
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = s.source === 'user' ? '用户' : '内置';
      if (s.source === 'user') badge.style.fontWeight = '700';
      head.appendChild(badge);
      if (s.hidden) {
        const h = document.createElement('span');
        h.className = 'badge';
        h.textContent = '隐藏';
        head.appendChild(h);
      }
      row.appendChild(head);
      if (s.description) {
        const d = document.createElement('div');
        d.className = 'muted';
        d.textContent = s.description;
        row.appendChild(d);
      }
      const files = document.createElement('div');
      files.className = 'skill-files';
      for (const f of (s.files || [])) {
        const chip = document.createElement('span');
        chip.className = 'skill-file';
        chip.textContent = f;
        chip.addEventListener('click', (ev) => { ev.stopPropagation(); pmOpenSkillFile(s.name, f); });
        files.appendChild(chip);
      }
      row.appendChild(files);
      row.addEventListener('click', () => {
        const open = row.classList.contains('open');
        list.querySelectorAll('.skill-row').forEach((r) => r.classList.remove('open', 'sel'));
        if (!open) row.classList.add('open', 'sel');
        $('pm-skill-viewbox').style.display = 'none';
      });
      list.appendChild(row);
    }
  } catch (e) { list.textContent = '读取技能失败：' + e.message; }
}

const MEMORY_INJECT_LIMIT = 8000;
function updateMemoryCount(textEl, countEl) {
  if (!textEl || !countEl) return;
  const len = String(textEl.value || '').length;
  const over = len > MEMORY_INJECT_LIMIT;
  countEl.className = over ? 'warn' : 'muted';
  countEl.textContent = over
    ? (len + ' / ' + MEMORY_INJECT_LIMIT + ' 字（超出部分注入时截断）')
    : (len + ' / ' + MEMORY_INJECT_LIMIT + ' 字');
}
function updateAllMemoryCounts() {
  updateMemoryCount($('mem-global-text'), $('mem-global-count'));
  updateMemoryCount($('mem-book-text'), $('mem-book-count'));
}

async function loadPromptsMemory() {
  try {
    const data = await api('/agent/memory?book=' + encodeURIComponent(PROJECT));
    if ($('mem-global-text')) $('mem-global-text').value = data.global || '';
    if ($('mem-global-meta')) {
      $('mem-global-meta').textContent = (data.globalRow && data.globalRow.updateAt)
        ? ('更新于 ' + fmtTime(data.globalRow.updateAt))
        : '（空）';
    }
    const bookLabel = $('mem-book-label');
    const bookText = $('mem-book-text');
    const bookSave = $('mem-book-save');
    const bookClear = $('mem-book-clear');
    if (!PROJECT) {
      if (bookLabel) bookLabel.textContent = '（请先在侧栏选择一个项目）';
      if (bookText) { bookText.value = ''; bookText.disabled = true; }
      if (bookSave) bookSave.disabled = true;
      if (bookClear) bookClear.disabled = true;
    } else {
      const b = (STATE.books || []).find((x) => x.key === PROJECT);
      const title = (b && b.title) ? b.title.slice(0, 26) : PROJECT;
      if (bookLabel) bookLabel.textContent = '（' + title + (data.bookRow && data.bookRow.updateAt ? ' · 更新于 ' + fmtTime(data.bookRow.updateAt) : '') + '）';
      if (bookText) { bookText.disabled = false; bookText.value = data.book || ''; }
      if (bookSave) bookSave.disabled = false;
      if (bookClear) bookClear.disabled = false;
    }
    updateAllMemoryCounts();
  } catch (e) { toast('读取记忆失败：' + e.message, true); }
}

function promptTargetBook() {
  const scope = $('prompt-scope') ? $('prompt-scope').value : 'global';
  return (scope === 'project' && PROJECT) ? PROJECT : '';
}

async function loadPromptOverrides() {
  try {
    const scopeSel = $('prompt-scope');
    if (scopeSel) {
      const projOpt = scopeSel.querySelector('option[value="project"]');
      if (projOpt) {
        projOpt.disabled = !PROJECT;
        projOpt.textContent = PROJECT ? ('当前项目覆盖（' + PROJECT + '）') : '当前项目覆盖（未选项目）';
      }
      if (!PROJECT && scopeSel.value === 'project') scopeSel.value = 'global';
    }
    const targetBook = promptTargetBook();
    const data = await api('/prompts?book=' + encodeURIComponent(targetBook));
    PROMPT_DEFAULTS = data.defaults || {};
    if ($('prompt-scope-info')) {
      $('prompt-scope-info').textContent = targetBook
        ? ('当前编辑项目「' + targetBook + '」专属覆盖（空槽将回退到全局覆盖或默认）')
        : '当前编辑全局覆盖（所有未单独覆盖的项目共用）';
    }
    if ($('prompt-hint')) {
      $('prompt-hint').textContent = '协议段（代码注入，不可覆盖）：' + (data.formatRules || '') + '；默认模板渲染与站点镜像提示逐字一致。';
    }
    const allRows = data.rows || [];
    const scoped = new Map(allRows.filter((r) => (r.bookKey || '') === targetBook).map((r) => [r.slot, r.text]));
    const globalRows = new Map(allRows.filter((r) => (r.bookKey || '') === '').map((r) => [r.slot, r.text]));
    const slotMeta = {
      prefix: '前缀 (prefix)',
      base: '主指令 (base，非空时必须含 {format_rules})',
      thinking: '思考指引 (thinking，注入用户消息前)',
      suffix: '后缀 (suffix)',
    };
    $('prompt-fields').innerHTML = ['prefix', 'base', 'thinking', 'suffix'].map((slot) => {
      const val = scoped.get(slot) || '';
      const hasOverride = scoped.has(slot) && val.trim() !== '';
      const hasGlobalFallback = Boolean(targetBook) && globalRows.has(slot) && String(globalRows.get(slot) || '').trim() !== '';
      const statusText = hasOverride ? '已覆盖' : (hasGlobalFallback ? '继承全局覆盖' : '使用默认模板');
      const defVal = PROMPT_DEFAULTS[slot] || '（空）';
      return '<div class="prompt-slot">' +
        '<div class="prompt-slot-head"><b>' + esc(slotMeta[slot] || slot) + '</b>' +
        '<span class="ws-badge ' + (hasOverride ? 'ok' : '') + '">' + statusText + '</span>' +
        '<span style="flex:1"></span>' +
        '<button type="button" class="btn ghost" data-prompt-clear-slot="' + slot + '"' + (hasOverride ? '' : ' disabled') + '>清除此槽</button></div>' +
        '<textarea id="prompt-' + slot + '" placeholder="' + esc(String(PROMPT_DEFAULTS[slot] || '').slice(0, 120)) + '">' + esc(val) + '</textarea>' +
        '<details class="prompt-default-preview"><summary>查看默认模板（' + slot + '）</summary><pre>' + esc(defVal) + '</pre></details>' +
        '</div>';
    }).join('');
    $('prompt-fields').querySelectorAll('textarea').forEach((ta) => {
      ta.addEventListener('input', () => { PROMPT_TPL_DIRTY = true; syncPromptsDirty(); });
    });
    $('prompt-fields').querySelectorAll('[data-prompt-clear-slot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const slot = btn.dataset.promptClearSlot;
        if (!confirm('确认清除 ' + slot + ' 槽位覆盖？')) return;
        try {
          await post('/prompts', { action: 'clear', bookKey: targetBook, slot });
          PROMPT_TPL_DIRTY = false;
          syncPromptsDirty();
          toast('已清除 ' + slot + ' 覆盖');
          await loadPromptOverrides();
        } catch (e) { toast(e.message, true); }
      });
    });
  } catch (e) { toast(e.message, true); }
}

async function loadPromptsTab() {
  const tasks = [];
  if (!SKILL_DIRTY) tasks.push(loadPromptsSkills());
  if (!MEMORY_DIRTY) tasks.push(loadPromptsMemory());
  if (!PROMPT_TPL_DIRTY) tasks.push(loadPromptOverrides());
  await Promise.all(tasks);
}
const loadPrompts = loadPromptsTab;

function initRulesPromptsEvents() {
  $('preset-select').addEventListener('change', () => { setPresetDirty(true); });
  $('preset-save').addEventListener('click', async () => {
    try {
      await post('/settings', { textPreserve: { preset: $('preset-select').value } });
      setPresetDirty(false);
      toast('保护预设已保存并生效');
      loadRules();
    } catch (e) { toast(e.message, true); }
  });

  $('rule-add').addEventListener('click', async () => {
    try {
      await post('/rules', {
        action: 'add', kind: $('rule-kind').value, pattern: $('rule-pattern').value,
        replacement: $('rule-replacement').value, regex: $('rule-regex').checked,
        case_sensitive: $('rule-cs').checked, priority: Number($('rule-priority').value) || 100,
        bookKey: ($('rule-scope').value === 'global' || !PROJECT) ? '' : PROJECT,
      });
      $('rule-pattern').value = '';
      $('rule-replacement').value = '';
      toast('规则已添加');
      loadRules();
    } catch (e) { toast(e.message, true); }
  });

  $('pm-skills-refresh').addEventListener('click', () => loadPromptsSkills());
  $('pm-skill-new').addEventListener('click', () => {
    const form = $('pm-skill-create');
    form.style.display = form.style.display === 'block' ? 'none' : 'block';
    $('pm-skill-new-name').focus();
  });
  $('pm-skill-create-cancel').addEventListener('click', () => { $('pm-skill-create').style.display = 'none'; });
  $('pm-skill-create-save').addEventListener('click', async () => {
    try {
      await post('/agent/skill/create', { name: $('pm-skill-new-name').value.trim(), description: $('pm-skill-new-desc').value.trim() });
      toast('用户技能已创建');
      $('pm-skill-create').style.display = 'none';
      $('pm-skill-new-name').value = '';
      $('pm-skill-new-desc').value = '';
      await loadPromptsSkills();
    } catch (e) { toast(e.message, true); }
  });
  $('pm-skill-edit-text').addEventListener('input', () => { SKILL_DIRTY = true; syncPromptsDirty(); });
  $('pm-skill-edit-save').addEventListener('click', async () => {
    if (!PM_SKILL_EDIT) return;
    try {
      await post('/agent/skill/save', { name: PM_SKILL_EDIT.name, path: PM_SKILL_EDIT.path, content: $('pm-skill-edit-text').value });
      toast('技能文件已保存');
      PM_SKILL_EDIT.content = $('pm-skill-edit-text').value;
      SKILL_DIRTY = false;
      syncPromptsDirty();
      $('pm-skill-editor').style.display = 'none';
      $('pm-skill-view').style.display = 'block';
      $('pm-skill-view').textContent = PM_SKILL_EDIT.content;
    } catch (e) { toast(e.message, true); }
  });
  $('pm-skill-edit-cancel').addEventListener('click', () => {
    SKILL_DIRTY = false;
    syncPromptsDirty();
    $('pm-skill-editor').style.display = 'none';
    $('pm-skill-view').style.display = 'block';
  });

  $('mem-global-text').addEventListener('input', () => { MEMORY_DIRTY = true; syncPromptsDirty(); updateAllMemoryCounts(); });
  $('mem-book-text').addEventListener('input', () => { MEMORY_DIRTY = true; syncPromptsDirty(); updateAllMemoryCounts(); });

  $('mem-global-save').addEventListener('click', async () => {
    try {
      await post('/agent/memory', { bookKey: '', text: $('mem-global-text').value });
      MEMORY_DIRTY = false;
      syncPromptsDirty();
      toast('全局记忆已保存');
      await loadPromptsMemory();
    } catch (e) { toast(e.message, true); }
  });
  $('mem-global-clear').addEventListener('click', async () => {
    if (!confirm('确认清空全局记忆？')) return;
    try {
      await post('/agent/memory', { bookKey: '', action: 'clear' });
      MEMORY_DIRTY = false;
      syncPromptsDirty();
      toast('全局记忆已清空');
      await loadPromptsMemory();
    } catch (e) { toast(e.message, true); }
  });

  $('mem-book-save').addEventListener('click', async () => {
    if (!PROJECT) { toast('请先选择项目', true); return; }
    try {
      await post('/agent/memory', { bookKey: PROJECT, text: $('mem-book-text').value });
      MEMORY_DIRTY = false;
      syncPromptsDirty();
      toast('本书记忆已保存');
      await loadPromptsMemory();
    } catch (e) { toast(e.message, true); }
  });
  $('mem-book-clear').addEventListener('click', async () => {
    if (!PROJECT) { toast('请先选择项目', true); return; }
    if (!confirm('确认清空项目「' + PROJECT + '」的记忆？')) return;
    try {
      await post('/agent/memory', { bookKey: PROJECT, action: 'clear' });
      MEMORY_DIRTY = false;
      syncPromptsDirty();
      toast('本书记忆已清空');
      await loadPromptsMemory();
    } catch (e) { toast(e.message, true); }
  });

  let lastPromptScope = $('prompt-scope') ? $('prompt-scope').value : 'global';
  $('prompt-scope').addEventListener('change', () => {
    const next = $('prompt-scope').value;
    if (PROMPT_TPL_DIRTY && !confirm('当前提示词模板有未保存修改，切换作用域会丢弃未保存内容，确认继续？')) {
      $('prompt-scope').value = lastPromptScope;
      return;
    }
    lastPromptScope = next;
    PROMPT_TPL_DIRTY = false;
    syncPromptsDirty();
    loadPromptOverrides();
  });

  $('prompt-save').addEventListener('click', async () => {
    const baseEl = $('prompt-base');
    if (baseEl && baseEl.value.trim() !== '' && !baseEl.value.includes('{format_rules}')) {
      toast('base 模板非空时必须包含 {format_rules}', true);
      baseEl.focus();
      return;
    }
    const targetBook = promptTargetBook();
    try {
      for (const slot of ['prefix', 'base', 'thinking', 'suffix']) {
        const text = $('prompt-' + slot).value;
        if (text.trim() === '') await post('/prompts', { action: 'clear', bookKey: targetBook, slot });
        else await post('/prompts', { bookKey: targetBook, slot, text });
      }
      PROMPT_TPL_DIRTY = false;
      syncPromptsDirty();
      toast((targetBook ? '单书' : '全局') + '提示词覆盖已保存');
      await loadPromptOverrides();
    } catch (e) { toast(e.message, true); }
  });

  $('prompt-clear').addEventListener('click', async () => {
    const targetBook = promptTargetBook();
    if (!confirm('确认清除' + (targetBook ? ('项目「' + targetBook + '」') : '全局') + '的全部提示词覆盖并回退默认？')) return;
    try {
      await post('/prompts', { action: 'clear-all', bookKey: targetBook });
      PROMPT_TPL_DIRTY = false;
      syncPromptsDirty();
      toast('已清除覆盖（回退默认）');
      await loadPromptOverrides();
    } catch (e) { toast(e.message, true); }
  });
}
