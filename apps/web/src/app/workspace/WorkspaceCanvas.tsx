import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import type { ProjectRecord, PromptContextReference } from '@/lib/api';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/controls';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { TabChromeContext, type TabChrome } from '../tabs/chrome';
import { useLists, useStores } from '../state/stores';
import { quoteIntoComposer } from '../session/composerQuotes';
import { readDraft, writeDraft } from '../session/composerDraft';
import { joinQuotes, splitQuotes } from '../session/quotes';
import { FileDiffView } from '../panels/FileDiffDialog';
import { PaneTabBar } from './PaneTabBar';
import { activeSessionIdOf, shouldShowPaneTabs } from './workspaceStore';
import { useWorkspace } from './useWorkspace';
import type { WorkspacePane, WorkspaceTab } from './types';

const FileTabView = lazy(() => import('../panels/FileTabView').then((module) => ({ default: module.FileTabView })));

const loadingPane = <div className="flex min-h-0 flex-1 items-center justify-center p-5"><Spinner /></div>;

function paneTitle(pane: WorkspacePane, sessions: ReadonlyMap<string, Session>, fallback: string, reviewLabel: string): string {
  const active = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
  if (!active) return fallback;
  if (active.kind === 'session') return sessions.get(active.sessionId)?.title || fallback;
  if (active.kind === 'file') return active.path.split('/').at(-1) || active.path;
  if (active.kind === 'review') return active.path ? active.path.split('/').at(-1) || reviewLabel : reviewLabel;
  return fallback;
}

export interface WorkspaceCanvasProps {
  /** True when the global strip tab bar is rendered above the canvas (single-pane strip mode). */
  usesOuterStrip: boolean;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onNewSession: () => void;
  renderSession: (session: Session, pane: WorkspacePane, isActivePane: boolean, canSplit: boolean, isRightmostPane: boolean) => ReactNode;
  renderHome: (pane: WorkspacePane, isActivePane: boolean) => ReactNode;
  onError: (message: string) => void;
}

/**
 * Two-pane desktop workspace canvas (docs/WORKSPACE-PANES.md).
 * Renders 1–2 horizontal panes with zero-rerender drag resizing via CSS variables, automatic
 * single-pane collapse when the viewport is narrower than `panes.length * minPaneWidthPx`,
 * and per-pane `TabChromeContext` so session headers seamlessly portal into their own pane bar.
 */
export function WorkspaceCanvas({
  usesOuterStrip,
  sidebarCollapsed,
  onExpandSidebar,
  onNewSession,
  renderSession,
  renderHome,
  onError,
}: WorkspaceCanvasProps) {
  const { t } = useLingui();
  const { workspace, ui, handlers } = useStores();
  const state = useWorkspace((value) => value);
  const sessions = useLists((value) => value.sessions);
  const projects = useLists((value) => value.projects);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => setContainerWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const sessionById = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions]);
  const projectById = useMemo(() => new Map(projects.map((item) => [item.id, item])), [projects]);

  const visibleCapacity = containerWidth > 0
    ? Math.max(1, Math.min(WORKSPACE_PANE_BUDGET.maxPanes, Math.floor(containerWidth / WORKSPACE_PANE_BUDGET.minPaneWidthPx)))
    : WORKSPACE_PANE_BUDGET.maxPanes;
  const collapsed = state.panes.length > visibleCapacity;
  const visiblePanes = useMemo(
    () => collapsed
      ? [state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0]!]
      : state.panes,
    [collapsed, state.panes, state.activePaneId],
  );
  const canSplitNow = state.panes.length < Math.min(WORKSPACE_PANE_BUDGET.maxPanes, visibleCapacity);

  // Sync baseline CSS flex weights whenever pane count or stored weights change.
  const weightsKey = visiblePanes.map((pane) => pane.weight).join(',');
  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    for (let index = 0; index < visiblePanes.length; index += 1) {
      node.style.setProperty(`--pane-w-${index}`, String(visiblePanes[index]!.weight || 1));
    }
  }, [weightsKey, visiblePanes]);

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

  const previewResize = useCallback((dividerIndex: number, leftPx: number) => {
    const node = containerRef.current;
    if (!node || visiblePanes.length < 2) return;
    const totalPx = node.clientWidth;
    if (totalPx <= 0) return;
    const totalWeight = visiblePanes.reduce((sum, pane) => sum + (pane.weight || 1), 0);
    const pairWeight = (visiblePanes[dividerIndex]?.weight ?? 1) + (visiblePanes[dividerIndex + 1]?.weight ?? 1);
    const pairPx = (pairWeight / totalWeight) * totalPx;
    const minPx = WORKSPACE_PANE_BUDGET.minPaneWidthPx;
    const clampedLeft = Math.min(Math.max(minPx, leftPx), Math.max(minPx, pairPx - minPx));
    const ratio = pairPx > 0 ? clampedLeft / pairPx : 0.5;
    node.style.setProperty(`--pane-w-${dividerIndex}`, String(pairWeight * ratio));
    node.style.setProperty(`--pane-w-${dividerIndex + 1}`, String(pairWeight * (1 - ratio)));
  }, [visiblePanes]);

  const commitResize = useCallback((dividerIndex: number, leftPx: number) => {
    const node = containerRef.current;
    if (!node || visiblePanes.length < 2) return;
    const totalPx = node.clientWidth;
    if (totalPx <= 0) return;
    const weights = visiblePanes.map((pane) => pane.weight || 1);
    const totalWeight = weights.reduce((sum, item) => sum + item, 0);
    const pairWeight = weights[dividerIndex]! + weights[dividerIndex + 1]!;
    const pairPx = (pairWeight / totalWeight) * totalPx;
    const minPx = WORKSPACE_PANE_BUDGET.minPaneWidthPx;
    const clampedLeft = Math.min(Math.max(minPx, leftPx), Math.max(minPx, pairPx - minPx));
    const ratio = pairPx > 0 ? clampedLeft / pairPx : 0.5;
    weights[dividerIndex] = pairWeight * ratio;
    weights[dividerIndex + 1] = pairWeight * (1 - ratio);
    workspace.resizePanes(weights);
  }, [visiblePanes, workspace]);

  const resetWeights = useCallback(() => {
    workspace.resizePanes(state.panes.map(() => 1));
  }, [state.panes, workspace]);

  return (
    <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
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
                <span className="truncate">{paneTitle(pane, sessionById, t`窗格 ${index + 1}`, t`文件改动`)}</span>
              </Button>
            );
          })}
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        {visiblePanes.map((pane, index) => {
          const isPrimaryPane = state.panes[0]?.id === pane.id;
          const isActivePane = pane.id === state.activePaneId;
          const hasDocOrReview = pane.tabs.some((tab) => tab.kind === 'file' || tab.kind === 'review');
          const showBar = !(usesOuterStrip && state.panes.length === 1 && !hasDocOrReview)
            && shouldShowPaneTabs(state, pane);
          const totalWeight = visiblePanes.reduce((sum, item) => sum + (item.weight || 1), 0);
          const leftWidthPx = containerWidth > 0 ? Math.round(((pane.weight || 1) / totalWeight) * containerWidth) : WORKSPACE_PANE_BUDGET.minPaneWidthPx;
          const nextPane = visiblePanes[index + 1];
          const pairPx = nextPane && containerWidth > 0
            ? Math.round((((pane.weight || 1) + (nextPane.weight || 1)) / totalWeight) * containerWidth)
            : containerWidth;
          const maxLeftPx = Math.max(WORKSPACE_PANE_BUDGET.minPaneWidthPx, pairPx - WORKSPACE_PANE_BUDGET.minPaneWidthPx);
          return (
            <div key={pane.id} className="contents">
              <WorkspacePaneSlot
                pane={pane}
                paneIndex={index}
                paneCount={state.panes.length}
                isPrimaryPane={isPrimaryPane}
                isActivePane={isActivePane}
                showBar={showBar}
                showExpandSidebar={index === 0 && sidebarCollapsed && !usesOuterStrip}
                canSplit={canSplitNow}
                style={{ flexGrow: `var(--pane-w-${index}, ${pane.weight || 1})`, flexShrink: 1, flexBasis: 0 } as CSSProperties}
                sessionById={sessionById}
                projectById={projectById}
                activeSessionId={activeSessionId}
                activeSession={activeSession}
                lastDiffPathBySession={state.lastDiffPathBySession}
                onExpandSidebar={onExpandSidebar}
                onNewSession={onNewSession}
                renderSession={renderSession}
                renderHome={renderHome}
                onSendReference={sendReferenceToActiveSession}
                onSendComment={sendCommentToSession}
                onError={onError}
              />
              {!collapsed && index < visiblePanes.length - 1 && (
                <div className="relative w-px shrink-0 bg-line">
                  <ResizeHandle
                    axis="x"
                    grow={1}
                    value={leftWidthPx}
                    min={WORKSPACE_PANE_BUDGET.minPaneWidthPx}
                    max={maxLeftPx}
                    label={t`调整分屏宽度`}
                    onPreview={(width) => previewResize(index, width)}
                    onChange={(width) => commitResize(index, width)}
                    onReset={resetWeights}
                    className="absolute inset-y-0 -left-1.5 w-3"
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface WorkspacePaneSlotProps {
  pane: WorkspacePane;
  paneIndex: number;
  paneCount: number;
  isPrimaryPane: boolean;
  isActivePane: boolean;
  showBar: boolean;
  showExpandSidebar: boolean;
  canSplit: boolean;
  style: CSSProperties;
  sessionById: ReadonlyMap<string, Session>;
  projectById: ReadonlyMap<string, ProjectRecord>;
  activeSessionId: string;
  activeSession?: Session;
  lastDiffPathBySession: Record<string, string>;
  onExpandSidebar: () => void;
  onNewSession: () => void;
  renderSession: (session: Session, pane: WorkspacePane, isActivePane: boolean, canSplit: boolean, isRightmostPane: boolean) => ReactNode;
  renderHome: (pane: WorkspacePane, isActivePane: boolean) => ReactNode;
  onSendReference: (projectId: string, reference: PromptContextReference) => void;
  onSendComment: (sessionId: string, comment: string) => void;
  onError: (message: string) => void;
}

function WorkspacePaneSlot({
  pane,
  paneIndex,
  paneCount,
  isPrimaryPane,
  isActivePane,
  showBar,
  showExpandSidebar,
  canSplit,
  style,
  sessionById,
  projectById,
  activeSessionId,
  activeSession,
  lastDiffPathBySession,
  onExpandSidebar,
  onNewSession,
  renderSession,
  renderHome,
  onSendReference,
  onSendComment,
  onError,
}: WorkspacePaneSlotProps) {
  const { t } = useLingui();
  const { workspace } = useStores();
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
  if (!activeTab || activeTab.kind === 'home') {
    body = renderHome(pane, isActivePane);
  } else if (activeTab.kind === 'session') {
    const session = sessionById.get(activeTab.sessionId);
    body = session
      ? renderSession(session, pane, isActivePane, canSplit, paneIndex === paneCount - 1)
      : <EmptyState className="flex-1" title={t`会话不可用`} />;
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
            visible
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
      className="relative flex min-h-0 min-w-0 flex-col bg-card"
    >
      {showBar && (
        <PaneTabBar
          pane={pane}
          paneIndex={paneIndex}
          paneCount={paneCount}
          isPrimaryPane={isPrimaryPane}
          isActivePane={isActivePane}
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
