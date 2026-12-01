import { Fragment, useContext, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { IconArchive, IconArchiveRestore, IconArrowLeft, IconCheck, IconEllipsis, IconGitBranch, IconInfoOutline, IconList, IconMenu, IconPanelRight, IconPencilLine, IconPin, IconPinOff, IconServer, IconSettings2, IconTag, IconTrash2 } from '@/components/icons';
import { DEFAULT_AGENT_MEMBER_ID, type Session } from '@contracts';
import { Button } from '@/components/ui/button';
import { AgentLogo } from '@/components/AgentLogo';
import { ActionBarButton } from '@/components/ui/action-bar';
import { Badge, Spinner, StatusDot, StatusPillActions } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { isAssistantProject, mainSessionIdOf } from '@/lib/project-family';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import type { ProjectRecord } from '@/lib/api';
import { agentMarkStyle, sessionBackend, useBackendLabel } from '@/lib/backends';
import { parseSelection } from '@/lib/models';
import { cleanLabel, closesOverlay, cn, tildePath } from '@/lib/utils';
import { useGitStatus, watchGitStatus } from './state/gitStatusStore';
import { SessionInfo } from './SessionInfo';
import { AssistantInstructions, useAssistantSetup } from './work-items/AssistantSetup';
import { useCatalog, useLists, useNav } from './state/stores';
import { useServerAvailability } from './state/serverAvailability';
import { OfflineStatusPill } from '@/components/ui/server-state';
import type { ContextUsage } from './session/model';
import { TabChromeContext } from './tabs/chrome';
import { useShortcutHint } from './shortcuts';
import { ExpandSidebarButton } from './ExpandSidebarButton';
import { useSwitchedIn } from './session/sessionFrame';
import { useServerBadge } from './useServerLabel';

/** A session-level command. Desktop lists it in the ⋯ menu; phones list it in the title sheet. */
export interface HeaderAction {
  id: string;
  icon: ReactNode;
  label: string;
  onSelect: () => void;
  /** Right-aligned hint, e.g. a change summary or a keyboard shortcut. */
  hint?: ReactNode;
  /** Marks the command as currently on. */
  active?: boolean;
  disabled?: boolean;
  /** A destructive command, drawn in the danger colour. */
  danger?: boolean;
}

export interface HeaderSlots {
  /** The session's own groups inside 会话信息 (subagents, background tasks, marks, side discussions). */
  info?: ReactNode;
  /** Transient status the reader can act on. It sits in the row only while it exists. */
  alerts?: ReactNode;
  /** Which alerts are showing: a change brings them in afresh (with their entrance), the same ones keep their place. */
  alertsKey?: string;
  /** A dot on the 会话信息 button: something in it is running. */
  infoBadge?: boolean;
  /** How the conversation is shown (对话 / 终端 / 画布): first in the row's actions, apart from the rest. */
  views?: ReactNode;
  /** The context window the agent reported, for 会话信息. */
  usage?: ContextUsage;
  /** The permission mode as the backend names it; the raw mode id when it has no name. */
  approval?: string;
  /** Undefined falls back to Session.state; null explicitly reports no foreground status. */
  status?: ReactNode;
  /** Returns to the previous visit or parent session (`call` / `fork` / `handoff` / `assistant`). */
  returnAction?: { label: string; onBack: () => void };
  menu?: HeaderAction[];
}

export interface HeaderProps extends HeaderSlots {
  center?: ReactNode;
  project?: ProjectRecord;
  originProject?: ProjectRecord;
  session?: Session;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onOpenMobileSidebar: () => void;
  /** The open context panel tab, or undefined when the panel is closed. */
  panelTab?: string | undefined;
  /** False where the side panel would have nothing to show: the 个人助理 page without a plugin view. */
  panelOffered?: boolean;
  onTogglePanel: (tab: string) => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  /** Whether the 会话信息 popover is open; the state lives in the ui store so a shortcut can reach it. */
  infoOpen: boolean;
  onInfoOpenChange: (open: boolean) => void;
  onRename?: () => void;
  onEditTags?: () => void;
  onTogglePin?: () => void;
  onOpenMemberConfig?: (memberId: string) => void;
  memberSessionsToggle?: { open: boolean; badge?: 'accent' | 'warning'; onToggle: () => void };
  onToggleArchive?: () => void;
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** A quick chat has no project, agent, directory, branch or permission chrome. */
  quickChat?: boolean;
}

const stateText = { accent: 'text-accent', warning: 'text-warning', danger: 'text-danger', idle: 'text-fg-3' } as const;

/** One ⋯-menu row. The hint is right-aligned so counts and shortcuts stay scannable. */
function ActionMenuItem({ action, onSelect }: { action: HeaderAction; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} disabled={action.disabled} {...(action.danger ? { variant: 'danger' as const } : {})}>
      {action.icon}
      <span className="min-w-0 flex-1 truncate">{action.label}</span>
      {action.hint && <span className="shrink-0 text-xs tabular-nums text-fg-3">{action.hint}</span>}
      {action.active && <IconCheck className="size-4 shrink-0 text-fg" />}
    </DropdownMenuItem>
  );
}

export function Header({ project, originProject, session, sidebarCollapsed, onExpandSidebar, onOpenMobileSidebar, panelTab, panelOffered = true, onTogglePanel, terminalOpen, onToggleTerminal, infoOpen, onInfoOpenChange, onRename, onEditTags, onTogglePin, onOpenMemberConfig, memberSessionsToggle, onToggleArchive, onDelete, deleteDisabled, quickChat = false, center, info, alerts, alertsKey, infoBadge = false, views, usage, approval, status, returnAction, menu = [] }: HeaderProps) {
  const { t } = useLingui();
  const infoHint = useShortcutHint('sessionInfo');
  const label = useBackendLabel();
  const stateMeta: Partial<Record<Session['state'], { label: string; tone: 'accent' | 'warning' | 'danger' | 'idle'; pulse?: boolean }>> = {
    starting: { label: t`连接中`, tone: 'accent', pulse: true },
    running: { label: t`运行中`, tone: 'accent', pulse: true },
    waiting: { label: t({ message: '等待确认', context: 'workbench-awaiting-confirmation' }), tone: 'warning', pulse: true },
    cancelling: { label: t`正在停止`, tone: 'warning' },
    interrupted: { label: t`已中断`, tone: 'idle' },
    failed: { label: t`出错`, tone: 'danger' },
  };
  const state = session ? stateMeta[session.state] : undefined;
  const teamMembers = useLists((state) => state.teamMembers);
  const selectedMemberId = useNav((state) => state.memberId);
  const member = session?.agentMemberId
    ? teamMembers.find((item) => item.id === session.agentMemberId)
    : selectedMemberId
      ? teamMembers.find((item) => item.id === selectedMemberId)
      : project?.agentMemberId
        ? teamMembers.find((item) => item.id === project.agentMemberId)
        : isAssistantProject(project)
          ? (teamMembers.find((item) => !item.archivedAt && item.projectId === project?.id)
            ?? teamMembers.find((item) => item.id === DEFAULT_AGENT_MEMBER_ID))
          : undefined;
  // A continuous member's main conversation (or legacy 助理's) carries its setup in 会话信息.
  const isAssistantMain = Boolean(
    (project && session && mainSessionIdOf(project) === session.id)
    || (member && member.sessionMode === 'continuous' && session && member.mainSessionId === session.id),
  );
  const hasMemberSetup = Boolean(isAssistantMain || member);
  // The member/助理 standing page: a title row of its own, even under tabs (docs/ASSISTANT.md).
  const assistantPage = Boolean((member || isAssistantProject(project)) && (!session || isAssistantMain || Boolean(session.agentMemberId)));
  // Continuous main conversation uses the member's name; fresh runs show their own title.
  const title = isAssistantMain ? (member?.name ?? t`个人助理`) : session?.title ?? '';
  const backends = useCatalog((state) => state.backends);
  const assistantSetup = useAssistantSetup({
    projectId: project?.id ?? '',
    backendId: session ? sessionBackend(session) : 'chat',
    profileId: session?.backendProfileId,
    memberId: member?.id,
    memberName: member?.name,
    onOpenConfig: member && onOpenMemberConfig ? () => onOpenMemberConfig(member.id) : undefined,
    enabled: Boolean(session && hasMemberSetup),
  });
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // While session tabs are on (desktop only) the tab bar owns the top row and hosts this header's actions.
  const chrome = useContext(TabChromeContext);
  const tabbed = Boolean(chrome) && !mobile;
  const projectId = project?.id;
  const gitEntry = useGitStatus(projectId);
  const git = gitEntry?.status;
  const current = git && { changes: git.entries.length, added: git.added ?? 0, removed: git.removed ?? 0 };
  const hasGit = Boolean(git);
  const managedWorkspace = project?.system === 'task-workspace';
  // An unread status is pending rather than "no repository".
  // The 个人助理's directory is not a checkout to review: no changes view, no branch.
  const ownDirectory = isAssistantProject(project);
  const changesVisible = !ownDirectory && (!managedWorkspace || hasGit || !gitEntry);
  const branch = session && !ownDirectory ? git?.branch ?? '' : '';

  // Shared with the changes panel. A turn ending or the panel opening is when the count most likely moved.
  useEffect(() => (projectId && !ownDirectory ? watchGitStatus(projectId, true) : undefined), [projectId, ownDirectory, session?.id, session?.state, panelTab]);

  const availability = useServerAvailability({ objectId: session?.id ?? project?.id });
  const showHeaderOffline = availability.offline && status === undefined && (sidebarCollapsed || mobile || availability.peerOffline);
  const sessionActions: HeaderAction[] = session ? [
    ...(onRename ? [{ id: 'rename', icon: <IconPencilLine />, label: t`重命名`, disabled: availability.offline, onSelect: onRename }] : []),
    ...(onEditTags ? [{ id: 'tags', icon: <IconTag />, label: t`编辑标签`, disabled: availability.offline, onSelect: onEditTags }] : []),
    ...(onTogglePin ? [{ id: 'pin', icon: session.pinnedAt ? <IconPinOff /> : <IconPin />, label: session.pinnedAt ? t`取消置顶` : t`置顶会话`, disabled: availability.offline, onSelect: onTogglePin }] : []),
  ] : [];
  const archiveAction: HeaderAction | undefined = session && onToggleArchive
    ? { id: 'archive', icon: session.archivedAt ? <IconArchiveRestore /> : <IconArchive />, label: session.archivedAt ? t({ message: '恢复会话', context: 'workbench-restore-session' }) : t`归档会话`, disabled: availability.offline, onSelect: onToggleArchive }
    : undefined;
  const deleteAction: HeaderAction | undefined = session && onDelete
    ? { id: 'delete', icon: <IconTrash2 />, label: t`删除…`, onSelect: onDelete, disabled: Boolean(deleteDisabled) || availability.offline, danger: true }
    : undefined;
  // Where to go (changes, files, terminal) lives in 会话信息; this menu is only what can be done to the session.
  const desktopGroups: HeaderAction[][] = [menu, sessionActions, [...(archiveAction ? [archiveAction] : []), ...(deleteAction ? [deleteAction] : [])]].filter((group) => group.length > 0);
  const selection = parseSelection(session?.model);
  const modelLabel = cleanLabel(selection.model);
  // Switches (fast=true) are the composer's icons, not words; only valued parameters such as effort read here.
  const modelDetail = Object.values(selection.params).filter((value) => value !== 'true' && value !== 'false').join(' · ');
  const projectName = managedWorkspace ? t`未关联项目` : ownDirectory ? (member?.name ?? t`个人助理`) : originProject?.name ?? project?.name;
  const worktreeBadge = project?.worktree && (
    <Badge className="min-w-0 max-w-32 shrink rounded-full md:max-w-48">
      <IconGitBranch className="shrink-0" aria-hidden="true" />
      <Tip label={project.worktree.branch}><span className="truncate">{project.worktree.branch}</span></Tip>
    </Badge>
  );

  const sessionInfo = (onNavigate: () => void, sheet: boolean, barEnd?: ReactNode) => session && (
    <SessionInfo
      session={session}
      quickChat={quickChat}
      project={project}
      projectName={managedWorkspace ? undefined : projectName}
      model={modelLabel}
      modelDetail={modelDetail}
      branch={branch}
      changes={current}
      changesVisible={changesVisible}
      state={state}
      usage={usage}
      approval={approval}
      panelTab={panelTab}
      terminalOpen={terminalOpen}
      onTogglePanel={onTogglePanel}
      onToggleTerminal={onToggleTerminal}
      onNavigate={onNavigate}
      {...(hasMemberSetup ? { assistant: assistantSetup } : {})}
      head={!sheet}
      barEnd={barEnd}
    >
      {info}
    </SessionInfo>
  );
  // Right end of the row, or of the tab bar when tabs are on: alerts, 会话信息, side panel, ⋯.
  const actions = !mobile && (
    <div className="flex shrink-0 items-center justify-self-end gap-0.5">
      {/* Alerts arrive with the session's data; each fades in where it lands instead of popping into the row. */}
      {views && <>{views}<span aria-hidden className="mx-1.5 h-4 w-px shrink-0 bg-line-strong" /></>}
      {showHeaderOffline && <OfflineStatusPill label={availability.label} onRetry={availability.retry} />}
      {alerts && <HeaderAlerts key={alertsKey}>{alerts}</HeaderAlerts>}
      {member && onOpenMemberConfig && (
        <Tip label={t`成员设置`}>
          <Button size="icon-sm" variant="quiet" aria-label={t`成员设置`} className="size-7" onClick={() => onOpenMemberConfig(member.id)}>
            <IconSettings2 />
          </Button>
        </Tip>
      )}
      {session && (
        <Popover open={infoOpen} onOpenChange={onInfoOpenChange}>
          <Tip label={t`会话信息`} kbd={infoHint} disabled={infoOpen}>
            <PopoverTrigger asChild>
              <Button size="icon-sm" variant="quiet" aria-label={t`会话信息`} aria-pressed={infoOpen} className={cn('relative size-7', infoOpen && 'bg-active text-fg')}>
                <IconInfoOutline />
                {infoBadge && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-accent ring-2 ring-bg" />}
              </Button>
            </PopoverTrigger>
          </Tip>
          <PopoverContent align="end" className="w-[380px] p-0" onClickCapture={(event) => { if (closesOverlay(event.target)) onInfoOpenChange(false); }}>
            <div className="max-h-[min(80vh,40rem)] overflow-y-auto">{sessionInfo(() => onInfoOpenChange(false), false)}</div>
          </PopoverContent>
        </Popover>
      )}
      {/* The quick chat home and conversation both host the Model Chat inspector in PanelHost. */}
      {(project || (quickChat && (center || session))) && panelOffered && (() => {
        const panelReady = Boolean(project || quickChat);
        const panelLabel = panelTab
          ? t`收起侧板`
          : quickChat
            ? (session ? t`参数、上下文与 Wire` : t`参数与上下文`)
            : ownDirectory ? t`打开侧板` : t`变更与文件`;
        return (
          <Tip label={panelLabel} disabled={!panelReady}>
            <Button size="icon-sm" variant="quiet" disabled={!panelReady} aria-label={panelLabel} aria-pressed={Boolean(panelTab)} className={cn('size-7', panelTab && 'bg-active text-fg')} onClick={() => onTogglePanel(panelTab ?? (changesVisible ? 'changes' : 'files'))}><IconPanelRight /></Button>
          </Tip>
        );
      })()}
      {desktopGroups.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" aria-label={t`更多操作`} className="size-7"><IconEllipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            {desktopGroups.map((group, index) => (
              <Fragment key={`${index}:${group[0]!.id}`}>
                {index > 0 && <DropdownMenuSeparator />}
                {group.map((action) => <ActionMenuItem key={action.id} action={action} onSelect={action.onSelect} />)}
              </Fragment>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );

  const sessionServer = useServerBadge(session?.id ?? project?.id);

  // The tab bar stands in for the title row: only the project home's centered switcher and the 助理 page keep one.
  if (tabbed && !assistantPage) {
    return (
      <>
        {center && <header className="workbench-header flex min-h-12 shrink-0 items-center justify-center max-md:bg-bg md:bg-transparent px-3 md:h-13">{center}</header>}
        {!center && returnAction && (
          <div className="flex h-8 min-w-0 shrink-0 items-center edge-b px-2">
            <Button
              size="xs"
              variant="quiet"
              aria-label={t`返回 ${returnAction.label}`}
              className="min-w-0 max-w-full gap-1.5 px-1.5 text-fg-3 hover:text-fg"
              onClick={returnAction.onBack}
            >
              <IconArrowLeft className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{returnAction.label}</span>
            </Button>
          </div>
        )}
        {chrome?.actions && createPortal(actions, chrome.actions)}
      </>
    );
  }

  return (
    <header className={cn('workbench-header flex min-h-12 shrink-0 items-center gap-0 max-md:bg-bg md:bg-transparent px-1.5 md:gap-1 max-md:edge-b md:h-13 md:pl-4 md:pr-3', center && 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]')}>
      <div className={center ? 'flex min-w-0 items-center gap-1' : 'contents'}>
        {mobile && (returnAction ? (
          <Button size="icon-sm" variant="quiet" className="size-11 shrink-0" aria-label={t`返回 ${returnAction.label}`} onClick={returnAction.onBack}><IconArrowLeft /></Button>
        ) : (
          <Button size="icon-sm" variant="quiet" className="size-11 shrink-0" aria-label={t`打开侧边栏`} onClick={onOpenMobileSidebar}><IconMenu /></Button>
        ))}
        {sidebarCollapsed && !tabbed && (
          <ExpandSidebarButton onClick={onExpandSidebar} />
        )}
        {!mobile && returnAction && (
          <Tip label={t`返回 ${returnAction.label}`}>
            <Button size="icon-sm" variant="quiet" className="size-7 shrink-0" aria-label={t`返回 ${returnAction.label}`} onClick={returnAction.onBack}><IconArrowLeft /></Button>
          </Tip>
        )}
        {member && !mobile && memberSessionsToggle && !memberSessionsToggle.open && (
          <Tip label={t`会话列表`}>
            <Button size="icon-sm" variant="quiet" aria-label={t`会话列表`} className="relative size-7 shrink-0" onClick={memberSessionsToggle.onToggle}>
              <IconList />
              {memberSessionsToggle.badge && (
                <span
                  aria-hidden
                  className={cn(
                    'absolute right-1 top-1 size-1.5 rounded-full ring-2 ring-bg',
                    memberSessionsToggle.badge === 'warning' ? 'bg-warning' : 'bg-accent',
                  )}
                />
              )}
            </Button>
          </Tip>
        )}

        {/* On a phone the title starts right after the menu button's own padding (mobile.md §10.2). */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm md:pl-1">
          {project && !session && !(center && mobile) && <><span className="min-w-0 truncate font-medium text-fg">{assistantPage ? (member?.name ?? t`个人助理`) : projectName}</span>{worktreeBadge}</>}
          {project && session && !mobile && !isAssistantMain && (
            <>
              {sessionServer && (
                <Tip label={sessionServer.label}>
                  <span className={cn('inline-flex max-w-32 shrink-0 items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5 text-xs', sessionServer.offline ? 'text-warning' : 'text-fg-3')}>
                    <IconServer className="size-3 shrink-0" />
                    <span className="truncate">{sessionServer.name}</span>
                  </span>
                </Tip>
              )}
              <Tip label={tildePath(project.cwd)}><span className="max-w-48 shrink truncate text-fg-3">{projectName}</span></Tip>
              <span aria-hidden className="shrink-0 text-fg-4">/</span>
            </>
          )}
          {session && mobile && (
            <button type="button" onClick={() => setDetailsOpen(true)} className="flex min-h-11 min-w-0 max-w-full flex-1 items-center gap-1.5 overflow-hidden text-left" aria-label={t`会话信息与操作`}>
              {sessionServer && <Badge tone={sessionServer.offline ? 'warning' : 'neutral'} className="max-w-24 shrink-0 truncate">{sessionServer.multiPeer ? sessionServer.alias : sessionServer.name}</Badge>}
              <Tip label={title}><span className="min-w-0 truncate font-medium leading-5 text-fg">{title}</span></Tip>
              {worktreeBadge}
              {state && status === undefined && <Tip label={state.label}><span className="flex shrink-0" role="status" aria-label={state.label}>{state.tone === 'accent' ? <Spinner className="size-3 text-fg-3" /> : <StatusDot tone={state.tone} pulse={state.pulse} />}</span></Tip>}
              {/* Inside this button a status pill stays a badge: the phone keeps its own row for the
                  action in the conversation, or the sheet this opens lists it. */}
              {status && <span className="flex shrink-0" role="status"><StatusPillActions.Provider value={false}>{status}</StatusPillActions.Provider></span>}
              {showHeaderOffline && <span className="flex shrink-0" role="status"><StatusPillActions.Provider value={false}><OfflineStatusPill label={availability.label} onRetry={availability.retry} /></StatusPillActions.Provider></span>}
            </button>
          )}
          {isAssistantMain && !mobile && <span className="min-w-0 truncate font-medium text-fg">{title}</span>}
          {session && !mobile && !isAssistantMain && (
            <>
              <Tip label={availability.offline ? availability.actionDisabledReason : title}>
                <span className="-mx-1 inline-flex min-w-0">
                  <button type="button" onClick={onRename} disabled={!onRename || availability.offline} className="min-w-0 truncate rounded-md px-1 py-0.5 font-medium text-fg hover:bg-hover disabled:hover:bg-transparent" aria-label={t`重命名会话`}>
                    {title}
                  </button>
                </span>
              </Tip>
              {worktreeBadge}
            </>
          )}
          {/* One status indicator, not two: the live native status (`status`) describes the same
              wait as `state` — "等待确认" next to a badge that also says "等待确认" — so it replaces
              the state label instead of sitting beside it, exactly as the phone row already does. */}
          {session && !mobile && <div className="flex min-w-0 shrink-0 items-center gap-1.5 pl-1 text-xs text-fg-3">
            {!quickChat && !isAssistantMain && <Tip label={label(sessionBackend(session))}>
              <span role="img" aria-label={label(sessionBackend(session))} tabIndex={0} className="inline-flex shrink-0 items-center rounded-sm focus-visible:outline-2 focus-visible:outline-focus">
                <AgentLogo backend={sessionBackend(session)} size={14} style={agentMarkStyle(sessionBackend(session))} />
              </span>
            </Tip>}
            {/* Running is a spinner alone, its word in the tooltip; anything else keeps its label. */}
            {state && status === undefined && (state.tone === 'accent'
              ? <Tip label={state.label}><span className="flex shrink-0" role="status" aria-label={state.label}><Spinner className="size-3 text-fg-3" /></span></Tip>
              : <span className={cn('flex shrink-0 items-center gap-1.5', stateText[state.tone])} role="status"><StatusDot tone={state.tone} />{state.label}</span>)}
            {status && <span className="shrink-0" role="status">{status}</span>}
          </div>}
        </div>
      </div>

      {center && <div className="flex h-full min-h-12 min-w-0 items-center justify-center">{center}</div>}
      {member && memberSessionsToggle && mobile && (
        <Button size="icon-sm" variant="quiet" aria-label={t`会话列表`} onClick={memberSessionsToggle.onToggle} className="relative size-11 shrink-0">
          <IconList />
          {memberSessionsToggle.badge && (
            <span
              aria-hidden
              className={cn(
                'absolute right-2.5 top-2.5 size-1.5 rounded-full ring-2 ring-bg',
                memberSessionsToggle.badge === 'warning' ? 'bg-warning' : 'bg-accent',
              )}
            />
          )}
        </Button>
      )}
      {member && onOpenMemberConfig && mobile && (
        <Button size="icon-sm" variant="quiet" aria-label={t`成员设置`} onClick={() => onOpenMemberConfig(member.id)} className="size-11 shrink-0">
          <IconSettings2 />
        </Button>
      )}
      {mobile && quickChat && session && panelOffered && (
        <Button
          size="icon-sm"
          variant="quiet"
          aria-label={panelTab ? t`收起侧板` : t`参数、上下文与 Wire`}
          aria-pressed={Boolean(panelTab)}
          onClick={() => onTogglePanel('model-chat')}
          className={cn('size-11 shrink-0', panelTab && 'bg-active text-fg')}
        >
          <IconPanelRight />
        </Button>
      )}
      {session && mobile && (
        <Button size="icon-sm" variant="quiet" aria-label={t`会话信息`} aria-haspopup="dialog" onClick={() => setDetailsOpen(true)} className="relative size-11 shrink-0">
          <IconInfoOutline />
          {infoBadge && <span aria-hidden className="absolute right-2.5 top-2.5 size-1.5 rounded-full bg-accent ring-2 ring-bg" />}
        </Button>
      )}
      {tabbed ? chrome?.actions && createPortal(actions, chrome.actions) : actions}
      {hasMemberSetup && <AssistantInstructions setup={assistantSetup} />}
      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent mobileSheet>
          {/* The phone's session sheet (mobile.md §10.4): title and status, places and 更多, what runs, facts. */}
          <DialogHeader className="gap-1">
            <DialogTitle className="break-words text-base leading-6">{title}</DialogTitle>
            {(state || !quickChat) && (
              <DialogDescription className="flex min-w-0 items-center gap-1.5">
                {state && (state.tone === 'accent' ? <Spinner className="size-3 shrink-0 text-fg-3" /> : <StatusDot tone={state.tone} pulse={state.pulse} />)}
                <span className={cn('min-w-0 truncate', state && stateText[state.tone])}>
                  {[state?.label, quickChat || !session ? undefined : label(sessionBackend(session))].filter(Boolean).join(' · ')}
                </span>
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4 pb-6 *:shrink-0">
            {/* Closes the sheet when a row opens something of its own, such as a subagent. */}
            <div className="flex flex-col gap-4" onClickCapture={(event) => { if (closesOverlay(event.target)) setDetailsOpen(false); }}>
              {alerts && <div className="flex flex-wrap items-center gap-2">{alerts}</div>}
              {sessionInfo(() => setDetailsOpen(false), true, desktopGroups.length > 0 && (
                // Every command of the session, grouped as the desktop ⋯ menu: the sheet stays one screen.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><ActionBarButton icon={<IconEllipsis />} label={t({ message: '更多', context: 'session-sheet-more' })} /></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64">
                    {desktopGroups.map((group, index) => (
                      <Fragment key={`${index}:${group[0]!.id}`}>
                        {index > 0 && <DropdownMenuSeparator />}
                        {group.map((action) => <ActionMenuItem key={action.id} action={action} onSelect={() => { setDetailsOpen(false); action.onSelect(); }} />)}
                      </Fragment>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ))}
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </header>
  );
}

/** Alerts that come with a conversation replacing another one stand in place; ones that appear later fade in. Keyed by `alertsKey`, so each set decides when it appears. */
function HeaderAlerts({ children }: { children: ReactNode }) {
  const switchedIn = useSwitchedIn();
  return <div className={cn('contents', !switchedIn && '[&>*]:animate-in [&>*]:fade-in-0 [&>*]:duration-[var(--duration-base)]')}>{children}</div>;
}
