import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import { isDoneUnseen, type ModelInfo, type Session } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import {
  IconCalendarClock, IconFolder, IconGitBranch, IconMessageSquareText, IconServer, IconSquareTerminal,
  IconTag, IconTarget,
} from '@/components/icons';
import { Badge, Spinner, StatusDot } from '@/components/ui/controls';
import { agentMarkStyle, backendSelection, sessionBackend, useBackendLabel } from '@/lib/backends';
import { cachedCatalog } from '@/lib/catalog-cache';
import { catalogEntry, catalogParams, parseSelection, selectionTags } from '@/lib/models';
import { serverOfObject } from '@/lib/server-routing';
import { isActiveSession, sessionActivityAt } from '@/lib/session-order';
import { cleanLabel, cn, formatDateTime, relativeTime } from '@/lib/utils';
import { useGitStatus } from './state/gitStatusStore';
import { useCatalog, useLists, useNav, useStores, useWorkItems } from './state/stores';
import { useServerBadge } from './useServerLabel';
import { StatusIcon, useStatusLabel } from './work-items/parts';

export interface HoverCardAnchor {
  row: DOMRect;
  container?: DOMRect;
}

export interface HoverCardState<T> {
  data: T;
  anchor: HoverCardAnchor;
}

function menuOpen(): boolean {
  return Boolean(document.querySelector('[data-radix-menu-content], [role="menu"]'));
}

/**
 * Shared hover-card controller for list rows and tabs: waits before first appearing so sweeping
 * the pointer over rows never flashes cards, swaps quickly while gliding between adjacent rows,
 * and dismisses immediately on click, scroll, key press, or window blur.
 */
export function useHoverCard<T>({
  initialDelayMs = 450,
  swapDelayMs = 80,
  hideDelayMs = 120,
  disabled = false,
}: {
  initialDelayMs?: number;
  swapDelayMs?: number;
  hideDelayMs?: number;
  disabled?: boolean;
} = {}) {
  const [card, setCard] = useState<HoverCardState<T>>();
  const cardRef = useRef<HoverCardState<T>>(undefined);
  cardRef.current = card;
  const showTimer = useRef<number | undefined>(undefined);
  const hideTimer = useRef<number | undefined>(undefined);

  const clearTimers = useCallback(() => {
    window.clearTimeout(showTimer.current);
    window.clearTimeout(hideTimer.current);
    showTimer.current = undefined;
    hideTimer.current = undefined;
  }, []);

  const hideNow = useCallback(() => {
    clearTimers();
    setCard(undefined);
  }, [clearTimers]);

  const onHover = useCallback((node: HTMLElement | undefined, data: T) => {
    window.clearTimeout(showTimer.current);
    showTimer.current = undefined;
    if (!node || disabled || menuOpen()) {
      if (!node && cardRef.current) {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => setCard(undefined), hideDelayMs);
      } else if (disabled || menuOpen()) {
        hideNow();
      }
      return;
    }
    window.clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
    const delay = cardRef.current ? swapDelayMs : initialDelayMs;
    showTimer.current = window.setTimeout(() => {
      if (!node.isConnected || menuOpen()) return;
      const row = node.getBoundingClientRect();
      if (row.width === 0 || row.height === 0) return;
      const container = node.closest('nav')?.getBoundingClientRect();
      setCard({ data, anchor: { row, container } });
    }, delay);
  }, [disabled, hideDelayMs, hideNow, initialDelayMs, swapDelayMs]);

  useEffect(() => {
    if (disabled) hideNow();
  }, [disabled, hideNow]);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (!card) return;
    const dismiss = () => hideNow();
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', dismiss, true);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', dismiss, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [card, hideNow]);

  return { card, onHover, hideNow };
}

function resolveModelSummary(session: Session, catalog: ModelInfo[]): string | undefined {
  if (!session.model) return undefined;
  const backend = sessionBackend(session);
  const resolved = catalog.length ? backendSelection(backend, catalog, session.model) : session.model;
  const { model, params } = parseSelection(resolved);
  const info = catalogEntry(catalog, model);
  if (!info) {
    const tags = [
      params.thinking === 'false' ? 'No thinking' : params.effort && params.effort !== 'default' ? params.effort : undefined,
      params.fast === 'true' ? 'Fast' : undefined,
      params.max === 'true' ? 'MAX' : undefined,
    ].filter(Boolean);
    return [model, ...tags].join(' ');
  }
  const tags = selectionTags(catalogParams(catalog, info.value, params));
  return [cleanLabel(info.name), tags.effort, tags.fast && 'Fast', tags.max && 'MAX', tags.context].filter(Boolean).join(' ');
}

/**
 * Structured hover card for a sidebar session row or tab: full title, live status, Agent & model
 * selection, project/worktree/branch, linked task, exact activity timestamp, and tags. Only mounts
 * for the single hovered item so idle rows pay zero formatting cost.
 */
export function SessionHoverCard({
  session,
  anchor,
  placement = 'right',
  variant = 'sidebar',
}: {
  session: Session;
  anchor: HoverCardAnchor;
  placement?: 'right' | 'bottom';
  variant?: 'sidebar' | 'tab';
}) {
  const { t } = useLingui();
  const cardRef = useRef<HTMLDivElement>(null);
  const { catalog: catalogStore } = useStores();
  const backends = useCatalog((state) => state.backends);
  const catalogResult = useCatalog((state) => state.result);
  const selectedId = useNav((state) => state.sessionId);
  const projects = useLists((state) => state.projects);
  const project = projects.find((item) => item.id === session.projectId);
  const origin = project?.worktree && projects.find((item) => item.id === project.worktree?.originProjectId);
  const git = useGitStatus(session.projectId)?.status;
  const branch = project?.worktree?.branch ?? git?.branch;
  const server = useServerBadge(session.id);
  const backend = sessionBackend(session);
  const agentLabel = useBackendLabel()(backend);
  const serverId = serverOfObject(session.id);
  const catalog = (
    (selectedId === session.id && catalogResult?.entry.backendId === backend && catalogResult.entry.models.length
      ? catalogResult.entry.models
      : undefined)
    ?? catalogStore.peek({
      projectId: session.projectId,
      sessionId: session.id,
      backendId: backend,
      profileId: session.backendProfileId,
      ...(serverId ? { serverId } : {}),
    })?.models
    ?? (serverId ? cachedCatalog(`${session.projectId}:${backend}:${session.backendProfileId ?? 'default'}`)?.models : undefined)
    ?? (!serverId ? backends.find((entry) => entry.backendId === backend)?.models : undefined)
    ?? []
  );
  const modelSummary = resolveModelSummary(session, catalog);
  const workItem = useWorkItems((state) => session.workItemId ? state.summaries?.find((entry) => entry.id === session.workItemId) : undefined);
  const statusLabel = useStatusLabel();

  const running = isActiveSession(session) && session.state !== 'waiting';
  const waiting = session.state === 'waiting';
  const failed = session.state === 'failed';
  const unread = selectedId !== session.id && isDoneUnseen(session);
  const title = (session.displayTitle ?? session.title).trim() || t`新会话`;
  const activityAt = sessionActivityAt(session);
  const activity = [relativeTime(activityAt), formatDateTime(activityAt)].filter(Boolean).join(' · ');
  const tags = session.tags.filter(Boolean);
  const shownTags = tags.slice(0, 4);
  const extraTags = tags.length - shownTags.length;

  useLayoutEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    let left: number;
    let top: number;
    if (placement === 'right') {
      left = (anchor.container?.right ?? anchor.row.right) + 8;
      if (left + rect.width > window.innerWidth - 8) left = (anchor.container?.left ?? anchor.row.left) - rect.width - 8;
      left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8));
      top = Math.max(8, Math.min(anchor.row.top - 4, window.innerHeight - rect.height - 8));
    } else {
      left = Math.max(8, Math.min(anchor.row.left, window.innerWidth - rect.width - 8));
      top = anchor.row.bottom + 6;
      if (top + rect.height > window.innerHeight - 8) top = anchor.row.top - rect.height - 6;
      top = Math.max(8, Math.min(top, window.innerHeight - rect.height - 8));
    }
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  });

  const initialLeft = placement === 'right'
    ? (anchor.container?.right ?? anchor.row.right) + 8
    : Math.max(8, Math.min(anchor.row.left, window.innerWidth - 280));
  const initialTop = placement === 'right' ? Math.max(8, anchor.row.top - 4) : anchor.row.bottom + 6;

  const statusText = waiting ? t`等待处理`
    : failed ? (session.error ? t`运行失败 · ${session.error}` : t`运行失败`)
      : running ? (session.activeSince ? t`运行中 · 已持续 ${relativeTime(session.activeSince)}` : t`运行中`)
        : session.terminalHold ? t({ message: '在终端中运行', context: 'session-hover-card' })
          : session.archivedAt ? t`已归档`
            : unread ? t`有未读回复`
              : '';

  return createPortal(
    <div
      ref={cardRef}
      role="tooltip"
      style={{ left: initialLeft, top: initialTop }}
      className="ui-floating-content pointer-events-none fixed z-(--z-tooltip) flex w-68 flex-col gap-2 rounded-xl bg-popover px-3.5 py-3 text-xs text-fg-2 shadow-peek animate-in fade-in-0 duration-[var(--duration-fast)]"
    >
      <div className="flex items-start gap-1.5">
        {session.terminalHold ? (
          <IconSquareTerminal className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
        ) : running ? (
          <Spinner className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
        ) : waiting ? (
          <StatusDot tone="warning" className="mt-1.5 size-2 shrink-0" />
        ) : failed ? (
          <StatusDot tone="danger" className="mt-1.5 size-2 shrink-0" />
        ) : unread ? (
          <StatusDot tone="accent" className="mt-1.5 size-2 shrink-0" />
        ) : null}
        <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm font-semibold leading-snug text-fg">{title}</span>
      </div>

      <div className="flex flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5">
          {backend === 'chat'
            ? <IconMessageSquareText className="size-3.5 shrink-0 text-fg-4" />
            : <AgentLogo backend={backend} size={13} style={agentMarkStyle(backend)} />}
          <span className="min-w-0 truncate">{[agentLabel, modelSummary].filter(Boolean).join(' · ')}</span>
        </span>

        {server && (
          <span className={cn('flex min-w-0 items-center gap-1.5', server.offline && 'text-warning')}>
            <IconServer className={cn('size-3.5 shrink-0', server.offline ? 'text-warning' : 'text-fg-4')} />
            <span className="min-w-0 truncate">{server.label}</span>
            {server.alias !== server.name && <span className="shrink-0 font-mono text-2xs text-fg-4">{server.alias}</span>}
          </span>
        )}

        {project && !project.system && (
          <span className="flex min-w-0 items-center gap-1.5">
            <IconFolder className="size-3.5 shrink-0 text-fg-4" />
            <span className="min-w-0 truncate">{(origin || project).name}</span>
            {project.worktree && <span className="shrink-0 text-fg-4">worktree</span>}
          </span>
        )}

        {branch && (
          <span className="flex min-w-0 items-center gap-1.5">
            <IconGitBranch className="size-3.5 shrink-0 text-fg-4" />
            <span className="min-w-0 truncate font-mono text-2xs">{branch}</span>
          </span>
        )}

        {workItem && (
          <span className="flex min-w-0 items-center gap-1.5">
            <StatusIcon status={workItem.status} running={running} className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{t`任务 #${workItem.number}`} · {statusLabel(workItem.status)}</span>
          </span>
        )}

        {session.goal?.objective && (
          <span className="flex min-w-0 items-center gap-1.5">
            <IconTarget className="size-3.5 shrink-0 text-fg-4" />
            <span className="min-w-0 truncate">{session.goal.objective}</span>
          </span>
        )}

        {statusText && (
          <span className={cn('line-clamp-2 break-words', failed && 'text-danger', waiting && 'text-warning', unread && !failed && !waiting && 'text-accent')}>
            {statusText}
          </span>
        )}

        {activity && (
          <span className="flex min-w-0 items-center gap-1.5 text-fg-3">
            <IconCalendarClock className="size-3.5 shrink-0 text-fg-4" />
            <span className="min-w-0 truncate tabular-nums">{activity}</span>
          </span>
        )}

        {shownTags.length > 0 && (
          <div className="mt-0.5 flex min-w-0 items-start gap-1.5">
            <IconTag className="mt-1 size-3.5 shrink-0 text-fg-4" />
            <div className="flex min-w-0 flex-wrap gap-1">
              {shownTags.map((tag) => <Badge key={tag} className="max-w-28 truncate font-normal">{tag}</Badge>)}
              {extraTags > 0 && <Badge className="font-normal">+{extraTags}</Badge>}
            </div>
          </div>
        )}
      </div>

      {variant === 'tab' && running && (
        <span className="border-t border-line pt-2 text-fg-3"><Trans>关闭标签后仍在后台运行</Trans></span>
      )}
    </div>,
    document.body,
  );
}
