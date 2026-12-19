// 在临时副本上执行真实生成器，错误输入不应覆盖上一次产物。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { VERSION } from '../daemon/version.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-dev-version-'));
const src = 'ntr-toolbox-alpha.user.js';
const dev = path.join(dir, 'ntr-toolbox-alpha.dev.user.js');
const panel = /^    const VERSION = '([^']+)';/m;
const header = /^\/\/ @version\s+(\S+)/m;
const generate = text => {
  fs.writeFileSync(path.join(dir, src), text);
  execFileSync(process.execPath, ['tools/.gen-dev.mjs'], { cwd: dir, stdio: 'pipe' });
  return fs.readFileSync(dev, 'utf8');
};
try {
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.copyFileSync(new URL('./.gen-dev.mjs', import.meta.url), path.join(dir, 'tools/.gen-dev.mjs'));
  const original = fs.readFileSync(new URL('../' + src, import.meta.url), 'utf8');
  assert.equal(original.match(header)?.[1], VERSION);
  assert.ok(fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split('###')[0].includes(VERSION));
  const aligned = original.replace(panel, `    const VERSION = '${VERSION}';`);
  const output = generate(aligned);
  assert.equal(generate(aligned), output);
  assert.equal(output.match(header)?.[1], VERSION.slice(1) + '-dev');
  assert.equal(output.match(panel)?.[1], VERSION + '-dev');
  assert.match(output, /^\/\/ @name +NTR Toolbox Alpha \(dev\)$/m);
  assert.equal(output.split('\n').length, original.split('\n').length);
  assert.match(output, /const VERSION = 1;/);
  for (const bad of [aligned.replace(panel, "    const VERSION = 'v0';"), aligned.replace(panel, ''), aligned.replace(panel, '$&\n$&'), aligned.replace(header, '$&\n$&')]) {
    assert.throws(() => generate(bad), /版本|VERSION/);
    assert.equal(fs.readFileSync(dev, 'utf8'), output);
  }
  assert.equal(original.match(panel)?.[1], VERSION);
  console.log('通过正式版、开发版、重复生成及错误输入保护检查');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
