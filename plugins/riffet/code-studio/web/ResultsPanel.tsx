import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CodeLocation } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { dirName, fileName } from './data';
import type { Messages } from './messages';
import { WindowHeader, type WindowFrame } from './toolWindows';
import type { Place } from './SearchDialog';

/** What the bottom panel lists: the declarations a ⌘-click could mean, a symbol's usages, or text hits. */
export interface Results {
  title: string;
  locations: CodeLocation[];
  loading: boolean;
  complete: boolean;
  /** Set for usages, whose scope can be widened. */
  scope?: 'module' | 'project';
  error?: string;
  /**
   * What each line matched, to mark it: a symbol's name sits at the location's column; a text search's
   * query is looked for in the line (not for a regex).
   */
  match?: { text: string; atColumn?: boolean; matchCase?: boolean; regex?: boolean };
}

/** One persisted or active search result session shown in the Find tool window's session tab bar. */
export interface FindSession {
  id: string;
  pinned?: boolean;
  results: Results;
  query?: { kind: 'usages'; path: string; word: string } | { kind: 'text'; query: string };
}

type Item = { type: 'file'; path: string; count: number; open: boolean } | { type: 'line'; location: CodeLocation };

const itemId = (index: number) => `studio-result-${index}`;

/** The line with the match marked; leading space is dropped and the column moves with it. */
function lineText(location: CodeLocation, match: Results['match']): ReactNode {
  const raw = location.text;
  const indent = raw.length - raw.trimStart().length;
  const text = raw.trim();
  if (!match?.text || match.regex) return text;
  let at = -1;
  if (match.atColumn && location.column > 0) {
    const column = location.column - 1 - indent;
    if (text.slice(column, column + match.text.length) === match.text) at = column;
  }
  if (at < 0) at = match.matchCase ? text.indexOf(match.text) : text.toLowerCase().indexOf(match.text.toLowerCase());
  if (at < 0) return text;
  return <>{text.slice(0, at)}<mark className="rounded-sm bg-accent-soft text-fg">{text.slice(at, at + match.text.length)}</mark>{text.slice(at + match.text.length)}</>;
}

/**
 * The find tool window: results grouped by file, with optional multi-session tabs and live inline filtering.
 * A click opens the place (in the preview tab); the arrows walk the lines and open each, as the IDE's
 * "navigate with single click" does; ← and → fold a file's lines.
 */
export function ResultsPanel({
  results, messages: m, frame, current, onOpen, onKeep, onMenu, onScope,
  sessions, activeSessionId, onSelectSession, onCloseSession, onTogglePinSession,
}: {
  results: Results;
  frame: WindowFrame;
  messages: Messages;
  current: Place | undefined;
  onOpen(place: Place): void;
  /** A line was double-clicked: its file opens in a tab that stays. */
  onKeep(place: Place): void;
  /** A row (a file's, or a line's) or the empty list was right-clicked; `groups` folds or unfolds every file. */
  onMenu(target: { path: string; location?: CodeLocation } | undefined, point: { x: number; y: number }, groups: { collapse(): void; expand(): void }): void;
  onScope?(scope: 'module' | 'project'): void;
  sessions?: readonly FindSession[];
  activeSessionId?: string;
  onSelectSession?(id: string): void;
  onCloseSession?(id: string): void;
  onTogglePinSession?(id: string): void;
}) {
  const { ui } = usePluginHost();
  const Chevron = ui.icon('chevron-right');
  const Search = ui.icon('search');
  const Pin = ui.icon('pin');
  const X = ui.icon('x');

  const activeSession = sessions?.length
    ? sessions.find((session) => session.id === activeSessionId) ?? sessions[0]
    : undefined;
  const shown = activeSession?.results ?? results;
  const sessionKey = activeSession?.id ?? shown.title;

  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState('');
  useEffect(() => { setClosed(new Set()); setFilter(''); }, [sessionKey]);

  const needle = filter.trim().toLowerCase();
  const filteredLocations = useMemo(() => {
    if (!needle) return shown.locations;
    return shown.locations.filter((location) =>
      location.path.toLowerCase().includes(needle) || location.text.toLowerCase().includes(needle),
    );
  }, [shown.locations, needle]);

  const items = useMemo(() => {
    const byPath = new Map<string, CodeLocation[]>();
    for (const location of filteredLocations) {
      const list = byPath.get(location.path);
      if (list) list.push(location); else byPath.set(location.path, [location]);
    }
    const out: Item[] = [];
    for (const [path, lines] of byPath) {
      const open = !closed.has(path);
      out.push({ type: 'file', path, count: lines.length, open });
      if (open) for (const location of lines) out.push({ type: 'line', location });
    }
    return out;
  }, [filteredLocations, closed]);

  const totalFiles = useMemo(() => new Set(shown.locations.map((location) => location.path)).size, [shown.locations]);
  const filteredFiles = useMemo(() => new Set(filteredLocations.map((location) => location.path)).size, [filteredLocations]);

  const [cursor, setCursor] = useState(-1);
  useEffect(() => setCursor(-1), [sessionKey, needle]);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (cursor >= 0) document.getElementById(itemId(cursor))?.scrollIntoView({ block: 'nearest' }); }, [cursor]);

  const groups = { collapse: () => setClosed(new Set(filteredLocations.map((location) => location.path))), expand: () => setClosed(new Set()) };
  const menuAt = (event: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number }, target: { path: string; location?: CodeLocation } | undefined) => {
    event.preventDefault();
    event.stopPropagation();
    onMenu(target, { x: event.clientX, y: event.clientY }, groups);
  };
  const toggle = (path: string) => setClosed((previous) => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; });
  const choose = (index: number) => {
    const item = items[index];
    setCursor(index);
    if (item?.type === 'line') onOpen({ path: item.location.path, line: item.location.line, column: item.location.column });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!items.length || event.metaKey || event.ctrlKey || event.altKey) return;
    const item = items[cursor];
    const step = (by: number) => {
      // Lines only: a file's row is passed over, as the IDE's next and previous occurrence do.
      for (let index = cursor + by; index >= 0 && index < items.length; index += by) if (items[index]!.type === 'line') return choose(index);
    };
    switch (event.key) {
      case 'ArrowDown': step(1); break;
      case 'ArrowUp': step(-1); break;
      case 'ArrowLeft': if (item?.type === 'file' && item.open) toggle(item.path); else if (item?.type === 'line') { const at = items.findLastIndex((entry, index) => index < cursor && entry.type === 'file'); if (at >= 0) setCursor(at); } break;
      case 'ArrowRight': if (item?.type === 'file' && !item.open) toggle(item.path); break;
      case 'Enter': if (item?.type === 'file') toggle(item.path); else if (cursor >= 0) choose(cursor); break;
      case 'Escape': frame.hide(); break;
      default: return;
    }
    event.preventDefault();
  };

  const countLabel = shown.loading
    ? undefined
    : needle
      ? m.find.filteredIn(filteredLocations.length, shown.locations.length, filteredFiles)
      : shown.locations.length > 0
        ? m.resultsIn(shown.locations.length, totalFiles)
        : !shown.error
          ? m.noResults
          : undefined;

  return (
    <section aria-label={shown.title} className="flex h-full min-h-0 flex-col">
      <WindowHeader
        frame={frame} messages={m}
        title={(
          <>
            <span className="min-w-0 truncate text-fg">{shown.title}</span>
            {countLabel && <span className="shrink-0 font-normal text-fg-3">{countLabel}</span>}
            {shown.loading && <ui.Spinner className="size-3" />}
          </>
        )}
      >
        <label className="flex h-6 min-w-0 max-w-48 flex-1 items-center gap-1 rounded-sm bg-subtle px-1.5 text-fg-3 focus-within:ring-2 focus-within:ring-focus">
          <Search className="size-3 shrink-0" />
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && filter) { event.stopPropagation(); setFilter(''); } }}
            placeholder={m.find.filter}
            aria-label={m.find.filter}
            className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-4"
          />
          {filter && (
            <button
              type="button"
              aria-label={m.find.clearFilter}
              onClick={() => setFilter('')}
              className="grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:bg-hover hover:text-fg"
            >
              <X className="size-3" />
            </button>
          )}
        </label>
        {shown.scope && onScope && ui.Segmented && (
          <ui.Segmented size="xs" value={shown.scope} ariaLabel={m.scope.project} onChange={(value) => onScope(value as 'module' | 'project')} options={[{ value: 'module', label: m.scope.module }, { value: 'project', label: m.scope.project }]} />
        )}
      </WindowHeader>

      {sessions && sessions.length > 1 && (
        <div role="tablist" aria-label={m.tools.find} className="flex h-7 shrink-0 items-stretch gap-0.5 overflow-x-auto edge-b bg-sidebar px-1.5 scrollbar-none">
          {sessions.map((session) => {
            const selected = session.id === activeSession?.id;
            return (
              <div
                key={session.id}
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => onSelectSession?.(session.id)}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectSession?.(session.id); } }}
                className={cn(
                  'group/session flex max-w-52 shrink-0 cursor-default select-none items-center gap-1.5 rounded-t px-2 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  selected ? 'bg-active font-medium text-fg' : 'text-fg-3 hover:bg-hover hover:text-fg',
                )}
              >
                <span className="truncate">{session.results.title}</span>
                {session.results.loading
                  ? <ui.Spinner className="size-3 shrink-0" />
                  : <span className="shrink-0 text-2xs tabular-nums text-fg-4">{session.results.locations.length}</span>}
                {onTogglePinSession && (
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={session.pinned ? m.find.unpin : m.find.pin}
                    aria-pressed={Boolean(session.pinned)}
                    onClick={(event) => { event.stopPropagation(); onTogglePinSession(session.id); }}
                    className={cn(
                      'grid size-4 shrink-0 place-items-center rounded hover:bg-hover hover:text-fg',
                      session.pinned ? 'text-accent' : 'text-fg-4 opacity-0 group-hover/session:opacity-100 focus-visible:opacity-100',
                    )}
                  >
                    <Pin className="size-3" />
                  </button>
                )}
                {onCloseSession && (
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={m.find.closeTab}
                    onClick={(event) => { event.stopPropagation(); onCloseSession(session.id); }}
                    className="grid size-4 shrink-0 place-items-center rounded text-fg-4 opacity-0 hover:bg-hover hover:text-fg group-hover/session:opacity-100 focus-visible:opacity-100"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div
        ref={list} role="tree" tabIndex={0} aria-label={shown.title} aria-activedescendant={cursor >= 0 ? itemId(cursor) : undefined} onKeyDown={onKeyDown}
        onFocus={() => { if (cursor < 0) { const first = items.findIndex((item) => item.type === 'line'); if (first >= 0) setCursor(first); } }}
        onContextMenu={(event) => menuAt(event, undefined)}
        className="group/results min-h-0 flex-1 overflow-auto px-1.5 py-1 text-sm outline-none"
      >
        {shown.error && <p className="px-2 py-2 text-xs text-danger" role="alert">{shown.error}</p>}
        {!shown.loading && !shown.complete && shown.locations.length > 0 && <p className="px-2 py-1 text-xs text-fg-3">{m.incomplete}</p>}
        {needle && !filteredLocations.length && shown.locations.length > 0 && (
          <p className="px-2 py-2 text-xs text-fg-3">{m.noMatches}</p>
        )}
        {items.map((item, index) => {
          const focused = index === cursor && 'group-focus-visible/results:ring-2 group-focus-visible/results:ring-inset group-focus-visible/results:ring-focus';
          if (item.type === 'file') {
            return (
              <div
                key={`f:${item.path}`} id={itemId(index)} role="treeitem" aria-level={1} aria-expanded={item.open} aria-selected={index === cursor}
                onClick={() => { setCursor(index); toggle(item.path); }}
                onContextMenu={(event) => { setCursor(index); menuAt(event, { path: item.path }); }}
                className={cn('flex h-6 cursor-default select-none items-center gap-1.5 rounded px-1 hover:bg-hover', index === cursor && 'bg-hover', focused)}
              >
                <Chevron className={cn('size-3.5 shrink-0 text-fg-4 transition-transform', item.open && 'rotate-90')} />
                {ui.FileIcon && <ui.FileIcon name={fileName(item.path)} className="size-4 shrink-0" />}
                <span className="shrink-0 text-fg">{fileName(item.path)}</span>
                <span className="min-w-0 truncate text-xs text-fg-4">{dirName(item.path)}</span>
                <span className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-fg-4">{item.count}</span>
              </div>
            );
          }
          const { location } = item;
          const here = current?.path === location.path && current.line === location.line;
          return (
            <div
              key={`l:${location.path}:${location.line}:${location.column}`} id={itemId(index)} role="treeitem" aria-level={2} aria-selected={index === cursor}
              onClick={() => choose(index)}
              onDoubleClick={() => onKeep({ path: location.path, line: location.line, column: location.column })}
              onContextMenu={(event) => { setCursor(index); menuAt(event, { path: location.path, location }); }}
              className={cn('flex h-6 cursor-default select-none items-center gap-3 rounded pl-7 pr-2 hover:bg-hover', (here || index === cursor) && 'bg-active', focused)}
            >
              <span className="w-10 shrink-0 text-right font-mono text-2xs tabular-nums text-fg-4">{location.line}</span>
              <span className="min-w-0 truncate whitespace-pre font-mono text-xs text-fg-2">{lineText(location, shown.match)}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
