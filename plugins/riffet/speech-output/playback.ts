import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import { SpeechMeter, type PluginQueryContext } from '@riffet/plugin-api';
import type { Source } from './synthesis.js';
import { Timings } from './engine.js';

type Frame = { pcm: string; done: boolean };
interface Playback {
  origin?: string;
  valid(): boolean;
  controller: AbortController;
  source?: Source;
  idle?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
  segment?: AsyncIterator<Uint8Array>;
  pending?: Promise<Frame>;
  reading?: boolean;
  input?: PassThrough;
  segmentChars: number;
  timings: Timings;
  meter?: SpeechMeter;
  chars: number;
}

/** Each read asks the producer for at most one more block. A slow decoder keeps the same pending read. */
export class Playbacks {
  private active = new Map<string, Playback>();

  private close(id: string) {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    clearTimeout(entry.idle);
    clearTimeout(entry.deadline);
    entry.controller.abort();
    entry.input?.destroy();
    void entry.segment?.return?.().catch(() => {});
    entry.source?.close?.();
  }

  revoke(all = false) {
    for (const [id, entry] of this.active) if (all || !entry.valid()) this.close(id);
  }

  private expire(id: string, entry: Playback) {
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => this.close(id), limit.streamIdleMs);
    entry.idle.unref();
  }

  async open(context: PluginQueryContext, valid: () => boolean, timings: Timings,
    resolve: (signal: AbortSignal) => Source | Promise<Source>) {
    context.signal.throwIfAborted();
    const origin = context.linkedServerId;
    const peerCap = Math.max(1, Math.floor(limit.maxStreams / 2));
    const peerCount = origin ? [...this.active.values()].filter(it => it.origin === origin).length : 0;
    if (this.active.size >= limit.maxStreams || (origin && peerCount >= peerCap) || !valid()) throw Error('Speech unavailable');
    const id = randomUUID();
    const entry: Playback = { origin, valid, controller: new AbortController(), chars: 0, segmentChars: 0, timings };
    this.active.set(id, entry);
    try {
      const signal = AbortSignal.any([context.signal, entry.controller.signal]);
      const source = await resolve(signal);
      if (signal.aborted || !valid()) {
        source.close?.();
        throw Error('Speech cancelled');
      }
      entry.source = source;
      this.expire(id, entry);
      return { engine: 'server', id, ...(source.reply && { mode: 'reply' }), capabilities: source.capabilities, stats: timings.snapshot() };
    } catch (error) {
      this.close(id);
      throw error;
    }
  }

  private begin(id: string, entry: Playback, input: string | PassThrough) {
    entry.segmentChars = 0;
    entry.meter = new SpeechMeter();
    // A provider that never yields must not keep the slot alive via long-poll renewals.
    entry.deadline = setTimeout(() => this.close(id), limit.workerTimeoutMs).unref();
    entry.segment = entry.source!.stream(input, entry.controller.signal)[Symbol.asyncIterator]();
  }

  private async frame(entry: Playback): Promise<Frame> {
    const before = performance.now();
    const part = await entry.segment!.next();
    // Exclude time spent waiting for the player to drain its buffer.
    const waited = performance.now() - before;
    entry.controller.signal.throwIfAborted();
    if (part.done) {
      clearTimeout(entry.deadline);
      entry.segment = undefined;
      const metrics = entry.meter!.finish(waited);
      // Open incremental input can be waiting for text rather than the synthesizer.
      if (!entry.input || entry.source?.reply) entry.timings.record(metrics);
      entry.meter = undefined;
      entry.input = undefined;
      return { pcm: '', done: true };
    }
    entry.meter!.push(part.value, waited, entry.source?.reply ? entry.chars : undefined);
    // Long replies may exceed a worker deadline. Only actual audio extends it.
    if (entry.source?.reply) entry.deadline?.refresh();
    return { pcm: Buffer.from(part.value).toString('base64'), done: false };
  }

  async request({ params: { op, id, text }, linkedServerId, signal }: PluginQueryContext) {
    if (typeof id !== 'string' || typeof op !== 'string' || !['read', 'stop', 'write', 'flush'].includes(op)) throw Error('Invalid playback request');
    const entry = this.active.get(id);
    if (op === 'stop') {
      if (entry?.origin === linkedServerId) this.close(id);
      return {};
    }
    if (!entry?.source || entry.origin !== linkedServerId || !entry.valid()) throw Error('Playback unavailable');
    const { capabilities, reply: whole } = entry.source;
    // A live content source may finish a word while the player is waiting for its next frame.
    if (op === 'write' || op === 'flush') {
      signal.throwIfAborted();
      if ((!whole && capabilities.input !== 'incremental') || (entry.segment && !entry.input) || entry.input?.writableEnded) throw Error('Unexpected speech input');
      if (op === 'flush') {
        if (!entry.input) throw Error('Missing speech input');
        entry.input.end();
      } else {
        if (typeof text !== 'string' || !text || (whole
          ? text.length > limit.maxReplyChars / 2
          : (entry.input ? entry.segmentChars : 0) + text.length > capabilities.maxSegmentChars)
          || entry.chars + text.length > limit.maxSpokenChars) throw Error('Invalid speech input');
        if (!entry.input) {
          entry.input = new PassThrough({ objectMode: true, highWaterMark: limit.maxSegmentChars });
          this.begin(id, entry, entry.input);
        }
        entry.segmentChars += text.length;
        entry.chars += text.length;
        entry.input.write(text);
      }
      this.expire(id, entry);
      return {};
    }
    if (op !== 'read' || entry.reading) throw Error('Playback unavailable');
    const cancel = () => this.close(id);
    signal.addEventListener('abort', cancel, { once: true });
    entry.reading = true;
    let timer: NodeJS.Timeout | undefined;
    let stopped: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      if (!entry.valid()) throw Error('Playback revoked');
      if (text !== undefined) {
        if (whole || entry.segment || typeof text !== 'string' || !text.trim() || text.length > capabilities.maxSegmentChars
          || (entry.chars += text.length) > limit.maxSpokenChars) throw Error('Invalid speech segment');
        this.begin(id, entry, text);
      }
      if (!entry.segment) throw Error('Missing speech segment');
      const pending = entry.pending ??= this.frame(entry);
      const reply = await Promise.race([pending, new Promise<undefined>(resolve => {
        stopped = () => resolve(undefined);
        entry.controller.signal.addEventListener('abort', stopped, { once: true });
        timer = setTimeout(stopped, limit.readTimeoutMs);
      })]);
      signal.throwIfAborted();
      entry.controller.signal.throwIfAborted();
      if (!entry.valid()) throw Error('Playback revoked');
      if (reply) entry.pending = undefined;
      if (whole && reply?.done) this.close(id);
      else this.expire(id, entry);
      return reply ?? { pcm: '', done: false };
    } catch (error) {
      this.close(id);
      throw error;
    } finally {
      clearTimeout(timer);
      if (stopped) entry.controller.signal.removeEventListener('abort', stopped);
      entry.reading = false;
      signal.removeEventListener('abort', cancel);
    }
  }
}
