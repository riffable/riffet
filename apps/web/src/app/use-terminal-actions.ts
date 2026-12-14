import { useCallback } from 'react';
import { useLingui } from '@lingui/react/macro';
import { TERMINAL_BUDGET, type TerminalInfo } from '@contracts';
import { api } from '@/lib/api';
import { isShellTerminal } from '@/lib/backends';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { terminalOfTab, terminalTab } from './panels/panelTabs';
import { useStores } from './state/stores';

export interface CreateShellOptions {
  profileId?: string;
  cwd?: string;
  /** The project to start in; the workbench's own when absent. */
  projectId?: string;
  /** Started from a page's terminal view: leave the panel's tabs and visibility alone. */
  embedded?: boolean;
}

/** Opening and closing the project's shells, which show as tabs of the side panel. */
export function useTerminalActions() {
  const { t } = useLingui();
  const { lists, nav, ui } = useStores();
  const upsertTerminal = lists.upsertTerminal;

  const createShell = useCallback(async (options?: CreateShellOptions): Promise<TerminalInfo | undefined> => {
    const current = lists.get().projects.find((item) => item.id === (options?.projectId ?? nav.get().projectId));
    if (!current) return undefined;
    try {
      const shells = lists.get().terminals.filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === current.id);
      // A new shell starts where the one on screen is.
      const selected = shells.find((terminal) => terminal.id === terminalOfTab(ui.get().panelTab));
      const inheritedCwd = options?.profileId ? options.cwd : (options?.cwd ?? (options?.embedded ? undefined : selected?.cwd));
      const terminal = await api.createTerminal({
        projectId: current.id,
        kind: 'shell',
        ...(options?.profileId ? { profileId: options.profileId } : { title: `${current.name} · ${shells.length + 1}` }),
        ...(inheritedCwd ? { cwd: inheritedCwd } : {}),
      });
      upsertTerminal(terminal);
      if (!options?.embedded) ui.openPanelTab(terminalTab(terminal.id));
      return terminal;
    } catch (error) {
      toast.error(errorMessage(error, t`无法启动终端`));
      return undefined;
    }
  }, [lists, nav, ui, upsertTerminal, t]);

  /** The project's live shells, as panel tab keys. */
  const liveShellTabs = useCallback(() => {
    const projectId = nav.get().projectId;
    return lists.get().terminals
      .filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === projectId && terminal.state !== 'exited')
      .map((terminal) => terminalTab(terminal.id));
  }, [lists, nav]);

  /** The shell used last, or another of the project's; none when it has no shell. */
  const lastShellTab = useCallback(() => {
    const live = liveShellTabs();
    const { panelTab, lastTerminalTab } = ui.get();
    return [panelTab, lastTerminalTab].find((key) => live.includes(key)) ?? live[0];
  }, [liveShellTabs, ui]);

  /** The new-session card: show a shell if the panel is not showing one, otherwise start another one. */
  const openShell = useCallback(async () => {
    const { panelOpen, panelTab } = ui.get();
    const shown = panelOpen && terminalOfTab(panelTab) !== undefined;
    const existing = lastShellTab();
    if (existing && !shown) { ui.openPanelTab(existing); return; }
    await createShell();
  }, [createShell, lastShellTab, ui]);

  /** ⌃`: the shell used last, a new one when the project has none; from a shell, puts the panel away. */
  const toggleTerminal = useCallback(() => {
    const { panelOpen, panelTab } = ui.get();
    if (panelOpen && terminalOfTab(panelTab) !== undefined) { ui.setPanelOpen(false); return; }
    const existing = lastShellTab();
    if (existing) ui.openPanelTab(existing);
    else void createShell();
  }, [createShell, lastShellTab, ui]);

  /**
   * An idle shell with no children or listening ports closes at once. A running command or a
   * shell that never reported its prompt asks first. An off-screen shell needs a fresh state read.
   * The shell leaves the list (and its tab the panel) before the server has stopped it; if stopping
   * fails it comes back, shown.
   */
  const closeTerminal = useCallback(async (terminal: TerminalInfo, options?: { embedded?: boolean; onClosing?: () => void }) => {
    const { panelOpen, panelTab } = ui.get();
    const live = panelOpen && panelTab === terminalTab(terminal.id) && terminal.commandRunning === false;
    const [current, processes] = await Promise.all([
      live ? terminal : api.getTerminal(terminal.id).catch(() => terminal),
      isShellTerminal(terminal) ? api.getTerminalProcesses(terminal.id).catch(() => undefined) : undefined,
    ]);
    if (current.commandRunning !== false || processes?.commandRunning === true
      || (processes?.processCount ?? 0) > 1 || Boolean(processes?.listeningPorts.length)) {
      const children = processes?.processes.filter((process) => process.pid !== processes.rootPid) ?? [];
      const names = [...new Set(children.map((process) => process.name || String(process.pid)))];
      const ports = processes?.listeningPorts.map(({ port, processName }) => `:${port} (${processName})`);
      const detail = [names.length ? names.slice(0, TERMINAL_BUDGET.processDetailMaxRows).join(', ') : processes?.foregroundCommand,
        ports?.join(', ')].filter(Boolean).join('\n');
      const ok = await confirmDialog({
        title: t`关闭终端？`,
        description: ports?.length ? t`正在运行的进程和监听端口会关闭。` : t`正在运行的命令会被结束。`,
        detail,
        confirmLabel: t`关闭`,
        destructive: true,
      });
      if (!ok) return;
    }
    if (!lists.beginTerminalClose(terminal.id)) return;
    options?.onClosing?.();
    try {
      await api.deleteTerminal(terminal.id);
      lists.settleTerminalClose(terminal.id);
    } catch (error) {
      lists.settleTerminalClose(terminal.id, current);
      if (!options?.embedded) ui.openPanelTab(terminalTab(terminal.id));
      toast.error(errorMessage(error, t`无法关闭终端`));
    }
  }, [lists, ui, t]);

  return { createShell, openShell, toggleTerminal, closeTerminal };
}
