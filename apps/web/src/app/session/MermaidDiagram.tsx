import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { boundedCache } from '@/lib/bounded-cache';
import { useTheme } from '@/lib/theme';
import { newId } from '@/lib/utils';
import { fitWidth, ImageViewer, type PixelSize } from './ImageViewer';
import { useTranscriptResources } from './transcriptResources';
import { PrintImage, PrintRenderingContext } from './printRendering';
import { registerBounded } from '@/lib/cache-registry';

interface Request { key: string; id: string; url: string }
interface Result { key: string; blob?: Blob; size?: PixelSize }

// The cache owns encoded bytes. Each mounted image owns its URL, so eviction between React's
// render and commit cannot revoke a URL that a diagram or its viewer is about to display.
const imageCache = boundedCache<string, { blob: Blob; size?: PixelSize }>({
  limit: 32,
  maxWeight: 16_000_000,
  weigh: (key, entry) => key.length * 2 + entry.blob.size,
});
registerBounded('mermaid-images', imageCache, 32, 16_000_000);

function useImageUrl(blob: Blob | undefined) {
  const [url, setUrl] = useState<string>();
  useLayoutEffect(() => {
    if (!blob) { setUrl(undefined); return; }
    const current = URL.createObjectURL(blob);
    setUrl(current);
    return () => URL.revokeObjectURL(current);
  }, [blob]);
  return blob ? url : undefined;
}

/**
 * Graph sizes by source, which outlive the images: a graph whose image was evicted (or that a theme
 * change is re-rendering) holds its box while it renders again instead of showing the source.
 */
const graphSizes = boundedCache<string, PixelSize>({ limit: 500, maxWeight: 4_000_000, weigh: (key) => key.length });
registerBounded('mermaid-graph-sizes', graphSizes, 500, 4_000_000);

/** The pixel size the render page writes on the root `<svg>`, which is the image's own size. */
function svgSize(svg: string): PixelSize | undefined {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
  const width = Number.parseFloat(/\swidth="([\d.]+)"/.exec(root)?.[1] ?? '');
  const height = Number.parseFloat(/\sheight="([\d.]+)"/.exec(root)?.[1] ?? '');
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Caches a fresh render and returns what to show: an earlier one for the same key wins, since it may be on screen. */
function rememberImage(key: string, sizeKey: string, svg: string) {
  const previous = imageCache.get(key);
  if (previous) return previous;
  const size = svgSize(svg);
  const entry = { blob: new Blob([svg], { type: 'image/svg+xml' }), size };
  imageCache.set(key, entry);
  if (size) graphSizes.set(sizeKey, size);
  return entry;
}

/**
 * Bounds concurrent diagram iframes so a long conversation with many uncached fences does not
 * spin up a frame per block at once. Waiters are removed on grant, completion, source change,
 * or unmount, so the queue only holds currently mounted uncached diagrams.
 */
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
let drainingRenderQueue = false;
const renderWaiters: Array<() => void> = [];

function drainRenderQueue() {
  if (drainingRenderQueue) return;
  drainingRenderQueue = true;
  try {
    while (activeRenders < MAX_CONCURRENT_RENDERS && renderWaiters.length > 0) {
      renderWaiters.shift()?.();
    }
  } finally {
    drainingRenderQueue = false;
  }
}

function acquireRenderSlot(onGrant: (release: () => void) => void): () => void {
  let state: 'waiting' | 'active' | 'released' = 'waiting';
  const release = () => {
    if (state === 'released') return;
    const previous = state;
    state = 'released';
    if (previous === 'waiting') {
      const index = renderWaiters.indexOf(grant);
      if (index !== -1) renderWaiters.splice(index, 1);
      return;
    }
    activeRenders = Math.max(0, activeRenders - 1);
    drainRenderQueue();
  };
  const grant = () => {
    if (state !== 'waiting') return;
    state = 'active';
    activeRenders += 1;
    onGrant(release);
  };
  if (activeRenders < MAX_CONCURRENT_RENDERS) grant();
  else renderWaiters.push(grant);
  return release;
}

/** Render in an opaque frame, then keep only an inert SVG image and the existing image viewer. */
export default function MermaidDiagram({ code, fallback, language = 'mermaid' }: { code: string; fallback: ReactNode; language?: string }) {
  const { t } = useLingui();
  const printing = useContext(PrintRenderingContext);
  const { resolved, themeId, revision } = useTheme();
  const resources = useTranscriptResources();
  const page = resources ? resources.diagramPages[language] : language === 'mermaid' ? '/mermaid' : `/diagram?engine=${encodeURIComponent(language)}`;
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [request, setRequest] = useState<Request>();
  const [result, setResult] = useState<Result>();
  const key = useMemo(() => JSON.stringify([code, language, resolved, themeId, revision]), [code, language, resolved, themeId, revision]);
  const sizeKey = useMemo(() => JSON.stringify([code, language]), [code, language]);
  const cachedEntry = useMemo(() => imageCache.get(key), [key]);
  const cached = cachedEntry?.blob;
  // A new source may already be cached and never produce another result for this instance.
  if (result && result.key !== key) setResult(undefined);
  const needsRender = Boolean(page && !cached && result?.key !== key);

  useEffect(() => {
    if (!needsRender) return;
    let cancelled = false;
    let release: (() => void) | undefined;
    // Streaming answers may rewrite a fence on every frame. Never show an older graph for new text.
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      release = acquireRenderSlot((releaseSlot) => {
        const hit = imageCache.get(key);
        if (hit) {
          releaseSlot();
          setResult({ key, ...hit });
          return;
        }
        try {
          const styles = getComputedStyle(root.current ?? document.documentElement);
          const id = newId();
          const params = new URLSearchParams({ source: code, language, scheme: resolved, id, fontSize: '14' });
          for (const [name, token] of [['color', '--fg'], ['background', '--bg-subtle'], ['line', '--fg-3'], ['accent', '--accent']]) {
            params.set(name, styles.getPropertyValue(token).trim());
          }
          setRequest({ key, id, url: `${page}#${params}` });
        } catch {
          releaseSlot();
          setResult({ key });
        }
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      release?.();
      setRequest(current => current?.key === key ? undefined : current);
    };
  }, [needsRender, code, language, key, resolved, page]);

  useEffect(() => {
    if (!request) return;
    let settled = false;
    const failed = () => { settled = true; setResult({ key: request.key }); };
    const timer = window.setTimeout(failed, language === 'mermaid' ? 12_000 : 30_000);
    const receive = (event: MessageEvent) => {
      if (settled || event.source !== frame.current?.contentWindow) return;
      const value: unknown = event.data;
      if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'riffet-mermaid'
        || !('id' in value) || value.id !== request.id || !('status' in value)) return;
      window.clearTimeout(timer);
      if (value.status !== 'ready' || !('svg' in value) || typeof value.svg !== 'string' || value.svg.length > 10_000_000) { failed(); return; }
      settled = true;
      try {
        setResult({ key: request.key, ...rememberImage(request.key, sizeKey, value.svg) });
      } catch { failed(); }
    };
    window.addEventListener('message', receive);
    return () => {
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
    };
  }, [request, language, sizeKey]);

  const fresh = result?.key === key ? result : undefined;
  const image = useImageUrl(fresh ? fresh.blob : cached);
  const size = (fresh ? fresh.size : cachedEntry?.size) ?? (fresh ? undefined : graphSizes.get(sizeKey));
  return (
    <div ref={root} data-print-pending={printing && page && !fresh && !cached ? '' : undefined} className="relative share-diagram">
      {image ? (
        <div className="px-3.5 py-3">
          {printing ? <PrintImage key={image} src={image} name={`${language}.svg`} /> : <ImageViewer src={image} name={`${language}.svg`}>
            <button type="button" aria-label={t`预览图片`} className="block max-w-full cursor-zoom-in">
              <img
                src={image}
                alt={t`${language} 图表`}
                className="block h-auto max-h-[28rem] max-w-full object-contain"
                {...(size ? { width: size.width, height: size.height, style: { width: fitWidth(size, 448) } } : {})}
                onError={() => setResult({ key })}
              />
            </button>
          </ImageViewer>}
        </div>
      ) : size ? (
        <div className="px-3.5 py-3">
          <div aria-hidden className="max-w-full" style={{ width: fitWidth(size, 448), aspectRatio: `${size.width} / ${size.height}` }} />
        </div>
      ) : <>{printing && (fresh || !page) && <p className="share-print-missing">{t`图表无法渲染，已保留源码`}</p>}{fallback}</>}
      {!cached && request?.key === key && result?.key !== key && (
        <iframe
          key={request.id}
          ref={frame}
          title={language}
          aria-hidden="true"
          tabIndex={-1}
          src={request.url}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          onError={() => setResult({ key: request.key })}
          className="pointer-events-none absolute inset-x-0 top-0 h-px w-full border-0 opacity-0"
        />
      )}
    </div>
  );
}
