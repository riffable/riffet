import { agyRecord, type AgyRecord } from './protocol.js';

export const FILE_EDIT_TYPE = 'type.googleapis.com/exa.cortex.core.tools.FileEdit';

interface EditHunk {
  type: 'diff';
  status: 'created' | 'modified';
  path: string;
  oldText: string;
  newText: string;
  lineOffset: number;
  newLineOffset: number;
  added: number;
  removed: number;
}

const lineTypes = [
  '',
  'UNIFIED_DIFF_LINE_TYPE_INSERT',
  'UNIFIED_DIFF_LINE_TYPE_DELETE',
  'UNIFIED_DIFF_LINE_TYPE_UNCHANGED',
];

/** agy sends the whole file as marked lines. Keep three context lines on each side of a change. */
export function fileEditHunks(edit: unknown): EditHunk[] {
  if (!agyRecord(edit) || typeof edit.path !== 'string' || !edit.path) return [];
  const created = edit.kind === 'CREATE' || edit.kind === 1;
  if (!created && !['OVERWRITE', 'EDIT', 2, 3].includes(edit.kind)) return [];
  const lines = edit.diff?.unifiedDiff?.lines;
  if (!Array.isArray(lines)) return [];
  const start = edit.diff.startLine ?? 0;
  if (!Number.isSafeInteger(start) || start < 0) return [];

  const path = edit.path;
  const context = 3;
  const hunks: EditHunk[] = [];
  let oldOffset = start, newOffset = start, first = 0, lastChange = -1;
  const kinds: number[] = [];
  function flush(end: number) {
    const oldLines: string[] = [], newLines: string[] = [];
    let added = 0, removed = 0;
    for (let i = first; i < end; i++) {
      const body = lines[i].text ?? '';
      if (kinds[i] === 1) added++;
      else oldLines.push(body);
      if (kinds[i] === 2) removed++;
      else newLines.push(body);
    }
    hunks.push({
      type: 'diff', path, status: created ? 'created' : 'modified',
      oldText: oldLines.join('\n'), newText: newLines.join('\n'),
      lineOffset: oldOffset, newLineOffset: newOffset, added, removed,
    });
    oldOffset += oldLines.length;
    newOffset += newLines.length;
    first = end;
  }

  for (const [i, line] of lines.entries()) {
    if (!agyRecord(line) || (line.text !== undefined && typeof line.text !== 'string')) return [];
    const type = typeof line.type === 'number' ? line.type : lineTypes.indexOf(line.type);
    if (type !== 1 && type !== 2 && type !== 3) return [];
    kinds.push(type);
    if (type === 3) continue;
    if (lastChange < 0 || i - lastChange > context * 2 + 1) {
      if (lastChange >= 0) flush(lastChange + context + 1);
      const skip = Math.max(0, i - context - first);
      oldOffset += skip;
      newOffset += skip;
      first += skip;
    }
    lastChange = i;
  }
  if (lastChange >= 0) flush(Math.min(lines.length, lastChange + context + 1));
  return hunks;
}

export function completedEditHunks(step: AgyRecord): EditHunk[] {
  const payload = step.generic?.result?.payload;
  if (payload?.['@type'] === FILE_EDIT_TYPE) {
    const live = fileEditHunks(payload);
    if (live.length) return live;
  } else if (payload?.['@type']) return [];
  // A partial stream frame may omit the payload or its lines. The source hydrates matching stored steps.
  return Array.isArray(step.fileEditHunks) ? step.fileEditHunks : [];
}
