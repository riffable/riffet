import { describe, expect, it } from 'vitest';
import {
  BINARY_FRAME_MAGIC,
  BINARY_FRAME_VERSION,
  BINARY_HEADER_BYTES,
  MAX_TEXT_LENGTH,
  decodeBinaryFrame,
  encodeBinaryFrame,
  parseClientMessage,
  VIEWPORT_MAX_EDGE,
  VIEWPORT_MIN_EDGE,
} from './protocol.js';

describe('binary frame codec', () => {
  it('round-trips metadata, secure flag, float64 timestamp and raw JPEG bytes', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const encoded = encodeBinaryFrame(
      { displayId: 44, width: 288, height: 640, timestampMs: 1_765_972_345_678, secure: true },
      jpeg,
    );
    expect(encoded.byteLength).toBe(BINARY_HEADER_BYTES + jpeg.byteLength);

    // Decode both from Uint8Array and from a sliced ArrayBuffer view with non-zero byteOffset.
    const direct = decodeBinaryFrame(encoded);
    expect(direct).toMatchObject({
      displayId: 44,
      width: 288,
      height: 640,
      timestampMs: 1_765_972_345_678,
      secure: true,
    });
    expect(Array.from(direct.jpegBytes)).toEqual(Array.from(jpeg));

    const padded = new Uint8Array(encoded.byteLength + 7);
    padded.set(encoded, 5);
    const sliced = decodeBinaryFrame(padded.subarray(5, 5 + encoded.byteLength));
    expect(sliced.displayId).toBe(44);
    expect(sliced.secure).toBe(true);
    expect(Array.from(sliced.jpegBytes)).toEqual(Array.from(jpeg));
  });

  it('clears the secure flag when false and accepts ArrayBuffer input', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const encoded = encodeBinaryFrame(
      { displayId: 0, width: 640, height: 360, timestampMs: 0, secure: false },
      jpeg,
    );
    const decoded = decodeBinaryFrame(encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
    expect(decoded.secure).toBe(false);
    expect(decoded.displayId).toBe(0);
    expect(decoded.width).toBe(640);
    expect(decoded.height).toBe(360);
  });

  it('rejects out-of-range metadata on encode', () => {
    const jpeg = new Uint8Array([1, 2]);
    expect(() => encodeBinaryFrame({ displayId: -1, width: 10, height: 10, timestampMs: 1, secure: false }, jpeg)).toThrow(/displayId/);
    expect(() => encodeBinaryFrame({ displayId: 1, width: 70_000, height: 10, timestampMs: 1, secure: false }, jpeg)).toThrow(/width/);
    expect(() => encodeBinaryFrame({ displayId: 1, width: 10, height: -1, timestampMs: 1, secure: false }, jpeg)).toThrow(/height/);
    expect(() => encodeBinaryFrame({ displayId: 1, width: 10, height: 10, timestampMs: Number.NaN, secure: false }, jpeg)).toThrow(/timestampMs/);
  });

  it('rejects truncated buffers, wrong magic, and unsupported versions on decode', () => {
    expect(() => decodeBinaryFrame(new Uint8Array(BINARY_HEADER_BYTES - 1))).toThrow(/shorter/);

    const badMagic = new Uint8Array(BINARY_HEADER_BYTES);
    new DataView(badMagic.buffer).setUint16(0, 0x1234, false);
    new DataView(badMagic.buffer).setUint8(2, BINARY_FRAME_VERSION);
    expect(() => decodeBinaryFrame(badMagic)).toThrow(/magic/);

    const badVersion = new Uint8Array(BINARY_HEADER_BYTES);
    new DataView(badVersion.buffer).setUint16(0, BINARY_FRAME_MAGIC, false);
    new DataView(badVersion.buffer).setUint8(2, BINARY_FRAME_VERSION + 1);
    expect(() => decodeBinaryFrame(badVersion)).toThrow(/version/);
  });
});

describe('parseClientMessage viewport', () => {
  it('accepts integer maxEdge within [VIEWPORT_MIN_EDGE, VIEWPORT_MAX_EDGE]', () => {
    expect(parseClientMessage({ type: 'viewport', maxEdge: VIEWPORT_MIN_EDGE })).toEqual({
      ok: true,
      message: { type: 'viewport', maxEdge: VIEWPORT_MIN_EDGE },
    });
    expect(parseClientMessage({ type: 'viewport', maxEdge: 640 })).toEqual({
      ok: true,
      message: { type: 'viewport', maxEdge: 640 },
    });
    expect(parseClientMessage({ type: 'viewport', maxEdge: VIEWPORT_MAX_EDGE })).toEqual({
      ok: true,
      message: { type: 'viewport', maxEdge: VIEWPORT_MAX_EDGE },
    });
  });

  it('rejects out-of-range or non-integer viewport edges', () => {
    for (const maxEdge of [VIEWPORT_MIN_EDGE - 1, VIEWPORT_MAX_EDGE + 1, 512.5, '640', null, undefined]) {
      const parsed = parseClientMessage({ type: 'viewport', maxEdge });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe('INVALID_VIEWPORT');
    }
  });
});

describe('parseClientMessage dual-mode messages', () => {
  it('accepts mode main/virtual and rejects anything else', () => {
    expect(parseClientMessage({ type: 'mode', target: 'main' })).toEqual({
      ok: true, message: { type: 'mode', target: 'main' },
    });
    expect(parseClientMessage({ type: 'mode', target: 'virtual' })).toEqual({
      ok: true, message: { type: 'mode', target: 'virtual' },
    });
    for (const target of ['', 'MAIN', 'sub', null, undefined, 42]) {
      const parsed = parseClientMessage({ type: 'mode', target });
      expect(parsed).toMatchObject({ ok: false, code: 'INVALID_MODE' });
    }
  });

  it('accepts non-empty text up to MAX_TEXT_LENGTH and rejects empty/overlong/non-string', () => {
    expect(parseClientMessage({ type: 'text', text: 'hi' })).toEqual({
      ok: true, message: { type: 'text', text: 'hi' },
    });
    const boundary = 'a'.repeat(MAX_TEXT_LENGTH);
    expect(parseClientMessage({ type: 'text', text: boundary })).toEqual({
      ok: true, message: { type: 'text', text: boundary },
    });
    for (const text of ['', 'a'.repeat(MAX_TEXT_LENGTH + 1), 123, null, undefined]) {
      const parsed = parseClientMessage({ type: 'text', text });
      expect(parsed).toMatchObject({ ok: false, code: 'INVALID_TEXT' });
    }
  });

  it('accepts a bare rotate message', () => {
    expect(parseClientMessage({ type: 'rotate' })).toEqual({ ok: true, message: { type: 'rotate' } });
  });

  it('accepts the two quick actions and rejects other names', () => {
    expect(parseClientMessage({ type: 'action', name: 'notifications' })).toEqual({
      ok: true, message: { type: 'action', name: 'notifications' },
    });
    expect(parseClientMessage({ type: 'action', name: 'quick_settings' })).toEqual({
      ok: true, message: { type: 'action', name: 'quick_settings' },
    });
    for (const name of ['back', 'home', 'settings', '', null, undefined]) {
      const parsed = parseClientMessage({ type: 'action', name });
      expect(parsed).toMatchObject({ ok: false, code: 'INVALID_ACTION' });
    }
  });

  it('accepts valid ping timestamps and rejects invalid ones', () => {
    expect(parseClientMessage({ type: 'ping', sentAt: 1234.5 })).toEqual({
      ok: true, message: { type: 'ping', sentAt: 1234.5 },
    });
    for (const sentAt of [-1, Number.NaN, Number.POSITIVE_INFINITY, '123', null, undefined]) {
      const parsed = parseClientMessage({ type: 'ping', sentAt });
      expect(parsed).toMatchObject({ ok: false, code: 'INVALID_PING' });
    }
  });
});
