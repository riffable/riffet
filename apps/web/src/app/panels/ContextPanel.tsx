import { Suspense, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconLayoutGrid, IconLock, IconPlus, IconTerminal } from '@/components/icons';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Badge, Spinner, StatusDot, UnderlineTabs, underlineTabId, type SegmentOption } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import type { ProjectRecord, PromptContextReference } from '@/lib/api';
import { isShellTerminal } from '@/lib/backends';
import { serverOfObject } from '@/lib/server-routing';
import { PluginView } from '@/plugins/PluginView';
import { viewIcon } from '@/plugins/viewIcons';
import { compactChanges } from '../SessionInfo';
import { useGitStatus, watchGitStatus } from '../state/gitStatusStore';
import { useLists, useSettings, useStores, useUi } from '../state/stores';
import { shellTabLabel, TerminalPane } from '../terminal/TerminalPane';
import type { PanelTerminalActions } from '../WorkbenchPanels';
import { panelHeaderHeight, PanelWindowControls, type PanelChrome } from './PanelChrome';
import { PanelStart } from './PanelStart';
import { START_TAB, terminalOfTab, terminalTab } from './panelTabs';
import { hostSidebarBodies, type PreviewTarget } from './sidebarViews';
import { useSidebarViews } from './useSidebarViews';

const previewFallback = <div className="flex flex-1 justify-center py-10"><Spinner /></div>;

interface Props {
  project: ProjectRecord;
  sessionId?: string | undefined;
  previewTarget?: PreviewTarget | undefined;
  chrome: PanelChrome;
  /** The project's shells open as tabs; absent where a project has none. */
  shells?: PanelTerminalActions | undefined;
  onReference: (reference: PromptContextReference) => void;
  onQuoteToChat?: (text: string) => void;
  onError: (message: string) => void;
  /** Opens a worktree of this project as a project of its own, so sessions can run in it. */
  onOpenWorktree?: (path: string) => void;
  onWorktreeMerged?: (result: { originProjectId: string; removedWorktree: boolean }) => void;
}

/**
 * The side panel's shell: a tab for each thing opened in it (a view the catalog offers, a shell,
 * the start page), the panel's own buttons, and the shown tab's body. It holds only keys
 * (`panelTabs.ts`); what a view is, and whether it is offered, comes from the registry, so adding a
 * view changes nothing here.
 */
export function ContextPanel({ project, sessionId, previewTarget, chrome, shells, onReference, onQuoteToChat, onError, onOpenWorktree, onWorktreeMerged }: Props) {
  const { t } = useLingui();
  const { nav, ui } = useStores();
  useEffect(() => watchGitStatus(project.id), [project.id]);
  const panelOpen = useUi((state) => state.panelOpen);
  const panelTabs = useUi((state) => state.panelTabs);
  const panelTab = useUi((state) => state.panelTab);
  const views = useSidebarViews(project, sessionId);
  const browser = views.find((view) => view.id === 'riffet.browser/panel');
  const allTerminals = useLists((state) => state.terminals);
  const terminals = useMemo(() => (shells ? allTerminals.filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === project.id && terminal.state !== 'exited') : []), [allTerminals, shells, project.id]);
  const profiles = useSettings((state) => state.terminal?.profiles);
  const git = useGitStatus(project.id)?.status;
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const panelId = useId();

  // The tabs on screen: a view not offered now keeps its place in the store without showing.
  const tabs = useMemo(() => {
    const offered = new Set(views.map((view) => view.id));
    const live = new Set(terminals.map((terminal) => terminal.id));
    const shown = panelTabs.filter((key) => {
      if (key === START_TAB) return true;
      const terminalId = terminalOfTab(key);
      return terminalId ? live.has(terminalId) : offered.has(key);
    });
    return shown.length ? shown : [START_TAB];
  }, [panelTabs, views, terminals]);
  const current = tabs.includes(panelTab) ? panelTab : tabs[0]!;

  // A shell has a tab only once opened here. One that ends on its own (`exit`, closed elsewhere)
  // leaves its tab; the tabs as last shown still hold it, so its neighbour shows next. Not before the
  // lists have loaded, or every saved shell tab would look gone.
  const listsLoaded = useLists((state) => state.loaded);
  const shownTabs = useRef(tabs);
  useEffect(() => { if (listsLoaded) ui.dropTerminalTabs(new Set(terminals.map((terminal) => terminal.id)), shownTabs.current); }, [terminals, listsLoaded, ui]);
  useEffect(() => { shownTabs.current = tabs; }, [tabs]);
  /** Shells of the project without a tab here: started on another device, or whose tab was closed in another project's view. */
  const untabbed = useMemo(() => terminals.filter((terminal) => !panelTabs.includes(terminalTab(terminal.id))), [terminals, panelTabs]);

  /** Views that keep their mounted shell once opened until their tab is closed or the project changes. */
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const own = hostSidebarBodies[current];
    const isPluginView = !own && current !== START_TAB && !terminalOfTab(current) && views.some((view) => view.id === current);
    if (own?.keepAlive || isPluginView) {
      setKept((previous) => (previous.has(current) ? previous : new Set(previous).add(current)));
    }
  }, [current, views]);
  // Release any kept view whose tab was closed so its resources unmount cleanly.
  useEffect(() => {
    const open = new Set(tabs);
    setKept((previous) => {
      let stale = false;
      for (const id of previous) { if (!open.has(id)) { stale = true; break; } }
      if (!stale) return previous;
      return new Set([...previous].filter((id) => open.has(id)));
    });
  }, [tabs]);

  // Shells in the same folder read alike; the second and later get a number, in the order they started.
  const shellNames = useMemo(() => {
    const seen = new Map<string, number>();
    return new Map(terminals.map((terminal) => {
      const base = shellTabLabel(terminal);
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return [terminal.id, count > 1 ? `${base} ${count}` : base];
    }));
  }, [terminals]);

  const options = useMemo(() => tabs.map((key): SegmentOption<string> & { name: string } => {
    if (key === START_TAB) return { value: key, label: t`新标签页`, name: t`新标签页`, icon: <IconLayoutGrid />, panelId };
    const terminalId = terminalOfTab(key);
    if (terminalId) {
      const terminal = terminals.find((item) => item.id === terminalId)!;
      const name = shellNames.get(terminal.id) ?? shellTabLabel(terminal);
      const progress = terminal.progress;
      const percent = typeof progress?.value === 'number' ? `${Math.round(progress.value)}%` : undefined;
      const port = terminal.listeningPorts?.[0];
      const failed = Boolean(terminal.lastExitCode) && !terminal.commandRunning;
      const tooltip = [...new Set([
        terminal.customTitle || terminal.paneTitle || name,
        terminal.customTitle ? terminal.paneTitle : undefined,
        terminal.foregroundCommand,
        terminal.cwd,
        terminal.passwordInput ? t`密码输入中` : undefined,
        terminal.recording ? t`录制中` : undefined,
        progress ? percent ?? t`进行中` : undefined,
        terminal.listeningPorts?.map(({ port, processName }) => `:${port} (${processName})`).join(', '),
        terminal.cgroupOomKills ? t`因内存不足终止进程 ${terminal.cgroupOomKills} 次` : undefined,
        terminal.lastExitCode ? t`退出码 ${terminal.lastExitCode}` : undefined,
      ].filter(Boolean))].join(' · ');
      const icon = (
        <span className="inline-flex shrink-0 items-center gap-1">
          {terminal.passwordInput ? <IconLock className="text-warning" /> : <IconTerminal />}
          {terminal.recording && <StatusDot tone="danger" pulse />}
          {failed && <StatusDot tone="danger" />}
        </span>
      );
      const showPortBadge = Boolean(port) && key !== current;
      const label = progress || showPortBadge ? (
        <span className="inline-flex max-w-full min-w-0 items-center gap-1 align-middle">
          <span className="min-w-0 truncate">{name}</span>
          {progress && <Badge tone={progress.state === 'error' ? 'danger' : 'neutral'} className="tabular-nums">{percent ?? '…'}</Badge>}
          {showPortBadge && port && <Badge className="font-mono">:{port.port}</Badge>}
        </span>
      ) : name;
      return { value: key, label, name, icon, tooltip, panelId };
    }
    const view = views.find((item) => item.id === key)!;
    const Icon = viewIcon(view);
    return { value: key, label: view.title, name: view.title, icon: <Icon />, panelId };
  }), [tabs, current, terminals, shellNames, views, t]);

  const names = useMemo(() => new Map(options.map((option) => [option.value, option.name])), [options]);
  const close = (key: string) => {
    const terminalId = terminalOfTab(key);
    const terminal = terminalId ? terminals.find((item) => item.id === terminalId) : undefined;
    // Closing a shell's tab ends the shell (after a confirmation when a command runs); the tab goes as the shell does.
    if (terminal && shells) { shells.onClose(terminal, { onClosing: () => ui.closePanelTab(key, shownTabs.current) }); return; }
    ui.closePanelTab(key, tabs);
  };
  const viewMeta = useMemo<Record<string, ReactNode>>(() => (git?.entries.length ? { changes: compactChanges({ changes: git.entries.length, added: git.added ?? 0, removed: git.removed ?? 0 }) } : {}), [git]);

  return (
    <aside className="flex h-full min-h-0 w-full flex-col bg-transparent" aria-label={t`项目上下文`}>
      <div data-panel-drag className={cn('flex shrink-0 items-stretch gap-1 edge-b px-1.5', panelHeaderHeight(chrome))}>
        <UnderlineTabs
          scrollable
          value={current}
          options={options}
          onChange={(key) => ui.set({ panelTab: key })}
          onClose={close}
          closeLabel={(option) => t`关闭${names.get(option.value) ?? ''}`}
          ariaLabel={t`面板页签`}
          className="min-w-0 shrink"
        />
        <div className="flex shrink-0 items-center">
          <Tip label={t`新标签页`}><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`新标签页`} onClick={() => ui.openStartTab()}><IconPlus /></Button></Tip>
        </div>
        <div className="ml-auto flex shrink-0 items-center pr-1.5">
          <div ref={setHeaderSlot} className="contents" />
          <PanelWindowControls chrome={chrome} />
        </div>
      </div>
      {/* A view that fails takes its tab's body, not the tab strip: the reader can still close it or switch. */}
      <ErrorBoundary resetKey={current}>
      <div id={panelId} role="tabpanel" aria-labelledby={underlineTabId(panelId, current)} className="flex min-h-0 flex-1 flex-col">
      {current === START_TAB && (
        <PanelStart
          projectId={project.id}
          views={views}
          meta={viewMeta}
          onOpenView={(id) => ui.openPanelTab(id)}
          onOpenTerminal={shells ? () => void shells.onCreate() : undefined}
          shells={shells ? untabbed.map((terminal) => ({ id: terminal.id, name: shellNames.get(terminal.id) ?? shellTabLabel(terminal), cwd: terminal.cwd })) : []}
          onOpenShell={(id) => ui.openPanelTab(terminalTab(id))}
          onEndShell={(id) => { const terminal = terminals.find((item) => item.id === id); if (terminal && shells) shells.onClose(terminal); }}
          onOpenFile={(path) => ui.preview(path)}
          onViewSettings={() => { void nav.navigate(() => { nav.openSettings('views'); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' }); }}
          onError={onError}
        />
      )}
      {views.map((view) => {
        const shown = view.id === current;
        const own = hostSidebarBodies[view.id];
        if (own) {
          if (!shown && !(own.keepAlive && kept.has(view.id))) return null;
          return (
            <Suspense key={view.id} fallback={shown ? previewFallback : null}>
              <own.Body project={project} sessionId={sessionId} previewTarget={previewTarget} shown={shown} wide={Boolean(chrome.fullscreen)} headerSlot={headerSlot} show={() => ui.openPanelTab(view.id)} onReference={onReference} onError={onError} onClose={chrome.onClose} onOpenWorktree={onOpenWorktree} onWorktreeMerged={onWorktreeMerged} />
            </Suspense>
          );
        }
        if (!shown && !kept.has(view.id)) return null;
        return (
          <div key={view.id} className={shown ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
            <PluginView entry={view} projectId={project.id} sessionId={sessionId} visible={panelOpen && shown} />
          </div>
        );
      })}
      {shells && terminals.length > 0 && (
        <TerminalPane
          terminals={terminals}
          shownId={terminalOfTab(current)}
          visible={panelOpen}
          profiles={serverOfObject(project.id) ? undefined : profiles}
          headerSlot={headerSlot}
          onCreate={shells.onCreate}
          onChanged={shells.onChanged}
          onClose={shells.onClose}
          onError={onError}
          onQuoteToChat={onQuoteToChat}
          onOpenView={browser && (() => ui.openPanelTab(browser.id))}
        />
      )}
      </div>
      </ErrorBoundary>
    </aside>
  );
}
