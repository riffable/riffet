/**
 * Two-stage barge-in arbiter & two-tier semantic EOU timer (`docs/design/full-duplex-voice.md` §3).
 *
 * Implements LiveKit-style false-interruption recovery:
 *   client VAD onset -> pause/duck -> (speech ends) -> 1.5s false_interruption_timeout
 *   - real words (non-echo, non-backchannel) -> hard interrupt + truncate
 *   - timeout / echo / backchannel -> resume paused playback without regenerating
 */
import { VOICE_LIMITS } from '../../../../packages/contracts/src/index.js';
import { endpointDelayMs } from '../../../../packages/voice/src/eou.js';

export type UtteranceClass = 'empty' | 'echo' | 'backchannel' | 'interrupt';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const compact = (text: string) => normalize(text).replaceAll(' ', '');

const BACKCHANNEL_RE = /^(?:[嗯恩啊哦唔哈]+|好[的啊呀]?|对+|是的|(?:我)?(?:知道|明白|懂)了|继续|行|ok(?:ay)?|uhhuh|m+h+m*|yeah|yes|right|gotit|goahead)$/i;

export function classifyBargeInText(text: string, recentSpoken: readonly string[]): UtteranceClass {
  const joined = compact(text);
  if (!joined) return 'empty';
  const recentCompact = recentSpoken.map(compact).join('');
  if (recentCompact && joined.length >= 2 && recentCompact.includes(joined)) return 'echo';
  if (BACKCHANNEL_RE.test(joined)) return 'backchannel';
  if (joined.length >= 2 || /^(?:停|等|别|不|no|stop)$/i.test(joined)) return 'interrupt';
  return 'empty';
}

export interface BargeInCallbacks {
  onPause(playbackGen: number): void;
  onResume(playbackGen: number): void;
  onConfirmInterrupt(playbackGen: number, playedMs: number): void;
  onAutoEndpoint(): void;
}

export interface BargeInConfig {
  aecWarmupMs: number;
  falseInterruptionTimeoutMs: number;
  eouMinSilenceMs: number;
  eouMaxSilenceMs: number;
}

export class BargeInArbiter {
  private pausedGen?: number;
  private pausedPlayedMs = 0;
  private falseInterruptTimer?: NodeJS.Timeout;
  private eouTimer?: NodeJS.Timeout;
  private speechActive = false;
  private hadSpeech = false;

  constructor(
    private readonly callbacks: BargeInCallbacks,
    private readonly config: BargeInConfig = {
      aecWarmupMs: VOICE_LIMITS.aecWarmupMs,
      falseInterruptionTimeoutMs: VOICE_LIMITS.falseInterruptionTimeoutMs,
      eouMinSilenceMs: VOICE_LIMITS.eouMinSilenceMs,
      eouMaxSilenceMs: VOICE_LIMITS.eouMaxSilenceMs,
    },
  ) {}

  get isPaused(): boolean { return this.pausedGen !== undefined; }
  get currentPausedGen(): number | undefined { return this.pausedGen; }

  /** Client VAD detected probable speech while playback `gen` was running. */
  handlePauseCandidate(playbackGen: number, playbackStartedAtMs: number, playedMs: number, nowMs = Date.now()): boolean {
    if (nowMs - playbackStartedAtMs < this.config.aecWarmupMs) return false;
    if (this.pausedGen === playbackGen) {
      this.pausedPlayedMs = Math.max(this.pausedPlayedMs, playedMs);
      return true;
    }
    this.clearFalseInterruptTimer();
    this.pausedGen = playbackGen;
    this.pausedPlayedMs = playedMs;
    this.speechActive = true;
    this.callbacks.onPause(playbackGen);
    // Fallback timeout prevents permanent pause if uplink frames stop (mute / mic silenced).
    this.armFalseInterruptTimer();
    return true;
  }

  /** Track client VAD bit on uplink PCM frames to drive both false-interruption recovery and hands-free EOU. */
  observeUplinkVad(vadSpeech: boolean, handsFreeListening: boolean, latestTranscript: string): void {
    const prev = this.speechActive;
    this.speechActive = vadSpeech;

    if (this.pausedGen !== undefined) {
      if (vadSpeech) {
        this.clearFalseInterruptTimer();
      } else if (prev && !vadSpeech) {
        this.armFalseInterruptTimer();
      }
      return;
    }

    if (!handsFreeListening) {
      this.hadSpeech = false;
      this.clearEouTimer();
      return;
    }
    if (vadSpeech) {
      this.hadSpeech = true;
      this.clearEouTimer();
    } else if ((prev || this.hadSpeech) && !vadSpeech) {
      // Arm even if `latestTranscript` is empty (non-streaming STT or late partial delivery).
      this.armEouTimer(latestTranscript);
    }
  }

  /** Re-tune EOU delay when a late streaming partial arrives after VAD already dropped. */
  observeStreamingPartial(text: string, handsFreeListening: boolean): void {
    if (this.pausedGen !== undefined || !handsFreeListening || this.speechActive || !this.hadSpeech) return;
    if (this.eouTimer && text.trim()) {
      this.armEouTimer(text);
    }
  }

  /** Evaluate streaming or final STT text during a paused playback candidate. */
  observeTranscript(text: string, recentSpoken: readonly string[]): UtteranceClass | undefined {
    if (this.pausedGen === undefined) return undefined;
    const gen = this.pausedGen;
    const kind = classifyBargeInText(text, recentSpoken);
    if (kind === 'interrupt') {
      const playedMs = this.pausedPlayedMs;
      this.resetPause();
      this.callbacks.onConfirmInterrupt(gen, playedMs);
      return kind;
    }
    if ((kind === 'echo' || kind === 'backchannel') && !this.speechActive) {
      this.resetPause();
      this.callbacks.onResume(gen);
    }
    return kind;
  }

  /** Called when a playback ends or is explicitly stopped so stale timers never fire. */
  clearPlayback(playbackGen?: number): void {
    if (playbackGen === undefined || this.pausedGen === playbackGen) {
      this.resetPause();
    }
  }

  clearEou(): void {
    this.hadSpeech = false;
    this.clearEouTimer();
  }

  dispose(): void {
    this.resetPause();
    this.clearEouTimer();
    this.speechActive = false;
    this.hadSpeech = false;
  }

  private armFalseInterruptTimer(): void {
    this.clearFalseInterruptTimer();
    const gen = this.pausedGen;
    if (gen === undefined) return;
    this.falseInterruptTimer = setTimeout(() => {
      this.falseInterruptTimer = undefined;
      if (this.pausedGen !== gen) return;
      this.pausedGen = undefined;
      this.pausedPlayedMs = 0;
      this.callbacks.onResume(gen);
    }, this.config.falseInterruptionTimeoutMs);
    this.falseInterruptTimer.unref?.();
  }

  private armEouTimer(transcript: string): void {
    this.clearEouTimer();
    const delay = endpointDelayMs(transcript, this.config.eouMinSilenceMs, this.config.eouMaxSilenceMs);
    this.eouTimer = setTimeout(() => {
      this.eouTimer = undefined;
      if (!this.speechActive) this.callbacks.onAutoEndpoint();
    }, delay);
    this.eouTimer.unref?.();
  }

  private resetPause(): void {
    this.clearFalseInterruptTimer();
    this.pausedGen = undefined;
    this.pausedPlayedMs = 0;
  }

  private clearFalseInterruptTimer(): void {
    if (this.falseInterruptTimer) {
      clearTimeout(this.falseInterruptTimer);
      this.falseInterruptTimer = undefined;
    }
  }

  private clearEouTimer(): void {
    if (this.eouTimer) {
      clearTimeout(this.eouTimer);
      this.eouTimer = undefined;
    }
  }
}
