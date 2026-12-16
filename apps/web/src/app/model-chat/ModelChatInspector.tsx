import { useId } from 'react';
import { useLingui } from '@lingui/react/macro';
import type {
  ModelChatConfig,
  ModelChatConfigPatch,
  ModelChatNode,
  ModelChatPinnedDoc,
  ModelChatProtocol,
  ModelChatTokenBreakdown,
  ModelChatWireRecord,
  ModelInfo,
} from '@contracts';
import { UnderlineTabs, underlineTabId } from '@/components/ui/controls';
import { cn } from '@/lib/utils';
import { panelHeaderHeight, PanelWindowControls, type PanelChrome } from '@/app/panels/PanelChrome';
import type { InspectorTab } from './ModelChatTranscript';
import { ContextTab } from './ModelChatContextTab';
import { ParamsTab } from './ModelChatParamsTab';
import { WireTab } from './ModelChatWireTab';
import type { ModelChatTurnView } from './tree';

export interface ModelChatInspectorProps {
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  chrome?: PanelChrome;
  /** On the new-session home, Wire is hidden until the first turn has been sent. */
  hideWire?: boolean;
  /** Archived sessions keep inspector controls read-only while allowing Wire inspection. */
  readOnly?: boolean;
  config: ModelChatConfig;
  protocol: ModelChatProtocol;
  pinnedDocs: readonly ModelChatPinnedDoc[];
  summary: string;
  tokenBreakdown: ModelChatTokenBreakdown;
  turns: readonly ModelChatTurnView[];
  nodes: readonly ModelChatNode[];
  models: readonly ModelInfo[] | undefined;
  selectedWireId: string | undefined;
  onSelectWireId: (assistantId: string | undefined) => void;
  wireCache: Record<string, ModelChatWireRecord>;
  wireLoadingId: string | undefined;
  onLoadWire: (assistantId: string, force?: boolean) => Promise<ModelChatWireRecord | undefined>;
  onUpdateConfig: (patch: ModelChatConfigPatch) => Promise<void>;
  onSetTurnFlags: (userId: string, flags: { pinned?: boolean; muted?: boolean }) => Promise<void>;
}

export function ModelChatInspector({
  tab,
  onTabChange,
  chrome,
  hideWire = false,
  readOnly = false,
  config,
  protocol,
  pinnedDocs,
  summary,
  tokenBreakdown,
  turns,
  models,
  selectedWireId,
  onSelectWireId,
  wireCache,
  wireLoadingId,
  onLoadWire,
  onUpdateConfig,
  onSetTurnFlags,
}: ModelChatInspectorProps) {
  const { t } = useLingui();
  const activeTab: InspectorTab = hideWire && tab === 'wire' ? 'params' : tab;
  const panelId = useId();

  return (
    <aside className="flex h-full min-h-0 min-w-0 w-full flex-col bg-transparent" aria-label={t`参数、上下文与 Wire`}>
      <div data-panel-drag className={cn('flex shrink-0 items-stretch gap-2 edge-b px-1.5', panelHeaderHeight(chrome))}>
        <UnderlineTabs
          value={activeTab}
          onChange={onTabChange}
          ariaLabel={t`模型对话面板`}
          className="shrink-0"
          options={[
            { value: 'params', label: t`参数`, panelId },
            { value: 'context', label: t`上下文`, panelId },
            ...(!hideWire ? [{ value: 'wire' as const, label: 'Wire', panelId }] : []),
          ]}
        />
        <div className="ml-auto flex shrink-0 items-center pr-1.5">
          {chrome && <PanelWindowControls chrome={chrome} />}
        </div>
      </div>

      <div id={panelId} role="tabpanel" aria-labelledby={underlineTabId(panelId, activeTab)} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {activeTab === 'params' && (
          <ParamsTab
            config={config}
            protocol={protocol}
            readOnly={readOnly}
            onUpdateConfig={onUpdateConfig}
          />
        )}
        {activeTab === 'context' && (
          <ContextTab
            config={config}
            pinnedDocs={pinnedDocs}
            summary={summary}
            tokenBreakdown={tokenBreakdown}
            turns={turns}
            readOnly={readOnly}
            onUpdateConfig={onUpdateConfig}
            onSetTurnFlags={onSetTurnFlags}
          />
        )}
        {activeTab === 'wire' && !hideWire && (
          <WireTab
            turns={turns}
            models={models}
            selectedWireId={selectedWireId}
            onSelectWireId={onSelectWireId}
            wireCache={wireCache}
            wireLoadingId={wireLoadingId}
            onLoadWire={onLoadWire}
          />
        )}
      </div>
    </aside>
  );
}
