import { useEffect, useState } from 'react';
import type { GitDiff, GitLineChange } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { type CodeApi, dirName, fileName } from './data';
import type { DiffTab } from './diffTabs';
import type { Messages } from './messages';

export type DiffLayout = 'split' | 'unified';

/**
 * A diff in the editor area, as the IDE's diff viewer: HEAD against the file on disk, or a commit's parent
 * against the commit. Side by side or unified, F7 / ⇧F7 between differences, F4 (or a double click on the
 * right-hand side) to the file itself. On the local diff each block can be rolled back to HEAD; the server
 * refuses one read from a file that has changed since, and the diff is read again.
 */
export function DiffTabView({ api, tab, messages: m, layout, onLayout, revision, shown, canRevert, onOpenSource, onReverted }: {
  api: CodeApi;
  tab: DiffTab;
  messages: Messages;
  layout: DiffLayout;
  onLayout(layout: DiffLayout): void;
  /** Changes when the working tree does (the status pushed by the server): the local diff is read again. */
  revision: unknown;
  shown: boolean;
  canRevert: boolean;
  onOpenSource(path: string, line?: number): void;
  onReverted(): void;
}) {
  const host = usePluginHost();
  const { ui } = host;
  const key = tab.kind === 'local' ? `local:${tab.path}` : `${tab.hash}:${tab.path}`;
  const [state, setState] = useState<{ key: string; diff?: GitDiff; error?: string }>();
  const [reload, setReload] = useState(0);
  const [chunks, setChunks] = useState<number>();
  const [command, setCommand] = useState<{ name: 'next' | 'previous'; token: number }>();
  const [reverting, setReverting] = useState(false);
  const local = tab.kind === 'local';

  useEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    const against = tab.kind === 'local' ? { base: 'HEAD' } : { commit: tab.hash, ...(tab.from ? { from: tab.from } : {}) };
    // The diff shown stays until the new one arrives: a status push while reading should not blank it.
    api.diff(tab.path, against, controller.signal).then(
      (diff) => setState({ key, diff }),
      (error: unknown) => { if (!controller.signal.aborted) setState({ key, error: host.notify.errorText(error, m.loadFailed) }); },
    );
    return () => controller.abort();
  }, [api, key, shown, reload, local ? revision : undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const current = state?.key === key ? state : undefined;
  const diff = current?.diff;
  const removed = Boolean(diff && !diff.binary && diff.after === '' && diff.before !== '');
  const drawn = Boolean(diff && !diff.binary && !diff.truncated && diff.before !== diff.after);
  // Present while a rollback runs too (it is ignored then): dropping it would rebuild the diff view mid-rollback.
  const revert = local && canRevert && diff?.version ? (change: GitLineChange) => {
    if (reverting) return;
    setReverting(true);
    api.revertLines(tab.path, change, diff.version!, 'HEAD').then(onReverted, (error: unknown) => host.notify.error(error, m.diff.rollbackFailed))
      .finally(() => { setReverting(false); setReload((value) => value + 1); });
  } : undefined;
  const move = (name: 'next' | 'previous') => setCommand((previous) => ({ name, token: (previous?.token ?? 0) + 1 }));

  const Up = ui.icon('arrow-up');
  const Down = ui.icon('arrow-down');
  const Split = ui.icon('columns-2');
  const Unified = ui.icon('rows-2');
  const Source = ui.icon('file-code');
  const short = tab.kind === 'commit' ? tab.hash.slice(0, 8) : '';
  const sides = tab.kind === 'local' ? [m.diff.head, m.diff.local] : [`${short}^`, short];
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key === 'F7') { event.preventDefault(); move(event.shiftKey ? 'previous' : 'next'); }
        else if (event.key === 'F4' && !removed) { event.preventDefault(); onOpenSource(tab.path); }
      }}
    >
      <div className="flex h-7 shrink-0 items-center gap-1 edge-b pl-3 pr-1.5 text-xs">
        {ui.FileIcon && <ui.FileIcon name={fileName(tab.path)} className="size-3.5 shrink-0" />}
        <span className="shrink-0 text-fg-2">{fileName(tab.path)}</span>
        <span className="min-w-0 truncate text-fg-4">{dirName(tab.path)}</span>
        <span className="flex-1" />
        {!current && <ui.Spinner className="size-3" />}
        {/* What each side is, in the order drawn. */}
        <span className="shrink-0 px-1 font-mono text-2xs text-fg-3">{sides[0]} → {sides[1]}</span>
        {chunks !== undefined && drawn && <span className="shrink-0 px-1 tabular-nums text-fg-3">{m.diff.differences(chunks)}</span>}
        <ui.Tip label={m.diff.previous} kbd="⇧F7"><ui.Button size="icon-xs" variant="quiet" aria-label={m.diff.previous} disabled={!drawn || !chunks} onClick={() => move('previous')}><Up /></ui.Button></ui.Tip>
        <ui.Tip label={m.diff.next} kbd="F7"><ui.Button size="icon-xs" variant="quiet" aria-label={m.diff.next} disabled={!drawn || !chunks} onClick={() => move('next')}><Down /></ui.Button></ui.Tip>
        <span className="mx-0.5 h-4 w-px bg-line" aria-hidden />
        <ui.Tip label={m.diff.sideBySide}><ui.Button size="icon-xs" variant="quiet" aria-label={m.diff.sideBySide} aria-pressed={layout === 'split'} className={cn(layout === 'split' && 'bg-active text-fg')} onClick={() => onLayout('split')}><Split /></ui.Button></ui.Tip>
        <ui.Tip label={m.diff.unified}><ui.Button size="icon-xs" variant="quiet" aria-label={m.diff.unified} aria-pressed={layout === 'unified'} className={cn(layout === 'unified' && 'bg-active text-fg')} onClick={() => onLayout('unified')}><Unified /></ui.Button></ui.Tip>
        <ui.Tip label={m.diff.jumpToSource} kbd="F4"><ui.Button size="icon-xs" variant="quiet" aria-label={m.diff.jumpToSource} disabled={removed} onClick={() => onOpenSource(tab.path)}><Source /></ui.Button></ui.Tip>
      </div>
      {current?.error ? <p className="px-3 py-2 text-xs text-danger" role="alert">{current.error}</p>
        : diff?.binary ? <p className="px-3 py-2 text-xs text-fg-3">{m.diff.binary}</p>
          : diff?.truncated ? <p className="px-3 py-2 text-xs text-fg-3">{m.diff.truncated}</p>
            : diff && diff.before === diff.after ? <p className="px-3 py-2 text-xs text-fg-3">{m.diff.same}</p>
              : diff && ui.CodeDiff ? (
                <ui.CodeDiff
                  key={layout} className="flex-1" path={diff.path} before={diff.before} after={diff.after} layout={layout} command={command} onChunks={setChunks}
                  {...(revert ? { onRevert: revert, revertLabel: m.diff.rollbackBlock } : {})}
                  {...(removed ? {} : { onOpenLine: (line: number) => onOpenSource(tab.path, line) })}
                />
              ) : diff ? <div className="min-h-0 flex-1 overflow-auto p-2"><ui.DiffView path={diff.path} before={diff.before} after={diff.after} /></div> : null}
    </div>
  );
}
