import { afterEach, expect, it, vi } from 'vitest';
import { APPEARANCE_DEFAULT, type AppearanceCatalog } from '@contracts';

vi.mock('./api', () => ({ api: {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('keeps a local font choice when a plugin font finishes loading and restores the saved choice on reload', async () => {
  const selectionKey = 'riffet.appearance.selection';
  const pluginFont = 'example/fonts-mono';
  const catalog: AppearanceCatalog = {
    version: 1, revision: 'v1', palettes: [], backgrounds: [], presets: [],
    fonts: [{
      id: pluginFont, plugin: 'example', title: { en: 'Plugin Mono' },
      role: 'mono', family: 'Plugin Mono', fallback: [],
      files: [{ url: '/font.woff2', sha256: 'a'.repeat(64), size: 1, type: 'font/woff2' }],
    }],
  };
  const storage = new Map([['riffet.appearance.cache.v1', JSON.stringify({ catalog })]]);
  const styles = new Map<string, string>();
  const faces = new Set();
  let finishLoading!: () => void;
  const pending = new Promise<void>((resolve) => { finishLoading = resolve; });
  vi.stubGlobal('FontFace', class {
    async load() { await pending; return this; }
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  }));
  vi.stubGlobal('document', {
    documentElement: {
      dataset: {},
      style: { setProperty: styles.set.bind(styles), removeProperty: styles.delete.bind(styles) },
    },
    fonts: faces,
  });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => 'monospace' }));

  const appearance = await import('./appearance');
  const loading = appearance.applyFont('--font-mono', catalog.fonts[0]!);
  appearance.selectLocalMonoFont('  Mono, Custom  ');
  finishLoading();
  await loading;
  expect(styles.get('--local-mono-prefix')).toBe('"Mono, Custom",');
  expect(faces.size).toBe(0);
  expect(styles.has('--font-mono')).toBe(false);
  expect(JSON.parse(storage.get(selectionKey)!)).toEqual({ localMonoFont: 'Mono, Custom' });

  styles.clear();
  vi.resetModules();
  const reloaded = await import('./appearance');
  expect(styles.get('--local-mono-prefix')).toBe('"Mono, Custom",');
  reloaded.selectAppearanceItem('monoFont', pluginFont);
  await vi.waitFor(() => expect(faces.size).toBe(1));
  expect(styles.has('--local-mono-prefix')).toBe(false);
  expect(JSON.parse(storage.get(selectionKey)!)).toEqual({ monoFont: pluginFont });

  reloaded.selectAppearanceItem('monoFont', APPEARANCE_DEFAULT);
  expect(faces.size).toBe(0);
  expect(styles.has('--font-mono')).toBe(false);
  expect(styles.has('--local-mono-prefix')).toBe(false);
  expect(JSON.parse(storage.get(selectionKey)!)).toEqual({ monoFont: APPEARANCE_DEFAULT });
});
