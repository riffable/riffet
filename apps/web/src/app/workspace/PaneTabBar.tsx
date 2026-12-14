import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import {
  IconArrowDown,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconChevronDown,
  IconColumns2,
  IconEyeOff,
  IconGitCompare,
  IconList,
  IconPin,
  IconPinOff,
  IconPlus,
  IconRows2,
  IconX,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { comparePinnedSessions } from '@/lib/session-order';
import { cn } from '@/lib/utils';
import { ExpandSidebarButton } from '../ExpandSidebarButton';
import { FileIcon, splitPath } from '../panels/fileVisuals';
import { shortFileLabels } from '../session/toolView';
import { useShortcutHint } from '../shortcuts';
import { useLists, useStores } from '../state/stores';
import { canToggleCallListed } from '../useSidebarSessions';
import { ServerTag } from '../useServerLabel';
import { FileTabItem, HomeTabItem, ReviewTabItem, SessionHoverCard, SessionTabItem, SessionTabLead, type SharedTabEvents } from './PaneTabItems';
import type { ResolvedSplitOrientation, WorkspacePane, WorkspaceTab } from './types';

export interface PaneTabBarProps {
  pane: WorkspacePane;
  paneIndex: number;
  paneCount: number;
  isPrimaryPane: boolean;
  isActivePane: boolean;
  orientation?: ResolvedSplitOrientation;
  isManualOrientation?: boolean;
  onToggleOrientation?: () => void;
  onResetOrientation?: () => void;
  /** Whether the sidebar expand button should appear at the leading edge (only first pane when sidebar collapsed). */
  showExpandSidebar?: boolean;
  onExpandSidebar?: () => void;
  onFocusPane: () => void;
  onActivateTab: (tabId: string) => void;
  onKeepTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseRightTabs: (tabId: string) => void;
  onSplitTab: (tabId: string) => void;
  onMoveTab?: (tabId: string, direction: -1 | 1) => void;
  onNewSession?: () => void;
  onClosePane?: () => void;
  /** Portal target at the right end of the bar for the active session's header actions (TabChromeContext). */
  actionsRef?: (element: HTMLElement | null) => void;
}

const HOVER_CARD_MS = 600;
const FADE = 24;

const sameList = <T,>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

function ScrollZone({
  name,
  onOverflow,
  className,
  children,
}: {
  name: 'pins' | 'tabs';
  onOverflow?: (over: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ left: false, right: false });
  const overflow = useRef(onOverflow);
  overflow.current = onOverflow;

  const measure = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    const over = node.scrollWidth > node.clientWidth + 1;
    const left = over && node.scrollLeft > 2;
    const right = over && node.scrollLeft + node.clientWidth < node.scrollWidth - 2;
    setEdge((current) => (current.left === left && current.right === right ? current : { left, right }));
    overflow.current?.(over);
  }, []);

  useLayoutEffect(measure);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || node.scrollWidth <= node.clientWidth) return;
      event.preventDefault();
      node.scrollLeft += event.deltaY;
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer.disconnect();
      node.removeEventListener('wheel', onWheel);
    };
  }, [measure]);

  const mask: CSSProperties | undefined =
    edge.left || edge.right
      ? {
          maskImage: `linear-gradient(90deg, ${edge.left ? `transparent, #000 ${FADE}px` : '#000, #000'}, ${edge.right ? `#000 calc(100% - ${FADE}px), transparent` : '#000, #000'})`,
        }
      : undefined;

  return (
    <div
      ref={ref}
      role="tablist"
      data-zone={name}
      onScroll={measure}
      style={mask}
      className={cn('flex min-w-0 items-center gap-0.5 overflow-x-auto py-0.5 scrollbar-none', className)}
    >
      {children}
    </div>
  );
}

export const PaneTabBar = memo(function PaneTabBar({
  pane,
  paneIndex,
  paneCount,
  isPrimaryPane,
  isActivePane,
  orientation = 'horizontal',
  isManualOrientation = false,
  onToggleOrientation,
  onResetOrientation,
  showExpandSidebar = false,
  onExpandSidebar,
  onFocusPane,
  onActivateTab,
  onKeepTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseRightTabs,
  onSplitTab,
  onMoveTab,
  onNewSession,
  onClosePane,
  actionsRef,
}: PaneTabBarProps) {
  const { t } = useLingui();
  const { lists, handlers } = useStores();
  const newHint = useShortcutHint('newSession');
  const closeHint = useShortcutHint('tabClose');
  const splitHint = useShortcutHint('paneSplit');

  const paneFocused = paneCount <= 1 || isActivePane;

  const sessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of pane.tabs) {
      if (tab.kind === 'session') ids.add(tab.sessionId);
    }
    return ids;
  }, [pane.tabs]);

  const sessions = useLists(
    (state) => state.sessions.filter((session) => sessionIds.has(session.id)),
    sameList,
  );
  const sessionById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions],
  );

  const fileLabelById = useMemo(() => {
    const fileTabs = pane.tabs.filter((tab): tab is Extract<WorkspaceTab, { kind: 'file' }> => tab.kind === 'file');
    const labels = shortFileLabels(fileTabs.map((tab) => tab.path));
    return new Map(fileTabs.map((tab, index) => [tab.id, labels[index] ?? (splitPath(tab.path).name || tab.path)]));
  }, [pane.tabs]);

  const { pinnedTabs, normalTabs } = useMemo(() => {
    const pinned: { tab: Extract<WorkspaceTab, { kind: 'session' }>; session: Session }[] = [];
    const normal: WorkspaceTab[] = [];
    for (const tab of pane.tabs) {
      if (tab.kind === 'session') {
        const session = sessionById.get(tab.sessionId);
        if (!session || session.archivedAt) continue;
        if (isPrimaryPane && session.pinnedAt) {
          pinned.push({ tab, session });
        } else {
          normal.push(tab);
        }
      } else {
        normal.push(tab);
      }
    }
    if (pinned.length > 1) {
      pinned.sort((a, b) => comparePinnedSessions(a.session, b.session));
    }
    return { pinnedTabs: pinned.map((item) => item.tab), normalTabs: normal };
  }, [pane.tabs, sessionById, isPrimaryPane]);

  const orderedTabs = useMemo(() => [...pinnedTabs, ...normalTabs], [pinnedTabs, normalTabs]);
  const pinnedIdSet = useMemo(() => new Set(pinnedTabs.map((tab) => tab.id)), [pinnedTabs]);

  const activeTab = useMemo(
    () => orderedTabs.find((tab) => tab.id === pane.activeTabId),
    [orderedTabs, pane.activeTabId],
  );
  const stopId = activeTab?.id ?? orderedTabs[0]?.id;

  const [normalOverflow, setNormalOverflow] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const lastActive = useRef('');

  useLayoutEffect(() => {
    const node = barRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    const zone = node?.closest<HTMLElement>('[data-zone]');
    if (!node || !zone) return;
    const smooth = lastActive.current !== '' && lastActive.current !== pane.activeTabId;
    lastActive.current = pane.activeTabId;
    const box = zone.getBoundingClientRect();
    const tabRect = node.getBoundingClientRect();
    const left = tabRect.left - box.left - FADE;
    const right = tabRect.right - box.right + FADE;
    if (left < 0) zone.scrollBy({ left, behavior: smooth ? 'smooth' : 'instant' });
    else if (right > 0) zone.scrollBy({ left: right, behavior: smooth ? 'smooth' : 'instant' });
  }, [pane.activeTabId, orderedTabs]);

  const [card, setCard] = useState<{ sessionId: string; rect: DOMRect } | undefined>();
  const cardTimer = useRef<number | undefined>(undefined);
  const hideCard = useCallback(() => {
    window.clearTimeout(cardTimer.current);
    setCard(undefined);
  }, []);
  useEffect(() => () => window.clearTimeout(cardTimer.current), []);

  const [menu, setMenu] = useState<{ tabId: string; x: number; y: number; open: boolean } | undefined>();
  const menuOpen = menu?.open ?? false;

  const onHoverSession = useCallback(
    (node: HTMLElement | undefined, sessionId: string) => {
      hideCard();
      if (!node || menuOpen) return;
      cardTimer.current = window.setTimeout(
        () => setCard({ sessionId, rect: node.getBoundingClientRect() }),
        HOVER_CARD_MS,
      );
    },
    [hideCard, menuOpen],
  );

  const onMenu = useCallback(
    (event: MouseEvent, tabId: string) => {
      event.preventDefault();
      hideCard();
      setMenu({ tabId, x: event.clientX, y: event.clientY, open: true });
    },
    [hideCard],
  );

  const onTabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const node = event.target as HTMLElement;
    if (node.getAttribute('role') !== 'tab' || !node.dataset.tabId) return;
    const nodes = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"][data-tab-id]')];
    const at = nodes.indexOf(node);
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % nodes.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + nodes.length) % nodes.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? nodes.length - 1
              : -1;
    if (to >= 0) {
      event.preventDefault();
      nodes[to]?.focus();
      return;
    }
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    event.preventDefault();
    (nodes[at + 1] ?? nodes[at - 1])?.focus();
    onCloseTab(node.dataset.tabId);
  };

  const renderTab = (tab: WorkspaceTab, pinned: boolean) => {
    const active = tab.id === pane.activeTabId;
    const stop = tab.id === stopId;
    const shared: SharedTabEvents = {
      active,
      stop,
      paneFocused,
      onFocusPane,
      onActivateTab,
      onKeepTab,
      onCloseTab,
      onMenu,
    };
    if (tab.kind === 'session') {
      const session = sessionById.get(tab.sessionId);
      if (!session) return null;
      return (
        <SessionTabItem
          key={tab.id}
          {...shared}
          tab={tab}
          session={session}
          pinned={pinned}
          onHover={onHoverSession}
        />
      );
    }
    if (tab.kind === 'file') {
      return (
        <FileTabItem
          key={tab.id}
          {...shared}
          tab={tab}
          label={fileLabelById.get(tab.id) ?? (splitPath(tab.path).name || tab.path)}
          menuOpen={menuOpen}
        />
      );
    }
    if (tab.kind === 'review') {
      return <ReviewTabItem key={tab.id} {...shared} tab={tab} />;
    }
    return <HomeTabItem key={tab.id} {...shared} tab={tab} />;
  };

  const tabSummary = (tab: WorkspaceTab): { title: string; lead: ReactNode; objectId: string | undefined } => {
    if (tab.kind === 'session') {
      const session = sessionById.get(tab.sessionId);
      return {
        title: session?.title ?? '',
        lead: session ? <SessionTabLead session={session} /> : null,
        objectId: tab.sessionId,
      };
    }
    if (tab.kind === 'file') {
      const name = splitPath(tab.path).name || tab.path;
      return {
        title: fileLabelById.get(tab.id) ?? name,
        lead: <FileIcon entry={{ kind: 'file', name }} className="size-3.5 text-fg-3" />,
        objectId: tab.projectId,
      };
    }
    if (tab.kind === 'review') {
      return {
        title: t`文件改动`,
        lead: <IconGitCompare className="size-3.5 text-accent" aria-hidden />,
        objectId: undefined,
      };
    }
    return {
      title: t`新会话`,
      lead: <IconPlus className="size-3.5 text-fg-3" aria-hidden />,
      objectId: tab.projectId,
    };
  };

  const menuTab = menu ? orderedTabs.find((tab) => tab.id === menu.tabId) : undefined;
  const menuSession = menuTab?.kind === 'session' ? sessionById.get(menuTab.sessionId) : undefined;
  const isReviewTab = menuTab?.kind === 'review';
  const canSplitMenuTab = Boolean(
    menuTab
    && !isReviewTab
    && paneCount === 1
    && paneCount < WORKSPACE_PANE_BUDGET.maxPanes
    && pane.tabs.length > 1,
  );
  const canMoveOtherPane = Boolean(
    onMoveTab
    && menuTab
    && paneCount > 1
    && pane.tabs.length > 1,
  );
  const moveDirection: -1 | 1 = paneIndex === 0 ? 1 : -1;

  const othersToClose = menuTab
    ? normalTabs.filter((item) => item.id !== menuTab.id).length
    : 0;
  const rightToClose = menuTab
    ? (() => {
        const at = orderedTabs.findIndex((item) => item.id === menuTab.id);
        if (at < 0) return 0;
        return orderedTabs.slice(at + 1).filter((item) => !pinnedIdSet.has(item.id)).length;
      })()
    : 0;

  const isVertical = orientation === 'vertical';
  const showNewSessionButton = Boolean(onNewSession && isPrimaryPane);
  const showOrientationButton = Boolean(paneCount > 1 && paneIndex > 0 && onToggleOrientation);
  const showClosePaneButton = Boolean(paneCount > 1 && activeTab?.kind !== 'session' && onClosePane);

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-1 px-3',
        paneCount > 1 ? 'h-11 edge-b' : 'h-13',
        paneCount > 1 && (isActivePane ? 'bg-card' : 'bg-subtle'),
        showExpandSidebar && 'pl-2',
      )}
    >
      {showExpandSidebar && <ExpandSidebarButton onClick={onExpandSidebar} />}

      <div ref={barRef} onKeyDown={onTabKeys} className="flex min-w-0 flex-1 items-center gap-0.5 self-stretch">
        {pinnedTabs.length > 0 && (
          <ScrollZone name="pins" className="max-w-[45%] flex-none">
            {pinnedTabs.map((tab) => renderTab(tab, true))}
          </ScrollZone>
        )}
        {pinnedTabs.length > 0 && normalTabs.length > 0 && (
          <i aria-hidden className="mx-1.5 h-4 w-px shrink-0 self-center bg-line-strong" />
        )}
        <ScrollZone name="tabs" onOverflow={setNormalOverflow} className="shrink">
          {normalTabs.map((tab) => renderTab(tab, false))}
        </ScrollZone>

        {showNewSessionButton && (
          <Tip label={t`新会话`} kbd={paneFocused ? newHint : undefined}>
            <Button
              size="icon-sm"
              variant="quiet"
              className="shrink-0 self-center"
              aria-label={t`新会话`}
              onClick={onNewSession}
            >
              <IconPlus />
            </Button>
          </Tip>
        )}

        {normalOverflow && (
          <DropdownMenu>
            <Tip label={t`全部标签`}>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="quiet" className="shrink-0 self-center" aria-label={t`全部标签`}>
                  <IconChevronDown />
                </Button>
              </DropdownMenuTrigger>
            </Tip>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuRadioGroup
                value={pane.activeTabId}
                onValueChange={(id) => {
                  onFocusPane();
                  onActivateTab(id);
                }}
              >
                {orderedTabs.map((tab) => {
                  const summary = tabSummary(tab);
                  return (
                    <DropdownMenuRadioItem key={tab.id} value={tab.id}>
                      <span className="grid size-4 shrink-0 place-items-center">{summary.lead}</span>
                      <span className="min-w-0 flex-1 truncate">{summary.title}</span>
                      {summary.objectId && (
                        <ServerTag objectId={summary.objectId} className="max-w-20 shrink-0 truncate text-2xs text-fg-4" />
                      )}
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <div ref={actionsRef} className="flex shrink-0 items-center empty:hidden" />

        {showOrientationButton && (
          <Tip label={isVertical ? t`切换为左右分屏` : t`切换为上下分屏`}>
            <Button
              size="icon-sm"
              variant="quiet"
              className="shrink-0"
              aria-label={isVertical ? t`切换为左右分屏` : t`切换为上下分屏`}
              onClick={(event) => {
                event.stopPropagation();
                onToggleOrientation?.();
              }}
            >
              {isVertical ? <IconColumns2 /> : <IconRows2 />}
            </Button>
          </Tip>
        )}

        {showClosePaneButton && (
          <Tip label={t`关闭窗格`}>
            <Button
              size="icon-sm"
              variant="quiet"
              className="shrink-0"
              aria-label={t`关闭窗格`}
              onClick={(event) => {
                event.stopPropagation();
                onClosePane?.();
              }}
            >
              <IconX />
            </Button>
          </Tip>
        )}
      </div>

      {menu && menuTab && (
        <DropdownMenu open={menu.open} onOpenChange={(open) => setMenu((current) => current && { ...current, open })}>
          <DropdownMenuTrigger asChild>
            <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: menu.x, top: menu.y }} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={0} className="w-56">
            {menuTab.preview && (
              <DropdownMenuItem onSelect={() => onKeepTab(menuTab.id)}>
                <Trans>固定标签</Trans>
              </DropdownMenuItem>
            )}
            {menuSession && (
              <DropdownMenuItem onSelect={() => handlers.sessionAction(menuSession, 'pin')}>
                {menuSession.pinnedAt ? (
                  <>
                    <IconPinOff />
                    <Trans>取消置顶</Trans>
                  </>
                ) : (
                  <>
                    <IconPin />
                    <Trans>置顶会话</Trans>
                  </>
                )}
              </DropdownMenuItem>
            )}
            {menuSession && canToggleCallListed(menuSession, lists.get().sessions, lists.get().projects) && (
              <DropdownMenuItem onSelect={() => handlers.sessionAction(menuSession, 'listed')}>
                {menuSession.listed ? (
                  <>
                    <IconEyeOff />
                    <Trans>移出会话列表</Trans>
                  </>
                ) : (
                  <>
                    <IconList />
                    <Trans>加入会话列表</Trans>
                  </>
                )}
              </DropdownMenuItem>
            )}
            {(canSplitMenuTab || canMoveOtherPane) && (menuTab.preview || Boolean(menuSession)) && (
              <DropdownMenuSeparator />
            )}
            {canSplitMenuTab && (
              <DropdownMenuItem onSelect={() => onSplitTab(menuTab.id)}>
                {isVertical ? <IconRows2 /> : <IconColumns2 />}
                <Trans>并排打开</Trans>
                {splitHint && <span className="ml-auto pl-4 text-xs text-fg-4">{splitHint}</span>}
              </DropdownMenuItem>
            )}
            {canMoveOtherPane && (
              <DropdownMenuItem onSelect={() => onMoveTab?.(menuTab.id, moveDirection)}>
                {isVertical
                  ? (moveDirection < 0 ? <IconArrowUp /> : <IconArrowDown />)
                  : (moveDirection < 0 ? <IconArrowLeft /> : <IconArrowRight />)}
                <Trans>移到另一栏</Trans>
              </DropdownMenuItem>
            )}
            {paneCount > 1 && onToggleOrientation && (
              <DropdownMenuItem onSelect={() => onToggleOrientation()}>
                {isVertical ? <IconColumns2 /> : <IconRows2 />}
                {isVertical ? <Trans>切换为左右分屏</Trans> : <Trans>切换为上下分屏</Trans>}
              </DropdownMenuItem>
            )}
            {paneCount > 1 && isManualOrientation && onResetOrientation && (
              <DropdownMenuItem onSelect={() => onResetOrientation()}>
                <Trans>分屏方向：跟随窗口</Trans>
              </DropdownMenuItem>
            )}
            {(menuTab.preview || Boolean(menuSession) || canSplitMenuTab || canMoveOtherPane) && (
              <DropdownMenuSeparator />
            )}
            <DropdownMenuItem onSelect={() => onCloseTab(menuTab.id)}>
              <Trans>关闭</Trans>
              {closeHint && <span className="ml-auto pl-4 text-xs text-fg-4">{closeHint}</span>}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={othersToClose === 0} onSelect={() => onCloseOtherTabs(menuTab.id)}>
              <Trans>关闭其他标签</Trans>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={rightToClose === 0} onSelect={() => onCloseRightTabs(menuTab.id)}>
              <Trans>关闭右侧标签</Trans>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {card && sessionById.get(card.sessionId) && !menuOpen && (
        <SessionHoverCard session={sessionById.get(card.sessionId)!} anchor={card.rect} />
      )}
    </div>
  );
});
