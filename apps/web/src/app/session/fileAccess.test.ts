import { expect, it } from 'vitest';
import { normalizeProjectPath } from '../terminal/links';
import { markdownLinkTarget, resolveCallFilePath, resolveFileMention, resolveTranscriptPath } from './fileAccess';

it('uses a matching file label for the line when the Markdown destination has none', () => {
  const path = 'src/My File.ts';
  const href = 'src/My%20File.ts';
  expect(markdownLinkTarget(href, './src/My File.ts:42')).toEqual({ kind: 'file', path, line: 42 });
  expect(markdownLinkTarget(href, 'other/My File.ts:42')).toEqual({ kind: 'file', path });
  expect(markdownLinkTarget(href + '#L7', 'My File.ts:42')).toEqual({ kind: 'file', path, line: 7 });
});

it('keeps an observed worktree path only when it identifies a single file', () => {
  const worktreeFile = '/state/worktrees/branch/src/index.ts';
  expect(resolveFileMention('src/index.ts', [worktreeFile])).toBe(worktreeFile);
  expect(resolveFileMention('src/index.ts', [worktreeFile, 'src/index.ts'])).toBe('src/index.ts');
});

it('uses the shell working directory for a relative link after entering another checkout', () => {
  const checkout = '/state/worktrees/branch';
  expect(normalizeProjectPath('src/index.ts', '/origin', checkout)).toBe(`${checkout}/src/index.ts`);
  expect(normalizeProjectPath('index.ts', '/origin', '/origin/src')).toBe('src/index.ts');
});

it('anchors a call result to its worktree and keeps relative paths unavailable when the checkout is gone', () => {
  const path = 'src/index.ts';
  const root = '/state/worktrees/branch';
  const absolute = `${root}/${path}`;
  const caller = { projectId: 'caller', resolve: (file: string) => `nested/${file}` };
  const forCall = (worktreeRoot?: string) => ({ ...caller, sourcePath: (file: string) => resolveCallFilePath(file, worktreeRoot) });
  expect(resolveTranscriptPath(caller, 'preview.png', 'resource')).toBe('preview.png');
  expect(resolveTranscriptPath(forCall(root), 'preview.png', 'resource')).toBe(`${root}/preview.png`);
  expect(resolveTranscriptPath(forCall(), 'preview.png', 'resource')).toBeUndefined();
  expect(resolveTranscriptPath(forCall(root), path)).toBe(absolute);
  expect(resolveTranscriptPath(forCall(root), 'docs/../src/index.ts')).toBe(absolute);
  expect(resolveTranscriptPath(forCall(root), '../another-checkout/src/index.ts')).toBeUndefined();
  expect(resolveTranscriptPath(forCall(), path)).toBeUndefined();
  expect(resolveTranscriptPath(forCall(), absolute)).toBe(absolute);
});
