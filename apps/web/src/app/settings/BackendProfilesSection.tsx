/**
 * Model providers, one list per Agent; Agent launch settings live in AgentSettingsSection.
 *
 * A provider is where a CLI gets its models: either the CLI's own login, or a gateway addressed
 * by URL and key. The list shows one row per provider and opens one editor at a time, so the
 * page stays readable as providers accumulate. A session picks its provider when it is created
 * and keeps it, which is why removing one that sessions still use is refused rather than
 * silently redirected.
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { isModelChatBackendId, matchConversationRules, type AppSettings, type PluginAction, type ModelContextWindows, type ModelInfo, type ModelInputModalities, type ModelSourceDescriptor, type NativeBackendId, type NativeBackendProfileSettings, type NativeBackendProfileSettingsUpdate, type NativeModelApiProtocol, type NativeModelSource, type PluginDescriptor } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowLeft, IconCpu, IconPlus, IconRefreshCw, IconSave, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState, Input, Select, Spinner, StatusDot, UnderlineTabs, underlineTabId } from '@/components/ui/controls';
import { SecretInput } from '@/components/ui/secret-input';
import { api, type ProjectRecord } from '@/lib/api';
import { backendLabel, backendSelection } from '@/lib/backends';
import { confirmDialog, useDiscardGuard } from '@/lib/dialogs';
import { loadPlugins, modelSourcesFor, reloadPlugins, usePlugins, type ModelSourceEntry } from '@/lib/plugins';
import { LEGACY_DEFAULT_BACKEND_ID } from '@/lib/legacy-identity';
import { catalogParams, catalogSelection, parseSelection } from '@/lib/models';
import { isLoopbackHost } from '@/lib/platform';
import { toast } from '@/lib/toast';
import { compareText } from '@/lib/i18n/format';
import { cleanLabel, errorMessage } from '@/lib/utils';
import { settingsPagesOf } from '@/plugins/catalog';
import { useSettingsPages } from '@/plugins/registry';
import { invalidateModelUsage } from '@/lib/usage-store';
import { ModelPicker } from '../session/ModelPicker';
import { useCatalog, useNav, useStores } from '../state/stores';
import type { ProviderSettingsTarget } from '../state/uiStore';
import { PluginFlowDialog } from '../plugins/PluginFlowDialog';
import { ProviderModelList } from './ProviderModelList';
import { useProviderModelProbe } from './useProviderModelProbe';
import { SettingsGroup, SettingsLinkRow, SettingsRow } from './SettingsLayout';
import { ProviderUsage } from './ProviderUsage';
import { Tip } from '@/components/ui/tooltip';

/** Scalar fields the editor writes. `enabledModels` is an array and is compared separately. */
const fields = ['name', 'executable', 'configDir', 'sourceDir', 'apiEndpoint', 'apiProtocol', 'defaultModel', 'disableAutoUpdate', 'modelSource'] as const;
const modelApis: Array<{ value: NativeModelApiProtocol; label: string }> = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'google-generative-ai', label: 'Google Gemini' },
];

/** A source an enabled plugin provides, and the two states that are not a source. */
type SourceChoice = NativeModelSource | 'login' | 'custom';
type Overridable = ModelSourceDescriptor['overridable'];
const anyField: Overridable = ['apiEndpoint', 'apiKey'];

/**
 * Agents that only use their own login do not offer a configurable API endpoint.
 */
const extras: Partial<Record<NativeBackendId, { endpoint?: false }>> = {
  droid: { endpoint: false },
  traex: { endpoint: false },
};

/**
 * Each CLI builds its request path differently: Claude appends `/v1/messages` to the base URL
 * while Codex appends directly, so the same gateway is written with and without the version
 * segment. Getting this wrong fails at the first turn rather than at save time.
 */
type EndpointHints = Partial<Record<NativeBackendId, { placeholder: string; hint: string }>>;

type Draft = NativeBackendProfileSettingsUpdate;
type AddDraft = { name?: string; source: SourceChoice; apiEndpoint: string; apiKey: string; apiProtocol?: NativeModelApiProtocol };
const PROVIDER_NAME_LENGTH = 80;
type Status =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ok'; count: number }
  | { kind: 'warn'; text: string }
  | { kind: 'error'; text: string };

const editable = (profile?: NativeBackendProfileSettings): Draft => ({
  name: profile?.name ?? '',
  executable: profile?.executable ?? '', configDir: profile?.configDir ?? '', sourceDir: profile?.sourceDir ?? '',
  apiEndpoint: profile?.apiEndpoint ?? '', defaultModel: profile?.defaultModel ?? '',
  apiProtocol: profile?.apiProtocol,
  disableAutoUpdate: profile?.disableAutoUpdate,
  enabledModels: profile?.enabledModels ?? null,
  modelInputModalities: profile?.modelInputModalities ?? {},
  modelContextWindows: profile?.modelContextWindows ?? {},
  modelSource: profile?.modelSource ?? null,
});

/** `null` means "every model" and differs from `[]`; the two must not collapse into one value. */
function sameModels(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === null || right === null) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Declarations are order-free, so compare them by id and by the set of types behind each id. */
function sameInputs(a: ModelInputModalities | null | undefined, b: ModelInputModalities | null | undefined): boolean {
  const left = Object.entries(a ?? {}).map(([id, types]) => [id, [...types].sort().join(',')] as const).sort((x, y) => compareText(x[0], y[0]));
  const right = Object.entries(b ?? {}).map(([id, types]) => [id, [...types].sort().join(',')] as const).sort((x, y) => compareText(x[0], y[0]));
  return left.length === right.length && left.every((entry, index) => entry[0] === right[index]?.[0] && entry[1] === right[index]?.[1]);
}

/** Windows compare by id and token count; key order means nothing. */
function sameWindows(a: ModelContextWindows | null | undefined, b: ModelContextWindows | null | undefined): boolean {
  const left = Object.entries(a ?? {});
  return left.length === Object.keys(b ?? {}).length && left.every(([id, tokens]) => b?.[id] === tokens);
}

function changedFields(profile: NativeBackendProfileSettings, draft: Draft): Draft {
  const baseline = editable(profile);
  const patch: Record<string, unknown> = {};
  for (const key of fields) {
    if (draft[key] === baseline[key]) continue;
    // Text fields clear with an empty string; optional source/protocol enums clear with null.
    patch[key] = key === 'disableAutoUpdate' ? draft[key] === true : draft[key] ?? (key === 'modelSource' || key === 'apiProtocol' ? null : '');
  }
  if (!sameModels(draft.enabledModels, baseline.enabledModels)) patch.enabledModels = draft.enabledModels ?? null;
  // `null` drops every declaration, which is the only value that restores the backend's own answer.
  if (!sameInputs(draft.modelInputModalities, baseline.modelInputModalities)) {
    patch.modelInputModalities = Object.keys(draft.modelInputModalities ?? {}).length ? draft.modelInputModalities : null;
  }
  if (!sameWindows(draft.modelContextWindows, baseline.modelContextWindows)) {
    patch.modelContextWindows = Object.keys(draft.modelContextWindows ?? {}).length ? draft.modelContextWindows : null;
  }
  // A provider the CLI supplies has no stored record until its first save, and the server names a
  // new record after its id unless told otherwise. Always sending the name keeps the CLI's own
  // name instead of letting an unrelated edit rewrite it to something like `local`.
  if (Object.keys(patch).length) patch.name = draft.name;
  return patch as Draft;
}

/** Cursor's built-in provider is stored in `cursor-cli.json`, which keeps neither a name nor a model selection, and stays. */
const cursorBuiltin = (provider: NativeBackendProfileSettings) => provider.backendId === 'cursor' && provider.id === 'default';

/** The name the Agent switch and the provider lines use, shorter than the full one for DeepSeek Harness. */
function shortLabel(id: NativeBackendId): string {
  if (id === 'dsh') return 'DeepSeek';
  return backendLabel(id);
}

/**
 * Mirrors the server's `modelSourceOf`: a saved gateway adapter nothing provides runs as the profile's own API
 * connection. An uninstalled plugin leaves no declaration behind, so an unknown source falls back too.
 */
function runsAsApi(profile: Pick<NativeBackendProfileSettings, 'modelSource' | 'apiEndpoint'> | undefined, plugins: PluginDescriptor[] | undefined): boolean {
  if (!plugins || !profile?.modelSource || !profile.apiEndpoint?.trim()) return false;
  const declared = plugins.flatMap((plugin) => plugin.contributes.modelSources ?? []).find((item) => item.id === profile.modelSource);
  return !declared || declared.role === 'adapter';
}

/** A gateway named by its host and port, which is what tells two of them apart; the rest of the address is in its editor. */
function endpointHost(endpoint: string): string {
  try { return new URL(endpoint).host || endpoint; } catch { return endpoint.replace(/^https?:\/\//i, '').replace(/\/+$/, ''); }
}

/** The suggested name can go into the saved profile. The address may still be incomplete while typing. */
function defaultProviderName(label: string | undefined, endpoint?: string): string {
  let host = '';
  if (!label && endpoint) {
    try {
      const url = new URL(endpoint);
      if (url.protocol === 'http:' || url.protocol === 'https:') host = url.host;
    } catch { /* An incomplete address has no name yet. */ }
  }
  return cleanLabel((label || host).replace(/\0/g, '')).slice(0, PROVIDER_NAME_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trim();
}

function endpointDescription(endpoint: string | null | undefined, hint?: string) {
  if (!endpoint) return hint;
  let url: URL;
  try { url = new URL(endpoint); } catch { return hint; }
  if (url.protocol !== 'http:' || isLoopbackHost(url.hostname)) return hint;
  return <>{hint}<span role="status" className="block text-warning"><Trans>HTTP 会明文传输 API Key 和消息内容</Trans></span></>;
}

/**
 * Where a provider's models come from, the line under its name. `sources` is undefined until the plugins load; only then
 * can a saved source be called unavailable, which happens when the plugin providing it is off or not on this server.
 */
function providerSource(profile: NativeBackendProfileSettings, sources: ModelSourceEntry[] | undefined, plugins: PluginDescriptor[] | undefined): string {
  const source = profile.modelSource ? sources?.find((entry) => entry.source.id === profile.modelSource) : undefined;
  return profile.modelSource && !(!source && runsAsApi(profile, plugins))
    ? source?.source.label ?? (sources ? `${profile.modelSource} · ${i18n._(msg`不可用`)}` : profile.modelSource)
    : profile.apiEndpoint ? endpointHost(profile.apiEndpoint) : i18n._(msg`${shortLabel(profile.backendId)} CLI 自带登录`);
}

/** The row's value: how many models the provider offers in session pickers. */
function providerModels(profile: NativeBackendProfileSettings): string {
  return profile.enabledModels ? i18n._(msg`${profile.enabledModels.length} 个模型`) : i18n._(msg`全部模型`);
}

function StatusLine({ status }: { status: Status }) {
  const { t } = useLingui();
  if (status.kind === 'loading') return <span className="inline-flex items-center gap-2 text-xs text-fg-3"><Spinner /><Trans>读取中…</Trans></span>;
  if (status.kind === 'idle') return <span className="text-xs text-fg-3"><Trans>尚未检测</Trans></span>;
  // Available is the normal state: the model count is what is left to say.
  if (status.kind === 'ok') return <span role="status" className="text-xs text-fg-3"><Trans>{status.count} 个模型</Trans></span>;
  const tone = status.kind === 'warn' ? 'warning' : 'danger';
  const text = status.text;
  return <Tip label={text}><span role="status" className="inline-flex min-w-0 items-start gap-1.5 text-xs text-fg-2"><StatusDot tone={tone} className="mt-1 shrink-0" /><span className="min-w-0 break-words">{text}</span></span></Tip>;
}

export function BackendProfilesSection({ settings, project, initialTarget, onTargetHandled, onRefresh, onDirtyChange, onBusyChange, onOpenPage, onError }: {
  settings: AppSettings;
  project?: ProjectRecord;
  initialTarget?: ProviderSettingsTarget;
  onTargetHandled?: (token: number) => void;
  /** Re-reads the agent list and the open conversation's catalog for the pickers. Those reads can start CLIs, so a write does not wait on them. */
  onRefresh: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  /** Opens a settings page a plugin contributes. */
  onOpenPage: (pageId: string) => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const endpointHints: EndpointHints = {
    claude: { placeholder: 'https://gateway.example.com', hint: t`需兼容 Anthropic Messages API，地址不要带 /v1` },
    codex: { placeholder: 'https://gateway.example.com/v1', hint: t`需兼容 OpenAI Responses API，地址要带 /v1` },
    dsh: { placeholder: 'https://api.deepseek.com', hint: t`需兼容 DeepSeek 接口` },
    cursor: { placeholder: 'https://gateway.example.com', hint: t`需兼容 Cursor 接口` },
  };
  // Writes to the per-backend defaults go through the settings store's queue, which builds each one from the latest defaults.
  const { nav, ui, settings: settingsStore } = useStores();
  // Only the Agents the server offers now: one whose plugin is off is not listed.
  const offered = useCatalog((state) => state.backends);
  const ids = useMemo(() => offered.filter((entry) => !isModelChatBackendId(entry.backendId)).map((entry) => entry.backendId), [offered]);
  const providerPanelId = useId();
  const detail = useNav((state) => state.settingsDetail);
  const selectedBackend = useNav((state) => state.visit.state.settingsProviderBackend);
  const preferredBackend = detail?.kind === 'provider' ? detail.backendId : initialTarget?.backendId ?? selectedBackend ?? settings.defaultBackendId;
  const backendId = ids.find((id) => id === preferredBackend) ?? ids[0] ?? settings.defaultBackendId ?? LEGACY_DEFAULT_BACKEND_ID;
  const handledTargetToken = useRef(0);
  const consumes = useCatalog((state) => state.backends.find((entry) => entry.backendId === backendId)?.capabilities.consumesProtocols);
  const [providers, setProviders] = useState<NativeBackendProfileSettings[]>([]);
  const [loadedBackendId, setLoadedBackendId] = useState<NativeBackendId | undefined>(undefined);
  const openId = detail?.kind === 'provider' && detail.backendId === backendId ? detail.profileId : '';
  const [draft, setDraft] = useState<Draft>({});
  const [source, setSource] = useState<SourceChoice>('login');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [adding, setAdding] = useState<AddDraft>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [profilesRequest, setProfilesRequest] = useState(0);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [catalog, setCatalog] = useState<ModelInfo[]>([]);
  const [reload, setReload] = useState(0);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [login, setLogin] = useState<{ pluginId: string; action: PluginAction }>();
  const [loginOpen, setLoginOpen] = useState(false);
  const plugins = usePlugins();
  const catalogRequest = useRef<AbortController | undefined>(undefined);
  // An Agent whose plugin brings settings pages is configured there, in place of a provider list.
  const settingsPages = settingsPagesOf(plugins, useSettingsPages(), backendId, 'providers');
  const ownPages = settingsPages.length > 0;

  const open = loadedBackendId === backendId ? providers.find((item) => item.id === openId) : undefined;
  const baseline = open ? editable(open) : undefined;
  const dirty = Boolean(open && baseline && (fields.some((key) => draft[key] !== baseline[key])
    || !sameModels(draft.enabledModels, baseline.enabledModels)
    || !sameInputs(draft.modelInputModalities, baseline.modelInputModalities)
    || !sameWindows(draft.modelContextWindows, baseline.modelContextWindows))) || Boolean(apiKey) || clearKey
    || Boolean(adding && (adding.name || adding.apiEndpoint || adding.apiKey || adding.source !== 'login'));
  const defaultProviderId = settings.nativeBackendDefaults?.[backendId]?.profileId ?? providers.find((item) => item.isDefault)?.id;
  const busy = saving || loading;

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    onBusyChange(saving);
    return () => onBusyChange(false);
  }, [saving, onBusyChange]);
  // Once per visit: the sources come from the plugins, which the settings dialog also reads on opening.
  useEffect(() => { void loadPlugins().catch((error) => onError(errorMessage(error, t`无法读取插件`))); }, []);
  const statusSource = adding?.source ?? (open ? source : undefined);
  useEffect(() => {
    if (statusSource && statusSource !== 'login' && statusSource !== 'custom') void loadPlugins().catch(() => undefined);
  }, [backendId, statusSource]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    setLoadedBackendId(undefined);
    setProviders([]);
    setAdding(undefined);
    setApiKey('');
    setClearKey(false);
    setSource('login');
    if (ownPages) {
      setLoadedBackendId(backendId);
      setLoading(false);
      return () => controller.abort();
    }
    void api.backendProfiles(backendId, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setProviders(result.profiles);
        setLoadedBackendId(backendId);
      }
    }).catch((error) => { if (!controller.signal.aborted) setLoadError(errorMessage(error, t`无法加载模型提供商`)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [backendId, profilesRequest, ownPages]);

  useEffect(() => {
    setDraft(editable(open));
    setSource(open?.modelSource ?? (open?.apiEndpoint ? 'custom' : 'login'));
    setApiKey('');
    setClearKey(false);
    if (open) setAdding(undefined);
  }, [open]);

  // A plugin can start the add form with a source pre-selected.
  useEffect(() => {
    if (!initialTarget || initialTarget.token === handledTargetToken.current) return;
    if (loading || ownPages || loadedBackendId !== backendId) return;
    if (initialTarget.kind === 'add' && !plugins) return;
    handledTargetToken.current = initialTarget.token;
    onTargetHandled?.(initialTarget.token);
    if (initialTarget.kind === 'edit') {
      const profile = providers.find((item) => item.id === initialTarget.profileId);
      if (profile) nav.setSettingsDetail({ kind: 'provider', backendId, profileId: profile.id });
    } else {
      const availableSources = modelSourcesFor(plugins!, backendId, consumes);
      if (!availableSources.some((entry) => entry.source.id === initialTarget.modelSource)) return;
      nav.updateVisit({ settingsProviderBackend: backendId });
      setAdding({ source: initialTarget.modelSource, apiEndpoint: '', apiKey: '' });
    }
  }, [initialTarget, backendId, loading, ownPages, loadedBackendId, providers, plugins, consumes, onTargetHandled, nav]);

  // Only the open provider is checked. The catalog reflects saved settings and reloads after a
  // save, so the editor never needs a button the user has to remember to press.
  useEffect(() => {
    catalogRequest.current?.abort();
    setCatalog([]);
    if (!openId || ownPages) { setStatus({ kind: 'idle' }); return; }
    const controller = new AbortController();
    catalogRequest.current = controller;
    setStatus({ kind: 'loading' });
    void api.backendCatalog(backendId, openId, project?.id, controller.signal, true).then((entry) => {
      if (controller.signal.aborted) return;
      setCatalog(entry.available ? entry.models : []);
      setStatus(!entry.available
        ? { kind: 'error', text: entry.reason ?? t`当前不可用` }
        : entry.reason ? { kind: 'warn', text: t`CLI 可用，但读取模型失败：${entry.reason}` } : { kind: 'ok', count: entry.models.length });
    }).catch((error) => { if (!controller.signal.aborted) setStatus({ kind: 'error', text: errorMessage(error, t`检测失败`) }); });
    return () => controller.abort();
  }, [backendId, openId, project?.id, reload]);

  const { confirm: leave } = useDiscardGuard(dirty);

  const returnToProviders = () => nav.back(() => nav.setSettingsDetail(undefined));

  const openProvider = (profileId: string) => {
    if (busy) return;
    void nav.navigate(() => nav.setSettingsDetail({ kind: 'provider', backendId, profileId }), {
      history: 'push', keepUnderlying: true, state: { settingsProviderBackend: backendId, settingsQuery: nav.getVisit().state.settingsQuery },
    });
  };

  const changeBackend = async (next: NativeBackendId) => {
    if (next === backendId || busy) return;
    if (detail) {
      await nav.navigate(() => nav.setSettingsDetail(undefined), {
        history: 'replace', keepUnderlying: true, state: { settingsProviderBackend: next, settingsQuery: nav.getVisit().state.settingsQuery },
      });
    } else if (await leave()) nav.updateVisit({ settingsProviderBackend: next });
  };

  const save = async () => {
    if (!open || busy) return;
    if (needsEndpoint) return;
    const patch: Draft = { ...changedFields(open, draft), ...(backendId === 'antigravity' ? { apiProtocol: source === 'custom' ? 'google-generative-ai' as const : null } : {}), ...(apiKey ? { apiKey } : clearKey || credentialsSourceChanged ? { apiKey: null } : {}) };
    if (!Object.keys(patch).length) return;
    setSaving(true);
    try {
      const saved = await api.updateBackendProfile(backendId, open.id, patch);
      setProviders((current) => current.map((item) => item.id === saved.id ? { ...saved, isDefault: saved.isDefault ?? item.isDefault } : item));
      setDraft(editable(saved));
      setConnectionRevision((value) => value + 1);
      if (['apiEndpoint', 'apiKey', 'modelSource', 'apiProtocol', 'configDir', 'executable', 'sourceDir'].some((field) => field in patch)) {
        invalidateModelUsage({ serverId: '', backendId, profileId: saved.id });
      }
      setSource(saved.modelSource ?? (saved.apiEndpoint ? 'custom' : 'login'));
      setApiKey('');
      setClearKey(false);
      setReload((value) => value + 1);
      if (patch.defaultModel !== undefined) {
        // The server already moved this provider's default model; mirror it into the cached defaults.
        void settingsStore.syncBackendDefaults(backendId, (current) => {
          if (current?.model === undefined || (current.profileId ?? providers.find((item) => item.isDefault)?.id) !== saved.id) return undefined;
          const { model: _dropped, ...rest } = current;
          return saved.defaultModel ? { ...rest, model: saved.defaultModel } : rest;
        });
      }
      void onRefresh();
    } catch (error) { onError(errorMessage(error, t`无法保存，请检查输入后重试。`)); }
    finally { setSaving(false); }
  };

  const create = async () => {
    if (!adding || busy || !canCreate) return;
    const intent = nav.beginNavigationIntent();
    let created: NativeBackendProfileSettings | undefined;
    setSaving(true);
    try {
      created = await api.createBackendProfile(backendId, {
        name: addingName.trim(),
        ...addingConnection,
      });
      void onRefresh();
    } catch (error) { onError(errorMessage(error, t`无法添加提供商`)); }
    finally { if (!created) setSaving(false); }
    if (!created) return;

    const provider = created;
    const finish = () => {
      setProviders((current) => [...current, provider]);
      setAdding(undefined);
      setSaving(false);
    };
    if (intent !== nav.getNavigationRevision()) {
      finish();
      return;
    }
    // The saved form no longer owns the leave guard when the provider detail opens.
    flushSync(() => {
      finish();
      onBusyChange(false);
      onDirtyChange(false);
    });
    if (intent === nav.getNavigationRevision()) openProvider(provider.id);
  };

  const remove = async (provider: NativeBackendProfileSettings) => {
    if (busy) return;
    if (!await confirmDialog({ title: t`删除「${provider.name}」？`, description: t`保存的地址和 API Key 会一并删除。`, confirmLabel: t({ message: '删除', context: 'settings-delete-action' }), destructive: true })) return;
    setSaving(true);
    try {
      await api.deleteBackendProfile(backendId, provider.id);
      setProviders((current) => current.filter((item) => item.id !== provider.id));
      void settingsStore.syncBackendDefaults(backendId, (defaults) => {
        if (defaults?.profileId !== provider.id) return undefined;
        const { profileId: _removed, ...remaining } = defaults;
        return remaining;
      });
      setProfilesRequest((value) => value + 1);
      if (openId === provider.id) {
        nav.setSettingsDetail(undefined);
        nav.updateVisit({ settingsProviderBackend: backendId });
      }
      setApiKey('');
      setClearKey(false);
      void onRefresh();
    } catch (error) { onError(errorMessage(error, t`无法删除提供商`)); }
    finally { setSaving(false); }
  };

  const makeDefault = async (provider: NativeBackendProfileSettings) => {
    if (busy) return;
    setSaving(true);
    try {
      // Only the model belongs to a provider: another gateway lists other models. The approval and
      // mode are this CLI's own new-session preferences, so they follow the switch.
      await settingsStore.updateBackendDefaults(backendId, (previous) => {
        const { model: _providerModel, ...shared } = previous ?? {};
        return { ...(previous?.profileId === provider.id ? previous : shared), profileId: provider.id };
      });
      void onRefresh();
    } catch (error) { onError(errorMessage(error, t`无法保存默认提供商`)); }
    finally { setSaving(false); }
  };

  const hint = endpointHints[backendId];
  // pi speaks every listed API. An Agent that consumes several protocols (Grok Build) offers those, the first it lists being its default.
  const apiChoices = backendId === 'pi' ? modelApis : modelApis.filter((protocol) => consumes?.includes(protocol.value));
  const choosesApi = backendId === 'pi' || apiChoices.length > 1;
  const defaultApi = backendId === 'pi' ? 'openai-completions' : apiChoices.find((protocol) => protocol.value === consumes?.[0])?.value ?? apiChoices[0]?.value;
  const extra = extras[backendId] ?? {};
  const allowsCustomApi = extra.endpoint !== false;
  const sources = plugins ? modelSourcesFor(plugins, backendId, consumes) : undefined;
  const connectableSources = (sources ?? []).filter((entry) => entry.source.role !== 'adapter');
  const canAddProvider = allowsCustomApi || connectableSources.length > 0;
  const startAdding = () => setAdding({ source: allowsCustomApi ? 'custom' : connectableSources[0]?.source.id ?? 'login', apiEndpoint: '', apiKey: '' });
  const canConfigureSource = canAddProvider || Boolean(open?.modelSource);
  const sourceEntry = (choice: SourceChoice) => sources?.find((entry) => entry.source.id === choice);
  const knownSource = (choice: SourceChoice) => plugins?.flatMap((plugin) => plugin.contributes.modelSources ?? []).find((item) => item.id === choice);
  const isApi = (choice: SourceChoice) => choice === 'custom' || knownSource(choice)?.role === 'adapter' || (choice === open?.modelSource && runsAsApi(open, plugins));
  const savedSource = open?.modelSource ?? (open?.apiEndpoint ? 'custom' : 'login');
  const credentialsSourceChanged = source !== savedSource && !(isApi(source) && isApi(savedSource));
  const needsEndpoint = isApi(source) && !draft.apiEndpoint?.trim() && !(open?.modelSource === source && !open.apiEndpoint);
  const overridable = (choice: SourceChoice): Overridable => isApi(choice) ? anyField : choice === 'login' ? [] : sourceEntry(choice)?.source.overridable ?? [];
  const named = source === 'login' || source === 'custom' ? undefined : source;
  const namedEntry = named ? sourceEntry(named) : undefined;
  const openOverridable = overridable(source);
  const editorCatalog = useMemo(() => (draft.modelSource !== baseline?.modelSource && !(isApi(source) && isApi(savedSource))) || draft.apiEndpoint !== baseline?.apiEndpoint || draft.apiProtocol !== baseline?.apiProtocol ? [] : catalog,
    [draft.modelSource, draft.apiEndpoint, draft.apiProtocol, baseline?.modelSource, baseline?.apiEndpoint, baseline?.apiProtocol, catalog, source, savedSource, plugins]);
  const { model: draftModel, params: draftParams } = parseSelection(backendSelection(backendId, editorCatalog, draft.defaultModel ?? ''));
  const modelParams = catalogParams(editorCatalog, draftModel, draftParams);
  const paramValues = (list: typeof modelParams) => Object.fromEntries(list.map((param) => [param.id, param.value]));
  const setModel = (defaultModel: string) => setDraft((current) => ({ ...current, defaultModel }));
  const enabled = draft.enabledModels ?? null;
  const pickable = enabled === null ? editorCatalog : editorCatalog.filter((model) => enabled.includes(model.value));

  const sourceHint = source === 'custom' ? hint?.hint : !isApi(source) && namedEntry ? t`地址留空则使用 ${namedEntry.source.label} 的默认地址` : undefined;
  const choices = (keep?: NativeModelSource | null) => [
    { value: 'login', label: t`CLI 自带登录` },
    ...(allowsCustomApi ? [{ value: 'custom', label: 'API' }] : []),
    ...connectableSources.map((entry) => ({ value: entry.source.id, label: entry.source.label })),
    ...(keep && !isApi(keep) && !sourceEntry(keep) ? [{ value: keep, label: t`${keep} · 不可用` }] : []),
  ];
  const gatewayChoices = [{ value: 'custom', label: t`通用` }, ...(sources ?? []).filter((entry) => entry.source.role === 'adapter').map((entry) => ({ value: entry.source.id, label: entry.source.label })), ...(named && isApi(named) && !namedEntry ? [{ value: named, label: t`${knownSource(named)?.label ?? named} · 不可用` }] : [])];
  const changeSource = (next: SourceChoice) => {
    if (next === source) return;
    const preserve = isApi(source) && isApi(next);
    setSource(next);
    setDraft((current) => ({ ...current, modelSource: next === 'login' || next === 'custom' ? null : next,
      ...(!preserve ? { apiEndpoint: '', defaultModel: '', enabledModels: null, modelInputModalities: {}, modelContextWindows: {} } : {}) }));
    if (!preserve) { setApiKey(''); setClearKey(true); }
  };
  const startLogin = (entry: ModelSourceEntry | undefined) => {
    if (!entry?.login) return;
    setLogin({ pluginId: entry.pluginId, action: entry.login });
    setLoginOpen(true);
  };
  /** Keep the model source's status and sign-in action together. */
  const sourceStatusRow = (entry: ModelSourceEntry | undefined) => {
    if (!entry) return null;
    const { status, hint } = entry.source;
    if (!entry.login && !hint && !status) return null;
    const state = status?.state;
    const ready = state === 'configured' || state === 'signed-in';
    const needsSignIn = state === 'sign-in-required';
    const labels = {
      configured: t`已配置`, 'signed-in': t`已登录`, 'sign-in-required': t`未登录`,
      unconfigured: t`未配置`, unavailable: t`当前不可用`,
    };
    const signIn = Boolean(entry.login || state === 'signed-in' || needsSignIn);
    const description = status?.message || (!ready ? hint?.text : undefined);
    return (
      <SettingsRow title={signIn ? t`登录` : t`配置状态`} description={description}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {state && (
            <span role="status" className="inline-flex items-center gap-1.5 text-xs text-fg-2">
              <StatusDot tone={ready ? 'success' : state === 'unavailable' ? 'danger' : 'warning'} className="shrink-0" />
              {labels[state]}
            </span>
          )}
          {!ready && hint?.command && <span className="select-all font-mono text-xs text-fg-2">{hint.command}</span>}
          {entry.login && <Button size="sm" variant={state === 'signed-in' ? 'ghost' : 'secondary'} disabled={busy} onClick={() => startLogin(entry)}>{state === 'signed-in' ? t`重新登录` : entry.login.label}</Button>}
        </div>
      </SettingsRow>
    );
  };
  const addingEntry = adding ? sourceEntry(adding.source) : undefined;
  const addingOverridable = adding ? overridable(adding.source) : [];
  const suggestedName = defaultProviderName(
    addingEntry?.source.label ?? (adding?.source === 'login' ? shortLabel(backendId) : undefined),
    adding?.apiEndpoint,
  );
  const addingName = adding?.name ?? (suggestedName || (adding?.source === 'custom' ? 'API' : ''));
  const addingEndpoint = adding?.apiEndpoint.trim();
  const addingUsesApi = Boolean(adding && isApi(adding.source));
  let addingApi: NativeModelApiProtocol | undefined;
  if (adding?.source === 'custom') {
    if (backendId === 'antigravity') addingApi = 'google-generative-ai';
    else if (choosesApi) addingApi = adding.apiProtocol ?? defaultApi;
  }
  const addingConnection = adding && adding.source !== 'login' ? {
    ...(addingEndpoint ? { apiEndpoint: addingEndpoint } : {}),
    ...(adding.apiKey ? { apiKey: adding.apiKey } : {}),
    ...(addingApi ? { apiProtocol: addingApi } : {}),
    ...(adding.source !== 'custom' ? { modelSource: adding.source } : {}),
  } : undefined;
  const canCreate = Boolean(adding && addingName.trim() && (!addingUsesApi || addingEndpoint));
  const canProbe = Boolean(addingConnection && (addingUsesApi ? backendId !== 'cursor' && addingEndpoint : addingEntry));
  const { reading: checked, probe } = useProviderModelProbe(backendId, canProbe ? addingConnection : undefined, reload);
  const probeAddingModels = async () => {
    if (await probe() && addingEntry) void loadPlugins().catch(() => undefined);
  };
  const probeStatus: Status = checked.loading ? { kind: 'loading' }
    : checked.error !== undefined ? { kind: 'error', text: checked.error || t`检测失败` }
      : checked.models?.length === 0 ? { kind: 'warn', text: t`未返回模型` }
        : checked.models ? { kind: 'ok', count: checked.models.length } : { kind: 'idle' };

  return (
    <div className="flex flex-col gap-6">
      <UnderlineTabs<NativeBackendId>
        scrollable
        className="h-11 shrink-0"
        ariaLabel={t`配置的 Agent`}
        value={backendId}
        onChange={(next) => void changeBackend(next)}
        options={ids.map((id) => ({ value: id, label: backendLabel(id), icon: <AgentLogo backend={id} size={16} />, disabled: busy, panelId: providerPanelId }))}
      />
      <div id={providerPanelId} role="tabpanel" aria-labelledby={underlineTabId(providerPanelId, backendId)}>
      {ownPages ? (
        <SettingsGroup title={backendLabel(backendId)}>
          {settingsPages.map((page) => <SettingsLinkRow key={page.id} title={page.title} onClick={() => onOpenPage(page.id)} />)}
        </SettingsGroup>
      ) : (
        <SettingsGroup
          title={t`模型提供商`}
          action={!adding && !detail && canAddProvider && <Button size="xs" variant="ghost" disabled={busy || Boolean(loadError)} onClick={startAdding}><IconPlus /><Trans>添加</Trans></Button>}
          loading={loading}
        >
            {loadError && <div role="alert" className="flex items-center gap-3 py-3.5"><p className="flex-1 text-sm text-danger">{loadError}</p><Button size="sm" variant="secondary" onClick={() => setProfilesRequest((value) => value + 1)}><IconRefreshCw /><Trans>重试</Trans></Button></div>}
            {!loadError && detail?.kind === 'provider' && !open && (
              <SettingsRow title={t`提供商不可用`}>
                <Button size="sm" variant="secondary" onClick={returnToProviders}><Trans>返回</Trans></Button>
              </SettingsRow>
            )}
            {!loadError && !detail && providers.length === 0 && !adding && (
              <EmptyState icon={<IconCpu />} title={t`还没有提供商`}>
                {canAddProvider && <Button variant="primary" disabled={busy} onClick={startAdding}><IconPlus /><Trans>添加提供商</Trans></Button>}
              </EmptyState>
            )}

            {!loadError && !adding && !detail && providers.map((provider) => (
              <SettingsLinkRow
                key={provider.id}
                disabled={busy}
                title={provider.name}
                meta={provider.id === defaultProviderId && <span className="shrink-0 text-xs text-fg-3"><Trans>默认</Trans></span>}
                description={providerSource(provider, sources, plugins)}
                value={providerModels(provider)}
                onClick={() => void openProvider(provider.id)}
              />
            ))}

            {!loadError && !adding && detail && providers.filter((provider) => provider.id === openId).map((provider) => (
                <Fragment key={provider.id}>
                  <div className="flex items-center gap-2 py-3">
                    <Button size="icon-xs" variant="quiet" aria-label={t`返回模型提供商`} disabled={busy} onClick={returnToProviders}><IconArrowLeft /></Button>
                    <span className="truncate text-sm font-medium">{provider.name}</span>
                  </div>
                    <div className="flex flex-col [&>*+*]:edge-t">
                      <SettingsRow title={t`名称`}>
                        <Input aria-label={t`名称`} className="h-8 w-64 max-md:h-11 max-md:w-full" value={draft.name ?? ''} disabled={busy || cursorBuiltin(provider)} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} />
                      </SettingsRow>
                      {canConfigureSource && (
                        <>
                          <SettingsRow title={t`接入方式`}>
                            <Select label={t`接入方式`} value={isApi(source) ? 'custom' : source} options={choices(provider.modelSource)} disabled={busy || !plugins} onChange={(next) => { if (next !== (isApi(source) ? 'custom' : source)) changeSource(next); }} className="w-64 max-md:w-full" />
                          </SettingsRow>
                          {isApi(source) && <SettingsRow title={t`网关类型`}>
                            <Select label={t`网关类型`} value={source} options={gatewayChoices} disabled={busy || !plugins} onChange={changeSource} className="w-64 max-md:w-full" />
                          </SettingsRow>}
                          {named && !namedEntry && plugins && (isApi(named)
                            ? <p className="py-3 text-xs text-fg-3"><Trans>插件不可用，暂按通用网关连接</Trans></p>
                            : <p role="alert" className="py-3 text-xs text-danger"><Trans>提供此类型的插件不可用</Trans></p>)}
                        </>
                      )}
                      {choosesApi && source === 'custom' && (
                        <SettingsRow title="API">
                          <Select<string> label="API" className="w-64 max-md:w-full" value={draft.apiProtocol ?? defaultApi ?? ''} disabled={busy}
                            onChange={(next) => setDraft((current) => ({ ...current, apiProtocol: next as NativeModelApiProtocol }))}
                            options={apiChoices.map((protocol) => ({ value: protocol.value, label: protocol.label }))} />
                        </SettingsRow>
                      )}
                      {canConfigureSource && sourceStatusRow(namedEntry)}
                      {canConfigureSource && openOverridable.includes('apiEndpoint') && (
                        <SettingsRow title={t`服务地址`} description={endpointDescription(draft.apiEndpoint, sourceHint)}>
                          <Input aria-label={t`服务地址`} className="h-8 w-64 font-mono max-md:h-11 max-md:w-full" value={draft.apiEndpoint ?? ''} disabled={busy} placeholder={!isApi(source) && named ? namedEntry?.source.defaultEndpoint ?? t`使用来源默认地址` : hint?.placeholder} onChange={(event) => setDraft((current) => ({ ...current, apiEndpoint: event.target.value }))} />
                        </SettingsRow>
                      )}
                      {openOverridable.includes('apiKey') && (named || draft.apiEndpoint) && (
                        <SettingsRow title="API Key" description={!isApi(source) && named ? t`可覆盖来源凭据；已存 Key 留空保留，清除后使用来源凭据` : t`仅保存到服务器；留空保留现有 Key`}>
                          <div className="flex w-64 flex-col gap-1.5 max-md:w-full">
                            <SecretInput aria-label="API Key" inputClassName="max-md:h-11" value={apiKey} disabled={busy}
                              set={provider.hasApiKey && !clearKey && !credentialsSourceChanged} hint={provider.secretHint}
                              reveal={provider.hasApiKey && !clearKey && !credentialsSourceChanged ? async () => (await api.revealSecret({ kind: 'provider', backendId, profileId: provider.id })).value : undefined}
                              placeholder={provider.hasApiKey ? t`输入新 Key 替换现有值` : t`输入 API Key`} onChange={(next) => { setApiKey(next); setClearKey(false); }} />
                            <span className="inline-flex items-center gap-1.5 text-xs text-fg-3">
                              {(clearKey || !provider.hasApiKey) && <><StatusDot tone="idle" />{clearKey ? t`保存后清除已存 Key` : t`未配置 Key`}</>}
                              {provider.hasApiKey && !credentialsSourceChanged && <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setApiKey(''); setClearKey((value) => !value); }}>{clearKey ? t({ message: '取消', context: 'settings-cancel-action' }) : t`清除`}</Button>}
                            </span>
                          </div>
                        </SettingsRow>
                      )}

                      {(sourceEntry(source)?.source.usage || source === 'login' || backendId === 'traex') && (draft.modelSource === baseline?.modelSource && draft.apiEndpoint === baseline?.apiEndpoint && !apiKey && !(clearKey && provider.hasApiKey)
                        ? <ProviderUsage key={connectionRevision} target={{ backendId, profileId: provider.id }} hideWhenEmpty={source === 'login' || backendId === 'traex'} />
                        : sourceEntry(source)?.source.usage ? <SettingsRow title={t`额度`}><span className="text-xs text-fg-3"><Trans>保存后读取额度</Trans></span></SettingsRow> : null)}

                      <div className="flex flex-col gap-2 py-3.5">
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-sm font-medium text-fg"><Trans>模型</Trans></span>
                          <div className="flex items-center gap-2">
                            <StatusLine status={status} />
                            <Button size="icon-xs" variant="ghost" aria-label={t`重新检测`} disabled={busy || status.kind === 'loading'} onClick={() => setReload((value) => value + 1)}><IconRefreshCw /></Button>
                          </div>
                        </div>
                        {!cursorBuiltin(provider) && <ProviderModelList
                          backendId={backendId}
                          profileId={provider.id}
                          apiProtocol={backendId === 'antigravity' ? 'google-generative-ai' : choosesApi ? draft.apiProtocol ?? defaultApi : undefined}
                          // Cursor's catalog comes from its CLI once the provider is saved; its gateways do not answer a model listing.
                          probe={backendId !== 'cursor'}
                          apiEndpoint={draft.apiEndpoint ?? ''}
                          apiKey={apiKey}
                          clearKey={clearKey || credentialsSourceChanged}
                          modelSource={draft.modelSource ?? undefined}
                          catalog={editorCatalog}
                          value={enabled}
                          disabled={busy}
                          onChange={(next) => setDraft((current) => ({ ...current, enabledModels: next }))}
                          // Only expose declarations consumed by the backend's provider configuration.
                          {...(backendId === 'dsh' || backendId === 'pi' && source === 'custom' ? {
                            inputs: draft.modelInputModalities ?? {},
                            onInputsChange: (next: ModelInputModalities) => setDraft((current) => ({ ...current, modelInputModalities: next })),
                          } : {})}
                          // Claude uses its context budget; custom pi providers register the declared window.
                          {...(backendId === 'claude' || backendId === 'pi' && source === 'custom' ? {
                            windows: draft.modelContextWindows ?? {},
                            savedWindows: baseline?.modelContextWindows ?? {},
                            onWindowsChange: (next: ModelContextWindows) => setDraft((current) => ({ ...current, modelContextWindows: next })),
                          } : {})}
                        />}
                      </div>

                      <SettingsRow title={t`默认模型`} description={t`留空则沿用 CLI 自己的默认值。`}>
                        <div className="flex items-center gap-1 max-md:w-full">
                          {draft.defaultModel && <Button size="xs" variant="ghost" disabled={busy} onClick={() => setModel('')}><Trans>清除</Trans></Button>}
                          <ModelPicker
                            side="bottom"
                            placeholder={t`CLI 默认`}
                            className="h-8 rounded-md border border-line-strong bg-elevated px-3 text-fg-2 max-md:min-w-0 max-md:flex-1"
                            models={pickable.map((item) => ({ id: item.value, label: cleanLabel(item.name) }))}
                            value={draftModel || undefined}
                            params={modelParams}
                            disabled={busy}
                            refreshCatalog={() => setReload((value) => value + 1)}
                            onChange={(id) => setModel(catalogSelection(editorCatalog, id))}
                            onParamChange={(id, next) => setModel(catalogSelection(editorCatalog, draftModel, { ...paramValues(modelParams), [id]: next }, id))}
                          />
                        </div>
                      </SettingsRow>

                      {(() => {
                        const effectiveModel = draftModel || undefined;
                        const matched = matchConversationRules(
                          settings.conversationRules,
                          { backendId, backendProfileId: provider.id, ...(effectiveModel ? { model: effectiveModel } : {}) },
                          { ...(effectiveModel ? { effectiveModel } : {}) },
                        );
                        return (
                          <SettingsLinkRow
                            title={t`对话规则`}
                            description={t`命中当前提供商或默认模型的跨 Agent 指令`}
                            value={matched.length > 0 ? t`${matched.length} 条生效` : t`添加模型规则`}
                            disabled={busy}
                            onClick={() => void (async () => {
                              if (!await leave()) return;
                              if (matched.length === 0) {
                                ui.setRuleTarget({
                                  name: effectiveModel ? t`${cleanLabel(effectiveModel)} 规则` : t`${provider.name} 规则`,
                                  agents: [backendId],
                                  profiles: [provider.id],
                                  ...(effectiveModel ? { models: [effectiveModel] } : {}),
                                });
                              }
                              nav.openSettings('rules');
                            })()}
                          />
                        );
                      })()}

                      <div className="flex items-center gap-2 py-3">
                        {provider.id === defaultProviderId
                          ? <span className="inline-flex items-center gap-1.5 text-xs text-fg-2"><StatusDot tone="success" /><Trans>新会话默认</Trans></span>
                          : <Button size="sm" variant="secondary" disabled={busy || dirty} onClick={() => void makeDefault(provider)}><Trans>设为默认</Trans></Button>}
                        {!cursorBuiltin(provider) && <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => void remove(provider)}><IconTrash2 /><Trans context="settings-delete-action">删除</Trans></Button>}
                        <Button size="sm" variant="primary" className="ml-auto" disabled={loading || !dirty || !draft.name?.trim() || needsEndpoint} onClick={() => void save()} busy={saving}><IconSave /><Trans>保存</Trans></Button>
                      </div>
                    </div>
                </Fragment>
            ))}

            {adding && (
              <div className="flex flex-col [&>*+*]:edge-t">
                <SettingsRow title={t`接入方式`}>
                  <Select label={t`接入方式`} value={isApi(adding.source) ? 'custom' : adding.source} options={choices()} disabled={busy || !plugins} className="w-64 max-md:w-full"
                    onChange={(value) => setAdding((current) => current && value !== (isApi(current.source) ? 'custom' : current.source) ? { ...current, source: value, apiEndpoint: '', apiKey: '' } : current)} />
                </SettingsRow>
                {isApi(adding.source) && <SettingsRow title={t`网关类型`}>
                  <Select label={t`网关类型`} value={adding.source} options={gatewayChoices} disabled={busy || !plugins} className="w-64 max-md:w-full"
                    onChange={(value) => setAdding((current) => current && { ...current, source: value })} />
                </SettingsRow>}
                <SettingsRow title={t`名称`}>
                  <Input autoFocus aria-label={t`名称`} className="h-8 w-64 max-md:h-11 max-md:w-full" value={addingName} maxLength={PROVIDER_NAME_LENGTH} disabled={busy} onChange={(event) => setAdding((current) => current && { ...current, name: event.target.value })} />
                </SettingsRow>
                {choosesApi && adding.source === 'custom' && (
                  <SettingsRow title="API">
                    <Select<string> label="API" className="w-64 max-md:w-full" value={adding.apiProtocol ?? defaultApi ?? ''} disabled={busy}
                      onChange={(next) => setAdding((current) => current && { ...current, apiProtocol: next as NativeModelApiProtocol })}
                      options={apiChoices.map((protocol) => ({ value: protocol.value, label: protocol.label }))} />
                  </SettingsRow>
                )}
                {addingOverridable.includes('apiEndpoint') && (
                  <SettingsRow title={t`服务地址`} description={endpointDescription(adding.apiEndpoint, adding.source === 'custom' ? hint?.hint : !isApi(adding.source) && addingEntry ? t`留空则使用 ${addingEntry.source.label} 的默认地址` : undefined)}>
                    <Input aria-label={t`服务地址`} className="h-8 w-64 font-mono max-md:h-11 max-md:w-full" value={adding.apiEndpoint} disabled={busy} placeholder={isApi(adding.source) ? hint?.placeholder : addingEntry?.source.defaultEndpoint ?? t`使用来源默认地址`} onChange={(event) => setAdding((current) => current && { ...current, apiEndpoint: event.target.value })} />
                  </SettingsRow>
                )}
                {addingOverridable.includes('apiKey') && (
                  <SettingsRow title="API Key" description={isApi(adding.source) ? t`仅保存到服务器` : t`留空则使用服务器解析出的凭据`}>
                    <SecretInput aria-label="API Key" className="w-64 max-md:w-full" inputClassName="max-md:h-11" value={adding.apiKey} disabled={busy} onChange={(next) => setAdding((current) => current && { ...current, apiKey: next })} />
                  </SettingsRow>
                )}
                {sourceStatusRow(addingEntry)}
                {canProbe && (
                  <SettingsRow title={t`模型`}>
                    <div className="flex w-64 min-w-0 flex-wrap items-center gap-2 max-md:w-full">
                      {probeStatus.kind !== 'loading' && <StatusLine status={probeStatus} />}
                      <Button size="sm" variant="secondary" disabled={busy} busy={checked.loading} onClick={() => void probeAddingModels()}>
                        <IconRefreshCw /><Trans>获取模型列表</Trans>
                      </Button>
                    </div>
                  </SettingsRow>
                )}
                <div className="flex items-center gap-2 py-3">
                  <Button size="sm" variant="primary" disabled={loading || !canCreate} onClick={() => void create()} busy={saving}><IconPlus /><Trans>添加</Trans></Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void leave().then((ok) => { if (ok) setAdding(undefined); })}><Trans context="settings-cancel-action">取消</Trans></Button>
                </div>
              </div>
            )}
        </SettingsGroup>
      )}

      </div>

      <PluginFlowDialog
        pluginId={login?.pluginId}
        action={login?.action}
        open={loginOpen}
        onOpenChange={setLoginOpen}
        onDone={() => { toast.success(t`已登录`); invalidateModelUsage({ serverId: '' }); setReload((value) => value + 1); void reloadPlugins().catch(() => undefined); }}
      />
    </div>
  );
}
