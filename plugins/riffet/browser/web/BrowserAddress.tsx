import { useId, useMemo, useRef, useState } from 'react';
import { BROWSER_PLUGIN_BUDGET } from '@contracts';
import { Icon, useMessages, usePluginHost } from '@riffet/plugin-web';
import type { BrowserLibrary, BrowserLiveClientMessage, BrowserSite, BrowserTab } from '../protocol';
import { BrowserSiteIcon, hostOf } from './BrowserSiteIcon';
import { catalogs } from './messages';

interface Suggestion extends BrowserSite {
  tab?: string;
  bookmark?: boolean;
}

/** A page that is open and bookmarked is still one result, with switching preferred over navigating. */
function suggestions(query: string, tabs: BrowserTab[], library: BrowserLibrary): Suggestion[] {
  const words = query.toLowerCase().split(/\s+/);
  const found = new Map<string, Suggestion>();
  const activeUrl = tabs.find(tab => tab.active)?.url;
  function add(site: BrowserSite, extra: Partial<Suggestion>) {
    if (site.url === activeUrl || found.has(site.url)) return;
    const text = `${site.title} ${site.url}`.toLowerCase();
    if (words.every(word => text.includes(word))) found.set(site.url, { ...site, ...extra });
  }
  for (const tab of tabs) {
    if (!tab.active && !tab.isolated && tab.canSave) add(tab, { tab: tab.id });
  }
  for (const site of library.bookmarks) add(site, { bookmark: true });
  for (const visit of library.history) {
    if (found.size >= BROWSER_PLUGIN_BUDGET.suggestions) break;
    add(visit, {});
  }
  return [...found.values()].slice(0, BROWSER_PLUGIN_BUDGET.suggestions);
}

export function BrowserAddress({ active, tabs, library, icons, installed, send }: {
  active?: BrowserTab;
  tabs: BrowserTab[];
  library?: BrowserLibrary;
  icons: ReadonlyMap<string, BrowserSite>;
  installed: boolean;
  send(message: BrowserLiveClientMessage): void;
}) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  const list = useId();
  const [draft, setDraft] = useState<string>();
  const [selectedUrl, setSelectedUrl] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const url = active?.url === 'about:blank' ? '' : active?.url ?? '';
  const site = active?.canSave && !active.isolated && draft === undefined ? icons.get(url) : undefined;
  const query = draft?.trim();
  const options = useMemo(() => query !== undefined && library ? suggestions(query, tabs, library) : [], [query, tabs, library]);
  const selected = options.findIndex(item => item.url === selectedUrl);
  const keyword = library && query && query !== url && query.toLowerCase() !== 'localhost' && !/[.:/]/.test(query);
  const showStar = library && active?.canSave && (draft === undefined || draft === url);
  const saved = library?.bookmarks.some(site => site.url === url);
  const toggleLabel = saved ? m.unbookmark : m.bookmark;

  function open(option?: Suggestion) {
    const target = option?.url ?? query;
    if (option?.tab) send({ type: 'select', tab: option.tab });
    else if (target) send({ type: 'navigate', url: target });
    input.current?.blur();
  }

  return (
    <form className="mx-0.5 min-w-0 flex-1 @min-[501px]/browser:mx-1.5"
      onSubmit={event => {
        event.preventDefault();
        // A local search with no matches must not turn into a request to a new host.
        if (keyword && !options.length) { input.current?.select(); return; }
        open(options[selected] ?? (keyword ? options[0] : undefined));
      }}>
      <div className="relative">
        <span className={`pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-3 ${site ? 'block' : 'hidden @min-[355px]/browser:block'}`}>
          {url && draft === undefined
            ? <BrowserSiteIcon site={site} variant="tab" />
            : <Icon name="search" className="size-4" />}
        </span>
        <ui.Input
          ref={input} aria-label={m.address} placeholder={library ? m.addressHint : m.address}
          autoComplete="off" spellCheck={false} autoCapitalize="none" inputMode="url"
          role="combobox" aria-autocomplete="list" aria-expanded={!!options.length}
          aria-controls={options.length ? list : undefined}
          aria-activedescendant={selected >= 0 ? `${list}-${selected}` : undefined}
          value={draft ?? url} disabled={!installed}
          onFocus={event => { setDraft(url); event.currentTarget.select(); }}
          onBlur={() => { setDraft(undefined); setSelectedUrl(undefined); }}
          onChange={event => { setDraft(event.target.value); setSelectedUrl(undefined); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.stopPropagation();
              event.currentTarget.blur();
            }
            if (!options.length || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
            event.preventDefault();
            const next = event.key === 'ArrowDown' ? (selected + 1) % options.length : selected <= 0 ? options.length - 1 : selected - 1;
            setSelectedUrl(options[next]?.url);
            document.getElementById(`${list}-${next}`)?.scrollIntoView({ block: 'nearest' });
          }}
          className={`h-8 w-full border-line bg-bg text-sm placeholder:text-fg-3 @min-[355px]/browser:pl-8 ${showStar ? 'pr-9' : ''} ${url && draft === undefined ? 'text-transparent' : ''}`}
        />
        {url && draft === undefined && (
          <span aria-hidden className={`pointer-events-none absolute top-1/2 -translate-y-1/2 truncate text-sm text-fg ${site ? 'left-8' : 'left-2.5 @min-[355px]/browser:left-8'} ${showStar ? 'right-9' : 'right-2.5'}`}>
            {hostOf(url)}
          </span>
        )}
        {showStar && (
          <ui.Tip label={toggleLabel}>
            <ui.Button type="button" variant="quiet" size="icon-sm" aria-label={toggleLabel} aria-pressed={saved}
              className="absolute right-1 top-1/2 -translate-y-1/2"
              onClick={() => send(saved ? { type: 'unbookmark', url } : { type: 'bookmark', url, title: active.title || hostOf(url) })}>
              <Icon name={saved ? 'star-filled' : 'star'} className={saved ? 'size-4 text-warning' : 'size-4'} />
            </ui.Button>
          </ui.Tip>
        )}
      </div>
      {options.length > 0 && (
        <div role="listbox" id={list} aria-label={m.address}
          className="absolute inset-x-1.5 top-full z-(--z-menu) max-h-60 overflow-y-auto rounded-menu border border-line bg-popover p-1 text-fg shadow-pop @min-[501px]/browser:inset-x-3">
          {options.map((item, index) => (
            <ui.Button variant="ghost" role="option" type="button" tabIndex={-1} key={item.url} id={`${list}-${index}`}
              aria-selected={selected === index}
              onMouseDown={event => event.preventDefault()} onClick={() => open(item)}
              className="h-10 w-full min-w-0 justify-start gap-2.5 rounded-menu-item px-2.5 text-left text-sm font-normal aria-selected:bg-accent-soft touch-target:min-h-11">
              <BrowserSiteIcon site={icons.get(item.url) ?? item} />
              <span className="min-w-0 flex-1 truncate text-fg">{item.title || hostOf(item.url)}</span>
              <span className="hidden w-1/4 truncate text-xs text-fg-3 @min-[501px]/browser:block">{hostOf(item.url)}</span>
              <span className="flex w-14 shrink-0 justify-end text-xs text-fg-3">
                {item.tab ? m.switchTab : <Icon name={item.bookmark ? 'star' : 'history'} className="size-4" />}
              </span>
            </ui.Button>
          ))}
        </div>
      )}
    </form>
  );
}
