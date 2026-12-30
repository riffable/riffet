import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPEECH_OUTPUT_BUDGET as limit } from '@contracts';
import type { SpeechCapabilities, SpeechProvider, SpeechProviderService, SpeechSynthesisSession } from '@riffet/plugin-api';
import { afterEach, expect, it, vi } from 'vitest';
import type { Registered } from './catalog.js';
import { Timings, type Target } from './engine.js';
import { Playbacks } from './playback.js';
import { providers } from './providers.js';
import { localSource, type Source } from './synthesis.js';

const VOICE = 'example.reader/test/sample';
const capabilities: SpeechCapabilities = {
  input: 'segment',
  output: 'stream',
  cancellation: 'cooperative',
  maxSegmentChars: 60,
  concurrency: 1,
  processing: 'local',
};
const target: Target = { voice: VOICE, title: 'Sample', processing: 'local' };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function sessionWith(chunks: Uint8Array[]): SpeechSynthesisSession {
  return {
    audio: (async function* () {
      for (const chunk of chunks) yield chunk;
    })(),
    write: vi.fn(),
    flush: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn(async () => {}),
  };
}

function controlledCloseSession(closing: ReturnType<typeof deferred<void>>, closeGate: Promise<void>) {
  let releaseAudio!: () => void;
  const audioGate = new Promise<void>(resolve => { releaseAudio = resolve; });
  let first = true;
  const audio: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (first) {
            first = false;
            return { done: false, value: Uint8Array.of(1) };
          }
          await audioGate;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return {
    audio,
    write: vi.fn(),
    flush: vi.fn(),
    cancel: vi.fn(() => releaseAudio()),
    close: vi.fn(() => {
      closing.resolve();
      return closeGate;
    }),
  };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

type DirectResult = { engine: 'device' } | {
  engine: 'server';
  reply: boolean;
  capabilities: SpeechCapabilities;
  stream(text: string | AsyncIterable<string>, signal: AbortSignal): AsyncIterable<Uint8Array>;
  close(): void;
};

async function setupDirect(createSession: SpeechProvider['createSession']) {
  const root = await mkdtemp(join(tmpdir(), 'speech-hardening-'));
  const controller = new AbortController();
  const disposers: (() => void | Promise<void>)[] = [];
  cleanups.push(async () => {
    controller.abort();
    for (const dispose of disposers.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  });

  const plugin = await providers(root, {
    signal: controller.signal,
    generation: 1,
    onDispose(fn) { disposers.push(fn); },
  });
  const service = plugin.services!.providers.forConsumer!('example.reader', controller.signal) as SpeechProviderService;
  await service.register({
    id: 'test',
    title: 'Test',
    voices: [{ id: 'sample', title: 'Sample', languages: ['zh'] }],
    capabilities,
    ready: async () => true,
    createSession,
  });
  const direct = plugin.services!.direct as unknown as {
    openStream(options: { voice?: string; reply?: boolean; signal: AbortSignal }): Promise<DirectResult>;
  };
  return direct;
}

it('holds the provider concurrency slot until asynchronous session.close settles', async () => {
  const closeGate = deferred<void>();
  const closing = deferred<void>();
  const first = controlledCloseSession(closing, closeGate.promise);
  const second = sessionWith([Uint8Array.of(2)]);
  const createSession = vi.fn()
    .mockImplementationOnce(() => first)
    .mockImplementationOnce(() => second);
  const entry = {
    busy: 0,
    preheat: Promise.resolve(),
    capabilities,
    provider: { createSession },
  } as unknown as Registered;
  const source = localSource(entry, target, false);
  const controller = new AbortController();
  const iterator = source.stream('first', controller.signal)[Symbol.asyncIterator]();

  const firstChunk = await iterator.next();
  expect(firstChunk).toMatchObject({ done: false, value: Uint8Array.of(1) });
  const pending = iterator.next();
  controller.abort();
  await closing.promise;

  await expect(source.stream('busy', new AbortController().signal)[Symbol.asyncIterator]().next())
    .rejects.toThrow('Speech provider busy');

  closeGate.resolve();
  await expect(pending).rejects.toThrow();
  await expect(collect(source.stream('second', new AbortController().signal)))
    .resolves.toEqual([Uint8Array.of(2)]);
  expect(createSession).toHaveBeenCalledTimes(2);
  expect(entry.busy).toBe(0);
});

it('caps one linked peer at half the playback slots and leaves room for local callers', async () => {
  const playbacks = new Playbacks();
  cleanups.push(() => playbacks.revoke(true));
  const timings = new Timings();
  const source: Source = {
    reply: false,
    capabilities,
    stream: async function* () {},
  };
  const open = (linkedServerId?: string) => playbacks.open({
    linkedServerId,
    params: { op: 'open' },
    signal: new AbortController().signal,
  }, () => true, timings, async () => source);

  const peerCap = Math.floor(limit.maxStreams / 2);
  for (let index = 0; index < peerCap; index++) {
    expect((await open('peer-a')).id).toEqual(expect.any(String));
  }
  await expect(open('peer-a')).rejects.toThrow('Speech unavailable');

  const local = await open();
  expect(local.id).toEqual(expect.any(String));
});

it('returns device audio without a selected voice and streams explicit-voice PCM unchanged', async () => {
  const chunks = [Uint8Array.of(0, 1), Uint8Array.of(2, 3)];
  const createSession = vi.fn(() => sessionWith(chunks));
  const direct = await setupDirect(createSession);

  await expect(direct.openStream({ signal: new AbortController().signal })).resolves.toEqual({ engine: 'device' });
  expect(createSession).not.toHaveBeenCalled();

  const signal = new AbortController().signal;
  const opened = await direct.openStream({ voice: VOICE, signal });
  expect(opened).toMatchObject({ engine: 'server', reply: false });
  if (opened.engine === 'device') throw new Error('Expected a server stream');

  await expect(collect(opened.stream('hello', signal))).resolves.toEqual(chunks);
  expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ voice: 'sample' }));
});

it('respects direct-stream abortion before open and while audio is active', async () => {
  const closeGate = deferred<void>();
  const closing = deferred<void>();
  const session = controlledCloseSession(closing, closeGate.promise);
  const createSession = vi.fn(() => session);
  const direct = await setupDirect(createSession);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await expect(direct.openStream({ voice: VOICE, signal: alreadyAborted.signal }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(createSession).not.toHaveBeenCalled();

  const controller = new AbortController();
  const opened = await direct.openStream({ voice: VOICE, signal: controller.signal });
  if (opened.engine === 'device') throw new Error('Expected a server stream');
  const iterator = opened.stream('hello', controller.signal)[Symbol.asyncIterator]();
  expect(await iterator.next()).toMatchObject({ done: false });

  const pending = iterator.next();
  controller.abort();
  await closing.promise;
  closeGate.resolve();
  await expect(pending).rejects.toThrow();
  expect(createSession).toHaveBeenCalledTimes(1);
});
