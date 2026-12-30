import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../riffet-plugin.json', import.meta.url), 'utf8'));
const maxSegmentChars = 120;

function testTone() {
  const sampleRate = 24_000;
  const sampleCount = 1_440; // 60 ms
  const audio = new Uint8Array(sampleCount * 2);
  const samples = new DataView(audio.buffer);
  for (let i = 0; i < sampleCount; i++) {
    const envelope = Math.sin(Math.PI * i / (sampleCount - 1)) ** 2;
    samples.setInt16(i * 2, 1900 * envelope * Math.sin(2 * Math.PI * 800 * i / sampleRate), true);
  }
  return audio;
}

/** @type {import('@riffet/plugin-api').Plugin} */
export default {
  manifest,
  async activate(host, scope) {
    /** @type {import('@riffet/plugin-api').SpeechProviderService | undefined} */
    const providers = host.services?.get('riffet.speech-output', 'providers', '^1');
    if (!providers) return {};

    const unregister = await providers.register({
      id: 'test',
      title: 'Speech example',
      voices: [{ id: 'tone', title: 'Test tone', languages: [] }],
      capabilities: {
        input: 'segment',
        output: 'batch',
        cancellation: 'cooperative',
        maxSegmentChars,
        concurrency: 1,
        processing: 'external',
      },
      async ready() { return !scope.signal.aborted; },
      createSession({ voice, signal }) {
        if (voice !== 'tone') throw new Error('Unknown speech voice');
        const controller = new AbortController();
        const lifetime = AbortSignal.any([signal, scope.signal, controller.signal]);
        lifetime.throwIfAborted();
        const flushed = Promise.withResolvers();
        const stop = () => controller.abort();
        lifetime.addEventListener('abort', () => flushed.resolve(undefined), { once: true });
        let length = 0;
        let hasText = false;
        let sealed = false;
        return {
          write(text) {
            lifetime.throwIfAborted();
            if (sealed || length + text.length > maxSegmentChars) throw new Error('Invalid speech segment');
            length += text.length;
            hasText ||= Boolean(text.trim());
          },
          flush() {
            lifetime.throwIfAborted();
            if (!hasText) throw new Error('Missing speech text');
            sealed = true;
            flushed.resolve(undefined);
          },
          audio: (async function* () {
            await flushed.promise;
            lifetime.throwIfAborted();
            yield testTone();
          })(),
          cancel: stop,
          close: stop,
        };
      },
    });
    scope.onDispose(unregister);
    return {};
  },
};
