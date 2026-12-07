import { memo, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconColumns2, IconFileCode2, IconGitCompare } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { FileIcon, splitPath } from '../panels/fileVisuals';
import { shortFileLabels } from '../session/toolView';
import { overlappingSessionsForPath, useSessionLiveOutputs } from './sessionLiveOutputs';

export interface SessionOutputPillProps {
  sessionId: string;
  projectId: string;
  /** Open a specific output file's net diff (defaults to side pane). */
  onOpenDiff: (path: string, preferSession: boolean, outsideProject: boolean) => void;
  /** Open the file itself in an editable file tab. */
  onOpenFile?: (path: string) => void;
  /** Open or focus the Follow Diff pane. */
  onOpenFollowDiff?: () => void;
}

const POPOVER_OUTPUT_LIMIT = 40;

export const SessionOutputPill = memo(function SessionOutputPill({
  sessionId,
  projectId,
  onOpenDiff,
  onOpenFile,
  onOpenFollowDiff,
}: SessionOutputPillProps) {
  const { t } = useLingui();
  const snapshot = useSessionLiveOutputs(sessionId);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const items = snapshot?.items ?? [];
  const editingPaths = snapshot?.editingPaths ?? [];
  const total = snapshot ? Math.max(snapshot.total, items.length) : 0;
  const effectiveProjectId = snapshot?.projectId || projectId;

  const { totalAdded, totalRemoved } = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const item of items) {
      if (item.binary) continue;
      added += item.added;
      removed += item.removed;
    }
    return { totalAdded: added, totalRemoved: removed };
  }, [items]);

  const itemByPath = useMemo(() => new Map(items.map((item) => [item.path, item])), [items]);
  const outputLabels = useMemo(() => shortFileLabels(items.map((item) => item.path)), [items]);
  const editingLabels = useMemo(() => shortFileLabels(editingPaths), [editingPaths]);

  if (items.length === 0 && editingPaths.length === 0) {
    return null;
  }

  const activeEditPath = editingPaths[0];
  const activeEditName = activeEditPath ? splitPath(activeEditPath).name || activeEditPath : '';
  const shownOutputs = expanded ? items : items.slice(0, POPOVER_OUTPUT_LIMIT);
  const hiddenOutputs = items.length - shownOutputs.length;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setExpanded(false);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          // Quiet, like the header's other controls: no rim or fill of its own until hovered or open.
          className="inline-flex h-7 max-w-60 shrink-0 items-center gap-1.5 rounded-control px-2 text-xs text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus data-[state=open]:bg-hover data-[state=open]:text-fg"
        >
          {activeEditPath ? (
            <>
              <Spinner className="size-3 shrink-0 text-accent" />
              <span className="min-w-0 truncate font-mono text-xs text-fg">{activeEditName}</span>
              {total > 0 && (
                <span className="shrink-0 tabular-nums">· {total}</span>
              )}
            </>
          ) : (
            <>
              <IconGitCompare className="size-3.5 shrink-0" aria-hidden />
              <span className="shrink-0 tabular-nums">{t`${total} 个文件`}</span>
              {(totalAdded > 0 || totalRemoved > 0) && (
                <span className="flex shrink-0 items-center gap-1 tabular-nums">
                  {totalAdded > 0 && <span className="text-[var(--diff-add-marker)]">+{totalAdded}</span>}
                  {totalRemoved > 0 && <span className="text-[var(--diff-del-marker)]">−{totalRemoved}</span>}
                </span>
              )}
            </>
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" className="w-80 rounded-menu bg-popover p-0">
        <div className="flex max-h-96 flex-col overflow-y-auto p-1.5">
          {editingPaths.length > 0 && (
            <section className={cn(items.length > 0 && 'mb-1 border-b border-line pb-1.5')}>
              <div className="px-2 py-1 text-2xs font-medium text-fg-4">
                <Trans>正在修改</Trans>
              </div>
              <ul className="flex flex-col">
                {editingPaths.map((path, index) => {
                  const existing = itemByPath.get(path);
                  const label = editingLabels[index] ?? (splitPath(path).name || path);
                  const overlaps = overlappingSessionsForPath(effectiveProjectId, path, sessionId);
                  return (
                    <li key={path}>
                      <Tip label={path} side="left">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            if (existing) {
                              onOpenDiff(path, existing.hasSnapshotDiff === true, existing.outsideProject === true);
                            } else if (onOpenFile) {
                              onOpenFile(path);
                            } else {
                              onOpenDiff(path, false, false);
                            }
                          }}
                          className="flex h-7 w-full min-w-0 items-center gap-2 rounded-menu-item px-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                        >
                          <span className="grid w-4 shrink-0 place-items-center">
                            <Spinner className="size-3 text-accent" />
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{label}</span>
                          {overlaps.length > 0 && (
                            <StatusDot tone="warning" label={t`与另一会话重叠`} />
                          )}
                        </button>
                      </Tip>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {items.length > 0 && (
            <section>
              <div className="flex items-center justify-between px-2 py-1 text-2xs font-medium text-fg-4">
                <span><Trans>产出</Trans></span>
                {total > 1 && <span className="tabular-nums">{t`${total} 个文件`}</span>}
              </div>
              <ul className="flex flex-col">
                {shownOutputs.map((output, index) => {
                  const name = splitPath(output.path).name || output.path;
                  const label = outputLabels[index] ?? name;
                  const status = output.status ?? (output.created ? 'created' : 'modified');
                  const overlaps = overlappingSessionsForPath(effectiveProjectId, output.path, sessionId);
                  return (
                    <li
                      key={output.path}
                      className="group/row flex h-7 min-w-0 items-center gap-1 rounded-menu-item px-2 transition-colors hover:bg-hover"
                    >
                      <Tip label={overlaps.length > 0 ? `${output.path} · ${t`与另一会话重叠`}` : output.path} side="left">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onOpenDiff(output.path, output.hasSnapshotDiff === true, output.outsideProject === true);
                          }}
                          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-menu-item text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
                        >
                          <span className="grid w-4 shrink-0 place-items-center">
                            <FileIcon entry={{ kind: 'file', name }} className="size-3.5 text-fg-4" />
                          </span>
                          <span
                            className={cn(
                              'min-w-0 flex-1 truncate font-mono text-xs text-fg-2 group-hover/row:text-fg',
                              status === 'deleted' && 'line-through text-fg-4',
                            )}
                          >
                            {label}
                          </span>
                          {overlaps.length > 0 && (
                            <StatusDot tone="warning" label={t`与另一会话重叠`} />
                          )}
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
                            {status === 'created' ? <span className="font-sans text-fg-4"><Trans>新建</Trans></span> : null}
                            {status === 'deleted' ? <span className="font-sans text-fg-4"><Trans>已删除</Trans></span> : null}
                            {output.binary ? <span className="font-sans text-fg-4"><Trans>二进制</Trans></span> : null}
                            {!output.binary && output.added > 0 && (
                              <span className="text-[var(--diff-add-marker)]">+{output.added}</span>
                            )}
                            {!output.binary && output.removed > 0 && (
                              <span className="text-[var(--diff-del-marker)]">−{output.removed}</span>
                            )}
                          </span>
                        </button>
                      </Tip>
                      {onOpenFile && status !== 'deleted' && (
                        <Tip label={t`打开源码`}>
                          <Button
                            size="icon-xs"
                            variant="quiet"
                            aria-label={t`打开源码`}
                            className="size-5 shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 no-hover:opacity-100"
                            onClick={(event) => {
                              event.stopPropagation();
                              setOpen(false);
                              onOpenFile(output.path);
                            }}
                          >
                            <IconFileCode2 className="size-3" />
                          </Button>
                        </Tip>
                      )}
                    </li>
                  );
                })}
              </ul>
              {items.length > POPOVER_OUTPUT_LIMIT && (
                <button
                  type="button"
                  onClick={() => setExpanded((value) => !value)}
                  className="flex h-7 w-full items-center rounded-menu-item pl-8 pr-2 text-left text-2xs text-fg-4 transition-colors hover:bg-hover hover:text-fg-3"
                >
                  {expanded ? <Trans>收起</Trans> : <Trans>还有 {hiddenOutputs} 个文件</Trans>}
                </button>
              )}
            </section>
          )}
        </div>

        {onOpenFollowDiff && (
          <div className="border-t border-line p-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 text-xs text-fg-2 hover:text-fg"
              onClick={() => {
                setOpen(false);
                onOpenFollowDiff();
              }}
            >
              <IconColumns2 className="size-3.5 text-fg-3" />
              <Trans>并排跟随会话改动</Trans>
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});
