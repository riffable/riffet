// Recording format: one JSON object per HTTP exchange (JSONL). The format of the first prototype is a subset:
// `t0` (request start, epoch ms) is the only field added; readers fall back to the exchange id (start order) when it is missing.
import { readFileSync } from 'node:fs';
import { splitEnvelopes, decompress, parseProto } from './protobuf.js';

export type WireLabel = 'agent' | 'control';

export interface Exchange {
  label: WireLabel;
  id: number;
  how?: string;
  method?: string;
  path: string;
  t0?: number;
  reqHeaders?: Record<string, string | string[] | undefined>;
  /** base64 */
  reqBody?: string;
  status?: number;
  resHeaders?: Record<string, string | string[] | undefined>;
  chunks?: { t: number; b: string }[];
  ms?: number;
  /** Body withheld by the recorder (auth exchanges). */
  redacted?: boolean;
  error?: string;
}

export function labelForPath(path: string): WireLabel {
  return path.startsWith('/agent.v1.') || path.includes('.BidiService/') ? 'agent' : 'control';
}

export function readRecording(file: string): Exchange[] {
  const out: Exchange[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    out.push(JSON.parse(line) as Exchange);
  }
  return out;
}

function header(h: Exchange['reqHeaders'], name: string): string | undefined {
  const v = h?.[name];
  return Array.isArray(v) ? v[0] : v;
}

export const reqHeader = (x: Exchange, name: string) => header(x.reqHeaders, name);
export const resHeader = (x: Exchange, name: string) => header(x.resHeaders, name);
export const requestBody = (x: Exchange) => Buffer.from(x.reqBody ?? '', 'base64');
export const responseBody = (x: Exchange) => Buffer.concat((x.chunks ?? []).map((c) => Buffer.from(c.b, 'base64')));

export type Direction = 'client' | 'server';

export interface WireMessage {
  dir: Direction;
  /** x-request-id of the exchange the message belongs to. */
  rid: string;
  /** Exchange id in the recording. */
  exchange: number;
  /** Sort key: epoch ms, or an ordinal when the recording has no t0. */
  at: number;
  /** Position inside its exchange. */
  index: number;
  label: string;
  payload: Buffer;
  endStream?: boolean;
  seqno?: number;
}

/** Unwraps BidiAppendRequest{1 data(hex), 3 append_seqno, 4 data_binary} to the AgentClientMessage bytes. */
export function bidiAppendData(x: Exchange): { data: Buffer; seqno?: number } | null {
  let body = requestBody(x);
  try {
    body = decompress(body, reqHeader(x, 'content-encoding'));
    const f = parseProto(body);
    const bin = f.find((e) => e.n === 4 && e.kind === 'bytes');
    const hex = f.find((e) => e.n === 1 && e.kind === 'bytes');
    const seq = f.find((e) => e.n === 3 && e.kind === 'varint');
    const data = bin?.kind === 'bytes' ? bin.value : hex?.kind === 'bytes' ? Buffer.from(hex.value.toString(), 'hex') : Buffer.alloc(0);
    return { data, seqno: seq?.kind === 'varint' ? Number(seq.value) : undefined };
  } catch {
    return null;
  }
}

export function rid(x: Exchange): string {
  return reqHeader(x, 'x-request-id') ?? `#${x.id}`;
}

/**
 * Agent-plane messages in time order. Without `t0` (old recordings) a stream's server messages are placed
 * right after the stream opens; ordering against later client appends is approximate.
 */
export function agentMessages(recording: Exchange[]): WireMessage[] {
  const out: WireMessage[] = [];
  recording.forEach((x) => {
    const order = x.id;
    if (x.label !== 'agent') return;
    if (x.path.includes('BidiAppend')) {
      const d = bidiAppendData(x);
      if (!d) return;
      out.push({ dir: 'client', rid: rid(x), exchange: x.id, at: x.t0 ?? order, index: 0, label: 'BidiAppend', payload: d.data, seqno: d.seqno });
    } else if (x.path.includes('RunSSE')) {
      const enc = resHeader(x, 'connect-content-encoding') ?? 'gzip';
      const reqEnv = splitEnvelopes(requestBody(x), reqHeader(x, 'connect-content-encoding') ?? enc)[0];
      out.push({ dir: 'client', rid: rid(x), exchange: x.id, at: x.t0 ?? order, index: 0, label: 'RunSSE request', payload: reqEnv?.payload ?? requestBody(x) });
      // Offsets are per chunk; envelopes are assigned the offset of the chunk that completes them.
      let acc = Buffer.alloc(0);
      let emitted = 0;
      let k = 0;
      for (const c of x.chunks ?? []) {
        acc = Buffer.concat([acc, Buffer.from(c.b, 'base64')]);
        const envs = splitEnvelopes(acc, enc);
        for (; emitted < envs.length; emitted++) {
          const e = envs[emitted]!;
          out.push({ dir: 'server', rid: rid(x), exchange: x.id, at: x.t0 !== undefined ? x.t0 + c.t : order + 0.5 + c.t / 1e9, index: ++k, label: e.flags & 2 ? 'end-stream' : 'RunSSE', payload: e.payload, endStream: Boolean(e.flags & 2) });
        }
      }
    }
  });
  return out.sort((a, b) => a.at - b.at || a.index - b.index);
}
