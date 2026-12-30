import { SPEECH_OUTPUT_BUDGET as limits } from '@riffet/contracts';
import type { PluginManifest, SpeechProvider, SpeechProviderService, SpeechSynthesisSession } from '@riffet/plugin-api';
import type { ChildToHost, HostToChild } from '../../../../packages/plugin-api/src/runtime/protocol.js';

export const speechId = 'riffet.speech-output';
export const requiresSpeech = (manifest: PluginManifest) => manifest.requires?.some(item => item.id === speechId);
type Call = <M extends keyof HostToChild>(method: M, params: HostToChild[M]['params'], timeoutMs: number, signal?: AbortSignal) => Promise<HostToChild[M]['result']>;

// One bridge per process activation. The registry binds the owner, the catalog validates
// provider and voice IDs, and only this proxy can declare the text's processing location.
export function speechBridge(service: SpeechProviderService, call: Call, lifetime: AbortSignal) {
  const registered = new Map<number, () => void>();
  let serial = 0;
  function session(key: number, voice: string, signal: AbortSignal): SpeechSynthesisSession {
    const handle = ++serial;
    let release!: () => void;
    const input = new Promise<void>(resolve => { release = resolve; });
    let text = '';
    let flushed = false;
    let reading = false;
    let finished = false;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      release();
      signal.removeEventListener('abort', close);
      if (reading && !finished) void call('speech.cancel', { handle }, limits.readTimeoutMs).catch(() => {});
    }
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true });
    async function* audio() {
      await input;
      let bytes = 0;
      try {
        while (!closed) {
          const start = reading ? undefined : { key, voice, text };
          reading = true;
          const chunk = await call('speech.read', { handle, start }, limits.workerTimeoutMs);
          signal.throwIfAborted();
          if (chunk === null) { finished = true; reading = false; return; }
          if (typeof chunk !== 'string' || chunk.length > Math.ceil(limits.maxChunkBytes / 3) * 4) throw Error('Invalid speech block');
          const pcm = Buffer.from(chunk, 'base64');
          bytes += pcm.length;
          if (!pcm.length || pcm.length % 2 || pcm.length > limits.maxChunkBytes || pcm.toString('base64') !== chunk
              || bytes > limits.sampleRate * 2 * limits.maxSegmentSeconds) throw Error('Invalid speech audio');
          yield pcm;
        }
      } finally { close(); }
    }
    return {
      write(part) {
        if (closed || flushed || text.length + part.length > limits.maxSegmentChars) throw Error('Invalid speech input');
        text += part;
      },
      flush() {
        if (closed || flushed || !text.trim()) throw Error('Invalid speech segment');
        flushed = true;
        release();
      },
      audio: audio(), close, cancel: close,
    };
  }

  async function serve(method: string, params: unknown) {
    lifetime.throwIfAborted();
    const descriptor = params as ChildToHost['speech.register']['params'];
    if (!Number.isSafeInteger(descriptor?.key)) throw Error('Invalid speech provider handle');
    const { key } = descriptor;
    if (method === 'speech.remove') {
      registered.get(key)?.();
      registered.delete(key);
      return null;
    }
    const { id, title, voices, capabilities: caps } = descriptor;
    if (method !== 'speech.register' || registered.has(key) || registered.size >= limits.maxProviders ||
        caps?.processing !== 'external' || caps.input !== 'segment' || 'runtime' in descriptor ||
        !Number.isSafeInteger(caps.maxSegmentChars) || typeof descriptor.warm !== 'boolean' ||
        typeof id !== 'string' || typeof title !== 'string' || !Array.isArray(voices) || voices.length > limits.maxVoices ||
        !voices.every(v => typeof v?.id === 'string' && typeof v.title === 'string' && Array.isArray(v.languages) && v.languages.length <= limits.maxVoices)) {
      throw Error('Invalid isolated speech provider');
    }
    const provider: SpeechProvider = {
      id, title, voices: voices.map(({ id, title, languages }) => ({ id, title, languages })),
      capabilities: { input: 'segment', processing: 'external', output: caps.output, cancellation: caps.cancellation,
        concurrency: caps.concurrency, maxSegmentChars: caps.maxSegmentChars },
      ready: async () => (await call('speech.ready', { key }, limits.readTimeoutMs)) === true,
      warm: descriptor.warm ? async signal => { await call('speech.warm', { key }, limits.workerTimeoutMs, signal); } : undefined,
      createSession: ({ voice, signal }) => session(key, voice, signal),
    };
    // Reserve the handle before the asynchronous readiness check. A removal racing it
    // must not leave a registration after the promise settles.
    const pending = () => {};
    registered.set(key, pending);
    try {
      const remove = await service.register(provider);
      if (registered.get(key) !== pending) remove();
      else registered.set(key, remove);
    } finally {
      if (registered.get(key) === pending) registered.delete(key);
    }
    return null;
  }
  return { serve, options: { version: service.version, maxChunkBytes: limits.maxChunkBytes } };
}
