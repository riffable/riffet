/**
 * Full-duplex voice bus (`docs/design/full-duplex-voice.md`).
 *
 * One WebSocket (`/api/voice/ws`) carries JSON control frames and 12-byte-headed little-endian
 * binary PCM frames in both directions. Every playback-scoped control message and downlink audio
 * frame carries a monotonic `playbackGen` so late aborts and in-flight packets never bleed into
 * the next turn.
 */
import type { DictationSegment } from './dictation.js';

export const VOICE_ROUTE = '/api/voice/ws';
export const VOICE_PROTOCOL_VERSION = 1;
export const VOICE_UPLINK_SAMPLE_RATE = 16_000;
export const VOICE_DOWNLINK_SAMPLE_RATE = 24_000;
export const VOICE_HEADER_BYTES = 12;

export const VOICE_FRAME_KIND = {
  micUp: 1,
  ttsDown: 2,
} as const;

export const VOICE_FRAME_FLAGS = {
  vadSpeech: 1 << 0,
  endOfSegment: 1 << 1,
} as const;

export const VOICE_LIMITS = {
  maxConnectionsPerUser: 2,
  maxUplinkFrameBytes: 3_200,
  downlinkChunkMs: 20,
  downlinkPrebufferFrames: 6, // 120 ms burst
  downlinkPaceFactor: 1.05,
  pacerLowWaterMs: 3_500,
  pacerMaxBatchChars: 240,
  aecWarmupMs: 250,
  falseInterruptionTimeoutMs: 1_500,
  eouMinSilenceMs: 450,
  eouMaxSilenceMs: 2_200,
  idleTimeoutMs: 300_000,
} as const;

export type VoiceCodec = 'pcm16' | 'opus';
export type VoiceMode = 'dictation' | 'read_aloud' | 'turn' | 'call';
export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking' | 'paused';
export type VoiceStopReason = 'user' | 'barge_in' | 'route_change' | 'focus_loss';
export type VoiceEndReason = 'done' | 'stopped' | 'conflict' | 'error';

export interface VoiceBinaryHeader {
  version: number;
  kind: number;
  flags: number;
  playbackGen: number;
  seqOrTsMs: number;
}

export function encodeVoiceBinaryFrame(header: VoiceBinaryHeader, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(VOICE_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, VOICE_HEADER_BYTES);
  view.setUint8(0, header.version & 0xff);
  view.setUint8(1, header.kind & 0xff);
  view.setUint16(2, header.flags & 0xffff, true);
  view.setUint32(4, header.playbackGen >>> 0, true);
  view.setUint32(8, header.seqOrTsMs >>> 0, true);
  out.set(payload, VOICE_HEADER_BYTES);
  return out;
}

export function decodeVoiceBinaryFrame(frame: Uint8Array): { header: VoiceBinaryHeader; payload: Uint8Array } | undefined {
  if (frame.byteLength < VOICE_HEADER_BYTES) return undefined;
  const view = new DataView(frame.buffer, frame.byteOffset, VOICE_HEADER_BYTES);
  const version = view.getUint8(0);
  if (version !== VOICE_PROTOCOL_VERSION) return undefined;
  const kind = view.getUint8(1);
  if (kind !== VOICE_FRAME_KIND.micUp && kind !== VOICE_FRAME_KIND.ttsDown) return undefined;
  const header: VoiceBinaryHeader = {
    version,
    kind,
    flags: view.getUint16(2, true),
    playbackGen: view.getUint32(4, true),
    seqOrTsMs: view.getUint32(8, true),
  };
  return { header, payload: frame.subarray(VOICE_HEADER_BYTES) };
}

export type VoiceClientMessage =
  | {
      type: 'hello';
      version: number;
      audio?: {
        uplink?: { codec: VoiceCodec; sampleRate: number; frameMs?: number };
        downlink?: { codecs: VoiceCodec[]; sampleRate: number };
      };
      features?: { hwAec?: boolean; localVad?: boolean; deviceTts?: boolean };
    }
  | {
      type: 'session.bind';
      mode: VoiceMode;
      sessionId?: string;
      language?: string;
      voice?: string;
      listenOnly?: boolean;
    }
  | { type: 'input.start'; language?: string }
  | { type: 'input.finish'; submit?: boolean }
  | { type: 'input.cancel' }
  | { type: 'input.mute'; muted: boolean }
  | {
      type: 'output.read';
      sessionId?: string;
      turnId?: string;
      rowKey?: string;
      text?: string;
      voice?: string;
    }
  | { type: 'output.pause_candidate'; playbackGen: number; playedSeq?: number; playedMs: number }
  | { type: 'output.stop'; playbackGen: number; reason: VoiceStopReason; playedSeq?: number; playedMs: number }
  | { type: 'output.ack'; playbackGen: number; playedSeq: number; playedMs: number; bufferedMs: number }
  | { type: 'output.drained'; playbackGen: number }
  | { type: 'ping' };

export type VoiceServerMessage =
  | {
      type: 'ready';
      version: number;
      streamingStt: boolean;
      sttAvailable?: boolean;
      ttsEngine: 'server' | 'device';
      downlink: { codec: VoiceCodec; sampleRate: number };
      features?: { drained?: boolean; mute?: boolean; ping?: boolean };
    }
  | { type: 'state'; phase: VoicePhase; playbackGen: number }
  | { type: 'input.partial'; segments: DictationSegment[] }
  | { type: 'input.final'; text: string; submitted?: boolean; spokenAnchor?: string }
  | {
      type: 'output.start';
      playbackGen: number;
      turnId?: string;
      rowKey?: string;
      engine: 'server' | 'device';
      sampleRate: number;
    }
  | {
      type: 'output.segment';
      playbackGen: number;
      seq: number;
      text: string;
      textStart: number;
      textEnd: number;
      durationMs?: number;
    }
  | { type: 'output.resume'; playbackGen: number }
  | { type: 'output.end'; playbackGen: number; reason: VoiceEndReason; spokenChars?: number }
  | { type: 'error'; code: string; message: string; retryable: boolean };
