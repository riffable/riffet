import { useCollaborationNavigation } from '../automations/workflows/navigation';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import type { ProjectRecord, PromptContextReference } from '@/lib/api';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { IconColumns2, IconRows2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/controls';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { TabChromeContext, type TabChrome } from '../tabs/chrome';
import { useLists, useStores } from '../state/stores';
import { quoteIntoComposer } from '../session/composerQuotes';
import { readDraft, writeDraft } from '../session/composerDraft';
import { joinQuotes, splitQuotes } from '../session/quotes';
import { FileDiffView } from '../panels/FileDiffDialog';
import { PaneTabBar } from './PaneTabBar';
import { activeSessionIdOf, resolveSplitOrientation, shouldShowPaneTabs } from './workspaceStore';
import { useWorkspace } from './useWorkspace';
import type { ResolvedSplitOrientation, WorkspacePane, WorkspaceTab } from './types';

const CollaborationRun = lazy(() => import('../automations/workflows/RunDetails').then(module => ({ default: module.CollaborationRun })));
const FileTabView = lazy(() => import('../panels/FileTabView').then((module) => ({ default: module.FileTabView })));

const loadingPane = <div className="flex min-h-0 flex-1 items-center justify-center p-5"><Spinner /></div>;

function paneTitle(pane: WorkspacePane, sessions: ReadonlyMap<string, Session>, fallback: string, reviewLabel: string, collaborationLabel: string): string {
  const active = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
  if (!active) return fallback;
  if (active.kind === 'session') return sessions.get(active.sessionId)?.title || fallback;
  if (active.kind === 'file') return active.path.split('/').at(-1) || active.path;
  if (active.kind === 'collaboration') return collaborationLabel;
  if (active.kind === 'review') return active.path ? active.path.split('/').at(-1) || reviewLabel : reviewLabel;
  return fallback;
}

export interface WorkspaceCanvasProps {
  visible: boolean;
  /** True when the global strip tab bar is rendered above the canvas (single-pane strip mode). */
  usesOuterStrip: boolean;
  onSplitDirection: (direction: ResolvedSplitOrientation | undefined) => void;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onNewSession: () => void;
  renderSession: (session: Session, pane: WorkspacePane, isActivePane: boolean, isRightmostPane: boolean, siblingSessionId?: string) => ReactNode;
  onError: (message: string) => void;
}

/**
 * Two-pane desktop workspace canvas (docs/WORKSPACE-PANES.md).
 * Renders 1–2 panes along either the horizontal (landscape) or vertical (portrait) axis with
 * zero-rerender drag resizing via CSS variables, automatic single-pane collapse when the viewport
 * cannot fit two panes along the active axis, and per-pane `TabChromeContext` so session headers
 * seamlessly portal into their own pane bar.
 */
export function WorkspaceCanvas({
  visible,
  usesOuterStrip,
  onSplitDirection,
  sidebarCollapsed,
  onExpandSidebar,
  onNewSession,
  renderSession,
  onError,
}: WorkspaceCanvasProps) {
  const { t } = useLingui();
  const { workspace, ui, handlers } = useStores();
  const state = useWorkspace((value) => value);
  const sessions = useLists((value) => value.sessions);
  const projects = useLists((value) => value.projects);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      setContainerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const sessionById = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions]);
  const projectById = useMemo(() => new Map(projects.map((item) => [item.id, item])), [projects]);

  const orientation: ResolvedSplitOrientation = resolveSplitOrientation(
    state.splitOrientation,
    containerSize.width,
    containerSize.height,
  );
  const isVertical = orientation === 'vertical';
  const fitsHorizontal = containerSize.width === 0 || containerSize.width >= WORKSPACE_PANE_BUDGET.minPaneWidthPx * 2;
  const fitsVertical = containerSize.height === 0 || containerSize.height >= WORKSPACE_PANE_BUDGET.minPaneHeightPx * 2;
  const canToggleOrientation = isVertical ? fitsHorizontal : fitsVertical;
  const axisSize = isVertical ? containerSize.height : containerSize.width;
  const minPaneAxisPx = isVertical ? WORKSPACE_PANE_BUDGET.minPaneHeightPx : WORKSPACE_PANE_BUDGET.minPaneWidthPx;

  const visibleCapacity = axisSize > 0
    ? Math.max(1, Math.min(WORKSPACE_PANE_BUDGET.maxPanes, Math.floor(axisSize / minPaneAxisPx)))
    : WORKSPACE_PANE_BUDGET.maxPanes;
  const collapsed = state.panes.length > visibleCapacity;
  const visiblePanes = useMemo(
    () => collapsed
      ? [state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0]!]
      : state.panes,
    [collapsed, state.panes, state.activePaneId],
  );
  const splitDirection = axisSize > 0 && visibleCapacity > 1 ? orientation : undefined;
  useLayoutEffect(() => {
    onSplitDirection(splitDirection);
    return () => onSplitDirection(undefined);
  }, [onSplitDirection, splitDirection]);
  // Normalize visible weights so flex-grow sums to 1 (in CSS Flexbox a total flex-grow < 1 leaves empty space).
  const visibleTotalWeight = visiblePanes.reduce((sum, item) => sum + (item.weight || 1), 0) || 1;

  // Sync baseline CSS flex weights whenever pane count or stored weights change.
  const weightsKey = visiblePanes.map((pane) => pane.weight).join(',');
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    for (let index = 0; index < visiblePanes.length; index += 1) {
      const normalized = visiblePanes.length === 1 ? 1 : (visiblePanes[index]!.weight || 1) / visibleTotalWeight;
      node.style.setProperty(`--pane-w-${index}`, String(normalized));
    }
  }, [weightsKey, visiblePanes, visibleTotalWeight]);

  const activeSessionId = useMemo(() => activeSessionIdOf(state), [state]);
  const activeSession = activeSessionId ? sessionById.get(activeSessionId) : undefined;

  const sendReferenceToActiveSession = useCallback((projectId: string, reference: PromptContextReference) => {
    if (activeSession && activeSession.projectId === projectId) {
      ui.addReferenceFor(activeSession.id, reference);
      return;
    }
    // Look for any other open conversation in the same project before falling back to a new conversation draft.
    for (const pane of workspace.get().panes) {
      for (const tab of pane.tabs) {
        if (tab.kind !== 'session') continue;
        const candidate = sessionById.get(tab.sessionId);
        if (candidate && candidate.projectId === projectId) {
          ui.addReferenceFor(candidate.id, reference);
          return;
        }
      }
    }
    if (!handlers.quoteInProject(projectId, reference)) {
      ui.addReference(reference);
    }
  }, [activeSession, handlers, sessionById, ui, workspace]);

  const sendCommentToSession = useCallback((targetSessionId: string, comment: string) => {
    const quoted = comment.trim();
    if (!quoted) return;
    if (!quoteIntoComposer(targetSessionId, quoted)) {
      const stored = readDraft(targetSessionId);
      const existing = splitQuotes(stored.text);
      writeDraft(targetSessionId, { ...stored, text: joinQuotes([...existing.quotes, quoted], existing.body) });
      workspace.openSession(targetSessionId, { keep: true });
    } else {
      const targetPane = workspace.get().panes.find((pane) => pane.tabs.some((tab) => tab.kind === 'session' && tab.sessionId === targetSessionId));
      if (targetPane) workspace.focusPane(targetPane.id);
    }
  }, [workspace]);

  const previewResize = useCallback((dividerIndex: number, leadPx: number) => {
    const node = containerRef.current;
    if (!node || visiblePanes.length < 2) return;
    const totalPx = isVertical ? node.clientHeight : node.clientWidth;
    if (totalPx <= 0) return;
    const totalWeight = visiblePanes.reduce((sum, pane) => sum + (pane.weight || 1), 0);
    const pairWeight = (visiblePanes[dividerIndex]?.weight ?? 1) + (visiblePanes[dividerIndex + 1]?.weight ?? 1);
    const pairPx = (pairWeight / totalWeight) * totalPx;
    const minPx = isVertical ? WORKSPACE_PANE_BUDGET.minPaneHeightPx : WORKSPACE_PANE_BUDGET.minPaneWidthPx;
    const clampedLead = Math.min(Math.max(minPx, leadPx), Math.max(minPx, pairPx - minPx));
    const ratio = pairPx > 0 ? clampedLead / pairPx : 0.5;
    const normalizedPair = totalWeight > 0 ? pairWeight / totalWeight : 1;
    node.style.setProperty(`--pane-w-${dividerIndex}`, String(normalizedPair * ratio));
    node.style.setProperty(`--pane-w-${dividerIndex + 1}`, String(normalizedPair * (1 - ratio)));
  }, [isVertical, visiblePanes]);

  const commitResize = useCallback((dividerIndex: number, leadPx: number) => {
    const node = containerRef.current;
    if (!node || visiblePanes.length < 2) return;
    const totalPx = isVertical ? node.clientHeight : node.clientWidth;
    if (totalPx <= 0) return;
    const weights = visiblePanes.map((pane) => pane.weight || 1);
    const totalWeight = weights.reduce((sum, item) => sum + item, 0);
    const pairWeight = weights[dividerIndex]! + weights[dividerIndex + 1]!;
    const pairPx = (pairWeight / totalWeight) * totalPx;
    const minPx = isVertical ? WORKSPACE_PANE_BUDGET.minPaneHeightPx : WORKSPACE_PANE_BUDGET.minPaneWidthPx;
    const clampedLead = Math.min(Math.max(minPx, leadPx), Math.max(minPx, pairPx - minPx));
    const ratio = pairPx > 0 ? clampedLead / pairPx : 0.5;
    weights[dividerIndex] = pairWeight * ratio;
    weights[dividerIndex + 1] = pairWeight * (1 - ratio);
    workspace.resizePanes(weights);
  }, [isVertical, visiblePanes, workspace]);

  const resetWeights = useCallback(() => {
    workspace.resizePanes(state.panes.map(() => 1));
  }, [state.panes, workspace]);

  const toggleOrientation = useCallback(() => {
    workspace.toggleSplitOrientation(orientation);
  }, [orientation, workspace]);

  const resetOrientation = useCallback(() => {
    workspace.setSplitOrientation('auto');
  }, [workspace]);

  return (
    <div ref={containerRef} data-workspace-orientation={orientation} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {collapsed && state.panes.length > 1 && (
        <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto bg-bg-subtle px-2 edge-b">
          {state.panes.map((pane, index) => {
            const active = pane.id === state.activePaneId;
            return (
              <Button
                key={pane.id}
                size="xs"
                variant={active ? 'secondary' : 'quiet'}
                onClick={() => workspace.focusPane(pane.id)}
                className="max-w-44"
              >
                <span className="truncate">{paneTitle(pane, sessionById, t`窗格 ${index + 1}`, t`文件改动`, t`Agent 协作`)}</span>
              </Button>
            );
          })}
          {canToggleOrientation && (
            <Tip label={isVertical ? t`切换为左右分屏` : t`切换为上下分屏`}>
              <Button
                size="icon-xs"
                variant="quiet"
                className="ml-auto shrink-0"
                aria-label={isVertical ? t`切换为左右分屏` : t`切换为上下分屏`}
                onClick={toggleOrientation}
              >
                {isVertical ? <IconColumns2 /> : <IconRows2 />}
              </Button>
            </Tip>
          )}
        </div>
      )}
      <div className={cn('flex min-h-0 min-w-0 flex-1', isVertical && 'flex-col')}>
        {visiblePanes.map((pane, index) => {
          const isPrimaryPane = state.panes[0]?.id === pane.id;
          const isActivePane = pane.id === state.activePaneId;
          const hasDocOrReview = pane.tabs.some((tab) => tab.kind !== 'session');
          const showBar = !(usesOuterStrip && state.panes.length === 1 && !hasDocOrReview)
            && shouldShowPaneTabs(state, pane);
          const normalizedWeight = visiblePanes.length === 1 ? 1 : (pane.weight || 1) / visibleTotalWeight;
          const leadSizePx = axisSize > 0 ? Math.round(normalizedWeight * axisSize) : minPaneAxisPx;
          const nextPane = visiblePanes[index + 1];
          const pairPx = nextPane && axisSize > 0
            ? Math.round((((pane.weight || 1) + (nextPane.weight || 1)) / visibleTotalWeight) * axisSize)
            : axisSize;
          const maxLeadPx = Math.max(minPaneAxisPx, pairPx - minPaneAxisPx);
          // The global right-panel toggle lives in the top-right corner of the canvas: pane 0 in a vertical split, last pane in a horizontal split.
          const isTopRightPane = isVertical ? index === 0 : index === visiblePanes.length - 1;
          const otherPane = visiblePanes.length > 1 ? visiblePanes[index === 0 ? 1 : 0] : undefined;
          const otherTab = otherPane
            ? (otherPane.tabs.find((tab) => tab.id === otherPane.activeTabId) ?? otherPane.tabs[0])
            : undefined;
          const siblingSessionId = otherTab?.kind === 'session' ? otherTab.sessionId : undefined;
          return (
            <div key={pane.id} className="contents">
              <WorkspacePaneSlot
                visible={visible}
                pane={pane}
                paneIndex={index}
                paneCount={state.panes.length}
                isPrimaryPane={isPrimaryPane}
                isActivePane={isActivePane}
                isTopRightPane={isTopRightPane}
                siblingSessionId={siblingSessionId}
                orientation={orientation}
                isManualOrientation={state.splitOrientation !== 'auto'}
                onToggleOrientation={!collapsed && visiblePanes.length > 1 && canToggleOrientation ? toggleOrientation : undefined}
                onResetOrientation={state.splitOrientation !== 'auto' ? resetOrientation : undefined}
                showBar={showBar}
                showExpandSidebar={index === 0 && sidebarCollapsed && !usesOuterStrip}
                style={(visiblePanes.length === 1
                  ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
                  : { flexGrow: `var(--pane-w-${index}, ${normalizedWeight})`, flexShrink: 1, flexBasis: 0 }) as CSSProperties}
                sessionById={sessionById}
                projectById={projectById}
                activeSessionId={activeSessionId}
                activeSession={activeSession}
                lastDiffPathBySession={state.lastDiffPathBySession}
                onExpandSidebar={onExpandSidebar}
                onNewSession={onNewSession}
                renderSession={renderSession}
                onSendReference={sendReferenceToActiveSession}
                onSendComment={sendCommentToSession}
                onError={onError}
              />
              {!collapsed && index < visiblePanes.length - 1 && (
                isVertical ? (
                  <div className="relative h-px shrink-0 bg-line">
                    <ResizeHandle
                      axis="y"
                      grow={1}
                      value={leadSizePx}
                      min={minPaneAxisPx}
                      max={maxLeadPx}
                      label={t`调整分屏高度`}
                      onPreview={(height) => previewResize(index, height)}
                      onChange={(height) => commitResize(index, height)}
                      onReset={resetWeights}
                      className="absolute inset-x-0 -top-1.5 h-3"
                    />
                  </div>
                ) : (
                  <div className="relative w-px shrink-0 bg-line">
                    <ResizeHandle
                      axis="x"
                      grow={1}
                      value={leadSizePx}
                      min={minPaneAxisPx}
                      max={maxLeadPx}
                      label={t`调整分屏宽度`}
                      onPreview={(width) => previewResize(index, width)}
                      onChange={(width) => commitResize(index, width)}
                      onReset={resetWeights}
                      className="absolute inset-y-0 -left-1.5 w-3"
                    />
                  </div>
                )
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface WorkspacePaneSlotProps {
  visible: boolean;
  pane: WorkspacePane;
  paneIndex: number;
  paneCount: number;
  isPrimaryPane: boolean;
  isActivePane: boolean;
  isTopRightPane: boolean;
  siblingSessionId?: string;
  orientation: ResolvedSplitOrientation;
  isManualOrientation: boolean;
  onToggleOrientation?: () => void;
  onResetOrientation?: () => void;
  showBar: boolean;
  showExpandSidebar: boolean;
  style: CSSProperties;
  sessionById: ReadonlyMap<string, Session>;
  projectById: ReadonlyMap<string, ProjectRecord>;
  activeSessionId: string;
  activeSession?: Session;
  lastDiffPathBySession: Record<string, string>;
  onExpandSidebar: () => void;
  onNewSession: () => void;
  renderSession: (session: Session, pane: WorkspacePane, isActivePane: boolean, isRightmostPane: boolean, siblingSessionId?: string) => ReactNode;
  onSendReference: (projectId: string, reference: PromptContextReference) => void;
  onSendComment: (sessionId: string, comment: string) => void;
  onError: (message: string) => void;
}

function WorkspacePaneSlot({
  visible,
  pane,
  paneIndex,
  paneCount,
  isPrimaryPane,
  isActivePane,
  isTopRightPane,
  siblingSessionId,
  orientation,
  isManualOrientation,
  onToggleOrientation,
  onResetOrientation,
  showBar,
  showExpandSidebar,
  style,
  sessionById,
  projectById,
  activeSessionId,
  activeSession,
  lastDiffPathBySession,
  onExpandSidebar,
  onNewSession,
  renderSession,
  onSendReference,
  onSendComment,
  onError,
}: WorkspacePaneSlotProps) {
  const { t } = useLingui();
  const { workspace } = useStores();
  const openCollaboration = useCollaborationNavigation();
  const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null);
  const chrome = useMemo<TabChrome | null>(() => (showBar ? { actions: actionsEl } : null), [showBar, actionsEl]);
  const activeTab: WorkspaceTab | undefined = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
  const paneFocus = useCallback(() => {
    if (!isActivePane) workspace.focusPane(pane.id);
  }, [isActivePane, pane.id, workspace]);

  const moveTab = useCallback((tabId: string, direction: -1 | 1) => {
    const panes = workspace.get().panes;
    const at = panes.findIndex((item) => item.id === pane.id);
    const target = panes[at + direction];
    if (target) workspace.moveTabToPane(pane.id, tabId, target.id);
  }, [pane.id, workspace]);

  let body: ReactNode;
  if (!activeTab) {
    body = loadingPane;
  } else if (activeTab.kind === 'session') {
    const session = sessionById.get(activeTab.sessionId);
    body = session
      ? renderSession(session, pane, isActivePane, isTopRightPane, siblingSessionId)
      : <EmptyState className="flex-1" title={t`会话不可用`} />;
  } else if (activeTab.kind === 'collaboration') {
    body = <ErrorBoundary resetKey={activeTab.id}>
      <Suspense fallback={loadingPane}>
        <div className="min-h-0 min-w-0 flex-1">
          <CollaborationRun key={activeTab.runId} projectId={activeTab.projectId} runId={activeTab.runId}
            onOpenSession={id => workspace.openSession(id, { keep: true, fromPaneId: pane.id, side: true })}
            onSave={(plan, input) => openCollaboration({ projectId: activeTab.projectId, draft: { plan, input } })}
            onRun={id => workspace.openCollaboration(activeTab.projectId, id, { paneId: pane.id })} />
        </div>
      </Suspense>
    </ErrorBoundary>;
  } else if (activeTab.kind === 'file') {
    const fileProject = projectById.get(activeTab.projectId);
    const diffSessionId = activeTab.sessionId ?? (activeSession?.projectId === activeTab.projectId ? activeSession.id : undefined);
    body = fileProject ? (
      <ErrorBoundary resetKey={`file:${activeTab.projectId}:${activeTab.path}`}>
        <Suspense fallback={loadingPane}>
          <FileTabView
            project={fileProject}
            path={activeTab.path}
            view={activeTab.view}
            onViewChange={(view) => workspace.setFileView(pane.id, activeTab.id, view)}
            diffScope={activeTab.diffScope}
            onDiffScopeChange={(scope) => workspace.setFileDiffScope(pane.id, activeTab.id, scope)}
            sessionId={diffSessionId}
            preferSession={activeTab.preferSession}
            outsideProject={activeTab.outsideProject}
            line={activeTab.line}
            column={activeTab.column}
            lineRequest={activeTab.lineRequest}
            visible={visible}
            claimAutoplay={() => workspace.claimVideoAutoplay(activeTab.id)}
            active={isActivePane}
            onDirtyChange={(dirty) => {
              if (dirty && activeTab.preview) workspace.keepTab(pane.id, activeTab.id);
            }}
            onReference={(reference) => onSendReference(fileProject.id, reference)}
            onOpenPath={(path, line) => workspace.openFile({ projectId: fileProject.id, path, view: 'code', ...(line ? { line } : {}), paneId: pane.id, keep: true })}
            onSendComment={onSendComment}
            onError={onError}
          />
        </Suspense>
      </ErrorBoundary>
    ) : <EmptyState className="flex-1" title={t`项目不可用`} />;
  } else {
    const resolvedPath = activeSessionId ? lastDiffPathBySession[activeSessionId] : undefined;
    body = (
      <ErrorBoundary resetKey={`review:${activeTab.id}:${activeSessionId}:${resolvedPath ?? ''}`}>
        <FileDiffView
          mode="follow"
          followSessionId={activeSessionId || undefined}
          followProjectId={activeSession?.projectId}
          followSessionTitle={activeSession?.title}
          path={resolvedPath}
          scope={activeTab.scope}
          onScopeChange={(scope) => workspace.setReviewScope(pane.id, activeTab.id, scope)}
          onSelectPath={(path, sid) => workspace.setReviewPath(pane.id, activeTab.id, path, sid)}
          onPinFile={(target) => workspace.pinReviewFile(pane.id, activeTab.id, target)}
          onOpenFile={(projectId, path, line) => workspace.openFile({ projectId, path, view: 'code', ...(line ? { line } : {}), paneId: pane.id, keep: true })}
          onSendComment={onSendComment}
        />
      </ErrorBoundary>
    );
  }

  return (
    <section
      data-pane-id={pane.id}
      data-pane-active={isActivePane ? 'true' : 'false'}
      style={style}
      onPointerDownCapture={paneFocus}
      onKeyDownCapture={paneFocus}
      className="relative flex min-h-0 min-w-0 flex-col bg-card transition-[flex-grow] duration-[var(--duration-base)] ease-[var(--ease-standard)] motion-reduce:transition-none [[data-resizing]_&]:transition-none"
    >
      {showBar && (
        <PaneTabBar
          pane={pane}
          paneIndex={paneIndex}
          paneCount={paneCount}
          isPrimaryPane={isPrimaryPane}
          isActivePane={isActivePane}
          orientation={orientation}
          isManualOrientation={isManualOrientation}
          onToggleOrientation={onToggleOrientation}
          onResetOrientation={onResetOrientation}
          showExpandSidebar={showExpandSidebar}
          onExpandSidebar={onExpandSidebar}
          onFocusPane={() => workspace.focusPane(pane.id)}
          onActivateTab={(tabId) => workspace.focusTab(pane.id, tabId)}
          onKeepTab={(tabId) => workspace.keepTab(pane.id, tabId)}
          onCloseTab={(tabId) => workspace.closeTab(pane.id, tabId)}
          onCloseOtherTabs={(tabId) => workspace.closeOtherTabs(pane.id, tabId)}
          onCloseRightTabs={(tabId) => workspace.closeRightTabs(pane.id, tabId)}
          onSplitTab={(tabId) => {
            workspace.focusTab(pane.id, tabId);
            workspace.splitCurrent(pane.id);
          }}
          onMoveTab={paneCount > 1 ? moveTab : undefined}
          onNewSession={isPrimaryPane ? onNewSession : undefined}
          onClosePane={paneCount > 1 ? () => workspace.closePane(pane.id) : undefined}
          actionsRef={setActionsEl}
        />
      )}
      <TabChromeContext.Provider value={chrome}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {body}
        </div>
      </TabChromeContext.Provider>
    </section>
  );
}
