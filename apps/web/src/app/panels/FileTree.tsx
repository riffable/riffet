import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { FileEntry } from '@contracts';
import { IconChevronRight } from '@/components/icons';
import { Spinner } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { cn, errorMessage } from '@/lib/utils';

const PAGE = 100;
/** How deep a chain of single-folder directories is opened at once (`com/example/app`). */
const MAX_CHAIN = 24;
const INDENT = 14;
/** Maximum cached directory listings kept across collapsed folders before LRU eviction. */
const MAX_CACHED_DIRS = 64;
/** Maximum total file entries kept across cached directory listings before evicting collapsed folders. */
const MAX_CACHED_ENTRIES = 4_000;

interface Listing { entries: FileEntry[]; hasMore: boolean }
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const ancestors = (path: string) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'));
/** True while `dir` is reachable through expanded ancestors (root is always visible). */
const isVisibleDir = (dir: string, activeExpanded: ReadonlySet<string>) => (
  dir === '' || (activeExpanded.has(dir) && ancestors(dir).every((parent) => activeExpanded.has(parent)))
);

/**
 * A project's folders as an IDE's explorer tree, read a folder at a time as it opens. A folder
 * whose only entry is another folder shows as one row (`src/main/java/com/example`), as VS Code's
 * compact folders and Studio's package view do, so deep package paths don't eat the width.
 */
export function FileTree({ projectId, active, reveal, refreshToken, icon, actions, onOpen, onKeep, onContextMenu, onError }: {
  projectId: string;
  /** The open file, marked in the tree. */
  active?: string | undefined;
  /** A file or folder to open the tree down to and scroll to, a folder opened too with `expand`; `token` repeats a request. */
  reveal?: { path: string; token: number; expand?: boolean } | undefined;
  refreshToken: number;
  icon: (entry: FileEntry, open?: boolean) => ReactNode;
  actions: (entry: FileEntry, path: string) => ReactNode;
  onOpen: (path: string) => void;
  /** Double-clicking a file opens and keeps its tab. */
  onKeep?: (path: string) => void;
  onContextMenu: (path: string) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const [listings, setListings] = useState<ReadonlyMap<string, Listing>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set(['']));
  const known = useRef(new Map<string, Listing>());
  const pending = useRef(new Map<string, Promise<Listing | undefined>>());
  const paging = useRef(new WeakSet<Listing>());
  const generation = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const [scrollTo, setScrollTo] = useState<string>();
  const fail = useRef(onError);
  fail.current = onError;

  const expandedRef = useRef(expanded);

  /**
   * Evicts least-recently-used collapsed directories once the directory count or total entry count
   * exceeds budget, preserving currently visible expanded folders. Also removes any evicted folder
   * from `expanded` so reopening an ancestor never leaves an orphaned loading spinner.
   */
  const pruneKnown = useCallback((activeExpanded: ReadonlySet<string>): { evicted: boolean; nextExpanded?: ReadonlySet<string> } => {
    let totalEntries = 0;
    for (const listing of known.current.values()) totalEntries += listing.entries.length;
    if (known.current.size <= MAX_CACHED_DIRS && totalEntries <= MAX_CACHED_ENTRIES) return { evicted: false };
    let evicted = false;
    let nextExpanded: Set<string> | undefined;
    for (const [dir, listing] of known.current) {
      if (known.current.size <= MAX_CACHED_DIRS && totalEntries <= MAX_CACHED_ENTRIES) break;
      if (isVisibleDir(dir, activeExpanded)) continue;
      known.current.delete(dir);
      totalEntries -= listing.entries.length;
      evicted = true;
      if (activeExpanded.has(dir)) {
        nextExpanded ??= new Set(activeExpanded);
        // A forgotten ancestor must not leave expanded descendants that lack a visible path.
        for (const child of nextExpanded) {
          if (child === dir || child.startsWith(`${dir}/`)) nextExpanded.delete(child);
        }
      }
    }
    return nextExpanded ? { evicted, nextExpanded } : { evicted };
  }, []);

  const store = useCallback((dir: string, listing: Listing) => {
    known.current.delete(dir);
    known.current.set(dir, listing);
    const { nextExpanded } = pruneKnown(expandedRef.current);
    if (nextExpanded) {
      expandedRef.current = nextExpanded;
      setExpanded(nextExpanded);
    }
    setListings(new Map(known.current));
  }, [pruneKnown]);

  const load = useCallback((dir: string): Promise<Listing | undefined> => {
    const cached = known.current.get(dir);
    if (cached) {
      known.current.delete(dir);
      known.current.set(dir, cached);
      return Promise.resolve(cached);
    }
    let request = pending.current.get(dir);
    if (!request) {
      const at = generation.current;
      const loading: Promise<Listing | undefined> = api.files(projectId, dir, PAGE, 0).then((entries) => {
        if (at !== generation.current) return undefined;
        const listing = { entries, hasMore: entries.length === PAGE };
        store(dir, listing);
        return listing;
      }).catch((error) => {
        if (at !== generation.current) return undefined;
        fail.current(errorMessage(error, t`无法读取目录`));
        // A folder that cannot be read shows empty rather than loading forever; a refresh reads it again.
        store(dir, { entries: [], hasMore: false });
        return undefined;
      }).finally(() => { if (pending.current.get(dir) === loading) pending.current.delete(dir); });
      request = loading;
      pending.current.set(dir, request);
    }
    return request;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` only words the error.
  }, [projectId, store]);

  /** Opens `dir`, and the folders below it while each holds only one folder. */
  const open = useCallback(async (dir: string) => {
    const at = generation.current;
    let current = dir;
    for (let depth = 0; depth < MAX_CHAIN; depth++) {
      // Mark it visible before the request completes so the cache can keep its listing.
      const next = new Set(expandedRef.current).add(current);
      expandedRef.current = next;
      setExpanded(next);
      const listing = await load(current);
      if (at !== generation.current || !isVisibleDir(current, expandedRef.current)) return;
      const only = listing && !listing.hasMore && listing.entries.length === 1 ? listing.entries[0] : undefined;
      if (only?.kind !== 'directory') break;
      current = join(current, only.name);
    }
  }, [load]);

  const collapse = (target: string) => {
    if (!expandedRef.current.has(target)) return;
    const next = new Set(expandedRef.current);
    next.delete(target);
    const { evicted, nextExpanded } = pruneKnown(next);
    const finalExpanded = nextExpanded ?? next;
    expandedRef.current = finalExpanded;
    setExpanded(finalExpanded);
    if (evicted) setListings(new Map(known.current));
  };

  const listedProject = useRef(projectId);
  useLayoutEffect(() => {
    generation.current += 1;
    known.current.clear(); pending.current.clear();
    setListings(new Map());
    // A refresh keeps what was open; another project starts closed.
    const keep = new Set(['']);
    if (listedProject.current === projectId) {
      for (const dir of expandedRef.current) if (isVisibleDir(dir, expandedRef.current)) keep.add(dir);
    } else {
      setScrollTo(undefined);
      if (list.current) { list.current.scrollTop = 0; list.current.scrollLeft = 0; }
    }
    listedProject.current = projectId;
    expandedRef.current = keep;
    setExpanded(keep);
    void Promise.all([...keep].map((dir) => load(dir)));
    return () => {
      generation.current += 1;
      known.current.clear();
      pending.current.clear();
    };
  }, [projectId, refreshToken, load]);

  useEffect(() => {
    if (!reveal) return;
    const at = generation.current;
    let current = true;
    void (async () => {
      const dirs = ['', ...ancestors(reveal.path)];
      const next = new Set([...expandedRef.current, ...dirs]);
      expandedRef.current = next;
      setExpanded(next);
      await Promise.all(dirs.map(load));
      if (!current || at !== generation.current || !dirs.every((dir) => expandedRef.current.has(dir))) return;
      if (reveal.expand) await open(reveal.path);
      if (!current || at !== generation.current) return;
      setScrollTo(reveal.path);
    })();
    return () => { current = false; };
  }, [reveal?.path, reveal?.token, load, open]);

  useLayoutEffect(() => {
    if (!scrollTo || !list.current) return;
    const row = [...list.current.querySelectorAll<HTMLElement>('[data-path]')].find((element) => element.dataset.path === scrollTo);
    if (!row) return;
    // Into the middle, with the folders that lead to it above, and sideways to a deep row's name.
    (row.querySelector('.whitespace-nowrap') ?? row).scrollIntoView({ block: 'center', inline: 'nearest' });
    setScrollTo(undefined);
  }, [scrollTo, listings, expanded]);

  const loadMore = (dir: string) => {
    const listing = known.current.get(dir);
    if (!listing?.hasMore || paging.current.has(listing)) return;
    paging.current.add(listing);
    const at = generation.current;
    void api.files(projectId, dir, PAGE, listing.entries.length).then((next) => {
      if (at !== generation.current || known.current.get(dir) !== listing) return;
      const names = new Set(listing.entries.map((entry) => entry.name));
      store(dir, { entries: [...listing.entries, ...next.filter((entry) => !names.has(entry.name))], hasMore: next.length === PAGE });
    }).catch((error) => {
      if (at === generation.current) onError(errorMessage(error, t`无法加载更多`));
    }).finally(() => paging.current.delete(listing));
  };

  const rows: ReactNode[] = [];
  const walk = (dir: string, depth: number) => {
    const listing = listings.get(dir);
    const indent = { paddingLeft: 6 + depth * INDENT };
    if (!listing) { rows.push(<div key={`${dir}\0loading`} style={indent} className="flex h-6 items-center pl-6"><Spinner className="size-3" /></div>); return; }
    for (const entry of listing.entries) {
      const path = join(dir, entry.name);
      if (entry.kind === 'directory') {
        // The chain of single-folder folders below this one that are open, drawn as one row.
        const label = [entry.name];
        let deepest = path;
        for (let next = listings.get(deepest); expanded.has(deepest) && next && !next.hasMore && next.entries.length === 1 && next.entries[0]!.kind === 'directory'; next = listings.get(deepest)) {
          deepest = join(deepest, next.entries[0]!.name);
          label.push(next.entries[0]!.name);
        }
        const isOpen = expanded.has(path);
        const dimmed = entry.name.startsWith('.') || entry.name === 'build' || entry.name === 'node_modules' || entry.name === 'dist';
        rows.push(
          <div key={path} data-path={path} onContextMenu={(event) => { event.preventDefault(); onContextMenu(path); }} className="group/file flex h-6.5 items-center gap-1 rounded-md pr-1 hover:bg-hover" style={indent}>
            <button type="button" aria-expanded={isOpen} onClick={() => { if (isOpen) collapse(path); else void open(path); }} className={cn('flex h-full flex-1 items-center gap-1.5 text-left text-sm transition-colors hover:text-fg', dimmed ? 'text-fg-3' : 'text-fg-2')}>
              <IconChevronRight className={cn('size-3 shrink-0 text-fg-4 transition-transform group-hover/file:text-fg-2', isOpen && 'rotate-90')} />
              {icon(entry, isOpen)}
              <span className="whitespace-nowrap">{label.join('/')}</span>
            </button>
            {/* Room for the actions only while they show, so deep rows keep their names. */}
            <span className="hidden shrink-0 items-center group-hover/file:flex group-focus-within/file:flex has-[[data-state=open]]:flex">{actions(entry, path)}</span>
          </div>,
        );
        if (isOpen) walk(deepest, depth + 1);
      } else {
        const selected = active === path;
        const dimmed = entry.name.startsWith('.');
        rows.push(
          <div key={path} data-path={path} onContextMenu={(event) => { event.preventDefault(); onContextMenu(path); }} className={cn('group/file flex h-6.5 items-center gap-1 rounded-md pr-1 hover:bg-hover', selected && 'bg-active hover:bg-active')} style={indent}>
            <button type="button" onClick={() => onOpen(path)} onDoubleClick={() => onKeep?.(path)} className={cn('flex h-full flex-1 items-center gap-1.5 pl-4.5 text-left text-sm transition-colors hover:text-fg', selected ? 'font-medium text-fg' : dimmed ? 'text-fg-3' : 'text-fg-2')}>
              {icon(entry, false)}
              <span className="whitespace-nowrap">{entry.name}</span>
            </button>
            {/* Room for the actions only while they show, so deep rows keep their names. */}
            <span className="hidden shrink-0 items-center group-hover/file:flex group-focus-within/file:flex has-[[data-state=open]]:flex">{actions(entry, path)}</span>
          </div>,
        );
      }
    }
    if (listing.hasMore) rows.push(<button key={`${dir}\0more`} type="button" style={{ paddingLeft: 24 + depth * INDENT }} onClick={() => loadMore(dir)} className="flex h-6 w-full items-center text-xs text-fg-3 hover:text-fg"><Trans>加载更多</Trans></button>);
  };
  walk('', 0);

  // Rows are as wide as the longest name, and the tree scrolls sideways to it, as Studio's project
  // view does: deep package paths keep whole names instead of cutting each one short.
  return (
    <div ref={list} role="tree" aria-label={t`文件`} className="min-h-0 flex-1 overflow-auto px-1.5 py-1">
      <div className="w-max min-w-full">{rows}</div>
    </div>
  );
}
