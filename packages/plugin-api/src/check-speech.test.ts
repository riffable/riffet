import { expect, it, vi } from 'vitest';
import { checkSpeechProvider } from './check-speech.js';
import { SpeechMeter } from './speech-meter.js';
import type { SpeechProvider, SpeechSynthesisSession } from './speech.js';

const sample = { voice: 'test', text: 'Hello.' };
function provider(audio: AsyncIterable<Uint8Array>) {
  const session: SpeechSynthesisSession = { audio, write() {}, flush() {}, cancel: vi.fn(), close: vi.fn() };
  const engine: SpeechProvider = {
    id: 'test', title: 'Test', voices: [{ id: 'test', title: 'Test', languages: [] }],
    capabilities: { input: 'segment', output: 'stream', cancellation: 'cooperative', maxSegmentChars: 60, concurrency: 1, processing: 'external' },
    ready: async () => true, createSession: () => session,
  };
  return { engine, session };
}

it('measures an underrun even if the whole segment is faster than real time', () => {
  const meter = new SpeechMeter();
  meter.push(new Uint8Array(4800), 50);
  meter.push(new Uint8Array(19200), 140);
  expect(meter.finish(10)).toMatchObject({ firstAudioMs: 50, rtf: 0.4, bufferMs: 40, chunks: 2 });
});

it('rejects malformed audio and cancels the provider before releasing the session', async () => {
  const { engine, session } = provider((async function* () { yield Uint8Array.of(1); })());
  await expect(checkSpeechProvider(engine, sample)).rejects.toThrow('PCM');
  expect(session.cancel).toHaveBeenCalledOnce();
  expect(session.close).toHaveBeenCalledOnce();
});

it('stops a pending read even when the engine only observes explicit cancellation', async () => {
  const controller = new AbortController();
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const { engine, session } = provider((async function* () { controller.abort(); await done; })());
  session.cancel = vi.fn(release);
  await expect(checkSpeechProvider(engine, { ...sample, signal: controller.signal })).rejects.toThrow();
  expect(session.cancel).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(session.close).toHaveBeenCalledOnce());
});
