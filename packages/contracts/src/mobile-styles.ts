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

/** Window layout (docs/design/system/mobile.md §9.10), in Android dp and iPad points. Themes do not override these values. */
export const MOBILE_ADAPTIVE = {
  /** Minimum width for the tablet layout. */
  tabletMinWidth: 600,
  /** Minimum width for a docked left sidebar and a windowed settings sheet. */
  dockedSidebarMinWidth: 880,
  /** Exclusive height threshold for Android small windows below the tablet width. */
  smallWindowHeightThreshold: 480,
  /** Width of the tablet navigation sidebar. */
  sidebarWidth: 320,
  /** Width of the session or member details sidebar. */
  detailsWidth: 360,
  /** Width that must remain for the conversation when a sidebar is docked. */
  conversationMinWidth: 560,
  /** Maximum width of the centered transcript, composer, and cards docked above it. */
  readingWidth: 760,
  /** Width of the anchored server and member switchers. */
  switcherWidth: 360,
  /** Width of an anchored tablet picker. */
  pickerWidth: 400,
  /** Minimum gap between the centered settings sheet and each window edge. */
  settingsSheetInset: 40,
  /** Maximum width of the centered settings sheet. */
  settingsSheetMaxWidth: 960,
  /** Width of the category column in the tablet settings sheet. */
  settingsCategoryWidth: 280,
  /** Height of the inline approve and decline buttons in the small-window list. */
  smallWindowApprovalButtonHeight: 44,
  /** Minimum width of the inline approve and decline buttons in the small-window list. */
  smallWindowApprovalButtonMinWidth: 64,
} as const satisfies Record<string, number>;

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

/**
 * A row in the conversation list (mobile.md §3), the same on Android's Riffet style and the iPhone: the title, the
 * second line, and the row's least height (22, 2, 20, 10 above and below). The time on the row's end is the
 * secondary step (13 / 18).
 */
export const MOBILE_OBJECT_ROW_TEXT = {
  title: { size: 16, lineHeight: 22 },
  detail: { size: 14, lineHeight: 20 },
} as const satisfies Record<string, MobileTextStyle>;
export const MOBILE_OBJECT_ROW_HEIGHT = 64;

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
 * One light of the 雾面 colour field: a disc of [radius] dp blurred by a Gaussian of [blur] dp, pressed into an
 * ellipse by [scaleX] × [scaleY] and turned [rotation] degrees. Its centre sits at ([x], [y]) of the page: [x] of the
 * page's width, [y] of the field's height (the page's height at rest; the keyboard takes off it what it lifts the
 * composer). Its colour is the theme accent's hue turned by [hueShift] degrees at OKLCH [lightness] and [chroma].
 * It breathes over [breathPeriod] s and drifts [driftX] dp across over [driftPeriodX] s and [driftY] dp up and
 * down over [driftPeriodY] s.
 */
export interface MistGlowLayer {
  x: number; y: number; radius: number; blur: number; scaleX: number; scaleY: number; rotation: number;
  lightness: number; chroma: number; hueShift: number; opacity: number;
  driftX: number; driftY: number; driftPeriodX: number; driftPeriodY: number; breathPeriod: number;
}

/**
 * 雾面 (DECISIONS.md 2026-12-08「新会话页的雾面改为环境光」): four lights spread round the page's edges, none behind
 * the mark; light mode lays them over the paper, dark mode adds them up (screen). Each light's opacity breathes by
 * [breath]. Wherever a light drifts, its centre stays its own longest half-axis plus the mark's radius plus
 * [clearance] dp from the mark's centre. The keyboard shrinks the lights and their drift to [foldedScale]. A
 * near-grey accent keeps [greyFloor] of the opacity at no chroma. In dark mode a warm accent (hue between
 * [warmDark].hueFrom and hueTo) takes [warmDark].hueShifts in place of the layers' own, and its opacity and
 * chroma times [warmDark].opacity and chroma: low-lightness orange reads as brown otherwise.
 */
export const MOBILE_MIST_GLOW = {
  breath: 0.18,
  foldedScale: 0.8,
  clearance: 16,
  greyFloor: 0.3,
  warmDark: { hueFrom: 15, hueTo: 100, opacity: 0.75, chroma: 1.25, hueShifts: [-18, -30, 8, -12] },
  light: [
    // Upper left: the accent itself, the largest.
    { x: 0.08, y: 0.13, radius: 150, blur: 105, scaleX: 1.25, scaleY: 0.9, rotation: 20, lightness: 0.895, chroma: 0.05, hueShift: 0, opacity: 0.8, driftX: 22, driftY: 16, driftPeriodX: 34, driftPeriodY: 27, breathPeriod: 10 },
    // Lower right, by the composer.
    { x: 0.94, y: 0.72, radius: 165, blur: 110, scaleX: 1.2, scaleY: 0.85, rotation: -15, lightness: 0.905, chroma: 0.05, hueShift: -32, opacity: 0.7, driftX: 20, driftY: 18, driftPeriodX: 38, driftPeriodY: 30, breathPeriod: 11 },
    // On the right edge, above the middle.
    { x: 1, y: 0.34, radius: 100, blur: 80, scaleX: 0.9, scaleY: 1.1, rotation: 0, lightness: 0.91, chroma: 0.05, hueShift: 28, opacity: 0.66, driftX: 14, driftY: 24, driftPeriodX: 29, driftPeriodY: 36, breathPeriod: 8.5 },
    // Lower left: the smallest and palest.
    { x: 0.04, y: 0.6, radius: 90, blur: 75, scaleX: 1, scaleY: 1.15, rotation: 0, lightness: 0.915, chroma: 0.045, hueShift: 12, opacity: 0.46, driftX: 12, driftY: 20, driftPeriodX: 31, driftPeriodY: 40, breathPeriod: 9.5 },
  ],
  dark: [
    { x: 0.08, y: 0.13, radius: 150, blur: 105, scaleX: 1.25, scaleY: 0.9, rotation: 20, lightness: 0.4, chroma: 0.1, hueShift: 0, opacity: 0.62, driftX: 22, driftY: 16, driftPeriodX: 34, driftPeriodY: 27, breathPeriod: 10 },
    { x: 0.94, y: 0.72, radius: 165, blur: 110, scaleX: 1.2, scaleY: 0.85, rotation: -15, lightness: 0.4, chroma: 0.095, hueShift: -32, opacity: 0.55, driftX: 20, driftY: 18, driftPeriodX: 38, driftPeriodY: 30, breathPeriod: 11 },
    { x: 1, y: 0.34, radius: 100, blur: 80, scaleX: 0.9, scaleY: 1.1, rotation: 0, lightness: 0.42, chroma: 0.1, hueShift: 28, opacity: 0.5, driftX: 14, driftY: 24, driftPeriodX: 29, driftPeriodY: 36, breathPeriod: 8.5 },
    { x: 0.04, y: 0.6, radius: 90, blur: 75, scaleX: 1, scaleY: 1.15, rotation: 0, lightness: 0.4, chroma: 0.09, hueShift: 12, opacity: 0.4, driftX: 12, driftY: 20, driftPeriodX: 31, driftPeriodY: 40, breathPeriod: 9.5 },
  ],
} as const satisfies {
  breath: number; foldedScale: number; clearance: number; greyFloor: number;
  warmDark: { hueFrom: number; hueTo: number; opacity: number; chroma: number; hueShifts: readonly number[] };
  light: readonly MistGlowLayer[]; dark: readonly MistGlowLayer[];
};

/**
 * The Android tab bar (mobile.md §1.1): the selected tab's face sits [faceInset] inside the panel on every side. Merged
 * into a composer's card (团队 and 新会话 roots), the card's lower edge is the panel's, so the face is [faceInset] from
 * the card's left, right and lower edges, and the card's lower corners are concentric with it: the face's radius plus
 * [faceInset], half the panel's height.
 */
export const MOBILE_TAB_BAR = { faceInset: 4 } as const;

/**
 * The Android settings home's cover (mobile.md §2.4「设置首页」), in dp measured from the top bar's lower edge. The
 * avatar ([avatar]) is centred [avatarCenter] under the bar, the name's line starts at [nameTop] and the server's at
 * [serverTop]; the first group starts at [listTop]. The paper is solid for [solid], then eases into the page colour by
 * [height]. Scrolling [collapse] folds the cover: it rides up at [parallax] of the page, its visible height shrinks
 * to the bar's edge and the soft lower edge ([fade]) with it; the avatar shrinks to [avatarFolded] beside the search
 * key; the server line fades out by [serverOut] of the fold, the name by [nameOut] (shrinking by [nameShrink]); the
 * whole cover fades out from [coverOut]; the bar's title fades in after [titleIn], rising [titleRise]; the bar takes
 * the page's own colour after [barIn], as the other tab roots' solid bars, with a plain lower edge. The paper's OKLCH
 * lightness and chroma per mode are [paperLight] / [paperDark]. Chroma scales with the theme accent's chroma.
 */
export const MOBILE_SETTINGS_COVER = {
  avatar: 92, tabletAvatar: 64, avatarFolded: 32, avatarCenter: 54, nameTop: 114, serverTop: 154, listTop: 208,
  solid: 58, height: 308, fade: 110, collapse: 200, parallax: 0.5,
  serverOut: 0.3, nameOut: 0.45, nameShrink: 0.08, coverOut: 0.35, titleIn: 0.65, titleRise: 8, barIn: 0.5,
  paperLight: [0.91, 0.026], paperDark: [0.245, 0.026],
} as const;

/**
 * The Android side panels (mobile.md §2.7), in dp. Type, row height, radii and colours are the page's; these are only
 * where things sit.
 *
 * Left: the server row is [serverHeight] tall, [serverTop] under the status bar, its state dot [serverDot] wide on the left
 * edge of the cards' row icons; the paper behind it is solid through the row and fades over the right head's fade length
 * ([tintEnd] − [tintSolid]). The scrolling middle's first card is [tilesTop] under the server row; the fixed foot card
 * has [footTop] above it. While the middle scrolls, its edges fade into what is behind them over [fadeTop] and
 * [fadeBottom]. It lists at most [recentProjects] recent projects.
 *
 * Right: the head starts [headTop] under the status bar: a session's Agent mark is [mark], a member's
 * avatar [avatar]. The title is [titleTop] under it, wrapping within [titleInset] of either side; the line under it is [subtitleGap] lower and wraps within [roleInset]. The paper under
 * the head is solid for [tintSolid] from the panel's top and gone by [tintEnd]; its OKLCH lightness and chroma per
 * mode are [tintLight] / [tintDark], chroma scaled with the theme accent's as on the settings cover. The four tiles are
 * [tilesTop] under the head, [tileHeight] tall, [tileGap] apart, icon and word [tileLabelGap] apart. Scrolled, the head
 * folds into one bar: a [barMark] mark [barGap] before the title, its lower edge fading over [barFade]. The footnote
 * under the last card is [footnoteTop] below it. The ⋯ sheet's header has [sheetTop] above it and [sheetMark] marks.
 */
export const MOBILE_SIDE_PANES = {
  serverTop: 4, serverHeight: 56, serverDot: 6, footTop: 8, fadeTop: 16, fadeBottom: 28, recentProjects: 7,
  headTop: 16, mark: 40, avatar: 56, titleTop: 12, titleInset: 40, roleInset: 32, subtitleGap: 4,
  tintSolid: 120, tintEnd: 300, tintLight: [0.955, 0.018], tintDark: [0.23, 0.02],
  tilesTop: 16, tileHeight: 62, tileGap: 8, tileLabelGap: 5,
  barMark: 22, barGap: 10, barFade: 16, footnoteTop: 12, sheetTop: 24, sheetMark: 28,
} as const;

/**
 * The iPhone transcript, in pt (DECISIONS 2026-12-09, the iPhone conversation page's type and rhythm).
 *
 * Prose is [proseSize] on a [proseLine] line; headings are [headingSize] (levels 1–2) or the prose size, both
 * semibold on the same line, [headingTop] above and [headingBottom] below. Inline code is [inlineCodeSize] in the prose face (tabular digits), one
 * ink step under the prose and without a fill. Blocks of a reply are
 * [paragraphGap] apart; one [blockGap] sits outside every block (a code block, a process fold, a tool row's detail);
 * a turn begins [turnGap] below the last one. Lists indent [listIndent] with [listItemGap] between items and a
 * [listDot] dot; a quote's bar is [quoteBar] wide with its text [quoteIndent] past it. Code blocks set [codeSize] on
 * [codeLine] with [codePadding] inside a [codeRadius] surface, under a [codeLabel] label line, and fade the last
 * [codeFade] of a line that scrolls sideways.
 *
 * The process fold's header and every tool row share one [rowPitch] between text centres: [rowText] text on a
 * [rowLine] line. A row's icon is [rowIcon] in a [rowIconSlot] slot; its meta sits [metaGap] after the title and the
 * [chevron] chevron [chevronGap] after that. A row's detail is one surface of radius [detailRadius], padded
 * [detailTop] / [detailSide] / [detailBottom], its code [detailCode] on [detailLine], [detailAbove] below the row's text and [detailBelow] above the next
 * row's. Output shows [outputLines] lines, then fades over [outputFade].
 *
 * Opening and closing move the row and everything below together on a spring of [motion] ms without bounce; the
 * detail is drawn from the first frame and uncovered by its own height, fading in over [fadeIn] ms as it does. Rows
 * a fold closes fade out over [fadeOut] ms. With Reduce Motion the height is set at once and the detail fades over
 * [reducedFade] ms.
 */
export const MOBILE_IOS_TRANSCRIPT = {
  inset: 18,
  proseSize: 17, proseLine: 30, headingSize: 19, headingTop: 24, headingBottom: 6,
  inlineCodeSize: 17,
  paragraphGap: 16, blockGap: 16, turnGap: 32,
  listIndent: 20, listItemGap: 6, listDot: 5, quoteBar: 2, quoteIndent: 12,
  codeSize: 14, codeLine: 22, codePadding: 12, codeRadius: 10, codeLabel: 32, codeFade: 36,
  rowPitch: 32, rowText: 15, rowLine: 20, rowIcon: 13, rowIconSlot: 24, metaGap: 8, chevron: 12, chevronGap: 4,
  detailCode: 13, detailLine: 20, detailRadius: 10, detailTop: 10, detailSide: 12, detailBottom: 12, detailAbove: 4, detailBelow: 8,
  outputLines: 10, outputFade: 48,
  motion: 350, fadeIn: 150, fadeOut: 165, reducedFade: 120,
} as const;


/** The transcript's small type: a row's counts and a code block's language. */
export const MOBILE_IOS_TRANSCRIPT_TEXT = {
  meta: { size: 12, lineHeight: 16 },
  monoMeta: { size: 12, lineHeight: 16 },
} as const satisfies Record<string, MobileTextStyle>;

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
