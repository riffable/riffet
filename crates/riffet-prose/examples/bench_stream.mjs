// pnpm build:prose --wasm-only && node --import tsx crates/riffet-prose/examples/bench_stream.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeProseDocument, decodeProseStreamDelta, PROSE_FLAGS } from '../../../packages/timeline/src/prose/wire.ts';

const asset = new URL('../../../apps/web/src/lib/generated/riffet_prose.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(readFileSync(asset), {});
const api = instance.exports;
const enc = new TextEncoder();
assert.equal(typeof api.riffet_prose_wasm_stream_delta, 'function');

assert.equal(typeof api.riffet_prose_wasm_stream_patch, 'function');

function update(handle, text, streaming, previous, base) {
  const source = enc.encode(text);
  const ptr = api.riffet_prose_alloc(source.length);
  try {
    new Uint8Array(api.memory.buffer, ptr, source.length).set(source);
    const run = base !== undefined ? api.riffet_prose_wasm_stream_patch
      : previous ? api.riffet_prose_wasm_stream_delta : api.riffet_prose_wasm_stream_update;
    const size = run(handle, ptr, source.length, Number(streaming), base);
    assert.ok(size > 0);
    const data = new Uint8Array(api.memory.buffer, api.riffet_prose_wasm_result_ptr(), size).slice();
    const doc = previous ? decodeProseStreamDelta(data, previous) : decodeProseDocument(data);
    return { doc, size, input: source.length };
  } finally {
    api.riffet_prose_dealloc(ptr, source.length);
  }
}

function compare(frames) {
  const full = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
  const incremental = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
  const append = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
  let previous;
  let priorSource;
  let priorDoc;
  let sizes;
  try {
    for (const [text, streaming] of frames) {
      const original = update(full, text, streaming);
      const patch = update(incremental, text, streaming, previous);
      assert.deepStrictEqual(patch.doc, original.doc);
      previous = patch.doc;
      const base = priorSource && text.startsWith(priorSource) ? Buffer.byteLength(priorSource) : 0;
      const appended = update(append, base ? text.slice(priorSource.length) : text, streaming, base ? priorDoc : null, base);
      assert.deepStrictEqual(appended.doc, original.doc);
      priorDoc = appended.doc;
      priorSource = streaming ? text : undefined;
      sizes = { fullInput: original.input, patchInput: appended.input, fullBytes: original.size, deltaBytes: appended.size };
    }
    return sizes;
  } finally {
    api.riffet_prose_wasm_stream_free(full);
    api.riffet_prose_wasm_stream_free(incremental);
    api.riffet_prose_wasm_stream_free(append);
  }
}

const stale = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
update(stale, '中文', true, null, 0);
assert.equal(api.riffet_prose_wasm_stream_patch(stale, 0, 0, 1, 2), 0); // UTF-16 length is not a byte offset.
api.riffet_prose_wasm_stream_free(stale);
assert.equal(api.riffet_prose_wasm_stream_patch(stale, 0, 0, 1, 6), 0);

const prefix = '# 标题🌍\n\n**文字**\n\n# 标题🌍\n\n';
const rich = prefix + '当前段落\n\n```ts\nlet x = 1;\n```\n\n';
compare([['\uFEFF中文\n\n尾', true], ['\uFEFF中文\n\n尾部', true], ['\uFEFF中文\n\n尾部！', false]]);
compare([
  [prefix + '当', true], [prefix + '当前', true], [rich + '第', true],
  [rich + '第二段\n\n# 标题🌍\n\n尾部', true], [rich + '第二段\n\n# 标题🌍\n\n尾部！', false],
  ['重新开始\n\n[链接][a]', true], ['重新开始\n\n[链接][a]…', true],
  ['重新开始\n\n[链接][a]…\n\n[a]: https://example.org', true],
  ['改写前缀\n\n结论', true], ['改写前缀\n\n结论2', true], ['不同前缀\n\n结束', false],
]);

for (const blocks of [32, 128, 512, 2048]) {
  const start = ('a'.repeat(62) + '\n\n').repeat(blocks) + 'here';
  // The second frame publishes the settled flags and hashes. Only the final 64-byte append is measured.
  const sizes = compare([[start.slice(0, -1), true], [start, true], [start + 'b'.repeat(64), true]]);
  assert.equal(sizes.patchInput, 64);
  console.log({ blocks, ...sizes });
}
