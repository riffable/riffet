// WebCodecs H.264 stage: owns the VideoDecoder lifecycle for one VS2 stream and paints the latest frame
// onto the panel canvas. The channel forwards zero-copy VS2 bytes; this class turns CONFIG/KEY/DELTA
// frames into decoder chunks, coalesces output to one frame per animation tick, and detects a black/protected
// picture with a 1 Hz 16x16 brightness probe so the protected-screen overlay works without the P1 secure bit.

import {
  VS2_FLAG_CONFIG,
  VS2_FLAG_DELTA,
  VS2_FLAG_DISCONTINUITY,
  VS2_FLAG_KEY,
  decodeVs2Frame,
} from '../../protocol.js';
import { annexBToAvcc, buildAvcConfigFromSpsPps, splitAnnexBNalus } from './h264.js';

export interface VideoStageCallbacks {
  /** A decoded frame was painted at its display dimensions; the panel updates aspect ratio/ready state. */
  onFrameReady?: (width: number, height: number) => void;
  /** The 1 Hz brightness probe changed between black (protected/empty) and visible. */
  onSecureChange?: (black: boolean) => void;
  /** The decoder hit a fatal error; the panel must renegotiate the JPEG path. */
  onFallbackToJpeg?: () => void;
  /** A delta arrived before any key frame; ask the server for one IDR, at most once per key epoch. */
  onRequestIdr?: () => void;
}

/** Mean luma below this (0..255) counts as a black/protected frame. */
const BLACK_MEAN_LUMA = 12;
const BRIGHTNESS_INTERVAL_MS = 1_000;

export function isWebCodecsSupported(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';
}

export class VideoStage {
  private readonly getCanvas: () => HTMLCanvasElement | null;
  private readonly callbacks: VideoStageCallbacks;

  private decoder: VideoDecoder | null = null;
  private configured = false;
  /** Cached SPS/PPS across split CONFIG frames (some Snapdragon/MediaTek codecs emit them separately). */
  private cachedSps: Uint8Array | null = null;
  private cachedPps: Uint8Array | null = null;
  /** No decodable key frame since the last CONFIG/DISCONTINUITY. */
  private awaitingKey = true;
  private idrRequested = false;
  private fallbackFired = false;
  private disposed = false;

  /** Newest decoded frame waiting for the rAF paint; an overtaken frame is closed immediately. */
  private latestFrame: VideoFrame | null = null;
  private rafId: number | null = null;
  private drawScheduled = false;

  private probeCanvas: HTMLCanvasElement | null = null;
  private lastBrightnessAt = 0;
  private lastBlack: boolean | null = null;

  constructor(getCanvas: () => HTMLCanvasElement | null, callbacks: VideoStageCallbacks = {}) {
    this.getCanvas = getCanvas;
    this.callbacks = callbacks;
  }

  /** Decode one VS2 frame and feed the decoder according to its flags. Malformed frames are ignored. */
  pushVs2(buffer: ArrayBuffer | Uint8Array): void {
    if (this.disposed || this.fallbackFired) return;
    let frame;
    try {
      frame = decodeVs2Frame(buffer);
    } catch {
      return;
    }

    if ((frame.flags & VS2_FLAG_CONFIG) !== 0) this.handleConfig(frame.payload);
    if ((frame.flags & VS2_FLAG_DISCONTINUITY) !== 0) {
      this.awaitingKey = true;
      this.idrRequested = false;
    }

    if ((frame.flags & VS2_FLAG_KEY) !== 0) {
      // Some encoders prepend SPS/PPS inline inside IDR frames; pick them up if not yet configured.
      if (!this.configured) this.handleConfig(frame.payload);
      this.awaitingKey = false;
      this.idrRequested = false;
      this.feedChunk(frame.payload, frame.ptsUs, 'key');
      return;
    }
    if ((frame.flags & VS2_FLAG_DELTA) !== 0) {
      if (this.awaitingKey || !this.configured) {
        // A delta before the first key is undecodable; ask for an IDR once once CONFIG is usable.
        if (this.configured && !this.idrRequested) {
          this.idrRequested = true;
          try { this.callbacks.onRequestIdr?.(); } catch { /* listener gone */ }
        }
        return;
      }
      this.feedChunk(frame.payload, frame.ptsUs, 'delta');
    }
  }

  private handleConfig(payload: Uint8Array): void {
    let sawParamSet = false;
    for (const nalu of splitAnnexBNalus(payload)) {
      if (nalu.byteLength === 0) continue;
      const type = nalu[0]! & 0x1f;
      if (type === 7) { this.cachedSps = new Uint8Array(nalu); sawParamSet = true; }
      else if (type === 8) { this.cachedPps = new Uint8Array(nalu); sawParamSet = true; }
    }
    if (!sawParamSet || !this.cachedSps || !this.cachedPps) return;
    const config = buildAvcConfigFromSpsPps(this.cachedSps, this.cachedPps);
    if (!config) return; // Wait for a complete SPS/PPS pair.
    try {
      if (!this.decoder || this.decoder.state === 'closed') {
        this.decoder = new VideoDecoder({
          output: videoFrame => this.handleOutput(videoFrame),
          error: error => this.handleDecoderError(error),
        });
      }
      this.decoder.configure({
        codec: config.codec,
        description: config.description,
        optimizeForLatency: true,
      });
      this.configured = true;
      this.awaitingKey = true;
      this.idrRequested = false;
    } catch (error) {
      this.handleDecoderError(error);
    }
  }

  private feedChunk(payload: Uint8Array, timestampUs: number, type: 'key' | 'delta'): void {
    if (!this.decoder || this.decoder.state !== 'configured') return;
    try {
      this.decoder.decode(new EncodedVideoChunk({
        type,
        timestamp: timestampUs,
        data: annexBToAvcc(payload),
      }));
    } catch (error) {
      this.handleDecoderError(error);
    }
  }

  private handleOutput(frame: VideoFrame): void {
    if (this.disposed) {
      frame.close();
      return;
    }
    // Coalesce to the newest frame: close the one a newer output overtook before paint.
    if (this.latestFrame) this.latestFrame.close();
    this.latestFrame = frame;
    if (this.drawScheduled) return;
    this.drawScheduled = true;
    this.rafId = requestAnimationFrame(() => {
      this.drawScheduled = false;
      this.rafId = null;
      this.drawLatest();
    });
  }

  private drawLatest(): void {
    const frame = this.latestFrame;
    this.latestFrame = null;
    if (!frame) return;
    try {
      const width = frame.displayWidth || frame.codedWidth;
      const height = frame.displayHeight || frame.codedHeight;
      const canvas = this.getCanvas();
      if (canvas && width > 0 && height > 0) {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(frame, 0, 0, width, height);
        this.callbacks.onFrameReady?.(width, height);
        this.probeBrightness(frame);
      }
    } finally {
      frame.close(); // Release the GPU frame immediately after the draw.
    }
  }

  /** 1 Hz 16x16 luma average; drives the blank/protected overlay in the H.264 path. */
  private probeBrightness(frame: VideoFrame): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastBrightnessAt < BRIGHTNESS_INTERVAL_MS) return;
    this.lastBrightnessAt = now;
    try {
      if (!this.probeCanvas) {
        this.probeCanvas = document.createElement('canvas');
        this.probeCanvas.width = 16;
        this.probeCanvas.height = 16;
      }
      const probe = this.probeCanvas;
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(frame, 0, 0, 16, 16);
      const { data } = ctx.getImageData(0, 0, 16, 16);
      let lumaSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        lumaSum += 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
      }
      const isBlack = lumaSum / (16 * 16) < BLACK_MEAN_LUMA;
      if (isBlack !== this.lastBlack) {
        this.lastBlack = isBlack;
        this.callbacks.onSecureChange?.(isBlack);
      }
    } catch {
      // Reading the probe is best-effort; a tainted/closed frame must not kill the stream.
    }
  }

  private handleDecoderError(error: unknown): void {
    if (this.disposed) return;
    this.teardownDecoder();
    if (this.fallbackFired) return;
    this.fallbackFired = true;
    // eslint-disable-next-line no-console -- the host panel has no logger; the fallback is user-visible via JPEG.
    console.warn('H.264 decoder failed, falling back to JPEG', error);
    try { this.callbacks.onFallbackToJpeg?.(); } catch { /* no listener */ }
  }

  private teardownDecoder(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // Already closed; nothing to release.
      }
      this.decoder = null;
    }
    this.configured = false;
    this.cachedSps = null;
    this.cachedPps = null;
  }

  private closeLatestFrame(): void {
    if (this.latestFrame) {
      this.latestFrame.close();
      this.latestFrame = null;
    }
  }

  /** Drop all pending state (mode switch / new epoch) without forcing the JPEG fallback. */
  reset(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.drawScheduled = false;
    this.closeLatestFrame();
    this.teardownDecoder();
    this.awaitingKey = true;
    this.idrRequested = false;
    this.fallbackFired = false;
    this.lastBlack = null;
    this.lastBrightnessAt = 0;
  }

  /** Permanently release the decoder and any pending frame; called on panel unmount. */
  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
