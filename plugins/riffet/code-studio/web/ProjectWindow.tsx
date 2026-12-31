import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import type { Messages } from './messages';
import { WindowHeader, type WindowFrame } from './toolWindows';
import type { TreeMode } from './tree';
import { TreePane } from './TreePane';

/**
 * The Project tool window: the modules or folders, under a header with New (when the project can be written),
 * Filter, Always Select Opened File, Select Opened File, Collapse All and the view (modules or files).
 */
export function ProjectWindow({ messages: m, frame, mode, onMode, onNew, onLocate, autoLocate, onToggleAutoLocate, onCollapse, tree }: {
  messages: Messages;
  frame: WindowFrame;
  mode: TreeMode;
  onMode(mode: TreeMode): void;
  /** Absent where the project cannot be written. */
  onNew?: ((kind: 'file' | 'directory') => void) | undefined;
  /** Absent without an opened file. */
  onLocate?: (() => void) | undefined;
  /** Whether opening a file automatically selects it in the tree. */
  autoLocate?: boolean;
  onToggleAutoLocate?(): void;
  onCollapse(): void;
  /** Undefined until the module list is read. */
  tree: ComponentProps<typeof TreePane> | undefined;
}) {
  const { ui } = usePluginHost();
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const filterInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (filterOpen) filterInput.current?.focus();
  }, [filterOpen]);

  const toggleFilter = () => {
    setFilterOpen((open) => {
      if (open) setFilter('');
      return !open;
    });
  };

  const icon = (name: Parameters<typeof ui.icon>[0]) => { const Icon = ui.icon(name); return <Icon />; };
  const Plus = ui.icon('plus');
  const Search = ui.icon('search');
  const Compass = ui.icon('compass');
  const Target = ui.icon('target');
  const Collapse = ui.icon('chevrons-down-up');
  const Filter = ui.icon('list-filter');
  const X = ui.icon('x');
  const showFilterBar = filterOpen || Boolean(filter);

  return (
    <>
      <WindowHeader title={m.tools.project} frame={frame} messages={m}>
        {onNew && ui.Menu && (
          <ui.Menu
            align="end" tip={m.fileOps.new}
            trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.fileOps.new}><Plus /></ui.Button>}
            entries={[
              { kind: 'item', label: m.fileOps.newFile, icon: icon('file-plus'), onSelect: () => onNew('file') },
              { kind: 'item', label: m.fileOps.newFolder, icon: icon('folder-plus'), onSelect: () => onNew('directory') },
            ]}
          />
        )}
        <ui.Tip label={m.tree.filter}>
          <ui.Button
            size="icon-xs"
            variant="quiet"
            aria-label={m.tree.filter}
            aria-pressed={showFilterBar}
            className={cn(showFilterBar && 'bg-active text-fg')}
            onClick={toggleFilter}
          >
            <Search />
          </ui.Button>
        </ui.Tip>
        {onToggleAutoLocate && (
          <ui.Tip label={m.tree.autoLocate}>
            <ui.Button
              size="icon-xs"
              variant="quiet"
              aria-label={m.tree.autoLocate}
              aria-pressed={Boolean(autoLocate)}
              className={cn(autoLocate && 'bg-active text-fg')}
              onClick={onToggleAutoLocate}
            >
              <Compass />
            </ui.Button>
          </ui.Tip>
        )}
        {onLocate && <ui.Tip label={m.locate}><ui.Button size="icon-xs" variant="quiet" aria-label={m.locate} onClick={onLocate}><Target /></ui.Button></ui.Tip>}
        <ui.Tip label={m.collapseAll}><ui.Button size="icon-xs" variant="quiet" aria-label={m.collapseAll} onClick={onCollapse}><Collapse /></ui.Button></ui.Tip>
        {ui.Menu && (
          <ui.Menu
            align="end" tip={m.treeView}
            trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.treeView}><Filter /></ui.Button>}
            entries={[
              { kind: 'radio', label: m.views.modules, icon: icon('package'), checked: mode === 'modules', onSelect: () => onMode('modules') },
              { kind: 'radio', label: m.views.project, icon: icon('folder'), checked: mode === 'project', onSelect: () => onMode('project') },
            ]}
          />
        )}
      </WindowHeader>
      {showFilterBar && (
        <div className="flex h-8 shrink-0 items-center edge-b px-2">
          <label className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-sm bg-subtle px-2 text-fg-3 focus-within:ring-2 focus-within:ring-focus">
            <Search className="size-3 shrink-0" />
            <input
              ref={filterInput}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setFilter('');
                  setFilterOpen(false);
                }
              }}
              placeholder={m.tree.filter}
              aria-label={m.tree.filter}
              className="min-w-0 flex-1 bg-transparent text-xs text-fg outline-none placeholder:text-fg-4"
            />
            {filter && (
              <button
                type="button"
                aria-label={m.tree.clearFilter}
                onClick={() => { setFilter(''); filterInput.current?.focus(); }}
                className="grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:bg-hover hover:text-fg"
              >
                <X className="size-3" />
              </button>
            )}
          </label>
        </div>
      )}
      {tree ? <TreePane {...tree} filter={tree.filter ?? filter} noMatchesLabel={tree.noMatchesLabel ?? m.tree.noMatches} /> : <div className="flex justify-center py-6"><ui.Spinner /></div>}
    </>
  );
}
