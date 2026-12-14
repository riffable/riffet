import type { IBuffer, IMarker, Terminal } from '@xterm/xterm';
import type { TerminalCommandBlock } from '@contracts';
import { api } from '@/lib/api';

type Boundary = { marker: IMarker; column: number };
type OutputRange = { start: Boundary; end: Boundary; exitCode?: number };

export type ReadCommandOutput = (block: TerminalCommandBlock) => Promise<string | undefined>;

/** OSC 133 boundaries move with xterm's buffer as rows scroll out of view. */
export function trackCommandOutput(term: Terminal, id: string) {
  let start: Boundary | undefined;
  let range: OutputRange | undefined;
  let completed = 0;
  let lastCommandBlock: TerminalCommandBlock | undefined;
  let lastFinished: { block: TerminalCommandBlock; count: number } | undefined;
  const mark = (): Boundary | undefined => {
    if (term.buffer.active.type !== 'normal') return undefined;
    const marker = term.registerMarker(0);
    return marker ? { marker, column: term.buffer.active.cursorX } : undefined;
  };
  return {
    onCommandBlock(block: TerminalCommandBlock) {
      if ((block.status === 'completed' || block.status === 'failed')
        && (lastCommandBlock?.id !== block.id || lastCommandBlock.status !== block.status)) {
        lastFinished = { block, count: (lastFinished?.count ?? 0) + 1 };
      }
      lastCommandBlock = block;
    },
    async read(block: TerminalCommandBlock) {
      // The semantic message and the paced VT bytes arrive independently.
      if (!lastFinished || !range || lastFinished.count !== completed
        || lastFinished.block.id !== block.id || lastFinished.block.finishedAtMs !== block.finishedAtMs
        || (range.exitCode !== undefined && block.exitCode !== undefined && range.exitCode !== block.exitCode)) return undefined;
      return readCommandOutput(id, term.buffer.normal, range);
    },
    begin() {
      start?.marker.dispose();
      start = mark();
    },
    finish(exitCode?: number) {
      completed += 1;
      range?.start.marker.dispose();
      range?.end.marker.dispose();
      range = undefined;
      const end = start && mark();
      if (start && end) range = { start, end, exitCode };
      else start?.marker.dispose();
      start = undefined;
    },
    reset() {
      start?.marker.dispose();
      range?.start.marker.dispose();
      range?.end.marker.dispose();
      start = range = undefined;
      lastCommandBlock = lastFinished = undefined;
      completed = 0;
    },
  };
}

function readRows(buffer: IBuffer, from: number, to: number, firstColumn = 0, lastColumn?: number): string {
  const parts: string[] = [];
  for (let row = from; row <= to; row += 1) {
    const line = buffer.getLine(row);
    if (!line) break;
    if (row > from && !line.isWrapped) parts.push('\n');
    const trim = row === to || !buffer.getLine(row + 1)?.isWrapped;
    parts.push(line.translateToString(trim, row === from ? firstColumn : 0, row === to ? lastColumn : undefined));
  }
  return parts.join('');
}

/** The range endpoint covers history only. The emulator still owns the visible grid and partial rows. */
async function readCommandOutput(id: string, buffer: IBuffer, { start, end }: OutputRange): Promise<string | undefined> {
  const first = start.marker.line;
  const last = end.marker.line;
  if (first < 0 || last < first || (first === last && end.column <= start.column)) return undefined;
  const visibleOutput = readRows(buffer, first, last, start.column, end.column).trimEnd();
  if (!visibleOutput.trim()) return undefined;

  // Only request whole logical lines: a soft-wrapped line must stay together when unwrapped.
  const historyStart = start.column || buffer.getLine(first)?.isWrapped ? first + 1 : first;
  let historyEnd = Math.min(buffer.baseY, last, historyStart + 5_000);
  let from = historyStart;
  while (from < historyEnd && buffer.getLine(from)?.isWrapped) from += 1;
  while (historyEnd > from && buffer.getLine(historyEnd)?.isWrapped) historyEnd -= 1;
  if (from >= historyEnd) return visibleOutput;

  const baseY = buffer.baseY;
  const before = readRows(buffer, first, from - 1, start.column);
  const expected = readRows(buffer, from, historyEnd - 1);
  const after = readRows(buffer, historyEnd, last, 0, end.column);
  const history = await api.readTerminalScrollback(id, {
    startRow: from, rowCount: historyEnd - from, mode: 'plain', unwrap: true, trim: true,
  }).catch(() => undefined);
  // Row indices alone can alias after eviction or a different reflow on the host.
  if (!history || history.totalScrollbackRows !== baseY || history.returnedRows !== historyEnd - from) return visibleOutput;
  const unwrapped = history.data.replace(/\r\n/g, '\n');
  if (unwrapped !== expected && unwrapped !== `${expected}\n`) return visibleOutput;
  return [first < from ? before : undefined, unwrapped.slice(0, expected.length), after]
    .filter((part) => part !== undefined).join('\n').trimEnd();
}
