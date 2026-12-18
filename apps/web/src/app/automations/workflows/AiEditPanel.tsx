import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { parseSelection, type WorkflowPlan } from '@contracts';
import { IconArrowUpRight } from '@/components/icons';
import { ListRow } from '@/components/ui/list-row';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Notice } from '@/components/ui/notice';
import { sessionBackend } from '@/lib/backends';
import { serverOfObject } from '@/lib/server-routing';
import { Composer } from '../../session/Composer';
import { EmbeddedConversation } from '../../session/EmbeddedConversation';
import { ModelPicker } from '../../session/ModelPicker';
import { useAgentModelChoice, type AgentModelValue } from '../../session/agentModelChoice';
import { useCatalog, useSettings, useStores } from '../../state/stores';
import { ProposalChanges } from './ProposalChanges';
import { useTargets } from './StepForm';
import type { useFlowChat } from './useFlowChat';

export function AiEditPanel({ projectId, plan, count, chat, onApply, onOpenSession, draftKey }: {
  projectId: string;
  plan: WorkflowPlan;
  count: number;
  chat: ReturnType<typeof useFlowChat>;
  onApply: (plan: WorkflowPlan) => void;
  onOpenSession: (id: string) => void;
  draftKey: string;
}) {
  const { t } = useLingui();
  const { session, preview } = chat;
  const { ui } = useStores();
  const sessionId = session?.id;
  useEffect(() => {
    if (!sessionId) return;
    ui.set({ flowChatSessionId: sessionId });
    return () => { if (ui.get().flowChatSessionId === sessionId) ui.set({ flowChatSessionId: undefined }); };
  }, [sessionId, ui]);
  const [hasText, setHasText] = useState(false);
  const [suggestion, setSuggestion] = useState<{ text: string; attachments: []; nonce: number }>();
  const serverId = serverOfObject(projectId);
  const enterBehavior = useSettings(s => s.composerEnterBehavior);
  const defaults = useSettings(s => s.nativeBackendDefaults);
  const remoteDefaults = useCatalog(s => serverId ? s.remoteSettings[serverId]?.nativeBackendDefaults : undefined);
  const home = useCatalog(s => serverId ? s.remoteHome[serverId]?.backendId : s.homeBackendId);
  const homeProfile = useCatalog(s => serverId ? s.remoteHome[serverId]?.profileId : s.homeProfileId);
  const backends = useTargets(projectId).filter(item => item.capabilities.supportsRiffetTools && item.capabilities.consultPermission);
  const preferred = backends.find(item => item.backendId === home) ?? backends[0];
  const saved = preferred && (serverId ? remoteDefaults : defaults)?.[preferred.backendId];
  const profile = (preferred?.backendId === home && homeProfile) || saved?.profileId || preferred?.profiles.find(p => p.isDefault)?.id;
  const choice = session ? { backendId: sessionBackend(session), profileId: session.backendProfileId, model: session.model }
    : chat.choice ?? (preferred && {
      backendId: preferred.backendId, profileId: profile,
      model: (profile && saved?.profileModels?.[profile]) || saved?.model || preferred.defaultModel,
    });
  const { picker, params, pick, withParam, capabilities } = useAgentModelChoice({
    projectId, serverId, choice, agents: !session,
    backends: session ? backends.filter(b => b.backendId === choice?.backendId).map(b => ({
      ...b, profiles: b.profiles.filter(p => p.id === session.backendProfileId),
    })) : backends,
  });
  // A running conversation keeps its provider. Model and effort are still configurable between turns.
  const model = (disabled: boolean, change: (next: AgentModelValue) => void) =>
    <ModelPicker {...picker} params={params} paramsInTrigger disabled={disabled} align="end" side="top"
      providers={session ? undefined : picker.providers} placeholder={t`默认模型`}
      onChange={id => { const next = pick(id); if (next) change(next); }}
      onParamChange={(id, value) => { const next = withParam(id, value); if (next) change(next); }} />;
  const approval = capabilities?.consultPermission;
  const options = (chat.error || count > 0 || preview || chat.offered) ? <div className="flex max-h-2/5 min-h-0 shrink-0 flex-col gap-2 overflow-y-auto px-3 pb-2">
    {chat.error && <Notice tone="danger" action={chat.uncertain && choice && approval
      ? <Button size="xs" variant="secondary" busy={chat.creating} onClick={() => void chat.start('', choice, approval)}>{t`重试发送`}</Button>
      : undefined}>{chat.error}</Notice>}
    {chat.offered && <Button size="sm" variant="secondary" onClick={chat.show}>{t`预览上次方案`}</Button>}
    {preview && <ProposalChanges original={plan} proposed={preview} discard={chat.discard} apply={() => onApply(preview)} />}
    {count > 0 && <label className="flex shrink-0 items-center gap-2 text-xs text-fg-2">
      <Checkbox disabled={chat.creating || chat.uncertain} checked={chat.scoped} onCheckedChange={value => chat.setScoped(value === true)} />
      {t`只修改选中的 ${count} 个步骤`}
    </label>}
  </div> : null;
  if (session) return <EmbeddedConversation key={session.id} session={session} initialRun={chat.initialRun}
    enterBehavior={enterBehavior} capabilities={capabilities} onSessionChanged={chat.onSessionChanged}
    onOpenSession={() => onOpenSession(session.id)} beforeComposer={options}
    onSettled={chat.settled} onSubmitStart={chat.recordScope} composePrompt={chat.composePrompt}
    renderModel={(disabled, setModel) => model(disabled, next => { if (next.model) setModel(next.model); })} />;

  const label = parseSelection(choice?.model).model || preferred?.label;
  const suggestions = count && chat.scoped
    ? [t`明确每一步要交付的证据`, t`检查选中步骤的依赖是否必要`]
    : plan.steps.length
      ? [t`检查依赖，找出可以并行的步骤`, t`在汇总前加一步独立复核`]
      : [t`两位 Agent 独立调研，最后对比分歧`, t`先拟方案，等我确认后再实现和验收`];
  return <div className="flex min-h-0 flex-1 flex-col justify-end overflow-y-auto pb-3">
    {choice && approval && !hasText && !chat.uncertain && !chat.creating &&
      <div className="mb-3 px-1.5">{suggestions.map(text =>
        <ListRow key={text} trailing={<IconArrowUpRight className="size-3.5 text-fg-3" />}
          onClick={() => setSuggestion({ text, attachments: [], nonce: Date.now() })}>{text}</ListRow>)}</div>}
    <div className="px-3 pb-3 text-xs leading-relaxed text-fg-3">
      {choice && approval ? t`发送后会新建独立会话，Agent 将收到完整画布和参与者信息。`
        : t`当前项目没有可用的只读 Agent。`}
    </div>
    {options}
    <div className="shrink-0 px-3">
      <Composer projectId={projectId} serverObjectId={projectId} draftKey={draftKey} embedded autoFocus
        disabled={chat.creating || chat.uncertain} submitDisabled={chat.creating || !choice || !approval}
        attachmentsAllowed={false} fileMentions={false} windowDrop={false} references={[]} onReferencesChange={() => {}}
        onDraftChange={setHasText} restoreDraft={suggestion} onRestoreDraftConsumed={() => setSuggestion(undefined)}
        enterBehavior={enterBehavior} mobileSettingsLabel={label}
        placeholder={count && chat.scoped ? t`想怎么改选中的步骤？` : plan.steps.length ? t`想怎么调整这套协作？` : t`描述要完成的任务和分工…`}
        endPickers={model(chat.creating || chat.uncertain, chat.setChoice)}
        onSubmit={async text => choice && approval ? chat.start(text, choice, approval) : false}
        onError={chat.setError} />
    </div>
  </div>;
}
