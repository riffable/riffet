import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import { WEB_STORAGE_BUDGET, type ImageOcrResult } from '@contracts';
import { IconDownload, IconImage, IconTextSelect, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Tip } from '@/components/ui/tooltip';
import { imageDisplayUrl, imageOriginalUrl, ocrCapabilities } from '@/lib/api';
import { canReadOcrBlob, parseOcrTarget, recognizeImage } from './imageOcr';
import { getImageOcrSelection } from './ImageOcrLayer';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded, writeLocalCache } from '@/lib/cache-registry';
import { cn } from '@/lib/utils';
import { startViewerMotion } from './imageViewerMotion';
import { isTextField } from '@/lib/tap-focus';
import { SaveImageButton } from './marks';
import type { Size } from './imageFit';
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
// Rebuildable localStorage cache: a quarter of the list-copy budget, inside the origin quota.
const STORED_BYTES = WEB_STORAGE_BUDGET.listBytes / 4;
let stored: Map<string, [number, number]> | undefined;
let storeTimer: ReturnType<typeof setTimeout> | undefined;
const persistable = (src: string) => src.length <= 1024 && !src.startsWith('data:') && !src.startsWith('blob:');

function serializeStoredSizes(availableChars: number): string {
  let entries = [...stored!.entries()];
  const encode = (list: typeof entries) => JSON.stringify(list.map(([key, [w, h]]) => [key, w, h]));
  let text = encode(entries);
  // Halve away the oldest entries until the payload fits (mirrors list-cache), instead of reserializing per entry.
  while (text.length > availableChars && entries.length > 1) {
    entries = entries.slice(Math.ceil(entries.length / 2));
    text = encode(entries);
  }
  return text;
}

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
    writeLocalCache(STORAGE_KEY, STORED_BYTES, serializeStoredSizes);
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
      return <span className="inline-flex max-w-full items-center gap-1.5 rounded-small bg-subtle px-2 py-1 text-xs text-fg-3">{notice}</span>;
    }
    return (
      <span
        className={cn('flex max-w-full items-center justify-center gap-1.5 overflow-hidden rounded-container bg-subtle px-2 text-xs text-fg-3 ring-[0.5px] ring-inset ring-line', className)}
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
      <ImageViewer src={src} name={name} originalSize={size}>
        <button type="button" aria-label={t`预览图片`} className="relative block w-fit max-w-full cursor-zoom-in">
          {placeholder && <span aria-hidden data-image-placeholder className={cn('absolute inset-0 rounded-container bg-muted transition-opacity duration-[var(--duration-base)]', !pending && 'opacity-0')} />}
          <img
            data-image-thumb
            data-pending={pending || undefined}
            className={cn(
              'relative h-auto max-w-full rounded-container object-contain ring-[0.5px] ring-line',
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

function ViewerBody({ src, name, originalSize, thumb, closer, onClose }: {
  src: string;
  name: string;
  originalSize?: PixelSize | undefined;
  thumb: () => Element | null | undefined;
  closer: RefObject<Closer | null>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const backdrop = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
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
  const known = loadedImageSize(src) ?? originalSize;
  const width = known?.width;
  const height = known?.height;
  const initialSize = useMemo(() => width && height ? { w: width, h: height } : undefined, [width, height]);

  const layoutSize = useRef<Size>(null);
  const layoutChanged = useRef<() => void>(null);
  const knownSize = useRef(initialSize);
  // Attachment metadata may arrive while an uncached original is still downloading.
  useLayoutEffect(() => {
    knownSize.current = initialSize;
    layoutChanged.current?.();
  }, [initialSize]);
  const onImageLayout = useCallback((size: Size) => {
    layoutSize.current = size;
    layoutChanged.current?.();
  }, []);

  // ViewerBody is keyed by the original URL. This effect owns one opening, including its exit.
  useLayoutEffect(() => {
    const surface = stage.current!;
    const motion = startViewerMotion({
      backdrop: backdrop.current!, bar: bar.current!, stage: surface,
      real: surface.querySelector('img')!, frame: surface.querySelector('[data-zoom-pan-frame]')!,
      thumb: () => thumbOf.current(), originalSize: () => knownSize.current, layoutSize: () => layoutSize.current,
      onLanded: () => setLanded(true), onFailure: () => setFailed(true),
    });
    layoutChanged.current = motion.update;
    closer.current = (done) => {
      recognizing.current?.abort();
      getImageOcrSelection(surface)?.removeAllRanges();
      leaving.current = true;
      motion.close(done);
    };
    return () => {
      layoutChanged.current = null;
      closer.current = null;
      motion.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {/* Opaque: a translucent stage lets the page's text show through around the picture. */}
      <div ref={backdrop} className="pointer-events-none absolute inset-0 -z-10 bg-black opacity-0" />
      <div
        ref={bar}
        className="flex h-14 shrink-0 items-center gap-2 pl-4 pr-2 opacity-0 pt-[env(safe-area-inset-top,0px)]"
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
        {available && !failed && (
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
            className="size-11 rounded-control px-0 text-white/75 hover:bg-white/10 hover:text-white" />
        )}
        <a href={src} download={name} aria-label={t`下载图片`} className="grid size-11 place-items-center rounded-control text-white/75 transition-colors hover:bg-white/10 hover:text-white">
          <IconDownload className="size-4.5" />
        </a>
        <DialogClose aria-label={t`关闭`} className="grid size-11 place-items-center rounded-control text-white/75 transition-colors hover:bg-white/10 hover:text-white">
          <IconX className="size-5" />
        </DialogClose>
      </div>
      <div
        ref={stage}
        className="flex min-h-0 flex-1 flex-col opacity-0"
        onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      >
        {failed ? (
          <span role="status" className="pointer-events-none m-auto text-sm text-white/75"><Trans>图片无法加载 · {name}</Trans></span>
        ) : (
          <ZoomPanImage
            src={src}
            alt={name}
            tone="overlay"
            ocr={result && { result, active: active && landed }}
            initialSize={initialSize}
            onImageLayout={onImageLayout}
            onImageLoad={(size) => rememberImageSize(src, size.w, size.h)}
            className="min-h-0 flex-1 pb-[env(safe-area-inset-bottom,0px)]"
            onBackgroundClick={onClose}
          />
        )}
      </div>
    </>
  );
}

/**
 * In-app lightbox. Images must never open as a top-level tab: browsers refuse to navigate to
 * `data:` URLs, which leaves the user on a blank page.
 */
export function ImageViewer({ src, name, originalSize, open: controlledOpen, onOpenChange, thumb, children }: {
  src: string;
  name: string;
  /** Dimensions supplied with the original asset, independent of any inline thumbnail. */
  originalSize?: PixelSize | undefined;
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
  const dialog = useRef<HTMLDivElement>(null);
  const originalSrc = imageOriginalUrl(src);
  // Button, Esc, background and bar all close the current opening.
  const requestClose = () => {
    if (!open) return;
    if (closer.current) closer.current(() => setOpen(false));
    else setOpen(false);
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
        onClick={(event) => { if (event.target === event.currentTarget) requestClose(); }}
        onPointerDownCapture={() => { pointer.current = true; }}
        onKeyDownCapture={() => { pointer.current = false; }}
        onCloseAutoFocus={(event) => { if (pointer.current && !fromField.current) event.preventDefault(); pointer.current = false; }}
      >
        <ViewerBody
          key={originalSrc}
          src={originalSrc}
          originalSize={originalSize}
          name={name}
          thumb={() => thumb?.() ?? (trigger.current?.matches('img') ? trigger.current : (trigger.current?.querySelector('img[data-image-thumb]') ?? trigger.current?.querySelector('img')))}
          closer={closer}
          onClose={requestClose}
        />
      </DialogContent>
    </Dialog>
  );
}
