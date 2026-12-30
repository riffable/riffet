import { SPEECH_OUTPUT_BUDGET as budget } from '@riffet/contracts';

/** One segment or reply. No text, audio or clock is retained. Feed time spent waiting on the engine,
 * excluding player backpressure, and PCM size in bytes. */
export class SpeechMeter {
  private bytes = 0;
  private elapsed = 0;
  private firstAudioMs = 0;
  private bufferMs = 0;
  private chunks = 0;

  private get audioMs() { return this.bytes * 1000 / (budget.sampleRate * 2); }

  // A reply may span many model calls. Scale the audio ceiling by text already
  // submitted, never by packet count. Single-segment callers keep the old limit.
  push(pcm: Uint8Array, waitedMs: number, replyChars?: number) {
    if (replyChars !== undefined && (!Number.isSafeInteger(replyChars) || replyChars <= 0 || replyChars > budget.maxSpokenChars)) {
      throw Error('Invalid speech input length');
    }
    const segments = replyChars === undefined ? 1 : Math.ceil(replyChars / budget.maxSegmentChars);
    if (!(pcm instanceof Uint8Array) || !pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > budget.maxChunkBytes
        || this.bytes + pcm.byteLength > segments * budget.maxSegmentSeconds * budget.sampleRate * 2) {
      throw Error('Invalid speech PCM block');
    }
    this.elapsed += waitedMs;
    if (!this.bytes) this.firstAudioMs = this.elapsed;
    // How much head start would have prevented *all* underruns up to this block?
    this.bufferMs = Math.max(this.bufferMs, this.elapsed - this.firstAudioMs - this.audioMs);
    this.bytes += pcm.byteLength;
    this.chunks++;
  }

  finish(finalWaitMs = 0) {
    if (!this.bytes) throw Error('Empty speech audio');
    const elapsedMs = this.elapsed + finalWaitMs;
    return {
      firstAudioMs: this.firstAudioMs, audioMs: this.audioMs, elapsedMs, chunks: this.chunks,
      rtf: elapsedMs / this.audioMs, bufferMs: this.bufferMs,
    };
  }
}
