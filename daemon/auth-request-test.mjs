// daemon/auth-request-test.mjs —— 「从站点同步」请求标志单测（纯函数，无需 mock）
// 现状语义：只同步凭据（token）。端点池只在控制台维护、任务只走「加入 Daemon 队列」，
// 所以这里不再有 withWorkers 分支——任何写入方（含旧版 withWorkers 参数）都只能产生仅凭据请求。
import assert from 'node:assert/strict';
import { AUTH_REQUEST_TTL_MS, authRequestFresh, requestAuth, describeAuthRequest } from './auth-request.mjs';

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
t('requestAuth 置位：at 为当前时间，只记元数据', () => {
  const store = makeStore();
  const r = requestAuth(store, {}, 1000);
  assert.equal(r.at, 1000);
  assert.equal(authRequestFresh(store, 1000).at, 1000);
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

console.log('== 仅凭据（端点池 / 任务队列不再同步）==');
t('旧版调用方仍传 withWorkers=true 也被忽略：记录里没有 withWorkers', () => {
  const store = makeStore();
  const r = requestAuth(store, { withWorkers: true, ua: 'ui' }, 1000);
  assert.equal(r.withWorkers, undefined, '绝不能把 withWorkers 写进请求：' + JSON.stringify(r));
  assert.equal(authRequestFresh(store, 1000).withWorkers, undefined);
});
t('多写入方共用槽位：后写刷新 at/ua，不额外带清单语义', () => {
  const store = makeStore();
  requestAuth(store, { ua: 'ui' }, 1000);
  const last = requestAuth(store, { ua: 'daemon/lg-import', withWorkers: true }, 1500);
  assert.equal(last.at, 1500, '刷新 TTL 窗口');
  assert.equal(last.ua, 'daemon/lg-import', 'at/ua 更新到最新写入方');
  assert.equal(last.withWorkers, undefined);
});
t('UA 回落：本次未给 ua 时沿用挂起请求的 ua；窗口外不沿用', () => {
  const store = makeStore();
  requestAuth(store, { ua: 'ui' }, 1000);
  assert.equal(requestAuth(store, {}, 1100).ua, 'ui');
  // 上一个断言已把 at 刷到 1100，这里重新从 1000 置位，保证「窗口外」判定成立
  requestAuth(store, { ua: 'ui' }, 1000);
  assert.equal(requestAuth(store, {}, 1000 + AUTH_REQUEST_TTL_MS + 1).ua, '');
});
t('描述文案只有「仅凭据 / 无」两种', () => {
  assert.equal(describeAuthRequest(null), '无');
  assert.equal(describeAuthRequest({}), '仅凭据');
  assert.equal(describeAuthRequest({ withWorkers: true }), '仅凭据', '旧记录里的字段不影响文案');
});

console.log(`\n${pass} pass / ${fail} fail`);
process.exitCode = fail > 0 ? 1 : 0;
