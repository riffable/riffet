import {
  Fragment,
  memo,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { BUILTIN_DIAGRAM_LANGUAGES, type DiagramAvailability } from '@contracts';
import { IconExternalLink } from '@/components/icons';
import { Kbd } from '@/components/ui/controls';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { diagramFrameUrl } from '@/lib/api';
import { projectFileUrl } from '@/lib/files';
import {
  BLOCK_FLAGS,
  INLINE_STYLE,
  PROSE_FLAGS,
  isProseWasmReady,
  mathLayoutWasm,
  onProseWasmReady,
  parseProseWasm,
  type DisplayBlock,
  type HeadingEntry,
  type InlineRun,
  type MathGlyphStyle,
  type MathScene,
  type ProseDocument,
} from '@/lib/prose';
import { cn } from '@/lib/utils';
import { visualizationReferenceFromHref } from '../../../../../packages/timeline/src/index';
import { CODE_TEXT } from './codeSurface';
import {
  previewOnPlainClick,
  resolveFileMention,
  resolveTranscriptPath,
  useFileAccess,
} from './fileAccess';
import { localImagePath, useImageSource } from './imageSource';
import { ZoomableImage } from './ImageViewer';
import { useMath, type MathModules } from './mathRenderer';
import {
  ArtifactBlockView,
  CalloutBlockView,
  CodeBlockView,
  DetailsBlockView,
  DiagramBlockView,
  DiffBlockView,
  FootnoteSectionBlockView,
  MetricsBlockView,
  ProseRenderContext,
  QuoteChipBlockView,
  StepsBlockView,
  TableBlockView,
  TabsBlockView,
  isSafeWebUrl,
  safeImageSrc,
  safeResourceHref,
  type ProseRenderContextValue,
  type ResourceComponents,
} from './ProseRichBlocks';
import { RememberedScope } from './rememberedState';
import { InlineWebLink } from './InlineWebLink';
import { useTranscriptResources } from './transcriptResources';
import { usePreviewableFilePath } from './usePreviewableFile';
import { isBareWebAutolink } from './userLinkPresentation';
import { VisualizationPreview } from './VisualizationPreview';

export { isSafeWebUrl, safeImageSrc };

const KATEX_OPTIONS = { strict: 'ignore', trust: false } as const;
const MATH_SERIF_FONT = 'Georgia, "Times New Roman", "STIX Two Math", serif';

function katexHtml(
  katex: MathModules['katex'],
  tex: string,
  displayMode: boolean,
  throwOnError: boolean,
): string | undefined {
  try {
    return katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode, throwOnError });
  } catch {
    return undefined;
  }
}

/**
 * The offline `riffet-prose` vector scene is the primary math renderer: it ships with the parser,
 * needs no network or second chunk, and covers standard TeX. The engine flags formulas it cannot
 * lay out (`supported: false`, e.g. exotic macros/environments); those — and any missing scene or
 * unavailable WASM — fall back to KaTeX, and only the raw TeX remains when both are unavailable.
 */
type MathView =
  | { kind: 'scene'; scene: MathScene }
  | { kind: 'katex'; html: string }
  | { kind: 'text' };

function resolveMathView(
  tex: string,
  native: MathScene | undefined,
  displayMode: boolean,
  mathModules: MathModules | undefined,
): MathView {
  if (native && native.supported && sceneHasContent(native)) return { kind: 'scene', scene: native };
  const nativeReadable = Boolean(native && sceneHasContent(native));
  // When the engine already drew a readable fallback scene, ask KaTeX to throw on a parse error:
  // a half-written formula while streaming then falls through to that scene instead of red
  // `katex-error` HTML. With no native drawing at all, keep KaTeX's own error rendering.
  const html = mathModules ? katexHtml(mathModules.katex, tex, displayMode, nativeReadable) : undefined;
  if (html) return { kind: 'katex', html };
  // KaTeX is absent or rejected the formula: keep the engine's readable fallback scene when it drew
  // something, rather than dropping to the raw source while KaTeX loads.
  if (nativeReadable && native) return { kind: 'scene', scene: native };
  return { kind: 'text' };
}

/**
 * The native scene for one formula, memoized independently of KaTeX's chunk state: KaTeX arriving
 * must not rebuild the scene and invalidate `MathSceneSvg`, and a WASM module that finishes after
 * first paint upgrades the formula once `wasmReady` flips.
 */
function useNativeMathScene(tex: string, scene: MathScene | undefined, displayMode: boolean): MathScene | undefined {
  const wasmReady = useSyncExternalStore(onProseWasmReady, isProseWasmReady, () => false);
  return useMemo(
    () => scene ?? (wasmReady ? mathLayoutWasm(tex, displayMode) : null) ?? undefined,
    [tex, scene, displayMode, wasmReady],
  );
}

function glyphFontProps(style: MathGlyphStyle): { fontFamily: string; fontStyle: 'normal' | 'italic'; fontWeight: number } {
  switch (style) {
    case 'italic':
      return { fontFamily: MATH_SERIF_FONT, fontStyle: 'italic', fontWeight: 400 };
    case 'bold':
    case 'blackboard':
      return { fontFamily: MATH_SERIF_FONT, fontStyle: 'normal', fontWeight: 700 };
    case 'boldItalic':
      return { fontFamily: MATH_SERIF_FONT, fontStyle: 'italic', fontWeight: 700 };
    case 'mono':
      return { fontFamily: 'var(--font-mono)', fontStyle: 'normal', fontWeight: 400 };
    case 'operator':
    case 'roman':
    default:
      return { fontFamily: MATH_SERIF_FONT, fontStyle: 'normal', fontWeight: 400 };
  }
}

/** Zero-network offline vector math renderer backed by Rust `MathScene` layout commands (in `em` units). */
export const MathSceneSvg = memo(function MathSceneSvg({
  scene,
  display = false,
  tex,
}: {
  scene: MathScene;
  display?: boolean;
  tex?: string;
}) {
  const pad = 0.08;
  const rawWidth = Number.isFinite(scene.width) && scene.width > 0 ? scene.width : 0.4;
  const ascent = Number.isFinite(scene.ascent) && scene.ascent >= 0 ? scene.ascent : 0.8;
  const descent = Number.isFinite(scene.descent) && scene.descent >= 0 ? scene.descent : 0.2;
  const width = rawWidth + pad * 2;
  const height = Math.max(0.5, ascent + descent) + pad * 2;

  return (
    <svg
      role="img"
      aria-label={tex || undefined}
      className="md-math-svg"
      viewBox={`${-pad} ${-pad} ${width} ${height}`}
      style={{
        width: `${width}em`,
        height: `${height}em`,
        fontSize: display ? '1.15em' : '1.05em',
        verticalAlign: display ? undefined : `${-(descent + pad)}em`,
      }}
    >
      {scene.rules.map((r, i) => (
        <rect key={`r${i}`} x={r.x} y={r.y} width={Math.max(0, r.w)} height={Math.max(0, r.h)} fill="currentColor" />
      ))}
      {scene.paths.map((p, i) => (
        <polyline
          key={`p${i}`}
          fill="none"
          stroke="currentColor"
          strokeWidth={p.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={p.points.map(([px, py]) => `${px},${py}`).join(' ')}
        />
      ))}
      {scene.glyphs.map((g, i) => {
        const font = glyphFontProps(g.style);
        return (
          <text
            key={`g${i}`}
            x={g.x}
            y={g.y}
            fontSize={g.scale}
            fontFamily={font.fontFamily}
            fontStyle={font.fontStyle}
            fontWeight={font.fontWeight}
            fill="currentColor"
          >
            {g.text}
          </text>
        );
      })}
    </svg>
  );
});

function sceneHasContent(scene: MathScene | undefined): scene is MathScene {
  return Boolean(scene && (scene.glyphs.length > 0 || scene.rules.length > 0 || scene.paths.length > 0));
}

/**
 * Whether at least one formula is not already covered by a supported, non-empty native scene. A
 * document where `riffet-prose` lays out every formula needs no KaTeX chunk at all.
 */
export function docNeedsKatexFallback(blocks: readonly DisplayBlock[]): boolean {
  const sceneMissing = (scene: MathScene | undefined): boolean =>
    !scene || !scene.supported || !sceneHasContent(scene);
  for (const b of blocks) {
    if (b.kind === 'mathBlock') {
      if (sceneMissing(b.scene)) return true;
    }
    if (b.kind === 'prose' || b.kind === 'heading' || b.kind === 'quoteChip') {
      if (b.runs.some((r) => r.kind === 'mathInline' && sceneMissing(r.scene))) return true;
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        for (const cell of row) {
          if (cell.runs.some((r) => r.kind === 'mathInline' && sceneMissing(r.scene))) return true;
        }
      }
    } else if (b.kind === 'callout') {
      if (docNeedsKatexFallback(b.blocks)) return true;
    } else if (b.kind === 'details') {
      if (b.summary.some((r) => r.kind === 'mathInline' && sceneMissing(r.scene)) || docNeedsKatexFallback(b.blocks)) return true;
    } else if (b.kind === 'tabs') {
      if (b.tabs.some((tab) => docNeedsKatexFallback(tab.blocks))) return true;
    } else if (b.kind === 'steps') {
      if (b.items.some((item) => item.detail.some((r) => r.kind === 'mathInline' && sceneMissing(r.scene)))) return true;
    } else if (b.kind === 'footnoteSection') {
      if (b.items.some((item) => item.runs.some((r) => r.kind === 'mathInline' && sceneMissing(r.scene)))) return true;
    }
  }
  return false;
}

function wrapInlineStyle(style: number, content: ReactNode): ReactNode {
  let node = content;
  if ((style & INLINE_STYLE.STRIKETHROUGH) !== 0) node = <del>{node}</del>;
  if ((style & INLINE_STYLE.EMPHASIS) !== 0) node = <em>{node}</em>;
  if ((style & INLINE_STYLE.STRONG) !== 0) node = <strong>{node}</strong>;
  if ((style & INLINE_STYLE.NON_COPYABLE) !== 0) node = <span className="select-none">{node}</span>;
  return node;
}

function ProseImage({
  src,
  alt,
  isLocal,
  localPath,
  placeholder,
  className = 'my-1',
}: {
  src: string;
  alt: string;
  isLocal: boolean;
  localPath: string;
  placeholder: 'small' | 'large';
  className?: string;
}) {
  const { t } = useLingui();
  const ctx = useContext(ProseRenderContext);
  const imageSource = useImageSource();
  const files = useFileAccess();
  const resources = useTranscriptResources();

  if (ctx.resourceComponents?.img) {
    const CustomImg = ctx.resourceComponents.img;
    if (typeof CustomImg === 'function') {
      const safeCustomSrc = safeImageSrc(src);
      if (!safeCustomSrc) return <span className="text-xs text-fg-3">{alt || t`图片不可用`}</span>;
      return <CustomImg src={safeCustomSrc} alt={alt} />;
    }
  }

  const path = isLocal ? (localPath || localImagePath(src)) : localImagePath(src);
  const filePath = path && resolveTranscriptPath(resources ? undefined : files, path, 'resource');
  if (path && !filePath) return <span className="text-xs text-fg-3">{alt || t`图片不可用`}</span>;
  const image = filePath ? imageSource(filePath) : undefined;
  if (resources && path && !image) return <span className="text-xs text-fg-3">{alt || t`图片不可用`}</span>;
  if (resources && /^\/api\//.test(src.trim())) return <span className="text-xs text-fg-3">{alt || t`图片不可用`}</span>;
  const resolved = safeImageSrc(image || src);
  if (!resolved) return <span className="text-xs text-fg-3">{alt || t`图片不可用`}</span>;
  const label = path ?? (alt || undefined);
  return (
    <ZoomableImage
      src={resolved}
      name={alt || path?.split('/').pop() || t({ message: '图片', context: 'session-image-name' })}
      {...(label ? { label } : {})}
      maxHeight={448}
      className={className}
      placeholder={placeholder}
    />
  );
}

function ProseCodeRun({ run }: { run: Extract<InlineRun, { kind: 'code' }> }) {
  const { t } = useLingui();
  const ctx = useContext(ProseRenderContext);
  const files = useFileAccess();
  const openFn = files?.open ?? ctx.onOpenFile;
  const candidate = run.filePath && openFn
    ? (files ? resolveTranscriptPath(files, run.filePath) : ctx.conversationFiles ? resolveFileMention(run.filePath, ctx.conversationFiles) : run.filePath)
    : undefined;
  const path = usePreviewableFilePath(files?.projectId, candidate);

  if (path && openFn) {
    const line = run.fileLine > 0 ? run.fileLine : undefined;
    const tipLabel = t`在右侧预览 ${path}${line ? `:${line}` : ''}`;
    if (files?.projectId) {
      return (
        <Tip label={tipLabel}>
          <a href={projectFileUrl(files.projectId, path)} target="_blank" rel="noopener" className="md-file-mention" onClick={previewOnPlainClick(openFn, path, line)}>
            <code>{run.text}</code>
          </a>
        </Tip>
      );
    }
    return (
      <Tip label={tipLabel}>
        <button type="button" className="md-file-mention" onClick={() => openFn(path, line)}><code>{run.text}</code></button>
      </Tip>
    );
  }
  return <>{wrapInlineStyle(run.style, <code>{run.text}</code>)}</>;
}

function ProseLinkRun({ run }: { run: Extract<InlineRun, { kind: 'link' }> }) {
  const { t } = useLingui();
  const ctx = useContext(ProseRenderContext);
  const files = useFileAccess();
  const resources = useTranscriptResources();
  const content = wrapInlineStyle(run.style, run.text || run.href);
  const rawFilePath = run.linkKind === 'file' ? (run.filePath || run.href) : undefined;
  const fileCandidate = !ctx.resourceComponents?.a && !resources && rawFilePath
    ? (files ? resolveTranscriptPath(files, rawFilePath) : ctx.conversationFiles ? resolveFileMention(rawFilePath, ctx.conversationFiles) : ctx.onOpenFile ? rawFilePath : undefined)
    : undefined;
  const resolvedFilePath = usePreviewableFilePath(files?.projectId, fileCandidate);

  if (ctx.resourceComponents?.a) {
    const CustomLink = ctx.resourceComponents.a;
    if (typeof CustomLink === 'function') {
      const safeHref = safeResourceHref(run.href);
      if (!safeHref) return <span>{content}</span>;
      return <CustomLink href={safeHref}>{content}</CustomLink>;
    }
  }

  const visualization = run.linkKind === 'artifact' ? visualizationReferenceFromHref(run.href) : undefined;
  if (visualization) {
    if (resources) {
      const resource = resources.resources[visualization.path];
      const title = visualization.title || visualization.path.split('/').pop() || t`交互预览`;
      const safeUrl = resource ? safeResourceHref(resource.previewUrl ?? resource.url) : null;
      return safeUrl ? (
        <a href={safeUrl} target="_blank" rel="noopener noreferrer">{title}</a>
      ) : (
        <span className="text-fg-3"><Trans>{title} · 预览不可用</Trans></span>
      );
    }
    return <VisualizationPreview reference={visualization} />;
  }

  if (resources && run.href) {
    const resource =
      resources.resources[run.href] ??
      (run.linkKind === 'file' && run.filePath ? resources.resources[run.filePath] : undefined);
    if (resource) {
      const safeUrl = safeResourceHref(resource.url);
      return safeUrl
        ? <a href={safeUrl} target="_blank" rel="noopener noreferrer">{content}</a>
        : <span>{content}</span>;
    }
    if (run.linkKind !== 'web' || /^\/api\//.test(run.href.trim())) {
      return <span>{content}</span>;
    }
  }

  if (run.linkKind === 'text') {
    return <Tip label={run.href || undefined}><span>{content}</span></Tip>;
  }

  if (run.linkKind === 'web') {
    if (!isSafeWebUrl(run.href)) return <span>{content}</span>;
    const trimmedHref = run.href.trim();
    const rawText = run.text || trimmedHref;
    if (isBareWebAutolink(trimmedHref, rawText, { hasExplicitTitle: Boolean(run.title), isCodeStyled: run.style !== 0 })) {
      return <InlineWebLink href={trimmedHref} rawText={rawText} resolveTitle={!ctx.streaming} />;
    }
    const anchor = (
      <a href={trimmedHref} target="_blank" rel="noreferrer noopener">
        {content}
      </a>
    );
    return run.title ? <Tip label={run.title}>{anchor}</Tip> : anchor;
  }

  // Local file link
  const line = run.fileLine > 0 ? run.fileLine : undefined;
  const openFn = files?.open ?? ctx.onOpenFile;
  const path = resolvedFilePath;

  if (!path) return <span>{content}</span>;

  if (files?.projectId) {
    if (!openFn) {
      return (
        <a href={projectFileUrl(files.projectId, path)} target="_blank" rel="noopener">
          {content}
        </a>
      );
    }
    return (
      <Tip label={t`在右侧预览 ${path}${line ? `:${line}` : ''}`}>
        <a
          href={projectFileUrl(files.projectId, path)}
          target="_blank"
          rel="noopener"
          onClick={previewOnPlainClick(openFn, path, line)}
        >
          {content}
        </a>
      </Tip>
    );
  }

  if (openFn) {
    return (
      <Tip label={t`在右侧预览 ${path}${line ? `:${line}` : ''}`}>
        <button type="button" className="md-file-mention" onClick={() => openFn(path, line)}>
          {content}
        </button>
      </Tip>
    );
  }

  return <Tip label={run.href}><span>{content}</span></Tip>;
}

function ProseMathInlineRun({ run }: { run: Extract<InlineRun, { kind: 'mathInline' }> }) {
  const { mathModules } = useContext(ProseRenderContext);
  const native = useNativeMathScene(run.tex, run.scene, false);
  const view = useMemo(
    () => resolveMathView(run.tex, native, false, mathModules),
    [run.tex, native, mathModules],
  );
  if (view.kind === 'katex') return <span dangerouslySetInnerHTML={{ __html: view.html }} />;
  if (view.kind === 'scene') return <MathSceneSvg scene={view.scene} display={false} tex={run.tex} />;
  return <span className="text-[1.05em] italic">{run.tex}</span>;
}

function ProseCitationRun({ run }: { run: Extract<InlineRun, { kind: 'citation' }> }) {
  const safeUrl = run.url && isSafeWebUrl(run.url) ? run.url.trim() : undefined;
  const badge = run.id.length <= 6 ? run.id : `${run.id.slice(0, 5)}…`;
  const title = run.label || run.id;
  const tipLabel = safeUrl && title !== safeUrl ? `${title} · ${safeUrl}` : title;

  return (
    <sup className="md-cite-wrap select-none">
      <Popover>
        <Tip label={tipLabel}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="md-cite select-none"
              data-cite={badge}
              aria-label={title}
            />
          </PopoverTrigger>
        </Tip>
        <PopoverContent className="w-64 p-2.5 text-xs">
          <div className="break-words font-medium text-fg">{title}</div>
          {safeUrl && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="mt-1.5 flex items-center gap-1 break-all text-2xs text-accent hover:underline"
            >
              <IconExternalLink className="size-3 shrink-0" />
              <span className="truncate">{safeUrl}</span>
            </a>
          )}
        </PopoverContent>
      </Popover>
    </sup>
  );
}

function InlineRuns({ runs }: { runs: readonly InlineRun[] }) {
  return (
    <>
      {runs.map((run, index) => {
        switch (run.kind) {
          case 'text':
            return <Fragment key={index}>{wrapInlineStyle(run.style, run.text)}</Fragment>;
          case 'code':
            return <ProseCodeRun key={index} run={run} />;
          case 'link':
            return <ProseLinkRun key={index} run={run} />;
          case 'mathInline':
            return <ProseMathInlineRun key={index} run={run} />;
          case 'imageInline':
            return (
              <ProseImage
                key={index}
                src={run.src}
                alt={run.alt}
                isLocal={run.isLocal}
                localPath={run.localPath}
                placeholder="small"
              />
            );
          case 'kbd':
            return <Kbd key={index} className="md-kbd mx-0.5 align-baseline">{run.text}</Kbd>;
          case 'sup':
            return <sup key={index}>{wrapInlineStyle(run.style, run.text)}</sup>;
          case 'sub':
            return <sub key={index}>{wrapInlineStyle(run.style, run.text)}</sub>;
          case 'break':
            return run.hard ? <br key={index} /> : '\n';
          case 'footnoteRef':
            return (
              <ProseFootnoteRef key={index} label={run.label} index={run.index} />
            );
          case 'citation':
            return <ProseCitationRun key={index} run={run} />;
          case 'mention':
            return (
              <span
                key={index}
                className="md-mention"
                data-mention-kind={run.mentionKind}
                data-mention-target={run.target}
              >
                {wrapInlineStyle(run.style, run.text || run.target)}
              </span>
            );
        }
      })}
    </>
  );
}

function ProseFootnoteRef({ label, index }: { label: string; index: number }) {
  const { footnoteIdPrefix } = useContext(ProseRenderContext);
  return (
    <sup className="md-footnote-ref">
      <a
        href={`#${footnoteIdPrefix}-fn-${encodeURIComponent(label)}`}
        data-footnote-ref={label}
        onClick={(event) => {
          event.preventDefault();
          const root = event.currentTarget.closest('.md');
          const target = root?.querySelector<HTMLElement>(`[data-footnote-id="${CSS.escape(label)}"]`);
          target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }}
      >
        {index}
      </a>
    </sup>
  );
}

function MathBlockView({ block }: { block: Extract<DisplayBlock, { kind: 'mathBlock' }> }) {
  const { mathModules } = useContext(ProseRenderContext);
  const native = useNativeMathScene(block.tex, block.scene, true);
  const view = useMemo(
    () => resolveMathView(block.tex, native, true, mathModules),
    [block.tex, native, mathModules],
  );
  if (view.kind === 'katex') {
    return <div className="md-math-katex" dangerouslySetInnerHTML={{ __html: view.html }} />;
  }
  if (view.kind === 'scene') {
    return (
      <div className="md-math-block">
        <MathSceneSvg scene={view.scene} display tex={block.tex} />
      </div>
    );
  }
  return (
    <div className="my-3 overflow-x-auto py-0.5 text-center text-[1.21em] italic leading-[1.2] [overflow-wrap:anywhere]">
      {block.tex}
    </div>
  );
}

function ProseMarkdownPreview({ code, streaming, scopeKey }: { code: string; streaming: boolean; scopeKey: string }) {
  const ctx = useContext(ProseRenderContext);
  const outerScope = useContext(RememberedScope);
  const nestedDoc = useMemo(
    () => parseProseWasm(code, streaming ? PROSE_FLAGS.DEFAULT | PROSE_FLAGS.STREAMING : PROSE_FLAGS.DEFAULT),
    [code, streaming],
  );
  if (!nestedDoc) {
    return (
      <pre className={cn(CODE_TEXT, 'whitespace-pre-wrap break-words text-fg')}>
        <code>{code}</code>
      </pre>
    );
  }
  const rendered = (
    <ProseRenderer
      doc={nestedDoc}
      streaming={streaming}
      frozen={ctx.frozen}
      onOpenFile={ctx.onOpenFile}
      conversationFiles={ctx.conversationFiles}
      projectPath={ctx.projectPath}
      diagramFrame={ctx.diagramFrame}
      mathModules={ctx.mathModules}
      resourceComponents={ctx.resourceComponents}
    />
  );
  if (outerScope === undefined) return rendered;
  return (
    <RememberedScope.Provider value={`${outerScope}/preview:${scopeKey}`}>
      {rendered}
    </RememberedScope.Provider>
  );
}

function renderBlockInner(block: DisplayBlock, chapters: boolean): ReactNode {
  const tight = (block.flags & BLOCK_FLAGS.TIGHT_SPACING) !== 0;

  switch (block.kind) {
    case 'prose':
      return (
        <p className={tight ? 'md-tight' : undefined}>
          <InlineRuns runs={block.runs} />
        </p>
      );
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.level));
      const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Tag
          data-heading-ordinal={block.ordinal}
          data-heading-slug={block.slug || undefined}
          data-md-heading={chapters ? String(block.ordinal) : undefined}
        >
          <InlineRuns runs={block.runs} />
        </Tag>
      );
    }
    case 'code':
      return <CodeBlockView block={block} />;
    case 'diff':
      return <DiffBlockView block={block} />;
    case 'table':
      return <TableBlockView block={block} />;
    case 'mathBlock':
      return <MathBlockView block={block} />;
    case 'diagram':
      return <DiagramBlockView block={block} />;
    case 'image':
      return (
        <div className="md-image">
          <ProseImage
            src={block.src}
            alt={block.alt}
            isLocal={block.isLocal}
            localPath={block.localPath}
            placeholder="large"
            className=""
          />
        </div>
      );
    case 'callout':
      return <CalloutBlockView block={block} />;
    case 'details':
      return <DetailsBlockView block={block} />;
    case 'tabs':
      return <TabsBlockView block={block} />;
    case 'metrics':
      return <MetricsBlockView block={block} />;
    case 'steps':
      return <StepsBlockView block={block} />;
    case 'artifact':
      return <ArtifactBlockView block={block} />;
    case 'quoteChip':
      return <QuoteChipBlockView block={block} />;
    case 'rule':
      return <hr />;
    case 'footnoteSection':
      return <FootnoteSectionBlockView block={block} />;
  }
}

function wrapBlockNesting(block: DisplayBlock, body: ReactNode, orderedList: boolean): ReactNode {
  const quoteInsideList = (block.flags & BLOCK_FLAGS.QUOTE_INSIDE_LIST) !== 0;
  const quoteGroupStart = (block.flags & BLOCK_FLAGS.QUOTE_GROUP_START) !== 0;
  const listGroupStart = (block.flags & BLOCK_FLAGS.LIST_GROUP_START) !== 0;
  const tightListItem = (block.flags & BLOCK_FLAGS.TIGHT_LIST_ITEM) !== 0;

  const wrapQuotes = (node: ReactNode): ReactNode => {
    let wrapped = node;
    for (let q = 0; q < block.quoteDepth; q += 1) {
      const isOutermost = q === block.quoteDepth - 1;
      wrapped = (
        <div
          className="md-quote-block"
          data-quote-start={isOutermost && quoteGroupStart ? '' : undefined}
        >
          {wrapped}
        </div>
      );
    }
    return wrapped;
  };

  const wrapList = (node: ReactNode): ReactNode => {
    const continuation = block.listMarkerKind === 'none';
    const indentEm = (block.listDepth - 1) * 1.35;
    let marker: ReactNode = null;
    if (block.listMarkerKind === 'bullet') {
      const bulletDepth = Math.min(3, block.listDepth);
      marker = <span className="md-list-bullet" data-depth={bulletDepth} aria-hidden />;
    } else if (block.listMarkerKind === 'ordered') {
      marker = <span className="md-list-num" data-order={`${block.listOrder}.`} aria-hidden />;
    } else if (block.listMarkerKind === 'taskChecked' || block.listMarkerKind === 'taskUnchecked') {
      marker = (
        <input
          type="checkbox"
          checked={block.listMarkerKind === 'taskChecked'}
          readOnly
          disabled
          tabIndex={-1}
        />
      );
    }
    return (
      <div
        className="md-list-row"
        data-continuation={continuation ? '' : undefined}
        data-list-start={listGroupStart ? '' : undefined}
        data-marker-kind={block.listMarkerKind}
        data-ordered={orderedList ? '' : undefined}
        data-tight={tightListItem ? '' : undefined}
        style={indentEm > 0 ? { paddingLeft: `${indentEm}em` } : undefined}
      >
        <span className="md-list-marker" aria-hidden={marker === null || undefined}>
          {marker}
        </span>
        <div className="md-list-body min-w-0">{node}</div>
      </div>
    );
  };

  let content = body;
  if (quoteInsideList && block.listDepth > 0 && block.quoteDepth > 0) {
    content = wrapQuotes(content);
    content = wrapList(content);
  } else {
    if (block.listDepth > 0) content = wrapList(content);
    if (block.quoteDepth > 0) content = wrapQuotes(content);
  }

  return content;
}

interface DisplayBlockItemProps {
  readonly block: DisplayBlock;
  readonly orderedList: boolean;
  readonly chapters: boolean;
  readonly hasMath: boolean;
  readonly frozen: boolean;
}

const DisplayBlockItem = memo(
  function DisplayBlockItem({ block, orderedList, chapters }: DisplayBlockItemProps) {
    const inner = renderBlockInner(block, chapters);
    if (inner === null) return null;
    return <>{wrapBlockNesting(block, inner, orderedList)}</>;
  },
  (prev, next) =>
    prev.block.hash === next.block.hash &&
    prev.block.id === next.block.id &&
    prev.orderedList === next.orderedList &&
    prev.chapters === next.chapters &&
    prev.hasMath === next.hasMath &&
    prev.frozen === next.frozen,
);

function stableBlockKeys(blocks: readonly DisplayBlock[]): string[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const base = block.id.toString();
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}:${block.srcUtf16Start}:${count}`;
  });
}

function orderedListFlags(blocks: readonly DisplayBlock[]): boolean[] {
  const orderedByDepth = new Map<number, boolean>();
  return blocks.map((block) => {
    if (block.listDepth === 0) {
      orderedByDepth.clear();
      return false;
    }
    if ((block.flags & BLOCK_FLAGS.LIST_GROUP_START) !== 0) {
      orderedByDepth.clear();
    }
    for (const depth of orderedByDepth.keys()) {
      if (depth > block.listDepth) orderedByDepth.delete(depth);
    }
    if (block.listMarkerKind === 'ordered') {
      orderedByDepth.set(block.listDepth, true);
      return true;
    }
    if (block.listMarkerKind !== 'none') {
      orderedByDepth.set(block.listDepth, false);
      return false;
    }
    return orderedByDepth.get(block.listDepth) === true;
  });
}

function ProseBlockList({ blocks }: { blocks: readonly DisplayBlock[] }) {
  const ctx = useContext(ProseRenderContext);
  const hasMath = Boolean(ctx.mathModules);
  const keys = stableBlockKeys(blocks);
  const orderedFlags = orderedListFlags(blocks);

  return (
    <>
      {blocks.map((block, index) => (
        <DisplayBlockItem
          key={keys[index]!}
          block={block}
          orderedList={orderedFlags[index]!}
          chapters={ctx.chapters}
          hasMath={hasMath}
          frozen={ctx.frozen}
        />
      ))}
    </>
  );
}

function sameHeadings(a: readonly HeadingEntry[], b: readonly HeadingEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.ordinal !== y.ordinal || x.level !== y.level || x.title !== y.title || x.slug !== y.slug) {
      return false;
    }
  }
  return true;
}

export interface ProseRendererProps {
  readonly doc: ProseDocument;
  readonly className?: string;
  /** When true, omits the outer `.md` div so `Markdown.tsx` keeps a single `.md` root for `ChapterNavigation`. */
  readonly bare?: boolean;
  readonly muted?: boolean;
  readonly thought?: boolean;
  readonly streaming?: boolean;
  readonly chapters?: boolean;
  readonly frozen?: boolean;
  readonly sessionId?: string;
  readonly projectPath?: string;
  readonly serverId?: string;
  readonly diagrams?: DiagramAvailability;
  readonly diagramFrame?: (language: string) => string | undefined;
  readonly onOpenFile?: (path: string, line?: number) => void;
  readonly conversationFiles?: readonly string[];
  readonly onHeadings?: (headings: readonly HeadingEntry[]) => void;
  readonly mathModules?: MathModules;
  readonly resourceComponents?: ResourceComponents;
}

export const ProseRenderer = memo(function ProseRenderer({
  doc,
  className,
  bare = false,
  muted = false,
  thought = false,
  streaming = false,
  chapters = false,
  frozen = false,
  projectPath,
  serverId,
  diagrams,
  diagramFrame: externalDiagramFrame,
  onOpenFile,
  conversationFiles,
  onHeadings,
  mathModules: externalMathModules,
  resourceComponents,
}: ProseRendererProps) {
  const resources = useTranscriptResources();
  const needsMath = useMemo(
    () => externalMathModules === undefined && docNeedsKatexFallback(doc.blocks),
    [externalMathModules, doc.blocks],
  );
  const localMath = useMath(needsMath);
  const mathModules = externalMathModules ?? localMath;

  const diagramFrame = useMemo(() => {
    if (externalDiagramFrame) return externalDiagramFrame;
    return (language: string) => {
      if (resources) return Object.hasOwn(resources.diagramPages, language) ? resources.diagramPages[language] : undefined;
      if (BUILTIN_DIAGRAM_LANGUAGES.some((alias) => alias === language)) return '/mermaid';
      if (diagrams?.languages.includes(language)) return diagramFrameUrl(language, diagrams.revision, serverId);
      return undefined;
    };
  }, [externalDiagramFrame, resources, diagrams, serverId]);

  const lastPublishedHeadings = useRef<{
    readonly onHeadings: (headings: readonly HeadingEntry[]) => void;
    readonly headings: readonly HeadingEntry[];
  } | null>(null);
  useLayoutEffect(() => {
    if (!onHeadings) {
      lastPublishedHeadings.current = null;
      return;
    }
    const prev = lastPublishedHeadings.current;
    if (prev && prev.onHeadings === onHeadings && sameHeadings(prev.headings, doc.headings)) return;
    lastPublishedHeadings.current = { onHeadings, headings: doc.headings };
    onHeadings(doc.headings);
  }, [onHeadings, doc.headings]);

  useLayoutEffect(() => () => {
    const prev = lastPublishedHeadings.current;
    lastPublishedHeadings.current = null;
    if (prev && prev.headings.length > 0) prev.onHeadings([]);
  }, []);

  const footnoteIdPrefix = useId();
  const contextValue = useMemo<ProseRenderContextValue>(
    () => ({
      onOpenFile,
      conversationFiles,
      projectPath,
      diagramFrame,
      resourceComponents,
      mathModules,
      chapters,
      frozen,
      streaming: Boolean(streaming),
      footnoteIdPrefix,
      InlineRuns,
      BlockList: ProseBlockList,
      MarkdownPreview: ProseMarkdownPreview,
    }),
    [onOpenFile, conversationFiles, projectPath, diagramFrame, resourceComponents, mathModules, chapters, frozen, streaming, footnoteIdPrefix],
  );

  const content = (
    <ProseRenderContext.Provider value={contextValue}>
      <ProseBlockList blocks={doc.blocks} />
    </ProseRenderContext.Provider>
  );

  if (bare) return content;

  return (
    <div className={cn('md', muted && 'md-muted', thought && 'md-thought', className)}>
      {content}
    </div>
  );
});
