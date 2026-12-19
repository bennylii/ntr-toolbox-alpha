// daemon/chatgpt-oauth-test.mjs —— ChatGPT OAuth PKCE / RS256 JWKS / 加密落库 / 单飞续期 / 模型拉取 单测
// 跑法：node daemon/chatgpt-oauth-test.mjs（无需外部网络与 mock-llm）
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const {
  generatePkce,
  verifyIdToken,
  createChatGptOAuth,
} = await import(pathToFileURL(path.join(here, 'chatgpt-oauth.mjs')).href);

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + ((e && e.stack) || (e && e.message) || e));
  }
};

const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', use: 'sig', alg: 'RS256' };
const signJwt = (header, payload, key = privateKey) => {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const body = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(body, 'utf8'), key).toString('base64url');
  return `${body}.${sig}`;
};

console.log('== PKCE 与 RS256 ID Token 验签 ==');
await t('generatePkce 生成符合 RFC 7636 S256 的 verifier/challenge', () => {
  const { verifier, challenge } = generatePkce();
  assert.ok(verifier.length >= 43);
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
});

await t('verifyIdToken 解析有效 RS256 Token 并提取账号身份', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = signJwt(
    { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
    {
      iss: 'https://auth.test',
      aud: 'cid-1',
      nonce: 'n-1',
      sub: 'user-abc',
      email: 'alice@example.com',
      exp: nowSec + 300,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-999' },
    },
  );
  const out = verifyIdToken(jwt, {
    jwks: { keys: [pubJwk] },
    issuer: 'https://auth.test',
    audience: 'cid-1',
    nonce: 'n-1',
    now: nowSec * 1000,
  });
  assert.equal(out.sub, 'user-abc');
  assert.equal(out.email, 'alice@example.com');
  assert.equal(out.accountId, 'acct-999');
});

await t('verifyIdToken 拒绝篡改签名 / 算法不对 / 错误受众 / 错误 nonce / 过期 Token', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const basePayload = {
    iss: 'https://auth.test',
    aud: 'cid-1',
    nonce: 'n-1',
    sub: 'user-abc',
    exp: nowSec + 300,
  };
  const good = signJwt({ alg: 'RS256', kid: 'test-kid-1' }, basePayload);
  const parts = good.split('.');
  const tamperedPayload = Buffer.from(JSON.stringify({ ...basePayload, sub: 'evil' })).toString('base64url');
  const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
  const hsJwt = signJwt({ alg: 'HS256', kid: 'test-kid-1' }, basePayload);
  const expired = signJwt({ alg: 'RS256', kid: 'test-kid-1' }, { ...basePayload, exp: nowSec - 120 });

  assert.throws(() => verifyIdToken('not-a-jwt', { jwks: { keys: [pubJwk] } }), /格式无效/);
  assert.throws(() => verifyIdToken(hsJwt, { jwks: { keys: [pubJwk] } }), /仅允许 RS256/);
  assert.throws(() => verifyIdToken(tampered, { jwks: { keys: [pubJwk] } }), /签名校验失败/);
  assert.throws(() => verifyIdToken(good, { jwks: { keys: [pubJwk] }, issuer: 'https://other' }), /issuer/);
  assert.throws(() => verifyIdToken(good, { jwks: { keys: [pubJwk] }, audience: 'cid-other' }), /audience/);
  assert.throws(() => verifyIdToken(good, { jwks: { keys: [pubJwk] }, nonce: 'n-wrong' }), /nonce/);
  assert.throws(() => verifyIdToken(expired, { jwks: { keys: [pubJwk] }, now: nowSec * 1000 }), /已过期/);
});

console.log('== 本地 OAuth 闭环 / 加密持久化 / 单飞刷新 / 401 重试 / 注销 ==');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-oauth-test-'));
const keyPath = path.join(tmpDir, '.auth-key');

const makeStore = () => {
  const map = new Map();
  return {
    dbPath: path.join(tmpDir, 'mock.db'),
    getConfig: (k) => (map.has(k) ? map.get(k) : null),
    setConfig: (k, v) => { if (v === null) map.delete(k); else map.set(k, v); },
    _raw: map,
  };
};

let server = null;
const mockState = {
  expectedChallenge: '',
  expectedNonce: '',
  tokenCalls: 0,
  refreshCalls: 0,
  revokeCalls: [],
  activeAccessToken: 'at-1',
  refreshInvalidGrant: false,
  refreshFailOnceWithRevoke: false,
  modelsCalls: 0,
};

let issuerBase = '';
server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', issuerBase);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyStr = Buffer.concat(chunks).toString('utf8');

  if (req.method === 'GET' && u.pathname === '/.well-known/openid-configuration') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      issuer: issuerBase,
      jwks_uri: `${issuerBase}/jwks.json`,
      revocation_endpoint: `${issuerBase}/oauth/revoke`,
    }));
    return;
  }
  if (req.method === 'GET' && u.pathname === '/jwks.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [pubJwk] }));
    return;
  }
  if (req.method === 'POST' && u.pathname === '/oauth/token') {
    mockState.tokenCalls += 1;
    const p = new URLSearchParams(bodyStr);
    const grant = p.get('grant_type');
    if (grant === 'authorization_code') {
      const verifier = p.get('code_verifier') || '';
      const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (computed !== mockState.expectedChallenge) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'pkce mismatch' }));
        return;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signJwt(
        { alg: 'RS256', kid: 'test-kid-1' },
        {
          iss: issuerBase,
          aud: p.get('client_id'),
          nonce: mockState.expectedNonce,
          sub: 'sub-user-1',
          email: 'oauth-user@openai.test',
          exp: nowSec + 300,
          'https://api.openai.com/auth': { chatgpt_account_id: 'acct-oauth-1' },
        },
      );
      mockState.activeAccessToken = 'at-1';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 120,
        scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        id_token: idToken,
      }));
      return;
    }
    if (grant === 'refresh_token') {
      mockState.refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      if (mockState.refreshInvalidGrant) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token expired' }));
        return;
      }
      mockState.activeAccessToken = 'at-refreshed-' + mockState.refreshCalls;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        access_token: mockState.activeAccessToken,
        refresh_token: 'rt-2',
        expires_in: 3600,
        scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      }));
      return;
    }
    res.writeHead(400).end('{}');
    return;
  }
  if (req.method === 'POST' && u.pathname === '/oauth/revoke') {
    const p = new URLSearchParams(bodyStr);
    mockState.revokeCalls.push({ token: p.get('token'), clientId: p.get('client_id') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  if (req.method === 'GET' && u.pathname === '/v1/models') {
    mockState.modelsCalls += 1;
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + mockState.activeAccessToken) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'token stale' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { id: 'gpt-5', visibility: 'list' },
        { id: 'gpt-internal-hidden', visibility: 'hidden' },
        { id: 'gpt-5-mini' },
      ],
    }));
    return;
  }
  res.writeHead(404).end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
issuerBase = `http://127.0.0.1:${server.address().port}`;
const endpoints = {
  issuer: issuerBase,
  authorizeUrl: `${issuerBase}/authorize`,
  tokenUrl: `${issuerBase}/oauth/token`,
  metadataUrl: `${issuerBase}/.well-known/openid-configuration`,
  apiUrl: `${issuerBase}/v1`,
};
const silentLog = { log: () => {}, error: () => {} };

try {
  const store = makeStore();
  let fakeNow = Date.now();
  const oauth = createChatGptOAuth({ store, endpoints, keyPath, log: silentLog, now: () => fakeNow });

  await t('cancelLogin 能中止挂起登录且不写入凭据', async () => {
    const start = await oauth.startLogin();
    assert.equal(start.auth.status, 'pending');
    const authUrl = new URL(start.authorizeUrl);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const redirectUri = authUrl.searchParams.get('redirect_uri');
    const state = authUrl.searchParams.get('state');
    const afterCancel = oauth.cancelLogin();
    assert.equal(afterCancel.status, 'idle');
    let err = null;
    try { await fetch(`${redirectUri}?code=abc&state=${state}&client_id=cid`); } catch (e) { err = e; }
    assert.ok(err !== null, '取消后回调服务器应关闭');
    assert.equal(store.getConfig('chatgptOAuth'), null);
  });

  await t('完整 PKCE 回调换取 Token、JWKS 验签并 AES-GCM 加密写入 store', async () => {
    const start = await oauth.startLogin();
    const u = new URL(start.authorizeUrl);
    const redirectUri = u.searchParams.get('redirect_uri');
    const state = u.searchParams.get('state');
    mockState.expectedChallenge = u.searchParams.get('code_challenge');
    mockState.expectedNonce = u.searchParams.get('nonce');

    const cbRes = await fetch(`${redirectUri}?code=code-1&state=${state}&client_id=issued-cid-99`);
    assert.equal(cbRes.status, 200);
    const done = await waitFor(() => oauth.status().connected);
    assert.ok(done, '登录状态应在异步换取后转为 connected');
    const st = oauth.status();
    assert.equal(st.email, 'oauth-user@openai.test');
    assert.equal(st.accountId, 'acct-oauth-1');

    const raw = store.getConfig('chatgptOAuth');
    assert.ok(raw && typeof raw.enc === 'string' && raw.enc.startsWith('v1:'));
    assert.ok(!raw.enc.includes('at-1') && !raw.enc.includes('rt-1'), '加密载荷中不得出现明文令牌');

    const oauthReloaded = createChatGptOAuth({ store, endpoints, keyPath, log: silentLog, now: () => fakeNow });
    assert.equal(oauthReloaded.status().connected, true);
    assert.equal(await oauthReloaded.getAccessToken(), 'at-1');
    oauthReloaded.dispose();
  });

  await t('并发 getAccessToken 触发单飞刷新（5 路并发只发 1 次 refresh_token）', async () => {
    mockState.refreshCalls = 0;
    // 当前 token expires_in = 120s，将虚拟时间拨快 90s（进入 REFRESH_AHEAD_MS = 60s 窗口）
    fakeNow += 90_000;
    const tokens = await Promise.all([
      oauth.getAccessToken(),
      oauth.getAccessToken(),
      oauth.getAccessToken(),
      oauth.getAccessToken(),
      oauth.getAccessToken(),
    ]);
    assert.equal(mockState.refreshCalls, 1);
    assert.ok(tokens.every((tok) => tok === mockState.activeAccessToken));
  });

  await t('listModels 遇 401 自动 forceRefresh 重试并过滤 visibility !== list', async () => {
    // 服务端主动让旧 activeAccessToken 失效，迫使第一次 GET /models 返回 401
    mockState.activeAccessToken = 'server-rotated-old';
    const prevRefresh = mockState.refreshCalls;
    const res = await oauth.listModels();
    assert.equal(mockState.refreshCalls, prevRefresh + 1);
    assert.deepEqual(res.models.map((m) => m.id), ['gpt-5', 'gpt-5-mini']);
  });

  await t('refresh 返回 invalid_grant 时清空本地凭据并报错', async () => {
    mockState.refreshInvalidGrant = true;
    await assert.rejects(() => oauth.getAccessToken({ forceRefresh: true }), /invalid_grant|过期|失败/);
    assert.equal(oauth.status().connected, false);
    assert.equal(store.getConfig('chatgptOAuth'), null);
    mockState.refreshInvalidGrant = false;
  });

  await t('logout 触发 OAuth revocation 并清空本地会话', async () => {
    const start = await oauth.startLogin();
    const u = new URL(start.authorizeUrl);
    mockState.expectedChallenge = u.searchParams.get('code_challenge');
    mockState.expectedNonce = u.searchParams.get('nonce');
    await fetch(`${u.searchParams.get('redirect_uri')}?code=code-2&state=${u.searchParams.get('state')}&client_id=issued-cid-88`);
    await waitFor(() => oauth.status().connected);

    mockState.revokeCalls = [];
    const st = await oauth.logout();
    assert.equal(st.connected, false);
    assert.equal(st.status, 'idle');
    assert.equal(mockState.revokeCalls.length, 1);
    assert.equal(mockState.revokeCalls[0].clientId, 'issued-cid-88');
  });

  oauth.dispose();
} finally {
  server.close();
  server.closeAllConnections?.();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nchatgpt-oauth-test: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
