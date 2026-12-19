// 临时 daemon 与 mock 种子同 .e2e-agent-ui.js（doing,set_prompt，手动审批）。
// cdp.mjs 在 /ui 上 evalf 本文件，刷新后再 evalf 一次。两阶段之间保持审批挂起。
const out = { checks: [], errors: [] };
const check = (label, ok) => out.checks.push({ label, ok: !!ok });
const wait = async (label, test) => {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > 15000) throw new Error('超时 ' + label);
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  check(label, true);
};
const el = id => document.getElementById(id);
const input = el('agent-input');
const rows = () => [...document.querySelectorAll('#agent-queue-list li')];
const users = () => AGENT.messages.filter(m => m.role === 'user').map(m => m.content);
const send = (message, enter = false) => {
  input.value = message;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (enter) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  else el('agent-send').click();
};
const key = 'e2e-agent-queue';
const saved = sessionStorage.getItem(key);
try {
  await wait('助手就绪', () => AGENT.cfg);
  if (!saved) {
    await agentSetSession('');
    const before = lastSessions.length;
    el('agent-auto').checked = false;
    send('第一条');
    send('第二条', true);
    send('取消这一条');
    input.value = '刚打好的草稿';
    await wait('新会话三连发，第一轮挂起时其余两条可见', () => AGENT.pending?.kind === 'write' && rows().length === 2);
    const session = AGENT.session;
    check('只创建一个会话，后写的草稿保留', lastSessions.length === before + 1 && input.value === '刚打好的草稿');
    check('发送按钮可用且提示排队', !el('agent-send').disabled && el('agent-send').title.includes('待发送'));
    check('只有已开始的第一条进入对话', users().join() === '第一条' && !el('agent-queue').hidden);
    send('第三条 <b>原文</b>', true);
    await wait('审批等待时 Enter 仍可排队', () => rows().length === 3);
    check('预览按原文显示', rows()[2].querySelector('summary').textContent === '第三条 <b>原文</b>' && !rows()[2].querySelector('b'));
    rows()[1].querySelector('button').click();
    await wait('只取消所选项', () => rows().length === 2 && rows()[1].textContent.includes('第三条'));
    send('@nope-skill 校验失败');
    input.value = '后写草稿';
    await wait('提交被拒时可取回，保留新输入', () => rows().length === 3 && rows()[2].textContent.includes('取回') && input.value === '后写草稿');
    input.value = '';
    rows()[2].querySelector('button').click();
    check('取回原文时不会发送', rows().length === 2 && input.value === '@nope-skill 校验失败');
    input.value = '';
    send('第四条');
    el('agent-new').click();
    await wait('切换后新会话不显示原队列', () => AGENT.session !== session && el('agent-queue').hidden && !AGENT.pending);
    const other = AGENT.session;
    await wait('侧栏显示原会话的待发数量', () => document.querySelector('[data-sid="' + session + '"]')?.textContent.includes('待发 3'));
    document.querySelector('[data-sid="' + session + '"]').click();
    await wait('切回恢复队列与原审批', () => AGENT.session === session && AGENT.pending && rows().length === 3);
    sessionStorage.setItem(key, JSON.stringify({ session, other, decision: AGENT.pending.id, ids: AGENT.queuedMessages.map(m => m.id) }));
  } else {
    const { session, other, decision, ids } = JSON.parse(saved);
    await wait('整页刷新后队列、原审批与会话不变', () => AGENT.session === session && AGENT.pending?.id === decision && rows().length === 3);
    check('刷新未重复提交', AGENT.queuedMessages.map(m => m.id).join() === ids.join() && users().length === 1);
    send('/stop');
    await wait('/stop 即时停止并保留三条待发消息', () => !AGENT.running && !AGENT.pending && rows().length === 3 && !el('agent-queue-resume').hidden);
    check('暂停时无额外用户消息', users().join() === '第一条' && el('agent-queue-hint').textContent.includes('暂停'));
    el('agent-queue-resume').click();
    await wait('继续后逐轮完成并收起队列', () => !AGENT.running && el('agent-queue').hidden && users().length === 4 && AGENT.messages.at(-1)?.role === 'assistant');
    check('取消项不回流，每条仅发送一次', users().join('|') === '第一条|第二条|第三条 <b>原文</b>|第四条');
    const snap = await api('/agent/snapshot?session=' + other);
    check('连发期间切换到的会话仍为空', !snap.running && !snap.messages.length && !snap.queuedMessages.length);
    for (const id of [session, other]) await post('/agent/session/delete', { session: id });
    await agentSetSession('');
    await agentInit();
    sessionStorage.removeItem(key);
  }
} catch (e) { out.errors.push(String(e.stack || e)); }
return JSON.stringify(out);
