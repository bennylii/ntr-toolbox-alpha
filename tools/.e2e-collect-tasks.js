// 行为定格（重构前基线）：排队Sakura v2 / 排队GPT v2 / 清空任务 的任务切分与落库
// 模块从站点接口抓数据后写 localStorage 任务串；这里打桩 fetch + pushState 切页型，
// 断言任务串的精确格式（webLinkBuilder/wenkuLinkBuilder）与智能/固定分段数学。
// 跑法：node tools/.run-suite.mjs tools/.e2e-collect-tasks.js "http://127.0.0.1:8788/novel?e2e=1"
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => { out.checks.push({ label, ok: !!cond, extra: extra === undefined ? null : extra }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 4000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await sleep(80); return fn(); };

const GPT_KEY = 'workspace-gpt';
const SK_KEY = 'sakura-workspace';
const SESSION_KEYS = ['web-kit:session:v1', 'auth-v2', 'auth'];
const savedKeys = {};
[GPT_KEY, SK_KEY].concat(SESSION_KEYS).forEach((k) => { savedKeys[k] = localStorage.getItem(k); });
// 会话键清掉：分级缺省按站点 whoami 推算，没有 token 时应回落到「一般向 1」
SESSION_KEYS.forEach((k) => { try { localStorage.removeItem(k); } catch (e) { } });
const origHref = location.href;
const origConfirm = window.confirm;
window.confirm = () => true;

// 抓 toast
const toasts = [];
const toastObs = new MutationObserver(() => {
    [...document.querySelectorAll('.ntr-notification-message')].forEach((n) => {
        const t = n.textContent.trim();
        if (!toasts.includes(t)) toasts.push(t);
    });
});
toastObs.observe(document.body, { childList: true, subtree: true });

// 打桩站点接口：/api/novel（搜索）与 /api/wenku/{id}（文库卷目录）
const fetched = [];
const origFetch = window.fetch;
const DEFAULT_MOCK_LIST = [
    { providerId: 'syosetu', novelId: 'n111', titleJp: 'A本', total: 20, sakura: 5, gpt: 4 },
    { providerId: 'kakuyomu', novelId: 'k222', titleZh: 'B本', total: 12, sakura: 0, gpt: 12 },
];
let mockList = DEFAULT_MOCK_LIST;
let mockPaged = false;
window.fetch = async (url, opts) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes('/api/novel?')) {
        if (mockPaged) {
            // 每页按 page*pageSize 生成可辨识的条目：p0..pN，用来验「站内页首条 → 窗口偏移」
            const q = new URL(u).searchParams;
            const page = Number(q.get('page')) || 0;
            const size = Number(q.get('pageSize')) || 20;
            const items = [];
            for (let i = 0; i < size; i++) {
                const n = page * size + i;
                items.push({ providerId: 'mock', novelId: 'p' + n, titleJp: 'P' + n, total: 10, sakura: 0 });
            }
            return new Response(JSON.stringify({ items }), { status: 200 });
        }
        return new Response(JSON.stringify({ items: mockList }), { status: 200 });
    }
    const mw = u.match(/\/api\/wenku\/(w\d+)$/);
    if (mw) {
        const volumes = mw[1] === 'w1' ? [{ volumeId: 'v1' }, { volumeId: 'v2' }] : [];
        return new Response(JSON.stringify({ volumeJp: volumes }), { status: 200 });
    }
    return origFetch(url, opts);
};

const readJobs = (key) => { try { return (JSON.parse(localStorage.getItem(key)) || {}).jobs || []; } catch (e) { return []; } };
const setSetting = (modName, name, value) => {
    const mod = window._NTRToolBox.configuration.modules.find((m) => m.name === modName);
    const s = mod.settings.find((x) => x.name === name);
    if (!s) throw new Error(modName + ' 缺少设置 ' + name);
    s.value = value;
};
const run = (modName) => window._NTRToolBox.runModule(modName);

try {
    // ---------- A. 排队Sakura v2 · novels 流（智能分段） ----------
    localStorage.removeItem(SK_KEY);
    setSetting('排队Sakura v2', '单次撷取web数量(可破限)', 20);
    setSetting('排队Sakura v2', '模式', '常规');
    setSetting('排队Sakura v2', '分段', '智能');
    setSetting('排队Sakura v2', '智能均分任务上限', 10);
    setSetting('排队Sakura v2', '智能均分章节下限', 5);
    run('排队Sakura v2');
    // 期望：undone = A(20-5)=15、B(12-0)=12 → 总 27，任务数 min(⌊27/5⌋,10)=5，块大小 ⌈27/5⌉=6
    // A(未完成多者优先)：[5,11] [11,17] [17,20]；B：[0,6] [6,12]
    await waitFor(() => readJobs(SK_KEY).length === 5);
    const skJobs = readJobs(SK_KEY);
    const skTasks = skJobs.map(j => j.task);
    check('Sakura novels：搜索 API 的 URL 形状（pageSize/provider 全量）', fetched.some(u => u.includes('/api/novel?page=0&pageSize=20') && u.includes('provider=kakuyomu%2Csyosetu%2Cnovelup%2Chameln%2Cpixiv%2Calphapolis')), fetched.find(u => u.includes('/api/novel?')));
    check('Sakura novels：缺省分级对齐站点 whoami（无 token → level=1，不再写死 0）', fetched.some(u => u.includes('/api/novel?') && u.includes('&level=1&')), fetched.find(u => u.includes('/api/novel?')));
    check('Sakura novels：智能分段 5 个任务', skJobs.length === 5, skTasks);
    check('Sakura novels：任务串格式与切点', JSON.stringify(skTasks) === JSON.stringify([
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=5&endIndex=11',
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=11&endIndex=17',
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=17&endIndex=20',
        'web/kakuyomu/k222?level=normal&forceMetadata=false&startIndex=0&endIndex=6',
        'web/kakuyomu/k222?level=normal&forceMetadata=false&startIndex=6&endIndex=12',
    ]), skTasks);
    check('Sakura novels：描述取 titleZh ?? titleJp', JSON.stringify(skJobs.map(j => j.description)) === JSON.stringify(['A本', 'A本', 'A本', 'B本', 'B本']), skJobs.map(j => j.description));

    // ---------- B. 排队GPT v2 · novels 流（固定分段） ----------
    localStorage.removeItem(GPT_KEY);
    setSetting('排队GPT v2', '模式', '常规');
    setSetting('排队GPT v2', '分段', '固定');
    setSetting('排队GPT v2', '固定均分任务', 3);
    run('排队GPT v2');
    // 期望：gpt 进度下 A undone=16、B undone=12-12=0 跳过；A 每本 3 块，块大小 ⌈16/3⌉=6，startBase=4
    await waitFor(() => readJobs(GPT_KEY).length === 3);
    const gptJobs = readJobs(GPT_KEY);
    check('GPT novels：固定分段 3 个任务（B 已译完跳过）', gptJobs.length === 3, gptJobs.map(j => j.task));
    check('GPT novels：任务串格式与切点', JSON.stringify(gptJobs.map(j => j.task)) === JSON.stringify([
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=4&endIndex=10',
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=10&endIndex=16',
        'web/syosetu/n111?level=normal&forceMetadata=false&startIndex=16&endIndex=20',
    ]), gptJobs.map(j => j.task));
    check('GPT novels：写入 workspace-gpt', !!localStorage.getItem(GPT_KEY), null);

    // ---------- C. 排队Sakura v2 · wenkus 流（列表页 → 卷目录） ----------
    localStorage.removeItem(SK_KEY);
    history.pushState({}, '', '/wenku');
    const stage = document.createElement('div');
    stage.id = 'ntr-e2e-collect-stage';
    ['w1', 'w2'].forEach((id) => {
        const a = document.createElement('a');
        a.href = '/wenku/' + id;
        a.textContent = 'item-' + id;
        stage.appendChild(a);
    });
    document.body.appendChild(stage);
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 2);
    const wkJobs = readJobs(SK_KEY);
    check('Sakura wenkus：按列表链接取 id、卷目录生成任务（w2 无卷跳过）', JSON.stringify(wkJobs.map(j => j.task)) === JSON.stringify([
        'wenku/w1/v1?level=normal&forceMetadata=false&startIndex=0&endIndex=65536',
        'wenku/w1/v2?level=normal&forceMetadata=false&startIndex=0&endIndex=65536',
    ]), wkJobs.map(j => j.task));
    check('Sakura wenkus：描述为卷 id', JSON.stringify(wkJobs.map(j => j.description)) === JSON.stringify(['v1', 'v2']), wkJobs.map(j => j.description));

    // ---------- D. 清空任务 ----------
    history.pushState({}, '', '/workspace/gpt');
    setSetting('清空任务', '确认清空', true);
    run('清空任务');
    await waitFor(() => readJobs(GPT_KEY).length === 0);
    check('清空任务：确认后清空 workspace-gpt 并 toast 计数', readJobs(GPT_KEY).length === 0 && toasts.some(t => t.includes('已清空 3 个任务')), toasts);
    // 仅清空已完成 → 提示不支持、不动数据
    localStorage.setItem(GPT_KEY, JSON.stringify({ workers: [], jobs: [{ task: 'x', description: 'y' }], uncompletedJobs: [] }));
    setSetting('清空任务', '仅清空已完成', true);
    const mark1 = toasts.length;
    run('清空任务');
    await sleep(400);
    check('清空任务：仅清空已完成 → 警告且数据不变', toasts.slice(mark1).some(t => t.includes('仅清空已完成功能需配合网站API')) && readJobs(GPT_KEY).length === 1, toasts.slice(mark1));
    // Sakura 新工作区路径（/workspace/sakura-pipeline）同样命中 sakura 仓
    history.pushState({}, '', '/workspace/sakura-pipeline');
    setSetting('清空任务', '仅清空已完成', false);
    localStorage.setItem(SK_KEY, JSON.stringify({ workers: [], jobs: [{ task: 's1' }, { task: 's2' }], uncompletedJobs: [] }));
    const markSk = toasts.length;
    run('清空任务');
    await waitFor(() => readJobs(SK_KEY).length === 0);
    check('清空任务：/workspace/sakura-pipeline 清 sakura 仓并 toast 计数', readJobs(SK_KEY).length === 0 && toasts.slice(markSk).some(t => t.includes('已清空 2 个任务')), toasts.slice(markSk));
    // 非工作区 URL → 报错 toast
    history.replaceState({}, '', origHref);
    const mark2 = toasts.length;
    run('清空任务');
    await sleep(400);
    check('清空任务：非工作区 URL → 无法确定工作区类型', toasts.slice(mark2).some(t => t.includes('无法确定工作区类型')), toasts.slice(mark2));
    // 排队成功 toast（带本数与分段数）
    check('Sakura novels：排队成功 toast（2 本 5 段）', toasts.some(t => t.includes('排队成功 : 共 2 本小说, 均分 5 分段')), toasts.filter(t => t.includes('排队成功')));
    check('GPT novels：排队成功 toast（1 本 3 段）', toasts.some(t => t.includes('排队成功 : 共 1 本小说, 均分 3 分段')), toasts.filter(t => t.includes('排队成功')));
    check('Sakura wenkus：排队成功 toast（2 本 2 段）', toasts.some(t => t.includes('排队成功 : 共 2 本小说, 均分 2 分段')), toasts.filter(t => t.includes('排队成功')));

    // ---------- E. addJobs 对齐站点语义：同 task 未完成拒绝、已完成覆盖重排 ----------
    mockList = DEFAULT_MOCK_LIST;
    localStorage.removeItem(SK_KEY);
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 5);
    const eData = JSON.parse(localStorage.getItem(SK_KEY));
    eData.jobs[0].finishAt = Date.now();
    localStorage.setItem(SK_KEY, JSON.stringify(eData));
    const markE = toasts.length;
    run('排队Sakura v2');
    await waitFor(() => { const j = readJobs(SK_KEY); return j.length === 5 && !j[0].finishAt; });
    await sleep(400);
    const eAfter = readJobs(SK_KEY);
    check('addJobs：已完成的同 task 覆盖重排（finishAt 清掉、条数不变）', eAfter.length === 5 && !eAfter[0].finishAt, eAfter.map(j => j.finishAt || null));
    check('addJobs：未完成的同 task 跳过，提示报「已在队列跳过 4 个」', toasts.slice(markE).some(t => t.includes('已在队列跳过 4 个')), toasts.slice(markE));

    // ---------- F. 同名不同书按 bookKey 计数（不再按 description 去重） ----------
    mockList = [
        { providerId: 'syosetu', novelId: 'same1', titleZh: '同名书', total: 10, sakura: 0 },
        { providerId: 'kakuyomu', novelId: 'same2', titleZh: '同名书', total: 10, sakura: 0 },
    ];
    localStorage.removeItem(SK_KEY);
    setSetting('排队Sakura v2', '模式', '过期');
    setSetting('排队Sakura v2', '分段', '固定');
    setSetting('排队Sakura v2', '固定均分任务', 2);
    const markF = toasts.length;
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 4);
    await sleep(400);
    check('同名不同书：按 providerId/novelId 计 2 本（不是按标题去重成 1）', toasts.slice(markF).some(t => t.includes('共 2 本小说')), toasts.slice(markF));
    check('同名不同书：两本各 2 段、共 4 条任务都在队列里', readJobs(SK_KEY).length === 4, readJobs(SK_KEY).map(j => j.task));

    // ---------- G. 站点分页窗口：page=2 + 单次 30 条 → 从绝对第 20 条开始、跨两页取 ----------
    mockPaged = true;
    history.replaceState({}, '', '/novel?page=2&e2e=1');
    localStorage.removeItem(SK_KEY);
    setSetting('排队Sakura v2', '单次撷取web数量(可破限)', 30);
    setSetting('排队Sakura v2', '固定均分任务', 1);
    const beforeG = fetched.length;
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 30);
    const gJobs = readJobs(SK_KEY);
    check('分页窗口：page=2 + pageSize=30 从绝对第 20 条（p20）开始', gJobs.length === 30 && gJobs[0].task.startsWith('web/mock/p20?'), gJobs.slice(0, 2).map(j => j.task));
    check('分页窗口：跨页取数（page=0 与 page=1，pageSize=30）', fetched.slice(beforeG).some(u => u.includes('page=0&pageSize=30')) && fetched.slice(beforeG).some(u => u.includes('page=1&pageSize=30')), fetched.slice(beforeG));
    mockPaged = false;
    mockList = DEFAULT_MOCK_LIST;
    setSetting('排队Sakura v2', '单次撷取web数量(可破限)', 20);
    history.replaceState({}, '', origHref);

    // ---------- H. 浏览器爬虫：面板设置项 → web 任务串带 useBrowserCrawler=true（仅六源站） ----------
    localStorage.removeItem(SK_KEY);
    mockList = DEFAULT_MOCK_LIST;
    setSetting('排队Sakura v2', '模式', '常规');
    setSetting('排队Sakura v2', '分段', '固定');
    setSetting('排队Sakura v2', '固定均分任务', 1);
    setSetting('排队Sakura v2', '浏览器爬虫', true);
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 2);
    const hJobs = readJobs(SK_KEY);
    check('浏览器爬虫：勾选后 web 任务串带 useBrowserCrawler=true（站点参数顺序）', JSON.stringify(hJobs.map(j => j.task)) === JSON.stringify([
        'web/syosetu/n111?level=normal&forceMetadata=false&useBrowserCrawler=true&startIndex=5&endIndex=20',
        'web/kakuyomu/k222?level=normal&forceMetadata=false&useBrowserCrawler=true&startIndex=0&endIndex=12',
    ]), hJobs.map(j => j.task));

    localStorage.removeItem(SK_KEY);
    history.pushState({}, '', '/wenku');
    run('排队Sakura v2');
    await waitFor(() => readJobs(SK_KEY).length === 2);
    check('浏览器爬虫：文库任务不带该标记（站点对文库恒 false）', readJobs(SK_KEY).every(j => !j.task.includes('useBrowserCrawler')), readJobs(SK_KEY).map(j => j.task));

    localStorage.removeItem(GPT_KEY);
    history.replaceState({}, '', origHref);
    mockList = [{ providerId: 'mock', novelId: 'x1', titleZh: '白名单外', total: 5, sakura: 0, gpt: 0 }];
    setSetting('排队GPT v2', '模式', '常规');
    setSetting('排队GPT v2', '分段', '固定');
    setSetting('排队GPT v2', '固定均分任务', 1);
    setSetting('排队GPT v2', '浏览器爬虫', true);
    run('排队GPT v2');
    await waitFor(() => readJobs(GPT_KEY).length === 1);
    check('浏览器爬虫：白名单外源站即使勾选也不写标记', readJobs(GPT_KEY).length === 1 && !readJobs(GPT_KEY)[0].task.includes('useBrowserCrawler'), readJobs(GPT_KEY).map(j => j.task));

    localStorage.removeItem(GPT_KEY);
    mockList = [{ providerId: 'syosetu', novelId: 'g1', titleZh: 'G本', total: 6, sakura: 0, gpt: 0 }];
    run('排队GPT v2');
    await waitFor(() => readJobs(GPT_KEY).length === 1);
    check('浏览器爬虫：排队GPT v2 同样带标记', /^web\/syosetu\/g1\?level=normal&forceMetadata=false&useBrowserCrawler=true&startIndex=0&endIndex=6$/.test((readJobs(GPT_KEY)[0] || {}).task || ''), readJobs(GPT_KEY).map(j => j.task));

    setSetting('排队Sakura v2', '浏览器爬虫', false);
    setSetting('排队GPT v2', '浏览器爬虫', false);
    mockList = DEFAULT_MOCK_LIST;
    history.replaceState({}, '', origHref);
} catch (e) {
    out.errors.push('fatal: ' + (e && (e.stack || e.message || e)));
} finally {
    Object.keys(savedKeys).forEach((k) => { if (savedKeys[k] === null) localStorage.removeItem(k); else localStorage.setItem(k, savedKeys[k]); });
    window.confirm = origConfirm;
    window.fetch = origFetch;
    history.replaceState({}, '', origHref);
    document.querySelectorAll('#ntr-e2e-collect-stage').forEach((e) => e.remove());
    toastObs.disconnect();
    out.notes.push('cleanup: localStorage 键还原、fetch/confirm 还原、URL 还原、stage DOM 移除、observer 断开');
}
return JSON.stringify(out, null, 1);
