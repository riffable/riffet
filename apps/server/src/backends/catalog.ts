import type { AccountActionResult, AccountUsageSnapshot } from '@riffet/plugin-api';
import { catalogEntry } from '../../../../packages/contracts/src/index.js';
import { createHash } from 'node:crypto';
import type {
  AccountUsageSummary, AppLocale, GatewayProtocol, LoadedExtensions, ModelInfo, NativeBackendCapabilities, NativeBackendCatalogEntry, NativeBackendId, NativeBackendProfileFields, NativeBackendUsage,
  NativeBackendProfileSettings, NativeBackendProfilesResponse, NativeModelApiProtocol, NativeModelSource, NativeProfileContinuation, NativeSlashCatalog, NativeSlashItem, Project, Session,
} from '../../../../packages/contracts/src/index.js';
import { AppError, redactError } from '../errors.js';
import type { TerminalLaunchEnv } from '../terminal/service.js';
import { invalidateMuxProbe, probeMux } from '../terminal/mux-bin.js';
import { fixedProtocolMessage, type NativeProfileSettingsRules, sameNativeProfileKeyTarget, validateNativeModelApiProtocol, validateNativeModelSource, validateNativeProfileEndpoint } from '../settings/index.js';
import { piProviderModels } from './pi/provider.js';
import { fetchGatewayModels } from './shared/gateway-models.js';
import { catalogCheckProfile, modelSourceOf, modelSourceProvider, modelSourceRole, modelSourceSupportsProtocols, prepareSource, resolveSource, sourceCatalog, sourceUsage, sourceUsageCacheKey, usageRoute } from './shared/model-source.js';
import { modelFamily, parseNativeModelSelection } from './shared/model-selection.js';
import { NativeBackendRegistry, isNativeBackendId } from './registry.js';
import { FreshCache } from './shared/fresh-cache.js';
import { cliVersionReport } from './shared/cli-version.js';
import { noteCliVersion } from '../compat-signals.js';
import { backendIdOf } from '../session-identity.js';
import { publicScopeOf } from '../session-audience.js';
import { withDriverGateway, type BackendUsageReading, type NativeBackendAvailability, type NativeBackendDriver, type NativeBackendHost, type NativeBackendProfileConfig, type NativeBackendTraits, type NativePrewarmRequest, type NativePrewarmResult } from './types.js';

const MODEL_LIST_FRESH_MS = 5 * 60_000;
const MAX_MODEL_LISTINGS = 64;
/** Load moves by the minute, so a usage read is only reused briefly; it still spares a CLI spawn per open picker. */
const USAGE_FRESH_MS = 30_000;
/** Past fresh, a reading this young answers at once while the next read runs behind it; an older one waits for that read. */
const USAGE_STALE_MS = 5 * 60_000;
/** Availability probes spawn a CLI; this is short enough to notice an install and long enough to poll. */
const AVAILABILITY_FRESH_MS = 30_000;
const AVAILABILITY_PROBE_DEADLINE_MS = 8_000;
const MAX_AVAILABILITY_ENTRIES = 32;

/** Skills change when someone edits a file, so a listing is short-lived; a stale one still answers at once. */
const SLASH_LIST_FRESH_MS = 60_000;
/** A probe of what a launch loads may start a CLI; the extension management drops it when it writes. */
const LOADED_EXTENSIONS_FRESH_MS = 5 * 60_000;
const LOADED_EXTENSIONS_DEADLINE_MS = 20_000;

/** `work`, or a rejection after `ms`; the work itself is not cancelled. */
function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * One entry per name, in discovery order after the remaining built-ins. A discovered command
 * can refine its built-in's description without losing its behavior. A skill replaces it outright.
 */
export function mergeSlashItems(builtins: NativeSlashItem[], discovered: NativeSlashItem[]): NativeSlashItem[] {
  const byName = new Map<string, NativeSlashItem>();
  for (const item of discovered) if (item.name && !byName.has(item.name)) byName.set(item.name, item);
  const result: NativeSlashItem[] = [];
  for (const builtin of builtins) {
    const item = byName.get(builtin.name);
    if (!item) result.push(builtin);
    else if (item.kind === 'command') {
      byName.set(item.name, {
        ...builtin,
        ...item,
        ...(item.result === undefined && builtin.result !== undefined ? { result: builtin.result } : {}),
      });
    }
  }
  return [...result, ...byName.values()];
}

interface AvailabilityEntry {
  result: NativeBackendAvailability;
  checkedAt: number;
  /** Shared by picker reads for the lifetime of the default profile's probe. */
  otherProfilesMissing?: Promise<boolean>;
}

/** Rated from the version the availability probe already read; nothing is spawned for it. */
function cliVersionOf(driver: NativeBackendDriver, availability: NativeBackendAvailability): Pick<NativeBackendCatalogEntry, 'cliVersion'> {
  if (!driver.cliVersions) return {};
  const cliVersion = cliVersionReport(driver.cliVersions, availability.version);
  noteCliVersion(driver.id, cliVersion.version, cliVersion.status === 'untested');
  return { cliVersion };
}

export function safeBackendReason(reason: string, profile: Pick<NativeBackendProfileConfig, 'config'>): string {
  let safe = reason;
  for (const [key, value] of Object.entries(profile.config)) {
    if (!/(?:secret|token|password|credential|api[_-]?key)/i.test(key) || typeof value !== 'string' || !value) continue;
    safe = safe.split(value).join('[REDACTED]');
  }
  return safe
    .replace(/(\b(?:secret|token|password|credential|api[_-]?key|authorization)\b\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;}]+/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+[^\s,;}]+/gi, 'Bearer [REDACTED]')
    .slice(0, 1000);
}

/** A driver's profile can carry credentials that only its call site knows. */
export function redactBackendError(error: unknown, profile: Pick<NativeBackendProfileConfig, 'config'>): unknown {
  return error instanceof Error ? redactError(error, text => safeBackendReason(text, profile)) : error;
}

/**
 * Narrows a backend's catalog to the models a profile exposes. An absent list means the profile
 * has not been curated, so everything shows; an empty one is an explicit choice and is kept
 * empty. The session's current model always survives, otherwise narrowing the list would leave
 * an active conversation pointing at a model its own picker no longer offers.
 *
 * The list also carries ids the catalog does not mention. A gateway that cannot be interrogated
 * is still usable that way: the user types the ids by hand and they become the catalog.
 */
export function curateModels(models: ModelInfo[], profile: NativeBackendProfileConfig, session?: Session, normalize: (id: string) => string = id => id): ModelInfo[] {
  const enabled = profile.config.enabledModels;
  if (!Array.isArray(enabled)) return models;
  const known = new Map(models.map(model => [model.value, model]));
  // A canonical value always wins over another entry's alias, so only register aliases the
  // catalog itself does not already name.
  const aliases = new Map<string, string>();
  for (const model of models) for (const alias of model.aliases ?? []) {
    if (!known.has(alias) && !aliases.has(alias)) aliases.set(alias, model.value);
  }
  const catalogId = (value: string) => {
    const normalized = normalize(value);
    if (known.has(normalized)) return normalized;
    // Session parameters select controls on the same catalog entry, not a separate model with
    // no capabilities. Keep an unknown spelling intact so manually configured ids still work.
    const base = parseNativeModelSelection(normalized).model;
    return known.has(base) ? base : aliases.get(base) ?? normalized;
  };
  const chosen = [...new Set(enabled.filter((value): value is string => typeof value === 'string').map(catalogId))];
  if (session?.model) {
    const current = catalogId(session.model);
    if (!chosen.includes(current)) chosen.push(current);
  }
  return chosen.map(value => known.get(value) ?? { value, name: value, configOptions: [] });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** A probe failure can echo the request; never let the key travel back out in the message. */
function redactSecret(message: string, secret?: string): string {
  return (secret ? message.split(secret).join('[REDACTED]') : message).slice(0, 500);
}

/**
 * A driver's canonical spelling of a model id. Ids saved from a gateway probe are the gateway's
 * own (`deepseek-v4.1-flash`), while a backend such as DSH names the same model differently.
 */
export function modelNormalizer(driver: NativeBackendDriver, profile: NativeBackendProfileConfig): (id: string) => string {
  return id => {
    try { return driver.normalizeModel?.(id, profile) ?? id; } catch { return id; }
  };
}

/**
 * How long a conversation's catalog waits for another provider's model list. A slower gateway is
 * left out of this answer, while its read goes on and fills the cache for the next one.
 */
const CONTINUATION_LISTING_WAIT_MS = 2_000;

export function profileDefaultModel(driver: NativeBackendDriver, profile: NativeBackendProfileConfig): string | undefined {
  const raw = typeof profile.config.defaultModel === 'string' ? profile.config.defaultModel : undefined;
  return raw ? driver.normalizeModel?.(raw, profile) ?? raw : undefined;
}

function driverUsageKey(profile: NativeBackendProfileConfig, project?: Project): string {
  return createHash('sha256').update(JSON.stringify([profile.backendId, profile.id, profile.config, project?.cwd ?? null])).digest('hex');
}

export interface BackendCatalogOptions {
  defaultProfileId?: (backendId: NativeBackendId) => string | undefined;
  profiles?: {
    get(backendId: NativeBackendId): NativeBackendProfilesResponse;
    getConfig(backendId: NativeBackendId, profileId: string): Record<string, unknown> | undefined;
  };
}

/** What a backend that declares no `profileFields` gets: a CLI with its own executable and configuration directory. A backend with no interaction transport has no CLI. */
function defaultProfileFields(backendId: NativeBackendId, transport: NativeBackendCapabilities['interactionTransport']): NativeBackendProfileFields | undefined {
  return transport === 'none' ? undefined : { executablePlaceholder: backendId, configDir: true };
}

/** Which backends, profiles and models exist and what they can do, independent of any conversation. */
export class BackendCatalog {
  private readonly modelListings = new FreshCache<ModelInfo[]>(MODEL_LIST_FRESH_MS, MAX_MODEL_LISTINGS);
  private readonly slashListings = new FreshCache<NativeSlashItem[]>(SLASH_LIST_FRESH_MS, MAX_MODEL_LISTINGS);
  /** What a launch loads per backend, profile and directory (`loadedExtensions`); a probe can start a CLI, so a read is kept for a while. */
  private readonly loadedListings = new Map<string, { at: number; value?: LoadedExtensions; request?: Promise<LoadedExtensions> }>();
  private readonly usageReads = new Map<string, {
    freshUntil: number;
    account?: { backendId: NativeBackendId; profileId: string };
    acting?: boolean;
    value?: BackendUsageReading;
    request?: Promise<BackendUsageReading | undefined>;
  }>();
  private readonly availability = new Map<string, AvailabilityEntry>();
  private readonly availabilityProbes = new Map<string, Promise<AvailabilityEntry>>();

  constructor(
    private readonly registry: NativeBackendRegistry,
    private readonly host: NativeBackendHost,
    private readonly options: BackendCatalogOptions,
    /** The profile a conversation is currently bound to; the one value of a session this class reads. */
    private readonly sessionProfile: (session: Session) => NativeBackendProfileConfig,
  ) {}

  /** User roots can be shared by profiles and backends, so invalidate every derived slash view. */
  invalidateSlashCatalogs(): void { this.slashListings.clear(); this.loadedListings.clear(); }
  /** A source login changes credentials without changing its saved profile. */
  invalidateModelCatalogs(): void {
    this.modelListings.clear();
    this.usageReads.clear();
    this.availability.clear();
    invalidateMuxProbe();
    for (const driver of this.registry.list()) driver.invalidateModels?.();
  }

  /** The installed driver's `NativeBackendTraits`; none for a backend that is not installed. */
  traits(backendId: string): NativeBackendTraits {
    if (!isNativeBackendId(backendId)) return {};
    try { return this.registry.require(backendId).traits ?? {}; } catch { return {}; }
  }

  /** The environment names every installed backend's launches handle specially (`NativeBackendDriver.launchEnv`). */
  terminalLaunchEnv(): TerminalLaunchEnv {
    const drivers = this.registry.list();
    return {
      managed: drivers.flatMap(driver => driver.launchEnv?.managed ?? []),
      secrets: drivers.flatMap(driver => driver.launchEnv?.secrets ?? []),
    };
  }

  /**
   * Whether a prewarm is not even attempted: `skipped` with the reason for a backend that has no driver now (its plugin is
   * off) or keeps no warm process, or for a profile it cannot do it for. Asked before anything of the project's workspace is
   * touched, so such a backend never answers `workspace_busy` or fails for the workspace's sake.
   */
  prewarmSkip(backendId: NativeBackendId, backendProfileId?: string): NativePrewarmResult | undefined {
    if (!this.registry.get(backendId)?.prewarm) return { state: 'skipped', reason: 'backend_unsupported' };
    try { this.validateProfile(backendId, backendProfileId); }
    catch (error) {
      if (error instanceof AppError && error.code === 'NATIVE_PROFILE_NOT_FOUND') return { state: 'skipped', reason: 'profile_unsupported' };
      throw error;
    }
    return undefined;
  }

  /**
   * Starts the backend's unused process for the project's next session, when it keeps one. Says
   * `skipped` with the reason for a backend that does not, or for a profile it cannot do it for.
   */
  async prewarm(backendId: NativeBackendId, request: NativePrewarmRequest): Promise<NativePrewarmResult> {
    const driver = this.registry.require(backendId);
    if (!driver.prewarm) return { state: 'skipped', reason: 'backend_unsupported' };
    let profile: NativeBackendProfileConfig;
    try { profile = this.validateProfile(backendId, request.backendProfileId); }
    catch (error) {
      if (error instanceof AppError && error.code === 'NATIVE_PROFILE_NOT_FOUND') return { state: 'skipped', reason: 'profile_unsupported' };
      throw error;
    }
    const { project, backendProfileId: _profile, ...rest } = request;
    await prepareSource(profile.config);
    return await driver.prewarm(this.host, project, profile, rest);
  }

  /** Stops the unused process a prewarm answered with `claimId`; nothing when the backend is gone or a session claimed it. */
  async releasePrewarm(backendId: NativeBackendId, claimId: string): Promise<void> {
    await this.registry.get(backendId)?.releasePrewarm?.(this.host, claimId);
  }

  /** What a backend's saved profiles may carry (`NativeBackendTraits.profileSettings`); none for a backend that is not installed. */
  profileRules(backendId: NativeBackendId): NativeProfileSettingsRules {
    const driver = this.registry.get(backendId);
    return { label: driver?.label ?? backendId, ...driver?.traits?.profileSettings };
  }

  /** The directories where installed backends keep images a preview may read, from each driver's own layout and saved profiles. */
  imageHomes(): { attachments: string[]; generated: string[] } {
    const homes: { attachments: string[]; generated: string[] } = { attachments: [], generated: [] };
    for (const driver of this.registry.list()) {
      if (!driver.stored?.imageHomes) continue;
      const own = driver.stored.imageHomes(this.profileSettings(driver.id).profiles);
      if (own?.attachments) homes.attachments.push(...own.attachments);
      if (own?.generated) homes.generated.push(...own.generated);
    }
    return homes;
  }

  /** The gateway protocols a backend's profiles can be pointed at; none for a backend that is not registered. */
  consumesProtocols(backendId: NativeBackendId): readonly GatewayProtocol[] {
    return this.registry.get(backendId)?.traits?.consumesProtocols ?? [];
  }

  /** A driver's check of a profile config before the settings store it; a backend without a driver is `NATIVE_BACKEND_UNAVAILABLE`. */
  validateProfileConfig(backendId: NativeBackendId, config: Record<string, unknown>): void {
    this.registry.require(backendId).validateProfileConfig?.(config);
  }

  /** Check the merged connection without fetching a catalog or requiring the user to be signed in to a CLI. */
  async validateGateway(config: Record<string, unknown>): Promise<void> {
    const source = modelSourceOf(config);
    if (!source || !modelSourceProvider(source)) return;
    try {
      await prepareSource(config);
      const reason = resolveSource(source, config).reason;
      if (reason) throw new Error(reason);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Gateway unavailable';
      throw new AppError('INVALID_BACKEND_PROFILE', safeBackendReason(`${modelSourceProvider(source)?.label ?? source}: ${reason}`, { config }));
    }
  }

  /** The driver's own model listing, without this service's cache; the CLI runs in `cwd`, which stands in for a project. */
  async driverModels(backendId: NativeBackendId, cwd: string): Promise<ModelInfo[]> {
    const driver = this.registry.require(backendId);
    const project: Project = { id: '', name: '', cwd, createdAt: '', updatedAt: '' };
    return await driver.listModels(this.host, project, this.validateProfile(backendId));
  }

  validateProfile(backendId: NativeBackendId, profileId?: string): NativeBackendProfileConfig {
    const driver = this.registry.require(backendId);
    const profiles = this.profiles(driver);
    const selected = (profileId ? profiles.find(item => item.id === profileId) : undefined)
      ?? profiles.find(item => item.isDefault)
      ?? profiles[0];
    if (!selected || (profileId && selected.id !== profileId)) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'Native backend profile does not exist', 404, { backendId });
    return selected;
  }

  /**
   * Resolves a validated profile for gateway-backed side chats: explicit endpoints and model sources
   * (including non-adapter sources confined to the agent picker) stay untouched, while bare local CLI
   * profiles fall back to the driver's owner gateway or CLI-process streaming executor.
   */
  discussionGatewayProfile(backendId: NativeBackendId, profileId?: string): NativeBackendProfileConfig {
    const profile = this.validateProfile(backendId, profileId);
    if (modelSourceOf(profile.config) || str(profile.config.apiEndpoint)) return profile;
    const driver = this.registry.require(backendId);
    const resolved = driver.gatewayProfile?.(profile);
    if (!resolved) return profile;
    if (str(resolved.config.apiEndpoint)) return resolved;
    return driver.auxiliaryComplete && driver.auxiliaryStreamChat ? withDriverGateway(resolved, driver) : profile;
  }

  /** Bind the current driver and this exact profile; disabling a plugin withdraws its executor. */
  discussionRunner(profile: NativeBackendProfileConfig) {
    const driver = this.registry.get(profile.backendId);
    const run = driver?.streamDiscussion?.bind(driver, this.host, profile);
    if (!run) return undefined;
    return async (request: Parameters<typeof run>[0]) => {
      try { await run(request); }
      catch (error) {
        request.signal.throwIfAborted();
        throw redactBackendError(error instanceof Error ? error : new Error('The agent could not answer'), profile);
      }
    };
  }

  private sameDiscussionProvider(profile: NativeBackendProfileConfig, current: string, next: string): boolean {
    const driver = this.registry.require(profile.backendId);
    return driver.discussionModelScope?.(profile, current) === driver.discussionModelScope?.(profile, next);
  }

  async resolveDiscussionModel(profile: NativeBackendProfileConfig, model: string, confirmed?: string): Promise<string> {
    const driver = this.registry.require(profile.backendId);
    if (!driver.resolveDiscussionModel) return model;
    const resolved = await driver.resolveDiscussionModel(profile, model, confirmed);
    if (resolved === undefined) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'The source model provider cannot be determined', 409);
    return resolved;
  }

  async validateDiscussionModel(profile: NativeBackendProfileConfig, current: string, next: string): Promise<string> {
    // Existing discussions must never reinterpret a stored default/alias through a changed CLI configuration.
    if (await this.resolveDiscussionModel(profile, current) !== current) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'The saved model provider cannot be determined', 409);
    if (next === current) return current;
    const resolved = await this.resolveDiscussionModel(profile, next, parseNativeModelSelection(current).model);
    if (!this.sameDiscussionProvider(profile, current, resolved)) throw new AppError('DISCUSSION_PROVIDER_UNAVAILABLE', 'A side chat keeps its provider', 409);
    const base = parseNativeModelSelection(resolved).model;
    if (base === parseNativeModelSelection(current).model) return resolved;
    const catalog = await this.discussionModels(profile, current);
    if (!catalogEntry(catalog, base)) throw new AppError('INVALID_MODEL', 'Choose a model from the list', 400);
    return resolved;
  }

  async discussionModels(profile: NativeBackendProfileConfig, current: string): Promise<ModelInfo[]> {
    const driver = this.registry.require(profile.backendId);
    const listed = await this.listModels(driver, undefined, profile).catch(() => []);
    const models = curateModels(listed, profile, undefined, modelNormalizer(driver, profile))
      .filter(model => this.sameDiscussionProvider(profile, current, model.value));
    const selected = parseNativeModelSelection(current).model;
    if (!catalogEntry(models, selected)) {
      models.unshift({ value: selected, name: selected || profile.name, configOptions: [] });
    }
    return models;
  }

  /** A driver's capabilities, with whether its launches carry the Riffet MCP server. */
  async driverCapabilities(driver: NativeBackendDriver, profile: NativeBackendProfileConfig, usageProfile: NativeBackendProfileConfig | null = profile, options?: { locale?: AppLocale }) {
    const capabilities = await driver.capabilities(this.host, profile, options);
    const profileFields = capabilities.profileFields ?? defaultProfileFields(driver.id, capabilities.interactionTransport);
    return { ...capabilities, supportsRecovery: true, supportsTargetedStop: capabilities.supportsTargetedStop ?? true,
      supportsDiscussion: Boolean(driver.streamDiscussion || driver.gatewayProfile),
      supportsUsage: Boolean(usageProfile && usageRoute(driver, usageProfile)?.supported),
      supportsMcpQuery: Boolean(driver.extensions?.sessionMcp || driver.extensions?.loaded),
      supportsStandingMember: capabilities.supportsStandingMember ?? Boolean(driver.traits?.startsNewTopic),
      ...(profileFields ? { profileFields } : {}),
      ...(driver.traits?.riffetTools ? { supportsRiffetTools: true } : {}),
      ...(driver.traits?.extensionToggles ? { extensionToggles: { ...driver.traits.extensionToggles } } : {}),
      consumesProtocols: [...(driver.traits?.consumesProtocols ?? [])] };
  }

  async capabilitiesFor(backendId: NativeBackendId, profileId?: string, options?: { locale?: AppLocale }) {
    const driver = this.registry.require(backendId);
    const profile = this.validateProfile(backendId, profileId);
    return this.driverCapabilities(driver, profile, profile, options);
  }

  async assertProfileAvailable(backendId: NativeBackendId, profile: NativeBackendProfileConfig, capabilities: NativeBackendCapabilities): Promise<void> {
    const driver = this.registry.require(backendId);
    const { result } = await this.backendAvailability(driver, profile);
    if (!result.available || await this.terminalHostIssue(driver, capabilities, result.cliMissing)) {
      throw new AppError('NATIVE_BACKEND_UNAVAILABLE', 'The member’s Agent is unavailable on this server', 409);
    }
  }

  normalizeModel(backendId: NativeBackendId, profileId: string | undefined, model: string): string {
    const driver = this.registry.require(backendId);
    const profile = this.validateProfile(backendId, profileId);
    return driver.normalizeModel?.(model, profile) ?? model;
  }

  validateNativeSessionId(backendId: NativeBackendId, nativeSessionId: string): void {
    this.registry.require(backendId).validateNativeSessionId?.(nativeSessionId);
  }

  profiles(driver: NativeBackendDriver): NativeBackendProfileConfig[] {
    const builtins = driver.profiles(this.host);
    const saved = this.options.profiles?.get(driver.id);
    const defaultProfileId = saved?.defaultProfileId ?? this.options.defaultProfileId?.(driver.id);
    const configured = saved?.profiles ?? [];
    const profiles = builtins.map(profile => {
      const settings = configured.find(item => item.id === profile.id);
      const secretConfig = this.options.profiles?.getConfig(driver.id, profile.id) ?? {};
      const { hasApiKey: _hasApiKey, ...safeConfig } = settings ?? {};
      return {
        ...profile,
        ...(settings ? { name: settings.name, description: settings.description } : {}),
        isDefault: profile.id === defaultProfileId || (!defaultProfileId && profile.isDefault),
        config: { ...profile.config, ...safeConfig, ...secretConfig },
      };
    });
    for (const settings of configured) {
      if (profiles.some(item => item.id === settings.id)) continue;
      const { hasApiKey: _hasApiKey, isDefault: _isDefault, ...safeConfig } = settings;
      profiles.push({
        id: settings.id, backendId: driver.id, name: settings.name, description: settings.description,
        isDefault: settings.id === defaultProfileId,
        config: { ...safeConfig, ...(this.options.profiles?.getConfig(driver.id, settings.id) ?? {}) },
      });
    }
    return profiles;
  }

  /**
   * Profiles that point at a gateway of their own, credentials included. Server-side only.
   *
   * Explicit API connections remain eligible when a gateway adapter interprets their address.
   * Sources that supply another connection or credential remain confined to the agent picker.
   */
  gatewayProfiles(backendId: NativeBackendId): NativeBackendProfileConfig[] {
    const driver = this.registry.require(backendId);
    return this.profiles(driver)
      .flatMap(profile => {
        const source = modelSourceOf(profile.config);
        if (source) {
          if (modelSourceRole(source) !== 'adapter') return [];
          return str(profile.config.apiEndpoint) || modelSourceProvider(source) ? [profile] : [];
        }
        if (str(profile.config.apiEndpoint)) return [profile];
        const resolved = driver.gatewayProfile?.(profile);
        if (!resolved) return [];
        if (str(resolved.config.apiEndpoint)) return [resolved];
        return driver.auxiliaryComplete ? [withDriverGateway(resolved, driver)] : [];
      });
  }

  profileSettings(backendId: NativeBackendId): NativeBackendProfilesResponse {
    const driver = this.registry.require(backendId);
    const safe = this.options.profiles?.get(backendId) ?? { profiles: [] };
    const configured = safe.profiles;
    const profiles: NativeBackendProfileSettings[] = this.profiles(driver).map(profile => {
      const saved = configured.find(item => item.id === profile.id);
      const settings = saved ?? { id: profile.id, backendId, name: profile.name, description: profile.description };
      // A driver that resolves its launch (executable on PATH, default directory) shows what it resolved when nothing is stored.
      const values = driver.describeProfile?.(profile) ?? profile.config;
      const resolved: NativeBackendProfileSettings = { ...settings, isDefault: profile.isDefault };
      for (const key of ['executable', 'configDir', 'sourceDir', 'apiEndpoint', 'agentEndpoint', 'defaultModel'] as const) {
        if (typeof values[key] === 'string' && resolved[key] === undefined) resolved[key] = values[key] as string;
      }
      // A source is never inherited from a builtin's config; only a saved profile can
      // carry one, so this reads `settings` rather than `values`.
      if (typeof settings.modelSource === 'string' && resolved.modelSource === undefined) resolved.modelSource = settings.modelSource;
      if (typeof values.disableAutoUpdate === 'boolean' && resolved.disableAutoUpdate === undefined) resolved.disableAutoUpdate = values.disableAutoUpdate;
      resolved.hasApiKey = settings.hasApiKey ?? typeof profile.config.apiKey === 'string';
      if (resolved.enabledModels) resolved.enabledModels = [...new Set(resolved.enabledModels.map(modelNormalizer(driver, profile)))];
      return resolved;
    });
    return { profiles, ...(safe.defaultProfileId ? { defaultProfileId: safe.defaultProfileId } : {}) };
  }

  /** A deleted pending choice must not hide controls for a writer whose profile still exists. */
  currentSession(session: Session): Session {
    const actual = session.nativeRuntime?.profileId;
    if (!session.configPending || !actual || !session.backendProfileId || actual === session.backendProfileId) return session;
    let driver: NativeBackendDriver;
    try { driver = this.registry.require(backendIdOf(session)); } catch { return session; }
    const profiles = this.profiles(driver);
    return profiles.some(profile => profile.id === actual) && !profiles.some(profile => profile.id === session.backendProfileId)
      ? { ...session, backendProfileId: actual }
      : session;
  }

  /** A bound session keeps its launch connection. Read model preferences only while the saved
   * profile still points at that connection, including when the user clears a declaration. */
  withCurrentModels(profile: NativeBackendProfileConfig, saved = this.options.profiles?.getConfig(profile.backendId, profile.id)): NativeBackendProfileConfig {
    if (!saved || saved === profile.config || !sameNativeProfileKeyTarget(profile.config, saved, modelSourceRole)) return profile;
    const { enabledModels, modelContextWindows, modelInputModalities } = saved;
    return { ...profile, config: { ...profile.config, enabledModels, modelContextWindows, modelInputModalities } };
  }

  /**
   * Listing models means spawning a CLI or calling a gateway, which takes seconds. A listing is
   * reused while fresh and, once stale, still answered at once while a refresh runs behind it.
   * The key covers the whole profile config, so editing a provider never serves its old list.
   * A driver that keeps its own provider catalog (`cachesModels`) is asked directly.
   */
  listModels(driver: NativeBackendDriver, project: Project | undefined, profile: NativeBackendProfileConfig, session?: Session): Promise<ModelInfo[]> {
    if (driver.traits?.cachesModels) return driver.listModels(this.host, project, profile, session);
    const key = createHash('sha256').update(JSON.stringify([driver.id, profile.id, profile.config, project?.cwd ?? null, session?.model ?? ''])).digest('hex');
    return this.modelListings.get(key, () => driver.listModels(this.host, project, profile, session));
  }

  /**
   * The availability a backend list reports. A probe spawns a CLI, so the answer is cached briefly:
   * this route is polled by every open page, and `available: true` used to be hardcoded here — which
   * is why a backend whose executable could not be found still showed up as healthy until a
   * conversation tried to start it.
   */
  private async backendAvailability(driver: NativeBackendDriver, profile: NativeBackendProfileConfig, options: { staleOk?: boolean; recheckMissing?: boolean; recheckUnavailable?: boolean } = {}): Promise<AvailabilityEntry> {
    // Hashed with the profile's config, as the model listings are: an edited provider is probed anew
    // rather than answered from its old settings, and no secret is kept in a key.
    const key = createHash('sha256').update(JSON.stringify([driver.id, profile.id, profile.config])).digest('hex');
    const cached = this.availability.get(key);
    if (options.recheckMissing && cached?.result.cliMissing) return this.probeAvailability(key, driver, profile);
    // A reader that reports the reason it cannot run asks again; one that found the backend usable takes that answer while fresh.
    if (options.recheckUnavailable && cached && !cached.result.available) return this.probeAvailability(key, driver, profile);
    if (cached && cached.checkedAt + AVAILABILITY_FRESH_MS > Date.now()) return cached;
    // A caller that can show the last answer (a default pick, the Agent list) takes it and lets the refresh run behind it.
    if (cached && options.staleOk) { void this.probeAvailability(key, driver, profile); return cached; }
    return this.probeAvailability(key, driver, profile);
  }

  /** One probe per backend profile at a time: callers that arrive while it runs share its answer. */
  private probeAvailability(key: string, driver: NativeBackendDriver, profile: NativeBackendProfileConfig): Promise<AvailabilityEntry> {
    const running = this.availabilityProbes.get(key);
    if (running) return running;
    const probe = this.checkAvailability(driver, profile).then(result => {
      const entry = { result, checkedAt: Date.now() };
      // Re-inserted so the bound evicts the profiles probed longest ago, not the ones read most.
      this.availability.delete(key);
      this.availability.set(key, entry);
      for (const oldest of this.availability.keys()) {
        if (this.availability.size <= MAX_AVAILABILITY_ENTRIES) break;
        this.availability.delete(oldest);
      }
      return entry;
    }).finally(() => this.availabilityProbes.delete(key));
    this.availabilityProbes.set(key, probe);
    return probe;
  }

  private async checkAvailability(driver: NativeBackendDriver, profile: NativeBackendProfileConfig): Promise<NativeBackendAvailability> {
    // A source backed by another process can only resolve after prepare completes; a wedged CLI probe must not stall every caller.
    const check = catalogCheckProfile(profile);
    return withDeadline(
      prepareSource(check.config).catch(() => undefined).then(() => driver.available(this.host, check)),
      AVAILABILITY_PROBE_DEADLINE_MS,
      `${driver.label} availability check timed out`,
    ).catch(error => ({ available: false, reason: error instanceof Error ? error.message : 'Backend is unavailable' }));
  }

  private async otherProfilesMissing(driver: NativeBackendDriver, profiles: NativeBackendProfileConfig[], defaultProfile: NativeBackendProfileConfig): Promise<boolean> {
    for (const profile of profiles) {
      if (profile.id !== defaultProfile.id && !(await this.checkAvailability(driver, profile)).cliMissing) return false;
    }
    return true;
  }

  /**
   * The offered backends whose CLI is installed and usable (default provider), in the canonical Agent order.
   * Probes run side by side and share {@link backendAvailability}'s cache; once a backend has been probed,
   * its last answer is used at once and a stale one is refreshed behind it, so a settings read waits on a
   * CLI only the first time.
   */
  private async terminalHostIssue(
    driver: NativeBackendDriver,
    capabilities: NativeBackendCapabilities,
    cliMissing: boolean | undefined,
    fresh = false,
  ): Promise<string | undefined> {
    if (cliMissing) return undefined;
    if (capabilities.supportsTerminal !== true && capabilities.requiresLiveTerminal !== true) return undefined;
    const mux = await probeMux({ fresh });
    if (mux.status === 'ok') return undefined;
    return `${driver.label} requires riffet-mux${mux.reason ? ` (${mux.reason})` : ''}.`;
  }

  async availableBackendIds(): Promise<NativeBackendId[]> {
    const checked = await Promise.all(this.registry.list().map(async (driver) => {
      const profiles = this.profiles(driver);
      const profile = profiles.find(item => item.isDefault) ?? profiles[0];
      if (!profile) return undefined;
      const [capabilities, probe] = await Promise.all([
        this.driverCapabilities(driver, profile),
        this.backendAvailability(driver, profile, { staleOk: true }),
      ]);
      if (!probe.result.available) return undefined;
      if (await this.terminalHostIssue(driver, capabilities, probe.result.cliMissing)) return undefined;
      return driver.id;
    }));
    return checked.filter((id): id is NativeBackendId => id !== undefined);
  }

  /**
   * `staleOk` answers from the last probe once one exists and refreshes it behind the answer, as
   * {@link availableBackendIds} does: a page reading the list should not wait on every CLI starting.
   */
  async listBackends(options: { onAvailability?: (id: NativeBackendId, checkedAt: number) => void; installation?: 'cached' | 'recheck-missing'; staleOk?: boolean } = {}): Promise<NativeBackendCatalogEntry[]> {
    if (options.installation === 'recheck-missing') invalidateMuxProbe();
    const entries = await Promise.all(this.registry.list().map(async (driver): Promise<NativeBackendCatalogEntry | undefined> => {
      const profiles = this.profiles(driver);
      const profile = profiles.find(item => item.isDefault) ?? profiles[0];
      if (!profile) return undefined;
      const [capabilities, probe] = await Promise.all([
        this.driverCapabilities(driver, profile),
        this.backendAvailability(driver, profile, { recheckMissing: options.installation === 'recheck-missing', ...(options.staleOk ? { staleOk: true } : {}) }),
      ]);
      const { result: availability, checkedAt } = probe;
      options.onAvailability?.(driver.id, checkedAt);
      // The member picker selects an agent before its profile. A newer CLI in another profile
      // may support members even when the default one does not. Launch checks that exact profile.
      if (!capabilities.supportsStandingMember && driver.traits?.startsNewTopic && profiles.length > 1) {
        const alternatives = await Promise.all(profiles.filter(item => item.id !== profile.id).map(item =>
          this.driverCapabilities(driver, item).then(result => result.supportsStandingMember).catch(() => false)));
        capabilities.supportsStandingMember = alternatives.some(Boolean);
      }
      // The picker needs agent-wide evidence. Cache the aggregate so extra profiles never evict
      // the default profiles that settings and background readers share.
      const cliMissing = availability.cliMissing && options.installation
        && (profiles.length === 1 || await (probe.otherProfilesMissing ??= this.otherProfilesMissing(driver, profiles, profile)));
      const hostIssue = await this.terminalHostIssue(driver, capabilities, cliMissing || availability.cliMissing);
      const available = availability.available && !hostIssue;
      const reason = hostIssue
        ?? (availability.reason ? safeBackendReason(availability.reason, profile) : undefined);
      const rawDefaultModel = typeof profile.config.defaultModel === 'string' ? profile.config.defaultModel : undefined;
      const defaultModel = rawDefaultModel ? driver.normalizeModel?.(rawDefaultModel, profile) ?? rawDefaultModel : undefined;
      return { backendId: driver.id, label: driver.label, available, ...(cliMissing ? { cliMissing: true } : {}), ...(availability.needsLogin ? { needsLogin: true } : {}), profiles: profiles.map(({ config: _config, ...item }) => item), capabilities, models: [], ...(reason ? { reason } : {}), ...(defaultModel ? { defaultModel } : {}), ...cliVersionOf(driver, availability) };
    }));
    return entries.filter((entry): entry is NativeBackendCatalogEntry => entry !== undefined);
  }

  async entry(backendId: string, project: Project | undefined, profileId?: string, session?: Session, options: { allModels?: boolean; locale?: AppLocale } = {}): Promise<NativeBackendCatalogEntry> {
    if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported native backend');
    const driver = this.registry.require(backendId);
    const profiles = this.profiles(driver);
    const requestedSession = session;
    if (session) session = this.currentSession(session);
    const bound = session ? this.sessionProfile(session) : (profileId ? profiles.find(item => item.id === profileId) : undefined)
      ?? profiles.find(item => item.isDefault)
      ?? profiles[0];
    const pendingChoiceRemoved = session !== requestedSession;
    if (!bound || (profileId && bound.id !== profileId && !(pendingChoiceRemoved && profileId === requestedSession?.backendProfileId))) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'The selected native profile does not exist', 404);
    const saved = profiles.find(item => item.id === bound.id);
    const selected = saved ? this.withCurrentModels(bound, saved.config) : bound;
    const check = catalogCheckProfile(selected);
    await prepareSource(check.config);
    // A probe starts the CLI, and every picker and settings save reads a catalog; a usable answer
    // from the last 30 seconds stands, while an unavailable one is probed again for its reason.
    const [capabilities, { result: availability }] = await Promise.all([
      // The CLI check can strip an adapter or use a launch snapshot. Quota follows the saved account.
      this.driverCapabilities(driver, check, saved ?? null, options.locale ? { locale: options.locale } : undefined),
      this.backendAvailability(driver, selected, { recheckUnavailable: true }),
    ]);
    const hostIssue = await this.terminalHostIssue(driver, capabilities, availability.cliMissing);
    const available = availability.available && !hostIssue;
    let reason = hostIssue
      ?? (availability.reason ? safeBackendReason(availability.reason, selected) : undefined);
    let models: ModelInfo[] = [];
    if (available && capabilities.supportsModelSelection) {
      try {
        const listed = await this.listModels(driver, project, selected, session);
        models = options.allModels ? listed : curateModels(listed, selected, session, modelNormalizer(driver, selected));
      }
      catch (error) {
        reason = safeBackendReason(error instanceof Error ? error.message : 'Could not load the model catalog', selected);
        // Without a curated list the CLI used to supply the default and the session's own model.
        const fallback = Array.isArray(selected.config.enabledModels) ? selected
          : { ...selected, config: { ...selected.config, enabledModels: [selected.config.defaultModel] } };
        models = curateModels([], fallback, session, modelNormalizer(driver, selected));
      }
    }
    const defaultModel = profileDefaultModel(driver, selected);
    const continuations = session && capabilities.supportsModelSelection ? await this.continuations(driver, selected, profiles, project, session) : [];
    if (pendingChoiceRemoved && capabilities.supportsModelSelection) {
      // The client still shows the deleted choice as current. Offer the actual writer explicitly
      // so picking its model sends a profile cancellation, rather than another write to that choice.
      const { config: _config, ...publicProfile } = selected;
      continuations.unshift({ profile: publicProfile, models });
      models = [];
    }
    return {
      backendId, label: driver.label, available,
      ...(availability.cliMissing ? { cliMissing: true } : {}),
      ...(availability.needsLogin ? { needsLogin: true } : {}),
      ...(reason ? { reason } : {}),
      profiles: profiles.map(({ config: _config, ...item }) => item), capabilities, models,
      ...(defaultModel ? { defaultModel } : {}),
      ...cliVersionOf(driver, availability),
      ...(continuations.length ? { continuations } : {}),
    };
  }

  /**
   * Only providers sharing the native store and accepted by the driver can resume this conversation.
   * Keep the model-family filter for drivers that have not opted into cross-family continuation.
   */
  private async continuations(driver: NativeBackendDriver, current: NativeBackendProfileConfig, profiles: NativeBackendProfileConfig[], project: Project | undefined, session: Session): Promise<NativeProfileContinuation[]> {
    const key = driver.continuationKey?.(current);
    const crossFamily = driver.traits?.crossFamilyProfileContinuation === true;
    const running = session.model ?? profileDefaultModel(driver, current);
    if (key === undefined || (!crossFamily && !running)) return [];
    const family = !crossFamily && running ? modelFamily(modelNormalizer(driver, current)(running)) : undefined;
    const candidates = profiles.filter(item => item.id !== current.id && driver.continuationKey!(item) === key);
    const listed = await Promise.all(candidates.map(async profile => {
      const normalize = modelNormalizer(driver, profile);
      const listing = (async () => {
        const check = catalogCheckProfile(profile);
        await prepareSource(check.config);
        if (driver.canContinueProfile && !driver.canContinueProfile(catalogCheckProfile(current), check, session)) return undefined;
        return curateModels(await this.listModels(driver, project, profile), profile, undefined, normalize);
      })();
      listing.catch(() => undefined);
      let late!: () => void;
      const waited = new Promise<undefined>(resolve => { late = () => resolve(undefined); });
      const timer = setTimeout(late, CONTINUATION_LISTING_WAIT_MS);
      timer.unref?.();
      const models = await Promise.race([listing, waited]).catch(() => undefined).finally(() => clearTimeout(timer));
      const same = crossFamily ? models : models?.filter(model => modelFamily(normalize(model.value)) === family);
      if (!same?.length) return undefined;
      const { config: _config, ...publicProfile } = profile;
      return { profile: publicProfile, models: same };
    }));
    return listed.filter((item): item is NativeProfileContinuation => item !== undefined);
  }

  /** A live session may keep its launch credentials. A new account read must use the saved ones. */
  invalidateAccountUsage(backendId: NativeBackendId, profileId: string): void {
    for (const [key, read] of this.usageReads) {
      if (read.account?.backendId === backendId && read.account.profileId === profileId) this.usageReads.delete(key);
    }
  }

  /** Only the bound core driver decides which of its profiles use the signed-in account. */
  accountTargets(backendId: NativeBackendId): Array<{ id: string; name: string }> {
    const driver = this.registry.get(backendId);
    if (!driver?.accountUsageProfile || !this.registry.isCore(backendId)) return [];
    return this.profiles(driver).filter(profile => driver.accountUsageProfile!(profile) && !usageRoute(driver, profile)?.source)
      .map(({ id, name }) => ({ id, name }));
  }

  async accountUsage(backendId: NativeBackendId, id: string, refresh = false): Promise<AccountUsageSnapshot> {
    if (!this.accountTargets(backendId).some(target => target.id === id)) {
      throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'This account is unavailable', 404);
    }
    const result = await this.readUsage(backendId, undefined, id, undefined, { refresh, wait: true });
    if (!result?.details) throw new AppError('MODEL_USAGE_UNAVAILABLE', 'Account usage is unavailable', 502);
    return structuredClone({ usage: result.usage, details: result.details, actionRef: result.actionRef });
  }

  /** Claim the displayed action before any await. Replacement or eviction revokes the pending check. */
  async runAccountAction(backendId: NativeBackendId, id: string, ref: string, signal: AbortSignal): Promise<AccountActionResult> {
    const driver = this.registry.require(backendId);
    const profile = this.profiles(driver).find(item => item.id === id);
    if (!profile || !this.registry.isCore(backendId) || !driver.runAccountAction ||
        !driver.accountUsageProfile?.(profile) || usageRoute(driver, profile)?.source) return 'changed';
    const key = driverUsageKey(profile);
    const entry = this.usageReads.get(key);
    const action = entry?.value?.accountAction;
    if (!entry || entry.acting || entry.request || !action || action.ref !== ref || signal.aborted ||
        entry.freshUntil - USAGE_FRESH_MS + USAGE_STALE_MS <= Date.now()) return 'changed';
    // Profiles can share a login. Claim the same benefit only once across those profiles.
    const matches = (read: typeof entry) => read.value?.accountAction?.fingerprint === action.fingerprint;
    for (const read of this.usageReads.values()) if (read.acting && matches(read)) return 'changed';
    entry.acting = true;
    const current = () => !signal.aborted && this.usageReads.get(key) === entry;
    try { return await driver.runAccountAction(profile, action, current); }
    catch { return 'unknown'; }
    finally {
      // The page read after the button must fetch the provider's authoritative result.
      for (const [otherKey, read] of this.usageReads) {
        if (read === entry || matches(read)) this.usageReads.delete(otherKey);
      }
    }
  }

  async usage(backendId: string, project: Project | undefined, profileId?: string, session?: Session, options: {
    refresh?: boolean; wait?: boolean;
    summarize?: (backendId: NativeBackendId, profileId: string, snapshot: AccountUsageSnapshot) => AccountUsageSummary | undefined;
  } = {}): Promise<NativeBackendUsage | undefined> {
    const result = await this.readUsage(backendId, project, profileId, session, options);
    if (!result) return;
    const { usage, details } = result;
    // Re-evaluate the current activation on cache hits too. Only public fields leave the catalog.
    const summary = details && options.summarize?.(result.backendId, result.profileId, { usage, details });
    return summary ? { ...usage, summary } : usage;
  }

  /**
   * Account quota and per-model load for one backend profile, from its selected model source or
   * its CLI. A named source never inherits the CLI login's quota. Reused for a short while; profiles
   * pointing to the same model source with the same address and key share one cached read.
   * Clients with their own last reading can wait for revalidation once the fresh period ends.
   */
  private async readUsage(backendId: string, project: Project | undefined, profileId: string | undefined, session: Session | undefined, options: { refresh?: boolean; wait?: boolean }) {
    if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported native backend');
    const driver = this.registry.require(backendId);
    const profiles = this.profiles(driver);
    // Keep the session's bound identity, but read quota with its current saved settings rather
    // than the launch snapshot a running session deliberately retains.
    const selectedProfileId = session ? this.sessionProfile(session).id : profileId;
    const profile = selectedProfileId ? profiles.find(item => item.id === selectedProfileId) : profiles.find(item => item.isDefault) ?? profiles[0];
    if (!profile || (profileId && profile.id !== profileId)) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'The selected native profile does not exist', 404);
    const route = usageRoute(driver, profile);
    if (!route) return undefined;
    const { source } = route;
    // Account-wide reads use the current saved login, not a live session retaining a previous profile.
    const account = !source && driver.accountUsageProfile?.(profile) && this.registry.isCore(backendId);
    const usageProject = account ? undefined : project;
    const key = source ? await sourceUsageCacheKey(source, profile) : driverUsageKey(profile, usageProject);
    const projectUsage = (reading: BackendUsageReading | undefined) => {
      if (!reading) return;
      const usage: NativeBackendUsage = { ...(reading.account ? { account: reading.account } : {}), models: reading.models, fetchedAt: reading.fetchedAt };
      return { backendId: driver.id, profileId: profile.id, usage, details: account ? reading.accountDetails : undefined,
        actionRef: account && !read?.acting ? reading.accountAction?.ref : undefined };
    };
    let read = key ? this.usageReads.get(key) : undefined;
    if (read?.acting) {
      if (options.refresh) throw new AppError('ACCOUNT_ACTION_PENDING', 'Account action in progress', 409);
      return projectUsage(read.value);
    }
    const refresh = options.refresh === true;
    if (!refresh && read?.value && read.freshUntil > Date.now()) return projectUsage(read.value);
    const stale = !refresh && !options.wait && read?.value && read.freshUntil - USAGE_FRESH_MS + USAGE_STALE_MS > Date.now() ? read.value : undefined;
    if (!read) {
      read = { freshUntil: 0, ...(account ? { account: { backendId, profileId: profile.id } } : {}) };
      if (key) this.usageReads.set(key, read);
      if (this.usageReads.size > MAX_MODEL_LISTINGS) this.usageReads.delete(this.usageReads.keys().next().value!);
    }
    const entry = read;
    const joining = Boolean(entry.request);
    entry.request ??= (source ? sourceUsage(source, profile) : driver.usage!(this.host, usageProject, profile, account ? undefined : session))
      .then(async value => {
        const changed = source && key && await sourceUsageCacheKey(source, profile) !== key;
        if (changed || (key && (account || source) && this.usageReads.get(key) !== entry)) {
          throw new AppError('NATIVE_PROFILE_CHANGED', 'Account changed during refresh', 409);
        }
        entry.value = value;
        entry.freshUntil = value ? Date.now() + USAGE_FRESH_MS : 0;
        return value;
      })
      .catch(error => {
        if (error instanceof AppError && error.statusCode < 500) throw error;
        const raw = error instanceof Error ? error.message : 'Could not read usage';
        throw new AppError('MODEL_USAGE_UNAVAILABLE', safeBackendReason(raw, profile), error instanceof AppError && error.statusCode >= 500 ? error.statusCode : 502);
      })
      .finally(() => { entry.request = undefined; });
    if (stale) { entry.request.catch(() => undefined); return projectUsage(stale); }
    const reading = await entry.request;
    // Another source may have started this read. Check the waiting profile's own account as well.
    if (joining && source && key && await sourceUsageCacheKey(source, profile) !== key) {
      throw new AppError('NATIVE_PROFILE_CHANGED', 'Account changed during refresh', 409);
    }
    return projectUsage(reading);
  }

  /**
   * The composer's `/` menu for one backend profile in one project: static built-ins first, then
   * whatever the provider discovers. Discovery spawns a CLI on some backends, so a listing is
   * reused while fresh and, once stale, answered at once while a refresh runs behind it. A failed
   * discovery still answers with the built-ins.
   */
  async slashCatalog(backendId: string, project: Project | undefined, profileId?: string, session?: Session, options: { refresh?: boolean } = {}): Promise<NativeSlashCatalog> {
    if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported native backend');
    const driver = this.registry.require(backendId);
    const profiles = this.profiles(driver);
    const profile = session ? this.sessionProfile(session) : (profileId ? profiles.find(item => item.id === profileId) : undefined) ?? profiles.find(item => item.isDefault) ?? profiles[0];
    if (!profile || (profileId && profile.id !== profileId)) throw new AppError('NATIVE_PROFILE_NOT_FOUND', 'The selected native profile does not exist', 404);
    const capabilities = await this.driverCapabilities(driver, profile);
    const builtins: NativeSlashItem[] = (capabilities.slashCommands ?? []).map(command => ({ ...command, name: command.name.replace(/^\//, ''), kind: 'command' }));
    let discovered: NativeSlashItem[] = [];
    let reason: string | undefined;
    if (driver.slashItems) {
      try { discovered = await this.discoverSlashItems(driver, project, profile, session, options.refresh === true); }
      catch (error) { reason = safeBackendReason(error instanceof Error ? error.message : 'Could not list skills', profile); }
    }
    let items = mergeSlashItems(builtins, discovered);
    // Discovery may omit the compression command or its destination. Keep explicit routes and skills.
    const compact = capabilities.compactCommand?.trim().replace(/^\//, '');
    if (compact) {
      const index = items.findIndex(item => item.name === compact);
      const item = items[index];
      if (!item) items.push({ name: compact, kind: 'command', result: 'conversation' });
      else if (item.kind === 'command' && !item.path && !item.result) items[index] = { ...item, result: 'conversation' };
    }
    // Standing continuous conversations (personal assistant & continuous team members) start a new
    // topic in place of opening a second conversation; keep `host.standing.newTopic` as the sole
    // source of truth so catalog and dispatch never diverge.
    if (session && driver.traits?.startsNewTopic && this.host.standing?.newTopic?.(session.id, '/new')) {
      items = [
        { name: 'new', description: 'Start a new topic: the context is cleared, memory stays', kind: 'command', result: 'conversation' },
        ...items.filter(item => item.name !== 'new'),
      ];
    }
    return { items, inlineSkills: capabilities.inlineSkills === true, ...(capabilities.slashPolicy ? { slashPolicy: capabilities.slashPolicy } : {}), ...(reason ? { reason } : {}) };
  }

  /** Live MCP state belongs to one session only. The five-minute cache below holds launch probes only. */
  async loadedExtensions(backendId: string, project: Project, profileId?: string, session?: Session, view?: 'launch'): Promise<LoadedExtensions> {
    if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported native backend');
    const driver = this.registry.require(backendId);
    if (session && (backendIdOf(session) !== backendId || session.projectId !== project.id)) {
      throw new AppError('NATIVE_BACKEND_MISMATCH', 'The conversation uses a different agent or project', 409);
    }
    const profile = this.validateProfile(backendId, session ? this.sessionProfile(session).id : profileId);
    if (profileId && profile.id !== profileId) throw new AppError('NATIVE_BACKEND_MISMATCH', 'The conversation uses a different profile', 409);
    if (view !== 'launch' && session && driver.extensions?.sessionMcp) {
      const runtimeMcp = await withDeadline(driver.extensions.sessionMcp(session, project, profile),
        LOADED_EXTENSIONS_DEADLINE_MS, 'Reading the MCP status took too long').catch(() => undefined);
      // A profile switch or /new while a plugin is reading invalidates this session's reply.
      const current = this.host.getSession(session.id);
      if (current.projectId !== project.id || backendIdOf(current) !== backendId ||
          current.nativeSessionId !== session.nativeSessionId || this.sessionProfile(current).id !== profile.id) {
        throw new AppError('MCP_QUERY_UNAVAILABLE', 'The conversation changed during the MCP query', 409);
      }
      if (runtimeMcp) return { runtimeMcp, mcp: runtimeMcp.map(({ name, tools }) => ({ name, tools })), skills: [], checkedAt: new Date().toISOString() };
    }
    if (!driver.extensions?.loaded) throw new AppError('MCP_QUERY_UNAVAILABLE', 'MCP status is unavailable for this conversation', 409);
    // Hashed with the profile's config, as the slash cache is: an edited profile is a new key, and no secret is kept in one.
    // A shared cwd can host regular sessions and several members with different public and private launches.
    const member = session?.agentMemberId ?? project.agentMemberId;
    const scope = member || project.system === 'assistant' ? [project.id, member, session?.origin?.kind, publicScopeOf(session)] : undefined;
    const key = createHash('sha256').update(JSON.stringify([driver.id, profile.id, profile.config, project.cwd, scope])).digest('hex');
    const entry = this.loadedListings.get(key) ?? { at: 0 };
    this.loadedListings.delete(key);
    this.loadedListings.set(key, entry);
    if (this.loadedListings.size > MAX_MODEL_LISTINGS) this.loadedListings.delete(this.loadedListings.keys().next().value!);
    if (entry.value && Date.now() - entry.at < LOADED_EXTENSIONS_FRESH_MS) return entry.value;
    entry.request ??= withDeadline(driver.extensions.loaded(this.host, project, profile, session), LOADED_EXTENSIONS_DEADLINE_MS, 'Reading the loaded extensions took too long')
      .then(({ mcp, skills }) => { const result = { mcp, skills, checkedAt: new Date().toISOString() }; entry.value = result; entry.at = Date.now(); return result; })
      .finally(() => { entry.request = undefined; });
    try { return await entry.request; }
    catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('EXTENSIONS_PROBE_FAILED', safeBackendReason(error instanceof Error ? error.message : 'Could not read the loaded extensions', profile), 502);
    }
  }

  private discoverSlashItems(driver: NativeBackendDriver, project: Project | undefined, profile: NativeBackendProfileConfig, session: Session | undefined, refresh: boolean): Promise<NativeSlashItem[]> {
    const key = createHash('sha256').update(JSON.stringify([driver.id, profile.id, profile.config, project?.cwd ?? null, session?.id ?? null, session?.agentMemberId ?? null, publicScopeOf(session)])).digest('hex');
    return this.slashListings.get(key, () => driver.slashItems!(this.host, project, profile, session), { refresh });
  }

  /**
   * Asks a gateway what it serves using the values a settings form currently holds, including a
   * key typed but not yet saved, so adding a provider is one pass instead of save-then-return.
   * Nothing here is persisted; the answer is a list of candidates the user picks from.
   */
  async probeModels(backendId: string, input: { apiEndpoint?: string; apiKey?: string; profileId?: string; modelSource?: NativeModelSource; apiProtocol?: NativeModelApiProtocol }): Promise<ModelInfo[]> {
    if (!isNativeBackendId(backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported native backend');
    const driver = this.registry.require(backendId);
    const profiles = this.profiles(driver);
    const profile = profiles.find(item => item.id === input.profileId) ?? profiles.find(item => item.isDefault) ?? profiles[0];
    const normalize = profile ? modelNormalizer(driver, profile) : (id: string) => id;
    // Omission can reuse the key for this connection. An explicit blank means clear.
    const storedConfig = input.profileId ? this.options.profiles?.getConfig(backendId, input.profileId) : undefined;
    const stored = input.apiKey === undefined && storedConfig && sameNativeProfileKeyTarget(storedConfig, input, modelSourceRole)
      ? str(storedConfig.apiKey)
      : undefined;
    const apiKey = input.apiKey?.trim() || stored;
    // A source answers for itself, with its own endpoint and credential; the form only has to say
    // which one, which is what lets a source with no typed address be probed at all.
    // An adapter nothing provides is probed as the plain API connection it was layered on, as launches use it.
    const probedSource = input.modelSource ? modelSourceOf({ modelSource: validateNativeModelSource(input.modelSource), apiEndpoint: input.apiEndpoint }) : undefined;
    if (probedSource) {
      const source = probedSource;
      if (!modelSourceProvider(source)) throw new AppError('INVALID_BACKEND_PROFILE', 'This model source is not available on this server');
      const consumes = driver.traits?.consumesProtocols ?? [];
      if (!consumes.length) throw new AppError('INVALID_BACKEND_PROFILE', 'This backend does not support a model source');
      const config: Record<string, unknown> = { modelSource: source, ...(input.apiEndpoint ? { apiEndpoint: validateNativeProfileEndpoint(input.apiEndpoint, 'apiEndpoint') } : {}) };
      if (apiKey || input.apiKey !== undefined) config.apiKey = apiKey ?? null;
      try {
        if (driver.traits?.modelSourceCatalogFromCli) {
          if (!modelSourceSupportsProtocols(source, consumes)) throw new Error(`${modelSourceProvider(source)?.label ?? source} 不支持这个 CLI`);
          await prepareSource(config);
          const reason = resolveSource(source, config).reason;
          if (reason) throw new Error(reason);
          const { apiEndpoint: _prevEndpoint, apiKey: _prevKey, modelSource: _prevSource, ...baseConfig } = storedConfig ?? {};
          const probed: NativeBackendProfileConfig = {
            ...(profile ?? { id: 'probe', backendId, name: driver.label }),
            config: { ...baseConfig, ...config },
          };
          const models = await driver.listModels(this.host, undefined, probed);
          return models.map(model => ({ ...model, value: normalize(model.value) }));
        }
        const models = await sourceCatalog(source, consumes, { form: config });
        return models.map(model => ({ ...model, value: normalize(model.value) }));
      } catch (error) {
        const message = redactSecret(error instanceof Error ? error.message : 'The model catalog could not be read', apiKey);
        throw new AppError('NATIVE_MODEL_PROBE_FAILED', message, 400, undefined, { message });
      }
    }
    const protocols = driver.traits?.profileSettings?.apiProtocols;
    if (protocols) {
      const endpoint = validateNativeProfileEndpoint(input.apiEndpoint, 'apiEndpoint');
      const apiProtocol = validateNativeModelApiProtocol(input.apiProtocol ?? storedConfig?.apiProtocol ?? protocols[0]);
      if (protocols.length === 1 && apiProtocol !== protocols[0]) throw new AppError('INVALID_BACKEND_PROFILE', fixedProtocolMessage(driver.label, protocols[0]!));
      try {
        return await piProviderModels({ id: profile?.id ?? 'probe', backendId, name: driver.label, config: { apiEndpoint: endpoint, apiProtocol, ...(apiKey ? { apiKey } : {}) } });
      } catch (error) {
        const message = redactSecret(error instanceof Error ? error.message : 'The model catalog could not be read', apiKey);
        throw new AppError('NATIVE_MODEL_PROBE_FAILED', message, 400, undefined, { message });
      }
    }
    const endpoint = validateNativeProfileEndpoint(input.apiEndpoint, 'apiEndpoint');
    try {
      const models = await fetchGatewayModels({ baseUrl: endpoint, ...(apiKey ? { apiKey } : {}) });
      return models.map(model => ({ ...model, value: normalize(model.value) }));
    } catch (error) {
      // 4xx so the reason survives the error handler: an unreachable gateway or a rejected key
      // is about the address the user just typed, not a fault in this service.
      const message = redactSecret(error instanceof Error ? error.message : 'The model catalog could not be read', apiKey);
      throw new AppError('NATIVE_MODEL_PROBE_FAILED', message, 400, undefined, { message });
    }
  }
}
