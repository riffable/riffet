/*
 * VS2 — the shared binary frame format for Riffet virtual-screen H.264 push
 * (docs/design/virtual-screen-streaming-v2.md §4.3). Every transport speaks the same layout:
 * the T2Daemon loopback TCP socket, the device `/api/devices/me/media` WebSocket and the plugin
 * channel WebSocket, so the server can forward the exact same bytes without reassembly.
 *
 *  0..3   magic 'R','V','S','2' (0x52565332)
 *  4      version = 2
 *  5      flags (CONFIG / KEY / DELTA / DISCONTINUITY)
 *  6..7   streamId (u16 BE)
 *  8..11  seq (u32 BE)
 *  12..19 ptsUs (u64 BE)
 *  20..23 payloadLen (u32 BE)
 *  24..   Annex-B H.264 payload
 */

export const VS2_MAGIC = 0x5256_5332; // 'R','V','S','2'
export const VS2_VERSION = 2;
export const VS2_HEADER_SIZE = 24;

export const VS2_FLAG_CONFIG = 0x01;
export const VS2_FLAG_KEY = 0x02;
export const VS2_FLAG_DELTA = 0x04;
export const VS2_FLAG_DISCONTINUITY = 0x08;

/** Closed-coded frame problem; callers treat a bad frame as "ignore this one", not a connection failure. */
export class Vs2WireError extends Error {
  readonly code = 'VS2_INVALID_FRAME';
  constructor(message: string) {
    super(message);
    this.name = 'Vs2WireError';
  }
}

export interface Vs2Header {
  version: number;
  flags: number;
  streamId: number;
  seq: number;
  /** Presentation timestamp in microseconds. Read as u64 so no precision is lost. */
  ptsUs: bigint;
  payloadLen: number;
}

/** A parsed frame: the header fields plus a view over the Annex-B payload. */
export interface Vs2Frame extends Vs2Header {
  payload: Uint8Array;
}

export interface Vs2FrameInput {
  flags?: number;
  streamId?: number;
  seq?: number;
  /** Microseconds; a number is accepted for realistic PTS values, a bigint for the full u64 range. */
  ptsUs?: number | bigint;
}

/**
 * Parses and validates one complete VS2 frame. `buf` must be exactly one frame: at least the 24-byte
 * header and exactly `payloadLen` trailing bytes. Throws {@link Vs2WireError} on bad magic/version or
 * a truncated/trailing length.
 */
export function parseVs2Header(input: Uint8Array): Vs2Frame {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (buf.byteLength < VS2_HEADER_SIZE) {
    throw new Vs2WireError(`VS2 frame is too short: ${buf.byteLength} bytes, header needs ${VS2_HEADER_SIZE}`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, false) !== VS2_MAGIC) throw new Vs2WireError('VS2 frame has a bad magic');
  const version = view.getUint8(4);
  if (version !== VS2_VERSION) throw new Vs2WireError(`VS2 frame version ${version} is unsupported (want ${VS2_VERSION})`);
  const payloadLen = view.getUint32(20, false);
  if (buf.byteLength !== VS2_HEADER_SIZE + payloadLen) {
    throw new Vs2WireError(`VS2 length mismatch: header declares ${payloadLen} payload bytes, frame carries ${buf.byteLength - VS2_HEADER_SIZE}`);
  }
  return {
    version,
    flags: view.getUint8(5),
    streamId: view.getUint16(6, false),
    seq: view.getUint32(8, false),
    ptsUs: view.getBigUint64(12, false),
    payloadLen,
    payload: buf.subarray(VS2_HEADER_SIZE),
  };
}

/** Builds one VS2 frame (header + payload), mainly for tests and transport verification. */
export function buildVs2Frame(header: Vs2FrameInput = {}, payload: Uint8Array | Buffer = new Uint8Array(0)): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const flags = header.flags ?? 0;
  const streamId = header.streamId ?? 0;
  const seq = header.seq ?? 0;
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) throw new RangeError('flags must be a u8');
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffff) throw new RangeError('streamId must be a u16');
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffff_ffff) throw new RangeError('seq must be a u32');
  const ptsUs = typeof header.ptsUs === 'bigint' ? header.ptsUs : BigInt(Math.trunc(header.ptsUs ?? 0));
  if (ptsUs < 0n || ptsUs > 0xffff_ffff_ffff_ffffn) throw new RangeError('ptsUs must fit u64');

  const frame = Buffer.allocUnsafe(VS2_HEADER_SIZE + body.length);
  frame.writeUInt32BE(VS2_MAGIC, 0);
  frame.writeUInt8(VS2_VERSION, 4);
  frame.writeUInt8(flags, 5);
  frame.writeUInt16BE(streamId, 6);
  frame.writeUInt32BE(seq, 8);
  frame.writeBigUInt64BE(ptsUs, 12);
  frame.writeUInt32BE(body.length, 20);
  body.copy(frame, VS2_HEADER_SIZE);
  return frame;
}

/** True when the frame carries the CONFIG bit (SPS/PPS codec configuration). */
export function isVs2Config(flags: number): boolean {
  return (flags & VS2_FLAG_CONFIG) !== 0;
}

/** True when the frame carries the KEY/IDR bit. */
export function isVs2Key(flags: number): boolean {
  return (flags & VS2_FLAG_KEY) !== 0;
}
