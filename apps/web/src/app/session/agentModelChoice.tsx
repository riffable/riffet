import { useEffect, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { isModelChatBackendId, catalogEntry, catalogParams, catalogSelection, isStandingMemberBackend, parseSelection, type AgentMemberTarget, type NativeBackendCatalogEntry, type NativeBackendId } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconMessageSquareText } from '@/components/icons';
import { backendSelection, useBackendLabel } from '@/lib/backends';
import { cleanLabel } from '@/lib/utils';
import { useAgentModels } from './agentModels';
import { sourceTitle, type ModelProviderChoices } from './ModelPicker';
import { modelUsageAliases, type Choice } from './model';

/** An agent, its provider and a model: what a model menu picks. `model` carries the composer's parameters (`model[effort=high]`). */
export interface AgentModelValue { backendId: NativeBackendId; profileId?: string; model?: string; /** The member it runs, when the menu lists members (`members`). */ memberId?: string }

/** A team member listed beside the agents: its own column of the Agents that can run a member. */
export interface AgentModelMember { id: string; label: string; icon: ReactNode; target?: AgentMemberTarget }

/** An agent's mark in the menu; quick chat has none of its own and is drawn as the tab bar draws it. */
const agentIcon = (backendId: NativeBackendId, className?: string) => isModelChatBackendId(backendId)
  ? <IconMessageSquareText className={['size-3.5 text-fg-3', className].filter(Boolean).join(' ')} aria-hidden />
  : <AgentLogo backend={backendId} size={14} {...(className ? { className } : {})} />;

/** A choice names its provider too, as in the composer: two providers may offer the same model id. */
const SEPARATOR = '\u0000';
const compose = (profileId: string | undefined, model: string) => profileId === undefined ? model : `${profileId}${SEPARATOR}${model}`;
function split(id: string): { profileId?: string; model: string } {
  const at = id.indexOf(SEPARATOR);
  return at < 0 ? { model: id } : { profileId: id.slice(0, at), model: id.slice(at + 1) };
}
/** With several agents in one menu every id names its agent too; SOH keeps them apart from the single-agent ids. */
const AGENT = '\u0001';
/** A member's ids lead with STX and the member's id, then the agent's own id. */
const MEMBER = '\u0002';
const ownerOf = (memberId: string | undefined) => memberId ? `${MEMBER}${memberId}` : '';
const sourceOf = (backendId: NativeBackendId, profileId?: string, memberId?: string) => `${ownerOf(memberId)}${AGENT}${backendId}${AGENT}${profileId ?? ''}`;
const choiceOf = (backendId: NativeBackendId, profileId: string | undefined, model: string, memberId?: string) => `${sourceOf(backendId, profileId, memberId)}${AGENT}${model}`;
function splitAgent(id: string): { backendId: NativeBackendId; profileId?: string; model: string; memberId?: string } | undefined {
  let memberId: string | undefined;
  if (id.startsWith(MEMBER)) {
    const at = id.indexOf(AGENT);
    if (at < 0) return undefined;
    memberId = id.slice(1, at);
    id = id.slice(at);
  }
  if (!id.startsWith(AGENT)) return undefined;
  const [backendId = '', profileId = '', ...model] = id.slice(1).split(AGENT);
  return { backendId: backendId as NativeBackendId, ...(profileId ? { profileId } : {}), model: model.join(AGENT), ...(memberId ? { memberId } : {}) };
}

/**
 * What a settings page or dialog needs to run the composer's model menu on a saved choice: the
 * `ModelPicker` props (spread them) and `pick`, which turns a picked id back into agent, provider and
 * model. With `agents` the menu also picks the agent (a new conversation's menu, Agent → provider →
 * model); without, it lists the providers of the choice's own agent. `quickChat` lists quick chat among the agents.
 * `members` (with `agents`) lists team members after the agents, each opening on the Agents that can run a member.
 */
export function useAgentModelChoice({ projectId, serverId, backends, choice, agents = false, quickChat = false, allowDefault = false, members, memberId }: {
  projectId: string;
  serverId?: string;
  backends: readonly NativeBackendCatalogEntry[];
  choice: AgentModelValue | undefined;
  agents?: boolean;
  quickChat?: boolean;
  /** Prepend a "默认模型" option to every provider list so callers can clear an explicit model back to the backend's default. */
  allowDefault?: boolean;
  members?: readonly AgentModelMember[];
  /** The member `choice` runs under; `choice` may then be absent, the member on its own defaults. */
  memberId?: string;
}) {
  const { t } = useLingui();
  const label = useBackendLabel();
  const agentModels = useAgentModels(projectId, serverId);
  const backendId = choice?.backendId;
  const backend = backends.find((entry) => entry.backendId === backendId);
  const profiles = backend?.profiles ?? [];
  const activeProfileId = choice?.profileId ?? profiles.find((profile) => profile.isDefault)?.id ?? profiles[0]?.id;
  const { load } = agentModels;
  const firstWorker = agents && !backendId ? backends.find((entry) => (quickChat || !isModelChatBackendId(entry.backendId)) && entry.available !== false) : undefined;
  const firstWorkerProfileId = firstWorker?.profiles.find((profile) => profile.isDefault)?.id ?? firstWorker?.profiles[0]?.id;
  useEffect(() => {
    if (backendId) load(backendId, activeProfileId);
    else if (firstWorker) load(firstWorker.backendId, firstWorkerProfileId);
  }, [load, backendId, activeProfileId, firstWorker, firstWorkerProfileId]);

  const sourceId = (id: NativeBackendId, profileId?: string, member?: string) => agents ? sourceOf(id, profileId, member) : profileId ?? '';
  const choiceId = (id: NativeBackendId, profileId: string | undefined, model: string, member?: string) => agents ? choiceOf(id, profileId, model, member) : compose(profileId, model);
  const defaultOption = (id: NativeBackendId, profileId?: string, member?: string): Choice => ({ id: choiceId(id, profileId, '', member), label: t`默认模型` });
  const rawListed = (id: NativeBackendId, profileId?: string, member?: string): Choice[] => (agentModels.read(id, profileId) ?? []).map((item) => ({ id: choiceId(id, profileId, item.value, member), label: cleanLabel(item.name), aliases: modelUsageAliases(item) }));
  const listed = (id: NativeBackendId, profileId?: string): Choice[] => {
    const items = rawListed(id, profileId);
    return allowDefault && items.length ? [defaultOption(id, profileId), ...items] : items;
  };
  /** An agent's providers in the menu; under a member the same providers, each filed under the Agent it runs the member on (`via`). */
  const providersOf = (entry: NativeBackendCatalogEntry, member?: AgentModelMember): ModelProviderChoices[] => {
    const agentLabel = label(entry.backendId);
    const agent = member ? { id: ownerOf(member.id), label: member.label, icon: member.icon, section: 'members' } : { id: entry.backendId, label: agentLabel, icon: agentIcon(entry.backendId) };
    const saved = entry.profiles.find((profile) => profile.isDefault)?.id;
    // A member opens on its own Agent and provider.
    const runsOwn = member?.target?.backendId === entry.backendId;
    const own = runsOwn ? member!.target!.profileId ?? saved : undefined;
    return (entry.profiles.length ? entry.profiles : [undefined]).map((profile): ModelProviderChoices => {
      const items = rawListed(entry.backendId, profile?.id, member?.id);
      const loading = !items.length && agentModels.loading(entry.backendId, profile?.id);
      const issue = items.length ? undefined : agentModels.issue(entry.backendId, profile?.id);
      // An agent that lists nothing still starts on its own default model.
      const fallback = (agents || allowDefault) && !loading && !items.length && (agentModels.read(entry.backendId, profile?.id) !== undefined || Boolean(issue));
      const models = items.length
        ? (allowDefault ? [defaultOption(entry.backendId, profile?.id, member?.id), ...items] : items)
        : fallback ? [defaultOption(entry.backendId, profile?.id, member?.id)] : [];
      return {
        id: sourceId(entry.backendId, profile?.id, member?.id),
        label: profile?.name ?? agentLabel,
        ...(member ? { via: { id: entry.backendId, label: agentLabel, icon: agentIcon(entry.backendId) } } : {}),
        models,
        loading,
        ...(issue ? { issue } : {}),
        ...(agents ? { agent, preferred: member ? runsOwn && profile?.id === own : profile?.id === saved } : {}),
      };
    });
  };
  const workers = backends.filter((entry) => (quickChat || !isModelChatBackendId(entry.backendId)) && entry.available !== false);
  const standing = members?.length ? workers.filter(isStandingMemberBackend) : [];
  const providers: ModelProviderChoices[] | undefined = agents
    ? [...workers.flatMap((entry) => providersOf(entry)), ...(members ?? []).flatMap((member) => standing.flatMap((entry) => providersOf(entry, member)))]
    : backend && profiles.length ? providersOf(backend) : undefined;
  const catalogEntryValue = backendId ? agentModels.entry(backendId, activeProfileId) : undefined;
  const catalog = catalogEntryValue?.models ?? [];
  // Normalize native variant ids back to family model + params so effort/fast/context controls stay in sync.
  const saved = parseSelection(backendId && choice?.model ? backendSelection(backendId, catalog, choice.model) : choice?.model);
  const savedModel = backendId && saved.model ? catalogEntry(catalog, saved.model)?.value ?? saved.model : saved.model;
  const withProfile = profiles.length ? activeProfileId : undefined;
  const hasModels = catalog.length > 0;
  const value = backendId && (savedModel || (allowDefault && hasModels)) ? choiceId(backendId, withProfile, savedModel, memberId) : undefined;
  /** A model found beside others is filed under its agent, and its provider where the agent has several. */
  const everything: Choice[] = providers ? providers.flatMap((provider) => provider.models.map((model) => ({ ...model, group: sourceTitle(provider, providers) }))) : backendId ? listed(backendId) : [];
  // Until its provider's list arrives, the trigger still names the model rather than the raw choice id.
  const models = value && savedModel && !everything.some((item) => item.id === value) ? [...everything, { id: value, label: cleanLabel(savedModel) }] : everything;

  const pick = (id: string): AgentModelValue | undefined => {
    const picked = agents ? splitAgent(id) : backendId ? { backendId, ...split(id) } : undefined;
    if (!picked) return undefined;
    const sameModel = picked.backendId === backendId;
    const model = picked.model ? catalogSelection(agentModels.read(picked.backendId, picked.profileId) ?? [], picked.model, sameModel ? saved.params : {}) : '';
    return { backendId: picked.backendId, ...(picked.profileId ? { profileId: picked.profileId } : {}), ...(model ? { model } : {}), ...('memberId' in picked && picked.memberId ? { memberId: picked.memberId } : {}) };
  };

  /** The saved model's parameters (effort, Fast…), for a form that keeps them; see `withParam`. */
  const params = savedModel ? catalogParams(catalog, savedModel, saved.params) : [];
  /** The choice with one parameter changed, as the composer's model menu changes it. */
  const withParam = (id: string, next: string): AgentModelValue | undefined => !backendId || !savedModel ? undefined
    : { backendId, ...(choice?.profileId ? { profileId: choice.profileId } : {}), model: catalogSelection(catalog, savedModel, { ...saved.params, [id]: next }, id), ...(memberId ? { memberId } : {}) };

  return {
    pick,
    params,
    withParam,
    /** The active backend's latest catalog entry (with capabilities), falling back to the bootstrap entry. */
    capabilities: catalogEntryValue?.capabilities ?? backend?.capabilities,
    /** Spread onto `ModelPicker`. */
    picker: {
      models,
      value,
      providers,
      activeProviderId: backendId ? sourceId(backendId, withProfile, memberId) : undefined,
      onPreviewProvider: (id: string) => {
        if (!agents) { if (backendId) agentModels.load(backendId, id); return; }
        const other = splitAgent(`${id}${AGENT}`);
        if (other) agentModels.load(other.backendId, other.profileId);
      },
      loading: Boolean(backendId) && agentModels.loading(backendId!, activeProfileId) && !models.length,
      refreshCatalog: () => {
        if (backendId) agentModels.load(backendId, activeProfileId, true);
        // As the menu opens, the other agents nothing is known about yet are read too.
        if (agents) for (const provider of providers ?? []) {
          const other = splitAgent(`${provider.id}${AGENT}`);
          if (other && !other.memberId && !provider.models.length && !(other.backendId === backendId && other.profileId === activeProfileId)) agentModels.load(other.backendId, other.profileId);
        }
      },
      ...(agents && backendId ? { leading: <>{agentIcon(backendId, 'shrink-0')}<span className="sr-only">{label(backendId)}</span></> } : {}),
    },
  };
}
