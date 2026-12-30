import type { DictationServerMessage } from '../../contracts/src/dictation.js';
import type { Playback, PlaybackEvent } from './playback.js';

type Run = Pick<ReturnType<Playback<unknown>['start']>, 'playbackId' | 'done' | 'stop'>;
export type InterruptionDecision = 'pending' | 'quiet' | 'echo' | 'backchannel' | 'unknown' | 'interrupt' | 'ignored';

// A candidate needs two consecutive 100 ms capture frames above this experimental RMS floor.
// Loudness alone never stops playback.
const VOICED_RMS = 0.008;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const compact = (text: string) => normalize(text).replaceAll(' ', '');

function classify(text: string, onset: string[], recent: string[]): InterruptionDecision {
  const words = normalize(text);
  const joined = words.replaceAll(' ', '');
  if (!joined) return 'unknown';
  // Include a phrase spanning the boundary between the last two audible parts.
  if (onset.join('').includes(joined) || recent.join('').includes(joined)) return 'echo';
  if (/^(?:[嗯恩啊哦唔]+|好[的啊]?|对+|是的|(?:我)?(?:知道|明白|懂)了|ok(?:ay)?|uhhuh|m+h+m*|yeah|yes|right|gotit)$/.test(joined)) {
    return 'backchannel';
  }
  const request = joined.replace(/^[嗯恩啊哦唔]+/, '');
  if (/^(?:请|你)?(?:先)?(?:停(?:一下|一停|下|止朗读)?|暂停(?:一下|朗读)?|等等|等一下|别读了|别说了)$/.test(request)
      || /^(?:请)?(?:先说|只说|先讲|改成|我想问|为什么|怎么回事|能不能|请问)/.test(request)
      || /^(?:please )?(?:stop(?: reading)?|pause|wait|hold on)(?: please)?$/.test(words)
      || /^(?:why|how do|what about|can you|could you) /.test(words)) return 'interrupt';
  return 'unknown';
}

/** One playback, one active dictation at a time. Input and model operations stay with their owners. */
export class PlaybackInterruption {
  private recent: string[] = [];
  private generation = 0;
  private closed = false;

  constructor(private readonly run: Run) {
    void run.done.then(() => this.close(), () => this.close());
  }

  observe({ type, part }: PlaybackEvent): void {
    if (this.closed || part.playbackId !== this.run.playbackId || type !== 'start') return;
    this.recent = [this.recent.at(-1) ?? '', compact(part.text)];
  }

  close(): void {
    this.closed = true;
    this.recent = [];
    this.generation++;
  }

  /** Feed levels and recognizer events from the same explicitly opened capture. */
  listen() {
    const mine = ++this.generation;
    let loud = false;
    let onset: string[] | undefined;
    const active = () => !this.closed && this.generation === mine;
    const cancel = () => {
      if (active()) this.generation++;
      onset = undefined;
    };
    const frame = (level: number): boolean => {
      if (!active() || onset || !this.recent.length) return false;
      const voiced = level >= VOICED_RMS && level <= 1;
      if (loud && voiced) onset = this.recent;
      loud = voiced;
      return !!onset;
    };
    const receive = (message: DictationServerMessage): InterruptionDecision => {
      if (!active()) return 'ignored';
      if (message.type === 'error') {
        cancel();
        return 'ignored';
      }
      if (message.type === 'ready') return 'pending';
      if (message.type === 'partial' && (!onset || !message.segments.length || message.segments.some(s => !s.final))) {
        return 'pending';
      }
      const text = message.type === 'final' ? message.text : message.segments.map(s => s.text).join(' ');
      const decision = onset ? classify(text, onset, this.recent) : 'quiet';
      if (decision === 'interrupt') {
        // Invalidate before abort listeners can synchronously start a new playback.
        this.close();
        cancel();
        this.run.stop();
      } else if (message.type === 'final') {
        cancel();
      }
      return decision;
    };
    return { frame, receive, cancel };
  }
}
