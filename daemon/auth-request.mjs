// daemon/auth-request.mjs —— 控制台「从站点同步」请求标志的唯一实现
//
// 现在只同步凭据（token）：端点池只在控制台维护，任务条目只走「加入 Daemon 队列」。
// 多个写入方（控制台按钮、LG 导入/回读的 401 自愈）共用这里；后写只刷新 5 分钟窗口，
// 不再携带「翻译器清单」语义，避免任何入口把站点旧清单整表覆盖到 daemon 端点池。
//
// 语义：
//   - requestAuth(store, { ua })：置位/刷新；at 取最新；
//   - authRequestFresh(store)：未过期则返回记录，否则 null（供 /ping 与 /settings 暴露）；
//   - describeAuthRequest(req)：日志/UI 用的人读描述。
//
// 只读元数据，不记 token（与 spec-11 §1 一致）。

export const AUTH_REQUEST_TTL_MS = 5 * 60 * 1000;

export function authRequestFresh(store, now = Date.now()) {
  const r = store && typeof store.getConfig === 'function' ? store.getConfig('authRequest') : null;
  if (!r || !r.at) return null;
  return (now - Number(r.at)) < AUTH_REQUEST_TTL_MS ? r : null;
}

// 置位（或刷新）一条凭据同步请求。
export function requestAuth(store, { ua = '' } = {}, now = Date.now()) {
  if (!store || typeof store.setConfig !== 'function') return null;
  const prev = authRequestFresh(store, now);
  const record = {
    at: now,
    ua: String(ua || (prev && prev.ua) || ''),
  };
  store.setConfig('authRequest', record);
  return record;
}

// 请求的人读描述（日志/UI 用）
export function describeAuthRequest(req) {
  return req ? '仅凭据' : '无';
}
