import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { AppError } from '../../errors.js';
import { captureTranscriptFile, transcriptLines, type TranscriptFileStamp, type TranscriptLine } from './transcript-file.js';

type Batch<Line extends TranscriptLine> = { lines: Line[]; end: number; eof: boolean; stamp?: TranscriptFileStamp };
type AcceptOversized = (line: TranscriptLine) => boolean;
interface BatchOptions { probeBytes?: number; maxLineBytes?: number; stamp?: TranscriptFileStamp }
export function transcriptBatch(path: string, from: number, limit: number, signal?: AbortSignal): Promise<Batch<TranscriptLine & { text: string }>>;
export function transcriptBatch(path: string, from: number, limit: number, signal: AbortSignal | undefined, acceptOversized: AcceptOversized, options?: BatchOptions): Promise<Batch<TranscriptLine>>;

/** A batch is checked against the file identity before any of its lines reach the journal. */
export async function transcriptBatch(path: string, from: number, limit: number, signal?: AbortSignal, acceptOversized?: AcceptOversized, options: BatchOptions = {}): Promise<Batch<TranscriptLine>> {
  signal?.throwIfAborted();
  let stamp;
  try { stamp = options.stamp ?? await captureTranscriptFile(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], end: from, eof: true, stamp: undefined };
    throw error;
  }
  if (from > stamp.size) return { lines: [], end: from, eof: false, stamp };
  const lines: TranscriptLine[] = [];
  let end = from;
  for await (const line of transcriptLines(path, { ...options, stamp, start: from, signal, allowAppend: true })) {
    if (line.text === undefined && !acceptOversized?.(line)) {
      throw new AppError('NATIVE_HISTORY_TOO_LARGE', 'A native history record exceeds the read limit', 413);
    }
    lines.push(line);
    end = line.end;
    if (end - from >= limit || lines.length >= SERVER_BUDGET.transcriptIndexEntries) return { lines, end, eof: end >= stamp.size, stamp };
  }
  return { lines, end, eof: true, stamp };
}
