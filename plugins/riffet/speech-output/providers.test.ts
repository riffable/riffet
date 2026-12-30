import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { LinkInfo, PluginLinksHost, SpeechProviderService } from '@riffet/plugin-api';
import { SPEECH_OUTPUT_BUDGET } from '@contracts';
import { pairing } from './engine.js';
import { providers } from './providers.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'speech-plugin-'));
  const controller = new AbortController();
  const disposers: (() => void | Promise<void>)[] = [];
  let changed!: () => void;
  const link = { serverId: 'peer', createdAt: 'first', state: 'online', inbound: true } as LinkInfo;
  const links = { list: () => [link], onChange: (fn: () => void) => { changed = fn; return () => {}; } } as unknown as PluginLinksHost;
  const signals: AbortSignal[] = [];
  const engine = {
    async *synthesize(signal: AbortSignal) {
      signals.push(signal);
      yield Uint8Array.of(0, 1);
      yield Uint8Array.of(0, 2);
    },
  };
  const plugin = await providers(root, {
    signal: controller.signal, generation: 1, onDispose(fn) { disposers.push(fn); },
  }, links);
  const service = plugin.services!.providers.forConsumer!('example.reader', controller.signal) as SpeechProviderService;
  await service.register({
    id: 'test', title: 'Test', voices: [{ id: 'sample', title: 'Sample', languages: ['zh'] }],
    capabilities: { input: 'segment', output: 'stream', maxSegmentChars: 60, processing: 'local', concurrency: 1, cancellation: 'cooperative' },
    ready: async () => true,
    createSession: ({ signal }) => ({
      audio: engine.synthesize(signal), write() {}, flush() {}, cancel() {}, close() {},
    }),
  });
  const action = async (name: string, item: string, admin = true) =>
    plugin.page!.run!({ locale: 'en', canManageServer: admin }, name, item);
  const query = async (params: Record<string, string>, linkedServerId?: string) =>
    await plugin.queries!['riffet.speech-output/synthesize'].run({ params, linkedServerId, signal: new AbortController().signal }) as
      { id: string; engine: string; pcm: string; done: boolean };
  return { action, query, link, signals, engine, changed, plugin, controller, async close() {
    controller.abort();
    for (const dispose of disposers.reverse()) await dispose();
    await rm(root, { recursive: true, force: true });
  } };
}

it('requires admin to share, binds playback to the requesting peer and revokes it across re-pairing', async () => {
  const { action, query, link, signals, changed, close } = await setup();
  try {
    const open = { op: 'open', voice: 'example.reader/test/sample' };
    expect(await query(open)).toEqual({ engine: 'device' });
    await expect(action('allow', pairing(link), false)).rejects.toThrow();
    await expect(query(open, 'peer')).rejects.toThrow();
    await action('allow', pairing(link));
    const { id } = await query(open, 'peer');
    await expect(query({ op: 'read', id, text: 'private' })).rejects.toThrow();
    expect(signals).toHaveLength(0);
    expect(await query({ op: 'read', id, text: 'first' }, 'peer')).toMatchObject({ pcm: 'AAE=' });
    await query({ op: 'stop', id });
    expect(signals[0].aborted).toBe(false);
    await action('revoke', pairing(link));
    expect(signals[0].aborted).toBe(true);
    await expect(query({ op: 'read', id }, 'peer')).rejects.toThrow();
    await action('allow', pairing(link));
    link.createdAt = 'second';
    changed();
    await expect(query(open, 'peer')).rejects.toThrow();
  } finally { await close(); }
});

it('keeps one pending read across query boundaries and discards late audio after stop', async () => {
  const { action, query, engine, close } = await setup();
  try {
    await action('select', '|example.reader/test/sample|local');
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const generate = vi.fn(async function* () { await delayed; yield Uint8Array.of(0, 1); });
    engine.synthesize = generate;
    vi.useFakeTimers();
    const { id } = await query({ op: 'open' });
    const start = query({ op: 'read', id, text: 'first' });
    await vi.advanceTimersByTimeAsync(SPEECH_OUTPUT_BUDGET.readTimeoutMs);
    expect(await start).toEqual({ pcm: '', done: false });
    const pending = query({ op: 'read', id });
    await expect(query({ op: 'read', id })).rejects.toThrow();
    await query({ op: 'stop', id });
    release();
    await expect(pending).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(1);
    await expect(query({ op: 'read', id })).rejects.toThrow();
  } finally { vi.useRealTimers(); await close(); }
});

it('streams across a linked catalog before flush and never re-shares an external service', async () => {
  const { PassThrough } = await import('node:stream');
  const { query: remote, action: manage, link, close, plugin, controller } = await setup();
  const root = await mkdtemp(join(tmpdir(), 'speech-entry-'));
  const stops: (() => void | Promise<void>)[] = [];
  const signal = controller.signal;
  const peer = { ...link, serverId: 'model', outbound: true, inbound: false };
  const links = {
    list: () => [peer], onChange: () => () => {},
    requestJson: (_peer: string, _method: string, _path: string, body: { params: Record<string, string> }) => remote(body.params, 'peer'),
  } as unknown as PluginLinksHost;
  const entry = await providers(root, { signal, generation: 1, onDispose: fn => { stops.push(fn); } }, links);
  const service = plugin.services!.providers.forConsumer!('example.voice', signal) as SpeechProviderService;
  const register = async (processing: 'external' | 'local') => service.register({
    id: processing, title: processing, voices: [{ id: 'one', title: 'Reader', languages: ['zh'] }],
    capabilities: { input: 'incremental', output: 'stream', cancellation: 'cooperative', concurrency: 1, maxSegmentChars: 60, processing },
    ready: async () => true,
    createSession() {
      const audio = new PassThrough({ objectMode: true });
      return { audio, write: part => { audio.write(Buffer.from(part, 'utf16le')); },
        flush() { audio.end(); }, cancel() { audio.destroy(); }, close() { audio.destroy(); } };
    },
  });
  try {
    await register('external');
    await register('local');
    await manage('allow', pairing(link));
    const list = await remote({ op: 'list' }, 'peer');
    expect(list).not.toContainEqual(expect.objectContaining({ id: 'example.voice/external/one' }));
    await expect(remote({ op: 'open', voice: 'example.voice/external/one' }, 'peer')).rejects.toThrow();
    await entry.page!.run!({ locale: 'en', canManageServer: true }, 'select', pairing(peer) + '|example.voice/local/one|local');
    const call = async (op: string, id?: string, text?: string) => await entry.queries!['riffet.speech-output/synthesize']
      .run({ params: { op, id, text }, signal }) as { id: string; pcm: string; done: boolean };
    const { id } = await call('open');
    await call('write', id, '先');
    expect((await call('read', id)).pcm).toEqual(Buffer.from('先', 'utf16le').toString('base64'));
    const next = call('read', id);
    await call('write', id, '后');
    await call('flush', id);
    expect((await next).pcm).toEqual(Buffer.from('后', 'utf16le').toString('base64'));
    expect((await call('read', id)).done).toBe(true);
    await call('stop', id);
  } finally {
    await close();
    for (const stop of stops) await stop();
    await rm(root, { recursive: true, force: true });
  }
});

it('negotiates a single reply session across a link and cancels it when sharing is revoked', async () => {
  const { PassThrough } = await import('node:stream');
  const { action, link, query, close, plugin, controller } = await setup();
  const { peerSource } = await import('./synthesis.js');
  const signal = controller.signal;
  const links = {
    requestJson: (_peer: string, _method: string, _path: string, body: { params: Record<string, string> }) => query(body.params, 'peer'),
  } as unknown as PluginLinksHost;
  const service = plugin.services!.providers.forConsumer!('example.voice', signal) as SpeechProviderService;
  const flush = vi.fn(), cancel = vi.fn(), release = vi.fn();
  const createReplySession = vi.fn(() => {
    const audio = new PassThrough({ objectMode: true });
    return {
      write(text: string) { audio.write(Buffer.from(text, 'utf16le')); },
      flush() { flush(); audio.end(); },
      audio, cancel() { cancel(); audio.destroy(); }, close() { release(); audio.destroy(); },
    };
  });
  const target = { voice: 'example.voice/full/reader', title: 'Reader', processing: 'local' as const };
  try {
    await action('allow', pairing(link));
    const legacy = await query({ op: 'open', mode: 'reply', voice: 'example.reader/test/sample' }, 'peer');
    expect(legacy).not.toHaveProperty('mode');
    await query({ op: 'stop', id: legacy.id }, 'peer');
    await service.register({
      id: 'full', title: 'Reader', voices: [{ id: 'reader', title: 'Reader', languages: [] }],
      capabilities: { processing: 'local', input: 'segment', output: 'stream', concurrency: 1, maxSegmentChars: 30, cancellation: 'cooperative' },
      ready: async () => true, createSession() { throw Error('unexpected segment'); }, createReplySession,
    });
    const older = await peerSource(links, 'model', target, signal, false);
    expect(older.reply).toBe(false);
    older.close?.();
    const source = await peerSource(links, 'model', target, signal, true);
    expect(source.reply).toBe(true);
    const text = '一句接一句。'.repeat(40);
    const pieces = async function* () { yield text.slice(0, 5); yield text.slice(5); };
    const audio: Uint8Array[] = [];
    for await (const chunk of source.stream(pieces(), signal)) audio.push(chunk);
    expect(Buffer.concat(audio).toString('utf16le')).toBe(text);
    expect(createReplySession).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    source.close?.();
    const { id } = await query({ op: 'open', voice: target.voice, mode: 'reply' }, 'peer');
    await query({ op: 'write', id, text }, 'peer');
    expect((await query({ op: 'read', id }, 'peer')).pcm).toBeTruthy();
    await action('revoke', pairing(link));
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(query({ op: 'read', id }, 'peer')).rejects.toThrow();
  } finally { await close(); }
});
