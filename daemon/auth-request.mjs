// daemon/auth-request.mjs —— 控制台「从站点同步」请求标志的唯一实现（凭据自愈 / 手动导入共用）
//
// 背景：这条标志有多个写入方（控制台按钮、LG 导入/回读的 401 自愈），写入语义还不一样：
//   - 仅凭据（默认）：只是要一份新 token；
//   - 连带翻译器清单（withWorkers）：整表覆盖 daemon 端点池，只应由用户显式点「从站点导入翻译器」发起。
// 如果让它们各自 store.setConfig，后写的会覆盖先写的：用户点了「导入翻译器」，几秒内后台 LG 导入
// 遇到 401 自愈写一条仅凭据请求，就把 withWorkers 抹掉 → 油猴只推 token，导入静默丢失。
// 因此这里统一：同一个 TTL 窗口内，**不带清单的请求不得降级已挂起的带清单请求**。
//
// 语义：
//   - requestAuth(store, {withWorkers})：置位；at 取最新（刷新 5 分钟窗口）；withWorkers 取或（不降级）；
//   - authRequestFresh(store)：未过期则返回记录，否则 null（供 /ping 与 /settings 暴露）；
//   - isAuthRequestSatisfied(req, workers)：本次 /auth 推送是否满足这条请求（workers 就是 body.workers）——
//     带清单的请求必须收到 workers 数组才算满足，未满足就不清位（等下一次推送，TTL 兜底）。
//
// 只读元数据，不记 token（与 spec-11 §1 一致）。

export const AUTH_REQUEST_TTL_MS = 5 * 60 * 1000;

export function authRequestFresh(store, now = Date.now()) {
  const r = store && typeof store.getConfig === 'function' ? store.getConfig('authRequest') : null;
  if (!r || !r.at) return null;
  return (now - Number(r.at)) < AUTH_REQUEST_TTL_MS ? r : null;
}

// 置位（或刷新）一条同步请求。existingFresh 里已挂起的 withWorkers=true 不会被降级。
export function requestAuth(store, { withWorkers = false, ua = '' } = {}, now = Date.now()) {
  if (!store || typeof store.setConfig !== 'function') return null;
  const prev = authRequestFresh(store, now);
  const record = {
    at: now,
    ua: String(ua || (prev && prev.ua) || ''),
    withWorkers: withWorkers === true || Boolean(prev && prev.withWorkers),
  };
  store.setConfig('authRequest', record);
  return record;
}

// 收到 /auth 推送后判断是否满足请求：带清单的请求必须真的收到清单，否则保留请求等下一次推送。
export function isAuthRequestSatisfied(req, workers) {
  if (!req) return true;                       // 没有挂起请求：清位与否都无所谓
  if (req.withWorkers === true) return Array.isArray(workers);
  return true;                                 // 仅凭据请求：任何一次推送都算满足
}

// 请求的人读描述（日志/UI 用）
export function describeAuthRequest(req) {
  if (!req) return '无';
  return req.withWorkers === true ? '凭据 + 翻译器清单' : '仅凭据';
}
