import { createPlanner, spokenReply } from '../../../../../packages/voice/src/planner';
import { PLUGIN_QUERY_BUDGET, SPEECH_OUTPUT_BUDGET as limit } from '@contracts';

export type SynthesisQuery = (params: Record<string, string>, signal: AbortSignal) => Promise<unknown>;

interface Opened {
  engine: 'device' | 'server';
  id?: string;
  mode?: 'reply';
  capabilities?: { output?: 'stream' | 'batch'; maxSegmentChars?: number };
  stats?: { firstAudioMs: number; rtf: number };
}

// Only the request wall clock counts. Waiting for actual audio receipts is player backpressure.
function pacing({ capabilities, stats }: Opened) {
  const advertised = capabilities?.maxSegmentChars ?? limit.batchSegmentChars;
  if (!Number.isSafeInteger(advertised) || advertised < 2) throw Error('Invalid segment limit');
  const maxChars = Math.min(limit.maxSegmentChars, advertised);
  const short = Math.min(maxChars, limit.firstSegmentChars);
  let firstMs = stats?.firstAudioMs ?? 0;
  let rtf = stats?.rtf ?? 0;
  let lastChars = 0;
  function target(bufferedMs: number): number {
    if (capabilities?.output === 'stream') return maxChars;
    const slack = bufferedMs - limit.playbackLeadMs;
    if (lastChars && firstMs > 0) {
      return Math.min(maxChars, Math.max(1, Math.floor(lastChars * slack / firstMs)));
    }
    if (rtf >= 1 || firstMs > limit.playbackBufferMs) return 1;
    if (!lastChars || slack <= firstMs) return short;
    return short + Math.floor((maxChars - short) * (slack - firstMs) / limit.playbackBufferMs);
  }
  return {
    next: (bufferedMs: number) => ({ maxChars, targetChars: target(bufferedMs) }),
    observe(chars: number, latencyMs: number, requestMs: number, bytes: number) {
      firstMs = latencyMs;
      lastChars = chars;
      rtf = requestMs * limit.sampleRate * 2 / (1000 * bytes);
    },
  };
}

function decode(context: AudioContext, pcm: string) {
  if (pcm.length > Math.ceil(limit.maxChunkBytes / 3) * 4) throw Error('Oversized speech block');
  const bytes = atob(pcm);
  if (!bytes.length || bytes.length % 2 || bytes.length > limit.maxChunkBytes) throw Error('Invalid speech block');
  const buffer = context.createBuffer(1, bytes.length / 2, limit.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) {
    const value = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
    samples[i] = (value << 16 >> 16) / 32768;
  }
  return buffer;
}

// A suspended audio device can leave resume() or an ended callback pending indefinitely.
async function receipt<T>(promise: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(limit.readTimeoutMs)]);
  let cancel!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(deadline.reason);
    deadline.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([promise, interrupted]); }
  finally { deadline.removeEventListener('abort', cancel); }
}

/** Resume within the click gesture, before the entry has resolved the selected model. */
function pcmSink(signal: AbortSignal) {
  let audio: AudioContext | undefined;
  let resumed: Promise<boolean> | undefined;
  try {
    if (typeof AudioContext === 'function') {
      audio = new AudioContext();
      resumed = audio.resume().then(() => true, () => false);
    }
  } catch { /* Device speech can still run without Web Audio. */ }
  const context = audio;
  const queue = new Map<AudioBufferSourceNode, { release(): void; ended: Promise<void> }>();
  let at = 0;
  const stop = () => {
    signal.removeEventListener('abort', stop);
    for (const [source, { release }] of queue) {
      source.stop();
      release();
    }
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  return {
    async ready() {
      if (!context || !resumed || !await receipt(resumed, signal)) throw Error('Audio unavailable');
    },
    bufferedMs: () => context ? Math.max(0, at - context.currentTime) * 1000 : 0,
    async write(buffer: AudioBuffer) {
      if (!context) throw Error('Audio unavailable');
      while (queue.size && at + buffer.duration - context.currentTime > limit.playbackBufferMs / 1000) {
        await receipt(queue.values().next().value!.ended, signal);
        signal.throwIfAborted();
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      at = Math.max(context.currentTime, at);
      source.start(at);
      at += buffer.duration;
      let resolve!: () => void;
      const ended = new Promise<void>(done => { resolve = done; });
      const release = () => {
        source.onended = null;
        source.disconnect();
        queue.delete(source);
        resolve();
      };
      source.onended = release;
      queue.set(source, { release, ended });
    },
    drain: () => receipt(Promise.all(Array.from(queue.values(), item => item.ended)), signal),
    close() { if (!signal.aborted) stop(); },
    decode(pcm: string) {
      if (!context) throw Error('Audio unavailable');
      return decode(context, pcm);
    },
  };
}

/** Only a positive server response permits sending prose. Keep the sink alive until its final receipt. */
export async function speakServer(markdown: string, query: SynthesisQuery, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const sink = pcmSink(signal);
  let id: string | undefined;
  const call = (params: Record<string, string>, lifetime = signal) =>
    query(params, AbortSignal.any([lifetime, AbortSignal.timeout(PLUGIN_QUERY_BUDGET.timeoutMs)]));
  try {
    const opened = await call({ op: 'open', mode: 'reply' }) as Opened;
    if (opened.engine === 'device') return false;
    if (opened.engine !== 'server' || typeof opened.id !== 'string' || !opened.id) throw Error('No playback id');
    id = opened.id;
    await sink.ready();
    const legacy = opened.mode === 'reply' ? undefined : { planner: createPlanner(markdown), pace: pacing(opened) };
    let spoken = 0;
    for (;;) {
      const text = legacy ? legacy.planner.next(legacy.pace.next(sink.bufferedMs())) : spokenReply(markdown);
      if (!text) break;
      spoken += text.length;
      if (spoken > limit.maxSpokenChars) throw Error('Speech too long');
      if (!legacy) {
        for (let start = 0; start < text.length;) {
          signal.throwIfAborted();
          let end = Math.min(text.length, start + limit.maxReplyChars / 2);
          if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
          await call({ op: 'write', id, text: text.slice(start, end) });
          start = end;
        }
        signal.throwIfAborted();
        await call({ op: 'flush', id });
      }
      const maxBytes = Math.ceil(text.length / limit.maxSegmentChars) * limit.maxSegmentSeconds * limit.sampleRate * 2;
      const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(limit.workerTimeoutMs)]);
      let lifetime = deadline();
      let params: Record<string, string> = legacy ? { op: 'read', id, text } : { op: 'read', id };
      let bytes = 0, requestMs = 0, firstMs = 0;
      for (;;) {
        lifetime.throwIfAborted();
        const start = performance.now();
        const block = await call(params, lifetime) as { pcm: string; done: boolean };
        lifetime.throwIfAborted();
        if (typeof block.pcm !== 'string' || typeof block.done !== 'boolean') throw Error('Invalid speech block');
        requestMs += performance.now() - start;
        if (block.pcm) {
          if (!bytes) firstMs = requestMs;
          const buffer = sink.decode(block.pcm);
          bytes += buffer.length * 2;
          if (bytes > maxBytes) throw Error('Oversized segment');
          await sink.write(buffer);
          if (!legacy && !block.done) lifetime = deadline();
        }
        if (block.done) break;
        params = { op: 'read', id };
      }
      if (!bytes) throw Error('No speech audio');
      if (!legacy) break;
      legacy.pace.observe(text.length, firstMs, requestMs, bytes);
    }
    await sink.drain();
    return true;
  } finally {
    sink.close();
    if (id) void query({ op: 'stop', id }, AbortSignal.timeout(limit.readTimeoutMs)).catch(() => {});
  }
}
