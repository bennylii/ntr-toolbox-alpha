// daemon/auth-session.mjs —— 站点账号自动续期（用户名密码 → auth 服务 refresh-token cookie）
//
// 上游事实（C:\Users\bennyli\auth）：
// - POST /api/v1/auth/login {app:'n',username,password} → text/plain access JWT + HttpOnly refresh-token cookie（100 天）
// - POST /api/v1/auth/refresh?app=n + Cookie: refresh-token=... → 新 access JWT（refresh 不轮换、不续期）
// - access 2 小时；站点只校验签名/sub/role/crat，不校验 aud
// 本模块只保存 refresh token 与加密后的密码；access token 仍写 config.token（短命、可被油猴覆盖）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadOrCreateKey, encryptSecret, decryptSecret,
  tokenExpiry, tokenNeedsRefresh, parseRefreshCookie, getSetCookieList, tokenSummary,
} from './auth-crypto.mjs';

const DAEMON_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE = 'https://auth.novelia.cc';
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const MIN_REMAINING_MS = 20 * 60 * 1000;
const AUTH_TIMEOUT_MS = 30 * 1000;

const publicError = (err) => String((err && err.message) || err || '未知错误').slice(0, 500);

export class AuthSession {
  constructor({ store, fetchImpl, log = console, keyPath = '', baseUrl = '', now = () => Date.now() }) {
    this.store = store;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : ((...args) => globalThis.fetch(...args));
    this.log = log;
    this.keyPath = keyPath || path.join(DAEMON_DIR, '.auth-key');
    this.baseUrl = String(baseUrl || process.env.NTR_AUTH_BASE || DEFAULT_BASE).replace(/\/$/, '');
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.key = null;
    this.busy = null;
    this.timer = null;
  }

  #key() {
    if (!this.key) this.key = loadOrCreateKey(this.keyPath);
    return this.key;
  }

  #cfg() {
    const raw = this.store.getConfig('auth');
    return raw && typeof raw === 'object' ? raw : {};
  }
  #meta() {
    const raw = this.store.getConfig('authMeta');
    return raw && typeof raw === 'object' ? raw : {};
  }
  #saveMeta(patch) {
    this.store.setConfig('authMeta', { ...this.#meta(), ...(patch || {}) });
  }
  #saveCfg(patch) {
    this.store.setConfig('auth', { ...this.#cfg(), ...(patch || {}) });
  }
  #password() {
    const cfg = this.#cfg();
    if (!cfg.passwordEnc) return '';
    return decryptSecret(cfg.passwordEnc, this.#key());
  }
  #refreshToken() {
    const cfg = this.#cfg();
    if (!cfg.refreshTokenEnc) return '';
    return decryptSecret(cfg.refreshTokenEnc, this.#key());
  }

  status() {
    const cfg = this.#cfg();
    const meta = this.#meta();
    const token = this.store.getConfig('token') || '';
    const tokenMeta = this.store.getConfig('tokenMeta') || {};
    const summary = tokenSummary(token);
    return {
      configured: Boolean(cfg.username || cfg.passwordEnc || cfg.refreshTokenEnc),
      username: String(cfg.username || ''),
      passwordSet: Boolean(cfg.passwordEnc),
      autoRefresh: cfg.autoRefresh !== false,
      tokenSet: Boolean(token),
      tokenExp: Number(tokenMeta.exp) || summary.exp || 0,
      tokenSource: String(tokenMeta.source || ''),
      refreshExp: Number(meta.refreshExp) || 0,
      lastRefreshAt: Number(meta.lastRefreshAt) || 0,
      lastError: String(meta.lastError || ''),
      baseUrl: this.baseUrl,
    };
  }

  // 自动续期开关：勾选/取消立即落库（不必重新登录）
  setAutoRefresh(on) {
    this.#saveCfg({ autoRefresh: on === true });
    return this.status();
  }

  acceptPushedToken(token) {
    const next = String(token || '').trim();
    if (!next) return false;
    const nextExp = tokenExpiry(next);
    if (!nextExp) return false;
    const current = this.store.getConfig('token') || '';
    const currentExp = tokenExpiry(current);
    if (currentExp && nextExp <= currentExp + 60 * 1000) return false;
    this.store.setConfig('token', next);
    this.store.setConfig('tokenMeta', { source: 'userscript', exp: nextExp, at: this.now() });
    return true;
  }

  #storeAccess(token, source) {
    const exp = tokenExpiry(token);
    if (!exp) throw new Error('auth 服务返回的 token 无法解析');
    this.store.setConfig('token', token);
    this.store.setConfig('tokenMeta', { source, exp, at: this.now() });
    this.#saveMeta({ lastRefreshAt: this.now(), lastError: '', refreshExp: this.#refreshExpFromCookie() });
    return { tokenExp: exp, source };
  }

  #refreshExpFromCookie() {
    const exp = this.#meta().refreshExp;
    const cfg = this.#cfg();
    if (cfg.refreshExp) return Number(cfg.refreshExp) || 0;
    return Number(exp) || 0;
  }

  async #fetch(url, init) {
    let lastError = null;
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
      try {
        return await this.fetchImpl(url, { ...init, signal: controller.signal });
      } catch (err) {
        lastError = err;
        if (attempt >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('auth 请求失败');
  }

  async login({ username, password, autoRefresh } = {}) {
    return this.#exclusive(() => this.#loginInternal({ username, password, autoRefresh }));
  }

  async #loginInternal({ username, password, autoRefresh } = {}) {
    const cfg = this.#cfg();
    const user = String(username !== undefined ? username : cfg.username || '').trim();
    const pass = String(password !== undefined && password !== '' ? password : '')
      || (password === '' || password === undefined ? this.#password() : '');
    if (!user) throw new Error('用户名不能为空');
    if (!pass) throw new Error('密码不能为空（留空表示沿用已保存密码）');
    const res = await this.#fetch(`${this.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'n', username: user, password: pass }),
    });
    const body = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`登录失败 HTTP ${res.status}${body ? `：${body.slice(0, 160)}` : ''}`);
    const token = String(body || '').trim();
    if (!token) throw new Error('登录响应没有 access token');
    const refresh = parseRefreshCookie(getSetCookieList(res.headers));
    const patch = {
      username: user,
      passwordEnc: encryptSecret(pass, this.#key()),
      autoRefresh: autoRefresh === undefined ? (cfg.autoRefresh !== false) : autoRefresh === true,
    };
    if (refresh) {
      patch.refreshTokenEnc = encryptSecret(refresh, this.#key());
      // refresh JWT 的 exp（100 天）只用于展示；解析失败也不影响使用
      const payload = refresh.split('.')[1];
      if (payload) {
        try {
          const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
          patch.refreshExp = Number(json.exp) > 0 ? Number(json.exp) * 1000 : 0;
        } catch { patch.refreshExp = 0; }
      }
    }
    this.#saveCfg(patch);
    const result = this.#storeAccess(token, 'login');
    return { ...result, refreshSet: Boolean(refresh), auth: this.status() };
  }

  async refresh({ forceLogin = true } = {}) {
    return this.#exclusive(async () => {
      const cfg = this.#cfg();
      const refreshToken = this.#refreshToken();
      if (refreshToken) {
        try {
          const res = await this.#fetch(`${this.baseUrl}/api/v1/auth/refresh?app=n`, {
            method: 'POST',
            headers: { cookie: `refresh-token=${refreshToken}` },
          });
          const body = await res.text().catch(() => '');
          if (res.ok) {
            const token = String(body || '').trim();
            if (!token) throw new Error('刷新响应没有 access token');
            return { ...this.#storeAccess(token, 'refresh'), auth: this.status() };
          }
          if ([401, 403, 404].includes(res.status)) {
            // refresh 失效/封禁：清掉，尝试用户名密码重登
            this.#saveCfg({ refreshTokenEnc: '', refreshExp: 0 });
            if (!forceLogin) throw new Error(`刷新失败 HTTP ${res.status}${body ? `：${body.slice(0, 160)}` : ''}`);
          } else {
            throw new Error(`刷新失败 HTTP ${res.status}${body ? `：${body.slice(0, 160)}` : ''}`);
          }
        } catch (err) {
          if (!cfg.passwordEnc || !forceLogin) throw err;
          this.#saveMeta({ lastError: publicError(err) });
        }
      } else if (!forceLogin) {
        throw new Error('没有可用的 refresh token');
      }
      // 回退：用保存的用户名密码重新登录
      if (!cfg.username || !cfg.passwordEnc) throw new Error('refresh token 不可用，且没有保存用户名密码');
      let password = '';
      try { password = this.#password(); } catch (err) {
        this.#saveMeta({ lastError: publicError(err) });
        throw err;
      }
      const tokenCfg = this.#cfg();
      return this.#loginInternal({ username: cfg.username, password, autoRefresh: tokenCfg.autoRefresh !== false });
    });
  }

  #exclusive(fn) {
    if (this.busy) return this.busy;
    this.busy = Promise.resolve().then(fn).finally(() => { this.busy = null; });
    return this.busy;
  }

  async ensureFresh({ force = false } = {}) {
    const cfg = this.#cfg();
    if (!cfg.username && !cfg.passwordEnc && !cfg.refreshTokenEnc) return this.store.getConfig('token') || '';
    const token = this.store.getConfig('token') || '';
    if (!force && !tokenNeedsRefresh(token, this.now(), MIN_REMAINING_MS)) return token;
    try {
      const result = await this.refresh({ forceLogin: true });
      return this.store.getConfig('token') || (result && result.token) || '';
    } catch (err) {
      this.#saveMeta({ lastError: publicError(err) });
      throw err;
    }
  }

  clear() {
    this.store.setConfig('auth', {
      username: '', passwordEnc: '', refreshTokenEnc: '', autoRefresh: false,
      refreshExp: 0, baseUrl: this.baseUrl,
    });
    this.store.setConfig('authMeta', { lastError: '', lastRefreshAt: 0, refreshExp: 0 });
    return { cleared: true };
  }

  start() {
    this.stop();
    const cfg = this.#cfg();
    if (!cfg.username && !cfg.passwordEnc) return;
    this.ensureFresh().catch((err) => {
      this.#saveMeta({ lastError: publicError(err) });
      this.log.log(`[auth] 启动续期失败：${publicError(err)}`);
    });
    this.timer = setInterval(() => {
      this.ensureFresh().catch((err) => this.log.log(`[auth] 自动续期失败：${publicError(err)}`));
    }, REFRESH_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export function createAuthSession(options) {
  return new AuthSession(options);
}
