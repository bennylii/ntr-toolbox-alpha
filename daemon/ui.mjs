// daemon/ui.mjs —— 本地控制台组装器（零依赖；无构建步骤；将 daemon/ui/* 组装为单 <script> 页）
import fs from 'node:fs';
import { renderMarkdown } from './ui/markdown.mjs';

const readUi = (name) => fs.readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8');

const JS_FILES = [
  'diag.js',
  'core.js',
  'books.js',
  'workspace.js',
  'pool.js',
  'settings.js',
  'rules-prompts.js',
  'jobs-status.js',
  'agent.js',
  'review.js',
  'review-auto.js',
  'init.js',
];

const css = readUi('styles.css');
const bodyHtml = readUi('layout.html');
const scriptParts = [renderMarkdown.toString(), ...JS_FILES.map(readUi)];

const scriptTagRe = /<\/?script\b/i;
for (const part of [css, bodyHtml, ...scriptParts]) {
  if (scriptTagRe.test(part)) {
    throw new Error('daemon/ui source parts must not contain script tags');
  }
}

export const UI_HTML = [
  '<!doctype html><html lang="zh"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>NTR Daemon 控制台</title>',
  '<style>', css, '</style></head><body>',
  bodyHtml,
  '<script>', scriptParts.join('\n'), '</script></body></html>',
].join('\n');

export { renderMarkdown };
