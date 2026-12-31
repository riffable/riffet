/**
 * Full-duplex voice session connection (`/api/voice/ws`, `docs/design/full-duplex-voice.md`).
 *
 * Unifies `dictation`, `read_aloud`, `turn` (voice-in -> voice-out in conversation view),
 * and `call` (hands-free continuous full-duplex) over one WebSocket with dual-lane control
 * priority, strict monotonic `playbackGen` gating, server-side `packages/voice` planning,
 * two-stage false-interruption recovery, and zero cancellation of background CLI tool runs.
 */
import type { SpeechCapabilities, SpeechRecognizer, SpeechSession } from '@riffet/plugin-api';
import {
  DICTATION_BUDGET,
  SPEECH_OUTPUT_BUDGET,
  VOICE_DOWNLINK_SAMPLE_RATE,
  VOICE_FRAME_FLAGS,
  VOICE_FRAME_KIND,
  VOICE_LIMITS,
  VOICE_PROTOCOL_VERSION,
  VOICE_UPLINK_SAMPLE_RATE,
  decodeVoiceBinaryFrame,
  type TimelineRow,
  type VoiceClientMessage,
  type VoiceEndReason,
  type VoiceMode,
  type VoicePhase,
  type VoiceServerMessage,
} from '../../../../packages/contracts/src/index.js';
import { SentencePacer } from '../../../../packages/voice/src/eou.js';
import { createPlanner, spokenReply } from '../../../../packages/voice/src/planner.js';
import { SpeechConflict, SpeechSource } from '../../../../packages/voice/src/source.js';
import type { TimelineChange } from '../timeline/service.js';
import { BargeInArbiter } from './arbiter.js';
import { VoicePacingOutput, type VoicePacingTransport } from './pacer.js';

class VoiceError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) { super(message); }
}

const safeMs = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

function splitToLimit(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const out: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + maxChars);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > cursor + Math.floor(maxChars / 2)) end = space;
    }
    const piece = text.slice(cursor, end).trim();
    if (piece) out.push(piece);
    cursor = end;
  }
  return out;
}

export type DirectSpeechStream =
  | { engine: 'device' }
  | {
      engine: 'server';
      reply: boolean;
      capabilities: SpeechCapabilities;
      stream(text: string | AsyncIterable<string>, signal: AbortSignal): AsyncIterable<Uint8Array>;
      close(): void;
    };

export interface VoiceSocket extends VoicePacingTransport {
  close(code: number, reason: string): void;
}

export interface VoiceConnectionDeps {
  resolveStt(): Promise<{ recognizer: SpeechRecognizer; streaming: boolean; signal?: AbortSignal }>;
  defaultLanguage(): string | undefined;
  /** Opens a direct PCM stream (or `{ engine: 'device' }`). Kept voice-parameterized for future Member voice profiles. */
  resolveTts(options: { sessionId?: string; voice?: string; reply?: boolean; signal: AbortSignal }): Promise<DirectSpeechStream>;
  /** Validates session visibility & reads a completed turn's answer text. */
  readTurnAnswer(sessionId: string, turnId?: string, rowKey?: string): Promise<string | undefined>;
  /** Subscribes to live main-lane timeline changes for a session (for `turn` and `call` modes). */
  subscribeTimeline(sessionId: string, listener: (change: TimelineChange) => void): () => void;
  /** Submits a transcribed user utterance to a conversation and returns the created run/turn id. */
  submitTurn(sessionId: string, text: string): Promise<{ runId: string }>;
  /** Checks whether a session is accessible to this caller. */
  assertSessionAccess(sessionId: string): void;
  /** Disable real-time wall-clock sleeping in deterministic unit tests. */
  paceDownlink?: boolean;
  /** Override arbiter timings in tests. */
  arbiterConfig?: { aecWarmupMs: number; falseInterruptionTimeoutMs: number; eouMinSilenceMs: number; eouMaxSilenceMs: number };
  /** Override client playback drain fallback timeout in tests (ms). */
  drainFallbackMs?: number;
}

const MAX_STT_SAMPLES = (DICTATION_BUDGET.maxDurationMs / 1000) * VOICE_UPLINK_SAMPLE_RATE;
const PARTIAL_BACKLOG = 256 * 1024;

export class VoiceConnection {
  private closed = false;
  private mode: VoiceMode = 'dictation';
  private phase: VoicePhase = 'idle';
  private sessionId?: string;
  private language?: string;
  private voiceOverride?: string;
  private deviceTts = true;
  private listenOnly = false;
  private clientMuted = false;
  private sttUnavailable = false;

  // Input (STT) state
  private sttState: 'idle' | 'opening' | 'open' | 'finishing' = 'idle';
  private sttController?: AbortController;
  private sttSession?: SpeechSession;
  private sttPending: Int16Array[] = [];
  private sttSamples = 0;
  private sttFinishQueued?: { submit: boolean };
  private sttLatestText = '';
  private sttReleaseSignal?: () => void;
  private spokenAnchorForNextTurn?: string;

  private transientBargeInStt = false;

  // Output (TTS) state
  private nextGen = 0;
  private activeGen = 0;
  private drainingGen = 0;
  private drainTimer?: NodeJS.Timeout;
  private activeEngine: 'server' | 'device' = 'device';
  private playbackController?: AbortController;
  private pacer?: VoicePacingOutput;
  private clientBufferedMs = 0;
  private lastPlayedMs = 0;
  private segmentSeq = 0;

  // Live timeline subscription for `turn` / `call`
  private unsubTimeline?: () => void;
  private armedTurn = false;
  private liveTurnId?: string;
  private liveSource?: SpeechSource;
  private livePacer?: SentencePacer;
  private liveFeeding = false;
  private liveComplete = false;
  private liveDirect?: DirectSpeechStream;
  private liveDrainWake?: () => void;

  private idleTimer?: NodeJS.Timeout;
  private readonly arbiter: BargeInArbiter;

  constructor(private readonly socket: VoiceSocket, private readonly deps: VoiceConnectionDeps) {
    this.arbiter = new BargeInArbiter({
      onPause: gen => {
        if (gen !== this.activeGen || !this.pacer) return;
        this.pacer.pause();
        this.setPhase('paused');
        if (this.sttState === 'idle' && !this.listenOnly && !this.clientMuted && !this.sttUnavailable) {
          this.transientBargeInStt = true;
          void this.startInput();
        }
      },
      onResume: gen => {
        if (gen !== this.activeGen || !this.pacer) return;
        if (this.transientBargeInStt) {
          this.transientBargeInStt = false;
          this.disposeInput();
        }
        this.pacer.resume();
        this.setPhase('speaking');
        this.send({ type: 'output.resume', playbackGen: gen });
      },
      onConfirmInterrupt: (gen, playedMs) => {
        this.transientBargeInStt = false;
        this.stopOutput(gen, 'stopped', playedMs, true);
        if (this.sttState === 'idle' && !this.listenOnly && !this.clientMuted && !this.sttUnavailable) void this.startInput();
        else if (this.sttState !== 'idle') this.setPhase('listening');
      },
      onAutoEndpoint: () => {
        if ((this.mode === 'call' || this.mode === 'turn') && (this.sttState === 'open' || this.sttState === 'opening')) {
          void this.finishInput(true);
        }
      },
    }, deps.arbiterConfig);
    this.touchIdle();
  }

  /** Dual-lane ingress: JSON control messages always execute immediately ahead of async media work. */
  message(data: Buffer, binary: boolean): void {
    if (this.closed) return;
    this.touchIdle();
    if (binary) {
      this.handleBinary(data);
      return;
    }
    let msg: VoiceClientMessage;
    try {
      msg = JSON.parse(data.toString('utf8')) as VoiceClientMessage;
    } catch {
      this.sendError('VOICE_PROTOCOL', 'Control messages must be JSON', false);
      return;
    }
    if (!msg || typeof msg.type !== 'string') {
      this.sendError('VOICE_PROTOCOL', 'Missing message type', false);
      return;
    }
    switch (msg.type) {
      case 'hello':
        this.deviceTts = msg.features?.deviceTts !== false;
        void this.handleHello();
        return;
      case 'session.bind':
        this.handleBind(msg);
        return;
      case 'input.start':
        this.listenOnly = false;
        this.clientMuted = false;
        this.sttUnavailable = false;
        void this.startInput(msg.language);
        return;
      case 'input.finish':
        void this.finishInput(Boolean(msg.submit));
        return;
      case 'input.cancel':
        this.cancelInput();
        return;
      case 'input.mute':
        this.clientMuted = Boolean(msg.muted);
        if (this.clientMuted) {
          this.cancelInput();
        } else if (this.canAutoListen() && this.phase !== 'thinking' && this.sttState === 'idle') {
          void this.startInput();
        }
        return;
      case 'output.read':
        void this.handleRead(msg);
        return;
      case 'output.pause_candidate':
        if (msg.playbackGen === this.activeGen && this.pacer) {
          const playedMs = safeMs(msg.playedMs);
          this.lastPlayedMs = Math.max(this.lastPlayedMs, playedMs);
          const accepted = this.arbiter.handlePauseCandidate(msg.playbackGen, this.pacer.startedAtMs, playedMs);
          if (!accepted) {
            // Rejected during AEC warmup: tell client to un-duck immediately.
            this.send({ type: 'output.resume', playbackGen: msg.playbackGen });
          }
        } else if (this.drainingGen > 0 && msg.playbackGen === this.drainingGen) {
          // Downlink stream already finished and client is draining tail audio; avoid leaving client ducked.
          this.send({ type: 'output.resume', playbackGen: msg.playbackGen });
        }
        return;
      case 'output.stop':
        // Strict playbackGen check prevents a late abort from killing the next turn (xiaozhi #3437).
        if (msg.playbackGen === this.activeGen || (this.drainingGen > 0 && msg.playbackGen === this.drainingGen)) {
          this.clearDrainWait();
          if (msg.playbackGen === this.activeGen) {
            this.stopOutput(msg.playbackGen, 'stopped', safeMs(msg.playedMs), msg.reason === 'barge_in');
          }
          if (this.canAutoListen() && this.sttState === 'idle') void this.startInput();
          else if (!this.pacer) this.setPhase('idle');
        }
        return;
      case 'output.ack':
        if (msg.playbackGen === this.activeGen) {
          this.clientBufferedMs = safeMs(msg.bufferedMs);
          this.lastPlayedMs = Math.max(this.lastPlayedMs, safeMs(msg.playedMs));
          this.wakeLiveDrain();
        }
        return;
      case 'output.drained':
        if (msg.playbackGen > 0 && msg.playbackGen === this.drainingGen) {
          this.completePlaybackDrain(msg.playbackGen);
        }
        return;
      case 'ping':
        return;
      default:
        this.sendError('VOICE_PROTOCOL', `Unexpected message ${(msg as { type?: string }).type}`, false);
    }
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.clearDrainWait();
    this.arbiter.dispose();
    this.detachTimeline();
    this.cancelInput();
    this.stopOutput(this.activeGen, 'stopped', this.lastPlayedMs, false);
  }

  private async handleHello(): Promise<void> {
    let streamingStt = false;
    let sttAvailable = false;
    try {
      const stt = await this.deps.resolveStt();
      streamingStt = stt.streaming;
      sttAvailable = true;
    } catch {
      // STT may be off while TTS read-aloud or listen-only call is still used.
    }
    let ttsEngine: 'server' | 'device' = 'device';
    const probe = new AbortController();
    try {
      const tts = await this.deps.resolveTts({ sessionId: this.sessionId, voice: this.voiceOverride, reply: false, signal: probe.signal });
      ttsEngine = tts.engine;
      if (tts.engine === 'server') tts.close();
    } catch {
      ttsEngine = 'device';
    }
    if (this.closed) return;
    this.send({
      type: 'ready',
      version: VOICE_PROTOCOL_VERSION,
      streamingStt,
      sttAvailable,
      ttsEngine,
      downlink: { codec: 'pcm16', sampleRate: VOICE_DOWNLINK_SAMPLE_RATE },
      features: { drained: true, mute: true, ping: true },
    });
  }

  private handleBind(msg: Extract<VoiceClientMessage, { type: 'session.bind' }>): void {
    if (msg.sessionId) {
      try {
        this.deps.assertSessionAccess(msg.sessionId);
      } catch (error) {
        this.sendError('SESSION_FORBIDDEN', error instanceof Error ? error.message : 'Session unavailable', false);
        return;
      }
    }
    this.detachTimeline();
    this.clearDrainWait();
    this.cancelInput();
    this.mode = msg.mode;
    this.sessionId = msg.sessionId;
    this.language = msg.language;
    this.voiceOverride = msg.voice;
    this.listenOnly = Boolean(msg.listenOnly);
    this.clientMuted = false;
    this.sttUnavailable = false;
    this.armedTurn = msg.mode === 'call';
    if (this.sessionId && (this.mode === 'call' || this.mode === 'turn')) {
      this.attachTimeline(this.sessionId);
    }
    if (this.canAutoListen() && this.sttState === 'idle') {
      void this.startInput();
    } else {
      this.setPhase('idle');
    }
  }

  private handleBinary(data: Buffer): void {
    const decoded = decodeVoiceBinaryFrame(data);
    if (!decoded || decoded.header.kind !== VOICE_FRAME_KIND.micUp) {
      this.sendError('VOICE_PROTOCOL', 'Invalid binary audio frame', false);
      return;
    }
    const { header, payload } = decoded;
    if (payload.byteLength > VOICE_LIMITS.maxUplinkFrameBytes || payload.byteLength % 2) {
      this.sendError('VOICE_PROTOCOL', 'Invalid PCM16 uplink frame size', false);
      return;
    }
    const vadSpeech = (header.flags & VOICE_FRAME_FLAGS.vadSpeech) !== 0;
    this.arbiter.observeUplinkVad(
      vadSpeech,
      (this.mode === 'call' || this.mode === 'turn') && this.sttState === 'open' && !this.pacer && !this.clientMuted,
      this.sttLatestText,
    );

    if (this.sttState !== 'opening' && this.sttState !== 'open') {
      // Never bypass BargeInArbiter or reopen STT while thinking, speaking, draining, or muted.
      if (this.canAutoListen() && this.phase === 'idle' && vadSpeech) void this.startInput();
      return;
    }
    if (this.sttSamples >= MAX_STT_SAMPLES) return;
    const pcm = new Int16Array(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength));
    this.sttSamples += pcm.length;
    if (!this.sttSession) this.sttPending.push(pcm);
    else {
      try {
        this.sttSession.append(pcm);
      } catch (error) {
        this.failInput(error, 'RECOGNIZER_FAILED', false);
        return;
      }
    }
    if (this.sttSamples >= MAX_STT_SAMPLES) {
      void this.finishInput(this.mode === 'call' || this.mode === 'turn');
    }
  }

  private async startInput(requestedLanguage?: string): Promise<void> {
    if (this.closed) return;
    if (this.sttState === 'opening' || this.sttState === 'open') return;
    this.sttState = 'opening';
    this.sttSamples = 0;
    this.sttPending = [];
    this.sttFinishQueued = undefined;
    this.sttLatestText = '';
    const controller = new AbortController();
    this.sttController = controller;
    if (!this.pacer) this.setPhase('listening');
    try {
      const resolved = await this.deps.resolveStt();
      if (this.closed || this.sttController !== controller || this.sttState !== 'opening') return;
      if (resolved.signal) {
        const off = () => this.failInput(
          new VoiceError('RECOGNIZER_UNAVAILABLE', 'The recognizer was turned off', this.sttState === 'open' || this.sttState === 'finishing'),
          'RECOGNIZER_UNAVAILABLE',
          true,
        );
        resolved.signal.addEventListener('abort', off, { once: true });
        this.sttReleaseSignal = () => resolved.signal?.removeEventListener('abort', off);
      }
      const signal = resolved.signal ? AbortSignal.any([controller.signal, resolved.signal]) : controller.signal;
      const lang = (requestedLanguage?.trim() || this.language?.trim() || this.deps.defaultLanguage());
      const session = await resolved.recognizer.open({
        language: lang,
        signal,
        onPartial: segments => {
          if (this.closed || this.sttController !== controller || (this.sttState !== 'open' && this.sttState !== 'finishing')) return;
          const mapped = segments.map(s => ({ text: String(s.text), final: Boolean(s.final) }));
          this.sttLatestText = mapped.map(s => s.text).join(' ').trim();
          if (this.pacer && this.arbiter.isPaused) {
            this.arbiter.observeTranscript(this.sttLatestText, this.pacer.recentTexts());
          } else {
            this.arbiter.observeStreamingPartial(
              this.sttLatestText,
              (this.mode === 'call' || this.mode === 'turn') && !this.pacer,
            );
          }
          if (this.socket.bufferedAmount <= PARTIAL_BACKLOG) {
            this.send({ type: 'input.partial', segments: mapped });
          }
        },
      });
      if (this.closed || this.sttController !== controller || this.sttState !== 'opening') return;
      this.sttSession = session;
      this.sttState = 'open';
      for (const pcm of this.sttPending) session.append(pcm);
      this.sttPending = [];
      const queued = this.takeQueuedFinish();
      if (queued) {
        await this.finishInput(queued.submit);
      }
    } catch (error) {
      this.failInput(error, 'RECOGNIZER_FAILED', false);
    }
  }

  private async finishInput(submit: boolean): Promise<void> {
    if (this.closed) return;
    if (this.sttState === 'opening') {
      this.sttFinishQueued = { submit };
      return;
    }
    if (this.sttState !== 'open' || !this.sttSession) return;
    this.sttState = 'finishing';
    this.arbiter.clearEou();
    const controller = this.sttController;
    const session = this.sttSession;
    try {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new VoiceError('TRANSCRIPTION_FAILED', 'Transcription took too long', true)), DICTATION_BUDGET.finishTimeoutMs);
        timer.unref?.();
      });
      const raw = await Promise.race([session.finish(), timeout]).finally(() => clearTimeout(timer));
      if (this.closed || this.sttController !== controller) return;
      const text = typeof raw === 'string' ? raw.trim() : '';
      this.disposeInput();

      if (this.pacer && this.arbiter.isPaused) {
        const cls = this.arbiter.observeTranscript(text, this.pacer.recentTexts());
        if (cls !== 'interrupt') {
          if (this.canAutoListen()) void this.startInput();
          return;
        }
      }

      const anchor = this.spokenAnchorForNextTurn;
      this.spokenAnchorForNextTurn = undefined;
      let submitted = false;
      const willReopenCall = this.canAutoListen();
      if (submit && text && this.sessionId && (this.mode === 'turn' || this.mode === 'call')) {
        this.armedTurn = true;
        this.setPhase('thinking');
        const payload = anchor ? `[用户听到「${anchor}」时插话]\n${text}` : text;
        try {
          await this.deps.submitTurn(this.sessionId, payload);
          submitted = true;
        } catch (error) {
          this.sendError('TURN_SUBMIT_FAILED', error instanceof Error ? error.message : 'Failed to send message', true);
          if (!willReopenCall && !this.pacer) this.setPhase('idle');
        }
      } else if (!this.pacer && !willReopenCall) {
        this.setPhase('idle');
      }
      this.send({ type: 'input.final', text, ...(submitted ? { submitted: true } : {}), ...(anchor ? { spokenAnchor: anchor } : {}) });
      if (!submitted && willReopenCall) {
        void this.startInput();
      }
    } catch (error) {
      this.failInput(error, 'TRANSCRIPTION_FAILED', true);
    }
  }

  private takeQueuedFinish(): { submit: boolean } | undefined {
    const queued = this.sttFinishQueued;
    this.sttFinishQueued = undefined;
    return queued;
  }

  private cancelInput(): void {
    this.arbiter.clearEou();
    this.disposeInput();
    if (!this.pacer && this.phase === 'listening') this.setPhase('idle');
  }

  private failInput(error: unknown, fallbackCode: string, fallbackRetryable: boolean): void {
    this.disposeInput();
    const typed = error as { code?: unknown; retryable?: unknown } | undefined;
    const code = typeof typed?.code === 'string' ? typed.code : fallbackCode;
    const retryable = typeof typed?.retryable === 'boolean' ? typed.retryable : fallbackRetryable;
    if (!retryable && (code === 'DICTATION_OFF' || code === 'RECOGNIZER_UNAVAILABLE' || code === 'RECOGNIZER_NOT_READY')) {
      this.sttUnavailable = true;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.sendError(code, message.slice(0, 500), retryable);
    if (!this.pacer) this.setPhase('idle');
  }

  private disposeInput(): void {
    this.sttState = 'idle';
    this.sttController?.abort();
    this.sttController = undefined;
    this.sttReleaseSignal?.();
    this.sttReleaseSignal = undefined;
    this.sttSession = undefined;
    this.sttPending = [];
    this.sttFinishQueued = undefined;
    this.sttLatestText = '';
    this.sttSamples = 0;
  }

  private async handleRead(msg: Extract<VoiceClientMessage, { type: 'output.read' }>): Promise<void> {
    const targetSession = msg.sessionId ?? this.sessionId;
    let text = msg.text;
    if (!text) {
      if (!targetSession) {
        this.sendError('VOICE_READ_INVALID', 'Missing sessionId or text', false);
        return;
      }
      try {
        this.deps.assertSessionAccess(targetSession);
        text = await this.deps.readTurnAnswer(targetSession, msg.turnId, msg.rowKey);
      } catch (error) {
        this.sendError('VOICE_READ_FAILED', error instanceof Error ? error.message : 'Unable to read answer', false);
        return;
      }
    }
    if (!text || !text.trim()) {
      this.sendError('VOICE_EMPTY', 'Nothing readable in this reply', false);
      return;
    }
    if (text.length > SPEECH_OUTPUT_BUDGET.maxReplyChars) {
      this.sendError('REPLY_TOO_LONG', 'Reply exceeds speech length limit', false);
      return;
    }
    await this.speakCompletedText(text, { sessionId: targetSession, turnId: msg.turnId, rowKey: msg.rowKey, voice: msg.voice ?? this.voiceOverride });
  }

  private async speakCompletedText(
    rawMarkdown: string,
    meta: { sessionId?: string; turnId?: string; rowKey?: string; voice?: string },
  ): Promise<void> {
    this.clearDrainWait();
    this.stopOutput(this.activeGen, 'stopped', this.lastPlayedMs, false);
    if (this.sttState !== 'idle' && !this.transientBargeInStt) {
      this.arbiter.clearEou();
      this.disposeInput();
    }
    const gen = ++this.nextGen;
    this.activeGen = gen;
    const controller = new AbortController();
    this.playbackController = controller;
    this.clientBufferedMs = 0;
    this.lastPlayedMs = 0;
    this.segmentSeq = 0;

    let direct: DirectSpeechStream;
    try {
      direct = await this.deps.resolveTts({ sessionId: meta.sessionId, voice: meta.voice, reply: true, signal: controller.signal });
    } catch {
      direct = { engine: 'device' };
    }
    if (this.closed || controller.signal.aborted || this.activeGen !== gen) {
      if (direct.engine === 'server') direct.close();
      return;
    }

    const pacer = new VoicePacingOutput(gen, this.socket, VOICE_DOWNLINK_SAMPLE_RATE, this.deps.paceDownlink !== false);
    this.pacer = pacer;
    this.activeEngine = direct.engine;
    this.setPhase('speaking');
    this.send({
      type: 'output.start',
      playbackGen: gen,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      ...(meta.rowKey ? { rowKey: meta.rowKey } : {}),
      engine: direct.engine,
      sampleRate: VOICE_DOWNLINK_SAMPLE_RATE,
    });

    try {
      if (direct.engine === 'device') {
        if (!this.deviceTts) throw new Error('Device speech unavailable');
        const planner = createPlanner(rawMarkdown);
        const budget = { maxChars: SPEECH_OUTPUT_BUDGET.maxSegmentChars, targetChars: SPEECH_OUTPUT_BUDGET.maxSegmentChars };
        let offset = 0;
        for (let seg = planner.next(budget); seg; seg = planner.next(budget)) {
          if (controller.signal.aborted || this.activeGen !== gen) return;
          const start = offset;
          offset += seg.length;
          pacer.emitDeviceSegment(++this.segmentSeq, seg, start, offset);
        }
        this.finishOutput(gen, 'done');
        return;
      }

      if (direct.reply) {
        const cleaned = spokenReply(rawMarkdown);
        if (!cleaned) { this.finishOutput(gen, 'done'); return; }
        const seq = ++this.segmentSeq;
        let first = true;
        for await (const pcm of direct.stream(cleaned, controller.signal)) {
          if (controller.signal.aborted || this.activeGen !== gen) return;
          pacer.pushPcm(seq, cleaned, 0, rawMarkdown.length, pcm, first, false);
          first = false;
        }
      } else {
        const planner = createPlanner(rawMarkdown);
        const segCap = direct.capabilities.maxSegmentChars;
        const batchPacer = new SentencePacer(VOICE_LIMITS.pacerLowWaterMs, Math.min(VOICE_LIMITS.pacerMaxBatchChars, segCap));
        const budget = { maxChars: segCap, targetChars: segCap };
        let offset = 0;
        for (let seg = planner.next(budget); seg; seg = planner.next(budget)) {
          const start = offset;
          offset += seg.length;
          batchPacer.push({ text: seg, start, end: offset });
        }
        for (let batch = batchPacer.take(0, true); batch; batch = batchPacer.take(0, true)) {
          if (controller.signal.aborted || this.activeGen !== gen) return;
          const seq = ++this.segmentSeq;
          let first = true;
          for await (const pcm of direct.stream(batch.text, controller.signal)) {
            if (controller.signal.aborted || this.activeGen !== gen) return;
            pacer.pushPcm(seq, batch.text, batch.start, batch.end, pcm, first, false);
            first = false;
          }
        }
      }
      await pacer.finish();
      if (!controller.signal.aborted && this.activeGen === gen) {
        this.finishOutput(gen, 'done');
      }
    } catch (error) {
      if (controller.signal.aborted || this.activeGen !== gen) return;
      this.sendError('SPEECH_FAILED', error instanceof Error ? error.message : 'Speech synthesis failed', true);
      this.finishOutput(gen, 'error');
    } finally {
      if (direct.engine === 'server') direct.close();
    }
  }

  private attachTimeline(sessionId: string): void {
    this.detachTimeline();
    this.unsubTimeline = this.deps.subscribeTimeline(sessionId, change => {
      if (this.closed) return;
      if (change.type === 'reset') {
        if (this.liveSource) this.stopOutput(this.activeGen, 'conflict', this.lastPlayedMs, false);
        this.resetLiveTurn();
        return;
      }
      if (!this.armedTurn) return;
      if (change.type === 'rows') {
        for (const row of change.upserts) this.onTimelineRow(row);
      } else if (change.type === 'outline') {
        const current = this.liveTurnId ? change.turns.find(t => t.turn === this.liveTurnId) : change.turns.at(-1);
        if (current && current.status === 'completed') {
          if (this.liveSource) {
            this.liveComplete = true;
            this.liveSource.complete();
            this.drainLiveSource();
          } else if (this.phase === 'thinking' && !this.pacer && this.drainingGen === 0) {
            this.resumeIdleOrListening();
          }
        } else if (current && (current.status === 'failed' || current.status === 'cancelled' || current.status === 'interrupted')) {
          if (this.liveSource) this.resetLiveTurn();
          if (this.phase === 'thinking' && !this.pacer && this.drainingGen === 0) {
            this.resumeIdleOrListening();
          }
        }
      }
    });
  }

  private onTimelineRow(row: TimelineRow): void {
    if (row.kind !== 'assistant' || (row.phase !== 'final_answer' && row.phase !== undefined)) return;
    if (!this.liveSource || (row.turn && this.liveTurnId && row.turn !== this.liveTurnId)) {
      this.startLiveTurn(row.turn ?? row.key);
    }
    try {
      this.liveSource!.update(row);
      this.drainLiveSource();
    } catch (error) {
      if (error instanceof SpeechConflict) {
        this.stopOutput(this.activeGen, 'conflict', this.lastPlayedMs, false);
        this.resetLiveTurn();
      }
    }
  }

  private startLiveTurn(turnId: string): void {
    this.stopOutput(this.activeGen, 'stopped', this.lastPlayedMs, false);
    this.resetLiveTurn();
    this.liveTurnId = turnId;
    this.liveSource = new SpeechSource('adaptive');
    this.livePacer = new SentencePacer(VOICE_LIMITS.pacerLowWaterMs, VOICE_LIMITS.pacerMaxBatchChars);
    this.liveComplete = false;
  }

  private drainLiveSource(): void {
    if (!this.liveSource || !this.livePacer) return;
    for (;;) {
      const seg = this.liveSource.take(this.clientBufferedMs);
      if (!seg) break;
      this.livePacer.push({ text: seg.text, start: seg.start, end: seg.end });
    }
    if (!this.liveFeeding && (this.livePacer.hasPending() || this.liveComplete)) {
      void this.pumpLiveSynthesis();
    } else {
      this.wakeLiveDrain();
    }
  }

  private wakeLiveDrain(): void {
    const wake = this.liveDrainWake;
    this.liveDrainWake = undefined;
    wake?.();
  }

  private async pumpLiveSynthesis(): Promise<void> {
    if (this.liveFeeding || !this.livePacer) return;
    this.liveFeeding = true;
    this.clearDrainWait();
    if (this.sttState !== 'idle' && !this.transientBargeInStt) {
      this.arbiter.clearEou();
      this.disposeInput();
    }
    const gen = ++this.nextGen;
    this.activeGen = gen;
    const controller = new AbortController();
    this.playbackController = controller;
    this.clientBufferedMs = 0;
    this.lastPlayedMs = 0;
    this.segmentSeq = 0;

    let direct: DirectSpeechStream;
    try {
      direct = await this.deps.resolveTts({ sessionId: this.sessionId, voice: this.voiceOverride, reply: false, signal: controller.signal });
    } catch {
      direct = { engine: 'device' };
    }
    this.liveDirect = direct;
    if (this.closed || controller.signal.aborted || this.activeGen !== gen) {
      if (direct.engine === 'server') direct.close();
      this.liveFeeding = false;
      return;
    }

    const pacer = new VoicePacingOutput(gen, this.socket, VOICE_DOWNLINK_SAMPLE_RATE, this.deps.paceDownlink !== false);
    this.pacer = pacer;
    this.activeEngine = direct.engine;
    this.setPhase('speaking');
    this.send({
      type: 'output.start',
      playbackGen: gen,
      ...(this.liveTurnId ? { turnId: this.liveTurnId } : {}),
      engine: direct.engine,
      sampleRate: VOICE_DOWNLINK_SAMPLE_RATE,
    });

    try {
      while (!this.closed && !controller.signal.aborted && this.activeGen === gen && this.livePacer) {
        const batch = this.livePacer.take(this.clientBufferedMs + pacer.queuedMs, this.liveComplete);
        if (!batch) {
          if (this.liveComplete) break;
          await new Promise<void>(resolve => {
            const onAbort = () => resolve();
            this.liveDrainWake = () => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve();
            };
            controller.signal.addEventListener('abort', onAbort, { once: true });
          });
          continue;
        }
        if (direct.engine === 'device') {
          const seq = ++this.segmentSeq;
          pacer.emitDeviceSegment(seq, batch.text, batch.start, batch.end);
        } else {
          const pieces = splitToLimit(batch.text, direct.capabilities.maxSegmentChars);
          for (const piece of pieces) {
            if (controller.signal.aborted || this.activeGen !== gen) return;
            const seq = ++this.segmentSeq;
            let first = true;
            for await (const pcm of direct.stream(piece, controller.signal)) {
              if (controller.signal.aborted || this.activeGen !== gen) return;
              pacer.pushPcm(seq, piece, batch.start, batch.end, pcm, first, false);
              first = false;
            }
          }
        }
      }
      await pacer.finish();
      if (!controller.signal.aborted && this.activeGen === gen) {
        this.finishOutput(gen, 'done');
      }
    } catch (error) {
      if (!controller.signal.aborted && this.activeGen === gen) {
        this.sendError('SPEECH_FAILED', error instanceof Error ? error.message : 'Speech synthesis failed', true);
        this.finishOutput(gen, 'error');
      }
    } finally {
      if (direct.engine === 'server') direct.close();
      if (this.liveDirect === direct) this.liveDirect = undefined;
      this.liveFeeding = false;
      if (this.activeGen === gen) {
        this.resetLiveTurn();
        if (this.mode === 'turn') this.armedTurn = false;
      } else if (!this.closed && this.livePacer && (this.livePacer.hasPending() || this.liveComplete)) {
        // A newer turn arrived while this pump was unwinding; resume draining it now.
        this.drainLiveSource();
      }
    }
  }

  private resetLiveTurn(): void {
    this.liveTurnId = undefined;
    this.liveSource = undefined;
    this.livePacer = undefined;
    this.liveComplete = false;
    this.wakeLiveDrain();
  }

  private detachTimeline(): void {
    this.unsubTimeline?.();
    this.unsubTimeline = undefined;
    this.resetLiveTurn();
  }

  private stopOutput(gen: number, reason: VoiceEndReason, playedMs: number, keepSpokenAnchor: boolean): void {
    if (gen <= 0 || gen !== this.activeGen) return;
    this.clearDrainWait();
    const pacer = this.pacer;
    const resolved = pacer ? pacer.resolveSpoken(playedMs) : { spokenChars: 0, heardText: '' };
    if (keepSpokenAnchor && resolved.heardText) {
      this.spokenAnchorForNextTurn = resolved.heardText.slice(-48);
    }
    this.arbiter.clearPlayback(gen);
    this.playbackController?.abort();
    this.playbackController = undefined;
    pacer?.stop();
    this.pacer = undefined;
    if (this.liveDirect?.engine === 'server') this.liveDirect.close();
    this.liveDirect = undefined;
    this.resetLiveTurn();
    if (pacer) {
      this.send({ type: 'output.end', playbackGen: gen, reason, spokenChars: resolved.spokenChars });
    }
    this.setPhase(this.sttState === 'open' || this.sttState === 'opening' ? 'listening' : 'idle');
  }

  private finishOutput(gen: number, reason: VoiceEndReason): void {
    if (!this.pacer || gen !== this.activeGen) return;
    this.arbiter.clearPlayback(gen);
    this.playbackController = undefined;
    this.pacer.stop();
    this.pacer = undefined;
    this.send({ type: 'output.end', playbackGen: gen, reason });
    if (reason === 'done' && this.mode === 'call' && !this.closed) {
      // Wait for the client's AudioTrack / device TTS to actually finish emitting audio before reopening STT.
      this.armDrainWait(gen);
      return;
    }
    this.resumeIdleOrListening();
  }

  private canAutoListen(): boolean {
    return (
      !this.closed &&
      this.mode === 'call' &&
      !this.listenOnly &&
      !this.clientMuted &&
      !this.sttUnavailable &&
      !this.pacer &&
      this.drainingGen === 0
    );
  }

  private resumeIdleOrListening(): void {
    if (this.canAutoListen()) {
      this.setPhase('listening');
      if (this.sttState === 'idle') void this.startInput();
    } else {
      this.setPhase('idle');
    }
  }

  private armDrainWait(gen: number): void {
    this.clearDrainWait();
    this.drainingGen = gen;
    const fallbackMs = this.deps.drainFallbackMs ?? (
      this.activeEngine === 'device'
        ? 30_000
        : Math.min(15_000, Math.max(2_000, this.clientBufferedMs + 1_500))
    );
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (this.drainingGen === gen) {
        this.completePlaybackDrain(gen);
      }
    }, fallbackMs);
    this.drainTimer.unref?.();
  }

  private clearDrainWait(): void {
    this.drainingGen = 0;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private completePlaybackDrain(gen: number): void {
    if (this.closed || this.drainingGen !== gen) return;
    this.clearDrainWait();
    if (!this.pacer) {
      this.resumeIdleOrListening();
    }
  }

  private setPhase(next: VoicePhase): void {
    if (this.phase === next || this.closed) return;
    this.phase = next;
    this.send({ type: 'state', phase: next, playbackGen: this.activeGen });
  }

  private send(msg: VoiceServerMessage): void {
    if (this.closed) return;
    try { this.socket.sendJson(msg); } catch { /* socket closing */ }
  }

  private sendError(code: string, message: string, retryable: boolean): void {
    this.send({ type: 'error', code, message, retryable });
  }

  private touchIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.disconnect();
      try { this.socket.close(1000, 'Idle'); } catch { /* already closed */ }
    }, VOICE_LIMITS.idleTimeoutMs);
    this.idleTimer.unref?.();
  }
}
