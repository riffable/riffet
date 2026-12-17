import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { PanelFrame } from '../state/uiStore';

export const MIN_W = 320, MIN_H = 240;
/** An edge this close to where it would rest snaps there. The inset clears the conversation card's own 8px margin. */
export const SNAP = 16, INSET = 16;
/**
 * A frame can leave the window on the left, right and bottom, like a desktop window, as long as this
 * much stays in it to grab: a stretch of the header. The top never leaves, since the header is the handle.
 */
export const KEEP_W = 120, KEEP_H = 48;
/** How far a press on a tab travels before it moves the frame. */
const DRAG_THRESHOLD = 4;

type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type Gesture = { mode: 'move' | Edge; x: number; y: number; frame: PanelFrame; box: Box; next: PanelFrame; moved: boolean };
/**
 * The container (the element the frame is rendered in: the row beside the sidebar, below any tab strip) and where it
 * sits in the frame's positioned ancestor, the window, which is wider: frames are kept in container coordinates and
 * offset when painted. A frame rests in the container but can be moved anywhere in the window, over the sidebar too,
 * and partly out of it (`KEEP_W`, `KEEP_H`).
 */
interface Box { w: number; h: number; dx: number; dy: number }

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));
const snapTo = (value: number, target: number) => Math.abs(value - target) <= SNAP ? target : undefined;
/** The nearer of the container's and the window's inset edge, when within snapping distance. */
const snapToEither = (value: number, inner: number, outer: number) => {
  const a = snapTo(value, inner), b = snapTo(value, outer);
  return a !== undefined && b !== undefined ? (Math.abs(value - a) <= Math.abs(value - b) ? a : b) : a ?? b;
};

/** Where a frame's near edge may go on each axis: partly out of the window, but never above its top. */
const spanX = (w: number, box: Box): [number, number] => [-box.dx - (w - KEEP_W), box.w - KEEP_W];
const spanY = (box: Box): [number, number] => [-box.dy, box.h - KEEP_H];

/** The frame as it sits in this container: attached edges keep their inset, the rest is kept within reach. */
function resolve(frame: PanelFrame, box: Box): PanelFrame {
  const w = Math.round(clamp(frame.w, MIN_W, box.w - INSET * 2));
  const h = Math.round(clamp(frame.h, MIN_H, box.h - INSET * 2));
  const x = frame.ax === 'left' ? INSET : frame.ax === 'window-left' ? INSET - box.dx : frame.ax === 'right' ? box.w - INSET - w : clamp(frame.x, ...spanX(w, box));
  const y = frame.ay === 'top' ? INSET : frame.ay === 'window-top' ? INSET - box.dy : frame.ay === 'bottom' ? box.h - INSET - h : clamp(frame.y, ...spanY(box));
  return { ...frame, x: Math.round(x), y: Math.round(y), w, h };
}

/** Which edges a settled frame rests against, so a resized container keeps it there. */
function attach(frame: PanelFrame, box: Box): PanelFrame {
  const { ax: _ax, ay: _ay, ...bare } = frame;
  const left = frame.x === INSET, right = frame.x + frame.w === box.w - INSET;
  const top = frame.y === INSET, bottom = frame.y + frame.h === box.h - INSET;
  const windowLeft = box.dx > 0 && frame.x === INSET - box.dx, windowTop = box.dy > 0 && frame.y === INSET - box.dy;
  const ax = left ? 'left' : windowLeft ? 'window-left' : right ? 'right' : undefined;
  const ay = top ? 'top' : windowTop ? 'window-top' : bottom ? 'bottom' : undefined;
  return { ...bare, ...(ax ? { ax } : {}), ...(ay ? { ay } : {}) };
}

/**
 * Moves one axis of a span within [min, max] (where its near edge may go); near the window's near edge
 * [outer], the container's or the far edge [high] it snaps to their inset, the near edge first.
 */
function moveAxis(start: number, size: number, delta: number, outer: number, high: number, [min, max]: [number, number]) {
  const at = clamp(start + delta, min, max);
  const near = snapToEither(at, INSET, outer + INSET), far = snapTo(at + size, high - INSET);
  if (near !== undefined && (far === undefined || Math.abs(at - near) <= Math.abs(at + size - high + INSET))) return near;
  return far !== undefined ? far - size : at;
}

/** Drags the near and/or far edge of one axis; the other edge stays put. */
function resizeAxis(start: number, size: number, delta: number, outer: number, high: number, minSize: number, dragNear: boolean, dragFar: boolean): [number, number] {
  let a = start, b = start + size;
  if (dragNear) a = clamp(start + delta, outer, b - minSize);
  if (dragFar) b = clamp(start + size + delta, a + minSize, high);
  if (dragNear) a = Math.min(snapToEither(a, INSET, outer + INSET) ?? a, b - minSize);
  if (dragFar) b = Math.max(snapTo(b, high - INSET) ?? b, a + minSize);
  return [Math.round(a), Math.round(b - a)];
}

const zones: Array<{ edge: Edge; className: string }> = [
  { edge: 'n', className: 'inset-x-0 -top-[3px] h-[6px] cursor-ns-resize' },
  { edge: 's', className: 'inset-x-0 -bottom-[3px] h-[6px] cursor-ns-resize' },
  { edge: 'w', className: 'inset-y-0 -left-[3px] w-[6px] cursor-ew-resize' },
  { edge: 'e', className: 'inset-y-0 -right-[3px] w-[6px] cursor-ew-resize' },
  { edge: 'nw', className: '-left-[4px] -top-[4px] size-3 cursor-nwse-resize' },
  { edge: 'se', className: '-bottom-[4px] -right-[4px] size-3 cursor-nwse-resize' },
  { edge: 'ne', className: '-right-[4px] -top-[4px] size-3 cursor-nesw-resize' },
  { edge: 'sw', className: '-bottom-[4px] -left-[4px] size-3 cursor-nesw-resize' },
];

/**
 * The wide-desktop panel frame: floats over its container when `floating` is true (dragged by its
 * header, resized from any edge, snapping to the container's edges), or docks / maximizes beside the
 * conversation when false. Keeping one tree across all three modes lets `ContextPanel` and its
 * views stay mounted when toggling fullscreen or floating.
 */
export function FloatingPanelFrame({ floating = true, frame, defaultWidth, shown, inert, dockedClassName, dockedInnerClassName, onCommit, children }: {
  floating?: boolean;
  frame: PanelFrame | undefined;
  /** The width of a first float, before it has been sized. */
  defaultWidth: number;
  /** Faded in; false while closed or just mounted. */
  shown: boolean;
  inert: boolean;
  /** Applied to the outer `<aside>` while docked or maximized. */
  dockedClassName?: string;
  /** Applied to the inner width-stabilizing wrapper while docked or maximized. */
  dockedInnerClassName?: string;
  onCommit: (frame: PanelFrame) => void;
  children: ReactNode;
}) {
  const element = useRef<HTMLElement>(null);
  const gesture = useRef<Gesture | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const latest = useRef({ frame, defaultWidth, onCommit });
  latest.current = { frame, defaultWidth, onCommit };
  const offset = useRef({ dx: 0, dy: 0 });

  const box = (): Box | undefined => {
    const target = element.current;
    const parent = target?.parentElement;
    if (!target || !parent) return undefined;
    const rect = parent.getBoundingClientRect();
    const holder = target.offsetParent as HTMLElement | null;
    const base = holder?.getBoundingClientRect();
    const dx = base ? rect.left - base.left - holder!.clientLeft : 0;
    const dy = base ? rect.top - base.top - holder!.clientTop : 0;
    offset.current = { dx, dy };
    return { w: rect.width, h: rect.height, dx, dy };
  };
  const paint = (resolved: PanelFrame) => {
    const style = element.current?.style;
    if (!style) return;
    style.left = `${resolved.x + offset.current.dx}px`;
    style.top = `${resolved.y + offset.current.dy}px`;
    style.width = `${resolved.w}px`;
    style.height = `${resolved.h}px`;
  };
  /** Move the frame on the compositor: left/top would lay out and repaint the heavy subtree and its blurred shadow every frame. */
  const paintTranslate = (next: PanelFrame) => {
    const style = element.current?.style;
    const start = gesture.current?.frame;
    if (!style || !start) return;
    style.transform = `translate3d(${next.x - start.x}px, ${next.y - start.y}px, 0)`;
  };
  const resetGesturePaint = () => {
    const style = element.current?.style;
    if (!style) return;
    style.transform = '';
    style.willChange = '';
  };
  const place = () => {
    if (!floating) return;
    const size = box();
    if (!size || gesture.current) return;
    const { frame: stored, defaultWidth: width } = latest.current;
    const portrait = size.h > size.w * 1.15;
    const base: PanelFrame = stored ?? (portrait
      ? {
          x: 0,
          y: 0,
          w: Math.round(clamp(Math.max(width, 520), MIN_W, size.w - INSET * 2)),
          h: Math.round(clamp(size.h * 0.44, MIN_H, Math.min(720, size.h - INSET * 2))),
          ax: 'right',
          ay: 'bottom',
        }
      : { x: 0, y: INSET, w: width, h: Math.round(size.h * 0.7), ax: 'right', ay: 'top' });
    paint(resolve(base, size));
  };
  useLayoutEffect(() => {
    if (!floating) {
      gesture.current = undefined;
      const style = element.current?.style;
      if (style) { style.left = ''; style.top = ''; style.width = ''; style.height = ''; style.transform = ''; style.willChange = ''; }
      return;
    }
    place();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `place` reads latest refs
  }, [floating, frame, defaultWidth]);
  useLayoutEffect(() => {
    if (!floating) return;
    const parent = element.current?.parentElement;
    if (!parent) return;
    const observer = new ResizeObserver(place);
    observer.observe(parent);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `place` reads latest refs
  }, [floating]);

  /** A press on a tab or button of the header: a click unless the pointer travels, when it moves the frame instead (and the click is dropped). */
  const pressed = useRef<{ x: number; y: number } | undefined>(undefined);
  const dropClick = useRef(false);
  // A frame that goes away mid-drag gives the page its selection back.
  useLayoutEffect(() => () => { if (gesture.current) document.documentElement.style.userSelect = ''; }, []);
  const begin = (event: PointerEvent<HTMLElement>, mode: Gesture['mode'], from = { x: event.clientX, y: event.clientY }) => {
    const size = box();
    const target = element.current;
    if (!size || !target) return;
    // Clear any settled translate before measuring so the start box is the untransformed layout box.
    target.style.transform = '';
    target.style.willChange = mode === 'move' ? 'transform' : 'auto';
    const rect = target.getBoundingClientRect();
    const parent = target.parentElement!.getBoundingClientRect();
    const start: PanelFrame = { x: Math.round(rect.left - parent.left), y: Math.round(rect.top - parent.top), w: Math.round(rect.width), h: Math.round(rect.height) };
    event.preventDefault();
    target.setPointerCapture(event.pointerId);
    // Dragging over the page would otherwise select the text it passes.
    window.getSelection()?.removeAllRanges();
    document.documentElement.style.userSelect = 'none';
    // Bake the settled box as left/top and promote a layer before the first move, so the heavy subtree
    // and its shadow are rasterized once and shifted by the compositor.
    paint(start);
    gesture.current = { mode, x: from.x, y: from.y, frame: start, box: size, next: start, moved: false };
  };
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    pressed.current = undefined;
    dropClick.current = false;
    if (!floating || event.button !== 0) return;
    const target = event.target as HTMLElement;
    const edge = target.closest<HTMLElement>('[data-edge]')?.dataset.edge as Edge | undefined;
    if (edge) { begin(event, edge); return; }
    if (!target.closest('[data-panel-drag]')) return;
    // A frame mostly out of the window may show little more than a tab or its buttons, so they drag it too.
    // A menu's trigger opens on the press itself, and a field keeps its own pointer.
    if (target.closest('input, select, textarea, [aria-haspopup]')) return;
    if (target.closest('button, a, [role="tab"], [role="button"]')) pressed.current = { x: event.clientX, y: event.clientY };
    else begin(event, 'move');
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const press = pressed.current;
    if (press && !gesture.current) {
      if (!(event.buttons & 1)) { pressed.current = undefined; return; }
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
      pressed.current = undefined;
      dropClick.current = true;
      begin(event, 'move', press);
    }
    const current = gesture.current;
    if (!current) return;
    if (!(event.buttons & 1)) { finish(); return; }
    const { frame: start, box: size, mode } = current;
    const dx = event.clientX - current.x, dy = event.clientY - current.y;
    let next: PanelFrame;
    if (mode === 'move') {
      next = { ...start, x: moveAxis(start.x, start.w, dx, -size.dx, size.w, spanX(start.w, size)), y: moveAxis(start.y, start.h, dy, -size.dy, size.h, spanY(size)) };
    } else {
      const [x, w] = resizeAxis(start.x, start.w, dx, -size.dx, size.w, MIN_W, mode.includes('w'), mode.includes('e'));
      const [y, h] = resizeAxis(start.y, start.h, dy, -size.dy, size.h, MIN_H, mode.includes('n'), mode.includes('s'));
      next = { x, y, w, h };
    }
    next = { ...next, x: Math.round(next.x), y: Math.round(next.y) };
    current.next = next;
    current.moved = true;
    setDragging(true);
    if (mode === 'move') paintTranslate(next);
    else paint(next);
  };
  const finish = () => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = undefined;
    setDragging(false);
    document.documentElement.style.userSelect = '';
    if (current.mode === 'move') {
      // Bake the translated position back into left/top and drop the compositor layer.
      paint(current.next);
    }
    resetGesturePaint();
    if (!current.moved) return;
    // Spanning both side insets attaches to the left.
    latest.current.onCommit(attach(current.next, current.box));
  };

  return (
    <aside
      ref={element}
      className={floating ? cn(
        'absolute z-(--z-panel) transition-[opacity,scale] duration-[var(--duration-base)] ease-out-soft',
        shown ? 'opacity-100 scale-100' : 'scale-[0.98] opacity-0',
      ) : dockedClassName}
      aria-hidden={inert || undefined}
      inert={inert}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => { pressed.current = undefined; finish(); }}
      onClickCapture={(event) => { if (dropClick.current) { dropClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
    >
      <div className={floating ? 'group/grip relative flex size-full flex-col overflow-hidden rounded-card border border-line bg-bg shadow-pop' : dockedInnerClassName}>
        {floating && (
          // A dedicated grab strip above the tab row; the tab strip below drags too. The bar rests faint and
          // strengthens while a drag region is hovered or the frame is being dragged.
          <div data-panel-drag aria-hidden className="flex h-3 shrink-0 touch-none cursor-grab items-start justify-center pt-1.5 active:cursor-grabbing">
            <span className={cn(
              'h-[3px] w-10 rounded-full transition-colors duration-[var(--duration-base)]',
              dragging
                ? 'bg-fg/35'
                : 'bg-fg/10 group-has-[[data-panel-drag]:hover]/grip:bg-fg/25',
            )} />
          </div>
        )}
        <div className={cn('flex', floating ? 'min-h-0 flex-1' : 'size-full bg-card')}>{children}</div>
      </div>
      {floating && zones.map(({ edge, className }) => <div key={edge} data-edge={edge} aria-hidden className={cn('absolute z-10 touch-none', className)} />)}
    </aside>
  );
}
