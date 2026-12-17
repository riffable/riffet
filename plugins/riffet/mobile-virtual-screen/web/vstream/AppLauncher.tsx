import { useMemo, useState, type FormEvent } from 'react';
import { useMessages, usePluginHost } from '@riffet/plugin-web';
import type { AppInfo } from '../../protocol.js';
import { catalogs } from '../messages.js';
import { IconButton, IconLaunch, IconSearch } from './Icons.js';

// Java-style package name: dot-separated identifier segments, at least two. Mirrors protocol.ts.
const PACKAGE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){1,7}$/;

interface AppLauncherProps {
  apps: AppInfo[];
  onLaunch: (packageName: string) => void;
  onSettings: () => void;
  onClose?: () => void;
  /** Embedded in the centered standby stage: no autofocus and a narrower footprint. */
  embedded?: boolean;
}

/**
 * Searchable app launcher: filters the device app list by label/package, launches a row on click, and
 * accepts a raw package name on Enter. Used both in the bottom app popover and the empty virtual stage.
 */
export function AppLauncher({ apps, onLaunch, onSettings, onClose, embedded = false }: AppLauncherProps) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const [query, setQuery] = useState('');
  const trimmed = query.trim();

  const filtered = useMemo(() => {
    const q = trimmed.toLowerCase();
    if (!q) return apps;
    return apps.filter(app => app.label.toLowerCase().includes(q) || app.packageName.toLowerCase().includes(q));
  }, [apps, trimmed]);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!trimmed) return;
    if (PACKAGE_NAME.test(trimmed)) {
      onLaunch(trimmed);
      return;
    }
    if (filtered.length > 0) {
      onLaunch(filtered[0]!.packageName);
      return;
    }
    // Let the channel validate and report an unknown package; preserves direct-package launching.
    onLaunch(trimmed);
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5">
      <form className="flex items-center gap-1.5" onSubmit={submit}>
        <div className="relative min-w-0 flex-1">
          <IconSearch className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-4" />
          <ui.Input
            autoFocus={!embedded}
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={m.appSearchPlaceholder}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            className="h-8 w-full pl-7 text-xs"
            aria-label={m.appSearchPlaceholder}
            onKeyDown={event => { if (event.key === 'Escape') onClose?.(); }}
          />
        </div>
        <IconButton type="submit" label={m.launch}><IconLaunch /></IconButton>
        <button
          type="button"
          onClick={onSettings}
          className="shrink-0 rounded-md border border-line px-2 py-1 text-[11px] text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        >
          {m.settingsChip}
        </button>
      </form>

      {trimmed && filtered.length === 0 && (
        <div className="px-1 text-[11px] leading-4 text-fg-4">{m.appNoResults}</div>
      )}

      {filtered.length > 0 && (
        <div className="max-h-44 overflow-y-auto rounded-md border border-line bg-bg">
          {filtered.map(app => (
            <button
              key={app.packageName}
              type="button"
              onClick={() => onLaunch(app.packageName)}
              className="flex w-full flex-col items-start gap-px px-2 py-1 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              <span className="w-full truncate text-[11px] font-medium leading-4 text-fg">{app.label}</span>
              <span className="w-full truncate font-mono text-[10px] leading-3.5 text-fg-4">{app.packageName}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
