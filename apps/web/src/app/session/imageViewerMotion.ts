import { MOTION_DURATION, MOTION_EASING } from '@contracts';
import { exit } from '@/lib/motion';
import { fitScale, type Size } from './imageFit';

/** A clipped or cropped image cannot be reproduced by moving its whole border box. */
function flightRect(image: HTMLImageElement): DOMRect | undefined {
  if (!image.isConnected || !image.complete || !image.naturalWidth || getComputedStyle(image).objectFit === 'cover') return;
  const rect = image.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) return;
  // Allow the thumbnail's border and fractional CSS pixels around the actual picture.
  const aspect = image.naturalWidth / image.naturalHeight;
  if (Math.min(Math.abs(rect.width - rect.height * aspect), Math.abs(rect.height - rect.width / aspect)) > 2) return;
  for (let parent = image.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
    const bounds = parent.getBoundingClientRect();
    const left = bounds.left + parent.clientLeft;
    const top = bounds.top + parent.clientTop;
    if (style.overflowX !== 'visible' && (rect.left < left - 1 || rect.right > left + parent.clientWidth + 1)) return;
    if (style.overflowY !== 'visible' && (rect.top < top - 1 || rect.bottom > top + parent.clientHeight + 1)) return;
  }
  return rect;
}

/** The fitted image's box before the original arrives. A smaller rendition only gives the aspect
 * ratio when the viewer has room to show it at 100%. In that case wait for the original. */
function predictedRect(frame: HTMLElement, size: Size, original: boolean): DOMRect | undefined {
  const bounds = frame.getBoundingClientRect();
  const box = { w: Math.floor(bounds.width), h: Math.floor(bounds.height) };
  if (!box.w || !box.h) return;
  const scale = fitScale(size, box);
  if (!original && scale === 1) return;
  const w = size.w * scale;
  const h = size.h * scale;
  return new DOMRect(bounds.left + (box.w - w) / 2, bounds.top + (box.h - h) / 2, w, h);
}

interface ViewerMotionOptions {
  backdrop: HTMLElement;
  bar: HTMLElement;
  stage: HTMLElement;
  real: HTMLImageElement;
  frame: HTMLElement;
  thumb: () => Element | null | undefined;
  originalSize: () => Size | undefined;
  layoutSize: () => Size | null;
  onFailure: () => void;
  onLanded: () => void;
}

export function startViewerMotion({ backdrop, bar, stage, real, frame, thumb, originalSize, layoutSize, onFailure, onLanded }: ViewerMotionOptions) {
  const root = stage.parentElement!;
  const zoomPan = frame.parentElement!;
  const layers = [backdrop, bar, stage];
  const enterDuration = MOTION_DURATION.slow;
  const exitDuration = MOTION_DURATION.base;
  const fadeDuration = MOTION_DURATION.exitBase;
  const enterEasing = `cubic-bezier(${MOTION_EASING.outSoft.join(', ')})`;
  const exitEasing = `cubic-bezier(${MOTION_EASING.standard.join(', ')})`;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let phase: 'preparing' | 'entering' | 'open' | 'leaving' | 'disposed' = 'preparing';
  const stops: (() => void)[] = [];
  let copy: HTMLImageElement | undefined;
  let copyDecoded = false;
  let realDecoded = false;
  let arrived = false;
  let hidden: { image: HTMLImageElement; visibility: string } | undefined;

  function stopAnimations() {
    for (const stop of stops.splice(0)) stop();
  }
  function restoreThumb() {
    if (hidden) hidden.image.style.visibility = hidden.visibility;
    hidden = undefined;
  }
  function hideThumb(image: HTMLImageElement) {
    if (hidden?.image === image) return;
    restoreThumb();
    hidden = { image, visibility: image.style.visibility };
    image.style.visibility = 'hidden';
  }
  function removeFlight() {
    copy?.remove();
    restoreThumb();
    real.style.visibility = '';
  }
  function fade(from: number, to: number, duration: number, done?: () => void) {
    bar.inert = !to;
    const easing = to ? enterEasing : exitEasing;
    for (const layer of layers) {
      layer.style.opacity = String(to);
      stops.push(exit(layer, [{ opacity: from }, { opacity: to }], { duration, easing }, () => {
        if (layer === backdrop) done?.();
      }));
    }
  }
  function place(image: HTMLImageElement, rect: DOMRect) {
    const bounds = root.getBoundingClientRect();
    Object.assign(image.style, { left: `${rect.left - bounds.left - root.clientLeft}px`, top: `${rect.top - bounds.top - root.clientTop}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  }
  function fly(image: HTMLImageElement, from: DOMRect, to: DOMRect, duration: number, easing: string, done: () => void) {
    place(image, to);
    root.appendChild(image);
    const transform = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
    stops.push(exit(image, [{ transform }, { transform: 'none' }], { duration, easing }, done));
  }
  function makeCopy(src: string) {
    const image = new Image();
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.className = 'pointer-events-none absolute z-10 origin-top-left max-w-none rounded-md';
    image.decoding = 'sync';
    image.src = src;
    return image;
  }
  function land() {
    phase = 'open';
    stopAnimations();
    // Keep the decoded image detached until close so returning never waits for another decode.
    removeFlight();
    zoomPan.inert = false;
    onLanded();
  }
  function update() {
    if (phase !== 'preparing' && phase !== 'entering') return;
    const size = layoutSize();
    const ready = realDecoded && size?.w === real.naturalWidth && size.h === real.naturalHeight
      ? real.getBoundingClientRect() : undefined;
    if (phase === 'entering') {
      if (!arrived || !ready) return;
      // The viewport or a file at the same URL may have changed since the prediction.
      if (copy?.isConnected) {
        const current = copy.getBoundingClientRect();
        if ((['left', 'top', 'width', 'height'] as const).some((key) => Math.abs(current[key] - ready[key]) > 1)) {
          arrived = false;
          stopAnimations();
          fly(copy, current, ready, fadeDuration, enterEasing, arrive);
          return;
        }
      }
      land();
      return;
    }

    const source = thumb();
    const from = source instanceof HTMLImageElement && !reduced.matches ? flightRect(source) : undefined;
    if (from && source instanceof HTMLImageElement && copy && copy.src === source.currentSrc) {
      if (!copyDecoded) return;
      const known = originalSize();
      const natural = known ?? { w: source.naturalWidth, h: source.naturalHeight };
      const to = ready ?? predictedRect(frame, natural, !!known || source.currentSrc === real.src);
      if (!to) return;
      phase = 'entering';
      real.style.visibility = 'hidden';
      hideThumb(source);
      fly(copy, from, to, enterDuration, enterEasing, arrive);
      fade(0, 1, enterDuration);
    } else if (ready) {
      phase = 'entering';
      fade(0, 1, fadeDuration, land);
    }
  }
  function arrive() {
    // The copy is laid out at the endpoint. Drop the finished effects even if decode is still pending.
    stopAnimations();
    arrived = true;
    update();
  }
  function fail() {
    if (phase !== 'preparing' && phase !== 'entering') return;
    const opacity = Number(getComputedStyle(backdrop).opacity);
    phase = 'entering';
    stopAnimations();
    removeFlight();
    copy = undefined;
    onFailure();
    fade(opacity, 1, fadeDuration, land);
  }

  // Decode and React's fitted layout can complete in either order.
  bar.inert = true;
  zoomPan.inert = true;
  const source = thumb();
  if (source instanceof HTMLImageElement && !reduced.matches && flightRect(source)) {
    copy = makeCopy(source.currentSrc);
    void copy.decode().then(() => { copyDecoded = true; update(); }, () => {
      if (phase !== 'preparing') return;
      copy = undefined;
      update();
    });
  }
  const events = new AbortController();
  function decodeOriginal() {
    void real.decode().then(() => { realDecoded = true; update(); }, fail);
  }
  if (real.complete) decodeOriginal();
  else {
    real.addEventListener('load', decodeOriginal, { once: true, signal: events.signal });
    real.addEventListener('error', fail, { once: true, signal: events.signal });
  }

  function close(done: () => void) {
    if (phase === 'leaving' || phase === 'disposed') return;
    const preparing = phase === 'preparing';
    phase = 'leaving';
    events.abort();
    if (preparing) { done(); return; }

    // Sample the presented frame before cancelling the entering animations.
    const opacity = Number(getComputedStyle(backdrop).opacity);
    const flying = copy?.isConnected ? copy : undefined;
    const current = flying?.getBoundingClientRect() ?? (realDecoded ? flightRect(real) : undefined);
    const source = thumb();
    const target = source instanceof HTMLImageElement && !reduced.matches ? flightRect(source) : undefined;
    stopAnimations();
    zoomPan.inert = true;
    // Reuse the decoded thumbnail for the return trip, including when the original is uncached.
    if (copy && copyDecoded && source instanceof HTMLImageElement && copy.src === source.currentSrc && current && target && (flying || opacity === 1)) {
      real.style.visibility = 'hidden';
      hideThumb(source);
      const duration = exitDuration * opacity;
      fly(copy, current, target, duration, exitEasing, done);
      fade(opacity, 0, duration);
    } else {
      if (flying && current) {
        place(flying, current);
        stops.push(exit(flying, [{ opacity: 1 }, { opacity: 0 }], { duration: fadeDuration, easing: exitEasing }, () => {}));
      }
      restoreThumb();
      fade(opacity, 0, fadeDuration, done);
    }
  }

  function dispose() {
    phase = 'disposed';
    events.abort();
    stopAnimations();
    removeFlight();
    copy = undefined;
    bar.inert = false;
    zoomPan.inert = false;
    for (const layer of layers) layer.style.opacity = '';
  }
  return { update, close, dispose };
}
