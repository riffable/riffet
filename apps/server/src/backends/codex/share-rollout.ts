import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { projectTranscript } from '../shared/context-transcript.js';
import { captureTranscriptFile, transcriptChunks, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import { AppError } from '../../errors.js';
import { codexContextProjection } from './context-transcript.js';
import { findCodexRollout } from './rollout-usage.js';
import { asRecord, str } from './util.js';

interface RolloutFile { path: string; stamp: TranscriptFileStamp; end: number; allowIncompleteTail: boolean; parent?: RolloutFile }
type Visit = (row: Record<string, unknown>, projected?: boolean) => void;

const SHARE_PROJECTION = {
  ...codexContextProjection,
  payload: {
    ...codexContextProjection.payload,
    model_name: true,
    item: {
      ...codexContextProjection.payload.item,
      savedPath: true, saved_path: true, status: true, revisedPrompt: true, revised_prompt: true,
      transparentBackground: true, transparent_background: true, generationId: true, generation_id: true,
      inputImages: { '*': { path: true } }, input_images: { '*': { path: true } },
      failure: { '': true, type: true, message: true, error: true, code: true },
    },
  },
} as const;

const unavailable = () => new AppError('SHARE_HISTORY_UNAVAILABLE', 'The conversation history contains a corrupted record', 409);
const changed = () => new AppError('SHARE_HISTORY_CHANGED', 'The conversation history changed; generate the preview again', 409);
export const shareHistoryTooLarge = () => new AppError('SHARE_HISTORY_TOO_LARGE', 'The selected conversation is too large; share less', 413);

function observe(file: RolloutFile, current: TranscriptFileStamp | undefined): void {
  const previous = file.stamp;
  if (!current || current.dev !== previous.dev || current.ino !== previous.ino || current.size < previous.size
      || (current.size === previous.size && (current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs))) throw changed();
  file.stamp = current;
}

/** Preserve strict validation for ordinary committed rows and project only the oversized ones. */
async function* lines(file: RolloutFile, signal: AbortSignal): AsyncGenerator<{ row: Record<string, unknown>; projected?: true }> {
  try {
    observe(file, await captureTranscriptFile(file.path));
    for await (const line of transcriptLines(file.path, { stamp: file.stamp, end: file.end, signal, maxLineBytes: SERVER_BUDGET.shareTranscriptBytes, includeUnterminated: true, allowAppend: true })) {
      if (line.text === undefined) {
        // Text, tool identity and file paths fit even when the same record stores inline media.
        const chunks = transcriptChunks(file.path, { stamp: file.stamp, start: line.start, end: line.end, signal, allowAppend: true });
        let projectable = false;
        for await (const result of projectTranscript(chunks, SHARE_PROJECTION, { includeUnterminated: true, maxRowBytes: SERVER_BUDGET.shareTranscriptBytes })) {
          if (result.overflow) throw shareHistoryTooLarge();
          projectable = true;
          yield { row: result.row, projected: true };
        }
        if (!projectable && (line.terminated || !file.allowIncompleteTail)) throw unavailable();
        continue;
      }
      if (!line.text.trim()) continue;
      let row: Record<string, unknown> | undefined;
      try { row = asRecord(JSON.parse(line.text)); }
      catch { if (line.terminated || !file.allowIncompleteTail) throw unavailable(); }
      if (row) yield { row };
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'NATIVE_HISTORY_CHANGED') throw changed();
    throw error;
  } finally {
    observe(file, await captureTranscriptFile(file.path).catch(() => undefined));
  }
}

/** Resolve each inherited prefix once, fixing its byte boundary for every catalog/content pass. */
export async function shareRolloutReader(stateHome: string, threadId: string, signal?: AbortSignal, includeInherited = true): Promise<{
  scan(visit: Visit): Promise<void>;
}> {
  const scanSignal = signal ?? AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const resolve = async (id: string, ancestors = new Set<string>(), limit?: number): Promise<RolloutFile> => {
    scanSignal.throwIfAborted();
    if (ancestors.has(id) || ancestors.size > 32) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The conversation history inheritance is invalid', 409);
    const path = await findCodexRollout(stateHome, id, scanSignal);
    if (!path) throw new AppError(ancestors.size ? 'SHARE_HISTORY_UNAVAILABLE' : 'SHARE_HISTORY_NOT_FOUND', 'The conversation history file does not exist', 409);
    const info = await captureTranscriptFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) throw new AppError(ancestors.size ? 'SHARE_HISTORY_UNAVAILABLE' : 'SHARE_HISTORY_NOT_FOUND', 'The conversation history file does not exist', 409);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || limit > info.size)) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The inherited conversation history is incomplete', 409);
    const file: RolloutFile = { path, stamp: info, end: limit ?? info.size, allowIncompleteTail: limit === undefined };
    let meta: Record<string, unknown> | undefined;
    for await (const { row } of lines(file, scanSignal)) {
      if (row.type === 'session_meta') { meta = asRecord(row.payload); break; }
    }
    if (str(meta?.id ?? meta?.session_id) !== id) throw new AppError('SHARE_HISTORY_SCOPE_MISMATCH', 'The conversation history id does not match', 409);
    const base = asRecord(meta?.history_base), parentId = str(base?.thread_id);
    if (parentId) {
      if (!Number.isSafeInteger(base?.end_byte_offset) || (base!.end_byte_offset as number) < 0) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The inherited conversation history is incomplete', 409);
      if (includeInherited) file.parent = await resolve(parentId, new Set([...ancestors, id]), base!.end_byte_offset as number);
    }
    return file;
  };
  const root = await resolve(threadId);
  const scan = async (file: RolloutFile, visit: Visit): Promise<void> => {
    if (file.parent) await scan(file.parent, visit);
    for await (const { row, projected } of lines(file, scanSignal)) visit(row, projected);
  };
  return { scan: visit => scan(root, visit) };
}
