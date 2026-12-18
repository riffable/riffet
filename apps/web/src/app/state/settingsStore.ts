import { DEFAULT_SIDEBAR_PINNED, MODEL_PICKER_BUDGET, rememberProfileModel, type AppLocale, type AppSettings, type AssistantSettings, type AssistantSettingsUpdate, type NativeBackendDefaults, type NativeBackendId, type WorkItemSettings, type WorkItemSettingsUpdate } from '@contracts';
import { i18n } from '@lingui/core';
import { api } from '@/lib/api';
import { mergeSavedSettings, preserveNewerDefaultModel } from '@/lib/reconcile';
import { LEGACY_DEFAULT_BACKEND_ID } from '@/lib/legacy-identity';
import { createStore } from '@/lib/store';

/** The fields this store writes: the per-backend defaults and the two settings that mirror them. */
type DefaultsPatch = Partial<Pick<AppSettings, 'nativeBackendDefaults' | 'defaultBackendId' | 'defaultModel'>>;
type BootstrapSettingsRevision = { defaults: number; sidebar: number; teamOrder: number };
const DEFAULT_KEYS = ['defaultModel', 'defaultBackendId', 'nativeBackendDefaults'] as const;
const touchesDefaults = (patch: Partial<AppSettings>) => DEFAULT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(patch, key));

export interface SettingsHooks {
  /** A saved patch made another backend the default; the new-session picker follows it. */
  onDefaultBackend?: (backendId: NativeBackendId, profileId: string | undefined) => void;
}

/**
 * The server's settings, plus the shared writers for per-backend defaults and sidebar order.
 *
 * Those defaults travel as one `nativeBackendDefaults` map, so two writers building that map from
 * their own snapshots overwrite each other. Every write here is therefore queued, and builds its
 * map from the latest settings at the moment it runs (read latest, change one backend's entry,
 * write back). Writes from other browser tabs are not coordinated.
 */
export function createSettingsStore(initial: AppSettings, hooks: SettingsHooks = {}) {
  const store = createStore<{ settings: AppSettings; loaded: boolean; sidebarPinnedDraft: string[] | undefined; teamMemberOrderDraft: string[] | undefined }>({
    settings: initial,
    loaded: false,
    sidebarPinnedDraft: undefined,
    teamMemberOrderDraft: undefined,
  });
  /** Bumped whenever a default is changed or applied, so an older read or write can tell it lost. */
  let revision = 0;
  let sidebarRevision = 0;
  let teamOrderRevision = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const get = () => store.get().settings;
  const put = (settings: AppSettings) => store.set({ settings });
  const enqueue = <R,>(job: () => Promise<R>): Promise<R> => {
    const run = tail.catch(() => undefined).then(job);
    tail = run;
    return run;
  };

  /** Folds in what the server answered to a PATCH, touching only the fields the patch carried. */
  const applySaved = (response: AppSettings, patch: Partial<AppSettings>) => {
    const next = mergeSavedSettings(get(), response, patch);
    if (touchesDefaults(patch)) revision += 1;
    put(next);
    if (patch.defaultBackendId) hooks.onDefaultBackend?.(patch.defaultBackendId, next.nativeBackendDefaults?.[patch.defaultBackendId]?.profileId);
  };

  const withBackendEntry = (latest: AppSettings, backendId: NativeBackendId, entry: NativeBackendDefaults): NonNullable<AppSettings['nativeBackendDefaults']> => ({ ...latest.nativeBackendDefaults, [backendId]: entry });

  // The optimistic path (`remember`) writes in the background; only the newest ticket still writes,
  // carrying the accumulated state of every older one.
  let ticket = 0;
  const pendingKeys = new Set<'defaultBackendId' | 'defaultModel'>();

  return {
    ...store,
    current: get,
    revision: () => revision,
    bootstrapRevision: (): BootstrapSettingsRevision => ({ defaults: revision, sidebar: sidebarRevision, teamOrder: teamOrderRevision }),
    /** A bootstrap read preserves defaults and sidebar settings changed while it was in flight. */
    absorb(incoming: AppSettings, requested: BootstrapSettingsRevision): AppSettings {
      const current = get();
      const next = preserveNewerDefaultModel(incoming, current, requested.defaults, revision);
      const state = store.get();
      const freshSidebar = state.sidebarPinnedDraft === undefined && requested.sidebar === sidebarRevision;
      const freshTeamOrder = state.teamMemberOrderDraft === undefined && requested.teamOrder === teamOrderRevision;
      const settings = {
        ...next,
        ...(freshSidebar ? {} : { sidebarPinned: current.sidebarPinned }),
        ...(freshTeamOrder ? {} : { teamMemberOrder: current.teamMemberOrder }),
      };
      store.set({ settings, loaded: true });
      return settings;
    },
    /** For sections that PATCH keys no one else writes and hand the server's answer over. */
    applySaved,
    /** Both editors show changes immediately. Returns true when this write is confirmed by the server. */
    async updateSidebarPinned(change: (current: readonly string[]) => readonly string[]): Promise<boolean> {
      const state = store.get();
      const current = state.sidebarPinnedDraft ?? state.settings.sidebarPinned ?? DEFAULT_SIDEBAR_PINNED;
      const updated = change(current);
      if (updated.length === current.length && updated.every((id, index) => id === current[index])) return false;
      const sidebarPinned = [...updated];
      const write = ++sidebarRevision;
      store.set({ sidebarPinnedDraft: sidebarPinned });
      return enqueue(async () => {
        if (sidebarRevision !== write) return false;
        try {
          const patch = { sidebarPinned };
          applySaved(await api.updateSettings(patch), patch);
          return true;
        } catch (error) {
          if (sidebarRevision === write) throw error;
          return false;
        } finally {
          if (sidebarRevision === write) {
            // Reads started during a write can also carry its previous order.
            sidebarRevision += 1;
            store.set({ sidebarPinnedDraft: undefined });
          }
        }
      });
    },
    /** Reorders sidebar team members immediately and persists `teamMemberOrder` on the server. */
    async updateTeamMemberOrder(change: (current: readonly string[]) => readonly string[]): Promise<boolean> {
      const state = store.get();
      const current = state.teamMemberOrderDraft ?? state.settings.teamMemberOrder ?? [];
      const updated = change(current);
      if (updated.length === current.length && updated.every((id, index) => id === current[index])) return false;
      const teamMemberOrder = [...updated];
      const write = ++teamOrderRevision;
      store.set({ teamMemberOrderDraft: teamMemberOrder });
      return enqueue(async () => {
        if (teamOrderRevision !== write) return false;
        try {
          const patch = { teamMemberOrder };
          applySaved(await api.updateSettings(patch), patch);
          return true;
        } catch (error) {
          if (teamOrderRevision === write) throw error;
          return false;
        } finally {
          if (teamOrderRevision === write) {
            teamOrderRevision += 1;
            store.set({ teamMemberOrderDraft: undefined });
          }
        }
      });
    },
    /**
     * Writes a change to one backend's defaults. The patch is built when the write's turn comes, from
     * the settings as they are then; `change` returns that backend's new entry, or undefined for
     * no change. An optimistic change made while the write was in flight is not rolled back by its answer.
     */
    updateBackendDefaults(backendId: NativeBackendId, change: (current: NativeBackendDefaults | undefined) => NativeBackendDefaults | undefined, extra: Pick<DefaultsPatch, 'defaultBackendId' | 'defaultModel'> = {}): Promise<void> {
      return enqueue(async () => {
        const latest = get();
        const entry = change(latest.nativeBackendDefaults?.[backendId]);
        if (!entry) return;
        const patch: DefaultsPatch = { ...extra, nativeBackendDefaults: withBackendEntry(latest, backendId, entry) };
        const started = revision;
        const saved = await api.updateSettings(patch);
        if (revision === started) { applySaved(saved, patch); return; }
        const { nativeBackendDefaults: _a, defaultBackendId: _b, defaultModel: _c, ...rest } = patch;
        applySaved(saved, rest);
      });
    },
    /**
     * Applies a change to one backend's defaults that the server already made (a provider was removed,
     * its default model dropped). Queued so it lands after any write whose answer would overwrite it.
     */
    syncBackendDefaults(backendId: NativeBackendId, change: (current: NativeBackendDefaults | undefined) => NativeBackendDefaults | undefined): Promise<void> {
      return enqueue(async () => {
        const latest = get();
        const entry = change(latest.nativeBackendDefaults?.[backendId]);
        if (!entry) return;
        const nativeBackendDefaults = withBackendEntry(latest, backendId, entry);
        applySaved({ ...latest, nativeBackendDefaults }, { nativeBackendDefaults });
      });
    },
    /**
     * A selection made in the composer or the new-session picker: shown at once, saved in the
     * background. Rapid choices coalesce, and the write that survives carries all of them.
     */
    remember(backendId: NativeBackendId, patch: { profileId?: string; model?: string; approval?: string }, makeDefault = false): void {
      const latest = get();
      const previous = latest.nativeBackendDefaults?.[backendId];
      const requested = { ...previous, ...patch };
      // An empty model means “use this profile’s configured default”. Do not persist it as an
      // override when clearing a selection during a profile switch.
      if (patch.model === '') delete requested.model;
      if (patch.approval === '') delete requested.approval;
      // As the server will: a provider switched to without a model starts on the one last used there.
      const entry = rememberProfileModel(previous, requested, MODEL_PICKER_BUDGET.rememberedProviders);
      revision += 1;
      put({
        ...latest,
        nativeBackendDefaults: withBackendEntry(latest, backendId, entry),
        ...(makeDefault ? { defaultBackendId: backendId } : {}),
        ...(backendId === LEGACY_DEFAULT_BACKEND_ID && patch.model !== undefined ? { defaultModel: patch.model } : {}),
      });
      if (makeDefault) pendingKeys.add('defaultBackendId');
      if (backendId === LEGACY_DEFAULT_BACKEND_ID && patch.model !== undefined) pendingKeys.add('defaultModel');
      const mine = ++ticket;
      void enqueue(async () => {
        if (mine !== ticket) return;
        const current = get();
        const body: DefaultsPatch = {
          nativeBackendDefaults: current.nativeBackendDefaults ?? {},
          ...(pendingKeys.has('defaultBackendId') && current.defaultBackendId ? { defaultBackendId: current.defaultBackendId } : {}),
          ...(pendingKeys.has('defaultModel') && current.defaultModel !== undefined ? { defaultModel: current.defaultModel } : {}),
        };
        pendingKeys.clear();
        await api.updateSettings(body);
      }).catch((error) => { console.warn('Could not save the default backend', error); });
    },
    /** Reports this client's time zone and UI locale to the 助理 when they differ from the saved ones. */
    syncAssistantTimeZone(locale?: AppLocale): void { this.rememberAssistant({}, locale); },
    /** The 助理's agent, provider and model: shown at once, saved in the background. `null` clears a field. */
    rememberAssistant(given: AssistantSettingsUpdate, clientLocale?: AppLocale): void {
      const latest = get();
      // The 助理 tells the time in the owner's zone and reports in their language, which only a client knows: report them with whatever is saved, once per change.
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const activeLocale: AppLocale | undefined = clientLocale
        ?? (i18n.locale === 'en' || i18n.locale === 'pseudo' ? 'en' : i18n.locale === 'zh-Hans' ? 'zh-Hans' : undefined);
      const patch: AssistantSettingsUpdate = {
        ...given,
        ...(zone && given.timeZone === undefined && latest.assistant?.timeZone !== zone ? { timeZone: zone } : {}),
        ...(activeLocale && given.locale === undefined && latest.assistant?.locale !== activeLocale ? { locale: activeLocale } : {}),
      };
      if (Object.keys(patch).length === 0) return;
      const next: Record<string, unknown> = { ...latest.assistant };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined || value === '') delete next[key];
        else next[key] = value;
      }
      put({ ...latest, assistant: next as AssistantSettings });
      const body = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === '' ? null : value])) as AssistantSettingsUpdate;
      void enqueue(() => api.updateSettings({ assistant: body })).catch((error) => { console.warn('Could not save the assistant settings', error); });
    },
    /** 任务看板's settings: shown at once, saved in the background. `null` clears a field. */
    rememberWorkItems(given: WorkItemSettingsUpdate): void {
      if (Object.keys(given).length === 0) return;
      const latest = get();
      const next: Record<string, unknown> = { ...latest.workItems };
      for (const [key, value] of Object.entries(given)) {
        if (value === null || value === undefined || value === '') delete next[key];
        else next[key] = value;
      }
      put({ ...latest, workItems: next as WorkItemSettings });
      const body = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, value === '' ? null : value])) as WorkItemSettingsUpdate;
      void enqueue(() => api.updateSettings({ workItems: body })).catch((error) => { console.warn('Could not save the task board settings', error); });
    },
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
