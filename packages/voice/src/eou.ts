/**
 * Full-duplex endpointing, sentence pacing, and silence-weighted spoken cursor helpers
 * (`docs/design/full-duplex-voice.md` §3).
 */

const UNFINISHED_TAIL = /(?:[，、；：,:—…\-/]|如果|因为|所以|但是|然后|而且|或者|并且|比如|就是|也就是说|关于|帮我|请把|\b(?:and|or|but|so|because|if|when|while|that|which|with|to|for|from|of|the|a|an))\s*$/i;
const OPEN_DELIMITERS: Array<[string, string]> = [
  ['(', ')'], ['（', '）'], ['[', ']'], ['「', '」'], ['『', '』'], ['“', '”'],
];

/** Two-tier semantic endpointing: short silence when an utterance looks complete, longer when mid-thought. */
export function endpointDelayMs(text: string, minMs = 450, maxMs = 2_200): number {
  const trimmed = text.trim();
  if (!trimmed) return minMs;
  if (/[。！？.!?][”’」』）"']*$/.test(trimmed)) return minMs;
  for (const [open, close] of OPEN_DELIMITERS) {
    const opens = trimmed.split(open).length - 1;
    const closes = trimmed.split(close).length - 1;
    if (opens > closes) return maxMs;
  }
  if (UNFINISHED_TAIL.test(trimmed)) return maxMs;
  if (trimmed.length <= 2) return Math.round((minMs + maxMs) / 2);
  return minMs;
}

/**
 * LiveKit-style SentenceStreamPacer: emit the first segment immediately for minimal TTFA,
 * then batch subsequent sentences while the client still has comfortable playback headroom.
 */
export class SentencePacer {
  private emittedFirst = false;
  private queued: Array<{ text: string; start: number; end: number }> = [];
  private queuedChars = 0;

  constructor(
    private readonly lowWaterMs = 3_500,
    private readonly maxBatchChars = 240,
  ) {}

  push(segment: { text: string; start: number; end: number }): void {
    this.queued.push(segment);
    this.queuedChars += segment.text.length;
  }

  hasPending(): boolean {
    return this.queued.length > 0;
  }

  /** Pull one ready synthesis batch when allowed by playback buffer headroom or end-of-reply. */
  take(clientBufferedMs: number, complete: boolean): { text: string; start: number; end: number } | undefined {
    if (!this.queued.length) return undefined;
    if (!this.emittedFirst) {
      this.emittedFirst = true;
      return this.popBatch(1);
    }
    if (!complete && clientBufferedMs >= this.lowWaterMs && this.queuedChars < this.maxBatchChars) {
      return undefined;
    }
    let count = 0;
    let chars = 0;
    for (const item of this.queued) {
      const next = chars + (count ? 1 : 0) + item.text.length;
      if (count > 0 && next > this.maxBatchChars) break;
      chars = next;
      count++;
    }
    return this.popBatch(Math.max(1, count));
  }

  reset(): void {
    this.emittedFirst = false;
    this.queued = [];
    this.queuedChars = 0;
  }

  private popBatch(count: number): { text: string; start: number; end: number } {
    const items = this.queued.splice(0, count);
    this.queuedChars = this.queued.reduce((sum, item) => sum + item.text.length, 0);
    return {
      text: items.map(item => item.text).join(' '),
      start: items[0].start,
      end: items[items.length - 1].end,
    };
  }
}

const VOICED_WINDOW_RMS = 0.005;

/** Build a compact boolean map of 20ms voiced PCM windows for silence-aware spoken cursor estimation. */
export function analyzeVoicedWindows(pcm: Uint8Array, sampleRate: number, windowMs = 20): boolean[] {
  const samplesPerWindow = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const bytesPerWindow = samplesPerWindow * 2;
  const count = Math.ceil(pcm.byteLength / bytesPerWindow);
  const windows: boolean[] = [];
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let w = 0; w < count; w++) {
    const startByte = w * bytesPerWindow;
    const endByte = Math.min(pcm.byteLength, startByte + bytesPerWindow);
    const samples = Math.floor((endByte - startByte) / 2);
    if (samples <= 0) break;
    let sumSq = 0;
    for (let i = 0; i < samples; i++) {
      const v = view.getInt16(startByte + i * 2, true) / 32768;
      sumSq += v * v;
    }
    windows.push(Math.sqrt(sumSq / samples) >= VOICED_WINDOW_RMS);
  }
  return windows;
}

/**
 * Estimate how many characters of `text` were heard at `playedMs`, ignoring silent pauses
 * inside the audio segment and snapping Latin words to clean boundaries.
 */
export function estimateSpokenChars(text: string, voicedWindows: readonly boolean[], playedMs: number, windowMs = 20): number {
  if (!text || playedMs <= 0) return 0;
  if (!voicedWindows.length) return 0;
  const totalMs = voicedWindows.length * windowMs;
  if (playedMs >= totalMs) return text.length;
  const reachedWindow = Math.min(voicedWindows.length, Math.floor(playedMs / windowMs));
  let totalVoiced = 0;
  let reachedVoiced = 0;
  for (let i = 0; i < voicedWindows.length; i++) {
    if (!voicedWindows[i]) continue;
    totalVoiced++;
    if (i < reachedWindow) reachedVoiced++;
  }
  const ratio = totalVoiced > 0 ? reachedVoiced / totalVoiced : playedMs / totalMs;
  if (ratio <= 0) return 0;
  if (ratio >= 1) return text.length;
  let pos = Math.round(text.length * ratio);
  // Avoid cutting an ASCII word in half.
  while (pos > 0 && pos < text.length && /[A-Za-z0-9]/.test(text[pos - 1]) && /[A-Za-z0-9]/.test(text[pos])) {
    pos--;
  }
  return Math.max(0, Math.min(text.length, pos));
}
