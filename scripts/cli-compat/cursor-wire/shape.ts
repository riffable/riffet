// Data-free shape of a recording: message kinds and field-number sets only. No strings, ids, bytes or hosts.
import { readFileSync, writeFileSync } from 'node:fs';
import { decompress, mergeTree, protoShape, sortTree, splitEnvelopes, type FieldTree } from './protobuf.js';
import { agentMessages, readRecording, requestBody, reqHeader, resHeader, responseBody, type Exchange } from './recording.js';

export interface BodyShape {
  format: 'proto' | 'json' | 'empty' | 'withheld' | 'unknown';
  fields: FieldTree;
}

export interface KindShape {
  count: number;
  fields: FieldTree;
}

export interface ShapeFile {
  version: 1;
  clientVersions: string[];
  control: Record<string, { count: number; status: number[]; request: BodyShape; response: BodyShape }>;
  agent: { client: Record<string, KindShape>; server: Record<string, KindShape> };
  /** Consecutive repeats collapsed. Informational: diff reports it but does not fail on it. */
  sequence: { client: string[]; server: string[] };
}

const MAX_JSON_DEPTH = 1;

/** Top-level JSON keys only (the schema, not map contents), and only identifier-like ones; others collapse to `*`. */
export function jsonShape(value: unknown, depth = 0): FieldTree {
  const tree: FieldTree = {};
  if (depth >= MAX_JSON_DEPTH || value === null || typeof value !== 'object') return tree;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const [k, v] of Object.entries(item)) {
      const key = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k) ? k : '*';
      mergeTree((tree[key] ??= {}), jsonShape(v, depth + 1));
    }
  }
  return sortTree(tree);
}

function bodyShape(raw: Buffer, contentType: string | undefined, encoding: string | undefined, withheld: boolean): BodyShape {
  if (withheld) return { format: 'withheld', fields: {} };
  if (raw.length === 0) return { format: 'empty', fields: {} };
  let body: Buffer;
  try {
    body = decompress(raw, encoding);
  } catch {
    return { format: 'unknown', fields: {} };
  }
  const ct = contentType ?? '';
  if (ct.includes('json')) {
    try {
      return { format: 'json', fields: jsonShape(JSON.parse(body.toString('utf8'))) };
    } catch {
      return { format: 'unknown', fields: {} };
    }
  }
  if (ct.includes('proto')) return { format: 'proto', fields: protoShape(body) };
  return { format: 'unknown', fields: {} };
}

function mergeBody(into: BodyShape, from: BodyShape): BodyShape {
  const rank = (b: BodyShape) => (b.format === 'empty' ? 0 : b.format === 'unknown' ? 1 : b.format === 'withheld' ? 2 : 3);
  const base = rank(from) > rank(into) ? { format: from.format, fields: into.fields } : into;
  mergeTree(base.fields, from.fields);
  return { format: base.format, fields: sortTree(base.fields) };
}

const topKind = (fields: FieldTree): string => Object.keys(fields).join(',') || '-';

function collapse(items: string[]): string[] {
  return items.filter((s, i) => s !== items[i - 1]);
}

export function buildShape(recording: Exchange[]): ShapeFile {
  const versions = new Set<string>();
  const control: ShapeFile['control'] = {};
  for (const x of recording) {
    const v = reqHeader(x, 'x-cursor-client-version');
    if (v && /^[\w.-]{1,64}$/.test(v)) versions.add(v);
    if (x.label !== 'control' || x.error) continue;
    const entry = (control[x.path] ??= { count: 0, status: [], request: { format: 'empty', fields: {} }, response: { format: 'empty', fields: {} } });
    entry.count++;
    if (x.status !== undefined && !entry.status.includes(x.status)) entry.status.push(x.status);
    entry.request = mergeBody(entry.request, bodyShape(requestBody(x), reqHeader(x, 'content-type'), reqHeader(x, 'content-encoding'), Boolean(x.redacted)));
    entry.response = mergeBody(entry.response, bodyShape(responseBody(x), resHeader(x, 'content-type'), resHeader(x, 'content-encoding'), Boolean(x.redacted)));
  }
  for (const e of Object.values(control)) e.status.sort((a, b) => a - b);

  const agent: ShapeFile['agent'] = { client: {}, server: {} };
  const sequence = { client: [] as string[], server: [] as string[] };
  for (const m of agentMessages(recording)) {
    let fields: FieldTree;
    let kind: string;
    if (m.endStream) {
      kind = 'end-stream';
      try {
        fields = jsonShape(JSON.parse(m.payload.toString('utf8')));
      } catch {
        fields = {};
      }
    } else {
      fields = protoShape(m.payload);
      kind = topKind(fields);
      if (m.dir === 'client') kind = `${m.label === 'RunSSE request' ? 'run' : 'append'}:${kind}`;
    }
    const slot = (agent[m.dir][kind] ??= { count: 0, fields: {} });
    slot.count++;
    mergeTree(slot.fields, fields);
    slot.fields = sortTree(slot.fields);
    sequence[m.dir].push(kind);
  }
  const sorted = (r: Record<string, KindShape>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })));
  return {
    version: 1,
    clientVersions: [...versions].sort(),
    control: Object.fromEntries(Object.entries(control).sort(([a], [b]) => a.localeCompare(b))),
    agent: { client: sorted(agent.client), server: sorted(agent.server) },
    sequence: { client: collapse(sequence.client), server: collapse(sequence.server) },
  };
}

function flatten(prefix: string, tree: FieldTree, out: Set<string>): void {
  for (const [k, v] of Object.entries(tree)) {
    out.add(`${prefix}.${k}`);
    flatten(`${prefix}.${k}`, v, out);
  }
}

/** Every comparable item of a shape as a stable string. Counts and sequences are excluded. */
export function shapeItems(s: ShapeFile): Set<string> {
  const out = new Set<string>();
  for (const [path, e] of Object.entries(s.control)) {
    out.add(`control ${path}`);
    for (const dir of ['request', 'response'] as const) {
      out.add(`control ${path} ${dir} format=${e[dir].format}`);
      flatten(`control ${path} ${dir}`, e[dir].fields, out);
    }
  }
  for (const dir of ['client', 'server'] as const) {
    for (const [kind, k] of Object.entries(s.agent[dir])) {
      out.add(`agent ${dir} kind ${kind}`);
      flatten(`agent ${dir} ${kind}`, k.fields, out);
    }
  }
  return out;
}

export interface ShapeDiff {
  added: string[];
  removed: string[];
  sequenceChanged: string[];
}

export function diffShapes(base: ShapeFile, next: ShapeFile): ShapeDiff {
  const a = shapeItems(base);
  const b = shapeItems(next);
  const sequenceChanged = (['client', 'server'] as const).filter((d) => base.sequence[d].join(' ') !== next.sequence[d].join(' '));
  return { added: [...b].filter((x) => !a.has(x)).sort(), removed: [...a].filter((x) => !b.has(x)).sort(), sequenceChanged };
}

export function readShape(file: string): ShapeFile {
  const s = JSON.parse(readFileSync(file, 'utf8')) as ShapeFile;
  if (s.version !== 1) throw new Error(`${file}: unsupported shape version`);
  return s;
}

export function cmdShape(argv: string[]): number {
  const [input, ...rest] = argv;
  const outIdx = rest.indexOf('--out');
  if (!input) throw new Error('usage: cursor-wire shape <recording.jsonl> [--out <shape.json>]');
  const text = `${JSON.stringify(buildShape(readRecording(input)), null, 2)}\n`;
  if (outIdx >= 0 && rest[outIdx + 1]) writeFileSync(rest[outIdx + 1]!, text);
  else process.stdout.write(text);
  return 0;
}

export function cmdDiff(argv: string[]): number {
  const [baseFile, nextFile] = argv;
  if (!baseFile || !nextFile) throw new Error('usage: cursor-wire diff <base.shape.json> <new.shape.json>');
  const d = diffShapes(readShape(baseFile), readShape(nextFile));
  for (const x of d.removed) console.log(`- ${x}`);
  for (const x of d.added) console.log(`+ ${x}`);
  for (const dir of d.sequenceChanged) console.log(`~ ${dir} message order changed (informational)`);
  if (d.added.length + d.removed.length === 0) {
    console.log('no field or message-kind changes');
    return 0;
  }
  console.log(`${d.added.length} added, ${d.removed.length} removed: the mock may need to change`);
  return 1;
}
