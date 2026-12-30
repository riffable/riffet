/**
 * Downlink audio rate controller + spoken-cursor tracker (`docs/design/full-duplex-voice.md` §3).
 *
 * Slices synthesized 24 kHz PCM16 into 20 ms binary frames, paces delivery at ~1.05x real time
 * after a tight initial burst (~120 ms) so TCP buffers never hold seconds of stale audio, and
 * emits `output.segment` only once audio actually begins flowing (Pipecat `held_frames` rule).
 */
import {
  VOICE_DOWNLINK_SAMPLE_RATE,
  VOICE_FRAME_FLAGS,
  VOICE_FRAME_KIND,
  VOICE_LIMITS,
  VOICE_PROTOCOL_VERSION,
  encodeVoiceBinaryFrame,
  type VoiceServerMessage,
} from '../../../../packages/contracts/src/index.js';
import { analyzeVoicedWindows, estimateSpokenChars } from '../../../../packages/voice/src/eou.js';

export interface VoicePacingTransport {
  sendJson(message: VoiceServerMessage): void;
  sendBinary(frame: Uint8Array): void;
  readonly bufferedAmount: number;
}

export interface SpokenSegmentMeta {
  seq: number;
  text: string;
  textStart: number;
  textEnd: number;
  audioStartMs: number;
  durationMs: number;
  voicedWindows: boolean[];
}

interface QueuedFrame {
  seq: number;
  flags: number;
  payload: Uint8Array;
  segmentMeta?: { text: string; textStart: number; textEnd: number };
}

const BYTES_PER_MS = (VOICE_DOWNLINK_SAMPLE_RATE * 2) / 1000; // 48 B/ms at 24 kHz mono PCM16
const CHUNK_BYTES = Math.round(BYTES_PER_MS * VOICE_LIMITS.downlinkChunkMs); // 960 B = 20 ms
const MAX_SOCKET_BACKLOG = 256 * 1024;

export class VoicePacingOutput {
  readonly startedAtMs = Date.now();
  private queue: QueuedFrame[] = [];
  private segments: SpokenSegmentMeta[] = [];
  private totalAudioMs = 0;
  private packetSeq = 0;
  private sentPackets = 0;
  private paused = false;
  private closed = false;
  private inputEnded = false;
  private timer?: NodeJS.Timeout;
  private nextSendAt = 0;
  private onDrained?: () => void;

  constructor(
    readonly playbackGen: number,
    private readonly transport: VoicePacingTransport,
    private readonly sampleRate = VOICE_DOWNLINK_SAMPLE_RATE,
    private readonly paceEnabled = true,
  ) {}

  get isPaused(): boolean { return this.paused; }
  get isClosed(): boolean { return this.closed; }
  get queuedMs(): number { return this.queue.length * VOICE_LIMITS.downlinkChunkMs; }

  /** Recent spoken segment texts for echo/backchannel comparison. */
  recentTexts(): string[] {
    return this.segments.slice(-2).map(s => s.text);
  }

  /** Record and enqueue a device-TTS text segment (no server PCM). */
  emitDeviceSegment(seq: number, text: string, textStart: number, textEnd: number): void {
    if (this.closed) return;
    this.segments.push({ seq, text, textStart, textEnd, audioStartMs: this.totalAudioMs, durationMs: 0, voicedWindows: [] });
    this.transport.sendJson({ type: 'output.segment', playbackGen: this.playbackGen, seq, text, textStart, textEnd });
  }

  /** Push one synthesized PCM block belonging to a text segment; slices into 20 ms frames. */
  pushPcm(seq: number, text: string, textStart: number, textEnd: number, pcm: Uint8Array, isFirstForSegment: boolean, isEndOfSegment = false): void {
    if (this.closed || !pcm.byteLength) return;
    const durationMs = Math.round(pcm.byteLength / ((this.sampleRate * 2) / 1000));
    const windows = analyzeVoicedWindows(pcm, this.sampleRate, VOICE_LIMITS.downlinkChunkMs);
    let seg = this.segments.find(s => s.seq === seq);
    if (!seg) {
      seg = { seq, text, textStart, textEnd, audioStartMs: this.totalAudioMs, durationMs: 0, voicedWindows: [] };
      this.segments.push(seg);
    }
    seg.durationMs += durationMs;
    seg.voicedWindows.push(...windows);
    this.totalAudioMs += durationMs;

    const bytesPerChunk = Math.max(2, Math.round(((this.sampleRate * 2) / 1000) * VOICE_LIMITS.downlinkChunkMs));
    let firstFrame = isFirstForSegment;
    for (let offset = 0; offset < pcm.byteLength; offset += bytesPerChunk) {
      const end = Math.min(pcm.byteLength, offset + bytesPerChunk);
      const slice = pcm.subarray(offset, end);
      const isLastSlice = isEndOfSegment && end >= pcm.byteLength;
      this.queue.push({
        seq: ++this.packetSeq,
        flags: isLastSlice ? VOICE_FRAME_FLAGS.endOfSegment : 0,
        payload: slice,
        ...(firstFrame ? { segmentMeta: { text, textStart, textEnd } } : {}),
      });
      firstFrame = false;
    }
    this.pump();
  }

  /** Signal that no further PCM will arrive for this playbackGen; resolves once all queued frames are sent. */
  finish(): Promise<void> {
    this.inputEnded = true;
    if (this.closed || (!this.queue.length && !this.paused)) return Promise.resolve();
    return new Promise<void>(resolve => {
      this.onDrained = resolve;
      this.pump();
    });
  }

  /** Pause outbound pacing without discarding queued frames (for two-stage false-interruption recovery). */
  pause(): void {
    if (this.closed || this.paused) return;
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Resume outbound pacing from the exact paused frame without re-synthesizing. */
  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    this.nextSendAt = performance.now();
    this.pump();
  }

  /** Hard-stop: discard all remaining queued audio immediately. */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.paused = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue = [];
    const resolve = this.onDrained;
    this.onDrained = undefined;
    resolve?.();
  }

  /** Compute exact spoken character count & heard prefix using client-reported `AudioTrack` `playedMs`. */
  resolveSpoken(playedMs: number): { spokenChars: number; heardText: string } {
    const clampedMs = Math.max(0, Math.min(playedMs, this.totalAudioMs));
    if (clampedMs <= 0) return { spokenChars: 0, heardText: '' };
    let spokenChars = 0;
    const parts: string[] = [];
    for (const seg of this.segments) {
      if (clampedMs <= seg.audioStartMs) break;
      const inSegMs = clampedMs - seg.audioStartMs;
      if (seg.durationMs <= 0 || inSegMs >= seg.durationMs) {
        spokenChars += seg.text.length;
        parts.push(seg.text);
      } else {
        const count = estimateSpokenChars(seg.text, seg.voicedWindows, inSegMs, VOICE_LIMITS.downlinkChunkMs);
        if (count > 0) {
          spokenChars += count;
          parts.push(seg.text.slice(0, count));
        }
        break;
      }
    }
    return { spokenChars, heardText: parts.join(' ').trim() };
  }

  private pump(): void {
    if (this.closed || this.paused || this.timer) return;
    const step = () => {
      this.timer = undefined;
      if (this.closed || this.paused) return;
      while (this.queue.length > 0) {
        if (this.transport.bufferedAmount > MAX_SOCKET_BACKLOG) {
          this.timer = setTimeout(step, 20);
          this.timer.unref?.();
          return;
        }
        const now = performance.now();
        const inBurst = this.sentPackets < VOICE_LIMITS.downlinkPrebufferFrames;
        if (this.paceEnabled && !inBurst && now < this.nextSendAt) {
          this.timer = setTimeout(step, Math.max(1, Math.ceil(this.nextSendAt - now)));
          this.timer.unref?.();
          return;
        }
        const item = this.queue.shift()!;
        if (item.segmentMeta) {
          this.transport.sendJson({
            type: 'output.segment',
            playbackGen: this.playbackGen,
            seq: item.seq,
            text: item.segmentMeta.text,
            textStart: item.segmentMeta.textStart,
            textEnd: item.segmentMeta.textEnd,
          });
        }
        const frame = encodeVoiceBinaryFrame({
          version: VOICE_PROTOCOL_VERSION,
          kind: VOICE_FRAME_KIND.ttsDown,
          flags: item.flags,
          playbackGen: this.playbackGen,
          seqOrTsMs: item.seq,
        }, item.payload);
        this.transport.sendBinary(frame);
        this.sentPackets++;
        const frameMs = Math.max(5, Math.round(item.payload.byteLength / (CHUNK_BYTES / VOICE_LIMITS.downlinkChunkMs)));
        const intervalMs = frameMs / VOICE_LIMITS.downlinkPaceFactor;
        this.nextSendAt = inBurst ? now : Math.max(now, this.nextSendAt) + intervalMs;
      }
      if (this.inputEnded && !this.queue.length) {
        const resolve = this.onDrained;
        this.onDrained = undefined;
        resolve?.();
      }
    };
    step();
  }
}
