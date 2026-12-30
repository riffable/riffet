// Shared isolated production harness for `scripts/check-web-ui.ts` and `scripts/snap-web-ui.ts`.
//
// Starts an in-process Riffet server (`createApp`) backed by a disposable state directory, mounts a
// self-contained synthetic isolated plugin (`smoke.isolated`), seeds one multi-turn conversation
// with unwrapped code blocks and tables, and launches headless Chromium via `playwright-core`.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { NativeWorkbenchEvent } from '../packages/contracts/src/index.js';
import { createApp } from '../apps/server/src/app.js';
import { JournalLaneWriter } from '../apps/server/src/journal/ingest.js';
import type { Store } from '../apps/server/src/store.js';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const webRoot = join(repoRoot, 'dist', 'public');
export const DESKTOP = { width: 1440, height: 900 } as const;
export const MOBILE = { width: 390, height: 844 } as const;
export const FINAL_TURN_SENTINEL = 'UI_SMOKE_FINAL_TURN_SENTINEL';

export interface SurfaceErrors {
  pageErrors: string[];
  consoleErrors: string[];
  failedResponses: string[];
}

export interface WebUiHarness {
  baseUrl: string;
  browser: Browser;
  seededSessionId: string;
  failedSessionId: string;
  close(): Promise<void>;
}

export function resolveChromiumExecutable(): string | undefined {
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

export function buildWebProduction(): void {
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
 * `/api/integrations` -> `IsolatedView` -> `/plugin-view` -> `controlBundle` (`window.riffetUI`)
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

/** Seeds an overflowing conversation whose final turn failed with a retryable API error, matching the model-switch height-stability scenario. */
function seedFailedTurnConversation(store: Store, projectId: string): string {
  const session = store.createSession({ projectId, kind: 'native', backendId: 'claude', title: 'UI Smoke Failed Turn Session', model: 'sonnet' });
  const writer = JournalLaneWriter.open(store.journal, session.id);
  let tick = 0;
  const stamp = () => new Date(Date.UTC(2026, 11, 21) + (++tick) * 5_000).toISOString();
  const makeEvent = (nativeId: string, type: 'user_message_chunk' | 'agent_message_chunk', text: string, turnId: string): NativeWorkbenchEvent => ({
    sequence: 0,
    sessionId: session.id,
    type,
    data: { content: { type: 'text', text } },
    createdAt: stamp(),
    nativeId,
    nativeTurnId: turnId,
  });

  for (let index = 1; index <= 5; index += 1) {
    const turnId = `ft${index}`;
    writer.turnStarted(turnId, stamp());
    writer.commit({
      events: [
        makeEvent(`fu${index}`, 'user_message_chunk', `Prior question ${index}: fill transcript height so the bottom error row pins against the composer.`, turnId),
        makeEvent(`fa${index}`, 'agent_message_chunk', `Prior reply ${index}: `.repeat(12), turnId),
      ],
      cursor: `f${index}`,
    });
    writer.turnEnded(turnId, 'completed', stamp());
  }

  const failedTurnId = 'ft-failed';
  const run = store.acceptNativeRun(
    session.id,
    'smoke-failed-cmd',
    { text: 'Trigger rate-limited reply for model switch stability check', attachmentIds: [], context: [] },
    { model: 'sonnet', mode: 'default' },
  );
  const nowMs = Date.now();
  store.applyRunEvent(run.id, { type: 'taken' }, { delivery: 'preparing', stage: 'runtime' });
  store.applyRunEvent(run.id, { type: 'fenced', at: nowMs }, { delivery: 'dispatching', stage: 'writing' });
  store.applyRunEvent(run.id, { type: 'submitted', at: nowMs }, { delivery: 'input_sent', stage: 'input_sent' });
  store.applyRunEvent(run.id, {
    type: 'receipt',
    via: 'echo',
    at: nowMs,
    nativeMessageId: 'fu-failed',
    turn: { nativeSessionId: 'smoke-native-failed', turnId: failedTurnId },
  }, { delivery: 'observed', stage: 'executing', nativeMessageId: 'fu-failed', nativeSessionId: 'smoke-native-failed', nativeTurnId: failedTurnId }, { state: 'running' });
  store.applyRunEvent(run.id, {
    type: 'ended',
    outcome: 'failed',
    at: nowMs,
    error: 'Upstream provider error',
  }, { delivery: 'failed', stage: 'provider_failed' }, { state: 'failed', error: 'Upstream provider error' });

  writer.turnStarted(failedTurnId, stamp());
  writer.commit({
    events: [
      {
        sequence: 0,
        sessionId: session.id,
        runId: run.id,
        type: 'user_message_chunk',
        data: { content: { type: 'text', text: 'Trigger rate-limited reply for model switch stability check' } },
        createdAt: stamp(),
        nativeId: 'fu-failed',
        nativeTurnId: failedTurnId,
      },
      {
        sequence: 0,
        sessionId: session.id,
        runId: run.id,
        type: 'run_failed',
        data: { error: 'Upstream provider error' },
        createdAt: stamp(),
        nativeId: 'ferr-failed',
        nativeTurnId: failedTurnId,
      },
    ],
    cursor: 'f-failed',
  });
  writer.turnEnded(failedTurnId, 'failed', stamp());
  return session.id;
}

/** Seeds a deterministic multi-turn conversation with long unwrapped code and markdown tables to stress layout invariants. */
function seedConversation(store: Store, projectDir: string): { seededSessionId: string; failedSessionId: string } {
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
        [
          '| Metric | Desktop | Mobile |',
          '| --- | ---: | ---: |',
          '| Overflow | 0px | 0px |',
        ].join('\n'),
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
  const failedSessionId = seedFailedTurnConversation(store, project.id);
  return { seededSessionId: session.id, failedSessionId };
}

function isExpectedUnavailableBackend(url: string, status: number): boolean {
  if (status === 503 && /\/api\/backends\/[^/]+\/(?:catalog|slash|usage)\b/.test(url)) return true;
  // The smoke harness has no Claude CLI; live launch probes are an external dependency, not a UI failure.
  return status === 502 && /\/api\/backends\/[^/]+\/loaded-extensions\b/.test(url);
}

export function attachErrorCollectors(page: Page): SurfaceErrors {
  const errors: SurfaceErrors = { pageErrors: [], consoleErrors: [], failedResponses: [] };
  page.on('pageerror', (error) => {
    errors.pageErrors.push(error.message || String(error));
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // Chromium logs a generic console.error for expected failures from unconfigured external CLIs.
    if (/status of 503 \(Service Unavailable\)/.test(text)) return;
    if (/status of 502 \(Bad Gateway\)/.test(text)) return;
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

export function assertNoErrors(label: string, errors: SurfaceErrors): void {
  const problems: string[] = [];
  if (errors.pageErrors.length) problems.push(`pageerror: ${errors.pageErrors.join(' | ')}`);
  if (errors.consoleErrors.length) problems.push(`console.error: ${errors.consoleErrors.join(' | ')}`);
  if (errors.failedResponses.length) problems.push(`HTTP >= 400: ${errors.failedResponses.join(' | ')}`);
  if (problems.length) throw new Error(`[${label}] runtime errors:\n  ${problems.join('\n  ')}`);
}

export async function waitForAppSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const root = document.getElementById('root');
    return Boolean(root && root.children.length > 0 && root.getBoundingClientRect().height > 100 && (root.innerText || '').trim().length > 0);
  }, { timeout: 15_000 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

export async function openFreshPage(
  browser: Browser,
  baseUrl: string,
  viewport: { width: number; height: number },
  colorScheme: 'light' | 'dark' = 'light',
  options: { bypassCSP?: boolean; pinThemeMode?: boolean; reducedMotion?: 'reduce' | 'no-preference' } = {},
): Promise<{ context: BrowserContext; page: Page; errors: SurfaceErrors }> {
  const context = await browser.newContext({
    viewport,
    colorScheme,
    ...(options.bypassCSP ? { bypassCSP: true } : {}),
    ...(options.reducedMotion ? { reducedMotion: options.reducedMotion } : {}),
  });
  await context.addInitScript((pinnedScheme: string | null) => {
    try {
      localStorage.setItem('riffet.onboarded.v1', '1');
      if (pinnedScheme) localStorage.setItem('riffet.theme', pinnedScheme);
    } catch { /* opaque frame */ }
  }, options.pinThemeMode ? colorScheme : null);
  const auth = await context.request.get(`${baseUrl}/api/auth/status`);
  if (!auth.ok()) throw new Error(`Failed to prime local session cookie: ${auth.status()}`);
  const page = await context.newPage();
  const errors = attachErrorCollectors(page);
  return { context, page, errors };
}

export async function startWebUiHarness(options: { forceBuild?: boolean } = {}): Promise<WebUiHarness> {
  if (options.forceBuild || !existsSync(join(webRoot, 'index.html'))) {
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
    const { seededSessionId, failedSessionId } = seedConversation(created.store, projectDir);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const baseUrl = address.replace(/\/$/, '');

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

    return {
      baseUrl,
      browser,
      seededSessionId,
      failedSessionId,
      async close() {
        await browser?.close().catch(() => undefined);
        await app?.close().catch(() => undefined);
        rmSync(workDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}
