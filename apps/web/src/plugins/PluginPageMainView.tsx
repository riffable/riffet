import { useLingui } from '@lingui/react/macro';
import { StatusDot } from '@/components/ui/controls';
import { ObjectHeader } from '@/components/ui/object-header';
import { localizedText, usePlugins } from '@/lib/plugins';
import { invalidateModelUsage } from '@/lib/usage-store';
import { PluginMark } from '../app/plugins/PluginMark';
import { PluginPageView } from '../app/plugins/PluginPageView';
import type { DeclarativeViewProps } from './catalog';

const TONES = { ready: 'success', setup: 'idle', attention: 'warning', unavailable: 'danger' } as const;

/**
 * A plugin's page (`contributes.page`) as a workbench page (`renderer: { kind: 'page' }`, docs/design/system/plugins.md §1):
 * the page from `renderer.root` (its details read it from the top, plugins.md §6.5), in the document column, under the
 * plugin's object header: its mark, name, description and status.
 */
export function PluginPageMainView({ declaration }: DeclarativeViewProps) {
  const { i18n } = useLingui();
  const pluginId = declaration.id.slice(0, declaration.id.indexOf('/'));
  const plugin = usePlugins()?.find(item => item.id === pluginId);
  const hasModelSources = plugin?.declared?.modelSources?.length || plugin?.contributes.modelSources?.length;
  const root = declaration.renderer?.kind === 'page' ? declaration.renderer.root : undefined;
  const name = (plugin && localizedText(plugin.title, [i18n.locale])) ?? plugin?.name ?? localizedText(declaration.title, [i18n.locale]) ?? pluginId;
  const status = plugin?.status;
  const header = <ObjectHeader
    className="mb-2"
    media={plugin && <PluginMark plugin={plugin} name={name} />}
    title={name}
    description={plugin && localizedText(plugin.description, [i18n.locale])}
    status={status?.message && <>
      <StatusDot tone={TONES[status.state]} className="shrink-0" />
      <span className="min-w-0 break-words">{status.message}</span>
    </>}
  />;
  return (
    <div className="h-full min-h-0 overflow-y-auto bg-grouped">
      <div className="mx-auto box-content max-w-3xl px-4 pb-16 pt-6 md:px-8 md:pt-10">
        <PluginPageView key={JSON.stringify([pluginId, root])} pluginId={pluginId} surface="page" {...(root ? { root } : {})} header={header}
          onChanged={() => { if (hasModelSources) invalidateModelUsage({ serverId: '' }); }} />
      </div>
    </div>
  );
}
