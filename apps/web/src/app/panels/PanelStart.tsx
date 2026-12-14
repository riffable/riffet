import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { FileEntry } from '@contracts';
import { IconPanelRight, IconTerminal, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/controls';
import { ListRow, RowActions } from '@/components/ui/list-row';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { errorMessage, tildePath } from '@/lib/utils';
import type { ViewEntry } from '@/plugins/catalog';
import { viewIcon } from '@/plugins/viewIcons';
import { QuickAction } from '../QuickAction';
import { DirectoryHint, FileIcon, Matched, splitPath } from './fileVisuals';
import { useRecentFiles } from './recentFiles';

/** Names follow the typing, as in Go to File. */
const FIND_DELAY_MS = 120;
const RESULT_LIMIT = 8;
const RECENT_LIMIT = 5;

/**
 * The panel's new tab (a 概览面): find a file, open a view or a shell, or go back to a file seen
 * lately. What it opens takes its place, as a browser's new tab does.
 */
export function PanelStart({ projectId, views, meta, onOpenView, onOpenTerminal, shells = [], onOpenShell, onEndShell, onOpenFile, onViewSettings, onError }: {
  projectId: string;
  views: readonly ViewEntry[];
  /** A short reading on a view's card, such as the changes' line counts. */
  meta?: Readonly<Record<string, ReactNode>>;
  onOpenView: (id: string) => void;
  /** Starts a shell; absent where the project has none. */
  onOpenTerminal?: (() => void) | undefined;
  /** The project's running shells that have no tab here (started on another device, or left running). */
  shells?: ReadonlyArray<{ id: string; name: string; cwd?: string | undefined }>;
  onOpenShell?: (id: string) => void;
  onEndShell?: (id: string) => void;
  onOpenFile: (path: string) => void;
  onViewSettings: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<FileEntry[]>();
  const request = useRef(0);
  const needle = query.trim();
  const { byRecency } = useRecentFiles(projectId);

  useEffect(() => {
    if (!needle) { request.current += 1; setFound(undefined); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const id = ++request.current;
      void api.find(projectId, needle, controller.signal).then((result) => {
        if (id === request.current) setFound((Array.isArray(result) ? result : result.entries ?? []).filter((entry) => entry.kind !== 'directory').slice(0, RESULT_LIMIT));
      }).catch((error) => { if (id === request.current && !controller.signal.aborted) onError(errorMessage(error, t`搜索失败`)); });
    }, FIND_DELAY_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` and `onError` only report a failure.
  }, [needle, projectId]);

  const fileRow = (path: string) => {
    const { name, dir } = splitPath(path);
    return (
      <ListRow key={path} leading={<FileIcon entry={{ kind: 'file', name }} />} onClick={() => onOpenFile(path)}>
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 truncate"><Matched text={name} query={needle} /></span>
          {dir && <DirectoryHint dir={dir} />}
        </span>
      </ListRow>
    );
  };

  if (!views.length && !onOpenTerminal) {
    return (
      <EmptyState className="flex-1" icon={<IconPanelRight />} title={t`没有显示的视图`}>
        <Button size="sm" variant="secondary" onClick={onViewSettings}><Trans>视图设置</Trans></Button>
      </EmptyState>
    );
  }
  const recent = byRecency.slice(0, RECENT_LIMIT);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-140 flex-col gap-4 p-4">
        <SearchField
          size="lg"
          value={query}
          onChange={setQuery}
          placeholder={t`搜索文件`}
          aria-label={t`搜索文件`}
          onKeyDown={(event) => {
            const first = found?.[0];
            if (event.key === 'Enter' && first && !event.nativeEvent.isComposing) { event.preventDefault(); onOpenFile(first.path); }
          }}
        />
        {needle ? (
          <div className="flex flex-col">
            {found?.map((entry) => fileRow(entry.path))}
            {found && !found.length && <p className="px-2 py-3 text-xs text-fg-3"><Trans>没有匹配的文件</Trans></p>}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
              {views.map((view) => {
                const Icon = viewIcon(view);
                return <QuickAction key={view.id} layout="stacked" icon={<Icon />} title={view.title} meta={meta?.[view.id]} onClick={() => onOpenView(view.id)} />;
              })}
              {onOpenTerminal && <QuickAction layout="stacked" icon={<IconTerminal />} title={t`终端`} onClick={onOpenTerminal} />}
            </div>
            {shells.length > 0 && (
              <section className="flex flex-col">
                <h3 className="px-2 pb-1 text-2xs font-medium text-fg-4"><Trans>运行中的终端</Trans></h3>
                {shells.map((shell) => (
                  <ListRow
                    key={shell.id}
                    leading={<IconTerminal />}
                    onClick={() => onOpenShell?.(shell.id)}
                    actions={onEndShell && (
                      <RowActions>
                        <Tip label={t`结束 ${shell.name}`}><Button size="icon-xs" variant="quiet" aria-label={t`结束 ${shell.name}`} onClick={() => onEndShell(shell.id)}><IconX /></Button></Tip>
                      </RowActions>
                    )}
                  >
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="shrink-0 truncate">{shell.name}</span>
                      {shell.cwd && <DirectoryHint dir={tildePath(shell.cwd)} />}
                    </span>
                  </ListRow>
                ))}
              </section>
            )}
            {recent.length > 0 && (
              <section className="flex flex-col">
                <h3 className="px-2 pb-1 text-2xs font-medium text-fg-4"><Trans>最近</Trans></h3>
                {recent.map((file) => fileRow(file.path))}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
