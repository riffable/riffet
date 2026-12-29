// The conversations' browsers (docs/BROWSER.md §3, §5): one shared default persistent profile (like a dedicated Chrome
// profile so sign-ins work across every conversation and project), optional per-session ephemeral isolated contexts
// (`isolated: true`), per-conversation tab ownership, native dialog tracking, full network ring buffer, and live frames.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { BrowserContext, CDPSession, Dialog, Page } from 'playwright-core';
import { BROWSER_PLUGIN_BUDGET } from '@contracts';
import type { PluginChannelContext, PluginChannelSocket, PluginHost } from '@riffet/plugin-api';
import { setNetworkConditions, trackDiagnostics, type Diagnostics } from './diagnostics.js';
import { browserChoice, Engine } from './engine.js';
import { BrowserLibraryStore, savedUrl } from './library.js';
import { BrowserFavicons } from './favicons.js';
import { trackVisits } from './visits.js';
import type { BrowserIcons, BrowserLiveState, BrowserPending, BrowserTab, BrowserVisit } from './protocol.js';
import { hostMatches, sitePatterns } from './risk.js';

export { redactHeaders } from './diagnostics.js';

const IDLE_MS = 15 * 60_000;
const VIEWER_BUFFER_LIMIT = BROWSER_PLUGIN_BUDGET.viewerBufferBytes;
export const DEFAULT_PROFILE = 'default';
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** Bytes under `path`, symbolic links not followed; 0 when it is not there. */
async function sizeOf(path: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(items.map(async item => {
      const full = join(dir, item.name);
      if (item.isDirectory()) await walk(full);
      else if (item.isFile()) total += (await stat(full).catch(() => undefined))?.size ?? 0;
    }));
  };
  await walk(path);
  return total;
}

/** Pick a non-colliding path inside `dir` so repeated downloads with the same filename never overwrite each other. */
export function uniqueDownloadPath(dir: string, suggestedFilename: string, exists: (path: string) => boolean = existsSync): string {
  const safeName = basename(suggestedFilename || '').trim() || 'download';
  const candidate = join(dir, safeName);
  if (!exists(candidate)) return candidate;
  const ext = extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let index = 1; index < 10_000; index++) {
    const next = join(dir, `${stem} (${index})${ext}`);
    if (!exists(next)) return next;
  }
  return join(dir, `${stem}-${Date.now()}${ext}`);
}

export interface PendingDialog {
  type: string;
  message: string;
  defaultValue: string;
  dialog: Dialog;
}

export interface PageEmulation {
  colorScheme?: 'light' | 'dark' | 'no-preference';
  mobile?: boolean;
  deviceScaleFactor?: number;
  locale?: string;
  timezone?: string;
  offline?: boolean;
}

export interface Tab {
  id: string;
  page: Page;
  isolated: boolean;
  profile?: string;
  diagnostics: Diagnostics;
  lastScreenshot?: { key: string; image: Buffer };
  pendingDialog?: PendingDialog;
  dialogListeners: Set<() => void>;
  lastSnapshots: Map<string, string>;
  cdp?: CDPSession;
  policy?: Promise<void>;
  stopInterception?: () => void;
}

interface Waiter { resolve: (value: boolean) => void }

interface ManagedContext {
  context: Promise<BrowserContext>;
  blocked: string;
}

export interface SessionBrowser {
  id: string;
  projectId?: string;
  tabs: Map<string, Tab>;
  active?: string;
  nextTab: number;
  operation?: AbortController;
  notifyPeer?: (notice: { title: string; body: string }) => void;
  pending?: BrowserPending;
  waiter?: Waiter;
  /** Set when a handoff outlived its tool call: the user's 完成 wakes the conversation. */
  wakeOnDone: boolean;
  /** The user operated the page since the agent last looked; the next result says so. */
  touched: boolean;
  /** Hides the action labels while the user's own input arrives: they show what the agent does. */
  quietUntil?: NodeJS.Timeout;
  downloads: Array<{ path: string; url: string }>;
  pendingDownloads: Set<Promise<void>>;
  /** Named incognito contexts live until their last tab closes. Empty name = isolated:true. */
  profiles: Map<string, ManagedContext>;
  peer?: boolean;
  viewers: Map<PluginChannelSocket, PluginChannelContext>;
  stream?: { page: Page; dispose: () => Promise<void>; actions: (on: boolean) => Promise<void> };
  lastFrame?: Buffer;
  lastUsed: number;
}

export class Browsers {
  readonly engine: Engine;
  readonly library: BrowserLibraryStore;
  private readonly favicons: BrowserFavicons;
  private shared?: ManagedContext;
  private readonly sessions = new Map<string, SessionBrowser>();
  private readonly owners = new WeakMap<Page, SessionBrowser>();
  private readonly timer: NodeJS.Timeout;
  private broadcastTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly host: PluginHost, readonly stateDir: string) {
    this.library = new BrowserLibraryStore(stateDir, change => this.publishLibrary(change), host.error);
    this.favicons = new BrowserFavicons(join(stateDir, 'profiles', DEFAULT_PROFILE), this.library);
    void this.favicons.refresh();
    this.engine = new Engine(join(stateDir, 'browsers'), join(stateDir, 'user-agents.json'));
    this.timer = setInterval(() => void this.closeIdle(), 60_000);
    this.timer.unref();
  }

  get choice() { return browserChoice(this.host.settings()); }
  installed(): boolean { return this.engine.installed(this.choice); }

  session(id: string, projectId?: string): SessionBrowser {
    let session = this.sessions.get(id);
    if (!session) {
      session = {
        id,
        ...(projectId ? { projectId } : {}),
        tabs: new Map(),
        profiles: new Map(),
        nextTab: 1,
        wakeOnDone: false,
        touched: false,
        downloads: [],
        pendingDownloads: new Set(),
        viewers: new Map(),
        lastUsed: Date.now(),
      };
      this.sessions.set(id, session);
    } else if (projectId && !session.projectId) {
      session.projectId = projectId;
    }
    return session;
  }

  existing(id: string): SessionBrowser | undefined { return this.sessions.get(id); }

  // ── Contexts ───────────────────────────────────────────────────────────────

  /** The global default persistent Chromium profile shared across conversations so logins carry over. */
  private sharedContext(): Promise<BrowserContext> {
    if (this.shared) return this.shared.context;
    const entry: ManagedContext = {
      blocked: '',
      context: (async () => {
        const settings = this.host.settings();
        const choice = browserChoice(settings);
        if (!this.engine.installed(choice)) throw this.host.error('BROWSER_NOT_INSTALLED', 'No browser is installed for Riffet. In Riffet, open Plugins › Browser › Settings and download it, or choose Chrome there.', 409);
        const profile = join(this.stateDir, 'profiles', DEFAULT_PROFILE);
        await mkdir(profile, { recursive: true, mode: 0o700 });
        const context = await this.engine.launch(choice, profile, settings.parallelIp === 'true');
        this.favicons.watch();
        // Persistent contexts start with a blank page nobody owns.
        for (const page of context.pages()) void page.close().catch(() => undefined);
        context.on('page', page => void this.adoptPopup(page));
        context.on('close', () => this.dropShared());
        return context;
      })(),
    };
    this.shared = entry;
    entry.context.catch(() => { if (this.shared === entry) this.shared = undefined; });
    return entry.context;
  }

  /** An ephemeral incognito context for one conversation (`isolated: true`), sharing the running Chromium process. */
  private isolatedContext(session: SessionBrowser, profile: string): Promise<BrowserContext> {
    const current = session.profiles.get(profile);
    if (current) return current.context;
    if (session.profiles.size >= BROWSER_PLUGIN_BUDGET.profilesPerSession) throw this.host.error('INVALID_ARGUMENT', 'Close an unused profile first', 409);
    const entry: ManagedContext = {
      blocked: '',
      context: (async () => {
        const base = await this.sharedContext();
        const browser = base.browser();
        if (!browser) throw this.host.error('BROWSER_FAILED', 'Unable to open an isolated context on this browser', 500);
        const context = await browser.newContext({ viewport: DEFAULT_VIEWPORT, acceptDownloads: true });
        context.on('page', page => void this.adoptPopup(page, profile));
        context.on('close', () => {
          if (session.profiles.get(profile) === entry) session.profiles.delete(profile);
        });
        return context;
      })(),
    };
    session.profiles.set(profile, entry);
    entry.context.catch(() => { if (session.profiles.get(profile) === entry) session.profiles.delete(profile); });
    return entry.context;
  }

  /** The context route covers initial requests including popups. Playwright does not route redirect hops. */
  private async applySitePolicy(entry: ManagedContext | undefined, context: BrowserContext): Promise<void> {
    const blocked = this.host.settings().blockSites ?? '';
    if (!entry || entry.blocked === blocked) return;
    await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
    const patterns = sitePatterns(blocked);
    if (patterns.length) await context.route('**/*', route => {
      let host = '';
      try { host = new URL(route.request().url()).hostname; } catch { /* data:, about: */ }
      return host && hostMatches(host, patterns) ? route.abort('blockedbyclient') : route.fallback();
    });
    for (const session of this.sessions.values()) {
      for (const tab of session.tabs.values()) {
        if (tab.page.context() === context) await this.configureInterception(tab, patterns.length > 0);
      }
    }
    entry.blocked = blocked;
  }

  /** Fetch reports every HTTP redirect on this target. Bypass service workers while the policy is active. */
  private async configureInterception(tab: Tab, enabled: boolean): Promise<void> {
    if (enabled === Boolean(tab.policy)) return tab.policy;
    if (!enabled) {
      await tab.policy;
      if (tab.cdp) {
        await tab.cdp.send('Fetch.disable');
        tab.stopInterception?.();
        tab.stopInterception = undefined;
        await tab.cdp.send('Network.setBypassServiceWorker', { bypass: false });
      }
      tab.policy = undefined;
      return;
    }
    const isBlocked = (url: string) => this.isBlocked(url);
    function intercept({ requestId, request }: { requestId: string; request: { url: string } }) {
      const cdp = tab.cdp!;
      void (isBlocked(request.url)
        ? cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        : cdp.send('Fetch.continueRequest', { requestId })).catch(() => undefined);
    }
    tab.policy = (async () => {
      const cdp = tab.cdp ??= await tab.page.context().newCDPSession(tab.page);
      cdp.on('Fetch.requestPaused', intercept);
      tab.stopInterception = () => cdp.off('Fetch.requestPaused', intercept);
      await cdp.send('Network.setBypassServiceWorker', { bypass: true });
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    })();
    return tab.policy;
  }

  isBlocked(url: string): boolean {
    try { return hostMatches(new URL(url).hostname, sitePatterns(this.host.settings().blockSites)); } catch { return false; }
  }

  private dropShared(): void {
    this.favicons.stop();
    void this.favicons.refresh();
    this.shared = undefined;
    for (const session of this.sessions.values()) {
      session.profiles.clear();
      session.tabs.clear();
      session.active = undefined;
      session.stream = undefined;
      session.lastFrame = undefined;
      this.changed(session);
    }
  }

  private async closeIsolated(session: SessionBrowser, profile?: string): Promise<void> {
    const entries = profile === undefined ? [...session.profiles.values()] : [session.profiles.get(profile)];
    if (profile === undefined) session.profiles.clear();
    else session.profiles.delete(profile);
    await Promise.all(entries.map(async entry => {
      if (entry) try { await (await entry.context).close(); } catch { /* already gone */ }
    }));
  }

  private async closeShared(): Promise<void> {
    const entry = this.shared;
    if (!entry) return;
    this.shared = undefined;
    await Promise.all([...this.sessions.values()].map(session => this.closeIsolated(session)));
    try { await (await entry.context).close(); } catch { /* already gone */ }
    this.dropShared();
  }

  private async closeIdle(): Promise<void> {
    const now = Date.now();
    // Reclaim idle isolated contexts and abandoned session records individually first.
    for (const [id, session] of [...this.sessions.entries()]) {
      const busy = session.viewers.size > 0 || Boolean(session.operation || session.waiter) || now - session.lastUsed < IDLE_MS;
      if (busy) continue;
      if (session.profiles.size) await this.closeIsolated(session);
      if (!session.tabs.size && !session.wakeOnDone) {
        if (session.quietUntil) clearTimeout(session.quietUntil);
        const timer = this.broadcastTimers.get(id);
        if (timer) { clearTimeout(timer); this.broadcastTimers.delete(id); }
        this.sessions.delete(id);
      }
    }
    if (!this.shared) return;
    const anyBusy = [...this.sessions.values()].some(item => item.viewers.size > 0 || Boolean(item.operation || item.waiter) || now - item.lastUsed < IDLE_MS);
    if (!anyBusy) await this.closeShared();
  }

  async dispose(): Promise<void> {
    clearInterval(this.timer);
    for (const timer of this.broadcastTimers.values()) clearTimeout(timer);
    this.broadcastTimers.clear();
    for (const session of this.sessions.values()) {
      if (session.quietUntil) clearTimeout(session.quietUntil);
      session.operation?.abort();
      session.waiter?.resolve(false);
      for (const viewer of session.viewers.keys()) viewer.close(4503, 'Browser plugin turned off');
    }
    await this.closeShared();
    this.sessions.clear();
    await this.favicons.dispose();
    this.library.close();
  }

  // ── Data (the plugin's page) ───────────────────────────────────────────────

  private projectPaths?: Promise<Record<string, string>>;

  /** Legacy project paths from before profiles were unified into `default`, kept so existing directories can be named and cleared. */
  private paths(): Promise<Record<string, string>> {
    this.projectPaths ??= readFile(join(this.stateDir, 'projects.json'), 'utf8').then(text => {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string')) as Record<string, string> : {};
    }).catch(() => ({}));
    return this.projectPaths;
  }

  /** Profiles on disk: `default` (the active shared profile) plus any legacy per-project profiles left from older versions. */
  async profiles(): Promise<Array<{ name: string; path?: string; bytes: number; open: boolean; isDefault: boolean }>> {
    const paths = await this.paths();
    const names = await readdir(join(this.stateDir, 'profiles'), { withFileTypes: true }).then(items => items.filter(item => item.isDirectory()).map(item => item.name)).catch(() => [] as string[]);
    const sharedOpen = Boolean(this.shared);
    return Promise.all(names.map(async name => ({
      name,
      ...(paths[name] ? { path: paths[name] } : {}),
      bytes: await sizeOf(join(this.stateDir, 'profiles', name)),
      open: name === DEFAULT_PROFILE && sharedOpen,
      isDefault: name === DEFAULT_PROFILE,
    })));
  }

  downloadsSize(): Promise<number> { return sizeOf(join(this.stateDir, 'downloads')); }

  /** Closes the browser if clearing the active profile, then removes the profile directory: cookies, logins, history and cache. */
  async clearProfile(name: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return;
    if (name === DEFAULT_PROFILE) {
      await this.closeShared();
      this.library.edit({ type: 'clearHistory' });
    }
    await rm(join(this.stateDir, 'profiles', name), { recursive: true, force: true });
    const paths = await this.paths();
    if (paths[name]) {
      delete paths[name];
      await writeFile(join(this.stateDir, 'projects.json'), JSON.stringify(paths), { mode: 0o600 }).catch(() => undefined);
    }
  }

  async clearDownloads(): Promise<void> {
    for (const session of this.sessions.values()) session.downloads.length = 0;
    await rm(join(this.stateDir, 'downloads'), { recursive: true, force: true });
  }

  // ── Tabs ───────────────────────────────────────────────────────────────────

  private adopt(session: SessionBrowser, page: Page, profile?: string): Tab {
    const tab: Tab = {
      id: `t${session.nextTab++}`,
      page,
      isolated: profile !== undefined, profile,
      diagnostics: trackDiagnostics(page, session.pending?.kind === 'handoff'),
      dialogListeners: new Set(),
      lastSnapshots: new Map(),
    };
    session.tabs.set(tab.id, tab);
    this.owners.set(page, session);
    if (!tab.isolated && !session.peer) trackVisits(page, session.id, this.library, () => this.host.logger?.warn('Could not save browser history'));

    page.on('dialog', dialog => {
      const previous = tab.pendingDialog;
      tab.pendingDialog = {
        type: dialog.type(),
        message: dialog.message().slice(0, 2000),
        defaultValue: dialog.defaultValue().slice(0, 1000),
        dialog,
      };
      for (const listener of [...tab.dialogListeners]) listener();
      tab.dialogListeners.clear();
      if (previous && previous.dialog !== dialog) void previous.dialog.dismiss().catch(() => undefined);
      this.changed(session);
    });

    page.on('download', download => {
      if (session.pending?.kind === 'handoff') return;
      const epoch = tab.diagnostics.epoch;
      const task = (async () => {
        const dir = join(this.stateDir, 'downloads', session.id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const path = uniqueDownloadPath(dir, download.suggestedFilename());
        await download.saveAs(path);
        if (tab.diagnostics.epoch === epoch) session.downloads.push({ path, url: download.url() });
      })().catch(() => undefined).finally(() => {
        session.pendingDownloads.delete(task);
      });
      session.pendingDownloads.add(task);
    });

    page.on('framenavigated', frame => { if (frame === page.mainFrame()) { tab.lastSnapshots.clear(); this.changed(session); } });
    page.on('load', () => this.changed(session));
    page.on('close', () => {
      if (tab.pendingDialog) {
        void tab.pendingDialog.dialog.dismiss().catch(() => undefined);
        tab.pendingDialog = undefined;
      }
      if (tab.cdp) {
        void tab.cdp.detach().catch(() => undefined);
        tab.cdp = undefined;
      }
      session.tabs.delete(tab.id);
      if (session.active === tab.id) session.active = [...session.tabs.keys()].pop();
      // When the last isolated tab of a session closes, close its ephemeral context right away.
      if (profile !== undefined && ![...session.tabs.values()].some(item => item.profile === profile)) {
        void this.closeIsolated(session, profile);
      }
      void this.syncStream(session);
      this.changed(session);
    });

    session.active = tab.id;
    void this.syncStream(session);
    this.changed(session);
    return tab;
  }

  /** A page opened by a conversation's page (a popup, `target=_blank`) belongs to that conversation. */
  private async adoptPopup(page: Page, profile?: string): Promise<void> {
    const opener = await page.opener().catch(() => null);
    const session = opener ? this.owners.get(opener) : undefined;
    if (session && !this.owners.has(page)) {
      const tab = this.adopt(session, page, profile);
      await this.configureInterception(tab, !!sitePatterns(this.host.settings().blockSites).length)
        .catch(() => page.close().catch(() => undefined));
    }
  }

  async newTab(session: SessionBrowser, options: { viewport?: { width: number; height: number }; isolated?: boolean; profile?: string } = {}): Promise<Tab> {
    const profile = options.profile ?? (options.isolated ? '' : undefined);
    const context = profile !== undefined ? await this.isolatedContext(session, profile) : await this.sharedContext();
    await this.applySitePolicy(profile !== undefined ? session.profiles.get(profile) : this.shared, context);
    const page = await context.newPage();
    await page.setViewportSize(options.viewport ?? DEFAULT_VIEWPORT);
    const tab = this.adopt(session, page, profile);
    try {
      await this.configureInterception(tab, !!sitePatterns(this.host.settings().blockSites).length);
      return tab;
    } catch (error) {
      await page.close().catch(() => undefined);
      throw error;
    }
  }

  /** Applies per-tab emulation using Playwright Page APIs + Target-scoped CDP so sibling sessions are never affected. */
  async applyEmulation(tab: Tab, emulate: PageEmulation, viewport?: { width: number; height: number }): Promise<void> {
    const { page } = tab;
    if (emulate.colorScheme) await page.emulateMedia({ colorScheme: emulate.colorScheme });
    const needsCdp = emulate.mobile !== undefined || emulate.deviceScaleFactor !== undefined || emulate.locale !== undefined || emulate.timezone !== undefined || emulate.offline !== undefined;
    if (!needsCdp) return;
    const cdp = tab.cdp ?? await page.context().newCDPSession(page);
    tab.cdp = cdp;
    if (emulate.mobile !== undefined || emulate.deviceScaleFactor !== undefined) {
      const size = viewport ?? page.viewportSize() ?? DEFAULT_VIEWPORT;
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: size.width,
        height: size.height,
        deviceScaleFactor: emulate.deviceScaleFactor ?? (emulate.mobile ? 2 : 1),
        mobile: emulate.mobile ?? false,
      });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: emulate.mobile ?? false });
    }
    if (emulate.timezone) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: emulate.timezone });
    if (emulate.locale) await cdp.send('Emulation.setLocaleOverride', { locale: emulate.locale });
    if (emulate.offline !== undefined) await setNetworkConditions(tab, cdp, { offline: emulate.offline });
  }

  /** Wait briefly for downloads triggered during a tool call so the file path is returned immediately. */
  async settleDownloads(session: SessionBrowser, timeoutMs = 400): Promise<void> {
    if (!session.pendingDownloads.size) return;
    await Promise.race([
      Promise.allSettled([...session.pendingDownloads]),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /** The named tab, or the active one; `BROWSER_NO_TAB` when there is none. */
  tab(session: SessionBrowser, id?: string): Tab {
    const tab = session.tabs.get(id ?? session.active ?? '');
    if (!tab) throw this.host.error('BROWSER_NO_TAB', id ? `No tab ${id} in this conversation (open: ${[...session.tabs.keys()].join(', ') || 'none'})` : 'No tab is open; call browser_open first', 404);
    return tab;
  }

  async prepare(session: SessionBrowser): Promise<void> {
    session.lastUsed = Date.now();
    if (this.shared) await this.applySitePolicy(this.shared, await this.shared.context);
    for (const profile of session.profiles.values()) await this.applySitePolicy(profile, await profile.context);
    for (const tab of session.tabs.values()) if (tab.policy) await tab.policy;
  }

  select(session: SessionBrowser, id: string): void {
    this.tab(session, id);
    session.active = id;
    void this.syncStream(session);
    this.changed(session);
  }

  // ── The user ───────────────────────────────────────────────────────────────

  /**
   * The user's input. It never stops the agent; the agent's next result notes it (`touch`, not for a mere pointer move).
   * The action labels, which show what the agent does, are hidden while the input lasts.
   */
  userInput(session: SessionBrowser, touch: boolean): void {
    if (touch) session.touched = true;
    session.lastUsed = Date.now();
    if (session.quietUntil) clearTimeout(session.quietUntil);
    else void session.stream?.actions(false);
    session.quietUntil = setTimeout(() => { session.quietUntil = undefined; void session.stream?.actions(true); }, 1500);
    session.quietUntil.unref();
  }

  private pause(session: SessionBrowser, paused: boolean): void {
    session.downloads.length = 0;
    for (const tab of session.tabs.values()) {
      tab.lastSnapshots.clear();
      tab.lastScreenshot = undefined;
      tab.diagnostics.setPaused(paused);
    }
  }

  takeOver(session: SessionBrowser): void {
    if (session.pending?.kind === 'handoff') return;
    session.operation?.abort(this.host.error('BROWSER_HANDOFF_PENDING', 'The user has control.', 409));
    session.waiter?.resolve(false);
    session.pending = { id: randomUUID(), kind: 'handoff', reason: '', url: '' };
    session.touched = true;
    this.pause(session, true);
    this.changed(session);
  }

  /** 完成: the user has done what `browser_handoff` asked. The waiting call returns, or the conversation is woken. */
  done(session: SessionBrowser, wake?: () => void): void {
    if (session.pending?.kind !== 'handoff') return;
    session.pending = undefined;
    this.pause(session, false);
    const waiter = session.waiter;
    session.waiter = undefined;
    if (waiter) waiter.resolve(true);
    else if (session.wakeOnDone) {
      session.wakeOnDone = false;
      try { if (wake) wake(); else this.host.sessions?.wake(session.id, 'The user has done what you asked in the Riffet browser. Take a new browser_snapshot before acting.'); } catch (error) { this.host.logger?.warn(`wake failed: ${String(error)}`); }
    }
    this.changed(session);
  }

  /** Waits for the user: `true` when allowed (or done), `false` when denied, the signal ended or the time ran out (`timedOut`). */
  async waitForUser(session: SessionBrowser, pending: BrowserPending, notice: { title: string; body: string }, ms: number, signal: AbortSignal): Promise<{ ok: boolean; timedOut: boolean }> {
    signal.throwIfAborted();
    if (session.pending) throw this.host.error('BROWSER_BUSY', 'A decision is already pending', 409);
    if (pending.kind === 'handoff') this.pause(session, true);
    session.pending = pending;
    this.changed(session);
    try { if (session.notifyPeer) session.notifyPeer(notice); else this.host.sessions?.notify(session.id, notice); } catch { /* a notice is best effort */ }
    let timedOut = false;
    const ok = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { timedOut = true; done(false); }, ms);
      const onAbort = () => done(false);
      const done = (value: boolean) => {
        clearTimeout(timer); signal.removeEventListener('abort', onAbort);
        if (session.waiter === waiter) session.waiter = undefined;
        resolve(value);
      };
      const waiter: Waiter = { resolve: done };
      session.waiter = waiter;
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if (session.pending?.id === pending.id && (pending.kind === 'confirm' || ok)) session.pending = undefined;
    this.changed(session);
    return { ok, timedOut };
  }

  answer(session: SessionBrowser, id: string, allow: boolean): void {
    if (session.pending?.kind !== 'confirm' || session.pending.id !== id) return;
    session.waiter?.resolve(allow);
  }

  // ── Live ───────────────────────────────────────────────────────────────────

  /** Titles are async in Playwright; the state carries the last ones read. */
  private readonly titles = new WeakMap<Page, string>();

  state(session: SessionBrowser): BrowserLiveState {
    const tabs: BrowserTab[] = [...session.tabs.values()].map(tab => ({
      id: tab.id,
      title: this.titles.get(tab.page) ?? '',
      url: tab.page.url(),
      active: tab.id === session.active,
      ...(tab.isolated ? { isolated: true } : { canSave: !session.peer && Boolean(savedUrl(tab.page.url())) }),
    }));
    const active = session.active ? session.tabs.get(session.active) : undefined;
    return {
      type: 'state',
      installed: this.installed(),
      running: Boolean(this.shared),
      tabs,
      viewport: active?.page.viewportSize() ?? DEFAULT_VIEWPORT,
      ...(session.pending ? { pending: session.pending } : {}),
    };
  }

  private async refreshTitles(session: SessionBrowser): Promise<void> {
    await Promise.all([...session.tabs.values()].map(async tab => {
      // A modal JS dialog blocks main-thread IPC such as `page.title()`; keep the last known title until dismissed.
      if (tab.pendingDialog) return;
      try { this.titles.set(tab.page, await tab.page.title()); } catch { /* closing */ }
    }));
  }

  /** Sends the state to the conversation's viewers, coalescing bursts (navigation fires several events). */
  changed(session: SessionBrowser): void {
    if (!session.viewers.size || this.broadcastTimers.has(session.id)) return;
    this.broadcastTimers.set(session.id, setTimeout(() => {
      this.broadcastTimers.delete(session.id);
      void this.refreshTitles(session).then(() => {
        const text = JSON.stringify(this.state(session));
        for (const viewer of session.viewers.keys()) viewer.send(text);
      });
    }, 50));
  }

  private publishLibrary(change?: BrowserVisit | BrowserIcons): void {
    if (change && !('type' in change) && !change.icon) void this.favicons.refresh(change.url);
    for (const session of this.sessions.values()) {
      for (const [socket, context] of session.viewers) {
        if (!context.canChat || session.peer || context.signal.aborted) continue;
        if (socket.bufferedAmount >= VIEWER_BUFFER_LIMIT) {
          // Reconnect for a fresh snapshot instead of dropping an edit or queuing an unbounded stream.
          socket.close(1013, 'Browser viewer is behind');
        } else socket.send(JSON.stringify(change && 'type' in change ? change : this.library.message(context, change)));
      }
    }
  }

  async addViewer(session: SessionBrowser, socket: PluginChannelSocket, context: PluginChannelContext): Promise<void> {
    session.viewers.set(socket, context);
    if (context.canChat && !session.peer) socket.send(JSON.stringify(this.library.message(context)));
    await this.refreshTitles(session);
    socket.send(JSON.stringify(this.state(session)));
    if (session.lastFrame) socket.send(session.lastFrame);
    await this.syncStream(session);
  }

  async removeViewer(session: SessionBrowser, socket: PluginChannelSocket): Promise<void> {
    session.viewers.delete(socket);
    await this.syncStream(session);
  }

  /** Frames of the active tab while someone watches; one screencast per conversation. */
  async syncStream(session: SessionBrowser): Promise<void> {
    const page = session.viewers.size && session.active ? session.tabs.get(session.active)?.page : undefined;
    if (session.stream?.page === page) return;
    const previous = session.stream;
    session.stream = undefined;
    if (previous) await previous.dispose().catch(() => undefined);
    if (!page || page.isClosed()) return;
    const viewport = page.viewportSize() ?? DEFAULT_VIEWPORT;
    try {
      const recording = await page.screencast.start({
        quality: 70, size: viewport,
        onFrame: ({ data }) => {
          if (session.stream?.page !== page) return;
          session.lastFrame = data;
          for (const viewer of session.viewers.keys()) if (viewer.bufferedAmount < VIEWER_BUFFER_LIMIT) viewer.send(data);
        },
      });
      const actions = async (on: boolean) => { await (on ? page.screencast.showActions({ cursor: 'pointer' }) : page.screencast.hideActions()).catch(() => undefined); };
      if (!session.quietUntil) await actions(true);
      session.stream = { page, actions, dispose: async () => { await page.screencast.hideActions().catch(() => undefined); await recording.dispose().catch(() => undefined); } };
    } catch (error) { this.host.logger?.warn(`screencast failed: ${String(error)}`); }
  }
}
