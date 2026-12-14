import { formatProto } from './protobuf.js';
import { agentMessages, readRecording, rid, requestBody, reqHeader, resHeader, responseBody, type Exchange } from './recording.js';
import { buildShape } from './shape.js';
import { decompress, treeSignature } from './protobuf.js';

interface DecodeOptions {
  file: string;
  shapes: boolean;
  rid?: string;
  control: boolean;
}

function parseDecodeArgs(argv: string[]): DecodeOptions {
  const [file, ...rest] = argv;
  if (!file || file.startsWith('--')) throw new Error('usage: cursor-wire decode <recording.jsonl> [--shapes] [--rid <x-request-id>] [--control]');
  const ridIdx = rest.indexOf('--rid');
  return { file, shapes: rest.includes('--shapes'), control: rest.includes('--control'), rid: ridIdx >= 0 ? rest[ridIdx + 1] : undefined };
}

function bodyText(x: Exchange, dir: 'request' | 'response', shapes: boolean): string {
  const raw = dir === 'request' ? requestBody(x) : responseBody(x);
  const ct = (dir === 'request' ? reqHeader(x, 'content-type') : resHeader(x, 'content-type')) ?? '';
  if (x.redacted) return '  <withheld>';
  if (raw.length === 0) return '  <empty>';
  let body: Buffer;
  try {
    body = decompress(raw, dir === 'request' ? reqHeader(x, 'content-encoding') : resHeader(x, 'content-encoding'));
  } catch {
    return `  <${raw.length} bytes>`;
  }
  if (ct.includes('json')) return `  ${shapes ? '<json>' : body.toString('utf8').slice(0, 400)}`;
  if (!ct.includes('proto')) return `  <${body.length} bytes>`;
  return shapes ? `  ${treeSignature(buildShapeOf(body))}` : formatProto(body, 1);
}

function buildShapeOf(body: Buffer) {
  return buildShape([{ label: 'control', id: 0, path: '/x', reqHeaders: { 'content-type': 'application/proto' }, reqBody: body.toString('base64') }]).control['/x']!.request.fields;
}

export function cmdDecode(argv: string[]): number {
  const o = parseDecodeArgs(argv);
  const rec = readRecording(o.file);
  const msgs = agentMessages(rec).filter((m) => !o.rid || m.rid === o.rid);
  const base = rec.find((x) => x.t0 !== undefined)?.t0;
  for (const m of msgs) {
    const when = base !== undefined && m.at > 1e9 ? `+${((m.at - base) / 1000).toFixed(3)}s` : `#${m.exchange}`;
    const arrow = m.dir === 'client' ? 'C>' : 'S<';
    console.log(`[${when}] ${arrow} rid=${m.rid} ${m.label}${m.seqno !== undefined ? ` seq=${m.seqno}` : ''}`);
    if (m.endStream) console.log(`  ${m.payload.toString('utf8').slice(0, 200)}`);
    else if (o.shapes) console.log(`  ${treeSignature(buildShapeOf(m.payload))}`);
    else console.log(formatProto(m.payload, 1));
  }
  if (o.control) {
    for (const x of rec.filter((e) => e.label === 'control' && (!o.rid || rid(e) === o.rid))) {
      console.log(`[#${x.id}] ${x.method} ${x.path} status=${x.status}`);
      console.log('  request:');
      console.log(bodyText(x, 'request', o.shapes));
      console.log('  response:');
      console.log(bodyText(x, 'response', o.shapes));
    }
  }
  return 0;
}
