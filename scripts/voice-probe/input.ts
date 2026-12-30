import { setTimeout as delay } from 'node:timers/promises';
import type { ContentSource } from '../../packages/voice/src/content.js';
import { SYNC_BUDGET, type TimelineRow } from '../../packages/contracts/src/sync.js';

/** A feed owns selection and ordering. Only a successful end of the selected turn resolves. */
export type Feed = ContentSource<TimelineRow>;
export interface Batch { at: number; rows: TimelineRow[] }
export interface Recording { batches: Batch[]; completedAt: number }

export function replay({ batches, completedAt }: Recording): Feed {
  return async (push, signal) => {
    const start = performance.now();
    const waitUntil = async (at: number) => {
      const wait = at - (performance.now() - start);
      if (wait > 0) await delay(wait, undefined, { signal });
      signal.throwIfAborted();
    };
    for (const batch of batches) {
      await waitUntil(batch.at);
      push(batch.rows);
    }
    await waitUntil(completedAt);
  };
}

/** One cumulative public answer from an external text stream or a synthetic sample. */
export function answer(text: string, rev: number, phase?: 'commentary' | 'final_answer'): Extract<TimelineRow, { kind: 'assistant' }> {
  const at = new Date(0).toISOString();
  return {
    key: 'answer', turn: 'turn', kind: 'assistant', text, phase, seq: rev, pos: 1, rev,
    event: { type: 'agent_message_chunk', data: {}, createdAt: at, lastAt: at, sourceIds: [] },
  };
}

// stdin must contain only the assistant's public final text. EOF commits the trailing sentence.
export const plainText: Feed = async (push, signal) => {
  let text = '';
  let rev = 0;
  const stop = () => process.stdin.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      signal.throwIfAborted();
      text += chunk;
      if (Buffer.byteLength(text) > SYNC_BUDGET.snapshot.maxBytes) throw new Error('Answer exceeds the replay budget');
      push([answer(text, ++rev, 'final_answer')]);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
};
