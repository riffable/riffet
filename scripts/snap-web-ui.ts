#!/usr/bin/env tsx
// Layer-3 on-demand visual review snapshot exporter (`pnpm snap:web-ui`).
//
// Captures a fixed, compact set of 8 deterministic screenshots (Desktop 1440x900 & Mobile 390x844
// across Light & Dark themes) plus `manifest.json` and a self-contained `index.html` contact sheet
// for human or VLM visual review whenever `components/ui/`, themes, or isolated-frame styles change.
// Deliberately NOT wired as a CI pixel-diff gate.
//
//   pnpm snap:web-ui                    export into `.riffet/web-ui-snaps/latest`
//   pnpm snap:web-ui --out <dir>        export into a custom directory
//   pnpm snap:web-ui --build            force a fresh production `vite build` first

import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import {
  assertNoErrors,
  DESKTOP,
  FINAL_TURN_SENTINEL,
  MOBILE,
  openFreshPage,
  repoRoot,
  startWebUiHarness,
  waitForAppSettled,
} from './web-ui-harness.js';

const args = process.argv.slice(2);
const forceBuild = args.includes('--build');
const outIndex = args.indexOf('--out');
const outDir = resolve(outIndex >= 0 && args[outIndex + 1] ? args[outIndex + 1]! : join(repoRoot, '.riffet', 'web-ui-snaps', 'latest'));

interface ShotSpec {
  id: string;
  title: string;
  path: string;
  viewport: { width: number; height: number };
  scheme: 'light' | 'dark';
  prepare?: (page: Page) => Promise<void>;
}

interface ShotRecord {
  id: string;
  file: string;
  title: string;
  path: string;
  viewport: { width: number; height: number };
  scheme: 'light' | 'dark';
  bytes: number;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function renderContactSheet(shots: ShotRecord[], meta: { commit: string; createdAt: string }): string {
  const cards = shots.map(shot => `
    <figure class="card">
      <figcaption>
        <strong>${escapeHtml(shot.title)}</strong>
        <span class="meta">${escapeHtml(shot.scheme)} · ${shot.viewport.width}×${shot.viewport.height} · <code>${escapeHtml(shot.path)}</code></span>
      </figcaption>
      <a href="./${escapeHtml(shot.file)}" target="_blank" rel="noopener">
        <img src="./${escapeHtml(shot.file)}" alt="${escapeHtml(shot.title)}" loading="lazy" />
      </a>
    </figure>`).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Riffet Web UI Review Pack (${escapeHtml(meta.commit)})</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 24px; background: #111214; color: #f1f3f5; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 20px; border-bottom: 1px solid #2b2d31; padding-bottom: 12px; }
    h1 { margin: 0; font-size: 18px; font-weight: 600; }
    .sub { font-size: 12px; color: #9ca3af; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 16px; }
    .card { margin: 0; border: 1px solid #2b2d31; border-radius: 10px; overflow: hidden; background: #1a1b1e; }
    figcaption { padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; border-bottom: 1px solid #2b2d31; }
    .meta { font-size: 12px; color: #9ca3af; }
    code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11px; }
    img { display: block; width: 100%; height: auto; background: #000; }
  </style>
</head>
<body>
  <header>
    <h1>Riffet Web UI Review Pack</h1>
    <div class="sub">commit <code>${escapeHtml(meta.commit)}</code> · ${escapeHtml(meta.createdAt)} · ${shots.length} shots</div>
  </header>
  <main class="grid">${cards}</main>
</body>
</html>
`;
}

function readShortCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function scrollSessionToBottom(page: Page): Promise<void> {
  await page.locator('[data-transcript-rows]').first().waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByText(FINAL_TURN_SENTINEL).first().waitFor({ state: 'visible', timeout: 10_000 });
  await page.evaluate(() => {
    const rowsEl = document.querySelector('[data-transcript-rows]');
    let scroller: HTMLElement | null = rowsEl?.parentElement ?? null;
    while (scroller && scroller !== document.body) {
      const overflowY = getComputedStyle(scroller).overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 2) break;
      scroller = scroller.parentElement;
    }
    if (scroller && scroller !== document.body) scroller.scrollTop = scroller.scrollHeight;
  });
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  mkdirSync(outDir, { recursive: true });
  const harness = await startWebUiHarness({ forceBuild });
  try {
    const { browser, baseUrl, seededSessionId } = harness;
    const sessionPath = `/c/${encodeURIComponent(seededSessionId)}`;
    const shots: ShotSpec[] = [
      { id: 'session-desktop-light', title: 'Session (Desktop · Light)', path: sessionPath, viewport: DESKTOP, scheme: 'light', prepare: scrollSessionToBottom },
      { id: 'session-desktop-dark', title: 'Session (Desktop · Dark)', path: sessionPath, viewport: DESKTOP, scheme: 'dark', prepare: scrollSessionToBottom },
      { id: 'session-mobile-light', title: 'Session (Mobile · Light)', path: sessionPath, viewport: MOBILE, scheme: 'light', prepare: scrollSessionToBottom },
      { id: 'settings-desktop-dark', title: 'Settings Dialog (Desktop · Dark)', path: '/settings', viewport: DESKTOP, scheme: 'dark', prepare: async (page) => { await page.getByRole('dialog').first().waitFor({ state: 'visible', timeout: 10_000 }); } },
      { id: 'design-actions-light', title: 'Design · Actions (Light)', path: '/design/components/actions', viewport: DESKTOP, scheme: 'light', prepare: async (page) => { await page.locator('main h1').first().waitFor({ state: 'visible', timeout: 10_000 }); } },
      { id: 'design-actions-dark', title: 'Design · Actions (Dark)', path: '/design/components/actions', viewport: DESKTOP, scheme: 'dark', prepare: async (page) => { await page.locator('main h1').first().waitFor({ state: 'visible', timeout: 10_000 }); } },
      { id: 'design-inputs-light', title: 'Design · Inputs (Light)', path: '/design/components/inputs', viewport: DESKTOP, scheme: 'light', prepare: async (page) => { await page.locator('main h1').first().waitFor({ state: 'visible', timeout: 10_000 }); } },
      {
        id: 'isolated-plugin-dark',
        title: 'Isolated Plugin Frame (Desktop · Dark)',
        path: `/view?id=${encodeURIComponent('smoke.isolated/main')}`,
        viewport: DESKTOP,
        scheme: 'dark',
        prepare: async (page) => {
          await page.locator('iframe[src^="/plugin-view"]').waitFor({ state: 'visible', timeout: 10_000 });
          const frame = page.frames().find(candidate => candidate.url().includes('/plugin-view'));
          if (!frame) throw new Error('missing /plugin-view frame');
          await frame.locator('[data-smoke-ready="1"]').waitFor({ state: 'visible', timeout: 10_000 });
        },
      },
    ];

    const records: ShotRecord[] = [];
    for (const shot of shots) {
      const t0 = Date.now();
      const { context, page, errors } = await openFreshPage(browser, baseUrl, shot.viewport, shot.scheme, {
        pinThemeMode: true,
        reducedMotion: 'reduce',
      });
      try {
        await page.goto(`${baseUrl}${shot.path}`, { waitUntil: 'domcontentloaded' });
        await waitForAppSettled(page);
        if (shot.scheme === 'dark') {
          await page.waitForFunction(() => document.documentElement.classList.contains('dark'), { timeout: 5_000 });
        }
        await shot.prepare?.(page);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        });
        assertNoErrors(shot.id, errors);
        const file = `${shot.id}.png`;
        const fullPath = join(outDir, file);
        await page.screenshot({ path: fullPath, animations: 'disabled' });
        const bytes = statSync(fullPath).size;
        records.push({ id: shot.id, file, title: shot.title, path: shot.path, viewport: shot.viewport, scheme: shot.scheme, bytes });
        console.log(`  snap ${shot.id.padEnd(24)} ${(bytes / 1024).toFixed(0).padStart(4)} KB  ${Date.now() - t0}ms`);
      } finally {
        await context.close();
      }
    }

    const meta = { commit: readShortCommit(), createdAt: new Date().toISOString() };
    writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify({ ...meta, shots: records }, null, 2)}\n`);
    writeFileSync(join(outDir, 'index.html'), renderContactSheet(records, meta));
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`snap-web-ui: ${records.length} shots written to ${outDir} in ${elapsed}s`);
    console.log(`review sheet: ${join(outDir, 'index.html')}`);
  } finally {
    await harness.close();
  }
}

await main();
