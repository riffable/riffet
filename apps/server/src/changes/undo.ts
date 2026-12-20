import { createHash } from 'node:crypto';
import type { RevisionDiff, UndoPreview } from '@riffet/contracts';
import { AppError } from '../errors.js';
import type { ChangesClient } from './client.js';

export const changed = () => new AppError('FILE_CHANGED', 'Cannot safely reverse this edit on the selected version', 409);
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const text = (value: unknown): value is string =>
  typeof value === 'string' && !value.includes('\r') && !value.startsWith('\uFEFF') && !value.includes('\0');

/** Rust ranges are zero-based, end-exclusive, with line terminators attached to the preceding line. */
function undoHunk(diff: RevisionDiff, hunk: number): string {
  const range = Number.isSafeInteger(hunk) ? diff.hunks?.[hunk] : undefined;
  if (!range) throw changed();
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const before = lines(diff.before!);
  const after = lines(diff.after!);
  return after.slice(0, range.afterStart).join('') + before.slice(range.beforeStart, range.beforeEnd).join('')
    + after.slice(range.afterEnd).join('');
}

export async function planUndo(client: ChangesClient, workspaceId: string, revisionId: string, path: string,
  currentId: string, hunk?: number): Promise<UndoPreview> {
  const diff = await client.request({ op: 'diff', workspaceId, revisionId, path }) as unknown as RevisionDiff;
  if (!diff.parentId || diff.gap || !diff.complete || diff.binary || diff.status !== 'modified'
      || !text(diff.before) || !text(diff.after) || !diff.afterRef || diff.beforeRef?.mode !== diff.afterRef.mode
      || !['100644', '100755'].includes(diff.afterRef.mode) || hash(diff.after) !== diff.afterRef.hash) throw changed();
  let before = diff.after;
  let after = diff.before;
  if (currentId !== revisionId) {
    if (hunk !== undefined) throw changed();
    const preview = await client.request({ op: 'preview', workspaceId, path, strategy: 'undo',
      baseId: revisionId, leftId: diff.parentId, rightId: currentId });
    const candidate = (preview.changes as RevisionDiff[])?.[0];
    if (!candidate || candidate.path !== path || candidate.complete === false || !text(candidate.before) || !text(candidate.after)
        || candidate.beforeRef?.mode !== diff.afterRef.mode || candidate.afterRef?.mode !== diff.afterRef.mode) throw changed();
    before = candidate.before;
    after = candidate.after;
  } else if (hunk !== undefined) {
    after = undoHunk(diff, hunk);
  }
  if (before === after) throw changed();
  return { before, after, expectedHash: hash(before), resultHash: hash(after), mode: diff.afterRef.mode };
}


export function reverseText(before: unknown, after: unknown): Omit<UndoPreview, 'mode'> {
  if (!text(before) || !text(after) || before === after) throw changed();
  return { before: after, after: before, expectedHash: hash(after), resultHash: hash(before) };
}
