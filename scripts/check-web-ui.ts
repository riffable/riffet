#!/usr/bin/env tsx
// Layer-1 & Layer-2 Web UI health, geometry and runtime WCAG invariants against `dist/public`.
//
// Runs an isolated in-process Riffet server (`startWebUiHarness`) and drives headless Chromium via
// `playwright-core`. Checks universal, low-churn invariants (zero runtime/asset errors, non-empty
// surfaces, zero horizontal overflow, Composer dock non-occlusion, theme propagation, interactive
// overlay bounds/Escape, sandboxed `/plugin-view` + `controlBundle`, and ratcheted `axe-core` WCAG
// checks) — never CI pixel-diff thresholds or Tailwind class assertions.
//
// Governance ceiling: keep this suite <= 15 checks and < 45 s total. Any new check must guard a
// real browser-only failure class that static `check:*` scripts and Node unit tests cannot catch.
//
//   pnpm check:web-ui                run against existing dist/public (auto-builds if missing)
//   pnpm check:web-ui --build        force a fresh `vite build` into dist/public first
//   pnpm check:web-ui --only foo     run only checks whose name includes `foo`
//   pnpm check:web-ui --update-a11y  lower scripts/web-ui-a11y-baseline.json (ratchet: never raises)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Browser, Frame, Page } from 'playwright-core';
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

const require = createRequire(import.meta.url);
const axeScriptPath = require.resolve('axe-core/axe.min.js');
const a11yBaselinePath = join(repoRoot, 'scripts', 'web-ui-a11y-baseline.json');

const args = process.argv.slice(2);
const forceBuild = args.includes('--build');
const updateA11yBaseline = args.includes('--update-a11y');
const initA11yBaseline = args.includes('--init-a11y');
const onlyIndex = args.indexOf('--only');
const onlyFilter = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined;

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

    const geometry = await page.evaluate((sentinelText) => {
      const rowsEl = document.querySelector('[data-transcript-rows]');
      if (!rowsEl) return { error: 'missing [data-transcript-rows]' };
      let scroller: HTMLElement | null = rowsEl.parentElement;
      while (scroller && scroller !== document.body) {
        const overflowY = getComputedStyle(scroller).overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 2) break;
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.body) scroller.scrollTop = scroller.scrollHeight;
      const textarea = document.querySelector('textarea');
      if (!textarea) return { error: 'missing composer textarea' };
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

    const menuTrigger = page.locator('main button[aria-haspopup="menu"]:visible').first();
    await menuTrigger.waitFor({ state: 'visible', timeout: 5_000 });
    await menuTrigger.click();
    const menu = page.locator('[role="menu"]').first();
    await menu.waitFor({ state: 'visible', timeout: 5_000 });
    await assertWithinViewport(menu, 'DropdownMenu');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 5_000 });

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
    const { context, page, errors } = await openFreshPage(browser, baseUrl, DESKTOP, scheme, {
      bypassCSP: true,
      pinThemeMode: true,
      reducedMotion: 'reduce',
    });
    try {
      for (const chapter of AXE_CHAPTERS) {
        await page.goto(`${baseUrl}/design/components/${chapter}`, { waitUntil: 'domcontentloaded' });
        await waitForAppSettled(page);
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

async function checkModelSwitchHeightStability(
  browser: Browser,
  baseUrl: string,
  failedSessionId: string,
): Promise<void> {
  const label = 'session:model-switch-stability';
  const { context, page, errors } = await openFreshPage(browser, baseUrl, DESKTOP, 'light');
  let releaseModelResponse: (() => void) | undefined;
  try {
    // Switching models on a failed-turn session must cause 0px shift while switchingModel is in flight and after settle,
    // and the single-line FailureNotice primitive itself must keep identical height with vs without its size="xs" action.
    let resolveInFlight!: () => void;
    const requestInFlight = new Promise<void>((resolve) => { resolveInFlight = resolve; });
    const modelResponseGate = new Promise<void>((resolve) => { releaseModelResponse = resolve; });

    await page.route(`**/api/sessions/${encodeURIComponent(failedSessionId)}/native/model`, async (route) => {
      const payload = route.request().postDataJSON() as { model?: string } | null;
      const sessionRes = await context.request.get(`${baseUrl}/api/sessions/${encodeURIComponent(failedSessionId)}`);
      const currentSession = await sessionRes.json() as Record<string, unknown>;
      resolveInFlight();
      await modelResponseGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...currentSession,
          model: payload?.model ?? 'opus',
          configPending: true,
          configRevision: Number(currentSession.configRevision ?? 0) + 1,
        }),
      });
    });

    await page.goto(`${baseUrl}/c/${encodeURIComponent(failedSessionId)}`, { waitUntil: 'domcontentloaded' });
    await waitForAppSettled(page);

    const alert = page.locator('[data-transcript-rows] [role="alert"]').last();
    await alert.waitFor({ state: 'visible', timeout: 10_000 });
    await alert.locator('button').first().waitFor({ state: 'visible', timeout: 10_000 });
    const modelTrigger = page.locator('button:visible').filter({ hasText: /Sonnet/i }).last();
    await modelTrigger.waitFor({ state: 'visible', timeout: 10_000 });

    // Layer 1 check: single-line Notice/FailureNotice height must not change when its xs action slot mounts/unmounts.
    const noticeParity = await page.evaluate(() => {
      const rowsRoot = document.querySelector<HTMLElement>('[data-transcript-rows]');
      const lastAlert = rowsRoot ? Array.from(rowsRoot.querySelectorAll<HTMLElement>('[role="alert"]')).at(-1) : undefined;
      const actionSlot = lastAlert?.querySelector('button')?.parentElement;
      if (!lastAlert || !actionSlot) return { error: 'missing failure alert or action slot' };
      const withActionHeight = lastAlert.getBoundingClientRect().height;
      const previousDisplay = actionSlot.style.display;
      actionSlot.style.display = 'none';
      const withoutActionHeight = lastAlert.getBoundingClientRect().height;
      actionSlot.style.display = previousDisplay;
      return { withActionHeight, withoutActionHeight };
    });
    if ('error' in noticeParity) throw new Error(`[${label}] ${noticeParity.error}`);
    if (Math.abs(noticeParity.withActionHeight - noticeParity.withoutActionHeight) > 0.5) {
      throw new Error(`[${label}] FailureNotice height changed without action slot: with=${noticeParity.withActionHeight}px without=${noticeParity.withoutActionHeight}px`);
    }

    const sampleGeometry = () => page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-transcript-scroll]');
      const rowsRoot = document.querySelector<HTMLElement>('[data-transcript-rows]');
      const alerts = rowsRoot ? Array.from(rowsRoot.querySelectorAll<HTMLElement>('[role="alert"]')) : [];
      const lastAlert = alerts.at(-1);
      if (!scroller || !rowsRoot || !lastAlert) return { error: 'missing transcript or failure alert' };
      const alertRect = lastAlert.getBoundingClientRect();
      const rows = Array.from(rowsRoot.querySelectorAll<HTMLElement>('[data-row-key]')).map((el) => {
        const rect = el.getBoundingClientRect();
        return { key: el.dataset.rowKey ?? '', top: rect.top, height: rect.height };
      });
      return {
        scrollHeight: scroller.scrollHeight,
        scrollTop: scroller.scrollTop,
        alertTop: alertRect.top,
        alertHeight: alertRect.height,
        retryMounted: Boolean(lastAlert.querySelector('button')),
        rows,
      };
    });

    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-transcript-scroll]');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    await modelTrigger.click();
    const nextOption = page.locator('[role="listbox"] [role="option"], [role="listbox"] button').filter({ hasText: /Opus/i }).first();
    await nextOption.waitFor({ state: 'visible', timeout: 5_000 });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    const before = await sampleGeometry();
    if ('error' in before) throw new Error(`[${label}] before: ${before.error}`);
    if (!before.retryMounted) throw new Error(`[${label}] expected Retry button inside failure alert before model switch`);
    if (before.alertHeight > 44) throw new Error(`[${label}] expected single-line failure alert (<=44px), got ${before.alertHeight}px`);

    await nextOption.click();
    await requestInFlight;
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    const during = await sampleGeometry();
    releaseModelResponse?.();
    if ('error' in during) throw new Error(`[${label}] during: ${during.error}`);

    await page.locator('button:visible').filter({ hasText: /Opus/i }).last().waitFor({ state: 'visible', timeout: 5_000 });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    const after = await sampleGeometry();
    if ('error' in after) throw new Error(`[${label}] after: ${after.error}`);

    const assertZeroShift = (phase: 'during' | 'after', snap: typeof before) => {
      if (!snap.retryMounted) throw new Error(`[${label}] (${phase}) Retry button unmounted during model switch`);
      if (Math.abs(snap.scrollHeight - before.scrollHeight) > 0.5) {
        throw new Error(`[${label}] (${phase}) scrollHeight shifted: ${before.scrollHeight} -> ${snap.scrollHeight}`);
      }
      if (Math.abs(snap.alertHeight - before.alertHeight) > 0.5) {
        throw new Error(`[${label}] (${phase}) failure alert height shifted: ${before.alertHeight} -> ${snap.alertHeight}`);
      }
      if (Math.abs(snap.alertTop - before.alertTop) > 0.5) {
        throw new Error(`[${label}] (${phase}) failure alert top shifted: ${before.alertTop} -> ${snap.alertTop}`);
      }
      const beforeRows = new Map(before.rows.map((row) => [row.key, row]));
      for (const row of snap.rows) {
        const prev = beforeRows.get(row.key);
        if (!prev) continue;
        if (Math.abs(row.top - prev.top) > 0.5 || Math.abs(row.height - prev.height) > 0.5) {
          throw new Error(`[${label}] (${phase}) row ${row.key} shifted: top ${prev.top}->${row.top}, height ${prev.height}->${row.height}`);
        }
      }
    };

    assertZeroShift('during', during);
    assertZeroShift('after', after);
    await assertNoHorizontalOverflow(page, label);
    assertNoErrors(label, errors);
  } finally {
    releaseModelResponse?.();
    await context.close();
  }
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const harness = await startWebUiHarness({ forceBuild });
  try {
    const { browser, baseUrl, seededSessionId, failedSessionId } = harness;
    const checks: Array<{ name: string; run: () => Promise<void> }> = [
      {
        name: 'workbench:desktop',
        run: () => assertSurfaceHealthy(browser, baseUrl, {
          label: 'workbench:desktop', path: '/', viewport: DESKTOP, checkThemeToggle: true, checkFirstButtonClickable: true,
        }),
      },
      {
        name: 'workbench:mobile',
        run: () => assertSurfaceHealthy(browser, baseUrl, {
          label: 'workbench:mobile', path: '/', viewport: MOBILE, checkFirstButtonClickable: true,
        }),
      },
      {
        name: 'session:desktop',
        run: () => checkSessionSurface(browser, baseUrl, seededSessionId, DESKTOP, 'session:desktop'),
      },
      {
        name: 'session:mobile',
        run: () => checkSessionSurface(browser, baseUrl, seededSessionId, MOBILE, 'session:mobile'),
      },
      {
        name: 'session:model-switch-stability',
        run: () => checkModelSwitchHeightStability(browser, baseUrl, failedSessionId),
      },
      {
        name: 'settings:desktop',
        run: () => assertSurfaceHealthy(browser, baseUrl, {
          label: 'settings:desktop', path: '/settings', viewport: DESKTOP, checkDialogWithinViewport: true,
        }),
      },
      {
        name: 'settings:mobile',
        run: () => assertSurfaceHealthy(browser, baseUrl, {
          label: 'settings:mobile', path: '/settings', viewport: MOBILE,
        }),
      },
      {
        name: 'plugins:desktop',
        run: () => assertSurfaceHealthy(browser, baseUrl, {
          label: 'plugins:desktop', path: '/plugins', viewport: DESKTOP, expectText: 'UI Smoke',
        }),
      },
      {
        name: 'design:specimens',
        run: async () => {
          await assertSurfaceHealthy(browser, baseUrl, {
            label: 'design:actions:desktop', path: '/design/components/actions', viewport: DESKTOP, checkThemeToggle: true,
          });
          await assertSurfaceHealthy(browser, baseUrl, {
            label: 'design:inputs:desktop', path: '/design/components/inputs', viewport: DESKTOP,
          });
          await assertSurfaceHealthy(browser, baseUrl, {
            label: 'design:overlays:desktop', path: '/design/components/overlays', viewport: DESKTOP,
          });
          await assertSurfaceHealthy(browser, baseUrl, {
            label: 'design:inputs:mobile', path: '/design/components/inputs', viewport: MOBILE,
          });
        },
      },
      {
        name: 'design:overlays-interaction',
        run: () => checkDesignOverlaysInteraction(browser, baseUrl),
      },
      {
        name: 'design:axe-a11y',
        run: () => checkDesignAxeA11y(browser, baseUrl),
      },
      {
        name: 'isolated-plugin:desktop',
        run: () => checkIsolatedPluginSurface(browser, baseUrl),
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
    await harness.close();
  }
}

await main();
