import { SPEECH_OUTPUT_BUDGET } from '@contracts';

export class LocalVoiceUnavailable extends Error {
  constructor() {
    super('No matching local speech synthesis voice');
    this.name = 'LocalVoiceUnavailable';
  }
}

function waitForVoices(synthesis: SpeechSynthesis, signal: AbortSignal): Promise<SpeechSynthesisVoice[]> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(deadline);
      synthesis.removeEventListener('voiceschanged', onVoices);
      signal.removeEventListener('abort', onAbort);
    }

    function onVoices() {
      const voices = synthesis.getVoices();
      if (voices.length === 0) return;
      cleanup();
      resolve(voices);
    }

    function onAbort() {
      cleanup();
      reject(signal.reason);
    }

    // The API returns an empty list both while voices load and when none exist.
    const deadline = setTimeout(() => {
      cleanup();
      resolve([]);
    }, SPEECH_OUTPUT_BUDGET.voiceDiscoveryMs);
    synthesis.addEventListener('voiceschanged', onVoices);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function languageOf(locale: string): string {
  const code = locale.toLowerCase().split(/[-_]/, 1)[0];
  return code === 'zho' ? 'zh' : code === 'eng' ? 'en' : code;
}

function selectVoice(voices: SpeechSynthesisVoice[], text: string, preferredName?: string): SpeechSynthesisVoice | undefined {
  const { languages, language } = window.navigator;
  const locales = [...languages, language].map(locale => locale.toLowerCase());
  const wantedLanguage = /\p{Script=Han}/u.test(text) ? 'zh'
    : /\p{Script=Latin}/u.test(text) ? 'en' : languageOf(locales[0]);
  const matching = voices.filter(voice => voice.localService === true && languageOf(voice.lang) === wantedLanguage);
  if (preferredName) {
    const preferred = matching.find(voice => voice.name === preferredName || voice.voiceURI === preferredName);
    if (preferred) return preferred;
  }
  for (const locale of locales) {
    const exact = matching.find(voice => voice.lang.toLowerCase() === locale);
    if (exact) return exact;
  }
  return matching.find(voice => voice.default) ?? matching[0];
}

/** The caller owns the playback queue and aborts the active utterance before starting another. */
export async function speakLocal(text: string, signal: AbortSignal, preferredName?: string): Promise<void> {
  signal.throwIfAborted();
  const synthesis = globalThis.window?.speechSynthesis;
  if (!synthesis || typeof SpeechSynthesisUtterance !== 'function') throw new LocalVoiceUnavailable();

  let voices = synthesis.getVoices();
  if (voices.length === 0) voices = await waitForVoices(synthesis, signal);
  signal.throwIfAborted();
  const voice = selectVoice(voices, text, preferredName);
  if (!voice) throw new LocalVoiceUnavailable();

  // Pass plain text even on engines that accept SSML with external audio references.
  // i18n-ignore: full-width less-than keeps text out of the platform's SSML parser.
  const utterance = new SpeechSynthesisUtterance(text.replaceAll('<', '＜'));
  utterance.voice = voice;
  utterance.lang = voice.lang;
  return new Promise((resolve, reject) => {
    function cleanup() {
      utterance.onend = null;
      utterance.onerror = null;
      signal.removeEventListener('abort', onAbort);
    }

    function onAbort() {
      cleanup();
      reject(signal.reason);
      synthesis.cancel();
    }

    utterance.onend = () => {
      cleanup();
      resolve();
    };
    utterance.onerror = ({ error }) => {
      cleanup();
      if (error === 'voice-unavailable' || error === 'language-unavailable' || error === 'synthesis-unavailable') {
        reject(new LocalVoiceUnavailable());
      } else {
        reject(new Error(error));
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      synthesis.speak(utterance);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
