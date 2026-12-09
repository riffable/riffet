import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/controls';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { MOTION_DURATION, type TerminalInfo } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import type { PromptContextReference } from '@/lib/api';
import { isShellTerminal } from '@/lib/backends';
import { animationsOf, settled } from '@/lib/motion';
import { serverOfObject } from '@/lib/server-routing';
import { cn } from '@/lib/utils';
import { FloatingPanelFrame } from './panels/FloatingPanelFrame';
import { useLists, useNav, useSettings, useStores, useUi } from './state/stores';
import type { CreateShellOptions } from './use-terminal-actions';
import { PANEL_DEFAULT, PANEL_MAX, PANEL_MIN, paintPaneWidth, panelDockMinWidth } from './state/uiStore';
const ContextPanel = lazy(() => import('./panels/ContextPanel').then((module) => ({ default: module.ContextPanel })));
const TerminalDock = lazy(() => import('./terminal/TerminalDock').then((module) => ({ default: module.TerminalDock })));

export const loadingPanel = <div className="flex min-h-0 flex-1 items-center justify-center p-5"><Spinner /></div>;

export interface CustomPanelChrome {
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  floating?: boolean;
  onToggleFloating?: () => void;
  onClose: () => void;
}

/**
 * The right-hand context panel: docked beside the conversation on wide screens, a sheet elsewhere.
 * It owns its mount/animation state and reads the panel state itself, so opening, resizing or
 * switching tabs re-renders this, not the workbench.
 */
export function PanelHost({ project, sessionId, desktop, wide, pageOpen, belowTabStrip = false, splitActive = false, customPanel, onReference, onOpenWorktree, onWorktreeMerged, onError }: {
  project?: ProjectRecord;
  sessionId?: string;
  desktop: boolean;
  wide: boolean;
  pageOpen: boolean;
  /** The 独立一行 tab strip spans the top of the window, so the panel starts below it, level with the conversation. */
  belowTabStrip?: boolean;
  /** While two panes are split side by side, float the context panel over the canvas instead of docking a fourth column. */
  splitActive?: boolean;
  /** When set, the host renders a portal mount for a conversation's own panel (e.g. Model Chat inspector) inside the same docked/floating/fullscreen frame. */
  customPanel?: {
    title: string;
    onSlot: (element: HTMLDivElement | null) => void;
    onChrome: (chrome: CustomPanelChrome) => void;
  };
  onReference: (reference: PromptContextReference) => void;
  onOpenWorktree: (path: string) => void;
  onWorktreeMerged: (info: { originProjectId: string; removedWorktree: boolean }) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const { ui } = useStores();
  const panelOpen = useUi((state) => state.panelOpen);
  const panelWidth = useUi((state) => state.panelWidth);
  const panelTab = useUi((state) => state.panelTab);
  const previewTarget = useUi((state) => state.previewTarget);
  const fullscreen = useUi((state) => state.panelFullscreen);
  const floatingPref = useUi((state) => state.panelFloating);
  const panelFrame = useUi((state) => state.panelFrame);
  const dockOpen = useUi((state) => state.dockOpen);
  const sidebarCollapsed = useUi((state) => state.sidebarCollapsed);
  const projectId = useNav((state) => state.projectId);
  const selectedSessionId = useNav((state) => state.sessionId);
  /** Mounted lazily on first open, then unmounted after the close transition finishes so heavy views release. */
  const [mounted, setMounted] = useState(panelOpen);
  /** Starts the panel's slide after its first layout, including the initial mount. */
  const [expanded, setExpanded] = useState(false);
  const spacerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (panelOpen) {
      setMounted(true);
      let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setExpanded(true)); });
      return () => cancelAnimationFrame(frame);
    }
    setExpanded(false);
    return undefined;
  }, [panelOpen]);
  // Fullscreen covers the conversation and its terminal dock, so anything that asks for those back
  // (another conversation, the stats page, the dock itself) or closes the panel ends it.
  useEffect(() => { if (!panelOpen || dockOpen || pageOpen) ui.set({ panelFullscreen: false }); }, [panelOpen, dockOpen, pageOpen, ui]);
  useEffect(() => { ui.set({ panelFullscreen: false }); }, [projectId, selectedSessionId, ui]);

  // Phones already show the panel over the whole screen, so fullscreen is a desktop affordance.
  const lastFullscreen = useRef(fullscreen);
  if (panelOpen) lastFullscreen.current = fullscreen;
  // Keep the closing frame in its current layout until its contents unmount.
  const maximized = desktop && (panelOpen ? fullscreen : lastFullscreen.current);
  // Side docking requires a wide single-pane desktop; narrow/portrait desktops and split view auto-float so the canvas stays interactive.
  const canDock = desktop && wide && !splitActive;
  const floating = desktop && !maximized && (floatingPref || !canDock);
  const hasProject = Boolean(project);
  useEffect(() => {
    if (panelOpen || !mounted) return;
    if (!desktop || !hasProject || pageOpen) { setMounted(false); return; }
    // Wait until `expanded === false` has committed so the closing transition starts on the frame.
    if (expanded) return;
    let active = true;
    const finish = () => {
      if (!active || ui.get().panelOpen) return;
      active = false;
      window.clearTimeout(fallbackTimer);
      setMounted(false);
    };
    const fallbackMs = (floating ? MOTION_DURATION.base : MOTION_DURATION.slow) + 150;
    const fallbackTimer = window.setTimeout(finish, fallbackMs);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!active) return;
        const panelEl = spacerRef.current?.nextElementSibling;
        if (!panelEl) { finish(); return; }
        const running = animationsOf(panelEl);
        if (running.length === 0) { finish(); return; }
        void settled(running).then(finish);
      });
    });
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      window.clearTimeout(fallbackTimer);
    };
  }, [panelOpen, mounted, expanded, desktop, hasProject, pageOpen, floating, ui]);
  const customOnChrome = customPanel?.onChrome;
  const customOnSlot = customPanel?.onSlot;
  useEffect(() => {
    if (!customOnChrome) return;
    customOnChrome({
      onClose: () => ui.setPanelOpen(false),
      ...(desktop && (!floating || !canDock) ? { fullscreen: maximized, onToggleFullscreen: () => ui.set((state) => ({ panelFullscreen: !state.panelFullscreen, panelFloating: false })) } : {}),
      ...(canDock ? { floating, onToggleFloating: () => ui.set((state) => ({ panelFloating: !state.panelFloating, panelFullscreen: false })) } : {}),
    });
  }, [canDock, customOnChrome, desktop, floating, maximized, ui]);
  const panel = (current: ProjectRecord) => customPanel ? (
    <div ref={customOnSlot} className="flex h-full min-h-0 min-w-0 w-full flex-col" />
  ) : (
    <ErrorBoundary resetKey={`${current.id}:${panelTab}`}><Suspense fallback={loadingPanel}><ContextPanel key={current.id}
      project={current} sessionId={sessionId} previewTarget={previewTarget} tab={panelTab} onTabChange={(tab) => ui.set({ panelTab: tab })} onReference={onReference} onError={onError}
      onClose={() => ui.setPanelOpen(false)} onOpenWorktree={onOpenWorktree} onWorktreeMerged={onWorktreeMerged}
      {...(desktop && (!floating || !canDock) ? { fullscreen: maximized, onToggleFullscreen: () => ui.set((state) => ({ panelFullscreen: !state.panelFullscreen, panelFloating: false })) } : {})}
      {...(canDock ? { floating, onToggleFloating: () => ui.set((state) => ({ panelFloating: !state.panelFloating, panelFullscreen: false })) } : {})}
    /></Suspense></ErrorBoundary>
  );
  return (
    <>
      {/* Desktop keeps one mounted frame across docked, floating and fullscreen; phones use a full-screen sheet. */}
      {desktop && project && (panelOpen || mounted) && !pageOpen && (
        <>
          {/* Settle the reading column in one layout pass: animating this width repeatedly
              invalidates transcript measurements and crosses the session overview breakpoint.
              The reservation stays fixed while the panel goes fullscreen. */}
          <div ref={spacerRef} className={cn('relative shrink-0', canDock && panelOpen && !floating ? 'w-[calc(var(--panel-w)+8px)]' : 'w-0')}>
            {canDock && panelOpen && !maximized && !floating && (
              // In the gap before the panel, overlapping each side a little.
              <ResizeHandle
                axis="x"
                grow={-1}
                value={panelWidth}
                min={PANEL_MIN}
                // Wider than this and the window could no longer dock the panel beside the conversation.
                max={() => Math.min(PANEL_MAX, window.innerWidth - panelDockMinWidth(ui.get().sidebarCollapsed ? undefined : ui.get().sidebarWidth, 0))}
                label={t`调整面板宽度`}
                onPreview={(width) => paintPaneWidth('panel', width)}
                onChange={(width) => ui.set({ panelWidth: width })}
                onReset={() => ui.set({ panelWidth: PANEL_DEFAULT })}
                className={cn('absolute bottom-2 -left-2.5 w-3', belowTabStrip ? 'top-0' : 'top-2')}
              />
            )}
          </div>
          <FloatingPanelFrame
            floating={floating}
            frame={panelFrame}
            defaultWidth={panelWidth}
            shown={panelOpen && expanded}
            inert={!panelOpen}
            dockedClassName={cn(
              'absolute bottom-2 right-2 z-(--z-panel) overflow-hidden rounded-card transition-[translate,width] duration-[var(--duration-slow)] ease-out-soft [[data-resizing]_&]:transition-none',
              belowTabStrip ? 'top-11' : 'top-2',
              !maximized ? 'w-(--panel-w)' : sidebarCollapsed ? 'w-[calc(100%-16px)]' : 'w-[calc(100%-var(--sidebar-w)-8px)]',
              panelOpen && expanded ? 'translate-x-0' : 'translate-x-[calc(100%+8px)]',
            )}
            /* Keep the panel's contents at their docked width throughout the slide. */
            dockedInnerClassName={cn('absolute inset-y-0 left-0 flex w-full min-w-(--panel-w)', maximized && 'bg-canvas')}
            onCommit={(next) => ui.set({ panelFrame: next })}
          >
            {panel(project)}
          </FloatingPanelFrame>
        </>
      )}
      {!desktop && project && !pageOpen && (
        <Dialog open={panelOpen} onOpenChange={ui.setPanelOpen}>
          <DialogContent mobileFullscreen hideClose aria-describedby={undefined} className="left-auto right-0 top-0 h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none bg-bg p-0">
            <DialogTitle className="sr-only">{customPanel ? customPanel.title : <Trans>变更与文件</Trans>}</DialogTitle>
            {panel(project)}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/**
 * The shell-terminal dock: a resizable strip under the conversation on desktop, a full-screen sheet
 * on phones. It reads its own state, so dragging its height does not re-render the workbench.
 */
export function DockHost({ mode, show, onCreate, onChanged, onClose, onError }: {
  mode: 'desktop' | 'mobile';
  /** A project is open and no full-page view covers the dock. */
  show: boolean;
  onCreate: (options?: CreateShellOptions) => Promise<TerminalInfo | undefined>;
  onChanged: (terminal: TerminalInfo) => void;
  onClose: (terminal: TerminalInfo) => void;
  onError: (message: string) => void;
}) {
  const { ui } = useStores();
  const open = useUi((state) => state.dockOpen);
  const height = useUi((state) => state.dockHeight);
  const selectedId = useUi((state) => state.selectedTerminalId);
  const terminalPrerequisite = useUi((state) => state.terminalPrerequisite);
  const projectId = useNav((state) => state.projectId);
  const terminals = useLists((state) => state.terminals);
  const profiles = useSettings((state) => state.terminal?.profiles);
  const localProfiles = serverOfObject(projectId) ? undefined : profiles;
  // An exited shell has nothing left to show, so its tab goes, as in an IDE.
  const shell = useMemo(() => terminals.filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === projectId && terminal.state !== 'exited'), [terminals, projectId]);
  // Opening the dock always shows a shell, so the panel is never an empty strip. Only the transition
  // acts: a dock restored open on load is left alone.
  const wasOpen = useRef(open);
  useEffect(() => {
    const opened = open && !wasOpen.current;
    wasOpen.current = open;
    if (show && opened && shell.length === 0 && ui.get().terminalPrerequisite?.projectId !== projectId) void onCreate();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the open transition creates
  }, [open]);
  // When the last tab goes, a shell that was live ended (closed or `exit`), so the dock hides, as an
  // IDE's does. Tabs that were never live here (left detached by a server restart and found exited on
  // reconnect) give way to a fresh shell instead, or opening the dock would show nothing.
  const lastShells = useRef({ projectId, shells: shell });
  useEffect(() => {
    const previous = lastShells.current;
    lastShells.current = { projectId, shells: shell };
    if (!show || !open || shell.length > 0 || previous.projectId !== projectId || previous.shells.length === 0) return;
    if (previous.shells.some((terminal) => terminal.state === 'running')) ui.setDockOpen(false);
    else void onCreate();
  }, [onCreate, open, projectId, shell, show, ui]);
  if (!show) return null;
  const dock = (fullscreen: boolean) => (
    // The fallback already stands at the dock's height, so the first open grows once instead of
    // opening to a spinner's height and then jumping when the chunk lands.
    <ErrorBoundary resetKey={projectId ?? ''}><Suspense fallback={fullscreen ? loadingPanel : <div className="flex shrink-0 items-center justify-center edge-t bg-bg" style={{ height }}><Spinner /></div>}><TerminalDock
      {...(fullscreen ? { fullscreen: true } : {})}
      terminals={shell}
      {...(localProfiles ? { profiles: localProfiles } : {})}
      selectedId={selectedId}
      height={height}
      onHeightChange={(dockHeight) => ui.set({ dockHeight })}
      onSelect={(id) => ui.set({ selectedTerminalId: id })}
      onCreate={onCreate}
      onHide={() => ui.setDockOpen(false)}
      onChanged={onChanged}
      onClose={onClose}
      onError={onError}
      {...(terminalPrerequisite && terminalPrerequisite.projectId === projectId ? { prerequisite: terminalPrerequisite } : {})}
    /></Suspense></ErrorBoundary>
  );
  if (mode === 'desktop') return <Collapse open={open} className="shrink-0 duration-[var(--duration-slow)]">{dock(false)}</Collapse>;
  return (
    <Dialog open={open} onOpenChange={ui.setDockOpen}>
      <DialogContent mobileFullscreen hideClose aria-describedby={undefined} className="p-0">
        <DialogTitle className="sr-only"><Trans>Shell 终端</Trans></DialogTitle>
        {dock(true)}
      </DialogContent>
    </Dialog>
  );
}
