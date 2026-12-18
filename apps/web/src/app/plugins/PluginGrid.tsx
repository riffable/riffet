import { type ReactNode, useId } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PLUGIN_GROUPS, type PluginGroup } from '@contracts';
import { UnderlineTabs, underlineTabId } from '@/components/ui/controls';
import { TileGrid } from '@/components/ui/tile';
import { usePageVisit } from '../PageScaffold';
import { useStores } from '../state/stores';

function useGroupTitles(): Record<PluginGroup, string> {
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

/** Keep the installed version legible even when a source has a long name. */
export function PluginMeta({ source, version }: { source: string; version?: string }) {
  return <span className="flex min-w-0 items-center gap-1.5">
    <span className="truncate">{source}</span>
    {version && <span className="shrink-0">· v{version}</span>}
  </span>;
}

export function PluginGrid<T>({ items, groupOf, children, categories = true }: {
  items: T[];
  groupOf(item: T): PluginGroup;
  children(item: T): ReactNode;
  categories?: boolean;
}) {
  const { t } = useLingui();
  const { nav } = useStores();
  const { pluginsGroup } = usePageVisit('plugins').state;
  const titles = useGroupTitles();
  const panelId = useId();
  const byGroup = new Map<PluginGroup, T[]>();
  for (const item of items) {
    const key = groupOf(item);
    const group = byGroup.get(key);
    if (group) group.push(item);
    else byGroup.set(key, [item]);
  }
  const groups = PLUGIN_GROUPS.filter(group => byGroup.has(group));
  const selected = categories && pluginsGroup && byGroup.has(pluginsGroup) ? pluginsGroup : 'all';
  const shown = selected === 'all' ? groups.flatMap(group => byGroup.get(group)!) : byGroup.get(selected)!;
  const grid = <TileGrid layout="compact">{shown.map(children)}</TileGrid>;
  if (!categories || groups.length < 2) return grid;
  return <div className="flex min-w-0 flex-col gap-4">
    <UnderlineTabs<PluginGroup | 'all'> scrollable className="h-10 shrink-0 border-b border-line" ariaLabel={t`插件分类`}
      value={selected} onChange={value => nav.updateVisit({ pluginsGroup: value === 'all' ? undefined : value })}
      options={[{ value: 'all', label: t`全部`, panelId }, ...groups.map(value => ({ value, label: titles[value], panelId }))]} />
    <div key={selected} id={panelId} role="tabpanel" aria-labelledby={underlineTabId(panelId, selected)}
      className="motion-safe:animate-in motion-safe:fade-in-0 duration-[var(--duration-fast)] ease-[var(--ease-standard)]">
      {grid}
    </div>
  </div>;
}
