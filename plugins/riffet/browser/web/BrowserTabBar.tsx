import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type WheelEvent } from 'react';
import { useMessages, usePluginHost } from '@riffet/plugin-web';
import type { BrowserTab } from '../protocol';
import { catalogs } from './messages';

/** Panels narrower than this fold the horizontal tab strip into a toolbar popover button. */
export const COMPACT_TAB_WIDTH = 520;

const EDGE_FADE_PX = 20;

/** Extracts a concise site host (preserving non-default port for local dev servers). */
export function hostOf(url: string): string {
  if (!url || url === 'about:blank') return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.host;
    return parsed.protocol.replace(/:$/, '');
  } catch {
    return url;
  }
}

export function tabLabel(tab: BrowserTab, fallback: string): string {
  const title = tab.title.trim();
  if (title) return title;
  return hostOf(tab.url) || fallback;
}

interface TabActions {
  tabs: readonly BrowserTab[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCloseOthers: (keepId: string) => void;
  onNewTab: () => void;
}

interface TabsMenuProps extends TabActions {
  compact?: boolean;
}

/** Popover listing all open tabs with full title, host, isolated mark and quick actions. */
export function BrowserTabsMenu({ tabs, onSelect, onClose, onCloseOthers, onNewTab, compact = false }: TabsMenuProps) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (tabs.length <= 1) setOpen(false);
  }, [tabs.length]);

  const active = tabs.find((tab) => tab.active) ?? tabs[0];
  const ChevronDownIcon = ui.icon('chevron-down');
  const CheckIcon = ui.icon('check');
  const LockIcon = ui.icon('lock');
  const CloseIcon = ui.icon('x');
  const PlusIcon = ui.icon('plus');

  if (!ui.Popover) {
    return (
      <ui.Tip label={m.newTab}>
        <ui.Button variant="ghost" size="icon-xs" aria-label={m.newTab} onClick={onNewTab}>
          <PlusIcon className="size-4" />
        </ui.Button>
      </ui.Tip>
    );
  }

  const trigger = (
    <button
      type="button"
      aria-label={m.allTabs}
      className={compact
        ? 'inline-flex h-7 shrink-0 items-center gap-0.5 rounded-control border border-line-strong bg-subtle px-1.5 text-xs font-medium tabular-nums text-fg-2 transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus'
        : 'inline-flex h-6 shrink-0 items-center gap-0.5 rounded-control px-1.5 text-2xs font-medium tabular-nums text-fg-3 transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus'}
    >
      <span>{tabs.length}</span>
      <ChevronDownIcon className="size-3 text-fg-4" />
    </button>
  );

  return (
    <ui.Popover open={open} onOpenChange={setOpen} align="end" side="bottom" tip={m.allTabs} trigger={trigger} className="w-72">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="text-xs font-medium tabular-nums text-fg-2">{m.tabsCount(tabs.length)}</span>
        <div className="flex items-center gap-1">
          {tabs.length > 1 && active && (
            <ui.Button
              variant="quiet"
              size="xs"
              onClick={() => { onCloseOthers(active.id); setOpen(false); }}
            >
              {m.closeOthers}
            </ui.Button>
          )}
          <ui.Tip label={m.newTab}>
            <ui.Button
              variant="ghost"
              size="icon-xs"
              aria-label={m.newTab}
              onClick={() => { onNewTab(); setOpen(false); }}
            >
              <PlusIcon className="size-3.5" />
            </ui.Button>
          </ui.Tip>
        </div>
      </div>
      <div role="listbox" aria-label={m.tabs} className="max-h-72 overflow-y-auto p-1">
        {tabs.map((tab) => {
          const title = tabLabel(tab, m.untitled);
          const host = hostOf(tab.url);
          return (
            <div
              key={tab.id}
              role="option"
              aria-selected={tab.active}
              onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(tab.id); } }}
              className={`group flex items-center gap-1 rounded-control px-1.5 py-1 transition-colors ${tab.active ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg'}`}
            >
              <button
                type="button"
                onClick={() => { onSelect(tab.id); setOpen(false); }}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-control text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
              >
                <span className="grid size-3.5 shrink-0 place-items-center text-fg">
                  {tab.active && <CheckIcon className="size-3.5" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    {tab.isolated === true && (
                      <span className="flex shrink-0 items-center" role="img" aria-label={m.isolatedTab}>
                        <LockIcon className="size-3 text-fg-4" />
                      </span>
                    )}
                    <span className={`min-w-0 flex-1 truncate text-xs ${tab.active ? 'font-medium text-fg' : 'text-fg-2 group-hover:text-fg'}`}>
                      {title}
                    </span>
                  </span>
                  {host && host !== title && (
                    <span className="block truncate text-2xs text-fg-3">{host}</span>
                  )}
                </span>
              </button>
              <button
                type="button"
                aria-label={m.closeTab}
                onClick={(event) => { event.stopPropagation(); onClose(tab.id); }}
                className={`grid size-5 shrink-0 place-items-center rounded text-fg-3 transition-opacity hover:bg-active hover:text-fg ${tab.active ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 no-hover:opacity-100'}`}
              >
                <CloseIcon className="size-3" />
              </button>
            </div>
          );
        })}
      </div>
    </ui.Popover>
  );
}

/** Wide-mode horizontal tab strip placed above the address bar with equal-flex compression and overflow controls. */
export function BrowserTabStrip({ tabs, onSelect, onClose, onCloseOthers, onNewTab }: TabActions) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const scroller = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });

  const activeId = tabs.find((tab) => tab.active)?.id;

  const updateFade = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useLayoutEffect(() => {
    updateFade();
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateFade);
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateFade, tabs.length]);

  useEffect(() => {
    if (!activeId) return;
    const node = tabRefs.current.get(activeId);
    node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateFade();
  }, [activeId, tabs.length, updateFade]);

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    const el = scroller.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
      updateFade();
    }
  };

  const maskStyle: CSSProperties | undefined = fade.left || fade.right
    ? {
        maskImage: `linear-gradient(to right, ${fade.left ? `transparent, black ${EDGE_FADE_PX}px` : 'black 0'}, ${fade.right ? `black calc(100% - ${EDGE_FADE_PX}px), transparent` : 'black 100%'})`,
        WebkitMaskImage: `linear-gradient(to right, ${fade.left ? `transparent, black ${EDGE_FADE_PX}px` : 'black 0'}, ${fade.right ? `black calc(100% - ${EDGE_FADE_PX}px), transparent` : 'black 100%'})`,
      }
    : undefined;

  const CloseIcon = ui.icon('x');
  const PlusIcon = ui.icon('plus');
  const LockIcon = ui.icon('lock');

  return (
    <div className="flex h-8 shrink-0 items-center border-b border-line bg-subtle px-1.5">
      <div
        ref={scroller}
        role="tablist"
        aria-label={m.tabs}
        onScroll={updateFade}
        onWheel={onWheel}
        style={maskStyle}
        className="flex min-w-0 flex-1 items-center overflow-x-auto scrollbar-none py-1"
      >
        {tabs.map((tab, index) => {
          const prev = tabs[index - 1];
          const showDivider = index > 0 && !tab.active && !prev?.active;
          const title = tabLabel(tab, m.untitled);
          const host = hostOf(tab.url);
          const baseTip = host && host !== title ? `${title} · ${host}` : (tab.url || title);
          const tip = tab.isolated === true ? `${baseTip} · ${m.isolatedTab}` : baseTip;

          return (
            <div
              key={tab.id}
              ref={(node) => {
                if (node) tabRefs.current.set(tab.id, node);
                else tabRefs.current.delete(tab.id);
              }}
              className="flex min-w-24 max-w-48 flex-1 basis-0 items-center"
            >
              {showDivider && <span aria-hidden className="h-3.5 w-px shrink-0 bg-line-strong/60" />}
              <div
                onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(tab.id); } }}
                className={`group relative flex h-6 min-w-0 flex-1 items-center rounded-control text-xs transition-colors ${
                  tab.active
                    ? 'border border-line-strong bg-popover text-fg font-medium shadow-soft'
                    : 'mx-0.5 border border-transparent text-fg-3 hover:bg-hover hover:text-fg'
                }`}
              >
                <ui.Tip label={tip}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab.active}
                    onClick={() => onSelect(tab.id)}
                    className={`flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-control pl-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ${
                      tab.active ? 'pr-6' : 'pr-2.5 group-hover:pr-6 group-focus-within:pr-6'
                    }`}
                  >
                    {tab.isolated === true && (
                      <LockIcon className="size-3 shrink-0 text-fg-4" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                  </button>
                </ui.Tip>
                <button
                  type="button"
                  aria-label={m.closeTab}
                  onClick={(event) => { event.stopPropagation(); onClose(tab.id); }}
                  className={`absolute right-1 top-1/2 grid size-4 -translate-y-1/2 place-items-center rounded text-fg-3 transition-opacity hover:bg-active hover:text-fg ${
                    tab.active
                      ? 'opacity-100'
                      : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
                  }`}
                >
                  <CloseIcon className="size-3" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="ml-1 flex shrink-0 items-center gap-0.5 border-l border-line pl-1">
        <ui.Tip label={m.newTab}>
          <ui.Button variant="ghost" size="icon-xs" aria-label={m.newTab} onClick={onNewTab}>
            <PlusIcon className="size-3.5" />
          </ui.Button>
        </ui.Tip>
        <BrowserTabsMenu tabs={tabs} onSelect={onSelect} onClose={onClose} onCloseOthers={onCloseOthers} onNewTab={onNewTab} />
      </div>
    </div>
  );
}
