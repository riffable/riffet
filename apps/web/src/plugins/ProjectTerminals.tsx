import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ProjectTerminalsProps } from '@riffet/plugin-web';
import { TERMINAL_BUDGET, type TerminalInfo } from '@contracts';
import { IconPlus, IconTerminal, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { isShellTerminal } from '@/lib/backends';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useLists, useStores } from '../app/state/stores';
import { useTerminalActions } from '../app/use-terminal-actions';
import { shellTabLabel } from '../app/terminal/TerminalDock';
import { TerminalView } from '../app/terminal/TerminalView';

/** The `open` requests already acted on, by identity: a page keeps the one it last gave, a new request is a new object. */
const started = new WeakSet<object>();

const joinPath = (root: string, relative: string): string => {
  const rest = relative.replace(/^\.?\/+/, '').replace(/\/+$/, '');
  return rest && rest !== '.' ? `${root.replace(/\/+$/, '')}/${rest}` : root;
};

/**
 * `UiKit.ProjectTerminals`: the project's shells, the same ones the workbench dock lists, as a tab row and the
 * selected shell below. Off screen the streams are dropped; the shells stay on the server.
 */
export function ProjectTerminals({ projectId, visible, open, onSummary, className }: ProjectTerminalsProps) {
  const { t } = useLingui();
  const { lists } = useStores();
  const { createShell, closeTerminal } = useTerminalActions();
  const terminals = useLists((state) => state.terminals);
  const shells = useMemo(() => terminals.filter((terminal) => !terminal.sessionId && isShellTerminal(terminal) && terminal.projectId === projectId && terminal.state !== 'exited'), [terminals, projectId]);
  const [selectedId, setSelectedId] = useState<string>();
  const active = shells.find((terminal) => terminal.id === selectedId) ?? shells[0];

  // Keep-alive pool as the dock's: switching tabs keeps scrollback and socket state, bounded.
  const [keptIds, setKeptIds] = useState<string[]>([]);
  useEffect(() => {
    setKeptIds((previous) => {
      const valid = new Set(shells.map((terminal) => terminal.id));
      const next = previous.filter((id) => valid.has(id) && id !== active?.id);
      if (active) next.push(active.id);
      const bounded = next.slice(-TERMINAL_BUDGET.keepAliveLimit);
      return bounded.length === previous.length && bounded.every((id, index) => id === previous[index]) ? previous : bounded;
    });
  }, [active?.id, shells]);
  const kept = useMemo(() => {
    const list = keptIds.map((id) => shells.find((terminal) => terminal.id === id)).filter((terminal): terminal is TerminalInfo => Boolean(terminal));
    if (active && !list.some((terminal) => terminal.id === active.id)) list.push(active);
    return list;
  }, [active, keptIds, shells]);

  const start = useCallback(async (cwd?: string) => {
    const root = lists.get().projects.find((item) => item.id === projectId)?.cwd;
    const absolute = cwd && root ? joinPath(root, cwd) : undefined;
    const created = await createShell({ projectId, embedded: true, ...(absolute ? { cwd: absolute } : {}) });
    if (created) setSelectedId(created.id);
  }, [createShell, lists, projectId]);

  // Each new token starts a shell; one asked while off screen waits until the view is shown. Kept outside the
  // component, so a view moved or remounted with the request it was last given does not start another.
  useEffect(() => {
    if (!open || !visible || started.has(open)) return;
    started.add(open);
    void start(open.cwd);
  }, [open, visible, start]);

  const running = shells.filter((terminal) => terminal.state === 'running' && terminal.commandRunning === true).length;
  const summary = useRef(onSummary);
  summary.current = onSummary;
  useEffect(() => { summary.current?.({ shells: shells.length, running }); }, [shells.length, running]);

  const onChanged = useCallback((terminal: TerminalInfo) => lists.upsertTerminal(terminal), [lists]);
  const onError = useCallback((message: string) => toast.error(message), []);
  const onClose = useCallback((terminal: TerminalInfo) => void closeTerminal(terminal, { embedded: true }), [closeTerminal]);

  return (
    <section className={cn('flex h-full min-h-0 min-w-0 flex-col bg-bg', className)} aria-label={t`终端面板`}>
      <div className="flex h-8 shrink-0 items-center gap-0.5 edge-b px-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {shells.map((terminal) => {
            const label = shellTabLabel(terminal);
            const current = terminal.id === active?.id;
            return (
              <div
                key={terminal.id}
                data-active={current}
                onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(terminal); } }}
                className={cn('group/tab flex h-6 max-w-40 shrink-0 items-center rounded-md text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg', current && 'bg-active text-fg')}
              >
                <Tip label={[terminal.paneTitle, terminal.cwd].filter(Boolean).join(' — ') || label}>
                  <button type="button" onClick={() => setSelectedId(terminal.id)} aria-current={current || undefined} className="flex h-full min-w-0 items-center gap-1.5 rounded-md pl-2 pr-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
                    <IconTerminal className="size-3.5 shrink-0" />
                    <span className="truncate">{label}</span>
                  </button>
                </Tip>
                <span className="mr-1 grid size-4 shrink-0 place-items-center">
                  <button type="button" aria-label={t`关闭${label}`} onClick={() => onClose(terminal)} className="hidden size-4 place-items-center rounded text-fg-3 outline-none hover:bg-active hover:text-fg focus-visible:ring-2 focus-visible:ring-focus group-focus-within/tab:grid group-hover/tab:grid group-data-[active=true]/tab:grid">
                    <IconX className="size-3" />
                  </button>
                </span>
              </div>
            );
          })}
          <Tip label={t`新建终端`}><Button size="icon-xs" variant="quiet" aria-label={t`新建终端`} onClick={() => void start()}><IconPlus /></Button></Tip>
        </div>
      </div>
      {active ? (
        <div className="flex min-h-0 flex-1">
          {kept.map((terminal) => {
            const current = terminal.id === active.id;
            return (
              <TerminalView
                key={terminal.id}
                terminal={terminal}
                active={current && visible}
                visible={current && visible}
                toolbar={false}
                autoFocus={false}
                className={cn(!current && 'hidden')}
                onChanged={onChanged}
                onClose={onClose}
                onError={onError}
              />
            );
          })}
        </div>
      ) : (
        <EmptyState className="flex-1 py-4" title={t`没有运行中的终端`}>
          <Button size="sm" onClick={() => void start()}><IconPlus /><Trans>新建终端</Trans></Button>
        </EmptyState>
      )}
    </section>
  );
}
