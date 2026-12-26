// pnpm build:prose --wasm-only && node --import tsx crates/riffet-prose/examples/bench_stream.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeProseDocument, decodeProseStreamDelta, PROSE_FLAGS } from '../../../packages/timeline/src/prose/wire.ts';

const asset = new URL('../../../apps/web/src/lib/generated/riffet_prose.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(readFileSync(asset), {});
const api = instance.exports;
const enc = new TextEncoder();
assert.equal(typeof api.riffet_prose_wasm_stream_delta, 'function');

function update(handle, text, streaming, previous) {
  const source = enc.encode(text);
  const ptr = api.riffet_prose_alloc(source.length);
  try {
    new Uint8Array(api.memory.buffer, ptr, source.length).set(source);
    const run = previous ? api.riffet_prose_wasm_stream_delta : api.riffet_prose_wasm_stream_update;
    const size = run(handle, ptr, source.length, Number(streaming));
    const data = new Uint8Array(api.memory.buffer, api.riffet_prose_wasm_result_ptr(), size).slice();
    const doc = previous ? decodeProseStreamDelta(data, previous) : decodeProseDocument(data);
    return { doc, size };
  } finally {
    api.riffet_prose_dealloc(ptr, source.length);
  }
}

function compare(frames) {
  const full = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
  const incremental = api.riffet_prose_wasm_stream_new(PROSE_FLAGS.DEFAULT);
  let previous;
  let sizes;
  try {
    for (const [text, streaming] of frames) {
      const original = update(full, text, streaming);
      const patch = update(incremental, text, streaming, previous);
      assert.deepStrictEqual(patch.doc, original.doc);
      previous = patch.doc;
      sizes = { fullBytes: original.size, deltaBytes: patch.size };
    }
    return sizes;
  } finally {
    api.riffet_prose_wasm_stream_free(full);
    api.riffet_prose_wasm_stream_free(incremental);
  }
}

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
  console.log({ blocks, ...sizes });
}
