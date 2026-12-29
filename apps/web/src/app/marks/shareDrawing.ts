/** All coordinates and widths are in the source page's pixels, independent of preview zoom. */
export type MarkKind = 'mosaic' | 'pixelBrush' | 'cover' | 'blur' | 'pen' | 'highlight' | 'arrow'
  | 'line' | 'rect' | 'oval' | 'number' | 'text' | 'crop';
export interface Point { x: number; y: number }
export interface Drawing {
  kind: MarkKind;
  points: Point[];
  color: string;
  size: number;
  text?: string;
  ratio?: string;
}

type Context = CanvasRenderingContext2D;
export const freehand = (kind: MarkKind) => kind === 'pen' || kind === 'highlight' || kind === 'pixelBrush';
export const resizable = (kind: MarkKind) => !freehand(kind) && kind !== 'text' && kind !== 'number';

function canvas(width: number, height: number) {
  const surface = document.createElement('canvas');
  surface.width = width;
  surface.height = height;
  return surface;
}

export function bounds(mark: Drawing) {
  const [first] = mark.points;
  let left = first.x, right = first.x, top = first.y, bottom = first.y;
  for (const { x, y } of mark.points) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const padding = freehand(mark.kind) || mark.kind === 'number' ? mark.size / 2 : 0;
  const x = Math.floor(left - padding);
  const y = Math.floor(top - padding);
  return { x, y, width: Math.ceil(right + padding) - x, height: Math.ceil(bottom + padding) - y };
}

export function cropBox(base: HTMLCanvasElement, marks: Drawing[]) {
  const crop = marks.find(m => m.kind === 'crop');
  return crop ? bounds(crop) : { x: 0, y: 0, width: base.width, height: base.height };
}

/** Snap to integral multiples so a 3:4 crop is still exactly 3:4 in the encoded file. */
export function cropEnd(a: Point, b: Point, ratio: string, base: Pick<HTMLCanvasElement, 'width' | 'height'>): Point {
  if (ratio === 'free') return b;
  const [w, h] = ratio.split(':').map(Number);
  const across = b.x < a.x ? a.x : base.width - a.x;
  const down = b.y < a.y ? a.y : base.height - a.y;
  const extent = Math.max(Math.abs(b.x - a.x) / w, Math.abs(b.y - a.y) / h);
  const n = Math.min(Math.round(extent), Math.floor(across / w), Math.floor(down / h));
  return { x: a.x + (b.x < a.x ? -w : w) * n, y: a.y + (b.y < a.y ? -h : h) * n };
}

function textStyle(ctx: Context, mark: Drawing) {
  ctx.font = `600 ${mark.size}px system-ui, sans-serif`;
  ctx.textBaseline = 'top';
}

function selectionBox(ctx: Context, mark: Drawing) {
  if (mark.kind !== 'text') return bounds(mark);
  textStyle(ctx, mark);
  return { ...mark.points[0], width: ctx.measureText(mark.text!).width, height: mark.size };
}

export function hitTest(ctx: Context, marks: Drawing[], point: Point, tolerance: number) {
  return marks.findLast(mark => {
    // The crop encloses the whole working area. Only its own tool should grab it.
    if (mark.kind === 'crop') return false;
    const { x, y, width, height } = selectionBox(ctx, mark);
    if (point.x < x - tolerance || point.y < y - tolerance
      || point.x > x + width + tolerance || point.y > y + height + tolerance) return false;
    if (!freehand(mark.kind) && mark.kind !== 'line' && mark.kind !== 'arrow') return true;
    ctx.save();
    ctx.lineWidth = mark.size + 2 * tolerance;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    trace(ctx, mark);
    const hit = ctx.isPointInStroke(point.x, point.y);
    ctx.restore();
    return hit;
  });
}

function trace(ctx: Context, mark: Drawing) {
  const [a] = mark.points;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  for (const { x, y } of mark.points) ctx.lineTo(x, y);
}

/** Downsample only the selected area. Nearest-neighbour enlargement preserves the pixel grid.
 * A pattern lets a brush stroke use the same grid without reading pixels back to JS. */
function obscure(ctx: Context, mark: Drawing) {
  const { x, y, width, height } = bounds(mark);
  if (!width || !height) return;
  if (mark.kind === 'blur' && 'filter' in ctx) {
    const radius = mark.size / 2;
    const margin = Math.ceil(3 * radius);
    const left = Math.max(0, x - margin), top = Math.max(0, y - margin);
    const w = Math.min(ctx.canvas.width, x + width + margin) - left;
    const h = Math.min(ctx.canvas.height, y + height + margin) - top;
    ctx.rect(x, y, width, height);
    ctx.clip();
    ctx.filter = `blur(${radius}px)`;
    ctx.drawImage(ctx.canvas, left, top, w, h, left, top, w, h);
    return;
  }
  const brush = mark.kind === 'pixelBrush';
  const cell = brush ? mark.size / 4 : mark.size;
  const tile = canvas(Math.max(1, Math.round(width / cell)), Math.max(1, Math.round(height / cell)));
  const sample = tile.getContext('2d')!;
  sample.imageSmoothingQuality = 'high';
  sample.drawImage(ctx.canvas, x, y, width, height, 0, 0, tile.width, tile.height);
  ctx.imageSmoothingEnabled = mark.kind === 'blur';
  if (brush) {
    const pattern = ctx.createPattern(tile, 'no-repeat')!;
    pattern.setTransform(new DOMMatrix([width / tile.width, 0, 0, height / tile.height, x, y]));
    ctx.strokeStyle = pattern;
    trace(ctx, mark);
    ctx.stroke();
  } else {
    ctx.drawImage(tile, x, y, width, height);
  }
  tile.width = 0;
}

function paint(ctx: Context, mark: Drawing) {
  const { kind, size, color, points: [a, b] } = mark;
  ctx.save();
  ctx.lineWidth = size;
  ctx.fillStyle = ctx.strokeStyle = color;
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.beginPath();
  switch (kind) {
    case 'mosaic':
    case 'pixelBrush':
    case 'blur':
      obscure(ctx, mark);
      break;
    case 'cover': {
      // Fully opaque, snapped outwards. Fractional edge pixels must not retain source text.
      const box = bounds(mark);
      ctx.fillRect(box.x, box.y, box.width, box.height);
      break;
    }
    case 'highlight':
    case 'pen':
      if (kind === 'highlight') ctx.globalAlpha = 0.38;
      trace(ctx, mark);
      ctx.stroke();
      break;
    case 'line':
    case 'arrow': {
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      const head = kind === 'arrow' ? Math.min(4 * size, length * 0.65) : 0;
      ctx.translate(a.x, a.y);
      ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
      ctx.moveTo(0, 0);
      ctx.lineTo(length - head * 0.72, 0);
      ctx.stroke();
      if (head) {
        ctx.beginPath();
        ctx.moveTo(length, 0);
        ctx.lineTo(length - head, -head / 2);
        ctx.lineTo(length - head, head / 2);
        ctx.fill();
      }
      break;
    }
    case 'oval':
      ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, 2 * Math.PI);
      ctx.stroke();
      break;
    case 'rect':
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      break;
    case 'text':
      textStyle(ctx, mark);
      ctx.fillText(mark.text!, a.x, a.y);
      break;
    case 'number': {
      ctx.arc(a.x, a.y, size / 2, 0, 2 * Math.PI);
      ctx.fill();
      const rgb = Number.parseInt(color.slice(1), 16);
      const brightness = (rgb >> 16) * 0.299 + (rgb >> 8 & 255) * 0.587 + (rgb & 255) * 0.114;
      ctx.fillStyle = brightness > 150 ? 'black' : 'white';
      ctx.font = `bold ${size * 0.6}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(mark.text!, a.x, a.y, size * 0.83);
      break;
    }
  }
  ctx.restore();
}

/** Editor chrome is deliberately separate from the compositing path used by copy and save. */
export function drawSelection(ctx: Context, selected: Drawing | undefined, marks: Drawing[], scale: number) {
  ctx.save();
  if (marks.some(m => m.kind === 'crop')) {
    const { x, y, width, height } = cropBox(ctx.canvas, marks);
    ctx.fillStyle = 'rgba(0,0,0,0.56)';
    ctx.beginPath();
    ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.rect(x, y, width, height);
    ctx.fill('evenodd');
  }
  if (selected) {
    const { x, y, width, height } = selectionBox(ctx, selected);
    ctx.strokeStyle = 'white';
    ctx.lineWidth = scale * 2;
    ctx.strokeRect(x, y, width, height);
    ctx.strokeStyle = 'black';
    ctx.lineWidth = scale;
    ctx.setLineDash([scale * 4, scale * 4]);
    ctx.strokeRect(x, y, width, height);
    if (resizable(selected.kind)) {
      ctx.setLineDash([]);
      ctx.fillStyle = 'white';
      for (const point of selected.points) {
        ctx.beginPath();
        ctx.arc(point.x, point.y, 4 * scale, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

export function composite(ctx: Context, base: HTMLCanvasElement, marks: Drawing[]) {
  ctx.clearRect(0, 0, base.width, base.height);
  ctx.drawImage(base, 0, 0);
  // Obscure the source before filters sample neighbours, including filters drawn before a cover.
  // Replaying covers in order below also hides any earlier text and ink.
  for (const mark of marks) if (mark.kind === 'cover') paint(ctx, mark);
  for (const mark of marks) paint(ctx, mark);
}

export function flattenPage(base: HTMLCanvasElement, marks: Drawing[]) {
  if (!marks.length) return base;
  const result = canvas(base.width, base.height);
  composite(result.getContext('2d')!, base, marks);
  const { x, y, width, height } = cropBox(base, marks);
  if (width === base.width && height === base.height) return result;
  const cropped = canvas(width, height);
  cropped.getContext('2d')!.drawImage(result, x, y, width, height, 0, 0, width, height);
  result.width = 0;
  return cropped;
}
