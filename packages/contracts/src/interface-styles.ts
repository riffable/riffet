/**
 * The desktop client's sizes, faces and icons (the Riffet style), as data.
 *
 * The Mac draws one style, after the web client (docs/design/riffet-style.md). A length is a number
 * or the name of a token in `apps/web/src/styles/index.css`, which `scripts/gen-interface-styles.ts`
 * resolves at generation, so the Mac follows the web when the stylesheet changes. Colours stay with
 * the palette (theme). The macOS app consumes the generated `Theme/InterfaceStyles.swift`.
 */

/** Points, or a web stylesheet token (`--radius-2xl`) resolved when generating. */
export type DesktopStyleLength = number | `--${string}`;

export interface DesktopStyle {
  /** Rows, chips, buttons, single-line fields; code blocks and a menu's rows; cards; the composer and other floating surfaces; menus and popovers. */
  radii: { control: DesktopStyleLength; container: DesktopStyleLength; card: DesktopStyleLength; floating: DesktopStyleLength; menu: DesktopStyleLength };
  /** Default sidebar width, a conversation row's height, the space above each of its groups, the content header's height, the right panel's width. */
  layout: { sidebarWidth: number; sidebarRow: number; sidebarGap: number; header: number; rightPanel: number };
  /** Interface text: rows and controls, secondary text, section labels, and the sidebar's rows (navigation, projects, conversations); then the line height of the transcript's prose, before the reader's text scale. */
  text: { body: DesktopStyleLength; secondary: DesktopStyleLength; label: DesktopStyleLength; sidebar: DesktopStyleLength; readingLine: number };
  /**
   * The icon pack drawn by default (the reader can pick another): `sf-symbols`, the system's; `web`,
   * the glyphs the web client draws; or a built-in pack id (`lucide`, `phosphor`…).
   */
  icons: string;
  /** Typefaces for interface text and code: `system`, or a family the app bundles. A plugin's appearance fonts win over both. */
  fonts: { ui: string; mono: string };
}

export const DESKTOP_STYLE: DesktopStyle = {
  radii: { control: '--radius-md', container: '--radius-lg', card: '--radius-xl', floating: '--radius-2xl', menu: '--radius-xl' },
  layout: { sidebarWidth: 244, sidebarRow: 30, sidebarGap: 8, header: 44, rightPanel: 320 },
  // Three sizes for the chrome (docs/design/macos-craft-spec.md): rows and controls, then
  // secondary text and section labels a step below; conversation prose (15pt) on a 25pt line.
  text: { body: '--text-sm', secondary: '--text-xs', label: '--text-xs', sidebar: '--text-sm', readingLine: 25 },
  // SF Pro with PingFang SC for the interface and SF Symbols; code alone in JetBrains Mono, the face
  // every client sets code in (DECISIONS 2026-12-09): SF Mono's open spacing reads like a typewriter
  // among Chinese characters.
  icons: 'sf-symbols',
  fonts: { ui: 'system', mono: 'JetBrains Mono' },
};

/**
 * Web corner-radius style presets (docs/design/DECISIONS.md 2026-12-06).
 *
 * `standard` matches `DESKTOP_STYLE.radii` / Mac; Web defaults to `compact` (one step crisper)
 * and lets the user switch among 5 semantic scales without altering `rounded-full` pills or circles.
 * `pnpm gen:tokens` writes these into `apps/web/src/styles/index.css` outside `@theme`, so `@theme`
 * keeps static `px` literals for the Mac and mobile generators.
 */
export const CORNER_STYLE_IDS = ['square', 'sharp', 'compact', 'standard', 'soft'] as const;
export type CornerStyleId = typeof CORNER_STYLE_IDS[number];
export const DEFAULT_WEB_CORNER_STYLE: CornerStyleId = 'compact';

export interface CornerStyleRadii {
  /** Tiny squares (`Checkbox`, inline marks, 16px). */
  xs: number;
  /** Small pieces <= 20px (`Badge`, `Kbd`, inline icon slots). */
  piece: number;
  /** Small controls 24px (`Button xs/icon-xs`, `CopyButton`, `Tip`). */
  small: number;
  /** Standard controls (`Button`, `Input`, `Select`, `ListRow`, `Tab`, `Segmented`). */
  control: number;
  /** Nested/content containers (code blocks, images, notices, thumbnails). */
  container: number;
  /** Cards and grouped sections (`SettingsGroup`, `Tile`, panels, workbench canvas). */
  card: number;
  /** Floating menus and popovers (`DropdownMenu`, `Popover`, slash/mention menus). */
  menu: number;
  /** Floating overlays and editors (`Dialog`, `Composer`, docks, mobile sheets). */
  floating: number;
  /** User message bubbles and large showcase stage cards. */
  bubble: number;
  /** Minimum nested radius after subtracting container padding (`0` for `square`). */
  nestFloor: number;
}

export const WEB_CORNER_STYLES: Record<CornerStyleId, CornerStyleRadii> = {
  square: { xs: 0, piece: 0, small: 0, control: 0, container: 0, card: 0, menu: 0, floating: 0, bubble: 0, nestFloor: 0 },
  sharp: { xs: 2, piece: 2, small: 2, control: 4, container: 6, card: 6, menu: 8, floating: 8, bubble: 10, nestFloor: 2 },
  compact: { xs: 2, piece: 3, small: 4, control: 6, container: 8, card: 10, menu: 10, floating: 12, bubble: 16, nestFloor: 3 },
  standard: { xs: 2, piece: 4, small: 6, control: 8, container: 10, card: 12, menu: 12, floating: 16, bubble: 20, nestFloor: 4 },
  soft: { xs: 4, piece: 6, small: 8, control: 10, container: 12, card: 16, menu: 14, floating: 20, bubble: 20, nestFloor: 4 },
};

