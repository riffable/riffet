// Only the main document of a regular tab contributes to the shared library.
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { Page } from 'playwright-core';
import { siteIcon } from './favicons.js';
import { savedUrl, type BrowserLibraryStore } from './library.js';

/** Fast path for inline and same-origin cached icons, including browsers without a Favicons database. */
async function cachedIcon(page: Page, url: string): Promise<string | undefined> {
  const png = await page.evaluate(async ({ url, limit }) => {
    if (location.href !== url) return;
    const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"][href]');
    const src = link?.href ?? new URL('/favicon.ico', location.origin).href;
    if (!src.startsWith('data:image/') && new URL(src).origin !== location.origin) return;
    if (src.length > limit) return;
    const response = await fetch(src, { mode: 'same-origin', cache: 'only-if-cached', redirect: 'error' });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) return;
    const blob = await response.blob();
    if (blob.size > limit) return;
    const bitmap = await createImageBitmap(blob, { resizeWidth: 32, resizeHeight: 32 });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas.toDataURL('image/png');
  }, { url, limit: budget.iconInputBytes });
  const prefix = 'data:image/png;base64,';
  if (typeof png !== 'string' || !png.startsWith(prefix) || png.length > budget.iconInputBytes) return;
  return siteIcon(Buffer.from(png.slice(prefix.length), 'base64'));
}

export function trackVisits(page: Page, sessionId: string, store: BrowserLibraryStore, warn: () => void): void {
  let navigation = 0;
  let recorded = false;
  let revision = store.revision;

  async function record(): Promise<void> {
    const url = savedUrl(page.url());
    if (recorded || !url || revision !== store.revision) return;
    const token = navigation;
    const title = await page.evaluate(() => document.readyState === 'loading' ? null : document.title).catch(() => null);
    if (typeof title !== 'string' || recorded || navigation !== token || page.isClosed() || page.url() !== url || revision !== store.revision) return;
    recorded = true;
    store.visit(url, title, sessionId);
    const icon = await cachedIcon(page, url).catch(() => undefined);
    if (icon && navigation === token && revision === store.revision && !page.isClosed()) store.setIcons([{ url, icon }]);
  }

  function navigated() {
    navigation++;
    revision = store.revision;
    recorded = false;
    void record().catch(warn);
  }
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigated(); });
  page.on('domcontentloaded', () => { void record().catch(warn); });
  page.on('close', () => {
    navigation++;
    if (recorded) {
      try { store.closed(page.url()); } catch { warn(); }
    }
  });
  // A popup may already have loaded by the time its opener is known.
  if (page.url() !== 'about:blank') navigated();
}
