// daemon/crawler-service.mjs —— 复用附属项目现成爬虫（auto-novel/packages/crawler）
//
// 设计约束：
// - 本仓库 MIT、零 npm 依赖；crawler 是外部 GPL-3.0 私有包，不复制、不打包进仓库。
// - 只在用户配置/自动探测到本机 checkout 时动态 import；它的依赖（ky/cheerio/...）从它自己的
//   node_modules 解析（createRequire），不污染 daemon 依赖。
// - 抓取传输可选：direct（Node 经代理）或 browser（页面 addon 通道）；auto 优先已连接的 addon。
// - pixiv 的 crawler 用 DOMParser 检查账号设置；Node 没有 DOMParser，这里仅在调用期间装一个
//   只实现 input[name=...] 的极简 shim，调用完立即恢复。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { writeNovelMetadata, writeChapterSource } from './crawler-writeback.mjs';

export const CRAWLER_PROVIDER_IDS = ['syosetu', 'kakuyomu', 'novelup', 'hameln', 'alphapolis', 'pixiv'];

const TRANSPORTS = new Set(['auto', 'direct', 'browser']);
const DEFAULT_CONFIG = { modulePath: '', transport: 'auto' };

const logEntry = (log, scope, msg, level = 'info') => {
  try { log && log({ at: Date.now(), level, scope, msg: String(msg || '').slice(0, 500) }); } catch { /* UI 回调异常不能打断任务 */ }
};

// 极简 DOMParser shim：只服务 pixiv `input[name="..."].checked`
export function parsePixivSettings(html, name) {
  const source = String(html || '');
  const pattern = new RegExp(`<input\\b[^>]*\\bname\\s*=\\s*["']${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'i');
  const tag = source.match(pattern);
  if (!tag) return undefined;
  return /\bchecked\b/i.test(tag[0]);
}

export function installDomParserShim() {
  if (typeof globalThis.DOMParser === 'function') return () => { };
  const previous = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(html) {
      return {
        querySelector(selector) {
          const m = String(selector || '').match(/^input\[name\s*=\s*["']([^"']+)["']\]$/i);
          if (!m) return null;
          const checked = parsePixivSettings(html, m[1]);
          return checked === undefined ? null : { checked };
        },
      };
    }
  };
  return () => {
    if (previous === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = previous;
  };
}

const candidatePaths = (repoRoot) => {
  const out = [];
  const env = String(process.env.AUTO_NOVEL_CRAWLER || '').trim();
  if (env) out.push(env);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (home) out.push(path.join(home, 'auto-novel', 'packages', 'crawler', 'dist', 'index.js'));
  if (repoRoot) {
    out.push(path.join(repoRoot, '..', 'auto-novel', 'packages', 'crawler', 'dist', 'index.js'));
    out.push(path.join(repoRoot, 'auto-novel', 'packages', 'crawler', 'dist', 'index.js'));
  }
  return out;
};

const requestUrl = (input) => {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input.url === 'string') return input.url;
  return String(input);
};

export class CrawlerService {
  // 共享爬虫锁：官方爬虫不保证可重入（浏览器通道/共享状态），所有抓取入口串行进入。
  // 工作区钩子（prepareBook/prepareChapter）与 Agent sync_source（syncMeta/syncChapter）共用；
  // 工作区 lane 自己的 #withCrawlerLock 保留（双保险无害，语义不变）。
  #chain = Promise.resolve();

  constructor({ store, proxyFetch, browserBridge = null, log = console, repoRoot = '' }) {
    this.store = store;
    this.proxyFetch = typeof proxyFetch === 'function' ? proxyFetch : ((...args) => globalThis.fetch(...args));
    this.browserBridge = browserBridge;
    this.log = log;
    this.repoRoot = repoRoot;
    this.mod = null;
    this.ky = null;
    this.modulePath = '';
    this.loadedAt = 0;
    this.lastError = '';
    this.loading = null;
  }

  getConfig() {
    const saved = this.store.getConfig('crawler');
    const cfg = saved && typeof saved === 'object' ? saved : {};
    return {
      ...DEFAULT_CONFIG,
      ...cfg,
      modulePath: String(cfg.modulePath || '').trim(),
      transport: TRANSPORTS.has(String(cfg.transport)) ? String(cfg.transport) : 'auto',
    };
  }

  async configure({ modulePath, transport } = {}) {
    const current = this.getConfig();
    const next = {
      modulePath: modulePath !== undefined ? String(modulePath || '').trim().slice(0, 1000) : current.modulePath,
      transport: transport !== undefined ? String(transport || 'auto') : current.transport,
    };
    if (!TRANSPORTS.has(next.transport)) throw new Error(`未知抓取传输方式：${next.transport}`);
    this.store.setConfig('crawler', next);
    await this.reload();
    return next;
  }

  async reload() {
    this.mod = null;
    this.ky = null;
    this.modulePath = '';
    this.lastError = '';
    this.loadedAt = 0;
    const cfg = this.getConfig();
    const candidates = [cfg.modulePath, ...candidatePaths(this.repoRoot)].filter(Boolean);
    let lastError = null;
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = await import(pathToFileURL(candidate).href);
        if (typeof mod.WebNovelCrawler !== 'function') throw new Error('模块没有导出 WebNovelCrawler');
        const requireFromCrawler = createRequire(candidate);
        const kyPath = requireFromCrawler.resolve('ky');
        const kyMod = await import(pathToFileURL(kyPath).href);
        const ky = kyMod.default || kyMod.ky;
        if (typeof ky !== 'function' || typeof ky.create !== 'function') throw new Error('无法从 crawler 依赖里加载 ky');
        this.mod = mod;
        this.ky = ky;
        this.modulePath = candidate;
        this.loadedAt = Date.now();
        this.lastError = '';
        return this.status();
      } catch (err) {
        lastError = err;
      }
    }
    // 配置了路径但文件不存在也给出明确信息
    if (cfg.modulePath && !fs.existsSync(cfg.modulePath)) lastError = new Error(`爬虫模块不存在：${cfg.modulePath}`);
    this.lastError = lastError ? String((lastError && lastError.message) || lastError) : '';
    if (this.lastError) throw new Error(this.lastError);
    return this.status();
  }

  status() {
    const cfg = this.getConfig();
    return {
      loaded: Boolean(this.mod && this.ky),
      modulePath: this.modulePath || cfg.modulePath,
      providers: this.mod ? [...CRAWLER_PROVIDER_IDS] : [],
      transport: cfg.transport,
      effectiveTransport: this.#useBrowser() ? 'browser' : 'direct',
      addonVersion: this.browserBridge ? this.browserBridge.status().version : '',
      addonConnected: Boolean(this.browserBridge && this.browserBridge.status().connected),
      lastError: this.lastError,
      loadedAt: this.loadedAt,
    };
  }

  async ensureLoaded() {
    if (this.mod && this.ky) return;
    if (!this.loading) {
      this.loading = this.reload().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  #useBrowser() {
    if (!this.browserBridge) return false;
    const cfg = this.getConfig();
    if (cfg.transport === 'direct') return false;
    if (cfg.transport === 'browser') return true;
    const st = this.browserBridge.status();
    return Boolean(st && st.connected && st.addonAvailable !== false);
  }

  #makeCrawler() {
    const mod = this.mod;
    const ky = this.ky;
    const useBrowser = this.#useBrowser();
    const directClient = ky.create({ fetch: this.proxyFetch });
    const fetchClient = useBrowser
      ? ky.create({ fetch: (input, init) => this.browserBridge.fetch(input, init) })
      : directClient;
    const tabClient = (provider, tabUrl, forceWaitForLoad = false) => {
      if (!useBrowser) return directClient;
      const bridge = this.browserBridge;
      return ky.create({
        fetch: (input, init = {}) => {
          const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
          const headers = {};
          const rawHeaders = init.headers || (input && input.headers) || {};
          if (rawHeaders && typeof rawHeaders.forEach === 'function') rawHeaders.forEach((v, k) => { headers[k] = v; });
          else for (const [k, v] of Object.entries(rawHeaders)) headers[k] = String(v);
          let body = init.body;
          if (body == null && input && typeof input.arrayBuffer === 'function' && method !== 'GET' && method !== 'HEAD') {
            body = input;
          }
          return bridge.request({
            url: requestUrl(input),
            method,
            headers,
            bodyB64: '',
            body,
            transport: 'tab',
            tabUrl,
            provider,
            forceWaitForLoad,
          });
        },
      });
    };
    return new mod.WebNovelCrawler({
      alphapolis: () => new mod.Alphapolis(tabClient('alphapolis', 'https://www.alphapolis.co.jp', true)),
      hameln: () => new mod.Hameln(tabClient('hameln', 'https://syosetu.org')),
      kakuyomu: () => new mod.Kakuyomu(fetchClient),
      novelup: () => new mod.Novelup(fetchClient),
      pixiv: () => new mod.Pixiv(fetchClient),
      syosetu: () => new mod.Syosetu(fetchClient, { concurrency: 2 }),
    });
  }

  async #withPixivShim(fn) {
    const restore = installDomParserShim();
    try { return await fn(); } finally { restore(); }
  }

  // 临界区执行：抓取 + 写回站点在同一临界区里完成，避免与其它路径交错。
  runExclusive(fn) {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.then(() => {}, () => {});
    return run;
  }

  async #getMetadataRaw(providerId, novelId) {
    await this.ensureLoaded();
    const crawler = this.#makeCrawler();
    return this.#withPixivShim(() => crawler.getMetadata(providerId, novelId));
  }

  async #getChapterRaw(providerId, novelId, chapterId) {
    await this.ensureLoaded();
    const crawler = this.#makeCrawler();
    return this.#withPixivShim(() => crawler.getChapter(providerId, novelId, chapterId));
  }

  async getMetadata(providerId, novelId) {
    return this.runExclusive(() => this.#getMetadataRaw(providerId, novelId));
  }

  async getChapter(providerId, novelId, chapterId) {
    return this.runExclusive(() => this.#getChapterRaw(providerId, novelId, chapterId));
  }

  // ---- 工作区回调（入口即临界区；内部一律走 *Raw，防嵌套死锁）----
  async prepareBook(args) {
    return this.runExclusive(() => this.#prepareBookLocked(args));
  }

  async prepareChapter(args) {
    return this.runExclusive(() => this.#prepareChapterLocked(args));
  }

  async #prepareBookLocked({ parsed, book, client, signal, log }) {
    if (!book || book.kind !== 'web' || !parsed || !parsed.useBrowserCrawler) return { ok: true };
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    try {
      logEntry(log, 'crawler', `抓取源站元数据：${parsed.providerId}/${parsed.novelId}`);
      const meta = await this.#getMetadataRaw(parsed.providerId, parsed.novelId);
      logEntry(log, 'crawler', `源站目录 ${Array.isArray(meta.toc) ? meta.toc.length : 0} 章，写入站点…`);
      const result = await writeNovelMetadata({
        client,
        providerId: parsed.providerId,
        novelId: parsed.novelId,
        meta,
        sync: parsed.syncSource === true,
      });
      const msg = result.action === 'created' ? '已创建站点小说'
        : result.action === 'updated' ? '已更新站点小说/目录'
          : `目录未写入（${result.reason || result.action}）`;
      logEntry(log, 'crawler', msg, result.action === 'error' ? 'error' : 'info');
      return { ok: result.action !== 'error', ...result };
    } catch (err) {
      const message = (err && err.message) || String(err);
      logEntry(log, 'crawler', `元数据/目录更新跳过：${message}`, 'warn');
      return { ok: false, error: message };
    }
  }

  async prepareChapter({ parsed, target, book, client, signal, log, chapterIndex, chaptersTotal }) {
    return this.#prepareChapterLocked({ parsed, target, book, client, signal, log, chapterIndex, chaptersTotal });
  }

  async #prepareChapterLocked({ parsed, target, book, client, signal, log, chapterIndex, chaptersTotal }) {
    if (!book || book.kind !== 'web' || !parsed || !parsed.useBrowserCrawler) return { sync: false };
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const label = target && (target.titleJp || target.chapterId) || '';
    try {
      logEntry(log, 'crawler', `抓取章节 ${chapterIndex + 1}/${chaptersTotal}：${label}`);
      const chapter = await this.#getChapterRaw(parsed.providerId, parsed.novelId, target.chapterId);
      const paragraphs = Array.isArray(chapter && chapter.paragraphs) ? chapter.paragraphs : [];
      if (paragraphs.length === 0) throw new Error('源站章节为空');
      const result = await writeChapterSource({
        client,
        providerId: parsed.providerId,
        novelId: parsed.novelId,
        chapterId: target.chapterId,
        paragraphs,
        force: parsed.syncSource === true,
      });
      const msg = result.action === 'created' ? `源文已创建（${paragraphs.length} 段）`
        : result.action === 'updated' ? `源文已更新（${paragraphs.length} 段）`
          : result.action === 'exists' ? '站点已有该章源文，跳过写入'
            : `源文写入失败（${result.reason || result.action}）`;
      logEntry(log, 'crawler', `${label}：${msg}`, result.action === 'error' ? 'error' : 'info');
      if (result.action === 'error') return { sync: true };
      return { sync: false };
    } catch (err) {
      const message = (err && err.message) || String(err);
      logEntry(log, 'crawler', `${label}：浏览器爬虫失败，回退站点服务端同步（${message}）`, 'warn');
      return { sync: true };
    }
  }

  // ---- Agent sync_source：单章原文同步（抓 + 写回一个临界区；失败不静默回退）----
  async syncChapter({ providerId, novelId, chapterId, client, force = false, signal, beforeWrite }) {
    return this.runExclusive(async () => {
      if (signal?.aborted) throw new Error('aborted');
      const chapter = await this.#getChapterRaw(providerId, novelId, chapterId);
      if (signal?.aborted) throw new Error('aborted');
      const paragraphs = Array.isArray(chapter && chapter.paragraphs) ? chapter.paragraphs : [];
      // 空段落绝不写站点：宁可失败也不能把源站章节清空成 0 段
      if (paragraphs.length === 0) {
        throw Object.assign(new Error('源站章节为空（0 段），拒绝写入站点'), { code: 'crawler_empty_chapter' });
      }
      beforeWrite?.(paragraphs.map(p => String(p ?? '')));
      const result = await writeChapterSource({ client, providerId, novelId, chapterId, paragraphs, force: force === true });
      return { paragraphs: paragraphs.length, ...result };
    });
  }

  // ---- Agent sync_source：元数据/目录同步（非 sync 模式语义：仅追加、空目录拒绝）----
  async syncMeta({ providerId, novelId, client }) {
    return this.runExclusive(async () => {
      const meta = await this.#getMetadataRaw(providerId, novelId);
      const tocCount = Array.isArray(meta && meta.toc) ? meta.toc.length : 0;
      const result = await writeNovelMetadata({ client, providerId, novelId, meta, sync: false });
      return { tocCount, ...result };
    });
  }
}

export function createCrawlerService(options) {
  return new CrawlerService(options);
}
