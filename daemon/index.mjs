#!/usr/bin/env node
// daemon/index.mjs —— GPT 翻译 worker 运行器（站点工作区兼容；零依赖，Node >= 24）
// 子命令：
//   auth <token>            保存站点凭据（也可由油猴「Daemon 连接」推送/自动同步）
//   add <novel-url>         登记一本书（/novel/{provider}/{id} 或 /wenku/{id}）
//   run [--book key] [--concurrency 2]  跑一遍增强术语管线（提取→核实→回扫→直写/提案）
//   check [--book key] [--codes A,B] [--limit N] [--propose] [--tsv]   质检（七码报告；propose 出提案）
//   rules list|add|rm|enable|disable   文本处理链规则（pre/post 替换、保留段）
//   prompt show|set|clear   提示词模板（prefix/base/thinking/suffix；base 必须含 {format_rules}）
//   glossary-io import|export   LG 术语表互通（JSON；写站点=快照+全量替换+回读校验）
//   agent [--book key] [--message "..."] [--session id] [--auto]   本地助手（工具调用；缺 --message 进交互模式）
//   export-src --book key [--out file]   导出站点原文为 LG 可翻译的纯文本（+对齐清单）
//   import-lg --book key --txt file --manifest file [--apply] [--limit N]   LG 译文结果对齐导入（gpt 端）
//   translate [--book key] [--level expire|normal|all] [--concurrency 2] [--max-chapters N]
//             [--context-before N] [--context-after N]   相邻段参考上下文行数（不给则用 config.translate，0 = 关闭）
//   watch [--interval 分钟]  常驻：定期按 expire 档补翻未译/过期章节
//   serve [--port 7331]     本机控制面（/status /progress /auth /run）
//   status                  控制台状态
//   forget <book>           忘记一本书（本地数据删除，站点不动）
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const imp = (name) => import(pathToFileURL(path.join(here, name)).href);
const { Store, WORKSPACE_LOG_RETENTION_MS } = await imp('store.mjs');
const { loadEngine, repoRoot } = await imp('engine.mjs');
const { SiteClient } = await imp('site-client.mjs');
const { TranslationPipeline } = await imp('translate-pipeline.mjs');
const { GlossaryPipeline } = await imp('glossary-pipeline.mjs');
const { CheckPipeline, samplesToTsv } = await imp('check-pipeline.mjs');
const { parseLgGlossary, planImport, applyImport, toLgGlossary } = await imp('glossary-io.mjs');
const { parseBookUrl } = await imp('book-url.mjs');
const { migratePool, poolEnabled, resolveSelections, poolSummary, resolveWorkerId, findWorker } = await imp('worker-pool.mjs');
const { createChatGptOAuth } = await imp('chatgpt-oauth.mjs');
const { createAcpService } = await imp('acp-service.mjs');
const { VERSION } = await imp('version.mjs');
const { acquireInstanceLock } = await imp('instance-lock.mjs');
const { collectChapters, buildSourceExport, manifestOf, splitResultLines, verifyImport, alignLgResult, exportBookSource, applyImportReport, createLgImportRunner, createLgReadbackRunner, readImportState } = await imp('lg-align.mjs');
const { createAgentLlm } = await imp('agent-llm.mjs');
const { createAgentLoop } = await imp('agent-loop.mjs');
const { createReviewService } = await imp('review-service.mjs');
const { doingTool, askUserTool } = await imp('agent-tools.mjs');
const { createReadTools } = await imp('agent-tools-read.mjs');
const { createWriteTools } = await imp('agent-tools-write.mjs');
const { createLgTools } = await imp('agent-tools-lg.mjs');
const { createWorkspaceTools } = await imp('agent-workspace.mjs');
const { createSkillCatalog } = await imp('agent-skills.mjs');
const { createAgentEvents } = await imp('agent-events.mjs');
const { createJobQueue } = await imp('job-queue.mjs');
const { createWorkspaceRunner } = await imp('workspace-runner.mjs');
const { BrowserBridge } = await imp('browser-bridge.mjs');
const { createCrawlerService } = await imp('crawler-service.mjs');
const { createAuthSession } = await imp('auth-session.mjs');
const { templateFromStore, DEFAULT_TEMPLATE, PROMPT_SLOTS } = await imp('prompt.mjs');
const { LlmScheduler } = await imp('scheduler.mjs');
const { createProxyFetch, normalizeProxyConfig } = await imp('proxy.mjs');
const { startServer } = await imp('server.mjs');

// 翻译工作区单 job 可能长时间累积段缓存/日志；500MB 会在正常大书上误触发提前停止。
const TRANSLATE_RSS_LIMIT_MB = 2048;
const GLOSSARY_RSS_LIMIT_MB = 500;
const log = {
  log: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a),
  error: (...a) => console.error(new Date().toISOString().slice(11, 19), ...a),
};

const args = process.argv.slice(2);
const command = args[0] || 'status';
const flags = {};
for (let i = 1; i < args.length; i += 1) {
  if (args[i].startsWith('--')) {
    flags[args[i].slice(2)] = args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : true;
  }
}

const DB_PATH = typeof flags.db === 'string' && flags.db !== 'true' ? path.resolve(flags.db) : path.join(here, 'daemon.db');
// 单实例只约束 serve：同一 SQLite 不允许两个长驻控制面；CLI/JobQueue 仍靠书锁互斥。
let serveLock = null;
if (command === 'serve') {
  try {
    serveLock = acquireInstanceLock(DB_PATH);
  } catch (e) {
    log.error((e && e.message) || String(e));
    process.exit(1);
  }
}
const store = new Store(DB_PATH);
if (store.logMigrationWarning) log.log(`[logs] ${store.logMigrationWarning}`);
if (serveLock) {
  process.on('exit', () => {
    try { serveLock.release(); } catch { /* 退出清理不能抛 */ }
  });
}
const engine = await loadEngine();

// 端点池是一次性迁移过来的（旧的「翻译池 + 可选助手池」→ 单池）；config.poolMigrated 守卫保证只跑一次
if (!store.getConfig('poolMigrated')) {
  const cfgAgent = store.getConfig('agent') || {};
  const migrated = migratePool({ workers: store.getConfig('workers'), agentWorkers: cfgAgent.workers });
  store.setConfig('workers', migrated.workers);
  store.setConfig('workerOff', migrated.off);
  store.setConfig('agent', { ...cfgAgent, workers: [] });
  store.setConfig('poolMigrated', true);
  const summary = poolSummary(migrated.workers, migrated.off);
  log.log(`[pool] 端点池已迁移：${summary.total} 个（启用 ${summary.enabled} / 停用 ${summary.off}）`);
}

// 端点选择：翻译/Agent 各一个，空/失效 = 第一个启用端点；工作区空 = 跟随翻译
const applySelections = () => {
  const workers = store.getConfig('workers');
  const off = store.getConfig('workerOff');
  const llmCfg = store.getConfig('llm') || {};
  const cfgAgent = store.getConfig('agent') || {};
  const agentLlmCfg = cfgAgent.llm || {};
  const wsCfg = store.getConfig('workspace') || {};
  const sel = resolveSelections({ workers, off, llm: llmCfg, agentLlm: agentLlmCfg, workspace: wsCfg });
  if ((llmCfg.workerId || '') !== sel.translate) store.setConfig('llm', { ...llmCfg, workerId: sel.translate });
  if ((agentLlmCfg.workerId || '') !== sel.agent) {
    store.setConfig('agent', { ...cfgAgent, llm: { ...agentLlmCfg, workerId: sel.agent } });
  }
  if ((wsCfg.workerId || '') !== sel.workspaceOverride) {
    store.setConfig('workspace', { ...wsCfg, workerId: sel.workspaceOverride });
  }
  return sel;
};
applySelections();

// 两个调度器都拿全部启用端点；本次用哪个由调用点 workerId 决定（翻译/Agent/工作区可各选一个）
const getWorkers = () => poolEnabled(store.getConfig('workers'), store.getConfig('workerOff'));

// 出网代理：配置每次请求现读（控制台保存即生效）；站点 API 与两个模型池共用同一份配置
const getProxy = () => store.getConfig('proxy');
const proxyFetch = createProxyFetch({ getProxy, log: (m) => log.log(m) });

// ChatGPT OAuth 凭据服务 + Antigravity ACP 本机 CLI 服务
const chatgptOAuth = createChatGptOAuth({ store, fetchImpl: proxyFetch, log });
const acpService = createAcpService({
  rootDir: path.join(path.dirname(DB_PATH), '.acp-runtime'),
  getProxyUrl: () => {
    const px = normalizeProxyConfig(getProxy());
    return (px.enabled && px.url) ? px.url : '';
  },
  version: VERSION,
  log,
});

// 站点账号自动续期（用户名密码 → auth refresh cookie）；access token 仍走 config.token
const authSession = createAuthSession({ store, fetchImpl: proxyFetch, log });
// addon 抓取通道 + 附属项目现成爬虫（外部模块可选加载）
const browserBridge = new BrowserBridge({ log });
const crawlerService = createCrawlerService({ store, proxyFetch, browserBridge, log, repoRoot });

function makeClient(book) {
  const origin = store.bookOrigin(book);
  const siteCfg = store.getConfig('site') || {};
  const retries = Number.isFinite(Number(siteCfg.retries)) ? Math.max(0, Math.min(8, Math.floor(Number(siteCfg.retries)))) : 3;
  return new SiteClient({
    origin, token: store.getConfig('token') || '', engine, fetchImpl: proxyFetch, retries,
    // 传输层重试可观测（代理链路抖动：ECONNRESET / fetch failed / 超时）；次数在控制台「站点与凭据」可调
    onRetry: (e, n, label) => log.log(`  站点请求失败，重试 ${n}/${retries}：${(e && e.message) || e}（${String(label).slice(0, 80)}）`),
    // 401 单次刷新重试：只有保存了账号才接管；否则保留原错误
    onUnauthorized: async () => {
      if (!authSession.status().configured) return '';
      try { return await authSession.ensureFresh({ force: true }); } catch (err) {
        log.error(`[auth] 401 续期失败：${(err && err.message) || err}`);
        return '';
      }
    },
  });
}

// 调度器（全局并发门默认 1 = 单线程 Gemini 场景）；配置优先级：CLI 旗标 > config.llm > 默认
const pickNum = (flagVal, cfgVal, dflt) => {
  const f = Number(flagVal);
  if (flagVal !== undefined && flagVal !== true && Number.isFinite(f) && f >= 0) return f;
  const c = Number(cfgVal);
  if (Number.isFinite(c) && c >= 0) return c;
  return dflt;
};
const llmConfig = store.getConfig('llm') || {};
const scheduler = new LlmScheduler({
  engine, store, log,
  fetchImpl: proxyFetch,
  chatgptOAuth, acpService,
  options: {
    maxInFlight: Math.max(0, pickNum(flags['max-in-flight'], llmConfig.maxInFlight, 1)),   // 0 = 自动伸缩
    rpm: pickNum(flags.rpm, llmConfig.rpm, 0),
    transportRetries: pickNum(flags['transport-retries'], llmConfig.transportRetries, 3),
    maxPromptChars: Math.max(1000, pickNum(flags['max-prompt-chars'], llmConfig.maxPromptChars, 12000)),
    strictPrompt: flags['strict-prompt'] === true || llmConfig.strictPrompt === true,
    workers: getWorkers(),
  },
});

// 助手/术语池（工具调用模型）：同一份启用端点，按 Agent 选择点名（独立并发/限流，不与翻译互抢并发门）
const agentCfg0 = store.getConfig('agent') || {};
const agentLlmCfg = agentCfg0.llm || {};
const agentScheduler = new LlmScheduler({
  engine, store, log,
  fetchImpl: proxyFetch,
  chatgptOAuth, acpService,
  options: {
    maxInFlight: Math.max(0, pickNum(undefined, agentLlmCfg.maxInFlight, 1)),   // 0 = 自动伸缩
    rpm: pickNum(undefined, agentLlmCfg.rpm, 0),
    transportRetries: pickNum(undefined, agentLlmCfg.transportRetries, 3),
    maxPromptChars: Math.max(1000, pickNum(undefined, agentLlmCfg.maxPromptChars, 12000)),
    strictPrompt: agentLlmCfg.strictPrompt === true,
    workers: getWorkers(),
  },
});

const pipeline = new TranslationPipeline({
  store, engine,
  scheduler,
  makeClient,
  log,
  options: {
    translatorId: 'gpt',
    level: typeof flags.level === 'string' ? flags.level : 'expire',
    concurrency: Math.max(1, Number(flags.concurrency) || 2),
    maxChapters: Math.max(0, Number(flags['max-chapters']) || 0),
    // 相邻段上下文行数：不给旗标则留 undefined → 由 config.translate 决定（控制台保存即生效）
    contextBefore: pickNum(flags['context-before'], undefined, undefined),
    contextAfter: pickNum(flags['context-after'], undefined, undefined),
    rssLimitMB: TRANSLATE_RSS_LIMIT_MB,
  },
});

const glossaryPipeline = new GlossaryPipeline({
  store, engine,
  scheduler: agentScheduler,
  makeClient,
  log,
  options: {
    budgetChars: Math.max(200, Number(flags.budget) || 3000),
    concurrency: Math.max(1, Number(flags.concurrency) || 2),
    verify: flags['no-verify'] !== true,
    maxRequests: Number(flags['max-requests']) || 0,
    rssLimitMB: GLOSSARY_RSS_LIMIT_MB,
  },
});

const checkPipeline = new CheckPipeline({ store, engine, makeClient, log });

// 移植的串行 GPT 工作区（站点快照只读同步；daemon 持久队列；不自动开跑）
if (serveLock) {
  const retired = store.retireWorkspaceOps();
  if (retired) log.log(`[workspace] 已退役 ${retired} 条历史写回操作`);
}
const workspaceRunner = createWorkspaceRunner({ store, pipeline, crawler: crawlerService, log });

// Agent（助手池 = agentScheduler；与翻译池互不抢并发门）
const lgImportRunner = createLgImportRunner({ store, makeClient, log });
const lgReadbackRunner = createLgReadbackRunner({ store, makeClient, log });
const jobQueue = createJobQueue({
  resolveRunner: (job) => ({ glossary: glossaryPipeline, check: checkPipeline, translate: pipeline, 'lg-import': lgImportRunner, 'lg-readback': lgReadbackRunner }[job]),
  log,
});
// 技能双根：user（daemon/skills-user，面板/agent 沙箱可写，覆盖同名内置）优先于 builtin（repo skills/，只读）
const skillsUserRoot = path.join(repoRoot, 'daemon', 'skills-user');
fs.mkdirSync(skillsUserRoot, { recursive: true });
const skillCatalog = createSkillCatalog({
  roots: [{ dir: skillsUserRoot, source: 'user' }, { dir: path.join(repoRoot, 'skills'), source: 'builtin' }],
  log,
});
// 审校队列：server 与 Agent 工具共用同一个实例（store/makeClient 同源）
const reviewService = createReviewService({ store, makeClient, log });
const readTools = createReadTools({ store, engine, makeClient, log });
const agentLlm = createAgentLlm({
  scheduler: agentScheduler,
  log,
  // 每次调用现读「Agent 端点」选择；端点被删/停用时 resolveWorkerId 自动落到第一个启用端点
  getWorkerId: () => resolveWorkerId(
    store.getConfig('workers'),
    store.getConfig('workerOff'),
    ((store.getConfig('agent') || {}).llm || {}).workerId,
  ),
});
const agentEvents = createAgentEvents();
const agentLoop = createAgentLoop({
  store,
  chat: agentLlm.chat,
  tools: [...readTools, ...createWriteTools(), ...createLgTools(), ...createWorkspaceTools(), doingTool, askUserTool],
  log,
  options: {
    bookKey: typeof flags.book === 'string' ? flags.book : '',
    extraSystem: skillCatalog.promptText(),   // 兜底；loop 内每步优先 deps.skills.promptText()（技能可运行时增改）
    deps: {
      engine,
      makeClient,
      review: reviewService,
      getProxy,
      skills: skillCatalog,
      skillsUserRoot,
      skillsBuiltinRoot: path.join(repoRoot, 'skills'),   // 内置技能根：沙箱只读（技能自带脚本可 import）
      enqueue: (payload) => jobQueue.enqueue(payload),
      queueBusy: () => jobQueue.busy(),
      crawler: crawlerService,
      exportsDir: path.join(repoRoot, 'daemon', 'exports'),
      workspaceRoot: path.join(repoRoot, 'daemon', 'work'),
      getAgentLimits: () => ({
        defaultOutput: agentScheduler.options.maxTokens,
        maxPromptChars: agentScheduler.options.strictPrompt ? agentScheduler.options.maxPromptChars : 0,
      }),
      getActiveWorker: () => {
        const id = resolveWorkerId(
          store.getConfig('workers'),
          store.getConfig('workerOff'),
          ((store.getConfig('agent') || {}).llm || {}).workerId,
        );
        return id ? findWorker(store.getConfig('workers'), id) : null;
      },
    },
  },
});

// 启动与 /settings 热更新共用助手参数校验，保留 CLI 的显式审批模式。
agentLoop.setOptions({ ...agentCfg0, approvalMode: flags.auto === true ? 'auto' : agentCfg0.approvalMode });

// 自愈：未捕获异常/未处理拒绝非零退出，让托盘区分异常崩溃并便于排查
process.on('unhandledRejection', (e) => { log.error('unhandledRejection:', e); process.exit(1); });
process.on('uncaughtException', (e) => { log.error('uncaughtException:', e); process.exit(1); });
setInterval(() => {
  const m = process.memoryUsage();
  store.addMetrics({ rss: m.rss / 1e6, heap: m.heapUsed / 1e6 });
}, 60000).unref();

async function runBooks(filterKey) {
  const books = filterKey ? [store.getBook(filterKey)].filter(Boolean) : store.listBooks();
  if (books.length === 0) { log.error('没有登记的书：先 add <novel-url>'); return; }
  for (const book of books) {
    log.log(`==== translate ${book.key}（level=${pipeline.options.level}）====`);
    try {
      const result = await pipeline.runBook(book.key);
      log.log(`==== ${book.key} 完成`, JSON.stringify(result.stats));
    } catch (e) {
      log.error(`==== ${book.key} 失败: ${(e && e.message) || e}`);
      if (e && e.code === 'unauthorized') log.error('凭据失效：站点页面开着会在 30s 内自动重推；或点「Daemon 连接」，或 daemon auth <token> 重新写入');
    }
  }
}

switch (command) {
  case 'auth': {
    const token = args[1];
    if (!token) { log.error('用法: daemon auth <token>'); process.exit(2); }
    store.setConfig('token', token);
    log.log('token 已保存');
    break;
  }
  case 'add': {
    const url = args[1];
    if (!url) { log.error('用法: daemon add <novel-url>'); process.exit(2); }
    const info = parseBookUrl(url);
    store.upsertBook({ ...info, origin: new URL(url).origin, title: '' });
    log.log(`已登记: ${info.key}（${info.kind}）`);
    break;
  }
  case 'run': {
    const books = flags.book ? [store.getBook(flags.book)].filter(Boolean) : store.listBooks();
    if (books.length === 0) { log.error('没有登记的书：先 add <novel-url>'); break; }
    for (const book of books) {
      log.log(`==== glossary ${book.key} ====`);
      try {
        const r = await glossaryPipeline.runBook(book.key);
        log.log(`==== ${book.key} 完成`, JSON.stringify(r.stats));
      } catch (e) {
        log.error(`==== ${book.key} 失败: ${(e && e.message) || e}`);
        if (e && e.code === 'unauthorized') log.error('凭据失效：站点页面开着会在 30s 内自动重推；或点「Daemon 连接」，或 daemon auth <token> 重新写入');
      }
    }
    break;
  }
  case 'check': {
    const books = flags.book ? [store.getBook(flags.book)].filter(Boolean) : store.listBooks();
    if (books.length === 0) { log.error('没有登记的书：先 add <novel-url>'); break; }
    for (const book of books) {
      log.log(`==== check ${book.key} ====`);
      try {
        const r = await checkPipeline.runBook(book.key, {
          options: {
            propose: flags.propose === true,
            limit: Math.max(1, Number(flags.limit) || 50),
            codes: typeof flags.codes === 'string' ? flags.codes.split(',').map((s) => s.trim()).filter(Boolean) : null,
          },
        });
        log.log(`==== ${book.key} 质检完成：配对 ${r.stats.pairs}，命中 ${r.stats.hits}`, JSON.stringify(r.stats.codes));
        if (flags.tsv === true && r.stats.samples.length > 0) log.log(samplesToTsv(r.stats.samples));
      } catch (e) {
        log.error(`==== ${book.key} 失败: ${(e && e.message) || e}`);
        if (e && e.code === 'unauthorized') log.error('凭据失效：站点页面开着会在 30s 内自动重推；或点「Daemon 连接」，或 daemon auth <token> 重新写入');
      }
    }
    break;
  }
  case 'rules': {
    const sub = args[1] || 'list';
    if (sub === 'list') {
      const rows = store.listRules(typeof flags.book === 'string' ? flags.book : '');
      rows.forEach((r) => log.log(`#${r.id} [${r.enabled ? 'on' : 'off'}] ${r.kind} prio=${r.priority} ${r.regex ? 're' : 'lit'}${r.case_sensitive ? ' cs' : ''} ${r.bookKey || '(全局)'} :: ${r.pattern} → ${r.replacement}`));
      log.log(`共 ${rows.length} 条`);
    } else if (sub === 'add') {
      if (typeof flags.kind !== 'string' || flags.kind === 'true' || typeof flags.pattern !== 'string' || flags.pattern === 'true') { log.error('用法: rules add --kind text_preserve|pre_replacement|post_replacement --pattern <文本/正则> [--replace <替换>] [--book key] [--regex] [--cs] [--priority N]'); break; }
      const id = store.addRule({
        bookKey: typeof flags.book === 'string' ? flags.book : '',
        kind: flags.kind,
        pattern: flags.pattern,
        replacement: typeof flags.replace === 'string' ? flags.replace : '',
        regex: flags.regex === true ? 1 : 0,
        case_sensitive: flags.cs === true ? 1 : 0,
        priority: Number(flags.priority) || 100,
      });
      log.log(`已添加规则 #${id}`);
    } else if (sub === 'rm') {
      const id = Number(args[2]) || Number(flags.id) || 0;
      store.deleteRule(id);
      log.log(`已删除规则 #${id}`);
    } else if (sub === 'enable' || sub === 'disable') {
      const id = Number(args[2]) || Number(flags.id) || 0;
      store.setRuleEnabled(id, sub === 'enable');
      log.log(`规则 #${id} 已${sub === 'enable' ? '启用' : '禁用'}`);
    } else {
      log.error('用法: rules list|add|rm|enable|disable');
    }
    break;
  }
  case 'prompt': {
    const sub = args[1] || 'show';
    const promptBook = typeof flags.book === 'string' ? flags.book : '';
    if (sub === 'show') {
      const template = templateFromStore(store, promptBook);
      for (const slot of PROMPT_SLOTS) {
        const isDefault = template[slot] === DEFAULT_TEMPLATE[slot];
        log.log(`[${slot}]${isDefault ? '（默认）' : ''}`);
        log.log(template[slot] || '(空)');
      }
    } else if (sub === 'set') {
      const slot = typeof flags.slot === 'string' ? flags.slot : '';
      if (!PROMPT_SLOTS.includes(slot)) { log.error('用法: prompt set --slot prefix|base|thinking|suffix --text <文本> | --file <path> [--book key]'); break; }
      let text = typeof flags.text === 'string' ? flags.text : null;
      if (text === null && typeof flags.file === 'string' && flags.file !== 'true') text = fs.readFileSync(flags.file, 'utf8');
      if (text === null) { log.error('缺少 --text 或 --file'); break; }
      store.setPrompt(promptBook, slot, text);
      log.log(`已设置 ${promptBook || '(全局)'} 的 ${slot}（${text.length} 字符）`);
      if (slot === 'base' && !text.includes('{format_rules}')) log.error('警告：base 未包含 {format_rules}，运行时会回退默认模板');
    } else if (sub === 'clear') {
      if (typeof flags.slot === 'string') { store.clearPrompt(promptBook, flags.slot); log.log(`已清除 ${promptBook || '(全局)'} 的 ${flags.slot}`); }
      else { for (const slot of PROMPT_SLOTS) store.clearPrompt(promptBook, slot); log.log(`已清除 ${promptBook || '(全局)'} 的全部槽`); }
    } else {
      log.error('用法: prompt show|set|clear');
    }
    break;
  }
  case 'glossary-io': {
    const sub = args[1] || '';
    const file = args[2];
    const ioBookKey = typeof flags.book === 'string' ? flags.book : '';
    const ioBook = ioBookKey ? store.getBook(ioBookKey) : null;
    if (!ioBook) { log.error(`用法: glossary-io <import|export> --book <key>（book 不存在: ${ioBookKey || '(缺 --book)'}）`); break; }
    const ioClient = makeClient(ioBook);
    if (sub === 'import') {
      if (!file) { log.error('用法: glossary-io import <file.json> --book <key> [--apply] [--propose]'); break; }
      const parsed = parseLgGlossary(fs.readFileSync(file, 'utf8'));
      const current = await ioClient.getGlossary(ioBook);
      const plan = planImport({ entries: parsed.entries, currentGlossary: current, engine });
      log.log(`解析 ${parsed.entries.length} 条（重复覆盖 ${parsed.duplicates.length}）：新增 ${plan.additions.length}、更新 ${plan.updates.length}、已存在相同 ${plan.same.length}、门槛拦截 ${plan.skipped.length}、regex 分流 ${plan.regexRules.length}`);
      plan.skipped.slice(0, 10).forEach((s) => log.log(`  拦截 ${s.src}：${s.reasons.join('、')}`));
      if (plan.noteIgnored.length > 0) log.log(`  注意：${plan.noteIgnored.length} 条带 case_sensitive 标记（站点术语表为纯文本匹配，标记已忽略）`);
      if (plan.regexRules.length > 0) {
        if (flags.apply === true) {
          for (const r of plan.regexRules) store.addRule({ bookKey: '', kind: 'pre_replacement', pattern: r.src, replacement: r.dst, regex: 1, enabled: 0, note: 'LG 导入（默认禁用，确认后启用）' });
          log.log(`regex 条目已入 rules（默认禁用）${plan.regexRules.length} 条`);
        } else {
          log.log(`regex 条目 ${plan.regexRules.length} 条未入库（--apply 时写入，默认禁用）`);
        }
      }
      if (flags.propose === true && (plan.skipped.length > 0 || plan.updates.length > 0)) {
        const id = store.addProposal({
          bookKey: ioBook.key,
          kind: 'import',
          entries: [
            ...plan.skipped.map((s) => ({ src: s.src, dst: s.dst, type: s.info, suspect: s.reasons })),
            ...plan.updates.map((u) => ({ src: u.src, dst: u.value, type: '', suspect: [`覆盖现值「${u.before}」`] })),
          ],
          note: `LG 导入待审（新增 ${plan.additions.length} 条可直接应用）`,
        });
        log.log(`已生成提案 #${id}`);
      }
      if (flags.apply !== true) { log.log('dry-run：未写站点（加 --apply 执行）'); break; }
      const result = await applyImport({ store, client: ioClient, book: ioBook, plan, currentGlossary: current, note: `LG 导入 ${file}` });
      log.log(`已应用 ${result.applied} 条（新增 ${result.added} / 更新 ${result.updated}，快照 #${result.snapshotId}，回读校验${result.verified ? '通过' : '失败'}，现 ${result.afterCount} 条）`);
      if (!result.verified) log.error('回读校验失败：站点内容与预期不一致，可用快照回滚');
    } else if (sub === 'export') {
      const current = await ioClient.getGlossary(ioBook);
      const list = toLgGlossary(current, engine);
      const text = JSON.stringify(list, null, 2);
      if (typeof flags.out === 'string' && flags.out !== 'true') {
        fs.writeFileSync(flags.out, text);
        log.log(`已导出 ${list.length} 条 → ${flags.out}`);
      } else {
        log.log(text);
      }
    } else {
      log.error('用法: glossary-io import <file.json> | export [--out <file>]（均需 --book <key>）');
    }
    break;
  }
  case 'agent': {
    const agentBook = typeof flags.book === 'string' ? flags.book : '';
    let sessionId = typeof flags.session === 'string' ? flags.session : '';
    const firstMessage = typeof flags.message === 'string' ? flags.message : '';
    let pinnedSkills = [];
    if (firstMessage && skillCatalog.mentions) {
      const m = skillCatalog.mentions(firstMessage);
      pinnedSkills = m.skills;
      if (m.unknown.length > 0) { log.error(`未知技能：${m.unknown.join('、')}（可用：${skillCatalog.list().map((x) => x.name).join('、')}）`); break; }
    }
    if (sessionId) {
      if (!store.getAgentSession(sessionId)) { log.error(`会话不存在：${sessionId}`); break; }
    } else {
      sessionId = store.createAgentSession({ bookKey: agentBook, title: (firstMessage || 'agent').slice(0, 40), titleAuto: 1 });
      log.log(`新会话：${sessionId}${agentBook ? `（${agentBook}）` : ''}${flags.auto === true ? '（auto 审批）' : ''}`);
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const onEvent = (ev) => {
      if (ev.type === 'assistant_message') {
        if (ev.text) log.log(`\n${ev.text}`);
        (ev.toolCalls || []).forEach((tc) => log.log(`[工具] ${tc.name} ${JSON.stringify(tc.args)}`));
      }
      if (ev.type === 'tool_result') log.log(`[结果] ${ev.tool}${ev.ok ? '' : ` 失败：${ev.error}`}`);
      if (ev.type === 'doing') log.log(`[进度] ${ev.text}`);
      if (ev.type === 'question') {
        const lines = [`[提问] ${ev.question}`];
        (ev.options || []).forEach((o, i) => lines.push(`  ${i + 1}) ${o.label}（${o.id}）`));
        log.log(lines.join('\n'));
        rl.question('选择编号，或直接输入回答 > ').then((ans) => {
          const idx = Number(ans.trim());
          const picked = Number.isInteger(idx) && idx >= 1 && idx <= (ev.options || []).length ? ev.options[idx - 1] : null;
          agentLoop.resolveDecision(ev.decisionId, 'allowed', picked ? { selected: picked.id } : { custom: ans.trim() });
        }).catch(() => agentLoop.resolveDecision(ev.decisionId, 'cancelled'));
      }
      if (ev.type === 'decision') {
        if (ev.tool === 'delegate_review' && ev.args.actions.includes('apply')) {
          log.log('请在本机控制台「助手」或「审校」页发起自动应用。CLI 可仅生成提案。');
          agentLoop.resolveDecision(ev.decisionId, 'rejected', { via: 'cli' });
          return;
        }
        log.log(`[审批] ${ev.tool} ${ev.tool === 'delegate_review' ? ev.preview.summary : JSON.stringify(ev.preview || ev.args || {}).slice(0, 300)}`);
        rl.question('允许本次写入？(y/N) > ').then((ans) => {
          const yes = /^(y|yes)$/i.test(ans.trim());
          agentLoop.resolveDecision(ev.decisionId, yes ? 'allowed' : 'rejected', { via: 'cli' });
        }).catch(() => agentLoop.resolveDecision(ev.decisionId, 'rejected'));
      }
    };
    try {
      if (firstMessage) {
        const result = await agentLoop.runTurn(sessionId, firstMessage, { onEvent, pinnedSkills });
        log.log(`\n[一轮结束] ${result.ok ? `ok（${result.steps} 步）` : `失败：${result.error}`}`);
      } else {
        log.log('交互模式：输入消息回车发送；/stop 中止当前轮；/exit 退出');
        for (;;) {
          const line = (await rl.question('› ')).trim();
          if (line === '/exit' || line === '/quit') break;
          if (line === '') continue;
          if (line === '/stop') { agentLoop.stop(sessionId); continue; }
          const m = skillCatalog.mentions ? skillCatalog.mentions(line) : { skills: [], unknown: [] };
          if (m.unknown.length > 0) { log.error(`未知技能：${m.unknown.join('、')}`); continue; }
          const result = await agentLoop.runTurn(sessionId, line, { onEvent, pinnedSkills: m.skills });
          if (!result.ok) log.log(`[一轮结束] 失败：${result.error}`);
        }
      }
    } finally {
      rl.close();
    }
    break;
  }
  case 'export-src': {
    const srcBookKey = typeof flags.book === 'string' ? flags.book : '';
    const srcBook = store.getBook(srcBookKey);
    if (!srcBook) { log.error(`book 不存在：${srcBookKey || '(缺 --book)'}`); break; }
    if (jobQueue.busy()) { log.error('有翻译任务正在运行（单队列占用中），请等它结束再导出'); break; }
    const srcClient = makeClient(srcBook);
    const outFile = (typeof flags.out === 'string' && flags.out !== 'true') ? path.resolve(flags.out) : '';
    try {
      const exported = await exportBookSource(srcClient, srcBook, {
        outFile,
        exportsDir: path.join(repoRoot, 'daemon', 'exports'),
        onProgress: (n, t) => log.log(`  取得 ${n}：${t}`),
      });
      log.log(`已导出 ${exported.linesTotal} 行（${exported.chapters} 章）→ ${exported.file}`);
      log.log(`清单 → ${exported.manifestFile}（交给 LG 翻译后用 import-lg 导回）`);
    } catch (e) {
      log.error((e && e.message) || String(e));
    }
    break;
  }
  case 'import-lg': {
    const ioBookKey = typeof flags.book === 'string' ? flags.book : '';
    const ioBook = store.getBook(ioBookKey);
    if (!ioBook) { log.error(`book 不存在：${ioBookKey || '(缺 --book)'}`); break; }
    if (typeof flags.txt !== 'string' || flags.txt === 'true' || typeof flags.manifest !== 'string' || flags.manifest === 'true') {
      log.error('用法: import-lg --book <key> --txt <LG结果.txt> --manifest <清单.json> [--apply] [--limit N]（不带 --apply 只校验）');
      break;
    }
    if (flags.apply === true && jobQueue.busy()) { log.error('有翻译任务正在运行（单队列占用中），请等它结束再导入'); break; }
    const ioClient = makeClient(ioBook);
    const ioLines = splitResultLines(fs.readFileSync(path.resolve(flags.txt), 'utf8'));
    const ioManifest = JSON.parse(fs.readFileSync(path.resolve(flags.manifest), 'utf8'));
    const ioAligned = await alignLgResult({ client: ioClient, book: ioBook, manifest: ioManifest, resultLines: ioLines, log: (m) => log.log(m) });
    if (ioAligned.fatal) { log.error(ioAligned.fatal); break; }
    if (ioAligned.converted) log.log(`  ↻ ${ioAligned.note}`);
    const ioReport = await verifyImport({
      resultLines: ioAligned.lines,
      manifest: ioManifest,
      getChapter: (chapterId, volumeId) => ioClient.getChapterTask(ioBook, chapterId, 'gpt', volumeId),
      onFetchRetry: (round, total, pending) => log.log(`  连接失败 ${pending} 章，重试第 ${round}/${total} 轮…`),
    });
    if (ioReport.needAuth) { log.error(`${ioReport.globalError}——凭据重同步后重跑（GUI 的导入面板会按断点跳过已完成章）`); break; }
    if (ioReport.globalError) { log.error(ioReport.globalError); break; }
    for (const c of ioReport.chapters) {
      log.log(`  ${c.ok ? '✓' : (c.status === 'fetch' ? '⚠' : '✗')} ${c.title || c.chapterId}（${c.count} 段）${c.ok ? '' : '：' + c.reason}`);
    }
    const ioConn = (ioReport.fetchFailed || []).length;
    log.log(`校验：${ioReport.okCount}/${ioReport.total} 章通过；内容不符 ${ioReport.mismatchCount || 0}${ioConn ? `；连接失败 ${ioConn}（已重试 ${ioReport.fetchRounds || 0} 轮）` : ''}；疑似未翻译 ${ioReport.untranslated} 行`);
    if (flags.apply !== true) { log.log('dry-run：未提交（加 --apply 上传到 gpt 端）'); break; }
    const applied = await applyImportReport(ioClient, ioBook, ioReport, {
      limit: Math.max(0, Number(flags.limit) || 0),
      onProgress: (n, c) => log.log(`  已提交 ${n}：${c.title || c.chapterId}`),
      onFetchRetry: (round, total, pending) => log.log(`  提交连接失败 ${pending} 章，重试第 ${round}/${total} 轮…`),
    });
    for (const r of applied.results) {
      if (r.status === 'failed') log.error(`  提交失败：${r.title || r.chapterId}：${r.error}`);
    }
    if (applied.stopped === 'need-auth') {
      log.error(`提交中断：401 未授权（本批已停止，已提交 ${applied.uploaded} 章）——凭据重同步后重跑；GUI 的导入面板会按断点跳过已完成章`);
      break;
    }
    log.log(`提交完成：成功 ${applied.uploaded}，失败 ${applied.failed}，内容不符 ${ioReport.mismatchCount || 0}${(applied.fetchFailed || []).length ? `，连接失败 ${applied.fetchFailed.length}（已重试 1 轮）` : ''}${(ioReport.fetchFailed || []).length ? `，校验连接失败 ${ioReport.fetchFailed.length}` : ''}`);
    if (((ioReport.fetchFailed || []).length + (applied.fetchFailed || []).length) > 0) log.log('网络/代理问题：重跑即续传（已上传章不重复）');
    break;
  }
  case 'translate': {
    authSession.start();
    await runBooks(flags.book);
    break;
  }
  case 'watch': {
    authSession.start();
    const intervalMin = Math.max(1, Number(flags.interval) || 30);
    const watchJob = flags.job === 'glossary' ? 'glossary' : 'translate';
    log.log(`watch 模式（job=${watchJob}）：每 ${intervalMin} 分钟一次（Ctrl-C 退出）`);
    for (;;) {
      if (watchJob === 'glossary') {
        const books = flags.book ? [store.getBook(flags.book)].filter(Boolean) : store.listBooks();
        for (const book of books) {
          try { await glossaryPipeline.runBook(book.key); } catch (e) { log.error(`${book.key}: ${(e && e.message) || e}`); }
        }
      } else {
        await runBooks(flags.book);
      }
      log.log(`休眠 ${intervalMin} 分钟…`);
      await new Promise((r) => setTimeout(r, intervalMin * 60 * 1000));
    }
  }
  case 'serve': {
    // 端口：--port 旗标 > config.serve.port > 7331；listen 成功后再写 .serve-port 供托盘/脚本探测
    const cfgServe = store.getConfig('serve') || {};
    const port = Math.max(1, Number(flags.port) || Number(cfgServe.port) || 7331);
    const portFile = path.join(here, '.serve-port');
    const abortedRuns = store.abortStaleRuns('上次进程异常退出中断');
    if (abortedRuns > 0) log.log(`[serve] 清理 ${abortedRuns} 条遗留未结束运行记录（标为 aborted）`);
    store.recoverAgentOutbox();
    workspaceRunner.recover();   // 崩溃/重启遗留的 running → pending（仍需手动点开始）
    if (store.lastLogMigration && store.lastLogMigration.rows > 0) {
      log.log(`[workspace] 旧任务日志迁移到磁盘：${store.lastLogMigration.rows} 个任务 / ${store.lastLogMigration.logs} 条 → ${store.logDir}`);
    }
    // 工作区任务日志（磁盘 NDJSON）：启动清理一次 + 每 6 小时清过期/孤儿文件（默认保留 7 天，运行中跳过）
    const pruneWorkspaceLogsNow = () => {
      try {
        return workspaceRunner.pruneLogs({ maxAgeMs: WORKSPACE_LOG_RETENTION_MS });
      } catch (e) {
        log.error(`[workspace] 清理旧日志失败：${(e && e.message) || e}`);
        return null;
      }
    };
    pruneWorkspaceLogsNow();
    const logCleanupTimer = setInterval(pruneWorkspaceLogsNow, 6 * 60 * 60 * 1000);
    if (logCleanupTimer.unref) logCleanupTimer.unref();
    // 审校队列：启动时清理 90 天前的终态行（pending 永不清理）
    try { const n = store.pruneChapterEdits(90); if (n > 0) log.log(`[review] 清理 ${n} 条过期审校记录`); }
    catch (e) { log.error(`[review] 清理失败：${(e && e.message) || e}`); }
    // 运行锁 janitor：每 60s 清理死进程/过期锁；serve 本身有 HTTP 服务保活
    const lockJanitor = setInterval(() => {
      try {
        const n = store.releaseLocksFromDeadProcesses() + store.releaseStaleLocks();
        if (n > 0) log.log(`[workspace] 运行锁 janitor：清理 ${n} 个死进程/过期锁`);
      } catch (e) {
        log.error(`[workspace] 运行锁 janitor 失败：${(e && e.message) || e}`);
      }
    }, 60 * 1000);
    if (lockJanitor.unref) lockJanitor.unref();
    authSession.start();         // 自动续期（配置了用户名密码/refresh 才动作）
    // 审校提案回执里的控制台深链：deps 是共享引用，工具在调用时读；port 只在 serve 分支可用
    agentLoop.options.deps.uiBase = 'http://127.0.0.1:' + port;

    let httpServer = null;
    let shuttingDown = false;
    const gracefulShutdown = async (reason = 'signal') => {
      if (shuttingDown) return;
      shuttingDown = true;
      log.log(`[serve] 正在优雅退出（${reason}）…`);
      const forceTimer = setTimeout(() => {
        log.error('[serve] 优雅退出超时（5s），强制退出');
        try { if (serveLock) serveLock.release(); } catch { }
        try { store.close(); } catch { }
        process.exit(0);
      }, 5000);
      if (forceTimer.unref) forceTimer.unref();
      try { clearInterval(lockJanitor); } catch { }
      try { clearInterval(logCleanupTimer); } catch { }
      try { authSession.stop(); } catch { }
      try { chatgptOAuth.dispose(); } catch { }
      try { browserBridge.close('服务正在停止'); } catch { }
      const waitList = [];
      agentLoop.stopAll();
      try {
        for (const lane of workspaceRunner.lanes || []) {
          if (lane.loopPromise) waitList.push(lane.loopPromise);
        }
        workspaceRunner.pause();
      } catch { }
      try {
        const qa = await jobQueue.abortAll(`服务正在停止（${reason}）`);
        if (qa && qa.currentDone) waitList.push(qa.currentDone);
      } catch { }
      if (waitList.length > 0) {
        await Promise.race([Promise.allSettled(waitList), new Promise((r) => setTimeout(r, 4000))]);
      }
      try { await acpService.dispose(); } catch { }
      if (httpServer) {
        await new Promise((r) => {
          try { httpServer.close(() => r()); } catch { r(); }
          setTimeout(r, 800).unref?.();
        });
      }
      try { store.abortStaleRuns(`服务已停止（${reason}）`); } catch { }
      try { if (serveLock) serveLock.release(); } catch { }
      try { store.close(); } catch { }
      clearTimeout(forceTimer);
      process.exit(0);
    };

    try {
      httpServer = await startServer({
        store, pipeline, glossaryPipeline, checkPipeline, scheduler, agentScheduler, queue: jobQueue,
        makeClient, engine, agentLoop, agentEvents, port, log, lgImportRunner, lgReadbackRunner,
        workspaceRunner, authSession, crawlerService, browserBridge, reviewService,
        chatgptOAuth, acpService,
        onShutdown: (why) => { gracefulShutdown(why); },
      });
    } catch (e) {
      clearInterval(lockJanitor);
      clearInterval(logCleanupTimer);
      try { authSession.stop(); } catch { }
      try { browserBridge.close('启动监听失败'); } catch { }
      try { if (serveLock) serveLock.release(); } catch { }
      try { store.close(); } catch { }
      const msg = e && e.code === 'EADDRINUSE'
        ? `[serve] 端口 ${port} 已被占用（EADDRINUSE），请检查是否已有另一个 daemon 实例`
        : `[serve] 监听失败（端口 ${port}）：${(e && e.message) || e}`;
      log.error(msg);
      process.exit(1);
    }
    try { fs.writeFileSync(portFile, String(port), 'utf8'); } catch { }
    process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
    process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
    log.log('serve 模式：Ctrl-C 退出');
    await new Promise(() => { });
  }
  case 'status': {
    const books = store.listBooks();
    log.log(`books: ${books.length}`);
    books.forEach((b) => {
      const prog = store.listProgress(b.key);
      log.log(`  ${b.key}  [${b.state}] ${b.title || ''}  已译章节=${prog.length}`);
    });
    log.log(`open proposals: ${store.listProposals().filter((x) => x.status === 'open').length}`);
    log.log(`workers: ${getWorkers().length} 个启用端点（auth / 油猴同步写入）`);
    const poolSum = poolSummary(store.getConfig('workers'), store.getConfig('workerOff'));
    log.log(`端点池: 共 ${poolSum.total} 个（启用 ${poolSum.enabled}${poolSum.off ? ` / 停用 ${poolSum.off}` : ''}）`);
    const sel = resolveSelections({
      workers: store.getConfig('workers'),
      off: store.getConfig('workerOff'),
      llm: store.getConfig('llm'),
      agentLlm: (store.getConfig('agent') || {}).llm,
      workspace: store.getConfig('workspace'),
    });
    log.log(`端点选择: 翻译=${sel.translate || '—'} / Agent=${sel.agent || '—'} / 工作区=${sel.workspaceOverride || '跟随翻译'}（生效 ${sel.workspace || '—'}）`);
    const llm = scheduler.stats();
    log.log(`llm: maxInFlight=${llm.maxInFlight} workers=${llm.workers} 请求=${llm.requests} 传输重试=${llm.transportRetries} 在途峰值=${llm.maxObservedInFlight}`);
    const ag = agentScheduler.stats();
    log.log(`llm(助手/术语池): maxInFlight=${ag.maxInFlight} workers=${ag.workers}（用途含 Agent 的） 请求=${ag.requests} 在途峰值=${ag.maxObservedInFlight}`);
    const u = store.usageTotals();
    log.log(`usage: 轮次=${u.rows} 请求=${u.requests} prompt=${u.promptTokens} completion=${u.completionTokens}`);
    const px = normalizeProxyConfig(getProxy());
    log.log(`proxy: ${px.enabled && px.url ? `已启用 ${px.url}（直连列表 ${px.noProxy}）` : '未启用（全部直连）'}`);
    const auth = authSession.status();
    log.log(`auth: ${auth.configured ? `用户 ${auth.username || '—'} / token ${auth.tokenExp ? new Date(auth.tokenExp).toLocaleString() : '无'} / 自动续期 ${auth.autoRefresh ? '开' : '关'}` : '未配置用户名密码'}${auth.lastError ? ` / 最近错误：${auth.lastError}` : ''}`);
    const crawler = crawlerService.status();
    log.log(`crawler: ${crawler.loaded ? `已加载 ${crawler.providers.length} 个源站（${crawler.modulePath}）` : '未加载（浏览器爬虫任务将回退站点服务端同步）'} / addon ${crawler.addonConnected ? `已连接 ${crawler.addonVersion || ''}` : '未连接'}`);
    log.log('控制台: node daemon/index.mjs serve 后打开 http://127.0.0.1:7331/ui（设置/规则/提示词/任务都在页面里）');
    break;
  }
  case 'forget': {
    const key = args[1];
    if (!key) { log.error('用法: daemon forget <bookKey>'); process.exit(2); }
    store.forgetBook(key);
    log.log(`已忘记 ${key}（站点数据不受影响）`);
    break;
  }
  default:
    log.error(`未知命令: ${command}（可用 auth/add/export-src/import-lg/run/check/rules/prompt/glossary-io/agent/translate/watch/serve/status/forget）`);
    try { chatgptOAuth.dispose(); await acpService.dispose(); } catch { }
    process.exit(2);
}

try { chatgptOAuth.dispose(); await acpService.dispose(); } catch { }
