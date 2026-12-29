import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { PluginClientName, PluginDescriptor } from '@contracts';
import { Select } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { localizedText } from '@/lib/plugins';
import { SettingsGroup, SettingsRow } from '../settings/SettingsLayout';
import { PluginPageView } from './PluginPageView';

const CLIENTS: Array<{ value: PluginClientName; label: string }> = [
  { value: 'web', label: 'Web' }, { value: 'macos', label: 'Mac' }, { value: 'android', label: 'Android' }, { value: 'ios', label: 'iPhone' },
];

/**
 * What a development plugin looks like on another client (docs/design/plugin-clients.md §8.3): its page read with that client's
 * capabilities, and the views and command menus the server would send it. It only simulates the degradation; the page is not editable.
 */
export function PluginClientPreview({ plugin }: { plugin: PluginDescriptor }) {
  const { t, i18n } = useLingui();
  const [client, setClient] = useState<PluginClientName>('ios');
  // The server filters for the chosen client, so what shows is what that client is sent, including what Web itself would not draw.
  const [preview, setPreview] = useState<PluginDescriptor>();
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    api.pluginsAs(client, controller.signal).then(answer => { if (!controller.signal.aborted) setPreview(answer.integrations.find(item => item.id === plugin.id)); }).catch(() => undefined);
    return () => controller.abort();
  }, [client, plugin.id, plugin.version]);
  const title = (text: Parameters<typeof localizedText>[0], fallback: string) => localizedText(text, [i18n.locale]) ?? fallback;
  const declared = preview?.declared;
  const views = [
    ...(declared?.views ?? []).map(view => title(view.title, view.id)),
    ...(preview?.webMainViews ?? []).map(view => title(view.title, view.id) + ' · Web ↗'),
  ];
  const commands = (declared?.commands ?? []).filter(command => command.menus?.length).map(command => `${title(command.title, command.id)} · ${command.menus!.join(', ')}`);
  if (preview?.webMenuOnly) {
    for (const command of plugin.declared?.commands ?? []) {
      if (command.menus?.length) commands.push(title(command.title, command.id) + ' · Web');
    }
  }
  const clientLabel = t({ message: '客户端', context: 'plugin-client-preview' });
  const list = (items: string[]) => items.length ? new Intl.ListFormat(i18n.locale, { type: 'conjunction', style: 'narrow' }).format(items) : '—';
  return <section className="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
    <h3 className="text-sm font-medium"><Trans>客户端预览</Trans></h3>
    <SettingsGroup>
      <SettingsRow title={clientLabel}>
        <Select<PluginClientName> label={clientLabel} value={client} onChange={setClient} options={CLIENTS} />
      </SettingsRow>
      <SettingsRow title={<Trans>视图</Trans>}><span className="min-w-0 text-right text-sm text-fg-3">{list(views)}</span></SettingsRow>
      <SettingsRow title={<Trans>命令菜单</Trans>}><span className="min-w-0 text-right text-sm text-fg-3">{list(commands)}</span></SettingsRow>
    </SettingsGroup>
    {plugin.declared?.page && <PluginPageView key={`${plugin.id}:${client}`} pluginId={plugin.id} as={client} disabled />}
  </section>;
}
