import { afterEach, expect, it, vi } from 'vitest';
import { LocalVoiceUnavailable, speakLocal } from '../apps/web/src/app/session/localSpeech.js';

class Utterance {
  voice: SpeechSynthesisVoice | null = null;
  lang = '';
  onend: (() => void) | null = null;
  onerror: ((event: { error: SpeechSynthesisErrorCode }) => void) | null = null;

  constructor(readonly text: string) {}
}

function voice(lang: string, localService: boolean, isDefault = false): SpeechSynthesisVoice {
  return { lang, localService, default: isDefault, voiceURI: lang, name: lang };
}

function browser(initialVoices: SpeechSynthesisVoice[], languages = ['zh-TW', 'en-GB']) {
  const synthesis = new EventTarget();
  const getVoices = vi.fn(() => initialVoices);
  const speak = vi.fn<(utterance: Utterance) => void>();
  const cancel = vi.fn();
  const remove = vi.spyOn(synthesis, 'removeEventListener');
  vi.stubGlobal('window', {
    navigator: { languages, language: languages[0] },
    speechSynthesis: Object.assign(synthesis, { getVoices, speak, cancel }),
  });
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
  return {
    speak, cancel, remove,
    updateVoices(voices: SpeechSynthesisVoice[]) {
      getVoices.mockReturnValue(voices);
      synthesis.dispatchEvent(new Event('voiceschanged'));
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('waits for voices and chooses the matching local language and device locale', async () => {
  const synth = browser([]);
  const local = voice('zh-TW', true);
  const playback = speakLocal('用這段中文播報。', new AbortController().signal);
  expect(synth.speak).not.toHaveBeenCalled();
  synth.updateVoices([voice('zh-TW', false, true), voice('zh-CN', true), local]);
  await Promise.resolve();
  const utterance = synth.speak.mock.calls[0][0];
  expect(utterance.voice).toBe(local);
  expect(utterance.lang).toBe('zh-TW');
  expect(synth.remove).toHaveBeenCalledWith('voiceschanged', expect.any(Function));
  utterance.onend?.();
  await expect(playback).resolves.toBeUndefined();
});

it('prefers the chosen Mandarin voice only when local and leaves other languages alone', async () => {
  const remote = { ...voice('zh-CN', false), name: 'zh-CN-SMTl02' };
  const local = { ...voice('zho_CHN_l02', true), name: remote.name };
  const fallback = voice('zh-TW', true, true);
  const english = voice('en-GB', true);
  const synth = browser([remote, fallback, local, english]);
  for (const [text, expected] of [['构建通过。', local], ['Build passed.', english], ['构建通过。', fallback]] as const) {
    const done = speakLocal(text, new AbortController().signal, remote.name);
    const utterance = synth.speak.mock.lastCall![0];
    expect(utterance.voice).toBe(expected);
    utterance.onend?.();
    await done;
    synth.updateVoices([remote, fallback, english]);
  }
});

it('refuses to enqueue text when only a remote voice matches its language', async () => {
  const synth = browser([voice('en-GB', false, true), voice('zh-TW', true)]);
  await expect(speakLocal('Private reply.', new AbortController().signal)).rejects.toBeInstanceOf(LocalVoiceUnavailable);
  expect(synth.speak).not.toHaveBeenCalled();
});

it('releases the voice listener when discovery times out or is aborted', async () => {
  vi.useFakeTimers();
  const synth = browser([]);
  const missing = expect(speakLocal('Private reply.', new AbortController().signal)).rejects.toBeInstanceOf(LocalVoiceUnavailable);
  await vi.runAllTimersAsync();
  await missing;

  const controller = new AbortController();
  const pending = expect(speakLocal('Private reply.', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  synth.updateVoices([voice('en-GB', true)]);
  await pending;
  expect(synth.remove).toHaveBeenCalledTimes(2);
  expect(synth.speak).not.toHaveBeenCalled();
  expect(synth.cancel).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels immediately and isolates late events from the replacement utterance', async () => {
  const synth = browser([voice('en-GB', true)]);
  const controller = new AbortController();
  const previous = speakLocal('Original reply.', controller.signal);
  const first = synth.speak.mock.calls[0][0];
  const lateError = first.onerror;
  const interrupted = expect(previous).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  expect(synth.cancel).toHaveBeenCalledTimes(1);
  expect(first.onend).toBeNull();
  expect(first.onerror).toBeNull();

  const replacement = speakLocal('New reply.', new AbortController().signal);
  const second = synth.speak.mock.calls[1][0];
  lateError?.({ error: 'interrupted' });
  second.onend?.();
  await interrupted;
  await expect(replacement).resolves.toBeUndefined();
  expect(synth.cancel).toHaveBeenCalledTimes(1);
});
