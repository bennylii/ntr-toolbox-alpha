// daemon/chatgpt-oauth.mjs —— ChatGPT OAuth 2.0 PKCE 登录、RS256 ID Token 验签、加密落库与自动续期（零依赖）
// 行为参考 linguagacha/src/backend/auth/chatgpt-oauth.ts + chatgpt-auth-service.ts
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import {
  loadOrCreateKey,
  encryptSecret,
  decryptSecret,
  decodeJwtPayload,
} from './auth-crypto.mjs';
import { parseModelsListResponse, CHATGPT_OAUTH_BASE_URL } from './llm-protocol.mjs';

const DEFAULT_ISSUER = 'https://auth.openai.com';
const CALLBACK_PATH = '/auth/callback';
const CLIENT_ID = 'dynamic_agent_client';
const REQUIRED_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${REQUIRED_SCOPE}`;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15 * 1000;
const REFRESH_AHEAD_MS = 60 * 1000;
const CLOCK_SKEW_MS = 30 * 1000;

const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

export function generatePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

const decodeJwtHeader = (token) => {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[0], 'base64url').toString('utf8');
    const obj = JSON.parse(json);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
};

export function verifyIdToken(idToken, { jwks, issuer, audience, nonce, now = Date.now() } = {}) {
  const raw = String(idToken || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3) throw new Error('ID Token 格式无效');
  const header = decodeJwtHeader(raw);
  if (!header || header.alg !== 'RS256') throw new Error('ID Token 签名算法不受支持（仅允许 RS256）');
  const keys = jwks && Array.isArray(jwks.keys) ? jwks.keys : [];
  const jwk = keys.find((k) => {
    if (!k || k.kty !== 'RSA') return false;
    return header.kid ? k.kid === header.kid : true;
  });
  if (!jwk) throw new Error('JWKS 中未找到匹配的签名公钥');

  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch (e) {
    throw new Error('签名公钥解析失败：' + ((e && e.message) || String(e)));
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const signature = Buffer.from(parts[2], 'base64url');
  if (!crypto.verify('RSA-SHA256', signingInput, publicKey, signature)) {
    throw new Error('ID Token 签名校验失败');
  }

  const payload = decodeJwtPayload(raw);
  if (!payload) throw new Error('ID Token 载荷解析失败');
  if (issuer && payload.iss !== issuer) throw new Error(`ID Token issuer 不匹配：${payload.iss || ''}`);
  if (audience) {
    const audOk = payload.aud === audience || (Array.isArray(payload.aud) && payload.aud.includes(audience));
    if (!audOk) throw new Error('ID Token audience 不匹配');
  }
  if (nonce && payload.nonce !== nonce) throw new Error('ID Token nonce 不匹配');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('ID Token 缺少 sub 声明');
  const expSec = Number(payload.exp);
  if (!Number.isFinite(expSec) || expSec * 1000 <= (now - CLOCK_SKEW_MS)) {
    throw new Error('ID Token 已过期');
  }

  const authClaim = payload['https://api.openai.com/auth'];
  const accountId = String((authClaim && authClaim.chatgpt_account_id) || payload.chatgpt_account_id || '').trim();
  const email = typeof payload.email === 'string' && payload.email ? payload.email : payload.sub;
  return { sub: payload.sub, email, accountId, claims: payload };
}

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const callbackPage = (title, body) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f4f4f4;color:#111;padding:32px}
.box{max-width:460px;margin:40px auto;background:#fff;border:1px solid #999;padding:20px 24px}
h1{font-size:16px;margin:0 0 10px}p{font-size:13px;line-height:1.5;margin:0;color:#333}</style>
</head><body><div class="box"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></div></body></html>`;

const readErrorPayload = async (res) => {
  let text = '';
  try { text = String(await res.text()).slice(0, 2000); } catch { /* ignore */ }
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* ignore */ }
  const code = String((parsed && (parsed.error_code || parsed.code || (typeof parsed.error === 'string' ? parsed.error : (parsed.error && parsed.error.code)))) || '');
  const msg = String((parsed && (parsed.error_description || (parsed.error && parsed.error.message) || parsed.message || (typeof parsed.error === 'string' ? parsed.error : ''))) || text || `HTTP ${res.status}`).trim();
  return { code, msg: msg.slice(0, 300), status: res.status };
};

export function createChatGptOAuth({
  store,
  fetchImpl = null,
  log = console,
  endpoints = {},
  keyPath = '',
  now = () => Date.now(),
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : ((...args) => globalThis.fetch(...args));
  const getNow = typeof now === 'function' ? now : () => Date.now();

  const issuer = String(endpoints.issuer || DEFAULT_ISSUER).replace(/\/$/, '');
  const issuerOrigin = new URL(issuer).origin;
  const authorizeUrl = String(endpoints.authorizeUrl || `${issuer}/api/accounts/authorize`);
  const tokenUrl = String(endpoints.tokenUrl || `${issuer}/api/accounts/oauth/token`);
  const metadataUrl = String(endpoints.metadataUrl || `${issuer}/.well-known/openid-configuration`);
  const apiUrl = String(endpoints.apiUrl || CHATGPT_OAUTH_BASE_URL).replace(/\/$/, '');
  const resource = String(endpoints.resource || apiUrl);

  let aesKey = null;
  const getKey = () => {
    if (aesKey) return aesKey;
    if (keyPath) aesKey = loadOrCreateKey(keyPath);
    else if (store && store.dbPath && store.dbPath !== ':memory:') {
      aesKey = loadOrCreateKey(path.join(path.dirname(store.dbPath), '.auth-key'));
    } else {
      aesKey = crypto.randomBytes(32);
    }
    return aesKey;
  };

  let pending = null;      // { attemptId, authorizeUrl, server, timer, closed }
  let refreshPromise = null;
  let lastError = '';

  const readStoredCred = () => {
    const raw = store && store.getConfig ? store.getConfig('chatgptOAuth') : null;
    if (!raw || typeof raw !== 'object' || !raw.enc) return null;
    try {
      const json = decryptSecret(raw.enc, getKey());
      const obj = JSON.parse(json);
      if (!obj || typeof obj !== 'object' || !obj.accessToken || !obj.refreshToken) return null;
      return obj;
    } catch {
      return null;
    }
  };

  const writeStoredCred = (cred) => {
    if (!store || !store.setConfig) return;
    if (!cred) {
      store.setConfig('chatgptOAuth', null);
      return;
    }
    const enc = encryptSecret(JSON.stringify(cred), getKey());
    store.setConfig('chatgptOAuth', {
      enc,
      email: cred.email || '',
      accountId: cred.accountId || '',
      expiresAt: cred.expiresAt || 0,
      updatedAt: getNow(),
    });
  };

  const getHostId = () => {
    if (!store || !store.getConfig) return crypto.randomUUID();
    const cur = String(store.getConfig('chatgptHostId') || '').trim();
    if (cur) return cur;
    const id = crypto.randomUUID();
    store.setConfig('chatgptHostId', id);
    return id;
  };

  const status = () => {
    const cred = readStoredCred();
    let st = cred ? 'connected' : 'idle';
    if (pending) st = 'pending';
    else if (lastError && !cred) st = 'error';
    return {
      connected: Boolean(cred),
      status: st,
      email: cred ? String(cred.email || '') : '',
      accountId: cred ? String(cred.accountId || '') : '',
      expiresAt: cred ? Number(cred.expiresAt || 0) : 0,
      authorizeUrl: pending ? pending.authorizeUrl : '',
      attemptId: pending ? pending.attemptId : '',
      error: lastError,
    };
  };

  const closePending = (p, markCancelled = false) => {
    if (!p) return;
    if (markCancelled) {
      p.cancelled = true;
      try { p.abortCtrl.abort(); } catch { /* ignore */ }
    }
    if (p.closed) return;
    p.closed = true;
    clearTimeout(p.timer);
    try { p.server.close(); } catch { /* ignore */ }
    try { p.server.closeAllConnections(); } catch { /* ignore */ }
    if (pending === p) pending = null;
  };

  const readOidcMetadata = async (signal) => {
    const res = await doFetch(metadataUrl, { signal });
    if (!res.ok) {
      const err = await readErrorPayload(res);
      throw new Error(`OIDC 元数据获取失败：${err.msg}`);
    }
    const data = await res.json();
    if (!data || typeof data !== 'object' || data.issuer !== issuer) {
      throw new Error('ChatGPT OIDC issuer 不匹配');
    }
    const checkEndpoint = (field) => {
      const u = new URL(String(data[field] || ''));
      if (u.origin !== issuerOrigin) throw new Error(`非法的 OIDC 端点域：${field}`);
      return u.toString();
    };
    return {
      jwksUri: checkEndpoint('jwks_uri'),
      revocationEndpoint: data.revocation_endpoint ? checkEndpoint('revocation_endpoint') : '',
    };
  };

  const requestToken = async (params, signal) => {
    const res = await doFetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: signal || AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      const info = await readErrorPayload(res);
      const terminal = params.grant_type === 'refresh_token' &&
        (TERMINAL_REFRESH_ERRORS.has(info.code) || info.status === 400 || info.status === 401);
      throw Object.assign(new Error(`ChatGPT OAuth 令牌请求失败：${info.msg}`), {
        status: info.status,
        code: info.code || 'oauth_token_error',
        authInvalid: terminal,
      });
    }
    const data = await res.json();
    if (!data || typeof data !== 'object') throw new Error('ChatGPT OAuth 返回无效 JSON');
    return data;
  };

  const extractTokenFields = (data) => {
    if (
      typeof data.access_token !== 'string' || !data.access_token ||
      typeof data.refresh_token !== 'string' || !data.refresh_token ||
      typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      typeof data.scope !== 'string'
    ) {
      throw Object.assign(new Error('ChatGPT OAuth 令牌响应缺少必要字段'), { authInvalid: true });
    }
    const scopes = data.scope.split(/\s+/u).filter(Boolean);
    if (!scopes.includes(REQUIRED_SCOPE)) {
      throw Object.assign(new Error('未授予 ChatGPT 直连套餐权限（缺少 chatgpt.tokens.use.direct）'), { authInvalid: true });
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: getNow() + data.expires_in * 1000,
      scopes,
    };
  };

  async function startLogin() {
    if (pending) closePending(pending);
    lastError = '';
    const attemptId = crypto.randomUUID();
    const state = crypto.randomBytes(32).toString('base64url');
    const nonce = crypto.randomBytes(32).toString('base64url');
    const { verifier, challenge } = generatePkce();
    const hostId = getHostId();

    let accepted = false;
    let attemptObj = null;

    const server = http.createServer(async (req, res) => {
      const u = URL.parse(req.url || '/', 'http://127.0.0.1');
      if (accepted || !u || u.pathname !== CALLBACK_PATH || u.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackPage('授权无效', '无效或重复的 OAuth 回调请求，可关闭此页面重试。'));
        return;
      }
      accepted = true;
      const errParam = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const issuedClientId = u.searchParams.get('client_id');

      if (errParam === 'access_denied') {
        lastError = '用户取消了 ChatGPT 登录授权';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackPage('已取消登录', '您已取消 ChatGPT 登录，可关闭此窗口返回控制台。'));
        closePending(attemptObj);
        return;
      }
      if (errParam || !code || !issuedClientId || issuedClientId === CLIENT_ID) {
        lastError = u.searchParams.get('error_description') || errParam || '授权回调缺少 code 或 client_id';
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          .end(callbackPage('登录失败', lastError));
        closePending(attemptObj);
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(callbackPage('授权已接收', '正在完成身份验证，请返回 NTR ToolBox Daemon 控制台查看结果。'));

      try {
        const signal = AbortSignal.any([attemptObj.abortCtrl.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]);
        const tokenData = await requestToken({
          grant_type: 'authorization_code',
          client_id: issuedClientId,
          code,
          code_verifier: verifier,
          redirect_uri: attemptObj.redirectUri,
          resource,
        }, signal);
        if (typeof tokenData.id_token !== 'string' || !tokenData.id_token) {
          throw new Error('ChatGPT OAuth 未返回 id_token');
        }
        const meta = await readOidcMetadata(signal);
        const jwksRes = await doFetch(meta.jwksUri, { signal });
        if (!jwksRes.ok) throw new Error(`JWKS 拉取失败：HTTP ${jwksRes.status}`);
        const jwks = await jwksRes.json();
        const identity = verifyIdToken(tokenData.id_token, {
          jwks,
          issuer,
          audience: issuedClientId,
          nonce,
          now: getNow(),
        });
        const fields = extractTokenFields(tokenData);
        if (attemptObj.cancelled) return;
        writeStoredCred({
          ...fields,
          clientId: issuedClientId,
          subject: identity.sub,
          email: identity.email,
          accountId: identity.accountId,
        });
        lastError = '';
        log.log(`[oauth] ChatGPT OAuth 登录成功：${identity.email}`);
      } catch (e) {
        if (!attemptObj.cancelled) {
          lastError = (e && e.message) || String(e);
          log.error(`[oauth] ChatGPT OAuth 登录失败：${lastError}`);
        }
      } finally {
        closePending(attemptObj);
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('无法启动本地 OAuth 回调监听');
    }
    const redirectUri = `http://127.0.0.1:${addr.port}${CALLBACK_PATH}`;
    const authUrlObj = new URL(authorizeUrl);
    authUrlObj.search = new URLSearchParams({
      client_id: CLIENT_ID,
      agent_name_hint: 'NTR ToolBox Daemon',
      ext_agent_host_id: hostId,
      response_type: 'code',
      redirect_uri: redirectUri,
      resource,
      scope: SCOPES,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: challenge,
    }).toString();

    attemptObj = {
      attemptId,
      authorizeUrl: authUrlObj.toString(),
      redirectUri,
      server,
      abortCtrl: new AbortController(),
      cancelled: false,
      closed: false,
      timer: null,
    };
    attemptObj.timer = setTimeout(() => {
      if (!attemptObj.closed) {
        lastError = 'ChatGPT OAuth 登录超时（超过 5 分钟未完成授权）';
        closePending(attemptObj, true);
      }
    }, LOGIN_TIMEOUT_MS);
    if (typeof attemptObj.timer.unref === 'function') attemptObj.timer.unref();
    pending = attemptObj;

    return { authorizeUrl: attemptObj.authorizeUrl, attemptId, auth: status() };
  }

  function cancelLogin() {
    if (pending) {
      closePending(pending, true);
    }
    return status();
  }

  async function refreshLocked(current) {
    try {
      const data = await requestToken({
        grant_type: 'refresh_token',
        client_id: current.clientId,
        refresh_token: current.refreshToken,
        resource,
      }, AbortSignal.timeout(HTTP_TIMEOUT_MS));
      const fields = extractTokenFields(data);
      const updated = { ...current, ...fields };
      // 只在仍处于同一账号（未被 logout 或换号）时写回
      const latest = readStoredCred();
      if (latest && latest.subject === current.subject) {
        writeStoredCred(updated);
      }
      lastError = '';
      return updated.accessToken;
    } catch (e) {
      if (e && e.authInvalid) {
        const latest = readStoredCred();
        if (latest && latest.subject === current.subject) writeStoredCred(null);
      }
      lastError = (e && e.message) || String(e);
      throw e;
    }
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    const cred = readStoredCred();
    if (!cred) {
      throw Object.assign(new Error('ChatGPT OAuth 未登录，请先在模型设置中登录 ChatGPT'), {
        code: 'oauth_not_connected',
        status: 401,
      });
    }
    if (!forceRefresh && cred.expiresAt > getNow() + REFRESH_AHEAD_MS) {
      return cred.accessToken;
    }
    if (!refreshPromise) {
      refreshPromise = refreshLocked(cred).finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  }

  async function logout() {
    cancelLogin();
    const prev = readStoredCred();
    writeStoredCred(null);
    lastError = '';
    if (prev && prev.refreshToken && prev.clientId) {
      try {
        const signal = AbortSignal.timeout(5000);
        const meta = await readOidcMetadata(signal);
        if (meta.revocationEndpoint) {
          await doFetch(meta.revocationEndpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              token: prev.refreshToken,
              token_type_hint: 'refresh_token',
              client_id: prev.clientId,
            }).toString(),
            signal,
          });
        }
      } catch { /* 本地已清空，撤销接口失败不阻断退出 */ }
    }
    return status();
  }

  async function listModels() {
    const fetchWithToken = async (token) => doFetch(`${apiUrl}/models`, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    let token = await getAccessToken();
    let res = await fetchWithToken(token);
    if (res.status === 401) {
      token = await getAccessToken({ forceRefresh: true });
      res = await fetchWithToken(token);
    }
    if (!res.ok) {
      const info = await readErrorPayload(res);
      throw Object.assign(new Error(`ChatGPT 模型列表拉取失败：${info.msg}`), { status: res.status });
    }
    const data = await res.json();
    return { url: `${apiUrl}/models`, models: parseModelsListResponse(data) };
  }

  function dispose() {
    cancelLogin();
  }

  return {
    isCustomEndpoint: Boolean(endpoints && endpoints.apiUrl),
    status,
    startLogin,
    cancelLogin,
    getAccessToken,
    logout,
    listModels,
    dispose,
  };
}
