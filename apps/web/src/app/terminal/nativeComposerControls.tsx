import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ModelInfo, NativeBackendCapabilities, NativeBackendId, NativeBackendProfile, NativeModeFallback, NativeModelFallback, NativeProfileContinuation, Session, ToolGroupId } from '@contracts';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { serverOfObject } from '@/lib/server-routing';
import { catalogParams, catalogSelection, parseSelection, pickedSelection } from '@/lib/models';
import { localizedText } from '@/lib/plugins';
import { errorMessage } from '@/lib/utils';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { backendSelection, launchSelection, sessionBackend } from '@/lib/backends';
import { catalogModelChoice, type Choice } from '../session/model';
import { ModelPicker, type ModelProviderChoices } from '../session/ModelPicker';
import { ApprovalPicker, ApprovalSummary } from '../session/ApprovalPicker';
import { PROJECTLESS_PICK_SCOPE, ToolsPicker, offersExtensionToggles, offersRiffetTools, rememberServerGroups, serverGroups, useControllablePhones, useExtensionsOffered, useLinkableServers, usePluginToolGroups } from '../session/ToolsPicker';
import { useMatchedConversationRules } from '../session/conversationRules';
import type { AgentMentionSource } from '../session/agentMentions';
import { useCatalog, useLists, useSettings, useStores } from '../state/stores';

const NO_TOOL_GROUPS: ToolGroupId[] = [];
const NO_EXTENSIONS_OFF: string[] = [];

/**
 * A per-conversation pick saved with the session and applied at the next launch. It shows at once and the
 * next toggle builds on it; only the latest request's answer is kept.
 */
function useSessionPick<K extends 'toolGroups' | 'extensionsOff'>(
  session: Session,
  key: K,
  none: NonNullable<Session[K]>,
  onSessionChanged: (session: Session) => void,
  onError: (message: string) => void,
): [NonNullable<Session[K]>, (next: NonNullable<Session[K]>) => void] {
  const { t } = useLingui();
  const [pending, setPending] = useState<{ sessionId: string; value: NonNullable<Session[K]> }>();
  const latest = useRef(0);
  const change = useCallback((next: NonNullable<Session[K]>) => {
    const request = ++latest.current;
    setPending({ sessionId: session.id, value: next });
    void api.updateSession(session.id, { [key]: next })
      .then((updated) => { if (request === latest.current) { onSessionChanged(updated); setPending(undefined); } })
      .catch((error) => {
        if (request === latest.current) setPending(undefined);
        onError(errorMessage(error, t`无法更新技能与工具`));
      });
  }, [session.id, key, onSessionChanged, onError, t]);
  return [(pending?.sessionId === session.id ? pending.value : undefined) ?? session[key] ?? none, change];
}

/**
 * A model choice of another provider names that provider too; two providers may offer the same id.
 * NUL cannot occur in either id, so it joins them without an escape (as on the new-session composer).
 */
const CHOICE_SEPARATOR = '\u0000';
const composeChoice = (profileId: string, model: string) => `${profileId}${CHOICE_SEPARATOR}${model}`;
function splitChoice(id: string): { profileId?: string; model: string } {
  const at = id.indexOf(CHOICE_SEPARATOR);
  return at < 0 ? { model: id } : { profileId: id.slice(0, at), model: id.slice(at + 1) };
}

function otherContinuationsOf(
  profileId: string | undefined,
  continuations: readonly NativeProfileContinuation[] | undefined,
): NativeProfileContinuation[] {
  if (!profileId || !continuations?.length) return [];
  const seen = new Set<string>([profileId]);
  const list: NativeProfileContinuation[] = [];
  for (const item of continuations) {
    if (seen.has(item.profile.id)) continue;
    seen.add(item.profile.id);
    list.push(item);
  }
  return list;
}

export function sessionProviders(
  profileId: string | undefined,
  providerLabel: string | undefined,
  currentModels: Choice[],
  continuations: readonly NativeProfileContinuation[] | undefined,
  profiles: readonly NativeBackendProfile[],
): ModelProviderChoices[] | undefined {
  const others = otherContinuationsOf(profileId, continuations);
  if (!others.length) return undefined;
  const entries: ModelProviderChoices[] = [{ id: profileId!, label: providerLabel ?? profileId!, models: currentModels }];
  for (const item of others) {
    entries.push({
      id: item.profile.id,
      label: item.profile.name,
      models: item.models.map((model) => catalogModelChoice(model, composeChoice(item.profile.id, model.value), item.profile.name)),
    });
  }
  const order = new Map(profiles.map((profile, index) => [profile.id, index]));
  return entries.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

function NativeModelPicker({ open, setOpen, changeModel, session, serverId, catalog, continuations, profiles, providerLabel, modelFallback, loading, refreshing, catalogError, disabled, blockedReason, onError, onSessionChanged, onSwitchingChange, refreshCatalog }: {
  open: boolean;
  setOpen: (open: boolean) => void;
  changeModel: (value: string) => Promise<Session | undefined>;
  session: Session;
  serverId?: string;
  catalog: ModelInfo[];
  /** Providers the conversation can move to in place; their models join the list under their name. */
  continuations?: NativeProfileContinuation[];
  /** The backend's providers in configured order, so the provider column keeps the settings' order. */
  profiles: NativeBackendProfile[];
  providerLabel?: string;
  modelFallback?: NativeModelFallback;
  loading: boolean;
  /** A catalog read is in flight, also one behind a list already shown. */
  refreshing: boolean;
  catalogError: string;
  disabled: boolean;
  /** Why the control is unavailable, carried as a native tooltip: a disabled button fires no hover. */
  blockedReason?: string;
  onError: (message: string) => void;
  onSessionChanged: (session: Session) => void;
  onSwitchingChange: (switching: boolean) => void;
  refreshCatalog?: () => void;
}) {
  const { t } = useLingui();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const [picked, setPicked] = useState<string>();
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const sessionId = session.id;

  // A local pick bridges the session refresh; offline sessions can store it for the next open.
  useEffect(() => { setPicked(undefined); }, [session.model, session.backendProfileId]);

  const profileId = session.backendProfileId;
  const usageProfileId = profileId ?? session.nativeRuntime?.profileId;
  const otherContinuations = useMemo(() => otherContinuationsOf(profileId, continuations), [profileId, continuations]);
  const grouped = Boolean(profileId && otherContinuations.length);
  const currentModels: Choice[] = useMemo(() => catalog.map((item) => catalogModelChoice(
    item, grouped ? composeChoice(profileId!, item.value) : item.value, grouped ? providerLabel : undefined,
  )), [catalog, grouped, profileId, providerLabel]);
  // The current provider first in the settings' order with the others, each with its own models.
  const providers = useMemo<ModelProviderChoices[] | undefined>(
    () => (grouped ? sessionProviders(profileId, providerLabel, currentModels, otherContinuations, profiles) : undefined),
    [grouped, profileId, providerLabel, currentModels, otherContinuations, profiles],
  );
  const models: Choice[] = useMemo(() => providers ? providers.flatMap((provider) => provider.models) : currentModels, [providers, currentModels]);
  const backendId = sessionBackend(session);
  const selectionFromNativeCatalog = backendSelection(backendId, catalog, session.model);
  const correctedSelection = launchSelection(catalog, selectionFromNativeCatalog);
  const selectionValue = picked ?? correctedSelection;
  const selection = parseSelection(selectionValue);
  const model = currentModels.some((item) => item.id === (grouped ? composeChoice(profileId!, selection.model) : selection.model)) ? selection.model : undefined;
  const params = useMemo(() => catalogParams(catalog, model ?? '', selection.params), [catalog, model, selectionValue]);
  const configured = (updated: Session) => {
    if (updated.configPending) setOpen(false);
    onSessionChanged(updated);
  };

  const apply = (value: string) => {
    if (!value) return;
    setPicked(value);
    void changeModel(value).then(updated => {
      if (!updated) setPicked(undefined);
      else if (updated.configPending) setOpen(false);
    });
  };

  const switchProfile = (target: NativeProfileContinuation, value: string) => {
    onSwitchingChange(true);
    void api.nativeSwitchProfile(sessionId, target.profile.id, value)
      .then(configured)
      .catch((error) => { errorRef.current(errorMessage(error, t`无法切换模型`)); })
      .finally(() => { onSwitchingChange(false); });
  };

  const choose = (id: string) => {
    const chosen = splitChoice(id);
    const target = chosen.profileId && chosen.profileId !== profileId ? otherContinuations.find((item) => item.profile.id === chosen.profileId) : undefined;
    // Effort, Fast and the context window carry over to the new model wherever it accepts them.
    if (target) switchProfile(target, pickedSelection(target.models, chosen.model, selection.params));
    else apply(pickedSelection(catalog, chosen.model, selection.params));
  };

  return (
    <Tip label={disabled ? blockedReason : undefined}><div className="flex min-w-0 items-end">
      <ModelPicker
        open={open}
        onOpenChange={setOpen}
        inlineParams={mobile}
        paramsInTrigger
        side="top"
        models={models}
        {...(providers ? { providers, activeProviderId: profileId, providerSwitchNote: t`切换后，新提供商会收到会话上下文。` } : { providerLabel })}
        {...(model ? { value: grouped ? composeChoice(profileId!, model) : model, params } : {})}
        modelFallback={modelFallback}
        placeholder={t({ message: '选择模型', context: 'terminal-model-picker-label' })}
        usageTarget={{ serverId, backendId, profileId: usageProfileId, sessionId: usageProfileId ? undefined : sessionId }}
        refreshCatalog={refreshCatalog}
        loading={loading}
        refreshing={refreshing}
        error={catalogError}
        onRetry={refreshCatalog}
        disabled={disabled}
        onChange={choose}
        onParamChange={(id, value) => { if (model) apply(catalogSelection(catalog, model, { ...selection.params, [id]: value }, id)); }}
      />
    </div></Tip>
  );
}

/**
 * The controls a native conversation's composer carries: permission and mode, skills and tools,
 * the model, and which Agents it may call. Picks are saved with the session and apply at the next launch.
 */
export function useNativeComposerControls({ session, backendCapabilities, backendId, mobileViewport, archived, remoteSession, busy, paneAnswers, approval, requestedApproval, approvalWarning, changeApproval, mode, changeMode, modeFallback, pickersBlocked, pickerBlocked, catalog, continuations, profiles, providerLabel, modelFallback, catalogLoading, catalogError, onRetryCatalog, onSwitchingModel, onRememberModel, onSessionChanged, onError }: {
  session: Session;
  backendCapabilities: NativeBackendCapabilities | undefined;
  backendId: NativeBackendId;
  mobileViewport: boolean;
  archived: boolean;
  remoteSession: boolean;
  busy: boolean;
  /** The CLI answers in its pane as well, so a permission change waits for the turn to end. */
  paneAnswers: boolean;
  approval: string;
  requestedApproval?: string;
  approvalWarning?: Record<string, string>;
  changeApproval: (next: string) => void;
  mode: string | undefined;
  changeMode: (next: string) => void;
  modeFallback?: NativeModeFallback;
  pickersBlocked: boolean;
  pickerBlocked: string | undefined;
  catalog: ModelInfo[];
  continuations: NativeProfileContinuation[] | undefined;
  profiles: NativeBackendProfile[];
  providerLabel: string | undefined;
  modelFallback?: NativeModelFallback;
  catalogLoading: boolean;
  catalogError: string;
  onRetryCatalog: () => void;
  onSwitchingModel: (switching: boolean) => void;
  onRememberModel?: ((model: string) => void) | undefined;
  onSessionChanged: (session: Session) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const [pickerRequest, setPickerRequest] = useState<{ picker: 'model' | 'permissions' }>();
  const openPicker = useCallback((picker: 'model' | 'permissions') => setPickerRequest({ picker }), []);
  const modelOpen = pickerRequest?.picker === 'model';
  const permissionsOpen = pickerRequest?.picker === 'permissions';
  const setModelOpen = useCallback((open: boolean) => setPickerRequest(open ? { picker: 'model' } : undefined), []);
  const changeModel = useCallback(async (value: string) => {
    onSwitchingModel(true);
    try {
      const updated = await api.nativeSetModel(session.id, value);
      onSessionChanged(updated);
      onRememberModel?.(updated.model ?? value);
      return updated;
    } catch (error) {
      onError(errorMessage(error, t`无法切换模型`));
      return undefined;
    } finally { onSwitchingModel(false); }
  }, [session.id, onSwitchingModel, onSessionChanged, onRememberModel, onError, t]);
  const warning = approvalWarning ? localizedText(approvalWarning) : undefined;
  const options = backendCapabilities?.permissions;
  const requested = options?.find(item => item.id === requestedApproval);
  const warningBadge = !!(modeFallback || warning || requested || options?.find(item => item.id === approval)?.tone === 'warning');
  // Without the backend's permissions there is no name to show, only an id.
  const approvalSummary = useMemo(() => (backendCapabilities?.permissions.length ? <ApprovalSummary mode={approval} options={backendCapabilities.permissions} warningBadge={warningBadge} /> : undefined), [approval, backendCapabilities, warningBadge]);
  const approvalPicker = useMemo(() => (backendCapabilities?.permissions.length ? (
    <ApprovalPicker
      open={permissionsOpen}
      onOpenChange={open => setPickerRequest(open ? { picker: 'permissions' } : undefined)}
      compact={!mobileViewport}
      value={approval}
      requestedApproval={requested?.label}
      approvalWarning={warning}
      backendId={backendId}
      modeFallback={modeFallback}
      options={backendCapabilities.permissions}
      onChange={changeApproval}
      {...(backendCapabilities.supportsModeSelection ? { modes: backendCapabilities.modes, mode, onModeChange: changeMode } : {})}
      disabled={pickersBlocked || !backendCapabilities.supportsPermissionSelection}
      note={paneAnswers && busy ? t`本轮结束后生效` : undefined}
    />
  ) : undefined), [permissionsOpen, backendCapabilities, backendId, modeFallback, requested, warning, mobileViewport, approval, changeApproval, mode, changeMode, pickersBlocked, paneAnswers, busy, t]);
  const [toolGroupsValue, changeSessionToolGroups] = useSessionPick(session, 'toolGroups', NO_TOOL_GROUPS, onSessionChanged, onError);
  // A linked server picked here is what the project's next conversation starts with too; a conversation opened
  // without a project sits in a system project of its own, so it shares the scope of those.
  const projectSystem = useLists((state) => state.projects.find((item) => item.id === session.projectId)?.system);
  const pickScope = projectSystem === 'task-workspace' ? PROJECTLESS_PICK_SCOPE : session.projectId;
  const changeToolGroups = useCallback((next: ToolGroupId[]) => {
    // Only a change of the machines is remembered: switching a plugin here says nothing about them.
    const servers = (groups: readonly string[]) => serverGroups(groups).join(',');
    if (!remoteSession && servers(next) !== servers(toolGroupsValue)) rememberServerGroups(pickScope, next);
    changeSessionToolGroups(next);
  }, [changeSessionToolGroups, remoteSession, pickScope, toolGroupsValue]);
  // A running CLI or app-server is restarted once it rests to take the change; one not started yet launches with it.
  const toolsFootnote = session.terminalId || session.nativeSessionId ? t`Agent 空闲时重启后生效` : undefined;
  const [extensionsOffValue, changeExtensionsOff] = useSessionPick(session, 'extensionsOff', NO_EXTENSIONS_OFF, onSessionChanged, onError);
  const pluginToolRows = usePluginToolGroups(toolGroupsValue).rows.length;
  const linkableServersOffered = useLinkableServers(toolGroupsValue, !archived && !remoteSession).offered;
  const phonesOffered = (useControllablePhones(toolGroupsValue).offered || pluginToolRows > 0 || linkableServersOffered) && offersRiffetTools(backendCapabilities);
  const extensionToggles = session.projectId ? offersExtensionToggles(backendCapabilities) : undefined;
  const extensionPick = useMemo(() => (extensionToggles && session.projectId
    ? { backendId, ...(session.backendProfileId ? { profileId: session.backendProfileId } : {}), projectId: session.projectId,
        ...(session.agentMemberId ? { sessionId: session.id } : {}), toggles: extensionToggles, off: extensionsOffValue, onChange: changeExtensionsOff }
    : undefined), [extensionToggles, backendId, session.backendProfileId, session.projectId, session.agentMemberId, session.id, extensionsOffValue, changeExtensionsOff]);
  const extensionsOffered = useExtensionsOffered(archived ? undefined : extensionPick);
  // A called conversation cannot call further (docs/AGENT-CALLS.md §3).
  const callsOffered = !(remoteSession && session.agentMemberId) && session.origin?.kind !== 'call' && session.origin?.kind !== 'room' && offersRiffetTools(backendCapabilities);
  const origin = session.origin?.kind;
  const screenAccess = remoteSession ? undefined : origin === 'call' ? 'received'
    : callsOffered && !session.agentMemberId && (!origin || origin === 'fork' || origin === 'handoff' || origin === 'attempt') ? 'delegate' : undefined;
  const serverId = serverOfObject(session.id) ?? serverOfObject(session.projectId);
  const { catalog: catalogStore, nav } = useStores();
  const projects = useLists((state) => state.projects);
  const nativeBackendDefaults = useSettings((state) => state.nativeBackendDefaults);
  const conversationRules = useSettings((state) => state.conversationRules);
  const ruleContext = useMemo(() => {
    const project = projects.find((item) => item.id === session.projectId);
    const originProject = project?.worktree ? projects.find((item) => item.id === project.worktree?.originProjectId) : undefined;
    const effectiveModel = nativeBackendDefaults?.[backendId]?.model;
    return {
      ...(project ? { project } : {}),
      ...(originProject ? { originProject } : {}),
      ...(effectiveModel ? { effectiveModel } : {}),
    };
  }, [projects, session.projectId, nativeBackendDefaults, backendId]);
  const { matched: matchedRules } = useMatchedConversationRules(
    conversationRules,
    { ...session, backendId },
    ruleContext,
    !archived && !remoteSession,
  );
  const rulesPick = useMemo(() => (matchedRules.length > 0
    ? { items: matchedRules, off: extensionsOffValue, onChange: changeExtensionsOff, onManage: () => nav.openSettings('rules') }
    : undefined), [matchedRules, extensionsOffValue, changeExtensionsOff, nav]);
  const catalogBackends = useCatalog((state) => serverId ? state.remoteBackends[serverId] : state.backends);
  useEffect(() => {
    if (callsOffered && serverId) void catalogStore.loadRemote(serverId);
  }, [callsOffered, serverId, catalogStore]);
  const teamMembers = useLists((state) => state.teamMembers);
  const agentMentions = useMemo<AgentMentionSource | undefined>(
    () => callsOffered && catalogBackends ? { projectId: session.projectId, serverId, backends: catalogBackends, members: serverId ? [] : teamMembers, ...(session.agentMemberId ? { currentMemberId: session.agentMemberId } : {}) } : undefined,
    [callsOffered, session.projectId, serverId, catalogBackends, teamMembers, session.agentMemberId],
  );
  const toolsPicker = useMemo(() => (!archived && (phonesOffered || extensionsOffered || callsOffered || matchedRules.length > 0)
    ? <ToolsPicker value={toolGroupsValue} onChange={changeToolGroups} extensions={extensionPick} rules={rulesPick} agents={callsOffered} servers={!remoteSession} screenAccess={screenAccess} onError={onError} footnote={toolsFootnote} ruleFootnote={session.terminalId || session.nativeSessionId ? t`下条消息生效` : undefined} />
    : undefined), [archived, phonesOffered, extensionsOffered, callsOffered, matchedRules.length, extensionPick, rulesPick, remoteSession, screenAccess, toolGroupsValue, changeToolGroups, onError, toolsFootnote, session.terminalId, session.nativeSessionId, t]);
  const modelPicker = useMemo(() => (backendCapabilities?.supportsModelSelection
    ? <NativeModelPicker open={modelOpen} setOpen={setModelOpen} changeModel={changeModel} session={session} serverId={serverId} catalog={catalog} continuations={continuations} profiles={profiles} providerLabel={providerLabel} modelFallback={modelFallback} loading={catalogLoading && !catalog.length} refreshing={catalogLoading} catalogError={catalogError} disabled={pickersBlocked} {...(pickerBlocked ? { blockedReason: pickerBlocked } : {})} onError={onError} onSessionChanged={onSessionChanged} onSwitchingChange={onSwitchingModel} refreshCatalog={onRetryCatalog} />
    : undefined), [modelOpen, setModelOpen, changeModel, backendCapabilities?.supportsModelSelection, session, serverId, catalog, continuations, profiles, providerLabel, modelFallback, catalogLoading, catalogError, pickersBlocked, pickerBlocked, onError, onSessionChanged, onSwitchingModel, onRetryCatalog]);
  return { pickerRequest, openPicker, changeModel, approvalSummary, approvalPicker, toolsPicker, modelPicker, agentMentions };
}
