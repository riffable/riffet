import { PLUGIN_QUERY_BUDGET, PLUGIN_QUERY_ROUTE, SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import type { PluginLinksHost, SpeechCapabilities, SpeechSynthesisSession } from '@riffet/plugin-api';
import type { Registered } from './catalog.js';
import { validCapabilities, type Target } from './engine.js';

const route = PLUGIN_QUERY_ROUTE('riffet.speech-output', 'synthesize');

export function forward<T>(links: PluginLinksHost, peer: string, params: Record<string, unknown>, signal?: AbortSignal) {
  return links.requestJson<T>(peer, 'POST', route, { params }, { signal, timeoutMs: PLUGIN_QUERY_BUDGET.timeoutMs });
}

export interface Source {
  reply: boolean;
  capabilities: SpeechCapabilities;
  stream(text: string | AsyncIterable<string>, signal: AbortSignal): AsyncIterable<Uint8Array>;
  close?(): void;
}

// Reading and writing run independently. An input error must wake an audio iterator waiting for flush.
async function* synthesize(session: SpeechSynthesisSession, text: string | AsyncIterable<string>, signal: AbortSignal) {
  let complete = false;
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void Promise.resolve().then(() => session.cancel()).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const input = (async () => {
      if (typeof text === 'string') await session.write(text);
      else for await (const part of text) {
        signal.throwIfAborted();
        await session.write(part);
      }
      signal.throwIfAborted();
      await session.flush();
    })();
    void input.catch(cancel);
    for await (const bytes of session.audio) {
      signal.throwIfAborted();
      if (cancelled) throw Error('Speech input failed');
      yield bytes;
    }
    await input;
    signal.throwIfAborted();
    complete = true;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    await session.close();
  }
}

export function localSource(entry: Registered, target: Target, requestReply: boolean): Source {
  const { provider } = entry;
  const reply = requestReply && typeof provider.createReplySession === 'function';
  const create = reply ? provider.createReplySession! : provider.createSession;
  let warmed = false;
  return {
    reply, capabilities: entry.capabilities,
    async *stream(text, signal) {
      if (entry.busy >= entry.capabilities.concurrency) throw Error('Speech provider busy');
      entry.busy++;
      try {
        if (!warmed) {
          await entry.preheat;
          signal.throwIfAborted();
          await provider.warm?.(signal);
          warmed = true;
        }
        signal.throwIfAborted();
        const voice = target.voice.slice(target.voice.lastIndexOf('/') + 1);
        const session = await create.call(provider, { voice, signal });
        yield* synthesize(session, text, signal);
      } finally {
        // Release the concurrency slot only after session.cancel() and session.close() settle.
        entry.busy--;
      }
    },
  };
}

// A peer receives its own opaque playback id. Never forward arbitrary client parameters.
export async function peerSource(links: PluginLinksHost, server: string, target: Target, signal: AbortSignal, requestReply: boolean): Promise<Source> {
  const result = await forward<{ engine: string; id: string; mode?: string; capabilities: SpeechCapabilities }>(
    links, server, { op: 'open', voice: target.voice, ...(requestReply && { mode: 'reply' }) }, signal);
  if (result?.engine !== 'server' || typeof result.id !== 'string' || !result.id || result.id.length > 64
    || !validCapabilities(result.capabilities) || result.capabilities.processing !== 'local') throw Error('Speech unavailable');
  const id = result.id;
  return {
    reply: requestReply && result.mode === 'reply', capabilities: result.capabilities,
    async *stream(text, signal) {
      const controller = new AbortController();
      const lifetime = AbortSignal.any([signal, controller.signal]);
      const send = (op: string, value?: string) => forward<{ pcm: string; done: boolean }>(
        links, server, { op, id, text: value }, lifetime);
      let next = typeof text === 'string' ? text : undefined;
      // Only the first write must finish before reading. Waiting for flush here would
      // deadlock a caller that wants to hear a prefix before supplying the next word.
      let pumping: Promise<void> | undefined;
      try {
        if (typeof text !== 'string') {
          const input = text[Symbol.asyncIterator]();
          const first = await input.next();
          if (first.done) throw Error('Missing speech input');
          await send('write', first.value);
          pumping = (async () => {
            for (let item = await input.next(); !item.done; item = await input.next()) await send('write', item.value);
            await send('flush');
          })();
          void pumping.catch(error => controller.abort(error));
        } else if (requestReply && result.mode === 'reply') {
          next = undefined;
          const step = Math.max(1, Math.floor(limit.maxReplyChars / 2));
          const chunks: string[] = [];
          for (let i = 0; i < text.length; i += step) chunks.push(text.slice(i, i + step));
          if (!chunks.length) throw Error('Missing speech input');
          await send('write', chunks[0]);
          pumping = (async () => {
            for (let i = 1; i < chunks.length; i++) await send('write', chunks[i]);
            await send('flush');
          })();
          void pumping.catch(error => controller.abort(error));
        }
        for (;;) {
          const block = await send('read', next);
          lifetime.throwIfAborted();
          if (typeof block?.pcm !== 'string' || block.pcm.length > Math.ceil(limit.maxChunkBytes / 3) * 4
            || typeof block.done !== 'boolean') throw Error('Invalid audio');
          if (block.pcm) yield Buffer.from(block.pcm, 'base64');
          if (block.done) break;
          next = undefined;
        }
        await pumping;
      } finally { controller.abort(); }
    },
    close() { void forward(links, server, { op: 'stop', id }).catch(() => {}); },
  };
}
