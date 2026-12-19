// daemon/agent-loop.mjs —— Agent 主循环（规格见计划：LG Agent 契约层的零依赖重写）
// 一轮 = 用户消息 → [压缩/裁剪 → 模型 → 顺序派发工具 → 回填 tool 结果] × N → 无工具调用即结束。
// 终止条件：无工具调用 / 超步数 / 取消 / 模型失败 / 重复工具调用（同一轮内同工具同参数连续重复，防死循环）。
// 写类工具在 manual 模式下先创建审批决定并等待。
import {
  agentBudget, trimToBudget, DEFAULT_AGENT_AUTO_RESUME,
  normalizeAgentAutoResume, autoResumeDelayMs, isRetryableModelError,
} from './agent-llm.mjs';
import { createAgentSession } from './agent-session.mjs';
import { createToolRegistry, toolSchemas } from './agent-tools.mjs';

export const MEMORY_INJECT_LIMIT = 8000;

// 重复调用防护：同一轮内「工具名 + 参数」完全相同的调用——第一次正常执行，
// 第二次不执行、回填「已调用过」警告让模型纠正，第三次直接终止本轮（repeated_tool_call），
// 避免模型死循环反复调用同一工具（如反复 read_skill 同一技能）烧光步数。
const MAX_TOOL_REPEAT = 2;

// 工具调用签名：工具名 + 参数的稳定序列化（对象键排序），同逻辑参数的不同 JSON 写法视为同一次调用。
const stableStringify = (v) => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
};

const toolCallSig = (call) => {
  const name = String((call && call.name) || '');
  const raw = call && call.argsRaw != null ? String(call.argsRaw) : '';
  let args = call && call.args != null ? call.args : null;
  if (args == null) {
    try { args = JSON.parse(raw || '{}'); } catch { args = {}; }
  }
  return name + '|' + stableStringify(args);
};

// 自动重发等待：停止/取消时立即醒来，不把计时器留到超时。
const waitUnlessAborted = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(false); return; }
  const onAbort = () => { clearTimeout(timer); resolve(false); };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve(true);
  }, Math.max(0, Number(ms) || 0));
  signal?.addEventListener('abort', onAbort, { once: true });
});

const anySignal = (signals) => {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) { controller.abort(); break; }
    s.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
};

export function createAgentLoop({ store, chat, takeUsage = null, tools = [], log = console, options = {} }) {
  const opt = {
    maxSteps: 24,
    approvalMode: 'manual',       // manual | auto
    maxContextTokens: 200000,
    toolResultMaxChars: 12000,
    compactThresholdTokens: 120000,
    keepRecentMessages: 12,
    decisionTimeoutMs: 300000,
    questionDefaultFirst: true,     // 追问超时默认选第一项（LG 行为；可在设置页关闭）
    bookKey: '',
    extraSystem: '',
    autoResume: { ...DEFAULT_AGENT_AUTO_RESUME },  // 轮次级网络/限流失败自动重发
    deps: {},                      // A2/A3：makeClient / pipelines / engine / skills 等
    ...options,
  };
  opt.autoResume = normalizeAgentAutoResume(opt.autoResume);
  const registry = createToolRegistry(tools);
  const controllers = new Map();   // sessionId -> AbortController
  const sessionKeys = ['compactThresholdTokens', 'keepRecentMessages', 'maxContextTokens', 'decisionTimeoutMs', 'questionDefaultFirst'];
  const sessionOptions = () => Object.fromEntries(sessionKeys.map(k => [k, opt[k]]));
  const sessionApi = createAgentSession({
    store,
    chat,
    log,
    options: { ...sessionOptions(), getActiveWorker: opt.deps?.getActiveWorker, getAgentLimits: opt.deps?.getAgentLimits },
  });

  async function runTool(tool, call, ctx, approvedPlan = null) {
    if (call.args === null) return { ok: false, error: 'bad_arguments', details: '工具参数不是合法 JSON' };
    // 审校页把用户选定的范围直接交给工具。聊天模型提出的批次需单独确认一次。
    if (tool.batchApproval) {
      let plan;
      try { plan = approvedPlan || tool.batchApproval(call.args, ctx.store, ctx.bookKey); }
      catch (e) { return { ok: false, error: 'bad_arguments', details: e.message }; }
      // 批次权限只交给这一次调用。拒绝、超时或中止后不留在后续工具的上下文中。
      ctx.reviewUsage = { promptTokens: 0, completionTokens: 0, requests: 0 };
      ctx = { ...ctx, reviewPlan: { ...plan, batchId: call.batchId } };
    }
    if (!approvedPlan && tool.requiresApproval && (ctx.approvalMode === 'manual' || tool.batchApproval)) {
      let preview = null;
      if (typeof tool.preview === 'function') {
        try { preview = await tool.preview(call.args, ctx); } catch (e) {
          if (tool.batchApproval) return { ok: false, error: 'bad_arguments', details: e.message };
          preview = { error: String((e && e.message) || e) };
        }
      }
      if (ctx.signal.aborted) return { ok: false, error: 'skipped', reason: 'aborted' };
      const { id, promise } = sessionApi.ask({
        sessionId: ctx.sessionId,
        kind: 'write',
        payload: { tool: tool.name, args: call.args, preview, batchId: call.batchId },
      });
      ctx.onEvent && ctx.onEvent({ type: 'decision', decisionId: id, kind: 'write', tool: tool.name, args: call.args, preview });
      const decision = await promise;
      ctx.onEvent && ctx.onEvent({ type: 'decision_resolved', decisionId: id, status: decision.status });
      if (decision.status !== 'allowed') {
        if (tool.batchApproval && decision.resolution?.reason === 'timeout') {
          return { ok: false, error: 'approval_denied', details: '本批授权已超时，请重新发起审校。' };
        }
        return { ok: false, error: 'approval_denied', details: `用户未批准（${decision.status}）` };
      }
      if (tool.batchApproval) ctx.reviewPlan.applyReviewed = decision.applyReviewed;
    }
    try {
      if (ctx.signal.aborted) return { ok: false, error: 'skipped', reason: 'aborted' };
      const out = await tool.execute(call.args, ctx);
      return { ok: true, result: out === undefined ? null : out };
    } catch (e) {
      if (e.reviewStats) return { ok: false, error: e.code, details: e.message, result: e.reviewStats };
      return { ok: false, error: (e && e.code) || 'unknown', details: String((e && e.message) || e).slice(0, 500) };
    }
  }

  // 一轮对话。返回 { ok, content?, steps?, error? }；异常不抛出（除 aborted 以外都转成结果）
  // appendUserMessage=false：不落新的用户消息，直接以传入文本续跑（重新生成用）
  async function runTurn(sessionId, userText, { signal, onEvent, approvalMode, pinnedSkills, appendUserMessage = true, queuedId, reviewPlan } = {}) {
    const session = store.getAgentSession(sessionId);
    if (!session) throw new Error(`会话不存在：${sessionId}`);
    if (controllers.has(sessionId)) throw new Error('该会话上一轮还在进行');
    const controller = new AbortController();
    controllers.set(sessionId, controller);
    const composite = signal ? anySignal([signal, controller.signal]) : controller.signal;
    const emit = (event) => { try { onEvent && onEvent(event); } catch { /* 事件回调异常不影响主流程 */ } };
    const effectiveApproval = (approvalMode === 'auto' || approvalMode === 'manual') ? approvalMode : opt.approvalMode;
    const ctx = {
      store,
      chat,
      sessionId,
      bookKey: session.bookKey || opt.bookKey,
      log,
      options: opt,
      approvalMode: effectiveApproval,
      deps: opt.deps,
      sessionApi,
      onEvent: emit,
      signal: composite,
      registry,
    };
    let steps = 0;
    // 自动重发按本轮累计次数；成功完成后下一轮重新计数。等待期间仍可被 /stop 打断。
    let resumeAttempt = 0;
    const resumePlan = (failure) => {
      const policy = opt.autoResume;
      if (!policy.enabled || !isRetryableModelError(failure)) return null;
      if (policy.maxAttempts > 0 && resumeAttempt >= policy.maxAttempts) return null;
      const attempt = resumeAttempt + 1;
      const backoff = autoResumeDelayMs(attempt, policy);
      const upstream = Math.min(policy.maxDelayMs, Math.max(0, Number(failure?.retryAfterMs) || 0));
      return { attempt, delayMs: Math.max(backoff, upstream) };
    };
    const emitRetry = (failure, plan) => {
      const error = String((failure && failure.error) || '模型请求失败');
      const limit = opt.autoResume.maxAttempts > 0 ? opt.autoResume.maxAttempts : 0;
      log.log(`[agent] 模型请求失败，${Math.round(plan.delayMs / 1000)} 秒后自动重发（${plan.attempt}/${limit || '不限'}）：${error}`);
      emit({ type: 'retry', attempt: plan.attempt, maxAttempts: limit, delayMs: plan.delayMs, error });
    };
    // 重复调用防护：同一轮内「工具名+参数」完全相同的调用只在第一次执行，
    // 第二次回填提示让模型纠正，第三次直接终止本轮（避免模型死循环反复调用同一工具，如反复 read_skill 同一技能）。
    const repeatSeen = new Map();
    const readScopes = new Map();
    const receipt = (call, outcome) => {
      // 逐章明细在审校记录中，长篇只把汇总带回对话，避免截断工具回执。
      const result = call.batchId && outcome.result ? { ...outcome.result, chapters: undefined } : outcome.result;
      const content = JSON.stringify({ ...outcome, result }).slice(0, opt.toolResultMaxChars);
      store.appendAgentMessage({ sessionId, role: 'tool', content, toolCallId: call.id, name: call.name, usage: ctx.reviewUsage });
      delete ctx.reviewUsage;
      emit({ type: 'tool_result', tool: call.name, id: call.id, ok: outcome.ok, error: outcome.error || '', preview: content.slice(0, 300) });
    };
    try {
      store.touchAgentSession(sessionId, { state: 'running' });
      try { opt.deps?.skills?.refresh?.(); } catch { /* 目录重扫失败不影响本轮（沿用上次快照） */ }
      if (appendUserMessage) {
        const text = String(userText ?? '');
        if (queuedId) store.commitQueuedAgentMessage(sessionId, queuedId, text);
        else store.appendAgentMessage({ sessionId, role: 'user', content: text });
        emit({ type: 'user_message', text });
      }
      // 控制台已指定工具和范围，跳过让模型重新规划的步骤。正常保留工具调用、回执与终态。
      if (reviewPlan) {
        const { book, selectedOnly, chapters, allowed } = reviewPlan;
        const scope = selectedOnly ? { ids: chapters.flatMap(c => c.rows.map(r => r.id)) }
          : { chapters: chapters.map(({ chapterId, volumeId }) => ({ chapterId, volumeId })) };
        const args = { book: book.key, ...scope, actions: allowed };
        const call = { id: crypto.randomUUID(), name: 'delegate_review', batchId: reviewPlan.batchId, args, argsRaw: JSON.stringify(args) };
        store.appendAgentMessage({ sessionId, role: 'assistant', toolCalls: [call] });
        emit({ type: 'assistant_message', text: '', toolCalls: [call] });
        const out = await runTool(registry.get(call.name), call, ctx, reviewPlan);
        receipt(call, out);
        const content = out.result?.summary || (composite.aborted ? '审校已停止。' : `审校未启动。${out.details || out.error}`);
        store.appendAgentMessage({ sessionId, role: 'assistant', content });
        emit({ type: 'assistant_message', text: content });
        return { ok: out.ok && !composite.aborted, error: composite.aborted ? 'aborted' : out.error, content, steps: 1 };
      }
      for (;;) {
        if (composite.aborted) return { ok: false, error: 'aborted' };
        if (steps >= opt.maxSteps) {
          store.appendAgentMessage({ sessionId, role: 'assistant', content: `已达单轮步数上限（${opt.maxSteps}），需要我继续时请再发一条消息。` });
          emit({ type: 'assistant_message', text: '（步数上限）' });
          return { ok: false, error: 'max_steps', steps };
        }
        steps += 1;

        // 压缩（失败不影响主流程）+ 硬预算裁剪；
        // 技能目录运行时可变（面板/沙箱增改用户技能），每步优先走目录现值，opt.extraSystem 只是无 skills 时的兜底
        const catalog = typeof opt.deps?.skills?.promptText === 'function' ? opt.deps.skills.promptText() : '';
        let extraSystem = catalog ? '' : opt.extraSystem;
        if (session.bookKey) {
          const bk = store.getBook(session.bookKey);
          const title = bk && bk.title ? String(bk.title).replace(/\s+/g, ' ').slice(0, 60) : '';
          extraSystem = `${extraSystem}

【当前项目】${session.bookKey}${title ? '（' + title + '）' : ''}
本会话绑定这本书：阅读、翻译、术语、质检等操作的 book 参数缺省即此书；操作其它书需用户明说。`;
        }
        const globalMem = store.getMemory?.('')?.text?.trim();
        const bookMem = session.bookKey && store.getMemory?.(session.bookKey)?.text?.trim();
        const optional = [catalog, globalMem && '【全局记忆】\n' + globalMem.slice(0, MEMORY_INJECT_LIMIT),
          bookMem && '【本书记忆：' + session.bookKey + '】\n' + bookMem.slice(0, MEMORY_INJECT_LIMIT)].filter(Boolean);
        for (const name of pinnedSkills || []) {
          const loaded = opt.deps.skills.read(name);
          extraSystem = `${extraSystem}

【用户点名技能：${name}】
${String(loaded.content || '').slice(0, 6000)}`;
          emit({ type: 'skill_pinned', name });
        }
        const activeWorker = typeof opt.deps?.getActiveWorker === 'function' ? opt.deps.getActiveWorker() : null;
        const workerCtxWin = Number(activeWorker && activeWorker.agent && activeWorker.agent.contextWindow) || 0;
        const effectiveCompactThreshold = workerCtxWin > 0
          ? Math.min(opt.compactThresholdTokens, Math.max(1000, Math.floor(workerCtxWin * 0.75)))
          : opt.compactThresholdTokens;
        const tools = toolSchemas(registry);
        const budget = { ...sessionApi.budgetOptions(activeWorker, 'agent'), tools };
        const system = { extraSystem: [extraSystem, ...optional].filter(Boolean).join('\n\n') };
        const probe = sessionApi.buildMessages(sessionId, system);
        const compact = await sessionApi.maybeCompact(sessionId, { tokens: agentBudget(probe, budget).required,
          thresholdTokens: effectiveCompactThreshold, worker: activeWorker, signal: composite }).catch(() => null);
        if (composite.aborted) return { ok: false, error: 'aborted', steps };
        let fit = trimToBudget(compact?.compacted ? sessionApi.buildMessages(sessionId, system) : probe, budget);
        if (fit.exceeded) fit = trimToBudget(sessionApi.buildMessages(sessionId, { extraSystem, omitSummary: true }), budget);
        if (fit.exceeded) {
          const error = 'context_budget_exceeded';
          const content = '当前指令与工具上下文预计需 ' + fit.required + ' token，可用上限 ' + fit.available + '。请缩短输入或扩大上下文窗口。';
          store.appendAgentMessage({ sessionId, role: 'assistant', content });
          emit({ type: 'error', error: content, code: error });
          return { ok: false, error, details: content, required: fit.required, available: fit.available, steps };
        }
        const { messages } = fit;
        // 模型请求（含自动重发）：只有可恢复失败才等待后重发；同一轮内重复失败累计计数，
        // 耗尽次数或遇到确定性失败（内容过滤/拒译/截断/凭据/参数）时落一条失败说明再返回。
        let result = null;
        let failure = null;
        for (;;) {
          if (composite.aborted) return { ok: false, error: 'aborted', steps };
          emit({ type: 'step', step: steps, messages: messages.length });
          try {
            result = await chat({ messages, tools, signal: composite, workerId: activeWorker?.id, purpose: 'agent' });
            const truncated = !!(result?.ok && result.toolCalls?.length && result.truncated);
            failure = result?.ok && !truncated ? null
              : truncated ? { ok: false, error: '工具调用被截断，未执行', retryable: false } : result;
          } catch (e) {
            result = null;
            failure = { ok: false, error: String((e && e.message) || e) };
          }
          if (composite.aborted) return { ok: false, error: 'aborted', steps };
          if (!failure) break;
          const plan = resumePlan(failure);
          if (!plan) break;
          resumeAttempt += 1;
          emitRetry(failure, plan);
          const waited = await waitUnlessAborted(plan.delayMs, composite);
          if (!waited || composite.aborted) return { ok: false, error: 'aborted', steps };
        }
        if (composite.aborted) return { ok: false, error: 'aborted', steps };
        if (failure) {
          const err = failure.error || '模型请求失败';
          const content = failure.retryExhausted
            ? `（模型请求失败：自动重发 ${resumeAttempt} 次后仍失败：${err}）`
            : `（模型请求失败：${err}）`;
          store.appendAgentMessage({ sessionId, role: 'assistant', content });
          emit({ type: 'error', error: err });
          return { ok: false, error: err, steps };
        }
        const usage = result.usage ?? takeUsage?.() ?? null;
        // 端点的工具 id 可能跨轮复用。独立编号只用于本地记录和停止操作。
        const calls = (result.toolCalls || []).map(call => registry.get(call.name)?.batchApproval
          ? { ...call, batchId: crypto.randomUUID() } : call);
        store.appendAgentMessage({
          sessionId,
          role: 'assistant',
          content: result.content || '',
          toolCalls: calls.length ? calls : null,
          usage, replay: result.replay,
        });
        emit({ type: 'assistant_message', text: result.content || '', toolCalls: (result.toolCalls || []).map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })) });

        if (!result.toolCalls || result.toolCalls.length === 0) {
          store.touchAgentSession(sessionId, { state: 'idle' });
          // 首轮成功结束自动起标题（异步、不阻塞收尾；titleAuto=0 或已有用户标题时是空操作）
          sessionApi.generateTitle(sessionId)
            .then((title) => { if (title) emit({ type: 'title', session: sessionId, title }); })
            .catch(() => { });
          return { ok: true, content: result.content || '', steps };
        }
        let stopReason = '', reviewStop = '';
        for (const call of calls) {
          if (composite.aborted) stopReason ||= 'aborted';
          if (stopReason) {
            receipt(call, { ok: false, error: 'skipped', reason: stopReason });
            continue;
          }
          try {
            const sig = toolCallSig(call);
            const seen = repeatSeen.get(sig) || 0;
            repeatSeen.set(sig, seen + 1);
            if (seen >= MAX_TOOL_REPEAT - 1) {
              receipt(call, { ok: false, error: 'repeated_tool_call', details: '同参数已调用过，请基于已有结果继续。' });
              if (seen >= MAX_TOOL_REPEAT) stopReason = 'repeated_tool_call';
              continue;
            }
            const tool = registry.get(call.name);
            const outcome = tool ? await runTool(tool, call, ctx) : { ok: false, error: 'unknown_tool', details: '没有名为 ' + call.name + ' 的工具' };
            if (outcome.ok) {
              if (tool.readScope) readScopes.set(sig, JSON.stringify(tool.readScope(outcome.result, call.args)));
              for (const scope of tool.changedScopes?.(outcome.result) || []) {
                const key = JSON.stringify(scope);
                for (const [read, value] of readScopes) if (value === key) {
                  repeatSeen.delete(read);
                  readScopes.delete(read);
                }
              }
            }
            if (tool?.batchApproval && !outcome.ok) {
              stopReason = composite.aborted ? 'aborted' : outcome.error;
              reviewStop = outcome.result?.summary || (composite.aborted ? '审校已停止。' : `审校未启动。${outcome.details || stopReason}`);
            } else if (outcome.error === 'unknown') stopReason = 'tool_error';
            receipt(call, outcome);
          } catch (e) {
            stopReason = 'tool_error';
            receipt(call, { ok: false, error: 'unknown', details: '无法确认执行结果，请先核实。' });
          }
        }
        if (composite.aborted) stopReason ||= 'aborted';
        if (stopReason) {
          const content = reviewStop || (stopReason === 'repeated_tool_call' ? '检测到重复工具调用，本轮已停止。' : '本轮已停止，请核实工具回执后再继续。');
          store.appendAgentMessage({ sessionId, role: 'assistant', content });
          emit({ type: 'assistant_message', text: content });
          emit({ type: 'error', error: stopReason });
          return { ok: false, error: stopReason, steps };
        }
      }
    } finally {
      controllers.delete(sessionId);
      const still = store.getAgentSession(sessionId);
      if (still && still.state === 'running') store.touchAgentSession(sessionId, { state: 'idle' });
    }
  }

  // 运行中热更新（GUI / 设置页用）：只接受数值预算、审批模式与追问超时策略
  function setOptions(partial = {}) {
    for (const [key, raw] of Object.entries(partial || {})) {
      if (['maxContextTokens', 'compactThresholdTokens', 'keepRecentMessages', 'maxSteps', 'toolResultMaxChars'].includes(key)) {
        const n = Math.floor(Number(raw));
        if (Number.isFinite(n) && n > 0) opt[key] = n;
      }
      if (key === 'decisionTimeoutMs') {
        const n = Math.floor(Number(raw));
        if (Number.isFinite(n) && n >= 5000) opt.decisionTimeoutMs = n;
      }
      if (key === 'questionDefaultFirst' && typeof raw === 'boolean') opt.questionDefaultFirst = raw;
      if (key === 'approvalMode' && (raw === 'auto' || raw === 'manual')) opt.approvalMode = raw;
      if (key === 'autoResume') opt.autoResume = normalizeAgentAutoResume(raw);
    }
    Object.assign(sessionApi.options, sessionOptions());
    return { ...opt };
  }

  function stop(sessionId) {
    const controller = controllers.get(sessionId);
    if (controller) controller.abort();
    // 挂起中的审批/追问一并取消，避免 stop 后还卡在等待里
    const pending = store.getPendingAgentDecision(sessionId);
    if (pending) {
      sessionApi.resolveDecision(pending.id, pending.kind === 'write' ? 'rejected' : 'cancelled', { reason: 'aborted' });
    }
    return Boolean(controller);
  }

  return {
    options: opt,
    registry,
    skills: opt.deps.skills || null,
    runTurn,
    stop,
    stopAll: () => { for (const sessionId of controllers.keys()) stop(sessionId); },
    setOptions,
    resolveDecision: sessionApi.resolveDecision,
    pending: (sessionId) => sessionApi.pending(sessionId),
    session: sessionApi,
    generateTitle: (sessionId) => sessionApi.generateTitle(sessionId),
    running: (sessionId) => controllers.has(sessionId),
  };
}
