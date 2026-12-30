import { readFileSync, statSync } from 'node:fs';
import { SyncFrameSchema } from '../../packages/contracts/src/schema/sync.js';
import { SYNC_BUDGET, type SyncFrame } from '../../packages/contracts/src/sync.js';
import type { Batch, Recording } from './input.js';

/** Local JSONL from replay:transcript record. Never replay history from an initial snapshot.
 * The control queue can deliver a terminal outline before the final rows, so validate the
 * whole recording before deciding where to flush. Do not include any input text in errors. */
export function readRecording(path: string, turn: string): Recording {
  if (statSync(path).size > SYNC_BUDGET.snapshot.maxBytes) throw new Error('Recording exceeds the replay budget');
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  const header = JSON.parse(lines.shift()!);
  if (header.recording !== 1 || !header.sessionId) throw new Error('Expected a transcript recording');
  let generation: string | undefined;
  let head = 0;
  let snapshot = false;
  let history = false;
  let completedAt: number | undefined;
  let at = 0;
  const batches: Batch[] = [];
  const keys = new Set<string>();
  const rejectHistory = () => { throw new Error('Start recording before the first answer of the selected turn'); };
  for (const line of lines) {
    const { t, type, data } = JSON.parse(line);
    if (!Number.isSafeInteger(t) || t < at || t > 2 ** 31 - 1) throw new Error('Invalid replay time');
    at = t;
    if (!['hello', 'snapshot', 'rows', 'outline', 'caughtUp', 'reset', 'error'].includes(type)) continue;
    const parsed = SyncFrameSchema.safeParse(JSON.parse(data));
    if (!parsed.success || parsed.data.type !== type) throw new Error('Invalid Sync v3 frame');
    const frame = parsed.data as SyncFrame;
    if (frame.type === 'hello') {
      if (generation || frame.session.id !== header.sessionId || frame.lane !== 'main' || frame.mode !== 'snapshot') {
        throw new Error('Expected a single main-lane snapshot stream');
      }
      generation = frame.generation;
      history = !!frame.catchingUp;
      head = frame.headSeq;
      if (frame.outline.turns.some(item => item.turn === turn && item.status !== 'running')) rejectHistory();
      continue;
    }
    if (!generation || ('generation' in frame && frame.generation !== generation) || frame.type === 'reset' || frame.type === 'error') {
      throw new Error('Interrupted sync stream');
    }
    if (frame.type === 'snapshot') {
      if (snapshot || frame.asOfSeq !== head) throw new Error('Unexpected snapshot');
      if (frame.rows.some(row => row.turn === turn && row.kind === 'assistant')) rejectHistory();
      snapshot = frame.final;
    } else if (frame.type === 'caughtUp') {
      history = false;
    } else if (frame.type === 'rows') {
      if (!snapshot || frame.from !== head + 1 || frame.to < frame.from) throw new Error('Gap in recorded rows');
      head = frame.to;
      if (frame.deletes?.some(key => keys.has(key))) throw new Error('Recorded answer was removed');
      const rows = frame.upserts.filter(row => row.turn === turn);
      if (!rows.length) continue;
      if (history && rows.some(row => row.kind === 'assistant')) rejectHistory();
      for (const row of rows) if (row.kind === 'assistant') keys.add(row.key);
      batches.push({ at, rows });
    } else if (frame.type === 'outline') {
      const item = frame.turns.find(item => item.turn === turn);
      if (!item) continue;
      if (item.status === 'completed') completedAt ??= at;
      else if (item.status !== 'running' || completedAt !== undefined) throw new Error('Turn did not complete successfully');
    }
  }
  if (history || completedAt === undefined || !keys.size) throw new Error('Missing a completed live answer');
  return { batches, completedAt: Math.max(completedAt, batches.at(-1)!.at) };
}
