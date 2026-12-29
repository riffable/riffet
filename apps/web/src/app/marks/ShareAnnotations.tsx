import { Fragment, useCallback, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import OneCircleIcon from '@hugeicons/core-free-icons/OneCircleIcon';
import TextIcon from '@hugeicons/core-free-icons/TextIcon';
import CropIcon from '@hugeicons/core-free-icons/CropIcon';
import RectangleIcon from '@hugeicons/core-free-icons/RectangleHorizontalIcon';
import { PROSE_BUDGET } from '@contracts';
import { icon } from '@/components/icons-base';
import {
  IconArrowUpRight, IconCircle, IconCopy, IconHand, IconHighlighter,
  IconPencilLine, IconPointer, IconRedo2, IconSlash, IconTrash2, IconUndo2,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ColorPicker } from '@/components/ui/color-picker';
import { Select, useRoving } from '@/components/ui/controls';
import { Slider } from '@/components/ui/slider';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { promptDialog } from '@/lib/dialogs';
import {
  bounds, composite, cropBox, cropEnd, drawSelection, flattenPage, freehand, hitTest, resizable,
  type Drawing, type MarkKind, type Point,
} from './shareDrawing';
import { ratios } from './shareLayout';

type Tool = MarkKind | 'select';
// The privacy tools show the applied effect at icon size. Their footprint matches
// the 24-unit outline glyphs used by the rest of the editor.
const icons = {
  pan: IconHand, select: IconPointer, crop: icon(CropIcon),
  mosaic: icon([
    ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2, fill: 'currentColor', opacity: 0.2 }],
    ['path', { d: 'M3 5q0-2 2-2h4v6H3zM15 3h4q2 0 2 2v4h-6zM9 9h6v6H9zM3 15h6v6H5q-2 0-2-2zM15 15h6v4q0 2-2 2h-4z', fill: 'currentColor' }],
  ]),
  pixelBrush: icon([
    ['path', { d: 'M10 11l7.5-7.5a2.12 2.12 0 0 1 3 3L13 14l-4 1zM15 6l3 3', stroke: 'currentColor', strokeLinejoin: 'round', strokeWidth: 1.5 }],
    ['path', { d: 'M3 12h4v4H3zM7 16h4v4H7z', fill: 'currentColor' }],
    ['path', { d: 'M3 16h4v4H3zM11 16h4v4h-4z', fill: 'currentColor', opacity: 0.4 }],
  ]),
  cover: icon([
    ['path', { d: 'M4 5h13M4 19h9', stroke: 'currentColor', strokeLinecap: 'round', strokeWidth: 1.5 }],
    ['rect', { x: 2, y: 8, width: 20, height: 8, rx: 1.5, fill: 'currentColor' }],
  ]),
  blur: icon([
    ['circle', { cx: 12, cy: 12, r: 11, fill: 'currentColor', opacity: 0.12 }],
    ['circle', { cx: 12, cy: 12, r: 8, fill: 'currentColor', opacity: 0.24 }],
    ['circle', { cx: 12, cy: 12, r: 5, fill: 'currentColor', opacity: 0.5 }],
    ['circle', { cx: 12, cy: 12, r: 2.5, fill: 'currentColor' }],
  ]),
  pen: IconPencilLine, highlight: IconHighlighter, arrow: IconArrowUpRight,
  line: IconSlash, rect: icon(RectangleIcon), oval: IconCircle, number: icon(OneCircleIcon), text: icon(TextIcon),
};
const groups = [
  ['pan', 'select', 'crop'], ['mosaic', 'pixelBrush', 'cover', 'blur'], ['pen', 'highlight'],
  ['arrow', 'line', 'rect', 'oval'], ['number', 'text'],
] as const;
const tools = groups.flat().map(value => ({ value }));
const emptyPage: Drawing[] = [];
const initialSize: Record<MarkKind, number> = {
  mosaic: 18, pixelBrush: 64, blur: 18, cover: 1, pen: 6, highlight: 36,
  arrow: 8, line: 6, rect: 5, oval: 5, number: 56, text: 40, crop: 1,
};

interface Step { page: number; before: Drawing[]; after: Drawing[] }
interface History {
  pages: Record<number, Drawing[]>;
  past: Step[];
  future: Step[];
  selected?: Drawing;
}
const empty: History = { pages: {}, past: [], future: [] };

function replace(marks: Drawing[], previous: Drawing | undefined, next: Drawing) {
  return previous ? marks.map(m => m === previous ? next : m) : [...marks, next];
}

function translate(mark: Drawing, dx: number, dy: number): Drawing {
  return { ...mark, points: mark.points.map(p => ({ x: p.x + dx, y: p.y + dy })) };
}

function nextNumber(marks: Drawing[]) {
  return String(1 + marks.reduce((n, m) => m.kind === 'number' ? Math.max(n, Number(m.text)) : n, 0));
}

/** One pointer owns the draft. Only a finished gesture is retained in the undo history. */
interface Gesture {
  id: number;
  origin: Point;
  original?: Drawing;
  handle: number;
  draft: Drawing;
  frame?: number;
}

interface SurfaceProps {
  base: HTMLCanvasElement;
  tool: Tool | undefined;
  marks: Drawing[];
  selected?: Drawing;
  color: string;
  size: number;
  ratio: string;
  select: (mark?: Drawing) => void;
  commit: (marks: Drawing[], selected?: Drawing) => void;
}

function Surface({ base, tool, marks, selected, color, size, ratio, select, commit }: SurfaceProps) {
  const { t } = useLingui();
  const surface = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const paint = (items: Drawing[], focus?: Drawing) => {
    const el = surface.current!;
    const ctx = el.getContext('2d')!;
    composite(ctx, base, items);
    drawSelection(ctx, focus, items, base.width / Math.max(1, el.getBoundingClientRect().width));
  };
  function cancel() {
    if (gesture.current?.frame !== undefined) cancelAnimationFrame(gesture.current.frame);
    gesture.current = null;
  }
  // Keep the same canvas between pages. Paint the bitmap and its marks together
  // in the commit that changes the backing size, before the next visible frame.
  useLayoutEffect(() => {
    paint(marks, selected);
    return cancel;
  }, [base, marks, selected, tool]);

  function position(e: PointerEvent<HTMLCanvasElement>): Point {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(base.width, (e.clientX - rect.left) * base.width / rect.width));
    const y = Math.max(0, Math.min(base.height, (e.clientY - rect.top) * base.height / rect.height));
    return tool === 'crop' ? { x: Math.round(x), y: Math.round(y) } : { x, y };
  }
  async function start(e: PointerEvent<HTMLCanvasElement>) {
    if (!tool || e.button !== 0 || gesture.current || !e.isPrimary) return;
    e.stopPropagation();
    const el = e.currentTarget;
    const point = position(e);
    const tolerance = (e.pointerType === 'touch' ? 16 : 7) * base.width / el.getBoundingClientRect().width;
    const crop = marks.find(m => m.kind === 'crop');
    let original: Drawing | undefined;
    const handle = selected && resizable(selected.kind)
      ? selected.points.findIndex(p => Math.hypot(p.x - point.x, p.y - point.y) <= tolerance) : -1;
    if (handle >= 0) original = selected;
    else if (tool === 'select') {
      original = hitTest(el.getContext('2d')!, marks, point, tolerance);
      if (!original) { select(); return; }
    } else if (tool === 'crop' && crop) {
      const box = bounds(crop);
      if (point.x >= box.x && point.y >= box.y && point.x <= box.x + box.width && point.y <= box.y + box.height) original = crop;
    }
    const draft: Drawing = tool === 'select' ? original! : original ?? {
      kind: tool, color, size, points: resizable(tool) ? [point, point] : [point],
    };
    if (tool === 'text') {
      const text = await promptDialog({ title: t`添加文字`, confirmLabel: t`添加` });
      if (!text?.trim() || !el.isConnected) return;
      draft.text = text;
      commit([...marks, draft], draft);
      return;
    }
    if (tool === 'number') draft.text = nextNumber(marks);
    if (tool === 'crop' && !original) draft.ratio = ratio;
    el.setPointerCapture(e.pointerId);
    gesture.current = { id: e.pointerId, origin: point, original, draft, handle };
  }
  function update(e: PointerEvent<HTMLCanvasElement>, finish: boolean) {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    const point = position(e);
    const { original, handle, origin } = g;
    if (original) {
      if (handle >= 0) {
        const end = original.kind === 'crop' ? cropEnd(original.points[1 - handle], point, ratio, base) : point;
        g.draft = { ...original, points: original.points.map((p, i) => i === handle ? end : p) };
      } else {
        const { x, y, width, height } = bounds(original);
        const dx = Math.min(base.width - x - width, Math.max(-x, point.x - origin.x));
        const dy = Math.min(base.height - y - height, Math.max(-y, point.y - origin.y));
        g.draft = dx || dy ? translate(original, dx, dy) : original;
      }
    } else if (freehand(g.draft.kind)) {
      const last = g.draft.points.at(-1)!;
      if (Math.hypot(point.x - last.x, point.y - last.y) >= 1) g.draft.points.push(point);
    } else if (g.draft.kind === 'crop') g.draft.points[1] = cropEnd(origin, point, ratio, base);
    else if (resizable(g.draft.kind)) g.draft.points[1] = point;
    else g.draft.points[0] = point;
    const previous = original ?? (g.draft.kind === 'crop' ? marks.find(m => m.kind === 'crop') : undefined);
    const preview = () => replace(marks, previous, g.draft);
    if (!finish) {
      if (g.frame === undefined) g.frame = requestAnimationFrame(() => {
        g.frame = undefined;
        paint(preview(), g.draft);
      });
      return;
    }
    cancel();
    const { kind } = g.draft;
    const { width, height } = bounds(g.draft);
    if (g.draft === original || (resizable(kind) && (kind === 'line' || kind === 'arrow' ? width + height < 2 : Math.min(width, height) < 2))) {
      paint(marks, original);
      select(original);
      return;
    }
    commit(preview(), g.draft);
  }
  return (
    <canvas ref={surface} width={base.width} height={base.height} aria-label={t`标注画布`}
      onContextMenu={event => event.preventDefault()}
      className={`absolute inset-0 size-full select-none ${!tool ? 'pointer-events-none' : tool === 'select' ? 'touch-none cursor-default' : 'touch-none cursor-crosshair'}`}
      onPointerDown={start} onPointerMove={event => update(event, false)} onPointerUp={event => update(event, true)}
      onLostPointerCapture={event => { if (gesture.current?.id === event.pointerId) { cancel(); paint(marks, selected); } }} />
  );
}

export function useShareAnnotations(currentPage: number) {
  const { t } = useLingui();
  const labels: Record<keyof typeof icons, string> = {
    pan: t`平移画布`,
    select: t`选择标注`, mosaic: t`马赛克`, pixelBrush: t`马赛克笔`, cover: t`纯色遮盖`, blur: t`模糊`,
    pen: t`画笔`, highlight: t`荧光笔`, arrow: t`箭头`, line: t`直线`, rect: t`矩形`, oval: t`椭圆`,
    number: t`序号`, text: t({ message: '文字', context: 'share-image-meta' }), crop: t`裁剪`,
  };
  const [tool, setTool] = useState<Tool>();
  const active = tool ?? 'pan';
  const roving = useRoving(tools, active);
  const [cropRatio, setCropRatio] = useState('free');
  const [sizes, setSizes] = useState(initialSize);
  const [colors, setColors] = useState<Partial<Record<MarkKind, string>>>({ cover: '#222222', highlight: '#ffce00' });
  const [history, setHistory] = useState(empty);
  const adjustment = useRef<Step | null>(null);
  const endAdjustment = useCallback(() => { adjustment.current = null; }, []);
  const resetHistory = useCallback(() => { endAdjustment(); setHistory(empty); }, [endAdjustment]);
  const marks = history.pages[currentPage] ?? emptyPage;
  const selection = history.selected;
  const selected = tool === 'crop' ? marks.find(m => m.kind === 'crop') : selection && marks.includes(selection) ? selection : undefined;
  const ratio = selected?.ratio ?? cropRatio;
  const kind = selected?.kind ?? (tool === 'select' ? undefined : tool);
  const size = selected?.size ?? (kind ? sizes[kind] : 1);
  const color = selected?.color ?? (kind && colors[kind]) ?? '#ea3d39';
  function select(mark?: Drawing) {
    endAdjustment();
    setHistory(state => ({ ...state, selected: mark }));
  }

  const undo = history.past.findLast(step => step.page === currentPage);
  const redo = history.future.findLast(step => step.page === currentPage);
  function commit(after: Drawing[], focus?: Drawing, adjusting = false) {
    // A colour picker or slider emits many live previews per gesture. Undo the gesture as a unit.
    const previous = adjusting && adjustment.current?.after === marks ? adjustment.current : null;
    const step = { page: currentPage, before: previous?.before ?? marks, after };
    adjustment.current = adjusting ? step : null;
    const past = [...history.past.filter(item => item !== previous), step].slice(-PROSE_BUDGET.shareUndoSteps);
    const future = history.future.filter(item => item.page !== currentPage);
    setHistory({
      pages: { ...history.pages, [currentPage]: after },
      past,
      future: future.slice(Math.max(0, past.length + future.length - PROSE_BUDGET.shareUndoSteps)),
      selected: focus,
    });
  }
  function restore(step: Step, forward: boolean) {
    endAdjustment();
    setHistory({
      pages: { ...history.pages, [currentPage]: forward ? step.after : step.before },
      past: forward ? [...history.past, step] : history.past.filter(item => item !== step),
      future: forward ? history.future.filter(item => item !== step) : [...history.future, step],
    });
  }
  function modify(change: Partial<Drawing>) {
    if (!selected) return;
    const next = { ...selected, ...change };
    commit(replace(marks, selected, next), next, change.text === undefined);
  }
  function duplicate() {
    if (!selected) return;
    const copy = translate(selected, 12, 12);
    if (copy.kind === 'number') copy.text = nextNumber(marks);
    commit([...marks, copy], copy);
  }
  function changeRatio(next: string) {
    setCropRatio(next);
    if (!selected) return;
    const { x, y, width, height } = bounds(selected);
    const end = cropEnd({ x: 0, y: 0 }, { x: width, y: height }, next, { width, height });
    if (!end.x || !end.y) return;
    const a = { x: x + Math.floor((width - end.x) / 2), y: y + Math.floor((height - end.y) / 2) };
    const crop = { ...selected, ratio: next, points: [a, { x: a.x + end.x, y: a.y + end.y }] };
    commit(replace(marks, selected, crop), crop);
  }
  function choose(next: keyof typeof icons) {
    setTool(next === active || next === 'pan' ? undefined : next);
    select();
  }
  const action = (label: string, Icon: typeof IconPointer, click?: () => void) => (
    <Tip label={label} side="top">
      <Button className="touch-target:size-11" variant="ghost" size="icon-sm"
        aria-label={label} disabled={!click} onClick={click}><Icon /></Button>
    </Tip>
  );
  const sizeLabel = kind === 'blur' ? t`模糊程度` : kind === 'mosaic' ? t`颗粒大小` : kind === 'text' ? t`字号` : t`粗细`;
  const toolbar = (controls: ReactNode) => (
    <div className="min-w-0 shrink-0 bg-elevated">
      <div className="overflow-x-auto overscroll-x-contain scrollbar-none">
        <div ref={roving.group} role="toolbar" aria-label={t`图片标注`} onKeyDown={roving.onKeyDown}
          className="mx-auto flex h-12 min-w-max max-w-2xl items-center justify-between gap-2 px-3 touch-target:h-11 md:@max-2xl/stage:gap-1 md:@max-lg/stage:gap-0.5 md:@max-lg/stage:px-2">
          {groups.map((group, index) => (
            <Fragment key={group[0]}>
              {index > 0 && <span aria-hidden className="h-4 w-px bg-line-strong" />}
              <div className="flex items-center gap-0.5 md:@max-lg/stage:gap-0">
                {group.map(value => {
                  const Icon = icons[value];
                  return <Tip key={value} label={labels[value]} side="top">
                    <Button size="icon" variant="ghost" aria-pressed={active === value} aria-label={labels[value]}
                      tabIndex={roving.tabIndexOf({ value, label: labels[value] })} onClick={() => choose(value)}
                      className={cn('md:@max-2xl/stage:size-7 md:@max-lg/stage:size-6 touch-target:size-11 focus-visible:ring-inset', active === value &&
                        'bg-active text-fg shadow-soft ring-1 ring-inset ring-line-strong hover:bg-active')}>
                      <Icon className="size-4.5 touch-target:size-5" />
                    </Button>
                  </Tip>;
                })}
              </div>
            </Fragment>
          ))}
        </div>
      </div>
      <div className="flex h-10 items-center gap-2 bg-subtle px-3 edge-t max-md:px-1 touch-target:h-11">
        <div className="flex shrink-0 items-center gap-0.5">
          {action(t`撤销`, IconUndo2, undo && (() => restore(undo, false)))}
          {action(t`重做`, IconRedo2, redo && (() => restore(redo, true)))}
        </div>
        <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
        <div className="min-w-0 flex-1 overflow-x-auto overscroll-x-contain scrollbar-none">
          <div className="flex h-10 w-max items-center gap-2 whitespace-nowrap px-1 text-xs text-fg-2 touch-target:h-11">
            <span className={cn('font-medium', selected && kind !== 'crop' && 'max-md:hidden')}>{labels[kind ?? active]}</span>
            {tool === 'crop' && <Select appearance="inline" label={t`裁剪`} value={ratio} onChange={changeRatio}
              options={[{ value: 'free', label: t`自由裁剪` }, ...ratios.map(value => ({ value, label: value }))]} />}
            {kind && !['mosaic', 'pixelBrush', 'blur', 'crop'].includes(kind) &&
              <ColorPicker compact label={t`标注颜色`} value={color} onCommit={endAdjustment} onChange={next => {
                setColors({ ...colors, [kind]: next });
                modify({ color: next });
              }} />}
            {kind && kind !== 'cover' && kind !== 'crop' && <>
              <span className="hidden text-fg-3 md:inline">{sizeLabel}</span>
              <Slider className="w-24 max-md:w-20" aria-label={sizeLabel} value={size} min={['text', 'number', 'pixelBrush'].includes(kind) ? 12 : ['mosaic', 'blur'].includes(kind) ? 4 : 1}
                max={['text', 'number', 'pixelBrush'].includes(kind) ? 160 : 64} onValueCommit={endAdjustment} onValueChange={next => {
                  setSizes({ ...sizes, [kind]: next });
                  modify({ size: next });
                }} />
              <span className="w-7 text-center font-medium tabular-nums">{size}</span>
            </>}
            {selected && <div className="flex items-center gap-0.5">
              {selected.kind === 'text' && action(t`编辑文字`, IconPencilLine, async () => {
                const text = await promptDialog({ title: t`编辑文字`, initial: selected.text, confirmLabel: t`应用` });
                if (text?.trim() && text !== selected.text) modify({ text });
              })}
              {selected.kind !== 'crop' && action(t`复制标注`, IconCopy, duplicate)}
              {action(selected.kind === 'crop' ? t`取消裁剪` : t`删除标注`, IconTrash2, () => commit(marks.filter(m => m !== selected)))}
            </div>}
          </div>
        </div>
        <div className="hidden shrink-0 @2xl/stage:flex">{controls}</div>
      </div>
    </div>
  );
  return {
    toolbar, resetHistory, clear: () => { resetHistory(); setTool(undefined); }, stop: () => setTool(undefined), active: Boolean(tool), dirty: Object.values(history.pages).some(items => items.length > 0),
    overlay: (page: number, base: HTMLCanvasElement) =>
      <Surface base={base} tool={tool} color={color} size={size} ratio={ratio} marks={history.pages[page] ?? emptyPage}
        selected={selected} select={select} commit={commit} />,
    flatten: (page: number, base: HTMLCanvasElement) => flattenPage(base, history.pages[page] ?? emptyPage),
    size: (page: number, base: HTMLCanvasElement) => cropBox(base, history.pages[page] ?? emptyPage),
  };
}
