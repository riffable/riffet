import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { usePluginHost, type MenuEntry } from '@riffet/plugin-web';
import { cn } from './cn';
import { dirName, fileName } from './data';
import { parseDiff, tabFile } from './diffTabs';
import type { Messages } from './messages';

/**
 * The open files, as the IDE's editor tabs: the current one underlined (the app's `UnderlineTabs` look),
 * the preview tab's name in italics until it is kept or edited, and unsaved tabs marked with a dot in
 * place of the close button until hovered. Pinned tabs sit at the left with a pin icon, tabs can be
 * dragged to reorder, and an overflow menu lists every open tab.
 */
export function EditorTabs({
  tabs, active, preview, dirty, pinned, messages: m, onSelect, onClose, onDoubleClick, onMenu, onTogglePin, onReorder,
}: {
  tabs: readonly string[];
  active: string | undefined;
  preview: string | undefined;
  dirty?: ReadonlySet<string>;
  pinned?: ReadonlySet<string>;
  messages: Messages;
  onSelect(path: string): void;
  onClose(path: string): void;
  onDoubleClick(path: string): void;
  /** A tab was right-clicked, or the empty part of the row (`undefined`). */
  onMenu(path: string | undefined, point: { x: number; y: number }): void;
  onTogglePin?(path: string): void;
  onReorder?(from: string, to: string): void;
}) {
  const { ui } = usePluginHost();
  const X = ui.icon('x');
  const Pin = ui.icon('pin');
  const Compare = ui.icon('git-compare');
  const ChevronDown = ui.icon('chevron-down');
  const strip = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<string>();
  const [dropTarget, setDropTarget] = useState<string>();

  const ordered = useMemo(() => {
    if (!pinned || !pinned.size) return tabs;
    const pinnedTabs: string[] = [];
    const regularTabs: string[] = [];
    for (const tab of tabs) {
      if (pinned.has(tab)) pinnedTabs.push(tab);
      else regularTabs.push(tab);
    }
    return [...pinnedTabs, ...regularTabs];
  }, [tabs, pinned]);

  const names = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of ordered) {
      const name = fileName(tabFile(tab));
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }, [ordered]);

  useEffect(() => {
    const element = strip.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, ordered.length]);

  const canDropOn = (from: string, to: string) =>
    Boolean(onReorder) && from !== to && Boolean(pinned?.has(from)) === Boolean(pinned?.has(to));

  // Arrows move between tabs and show each, as a tab list does; Delete closes an unpinned tab.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = active ? ordered.indexOf(active) : -1;
    const to = event.key === 'ArrowRight' ? at + 1 : event.key === 'ArrowLeft' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? ordered.length - 1 : undefined;
    if (to !== undefined && ordered[to]) {
      event.preventDefault();
      onSelect(ordered[to]!);
      requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && active && !pinned?.has(active)) {
      event.preventDefault();
      onClose(active);
    }
  };

  const switcherEntries: MenuEntry[] = useMemo(() => ordered.map((tab) => {
    const diff = parseDiff(tab);
    const file = diff?.path ?? tab;
    const name = fileName(file);
    const folder = dirName(file);
    const isDirty = dirty?.has(tab) ?? false;
    const isPinned = pinned?.has(tab) ?? false;
    const baseIcon = diff
      ? <Compare className="size-4 shrink-0 text-fg-3" />
      : ui.FileIcon
        ? <ui.FileIcon name={name} className="size-4 shrink-0" />
        : undefined;
    const entryIcon = isPinned
      ? (
        <span className="inline-flex shrink-0 items-center gap-0.5">
          {baseIcon}
          <Pin className="size-3 text-fg-3" />
        </span>
      )
      : baseIcon;
    const suffix = folder ? ` · ${folder}` : '';
    const label = `${name}${isDirty ? ' •' : ''}${suffix}`;
    return {
      kind: 'radio' as const,
      label,
      ...(entryIcon ? { icon: entryIcon } : {}),
      checked: tab === active,
      onSelect: () => onSelect(tab),
    };
  }), [ordered, dirty, pinned, active, onSelect, Compare, Pin, ui]);

  return (
    <div className="flex h-full min-w-0 flex-1 items-stretch">
      <div
        ref={strip} role="tablist" aria-label={m.openFiles} onKeyDown={onKeyDown}
        // A vertical wheel scrolls the row sideways, as an IDE's tab row does.
        onContextMenu={(event) => { event.preventDefault(); onMenu(undefined, { x: event.clientX, y: event.clientY }); }}
        onWheel={(event) => { const element = strip.current; if (element && event.deltaY && !event.deltaX) element.scrollLeft += event.deltaY; }}
        className="flex h-full min-w-0 flex-1 items-stretch overflow-x-auto scrollbar-none"
      >
        {ordered.map((tab) => {
          const selected = tab === active;
          // A diff tab is named for its file with the diff icon, as the IDE's are; its tooltip says what is compared.
          const diff = parseDiff(tab);
          const file = diff?.path ?? tab;
          const name = fileName(file);
          const twin = (names.get(name) ?? 0) > 1;
          const title = !diff ? tab : diff.kind === 'local' ? `${file} (HEAD → ${m.diff.local})` : `${file} (${diff.hash.slice(0, 8)})`;
          const isDirty = dirty?.has(tab) ?? false;
          const isPinned = pinned?.has(tab) ?? false;
          const isPreview = tab === preview && !isDirty && !isPinned;
          const isDragging = dragging === tab;
          const isDropTarget = dropTarget === tab;
          return (
            <div
              key={tab} role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} title={title}
              draggable={Boolean(onReorder)}
              onDragStart={(event) => {
                if (!onReorder) return;
                setDragging(tab);
                event.dataTransfer.setData('text/plain', tab);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                if (!dragging || !canDropOn(dragging, tab)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (dropTarget !== tab) setDropTarget(tab);
              }}
              onDragLeave={() => { if (dropTarget === tab) setDropTarget(undefined); }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragging && canDropOn(dragging, tab)) onReorder?.(dragging, tab);
                setDragging(undefined);
                setDropTarget(undefined);
              }}
              onDragEnd={() => { setDragging(undefined); setDropTarget(undefined); }}
              onClick={() => onSelect(tab)}
              onDoubleClick={() => onDoubleClick(tab)}
              onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
              onAuxClick={(event) => { if (event.button === 1 && !isPinned) { event.preventDefault(); onClose(tab); } }}
              onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); onMenu(tab, { x: event.clientX, y: event.clientY }); }}
              className={cn(
                'group/tab relative flex max-w-60 shrink-0 cursor-default select-none items-center gap-1.5 pl-3 pr-1.5 text-sm outline-none transition-colors',
                'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                'ui-underline-tab after:bg-fg',
                selected ? 'text-fg' : 'text-fg-3 hover:bg-hover hover:text-fg',
                isDragging && 'opacity-50',
                isDropTarget && 'border-l-2 border-accent',
              )}
            >
              {diff ? <Compare className="size-4 shrink-0 text-fg-3" /> : ui.FileIcon && <ui.FileIcon name={name} className="size-4 shrink-0" />}
              <span className={cn('truncate', isPreview && 'pr-0.5 italic')}>{name}</span>
              {twin && <span className="truncate text-xs text-fg-4">{fileName(dirName(file))}</span>}
              {isPinned ? (
                <span className="flex shrink-0 items-center gap-1">
                  {isDirty && <span className="size-2 rounded-full bg-fg-3" />}
                  {onTogglePin ? (
                    <button
                      type="button" tabIndex={-1} aria-label={m.tabs.unpin} title={m.tabs.unpin}
                      onClick={(event) => { event.stopPropagation(); onTogglePin(tab); }}
                      className="grid size-4 shrink-0 place-items-center rounded text-fg-3 hover:bg-active hover:text-fg"
                    >
                      <Pin className="size-3" />
                    </button>
                  ) : (
                    <span className="grid size-4 shrink-0 place-items-center text-fg-3" aria-hidden>
                      <Pin className="size-3" />
                    </span>
                  )}
                </span>
              ) : (
                <button
                  type="button" tabIndex={-1} aria-label={isDirty ? m.closeUnsavedTab : m.closeTab}
                  onClick={(event) => { event.stopPropagation(); onClose(tab); }}
                  className={cn('group/close grid size-4 shrink-0 place-items-center rounded text-fg-4 hover:bg-active hover:text-fg', !selected && !isDirty && 'opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100')}
                >
                  {isDirty ? (
                    <>
                      <span className="size-2 rounded-full bg-fg-3 group-hover/tab:hidden group-focus-visible/close:hidden" />
                      <X className="hidden size-3 group-hover/tab:block group-focus-visible/close:block" />
                    </>
                  ) : <X className="size-3" />}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {ordered.length > 0 && ui.Menu && (
        <div className="flex shrink-0 items-center px-1">
          <ui.Menu
            align="end"
            tip={m.tabs.openTabs}
            trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.tabs.openTabs}><ChevronDown /></ui.Button>}
            entries={switcherEntries}
          />
        </div>
      )}
    </div>
  );
}
