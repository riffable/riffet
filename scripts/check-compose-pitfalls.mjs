#!/usr/bin/env node
// Flags Compose patterns that made Android pages remount or recompose every frame (each one cost a
// real regression; see "Compose 约定" in apps/mobile/AGENTS.md), and page structure the mobile page
// spec retired (docs/design/system/mobile.md §2.4). Text rules, so a deliberate exception carries a
// `compose-pitfalls: allow` comment on the line (with the reason next to it).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sources = ['shared', 'client', 'terminal', 'contracts', 'core', 'androidApp'].map(name => join(root, 'apps/mobile', name, 'src'));

// Values that change at most with the theme, the window or the host: invalidating the whole subtree
// is the intended cost. Anything that flips with navigation, scrolling or motion is
// `compositionLocalOf`, so only its readers recompose.
const staticLocals = new Set([
  // Host locale changes must refresh plain L10n strings even in subtrees that never read LocalConfiguration.
  'LocalDisplayLanguage',
  'LocalAppearanceResources', 'LocalComposerDrafts', 'LocalDialogAction', 'LocalFileAccess', 'LocalFocusCoordinator',
  'LocalInteractionDrafts', 'LocalInterfaceStyle', 'LocalMarkActions', 'LocalMaterial', 'LocalNativeFeatures',
  'LocalPageBack', 'LocalPageBackDispatcher', 'LocalPageChromeInsets', 'LocalPageCoversBars', 'LocalPageDepth', 'LocalPickerHost',
  'LocalPickerNavigationPanel', 'LocalQuote', 'LocalRestoreNativeRun', 'LocalRunRecoveryStore',
  'LocalSessionReferenceOpen', 'LocalSessionReferenceStore', 'LocalSettingsSearchTarget', 'LocalSubagentOpen',
  'LocalTabChrome', 'LocalTabMenu', 'LocalTerminalOpen',
  'LocalRiffetMotion', 'LocalRiffetSnackbar', 'LocalRiffetSurfaces', 'LocalRiffetWindowInfo', 'LocalRiffetColors',
  'LocalRiffetCodeColors', 'LocalRiffetTypography', 'LocalRiffetDarkTheme', 'LocalRiffetThemeEntry',
  // Holders whose instance is fixed per list or per session; readers observe the State inside.
  'LocalListSettled', 'LocalTruncatedRows',
]);

const foundation = /\/apps\/mobile\/shared\/src\/\w+Main\/kotlin\/riffet\/ui\/(?:design|theme)\//;
const outsideWorkbench = /\/apps\/mobile\/shared\/src\/(\w+Main\/kotlin\/riffet\/(?!ui\/app\/).*)$/;
// These are the remaining callers of workbench contracts. Keep the page primitives independent.
const workbenchSymbols = new Map([
  ['commonMain/kotlin/riffet/ui/composer/Composer.kt', ['AndroidShortcut', 'AndroidShortcutAction']],
  ['commonMain/kotlin/riffet/ui/icons/IconPackState.kt', ['Tempo']],
  ['commonMain/kotlin/riffet/ui/settings/SettingsNavigation.kt', ['title', 'LocalHasTeam', 'HomeTab', 'homeTabKey']],
]);

const rules = [
  {
    name: 'workbench dependency outside ui/app',
    files: outsideWorkbench,
    test: (_, _lines, index, codeLines, path) => {
      for (const [, symbol] of codeLines[index].matchAll(/\briffet\s*\.\s*ui\s*\.\s*app\s*\.\s*(\w+|\*)/g)) {
        if (!workbenchSymbols.get(path.match(outsideWorkbench)[1])?.includes(symbol)) return true;
      }
      return false;
    },
    hint: 'use ui/page for shared page controls and bind workbench actions in ui/app',
  },
  {
    name: 'business screen imported by a foundation component',
    files: foundation,
    test: line => /^\s*import\s+riffet\.ui\.(?:timeline|settings)\./.test(line),
    hint: 'receive window and playback state from the host, or move the feature into its own package',
  },
  // Keep the KMP logic consumable by Swift and the Compose UI behind the client boundary.
  // See docs/guide/android-architecture.md. Test engines and the existing Coil adapter use Ktor directly.
  {
    name: 'Compose in a UI-independent module',
    files: /\/apps\/mobile\/(?:client|contracts|core|terminal)\/src\/\w+Main\//,
    test: line => /^\s*import\s+(?:androidx|org\.jetbrains)\.compose\./.test(line),
    hint: 'move Compose code to :shared and expose plain Kotlin state',
  },
  {
    name: 'HTTP client in the Android UI or host',
    files: /\/apps\/mobile\/(?:shared|androidApp)\/src\/(?:main|\w+Main)\/(?!kotlin\/riffet\/ui\/platform\/RiffetImages\.kt$)/,
    test: line => /^\s*import\s+io\.ktor\.client\./.test(line),
    hint: 'put transport in :client and pass state and actions to the UI',
  },
  {
    // Check identifiers as well as imports. Shared wildcard imports can hide API use.
    name: 'session or API dependency in a foundation component',
    files: foundation,
    test: (_, _lines, index, codeLines) => /\b(?:RiffetApi|SessionStore)\b/.test(codeLines[index]),
    hint: 'pass values and callbacks to the component and bind it in the workbench',
  },
  {
    // ColorOS draws a requested 600 in the system sans as 400: section titles and emphasised actions
    // came out as body text on a real phone (docs/design/DECISIONS.md 2026-12-05).
    name: 'semibold font weight',
    files: /\/apps\/mobile\/shared\/(?!.*\/ui\/theme\/RiffetTheme\.kt$)/,
    test: line => /\bFontWeight\.(SemiBold|W600)\b|\bFontWeight\(\s*600\s*\)/.test(line),
    hint: 'use riffet.ui.theme.EmphasisWeight',
  },
  {
    // Compose blends colour and alpha separately, so an opaque fill fading to faint ink (selected →
    // press, a fill → Transparent) passes through dark grey: chips and sheet rows flashed after a
    // sheet closed, twice (bf4005b fixed one call site; 2026-12-06 moved every fade to one helper).
    name: 'straight-alpha colour animation',
    files: /\/apps\/mobile\/shared\/(?!.*\/ui\/theme\/Motion\.kt$)/,
    test: line => /\banimateColorAsState\s*\(|\.animateColor\s*\(/.test(line),
    hint: 'use riffet.ui.theme.animatePremultipliedColorAsState',
  },
  {
    name: 'ungated Material progress indicator',
    files: /\/apps\/mobile\/shared\/(?!.*\/ui\/design\/Progress\.kt$)/,
    test: line => /\bandroidx\.compose\.material3?\.CircularProgressIndicator\b/.test(line),
    hint: 'use riffet.ui.design.RiffetProgressIndicator so hidden surfaces stop animating',
  },
  {
    // `visualWorkActive` short-circuited its CompositionLocal reads; a pushed page then remounted
    // everything its caller composed after it, so images flashed their empty frame.
    name: 'short-circuited composable read',
    test: line => /(&&|\|\|)\s*!?\(?\s*[\w.]*(visualWorkActive|remember\w*)\(/.test(line),
    hint: 'call it unconditionally into a val, then combine the booleans',
  },
  {
    // A layout position in State, read while composing: every frame of a page sliding over the
    // layout recomposed and remeasured all of it.
    name: 'window position stored from onGloballyPositioned',
    test: line => /onGloballyPositioned\s*\{[^}]*=\s*(it|\w+)\.(positionIn\w+|boundsIn\w+)\(\)/.test(line),
    hint: 'use it in layout or drawing, or track it only when needed (see trackForFolds)',
  },
  {
    // A transcript row that parsed its markdown after its first frame drew plain text, then the
    // parsed blocks at another height: the followed list jumped on every page open.
    name: 'transcript row content derived after its first frame',
    files: /\/ui\/timeline\//,
    test: line => /withContext\(\s*Dispatchers\.|produceState\s*[(<]/.test(line),
    hint: 'derive it before the row composes (the presenter hook, see prepareTranscriptMarkdown) or reserve its final size',
  },
  {
    // 「启用 [启用]」: a row's title next to a button repeating it or showing the current value. A
    // settings row is a navigation, switch, choice or action row instead.
    name: 'settings row holding a button',
    test: (line, lines, index) => /\bSettingsButton\(/.test(line)
      && lines.slice(Math.max(0, index - 3), index + 1).some(previous => /\bSettingsRow\(/.test(previous)),
    hint: 'use SettingsActionRow, SettingsChoiceRow, SettingsNavigationRow or SettingsSwitchRow (mobile.md §2.4)',
  },
  {
    name: 'SettingsButtonsRow',
    test: line => /\bSettingsButtonsRow\(/.test(line) && !/fun\s+SettingsButtonsRow/.test(line),
    hint: 'one action per row: SettingsActionRow, with any result in a Snackbar (mobile.md §2.4)',
  },
  // Horizontal swipes go through the window's arbiter (ui/gesture/HorizontalSwipes.kt). A detector
  // of its own, or a sideways scroller the arbiter does not know about, is how the tabs once stopped
  // switching: whoever consumed first won, and a flinging list or a stray back guard took the swipe.
  {
    name: 'horizontal drag detector outside the swipe arbiter',
    files: /^(?!.*\/ui\/gesture\/)/,
    test: line => /\b(awaitHorizontalTouchSlopOrCancellation|horizontalDrag|detectHorizontalDragGestures)\(/.test(line),
    hint: 'put a swipeSurface on the surface and return SwipeVerdict.Take (riffet.ui.gesture)',
  },
  {
    name: 'horizontalScroll without a swipe claim',
    files: /^(?!.*\/ui\/gesture\/)/,
    test: line => /(^|[^\w])horizontalScroll\(/.test(line),
    hint: 'use riffetHorizontalScroll: it keeps the swipes it can scroll by and hands the rest to the page, tabs and drawers',
  },
  {
    name: 'sideways list or pager without a swipe claim',
    test: (line, lines) => /\b(LazyRow|LazyHorizontalGrid|HorizontalPager)\(/.test(line) && !/\bfun\s/.test(line)
      && !lines.some(other => /horizontalSwipeChild/.test(other)),
    hint: 'add Modifier.horizontalSwipeChild(state) so the arbiter leaves it the swipes it can scroll by',
  },
  {
    name: 'hand-written touch swallowing',
    files: /^(?!.*\/ui\/gesture\/)/,
    test: line => /awaitPointerEvent\(PointerEventPass\.Initial\)\.changes\.forEach\s*\{\s*it\.consume\(\)\s*\}/.test(line),
    hint: 'use Modifier.swallowTouches { … }: it also stops swipes, which consuming in the Initial pass alone does not',
  },
  {
    name: 'staticCompositionLocalOf outside the allowlist',
    test: line => {
      const match = line.match(/val\s+(\w+)\s*(?::[^=]+)?=\s*staticCompositionLocalOf/);
      return match != null && !staticLocals.has(match[1]);
    },
    hint: 'use compositionLocalOf unless it only changes with the theme, window or host; then add it to the allowlist',
  },
  {
    // Unthrottled `withFrameNanos` / `withFrameMillis` loops drive Compose at display refresh rate
    // (120 Hz on modern Android phones) and burn CPU/battery while the screen looks idle.
    name: 'raw frame loop in Compose',
    files: /\/apps\/mobile\/shared\/src\/\w+Main\//,
    test: line => /\bwithFrame(?:Nanos|Millis)\s*[({]/.test(line),
    hint: 'avoid unthrottled 120 Hz frame loops (use rememberSteppedTurn or settle to 0 Hz); add compose-pitfalls: allow <reason> only for finite transitions',
  },
  {
    // Reading `ChromeInsets` during composition ties the caller to every composer/IME height change.
    name: 'composition-phase ChromeInsets read',
    files: /\/apps\/mobile\/shared\/src\/\w+Main\/(?!.*\/ui\/page\/RiffetPageScaffold\.kt$)/,
    test: line => /\b(?:chromeInsets|insets)\.calculate(?:Top|Bottom|Start|End)Padding\s*\(/.test(line),
    hint: 'use insets.plus(...) so LazyColumn and pages do not recompose when chrome insets change',
  },
  {
    // Feature screens kept alive in hidden tabs must gate collection so background updates do not
    // recompose off-screen tabs.
    name: 'ungated store.list collectAsState in feature screen',
    files: /\/apps\/mobile\/shared\/src\/\w+Main\/kotlin\/riffet\/ui\/(?!app\/)/,
    test: line => /\bstore\.(?:list|listPresentation)\.collectAsState\s*\(/.test(line),
    hint: 'use store.listPresentation.collectAsStateWhileShown() so hidden tabs stop recomposing',
  },
  {
    // Feature screens stay composed while the Activity is stopped; a bare `LaunchedEffect` polling
    // loop keeps waking up and issuing HTTP/stream traffic in the background.
    name: 'ungated polling loop in LaunchedEffect',
    files: /\/apps\/mobile\/shared\/src\/\w+Main\/kotlin\/riffet\/ui\/(?!theme\/)/,
    test: (line, lines, index) => {
      if (!/\bwhile\s*\(\s*(?:true|active|connected|running)\s*\)/.test(line)) return false;
      const before = lines.slice(Math.max(0, index - 8), index).join('\n');
      const after = lines.slice(index, Math.min(lines.length, index + 15)).join('\n');
      return /\bLaunchedEffect\s*\(/.test(before) && /\bdelay\s*\(/.test(after)
        && !/\b(?:InteractiveWorkEffect|SessionDataEffect|WindowStartedEffect|visualWorkActive)\b/.test(before);
    },
    hint: 'use InteractiveWorkEffect or SessionDataEffect so backgrounded screens stop polling (or add compose-pitfalls: allow <reason> for UI-only loops)',
  },
];

function* kotlinFiles(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'build') yield* kotlinFiles(path);
    } else if (name.endsWith('.kt')) yield path;
  }
}

const problems = [];
for (const source of sources) {
  for (const file of kotlinFiles(source)) {
    const sourcePath = file.replaceAll('\\', '/');
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    // Check type names outside comments and literals while preserving line numbers. KDoc often names the source of a value.
    const codeLines = outsideWorkbench.test(sourcePath)
      ? text.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        token => token.replace(/[^\n]/g, ' ')).split('\n')
      : null;
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, '');
      if (line.includes('compose-pitfalls: allow') || code.trim().startsWith('*')) return;
      // A declaration split after `=` keeps its initializer on the next line.
      const joined = /=\s*$/.test(code) ? code + (lines[index + 1] ?? '') : code;
      for (const rule of rules) {
        if (rule.files && !rule.files.test(sourcePath)) continue;
        if (rule.test(joined, lines, index, codeLines, sourcePath)) problems.push(`${relative(root, file)}:${index + 1}: ${rule.name} — ${rule.hint}`);
      }
    });
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('compose pitfalls: ok');
