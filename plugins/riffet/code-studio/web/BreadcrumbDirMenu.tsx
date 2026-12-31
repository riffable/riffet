import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { FileEntry } from '@contracts';
import { useMessages, usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { dirName, fileName, type CodeApi } from './data';
import { catalogs } from './messages';

const LIST_LIMIT = 100;

export interface BreadcrumbDirMenuProps {
  api: CodeApi;
  dirPath: string;
  label: string;
  currentFile?: string;
  onSelectFile(path: string): void;
  onContextMenu(event: ReactMouseEvent<HTMLElement>): void;
}

/**
 * Clickable directory segment in the editor breadcrumb bar: lazily lists the folder's subdirectories
 * and files inside a popover with inline filtering, folder drill-down, and current-file highlighting.
 */
export function BreadcrumbDirMenu({ api, dirPath, label, currentFile, onSelectFile, onContextMenu }: BreadcrumbDirMenuProps) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  const [open, setOpen] = useState(false);
  const [browseDir, setBrowseDir] = useState(dirPath);
  const [filter, setFilter] = useState('');
  const [listing, setListing] = useState<{ dir: string; entries: FileEntry[]; more: boolean; loading: boolean; error?: string }>({
    dir: dirPath, entries: [], more: false, loading: false,
  });
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setBrowseDir(dirPath);
    setFilter('');
  }, [dirPath]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setListing({ dir: browseDir, entries: [], more: false, loading: true });
    api.list(browseDir, LIST_LIMIT, controller.signal).then(
      ({ entries, more }) => {
        if (controller.signal.aborted) return;
        const sorted = [...entries].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1));
        setListing({ dir: browseDir, entries: sorted, more, loading: false });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setListing({ dir: browseDir, entries: [], more: false, loading: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    );
    return () => controller.abort();
  }, [api, open, browseDir]);

  useEffect(() => {
    if (open) {
      const frame = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [open, browseDir]);

  const needle = filter.trim().toLowerCase();
  const shownEntries = useMemo(() => {
    if (!needle) return listing.entries;
    return listing.entries.filter((entry) => entry.name.toLowerCase().includes(needle));
  }, [listing.entries, needle]);

  const Search = ui.icon('search');
  const Check = ui.icon('check');
  const ChevronRight = ui.icon('chevron-right');
  const ArrowLeft = ui.icon('arrow-left');
  const X = ui.icon('x');

  const trigger = (
    <button
      type="button"
      onContextMenu={onContextMenu}
      className={cn('rounded px-0.5 text-fg-3 transition-colors hover:bg-hover hover:text-fg', open && 'bg-active text-fg')}
    >
      {label}
    </button>
  );

  if (!ui.Popover) return trigger;

  const canGoUp = browseDir !== dirPath && browseDir.startsWith(dirPath ? `${dirPath}/` : '');

  const onOpenChange = (next: boolean) => {
    if (next) {
      setBrowseDir(dirPath);
      setFilter('');
    }
    setOpen(next);
  };

  return (
    <ui.Popover
      trigger={trigger}
      align="start"
      side="bottom"
      open={open}
      onOpenChange={onOpenChange}
      className="w-64 p-1.5"
    >
      <div className="flex flex-col gap-1">
        <label className="flex h-7 items-center gap-1.5 rounded-sm bg-subtle px-2 text-fg-3 focus-within:ring-2 focus-within:ring-focus">
          <Search className="size-3 shrink-0" />
          <input
            ref={inputRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && filter) {
                event.stopPropagation();
                setFilter('');
              }
            }}
            placeholder={m.breadcrumb.filter}
            aria-label={m.breadcrumb.filter}
            className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-4"
          />
          {filter && (
            <button
              type="button"
              aria-label={m.find.clearFilter}
              onClick={() => { setFilter(''); inputRef.current?.focus(); }}
              className="grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:bg-hover hover:text-fg"
            >
              <X className="size-3" />
            </button>
          )}
        </label>

        {canGoUp && (
          <button
            type="button"
            onClick={() => { setBrowseDir(dirName(browseDir)); setFilter(''); }}
            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-left text-xs text-fg-3 hover:bg-hover hover:text-fg"
          >
            <ArrowLeft className="size-3 shrink-0" />
            <span className="truncate">{fileName(browseDir)}</span>
          </button>
        )}

        <div className="max-h-64 overflow-auto">
          {listing.loading ? (
            <div className="flex items-center justify-center py-4">
              <ui.Spinner className="size-3.5" />
            </div>
          ) : listing.error ? (
            <p className="px-2 py-2 text-xs text-danger" role="alert">{listing.error}</p>
          ) : shownEntries.length === 0 ? (
            <p className="px-2 py-2 text-xs text-fg-3">{needle ? m.noMatches : m.breadcrumb.empty}</p>
          ) : (
            shownEntries.map((entry) => {
              const isDir = entry.kind === 'directory';
              const isCurrent = !isDir && entry.path === currentFile;
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => {
                    if (isDir) {
                      setBrowseDir(entry.path);
                      setFilter('');
                    } else {
                      onSelectFile(entry.path);
                      setOpen(false);
                    }
                  }}
                  className={cn(
                    'flex h-7 w-full cursor-default items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors',
                    isCurrent ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
                  )}
                >
                  {ui.FileIcon && <ui.FileIcon name={entry.name} directory={isDir} className="size-3.5 shrink-0" />}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {isDir && <ChevronRight className="size-3 shrink-0 text-fg-4" />}
                  {isCurrent && <Check className="size-3.5 shrink-0 text-accent" />}
                </button>
              );
            })
          )}
          {!listing.loading && listing.more && (
            <p className="px-2 py-1 text-2xs text-fg-4">{m.breadcrumb.more}</p>
          )}
        </div>
      </div>
    </ui.Popover>
  );
}
