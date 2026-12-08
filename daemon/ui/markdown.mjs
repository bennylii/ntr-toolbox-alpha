// daemon/ui/markdown.mjs —— 极简安全 Markdown 渲染（零依赖；单函数自包含，供服务端与页面内联共用）
export function renderMarkdown(src) {
  const mdEsc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const mdInline = (text) => {
    const stash = [];
    const keep = (html) => '\u0001' + (stash.push(html) - 1) + '\u0001';
    let s = mdEsc(text);
    s = s.replace(/`([^`]+)`/g, (m, code) => keep('<code>' + code + '</code>'));
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, href) => keep('<a href="' + href + '" target="_blank" rel="noopener">' + label + '</a>'));
    s = s.replace(/\[([^\]]+)\]\([^)\s]*\)/g, (m, label) => label);
    s = s.replace(/(^|[\s(（【])(https?:\/\/[^\s<)】）]+)/g, (m, pre, href) => {
      const tail = /([。，、；：！？）】”"'.。,;:!?)\]]+)$/.exec(href);
      const url = tail ? href.slice(0, href.length - tail[1].length) : href;
      return pre + keep('<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a>') + (tail ? tail[1] : '');
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    return s.replace(/\u0001(\d+)\u0001/g, (m, i) => stash[Number(i)]);
  };
  const mdCodeBlock = (lang, code) => {
    const label = String(lang || '').replace(/[^\w+#.-]/g, '').slice(0, 20) || 'text';
    return '<div class="code-block"><div class="code-head"><span>' + label + '</span>' +
      '<button class="icon-btn cp" type="button" data-copy>复制</button></div>' +
      '<pre class="code-body">' + mdEsc(code) + '</pre></div>';
  };
  const mdCells = (line) => String(line).trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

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
    if (para.length === 0) { para.push(line); i += 1; }
    out.push('<p>' + para.map(mdInline).join('<br>') + '</p>');
  }
  return out.join('');
}
