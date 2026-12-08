import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PLUGIN_GROUPS, pluginGroupOf, type PluginDescriptor, type PluginGroup, type ViewLocation } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { knownViewIcon } from '@/plugins/registry';
import { viewIcon } from '@/plugins/viewIcons';
import { commandIcon } from '../session/messageCommands';

export { PLUGIN_GROUPS };
export type { PluginGroup };

/** The view locations that put a plugin in each group, for the view whose icon stands for it. */
const GROUP_LOCATIONS: Partial<Record<PluginGroup, readonly ViewLocation[]>> = { pages: ['main', 'navigation'], panels: ['sidebar', 'panel', 'file'], sessions: ['session-view'] };

function Frame({ children }: { children: ReactNode }) {
  return <span className="flex size-8 items-center justify-center rounded-control bg-muted text-sm font-medium text-fg-2 [&_svg]:size-4.5">{children}</span>;
}

/**
 * The first letter of a name, for a plugin with no icon of its own: one glyph repeated down a group would tell the
 * rows apart no better than nothing (plugins.md §5).
 */
export function NameMark({ name }: { name: string }) {
  return <Frame>{Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?'}</Frame>;
}

/** An installed plugin's mark: its Agent's logo, the icon of the view or menu command that places it, else its name's first letter. */
export function PluginMark({ plugin, name }: { plugin: PluginDescriptor; name: string }) {
  const group = installedGroup(plugin);
  const declared = plugin.declared;
  const agent = group === 'agents' ? declared?.agentBackends?.[0] : undefined;
  if (agent) return <Frame><AgentLogo backend={agent.id} size={18} /></Frame>;
  const locations = GROUP_LOCATIONS[group];
  const view = locations && declared?.views?.find(item => item.locations.some(location => locations.includes(location)));
  const known = view && knownViewIcon(view.id);
  if (view && (known || view.icon?.svg)) { const Icon = viewIcon({ id: view.id, icon: known ?? 'square-terminal', iconSvg: !known && Boolean(view.icon?.svg) }); return <Frame><Icon /></Frame>; }
  const command = group === 'sessions' ? declared?.commands?.find(item => item.menus?.length && item.icon) : undefined;
  if (command) { const Icon = commandIcon(command.icon); return <Frame><Icon /></Frame>; }
  return <NameMark name={name} />;
}

/** By its static declarations, so a plugin that is off stays in its place. */
export const installedGroup = (plugin: PluginDescriptor): PluginGroup => plugin.group ?? pluginGroupOf(plugin.declared);

export function useGroupTitles(): Record<PluginGroup, string> {
  const { t } = useLingui();
  return {
    agents: t({ message: 'Agent', context: 'plugin-group' }),
    models: t({ message: '模型提供商' }),
    pages: t({ message: '页面', context: 'plugin-group' }),
    panels: t({ message: '侧边面板', context: 'plugin-group' }),
    sessions: t({ message: '会话', context: 'plugin-group' }),
    share: t({ message: '分享', context: 'plugin-group' }),
    bots: t({ message: '机器人', context: 'plugin-group' }),
    appearance: t({ message: '外观', context: 'plugin-group' }),
    background: t({ message: '后台', context: 'plugin-group' }),
  };
}
