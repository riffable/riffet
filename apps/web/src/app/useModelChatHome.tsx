import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { MODEL_CHAT_DEFAULT_CONFIG, type ModelChatConfig, type ModelChatConfigPatch, type ModelChatPinnedDoc, type ModelInfo } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { toast } from '@/lib/toast';
import { ModelChatInspector } from './model-chat/ModelChatInspector';
import type { InspectorTab } from './model-chat/ModelChatTranscript';
import { estimateTextTokens, inferModelProtocol } from './model-chat/tree';
import type { NewSessionComposerProps } from './ProjectHome';
import { serverOfObject } from '@/lib/server-routing';
import { creationDraftKey, readDraft, writeDraft } from './session/composerDraft';
import { joinQuotes, splitQuotes } from './session/quotes';
import { NO_PAGE } from './state/navStore';
import { useStores } from './state/stores';
import type { PanelChrome } from './panels/PanelChrome';

/**
 * The quick-chat composer on the new-conversation page: the parameters and pinned documents it
 * starts the chat with, which stay in memory until that chat is created. Also the way out of any
 * model chat into a task, through the new-task draft.
 */
export function useModelChatHome({ recentModel, auxiliaryChat, taskTarget, createNative }: {
  /** The model last used for a chat, for the protocol the inspector describes before one is picked. */
  recentModel: string | undefined;
  auxiliaryChat: { backendId: string; profileId: string; model: string } | undefined;
  /** Where "continue as a task" lands: the project the task tab would open. */
  taskTarget: ProjectRecord | undefined;
  createNative: NewSessionComposerProps['onCreate'];
}) {
  const { t } = useLingui();
  const { nav, ui } = useStores();
  const [config, setConfig] = useState<ModelChatConfig>(() => ({ ...MODEL_CHAT_DEFAULT_CONFIG }));
  const [docs, setDocs] = useState<ModelChatPinnedDoc[]>([]);
  const [model, setModel] = useState('');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('params');

  const updateConfig = useCallback(async (patch: ModelChatConfigPatch) => {
    const { pinnedDocs, summary: _summary, temperature, topP, thinkingBudget, ...rest } = patch;
    if (pinnedDocs !== undefined) setDocs(pinnedDocs);
    if (Object.keys(rest).length > 0 || 'temperature' in patch || 'topP' in patch || 'thinkingBudget' in patch) {
      setConfig((current) => {
        const next: ModelChatConfig = { ...current, ...rest };
        if ('temperature' in patch) {
          if (temperature === undefined || temperature === null) delete next.temperature;
          else next.temperature = temperature;
        }
        if ('topP' in patch) {
          if (topP === undefined || topP === null) delete next.topP;
          else next.topP = topP;
        }
        if ('thinkingBudget' in patch) {
          if (thinkingBudget === undefined || thinkingBudget === null) delete next.thinkingBudget;
          else next.thinkingBudget = thinkingBudget;
        }
        return next;
      });
    }
  }, []);
  const openInspector = useCallback((tab: 'params' | 'context') => {
    setInspectorTab(tab);
    ui.setPanelOpen(true);
  }, [ui]);

  const promoteToAgent = useCallback((payload: { prompt: string; title?: string; docs?: ModelChatPinnedDoc[] }) => {
    const key = 'riffet.draft.' + creationDraftKey(undefined, serverOfObject(taskTarget?.id));
    const draft = readDraft(key);
    const { quotes, body } = splitQuotes(draft.text);
    const docNotes = (payload.docs ?? [])
      .filter((doc) => doc.pinned && doc.text.trim())
      .map((doc) => `[${doc.name}]\n${doc.text.slice(0, 4_000)}`);
    const nextBody = [body.trim(), payload.prompt.trim(), ...docNotes].filter(Boolean).join('\n\n');
    if (!writeDraft(key, { ...draft, text: joinQuotes(quotes, nextBody) })) toast.error(t`草稿无法保存到浏览器，刷新后会丢失`);
    void nav.navigate(() => {
      nav.set({ projectId: taskTarget?.id ?? '', sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined, mobileSidebar: false });
    });
    toast.success(t`已带入新建任务草稿`);
  }, [nav, t, taskTarget, ui]);

  /** Spread into `NewSessionHome` when the chat tab is shown. */
  const composerProps = useMemo(() => ({
    modelChatConfig: config,
    modelChatDocs: docs,
    onUpdateModelChatConfig: updateConfig,
    onOpenModelChatPanel: openInspector,
    onActiveModelChange: setModel,
    onCreate: async (input: Parameters<NewSessionComposerProps['onCreate']>[0]) => {
      const ok = await createNative(input);
      if (ok) {
        setConfig({ ...MODEL_CHAT_DEFAULT_CONFIG });
        setDocs([]);
      }
      return ok;
    },
  }), [config, docs, updateConfig, openInspector, createNative]);

  const tokenBreakdown = useMemo(() => {
    const systemTokens = config.bareMode ? 0 : estimateTextTokens(config.systemPrompt);
    const pinnedDocsTokens = docs.filter((doc) => doc.pinned).reduce((sum, doc) => sum + (doc.tokens || estimateTextTokens(doc.text)), 0);
    return {
      systemTokens,
      pinnedDocsTokens,
      summaryTokens: 0,
      historyTokens: 0,
      totalTokens: systemTokens + pinnedDocsTokens,
      budget: config.contextBudget,
      includedTurnIds: [],
      droppedTurnIds: [],
    };
  }, [config, docs]);
  const protocol = inferModelProtocol(
    model
    || recentModel
    || (auxiliaryChat ? `${auxiliaryChat.backendId}:${auxiliaryChat.profileId}:${auxiliaryChat.model}` : undefined),
  );

  return { config, docs, inspectorTab, setInspectorTab, updateConfig, promoteToAgent, composerProps, tokenBreakdown, protocol };
}

export type ModelChatHome = ReturnType<typeof useModelChatHome>;

/** The quick-chat composer's parameters and context, in the side panel's slot. */
export function ModelChatHomeInspector({ home, slot, chrome, models }: { home: ModelChatHome; slot: HTMLDivElement; chrome: PanelChrome | undefined; models: ModelInfo[] }) {
  return createPortal(
    <ModelChatInspector
      hideWire
      tab={home.inspectorTab}
      onTabChange={home.setInspectorTab}
      chrome={chrome}
      config={home.config}
      protocol={home.protocol}
      pinnedDocs={home.docs}
      summary=""
      tokenBreakdown={home.tokenBreakdown}
      turns={[]}
      nodes={[]}
      models={models}
      selectedWireId={undefined}
      onSelectWireId={() => undefined}
      wireCache={{}}
      wireLoadingId={undefined}
      onLoadWire={async () => undefined}
      onUpdateConfig={home.updateConfig}
      onSetTurnFlags={async () => undefined}
    />,
    slot,
  );
}
