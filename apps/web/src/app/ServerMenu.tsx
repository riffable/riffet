import { useLingui } from '@lingui/react/macro';
import { IconCheck, IconGlobe, IconHardDrive, IconLink } from '@/components/icons';
import { StatusDot } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { formatServerPlatform, type HomeServerOption, useHomeServerOptions } from './useServerLabel';

export function ServerMenuItems({ serverOptions, activeServerId, onSelectServer, onOpenLinksSettings, browse }: {
  serverOptions: readonly HomeServerOption[];
  activeServerId: string;
  onSelectServer?: (id: string) => void;
  onOpenLinksSettings?: () => void;
  browse?: boolean;
}) {
  const { t } = useLingui();
  return <>
    {serverOptions.map((item) => {
      const subtitle = item.note || [item.alias && item.alias !== item.name ? item.alias : '', formatServerPlatform(item.platform)].filter(Boolean).join(' · ');
      return (
        <DropdownMenuItem key={item.id || 'self'} disabled={!browse && !item.usable} onSelect={() => onSelectServer?.(item.id)}>
          <span className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2">
            <StatusDot tone={item.usable ? 'success' : 'idle'} />
            <span className="truncate">{item.name}</span>
            {!item.reason && subtitle && <span className="col-start-2 truncate text-2xs text-fg-4">{subtitle}</span>}
          </span>
          {item.reason && <span className="shrink-0 text-2xs text-fg-3">{item.reason}</span>}
          <span className="grid size-4 shrink-0 place-items-center">{item.id === activeServerId && <IconCheck className="size-4 text-fg" />}</span>
        </DropdownMenuItem>
      );
    })}
    {onOpenLinksSettings && <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onOpenLinksSettings}>
        <IconLink className="size-4 text-fg-3" />
        <span>{t`管理互联…`}</span>
      </DropdownMenuItem>
    </>}
  </>;
}

export function SidebarServerPicker({ peers, value, onChange, manage }: {
  peers: readonly { id: string }[];
  value: string;
  onChange: (id: string) => void;
  manage: () => void;
}) {
  const { t } = useLingui();
  const options = useHomeServerOptions().filter(item => item.self || peers.some(peer => peer.id === item.id));
  const mixed = [{ id: 'relevant', name: t`本机相关` }, { id: 'all', name: t`全部服务器` }];
  const selected = value === 'local' ? '' : value;
  const current = options.find(item => item.id === selected);
  const label = current?.name ?? mixed.find(item => item.id === selected)?.name;
  const description = [t`服务器范围`, label, current?.reason].filter(Boolean).join(' · ');
  return <DropdownMenu>
    <Tip label={description}>
      <DropdownMenuTrigger asChild>
        <Button
          variant={current ? 'secondary' : 'quiet'}
          size={current ? 'xs' : 'icon-sm'}
          className={current ? 'mr-1 min-w-0 max-w-32 shrink gap-1 rounded-full font-normal text-fg-2' : undefined}
          aria-label={description}
        >
          {value === 'all' ? <IconGlobe /> : <IconHardDrive className={current && !current.online ? 'text-warning' : undefined} />}
          {current && <span className="truncate">{current.alias || current.name}</span>}
        </Button>
      </DropdownMenuTrigger>
    </Tip>
    <DropdownMenuContent align="end" className="w-[min(19rem,calc(100vw-1.5rem))]">
      <DropdownMenuLabel>{t`服务器范围`}</DropdownMenuLabel>
      {mixed.map(item => <DropdownMenuItem key={item.id} onSelect={() => onChange(item.id)}>
        <span className="flex-1">{item.name}</span>
        {value === item.id && <IconCheck className="size-4 text-fg" />}
      </DropdownMenuItem>)}
      <DropdownMenuSeparator />
      <ServerMenuItems browse serverOptions={options} activeServerId={selected} onSelectServer={id => onChange(id || 'local')} onOpenLinksSettings={manage} />
    </DropdownMenuContent>
  </DropdownMenu>;
}
