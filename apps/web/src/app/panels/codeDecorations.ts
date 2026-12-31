import type { Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { indentUnit } from '@codemirror/language';

/** A color literal found in a line of source code. */
export interface ColorMatch {
  from: number;
  to: number;
  raw: string;
  cssColor: string;
}

/** Extensions where 8-digit `#AARRGGBB` literals follow Android ARGB ordering instead of CSS `#RRGGBBAA`. */
const ARGB_EXTS = new Set(['kt', 'kts', 'java', 'xml', 'gradle', 'groovy', 'aidl']);
const MAX_LINE_SCAN = 4_096;
const MAX_INDENT_LEVELS = 24;

/**
 * Matches:
 * - `#RGB`, `#RRGGBB`, `#AARRGGBB` / `#RRGGBBAA` (not preceded by identifier/hyphen chars or followed by identifier/hyphen chars)
 * - `0xAARRGGBB` / `0XAARRGGBB` (optionally followed by integer literal suffix like `L` / `uL`, not part of a longer number/word)
 */
const COLOR_RE = /(?<![A-Za-z0-9_$-])(?:#(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![A-Za-z0-9_-])|0[xX][0-9A-Fa-f]{8}(?=(?:[uUlL]{0,2})(?![A-Za-z0-9_])))/g;

function extensionOf(path: string | undefined): string {
  if (!path) return '';
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

function argbToCssHex(argb: string): string {
  const aa = argb.slice(0, 2);
  const rrggbb = argb.slice(2, 8);
  return `#${rrggbb}${aa}`.toLowerCase();
}

/** Finds hex and Android ARGB color literals in one line of source code. */
export function findColorsInLine(line: string, path?: string): ColorMatch[] {
  if (!line || line.length > MAX_LINE_SCAN) return [];
  const isArgb = ARGB_EXTS.has(extensionOf(path));
  const matches: ColorMatch[] = [];
  COLOR_RE.lastIndex = 0;
  for (let hit = COLOR_RE.exec(line); hit !== null; hit = COLOR_RE.exec(line)) {
    const raw = hit[0]!;
    const from = hit.index;
    const to = from + raw.length;
    let cssColor: string;
    if (raw.startsWith('0x') || raw.startsWith('0X')) {
      cssColor = argbToCssHex(raw.slice(2));
    } else if (raw.length === 9) {
      cssColor = isArgb ? argbToCssHex(raw.slice(1)) : raw.toLowerCase();
    } else {
      cssColor = raw.toLowerCase();
    }
    matches.push({ from, to, raw, cssColor });
  }
  return matches;
}

class ColorSwatchWidget extends WidgetType {
  constructor(readonly cssColor: string) {
    super();
  }
  override eq(other: WidgetType): boolean {
    return other instanceof ColorSwatchWidget && other.cssColor === this.cssColor;
  }
  override toDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'cm-color-swatch';
    element.setAttribute('aria-hidden', 'true');
    element.style.backgroundColor = this.cssColor;
    return element;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function leadingColumns(text: string, tabSize: number): number {
  let columns = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === ' ') columns += 1;
    else if (ch === '\t') columns += tabSize - (columns % tabSize);
    else return columns;
  }
  // Blank line: no indent guides drawn across empty whitespace.
  return 0;
}

function buildDecorations(view: EditorView, path: string | undefined, indentGuides: boolean, colorSwatches: boolean): DecorationSet {
  const { state } = view;
  const tabSize = state.tabSize || 2;
  const unit = state.facet(indentUnit);
  const step = unit === '\t' ? tabSize : Math.max(1, unit.length || tabSize);
  const ranges: Array<Range<Decoration>> = [];
  let lastLine = 0;

  for (const visible of view.visibleRanges) {
    let pos = visible.from;
    while (pos <= visible.to) {
      const line = state.doc.lineAt(pos);
      if (line.number > lastLine) {
        lastLine = line.number;
        if (indentGuides) {
          const cols = leadingColumns(line.text, tabSize);
          const levels = Math.min(MAX_INDENT_LEVELS, Math.floor(cols / step));
          if (levels > 0) {
            ranges.push(
              Decoration.line({
                class: 'cm-indent-guides',
                attributes: {
                  style: `background-image:repeating-linear-gradient(to right,var(--line-soft) 0 1px,transparent 1px ${step}ch);background-size:${levels * step}ch 100%;background-repeat:no-repeat;background-origin:content-box;`,
                },
              }).range(line.from),
            );
          }
        }
        if (colorSwatches) {
          for (const match of findColorsInLine(line.text, path)) {
            ranges.push(
              Decoration.widget({
                widget: new ColorSwatchWidget(match.cssColor),
                side: -1,
              }).range(line.from + match.from),
            );
          }
        }
      }
      if (line.to >= visible.to || line.to >= state.doc.length) break;
      pos = line.to + 1;
    }
  }
  return Decoration.set(ranges, true);
}

const swatchTheme = EditorView.baseTheme({
  '.cm-color-swatch': {
    display: 'inline-block',
    width: '10px',
    height: '10px',
    marginRight: '4px',
    verticalAlign: '-1px',
    borderRadius: '2px',
    border: '1px solid var(--line-strong)',
    boxSizing: 'border-box',
  },
});

/**
 * Lightweight viewport-only decorations: subtle vertical indent guides (using `var(--line-soft)`)
 * and inline 10×10 color swatches for hex and Android ARGB literals.
 */
export function codeDecorationsExtension(options: {
  path?: string;
  indentGuides?: boolean;
  colorSwatches?: boolean;
} = {}): Extension {
  const { path, indentGuides = true, colorSwatches = true } = options;
  if (!indentGuides && !colorSwatches) return [];

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, path, indentGuides, colorSwatches);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.startState.tabSize !== update.state.tabSize || update.startState.facet(indentUnit) !== update.state.facet(indentUnit)) {
          this.decorations = buildDecorations(update.view, path, indentGuides, colorSwatches);
        }
      }
    },
    { decorations: (instance) => instance.decorations },
  );

  return [swatchTheme, plugin];
}
