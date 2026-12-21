import { describe, expect, it } from 'vitest';
import { resolveFileDiffDialogHeader } from './fileDiffHeader';

describe('resolveFileDiffDialogHeader', () => {
  it('keeps DialogDescription hidden while loading between session and git scopes so the switch row never flashes', () => {
    const switchingToGit = resolveFileDiffDialogHeader({
      showScopeToggle: true,
      requestedScope: 'git',
      current: undefined,
    });
    expect(switchingToGit).toEqual({
      effectiveScope: 'git',
      hideDescription: true,
      descriptionKind: 'working-tree',
    });

    const switchingToSession = resolveFileDiffDialogHeader({
      showScopeToggle: true,
      requestedScope: 'session',
      current: undefined,
    });
    expect(switchingToSession).toEqual({
      effectiveScope: 'session',
      hideDescription: true,
      descriptionKind: 'session',
    });
  });

  it('keeps DialogDescription hidden on errors and when metadata badges appear inline', () => {
    expect(resolveFileDiffDialogHeader({
      showScopeToggle: true,
      requestedScope: 'session',
      current: { scope: 'session', staged: false, externalEdits: true, diff: { binary: false, truncated: false } },
    })).toMatchObject({ hideDescription: true, descriptionKind: 'external-edits' });

    expect(resolveFileDiffDialogHeader({
      showScopeToggle: true,
      requestedScope: 'git',
      current: { scope: 'git', staged: false, diff: { binary: true, truncated: false } },
    })).toMatchObject({ hideDescription: true, descriptionKind: 'binary' });

    expect(resolveFileDiffDialogHeader({
      showScopeToggle: true,
      requestedScope: 'git',
      current: { scope: 'git', staged: false, diff: undefined },
    })).toMatchObject({ hideDescription: true, descriptionKind: 'working-tree' });
  });

  it('falls back to requestedScope rather than working-tree while loading without a scope toggle', () => {
    expect(resolveFileDiffDialogHeader({
      showScopeToggle: false,
      requestedScope: 'session',
      current: undefined,
    })).toEqual({
      effectiveScope: 'session',
      hideDescription: false,
      descriptionKind: 'session',
    });
  });
});
