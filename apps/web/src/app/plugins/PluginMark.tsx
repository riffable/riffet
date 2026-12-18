import { useState, type ReactNode } from 'react';
import { PLUGIN_ICON_ROUTE, pluginGroupOf, type PluginMarketEntry, type PluginDescriptor, type PluginGroup, type ViewLocation } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { knownViewIcon } from '@/plugins/registry';
import { viewIcon } from '@/plugins/viewIcons';
import { commandIcon } from '../session/messageCommands';

/** The view locations that put a plugin in each group, for the view whose icon stands for it. */
const GROUP_LOCATIONS: Partial<Record<PluginGroup, readonly ViewLocation[]>> = { pages: ['main', 'navigation'], panels: ['sidebar', 'panel', 'file'], sessions: ['session-view'] };

/** Custom marks stay images, including SVG from an uninstalled package's index. */
export function PluginMark({ plugin, name, card = false }: { plugin: PluginDescriptor | PluginMarketEntry; name: string; card?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const src = 'sourceId' in plugin
    ? plugin.iconSvg && `data:image/svg+xml;charset=utf-8,${encodeURIComponent(plugin.iconSvg)}`
    : plugin.icon?.svg && !plugin.rejected ? `${PLUGIN_ICON_ROUTE(plugin.id)}?v=${encodeURIComponent(plugin.version ?? '')}` : undefined;
  return <NameMark name={name} card={card}>
    {src && failed !== src
      ? <img src={src} alt="" draggable={false} className={card ? 'size-7 object-contain' : 'size-5 object-contain'} onError={() => setFailed(src)} />
      : !('sourceId' in plugin) && installedMark(plugin, card ? 24 : 18)}
  </NameMark>;
}

export function NameMark({ name, card = false, children }: { name: string; card?: boolean; children?: ReactNode }) {
  return <span className={card
    ? 'flex size-10 items-center justify-center rounded-container bg-muted text-base font-medium text-fg-2 [&_svg]:size-6'
    : 'flex size-8 items-center justify-center rounded-control bg-muted text-sm font-medium text-fg-2 [&_svg]:size-4.5'}>
    {children || Array.from(name.trim())[0]?.toLocaleUpperCase() || '?'}
  </span>;
}

function installedMark(plugin: PluginDescriptor, size: number) {
  const group = installedGroup(plugin);
  const declared = plugin.declared;
  const agent = group === 'agents' ? declared?.agentBackends?.[0] : undefined;
  if (agent) return <AgentLogo backend={agent.id} size={size} />;
  const locations = GROUP_LOCATIONS[group];
  const view = locations && declared?.views?.find(item => item.locations.some(location => locations.includes(location)));
  const known = view && knownViewIcon(view.id);
  if (view && (known || view.icon?.svg)) { const Icon = viewIcon({ id: view.id, icon: known ?? 'wrench', iconSvg: !known && Boolean(view.icon?.svg) }); return <Icon />; }
  const command = group === 'sessions' ? declared?.commands?.find(item => item.menus?.length && item.icon) : undefined;
  if (command) { const Icon = commandIcon(command.icon); return <Icon />; }
}

/** By its static declarations, so a plugin that is off stays in its place. */
export const installedGroup = (plugin: PluginDescriptor): PluginGroup => plugin.group ?? pluginGroupOf(plugin.declared);
