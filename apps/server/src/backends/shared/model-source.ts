// Which models a profile is pointed at, and how it authenticates to them.
//
// A profile can *name* a source instead of typing an address and a key, because some credentials are
// not something a user can type: a token in another tool's cache, a JWT a CLI mints per request.
// Sources come from plugins (docs/PLUGIN_ARCHITECTURE.md); this module is the single place that turns
// a saved name plus the profile's own overrides into wire facts, so the Claude and Codex drivers read
// `ResolvedSource` and never grow a branch per source.

import { createHash } from 'node:crypto';
import { type GatewayProtocol, type ModelSourceBackend, type ModelSourceProvider, type ResolvedSource, type SourceCredential, type SourceOverrides } from '@riffet/plugin-api';
import { protocolBackend, sourceEndpoint, sourceProtocols } from '@riffet/plugin-api/kit';
import type { ModelInfo, NativeBackendId, NativeBackendUsage, NativeModelSource, PluginDeclarations } from '../../../../../packages/contracts/src/index.js';
import { redactError } from '../../errors.js';
import type { NativeBackendDriver, NativeBackendProfileConfig } from '../types.js';
import { configuredGatewayUrl, loopbackHosts } from './configured-gateway.js';
import { gatewayRootUrl } from './gateway-models.js';
import { fetchConfiguredGatewayModels } from './local-gateway-catalog.js';

export { sourceEndpoint };
export type { ModelSourceBackend, ResolvedSource };

const noProviders = (): readonly ModelSourceProvider[] => [];
let providers = noProviders;
let activate: (source: string) => Promise<void> = async () => undefined;
let declaredRole: (source: string) => ModelSourceProvider['role'] = () => undefined;

type CatalogProfile = Pick<NativeBackendProfileConfig, 'id' | 'backendId' | 'config'>;
type CatalogInput = CatalogProfile | { form: Record<string, unknown> };

interface CatalogSettings {
  owner?(source: string): string | undefined;
  declaration(source: string): NonNullable<PluginDeclarations['modelSources']>[number] | undefined;
  savedConfig(backendId: NativeBackendId, profileId: string): Record<string, unknown> | undefined;
  currentEndpoint(backendId: NativeBackendId, profileId: string): unknown;
  backendProtocols(backendId: NativeBackendId): readonly GatewayProtocol[];
  serverPorts(): readonly number[];
}

let catalogSettings: CatalogSettings | undefined;

/**
 * Where sources come from: the app's plugin registry, consulted on every lookup so a source
 * follows its plugin being turned on or off. Until this is called no source resolves.
 */
export function provideModelSources(lookup: () => readonly ModelSourceProvider[], ensure?: (source: string) => Promise<void>, role?: (source: string) => ModelSourceProvider['role'], catalog?: CatalogSettings): () => void {
  catalogSettings = catalog;
  providers = lookup;
  activate = ensure ?? (async () => undefined);
  declaredRole = role ?? (() => undefined);
  return () => { if (providers === lookup) provideModelSources(noProviders); };
}

/** Called from asynchronous launch/catalog boundaries before synchronous credential resolution. */
export async function prepareSource(config: Record<string, unknown>): Promise<void> {
  const source = modelSourceOf(config);
  if (!source) return;
  if (!modelSourceProvider(source)) return;
  await activate(source);
  await modelSourceProvider(source)?.prepare?.(overridesOf(config));
}

export function modelSourceProvider(source: NativeModelSource): ModelSourceProvider | undefined {
  return providers().find(provider => provider.id === source);
}

/** Whether a named source serves at least one protocol in `consumes`. Unknown sources return `true` when `consumes` is non-empty so uninstalled plugins remain editable. */
export function modelSourceSupportsProtocols(source: NativeModelSource, consumes: readonly GatewayProtocol[]): boolean {
  if (!consumes.length) return false;
  const provider = modelSourceProvider(source);
  if (provider) {
    const served = sourceProtocols(provider);
    return consumes.some(protocol => served.includes(protocol));
  }
  const declared = catalogSettings?.declaration(source);
  if (declared?.protocols?.length) return consumes.some(protocol => declared.protocols!.includes(protocol));
  return true;
}

/** Static identity can outlive enablement; asking for it never activates or resolves a source. */
export function modelSourceRole(source: NativeModelSource): ModelSourceProvider['role'] {
  const provider = modelSourceProvider(source);
  return declaredRole(source) ?? provider?.role ?? (provider ? 'source' : undefined);
}

/** The saved source name, whether or not anything provides it on this server. */
export function savedModelSourceOf(config: Record<string, unknown>): NativeModelSource | undefined {
  return typeof config.modelSource === 'string' && config.modelSource ? config.modelSource : undefined;
}

/**
 * The source a launch or catalog read goes through; quota reads the saved name. An adapter only adds
 * gateway behavior to the profile's own connection, so once nothing provides it the profile is that
 * plain API connection again rather than a blocked one. An uninstalled plugin leaves no declared role behind, and the address and key
 * are the user's own either way, so an unknown role falls back too; a declared connection source never does.
 */
export function modelSourceOf(config: Record<string, unknown>): NativeModelSource | undefined {
  const source = savedModelSourceOf(config);
  if (!source || modelSourceProvider(source)) return source;
  const ownEndpoint = typeof config.apiEndpoint === 'string' && config.apiEndpoint.trim();
  return ownEndpoint && modelSourceRole(source) !== 'source' ? undefined : source;
}

function overridesOf(config: Record<string, unknown>): SourceOverrides {
  const apiEndpoint = typeof config.apiEndpoint === 'string' ? config.apiEndpoint.trim() : '';
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  return { ...(apiEndpoint ? { apiEndpoint } : {}), ...(apiKey ? { apiKey } : {}) };
}

function unavailable(source: NativeModelSource): string {
  return `模型源「${source}」当前不可用：提供它的集成未开启`;
}

function describeError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Wire facts for one source. Returns a `reason` rather than throwing: a source that cannot resolve —
 * including one no enabled plugin provides — is a normal state the settings UI reports.
 */
export function resolveSource(source: NativeModelSource, config: Record<string, unknown>): ResolvedSource {
  const provider = modelSourceProvider(source);
  if (!provider) return { reason: unavailable(source) };
  // Plugin code runs inside a synchronous launch path; a throw there must not take the launch down with it.
  try { return provider.resolve(overridesOf(config)); }
  catch (error) { return { reason: `${provider.label}：${describeError(error)}` }; }
}

/**
 * What a launch talks to and authenticates with. A named source's credential already accounts for
 * the profile's own key where the source allows one; without a source, the typed key is the credential.
 */
export function launchSource(config: Record<string, unknown>): { resolved?: ResolvedSource; credential?: SourceCredential } {
  const source = modelSourceOf(config);
  if (source) {
    const resolved = resolveSource(source, config);
    return { resolved, ...(resolved.credential ? { credential: resolved.credential } : {}) };
  }
  const apiKey = typeof config.apiKey === 'string' && config.apiKey ? config.apiKey : undefined;
  return apiKey ? { credential: { kind: 'static', key: apiKey } } : {};
}

export function configuredCatalogDeclaration(source: string, apiEndpoint: unknown) {
  const declaration = catalogSettings?.declaration(source);
  if (declaration?.role !== 'adapter' || !declaration.standardCatalog || typeof apiEndpoint !== 'string') return;
  const endpoint = configuredGatewayUrl(apiEndpoint);
  if (endpoint) return {
    endpoint,
    loopback: loopbackHosts(endpoint).length > 0,
    protocols: declaration.protocols ?? [],
    reasoningLevels: declaration.standardCatalog.reasoningLevels,
  };
}

function matchingSavedOverrides(source: string, config: Record<string, unknown> | undefined, endpoint: string | undefined): SourceOverrides | undefined {
  if (config?.modelSource !== source) return;
  const saved = overridesOf(config);
  if (saved.apiEndpoint === endpoint) return saved;
}

function readOverrides(source: string, input: CatalogInput, operation: 'catalog' | 'usage'): SourceOverrides {
  const overrides = overridesOf('form' in input ? input.form : input.config);
  if (!catalogSettings) return overrides;
  if ('form' in input) {
    if (!overrides.apiEndpoint || input.form.modelSource === source) return overrides;
  } else {
    const saved = catalogSettings.savedConfig(input.backendId, input.id);
    const matched = matchingSavedOverrides(source, saved, overrides.apiEndpoint);
    if (matched) return matched;
    // A live driver default is not a profile override. A session may instead hold an address
    // that has since been removed; never switch that session's catalog to a different gateway.
    if (saved?.modelSource === source && !saved.apiEndpoint &&
        catalogSettings.currentEndpoint(input.backendId, input.id) === overrides.apiEndpoint) {
      return overridesOf(saved);
    }
    // Driver-provided sources can supply their own connection when the profile has no override.
    if (!overrides.apiEndpoint && !saved?.modelSource) return {};
  }
  throw new Error(`Model ${operation} address rejected. Enter the gateway address in the profile.`);
}

async function readSource<T>(source: string, overrides: SourceOverrides, read: (provider: ModelSourceProvider) => Promise<T>): Promise<T> {
  try {
    await prepareSource({ ...overrides, modelSource: source });
    const provider = modelSourceProvider(source);
    if (!provider) throw new Error(unavailable(source));
    return await read(provider);
  } catch (error) {
    // The saved key may be newer than the key in a session's profile snapshot.
    const key = overrides.apiKey;
    if (error instanceof Error && key) throw redactError(error, text => text.replaceAll(key, '[REDACTED]'));
    throw error;
  }
}

/** The CLI's availability probe can check this API connection without preparing or resolving its catalog adapter. */
export function catalogCheckProfile<T extends CatalogProfile>(profile: T): T {
  const source = savedModelSourceOf(profile.config);
  if (!source || !modelSourceProvider(source) || !configuredCatalogDeclaration(source, profile.config.apiEndpoint)) return profile;
  const saved = catalogSettings?.savedConfig(profile.backendId, profile.id);
  const entered = matchingSavedOverrides(source, saved, overridesOf(profile.config).apiEndpoint);
  if (!entered?.apiEndpoint) return profile;
  const { modelSource: _source, apiKey: _oldKey, ...config } = profile.config;
  return { ...profile, config: { ...config, ...entered } };
}

/** Read the first directory that the backend and source share. The form and settings store supply the connection. */
export async function sourceCatalog(source: NativeModelSource, consumes: readonly GatewayProtocol[], input: CatalogInput, signal?: AbortSignal): Promise<ModelInfo[]> {
  const overrides = readOverrides(source, input, 'catalog');
  const configured = configuredCatalogDeclaration(source, overrides.apiEndpoint);
  if (configured && catalogSettings) {
    if (!modelSourceProvider(source)) throw new Error(unavailable(source));
    const standard = ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'];
    const supported = 'form' in input ? consumes : catalogSettings.backendProtocols(input.backendId);
    const protocol = consumes.find(item => supported.includes(item) && configured.protocols.includes(item) && standard.includes(item));
    if (!protocol) throw new Error('The adapter and backend do not share a standard catalog protocol.');
    const clearedKey = 'form' in input && input.form.apiKey === null;
    const loadDefaultKey = clearedKey ? undefined : () => readSource(source, {}, async provider => {
      const resolved = provider.resolve({});
      if (resolved.reason || resolved.credential?.kind !== 'static') return undefined;
      const address = sourceEndpoint(resolved, protocol)?.baseUrl;
      const endpoint = address && configuredGatewayUrl(address);
      // Defaults belong to one gateway, including its path prefix.
      if (endpoint && gatewayRootUrl(endpoint.href) === gatewayRootUrl(configured.endpoint.href)) {
        return resolved.credential.key;
      }
    });
    return await fetchConfiguredGatewayModels(configured.endpoint, {
      apiKey: overrides.apiKey, loadDefaultKey, protocol, reasoningLevels: configured.reasoningLevels, signal,
    }, catalogSettings.serverPorts);
  }
  return await readSource(source, overrides, async provider => {
    const served = sourceProtocols(provider);
    const protocol = consumes.find(item => served.includes(item));
    if (!protocol) throw new Error(`${provider.label} 不支持这个 CLI`);
    // The older per-CLI name goes along for sources written before `catalog` took the protocol.
    return await provider.catalog(protocolBackend(protocol), overrides, protocol);
  });
}

/** Use the same owner for the advertised quota capability and the read. Lazy sources advertise
 * usage in the manifest before activation. A missing source must never fall back to the CLI account. */
export function usageRoute(driver: NativeBackendDriver, profile: CatalogProfile) {
  const source = savedModelSourceOf(profile.config);
  if (source) {
    const provider = modelSourceProvider(source);
    if (!provider) return;
    if (!driver.traits?.modelSourceCatalogFromCli) {
      return { source, supported: Boolean(provider.usage || catalogSettings?.declaration(source)?.usage) };
    }
  }
  if (driver.usage) return { source: undefined, supported: true };
}

/**
 * A declared account may share a complete reading only within its owning plugin.
 * An explicit connection always has its own key. Unknown account identity bypasses the cache.
 */
export async function sourceUsageCacheKey(source: string, input: CatalogProfile): Promise<string | undefined> {
  const overrides = readOverrides(source, input, 'usage');
  const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  if (!overrides.apiEndpoint && !overrides.apiKey) {
    if (!modelSourceProvider(source)?.usage) await activate(source);
    const provider = modelSourceProvider(source);
    if (provider?.usageKey) {
      let identity: string | undefined;
      try { identity = await provider.usageKey(); } catch { return; }
      if (typeof identity !== 'string' || !identity.trim() || identity.length > 512) return;
      const owner = catalogSettings?.owner?.(source);
      return hash(owner ? ['plugin', owner, identity] : ['source-account', source, identity]);
    }
  }
  return hash(['source', source, overrides.apiEndpoint ?? '', overrides.apiKey ?? '']);
}

/** Quota belongs to the selected source's credentials, independently of the CLI's own login. */
export async function sourceUsage(source: NativeModelSource, input: CatalogProfile): Promise<NativeBackendUsage | undefined> {
  const overrides = readOverrides(source, input, 'usage');
  return await readSource(source, overrides, async provider => await provider.usage?.(overrides));
}
