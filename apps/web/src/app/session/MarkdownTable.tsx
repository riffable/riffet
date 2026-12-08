import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import type { ExtraProps } from 'react-markdown';

export interface HastNodeLike {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNodeLike[];
}

/**
 * A cell short enough to read as a label (about eight CJK characters) keeps to one line so a column
 * of short headers/values never breaks into vertical strips.
 */
export const SHORT_CELL_WIDTH = 16;

const PROSE_MIN_EM = 7;
const PROSE_MAX_EM = 18;
const SHORT_WRAP_MIN_EM = 4;

type FadeEdge = 'left' | 'right' | 'both' | undefined;

const TableColumnsContext = createContext<ReadonlyMap<unknown, number> | undefined>(undefined);

function hasClass(node: HastNodeLike, token: string): boolean {
  const value = node.properties?.className;
  if (Array.isArray(value)) return value.includes(token);
  if (typeof value === 'string') return value.split(/\s+/).includes(token);
  return false;
}

function charUnits(char: string): number {
  return (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
}

/**
 * Measures a table cell's display width in half-width character units (CJK/wide = 2, Latin = 1),
 * splitting at `<br>` so explicit multiline cells don't inflate a column's preferred line width.
 */
export function measureTableCell(node: HastNodeLike | ExtraProps['node'] | undefined): { maxLine: number; short: boolean } {
  if (!node) return { maxLine: 0, short: true };
  let line = 0;
  let maxLine = 0;
  let hasBreak = false;
  let hasImage = false;
  const visit = (current: HastNodeLike) => {
    if (current.type === 'text') {
      for (const char of current.value ?? '') line += charUnits(char);
      return;
    }
    if (current.type !== 'element') return;
    if (hasClass(current, 'katex-mathml')) return;
    if (current.tagName === 'br') {
      hasBreak = true;
      if (line > maxLine) maxLine = line;
      line = 0;
      return;
    }
    if (current.tagName === 'img') {
      hasImage = true;
      line += 8;
      return;
    }
    for (const child of current.children ?? []) visit(child);
  };
  visit(node as unknown as HastNodeLike);
  if (line > maxLine) maxLine = line;
  return { maxLine, short: !hasBreak && !hasImage && maxLine <= SHORT_CELL_WIDTH };
}

export function isShortCell(node: HastNodeLike | ExtraProps['node'] | undefined): boolean {
  return measureTableCell(node).short;
}

function collectRows(node: HastNodeLike, rows: HastNodeLike[][]) {
  if (node.type !== 'element') return;
  if (node.tagName === 'tr') {
    const cells = (node.children ?? []).filter(
      (child) => child.type === 'element' && (child.tagName === 'th' || child.tagName === 'td'),
    );
    if (cells.length) rows.push(cells);
    return;
  }
  for (const child of node.children ?? []) collectRows(child, rows);
}

/**
 * Computes each wrapping column's minimum width (in `em`, border-box) keyed by that column's anchor
 * cell (`<th>`, or first `<td>` if headless).
 *
 * With `overflow-wrap: anywhere` on cells, a single long unbroken ASCII token can no longer hijack
 * `min-content`; instead each prose column gets a square-root-damped floor proportional to its real
 * content volume, while all-short label columns stay compact via `data-short` (`white-space: nowrap`).
 */
export function tableColumnMinWidths(table: HastNodeLike | ExtraProps['node'] | undefined): ReadonlyMap<unknown, number> {
  const result = new Map<unknown, number>();
  if (!table) return result;
  const rows: HastNodeLike[][] = [];
  collectRows(table as unknown as HastNodeLike, rows);
  if (!rows.length) return result;

  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const maxLines = new Array<number>(columnCount).fill(0);
  const allShort = new Array<boolean>(columnCount).fill(true);
  const anchors = new Array<HastNodeLike | undefined>(columnCount);

  for (const row of rows) {
    for (let index = 0; index < row.length; index++) {
      const cell = row[index]!;
      if (!anchors[index]) anchors[index] = cell;
      const measured = measureTableCell(cell);
      if (measured.maxLine > maxLines[index]!) maxLines[index] = measured.maxLine;
      if (!measured.short) allShort[index] = false;
    }
  }

  for (let index = 0; index < columnCount; index++) {
    if (allShort[index]) continue;
    const anchor = anchors[index];
    const maxLine = maxLines[index]!;
    if (!anchor || maxLine <= 0) continue;
    const textEm = maxLine <= SHORT_CELL_WIDTH
      ? Math.max(SHORT_WRAP_MIN_EM, maxLine * 0.52)
      : Math.min(PROSE_MAX_EM, Math.max(PROSE_MIN_EM, 3 + 1.1 * Math.sqrt(maxLine)));
    const paddingEm = columnCount === 1 ? 0 : (index === 0 || index === columnCount - 1 ? 1 : 2);
    result.set(anchor, Math.round((textEm + paddingEm) * 10) / 10);
  }
  return result;
}

/**
 * Scrollable container around a Markdown `<table>`: keeps a real `display: table` inside so column
 * floors trigger horizontal scroll instead of crushing CJK columns, exposes keyboard focus only when
 * overflowing, and paints subtle edge fades on the sides with hidden columns.
 */
export function MarkdownTable({ node, children }: { node?: ExtraProps['node']; children?: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [state, setState] = useState<{ overflow: boolean; fade: FadeEdge }>({ overflow: false, fade: undefined });
  const minWidths = useMemo(() => tableColumnMinWidths(node), [node]);

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    const left = overflow && el.scrollLeft > 2;
    const right = overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    const fade: FadeEdge = left && right ? 'both' : left ? 'left' : right ? 'right' : undefined;
    setState((current) => current.overflow === overflow && current.fade === fade ? current : { overflow, fade });
  }, []);

  useLayoutEffect(measure);
  useEffect(() => {
    const scroller = scrollerRef.current;
    const table = tableRef.current;
    if (!scroller) return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div
      ref={scrollerRef}
      tabIndex={state.overflow ? 0 : undefined}
      data-fade={state.fade}
      onScroll={measure}
      className="md-table"
    >
      <TableColumnsContext.Provider value={minWidths}>
        <table ref={tableRef}>{children}</table>
      </TableColumnsContext.Provider>
    </div>
  );
}

export function MarkdownTableCell({ tag, node, style, ...props }: ({ tag: 'th' } & ComponentPropsWithoutRef<'th'> & ExtraProps) | ({ tag: 'td' } & ComponentPropsWithoutRef<'td'> & ExtraProps)) {
  const minWidth = useContext(TableColumnsContext)?.get(node);
  const short = isShortCell(node) || undefined;
  const cellStyle: CSSProperties | undefined = minWidth
    ? { ...style, '--col-min': `${minWidth}em` } as CSSProperties
    : style;
  return tag === 'th'
    ? <th {...props} data-short={short} style={cellStyle} />
    : <td {...props} data-short={short} style={cellStyle} />;
}
