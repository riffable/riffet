import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { GitDiff } from '@contracts';
import { IconArrowUpRight, IconFileCode2, IconMessageSquareText, IconSend } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Input, Segmented, Spinner } from '@/components/ui/controls';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { descendantWorktreeFile } from '@/lib/project-family';
import { cn, errorMessage } from '@/lib/utils';
import { useLists } from '../state/stores';
import { OpenFileBesideButton } from '../workspace/OpenFileBesideButton';
import { useOverlappingSessions, useSessionLiveOutputs } from '../workspace/sessionLiveOutputs';
import type { SessionOutput } from '../session/sessionAsideModel';
import { FileIcon, splitPath } from './fileVisuals';

const MergeDiff = lazy(() => import('./MergeDiff'));

type DiffScope = 'session' | 'git';

export interface FileDiffViewProps {
  /** 'pinned' binds to explicit projectId/path/sessionId; 'follow' dynamically tracks followSessionId. */
  mode?: 'pinned' | 'follow';
  projectId?: string;
  sessionId?: string;
  /** When mode === 'follow', the currently focused session being followed. */
  followSessionId?: string;
  followProjectId?: string;
  followSessionTitle?: string;
  path?: string;
  preferSession?: boolean;
  outsideProject?: boolean;
  scope?: DiffScope;
  onScopeChange?: (scope: DiffScope) => void;
  onModeChange?: (mode: 'pinned' | 'follow', resolved: { projectId?: string; sessionId?: string; path?: string }) => void;
  onSelectPath?: (path: string, sessionId?: string) => void;
  onOpenFile?: (projectId: string, path: string, line?: number) => void;
  /** Optional callback to send a quick review comment / steer message to the target session. */
  onSendComment?: (sessionId: string, comment: string) => void;
  /** Hide the outer frame header when embedded inside FileDiffDialog which draws its own DialogHeader. */
  embeddedInDialog?: boolean;
  /** Inside FileTabView diff mode: skip duplicate chrome; only a compact secondary row when controls are needed. */
  embeddedInFileTab?: boolean;
  commentOpen?: boolean;
  onCommentOpenChange?: (open: boolean) => void;
  onPinFile?: (target: { projectId: string; path: string; sessionId?: string; preferSession?: boolean }) => void;
  /** Injected by FileDiffDialog so diff loading is not duplicated. */
  diffLoad?: FileDiffLoadResult;
}

export interface FileDiffCurrent {
  key: string;
  projectId: string;
  path: string;
  scope: DiffScope;
  staged: boolean;
  bothSides?: boolean;
  externalEdits?: boolean;
  /** True when the session has a stored net snapshot for this file (so 本会话 / 工作区 toggle is meaningful). */
  snapshotAvailable: boolean;
  diff?: GitDiff;
  error?: string;
}

export interface FileDiffLoadResult {
  current: FileDiffCurrent | undefined;
  requestedScope: DiffScope;
  requestedSide: boolean | undefined;
  canUseSession: boolean;
  canCompareWorkingTree: boolean;
  setScopeChoice: (choice: { path: string; scope: DiffScope } | undefined) => void;
  setSide: (side: { path: string; staged: boolean } | undefined) => void;
  setRevision: (value: number | ((prev: number) => number)) => void;
  scopeChoice: { path: string; scope: DiffScope } | undefined;
  side: { path: string; staged: boolean } | undefined;
  reset: () => void;
}

/**
 * Deterministic diff loader for a single file path. Every settled result carries the exact
 * `requestKey` it answered, so a 404 session-snapshot fallback to Git diff always resolves cleanly
 * to `current` instead of stalling on a spinner.
 */
export function useFileDiffLoad({
  projectId,
  sessionId,
  path,
  preferSession = false,
  outsideProject = false,
  scope,
}: {
  projectId: string;
  sessionId?: string;
  path?: string;
  preferSession?: boolean;
  outsideProject?: boolean;
  scope?: DiffScope;
}): FileDiffLoadResult {
  const { t } = useLingui();
  const [scopeChoice, setScopeChoice] = useState<{ path: string; scope: DiffScope }>();
  const [side, setSide] = useState<{ path: string; staged: boolean }>();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<FileDiffCurrent>();

  const projects = useLists((state) => state.projects);
  const checkout = useMemo(() => projectId && path ? descendantWorktreeFile(projectId, path, projects) : undefined, [projectId, path, projects]);
  const statusProjectId = checkout?.projectId ?? projectId;
  const statusPath = checkout?.path ?? path;
  const canCompareWorkingTree = !outsideProject || checkout !== undefined;
  const canUseSession = Boolean(sessionId && preferSession);
  const requestedScope: DiffScope = scope
    ?? (scopeChoice && scopeChoice.path === path ? scopeChoice.scope : undefined)
    ?? (canUseSession ? 'session' : 'git');
  const requestedSide = side && side.path === path ? side.staged : undefined;
  const requestKey = path && projectId
    ? `${projectId}\0${path}\0${sessionId ?? ''}\0${requestedScope}\0${requestedSide ?? ''}\0${statusProjectId}\0${outsideProject ? '1' : '0'}\0${revision}`
    : '';

  useEffect(() => {
    if (!requestKey || !path || !projectId) return;
    let cancelled = false;
    const controller = new AbortController();
    void (async () => {
      let snapshotAvailable = canUseSession;
      if (requestedScope === 'session' && sessionId) {
        try {
          const snapshot = await api.sessionOutputDiff(sessionId, path, controller.signal);
          if (cancelled) return;
          const diff: GitDiff = {
            path: snapshot.path,
            patch: '',
            before: snapshot.before,
            after: snapshot.after,
            binary: Boolean(snapshot.binary),
            truncated: Boolean(snapshot.truncated),
          };
          setResult({
            key: requestKey,
            projectId,
            path,
            scope: 'session',
            staged: false,
            externalEdits: snapshot.externalEdits,
            snapshotAvailable: true,
            diff,
          });
          return;
        } catch (error) {
          if (cancelled || controller.signal.aborted) return;
          const code = (error as { code?: string; status?: number } | undefined)?.code;
          const status = (error as { status?: number } | undefined)?.status;
          if (!canCompareWorkingTree || (code !== 'OUTPUT_SNAPSHOT_UNAVAILABLE' && status !== 404)) {
            setResult({
              key: requestKey,
              projectId,
              path,
              scope: 'session',
              staged: false,
              snapshotAvailable: false,
              error: errorMessage(error, t`Couldn't load the diff`),
            });
            return;
          }
          // Confirmed no stored session snapshot for this file; fall back cleanly to working-tree Git diff.
          snapshotAvailable = false;
        }
      }
      try {
        const status = canCompareWorkingTree ? await api.gitStatus(statusProjectId, true) : undefined;
        if (cancelled) return;
        const entry = status?.entries.find((item) => item.path === statusPath);
        const hasStaged = Boolean(entry && entry.index !== ' ' && entry.index !== '?');
        const hasUnstaged = Boolean(entry && (entry.worktree !== ' ' || entry.index === '?'));
        const staged = hasStaged && hasUnstaged ? requestedSide ?? false : hasStaged && !hasUnstaged;
        const diff = await api.gitDiff(projectId, path, entry ? { staged } : undefined);
        if (!cancelled) {
          setResult({
            key: requestKey,
            projectId,
            path,
            scope: 'git',
            staged,
            bothSides: hasStaged && hasUnstaged,
            snapshotAvailable,
            diff,
          });
        }
      } catch (error) {
        if (!cancelled) {
          setResult({
            key: requestKey,
            projectId,
            path,
            scope: 'git',
            staged: requestedSide ?? false,
            snapshotAvailable,
            error: errorMessage(error, t`Couldn't load the diff`),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [requestKey, projectId, sessionId, path, requestedScope, requestedSide, statusProjectId, statusPath, canUseSession, canCompareWorkingTree, t]);

  const current = requestKey && result?.key === requestKey ? result : undefined;

  const reset = () => {
    setScopeChoice(undefined);
    setSide(undefined);
    setResult(undefined);
  };

  return { current, requestedScope, requestedSide, canUseSession, canCompareWorkingTree, setScopeChoice, setSide, setRevision, scopeChoice, side, reset };
}

type FilePickerEntry = { path: string; output?: SessionOutput; editing: boolean };

export function FileDiffView({
  mode = 'pinned',
  projectId,
  sessionId,
  followSessionId,
  followProjectId,
  followSessionTitle,
  path,
  preferSession = false,
  outsideProject = false,
  scope,
  onScopeChange,
  onSelectPath,
  onOpenFile,
  onSendComment,
  embeddedInDialog = false,
  embeddedInFileTab = false,
  commentOpen: commentOpenProp,
  onCommentOpenChange,
  onPinFile,
  diffLoad: injectedLoad,
}: FileDiffViewProps) {
  const { t } = useLingui();
  const resolvedMode = mode ?? 'pinned';
  const effectiveSessionId = resolvedMode === 'follow' ? followSessionId : sessionId;
  const effectiveProjectId = resolvedMode === 'follow' ? (followProjectId ?? projectId) : projectId;
  const live = useSessionLiveOutputs(effectiveSessionId);
  const items = live?.items ?? [];
  const editingPaths = live?.editingPaths ?? [];
  const effectivePath = path;
  const effectivePreferSession = preferSession || Boolean(effectiveSessionId);

  const internalLoad = useFileDiffLoad({
    projectId: injectedLoad ? '' : (effectiveProjectId ?? ''),
    sessionId: effectiveSessionId,
    path: injectedLoad ? undefined : effectivePath,
    preferSession: effectivePreferSession,
    outsideProject,
    scope,
  });
  const diffLoad = injectedLoad ?? internalLoad;
  const { current, requestedScope, setScopeChoice, setSide, setRevision } = diffLoad;
  const diff = current?.diff;

  const pathKnown = useMemo(() => (
    effectivePath !== undefined
    && (items.some((item) => item.path === effectivePath) || editingPaths.includes(effectivePath))
  ), [effectivePath, items, editingPaths]);

  useEffect(() => {
    if (resolvedMode !== 'follow' || !effectiveSessionId) return;
    if (effectivePath && pathKnown) return;
    const auto = editingPaths[0] ?? items[0]?.path;
    if (auto && auto !== effectivePath) onSelectPath?.(auto, effectiveSessionId);
  }, [resolvedMode, effectiveSessionId, effectivePath, pathKnown, editingPaths, items, onSelectPath]);

  const filePicker = useMemo((): FilePickerEntry[] => {
    const map = new Map<string, FilePickerEntry>();
    for (const item of items) map.set(item.path, { path: item.path, output: item, editing: editingPaths.includes(item.path) });
    for (const editPath of editingPaths) {
      if (!map.has(editPath)) map.set(editPath, { path: editPath, editing: true });
    }
    return [...map.values()];
  }, [items, editingPaths]);

  const overlapping = useOverlappingSessions(effectiveProjectId, effectivePath, effectiveSessionId);
  const [commentOpenInternal, setCommentOpenInternal] = useState(false);
  const commentOpen = commentOpenProp ?? commentOpenInternal;
  const setCommentOpen = onCommentOpenChange ?? setCommentOpenInternal;
  const [commentText, setCommentText] = useState('');

  const followEmpty = resolvedMode === 'follow' && !effectivePath && filePicker.length === 0 && editingPaths.length === 0;
  const loading = <div className="grid min-h-32 flex-1 place-items-center"><Spinner /></div>;
  const showScopeToggle = Boolean(effectivePath && diffLoad.canCompareWorkingTree && current?.snapshotAvailable);
  const showSideToggle = Boolean(effectivePath && current?.scope === 'git' && current.bothSides);

  const sendComment = () => {
    const text = commentText.trim();
    if (!text || !effectiveSessionId || !effectivePath) return;
    onSendComment?.(effectiveSessionId, `${effectivePath}: ${text}`);
    setCommentText('');
    setCommentOpen(false);
  };

  const diffBody = !current ? loading : current.error ? (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto px-5 pb-5">
      <p role="alert" className="text-sm text-fg-3 wrap-anywhere">{current.error}</p>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => setRevision((value) => value + 1)}>{t`Refresh`}</Button>
        {effectivePath && effectiveProjectId && onOpenFile && (
          <Button variant="ghost" size="sm" onClick={() => onOpenFile(effectiveProjectId, effectivePath)}>{t`Open`}</Button>
        )}
      </div>
    </div>
  ) : diff && !diff.binary && !diff.truncated && diff.before === diff.after
    ? <EmptyState title={t`No file differences`} />
    : (
      <div
        className={cn(
          'min-h-0 flex-1 overflow-auto',
          embeddedInDialog && 'mx-5 mb-5 rounded-card border border-line max-md:mx-3 max-md:mb-3',
        )}
      >
        <Suspense fallback={loading}>{diff && <MergeDiff diff={diff} />}</Suspense>
      </div>
    );

  if (followEmpty) {
    return <EmptyState title={t`暂无产出`} className="flex-1" />;
  }

  if (!effectiveProjectId) return null;

  const scopeSideControls = (
    <>
      {showScopeToggle && effectivePath && (
        <Segmented<DiffScope>
          size="xs"
          value={current?.scope ?? requestedScope}
          onChange={(next) => {
            setScopeChoice({ path: effectivePath, scope: next });
            onScopeChange?.(next);
          }}
          ariaLabel={t`对比范围`}
          options={[{ value: 'session', label: t`本会话` }, { value: 'git', label: t`工作区` }]}
        />
      )}
      {showSideToggle && effectivePath && (
        <Segmented<'unstaged' | 'staged'>
          size="xs"
          value={current?.staged ? 'staged' : 'unstaged'}
          onChange={(value) => setSide({ path: effectivePath, staged: value === 'staged' })}
          ariaLabel={t`Side`}
          options={[{ value: 'unstaged', label: t`Unstaged` }, { value: 'staged', label: t`Staged` }]}
        />
      )}
      {current?.externalEdits && (
        <Badge tone="warning"><Trans>期间含外部改动</Trans></Badge>
      )}
      {overlapping.length > 0 && (
        <Tip label={t`同一文件按连续段快照拆分归属`}>
          <Badge tone="warning"><Trans>与另一会话重叠</Trans></Badge>
        </Tip>
      )}
    </>
  );

  const showEmbeddedSecondary = embeddedInFileTab && Boolean(
    showScopeToggle || showSideToggle || current?.externalEdits || overlapping.length > 0,
  );

  const showFollowToolbar = !embeddedInDialog && !embeddedInFileTab && resolvedMode === 'follow';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {showEmbeddedSecondary && (
        <div className="flex h-8 shrink-0 items-center gap-2 edge-b px-3">
          {scopeSideControls}
        </div>
      )}

      {showFollowToolbar && (
        <div className="flex h-10 shrink-0 items-center gap-2 edge-b px-3">
          {followSessionTitle && (
            <span className="flex min-w-0 max-w-60 items-center gap-1.5 text-xs text-fg-3">
              <span className="shrink-0"><Trans>跟随</Trans></span>
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate font-medium text-fg-2">{followSessionTitle}</span>
            </span>
          )}
          {scopeSideControls}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {onPinFile && effectivePath && (
              <Tip label={t`在独立标签打开`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`在独立标签打开`}
                  onClick={() => onPinFile({
                    projectId: effectiveProjectId,
                    path: effectivePath,
                    sessionId: effectiveSessionId,
                    preferSession: effectivePreferSession,
                  })}
                >
                  <IconArrowUpRight />
                </Button>
              </Tip>
            )}
            {effectivePath && onOpenFile && (
              <Tip label={t`打开源码`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`打开源码`}
                  onClick={() => onOpenFile(effectiveProjectId, effectivePath)}
                >
                  <IconFileCode2 />
                </Button>
              </Tip>
            )}
            {onSendComment && effectiveSessionId && effectivePath && (
              <Tip label={t`批注并发给会话`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  className={cn(commentOpen && 'bg-active text-fg')}
                  aria-label={t`批注并发给会话`}
                  aria-pressed={commentOpen}
                  onClick={() => setCommentOpen(!commentOpen)}
                >
                  <IconMessageSquareText />
                </Button>
              </Tip>
            )}
          </div>
        </div>
      )}

      {!embeddedInFileTab && commentOpen && onSendComment && effectiveSessionId && effectivePath && (
        <div className="flex shrink-0 items-center gap-2 edge-b px-3 py-1.5">
          <Input
            value={commentText}
            onChange={(event) => setCommentText(event.target.value)}
            placeholder={t({ message: '批注', context: 'diff-review-comment' })}
            className="min-w-0 flex-1"
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); sendComment(); } }}
          />
          <Button size="xs" variant="primary" disabled={!commentText.trim()} onClick={sendComment} aria-label={t`发送`}>
            <IconSend />
          </Button>
        </div>
      )}

      {!embeddedInDialog && resolvedMode === 'follow' && filePicker.length > 1 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto edge-b px-3 py-1.5 scrollbar-none">
          {filePicker.map((entry) => {
            const { name } = splitPath(entry.path);
            const selected = entry.path === effectivePath;
            const output = entry.output;
            return (
              <button
                key={entry.path}
                type="button"
                onClick={() => onSelectPath?.(entry.path, effectiveSessionId)}
                className={cn(
                  'flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs',
                  selected ? 'border-line-strong bg-active text-fg' : 'border-line text-fg-3 hover:bg-hover hover:text-fg',
                )}
              >
                <FileIcon entry={{ kind: 'file', name }} className="size-3.5 shrink-0" />
                <span className="max-w-40 truncate font-mono">{name}</span>
                {entry.editing && <Spinner className="size-3 shrink-0" />}
                {output && !output.binary && output.added > 0 && <span className="tabular-nums text-[var(--diff-add-marker)]">+{output.added}</span>}
                {output && !output.binary && output.removed > 0 && <span className="tabular-nums text-[var(--diff-del-marker)]">−{output.removed}</span>}
              </button>
            );
          })}
        </div>
      )}

      {diffBody}
    </div>
  );
}

/**
 * Compares a file reached from a conversation's outputs: prefers this conversation's own exact net
 * snapshot diff when available, and lets the reader switch to the project's current Git diff.
 */
export function FileDiffDialog({
  projectId,
  sessionId,
  path,
  preferSession = false,
  outsideProject = false,
  onClose,
  onOpenPath,
}: {
  projectId: string;
  sessionId?: string;
  path?: string;
  preferSession?: boolean;
  outsideProject?: boolean;
  onClose: () => void;
  onOpenPath?: (path: string) => void;
}) {
  const { t } = useLingui();
  const diffLoad = useFileDiffLoad({ projectId, sessionId, path, preferSession, outsideProject });
  const { current, requestedScope, setScopeChoice, setSide, reset } = diffLoad;
  const diff = current?.diff;

  const close = () => {
    reset();
    onClose();
  };

  const showScopeToggle = Boolean(path && diffLoad.canCompareWorkingTree && current?.snapshotAvailable);
  const description = diff?.binary
    ? t`Binary file`
    : diff?.truncated
      ? t`Preview truncated`
      : current?.scope === 'session'
        ? current.externalEdits ? t`期间含外部改动` : t`本会话`
        : current?.staged ? t`Staged` : t`Working tree changes`;

  const scopeInHeader = (showScopeToggle || (current?.scope === 'git' && current.bothSides)) && path ? (
    <div className="flex flex-wrap items-center gap-2">
      {showScopeToggle && (
        <Segmented
          size="xs"
          value={current?.scope ?? requestedScope}
          onChange={(value) => setScopeChoice({ path, scope: value as DiffScope })}
          ariaLabel={t`对比范围`}
          options={[{ value: 'session', label: t`本会话` }, { value: 'git', label: t`工作区` }]}
        />
      )}
      {current?.scope === 'git' && current.bothSides && (
        <Segmented
          size="xs"
          value={current.staged ? 'staged' : 'unstaged'}
          onChange={(value) => setSide({ path, staged: value === 'staged' })}
          ariaLabel={t`Side`}
          options={[{ value: 'unstaged', label: t`Unstaged` }, { value: 'staged', label: t`Staged` }]}
        />
      )}
    </div>
  ) : null;

  return (
    <Dialog open={Boolean(path)} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent mobileFullscreen className="h-[min(820px,calc(100dvh-32px))] max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-1.5 font-mono text-base">
            <span className="min-w-0 truncate text-left [direction:rtl]"><bdi>{path}</bdi></span>
            {path && onOpenPath && (
              <Tip label={t`文件预览`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  className="shrink-0 text-fg-3 hover:text-fg max-md:size-10 no-hover:size-11"
                  aria-label={t`文件预览`}
                  onClick={() => { close(); onOpenPath(path); }}
                >
                  <IconArrowUpRight />
                </Button>
              </Tip>
            )}
            {path && (
              <OpenFileBesideButton
                file={{ projectId, sessionId, path, view: 'diff', preferSession, outsideProject, diffScope: current?.scope ?? requestedScope }}
                onOpened={close}
              />
            )}
          </DialogTitle>
          <DialogDescription className={(current?.bothSides || showScopeToggle) && diff && !diff.binary && !diff.truncated && !current?.externalEdits ? 'sr-only' : undefined}>
            {description}
          </DialogDescription>
          {scopeInHeader}
        </DialogHeader>
        {path ? (
          <FileDiffView
            projectId={projectId}
            sessionId={sessionId}
            path={path}
            preferSession={preferSession}
            outsideProject={outsideProject}
            embeddedInDialog
            diffLoad={diffLoad}
            onOpenFile={onOpenPath ? (pid, filePath) => { if (pid === projectId) { close(); onOpenPath(filePath); } } : undefined}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
