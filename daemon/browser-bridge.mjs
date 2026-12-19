// daemon/browser-bridge.mjs —— daemon ↔ n.novelia.cc 页面上的 addon 抓取通道
//
// addon（1.9.x）只提供传输能力：Addon.fetch / tabFetch / tabDomQuery / cookiesPatch。
// daemon 把爬虫的每个 HTTP 请求放进队列，油猴长轮询取走、调 addon、把响应回填。
// 这里只做内存队列与 URL/方法白名单；不落盘、不记 body。
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 90000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const ALLOWED_HOSTS = [
  'syosetu.com',
  'kakuyomu.jp',
  'novelup.plus',
  'syosetu.org',
  'h.syosetu.org',
  'alphapolis.co.jp',
  'www.alphapolis.co.jp',
  'pixiv.net',
  'www.pixiv.net',
  'i.pximg.net',
];
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST']);

export function hostAllowed(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

const bodyToBuffer = (body) => {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return Buffer.from(String(body), 'utf8');
};

export class BrowserBridge {
  constructor({ log = console, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.log = log;
    this.timeoutMs = Math.max(5000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.pending = new Map();   // id -> { request, resolve, reject, timer }
    this.queue = [];            // 待取 id
    this.waiters = [];          // next() 的等待者
    this.version = '';
    this.addonAvailable = null;  // null=未知, true=扩展就绪, false=页面明确汇报无扩展
    this.lastSeen = 0;
  }

  status() {
    return {
      connected: Date.now() - this.lastSeen < 90 * 1000,
      addonAvailable: this.addonAvailable,
      version: this.version,
      lastSeen: this.lastSeen,
      pending: this.queue.length,
      inflight: this.pending.size - this.queue.length,
    };
  }

  hello(info = {}) {
    this.version = String(info.version || this.version || '').slice(0, 40);
    if (typeof info.addonAvailable === 'boolean') this.addonAvailable = info.addonAvailable;
    else if (this.version) this.addonAvailable = true;
    this.lastSeen = Date.now();
    return this.status();
  }

  pendingCount() {
    return this.queue.length;
  }

  #wake() {
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve(this.queue.length ? this.#take() : null);
  }

  #take() {
    const id = this.queue.shift();
    const item = id ? this.pending.get(id) : null;
    if (!item) return null;
    return { id, ...item.request };
  }

  next(waitMs = 20000) {
    this.lastSeen = Date.now();
    if (this.queue.length > 0) return Promise.resolve(this.#take());
    if (!(waitMs > 0)) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.lastSeen = Date.now();
        const index = this.waiters.indexOf(onReady);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(value);
      };
      const onReady = (value) => finish(value);
      const timer = setTimeout(() => finish(null), Math.min(30000, Math.max(1000, waitMs)));
      this.waiters.push(onReady);
    });
  }

  // 供 ky 使用的 fetch：返回真正的 Response（Node 24 全局）
  async fetch(input, init = {}) {
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const id = crypto.randomUUID();
    const body = bodyToBuffer(init && init.body);
    if (body.length > MAX_BODY_BYTES) throw new Error('浏览器抓取请求体过大');
    const headers = {};
    const sourceHeaders = (init && init.headers) || (input && input.headers) || {};
    if (sourceHeaders && typeof sourceHeaders.forEach === 'function') {
      sourceHeaders.forEach((value, key) => { headers[key] = value; });
    } else {
      for (const [key, value] of Object.entries(sourceHeaders)) headers[key] = String(value);
    }
    return this.request({
      url: rawUrl,
      method,
      headers,
      bodyB64: body.length ? body.toString('base64') : '',
      transport: 'fetch',
    });
  }

  request({ url, method = 'GET', headers = {}, bodyB64 = '', body = undefined, transport = 'fetch', tabUrl = '', provider = '', forceWaitForLoad = false }) {
    if (this.addonAvailable === false) {
      return Promise.reject(new Error('站点页面未检测到 auto-novel Addon 扩展（已快速失败，请确认扩展已安装或将爬虫传输改为直连）'));
    }
    const upper = String(method || 'GET').toUpperCase();
    if (!hostAllowed(url)) return Promise.reject(new Error(`浏览器抓取不允许的目标：${String(url).slice(0, 120)}`));
    if (!ALLOWED_METHODS.has(upper)) return Promise.reject(new Error(`浏览器抓取不允许的方法：${upper}`));
    const rawBody = body !== undefined ? bodyToBuffer(body) : Buffer.from(String(bodyB64 || ''), 'base64');
    if (rawBody.length > MAX_BODY_BYTES) return Promise.reject(new Error('浏览器抓取请求体过大'));
    const id = crypto.randomUUID();
    const request = {
      url: String(url), method: upper, headers,
      bodyB64: rawBody.length ? rawBody.toString('base64') : '',
      transport: transport === 'tab' ? 'tab' : 'fetch',
      tabUrl: String(tabUrl || ''),
      provider: String(provider || ''),
      forceWaitForLoad: forceWaitForLoad === true,
      timeoutMs: this.timeoutMs,
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const index = this.queue.indexOf(id);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new Error(`浏览器抓取超时（${request.timeoutMs}ms）：${request.url.slice(0, 100)}`));
      }, request.timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        request,
        resolve: (response) => { clearTimeout(timer); resolve(response); },
        reject: (err) => { clearTimeout(timer); reject(err); },
        timer,
      });
      this.queue.push(id);
      this.#wake();
    });
  }

  resolve(payload = {}) {
    const id = String(payload.id || '');
    const item = this.pending.get(id);
    if (!item) throw new Error('抓取请求不存在或已超时');
    this.pending.delete(id);
    if (payload.error) {
      item.reject(new Error(String(payload.error).slice(0, 500)));
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(payload.headers && typeof payload.headers === 'object' ? payload.headers : {})) {
      try { headers.set(key, String(value)); } catch { /* 非法响应头忽略 */ }
    }
    let body = Buffer.alloc(0);
    try {
      body = payload.bodyB64 ? Buffer.from(String(payload.bodyB64), 'base64') : Buffer.alloc(0);
    } catch {
      item.reject(new Error('浏览器响应体 base64 非法'));
      return;
    }
    const status = Math.max(200, Math.min(599, Number(payload.status) || 200));
    // 204/205/304 是 null-body 状态：传任何 body（哪怕空 Buffer）Response 构造都会抛
    const nullBody = status === 204 || status === 205 || status === 304;
    item.resolve(new Response(nullBody ? null : body, { status, statusText: String(payload.statusText || ''), headers }));
  }

  // 进程收尾：所有等待中的请求立即失败（避免 daemon 退出时挂住）
  close(error = '浏览器通道已关闭') {
    for (const [id, item] of this.pending) {
      this.pending.delete(id);
      item.reject(new Error(error));
    }
    this.queue.length = 0;
    this.#wake();
  }
}
