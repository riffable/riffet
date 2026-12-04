// Schema-less protobuf walker and Connect envelope splitter. Envelope handling mirrors
// plugins/riffet/cursor/assets/live-tap.cjs (5-byte header: flags, big-endian length; flag 1 = compressed, 2 = end-of-stream).
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

export type ProtoField =
  | { n: number; kind: 'varint'; value: bigint }
  | { n: number; kind: 'bytes'; value: Buffer }
  | { n: number; kind: 'fixed64' | 'fixed32'; value: Buffer };

/** Field numbers above this are treated as a failed parse, so random bytes are not read as messages. */
const MAX_FIELD_NUMBER = 100_000;
const MAX_DEPTH = 8;

function readVarint(b: Buffer, start: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  let i = start;
  for (;;) {
    if (i >= b.length || shift > 63n) throw new Error('bad varint');
    const x = b[i++]!;
    value |= BigInt(x & 0x7f) << shift;
    shift += 7n;
    if (!(x & 0x80)) return [value, i];
  }
}

/** Throws when `b` is not a well-formed protobuf message. */
export function parseProto(b: Buffer): ProtoField[] {
  const out: ProtoField[] = [];
  let i = 0;
  while (i < b.length) {
    let key: bigint;
    [key, i] = readVarint(b, i);
    const n = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (n < 1 || n > MAX_FIELD_NUMBER) throw new Error('bad field number');
    if (wire === 0) {
      let value: bigint;
      [value, i] = readVarint(b, i);
      out.push({ n, kind: 'varint', value });
    } else if (wire === 2) {
      let len: bigint;
      [len, i] = readVarint(b, i);
      const l = Number(len);
      if (i + l > b.length) throw new Error('truncated field');
      out.push({ n, kind: 'bytes', value: b.subarray(i, i + l) });
      i += l;
    } else if (wire === 1 || wire === 5) {
      const l = wire === 1 ? 8 : 4;
      if (i + l > b.length) throw new Error('truncated field');
      out.push({ n, kind: wire === 1 ? 'fixed64' : 'fixed32', value: b.subarray(i, i + l) });
      i += l;
    } else throw new Error('bad wire type');
  }
  return out;
}

export function tryParseProto(b: Buffer): ProtoField[] | null {
  try {
    return parseProto(b);
  } catch {
    return null;
  }
}

/** Valid, control-free UTF-8 text. */
function asText(b: Buffer): string | null {
  const s = b.toString('utf8');
  // eslint-disable-next-line no-control-regex
  return s.length > 0 && !/[\u0000-\u0008\u000b-\u001f�]/.test(s) ? s : null;
}

export type BytesClass =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'nested'; fields: ProtoField[] }
  | { kind: 'raw' };

/** Text wins over nested, matching the prototype dumper: printable strings are far more common than printable-only messages. */
export function classifyBytes(b: Buffer): BytesClass {
  if (b.length === 0) return { kind: 'empty' };
  const text = asText(b);
  if (text !== null) return { kind: 'text', text };
  const fields = tryParseProto(b);
  return fields ? { kind: 'nested', fields } : { kind: 'raw' };
}

/** Indented field tree. Strings are cut at `maxText` characters. */
export function formatProto(b: Buffer, indent = 0, maxText = 160): string {
  const fields = tryParseProto(b);
  if (!fields) return `${'  '.repeat(indent)}<${b.length} bytes>`;
  const pad = '  '.repeat(indent);
  const lines: string[] = [];
  for (const f of fields) {
    if (f.kind === 'varint') lines.push(`${pad}${f.n}: ${f.value}`);
    else if (f.kind !== 'bytes') lines.push(`${pad}${f.n}: <${f.kind}>`);
    else {
      const c = classifyBytes(f.value);
      if (c.kind === 'text') lines.push(`${pad}${f.n}: ${JSON.stringify(c.text.length > maxText ? `${c.text.slice(0, maxText)}…` : c.text)}`);
      else if (c.kind === 'nested' && indent < MAX_DEPTH) {
        lines.push(`${pad}${f.n} {`, formatProto(f.value, indent + 1, maxText), `${pad}}`);
      } else lines.push(`${pad}${f.n}: <${f.value.length} bytes>`);
    }
  }
  return lines.join('\n');
}

/** Field-number tree: field number to the union of the field numbers under it. Carries no values. */
export interface FieldTree {
  [field: string]: FieldTree;
}

export function mergeTree(into: FieldTree, from: FieldTree): void {
  for (const [k, v] of Object.entries(from)) mergeTree((into[k] ??= {}), v);
}

export function protoShape(b: Buffer, depth = 0): FieldTree {
  const tree: FieldTree = {};
  const fields = tryParseProto(b);
  if (!fields) return tree;
  for (const f of fields) {
    const child = (tree[String(f.n)] ??= {});
    if (f.kind === 'bytes' && depth < MAX_DEPTH) {
      const c = classifyBytes(f.value);
      if (c.kind === 'nested') mergeTree(child, protoShape(f.value, depth + 1));
    }
  }
  return sortTree(tree);
}

export function sortTree(t: FieldTree): FieldTree {
  const out: FieldTree = {};
  for (const k of Object.keys(t).sort((a, c) => (Number(a) - Number(c)) || a.localeCompare(c))) out[k] = sortTree(t[k]!);
  return out;
}

/** Compact one-line form, e.g. `4{1,3{1,2}}`. */
export function treeSignature(t: FieldTree): string {
  return Object.entries(t).map(([k, v]) => (Object.keys(v).length ? `${k}{${treeSignature(v)}}` : k)).join(',');
}

export interface Envelope {
  flags: number;
  payload: Buffer;
}

export function decompress(buf: Buffer, encoding: string | undefined): Buffer {
  if (encoding === 'gzip') return gunzipSync(buf);
  if (encoding === 'br') return brotliDecompressSync(buf);
  return buf;
}

/** Splits a Connect streaming body; a truncated tail (stream cut by the client) is dropped. */
export function splitEnvelopes(buf: Buffer, encoding: string | undefined = 'gzip'): Envelope[] {
  const out: Envelope[] = [];
  let i = 0;
  while (i + 5 <= buf.length) {
    const flags = buf[i]!;
    const len = buf.readUInt32BE(i + 1);
    if (i + 5 + len > buf.length) break;
    let payload = buf.subarray(i + 5, i + 5 + len);
    if (flags & 1) payload = decompress(payload, encoding);
    out.push({ flags, payload });
    i += 5 + len;
  }
  return out;
}
