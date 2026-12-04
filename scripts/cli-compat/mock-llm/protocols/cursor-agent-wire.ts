import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

/**
 * Wire primitives for Cursor CLI's private protocol: schema-less protobuf plus Connect envelopes.
 * Field numbers live in `cursor-agent.ts`; nothing here knows a message layout.
 */

export type PbValue = number | Buffer;
export interface PbField { no: number; value: PbValue }

function readVarint(buf: Buffer, start: number): [number, number] {
  let result = 0;
  let shift = 0;
  let at = start;
  for (;;) {
    if (at >= buf.length) throw new Error('truncated varint');
    const byte = buf[at++]!;
    result += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return [result, at];
    shift += 7;
    if (shift > 63) throw new Error('varint overflow');
  }
}

/** Fixed-width fields are returned as their raw bytes. */
export function pbDecode(buf: Buffer): PbField[] {
  const out: PbField[] = [];
  let at = 0;
  while (at < buf.length) {
    let key: number;
    [key, at] = readVarint(buf, at);
    const no = Math.floor(key / 8);
    const wire = key & 7;
    if (no < 1) throw new Error('bad field number');
    if (wire === 0) {
      let value: number;
      [value, at] = readVarint(buf, at);
      out.push({ no, value });
    } else if (wire === 2) {
      let length: number;
      [length, at] = readVarint(buf, at);
      if (at + length > buf.length) throw new Error('truncated field');
      out.push({ no, value: buf.subarray(at, at + length) });
      at += length;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > buf.length) throw new Error('truncated field');
      out.push({ no, value: buf.subarray(at, at + size) });
      at += size;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

/** Empty when the bytes are not a protobuf message; callers probing unknown payloads rely on this. */
export function pbTryDecode(buf: Buffer): PbField[] {
  try { return pbDecode(buf); } catch { return []; }
}

export function pbBytes(fields: PbField[], no: number): Buffer | undefined {
  const hit = fields.find((f) => f.no === no && Buffer.isBuffer(f.value));
  return hit ? (hit.value as Buffer) : undefined;
}

export function pbAllBytes(fields: PbField[], no: number): Buffer[] {
  return fields.filter((f) => f.no === no && Buffer.isBuffer(f.value)).map((f) => f.value as Buffer);
}

export function pbNumber(fields: PbField[], no: number): number | undefined {
  const hit = fields.find((f) => f.no === no && typeof f.value === 'number');
  return hit ? (hit.value as number) : undefined;
}

export function pbString(fields: PbField[], no: number): string | undefined {
  return pbBytes(fields, no)?.toString('utf8');
}

/** The nested message at `no`, or undefined when absent. Presence matters: an empty submessage still selects a oneof. */
export function pbMessage(fields: PbField[], no: number): PbField[] | undefined {
  const bytes = pbBytes(fields, no);
  return bytes ? pbTryDecode(bytes) : undefined;
}

export function pbPath(fields: PbField[], ...path: number[]): PbField[] | undefined {
  let current: PbField[] | undefined = fields;
  for (const no of path) {
    current = current ? pbMessage(current, no) : undefined;
    if (!current) return undefined;
  }
  return current;
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = Math.max(0, Math.floor(value));
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

export const pb = {
  varint: (no: number, value: number): Buffer => Buffer.concat([encodeVarint(no * 8), encodeVarint(value)]),
  bool: (no: number, value: boolean): Buffer => pb.varint(no, value ? 1 : 0),
  bytes: (no: number, value: Buffer | string): Buffer => {
    const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
    return Buffer.concat([encodeVarint(no * 8 + 2), encodeVarint(data.length), data]);
  },
  /** A submessage; falsy children are skipped so optional fields can be written inline. */
  msg: (no: number, ...children: Array<Buffer | false | undefined | null>): Buffer =>
    pb.bytes(no, Buffer.concat(children.filter((c): c is Buffer => Buffer.isBuffer(c)))),
  concat: (...children: Array<Buffer | false | undefined | null>): Buffer =>
    Buffer.concat(children.filter((c): c is Buffer => Buffer.isBuffer(c))),
};

export function sha256(data: Buffer | string): Buffer {
  return createHash('sha256').update(data).digest();
}

// ---- Connect envelopes ---------------------------------------------------------------------

export const CONNECT_COMPRESSED = 1;
export const CONNECT_END_STREAM = 2;

export function connectFrame(flags: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export interface ConnectFrame { flags: number; payload: Buffer }

/** Splits a byte stream into Connect envelopes; gzip frames are inflated. */
export class ConnectFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ConnectFrame[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const frames: ConnectFrame[] = [];
    while (this.buffer.length >= 5) {
      const flags = this.buffer[0]!;
      const length = this.buffer.readUInt32BE(1);
      if (this.buffer.length < 5 + length) break;
      let payload = this.buffer.subarray(5, 5 + length);
      if (flags & CONNECT_COMPRESSED) payload = gunzipSync(payload);
      frames.push({ flags, payload });
      this.buffer = this.buffer.subarray(5 + length);
    }
    return frames;
  }
}

/**
 * `BidiAppendRequest`: 1 data (hex text), 2 request_id, 3 append_seqno, 4 data_binary. The
 * body may be gzip-compressed (`content-encoding`), which the caller undoes first.
 */
export interface BidiAppend { requestId: string; seqno: number; data: Buffer }

export function decodeBidiAppend(body: Buffer): BidiAppend {
  const fields = pbDecode(body);
  const binary = pbBytes(fields, 4);
  const hex = pbString(fields, 1);
  return {
    requestId: pbString(fields, 2) ?? '',
    seqno: pbNumber(fields, 3) ?? 0,
    data: binary ?? Buffer.from(hex ?? '', 'hex'),
  };
}

export function encodeBidiAppend(append: BidiAppend): Buffer {
  return pb.concat(pb.bytes(2, append.requestId), append.seqno ? pb.varint(3, append.seqno) : undefined, pb.bytes(4, append.data));
}
