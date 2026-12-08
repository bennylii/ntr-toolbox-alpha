// daemon/scheduler.mjs —— LLM 调度器：全局并发门（默认单线程）+ 接口池/冷却 + 限流 + 用量记账
// 规格：docs/cleanroom/spec-06-llm-scheduler.md（LinguaGacha 思路的独立实现，非逐行翻译）
// 约束：零依赖；所有 LLM 调用必须经本调度器；不静默裁剪提示词内容（超限只告警，可开严格模式）。
// 出网形态（URL/头/请求体/响应解析）全部交给 daemon/llm-protocol.mjs —— 三协议在那儿一处实现，
// 内部消息一律是 OpenAI 中立形状，协议差异只在边界转换。引擎（GlossaryEngine）只服务油猴浏览器侧。

import { buildRequest, parseResponse, normalizeProfile } from './llm-protocol.mjs';

export const POOL_WORKER_ID = '__pool__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortError = () => Object.assign(new Error('aborted'), { code: 'aborted' });

const RE_CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

// 启发式 token 估算（CJK ≈ 1 token/字，其余 ≈ 0.25）；不引 tokenizer。
// 含 tool_calls（agent 历史）以便上下文预算更接近真实。
export function estimateTokens(messages) {
  let chars = 0;
  let tokens = 0;
  const add = (value) => {
    const s = String(value == null ? '' : value);
    chars += s.length;
    for (const ch of s) tokens += RE_CJK.test(ch) ? 1 : 0.25;
  };
  for (const m of messages || []) {
    add(m && m.content);
    if (m && Array.isArray(m.tool_calls)) add(JSON.stringify(m.tool_calls));
  }
  return { chars, tokens: Math.ceil(tokens) };
}

// 业务错误（凭据/请求不合法）不计入冷却阶梯；其余（429/503/超时/网络）计入
const isBusinessError = (result) => {
  const status = Number(result && result.status) || 0;
  if ([400, 401, 402, 403, 404, 413, 422].includes(status)) return true;
  const text = String((result && result.error) || '');
  return /unauthorized|forbidden|not found|invalid.{0,16}(api.?key|token)|bad request/i.test(text);
};

const readUsage = (data) => {
  // 三协议 usage 字段名不同（prompt/completion vs input/output），归一在 llm-protocol.parseResponse 里做；
  // 这里只兜底那些绕过 parseResponse 的旧调用点。
  if (!data || !data.usage) return null;
  const promptTokens = Number(data.usage.prompt_tokens ?? data.usage.input_tokens) || 0;
  const completionTokens = Number(data.usage.completion_tokens ?? data.usage.output_tokens) || 0;
  return (promptTokens || completionTokens) ? { promptTokens, completionTokens } : null;
};

export class LlmScheduler {
  constructor({ engine, store = null, log = console, options = {}, fetchImpl }) {
    this.engine = engine;
    this.store = store;
    this.log = log;
    // 出网收口：默认全局 fetch；daemon 装配时注入代理转发（daemon/proxy.mjs），两条请求路径共用
    this._callFetch = typeof fetchImpl === 'function' ? fetchImpl : ((...args) => globalThis.fetch(...args));
    this.options = {
      maxInFlight: 1,            // 全局同刻在途请求数（单线程 Gemini 场景 = 1）；0 = 自动伸缩（起步 4，429/503 减半，上限 16）
      autoRampEvery: 10,         // 自动伸缩：连续成功 N 次后 +1 许可
      rpm: 0,                    // 每分钟派发上限；0 = 不限
      transportRetries: 3,       // 传输层重试次数（业务错误不重试）
      cooldownSteps: [15000, 30000, 60000],
      maxCooldownMs: 300000,
      minRetryWaitMs: 1000,
      timeoutMs: 300000,
      maxPromptChars: 12000,     // ≈ 16K token 内（启发式估算）
      strictPrompt: false,
      temperature: undefined,
      maxTokens: 0,
      thinking: false,
      ...options,
    };
    this.workers = [];
    this._keyState = new Map();   // id -> { step, until, failures }
    this._index = -1;
    // 自动伸缩态：maxInFlight=0 时 _permits 由 _autoLimit 驱动（options.maxInFlight 保持 0 原样）
    this._auto = Number(this.options.maxInFlight) === 0;
    this._autoLimit = this._auto ? 4 : Math.max(1, Number(this.options.maxInFlight) || 1);
    this._autoStreak = 0;
    this._permits = this._autoLimit;
    this._waiters = [];
    this._inFlight = 0;
    this._peak = 0;
    this._rpmNext = 0;
    this._usage = { requests: 0, promptTokens: 0, completionTokens: 0 };
    this._usageByWorker = new Map();
    this._usageByKey = new Map();
    this._stats = { requests: 0, transportRetries: 0, promptTooLong: 0, byWorker: {}, lastError: '' };
    if (Array.isArray(options.workers)) this.setWorkers(options.workers);
  }

  // ---- 接口池 ----
  setWorkers(workers) {
    // 字段白名单：protocol 走 worker.profile（由 llm-protocol 归一），concurrency 只存不用
    const norm = (workers || []).filter((w) => w && w.endpoint).map((w, i) => ({
      id: String(w.id || `w${i}`),
      model: w.model || '',
      endpoint: w.endpoint,
      key: w.key || '',
      concurrency: Math.max(1, Math.floor(Number(w.concurrency)) || 1),
      profile: normalizeProfile(w.profile),
    }));
    const keep = new Map();
    for (const w of norm) if (this._keyState.has(w.id)) keep.set(w.id, this._keyState.get(w.id));
    this._keyState = keep;
    for (const w of norm) if (!this._keyState.has(w.id)) this._keyState.set(w.id, { step: 0, until: 0, failures: 0 });
    this.workers = norm;
    this._index = -1;
  }

  // 许可池重算（固定档与自动伸缩共用）：改上限并唤醒等待者
  _setAutoLimit(n) {
    this._autoLimit = Math.max(1, Math.floor(Number(n) || 1));
    this._permits = Math.max(0, this._autoLimit - this._inFlight);
    while (this._permits > 0 && this._waiters.length > 0) {
      this._permits -= 1;
      this._waiters.shift().resolve();
    }
  }

  // 自动伸缩：成功连击爬坡 +1（上限 16）；限流/超载（非业务错误）减半（下限 1）
  _autoAdjust(ok, result) {
    if (!this._auto) return;
    if (ok) {
      this._autoStreak += 1;
      if (this._autoStreak >= Math.max(1, Number(this.options.autoRampEvery) || 10)) {
        this._autoStreak = 0;
        if (this._autoLimit < 16) this._setAutoLimit(this._autoLimit + 1);
      }
      return;
    }
    const status = Number(result && result.status) || 0;
    if (!isBusinessError(result) && (Number(result && result.retryAfterMs) > 0 || status === 429 || status === 503)) {
      this._autoStreak = 0;
      if (this._autoLimit > 1) this._setAutoLimit(Math.max(1, Math.floor(this._autoLimit / 2)));
    }
  }

  // 运行中热更新参数（GUI/控制面用）：maxInFlight 变化会即时调整许可池（0 = 自动档）
  setOptions(partial = {}) {
    this.options = { ...this.options, ...partial };
    if (partial.maxInFlight !== undefined) {
      this._auto = Number(this.options.maxInFlight) === 0;
      this._autoStreak = 0;
      if (!this._auto) this.options.maxInFlight = Math.max(1, Number(this.options.maxInFlight) || 1);
      this._setAutoLimit(this._auto ? 4 : this.options.maxInFlight);
    }
  }

  _pickWorker(allowedSet = null, { peek = false } = {}) {
    const n = this.workers.length;
    if (n === 0) return null;
    const now = Date.now();
    let best = null;
    for (let i = 1; i <= n; i += 1) {
      const idx = (this._index + i) % n;
      const w = this.workers[idx];
      if (allowedSet && allowedSet.size > 0 && !allowedSet.has(w.id)) continue;
      const st = this._keyState.get(w.id) || { until: 0 };
      if (now >= st.until) {
        if (!peek) this._index = idx;
        return { worker: w, waitMs: 0 };
      }
      const waitMs = st.until - now;
      if (!best || waitMs < best.waitMs) best = { worker: w, waitMs };
    }
    return best;
  }

  _markCooling(worker, retryAfterMs) {
    const st = this._keyState.get(worker.id) || { step: 0, until: 0, failures: 0 };
    const steps = this.options.cooldownSteps;
    const base = steps[Math.min(st.step, steps.length - 1)];
    const upstream = Math.min(this.options.maxCooldownMs, Number(retryAfterMs) || 0);
    this._keyState.set(worker.id, {
      step: st.step + 1,
      until: Date.now() + Math.max(base, upstream),
      failures: st.failures + 1,
    });
  }

  _markOk(worker) {
    const st = this._keyState.get(worker.id);
    if (st) this._keyState.set(worker.id, { step: 0, until: 0, failures: 0 });
  }

  // ---- 全局并发门（FIFO） ----
  async _acquire(signal) {
    if (this._waiters.length === 0 && this._permits > 0) {
      this._permits -= 1;
      this._inFlight += 1;
      this._peak = Math.max(this._peak, this._inFlight);
      return;
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this._waiters.push(waiter);
      if (signal) {
        const onAbort = () => {
          const i = this._waiters.indexOf(waiter);
          if (i >= 0) this._waiters.splice(i, 1);
          reject(abortError());
        };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    this._inFlight += 1;
    this._peak = Math.max(this._peak, this._inFlight);
  }

  _release() {
    this._inFlight = Math.max(0, this._inFlight - 1);
    const next = this._waiters.shift();
    if (next) next.resolve();
    else this._permits += 1;
  }

  _sleep(ms, signal) {
    if (!ms) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
      const onAbort = () => { cleanup(); reject(abortError()); };
      const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
      if (signal) {
        if (signal.aborted) { cleanup(); reject(abortError()); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async _rpmWait(signal) {
    const rpm = Number(this.options.rpm) || 0;
    if (rpm <= 0) return;
    const interval = 60000 / rpm;
    const now = Date.now();
    const slot = Math.max(now, this._rpmNext);
    this._rpmNext = slot + interval;   // 单线程内原子占位
    if (slot > now) await this._sleep(slot - now, signal);
  }

  // ---- 请求执行（协议形态全在 llm-protocol 里，这里只管超时/错误/用量） ----
  async _request(worker, messages, { tools = null, toolChoice = null } = {}) {
    const timeoutMs = this.options.timeoutMs || 300000;
    const temperature = this.options.temperature === undefined ? 0.3 : this.options.temperature;
    const { url, headers, body, protocol } = buildRequest({
      worker,
      messages,
      tools,
      toolChoice,
      temperature,
      maxTokens: Number(this.options.maxTokens) || 0,
      thinking: this.options.thinking,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      const res = await this._callFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        let bodyText = '';
        try { bodyText = String(await res.text()).slice(0, 2000); } catch { /* ignore */ }
        let retryAfterMs = 0;
        const header = res.headers.get('retry-after');
        if (header && !Number.isNaN(Number(header))) retryAfterMs = Math.max(1, Math.min(300, Number(header))) * 1000;
        if (retryAfterMs === 0) {
          const m = /retry[-\s]?after[\s:=]*(\d+(?:\.\d+)?)/i.exec(bodyText);
          if (m) retryAfterMs = Math.min(300, Number(m[1])) * 1000;
        }
        if (/busy|cooldown|rate.?limit|overloaded/i.test(bodyText)) retryAfterMs = Math.max(retryAfterMs, 30000);
        else if (retryAfterMs === 0 && (res.status === 429 || res.status === 503)) retryAfterMs = 30000;
        const detail = bodyText.replace(/\s+/g, ' ').trim().slice(0, 180);
        return { ok: false, status: res.status, error: `HTTP ${res.status}${detail ? '：' + detail : ''}`, retryAfterMs, workerId: worker.id, protocol, latencyMs: Date.now() - startedAt };
      }
      const parsed = parseResponse(await res.json(), protocol);
      return {
        ok: true,
        content: parsed.content,
        reasoning: parsed.reasoning,
        toolCalls: parsed.toolCalls,
        finishReason: parsed.finishReason,
        truncated: parsed.truncated,
        usage: parsed.usage,
        workerId: worker.id,
        protocol,
        latencyMs: Date.now() - startedAt,
      };
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || e)));
      const retryAfterMs = aborted ? Math.min(300000, Math.max(15000, timeoutMs / 4)) : 10000;
      return { ok: false, error: aborted ? '请求超时' : String((e && e.message) || e), retryAfterMs, workerId: worker.id, protocol, latencyMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
    }
  }

  async _callOnce(worker, messages, signal, { tools, toolChoice } = {}) {
    const promise = this._request(worker, messages, { tools, toolChoice });
    if (!signal) return promise;
    if (signal.aborted) throw abortError();
    return Promise.race([
      promise,
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(abortError()), { once: true })),
    ]);
  }

  _account(messages, result, usage, usageKey = '') {
    const workerId = String((result && result.workerId) || '');
    const key = String(usageKey || '');
    const map = key ? this._usageByKey : this._usageByWorker;
    const bucketKey = key || workerId;
    const bucket = map.get(bucketKey) || { requests: 0, promptTokens: 0, completionTokens: 0 };
    let promptTokens;
    let completionTokens;
    if (usage) {
      promptTokens = Number(usage.promptTokens) || 0;
      completionTokens = Number(usage.completionTokens) || 0;
    } else {
      promptTokens = estimateTokens(messages).tokens;
      completionTokens = 0;
      if (result && result.ok) {
        completionTokens += estimateTokens([{ content: result.content || '' }]).tokens;
        if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
          completionTokens += estimateTokens(result.toolCalls.map((tc) => ({ content: `${tc.name}${tc.arguments}` }))).tokens;
        }
      }
    }
    this._usage.requests += 1;
    this._usage.promptTokens += promptTokens;
    this._usage.completionTokens += completionTokens;
    bucket.requests += 1;
    bucket.promptTokens += promptTokens;
    bucket.completionTokens += completionTokens;
    map.set(bucketKey, bucket);
  }

  // call(messages, { signal, tools, toolChoice, workerId, workerIds, usageKey }) → { ok, content, ... }
  // workerId：点名某个 worker（工作区「测试」用）；传 '__pool__' 或 workerIds 数组则走池内轮转与 429 秒切。
  async call(messages, { signal, tools, toolChoice, workerId = '', workerIds = null, usageKey = '' } = {}) {
    const size = estimateTokens(messages);
    if (size.chars > this.options.maxPromptChars) {
      this._stats.promptTooLong += 1;
      this.log.log(`[llm] 提示词偏大：${size.chars} 字符（≈${size.tokens} token，阈值 ${this.options.maxPromptChars}）`);
      if (this.options.strictPrompt) return { ok: false, error: `prompt-too-long：${size.chars} 字符（阈值 ${this.options.maxPromptChars}）` };
    }
    if (this.workers.length === 0) return { ok: false, error: '没有可用的翻译器' };

    const allowedSet = Array.isArray(workerIds) && workerIds.length > 0
      ? new Set(workerIds.map((x) => String(x || '').trim()).filter(Boolean))
      : null;
    const poolMode = workerId === POOL_WORKER_ID || Boolean(allowedSet && allowedSet.size > 0);

    let attempts = 0;
    for (;;) {
      if (signal && signal.aborted) return { ok: false, error: 'aborted' };
      let picked;
      if (poolMode) {
        picked = this._pickWorker(allowedSet);
        if (!picked) return { ok: false, error: allowedSet ? '子池中没有可用端点' : '没有可用的翻译器' };
      } else if (workerId) {
        const forced = this.workers.find((w) => w.id === workerId);
        if (!forced) return { ok: false, error: `翻译器不在池里：${workerId}` };
        const st = this._keyState.get(forced.id) || { until: 0 };
        picked = { worker: forced, waitMs: Math.max(0, st.until - Date.now()) };
      } else {
        picked = this._pickWorker();
      }
      if (!picked) return { ok: false, error: '没有可用的翻译器' };
      try {
        if (picked.waitMs > 0) await this._sleep(Math.min(this.options.maxCooldownMs, picked.waitMs), signal);
        await this._rpmWait(signal);
      } catch (e) { return { ok: false, error: 'aborted' }; }

      await this._acquire(signal);
      let result;
      try {
        result = await this._callOnce(picked.worker, messages, signal, { tools, toolChoice });
      } catch (e) {
        result = { ok: false, error: (e && e.message) || String(e), retryAfterMs: 0, workerId: picked.worker.id };
      } finally {
        this._release();
      }
      const usage = result && result.usage;
      this._stats.requests += 1;
      const st = this._stats.byWorker[picked.worker.id] || (this._stats.byWorker[picked.worker.id] = { requests: 0, failures: 0 });
      st.requests += 1;
      st.lastAt = Date.now();
      if (result && result.protocol) st.lastProtocol = result.protocol;

      if (result.ok) {
        this._markOk(picked.worker);
        this._autoAdjust(true, result);
        this._account(messages, result, usage, usageKey);
        return result;
      }
      st.failures += 1;
      this._stats.lastError = result.error || '';
      this._autoAdjust(false, result);
      const business = isBusinessError(result);
      if (!business) this._markCooling(picked.worker, result.retryAfterMs);
      attempts += 1;
      if (business || attempts > this.options.transportRetries || (signal && signal.aborted)) {
        this._account(messages, result, usage, usageKey);
        return result;
      }
      const alt = poolMode ? this._pickWorker(allowedSet, { peek: true }) : null;
      if (alt && alt.worker.id !== picked.worker.id && alt.waitMs === 0) {
        this._stats.transportRetries += 1;
        this.log.log(`[llm] 端点 ${picked.worker.id} 遇错冷却（${result.error || '?'}），秒切备用端点 ${alt.worker.id}（${attempts}/${this.options.transportRetries}）`);
        continue;
      }
      const waitMs = Math.min(this.options.maxCooldownMs, Math.max(this.options.minRetryWaitMs, Number(result.retryAfterMs) || 0));
      this._stats.transportRetries += 1;
      this.log.log(`[llm] 传输失败（${result.error || '?'}），${Math.round(waitMs / 1000)}s 后重试 ${attempts}/${this.options.transportRetries}`);
      try { await this._sleep(waitMs, signal); } catch (e) { return { ok: false, error: 'aborted' }; }
    }
  }

  // 取出并清零待落库用量（管线在每轮 run 结束时调用）。
  // 传 usageKey（run:...）或 workerId 时各自取独立桶；不传 = 旧的全局清零。
  takeUsage(key = '') {
    if (!key) {
      const u = this._usage;
      this._usage = { requests: 0, promptTokens: 0, completionTokens: 0 };
      this._usageByWorker.clear();
      this._usageByKey.clear();
      return u;
    }
    const map = this._usageByKey.has(key) ? this._usageByKey : this._usageByWorker;
    const u = map.get(key) || { requests: 0, promptTokens: 0, completionTokens: 0 };
    map.delete(key);
    this._usage.requests = Math.max(0, this._usage.requests - u.requests);
    this._usage.promptTokens = Math.max(0, this._usage.promptTokens - u.promptTokens);
    this._usage.completionTokens = Math.max(0, this._usage.completionTokens - u.completionTokens);
    return u;
  }

  // 工作区「测试」：点名某个 worker 直发一次。允许传池外的 worker（停用的翻译器也能测），
  // 不走轮转/重试，但照样占用并发门。
  async testWorker(worker, messages, { signal } = {}) {
    if (!worker || !worker.endpoint) return { ok: false, error: '翻译器没有 API 端点' };
    const msgs = Array.isArray(messages) && messages.length > 0 ? messages : [{ role: 'user', content: 'ping' }];
    await this._acquire(signal);
    try {
      return await this._callOnce(worker, msgs, signal);
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e), workerId: worker.id };
    } finally {
      this._release();
    }
  }

  stats() {
    const byWorker = {};
    const now = Date.now();
    for (const w of this.workers) {
      const st = this._stats.byWorker[w.id] || { requests: 0, failures: 0 };
      const ks = this._keyState.get(w.id) || { step: 0, until: 0 };
      byWorker[w.id] = { ...st, step: ks.step || 0, coolingMs: Math.max(0, (ks.until || 0) - now) };
    }
    return {
      workers: this.workers.length,
      maxInFlight: this._auto ? this._autoLimit : this.options.maxInFlight,   // auto 档显示当前动态许可（观测点）
      auto: this._auto,
      requests: this._stats.requests,
      transportRetries: this._stats.transportRetries,
      promptTooLong: this._stats.promptTooLong,
      inFlightNow: this._inFlight,
      maxObservedInFlight: this._peak,
      byWorker,
      lastError: this._stats.lastError,
    };
  }
}
