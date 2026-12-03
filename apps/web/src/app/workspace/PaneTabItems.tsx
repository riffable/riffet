import type { MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import { isDoneUnseen, needsYou, type Session } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import {
  IconFolder,
  IconGitBranch,
  IconGitCompare,
  IconLink,
  IconMessageSquareText,
  IconPlus,
  IconServer,
  IconX,
} from '@/components/icons';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { agentMarkStyle, sessionBackend } from '@/lib/backends';
import { cn } from '@/lib/utils';
import { useDraftPaths } from '../panels/fileDrafts';
import { FileIcon, splitPath } from '../panels/fileVisuals';
import { useGitStatus } from '../state/gitStatusStore';
import { useLists } from '../state/stores';
import { useServerBadge } from '../useServerLabel';
import type { WorkspaceTab } from './types';

export function SessionTabLead({ session }: { session: Session }) {
  const { t } = useLingui();
  const backend = sessionBackend(session);
  if (session.state === 'running' || session.state === 'starting') {
    return (
      <span className="grid size-3.5 place-items-center" role="status" aria-label={t`运行中`}>
        <Spinner className="size-3 text-fg-3" />
      </span>
    );
  }
  if (backend === 'chat') return <IconMessageSquareText className="size-3.5 text-fg-3" aria-hidden />;
  return <AgentLogo backend={backend} size={14} style={agentMarkStyle(backend)} />;
}

function SessionTabDot({ session }: { session: Session }) {
  const { t } = useLingui();
  const waiting = needsYou(session);
  if (!waiting && !isDoneUnseen(session)) return null;
  return (
    <span className="grid place-items-center group-hover/tab:hidden group-data-[active=true]/tab:hidden">
      {waiting ? (
        <StatusDot tone="warning" pulse label={t`等待处理`} className="size-[7px] shadow-[0_0_0_3px_var(--warning-soft)]" />
      ) : session.state === 'failed' ? (
        <StatusDot tone="danger" label={t`运行失败`} className="size-[7px]" />
      ) : (
        <StatusDot
          tone="accent"
          label={session.state === 'interrupted' ? t`已中断` : t({ message: '已完成', context: 'workbench-item-status-completed' })}
          className="size-[7px]"
        />
      )}
    </span>
  );
}

function ServerInlineMark({ objectId }: { objectId: string | undefined }) {
  const server = useServerBadge(objectId);
  if (!server) return null;
  return server.multiPeer ? (
    <span className={cn('max-w-16 shrink-0 truncate rounded bg-subtle px-1 py-px font-mono text-2xs', server.offline ? 'text-warning' : 'text-fg-4')}>
      {server.alias}
    </span>
  ) : (
    <IconLink aria-hidden className={cn('size-3 shrink-0', server.offline ? 'text-warning' : 'text-fg-4')} />
  );
}

function paneTabClass({
  active,
  preview,
  pinned,
  paneFocused,
}: {
  active: boolean;
  preview: boolean;
  pinned?: boolean;
  paneFocused: boolean;
}) {
  return cn(
    'group/tab relative flex h-7 shrink items-center gap-1.5 whitespace-nowrap rounded-lg border pl-2 pr-1 text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-focus',
    pinned
      ? cn('flex-none', active ? 'max-w-72' : 'max-w-40')
      : cn('w-64', active ? 'min-w-36' : 'min-w-22'),
    active
      ? paneFocused
        ? 'session-tab-current z-1 bg-elevated font-medium text-fg shadow-soft'
        : 'z-1 bg-transparent font-medium text-fg-3 hover:bg-hover hover:text-fg-2'
      : paneFocused
        ? 'text-fg-2 hover:bg-hover hover:text-fg'
        : 'text-fg-4 hover:bg-hover hover:text-fg-3',
    preview
      ? active && paneFocused
        ? 'border-dashed border-fg-4'
        : 'border-dashed border-line-strong'
      : 'border-transparent',
  );
}

export interface SharedTabEvents {
  active: boolean;
  stop: boolean;
  paneFocused: boolean;
  onFocusPane: () => void;
  onActivateTab: (tabId: string) => void;
  onKeepTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onMenu: (event: MouseEvent, tabId: string) => void;
}

export function SessionTabItem({
  tab,
  session,
  pinned,
  active,
  stop,
  paneFocused,
  onFocusPane,
  onActivateTab,
  onKeepTab,
  onCloseTab,
  onMenu,
  onHover,
}: SharedTabEvents & {
  tab: Extract<WorkspaceTab, { kind: 'session' }>;
  session: Session;
  pinned: boolean;
  onHover: (node: HTMLElement | undefined, sessionId: string) => void;
}) {
  const { t } = useLingui();
  const title = session.title;
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={stop ? 0 : -1}
      data-tab-id={tab.id}
      data-active={active}
      onClick={(event) => {
        onFocusPane();
        if (event.detail === 2 && tab.preview) onKeepTab(tab.id);
        else if (!active) onActivateTab(tab.id);
      }}
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          onCloseTab(tab.id);
        }
      }}
      onContextMenu={(event) => onMenu(event, tab.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onFocusPane();
        onActivateTab(tab.id);
      }}
      onPointerEnter={(event) => onHover(event.currentTarget, session.id)}
      onPointerLeave={() => onHover(undefined, session.id)}
      onPointerDown={() => onHover(undefined, session.id)}
      className={paneTabClass({ active, preview: tab.preview, pinned, paneFocused })}
    >
      <span className="grid size-3.5 shrink-0 place-items-center">
        <SessionTabLead session={session} />
      </span>
      <span className={cn('min-w-0 flex-1 truncate', tab.preview && 'italic')}>{title}</span>
      <ServerInlineMark objectId={session.id} />
      <span className="grid size-5 shrink-0 place-items-center">
        <SessionTabDot session={session} />
        <button
          type="button"
          tabIndex={-1}
          aria-label={t`关闭${title}`}
          onClick={(event) => {
            event.stopPropagation();
            onCloseTab(tab.id);
          }}
          className="hidden size-5 place-items-center rounded-md text-fg-3 hover:bg-active hover:text-fg group-hover/tab:grid group-data-[active=true]/tab:grid"
        >
          <IconX className="size-3" />
        </button>
      </span>
    </div>
  );
}

export function FileTabItem({
  tab,
  label,
  menuOpen,
  active,
  stop,
  paneFocused,
  onFocusPane,
  onActivateTab,
  onKeepTab,
  onCloseTab,
  onMenu,
}: SharedTabEvents & {
  tab: Extract<WorkspaceTab, { kind: 'file' }>;
  label: string;
  menuOpen: boolean;
}) {
  const { t } = useLingui();
  const draftPaths = useDraftPaths(tab.projectId);
  const dirty = draftPaths.includes(tab.path);
  const name = splitPath(tab.path).name || tab.path;
  return (
    <Tip label={tab.path} side="bottom" disabled={menuOpen}>
      <div
        role="tab"
        aria-selected={active}
        tabIndex={stop ? 0 : -1}
        data-tab-id={tab.id}
        data-active={active}
        onClick={(event) => {
          onFocusPane();
          if (event.detail === 2 && tab.preview) onKeepTab(tab.id);
          else if (!active) onActivateTab(tab.id);
        }}
        onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            event.stopPropagation();
            onCloseTab(tab.id);
          }
        }}
        onContextMenu={(event) => onMenu(event, tab.id)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
          event.preventDefault();
          onFocusPane();
          onActivateTab(tab.id);
        }}
        className={paneTabClass({ active, preview: tab.preview, paneFocused })}
      >
        <span className="grid size-3.5 shrink-0 place-items-center">
          <FileIcon entry={{ kind: 'file', name }} className="size-3.5 text-fg-3" />
        </span>
        <span className={cn('min-w-0 flex-1 truncate', tab.preview && 'italic')}>{label}</span>
        <ServerInlineMark objectId={tab.projectId} />
        {tab.view === 'diff' && (
          <span className="shrink-0 text-2xs text-fg-4">{t`Diff`}</span>
        )}
        <span className="grid size-5 shrink-0 place-items-center">
          {dirty && (
            <span className="grid place-items-center group-hover/tab:hidden group-data-[active=true]/tab:hidden">
              <StatusDot tone="accent" label={t`未保存修改`} className="size-2" />
            </span>
          )}
          <button
            type="button"
            tabIndex={-1}
            aria-label={t`关闭${name}`}
            onClick={(event) => {
              event.stopPropagation();
              onCloseTab(tab.id);
            }}
            className={cn(
              'hidden size-5 place-items-center rounded-md text-fg-3 hover:bg-active hover:text-fg group-hover/tab:grid',
              !dirty && 'group-data-[active=true]/tab:grid',
            )}
          >
            <IconX className="size-3" />
          </button>
        </span>
      </div>
    </Tip>
  );
}

export function ReviewTabItem({
  tab,
  active,
  stop,
  paneFocused,
  onFocusPane,
  onActivateTab,
  onKeepTab,
  onCloseTab,
  onMenu,
}: SharedTabEvents & {
  tab: Extract<WorkspaceTab, { kind: 'review' }>;
}) {
  const { t } = useLingui();
  const title = t`文件改动`;
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={stop ? 0 : -1}
      data-tab-id={tab.id}
      data-active={active}
      onClick={(event) => {
        onFocusPane();
        if (event.detail === 2 && tab.preview) onKeepTab(tab.id);
        else if (!active) onActivateTab(tab.id);
      }}
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          onCloseTab(tab.id);
        }
      }}
      onContextMenu={(event) => onMenu(event, tab.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onFocusPane();
        onActivateTab(tab.id);
      }}
      className={paneTabClass({ active, preview: tab.preview, paneFocused })}
    >
      <span className="grid size-3.5 shrink-0 place-items-center">
        <IconGitCompare className="size-3.5 text-accent" aria-hidden />
      </span>
      <span className={cn('min-w-0 flex-1 truncate', tab.preview && 'italic')}>{title}</span>
      <span className="grid size-5 shrink-0 place-items-center">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t`关闭${title}`}
          onClick={(event) => {
            event.stopPropagation();
            onCloseTab(tab.id);
          }}
          className="hidden size-5 place-items-center rounded-md text-fg-3 hover:bg-active hover:text-fg group-hover/tab:grid group-data-[active=true]/tab:grid"
        >
          <IconX className="size-3" />
        </button>
      </span>
    </div>
  );
}

export function HomeTabItem({
  tab,
  active,
  stop,
  paneFocused,
  onFocusPane,
  onActivateTab,
  onKeepTab,
  onCloseTab,
  onMenu,
}: SharedTabEvents & {
  tab: Extract<WorkspaceTab, { kind: 'home' }>;
}) {
  const { t } = useLingui();
  const title = t`新会话`;
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={stop ? 0 : -1}
      data-tab-id={tab.id}
      data-active={active}
      onClick={(event) => {
        onFocusPane();
        if (event.detail === 2 && tab.preview) onKeepTab(tab.id);
        else if (!active) onActivateTab(tab.id);
      }}
      onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          onCloseTab(tab.id);
        }
      }}
      onContextMenu={(event) => onMenu(event, tab.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onFocusPane();
        onActivateTab(tab.id);
      }}
      className={paneTabClass({ active, preview: tab.preview, paneFocused })}
    >
      <span className="grid size-3.5 shrink-0 place-items-center">
        <IconPlus className="size-3.5 text-fg-3" aria-hidden />
      </span>
      <span className={cn('min-w-0 flex-1 truncate', tab.preview && 'italic')}>{title}</span>
      <ServerInlineMark objectId={tab.projectId} />
      <span className="grid size-5 shrink-0 place-items-center">
        <button
          type="button"
          tabIndex={-1}
          aria-label={t`关闭${title}`}
          onClick={(event) => {
            event.stopPropagation();
            onCloseTab(tab.id);
          }}
          className="hidden size-5 place-items-center rounded-md text-fg-3 hover:bg-active hover:text-fg group-hover/tab:grid group-data-[active=true]/tab:grid"
        >
          <IconX className="size-3" />
        </button>
      </span>
    </div>
  );
}

export function SessionHoverCard({ session, anchor }: { session: Session; anchor: DOMRect }) {
  const { t } = useLingui();
  const projects = useLists((state) => state.projects);
  const project = projects.find((item) => item.id === session.projectId);
  const origin = project?.worktree && projects.find((item) => item.id === project.worktree?.originProjectId);
  const git = useGitStatus(session.projectId)?.status;
  const branch = project?.worktree?.branch ?? git?.branch;
  const running = session.state === 'running' || session.state === 'starting';
  const status = running
    ? t`运行中`
    : session.state === 'waiting'
      ? t`等待处理`
      : session.state === 'failed'
        ? t`运行失败`
        : '';
  const server = useServerBadge(session.id);
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - 280));
  return createPortal(
    <div
      role="tooltip"
      style={{ left, top: anchor.bottom + 6 }}
      className="ui-floating-content pointer-events-none fixed z-(--z-tooltip) flex w-68 flex-col gap-1.5 rounded-xl bg-popover px-3.5 py-3 text-xs text-fg-2 shadow-peek animate-in fade-in-0 duration-[var(--duration-fast)]"
    >
      <span className="line-clamp-2 text-sm font-semibold text-fg">{session.title}</span>
      {server && (
        <span className={cn('flex min-w-0 items-center gap-1.5', server.offline && 'text-warning')}>
          <IconServer className="size-3.5 shrink-0 text-fg-3" />
          <span className="truncate">{server.label}</span>
          {server.alias !== server.name && <span className="shrink-0 font-mono text-2xs text-fg-4">{server.alias}</span>}
        </span>
      )}
      {project && !project.system && (
        <span className="flex min-w-0 items-center gap-1.5">
          <IconFolder className="size-3.5 shrink-0 text-fg-3" />
          <span className="truncate">{(origin || project).name}</span>
          {project.worktree && <span className="shrink-0 text-fg-4">{t`Worktree`}</span>}
        </span>
      )}
      {branch && (
        <span className="flex min-w-0 items-center gap-1.5">
          <IconGitBranch className="size-3.5 shrink-0 text-fg-3" />
          <span className="truncate font-mono text-2xs">{branch}</span>
        </span>
      )}
      {status && (
        <span className={cn('flex items-center gap-1.5', session.state === 'failed' && 'text-danger', session.state === 'waiting' && 'text-warning')}>
          {status}
        </span>
      )}
      {running && (
        <span className="mt-0.5 border-t border-line pt-2 text-fg-3">
          <Trans>关闭标签后仍在后台运行</Trans>
        </span>
      )}
    </div>,
    document.body,
  );
}
