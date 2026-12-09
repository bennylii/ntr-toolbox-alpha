// daemon/ui.mjs —— 本地控制台（零依赖单页：左侧栏 + 居中对话 + 底部输入，OpenWebUI 观感）
// server.mjs 在 GET /ui 提供本页；页面只调 daemon 的 HTTP 接口。
//
// 下面这组 markdown 函数刻意定义在模板字面量之外：模板内的内嵌脚本会被吃掉未双写的 \s/\n 转义，
// 而这里可以正常写正则；再由 ${MD_SOURCE} 把同一份实现（toString）内联进页面，不维护两份代码，
// 且 daemon-test 可以直接 import 它们做纯函数单测。

// 文本转义（只保留安全实体；所有进 HTML 的原文都要过这里）
export function mdEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// 行内语法：代码 span（先摘出）→ 显式链接 → 裸 URL → 粗体 → 斜体；全部只对已转义文本操作
export function mdInline(text) {
  const stash = [];
  const keep = (html) => '\u0001' + (stash.push(html) - 1) + '\u0001';
  let s = mdEsc(text);
  s = s.replace(/`([^`]+)`/g, (m, code) => keep('<code>' + code + '</code>'));
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, href) => keep('<a href="' + href + '" target="_blank" rel="noopener">' + label + '</a>'));
  s = s.replace(/\[([^\]]+)\]\([^)\s]*\)/g, (m, label) => label);   // 非 http(s) 目标：只留文字，不给链接
  s = s.replace(/(^|[\s(（【])(https?:\/\/[^\s<)】）]+)/g, (m, pre, href) => {
    const tail = /([。，、；：！？）】”"'.。,;:!?)\]]+)$/.exec(href);
    const url = tail ? href.slice(0, href.length - tail[1].length) : href;
    return pre + keep('<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a>') + (tail ? tail[1] : '');
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  return s.replace(/\u0001(\d+)\u0001/g, (m, i) => stash[Number(i)]);
}

// 围栏代码块（语言标签 + 复制按钮；页面里有 [data-copy] 委派监听）
export function mdCodeBlock(lang, code) {
  const label = String(lang || '').replace(/[^\w+#.-]/g, '').slice(0, 20) || 'text';
  return '<div class="code-block"><div class="code-head"><span>' + label + '</span>' +
    '<button class="icon-btn cp" type="button" data-copy>复制</button></div>' +
    '<pre class="code-body">' + mdEsc(code) + '</pre></div>';
}

export function mdCells(line) {
  return String(line).trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

// 极简 markdown → 安全 HTML（块级：围栏/标题/分割线/引用/列表/表格/段落；未闭合围栏按已解析部分渲染）
export function renderMarkdown(src) {
  const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const blank = (s) => s.trim() === '';
  const notPara = (s) => /^\s*(?:```|~~~)/.test(s) || /^\s*#{1,6}\s+/.test(s) || /^\s*>\s?/.test(s)
    || /^\s*[-*+]\s+/.test(s) || /^\s*\d+[.)]\s+/.test(s) || /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(s);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(?:```|~~~)(.*)$/.exec(line);
    if (fence) {
      const lang = String(fence[1] || '').trim().split(/\s+/)[0] || '';
      const buf = [];
      i += 1;
      while (i < lines.length && !/^\s*(?:```|~~~)\s*$/.test(lines[i])) { buf.push(lines[i]); i += 1; }
      if (i < lines.length) i += 1;
      out.push(mdCodeBlock(lang, buf.join('\n')));
      continue;
    }
    if (blank(line)) { i += 1; continue; }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i += 1; continue; }
    const head = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      const lv = Math.min(4, head[1].length);
      out.push('<h' + lv + '>' + mdInline(head[2].trim()) + '</h' + lv + '>');
      i += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i += 1; }
      out.push('<blockquote>' + renderMarkdown(buf.join('\n')) + '</blockquote>');
      continue;
    }
    const ordered = /^\s*\d+[.)]\s+/.test(line);
    if (ordered || /^\s*[-*+]\s+/.test(line)) {
      const re = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
      const items = [];
      while (i < lines.length && re.test(lines[i])) { items.push(lines[i].replace(re, '')); i += 1; }
      const tag = ordered ? 'ol' : 'ul';
      out.push('<' + tag + '>' + items.map((t) => '<li>' + mdInline(t) + '</li>').join('') + '</' + tag + '>');
      continue;
    }
    if (line.indexOf('|') >= 0 && i + 1 < lines.length && lines[i + 1].indexOf('-') >= 0 && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const cells = mdCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].indexOf('|') >= 0 && !blank(lines[i])) { rows.push(mdCells(lines[i])); i += 1; }
      out.push('<table><thead><tr>' + cells.map((c) => '<th>' + mdInline(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => '<td>' + mdInline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>');
      continue;
    }
    const para = [];
    while (i < lines.length && !blank(lines[i]) && !notPara(lines[i])) { para.push(lines[i]); i += 1; }
    if (para.length === 0) { para.push(line); i += 1; }   // 兜底：保证推进
    out.push('<p>' + para.map(mdInline).join('<br>') + '</p>');
  }
  return out.join('');
}

const MD_SOURCE = [mdEsc, mdInline, mdCodeBlock, mdCells, renderMarkdown].map((f) => f.toString()).join('\n');

export const UI_HTML = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NTR Daemon 控制台</title>
<style>
  /* ---- 主题 token：Windows 经典灰 + 扁平直角（浅色体系；经典 Windows 没有深色） ---- */
  :root {
    color-scheme: light;
    --face: #c0c0c0;        /* 面板/按钮面（经典 ButtonFace） */
    --face-hi: #d4d4d4;     /* hover 提亮 */
    --face-lo: #a8a8a8;     /* 按下加深 */
    --window: #ffffff;      /* 字段与内容白底 */
    --text: #000000;
    --muted: #5a5a5a;       /* 次要文字（经典 GrayText 在正文里偏浅，折中取深一档） */
    --faint: #808080;       /* 禁用/最弱 */
    --line: #808080;        /* 边框（ButtonShadow） */
    --title: #000080;       /* 纯 navy（保留备用；高亮已统一走 --hl） */
    --title-a: #0a246a;     /* VB6 / Office97 经典蓝渐变（窗口标题栏 + 侧栏页眉）：上端深蓝 */
    --title-b: #a6caf0;     /* …下端浅蓝 */
    --title-fg: #ffffff;
    --desk: #3a6ea5;        /* 经典蓝（只做装饰性底/缝隙用，不做大面积底色） */
    --hl: #000080;          /* 悬停 / 选中高亮（经典 ActiveTitle 藏青，白字） */
    --hl-soft: #d6e2f5;     /* 浅蓝：浅底高亮（表格行 hover 等） */
    --link: #0000ff;
    --ok: #006400; --bad: #800000; --warn: #7a5c00;
    --info: #ffffe1;        /* 经典提示条 InfoWindow */
    --code: #f0f0f0;
    --radius: 0; --radius-lg: 0; --radius-xl: 0;
    --col: 58rem;
    --topbar-h: 30px;
    --font: Tahoma, "MS Sans Serif", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    --mono: Consolas, "Courier New", monospace;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; font: 12px/1.5 var(--font); background: var(--desk); color: var(--text); }
  .app { display: flex; height: 100vh; overflow: hidden; }
  a { color: var(--link); text-decoration: underline; }
  ::-webkit-scrollbar { width: 16px; height: 16px; }
  ::-webkit-scrollbar-track { background: #dfdfdf; }
  ::-webkit-scrollbar-thumb { background: var(--face); border: 1px solid var(--line); }
  ::-webkit-scrollbar-thumb:hover { background: var(--face-hi); }
  ::-webkit-scrollbar-corner { background: var(--face); }

  /* ---- 侧栏（灰底，跟经典 Windows 一样；只有选中/悬停用青蓝） ---- */
  .side { width: 240px; min-width: 240px; background: var(--face); color: var(--text); border-right: 1px solid var(--line); display: flex; flex-direction: column; }
  .brand { display: flex; align-items: center; gap: 8px; padding: 6px 8px; font-weight: 700; font-size: 12.5px; background: linear-gradient(180deg, var(--title-a) 0%, var(--title-a) 62%, var(--title-b) 100%); color: var(--title-fg); text-shadow: 0 1px 1px rgba(0,0,0,.5); }
  .brand .logo { width: 18px; height: 18px; background: var(--face); color: var(--title-a); display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; border: 1px solid var(--title-fg); flex: 0 0 auto; }
  .side nav { display: flex; flex-direction: column; padding: 4px; }
  .side nav button { all: unset; cursor: pointer; padding: 4px 8px; color: var(--text); font-size: 12.5px; display: flex; align-items: center; gap: 7px; }
  .side nav button:hover, .side nav button.active { background: var(--hl); color: #ffffff; }
  .side nav button:focus-visible { outline: 1px dotted var(--text); outline-offset: -3px; }
  .side nav button .ico { width: 16px; text-align: center; font-family: "Segoe MDL2 Assets"; font-size: 13px; flex: 0 0 auto; }
  .side .divider { height: 0; border-top: 1px solid var(--line); border-bottom: 1px solid #dcdcdc; margin: 6px 4px; }
  .side .side-title { padding: 2px 8px 4px; font-size: 11px; color: var(--muted); }
  #side-sessions { flex: 1; overflow-y: auto; padding: 0 4px 6px; }
  .sess-row { cursor: pointer; display: flex; align-items: center; gap: 4px; padding: 3px 6px; font-size: 12px; color: var(--text); }
  .sess-row:hover, .sess-row.active { background: var(--hl); color: #ffffff; }
  .sess-row .sess-when { color: var(--faint); font-size: 10.5px; flex: 0 0 auto; }
  .sess-row:hover .sess-when, .sess-row.active .sess-when { color: #c8d4f0; }
  .sess-row .sess-dot { width: 6px; height: 6px; background: #0000c8; flex: 0 0 auto; }
  .sess-row:hover .sess-dot, .sess-row.active .sess-dot { background: #9ad0ff; }
  .sess-row .sess-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sess-ops { display: none; gap: 1px; flex: 0 0 auto; }
  .sess-row:hover .sess-ops, .sess-row.active .sess-ops { display: flex; }
  .sess-ops .icon-btn { font-size: 11px; padding: 0 4px; color: var(--muted); }
  .sess-ops .icon-btn:hover { background: var(--face-hi); border-color: var(--line); color: var(--text); }
  .sess-row:hover .sess-ops .icon-btn, .sess-row.active .sess-ops .icon-btn { color: #ffffff; }
  .sess-group { padding: 6px 8px 2px; font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .side-foot { padding: 3px 8px; border-top: 1px solid var(--line); font-size: 11px; color: var(--text); background: var(--face); }

  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  .topbar { display: flex; align-items: center; gap: 12px; height: var(--topbar-h); padding: 0 8px; background: linear-gradient(180deg, var(--title-a) 0%, var(--title-a) 62%, var(--title-b) 100%); color: var(--title-fg); }
  .topbar h1 { font-size: 12.5px; margin: 0; font-weight: 700; text-shadow: 0 1px 1px rgba(0,0,0,.45); }
  .topbar .hdr { margin-left: auto; font-size: 11px; color: #f0f6ff; text-shadow: 0 1px 1px rgba(0,0,0,.45); }
  /* 页面滚动容器；注意限定 .main > —— 助手消息正文也用 class="content"，别串味。
     both-edges：滚动条两侧对称预留，980px 的页面列在有无滚动条时都相对窗口居中（否则右边多 16px 死区、页面左偏 8px） */
  .main > .content { flex: 1; overflow-y: auto; padding: 10px 12px 40px; background: var(--face); scrollbar-gutter: stable both-edges; }
  /* 助手页：内容区让开内边距、滚动条与滚动条占位，交给助手页自己填满 */
  .main > .content.agent-active { padding: 0; overflow: hidden; scrollbar-gutter: auto; }
  .page { max-width: 980px; margin: 0 auto; display: none; }
  .page.active { display: block; }
  /* 页面开头直接挂的说明行：工作区已是灰底，够读，不再加背板 */
  .page > .muted { padding: 0; margin: 0 0 8px; }

  /* ---- 表单与通用控件（1px 描边 + 白底字段；无圆角） ---- */
  .proj-card { border: 1px solid var(--line); background: var(--window); padding: 6px 8px; margin: 6px 0; cursor: pointer; }
  .proj-card:hover { background: #eef2fc; }
  .proj-card.current { border-color: var(--hl); }
  .proj-card.current > div:first-child { background: var(--hl); color: var(--title-fg); margin: -6px -8px 4px; padding: 2px 8px; }
  .proj-actions { margin-top: 6px; display: flex; gap: 4px; flex-wrap: wrap; }
  .proj-detail { margin-top: 6px; border-top: 1px solid var(--line); padding-top: 6px; font-size: 12px; cursor: default; }
  .proj-detail table { font-size: 11.5px; }
  /* ---- GPT 工作区（移植的旧串行队列） ---- */
  .ws-bar { display: inline-block; width: 110px; height: 9px; background: var(--window); border: 1px solid var(--line); vertical-align: middle; margin-right: 4px; }
  .ws-bar > i { display: block; height: 100%; background: var(--hl); }
  .ws-badge { display: inline-block; border: 1px solid var(--line); background: var(--face); padding: 0 4px; margin-right: 4px; font-size: 11px; }
  .ws-badge.bad { color: var(--bad); }
  .ws-badge.ok { color: var(--ok); }
  .ws-current { margin-top: 6px; border: 1px solid var(--line); background: var(--window); padding: 5px 7px; }
  .ws-logs { margin: 4px 0 0; padding: 4px 6px; background: var(--window); border: 1px solid var(--line); max-height: 240px; overflow: auto; font-size: 11px; }
  .ws-actions { display: flex; gap: 3px; flex-wrap: wrap; }
  .ws-task { font-family: var(--mono); font-size: 11px; word-break: break-all; }
  /* 队列区：工具条 + 固定高度表格（行多时不撑爆页面；操作列吸附右侧） */
  .ws-queue-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
  .ws-queue-toolbar .muted { margin-left: auto; }
  .ws-table-wrap { max-height: 460px; overflow: auto; border: 1px solid var(--line); background: var(--window); }
  .ws-table-wrap table { min-width: 760px; }
  .ws-drag { cursor: grab; color: var(--faint); user-select: none; padding-right: 4px; }
  .ws-drag:active { cursor: grabbing; }
  tr.ws-drop { outline: 2px solid var(--hl); outline-offset: -2px; }
  td.ws-act-cell { position: sticky; right: 0; background: var(--window); border-left: 1px solid var(--line); }
  tr:hover > td.ws-act-cell { background: var(--hl-soft); }
  .ws-link { color: var(--link); }
  .ws-link:hover { text-decoration: underline; }
  .ws-job-log { max-height: 280px; overflow: auto; background: var(--window); border: 1px solid var(--line); padding: 4px 6px; font-size: 11px; }
  /* ---- 审校队列（Agent 提案 → 人审 → 应用） ---- */
  .rv-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
  .rv-toolbar .spacer { flex: 1 1 auto; }
  .rv-table-wrap { max-height: 460px; overflow: auto; border: 1px solid var(--line); background: var(--window); }
  .rv-table-wrap table { min-width: 860px; }
  .rv-table-wrap td { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rv-table-wrap tr.rv-current > td { background: var(--hl-soft); }
  .rv-detail { margin-top: 8px; border: 1px solid var(--line); background: var(--window); padding: 8px 10px; }
  .rv-detail h3 { margin: 0 0 6px; font-size: 12.5px; }
  .rv-ctx { border-collapse: collapse; margin-bottom: 8px; }
  .rv-ctx td { padding: 2px 6px; border: 1px solid var(--line); font-size: 11.5px; white-space: pre-wrap; word-break: break-word; }
  .rv-ctx tr.rv-hit td { background: var(--hl-soft); font-weight: 700; }
  .rv-ctx .jp { color: var(--muted); width: 42%; }
  .rv-apply-box { margin-top: 8px; border: 1px solid var(--hl); background: var(--face); padding: 8px 10px; }
  .rv-apply-box .muted { display: block; margin: 4px 0; }
  .rv-warn { color: #8a5a00; }
  .rv-badge-count { margin-left: 4px; }
  .ws-log-line { white-space: pre-wrap; word-break: break-word; line-height: 1.45; }
  .ws-log-line .t { color: var(--muted); margin-right: 4px; }
  .ws-log-line .s { display: inline-block; min-width: 52px; color: var(--navy, #1f3864); font-weight: 700; }
  .ws-log-line.warn { color: #8a5a00; }
  .ws-log-line.error { color: var(--bad); }
  .ws-log-empty { color: var(--muted); }
  /* 端点卡片：标题行 + 字段行（设置页编辑用；工作区页只读卡片用 .pool-card.ro） */
  .pool-card { border: 1px solid var(--line); background: var(--window); padding: 6px 8px; margin: 6px 0; }
  .pool-card.off { background: var(--face); opacity: .72; }
  .pool-card .pool-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 4px; }
  .pool-card .pool-name { font-weight: 700; }
  .pool-card .pool-fields { display: flex; gap: 6px 12px; align-items: center; flex-wrap: wrap; }
  .pool-card .pool-fields input[type=text] { width: 210px; }
  .pool-card .pool-fields input[type=password] { width: 130px; }
  .pool-card .pool-fields label { margin: 2px 0; }
  .pool-card .pool-spacer { flex: 1 1 auto; }
  .pool-badge { border: 1px solid var(--line); background: var(--hl-soft); padding: 0 5px; font-size: 11px; }
  .pool-badge.off { background: var(--face-lo); }
  fieldset { border: 1px solid var(--line); background: var(--face); margin: 0 0 10px; padding: 8px 10px 10px; }
  legend { font-size: 11.5px; padding: 0 4px; background: var(--face); color: var(--text); font-weight: 700; }
  label { display: inline-flex; gap: 5px; align-items: center; margin: 3px 12px 3px 0; }
  input[type=text], input[type=number], input[type=password], textarea, select { background: var(--window); color: var(--text); border: 1px solid var(--line); padding: 2px 4px; font: inherit; }
  input:focus, textarea:focus, select:focus { outline: none; border-color: var(--hl); }
  input[type=number] { width: 84px; }
  textarea { width: 100%; min-height: 72px; }
  .btn { background: var(--face); border: 1px solid var(--line); color: var(--text); padding: 2px 10px; min-height: 22px; cursor: pointer; font: inherit; }
  .btn:hover { background: var(--face-hi); }
  .btn:active { background: var(--face-lo); }
  .btn:focus-visible { outline: 1px dotted var(--text); outline-offset: -3px; }
  .btn.danger { color: var(--bad); }
  .btn.primary { background: var(--hl); border-color: var(--hl); color: var(--title-fg); }
  .btn.primary:hover { background: #007a7a; }
  .btn:disabled { color: var(--faint); cursor: default; background: var(--face); }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: var(--window); }
  th, td { text-align: left; border: 1px solid var(--line); padding: 3px 6px; vertical-align: top; }
  th { background: var(--face); font-weight: 700; }
  tr:hover > td { background: var(--hl-soft); }
  .muted { color: var(--muted); font-size: 11.5px; }
  .ico-mdl { font-family: "Segoe MDL2 Assets"; font-style: normal; }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  code { background: var(--code); padding: 0 3px; font-family: var(--mono); font-size: 11.5px; }
  pre { font-family: var(--mono); }

  /* ---- 助手页（经典会话窗口：白底工作区 + 反色高亮） ---- */
  .agent-page { max-width: none; width: 100%; margin: 0; display: none; flex-direction: column; height: 100%; }
  .agent-page.active { display: flex; }
  .agent-top { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .agent-top .spacer { flex: 1; }
  .agent-title { font-size: 12px; font-weight: 700; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chat-wrap { position: relative; flex: 1; min-height: 0; display: flex; padding: 6px 8px 0; background: var(--face); }
  /* both-edges：聊天区滚动条两侧对称预留，消息列才与窗口外的输入框/进度/审批面板永久对齐
     （否则滚动条一出现，居中的 928px 消息列就左移半个滚动条宽，输入框相对它右凸 8px） */
  .chat { flex: 1; overflow-y: auto; padding: 8px 10px; display: flex; flex-direction: column; gap: 8px; background: var(--window); border: 1px solid var(--line); scrollbar-gutter: stable both-edges; }
  .chat > * { width: 100%; max-width: var(--col); margin-left: auto; margin-right: auto; }
  .msg { display: flex; gap: 6px; }
  .msg.user { justify-content: flex-end; align-items: flex-start; }
  .msg.user .bubble { background: #dbe4f8; border: 1px solid var(--line); padding: 4px 8px; max-width: 78%; word-break: break-word; }
  .msg.assistant { flex-direction: column; gap: 4px; }
  .msg.assistant .content { word-break: break-word; }
  .msg.system { color: var(--muted); font-size: 11.5px; white-space: pre-wrap; }
  .edit-box { display: flex; flex-direction: column; gap: 4px; width: 100%; max-width: 100%; }
  .edit-box textarea { min-height: 52px; }
  .edit-bar { display: flex; gap: 4px; justify-content: flex-end; }
  .sess-op { font-size: 11px; padding: 1px 6px; background: var(--face); }
  .msg-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); min-height: 15px; }
  .msg-actions { display: flex; gap: 2px; opacity: 0; }
  .msg:hover .msg-actions, .msg.assistant:last-child .msg-actions { opacity: 1; }
  .icon-btn { all: unset; cursor: pointer; padding: 0 5px; font-size: 11px; color: var(--muted); border: 1px solid transparent; }
  .icon-btn:hover { color: var(--text); border-color: var(--line); background: var(--face); }
  .cursor { display: inline-block; width: 6px; height: 13px; margin-left: 2px; vertical-align: text-bottom; background: var(--text); animation: nta-blink 1s steps(1, end) infinite; }
  @keyframes nta-blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }

  /* 消息内 markdown（.md 容器） */
  .md > :first-child { margin-top: 0; }
  .md > :last-child { margin-bottom: 0; }
  .md p { margin: 0 0 6px; }
  .md h1, .md h2, .md h3, .md h4 { margin: 10px 0 4px; font-weight: 700; line-height: 1.35; }
  .md h1 { font-size: 16px; } .md h2 { font-size: 14.5px; } .md h3 { font-size: 13.5px; } .md h4 { font-size: 12.5px; }
  .md ul, .md ol { margin: 4px 0; padding-left: 20px; }
  .md li { margin: 1px 0; }
  .md blockquote { margin: 6px 0; padding: 2px 0 2px 8px; border-left: 3px solid var(--face); color: var(--muted); }
  .md hr { border: 0; border-top: 1px solid var(--line); margin: 8px 0; }
  .md table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 6px 0; }
  .md th, .md td { border: 1px solid var(--line); padding: 2px 6px; text-align: left; }
  .md th { background: var(--face); font-weight: 700; }
  .md code { background: var(--code); padding: 0 3px; font-size: 11.5px; font-family: var(--mono); }
  .code-block { border: 1px solid var(--line); margin: 6px 0; background: var(--window); }
  .code-head { display: flex; align-items: center; gap: 6px; padding: 2px 6px; font-size: 11px; background: var(--face); border-bottom: 1px solid var(--line); }
  .code-head .cp { margin-left: auto; }
  .code-body { margin: 0; padding: 6px 8px; overflow: auto; font-size: 11.5px; line-height: 1.45; font-family: var(--mono); white-space: pre; }

  /* 工具调用卡（.tool 为 e2e 契约） */
  .tool { border: 1px solid var(--line); background: var(--window); overflow: hidden; }
  .tool + .tool { margin-top: 3px; }
  .tool summary { cursor: pointer; padding: 2px 6px; font-size: 12px; background: var(--face); list-style: none; display: flex; align-items: center; gap: 6px; }
  .tool[open] summary { border-bottom: 1px solid var(--line); }
  .tool summary::-webkit-details-marker { display: none; }
  .tool summary::before { content: '▸'; font-size: 10px; }
  .tool[open] summary::before { content: '▾'; }
  .tool .t-name { font-weight: 700; }
  .tool .st { font-size: 11px; color: var(--muted); }
  .tool .st.ok { color: var(--ok); } .tool .st.bad { color: var(--bad); } .tool .st.run { color: var(--warn); }
  .tool .tool-body { margin: 0; padding: 6px 8px; font-size: 11.5px; }
  .tool .tool-sec { margin-top: 4px; }
  .tool .tool-sec > b { font-size: 11px; color: var(--muted); font-weight: 700; }
  .tool .tool-pre { margin: 3px 0 0; padding: 5px 6px; background: var(--window); border: 1px solid var(--line); max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 11.5px; }
  .tool .tool-sec .cp { float: right; }

  /* 审批 / 追问（经典提示条配色） */
  .decision { border: 1px solid var(--line); background: var(--info); padding: 6px 8px; margin: 6px auto; max-width: var(--col); }
  .decision .d-title { font-weight: 700; margin-bottom: 2px; font-size: 12.5px; }
  .decision .d-sub { color: var(--muted); font-size: 11.5px; margin-bottom: 4px; }
  .decision pre { max-height: 220px; overflow: auto; background: var(--window); border: 1px solid var(--line); padding: 5px 6px; font-size: 11.5px; white-space: pre-wrap; word-break: break-word; margin: 4px 0; }
  .decision .d-row { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; align-items: center; }
  .decision input[type=text] { flex: 1; min-width: 160px; }
  .decision .raw { border: 1px solid var(--line); background: var(--window); padding: 4px 6px; margin-top: 4px; }
  .decision .raw summary { cursor: pointer; color: var(--muted); font-size: 11px; }
  .decision .raw pre { margin: 4px 0 0; max-height: 200px; }
  .doing { min-height: 15px; font-size: 11.5px; color: var(--warn); padding: 2px 10px; max-width: var(--col); margin: 0 auto; width: 100%; }

  /* 输入区（白底字段 + 灰色发送键） */
  .composer-wrap { position: relative; border-top: 1px solid var(--line); padding: 6px 8px 8px; }
  .composer { max-width: var(--col); margin: 0 auto; display: flex; gap: 6px; align-items: flex-end; background: var(--window); border: 1px solid var(--line); padding: 3px 3px 3px 6px; }
  .composer:focus-within { border-color: var(--hl); }
  .composer textarea { flex: 1; resize: none; border: 0; background: transparent; padding: 3px 0; min-height: 24px; max-height: 200px; overflow-y: auto; }
  .composer textarea:focus { border-color: transparent; }
  .composer .send { all: unset; cursor: pointer; flex: 0 0 auto; width: 26px; height: 24px; background: var(--face); border: 1px solid var(--line); color: var(--text); display: flex; align-items: center; justify-content: center; font-size: 12px; font-family: "Segoe MDL2 Assets"; }
  .composer .send:hover { background: var(--face-hi); }
  .composer .send:disabled { color: var(--faint); cursor: default; background: var(--face); }
  .scroll-bottom { position: absolute; left: 50%; transform: translateX(-50%); bottom: 8px; cursor: pointer; border: 1px solid var(--line); background: var(--face); color: var(--text); padding: 2px 10px; font: inherit; z-index: 6; }
  .scroll-bottom:hover { background: var(--face-hi); }

  /* 空态 */
  .empty-hero { display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; margin-top: 6vh; }
  .empty-hero .eh-logo { width: 32px; height: 32px; background: var(--face); border: 1px solid var(--line); display: flex; align-items: center; justify-content: center; font-size: 16px; font-family: "Segoe MDL2 Assets"; }
  .empty-hero h2 { margin: 0; font-size: 15px; font-weight: 700; }
  .empty-hero p { margin: 0; color: var(--muted); font-size: 12px; }
  .suggest { display: flex; flex-wrap: wrap; gap: 4px; justify-content: center; max-width: 620px; margin-top: 4px; }
  .sug { cursor: pointer; border: 1px solid var(--line); background: var(--face); color: var(--text); padding: 2px 8px; font: inherit; font-size: 11.5px; }
  .sug:hover { background: var(--hl); color: var(--title-fg); }

  /* @技能 / /命令 候选（.mi/.sel 为 e2e 契约） */
  .mention { position: absolute; bottom: 100%; left: 8px; right: 8px; max-width: var(--col); margin: 0 auto 4px; max-height: 240px; overflow: auto; background: var(--window); border: 1px solid var(--line); z-index: 7; }
  .mention .mi { padding: 3px 6px; font-size: 12px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mention .mi.sel, .mention .mi:hover { background: var(--hl); color: var(--title-fg); }
  .syseditor { border: 1px solid var(--line); background: var(--face); padding: 6px 8px; margin: 6px auto 0; max-width: var(--col); }
  .syseditor textarea { min-height: 60px; }
  /* 技能面板（只读）：列技能包 → 展开文件 chips → 看原文 */
  .skillspanel .skill-row { border: 1px solid var(--line); background: var(--window); padding: 4px 7px; margin: 4px 0; cursor: pointer; }
  .skillspanel .skill-row.sel { background: var(--hl); color: var(--title-fg); }
  .skillspanel .skill-row.sel .muted { color: var(--title-fg); opacity: .8; }
  .skillspanel .badge { border: 1px solid var(--line); padding: 0 4px; font-size: 10.5px; margin-left: 6px; }
  .skillspanel .skill-files { display: none; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
  .skillspanel .skill-row.open .skill-files { display: flex; }
  .skillspanel .skill-file { border: 1px solid var(--line); background: var(--face); padding: 1px 6px; font-size: 11.5px; cursor: pointer; }
  .skillspanel .skill-file.sel, .skillspanel .skill-file:hover { background: var(--hl); color: var(--title-fg); }
  .skillspanel pre { max-height: 240px; overflow: auto; background: var(--window); border: 1px solid var(--line); padding: 6px 8px; font-size: 11.5px; white-space: pre-wrap; word-break: break-word; margin: 6px 0 0; }
  #toast { position: fixed; right: 12px; bottom: 12px; background: var(--info); border: 1px solid var(--text); color: var(--text); padding: 4px 10px; opacity: 0; transition: opacity .15s; pointer-events: none; max-width: 60vw; z-index: 9; font-size: 12px; }
  #toast.show { opacity: 1; }
  #toast.bad { color: var(--bad); font-weight: 700; }

  /* ---- 窄窗口自适应（半屏/小窗；超窄时侧栏只留图标） ---- */
  @media (max-width: 900px) {
    .side { width: 190px; min-width: 190px; }
    .main > .content { padding: 8px 8px 30px; }
  }
  @media (max-width: 700px) {
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    .side { width: 54px; min-width: 54px; }
    .brand { justify-content: center; font-size: 0; }
    .brand .logo { font-size: 12px; }
    .side > div[style] { display: none; }
    .side nav button { justify-content: center; padding: 6px 0; font-size: 0; }
    .side nav button .ico { font-size: 14px; width: auto; }
    .side .divider, .side-title, #side-sessions, .side-foot { display: none; }
    .agent-top { padding: 4px 6px; }
    .agent-title { max-width: 100%; }
    .chat-wrap { padding: 4px 6px 0; }
    .chat { padding: 6px; }
    .composer-wrap { padding: 4px 6px 6px; }
    .mention { left: 6px; right: 6px; }
    .syseditor { margin-left: 6px; margin-right: 6px; }
  }
</style>
</head>
<body>
<div class="app">
  <aside class="side">
    <div class="brand"><span class="logo">N</span> NTR Daemon</div>
    <div style="padding:4px 6px 2px">
      <select id="project-select" style="width:100%" title="当前项目：任务/规则/助手/状态默认作用于它；通用 = 全局视角"></select>
    </div>
    <nav id="side-nav">
      <button data-tab="agent" data-title="助手" class="active"><span class="ico" data-icon="0xE8BD"></span>助手</button>
      <button data-tab="jobs" data-title="任务"><span class="ico" data-icon="0xE823"></span>任务</button>
      <button data-tab="review" data-title="审校"><span class="ico" data-icon="0xE70F"></span>审校<span id="review-badge" class="ws-badge" style="display:none"></span></button>
      <button data-tab="workspace" data-title="GPT 工作区"><span class="ico" data-icon="0xE8F4"></span>GPT 工作区</button>
      <button data-tab="settings" data-title="设置"><span class="ico" data-icon="0xE713"></span>设置</button>
      <button data-tab="rules" data-title="规则"><span class="ico" data-icon="0xE71C"></span>规则</button>
      <button data-tab="prompts" data-title="提示词"><span class="ico" data-icon="0xE8A5"></span>提示词</button>
      <button data-tab="books" data-title="项目"><span class="ico" data-icon="0xE8F1"></span>项目</button>
      <button data-tab="status" data-title="状态"><span class="ico" data-icon="0xE9D9"></span>状态</button>
    </nav>
    <div class="divider"></div>
    <div class="side-title">项目 / 会话</div>
    <div id="side-sessions"></div>
    <div class="side-foot" id="side-status"></div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1 id="page-title">助手</h1>
      <div class="hdr" id="hdr"></div>
    </header>
    <div class="content">

  <div class="page agent-page active" id="tab-agent" data-title="助手">
    <div class="agent-top">
      <button class="btn ghost" id="agent-new">＋ 新会话</button>
      <label><input type="checkbox" id="agent-auto"> 自动批准写入</label>
      <span class="agent-title" id="agent-title"></span>
      <button class="icon-btn sess-op" id="agent-rename" title="重命名当前会话">重命名</button>
      <button class="icon-btn sess-op" id="agent-delete" title="删除当前会话">删除</button>
      <span class="spacer"></span>
      <span class="muted" id="agent-status"></span>
      <button class="btn ghost" id="agent-skills-btn" title="技能目录（内置只读；用户技能可编辑，agent 沙箱可生成）">技能</button>
      <button class="btn ghost" id="agent-sys">系统指令</button>
      <button class="btn danger" id="agent-stop" disabled>停止</button>
    </div>
    <div class="chat-wrap">
      <div id="agent-log" class="chat"></div>
      <button class="scroll-bottom" id="agent-bottom" style="display: none">↓ 回到底部</button>
    </div>
    <div id="agent-decision" class="decision" style="display: none"></div>
    <div id="agent-doing" class="doing"></div>
    <div class="composer-wrap">
      <div id="agent-mention" class="mention" style="display: none"></div>
      <div class="composer">
        <textarea id="agent-input" rows="1" placeholder="给助手发消息（Enter 发送，Shift+Enter 换行）"></textarea>
        <button class="send" id="agent-send" data-icon="0xE724" title="发送（Enter）"></button>
      </div>
    </div>
    <div id="agent-syseditor" class="syseditor" style="display: none">
      <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 6px">
        <b>会话系统指令</b>
        <span class="muted">每轮以「用户系统指令」注入（在技能目录之后）</span>
      </div>
      <textarea id="agent-sys-text" placeholder="例如：回答要短；这本书的人名统一用旧版译名；先给结论再给证据……"></textarea>
      <div style="display: flex; gap: 8px; margin-top: 6px">
        <button class="btn" id="agent-sys-save">保存</button>
        <button class="btn ghost" id="agent-sys-close">取消</button>
      </div>
    </div>
    <div id="agent-skillspanel" class="syseditor skillspanel" style="display: none">
      <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 4px">
        <b>技能</b>
        <span class="muted">内置只读；用户技能（daemon/skills-user）可编辑，agent 沙箱也可在此生成；「隐藏」不进 agent 目录但仍可读取</span>
        <span class="spacer"></span>
        <button class="btn ghost" id="agent-skill-new">＋ 新建</button>
        <button class="btn ghost" id="agent-skills-close">关闭</button>
      </div>
      <div id="agent-skill-create" style="display: none; border: 1px solid var(--line); background: var(--window); padding: 5px 7px; margin: 4px 0">
        <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap">
          <input type="text" id="agent-skill-new-name" placeholder="技能名（小写字母/数字/中划线，如 my-skill）" style="flex: 1; min-width: 200px">
          <input type="text" id="agent-skill-new-desc" placeholder="一句话描述（什么时候用）" style="flex: 2; min-width: 240px">
          <button class="btn" id="agent-skill-create-save">创建</button>
          <button class="btn ghost" id="agent-skill-create-cancel">取消</button>
        </div>
      </div>
      <div id="agent-skills-list"></div>
      <div id="agent-skill-viewbox" style="display: none">
        <div id="agent-skill-view-head" style="display: flex; align-items: center; gap: 6px; margin-top: 6px; flex-wrap: wrap"></div>
        <pre id="agent-skill-view"></pre>
        <div id="agent-skill-editor" style="display: none">
          <textarea id="agent-skill-edit-text" style="width: 100%; min-height: 180px"></textarea>
          <div style="display: flex; gap: 8px; margin-top: 4px">
            <button class="btn" id="agent-skill-edit-save">保存</button>
            <button class="btn ghost" id="agent-skill-edit-cancel">取消</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div class="page" id="tab-jobs" data-title="任务">
    <fieldset><legend>派发任务</legend>
      <label>书 <select id="job-book"></select></label>
      <label>任务 <select id="job-kind"><option value="translate">翻译 translate</option><option value="glossary">术语管线 glossary</option><option value="check">质检 check</option></select></label>
      <label>档位 <select id="job-level"><option value="expire">expire</option><option value="normal">normal</option><option value="all">all</option></select></label>
      <label>限章数 <input type="number" id="job-max" value="0" min="0"></label>
      <label><input type="checkbox" id="job-propose"> 质检出提案</label>
      <button class="btn" id="job-run">加入队列</button>
      <div class="muted">队列串行执行；进度在下方与「状态」页可见。</div>
    </fieldset>
    <fieldset><legend>运行队列（最近 20）</legend><div id="queue"></div></fieldset>
    <fieldset><legend>最近 run（SQLite）</legend><div id="runs"></div></fieldset>
  </div>

  <div class="page" id="tab-workspace" data-title="GPT 工作区">
    <div class="muted" style="margin:0 0 8px">任务来自站点 <code>workspace-gpt</code> 快照，也可以在下方新建 daemon 原生任务，或从 n.novelia.cc 的 NTR ToolBox「排队GPT v2 / 加入 Daemon 队列」直投本机 daemon。原生任务只进 daemon 队列，不写站点。两个端点各跑一个任务（最多 2 个同时运行）；任务内章/段严格串行；同一本书不会同时被两个端点执行；暂停只停当前端点，未到上传点的章不会上传。</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <fieldset id="ws-lane-a" style="flex:1;min-width:340px">
        <legend>端点 1 · 主端点</legend>
        <label>端点 <select id="ws-worker" aria-label="端点 1 端点"></select></label>
        <div class="muted" id="ws-worker-info" style="margin:4px 0 6px"></div>
        <div class="ws-actions">
          <button class="btn primary" id="ws-start-a">开始端点 1</button>
          <button class="btn" id="ws-pause-a">暂停端点 1</button>
          <button class="btn" id="ws-stop-after-a" title="当前任务跑完后不再领取下一个，自动停下（不中断当前任务）">跑完即停</button>
          <span class="muted" id="ws-lane-a-state">空闲</span>
        </div>
        <div id="ws-current-a"></div>
      </fieldset>
      <fieldset id="ws-lane-b" style="flex:1;min-width:340px">
        <legend>端点 2 · 并行任务</legend>
        <label>端点 <select id="ws-worker2" aria-label="端点 2 端点"></select></label>
        <div class="muted" id="ws-worker2-info" style="margin:4px 0 6px"></div>
        <div class="ws-actions">
          <button class="btn primary" id="ws-start-b">开始端点 2</button>
          <button class="btn" id="ws-pause-b">暂停端点 2</button>
          <button class="btn" id="ws-stop-after-b" title="当前任务跑完后不再领取下一个，自动停下（不中断当前任务）">跑完即停</button>
          <span class="muted" id="ws-lane-b-state">未配置端点</span>
        </div>
        <div id="ws-current-b"></div>
      </fieldset>
    </div>
    <fieldset><legend>共享操作</legend>
      <div class="ws-actions">
        <button class="btn ghost" id="ws-retry-all" title="Ctrl/Cmd + 点击 = 置顶重试">重试未完成</button>
        <button class="btn ghost" id="ws-clear-done">清空已完成</button>
        <button class="btn" id="ws-sync">手动同步工作区</button>
        <button class="btn ghost" id="ws-fetch-new" title="请求站点页面推送一次；到达后只补抓队列里没有的任务/记录，已有行与顺序一概不动（测试车道页面应答无效，重试即可）">从站点抓取新任务</button>
        <button class="btn ghost" id="ws-sync-done" title="请求站点页面推送一次；到达后双向对齐完成状态：拉回站点已完成（pending/失败→已完成）+ 重发已完成行的完成写回；不打墓碑、不重排">同步已完成·双向</button>
        <button class="btn ghost" id="ws-reimport">按最近快照重新导入</button>
        <button class="btn ghost" id="ws-revive-tombstones" title="把「站点任务已删除（同步墓碑）」的行恢复为待处理；保留章节进度，不自动开跑">恢复墓碑任务</button>
        <button class="btn ghost" id="ws-pool-manage">端点池（设置）→</button>
        <a href="#" id="ws-auth-link">账号续期：—</a>
      </div>
      <div class="muted" id="ws-run-state" style="margin-top:4px"></div>
      <div class="muted" id="ws-ops-info" style="margin-top:2px"></div>
      <div class="muted" id="ws-crawler-info" style="margin-top:2px"></div>
    </fieldset>
    <fieldset><legend>分段与关联上下文（旧 Sakura 工作区方式）</legend>
      <label>分段字符数 segLength <input type="number" id="ws-seglen" min="100" max="50000"></label>
      <label>每段最多行数 <input type="number" id="ws-seglines" min="1" max="200"></label>
      <label>前文对照最多段数 <input type="number" id="ws-prevcount" min="0" max="20"></label>
      <label>后文参考段数 <input type="number" id="ws-nextcount" min="0" max="20"></label>
      <label>前文预算 prevSegLength <input type="number" id="ws-prevlen" min="0" max="100000"></label>
      <label><input type="checkbox" id="ws-autoimport"> 自动导入站点未完成任务（不会自动开跑）</label>
      <button class="btn" id="ws-config-save">保存</button>
      <div class="muted" style="margin-top:4px">默认 1500 字 / 20 行，最后一段按剩余行截断；普通「任务」页翻译仍是 1500 字 / 30 行。前文以「原文 + 译文」成对提交，最多 2 段（0 = 不限段数）、单段预算 3000（0 = 关闭）；后文参考下 1 段原文（0 = 关闭）；每章重置。</div>
    </fieldset>
    <fieldset><legend>任务日志</legend><div id="ws-job-log" class="ws-job-log"></div></fieldset>
    <fieldset><legend>新建 daemon 原生任务（不写站点）</legend>
      <label>任务串（每行一个；可写 <code>task | 说明</code>）<textarea id="ws-add-tasks" rows="3" placeholder="web/syosetu/n123?level=all&amp;startIndex=0&amp;endIndex=65536&#10;wenku/123/v1 | 第一卷"></textarea></label>
      <label>通用说明（可选） <input type="text" id="ws-add-desc" size="30"></label>
      <label><input type="checkbox" id="ws-add-top"> 置顶</label>
      <button class="btn" id="ws-add-submit">加入队列</button>
      <span class="muted" id="ws-add-info"></span>
      <div class="muted" style="margin-top:4px">原生任务只进 daemon 队列，不写 <code>workspace-gpt</code>；不会自动开跑。local/personal 任务不可执行。</div>
    </fieldset>
    <fieldset><legend>daemon 工作区队列（共享 FIFO · 最多 2 个运行）</legend>
      <div class="ws-queue-toolbar">
        <label>筛选 <select id="ws-queue-filter" aria-label="队列筛选">
          <option value="active">待处理 + 运行 + 失败</option>
          <option value="all">全部</option>
          <option value="pending">待处理 + 运行</option>
          <option value="failed">失败</option>
          <option value="done">已完成</option>
          <option value="ignored">不可执行</option>
          <option value="daemon">仅 Daemon 原生</option>
        </select></label>
        <button class="btn ghost" id="ws-clear-queue" title="删除待处理/失败/不可执行的任务（运行中不动）">清空队列</button>
        <button class="btn ghost" id="ws-clear-records" title="删除已完成的记录">清空完成记录</button>
        <span class="muted" id="ws-queue-info"></span>
      </div>
      <div class="ws-table-wrap"><div id="ws-queue"></div></div>
    </fieldset>
    <fieldset><legend>运行锁（同书互斥）</legend>
      <div class="muted" id="ws-locks-info"></div>
      <div id="ws-locks" style="margin-top:4px"></div>
      <div style="margin-top:6px"><button class="btn ghost" id="ws-clear-dead-locks" title="只清理 PID 已退出的锁与无 PID 且超过 TTL 的锁">清理死锁/过期锁</button></div>
      <div class="muted" style="margin-top:4px">锁由 translate/glossary/check 共用；活进程的锁需要「强制清理」才会删除。</div>
    </fieldset>
    <fieldset id="ws-mirror-fold">
      <legend>站点快照（workspace-gpt）</legend>
      <details id="ws-mirror-details">
        <summary class="muted" style="cursor:pointer">展开查看最近一次站点推送的原始快照（只读；可能与上方执行队列暂时不一致）<span id="ws-mirror-age"></span></summary>
        <div class="muted" id="ws-mirror-info" style="margin-top:6px"></div>
        <div id="ws-mirror"></div>
      </details>
    </fieldset>
  </div>

  <div class="page" id="tab-settings" data-title="设置">
    <div class="muted" style="margin:0 0 10px">以下均为全局设置，作用于所有项目（规则可按项目覆盖，见「规则」页）。</div>
    <fieldset><legend>连接（端口 / 跨域白名单 / 上次同步）</legend>
      <label>默认端口（重启生效） <input type="number" id="conn-port" min="1" max="65535"></label>
      <button class="btn ghost" id="conn-save">保存连接设置</button>
      <div style="margin-top:8px"><label>跨域白名单附加条目（每行一个 hostname 或 origin；内置默认 n.novelia.cc / 127.0.0.1 / localhost 不可移除）</label></div>
      <textarea id="conn-origins" style="min-height:56px" placeholder="例：novelia.cc 或 https://mirror.example.com"></textarea>
      <div class="muted" id="conn-info" style="margin-top:6px"></div>
    </fieldset>
    <fieldset><legend>端点池（每行一个端点 / 模型 / Key；保存后立即生效）</legend>
      <div id="pool-bulk" style="border:1px dashed var(--line);padding:8px;border-radius:4px;margin-bottom:8px">
        <div class="muted" style="margin-bottom:6px">批量添加：模型 × Key 笛卡尔积，每个组合生成一个端点（接口格式在下面逐个改）。</div>
        <label>接口格式 <select id="bulk-profile" aria-label="批量添加接口格式"></select></label>
        <label>API端点 <input type="text" id="bulk-endpoint" size="34" placeholder="按接口格式自动填默认端点"></label>
        <div style="display:flex;gap:8px;margin-top:6px">
          <label style="flex:1 1 0">模型（每行一个）<textarea id="bulk-models" rows="2" placeholder="deepseek-chat&#10;gpt-5"></textarea></label>
          <label style="flex:1 1 0">Key（每行一个）<textarea id="bulk-keys" rows="2" placeholder="sk-xxxx&#10;sk-yyyy"></textarea></label>
        </div>
        <div style="margin-top:6px"><button class="btn ghost" id="pool-bulk-add">生成端点</button> <span class="muted" id="bulk-hint"></span></div>
      </div>
      <div id="pool-list"></div>
      <div class="muted" id="pool-empty">还没有端点。用上面的「生成端点」批量添加，或点「＋ 空端点」手工填一个。</div>
      <div><button class="btn ghost" id="pool-add">＋ 空端点</button> <button class="btn" id="pool-save">保存端点池</button> <button class="btn ghost" id="pool-import-workers">从站点导入翻译器</button> <span class="muted" id="pool-import-hint"></span></div>
      <div class="muted">key 留空 = 保持原值（只回显掩码，明文不出本机）。端点池只负责保存配置；在下面的「翻译设置」「Agent 设置」里各选一个端点使用。停用 = 不进入下拉与调度池。站点页面的自动同步只刷新凭据，<b>不会再把站点侧翻译器清单推回来</b>（否则这里改过的端点/模型会被整表覆盖）；需要从站点导入翻译器时，点站点面板的「Daemon 连接」，或这里的「从站点导入翻译器」——两者都会整表覆盖端点/模型/key/接口格式（停用状态与三处选择按 id 沿用）。</div>
    </fieldset>
    <fieldset><legend>翻译设置（端点 / 调度与限流）</legend>
      <label>翻译端点 <select id="llm-worker" aria-label="翻译端点"></select></label>
      <label>并发上限 maxInFlight <input type="number" id="llm-max" min="0"></label>
      <label>RPM <input type="number" id="llm-rpm" min="0"></label>
      <label>传输重试 <input type="number" id="llm-retries" min="0"></label>
      <label>提示词上限(字符) <input type="number" id="llm-prompt" min="1000"></label>
      <label><input type="checkbox" id="llm-strict"> 超限直接失败（strictPrompt）</label>
      <div><button class="btn" id="settings-save">保存</button></div>
      <div class="muted">翻译端点用于普通翻译任务与工作区默认值；单线程 Gemini：maxInFlight=1；填 0 = 自动伸缩（起步 4，连续成功逐步 +1，429/503 减半，上限 16）。</div>
    </fieldset>
    <fieldset><legend>翻译上下文（相邻段参考；保存后下一轮翻译生效）</legend>
      <label>参考上文行数 <input type="number" id="tx-ctx-before" min="0" max="20"></label>
      <label>参考下文行数 <input type="number" id="tx-ctx-after" min="0" max="20"></label>
      <div><button class="btn" id="tx-ctx-save">保存</button></div>
      <div class="muted" id="tx-ctx-info">填 0 = 关闭（与旧行为逐字一致）。上文照 LinguaGacha 的「句末标点门槛」语义：从上一段末尾往前收以句末标点结尾的连续行，遇到不达标的行就停——所以有时一行都不带；下文是对称设计（LG 没有）。上下文行本身不会被翻译，只作语境提示。</div>
    </fieldset>
    <fieldset><legend>Agent 设置（端点 / 调度与限流）</legend>
      <label>Agent 端点 <select id="ag-worker" aria-label="Agent 端点"></select></label>
      <label>并发上限 maxInFlight <input type="number" id="ag-max" min="0"></label>
      <label>RPM <input type="number" id="ag-rpm" min="0"></label>
      <label>传输重试 <input type="number" id="ag-retries" min="0"></label>
      <label>提示词上限(字符) <input type="number" id="ag-prompt" min="1000"></label>
      <label><input type="checkbox" id="ag-strict"> 超限直接失败（strictPrompt）</label>
      <div><button class="btn" id="ag-llm-save">保存</button></div>
      <div class="muted">Agent 端点同时用于助手会话与术语管线；调度额度与翻译设置独立。填 0 = 自动伸缩（起步 4，429/503 减半，上限 16）。</div>
    </fieldset>
    <fieldset><legend>助手参数（审批 / 步数 / 上下文预算）</legend>
      <label><input type="checkbox" id="ag-auto-mode"> 自动批准写入（auto；默认 manual 逐次审批）</label>
      <label><input type="checkbox" id="ag-ask-default"> 追问超时默认选第一项（关闭 = 超时取消该次追问）</label>
      <label>单轮步数上限 maxSteps <input type="number" id="ag-steps" min="1"></label>
      <label>工具结果截断(字符) <input type="number" id="ag-toolmax" min="500"></label>
      <label>上下文上限 <input type="number" id="ag-ctx" min="1024"></label>
      <label>压缩阈值 <input type="number" id="ag-compact" min="1024"></label>
      <label>保留最近消息 <input type="number" id="ag-keep" min="2"></label>
      <div><button class="btn" id="agent-budget-save">保存助手参数</button></div>
      <div class="muted">超压缩阈值时旧对话摘要化；审批模式也可在「助手」页顶部切换。追问超时（默认 300 秒）到点后按默认项继续，无人值守也能自推进。</div>
    </fieldset>
    <fieldset><legend>站点与凭据</legend>
      <div id="auth-block" style="border:1px solid var(--line);background:var(--window);padding:8px;margin-bottom:10px">
        <div><b>自动续期（用户名密码 → auth.novelia.cc）</b> <span class="muted" id="auth-state-badge"></span></div>
        <label>用户名 <input type="text" id="auth-username" size="24" autocomplete="username"></label>
        <label>密码 <input type="password" id="auth-password" size="24" autocomplete="current-password" placeholder="留空 = 不修改"></label>
        <label><input type="checkbox" id="auth-auto"> 自动续期（每 15 分钟检查，到期前 20 分钟刷新）</label>
        <div style="margin-top:4px">
          <button class="btn" id="auth-login">保存并登录</button>
          <button class="btn ghost" id="auth-refresh">立即刷新</button>
          <button class="btn ghost" id="auth-clear">清除凭据</button>
        </div>
        <div class="muted" id="auth-info" style="margin-top:4px"></div>
        <div class="muted">密码与 refresh cookie 用本机 AES-256-GCM 加密保存（daemon/.auth-key）；页面只显示状态，不回显任何密钥。access token 仍是 2 小时短命 JWT，过期时站点 401 会自动刷新并重试一次。</div>
      </div>
      <label>origin <input type="text" id="set-origin" size="40"></label>
      <button class="btn ghost" id="origin-save">保存 origin</button>
      <div style="margin-top:6px">
        <button class="btn" id="token-sync">从站点同步</button>
        <span class="muted" id="token-sync-hint">从站点页面（油猴）取当前 token（只刷新凭据，不改端点池）；需站点页面开着且已登录</span>
      </div>
      <div style="margin-top:6px">
        <label>token <input type="password" id="set-token" size="40" placeholder="或手工粘贴站点 token（只写不回显）"></label>
        <button class="btn ghost" id="token-save">保存 token</button>
        <span class="muted" id="cred"></span>
      </div>
      <div style="margin-top:6px">
        <label>站点请求重试 <input type="number" id="site-retries" min="0" max="8" size="3" style="width:56px"></label>
        <button class="btn ghost" id="site-retries-save">保存</button>
        <div class="muted" id="site-retries-info" style="margin-top:4px"></div>
      </div>
      <div style="margin-top:10px;border-top:1px dashed var(--line);padding-top:8px">
        <div><b>浏览器爬虫（工作区 useBrowserCrawler）</b></div>
        <label>crawler 模块 <input type="text" id="crawler-path" size="52" placeholder="留空 = 自动探测 auto-novel/packages/crawler/dist/index.js"></label>
        <label>传输 <select id="crawler-transport">
          <option value="auto">auto（有 Addon 走浏览器）</option>
          <option value="direct">direct（Node 直连/代理）</option>
          <option value="browser">browser（必须 Addon）</option>
        </select></label>
        <div style="margin-top:4px">
          <button class="btn" id="crawler-save">保存并加载</button>
          <button class="btn ghost" id="crawler-reload">重新加载</button>
        </div>
        <div class="muted" id="crawler-info" style="margin-top:4px"></div>
        <div class="muted">解析器来自本机 auto-novel 的 crawler 包（GPL，不入本库、不打包），只做动态 import；加载不到时工作区回退到站点服务端同步（chapter-task?sync=true）。Addon 通道需要打开 n.novelia.cc 标签页。</div>
      </div>
    </fieldset>
    <fieldset><legend>网络代理（出网 · 站点与模型接口统一走代理；保存后立即生效）</legend>
      <label><input type="checkbox" id="proxy-enable"> 启用代理</label>
      <label>代理地址 <input type="text" id="proxy-url" size="40" placeholder="http://127.0.0.1:6789"></label>
      <label>直连列表 <input type="text" id="proxy-noproxy" size="44" placeholder="127.0.0.1,localhost,::1"></label>
      <label><input type="checkbox" id="proxy-curlfallback" checked> undici 传输失败时回落 curl 子进程重发（默认开）</label>
      <div><button class="btn" id="proxy-save">保存代理设置</button> <button class="btn ghost" id="proxy-test">测试（对比直连 / 代理）</button></div>
      <div class="muted" style="margin-top:6px">站点被墙时填本机代理（只支持 http/https，不支持 SOCKS5）；直连列表内的主机不经代理（默认含回环，本机 mock / 测试不受影响）。工作区脚本出网同样走此代理。curl 兜底：实测 Node/undici 经代理访问个别站点会被稳定 ECONNRESET（curl 同代理可用），开启后传输层失败自动用 curl 重发一次（日志打「回落 curl 传输」）。</div>
      <div class="muted" id="proxy-info" style="margin-top:6px"></div>
    </fieldset>
  </div>

  <div class="page" id="tab-rules" data-title="规则">
    <fieldset><legend>内置保护预设（text_preserve · 对齐 LG 预设库；base 恒用，其余按需叠加）</legend>
      <label>预设层 <select id="preset-select"><option value="base">base</option></select></label>
      <button class="btn ghost" id="preset-save">保存预设</button>
      <div class="muted" id="preset-hint" style="margin-top:4px"></div>
    </fieldset>
    <fieldset><legend>预处理/后处理规则（priority 升序执行）</legend>
      <div>
        <label>kind <select id="rule-kind"><option value="post_replacement">post_replacement</option><option value="pre_replacement">pre_replacement</option><option value="text_preserve">text_preserve</option></select></label>
        <label>pattern <input type="text" id="rule-pattern" size="28"></label>
        <label>replacement <input type="text" id="rule-replacement" size="20"></label>
        <label><input type="checkbox" id="rule-regex"> 正则</label>
        <label><input type="checkbox" id="rule-cs"> 大小写敏感</label>
        <label>priority <input type="number" id="rule-priority" value="100" min="0"></label>
        <label>作用域 <select id="rule-scope"><option value="project">当前项目</option><option value="global">全局（所有项目）</option></select></label>
        <button class="btn" id="rule-add">添加</button>
      </div>
      <div id="rules-table" style="margin-top:10px"></div>
    </fieldset>
  </div>

  <div class="page" id="tab-prompts" data-title="提示词">
    <fieldset><legend>提示词模板（全局 · 所有项目共用；base 必须含 {format_rules}；空槽=默认）</legend>
      <div id="prompt-fields"></div>
      <button class="btn" id="prompt-save">保存全局模板</button>
      <button class="btn ghost" id="prompt-clear">清除覆盖（回退默认）</button>
      <div class="muted" id="prompt-hint"></div>
    </fieldset>
  </div>

  <div class="page" id="tab-books" data-title="项目">
    <fieldset><legend>登记新项目（书 URL）</legend>
      <label>URL <input type="text" id="book-url" size="52" placeholder="https://n.novelia.cc/novel/syosetu/nXXXXxx"></label>
      <button class="btn" id="book-add">登记</button>
    </fieldset>
    <fieldset><legend>项目列表（点卡片展开详情）</legend><div id="books-table"></div></fieldset>
  </div>

  <div class="page" id="tab-review" data-title="审校">
    <div class="muted" style="margin-bottom:8px">助手的修句提案先进这里（本地队列，不写站点）：核对上下文、可改新译、驳回或恢复；站点译文只在点「应用」后才写入。原文变化或旧译被改过的提案会标为失效，需重新提案。</div>
    <fieldset><legend>筛选与操作</legend>
      <div class="rv-toolbar">
        <label>书 <select id="rv-book"><option value="">全部</option></select></label>
        <label>状态 <select id="rv-state">
          <option value="pending">待审</option><option value="applied">已应用</option>
          <option value="rejected">已驳回</option><option value="stale">失效</option>
          <option value="failed">失败</option><option value="superseded">被取代</option>
          <option value="all">全部</option></select></label>
        <label>来源 <select id="rv-source"><option value="">全部</option><option value="agent">agent</option><option value="check">check</option><option value="manual">manual</option></select></label>
        <label>关键词 <input type="text" id="rv-q" size="18" placeholder="旧译/新译/章节 id"></label>
        <span class="spacer"></span>
        <label><input type="checkbox" id="rv-select-all"> 全选</label>
        <button class="btn" id="rv-reject">驳回选中</button>
        <button class="btn" id="rv-reopen">重新待审</button>
        <button class="btn primary" id="rv-apply">应用选中（0）</button>
        <button class="btn" id="rv-refresh">刷新</button>
      </div>
      <div class="muted" id="rv-info">—</div>
    </fieldset>
    <fieldset><legend>提案列表</legend>
      <div class="rv-table-wrap" id="rv-table-wrap"><table id="rv-table"><thead><tr>
        <th></th><th>书</th><th>章节</th><th>行</th><th>旧译</th><th>新译</th><th>来源</th><th>状态</th><th>时间</th>
      </tr></thead><tbody id="rv-tbody"></tbody></table></div>
      <div class="muted" id="rv-more" style="display:none;margin-top:4px"></div>
    </fieldset>
    <div id="rv-detail"></div>
  </div>

  <div class="page" id="tab-status" data-title="状态">
    <fieldset><legend>概览</legend><div id="status-box"></div></fieldset>
  </div>

    </div>
  </div>
</div>
<div id="toast"></div>
<script>
${MD_SOURCE}
const $ = (id) => document.getElementById(id);
const api = async (path, options) => {
  const res = await fetch(path, options);
  let data = null;
  try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
  if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
};
const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
// 二进制直传（.lg 工程库几十 MB）：base64 要先把整个文件读进内存再膨胀 4/3，浏览器里不划算。
// 走 ?raw=1 + application/octet-stream，服务端流式落盘。
const rawUpload = async (file) => {
  const res = await fetch('/lg/upload?raw=1&filename=' + encodeURIComponent(file.name), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
  if (!res.ok || data.ok === false) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
};
const toast = (msg, bad) => {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('bad', !!bad);   // 提示条样式走 CSS（经典 InfoWindow 配色）
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2200);
};
// Segoe MDL2 Assets 字形：一律用 String.fromCodePoint 生成，避免在模板字面量里写反斜杠转义
const mdlCp = (code) => String.fromCodePoint(typeof code === 'string' && code.indexOf('0x') === 0 ? parseInt(code, 16) : code);
const mdlIcon = (code, cls) => {
  const span = document.createElement('span');
  span.className = 'ico-mdl' + (cls ? ' ' + cls : '');
  span.textContent = mdlCp(code);
  return span;
};
const paintIcons = (root) => {
  (root || document).querySelectorAll('[data-icon]').forEach((el) => {
    if (!el.textContent) el.textContent = mdlCp(el.dataset.icon);
  });
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

document.querySelectorAll('#side-nav button').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('#side-nav button').forEach((b) => b.classList.toggle('active', b === btn));
  document.querySelectorAll('.page').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + btn.dataset.tab));
  $('page-title').textContent = btn.dataset.title || btn.textContent.trim();
  setContentMode(btn.dataset.tab);
  if (btn.dataset.tab === 'workspace') { wsStartPolling(); return; }
  wsStopPolling();
  if (btn.dataset.tab === 'agent') { agentInit(); return; }
  if (btn.dataset.tab === 'settings') { if (!POOL_DIRTY) loadSettings(); refresh(); return; }
  if (btn.dataset.tab === 'review') { refresh(); rvRefresh(true); return; }
  refresh();
}));
// 助手页要精确填满内容区（自己管滚动），靠这个类把内容区的内边距与滚动条让开；
// 否则 100vh 硬算的高度会多出内边距那 50px → 冒竖直滚动条、右侧留白不对称、输入区被推到视口外
function setContentMode(tab) {
  const box = document.querySelector('.main > .content');
  if (box) box.classList.toggle('agent-active', tab === 'agent');
}

let STATE = { books: [], runs: [], queue: [] };
let LAST_SYNC_AT = 0;   // 最近一次凭据同步时间（「从站点同步」按钮的判据）
let PROJECT = localStorage.getItem('ntr-daemon-project') || '';
function renderProjectSelect() {
  const sel = $('project-select');
  if (!sel) return;
  if (PROJECT && !(STATE.books || []).some((b) => b.key === PROJECT)) { PROJECT = ''; localStorage.removeItem('ntr-daemon-project'); }
  sel.innerHTML = '<option value="">通用（全局视角）</option>' + (STATE.books || []).map((b) =>
    '<option value="' + esc(b.key) + '"' + (b.key === PROJECT ? ' selected' : '') + '>' + esc(String(b.title || b.key).slice(0, 30)) + '</option>').join('');
  const scope = $('rule-scope');
  if (scope) scope.value = PROJECT ? 'project' : 'global';
}
$('project-select').addEventListener('change', function () {
  PROJECT = this.value || '';
  if (PROJECT) localStorage.setItem('ntr-daemon-project', PROJECT); else localStorage.removeItem('ntr-daemon-project');
  refresh(); loadRules(); loadPrompts();
});
async function refresh() {
  try {
    const status = await api('/status');
    STATE.books = status.books || [];
    STATE.runs = status.runs || [];
    const q = status.queue || [];
    STATE.queue = q;
    renderProjectSelect();
    const hdrParts = [];
    hdrParts.push('v' + (status.version || '?'));
    if (PROJECT) hdrParts.push('项目 ' + String(((STATE.books || []).find((b) => b.key === PROJECT) || {}).title || PROJECT).slice(0, 18));
    hdrParts.push('队列 ' + q.filter((x) => x.state === 'running' || x.state === 'queued').length);
    hdrParts.push('在途 ' + ((status.llm && status.llm.inFlightNow) || 0) + '/' + ((status.llm && status.llm.maxInFlight) || '?'));
    hdrParts.push('端点 ' + ((status.llm && status.llm.workers) || 0));
    hdrParts.push('用量 ' + ((status.usage && status.usage.requests) || 0) + ' req / ' + ((status.usage && (status.usage.promptTokens + status.usage.completionTokens)) || 0) + ' tok');
    $('hdr').textContent = hdrParts.join(' · ');
    $('side-status').textContent = '队列 ' + q.filter((x) => x.state !== 'done' && x.state !== 'failed').length +
      ' · 在途 ' + ((status.llm && status.llm.inFlightNow) || 0) +
      ' · RSS ' + ((status.metrics || []).length ? (status.metrics[status.metrics.length - 1].rss || 0).toFixed(0) + 'MB' : '—');
    renderJobs(status);
    renderStatus(status);
    renderBooks();
  } catch (e) { $('hdr').textContent = 'daemon 不可达：' + e.message; }
}
function renderJobs(status) {
  $('job-book').innerHTML = STATE.books.map((b) => '<option value="' + esc(b.key) + '">' + esc(b.key) + '</option>').join('');
  if (PROJECT && STATE.books.some((b) => b.key === PROJECT)) $('job-book').value = PROJECT;
  // 进度摘要列：lg-import/lg-readback 的 progress.message（401 → need-auth 也在这里可见）
  const prog = (x) => {
    const p = x.progress;
    if (!p || !p.message) return '';
    const bad = p.phase === 'need-auth' || p.phase === 'error';
    return ' · <span class="' + (bad ? 'bad' : 'muted') + '">' + esc(String(p.message).slice(0, 120)) + '</span>';
  };
  $('queue').innerHTML = (status.queue || []).slice().reverse().map((x) =>
    '<div>' + esc(x.job) + ' · ' + esc(x.bookKey) + ' · <b>' + esc(x.state) + '</b>' +
    prog(x) +
    (x.stats ? ' · ' + esc(JSON.stringify(x.stats).slice(0, 160)) : '') +
    (x.error ? ' · <span class="bad">' + esc(x.error) + '</span>' : '') + '</div>').join('') || '<span class="muted">空</span>';
  $('runs').innerHTML = '<table><tr><th>id</th><th>job</th><th>book</th><th>state</th><th>stats</th></tr>' +
    (status.runs || []).map((r) => '<tr><td>' + r.id + '</td><td>' + esc(r.job) + '</td><td>' + esc(r.bookKey) + '</td><td>' + esc(r.state) + '</td><td class="muted">' + esc(JSON.stringify(r.stats || {}).slice(0, 200)) + '</td></tr>').join('') + '</table>';
}
function renderStatus(status) {
  const m = (status.metrics || []).slice(-3).map((x) => 'rss ' + x.rss.toFixed(1) + 'MB').join(' / ');
  const kv = (label, value) => '<tr><th style="width:180px">' + esc(label) + '</th><td>' + esc(value) + '</td></tr>';
  const pool = (name, s) => {
    if (!s) return kv(name, '未装配');
    const cooling = Object.values(s.byWorker || {}).filter((w) => (w.coolingMs || 0) > 0).length;
    return kv(name, (s.auto ? '并发自动（当前 ' + (s.maxInFlight == null ? '?' : s.maxInFlight) + '）' : '并发上限 ' + (s.maxInFlight == null ? '?' : s.maxInFlight)) + ' · 在途 ' + (s.inFlightNow || 0) +
      ' · 端点 ' + (s.workers || 0) + ' · 请求 ' + (s.requests || 0) + ' · 冷却 ' + cooling +
      ' · 传输重试 ' + (s.transportRetries || 0) +
      (s.maxObservedInFlight ? ' · 峰值 ' + s.maxObservedInFlight : '') +
      (s.lastError ? ' · 最近错误 ' + String(s.lastError).slice(0, 40) : ''));
  };
  let pj = '';
  if (PROJECT) {
    const b = (STATE.books || []).find((x) => x.key === PROJECT) || {};
    const runs = (STATE.runs || []).filter((r) => r.bookKey === PROJECT).slice(0, 3)
      .map((r) => r.job + '/' + r.state).join('、') || '—';
    pj = '<fieldset><legend>当前项目</legend><table>' +
      kv('项目', String(b.title || PROJECT).slice(0, 40) + '（' + PROJECT + '）') +
      kv('状态 / 已译', String(b.state || 'idle') + ' · ' + (b.progress || 0) + ' 章') +
      kv('最近 run', runs) +
      '</table></fieldset>';
  }
  const u = status.usage || {};
  $('status-box').innerHTML = pj +
    '<fieldset><legend>模型池</legend><table>' +
    pool('翻译端点', status.llm) +
    pool('Agent/术语端点', status.llmAgent) +
    '</table></fieldset>' +
    '<fieldset><legend>用量与内存</legend><table>' +
    kv('用量', '请求 ' + (u.requests || 0) + ' · prompt ' + (u.promptTokens || 0) + ' · completion ' + (u.completionTokens || 0) + (u.rows ? ' · 轮次 ' + u.rows : '')) +
    kv('RSS 最近采样', m || '—') +
    '</table></fieldset>';
}
// ---- GPT 工作区（移植的旧串行队列；面板轮询只在页面激活时进行） ----
let WS = null;
let WS_TIMER = null;
function wsStopPolling() {
  if (WS_TIMER) { clearInterval(WS_TIMER); WS_TIMER = null; }
}
function wsStartPolling() {
  wsStopPolling();
  wsRefresh();
  WS_TIMER = setInterval(function () {
    const page = $('tab-workspace');
    if (!page || !page.classList.contains('active')) { wsStopPolling(); return; }
    wsRefresh();
  }, 1500);
}
async function wsRefresh() {
  try {
    const data = await api('/workspace');
    WS = data;
    renderWorkspace(data);
  } catch (e) {
    const box = $('ws-run-state');
    if (box) box.textContent = '工作区不可用：' + e.message;
  }
}
// 进度语义对齐旧 GPT 工作区：完成度 = (finished + error) / total；total=0 视为 100%
function wsBar(p) {
  if (!p || (!p.total && !p.finished && !p.error)) return '<span class="ws-bar"><i style="width:0%"></i></span>—';
  const total = Number(p && p.total) || 0;
  const finished = Number(p && p.finished) || 0;
  const error = Number(p && p.error) || 0;
  const done = finished + error;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : 100;
  const label = total > 0 ? (done + '/' + total) : '100%';
  return '<span class="ws-bar"><i style="width:' + pct + '%"></i></span>' + label;
}
function wsProgressLine(p) {
  if (!p) return '';
  const parts = [];
  if (p.phase) parts.push(p.phase);
  if (p.chapterIndex || p.chaptersTotal) parts.push('章 ' + (Number(p.chapterIndex) || 0) + '/' + (Number(p.chaptersTotal) || 0));
  if (p.segmentIndex || p.segmentsTotal) parts.push('段 ' + (Number(p.segmentIndex) || 0) + '/' + (Number(p.segmentsTotal) || 0));
  if (p.requests) parts.push('请求 ' + p.requests);
  if (p.message) parts.push(p.message);
  return parts.join(' · ');
}
let WS_LOG_TASK = '';
function wsLogItem(line) {
  if (line == null) return null;
  if (typeof line === 'string') return { at: 0, level: 'info', scope: 'run', msg: line };
  return {
    at: Number(line.at) || 0,
    level: line.level || 'info',
    scope: line.scope || 'run',
    msg: String(line.msg == null ? '' : line.msg),
    chapter: line.chapter,
    chapterIndex: line.chapterIndex,
    chapterTotal: line.chapterTotal,
  };
}
function wsLogHtml(line, limit) {
  const item = wsLogItem(line);
  if (!item) return '';
  const time = item.at ? new Date(item.at).toLocaleTimeString() : '';
  const cls = item.level === 'error' ? ' error' : (item.level === 'warn' ? ' warn' : '');
  const scope = item.scope || 'run';
  return '<div class="ws-log-line' + cls + '"><span class="t">' + esc(time) + '</span><span class="s">' + esc(scope) + '</span>' + esc(String(item.msg).slice(0, limit || 500)) + '</div>';
}
function wsLink(row, text) {
  if (!row) return esc(text || '');
  if (row.url) return '<a href="' + esc(row.url) + '" target="_blank" rel="noopener noreferrer">' + esc(text || row.url) + '</a>';
  return esc(text || '');
}
// 端点卡片：每张卡各自显示当前任务/进度/当前章/请求数/最近 60 条日志
function renderWsLaneCard(s, laneIndex) {
  const key = laneIndex === 0 ? 'a' : 'b';
  const lane = (s.lanes || [])[laneIndex] || null;
  const stateEl = $('ws-lane-' + key + '-state');
  if (stateEl) {
    let text = '空闲';
    if (!lane) text = '状态不可用';
    else if (!lane.configured) text = '未配置端点';
    else if (lane.stopping) text = '正在暂停…';
    else if (lane.stopAfterBook) text = '跑完即停：当前任务结束后不再领取';
    else if (lane.running) text = lane.currentTask ? '运行中' : '运行中（等待任务）';
    if (lane && lane.workerId) text += ' · ' + lane.workerId;
    stateEl.textContent = text;
  }
  const start = $('ws-start-' + key);
  if (start) start.disabled = !lane || !lane.configured || !!lane.running || !!lane.stopping;
  const pause = $('ws-pause-' + key);
  if (pause) pause.disabled = !lane || !lane.running;
  const stopAfter = $('ws-stop-after-' + key);
  if (stopAfter) {
    stopAfter.disabled = !lane || !lane.running;
    stopAfter.classList.toggle('primary', !!lane && lane.running && !lane.stopAfterBook && !lane.stopping);
  }
  const box = $('ws-current-' + key);
  if (!box) return;
  const row = lane && lane.currentTask
    ? (s.queue || []).find(function (r) { return r.task === lane.currentTask; })
    : null;
  if (!row) {
    if (lane && lane.running) box.innerHTML = '<div class="ws-current muted">等待下一个任务…</div>';
    else if (lane && !lane.configured) box.innerHTML = '<div class="ws-current muted">端点 2 未配置：先在设置页启用第二个端点，再在上方选择。</div>';
    else box.innerHTML = '';
    return;
  }
  const p = row.progress || {};
  const logId = 'ws-current-logs-' + key;
  const oldLog = $(logId);
  const stick = oldLog ? (oldLog.scrollTop + oldLog.clientHeight >= oldLog.scrollHeight - 24) : true;
  const logs = (row.logs || []).slice(-60).map(function (line) { return wsLogHtml(line, 500); }).join('');
  box.innerHTML = '<div class="ws-current">' +
    '<div><b>' + wsLink(row, row.description || row.task) + '</b> <span class="ws-badge">' + esc(row.state) + '</span></div>' +
    '<div class="ws-task">' + wsLink(row, row.task) + '</div>' +
    '<div style="margin-top:2px">' + wsBar(p) + ' · ' + esc(wsProgressLine(p)) + ' · 请求 ' + (Number(lane.requests) || Number(p.requests) || 0) + '</div>' +
    (row.currentChapter ? '<div class="muted">当前章：' + esc(row.currentChapter) + '</div>' : '') +
    (logs ? '<div class="ws-logs" id="' + logId + '">' + logs + '</div>' : '') +
    '</div>';
  if (stick) { const el = $(logId); if (el) el.scrollTop = el.scrollHeight; }
}
function renderWsJobLog(s) {
  const box = $('ws-job-log');
  if (!box) return;
  if (!WS_LOG_TASK) {
    box.innerHTML = '<span class="ws-log-empty">点队列行的「日志」查看该任务完整日志（两条端点卡各自显示当前任务最近 60 条）。</span>';
    return;
  }
  const row = (s.queue || []).find(function (r) { return r.task === WS_LOG_TASK; });
  if (!row) { WS_LOG_TASK = ''; box.innerHTML = '<span class="ws-log-empty">任务已不在队列。</span>'; return; }
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  const logs = (row.logs || []).map(function (line) { return wsLogHtml(line, 500); }).join('');
  box.innerHTML = '<div style="margin-bottom:4px"><b>' + wsLink(row, row.description || row.task) + '</b> <span class="muted">' + esc(row.task) + '</span> <button class="btn ghost" data-ws-act="close-log">关闭</button></div>' +
    (logs || '<span class="ws-log-empty">暂无日志</span>');
  if (atBottom) box.scrollTop = box.scrollHeight;
}
// ---- 队列渲染：全量渲染 + 签名跳过 + 拖拽排序（旧 GPT 工作区靠拖拽排序，这里对齐） ----
let WS_QUEUE_SIG = '';
let WS_QUEUE_ALL = [];
let WS_QUEUE_ROWS = [];
let WS_DRAG_TASK = '';
const wsFilterMatch = (row, filter) => {
  const st = String(row.state || '');
  if (filter === 'all') return true;
  if (filter === 'active') return st === 'pending' || st === 'running' || st === 'failed';
  if (filter === 'pending') return st === 'pending' || st === 'running';
  if (filter === 'failed') return st === 'failed';
  if (filter === 'done') return st === 'done';
  if (filter === 'ignored') return st === 'ignored';
  if (filter === 'daemon') return row.origin === 'daemon';
  return true;
};
function wsQueueSignature(rows, filter) {
  let sig = filter + '|' + rows.length + '|';
  for (const r of rows) {
    const p = r.progress || r.siteProgress || {};
    sig += r.task + ':' + r.state + ':' + (r.origin || '') + ':' + (r.sortOrder || 0) + ':' + (p.finished || 0) + '/' + (p.total || 0) + '/' + (p.error || 0) +
      ':' + (r.error || '') + ':' + (r.currentChapter || '') + '|';
  }
  return sig;
}
function renderWsQueue(s) {
  const box = $('ws-queue');
  if (!box) return;
  const all = s.queue || [];
  WS_QUEUE_ALL = all;
  const filter = ($('ws-queue-filter') && $('ws-queue-filter').value) || 'active';
  const rows = all.filter(function (row) { return wsFilterMatch(row, filter); });
  WS_QUEUE_ROWS = rows;
  const info = $('ws-queue-info');
  if (info) info.textContent = '共 ' + rows.length + ' 条（全量 ' + all.length + '）';
  if (rows.length === 0) {
    WS_QUEUE_SIG = '';
    box.innerHTML = '<span class="muted">' + (all.length ? '当前筛选下没有任务。' : '队列为空：等站点快照自动导入、在上方新建 daemon 原生任务，或从 n.novelia.cc 的 NTR ToolBox 加入。') + '</span>';
    return;
  }
  // 内容没变就不重建表格：几百行时 1.5s 轮询整表重绘会吞掉点击
  const sig = wsQueueSignature(rows, filter);
  if (sig === WS_QUEUE_SIG) return;
  WS_QUEUE_SIG = sig;
  const wrap = box.parentElement;
  const keepTop = wrap && wrap.scrollTop ? wrap.scrollTop : 0;
  const body = rows.map(function (row) {
    const running = row.state === 'running';
    const p = row.progress || row.siteProgress || {};
    const tags = [row.origin === 'daemon' ? 'daemon 原生' : '站点', row.kind, row.level, row.volumeId ? '卷 ' + row.volumeId : '', row.kind === 'web' ? '区间 [' + row.startIndex + ',' + row.endIndex + ')' : '', row.fromRecord ? '站点记录' : ''].filter(Boolean).join(' · ');
    let actions = '<button class="btn ghost" title="上移一行" data-ws-act="move-up" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>↑</button>' +
      '<button class="btn ghost" title="下移一行" data-ws-act="move-down" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>↓</button>' +
      '<button class="btn ghost" title="移到队首" data-ws-act="move-top" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>置顶</button>' +
      '<button class="btn ghost" title="移到队尾" data-ws-act="move-bottom" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>置底</button>';
    if (row.state === 'failed' || row.state === 'ignored' || row.state === 'done') {
      actions += '<button class="btn" title="Ctrl/Cmd + 点击 = 置顶重试" data-ws-act="retry" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>重试</button>';
    }
    actions += '<button class="btn ghost" data-ws-act="logs" data-task="' + esc(row.task) + '">日志</button>' +
      '<button class="btn danger" data-ws-act="delete" data-task="' + esc(row.task) + '"' + (running ? ' disabled' : '') + '>删除</button>';
    const stateCls = row.state === 'done' ? ' ok' : (row.state === 'failed' ? ' bad' : '');
    const handle = running
      ? '<span class="ws-drag" style="cursor:not-allowed" title="运行中不能调整顺序">≡</span>'
      : '<span class="ws-drag" draggable="true" data-ws-drag="' + esc(row.task) + '" title="拖动排序">≡</span>';
    return '<tr data-ws-task="' + esc(row.task) + '">' +
      '<td style="width:22px">' + handle + '</td>' +
      '<td style="width:70px"><span class="ws-badge' + stateCls + '">' + esc(row.state) + '</span></td>' +
      '<td><div><b>' + wsLink(row, row.description || row.task) + '</b></div><div class="ws-task">' + wsLink(row, row.task) + '</div><div class="muted">' + esc(tags) + '</div></td>' +
      '<td style="width:230px">' + wsBar(p) + '<div class="muted">' + esc(wsProgressLine(p)) + '</div>' +
      (row.currentChapter ? '<div class="muted">当前章：' + esc(row.currentChapter) + '</div>' : '') +
      (row.error ? '<div class="bad">' + esc(row.error) + '</div>' : '') + '</td>' +
      '<td class="ws-act-cell" style="width:230px"><div class="ws-actions">' + actions + '</div></td></tr>';
  }).join('');
  box.innerHTML = '<table><tr><th style="width:22px"></th><th style="width:70px">状态</th><th>任务</th><th style="width:230px">进度</th><th style="width:230px">操作</th></tr>' + body + '</table>';
  if (wrap && keepTop) wrap.scrollTop = keepTop;
}
// 拖拽落点 → 提交完整顺序（不受筛选影响；服务端只调整未列出的相对顺序）
async function wsDropReorder(dragTask, targetTask, after) {
  const all = (WS_QUEUE_ALL || []).map(function (r) { return r.task; });
  const from = all.indexOf(dragTask);
  if (from < 0 || dragTask === targetTask) return;
  all.splice(from, 1);
  let to = all.indexOf(targetTask);
  if (to < 0) return;
  if (after) to += 1;
  all.splice(to, 0, dragTask);
  try {
    const r = await post('/workspace/control', { action: 'reorder', tasks: all });
    if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
    toast('顺序已更新并写回站点');
  } catch (e) { toast(e.message, true); }
}
function renderWsMirror(s) {
  const info = $('ws-mirror-info');
  const box = $('ws-mirror');
  const age = $('ws-mirror-age');
  const snap = s.snapshot;
  if (age) age.textContent = snap ? ' · 最近推送 ' + new Date(snap.at).toLocaleString() : ' · 尚未收到';
  if (!info || !box) return;
  if (!snap) {
    info.textContent = '还没有收到站点快照：打开 n.novelia.cc 页面并保持油猴「Daemon 连接 → 自动同步」开启，或点上方「手动同步工作区」。';
    box.innerHTML = '';
    return;
  }
  const li = s.lastImport || {};
  const bits = [
    '快照 ' + new Date(snap.at).toLocaleString(),
    snap.origin || '?',
    snap.page || '',
    'workers ' + (snap.workersCount || 0),
    '站点记录/已完成 ' + (snap.uncompletedCount || 0) + '（快照 ' + (snap.records || 0) + '）',
    snap.truncated ? '已截断（仅前 500 条）' : '',
    snap.readable ? '' : '不可读（只更新镜像，不做导入/墓碑）',
    li.at ? '上次导入：新增 ' + (li.imported || 0) + ' / 更新 ' + (li.updated || 0) + ' / 复活 ' + (li.revived || 0) + ' / 站点已完成 ' + (li.finished || 0) + ' / 墓碑 ' + (li.tombstoned || 0) + ' / 不可执行 ' + (li.unsupported || 0) + ' / 原生保留 ' + (li.nativeSkipped || 0) : '',
    li.originSkipped ? '本次快照 origin 不可信（模式标记已保留，等可信站点页面推送）' : '',
  ].filter(Boolean);
  const modeBits = [];
  if (li.additive) modeBits.push('补抓导入：新增 ' + (li.imported || 0) + ' / 记录新增 ' + (li.records || 0) + ' / 跳过已有 ' + (li.skippedExisting || 0) + ' / 不可执行 ' + (li.unsupported || 0));
  if (li.doneSync) modeBits.push('完成同步：站点已完成→done ' + (li.doneMarked || 0) + ' / 完成写回 ' + (li.completeResent || 0) + ' / 跳过已有 ' + (li.skippedExisting || 0));
  if (modeBits.length && li.at) bits[bits.length ? bits.length - 1 : 0] = modeBits.join(' · ') + ' · 快照时间 ' + new Date(li.at).toLocaleString();
  else if (modeBits.length) bits.push(modeBits.join(' · '));
  info.textContent = bits.join(' · ');
  const jobs = s.siteJobs || [];
  if (jobs.length === 0) { box.innerHTML = '<span class="muted">站点队列为空。</span>'; return; }
  const shown = jobs.slice(0, 200);
  const body = shown.map(function (job) {
    const p = job.progress || {};
    let status = '';
    if (!job.supported) status = '<span class="ws-badge bad">不可执行</span>' + esc(job.reason || '');
    else if (job.daemonState) status = '<span class="ws-badge ok">daemon ' + esc(job.daemonState) + '</span>';
    else if (job.finished) status = '<span class="ws-badge">站点已完成</span>';
    else status = '<span class="ws-badge">未导入</span>';
    return '<tr><td><div class="ws-task">' + wsLink(job, job.task) + '</div><div class="muted">' + wsLink(job, job.description || '') + '</div></td>' +
      '<td>' + wsBar(p) + '<div class="muted">' + esc(wsProgressLine(p)) + '</div></td>' +
      '<td>' + (job.finishAt ? new Date(job.finishAt).toLocaleString() : '—') + '</td>' +
      '<td>' + status + (job.bookKey ? '<div class="muted">' + esc(job.bookKey) + '</div>' : '') + '</td></tr>';
  }).join('');
  box.innerHTML = '<table><tr><th>任务</th><th style="width:160px">站点进度</th><th style="width:140px">完成时间</th><th style="width:200px">导入状态</th></tr>' + body + '</table>' +
    (jobs.length > shown.length ? '<div class="muted" style="margin-top:4px">只显示前 ' + shown.length + ' 条（共 ' + jobs.length + '）。</div>' : '');
  const recs = s.siteRecords || [];
  if (recs.length > 0) {
    box.innerHTML += '<div class="muted" style="margin-top:8px">站点完成记录（uncompletedJobs，共 ' + recs.length + '）：</div>' +
      '<table><tr><th>任务</th><th style="width:160px">进度</th><th style="width:140px">完成时间</th></tr>' +
      recs.slice(0, 200).map(function (rec) {
        return '<tr><td><div class="ws-task">' + wsLink(rec, rec.task) + '</div><div class="muted">' + wsLink(rec, rec.description || '') + '</div></td>' +
          '<td>' + wsBar(rec.progress || {}) + '</td>' +
          '<td>' + (rec.finishAt ? new Date(rec.finishAt).toLocaleString() : '—') + '</td></tr>';
      }).join('') + '</table>';
  }
}
// 端点下拉：按 lane 渲染；选项签名不变时不重建，避免 1.5s 轮询打断操作
const WS_WORKER_SIGS = ['', ''];
function renderWsWorker(s, laneIndex) {
  const el = $(laneIndex === 0 ? 'ws-worker' : 'ws-worker2');
  if (!el) return;
  const pool = (s.pool || []).filter(function (w) { return !w.off; });
  const sel = s.selection || {};
  const cfg = s.config || {};
  const primary = sel.workspace || '';
  const override = laneIndex === 0 ? (cfg.workerId || '') : (cfg.secondaryWorkerId || '');
  const options = laneIndex === 0 ? pool : pool.filter(function (w) { return w.id !== primary; });
  const emptyLabel = laneIndex === 0
    ? '跟随翻译设置（当前：' + (sel.translate || '无') + '）'
    : '未配置端点（只跑端点 1）';
  const sig = laneIndex + '|' + emptyLabel + '|' + options.map(function (w) { return w.id + ':' + (w.model || ''); }).join(',') + '|' + override;
  if (sig !== WS_WORKER_SIGS[laneIndex]) {
    WS_WORKER_SIGS[laneIndex] = sig;
    el.innerHTML = '';
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = emptyLabel;
    el.appendChild(empty);
    options.forEach(function (w) {
      const o = document.createElement('option');
      o.value = w.id;
      o.textContent = w.model ? w.id + '（' + w.model + '）' : w.id;
      el.appendChild(o);
    });
    el.value = (override && options.some(function (w) { return w.id === override; })) ? override : '';
  }
  el.disabled = options.length === 0 || (laneIndex === 1 && !primary);
  const info = $(laneIndex === 0 ? 'ws-worker-info' : 'ws-worker2-info');
  if (info) {
    const bits = [];
    if (laneIndex === 0) {
      bits.push(override
        ? '当前覆盖：' + override + '（仅工作区队列；下一个任务生效）'
        : '默认跟随「翻译设置」的端点' + (sel.translate ? '（当前：' + sel.translate + '）' : '') + '；只影响工作区队列。');
      if (cfg.secondaryWorkerId) bits.push('端点 2 同时运行另一个任务。');
    } else if (cfg.secondaryWorkerId) {
      bits.push('端点 2：' + cfg.secondaryWorkerId + '（与端点 1 各跑一个任务；任务内串行）');
    } else {
      bits.push('未配置端点：只由端点 1 串行跑队列。');
    }
    if (cfg.secondaryWorkerId && s.llm && Number(s.llm.maxInFlight) === 1) {
      bits.push('全局并发上限 1，两端点会被串行。');
    }
    info.textContent = bits.join(' ');
  }
}
function renderWsLocks(s) {
  const box = $('ws-locks');
  if (!box) return;
  const locks = Array.isArray(s.locks) ? s.locks : [];
  const info = $('ws-locks-info');
  if (info) info.textContent = locks.length ? ('当前 ' + locks.length + ' 个书锁') : '当前没有书锁。';
  if (locks.length === 0) {
    box.innerHTML = '<span class="muted">没有运行中的书锁。</span>';
    return;
  }
  const body = locks.map(function (lock) {
    const alive = lock.alive === true ? '进程存活' : (lock.alive === false ? '进程已退出' : '无 PID');
    const tags = [alive, lock.stale ? '超过 TTL' : '', lock.current ? '本进程运行中' : ''].filter(Boolean).join(' · ');
    const actions = '<button class="btn ghost" data-ws-act="clear-lock" data-task="' + esc(lock.bookKey) + '">清理</button>' +
      (lock.alive === true && !lock.current
        ? '<button class="btn danger" data-ws-act="clear-lock" data-force="1" data-task="' + esc(lock.bookKey) + '" title="持有进程仍存活，确认卡死再强制清理">强制</button>'
        : '');
    return '<tr><td>' + esc(lock.bookKey) + '</td><td class="muted">' + esc(lock.holder) + '</td><td>' + Math.round((Number(lock.ageMs) || 0) / 1000) + 's</td><td>' + esc(tags) + '</td><td class="ws-act-cell"><div class="ws-actions">' + actions + '</div></td></tr>';
  }).join('');
  box.innerHTML = '<table><tr><th>书</th><th>holder</th><th style="width:80px">持锁</th><th style="width:180px">状态</th><th style="width:130px">操作</th></tr>' + body + '</table>';
}
function renderWorkspace(s) {
  const run = $('ws-run-state');
  if (run) {
    const stats = s.stats || {};
    const lanes = Array.isArray(s.lanes) ? s.lanes : [];
    const active = lanes.filter(function (l) { return l.currentTask; });
    const bits = [s.running ? ('运行中 ' + Math.max(1, active.length) + ' 个任务') : (s.stopping ? '正在停止…' : '空闲（未开跑）')];
    bits.push('待处理 ' + (stats.pending || 0) + ' / 运行 ' + (stats.running || 0) + ' / 失败 ' + (stats.failed || 0) + ' / 完成 ' + (stats.done || 0) + ' / 忽略 ' + (stats.ignored || 0));
    if (Number(s.tombstones) > 0) bits.push('同步墓碑 ' + s.tombstones + ' 条（可点「恢复墓碑任务」还原）');
    if (active.length > 0) bits.push(active.map(function (l) { return l.label + '：' + l.currentTask; }).join(' · '));
    if ((s.config || {}).secondaryWorkerId && s.llm && Number(s.llm.maxInFlight) === 1) bits.push('全局并发上限 1，两端点会被串行');
    if (s.pendingSyncAt) bits.push('已请求站点强推，等待油猴探测（≤5s）');
    run.textContent = bits.join(' · ');
  }
  const ops = s.ops || {};
  const opsInfo = $('ws-ops-info');
  if (opsInfo) {
    const bits = ['站点写回：待同步 ' + (ops.pending || 0) + ' / 进行中 ' + (ops.inflight || 0) + ' / 失败 ' + (ops.failed || 0)];
    if (ops.lastError) bits.push('最近错误：' + ops.lastError);
    if ((ops.failed || 0) > 0) bits.push('<button class="btn ghost" data-ws-act="ops-retry">重试失败写回</button>');
    opsInfo.innerHTML = bits.join(' · ');
  }
  const crawlerInfo = $('ws-crawler-info');
  if (crawlerInfo) {
    const cr = s.crawler || {};
    const bits = [
      '浏览器爬虫：' + (cr.loaded ? '已加载 ' + ((cr.providers || []).length || 0) + ' 个源站' : '未加载（回退站点服务端同步）'),
      'Addon 通道：' + (cr.addonConnected ? '已连接' + (cr.addonVersion ? ' v' + cr.addonVersion : '') : '未连接（打开 n.novelia.cc 可启用）'),
    ];
    if (cr.effectiveTransport) bits.push('传输：' + cr.effectiveTransport);
    if (cr.lastError) bits.push('错误：' + cr.lastError);
    crawlerInfo.textContent = bits.join(' · ');
  }
  const cfg = s.config || {};
  const idle = function (id) { return document.activeElement !== $(id); };
  if (idle('ws-seglen')) $('ws-seglen').value = cfg.segLength == null ? 1500 : cfg.segLength;
  if (idle('ws-seglines')) $('ws-seglines').value = cfg.segMaxLines == null ? 20 : cfg.segMaxLines;
  if (idle('ws-prevlen')) $('ws-prevlen').value = cfg.prevSegLength == null ? 3000 : cfg.prevSegLength;
  if (idle('ws-prevcount')) $('ws-prevcount').value = cfg.prevSegCount == null ? 2 : cfg.prevSegCount;
  if (idle('ws-nextcount')) $('ws-nextcount').value = cfg.nextSegCount == null ? 1 : cfg.nextSegCount;
  if (idle('ws-autoimport')) $('ws-autoimport').checked = cfg.autoImport !== false;
  renderWsWorker(s, 0);
  renderWsWorker(s, 1);
  renderWsLaneCard(s, 0);
  renderWsLaneCard(s, 1);
  renderWsJobLog(s);
  renderWsQueue(s);
  renderWsLocks(s);
  renderWsMirror(s);
  renderWsAuthLink(s);
}
async function wsAction(action, task, opts) {
  const top = !!(opts && opts.top);
  const force = !!(opts && opts.force);
  const lane = opts && Number.isInteger(opts.lane) ? opts.lane : null;
  if (action === 'logs') {
    WS_LOG_TASK = task || '';
    if (WS) renderWsJobLog(WS);
    const box = $('ws-job-log');
    if (box) box.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (action === 'close-log') {
    WS_LOG_TASK = '';
    if (WS) renderWsJobLog(WS);
    return;
  }
  if (action === 'ops-retry') {
    try {
      const r = await post('/workspace/ops/retry', {});
      toast('已重置 ' + (r.retried || 0) + ' 条失败写回为待同步');
      wsRefresh();
    } catch (e) { toast(e.message, true); }
    return;
  }
  if (action === 'start' && lane === 1 && WS && WS.config && !WS.config.secondaryWorkerId) {
    toast('端点 2 未配置端点：先在卡片里选择第二个端点', true);
    return;
  }
  if (action === 'stop-after-book' && lane !== null && WS && WS.lanes) {
    const l = (WS.lanes || [])[lane];
    if (!l || !l.running) { toast('端点 ' + (lane + 1) + ' 未在运行', true); return; }
  }
  try {
    const body = { action: action, task: task || '', top: top };
    if (lane !== null) body.lane = lane;
    if (force) body.force = true;
    const r = await post('/workspace/control', body);
    if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
    const done = {
      start: lane === null ? '已开始：各端点各取一个任务，任务内串行' : ('端点 ' + (lane + 1) + ' 已开始'),
      pause: lane === null ? '正在暂停：已完成的章/段会缓存' : ('端点 ' + (lane + 1) + ' 正在暂停；未到上传点的章不会上传'),
      'stop-after-book': '端点 ' + (lane + 1) + ' 将在当前任务跑完后停止',
      'retry-all': top ? '已重置未完成任务并置顶' : '已把失败任务与站点未完成记录重置为待处理',
      'clear-done': '已清空已完成任务',
      'clear-queue': '已清空队列（运行中的任务保留）',
      'clear-records': '已清空完成记录',
      reimport: '已按最近快照重新导入',
      retry: top ? '已重置为待处理并置顶' : '已重置为待处理',
      delete: '已删除',
      'move-top': '已置顶',
      'move-bottom': '已置底',
      'move-up': '已上移',
      'move-down': '已下移',
      'clear-lock': force ? '已强制清理书锁' : '已清理书锁',
      'clear-dead-locks': '已清理死锁/过期锁',
    }[action];
    if (done) toast(done);  } catch (e) {
    toast(e.message, true);
  }
}
async function wsManualSync(mode) {
  try {
    const r = await post('/workspace/request', mode ? { mode: mode } : {});
    if (mode === 'additive') {
      toast('已请求站点页面推送；到达后按补抓模式：只新增队列里没有的任务/记录，已有行与顺序不动' + (r.mode ? '' : ''));
    } else if (mode === 'doneSync') {
      toast('已请求站点页面推送；到达后双向对齐完成状态：拉回站点已完成 + 重发已完成行的完成写回');
    } else {
      toast('已请求：站点页面会在几秒内推送工作区快照');
    }
    setTimeout(wsRefresh, 2500);
    setTimeout(wsRefresh, 6000);
  } catch (e) {
    toast(e.message, true);
  }
}
async function wsSaveConfig() {
  try {
    const config = {
      segLength: Number($('ws-seglen').value),
      segMaxLines: Number($('ws-seglines').value),
      prevSegLength: Number($('ws-prevlen').value),
      prevSegCount: Number($('ws-prevcount').value),
      nextSegCount: Number($('ws-nextcount').value),
      autoImport: $('ws-autoimport').checked,
    };
    await post('/workspace/config', config);
    toast('工作区设置已保存（下一轮任务生效）');
    wsRefresh();
  } catch (e) {
    toast(e.message, true);
  }
}

$('ws-pool-manage').addEventListener('click', () => {
  document.querySelector('#side-nav button[data-tab=settings]').click();
});
// 账号续期入口：工作区页显示状态，点一下跳到设置页的账号块
function renderWsAuthLink(s) {
  const el = $('ws-auth-link');
  if (!el) return;
  const a = s && s.auth;
  if (!a) { el.textContent = '账号续期：未装配'; return; }
  el.textContent = a.configured
    ? ('账号续期：已配置（' + (a.username || '未填用户名') + ' · ' + (a.tokenSet ? 'token 有效至 ' + wsFmtTime(a.tokenExp) : '无 token') + '）→')
    : '账号续期：未配置（用户名/密码在设置页）→';
}
$('ws-auth-link').addEventListener('click', (ev) => {
  ev.preventDefault();
  document.querySelector('#side-nav button[data-tab=settings]').click();
  const block = $('auth-block');
  if (block) block.scrollIntoView({ block: 'center' });
});

async function renderBooks() {
  let openByBook = {};
  try {
    const pr = await api('/proposals');
    (pr.proposals || []).forEach((p) => { if (p.status === 'open') openByBook[p.bookKey] = (openByBook[p.bookKey] || 0) + 1; });
  } catch (e) { }
  const queueByBook = {};
  (STATE.queue || []).forEach((q) => { if (q.state !== 'done' && q.state !== 'failed') queueByBook[q.bookKey] = (queueByBook[q.bookKey] || 0) + 1; });
  const runsByBook = {};
  (STATE.runs || []).forEach((r) => { if (!runsByBook[r.bookKey]) runsByBook[r.bookKey] = r; });
  $('books-table').innerHTML = (STATE.books || []).map((b) => {
    const run = runsByBook[b.key];
    const needAuth = String(b.state || '') === 'need-auth';
    return '<div class="proj-card' + (b.key === PROJECT ? ' current' : '') + '" data-pk="' + esc(b.key) + '">' +
      '<div><b>' + esc(String(b.title || b.key).slice(0, 46)) + '</b>' + (b.key === PROJECT ? ' <span class="ok">当前</span>' : '') + '</div>' +
      '<div class="muted">' + esc(b.key) + ' · ' + esc(b.state || 'idle') +
      (needAuth ? ' · <span class="bad">凭据失效：点「重新同步凭据」，或打开站点页面等它自动重推</span>' : '') + '</div>' +
      '<div class="muted">已译 ' + (b.progress || 0) + ' 章 · 最近 run ' + (run ? esc(run.job + '/' + run.state) : '—') +
      ' · 队列 ' + (queueByBook[b.key] || 0) + ' · open 提案 ' + (openByBook[b.key] || 0) + '</div>' +
      '<div class="proj-actions">' +
      '<button class="btn ghost" data-cur="' + esc(b.key) + '">设为当前</button> ' +
      '<button class="btn" data-run="' + esc(b.key) + '">派发任务</button> ' +
      '<button class="btn ghost" data-lgexport="' + esc(b.key) + '">导出 LG 源文</button> ' +
      '<button class="btn ghost" data-lgimport="' + esc(b.key) + '">导入 LG 译文</button> ' +
      '<button class="btn ghost" data-lgreadback="' + esc(b.key) + '">回读校验</button> ' +
      (needAuth ? '<button class="btn" data-tokensync="' + esc(b.key) + '">重新同步凭据</button> ' : '') +
      '<button class="btn danger" data-forget="' + esc(b.key) + '">忘记</button></div>' +
      '<div class="proj-detail" style="display:none"></div>' +
      '</div>';
  }).join('') || '<span class="muted">还没有项目：用上方 URL 登记一本书。</span>';
  document.querySelectorAll('#books-table .proj-card').forEach((card) => {
    card.addEventListener('click', (ev) => { if (ev.target && ev.target.tagName === 'BUTTON') return; toggleProjectDetail(card); });
  });
  document.querySelectorAll('[data-cur]').forEach((btn) => btn.addEventListener('click', () => {
    PROJECT = btn.dataset.cur;
    localStorage.setItem('ntr-daemon-project', PROJECT);
    refresh(); loadRules(); loadPrompts(); toast('当前项目：' + PROJECT);
  }));
  document.querySelectorAll('[data-run]').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelector('#side-nav button[data-tab=jobs]').click();
    $('job-book').value = btn.dataset.run;
  }));
  document.querySelectorAll('[data-forget]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('从本地 daemon 忘记 ' + btn.dataset.forget + '？（站点数据不动）')) return;
    try { await post('/books', { action: 'forget', key: btn.dataset.forget }); toast('已忘记'); refresh(); } catch (e) { toast(e.message, true); }
  }));
  document.querySelectorAll('[data-lgexport]').forEach((btn) => btn.addEventListener('click', async () => {
    const bookKey = btn.dataset.lgexport;
    const card = btn.closest('.proj-card');
    const box = card.querySelector('.proj-detail');
    box.style.display = 'block';
    box.textContent = '导出中（逐章取原文）…';
    try {
      const r = await post('/lg/export', { bookKey });
      LG_LAST[bookKey] = { file: r.file, manifestFile: r.manifestFile };
      box.innerHTML = '<div><b>已导出 ' + esc(String(r.linesTotal)) + ' 行 / ' + esc(String(r.chapters)) + ' 章</b></div>' +
        '<div>源文：<code>' + esc(r.file) + '</code>（交给 LinguaGacha 建项目翻译，保持行数）</div>' +
        '<div>清单：<code>' + esc(r.manifestFile) + '</code>（导入时用；已为本项目记住）</div>' +
        '<div class="muted">翻译完成后点「导入 LG 译文」，选择 LG 导出的结果 txt 即可。</div>';
      toast('已导出 ' + r.linesTotal + ' 行');
    } catch (e) { box.textContent = ''; box.style.display = 'none'; toast(e.message, true); }
  }));
  document.querySelectorAll('[data-lgimport]').forEach((btn) => btn.addEventListener('click', () => {
    openLgImportPanel(btn.closest('.proj-card'), btn.dataset.lgimport);
  }));
  document.querySelectorAll('[data-lgreadback]').forEach((btn) => btn.addEventListener('click', () => {
    openLgReadbackPanel(btn.closest('.proj-card'), btn.dataset.lgreadback);
  }));
  document.querySelectorAll('[data-tokensync]').forEach((btn) => btn.addEventListener('click', () => {
    requestTokenSync({ btn, label: '重新同步凭据' });
  }));
}
// 项目页：LG 译文导入面板（本会话记住最近一次导出的清单路径）
const LG_LAST = {};
// 「从站点同步」：置同步请求 → 站点页面（油猴）≤5s 探测到 pendingAuth 就推一次凭据 → 等 lastSync 变化。
// withWorkers=true 才连带翻译器清单（端点池「从站点导入翻译器」用）；默认 false = 只刷 token，
// 不碰端点池（401 自愈 / 「重新同步凭据」都走这条，避免把设置页里改过的端点覆盖回站点旧清单）。
// 设置页按钮与项目卡/导入面板的「重新同步凭据」（need-auth 时出现）共用。
async function requestTokenSync({ btn = null, hint = null, label = '从站点同步', withWorkers = false } = {}) {
  if (btn && btn.disabled) return;
  const beforeAt = LAST_SYNC_AT;
  if (btn) { btn.disabled = true; btn.textContent = '等待站点推送…'; }
  if (hint) hint.textContent = withWorkers
    ? '已请求，站点页面会在几秒内推送（需页面开着且已登录）；翻译器清单会整表覆盖端点/模型/key/接口格式'
    : '已请求，站点页面会在几秒内推送（需页面开着且已登录）；只刷新 token，不改端点池';
  try {
    await post('/auth/request', { withWorkers });
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (hint) hint.textContent = '';
    toast(e.message, true);
    return;
  }
  const done = (okMsg, badMsg, syncAt = 0) => {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (hint) hint.textContent = badMsg || (withWorkers
      ? '导入站点翻译器会整表覆盖端点/模型/key/接口格式（停用状态与三处选择按 id 沿用）'
      : '从站点页面（油猴）取当前 token；需站点页面开着且已登录');
    if (okMsg) toast(okMsg); else toast(badMsg, true);
    // 端点池有未保存的编辑时不要重载：只有「导入翻译器且成功」才真的会改到池（服务端已覆盖，重载是应该的）；
    // 其余情形（超时失败、仅凭据同步成功）服务端没动池，重载只会把用户正在编辑的卡片静默清掉（同改名按钮的守卫）。
    if (!POOL_DIRTY || (withWorkers && Boolean(okMsg))) loadSettings();
    // 跳过 loadSettings 时必须自己把基准推进：否则下一次点击拿旧 beforeAt，会把上一轮带清单的推送误算成「这次已到达」。
    else if (syncAt) LAST_SYNC_AT = Math.max(LAST_SYNC_AT, syncAt);
    refresh();
  };
  // 判据不能只看 lastSync.at 推进：自动同步可能在等待期插进来（同样推进 at 但不带清单），
  // 带清单的请求在服务端会保留到真正收到 workers 为止（见 auth-request.mjs）。所以：
  //   - 仅凭据：at 推进即完成；
  //   - 导入翻译器：必须有一次**带清单的推送**发生在按钮点击之后（lastSync.lastWorkersAt 只在带清单时推进），
  //     且没有**仍在等清单**的挂起请求（401 自愈可能在此期间新写一条仅凭据请求——那不算「导入没完成」）。
  //     不能用 workersCount：它是「最近一次推送」的字段，紧随其后的仅凭据推送会把它覆盖成 null。
  const arrived = (s) => {
    const st = (s && s.settings) || {};
    const ls = st.lastSync || null;
    if (!ls || (ls.at || 0) <= beforeAt) return false;
    if (!withWorkers) return true;
    const lastWorkersAt = Number(ls.lastWorkersAt) || 0;
    const pendingWorkers = !!(st.authRequest && st.authRequest.withWorkers === true);
    return lastWorkersAt > beforeAt && !pendingWorkers;
  };
  const deadline = Date.now() + 35000;
  const timer = setInterval(async () => {
    let s = null;
    try { s = await api('/settings'); } catch (e) { /* 瞬时错误继续等 */ }
    if (arrived(s)) {
      clearInterval(timer);
      const ls = s.settings.lastSync;
      const n = ls.lastWorkersCount == null ? (ls.workersCount == null ? null : ls.workersCount) : ls.lastWorkersCount;
      done('已同步（' + (ls.ua || '?') + ' · ' + (n == null ? '仅凭据（翻译器清单未推送）' : n + ' 个端点') + '）', null, ls.at || 0);
      return;
    }
    if (Date.now() > deadline) {
      clearInterval(timer);
      const st = (s && s.settings) || {};
      const pendingWorkers = !!(st.authRequest && st.authRequest.withWorkers === true);
      done(null, withWorkers && pendingWorkers
        ? '站点只刷新了 token，翻译器清单仍未推送（页面需开着且已登录）；端点池保持不变，可稍后重试「从站点导入翻译器」'
        : '未收到推送：确认站点页面已打开并且已登录', (st.lastSync && st.lastSync.at) || 0);
    }
  }, 1500);
}

// 项目页：提交后回读校验（站点已提交译文 mode=zh vs 本地 txt，逐章比对）+ 断点状态
function openLgReadbackPanel(card, bookKey, preset = {}) {
  const box = card.querySelector('.proj-detail');
  box.style.display = 'block';
  box.innerHTML = '';
  const state = { txtPath: preset.txtPath || '', manifestPath: preset.manifestPath || (LG_LAST[bookKey] || {}).manifestFile || '' };
  const mkRow = () => { const row = document.createElement('div'); row.style.cssText = 'margin:4px 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap'; return row; };
  const head = document.createElement('div');
  head.innerHTML = '<b>回读校验</b><span class="muted">：把站点已提交的整本译文拉回来（mode=zh），与本地 txt 逐章比对；站点标题与本地译名不同译法也能对上（按块序 + 非空行比对）</span>';
  const txtRow = mkRow();
  const txtLabel = document.createElement('span'); txtLabel.textContent = '本地译文 txt：';
  const txtInput = document.createElement('input'); txtInput.type = 'file'; txtInput.accept = '.txt,.epub,.lg,text/plain';
  txtRow.append(txtLabel, txtInput);
  const epubHint = document.createElement('span'); epubHint.className = 'muted';
  epubHint.textContent = '也可选 .epub / .lg：daemon 会先按站点目录生成契约译文，再与站点回读比对';
  txtRow.append(epubHint);
  const rbAllowLabel = document.createElement('label'); rbAllowLabel.className = 'muted';
  const rbAllowInput = document.createElement('input'); rbAllowInput.type = 'checkbox';
  rbAllowLabel.append(rbAllowInput, document.createTextNode(' 允许工程来源与当前项目不一致（同书多站点）'));
  txtRow.append(rbAllowLabel);
  const mfRow = mkRow();
  const mfLabel = document.createElement('span'); mfLabel.textContent = '清单 json（可选）：';
  const mfInput = document.createElement('input'); mfInput.type = 'file'; mfInput.accept = '.json,application/json';
  const mfHint = document.createElement('span'); mfHint.className = 'muted';
  mfHint.textContent = state.manifestPath ? ('默认用本会话导出时的清单：' + state.manifestPath) : '不给清单也能比对（章节顺序取站点 TOC）；给了清单则契约格式（一行一段）的 txt 也能逐章切';
  mfRow.append(mfLabel, mfInput, mfHint);
  const opRow = mkRow();
  const runBtn = document.createElement('button'); runBtn.className = 'btn'; runBtn.textContent = '开始回读校验';
  const stateLine = document.createElement('span'); stateLine.className = 'muted';
  stateLine.textContent = '断点状态查询中…';
  opRow.append(runBtn, stateLine);
  const report = document.createElement('div'); report.className = 'muted';
  report.textContent = '选好本地译文 txt 后点「开始回读校验」。';
  box.append(head, txtRow, mfRow, opRow, report);
  api('/lg/import-state?book=' + encodeURIComponent(bookKey)).then((r) => {
    stateLine.textContent = (r && r.doneCount) ? ('断点：已提交 ' + r.doneCount + ' 章（' + new Date(r.updatedAt || 0).toLocaleString() + '）') : '断点：无（还没提交过）';
  }).catch(() => { stateLine.textContent = ''; });
  runBtn.addEventListener('click', async () => {
    try {
      const txtFile = txtInput.files && txtInput.files[0];
      if (!txtFile && !state.txtPath) { toast('请先选择本地译文 txt / EPUB / .lg', true); return; }
      runBtn.disabled = true;
      report.textContent = '上传并启动…';
      const uploadFile = async (file) => {
        if (/.(epub|lg)$/i.test(file.name)) {
          const r = await rawUpload(file);
          return r.path;
        }
        const text = await file.text();
        const r = await post('/lg/upload', { filename: file.name, content: text });
        return r.path;
      };
      if (txtFile) state.txtPath = await uploadFile(txtFile);
      const mfFile = mfInput.files && mfInput.files[0];
      if (mfFile) state.manifestPath = await uploadFile(mfFile);
      // EPUB / .lg：先让 daemon 生成回读全书清单（校验端点顺带落盘）
      if (/.(epub|lg)$/i.test(state.txtPath)) {
        const prep = await post('/lg/verify', { bookKey, txtPath: state.txtPath, allowBookMismatch: rbAllowInput.checked });
        if (prep.globalError || !prep.txtPath) { report.textContent = '转换失败：' + (prep.globalError || '未知错误'); runBtn.disabled = false; return; }
        state.txtPath = prep.readbackTxtPath || prep.txtPath;
        state.manifestPath = prep.readbackManifestPath || prep.manifestPath;
      }
      const r = await post('/run', { bookKey, job: 'lg-readback', options: { txtPath: state.txtPath, manifestPath: state.manifestPath || '' } });
      report.textContent = '已入队 lg-readback #' + r.id + '，等待执行…';
      toast('已入队 lg-readback（#' + r.id + '）');
      const timer = setInterval(async () => {
        try {
          const st = await api('/status');
          const item = (st.queue || []).find((x) => x.id === r.id);
          if (!item) { report.textContent = '队列已滚动出最近 20 条；完整结果看「任务」页最近 run。'; clearInterval(timer); runBtn.disabled = false; return; }
          const p = item.progress || null;
          let html = '<div><b>lg-readback #' + r.id + ' · ' + esc(item.state) + '</b> ' + (p && p.message ? esc(p.message) : '') + '</div>';
          if (item.stats && (item.state === 'done' || item.state === 'failed')) {
            const s = item.stats;
            if (Array.isArray(s.mismatches)) {
              const rows = s.mismatches.map((m) => '<div><span class="bad">✗</span> ' + esc(m.title || m.chapterId) +
                '（本地 ' + m.localLines + ' 行 / 站点 ' + m.siteLines + ' 行，命中 ' + m.hits + '）' +
                (m.first ? ' · 首差第 ' + m.first.line + ' 行：' + esc(String(m.first.local).slice(0, 40)) + ' ↔ ' + esc(String(m.first.site).slice(0, 40)) : '') + '</div>').join('');
              html += '<div><b>' + (s.ok === s.total ? '<span class="ok">回读：' + s.ok + '/' + s.total + ' 章一致</span>' : '回读：' + s.ok + '/' + s.total + ' 章一致') + '</b>' +
                (s.kanaLines ? ' · 站点侧假名残留 ' + s.kanaLines + ' 行' : '') + '</div>' + rows;
            } else if (s.error) {
              html += '<div class="bad">' + esc(s.error) + '</div>';
            }
          }
          report.innerHTML = html;
          if (item.state === 'done' || item.state === 'failed') { clearInterval(timer); runBtn.disabled = false; refresh(); }
        } catch (e) { report.textContent = '进度查询失败：' + e.message; }
      }, 1000);
    } catch (e) { report.textContent = '启动失败：' + e.message; runBtn.disabled = false; }
  });
}
function openLgImportPanel(card, bookKey) {
  const box = card.querySelector('.proj-detail');
  box.style.display = 'block';
  box.innerHTML = '';
  const state = { txtPath: '', manifestPath: (LG_LAST[bookKey] || {}).manifestFile || '', isPack: false, readbackTxtPath: '', readbackManifestPath: '' };
  const mkRow = () => { const row = document.createElement('div'); row.style.cssText = 'margin:4px 0; display:flex; gap:8px; align-items:center; flex-wrap:wrap'; return row; };
  // 结果 txt / EPUB / .lg（二选一：选了包文件就不需要清单，daemon 按站点目录自动生成契约 txt + manifest）
  const txtRow = mkRow();
  const txtLabel = document.createElement('span'); txtLabel.textContent = 'LG 结果 txt：';
  const txtInput = document.createElement('input'); txtInput.type = 'file'; txtInput.accept = '.txt,.epub,.lg,text/plain';
  txtRow.append(txtLabel, txtInput);
  const epubHint = document.createElement('span'); epubHint.className = 'muted';
  epubHint.textContent = '也可选 .epub / .lg（daemon 解析并与站点章节/段落自动对齐，无需清单）';
  txtRow.append(epubHint);
  // 同书多站点（kakuyomu 原站 / novelup 转载）时，.lg 的 remote_source 必然与当前项目不同：
  // 默认硬拒防选错工程，勾选后按当前项目站点目录/原文对齐（对不上的章照样跳过）。
  const allowLabel = document.createElement('label'); allowLabel.className = 'muted';
  const allowInput = document.createElement('input'); allowInput.type = 'checkbox';
  allowLabel.append(allowInput, document.createTextNode(' 允许工程来源与当前项目不一致（同书多站点）'));
  txtRow.append(allowLabel);
  // 清单
  const mfRow = mkRow();
  const mfLabel = document.createElement('span'); mfLabel.textContent = '清单 json：';
  const mfInput = document.createElement('input'); mfInput.type = 'file'; mfInput.accept = '.json,application/json';
  const mfHint = document.createElement('span'); mfHint.className = 'muted';
  mfHint.textContent = state.manifestPath
    ? ('默认用本会话导出时的清单：' + state.manifestPath + '（可另选覆盖）')
    : '未记住清单，请选择导出时生成的 .manifest.json（站点「下载原文」经 LG 翻译的 txt 也可直接选，会按站点格式自动对齐）';
  mfRow.append(mfLabel, mfInput, mfHint);
  const setPackMode = (on) => {
    state.isPack = on;
    mfInput.disabled = on;
    mfLabel.style.opacity = on ? '0.4' : '1';
    mfHint.textContent = on
      ? 'EPUB / .lg 模式：不需要清单（daemon 生成），忽略此处选择'
      : (state.manifestPath
        ? ('默认用本会话导出时的清单：' + state.manifestPath + '（可另选覆盖）')
        : '未记住清单，请选择导出时生成的 .manifest.json（站点「下载原文」经 LG 翻译的 txt 也可直接选，会按站点格式自动对齐）');
  };
  txtInput.addEventListener('change', () => {
    const f = txtInput.files && txtInput.files[0];
    setPackMode(!!f && /.(epub|lg)$/i.test(f.name));
  });
  // 操作行
  const opRow = mkRow();
  const verifyBtn = document.createElement('button'); verifyBtn.className = 'btn'; verifyBtn.textContent = '校验';
  const limitLabel = document.createElement('span'); limitLabel.textContent = '限章数';
  const limitInput = document.createElement('input'); limitInput.type = 'number'; limitInput.min = '0'; limitInput.value = '0';
  const applyBtn = document.createElement('button'); applyBtn.className = 'btn'; applyBtn.textContent = '提交通过章'; applyBtn.disabled = true;
  const readbackBtn = document.createElement('button'); readbackBtn.className = 'btn ghost'; readbackBtn.textContent = '回读校验';
  opRow.append(verifyBtn, limitLabel, limitInput, applyBtn, readbackBtn);
  const report = document.createElement('div'); report.className = 'muted';
  report.textContent = '选好文件后点「校验」：逐章核对行数/空行模式/源 sha1，再决定提交。站点「下载原文」经 LG 翻译的整本 txt（含 # 标题行）会自动识别并对齐。注意：提交会覆盖站点现有译文。';
  box.append(txtRow, mfRow, opRow, report);
  const uploadFile = async (file) => {
    if (/.(epub|lg)$/i.test(file.name)) {
      const r = await rawUpload(file);
      return r.path;
    }
    const text = await file.text();
    const r = await post('/lg/upload', { filename: file.name, content: text });
    return r.path;
  };
  verifyBtn.addEventListener('click', async () => {
    try {
      const txtFile = txtInput.files && txtInput.files[0];
      if (!txtFile) { toast('请先选择 LG 结果 txt 或 EPUB / .lg', true); return; }
      report.textContent = '上传并校验中…';
      state.txtPath = await uploadFile(txtFile);
      const mfFile = mfInput.files && mfInput.files[0];
      if (mfFile && !state.isPack) state.manifestPath = await uploadFile(mfFile);
      const v = await post('/lg/verify', { bookKey, txtPath: state.txtPath, manifestPath: state.isPack ? undefined : (state.manifestPath || undefined), allowBookMismatch: state.isPack && allowInput.checked });
      // EPUB / .lg：daemon 会生成两份文件——导入用契约 txt（只含可提交章）+ 回读用全书清单（跳过章补站点现有译文）
      if (state.isPack) {
        if (v.txtPath) state.txtPath = v.txtPath;
        if (v.manifestPath) state.manifestPath = v.manifestPath;
        state.readbackTxtPath = v.readbackTxtPath || '';
        state.readbackManifestPath = v.readbackManifestPath || '';
      }
      if (v.globalError) {
        applyBtn.disabled = true;
        report.innerHTML = '<div class="bad">' + esc(v.globalError) + '</div>' +
          (v.convertError ? '<div class="muted">站点格式自动对齐失败：' + esc(v.convertError) + '（代理链路抖动时可稍后重试「校验」）</div>' : '') +
          '<div class="muted">结果 ' + v.linesIn + ' 行 / 清单 ' + v.linesTotal + ' 行</div>';
        return;
      }
      const rows = (v.chapters || []).map((c) =>
        '<div>' + (c.ok ? '<span class="ok">✓</span>' : (c.status === 'fetch' ? '<span style="color:#8a5a00">⚠</span>' : '<span class="bad">✗</span>')) + ' ' +
        esc(c.title || c.chapterId) + '（' + c.count + ' 段）' + (c.ok ? '' : '：' + esc(c.reason)) + '</div>').join('');
      const convNote = v.converted ? ('<div class="muted">↻ ' + esc(v.convertNote || '已识别文件格式并自动对齐') + '</div>') : '';
      const diag = v.diagnostics
        ? (v.diagnostics.projectItems != null
          ? ('<div class="muted">.lg 诊断：条目 ' + v.diagnostics.projectItems + ' / 已译 ' + v.diagnostics.projectProcessed +
            (v.diagnostics.projectDuplicatedResolved ? '（复用同文 ' + v.diagnostics.projectDuplicatedResolved + '）' : '') +
            ' · 站点 ' + v.diagnostics.siteChapters + ' 章 · 按' + esc(v.diagnostics.alignSource || '') + '对齐 · 无译文自动跳过 ' + ((v.diagnostics.missing || []).length) + ' 章' +
            (v.diagnostics.readbackFilled ? ' · 回读补站点旧译 ' + v.diagnostics.readbackFilled + ' 章' : '') +
            (v.diagnostics.readbackMarkers ? ' · 回读用缺失标记 ' + v.diagnostics.readbackMarkers + ' 章' : '') +
            (v.cached ? '（本次命中转换缓存）' : '') + '</div>')
          : ('<div class="muted">EPUB 诊断：条目 ' + v.diagnostics.epubItems + ' / 站点 ' + v.diagnostics.siteItems +
            ' · 对齐 ' + v.diagnostics.paired + ' 章 · 保留站点旧译 ' + v.diagnostics.keptSiteTotal + ' 段 · 并段 ' + v.diagnostics.mergedTotal + ' 段' +
            (v.cached ? '（本次命中转换缓存）' : '') + '</div>'))
        : '';
      const authNote = v.needAuth ? '<div class="bad">凭据失效（401）：点「重新同步凭据」后再校验/提交</div>' : '';
      const vConn = (v.fetchFailed || []).length;
      const vMis = v.mismatchCount != null ? v.mismatchCount : Math.max(0, v.total - v.okCount - vConn);
      report.innerHTML = convNote + diag + authNote + '<div><b>校验：' + v.okCount + '/' + v.total + ' 章通过 · 内容不符 ' + vMis +
        (vConn ? ' · 连接失败 ' + vConn + (v.fetchRounds ? '（已重试 ' + v.fetchRounds + ' 轮）' : '') : '') +
        ' · 疑似未翻 ' + v.untranslated + ' 行</b>（' + esc(v.note) + '）</div>' + rows;
      applyBtn.disabled = !(v.okCount > 0);
      toast('校验完成：' + v.okCount + '/' + v.total + ' 章通过');
    } catch (e) { report.textContent = '校验失败：' + e.message; applyBtn.disabled = true; }
  });
  // 提交（applyBtn 与 need-auth 后的「继续提交」共用；断点续跑由 daemon 侧按内容 sha 自动跳过已完成章）
  const submitImport = async () => {
    const limit = Math.max(0, Number(limitInput.value) || 0);
    try {
      const r = await post('/run', { bookKey, job: 'lg-import', options: { txtPath: state.txtPath, manifestPath: state.manifestPath, limit } });
      applyBtn.disabled = true;
      const progressBox = document.createElement('div');
      progressBox.style.cssText = 'margin-top:6px; border-top:1px dashed var(--border); padding-top:6px';
      progressBox.textContent = '已入队 lg-import #' + r.id + '，等待执行…';
      box.appendChild(progressBox);
      toast('已入队 lg-import（#' + r.id + '）');
      const timer = setInterval(async () => {
        try {
          const st = await api('/status');
          const item = (st.queue || []).find((x) => x.id === r.id);
          if (!item) { progressBox.textContent = '队列已滚动出最近 20 条；完整结果看「任务」页最近 run。'; clearInterval(timer); return; }
          const p = item.progress || null;
          const head = 'lg-import #' + r.id + ' · ' + esc(item.state);
          if (item.state === 'queued') { progressBox.innerHTML = head + '（排队中）'; return; }
          let body = '';
          let needAuth = false;
          if (p) {
            if (p.phase === 'verify') body = esc(p.message || '校验中…');
            else if (p.phase === 'apply') body = esc(p.message || '提交中…') + (p.failed ? ' · 失败 ' + p.failed : '');
            else if (p.phase === 'done') body = esc(p.message || '完成');
            else if (p.phase === 'need-auth') { body = '<span class="bad">' + esc(p.message || '凭据失效') + '</span>'; needAuth = true; }
            else if (p.phase === 'error') body = '<span class="bad">' + esc(p.message || '失败') + '</span>';
          }
          let results = '';
          if ((item.state === 'done' || item.state === 'failed') && item.stats) {
            const s = item.stats;
            const list = (s.results || []).map((x) =>
              '<div>' + (x.status === 'uploaded' ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>') + ' ' +
              esc(x.title || x.chapterId) + (x.status === 'uploaded' ? '（' + x.count + ' 段）' : '：' + esc(x.error || '')) + '</div>').join('');
            const connCount = ((s.fetchFailed && s.fetchFailed.count) || 0) + ((s.uploadFetchFailed && s.uploadFetchFailed.count) || 0);
            const mismatch = s.mismatch != null ? s.mismatch : Math.max(0, (s.total - s.ok) - connCount);
            // 连接失败的章单列（⚠）：原因写清是网络/代理问题，别和「内容不符」混在一张表里
            const connRows = [
              ...(((s.fetchFailed && s.fetchFailed.chapters) || [])),
              ...(((s.uploadFetchFailed && s.uploadFetchFailed.chapters) || [])),
            ].slice(0, 20).map((x) =>
              '<div><span style="color:#8a5a00">⚠</span> ' + esc(x.title || x.chapterId) + '：' + esc(x.reason || x.error || '') + '</div>').join('');
            results = '<div>上传 ' + s.uploaded + ' · 失败 ' + s.failed + ' · 断点跳过 ' + (s.skipped || 0) + ' · 内容不符 ' + mismatch + (connCount ? ' · 连接失败 ' + connCount : '') + ' · 疑似未翻 ' + s.untranslated + ' 行</div>' + connRows + list;
          }
          progressBox.innerHTML = '<div><b>' + head + '</b> ' + body + '</div>' + results;
          if (needAuth) {
            // 断点续跑入口：先同步凭据，再点「继续提交」（已完成章由断点自动跳过）
            if (!progressBox.querySelector('[data-lg-resume]')) {
              const resumeBtn = document.createElement('button');
              resumeBtn.className = 'btn';
              resumeBtn.dataset.lgResume = '1';
              resumeBtn.textContent = '继续提交（跳过已完成章）';
              resumeBtn.addEventListener('click', () => { progressBox.remove(); submitImport(); });
              const syncBtn = document.createElement('button');
              syncBtn.className = 'btn ghost';
              syncBtn.textContent = '重新同步凭据';
              syncBtn.style.marginLeft = '6px';
              syncBtn.addEventListener('click', () => requestTokenSync({ btn: syncBtn, label: '重新同步凭据' }));
              progressBox.append(resumeBtn, syncBtn);
            }
          }
          if (item.state === 'done' || item.state === 'failed') {
            clearInterval(timer);
            if (!needAuth) refresh();   // need-auth 时保留面板（里面有「继续提交」按钮）
          }
        } catch (e) { progressBox.textContent = '进度查询失败：' + e.message; }
      }, 1000);
    } catch (e) { toast(e.message, true); applyBtn.disabled = false; }
  };
  applyBtn.addEventListener('click', () => { submitImport(); });
  readbackBtn.addEventListener('click', () => openLgReadbackPanel(card, bookKey, {
    txtPath: state.readbackTxtPath || state.txtPath,
    manifestPath: state.readbackManifestPath || state.manifestPath,
  }));
}
async function toggleProjectDetail(card) {
  const box = card.querySelector('.proj-detail');
  if (!box) return;
  if (box.style.display !== 'none') { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.textContent = '加载详情…';
  const key = card.dataset.pk;
  const fallback = (v) => v;
  const prog = await api('/progress?book=' + encodeURIComponent(key)).catch(() => null);
  const rules = await api('/rules?book=' + encodeURIComponent(key)).catch(() => null);
  const sessions = await api('/agent/sessions').catch(() => null);
  const warnings = await api('/warnings?book=' + encodeURIComponent(key) + '&limit=20').catch(() => null);
  const rows = (prog && prog.progress) || [];
  const byState = {};
  rows.forEach((p) => { byState[p.state] = (byState[p.state] || 0) + 1; });
  const ruleCount = ((rules && rules.rules) || []).filter((r) => (r.bookKey || '') === key).length;
  const sessList = ((sessions && sessions.sessions) || []).filter((x) => (x.bookKey || '') === key);
  const recent = (STATE.runs || []).filter((r) => r.bookKey === key).slice(0, 3)
    .map((r) => esc(r.job + '/' + r.state)).join('、') || '—';
  const warnSummary = (warnings && warnings.summary) || null;
  const warnRows = (warnings && warnings.warnings) || [];
  const warnLine = warnSummary && warnSummary.total > 0
    ? '<div>质检警告 ' + warnSummary.total + ' 条（' + Object.entries(warnSummary.counts).map(([c, n]) => esc(c) + ' ' + n).join(' / ') + '）'
      + (warnSummary.at ? ' · ' + new Date(warnSummary.at).toLocaleString() : '') + '</div>'
    : '<div class="muted">质检警告：暂无（跑一次「派发任务 → 质检 check」后更新）</div>';
  box.innerHTML =
    '<div>进度：' + rows.length + ' 章' + (Object.keys(byState).length ? '（' + Object.keys(byState).map((s) => esc(s) + ' ' + byState[s]).join(' / ') + '）' : '') + ' · 最近 run：' + recent + '</div>' +
    '<div>本项目规则覆盖 ' + ruleCount + ' 条 · 助手会话 ' + sessList.length + ' 个</div>' +
    warnLine +
    (warnRows.length ? '<table><tr><th>章节</th><th>行</th><th>码</th><th>细节</th></tr>' +
      warnRows.slice(0, 20).map((w) => '<tr><td>' + esc(w.chapterId) + '</td><td>' + w.lineNo + '</td><td>' + esc(w.code) + '</td><td class="muted">' + esc(w.detail || '') + '</td></tr>').join('') + '</table>' : '') +
    (sessList.length ? '<div>' + sessList.slice(0, 5).map((x) => '<span class="sess-row" data-jumpsess="' + esc(x.id) + '" style="display:inline-block;padding:2px 8px">' + esc(String(x.title || x.id).slice(0, 20)) + '</span>').join(' ') + '</div>' : '') +
    '<div class="muted">进度明细（前 8）：</div>' +
    '<table><tr><th>章节</th><th>状态</th><th>glossaryUuid</th></tr>' +
    rows.slice(0, 8).map((p) => '<tr><td>' + esc(p.chapterKey) + '</td><td>' + esc(p.state) + '</td><td class="muted">' + esc(p.glossaryUuid || '—') + '</td></tr>').join('') + '</table>' +
    (rows.length > 8 ? '<div class="muted">…其余 ' + (rows.length - 8) + ' 章略</div>' : '');
  box.querySelectorAll('[data-jumpsess]').forEach((el) => el.addEventListener('click', () => {
    document.querySelector('#side-nav button[data-tab=agent]').click();
    agentSetSession(el.dataset.jumpsess);
  }));
}

// ---- 端点卡片（设置页可编辑；key 只回显掩码，留空 = 服务器按 id 沿用原 key） ----
// 所有控件靠 data-f 认身份，不用 children 下标——加控件不会串位。
let POOL_PROFILES = [];
// 端点池有未保存改动时，切到设置页不重新拉取（否则会冲掉正在编辑的卡片）
let POOL_DIRTY = false;
const profileById = (id) => POOL_PROFILES.find((p) => p.id === (id || '')) || POOL_PROFILES[0] || { id: '', label: '默认', fields: [], endpoint: '' };

function workerCard(container, w) {
  const init = w || {};
  const card = document.createElement('div');
  card.className = 'pool-card' + (init.off ? ' off' : '');
  if (init.id) card.dataset.id = init.id;
  const profileId = (init.profile && init.profile.id) || '';
  const values = (init.profile && init.profile.values) || {};

  const mkLabel = (text, control) => {
    const lb = document.createElement('label');
    if (text) { const sp = document.createElement('span'); sp.textContent = text; lb.appendChild(sp); }
    lb.appendChild(control);
    return lb;
  };
  const mkSel = (f, items, value) => {
    const s = document.createElement('select');
    s.dataset.f = f;
    for (const it of items) {
      const op = document.createElement('option');
      op.value = it.value;
      op.textContent = it.label;
      if (String(it.value) === String(value)) op.selected = true;
      s.appendChild(op);
    }
    return s;
  };
  const mkInput = (f, ph, val, type) => {
    const i = document.createElement('input');
    i.type = type || 'text';
    i.dataset.f = f;
    i.placeholder = ph;
    if (val != null) i.value = val;
    return i;
  };

  // 标题行：显示名称(=id) + 启用 + 改名 + 删。标题显示 id 而不是模型：id 才是选择/停用的关联键，
  // 也和站点 GPT 工作区的「显示名称」一致；新建时默认拿模型名当 id。
  const isNew = !init.id;
  const head = document.createElement('div');
  head.className = 'pool-head';
  const name = document.createElement('span');
  name.className = 'pool-name';
  name.textContent = init.id || init.model || '(未命名)';
  const on = document.createElement('input');
  on.type = 'checkbox';
  on.dataset.f = 'on';
  on.checked = !init.off;
  const spacer = document.createElement('span');
  spacer.className = 'pool-spacer';
  const test = document.createElement('button');
  test.className = 'btn ghost';
  test.textContent = '测试';
  test.title = '直发一次 ping（未保存/停用/池外的端点也能测，当前表单值即发即测）';
  const rename = document.createElement('button');
  rename.className = 'btn ghost';
  rename.textContent = '改名';
  rename.title = '显示名称是端点的关联键：改名会同步迁移停用状态与翻译/Agent/工作区选择';
  rename.disabled = isNew;
  rename.addEventListener('click', async () => {
    const from = card.dataset.id;
    if (!from) return;
    if (POOL_DIRTY) { toast('端点池有未保存改动：先「保存端点池」再改名（改名会重载整池）', true); return; }
    const input = prompt('显示名称（翻译/Agent/工作区的选择会跟着迁移）', from);
    if (input == null) return;
    const to = input.trim();
    if (!to || to === from) return;
    if (to.length > 200) { toast('名称最长 200 字', true); return; }
    rename.disabled = true;
    try {
      await post('/settings/rename-worker', { from: from, to: to });
      card.dataset.id = to;
      name.textContent = to;
      POOL_DIRTY = false;
      toast('已改名：' + from + ' → ' + to + '（选择与停用态已迁移）');
      loadSettings();
    } catch (e) { toast(e.message, true); rename.disabled = false; }
  });
  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = '删';
  del.addEventListener('click', () => { card.remove(); POOL_DIRTY = true; });
  head.append(name, mkLabel('启用', on));
  if (init.role) {
    const role = document.createElement('span');
    role.className = 'pool-badge';
    role.textContent = init.role;
    head.appendChild(role);
  }
  head.append(spacer, rename, test, del);
  card.appendChild(head);

  // 观测：协议 + 两个调度器的请求/失败/最近使用（控制台只读，端点池仍是唯一编辑处）
  const stats = document.createElement('div');
  stats.className = 'muted';
  const fmtStats = (b) => (b
    ? ('请求 ' + (b.requests || 0) + ' / 失败 ' + (b.failures || 0) + (b.lastAt ? ' / 最近 ' + new Date(b.lastAt).toLocaleTimeString() : '') + (b.coolingMs > 0 ? ' / 冷却 ' + Math.ceil(b.coolingMs / 1000) + 's' : ''))
    : '未使用');
  stats.textContent = '协议 ' + (init.protocol || '—') + ' · 翻译 ' + fmtStats(init.translate) + ' · Agent ' + fmtStats(init.agent);
  card.appendChild(stats);
  const testOut = document.createElement('div');
  testOut.className = 'muted';
  testOut.dataset.f = 'testOut';
  card.appendChild(testOut);
  test.addEventListener('click', async () => {
    test.disabled = true;
    testOut.textContent = '测试中…';
    try {
      // 未保存的新卡片：拿当前表单值内联直测（服务端不查池）；已保存的按 id 测
      let r;
      if (card.dataset.id) {
        r = await post('/workspace/test-worker', { id: card.dataset.id });
      } else {
        const vals = {};
        for (const el of Array.from(card.querySelectorAll('[data-f^="pvalue:"]'))) vals[el.dataset.f.slice(7)] = el.value;
        r = await post('/workspace/test-worker', {
          worker: {
            id: '',
            model: (card.querySelector('[data-f="model"]') || {}).value || '',
            endpoint: (card.querySelector('[data-f="endpoint"]') || {}).value || '',
            key: (card.querySelector('[data-f="key"]') || {}).value || '',
            profile: { id: (card.querySelector('[data-f="profile"]') || {}).value || '', values: vals },
          },
        });
      }
      if (r.ok) testOut.innerHTML = '<span class="ok">通过</span> · ' + esc(r.model || '') + ' · ' + esc(r.protocol || '') + ' · ' + (Number(r.latencyMs) || 0) + 'ms · ' + esc(String(r.content || '').slice(0, 60));
      else testOut.innerHTML = '<span class="bad">失败：' + esc(r.error || '未知错误') + '</span>';
    } catch (e) {
      testOut.innerHTML = '<span class="bad">失败：' + esc(e.message || '未知错误') + '</span>';
    }
    test.disabled = false;
  });

  // 字段行：接口格式 → 该格式露出的参数 → 并发 → 端点 → 模型 → key
  const fields = document.createElement('div');
  fields.className = 'pool-fields';
  const profileSel = mkSel('profile', POOL_PROFILES.map((p) => ({ value: p.id, label: p.label })), profileId);
  const extra = document.createElement('span');
  extra.dataset.f = 'profileFields';
  const conc = mkInput('concurrency', '', init.concurrency || 1, 'number');
  conc.min = '1';
  conc.max = '100';
  conc.style.width = '64px';
  conc.title = '仅记录；实际并发由下面的「翻译设置 / Agent 设置」决定';
  const endpoint = mkInput('endpoint', profileById(profileId).endpoint || 'https://…', init.endpoint, 'text');
  const model = mkInput('model', 'model 名', init.model, 'text');
  const key = mkInput('key', init.key ? '保持 ' + init.key : '新 key', '', 'password');
  const preserve = document.createElement('input');
  preserve.type = 'checkbox';
  preserve.dataset.f = 'preserve';
  preserve.checked = Boolean(init.endpoint);
  preserve.title = '勾上以后切换接口格式不会重写端点';
  fields.append(mkLabel('接口格式', profileSel), extra, mkLabel('并发', conc), mkLabel('API端点', endpoint), mkLabel('模型', model), mkLabel('Key', key), mkLabel('保持端点', preserve));
  card.appendChild(fields);

  const paintExtra = () => {
    const p = profileById(profileSel.value);
    extra.innerHTML = '';
    for (const f of (p.fields || [])) {
      if (f.type !== 'select') continue;
      const sel = mkSel('pvalue:' + f.key, f.options, values[f.key]);
      if (f.key === 'thinking_format') sel.title = '自动识别按 API 端点与模型名选择；识别不准时可强制指定';
      extra.appendChild(mkLabel(f.label, sel));
    }
    if (!endpoint.value.trim() && !preserve.checked) endpoint.value = p.endpoint || '';
  };
  profileSel.addEventListener('change', () => {
    if (!preserve.checked) endpoint.value = profileById(profileSel.value).endpoint || '';
    paintExtra();
  });
  endpoint.addEventListener('input', () => { preserve.checked = true; });
  model.addEventListener('input', () => {
    if (!isNew) return;
    name.textContent = model.value || '(未命名)';   // 新建时 id 默认跟模型名走
    card.dataset.id = model.value.trim();
  });
  on.addEventListener('change', () => { card.classList.toggle('off', !on.checked); POOL_DIRTY = true; });
  card.addEventListener('input', () => { POOL_DIRTY = true; });
  paintExtra();

  container.appendChild(card);
  return card;
}

function collectWorkers(container) {
  return Array.from(container.children).map((card, i) => {
    const get = (f) => card.querySelector('[data-f="' + f + '"]');
    const psel = get('profile');
    const vals = {};
    for (const el of Array.from(card.querySelectorAll('[data-f^="pvalue:"]'))) {
      vals[el.dataset.f.slice(7)] = el.value;
    }
    const onEl = get('on');
    const modelEl = get('model');
    const epEl = get('endpoint');
    const keyEl = get('key');
    const concEl = get('concurrency');
    return {
      id: card.dataset.id || ('w' + i),
      model: modelEl ? modelEl.value.trim() : '',
      endpoint: epEl ? epEl.value.trim() : '',
      key: keyEl ? keyEl.value : '',
      concurrency: Math.max(1, Math.min(100, parseInt(concEl ? concEl.value : '1', 10) || 1)),
      profile: { id: psel ? psel.value : '', values: vals },
      off: onEl ? !onEl.checked : false,
    };
  }).filter((w) => w.endpoint);
}

// 端点下拉：只列启用项；没有「自动」——必须选一个，空池则禁用
function fillWorkerSelect(id, workers, selected) {
  const el = $(id);
  if (!el) return '';
  const list = (workers || []).filter((w) => !w.off);
  el.innerHTML = '';
  if (list.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '（端点池为空）';
    el.appendChild(o);
    el.disabled = true;
    return '';
  }
  el.disabled = false;
  list.forEach((w) => {
    const o = document.createElement('option');
    o.value = w.id;
    o.textContent = w.model ? w.id + '（' + w.model + '）' : w.id;
    el.appendChild(o);
  });
  const hit = list.some((w) => w.id === selected) ? selected : list[0].id;
  el.value = hit;
  return hit;
}

function wsFmtTime(ms) {
  return ms ? new Date(Number(ms)).toLocaleString() : '—';
}
function renderAuthSettings(auth) {
  if (!auth) return;
  const auto = $('auth-auto');
  if (auto) auto.checked = auth.autoRefresh !== false;
  const user = $('auth-username');
  if (user && document.activeElement !== user) user.value = auth.username || '';
  const badge = $('auth-state-badge');
  if (badge) {
    badge.textContent = auth.configured ? '已配置' : '未配置';
    badge.className = auth.configured ? 'ok' : 'bad';
  }
  const bits = [
    auth.configured ? '已配置' : '未配置',
    auth.passwordSet ? '密码已保存' : '密码未保存',
    auth.tokenSet ? 'token 有效至 ' + wsFmtTime(auth.tokenExp) : '无 access token',
    auth.tokenSource ? '来源 ' + auth.tokenSource : '',
    auth.lastRefreshAt ? '上次刷新 ' + wsFmtTime(auth.lastRefreshAt) : '',
    (auth.autoRefresh === false ? '自动续期已关' : '自动续期已开'),
    auth.lastError ? '错误：' + auth.lastError : '',
  ].filter(Boolean);
  const info = $('auth-info');
  if (info) info.textContent = bits.join(' · ');
}
function renderCrawlerSettings(cr) {
  if (!cr) return;
  const pathEl = $('crawler-path');
  if (pathEl && document.activeElement !== pathEl) pathEl.value = cr.modulePath || '';
  const tr = $('crawler-transport');
  if (tr && cr.transport) tr.value = cr.transport;
  const bits = [
    cr.loaded ? '解析器已加载（' + ((cr.providers || []).length) + ' 源站）' : '解析器未加载',
    '传输 ' + (cr.effectiveTransport || cr.transport || 'auto'),
    cr.addonConnected ? 'Addon 已连接' + (cr.addonVersion ? ' v' + cr.addonVersion : '') : 'Addon 未连接（打开 n.novelia.cc 可启用浏览器通道）',
    cr.loadedAt ? '加载于 ' + wsFmtTime(cr.loadedAt) : '',
    cr.lastError ? '错误：' + cr.lastError : '',
  ].filter(Boolean);
  const info = $('crawler-info');
  if (info) info.textContent = bits.join(' · ');
}
async function loadSettings() {
  try {
    const s = await api('/settings');
    const llm = (s.settings && s.settings.llm) || {};
    $('llm-max').value = llm.maxInFlight != null ? llm.maxInFlight : 1;
    $('llm-rpm').value = llm.rpm || 0;
    $('llm-retries').value = llm.transportRetries != null ? llm.transportRetries : 3;
    $('llm-prompt').value = llm.maxPromptChars || 12000;
    $('llm-strict').checked = llm.strictPrompt === true;
    const agent = (s.settings && s.settings.agent) || {};
    $('ag-ctx').value = agent.maxContextTokens || 200000;
    $('ag-compact').value = agent.compactThresholdTokens || 120000;
    $('ag-keep').value = agent.keepRecentMessages || 12;
    $('ag-auto-mode').checked = agent.approvalMode === 'auto';
    $('ag-ask-default').checked = agent.questionDefaultFirst !== false;
    $('ag-steps').value = agent.maxSteps || 24;
    $('ag-toolmax').value = agent.toolResultMaxChars || 12000;
    const agLlm = agent.llm || {};
    $('ag-max').value = agLlm.maxInFlight != null ? agLlm.maxInFlight : 1;
    $('ag-rpm').value = agLlm.rpm || 0;
    $('ag-retries').value = agLlm.transportRetries != null ? agLlm.transportRetries : 3;
    $('ag-prompt').value = agLlm.maxPromptChars || 12000;
    $('ag-strict').checked = agLlm.strictPrompt === true;
    $('set-origin').value = (s.settings && s.settings.origin) || '';
    const serve = (s.settings && s.settings.serve) || {};
    $('conn-port').value = serve.port || 7331;
    $('conn-origins').value = (serve.origins || []).join('\\n');
    const ls = (s.settings && s.settings.lastSync) || null;
    $('conn-info').textContent = '当前监听 127.0.0.1:' + (serve.port || 7331) + ' · ' +
      (ls ? '上次同步 ' + new Date(ls.at).toLocaleString() + ' · ' + (ls.origin || '?') + ' · ' + (ls.ua || '?') +
        ' · ' + (ls.workersCount != null
          ? ls.workersCount + ' 个端点'
          : (ls.lastWorkersCount != null ? '仅凭据（上次清单 ' + ls.lastWorkersCount + ' 个）' : '仅凭据（翻译器清单未推送）')) +
        (ls.mode ? ' · ' + (ls.mode === 'auto' ? '自动' : '手动') : '')
        : '从未同步（站点页面点「Daemon 连接」，或开着页面等自动同步；自动同步只刷新凭据，翻译器清单要手动同步）');
    const px = (s.settings && s.settings.proxy) || {};
    $('proxy-enable').checked = px.enabled === true;
    $('proxy-url').value = px.url || '';
    $('proxy-noproxy').value = px.noProxy || '127.0.0.1,localhost,::1';
    $('proxy-curlfallback').checked = px.curlFallback !== false;
    $('proxy-info').textContent = px.enabled && px.url
      ? ('当前：经 ' + px.url + ' 出网 · 直连 ' + (px.noProxy || '—'))
      : '当前：全部直连（代理未启用）';
    const site = (s.settings && s.settings.site) || {};
    $('site-retries').value = site.retries == null ? 3 : site.retries;
    $('site-retries-info').textContent = '站点请求（抓原文/章节提交/术语表）传输层失败最多重试 ' + ($('site-retries').value) +
      ' 次——墙内走代理链路抖动大时可加档；整本抓取 167 章实测约 1/3 请求首发失败，3 次重试仍有零星章失败，8 次基本清零。';
    renderAuthSettings(s.settings && s.settings.auth);
    renderCrawlerSettings(s.settings && s.settings.crawler);
    const tx = (s.settings && s.settings.translate) || {};
    $('tx-ctx-before').value = tx.contextBefore == null ? 0 : tx.contextBefore;
    $('tx-ctx-after').value = tx.contextAfter == null ? 0 : tx.contextAfter;
    $('tx-ctx-info').textContent = (Number($('tx-ctx-before').value) > 0 || Number($('tx-ctx-after').value) > 0)
      ? '当前：上文 ' + ($('tx-ctx-before').value) + ' 行 / 下文 ' + ($('tx-ctx-after').value) + ' 行（0 = 关闭）。开启后段缓存键随上下文变化，已缓存的段会重译一次；上下文计入「提示词上限」，触上限就调大上限或减行数。'
      : '当前：关闭（0 行）。填 0 = 关闭（与旧行为逐字一致）。上文照 LinguaGacha 的「句末标点门槛」语义：从上一段末尾往前收以句末标点结尾的连续行，遇到不达标的行就停——所以有时一行都不带；下文是对称设计（LG 没有）。上下文行本身不会被翻译，只作语境提示。';
    const pool = s.settings.workers || [];
    const enabledCount = pool.filter((w) => !w.off).length;
    const offCount = pool.length - enabledCount;
    const sel = (s.settings && s.settings.selection) || {};
    const trId = fillWorkerSelect('llm-worker', pool, llm.workerId || sel.translate || '');
    const agId = fillWorkerSelect('ag-worker', pool, agLlm.workerId || sel.agent || '');
    $('cred').textContent = 'token：' + (s.settings.tokenSet ? '已同步' : '未同步') +
      ' · 端点池 ' + pool.length + ' 个（启用 ' + enabledCount +
      (offCount ? ' / 停用 ' + offCount : '') + '）' +
      ' · 翻译：' + (trId || '—') + ' · Agent：' + (agId || '—') +
      (s.settings.authRequest ? ' · 等待站点推送' : '');
    LAST_SYNC_AT = (ls && ls.at) || 0;   // 「从站点同步」按钮用它判断推送是否到达

    POOL_PROFILES = s.settings.workerProfiles || [];
    const bp = $('bulk-profile');
    const keepBulk = bp.value;
    bp.innerHTML = '';
    POOL_PROFILES.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.label;
      bp.appendChild(o);
    });
    if (POOL_PROFILES.some((p) => p.id === keepBulk)) bp.value = keepBulk;
    if (!$('bulk-endpoint').value.trim()) $('bulk-endpoint').placeholder = profileById(bp.value).endpoint || '';

    const listBox = $('pool-list');
    listBox.innerHTML = '';
    pool.forEach((w) => {
      const isTr = w.id === sel.translate;
      const isAg = w.id === sel.agent;
      const isWs = w.id === sel.workspaceOverride;
      const role = w.off ? '' : (isTr && isAg ? '翻译 + Agent' : (isTr ? '翻译端点' : (isAg ? 'Agent 端点' : (isWs ? '工作区端点' : ''))));
      workerCard(listBox, { ...w, role: role });
    });
    POOL_DIRTY = false;
    // 空池不塞占位卡（会被误当成一个端点保存）：提示单独一个元素，要新建点上面的按钮
    $('pool-empty').style.display = pool.length === 0 ? '' : 'none';
  } catch (e) { toast(e.message, true); }
}
$('pool-add').addEventListener('click', () => {
  $('pool-empty').style.display = 'none';
  workerCard($('pool-list'), null);
  POOL_DIRTY = true;
});
$('bulk-profile').addEventListener('change', () => {
  if (!$('bulk-endpoint').value.trim()) $('bulk-endpoint').value = profileById($('bulk-profile').value).endpoint || '';
});
$('bulk-endpoint').addEventListener('input', (e) => { if (e.target.value.trim()) $('bulk-hint').textContent = '端点已手工指定，生成后不会随接口格式变化'; });
$('pool-bulk-add').addEventListener('click', async () => {
  $('pool-empty').style.display = 'none';
  const pid = $('bulk-profile').value;
  const endpoint = $('bulk-endpoint').value.trim() || profileById(pid).endpoint || '';
  // 注意：UI_HTML 是模板字面量，正则里的 \/ 会被吃掉变除法 —— 这里一律用字符串判断
  if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://')) { toast('API端点不合法'); return; }
  const models = $('bulk-models').value.split('\\n').map((s) => s.trim()).filter(Boolean);
  const keys = $('bulk-keys').value.split('\\n').map((s) => s.trim()).filter(Boolean);
  if (!models.length) { toast('请至少输入一个模型'); return; }
  if (new Set(models).size !== models.length) { toast('存在重复的模型名'); return; }
  if (!keys.length) { toast('请至少输入一个 Key'); return; }
  if (new Set(keys).size !== keys.length) { toast('存在重复的 Key'); return; }
  const used = new Set(Array.from($('pool-list').children).map((c) => c.dataset.id || ''));
  const created = [];
  let n = 0;
  for (const model of models) {
    for (const key of keys) {
      let id = model;
      let suffix = 2;
      while (used.has(id)) id = model + ' (' + suffix++ + ')';
      used.add(id);
      const card = workerCard($('pool-list'), { id, model, endpoint, key, profile: { id: pid, values: {} }, off: false, concurrency: 1 });
      const ki = card.querySelector('[data-f="key"]');
      if (ki) ki.value = key;   // 明文只在页面内存里；保存后服务器换回掩码
      created.push(card);
      n += 1;
    }
  }
  $('bulk-hint').textContent = '已生成 ' + n + ' 个（自动测试中…），记得点「保存端点池」';
  POOL_DIRTY = true;
  toast('已添加 ' + n + ' 个端点，正在逐个测试');
  // 生成后逐个直发一次（用表单值内联测，不要求先保存），结果写在各自卡片的测试行
  let okCount = 0;
  for (const card of created) {
    const btn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent === '测试');
    if (!btn) continue;
    btn.click();
    const settled = await new Promise((res) => {
      let waited = 0;
      const timer = setInterval(() => {
        const out = card.querySelector('[data-f="testOut"]');
        const text = out ? out.textContent : '';
        if (text.indexOf('通过') === 0 || text.indexOf('失败：') === 0 || waited > 20000) {
          clearInterval(timer);
          res(text.indexOf('通过') === 0);
        }
        waited += 100;
      }, 100);
    });
    if (settled) okCount += 1;
  }
  $('bulk-hint').textContent = '已生成 ' + n + ' 个，测试通过 ' + okCount + ' / ' + n + '；记得点「保存端点池」';
});
$('pool-save').addEventListener('click', async () => {
  try {
    const list = collectWorkers($('pool-list'));
    // 整池保存：每一行都提交 true/false，重新勾选「启用」才能清掉旧的停用状态
    const off = {};
    for (const w of list) off[w.id] = w.off === true;
    await post('/settings', { workers: list, workerOff: off });
    POOL_DIRTY = false;
    toast('端点池已保存并生效');
    loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('ag-llm-save').addEventListener('click', async () => {
  try {
    await post('/settings', { agent: { llm: {
      workerId: $('ag-worker').value,
      maxInFlight: Math.max(0, Math.floor(Number($('ag-max').value) || 0)),
      rpm: Number($('ag-rpm').value) || 0,
      transportRetries: Number($('ag-retries').value) || 0,
      maxPromptChars: Number($('ag-prompt').value) || 12000,
      strictPrompt: $('ag-strict').checked,
    } } });
    toast('Agent 设置已保存并生效'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('settings-save').addEventListener('click', async () => {
  try {
    await post('/settings', { llm: {
      workerId: $('llm-worker').value,
      maxInFlight: Math.max(0, Math.floor(Number($('llm-max').value) || 0)),
      rpm: Number($('llm-rpm').value) || 0,
      transportRetries: Number($('llm-retries').value) || 0,
      maxPromptChars: Number($('llm-prompt').value) || 12000,
      strictPrompt: $('llm-strict').checked,
    } });
    toast('设置已保存并生效'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('agent-budget-save').addEventListener('click', async () => {
  try {
    await post('/settings', { agent: {
      approvalMode: $('ag-auto-mode').checked ? 'auto' : 'manual',
      questionDefaultFirst: $('ag-ask-default').checked,
      maxSteps: Number($('ag-steps').value) || 24,
      toolResultMaxChars: Number($('ag-toolmax').value) || 12000,
      maxContextTokens: Number($('ag-ctx').value) || 200000,
      compactThresholdTokens: Number($('ag-compact').value) || 120000,
      keepRecentMessages: Number($('ag-keep').value) || 12,
    } });
    const agAuto = $('agent-auto');
    if (agAuto) agAuto.checked = $('ag-auto-mode').checked;
    toast('助手参数已保存并生效');
  } catch (e) { toast(e.message, true); }
});
$('origin-save').addEventListener('click', async () => {
  try { await post('/settings', { origin: $('set-origin').value.trim() }); toast('origin 已保存'); } catch (e) { toast(e.message, true); }
});
$('conn-save').addEventListener('click', async () => {
  try {
    const origins = $('conn-origins').value.split('\\n').map((x) => x.trim()).filter(Boolean);
    await post('/settings', { serve: { port: Number($('conn-port').value) || 7331, origins } });
    toast('连接设置已保存（端口重启后生效）'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('token-save').addEventListener('click', async () => {
  try {
    const tok = $('set-token').value.trim();
    if (!tok) { toast('token 为空', true); return; }
    await post('/auth', { token: tok });
    $('set-token').value = '';
    toast('token 已保存'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('site-retries-save').addEventListener('click', async () => {
  try {
    const n = Math.max(0, Math.min(8, Math.floor(Number($('site-retries').value) || 0)));
    await post('/settings', { site: { retries: n } });
    toast('站点请求重试次数已保存（' + n + ' 次，立即生效）'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
// 自动续期开关：勾选/取消立即保存（不必再点「保存并登录」）
$('auth-auto').addEventListener('change', async () => {
  const on = $('auth-auto').checked;
  try {
    await post('/auth/config', { autoRefresh: on });
    toast('自动续期已' + (on ? '开启' : '关闭'));
  } catch (e) { toast(e.message, true); }
  loadSettings();
});
$('auth-login').addEventListener('click', async () => {
  try {
    const username = $('auth-username').value.trim();
    const password = $('auth-password').value;
    const r = await post('/auth/login', { username, password, autoRefresh: $('auth-auto').checked });
    $('auth-password').value = '';
    toast('登录成功 · token 有效至 ' + wsFmtTime(r.tokenExp));
    loadSettings();
  } catch (e) { toast(e.message, true); loadSettings(); }
});
$('auth-refresh').addEventListener('click', async () => {
  try {
    const r = await post('/auth/refresh', {});
    toast('已刷新 · token 有效至 ' + wsFmtTime(r.tokenExp));
    loadSettings();
  } catch (e) { toast(e.message, true); loadSettings(); }
});
$('auth-clear').addEventListener('click', async () => {
  try {
    await post('/auth/clear', {});
    $('auth-password').value = '';
    toast('已清除用户名/密码/refresh token（access token 未动）');
    loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('crawler-save').addEventListener('click', async () => {
  try {
    const r = await post('/crawler/config', {
      modulePath: $('crawler-path').value.trim(),
      transport: $('crawler-transport').value,
    });
    toast(r.crawler && r.crawler.loaded ? '爬虫已加载（' + (r.crawler.providers || []).length + ' 源站）' : '配置已保存，但爬虫未加载');
    loadSettings();
  } catch (e) { toast(e.message, true); loadSettings(); }
});
$('crawler-reload').addEventListener('click', async () => {
  try {
    const r = await post('/crawler/reload', {});
    toast(r.crawler && r.crawler.loaded ? '爬虫已重新加载' : '重新加载完成（仍未加载）');
    loadSettings();
  } catch (e) { toast(e.message, true); loadSettings(); }
});
$('tx-ctx-save').addEventListener('click', async () => {
  try {
    const clamp = (el) => Math.max(0, Math.min(20, Math.floor(Number(el.value) || 0)));
    const before = clamp($('tx-ctx-before'));
    const after = clamp($('tx-ctx-after'));
    await post('/settings', { translate: { contextBefore: before, contextAfter: after } });
    toast('翻译上下文已保存（上文 ' + before + ' 行 / 下文 ' + after + ' 行，下一轮翻译生效）'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('token-sync').addEventListener('click', () => requestTokenSync({ btn: $('token-sync'), hint: $('token-sync-hint') }));
$('pool-import-workers').addEventListener('click', () => requestTokenSync({
  btn: $('pool-import-workers'),
  hint: $('pool-import-hint'),
  label: '从站点导入翻译器',
  withWorkers: true,
}));
$('proxy-save').addEventListener('click', async () => {
  try {
    await post('/settings', { proxy: {
      enabled: $('proxy-enable').checked,
      url: $('proxy-url').value.trim(),
      noProxy: $('proxy-noproxy').value.trim(),
      curlFallback: $('proxy-curlfallback').checked,
    } });
    toast('代理设置已保存并生效'); loadSettings();
  } catch (e) { toast(e.message, true); }
});
$('proxy-test').addEventListener('click', async () => {
  try {
    $('proxy-info').textContent = '测试中…（直连 / 代理，各 8s 超时）';
    const r = await post('/proxy/test', { proxy: {
      enabled: true,
      url: $('proxy-url').value.trim(),
      noProxy: $('proxy-noproxy').value.trim(),
    } });
    const fmt = (x) => (x && x.ok) ? ('HTTP ' + x.status + ' · ' + x.ms + 'ms') : ('失败：' + ((x && x.error) || '未知'));
    $('proxy-info').textContent = '目标 ' + r.target + ' → 直连：' + fmt(r.direct) + ' ／ 代理：' + fmt(r.proxied);
  } catch (e) { toast(e.message, true); }
});

async function loadRules() {
  try {
    const data = await api('/rules?book=' + encodeURIComponent(PROJECT));
    const tp = data.textPreserve || {};
    const counts = {};
    (tp.presets || []).forEach((p) => { counts[p.name] = p.count; });
    const sel = $('preset-select');
    if (sel) {
      sel.innerHTML = ['base', 'kag', 'renpy', 'rpgmaker', 'wolf', 'none'].map((n) =>
        '<option value="' + n + '"' + (n === (tp.preset || 'base') ? ' selected' : '') + '>' + n + (counts[n] ? '（' + counts[n] + ' 条）' : '') + '</option>').join('');
      $('preset-hint').textContent = '当前生效：' + (tp.preset || 'base') + '。预设条目为内置只读（不占规则表）；base 恒用，none = 完全关闭预设。';
    }
    $('rules-table').innerHTML = '<div class="muted" style="margin-bottom:4px">展示：全局 + ' + (PROJECT ? '当前项目' : '通用视角仅全局；在侧栏选项目后可看项目覆盖') + '</div>' +
      '<table><tr><th>id</th><th>on</th><th>kind</th><th>pattern</th><th>replacement</th><th>re/cs</th><th>prio</th><th>来源</th><th></th></tr>' +
      (data.rules || []).map((r) => '<tr><td>' + r.id + '</td><td>' + (r.enabled ? '<span class="ok">✓</span>' : '—') + '</td><td>' + esc(r.kind) + '</td><td><code>' + esc(r.pattern) + '</code></td><td>' + esc(r.replacement) + '</td><td>' + (r.regex ? 're ' : '') + (r.case_sensitive ? 'cs' : '') + '</td><td>' + r.priority + '</td><td>' + (r.bookKey ? '<span class="ok">项目</span> ' + esc(r.bookKey.slice(0, 16)) : '全局') + '</td>' +
        '<td><button class="btn ghost" data-toggle="' + r.id + '" data-on="' + (r.enabled ? 1 : 0) + '">' + (r.enabled ? '禁用' : '启用') + '</button> ' +
        '<button class="btn danger" data-del="' + r.id + '">删除</button></td></tr>').join('') + '</table>';
    document.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      try { await post('/rules', { action: 'toggle', id: Number(b.dataset.toggle), enabled: b.dataset.on !== '1' }); loadRules(); } catch (e) { toast(e.message, true); }
    }));
    document.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      try { await post('/rules', { action: 'delete', id: Number(b.dataset.del) }); loadRules(); } catch (e) { toast(e.message, true); }
    }));
  } catch (e) { toast(e.message, true); }
}
$('preset-save').addEventListener('click', async () => {
  try {
    await post('/settings', { textPreserve: { preset: $('preset-select').value } });
    toast('保护预设已保存并生效');
    loadRules();
  } catch (e) { toast(e.message, true); }
});
$('rule-add').addEventListener('click', async () => {
  try {
    await post('/rules', {
      action: 'add', kind: $('rule-kind').value, pattern: $('rule-pattern').value,
      replacement: $('rule-replacement').value, regex: $('rule-regex').checked,
      case_sensitive: $('rule-cs').checked, priority: Number($('rule-priority').value) || 100,
      bookKey: ($('rule-scope').value === 'global' || !PROJECT) ? '' : PROJECT,
    });
    $('rule-pattern').value = ''; $('rule-replacement').value = '';
    toast('规则已添加'); loadRules();
  } catch (e) { toast(e.message, true); }
});

let PROMPT_DEFAULTS = {};
async function loadPrompts() {
  try {
    const data = await api('/prompts?book=');
    PROMPT_DEFAULTS = data.defaults || {};
    $('prompt-hint').textContent = '协议段（代码注入，不可覆盖）：' + (data.formatRules || '') + '；默认模板渲染与站点镜像提示逐字一致。全局模板，所有项目共用。';
    const rows = new Map((data.rows || []).filter((r) => (r.bookKey || '') === '').map((r) => [r.slot, r.text]));
    $('prompt-fields').innerHTML = ['prefix', 'base', 'thinking', 'suffix'].map((slot) =>
      '<div><b>' + slot + '</b>' + (rows.has(slot) ? '' : ' <span class="muted">（默认）</span>') +
      '<textarea id="prompt-' + slot + '" placeholder="' + esc(String(PROMPT_DEFAULTS[slot] || '').slice(0, 120)) + '">' + esc(rows.get(slot) || '') + '</textarea></div>').join('');
  } catch (e) { toast(e.message, true); }
}
$('prompt-save').addEventListener('click', async () => {
  try {
    for (const slot of ['prefix', 'base', 'thinking', 'suffix']) {
      const text = $('prompt-' + slot).value;
      if (text.trim() === '') await post('/prompts', { action: 'clear', bookKey: '', slot });
      else await post('/prompts', { bookKey: '', slot, text });
    }
    toast('全局模板已保存'); loadPrompts();
  } catch (e) { toast(e.message, true); }
});
$('prompt-clear').addEventListener('click', async () => {
  try {
    await post('/prompts', { action: 'clear-all', bookKey: '' });
    toast('已清除全局覆盖（回退默认）'); loadPrompts();
  } catch (e) { toast(e.message, true); }
});

$('book-add').addEventListener('click', async () => {
  try { await post('/books', { action: 'add', url: $('book-url').value.trim() }); $('book-url').value = ''; toast('已登记'); refresh(); }
  catch (e) { toast(e.message, true); }
});

$('job-run').addEventListener('click', async () => {
  try {
    const kind = $('job-kind').value;
    const body = { bookKey: $('job-book').value, job: kind };
    if (kind === 'translate') { body.level = $('job-level').value; body.options = { maxChapters: Number($('job-max').value) || 0 }; }
    if (kind === 'check') body.options = { propose: $('job-propose').checked };
    const r = await post('/run', body);
    toast('已入队 #' + r.id); refresh();
  } catch (e) { toast(e.message, true); }
});

// GPT 工作区按钮（轮询由导航切换控制；手动同步只置位，等油猴推快照）
$('ws-start-a').addEventListener('click', function () { wsAction('start', '', { lane: 0 }); });
$('ws-pause-a').addEventListener('click', function () { wsAction('pause', '', { lane: 0 }); });
$('ws-stop-after-a').addEventListener('click', function () { wsAction('stop-after-book', '', { lane: 0 }); });
$('ws-start-b').addEventListener('click', function () { wsAction('start', '', { lane: 1 }); });
$('ws-pause-b').addEventListener('click', function () { wsAction('pause', '', { lane: 1 }); });
$('ws-stop-after-b').addEventListener('click', function () { wsAction('stop-after-book', '', { lane: 1 }); });
$('ws-retry-all').addEventListener('click', function (ev) { wsAction('retry-all', '', { top: !!(ev.ctrlKey || ev.metaKey) }); });
$('ws-clear-done').addEventListener('click', function () { wsAction('clear-done'); });
$('ws-reimport').addEventListener('click', function () { wsAction('reimport'); });
$('ws-revive-tombstones').addEventListener('click', async function () {
  try {
    const r = await post('/workspace/control', { action: 'revive-tombstones' });
    const res = r.result || {};
    if (res.revived) {
      toast('已把 ' + res.revived + ' 条墓碑任务恢复为待处理（保留进度' + (res.kept ? '，保留 ' + res.kept + ' 条不动' : '') + '）');
    } else {
      toast('没有需要恢复的墓碑任务');
    }
  } catch (e) { toast(e.message, true); }
});
$('ws-sync').addEventListener('click', function () { wsManualSync(''); });
$('ws-fetch-new').addEventListener('click', function () { wsManualSync('additive'); });
$('ws-sync-done').addEventListener('click', function () { wsManualSync('doneSync'); });
$('ws-config-save').addEventListener('click', wsSaveConfig);
$('ws-worker').addEventListener('change', async function () {
  try {
    const workerId = $('ws-worker').value;
    const r = await post('/workspace/config', { workerId: workerId });
    if (r.config && WS) WS.config = r.config;
    toast(workerId ? ('端点 1 已切换：' + workerId + '（下一个任务生效）') : '端点 1 已改为跟随翻译设置');
    wsRefresh();
  } catch (e) { toast(e.message, true); }
});
$('ws-worker2').addEventListener('change', async function () {
  try {
    const secondaryWorkerId = $('ws-worker2').value;
    const r = await post('/workspace/config', { secondaryWorkerId: secondaryWorkerId });
    if (r.config && WS) WS.config = r.config;
    if (r.llmAdjusted) {
      toast('端点 2 已启用：' + secondaryWorkerId + '；已把设置页「并发上限」从 ' + r.llmAdjusted.from + ' 调到 ' + r.llmAdjusted.to + '（两个任务各要一个在途请求）');
    } else {
      toast(secondaryWorkerId ? ('端点 2 已启用：' + secondaryWorkerId + '（与端点 1 各跑一个任务，下一个任务生效）') : '端点 2 已关闭（只跑端点 1）');
    }
    wsRefresh();
  } catch (e) { toast(e.message, true); }
});
$('ws-queue').addEventListener('click', function (ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
  if (!btn) return;
  const top = !!(ev.ctrlKey || ev.metaKey);
  wsAction(btn.dataset.wsAct, btn.dataset.task, { top: top });
});
// 拖拽排序：原生 HTML5 DnD，不引依赖
$('ws-queue').addEventListener('dragstart', function (ev) {
  const handle = ev.target && ev.target.closest ? ev.target.closest('[data-ws-drag]') : null;
  if (!handle) return;
  WS_DRAG_TASK = handle.dataset.wsDrag;
  if (ev.dataTransfer) {
    ev.dataTransfer.effectAllowed = 'move';
    try { ev.dataTransfer.setData('text/plain', WS_DRAG_TASK); } catch (e) { /* 某些浏览器只认 effectAllowed */ }
  }
});
$('ws-queue').addEventListener('dragover', function (ev) {
  if (!WS_DRAG_TASK) return;
  const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
  if (!row) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  const olds = $('ws-queue').querySelectorAll('tr.ws-drop');
  olds.forEach(function (el) { el.classList.remove('ws-drop'); });
  row.classList.add('ws-drop');
});
$('ws-queue').addEventListener('dragleave', function (ev) {
  const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
  if (row) row.classList.remove('ws-drop');
});
$('ws-queue').addEventListener('drop', function (ev) {
  if (!WS_DRAG_TASK) return;
  const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-ws-task]') : null;
  if (!row) return;
  ev.preventDefault();
  const target = row.dataset.wsTask;
  const rect = row.getBoundingClientRect();
  const after = (ev.clientY - rect.top) > (rect.height / 2);
  const drag = WS_DRAG_TASK;
  WS_DRAG_TASK = '';
  const olds = $('ws-queue').querySelectorAll('tr.ws-drop');
  olds.forEach(function (el) { el.classList.remove('ws-drop'); });
  wsDropReorder(drag, target, after);
});
$('ws-queue').addEventListener('dragend', function () {
  WS_DRAG_TASK = '';
  const olds = $('ws-queue').querySelectorAll('tr.ws-drop');
  olds.forEach(function (el) { el.classList.remove('ws-drop'); });
});
$('ws-queue-filter').addEventListener('change', function () {
  WS_QUEUE_SIG = '';
  if (WS) renderWsQueue(WS);
});
$('ws-clear-queue').addEventListener('click', function () { wsAction('clear-queue'); });
$('ws-clear-records').addEventListener('click', function () { wsAction('clear-records'); });
$('ws-add-submit').addEventListener('click', async function () {
  const raw = ($('ws-add-tasks') && $('ws-add-tasks').value) || '';
  const common = (($('ws-add-desc') && $('ws-add-desc').value) || '').trim();
  const lines = raw.split(String.fromCharCode(10));
  const tasks = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    const at = text.indexOf(' | ');
    const task = at >= 0 ? text.slice(0, at).trim() : text;
    const description = at >= 0 ? text.slice(at + 3).trim() : common;
    if (task) tasks.push({ task: task, description: description });
  }
  if (tasks.length === 0) { toast('填一个任务串（每行一个）', true); return; }
  try {
    const r = await post('/workspace/control', { action: 'add', tasks: tasks, top: $('ws-add-top').checked, source: 'console' });
    const result = r.result || {};
    const unsupported = Array.isArray(result.unsupported) ? result.unsupported : [];
    const info = $('ws-add-info');
    if (info) info.textContent = '新增 ' + (result.added || 0) + ' / 已存在 ' + (result.existing || 0) + ' / 跳过 ' + unsupported.length;
    if (unsupported.length > 0) {
      toast('部分任务不可执行：' + unsupported.slice(0, 2).map(function (x) { return x.task + '（' + x.reason + '）'; }).join('；'), true);
    } else {
      toast('已加入 daemon 队列：新增 ' + (result.added || 0) + '，已存在 ' + (result.existing || 0));
      $('ws-add-tasks').value = '';
    }
    if (r.state) { WS = r.state; renderWorkspace(r.state); } else { wsRefresh(); }
  } catch (e) { toast(e.message, true); }
});
$('ws-clear-dead-locks').addEventListener('click', function () { wsAction('clear-dead-locks'); });
$('ws-locks').addEventListener('click', function (ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
  if (!btn) return;
  const force = btn.dataset.force === '1';
  if (force && !confirm('强制清理存活进程持有的书锁？可能造成同一本书被两个运行器同时改写。')) return;
  wsAction(btn.dataset.wsAct, btn.dataset.task, { force: force });
});
$('ws-job-log').addEventListener('click', function (ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
  if (!btn) return;
  wsAction(btn.dataset.wsAct, btn.dataset.task);
});
$('ws-ops-info').addEventListener('click', function (ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-ws-act]') : null;
  if (!btn) return;
  wsAction(btn.dataset.wsAct, btn.dataset.task);
});

// ---------------- 助手（Agent） ----------------
let AGENT = { session: localStorage.getItem('ntr-daemon-agent-session') || '', es: null, polling: null, messages: [], pending: null, running: false, usage: null, transport: '', sessionBook: '', sessionTitle: '', step: 0, nodes: new Map(), localCount: 0, pinned: true, lockScroll: false, cfg: null, askTimer: null };
let lastSessions = [];
function agentLine(cls, text) { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; }
function agentRelTime(at) {
  if (!at) return '';
  const diff = Date.now() - at;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return Math.floor(diff / 86400000) + ' 天前';
}
function agentClock(at) {
  if (!at) return '';
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}
function agentToolResult(tc) {
  return (AGENT.messages || []).find(function (x) { return x.role === 'tool' && x.toolCallId === tc.id; }) || null;
}
function agentCopyFallback(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
  ta.remove();
}
function agentCopy(text, btn) {
  const done = function () {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(function () { btn.textContent = old; }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, function () { agentCopyFallback(text); done(); });
    return;
  }
  agentCopyFallback(text); done();
}
document.addEventListener('click', function (e) {
  const t = e.target;
  const btn = t && t.closest ? t.closest('[data-copy]') : null;
  if (!btn) return;
  const host = btn.closest('.code-block') || btn.closest('.tool-sec') || btn.closest('.msg');
  const pre = host ? host.querySelector('pre') : null;
  agentCopy(pre ? pre.textContent : (btn.dataset.copy || ''), btn);
});
const AGENT_SUGGESTIONS = [
  '盘点这本书的术语落地情况，列出未落地清单',
  '跑一次质检，汇总七码分布',
  '整理术语表（先给提案，不要直接写）',
  '看看最近一次翻译 run 的失败章节',
];
function agentEmptyHero() {
  const wrap = document.createElement('div'); wrap.className = 'empty-hero';
  const logo = document.createElement('div'); logo.className = 'eh-logo'; logo.textContent = mdlCp('0xE8BD');
  const h = document.createElement('h2'); h.textContent = '要做什么？';
  const p = document.createElement('p'); p.textContent = '让助手查书、跑质检、整理术语表，或改规则与提示词；@技能名 可点名技能，/help 看命令。';
  const sug = document.createElement('div'); sug.className = 'suggest';
  AGENT_SUGGESTIONS.forEach(function (text) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'sug'; b.textContent = text;
    b.addEventListener('click', function () { const input = $('agent-input'); input.value = text; input.focus(); agentGrowInput(); });
    sug.appendChild(b);
  });
  wrap.appendChild(logo); wrap.appendChild(h); wrap.appendChild(p); wrap.appendChild(sug);
  return wrap;
}
function agentEnsureHero(show) {
  const box = $('agent-log');
  const hero = AGENT.nodes.get('hero');
  if (show && !hero) { const node = agentEmptyHero(); AGENT.nodes.set('hero', node); box.appendChild(node); return; }
  if (!show && hero) { hero.remove(); AGENT.nodes.delete('hero'); }
}
function agentToolSec(title, text) {
  const sec = document.createElement('div'); sec.className = 'tool-sec';
  const label = document.createElement('b'); label.textContent = title;
  const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'icon-btn cp'; cp.textContent = '复制'; cp.dataset.copy = text;
  const pre = document.createElement('pre'); pre.className = 'tool-pre'; pre.textContent = String(text).slice(0, 4000);
  sec.appendChild(label); sec.appendChild(cp); sec.appendChild(pre);
  return sec;
}
function agentToolCard(tc) {
  const result = agentToolResult(tc);
  const okFlag = result ? /"ok"[\s]*:[\s]*true/.test(String(result.content || '')) : false;
  const card = document.createElement('details'); card.className = 'tool';
  const summary = document.createElement('summary');
  const name = document.createElement('span'); name.className = 't-name';
  name.appendChild(mdlIcon('0xE90F'));
  name.appendChild(document.createTextNode(' ' + tc.name));
  const state = document.createElement('span'); state.className = 'st ' + (result ? (okFlag ? 'ok' : 'bad') : 'run');
  state.textContent = result ? (okFlag ? '● 完成' : '● 有异常') : '● 执行中';
  summary.appendChild(name); summary.appendChild(state);
  card.appendChild(summary);
  const body = document.createElement('div'); body.className = 'tool-body';
  body.appendChild(agentToolSec('参数', String(tc.argsRaw || JSON.stringify(tc.args || {}, null, 2))));
  if (result) body.appendChild(agentToolSec('结果', String(result.content || '')));
  card.appendChild(body);
  return card;
}
function agentMsgSig(m) {
  if (m.role === 'assistant') {
    const tools = (m.toolCalls || []).map(function (tc) {
      const r = agentToolResult(tc);
      return tc.name + ':' + String(tc.argsRaw || '').length + ':' + (r ? String(r.content || '').length : -1);
    }).join(',');
    return 'a|' + String(m.content || '').length + '|' + tools;
  }
  return m.role + '|' + String(m.content || '').length;
}
function agentBuildMsg(m) {
  if (m.role === 'user') {
    const row = document.createElement('div'); row.className = 'msg user';
    const acts = document.createElement('div'); acts.className = 'msg-actions';
    const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'icon-btn'; edit.textContent = '编辑';
    edit.addEventListener('click', function () { agentStartEdit(m, row); });
    acts.appendChild(edit);
    row.appendChild(acts);
    const bubble = document.createElement('div'); bubble.className = 'bubble md';
    bubble.innerHTML = renderMarkdown(m.content || '');
    row.appendChild(bubble);
    return row;
  }
  if (m.role === 'assistant') {
    const row = document.createElement('div'); row.className = 'msg assistant';
    const meta = document.createElement('div'); meta.className = 'msg-meta';
    const toks = m.usage ? ((m.usage.promptTokens || 0) + (m.usage.completionTokens || 0)) : 0;
    const label = document.createElement('span');
    label.textContent = '助手' + (m.at ? ' · ' + agentClock(m.at) : '') + (toks ? ' · ' + toks + ' tok' : '');
    meta.appendChild(label);
    const acts = document.createElement('div'); acts.className = 'msg-actions';
    const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'icon-btn'; cp.textContent = '复制';
    cp.dataset.copy = String(m.content || '');
    acts.appendChild(cp);
    const lastAssistant = (AGENT.messages || []).filter(function (x) { return x.role === 'assistant'; }).pop();
    if (lastAssistant && lastAssistant.seq === m.seq) {
      const redo = document.createElement('button'); redo.type = 'button'; redo.className = 'icon-btn'; redo.textContent = '重新生成';
      redo.title = '丢弃这一轮的回答重跑（用户消息保留）';
      redo.addEventListener('click', agentRegenerate);
      acts.appendChild(redo);
    }
    meta.appendChild(acts);
    row.appendChild(meta);
    if (m.content) { const content = document.createElement('div'); content.className = 'content md'; content.innerHTML = renderMarkdown(m.content); row.appendChild(content); }
    (m.toolCalls || []).forEach(function (tc) { row.appendChild(agentToolCard(tc)); });
    return row;
  }
  return agentLine('msg system', '工具结果：' + String(m.content || '').slice(0, 200));
}
// 编辑用户消息：气泡换成内联编辑器，保存即截断重发
function agentStartEdit(m, row) {
  if (AGENT.running) { toast('该会话正在跑一轮，先停止再编辑', true); return; }
  row.innerHTML = '';
  const box = document.createElement('div'); box.className = 'edit-box';
  const ta = document.createElement('textarea'); ta.value = String(m.content || '');
  const bar = document.createElement('div'); bar.className = 'edit-bar';
  const save = document.createElement('button'); save.type = 'button'; save.className = 'btn'; save.textContent = '保存并重发';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn ghost'; cancel.textContent = '取消';
  save.addEventListener('click', async function () {
    const text = ta.value.trim();
    if (text === '') { toast('内容不能为空', true); return; }
    try {
      await post('/agent/message/edit', { session: AGENT.session, seq: m.seq, message: text, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
      renderAgentMessages(true);   // 截断会复用 seq：整表重建，避免节点 key 冲突
      agentRefresh();
    } catch (e) { toast(e.message, true); }
  });
  cancel.addEventListener('click', function () { renderAgentMessages(true); });
  bar.appendChild(save); bar.appendChild(cancel);
  box.appendChild(ta); box.appendChild(bar);
  row.appendChild(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
async function agentRegenerate() {
  if (!AGENT.session || AGENT.running) return;
  try {
    await post('/agent/message/regenerate', { session: AGENT.session, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
    renderAgentMessages(true);
    toast('已重新生成');
    agentRefresh();
  } catch (e) { toast(e.message, true); }
}
async function agentRenameSession(sid) {
  const target = sid || AGENT.session;
  if (!target) { toast('先选择会话', true); return; }
  if (AGENT.running && target === AGENT.session) { toast('该会话正在跑一轮，先停止再重命名', true); return; }
  const cur = (lastSessions.find(function (x) { return x.id === target; }) || {}).title || '';
  const input = prompt('会话标题', cur);
  if (input == null) return;
  const title = input.trim();
  if (title === '') { toast('标题不能为空', true); return; }
  try { await post('/agent/session/rename', { session: target, title: title }); toast('已重命名'); await agentInit(); }
  catch (e) { toast(e.message, true); }
}
async function agentDeleteSession(sid) {
  const target = sid || AGENT.session;
  if (!target) { toast('先选择会话', true); return; }
  if (AGENT.running && target === AGENT.session) { toast('该会话正在跑一轮，先停止再删除', true); return; }
  const name = (lastSessions.find(function (x) { return x.id === target; }) || {}).title || target.slice(0, 8);
  if (!confirm('删除会话「' + name + '」？该会话的消息与审批记录都会从本地 daemon 删除（站点数据不动）。')) return;
  try {
    await post('/agent/session/delete', { session: target });
    if (AGENT.session === target) {
      AGENT.session = '';
      localStorage.removeItem('ntr-daemon-agent-session');
      AGENT.messages = []; AGENT.pending = null; AGENT.localCount = 0;
      agentSyncTitle();
      renderAgentMessages(true); renderAgentDecision();
    }
    toast('已删除会话');
    await agentInit();
  } catch (e) { toast(e.message, true); }
}
// 按 seq 做增量 diff：只重建内容变化的消息（保住滚动位置、<details> 展开态与悬停按钮）
function renderAgentMessages(reset) {
  const box = $('agent-log');
  if (reset) { box.innerHTML = ''; AGENT.nodes = new Map(); AGENT.localCount = 0; }
  const seen = {};
  (AGENT.messages || []).forEach(function (m) {
    const key = String(m.seq);
    seen[key] = true;
    const sig = agentMsgSig(m);
    const node = AGENT.nodes.get(key);
    if (!node) {
      const fresh = agentBuildMsg(m); fresh.dataset.sig = sig;
      AGENT.nodes.set(key, fresh); box.appendChild(fresh);
    } else if (node.dataset.sig !== sig) {
      const fresh = agentBuildMsg(m); fresh.dataset.sig = sig;
      node.replaceWith(fresh); AGENT.nodes.set(key, fresh);
    }
  });
  AGENT.nodes.forEach(function (node, key) {
    const k = String(key);
    if (k === 'hero' || k.charAt(0) === 'l') return;   // 空态与本地行各自管理
    if (!seen[k]) { node.remove(); AGENT.nodes.delete(key); }
  });
  agentEnsureHero((AGENT.messages || []).length === 0 && AGENT.localCount === 0);
  agentSyncCursor();
  agentMaybeScroll();
}
function agentSyncCursor() {
  const box = $('agent-log');
  const old = box.querySelector('.cursor');
  if (old) old.remove();
  if (!AGENT.running) return;
  const rows = box.querySelectorAll('.msg.assistant');
  const last = rows[rows.length - 1];
  if (!last) return;
  const cursor = document.createElement('span'); cursor.className = 'cursor';
  (last.querySelector('.content') || last).appendChild(cursor);
}
function agentAtBottom() { const box = $('agent-log'); return box.scrollHeight - box.scrollTop - box.clientHeight < 80; }
function agentShowBottom(show) { const b = $('agent-bottom'); if (b) b.style.display = show ? 'block' : 'none'; }
// 程序化滚动后内容可能继续撑高（代码块/字体落位），下一帧再对齐一次；期间忽略 scroll 事件，避免误判成"用户上翻"
function agentScrollBottom() {
  const box = $('agent-log');
  AGENT.pinned = true; agentShowBottom(false);
  AGENT.lockScroll = true;
  box.scrollTop = box.scrollHeight;
  requestAnimationFrame(function () {
    if (AGENT.pinned) box.scrollTop = box.scrollHeight;   // 期间用户上翻/被冻结则不再回拉
    setTimeout(function () { AGENT.lockScroll = false; }, 80);
  });
}
function agentMaybeScroll() { if (AGENT.pinned) agentScrollBottom(); else agentShowBottom(true); }
function agentGrowInput() {
  const t = $('agent-input');
  if (!t) return;
  t.style.height = 'auto';
  t.style.height = Math.min(200, Math.max(26, t.scrollHeight)) + 'px';
}
function agentClearAskTimer() { if (AGENT.askTimer) { clearInterval(AGENT.askTimer); AGENT.askTimer = null; } }
function renderAgentDecision() {
  const panel = $('agent-decision');
  const d = AGENT.pending;
  agentClearAskTimer();
  if (!d) { panel.style.display = 'none'; panel.innerHTML = ''; return; }
  panel.style.display = 'block';
  panel.innerHTML = '';
  const payload = d.payload || {};
  const preview = payload.preview || {};
  panel.appendChild(agentLine('d-title', d.kind === 'write' ? '需要审批' : '需要回答'));
  const subText = [payload.tool ? '工具 ' + payload.tool : '', String(preview.action || '')].filter(function (x) { return x !== ''; }).join(' · ');
  if (subText) panel.appendChild(agentLine('d-sub', subText));
  const previewText = typeof preview === 'string' ? preview : String(preview.diff || preview.text || preview.summary || '');
  if (previewText) { const pre = document.createElement('pre'); pre.textContent = previewText.slice(0, 4000); panel.appendChild(pre); }
  const raw = document.createElement('details'); raw.className = 'raw';
  const rawHead = document.createElement('summary'); rawHead.textContent = '原始 payload';
  raw.appendChild(rawHead);
  const rawBody = document.createElement('pre'); rawBody.textContent = JSON.stringify(payload, null, 2);
  raw.appendChild(rawBody);
  panel.appendChild(raw);
  const row = document.createElement('div'); row.className = 'd-row';
  if (d.kind === 'question') {
    ((d.payload && d.payload.options) || []).forEach(function (o) {
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = o.label || o.id;
      b.addEventListener('click', function () { agentResolve(d.id, 'allowed', { selected: o.id }); });
      row.appendChild(b);
    });
    const custom = document.createElement('input'); custom.type = 'text'; custom.placeholder = '或直接输入回答';
    const sendCustom = document.createElement('button'); sendCustom.className = 'btn ghost'; sendCustom.textContent = '回答';
    sendCustom.addEventListener('click', function () { if (custom.value.trim() !== '') agentResolve(d.id, 'allowed', { custom: custom.value.trim() }); });
    row.appendChild(custom); row.appendChild(sendCustom);
  } else {
    const allow = document.createElement('button'); allow.className = 'btn'; allow.textContent = '允许本次';
    allow.addEventListener('click', function () { agentResolve(d.id, 'allowed', { via: 'ui' }); });
    const reject = document.createElement('button'); reject.className = 'btn danger'; reject.textContent = '拒绝';
    reject.addEventListener('click', function () { agentResolve(d.id, 'rejected', { via: 'ui' }); });
    row.appendChild(allow); row.appendChild(reject);
  }
  panel.appendChild(row);
  const askCfg = AGENT.cfg || {};
  const askOptions = (d.payload && d.payload.options) || [];
  if (d.kind === 'question' && askCfg.questionDefaultFirst !== false && askOptions.length > 0) {
    const first = askOptions[0];
    const timeoutMs = Number(askCfg.decisionTimeoutMs) >= 5000 ? Number(askCfg.decisionTimeoutMs) : 300000;
    const deadline = (Number(d.at) || Date.now()) + timeoutMs;
    const hint = document.createElement('div'); hint.className = 'muted'; hint.id = 'agent-ask-countdown';
    const tick = function () {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      hint.textContent = left > 0
        ? (left + ' 秒后将默认选：' + (first.label || first.id))
        : '正在按默认项继续…';
    };
    tick();
    AGENT.askTimer = setInterval(tick, 1000);
    panel.appendChild(hint);
  }
}
async function agentResolve(id, status, resolution) {
  try { await post('/agent/decision', { id: id, status: status, resolution: resolution || null }); toast(status === 'allowed' ? '已允许' : '已拒绝'); }
  catch (e) { toast(e.message, true); }
  agentRefresh();
}
// 会话头部用量：轮数/tokens/tok/s 从消息表算（snapshot 已带每条 at+usage）；「请求 N」保留（e2e 契约）
function agentUsageStats() {
  let rounds = 0; let tokens = 0; let comp = 0; let firstAt = 0; let lastAt = 0;
  for (const m of (AGENT.messages || [])) {
    if (m.role !== 'assistant') continue;
    rounds += 1;
    const u = m.usage || {};
    tokens += (Number(u.promptTokens) || 0) + (Number(u.completionTokens) || 0);
    comp += Number(u.completionTokens) || 0;
    if (m.at) { if (!firstAt || m.at < firstAt) firstAt = m.at; if (m.at > lastAt) lastAt = m.at; }
  }
  const secs = firstAt && lastAt > firstAt ? (lastAt - firstAt) / 1000 : 0;
  return { rounds: rounds, tokens: tokens, tps: secs > 0 && comp > 0 ? Math.round(comp / secs) : 0 };
}
function renderAgentStatus() {
  const pj = AGENT.sessionBook ? ' · 项目 ' + String(((STATE.books || []).find((b) => b.key === AGENT.sessionBook) || {}).title || AGENT.sessionBook).slice(0, 16) : '';
  const us = agentUsageStats();
  const usageText = '请求 ' + (AGENT.usage ? AGENT.usage.requests : 0) +
    (us.rounds > 0
      ? ' · ' + us.rounds + ' 轮 / ' + us.tokens + ' tokens' + (us.tps > 0 ? ' / ~' + us.tps + ' tok/s' : '')
      : ' / ' + (AGENT.usage ? (AGENT.usage.promptTokens + AGENT.usage.completionTokens) : 0) + ' tokens');
  $('agent-status').textContent = (AGENT.running ? '进行中…' : '空闲') +
    (AGENT.running && AGENT.step ? '（第 ' + AGENT.step + ' 步）' : '') +
    ' · ' + usageText +
    pj +
    (AGENT.transport ? ' · ' + AGENT.transport : '');
}
function agentSyncTitle() {
  const el = $('agent-title');
  if (!el) return;
  el.textContent = AGENT.session ? (AGENT.sessionTitle || '未命名会话') : '未选择会话';
  el.title = AGENT.sessionBook ? ('项目 ' + AGENT.sessionBook) : '';
}
async function agentSnapshot() {
  if (!AGENT.session) return;
  const data = await api('/agent/snapshot?session=' + encodeURIComponent(AGENT.session));
  AGENT.messages = data.messages || [];
  AGENT.pending = data.pendingDecision || null;
  AGENT.running = !!data.running;
  AGENT.usage = data.usage || null;
  AGENT.sessionBook = (data.session && data.session.bookKey) || '';
  AGENT.sessionTitle = (data.session && data.session.title) || AGENT.sessionTitle;
  if (!AGENT.running) AGENT.step = 0;
  AGENT.transport = '在线';
  agentSyncTitle();
  renderAgentMessages(); renderAgentDecision(); renderAgentStatus();
  $('agent-send').disabled = AGENT.running;
  $('agent-stop').disabled = !AGENT.running;
}
async function agentRefresh() { try { await agentSnapshot(); } catch (e) { AGENT.transport = '离线：' + e.message; renderAgentStatus(); } }
function agentSetSession(id) {
  AGENT.session = id || '';
  if (id) localStorage.setItem('ntr-daemon-agent-session', id); else localStorage.removeItem('ntr-daemon-agent-session');
  AGENT.messages = []; AGENT.pending = null; AGENT.step = 0; AGENT.pinned = true;
  if (AGENT.es) { AGENT.es.close(); AGENT.es = null; }
  if (AGENT.polling) { clearInterval(AGENT.polling); AGENT.polling = null; }
  agentSyncTitle();
  renderAgentMessages(true);   // 换会话：整体重建，避免上一会话的节点残留
  if (id) { agentOpenStream(); agentRefresh(); }
  renderAgentSessions(lastSessions);
}
function agentOpenStream() {
  if (!AGENT.session || typeof EventSource === 'undefined') { agentStartPolling(); return; }
  try {
    const es = new EventSource('/agent/events?session=' + encodeURIComponent(AGENT.session) + '&since=0');
    AGENT.es = es;
    es.onmessage = function (e) {
      let ev = null; try { ev = JSON.parse(e.data); } catch (err) { return; }
      if (ev.type === 'doing') { $('agent-doing').textContent = '进度：' + (ev.text || ''); return; }
      if (ev.type === 'step') { AGENT.step = Number(ev.step) || 0; renderAgentStatus(); return; }
      if (ev.type === 'turn_end') { AGENT.step = 0; }
      if (['user_message', 'assistant_message', 'tool_result', 'turn_end', 'decision', 'decision_resolved', 'question', 'error'].indexOf(ev.type) >= 0) agentRefresh();
    };
    es.onerror = function () { try { es.close(); } catch (err) { } AGENT.es = null; agentStartPolling(); };
  } catch (e) { agentStartPolling(); }
}
function agentStartPolling() {
  if (AGENT.polling) return;
  AGENT.polling = setInterval(agentRefresh, 1500);
  agentRefresh();
}
function renderAgentSessions(list) {
  lastSessions = list || [];
  const box = $('side-sessions');
  if (!box) return;
  const groups = {};
  (list || []).forEach(function (x) {
    const g = x.bookKey || '';
    (groups[g] = groups[g] || []).push(x);
  });
  const bookTitle = function (key) {
    const b = (STATE.books || []).find(function (b) { return b.key === key; });
    return b ? (b.title || b.key) : key;
  };
  const keys = Object.keys(groups).sort(function (a, b) {
    if (!a) return 1;
    if (!b) return -1;
    return (groups[b][0].updatedAt || 0) - (groups[a][0].updatedAt || 0);
  });
  let html = '';
  keys.forEach(function (g) {
    html += '<div class="sess-group">' + esc(String(g ? bookTitle(g) : '通用（未绑定项目）').slice(0, 26)) + (g ? ' <span style="opacity:.6">' + esc(g.slice(0, 20)) + '</span>' : '') + '</div>';
    html += groups[g].map(function (x) {
      const when = agentRelTime(x.updatedAt);
      return '<div class="sess-row' + (x.id === AGENT.session ? ' active' : '') + '" data-sid="' + esc(x.id) + '" title="' + esc(String(x.title || x.id)) + '">' +
        '<span class="sess-name">' + esc(String(x.title || x.id).slice(0, 22)) + '</span>' +
        (when ? '<span class="sess-when">' + esc(when) + '</span>' : '') +
        (x.running ? '<span class="sess-dot"></span>' : '') +
        '<span class="sess-ops">' +
        '<button type="button" class="icon-btn" data-srename="' + esc(x.id) + '" title="重命名">改</button>' +
        '<button type="button" class="icon-btn" data-sdel="' + esc(x.id) + '" title="删除会话">删</button>' +
        '</span></div>';
    }).join('');
  });
  box.innerHTML = html || '<div class="muted" style="padding:4px 12px">无会话</div>';
  box.querySelectorAll('[data-sid]').forEach(function (rowEl) {
    rowEl.addEventListener('click', function () { agentSetSession(rowEl.dataset.sid); });
  });
  box.querySelectorAll('[data-srename]').forEach(function (el) {
    el.addEventListener('click', function (e) { e.stopPropagation(); agentRenameSession(el.dataset.srename); });
  });
  box.querySelectorAll('[data-sdel]').forEach(function (el) {
    el.addEventListener('click', function (e) { e.stopPropagation(); agentDeleteSession(el.dataset.sdel); });
  });
}
async function agentInit() {
  try {
    const cfg = await api('/agent/config');
    AGENT.cfg = cfg;
    $('agent-auto').checked = cfg.approvalMode === 'auto';
    renderAgentSessions(cfg.sessions || []);
    if (AGENT.session && !(cfg.sessions || []).some(function (x) { return x.id === AGENT.session; })) {
      AGENT.session = '';
      localStorage.removeItem('ntr-daemon-agent-session');
      AGENT.messages = []; AGENT.pending = null;
    }
    agentSyncTitle();
    if (AGENT.session) agentRefresh(); else { AGENT.localCount = 0; renderAgentMessages(true); }
  } catch (e) { toast(e.message, true); }
}
$('agent-new').addEventListener('click', async function () {
  try { const r = await post('/agent/session', { title: '新会话', bookKey: PROJECT || '' }); agentSetSession(r.sessionId); agentInit(); }
  catch (e) { toast(e.message, true); }
});
$('agent-auto').addEventListener('change', async function () {
  try { await post('/agent/config', { approvalMode: $('agent-auto').checked ? 'auto' : 'manual' }); toast('审批模式已更新'); } catch (e) { toast(e.message, true); }
});
$('agent-stop').addEventListener('click', async function () {
  try { await post('/agent/stop', { session: AGENT.session }); toast('已请求停止'); agentRefresh(); } catch (e) { toast(e.message, true); }
});
async function agentSend() {
  const input = $('agent-input');
  const text = input.value.trim();
  if (text === '') return;
  input.value = '';
  agentGrowInput();
  agentMentionClose();
  if (text.startsWith('/')) { agentCommand(text); return; }
  try {
    if (!AGENT.session) { const r = await post('/agent/session', { title: text.slice(0, 30), bookKey: PROJECT || '' }); agentSetSession(r.sessionId); }
    await post('/agent/message', { session: AGENT.session, message: text, approvalMode: $('agent-auto').checked ? 'auto' : 'manual' });
    $('agent-doing').textContent = '';
    AGENT.pinned = true;
    agentRefresh();
  } catch (e) { toast(e.message, true); }
}
$('agent-send').addEventListener('click', agentSend);
$('agent-input').addEventListener('keydown', function (e) {
  if (AGENT_MENTION.active) {
    if (e.key === 'ArrowDown') { e.preventDefault(); agentMentionMove(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); agentMentionMove(-1); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); agentMentionPick(AGENT_MENTION.index); return; }
    if (e.key === 'Escape') { e.preventDefault(); agentMentionClose(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); agentSend(); }
});
setInterval(function () {
  const active = document.getElementById('tab-agent').classList.contains('active');
  if (active && AGENT.session && !AGENT.polling) agentRefresh();
}, 4000);

// ---------------- 审校队列（Agent 提案 → 人审 → 应用；站点写入只发生在 apply） ----------------
// 全量渲染 + 签名跳过（与工作区队列同款）：一次拉 limit=1000，签名没变就不重建。
let RV_ROWS = [];
let RV_SELECTED = new Set();
let RV_SIG = '';
let RV_CURRENT = 0;        // 详情面板当前审校项 id
let RV_APPLY_STAGE = null; // { ids, force } 二次确认用
const RV_FILTER_KEY = 'ntr-daemon-review-filter';
const rvStateLabel = { pending: '待审', applied: '已应用', rejected: '已驳回', stale: '失效', failed: '失败', superseded: '被取代' };
const rvBadgeClass = (s) => (s === 'applied' ? 'ok' : (s === 'failed' || s === 'stale' ? 'bad' : ''));
const rvTime = (t) => t ? new Date(t).toLocaleString() : '—';
const rvRestoreFilter = () => {
  try {
    const f = JSON.parse(localStorage.getItem(RV_FILTER_KEY) || '{}');
    if (f.book !== undefined) $('rv-book').value = f.book;
    if (f.state !== undefined) $('rv-state').value = f.state;
    if (f.source !== undefined) $('rv-source').value = f.source;
  } catch (e) { }
};
const rvSaveFilter = () => {
  try { localStorage.setItem(RV_FILTER_KEY, JSON.stringify({ book: $('rv-book').value, state: $('rv-state').value, source: $('rv-source').value })); } catch (e) { }
};
const rvFilterQuery = () => {
  const p = new URLSearchParams();
  const book = $('rv-book').value, state = $('rv-state').value, source = $('rv-source').value, q = $('rv-q').value.trim();
  if (book) p.set('book', book);
  p.set('state', state || 'pending');
  if (source) p.set('source', source);
  if (q) p.set('q', q);
  p.set('limit', '1000');
  return p.toString();
};
function rvSignature(data) {
  let sig = rvFilterQuery() + '|' + (data.rows || []).length + '|' + (data.hasMore ? 1 : 0) + '|';
  for (const r of data.rows || []) {
    sig += r.id + ':' + r.state + ':' + r.newText + ':' + r.error + ':' + r.chapterId + ':' + r.lineNo + '|';
  }
  return sig;
}
function rvRender(data) {
  const sig = rvSignature(data);
  if (sig === RV_SIG) { rvUpdateApplyCount(); return; }
  RV_SIG = sig;
  RV_ROWS = data.rows || [];
  // 清掉已不在本次结果里的选中项
  const live = new Set(RV_ROWS.map((r) => r.id));
  RV_SELECTED = new Set([...RV_SELECTED].filter((id) => live.has(id)));
  const tbody = $('rv-tbody');
  tbody.innerHTML = RV_ROWS.map(function (r) {
    const sel = RV_SELECTED.has(r.id) ? ' checked' : '';
    const cur = r.id === RV_CURRENT ? ' class="rv-current"' : '';
    return '<tr' + cur + ' data-rv="' + r.id + '">' +
      '<td><input type="checkbox" data-rv-check="' + r.id + '"' + sel + '></td>' +
      '<td title="' + esc(r.bookKey) + '">' + esc(String(r.bookKey).split('/').pop() || r.bookKey) + '</td>' +
      '<td title="' + esc(r.chapterId) + '">' + esc(r.chapterId) + '</td>' +
      '<td>' + r.lineNo + '</td>' +
      '<td title="' + esc(r.oldText) + '">' + esc(r.oldText) + '</td>' +
      '<td title="' + esc(r.newText) + '">' + esc(r.newText) + '</td>' +
      '<td>' + esc(r.source) + '</td>' +
      '<td><span class="ws-badge ' + rvBadgeClass(r.state) + '">' + (rvStateLabel[r.state] || esc(r.state)) + '</span></td>' +
      '<td>' + rvTime(r.createdAt) + '</td></tr>';
  }).join('') || '<tr><td colspan="9"><span class="muted">当前筛选下没有审校项。</span></td></tr>';
  const sum = data.summary || {};
  $('rv-info').textContent = '显示 ' + RV_ROWS.length + ' 条 / 本次筛选共 ' + (data.total != null ? data.total : RV_ROWS.length) +
    ' 条 · 待审 ' + (sum.pending || 0) + ' / 已应用 ' + (sum.applied || 0) + ' / 失效 ' + (sum.stale || 0) + ' / 失败 ' + (sum.failed || 0);
  const more = $('rv-more');
  if (data.hasMore) { more.style.display = 'block'; more.textContent = '仅显示前 1000 条，请收窄筛选（书 / 状态 / 关键词）；不做分页以免漏看。'; }
  else { more.style.display = 'none'; more.textContent = ''; }
  // 书下拉（保持已选值）：来源优先用 /status 的登记书，补上本次结果里出现的 bookKey，
  // 这样即使 /status 还没返回（深链直接切页）也能筛这本书。
  const bsel = $('rv-book');
  const curBook = bsel.value;
  const known = new Set([...bsel.options].map((o) => o.value).filter(Boolean));
  const titles = {};
  for (const b of (STATE.books || [])) titles[b.key] = b.title || b.key;
  const keys = new Set(Object.keys(titles));
  for (const r of RV_ROWS) keys.add(r.bookKey);
  for (const key of keys) {
    if (!key || known.has(key)) continue;
    const o = document.createElement('option');
    o.value = key; o.textContent = titles[key] || key;
    bsel.appendChild(o);
  }
  if (curBook) bsel.value = curBook;
  // 勾选与点行事件
  document.querySelectorAll('#rv-tbody [data-rv-check]').forEach(function (cb) {
    cb.addEventListener('change', function () {
      const id = Number(cb.dataset.rvCheck);
      if (cb.checked) RV_SELECTED.add(id); else RV_SELECTED.delete(id);
      rvUpdateApplyCount();
    });
  });
  document.querySelectorAll('#rv-tbody tr[data-rv]').forEach(function (tr) {
    tr.addEventListener('click', function (ev) {
      if (ev.target && ev.target.tagName === 'INPUT') return;
      rvOpenDetail(Number(tr.dataset.rv));
    });
  });
  rvUpdateApplyCount();
  rvUpdateBadge(data.summary || {});
}
function rvUpdateApplyCount() {
  const btn = $('rv-apply');
  const pendingIds = RV_ROWS.filter((r) => r.state === 'pending' && RV_SELECTED.has(r.id)).map((r) => r.id);
  btn.textContent = '应用选中（' + pendingIds.length + '）';
  btn.disabled = pendingIds.length === 0;
  return pendingIds;
}
function rvUpdateBadge(summary) {
  const el = $('review-badge');
  const n = Number(summary.pending) || 0;
  if (n > 0) { el.style.display = ''; el.textContent = String(n); el.className = 'ws-badge ok rv-badge-count'; }
  else { el.style.display = 'none'; el.textContent = ''; }
}
async function rvRefresh(force) {
  try {
    const data = await api('/reviews?' + rvFilterQuery());
    if (force) RV_SIG = '';
    rvRender(data);
    rvSaveFilter();
  } catch (e) { toast('审校列表加载失败：' + e.message, true); }
}
async function rvOpenDetail(id) {
  RV_CURRENT = id;
  const row = RV_ROWS.find((r) => r.id === id);
  const box = $('rv-detail');
  if (!row) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="rv-detail"><h3>审校 #' + id + ' · ' + esc(row.bookKey) + ' / ' + esc(row.chapterId) + ' / 第 ' + row.lineNo + ' 行 · <span class="ws-badge ' + rvBadgeClass(row.state) + '">' + (rvStateLabel[row.state] || row.state) + '</span></h3>' +
    '<div class="muted" id="rv-ctx-hint">加载上下文…</div><div id="rv-ctx"></div>' +
    '<div style="margin-top:6px"><label>建议译文（可改，仅待审项可保存）<br><textarea id="rv-edit-text" rows="3">' + esc(row.newText) + '</textarea></label></div>' +
    '<div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">' +
    '<button class="btn primary" id="rv-save">保存修改</button>' +
    '<button class="btn" id="rv-one-reject">驳回这一条</button>' +
    '<button class="btn" id="rv-one-apply">应用这一条</button>' +
    '<button class="btn ghost" id="rv-close">关闭</button></div>' +
    (row.error ? '<div class="muted bad" style="margin-top:6px">上次结果：' + esc(row.error) + '</div>' : '') +
    '<div id="rv-one-result" class="muted" style="margin-top:6px"></div></div>';
  $('rv-save').disabled = row.state !== 'pending';
  $('rv-one-reject').disabled = row.state !== 'pending';
  $('rv-one-apply').disabled = row.state !== 'pending';
  $('rv-close').addEventListener('click', function () { RV_CURRENT = 0; box.innerHTML = ''; RV_SIG = ''; rvRefresh(false); });
  $('rv-save').addEventListener('click', async function () {
    try { await post('/reviews/edit', { id: id, text: $('rv-edit-text').value }); toast('已保存'); RV_SIG = ''; rvRefresh(false); }
    catch (e) { toast(e.message, true); }
  });
  $('rv-one-reject').addEventListener('click', async function () {
    try { await rvDecide([id], 'reject'); RV_CURRENT = 0; box.innerHTML = ''; RV_SIG = ''; rvRefresh(false); }
    catch (e) { toast(e.message, true); }
  });
  $('rv-one-apply').addEventListener('click', function () { rvShowApply([id], false); });
  // 上下文：按行拉前后 3 行
  try {
    const c = await api('/reviews/context?id=' + id + '&radius=3');
    $('rv-ctx-hint').textContent = '上下文（原文 / 站点当前译文，第 ' + c.line + ' 行高亮，共 ' + c.total + ' 段）：';
    $('rv-ctx').innerHTML = '<table class="rv-ctx">' + (c.rows || []).map(function (r) {
      return '<tr class="' + (r.current ? 'rv-hit' : '') + '"><td>' + r.n + '</td><td class="jp">' + esc(r.jp) + '</td><td>' + esc(r.zh) + '</td></tr>';
    }).join('') + '</table>';
  } catch (e) { $('rv-ctx-hint').textContent = '上下文加载失败：' + e.message; }
}
async function rvDecide(ids, decision) {
  await post('/reviews/decide', { ids: ids, decision: decision });
  for (const id of ids) RV_SELECTED.delete(id);
  RV_SIG = '';
}
function rvShowApply(ids, force, mismatchGroups) {
  const groups = new Map();
  for (const r of RV_ROWS) {
    if (!ids.includes(r.id) || r.state !== 'pending') continue;
    const key = r.bookKey + ' / ' + r.chapterId;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  const box = $('rv-detail');
  let html = '<div class="rv-apply-box"><b>确认应用</b><div class="muted">会覆盖站点对应行的译文，其余行保持站点现状。按章合并，一次上传一章。</div>';
  for (const [k, n] of groups) html += '<div class="muted">· ' + esc(k) + '：' + n + ' 行</div>';
  // 队列里还有同书翻译任务的警告（/status 只给最近 20 条，best-effort）
  const books = new Set([...groups.keys()].map((k) => k.split(' / ')[0]));
  const busy = (STATE.queue || []).filter((q) => (q.state === 'running' || q.state === 'queued') && books.has(q.bookKey));
  if (busy.length) html += '<div class="muted rv-warn">注意：队列里还有同书翻译任务，应用后运行可能会覆盖本次修改。</div>';
  if (mismatchGroups && mismatchGroups.length) html += '<div class="muted rv-warn">其中 ' + mismatchGroups.length + ' 章的旧译术语表与当前不一致；强制应用会把整章旧译标记为当前术语表产出。</div>';
  html += '<div style="display:flex;gap:6px;margin-top:8px"><button class="btn primary" id="rv-confirm">' + (force ? '强制应用' : '确认应用') + '</button>' +
    '<button class="btn ghost" id="rv-cancel">取消</button></div><div id="rv-apply-result" class="muted" style="margin-top:6px"></div></div>';
  box.innerHTML = html;
  RV_APPLY_STAGE = { ids: ids, force: force };
  $('rv-cancel').addEventListener('click', function () { RV_APPLY_STAGE = null; box.innerHTML = ''; });
  $('rv-confirm').addEventListener('click', async function () {
    const stage = RV_APPLY_STAGE;
    if (!stage) return;
    $('rv-confirm').disabled = true;
    try {
      const r = await post('/reviews/apply', { ids: stage.ids, force: stage.force });
      const results = r.results || [];
      let applied = 0, stale = 0, failed = 0;
      const mismatch = [];
      for (const g of results) {
        applied += g.applied || 0; stale += g.stale || 0; failed += g.failed || 0;
        if (g.code === 'glossary_mismatch') mismatch.push(g);
      }
      let msg = '已应用 ' + applied + ' / 失效 ' + stale + ' / 失败 ' + failed;
      const errs = results.filter((g) => g.error).map((g) => g.code + '：' + g.error);
      if (errs.length) msg += '。' + errs.join('；');
      msg += '。建议重跑 run_check 复核。';
      $('rv-apply-result').textContent = msg;
      $('rv-confirm').disabled = false;
      $('rv-cancel').textContent = '完成';
      RV_SELECTED = new Set();
      RV_CURRENT = 0;
      RV_SIG = '';
      // 有待 force 的组：换成二次确认，只重发那些仍 pending 的 ids
      if (mismatch.length && !stage.force) {
        const reIds = mismatch.reduce((acc, g) => acc.concat(g.ids || []), []);
        RV_APPLY_STAGE = null;
        setTimeout(function () { rvShowApply(reIds, true, mismatch); }, 400);
        return;
      }
      RV_APPLY_STAGE = null;
      setTimeout(function () { rvRefresh(false); }, 300);
    } catch (e) {
      $('rv-apply-result').textContent = '应用失败：' + e.message;
      $('rv-confirm').disabled = false;
    }
  });
}
// 工具条事件
$('rv-book').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
$('rv-state').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
$('rv-source').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
$('rv-q').addEventListener('change', function () { RV_SIG = ''; rvRefresh(false); });
$('rv-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); RV_SIG = ''; rvRefresh(false); } });
$('rv-refresh').addEventListener('click', function () { RV_SIG = ''; rvRefresh(true); });
$('rv-select-all').addEventListener('change', function () {
  const on = this.checked;
  for (const r of RV_ROWS) { if (r.state === 'pending') { if (on) RV_SELECTED.add(r.id); else RV_SELECTED.delete(r.id); } }
  document.querySelectorAll('#rv-tbody [data-rv-check]').forEach(function (cb) { cb.checked = on && RV_SELECTED.has(Number(cb.dataset.rvCheck)); });
  rvUpdateApplyCount();
});
$('rv-reject').addEventListener('click', async function () {
  const ids = [...RV_SELECTED];
  if (!ids.length) { toast('先勾选要驳回的项', true); return; }
  try { await rvDecide(ids, 'reject'); toast('已驳回 ' + ids.length + ' 条'); RV_SIG = ''; rvRefresh(false); }
  catch (e) { toast(e.message, true); }
});
$('rv-reopen').addEventListener('click', async function () {
  const ids = [...RV_SELECTED];
  if (!ids.length) { toast('先勾选要恢复的项', true); return; }
  try { await rvDecide(ids, 'reopen'); toast('已恢复待审 ' + ids.length + ' 条'); RV_SIG = ''; rvRefresh(false); }
  catch (e) { toast(e.message, true); }
});
$('rv-apply').addEventListener('click', function () {
  const ids = rvUpdateApplyCount();
  if (!ids.length) { toast('先勾选待审项', true); return; }
  rvShowApply(ids, false);
});
// 待审徽标：15s 轮询（只取计数）
function rvBadgeTick() {
  api('/reviews?limit=1').then(function (d) { rvUpdateBadge(d.summary || {}); }).catch(function () { });
}
setInterval(rvBadgeTick, 15000);
// 启动时：还原筛选 + 深链 #review
rvRestoreFilter();
if (location.hash === '#review') {
  const btn = document.querySelector('#side-nav button[data-tab=review]');
  if (btn) btn.click();
} else { rvBadgeTick(); }

// ---------------- 输入框指令（@技能 / 斜杠命令 / 系统指令） ----------------
const AGENT_COMMANDS = [
  { cmd: '/help', desc: '命令表' },
  { cmd: '/new [标题]', desc: '新会话' },
  { cmd: '/stop', desc: '停止当前轮' },
  { cmd: '/auto [on|off]', desc: '审批模式' },
  { cmd: '/tools', desc: '列出工具' },
  { cmd: '/skills', desc: '列出技能' },
  { cmd: '/translate <book> [level] [max]', desc: '入队翻译' },
  { cmd: '/glossary <book>', desc: '入队术语管线' },
  { cmd: '/check <book> [propose]', desc: '入队质检' },
];
let AGENT_MENTION = { active: false, items: [], index: 0, kind: '', from: 0 };
let AGENT_SKILLS = null;
function agentLocalLine(text, cls) {
  const box = $('agent-log');
  const key = 'l' + (AGENT.localCount += 1);
  const node = agentLine('msg system' + (cls ? ' ' + cls : ''), text);
  AGENT.nodes.set(key, node);
  agentEnsureHero(false);
  box.appendChild(node);
  agentScrollBottom();
}
function agentMentionClose() {
  AGENT_MENTION.active = false;
  const box = $('agent-mention');
  if (box) { box.style.display = 'none'; box.innerHTML = ''; }
}
function agentMentionRender() {
  const box = $('agent-mention');
  box.innerHTML = AGENT_MENTION.items.map(function (it, i) {
    return '<div class="mi' + (i === AGENT_MENTION.index ? ' sel' : '') + '" data-i="' + i + '">' + esc(it.label) + '</div>';
  }).join('');
  box.style.display = 'block';
  box.querySelectorAll('.mi').forEach(function (el) {
    el.addEventListener('mousedown', function (e) { e.preventDefault(); agentMentionPick(Number(el.dataset.i)); });
  });
}
function agentMentionMove(delta) {
  const n = AGENT_MENTION.items.length;
  AGENT_MENTION.index = (AGENT_MENTION.index + delta + n) % n;
  const box = $('agent-mention');
  box.querySelectorAll('.mi').forEach(function (el, i) { el.classList.toggle('sel', i === AGENT_MENTION.index); });
}
function agentMentionPick(i) {
  const input = $('agent-input');
  const it = AGENT_MENTION.items[i];
  const caret = input.selectionStart;
  const before = input.value.slice(0, AGENT_MENTION.from);
  const after = input.value.slice(caret);
  input.value = before + it.token + ' ' + after;
  const pos = (before + it.token + ' ').length;
  input.setSelectionRange(pos, pos);
  agentMentionClose();
  input.focus();
}
async function agentSkillsCache() {
  if (!AGENT_SKILLS) {
    try { AGENT_SKILLS = (await api('/agent/skills')).skills || []; } catch (e) { AGENT_SKILLS = []; }
  }
  return AGENT_SKILLS;
}
function agentMentionUpdate() {
  const input = $('agent-input');
  const caret = input.selectionStart;
  const before = input.value.slice(0, caret);
  const atMatch = /(?:^|[^A-Za-z0-9_@])@([A-Za-z0-9_-]*)$/.exec(before);
  const slashMatch = /^[/]([A-Za-z]*)$/.exec(before);
  let kind = null; let query = ''; let from = 0;
  if (atMatch) { kind = 'skill'; query = atMatch[1]; from = caret - atMatch[1].length - 1; }
  else if (slashMatch) { kind = 'cmd'; query = slashMatch[1]; from = 0; }
  if (!kind) { agentMentionClose(); return; }
  let items = [];
  if (kind === 'skill') {
    items = (AGENT_SKILLS || []).filter(function (s) { return s.name.startsWith(query); }).slice(0, 8)
      .map(function (s) { return { token: '@' + s.name, label: '@' + s.name + '  ' + String(s.description || '').slice(0, 46) }; });
  } else {
    items = AGENT_COMMANDS.filter(function (c) { return c.cmd.slice(1).startsWith(query); }).slice(0, 8)
      .map(function (c) { return { token: c.cmd, label: c.cmd + '  ' + c.desc }; });
  }
  if (items.length === 0) { agentMentionClose(); return; }
  AGENT_MENTION = { active: true, items: items, index: 0, kind: kind, from: from };
  agentMentionRender();
}
async function agentCommand(text) {
  const parts = text.slice(1).split(' ').filter((x) => x !== '');
  const cmd = parts[0];
  const args = parts.slice(1);
  const needBook = function () { if (!args[0]) { agentLocalLine('缺少 bookKey：' + cmd + ' <bookKey> …', 'bad'); return true; } return false; };
  if (cmd === 'help') {
    agentLocalLine('命令：' + AGENT_COMMANDS.map(function (c) { return c.cmd; }).join('  ') + '；消息里 @技能名 可点名技能');
  } else if (cmd === 'new') {
    try { const r = await post('/agent/session', { title: args.join(' ') || '新会话', bookKey: PROJECT || '' }); agentSetSession(r.sessionId); agentInit(); agentLocalLine('已新建会话 ' + r.sessionId.slice(0, 8) + (PROJECT ? '（项目 ' + PROJECT.slice(0, 20) + '）' : '')); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'stop') {
    try { await post('/agent/stop', { session: AGENT.session }); agentLocalLine('已请求停止'); agentRefresh(); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'auto') {
    const on = args[0] ? args[0] === 'on' : !$('agent-auto').checked;
    $('agent-auto').checked = on;
    try { await post('/agent/config', { approvalMode: on ? 'auto' : 'manual' }); agentLocalLine('审批模式：' + (on ? 'auto' : 'manual')); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'tools') {
    try { const c = await api('/agent/config'); agentLocalLine('工具：' + (c.tools || []).join('、')); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'skills') {
    try { const c = await api('/agent/skills'); agentLocalLine('技能：' + (c.skills || []).map(function (x) { return x.name; }).join('、')); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'translate') {
    if (needBook()) return;
    try {
      const r = await post('/run', { bookKey: args[0], job: 'translate', options: { level: ['expire', 'normal', 'all'].indexOf(args[1]) >= 0 ? args[1] : 'expire', maxChapters: Number(args[2]) || 0 } });
      agentLocalLine('已入队 #' + r.id + '（translate ' + args[0] + '）；「任务」页看进度');
    } catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'glossary') {
    if (needBook()) return;
    try { const r = await post('/run', { bookKey: args[0], job: 'glossary' }); agentLocalLine('已入队 #' + r.id + '（glossary ' + args[0] + '）'); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else if (cmd === 'check') {
    if (needBook()) return;
    try { const r = await post('/run', { bookKey: args[0], job: 'check', options: { propose: args[1] === 'propose' } }); agentLocalLine('已入队 #' + r.id + '（check ' + args[0] + '）'); }
    catch (e) { agentLocalLine('失败：' + e.message, 'bad'); }
  } else {
    agentLocalLine('未知命令 /' + cmd + '；/help 查看命令表', 'bad');
  }
}
$('agent-rename').addEventListener('click', function () { agentRenameSession(''); });
$('agent-delete').addEventListener('click', function () { agentDeleteSession(''); });
$('agent-sys').addEventListener('click', async function () {  const panel = $('agent-syseditor');
  if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
  if (!AGENT.session) { toast('先新建会话'); return; }
  try {
    const snap = await api('/agent/snapshot?session=' + encodeURIComponent(AGENT.session));
    $('agent-sys-text').value = (snap.session && snap.session.personality) || '';
    panel.style.display = 'block';
    $('agent-sys-text').focus();
  } catch (e) { toast(e.message, true); }
});
$('agent-sys-save').addEventListener('click', async function () {
  try {
    await post('/agent/personality', { session: AGENT.session, text: $('agent-sys-text').value });
    toast('系统指令已保存（下一轮生效）');
    $('agent-syseditor').style.display = 'none';
  } catch (e) { toast(e.message, true); }
});
$('agent-sys-close').addEventListener('click', function () { $('agent-syseditor').style.display = 'none'; });
$('agent-skills-btn').addEventListener('click', async function () {
  const panel = $('agent-skillspanel');
  if (panel.style.display === 'block') { panel.style.display = 'none'; return; }
  panel.style.display = 'block';
  $('agent-skill-viewbox').style.display = 'none';
  $('agent-skill-create').style.display = 'none';
  await renderSkillsPanel();
});
$('agent-skills-close').addEventListener('click', function () { $('agent-skillspanel').style.display = 'none'; });
let agentSkillEdit = null;   // 当前查看/编辑的文件 {name, path, content}
const skillWritable = (name) => ((AGENT_SKILLS || []).find((s) => s.name === name) || {}).writable === true;
function agentSkillViewHead(name, relPath) {
  const head = $('agent-skill-view-head');
  head.textContent = '';
  const label = document.createElement('b'); label.textContent = name + '/' + relPath; head.appendChild(label);
  if (!skillWritable(name)) {
    const ro = document.createElement('span'); ro.className = 'muted'; ro.textContent = '（内置，只读）'; head.appendChild(ro);
    return;
  }
  const editBtn = document.createElement('button'); editBtn.className = 'btn ghost'; editBtn.textContent = '编辑';
  editBtn.addEventListener('click', function () {
    $('agent-skill-view').style.display = 'none';
    $('agent-skill-editor').style.display = 'block';
    $('agent-skill-edit-text').value = agentSkillEdit ? agentSkillEdit.content : '';
    $('agent-skill-edit-text').focus();
  });
  head.appendChild(editBtn);
  if (relPath !== 'SKILL.md') {
    const delFile = document.createElement('button'); delFile.className = 'btn ghost'; delFile.textContent = '删除此文件';
    delFile.addEventListener('click', async function () {
      if (!confirm('删除 ' + name + '/' + relPath + '？')) return;
      try { await post('/agent/skill/delete', { name: name, path: relPath }); toast('文件已删除'); await renderSkillsPanel(); agentOpenSkillFile(name, 'SKILL.md'); }
      catch (e) { toast(e.message, true); }
    });
    head.appendChild(delFile);
  }
  const delSkill = document.createElement('button'); delSkill.className = 'btn danger'; delSkill.textContent = '删除技能';
  delSkill.addEventListener('click', async function () {
    if (!confirm('删除整个技能 ' + name + '（含全部文件）？')) return;
    try { await post('/agent/skill/delete', { name: name }); toast('技能已删除'); $('agent-skill-viewbox').style.display = 'none'; await renderSkillsPanel(); }
    catch (e) { toast(e.message, true); }
  });
  head.appendChild(delSkill);
}
async function agentOpenSkillFile(name, relPath) {
  const box = $('agent-skill-viewbox');
  const view = $('agent-skill-view');
  $('agent-skill-editor').style.display = 'none';
  view.style.display = 'block';
  box.style.display = 'block';
  view.textContent = '加载中…';
  try {
    const r = await api('/agent/skill/file?name=' + encodeURIComponent(name) + '&path=' + encodeURIComponent(relPath));
    agentSkillEdit = { name: name, path: r.path, content: r.content };
    agentSkillViewHead(name, r.path);
    view.textContent = (r.truncated ? '（内容过长，已截断到前 100000 字）' : '') + r.content;
  } catch (e) { view.textContent = '读取失败：' + e.message; }
}
async function renderSkillsPanel() {
  const list = $('agent-skills-list');
  list.innerHTML = '<div class="muted">加载中…</div>';
  let skills = [];
  try { skills = (await api('/agent/skills')).skills || []; } catch (e) { list.textContent = '读取失败：' + e.message; return; }
  AGENT_SKILLS = skills;   // 面板打开即目录最新态，顺带刷新 @候选缓存
  if (skills.length === 0) { list.textContent = '技能目录为空'; return; }
  list.textContent = '';
  for (const s of skills) {
    const row = document.createElement('div'); row.className = 'skill-row';
    const head = document.createElement('div');
    const name = document.createElement('b'); name.textContent = s.name; head.appendChild(name);
    const badge = document.createElement('span'); badge.className = 'badge'; badge.textContent = s.source === 'user' ? '用户' : '内置';
    if (s.source === 'user') badge.style.fontWeight = '700';
    head.appendChild(badge);
    if (s.hidden) { const h = document.createElement('span'); h.className = 'badge'; h.textContent = '隐藏'; head.appendChild(h); }
    row.appendChild(head);
    if (s.description) { const d = document.createElement('div'); d.className = 'muted'; d.textContent = s.description; row.appendChild(d); }
    const files = document.createElement('div'); files.className = 'skill-files';
    for (const f of (s.files || [])) {
      const chip = document.createElement('span'); chip.className = 'skill-file'; chip.textContent = f;
      chip.addEventListener('click', function (ev) { ev.stopPropagation(); agentOpenSkillFile(s.name, f); });
      files.appendChild(chip);
    }
    row.appendChild(files);
    row.addEventListener('click', function () {
      const open = row.classList.contains('open');
      list.querySelectorAll('.skill-row').forEach(function (r) { r.classList.remove('open', 'sel'); });
      if (!open) row.classList.add('open', 'sel');
      $('agent-skill-viewbox').style.display = 'none';
    });
    list.appendChild(row);
  }
}
$('agent-skill-new').addEventListener('click', function () {
  const form = $('agent-skill-create');
  form.style.display = form.style.display === 'block' ? 'none' : 'block';
  $('agent-skill-new-name').focus();
});
$('agent-skill-create-cancel').addEventListener('click', function () { $('agent-skill-create').style.display = 'none'; });
$('agent-skill-create-save').addEventListener('click', async function () {
  try {
    await post('/agent/skill/create', { name: $('agent-skill-new-name').value.trim(), description: $('agent-skill-new-desc').value.trim() });
    toast('技能已创建（用户技能，可编辑）');
    $('agent-skill-create').style.display = 'none';
    $('agent-skill-new-name').value = ''; $('agent-skill-new-desc').value = '';
    await renderSkillsPanel();
  } catch (e) { toast(e.message, true); }
});
$('agent-skill-edit-save').addEventListener('click', async function () {
  if (!agentSkillEdit) return;
  try {
    await post('/agent/skill/save', { name: agentSkillEdit.name, path: agentSkillEdit.path, content: $('agent-skill-edit-text').value });
    toast('已保存（无需重启，下轮对话即生效）');
    agentSkillEdit.content = $('agent-skill-edit-text').value;
    $('agent-skill-editor').style.display = 'none';
    $('agent-skill-view').style.display = 'block';
    $('agent-skill-view').textContent = agentSkillEdit.content;
  } catch (e) { toast(e.message, true); }
});
$('agent-skill-edit-cancel').addEventListener('click', function () {
  $('agent-skill-editor').style.display = 'none';
  $('agent-skill-view').style.display = 'block';
});
$('agent-input').addEventListener('input', function () {
  agentSkillsCache().then(function () { agentMentionUpdate(); });
});
$('agent-input').addEventListener('input', agentGrowInput);
window.addEventListener('resize', agentGrowInput);
$('agent-log').addEventListener('scroll', function () {
  if (AGENT.lockScroll) return;
  AGENT.pinned = agentAtBottom();
  agentShowBottom(!AGENT.pinned);
});
$('agent-bottom').addEventListener('click', agentScrollBottom);
agentGrowInput();
paintIcons();
setContentMode('agent');
refresh(); loadSettings(); loadRules(); loadPrompts(); agentInit();
</script>
</body>
</html>`;
