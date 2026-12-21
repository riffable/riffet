import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { Spinner } from '@/components/ui/controls';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { MOTION_DURATION, type TerminalInfo } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import type { PromptContextReference } from '@/lib/api';
import { animationsOf, settled } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { FloatingPanelFrame } from './panels/FloatingPanelFrame';
import type { PanelChrome } from './panels/PanelChrome';
import type { PanelOrientation, PanelPlacement } from './panels/panelTabs';
import { useNav, useStores, useUi } from './state/stores';
import type { CreateShellOptions } from './use-terminal-actions';
import { PANEL_DEFAULT, PANEL_HEIGHT_DEFAULT, PANEL_HEIGHT_MIN, PANEL_MAX, PANEL_MIN, paintPaneWidth, panelDockMinWidth, panelMaxHeight } from './state/uiStore';
const ContextPanel = lazy(() => import('./panels/ContextPanel').then((module) => ({ default: module.ContextPanel })));

export const loadingPanel = <div className="flex min-h-0 flex-1 items-center justify-center p-5"><Spinner /></div>;


/** The project's shells, for the panel's terminal tabs. */
export interface PanelTerminalActions {
  onCreate: (options?: CreateShellOptions) => Promise<TerminalInfo | undefined>;
  onChanged: (terminal: TerminalInfo) => void;
  /** Ends a shell; [onClosing] runs once it is certain to (after any confirmation), before the server has stopped it. */
  onClose: (terminal: TerminalInfo, options?: { onClosing?: () => void }) => void;
}

/**
 * The side panel: docked beside or under the conversation, floating over it, or fullscreen on the
 * desktop; a sheet on phones. It owns its mount/animation state and reads the panel state itself,
 * so opening, resizing or switching tabs re-renders this, not the workbench.
 */
export function PanelHost({ project, panelKey, sessionId, desktop, placement, orientation, canDockRight, pageOpen, belowTabStrip = false, shells, customPanel, onReference, onQuoteToChat, onOpenWorktree, onWorktreeMerged, onError }: {
  project?: ProjectRecord;
  /** Panel scope key (project or member+project); isolates ContextPanel state across same-directory members and regular sessions. */
  panelKey?: string;
  sessionId?: string;
  desktop: boolean;
  /** Where the panel sits (`usePanelPlacement`); the workbench lays the conversation out around it. */
  placement: PanelPlacement;
  orientation: PanelOrientation;
  canDockRight: boolean;
  pageOpen: boolean;
  /** The 独立一行 tab strip spans the top of the window, so the panel starts below it, level with the conversation. */
  belowTabStrip?: boolean;
  /** The project's shells open as tabs; absent where a project has none (the 助理, quick chat). */
  shells?: PanelTerminalActions | undefined;
  /** When set, the host renders a portal mount for a conversation's own panel (e.g. Model Chat inspector) inside the same docked/floating/fullscreen frame. */
  customPanel?: {
    title: string;
    onSlot: (element: HTMLDivElement | null) => void;
    onChrome: (chrome: PanelChrome) => void;
  };
  onReference: (reference: PromptContextReference) => void;
  onQuoteToChat?: (text: string) => void;
  onOpenWorktree: (path: string) => void;
  onWorktreeMerged: (info: { originProjectId: string; removedWorktree: boolean }) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const { ui } = useStores();
  const panelOpen = useUi((state) => state.panelOpen);
  const panelWidth = useUi((state) => state.panelWidth);
  const panelHeight = useUi((state) => state.panelHeight);
  const previewTarget = useUi((state) => state.previewTarget);
  const fullscreen = useUi((state) => state.panelFullscreen);
  const panelFrame = useUi((state) => state.panelFrame);
  const sidebarCollapsed = useUi((state) => state.sidebarCollapsed);
  const projectId = useNav((state) => state.projectId);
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
  // Fullscreen covers the conversation, so anything that asks for it back (another project, the
  // stats page) or closes the panel ends it.
  useEffect(() => { if (!panelOpen || pageOpen) ui.set({ panelFullscreen: false }); }, [panelOpen, pageOpen, ui]);
  const scopeKey = panelKey || projectId;
  useEffect(() => { ui.set({ panelFullscreen: false }); }, [scopeKey, ui]);

  // Phones already show the panel over the whole screen, so fullscreen is a desktop affordance.
  const lastFullscreen = useRef(fullscreen);
  if (panelOpen) lastFullscreen.current = fullscreen;
  // Keep the closing frame in its current layout until its contents unmount.
  const maximized = desktop && (panelOpen ? fullscreen : lastFullscreen.current);
  const floating = desktop && !maximized && placement === 'float';
  const bottom = desktop && !maximized && placement === 'bottom';
  /** The room kept for the panel follows where it docks, and stays while it is fullscreen. */
  const dockBottom = placement === 'bottom';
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
  const chrome: PanelChrome = {
    onClose: () => ui.setPanelOpen(false),
    ...(desktop ? { fullscreen: maximized, onToggleFullscreen: () => ui.set((state) => ({ panelFullscreen: !state.panelFullscreen })) } : {}),
    ...(desktop && !maximized ? { placement, canDockRight, onPlacement: (next: PanelPlacement) => ui.setPanelPlacement(orientation, next) } : {}),
  };
  const customOnChrome = customPanel?.onChrome;
  const customOnSlot = customPanel?.onSlot;
  useEffect(() => {
    customOnChrome?.(chrome);
    // `chrome` is rebuilt every render from these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customOnChrome, desktop, maximized, placement, canDockRight, orientation]);
  const panel = (current: ProjectRecord) => customPanel ? (
    <div ref={customOnSlot} className="flex h-full min-h-0 min-w-0 w-full flex-col" />
  ) : (
    <ErrorBoundary resetKey={panelKey || current.id}><Suspense fallback={loadingPanel}><ContextPanel key={panelKey || current.id}
      project={current} sessionId={sessionId} previewTarget={previewTarget} chrome={chrome} shells={shells}
      onReference={onReference} onQuoteToChat={onQuoteToChat} onError={onError} onOpenWorktree={onOpenWorktree} onWorktreeMerged={onWorktreeMerged}
    /></Suspense></ErrorBoundary>
  );
  const docked = desktop && panelOpen && !floating;
  return (
    <>
      {/* Desktop keeps one mounted frame across docked, floating and fullscreen; phones use a full-screen sheet. */}
      {desktop && project && (panelOpen || mounted) && !pageOpen && (
        <>
          {/* Settle the conversation in one layout pass: animating this size repeatedly invalidates
              transcript measurements and crosses the session overview breakpoint. The reservation
              stays fixed while the panel goes fullscreen. */}
          <div ref={spacerRef} className={cn('relative shrink-0', !docked ? 'size-0' : dockBottom ? 'h-[calc(var(--panel-h)+8px)]' : 'w-[calc(var(--panel-w)+8px)]')}>
            {docked && !maximized && (dockBottom ? (
              // In the gap above the panel, overlapping each side a little.
              <ResizeHandle
                axis="y"
                grow={-1}
                value={panelHeight}
                min={PANEL_HEIGHT_MIN}
                max={panelMaxHeight}
                label={t`调整面板高度`}
                valueText={t`${panelHeight} 像素`}
                onPreview={(height) => paintPaneWidth('panelHeight', height)}
                onChange={(height) => ui.set({ panelHeight: height })}
                onReset={() => ui.set({ panelHeight: PANEL_HEIGHT_DEFAULT })}
                className="absolute -top-2.5 left-0 right-2 h-3"
              />
            ) : (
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
            ))}
          </div>
          <FloatingPanelFrame
            floating={floating}
            frame={panelFrame}
            defaultWidth={panelWidth}
            shown={panelOpen && expanded}
            inert={!panelOpen}
            dockedClassName={cn(
              'absolute bottom-2 right-2 z-(--z-panel) overflow-hidden rounded-card transition-[translate,width,height] duration-[var(--duration-slow)] ease-out-soft [[data-resizing]_&]:transition-none',
              bottom ? 'h-(--panel-h)' : belowTabStrip ? 'top-11' : 'top-2',
              bottom || maximized ? (sidebarCollapsed ? 'w-[calc(100%-16px)]' : 'w-[calc(100%-var(--sidebar-w)-8px)]') : 'w-(--panel-w)',
              panelOpen && expanded ? 'translate-x-0 translate-y-0' : bottom ? 'translate-y-[calc(100%+8px)]' : 'translate-x-[calc(100%+8px)]',
            )}
            /* Keep the panel's contents at their docked size throughout the slide. */
            dockedInnerClassName={cn('absolute flex', bottom ? 'inset-x-0 top-0 h-full min-h-(--panel-h)' : 'inset-y-0 left-0 w-full min-w-(--panel-w)', maximized && 'bg-canvas')}
            onCommit={(next) => ui.set({ panelFrame: next })}
          >
            {panel(project)}
          </FloatingPanelFrame>
        </>
      )}
      {!desktop && project && !pageOpen && (
        <Dialog open={panelOpen} onOpenChange={ui.setPanelOpen}>
          <DialogContent mobileFullscreen hideClose aria-describedby={undefined} className="left-auto right-0 top-0 h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none bg-bg p-0">
            <DialogTitle className="sr-only">{customPanel ? customPanel.title : <Trans>面板</Trans>}</DialogTitle>
            {panel(project)}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
