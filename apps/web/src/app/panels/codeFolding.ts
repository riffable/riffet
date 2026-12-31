import type { EditorState, Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { codeFolding, foldAll, foldCode, foldGutter, foldKeymap, foldService, unfoldAll, unfoldCode } from '@codemirror/language';

/*
 * Folding without a parser: the shown file has TextMate tokens for colour, not a syntax tree, so the
 * blocks are found from the text, as an IDE's fallback folding does. A line folds when it opens a
 * region marker, a run of imports, a block/HTML comment, a brace/paren/bracket block, an XML/HTML
 * element (or multi-line start tag), or—for indentation-scoped formats—an indented block.
 * Delimiters inside strings and comments are skipped; scans are bounded by SCAN_CHARS.
 */

/** Characters read past a line looking for its closing token: a class body can run to the end of a large file. */
const SCAN_CHARS = 2_000_000;
const IMPORT = /^\s*import\s/;
const BLANK = /^\s*$/;

const REGION_PATTERNS: ReadonlyArray<{ open: RegExp; close: RegExp }> = [
  { open: /^\s*\/\/\s*#?region\b/i, close: /^\s*\/\/\s*#?endregion\b/i },
  { open: /^\s*#\s*#?region\b/i, close: /^\s*#\s*#?endregion\b/i },
  { open: /^\s*<!--\s*#?region\b/i, close: /^\s*<!--\s*#?endregion\b/i },
];

const INDENT_FOLD_EXTS = new Set(['py', 'pyi', 'yml', 'yaml', 'toml', 'coffee', 'pug', 'sass', 'styl', 'nim']);
const MARKUP_FOLD_EXTS = new Set([
  'xml', 'html', 'htm', 'xhtml', 'svg', 'jsx', 'tsx', 'vue', 'svelte',
  'plist', 'xaml', 'csproj', 'vbproj', 'fsproj', 'props', 'targets', 'pom',
  'xsl', 'xslt', 'xsd', 'wsdl', 'rss', 'atom', 'mathml', 'fxml', 'axml', 'uxml',
]);
const TAG_HEAD_START = /^\s*<[A-Za-z_][\w.:-]*(?=$|[\s/>])/;
const TAG_NAME_START = /[A-Za-z_]/;
const TAG_NAME_CHAR = /[\w.:-]/;
const TOML_SECTION = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

type Mode = 'code' | 'line-comment' | 'block-comment' | 'string' | 'char' | 'raw-string';
type Delimiter = '{' | '}' | '(' | ')' | '[' | ']';

function extensionOf(path: string | undefined): string {
  if (!path) return '';
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

function indentWidth(text: string, tabSize: number): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += tabSize - (width % tabSize);
    else break;
  }
  return width;
}

/**
 * Walks text from `from`, calling `visit` with each brace/paren/bracket that is code (not in a
 * string or comment); `visit` returns true to stop. Starts in code.
 */
function scanDelimiters(state: EditorState, from: number, to: number, visit: (char: Delimiter, at: number) => boolean): void {
  let mode: Mode = 'code';
  const text = state.doc.sliceString(from, to);
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    switch (mode) {
      case 'code':
        if (char === '/' && next === '/') { mode = 'line-comment'; index++; }
        else if (char === '/' && next === '*') { mode = 'block-comment'; index++; }
        else if (char === '"' && next === '"' && text[index + 2] === '"') { mode = 'raw-string'; index += 2; }
        else if (char === '"') mode = 'string';
        else if (char === '\'') mode = 'char';
        else if ((char === '{' || char === '}' || char === '(' || char === ')' || char === '[' || char === ']') && visit(char, from + index)) return;
        break;
      case 'line-comment': if (char === '\n') mode = 'code'; break;
      case 'block-comment': if (char === '*' && next === '/') { mode = 'code'; index++; } break;
      case 'raw-string': if (char === '"' && next === '"' && text[index + 2] === '"') { mode = 'code'; index += 2; } break;
      case 'string': case 'char':
        if (char === '\\') index++;
        else if (char === (mode === 'string' ? '"' : '\'') || char === '\n') mode = 'code';
        break;
    }
  }
}

/** Explicit region markers: `// region`, `// #region`, `# region`, `<!-- region -->`. */
function regionBlock(state: EditorState, lineNumber: number, lineText: string, lineTo: number): { from: number; to: number } | null {
  const pair = REGION_PATTERNS.find((pattern) => pattern.open.test(lineText));
  if (!pair) return null;
  let depth = 1;
  let scanned = 0;
  for (let number = lineNumber + 1; number <= state.doc.lines; number++) {
    const candidate = state.doc.line(number);
    scanned += candidate.length + 1;
    if (scanned > SCAN_CHARS) return null;
    if (pair.open.test(candidate.text)) depth++;
    else if (pair.close.test(candidate.text)) {
      depth--;
      if (depth === 0) return { from: lineTo, to: candidate.to };
    }
  }
  return null;
}

/** The block a line opens with its last unclosed `{`, from after it to its `}` on a later line. */
function braceBlock(state: EditorState, lineFrom: number, lineTo: number): { from: number; to: number } | null {
  const open: number[] = [];
  scanDelimiters(state, lineFrom, lineTo, (char, at) => {
    if (char === '{') open.push(at);
    else if (char === '}') open.pop();
    return false;
  });
  const start = open.at(-1);
  if (start === undefined) return null;
  let depth = 0;
  let end = -1;
  scanDelimiters(state, start, Math.min(state.doc.length, start + SCAN_CHARS), (char, at) => {
    if (char === '{') depth++;
    else if (char === '}') depth--;
    if (depth === 0) { end = at; return true; }
    return false;
  });
  if (end < 0 || end <= lineTo) return null;
  return { from: start + 1, to: end };
}

/** Multi-line `(...)` or `[...]` block opened on the line and closed on a later line. */
function parenBracketBlock(state: EditorState, lineFrom: number, lineTo: number): { from: number; to: number } | null {
  const open: Array<{ char: '(' | '['; at: number }> = [];
  scanDelimiters(state, lineFrom, lineTo, (char, at) => {
    if (char === '(' || char === '[') open.push({ char, at });
    else if (char === ')') {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i]!.char === '(') { open.splice(i, 1); break; }
      }
    } else if (char === ']') {
      for (let i = open.length - 1; i >= 0; i--) {
        if (open[i]!.char === '[') { open.splice(i, 1); break; }
      }
    }
    return false;
  });
  const start = open.at(-1);
  if (!start) return null;
  const openChar = start.char;
  const closeChar = openChar === '(' ? ')' : ']';
  let depth = 0;
  let end = -1;
  scanDelimiters(state, start.at, Math.min(state.doc.length, start.at + SCAN_CHARS), (char, at) => {
    if (char === openChar) depth++;
    else if (char === closeChar) depth--;
    if (depth === 0) { end = at; return true; }
    return false;
  });
  if (end < 0 || end <= lineTo) return null;
  return { from: start.at + 1, to: end };
}

function commentBlock(state: EditorState, lineFrom: number, lineText: string): { from: number; to: number } | null {
  const at = lineText.search(/\S/);
  if (at < 0) return null;
  if (lineText.startsWith('/*', at)) {
    const open = lineFrom + at + 2;
    const close = state.doc.sliceString(open, Math.min(state.doc.length, open + SCAN_CHARS)).indexOf('*/');
    if (close < 0) return null;
    const end = open + close;
    return end > lineFrom + lineText.length ? { from: open, to: end } : null;
  }
  if (lineText.startsWith('<!--', at)) {
    const open = lineFrom + at + 4;
    const close = state.doc.sliceString(open, Math.min(state.doc.length, open + SCAN_CHARS)).indexOf('-->');
    if (close < 0) return null;
    const end = open + close;
    return end > lineFrom + lineText.length ? { from: open, to: end } : null;
  }
  return null;
}

/** A run of imports, blank lines between them included, folded after the first `import`. */
function importBlock(state: EditorState, lineNumber: number, lineText: string): { from: number; to: number } | null {
  if (!IMPORT.test(lineText) || (lineNumber > 1 && IMPORT.test(state.doc.line(lineNumber - 1).text))) return null;
  let last = lineNumber;
  for (let number = lineNumber + 1; number <= state.doc.lines; number++) {
    const text = state.doc.line(number).text;
    if (IMPORT.test(text)) last = number;
    else if (!BLANK.test(text)) break;
  }
  if (last === lineNumber) return null;
  const first = state.doc.line(lineNumber);
  return { from: first.from + lineText.indexOf('import') + 'import'.length, to: state.doc.line(last).to };
}

interface ParsedTag {
  kind: 'open' | 'self-closing' | 'close';
  name: string;
  start: number;
  /** Offset right after `>` or `/>`. */
  end: number;
}

/**
 * Reads one XML/HTML tag starting at `text[index] === '<'`, skipping quoted attribute values.
 * Returns `null` if `<` is not a valid tag or never closes within `text`.
 */
function parseTagAt(text: string, index: number): ParsedTag | null {
  const len = text.length;
  let pos = index + 1;
  if (pos >= len) return null;
  const closing = text[pos] === '/';
  if (closing) pos++;
  if (pos >= len || !TAG_NAME_START.test(text[pos]!)) return null;
  const nameStart = pos;
  while (pos < len && TAG_NAME_CHAR.test(text[pos]!)) pos++;
  const name = text.slice(nameStart, pos);
  if (pos < len) {
    const boundary = text[pos]!;
    if (boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) return null;
  }
  let quote: '"' | '\'' | null = null;
  while (pos < len) {
    const ch = text[pos]!;
    if (quote) {
      if (ch === quote) quote = null;
      pos++;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      pos++;
      continue;
    }
    if (ch === '<') return null;
    if (ch === '>') {
      if (closing) return { kind: 'close', name, start: index, end: pos + 1 };
      let back = pos - 1;
      while (back > nameStart && /\s/.test(text[back]!)) back--;
      const selfClosing = text[back] === '/';
      return { kind: selfClosing ? 'self-closing' : 'open', name, start: index, end: pos + 1 };
    }
    pos++;
  }
  return null;
}

/**
 * Cheap single-line pre-check confirming `lineText` opens at least one valid XML/HTML start tag
 * (either unclosed on this line or a multi-line start tag continuing past end-of-line) before
 * slicing up to `SCAN_CHARS` of the document.
 */
function hasOpenTagHeaderOnLine(lineText: string): boolean {
  let pos = 0;
  const len = lineText.length;
  const openNames: string[] = [];
  while (pos < len) {
    const lt = lineText.indexOf('<', pos);
    if (lt < 0) break;
    if (lineText.startsWith('<!--', lt)) {
      const end = lineText.indexOf('-->', lt + 4);
      if (end < 0) return openNames.length > 0;
      pos = end + 3;
      continue;
    }
    if (lineText.startsWith('<?', lt) || lineText.startsWith('<!', lt)) {
      const end = lineText.indexOf('>', lt + 2);
      if (end < 0) return openNames.length > 0;
      pos = end + 1;
      continue;
    }
    let cursor = lt + 1;
    if (cursor >= len) break;
    const closing = lineText[cursor] === '/';
    if (closing) cursor++;
    if (cursor >= len || !TAG_NAME_START.test(lineText[cursor]!)) {
      pos = lt + 1;
      continue;
    }
    const nameStart = cursor;
    while (cursor < len && TAG_NAME_CHAR.test(lineText[cursor]!)) cursor++;
    const name = lineText.slice(nameStart, cursor);
    if (cursor < len) {
      const boundary = lineText[cursor]!;
      if (boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) {
        pos = lt + 1;
        continue;
      }
    }
    let quote: '"' | '\'' | null = null;
    let closedAt = -1;
    let invalid = false;
    while (cursor < len) {
      const ch = lineText[cursor]!;
      if (quote) {
        if (ch === quote) quote = null;
        cursor++;
        continue;
      }
      if (ch === '"' || ch === '\'') {
        quote = ch;
        cursor++;
        continue;
      }
      if (ch === '<') {
        invalid = true;
        break;
      }
      if (ch === '>') {
        closedAt = cursor;
        break;
      }
      cursor++;
    }
    if (invalid) {
      pos = lt + 1;
      continue;
    }
    if (closedAt < 0) {
      if (!closing) return true;
      break;
    }
    if (closing) {
      for (let i = openNames.length - 1; i >= 0; i--) {
        if (openNames[i] === name) { openNames.splice(i, 1); break; }
      }
    } else {
      let back = closedAt - 1;
      while (back > nameStart && /\s/.test(lineText[back]!)) back--;
      if (lineText[back] !== '/') openNames.push(name);
    }
    pos = closedAt + 1;
  }
  return openNames.length > 0;
}

/**
 * XML/HTML element folding: folds non-self-closing `<tag ...>...</tag>` (including namespaced tags
 * like `<androidx.constraintlayout.widget.ConstraintLayout>`) and multi-line start tags
 * (`<View\n  android:... />`).
 */
function xmlTagBlock(state: EditorState, lineFrom: number, lineTo: number, path: string | undefined): { from: number; to: number } | null {
  if (path && !MARKUP_FOLD_EXTS.has(extensionOf(path))) return null;
  const lineText = state.doc.sliceString(lineFrom, lineTo);
  if (!lineText.includes('<')) return null;
  if (!path && !TAG_HEAD_START.test(lineText)) return null;
  if (!hasOpenTagHeaderOnLine(lineText)) return null;

  const limit = Math.min(state.doc.length, lineFrom + SCAN_CHARS);
  const windowText = state.doc.sliceString(lineFrom, limit);
  const lineLen = lineTo - lineFrom;

  // Find the last tag opened on this line that isn't already closed on this line.
  const openOnLine: ParsedTag[] = [];
  let pos = 0;
  while (pos < lineLen) {
    const lt = windowText.indexOf('<', pos);
    if (lt < 0 || lt >= lineLen) break;
    if (windowText.startsWith('<!--', lt)) {
      const end = windowText.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    if (windowText.startsWith('<?', lt) || windowText.startsWith('<!', lt)) {
      const end = windowText.indexOf('>', lt + 2);
      if (end < 0) break;
      pos = end + 1;
      continue;
    }
    const tag = parseTagAt(windowText, lt);
    if (!tag) {
      pos = lt + 1;
      continue;
    }
    if (tag.kind === 'self-closing') {
      // Multi-line self-closing start tag: `<View\n  android:... />`
      if (tag.end > lineLen) {
        let slash = tag.end - 2;
        while (slash > lt && windowText[slash] !== '/') slash--;
        return slash > lineLen ? { from: lineTo, to: lineFrom + slash } : { from: lineTo, to: lineFrom + tag.end };
      }
    } else if (tag.kind === 'open') {
      openOnLine.push(tag);
    } else if (tag.kind === 'close') {
      for (let i = openOnLine.length - 1; i >= 0; i--) {
        if (openOnLine[i]!.name === tag.name) { openOnLine.splice(i, 1); break; }
      }
    }
    pos = tag.end;
  }

  const target = openOnLine.at(-1);
  if (!target) return null;

  // Scan forward after the target opening tag for its matching closing tag (with nesting).
  let depth = 1;
  let scan = target.end;
  while (scan < windowText.length) {
    const lt = windowText.indexOf('<', scan);
    if (lt < 0) break;
    if (windowText.startsWith('<!--', lt)) {
      const end = windowText.indexOf('-->', lt + 4);
      if (end < 0) break;
      scan = end + 3;
      continue;
    }
    if (windowText.startsWith('<?', lt) || windowText.startsWith('<!', lt)) {
      const end = windowText.indexOf('>', lt + 2);
      if (end < 0) break;
      scan = end + 1;
      continue;
    }
    const next = parseTagAt(windowText, lt);
    if (!next) {
      scan = lt + 1;
      continue;
    }
    if (next.name === target.name) {
      if (next.kind === 'open') depth++;
      else if (next.kind === 'close') {
        depth--;
        if (depth === 0) {
          const from = target.end <= lineLen ? lineFrom + target.end : lineTo;
          const to = lineFrom + next.start;
          return to > lineTo ? { from, to } : null;
        }
      }
    }
    scan = next.end;
  }

  // Fallback for multi-line void/unclosed start tags (e.g. HTML `<input\n  type="text"\n>`).
  if (target.end > lineLen) {
    return { from: lineTo, to: lineFrom + target.end - 1 };
  }
  return null;
}

/** Indentation-based folding for brace-less formats (`.py`, `.yml`, `.yaml`, `.toml`, etc.). */
function indentBlock(state: EditorState, lineNumber: number, lineText: string, path: string | undefined): { from: number; to: number } | null {
  const ext = extensionOf(path);
  if (!INDENT_FOLD_EXTS.has(ext)) return null;
  if (BLANK.test(lineText) || /^\s*#/.test(lineText)) return null;

  const line = state.doc.line(lineNumber);

  // TOML `[section]` tables group all following entries until the next `[section]`.
  if (ext === 'toml' && TOML_SECTION.test(lineText)) {
    let last = lineNumber;
    let scanned = 0;
    for (let number = lineNumber + 1; number <= state.doc.lines; number++) {
      const candidate = state.doc.line(number);
      scanned += candidate.length + 1;
      if (scanned > SCAN_CHARS) break;
      if (TOML_SECTION.test(candidate.text)) break;
      if (!BLANK.test(candidate.text)) last = number;
    }
    return last > lineNumber ? { from: line.to, to: state.doc.line(last).to } : null;
  }

  const baseIndent = indentWidth(lineText, state.tabSize);
  let last = lineNumber;
  let scanned = 0;
  for (let number = lineNumber + 1; number <= state.doc.lines; number++) {
    const candidate = state.doc.line(number);
    scanned += candidate.length + 1;
    if (scanned > SCAN_CHARS) break;
    if (BLANK.test(candidate.text)) continue;
    if (indentWidth(candidate.text, state.tabSize) > baseIndent) {
      last = number;
    } else {
      break;
    }
  }
  return last > lineNumber ? { from: line.to, to: state.doc.line(last).to } : null;
}

/** Computes the foldable range starting on the line covering `lineFrom..lineTo`, or `null` if none. */
export function computeFoldRange(state: EditorState, lineFrom: number, lineTo: number, path?: string): { from: number; to: number } | null {
  const line = state.doc.lineAt(lineFrom);
  return regionBlock(state, line.number, line.text, lineTo)
    ?? importBlock(state, line.number, line.text)
    ?? commentBlock(state, lineFrom, line.text)
    ?? braceBlock(state, lineFrom, lineTo)
    ?? xmlTagBlock(state, lineFrom, lineTo, path)
    ?? parenBracketBlock(state, lineFrom, lineTo)
    ?? indentBlock(state, line.number, line.text, path);
}

function chevron(open: boolean): HTMLElement {
  const element = document.createElement('span');
  element.className = open ? 'cm-fold-open' : 'cm-fold-closed';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', open ? 'm6 9 6 6 6-6' : 'm9 18 6-6-6-6');
  svg.append(path);
  element.append(svg);
  return element;
}

/**
 * Folding for a file: a gutter of chevrons (shown while the pointer is over the gutter, a
 * folded line's always), a `…` placeholder that unfolds on click, and the IDE's keys: ⌘- / ⌘= fold
 * and unfold at the caret, with ⇧ for the whole file, besides CodeMirror's own.
 */
export function codeFoldingExtension(labels: { unfold: string; path?: string }): Extension {
  const service = foldService.of((state, lineFrom, lineTo) => computeFoldRange(state, lineFrom, lineTo, labels.path));
  return [
    service,
    codeFolding({
      placeholderDOM: (_view, onclick) => {
        const element = document.createElement('span');
        element.className = 'cm-foldPlaceholder';
        element.textContent = '…';
        element.title = labels.unfold;
        element.onclick = onclick;
        return element;
      },
    }),
    foldGutter({ markerDOM: chevron }),
    keymap.of([
      { key: 'Mod--', run: foldCode, preventDefault: true },
      { key: 'Mod-=', run: unfoldCode, preventDefault: true },
      { key: 'Mod-Shift--', run: foldAll, preventDefault: true },
      { key: 'Mod-Shift-=', run: unfoldAll, preventDefault: true },
      ...foldKeymap,
    ]),
  ];
}
