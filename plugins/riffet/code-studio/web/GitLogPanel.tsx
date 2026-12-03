import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitCommit, GitCommitDetail, GitRefs } from '@contracts';
import { usePluginHost, type MenuEntry } from '@riffet/plugin-web';
import { cn } from './cn';
import { type CodeApi, dirName, fileName } from './data';
import type { DiffTab } from './diffTabs';
import type { Messages } from './messages';
import { WindowHeader, type WindowFrame } from './toolWindows';
import type { Vcs } from './useVcs';

const PAGE = 100;
const ROW = 24;
const STATUS_TONE: Record<string, string> = { A: 'text-success', D: 'text-danger', R: 'text-accent' };

/** Today's commits by time, older ones by date, as the IDE's log column reads. */
function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === new Date().toDateString() ? time : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

/**
 * The IDE's Git tool window, Log tab: branches on the left (double click checks one out), the history with
 * its graph in the middle (HEAD or every local branch, one path's history when opened from a file, a text
 * filter over what is loaded), and the chosen commit on the right with the files it changed; a file opens
 * its change in an editor tab. A blame line's commit is chosen from outside (`select`), shown atop the list
 * when the pages read do not hold it, its file marked. In a narrow area the panes stack.
 */
export function GitLogPanel({ api, vcs, messages: m, frame, visible, head, path, select, onPath, onOpenDiff, onMenu }: {
  api: CodeApi;
  vcs: Vcs;
  messages: Messages;
  frame: WindowFrame;
  /** Hidden (kept mounted in its area), it reads nothing; shown again, it reads what changed meanwhile. */
  visible: boolean;
  /** HEAD's commit: the log is read again when it moves. */
  head: string | undefined;
  /** Only this path's history. */
  path: string | undefined;
  /** A commit to choose (a new `token` chooses it again), and the file it was asked about. */
  select: { hash: string; from?: string; token: number } | undefined;
  onPath(path: string | undefined): void;
  onOpenDiff(tab: DiffTab, how: 'preview' | 'keep'): void;
  onMenu(point: { x: number; y: number }, entries: MenuEntry[]): void;
}) {
  const host = usePluginHost();
  const { ui } = host;
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState('');
  const [log, setLog] = useState<{ key: string; commits: GitCommit[]; more: boolean; loading: boolean; error?: string }>();
  const [chosen, setChosen] = useState<string>();
  // A push or a fetch moves the remote branches' labels without moving HEAD.
  const remoteKey = vcs.branch ? `${vcs.branch.upstream ?? ''}:${vcs.branch.ahead}:${vcs.branch.behind}` : '';
  const key = `${head ?? ''}|${all}|${path ?? ''}|${remoteKey}`;
  const [reload, setReload] = useState(0);
  const reading = useRef<AbortController>(undefined);
  /** What the list last finished reading (the key and the Refresh count). */
  const readFor = useRef<string>(undefined);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  const read = useCallback((skip: number) => {
    reading.current?.abort();
    const controller = reading.current = new AbortController();
    setLog((previous) => (previous?.key === key && skip ? { ...previous, loading: true } : { key, commits: [], more: false, loading: true }));
    api.log({ all, ...(path ? { path } : {}), skip, limit: PAGE }, controller.signal).then(
      (page) => { if (!skip) readFor.current = `${key}#${reloadRef.current}`; setLog((previous) => ({ key, commits: skip && previous?.key === key ? [...previous.commits, ...page.commits] : page.commits, more: page.more, loading: false })); },
      (error: unknown) => { if (!controller.signal.aborted) setLog({ key, commits: [], more: false, loading: false, error: host.notify.errorText(error, m.loadFailed) }); },
    );
  }, [api, all, path, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!visible || readFor.current === `${key}#${reload}`) return;
    read(0);
    return () => reading.current?.abort();
  }, [read, reload, visible, key]);

  const [refs, setRefs] = useState<GitRefs>();
  // Read again when HEAD, the remote branches' state or Refresh says so, and only while shown.
  const refsFor = `${head ?? ''}|${remoteKey}|${reload}`;
  const refsRead = useRef<string>(undefined);
  useEffect(() => {
    if (!visible || refsRead.current === refsFor) return;
    const controller = new AbortController();
    api.refs(controller.signal).then((value) => { refsRead.current = refsFor; setRefs(value); }, () => undefined);
    return () => controller.abort();
  }, [api, refsFor, visible]);

  const current = log?.key === key ? log : undefined;
  const query = filter.trim().toLowerCase();
  const shown = useMemo(() => (current?.commits ?? []).filter((commit) => !query || commit.subject.toLowerCase().includes(query) || commit.author.toLowerCase().includes(query) || commit.hash.startsWith(query)), [current, query]);
  // Lanes only for the whole list: a filtered one has gaps the lines would cross.
  const Graph = query ? undefined : ui.GitGraph;

  const [detail, setDetail] = useState<{ hash: string; commit?: GitCommitDetail; error?: string }>();
  useEffect(() => {
    if (!chosen) { setDetail(undefined); return; }
    const controller = new AbortController();
    setDetail({ hash: chosen });
    api.commit(chosen, controller.signal).then((commit) => setDetail({ hash: chosen, commit }), (error: unknown) => { if (!controller.signal.aborted) setDetail({ hash: chosen, error: host.notify.errorText(error, m.loadFailed) }); });
    return () => controller.abort();
  }, [api, chosen]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!select) return;
    setChosen(select.hash);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-hash="${select.hash}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [select?.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const onScroll = () => {
    const element = list.current;
    if (!element || !current?.more || current.loading || query) return;
    if (element.scrollTop + element.clientHeight > element.scrollHeight - ROW * 10) read(current.commits.length);
  };
  const pick = (hash: string) => {
    setChosen(hash);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-hash="${hash}"]`)?.scrollIntoView({ block: 'nearest' }));
  };
  const icon = (name: Parameters<typeof ui.icon>[0]) => { const Icon = ui.icon(name); return <Icon />; };
  const commitMenu = (commit: GitCommit, point: { x: number; y: number }) => onMenu(point, [
    { kind: 'item', label: m.menu.copyRevision, icon: icon('copy'), onSelect: () => { void ui.copy(commit.hash); } },
    { kind: 'item', label: m.vcs.newBranchHere, icon: icon('git-branch'), onSelect: () => { void vcs.newBranch({ rev: commit.hash, label: commit.hash.slice(0, 8) }); } },
  ]);
  const branchMenu = (name: string, remote: boolean, point: { x: number; y: number }) => onMenu(point, [
    { kind: 'item', label: m.log.checkout, icon: icon('git-branch'), onSelect: () => { void vcs.checkout(remote ? { remote: name } : { local: name }); } },
    { kind: 'item', label: m.vcs.newBranchHere, icon: icon('plus'), onSelect: () => { void vcs.newBranch({ rev: name, label: name }); } },
    { kind: 'item', label: m.menu.copyBranch, icon: icon('copy'), onSelect: () => { void ui.copy(name); } },
  ]);

  const X = ui.icon('x');
  const Refresh = ui.icon('refresh-cw');
  const Search = ui.icon('search');
  const Branch = ui.icon('git-branch');
  const Tag = ui.icon('tag');
  const commit = detail?.hash === chosen ? detail?.commit : undefined;
  // The chosen commit when the pages read do not hold it (an old line's, another branch's).
  const pinned = commit && !query && current && !current.commits.some((item) => item.hash === commit.hash) ? commit : undefined;
  const marked = select && select.hash === chosen ? select.from : undefined;
  const row = (item: GitCommit) => (
    <div
      key={item.hash} data-hash={item.hash} role="option" aria-selected={item.hash === chosen} style={{ height: ROW }}
      onClick={() => setChosen(item.hash)} onContextMenu={(event) => { event.preventDefault(); setChosen(item.hash); commitMenu(item, { x: event.clientX, y: event.clientY }); }}
      className={cn('flex cursor-default items-center gap-3 pl-2 pr-3 text-xs', item.hash === chosen ? 'bg-active' : 'hover:bg-hover')}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 truncate text-fg">{item.subject}</span>
        {item.refs.map((label) => (
          <span key={`${label.kind}:${label.name}`} className={cn('flex h-4 max-w-36 shrink-0 items-center gap-0.5 rounded px-1 font-mono text-2xs', label.current ? 'bg-accent-soft text-accent' : 'bg-muted text-fg-3')}>
            {label.kind === 'tag' && <Tag className="size-2.5 shrink-0" />}<span className="truncate">{label.name}</span>
          </span>
        ))}
      </span>
      <span className="w-28 shrink-0 truncate text-fg-3 @max-xl:hidden">{item.author}</span>
      <span className="w-28 shrink-0 text-right tabular-nums text-fg-4">{when(item.date)}</span>
    </div>
  );
  return (
    <section aria-label={m.tools.git} className="@container flex h-full min-h-0 flex-col">
      <WindowHeader frame={frame} messages={m} title={<>{m.tools.git}<span className="font-normal text-fg-4">{m.tools.log}</span></>}>
        {ui.Segmented && <ui.Segmented size="xs" ariaLabel={m.log.branches} value={all ? 'all' : 'head'} onChange={(value) => setAll(value === 'all')} options={[{ value: 'head', label: m.log.head }, { value: 'all', label: m.log.all }]} />}
        <label className="flex h-6 min-w-0 max-w-64 flex-1 items-center gap-1.5 rounded-sm bg-subtle px-2 text-fg-3 focus-within:ring-2 focus-within:ring-focus">
          <Search className="size-3 shrink-0" />
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={m.log.filter} aria-label={m.log.filter} className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-4" />
        </label>
        {path && (
          <span className="flex min-w-0 items-center gap-1 rounded-sm bg-subtle pl-2 pr-0.5 text-fg-2" title={path}>
            <span className="truncate">{m.log.history(fileName(path) || path)}</span>
            <button type="button" aria-label={m.log.clearPath} onClick={() => onPath(undefined)} className="grid size-5 place-items-center rounded text-fg-4 hover:bg-hover hover:text-fg"><X className="size-3" /></button>
          </span>
        )}
        {current?.loading && <ui.Spinner className="size-3" />}
        <ui.Tip label={m.log.refresh}><ui.Button size="icon-xs" variant="quiet" aria-label={m.log.refresh} onClick={() => setReload((value) => value + 1)}><Refresh /></ui.Button></ui.Tip>
      </WindowHeader>
      <div className="flex min-h-0 flex-1 flex-col @2xl:flex-row">
        {/* Branches */}
        <nav aria-label={m.log.branches} className="w-48 shrink-0 overflow-auto edge-r py-1 text-xs @max-4xl:hidden">
          {refs && (
            <>
              <p className="px-3 py-1 text-2xs font-medium text-fg-4">{m.log.local}</p>
              {refs.branches.map((branch) => (
                <button
                  key={branch.name} type="button" title={branch.upstream ? `${branch.name} → ${branch.upstream}` : branch.name}
                  disabled={branch.elsewhere && !branch.current} onDoubleClick={() => { if (!branch.current) void vcs.checkout({ local: branch.name }); }}
                  onContextMenu={(event) => { event.preventDefault(); branchMenu(branch.name, false, { x: event.clientX, y: event.clientY }); }}
                  className={cn('flex h-6 w-full cursor-default items-center gap-1.5 px-3 text-left hover:bg-hover disabled:opacity-50', branch.current ? 'font-medium text-fg' : 'text-fg-2')}
                >
                  <Branch className={cn('size-3 shrink-0', branch.current ? 'text-accent' : 'text-fg-4')} /><span className="truncate">{branch.name}</span>
                </button>
              ))}
              {refs.remotes.length > 0 && <p className="mt-1 px-3 py-1 text-2xs font-medium text-fg-4">{m.log.remote}</p>}
              {refs.remotes.map((remote) => (
                <button
                  key={remote.name} type="button" title={remote.name} onDoubleClick={() => { void vcs.checkout({ remote: remote.name }); }}
                  onContextMenu={(event) => { event.preventDefault(); branchMenu(remote.name, true, { x: event.clientX, y: event.clientY }); }}
                  className="flex h-6 w-full cursor-default items-center gap-1.5 px-3 text-left text-fg-3 hover:bg-hover"
                >
                  <Branch className="size-3 shrink-0 text-fg-4" /><span className="truncate">{remote.name}</span>
                </button>
              ))}
              {refs.remoteCount > refs.remotes.length && <p className="px-3 py-1 text-2xs text-fg-4">{m.vcs.moreRemotes(refs.remoteCount - refs.remotes.length)}</p>}
            </>
          )}
        </nav>
        {/* History */}
        <div
          ref={list} role="listbox" aria-label={m.tools.log} tabIndex={0} onScroll={onScroll}
          onKeyDown={(event) => {
            const at = shown.findIndex((item) => item.hash === chosen);
            const to = event.key === 'ArrowDown' ? shown[at + 1] : event.key === 'ArrowUp' ? shown[Math.max(0, at - 1)] : undefined;
            if (to) { event.preventDefault(); pick(to.hash); }
          }}
          className="min-h-0 min-w-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
        >
          {current?.error && <p className="px-3 py-2 text-xs text-danger" role="alert">{current.error}</p>}
          {current && !current.loading && !current.error && !shown.length && <p className="px-3 py-2 text-xs text-fg-3">{m.log.none}</p>}
          {pinned && row({ ...pinned, refs: [] })}
          <div className="flex">
            {Graph && <Graph commits={shown} rowHeight={ROW} {...(head ? { head } : {})} className="pl-1" />}
            <div className="min-w-0 flex-1">{shown.map(row)}</div>
          </div>
          {current?.more && !query && <p className="px-3 py-1 text-2xs text-fg-4">{m.log.more}</p>}
        </div>
        {/* The chosen commit */}
        <aside aria-label={m.log.select} className="flex h-[45%] shrink-0 flex-col edge-t @2xl:h-auto @2xl:w-[32%] @2xl:min-w-64 @2xl:max-w-md @2xl:edge-l">
          {!chosen ? <p className="px-3 py-2 text-xs text-fg-3">{m.log.select}</p>
            : detail?.error ? <p className="px-3 py-2 text-xs text-danger" role="alert">{detail.error}</p>
              : !commit ? <div className="flex justify-center py-4"><ui.Spinner /></div> : (
                <>
                  <div className="grid shrink-0 gap-1 edge-b px-3 py-2 text-xs">
                    <p className="font-medium text-fg">{commit.subject}</p>
                    {commit.body.trim() && <p className="max-h-24 overflow-auto whitespace-pre-wrap text-fg-2">{commit.body.trim()}</p>}
                    <div className="flex min-w-0 items-center gap-2 text-fg-3">
                      <button type="button" title={m.commit.copyHash} onClick={() => { void ui.copy(commit.hash); }} className="shrink-0 rounded font-mono text-2xs hover:text-fg">{commit.hash.slice(0, 8)}</button>
                      <span className="truncate">{commit.author}</span>
                      <span className="shrink-0 tabular-nums">{when(commit.date)}</span>
                    </div>
                    <span className="text-fg-4">{commit.filesTotal ? m.commit.filesOf(commit.files.length, commit.filesTotal) : m.commit.files(commit.files.length)}</span>
                  </div>
                  <ul className="min-h-0 flex-1 overflow-auto p-1">
                    {commit.files.map((file) => {
                      const letter = file.status.charAt(0);
                      const tab: DiffTab = { kind: 'commit', hash: commit.hash, path: file.path, ...(file.originalPath ? { from: file.originalPath } : {}) };
                      return (
                        <li key={file.path}>
                          <button
                            type="button" title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                            onClick={() => onOpenDiff(tab, 'preview')} onDoubleClick={() => onOpenDiff(tab, 'keep')} aria-current={file.path === marked || undefined}
                            className={cn('flex h-6 w-full cursor-default items-center gap-2 rounded px-2 text-left text-xs hover:bg-hover', file.path === marked && 'bg-active')}
                          >
                            <span aria-label={m.commit.status[letter] ?? letter} className={cn('w-2.5 shrink-0 font-mono text-2xs', STATUS_TONE[letter] ?? 'text-warning')}>{letter}</span>
                            <span className="shrink-0 text-fg-2">{fileName(file.path)}</span>
                            <span className="min-w-0 flex-1 truncate text-fg-4">{dirName(file.path)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
        </aside>
      </div>
    </section>
  );
}
