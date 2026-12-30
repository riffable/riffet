import { SPEECH_OUTPUT_BUDGET as budget } from '@riffet/contracts';
import { SpeechMeter } from './speech-meter.js';
import type { SpeechProvider } from './speech.js';

/**
 * Run one real, explicitly supplied sample against a ready provider. This may use a paid service.
 * The caller owns the provider and chooses whether to warm it. No audio is saved or played.
 */
export async function checkSpeechProvider(provider: SpeechProvider, sample: {
  voice: string; text: string; signal?: AbortSignal;
}) {
  if (!provider.voices.some(v => v.id === sample.voice)) throw Error('Unknown speech voice');
  const max = provider.capabilities.maxSegmentChars;
  if (!Number.isSafeInteger(max) || max < 2 || !sample.text.trim() || sample.text.length > Math.min(max, budget.maxSegmentChars)) {
    throw Error('Invalid speech sample length');
  }
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(budget.workerTimeoutMs);
  const signal = AbortSignal.any(sample.signal ? [deadline, controller.signal, sample.signal] : [deadline, controller.signal]);
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  async function run() {
    if (!await provider.ready()) throw Error('Speech provider is not ready');
    signal.throwIfAborted();
    const meter = new SpeechMeter();
    let last = performance.now();
    const session = await provider.createSession({ voice: sample.voice, signal });
    try {
      signal.throwIfAborted();
      const input = (async () => {
        await session.write(sample.text);
        signal.throwIfAborted();
        await session.flush();
      })();
      const output = (async () => {
        for await (const block of session.audio) {
          signal.throwIfAborted();
          const now = performance.now();
          meter.push(block, now - last);
          last = now;
        }
      })();
      await Promise.race([Promise.all([input, output]), stopped]);
      return meter.finish(performance.now() - last);
    } catch (e) {
      controller.abort(e);
      await session.cancel();
      throw e;
    } finally { await session.close(); }
  }
  try { return await Promise.race([run(), stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}
