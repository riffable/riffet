import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type SyntheticEvent } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Notice } from '@/components/ui/notice';
import { IconArchive, IconArchiveRestore, IconArrowUp, IconBookmarkFilled, IconChevronRight, IconCodebase, IconColumns2, IconEllipsis, IconExternalLink, IconEyeOff, IconFolderClosed, IconFolderOpen, IconFolderPlus, IconInbox, IconLink, IconList, IconListFilter, IconPanelLeft, IconMessageCirclePlus, IconPencilLine, IconPin, IconPinOff, IconPlus, IconSearch, IconSettings2, IconSquareKanban, IconSquarePen, IconSquareTerminal, IconTag, IconTrash2, IconX } from '@/components/icons';
import { isDoneUnseen, WORK_ITEM_STATUSES, type AgentMember, type LinkedTeamMember, type NativeBackendCatalogEntry, type Session, type WorkItemStatus } from '@contracts';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { SearchField } from '@/components/ui/search-field';
import { BrandMark } from '@/components/BrandMark';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, MenuSub } from '@/components/ui/dropdown-menu';
import { ListRow, rowConceal, rowReveal } from '@/components/ui/list-row';
import { SortableList } from '@/components/ui/sortable-list';
import type { CouncilAttention } from './state/councilStore';
import { Tip } from '@/components/ui/tooltip';
import { api, apiFor, type ProjectRecord } from '@/lib/api';
import { usePluginUpdateIds } from '@/lib/plugins';
import { serverOfObject } from '@/lib/server-routing';
import { ServerTag, useServerBadge } from './useServerLabel';
import { errorMessage } from '@/lib/errors';
import { toast } from '@/lib/toast';
import { cn, isJustNow, readStored, relativeTime, writeStored } from '@/lib/utils';
import { createSidebarMatcher, isAssistantProject, matchesSidebarProject, matchesSidebarSession, sessionsOfMember, sortSidebarProjectGroups, summarizeProjectGroup, type ProjectGroupSummary } from '@/lib/project-family';
import { isActiveSession, sessionActivityAt, sortSessionsByActivity } from '@/lib/session-order';
import { SessionHoverCard, useHoverCard } from './SessionHoverCard';
import { canToggleCallListed, inSidebarServerScope, type useSidebarSessions } from './useSidebarSessions';
import { useLocale } from '@/lib/i18n';
import { useShortcutHint } from './shortcuts';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { useListWindow } from '@/lib/use-list-window';
import { useDeletionLoading } from './SessionDeletion';
import { useHeld } from './session/sessionLayout';
import { sameItems, useStable } from './session/stable';
import { useLists, useStores, useWorkItems } from './state/stores';
import { useServerAvailability } from './state/serverAvailability';
import { ServerAction } from './ServerAvailability';
import { SIDEBAR_DESTINATION_META, WEB_SIDEBAR_DESTINATIONS, type WebSidebarDestination } from './sidebarDestinations';
import { openLinkedPage } from './openLinkedPage';
import { SidebarServerPicker } from './ServerMenu';
import { SidebarDestinationRows, sidebarNavRow } from './SidebarDestinationRows';
import { useSidebarPinned, useTeamMemberOrder } from './useSidebarPinned';
import type { ViewEntry } from '@/plugins/catalog';
import { viewIcon } from '@/plugins/viewIcons';
import { useTabs } from './tabs/useTabs';
import type { SettingsSection } from './settings/settingsSections';
import { SidebarUpdateButton } from './SidebarUpdateButton';
import { SidebarSettingsButton, SidebarUserMenu } from './SidebarUserMenu';
import { StatusIcon, useStatusLabel } from './work-items/parts';
import { moveTeamMemberToTop, reorderTeamMembers, sortTeamMembers } from './work-items/assistant';
import { MemberAvatar } from './team/MemberAvatar';

export type EntityAction = 'rename' | 'tags' | 'archive' | 'pin';
export type SessionAction = EntityAction | 'delete' | 'work-item' | 'listed';

interface Props {
  projects: ProjectRecord[];
  sessions: Session[];
  sessionList: ReturnType<typeof useSidebarSessions>;
  selectedProjectId: string;
  selectedSessionId: string;
  backend?: NativeBackendCatalogEntry;
  onSelectProject: (project: ProjectRecord) => void;
  onSelectNoProject?: () => void;
  /** [keep] is a ⌘/Ctrl-click: the conversation opens as a kept tab. */
  onSelectSession: (session: Session, keep?: boolean) => void;
  onNewSession: () => void;
  onAddProject: () => void;
  onProjectAction: (project: ProjectRecord, action: EntityAction) => void;
  onSessionAction: (session: Session, action: SessionAction) => void;
  /** Opens settings, on `section` when given. */
  onOpenSettings: (section?: SettingsSection) => void;
  /** Opens the settings page that picks which destinations are rows and which sit under 更多. */
  onCustomizeSidebar: () => void;
  /** Opens settings on the personal info page. */
  onOpenProfile: () => void;
  /** Standalone Inbox page (`/inbox`) and its unread/pending count shown on the footer avatar. */
  onOpenInbox?: () => void;
  onUserMenuOpenChange?: (open: boolean) => void;
  inboxCount?: number;
  onOpenStats: () => void;
  /** 任务 (docs/TASK-BOARD.md); absent on a server without work items. */
  onOpenTasks?: () => void;
  /** What the 任务 inbox holds, shown at the end of its row. */
  tasksCount?: number;
  tasksActive?: boolean;
  /** Standing team members on this server (docs/TEAM.md). */
  teamMembers?: AgentMember[];
  activeMemberId?: string;
  onSelectMember?: (member: AgentMember) => void;
  onLinkedMember?: (serverId: string, member: LinkedTeamMember, history?: Session[]) => void;
  onNewMemberSession?: (member: AgentMember) => void;
  onCreateMember?: () => void;
  onEditMember?: (member: AgentMember) => void;
  onDeleteMember?: (member: AgentMember) => void;
  onOpenCollaborations?: () => void;
  collaborationsActive?: boolean;
  onOpenAutomations: () => void;
  onOpenCouncil?: () => void;
  councilActive?: boolean;
  /** What the 模型协作 row marks, as the 个人助理 row marks its conversation: one running, or one settled since last read. */
  councilState?: CouncilAttention;
  onOpenMarks: () => void;
  onOpenMail?: () => void;
  mailLabel?: string;
  mailActive?: boolean;
  onOpenCode?: () => void;
  codeLabel?: string;
  codeActive?: boolean;
  onOpenExtensions: () => void;
  onOpenPlugins: () => void;
  pluginsActive?: boolean;
  /** Top-level (`location: 'main'`) plugin views offered in the sidebar or 更多 menu. */
  mainViews?: readonly ViewEntry[];
  activeMainViewId?: string;
  onOpenMainView?: (viewId: string) => void;
  onOpenSearch: (initial?: { query?: string; mode?: 'title' | 'content' }) => void;
  statsActive?: boolean;
  automationsActive?: boolean;
  marksActive?: boolean;
  extensionsActive?: boolean;
  onCollapse?: () => void;
  /** Offered while a collapsed sidebar is peeking over the conversation: keeps it open. */
  onPin?: () => void;
  onClose?: () => void;
  /**
   * Set while these lists are the local copy rather than the server's current answer. `syncing` is
   * the normal first paint after a reload and only tints the host button, since the answer usually
   * lands before anyone reads a banner; `offline` means the server could not be reached, so the
   * reader is told the list may be out of date instead of being shown it as fact.
   */
  stale?: { mode: 'syncing' | 'offline'; savedAt: number };
}

const COLLAPSED_KEY = 'riffet.collapsedProjects';
const TEAM_COLLAPSED_KEY = 'riffet.teamCollapsed';
const EXPANDED_MEMBERS_KEY = 'riffet.expandedMembers';
const LAYOUT_KEY = 'riffet.sidebarLayout';
const SORT_KEY = 'riffet.sidebarSort';
const SESSION_GROUP_LIMIT = 5;

/** Sorted groups keep every pinned or active conversation visible, along with the open one. */
function visibleSessionGroup(sessions: Session[], selectedId: string, expanded: boolean) {
  const limit = Math.max(SESSION_GROUP_LIMIT, sessions.filter((session) => session.pinnedAt || isActiveSession(session)).length);
  if (expanded || sessions.length <= limit) return { shown: sessions, limit };
  const shown = sessions.slice(0, limit);
  const current = selectedId && sessions.find((session) => session.id === selectedId);
  if (current && !shown.includes(current)) shown.push(current);
  return { shown, limit };
}

type SidebarLayout = 'project' | 'time';
/** 按标签页顺序 orders the pinned conversations as the tab bar's pinned zone does. */
type SidebarSort = 'activity' | 'tabs';
export function timeBucket(session: Session, now: Date): string {
  if (session.pinnedAt) return i18n._(msg`置顶`);
  if (isActiveSession(session)) return i18n._(msg({ message: '进行中', context: 'workbench-session-status-active' }));
  const at = new Date(sessionActivityAt(session));
  if (Number.isNaN(at.getTime())) return i18n._(msg`更早`);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  if (at.getTime() >= today) return i18n._(msg`今天`);
  if (at.getTime() >= today - day) return i18n._(msg`昨天`);
  if (at.getTime() >= today - 6 * day) return i18n._(msg`近 7 天`);
  if (at.getTime() >= today - 29 * day) return i18n._(msg`近 30 天`);
  return i18n._(msg`更早`);
}

/** "离线 · 显示 5 分钟前保存的列表"; an age under a minute reads as 刚刚 rather than 0 分钟. */
function offlineLabel(savedAt: number): string {
  if (!savedAt) return i18n._(msg`离线 · 显示上次保存的列表`);
  const age = relativeTime(new Date(savedAt).toISOString());
  return isJustNow(new Date(savedAt).toISOString()) ? i18n._(msg`离线 · 显示刚刚保存的列表`) : i18n._(msg`离线 · 显示 ${age} 前保存的列表`);
}

/**
 * Leading status slot of a conversation row. One mark occupies the 16px icon column so titles stay
 * vertically aligned with the sidebar's navigation labels: terminal hold, running (task ring turns
 * in place of a separate spinner), waiting, unread, or the task's status ring.
 */
function SessionIndicator({ session, mobile, selected, taskStatus, suppressTip = false }: { session: Session; mobile: boolean; selected: boolean; taskStatus?: WorkItemStatus; suppressTip?: boolean }) {
  const { t } = useLingui();
  const running = session.state === 'running' || session.state === 'starting';
  // Finished while nobody looked; the open conversation is being read. A failure once read is shown
  // in the conversation itself, so the row drops its mark like any other read one.
  const unread = !selected && isDoneUnseen(session);
  if (session.terminalHold) return <Tip label={t`在终端中`} disabled={suppressTip}><span role="img" aria-label={t`在终端中`} className="inline-flex text-fg-3"><IconSquareTerminal className="size-3.5" /></span></Tip>;
  if (running) {
    if (taskStatus) return <StatusIcon status={taskStatus} running />;
    return mobile
      ? <><Spinner className="size-3.5 text-fg-3" /><span className="sr-only">{t`运行中`}</span></>
      : <Tip label={t`运行中`} disabled={suppressTip}><span role="img" aria-label={t`运行中`} className="inline-flex"><Spinner className="size-3 text-fg-3" /></span></Tip>;
  }
  if (session.state === 'waiting') {
    return mobile
      ? <StatusDot tone="warning" shape="ring" pulse label={t`等待处理`} className="size-2" />
      : <StatusDot tone="warning" label={t`等待处理`} />;
  }
  if (unread && session.state === 'failed') return <StatusDot tone="danger" label={t`运行失败`} className={mobile ? 'size-2' : undefined} />;
  if (unread) return <StatusDot tone="accent" label={t`未读`} className={mobile ? 'size-2' : undefined} />;
  if (taskStatus) return <StatusIcon status={taskStatus} />;
  return null;
}

/** The 模型协作 row's mark: the same marks a conversation row uses, for the collaborations as a whole. */
function CouncilIndicator({ state, mobile, selected }: { state: CouncilAttention; mobile: boolean; selected: boolean }) {
  const { t } = useLingui();
  if (state === 'running') {
    return mobile
      ? <><Spinner className="size-3.5 text-fg-3" /><span className="sr-only">{t`运行中`}</span></>
      : <Tip label={t`运行中`}><span role="img" aria-label={t`运行中`} className="inline-flex"><Spinner className="size-3 text-fg-3" /></span></Tip>;
  }
  // The page itself lists which one settled; on it the row needs no mark.
  if (selected) return null;
  if (state === 'waiting') return <StatusDot tone="warning" label={t`等待处理`} className={mobile ? 'size-2' : undefined} />;
  if (state === 'failed') return <StatusDot tone="danger" label={t`运行失败`} className={mobile ? 'size-2' : undefined} />;
  return <StatusDot tone="accent" label={t`未读`} className={mobile ? 'size-2' : undefined} />;
}

/** A `role="button"` row answers Enter and Space like a native button; keys pressed on the controls inside it stay theirs. */
function activateOnKey(event: KeyboardEvent<HTMLElement>, run: () => void): void {
  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  run();
}

/**
 * A member row's tools sit on a navigation row, not a list item: they take the list header's weight
 * (smaller glyph, `fg-4`, color-only hover) so three of them do not outweigh the name.
 */
const quietRowTool = 'grid size-6 shrink-0 place-items-center rounded-small text-fg-4 transition-colors hover:text-fg-2 data-[state=open]:text-fg-2';

// With actions, ListRow puts the leading inset on the trigger inside the row.
const desktopRowInsets = 'pr-2 [&>[data-row-trigger]]:pl-2';

function RowMenu({ children, label, quiet = false }: { children: ReactNode; label: string; quiet?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="icon-sm" variant="quiet" aria-label={label} onClick={(event) => event.stopPropagation()} className={quiet ? 'size-6 rounded-small text-fg-4 hover:bg-transparent hover:text-fg-2 data-[state=open]:bg-transparent data-[state=open]:text-fg-2' : undefined}>
          <IconEllipsis className={quiet ? 'size-3.5' : undefined} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-44" onClick={(event) => event.stopPropagation()}>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A task conversation's 修改状态 ▸, in place of 转为任务. Absent until the task is loaded. */
function TaskStatusSub({ workItemId, status, disabled }: { workItemId: string; status: WorkItemStatus; disabled: boolean }) {
  const { t } = useLingui();
  const { workItems } = useStores();
  const statusLabel = useStatusLabel();
  return (
    <MenuSub disabled={disabled} icon={<StatusIcon status={status} className="size-4" />} label={t`修改状态`} value={statusLabel(status)}>
      <DropdownMenuRadioGroup value={status} onValueChange={(value) => { if (value !== status) void workItems.update(workItemId, { status: value as WorkItemStatus }); }}>
        {WORK_ITEM_STATUSES.map((entry) => <Fragment key={entry}>{entry === 'watching' && <DropdownMenuSeparator />}<DropdownMenuRadioItem value={entry}><StatusIcon status={entry} className="size-4" />{statusLabel(entry)}</DropdownMenuRadioItem></Fragment>)}
      </DropdownMenuRadioGroup>
    </MenuSub>
  );
}

/**
 * One conversation row. It takes plain values and the sidebar's stable callbacks, so a list update
 * re-renders only the rows whose conversation (or label) actually changed.
 */
export const SessionRow = memo(function SessionRow({ session, selected, mobile, hideServer, projectName, time, marked, member, hideTags, canToggleListed, onSelect, onAction, onHover }: {
  session: Session;
  selected: boolean;
  mobile: boolean;
  /** Set in the time layout, where conversations of different projects share one list. */
  projectName?: string;
  hideServer?: boolean;
  /** Member conversations stay on their member's page, outside workspace panes and tabs. */
  member?: boolean;
  /** Recomputed by the sidebar on each render, so the label ages with it as it always did. */
  time: string;
  /** Shows the bookmark beside a conversation that has a saved reply. */
  marked?: boolean;
  /** Quick chats are listed without the tag action the sidebar's conversations carry. */
  hideTags?: boolean;
  /** True for an unpinned ordinary `agent_call` session whose caller is still live. */
  canToggleListed?: boolean;
  onSelect: (session: Session, keep?: boolean) => void;
  onAction: (session: Session, action: SessionAction) => void;
  onHover?: (node: HTMLElement | undefined, session: Session) => void;
}) {
  const { t } = useLingui();
  const { tabs, workspace } = useStores();
  const canOpenInWorkspace = !member && !mobile && !session.archivedAt;
  const tabsOn = useTabs((state) => canOpenInWorkspace && state.style !== 'off');
  const kept = useTabs((state) => tabsOn && state.tabs.some((tab) => tab.sessionId === session.id && !tab.preview));
  const deletable = useLists((state) => state.sessionDelete);
  const deleting = useDeletionLoading(session.id);
  const taskStatus = useWorkItems((state) => session.workItemId ? state.summaries?.find((entry) => entry.id === session.workItemId)?.status : undefined);
  // Remote conversations carry a quiet link icon with 1 peer, or its short alias when 2+ peers exist.
  const server = useServerBadge(session.id);
  const serverOffline = useServerAvailability({ objectId: session.id }).offline;
  const place = projectName;
  const title = member ? (session.displayTitle ?? session.title) || t`未命名会话` : session.title;
  return (
    <ListRow
      onPointerEnter={!mobile ? (event) => { if (place) measurePlace(event); onHover?.(event.currentTarget, session); } : undefined}
      onPointerLeave={!mobile && onHover ? () => onHover(undefined, session) : undefined}
      onPointerDown={!mobile && onHover ? () => onHover(undefined, session) : undefined}
      onFocus={place && !mobile ? measurePlace : undefined}
      onClick={(event) => {
        if (canOpenInWorkspace && event.altKey) {
          workspace.openSession(session.id, { split: true, keep: true });
          return;
        }
        onSelect(session, !member && (event.metaKey || event.ctrlKey));
      }}
      selected={selected}
      aria-current={selected ? 'page' : undefined}
      leading={<SessionIndicator session={session} mobile={mobile} selected={selected} taskStatus={taskStatus} suppressTip={!mobile} />}
      className={cn('cursor-default', mobile ? 'text-fg hover:text-fg' : desktopRowInsets, member && !selected && 'text-fg-3', session.archivedAt && 'opacity-60')}
      // Decoration, not controls: in `actions` a click on them would stay theirs and never open the row.
      trailing={<>
      {member && session.pinnedAt && <IconPin aria-label={t`置顶`} className="size-3 shrink-0 text-fg-4" />}
      {marked && <Tip label={t`已收藏`} disabled={mobile || Boolean(onHover)}><span role="img" aria-label={t`已收藏`} className="inline-flex shrink-0 text-accent"><IconBookmarkFilled className="size-3.5" /></span></Tip>}
      {server && (!hideServer || server.offline) && (
        <Tip label={server.label} disabled={mobile || Boolean(onHover)}>
          {server.multiPeer ? (
            <span aria-label={server.label} className={cn('max-w-16 shrink-0 truncate rounded bg-subtle px-1 py-px font-mono text-2xs', server.offline ? 'text-warning' : 'text-fg-4')}>
              {server.alias}
            </span>
          ) : (
            <span role="img" aria-label={server.label} className={cn('inline-flex shrink-0', server.offline ? 'text-warning' : 'text-fg-4')}>
              <IconLink className="size-3" />
            </span>
          )}
        </Tip>
      )}
      {/* A phone has no hover to reveal it by, so there the project name stays in the row. */}
      {place && mobile && <span className="max-w-[34%] shrink-0 truncate text-2xs text-fg-4">{place}</span>}
      </>}
      actions={<>
      {/* The time and the ⋯ button share one grid cell so the trigger keeps a stable box while
          the menu plays its exit animation. Toggling `display` here would collapse the popper
          anchor to 0×0 and make the closing menu jump to the viewport corner.
          Both must also stay clickable: an `opacity: 0` sibling creates a stacking context, which
          paints (and hit-tests) ABOVE in-flow content, so the faded time would swallow clicks on
          the ⋯ button. `z-10` keeps the actions on top and the faded time stops taking pointers.
          `items-center` is what centers the time: the cell is as tall as the 28px ⋯ button, and a
          stretched 16px line box would otherwise sit 6px above the row's center. */}
      <span className="grid shrink-0 items-center justify-items-end">
        <span className={cn('col-start-1 row-start-1 text-2xs tabular-nums', rowConceal, mobile ? 'text-fg-3 opacity-70' : session.state === 'waiting' ? 'text-warning' : 'text-fg-4')}>{!mobile && session.state === 'waiting' ? t({ message: '待确认', context: 'workbench-session-pending' }) : time}</span>
        <span className={cn('col-start-1 row-start-1 z-10 flex shrink-0', rowReveal)}>
        <RowMenu label={t`会话操作`}>
          <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'rename')}><IconPencilLine /><Trans>重命名</Trans></DropdownMenuItem>
          {!hideTags && <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'tags')}><IconTag /><Trans>编辑标签</Trans></DropdownMenuItem>}
          {!hideTags && session.workItemId && taskStatus && <TaskStatusSub workItemId={session.workItemId} status={taskStatus} disabled={serverOffline} />}
          {!hideTags && !session.workItemId && session.origin?.channel?.audience !== 'public' && (
            <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'work-item')}><IconSquareKanban /><Trans>转为任务</Trans></DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'pin')}>{session.pinnedAt ? <><IconPinOff /><Trans>取消置顶</Trans></> : <><IconPin /><Trans>置顶会话</Trans></>}</DropdownMenuItem>
          {canToggleListed && (
            <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'listed')}>
              {session.listed ? <><IconEyeOff /><Trans>移出会话列表</Trans></> : <><IconList /><Trans>加入会话列表</Trans></>}
            </DropdownMenuItem>
          )}
          {canOpenInWorkspace && (
            <DropdownMenuItem onSelect={() => workspace.openSession(session.id, { split: true, keep: true })}><IconColumns2 /><Trans>并排打开</Trans></DropdownMenuItem>
          )}
          {tabsOn && (kept
            ? <DropdownMenuItem onSelect={() => tabs.close(session.id)}><IconX /><Trans>移出标签栏</Trans></DropdownMenuItem>
            : <DropdownMenuItem onSelect={() => tabs.add(session.id)}><IconPlus /><Trans>加入标签栏</Trans></DropdownMenuItem>)}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'archive')}>{session.archivedAt ? <><IconArchiveRestore /><Trans context="workbench-restore-session">恢复会话</Trans></> : <><IconArchive /><Trans>归档会话</Trans></>}</DropdownMenuItem>
          {deletable && <DropdownMenuItem variant="danger" disabled={deleting || serverOffline} onSelect={() => onAction(session, 'delete')}><IconTrash2 /><Trans>删除…</Trans></DropdownMenuItem>}
        </RowMenu>
        </span>
      </span>
      </>}
    >
      {place && !mobile ? (
        // The project name comes with ⋯ and lies over the title's end, which fades out under it:
        // nothing moves, so the title keeps the whole row at rest and does not jump on hover.
        <span className="relative block">
          <span className={cn('block truncate', placeMask)}>{title}</span>
          <span data-row-place className={cn('absolute inset-y-0 right-0 flex max-w-28 items-center pl-1 text-2xs text-fg-4', rowReveal)}>
            <span className="truncate">{place}</span>
          </span>
        </span>
      ) : title}
    </ListRow>
  );
});

/** Fades the title's end under the revealed project name, whose width `measurePlace` reads as the row is reached. */
const placeMask = '[--place-fade:linear-gradient(to_left,transparent_var(--place-w,0px),#000_calc(var(--place-w,0px)+16px))] group-hover/row:[mask-image:var(--place-fade)] group-focus-visible/row:[mask-image:var(--place-fade)] group-has-[:focus-visible]/row:[mask-image:var(--place-fade)] group-has-[[data-state=open]]/row:[mask-image:var(--place-fade)]';

/** Read on hover or focus rather than on mount, so a long list does no layout work for it. */
function measurePlace(event: SyntheticEvent<HTMLElement>) {
  const place = event.currentTarget.querySelector<HTMLElement>('[data-row-place]');
  place?.parentElement?.style.setProperty('--place-w', `${place.offsetWidth}px`);
}

/** One project header row; checks its own server availability so offline write actions disable cleanly. */
const ProjectRow = memo(function ProjectRow({ project, open, activeProject, mobile, hideServer, summary, onToggle, onOpenProject, onNewSession, onProjectAction }: {
  project: ProjectRecord;
  open: boolean;
  activeProject: boolean;
  hideServer?: boolean;
  mobile: boolean;
  summary: ProjectGroupSummary;
  onToggle: (projectId: string) => void;
  onOpenProject: (project: ProjectRecord) => void;
  onNewSession: (project: ProjectRecord) => void;
  onProjectAction: (project: ProjectRecord, action: EntityAction) => void;
}) {
  const { t } = useLingui();
  const serverOffline = useServerAvailability({ objectId: project.id }).offline;
  const collapsedStatus = !open ? (
    summary.waitingCount > 0 ? (
      <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-warning">
        <StatusDot tone="warning" label={t`等待处理`} />
        {summary.waitingCount > 1 && <span>{summary.waitingCount}</span>}
      </span>
    ) : summary.runningCount > 0 ? (
      <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-fg-3">
        <span role="img" aria-label={t`运行中`} className="inline-flex"><Spinner className="size-3 text-fg-3" /></span>
        {summary.runningCount > 1 && <span>{summary.runningCount}</span>}
      </span>
    ) : summary.unreadCount > 0 ? (
      <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-accent">
        <StatusDot tone="accent" label={t`未读`} />
        {summary.unreadCount > 1 && <span>{summary.unreadCount}</span>}
      </span>
    ) : null
  ) : null;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={open}
      onClick={() => onToggle(project.id)}
      onKeyDown={(event) => activateOnKey(event, () => onToggle(project.id))}
      className={cn(
        'group/row flex h-8 cursor-default items-center gap-2 rounded-control outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus no-hover:min-h-11',
        mobile ? cn('px-2.5 text-sm text-fg-2', activeProject && 'bg-active text-fg') : cn('px-2 text-xs font-medium text-fg-3 hover:text-fg-2', activeProject && 'bg-active text-fg hover:text-fg'),
        project.archivedAt && 'opacity-60',
      )}
    >
      <span aria-hidden className={cn('relative grid size-4 shrink-0 place-items-center', mobile ? 'text-fg-3' : 'text-fg-4')}>
        <span className="transition-opacity group-hover/row:opacity-0">{open ? <IconFolderOpen className={mobile ? 'size-4' : 'size-3.5'} /> : <IconFolderClosed className={mobile ? 'size-4' : 'size-3.5'} />}</span>
        <IconChevronRight className={cn('absolute size-3.5 opacity-0 transition-[opacity,transform] group-hover/row:opacity-100', open && 'rotate-90')} />
      </span>
      <span className={cn('min-w-0 flex-1 truncate', mobile && 'font-medium')}>{project.name}</span>
      {project.pinnedAt && <IconPin aria-hidden className="size-3 shrink-0 text-fg-4" />}
      {(!hideServer || serverOffline) && <ServerTag objectId={project.id} className="max-w-[40%] shrink-0 truncate font-normal text-fg-4" />}
      {collapsedStatus && <span className="hidden shrink-0 items-center no-hover:inline-flex">{collapsedStatus}</span>}
      <span className="grid shrink-0 items-center justify-items-end" onClick={(event) => event.stopPropagation()}>
        {collapsedStatus && (
          <span className={cn('col-start-1 row-start-1 flex items-center no-hover:hidden', rowConceal)}>
            {collapsedStatus}
          </span>
        )}
        <span className={cn('col-start-1 row-start-1 z-10 flex shrink-0 items-center gap-0.5', rowReveal)}>
          {!project.system && (
            <RowMenu label={t`项目操作`}>
              <DropdownMenuItem onSelect={() => onOpenProject(project)}><IconFolderOpen /><Trans>打开项目主页</Trans></DropdownMenuItem>
              <DropdownMenuItem disabled={serverOffline} onSelect={() => onProjectAction(project, 'pin')}>{project.pinnedAt ? <><IconPinOff /><Trans>取消置顶</Trans></> : <><IconPin /><Trans>置顶项目</Trans></>}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={serverOffline} onSelect={() => onProjectAction(project, 'rename')}><IconPencilLine /><Trans>重命名</Trans></DropdownMenuItem>
              <DropdownMenuItem disabled={serverOffline} onSelect={() => onProjectAction(project, 'tags')}><IconTag /><Trans>编辑标签</Trans></DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={serverOffline} onSelect={() => onProjectAction(project, 'archive')}>{project.archivedAt ? <><IconArchiveRestore /><Trans>恢复项目</Trans></> : <><IconArchive /><Trans>归档项目</Trans></>}</DropdownMenuItem>
            </RowMenu>
          )}
          <Tip label={t`在此目录新建会话`}><Button type="button" size="icon-sm" variant="quiet" aria-label={t`在“${project.name}”中新建会话`} onClick={(event) => { event.stopPropagation(); onNewSession(project); }}><IconPlus /></Button></Tip>
        </span>
      </span>
    </div>
  );
});

/** Shows the rest of a cut-off conversation list (`hidden` of them), or without `hidden` cuts it back. */
function FoldRow({ hidden, mobile, onClick }: { hidden?: number; mobile: boolean; onClick: () => void }) {
  const hiddenCount = hidden ?? 0;
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn('flex h-7 w-full items-center gap-2 rounded-control text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2', mobile ? 'px-2.5' : 'px-2')}
    >
      <span className="grid size-4 shrink-0 place-items-center text-fg-4">
        {hiddenCount ? <IconEllipsis className="size-3.5" /> : <IconChevronRight className="-rotate-90 size-3.5" />}
      </span>
      <span>{hiddenCount ? <Trans>展开其余 {hiddenCount} 个会话</Trans> : <Trans>收起历史会话</Trans>}</span>
    </button>
  );
}

/** One line of the sidebar's conversation section. */
type SidebarEntry =
  | { kind: 'label'; key: string; label: string }
  | { kind: 'session'; key: string; session: Session; project?: ProjectRecord }
  | { kind: 'project'; key: string; project: ProjectRecord; open: boolean; forceOpen: boolean; spaced: boolean; summary: ProjectGroupSummary }
  | { kind: 'more'; key: string; projectId: string; hidden: number }
  | { kind: 'less'; key: string; projectId: string }
  | { kind: 'empty'; key: string };

export function Sidebar(props: Props) {
  const { t } = useLingui();
  const sidebarHint = useShortcutHint('toggleSidebar');
  const searchHint = useShortcutHint('search');
  // `timeBucket` reads the active catalog directly, so the timeline must recompute on a switch.
  const locale = useLocale();
  const { projects, sessions, selectedProjectId, selectedSessionId } = props;
  // The phone drawer keeps its own established look; the desktop restyle stops at the breakpoint.
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const hover = useHoverCard<Session>({ disabled: mobile });
  const { rows: filteredRows, tags, includesEntry, visibleProjects, peerServers, selfServerId, serverFilter, setServerFilter,
    showArchived, setShowArchived, filterTag, setFilterTag, unreadOnly, setUnreadOnly, activeOnly, setActiveOnly } = props.sessionList;
  // Selection can admit a hidden row. If it didn't, keep the sorted buckets and their measurements.
  const rows = useStable(filteredRows, sameItems);
  const hasLinkedServers = peerServers.length > 0;
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const needle = query.trim();
  const searchVisible = searchOpen || query.length > 0;
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);
  const toggleSearch = () => {
    if (searchVisible) {
      setQuery('');
      setSearchOpen(false);
    } else {
      setSearchOpen(true);
    }
  };
  const [layout, setLayoutState] = useState<SidebarLayout>(() => readStored(LAYOUT_KEY) === 'project' ? 'project' : 'time');
  const setLayout = (value: string) => {
    const next: SidebarLayout = value === 'time' ? 'time' : 'project';
    writeStored(LAYOUT_KEY, next);
    setLayoutState(next);
  };
  const tabStyle = useTabs((state) => state.style);
  const [storedSort, setStoredSort] = useState<SidebarSort>(() => readStored(SORT_KEY) === 'tabs' ? 'tabs' : 'activity');
  const setSort = (value: string) => {
    const next: SidebarSort = value === 'tabs' ? 'tabs' : 'activity';
    writeStored(SORT_KEY, next === 'tabs' ? next : undefined);
    setStoredSort(next);
  };
  // Without tabs there is no tab order to follow.
  const sort: SidebarSort = tabStyle === 'off' ? 'activity' : storedSort;
  const pinnedOrder = sort === 'tabs' ? 'rank' : 'time';
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readStored(COLLAPSED_KEY).split(',').filter(Boolean)));
  /** Ephemeral collapse overrides for projects temporarily expanded by an active inline filter. */
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(() => new Set());
  const [teamCollapsed, setTeamCollapsed] = useState(() => readStored(TEAM_COLLAPSED_KEY) === '1');
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [expandedMembers, setExpandedMembers] = useState<Set<string>>(() => new Set(readStored(EXPANDED_MEMBERS_KEY).split(',').filter(Boolean)));
  /** Members whose whole conversation list is shown, past the first few. */
  const [allMemberSessions, setAllMemberSessions] = useState<Set<string>>(() => new Set());
  useEffect(() => { setFilterCollapsed((current) => current.size ? new Set() : current); }, [needle]);

  const toggleMember = (id: string) => setExpandedMembers((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    writeStored(EXPANDED_MEMBERS_KEY, next.size ? [...next].join(',') : undefined);
    return next;
  });
  const toggleAllMemberSessions = (id: string) => setAllMemberSessions((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const toggleTeam = () => setTeamCollapsed((current) => {
    const next = !current;
    writeStored(TEAM_COLLAPSED_KEY, next ? '1' : undefined);
    return next;
  });

  const finePointer = useMediaQuery('(any-pointer: fine)');
  const { saved: teamOrder, save: saveTeamOrder, canEdit: canEditTeamOrder } = useTeamMemberOrder();
  const linkedTeams = useLists(state => state.linkedTeams);
  const linkedStatus = useLists(state => state.linkedStatus);
  const orderedTeam = useMemo(() => {
    const rows: { key: string; member: LinkedTeamMember; local?: AgentMember; serverId?: string; history: Session[] }[] = [];
    const scoped = sessions.filter(item => inSidebarServerScope(item, serverFilter, selfServerId));
    if (includesEntry) {
      for (const member of sortTeamMembers(props.teamMembers ?? [], teamOrder)) {
        rows.push({ key: member.id, member, local: member, history: sortSessionsByActivity(sessionsOfMember(member, scoped)) });
      }
    }
    for (const peer of peerServers) {
      if (serverFilter !== peer.id && serverFilter !== 'all' && serverFilter !== 'relevant') continue;
      for (const member of linkedTeams[peer.id] ?? []) {
        const history = sortSessionsByActivity(sessionsOfMember(member, scoped, peer.id));
        if (serverFilter === 'relevant' && !history.length) continue;
        rows.push({ key: `${peer.id}:${member.id}`, member, serverId: peer.id, history });
      }
    }
    return rows;
  }, [includesEntry, props.teamMembers, teamOrder, sessions, linkedTeams, serverFilter, selfServerId, peerServers]);
  const orderedTeamIds = useMemo(() => orderedTeam.map(row => row.key), [orderedTeam]);
  const teamById = useMemo(() => new Map(orderedTeam.map(row => [row.key, row])), [orderedTeam]);
  const localTeamOnly = orderedTeam.every(row => row.local);
  const canReorderTeam = localTeamOnly && !mobile && finePointer && canEditTeamOrder && orderedTeam.length > 1;
  const memberSessionById = useMemo(() => {
    const map = new Map<string, Session>();
    if (!orderedTeam.length) return map;
    const sessionsById = new Map(sessions.map((item) => [item.id, item]));
    const assistantProjectsById = new Map(projects.filter(isAssistantProject).map((project) => [project.id, project]));
    const membersByProjectId = new Map(orderedTeam.map(row => row.member).filter((member) => member.scope.kind !== 'project').map((member) => [member.projectId, member]));
    const waitingCallsByMemberId = new Map<string, Session>();
    for (const item of sessions) {
      if (item.archivedAt || item.state !== 'waiting' || item.agentMemberId || item.origin?.kind !== 'call' || !item.origin.sessionId) continue;
      const caller = sessionsById.get(item.origin.sessionId);
      if (!caller || !inSidebarServerScope(caller, serverFilter, selfServerId)) continue;
      const owner = serverOfObject(caller.id);
      if (owner !== serverOfObject(item.id)) continue;
      const project = assistantProjectsById.get(caller.projectId);
      const memberId = caller.agentMemberId ?? (project && (project.agentMemberId ?? membersByProjectId.get(project.id)?.id));
      if (!memberId) continue;
      const key = owner ? `${owner}:${memberId}` : memberId;
      if (!waitingCallsByMemberId.has(key)) waitingCallsByMemberId.set(key, item);
    }
    for (const { key, member, serverId } of orderedTeam) {
      const owned = sessions.filter(item => !item.archivedAt && serverOfObject(item.id) === serverId && item.origin?.kind !== 'room'
        && inSidebarServerScope(item, serverFilter, selfServerId) && (
          item.agentMemberId === member.id
          || (member.scope.kind !== 'project' && item.projectId === member.projectId && !item.agentMemberId && item.origin?.kind !== 'call')
        ));
      const current = owned.find(item => item.state === 'waiting') ?? waitingCallsByMemberId.get(key)
        ?? owned.find(item => item.state === 'running' || item.state === 'starting')
        ?? owned.find(isDoneUnseen) ?? sortSessionsByActivity(owned)[0];
      if (current) map.set(key, current);
    }
    return map;
  }, [orderedTeam, projects, sessions, serverFilter, selfServerId]);

  const toggleProject = useCallback((id: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    writeStored(COLLAPSED_KEY, [...next].join(','));
    return next;
  }), []);
  const toggleFilteredProject = useCallback((id: string) => setFilterCollapsed((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  }), []);

  const toggleShowAll = (id: string) => setExpandedProjects((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const selectedSidebarProjectId = layout === 'project' ? visibleProjects.get(selectedProjectId)?.id : undefined;
  const groupedSelection = layout === 'project' ? selectedSessionId : '';
  const scopedPeer = peerServers.find(item => item.id === serverFilter);
  const peerOffline = Boolean(scopedPeer && (!scopedPeer.online || linkedStatus[serverFilter] === 'offline'));
  const canStartSession = !peerOffline && Boolean(scopedPeer || selectedProjectId || props.onSelectNoProject || projects.some((project) => !project.system && !project.archivedAt));
  const groups = useMemo(() => {
    if (layout !== 'project') return [];
    const byProject = new Map<string, Session[]>();
    for (const session of rows) {
      const projectId = visibleProjects.get(session.projectId)?.id;
      if (!projectId) continue;
      const bucket = byProject.get(projectId) ?? [];
      bucket.push(session);
      byProject.set(projectId, bucket);
    }
    for (const [projectId, bucket] of byProject) byProject.set(projectId, sortSessionsByActivity(bucket, { pinned: pinnedOrder }));
    const rawGroups = [...new Set(visibleProjects.values())]
      .map((project) => ({ project, sessions: byProject.get(project.id) ?? [] }))
      .filter((group) => {
        // The shared selector already admitted these rows, including the open conversation.
        if (group.sessions.length) return true;
        if (filterTag || unreadOnly || activeOnly || group.project.system) return false;
        if (!hasLinkedServers || serverFilter === 'all') return true;
        const ownerServer = serverOfObject(group.project.id);
        if (serverFilter === 'local') return !ownerServer;
        if (serverFilter === 'relevant') return !ownerServer || group.project.id === selectedSidebarProjectId;
        return ownerServer === serverFilter;
      });
    const matcher = createSidebarMatcher(needle);
    const filteredGroups = matcher
      ? rawGroups.flatMap((group) => {
        if (matchesSidebarProject(group.project, matcher)) return [{ ...group, forceOpen: false }];
        const matched = group.sessions.filter((session) => matchesSidebarSession(session, matcher));
        return matched.length ? [{ project: group.project, sessions: matched, forceOpen: true }] : [];
      })
      : rawGroups.map((group) => ({ ...group, forceOpen: false }));
    const summarized = filteredGroups.map((group) => ({
      ...group,
      summary: summarizeProjectGroup(group.sessions),
    }));
    return sortSidebarProjectGroups(summarized);
  }, [layout, visibleProjects, rows, filterTag, unreadOnly, activeOnly, pinnedOrder, hasLinkedServers, serverFilter, selectedSidebarProjectId, needle]);

  const timeline = useMemo(() => {
    if (layout !== 'time') return [];
    const now = new Date();
    const matcher = createSidebarMatcher(needle);
    const filtered = matcher
      ? rows.filter((session) => matchesSidebarSession(session, matcher, visibleProjects.get(session.projectId)?.name))
      : rows;
    const buckets: { label: string; items: { session: Session; project: ProjectRecord }[] }[] = [];
    for (const session of sortSessionsByActivity(filtered, { pinned: pinnedOrder })) {
      const label = timeBucket(session, now);
      let bucket = buckets.at(-1);
      if (bucket?.label !== label) buckets.push(bucket = { label, items: [] });
      bucket.items.push({ session, project: visibleProjects.get(session.projectId)! });
    }
    return buckets;
  }, [layout, visibleProjects, rows, locale, pinnedOrder, needle]);

  const renderSession = (session: Session, project?: ProjectRecord) => (
    <SessionRow
      key={session.id}
      session={session}
      selected={session.id === selectedSessionId}
      mobile={mobile}
      hideServer={!includesEntry || layout === 'project'}
      projectName={project?.name}
      time={relativeTime(sessionActivityAt(session))}
      canToggleListed={canToggleCallListed(session, sessions, projects)}
      onSelect={props.onSelectSession}
      onAction={props.onSessionAction}
      onHover={hover.onHover}
    />
  );

  // One flat list of what the section shows, so a long one mounts only what is near the viewport.
  const entries = useMemo<SidebarEntry[]>(() => {
    const list: SidebarEntry[] = [];
    if (layout === 'time') {
      timeline.forEach((bucket) => {
        list.push({ kind: 'label', key: `label:${bucket.label}`, label: bucket.label });
        for (const { session, project } of bucket.items) list.push({ kind: 'session', key: session.id, session, project });
      });
      return list;
    }
    groups.forEach(({ project, sessions: sessionsOfProject, forceOpen, summary }, index) => {
      const open = forceOpen ? !filterCollapsed.has(project.id) : !collapsed.has(project.id);
      const selectedUnread = groupedSelection && sessionsOfProject.some((session) => session.id === groupedSelection && isDoneUnseen(session));
      const adjustedSummary = selectedUnread && summary.unreadCount > 0 ? { ...summary, unreadCount: summary.unreadCount - 1 } : summary;
      list.push({ kind: 'project', key: `project:${project.id}`, project, open, forceOpen, spaced: index > 0 && !mobile, summary: adjustedSummary });
      if (!open) return;
      const expanded = Boolean(needle) || expandedProjects.has(project.id);
      const { shown, limit } = visibleSessionGroup(sessionsOfProject, groupedSelection, expanded);
      for (const session of shown) list.push({ kind: 'session', key: session.id, session });
      const hidden = sessionsOfProject.length - shown.length;
      if (hidden > 0) list.push({ kind: 'more', key: `more:${project.id}`, projectId: project.id, hidden });
      if (!needle && sessionsOfProject.length > limit && expanded) list.push({ kind: 'less', key: `less:${project.id}`, projectId: project.id });
      if (!sessionsOfProject.length) list.push({ kind: 'empty', key: `empty:${project.id}` });
    });
    return list;
  }, [layout, timeline, groups, collapsed, filterCollapsed, expandedProjects, groupedSelection, mobile, needle]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingFocusKeyRef = useRef<string | null>(null);
  const kindOf = useCallback((index: number) => {
    const entry = entries[index]!;
    return entry.kind === 'project' && entry.spaced ? 'project-spaced' : entry.kind;
  }, [entries]);
  const estimate = useCallback((kind: string) => ({ session: mobile ? 45 : 33, label: 29, project: mobile ? 45 : 33, 'project-spaced': 41 } as Record<string, number>)[kind] ?? 29, [mobile]);
  const listWindow = useListWindow({ count: entries.length, kindOf, estimate, scroller: scrollRef, list: listRef });

  const focusEntry = useCallback((index: number) => {
    const entry = listRef.current?.querySelector(`[data-sidebar-index="${index}"]`);
    const row = entry?.querySelector<HTMLElement>(':scope > [role="button"], [data-row-trigger]');
    if (row) {
      pendingFocusKeyRef.current = null;
      row.focus();
      row.scrollIntoView({ block: 'nearest' });
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const pendingKey = pendingFocusKeyRef.current;
    if (!pendingKey) return;
    const index = entries.findIndex((entry) => entry.key === pendingKey);
    if (index < 0) { pendingFocusKeyRef.current = null; return; }
    if (focusEntry(index)) return;
    // Once the index is mounted inside the virtual window without a focusable row, drop the request.
    if (index >= listWindow.from && index < listWindow.to) pendingFocusKeyRef.current = null;
  }, [listWindow.from, listWindow.to, entries, focusEntry]);

  const handleNavKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (mobile || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== '/') return;
    const target = event.target as HTMLElement | null;
    if (!target || !event.currentTarget.contains(target)) return;
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="menuitem"]')) return;
    event.preventDefault();
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  };

  const handleScrollKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (mobile || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    if (!target || !event.currentTarget.contains(target)) return;
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="menuitem"], [data-sidebar-team]')) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (target !== event.currentTarget && !listRef.current?.contains(target)) return;
      const currentWrapper = target.closest<HTMLElement>('[data-sidebar-index]');
      const currentIndex = currentWrapper ? Number(currentWrapper.dataset.sidebarIndex) : -1;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      let nextIndex = -1;
      if (currentIndex < 0) {
        const start = delta > 0 ? 0 : entries.length - 1;
        for (let i = start; i >= 0 && i < entries.length; i += delta) {
          const kind = entries[i]?.kind;
          if (kind === 'session' || kind === 'project') { nextIndex = i; break; }
        }
      } else {
        for (let i = currentIndex + delta; i >= 0 && i < entries.length; i += delta) {
          const kind = entries[i]?.kind;
          if (kind === 'session' || kind === 'project') { nextIndex = i; break; }
        }
      }
      if (nextIndex < 0) return;
      event.preventDefault();
      listWindow.reveal(nextIndex);
      if (!focusEntry(nextIndex)) pendingFocusKeyRef.current = entries[nextIndex]!.key;
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const currentWrapper = target.closest<HTMLElement>('[data-sidebar-index]');
      if (!currentWrapper || target !== currentWrapper.firstElementChild) return;
      const currentIndex = Number(currentWrapper.dataset.sidebarIndex);
      const entry = entries[currentIndex];
      if (!entry || entry.kind !== 'project') return;
      if (event.key === 'ArrowLeft' && entry.open) {
        event.preventDefault();
        if (entry.forceOpen) toggleFilteredProject(entry.project.id); else toggleProject(entry.project.id);
      } else if (event.key === 'ArrowRight' && !entry.open) {
        event.preventDefault();
        if (entry.forceOpen) toggleFilteredProject(entry.project.id); else toggleProject(entry.project.id);
      }
    }
  };

  const openProjectNewSession = useCallback((project: ProjectRecord) => {
    if (project.system === 'task-workspace') props.onSelectNoProject?.();
    else props.onSelectProject(project);
  }, [props.onSelectNoProject, props.onSelectProject]);

  const renderEntry = (entry: SidebarEntry) => {
    switch (entry.kind) {
      case 'label':
        return <div className={cn('flex h-7 items-end px-2 pb-1 font-medium', mobile ? 'text-xs text-fg-3' : 'text-2xs text-fg-4')}>{entry.label}</div>;
      case 'session':
        return renderSession(entry.session, entry.project);
      case 'more':
        return <FoldRow hidden={entry.hidden} mobile={mobile} onClick={() => toggleShowAll(entry.projectId)} />;
      case 'less':
        return <FoldRow mobile={mobile} onClick={() => toggleShowAll(entry.projectId)} />;
      case 'empty':
        return <div className="flex h-7 items-center pl-8 text-xs text-fg-3"><Trans>暂无会话</Trans></div>;
      case 'project': {
        const { project, open, forceOpen, summary } = entry;
        return (
          <ProjectRow
            hideServer={!includesEntry}
            project={project}
            open={open}
            activeProject={project.id === selectedSidebarProjectId && !selectedSessionId}
            mobile={mobile}
            summary={summary}
            onToggle={forceOpen ? toggleFilteredProject : toggleProject}
            onOpenProject={props.onSelectProject}
            onNewSession={openProjectNewSession}
            onProjectAction={props.onProjectAction}
          />
        );
      }
    }
  };

  const owner = useLists((state) => state.owner);
  const createMember = peerOffline ? undefined : includesEntry ? props.onCreateMember : linkedTeams[serverFilter]
    ? () => void openLinkedPage(serverFilter, 'member') : undefined;
  const markAllSeen = async () => {
    const requests: Promise<unknown>[] = [];
    if (includesEntry) {
      requests.push(api.markAllSessionsSeen());
    }
    const targets = peerServers.filter((peer) => peer.online && linkedStatus[peer.id] !== 'offline'
      && (serverFilter === 'all' || serverFilter === 'relevant' || serverFilter === peer.id));
    if (targets.length) {
      const idsByServer = new Map<string, string[]>(targets.map((peer) => [peer.id, []]));
      // Only sessions shared with this workbench. Each peer's assistant and quick chats stay private to it.
      for (const session of sessions) {
        if (!inSidebarServerScope(session, serverFilter, selfServerId)) continue;
        const serverId = serverOfObject(session.id);
        if (serverId) idsByServer.get(serverId)?.push(session.id);
      }
      for (const [serverId, ids] of idsByServer) {
        if (ids.length) requests.push(apiFor(serverId).markSessionsSeen(ids));
      }
    }
    await Promise.all(requests);
  };
  const { saved, save, canEdit } = useSidebarPinned();
  const pluginUpdates = usePluginUpdateIds().size;
  const mainViews = props.mainViews ?? [];
  const mainViewMap = useMemo(() => new Map(mainViews.map((view) => [view.id, view])), [mainViews]);
  const destinations: Partial<Record<WebSidebarDestination, { open: () => void; active?: boolean | undefined; trailing?: ReactNode }>> = {
    ...(!includesEntry || props.onOpenTasks ? { tasks: {
      open: props.onOpenTasks ?? (() => void openLinkedPage(serverFilter, 'tasks')), active: props.tasksActive,
      trailing: props.tasksCount ? <span className="ml-auto text-2xs tabular-nums text-fg-4">{props.tasksCount}</span> : null,
    } } : {}),
    ...(props.onOpenCollaborations ? { collaborations: { open: props.onOpenCollaborations, active: props.collaborationsActive } } : {}),
    automations: { open: props.onOpenAutomations, active: props.automationsActive },
    ...(props.onOpenCouncil ? { council: {
      open: props.onOpenCouncil, active: props.councilActive,
      trailing: props.councilState && <span className="ml-auto inline-flex"><CouncilIndicator state={props.councilState} mobile={mobile} selected={Boolean(props.councilActive)} /></span>,
    } } : {}),
    marks: { open: props.onOpenMarks, active: props.marksActive },
    plugins: {
      open: props.onOpenPlugins, active: props.pluginsActive,
      trailing: pluginUpdates ? <span className="ml-auto inline-flex items-center gap-1 text-2xs tabular-nums text-fg-4"><IconArrowUp className="size-3" /><span className="sr-only"><Trans>有更新</Trans></span>{pluginUpdates}</span> : null,
    },
    extensions: { open: props.onOpenExtensions, active: props.extensionsActive },
    stats: { open: props.onOpenStats, active: props.statsActive },
  };
  const offeredIds: string[] = [
    ...WEB_SIDEBAR_DESTINATIONS.filter((id) => destinations[id]),
    ...(props.onOpenMail ? ['mail'] : []),
    ...(props.onOpenCode ? ['code'] : []),
    ...(props.onOpenMainView ? mainViews.map((view) => view.id) : []),
  ];
  const destinationOf = (id: string) => {
    if (id === 'mail' && props.onOpenMail) {
      return { icon: IconInbox, label: props.mailLabel || t`邮箱`, open: props.onOpenMail, active: props.mailActive, trailing: undefined };
    }
    if (id === 'code' && props.onOpenCode) {
      return { icon: IconCodebase, label: props.codeLabel || t`代码`, open: props.onOpenCode, active: props.codeActive, trailing: undefined };
    }
    if (id in SIDEBAR_DESTINATION_META) {
      const meta = SIDEBAR_DESTINATION_META[id as WebSidebarDestination];
      const entry = destinations[id as WebSidebarDestination]!;
      if (!includesEntry) {
        return { icon: meta.icon, label: t(meta.label), open: () => void openLinkedPage(serverFilter, id as WebSidebarDestination),
          active: false, trailing: <IconExternalLink className="ml-auto size-3 shrink-0 text-fg-4" /> };
      }
      return { icon: meta.icon, label: t(meta.label), open: entry.open, active: entry.active, trailing: entry.trailing };
    }
    const view = mainViewMap.get(id)!;
    return { icon: viewIcon(view), label: view.title, open: () => props.onOpenMainView?.(view.id), active: props.activeMainViewId === view.id, trailing: undefined };
  };
  const { lists } = useStores();
  const offlineBanner = props.stale?.mode === 'offline' && (
    <Notice
      tone="warning"
      className="mx-2 mb-1 items-center gap-2 px-2.5 py-1.5 text-xs"
      action={
        <Button size="xs" variant="quiet" className="h-5 shrink-0 px-1.5 text-warning hover:bg-warning/15 hover:text-warning" onClick={() => lists.retryConnection()}>
          <Trans>重试</Trans>
        </Button>
      }
    >
      {offlineLabel(props.stale.savedAt)}
    </Notice>
  );
  // A network blip folds the banner away; it keeps its text until it has.
  const heldOfflineBanner = useHeld(offlineBanner);
  const bootError = useLists((state) => !state.bootUnreachable ? state.bootError : '');
  const bootErrorBanner = !offlineBanner && bootError && (
    <Notice
      tone="danger"
      role="alert"
      className="mx-2 mb-1 items-center gap-2 px-2.5 py-1.5 text-xs"
      action={
        <Button size="xs" variant="quiet" className="h-5 shrink-0 px-1.5 text-danger hover:bg-danger/15 hover:text-danger" onClick={() => lists.retryConnection()}>
          <Trans>重试</Trans>
        </Button>
      }
    >
      {bootError}
    </Notice>
  );
  const heldBootErrorBanner = useHeld(bootErrorBanner);
  // Over an unencrypted connection this browser's page and cookie can be read and replaced on the way (docs/TRANSPORT-SECURITY.md §4).
  const insecure = useLists((state) => state.access?.secure === false ? (state.access.capabilities.includes('chat') ? 'chat' : 'read') : undefined);
  const insecureBanner = insecure && (
    <Notice tone="warning" className="mx-2 mb-1 items-center gap-2 px-2.5 py-1.5 text-xs">{insecure === 'read' ? t`未加密连接，只能查看` : t`未加密连接`}</Notice>
  );

  const serverFiltered = hasLinkedServers && serverFilter !== 'relevant';
  const activeFilterCount = Number(activeOnly) + Number(unreadOnly) + Number(showArchived) + Number(Boolean(filterTag));
  const emptyMessage = (needle || filterTag || serverFiltered || showArchived || (unreadOnly && activeOnly))
    ? t`没有匹配的结果`
    : unreadOnly
      ? t`没有未读会话`
      : activeOnly
        ? t`没有进行中的会话`
        : layout === 'time' ? t`还没有会话` : t`还没有项目`;

  return (
    <nav onKeyDown={handleNavKeyDown} className={cn('mobile-sidebar @container/sidebar flex h-full min-h-0 w-full flex-col', mobile ? 'bg-canvas' : 'bg-transparent')} aria-label={t`工作区导航`}>
      <div data-touch-bar className={cn('flex shrink-0 items-center gap-2', mobile ? 'h-12 px-3' : 'h-13 pl-4 pr-2')}>
        <BrandMark className="size-5 shrink-0 text-fg" />
        <span className={cn('text-base font-semibold tracking-tight text-fg', hasLinkedServers && (serverFilter === 'local' || !includesEntry) && '@max-3xs/sidebar:hidden')}>Riffet</span>
        <div className="ml-auto flex min-w-0 items-center">
          {hasLinkedServers && <SidebarServerPicker peers={peerServers} value={serverFilter} onChange={setServerFilter} manage={() => props.onOpenSettings('links')} />}
          <Tip label={t`搜索内容`} kbd={searchHint}><Button size="icon-sm" variant="quiet" aria-label={t`搜索内容`} onClick={() => props.onOpenSearch()}><IconSearch /></Button></Tip>
          {props.onCollapse && <Tip label={t`收起侧边栏`} kbd={sidebarHint}><Button size="icon-sm" variant="quiet" aria-label={t`收起侧边栏`} onClick={props.onCollapse}><IconPanelLeft /></Button></Tip>}
          {props.onPin && <Tip label={t`固定侧边栏`} kbd={sidebarHint}><Button size="icon-sm" variant="quiet" aria-label={t`固定侧边栏`} onClick={props.onPin}><IconPanelLeft /></Button></Tip>}
          {props.onClose && <Button size="icon-sm" variant="quiet" aria-label={t`关闭侧边栏`} onClick={props.onClose}><IconX /></Button>}
        </div>
      </div>

      <div data-primary-nav className={cn('flex flex-col px-2', mobile ? 'gap-0 pb-1' : 'max-h-3/5 gap-px pb-2 [&>button]:shrink-0')}>
        {/* New Session is a page, not a dialog: it opens the selected directory's empty composer and
            the directory itself is chosen there, on the composer (see ProjectHome), so that clicking
            "new session" never intercepts someone who only wanted to reach that page. */}
        {mobile ? (
          <button type="button" onClick={props.onNewSession} disabled={!canStartSession} className={cn(sidebarNavRow(true), 'disabled:opacity-50')}>
            <IconMessageCirclePlus className="size-4 text-fg-2" /><Trans context="workbench-sidebar-new-action">新建会话</Trans>
          </button>
        ) : (
          <button type="button" onClick={props.onNewSession} disabled={!canStartSession} className={cn(sidebarNavRow(false), 'disabled:opacity-50')}>
            <IconSquarePen className="size-4 shrink-0" /><Trans context="workbench-sidebar-new-action">新会话</Trans>
          </button>
        )}
        <SidebarDestinationRows mobile={mobile} saved={saved} save={canEdit ? save : undefined} offered={offeredIds}
          destinationOf={destinationOf} onCustomize={props.onCustomizeSidebar} />
      </div>

      <Collapse open={Boolean(offlineBanner)}>{heldOfflineBanner}</Collapse>
      <Collapse open={Boolean(bootErrorBanner)}>{heldBootErrorBanner}</Collapse>
      {insecureBanner}

      <div ref={scrollRef} onScroll={hover.hideNow} onKeyDown={handleScrollKeyDown} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {(includesEntry || linkedTeams[serverFilter]) && props.onSelectMember && (
          <div data-sidebar-team className="mb-1">
            <div data-touch-row className={cn('group/team flex items-center px-2', mobile ? 'h-8 pt-1' : 'mt-1 h-7')}>
              <button
                type="button"
                aria-expanded={!teamCollapsed}
                onClick={toggleTeam}
                className={cn('flex items-center gap-1 font-medium transition-colors hover:text-fg-2', mobile ? 'text-xs text-fg-3' : 'text-2xs text-fg-4')}
              >
                <span><Trans>团队</Trans></span>
                <IconChevronRight className={cn('size-3 shrink-0 transition-transform duration-[var(--duration-fast)]', !teamCollapsed && 'rotate-90')} />
              </button>
              {createMember && (
                <div className={cn('ml-auto flex items-center gap-0.5', orderedTeam.length > 0 && 'opacity-0 transition-opacity group-hover/team:opacity-100 focus-within:opacity-100 no-hover:opacity-100')}>
                  <ServerAction>
                    {({ offline }) => (
                      <Tip label={t`新建成员`} disabled={offline}>
                        <button type="button" aria-label={t`新建成员`} disabled={offline} onClick={createMember} className="grid size-6 place-items-center rounded-small text-fg-3 hover:bg-hover hover:text-fg disabled:opacity-50">
                          <IconPlus className="size-3.5" />
                        </button>
                      </Tip>
                    )}
                  </ServerAction>
                </div>
              )}
            </div>
            <Collapse open={!teamCollapsed}>
              <div className="flex flex-col gap-px">
                {orderedTeam.length === 0 ? createMember && (
                  <ServerAction>{({ offline }) => (
                    <ListRow disabled={offline} onClick={createMember} leading={<IconPlus className="size-3.5" />} className={cn('cursor-default select-none text-fg-3', !mobile && 'px-2')}><Trans>新建成员</Trans></ListRow>
                  )}</ServerAction>
                ) : (
                <SortableList
                  ids={orderedTeamIds}
                  drag="row"
                  variant="inset"
                  disabled={!canReorderTeam}
                  label={(id) => teamById.get(id)?.member.name ?? id}
                  onReorder={(nextIds) => { if (canReorderTeam) saveTeamOrder(current => reorderTeamMembers(current, nextIds)); }}
                >
                  {(id) => {
                    const { member, local, serverId, history: memberSessions } = teamById.get(id)!;
                    const offline = Boolean(serverId && (linkedStatus[serverId] === 'offline' || !peerServers.find(peer => peer.id === serverId)?.online));
                    const start = () => serverId ? props.onLinkedMember?.(serverId, member) : local && props.onNewMemberSession?.(local);
                    const select = () => serverId ? props.onLinkedMember?.(serverId, member, memberSessions) : local && props.onSelectMember?.(local);
                    const expanded = memberSessions.length > 0 && expandedMembers.has(id);
                    const showAll = allMemberSessions.has(id);
                    const { shown, limit } = visibleSessionGroup(memberSessions, selectedSessionId, showAll);
                    // With its conversations listed, the open one is marked there rather than on the member.
                    const selected = (local ? props.activeMemberId === id : memberSessions.some(item => item.id === selectedSessionId)) && !(expanded && shown.some((item) => item.id === selectedSessionId));
                    // A listed conversation carries its own mark; the member row keeps only what is not listed (a call it started).
                    const memberSession = memberSessionById.get(id);
                    const status = memberSession && !(expanded && memberSessions.includes(memberSession))
                      ? <SessionIndicator session={memberSession} mobile={mobile} selected={memberSession.id === selectedSessionId} />
                      : undefined;
                    const isFirst = orderedTeamIds[0] === id;
                    const chevron = memberSessions.length > 0 && (
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-label={expanded ? t`收起会话` : t`展开会话`}
                        onClick={() => toggleMember(id)}
                        className={quietRowTool}
                      >
                        <IconChevronRight className={cn('size-3 transition-transform duration-[var(--duration-fast)]', expanded && 'rotate-90')} />
                      </button>
                    );
                    return (
                      <>
                      <ListRow
                        selected={selected}
                        aria-current={selected ? 'page' : undefined}
                        disabled={offline && !memberSessions.length}
                        onClick={select}
                        leading={<MemberAvatar member={member} serverId={serverId} size={18} className={cn('-mx-px', selected && 'text-fg')} />}
                        className={cn('cursor-default select-none', mobile ? 'text-fg hover:text-fg' : desktopRowInsets)}
                        actions={
                          <span data-sort-ignore className="flex shrink-0 items-center">
                            {status && <span className="hidden shrink-0 items-center no-hover:inline-flex">{status}</span>}
                            <span className="grid shrink-0 items-center justify-items-end">
                              {/* An expanded row keeps its chevron at rest, so the mark stands clear of it. */}
                              {status && <span className={cn('col-start-1 row-start-1 flex items-center no-hover:hidden', rowConceal, expanded && 'mr-7')}>{status}</span>}
                              {/* One node per tool in a fixed order: toggling only changes what shows, nothing moves. */}
                              <span className="col-start-1 row-start-1 z-10 flex shrink-0 items-center gap-0.5">
                                <span className={cn('flex items-center gap-0.5', rowReveal)}>
                                {!mobile && props.onNewMemberSession && (
                                  <Tip label={t`新会话`}>
                                    <button type="button" aria-label={t`新会话`} disabled={offline} onClick={start} className={quietRowTool}>
                                      <IconPlus className="size-3.5" />
                                    </button>
                                  </Tip>
                                )}
                                <RowMenu quiet label={t`成员操作`}>
                                  {mobile && props.onNewMemberSession && (
                                    <DropdownMenuItem disabled={offline} onSelect={start}><IconSquarePen /><Trans>新会话</Trans></DropdownMenuItem>
                                  )}
                                  {props.onEditMember && (
                                    <DropdownMenuItem onSelect={() => serverId ? void openLinkedPage(serverId, 'member', member.id) : local && props.onEditMember?.(local)}><IconSettings2 /><Trans>配置…</Trans></DropdownMenuItem>
                                  )}
                                  {localTeamOnly && canEditTeamOrder && !isFirst && (
                                    <DropdownMenuItem onSelect={() => saveTeamOrder((current) => moveTeamMemberToTop(current, orderedTeamIds, id))}>
                                      <IconArrowUp /><Trans>移到顶部</Trans>
                                    </DropdownMenuItem>
                                  )}
                                  {local && props.onDeleteMember && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem variant="danger" onSelect={() => props.onDeleteMember?.(local)}><IconTrash2 /><Trans>删除…</Trans></DropdownMenuItem>
                                    </>
                                  )}
                                </RowMenu>
                                </span>
                                {chevron && <span className={cn('flex', !expanded && rowReveal)}>{chevron}</span>}
                              </span>
                            </span>
                          </span>
                        }
                      >
                        {member.name}
                        {serverId && includesEntry && <ServerTag objectId={member.projectId} className="ml-1 text-2xs font-normal text-fg-4" />}
                      </ListRow>
                      <Collapse open={expanded}>
                        <div data-sort-ignore className="flex flex-col gap-px pt-px">
                          {shown.map((item) => (
                            <SessionRow
                              member hideServer
                              key={item.id}
                              session={item}
                              selected={item.id === selectedSessionId}
                              mobile={mobile}
                              time={relativeTime(sessionActivityAt(item))}
                              onSelect={props.onSelectSession}
                              onAction={props.onSessionAction}
                              onHover={hover.onHover}
                            />
                          ))}
                          {shown.length < memberSessions.length && (
                            <FoldRow hidden={memberSessions.length - shown.length} mobile={mobile} onClick={() => toggleAllMemberSessions(id)} />
                          )}
                          {showAll && memberSessions.length > limit && <FoldRow mobile={mobile} onClick={() => toggleAllMemberSessions(id)} />}
                        </div>
                      </Collapse>
                      </>
                    );
                  }}
                </SortableList>
                )}
              </div>
            </Collapse>
          </div>
        )}

        <div data-touch-row className={cn('flex items-center px-2', mobile ? 'h-8 pt-1' : 'mt-3 h-7')}>
          <span className={cn('font-medium', mobile ? 'text-xs text-fg-3' : 'text-2xs text-fg-4')}>{layout === 'project' ? t`项目` : t({ message: '会话', context: 'workbench-session-noun' })}</span>
          <div className="ml-auto flex items-center gap-0.5">
            <Tip label={t`筛选列表`} kbd="/">
              <button
                type="button"
                aria-label={t`筛选列表`}
                aria-pressed={searchVisible}
                onClick={toggleSearch}
                className={cn(
                  'grid size-6 place-items-center rounded-small transition-colors hover:bg-hover hover:text-fg',
                  searchVisible ? 'bg-active text-fg' : 'text-fg-4',
                )}
              >
                <IconSearch className="size-3.5" />
              </button>
            </Tip>
            <DropdownMenu>
              <Tip label={t`显示与筛选`}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t`显示与筛选`}
                    className={cn(
                      'relative grid size-6 place-items-center rounded-small transition-colors hover:bg-hover hover:text-fg data-[state=open]:bg-hover data-[state=open]:text-fg',
                      activeFilterCount > 0 ? 'bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent' : 'text-fg-4',
                    )}
                  >
                    <IconListFilter className="size-3.5" />
                    {activeFilterCount > 0 && <span aria-hidden className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-accent" />}
                  </button>
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuLabel><Trans>排列方式</Trans></DropdownMenuLabel>
                <DropdownMenuRadioGroup value={layout} onValueChange={setLayout}>
                  <DropdownMenuRadioItem value="project"><Trans>按项目分组</Trans></DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="time"><Trans>按时间平铺</Trans></DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                {tabStyle !== 'off' && <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel><Trans>排序</Trans></DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
                    <DropdownMenuRadioItem value="activity"><Trans>最近活动</Trans></DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="tabs"><Trans>按标签页顺序</Trans></DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </>}
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem checked={showArchived} onCheckedChange={(value) => setShowArchived(value === true)}><Trans>显示已归档</Trans></DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem checked={unreadOnly} onCheckedChange={(value) => setUnreadOnly(value === true)}><Trans>只看未读</Trans></DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem checked={activeOnly} onCheckedChange={(value) => setActiveOnly(value === true)}><Trans>仅进行中</Trans></DropdownMenuCheckboxItem>
                <DropdownMenuItem onSelect={() => { void markAllSeen().catch((error) => toast.error(errorMessage(error))); }}><Trans>全部标为已读</Trans></DropdownMenuItem>
                {tags.length > 0 && <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel><Trans>按标签筛选</Trans></DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={filterTag} onValueChange={setFilterTag}>
                    <DropdownMenuRadioItem value=""><Trans>全部</Trans></DropdownMenuRadioItem>
                    {tags.map((tag) => <DropdownMenuRadioItem key={tag} value={tag}>{tag}</DropdownMenuRadioItem>)}
                  </DropdownMenuRadioGroup>
                </>}
                {layout === 'time' && <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={peerOffline} onSelect={props.onAddProject}><IconFolderPlus /><Trans>添加项目</Trans></DropdownMenuItem>
                </>}
              </DropdownMenuContent>
            </DropdownMenu>
            {layout === 'project' && (
              <Tip label={t`添加项目`}><button type="button" aria-label={t`添加项目`} disabled={peerOffline} onClick={props.onAddProject} className="grid size-6 place-items-center rounded-small text-fg-4 transition-colors hover:bg-hover hover:text-fg"><IconFolderPlus className="size-3.5" /></button></Tip>
            )}
          </div>
        </div>

        {searchVisible && (
          <SearchField
            ref={searchInputRef}
            size="md"
            value={query}
            onChange={setQuery}
            placeholder={layout === 'project' ? t`筛选项目或会话…` : t`筛选会话或项目…`}
            aria-label={layout === 'project' ? t`筛选项目或会话` : t`筛选会话或项目`}
            className="mx-2 mb-1.5 mt-0.5"
            inputClassName="h-8 text-xs"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229 && !query) {
                event.preventDefault();
                setSearchOpen(false);
              }
            }}
          />
        )}

        {activeFilterCount > 0 && (
          <div className="mb-1 flex flex-wrap items-center gap-1 px-2">
            {activeOnly && (
                <span className="inline-flex h-6 items-center gap-1 rounded-small bg-accent-soft pl-2 pr-1 text-xs text-accent">
                <Trans>仅进行中</Trans>
                <button type="button" aria-label={t`取消仅进行中筛选`} onClick={() => setActiveOnly(false)} className="grid size-4 place-items-center rounded-piece hover:bg-accent/15"><IconX className="size-3" /></button>
              </span>
            )}
            {unreadOnly && (
                <span className="inline-flex h-6 items-center gap-1 rounded-small bg-accent-soft pl-2 pr-1 text-xs text-accent">
                <Trans>只看未读</Trans>
                <button type="button" aria-label={t`取消只看未读筛选`} onClick={() => setUnreadOnly(false)} className="grid size-4 place-items-center rounded-piece hover:bg-accent/15"><IconX className="size-3" /></button>
              </span>
            )}
            {showArchived && (
                <span className="inline-flex h-6 items-center gap-1 rounded-small bg-accent-soft pl-2 pr-1 text-xs text-accent">
                <Trans>已归档</Trans>
                <button type="button" aria-label={t`隐藏已归档`} onClick={() => setShowArchived(false)} className="grid size-4 place-items-center rounded-piece hover:bg-accent/15"><IconX className="size-3" /></button>
              </span>
            )}
            {filterTag && (
                <span className="inline-flex h-6 items-center gap-1 rounded-small bg-accent-soft pl-2 pr-1 text-xs text-accent"><IconTag className="size-3" />{filterTag}<button type="button" aria-label={t({ message: '清除筛选', context: 'workbench-clear-filter' })} onClick={() => setFilterTag('')} className="grid size-4 place-items-center rounded-piece hover:bg-accent/15"><IconX className="size-3" /></button></span>
            )}
          </div>
        )}

        <div ref={listRef} style={{ paddingTop: listWindow.padTop, paddingBottom: listWindow.padBottom }}>
          {entries.slice(listWindow.from, listWindow.to).map((entry, offset) => {
            const entryIndex = listWindow.from + offset;
            return (
              <div key={entry.key} data-sidebar-index={entryIndex} ref={listWindow.measure(entryIndex)} className={cn('pb-px', entry.kind === 'project' && entry.spaced && 'pt-2')}>
                {renderEntry(entry)}
              </div>
            );
          })}
        </div>
        {layout === 'time' && !timeline.length && <p className="px-3 py-8 text-center text-sm text-fg-3">{emptyMessage}</p>}
        {layout === 'project' && !groups.length && (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
            <p className="text-sm text-fg-3">{emptyMessage}</p>
            {!needle && activeFilterCount === 0 && <Button size="sm" disabled={peerOffline} onClick={props.onAddProject}><IconFolderPlus /><Trans>添加项目</Trans></Button>}
          </div>
        )}
        {needle && (
          <button
            type="button"
            onClick={() => props.onOpenSearch({ query: needle, mode: 'content' })}
            className={cn(
              'mt-1 flex w-full items-center gap-2 rounded-control text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg',
              mobile ? 'min-h-11 px-2.5' : 'h-8 px-2',
            )}
          >
            <IconSearch className="size-3.5 shrink-0 text-fg-4" />
            <span className="min-w-0 flex-1 truncate"><Trans>在消息内容中搜索「{needle}」</Trans></span>
          </button>
        )}

      </div>

      <div data-touch-bar className={cn('flex h-12 shrink-0 items-center gap-1 px-2', mobile && 'edge-t')}>
        <SidebarUserMenu
          owner={owner}
          backend={props.backend}
          stale={props.stale}
          mobile={mobile}
          inboxCount={props.inboxCount}
          onOpenInbox={props.onOpenInbox}
          onOpenChange={props.onUserMenuOpenChange}
          onOpenProfile={props.onOpenProfile}
          onOpenSettings={() => props.onOpenSettings()}
          onOpenTheme={() => props.onOpenSettings('appearance')}
        />
        <div className="ml-auto flex items-center gap-1">
          <SidebarUpdateButton onOpen={() => props.onOpenSettings('about')} />
          {!mobile && <SidebarSettingsButton backend={props.backend} onOpen={() => props.onOpenSettings()} />}
        </div>
      </div>
      {!mobile && hover.card && <SessionHoverCard session={hover.card.data} anchor={hover.card.anchor} placement="right" />}
    </nav>
  );
}
