import { useEffect, useRef } from 'react';
import { Compartment, EditorState, StateEffect, StateField, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, lineNumbers, type DecorationSet } from '@codemirror/view';
import { getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, MergeView, unifiedMergeView, type Chunk } from '@codemirror/merge';
import type { GitLineChange } from '@contracts';
import { codeTokens } from '@/lib/code-tokens';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

export interface CodeDiffProps {
  path: string;
  before: string;
  after: string;
  layout?: 'split' | 'unified';
  onRevert?(change: GitLineChange): void;
  revertLabel?: string;
  command?: { name: 'next' | 'previous'; token: number };
  onChunks?(count: number): void;
  onOpenLine?(line: number): void;
  className?: string;
}

/** Shiki's colours for one side, painted as marks once the worker answers. */
const setSyntax = StateEffect.define<DecorationSet>();
const syntaxField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setSyntax)) return effect.value;
    return value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

async function paint(view: EditorView, path: string, alive: () => boolean): Promise<void> {
  const doc = view.state.doc.toString();
  const tokens = await codeTokens(doc, path);
  if (!tokens || !alive()) return;
  const styles = tokens.styles.map(({ color, italic }) => Decoration.mark({ attributes: { style: `${color ? `color:${color};` : ''}${italic ? 'font-style:italic;' : ''}` } }));
  const marks: Range<Decoration>[] = [];
  const end = view.state.doc.length;
  for (let index = 0; index + 2 < tokens.ranges.length; index += 3) {
    const from = tokens.ranges[index]!, to = Math.min(tokens.ranges[index + 1]!, end);
    if (to > from) marks.push(styles[tokens.ranges[index + 2]!]!.range(from, to));
  }
  view.dispatch({ effects: setSyntax.of(Decoration.set(marks, true)) });
}

/** The line a position starts, counted from zero; a position past the end is the line after the last. */
const lineIndex = (doc: Text, position: number) => (position > doc.length ? doc.lines : doc.lineAt(position).number - 1);
const lineChange = (chunk: Chunk, before: Text, after: Text): GitLineChange => ({
  before: [lineIndex(before, chunk.fromA), lineIndex(before, chunk.toA)],
  after: [lineIndex(after, chunk.fromB), lineIndex(after, chunk.toB)],
});

const THEME = EditorView.theme({
  '&': { fontSize: '12px' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '20px' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--fg-4)', borderRight: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { paddingLeft: '10px', paddingRight: '8px' },
});

/**
 * `UiKit.CodeDiff`: the IDE's diff of two versions of a file, side by side or in one column, coloured
 * as the code panes are. Reverting a block is the caller's (it writes the file); the view only reports
 * which lines the block covers.
 */
export function CodeDiff({ path, before, after, layout = 'split', onRevert, revertLabel, command, onChunks, onOpenLine, className }: CodeDiffProps) {
  const host = useRef<HTMLDivElement>(null);
  const { resolved } = useTheme();
  const dark = resolved === 'dark';
  const darkRef = useRef(dark);
  darkRef.current = dark;
  const theme = useRef(new Compartment());
  const views = useRef<{ target: EditorView; all: EditorView[] }>(undefined);
  const handlers = useRef({ onRevert, onChunks, onOpenLine });
  handlers.current = { onRevert, onChunks, onOpenLine };
  const reverting = Boolean(onRevert);

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    let alive = true;
    const base = (): Extension[] => [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      lineNumbers(),
      syntaxField,
      THEME,
      theme.current.of(EditorView.theme({}, { dark: darkRef.current })),
    ];
    const opener = EditorView.domEventHandlers({
      dblclick: (event, view) => {
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position === null) return false;
        handlers.current.onOpenLine?.(view.state.doc.lineAt(position).number);
        return false;
      },
    });
    const revertButton = () => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-diff-revert';
      button.textContent = '»';
      if (revertLabel) { button.title = revertLabel; button.setAttribute('aria-label', revertLabel); }
      return button;
    };
    let target: EditorView;
    let all: EditorView[];
    let count: () => number;
    let teardown = () => undefined as void;
    if (layout === 'split') {
      const merge = new MergeView({
        a: { doc: before, extensions: base() },
        b: { doc: after, extensions: [...base(), opener] },
        parent,
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 3, minSize: 4 },
        ...(reverting ? { revertControls: 'a-to-b' as const, renderRevertControl: revertButton } : {}),
      });
      // The merge view would copy the block into the right-hand editor; the caller writes the file instead.
      const onRevertDown = (event: MouseEvent) => {
        let element = event.target as HTMLElement | null;
        while (element && element.parentElement && !element.parentElement.classList.contains('cm-merge-revert')) element = element.parentElement;
        const index = element?.dataset.chunk;
        if (index === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        const chunk = merge.chunks[Number(index)];
        if (chunk) handlers.current.onRevert?.(lineChange(chunk, merge.a.state.doc, merge.b.state.doc));
      };
      merge.dom.addEventListener('mousedown', onRevertDown, true);
      target = merge.b;
      all = [merge.a, merge.b];
      count = () => merge.chunks.length;
      teardown = () => { merge.dom.removeEventListener('mousedown', onRevertDown, true); merge.destroy(); };
    } else {
      const controls = reverting ? (type: 'accept' | 'reject') => {
        if (type === 'accept') { const hidden = document.createElement('span'); hidden.hidden = true; return hidden; }
        const button = revertButton();
        // In one column the control sits on the removed lines, as the Git panel's block actions do.
        button.className = 'cm-chunk-action cm-chunk-reject';
        if (revertLabel) button.textContent = revertLabel;
        button.onmousedown = (event) => {
          event.preventDefault();
          const view = views.current?.target;
          if (!view) return;
          const position = view.posAtDOM(button);
          const chunk = getChunks(view.state)?.chunks.find((item) => item.fromB <= position && item.endB >= position);
          if (chunk) handlers.current.onRevert?.(lineChange(chunk, getOriginalDoc(view.state), view.state.doc));
        };
        return button;
      } : false;
      const view = new EditorView({
        state: EditorState.create({
          doc: after,
          extensions: [...base(), opener, unifiedMergeView({ original: before, highlightChanges: true, gutter: true, mergeControls: controls, collapseUnchanged: { margin: 3, minSize: 4 } })],
        }),
        parent,
      });
      target = view;
      all = [view];
      count = () => getChunks(view.state)?.chunks.length ?? 0;
      teardown = () => view.destroy();
    }
    views.current = { target, all };
    handlers.current.onChunks?.(count());
    // One side after the other: the highlighter takes one file at a time.
    void (async () => { for (const view of all) { if (!alive) return; await paint(view, path, () => alive); } })();
    return () => { alive = false; views.current = undefined; teardown(); };
  }, [path, before, after, layout, reverting, revertLabel]);

  useEffect(() => {
    for (const view of views.current?.all ?? []) view.dispatch({ effects: theme.current.reconfigure(EditorView.theme({}, { dark })) });
  }, [dark]);

  const token = command?.token;
  useEffect(() => {
    const view = views.current?.target;
    if (!view || !command) return;
    (command.name === 'next' ? goToNextChunk : goToPreviousChunk)(view);
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={host} className={cn('cm-host cm-diff min-h-0', className)} />;
}
