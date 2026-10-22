// 只读探针：核对 live 控制台（/ui）的新形态，不改任何状态。
// 用法：CDP_PORT=9334 node tools/cdp.mjs evalf tools/.probe-live-ui.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { checks: [], errors: [] };
const ok = (name, cond, detail) => out.checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : String(detail) });

const $ = (s) => document.querySelector(s);
const txt = (s) => { const el = $(s); return el ? el.textContent.trim() : ''; };

// 1. 页头版本
const hdr = document.querySelector('header, .topbar, #topbar');
out.headerText = hdr ? hdr.textContent.replace(/\s+/g, ' ').trim().slice(0, 120) : '(no header)';
ok('页头显示版本', /v0\.8\.0-alpha\.3/.test(document.body.textContent));

// 2. 端点只读折叠卡已删除
ok('工作区端点折叠卡已删除（无 #ws-pool-fold）', !$('#ws-pool-fold'));
ok('无 .pool-read 只读卡', !document.querySelector('.pool-read'));

// 3. 切到「GPT 工作区」页
const navs = Array.from(document.querySelectorAll('nav a, nav button, .side a, .side button, .nav-item'));
const wsNav = navs.find((n) => /工作区/.test(n.textContent || ''));
if (wsNav) { wsNav.click(); await sleep(700); }
out.workspaceNavFound = !!wsNav;

const queue = $('#ws-queue');
ok('队列表存在', !!queue);
const rows = queue ? queue.querySelectorAll('tbody tr').length - 1 : 0;  // 减去表头行
out.queueRowsOnPage = rows;
ok('队列分页（单页 ≤ 100 行）', rows > 0 && rows <= 100, rows);

// 4. 分页信息
const pageInfo = txt('#ws-queue-page');
out.pageInfo = pageInfo;
ok('有分页信息', pageInfo.length > 0, pageInfo);

// 5. 筛选 / 清空按钮
ok('有筛选下拉', !!$('#ws-queue-filter'));
ok('有清空队列按钮', !!$('#ws-clear-queue'));
ok('有清空完成记录按钮', !!$('#ws-clear-records'));

// 6. 拖拽手柄
const handles = document.querySelectorAll('#ws-queue .ws-drag');
out.dragHandles = handles.length;
ok('有拖拽手柄', handles.length > 0, handles.length);

// 7. 任务链接指向 n.novelia.cc
const links = Array.from(document.querySelectorAll('#ws-queue a[href]'));
out.linkSample = links.slice(0, 3).map((a) => a.getAttribute('href'));
out.badLinks = links.filter((a) => !/^https:\/\/n\.novelia\.cc\//.test(a.getAttribute('href') || '')).length;
ok('任务链接全部指向 n.novelia.cc', links.length > 0 && out.badLinks === 0, out.badLinks);

// 8. 端点选择 + 跳转按钮
ok('有工作区端点下拉', !!$('#ws-worker'));
ok('有「端点池（设置）」跳转', !!$('#ws-pool-manage'));
const poolBtn = $('#ws-pool-manage');
out.poolBtnText = poolBtn ? poolBtn.textContent.trim() : '';
const authLink = $('#ws-auth-link');
out.authLinkText = authLink ? authLink.textContent.replace(/\s+/g, ' ').trim() : '(missing)';
ok('有账号续期入口', !!authLink);

// 9. 设置页：端点卡（角色徽标/统计/测试按钮）+ 账号块位置
const setNav = navs.find((n) => /设置/.test(n.textContent || ''));
if (setNav) { setNav.click(); await sleep(1200); }
const cards = document.querySelectorAll('#pool-list .pool-card, .pool-card');
out.endpointCards = cards.length;
const first = cards[0];
out.firstCardText = first ? first.textContent.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
ok('设置页有端点卡', cards.length > 0, cards.length);
ok('端点卡有角色徽标', /翻译|Agent|工作区|未使用/.test(out.firstCardText), out.firstCardText.slice(0, 80));
ok('端点卡有统计行（协议）', /协议/.test(out.firstCardText), out.firstCardText.slice(0, 120));
const testBtn = Array.from(document.querySelectorAll('#pool-list .pool-card button, .pool-card button')).find((b) => (b.textContent || '').trim() === '测试');
ok('端点卡有测试按钮', !!testBtn);

// 10. 账号密码框：必须在「站点与凭据」分组的第一个子块
const authBlock = $('#auth-username') ? $('#auth-username').closest('fieldset, .card, .panel, section') : null;
out.authBlockFound = !!authBlock;
if (authBlock) {
  const kids = Array.from(authBlock.children);
  // fieldset 的第 0 个子元素是 <legend>（分组标题），所以「第一个子块」= 第 1 个
  const idx = kids.findIndex((c) => c.contains($('#auth-username')));
  out.authBlockChildIndex = idx;
  out.authBlockChildCount = kids.length;
  out.authBlockHeading = kids[0] ? kids[0].textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  ok('账号块是该分组第一个子块（legend 之后）', idx === 1, 'index=' + idx + '/' + kids.length);
}
ok('有用户名输入框', !!$('#auth-username'));
ok('有密码输入框', !!$('#auth-password'));
ok('有自动续期勾选', !!$('#auth-auto'));
ok('有状态徽标', !!$('#auth-state-badge'));

return out;
