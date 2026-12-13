import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { IconChevronDown } from '@/components/icons';
import { TERMINAL_BUDGET, type TerminalInfo, type TerminalProfile } from '@contracts';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CreateShellOptions } from '@/app/use-terminal-actions';
import { TerminalView } from './TerminalView';

const EMPTY_PROFILES: TerminalProfile[] = [];

/**
 * The folder the shell is in. A prompt's own title (`user@host: ~/path`) repeats on every tab, so it
 * only reaches the tooltip; riffet-mux's foreground command is read once per attach and goes stale.
 */
export function shellTabLabel(terminal: TerminalInfo): string {
  const folder = terminal.cwd?.replace(/\/+$/, '').split('/').pop();
  return folder || terminal.paneTitle || terminal.title;
}

/**
 * The project's shells inside the side panel, the one whose tab is selected shown. Shells shown
 * before stay mounted, hidden, up to the keep-alive limit, so switching tabs keeps their
 * scrollback, selection and socket. A second shell is another tab, not a split. With presets, the
 * panel's header gets a menu to start one while a shell is shown.
 */
export function TerminalPane({ terminals, shownId, visible, profiles = EMPTY_PROFILES, headerSlot, onCreate, onChanged, onClose, onError }: {
  /** The project's live shells. */
  terminals: TerminalInfo[];
  /** The shell whose tab is selected; none while the panel shows something else. */
  shownId: string | undefined;
  /** The panel is open. */
  visible: boolean;
  profiles?: TerminalProfile[] | undefined;
  headerSlot: HTMLElement | null;
  onCreate: (options?: CreateShellOptions) => Promise<TerminalInfo | undefined>;
  onChanged: (terminal: TerminalInfo) => void;
  onClose: (terminal: TerminalInfo) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const active = shownId ? terminals.find((terminal) => terminal.id === shownId) : undefined;

  // Bounded LRU keep-alive pool: switching tabs preserves scrollback, selection, and socket state.
  const [keptIds, setKeptIds] = useState<string[]>(() => (active ? [active.id] : []));
  useEffect(() => {
    const valid = new Set(terminals.map((terminal) => terminal.id));
    setKeptIds((previous) => {
      const next = previous.filter((id) => valid.has(id) && id !== active?.id);
      if (active) next.push(active.id);
      const bounded = next.length > TERMINAL_BUDGET.keepAliveLimit ? next.slice(next.length - TERMINAL_BUDGET.keepAliveLimit) : next;
      if (bounded.length === previous.length && bounded.every((id, index) => id === previous[index])) return previous;
      return bounded;
    });
  }, [active, terminals]);

  const keptTerminals = useMemo(() => {
    const byId = new Map(terminals.map((terminal) => [terminal.id, terminal]));
    const list = keptIds.map((id) => byId.get(id)).filter((item): item is TerminalInfo => Boolean(item));
    if (active && !list.includes(active)) list.push(active);
    return list;
  }, [active, keptIds, terminals]);

  return (
    <section className={cn('min-h-0 flex-1 flex-col', active ? 'flex' : 'hidden')} aria-label={t`终端面板`}>
      {active && headerSlot && profiles.length > 0 && createPortal(
        <DropdownMenu>
          <Tip label={t`从预设新建终端`}>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="quiet" aria-label={t`从预设新建终端`} className="no-hover:size-11"><IconChevronDown /></Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void onCreate()}>{t`默认 Shell`}</DropdownMenuItem>
            {profiles.map((profile) => (
              <DropdownMenuItem key={profile.id} onSelect={() => void onCreate({ profileId: profile.id })}>{profile.name}</DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>,
        headerSlot,
      )}
      <div className="flex min-h-0 flex-1">
        {keptTerminals.map((terminal) => {
          const shown = visible && terminal.id === active?.id;
          return (
            <TerminalView
              key={terminal.id}
              terminal={terminal}
              active={shown}
              visible={shown}
              toolbar={false}
              autoFocus={shown}
              className={cn(terminal.id !== active?.id && 'hidden')}
              onChanged={onChanged}
              onClose={onClose}
              onError={onError}
            />
          );
        })}
      </div>
    </section>
  );
}
