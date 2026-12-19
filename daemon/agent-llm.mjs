// daemon/agent-llm.mjs —— Agent 的模型调用层（中立 tool calling 形状；经 LlmScheduler 统一限流/记账）
// 职责：把调度器的原始结果规范化为 { ok, content, toolCalls:[{id,name,args,argsRaw}], finishReason, error? }；
//       工具参数 JSON 宽容解析；历史裁剪辅助。
//       这里只见 OpenAI 中立形状——三协议（completions/responses/anthropic）的转换在 llm-protocol.mjs 边界做。
import { estimateTokens, outputLimit } from './scheduler.mjs';
import { buildRequest, requestOutputLimit } from './llm-protocol.mjs';

export { estimateTokens };

// 助手轮次级自动重发：调度器只在单次模型调用内重试传输层，耗尽后由主循环按这里的策略等待再试。
// 默认与 LinguaGacha 对齐（首次 5 秒、指数翻倍封顶 300 秒、0 次 = 不限制），用户可用 /stop 随时中断。
export const DEFAULT_AGENT_AUTO_RESUME = Object.freeze({
  enabled: true,
  initialDelayMs: 5000,
  maxDelayMs: 300000,
  maxAttempts: 0,
});

const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

export function normalizeAgentAutoResume(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const initialDelayMs = clampInt(src.initialDelayMs, DEFAULT_AGENT_AUTO_RESUME.initialDelayMs, 1, 3600000);
  return {
    enabled: src.enabled !== false,
    initialDelayMs,
    maxDelayMs: Math.max(initialDelayMs, clampInt(src.maxDelayMs, DEFAULT_AGENT_AUTO_RESUME.maxDelayMs, 1, 86400000)),
    maxAttempts: clampInt(src.maxAttempts, DEFAULT_AGENT_AUTO_RESUME.maxAttempts, 0, 1000),
  };
}

// 第 N 次等待 = 初始间隔 × 2^(N-1)，封顶最长间隔；attempt 从 1 开始。
export function autoResumeDelayMs(attempt, policy) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const base = Math.max(1, Math.floor(Number(policy?.initialDelayMs) || 1));
  const cap = Math.max(base, Math.floor(Number(policy?.maxDelayMs) || base));
  if (n - 1 >= 31) return cap;
  return Math.min(cap, base * 2 ** (n - 1));
}

// 只重试可恢复的模型/传输失败。内容过滤、拒译、截断、凭据和请求参数错误都是确定性结果。
export function isRetryableModelError(result) {
  if (!result || result.ok) return false;
  if (result.error === 'aborted' || result.errorCode === 'aborted') return false;
  if (result.retryable === false) return false;
  if (result.retryable === true || result.retryExhausted === true) return true;
  const status = Number(result.status) || 0;
  if (status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return true;
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network|请求超时|timeout|temporarily unavailable|too many requests|rate.?limit|overloaded/i
    .test(String(result.error || ''));
}

// 工具参数解析：模型偶尔给出带代码围栏/单引号/尾逗号的 JSON —— 宽容修复后仍失败则返回 null
export function parseToolArguments(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (text === '') return {};
  const attempts = [text];
  const fenced = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
  if (fenced !== text) attempts.push(fenced);
  const brace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (brace >= 0 && lastBrace > brace) attempts.push(text.slice(brace, lastBrace + 1));
  for (const candidate of attempts) {
    try { return JSON.parse(candidate); } catch { /* 继续尝试 */ }
  }
  // 单引号 + 尾逗号兜底（仅用于字面量字符串场景，不做完整 JSON5）
  const repaired = (attempts[attempts.length - 1] || text)
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"');
  try { return JSON.parse(repaired); } catch { return null; }
}

export function createAgentLlm({ scheduler, log = console, getWorkerId = null }) {
  return {
    // chat({ messages, tools, toolChoice, signal }) → 规范化结果
    async chat({ messages, tools, toolChoice, signal, purpose = 'agent', workerId: pinned } = {}) {
      const selected = !pinned && typeof getWorkerId === 'function' ? getWorkerId() : '';
      const pool = Array.isArray(scheduler.workers) ? scheduler.workers : [];
      // 选择项必须存在于该调度器的池里；否则退回池内第一个（空池交给 scheduler 报错）
      const workerId = pinned || (selected && pool.some((w) => w.id === selected) ? selected : pool[0]?.id || '');
      const worker = pool.find(w => w.id === workerId);
      if (worker?.agent?.contextWindow) {
        const budget = agentBudget(messages, { tools, toolChoice, worker, purpose, defaultOutput: scheduler.options?.maxTokens });
        if (budget.exceeded) return { ok: false, error: 'context_budget_exceeded', ...budget };
      }
      const usageKey = `${purpose}:${crypto.randomUUID()}`;
      let result, usage;
      try { result = await scheduler.call(messages, { signal, tools, toolChoice, workerId, purpose, usageKey }); }
      finally { usage = scheduler.takeUsage(usageKey); }
      if (!result || !result.ok) {
        return {
          ok: false, usage, errorCode: result?.errorCode, error: result?.error || '请求失败',
          status: result?.status, retryAfterMs: result?.retryAfterMs,
          // 自动重发要区分可恢复失败与确定性拒绝；调度器耗尽传输预算时会带 retryExhausted。
          retryable: result?.retryable, retryExhausted: result?.retryExhausted === true,
          workerId: result?.workerId,
        };
      }
      const rawCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
      const toolCalls = [];
      for (const tc of rawCalls) {
        // 调度器（llm-protocol.parseResponse）给的是 argsRaw（原始 JSON 串）；这里再做一次宽容解析，
        // 模型给代码围栏/单引号/尾逗号也能救回来
        const rawArgs = tc.argsRaw == null ? (tc.arguments == null ? '' : tc.arguments) : tc.argsRaw;
        const args = parseToolArguments(rawArgs);
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          toolCalls.push({ id: tc.id, name: tc.name, args: null, argsRaw: rawArgs, parseError: true });
        } else {
          toolCalls.push({ id: tc.id, name: tc.name, args, argsRaw: rawArgs });
        }
      }
      return {
        ok: true,
        content: String(result.content || ''),
        toolCalls,
        finishReason: result.finishReason || '',
        truncated: Boolean(result.truncated),
        workerId: result.workerId,
        replay: result.replay,
        usage,
      };
    },
  };
}

export function agentBudget(messages, { tools, toolChoice, worker, maxTokens = 200000, purpose = 'agent', defaultOutput = 0 } = {}) {
  const available = worker?.agent?.contextWindow || maxTokens;
  let reserve = outputLimit(worker, purpose, defaultOutput);
  let body;
  if (worker?.endpoint) {
    try {
      const request = buildRequest({ worker, messages, tools, toolChoice, maxTokens: reserve });
      body = request.body;
      reserve = requestOutputLimit(request, reserve);
    } catch { /* 实际派发前仍须执行协议校验，不能以预算估算替代 */ }
  }
  if (!body || worker?.profile?.id === 'antigravity-acp') {
    body = { tools, messages: messages.map(({ tool_calls, ...m }) => ({ ...m,
      tool_calls: tool_calls?.map(({ id, name, argsRaw, args }) => ({ id, name, arguments: argsRaw ?? args })),
    })) };
  }
  const required = estimateTokens([{ content: JSON.stringify(body) }]).tokens + reserve;
  return { required, available, reserve, exceeded: required > available };
}

// 以 user 为轮次边界。最后一轮包含所有在途工具，不能从中间截断。
export const turnStarts = rows => rows.flatMap((m, i) => m.role === 'user' ? [i] : []);
export function trimToBudget(messages, options = {}) {
  const starts = turnStarts(messages);
  const start = starts[0] ?? 0;
  let list = messages.slice();
  let budget = agentBudget(list, options);
  for (const next of starts.slice(1)) {
    if (!budget.exceeded) break;
    list = [...messages.slice(0, start), ...messages.slice(next)];
    budget = agentBudget(list, options);
  }
  return { messages: list, dropped: messages.length - list.length, ...budget };
}
