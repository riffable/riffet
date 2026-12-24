#!/usr/bin/env tsx
// Layer-1 Web UI health & geometry invariants against the real production bundle (`dist/public`).
//
// Runs an isolated in-process Riffet server (`createApp`) with a synthetic development plugin
// (`smoke.isolated`) and drives headless Chromium via `playwright-core`. Checks only universal,
// low-churn invariants (zero runtime/asset errors, non-empty rendered surfaces, zero horizontal
// overflow, theme token propagation, hit-testability, and sandboxed `/plugin-view` + `controlBundle`
// bootstrap) — never pixel diffs or Tailwind class assertions.
//
// Governance ceiling: keep this suite <= 15 checks and < 45 s total. Any new check must guard a
// real browser-only failure class that static `check:*` scripts and Node unit tests cannot catch.
//
//   pnpm check:web-ui                run against existing dist/public (auto-builds if missing)
//   pnpm check:web-ui --build        force a fresh `vite build` into dist/public first
//   pnpm check:web-ui --only foo     run only checks whose name includes `foo`
//   pnpm check:web-ui --update-a11y  lower scripts/web-ui-a11y-baseline.json (ratchet: never raises)

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import type { NativeWorkbenchEvent } from '../packages/contracts/src/index.js';
import { createApp } from '../apps/server/src/app.js';
import { JournalLaneWriter } from '../apps/server/src/journal/ingest.js';
import type { Store } from '../apps/server/src/store.js';

const require = createRequire(import.meta.url);
const axeScriptPath = require.resolve('axe-core/axe.min.js');

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = join(repoRoot, 'dist', 'public');
const a11yBaselinePath = join(repoRoot, 'scripts', 'web-ui-a11y-baseline.json');
const args = process.argv.slice(2);
const forceBuild = args.includes('--build');
const updateA11yBaseline = args.includes('--update-a11y');
const initA11yBaseline = args.includes('--init-a11y');
const onlyIndex = args.indexOf('--only');
const onlyFilter = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined;

const DESKTOP = { width: 1440, height: 900 } as const;
const MOBILE = { width: 390, height: 844 } as const;
const FINAL_TURN_SENTINEL = 'UI_SMOKE_FINAL_TURN_SENTINEL';

interface SurfaceErrors {
  pageErrors: string[];
  consoleErrors: string[];
  failedResponses: string[];
}

function resolveChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    (() => { try { return chromium.executablePath(); } catch { return undefined; } })(),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
}

function buildWebProduction(): void {
  const temp = mkdtempSync(join(tmpdir(), 'riffet-web-ui-build-'));
  try {
    const infoPath = join(temp, 'build-info.json');
    const info = execFileSync(process.execPath, [join(repoRoot, 'scripts/build-info.mjs'), '--stdout'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    writeFileSync(infoPath, info);
    execFileSync('pnpm', ['exec', 'vite', 'build', '--config', 'apps/web/vite.config.ts'], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, RIFFET_BUILD_INFO_FILE: infoPath },
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Self-contained synthetic isolated web plugin exercising the full production path:
 * `/api/plugins` -> `IsolatedView` -> `/plugin-view` -> `controlBundle` (`window.riffetUI`)
 * -> MessagePort handshake (`context.get`, `theme.get`, `theme` push) -> real UI primitives.
 */
function writeSyntheticIsolatedPlugin(pluginDir: string): void {
  mkdirSync(join(pluginDir, 'web'), { recursive: true });
  writeFileSync(join(pluginDir, 'riffet-plugin.json'), JSON.stringify({
    id: 'smoke.isolated',
    vendor: 'smoke',
    name: 'isolated',
    apiVersion: 1,
    version: '1.0.0',
    defaultEnabled: true,
    title: { 'zh-Hans': 'UI Smoke', en: 'UI Smoke' },
    description: { 'zh-Hans': 'Isolated frame UI health probe', en: 'Isolated frame UI health probe' },
    hostApi: { web: '^1' },
    activation: ['view'],
    entries: { web: 'web/index.js' },
    capabilities: [],
    contributes: {
      views: [{
        id: 'smoke.isolated/main',
        title: { 'zh-Hans': 'UI Smoke', en: 'UI Smoke' },
        locations: ['main'],
        clients: ['web'],
        instances: 'single',
        requires: ['ui.controls'],
      }],
    },
  }, null, 2));

  writeFileSync(join(pluginDir, 'web', 'index.js'), `(async () => {
  const ui = window.riffetUI;
  if (!ui) throw new Error('window.riffetUI was not defined before plugin entry ran');
  const port = await window.__riffetPort;
  let seq = 1;
  const pending = new Map();
  const applyTheme = (theme) => {
    if (!theme || typeof theme !== 'object') return;
    if (theme.scheme === 'dark' || theme.scheme === 'light') {
      document.documentElement.style.colorScheme = theme.scheme;
      document.documentElement.classList.toggle('dark', theme.scheme === 'dark');
    }
    if (theme.vars && typeof theme.vars === 'object') {
      for (const [name, value] of Object.entries(theme.vars)) {
        document.documentElement.style.setProperty(name, String(value));
      }
    }
  };
  port.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'theme') { applyTheme(msg.data); return; }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if ('error' in msg && msg.error) waiter.reject(new Error(msg.error?.message || 'bridge error'));
    else waiter.resolve(msg.result);
  };
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, ...(params === undefined ? {} : { params }) });
  });
  const [ctx, theme] = await Promise.all([call('context.get'), call('theme.get')]);
  applyTheme(theme);

  const { createElement: h, createRoot, TooltipProvider, Button, Badge, UnderlineTabs, ModelPicker } = ui;
  const root = createRoot(document.getElementById('root'));
  let activeTab = 'one';
  let selectedModel = 'demo-fast';
  const models = [
    { value: 'demo-fast', name: 'Demo Fast', costMultiplier: 1 },
    { value: 'demo-pro', name: 'Demo Pro', costMultiplier: 2 },
  ];
  const render = () => {
    root.render(
      h(TooltipProvider, null,
        h('main', { 'data-smoke-ready': '1', style: { padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px', minHeight: '240px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('h1', null, 'Isolated UI Smoke'),
            h(Badge, null, ctx.instanceId || 'ok'),
          ),
          h(UnderlineTabs, {
            ariaLabel: 'Smoke tabs',
            value: activeTab,
            onChange: (next) => { activeTab = next; render(); },
            options: [
              { value: 'one', label: 'Overview', panelId: 'smoke-panel' },
              { value: 'two', label: 'Details', panelId: 'smoke-panel' },
            ],
          }),
          h('div', { id: 'smoke-panel', style: { display: 'flex', alignItems: 'center', gap: '12px', maxWidth: '360px' } },
            h(ModelPicker, {
              label: 'Smoke Model',
              value: selectedModel,
              models,
              onChange: (next) => { selectedModel = next; render(); },
            }),
            h(Button, { size: 'sm', variant: 'primary', onClick: () => { activeTab = activeTab === 'one' ? 'two' : 'one'; render(); } }, 'Toggle'),
          ),
        ),
      ),
    );
  };
  render();
})();
`);
}

function isExpectedUnavailableBackend(url: string, status: number): boolean {
  return status === 503 && /\/api\/backends\/[^/]+\/(?:catalog|slash|usage)\b/.test(url);
}

function attachErrorCollectors(page: Page): SurfaceErrors {
  const errors: SurfaceErrors = { pageErrors: [], consoleErrors: [], failedResponses: [] };
  page.on('pageerror', (error) => {
    errors.pageErrors.push(error.message || String(error));
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // Chromium logs a generic console.error for the expected 503 from unconfigured external CLIs.
    if (/status of 503 \(Service Unavailable\)/.test(text)) return;
    errors.consoleErrors.push(text);
  });
  page.on('response', (response) => {
    const status = response.status();
    if (status >= 400 && !isExpectedUnavailableBackend(response.url(), status)) {
      errors.failedResponses.push(`${status} ${response.url()}`);
    }
  });
  return errors;
}

function assertNoErrors(label: string, errors: SurfaceErrors): void {
  const problems: string[] = [];
  if (errors.pageErrors.length) problems.push(`pageerror: ${errors.pageErrors.join(' | ')}`);
  if (errors.consoleErrors.length) problems.push(`console.error: ${errors.consoleErrors.join(' | ')}`);
  if (errors.failedResponses.length) problems.push(`HTTP >= 400: ${errors.failedResponses.join(' | ')}`);
  if (problems.length) throw new Error(`[${label}] runtime errors:\n  ${problems.join('\n  ')}`);
}

async function waitForAppSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const root = document.getElementById('root');
    return Boolean(root && root.children.length > 0 && root.getBoundingClientRect().height > 100 && (root.innerText || '').trim().length > 0);
  }, { timeout: 15_000 });
  // Wait two frames for layout/effects to settle after initial mount.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    const delta = doc.scrollWidth - window.innerWidth;
    if (delta <= 1) return null;
    const offenders: string[] = [];
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > window.innerWidth + 1) {
        const tag = el.tagName.toLowerCase();
        const cls = typeof el.className === 'string' ? el.className.split(/\s+/).slice(0, 3).join('.') : '';
        offenders.push(`${tag}${cls ? '.' + cls : ''} (right=${Math.round(rect.right)} > ${window.innerWidth})`);
        if (offenders.length >= 5) break;
      }
    }
    return { delta, scrollWidth: doc.scrollWidth, innerWidth: window.innerWidth, offenders };
  });
  if (overflow) {
    throw new Error(`[${label}] horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth} (+${overflow.delta}px); offenders: ${overflow.offenders.join(', ') || 'none'}`);
  }
}

async function readThemeTokens(target: Page | Frame): Promise<{ isDark: boolean; bg: string; fg: string }> {
  return await target.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      isDark: document.documentElement.classList.contains('dark'),
      bg: style.getPropertyValue('--bg').trim(),
      fg: style.getPropertyValue('--fg').trim(),
    };
  });
}

async function openFreshPage(browser: Browser, baseUrl: string, viewport: { width: number; height: number }, colorScheme: 'light' | 'dark' = 'light', options: { bypassCSP?: boolean; pinThemeMode?: boolean; reducedMotion?: 'reduce' | 'no-preference' } = {}) {
  const context = await browser.newContext({
    viewport,
    colorScheme,
    ...(options.bypassCSP ? { bypassCSP: true } : {}),
    ...(options.reducedMotion ? { reducedMotion: options.reducedMotion } : {}),
  });
  // Bypass first-run onboarding so checks exercise the real workbench surfaces instead of the welcome guide.
  await context.addInitScript((pinnedScheme: string | null) => {
    try {
      localStorage.setItem('riffet.onboarded.v1', '1');
      if (pinnedScheme) localStorage.setItem('riffet.theme', pinnedScheme);
    } catch { /* opaque frame */ }
  }, options.pinThemeMode ? colorScheme : null);
  // Prime the local `--no-auth` session cookie before first navigation so parallel boot fetches never race on 401.
  const auth = await context.request.get(`${baseUrl}/api/auth/status`);
  if (!auth.ok()) throw new Error(`Failed to prime local session cookie: ${auth.status()}`);
  const page = await context.newPage();
  const errors = attachErrorCollectors(page);
  return { context, page, errors };
}

async function assertSurfaceHealthy(
  browser: Browser,
  baseUrl: string,
  opts: {
    label: string;
    path: string;
    viewport: { width: number; height: number };
    checkThemeToggle?: boolean;
    checkFirstButtonClickable?: boolean;
    checkDialogWithinViewport?: boolean;
    expectText?: string;
  },
): Promise<void> {
  const { context, page, errors } = await openFreshPage(browser, baseUrl, opts.viewport, 'light');
  try {
    await page.goto(`${baseUrl}${opts.path}`, { waitUntil: 'domcontentloaded' });
    await waitForAppSettled(page);
    if (opts.expectText) {
      await page.getByText(opts.expectText).first().waitFor({ state: 'visible', timeout: 10_000 });
    }
    await assertNoHorizontalOverflow(page, opts.label);
    if (opts.checkDialogWithinViewport) {
      const dialog = page.getByRole('dialog').first();
      await dialog.waitFor({ state: 'visible', timeout: 5_000 });
      const bounds = await dialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, vw: window.innerWidth, vh: window.innerHeight };
      });
      if (bounds.left < -1 || bounds.top < -1 || bounds.right > bounds.vw + 1 || bounds.bottom > bounds.vh + 1) {
        throw new Error(`[${opts.label}] dialog escaped viewport: ${JSON.stringify(bounds)}`);
      }
      const dialogButton = dialog.locator('button:visible:not([disabled])').first();
      await dialogButton.waitFor({ state: 'visible', timeout: 5_000 });
      await dialogButton.click({ trial: true, timeout: 5_000 });
    } else if (opts.checkFirstButtonClickable) {
      const button = page.locator('button:visible:not([disabled])').first();
      await button.waitFor({ state: 'visible', timeout: 5_000 });
      await button.click({ trial: true, timeout: 5_000 });
    }
    if (opts.checkThemeToggle) {
      const light = await readThemeTokens(page);
      if (!light.bg || !light.fg) throw new Error(`[${opts.label}] missing light theme tokens: ${JSON.stringify(light)}`);
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.classList.contains('dark'), { timeout: 5_000 });
      const dark = await readThemeTokens(page);
      if (!dark.isDark || dark.bg === light.bg || dark.fg === light.fg) {
        throw new Error(`[${opts.label}] theme switch did not update tokens: light=${JSON.stringify(light)} dark=${JSON.stringify(dark)}`);
      }
      await assertNoHorizontalOverflow(page, `${opts.label}:dark`);
    }
    assertNoErrors(opts.label, errors);
  } finally {
    await context.close();
  }
}

async function checkIsolatedPluginSurface(browser: Browser, baseUrl: string): Promise<void> {
  const label = 'isolated-plugin:desktop';
  const { context, page, errors } = await openFreshPage(browser, baseUrl, DESKTOP, 'light');
  try {
    await page.goto(`${baseUrl}/view?id=${encodeURIComponent('smoke.isolated/main')}`, { waitUntil: 'domcontentloaded' });
    await waitForAppSettled(page);

    const iframeEl = page.locator('iframe[src^="/plugin-view"]');
    await iframeEl.waitFor({ state: 'visible', timeout: 10_000 });
    const box = await iframeEl.boundingBox();
    if (!box || box.height < 200 || box.width < 300) {
      throw new Error(`[${label}] plugin iframe collapsed: ${JSON.stringify(box)}`);
    }

    const frame = page.frames().find(candidate => candidate.url().includes('/plugin-view'));
    if (!frame) throw new Error(`[${label}] could not locate /plugin-view frame`);

    await frame.locator('[data-smoke-ready="1"]').waitFor({ state: 'visible', timeout: 10_000 });
    const rootHeight = await frame.evaluate(() => document.getElementById('root')?.getBoundingClientRect().height ?? 0);
    if (rootHeight < 100) throw new Error(`[${label}] iframe #root collapsed (height=${rootHeight})`);

    // Interactive sanity: open ModelPicker rendered from window.riffetUI and verify its popover stays inside the frame.
    const pickerTrigger = frame.getByRole('button', { name: /Smoke Model|Demo Fast/i }).first();
    await pickerTrigger.click({ timeout: 5_000 });
    const listbox = frame.getByRole('listbox');
    await listbox.waitFor({ state: 'visible', timeout: 5_000 });
    const popoverBounds = await listbox.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, vw: window.innerWidth, vh: window.innerHeight };
    });
    if (popoverBounds.left < -1 || popoverBounds.top < -1 || popoverBounds.right > popoverBounds.vw + 1 || popoverBounds.bottom > popoverBounds.vh + 1) {
      throw new Error(`[${label}] ModelPicker popover escaped iframe viewport: ${JSON.stringify(popoverBounds)}`);
    }

    // Verify theme push from host workbench into the sandboxed iframe.
    const lightFrame = await readThemeTokens(frame);
    if (!lightFrame.bg || !lightFrame.fg) {
      throw new Error(`[${label}] missing initial theme vars inside iframe: ${JSON.stringify(lightFrame)}`);
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await frame.waitForFunction(
      (prevBg) => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() !== prevBg,
      lightFrame.bg,
      { timeout: 5_000 },
    );
    const darkFrame = await readThemeTokens(frame);
    if (!darkFrame.isDark || darkFrame.bg === lightFrame.bg || darkFrame.fg === lightFrame.fg) {
      throw new Error(`[${label}] host dark theme did not propagate into iframe: light=${JSON.stringify(lightFrame)} dark=${JSON.stringify(darkFrame)}`);
    }

    await assertNoHorizontalOverflow(page, label);
    assertNoErrors(label, errors);
  } finally {
    await context.close();
  }
}

/** Seeds a deterministic multi-turn conversation with long unwrapped code and markdown tables to stress layout invariants. */
function seedConversation(store: Store, projectDir: string): string {
  mkdirSync(projectDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: projectDir, stdio: 'ignore' });
  const project = store.createProject(projectDir, 'UI Smoke Project');
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', title: 'UI Smoke Session' });
  const writer = JournalLaneWriter.open(store.journal, session.id);
  let tick = 0;
  const stamp = () => new Date(Date.UTC(2026, 11, 20) + (++tick) * 5_000).toISOString();
  const longLine = `const veryLongUnwrappedIdentifierForOverflowGuard = "${'x'.repeat(160)}";`;
  const makeEvent = (nativeId: string, type: 'user_message_chunk' | 'agent_message_chunk', text: string, turnId: string): NativeWorkbenchEvent => ({
    sequence: 0,
    sessionId: session.id,
    type,
    data: { content: { type: 'text', text } },
    createdAt: stamp(),
    nativeId,
    nativeTurnId: turnId,
  });

  for (let index = 1; index <= 6; index += 1) {
    const turnId = `t${index}`;
    const body = index === 6
      ? [
        '### Final verification turn',
        '| Metric | Desktop | Mobile |',
        '| --- | ---: | ---: |',
        '| Overflow | 0px | 0px |',
        `\`\`\`ts\n${longLine}\n\`\`\``,
        FINAL_TURN_SENTINEL,
      ].join('\n\n')
      : [
        `Turn ${index} summary with prose to ensure the transcript overflows vertically and exercises bottom-scroll alignment.`,
        `\`\`\`ts\n${longLine}\n\`\`\``,
      ].join('\n\n');
    writer.turnStarted(turnId, stamp());
    writer.commit({
      events: [
        makeEvent(`u${index}`, 'user_message_chunk', `Question ${index}: verify transcript scrolling, wrapping and composer dock spacing.`, turnId),
        makeEvent(`a${index}`, 'agent_message_chunk', body, turnId),
      ],
      cursor: String(index),
    });
    writer.turnEnded(turnId, 'completed', stamp());
  }
  return session.id;
}

async function checkSessionSurface(
  browser: Browser,
  baseUrl: string,
  sessionId: string,
  viewport: { width: number; height: number },
  label: string,
): Promise<void> {
  const { context, page, errors } = await openFreshPage(browser, baseUrl, viewport, 'light');
  try {
    await page.goto(`${baseUrl}/c/${encodeURIComponent(sessionId)}`, { waitUntil: 'domcontentloaded' });
    await waitForAppSettled(page);

    const rows = page.locator('[data-transcript-rows]').first();
    await rows.waitFor({ state: 'visible', timeout: 10_000 });
    const sentinel = page.getByText(FINAL_TURN_SENTINEL).first();
    await sentinel.waitFor({ state: 'visible', timeout: 10_000 });

    // Scroll the transcript's scrollable container to the very bottom, then verify the composer dock does not cover the last message.
    const geometry = await page.evaluate((sentinelText) => {
      const rowsEl = document.querySelector('[data-transcript-rows]');
      if (!rowsEl) return { error: 'missing [data-transcript-rows]' };
      let scroller: HTMLElement | null = rowsEl.parentElement;
      while (scroller && scroller !== document.body) {
        const overflowY = getComputedStyle(scroller).overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 2) break;
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.body) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      const textarea = document.querySelector('textarea');
      if (!textarea) return { error: 'missing composer textarea' };
      // Walk up to the composer card/dock boundary inside the persistent bottom dock.
      let dockEl: HTMLElement = textarea;
      let cursor: HTMLElement | null = textarea.parentElement;
      while (cursor && cursor !== document.body) {
        const rect = cursor.getBoundingClientRect();
        if (rect.height > 40 && rect.height < window.innerHeight * 0.6 && rect.bottom >= window.innerHeight - 40) {
          dockEl = cursor;
        }
        if (cursor.contains(rowsEl)) break;
        cursor = cursor.parentElement;
      }
      const walker = document.createTreeWalker(rowsEl, NodeFilter.SHOW_TEXT);
      let sentinelEl: HTMLElement | null = null;
      let node = walker.nextNode();
      while (node) {
        if (node.textContent?.includes(sentinelText) && node.parentElement) {
          sentinelEl = node.parentElement;
          break;
        }
        node = walker.nextNode();
      }
      if (!sentinelEl) return { error: 'missing final turn sentinel element' };
      const sentinelRect = sentinelEl.getBoundingClientRect();
      const dockRect = dockEl.getBoundingClientRect();
      return {
        sentinelTop: Math.round(sentinelRect.top),
        sentinelBottom: Math.round(sentinelRect.bottom),
        dockTop: Math.round(dockRect.top),
        vh: window.innerHeight,
      };
    }, FINAL_TURN_SENTINEL);

    if ('error' in geometry) throw new Error(`[${label}] ${geometry.error}`);
    if (geometry.sentinelTop < 0 || geometry.sentinelBottom > geometry.dockTop + 2) {
      throw new Error(`[${label}] composer dock occluded final message after bottom scroll: ${JSON.stringify(geometry)}`);
    }

    const composer = page.locator('textarea:visible').first();
    await composer.click({ trial: true, timeout: 5_000 });
    await assertNoHorizontalOverflow(page, label);
    assertNoErrors(label, errors);
  } finally {
    await context.close();
  }
}

async function checkDesignOverlaysInteraction(browser: Browser, baseUrl: string): Promise<void> {
  const label = 'design:overlays-interaction';
  const { context, page, errors } = await openFreshPage(browser, baseUrl, DESKTOP, 'light');
  try {
    await page.goto(`${baseUrl}/design/components/overlays`, { waitUntil: 'domcontentloaded' });
    await waitForAppSettled(page);

    const assertWithinViewport = async (locator: ReturnType<Page['locator']>, name: string) => {
      const bounds = await locator.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, vw: window.innerWidth, vh: window.innerHeight };
      });
      if (bounds.left < -1 || bounds.top < -1 || bounds.right > bounds.vw + 1 || bounds.bottom > bounds.vh + 1) {
        throw new Error(`[${label}] ${name} escaped viewport: ${JSON.stringify(bounds)}`);
      }
    };

    // 1. Live DropdownMenu specimen: open -> inside viewport -> Escape closes cleanly.
    const menuTrigger = page.locator('main button[aria-haspopup="menu"]:visible').first();
    await menuTrigger.waitFor({ state: 'visible', timeout: 5_000 });
    await menuTrigger.click();
    const menu = page.locator('[role="menu"]').first();
    await menu.waitFor({ state: 'visible', timeout: 5_000 });
    await assertWithinViewport(menu, 'DropdownMenu');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 5_000 });

    // 2. Live Popover specimen: open -> inside viewport -> Escape closes cleanly.
    const popoverTrigger = page.locator('main button[aria-haspopup="dialog"]:visible').first();
    await popoverTrigger.waitFor({ state: 'visible', timeout: 5_000 });
    await popoverTrigger.click();
    const popover = page.locator('[data-radix-popper-content-wrapper]').first();
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    await assertWithinViewport(popover, 'Popover');
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden', timeout: 5_000 });

    await assertNoHorizontalOverflow(page, label);
    assertNoErrors(label, errors);
  } finally {
    await context.close();
  }
}

interface AxeRunViolation {
  id: string;
  impact?: string;
  help: string;
  nodes: Array<{ target: string[] }>;
}

const AXE_CHAPTERS = ['actions', 'inputs', 'navigation', 'display', 'feedback', 'overlays'] as const;

async function checkDesignAxeA11y(browser: Browser, baseUrl: string): Promise<void> {
  const label = 'design:axe-a11y';
  const baseline: Record<string, number> = existsSync(a11yBaselinePath)
    ? JSON.parse(readFileSync(a11yBaselinePath, 'utf8')) as Record<string, number>
    : {};
  const measured: Record<string, number> = {};
  const details = new Map<string, { impact: string; help: string; sample: string }>();

  for (const scheme of ['light', 'dark'] as const) {
    // Only the axe-core audit context bypasses CSP so axe.min.js can run; all other checks enforce production CSP.
    // Pin theme mode & freeze motion/fonts so contrast sampling is 100% deterministic across runs.
    const { context, page, errors } = await openFreshPage(browser, baseUrl, DESKTOP, scheme, {
      bypassCSP: true,
      pinThemeMode: true,
      reducedMotion: 'reduce',
    });
    try {
      for (const chapter of AXE_CHAPTERS) {
        await page.goto(`${baseUrl}/design/components/${chapter}`, { waitUntil: 'domcontentloaded' });
        await waitForAppSettled(page);
        // Wait for the lazy DesignPage chapter chunk to finish rendering past Suspense fallback.
        await page.locator('main h1').first().waitFor({ state: 'visible', timeout: 10_000 });
        if (scheme === 'dark') {
          await page.waitForFunction(() => document.documentElement.classList.contains('dark'), { timeout: 5_000 });
        }
        await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        });
        await page.addScriptTag({ path: axeScriptPath });
        const violations = await page.evaluate(async () => {
          const axe = (window as unknown as { axe: { run: (ctx: Element, opts: unknown) => Promise<{ violations: AxeRunViolation[] }> } }).axe;
          const root = document.querySelector('main') ?? document.body;
          const result = await axe.run(root, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          });
          return result.violations.map(v => ({
            id: v.id,
            impact: v.impact ?? 'unknown',
            help: v.help,
            nodes: v.nodes.map(n => ({ target: n.target })),
          }));
        });
        for (const v of violations) {
          const key = `${chapter}:${scheme}:${v.id}`;
          measured[key] = v.nodes.length;
          details.set(key, {
            impact: v.impact ?? 'unknown',
            help: v.help,
            sample: v.nodes[0]?.target.join(' ') ?? '',
          });
        }
      }
      assertNoErrors(`${label}:${scheme}`, errors);
    } finally {
      await context.close();
    }
  }

  if (initA11yBaseline) {
    const sorted = Object.fromEntries(Object.entries(measured).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(a11yBaselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`       wrote initial a11y baseline (${Object.keys(sorted).length} entries) to scripts/web-ui-a11y-baseline.json`);
    return;
  }

  const regressions: string[] = [];
  let lowerable = 0;
  for (const [key, count] of Object.entries(measured)) {
    const allowed = baseline[key] ?? 0;
    if (count > allowed) {
      const info = details.get(key);
      regressions.push(`${key}: ${count} > baseline ${allowed} [${info?.impact}] ${info?.help} (${info?.sample})`);
    }
  }
  const nextBaseline: Record<string, number> = {};
  for (const [key, allowed] of Object.entries(baseline)) {
    const actual = measured[key] ?? 0;
    if (actual < allowed) lowerable += 1;
    const kept = Math.min(actual, allowed);
    if (kept > 0) nextBaseline[key] = kept;
  }

  if (updateA11yBaseline && regressions.length === 0) {
    const sorted = Object.fromEntries(Object.entries(nextBaseline).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(a11yBaselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`       updated a11y baseline (${Object.keys(sorted).length} entries, lowered ${lowerable})`);
    return;
  }

  if (regressions.length > 0) {
    throw new Error(`[${label}] axe-core WCAG regressions:\n  - ${regressions.join('\n  - ')}`);
  }
  if (lowerable > 0) {
    console.log(`       note: ${lowerable} a11y baseline entries are now lower; run \`pnpm check:web-ui --update-a11y\` to lock them in`);
  }
}

async function main(): Promise<void> {
  if (forceBuild || !existsSync(join(webRoot, 'index.html'))) {
    console.log('Building production web bundle into dist/public...');
    buildWebProduction();
  }

  const executablePath = resolveChromiumExecutable();
  if (!executablePath) {
    throw new Error('No Chromium executable found (install playwright chromium or set CHROME_PATH)');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'riffet-web-ui-'));
  const stateDir = join(workDir, 'state');
  const pluginDir = join(workDir, 'smoke-plugin');
  const projectDir = join(workDir, 'smoke-project');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeSyntheticIsolatedPlugin(pluginDir);
  writeFileSync(join(stateDir, 'plugins.json'), JSON.stringify({
    version: 1,
    development: { 'smoke.isolated': pluginDir },
    items: {},
    sources: [],
    recovery: false,
  }, null, 2));

  let app: Awaited<ReturnType<typeof createApp>>['app'] | undefined;
  let browser: Browser | undefined;
  const startedAt = Date.now();
  try {
    const created = await createApp({
      stateDir,
      webRoot,
      auth: false,
      host: '127.0.0.1',
      port: 0,
      logger: false,
      sweepHostMux: false,
      plugins: [],
      cliPath: '/nonexistent/agent-cli',
    });
    app = created.app;
    const seededSessionId = seedConversation(created.store, projectDir);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const baseUrl = address.replace(/\/$/, '');

    // Ensure the synthetic development plugin finished loading before Chromium opens `/plugins` or `/view`.
    const authRes = await app.inject({ url: '/api/auth/status', remoteAddress: '127.0.0.1' });
    const cookieHeader = authRes.headers['set-cookie'];
    const cookie = Array.isArray(cookieHeader) ? cookieHeader[0]! : String(cookieHeader ?? '');
    const pluginsRes = await app.inject({ url: '/api/integrations', remoteAddress: '127.0.0.1', headers: { cookie } });
    if (pluginsRes.statusCode !== 200 || !pluginsRes.body.includes('smoke.isolated')) {
      throw new Error(`Synthetic plugin smoke.isolated did not register on /api/integrations (${pluginsRes.statusCode}): ${pluginsRes.body.slice(0, 300)}`);
    }

    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    const checks: Array<{ name: string; run: () => Promise<void> }> = [
      {
        name: 'workbench:desktop',
        run: () => assertSurfaceHealthy(browser!, baseUrl, {
          label: 'workbench:desktop', path: '/', viewport: DESKTOP, checkThemeToggle: true, checkFirstButtonClickable: true,
        }),
      },
      {
        name: 'workbench:mobile',
        run: () => assertSurfaceHealthy(browser!, baseUrl, {
          label: 'workbench:mobile', path: '/', viewport: MOBILE, checkFirstButtonClickable: true,
        }),
      },
      {
        name: 'session:desktop',
        run: () => checkSessionSurface(browser!, baseUrl, seededSessionId, DESKTOP, 'session:desktop'),
      },
      {
        name: 'session:mobile',
        run: () => checkSessionSurface(browser!, baseUrl, seededSessionId, MOBILE, 'session:mobile'),
      },
      {
        name: 'settings:desktop',
        run: () => assertSurfaceHealthy(browser!, baseUrl, {
          label: 'settings:desktop', path: '/settings', viewport: DESKTOP, checkDialogWithinViewport: true,
        }),
      },
      {
        name: 'settings:mobile',
        run: () => assertSurfaceHealthy(browser!, baseUrl, {
          label: 'settings:mobile', path: '/settings', viewport: MOBILE,
        }),
      },
      {
        name: 'plugins:desktop',
        run: () => assertSurfaceHealthy(browser!, baseUrl, {
          label: 'plugins:desktop', path: '/plugins', viewport: DESKTOP, expectText: 'UI Smoke',
        }),
      },
      {
        name: 'design:specimens',
        run: async () => {
          await assertSurfaceHealthy(browser!, baseUrl, {
            label: 'design:actions:desktop', path: '/design/components/actions', viewport: DESKTOP, checkThemeToggle: true,
          });
          await assertSurfaceHealthy(browser!, baseUrl, {
            label: 'design:inputs:desktop', path: '/design/components/inputs', viewport: DESKTOP,
          });
          await assertSurfaceHealthy(browser!, baseUrl, {
            label: 'design:overlays:desktop', path: '/design/components/overlays', viewport: DESKTOP,
          });
          await assertSurfaceHealthy(browser!, baseUrl, {
            label: 'design:inputs:mobile', path: '/design/components/inputs', viewport: MOBILE,
          });
        },
      },
      {
        name: 'design:overlays-interaction',
        run: () => checkDesignOverlaysInteraction(browser!, baseUrl),
      },
      {
        name: 'design:axe-a11y',
        run: () => checkDesignAxeA11y(browser!, baseUrl),
      },
      {
        name: 'isolated-plugin:desktop',
        run: () => checkIsolatedPluginSurface(browser!, baseUrl),
      },
    ];

    const selected = onlyFilter ? checks.filter(check => check.name.includes(onlyFilter)) : checks;
    if (!selected.length) throw new Error(`No checks matched --only ${onlyFilter}`);

    let failed = 0;
    for (const check of selected) {
      const t0 = Date.now();
      try {
        await check.run();
        console.log(`  ok   ${check.name.padEnd(26)} ${Date.now() - t0}ms`);
      } catch (error) {
        failed += 1;
        console.error(`  FAIL ${check.name.padEnd(26)} ${Date.now() - t0}ms`);
        console.error(`       ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`web-ui: ${selected.length - failed}/${selected.length} passed in ${elapsed}s`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
