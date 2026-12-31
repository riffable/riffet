import {
  createContext, Fragment, lazy, memo, Suspense, useCallback, useContext, useEffect, useId,
  useLayoutEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type ReactNode, type RefObject,
} from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Components } from 'react-markdown';
import { PROSE_BUDGET } from '@contracts';
import { IconChevronRight, IconEye, IconMessageSquareQuote, IconPencilLine, IconWrapText } from '@/components/icons';
import { UnderlineTabs, underlineTabId, type SegmentOption } from '@/components/ui/controls';
import { CopyButton } from '@/components/ui/copy-button';
import { Tip } from '@/components/ui/tooltip';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { projectFileUrl } from '@/lib/files';
import {
  BLOCK_FLAGS, CODE_FLAGS, INLINE_STYLE, type DisplayBlock, type HighlightToken,
  type InlineRun, type ProseDiffLine, type TableCell, type TableColumnSpec,
} from '@/lib/prose';
import { useInView } from '@/lib/use-in-view';
import { cn } from '@/lib/utils';
import type { VisualizationReference } from '../../../../../packages/timeline/src/index';
import { CODE_PADDING, CODE_TEXT } from './codeSurface';
import { ContentFence } from './ContentFence';
import { previewOnPlainClick, resolveFileMention, resolveTranscriptPath, useFileAccess } from './fileAccess';
import type { MathModules } from './mathRenderer';
import { PrintRenderingContext } from './printRendering';
import { useRemembered } from './rememberedState';
import { useTranscriptResources } from './transcriptResources';
import { usePreviewableFilePath } from './usePreviewableFile';
import { VisualizationPreview } from './VisualizationPreview';

const MermaidDiagram = lazy(() => import('./MermaidDiagram'));

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Strict URL allowlist for `<img>` sources: permits `https://`, `http://`, `/api/`,
 * restricted base64 raster `data:image/*` (never SVG/HTML), and scheme-less relative
 * or resolved local paths (never protocol-relative `//` or `javascript:`/`vbscript:`).
 */
export function safeImageSrc(src: string): string | null {
  const value = src.trim();
  if (!value || CONTROL_CHAR_RE.test(value)) return null;
  if (value.startsWith('//') || value.startsWith('\\\\')) return null;
  if (/^https?:/i.test(value)) return /^https?:\/\//i.test(value) ? value : null;
  if (/^data:/i.test(value)) return SAFE_RASTER_DATA_IMAGE_RE.test(value) ? value : null;
  if (/^\/api\//.test(value)) return value;
  if (URL_SCHEME_RE.test(value)) return null;
  return value;
}

/** Strict allowlist for outbound/navigation `<a href>` targets. */
export function isSafeWebUrl(href: string): boolean {
  const value = href.trim();
  if (!value || CONTROL_CHAR_RE.test(value)) return false;
  if (value.startsWith('//') || value.startsWith('\\\\')) return false;
  if (value.startsWith('#') || value.startsWith('?') || value.startsWith('/')) return true;
  return /^(?:https?:\/\/|mailto:|tel:)/i.test(value);
}

/** Allowlist for `href` forwarded to custom `resourceComponents.a` or share resource links. */
export function safeResourceHref(href: string): string | null {
  const value = href.trim();
  if (!value || CONTROL_CHAR_RE.test(value)) return null;
  if (value.startsWith('//') || value.startsWith('\\\\')) return null;
  if (isSafeWebUrl(value)) return value;
  if (URL_SCHEME_RE.test(value)) return null;
  return value;
}

export type ResourceComponents = Pick<Components, 'a' | 'img'>;

const EmptyInlineRuns: ComponentType<{ runs: readonly InlineRun[] }> = () => null;
const EmptyBlockList: ComponentType<{ blocks: readonly DisplayBlock[] }> = () => null;
const EmptyMarkdownPreview: ComponentType<{ code: string; streaming: boolean; scopeKey: string }> = () => null;

export interface ProseRenderContextValue {
  readonly onOpenFile?: (path: string, line?: number) => void;
  readonly conversationFiles?: readonly string[];
  readonly projectPath?: string;
  readonly diagramFrame: (language: string) => string | undefined;
  readonly resourceComponents?: ResourceComponents;
  readonly mathModules?: MathModules;
  readonly chapters: boolean;
  readonly frozen: boolean;
  readonly streaming: boolean;
  readonly footnoteIdPrefix: string;
  readonly InlineRuns: ComponentType<{ runs: readonly InlineRun[] }>;
  readonly BlockList: ComponentType<{ blocks: readonly DisplayBlock[] }>;
  readonly MarkdownPreview: ComponentType<{ code: string; streaming: boolean; scopeKey: string }>;
}

const defaultDiagramFrame = () => undefined;

export const ProseRenderContext = createContext<ProseRenderContextValue>({
  diagramFrame: defaultDiagramFrame,
  chapters: false,
  frozen: false,
  streaming: false,
  footnoteIdPrefix: 'prose',
  InlineRuns: EmptyInlineRuns,
  BlockList: EmptyBlockList,
  MarkdownPreview: EmptyMarkdownPreview,
});

const shownProsePreviews = boundedCache<string, true>({ limit: 2_000, weigh: (key) => key.length });
registerBounded('prose-shown-previews', shownProsePreviews, 2_000);

function shortDigest(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

const ASCII_BOX_DRAWING_RE = /[┌┐└┘├┤┬┴┼─│═║╔╗╚╝╠╣╦╩╬]/;

/** Maps `SyntaxRole` discriminants (`0..=16`) to `.token.*` CSS classes so theme and share-card palettes apply cleanly. */
const ROLE_CLASSES: readonly (string | null)[] = [
  null,
  'token comment',
  'token keyword',
  'token string',
  'token number',
  'token constant',
  'token function',
  'token class-name',
  'token property',
  'token namespace',
  'token tag',
  'token attr-name',
  'token annotation',
  'token escape',
  'token title',
  'token punctuation',
  'token url',
];

function pushHighlightToken(out: ReactNode[], key: number, seg: string, tok: HighlightToken): void {
  const cls = ROLE_CLASSES[tok.role];
  if (!cls) {
    out.push(tok.italic ? <span key={key} className="token italic">{seg}</span> : seg);
    return;
  }
  const useItalic = tok.italic && tok.role !== 1;
  out.push(
    <span key={key} className={useItalic ? `${cls} italic` : cls}>
      {seg}
    </span>,
  );
}

function renderHighlightedLine(lineText: string, tokens: readonly HighlightToken[] | undefined): ReactNode {
  if (!lineText) return '';
  if (!tokens || tokens.length === 0) return lineText;
  const out: ReactNode[] = [];
  if (isAscii(lineText)) {
    let pos = 0;
    for (let i = 0; i < tokens.length && pos < lineText.length; i += 1) {
      const tok = tokens[i]!;
      const end = Math.min(lineText.length, pos + tok.byteLen);
      const seg = lineText.slice(pos, end);
      pos = end;
      if (seg) pushHighlightToken(out, i, seg, tok);
    }
    if (pos < lineText.length) out.push(lineText.slice(pos));
    return out;
  }
  const bytes = utf8Encoder.encode(lineText);
  let pos = 0;
  for (let i = 0; i < tokens.length && pos < bytes.byteLength; i += 1) {
    const tok = tokens[i]!;
    const end = Math.min(bytes.byteLength, pos + tok.byteLen);
    const seg = utf8Decoder.decode(bytes.subarray(pos, end));
    pos = end;
    if (seg) pushHighlightToken(out, i, seg, tok);
  }
  if (pos < bytes.byteLength) out.push(utf8Decoder.decode(bytes.subarray(pos)));
  return out;
}

const CodeLineChunk = memo(function CodeLineChunk({
  lines, highlightLines, start, end, hasTrailingNewline,
}: {
  lines: readonly string[];
  highlightLines: readonly HighlightToken[][];
  start: number;
  end: number;
  hasTrailingNewline: boolean;
}) {
  const hasHighlight = highlightLines.length === lines.length;
  const parts: ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    if (i > start) parts.push('\n');
    const text = lines[i]!;
    parts.push(hasHighlight ? <Fragment key={i}>{renderHighlightedLine(text, highlightLines[i])}</Fragment> : text);
  }
  if (hasTrailingNewline) parts.push('\n');
  return <span className="md-code-chunk">{parts}</span>;
});

function CitedFenceHeader({ path, start, end }: { path: string; start: number; end: number }) {
  const slash = path.lastIndexOf('/');
  const dir = slash > 0 ? path.slice(0, slash) : '';
  const file = slash > 0 ? path.slice(slash + 1) : path;
  return (
    <Tip label={`${path} · L${start}–${end}`}>
      <span className="flex min-w-0 items-center overflow-hidden font-mono text-2xs text-fg-3">
        {dir ? (
          <>
            <span className="min-w-0 shrink-[99] truncate">{dir}</span>
            <span className="shrink-0">/</span>
            <span className="min-w-0 shrink truncate">{file}</span>
          </>
        ) : (
          <span className="min-w-0 truncate">{file}</span>
        )}
        <span className="shrink-0 whitespace-nowrap">{' · '}L{start}–{end}</span>
      </span>
    </Tip>
  );
}

function useRememberedPreviewInView(previewKey: string | undefined, printing: boolean) {
  const [frame, observed] = useInView<HTMLDivElement>();
  const inView = printing || observed || (previewKey !== undefined && shownProsePreviews.has(previewKey));
  useEffect(() => {
    if (observed && previewKey) shownProsePreviews.set(previewKey, true);
  }, [observed, previewKey]);
  return [frame, inView] as const;
}

function FenceShell({
  frameRef, header, renderable, preview, onTogglePreview, wrapped, onToggleWrap, copyText, children,
}: {
  frameRef: RefObject<HTMLDivElement | null>;
  header: ReactNode;
  renderable: boolean;
  preview: boolean;
  onTogglePreview: () => void;
  wrapped: boolean;
  onToggleWrap: () => void;
  copyText: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const previewLabel = preview
    ? t`显示源码`
    : t({ message: '渲染预览', context: 'session-render-preview-toggle' });

  return (
    <div ref={frameRef} className="md-code group/code my-3 overflow-hidden rounded-container bg-subtle first:mt-0">
      <div className="md-code-head flex h-8 items-center justify-between bg-muted edge-b pl-3 pr-1 no-hover:h-11">
        {header}
        <div className="flex shrink-0 items-center gap-0.5">
          {renderable && (
            <Tip label={previewLabel}>
              <button
                type="button"
                aria-pressed={preview}
                aria-label={previewLabel}
                className={cn(
                  'inline-flex h-6 items-center rounded-small px-1.5 text-xs transition-colors hover:bg-hover hover:text-fg no-hover:size-11 no-hover:justify-center no-hover:px-0',
                  preview ? 'text-accent' : 'text-fg-2',
                )}
                onClick={onTogglePreview}
              >
                {preview ? <IconPencilLine className="size-3.5" /> : <IconEye className="size-3.5" />}
              </button>
            </Tip>
          )}
          <Tip label={wrapped ? t`取消自动换行` : t`自动换行`}>
            <button
              type="button"
              aria-pressed={wrapped}
              aria-label={wrapped ? t`取消自动换行` : t`自动换行`}
              className={cn(
                'inline-flex h-6 items-center rounded-small px-1.5 text-xs transition-colors hover:bg-hover hover:text-fg no-hover:size-11 no-hover:justify-center no-hover:px-0',
                wrapped ? 'text-fg-2' : 'text-fg-4',
              )}
              onClick={onToggleWrap}
            >
              <IconWrapText className="size-3.5" />
            </button>
          </Tip>
          <CopyButton text={copyText} label={t`复制代码`} className="no-hover:size-11 no-hover:justify-center no-hover:px-0" />
        </div>
      </div>
      {children}
    </div>
  );
}

export function CodeBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'code' }> }) {
  const ctx = useContext(ProseRenderContext);
  const printing = useContext(PrintRenderingContext);
  const open = (block.flags & BLOCK_FLAGS.FENCE_OPEN) !== 0;
  const empty = !open && !block.code.trim();
  const place = `md-prose-code:${block.id.toString()}:${block.srcUtf16Start}`;
  const [wrapOverride, setWrapped] = useRemembered<boolean | undefined>(`${place}:wrap`, undefined);
  const hasBoxDrawing = useMemo(() => ASCII_BOX_DRAWING_RE.test(block.code), [block.code]);
  const wrapped = wrapOverride ?? !hasBoxDrawing;
  const [previewOverride, setPreview] = useRemembered<boolean | undefined>(`${place}:preview`, undefined);

  const fenceToken = (block.info || block.lang).trim().toLowerCase().split(/[\s:,]/, 1)[0] ?? '';
  const diagramPage = !block.citePath && fenceToken ? ctx.diagramFrame(fenceToken) : undefined;
  const isDiagram = Boolean(diagramPage);
  const isMarkup = !block.citePath && ((block.codeFlags & CODE_FLAGS.HTML_SVG_PREVIEWABLE) !== 0 || /^(?:html?|svg)$/i.test(fenceToken));
  const isMarkdown = !block.citePath && ((block.codeFlags & CODE_FLAGS.MARKDOWN_PREVIEWABLE) !== 0 || block.lang === 'markdown');
  const renderable = isDiagram || isMarkup || isMarkdown;
  const preview = printing ? isDiagram : previewOverride ?? isDiagram;
  const previewing = renderable && preview && !(open && (isDiagram || isMarkup));

  const previewKey = !empty && previewing && (isDiagram || isMarkup)
    ? `${fenceToken}\u0000${block.code.length}:${shortDigest(block.code)}`
    : undefined;
  const [frame, inView] = useRememberedPreviewInView(previewKey, printing);

  const rawLines = useMemo(() => block.code.split('\n'), [block.code]);
  const chunks = useMemo(() => {
    const step = PROSE_BUDGET.codeSliceLines;
    const list: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < rawLines.length; start += step) {
      list.push({ start, end: Math.min(rawLines.length, start + step) });
    }
    return list;
  }, [rawLines.length]);

  if (empty) return null;

  const MarkdownPreview = ctx.MarkdownPreview;
  const source = (
    <pre
      data-code-wrap={wrapped || undefined}
      className={cn(CODE_PADDING, CODE_TEXT, 'text-fg', wrapped ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto')}
    >
      <code>
        {open || block.highlightLines.length === 0
          ? block.code
          : chunks.map((chunk) => (
              <CodeLineChunk
                key={chunk.start}
                lines={rawLines}
                highlightLines={block.highlightLines}
                start={chunk.start}
                end={chunk.end}
                hasTrailingNewline={chunk.end < rawLines.length}
              />
            ))}
      </code>
    </pre>
  );

  const header = block.citePath ? (
    <CitedFenceHeader path={block.citePath} start={block.citeStart} end={block.citeEnd} />
  ) : (
    <span className="min-w-0 truncate font-mono text-2xs uppercase tracking-wide text-fg-3">
      {block.info || block.lang || 'text'}
    </span>
  );

  return (
    <FenceShell
      frameRef={frame}
      header={header}
      renderable={renderable}
      preview={preview}
      onTogglePreview={() => setPreview(!preview)}
      wrapped={wrapped}
      onToggleWrap={() => setWrapped(!wrapped)}
      copyText={block.code}
    >
      {previewing && isDiagram ? (
        <Suspense fallback={printing ? <div data-print-pending>{source}</div> : source}>
          {inView ? <MermaidDiagram code={block.code} language={fenceToken} page={diagramPage!} fallback={source} /> : source}
        </Suspense>
      ) : previewing && isMarkup ? (
        <ContentFence code={block.code} language={fenceToken} active={inView} />
      ) : previewing && isMarkdown ? (
        <div className={CODE_PADDING}>
          <MarkdownPreview code={block.code} streaming={open} scopeKey={place} />
        </div>
      ) : (
        source
      )}
    </FenceShell>
  );
}

export function DiagramBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'diagram' }> }) {
  const ctx = useContext(ProseRenderContext);
  const printing = useContext(PrintRenderingContext);
  const open = (block.flags & BLOCK_FLAGS.FENCE_OPEN) !== 0;
  const place = `md-prose-diagram:${block.id.toString()}:${block.srcUtf16Start}`;
  const [wrapped, setWrapped] = useRemembered(`${place}:wrap`, true);
  const [previewOverride, setPreview] = useRemembered<boolean | undefined>(`${place}:preview`, undefined);

  const engine = block.engine.trim().toLowerCase() || 'mermaid';
  const page = ctx.diagramFrame(engine);
  const renderable = Boolean(page);
  const preview = printing ? renderable : previewOverride ?? renderable;
  const previewing = renderable && preview && !open;
  const previewKey = previewing ? `${engine}\u0000${block.source.length}:${shortDigest(block.source)}` : undefined;
  const [frame, inView] = useRememberedPreviewInView(previewKey, printing);

  const source = (
    <pre
      data-code-wrap={wrapped || undefined}
      className={cn(CODE_PADDING, CODE_TEXT, 'text-fg', wrapped ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto')}
    >
      <code>{block.source}</code>
    </pre>
  );

  return (
    <FenceShell
      frameRef={frame}
      header={<span className="min-w-0 truncate font-mono text-2xs uppercase tracking-wide text-fg-3">{engine}</span>}
      renderable={renderable}
      preview={preview}
      onTogglePreview={() => setPreview(!preview)}
      wrapped={wrapped}
      onToggleWrap={() => setWrapped(!wrapped)}
      copyText={block.source}
    >
      {previewing && page ? (
        <Suspense fallback={printing ? <div data-print-pending>{source}</div> : source}>
          {inView ? <MermaidDiagram code={block.source} language={engine} page={page} fallback={source} /> : source}
        </Suspense>
      ) : (
        source
      )}
    </FenceShell>
  );
}

const DIFF_ROW_STYLE: Record<'context' | 'add' | 'delete', { row: string; gutter: string; sign: string }> = {
  context: { row: '', gutter: 'text-fg-4', sign: 'text-fg-4' },
  add: {
    row: 'bg-[var(--diff-add)]',
    gutter: 'bg-[var(--diff-add-gutter)] text-[var(--diff-add-marker)]',
    sign: 'text-[var(--diff-add-marker)]',
  },
  delete: {
    row: 'bg-[var(--diff-del)]',
    gutter: 'bg-[var(--diff-del-gutter)] text-[var(--diff-del-marker)]',
    sign: 'text-[var(--diff-del-marker)]',
  },
};

function renderDiffLineText(line: ProseDiffLine): ReactNode {
  if (!line.text) return ' ';
  if (line.wordSpans.length === 0 || (line.kind !== 'add' && line.kind !== 'delete')) return line.text;
  const wordCls = line.kind === 'add' ? 'md-diff-word-add' : 'md-diff-word-del';
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < line.wordSpans.length; i += 1) {
    const [rawStart, rawEnd] = line.wordSpans[i]!;
    const start = Math.max(cursor, Math.min(line.text.length, rawStart));
    const end = Math.max(start, Math.min(line.text.length, rawEnd));
    if (start > cursor) parts.push(line.text.slice(cursor, start));
    if (end > start) parts.push(<span key={i} className={wordCls}>{line.text.slice(start, end)}</span>);
    cursor = end;
  }
  if (cursor < line.text.length) parts.push(line.text.slice(cursor));
  return parts.length > 0 ? parts : ' ';
}

function diffToUnifiedText(lines: readonly ProseDiffLine[]): string {
  return lines.map((line) => (
    line.kind === 'add' ? `+${line.text}`
      : line.kind === 'delete' ? `-${line.text}`
        : line.kind === 'context' ? ` ${line.text}` : line.text
  )).join('\n');
}

export function DiffBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'diff' }> }) {
  const { t } = useLingui();
  const ctx = useContext(ProseRenderContext);
  const files = useFileAccess();
  const rawDiff = useMemo(() => diffToUnifiedText(block.lines), [block.lines]);
  const openFn = files?.open ?? ctx.onOpenFile;
  const candidate = block.path
    ? files
      ? resolveTranscriptPath(files, block.path)
      : ctx.conversationFiles ? resolveFileMention(block.path, ctx.conversationFiles) : undefined
    : undefined;
  const path = usePreviewableFilePath(files?.projectId, candidate);
  const showLineNumbers = useMemo(() => block.lines.some((l) => l.oldNo > 0 || l.newNo > 0), [block.lines]);

  return (
    <div className="md-code my-3 overflow-hidden rounded-container bg-subtle first:mt-0">
      <div className="md-code-head flex min-h-8 items-center justify-between gap-2 edge-b bg-muted pl-3 pr-1 text-xs no-hover:min-h-11">
        <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          {block.path ? (
            path && openFn && files?.projectId ? (
              <Tip label={t`在右侧预览 ${path}`}>
                <a
                  href={projectFileUrl(files.projectId, path)}
                  target="_blank"
                  rel="noopener"
                  onClick={previewOnPlainClick(openFn, path)}
                  className="min-w-0 truncate font-mono text-2xs text-fg-2 hover:text-accent"
                >
                  {block.path}
                </a>
              </Tip>
            ) : (
              <span className="min-w-0 truncate font-mono text-2xs text-fg-2">{block.path}</span>
            )
          ) : (
            <span className="text-2xs text-fg-3"><Trans>文件变更</Trans></span>
          )}
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
            {block.added > 0 && <span className="text-[var(--diff-add-marker)]">+{block.added}</span>}
            {block.removed > 0 && <span className="text-[var(--diff-del-marker)]">−{block.removed}</span>}
          </span>
        </span>
        <CopyButton text={rawDiff} label={t`复制代码`} className="no-hover:size-11 no-hover:justify-center no-hover:px-0" />
      </div>
      <div className="md-diff-scroll max-h-96 overflow-auto py-1 font-mono text-xs leading-(--text-xs--line-height)">
        <div className="w-max min-w-full">
          {block.lines.map((line, index) => {
            if (line.kind === 'hunk') {
              return <div key={index} className="my-0.5 bg-subtle px-3 py-0.5 text-2xs text-fg-3">{line.text}</div>;
            }
            if (line.kind === 'meta') {
              return <div key={index} className="px-3 py-0.5 text-2xs text-fg-4">{line.text}</div>;
            }
            const style = DIFF_ROW_STYLE[line.kind];
            const sign = line.kind === 'add' ? '+' : line.kind === 'delete' ? '−' : ' ';
            return (
              <div key={index} className={cn('flex', style.row)}>
                <span className={cn('sticky left-0 flex shrink-0 select-none', line.kind === 'context' ? 'bg-subtle' : style.row)}>
                  {showLineNumbers && (
                    <>
                      <span className={cn('w-9 shrink-0 pr-2 text-right tabular-nums', style.gutter)}>{line.oldNo > 0 ? line.oldNo : ''}</span>
                      <span className={cn('w-9 shrink-0 pr-2 text-right tabular-nums', style.gutter)}>{line.newNo > 0 ? line.newNo : ''}</span>
                    </>
                  )}
                  <span className={cn('w-5 shrink-0 text-center', style.sign)}>{sign}</span>
                </span>
                <span className={cn('whitespace-pre pr-4', line.kind === 'context' ? 'text-fg-2' : 'text-fg')}>
                  {renderDiffLineText(line)}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

type FadeEdge = 'left' | 'right' | 'both' | undefined;

function runsToMarkdownCell(runs: readonly InlineRun[]): string {
  let out = '';
  for (const run of runs) {
    if ((run.style & INLINE_STYLE.NON_COPYABLE) !== 0) continue;
    if (run.kind === 'break') out += run.hard ? '<br>' : ' ';
    else if (run.kind === 'code') out += `\`${run.text}\``;
    else if (run.kind === 'imageInline') out += run.alt;
    else out += run.text;
  }
  return out.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function tableToMarkdown(columns: readonly TableColumnSpec[], rows: readonly TableCell[][]): string {
  if (rows.length === 0) return '';
  const colCount = Math.max(columns.length, ...rows.map((r) => r.length));
  if (colCount === 0) return '';
  const formatRow = (row: readonly TableCell[]) =>
    `| ${Array.from({ length: colCount }, (_, i) => (row[i] ? runsToMarkdownCell(row[i]!.runs) : '')).join(' | ')} |`;
  const sep = `| ${Array.from({ length: colCount }, (_, i) => {
    const align = columns[i]?.align ?? 'none';
    return align === 'left' ? ':---' : align === 'center' ? ':---:' : align === 'right' ? '---:' : '---';
  }).join(' | ')} |`;
  const lines = [formatRow(rows[0]!), sep];
  for (let r = 1; r < rows.length; r += 1) lines.push(formatRow(rows[r]!));
  return lines.join('\n');
}

export function TableBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'table' }> }) {
  const { t } = useLingui();
  const { InlineRuns } = useContext(ProseRenderContext);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [state, setState] = useState<{ overflow: boolean; fade: FadeEdge }>({ overflow: false, fade: undefined });
  const markdownTable = useMemo(() => tableToMarkdown(block.columns, block.rows), [block.columns, block.rows]);

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    const left = overflow && el.scrollLeft > 2;
    const right = overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    const fade: FadeEdge = left && right ? 'both' : left ? 'left' : right ? 'right' : undefined;
    setState((current) => (current.overflow === overflow && current.fade === fade ? current : { overflow, fade }));
  }, []);

  useLayoutEffect(measure);
  useEffect(() => {
    const scroller = scrollerRef.current;
    const table = tableRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [measure]);

  const headerRow = block.rows[0];
  const bodyRows = block.rows.slice(1);

  const colStyle = (ci: number): CSSProperties | undefined => {
    const col = block.columns[ci];
    return col && col.minEmX10 > 0
      ? ({ '--col-min': `${col.minEmX10 / 10}em` } as CSSProperties)
      : undefined;
  };

  return (
    <div className="md-table-wrap group/table">
      {markdownTable && (
        <div className="md-table-bar">
          <CopyButton text={markdownTable} size="xs" label={t`复制`} className="md-table-copy" />
        </div>
      )}
      <div
        ref={scrollerRef}
        tabIndex={state.overflow ? 0 : undefined}
        data-fade={state.fade}
        onScroll={measure}
        className="md-table"
      >
        <table ref={tableRef}>
          {headerRow && (
            <thead>
              <tr>
                {headerRow.map((cell, ci) => {
                  const col = block.columns[ci];
                  const align = col && col.align !== 'none' ? col.align : undefined;
                  return (
                    <th key={ci} align={align} data-short={cell.isShort || undefined} style={colStyle(ci)}>
                      <InlineRuns runs={cell.runs} />
                    </th>
                  );
                })}
              </tr>
            </thead>
          )}
          {bodyRows.length > 0 && (
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => {
                    const col = block.columns[ci];
                    const align = col && col.align !== 'none' ? col.align : undefined;
                    return (
                      <td key={ci} align={align} data-short={cell.isShort || undefined} style={colStyle(ci)}>
                        <InlineRuns runs={cell.runs} />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>
    </div>
  );
}

export function CalloutBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'callout' }> }) {
  const { t } = useLingui();
  const { BlockList } = useContext(ProseRenderContext);
  const title = useMemo(() => {
    const raw = block.title.trim();
    if (!raw) return '';
    switch (raw.toLowerCase()) {
      case 'note': return t({ message: '注记', context: 'prose-callout-title' });
      case 'tip': return t({ message: '提示', context: 'prose-callout-title' });
      case 'important': return t({ message: '重要', context: 'prose-callout-title' });
      case 'warning': return t({ message: '警告', context: 'prose-callout-title' });
      case 'caution': return t({ message: '注意', context: 'prose-callout-title' });
      default: return block.title;
    }
  }, [block.title, t]);
  return (
    <div className="md-callout" data-tone={block.tone}>
      {title && <strong className="md-callout-title">{title}</strong>}
      <div className="md-callout-body">
        <BlockList blocks={block.blocks} />
      </div>
    </div>
  );
}

export function DetailsBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'details' }> }) {
  const { InlineRuns, BlockList } = useContext(ProseRenderContext);
  const place = `md-prose-details:${block.id.toString()}:${block.srcUtf16Start}`;
  const [open, setOpen] = useRemembered(place, block.openDefault);

  return (
    <details className="md-details" open={open}>
      <summary
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('a, button')) return;
          event.preventDefault();
          setOpen(!open);
        }}
      >
        <IconChevronRight className="md-details-chevron size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">
          {block.summary.length > 0 ? <InlineRuns runs={block.summary} /> : <Trans>展开</Trans>}
        </span>
      </summary>
      {open && (
        <div className="md-details-body">
          <BlockList blocks={block.blocks} />
        </div>
      )}
    </details>
  );
}

function hasHeavyNestedBlock(blocks: readonly DisplayBlock[]): boolean {
  for (const b of blocks) {
    if (b.kind === 'diagram' || b.kind === 'artifact') return true;
    if (b.kind === 'code' && (b.codeFlags & CODE_FLAGS.HTML_SVG_PREVIEWABLE) !== 0) return true;
  }
  return false;
}

export function TabsBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'tabs' }> }) {
  const { BlockList } = useContext(ProseRenderContext);
  const place = `md-prose-tabs:${block.id.toString()}:${block.srcUtf16Start}`;
  const [selectedKey, setSelectedKey] = useRemembered(place, '0');
  const activeIndex = Math.min(Math.max(0, Number.parseInt(selectedKey, 10) || 0), Math.max(0, block.tabs.length - 1));
  const panelBase = useId();
  const panelIdOf = (index: number) => `${panelBase}-panel-${index}`;
  const options = useMemo<SegmentOption<string>[]>(
    () => block.tabs.map((tab, i) => ({ value: String(i), label: tab.label, panelId: panelIdOf(i) })),
    [block.tabs, panelBase],
  );
  // Keep panel height steady via CSS grid overlay when all tabs are lightweight content.
  const stackPanels = useMemo(
    () => block.tabs.length > 1 && block.tabs.length <= 6 && block.tabs.every((t) => t.blocks.length <= 6 && !hasHeavyNestedBlock(t.blocks)),
    [block.tabs],
  );

  if (block.tabs.length === 0) return null;

  return (
    <div className="md-tabs">
      <div className="md-tabs-bar">
        <UnderlineTabs value={String(activeIndex)} options={options} onChange={setSelectedKey} scrollable />
      </div>
      {stackPanels ? (
        <div className="grid grid-cols-[minmax(0,1fr)]">
          {block.tabs.map((tab, i) => {
            const active = i === activeIndex;
            const panelId = panelIdOf(i);
            return (
              <div
                key={i}
                id={panelId}
                role="tabpanel"
                aria-labelledby={underlineTabId(panelId, String(i))}
                aria-hidden={!active || undefined}
                inert={!active || undefined}
                className={cn('md-tabs-panel col-start-1 row-start-1', !active && 'pointer-events-none invisible select-none')}
              >
                <BlockList blocks={tab.blocks} />
              </div>
            );
          })}
        </div>
      ) : (
        <div id={panelIdOf(activeIndex)} role="tabpanel" aria-labelledby={underlineTabId(panelIdOf(activeIndex), String(activeIndex))} className="md-tabs-panel">
          <BlockList blocks={block.tabs[activeIndex]!.blocks} />
        </div>
      )}
    </div>
  );
}

export function MetricsBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'metrics' }> }) {
  if (block.items.length === 0) return null;
  return (
    <div className="md-metrics">
      {block.title && <div className="md-metrics-title">{block.title}</div>}
      <div className="md-metrics-grid">
        {block.items.map((item, index) => (
          <div key={index} className="md-metric-card">
            <div className="md-metric-label">{item.label}</div>
            <div className="md-metric-row">
              <span className="md-metric-value">{item.value}</span>
              {item.delta && <span className="md-metric-delta" data-tone={item.tone}>{item.delta}</span>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function StepsBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'steps' }> }) {
  const { InlineRuns } = useContext(ProseRenderContext);
  if (block.items.length === 0) return null;
  return (
    <ol className="md-steps">
      {block.items.map((item, index) => (
        <li key={index} className="md-step" data-status={item.status}>
          <span className="md-step-rail" aria-hidden><span className="md-step-dot" /></span>
          <div className="md-step-body">
            <div className="md-step-title">{item.title}</div>
            {item.detail.length > 0 && (
              <div className="md-step-detail"><InlineRuns runs={item.detail} /></div>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function ArtifactBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'artifact' }> }) {
  const { t } = useLingui();
  const resources = useTranscriptResources();
  const reference = useMemo<VisualizationReference>(
    () => ({ path: block.path, ...(block.title ? { title: block.title } : {}), ...(block.wide ? { mode: 'wide' as const } : {}) }),
    [block.path, block.title, block.wide],
  );

  if (resources) {
    const resource = resources.resources[block.path];
    const title = block.title || block.path.split('/').pop() || t`交互预览`;
    const safeUrl = resource ? safeResourceHref(resource.previewUrl ?? resource.url) : null;
    return (
      <div className="my-2">
        {safeUrl
          ? <a href={safeUrl} target="_blank" rel="noopener noreferrer">{title}</a>
          : <span className="text-fg-3"><Trans>{title} · 预览不可用</Trans></span>}
      </div>
    );
  }

  return <div className="my-2"><VisualizationPreview reference={reference} /></div>;
}

export function QuoteChipBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'quoteChip' }> }) {
  const { t } = useLingui();
  const { InlineRuns } = useContext(ProseRenderContext);
  const place = `md-prose-quote:${block.id.toString()}:${block.srcUtf16Start}`;
  const [open, setOpen] = useRemembered(place, false);
  const previewText = block.preview || block.fullText;

  return (
    <div className="md-quote-chip-wrap">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t`收起` : t({ message: '引用', context: 'session-quote-action' })}
        className="md-quote-chip"
        onClick={() => setOpen(!open)}
      >
        <IconMessageSquareQuote className="size-3.5 shrink-0 text-fg-3" aria-hidden />
        <span className="min-w-0 truncate">{previewText}</span>
        <IconChevronRight
          className={cn(
            'size-3 shrink-0 text-fg-4 transition-transform duration-[var(--duration-base)] ease-out-soft',
            open && 'rotate-90 text-fg-3',
          )}
          aria-hidden
        />
      </button>
      {open && (
        <div className="md-quote-chip-body">
          {block.runs.length > 0 ? <InlineRuns runs={block.runs} /> : block.fullText}
        </div>
      )}
    </div>
  );
}

export function FootnoteSectionBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'footnoteSection' }> }) {
  const { InlineRuns, footnoteIdPrefix } = useContext(ProseRenderContext);
  if (block.items.length === 0) return null;
  return (
    <section data-footnotes>
      <h2><Trans>脚注</Trans></h2>
      <ol>
        {block.items.map((item) => (
          <li key={item.index} id={`${footnoteIdPrefix}-fn-${encodeURIComponent(item.label)}`} value={item.index} data-footnote-id={item.label}>
            <InlineRuns runs={item.runs} />
          </li>
        ))}
      </ol>
    </section>
  );
}
