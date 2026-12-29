import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BROWSER_PLUGIN_BUDGET } from '@contracts';
import { EmptyState, Icon, useMessages, usePluginHost } from '@riffet/plugin-web';
import type { BrowserLibrary, BrowserLiveClientMessage, BrowserVisit } from '../protocol';
import { BrowserBookmarks } from './BrowserBookmarks';
import { BrowserSiteIcon, hostOf } from './BrowserSiteIcon';
import { catalogs } from './messages';

type Mode = 'start' | 'history' | 'closed';
interface StartProps {
  library: BrowserLibrary;
  send(message: BrowserLiveClientMessage): void;
  mode: Mode;
  setMode(mode: Mode): void;
}

const column = 'mx-auto w-full max-w-154 px-4.5 pb-6 pt-5 @min-[501px]:px-7 @min-[501px]:pb-8 @min-[501px]:pt-9 [@container(height<22rem)]:pt-2';
const action = 'h-7.5 gap-1 px-2 text-xs font-normal touch-target:min-h-11';

function Visits({ mode, items, send }: Pick<StartProps, 'mode' | 'send'> & { items: BrowserVisit[] }) {
  const { ui, locale, navigation } = usePluginHost();
  const m = useMessages(catalogs);
  const start = mode === 'start';
  const closed = mode === 'closed';
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }), [locale]);
  const time = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }), [locale]);
  const now = new Date();
  const today = date.format(now);
  const yesterday = date.format(now.setDate(now.getDate() - 1));
  let lastDay = '';

  return items.map(visit => {
    const { url, title, at, sessionId, sessionTitle } = visit;
    const day = date.format(at);
    const newDay = lastDay !== day;
    lastDay = day;
    const host = hostOf(url);
    const source = !start && !closed && sessionId;
    return (
      <div key={url}>
        {mode === 'history' && newDay && (
          <h4 className="px-2.5 pb-1 pt-5 text-xs font-medium text-fg-3">{day === today ? m.today : day === yesterday ? m.yesterday : day}</h4>
        )}
        <div className="group/row flex min-w-0 items-center rounded-control hover:bg-hover">
          <ui.Tip label={<span className="line-clamp-3 break-all">{url}</span>}>
            <ui.Button variant="ghost" className="h-11 min-w-0 flex-1 justify-start gap-2 px-2.5 text-left text-sm font-normal hover:bg-transparent @min-[501px]:gap-3"
              onClick={() => send({ type: closed ? 'restore' : 'navigate', url })}>
              <span className="grid size-5 shrink-0 place-items-center"><BrowserSiteIcon site={visit} /></span>
              <span className="min-w-0 flex-1 truncate text-fg">{title || host}</span>
              <span className="hidden w-1/4 truncate text-xs text-fg-3 @min-[501px]:block">{source ? sessionTitle : host}</span>
              <time className="w-11 shrink-0 text-right text-xs tabular-nums text-fg-3" dateTime={new Date(at).toISOString()}>
                {mode !== 'history' && day !== today ? shortDate.format(at) : time.format(at)}
              </time>
              {closed && <span aria-label={m.restore} role="img"><Icon name="rotate-ccw" className="size-4" /></span>}
            </ui.Button>
          </ui.Tip>
          {mode === 'history' && (
            <span className="w-7 shrink-0">
              {source && (
                <ui.Tip label={sessionTitle || m.openSession}>
                  <ui.Button variant="quiet" size="icon-sm" aria-label={m.openSession} onClick={() => navigation.openSession(source)}>
                    <Icon name="messages-square" className="size-4" />
                  </ui.Button>
                </ui.Tip>
              )}
            </span>
          )}
          {!start && (
            <ui.Tip label={m.forget}>
              <ui.Button variant="quiet" size="icon-xs" aria-label={m.forget} onClick={() => send({ type: 'forget', url })}
                className="pointer-events-none mr-1 opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100">
                <Icon name="x" className="size-3.5" />
              </ui.Button>
            </ui.Tip>
          )}
        </div>
      </div>
    );
  });
}

function History({ library, send, mode, setMode }: StartProps & { mode: 'history' | 'closed' }) {
  const { ui, dialogs } = usePluginHost();
  const m = useMessages(catalogs);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const section = useRef<HTMLElement>(null);
  const entries = library[mode];
  const closed = mode === 'closed';
  const results = useMemo(() => {
    if (!query.trim()) return entries;
    const words = query.trim().toLowerCase().split(/\s+/);
    return entries.filter(item => {
      const text = `${item.title} ${item.url} ${item.sessionTitle ?? ''}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
  }, [entries, query]);
  const size = BROWSER_PLUGIN_BUDGET.historyPageSize;
  const pages = Math.ceil(results.length / size);
  const current = Math.min(page, Math.max(0, pages - 1));
  const clear = async () => {
    if (await dialogs?.confirm({ title: m.clearTitle, description: m.clearDetail, confirmLabel: m.clear, destructive: true })) {
      send({ type: 'clearHistory' });
    }
  };
  function search(value: string) { setQuery(value); setPage(0); }

  // Escape belongs to the active history view, also when it was opened via a toolbar menu.
  useLayoutEffect(() => { section.current?.focus({ preventScroll: true }); }, []);
  return (
    <section ref={section} tabIndex={-1} className={`${column} flex h-full flex-col gap-3 outline-none`}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (query) search(''); else setMode('start');
      }}>
      <div className="flex min-h-7.5 flex-wrap items-center gap-1">
        <h3 className="mr-auto text-base font-semibold text-fg">{closed ? m.closed : m.history}</h3>
        {dialogs && (library.history.length > 0 || library.closed.length > 0) && (
          <ui.Tip label={m.clearTitle}>
            <ui.Button size="icon-sm" variant="quiet" aria-label={m.clearTitle} onClick={() => void clear()}>
              <Icon name="trash-2" className="size-4" />
            </ui.Button>
          </ui.Tip>
        )}
        <ui.Button variant="quiet" size="xs" className={action} onClick={() => setMode(closed ? 'history' : 'closed')}>
          {closed ? m.history : m.closed}
        </ui.Button>
        <ui.Button variant="quiet" size="xs" className={action} onClick={() => setMode('start')}>{m.done}</ui.Button>
      </div>
      <div className="relative">
        <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-3" />
        <ui.Input type="text" value={query} placeholder={m.search} aria-label={m.search} autoComplete="off"
          className="h-9 border-line bg-subtle pl-8 pr-8" onChange={event => search(event.target.value)} />
        {query && <ui.Button size="icon-xs" variant="quiet" className="absolute right-1 top-1/2 -translate-y-1/2" aria-label={m.clearSearch} onClick={() => search('')}><Icon name="x" /></ui.Button>}
      </div>
      <div className="-mx-2.5 -mt-2 min-h-0 flex-1 overflow-y-auto" key={`${query}-${current}`}>
        {results.length
          ? <Visits mode={mode} items={results.slice(current * size, (current + 1) * size)} send={send} />
          : <EmptyState title={query.trim() ? m.noMatch : closed ? m.noClosed : m.noHistory} />}
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-center gap-2 text-xs tabular-nums text-fg-3">
          <ui.Button size="icon-sm" variant="quiet" aria-label={m.previous} disabled={!current} onClick={() => setPage(current - 1)}>
            <Icon name="chevron-right" className="size-4 rotate-180" />
          </ui.Button>
          {current + 1} / {pages}
          <ui.Button size="icon-sm" variant="quiet" aria-label={m.next} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
            <Icon name="chevron-right" className="size-4" />
          </ui.Button>
        </div>
      )}
    </section>
  );
}

export const BrowserStart = memo(function BrowserStart({ library, send, mode, setMode }: StartProps) {
  const { ui } = usePluginHost();
  const m = useMessages(catalogs);
  return (
    <div className="@container-size h-full min-w-0 flex-1 overflow-y-auto bg-bg">
      {mode !== 'start' ? <History key={mode} mode={mode} library={library} send={send} setMode={setMode} /> : (
        <div className={`${column} flex flex-col gap-4 @min-[501px]:gap-7.5 [@container(height<22rem)]:gap-2`}>
          <BrowserBookmarks sites={library.bookmarks} send={send} />
          {library.history.length > 0 && (
            <section>
              <div className="flex min-h-7.5 items-center justify-between">
                <h3 className="text-base font-semibold text-fg">{m.recent}</h3>
                <ui.Button variant="quiet" size="xs" className={action} aria-label={m.history} onClick={() => setMode('history')}>
                  {m.all}<Icon name="chevron-right" className="size-3.5" />
                </ui.Button>
              </div>
              <div className="-mx-2.5 mt-1.5">
                <Visits mode="start" items={library.history.slice(0, BROWSER_PLUGIN_BUDGET.recentSites)} send={send} />
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
});
