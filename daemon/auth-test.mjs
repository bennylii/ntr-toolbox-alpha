// daemon/auth-test.mjs —— 凭据加密、JWT/cookie 解析、AuthSession 登录/刷新/401 回落
// 跑法：node daemon/auth-test.mjs（不需要 mock，不发真实网络）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(path.join(here, 'auth-crypto.mjs')).href);
const A = await import(pathToFileURL(path.join(here, 'auth-session.mjs')).href);

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => { pass++; console.log('  ok  ' + name); })
        .catch((e) => { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); });
    }
    pass++;
    console.log('  ok  ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL  ' + name + '\n      ' + (e && e.message));
  }
  return Promise.resolve();
};

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const jwt = (exp, extra = {}) => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ exp, sub: 'u1', role: 'user', ...extra })}.sig`;
const nowSec = () => Math.floor(Date.now() / 1000);

class MemStore {
  constructor() { this.map = new Map(); }
  getConfig(key) { return this.map.get(key); }
  setConfig(key, value) { this.map.set(key, value); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-auth-test-'));
const keyPath = path.join(tmp, 'auth.key');

console.log('== 凭据静态加密 ==');
await t('loadOrCreateKey：首次生成 32 字节、再次读取同一密钥', () => {
  const k1 = C.loadOrCreateKey(keyPath);
  assert.equal(k1.length, 32);
  const k2 = C.loadOrCreateKey(keyPath);
  assert.deepEqual([...k2], [...k1]);
  const mode = fs.statSync(keyPath).mode & 0o777;
  if (process.platform !== 'win32') assert.equal(mode, 0o600);
});
await t('AES-256-GCM 往返；同一明文两次密文不同；篡改会抛错', () => {
  const key = C.loadOrCreateKey(keyPath);
  const a = C.encryptSecret('pa55word', key);
  const b = C.encryptSecret('pa55word', key);
  assert.ok(a.startsWith('v1:'));
  assert.notEqual(a, b);
  assert.equal(C.decryptSecret(a, key), 'pa55word');
  assert.equal(C.decryptSecret('', key), '');
  const parts = a.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => C.decryptSecret(parts.join(':'), key), /解密失败/);
  assert.throws(() => C.decryptSecret('bad-format', key), /格式/);
});
await t('decodeJwtPayload / tokenExpiry / tokenNeedsRefresh', () => {
  const token = jwt(nowSec() + 7200);
  assert.equal(C.decodeJwtPayload(token).sub, 'u1');
  assert.equal(C.tokenExpiry(token), (nowSec() + 7200) * 1000);
  assert.equal(C.tokenNeedsRefresh(jwt(nowSec() + 7200)), false);
  assert.equal(C.tokenNeedsRefresh(jwt(nowSec() + 60)), true);
  assert.equal(C.tokenNeedsRefresh('not-a-jwt'), true);
  assert.equal(C.tokenExpiry('not-a-jwt'), 0);
  assert.equal(C.tokenSummary(token).role, 'user');
});
await t('parseRefreshCookie：数组/单值、逗号分隔、URL 解码', () => {
  assert.equal(C.parseRefreshCookie(['a=1; Path=/', 'refresh-token=rt%2F1; HttpOnly; Path=/']), 'rt/1');
  assert.equal(C.parseRefreshCookie('other=x, refresh-token=abc; Path=/'), 'abc');
  assert.equal(C.parseRefreshCookie(''), '');
  assert.equal(C.parseRefreshCookie('refresh-token=; x=y'), '');
  const headers = new Headers();
  headers.set('set-cookie', 'refresh-token=zz; Path=/');
  const list = C.getSetCookieList(headers);
  assert.ok(Array.isArray(list) && list.length >= 1);
});

console.log('== AuthSession：登录 / 刷新 / 401 回落 ==');
const makeAuth = () => {
  const store = new MemStore();
  const state = { login: 0, refresh: 0, refreshFail: false, tokenSeq: 0 };
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/api/v1/auth/login')) {
      state.login += 1;
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.equal(body.app, 'n');
      if (body.password === 'wrong') return new Response('bad credentials', { status: 401 });
      state.tokenSeq += 1;
      return new Response(jwt(nowSec() + 7200, { n: state.tokenSeq }), {
        status: 200,
        headers: { 'set-cookie': `refresh-token=rt-${state.tokenSeq}; Path=/; HttpOnly` },
      });
    }
    if (String(url).includes('/api/v1/auth/refresh')) {
      state.refresh += 1;
      assert.match(String(init.headers.cookie || ''), /^refresh-token=rt-/);
      if (state.refreshFail) return new Response('expired', { status: 401 });
      state.tokenSeq += 1;
      return new Response(jwt(nowSec() + 7200, { n: state.tokenSeq }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const auth = new A.AuthSession({ store, fetchImpl, keyPath, baseUrl: 'https://auth.test', log: { log() { } }, now: () => Date.now() });
  return { auth, store, state, calls: [] };
};
await t('登录：保存 access token，密码/refresh 只存密文，status 不回显 secret', async () => {
  const { auth, store } = makeAuth();
  const r = await auth.login({ username: 'alice', password: 'pa55word', autoRefresh: true });
  assert.ok(r.tokenExp > Date.now());
  assert.equal(r.refreshSet, true);
  const raw = JSON.stringify(store.getConfig('auth'));
  assert.ok(raw.includes('alice'));
  assert.ok(!raw.includes('pa55word'), '密码不能以明文落库');
  assert.ok(!raw.includes('rt-1'), 'refresh token 不能以明文落库');
  assert.ok(!JSON.stringify(store.getConfig('tokenMeta')).includes(r.token), 'tokenMeta 不存 token');
  const status = auth.status();
  assert.equal(status.username, 'alice');
  assert.equal(status.passwordSet, true);
  assert.ok(status.tokenSet);
  assert.ok(!JSON.stringify(status).includes('pa55word'));
  assert.ok(!JSON.stringify(status).includes('rt-1'));
  assert.equal(status.tokenSource, 'login');
  assert.equal(status.autoRefresh, true);
});
await t('登录：密码留空沿用已保存密码；错误密码抛错', async () => {
  const { auth } = makeAuth();
  await auth.login({ username: 'alice', password: 'pa55word' });
  const r = await auth.login({ username: 'alice', password: '' });
  assert.ok(r.tokenExp > 0);
  await assert.rejects(() => auth.login({ username: 'alice', password: 'wrong' }), /登录失败 HTTP 401/);
});
await t('refresh：带 Cookie、更新 token；forceLogin 回落用户名密码', async () => {
  const { auth, state } = makeAuth();
  await auth.login({ username: 'alice', password: 'pa55word' });
  const r1 = await auth.refresh({ forceLogin: true });
  assert.equal(state.refresh, 1);
  assert.equal(state.login, 1);
  assert.ok(r1.tokenExp > Date.now());
  state.refreshFail = true;
  const r2 = await auth.refresh({ forceLogin: true });
  assert.equal(state.refresh, 2);
  assert.equal(state.login, 2, 'refresh 401 后应重登');
  assert.ok(r2.tokenExp > Date.now());
  assert.equal(auth.status().lastError, '');
});
await t('token 推送优先级：更晚过期才接受', async () => {
  const { auth, store } = makeAuth();
  await auth.login({ username: 'alice', password: 'pa55word' });
  const current = store.getConfig('token');
  assert.equal(auth.acceptPushedToken(jwt(nowSec() + 600)), false, '更早过期的浏览器 token 不覆盖');
  assert.equal(store.getConfig('token'), current);
  const later = jwt(nowSec() + 10800);
  assert.equal(auth.acceptPushedToken(later), true);
  assert.equal(store.getConfig('token'), later);
  assert.equal(auth.status().tokenSource, 'userscript');
});
await t('ensureFresh：临期才刷新，未配置时不动 token', async () => {
  const { auth, store, state } = makeAuth();
  await auth.login({ username: 'alice', password: 'pa55word' });
  state.refresh = 0;
  store.setConfig('token', jwt(nowSec() + 7200));
  assert.equal(await auth.ensureFresh(), store.getConfig('token'));
  assert.equal(state.refresh, 0);
  store.setConfig('token', jwt(nowSec() + 60));
  const fresh = await auth.ensureFresh();
  assert.equal(state.refresh, 1, '临期应刷新');
  assert.notEqual(fresh, jwt(nowSec() + 60));
  const empty = makeAuth();
  empty.store.setConfig('token', 'raw-token');
  assert.equal(await empty.auth.ensureFresh(), 'raw-token');
});
await t('clear：清空用户名/密码/refresh，保留 access token 由使用方决定', () => {
  const { auth, store } = makeAuth();
  store.setConfig('token', 'abc');
  auth.clear();
  const cfg = store.getConfig('auth');
  assert.equal(cfg.username, '');
  assert.equal(cfg.passwordEnc, '');
  assert.equal(cfg.refreshTokenEnc, '');
  assert.equal(store.getConfig('token'), 'abc');
  assert.equal(auth.status().configured, false);
});

await t('setAutoRefresh：开关立即落库，不影响其它凭据', () => {
  const { auth, store } = makeAuth();
  store.setConfig('auth', { username: 'alice', passwordEnc: 'x', autoRefresh: true });
  const off = auth.setAutoRefresh(false);
  assert.equal(off.autoRefresh, false);
  assert.equal(store.getConfig('auth').autoRefresh, false);
  assert.equal(store.getConfig('auth').username, 'alice', '用户名不受影响');
  const on = auth.setAutoRefresh(true);
  assert.equal(on.autoRefresh, true);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
