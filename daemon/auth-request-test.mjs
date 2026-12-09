// daemon/auth-request-test.mjs —— 「从站点同步」请求标志单测（纯函数，无需 mock）
// 盯住的核心语义：多写入方共用一个槽位时，带翻译器清单的请求不得被仅凭据请求降级。
import assert from 'node:assert/strict';
import { AUTH_REQUEST_TTL_MS, authRequestFresh, requestAuth, isAuthRequestSatisfied, describeAuthRequest } from './auth-request.mjs';

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass += 1; console.log('  ok  ' + name); } catch (e) { fail += 1; console.log('FAIL  ' + name + '\n      ' + (e && e.message)); }
};

// 最小 store 桩（只用到 getConfig/setConfig 两个方法）
const makeStore = (initial = null) => {
  let authRequest = initial;
  return {
    getConfig: (k) => (k === 'authRequest' ? authRequest : null),
    setConfig: (k, v) => { if (k === 'authRequest') authRequest = v; },
    peek: () => authRequest,
  };
};

console.log('== 置位 / 读取 / TTL ==');
t('requestAuth 置位：at 为当前时间，缺省仅凭据', () => {
  const store = makeStore();
  const r = requestAuth(store, {}, 1000);
  assert.equal(r.at, 1000);
  assert.equal(r.withWorkers, false);
  assert.equal(authRequestFresh(store, 1000).at, 1000);
});
t('withWorkers=true 正常置位', () => {
  const store = makeStore();
  const r = requestAuth(store, { withWorkers: true }, 1000);
  assert.equal(r.withWorkers, true);
});
t('TTL 边界：窗口内有效、到期即失效', () => {
  const store = makeStore();
  requestAuth(store, {}, 1000);
  assert.ok(authRequestFresh(store, 1000 + AUTH_REQUEST_TTL_MS - 1));
  assert.equal(authRequestFresh(store, 1000 + AUTH_REQUEST_TTL_MS), null, '刚好满 5 分钟算过期');
});
t('空槽位 / 无 at / 坏 store 都不抛', () => {
  assert.equal(authRequestFresh(makeStore(), 1000), null);
  assert.equal(authRequestFresh(makeStore({ ua: 'x' }), 1000), null, '缺 at 视为无请求');
  assert.equal(authRequestFresh(null, 1000), null);
  assert.equal(requestAuth(null, {}), null);
});

console.log('== 不降级（本轮核心回归）==');
t('已挂起的 withWorkers 请求不被后续仅凭据请求抹掉（401 自愈不得降级导入）', () => {
  const store = makeStore();
  requestAuth(store, { withWorkers: true, ua: 'ui' }, 1000);
  const downgraded = requestAuth(store, { ua: 'daemon/lg-import' }, 1500);
  assert.equal(downgraded.withWorkers, true, 'withWorkers 取或：' + JSON.stringify(downgraded));
  assert.equal(downgraded.ua, 'daemon/lg-import', 'at/ua 更新到最新写入方');
  assert.equal(downgraded.at, 1500, '刷新 TTL 窗口');
});
t('仅凭据 → 仅凭据：保持 false，不会因取或变成 true', () => {
  const store = makeStore();
  requestAuth(store, {}, 1000);
  assert.equal(requestAuth(store, { ua: 'daemon/lg-readback' }, 1200).withWorkers, false);
});
t('过期后的仅凭据请求不会继承旧的 withWorkers（窗口外算新请求）', () => {
  const store = makeStore();
  requestAuth(store, { withWorkers: true }, 1000);
  const fresh = requestAuth(store, {}, 1000 + AUTH_REQUEST_TTL_MS + 1);
  assert.equal(fresh.withWorkers, false, JSON.stringify(fresh));
});
t('UA 回落：本次未给 ua 时沿用挂起请求的 ua；窗口外不沿用', () => {
  const store = makeStore();
  requestAuth(store, { ua: 'ui' }, 1000);
  assert.equal(requestAuth(store, {}, 1100).ua, 'ui');
  requestAuth(store, { withWorkers: true, ua: 'ui' }, 1000);
  assert.equal(requestAuth(store, {}, 1000 + AUTH_REQUEST_TTL_MS + 1).ua, '');
});

console.log('== 满足判定（/auth 推送是否清位）==');
t('无挂起请求：任何推送都算满足', () => {
  assert.equal(isAuthRequestSatisfied(null, undefined), true);
});
t('仅凭据请求：任何推送都算满足（token 已到即完成）', () => {
  const req = { at: 1, withWorkers: false };
  assert.equal(isAuthRequestSatisfied(req, undefined), true);
  assert.equal(isAuthRequestSatisfied(req, []), true);
});
t('带清单请求：必须真的收到 workers 数组才算满足', () => {
  const req = { at: 1, withWorkers: true };
  assert.equal(isAuthRequestSatisfied(req, undefined), false, '仅 token 的推送不满足');
  assert.equal(isAuthRequestSatisfied(req, null), false);
  assert.equal(isAuthRequestSatisfied(req, []), true, '空数组也是「清单已送达」（站点确实没有翻译器）');
});
t('描述文案区分两种请求', () => {
  assert.equal(describeAuthRequest(null), '无');
  assert.equal(describeAuthRequest({ withWorkers: true }), '凭据 + 翻译器清单');
  assert.equal(describeAuthRequest({ withWorkers: false }), '仅凭据');
});

console.log(`\n${pass} pass / ${fail} fail`);
process.exitCode = fail > 0 ? 1 : 0;
