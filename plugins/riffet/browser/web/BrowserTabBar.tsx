import { useState } from 'react';
import { Icon, useMessages, usePluginHost } from '@riffet/plugin-web';
import type { BrowserLiveClientMessage, BrowserSite, BrowserTab } from '../protocol';
import { BrowserSiteIcon, hostOf } from './BrowserSiteIcon';
import { catalogs } from './messages';

export type BrowserToolbarSize = 'full' | 'compact' | 'minimal';

interface Props {
  canTakeOver: boolean;
  toolbar: BrowserToolbarSize;
  tabs: readonly BrowserTab[];
  icons: ReadonlyMap<string, BrowserSite>;
  overlay: boolean;
  send: (message: BrowserLiveClientMessage) => void;
  onClosed?: () => void;
}

const command = 'h-8 w-full justify-start gap-2 rounded-menu-item px-2 text-sm font-normal touch-target:min-h-11';

export function BrowserTabsMenu({ canTakeOver, toolbar, tabs, icons, send, overlay, onClosed }: Props) {
  const m = useMessages(catalogs);
  const { ui } = usePluginHost();
  const [open, setOpen] = useState(false);
  const active = tabs.find(tab => tab.active);
  const add = () => { setOpen(false); send({ type: 'newTab' }); };
  const close = (tab: string) => {
    if (tabs.length <= 1) setOpen(false);
    send({ type: 'close', tab });
  };
  if (!tabs.length || !ui.Popover) {
    return (
      <ui.Tip label={m.newTab}>
        <ui.Button variant="quiet" size="icon-sm" aria-label={m.newTab} onClick={add}>
          <Icon name="file-plus" className="size-4" />
        </ui.Button>
      </ui.Tip>
    );
  }

  return (
    <ui.Popover open={open} onOpenChange={setOpen} align="end" side="bottom" tip={m.allTabs} className="w-60 p-1"
      trigger={
        <ui.Button variant="quiet" size="sm" aria-label={m.allTabs} aria-description={m.tabsCount(tabs.length)}
          className="gap-1 px-1.5 text-xs font-normal tabular-nums">
          {tabs.length}<Icon name="chevron-down" className="size-3.5" />
        </ui.Button>
      }>
      <div role="group" aria-label={m.tabs} className="max-h-60 overflow-y-auto"
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-page]'));
          const index = buttons.indexOf(event.target as HTMLButtonElement);
          event.preventDefault();
          buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
        }}>
        {tabs.map(tab => {
          const host = hostOf(tab.url);
          const title = tab.title.trim() || host || m.start;
          return (
            <div key={tab.id} className="group flex items-center gap-1 rounded-menu-item pr-1 hover:bg-hover focus-within:bg-hover"
              onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(tab.id); } }}>
              <ui.Button data-page aria-pressed={tab.active} variant="ghost"
                className="h-auto min-h-9 min-w-0 flex-1 justify-start gap-2 rounded-menu-item px-2 py-1.5 text-left text-xs font-normal hover:bg-transparent"
                onKeyDown={event => {
                  if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); close(tab.id); }
                }}
                onClick={() => { send({ type: 'select', tab: tab.id }); setOpen(false); }}>
                {tab.isolated
                  ? <><Icon name="lock" className="size-4 text-fg-3" /><span className="sr-only">{m.isolatedTab}</span></>
                  : <BrowserSiteIcon site={tab.canSave ? icons.get(tab.url) : undefined} variant="tab" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-fg">{title}</span>
                  {host && host !== title && <span className="block truncate text-2xs text-fg-3">{host}</span>}
                </span>
                {tab.active && <Icon name="check" className="size-3.5" />}
              </ui.Button>
              <ui.Tip label={m.closeTab}>
                <ui.Button size="icon-xs" variant="quiet" aria-label={m.closeTab} onClick={() => close(tab.id)}>
                  <Icon name="x" />
                </ui.Button>
              </ui.Tip>
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex flex-col edge-t pt-1">
        <ui.Button variant="ghost" className={command} onClick={add}><Icon name="plus" />{m.newTab}</ui.Button>
        {canTakeOver && <ui.Button variant="ghost" className={command} onClick={() => { setOpen(false); send({ type: 'takeOver' }); }}>
          <Icon name="pause" />{m.takeOver}
        </ui.Button>}
        {onClosed && (
          <ui.Button variant="ghost" className={command} onClick={() => { setOpen(false); onClosed(); }}>
            <Icon name="rotate-ccw" />{m.closed}
          </ui.Button>
        )}
        {active && tabs.length > 1 && (
          <ui.Button variant="ghost" className={command} onClick={() => {
            setOpen(false);
            for (const tab of tabs) if (tab.id !== active.id) close(tab.id);
          }}><Icon name="copy-x" />{m.closeOthers}</ui.Button>
        )}
      </div>
      {active && toolbar !== 'full' && (
        <div className="mt-1 flex flex-col edge-t pt-1">
          {toolbar === 'minimal' && (
            <ui.Button variant="ghost" className={command} disabled={overlay} onClick={() => { setOpen(false); send({ type: 'forward' }); }}>
              <Icon name="chevron-right" />{m.forward}
            </ui.Button>
          )}
          <ui.Button variant="ghost" className={command} disabled={overlay || active.url === 'about:blank'} onClick={() => { setOpen(false); send({ type: 'reload' }); }}>
            <Icon name="refresh-cw" />{m.reload}
          </ui.Button>
        </div>
      )}
    </ui.Popover>
  );
}
