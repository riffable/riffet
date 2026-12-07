/**
 * The mobile interface styles' default values (docs/design/system/foundations.md §11; docs/THEMES.md
 * §8–9): sizes, radii and floating shadows in dp, motion in ms and spring terms, and the iPhone app's
 * type scale. Their one definition: `pnpm gen:tokens` writes the Android styles' into Kotlin and the
 * iPhone's own (`MOBILE_IPHONE_DIMENSIONS`, `MOBILE_SHARED_MOTION`, `MOBILE_IOS_TEXT`) into the iPhone app (docs/IOS.md). A theme's `design` may still override any of
 * them within `THEME_DIMENSION_BOUNDS` / `THEME_MOTION_BOUNDS`. Component recipes (which component a
 * style draws) stay in `ThemePresets.kt`: they are code, not values.
 */
import type { ThemeDimension, ThemeMotion } from './theme-design.js';

type Dimensions = Record<ThemeDimension, number>;
type Motion = Record<ThemeMotion, number>;

/** Every style starts from these. */
export const MOBILE_BASE_DIMENSIONS: Dimensions = {
  pageInset: 16, groupInset: 16, sectionGap: 20, rowPadding: 16, rowHeight: 52, rowSubtitleHeight: 64,
  iconSize: 24, smallIconSize: 18, iconSlot: 30, iconTileRadius: 8, controlHeight: 48, controlInset: 12,
  groupRadius: 20, menuRadius: 12, controlRadius: 12, rowRadius: 12, selectionRadius: 8, composerRadius: 20,
  barHeight: 64, tabBarHeight: 64, tabBarInset: 0, tabBarBottomInset: 0, drawerWidth: 304, drawerMinGap: 56,
  menuMinWidth: 200, menuMaxWidth: 360, menuRowHeight: 48, menuGroupGap: 8, hairlineWidth: 1, focusWidth: 2,
  alertWidth: 280, sheetMaxWidth: 560, dialogInset: 24, inputMinHeight: 48, inputInset: 12, segmentedHeight: 40,
  switchWidth: 50, switchHeight: 30, switchThumbSize: 26, sliderTrackHeight: 16, sliderThumbSize: 28,
  sendButtonSize: 40, composerMinHeight: 96, composerMaxHeight: 240,
  floatingShadowRadius: 6, floatingShadowLiftedRadius: 12, floatingShadowOffset: 2, floatingShadowSpread: 0,
  buttonIconSize: 20, contentMaxWidth: 840, pageTitleGap: 16,
};

/** The Android styles' changes to the base; material3 has none. */
export const MOBILE_STYLE_DIMENSIONS = {
  // Riffet (docs/design/system/android.md §10): the web's four radius tiers scaled for touch, lighter
  // icons beside regular-weight rows, and one wide soft downward shadow (no spread) under the things that float.
  // Rows follow the phone baseline (mobile.md §3): 48 for one line, 60 for two (15/20, 2, 13/18, 10 above and below).
  riffet: {
    rowHeight: 48, rowSubtitleHeight: 60, iconSize: 22, smallIconSize: 16, buttonIconSize: 18, iconSlot: 28, sectionGap: 24, pageTitleGap: 8,
    groupRadius: 16, menuRadius: 14, controlRadius: 8, rowRadius: 10, selectionRadius: 8, composerRadius: 24,
    barHeight: 56, tabBarHeight: 56, tabBarInset: 16, tabBarBottomInset: 8, dialogInset: 20, menuGroupGap: 6,
    segmentedHeight: 36, sendButtonSize: 36,
    switchWidth: 46, switchHeight: 28, switchThumbSize: 24, sliderTrackHeight: 4, sliderThumbSize: 22,
    floatingShadowRadius: 24, floatingShadowLiftedRadius: 32, floatingShadowOffset: 8, floatingShadowSpread: 0,
  },
} as const satisfies Record<string, Partial<Dimensions>>;

/** The iPhone app's changes to the base (before `IOS_NATIVE_OVERRIDES`); Android does not read them. */
export const MOBILE_IPHONE_DIMENSIONS = {
  iconSize: 22, sliderTrackHeight: 4,
  groupRadius: 12, menuRadius: 10, controlRadius: 10, rowRadius: 8, selectionRadius: 6, composerRadius: 14,
  barHeight: 56, tabBarHeight: 58, tabBarInset: 18, tabBarBottomInset: 8, alertWidth: 270, dialogInset: 16,
  segmentedHeight: 34, sendButtonSize: 36, menuGroupGap: 6,
  floatingShadowRadius: 14, floatingShadowLiftedRadius: 22, floatingShadowOffset: 4, floatingShadowSpread: -3,
} as const satisfies Partial<Dimensions>;

/** Material motion: material3. */
export const MOBILE_MOTION: Motion = {
  pageEnter: 300, pageExit: 200, coveredPageShift: 0.08, coveredPageDim: 0.16, pressOpacity: 0.8, disabledOpacity: 0.38,
  floatingShadowOpacity: 0.12, floatingShadowDarkOpacity: 0.36, popScale: 0.8, sharedAxisFraction: 1 / 6,
  short: 150, medium: 250, long: 350, exit: 220,
  settleDamping: 1, settleStiffness: 550, spatialDamping: 0.9, spatialStiffness: 700, effectsStiffness: 1600,
};

/** The iPhone app's softer motion, as changes to `MOBILE_MOTION`. */
export const MOBILE_SHARED_MOTION = {
  pageEnter: 350, pageExit: 250, coveredPageShift: 0.25, coveredPageDim: 0.12, pressOpacity: 0.55, popScale: 0.94,
  sharedAxisFraction: 0.25, short: 180, medium: 280, exit: 250,
  settleStiffness: 450, spatialDamping: 0.86, spatialStiffness: 550,
} as const satisfies Partial<Motion>;

/**
 * The riffet style's motion, as changes to `MOBILE_MOTION`: a spatial spring that lands with a slight
 * overshoot (things that move have weight), quick colour and opacity changes, and a page that shifts
 * a little under the one covering it.
 */
export const MOBILE_RIFFET_MOTION = {
  pageEnter: 320, pageExit: 220, coveredPageShift: 0.12, coveredPageDim: 0.1, pressOpacity: 0.6, popScale: 0.92,
  sharedAxisFraction: 0.12, floatingShadowOpacity: 0.1, floatingShadowDarkOpacity: 0.4, short: 160, medium: 260, long: 360, exit: 200,
  settleStiffness: 500, spatialDamping: 0.82, spatialStiffness: 520, effectsStiffness: 1400,
} as const satisfies Partial<Motion>;

/** Tween curves: Material's standard; the shared (CSS `ease`) curve of the iPhone app. */
export const MOBILE_EASING = {
  standard: [0.2, 0, 0, 1],
  shared: [0.25, 0.1, 0.25, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;

export interface MobileTextStyle { size: number; lineHeight: number; weight?: 200 | 400 | 500 | 600 | 700 }

/**
 * The iPhone app's type scale, in Material 3's slots (`bodyLarge` is body, `labelLarge` label, `bodySmall`
 * caption, `titleLarge` the bar title, `titleMedium` the headline, `headlineLarge` the large title).
 */
export const MOBILE_IOS_TEXT = {
  headlineLarge: { size: 34, lineHeight: 41, weight: 700 },
  titleLarge: { size: 17, lineHeight: 24, weight: 500 },
  titleMedium: { size: 16, lineHeight: 24, weight: 500 },
  bodyLarge: { size: 16, lineHeight: 22 },
  bodyMedium: { size: 13, lineHeight: 18 },
  bodySmall: { size: 13, lineHeight: 18 },
  labelLarge: { size: 15, lineHeight: 20, weight: 500 },
} as const satisfies Record<string, MobileTextStyle>;

/** Code in every mobile style: blocks and inline code; commands and paths in tool rows. */
export const MOBILE_CODE_TEXT = {
  mono: { size: 14, lineHeight: 22 },
  monoSmall: { size: 13, lineHeight: 20 },
} as const satisfies Record<string, MobileTextStyle>;

/**
 * The Android new-session page (docs/design/system/mobile.md §9.13), in dp: the mark and the place under it,
 * and how far the keyboard rises before the page has folded into its typing layout. One page's composition,
 * not a style's scale, so a theme cannot override them.
 */
export const MOBILE_NEW_SESSION = {
  markSize: 64, markFoldedSize: 48, markGap: 22, placeGap: 6, foldDistance: 160,
} as const satisfies Record<string, number>;

/**
 * One light of the 雾面 glow behind the mark: a disc of [size] dp, [blur] dp of Gaussian blur, its centre
 * ([dx], [dy]) dp off the mark's; its colour is the theme accent's hue turned by [hueShift] degrees at
 * OKLCH [lightness] and [chroma] (lightness 1, chroma 0 is white). It breathes over [breathPeriod] s and
 * drifts [driftX] × [driftY] dp over [driftPeriod] s.
 */
export interface MistGlowLayer {
  dx: number; dy: number; size: number; blur: number; opacity: number;
  lightness: number; chroma: number; hueShift: number;
  driftX: number; driftY: number; driftPeriod: number; breathPeriod: number;
}

/**
 * 雾面 (DECISIONS.md 2026-12-06「新会话页的首页风格」): three low-chroma lights from the accent and its two
 * neighbouring hues, a white core in light mode and a screen-blended bright core in dark mode. Each light's
 * opacity breathes by [breath]; the keyboard shrinks the glow to [foldedScale].
 */
export const MOBILE_MIST_GLOW = {
  breath: 0.18,
  foldedScale: 0.66,
  light: [
    { dx: 0, dy: 14, size: 236, blur: 50, opacity: 0.55, lightness: 0.9, chroma: 0.05, hueShift: 0, driftX: 30, driftY: 22, driftPeriod: 32, breathPeriod: 9 },
    { dx: -46, dy: -22, size: 150, blur: 42, opacity: 0.42, lightness: 0.89, chroma: 0.055, hueShift: 28, driftX: 36, driftY: 26, driftPeriod: 26, breathPeriod: 7.5 },
    { dx: 52, dy: 30, size: 134, blur: 40, opacity: 0.42, lightness: 0.91, chroma: 0.05, hueShift: -32, driftX: 34, driftY: 28, driftPeriod: 38, breathPeriod: 10.5 },
    { dx: 0, dy: -4, size: 110, blur: 26, opacity: 0.95, lightness: 1, chroma: 0, hueShift: 0, driftX: 14, driftY: 10, driftPeriod: 24, breathPeriod: 8.5 },
  ],
  dark: [
    { dx: 0, dy: 12, size: 240, blur: 52, opacity: 0.85, lightness: 0.3, chroma: 0.07, hueShift: 0, driftX: 30, driftY: 22, driftPeriod: 32, breathPeriod: 9 },
    { dx: -50, dy: -22, size: 150, blur: 42, opacity: 0.5, lightness: 0.36, chroma: 0.09, hueShift: 28, driftX: 36, driftY: 26, driftPeriod: 26, breathPeriod: 7.5 },
    { dx: 54, dy: 30, size: 136, blur: 40, opacity: 0.45, lightness: 0.38, chroma: 0.08, hueShift: -32, driftX: 34, driftY: 28, driftPeriod: 38, breathPeriod: 10.5 },
    { dx: 0, dy: -2, size: 120, blur: 32, opacity: 0.6, lightness: 0.44, chroma: 0.09, hueShift: 0, driftX: 20, driftY: 16, driftPeriod: 30, breathPeriod: 8.5 },
    { dx: 0, dy: -6, size: 60, blur: 20, opacity: 0.3, lightness: 0.56, chroma: 0.08, hueShift: 0, driftX: 12, driftY: 10, driftPeriod: 22, breathPeriod: 11 },
  ],
} as const satisfies { breath: number; foldedScale: number; light: readonly MistGlowLayer[]; dark: readonly MistGlowLayer[] };

/** An OKLCH colour: lightness 0–1, chroma, hue in degrees. */
export type Oklch = readonly [number, number, number];

/**
 * One moment of the 天空 sky (mobile.md §9.13): four sky stops top to bottom, the sun or moon (position in the
 * 347 × 754 dp design frame, scale, halo and core), the band of light on the horizon, how much of the stars and the
 * valley mist show, four mountain layers far to near and the haze they fade into, and the mark's ink.
 */
export interface SkyKeyframe {
  sky: readonly [Oklch, Oklch, Oklch, Oklch];
  sunX: number; sunY: number; sunScale: number;
  halo: Oklch; haloAlpha: number; core: Oklch; coreAlpha: number;
  horizon: Oklch; horizonAlpha: number; stars: number; mist: number;
  mountains: readonly [Oklch, Oklch, Oklch, Oklch]; haze: Oklch;
  horse: Oklch;
}

const SKY_INK: Oklch = [0.27, 0.012, 265];

/**
 * 天空 (DECISIONS.md 2026-12-06「新会话页的首页风格」): the keyframes and the day they are spread over. The real
 * time of day picks the two neighbouring frames on [axis] (hours, frame) and the colours are mixed in OKLab with a
 * smoothstep; the plateaus give each part of the day its own colour for a while. Light or dark is the app's mode
 * alone: each mode has a whole day of frames inside its own range of lightness, and the time only sets the hue.
 */
export const MOBILE_SKY = {
  axis: [[0, 'night'], [5.25, 'night'], [7.25, 'morning'], [9.5, 'morning'], [12, 'noon'], [15.75, 'noon'], [18.5, 'evening'], [19.25, 'evening'], [21, 'night'], [24, 'night']],
  // Light mode: a light sky all day, ink text and the mark's ink silhouette.
  light: {
    morning: {
      sky: [[0.84, 0.058, 30], [0.885, 0.05, 44], [0.925, 0.04, 62], [0.958, 0.024, 78]],
      sunX: 276, sunY: 184, sunScale: 1.06, halo: [0.975, 0.045, 82], haloAlpha: 0.9, core: [0.995, 0.018, 92], coreAlpha: 1,
      horizon: [0.95, 0.045, 70], horizonAlpha: 0.6, stars: 0, mist: 0,
      mountains: [[0.89, 0.036, 44], [0.845, 0.046, 36], [0.8, 0.054, 30], [0.765, 0.056, 26]], haze: [0.945, 0.03, 62],
      horse: SKY_INK,
    },
    noon: {
      sky: [[0.765, 0.088, 254], [0.84, 0.064, 250], [0.905, 0.036, 246], [0.952, 0.016, 240]],
      sunX: 276, sunY: 134, sunScale: 1, halo: [0.985, 0.028, 92], haloAlpha: 0.85, core: [1, 0.006, 95], coreAlpha: 1,
      horizon: [0.97, 0.012, 240], horizonAlpha: 0.55, stars: 0, mist: 0,
      mountains: [[0.895, 0.03, 248], [0.85, 0.044, 250], [0.805, 0.056, 252], [0.77, 0.062, 255]], haze: [0.95, 0.016, 242],
      horse: SKY_INK,
    },
    // Dusk: a pale violet zenith down to apricot, the sun low over the far ridge.
    evening: {
      sky: [[0.79, 0.055, 298], [0.845, 0.05, 318], [0.895, 0.05, 30], [0.94, 0.05, 62]],
      sunX: 272, sunY: 312, sunScale: 1.2, halo: [0.955, 0.06, 68], haloAlpha: 0.85, core: [0.99, 0.03, 82], coreAlpha: 1,
      horizon: [0.93, 0.06, 58], horizonAlpha: 0.7, stars: 0, mist: 0,
      mountains: [[0.87, 0.036, 328], [0.82, 0.046, 316], [0.77, 0.052, 304], [0.735, 0.054, 296]], haze: [0.92, 0.04, 40],
      horse: SKY_INK,
    },
    // A light moonlit night: a pale indigo-grey zenith, a few stars, moonlight on the horizon, thin mist in the valleys.
    night: {
      sky: [[0.67, 0.07, 276], [0.75, 0.058, 271], [0.845, 0.04, 264], [0.905, 0.026, 256]],
      sunX: 276, sunY: 140, sunScale: 0.92, halo: [0.94, 0.035, 245], haloAlpha: 0.85, core: [0.99, 0.01, 240], coreAlpha: 1,
      horizon: [0.94, 0.025, 250], horizonAlpha: 0.6, stars: 1, mist: 0.6,
      mountains: [[0.83, 0.035, 266], [0.78, 0.045, 268], [0.735, 0.052, 270], [0.7, 0.056, 272]], haze: [0.9, 0.028, 258],
      horse: SKY_INK,
    },
  },
  // Dark mode: a dark sky all day, light text and a light mark; the lights add up (screen).
  dark: {
    // Dark rose dawn, a step towards rose-violet from the design's frame.
    morning: {
      sky: [[0.21, 0.045, 340], [0.25, 0.052, 350], [0.3, 0.055, 2], [0.37, 0.052, 18]],
      sunX: 276, sunY: 184, sunScale: 1.06, halo: [0.4, 0.06, 8], haloAlpha: 0.55, core: [0.72, 0.045, 40], coreAlpha: 0.6,
      horizon: [0.46, 0.055, 12], horizonAlpha: 0.45, stars: 0, mist: 1,
      mountains: [[0.31, 0.048, 352], [0.27, 0.048, 346], [0.235, 0.045, 340], [0.2, 0.04, 336]], haze: [0.41, 0.05, 5],
      horse: [0.94, 0.01, 20],
    },
    noon: {
      sky: [[0.225, 0.06, 260], [0.27, 0.062, 255], [0.33, 0.056, 247], [0.415, 0.046, 238]],
      sunX: 276, sunY: 134, sunScale: 1, halo: [0.4, 0.06, 236], haloAlpha: 0.55, core: [0.7, 0.035, 82], coreAlpha: 0.6,
      horizon: [0.5, 0.04, 234], horizonAlpha: 0.45, stars: 0, mist: 1,
      mountains: [[0.33, 0.045, 244], [0.288, 0.048, 249], [0.25, 0.048, 253], [0.215, 0.044, 256]], haze: [0.44, 0.04, 238],
      horse: [0.935, 0.01, 85],
    },
    // Deep violet dusk with a thread of dark rose on the horizon.
    evening: {
      sky: [[0.18, 0.06, 285], [0.22, 0.07, 298], [0.28, 0.075, 320], [0.36, 0.07, 350]],
      sunX: 272, sunY: 312, sunScale: 1.2, halo: [0.4, 0.09, 10], haloAlpha: 0.6, core: [0.68, 0.07, 45], coreAlpha: 0.6,
      horizon: [0.45, 0.08, 20], horizonAlpha: 0.5, stars: 0, mist: 1,
      mountains: [[0.29, 0.06, 315], [0.25, 0.06, 305], [0.215, 0.055, 298], [0.18, 0.05, 292]], haze: [0.38, 0.065, 330],
      horse: [0.93, 0.015, 60],
    },
    night: {
      sky: [[0.165, 0.04, 270], [0.2, 0.05, 268], [0.255, 0.055, 264], [0.34, 0.05, 256]],
      sunX: 276, sunY: 140, sunScale: 1, halo: [0.42, 0.09, 262], haloAlpha: 0.5, core: [0.72, 0.06, 255], coreAlpha: 0.55,
      horizon: [0.46, 0.06, 254], horizonAlpha: 0.5, stars: 1, mist: 1,
      mountains: [[0.275, 0.05, 262], [0.235, 0.05, 265], [0.2, 0.046, 267], [0.168, 0.04, 268]], haze: [0.37, 0.055, 258],
      horse: [0.94, 0.012, 265],
    },
  },
} as const satisfies { axis: readonly (readonly [number, string])[]; light: Record<string, SkyKeyframe>; dark: Record<string, SkyKeyframe> };

/**
 * 天空's layout in dp, on the 347 × 754 design frame. The horizon sits [horizonAboveDock] over the composer's top
 * edge (the frame's 416); the sky's gradient runs [gradientBelowHorizon] past it; the sun's height scales with the
 * horizon's. With the keyboard up the horizon is [foldedHorizonAboveDock] over the composer, the title [foldedTitleScale] as large (28 → 22), the mountains are
 * [foldedGap] as tall, the sun and its light [foldedScale] as large at [foldedSunY] of [foldedHorizon]. Mountains
 * are four ridges at [ridgeOffsets] under the horizon, each two waves of [ridgeWaves] amplitude and [ridgeCycles]
 * cycles across the width whose phases come from the project's name, fading into the haze over [ridgeFade] and
 * filled [ridgeDepth] down (behind the composer and the tab bar); the farthest is [farRidgeAlpha] opaque.
 */
export const MOBILE_SKY_LAYOUT = {
  frameWidth: 347, frameHorizon: 416, horizonAboveDock: 148, gradientBelowHorizon: 24,
  foldedHorizonAboveDock: 94, foldedHorizon: 238, foldedSunY: 148, foldedScale: 0.62, foldedGap: 0.42,
  horizonGlowAbove: 6, foldedHorizonGlowAbove: 2, horizonGlowRight: 40, horizonGlowWidth: 560, horizonGlowHeight: 150, horizonGlowBlur: 46,
  haloSize: 300, haloBlur: 64, haloShare: 0.55, midSize: 168, midBlur: 34, midShare: 0.8, coreSize: 86, coreBlur: 16,
  markSize: 54, foldedMarkSize: 38, markLift: 0.02, textInset: 24, textBelowBar: 6, foldedTitleScale: 0.79, serverGap: 2, countGap: 28, countLabelGap: 12,
  ridgeOffsets: [-10, -1, 62, 128], ridgeWaves: [[9, 5], [15, 4], [12, 5], [10, 4]], ridgeCycles: [[1.15, 2.6], [0.9, 2.1], [0.85, 2.05], [0.7, 1.7]], ridgeDepth: 2400, farRidgeAlpha: 0.8,
  // The text's ink by mode: dark ink (OKLCH) at its two alphas in light mode, white at its two in dark mode.
  darkInk: [0.26, 0.008, 265], darkInkAlpha: [1, 0.62], lightInkAlpha: [0.97, 0.76],
  ridgeFade: 150,
  // Stars, on the frame: a few bright ones with a small glow high in the light night, more and fainter in the dark one.
  starTop: 44, starBottom: 330, starCount: 25, starAlpha: [0.25, 0.5], lightStarBottom: 250, lightStarCount: 13, lightStarAlpha: [0.7, 0.3],
  lightStarGlow: 1.5, lightStarGlowAlpha: 0.35, starTries: 120, starLarge: 0.18, starTextRight: 240, starTextBottom: 300, starMoonClear: 62,
} as const;

/** The big figure of 天空's running sessions: thin, a step past the page's other numbers. */
export const MOBILE_NEW_SESSION_TEXT = {
  skyCount: { size: 72, lineHeight: 62, weight: 200, tracking: -0.02 },
  // 画面: the project's name (its weight is the emphasis weight) and the thin count of what runs in it.
  placeName: { size: 44, lineHeight: 52, tracking: -0.02 },
  placeCount: { size: 52, lineHeight: 48, weight: 200, tracking: -0.02 },
} as const satisfies Record<string, MobileTextStyle & { tracking?: number }>;

/** One soft light of 画面's field: like [MistGlowLayer] without drift; chroma is scaled by the project's vividness. */
export interface PlaceGlowLayer {
  dx: number; dy: number; size: number; blur: number; opacity: number;
  lightness: number; chroma: number; hueShift: number;
}

/**
 * 画面 (mobile.md §9.13): each project's colour field. The hue is one of [hues], picked by the project's name; the
 * chroma fades with how long the project has been idle ([vividDays] → [vivid]) and is mapped onto [fieldVivid]
 * (base, range) for the page and [miniVivid] for the overview's cards. The field is a vertical gradient ([base],
 * OKLCH lightness and chroma at [baseStops], then the page colour) under soft lights around a centre; the lights are
 * placed on the 347 × 754 design frame and scaled by [scale] ([foldedScale] with the keyboard up). Light or dark
 * is the theme's mode alone; the lights add up (screen) in dark mode. The cards' lights sit at fractions of the card.
 */
export const MOBILE_PLACE = {
  hues: [262, 200, 150, 82, 45, 15, 320, 232],
  vividDays: [1, 7, 20], vivid: [1, 0.72, 0.45, 0.2],
  fieldVivid: [0.35, 0.65], miniVivid: [0.3, 0.7],
  baseStops: [0, 0.4, 0.74],
  light: {
    base: [[0.93, 0.035], [0.955, 0.025]],
    lights: [
      { dx: 0, dy: 20, size: 270, blur: 58, opacity: 0.8, lightness: 0.86, chroma: 0.075, hueShift: 0 },
      { dx: -74, dy: 40, size: 190, blur: 50, opacity: 0.6, lightness: 0.86, chroma: 0.075, hueShift: 28 },
      { dx: 70, dy: 70, size: 170, blur: 48, opacity: 0.6, lightness: 0.88, chroma: 0.065, hueShift: -32 },
      { dx: 44, dy: -34, size: 90, blur: 26, opacity: 0.8, lightness: 1, chroma: 0, hueShift: 0 },
    ],
    mini: [
      { dx: 0.68, dy: 0.28, size: 0.9, blur: 20, opacity: 0.75, lightness: 0.88, chroma: 0.055, hueShift: 0 },
      { dx: 0.22, dy: 0.7, size: 0.7, blur: 18, opacity: 0.55, lightness: 0.89, chroma: 0.05, hueShift: 28 },
      { dx: 0.72, dy: 0.24, size: 0.32, blur: 10, opacity: 0.9, lightness: 1, chroma: 0, hueShift: 0 },
    ],
  },
  dark: {
    base: [[0.25, 0.05], [0.21, 0.04]],
    lights: [
      { dx: 0, dy: 20, size: 270, blur: 60, opacity: 0.95, lightness: 0.34, chroma: 0.085, hueShift: 0 },
      { dx: -74, dy: 40, size: 190, blur: 50, opacity: 0.7, lightness: 0.36, chroma: 0.09, hueShift: 28 },
      { dx: 70, dy: 70, size: 170, blur: 48, opacity: 0.6, lightness: 0.38, chroma: 0.08, hueShift: -32 },
      { dx: 44, dy: -30, size: 120, blur: 36, opacity: 0.6, lightness: 0.5, chroma: 0.08, hueShift: 0 },
      { dx: 44, dy: -34, size: 56, blur: 22, opacity: 0.35, lightness: 0.64, chroma: 0.06, hueShift: 0 },
    ],
    mini: [
      { dx: 0.68, dy: 0.28, size: 0.9, blur: 20, opacity: 0.9, lightness: 0.34, chroma: 0.07, hueShift: 0 },
      { dx: 0.22, dy: 0.7, size: 0.7, blur: 18, opacity: 0.6, lightness: 0.32, chroma: 0.065, hueShift: 28 },
      { dx: 0.72, dy: 0.22, size: 0.35, blur: 12, opacity: 0.45, lightness: 0.46, chroma: 0.06, hueShift: 0 },
    ],
  },
} as const satisfies {
  hues: readonly number[]; vividDays: readonly number[]; vivid: readonly number[]; fieldVivid: readonly number[]; miniVivid: readonly number[];
  baseStops: readonly number[];
  light: { base: readonly (readonly number[])[]; lights: readonly PlaceGlowLayer[]; mini: readonly PlaceGlowLayer[] };
  dark: { base: readonly (readonly number[])[]; lights: readonly PlaceGlowLayer[]; mini: readonly PlaceGlowLayer[] };
};

/**
 * The Android tab bar (mobile.md §1.1): the selected tab's face sits [faceInset] inside the panel on every side. Merged
 * into a composer's card (团队 and 新会话 roots), the card's lower edge is the panel's, so the face is [faceInset] from
 * the card's left, right and lower edges, and the card's lower corners are concentric with it: the face's radius plus
 * [faceInset], half the panel's height.
 */
export const MOBILE_TAB_BAR = { faceInset: 4 } as const;

/**
 * 画面's layout in dp on the 347 × 754 design frame. The hero block (server, name, branch, count, page dots) is
 * [heroHeight] tall and stands [heroGap] under the top bar on a [frameHeight] dp tall screen, as on the design frame; a taller
 * screen gives half its extra height to that gap and half to the gap above the dial (a shorter one takes it from both);
 * everything else is placed from the block's top: the field's centre [fieldDx, fieldDy] (x from the page's left),
 * the mark's centre [markDx, markDy]. With the keyboard up the name shrinks to [foldedNameScale] just under the bar
 * ([foldedTop]), the field's centre and the mark move to [foldedFieldDy] / [foldedMarkSize] under it, and the
 * count and dots leave. The dial: the selected mark and its neighbours at [dialSteps] (offset, size, opacity) per
 * step away, [dialCompactSteps] with the keyboard up; one step of a swipe is [dialStepWidth]. A swipe between
 * projects turns the page past [swipeTurn] of the width, or on a fling of [swipeFling] dp/s.
 */
export const MOBILE_PLACE_LAYOUT = {
  heroHeight: 230, heroGap: 118, frameHeight: 754, textInset: 24,
  fieldDx: 236, fieldDy: 20, scale: 1.5, foldedScale: 1.05, foldedTop: 12, foldedFieldDy: 28,
  markDx: 289, markDy: -72, markSize: 44, foldedMarkSize: 32, foldedMarkDx: 297,
  nameDy: 20, branchDy: 76, countDy: 128, dotsDy: 222, foldedNameScale: 0.68, foldedMetaGap: 4,
  runningMark: 14, runningMarkGap: 5, countLabelGap: 10, countLabelRows: 6,
  sparkWidth: 96, sparkHeight: 32, sparkDot: 2.5, sparkAlpha: [0.22, 0.34],
  dot: 6, dotGap: 7, dotAlpha: [0.7, 0.16],
  dialSteps: [[0, 32, 1], [58, 24, 0.5], [106, 18, 0.24]], dialCompactSteps: [[0, 26, 1], [50, 20, 0.5], [92, 16, 0.24]],
  dialDarkAlpha: [0.62, 0.38], dialLabelGap: 10, dialCompactLabelGap: 8, dialBottom: 12, dialStepWidth: 56,
  swipeTurn: 0.35, swipeFling: 600, breath: 0.08, breathPeriod: 9,
  cardHeight: 112, cardRadius: 18, cardGap: 6, cardColumns: 3, cardRing: 1.5, cardRingGap: 2, maxMarks: 5,
} as const;

/**
 * The Android settings home's cover (mobile.md §2.4「设置首页」), in dp measured from the top bar's lower edge. The
 * avatar ([avatar]) is centred [avatarCenter] under the bar, the name's line starts at [nameTop] and the server's at
 * [serverTop]; the first group starts at [listTop]. The paper is solid for [solid], then eases into the page colour by
 * [height]. Scrolling [collapse] folds the cover: it rides up at [parallax] of the page, its visible height shrinks
 * to the bar's edge and the soft lower edge ([fade]) with it; the avatar shrinks to [avatarFolded] beside the search
 * key; the server line fades out by [serverOut] of the fold, the name by [nameOut] (shrinking by [nameShrink]); the
 * whole cover fades out from [coverOut]; the bar's title fades in after [titleIn], rising [titleRise]; the bar takes
 * the page's own colour after [barIn], as the other tab roots' solid bars, with a plain lower edge. The paper's OKLCH
 * lightness and chroma per mode are [paperLight] / [paperDark] (雾面's chroma is for the default accent and scales
 * with the theme's; 画面 uses it on the project's hue); 天空 brings the sky to the same chroma and squeezes its
 * lightness towards the paper's by [skySquash]. No grain or texture: the paper is a smooth tint.
 * 天空 has no sun or moon: the sky's colour and the ridges carry it.
 */
export const MOBILE_SETTINGS_COVER = {
  avatar: 92, avatarFolded: 32, avatarCenter: 54, nameTop: 114, serverTop: 154, listTop: 208,
  solid: 58, height: 308, fade: 110, collapse: 200, parallax: 0.5,
  serverOut: 0.3, nameOut: 0.45, nameShrink: 0.08, coverOut: 0.35, titleIn: 0.65, titleRise: 8, barIn: 0.5,
  paperLight: [0.91, 0.026], paperDark: [0.245, 0.026], skySquash: 0.35,
  // 天空's far ridges, far to near: [ridgeBase] + [ridgeSteps] under the bar, rising [ridgeLift] towards the sides (a
  // valley under the name, its lowest point [ridgeShift] off centre, the right side [ridgeTilt] as steep), with two
  // small waves each ([ridgeWaves]: amplitude, cycles, phase twice); each fades into the haze over [ridgeFade].
  ridgeBase: 188, ridgeSteps: [0, 14, 28, 44], ridgeLift: [58, 42, 26, 16], ridgeShift: [14, -26, 30, -40], ridgeTilt: [1.25, 0.8, 1.2, 1],
  ridgeWaves: [[4, 2.3, 0.9, 3, 4.1, 2.2], [5, 1.6, 1.3, 2, 3.7, 0.2], [5, 1.1, 2.6, 0, 0, 0], [4, 0.9, 0.9, 0, 0, 0]], ridgeFade: 80, farRidgeAlpha: 0.8,
} as const;

/**
 * Where the iPhone app departs from `MOBILE_IPHONE_DIMENSIONS`, and why. Everything else it draws
 * from those.
 */
export const IOS_NATIVE_OVERRIDES = {
  dimensions: {
    // Liquid Glass shapes are concentric with the display's corners: the composer and cards round
    // further than the Compose imitation does.
    composerRadius: 24,
    groupRadius: 16,
  },
  /** Navigation titles in the system's own weight, so a drawn title matches the bar's. */
  barTitleWeight: 600,
} as const satisfies { dimensions: Partial<Dimensions>; barTitleWeight: number };
