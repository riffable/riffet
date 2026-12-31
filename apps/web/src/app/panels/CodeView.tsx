import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, highlightActiveLine, keymap, lineNumbers, type DecorationSet } from '@codemirror/view';
import { copyLineDown, deleteLine, historyField, moveLineDown, moveLineUp, redo, redoDepth, toggleComment, undo, undoDepth } from '@codemirror/commands';
import {
  SearchQuery, getSearchQuery, highlightSelectionMatches, openSearchPanel, search, searchKeymap, searchPanelOpen,
  selectNextOccurrence, setSearchQuery,
} from '@codemirror/search';
import { unifiedMergeView } from '@codemirror/merge';
import { bracketMatching, foldAll, foldCode, foldedRanges, foldState, unfoldAll, unfoldCode } from '@codemirror/language';
import type { CodeOutlineItem, FilePreview, GitLineChange } from '@contracts';
import type { PromptContextReference } from '@/lib/api';
import { codeTokens } from '@/lib/code-tokens';
import { blameGutter, changeGutter, readChangeHunks, type BlameView, type ChangeHunk } from './codeGutters';
import { codeFoldingExtension } from './codeFolding';
import { codeDecorationsExtension } from './codeDecorations';
import { detectIndent, ideEditingExtensions, indentExtension, type CodeIndent } from './codeEditing';
import { CodeInlineDiffPopover } from './CodeInlineDiffPopover';
import { CodeSearchBar, SEARCH_SCROLL_MARGIN, codeSearchTheme, countSearchMatches, type CodeSearchSnapshot } from './CodeSearchBar';
import { editorSessions } from './editorSessions';
import { fileDrafts } from './fileDrafts';
import { isApplePlatform } from '@/lib/platform';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { useOptionalStores } from '../state/stores';

/** An identifier in the shown file; `line` and `column` are 1-based. */
export interface SymbolAt { word: string; line: number; column: number }
/** What a right-click in the file was on: the line and column it moved the caret to, the identifier there, and the selection it fell inside. */
export interface CodeMenuAt { line: number; column: number; symbol?: SymbolAt; selection?: string; gutter?: boolean; blame?: string }
/** Commands a caller can run in the shown file, as its menus do; a new `token` runs one again. */
export type CodeCommandName =
  | 'find' | 'fold' | 'unfold' | 'foldAll' | 'unfoldAll' | 'selectAll'
  | 'undo' | 'redo' | 'comment' | 'duplicateLine' | 'deleteLine' | 'moveLineUp' | 'moveLineDown' | 'selectNextOccurrence';
export interface CodeCommand { name: CodeCommandName; token: number }

/** Cursor & selection summary reported for the IDE status bar. */
export interface CodeSelectionStats { line: number; column: number; selections: number; selectedChars: number }

/**
 * A place to show: the view scrolls it to the middle and marks its line for a moment, or with
 * `restore` puts it back at the top, as it was when the file was last left.
 */
export interface CodeTarget { line?: number | undefined; column?: number | undefined; restore?: boolean; token: number }

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const FLASH_MS = 1800;
/** Delay before `onSymbolHover` fires while holding ⌘/Ctrl over an identifier. */
const HOVER_DELAY_MS = 180;
/** Maximum search match ticks painted on the overview ruler. */
const MAX_RULER_MATCHES = 200;
/** Maximum nested declaration levels pinned in the sticky scroll header. */
const MAX_STICKY_DEPTH = 3;
/** Tokens are worked out again this long after the last keystroke; until then the old ones move with the text. */
const RETOKENIZE_MS = 250;
/** ⌘ on a Mac, Ctrl elsewhere: the key that turns an identifier into a link, as in IDEs. */
const modifier = (event: MouseEvent | KeyboardEvent) => (isApplePlatform ? event.metaKey : event.ctrlKey);
/** CodeMirror stores LF internally; normalize CRLF props before comparing against `state.doc`. */
const normalizeLines = (value: string) => value.replace(/\r\n?/g, '\n');

/** Host file editors share the draft pool. Their session keys identify the project and file. */
function draftProjectOf(key: string | undefined, path: string): string | undefined {
  if (!key) return undefined;
  if (key.startsWith('workspace:') && key.endsWith(`:${path}`)) {
    return key.slice('workspace:'.length, -path.length - 1);
  }
  const start = key.indexOf('\0') + 1;
  const end = key.indexOf('\0', start);
  return start > 1 && end > start && key.slice(end + 1) === path ? key.slice(start, end) : undefined;
}

/** Outer declarations strictly enclosing `topLine`, outermost first, capped at `MAX_STICKY_DEPTH`. */
function stickyScopesAt(items: readonly CodeOutlineItem[] | undefined, topLine: number): CodeOutlineItem[] {
  if (!items?.length || topLine <= 1) return [];
  const chain: CodeOutlineItem[] = [];
  let level: readonly CodeOutlineItem[] | undefined = items;
  while (level?.length && chain.length < MAX_STICKY_DEPTH) {
    const found: CodeOutlineItem | undefined = level.find(
      (item) => item.endLine !== undefined && item.line < topLine && topLine <= item.endLine,
    );
    if (!found) break;
    chain.push(found);
    level = found.children;
  }
  return chain;
}

const themeCompartment = new Compartment();
const editCompartment = new Compartment();
const indentCompartment = new Compartment();
const wrapCompartment = new Compartment();
const mergeCompartment = new Compartment();
const changesCompartment = new Compartment();
const blameCompartment = new Compartment();
const readingCompartment = new Compartment();
const foldingCompartment = new Compartment();
const decorationsCompartment = new Compartment();
const sessionFields = { history: historyField, folds: foldState };

const setSyntax = StateEffect.define<DecorationSet>();
const syntax = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => tr.effects.reduce((current, effect) => (effect.is(setSyntax) ? effect.value : current), value.map(tr.changes)),
  provide: (field) => EditorView.decorations.from(field),
});

const linkMark = Decoration.mark({ class: 'cm-symbol-link' });
const setLink = StateEffect.define<{ from: number; to: number } | null>();
const link = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    for (const effect of tr.effects) if (effect.is(setLink)) value = effect.value ? Decoration.set([linkMark.range(effect.value.from, effect.value.to)]) : Decoration.none;
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const flashLine = Decoration.line({ class: 'cm-flash-line' });
const setFlash = StateEffect.define<number | null>();
const flash = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    for (const effect of tr.effects) if (effect.is(setFlash)) value = effect.value === null ? Decoration.none : Decoration.set([flashLine.range(effect.value)]);
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** The identifier under a point, with its range; `undefined` off the text or on anything else. */
function symbolAt(view: EditorView, x: number, y: number): (SymbolAt & { from: number; to: number }) | undefined {
  const pos = view.posAtCoords({ x, y });
  return pos === null ? undefined : symbolAtPos(view, pos);
}

/** The identifier at a position of the text, the caret touching either end of it. */
function symbolAtPos(view: EditorView, pos: number): (SymbolAt & { from: number; to: number }) | undefined {
  const range = view.state.wordAt(pos) ?? (pos > 0 ? view.state.wordAt(pos - 1) : null);
  if (!range) return undefined;
  const word = view.state.sliceDoc(range.from, range.to);
  if (!IDENTIFIER.test(word)) return undefined;
  const line = view.state.doc.lineAt(range.from);
  return { word, line: line.number, column: range.from - line.from + 1, from: range.from, to: range.to };
}

function selectionStatsOf(state: EditorState): CodeSelectionStats {
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  let selectedChars = 0;
  for (const range of state.selection.ranges) selectedChars += range.to - range.from;
  return { line: line.number, column: main.head - line.from + 1, selections: state.selection.ranges.length, selectedChars };
}

/**
 * A text file in CodeMirror, which draws only its visible ranges, for long lines and long files alike.
 * Tokens come from VS Code's TextMate grammars, in a worker, coloured from the theme's `--code-*`
 * palette; while it is edited they move with the text and are worked out again after a pause, so
 * the colours are the same as when it is read. ⌘-click (Ctrl-click) on an identifier and the context
 * menu hand it to the caller, which resolves it; in read-only mode a click on a line number quotes the
 * line, while in editing mode clicking a line number selects the line (Alt-click still quotes).
 *
 * `text` is what to show, the caller's draft while one is kept; a different `text` from outside
 * replaces the document. `original` shows the document against it, change by change, each of which
 * can be kept or taken back. `stateKey` preserves undo history, folds and selections across tab switches.
 */
export function CodeView({
  preview, text = preview.content, editing = false, caret = false, folding = false, wordWrap = false, indent, stateKey,
  original, baseline, blame, onBlameCommit, target, command,
  outline, stickyScroll = false, colorHints = false, onSymbolHover, onRevertChange,
  onReference, onSymbol, onMenu, onTopLine, onViewport, onCaret, onSelectionStats, onChange, onSave, onSaveAll, onEscape,
}: {
  preview: FilePreview;
  text?: string;
  editing?: boolean;
  /**
   * Read with a caret, as an IDE reads a file it will not let you change: arrows and selection move
   * through the text (no keyboard on a touch screen), the word at the caret is marked where else it
   * appears, brackets are paired, and F12 / ⌥F7 (⇧F12) hand the identifier at the caret to `onSymbol`.
   */
  caret?: boolean;
  /** Blocks fold at braces, block comments and runs of imports (`codeFolding.ts`). */
  folding?: boolean;
  /** Soft-wraps long lines inside the viewport. */
  wordWrap?: boolean;
  /** Explicit indentation style; when omitted it is detected from the file. */
  indent?: CodeIndent | undefined;
  /** When set, detaches and restores the `EditorState` (history, folds, selection) across unmounts. */
  stateKey?: string | undefined;
  original?: string | undefined;
  /** The file as committed: lines changed since are marked beside the line numbers. */
  baseline?: string | undefined;
  /** Who last changed the lines, as a column before the line numbers. */
  blame?: BlameView | undefined;
  /** A line's commit in the blame column was clicked. */
  onBlameCommit?: (hash: string) => void;
  target?: CodeTarget | undefined;
  command?: CodeCommand | undefined;
  /** File declarations used for sticky scroll headers. */
  outline?: readonly CodeOutlineItem[] | undefined;
  /** Pins enclosing declarations at the top of the viewport while scrolling. */
  stickyScroll?: boolean;
  /** Draws subtle indent guides and inline color swatches for hex/ARGB color literals. */
  colorHints?: boolean;
  /** Called when holding ⌘/Ctrl and hovering an identifier (`null` when leaving). */
  onSymbolHover?: (at: SymbolAt | null, point: { x: number; y: number }) => void;
  /** Reverts one changed hunk clicked in the inline Git change gutter. */
  onRevertChange?: (change: GitLineChange) => Promise<void> | void;
  onReference?: (reference: PromptContextReference) => void;
  /**
   * With it, every right-click in the text or on the line numbers is the caller's (the browser's menu never
   * shows): the caret moves to the click unless it falls inside the selection, and `onSymbol`'s `menu` is
   * not called.
   */
  onMenu?: (at: CodeMenuAt, point: { x: number; y: number }) => void;
  /** `menu` carries where the pointer was, for a menu at it. */
  onSymbol?: (at: SymbolAt, intent: 'definition' | 'usages' | 'menu', point: { x: number; y: number }) => void;
  /** The first line in view, as the reader scrolls. */
  onTopLine?: (line: number) => void;
  /** The first and last line in view, as the reader scrolls. */
  onViewport?: (first: number, last: number) => void;
  /** Where the caret is, 1-based, as it moves (with `caret` or `editing`). */
  onCaret?: (line: number, column: number) => void;
  /** Selection count and selected char count, as selection moves. */
  onSelectionStats?: (stats: CodeSelectionStats) => void;
  /** The document after an edit. */
  onChange?: (text: string) => void;
  /** ⌘S (Ctrl-S) while editing. */
  onSave?: () => void;
  /** ⌘⇧S (Ctrl-Shift-S) while editing. */
  onSaveAll?: () => void;
  /** Escape while editing, with nothing of the editor's own (search or multi-cursor) to close. */
  onEscape?: () => void;
}) {
  const { t } = useLingui();
  const stores = useOptionalStores();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | undefined>(undefined);
  const editorPath = useRef<string | undefined>(undefined);
  const [searchUi, setSearchUi] = useState<{ view: EditorView; snapshot: CodeSearchSnapshot } | null>(null);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [searchFocus, setSearchFocus] = useState<{ target: 'find' | 'replace'; token: number }>({ target: 'find', token: 0 });
  const [topLineState, setTopLineState] = useState(1);
  const [cursorLine, setCursorLine] = useState(1);
  const [docLineCount, setDocLineCount] = useState(() => Math.max(1, normalizeLines(text).split('\n').length));
  const [docTick, setDocTick] = useState(0);
  const [inlineDiff, setInlineDiff] = useState<{ hunk: ChangeHunk; point: { x: number; y: number } } | null>(null);
  const searchFocusCounter = useRef(0);
  const openCodeSearch = (targetView: EditorView, withReplace: boolean): boolean => {
    const main = targetView.state.selection.main;
    const selected = !main.empty && main.to - main.from <= 200
      ? targetView.state.sliceDoc(main.from, main.to)
      : '';
    const singleLine = selected && !selected.includes('\n') ? selected : '';
    const wasOpen = searchPanelOpen(targetView.state);
    if (!wasOpen) openSearchPanel(targetView);
    const afterOpen = getSearchQuery(targetView.state);
    if (singleLine || !afterOpen.literal) {
      const next = new SearchQuery({
        search: singleLine || afterOpen.search,
        replace: afterOpen.replace,
        caseSensitive: afterOpen.caseSensitive,
        wholeWord: afterOpen.wholeWord,
        regexp: afterOpen.regexp,
        literal: true,
      });
      if (!next.eq(afterOpen)) targetView.dispatch({ effects: setSearchQuery.of(next) });
    }
    const showReplace = withReplace && !targetView.state.readOnly;
    if (showReplace) setReplaceOpen(true);
    const latestQuery = getSearchQuery(targetView.state);
    setSearchUi({
      view: targetView,
      snapshot: { query: latestQuery, summary: countSearchMatches(targetView.state, latestQuery) },
    });
    searchFocusCounter.current += 1;
    setSearchFocus({ target: showReplace && latestQuery.search ? 'replace' : 'find', token: searchFocusCounter.current });
    return true;
  };

  const { resolved } = useTheme();
  const dark = resolved === 'dark';
  const darkRef = useRef(dark);
  const appliedDark = useRef<boolean | undefined>(undefined);
  darkRef.current = dark;
  const reference = useRef(onReference);
  reference.current = onReference;
  const symbol = useRef(onSymbol);
  symbol.current = onSymbol;
  const symbolHover = useRef(onSymbolHover);
  symbolHover.current = onSymbolHover;
  const topLine = useRef(onTopLine);
  topLine.current = onTopLine;
  const viewport = useRef(onViewport);
  viewport.current = onViewport;
  const menu = useRef(onMenu);
  menu.current = onMenu;
  const caretMoved = useRef(onCaret);
  caretMoved.current = onCaret;
  const selectionStats = useRef(onSelectionStats);
  selectionStats.current = onSelectionStats;
  const reading = useRef({ caret, folding });
  reading.current = { caret, folding };
  const colorHintsRef = useRef(colorHints);
  colorHintsRef.current = colorHints;
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const appliedBaseline = useRef<string | undefined>(undefined);
  const blameRef = useRef(blame);
  blameRef.current = blame;
  const blameCommit = useRef(onBlameCommit);
  blameCommit.current = onBlameCommit;
  const blameLabels = useRef({ uncommitted: '' });
  blameLabels.current = { uncommitted: t`未提交` };
  const blameExtension = (value: BlameView | undefined) => blameGutter(value, blameLabels.current, (hash) => blameCommit.current?.(hash), (hash, line, event) => {
    if (!menu.current) return false;
    event.preventDefault();
    menu.current({ line, column: 1, gutter: true, ...(hash ? { blame: hash } : {}) }, { x: event.clientX, y: event.clientY });
    return true;
  });
  const handleHunkClickRef = useRef((hunk: ChangeHunk, point: { x: number; y: number }) => {
    setInlineDiff({ hunk, point });
  });
  const changeGutterExtension = (value: string | undefined): Extension => changeGutter(
    value,
    (hunk, point) => handleHunkClickRef.current(hunk, point),
  );
  const callbacks = useRef({ onChange, onSave, onSaveAll, onEscape });
  callbacks.current = { onChange, onSave, onSaveAll, onEscape };
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const originalRef = useRef(original);
  originalRef.current = original;
  const diskText = useRef(preview.content);
  diskText.current = preview.content;
  const resolvedIndent: CodeIndent = indent ?? detectIndent(preview.content, preview.path);
  const indentRef = useRef(resolvedIndent);
  indentRef.current = resolvedIndent;
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  const initialTargetRef = useRef(target);
  initialTargetRef.current = target;
  /** True when the current mount restored its exact scroll offset from `editorSessions`. */
  const restoredScroll = useRef(false);
  /** True while async scroll/target restoration is settling; suppresses premature line-1 reports. */
  const pendingScrollRestore = useRef(false);
  /**
   * Last observed scroll offset while `view.scrollDOM` was still connected to the document.
   * React 18+ detaches DOM nodes before running passive `useEffect` cleanups, which zeroes
   * `scrollDOM.scrollTop` in the browser; capturing live + in `useLayoutEffect` cleanup keeps it intact.
   */
  const lastScrollRef = useRef<{ top: number; left: number }>({ top: 0, left: 0 });
  useLayoutEffect(() => () => {
    const view = editor.current;
    if (view && view.scrollDOM.isConnected && !pendingScrollRestore.current) {
      lastScrollRef.current = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
    }
  }, [preview.path, stateKey]);
  /** Cancels an in-flight session scroll restoration when an explicit jump target takes over. */
  const cancelScrollRestore = useRef<(() => void) | undefined>(undefined);
  /** Reports the current visible top line and viewport once scroll restoration settles. */
  const reportViewRef = useRef<(() => void) | undefined>(undefined);
  /** Starts the document over from `text`, as a file read again; set while a view exists. */
  const rebuild = useRef<((text: string) => void) | undefined>(undefined);
  const mergeLabels = useRef({ accept: '', reject: '' });
  mergeLabels.current = { accept: t`保留这处修改`, reject: t`用磁盘上的` };
  const foldLabel = useRef('');
  foldLabel.current = t`展开`;

  /** The parts that follow the props, as they are now: a fresh state is built with these. */
  const editExtension = (on: boolean): Extension => on
    ? ideEditingExtensions({
        path: preview.path,
        onChange: (next) => callbacks.current.onChange?.(next),
        onSave: () => callbacks.current.onSave?.(),
        onSaveAll: () => callbacks.current.onSaveAll?.(),
        onEscape: () => callbacks.current.onEscape?.(),
      })
    : reading.current.caret
      // Focusable with a caret but not writable; `inputmode` keeps a touch keyboard down.
      ? [EditorState.readOnly.of(true), EditorView.contentAttributes.of({ inputmode: 'none' })]
      : [EditorState.readOnly.of(true), EditorView.editable.of(false)];

  /** The IDE's reading & navigation aids, active with `caret` or `editing`. */
  const readingExtension = (): Extension => {
    const withCaret = reading.current.caret || editingRef.current;
    const atCaret = (intent: 'definition' | 'usages') => (view: EditorView) => {
      const at = symbolAtPos(view, view.state.selection.main.head);
      if (!at || !symbol.current) return false;
      const coords = view.coordsAtPos(at.from);
      symbol.current({ word: at.word, line: at.line, column: at.column }, intent, { x: coords?.left ?? 0, y: coords?.bottom ?? 0 });
      return true;
    };
    return [
      withCaret ? [
        ...(editingRef.current ? [] : [EditorView.editorAttributes.of({ class: 'cm-caret-reading' })]),
        highlightSelectionMatches({ highlightWordAroundCursor: true, minSelectionLength: 2 }),
        bracketMatching(),
        keymap.of([
          { key: 'F12', run: atCaret('definition'), preventDefault: true },
          { key: 'Alt-F7', run: atCaret('usages'), preventDefault: true },
          { key: 'Shift-F12', run: atCaret('usages'), preventDefault: true },
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.selectionSet && !update.docChanged) return;
          const stats = selectionStatsOf(update.state);
          caretMoved.current?.(stats.line, stats.column);
          selectionStats.current?.(stats);
        }),
      ] : highlightSelectionMatches(),
    ];
  };
  /** After the change marks, so the chevrons sit against the text as an IDE's do. */
  const foldingExtension = (): Extension => (reading.current.folding ? codeFoldingExtension({ unfold: foldLabel.current, path: preview.path }) : []);
  const decorationsExtension = (): Extension => (colorHintsRef.current ? codeDecorationsExtension({ path: preview.path }) : []);
  const mergeExtension = (against: string | undefined): Extension => against === undefined ? [] : unifiedMergeView({
    original: against, gutter: true, highlightChanges: false, syntaxHighlightDeletions: false,
    mergeControls: (type, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `cm-chunk-action cm-chunk-${type}`;
      button.textContent = mergeLabels.current[type];
      // On mouse down, so the editor keeps the selection; a key press arrives as a click.
      button.onmousedown = action;
      button.onclick = (event) => { if (event.detail === 0) action(event); };
      return button;
    },
  });

  useEffect(() => {
    if (!host.current) return;
    setInlineDiff(null);
    setTopLineState(1);
    const clearLink = (view: EditorView) => { if (view.state.field(link).size) view.dispatch({ effects: setLink.of(null) }); };
    let active = true;
    let fontLayoutPending = false;
    let fontLayoutFrame = 0;
    let tokenTimer = 0;
    let tokenRun = 0;
    let hoverTimer = 0;
    let hoverKey = '';
    let hoverActive = false;
    let lastHoverPoint = { x: 0, y: 0 };

    const clearSymbolHover = (point?: { x: number; y: number }) => {
      if (hoverTimer) {
        window.clearTimeout(hoverTimer);
        hoverTimer = 0;
      }
      hoverKey = '';
      if (hoverActive) {
        hoverActive = false;
        symbolHover.current?.(null, point ?? lastHoverPoint);
      }
    };

    const refreshFontLayout = (view: EditorView) => {
      if (!fontLayoutPending || fontLayoutFrame || view.compositionStarted) return;
      fontLayoutFrame = requestAnimationFrame(() => {
        fontLayoutFrame = 0;
        if (view.compositionStarted) return;
        fontLayoutPending = false;
        // requestMeasure alone can keep old character widths when the line height is unchanged.
        const scroll = view.scrollSnapshot();
        view.setState(view.state);
        view.dispatch({ effects: scroll });
      });
    };
    const tokenize = (view: EditorView) => {
      const run = ++tokenRun;
      const doc = view.state.doc.toString();
      void codeTokens(doc, preview.path).then((tokens) => {
        // An answer for text since edited would colour the wrong ranges; the next run follows.
        if (!active || !tokens || run !== tokenRun || view.state.doc.toString() !== doc) return;
        const styles = tokens.styles.map(({ color, italic }) => Decoration.mark({ attributes: { style: `${color ? `color:${color};` : ''}${italic ? 'font-style:italic;' : ''}` } }));
        const marks: Range<Decoration>[] = [];
        const { ranges } = tokens;
        const end = view.state.doc.length;
        for (let index = 0; index + 2 < ranges.length; index += 3) {
          const from = ranges[index]!, to = Math.min(ranges[index + 1]!, end);
          if (to > from) marks.push(styles[ranges[index + 2]!]!.range(from, to));
        }
        view.dispatch({ effects: setSyntax.of(Decoration.set(marks, true)) });
      });
    };
    function scheduleTokens(view: EditorView) {
      window.clearTimeout(tokenTimer);
      tokenTimer = window.setTimeout(() => tokenize(view), RETOKENIZE_MS);
    }

    const handlersExtension = (): Extension => [
      lineNumbers({ domEventHandlers: {
        mousedown(view, block, event) {
          if (!(event instanceof MouseEvent) || event.button !== 0) return false;
          const line = view.state.doc.lineAt(block.from);
          // In editing mode, clicking a line number selects the line (Alt-click still quotes it); in read-only mode it quotes directly.
          if (editingRef.current && !event.altKey) {
            const to = line.number < view.state.doc.lines ? view.state.doc.line(line.number + 1).from : line.to;
            view.dispatch({ selection: EditorSelection.single(line.from, to) });
            view.focus();
            return true;
          }
          if (!reference.current) return false;
          reference.current({ path: preview.path, line: line.number, text: line.text });
          return true;
        },
        contextmenu(view, block, event) {
          if (!menu.current || !(event instanceof MouseEvent)) return false;
          event.preventDefault();
          const line = view.state.doc.lineAt(block.from);
          view.dispatch({ selection: { anchor: line.from } });
          menu.current({ line: line.number, column: 1, gutter: true }, { x: event.clientX, y: event.clientY });
          return true;
        },
      } }),
      EditorView.domEventHandlers({
        mousemove(event, view) {
          const at = (symbol.current || symbolHover.current) && modifier(event) ? symbolAt(view, event.clientX, event.clientY) : undefined;
          const linkAt = symbol.current ? at : undefined;
          const current = view.state.field(link).iter();
          if (!(linkAt ? current.value && current.from === linkAt.from && current.to === linkAt.to : !current.value)) {
            view.dispatch({ effects: setLink.of(linkAt ? { from: linkAt.from, to: linkAt.to } : null) });
          }
          if (symbolHover.current) {
            if (!at) {
              clearSymbolHover({ x: event.clientX, y: event.clientY });
            } else {
              const nextKey = `${at.line}:${at.column}:${at.word}`;
              if (nextKey !== hoverKey) {
                clearSymbolHover({ x: event.clientX, y: event.clientY });
                hoverKey = nextKey;
                const point = { x: event.clientX, y: event.clientY };
                lastHoverPoint = point;
                const payload: SymbolAt = { word: at.word, line: at.line, column: at.column };
                hoverTimer = window.setTimeout(() => {
                  hoverTimer = 0;
                  if (!active || hoverKey !== nextKey) return;
                  hoverActive = true;
                  symbolHover.current?.(payload, point);
                }, HOVER_DELAY_MS);
              }
            }
          }
          return false;
        },
        mouseleave(event, view) {
          clearLink(view);
          clearSymbolHover({ x: event.clientX, y: event.clientY });
          return false;
        },
        keyup(event, view) {
          if (!modifier(event)) {
            clearLink(view);
            clearSymbolHover();
          }
          return false;
        },
        mousedown(event, view) {
          if (event.button !== 0 || !modifier(event) || !symbol.current) return false;
          const at = symbolAt(view, event.clientX, event.clientY);
          if (!at) return false;
          event.preventDefault();
          clearLink(view);
          clearSymbolHover({ x: event.clientX, y: event.clientY });
          // Move the primary selection to the clicked identifier before navigating so history records
          // this location even if the reader scrolled here without clicking the document first.
          view.dispatch({ selection: EditorSelection.cursor(at.from) });
          caretMoved.current?.(at.line, at.column);
          symbol.current({ word: at.word, line: at.line, column: at.column }, 'definition', { x: event.clientX, y: event.clientY });
          return true;
        },
        contextmenu(event, view) {
          if (menu.current) {
            event.preventDefault();
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
            const selection = view.state.selection.main;
            const inSelection = !selection.empty && selection.from <= pos && pos <= selection.to;
            const word = symbolAtPos(view, pos);
            if (!inSelection) view.dispatch({ selection: word ? { anchor: word.from, head: word.to } : { anchor: pos } });
            const head = inSelection ? selection.head : pos;
            const line = view.state.doc.lineAt(head);
            menu.current({
              line: line.number, column: head - line.from + 1,
              ...(word ? { symbol: { word: word.word, line: word.line, column: word.column } } : {}),
              ...(inSelection ? { selection: view.state.sliceDoc(selection.from, selection.to) } : {}),
            }, { x: event.clientX, y: event.clientY });
            return true;
          }
          const at = symbol.current ? symbolAt(view, event.clientX, event.clientY) : undefined;
          if (!at) return false;
          // Inside a longer selection the browser's own menu stays, for Copy.
          const selection = view.state.selection.main;
          if (selection.from <= at.from && at.to <= selection.to && selection.to - selection.from > at.to - at.from) return false;
          event.preventDefault();
          view.dispatch({ selection: { anchor: at.from, head: at.to } });
          symbol.current?.({ word: at.word, line: at.line, column: at.column }, 'menu', { x: event.clientX, y: event.clientY });
          return true;
        },
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          scheduleTokens(update.view);
          setDocLineCount(update.state.doc.lines);
          setDocTick((value) => value + 1);
        }
        if (update.selectionSet || update.docChanged) {
          const lineNo = update.state.doc.lineAt(update.state.selection.main.head).number;
          setCursorLine((previous) => (previous === lineNo ? previous : lineNo));
        }
        if (fontLayoutPending) refreshFontLayout(update.view);
        const wasSearchOpen = searchPanelOpen(update.startState);
        const isSearchOpen = searchPanelOpen(update.state);
        if (wasSearchOpen && !isSearchOpen) {
          setSearchUi(null);
        } else if (isSearchOpen) {
          const queryChanged = !getSearchQuery(update.startState).eq(getSearchQuery(update.state));
          if (!wasSearchOpen || queryChanged || update.docChanged || update.selectionSet) {
            const currentQuery = getSearchQuery(update.state);
            setSearchUi({
              view: update.view,
              snapshot: { query: currentQuery, summary: countSearchMatches(update.state, currentQuery) },
            });
            if (!wasSearchOpen) {
              searchFocusCounter.current += 1;
              setSearchFocus({ target: 'find', token: searchFocusCounter.current });
            }
          }
        }
      }),
    ];

    const extensions = (): Extension[] => [
      editCompartment.of(editExtension(editingRef.current)),
      indentCompartment.of(indentExtension(indentRef.current)),
      wrapCompartment.of(wordWrapRef.current ? EditorView.lineWrapping : []),
      mergeCompartment.of(mergeExtension(originalRef.current)),
      themeCompartment.of(EditorView.theme({}, { dark: darkRef.current })),
      EditorState.allowMultipleSelections.of(true),
      EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': preview.path }),
      highlightActiveLine(),
      readingCompartment.of(readingExtension()),
      decorationsCompartment.of(decorationsExtension()),
      search({
        top: true,
        literal: true,
        createPanel: () => {
          const dom = document.createElement('div');
          dom.className = 'cm-search-sentinel';
          dom.setAttribute('aria-hidden', 'true');
          return { dom };
        },
        scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: 'nearest', yMargin: SEARCH_SCROLL_MARGIN }),
      }),
      keymap.of([
        { key: 'Mod-f', preventDefault: true, run: (targetView) => openCodeSearch(targetView, false) },
        {
          key: isApplePlatform ? 'Mod-Alt-f' : 'Ctrl-h',
          preventDefault: true,
          run: (targetView) => openCodeSearch(targetView, !targetView.state.readOnly),
        },
        ...searchKeymap,
      ]),
      syntax, link, flash,
      blameCompartment.of(blameExtension(blameRef.current)),
      handlersExtension(),
      changesCompartment.of(changeGutterExtension(baselineRef.current)),
      foldingCompartment.of(foldingExtension()),
      codeSearchTheme,
      EditorView.theme({
        '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'transparent', fontSize: '12px' },
        '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono)', lineHeight: '20px' },
        '.cm-font-metrics': { position: 'absolute', insetInlineStart: 0, top: 0, visibility: 'hidden', width: 'max-content', whiteSpace: 'pre', fontFamily: 'var(--font-mono)', lineHeight: 'normal' },
        '.cm-gutters': { backgroundColor: 'var(--bg-card)', backdropFilter: 'blur(8px)', color: 'var(--fg-4)', border: 'none', cursor: 'pointer' },
        '.cm-lineNumbers .cm-gutterElement': { paddingLeft: '12px', paddingRight: '12px' },
        '.cm-lineNumbers .cm-gutterElement:hover': { color: 'var(--accent)' },
        '.cm-change-gutter .cm-change-interactive': { cursor: 'pointer' },
        '.cm-change-gutter .cm-change-interactive:hover': { filter: 'brightness(1.15)' },
        '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
        '.cm-activeLineGutter': { backgroundColor: 'var(--bg-hover)', color: 'var(--fg-2)' },
        '.cm-flash-line': { backgroundColor: 'var(--accent-soft)' },
        '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--accent-soft) !important' },
        '.cm-selectionMatch': { backgroundColor: 'var(--bg-active)' },
        // The word at the caret is marked while the reader is in the file; a file just opened has its caret parked on the first word.
        '&.cm-caret-reading:not(.cm-focused) .cm-selectionMatch': { backgroundColor: 'transparent' },
        '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
        '.cm-symbol-link, .cm-symbol-link *': { color: 'var(--accent) !important', textDecoration: 'underline', cursor: 'pointer' },
        '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--bg-active)', outline: '1px solid var(--line-strong)' },
        '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'transparent', color: 'var(--danger)' },
        '.cm-foldGutter .cm-gutterElement': { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '16px', paddingRight: '4px', color: 'var(--fg-4)' },
        '.cm-foldGutter .cm-gutterElement:hover': { color: 'var(--fg)' },
        '.cm-foldGutter svg': { width: '12px', height: '12px' },
        '.cm-foldGutter .cm-fold-open': { display: 'flex', opacity: '0', transition: 'opacity var(--duration-fast) var(--ease-standard)' },
        '.cm-gutters:hover .cm-foldGutter .cm-fold-open': { opacity: '1' },
        '.cm-foldGutter .cm-fold-closed': { display: 'flex', color: 'var(--fg-2)' },
        '.cm-foldPlaceholder': { display: 'inline-block', margin: '0 2px', padding: '0 4px', border: 'none', borderRadius: 'var(--radius-sm)', backgroundColor: 'var(--bg-active)', color: 'var(--fg-3)', cursor: 'pointer' },
        '&.cm-focused': { outline: 'none' },
      }),
    ];

    const config = extensions();
    if (stateKey?.startsWith('workspace:') && stores) editorSessions.watchWorkspace(stores);
    const sessionHandle = stateKey ? editorSessions.attach(stateKey) : undefined;
    const restored = stateKey ? editorSessions.take(stateKey, normalizeLines(text)) : undefined;
    const initialTarget = initialTargetRef.current;
    const hasInitialTarget = Boolean(initialTarget?.line);
    const hasRestoredScroll = Boolean(
      restored && (restored.scrollTop > 0 || restored.scrollLeft > 0 || !initialTarget?.restore || (initialTarget.line ?? 1) <= 1),
    );
    restoredScroll.current = hasRestoredScroll;
    pendingScrollRestore.current = Boolean(hasRestoredScroll || hasInitialTarget);
    lastScrollRef.current = { top: restored?.scrollTop ?? 0, left: restored?.scrollLeft ?? 0 };
    const initialState = restored
      ? EditorState.fromJSON(restored.state, { extensions: config }, reading.current.folding ? sessionFields : { history: historyField })
      : EditorState.create({ doc: text, extensions: config });

    const draftProject = draftProjectOf(stateKey, preview.path);
    const view = new EditorView({
      parent: host.current,
      state: initialState,
      dispatchTransactions: (transactions, target) => {
        // Check at dispatch time: another editor can take the last draft slot after this one opened.
        // Undo and redo also arrive here, including CodeMirror transactions that bypass change filters.
        const last = transactions.at(-1);
        if (last && draftProject && editingRef.current && transactions.some((transaction) => transaction.docChanged)
          && fileDrafts.full() && !fileDrafts.get(draftProject, preview.path)) {
          const next = last.newDoc.toString();
          if (next !== normalizeLines(diskText.current)) {
            // The file-editing handler already reports the full draft pool.
            callbacks.current.onChange?.(next);
            return;
          }
        }
        target.update(transactions);
      },
    });
    editor.current = view;
    editorPath.current = preview.path;
    appliedBaseline.current = baselineRef.current;
    rebuild.current = (next) => {
      view.setState(EditorState.create({ doc: next, extensions: extensions() }));
      appliedBaseline.current = baselineRef.current;
      setSearchUi(null);
      setDocLineCount(view.state.doc.lines);
      setDocTick((value) => value + 1);
      tokenize(view);
    };
    appliedDark.current = darkRef.current;

    let frame = 0;
    const reportView = () => {
      if (!active) return;
      const { doc } = view.state;
      const top = view.scrollDOM.scrollTop;
      const left = view.scrollDOM.scrollLeft;
      if (view.scrollDOM.isConnected) lastScrollRef.current = { top, left };
      const first = doc.lineAt(view.lineBlockAtHeight(top).from).number;
      setTopLineState((previous) => (previous === first ? previous : first));
      topLine.current?.(first);
      viewport.current?.(first, doc.lineAt(view.lineBlockAtHeight(top + view.scrollDOM.clientHeight).from).number);
    };
    reportViewRef.current = reportView;

    const scrolled = () => {
      if (pendingScrollRestore.current) return;
      if (view.scrollDOM.isConnected) {
        lastScrollRef.current = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
      }
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!active || pendingScrollRestore.current) return;
        reportView();
      });
    };

    let restoreFrame = 0;
    let restoreCancelled = false;
    cancelScrollRestore.current = () => {
      restoreCancelled = true;
      if (restoreFrame) {
        cancelAnimationFrame(restoreFrame);
        restoreFrame = 0;
      }
    };

    if (restored && hasRestoredScroll) {
      const applyRestoredScroll = () => {
        if (!active || restoreCancelled) return;
        view.scrollDOM.scrollTop = restored.scrollTop;
        view.scrollDOM.scrollLeft = restored.scrollLeft;
        lastScrollRef.current = { top: view.scrollDOM.scrollTop || restored.scrollTop, left: view.scrollDOM.scrollLeft || restored.scrollLeft };
      };
      applyRestoredScroll();
      view.requestMeasure({
        read: () => undefined,
        write: () => {
          if (!active || restoreCancelled) return;
          applyRestoredScroll();
          restoreFrame = requestAnimationFrame(() => {
            restoreFrame = 0;
            if (!active || restoreCancelled) return;
            applyRestoredScroll();
            view.requestMeasure({
              read: () => undefined,
              write: () => {
                if (!active || restoreCancelled) return;
                applyRestoredScroll();
                // If scrollTop was still clamped near 0 despite a non-zero saved offset, scroll the
                // saved caret or target line into view so the reader never lands back at line 1.
                if (restored.scrollTop > 2 && view.scrollDOM.scrollTop < 2) {
                  const fallbackPos = initialTargetRef.current?.line
                    ? view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, initialTargetRef.current.line))).from
                    : view.state.selection.main.head;
                  if (fallbackPos > 0) {
                    view.dispatch({ effects: EditorView.scrollIntoView(fallbackPos, { y: 'start' }) });
                  }
                }
                pendingScrollRestore.current = false;
                restoredScroll.current = false;
                reportView();
              },
            });
          });
        },
      });
    }

    // Measure outside the scroller so long lines and scrolling do not resize the sample.
    const fontSample = document.createElement('span');
    fontSample.className = 'cm-font-metrics';
    fontSample.setAttribute('aria-hidden', 'true');
    fontSample.textContent = '0123456789 abcdefghijklmnopqrstuvwxyz';
    view.dom.appendChild(fontSample);
    let previousFontSize: DOMRectReadOnly | undefined;
    const fontObserver = new ResizeObserver(([entry]) => {
      const size = entry?.contentRect;
      if (!size?.width) return;
      const previous = previousFontSize;
      previousFontSize = size;
      if (!previous || (previous.width === size.width && previous.height === size.height)) return;
      fontLayoutPending = true;
      refreshFontLayout(view);
    });
    fontObserver.observe(fontSample);
    const finishComposition = () => refreshFontLayout(view);
    view.contentDOM.addEventListener('compositionend', finishComposition);
    const onWindowKeyUp = (event: KeyboardEvent) => {
      if (!modifier(event)) {
        clearLink(view);
        clearSymbolHover();
      }
    };
    const onWindowBlur = () => {
      clearLink(view);
      clearSymbolHover();
    };
    window.addEventListener('keyup', onWindowKeyUp);
    window.addEventListener('blur', onWindowBlur);

    const stats = selectionStatsOf(view.state);
    setCursorLine(stats.line);
    setDocLineCount(view.state.doc.lines);
    setDocTick((value) => value + 1);
    if (restored || !hasInitialTarget || initialTargetRef.current?.restore) {
      caretMoved.current?.(stats.line, stats.column);
      selectionStats.current?.(stats);
    }

    scrolled();
    view.scrollDOM.addEventListener('scroll', scrolled, { passive: true });
    if (!editingRef.current) view.dom.querySelector('.cm-lineNumbers')?.setAttribute('title', t`引用这一行`);
    tokenize(view);
    return () => {
      active = false;
      const wasPendingRestore = pendingScrollRestore.current;
      cancelScrollRestore.current?.();
      cancelScrollRestore.current = undefined;
      reportViewRef.current = undefined;
      pendingScrollRestore.current = false;
      restoredScroll.current = false;
      clearSymbolHover();
      window.removeEventListener('keyup', onWindowKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      fontObserver.disconnect();
      view.contentDOM.removeEventListener('compositionend', finishComposition);
      cancelAnimationFrame(fontLayoutFrame);
      window.clearTimeout(tokenTimer);
      cancelAnimationFrame(frame);
      view.scrollDOM.removeEventListener('scroll', scrolled);
      if (sessionHandle) {
        sessionHandle.release();
        const selection = view.state.selection;
        const scrollTop = !wasPendingRestore && view.scrollDOM.isConnected ? view.scrollDOM.scrollTop : lastScrollRef.current.top;
        const scrollLeft = !wasPendingRestore && view.scrollDOM.isConnected ? view.scrollDOM.scrollLeft : lastScrollRef.current.left;
        const hasInteractiveState = foldedRanges(view.state).size > 0 || selection.ranges.length > 1
          || selection.main.from !== 0 || selection.main.to !== 0
          || scrollTop > 0 || scrollLeft > 0
          || undoDepth(view.state) > 0 || redoDepth(view.state) > 0;
        if (!sessionHandle.dropped && hasInteractiveState) {
          editorSessions.save(sessionHandle.key, view, sessionFields, { scrollTop, scrollLeft });
        }
      }
      editor.current = undefined;
      editorPath.current = undefined;
      rebuild.current = undefined;
      setSearchUi(null);
      setReplaceOpen(false);
      setInlineDiff(null);
      view.destroy();
    };
  }, [preview.path, stateKey, stores]);

  useEffect(() => {
    const view = editor.current;
    if (!view || view.state.doc.toString() === normalizeLines(text)) return;
    // Text from outside (the file read again, a draft dropped, or edited in another split): keep viewport & approximate caret.
    const top = view.scrollDOM.scrollTop;
    const left = view.scrollDOM.scrollLeft;
    const prevHead = view.state.selection.main.head;
    rebuild.current?.(text);
    const updated = editor.current;
    if (updated) {
      const head = Math.min(prevHead, updated.state.doc.length);
      updated.dispatch({ selection: { anchor: head } });
      updated.scrollDOM.scrollTop = top;
      updated.scrollDOM.scrollLeft = left;
    }
  }, [text]);

  const prevEditing = useRef(editing);
  useEffect(() => {
    const view = editor.current;
    const turnedOn = !prevEditing.current && editing;
    prevEditing.current = editing;
    if (!view) return;
    view.dispatch({ effects: [editCompartment.reconfigure(editExtension(editing)), readingCompartment.reconfigure(readingExtension())] });
    const gutter = view.dom.querySelector('.cm-lineNumbers');
    if (gutter) {
      if (editing) gutter.removeAttribute('title');
      else gutter.setAttribute('title', t`引用这一行`);
    }
    if (turnedOn) view.focus();
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    editor.current?.dispatch({ effects: indentCompartment.reconfigure(indentExtension(resolvedIndent)) });
  }, [resolvedIndent.kind, resolvedIndent.size]);

  useEffect(() => {
    editor.current?.dispatch({ effects: wrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
  }, [wordWrap]);

  useEffect(() => { editor.current?.dispatch({ effects: mergeCompartment.reconfigure(mergeExtension(original)) }); }, [original]);
  const readingSet = useRef({ caret, folding });
  useEffect(() => {
    const view = editor.current;
    if (!view || (readingSet.current.caret === caret && readingSet.current.folding === folding)) return;
    readingSet.current = { caret, folding };
    view.dispatch({ effects: [readingCompartment.reconfigure(readingExtension()), foldingCompartment.reconfigure(foldingExtension()), editCompartment.reconfigure(editExtension(editing))] });
  }, [caret, folding]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    editor.current?.dispatch({ effects: decorationsCompartment.reconfigure(colorHints ? codeDecorationsExtension({ path: preview.path }) : []) });
  }, [colorHints, preview.path]);

  useEffect(() => {
    const view = editor.current;
    if (!view || appliedBaseline.current === baseline) return;
    appliedBaseline.current = baseline;
    setInlineDiff(null);
    view.dispatch({ effects: changesCompartment.reconfigure(changeGutterExtension(baseline)) });
    setDocTick((value) => value + 1);
  }, [baseline]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { editor.current?.dispatch({ effects: blameCompartment.reconfigure(blameExtension(blame)) }); }, [blame]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const view = editor.current;
    if (!view || !target?.line) {
      if (pendingScrollRestore.current && !restoredScroll.current) {
        pendingScrollRestore.current = false;
        reportViewRef.current?.();
      }
      return;
    }
    let alive = true;
    let settleFrame = 0;
    const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, target.line)));
    if (target.restore) {
      if (restoredScroll.current) {
        restoredScroll.current = false;
        return;
      }
      pendingScrollRestore.current = true;
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'start' }) });
      view.requestMeasure({
        read: () => undefined,
        write: () => {
          if (!alive || editor.current !== view) return;
          view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'start' }) });
          settleFrame = requestAnimationFrame(() => {
            settleFrame = 0;
            if (!alive || editor.current !== view) return;
            pendingScrollRestore.current = false;
            reportViewRef.current?.();
          });
        },
      });
      return () => {
        alive = false;
        cancelAnimationFrame(settleFrame);
      };
    }
    cancelScrollRestore.current?.();
    restoredScroll.current = false;
    pendingScrollRestore.current = true;
    const anchor = Math.min(line.to, line.from + Math.max(0, (target.column ?? 1) - 1));
    view.dispatch({ selection: { anchor }, effects: [EditorView.scrollIntoView(anchor, { y: 'center' }), setFlash.of(line.from)] });
    const stats = selectionStatsOf(view.state);
    setCursorLine((previous) => (previous === stats.line ? previous : stats.line));
    if (!reading.current.caret && !editingRef.current) {
      caretMoved.current?.(stats.line, stats.column);
      selectionStats.current?.(stats);
    }
    view.requestMeasure({
      read: () => undefined,
      write: () => {
        if (!alive || editor.current !== view) return;
        view.dispatch({ effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
        settleFrame = requestAnimationFrame(() => {
          settleFrame = 0;
          if (!alive || editor.current !== view) return;
          pendingScrollRestore.current = false;
          reportViewRef.current?.();
        });
      },
    });
    const clearFlash = () => { if (editor.current === view) view.dispatch({ effects: setFlash.of(null) }); };
    const timer = window.setTimeout(clearFlash, FLASH_MS);
    return () => {
      alive = false;
      cancelAnimationFrame(settleFrame);
      window.clearTimeout(timer);
      clearFlash();
    };
  }, [preview.path, target?.line, target?.column, target?.restore, target?.token]);

  useEffect(() => {
    const view = editor.current;
    if (!view || !command) return;
    const run = {
      find: (targetView: EditorView) => openCodeSearch(targetView, false),
      fold: foldCode,
      unfold: unfoldCode,
      foldAll,
      unfoldAll,
      selectAll: (targetView: EditorView) => { targetView.dispatch({ selection: { anchor: 0, head: targetView.state.doc.length } }); return true; },
      undo,
      redo,
      comment: toggleComment,
      duplicateLine: copyLineDown,
      deleteLine,
      moveLineUp,
      moveLineDown,
      selectNextOccurrence,
    }[command.name];
    run(view);
    if (command.name !== 'find') view.focus();
  }, [command?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const view = editor.current;
    if (!view || appliedDark.current === dark) return;
    view.dispatch({ effects: themeCompartment.reconfigure(EditorView.theme({}, { dark })) });
    appliedDark.current = dark;
  }, [dark]);

  const stickyItems = useMemo(() => {
    if (!stickyScroll || !outline?.length) return [];
    const chain = stickyScopesAt(outline, topLineState);
    if (!chain.length) return [];
    const activeView = editorPath.current === preview.path ? editor.current : undefined;
    const doc = activeView?.state.doc;
    const fallbackLines = doc ? undefined : normalizeLines(text).split('\n');
    return chain.map((item) => {
      const sourceText = doc && item.line >= 1 && item.line <= doc.lines
        ? doc.line(item.line).text
        : (fallbackLines?.[item.line - 1] ?? item.name);
      return { item, sourceText };
    });
  }, [stickyScroll, outline, topLineState, preview.path, text, docTick]);

  const changeHunks = useMemo<readonly ChangeHunk[]>(() => {
    if (baseline === undefined) return [];
    const activeView = editorPath.current === preview.path ? editor.current : undefined;
    return activeView ? readChangeHunks(activeView.state) : [];
  }, [baseline, preview.path, docTick]);

  const searchMatchLines = useMemo(() => {
    if (!searchUi) return [];
    const { view, snapshot } = searchUi;
    if (!snapshot.query.search || !snapshot.query.valid) return [];
    const lines: number[] = [];
    const seen = new Set<number>();
    const cursor = snapshot.query.getCursor(view.state);
    let prevFrom = -1;
    let prevTo = -1;
    for (let step = cursor.next(); !step.done; step = cursor.next()) {
      const { from, to } = step.value;
      if (from === prevFrom && to === prevTo) break;
      prevFrom = from;
      prevTo = to;
      const lineNo = view.state.doc.lineAt(from).number;
      if (!seen.has(lineNo)) {
        seen.add(lineNo);
        lines.push(lineNo);
        if (lines.length >= MAX_RULER_MATCHES) break;
      }
    }
    return lines;
  }, [searchUi]);

  const scrollToDeclaration = (lineNumber: number) => {
    const view = editor.current;
    if (!view) return;
    const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber));
    const line = view.state.doc.line(clamped);
    const block = view.lineBlockAt(line.from);
    view.scrollDOM.scrollTo({ top: Math.max(0, block.top - 4), behavior: 'smooth' });
    view.dispatch({ selection: { anchor: line.from } });
  };

  const totalLines = Math.max(1, docLineCount);
  const showRuler = changeHunks.length > 0 || searchMatchLines.length > 0 || cursorLine > 0;

  return <div className="relative flex min-h-0 flex-1 flex-col">
    {/* The diff palette of `MergeDiff`, while the document is shown against another. */}
    <div ref={host} className={cn('min-h-0 flex-1 overflow-hidden', original !== undefined && 'cm-host')} />
    {stickyItems.length > 0 && (
      <div
        role="navigation"
        aria-label={t`当前作用域`}
        className="absolute inset-x-0 top-0 z-10 flex flex-col bg-card/95 backdrop-blur-sm edge-b"
      >
        {stickyItems.map(({ item, sourceText }) => (
          <button
            key={`${item.line}:${item.column}:${item.name}`}
            type="button"
            onClick={() => scrollToDeclaration(item.line)}
            className="group flex h-5 w-full items-center gap-0 pr-4 text-left font-mono text-xs leading-5 text-fg-2 transition-colors hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:outline-none"
          >
            <span className="w-11 shrink-0 select-none pr-3 text-right tabular-nums text-fg-4 group-hover:text-accent">
              {item.line}
            </span>
            <span className="min-w-0 flex-1 truncate whitespace-pre">
              {sourceText}
            </span>
          </button>
        ))}
      </div>
    )}
    {showRuler && (
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 z-10 w-1.5"
      >
        {changeHunks.map((hunk, index) => {
          const topPct = ((hunk.startLine - 1) / totalLines) * 100;
          const heightPct = Math.max(0.4, ((hunk.endLine - hunk.startLine + 1) / totalLines) * 100);
          const color = hunk.kind === 'added'
            ? 'var(--diff-add-marker)'
            : hunk.kind === 'deleted'
              ? 'var(--diff-del-marker)'
              : 'var(--accent)';
          return (
            <span
              key={`hunk-${index}-${hunk.startLine}`}
              className="absolute inset-x-0 rounded-small opacity-85"
              style={{ top: `${topPct}%`, height: `${heightPct}%`, minHeight: '2px', backgroundColor: color }}
            />
          );
        })}
        {searchMatchLines.map((lineNo) => (
          <span
            key={`match-${lineNo}`}
            className="absolute inset-x-0 h-0.5 rounded-small bg-warning/85"
            style={{ top: `${((lineNo - 1) / totalLines) * 100}%` }}
          />
        ))}
        <span
          className="absolute inset-x-0 h-0.5 bg-accent/45"
          style={{ top: `${((Math.min(cursorLine, totalLines) - 1) / totalLines) * 100}%` }}
        />
      </div>
    )}
    {searchUi && (
      <CodeSearchBar
        view={searchUi.view}
        editable={editing}
        snapshot={searchUi.snapshot}
        replaceOpen={replaceOpen}
        onReplaceOpenChange={setReplaceOpen}
        focusRequest={searchFocus}
      />
    )}
    {inlineDiff && (
      <CodeInlineDiffPopover
        hunk={inlineDiff.hunk}
        point={inlineDiff.point}
        canRevert={Boolean(onRevertChange && original === undefined)}
        {...(onRevertChange ? { onRevert: onRevertChange } : {})}
        onClose={() => setInlineDiff(null)}
      />
    )}
  </div>;
}
