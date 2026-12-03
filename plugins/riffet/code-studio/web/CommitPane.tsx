import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { GitEntry } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { type CodeApi, dirName, fileName } from './data';
import type { Messages } from './messages';
import { PushPanel } from './PushPanel';
import { WindowHeader, type WindowFrame } from './toolWindows';
import { changePaths, isUntracked, type Vcs } from './useVcs';

/** Rows drawn per group; a working tree with more is cut and says how many are left out. */
const ROWS_SHOWN = 500;
const MESSAGE_KEY = 'riffet.code-studio.commit-message.';

const statusLetter = (entry: GitEntry) => {
  if (isUntracked(entry)) return 'U';
  const code = (entry.worktree !== ' ' ? entry.worktree : entry.index).trim();
  return code === '?' ? 'U' : code || 'M';
};
// The Git panel's colours for the same letters.
const TONE: Record<string, string> = { U: 'text-success', A: 'text-success', D: 'text-danger', R: 'text-accent' };

type Group = 'changes' | 'unversioned';

/**
 * The IDE's Commit tool window (here Changes): the working tree's changes against HEAD in two groups (tracked changes,
 * included by default; unversioned files, left out by default), each file with a check box saying whether
 * the commit takes it. A click previews the file's diff in an editor tab, a double click or Enter keeps it,
 * F4 opens the file, Space toggles it. Under the list is the message, Amend, and Commit / Commit and Push;
 * what is committed is the checked files as they are on disk, whatever is staged (`git commit --only`).
 */
export function CommitPane({ vcs, projectId, messages: m, frame, headMessage, onPreview, onKeep, onSource, onMenu, push, onShowLog, focusToken, only }: {
  vcs: Vcs;
  projectId: string;
  messages: Messages;
  frame: WindowFrame;
  /** HEAD's message, for Amend to start from. */
  headMessage(): Promise<string | undefined>;
  onPreview(path: string): void;
  onKeep(path: string): void;
  onSource(path: string): void;
  /** A row was right-clicked; `paths` are the checked files when it is one of them, else that one. */
  onMenu(entry: GitEntry, paths: string[], point: { x: number; y: number }): void;
  /** The Push popover in the header (↑ with the commits to push), opened from outside too (Push… in the branch menu). */
  push: { api: CodeApi; open: boolean; onOpenChange(open: boolean): void };
  onShowLog(): void;
  /** Changes when the message box should take focus (Commit… from a menu). */
  focusToken?: number;
  /** Checks this file alone (Commit File…); a new `token` does it again. */
  only?: { path: string; token: number } | undefined;
}) {
  const { ui } = usePluginHost();
  const entries = vcs.status?.entries;
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [included, setIncluded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<Group>>(new Set());
  const [selected, setSelected] = useState<string>();
  const [amend, setAmend] = useState(false);
  const [message, setMessageState] = useState(() => { try { return window.sessionStorage.getItem(MESSAGE_KEY + projectId) ?? ''; } catch { return ''; } });
  const setMessage = (value: string) => {
    setMessageState(value);
    try { if (value) window.sessionStorage.setItem(MESSAGE_KEY + projectId, value); else window.sessionStorage.removeItem(MESSAGE_KEY + projectId); } catch { /* Private mode: kept until reload. */ }
  };
  const messageBox = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focusToken) messageBox.current?.focus(); }, [focusToken]);

  const groups = useMemo(() => {
    const changes: GitEntry[] = [], unversioned: GitEntry[] = [];
    for (const entry of entries ?? []) (isUntracked(entry) ? unversioned : changes).push(entry);
    const byPath = (a: GitEntry, b: GitEntry) => a.path.localeCompare(b.path);
    return { changes: changes.sort(byPath), unversioned: unversioned.sort(byPath) };
  }, [entries]);
  const isIncluded = (entry: GitEntry) => (isUntracked(entry) ? included.has(entry.path) : !excluded.has(entry.path));
  const checked = useMemo(() => [...groups.changes, ...groups.unversioned].filter(isIncluded), [groups, excluded, included]); // eslint-disable-line react-hooks/exhaustive-deps
  const checkedPaths = checked.flatMap(changePaths);

  // Commit File…: once the changes are read, that file is the only one checked.
  const applied = useRef<number>(undefined);
  useEffect(() => {
    if (!only || !entries || applied.current === only.token) return;
    applied.current = only.token;
    setExcluded(new Set(entries.filter((entry) => !isUntracked(entry) && entry.path !== only.path).map((entry) => entry.path)));
    setIncluded(new Set(entries.some((entry) => isUntracked(entry) && entry.path === only.path) ? [only.path] : []));
    setSelected(only.path);
  }, [only, entries]);

  const toggle = (entries: readonly GitEntry[], on: boolean) => {
    const tracked = entries.filter((entry) => !isUntracked(entry)).map((entry) => entry.path);
    const untracked = entries.filter(isUntracked).map((entry) => entry.path);
    if (tracked.length) setExcluded((previous) => { const next = new Set(previous); for (const path of tracked) { if (on) next.delete(path); else next.add(path); } return next; });
    if (untracked.length) setIncluded((previous) => { const next = new Set(previous); for (const path of untracked) { if (on) next.add(path); else next.delete(path); } return next; });
  };

  const switchAmend = (on: boolean) => {
    setAmend(on);
    // As the IDE does: amending starts from the last commit's message when there is none yet.
    if (on && !message.trim()) void headMessage().then((text) => { if (text) setMessage(text); });
  };
  const canCommit = Boolean(message.trim()) && (checked.length > 0 || amend) && !vcs.busy;
  const commit = async (andPush: boolean) => {
    if (!canCommit) return;
    const done = await vcs.commit(message.trim(), checkedPaths, amend, andPush);
    if (done) { setMessage(''); setAmend(false); }
  };

  // Rows in the order drawn, for the arrow keys.
  const visible = [
    ...(collapsed.has('changes') ? [] : groups.changes.slice(0, ROWS_SHOWN)),
    ...(collapsed.has('unversioned') ? [] : groups.unversioned.slice(0, ROWS_SHOWN)),
  ];
  const focusRow = (path: string) => requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)?.focus());
  const onRowKey = (event: KeyboardEvent, entry: GitEntry) => {
    const at = visible.indexOf(entry);
    const to = event.key === 'ArrowDown' ? visible[at + 1] : event.key === 'ArrowUp' ? visible[at - 1] : undefined;
    if (to) { event.preventDefault(); setSelected(to.path); onPreview(to.path); focusRow(to.path); return; }
    if (event.key === ' ') { event.preventDefault(); toggle([entry], !isIncluded(entry)); }
    else if (event.key === 'Enter') { event.preventDefault(); onKeep(entry.path); }
    else if (event.key === 'F4') { event.preventDefault(); if (statusLetter(entry) !== 'D') onSource(entry.path); }
  };

  const Chevron = ui.icon('chevron-right');
  const group = (id: Group, title: string, rows: readonly GitEntry[]) => {
    if (!rows.length) return null;
    const on = rows.filter(isIncluded).length;
    const open = !collapsed.has(id);
    return (
      <div role="group" aria-label={title}>
        <div className="flex h-6 items-center gap-1.5 px-1.5 text-xs">
          <button
            type="button" aria-expanded={open} aria-label={title}
            onClick={() => setCollapsed((previous) => { const next = new Set(previous); if (open) next.add(id); else next.delete(id); return next; })}
            className="grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:bg-hover hover:text-fg"
          >
            <Chevron className={cn('size-3 transition-transform', open && 'rotate-90')} />
          </button>
          {ui.Checkbox && <ui.Checkbox aria-label={m.changes.includeAll(title)} checked={on === 0 ? false : on === rows.length ? true : 'indeterminate'} onCheckedChange={(value) => toggle(rows, value)} />}
          <span className="font-medium text-fg-2">{title}</span>
          <span className="tabular-nums text-fg-4">{m.commit.files(rows.length)}</span>
        </div>
        {open && rows.slice(0, ROWS_SHOWN).map((entry) => {
          const letter = statusLetter(entry);
          return (
            <div
              key={entry.path} data-path={entry.path} tabIndex={selected === entry.path || (!selected && entry === visible[0]) ? 0 : -1} role="option" aria-selected={selected === entry.path}
              title={entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path}
              onClick={() => { setSelected(entry.path); onPreview(entry.path); }}
              onDoubleClick={() => onKeep(entry.path)}
              onKeyDown={(event) => onRowKey(event, entry)}
              onContextMenu={(event) => {
                event.preventDefault();
                setSelected(entry.path);
                onMenu(entry, isIncluded(entry) && checked.length > 1 ? checked.map((item) => item.path) : [entry.path], { x: event.clientX, y: event.clientY });
              }}
              className={cn(
                'flex h-6 cursor-default select-none items-center gap-1.5 rounded pl-7 pr-2 text-xs outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                selected === entry.path && 'bg-active',
              )}
            >
              {ui.Checkbox && (
                <span onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} className="flex">
                  <ui.Checkbox tabIndex={-1} aria-label={m.changes.include(fileName(entry.path))} checked={isIncluded(entry)} onCheckedChange={(value) => toggle([entry], value)} />
                </span>
              )}
              <span aria-label={m.changes.status[letter] ?? letter} className={cn('w-2.5 shrink-0 font-mono text-2xs', TONE[letter] ?? 'text-warning')}>{letter}</span>
              {ui.FileIcon && <ui.FileIcon name={fileName(entry.path.replace(/\/$/, ''))} className="size-3.5 shrink-0" />}
              <span className={cn('shrink-0 text-fg-2', letter === 'D' && 'line-through decoration-fg-4')}>{fileName(entry.path.replace(/\/$/, '')) || entry.path}</span>
              <span className="min-w-0 flex-1 truncate text-fg-4">{dirName(entry.path.replace(/\/$/, ''))}</span>
              {(entry.added !== undefined || entry.removed !== undefined) && (
                <span className="shrink-0 tabular-nums text-2xs"><span className="text-success">+{entry.added ?? 0}</span> <span className="text-danger">−{entry.removed ?? 0}</span></span>
              )}
            </div>
          );
        })}
        {open && rows.length > ROWS_SHOWN && <p className="py-1 pl-7 text-2xs text-fg-4">{m.changes.more(rows.length - ROWS_SHOWN)}</p>}
      </div>
    );
  };

  const Refresh = ui.icon('refresh-cw');
  const Rollback = ui.icon('undo-2');
  const ArrowUp = ui.icon('arrow-up');
  const History = ui.icon('history');
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <WindowHeader title={m.tools.changes} frame={frame} messages={m}>
        <ui.Tip label={m.changes.refresh}><ui.Button size="icon-xs" variant="quiet" aria-label={m.changes.refresh} onClick={vcs.refresh}><Refresh /></ui.Button></ui.Tip>
        <ui.Tip label={m.changes.rollbackChecked}>
          <ui.Button size="icon-xs" variant="quiet" aria-label={m.changes.rollbackChecked} disabled={!checked.length || Boolean(vcs.busy)} onClick={() => { void vcs.rollback(checked.flatMap(changePaths)); }}><Rollback /></ui.Button>
        </ui.Tip>
        {ui.Popover && (
          <ui.Popover
            open={push.open} onOpenChange={push.onOpenChange} align="start" className="w-96 p-0" tip={m.vcs.push}
            trigger={(
              <ui.Button size="xs" variant="quiet" aria-label={m.vcs.push} className="gap-1 px-1.5 tabular-nums">
                {vcs.busy === 'push' ? <ui.Spinner className="size-3" /> : <ArrowUp />}{vcs.branch?.ahead ? vcs.branch.ahead : null}
              </ui.Button>
            )}
          >
            {push.open && <PushPanel api={push.api} vcs={vcs} messages={m} onPushed={() => push.onOpenChange(false)} />}
          </ui.Popover>
        )}
        <ui.Tip label={m.changes.showLog}><ui.Button size="icon-xs" variant="quiet" aria-label={m.changes.showLog} onClick={onShowLog}><History /></ui.Button></ui.Tip>
      </WindowHeader>
      <div ref={list} role="listbox" aria-label={m.changes.changes} aria-multiselectable className="min-h-0 flex-1 overflow-auto p-1">
        {vcs.entry?.error ? <p className="px-2 py-2 text-xs text-fg-3">{vcs.entry.code === 'NOT_A_GIT_REPOSITORY' ? m.changes.notRepository : vcs.entry.error}</p>
          : !entries ? <div className="flex justify-center py-6"><ui.Spinner /></div>
            : !entries.length ? <p className="px-2 py-2 text-xs text-fg-3">{m.changes.none}</p>
              : <>{group('changes', m.changes.changes, groups.changes)}{group('unversioned', m.changes.unversioned, groups.unversioned)}</>}
      </div>
      <div className="grid shrink-0 gap-2 edge-t p-2">
        {ui.Textarea && (
          <ui.Textarea
            ref={messageBox} value={message} onChange={(event) => setMessage(event.target.value)} placeholder={m.changes.message} aria-label={m.changes.message} rows={4}
            className="min-h-20 resize-y font-mono text-xs"
            onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void commit(false); } }}
          />
        )}
        <label className="flex w-fit items-center gap-1.5 text-xs text-fg-2">
          {ui.Checkbox && <ui.Checkbox checked={amend} onCheckedChange={switchAmend} />}
          {m.changes.amend}
        </label>
        <div className="flex flex-wrap gap-1.5">
          <ui.Tip label={m.changes.commit} kbd={/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘↵' : 'Ctrl+↵'}>
            <ui.Button size="sm" variant="primary" disabled={!canCommit} busy={vcs.busy === 'commit'} onClick={() => { void commit(false); }}>{m.changes.commit}</ui.Button>
          </ui.Tip>
          <ui.Button size="sm" variant="secondary" disabled={!canCommit} busy={vcs.busy === 'push'} onClick={() => { void commit(true); }}>{m.changes.commitAndPush}</ui.Button>
        </div>
      </div>
    </div>
  );
}
