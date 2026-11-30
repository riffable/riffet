// Minimal SpeechRecognizer reference implementation (docs/VOICE.md §3, docs/PLUGINS.md).
//
// Speech recognizers run in-process (development link or `--trusted` install). Each dictation
// session receives 16 kHz mono PCM16 frames through `append(pcm)`, optionally reports live
// segments through `onPartial`, and resolves the final transcript from `finish()`.

const SAMPLE_RATE_HZ = 16_000;

export default {
  activate() {
    return {
      speechRecognizer: {
        status() {
          return { ready: true, streaming: true };
        },
        open({ language, signal, onPartial }) {
          let samples = 0;
          const summary = () => {
            const seconds = (samples / SAMPLE_RATE_HZ).toFixed(1);
            const tag = language ? ` (${language})` : '';
            return samples > 0 ? `[mock dictation${tag}: ${seconds}s audio]` : '';
          };
          return {
            append(pcm) {
              if (signal.aborted) return;
              samples += pcm.length;
              const text = summary();
              if (text) onPartial([{ text, final: false }]);
            },
            async finish() {
              return signal.aborted ? '' : summary();
            },
          };
        },
      },
    };
  },
};
