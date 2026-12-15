'use strict';

const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const tag = `${process.platform}-${process.arch}`;
const musl =
  process.platform === 'linux' &&
  existsSync(join(root, 'bin/prose', `riffet-prose-${tag}-musl.node`)) &&
  !process.report.getReport()?.header?.glibcVersionRuntime;
const addonPath = join(root, 'bin/prose', `riffet-prose-${tag}${musl ? '-musl' : ''}.node`);

const prose = require(addonPath);
assert.match(prose.buildHash, /^[0-9a-f]{64}$/, 'valid buildHash');

const docBuf = prose.parse('# Title\n\n**结论：**正文 `src/app.ts:42` $E=mc^2$\n\n```ts\nconst x = 42;\n```', 0x2e);
assert.ok(Buffer.isBuffer(docBuf) && docBuf.length >= 52, 'non-empty RPRS buffer');
assert.equal(docBuf.subarray(0, 4).toString('ascii'), 'RPRS');

const hlBuf = prose.highlight('rust', 'pub fn main() { let x = 1; }');
assert.equal(hlBuf.subarray(0, 4).toString('ascii'), 'RPHL');

const mathBuf = prose.mathLayout('\\frac{a+b}{c}', true);
assert.equal(mathBuf.subarray(0, 4).toString('ascii'), 'RPMT');

const vis = prose.visibleText('**结论：**看 [文档](https://example.com)');
assert.equal(vis.trim(), '结论：看 文档');

const ex = JSON.parse(prose.excerpt('Short text', 12000, 48000));
assert.equal(ex.source, 'Short text');
assert.equal(ex.total, undefined);

const sel = JSON.parse(prose.sliceSelection('Hello **world**!', 6, 11));
assert.equal(sel.plain, 'world');

const handle = prose.streamNew(0x2e);
assert.ok(handle > 0, 'stream handle allocated');
const s1 = prose.streamUpdate(handle, 'First paragraph.\n\nSecond **bold', true);
assert.equal(s1.subarray(0, 4).toString('ascii'), 'RPRS');
const s2 = prose.streamUpdate(handle, 'First paragraph.\n\nSecond **bold** done.', false);
assert.equal(s2.subarray(0, 4).toString('ascii'), 'RPRS');
prose.streamFree(handle);

console.log(`riffet-prose smoke ok (${prose.buildHash.slice(0, 12)})`);
