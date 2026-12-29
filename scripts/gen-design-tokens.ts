import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_TEXT, MAC_MOTION, MOTION_DURATION, MOTION_EASING, SPACE } from '../packages/contracts/src/design-tokens.js';
import { CORNER_STYLE_IDS, DEFAULT_WEB_CORNER_STYLE, WEB_CORNER_STYLES, type CornerStyleRadii } from '../packages/contracts/src/interface-styles.js';
import { IOS_NATIVE_OVERRIDES, MOBILE_ADAPTIVE, MOBILE_BASE_DIMENSIONS, MOBILE_CODE_TEXT, MOBILE_EASING, MOBILE_IOS_TEXT, MOBILE_IOS_TRANSCRIPT, MOBILE_IOS_TRANSCRIPT_TEXT, MOBILE_IPHONE_DIMENSIONS, MOBILE_MIST_GLOW, MOBILE_MOTION, MOBILE_NEW_SESSION, MOBILE_OBJECT_ROW_HEIGHT, MOBILE_OBJECT_ROW_TEXT, MOBILE_RIFFET_MOTION, MOBILE_SETTINGS_COVER, MOBILE_SHARED_MOTION, MOBILE_SIDE_PANES, MOBILE_TAB_BAR, MOBILE_STYLE_DIMENSIONS, type MistGlowLayer, type MobileTextStyle } from '../packages/contracts/src/mobile-styles.js';
import { THEME_DIMENSION_BOUNDS, THEME_MOTION_BOUNDS } from '../packages/contracts/src/theme-design.js';

/**
 * Writes the theme-independent design values (`packages/contracts/src/design-tokens.ts`) into the
 * marked regions of the web stylesheet and the Mac app's controls, so each value has one definition
 * (docs/design/system/foundations.md §11). The regions sit inside the hand-written files on purpose:
 * `gen:theme` and `gen:styles` read the stylesheet, and the Mac project lists its files by hand.
 * Run before those two. `--check` fails when a committed region is stale.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const bezier = (points: readonly number[]) => `cubic-bezier(${points.join(', ')})`;
const textEntries = Object.entries(DESKTOP_TEXT) as [string, readonly [number, number]][];

/** Replaces the text between `// BEGIN GENERATED <name>` and `// END GENERATED <name>` (any comment syntax). */
function fill(text: string, file: string, name: string, open: string, close: string, indent: string, body: string[]): string {
  const begin = `${indent}${open} BEGIN GENERATED ${name} (scripts/gen-design-tokens.ts)${close}`;
  const end = `${indent}${open} END GENERATED ${name}${close}`;
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start < 0 || stop < start) throw new Error(`gen:tokens: markers for ${name} missing in ${file}`);
  return text.slice(0, start) + [begin, ...body.map((line) => indent + line), end].join('\n') + text.slice(stop + end.length);
}

const css = (file: string, text: string, name: string, body: string[]) => fill(text, file, name, '/*', ' */', '  ', body);
const cssTop = (file: string, text: string, name: string, body: string[]) => fill(text, file, name, '/*', ' */', '', body);
const swift = (file: string, text: string, name: string, body: string[]) => fill(text, file, name, '//', '', '', body);
const cornerBlock = (selector: string, spec: CornerStyleRadii, includeDerived: boolean): string[] => {
  const vars = [
    `--corner-xs: ${spec.xs}px;`,
    `--corner-piece: ${spec.piece}px;`,
    `--corner-small: ${spec.small}px;`,
    `--corner-control: ${spec.control}px;`,
    `--corner-container: ${spec.container}px;`,
    `--corner-card: ${spec.card}px;`,
    `--corner-menu: ${spec.menu}px;`,
    `--corner-floating: ${spec.floating}px;`,
    `--corner-bubble: ${spec.bubble}px;`,
    `--corner-nest-floor: ${spec.nestFloor}px;`,
    ...(includeDerived ? [
      '--corner-menu-item: max(var(--corner-nest-floor), calc(var(--corner-menu) - 4px));',
      '--corner-card-row: max(var(--corner-nest-floor), calc(var(--corner-card) - 4px));',
      '--corner-segment-thumb: max(var(--corner-nest-floor), calc(var(--corner-control) - 2px));',
      '--radius-xs: var(--corner-xs);',
      '--radius-sm: var(--corner-small);',
      '--radius-md: var(--corner-control);',
      '--radius-lg: var(--corner-container);',
      '--radius-xl: var(--corner-card);',
      '--radius-2xl: var(--corner-floating);',
      '--radius-3xl: var(--corner-bubble);',
    ] : []),
  ];
  return [`${selector} {`, ...vars.map((line) => `  ${line}`), '}'];
};

// The mobile defaults must sit inside the bounds a theme's overrides are held to.
const within = (label: string, values: Record<string, number>, bounds: Record<string, readonly [number, number]>) => {
  for (const [key, value] of Object.entries(values)) {
    const [min, max] = bounds[key]!;
    if (value < min || value > max) throw new Error(`gen:tokens: ${label}.${key} = ${value} is outside [${min}, ${max}]`);
  }
};
within('MOBILE_BASE_DIMENSIONS', MOBILE_BASE_DIMENSIONS, THEME_DIMENSION_BOUNDS);
for (const [style, values] of Object.entries(MOBILE_STYLE_DIMENSIONS)) within(`MOBILE_STYLE_DIMENSIONS.${style}`, values, THEME_DIMENSION_BOUNDS);
within('MOBILE_IPHONE_DIMENSIONS', MOBILE_IPHONE_DIMENSIONS, THEME_DIMENSION_BOUNDS);
within('IOS_NATIVE_OVERRIDES', IOS_NATIVE_OVERRIDES.dimensions, THEME_DIMENSION_BOUNDS);
for (const [label, values] of Object.entries({ MOBILE_MOTION, MOBILE_SHARED_MOTION, MOBILE_RIFFET_MOTION })) within(label, values, THEME_MOTION_BOUNDS);
// The warm hue shifts replace the dark layers' own, one for one.
if (MOBILE_MIST_GLOW.warmDark.hueShifts.length !== MOBILE_MIST_GLOW.dark.length) throw new Error('gen:tokens: MOBILE_MIST_GLOW.warmDark.hueShifts needs one shift per dark layer');

const kd = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(n));
const kf = (n: number) => `${n}f`;
const kmap = (values: Record<string, number>) => Object.entries(values).map(([key, value]) => `"${key}" to ${kd(value)}`);
const kWeight: Record<number, string> = { 200: 'ExtraLight', 400: 'Normal', 500: 'Medium', 600: 'SemiBold', 700: 'Bold' };
const kText = (style: MobileTextStyle, extra = '') => `TextStyle(fontSize = ${style.size}.sp, lineHeight = ${style.lineHeight}.sp${style.weight ? `, fontWeight = FontWeight.${kWeight[style.weight]}` : ''}${extra})`;
const kList = (name: string, entries: string[], prefix = '') => [`internal val ${name} = ${prefix}mapOf(`, ...entries.map((entry) => `    ${entry},`), ')'];
const kUpper = (name: string) => `${name[0]!.toUpperCase()}${name.slice(1)}`;
const kGlow = (name: string, layers: readonly MistGlowLayer[]) => [`internal val ${name} = listOf(`,
  ...layers.map((layer) => `    MistGlowRecipe(${Object.entries(layer).map(([key, value]) => `${key} = ${kf(value)}`).join(', ')}),`), ')'];
const kNumbers = (prefix: string, values: Record<string, number | readonly number[]>) => Object.entries(values).map(([name, value]) => {
  const token = prefix + kUpper(name);
  if (typeof value === 'number') return `internal const val ${token} = ${kf(value)}`;
  return `internal val ${token} = floatArrayOf(${value.map(kf).join(', ')})`;
});
/** The ios style as the iPhone app draws it: the style's values with the iPhone's own overrides. */
const ios = { ...MOBILE_BASE_DIMENSIONS, ...MOBILE_IPHONE_DIMENSIONS, ...IOS_NATIVE_OVERRIDES.dimensions };
const iosMotion = { ...MOBILE_MOTION, ...MOBILE_SHARED_MOTION };
/** A SwiftUI spring's response for a Compose stiffness (unit mass): one undamped period. */
const response = (stiffness: number) => Math.round((2 * Math.PI / Math.sqrt(stiffness)) * 100) / 100;
const swiftWeight: Record<number, string> = { 400: '.regular', 500: '.medium', 600: '.semibold', 700: '.bold' };
const sNumber = (n: number) => String(n);
const sValue = (value: number | readonly number[]) => (typeof value === 'number' ? sNumber(value) : `[${value.map(sNumber).join(', ')}]`);
const sType = (value: number | readonly number[], scalar: string) => (typeof value === 'number' ? scalar : `[${scalar}]`);
/** `static let` lines for a record of numbers or number lists, as `scalar` (CGFloat for geometry, Double for colour). */
const sStatics = (values: Record<string, number | readonly number[]>, scalar: string) =>
  Object.entries(values).map(([name, value]) => `    static let ${name}: ${sType(value, scalar)} = ${sValue(value)}`);
const mistLayerKeys = Object.keys(MOBILE_MIST_GLOW.light[0]!) as (keyof MistGlowLayer)[];
const sGlow = (name: string, layers: readonly MistGlowLayer[]) => [`    static let ${name}: [MistGlowLayer] = [`,
  ...layers.map((layer) => `        MistGlowLayer(${mistLayerKeys.map((key) => `${key}: ${sNumber(layer[key])}`).join(', ')}),`), '    ]'];
// The iPhone's text roles (RiffetDesign.swift) and the ios style slots they read.
const iosRoles: [role: string, style: MobileTextStyle][] = [
  ['body', MOBILE_IOS_TEXT.bodyLarge],
  ['headline', MOBILE_IOS_TEXT.titleMedium],
  ['barTitle', { ...MOBILE_IOS_TEXT.titleLarge, weight: IOS_NATIVE_OVERRIDES.barTitleWeight }],
  ['label', MOBILE_IOS_TEXT.labelLarge],
  ['rowTitle', MOBILE_OBJECT_ROW_TEXT.title],
  ['rowDetail', MOBILE_OBJECT_ROW_TEXT.detail],
  ['caption', MOBILE_IOS_TEXT.bodySmall],
  ['mono', MOBILE_CODE_TEXT.mono],
  ['monoSmall', MOBILE_CODE_TEXT.monoSmall],
  ['meta', MOBILE_IOS_TRANSCRIPT_TEXT.meta],
  ['monoMeta', MOBILE_IOS_TRANSCRIPT_TEXT.monoMeta],
];
/** The transcript's motion keys, in ms in the contract and seconds in Swift. */
const transcriptDurations = new Set(['motion', 'fadeIn', 'fadeOut', 'reducedFade']);

const outputs: Record<string, (text: string, file: string) => string> = {
  'apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/MobileStyles.generated.kt': () => [
    '// Generated by scripts/gen-design-tokens.ts from packages/contracts/src/mobile-styles.ts.',
    '// Do not edit by hand: change that file and run `pnpm gen:tokens`.',
    'package riffet.ui.design',
    '',
    'import androidx.compose.animation.core.CubicBezierEasing',
    'import androidx.compose.ui.text.TextStyle',
    'import androidx.compose.ui.text.font.FontFamily',
    'import androidx.compose.ui.text.font.FontWeight',
    'import androidx.compose.ui.unit.dp',
    'import androidx.compose.ui.unit.sp',
    '',
    ...kList('BaseDesignDimensions', kmap(MOBILE_BASE_DIMENSIONS)),
    ...Object.entries(MOBILE_STYLE_DIMENSIONS).flatMap(([style, values]) => kList(`${style[0]!.toUpperCase()}${style.slice(1)}Dimensions`, kmap(values))),
    ...kList('DefaultMotionTokens', kmap(MOBILE_MOTION)),
    ...kList('RiffetMotionTokens', kmap(MOBILE_RIFFET_MOTION), 'DefaultMotionTokens + '),
    `internal val StandardMotionEasing = CubicBezierEasing(${MOBILE_EASING.standard.map(kf).join(', ')})`,
    // Reading MaterialStyleTypography starts ThemePresets.kt's initialiser,
    // which reaches back for these through RiffetDefaultTypography.
    ...Object.entries(MOBILE_CODE_TEXT).map(([name, style]) => `internal val Mobile${name[0]!.toUpperCase()}${name.slice(1)}Text = ${kText(style, ', fontFamily = FontFamily.Monospace')}`),
    ...Object.entries(MOBILE_OBJECT_ROW_TEXT).map(([name, style]) => `internal val MobileObjectRow${kUpper(name)}Text = ${kText(style)}`),
    `internal val ObjectRowHeight = ${MOBILE_OBJECT_ROW_HEIGHT}.dp`,
    ...Object.entries(MOBILE_NEW_SESSION).map(([name, value]) => `internal val NewSession${kUpper(name)} = ${value}.dp`),
    `internal const val MistGlowBreath = ${kf(MOBILE_MIST_GLOW.breath)}`,
    `internal const val MistGlowFoldedScale = ${kf(MOBILE_MIST_GLOW.foldedScale)}`,
    `internal val MistGlowClearance = ${MOBILE_MIST_GLOW.clearance}.dp`,
    `internal const val MistGlowGreyFloor = ${kf(MOBILE_MIST_GLOW.greyFloor)}`,
    ...kNumbers('MistGlowWarm', MOBILE_MIST_GLOW.warmDark),
    ...kGlow('MistGlowLight', MOBILE_MIST_GLOW.light),
    ...kGlow('MistGlowDark', MOBILE_MIST_GLOW.dark),
    ...kNumbers('TabBar', MOBILE_TAB_BAR),
    ...kNumbers('SettingsCover', MOBILE_SETTINGS_COVER),
    ...kNumbers('SidePane', MOBILE_SIDE_PANES),
    ...Object.entries(MOBILE_ADAPTIVE).map(([name, value]) => `internal val Adaptive${kUpper(name)} = ${value}.dp`),
    '',
  ].join('\n'),
  'apps/mobile/iosApp/Riffet/Design/RiffetDesign.swift': (text, file) => {
    const indent = (lines: string[], by: string) => lines.map((line) => by + line);
    text = fill(text, file, 'text', '//', '', '    ', [
      'fileprivate var size: CGFloat {',
      '    switch self {',
      ...iosRoles.map(([role, style]) => `    case .${role}: ${style.size}`),
      '    }',
      '}',
      'fileprivate var weight: Font.Weight {',
      '    switch self {',
      ...iosRoles.map(([role, style]) => `    case .${role}: ${swiftWeight[style.weight ?? 400]}`),
      '    }',
      '}',
    ]);
    text = fill(text, file, 'metrics', '//', '', '    ', [
      `static let pageInset: CGFloat = ${ios.pageInset}`,
      `static let groupRadius: CGFloat = ${ios.groupRadius}`,
      `static let settingsRowHeight: CGFloat = ${ios.rowHeight}`,
      '/// A conversation row (mobile.md §3): its least height; the mark starts the title 56 from the screen\'s edge.',
      `static let sessionRowHeight: CGFloat = ${MOBILE_OBJECT_ROW_HEIGHT}`,
      `static let composerRadius: CGFloat = ${ios.composerRadius}`,
      `static let sendButton: CGFloat = ${ios.sendButtonSize}`,
      `static let groupInset: CGFloat = ${ios.groupInset}`,
      `static let controlRadius: CGFloat = ${ios.controlRadius}`,
      `static let rowRadius: CGFloat = ${ios.rowRadius}`,
      `static let selectionRadius: CGFloat = ${ios.selectionRadius}`,
      `static let menuRadius: CGFloat = ${ios.menuRadius}`,
      '/// A row\'s symbol tile: its square and corner.',
      `static let iconSlot: CGFloat = ${ios.iconSlot}`,
      `static let iconTileRadius: CGFloat = ${ios.iconTileRadius}`,
      '/// The floating shadow before Liquid Glass: SwiftUI\'s radius is half the Compose blur.',
      `static let floatingShadowRadius: CGFloat = ${ios.floatingShadowRadius / 2}`,
      `static let floatingShadowY: CGFloat = ${ios.floatingShadowOffset}`,
      `static let floatingShadowOpacity: Double = ${iosMotion.floatingShadowOpacity}`,
      ...Object.entries(MOBILE_ADAPTIVE).map(([name, value]) => `static let ${name}: CGFloat = ${value}`),
    ]);
    // One page's composition each (mobile.md §9.13 新会话页, §2.4 设置首页封面), as on Android.
    text = swift(file, text, 'scenes', [
      '/// The new-session page: the mark, the place under it, and how far the keyboard rises before the page has folded.',
      'enum RiffetNewSession {',
      ...sStatics(MOBILE_NEW_SESSION, 'CGFloat'),
      '}',
      '/// One light of the 雾面 field (`MistGlowLayer` in mobile-styles.ts): position as fractions of the page, sizes in points.',
      'struct MistGlowLayer {',
      `    let ${mistLayerKeys.join(', ')}: Double`,
      '}',
      '/// 雾面: four ambient lights round the page (DECISIONS 2026-12-08); colours are resolved by `mistGlow` in Theme/Oklch.swift.',
      'enum RiffetMistGlow {',
      ...sStatics({ breath: MOBILE_MIST_GLOW.breath, foldedScale: MOBILE_MIST_GLOW.foldedScale, greyFloor: MOBILE_MIST_GLOW.greyFloor }, 'Double'),
      ...sStatics({ clearance: MOBILE_MIST_GLOW.clearance }, 'CGFloat'),
      ...sStatics(Object.fromEntries(Object.entries(MOBILE_MIST_GLOW.warmDark).map(([name, value]) => [`warm${name[0]!.toUpperCase()}${name.slice(1)}`, value])), 'Double'),
      ...sGlow('light', MOBILE_MIST_GLOW.light),
      ...sGlow('dark', MOBILE_MIST_GLOW.dark),
      '}',
      '/// The settings home\'s cover; `paperLight` / `paperDark` are OKLCH [lightness, chroma] (`coverPaper` in Theme/Oklch.swift).',
      'enum RiffetSettingsCover {',
      ...sStatics(MOBILE_SETTINGS_COVER, 'CGFloat'),
      '}',
      '/// The side panels (mobile.md §2.7): where the server line and the cards sit.',
      'enum RiffetSidePanes {',
      ...sStatics(MOBILE_SIDE_PANES, 'CGFloat'),
      '}',
      '/// The transcript (`MOBILE_IOS_TRANSCRIPT` in mobile-styles.ts): measures in points, durations in seconds.',
      'enum RiffetTranscript {',
      ...Object.entries(MOBILE_IOS_TRANSCRIPT).map(([name, value]) => transcriptDurations.has(name)
        ? `    static let ${name}: Double = ${value / 1000}`
        : `    static let ${name}: CGFloat = ${value}`),
      '}',
    ]);
    const [x1, y1, x2, y2] = MOBILE_EASING.shared;
    return fill(text, file, 'motion', '//', '', '    ', indent([
      `static let spatialSpring = Spring(response: ${response(iosMotion.spatialStiffness)}, dampingRatio: ${iosMotion.spatialDamping})`,
      `static let spatial = Animation.spring(spatialSpring)`,
      `static let effects = Animation.spring(response: ${response(iosMotion.effectsStiffness)}, dampingFraction: 1)`,
      `static let release = Animation.timingCurve(${x1}, ${y1}, ${x2}, ${y2}, duration: ${iosMotion.medium / 1000})`,
      `static let chevron = Animation.timingCurve(${x1}, ${y1}, ${x2}, ${y2}, duration: ${iosMotion.short / 1000})`,
    ], ''));
  },
  'apps/web/src/styles/index.css': (text, file) => {
    // Tailwind's `text-*` utilities: plain px, which gen:theme reads into the mobile type ladder.
    text = css(file, text, 'text', ['--text-*: initial;', ...textEntries.flatMap(([step, [size, line]]) => [`--text-${step}: ${size}px;`, `--text-${step}--line-height: ${line}px;`])]);
    text = css(file, text, 'theme-easing', [`--ease-out-soft: ${bezier(MOTION_EASING.outSoft)};`]);
    text = css(file, text, 'motion', [
      ...Object.entries(MOTION_EASING).filter(([name]) => name !== 'outSoft').map(([name, points]) => `--ease-${kebab(name)}: ${bezier(points)};`),
      ...Object.entries(MOTION_DURATION).map(([name, ms]) => `--duration-${kebab(name)}: ${ms}ms;`),
    ]);
    // The same ladder at the reader's text size; unlayered, so it wins over the theme layer.
    text = css(file, text, 'text-scaled', textEntries.flatMap(([step, [size, line]]) => [`--text-${step}: calc(${size}px * var(--text-scale));`, `--text-${step}--line-height: calc(${line}px * var(--text-scale));`]));
    const cornerLines = [
      ...cornerBlock(`:root,\nhtml[data-corner-style='${DEFAULT_WEB_CORNER_STYLE}']`, WEB_CORNER_STYLES[DEFAULT_WEB_CORNER_STYLE], true),
      ...CORNER_STYLE_IDS.filter((id) => id !== DEFAULT_WEB_CORNER_STYLE).flatMap((id) => cornerBlock(`html[data-corner-style='${id}']`, WEB_CORNER_STYLES[id], false)),
    ];
    return cssTop(file, text, 'corner-styles', cornerLines);
  },
  'apps/macos/Riffet/Theme/Controls.swift': (text, file) => {
    text = swift(file, text, 'motion', [
      '/// The animation tiers (docs/design/macos-native.md 3.1); nothing in the app picks a free duration.',
      'enum Motion {',
      ...Object.entries(MAC_MOTION).flatMap(([tier, motion]) => {
        const seconds = MOTION_DURATION[motion.duration] / 1000;
        const animation = 'spring' in motion
          ? `Animation.${motion.spring}(duration: ${seconds})`
          : `Animation.timingCurve(${MOTION_EASING[motion.curve].join(', ')}, duration: ${seconds})`;
        return [`    /// ${motion.use}`, `    static let ${tier} = ${animation}`];
      }),
      '}',
    ]);
    return swift(file, text, 'space', [
      '/// Spacing steps used everywhere (docs/design/system/foundations.md 3); nothing in the app picks a free number.',
      'enum Space {',
      ...Object.entries(SPACE).map(([step, value]) => `    static let ${step}: CGFloat = ${value}`),
      '}',
    ]);
  },
};

let stale = false;
for (const [path, write] of Object.entries(outputs)) {
  const file = resolve(root, path);
  let current = '';
  try { current = readFileSync(file, 'utf8'); } catch {}
  const next = write(current, path);
  if (next === current) continue;
  if (check) {
    console.error(`gen:tokens: ${path} is stale; run \`pnpm gen:tokens\`.`);
    stale = true;
  } else {
    writeFileSync(file, next);
    console.log(`wrote ${path}`);
  }
}
if (stale) process.exit(1);
