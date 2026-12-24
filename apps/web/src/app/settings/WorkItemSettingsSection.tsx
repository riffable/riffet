import { useLingui } from '@lingui/react/macro';
import { isModelChatBackendId, workItemAgentChoice, type NativeBackendId } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { Button } from '@/components/ui/button';
import { Select, Switch } from '@/components/ui/controls';
import { IconX } from '@/components/icons';
import { backendLabel } from '@/lib/backends';
import { useAgentModelChoice } from '../session/agentModelChoice';
import { ModelPicker } from '../session/ModelPicker';
import { MemberAvatar } from '../team/MemberAvatar';
import { useCatalog, useLists, useSettings, useStores } from '../state/stores';
import { SettingsGroup, SettingsRow } from './SettingsLayout';

/** What follows the composer: nothing is saved for the agent, so the new-conversation default applies. */
const FOLLOW = '';
/** No member follows up the tasks made on the board. */
const NOBODY = '';

/** 任务看板's settings (docs/TASK-BOARD.md §10): saved at once, on the server, for every device. */
export function WorkItemSettingsSection() {
  const { t } = useLingui();
  const { settings } = useStores();
  const saved = useSettings((value) => value.workItems);
  const defaultBackendId = useSettings((value) => value.defaultBackendId);
  const backends = useCatalog((state) => state.backends);
  const workers = backends.filter((entry) => !isModelChatBackendId(entry.backendId) && entry.available);
  const choice = workItemAgentChoice({ workItems: saved, defaultBackendId }, backends);
  const pinned = Boolean(saved?.backendId) && choice?.backendId === saved?.backendId;
  const { picker, pick } = useAgentModelChoice({ projectId: '', backends, choice });
  const pickModel = (id: string) => {
    const picked = pick(id);
    if (picked) settings.rememberWorkItems({ backendId: picked.backendId, profileId: picked.profileId ?? null, model: picked.model ?? null });
  };
  // 跟进 (docs/TASK-BOARD.md §5.2): a member that may orchestrate, or nobody.
  const teamMembers = useLists((state) => state.teamMembers);
  // The saved member stays listed after its 调度 is switched off: the server keeps the choice, and follows up again once it is back on.
  const supervisors = teamMembers.filter((member) => !member.archivedAt && (member.capabilities.orchestrate || member.id === saved?.supervisor));
  const supervisor = supervisors.some((member) => member.id === saved?.supervisor) ? saved!.supervisor! : NOBODY;
  const verifier = saved?.verifier;
  const { picker: verifierPicker, pick: pickVerifier } = useAgentModelChoice({ projectId: '', backends, choice: verifier, agents: true });
  const pickVerifierModel = (id: string) => {
    const picked = pickVerifier(id);
    if (picked) settings.rememberWorkItems({ verifier: picked });
  };
  return <div className="flex flex-col gap-6">
    <SettingsGroup title={t`新会话作为任务`} note={t`仅限你主动新建的会话，模型对话除外。`}>
      <SettingsRow title={t`普通会话`}>
        <Switch aria-label={t`普通会话`} checked={saved?.composerSessions === true} onCheckedChange={(value) => settings.rememberWorkItems({ composerSessions: value })} />
      </SettingsRow>
      <SettingsRow title={t`Agent 成员会话`}>
        <Switch aria-label={t`Agent 成员会话`} checked={saved?.memberComposerSessions === true} onCheckedChange={(value) => settings.rememberWorkItems({ memberComposerSessions: value })} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup>
      <SettingsRow title={t`默认 Agent`}>
        <Select<NativeBackendId | typeof FOLLOW> label={t`默认 Agent`} className="w-48" value={pinned ? saved!.backendId! : FOLLOW}
          options={[{ value: FOLLOW, label: t`跟随新会话` }, ...workers.map((entry) => ({ value: entry.backendId, label: backendLabel(entry.backendId), icon: <AgentLogo backend={entry.backendId} size={14} /> }))]}
          onChange={(value) => settings.rememberWorkItems(value === FOLLOW ? { backendId: null, profileId: null, model: null } : { backendId: value, profileId: null, model: null })} />
      </SettingsRow>
      <SettingsRow title={t`默认模型`}>
        <ModelPicker side="bottom" align="end" className="h-8 rounded-md border border-line-strong bg-elevated px-3 text-fg-2 max-md:min-w-0 max-md:flex-1" placeholder={t`默认模型`} disabled={!pinned} {...picker} onChange={pickModel} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup>
      <SettingsRow title={t`跟进`} description={t`你在看板上建的任务；成员派出的由它自己跟进`}>
        <Select<string> label={t`跟进`} className="w-48" value={supervisor}
          options={[{ value: NOBODY, label: t`不跟进` }, ...supervisors.map((member) => ({ value: member.id, label: member.name, icon: <MemberAvatar member={member} size={14} /> }))]}
          onChange={(value) => settings.rememberWorkItems({ supervisor: value === NOBODY ? null : value })} />
      </SettingsRow>
      <SettingsRow title={t`核验`} description={t`每次交付多跑一次只读会话`}>
        <div className="flex items-center gap-1 max-md:w-full">
          <ModelPicker side="bottom" align="end" className="h-8 rounded-md border border-line-strong bg-elevated px-3 text-fg-2 max-md:min-w-0 max-md:flex-1" placeholder={verifier ? backendLabel(verifier.backendId) : t`不核验`} {...verifierPicker} onChange={pickVerifierModel} />
          {verifier && <Button size="icon-sm" variant="quiet" aria-label={t`不核验`} onClick={() => settings.rememberWorkItems({ verifier: null })}><IconX /></Button>}
        </div>
      </SettingsRow>
    </SettingsGroup>
  </div>;
}
