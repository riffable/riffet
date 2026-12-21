export type DiffScope = 'session' | 'git';

export interface FileDiffHeaderState {
  scope: DiffScope;
  staged: boolean;
  bothSides?: boolean;
  externalEdits?: boolean;
  segments?: readonly unknown[];
  diff?: { binary: boolean; truncated?: boolean };
}

export type FileDiffDescriptionKind =
  | 'session'
  | 'external-edits'
  | 'binary'
  | 'truncated'
  | 'staged'
  | 'working-tree';

/**
 * Resolves FileDiffDialog's header description & visibility: whenever the header renders a scope
 * or side switch (`showScopeToggle` / `bothSides`), `<DialogDescription>` stays `sr-only` across
 * loading, error and metadata states so switching `本会话` ↔ `工作区` never shifts the switch row.
 */
export function resolveFileDiffDialogHeader(input: {
  showScopeToggle: boolean;
  requestedScope: DiffScope;
  current?: FileDiffHeaderState;
}): {
  effectiveScope: DiffScope;
  hideDescription: boolean;
  descriptionKind: FileDiffDescriptionKind;
} {
  const { showScopeToggle, requestedScope, current } = input;
  const diff = current?.diff;
  const effectiveScope = current?.scope ?? requestedScope;
  const descriptionKind: FileDiffDescriptionKind = current?.segments
    ? 'session'
    : diff?.binary
      ? 'binary'
      : diff?.truncated
        ? 'truncated'
        : effectiveScope === 'session'
          ? (current?.externalEdits ? 'external-edits' : 'session')
          : (current?.staged ? 'staged' : 'working-tree');
  return {
    effectiveScope,
    hideDescription: Boolean(showScopeToggle || current?.bothSides),
    descriptionKind,
  };
}
