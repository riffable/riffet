import { memo, useState, type DragEvent } from 'react';
import { BROWSER_PLUGIN_BUDGET } from '@contracts';
import { Field, Icon, useMessages, usePluginHost, type MenuEntry } from '@riffet/plugin-web';
import type { BrowserLiveClientMessage, BrowserSite } from '../protocol';
import { BrowserSiteIcon, hostOf } from './BrowserSiteIcon';
import { catalogs } from './messages';

type Send = (message: BrowserLiveClientMessage) => void;

function BookmarkForm({ site, send, close }: { site?: BrowserSite; send: Send; close(): void }) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  return (
    <form className="flex flex-col gap-3 p-3.5" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const url = site?.url ?? String(values.get('url') ?? '').trim();
      const title = String(values.get('title') ?? '').trim();
      if (!url || (site && !title)) return;
      send({ type: 'bookmark', url, title });
      close();
    }}>
      <h3 className="text-base font-semibold">{site ? m.editBookmarks : m.bookmark}</h3>
      <Field label={m.name}>
        <ui.Input name="title" defaultValue={site?.title} required={!!site} autoComplete="off" maxLength={BROWSER_PLUGIN_BUDGET.titleChars} />
      </Field>
      <Field label={m.address}>
        <ui.Input name="url" required readOnly={!!site} defaultValue={site?.url} autoComplete="off" placeholder="https://example.com"
          inputMode="url" autoCapitalize="none" spellCheck={false} maxLength={BROWSER_PLUGIN_BUDGET.urlChars} />
      </Field>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {site && <ui.Button variant="danger-ghost" size="xs" className="mr-auto" onClick={() => {
          send({ type: 'unbookmark', url: site.url });
          close();
        }}>{m.unbookmark}</ui.Button>}
        <ui.Button variant="quiet" size="sm" onClick={close}>{m.cancel}</ui.Button>
        <ui.Button type="submit" variant="primary" size="sm">{m.save}</ui.Button>
      </div>
    </form>
  );
}

const tile = 'group/tile h-auto w-full min-w-0 flex-col gap-1.5 rounded-card px-1 pb-1.5 pt-2 text-xs font-normal text-fg @min-[501px]:gap-2';
const art = 'grid size-10.5 place-items-center rounded-card-row duration-[var(--duration-fast)] ease-[var(--ease-standard)] motion-safe:transition-transform motion-safe:group-hover/tile:-translate-y-0.5 @min-[501px]:size-12';
const reveal = 'pointer-events-none opacity-0 transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 no-hover:hidden';

export const BrowserBookmarks = memo(function BrowserBookmarks({ sites, send }: { sites: BrowserSite[]; send: Send }) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  const [editor, setEditor] = useState<'list' | 'new' | 'add' | BrowserSite>();
  const [menu, setMenu] = useState<{ x: number; y: number; url: string }>();
  const [dragging, setDragging] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const close = () => setEditor(undefined);
  const move = (url: string, target?: BrowserSite) => send({ type: 'moveBookmark', url, before: target?.url });
  const over = (event: DragEvent, site?: BrowserSite) => {
    if (!dragging) return;
    event.preventDefault();
    setHovered(site?.url);
  };
  const drop = (event: DragEvent, target?: BrowserSite) => {
    event.preventDefault();
    if (dragging && dragging !== target?.url) {
      // Move into the target's slot, accounting for the gap left by the source.
      const from = sites.findIndex(item => item.url === dragging);
      const to = target ? sites.indexOf(target) : sites.length;
      if (from >= 0) move(dragging, sites[to > from ? to + 1 : to]);
    }
    setDragging(undefined);
    setHovered(undefined);
  };
  function entries(index: number): MenuEntry[] {
    const site = sites[index];
    if (!site) return [];
    return [
      { kind: 'item', label: m.rename, onSelect: () => setEditor(site) },
      { kind: 'item', label: m.moveEarlier, disabled: index === 0, onSelect: () => move(site.url, sites[index - 1]) },
      { kind: 'item', label: m.moveLater, disabled: index === sites.length - 1, onSelect: () => move(site.url, sites[index + 2]) },
      { kind: 'separator' },
      { kind: 'item', label: m.unbookmark, danger: true, onSelect: () => send({ type: 'unbookmark', url: site.url }) },
    ];
  }

  return (
    <section>
      <div className="flex min-h-7.5 items-center justify-between">
        <h3 className="text-base font-semibold text-fg">{m.bookmarks}</h3>
        {sites.length > 0 && ui.Popover && (
          <ui.Popover open={!!editor && editor !== 'add'} onOpenChange={open => setEditor(open ? 'list' : undefined)}
            align="end" className="w-80" trigger={
              <ui.Button size="xs" variant="quiet" className="h-7.5 text-xs font-normal touch-target:min-h-11">{m.edit}</ui.Button>
            }>
            {editor === 'list' ? (
              <div className="p-1">
                <h3 className="px-2.5 pb-1 pt-2 text-xs text-fg-3">{m.editBookmarks}</h3>
                <div className="max-h-64 overflow-y-auto">
                  {sites.map((site, index) => (
                    <div className="flex items-center gap-1" key={site.url}>
                      <ui.Button variant="ghost" className="h-10 min-w-0 flex-1 justify-start gap-2.5 rounded-menu-item px-2.5 font-normal touch-target:min-h-11"
                        onClick={() => setEditor(site)}>
                        <BrowserSiteIcon site={site} />
                        <span className="min-w-0 flex-1 truncate text-left">{site.title || hostOf(site.url)}</span>
                        <Icon name="pencil-line" className="size-3.5 text-fg-3" />
                      </ui.Button>
                      {ui.Menu && <ui.Menu entries={entries(index)} align="end" tip={m.more} trigger={
                        <ui.Button size="icon-sm" variant="quiet" aria-label={m.more}><Icon name="ellipsis" /></ui.Button>
                      } />}
                    </div>
                  ))}
                </div>
                <div className="mt-1 border-t border-line pt-1">
                  <ui.Button size="sm" variant="quiet" onClick={() => setEditor('new')}><Icon name="plus" />{m.bookmark}</ui.Button>
                </div>
              </div>
            ) : <BookmarkForm site={typeof editor === 'object' ? editor : undefined} close={close} send={send} />}
          </ui.Popover>
        )}
      </div>
      <div className="-mx-1 mt-2 grid grid-cols-3 gap-x-0.5 gap-y-1.5 @min-[501px]:grid-cols-6">
        {sites.map((site, index) => (
          <div key={site.url}
            className={`group/row relative min-w-0 rounded-card ${dragging === site.url ? 'opacity-50' : hovered === site.url ? 'ring-2 ring-focus' : ''}`}
            onContextMenu={event => {
              if (!ui.ContextMenu) return;
              event.preventDefault();
              setMenu({ url: site.url, x: event.clientX, y: event.clientY });
            }}
            onDragOver={event => over(event, site)} onDrop={event => drop(event, site)}>
            <ui.Tip label={<span className="line-clamp-3 break-all">{site.url}</span>}>
              <ui.Button draggable variant="ghost" className={tile}
                onDragStart={event => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('application/x-riffet-bookmark', 'move');
                  setDragging(site.url);
                }}
                onDragEnd={() => { setDragging(undefined); setHovered(undefined); }}
                onClick={() => send({ type: 'navigate', url: site.url })}>
                <span className={`${art} bg-elevated shadow-soft ring-1 ring-line`}><BrowserSiteIcon site={site} variant="bookmark" /></span>
                <span className="w-full truncate">{site.title || hostOf(site.url)}</span>
              </ui.Button>
            </ui.Tip>
            {ui.Menu && (
              <ui.Menu entries={entries(index)} tip={m.more} align="end" trigger={
                <ui.Button aria-label={m.more} size="icon-xs" variant="quiet" className={`absolute right-0 top-0 ${reveal}`}>
                  <Icon name="ellipsis" className="size-3.5" />
                </ui.Button>
              } />
            )}
          </div>
        ))}
        {ui.Popover && (
          <ui.Popover open={editor === 'add'} onOpenChange={open => setEditor(open ? 'add' : undefined)} align="start" className="w-80" trigger={
            <ui.Button variant="quiet" className={tile} aria-label={m.bookmark}
              onDragOver={event => over(event)} onDrop={event => drop(event)}>
              <span className={`${art} border border-dashed border-line-strong bg-subtle text-fg-3`}><Icon name="plus" className="size-5" /></span>
              {m.add}
            </ui.Button>
          }>
            <BookmarkForm send={send} close={close} />
          </ui.Popover>
        )}
      </div>
      {menu && ui.ContextMenu && (
        <ui.ContextMenu at={menu} entries={entries(sites.findIndex(site => site.url === menu.url))} onClose={() => setMenu(undefined)} />
      )}
    </section>
  );
});
