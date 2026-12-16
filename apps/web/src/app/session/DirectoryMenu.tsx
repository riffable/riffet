import { useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconCheck, IconChevronRight, IconFolder, IconFolderPlus, IconGitBranch } from '@/components/icons';
import { Tip } from '@/components/ui/tooltip';
import type { ProjectRecord } from '@/lib/api';
import { groupDirectoryProjects } from '@/lib/project-family';
import { serverOfObject } from '@/lib/server-routing';
import { cn } from '@/lib/utils';
import { byRecentUse, FavoriteStar, favoriteName, useFolderFavorites } from '../FolderFavorites';
import { ServerTag } from '../useServerLabel';

/** Worktrees shown per project before offering an inline "expand rest" row. */
const WORKTREE_PREVIEW_LIMIT = 5;

const rowClass = "flex min-h-11 w-full cursor-default items-center gap-2 rounded-menu-item px-3 py-2 text-left text-sm text-fg outline-none select-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-50 md:min-h-8 md:px-2 md:py-0 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-fg-3";
const separatorClass = '-mx-1 my-1 h-px bg-line max-md:-mx-2';
const labelClass = 'px-2 pb-1 pt-1.5 text-xs font-medium text-fg-3';

/** Shortens macOS and Linux home prefixes (including `/data00/home/<user>`) to `~` for compact rows. */
function compactPath(path: string): string {
  return path.replace(/^(\/Users\/[^/]+|(?:\/[^/]+)?\/home\/[^/]+|\/root)(?=\/|$)/, '~');
}

/**
 * The directory list a new session can start in. It lives on the composer, not on the way to it:
 * the sidebar's "new session" must stay a plain navigation step, since reaching the new-session
 * page is often all someone wanted.
 *
 * Isolation is offered here rather than as a switch on the composer because that is all it is:
 * a conversation runs where its directory points, so giving one a checkout to itself means
 * sending it to a different directory. Worktrees fold under their root project so automatic or
 * historical worktrees never bury regular projects; clicking a project picks its main checkout,
 * while its inline worktree badge expands its checkouts in place.
 *
 * This is the menu's contents, so the caller owns the trigger and the popover surface.
 */
export function DirectoryMenu({ directories, selectedProjectId, showServerTag = true, isolating, onSelectProject, onSelectNoProject, onChooseDirectory, onOpenDirectory, onCreateWorktree, onClose }: {
  directories: ProjectRecord[];
  selectedProjectId: string;
  /** False when the caller already narrowed `directories` to one server via the server pill. */
  showServerTag?: boolean;
  /** A worktree is being cut; the entry stays visible but cannot be triggered again. */
  isolating?: boolean;
  onSelectProject: (project: ProjectRecord) => void;
  onSelectNoProject?: () => void;
  /** Absent where only listed projects can be chosen, as is `onOpenDirectory`. */
  onChooseDirectory?: () => void;
  /** Opens a favorite folder in one step; the server stamps the favorite as used when it does. */
  onOpenDirectory?: (path: string) => void;
  onCreateWorktree?: () => void;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  const activeDirectories = useMemo(() => directories.filter((project) => !project.archivedAt), [directories]);
  const groups = useMemo(() => groupDirectoryProjects(activeDirectories), [activeDirectories]);
  // A favorite that is already a listed project would only repeat its row. Favorites are this server's folders.
  const folderFavorites = useFolderFavorites(undefined, Boolean(onOpenDirectory)).favorites;
  const favorites = useMemo(
    () => byRecentUse(folderFavorites.filter((favorite) => favorite.exists && !activeDirectories.some((project) => project.cwd === favorite.path && !serverOfObject(project.id)))),
    [folderFavorites, activeDirectories],
  );

  // If the current selection is a worktree, open its parent group automatically (and reveal all
  // entries if the active worktree sits past the preview limit).
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const group of groups) {
      if (group.worktrees.some((wt) => wt.id === selectedProjectId)) initial.add(group.project.id);
    }
    return initial;
  });
  const [showAllIds, setShowAllIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const group of groups) {
      const index = group.worktrees.findIndex((wt) => wt.id === selectedProjectId);
      if (index >= WORKTREE_PREVIEW_LIMIT) initial.add(group.project.id);
    }
    return initial;
  });

  const toggleGroup = (projectId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };
  const showAllWorktrees = (projectId: string) => {
    setShowAllIds((prev) => {
      const next = new Set(prev);
      next.add(projectId);
      return next;
    });
  };
  const runAndClose = (action: () => void) => {
    onClose?.();
    action();
  };

  return (
    <div className="flex flex-col">
      {onSelectNoProject && (
        <>
          <button type="button" onClick={() => runAndClose(onSelectNoProject)} className={rowClass}>
            <IconFolder className="size-4 text-fg-3" />
            <span className="min-w-0 flex-1">{t`不选择项目`}</span>
            <span className="grid size-4 shrink-0 place-items-center">{!selectedProjectId && <IconCheck className="size-4 text-fg" />}</span>
          </button>
          <div role="separator" className={separatorClass} />
        </>
      )}
      {onCreateWorktree && (
        <button type="button" disabled={isolating} onClick={() => runAndClose(onCreateWorktree)} className={rowClass}>
          <IconGitBranch />
          <span className="min-w-0 flex-1">{isolating ? t`正在创建 Worktree…` : t`新建 Worktree`}</span>
        </button>
      )}
      {onChooseDirectory && (
        <button type="button" onClick={() => runAndClose(onChooseDirectory)} className={rowClass}>
          <IconFolderPlus />
          <span className="min-w-0 flex-1">{t`选择其他目录…`}</span>
        </button>
      )}
      {(onCreateWorktree || onChooseDirectory) && <div role="separator" className={separatorClass} />}
      <div className={labelClass}>{t`在哪个目录新建？`}</div>
      {groups.map(({ project, worktrees }) => {
        const hasWorktrees = worktrees.length > 0;
        const expanded = hasWorktrees && expandedIds.has(project.id);
        const hasSelectedWorktree = hasWorktrees && worktrees.some((wt) => wt.id === selectedProjectId);
        const showingAll = showAllIds.has(project.id);
        const visibleWorktrees = showingAll ? worktrees : worktrees.slice(0, WORKTREE_PREVIEW_LIMIT);
        const remaining = worktrees.length - visibleWorktrees.length;
        const displayName = project.worktree?.branch ?? project.name;
        const shortPath = compactPath(project.cwd);

        return (
          <div key={project.id} className="flex flex-col">
            <div className="relative flex min-h-11 items-center rounded-menu-item transition-colors hover:bg-hover md:min-h-8">
              <Tip label={project.cwd}>
                <button
                  type="button"
                  onClick={() => runAndClose(() => onSelectProject(project))}
                  aria-label={displayName}
                  className="absolute inset-0 cursor-default rounded-menu-item outline-none focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-focus"
                />
              </Tip>
              <div className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-sm text-fg select-none md:px-2 md:py-0">
                {project.worktree
                  ? <IconGitBranch className="size-4 shrink-0 text-fg-3" />
                  : <IconFolder className="size-4 shrink-0 text-fg-3" />}
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="min-w-0 truncate">{displayName}</span>
                  {hasWorktrees && (
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-label={expanded ? t`收起 ${project.name} 的 Worktree` : t`展开 ${project.name} 的 Worktree`}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleGroup(project.id);
                      }}
                      className={cn(
                        'pointer-events-auto relative inline-flex h-7 shrink-0 items-center gap-0.5 rounded-small px-1.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus md:h-6',
                        hasSelectedWorktree && !expanded
                          ? 'bg-accent-soft text-fg hover:bg-active'
                          : expanded
                            ? 'bg-hover text-fg hover:bg-active'
                            : 'text-fg-3 hover:bg-active hover:text-fg',
                      )}
                    >
                      <IconGitBranch className="size-3 shrink-0" />
                      <span className="tabular-nums">{worktrees.length}</span>
                      <IconChevronRight className={cn('size-3 shrink-0 transition-transform duration-[var(--duration-fast)] ease-[var(--ease-standard)]', expanded && 'rotate-90')} />
                    </button>
                  )}
                </div>
                {showServerTag && <ServerTag objectId={project.id} className="max-w-20 shrink-0 truncate text-2xs text-fg-3" />}
                <span className="max-w-36 shrink-0 truncate text-right font-mono text-2xs text-fg-4">
                  {shortPath}
                </span>
                {/* The check keeps its box whether or not it is shown, so paths and checks stay aligned in one column. */}
                <span className="grid size-4 shrink-0 place-items-center">
                  {project.id === selectedProjectId && <IconCheck className="size-4 text-fg" />}
                </span>
              </div>
            </div>
            {expanded && (
              <div className="my-0.5 ml-5 flex flex-col gap-0.5 border-l border-line pl-1.5 md:ml-4">
                {visibleWorktrees.map((wt) => {
                  const branch = wt.worktree?.branch ?? wt.name;
                  const selected = wt.id === selectedProjectId;
                  return (
                    <Tip
                      key={wt.id}
                      label={
                        <span className="flex flex-col gap-0.5">
                          <span className="break-all font-mono">{branch}</span>
                          <span className="break-all font-mono text-2xs opacity-75">{wt.cwd}</span>
                        </span>
                      }
                    >
                      <button
                        type="button"
                        onClick={() => runAndClose(() => onSelectProject(wt))}
                        className={cn(rowClass, 'group/wt text-xs md:min-h-7')}
                      >
                        <IconGitBranch className={cn('size-3.5 shrink-0', selected ? 'text-fg-2' : 'text-fg-4')} />
                        <span className={cn('min-w-0 flex-1 truncate font-mono text-xs', selected ? 'font-medium text-fg' : 'text-fg-2 group-hover/wt:text-fg')}>
                          {branch}
                        </span>
                        <span className="grid size-4 shrink-0 place-items-center">
                          {selected && <IconCheck className="size-3.5 text-fg" />}
                        </span>
                      </button>
                    </Tip>
                  );
                })}
                {remaining > 0 && (
                  <button
                    type="button"
                    onClick={() => showAllWorktrees(project.id)}
                    className="flex min-h-11 w-full items-center rounded-menu-item px-3 text-left text-xs text-fg-3 transition-colors outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus md:min-h-7 md:px-2"
                  >
                    {t`展开其余 ${remaining} 个`}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
      {!groups.length && <div className="px-2 py-1.5 text-xs text-fg-3">{t`还没有目录`}</div>}
      {onOpenDirectory && favorites.length > 0 && (
        <>
          <div role="separator" className={separatorClass} />
          <div className={labelClass}>{t`收藏的目录`}</div>
          {favorites.map((favorite) => (
            <Tip key={favorite.id} label={favorite.path}>
              <button type="button" onClick={() => runAndClose(() => onOpenDirectory(favorite.path))} className={rowClass}>
                <FavoriteStar className="size-4" />
                <span className="min-w-0 flex-1 truncate">{favoriteName(favorite)}</span>
                <span className="max-w-36 shrink-0 truncate text-right font-mono text-2xs text-fg-4">{compactPath(favorite.path)}</span>
                <span className="size-4 shrink-0" />
              </button>
            </Tip>
          ))}
        </>
      )}
    </div>
  );
}
