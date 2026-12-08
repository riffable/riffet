import type { PluginPageProvider } from '@riffet/plugin-api';
import { PLUGIN_PAGE_BUDGET, secretHint, type PluginPage, type PluginPageExtraKind, type PluginPageResponse, type PluginReadmeResponse } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { bounded, describeError, type Entry } from './entry.js';
import { builtinPackageRoot } from './package-root.js';
import { checkedPage, packageReadme, pageForClient, pagePath, settingValue } from './page.js';

/** What a plugin's page and README need of the registry. */
export interface PagesPort {
  loading(): Promise<void>;
  require(id: string): Entry;
  events(entry: Entry): readonly string[];
  ensureEntry(entry: Entry, trigger: string): Promise<void>;
  guarded<T>(entry: Entry, run: () => Promise<T>, failureCode?: string): Promise<T>;
  update(id: string, input: unknown, multilineKey?: string): Promise<unknown>;
  invalidateModelCatalogs(): void;
  redact(id: string, text: string): string;
  item(id: string): { secrets: Record<string, string> };
}

export class Pages {
  constructor(private readonly port: PagesPort) {}

  /** The page as the plugin builds it now. Reading it activates a plugin that waits for a command or a view, as opening a view does. */
  async page(id: string, locale: string | undefined, kinds: ReadonlySet<PluginPageExtraKind> = new Set(), rawPath?: unknown, subpages = true): Promise<PluginPageResponse> {
    await this.port.loading();
    const entry = this.port.require(id);
    const path = pagePath(rawPath);
    return { page: pageForClient(await this.readPage(entry, await this.pageProvider(entry), locale, path), kinds, locale, subpages) };
  }

  /** One change from the page: a setting saved as `update` saves it, or a button. Answers with the page read again. */
  async changePage(id: string, input: unknown, kinds: ReadonlySet<PluginPageExtraKind> = new Set(), subpages = true): Promise<PluginPageResponse> {
    await this.port.loading();
    const entry = this.port.require(id);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('INVALID_INPUT', 'Expected a page change');
    const { locale, path: rawPath, set, run, ...rest } = input as Record<string, unknown>;
    if (Object.keys(rest).length || (set === undefined) === (run === undefined)) throw new AppError('INVALID_INPUT', 'Expected one of set or run');
    if (locale !== undefined && typeof locale !== 'string') throw new AppError('INVALID_INPUT', 'locale must be text');
    const path = pagePath(rawPath);
    const provider = await this.pageProvider(entry);
    const context = { locale: (locale as string | undefined) ?? '', ...(path ? { path } : {}) };
    let message: string | undefined;
    if (set !== undefined) {
      if (!set || typeof set !== 'object' || typeof (set as { key?: unknown }).key !== 'string') throw new AppError('INVALID_INPUT', 'set needs a key and a value');
      const { key, value } = set as { key: string; value: unknown };
      let saved: string | null;
      try { saved = settingValue(value); } catch (error) { throw new AppError('INVALID_INPUT', describeError(error)); }
      if (!entry.plugin.manifest.settings?.some(field => field.key === key)) {
        // Not a setting: a value the plugin keeps itself, which only a page that shows the key may change.
        if (!provider.set) throw new AppError('INVALID_INPUT', `"${key}" is not one of this plugin's settings`);
        if (key.length > 64 || saved !== null && saved.length > PLUGIN_PAGE_BUDGET.textChars) throw new AppError('INVALID_INPUT', 'The value is too long');
        const page = await this.readPage(entry, provider, context.locale, path);
        if (!page.sections.some(section => section.items.some(item => 'key' in item && item.key === key))) throw new AppError('INVALID_INPUT', `This page does not show "${key}"`);
        const outcome = await this.port.guarded(entry, async () => provider.set!(context, key, saved));
        this.invalidateModelCatalogs(entry);
        if (outcome && typeof outcome.message === 'string' && outcome.message.trim()) message = this.port.redact(id, outcome.message.slice(0, 400));
        return this.answer(entry, context, kinds, message, subpages);
      }
      let multilineKey: string | undefined;
      // Short text that already fits the single-line rules saves the same way for either field.
      if (saved !== null && (saved.length > PLUGIN_PAGE_BUDGET.textChars || saved !== saved.trim() || /[\r\n]/.test(saved))
        && entry.plugin.manifest.settings?.some(field => field.key === key && field.kind === 'text')) {
        const page = await this.readPage(entry, provider, context.locale, path);
        if (this.port.require(id) !== entry || entry.active?.contributions?.page !== provider) {
          throw new AppError('PLUGIN_CONFIG_CONFLICT', 'Plugin configuration changed; reload it before saving', 409);
        }
        if (page.sections.some(section => section.items.some(item => item.kind === 'text' && item.key === key && item.multiline))) multilineKey = key;
      }
      await this.port.update(id, { settings: { [key]: saved } }, multilineKey);
    } else {
      if (!run || typeof run !== 'object') throw new AppError('INVALID_INPUT', 'run needs an action');
      const { action, item } = run as { action?: unknown; item?: unknown };
      if (typeof action !== 'string' || !action || action.length > 64 || (item !== undefined && (typeof item !== 'string' || item.length > 512))) throw new AppError('INVALID_INPUT', 'run needs an action');
      if (!provider.run) throw new AppError('INTEGRATION_ACTION_NOT_FOUND', 'This page has no buttons', 404);
      const outcome = await this.port.guarded(entry, async () => provider.run!(context, action, item as string | undefined));
      this.invalidateModelCatalogs(entry);
      if (outcome && typeof outcome.message === 'string' && outcome.message.trim()) message = this.port.redact(id, outcome.message.slice(0, 400));
    }
    return this.answer(entry, context, kinds, message, subpages);
  }

  private invalidateModelCatalogs(entry: Entry): void {
    if (entry.plugin.manifest.contributes?.modelSources?.length || entry.active?.contributions?.modelSources?.length) this.port.invalidateModelCatalogs();
  }

  private async answer(entry: Entry, context: { locale: string; path?: string }, kinds: ReadonlySet<PluginPageExtraKind>, message: string | undefined, subpages: boolean): Promise<PluginPageResponse> {
    // A change may have turned the plugin off (a setting its detection reads): the page is then not there to read.
    const now = entry.active?.contributions?.page;
    if (!now) throw new AppError('INTEGRATION_DISABLED', 'This plugin is off', 409);
    return { page: pageForClient(await this.readPage(entry, now, context.locale, context.path), kinds, context.locale, subpages), ...(message ? { message } : {}) };
  }

  /** The README for `locale`: `README.<tag>.md`, else `README.md`, in the package's directory. Never runs the plugin. */
  async readme(id: string, locale: string | undefined): Promise<PluginReadmeResponse> {
    await this.port.loading();
    const entry = this.port.require(id);
    const root = entry.root ?? (entry.source === 'builtin' ? builtinPackageRoot(id) : undefined);
    const text = root ? await packageReadme(root, locale) : undefined;
    // The details already show the name: a first heading that only repeats it is left out.
    const { manifest } = entry.plugin;
    const names = new Set([manifest.name, manifest.id, ...Object.values(manifest.title ?? {})].map(name => name.trim().toLowerCase()));
    const heading = text?.match(/^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/);
    const readme = heading && names.has(heading[1]!.toLowerCase()) ? text!.slice(heading[0].length).trimStart() : text?.trimStart();
    return readme ? { readme } : {};
  }

  private async pageProvider(entry: Entry): Promise<PluginPageProvider> {
    const { manifest } = entry.plugin;
    if (!manifest.contributes?.page) throw new AppError('INTEGRATION_PAGE_NOT_FOUND', 'This plugin has no page', 404);
    if (!entry.active && (this.port.events(entry).includes('view') || this.port.events(entry).includes('command'))) await this.port.ensureEntry(entry, 'view:page');
    const provider = entry.active?.contributions?.page;
    if (!provider) throw new AppError('INTEGRATION_DISABLED', 'This plugin is off', 409);
    return provider;
  }

  private async readPage(entry: Entry, provider: PluginPageProvider, locale: string | undefined, path?: string): Promise<PluginPage> {
    const { manifest } = entry.plugin;
    const settings = new Map((manifest.settings ?? []).map(field => [field.key, field.kind] as const));
    const secrets = (() => { try { return this.port.item(manifest.id).secrets; } catch { return {}; } })();
    return this.port.guarded(entry, async () => {
      let raw: unknown;
      await bounded(async () => { raw = await provider.read({ locale: locale ?? '', ...(path ? { path } : {}) }); }, 10_000);
      return checkedPage(raw, settings, key => Boolean(secrets[key]), key => secretHint(secrets[key]), Boolean(provider.set));
    }, 'INTEGRATION_PAGE_FAILED');
  }
}
