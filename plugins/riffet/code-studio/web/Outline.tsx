import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CodeOutlineItem } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { KindMark } from './Kind';
import type { Messages } from './messages';

const ROW = 26;
const INDENT = 14;
const QUICK_PAGE = 10;
const QUICK_LIST_ID = 'studio-structure-list';
const quickOptionId = (index: number) => `studio-structure-option-${index}`;

interface Row { item: CodeOutlineItem; depth: number; id: string; parent?: string; open: boolean; branch: boolean; chain: CodeOutlineItem[] }

const idOf = (item: CodeOutlineItem, parent: string | undefined) => `${parent ?? ''}/${item.name}:${item.line}`;

/** Substring or fuzzy subsequence match (case-insensitive) for declaration names. */
function matchesQuery(text: string, needle: string): boolean {
  if (!needle) return true;
  const hay = text.toLowerCase();
  if (hay.includes(needle)) return true;
  let pos = 0;
  for (let i = 0; i < hay.length && pos < needle.length; i++) {
    if (hay[i] === needle[pos]) pos++;
  }
  return pos === needle.length;
}

/** Highlights the first case-insensitive substring occurrence of `needle` inside `text`. */
function highlightName(text: string, needle: string): ReactNode {
  if (!needle) return text;
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-sm bg-accent-soft text-fg">{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}

/**
 * The declarations `line` falls in, outermost first: the types and functions whose span holds it, and
 * a declaration without a recorded end (a property, an older server) only when it starts on that line.
 */
export function scopeAt(items: readonly CodeOutlineItem[] | undefined, line: number): CodeOutlineItem[] {
  const chain: CodeOutlineItem[] = [];
  let level = items;
  while (level?.length) {
    const found: CodeOutlineItem | undefined = level.find((item) => (item.endLine !== undefined ? item.line <= line && line <= item.endLine : item.line === line));
    if (!found) break;
    chain.push(found);
    level = found.children;
  }
  return chain;
}

/**
 * The open file's declarations as a tree, as the IDE's structure tool window shows them: types open,
 * the declaration the caret is in marked and kept in view, with inline filtering, alphabetical sorting,
 * and property visibility toggles.
 */
export function Outline({ items, loading, line, messages: m, onJump, onMenu }: {
  items: readonly CodeOutlineItem[] | undefined;
  loading: boolean;
  /** The caret's line, or the first line in view before there is a caret. */
  line: number;
  messages: Messages;
  onJump(line: number, column: number): void;
  /** A declaration was right-clicked; `chain` is it and the declarations it is inside, outermost first. */
  onMenu(item: CodeOutlineItem, chain: readonly CodeOutlineItem[], point: { x: number; y: number }): void;
}) {
  const { ui } = usePluginHost();
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [sortAlpha, setSortAlpha] = useState(false);
  const [hideProperties, setHideProperties] = useState(false);
  useEffect(() => setClosed(new Set()), [items]);

  const needle = filter.trim().toLowerCase();

  const rows = useMemo(() => {
    const out: Row[] = [];
    const prepare = (list: readonly CodeOutlineItem[]): CodeOutlineItem[] => {
      const next = hideProperties ? list.filter((item) => item.kind !== 'property') : [...list];
      if (sortAlpha) next.sort((a, b) => a.name.localeCompare(b.name) || a.line - b.line);
      return next;
    };
    const walk = (list: readonly CodeOutlineItem[], depth: number, parent: string | undefined, above: CodeOutlineItem[]): boolean => {
      let anyMatched = false;
      for (const item of prepare(list)) {
        const id = idOf(item, parent);
        const rawChildren = item.children ?? [];
        const visibleChildren = hideProperties ? rawChildren.filter((child) => child.kind !== 'property') : rawChildren;
        const branch = visibleChildren.length > 0;
        const chain = [...above, item];
        if (!needle) {
          const open = branch && !closed.has(id);
          out.push({ item, depth, id, ...(parent ? { parent } : {}), open, branch, chain });
          if (open) walk(visibleChildren, depth + 1, id, chain);
          anyMatched = true;
        } else {
          const selfMatches = matchesQuery(item.name, needle);
          const beforeIndex = out.length;
          const row: Row = { item, depth, id, ...(parent ? { parent } : {}), open: branch, branch, chain };
          out.push(row);
          const childMatched = branch ? walk(visibleChildren, depth + 1, id, chain) : false;
          if (selfMatches || childMatched) {
            if (!childMatched) row.open = false;
            anyMatched = true;
          } else {
            out.length = beforeIndex;
          }
        }
      }
      return anyMatched;
    };
    walk(items ?? [], 0, undefined, []);
    return out;
  }, [items, closed, needle, sortAlpha, hideProperties]);

  // The innermost declaration the line is in; before the first one, nothing.
  const chain = scopeAt(items, line);
  const deepest = chain.at(-1);
  let current = deepest ? rows.findIndex((row) => row.item === deepest) : -1;
  // Folded away: its nearest shown container.
  for (let at = chain.length - 2; current < 0 && at >= 0; at--) current = rows.findIndex((row) => row.item === chain[at]);

  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = scroller.current;
    if (!element || current < 0) return;
    const y = current * ROW;
    if (y < element.scrollTop || y + ROW > element.scrollTop + element.clientHeight) element.scrollTop = Math.max(0, y - element.clientHeight / 3);
  }, [current]);

  const toggle = (id: string) => setClosed((previous) => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const Chevron = ui.icon('chevron-right');
  const Search = ui.icon('search');
  const X = ui.icon('x');
  const Eye = ui.icon('eye');
  const EyeOff = ui.icon('eye-off');
  const hasItems = Boolean(items && items.length > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {hasItems && (
        <div className="flex h-8 shrink-0 items-center gap-1 edge-b px-2">
          <label className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-sm bg-subtle px-1.5 text-fg-3 focus-within:ring-2 focus-within:ring-focus">
            <Search className="size-3 shrink-0" />
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape' && filter) { event.stopPropagation(); setFilter(''); } }}
              placeholder={m.outline.filter}
              aria-label={m.outline.filter}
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
          <ui.Tip label={m.outline.sortAlpha}>
            <ui.Button
              size="icon-xs"
              variant="quiet"
              aria-label={m.outline.sortAlpha}
              aria-pressed={sortAlpha}
              className={cn(sortAlpha && 'bg-active text-fg')}
              onClick={() => setSortAlpha((value) => !value)}
            >
              <span className="font-mono text-2xs font-medium leading-none">AZ</span>
            </ui.Button>
          </ui.Tip>
          <ui.Tip label={hideProperties ? m.outline.showProperties : m.outline.hideProperties}>
            <ui.Button
              size="icon-xs"
              variant="quiet"
              aria-label={hideProperties ? m.outline.showProperties : m.outline.hideProperties}
              aria-pressed={hideProperties}
              className={cn(hideProperties && 'bg-active text-fg')}
              onClick={() => setHideProperties((value) => !value)}
            >
              {hideProperties ? <EyeOff /> : <Eye />}
            </ui.Button>
          </ui.Tip>
        </div>
      )}
      <div ref={scroller} role="tree" aria-label={m.outline.title} className="group/outline min-h-0 flex-1 overflow-auto px-2 py-1.5">
        {!loading && !rows.length && <p className="px-2 py-1.5 text-xs text-fg-3">{needle ? m.noMatches : m.noOutline}</p>}
        {rows.map(({ item, depth, id, open, branch, chain: itemChain }, index) => {
          const selected = index === current;
          const subtle = item.kind === 'property';
          return (
            <div
              key={id} role="treeitem" aria-selected={selected} aria-expanded={branch ? open : undefined}
              onContextMenu={(event) => { event.preventDefault(); onMenu(item, itemChain, { x: event.clientX, y: event.clientY }); }}
              style={{ paddingLeft: 4 + depth * INDENT, height: ROW }}
              className={cn(
                'group/row relative flex items-center rounded-md text-sm transition-colors',
                selected ? 'bg-active font-medium text-fg' : subtle ? 'text-fg-3 hover:bg-hover hover:text-fg-2' : 'text-fg-2 hover:bg-hover hover:text-fg',
              )}
            >
              {Array.from({ length: depth }, (_, level) => (
                <span
                  key={level}
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-px bg-line-soft opacity-0 transition-opacity group-hover/outline:opacity-100"
                  style={{ left: 4 + level * INDENT + 7 }}
                />
              ))}
              {branch ? (
                <button type="button" tabIndex={-1} aria-label={open ? m.collapse : m.expand} onClick={() => toggle(id)} className="grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:text-fg">
                  <Chevron className={cn('size-3 transition-transform', open && 'rotate-90')} />
                </button>
              ) : <span className="w-4 shrink-0" />}
              <button type="button" onClick={() => onJump(item.line, item.column)} className="flex h-full min-w-0 flex-1 items-center gap-1.5 whitespace-nowrap rounded pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
                <KindMark kind={item.kind} />
                <span className="truncate">{highlightName(item.name, needle)}</span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface FileStructureDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  items: readonly CodeOutlineItem[] | undefined;
  loading?: boolean;
  focusToken?: number;
  /** Current caret line, used to pre-select the active declaration when opening. */
  line?: number;
  messages: Messages;
  onJump(line: number, column: number): void;
}

interface FlatDeclaration {
  key: string;
  item: CodeOutlineItem;
  container?: string;
  depth: number;
}

/**
 * ⌘F12 quick file structure popup: lists every declaration in the open file with its enclosing container
 * and line number, filtered as the user types.
 */
export function FileStructureDialog({ open, onOpenChange, items, loading, focusToken, line, messages: m, onJump }: FileStructureDialogProps) {
  const { ui } = usePluginHost();
  const [query, setQuery] = useState('');
  const [activeAt, setActiveAt] = useState(0);

  const flat = useMemo<FlatDeclaration[]>(() => {
    const out: FlatDeclaration[] = [];
    const walk = (list: readonly CodeOutlineItem[], containers: readonly string[], depth: number) => {
      for (const item of list) {
        const container = containers.length ? containers.join('.') : undefined;
        out.push({ key: `${container ?? ''}/${item.name}:${item.line}:${item.column}`, item, ...(container ? { container } : {}), depth });
        if (item.children?.length) walk(item.children, [...containers, item.name], depth + 1);
      }
    };
    walk(items ?? [], [], 0);
    return out;
  }, [items]);

  const needle = query.trim().toLowerCase();
  const matched = useMemo(() => {
    if (!needle) return flat;
    return flat.filter((entry) => matchesQuery(entry.item.name, needle) || (entry.container ? matchesQuery(entry.container, needle) : false));
  }, [flat, needle]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    if (line !== undefined) {
      const current = scopeAt(items, line).at(-1);
      const index = current ? flat.findIndex((entry) => entry.item === current) : 0;
      setActiveAt(index >= 0 ? index : 0);
    } else {
      setActiveAt(0);
    }
  }, [open, focusToken]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setActiveAt(0); }, [needle]);

  const boundedAt = matched.length ? Math.min(activeAt, matched.length - 1) : -1;
  useEffect(() => {
    if (boundedAt >= 0) document.getElementById(quickOptionId(boundedAt))?.scrollIntoView({ block: 'nearest' });
  }, [boundedAt]);

  if (!ui.QuickPanel) return null;

  const pick = (entry: FlatDeclaration | undefined) => {
    if (!entry) return;
    onJump(entry.item.line, entry.item.column);
    onOpenChange(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (!matched.length) return;
    const move = (by: number) => {
      event.preventDefault();
      setActiveAt((at) => {
        if (by === Infinity) return matched.length - 1;
        if (by === -Infinity) return 0;
        return (Math.min(at, matched.length - 1) + by + matched.length) % matched.length;
      });
    };
    if (event.key === 'ArrowDown') return move(1);
    if (event.key === 'ArrowUp') return move(-1);
    if (event.key === 'PageDown') return move(QUICK_PAGE);
    if (event.key === 'PageUp') return move(-QUICK_PAGE);
    if (event.key === 'Home') return move(-Infinity);
    if (event.key === 'End') return move(Infinity);
    if (event.key === 'Enter') {
      event.preventDefault();
      pick(matched[boundedAt]);
    }
  };

  return (
    <ui.QuickPanel
      open={open}
      onOpenChange={onOpenChange}
      title={m.outline.quickTitle}
      query={query}
      onQueryChange={setQuery}
      placeholder={m.outline.quickPlaceholder}
      onKeyDown={onKeyDown}
      busy={Boolean(loading)}
      {...(focusToken !== undefined ? { focusToken } : {})}
      listId={QUICK_LIST_ID}
      {...(boundedAt >= 0 ? { activeId: quickOptionId(boundedAt) } : {})}
      listLabel={m.outline.quickTitle}
    >
      {!loading && matched.length === 0 && (
        <p className="px-3 py-3 text-center text-xs text-fg-3">{needle ? m.noMatches : m.noOutline}</p>
      )}
      {matched.map((entry, index) => (
        <div
          key={entry.key}
          id={quickOptionId(index)}
          role="option"
          aria-selected={index === boundedAt}
          onMouseMove={() => { if (index !== activeAt) setActiveAt(index); }}
          onClick={() => pick(entry)}
          className={cn('flex h-8 cursor-default items-center gap-2.5 rounded-md px-3', index === boundedAt && 'bg-active')}
        >
          <KindMark kind={entry.item.kind} />
          <span className="shrink-0 truncate text-sm text-fg">{highlightName(entry.item.name, needle)}</span>
          {entry.container && <span className="min-w-0 flex-1 truncate text-xs text-fg-4">{entry.container}</span>}
          <span className={cn('shrink-0 font-mono text-2xs tabular-nums text-fg-4', !entry.container && 'ml-auto')}>:{entry.item.line}</span>
        </div>
      ))}
    </ui.QuickPanel>
  );
}
