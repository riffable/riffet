import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginHost } from '@riffet/plugin-api';
import { afterEach, describe, expect, it } from 'vitest';
import { createInstaller, parseInstallProgressLine } from './activate.js';
import { Browsers } from './browsers.js';
import { browserChoice, chromiumRevision, describeChoice, Engine, headlessRevision, systemChromiumPath } from './engine.js';
import { browserPage } from './page.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('riffet.browser engine', () => {
  it('resolves playwright-core revision and cli.js, prefers full chromium, and stays compatible with headless-shell', () => {
    const fullRev = chromiumRevision();
    const shellRev = headlessRevision();
    expect(fullRev).toMatch(/^\d+$/);
    expect(shellRev).toMatch(/^\d+$/);

    const browsersDir = makeTempDir('riffet-browsers-');
    const engine = new Engine(browsersDir);
    const command = engine.installCommand();
    expect(command.args[0]).toMatch(/playwright-core\/cli\.js$/);
    expect(existsSync(command.args[0]!)).toBe(true);
    expect(command.args.slice(1)).toEqual(['install', 'chromium']);
    expect(command.env.PLAYWRIGHT_BROWSERS_PATH).toBe(browsersDir);

    expect(engine.installed({ kind: 'bundled' })).toBe(false);
    const shellDir = join(browsersDir, `chromium_headless_shell-${shellRev}`);
    mkdirSync(shellDir, { recursive: true });
    expect(engine.installed({ kind: 'bundled' })).toBe(false);
    writeFileSync(join(shellDir, 'INSTALLATION_COMPLETE'), '');
    expect(engine.installed({ kind: 'bundled' })).toBe(true);
    expect(engine.bundledVariant()).toBe('headless-shell');

    const fullDir = join(browsersDir, `chromium-${fullRev}`);
    mkdirSync(fullDir, { recursive: true });
    writeFileSync(join(fullDir, 'INSTALLATION_COMPLETE'), '');
    expect(engine.bundledVariant()).toBe('chromium');
  });

  it('parses and describes browser choices including system Chromium', () => {
    expect(browserChoice({})).toEqual({ kind: 'bundled' });
    expect(browserChoice({ browser: 'chrome' })).toEqual({ kind: 'channel', channel: 'chrome' });
    expect(browserChoice({ browser: 'msedge' })).toEqual({ kind: 'channel', channel: 'msedge' });
    expect(browserChoice({ browser: 'chromium' })).toEqual({ kind: 'system', browser: 'chromium' });
    expect(browserChoice({ browser: 'custom', executablePath: ' /usr/bin/chromium ' })).toEqual({ kind: 'path', path: '/usr/bin/chromium' });

    expect(describeChoice({ kind: 'system', browser: 'chromium' })).toBe('Chromium');
  });

  it('detects system Chromium across Linux and macOS default locations', () => {
    expect(systemChromiumPath('linux', path => path === '/usr/bin/chromium-browser')).toBe('/usr/bin/chromium-browser');
    expect(systemChromiumPath('linux', path => path === '/usr/bin/chromium')).toBe('/usr/bin/chromium');
    expect(systemChromiumPath('darwin', path => path === '/Applications/Chromium.app/Contents/MacOS/Chromium')).toBe('/Applications/Chromium.app/Contents/MacOS/Chromium');
    expect(systemChromiumPath('linux', () => false)).toBeUndefined();
  });

  it('parses playwright-core download progress lines across artifacts and phases', () => {
    const step1 = parseInstallProgressLine(
      'Downloading Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255)\u001b[2m from https://cdn.playwright.dev/test.zip\u001b[22m',
      { percent: 0, phase: 'preparing' },
    );
    expect(step1).toEqual({
      isProgressLine: true,
      progress: { percent: 0, phase: 'downloading', target: 'Chrome Headless Shell 159.0.8154.6' },
    });

    const step2 = parseInstallProgressLine(
      '|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■                                                |  40% of 103.5 MiB',
      step1.progress,
    );
    expect(step2).toEqual({
      isProgressLine: true,
      progress: { percent: 40, phase: 'downloading', target: 'Chrome Headless Shell 159.0.8154.6', size: '103.5 MiB' },
    });

    const step3 = parseInstallProgressLine(
      '|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■| 100% of 103.5 MiB',
      step2.progress,
    );
    expect(step3).toEqual({
      isProgressLine: true,
      progress: { percent: 100, phase: 'extracting', target: 'Chrome Headless Shell 159.0.8154.6', size: '103.5 MiB' },
    });

    const step4 = parseInstallProgressLine('Error: ECONNRESET', step3.progress);
    expect(step4).toEqual({ isProgressLine: false, progress: step3.progress });

    const step5 = parseInstallProgressLine('Downloading it will not affect any of the system-wide settings.', step2.progress);
    expect(step5).toEqual({ isProgressLine: false, progress: step2.progress });
  });

  it('streams download progress to the settings page meter and supports cancellation', async () => {
    const stateDir = makeTempDir('riffet-browser-progress-');
    const controller = new AbortController();
    const host = {
      settings: () => ({}),
      error: (code: string, message: string) => new Error(`${code}: ${message}`),
    } as unknown as PluginHost;
    const browsers = new Browsers(host, stateDir);

    const script = [
      'console.log("Downloading Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255) from https://example.com/a.zip");',
      'console.log("|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■                                                |  40% of 103.5 MiB");',
      'setTimeout(() => {}, 10_000);',
    ].join(' ');

    const installer = createInstaller(
      () => ({ file: process.execPath, args: ['-e', script], env: process.env }),
      stateDir,
      controller.signal,
    );
    const page = browserPage(browsers, host, installer);

    try {
      await page.run!({ locale: 'zh-Hans' }, 'install');
      await waitFor(() => installer.progress()?.percent === 40);

      const during = await page.read({ locale: 'zh-Hans' });
      expect(during.refreshMs).toBe(1000);
      const browserSection = during.sections[0]!;
      const choiceItem = browserSection.items[0]!;
      expect(choiceItem.kind).toBe('choice');
      if (choiceItem.kind === 'choice') {
        expect(choiceItem.options[0]!.detail).toBe('正在下载… 40%');
      }
      const meter = browserSection.items.find(item => item.kind === 'meter');
      expect(meter).toEqual({
        kind: 'meter',
        id: 'install-progress',
        label: 'Chrome Headless Shell 159.0.8154.6',
        percent: 40,
        sense: 'progress',
        detail: '103.5 MiB',
        buttons: [{ action: 'cancel-install', label: '取消' }],
      });

      await page.run!({ locale: 'zh-Hans' }, 'cancel-install');
      await waitFor(() => !installer.running());
      expect(installer.failure()).toBeUndefined();
      const afterCancel = await page.read({ locale: 'zh-Hans' });
      expect(afterCancel.refreshMs).toBeUndefined();
      expect(afterCancel.sections[0]!.items.some(item => item.kind === 'meter')).toBe(false);
    } finally {
      controller.abort();
      await browsers.dispose();
    }
  });

  it('clears installing state and reports failure when install throws synchronously or exits non-zero', async () => {
    const stateDir = makeTempDir('riffet-browser-fail-');
    const controller = new AbortController();
    let attempt = 0;

    const installer = createInstaller(
      () => {
        attempt += 1;
        if (attempt === 1) throw new Error('sync boom');
        return {
          file: process.execPath,
          args: ['-e', 'console.log("|■■■■■■■■|  10% of 103.5 MiB"); console.error("network unreachable"); process.exit(1);'],
          env: process.env,
        };
      },
      stateDir,
      controller.signal,
    );

    installer.start();
    await waitFor(() => !installer.running());
    expect(installer.failure()).toBe('sync boom');
    expect(installer.progress()).toBeUndefined();

    installer.start();
    await waitFor(() => !installer.running());
    expect(installer.failure()).toBe('network unreachable');
    expect(installer.progress()).toBeUndefined();
  });
});
