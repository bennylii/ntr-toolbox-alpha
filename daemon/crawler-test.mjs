// daemon/crawler-test.mjs —— 外部 crawler 动态加载、传输选择、站点写回规则、pixiv DOM shim
// 跑法：node daemon/crawler-test.mjs（不需要 mock；用临时假 crawler/ky，不访问网络）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const S = await import(pathToFileURL(path.join(here, 'crawler-service.mjs')).href);
const W = await import(pathToFileURL(path.join(here, 'crawler-writeback.mjs')).href);
const { BrowserBridge } = await import(pathToFileURL(path.join(here, 'browser-bridge.mjs')).href);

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-crawler-test-'));
const moduleDir = path.join(tmp, 'fake-crawler');
const kyDir = path.join(tmp, 'node_modules', 'ky');
fs.mkdirSync(moduleDir, { recursive: true });
fs.mkdirSync(kyDir, { recursive: true });
fs.writeFileSync(path.join(kyDir, 'package.json'), JSON.stringify({ name: 'ky', version: '1.0.0', type: 'module', main: 'index.js' }));
fs.writeFileSync(path.join(kyDir, 'index.js'), `
export default function ky(input, init) { return globalThis.fetch(input, init); }
ky.create = (opts) => (input, init) => (opts && typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch)(input, init);
`);
fs.writeFileSync(path.join(moduleDir, 'package.json'), JSON.stringify({ name: 'fake-crawler', version: '1.0.0', type: 'module', main: 'index.js' }));
fs.writeFileSync(path.join(moduleDir, 'index.js'), `
export const seen = [];
class Base {
  constructor(client) { this.client = client; seen.push({ name: this.constructor.name, client }); }
}
export class Alphapolis extends Base {}
export class Hameln extends Base {}
export class Kakuyomu extends Base {}
export class Novelup extends Base {}
export class Pixiv extends Base {}
export class Syosetu extends Base {}
export class WebNovelCrawler {
  constructor(map) { this.map = map; }
  async _touch(provider) {
    if (globalThis.__fakeCrawlerFail) throw new Error('fake crawler down');
    await this.map[provider]().client('https://syosetu.com/fake/' + provider, { method: 'GET' });
  }
  async getMetadata(provider) {
    await this._touch(provider);
    return {
      title: 'T', authors: [{ name: 'A' }], type: 'web', attentions: [], keywords: [], points: 1,
      totalCharacters: 2, introduction: 'I',
      toc: [{ title: 'C1', chapterId: 'c1', createAt: '2024-01-01T00:00:00.000Z' }],
    };
  }
  async getChapter(provider) {
    await this._touch(provider);
    return { paragraphs: ['甲', '乙'] };
  }
}
`);
const fakeModulePath = path.join(moduleDir, 'index.js');

const quiet = { log() { }, error() { } };
const makeStore = () => ({ m: new Map(), getConfig(k) { return this.m.get(k); }, setConfig(k, v) { this.m.set(k, v); } });
const makeBridge = (connected = true) => {
  const calls = [];
  return {
    calls,
    status() { return { connected, version: '1.9.3', lastSeen: Date.now(), pending: 0, inflight: 0 }; },
    async fetch(input, init) { calls.push({ kind: 'fetch', url: String(input), init }); return new Response('ok', { status: 200 }); },
    request(opts) { calls.push({ kind: 'request', ...opts }); return Promise.resolve(new Response('ok', { status: 200 })); },
  };
};
const makeService = (bridge = makeBridge(false)) => {
  const proxyCalls = [];
  const service = new S.CrawlerService({
    store: makeStore(),
    proxyFetch: async (input, init) => { proxyCalls.push({ url: String(input), init }); return new Response('ok', { status: 200 }); },
    browserBridge: bridge,
    log: quiet,
    repoRoot: tmp,
  });
  return { service, proxyCalls, bridge };
};
const respOf = (status, text = '') => ({ ok: status >= 200 && status < 300, status, text: String(text), headers: new Headers() });
const makeSite = (novel = null) => {
  const calls = [];
  let current = novel;
  return {
    calls,
    async getNovelResult() { return current ? { exists: true, status: 200, novel: current } : { exists: false, status: 404 }; },
    async createNovel(providerId, novelId, body) { calls.push({ op: 'createNovel', providerId, novelId, body }); current = body; return respOf(201); },
    async updateNovel(providerId, novelId, body) { calls.push({ op: 'updateNovel', providerId, novelId, body }); current = body; return respOf(200); },
    async createChapter(providerId, novelId, chapterId, body) { calls.push({ op: 'createChapter', chapterId, body }); return respOf(201); },
    async updateChapter(providerId, novelId, chapterId, body) { calls.push({ op: 'updateChapter', chapterId, body }); return respOf(200); },
  };
};

console.log('== pixiv settings shim ==');
await t('parsePixivSettings：checked 有无、属性顺序', () => {
  assert.equal(S.parsePixivSettings('<input name="x" type="checkbox" checked>', 'x'), true);
  assert.equal(S.parsePixivSettings('<input type="checkbox" checked name=\'x\'>', 'x'), true);
  assert.equal(S.parsePixivSettings('<input name="x" type="checkbox">', 'x'), false);
  assert.equal(S.parsePixivSettings('<input name="y" checked>', 'x'), undefined);
});
await t('installDomParserShim：只服务 input[name=] 且调用后恢复', () => {
  const had = typeof globalThis.DOMParser === 'function';
  const restore = S.installDomParserShim();
  const doc = new DOMParser().parseFromString('<input name="a" checked><input name="b">');
  assert.equal(doc.querySelector('input[name="a"]').checked, true);
  assert.equal(doc.querySelector('input[name="b"]').checked, false);
  assert.equal(doc.querySelector('div'), null);
  restore();
  assert.equal(typeof globalThis.DOMParser === 'function', had);
});

console.log('== 动态加载与传输选择 ==');
await t('reload：加载模块与 ky，status 报 6 源站', async () => {
  const { service } = makeService();
  const st = await service.configure({ modulePath: fakeModulePath, transport: 'auto' });
  assert.equal(st.modulePath, fakeModulePath);
  const status = service.status();
  assert.equal(status.loaded, true);
  assert.equal(status.providers.length, 6);
  assert.equal(status.transport, 'auto');
  assert.equal(status.effectiveTransport, 'direct', 'Addon 未连接时 auto 走 direct');
});
await t('未知传输方式被拒绝', async () => {
  const { service } = makeService();
  await assert.rejects(() => service.configure({ transport: 'carrier-pigeon' }), /未知抓取传输/);
});
await t('direct：元数据/章节请求走 proxyFetch', async () => {
  const { service, proxyCalls } = makeService();
  await service.configure({ modulePath: fakeModulePath, transport: 'direct' });
  const meta = await service.getMetadata('syosetu', 'n1');
  assert.equal(meta.toc[0].chapterId, 'c1');
  const chapter = await service.getChapter('syosetu', 'n1', 'c1');
  assert.deepEqual(chapter.paragraphs, ['甲', '乙']);
  assert.equal(proxyCalls.length, 2);
  assert.match(proxyCalls[0].url, /syosetu\.com\/fake\/syosetu/);
});
await t('browser(auto)：Addon 已连接时走 bridge；hameln/alphapolis 走 tab 并带 over18 参数', async () => {
  const bridge = makeBridge(true);
  const { service, proxyCalls } = makeService(bridge);
  await service.configure({ modulePath: fakeModulePath, transport: 'auto' });
  assert.equal(service.status().effectiveTransport, 'browser');
  await service.getMetadata('kakuyomu', 'n1');
  assert.equal(proxyCalls.length, 0);
  assert.equal(bridge.calls[0].kind, 'fetch');
  await service.getChapter('hameln', 'n1', 'c1');
  const hameln = bridge.calls.find((c) => c.kind === 'request' && c.provider === 'hameln');
  assert.equal(hameln.transport, 'tab');
  assert.equal(hameln.tabUrl, 'https://syosetu.org');
  await service.getChapter('alphapolis', 'n1', 'c1');
  const alpha = bridge.calls.find((c) => c.kind === 'request' && c.provider === 'alphapolis');
  assert.equal(alpha.transport, 'tab');
  assert.equal(alpha.tabUrl, 'https://www.alphapolis.co.jp');
  assert.equal(alpha.forceWaitForLoad, true);
});

console.log('== 站点写回规则 ==');
await t('toNovelBody/currentNovelBody：字段对齐与 toc createAt 秒→ISO', () => {
  const meta = {
    title: 'T', authors: [{ name: 'A', link: 'l' }], type: 'web', attentions: ['x'], keywords: ['k'],
    points: 3, totalCharacters: 9, introduction: 'I',
    toc: [{ title: 'C1', chapterId: 'c1', createAt: '2024-01-01T00:00:00.000Z' }],
  };
  const body = W.toNovelBody(meta);
  assert.equal(body.title, 'T');
  assert.deepEqual(body.toc[0], { title: 'C1', chapterId: 'c1', createAt: '2024-01-01T00:00:00.000Z' });
  const current = W.currentNovelBody({
    titleJp: 'T', authors: [{ name: 'A', link: 'l' }], type: 'web', attentions: ['x'], keywords: ['k'],
    points: 3, totalCharacters: 9, introductionJp: 'I',
    toc: [{ titleJp: 'C1', chapterId: 'c1', createAt: 1704067200 }],
  });
  assert.deepEqual(W.toNovelBody(current), body, '同一份数据往返后逐字一致');
});
await t('classifyTocUpdate：append-only / unchanged / existing-updated', () => {
  const a = { title: 'A', chapterId: 'a', createAt: 't1' };
  const b = { title: 'B', chapterId: 'b', createAt: 't2' };
  assert.equal(W.classifyTocUpdate([a], [a, b]), 'append-only');
  assert.equal(W.classifyTocUpdate([a], [a]), 'unchanged');
  assert.equal(W.classifyTocUpdate([a], [{ ...a, title: 'A2' }]), 'existing-updated');
  assert.equal(W.classifyTocUpdate([a, b], [a]), 'existing-updated');
  assert.equal(W.classifyTocUpdate([], [a]), 'append-only');
});
await t('writeNovelMetadata：创建 / 无变化 / 仅追加 / 非 sync 拒绝改动 / sync 允许', async () => {
  const meta = {
    title: 'T', authors: [], type: 'web', attentions: [], keywords: [], points: 1, totalCharacters: 2, introduction: 'I',
    toc: [{ title: 'C1', chapterId: 'c1', createAt: '2024-01-01T00:00:00.000Z' }],
  };
  const created = await W.writeNovelMetadata({ client: makeSite(null), providerId: 'p', novelId: 'n', meta });
  assert.equal(created.action, 'created');
  assert.equal((await W.writeNovelMetadata({ client: makeSite(null), providerId: 'p', novelId: 'n', meta: { ...meta, toc: [] } })).action, 'skipped');

  const current = W.currentNovelBody(W.toNovelBody(meta));
  const sameSite = makeSite(current);
  assert.equal((await W.writeNovelMetadata({ client: sameSite, providerId: 'p', novelId: 'n', meta })).action, 'unchanged');
  assert.equal(sameSite.calls.length, 0);

  const appendedMeta = { ...meta, toc: meta.toc.concat([{ title: 'C2', chapterId: 'c2', createAt: '2024-02-01T00:00:00.000Z' }]) };
  const appendSite = makeSite(current);
  assert.equal((await W.writeNovelMetadata({ client: appendSite, providerId: 'p', novelId: 'n', meta: appendedMeta })).action, 'updated');

  const changedMeta = { ...meta, toc: [{ ...meta.toc[0], title: 'C1-new' }] };
  const changedSite = makeSite(current);
  assert.equal((await W.writeNovelMetadata({ client: changedSite, providerId: 'p', novelId: 'n', meta: changedMeta })).action, 'skipped');
  assert.equal(changedSite.calls.length, 0, '非 sync 不写站点');
  const syncSite = makeSite(current);
  assert.equal((await W.writeNovelMetadata({ client: syncSite, providerId: 'p', novelId: 'n', meta: changedMeta, sync: true })).action, 'updated');

  const shorterSite = makeSite(W.currentNovelBody(W.toNovelBody(appendedMeta)));
  assert.equal((await W.writeNovelMetadata({ client: shorterSite, providerId: 'p', novelId: 'n', meta })).action, 'skipped');
});
await t('writeChapterSource：force 先 PUT、404 再 POST；非 force 已存在跳过', async () => {
  const forceClient = makeSite(null);
  forceClient.updateChapter = async () => respOf(404, '章节不存在');
  const r1 = await W.writeChapterSource({ client: forceClient, providerId: 'p', novelId: 'n', chapterId: 'c1', paragraphs: ['a'], force: true });
  assert.equal(r1.action, 'created');
  assert.deepEqual(forceClient.calls.map((x) => x.op), ['createChapter']);

  const existsClient = makeSite(null);
  existsClient.createChapter = async () => respOf(400, '章节已存在');
  const r2 = await W.writeChapterSource({ client: existsClient, providerId: 'p', novelId: 'n', chapterId: 'c1', paragraphs: ['a'], force: false });
  assert.equal(r2.action, 'exists');

  const updatedClient = makeSite(null);
  const r3 = await W.writeChapterSource({ client: updatedClient, providerId: 'p', novelId: 'n', chapterId: 'c1', paragraphs: ['a'], force: true });
  assert.equal(r3.action, 'updated');
  assert.deepEqual(updatedClient.calls[0].body, { paragraphs: ['a'] });
});

console.log('== 工作区钩子：prepareBook / prepareChapter ==');
await t('prepareBook：抓元数据并写回；prepareChapter：抓章节写源文，失败回退 sync', async () => {
  const { service } = makeService();
  await service.configure({ modulePath: fakeModulePath, transport: 'direct' });
  const site = makeSite(null);
  const book = { kind: 'web' };
  const logs = [];
  const log = (e) => logs.push(e);
  const parsed = { useBrowserCrawler: true, providerId: 'syosetu', novelId: 'n1', syncSource: false };
  const bookResult = await service.prepareBook({ parsed, book, client: site, log });
  assert.equal(bookResult.ok, true);
  assert.equal(bookResult.action, 'created');
  assert.ok(logs.some((e) => e.scope === 'crawler' && /已创建站点小说/.test(e.msg)));

  const ch = await service.prepareChapter({ parsed, book, client: site, log, target: { chapterId: 'c1', titleJp: 'C1' }, chapterIndex: 0, chaptersTotal: 1 });
  assert.equal(ch.sync, false);
  assert.ok(site.calls.some((c) => c.op === 'createChapter' && c.chapterId === 'c1'));

  globalThis.__fakeCrawlerFail = true;
  try {
    const fallback = await service.prepareChapter({ parsed, book, client: site, log, target: { chapterId: 'c2' }, chapterIndex: 1, chaptersTotal: 2 });
    assert.equal(fallback.sync, true);
  } finally {
    globalThis.__fakeCrawlerFail = false;
  }
  const nonWeb = await service.prepareBook({ parsed, book: { kind: 'wenku' }, client: site, log });
  assert.equal(nonWeb.ok, true);
});
await t('未加载爬虫时 ensureLoaded 报明确错误（配置路径不存在）', async () => {
  const { service } = makeService();
  const savedUser = process.env.USERPROFILE;
  const savedHome = process.env.HOME;
  const savedEnv = process.env.AUTO_NOVEL_CRAWLER;
  process.env.USERPROFILE = path.join(tmp, 'nohome');
  process.env.HOME = path.join(tmp, 'nohome');
  delete process.env.AUTO_NOVEL_CRAWLER;
  try {
    await assert.rejects(() => service.configure({ modulePath: path.join(tmp, 'missing.js') }), /不存在/);
  } finally {
    if (savedUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUser;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedEnv !== undefined) process.env.AUTO_NOVEL_CRAWLER = savedEnv;
  }
  assert.equal(service.status().loaded, false);
});

await t('Addon 桥：next() 保活 lastSeen；addonAvailable=false 时快速失败且 auto 回落 direct', async () => {
  const realBridge = new BrowserBridge({ log: quiet, timeoutMs: 8000 });
  realBridge.hello({ version: '1.9.3' });
  assert.equal(realBridge.status().addonAvailable, true);
  realBridge.lastSeen = Date.now() - 89 * 1000;
  await realBridge.next(10);
  assert.ok(Date.now() - realBridge.status().lastSeen < 1000, 'next() 刷新 lastSeen 避免长轮询假离线');

  realBridge.hello({ version: '', addonAvailable: false });
  assert.equal(realBridge.status().addonAvailable, false);
  const t0 = Date.now();
  await assert.rejects(() => realBridge.request({ url: 'https://syosetu.com/x', method: 'GET' }), /未检测到 auto-novel Addon/);
  assert.ok(Date.now() - t0 < 500, '无 Addon 时必须快速失败而非等待 90s');

  const { service, proxyCalls } = makeService(realBridge);
  await service.configure({ modulePath: fakeModulePath, transport: 'auto' });
  assert.equal(service.status().effectiveTransport, 'direct', 'addonAvailable=false 时 auto 模式走 direct');
  await service.getMetadata('syosetu', 'n1');
  assert.equal(proxyCalls.length, 1, '已走直连抓包');

  realBridge.hello({ version: '1.9.3', addonAvailable: true });
  assert.equal(service.status().effectiveTransport, 'browser', '扩展恢复后 auto 切回 browser');
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
