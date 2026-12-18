# Riffet theme contract

> Chinese version: [THEMES.md](./THEMES.md)

This document is the implementation contract for theming, alongside `docs/WEB.md` (Web experience) and `docs/MOBILE.md` (mobile clients).
Six built-in themes ship with Riffet: **Riffet (default) / Kiln / Sepia / Moss / Slate / Pencil**;
on top of them, users can create, duplicate, and edit **custom themes** through the Web or macOS editor.

This file is the single source of truth for theming: architecture, invariants, steps to add a theme, and all known trade-offs.

## 1. One-sentence architecture

**`.dark` selects light vs. dark mode; `data-theme` selects which palette; neither writes to the other.**

All `dark:` utility classes across the repository read `.dark`. "Follow system" toggles only light/dark mode, so a device using Kiln switches to Kiln's dark palette at night.

```css
:root, [data-theme="riffet"]:not(.dark) { /* Default theme, light */ }
.dark, [data-theme="riffet"].dark       { /* Default theme, dark */ }

[data-theme="kiln"]:not(.dark) { /* … */ }
[data-theme="kiln"].dark       { /* … */ }
```

Both attribute selectors have specificity `(0,2,0)`, outranking `(0,1,0)` for `.dark` and `:root`, and are mutually exclusive—so themed pages in dark mode resolve to that theme's dark half rather than falling back to the default theme.

Custom themes follow the exact same protocol: at runtime, `[data-theme="custom-…"]:not(.dark)` and `[data-theme="custom-…"].dark` rule blocks are injected into `<style id="riffet-custom-themes">`. As a result, `ThemeSwatch`, the terminal, and pages do not need to know whether a theme came from CSS or user edits.

## 2. Invariants

### 2.1 Enforced by generator or contract

| Invariant | Enforced by |
|---|---|
| **Every built-in theme must define all 53 color roles**, with identical role sets in light and dark halves | `assertRoleContract()` / `assertRoles()` in `scripts/gen-mobile-theme.ts`; mismatches fail immediately |
| Built-in theme color values may only be `#hex` or `rgb(r g b / a)` | Same generator; unrepresentable forms such as `oklch()` throw |
| Every built-in theme has exactly 16 terminal ANSI slots formatted as `#rrggbb` | Same generator, sourced from `scripts/theme-ansi.ts`; generated files across all three clients must not be hand-edited |
| **Custom theme structure**: ID matches `custom-[a-z0-9-]{8,64}`; all 53 roles present as `#rrggbb[aa]`; exactly 16 `#rrggbb` ANSI colors; name 1–60 chars; description ≤ 200 chars; no control characters in name/description; ≤ 50 themes; ≤ 256 KB serialized | `validateCustomThemes()` / `validateThemeLibrary()` in `packages/contracts/src/theme.ts`; the server rejects invalid payloads with the same rules, and all clients re-validate on read |
| Custom theme `revision` is a content hash rather than a counter; concurrent writes fail with 409 | `apps/server/src/themes/index.ts` |
| Built-in palettes and ANSI tables match value-for-value across all clients | Kotlin / Swift / Web tables emitted by the same generator; `pnpm gen:theme:check` prevents drift |

### 2.2 Design conventions

The first two contrast rules are guarded by `scripts/check-theme-contrast.ts`: `pnpm gen:theme` and `pnpm gen:theme:check` (CI) assert every rule against both light and dark halves of every built-in theme, failing with no allowlist exemptions. It checks strictly decreasing `--fg` steps, ≥ 4.5:1 contrast for `--fg`/`--fg-2`/`--fg-3` on `--bg`, ≥ 3:1 for status and Agent colors on `--bg`, and the three filled-button foreground pairs; `--fg-4` (placeholders and disabled text) only requires descending step order. Interface styles carry no colors and are excluded. Raw colors and literal font-size/radius/z-index utilities in `apps/web/src` are blocked by `pnpm check:design` (`scripts/check-design-rules.mjs`). The remaining rules lack automated checks and must be maintained manually:

- Text steps decrease strictly (`--fg` > `--fg-2` > `--fg-3` > `--fg-4`); body and secondary text in built-in themes meet WCAG AA (≥ 4.5:1), and status/Agent colors meet ≥ 3:1.
- Foregrounds on filled surfaces meet paired contrast: `--accent-fg` / `--accent`, `--danger-fg` / `--danger`, and `--primary-fg` / `--primary` ≥ 4.5:1. **Custom themes are exempt from this enforcement**: the editor warns without blocking save.
- `--line*` is **exempt** from contrast gates. This repository separates regions with near-invisible hairlines (see `edge-*` utilities); 3:1 borders would break that design.
- Within one theme and mode, the four `--agent-*` colors must be mutually distinguishable—they represent backend identities rather than decoration.
- Components must not hardcode raw color values; `apps/web/src` must also avoid `text-[Npx]`, `rounded-[Npx]`, and `z-[N]` (use `--text-*` and `--z-*`).
- `prefers-color-scheme` may appear only in `lib/theme.ts` and `public/theme-init.js`.

## 3. Adding a built-in theme

1. **CSS**: add a `[data-theme="<id>"]:not(.dark)` and `[data-theme="<id>"].dark` pair in `apps/web/src/styles/index.css`, defining all 53 roles in each.
   - Copy only page background, text steps, accent, and the three status colors from upstream, and derive the rest (`--bg-hover`, `--line*`, `*-soft`, `--diff-*`, `--toast`) using the default theme's rules: dividers are foreground with fixed alpha, `-soft` is status color with alpha, and diff rows mix status colors into the page at fixed ratios.
   - Derivation is not a hard requirement, but any deviation needs an explicit reason.
2. **Catalog**: register the ID and name in `WEB_BUILTIN_THEMES` inside `packages/contracts/src/theme.ts` for sharing between the Web picker and Assistant theme catalog. The ID must match CSS `data-theme`. Add it to the first-paint built-in theme list in `apps/web/public/theme-init.js`, and add description and optional `credit` (source and license when borrowing colors) to `details` in `apps/web/src/lib/themes.ts`.
3. **Terminal**: add 16 slots in `BUILTIN_ANSI` inside `scripts/theme-ansi.ts`.
   - Use upstream's ANSI table if it publishes one.
   - Otherwise distribute its published accent across the 6 hue slots—the 16 slots form a **contract for terminals and external tools** (`git diff`, `ls`) and must stay mutually distinguishable, unlike app UI palettes.
4. **Mobile**: add an entry to `ThemeId` in `AppPreferences.kt`. This enum only supplies picker IDs, names, summaries, and ordering; colors come from generated code.
5. **Generate and verify**:

```bash
pnpm gen:theme          # Regenerate Kotlin / Swift / Web palettes and ANSI tables
pnpm gen:theme:check    # Run in CI; fails if generation was skipped
pnpm typecheck && pnpm test && pnpm build
```

**Do not hand-edit** the generated files: Kotlin `apps/mobile/shared/src/commonMain/kotlin/riffet/theme/RiffetTheme.kt`, macOS and iOS `Riffet/Theme/RiffetTheme.swift`, Shared `packages/contracts/src/theme-builtins.generated.ts`, and Web `apps/web/src/lib/theme-ansi.generated.ts`. All of them are generated by `scripts/gen-mobile-theme.ts` from CSS and `scripts/theme-ansi.ts`.

## 4. Custom themes (server-shared)

### 4.1 Responsibility split

The theme library is **server state**, while theme selection is a **device-local preference**:

- Which themes exist and how each looks: stored in `<stateDir>/themes.json`, shared across all devices via `GET /api/themes` and `PUT /api/themes`; `themes.json` is also included in the backup `included` list.
- Which theme this device displays: Web `localStorage`, macOS `UserDefaults`, mobile platform preferences. Like font size, selection does not sync.

A custom theme is self-contained: 53 color roles × light/dark + 16 ANSI slots × light/dark, all stored explicitly. No client needs fallback tables or ANSI derivation from UI colors.

### 4.2 Wire format

Defined in `packages/contracts/src/theme.ts`, matched by `riffet.contracts.Theme*` in Kotlin:

```ts
interface CustomTheme {
  id: string;            // custom-<uuid>
  name: string;          // 1–60 chars
  description?: string;  // ≤ 200 chars
  palette: { light: Record<ThemeRole, string>; dark: Record<ThemeRole, string> };
  ansi: { light: string[]; dark: string[] };   // 16 #rrggbb strings each
  seed?: { points: { hue: number; radius: number }[]; softness: number; blend?: number };  // Canvas state, 1–3 points
  gradient?: { light: { colors: string[]; angle: number }; dark: { colors: string[]; angle: number }; blend?: number }; // Optional window/sidebar gradient (2–3 #rrggbb + 0–360°) and main card translucency (0–1, default 0.25)
}
interface ThemeLibrary { version: 1; revision: string; themes: CustomTheme[]; }
interface ThemeLibraryUpdate { expectedRevision: string; themes: CustomTheme[]; }
```

Role keys omit the `--` prefix (`bg`, `bg-sidebar`, `chart-1`). CSS generation prepends `--` uniformly so variable names cannot be injected; colors accept hex only, closing CSS injection paths.

### 4.3 Concurrency and failure handling

- `PUT` sends the entire library with `expectedRevision`. Mismatches return `409 THEME_CONFLICT` with the server's current `details.revision`; identical retries are idempotent.
- On 409, the editor offers "Reload latest" or "Overwrite with local version".
- Writes are serialized and persisted via temporary file + rename; a corrupted `themes.json` throws `THEME_STORAGE_CORRUPT` and **never overwrites the file**.
- All clients are **local-cache first**: first frame reads cache synchronously while network sync runs in the background. Failed fetches retain cached data and the current selection.
- Only a **successful** fetch may conclude that a custom ID no longer exists and fall back to Riffet. Cached IDs are never discarded speculatively.

Cache locations:

| Client | Cache | Selection |
|---|---|---|
| Web | `localStorage["riffet.theme.library.v1"]` | `localStorage["riffet.theme.id"]` |
| macOS | `~/Library/Application Support/Riffet/themes/<hash>.json` (keyed by serverKey) | `UserDefaults["riffet.theme-id"]` |
| Mobile | `themes/<hash>.json` under `LocalFiles` (keyed by `api.baseUrl`) | `PreferenceKeys.THEME_ID` |

### 4.4 Editor and preview

- Editing is available only on Web and macOS; mobile displays and selects themes only.
- Entry point is in the palette list: "New theme" at the end starts from the currently displayed palette (built-in, plugin, or custom) and selects the new theme locally on save; custom theme cards expose an edit button, with delete (confirming first) at the bottom of the edit modal. Light and dark tabs organize all 53 roles in groups, with ANSI collapsed under "Terminal colors". The macOS Themes page follows the same flow (new card and per-card edit button).
- Both editors open on an Arc-style color pad (Web `apps/web/src/lib/theme-seed.ts`, ported line-for-line in macOS `apps/macos/Riffet/Theme/ThemeSeed.swift` so identical seeds yield identical hex values and gradients, keeping cross-client "manually edited role" detection consistent): angle is OKLCH hue, distance from center is chroma; 1 point paints a solid window frame and sidebar, while 2–3 points generate a smooth window/sidebar canvas gradient (linear gradient along the connecting axis for 2 points, dual-corner linear plus perpendicular ellipse diffusion for 3 points), and the main content card and docked panels gently blend the same full-window gradient behind them at `blend = 0.25` by default (`0` for solid paper, `1` for full-window wash). Dragging the first point rotates the others, and `⟳` cycles between analogous, triadic, and complementary/split-complementary harmonies. Two sliders control "Softness" (distance from pure white in light mode and pure black in dark mode) and "Blend" (main card translucency, shown for multi-point gradients). Preview renders a scaled Riffet window (sidebar, conversation, diff, composer). The color pad updates surfaces, text, hairlines, primary actions, accent, callouts, and `chart-1`, leaving status, diff, Agent, remaining charts, and ANSI unchanged from the draft; text lightness adjusts automatically to meet contrast thresholds. All 53 roles sit under "Adjust individually": roles manually edited away from the previous `seed` derivation are preserved across color-pad drags, while manually editing `bg-sidebar` clears the canvas gradient.
- `seed` is used only when reopening the color pad in the editor; `palette` and optional `gradient` are the sole rendering sources and clients do not derive colors from `seed`. Kotlin contracts and macOS caches carry them verbatim so saves never drop them.
- Previews are **scoped**: Web injects a `preview-<id>` rule block inside the dialog, and macOS applies a draft `Palette` to a single preview card environment. Neither mutates global `<html>` or the active theme.
- Structural validation runs before saving, listing specific failing fields. Contrast checks display ratios and thresholds for fixed pairs as **warnings only**—low-contrast themes can still be saved, and the server does not check contrast.

### 4.5 Revision and redraw

Custom theme `revision` feeds every theme-keyed cache and redraw key: Web terminal effect dependencies, macOS `PaletteCache.Key` / terminal appearance key / transcript style signature, and mobile `remember(entry, dark)`. Without it, editing a theme under the same ID would not refresh UI components.

## 5. First-paint flash prevention

`apps/web/public/theme-init.js` is a blocking script that sets `data-theme`, `.dark`, and cached custom theme CSS rules into `<head>` before first paint.

All four clients silently select Riffet while keeping the device's light/dark mode when encountering a removed built-in theme ID. Web's first-paint script and hydrated settings share the same default theme. Web, macOS, and Android resolve saved custom themes via their existing mechanisms.

Known pitfall: in the built output, `<link rel="stylesheet">` appears **after** this script, so `--bg` is not yet readable during synchronous script execution. Browser toolbar chrome color therefore updates in the stylesheet's `load` event listener—render-blocking stylesheets fire `load` before first paint, introducing no flash. Do not revert this file to a single synchronous read.

### Multi-server

Theme selection is a Type C preference: the built-in catalog ships with the client and legacy IDs fall back locally, while the custom theme library is read from the entry server.

On Mac (Type L), native settings generate the built-in catalog from the same palette source shared by all four clients.

## 6. Known trade-offs

- **Custom themes still store all 53 roles with no seed-only theme format.** The editor clones a built-in theme rather than storing only a few seed colors to expand at runtime, so there is no primitive/semantic split yet. That split becomes worthwhile if seed-only themes are added later.
- **Theme selection is device-local**: `localStorage` on Web, `UserDefaults` on macOS, platform preferences on mobile—never synced to the server, matching `display-settings.ts` (one device's font size or palette is independent of another's).
- **Deferred from v1**: mobile theme editor, theme import/export, server push (SSE) for theme updates, automatic ANSI derivation from the 53 roles, theme inheritance/overlays, per-project theme binding, and high-contrast mode.
- **`oklch()` is not supported yet.** Tailwind v4 and shadcn have moved toward oklch, while built-in themes use `#hex` / `rgb()` and custom themes accept hex only. Supporting community theme imports later will require generator conversion plus an out-of-gamut clamping policy.
- **No high-contrast mode.** Research concluded it should be an orthogonal `data-contrast` axis rather than a 7th theme (contrast is a dimension, not a style), requiring re-deriving background, text, and hairline steps; omitted in this pass.
- **Kiln's `--fg-4` is not in Anthropic's tokens**: that ladder ends at `text-500`, so step 4 is derived toward the page background by the same rule.
- **`--fg-4` carries no semantic information**: it sits around 2:1 on the default theme for decorative placeholders. The invariant is "fainter than `--fg-3`", not readability.
- **Kiln's light accent is contrast-adjusted.** Clay orange `#d97757` measures 2.96:1 on ivory; binary search for the minimal darkening reaching 4.5:1 yields `#ab5e45` (4.51:1).
- **Filled-surface foregrounds (`--accent-fg` / `--danger-fg`) are chosen by contrast.** White is used if it reaches 4.5:1; otherwise the theme's dark `--bg` is used, darkened further if needed. All dark-mode accent buttons and Riffet's light danger button use dark text. Thresholds apply to the resting state.
- **Toasts follow the theme's elevated surface; `--toast` remains only for Web tooltips.** Toasts and popovers share `--bg-elevated` (`bgPopover` on Mac) with the theme's `--success` / `--danger`. `--toast-success` and `--toast-danger` are no longer used in UI or shown in the editor, kept in the contract solely for older saved themes and older clients.
- **`--agent-*` base values derive from Riffet's light/dark backend identity colors.** Light themes may tweak slightly to reach 3:1; dark themes use the base values directly.
- **No GitHub theme, intentionally.** Riffet's own default palette was originally tuned against Primer (light sidebar `#f7f8fa` vs Primer's `#f6f8fa` differs by 1 per channel), and its terminal ANSI is already Primer's. Measured side-by-side, light page, card, and popover surfaces were **byte-identical** and all 16 terminal colors were identical—switching changed only the accent. Altering GitHub to force a difference would stop making it GitHub, so it was removed instead of inventing artificial differences. Re-adding it requires visible distinction from Primer rather than copying it verbatim.
- **`--line*` / `--bg-hover` / `--bg-active` in dark mode also derive from each theme's foreground.** These roles were briefly hardcoded to `rgb(255 255 255 / …)`, making all dark themes byte-identical on those 5 roles. The default Riffet theme is the exception, keeping its pre-refactor values to preserve pixel-for-pixel compatibility.
- **Kiln's colors come from Anthropic's own products**, not a third-party port: surfaces and text steps come from Anthropic design tokens inlined on `docs.claude.com` (`--bg-000..500`, `--text-000..500`, `--accent-*`, `--danger-*`), and accent/status colors come from the theme object in the local Claude Code binary. Color values themselves are generally not copyrightable. Originally named "Claude", the theme was renamed **Kiln** on 2026-10-26 without changing color values; legacy saved ID `claude` migrates to `kiln`.
- **Sepia / Moss / Slate / Pencil are reading palettes derived by Riffet from Kiln's recipe.** Paper chroma ≤ 6 (except Sepia, intentionally warmer), body ink nearly neutral (~12–14:1), `--fg-2` ~9–10:1, `--fg-3` just above 4.5:1, a medium-chroma accent, deep muted status colors, and pure white cards/popovers (`#fffdf8` for Sepia). These four differ only in paper warmth and accent; all remaining roles follow this document's derivation rules and pass every contrast gate. Body ink avoids pure black: across all six built-in themes, `--fg` is pulled 10% toward the paper (12% in dark mode) to soften full-screen contrast while keeping step order and the 4.5:1 threshold intact. Kiln's `--fg` therefore differs from the raw Anthropic token.
- **Pencil's accent is achromatic.** `--accent` in light mode is `#2a2a2a`, nearly identical to body text, so prose links (`.md a` without underlines), active spinners, selection, and favorites rely on shape and position. Use Slate when a chromatic accent is preferred.
- **Kiln's `--accent` and `--agent-claude` intentionally differ.** Both share the same origin (Anthropic clay orange `#d97757`), but **serve different roles with different contrast gates**: `--accent` carries body-sized links requiring 4.5:1 and darkens to `#ab5e45` on ivory, whereas `--agent-claude` is a marker dot requiring only 3:1 and stays at `#d77656` (nearly unmodified). In dark mode, raw `#d97757` already achieves 5.90:1 and needs no adjustment.
- **The default theme's terminal palette differs from the app accent.** Its terminal ANSI uses the pre-refactor Primer palette (`#0969da` blue), whereas the app accent is indigo `#3867f0`. That mismatch predated theming (when only one terminal palette existed) and is **deliberately kept** to avoid altering familiar `git diff` colors for existing users. Unifying them only requires deriving the default table in `scripts/theme-ansi.ts` from `--accent`.

## 7. Plugin appearance

Plugins (see [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)) can provide palettes, fonts, backgrounds, and presets combining them. This sits separately from the §4 theme library: it never writes to `themes.json`, `GET/PUT /api/themes` semantics stay unchanged, built-in themes remain generated by `gen:theme`, and default appearance works without a server. Plugin palettes never use `custom-…` IDs and cannot be overwritten by user edits; uninstalling a plugin never deletes user-created themes.

### 7.1 Declarations and catalog

Manifest `contributes.appearance` (types in `packages/contracts/src/appearance.ts`) uses declaration IDs formatted as `<plugin-id>/<name>`, with all asset paths under `assets/` inside the package:

| Kind | Contents |
|---|---|
| `palettes` | `asset` is a JSON file matching `CustomTheme` structure (53 roles × light/dark + 16 ANSI colors each); validated on the server by `validateCustomThemes`, ignoring `id` and `name` inside the JSON and identifying the palette by its declaration ID |
| `fonts` | `role` (`ui` or `mono`), `family` (font family name inside the font file), `files[]` in `woff2` (with optional `weight`, `style`, `unicodeRange`), `fallback` family name, and `license` (see below) |
| `backgrounds` | Image asset (plus optional `darkAsset`), `areas` (currently `workbench` only), `opacity`, `fit` (`cover`, `tile`, or `contain`), `placement` (`overlay` default paper grain overlay, or `underlay` behind the UI), `position` (alignment such as `center`, `bottom-right`), `surfaceOpacity` (main card opacity for `underlay`, 0–1, default 0.86), and `license` |
| `logos` | Brand mark image asset (PNG/JPEG/WebP/SVG, ≤ 512 KB) with optional `darkAsset` and `license`; currently consumed by Web (replaces `BrandMark`, `LiveBrandMark`, and tab favicon; SVGs are served with sandbox headers and rendered strictly via `<img>`) |
| `presets` | References declaration IDs for palette, fonts, background, and logo, including IDs from other plugins |
| `iconPacks` | `id`, `title`, `asset`; monochrome vector JSON selected on Android under Settings → Appearance → Icons; see §7.5 |

`GET /api/appearance` lists only resources from enabled plugins, resolving each asset to `{ url, sha256, size, type }`, with `revision` hashing catalog contents. Assets are served from `GET /api/appearance/assets/:pluginId/:sha256` with content hashes in the URL, allowing `private, max-age=31536000, immutable` caching (authenticated like other `/api` routes, never cached by shared proxies).

The server validates every asset and omits invalid ones from the catalog: `realpath` must remain inside the package directory; media type must be allowlisted (`woff2`, `png`, `jpeg`, `webp`, `json`, plus `svg` for logos) and match magic bytes; size limits are fonts ≤ 2 MB, backgrounds ≤ 4 MB, logos ≤ 512 KB, palettes ≤ 256 KB; palettes must pass theme validation. Disabling a package removes it from the catalog and returns 404 for its asset paths.

Fonts and backgrounds may declare `license: { redistributable: boolean }` indicating whether frozen share packages may bundle that file; malformed shapes reject the package like any other declaration error, and omitting it means non-redistributable. In the official Paper & Ink pack, Inter (SIL OFL) is declared redistributable, while the paper grain is not.

Built-in package assets ship with builds: source runs read `plugins/<vendor>/<name>/assets/`, `pnpm build` copies each package's `assets/` into `dist/plugins/<vendor>/<name>/assets/` (skipping excluded vendors), and the macOS bundled server packages `dist/`—all three modes share `apps/server/src/plugins/package-root.ts`.

### 7.2 Selection and precedence

Selection is device-local and unsynced, just like theme selection:

| Client | Selection | Cache |
|---|---|---|
| Web | `localStorage["riffet.appearance.selection"]` | Catalog and palettes in `riffet.appearance.cache.v1`; first-paint palette in `riffet.appearance.palette.v1`; assets cached by the Service Worker in `riffet-appearance-v1` (on every catalog fetch, the page sends active asset URLs to the Service Worker so stale entries are pruned; missing Service Worker or send failure is non-fatal) |
| macOS | `UserDefaults["riffet.appearance-selection\|<server>"]` | `~/Library/Application Support/Riffet/appearance/<server-hash>/`, assets named by sha256 and verified before use; cached palettes and fonts apply shortly after launch rather than on frame 1 |

Stored selection is `{ preset?, palette?, uiFont?, monoFont?, background?, logo? }`. Precedence for each slot is: host default → selected preset → individual override, independent of plugin load order. An individual value of `default` forces the host default even if a preset specifies otherwise. When a referenced asset is missing or its plugin is disabled, that slot displays the host default while keeping the stored selection so re-enabling the plugin restores it; only user actions overwrite selections. Selecting a preset clears prior individual overrides so the preset takes effect.

Plugin palettes coexist with §4 selections: they inject as `[data-theme="plugin-<hash>"]` along the same CSS-variable path as custom themes without overwriting `riffet.theme.id` / `riffet.theme-id`. When active, they sit above the chosen theme; picking a built-in or custom theme sets the individual palette slot to `default` so the chosen theme reappears.

### 7.3 Cross-client application

- Web: fonts load from asset URLs via `FontFace` into `--font-sans` / `--font-mono`, followed by the host font stack (including CJK); the terminal keeps its own font stack unchanged. Background placement follows `placement`: `overlay` places a pointer-events-none full-bleed layer above the Workbench at `opacity`, while `underlay` sits behind the UI with main cards translucent at `surfaceOpacity`, supporting `darkAsset`, `contain` scaling, and `position` alignment. Logos replace `BrandMark`, `LiveBrandMark`, and the browser favicon, switching automatically to `darkAsset` in dark mode.
- macOS: fonts register process-wide via CoreText for transcripts, code, inputs, terminal, and `RiffetFont`; SwiftUI views using `.font(.system(...))` keep the system font. Backgrounds render as a click-through overlay on the Workbench.
- Failed font loads fall back to the host font stack without keeping the previous plugin font, and are not retried until catalog `revision` changes.
- Web Typography → Monospace always offers the default font, common monospace fonts, and custom local font names alongside enabled plugin fonts. Selection is local to the browser, falling back to the layout's default monospace stack for missing glyphs or unavailable fonts. Syntax highlighting palettes are chosen under Theme → Code highlight. Mac (Type L) uses native typography preferences.
- Editing a plugin palette: "New from" in the theme editor accepts plugin palettes and saves an independent copy under a new `custom-…` ID.
- Sharing: when a plugin palette is active, the share request passes `themeId` as `plugin-<first-16-hex-chars>`; the server reads the palette from the still-enabled plugin and freezes it as a self-contained `custom-plugin-<hash>` theme so later plugin uninstalls do not break frozen shares. If the plugin was disabled, sharing returns `SHARE_THEME_CHANGED`.
- Shared fonts and backgrounds: share requests may pass `uiFont`, `monoFont`, and `background` (active declaration IDs on the device) under `appearance`. Only for items whose plugin is still enabled, `license.redistributable === true`, and asset validation passes does the server copy files into `appearance/<sha256>.<ext>` inside the share bundle and reference them in the frozen appearance (`fonts` / `background`); all other items (including unlicensed ones) are omitted so the share page uses its own defaults. Copied files count toward the 50 MB bundle cap and content hash; draft responses omit these three fields. Share pages load fonts via the same `FontFace` path and render backgrounds as the same full-bleed layer. Mac does not send these three fields yet, so shares from Mac use default fonts and backgrounds.
- Android consumes icons, palettes, UI/monospace fonts, backgrounds, and presets. Presets and individual overrides are stored locally per server and auth identity; palettes reuse `plugin-<16-hex>` IDs and verify assets by content hash. Implementation and boundaries are in §15.

### 7.4 Official pack

External plugin `riffet.appearance-paper` (enabled by default once installed): palette "Paper & Ink" pairs near-achromatic ink with low-chroma warm paper in light and dark modes, with ANSI derived from the same hues; fonts use an `opsz` variable subset of Inter (`latin`, `latin-ext`, SIL OFL, license text in `assets/Inter-OFL.txt`); background is a tileable paper-grain PNG deterministically generated by scripts/generate-grain.mjs in the plugin repository; preset "Paper & Ink" combines all three.

### 7.5 Android UI icon packs

Android ships Lucide built in. Once an icon-pack plugin is enabled, users can switch packs under Settings → Appearance → Icons. When Lucide is active and no plugin icon packs exist in the catalog, the Icons section stays hidden. Legacy selections for Phosphor, Tabler, Material Symbols, Fluent, Octicons, Material Design Icons, and Remix Icon fall back to Lucide. Selected states have dedicated `SettingsFilled`, `MessageSquarePlusFilled`, and `StarFilled` icons; color and size are controlled by the UI. Brand logos and Agent marks keep their own shapes.

macOS defaults to SF Symbols and lets users choose Riffet's Lucide icons in Appearance settings. Legacy `lucide` selections continue using Riffet icons, while the seven removed packs revert to default. Selection is a local preference (Type L).

Asset-only plugins declare `{ id, title, asset }` under `contributes.appearance.iconPacks` with no scripts or capability grants required. See the [mono-icons example](../examples/plugins/mono-icons/riffet-plugin.json), which overrides only Plus and Menu while keeping default icons for everything else. Pack with:

```sh
pnpm exec tsx scripts/pack-plugin.ts examples/plugins/mono-icons --out /tmp/mono-icons.tgz
riffet plugin install /tmp/mono-icons.tgz
```

Reopening Appearance settings after enabling the plugin refreshes the catalog. Icon packs are limited to 1 MiB with this structure:

```json
{
  "version": 1,
  "icons": {
    "Plus": {
      "width": 24,
      "height": 24,
      "paths": [{ "d": "M12 4v16M4 12h16", "fill": false, "strokeWidth": 2 }]
    }
  }
}
```

`width` and `height` define the vector viewport from `(0,0)`, each 1–1024; the icon scales uniformly to the UI's target size. Each pack allows 1–256 icons, 1–32 SVG paths per icon, up to 16,384 characters per `d`, and coordinates within ±10,000. Only path geometry is supported—no SVG tags, external references, transforms, text, gradients, or scripts. Convert SVG primitives to paths and flatten transforms ahead of time.

Path defaults: `fill` is `true`, `strokeWidth` is `0` (range 0–64), `lineCap` is `round` (also `butt`, `square`), `lineJoin` is `round` (also `miter`, `bevel`), and `fillRule` is `nonzero` (also `evenodd`). Paths draw in black and are tinted by the host to match the active theme.

Function names come from [RiffetIcons.kt](../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/icons/RiffetIcons.kt), such as `Settings`, `Search`, `Folder`, and `Send`. Missing or unparseable icons fall back individually to Lucide; unknown names are allowed for forward compatibility. Brand marks are never replaced.

Selection is stored per server origin as `icon-pack:<baseUrl>`, with catalog and vectors cached in private `icon-packs/<server-hash>/`. Only the selected pack is downloaded, verified by byte length, SHA-256, and geometry before caching. The catalog aggregates all plugins, with the 64-item cap applying per plugin declaration. Network failures retain the prior catalog; on successful refresh, disabled or removed packs fall back to default icons while preserving the selection until re-enabled. Switching packs updates icon rendering only without destroying sessions, navigation stacks, or input drafts. Web and macOS native UIs do not consume icon packs yet; servers must be updated to a version supporting `iconPacks`.

## 8. Mobile interface styles

This section records component integration conventions; specific defaults and theme override rules are in §9. Android page layouts, overlays, component mappings, and accessibility are governed by [android.md](design/system/android.md), while §8 and §9 preserve style rendering details, theme schema, and verification notes.

Android's Settings → Appearance → Interface style offers two built-in styles: `riffet` (default) and `material3` ([DECISIONS.md](design/DECISIONS.md), 2026-11-26). Both share the existing color themes and icon packs.

### 8.1 Three independent dimensions

- **Interface style**: components, typography hierarchy, shapes, surfaces, navigation layout, and page transitions.
- **Color theme**: existing theme library plus light/dark mode.
- **Icon pack**: built-in and plugin-provided icon resources.

`DisplaySettings` persists `display.interface-style` in device-level `AppPreferences`, reads it synchronously at startup, and updates immediately via Compose snapshot state. It is not a server setting or pairing credential; switching servers does not alter the style. Unknown stored IDs render as Material 3 while preserving the stored value until the user selects another style.

### 8.2 Implementation boundaries

1. `shared/DisplaySettings.kt` owns stable IDs, persistence, and observable state, with no UI strings or Compose layout code.
2. `ui/design/InterfaceStyle.kt` resolves shapes, dimensions, and transitions centrally. `RiffetTheme` installs `LocalInterfaceStyle`, typography, Material compatibility theme, surfaces, and touch feedback at the app root; palettes and icons continue through their independent channels.
3. Top bars, bottom navigation, grouped lists, switches, segmented controls, filters, buttons, inputs, sliders, and confirmation dialogs in `ui/design` handle per-style rendering. Menus, input areas, and bottom sheets read the same token set; settings components act purely as adapters without creating separate local themes.
4. `PageHost` preserves navigation stacks, back interception, interactive back, and system predictive back; styles affect only transition duration and underlying page effects. Style is never used as a page or controller key, and shared groups keep the same content container so switching never rebuilds business state or clears drafts.

Bottom navigation stays icon-only per current product convention. Domain-specific content (messages, code, terminal, task items) shares one implementation; styles never alter business logic, touch permissions, or server capabilities. System permission dialogs and other native OS sheets remain OS-controlled.

### 8.3 Future extension rules

Adding a new complete style requires a stable ID, tokens, shared component rendering implementations, and picker labels. Business pages must never scatter style branches or duplicate data loading/saving logic. New generic controls enter the shared component layer before pages use them.

Future asset presets may declare a **built-in component style** plus validated token overrides such as corner radii, spacing, and motion; new interactive widgets still ship with the app. No protocol exists for downloading executable plugin style code, and unknown fields in theme JSON are never evaluated as UI code—consistent with the pure-assets boundary of icon packs.

### 8.4 Component and state design

Both styles share color semantics without sharing every widget geometry. Regular pages and grouped pages share theme `bg` so expanding, collapsing, and scrolling app bars keep a uniform background without white bands on warm themes such as Sepia.

| Component | Material 3 | iOS style |
|---|---|---|
| Top bar | Left-aligned, 64dp; large title allowed on lists, compact title in Settings | Centered, 56dp; compact in Settings, large title only on collapsible pages |
| Groups | Default 20dp radius, theme-derived tonal surface | Default 12dp radius, lighter or elevated surface, thin row dividers |
| Buttons | Material filled / tonal / text, `error` role for destructive actions | Only explicit primary action fills with `accent`; regular and destructive actions use borderless tinted text, no gray fill when disabled, reduced opacity on press |
| Inputs | `OutlinedTextField` with focus outline | Foundation input, fixed label, 48dp edit area, no floating label or Material bottom line; dark fill layered against cards |
| Switches & selection | Material `Switch` / `Checkbox` / `RadioButton` | `50×30dp` switch track and circular thumb; checkmarks; trailing checkmark on selected rows |
| Sliders | Official Material `Slider` | 4dp track and 28dp circular thumb; retains discrete steps, keyboard, and accessibility behavior |
| Segmented & filters | Material segmented buttons / `FilterChip` | Shared track with elevated active pill; light surface behind filters |
| Bottom bar & wide rail | Material navigation indicator | Floating bottom bar uses full pill shell, inset active pill, and icon-only items; wide rail uses row-level highlight |
| Home mode switcher | Material primary tabs | Compact segmented control by default; themes may switch to underline tabs |
| Menus & bottom sheets | Tonal overlay, Material header layout | Flat menu, hairline dividers, checkmarks; simple action sheets separate Cancel card; multi-level sheets use navigation top bar |
| Confirmation dialogs | Material `AlertDialog` | 270dp compact alert, 17sp title, 13sp body, side-by-side borderless actions with thin dividers; long forms use top Cancel/Save bar; stacked vertical actions at huge font sizes |
| Transient feedback | Material `Snackbar` | Theme overlay surface and radius, shared-style action button; `SnackbarHost` still manages queue and timeouts |

Minimum tap targets are separate from visual sizes: small icons, switches, and thin tracks stay visually compact while standalone buttons, filter chips, and terminal shortcut keys maintain at least a 48dp hit target. Full-row toggles and pickers expose a single clickable entry so inner switches or checkmarks do not double-handle taps. Overflowing terminal shortcut rows scroll horizontally; taps send on valid release, drags cancel without sending, and long-pressing arrow keys starts repeating after 400ms every 80ms until release or cancel.

| State | Unified rule |
|---|---|
| Resting | Body `fg`, secondary `fg2`, muted `fg3`; pages, cards, and overlays read their own `surface` |
| Selected / anchored | `selected` blends the current card surface with `accent` as a solid fill, with `selectedContent` preserving body contrast; checkmarks, focus, and highlight icons use `accent` |
| Pressed | MD3 uses ripple; iOS regular buttons and icons reduce opacity, list rows highlight surface; cancels release feedback |
| Focused / hovered | Inputs and standalone controls show focus outline; clickable rows apply a focus overlay with hover weaker than press; cleared on focus loss |
| Disabled | `disabledContent` and muted container; non-interactive while keeping unavailable reasons legible |
| Error / warning | Uses `danger` / `warning` semantics distinct from selection, keeping reason, retry, and confirmation logic |
| Text selection | `TextSelectionColors` uses the active theme's `accent` and `selected` instead of inheriting default-theme colors |

New controls reuse these semantics and adapters first. Custom-drawn messages, charts, code, and terminals keep content-specific colors (diff add/delete, ANSI, heatmaps, errors) rather than flattening states to one selection background.

### 8.5 Page coverage and verification boundaries

| Scope | Integrated areas |
|---|---|
| Settings root, categories, subpages | General, Appearance, Theme, Typography, unified Icons, Input, Notifications, Files, Models/Backends, Extensions, Server, Service status; shared groups, fields, pickers, saves, and confirmations |
| Home and task list | Input pill, mode tabs, folder picker, search, retry, session cards, bottom and wide navigation |
| Session, subagents, details | Header and actions, composer, message anchoring, work status, interactive questions, pickers/confirmations, message action menus |
| Model and send config | Model search, groups, unavailable reasons, retry, parameter subpages, permission and work mode switches |
| Files, Git, favorites, downloads | Breadcrumbs, jump highlights, lists and cards, rename, restore/delete confirmation, actions and disabled states |
| Stats and terminal | Filters, segmented navigation, stat cards, terminal input and shortcuts, back-navigation live actions |
| Standalone Android hosts | `QuickChatActivity` and `DeviceConfirmSheet` follow device interface style and font scaling; confirmation buttons reuse shared components |

This list reflects source integration rather than real-device visual sign-off for every page and data state. Compose off-screen rendering produced 20 representative previews across both styles × Sepia light/dark (Settings, scrolled Settings, Typography, controls, and model sheets) checking header backgrounds, slider shapes, group layering, selection, and disabled states. Previews used production shared components with synthetic sample payloads rather than full Android navigation flows, and no repository UI tests were added.

Combinations still requiring real-device checks include system keyboards and multi-line input, gesture back, navigation restoration during rapid style switches, extra-large system fonts, long titles on narrow screens, terminal tap/long-press/horizontal scroll, and message jump-overlay occlusion on long transcripts. System permission dialogs, file pickers, camera, HTML content, full-screen image viewers, charts, and ANSI terminal canvases keep their native/data rendering; indeterminate loading uses style adapters (MD3 arc progress vs. iOS 12-spoke activity indicator), while determinate progress keeps data ratios.

### 8.6 Cupertino reference and expanded-state review

Referenced [alexzhirkevich/compose-cupertino](https://github.com/alexzhirkevich/compose-cupertino) ([buttons](https://github.com/alexzhirkevich/compose-cupertino/blob/f66875aa6f3848b30c38e42a89fc99c9ac24a585/cupertino/src/commonMain/kotlin/io/github/alexzhirkevich/cupertino/CupertinoButton.kt), [text fields](https://github.com/alexzhirkevich/compose-cupertino/blob/f66875aa6f3848b30c38e42a89fc99c9ac24a585/cupertino/src/commonMain/kotlin/io/github/alexzhirkevich/cupertino/CupertinoTextField.kt), [alerts & action sheets](https://github.com/alexzhirkevich/compose-cupertino/blob/f66875aa6f3848b30c38e42a89fc99c9ac24a585/cupertino/src/commonMain/kotlin/io/github/alexzhirkevich/cupertino/CupertinoDialogs.kt), [menus](https://github.com/alexzhirkevich/compose-cupertino/blob/f66875aa6f3848b30c38e42a89fc99c9ac24a585/cupertino/src/commonMain/kotlin/io/github/alexzhirkevich/cupertino/CupertinoDropdownMenu.kt), and activity indicator sources) along with the CMP 1.7+ [slanos fork](https://github.com/slanos/compose-cupertino) for structural and visual rules without adding library dependencies, SF Symbols, or copying third-party implementations wholesale.

A second review rendered the actual `SettingsScreen` plus opened production `AlertDialog`, edit forms, `RiffetDropdownMenu`, and `PickerOverlay` across both styles × light/dark (32 base previews including pre/post-scroll Settings) to inspect opened dialogs and menus for action alignment, hit areas, title/body hierarchy, disabled states, and overlay edges.

Issues found and fixed during review: trailing setting summaries wrapping English titles, dark input backgrounds blending into dialog surfaces, and menu shadows clipped by parents. Setting summaries now choose trailing vs. subtitle layout from actual text width, with page categories and routes unaffected by style switches. iOS settings navigation uses solid icon badges and trailing values, while Material keeps its list and supporting labels. Download lists, quick-chat sheets, secondary composer actions, and interactive questions were adapted while sharing authorization, send, and cancel APIs.

Previews ran in an off-screen JVM Compose host, leaving OS keyboards, Android windows, and touch gestures to APK device testing. Additional checks at 320dp width and 1.6× font scale in English confirmed summaries falling back to subtitles, vertical alert actions, and menus not squeezing action icons. These previews do not replace exhaustive verification across all data, locales, screen sizes, and OS states.

### 8.7 Long menus and dual sidebars

In iOS style, rounded corners, background, and shadow belong on the fixed `DropdownMenu` surface while the scrolling column lays out rows only—placing the rounded shell inside the scrollable column exposes square corners when long folders or message history menus scroll. Menu rows keep hairline dividers, with action groups such as "Choose another folder" separated by 6dp whitespace rather than thick solid bars. MD3 keeps its native menu surface.

iOS left and right sidebars use mirrored corner radii, themed grouped backgrounds, inner hairlines, and safe areas; headers and close actions stay pinned while bodies scroll independently. Left-side server switching, favorites, downloads, and stats reuse shared grouped rows; right-side changes/files/terminal use vertical navigation groups, and details/subagents/background tasks/session actions follow the same grouping rules. The shell blocks clicks from reaching the scrim without consuming child or ancestor drag events. MD3 retains `ModalDrawerSheet` and horizontal navigation.

Send settings root and context detail pages reuse picker card surfaces and 0.5dp inset dividers for consistency between root and subpages. Checks rendered real `TurnNavigator`, `SideDrawers`, `WorkbenchDrawer`, `SessionDetailsPane`, and long-directory production menu samples across both styles and Sepia light/dark, plus off-screen pointer dispatch verifying header clicks do not dismiss, scrim clicks dismiss, iOS close callbacks fire, 13 mock paired servers scroll in the left drawer, and a 28-message history menu preserves positioning and bottom rounding. Temporary JVM hosts are not committed as UI tests and do not replace Android safe-area, gesture-back, or live server testing.

## 9. Overridable mobile design system

Mobile UI is driven by a single semantic spec with Riffet and MD3 as two rendering styles; rules labeled "iOS style" below describe the removed style historically and no longer apply to Android. Beyond the 53 color roles and ANSI tables, custom themes may add an optional `design` object describing typography, component metrics, surfaces, states, and motion. Existing themes require no migration: omitting `design` uses the active style's defaults, keeping canonical JSON and `revision` unchanged for unextended themes.

### 9.1 Layers and override precedence

1. The user's chosen interface style determines component structure and defaults (`riffet` or `material3`).
2. Theme `palette` supplies colors; `design.tokens` supplies shared design overrides.
3. `design.styles.riffet` or `design.styles.material3` overrides individual fields for the active style.
4. System and device accessibility settings apply last: font scale, reduced motion, available screen bounds, and safe areas.

Overrides merge at leaf fields—for instance, setting `size` on shared `body` and `weight` on Riffet `body` preserves `size`. Minimum line-height floors for oversized text, derived spacing, and visual-vs-hit-target rules run after merging. Touch targets stay at least 48dp even when icons shrink. Themes never alter business actions, permission prompts, menu callbacks, message ordering, server state, touch thresholds, or retry intervals.

Resolved tokens are immutable values scoped to Composition rather than global mutable singletons, recomposing when theme, light/dark mode, or style changes. Gestures and async callbacks capture that instance so another window's style cannot affect an active animation.

### 9.2 Spec coverage

| Layer | Semantic spec | Consumers |
|---|---|---|
| Page | Plain/grouped background, max content width, page insets, header spacing, sidebar width, safe areas | Page containers, Home, Settings, lists, sessions, files, stats, terminal |
| Typography | Page title, bar title, body, secondary text, labels, buttons, inputs, segmented controls, menus, dialogs, code | `LocalRiffetTypography`; Material Typography mirrors it, and message Markdown reads the active theme |
| Components | Row height, icon slot, visual icon size, tap target, radii, input/switch/slider/dialog/menu/navigation metrics | `LocalInterfaceStyle.metrics`; read uniformly by shared controls |
| Surfaces & states | Page, card, overlay, input, navigation, scrim, primary/secondary actions, pressed, selected, disabled, focus, hairlines, shadows | `LocalRiffetSurfaces`; `palette` continues controlling body, danger, warning, diff, and content colors |
| Action feedback | Primary/secondary/destructive actions, press, focus, selection, disabled, expand, back, dismiss | Shared controls and existing business callbacks; themes never run arbitrary code |
| Motion | Fade, expand, spatial movement, page enter/exit, drag release, press opacity, backdrop shift, scrim | `LocalRiffetMotion`; respects OS animation scale without multiplying twice |
| Appearance variants | Settings icons `plain`/`tonal`, navigation `flat`/`floating`, home tabs `underline`/`segmented`, secondary buttons `plain`/`tinted` | Style supplies defaults; themes may override selectively |

Determinate progress, ANSI, syntax highlighting, and diff add/remove continue carrying data semantics via dedicated roles rather than decorative highlights. System permission dialogs, system file pickers, and keyboards remain Android-managed.

### 9.3 Default design decisions

- iOS used 16sp body, 13sp secondary text, compact bar titles, and 15sp roles for secondary buttons and segmented controls, reserving large titles for collapsible pages.
- iOS Home used a compact segmented control for the two session targets, keeping quick-session modes and model entry visually light while preserving an independent surface for the input pill.
- Both styles default to monochrome bare icons in Settings, with `tonal` adding colored backing plates; icon packs control glyph geometry while style and theme control size, color, and plate.
- iOS navigation defaulted to a floating appearance with translucent surfaces, thin borders, and soft shadows on bottom navigation and standalone actions, without wrapping headers into full-width floating cards.
- Send button visible circle defaults to 36dp with at least a 48dp hit target. Theme accent focuses on primary actions and active selections while keeping secondary actions lightweight.
- MD3 keeps Material widget structure, ripples, Material selection, and dialog layout while receiving theme overrides through the same semantic layer.
- Current floating materials use Compose translucent surfaces and shadows rather than claiming Apple-native Liquid Glass refraction.

Design references include Apple's [Typography](https://developer.apple.com/design/human-interface-guidelines/typography), [Materials](https://developer.apple.com/design/human-interface-guidelines/materials), [Segmented controls](https://developer.apple.com/design/human-interface-guidelines/segmented-controls), and [WWDC26 branding and platform guidance](https://developer.apple.com/videos/play/wwdc2026/251/). Those inform component roles; exact dp/sp measurements on Android are Riffet's own design choices rather than promises of Apple system metrics.

### 9.4 Theme format and extensions

Add the optional `design` field to a full `CustomTheme` JSON while keeping `palette`, `ansi`, `id`, and `name` under the original contract:

~~~json
{
  "design": {
    "version": 1,
    "tokens": {
      "typography": {
        "body": { "size": 16, "lineHeight": 24 },
        "buttonSmall": { "size": 14, "weight": 500 },
        "mono": { "family": "mono" }
      },
      "dimensions": { "pageInset": 20, "groupRadius": 18, "menuRadius": 20 },
      "motion": { "short": 180, "spatialDamping": 1, "pageEnter": 320 },
      "colors": {
        "light": { "navigation": "#ffffffef", "primaryAction": "#375fb5" },
        "dark": { "navigation": "#202b3aef", "primaryAction": "#739df2" }
      }
    },
    "styles": {
      "riffet": {
        "typography": { "body": { "weight": 400 } },
        "variants": { "settingsIcons": "plain", "navigation": "floating" }
      },
      "material3": {
        "variants": { "settingsIcons": "tonal", "homeTabs": "underline" }
      }
    }
  }
}
~~~

Version 1 defines 19 typography roles, 51 dimension keys, 19 surface color keys, 18 motion keys, and 4 appearance variants. The authoritative allowlist, units, and bounds live in `packages/contracts/src/theme-design.ts`, matched by `apps/mobile/contracts/src/commonMain/kotlin/riffet/contracts/ThemeDesign.kt`. Font `family` accepts portable aliases (`system`, `sans`, `serif`, `mono`) and does not download font files. Omitted fields inherit defaults; unknown keys, invalid enums, numeric strings, non-finite numbers, out-of-range values, and explicit `null` are rejected.

Theme saving, import/export, duplication, plugin palettes, and caching follow the existing `CustomTheme` pipeline. Web's palette editor preserves `design` across color edits; advanced `design` fields are authored in theme JSON rather than adding a full-parameter form editor. Web preserves the fields without turning mobile component dimensions into Web CSS—each client interprets the rendering specs it supports.

### 9.5 Constraints for future components

New pages pick existing page containers and shared components before selecting semantic roles. Regular text must not invent ad-hoc font sizes, buttons must not depend directly on body text size, regular surfaces must not hardcode light/dark colors, and animations read `LocalRiffetMotion`. Adding a new visual capability requires adding the contract key, defaults for both styles, runtime mapping, and real consumers before updating pages; unconsumed theme fields are never shipped as implemented features. Chart coordinates, data proportions, and business timers never reuse decorative dimensions.

### 9.6 Verification boundaries for this pass

Contract checks reused core tests: TypeScript typecheck and 35 theme/appearance/share tests passed, and 16 Kotlin `contracts` JVM tests passed, covering legacy theme invariance, `design` round-trips, invalid field rejection, and save/import paths. No repository UI tests were added for UI-only changes.

Temporary off-screen JVM Compose previews rendered MD3/iOS, light/dark, and default/custom themes across Home, Settings, shared controls, pickers, dialogs, menus, and dual sidebars, plus narrow 320dp / 1.6× font checks before and after scrolling. Custom samples exercised typography, colors, dimensions, and style variants, plus `groupInset=0` pickers, enforcing derived padding floors, narrow sidebar widths, avatar inner spacing, and zero-duration loop animations. Large titles inside containers with page insets avoid duplicating horizontal padding and allow two lines.

Home previews were not wired to a live server catalog and do not replace full model/mode combination acceptance, nor do off-screen previews replace Android real-device keyboard, gesture, safe-area, and performance verification.

### 9.7 Material default hierarchy and component semantics

The shared semantic layer preserves Material shape roles; §9.8 defines unified defaults when Android UI consumes those roles directly, while explicit theme radii still override matching roles. Material Typography keeps the full `display`, `headline`, `title`, and `label` hierarchy, leaving unconfigured roles at defaults. Text fields use transparent backgrounds with outline borders while regular containers stay neutral; `selected` represents selection state only and must not map to `surfaceContainerHighest` (which gave off switches a selected-looking fill).

MD3 buttons separate a 40dp visible surface from at least a 48dp hit target, both scaling up if a theme increases `controlHeight`. Regular icons are 24dp with a 64dp icon-only bottom bar; iOS kept 22dp icons and a 56dp bottom bar rather than mechanically adopting the 80dp labeled-tab height. Both Material drawers share neutral grouped surfaces with `groupRadius` outer corners, and menus use `menuRadius`, both overridable by theme. The iOS floating bottom bar kept outer page padding with three icon-only destinations dividing pill width evenly, inset active backgrounds inside the shell, and no screen-wide divider across the top of the floating shell.

Re-verification re-rendered both styles, light/dark, and custom themes across all three bottom-bar active positions, scrolled controls, and real Settings subpages, plus 320dp / 1.6× font Home, Settings, dialogs, menus, and bottom bars against Compose Material3 1.9.0 without mistakenly applying labeled-bar heights to icon-only navigation.

Settings home uses a compact top bar with log actions placed below descriptions so large buttons do not squeeze labels. iOS send settings used left labels with up to two-line trailing summaries; pickers must mount at window scope so scrims cover top and bottom bars rather than staying inside page viewports. MD icon-only bottom bars widen and heighten the active container while keeping normal icon size.

MD model triggers use borderless filled chips across resting, loading, error, and disabled states without restoring default borders. Flat bottom bar surfaces extend into the system gesture area, while floating bottom bars keep page background around the outside; sidebars never reuse the bottom bar's accent surface.

### 9.8 Android component shape and size roles

Material full-row selection backgrounds (menus, pickers, sidebar items, and bottom navigation) read `rowRadius` (default 12dp); search fields and regular buttons read `controlRadius` (default 12dp); sheets and dialogs read `groupRadius` (default 20dp). The 8dp `selectionRadius` applies only to small active surfaces such as segmented thumbs, never full-row selections. `MaterialTheme.shapes` is always built from resolved size roles rather than falling back to library defaults when uncustomized, and Material bottom navigation selection backgrounds are drawn by shared components so fixed library pill shapes cannot bypass roles. Explicit theme overrides still apply per role.

Shared Android UI selects corner radii by component tier within style defaults: Material 3 uses 20dp for large containers, 12dp for medium controls, and 8dp for small selections; iOS style used 12dp for groups/sidebars, 14dp for composer cards, 10dp for controls/menus, 8dp for list rows, and 6dp for small selections. Large containers cover dialogs, bottom sheets, sidebars, settings groups, composer cards, and floating bottom bars; medium controls cover search fields, filter chips, tool rows, regular list rows, and buttons; small selections cover segmented thumbs (menu and picker full-row selections follow regular list rows). Circular avatars, send buttons, switch thumbs, and thin progress bars stay circular. The corresponding theme roles are `groupRadius` / `composerRadius`, `controlRadius` / `rowRadius` / `menuRadius`, and `selectionRadius`, honoring explicit theme overrides.

Horizontal page margins use `pageInset`, card interiors use `groupInset`, and control interiors use `controlInset` and `inputInset`. Minimum hit height for list and settings items follows `controlHeight` (≥ 48dp); consecutive tool rows in timelines separately use a 36dp visible row height without shrinking regular buttons or settings rows. Adjacent rows inside a tool group have zero spacing, while readable items keep `rowPadding` and session spacing settings. Composer cards always reserve space for the model and send row first, scrolling long drafts internally up to `composerMaxHeight` minus the bottom action row.

### 9.9 Android hairlines, type scale, and spacing

Dividers in regular lists, settings groups, drawer edges, and reading content use `hairline` color and `hairlineWidth` (default 1dp); static container borders use the same width, while focus uses `focus` color and `focusWidth` (default 2dp). Button presses use background feedback with no extra borders outside focus and clear content boundaries. Chart lines, progress indicators, and terminal glyphs set stroke width for data legibility rather than container dividers.

The three root pages and drill-down top bars share `barTitle` from the active style's top-bar scale (`material3` uses 22sp Medium; see [android.md](design/system/android.md) §2.1), without extra bolding on the tasks page title. Session titles use `headline`, body and setting rows use `body`, group headers use `footnote` in secondary text color, and timestamps/metadata use `caption`. Only search matches, status, and active selections emphasize via color or local weight rather than bolding every heading level.

Task page outer margins follow `pageInset`, group and row padding follow `rowPadding`, and small controls with adjacent icons derive from `controlInset` instead of creating a second fixed-pixel rhythm. Themes may override these roles, with tap targets still protected by `controlHeight`.

## 10. Extended Android styles and icons (2026-11-08)

> Historical record. Current built-in icons and plugin rules are in §7.5. Since 2026-11-26, Android retains only `riffet` and `material3`; `expressive`, `miuix`, `fluent`, `ios`, and the `miuix-ui` dependency described in this section have been removed ([DECISIONS.md](design/DECISIONS.md), 2026-11-26).

Interface styles added `expressive`, `miuix`, and `fluent` alongside `material3` and `ios` for five total choices. Style selection and the AMOLED switch remained device preferences (`display.interface-style` and `display.amoled`); switching preserved navigation stacks without modifying palette IDs, icon picks, or typography preferences. The Miuix theme wrapper stayed mounted in a fixed composition slot, activating its touch and scroll feedback only under that style so conditional wrapping would not destroy internal `remember` state on switch.

| Style | Components and default appearance |
|---|---|
| Material 3 Expressive | Reused Material controls with floating navigation, larger active surfaces and radii, bouncier spatial springs in shared motion tokens, and unchanged body density |
| Miuix | Pinned official Compose Multiplatform `miuix-ui` 0.9.4 for buttons, switches, checkboxes, radios, inputs, and sliders; shared semantic components for groups, navigation, sheets, and compact pickers mapped to Miuix colors |
| Fluent | Tuned shared components against Fluent Android guidelines: neutral overlays, small radii, outlined secondary buttons, thin-track switches, underlined inputs, and top-bar selection indicators without adding an Android-only widget library |

Because `MotionScheme` and Expressive theme overloads in Compose Material3 1.9.0 were internal APIs, Expressive was implemented as a Riffet shape and motion preset without calling internal APIs or upgrading Compose. Miuix 0.9.4 required Kotlin 2.4.20 and Compose Foundation 1.12.0 (matching the project), and shipped Java 21 bytecode (major 65) for Android/desktop, moving mobile JVM CI and local mobile builds/JVM UI runs to JDK 21+ while keeping the app's JVM 17 target and Android `minSdk` 26 unchanged. Android D8 builds and desktop off-screen rendering verified compatibility across UI modules only, excluding glass, blur, window, and extra navigation modules.

AMOLED applied only in dark mode while preserving the active theme's accent, body text, and ANSI table: pages, grouped pages, sidebars, and terminal backgrounds turned pure black, cards and overlays kept dark gray tiers, and pure black overrode custom theme background `design` colors while leaving other `design` roles in normal precedence.

Four icon packs added 79 functional mappings each while keeping brand and Agent marks unchanged:

| Icon pack | Pinned resource version | Source and license |
|---|---|---|
| Fluent | `@fluentui/svg-icons` 1.1.345 | [Microsoft](https://github.com/microsoft/fluentui-system-icons), MIT; Regular, Filled for selected items |
| Octicons | `@primer/octicons` 19.42.0 | [GitHub](https://github.com/primer/octicons), MIT; 24px preferred, keeping 16px viewports where 24px was absent |
| Material Design Icons | `@mdi/svg` 7.4.47 | [Pictogrammers](https://github.com/Templarian/MaterialDesign), Apache-2.0 or upstream icon licenses; Outline preferred when available |
| Remix Icon | `remixicon` 4.6.0 | [Remix Design](https://github.com/Remix-Design/RemixIcon), pinned historical Apache-2.0 release rather than updating to the 2026 custom license |

Gaps were filled with close official icons from the same library (e.g., Octicons `Plug` for `Puzzle`), preserving original paths, converting SVG primitives and viewports in the generator, and bundling licenses as Compose resources inside the APK.

The theme design contract allowed all five style IDs while keeping legacy theme structure and `revision` unchanged; the server normalized, sorted, and persisted style overrides under the same contract read by Kotlin, still rejecting unknown IDs.

Only three style names, four icon pack names, the AMOLED switch label, and "Applies in dark mode only" were added as user-visible strings; style descriptions were omitted from lists and the storage note was shortened to "Saved on this device only".

## 11. Android shared component layout review (2026-11-08)

This pass fixed New session, the model picker sheet, and their shared components across four issues: text actions inheriting secondary button fills, tap targets doubling as visual backgrounds, titles overlapping long subtitles, and non-Material branches routing Miuix into iOS layout. Fixes landed in shared buttons, pickers, menus, sheet headers, top bars, bottom bars, and dialogs reused by feature pages.

Tap height remained protected by `controlHeight` (default ≥ 48dp), with visible surfaces defaulting to 40dp for regular buttons and 32dp for inline model/folder/picker selectors—both derived from `controlHeight` without adding theme contract fields. Visible surfaces grow with text and theme overrides rather than clipping large fonts at fixed heights. Back, close, attachment, and top-bar icons stayed plain icon actions without permanent filled circles. Bottom bar cells handled full-tile selection while drawing the active background only around the icon.

| Style | Inline selector | Lists and navigation |
|---|---|---|
| Material 3 | Compact tonal fill | Rounded selected row, compact bottom-bar active pill |
| Expressive | Rounded tonal fill | Separated segmented buttons, floating bottom bar with rounded active pill |
| Miuix | Neutral fill | Filled selected row with checkmark, flat bottom bar with active dot |
| Fluent | Neutral outline | Thin dividers, left indicator on selected rows, top indicator on bottom bar |
| iOS | Borderless accent action | Grouped dividers, checkmarks, floating bottom bar |

Sheet titles, back buttons, and close buttons used sequential layout on one row, with up to two lines of long subtitles placed below; drill-down top bars followed the same rule. The floating bottom bar preference stopped turning top bars into floating panels. Dialog action slots supported multiple buttons: Miuix and Fluent wrapped actions when needed, and iOS stacked short alerts vertically so three unsaved-changes actions never overlapped inside a `Box`, with each Miuix action painting its own background without bridging gaps between tap targets.

Verification used temporary off-screen JVM renders of real `ProjectHome`, `ModelPickerPages`, `ComposerCard`, `ProjectSwitcher`, and shared dialog contents without adding UI tests to the repo. Five styles × 393×853dp light, 320×853dp / 1.6× font light, and 393×853dp dark across New session, models, combined controls, two-action dialogs, and three-action unsaved dialogs produced 75 images; dialogs were additionally bounded to screen width minus 56dp (still not a substitute for Android native window or keyboard testing). Comparison images were saved to output/android-theme-review alongside separate Android APK builds, shared JVM compilation, and diff checks. No product copy was added.

## 12. Android theme resolution and component recipes (2026-11-08)

Style IDs apply only to device preferences, contract override keys, and preset dispatch in `ThemePresets`. Rendering components no longer read `material`, `ios`, `miuix`, `fluent`, or `expressive` identity switches, and the `InterfaceStyle` enum dropped `materialControls`. Theme responsibilities split across four boundaries:

| Boundary | Implementation | Responsibility |
|---|---|---|
| Presets | `ThemePresets.kt` | Centralizes metrics, typography, surfaces, motion defaults, and per-component recipes |
| Resolution | `DesignTokens.kt` | Merges universal defaults, preset, shared tokens, and style-specific tokens, applying size guards and conversions |
| Components | `ComponentRecipes.kt` and shared components | Renders by component backend, presentation, and visual rules while holding interaction state and semantics |
| Installation | `RiffetTheme.kt` | Installs resolved typography, colors, shapes, and feedback without branching on style names |

Buttons, switches, options, inputs, sliders, progress, and navigation choose component backends individually; segmented controls, inline selectors, and navigation indicators choose presentations individually. List grouping, selection surfaces, dividers, and option placement are declared explicitly rather than inferred from a button or input backend, and surface tinting and touch feedback are declared separately. Material and Miuix calls stay behind component adapters while feature pages reuse shared controls; send and question options share unified interaction sources and theme feedback, leaving navigation, drafts, provider choices, and parameters owned by callers rather than presets.

Contract strings for navigation layout, home tabs, settings icons, and secondary buttons convert into internal enums at the resolution boundary without changing wire keys/values, keeping the previous layer's value on unknown strings. Color, typography, dimension, and motion precedence followed the existing contract, motion fallbacks read the same default table as presets, the Miuix wrapper stayed in a fixed composition slot, and AMOLED applied local pure-black overrides after color resolution.

Adding a new style starts by combining existing component recipes and tokens before registering a preset and picker entry, extending component adapters only when existing widgets cannot express new interaction or structure—never adding style ID branches to feature pages or duplicating whole pages.

Shared pickers capped visible height at `min(availableHeightAfterIme * 70%, 640dp)` while wrapping shorter content and covering the entire window with their scrim. The model sheet parameter section capped at 40% of remaining content height after hints with internal scrolling so the model list kept the rest on small screens—a local sheet policy without new server contract fields.

Additional temporary off-screen previews at 393×430dp, 320×430dp / 1.6× font, and 800×1200dp alongside prior light/dark/large-font conditions produced 150 renders of real pages and shared controls (simulating post-keyboard height at 430dp without replacing real-device IME testing). Existing preference persistence and contract tests ran separately without adding UI tests, new dependencies, or user-visible strings.

The project picker moved to `DropdownMenu` using `MenuRecipe`'s 70% / 640dp height cap while wrapping short lists, placing "Choose another folder" after the project menu header and before the project list. Clicking the real `ProjectSwitcher` in off-screen previews across five styles, phone, large font, tablet, 26-item long lists, and 2-item short lists produced 30 renders verifying popup height, wrapping, and item order.

## 13. Android surface materials and implementation (2026-11-08)

Surface materials are independent of interface style, palette, icons, and AMOLED. Device preferences added four tiers—Solid, Frosted, Clear glass, and Liquid glass—with strength 0–1 (default Frosted / 0.5), stored as `display.surface-material` and `display.material-strength`. Since 2026-12-10, the UI labels the slider "Translucency" showing `1 - strength` (stored values, meaning, and existing appearance unchanged), shifting only tint (`±0.16`) while keeping blur, refraction, and lighting fixed at their original 0.5-strength values. Unknown stored values are preserved until changed, non-finite values are never written, and the server theme protocol was not extended.

All tiers use Haze core/blur/glass 2.0.1 aligned with Kotlin 2.4.20 and Compose 1.12.1. `SurfaceMaterial.kt` wraps public APIs and experimental opt-ins without reflection, internal Haze area collections, experimental native window backdrops, or experimental source-sharing; Miuix keeps handling existing controls. Frosted uses one Blur pass; Clear and Liquid standalone surfaces use one Glass pass, while continuous top bars share an edge-free Blur pass. Foreground text and icons draw separately above material backgrounds, interactive distortion affects materials only, reduced-motion settings are respected, and no periodic shader animations run.

| Material | Strategy |
|---|---|
| Solid | Keeps original background and layout without registering sampling sources |
| Frosted | Background blur, theme tint, and fine noise grain |
| Clear glass | Background diffusion with light tint, preserving background depth without distorting background geometry |
| Liquid glass | Edge refraction, specular highlight, and subtle press feedback; reading surfaces increase blur and disable chromatic dispersion |

Typography and control sizes follow resolved component roles; phone navigation uses an independent floating pill while top toolbars, search, and categories share a continuous material. `MaterialSpec` resolves parameters centrally by role: menus, sheets, composer cards, dialogs, and sidebars prioritize legibility, while navigation and standalone small controls permit lighter materials and edge optics. Large sheets use Performance profile; fixed top and bottom bars use Quality (full-resolution sampling, because downsampling makes scrolling thin strokes jump between pixels and flicker), with Frosted using 24dp blur, 1.7 saturation, and 0.52 tint at 50% translucency—just enough blur to obscure text into colored halos for logos and soft gray for monochrome glyphs without washing the bar out to flat page color on 3× displays—and other surfaces use Balanced. Because Haze clamps effect edges by repeating the outermost row, the top bar's upper edge sits on the screen's top edge and would stretch the topmost body line across the header as colored glyphs scroll past; `RiffetPageScaffold` paints that hidden strip in page background color inside the sampling source below the status and top bars (an earlier attempt to oversample beyond top/bottom bounds picked up dark shadows from content adjacent below the bar and transparent black off-screen, and was reverted). Glass `depth` is set to 1 so unblurred background bleed does not dilute blur or refraction. Regular inner containers keep a subtle tint rather than hiding the material shell, while selected, disabled, danger, and focus feedback keep their semantic colors.

### 13.1 Sampling and window boundaries

Sources and consumers are separated by layer. Root windows provide a control-free backdrop source, while task lists and timelines provide independent body sources; covered pages do not register body sources, and source keys follow their list/session lifecycle. Haze records on demand and releases layers when nodes detach.

| Entry | Constraint |
|---|---|
| `RiffetMaterialScope` | Fixed wrapper holding the root source scope without storing navigation or business state |
| `riffetMaterialSource` | Registers with the active scope, recording an opaque base fill to avoid transparent sampling artifacts |
| `RiffetMaterialSourceContent` | Preserves current scope while suppressing material consumption inside the source so it never samples itself |
| `riffetMaterial` | Reads from the nearest scope with an attached source, walking parent scopes when none is present |
| `RiffetMaterialContent` | Creates a child scope for shell content, suppressing duplicate nested materials without leaking child sources into parent shells |
| `RiffetMaterialWindow` | Popup/Dialog entry clearing stale bounds while retaining source scope and parent chain |

Because Haze's `Behind` selection cannot automatically exclude all child sources of a consumer, each source scope maintains its own `HazeState`. Lightweight `Modifier.Node` tracking watches source attach/detach solely to select an active source without inspecting library internals. Window bounds must wrap the modifier composition of the material itself; wrapping only a window's content slot leaves the modifier reading old bounds. Draw the outer shell before entering `Content`, and never push transparent gaps into `Content` (such as the gap between an iOS action sheet's list and its Cancel card).

Coordinates across popups and dialogs are handled by Haze Sources' `Screen` strategy with `ClearWhenUnavailable`: unavailable source pixels clear cleanly, base backgrounds provide fallback, and Haze can apply simplified tint/rim passes without promising pixel-identical degradation across platforms.

### 13.2 Coverage and layout

| Role | Bound surfaces |
|---|---|
| `NAVIGATION` | Bottom bar shell and wide navigation rail; bottom tab bar keeps container material and shadow without an outline |
| `TOP_BAR` | Shared top bars and large-title bars; blur stops cleanly at the bar's bottom edge with no divider line |
| `COMPOSER` | New session and session composer cards |
| `MENU` | All shared `DropdownMenu` surfaces (projects, model entry, session actions) |
| `SHEET` | Shared pickers, split action sheets, native Quick Chat sheets |
| `DIALOG` | Shared confirmation and form dialogs; Solid keeps native Material paths |
| `SIDEBAR` | Left and right drawer shells; inner groups keep tint and boundaries |
| `CONTROL` | Standalone inline selectors and segmented active surfaces; controls already inside a material shell inherit it |

When materials are enabled, Home content extends behind the navigation bar, and task lists/Settings scroll containers add bottom padding so the final item scrolls cleanly above the navigation bar; Solid restores prior spacing. Session input, navigation callbacks, drafts, and provider selection remain managed by their original components. Pickers, project menus, and Quick Chat model/reading areas continue obeying the 70% / 640dp cap with internal parameter scroll limits. Standalone `QuickChatActivity` and device confirmation sheets read the same device material, strength, and AMOLED preferences, falling back cleanly when no backdrop source exists.

### 13.3 Verification and boundaries

Verification reused `DisplaySettingsTest` persistence checks without adding UI display tests. Temporary `ImageComposeScene` previews used visible code/gradient sibling sources across 4 materials × 5 styles × light/dark plus 320dp / 1.6× font and nested `ProjectSwitcher` popups (48 scenes), with distinct colors on parent and child sources to verify scope isolation and cross-window coordinates (saved to output/android-material-review). Shared JVM compilation, Android debug APK build, existing persistence tests, icon generation consistency, 1,199 EN/ZH resource checks, and whitespace diff checks passed. Physical GPU performance and real iOS devices were not tested.

New product strings were limited to "Surface material", "Solid", "Frosted", "Clear glass", "Liquid glass", and "Strength" (no control descriptions; device-local hints reused existing copy).

### 13.4 Glass layout and optical fixes (2026-11-09)

The tasks page header became an overlay: toolbar, search, categories, and offline banners are measured first and applied as top padding on the list. Both list and material extend into consumed status-bar insets, scrolling body content behind the unified header material while excluding foreground controls from the sampling source. Solid keeps scrolling search and categories, and inner toolbar backgrounds stay transparent without style dividers.

With materials enabled, phone bottom navigation uses a centered pill showing body content outside and under the gesture bar, with active items adding a light tint; navigation size is no longer dictated by one style's rectangular panel, while wide screens keep the navigation rail.

Continuous headers resolve blur and color response per material to protect foreground text without rectangular refraction borders, specular rims, or edge shadows; header material stops at the bar's bottom edge while body content continues sampling behind it. Standalone surfaces at default 0.5 strength use 12dp blur without geometric distortion for Clear glass, and 2.75dp blur, 0.775 edge refraction intensity, 40dp displacement, and 0.76 crisp refraction detail for Liquid glass (Haze clamps displacement to actual bounds, and reading surfaces keep stronger blur and tint).

Android 35 emulator checks against an isolated local server and empty test session covered list scroll, search input, enlarged fonts, and tablet two-pane layout without sending model messages. JVM/Android builds passed alongside four temporary material/nested-window previews (output/android-glass-review), without adding maintained UI tests or verifying OEM GPUs / older Android refraction. No new user-visible strings were added.

### 13.5 Unified fixed top and bottom bars (2026-11-09)

`RiffetPageScaffold` centrally measures fixed headers, footers, and body content, applying body padding inside existing scroll containers. Fixed bars and sampled body layers sit as siblings, with shared layout handling status-bar, gesture-area, and continuous bottom-bar scrims. Material scopes remain mounted so toggling between Solid and glass changes only modifiers and parameters without recreating timelines, scroll positions, or drafts; inactive pages keep identical measurement geometry without registering body sources.

Body sources sit at `zIndex = 1` over root backdrop `0`. Body consumers filter explicitly on `zIndex < 1` while Haze `Behind` avoids sampling ancestor sources themselves: body Composers/selectors sample the root backdrop, fixed sibling bars sample body and backdrop, and dialogs sample the nearest active body. `RiffetMaterialRecordedContent` keeps materials on body controls while suppressing duplicate body source registration rather than disabling inner materials across an entire page.

| Continuous fixed bar at default 0.5 strength | Blur | Light tint | Saturation | Fine grain |
|---|---|---|---|---|
| Frosted | 30dp | 0.59 | 1.0 | Yes |
| Clear glass | 17dp | 0.38 | 1.03 | No |
| Liquid glass | 12dp | 0.34 | 1.22 | No |

Continuous bars preserve color and diffusion differences, while standalone pills, menus, and dialogs use full edge refraction. Continuous bottom bars fade across their top 16dp edge. Phone navigation shows icons only with accessibility descriptions intact; equal-width slots inset active surfaces by 4dp on all sides as concentric pills with horizontally centered lighting.

| Integration entry | Fixed regions |
|---|---|
| `ScrollablePage` | Top bars on Settings home, all Settings routes, and shared scrollable pages |
| `ProjectHome` | New session header and mode tabs |
| `SessionList` | Tasks header, search, filters, and offline banner |
| `SessionScreen` / `SubagentScreen` | Session header and pinned status; full session input dock |
| `StatsScreen` | Stats header, filters, and stat categories |
| `DownloadsScreen` | Downloads header, banner, and summary |
| `FilePageChrome` | File header, path/favorite/search form/preview options; bottom code line-count bar |
| `TerminalScreen` / `TerminalBenchScreen` | Terminal header, connection info, and diagnostics; bottom terminal input and shortcuts bar |
| `QuickChatSheet` session branch | Sheet header and composer without re-expanding Activity system insets |

Terminals paint full background colors first and measure grids inside safe areas without stretching protocol rows/columns behind glass. Image and native HTML readers keep safe reading insets without promising sampling of native WebView pixels or other apps' windows.

Verification passed shared JVM/Android builds, 6 Settings search previews, and 4 Quick Chat height previews. Android 35 emulator checks covered tasks/Settings scroll, left/right tab selection shapes, New session controls, session composer, and keyboard without sending model messages (output/android-fixed-chrome-review), adding no maintained UI tests or strings; physical GPUs, native WebViews, and all terminal/foldable postures were not exhaustively tested.

### 13.6 Composer area, material entry, and page-transition sampling (2026-11-09)

Session details pair a glass bottom tray with a solid editing surface: the tray samples body content while the rounded editor uses theme `floating` color to mask scrolling text underneath—regular 12% inner group fills left text silhouettes visible along the tray's top fade even at 78% opacity, so the editor keeps a full opaque fill. Empty unfocused drafts keep the original compact height, thin border, and fill, expanding model/action rows and strengthening the border on focus; existing drafts, attachments, or quotes stay expanded. The editor uses its own compact chrome rather than stacking Material input min-heights and padding.

Material selection and strength live together under Interface style, leaving the Theme page for palettes and backgrounds. Settings and SessionList share `RiffetSearchField` with a solid search surface unaffected by parent material boundaries, receiving horizontal spacing from callers; `appearance.material` keeps its search ID and jumps to Interface style.

In-body material controls explicitly use `HazeSourceSelection.Behind.where { zIndex < 1f }` to sample `wallpaper0` only. When a departing page removes its `body1` source during fade-out, sampling never widens to the entering page, while fixed bars continue sampling active `body1`. `ClearWhenUnavailable` remains active without retaining stale pixels or delaying mount.

Verification covered JVM/Android builds, 6 Settings search/jump scenarios, 12 composer previews (3 materials × unfocused/focused/multi-line/1.6× font with high-contrast red/blue body text), and Android 35 emulator recordings of blur/keyboard, both search fields, and repeated tab switches against an isolated server with no model requests (output/android-composer-review). Physical GPUs, OEM rendering, new product strings, and maintained UI tests were out of scope.

### 13.7 Floating composer island layout (2026-11-09)

The session composer switched to a floating layout matching the bottom tab bar: at least 24dp horizontal margin and 12dp safe-area bottom inset, keeping a 48dp compact height when empty and unfocused. The input reuses `floatingShadow` with no persistent or focus border, expressing focus through cursor, expanded action row, and slightly deeper shadow.

`RiffetPageScaffold`'s `floatingBottomBar` disables only the continuous bar material while keeping bottom measurement and system-bar inset math intact so body content passes around the island, whose inner editor retains full theme fill. Session details and Quick Chat's transcript branch both use the floating footer (removing duplicate outer Composer spacing in Quick Chat), while shared `ComposerCard` keeps per-style corner radii, font sizes, and input dimensions with no new style ID branches.

Verification covered shared JVM/Android builds, 12 compact/focused/multi-line/large-font previews across 3 materials (output/android-composer-island-review), and existing Quick Chat phone/tablet height previews without repeating device IME tests or adding strings.

### 13.8 Unified material for composer island and bottom tabs (2026-11-09)

The floating bottom slot switched to `RiffetMaterialWindow` so the composer island consumes the active body source directly, while continuous bottom bars remain on `RiffetMaterialContent`. Previously the floating container inherited `SURFACE` with an opaque fill, bypassing Haze passes; removing that obstruction enabled real material rendering.

`COMPOSER` reuses the `NAVIGATION` optical role in the material engine—sharing base color, blur, tint, refraction, specular highlight, and top-centered lighting instead of maintaining a separate reading recipe—while Solid mode retains its original fill and §13.7 margins, borderless style, and compact unfocused height.

| Base parameters at 0.5 strength, light mode (before contrast floor) | Blur radius | Base tint alpha |
|---|---|---|
| Frosted | 21dp | 0.58 |
| Glass | 12dp | 0.24 |
| Liquid glass | 2.75dp | 0.13 |

15 temporary previews compared real `ComposerCard` and `RiffetTabBar` over matching horizontal color bands across compact, focused, multi-line, and large-font states (output/android-composer-material-review), verified by JVM rendering and Android build without physical GPU or live IME checks.

### 13.9 Pre-commit holistic review (2026-11-09)

Review fixed two issues: insufficient foreground contrast on the composer island and bottom tabs under light themes over dark backgrounds, and saved list indices shifting to a different session after moving Search/Filter into the fixed tasks header.

The material engine now enforces shared minimum tint floors across both islands across the full luminance range between black and white backdrop endpoints, targeting 4.5:1 for regular foregrounds and 3:1 for accented active icons over their selection layer, while input placeholders and inactive icons use stronger theme foregrounds. Blur, refraction, and lighting remain unchanged without adding solid blockers; soft theme foregrounds may require higher tint ratios, and inherently low-contrast custom themes still need palette adjustments.

The tasks page preserves `LazyColumn` keys and indices for search and filter slots, rendering zero-height placeholders in fixed-header mode so switching materials does not shift restored scroll positions.

Asset cache scoping, asset downloads, font preflight, settings persistence, contracts, lifecycles, and foldable windows were reviewed. Core tests, type/generation checks, and temporary previews passed without adding maintained UI tests: 9 JVM settings persistence/theme contract cases, 7 theme service cases, TypeScript, icon/theme generation, EN/ZH resource checks, 9 updated material comparisons, 6 search-jump scenes, 4 Quick Chat phone/tablet height scenes, and Android APK builds passed. Android 35 isolated emulator checks verified glass → solid → glass toggling three times with preserved scroll anchors, compact composer spacing above the software keyboard, and New session controls without sending model requests (output/android-theme-final-review, uncommitted). Physical GPUs, OEM foldables, and all terminal/native WebView combinations were not exhaustively tested on hardware.

## 14. Additional inspirations from BiliPai (2026-11-08)

Research was pinned to `jay3-yy/BiliPai` commit `01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724`. Settings search, Android appearance assets, visual lifecycle gating, and tablet/foldable layouts landed in §15; backup/migration and interruptible predictive back remain future work. No app code was copied.

| Priority | Inspiration | Missing Riffet piece and source reference |
|---|---|---|
| P1 | Settings search and jump-to-control | Previously had category navigation only; search by title, alias, and pinyin and scroll/highlight target controls: [SettingsSearchPolicy](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/feature/settings/SettingsSearchPolicy.kt) |
| P1 | Full Android appearance asset consumption | Font, background, and preset protocols already existed without full Android consumption; reuse existing format for selection, preview, and caching rather than inventing a new skin package: [UiSkinModels](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/core/plugin/skin/UiSkinModels.kt), [UiSkinPackageReader](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/core/plugin/skin/UiSkinPackageReader.kt) |
| P2 | Device-local preference backup & migration | Server backups exist, excluding local interface style, icons, font size, and materials; suited for versioned JSON and selective restore with optional WebDAV later: [WebDavBackupService](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/feature/settings/webdav/WebDavBackupService.kt) |
| P2 | Unified visual-work visibility gate | `LocalPageActive` and reduced-motion existed; unify page visibility, host resumed state, and window focus for decorative animations: [DecorativeAnimationGate](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/core/ui/DecorativeAnimationGate.kt) |
| P2 | Foldables and multi-window context | Width-driven nav rails and two-pane layouts existed; add hinge bounds, fold posture, and multi-window context to avoid spanning hinges: [FoldableDisplayPolicy](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/app/src/main/java/com/android/purebilibili/core/util/FoldableDisplayPolicy.kt) |
| P3 | Interruptible predictive back | `PredictiveBackHandler` existed; improve gesture rejection during enter/settle transitions by stopping animation and capturing anchors: [NavPredictiveBackDriver](https://github.com/jay3-yy/BiliPai/blob/01712e7d7ff7cc5e9ff2b1b39eccf9fb8450d724/miuix-navigation/src/main/java/top/yukonga/miuix/kmp/nav/gesture/NavPredictiveBackDriver.kt) |

## 15. Settings search, appearance assets, and adaptive windows (2026-11-09)

### 15.1 Settings search and jump-to-control

`SettingsSearch.kt` maintains a local catalog currently containing 17 categories and 46 control/group targets using stable IDs, categories, resource titles, and Chinese/English/pinyin/initial aliases without mounting remote configuration pages. Results navigate into `SettingsPageRoute`, bringing shared `SettingsGroup`/`SettingsRow` and explicit font-size anchors into view and highlighting them for 2.2 seconds after layout. Selecting a result never mutates settings or triggers control actions, and navigating back retains the query. Unavailable platform entries and absent appearance providers are omitted, and dynamic models, extension instances, and device names are excluded.

### 15.2 Android appearance assets

Reuses `AppearanceCatalog`, `AppearanceAsset`, and the existing preset format with no new skin package or server protocol. Locally stores `preset` / `palette` / `uiFont` / `monoFont` / `background` in precedence order (host default → preset → individual override), where `default` restores the host default. Picking a preset clears prior individual overrides; disabling a plugin or missing assets affects only the resolved value without deleting selections. Choosing a built-in theme sets only the plugin palette slot to `default`, keeping fonts and backgrounds active.

Main UI, Quick Chat, and device confirmation share preferences scoped by SHA-256 of server origin and auth identity without storing plaintext credentials (unauthenticated dev servers use an `anonymous` scope). Catalog caching reuses `LocalFiles` / `IconPackCache`, while assets use Android's private `no-backup` directory. Path, declared size, content hash, and decode bounds are checked before use, replacing caches atomically up to a 128 MiB disk cap. Corrupted or failed assets display a failure category and fall back to defaults; catalog refresh errors retain cached catalogs and loaded assets.

Catalog, palette, both fonts, and background load independently and reload only when effective payloads change or on explicit refresh (changing palettes never clears fonts). Each slot tracks its request owner so stale or canceled responses cannot overwrite newer state. Fonts apply across shared typography roles, native Material scales, Markdown/code, and terminals (falling back to JetBrains Mono when no monospace plugin font is selected). Backgrounds sit behind body content respecting `cover`/`tile`/`opacity` and enter material backdrop sampling without adding touch or accessibility targets.

Current font assets are WOFF2. Android decodes them to TTF via `io.github.khoben.woff2-android:decoder:0.0.3` using file APIs only, preflighting 16 MiB input, 32 MiB unpacked/transformed family stream, and Brotli window ≤ 22 before validating decoded TTF files. Published AARs cover all four Android ABIs with 16 KiB-aligned 64-bit ELFs, bundling wrapper, Google WOFF2, and Brotli licenses. Android 29+ merges weights and cmap subsets via native `CustomFallbackBuilder` while keeping system CJK fallback; Android 26–28 uses Compose file font families (subject to old platform parser limits on multi-subset same-weight fonts). Official iOS UI is SwiftUI, so asset consumption in this section applies to Android only.

### 15.3 Visual work lifecycle

`RiffetVisualWorkScope` installs host lifecycle tracking, and `visualWorkActive` combines `RESUMED`, window focus, `LocalPageActive`, and visible bounds; decorative loops also check OS reduced-motion settings. `VisualWorkVisibility` updates from clipped window layout bounds, pausing avatar spinners, work pulses, loading animations, and timer loops once scrolled out of `Lazy` viewports, reading the live clock when returning to view while keeping static states and timers legible under reduced motion. This layer controls UI work only and never alters connections, background tasks, message sending, or navigation lifecycles.

### 15.4 Tablet, split screen, and physical hinges

Tablets and small windows lay out by current window size using `MOBILE_ADAPTIVE` thresholds: window width determines persistent vs. overlay sidebars, Settings uses modal sheets, and tablets anchor pickers to triggering controls. Layout, dimensions, and current status are documented in [mobile.md](design/system/mobile.md#910-平板折叠屏与小窗) §9.10 and §7.5.

AndroidX WindowManager collects `FoldingFeature` during Activity `STARTED` state. Unfolded devices lay out by window width; book posture places the navigation bar on the left half and the session on the right half (confining detail sheets and scrims to the right half); tabletop posture places the transcript on the top half and the composer, docked cards, and keyboard on the bottom half (collapsing docked cards to title and action buttons when bottom height is tight), while other pages render in the top half and menus, pickers, and confirmations position within their source pane.

Layout changes preserve session and edit state, anchoring scroll position to the first visible message. Persistent rails collapse when space shrinks, left overlay drawers close on shrink, anchored pickers fall back to bottom sheets on smaller windows while staying on the current page, and small-window root views show pending and running sessions.

### 15.5 Verification for that pass

The following records the 2026-11-09 legacy layout verification; current specs are in §15.4.

Shared JVM compile, Android APK build, and 5 core `DisplaySettingsTest` checks passed; 1,210 EN/ZH string keys, icon/license generation consistency, and whitespace diff checks passed. Temporary interactive `SettingsScreen` checks covered Chinese, English, pinyin, initials, and 320dp / 1.6× font jumps while preserving queries on return. Thirteen adaptive component previews across tablet, book, and tabletop checked pane bounds, focus/page gates, non-duplicate dismiss on unmount, and 840/900dp thresholds, plus 4 Quick Chat closed/model-sheet checks (597dp phone, 630dp tablet with handle, within 70% / 640dp). No maintained UI display tests were added.

An Android 35 arm64 emulator paired live and selected the official Paper & Ink preset, decoding two Inter WOFF2 files into 168,916-byte and 286,744-byte TTFs and applying Inter, paper grain, and palette across list/detail tablet panes, retaining fonts, background, and list cache across disconnect and restart (output/android-capabilities-review). OEM foldable extensions, real-device GPU performance, full keyboard/gesture combinations, and Android 26–28 font subsets were not exhaustively tested on hardware.

Added product strings covered search entry/empty state, appearance assets, presets, palettes, UI font, monospace font, background, refresh, and two load-failure notices explaining current default/cache fallback without operation-instruction subtitles.

## 16. Code highlighting styles (2026-11-16)

Code highlighting style is a device-local preference independent of UI palette and light/dark mode. Across all four clients, Theme settings offer "Follow interface theme (`auto`)" plus 9 built-in styles (`intellij`, `github`, `vitesse`, `one`, `catppuccin`, `solarized`, `rose-pine`, `everforest`, `monochrome`), each with light and dark halves; specific token roles and paper-background blending rules are in [foundations.md](design/system/foundations.md) §1.1.

- **Single source**: contracts live in `packages/contracts/src/code-theme.ts` (14 syntax color roles and `auto` mapping rules) and palettes in `scripts/code-themes.ts`, generated by `pnpm gen:theme` into Web CSS (`code-themes` markers in `apps/web/src/styles/index.css`), `apps/web/src/lib/code-themes.generated.ts`, Android `RiffetTheme.kt`, and Mac/iOS `RiffetTheme.swift`.
- **`auto` mapping**: custom themes or plugin palettes carrying their own `syntax` use it first; `pencil` maps to `monochrome`, while all other built-in UI themes and custom themes without `syntax` map to `intellij`.
- **User customization and import**: `CustomTheme` supports optional `syntax: { light, dark }` (each containing 14 role colors plus `commentItalic`, validated and normalized in `packages/contracts/src/theme.ts`, preserving existing `revision` when omitted). Web (`ThemeEditor.tsx`) and macOS (`ThemeEditorView.swift`) editors support applying built-in presets, editing all 14 colors and italic comments individually, and importing community VS Code / TextMate JSON(C) themes automatically mapped to the 14 roles. Android and iOS pickers consume custom code styles synced with the theme library.
- **Per-client storage**: Web uses `riffet.display` (`codeTheme`), macOS uses `UserDefaults["riffet.code-theme"]`, Android uses `DisplaySettings` (`display.code-theme`), and iOS uses `UserDefaults["riffet.ios.code-theme"]`.
