// 行为定格：自动重试（keep 型，1s 节流轮询未完成任务并点重试按钮）
// 依赖站点 DOM，两种结构都要认（2026-10-30 上游把 GPT/Sakura 工作区重写成 .task-item 任务卡）：
//   旧（/workspace/sakura legacy）：.n-list-item + .n-thing-main__description「未完成」+ .n-thing-header__extra + 按钮「重试未完成任务」
//   新（/workspace/{gpt,sakura}-pipeline）：.task-item + localStorage jobs(无 finishAt) + [aria-label="重试失败"/"移至队首"]
// 2026-10-02 行为修复：手动点击清零计数（原 tagName 小写永假）、关闭「重启翻译器」真正关断（原 false||3 短路）。
// 跑法：node tools/.run-suite.mjs tools/.e2e-auto-retry.js "http://127.0.0.1:8788/wenku/mock-src"
const out = { checks: [], notes: [], errors: [] };
const check = (label, cond, extra) => { out.checks.push({ label, ok: !!cond, extra: extra === undefined ? null : extra }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stage = document.createElement('div');
stage.id = 'ntr-e2e-autoretry-stage';
document.body.appendChild(stage);

let retryClicks = 0;
const retryBtn = document.createElement('button');
retryBtn.textContent = '重试未完成任务';
retryBtn.addEventListener('click', () => retryClicks++);
stage.appendChild(retryBtn);

let stopBtn = null;
const setStop = (on) => {
    if (stopBtn) { stopBtn.remove(); stopBtn = null; }
    if (on) {
        stopBtn = document.createElement('button');
        stopBtn.textContent = '停止';
        stage.appendChild(stopBtn);
    }
};

// 条目工厂：desc 含「未完成」即命中（includes 模糊匹配）；extra=true 时带 .n-thing-header__extra 置顶按钮
const topClicked = [];
const mkItem = (descText, withExtra) => {
    const item = document.createElement('div');
    item.className = 'n-list-item';
    const desc = document.createElement('div');
    desc.className = 'n-thing-main__description';
    desc.textContent = descText;
    item.appendChild(desc);
    if (withExtra) {
        const ex = document.createElement('div');
        ex.className = 'n-thing-header__extra';
        const b = document.createElement('button');
        b.textContent = '⇅';
        b.addEventListener('click', () => topClicked.push(b));
        ex.appendChild(b);
        item.appendChild(ex);
    }
    stage.appendChild(item);
    return item;
};

const box = window._NTRToolBox;
const mod = box.configuration.modules.find((m) => m.name === '自动重试');
// 保险：清掉可能残留的 keep 激活态（构造时 loadKeepStateAndStart 会按盘上 NTR_KeepState 自动启动 keep 模块，
// 主循环每 100ms 重跑激活的 keep 模块 —— 会与本套件的直调 run 竞争状态）
box.keepActiveSet.clear();
localStorage.removeItem('NTR_KeepState');
const setSetting = (name, value) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; };
const savedSettings = mod.settings.map((s) => ({ name: s.name, value: s.value }));
const forceTick = () => { mod._lastRun = 0; };   // 绕过 1s 节流，逐轮驱动

// 「启动翻译器」模块换成 spy（自动重试每轮 relaunch 都会按名直调它）
const launchMod = box.configuration.modules.find((m) => m.name === '启动翻译器');
const origLaunchRun = launchMod.run;
let launchCalls = 0;
launchMod.run = function () { launchCalls++; };

try {
    // ---------- A. 空页面：无条目 → 零动作（注意：这次 run 会占掉 1s 节流窗口） ----------
    await mod.run(mod);
    check('空页面：零重试点击、零重启', retryClicks === 0 && launchCalls === 0, { retryClicks, launchCalls });

    // ---------- B. 2 条未完成 + retry 按钮：点 min(2,3)=2 下 ----------
    const i1 = mkItem('翻译未完成（第 1 章）', true);
    const i2 = mkItem('任务未完成', true);
    mkItem('已完成，请勿命中', true);   // 对照条目：includes 匹配不应命中它
    forceTick();   // 绕过 A 轮占用的节流窗口
    await mod.run(mod);
    check('首轮：恰好点 2 下（未完成数，非条目总数）', retryClicks === 2, retryClicks);
    check('首轮：_attempts=1 且触发重启', mod._attempts === 1 && launchCalls === 1, { attempts: mod._attempts, launchCalls });

    // ---------- 节流：1s 内第二次 run 是 no-op ----------
    await mod.run(mod);
    check('节流：_interval 内第二次 run 不动作', retryClicks === 2 && launchCalls === 1 && mod._attempts === 1, { retryClicks, launchCalls });

    // ---------- C. 绕过节流再跑一轮 ----------
    forceTick();
    await mod.run(mod);
    check('下一轮：再点 2 下、_attempts=2', retryClicks === 4 && mod._attempts === 2, { retryClicks, attempts: mod._attempts });

    // ---------- D. 「停止」按钮存在：retry 抑制，但重启仍触发 ----------
    setStop(true);
    forceTick();
    await mod.run(mod);
    check('停止中：retry 零点击、_attempts 不增', retryClicks === 4 && mod._attempts === 2, { retryClicks, attempts: mod._attempts });
    check('停止中：重启翻译器仍被触发', launchCalls === 3, launchCalls);
    setStop(false);

    // ---------- E. retry 按钮不存在：_attempts 不增，重启仍触发 ----------
    retryBtn.remove();
    forceTick();
    await mod.run(mod);
    check('无 retry 按钮：_attempts 不增但重启触发', mod._attempts === 2 && launchCalls === 4, { attempts: mod._attempts, launchCalls });
    stage.insertBefore(retryBtn, stage.firstChild);

    // ---------- F. 手动点击清零计数（2026-10-02 行为修复：原来是 tagName 小写永假，清零从未生效） ----------
    retryBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));   // retryBtn 自己的监听器把 retryClicks 计到 5
    check('手动点击 button 后 _attempts 清零', mod._attempts === 0, mod._attempts);

    // ---------- G. 重试上限（从清零后的 0 开始计数） ----------
    setSetting('最大重试次数', 2);
    forceTick(); await mod.run(mod);   // attempts 0→1
    forceTick(); await mod.run(mod);   // attempts 1→2
    check('上限内：连跑到 _attempts=2', retryClicks === 9 && mod._attempts === 2, { retryClicks, attempts: mod._attempts });
    const launchBeforeCap = launchCalls;
    forceTick(); await mod.run(mod);   // attempts=2 >= 2 → 整个分支跳过
    check('达上限：零点击且不再重启', retryClicks === 9 && launchCalls === launchBeforeCap, { retryClicks, launchCalls });

    // ---------- H. 关闭「重启翻译器」→ 不再触发启动（2026-10-02 行为修复：原来 false||3 短路关不掉） ----------
    mod._attempts = 0;
    setSetting('重启翻译器', false);
    forceTick();
    await mod.run(mod);
    check('关闭「重启翻译器」后不再触发启动', launchCalls === launchBeforeCap && retryClicks === 11, { launchCalls, before: launchBeforeCap, retryClicks });
    setSetting('重启翻译器', true);

    // ---------- I. 置顶重试任务：extras 从最后一个往前点 N 次 ----------
    setSetting('置顶重试任务', true);
    mod._attempts = 0;
    forceTick();
    await mod.run(mod);
    check('置顶：点 2 次（=未完成数）', topClicked.length === 2, topClicked.length);
    check('置顶：从最后一个 extra 往前', topClicked[0] === stage.querySelectorAll('.n-thing-header__extra button')[2]
        && topClicked[1] === stage.querySelectorAll('.n-thing-header__extra button')[1], topClicked.length);
    setSetting('置顶重试任务', false);

    // ---------- J. 新工作区结构（2026-10-30 .task-item + aria-label 胶囊）：无 naive-ui 也能工作 ----------
    stage.innerHTML = '';                 // 清掉旧结构 → flavor 切到 pipeline
    let retryClicks2 = 0;
    const retryBtn2 = document.createElement('button');
    retryBtn2.setAttribute('aria-label', '重试失败');
    retryBtn2.textContent = '重试失败';
    retryBtn2.addEventListener('click', () => retryClicks2++);
    stage.appendChild(retryBtn2);

    const topClicks2 = [];
    const mkCard = (now, max) => {
        const card = document.createElement('div');
        card.className = 'task-item';
        const bar = document.createElement('div');
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', '章节翻译进度');
        if (now !== null) {
            bar.setAttribute('aria-valuenow', String(now));
            bar.setAttribute('aria-valuemax', String(max));
        }
        card.appendChild(bar);
        const chip = document.createElement('button');
        chip.setAttribute('aria-label', '移至队首');
        chip.addEventListener('click', () => topClicks2.push(chip));
        card.appendChild(chip);
        stage.appendChild(card);
        return card;
    };
    mkCard(0, 10);      // 未完成
    mkCard(3, 10);      // 未完成
    mkCard(10, 10);     // 已完成（不应计入）

    mod._attempts = 0;
    forceTick();
    await mod.run(mod);
    check('新结构：区段级「重试失败」只点 1 下', retryClicks2 === 1, retryClicks2);

    // 置顶：新结构认 [aria-label="移至队首"]，从最后一张卡往前点（=未完成数）
    setSetting('置顶重试任务', true);
    mod._attempts = 0;
    forceTick();
    await mod.run(mod);
    check('新结构置顶：点 2 次（=未完成数）', topClicks2.length === 2, topClicks2.length);
    check('新结构置顶：从最后一个卡片往前', topClicks2[0] === stage.querySelectorAll('.task-item [aria-label="移至队首"]')[2]
        && topClicks2[1] === stage.querySelectorAll('.task-item [aria-label="移至队首"]')[1], topClicks2.length);
    setSetting('置顶重试任务', false);

    // 无「重试失败」按钮（没有失败章节）→ 不点、不推进 _attempts，但重启仍触发
    retryBtn2.remove();
    mod._attempts = 0;
    forceTick();
    const launchBeforeNew = launchCalls;
    await mod.run(mod);
    check('新结构无重试按钮：_attempts 不增', mod._attempts === 0, mod._attempts);
    check('新结构无重试按钮：重启翻译器仍触发', launchCalls === launchBeforeNew + 1, { launchCalls, before: launchBeforeNew });

    // 新结构的『停止』按钮可能只有 aria-label（loading-auto 期间只渲图标）→ 也要能抑制 retry
    const ariaStop = document.createElement('button');
    ariaStop.setAttribute('aria-label', '停止');
    stage.appendChild(ariaStop);
    stage.insertBefore(retryBtn2, stage.firstChild);
    mod._attempts = 0;
    forceTick();
    const retryBeforeAriaStop = retryClicks2;
    const launchBeforeAriaStop = launchCalls;
    await mod.run(mod);
    check('新结构：aria-label=停止 也抑制 retry', retryClicks2 === retryBeforeAriaStop && mod._attempts === 0, { retryClicks2, attempts: mod._attempts });
    check('新结构：aria-label=停止 时重启仍触发', launchCalls === launchBeforeAriaStop + 1, launchCalls);
    ariaStop.remove();
} catch (e) {
    out.errors.push('fatal: ' + (e && (e.stack || e.message || e)));
} finally {
    savedSettings.forEach(({ name, value }) => { const s = mod.settings.find((x) => x.name === name); if (s) s.value = value; });
    mod._attempts = 0;
    launchMod.run = origLaunchRun;
    box.keepActiveSet.clear();
    localStorage.removeItem('NTR_KeepState');
    stage.remove();
    out.notes.push('cleanup: 设置还原、启动翻译器 spy 还原、stage DOM 移除');
}
return JSON.stringify(out, null, 1);
