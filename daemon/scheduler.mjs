// daemon/scheduler.mjs —— LLM 调度器：全局并发门（默认单线程）+ 接口池/冷却 + 限流 + 用量记账
// 规格：docs/cleanroom/spec-06-llm-scheduler.md（LinguaGacha 思路的独立实现，非逐行翻译）
// 约束：零依赖；所有 LLM 调用必须经本调度器；不静默裁剪提示词内容（超限只告警，可开严格模式）。
// 出网形态（URL/头/请求体/响应解析）全部交给 daemon/llm-protocol.mjs —— 三协议在那儿一处实现，
// 内部消息一律是 OpenAI 中立形状，协议差异只在边界转换。引擎（GlossaryEngine）只服务油猴浏览器侧。

import { buildRequest, parseResponse, parseResponsesSse, normalizeProfile, findProfile, P_ACP, P_RESPONSES } from './llm-protocol.mjs';
import { normalizeThreshold, normalizeGeneration, normalizeRequestCfg, normalizeAgentCfg, parseApiKeys } from './worker-pool.mjs';

export const POOL_WORKER_ID = '__pool__';
const abortedResult = () => ({ ok: false, error: 'aborted', retryable: false });
const nextTime = (last, rpm) => last != null && rpm > 0 ? last + Math.ceil(60000 / rpm) : 0;
export function outputLimit(worker, purpose, fallback = 0) {
  const agent = ['agent', 'summary', 'title'].includes(purpose);
  return (agent && Number(worker?.agent?.maxOutputTokens)) || Number(worker?.threshold?.outputTokenLimit) || Number(fallback) || 0;
}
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
  if (typeof result?.retryable === 'boolean') return !result.retryable;
  const status = Number(result && result.status) || 0;
  if ([400, 401, 402, 403, 404, 413, 422].includes(status)) return true;
  const text = String((result && result.error) || '');
  return /unauthorized|forbidden|not found|invalid.{0,16}(api.?key|token)|bad request/i.test(text);
};

// 非 2xx 响应体里的结构化错误签名。status 错误字符串只保留前 180 字，长 message 会把 code 挤掉；
// 翻译管线判「硬拒译」要看原始 code/finish_reason，不能只依赖截断后的文本。
const errorSignature = (bodyText) => {
  const text = String(bodyText || '');
  let code = '';
  let finishReason = '';
  try {
    const data = JSON.parse(text);
    code = String((data && data.error && data.error.code) || (data && data.code) || '');
    finishReason = String((data && data.finish_reason) || (data && data.error && data.error.finish_reason) || '');
  } catch { /* 非 JSON 错误体 */ }
  if (!code) {
    const m = /"code"\s*:\s*"([^"]+)"/.exec(text);
    if (m) code = m[1];
  }
  if (!finishReason) {
    const m = /"finish_reason"\s*:\s*"([^"]+)"/.exec(text);
    if (m) finishReason = m[1];
  }
  return { code, finishReason };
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
  constructor({ engine, store = null, log = console, options = {}, fetchImpl, chatgptOAuth = null, acpService = null }) {
    this.engine = engine;
    this.store = store;
    this.log = log;
    this.chatgptOAuth = chatgptOAuth;
    this.acpService = acpService;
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
      allowCustomOAuthEndpoint: false,
      ...options,
    };
    this.workers = [];
    this._keyState = new Map();   // id -> { step, until, failures }
    this._workerKeyCursor = new Map();
    this._workerSlots = new Map();
    this._lastSent = new Map();
    this._index = -1;
    this._auto = Number(this.options.maxInFlight) === 0;
    this._autoLimit = this._auto ? 4 : Math.max(1, Number(this.options.maxInFlight) || 1);
    this._autoStreak = 0;
    this._wakeTimer = null;
    this._waiters = [];
    this._inFlight = 0;
    this._peak = 0;
    this._globalSent = null;
    this._usage = { requests: 0, promptTokens: 0, completionTokens: 0 };
    this._usageByWorker = new Map();
    this._usageByKey = new Map();
    this._stats = { requests: 0, transportRetries: 0, promptTooLong: 0, byWorker: {}, lastError: '' };
    if (Array.isArray(options.workers)) this.setWorkers(options.workers);
  }

  // ---- 接口池 ----
  setWorkers(workers) {
    const norm = (workers || []).filter((w) => w && (w.endpoint || (w.profile && w.profile.id === 'antigravity-acp') || w.authType === 'oauth')).map((w, i) => ({
      id: String(w.id || `w${i}`),
      model: w.model || '',
      endpoint: (w.authType === 'oauth' && !w.endpoint) ? 'https://api.openai.com/v1' : (w.endpoint || ''),
      key: w.key || '',
      concurrency: Math.max(1, Math.floor(Number(w.concurrency)) || 1),
      profile: normalizeProfile(w.profile),
      authType: w.authType === 'oauth' ? 'oauth' : 'api_key',
      presetId: String(w.presetId || ''),
      threshold: normalizeThreshold(w.threshold),
      generation: normalizeGeneration(w.generation),
      request: normalizeRequestCfg(w.request),
      agent: normalizeAgentCfg(w.agent),
    }));
    const keep = new Map();
    for (const w of norm) if (this._keyState.has(w.id)) keep.set(w.id, this._keyState.get(w.id));
    this._keyState = keep;
    for (const w of norm) if (!this._keyState.has(w.id)) this._keyState.set(w.id, { step: 0, until: 0, failures: 0 });
    this.workers = norm;
    this._index = -1;
    this._drain();
  }

  // 许可池重算（固定档与自动伸缩共用）：改上限并唤醒等待者
  _setAutoLimit(n) {
    this._autoLimit = Math.max(1, Math.floor(Number(n) || 1));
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
    this._drain();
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
    if (st && st.until <= Date.now()) this._keyState.set(worker.id, { step: 0, until: 0, failures: 0 });
  }

  _enqueue(request) {
    return new Promise(resolve => {
      const job = { ...request, resolve };
      job.cancel = () => {
        const index = this._waiters.indexOf(job);
        if (index < 0) return;
        this._waiters.splice(index, 1);
        resolve(abortedResult());
        this._drain();
      };
      if (job.signal?.aborted) { resolve(abortedResult()); return; }
      job.signal?.addEventListener('abort', job.cancel, { once: true });
      this._waiters.push(job);
      this._drain();
    });
  }

  // 一个队列同时检查全局和端点约束。被阻塞的端点不占名额，下一个请求可用其它端点。
  _drain() {
    if (this._draining) return;
    this._draining = true;
    clearTimeout(this._wakeTimer);
    let wakeAt = Infinity;
    const preparing = new Set();
    try {
      for (let j = 0; j < this._waiters.length;) {
        const job = this._waiters[j];
        const remove = () => {
          this._waiters.splice(j, 1);
          job.signal?.removeEventListener('abort', job.cancel);
        };
        if (job.signal?.aborted || job.tokenError) {
          remove();
          job.resolve(job.signal?.aborted ? abortedResult() : job.tokenError);
          continue;
        }
        const pool = job.probe ? [job.probe] : this.workers;
        let found = false, worker;
        for (let i = 1; i <= pool.length; i++) {
          const index = (this._index + i) % pool.length;
          const w = pool[index];
          if (job.allowed && !job.allowed.has(w.id)) continue;
          found = true;
          const limit = w.threshold?.concurrencyLimit || 0;
          if (this._inFlight >= this._autoLimit || preparing.has(w.id) || (limit && this._workerSlots.get(w.id) >= limit)) continue;
          const ready = Math.max(nextTime(this._globalSent, this.options.rpm), nextTime(this._lastSent.get(w.id), w.threshold?.rpmLimit),
            this._keyState.get(w.id)?.until || 0, job.retryId === w.id ? job.retryAt : 0);
          if (ready > Date.now()) { wakeAt = Math.min(wakeAt, ready); continue; }
          if (w.authType === 'oauth' && !job.tokenReady) {
            preparing.add(w.id);
            if (!job.preparing) this._prepareToken(job);
            break;
          }
          worker = w;
          if (!job.probe) this._index = index;
          break;
        }
        if (!found) {
          remove();
          job.resolve({ ok: false, retryable: false,
            error: job.fixed ? '翻译器不在池里：' + job.fixed : (job.allowed ? '子池中没有可用端点' : '没有可用的翻译器') });
          continue;
        }
        if (!worker) { j++; continue; }
        remove();
        this._inFlight++;
        this._peak = Math.max(this._peak, this._inFlight);
        this._workerSlots.set(worker.id, (this._workerSlots.get(worker.id) || 0) + 1);
        this._send(job, worker).then(job.resolve, e => job.resolve({ ok: false, error: e.message, retryable: false }));
      }
    } finally {
      this._draining = false;
      if (Number.isFinite(wakeAt)) this._wakeTimer = setTimeout(() => this._drain(), Math.max(1, wakeAt - Date.now()));
    }
  }

  async _prepareToken(job) {
    job.preparing = true;
    try {
      if (!this.chatgptOAuth) throw Error('未装配 ChatGPT OAuth 服务');
      job.oauthToken = await this.chatgptOAuth.getAccessToken({ forceRefresh: !!job.refresh });
      job.tokenReady = true;
    } catch (e) {
      job.tokenError = { ok: false, status: e.status || 401, error: e.message, retryable: false };
    } finally {
      job.preparing = false;
      queueMicrotask(() => this._drain());
    }
  }

  async _send(job, worker) {
    const id = worker.id;
    try {
      const cap = worker.threshold?.inputTokenLimit || 0;
      if (cap && job.tokens > cap) {
        this._stats.promptTooLong++;
        const error = 'prompt-too-long：≈' + job.tokens + ' token（模型上限 ' + cap + '）';
        if (this.options.strictPrompt) return { ok: false, retryable: false, error };
        this.log.log('[llm] ' + id + ' ' + error);
      }
      const sent = () => {
        this._globalSent = Date.now();
        this._lastSent.set(id, this._globalSent);
      };
      let result;
      try { result = await this._request(worker, job.messages, { ...job, sent }); }
      catch (e) { result = { ok: false, workerId: id, error: e.message }; }
      if (job.signal?.aborted) return abortedResult();
      if (result.status === 401 && worker.authType === 'oauth' && !job.refresh) return { ...result, refresh: true };
      if (job.probe || result.configuration) return result;
      this._stats.requests++;
      const st = this._stats.byWorker[id] ||= { requests: 0, failures: 0 };
      st.requests++;
      st.lastAt = Date.now();
      if (result.protocol) st.lastProtocol = result.protocol;
      if (result.ok) this._markOk(worker);
      else {
        st.failures++;
        this._stats.lastError = result.error || '';
        if (!isBusinessError(result)) this._markCooling(worker, result.retryAfterMs);
      }
      this._autoAdjust(result.ok, result);
      return result;
    } finally {
      this._inFlight--;
      const remaining = this._workerSlots.get(id) - 1;
      if (remaining) this._workerSlots.set(id, remaining);
      else this._workerSlots.delete(id);
      this._drain();
    }
  }

  async _dispatch(job) {
    const result = await this._enqueue(job);
    if (!result.refresh) return result;
    return this._enqueue({ ...job, allowed: new Set([result.workerId]), fixed: result.workerId, refresh: true });
  }

  _nextApiKey(worker) {
    const keys = parseApiKeys(worker && worker.key);
    if (keys.length === 0) return '';
    if (keys.length === 1) return keys[0];
    const cur = this._workerKeyCursor.get(worker.id) || 0;
    const idx = cur % keys.length;
    this._workerKeyCursor.set(worker.id, (idx + 1) % keys.length);
    return keys[idx];
  }

  // ---- 请求执行（协议形态全在 llm-protocol 里，这里只管超时/错误/用量） ----
  async _request(worker, messages, { tools, toolChoice, signal, purpose, oauthToken, sent }) {
    const timeoutMs = this.options.timeoutMs || 300000;
    const temperature = this.options.temperature === undefined ? 0.3 : this.options.temperature;
    const profile = normalizeProfile(worker.profile);
    const protocol = findProfile(profile.id).protocol;
    const effectiveMaxTokens = outputLimit(worker, purpose, this.options.maxTokens);
    const startedAt = Date.now();

    if (protocol === P_ACP) {
      if (!this.acpService) {
        return { ok: false, status: 500, error: '未装配 Antigravity ACP 服务', retryAfterMs: 0, workerId: worker.id, protocol, latencyMs: 0 };
      }
      try {
        const thinkingLevel = (profile.values && profile.values.reasoning_effort) || 'DEFAULT';
        sent();
        const parsed = await this.acpService.complete({
          model: worker.model,
          thinkingLevel,
          messages: messages.map(({ replay, ...neutral }) => neutral),
          tools,
          signal,
        });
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
        if (signal && signal.aborted) throw abortError();
        const status = Number(e && e.status) || undefined;
        const retryAfterMs = Number(e && e.retryAfterMs) || (status === 429 ? 30000 : 0);
        return { ok: false, status, error: (e && e.message) || String(e), retryAfterMs, workerId: worker.id, protocol, latencyMs: Date.now() - startedAt };
      }
    }

    const isOAuth = worker.authType === 'oauth';
    const apiKeyOverride = isOAuth ? '' : this._nextApiKey(worker);
    const allowCustomOAuthEndpoint = Boolean(this.options.allowCustomOAuthEndpoint || (this.chatgptOAuth && this.chatgptOAuth.isCustomEndpoint));
    const buildOnce = (tok) => buildRequest({
      worker,
      messages,
      tools,
      toolChoice,
      temperature,
      maxTokens: effectiveMaxTokens,
      thinking: this.options.thinking,
      oauthToken: tok,
      allowCustomOAuthEndpoint,
      apiKeyOverride,
    });

    let built;
    try {
      built = buildOnce(oauthToken);
    } catch (e) {
      return { ok: false, configuration: true, retryable: false, errorCode: e.code, status: Number(e && e.status) || 400, error: (e && e.message) || String(e), retryAfterMs: 0, workerId: worker.id, protocol, latencyMs: Date.now() - startedAt };
    }

    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
    const fetchSig = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
    try {
      const body = JSON.stringify(built.body);
      sent();
      const res = await this._callFetch(built.url, {
        method: 'POST', headers: built.headers, body,
        ...(isOAuth ? { redirect: 'error' } : {}), signal: fetchSig,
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
        const sig = errorSignature(bodyText);
        return { ok: false, status: res.status, error: `HTTP ${res.status}${detail ? '：' + detail : ''}`, errorCode: sig.code, errorFinishReason: sig.finishReason, retryAfterMs, workerId: worker.id, protocol: built.protocol, latencyMs: Date.now() - startedAt };
      }
      const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
      const eventStream = /text\/event-stream/i.test(contentType);
      if (eventStream && built.protocol !== P_RESPONSES) {
        await res.body?.cancel?.();
        return { ok: false, errorCode: 'protocol_mismatch', error: `${built.protocol} 收到不支持的 SSE`, retryable: false, workerId: worker.id, protocol };
      }
      const parsed = (built.stream || eventStream)
        ? parseResponsesSse(await res.text())
        : parseResponse(await res.json(), built.protocol, worker);
      if (protocol === P_RESPONSES && (parsed.truncated || ['refusal','content_filter'].includes(parsed.finishReason))) {
        return { ...parsed, ok: false, error: `Responses ${parsed.finishReason}`, errorCode: parsed.truncated ? 'max_output_tokens' : parsed.finishReason, retryable: false, workerId: worker.id, protocol };
      }
      return {
        ok: true,
        content: parsed.content,
        reasoning: parsed.reasoning,
        toolCalls: parsed.toolCalls,
        finishReason: parsed.finishReason,
        truncated: parsed.truncated,
        usage: parsed.usage,
        workerId: worker.id,
        protocol: built.protocol,
        ...(purpose === 'agent' && parsed.replay ? { replay: parsed.replay } : {}),
        latencyMs: Date.now() - startedAt,
      };
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      if (e?.retryable != null) return { ok: false, status: e.status, responseStatus: e.responseStatus, errorCode: e.code, error: e.message, retryable: e.retryable, workerId: worker.id, protocol };
      const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || e)));
      const retryAfterMs = aborted ? Math.min(300000, Math.max(15000, timeoutMs / 4)) : 10000;
      return { ok: false, error: aborted ? '请求超时' : String((e && e.message) || e), retryAfterMs, workerId: worker.id, protocol: built.protocol, latencyMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
    }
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
          completionTokens += estimateTokens(result.toolCalls.map((tc) => ({ content: `${tc.name}${tc.argsRaw}` }))).tokens;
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
  async call(messages, { signal, tools, toolChoice, workerId = '', workerIds = null, usageKey = '', purpose = 'translate' } = {}) {
    const size = estimateTokens(messages);
    if (size.chars > this.options.maxPromptChars) {
      this._stats.promptTooLong += 1;
      this.log.log(`[llm] 提示词偏大：${size.chars} 字符（≈${size.tokens} token，阈值 ${this.options.maxPromptChars}）`);
      if (this.options.strictPrompt) return { ok: false, error: `prompt-too-long：${size.chars} 字符（阈值 ${this.options.maxPromptChars}）` };
    }
    if (this.workers.length === 0) return { ok: false, error: '没有可用的翻译器' };

    const subpool = Array.isArray(workerIds) && workerIds.length ? new Set(workerIds.map(String)) : null;
    const fixed = !subpool && workerId !== POOL_WORKER_ID ? workerId : '';
    const job = { messages, tools, toolChoice, purpose, signal, tokens: size.tokens, fixed, allowed: fixed ? new Set([fixed]) : subpool };
    for (let attempt = 0; ; attempt++) {
      const result = await this._dispatch(job);
      if (result.configuration || result.error === 'aborted' || !result.workerId) return result;
      if (result.ok || isBusinessError(result) || attempt >= this.options.transportRetries) {
        if (!result.ok && !isBusinessError(result)) result.retryExhausted = true;
        this._account(messages, result, result.usage, usageKey);
        return result;
      }
      this._stats.transportRetries++;
      job.retryId = result.workerId;
      job.retryAt = Date.now() + Math.min(this.options.maxCooldownMs, Math.max(this.options.minRetryWaitMs, result.retryAfterMs || 0));
      this.log.log('[llm] ' + result.workerId + ' 传输失败，重试 ' + (attempt + 1) + '/' + this.options.transportRetries);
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
    const isAcp = Boolean(worker && worker.profile && worker.profile.id === 'antigravity-acp');
    if (!worker || (!worker.endpoint && !isAcp)) return { ok: false, error: '翻译器没有 API 端点' };
    const msgs = Array.isArray(messages) && messages.length > 0 ? messages : [{ role: 'user', content: 'ping' }];
    return this._dispatch({ probe: worker, purpose: 'probe', messages: msgs, signal });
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
      inFlightNow: this._inFlight, waiting: this._waiters.length,
      maxObservedInFlight: this._peak,
      byWorker,
      lastError: this._stats.lastError,
    };
  }
}
