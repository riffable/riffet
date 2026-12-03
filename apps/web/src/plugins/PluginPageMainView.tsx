import { StatusDot } from '@/components/ui/controls';
import { usePlugins } from '@/lib/plugins';
import { PluginPageView } from '../app/plugins/PluginPageView';
import { SettingsGroup } from '../app/settings/SettingsLayout';
import type { DeclarativeViewProps } from './catalog';

const TONES = { ready: 'success', attention: 'warning', unavailable: 'danger' } as const;

/**
 * A plugin's page (`contributes.page`) as a workbench page (`renderer: { kind: 'page' }`, docs/design/system/plugins.md §1):
 * the page from `renderer.root` (its details read it from the top, plugins.md §6.5), in the document column, with the
 * plugin's status line above it.
 */
export function PluginPageMainView({ declaration }: DeclarativeViewProps) {
  const pluginId = declaration.id.slice(0, declaration.id.indexOf('/'));
  const status = usePlugins()?.find(plugin => plugin.id === pluginId)?.status;
  const root = declaration.renderer?.kind === 'page' ? declaration.renderer.root : undefined;
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto box-content max-w-3xl px-4 pb-16 pt-6 md:px-8 md:pt-10">
        <PluginPageView key={pluginId} pluginId={pluginId} {...(root ? { root } : {})} header={status?.message && <SettingsGroup>
          <div className="flex items-center gap-2.5 py-3">
            <StatusDot tone={TONES[status.state]} className="shrink-0" />
            <span className="min-w-0 break-words text-sm text-fg">{status.message}</span>
          </div>
        </SettingsGroup>} />
      </div>
    </div>
  );
}
