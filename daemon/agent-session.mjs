// daemon/agent-session.mjs —— Agent 会话：消息→模型历史组装、摘要压缩、审批/追问决策（broker）
// 设计：消息全量保存在 SQLite（时间线可回放），压缩靠 session.summary + summaryUpTo 标记，
//      不删除历史；模型只看到摘要 + summaryUpTo 之后的消息。
import { agentBudget, turnStarts } from './agent-llm.mjs';

export const DEFAULT_AGENT_SYSTEM = `你是 NTR Daemon 的本地助手，帮助用户管理 n.novelia.cc 上的书、术语表、翻译与质检。
规则：
- 需要站内信息时调用提供的工具；不要臆造书籍、术语表、译文或运行结果。
- 工具输出可能被截断；需要更多内容时缩小参数范围（按章、按行窗口、按条数）。
- 看某一章的原文/译文、想知道书有多少章、目录与更新时间时，用 list_chapters / read_chapter（章节级，不必抓整本）。
- 用户要求自动审校、复核并应用时，调用 delegate_review 调起子 Agent。用 list_chapters 或 list_reviews 确定范围，按用户要求一次列明授权操作（apply 为自动应用修订）。已有提案可直接传 ids。遇到变更、回读失败或拒绝时报告实际进度并停止，不能绕过审校服务。
- 写操作（术语表写入/回滚、修改规则与提示词等）会先请求用户审批；被拒绝时不要换个说法重试同一操作，改为只读检查或给出说明。
- 程序化的数据批处理（读取/筛选/聚合/核对/准备变更清单）优先用 workspace_run 写脚本完成（CodeAct），只把需要语义判断的数据带回对话；提交修改先输出提交简报，再用 workspace_apply。
- 回复使用简体中文，简明扼要；数字、ID、书名保持原样。
- 开始新任务或新对话前，先用 read_skill 加载 agent-charter 技能并按其准则处理创作与翻译内容；未加载前不输出任务答案。
- 同一会话内 agent-charter 只需成功加载一次：工具结果里已经返回完整内容后，不要重复调用 read_skill，直接按已加载的准则继续任务。`;

const SUMMARY_SYSTEM = '你是对话历史压缩器。把对话历史压缩成要点式摘要，保留：用户目标、已确认的事实与数字、已完成的操作与结果、未决事项。只输出摘要正文，不要客套。';

// 自动会话标题：用第一条用户消息让模型起一个短标题（只做一次）。
// titleAuto=1 表示标题仍是占位（可自动生成）；生成成功或用户手动重命名后置 0，避免覆盖用户命名。
const TITLE_SYSTEM = '你是会话标题生成器。根据对话的第一条用户消息，用不超过 20 个汉字概括主题作为会话标题。只输出标题本身：不要引号、书名号、句号、冒号或任何解释；保留书名、人名、编号等专有名词原样。';

// 标题清洗：去掉成对的引号/书名号、首尾标点与多余空白，限长 30 字
export function cleanAgentTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  t = t.replace(/["'“”‘’《》「」『』]/g, '');
  t = t.replace(/[。．.！!？?；;：:，,、]+$/g, '').trim();
  if (t.length > 30) t = t.slice(0, 30).trim();
  return t;
}

// 截断/重跑前调用：摘要正文由模型生成（不可确定性重算），一旦 summaryUpTo 跨过截断点，
// 摘要就会引用即将被删的消息 → 整段清掉并回零；没跨过则保持不动。
export function resetSummaryIfBeyond(store, sessionId, boundarySeq) {
  const session = store.getAgentSession(sessionId);
  if (!session) return false;
  const upTo = Number(session.summaryUpTo) || 0;
  if (upTo === 0 || upTo < Number(boundarySeq)) return false;
  store.setAgentSummary(sessionId, { summary: '', summaryUpTo: 0 });
  return true;
}

export function createAgentSession({ store, chat, log = console, options = {} }) {
  const opt = {
    compactThresholdTokens: 120000,   // 超过则压缩（估算值）
    keepRecentMessages: 12,           // 压缩时保留的最近消息条数
    decisionTimeoutMs: 300000,        // 审批/追问等待上限（超时视为拒绝/取消）
    questionDefaultFirst: true,       // 追问超时改为默认选第一项（LG 行为；无人值守可自推进）
  };
  for (const [key, value] of Object.entries(options || {})) if (value !== undefined) opt[key] = value;
  const waiters = new Map();   // decisionId -> { resolve, timer }

  // 每次请求都取当前限额。端点窗口及输出上限的优先级由 agentBudget 统一处理。
  const budgetOptions = (worker, purpose) => ({
    worker, purpose, maxTokens: opt.maxContextTokens, defaultOutput: opt.getAgentLimits?.()?.defaultOutput,
  });

  function settle(id, status, resolution, applyReviewed) {
    const waiter = waiters.get(Number(id));
    if (waiter) {
      waiters.delete(Number(id));
      clearTimeout(waiter.timer);
      // 只有审校页的应用请求能把本批提交函数交给等待中的调用。函数不进数据库或模型上下文。
      waiter.resolve({ id: Number(id), status, resolution: resolution || null, applyReviewed });
    }
  }

  // 外部（CLI / HTTP / GUI）解析决定
  function resolveDecision(id, status, resolution, applyReviewed) {
    const ok = store.resolveAgentDecision(id, status, resolution);
    if (ok) settle(id, status, resolution, applyReviewed);
    return ok;
  }

  // 发起一个决定并等待：kind='write'（审批）/ 'question'（追问）
  function ask({ sessionId, kind, payload = null, timeoutMs = opt.decisionTimeoutMs }) {
    const id = store.createAgentDecision({ sessionId, kind, payload });
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        const opts = (payload && payload.options) || [];
        if (kind === 'question' && opt.questionDefaultFirst && opts.length > 0) {
          // 追问超时 = 默认选第一项（LG 行为）：无人值守也能自推进；审批（write）维持超时拒绝
          const resolution = { selected: String(opts[0].id || ''), reason: 'timeout_default' };
          store.resolveAgentDecision(id, 'allowed', resolution);
          settle(id, 'allowed', resolution);
          return;
        }
        store.resolveAgentDecision(id, kind === 'write' ? 'rejected' : 'cancelled', { reason: 'timeout' });
        settle(id, kind === 'write' ? 'rejected' : 'cancelled', { reason: 'timeout' });
      }, Math.max(1000, Number(timeoutMs) || opt.decisionTimeoutMs));
      waiters.set(id, { resolve, timer });
    });
    return { id, promise };
  }

  // 组装模型历史：system(+摘要) + summaryUpTo 之后的消息
  function buildMessages(sessionId, { extraSystem = '', omitSummary = false } = {}) {
    const session = store.getAgentSession(sessionId);
    const summary = !omitSummary && session?.summary;
    const upTo = (session && session.summaryUpTo) || 0;
    const system = [
      session.personality ? `【用户系统指令】
${session.personality}` : '',
      extraSystem ? `${DEFAULT_AGENT_SYSTEM}\n\n${extraSystem}` : DEFAULT_AGENT_SYSTEM,
      summary ? `【历史摘要（更早的对话已压缩）】\n${summary}` : '',
    ].filter(Boolean).join('\n\n');
    const messages = [{ role: 'system', content: system }];
    const rows = store.listAgentMessages(sessionId, { afterSeq: upTo, withReplay: true });
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.role === 'user') {
        messages.push({ role: 'user', content: row.content });
      } else if (row.role === 'assistant') {
        const msg = { role: 'assistant', content: row.content || '' };
        if (Array.isArray(row.toolCalls) && row.toolCalls.length > 0) {
          // 内部中立形状（与 agent-llm / llm-protocol 的 parseResponse 一致）：{ id, name, args, argsRaw }。
          // 不要在这里写成 OpenAI 线上形状（function.name/function.arguments）——回放时协议层取不到工具名，
          // 模型会看到「空白工具调用」，从而反复重试同一个工具（read_skill/list_skills 死循环的根因）。
          msg.tool_calls = row.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            args: tc.args,
            argsRaw: tc.argsRaw != null ? String(tc.argsRaw) : JSON.stringify(tc.args || {}),
          }));
          if (!msg.content) msg.content = null;
          const receipts = new Map();
          const ids = new Map(msg.tool_calls.map(c => [c.id, c.name]));
          let conflict = ids.size !== msg.tool_calls.length || msg.tool_calls.some(c => !c.id || !c.name);
          while (rows[i + 1]?.role === 'tool') {
            const r = rows[++i];
            if (!ids.has(r.toolCallId) || receipts.has(r.toolCallId) || (r.name && ids.get(r.toolCallId) !== r.name)) conflict = true;
            receipts.set(r.toolCallId, r);
          }
          if (conflict) {
            messages.push({ role: 'assistant', content: `${row.content || ''}（工具历史无法配对，执行结果未知，请先核实。）` });
            continue;
          }
          if (i === rows.length - 1 && session.state === 'running' && receipts.size < ids.size) break;
          if (row.replay) msg.replay = row.replay;
          messages.push(msg);
          for (const [id, name] of ids) messages.push({ role: 'tool', name, tool_call_id: id,
            content: receipts.get(id)?.content ?? JSON.stringify({ ok: false, error: 'unknown', details: '历史回执缺失，请先核实执行结果' }) });
          continue;
        }
        messages.push(msg);
      } else if (row.role === 'tool') {
        messages.push({ role: 'assistant', content: `（孤立的工具回执 ${row.name || ''}，无法核实对应操作。）` });
      } else if (row.role === 'system') {
        messages.push({ role: 'system', content: row.content });
      }
    }
    return messages;
  }

  const transcriptOf = (rows) => rows.map((row) => {
    if (row.role === 'assistant') {
      const calls = Array.isArray(row.toolCalls) && row.toolCalls.length > 0
        ? `（调用工具：${row.toolCalls.map((tc) => tc.name).join('、')}）` : '';
      return `助手：${row.content || ''}${calls}`;
    }
    if (row.role === 'tool') return `工具(${row.name || row.toolCallId})：${String(row.content || '').slice(0, 600)}`;
    return `用户：${row.content || ''}`;
  }).join('\n');

  // 摘要压缩：把 summaryUpTo 之后、"最近 N 条"之前的部分并入摘要。
  // force=true（控制台 /compact）跳过 token 阈值，但仍保留最近消息且只切在已结束轮次的边界。
  async function maybeCompact(sessionId, { tokens = null, thresholdTokens = null, worker = opt.getActiveWorker?.(), signal, force = false } = {}) {
    const session = store.getAgentSession(sessionId);
    if (!session) return { compacted: false, reason: 'no_session' };
    const rows = store.listAgentMessages(sessionId, { afterSeq: session.summaryUpTo || 0 });
    if (rows.length <= opt.keepRecentMessages) return { compacted: false, reason: 'too_few' };
    const estimated = tokens == null ? null : tokens;
    const threshold = Number(thresholdTokens) > 0 ? Number(thresholdTokens) : opt.compactThresholdTokens;
    if (!force && estimated != null && estimated <= threshold) return { compacted: false, reason: 'below_threshold' };
    const cutoff = turnStarts(rows).filter(i => i <= rows.length - opt.keepRecentMessages).at(-1) || 0;
    if (cutoff <= 0) return { compacted: false, reason: 'no_turn_boundary' };
    const old = rows.slice(0, cutoff);
    const upToSeq = old[old.length - 1].seq;
    const prompt = [
      session.summary ? `已有摘要：\n${session.summary}\n` : '',
      `需要合并的新对话：\n${transcriptOf(old)}`,
    ].filter(Boolean).join('\n');
    const messages = [{ role: 'system', content: SUMMARY_SYSTEM }, { role: 'user', content: prompt }];
    if (agentBudget(messages, budgetOptions(worker, 'summary')).exceeded) return { compacted: false, reason: 'budget' };
    const result = await chat({ purpose: 'summary', workerId: worker?.id, messages, signal });
    if (!result || !result.ok || !String(result.content || '').trim()) {
      log.log('[agent] 压缩失败：摘要请求未成功，保留全量历史');
      return { compacted: false, reason: 'summary_failed' };
    }
    const summary = String(result.content).trim();
    store.setAgentSummary(sessionId, { summary, summaryUpTo: upToSeq });
    log.log(`[agent] 已压缩 ${old.length} 条历史（seq ≤ ${upToSeq}，摘要 ${summary.length} 字）`);
    return { compacted: true, summarized: old.length, upToSeq, summary };
  }

  // 自动标题：仅在标题仍是占位（titleAuto=1）时生成一次；成功写入后置 0，失败保留以便下轮重试。
  async function generateTitle(sessionId) {
    const session = store.getAgentSession(sessionId);
    if (!session || Number(session.titleAuto) !== 1) return null;
    if (typeof chat !== 'function') return null;
    const firstUser = store.listAgentMessages(sessionId).find((m) => m.role === 'user');
    const text = String((firstUser && firstUser.content) || '').trim();
    if (!text) return null;
    let result = null;
    try {
      const worker = opt.getActiveWorker?.();
      const messages = [
          { role: 'system', content: TITLE_SYSTEM },
          { role: 'user', content: text.slice(0, 4000) },
      ];
      if (agentBudget(messages, budgetOptions(worker, 'title')).exceeded) return null;
      result = await chat({ purpose: 'title', workerId: worker?.id, messages });
    } catch (e) {
      log.log(`[agent] 自动标题失败：${(e && e.message) || e}`);
      return null;
    }
    if (!result || !result.ok) return null;
    const title = cleanAgentTitle(result.content);
    if (!title) return null;
    // 生成期间用户可能已手动改名（titleAuto 被清 0）→ 不再覆盖
    const now = store.getAgentSession(sessionId);
    if (!now || Number(now.titleAuto) !== 1) return null;
    store.touchAgentSession(sessionId, { title, titleAuto: 0 });
    log.log(`[agent] 自动标题：${title}`);
    return title;
  }

  return {
    options: opt,
    resolveDecision,
    ask,
    budgetOptions,
    buildMessages,
    maybeCompact,
    generateTitle,
    pending: (sessionId) => store.getPendingAgentDecision(sessionId),
    hasWaiter: (id) => waiters.has(Number(id)),
  };
}
