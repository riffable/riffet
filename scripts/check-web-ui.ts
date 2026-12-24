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
//   pnpm check:web-ui              run against existing dist/public (auto-builds if missing)
//   pnpm check:web-ui --build      force a fresh `vite build` into dist/public first
//   pnpm check:web-ui --only foo   run only checks whose name includes `foo`

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { createApp } from '../apps/server/src/app.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = join(repoRoot, 'dist', 'public');
const args = process.argv.slice(2);
const forceBuild = args.includes('--build');
const onlyIndex = args.indexOf('--only');
const onlyFilter = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined;

const DESKTOP = { width: 1440, height: 900 } as const;
const MOBILE = { width: 390, height: 844 } as const;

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

async function openFreshPage(browser: Browser, baseUrl: string, viewport: { width: number; height: number }, colorScheme: 'light' | 'dark' = 'light') {
  const context = await browser.newContext({ viewport, colorScheme });
  // Bypass first-run onboarding so checks exercise the real workbench surfaces instead of the welcome guide.
  await context.addInitScript(() => {
    try { localStorage.setItem('riffet.onboarded.v1', '1'); } catch { /* opaque frame */ }
  });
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
