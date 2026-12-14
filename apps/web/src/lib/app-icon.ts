import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { activeAppearanceLogo, subscribeAppearance } from './appearance';
import { createStore, useStore } from './store';
import { resolvedThemeMode, subscribeTheme } from './theme';
import { readStored, writeStored } from './utils';
import { BRAND_BODY, BRAND_EYE, BRAND_TILE_TRANSFORM, BRAND_MANE } from './brand-geometry';
import { appIcons, type AppIcon } from './app-icon-colors';

export type AppIconId = AppIcon['id'];

const colors = {
  blue: msg`蓝色`, purple: msg`紫色`, magenta: msg`品红`, pink: msg`粉色`,
  red: msg`红色`, orange: msg`橙色`, yellow: msg`黄色`, lime: msg`青柠`,
  green: msg`绿色`, cyan: msg`青色`, graphite: msg`石墨`, white: msg`白色`, black: msg`黑色`,
};

export function appIconName(icon: AppIcon): string {
  const color = i18n._(colors[icon.color]);
  return i18n._(icon.id.startsWith('light-') ? msg`白底 · ${color}` : msg`黑底 · ${color}`);
}

const KEY = 'riffet.app-icon';
const DEFAULT_ICON = appIcons[0].id;

const parse = (raw: string): AppIconId => appIcons.find((icon) => icon.id === raw)?.id ?? DEFAULT_ICON;

const store = createStore<{ id: AppIconId }>({ id: parse(readStored(KEY)) });

/** `public/favicon.svg` with the chosen background, head and mane. */
export function faviconUrl({ tile, front, accent }: AppIcon, size?: number): string {
  const dimensions = size ? ` width="${size}" height="${size}"` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"${dimensions} viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${tile}"/>`
    + `<g transform="${BRAND_TILE_TRANSFORM}"><path d="${BRAND_MANE}" fill="${accent}" stroke="${accent}" stroke-width=".6" stroke-linejoin="round"/>`
    + `<path d="${BRAND_BODY}${BRAND_EYE}" fill="${front}" fill-rule="evenodd"/>`
    + `<path d="${BRAND_BODY}" fill="none" stroke="${front}" stroke-linejoin="round"/></g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * The open page's state on the tab icon, in the sidebar's marks: running is the spinner's arc held
 * still (a turning icon would stall in a background tab), waiting the warning dot, unread the
 * accent dot. Colours are fixed like the icon's own, since the browser draws the tab strip.
 */
export type TabBadge = 'running' | 'waiting' | 'unread';
const BADGE_RUNNING = '#9aa0a8';
const BADGE_WAITING = '#e5a13a';
let badge: TabBadge | undefined;

export function setTabBadge(next: TabBadge | undefined): void {
  if (next === badge) return;
  badge = next;
  apply();
}

/** Units of the 32-unit tile; the badge sits on the corner with a clear ring cut around it. */
const BADGE = { center: 26, radius: 5.5, gap: 2, stroke: 3 } as const;
const BADGE_CANVAS = 64;

let loaded: { href: string; image: Promise<HTMLImageElement> } | undefined;

function loadImage(href: string): Promise<HTMLImageElement> {
  if (loaded?.href !== href) {
    const image = new Image();
    image.src = href;
    loaded = { href, image: image.decode().then(() => image) };
  }
  return loaded.image;
}

/** Plugin logos may be any image; one the canvas cannot read back fails and the plain icon stays. */
async function badgedIcon(href: string, kind: TabBadge, accent: string): Promise<string> {
  const image = await loadImage(href);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = BADGE_CANVAS;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('2d canvas unavailable');
  const unit = BADGE_CANVAS / 32;
  const centre = BADGE.center * unit;
  context.drawImage(image, 0, 0, BADGE_CANVAS, BADGE_CANVAS);
  context.globalCompositeOperation = 'destination-out';
  context.beginPath();
  context.arc(centre, centre, (BADGE.radius + BADGE.gap) * unit, 0, Math.PI * 2);
  context.fill();
  context.globalCompositeOperation = 'source-over';
  context.beginPath();
  if (kind === 'running') {
    context.lineWidth = BADGE.stroke * unit;
    context.lineCap = 'round';
    context.strokeStyle = BADGE_RUNNING;
    context.arc(centre, centre, (BADGE.radius - BADGE.stroke / 2) * unit, -Math.PI / 2, Math.PI);
    context.stroke();
  } else {
    context.fillStyle = kind === 'waiting' ? BADGE_WAITING : accent;
    context.arc(centre, centre, BADGE.radius * unit, 0, Math.PI * 2);
    context.fill();
  }
  return canvas.toDataURL('image/png');
}

/**
 * The default keeps the static file; another choice becomes a data: URL, which also stays clear of
 * the service worker's cache-first `/favicon.svg`. When an appearance plugin logo is in effect it
 * takes the tab icon too, and returns to the chosen app icon once cleared. A badge redraws whichever
 * icon is in effect onto a canvas; the last request wins.
 */
let applied = 0;
function apply(): void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  const run = ++applied;
  const set = (href: string, type: string) => { if (run === applied) { link.type = type; link.href = href; } };
  const icon = appIcons.find((entry) => entry.id === store.get().id) ?? appIcons[0];
  const pluginLogo = activeAppearanceLogo();
  const asset = pluginLogo && (resolvedThemeMode() === 'dark' ? (pluginLogo.darkAsset ?? pluginLogo.asset) : pluginLogo.asset);
  const plain = asset
    ? { href: asset.url, type: asset.type }
    : { href: icon.id === DEFAULT_ICON ? '/favicon.svg' : faviconUrl(icon), type: 'image/svg+xml' };
  if (!badge) { set(plain.href, plain.type); return; }
  // An SVG without its own size does not draw onto a canvas in every browser.
  const source = asset ? asset.url : faviconUrl(icon, BADGE_CANVAS);
  badgedIcon(source, badge, icon.accent).then((href) => set(href, 'image/png'), () => set(plain.href, plain.type));
}

export function setAppIcon(id: AppIconId): void {
  writeStored(KEY, id === DEFAULT_ICON ? undefined : id);
  store.set({ id });
  apply();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== KEY && event.key !== null) return;
  store.set({ id: parse(readStored(KEY)) });
  apply();
}

let unsubAppearance: (() => void) | undefined;
let unsubTheme: (() => void) | undefined;
if (typeof window !== 'undefined') {
  window.addEventListener('storage', onStorage);
  unsubAppearance = subscribeAppearance(apply);
  unsubTheme = subscribeTheme(apply);
  apply();
}
import.meta.hot?.dispose(() => {
  window.removeEventListener('storage', onStorage);
  unsubAppearance?.();
  unsubTheme?.();
});

export function useAppIcon(): AppIconId {
  return useStore(store, (state) => state.id);
}
