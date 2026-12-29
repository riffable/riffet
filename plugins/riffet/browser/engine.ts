// Chromium through playwright-core (docs/BROWSER.md §3): which browser, where it is installed, and a single global
// persistent context (like a dedicated Chrome profile) plus optional ephemeral isolated contexts. Playwright is loaded
// on first use, so turning the plugin on costs nothing until a browser is needed.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { BrowserContext } from 'playwright-core';

type Playwright = typeof import('playwright-core');

const require = createRequire(import.meta.url);

/** The `browser` setting: empty or `bundled` for the Chromium this plugin downloads, `chrome` / `msedge` for an installed channel, `chromium` for system Chromium, or `custom` for `executablePath`. */
export type BrowserChoice =
  | { kind: 'bundled' }
  | { kind: 'channel'; channel: 'chrome' | 'msedge' }
  | { kind: 'system'; browser: 'chromium' }
  | { kind: 'path'; path: string };

export type BundledVariant = 'chromium' | 'headless-shell';

export function browserChoice(settings: Readonly<Record<string, string>>): BrowserChoice {
  const value = (settings.browser ?? '').trim();
  if (value === 'chrome' || value === 'msedge') return { kind: 'channel', channel: value };
  if (value === 'chromium') return { kind: 'system', browser: 'chromium' };
  if (value === 'custom') return { kind: 'path', path: (settings.executablePath ?? '').trim() };
  return { kind: 'bundled' };
}

export function describeChoice(choice: BrowserChoice): string {
  if (choice.kind === 'bundled') return 'Chromium (downloaded by Riffet)';
  if (choice.kind === 'channel') return choice.channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge';
  if (choice.kind === 'system') return 'Chromium';
  return choice.path || 'A browser at a path';
}

function playwrightCoreDir(): string {
  return dirname(require.resolve('playwright-core/package.json'));
}

function browserRevision(name: 'chromium' | 'chromium-headless-shell'): string | undefined {
  try {
    const browsers = JSON.parse(readFileSync(join(playwrightCoreDir(), 'browsers.json'), 'utf8')) as { browsers: Array<{ name: string; revision: string }> };
    return browsers.browsers.find(item => item.name === name)?.revision;
  } catch { return undefined; }
}

/** The full Chromium revision this playwright-core drives. */
export function chromiumRevision(): string | undefined {
  return browserRevision('chromium');
}

/** The headless shell revision this playwright-core drives (legacy bundled installs). */
export function headlessRevision(): string | undefined {
  return browserRevision('chromium-headless-shell');
}

/** Default install locations of the channels; Playwright knows them too, this only answers "is it there". */
const CHANNEL_PATHS: Record<string, Partial<Record<NodeJS.Platform, string[]>>> = {
  chrome: {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['/opt/google/chrome/chrome'],
    win32: [`${process.env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`],
  },
  msedge: {
    darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    linux: ['/opt/microsoft/msedge/msedge'],
    win32: [`${process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`],
  },
};

/** Default install locations of system Chromium, launched via `executablePath` because Playwright has no system-chromium channel. */
const SYSTEM_CHROMIUM_PATHS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
  linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/local/bin/chromium', '/snap/bin/chromium'],
};

export function systemChromiumPath(platform: NodeJS.Platform = process.platform, exists: (path: string) => boolean = existsSync): string | undefined {
  return (SYSTEM_CHROMIUM_PATHS[platform] ?? []).find(path => exists(path));
}

export class Engine {
  private playwright?: Promise<Playwright>;
  private readonly userAgents = new Map<string, string>();
  private cacheLoaded = false;

  constructor(readonly browsersDir: string, readonly userAgentCachePath?: string) {}

  /** Which bundled Chromium variant is installed: prefers full `chromium` (--headless=new), falls back to legacy `chromium-headless-shell`. */
  bundledVariant(): BundledVariant | undefined {
    let entries: string[];
    try { entries = readdirSync(this.browsersDir); } catch { return undefined; }
    const fullRev = chromiumRevision();
    if (fullRev && entries.some(name => name === `chromium-${fullRev}` && existsSync(join(this.browsersDir, name, 'INSTALLATION_COMPLETE')))) {
      return 'chromium';
    }
    const shellRev = headlessRevision();
    if (shellRev && entries.some(name => name === `chromium_headless_shell-${shellRev}` && existsSync(join(this.browsersDir, name, 'INSTALLATION_COMPLETE')))) {
      return 'headless-shell';
    }
    return undefined;
  }

  /** Whether the chosen browser is on this machine. */
  installed(choice: BrowserChoice): boolean {
    if (choice.kind === 'path') return Boolean(choice.path) && existsSync(choice.path);
    if (choice.kind === 'channel') return (CHANNEL_PATHS[choice.channel]?.[process.platform] ?? []).some(path => existsSync(path));
    if (choice.kind === 'system') return Boolean(systemChromiumPath());
    return this.bundledVariant() !== undefined;
  }

  /** `node <playwright-core>/cli.js install chromium`, into this plugin's own directory (full Chromium with `--headless=new`). */
  installCommand(): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
    return { file: process.execPath, args: [join(playwrightCoreDir(), 'cli.js'), 'install', 'chromium'], env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: this.browsersDir } };
  }

  /**
   * Playwright reads `PLAYWRIGHT_BROWSERS_PATH` once, when its registry first initialises. It is set for that moment only
   * and removed again, so the agents and terminals the server starts later do not inherit Riffet's browser directory.
   */
  private load(): Promise<Playwright> {
    this.playwright ??= (async () => {
      const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
      process.env.PLAYWRIGHT_BROWSERS_PATH = this.browsersDir;
      try {
        const module = await import('playwright-core');
        try { module.chromium.executablePath(); } catch { /* only to initialise the registry */ }
        return module;
      } finally {
        if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH; else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
      }
    })();
    return this.playwright;
  }

  private loadUserAgentCache(): void {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    if (!this.userAgentCachePath) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.userAgentCachePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value.length > 0 && value.length < 512) this.userAgents.set(key, value);
      }
    } catch { /* cache missing or unreadable */ }
  }

  private saveUserAgentCache(): void {
    if (!this.userAgentCachePath) return;
    try {
      mkdirSync(dirname(this.userAgentCachePath), { recursive: true, mode: 0o700 });
      writeFileSync(this.userAgentCachePath, JSON.stringify(Object.fromEntries(this.userAgents)), { mode: 0o600 });
    } catch { /* best-effort cache */ }
  }

  /**
   * A persistent, headless context on `profileDir`. CDP runs over a pipe (Playwright's default): no debugging port is opened.
   *
   * Sign-in pages (Google's among them) refuse a browser that announces automation, so it does not: no
   * `--enable-automation`, `navigator.webdriver` stays false, and the user agent is the one a windowed Chrome of the same
   * version sends. The discovered user agent is cached on disk so subsequent server restarts launch only once.
   */
  async launch(choice: BrowserChoice, profileDir: string, parallelIp: boolean): Promise<BrowserContext> {
    this.loadUserAgentCache();
    const { chromium } = await this.load();
    const variant = choice.kind === 'bundled' ? this.bundledVariant() : undefined;
    const executablePath = choice.kind === 'path' ? choice.path : choice.kind === 'system' ? systemChromiumPath() : undefined;
    if (choice.kind === 'system' && !executablePath) throw new Error('Chromium was not found on this machine');
    const channel = choice.kind === 'channel'
      ? choice.channel
      : choice.kind === 'bundled' && variant === 'chromium'
        ? 'chromium'
        : undefined;
    const key = choice.kind === 'bundled'
      ? `bundled:${variant ?? 'headless-shell'}`
      : choice.kind === 'channel'
        ? choice.channel
        : choice.kind === 'system'
          ? `system:${choice.browser}`
          : choice.path;
    const args = ['--disable-blink-features=AutomationControlled'];
    if (parallelIp) {
      // Chromium uses the last --enable-features. Keep Playwright's enabledFeatures() when adding ours.
      const features = ['SkipListAccountsWithoutGaiaCookies', 'HappyEyeballsV3:connection_attempt_delay/0ms'];
      if (!process.env.PLAYWRIGHT_LEGACY_SCREENSHOT) features.push('CDPScreenshotNewSurface');
      args.push(`--enable-features=${features.join(',')}`);
    }
    const open = (userAgent?: string) => chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ignoreDefaultArgs: ['--enable-automation'],
      args: userAgent ? [...args, `--user-agent=${userAgent}`] : args,
      ...(channel ? { channel } : executablePath ? { executablePath } : {}),
    });
    const known = this.userAgents.get(key);
    const context = await open(known);
    let userAgent: string | undefined;
    if (known) {
      // The browser may have updated itself since: the major version follows it.
      const major = context.browser()?.version().split('.')[0];
      if (!major || known.includes(`Chrome/${major}.`)) return context;
      userAgent = known.replace(/Chrome\/\d+/, `Chrome/${major}`);
    } else {
      const own = await context.pages()[0]?.evaluate(() => navigator.userAgent).catch(() => undefined);
      if (!own || !own.includes('HeadlessChrome/')) {
        if (own) {
          this.userAgents.set(key, own);
          this.saveUserAgentCache();
        }
        return context;
      }
      userAgent = own.replace('HeadlessChrome/', 'Chrome/');
    }
    this.userAgents.set(key, userAgent);
    this.saveUserAgentCache();
    await context.close().catch(() => undefined);
    return open(userAgent);
  }
}
