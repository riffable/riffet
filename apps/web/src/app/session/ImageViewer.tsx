import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ImageOcrResult } from '@contracts';
import { IconDownload, IconImage, IconTextSelect, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Tip } from '@/components/ui/tooltip';
import { imageDisplayUrl, imageOriginalUrl, ocrCapabilities } from '@/lib/api';
import { canReadOcrBlob, parseOcrTarget, recognizeImage } from './imageOcr';
import { getImageOcrSelection } from './ImageOcrLayer';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { cn } from '@/lib/utils';
import { cssDurationMs, exit } from '@/lib/motion';
import { isTextField } from '@/lib/tap-focus';
import { SaveImageButton } from './marks';
import { fitScale, IMAGE_GUTTER, type Size } from './imageFit';
import { ASSEMBLY_MS, useLingering } from './sessionLayout';
import { ZoomPanImage } from './ZoomPanImage';
import { PrintImage, PrintRenderingContext } from './printRendering';

/**
 * Natural pixel sizes of images that have loaded, by URL, so a row the transcript window mounts
 * again reserves the settled box at once instead of growing out of the placeholder a second time.
 * Weighed by the URL: an inline `data:` image is its own key.
 */
const naturalSizes = boundedCache<string, PixelSize>({ limit: 500, maxWeight: 4_000_000, weigh: (key) => key.length });
registerBounded('image-natural-sizes', naturalSizes, 500, 4_000_000);

export interface PixelSize { width: number; height: number }

/**
 * Sizes of images served by URL also outlive a reload, so a refreshed page lays its images out in
 * their own boxes instead of growing every one out of a placeholder. Inline `data:` and `blob:`
 * images are too heavy or too short-lived to keep.
 */
const STORAGE_KEY = 'riffet.imageSizes';
const STORED_LIMIT = 500;
let stored: Map<string, [number, number]> | undefined;
let storeTimer: ReturnType<typeof setTimeout> | undefined;
const persistable = (src: string) => src.length <= 1024 && !src.startsWith('data:') && !src.startsWith('blob:');

function storedSizes(): Map<string, [number, number]> {
  if (stored) return stored;
  stored = new Map();
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !(item[1] > 0) || !(item[2] > 0)) continue;
        stored.set(item[0], [item[1], item[2]]);
        naturalSizes.set(item[0], { width: item[1], height: item[2] });
      }
    }
  } catch { /* Storage may be unavailable. */ }
  return stored;
}

/** The natural size an image at `src` loaded with before, in this page or an earlier one, if it has. */
export const loadedImageSize = (src: string): PixelSize | undefined => {
  storedSizes();
  return naturalSizes.get(src);
};

export function rememberImageSize(src: string, width: number, height: number): void {
  if (!(width > 0 && height > 0)) return;
  naturalSizes.set(src, { width, height });
  if (!persistable(src)) return;
  const sizes = storedSizes();
  const previous = sizes.get(src);
  if (previous?.[0] === width && previous[1] === height) return;
  sizes.delete(src);
  sizes.set(src, [width, height]);
  while (sizes.size > STORED_LIMIT) sizes.delete(sizes.keys().next().value!);
  // A page of images loads in a burst; one write covers it.
  clearTimeout(storeTimer);
  storeTimer = setTimeout(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...sizes].map(([key, [w, h]]) => [key, w, h]))); }
    catch { /* Over quota or unavailable: the in-memory sizes still serve this page. */ }
  }, 500);
}

/**
 * Boxes held by an image whose size is unknown until it loads. Only callers that expect a picture
 * (tool output, attached images) ask for the large one; a badge or an icon growing out of it would
 * jump further than having no placeholder at all.
 */
const PLACEHOLDERS = { large: { width: 320, height: 180 }, small: { width: 96, height: 24 } };

/**
 * The width an image is shown at: its own pixels, narrowed so its height fits `maxHeight`. Written
 * as a width (the height follows from the ratio) so the column narrowing it with `max-width` keeps
 * the ratio rather than letterboxing.
 */
export const fitWidth = (size: PixelSize, maxHeight: number) => Math.min(size.width, (maxHeight * size.width) / size.height);

/**
 * The content width the frame is laid out in. An inline parent (a linked image) has no width of its
 * own, nor does one inside a skipped `content-visibility` subtree, so the nearest block-level
 * ancestor that has been laid out answers.
 */
function columnWidth(frame: HTMLElement): number | undefined {
  for (let node = frame.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'contents' || style.display.startsWith('inline') || node.clientWidth === 0) continue;
    return node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  }
  return undefined;
}

/**
 * The height `image` settles at once it shows `natural` with an auto height, so an explicit height
 * eased into can be dropped without a last snap. The `width`/`height` attributes give the ratio of
 * the content box, while the style width and `max-height` measure the `box-sizing` box.
 */
function settledHeight(image: HTMLImageElement, frame: HTMLElement, natural: PixelSize, maxHeight: number): number {
  const style = getComputedStyle(image);
  const edgeX = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const edgeY = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const borderBox = style.boxSizing === 'border-box';
  const column = columnWidth(frame) ?? Infinity;
  const width = Math.min(borderBox ? column : column - edgeX, fitWidth(natural, maxHeight));
  const content = ((borderBox ? width - edgeX : width) * natural.height) / natural.width;
  return Math.min(borderBox ? content + edgeY : content, maxHeight);
}

interface ZoomableImageProps {
  src: string;
  name: string;
  label?: string;
  path?: string;
  className?: string;
  size?: PixelSize;
  maxHeight?: number;
  /** The placeholder an image of unknown size holds; `large` where a screenshot or photo is expected. */
  placeholder?: keyof typeof PLACEHOLDERS;
}

/**
 * A thumbnail that opens the lightbox; a file that is gone or not an image leaves a labelled placeholder.
 *
 * With `size` (or a size seen for the same URL before) the box is reserved before the bytes arrive.
 * Without one the image holds a placeholder and fades in when it loads. Loaded as the page assembles,
 * it takes its box at once; later it opens downwards to its own height at its final width, cropped
 * while it opens rather than scaled, so it never zooms out of the placeholder's corner. Reduced
 * motion keeps only the fade. A remembered size the image turns out not to have (a file rewritten
 * in place) eases to the new one the same way.
 */
export function ZoomableImage(props: ZoomableImageProps) {
  const printing = useContext(PrintRenderingContext);
  const src = imageOriginalUrl(props.src);
  if (printing) return <PrintImage key={src} src={src} name={props.name} />;
  // Keyed so whether the image started behind a placeholder, and how far it has loaded, belong to one URL.
  return <ZoomableImageFrame key={src} {...props} src={src} />;
}

function ZoomableImageFrame({ src, name, label, path, className, size, maxHeight = 320, placeholder: reserve = 'small' }: ZoomableImageProps) {
  const { t } = useLingui();
  const displaySrc = imageDisplayUrl(src);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // While easing to the settled box: the explicit height being transitioned to.
  const [settling, setSettling] = useState<number>();
  const frame = useRef<HTMLSpanElement>(null);
  const assembled = useLingering(true, ASSEMBLY_MS);
  useEffect(() => {
    if (settling === undefined) return;
    // `transitionend` never fires when reduced motion drops the height transition.
    const timer = window.setTimeout(() => setSettling(undefined), 320);
    return () => window.clearTimeout(timer);
  }, [settling]);
  const known = size ?? loadedImageSize(displaySrc);
  // Only an image that was not ready on mount had a placeholder to fade out of.
  const [placeholder] = useState(!known);
  const pending = !known && !loaded;
  const box = PLACEHOLDERS[reserve];
  if (failed) {
    const notice = <><IconImage className="size-3.5 shrink-0" /><span className="min-w-0 truncate"><Trans>图片无法加载{label ? ` · ${label}` : ''}</Trans></span></>;
    // The small placeholder is already a line this tall; a larger reserved box keeps its size and
    // shows the failure inside, so the transcript does not shrink by the height the image held.
    if (!known && reserve === 'small') {
      return <span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-subtle px-2 py-1 text-xs text-fg-3">{notice}</span>;
    }
    return (
      <span
        className={cn('flex max-w-full items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-line bg-subtle px-2 text-xs text-fg-3', className)}
        style={known
          ? { width: fitWidth(known, maxHeight), aspectRatio: `${known.width} / ${known.height}`, maxHeight }
          : { width: box.width, height: Math.min(box.height, maxHeight) }}
      >
        {notice}
      </span>
    );
  }
  const style: CSSProperties | undefined = pending
    ? { width: box.width, height: Math.min(box.height, maxHeight) }
    : known ? { width: fitWidth(known, maxHeight), ...(settling !== undefined ? { height: settling } : {}) } : undefined;
  return (
    <span ref={frame} className="group/image relative block w-fit max-w-full">
      <ImageViewer src={src} name={name}>
        <button type="button" aria-label={t`预览图片`} className="relative block w-fit max-w-full cursor-zoom-in">
          {placeholder && <span aria-hidden data-image-placeholder className={cn('absolute inset-0 rounded-lg bg-muted transition-opacity duration-[var(--duration-base)]', !pending && 'opacity-0')} />}
          <img
            data-image-thumb
            data-pending={pending || undefined}
            className={cn(
              'relative h-auto max-w-full rounded-lg border border-line object-contain',
              (placeholder || settling !== undefined) && 'transition-[height,opacity] duration-[var(--duration-base)] ease-out-soft',
              settling !== undefined && 'object-cover object-top',
              pending && 'opacity-0',
              className,
            )}
            style={{ maxHeight, ...style }}
            {...(known ? { width: known.width, height: known.height } : {})}
            src={displaySrc}
            alt={name}
            loading="lazy"
            decoding="async"
            onLoad={(event) => {
              const image = event.currentTarget;
              const natural = { width: image.naturalWidth, height: image.naturalHeight };
              setLoaded(true);
              if (natural.width <= 0 || natural.height <= 0 || !frame.current) return;
              rememberImageSize(displaySrc, natural.width, natural.height);
              const target = settledHeight(image, frame.current, natural, maxHeight);
              // The placeholder already holds an explicit height to ease from; while the page
              // assembles there is nothing to ease from, the image is part of what appears.
              if (!known) { if (assembled) setSettling(target); return; }
              // A declared size is trusted; a remembered one is only what this URL showed last time.
              if (size || (known.width === natural.width && known.height === natural.height)) return;
              // Pin the box the stale size gave before the new ratio paints, then ease from it.
              flushSync(() => setSettling(settledHeight(image, frame.current!, known, maxHeight)));
              void image.offsetHeight;
              setSettling(target);
            }}
            onTransitionEnd={(event) => { if (event.propertyName === 'height') setSettling(undefined); }}
            onError={() => setFailed(true)}
          />
        </button>
      </ImageViewer>
      <SaveImageButton src={src} name={name} {...(path ? { path } : {})} />
    </span>
  );
}

/** A close is played by the open viewer: it calls `done` once the viewer has left the screen. */
type Closer = (done: () => void) => void;

const FALLBACK_ENTER_EASING = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
const FALLBACK_STANDARD_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

/** The shared duration and easing tokens, read where WAAPI cannot resolve `var()` itself. */
function motionTokens() {
  const style = getComputedStyle(document.documentElement);
  return {
    enterDuration: cssDurationMs(style.getPropertyValue('--duration-slow'), 300),
    enterEasing: style.getPropertyValue('--ease-out-soft').trim() || FALLBACK_ENTER_EASING,
    exitDuration: cssDurationMs(style.getPropertyValue('--duration-base'), 200),
    exitFadeDuration: cssDurationMs(style.getPropertyValue('--duration-exit-base'), 140),
    standardEasing: style.getPropertyValue('--ease-standard').trim() || FALLBACK_STANDARD_EASING,
  };
}

/** The on-screen rect of `element` when it is laid out and at least partly in the viewport. */
function visibleRect(element: Element | null | undefined): DOMRect | undefined {
  if (!element?.isConnected) return undefined;
  const rect = element.getBoundingClientRect();
  const inside = rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
  return rect.width > 0 && rect.height > 0 && inside ? rect : undefined;
}

/**
 * Thumbnail rect suitable for a shared-element flight: skips when the thumbnail is zoomed past its
 * scrollable panel frame (`ZoomPanImage`), so opening never flies from an oversized off-panel box.
 */
function thumbRect(element: Element | null | undefined): DOMRect | undefined {
  const rect = visibleRect(element);
  if (!rect || !element) return undefined;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.overflow === 'visible' && style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    if (rect.width > clip.width + 2 || rect.height > clip.height + 2) return undefined;
    if (rect.right <= clip.left || rect.left >= clip.right || rect.bottom <= clip.top || rect.top >= clip.bottom) return undefined;
    break;
  }
  return rect;
}

function sameAspectRatio(a: DOMRect, b: DOMRect): boolean {
  return Math.abs(a.width / a.height - b.width / b.height) <= 0.02;
}

/** `transform` that maps a box laid out at `to` onto `from` (top-left origin, centered fit for cropped tiles). */
function flipTransform(from: DOMRect, to: DOMRect): string {
  const scale = Math.min(from.width / to.width, from.height / to.height);
  const dx = from.left + (from.width - to.width * scale) / 2 - to.left;
  const dy = from.top + (from.height - to.height * scale) / 2 - to.top;
  return `translate(${dx}px, ${dy}px) scale(${scale})`;
}

/**
 * The lightbox's content. Opening grows the image from the thumbnail to its fitted place while the
 * backdrop and bar fade in; closing runs it backwards. The flying image is a copy laid over the
 * viewer (the viewer's frame scrolls and would clip it, and the zoom/pan layout stays untouched),
 * while the real one stays hidden until the copy lands. Without a thumbnail on screen, or with
 * reduced motion, a centered scale-fade plays instead.
 */
function ViewerBody({ src, name, thumb, closer, onClose }: {
  src: string;
  name: string;
  thumb: () => Element | null | undefined;
  closer: RefObject<Closer | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const backdrop = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  // Stops whatever flight is running and puts the real image back.
  const settle = useRef<(() => void) | null>(null);
  const [landed, setLanded] = useState(false);
  const [available, setAvailable] = useState(false);
  const [result, setResult] = useState<ImageOcrResult>();
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const recognizing = useRef<AbortController | null>(null);
  const leaving = useRef(false);
  const barHadSelection = useRef(false);

  useEffect(() => {
    setAvailable(false);
    const target = parseOcrTarget(src);
    if (!target || /\.svgz?$/i.test(name)) return;
    const controller = new AbortController();
    void Promise.all([ocrCapabilities(target.serverId), canReadOcrBlob(src, controller.signal)])
      .then(([capabilities, readable]) => {
        if (!controller.signal.aborted) setAvailable(capabilities.available && readable);
      }).catch(() => {});
    return () => controller.abort();
  }, [name, src]);

  useLayoutEffect(() => () => recognizing.current?.abort(), []);
  const toggleOcr = async () => {
    if (leaving.current || recognizing.current) return;
    if (result) {
      setActive((shown) => !shown);
      return;
    }
    const controller = new AbortController();
    recognizing.current = controller;
    setStatus('loading');
    try {
      const answer = await recognizeImage(src, controller.signal);
      if (controller.signal.aborted) return;
      setResult(answer);
      setActive(answer.lines.length > 0);
      setStatus('idle');
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    } finally {
      if (recognizing.current === controller) recognizing.current = null;
    }
  };
  const thumbOf = useRef(thumb);
  thumbOf.current = thumb;
  const known = loadedImageSize(src);
  const initialSize: Size | undefined = known ? { w: known.width, h: known.height } : undefined;

  const fades = (from: number, to: number, { zoomStage = false }: { zoomStage?: boolean } = {}, done?: () => void) => {
    const tokens = motionTokens();
    const entering = from < to;
    const duration = entering ? tokens.enterDuration : tokens.exitFadeDuration;
    const fadeEasing = entering ? 'cubic-bezier(0.25, 0.1, 0.25, 1)' : tokens.standardEasing;
    const stops = [backdrop, bar, stage].map((target, index) => {
      const element = target.current;
      if (!element) return () => {};
      const keyframes = zoomStage && target === stage
        ? (entering
            ? [{ opacity: from, transform: 'scale(0.96)' }, { opacity: to, transform: 'none' }]
            : [{ opacity: from, transform: 'none' }, { opacity: to, transform: 'scale(0.96)' }])
        : [{ opacity: from }, { opacity: to }];
      const stop: () => void = exit(element, keyframes, { duration, easing: fadeEasing }, () => {
        if (to === 1) stop();
        if (index === 0) done?.();
      });
      return stop;
    });
    return () => stops.forEach((stop) => stop());
  };

  /** Flies a copy of the image between two rects; `laid` is where the copy is laid out. */
  const fly = (root: HTMLElement, source: DOMRect, laid: DOMRect, forward: boolean, thumbEl: Element | null | undefined, done: () => void) => {
    const tokens = motionTokens();
    const duration = forward ? tokens.enterDuration : tokens.exitDuration;
    const easing = forward ? tokens.enterEasing : tokens.standardEasing;
    const bounds = root.getBoundingClientRect();
    const copy = document.createElement('img');
    copy.src = thumbEl instanceof HTMLImageElement && thumbEl.complete && thumbEl.naturalWidth > 0 ? (thumbEl.currentSrc || src) : src;
    copy.alt = '';
    copy.setAttribute('aria-hidden', 'true');
    copy.draggable = false;
    copy.decoding = 'sync';
    copy.className = 'pointer-events-none absolute z-10 max-w-none rounded-md';
    Object.assign(copy.style, { left: `${laid.left - bounds.left}px`, top: `${laid.top - bounds.top}px`, width: `${laid.width}px`, height: `${laid.height}px`, transformOrigin: '0 0' });
    root.appendChild(copy);
    const shifted = flipTransform(source, laid);
    const keyframes = forward ? [{ transform: shifted }, { transform: 'none' }] : [{ transform: 'none' }, { transform: shifted }];
    const stop = exit(copy, keyframes, { duration, easing }, done);
    return () => { stop(); copy.remove(); };
  };

  useLayoutEffect(() => {
    const root = backdrop.current?.parentElement;
    const real = stage.current?.querySelector('img');
    if (!root || !real) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const thumbEl = thumbOf.current();
    const source = thumbRect(thumbEl);
    let alive = true;
    let stopFades: (() => void) | undefined;
    let stopFly: (() => void) | undefined;
    let waiting: (() => void) | undefined;
    let hiddenThumb: HTMLElement | undefined;
    const restoreThumb = () => { if (hiddenThumb) { hiddenThumb.style.visibility = ''; hiddenThumb = undefined; } };
    const land = () => { stopFly?.(); stopFly = undefined; waiting?.(); waiting = undefined; restoreThumb(); real.style.visibility = ''; if (alive && !leaving.current) setLanded(true); };
    settle.current = () => { stopFades?.(); stopFades = undefined; land(); };

    if (!source || reduced) {
      stopFades = fades(0, 1, { zoomStage: !reduced }, () => { if (alive && !leaving.current) setLanded(true); });
      return () => { alive = false; settle.current?.(); settle.current = null; };
    }

    const thumbSrc = thumbEl?.getAttribute('src');
    const natural: Size | undefined = initialSize ?? (
      thumbEl instanceof HTMLImageElement && thumbEl.complete && thumbEl.naturalWidth > 0
        ? { w: thumbEl.naturalWidth, h: thumbEl.naturalHeight }
        : undefined);
    const cappedThumb = !initialSize && thumbSrc && imageOriginalUrl(thumbSrc) !== thumbSrc;

    const isRealReady = () => real.complete && real.naturalWidth > 0 && real.dataset.zoomPanReady === 'true';

    const measureLaidBox = (): DOMRect | undefined => {
      if (isRealReady()) return visibleRect(real);
      if (!natural) return undefined;
      const frameEl = stage.current?.querySelector<HTMLElement>('[data-zoom-pan-frame]');
      if (!frameEl) return undefined;
      const box = { w: Math.max(0, Math.floor(frameEl.offsetWidth - 1)), h: Math.max(0, Math.floor(frameEl.offsetHeight - 1)) };
      if (box.w <= 0 || box.h <= 0) return undefined;
      const scale = fitScale(natural, box);
      // A thumbnail can predict a fit that scales down. At 100%, the original may fill more of the viewer.
      if (cappedThumb && scale === 1) return undefined;
      const width = natural.w * scale;
      const height = natural.h * scale;
      const innerW = Math.max(box.w, Math.floor(width + IMAGE_GUTTER * 2));
      const innerH = Math.max(box.h, Math.floor(height + IMAGE_GUTTER * 2));
      const frameRect = frameEl.getBoundingClientRect();
      return new DOMRect(frameRect.left + (innerW - width) / 2, frameRect.top + (innerH - height) / 2, width, height);
    };

    const startFlight = (laid: DOMRect) => {
      let flightDone = false;
      let realReady = isRealReady();
      const tryLand = () => { if (alive && flightDone && realReady) land(); };
      if (thumbEl instanceof HTMLElement && sameAspectRatio(source, laid)) {
        hiddenThumb = thumbEl;
        hiddenThumb.style.visibility = 'hidden';
      }
      stopFades = fades(0, 1);
      stopFly = fly(root, source, laid, true, thumbEl, () => { flightDone = true; tryLand(); });
      if (!realReady) {
        let attempts = 0;
        const waitReal = () => {
          if (!alive) return;
          if (isRealReady()) {
            realReady = true;
            tryLand();
            return;
          }
          if (++attempts > 600 || (real.complete && real.naturalWidth === 0)) { land(); return; }
          frame = requestAnimationFrame(waitReal);
        };
        let frame = requestAnimationFrame(waitReal);
        waiting = () => cancelAnimationFrame(frame);
      }
    };

    real.style.visibility = 'hidden';
    const immediateLaid = measureLaidBox();
    if (immediateLaid) {
      startFlight(immediateLaid);
    } else {
      // Wait for laid box before fading backdrop, so the screen never turns black before the image starts flying.
      let attempts = 0;
      const measure = () => {
        if (!alive) return;
        const laid = measureLaidBox();
        if (laid) { startFlight(laid); return; }
        if (++attempts > 600 || (real.complete && real.naturalWidth === 0)) {
          stopFades = fades(0, 1, { zoomStage: true });
          land();
          return;
        }
        frame = requestAnimationFrame(measure);
      };
      let frame = requestAnimationFrame(measure);
      waiting = () => cancelAnimationFrame(frame);
    }
    return () => { alive = false; settle.current?.(); settle.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let hiddenThumb: HTMLElement | undefined;
    const restoreThumb = () => { if (hiddenThumb) { hiddenThumb.style.visibility = ''; hiddenThumb = undefined; } };
    closer.current = (done) => {
      leaving.current = true;
      recognizing.current?.abort();
      if (stage.current) getImageOcrSelection(stage.current)?.removeAllRanges();
      setLanded(false);
      const root = backdrop.current?.parentElement;
      const real = stage.current?.querySelector('img');
      settle.current?.();
      settle.current = null;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const thumbEl = thumbOf.current();
      const target = thumbRect(thumbEl);
      const current = real && real.dataset.zoomPanReady === 'true' ? visibleRect(real) : undefined;
      if (!root || !target || !current || reduced) {
        fades(1, 0, { zoomStage: !reduced }, done);
        return;
      }
      real!.style.visibility = 'hidden';
      if (thumbEl instanceof HTMLElement && sameAspectRatio(target, current)) {
        hiddenThumb = thumbEl;
        hiddenThumb.style.visibility = 'hidden';
      }
      fly(root, target, current, false, thumbEl, () => { restoreThumb(); done(); });
      // Fade the backdrop, bar and stage out ahead of the flight so the dark scrim never lingers after the image lands.
      fades(1, 0);
    };
    return () => { closer.current = null; restoreThumb(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closer]);

  return (
    <>
      {/* Opaque: a translucent stage lets the page's text show through around the picture. */}
      <div ref={backdrop} className="pointer-events-none absolute inset-0 -z-10 bg-black" />
      <div
        ref={bar}
        className="flex h-14 shrink-0 items-center gap-2 pl-4 pr-2 pt-[env(safe-area-inset-top,0px)]"
        onPointerDownCapture={(event) => {
          barHadSelection.current = !(event.target instanceof Element && event.target.closest('a, button'))
            && Boolean(stage.current && getImageOcrSelection(stage.current));
        }}
        onClick={(event) => {
          if (event.target instanceof Element && !event.target.closest('a, button')) {
            const selection = stage.current && getImageOcrSelection(stage.current);
            if (barHadSelection.current || selection) {
              barHadSelection.current = false;
              selection?.removeAllRanges();
              return;
            }
            onClose();
          }
        }}
      >
        <DialogTitle className="sr-only">{name}</DialogTitle>
        <span role="status" className="min-w-0 flex-1 truncate text-sm text-white/75">
          {status === 'error' ? t`文字识别失败，请重试` : result?.lines.length === 0 ? t`未识别到文字` : null}
        </span>
        {available && (
          <Tip label={t`识别文字`}>
            <Button variant="ghost" size="icon" aria-label={t`识别文字`} aria-pressed={active}
              busy={status === 'loading'} disabled={result?.lines.length === 0}
              className="size-11 text-white/75 hover:bg-white/10 hover:text-white aria-pressed:bg-white/20 aria-pressed:text-white"
              onClick={() => void toggleOcr()}>
              <IconTextSelect className="size-4.5" />
            </Button>
          </Tip>
        )}
        {result && result.lines.length > 0 && (
          <CopyButton label={t`复制文字`} text={result.lines.map((line) => line.text).join('\n')}
            className="size-11 rounded-lg px-0 text-white/75 hover:bg-white/10 hover:text-white" />
        )}
        <a href={src} download={name} aria-label={t`下载图片`} className="grid size-11 place-items-center rounded-lg text-white/75 transition-colors hover:bg-white/10 hover:text-white">
          <IconDownload className="size-4.5" />
        </a>
        <DialogClose aria-label={t`关闭`} className="grid size-11 place-items-center rounded-lg text-white/75 transition-colors hover:bg-white/10 hover:text-white">
          <IconX className="size-5" />
        </DialogClose>
      </div>
      <div ref={stage} className="flex min-h-0 flex-1 flex-col">
        <ZoomPanImage
          src={src}
          alt={name}
          tone="overlay"
          ocr={result && { result, active: active && landed }}
          initialSize={initialSize}
          onImageLoad={(size) => rememberImageSize(src, size.w, size.h)}
          className="min-h-0 flex-1 pb-[env(safe-area-inset-bottom,0px)]"
          onBackgroundClick={onClose}
        />
      </div>
    </>
  );
}

/**
 * In-app lightbox. Images must never open as a top-level tab: browsers refuse to navigate to
 * `data:` URLs, which leaves the user on a blank page.
 */
export function ImageViewer({ src, name, open: controlledOpen, onOpenChange, thumb, children }: {
  src: string;
  name: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Element to animate from/to when opened without a `DialogTrigger` child. */
  thumb?: () => Element | null | undefined;
  children?: ReactNode;
}) {
  // A pointer close must not leave a focus ring on the thumbnail; a keyboard close should. Neither
  // applies when the preview was opened while typing: the dialog hands the caret back to that field.
  const pointer = useRef(false);
  const fromField = useRef(false);
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const trigger = useRef<HTMLButtonElement>(null);
  const closer = useRef<Closer | null>(null);
  const closing = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const originalSrc = imageOriginalUrl(src);
  useEffect(() => {
    if (!open) closing.current = false;
  }, [open]);
  // Every way out (button, Esc, backdrop, bar) asks here; the dialog closes when the exit has played.
  const requestClose = () => {
    if (!open || closing.current) return;
    closing.current = true;
    const play = closer.current;
    const finish = () => { closing.current = false; setOpen(false); };
    if (play) play(finish); else finish();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (next) setOpen(true); else requestClose(); }}>
      {children !== undefined && <DialogTrigger asChild ref={trigger}>{children}</DialogTrigger>}
      <DialogContent
        ref={dialog}
        hideClose
        onEscapeKeyDown={(event) => {
          const selection = dialog.current && getImageOcrSelection(dialog.current);
          if (!selection) return;
          event.preventDefault();
          selection.removeAllRanges();
        }}
        aria-describedby={undefined}
        overlayClassName="hidden"
        className="left-0 top-[var(--app-top,0px)] h-[var(--app-height,100dvh)] max-h-none w-full max-w-none translate-x-0 translate-y-0 rounded-none bg-transparent p-0 text-white shadow-none"
        // The viewer plays its own enter and exit, and its shell stays unstyled even when an underlay theme styles `.ui-dialog-content`.
        style={{ animation: 'none', backgroundColor: 'transparent', backdropFilter: 'none', WebkitBackdropFilter: 'none', boxShadow: 'none' }}
        onOpenAutoFocus={() => { fromField.current = isTextField(document.activeElement); }}
        onPointerDownCapture={() => { pointer.current = true; }}
        onKeyDownCapture={() => { pointer.current = false; }}
        onCloseAutoFocus={(event) => { if (pointer.current && !fromField.current) event.preventDefault(); pointer.current = false; }}
      >
        <ViewerBody
          key={originalSrc}
          src={originalSrc}
          name={name}
          thumb={() => thumb?.() ?? (trigger.current?.matches('img') ? trigger.current : (trigger.current?.querySelector('img[data-image-thumb]') ?? trigger.current?.querySelector('img')))}
          closer={closer}
          onClose={requestClose}
        />
      </DialogContent>
    </Dialog>
  );
}
