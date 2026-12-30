import { SPEECH_OUTPUT_BUDGET } from '@contracts';
import { nextSentence, speechText } from '../../../../../packages/voice/src/sentences';
import { speakServer, type SynthesisQuery } from './serverSpeech';
import { speakLocal } from './localSpeech';

// The browser has a single speech queue. An older completion must never release a newer reader.
let owner: AbortController | undefined;
let microphones = 0;

export function holdReplySpeech() {
  microphones++;
  owner?.abort();
  return () => { microphones--; };
}

export class ReplyTooLong extends Error {}

function* sentences(text: string) {
  const parsed = speechText(text);
  let offset = 0;
  for (;;) {
    const part = nextSentence(parsed, offset, true, false);
    if (!part) return;
    yield part.text;
    offset = part.end;
  }
}

/** Only the user-selected answer, with a single engine for its entire lifetime. */
export function readReply(text: string, voice?: string, query?: SynthesisQuery) {
  if (microphones) return;
  owner?.abort();
  const controller = new AbortController();
  const { signal } = controller;
  owner = controller;
  const done = (async () => {
    try {
      if (text.length > SPEECH_OUTPUT_BUDGET.maxReplyChars) throw new ReplyTooLong();
      if (query && await speakServer(text, query, signal)) return;
      for (const part of sentences(text)) {
        if (signal.aborted) break;
        await speakLocal(part, signal, voice);
      }
    } finally {
      if (owner === controller) owner = undefined;
    }
  })();
  return { signal, done, stop: () => controller.abort() };
}
