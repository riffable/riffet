import { useCallback } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { TerminalInfo } from '@contracts';
import { api } from '@/lib/api';
import { isShellTerminal } from '@/lib/backends';
import { confirmDialog } from '@/lib/dialogs';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { prerequisiteFromError } from './RuntimePrerequisite';
import { useStores } from './state/stores';

export interface CreateShellOptions {
  profileId?: string;
  cwd?: string;
  /** When true, return the newly created terminal without replacing the active tab selection. */
  keepSelection?: boolean;
  /** The project to start in; the workbench's own when absent. */
  projectId?: string;
  /** Started from a page's terminal view: leave the dock's selection and visibility alone. */
  embedded?: boolean;
}

/** Opening and closing the dock's shell terminals. */
export function useTerminalActions() {
  const { t } = useLingui();
  const { catalog, lists, nav, ui } = useStores();
  const upsertTerminal = lists.upsertTerminal;

  const createShell = useCallback(async (options?: CreateShellOptions): Promise<TerminalInfo | undefined> => {
    const current = lists.get().projects.find((item) => item.id === (options?.projectId ?? nav.get().projectId));
    if (!current) return undefined;
    try {
      const shells = lists.get().terminals.filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === current.id);
      const selected = shells.find((terminal) => terminal.id === ui.get().selectedTerminalId);
      const inheritedCwd = options?.profileId ? options.cwd : (options?.cwd ?? (options?.embedded ? undefined : selected?.cwd));
      const terminal = await api.createTerminal({
        projectId: current.id,
        kind: 'shell',
        ...(options?.profileId ? { profileId: options.profileId } : { title: `${current.name} · ${shells.length + 1}` }),
        ...(inheritedCwd ? { cwd: inheritedCwd } : {}),
      });
      const hadPrereq = Boolean(ui.get().terminalPrerequisite);
      upsertTerminal(terminal);
      if (!options?.embedded) {
        ui.set({ terminalPrerequisite: undefined, ...(!options?.keepSelection ? { selectedTerminalId: terminal.id } : {}) });
        ui.setDockOpen(true);
      }
      if (hadPrereq) void catalog.recheckBackends(serverOfObject(current.id) ?? '');
      return terminal;
    } catch (error) {
      const prerequisite = !options?.embedded ? prerequisiteFromError(error) : undefined;
      if (prerequisite) {
        const serverId = serverOfObject(current.id);
        const serverName = serverId ? lists.get().servers.find((item) => item.id === serverId)?.name : undefined;
        ui.set({ terminalPrerequisite: { projectId: current.id, prerequisite, ...(serverName ? { serverName } : {}) } });
        ui.setDockOpen(true);
        return undefined;
      }
      toast.error(errorMessage(error, t`无法启动终端`));
      return undefined;
    }
  }, [catalog, lists, nav, ui, upsertTerminal, t]);

  /** The new-session card: show the dock's shells if it is hidden, otherwise start another one. */
  const openShell = useCallback(async () => {
    const projectId = nav.get().projectId;
    const existing = lists.get().terminals.some((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === projectId && terminal.state !== 'exited');
    if (existing && !ui.get().dockOpen) { ui.setDockOpen(true); return; }
    await createShell();
  }, [createShell, lists, nav, ui]);

  /**
   * A shell waiting at its prompt closes at once, like an IDE's. A running command, or a shell that
   * never reported its prompt (no shell integration), asks first. The server's copy is read because a
   * tab not on screen gets no live updates.
   */
  const closeTerminal = useCallback(async (terminal: TerminalInfo, options?: { embedded?: boolean }) => {
    const current = await api.getTerminal(terminal.id).catch(() => terminal);
    if (current.commandRunning !== false) {
      const ok = await confirmDialog({ title: t`关闭终端？`, description: t`正在运行的命令会被结束。`, confirmLabel: t`关闭`, destructive: true });
      if (!ok) return;
    }
    try {
      await api.deleteTerminal(terminal.id);
      // Closing the last shell hides the dock here, before the list empties, so the dock never reads
      // it as a stale tab to replace with a fresh shell.
      const others = lists.get().terminals.some((item) => item.id !== terminal.id && !item.sessionId && isShellTerminal(item) && item.projectId === terminal.projectId && item.state !== 'exited');
      if (!others && !options?.embedded) ui.setDockOpen(false);
      lists.removeTerminal(terminal.id);
    } catch (error) { toast.error(errorMessage(error, t`无法关闭终端`)); }
  }, [lists, t, ui]);

  return { createShell, openShell, closeTerminal };
}
