import { Facet, RangeSet, StateField, Text, type EditorState, type Extension, type Range } from '@codemirror/state';
import { gutter, GutterMarker, type EditorView } from '@codemirror/view';
import { Chunk } from '@codemirror/merge';
import type { GitLineChange } from '@contracts';

/** Who last changed some lines: consecutive lines of one commit, and the commits by hash (`GitBlame` in the contracts has this shape). */
export interface BlameView {
  ranges: ReadonlyArray<{ start: number; count: number; hash: string }>;
  commits: Readonly<Record<string, { author: string; date: string; summary: string }>>;
}

/** One contiguous diff hunk between a committed `baseline` and the current document. */
export interface ChangeHunk {
  kind: 'added' | 'modified' | 'deleted';
  beforeLines: string[];
  afterLines: string[];
  change: GitLineChange;
  startLine: number;
  endLine: number;
}

/** Lines changed against an earlier version of the file, as the IDE's gutter marks them; the diff gives up rather than stall on a huge file. */
const DIFF = { scanLimit: 2_000, timeout: 200 };
const normalizeLines = (value: string) => value.replace(/\r\n?/g, '\n');

/** The line a position starts, counted from zero; a position past the end is the line after the last. */
const lineIndex = (doc: Text, position: number) => (position > doc.length ? doc.lines : doc.lineAt(position).number - 1);

function sliceLines(doc: Text, startZero: number, endZero: number): string[] {
  const out: string[] = [];
  for (let index = startZero; index < endZero; index++) {
    const number = index + 1;
    if (number >= 1 && number <= doc.lines) out.push(doc.line(number).text);
  }
  return out;
}

function buildHunks(baseline: Text, doc: Text): ChangeHunk[] {
  const hunks: ChangeHunk[] = [];
  for (const chunk of Chunk.build(baseline, doc, DIFF)) {
    const beforeRange: [number, number] = [lineIndex(baseline, chunk.fromA), lineIndex(baseline, chunk.toA)];
    const afterRange: [number, number] = [lineIndex(doc, chunk.fromB), lineIndex(doc, chunk.toB)];
    const change: GitLineChange = { before: beforeRange, after: afterRange };
    const beforeLines = sliceLines(baseline, beforeRange[0], beforeRange[1]);
    const afterLines = sliceLines(doc, afterRange[0], afterRange[1]);
    if (chunk.fromB === chunk.toB) {
      const anchor = doc.lineAt(Math.min(chunk.fromB, doc.length)).number;
      hunks.push({ kind: 'deleted', beforeLines, afterLines, change, startLine: anchor, endLine: anchor });
      continue;
    }
    const kind: 'added' | 'modified' = chunk.fromA === chunk.toA ? 'added' : 'modified';
    const startLine = doc.lineAt(chunk.fromB).number;
    const endLine = doc.lineAt(Math.min(chunk.endB, doc.length)).number;
    hunks.push({ kind, beforeLines, afterLines, change, startLine, endLine });
  }
  return hunks;
}

/** Computes all changed hunks between `baseline` (HEAD) and `docText` (current buffer). */
export function computeChangeHunks(baseline: string, docText: string): ChangeHunk[] {
  const before = Text.of(normalizeLines(baseline).split('\n'));
  const after = Text.of(normalizeLines(docText).split('\n'));
  return buildHunks(before, after);
}

class ChangeMarker extends GutterMarker {
  override elementClass: string;
  constructor(readonly kind: 'added' | 'modified' | 'deleted', readonly interactive: boolean) {
    super();
    this.elementClass = interactive ? `cm-change-${kind} cm-change-interactive` : `cm-change-${kind}`;
  }
  override eq(other: GutterMarker) {
    return other instanceof ChangeMarker && other.kind === this.kind && other.interactive === this.interactive;
  }
}

const STATIC_MARKERS = {
  added: new ChangeMarker('added', false),
  modified: new ChangeMarker('modified', false),
  deleted: new ChangeMarker('deleted', false),
};

const INTERACTIVE_MARKERS = {
  added: new ChangeMarker('added', true),
  modified: new ChangeMarker('modified', true),
  deleted: new ChangeMarker('deleted', true),
};

function markersFromHunks(hunks: readonly ChangeHunk[], doc: Text, interactive: boolean): RangeSet<GutterMarker> {
  const palette = interactive ? INTERACTIVE_MARKERS : STATIC_MARKERS;
  const marks: Array<Range<GutterMarker>> = [];
  for (const hunk of hunks) {
    const marker = palette[hunk.kind];
    if (hunk.kind === 'deleted') {
      const lineNumber = Math.max(1, Math.min(doc.lines, hunk.startLine));
      marks.push(marker.range(doc.line(lineNumber).from));
      continue;
    }
    const last = Math.min(doc.lines, hunk.endLine);
    for (let number = Math.max(1, hunk.startLine); number <= last; number++) {
      marks.push(marker.range(doc.line(number).from));
    }
  }
  return RangeSet.of(marks, true);
}

interface ChangeState {
  hunks: readonly ChangeHunk[];
  markers: RangeSet<GutterMarker>;
}

const EMPTY_HUNKS: readonly ChangeHunk[] = [];
const EMPTY_CHANGE_STATE: ChangeState = { hunks: EMPTY_HUNKS, markers: RangeSet.empty };

interface ChangeBaselineConfig {
  before: Text;
  interactive: boolean;
}

const changeBaselineFacet = Facet.define<ChangeBaselineConfig | null, ChangeBaselineConfig | null>({
  combine: (values) => values.at(-1) ?? null,
});

const changeStateField = StateField.define<ChangeState>({
  create(state) {
    const config = state.facet(changeBaselineFacet);
    if (!config) return EMPTY_CHANGE_STATE;
    const hunks = buildHunks(config.before, state.doc);
    return { hunks, markers: markersFromHunks(hunks, state.doc, config.interactive) };
  },
  update(value, transaction) {
    const prevConfig = transaction.startState.facet(changeBaselineFacet);
    const nextConfig = transaction.state.facet(changeBaselineFacet);
    if (!nextConfig) return EMPTY_CHANGE_STATE;
    if (prevConfig !== nextConfig || transaction.docChanged) {
      const hunks = buildHunks(nextConfig.before, transaction.state.doc);
      return { hunks, markers: markersFromHunks(hunks, transaction.state.doc, nextConfig.interactive) };
    }
    return value;
  },
});

/** Reads the cached diff hunks from a CodeMirror state configured with `changeGutter`. */
export function readChangeHunks(state: EditorState): readonly ChangeHunk[] {
  return state.field(changeStateField, false)?.hunks ?? EMPTY_HUNKS;
}

/** A gutter beside the line numbers marking lines added, changed or removed since `baseline` (the file as committed). */
export function changeGutter(
  baseline: string | undefined,
  onHunkClick?: (hunk: ChangeHunk, point: { x: number; y: number }) => void,
): Extension {
  if (baseline === undefined) return [];
  const before = Text.of(normalizeLines(baseline).split('\n'));
  const interactive = Boolean(onHunkClick);
  return [
    changeBaselineFacet.of({ before, interactive }),
    changeStateField,
    gutter({
      class: 'cm-change-gutter',
      markers: (view) => view.state.field(changeStateField).markers,
      ...(onHunkClick ? {
        domEventHandlers: {
          mousedown(view, block, event) {
            if (!(event instanceof MouseEvent) || event.button !== 0) return false;
            const lineNumber = view.state.doc.lineAt(block.from).number;
            const hunk = view.state.field(changeStateField).hunks.find((item) => item.startLine <= lineNumber && lineNumber <= item.endLine);
            if (!hunk) return false;
            event.preventDefault();
            onHunkClick(hunk, { x: event.clientX, y: event.clientY });
            return true;
          },
        },
      } : {}),
    }),
  ];
}

class BlameMarker extends GutterMarker {
  constructor(readonly date: string, readonly author: string, readonly title: string, readonly hash: string) { super(); }
  override eq(other: GutterMarker) { return other instanceof BlameMarker && other.date === this.date && other.author === this.author && other.hash === this.hash && other.title === this.title; }
  override toDOM() {
    // Date and author apart, so the dates line up (tabular figures) and a long name is cut, not the date.
    const element = document.createElement('span');
    element.className = 'cm-blame-entry';
    element.title = this.title;
    const date = document.createElement('span');
    date.className = 'cm-blame-date';
    date.textContent = this.date;
    const author = document.createElement('span');
    author.className = 'cm-blame-author';
    author.textContent = this.author;
    element.append(date, author);
    return element;
  }
}

const UNCOMMITTED = /^0+$/;

/**
 * Who last changed each line, as a column left of the line numbers: the date and author on the first
 * line of each run from one commit, the commit's summary on hover. Lines not committed yet are blank,
 * with `labels.uncommitted` on hover; a click hands the commit to `onCommit`, a right-click to `onMenu`.
 */
export function blameGutter(blame: BlameView | undefined, labels: { uncommitted: string }, onCommit?: (hash: string) => void, onMenu?: (hash: string | undefined, line: number, event: MouseEvent) => boolean): Extension {
  if (!blame) return [];
  const byLine = new Map<number, BlameMarker>();
  const hashOf = new Map<number, string>();
  for (const range of blame.ranges) {
    const commit = blame.commits[range.hash];
    const uncommitted = UNCOMMITTED.test(range.hash);
    // Lines not committed yet stay blank, as in the IDE; the hover says why.
    const date = uncommitted ? '' : commit ? commit.date.slice(0, 10) : range.hash.slice(0, 8);
    const author = !uncommitted && commit ? commit.author : '';
    const title = uncommitted ? labels.uncommitted : !commit ? date : `${range.hash.slice(0, 10)} · ${commit.author} · ${commit.date.slice(0, 10)}\n${commit.summary}`;
    byLine.set(range.start, new BlameMarker(date, author, title, range.hash));
    for (let line = range.start; line < range.start + range.count; line++) hashOf.set(line, range.hash);
  }
  const starts = [...byLine].sort((a, b) => a[0] - b[0]);
  const markers = (view: EditorView) => {
    const { doc } = view.state;
    return RangeSet.of(starts.filter(([line]) => line <= doc.lines).map(([line, marker]) => marker.range(doc.line(line).from)));
  };
  return gutter({
    class: 'cm-blame-gutter',
    markers,
    domEventHandlers: {
      mousedown(view, block, event) {
        if (!(event instanceof MouseEvent) || event.button !== 0) return false;
        const hash = hashOf.get(view.state.doc.lineAt(block.from).number);
        if (!hash || UNCOMMITTED.test(hash) || !onCommit) return false;
        onCommit(hash);
        return true;
      },
      contextmenu(view, block, event) {
        if (!onMenu || !(event instanceof MouseEvent)) return false;
        const line = view.state.doc.lineAt(block.from).number;
        const hash = hashOf.get(line);
        return onMenu(hash && !UNCOMMITTED.test(hash) ? hash : undefined, line, event);
      },
    },
  });
}
