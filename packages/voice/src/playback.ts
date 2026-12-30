import { CLAUSE_LEAD_MS, type Segment } from './types.js';

export type SpeechPart = Segment & { playbackId: number; index: number };
export type PlaybackEvent = { type: 'submit' | 'ready' | 'start' | 'played'; part: SpeechPart };

export interface PlaybackOptions<T> {
  synthesize: (part: SpeechPart, signal: AbortSignal) => Promise<T>;
  play: (part: SpeechPart, audio: T, signal: AbortSignal) => Promise<void>;
  /** Expected time from play to its receipt. Only the receipt confirms completion. */
  durationMs?: (part: SpeechPart, audio: T) => number | undefined;
  observe?: (event: PlaybackEvent) => void;
}

type Outcome = 'completed' | 'stopped';
type Ready<T> = { type: 'ready'; part: SpeechPart; audio: T; synthesisMs: number };
type Receipt<T> = { type: 'played'; part: SpeechPart } | Ready<T>;

/** One player. A synthesis in flight and a buffered result share the same slot. */
export class Playback<T> {
  private nextId = 0;
  private stopCurrent?: () => void;

  constructor(private readonly options: PlaybackOptions<T>) {}

  /** Remaining time after allowing for synthesis, 0 when idle, undefined for unknown durations. */
  start(take: (remainingMs?: number) => Segment | undefined) {
    const playbackId = ++this.nextId;
    const { synthesize, play, durationMs, observe } = this.options;
    let source: typeof take | undefined = take;
    let index = 0;
    let finishing = false;
    let requested = false;
    let pumping = false;
    let playing: { controller: AbortController; deadline?: number; wake?: ReturnType<typeof setTimeout> } | undefined;
    let synthesizing: AbortController | undefined;
    let ready: Ready<T> | undefined;
    let resolve!: (outcome: Outcome) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<Outcome>((ok, fail) => { resolve = ok; reject = fail; });

    const close = (outcome: Outcome | { error: unknown }) => {
      if (!source) return;
      source = undefined;
      ready = undefined;
      if (this.stopCurrent === stop) this.stopCurrent = undefined;
      clearTimeout(playing?.wake);
      playing?.controller.abort();
      synthesizing?.abort();
      playing = synthesizing = undefined;
      if (typeof outcome === 'string') resolve(outcome);
      else reject(outcome.error);
    };
    const stop = () => close('stopped');
    const fail = (error: unknown) => close({ error });

    function pump(receipt?: Receipt<T>) {
      if (!source || pumping) return;
      pumping = true;
      try {
        if (receipt) {
          if (receipt.type === 'played') {
            clearTimeout(playing?.wake);
            playing = undefined;
            requested = true;
          } else {
            synthesizing = undefined;
            ready = receipt;
          }
          observe?.({ type: receipt.type, part: receipt.part });
          if (!source) return;
        }

        if (ready && !playing) {
          const { part, audio, synthesisMs } = ready;
          ready = undefined;
          const duration = durationMs?.(part, audio);
          if (!source) return;
          observe?.({ type: 'start', part });
          if (!source) return;
          playing = { controller: new AbortController() };
          if (duration !== undefined && Number.isFinite(duration) && duration >= 0) {
            playing.deadline = performance.now() + duration - synthesisMs;
          }
          play(part, audio, playing.controller.signal).then(() => pump({ type: 'played', part }), fail);
          requested = true;
        }

        if (!source || ready || synthesizing) return;
        // A synchronous notify/finish inside take must survive an empty read.
        while (requested) {
          requested = false;
          const remaining = !playing ? 0 : playing.deadline === undefined ? undefined
            : Math.max(0, playing.deadline - performance.now());
          const segment = source(remaining);
          if (!source) return;
          if (!segment) {
            // A clause may already be available even if the model sends nothing else.
            if (!finishing && playing && remaining !== undefined && remaining > CLAUSE_LEAD_MS && playing.wake === undefined) {
              const current = playing;
              current.wake = setTimeout(() => {
                if (current !== playing) return;
                // A timer can fire a fraction early. Never extend a delayed deadline.
                current.deadline = Math.min(current.deadline!, performance.now() + CLAUSE_LEAD_MS);
                notify();
              }, Math.ceil(remaining - CLAUSE_LEAD_MS));
            }
            continue;
          }
          clearTimeout(playing?.wake);
          const part = { ...segment, playbackId, index: index++ };
          observe?.({ type: 'submit', part });
          if (!source) return;
          synthesizing = new AbortController();
          const submitted = performance.now();
          synthesize(part, synthesizing.signal).then(audio => {
            pump({ type: 'ready', part, audio, synthesisMs: performance.now() - submitted });
          }, fail);
          return;
        }
        if (finishing && !playing) close('completed');
      } catch (error) {
        fail(error);
      } finally {
        pumping = false;
      }
    }

    function notify() {
      requested = true;
      pump();
    }
    function finish() {
      if (finishing) return;
      finishing = true;
      clearTimeout(playing?.wake);
      notify();
    }

    // An abort listener can itself start another playback. The newest call wins.
    const previous = this.stopCurrent;
    this.stopCurrent = stop;
    previous?.();
    notify();
    return { playbackId, notify, finish, stop, done };
  }
}
