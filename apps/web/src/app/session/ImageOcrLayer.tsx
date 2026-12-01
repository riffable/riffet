import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import type { ImageOcrBox, ImageOcrLine, ImageOcrResult } from '@contracts';
import { cn } from '@/lib/utils';

function layerSelection(layer: Element | null): Selection | undefined {
  const selection = layer?.ownerDocument.getSelection();
  if (selection && !selection.isCollapsed && (layer?.contains(selection.anchorNode) || layer?.contains(selection.focusNode))) return selection;
  return undefined;
}

function clampRangeToLayer(range: Range, layer: Element): Range {
  const clamped = range.cloneRange();
  const bounds = layer.ownerDocument.createRange();
  bounds.selectNodeContents(layer);
  if (clamped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) clamped.setStart(bounds.startContainer, bounds.startOffset);
  if (clamped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) clamped.setEnd(bounds.endContainer, bounds.endOffset);
  return clamped;
}

export function getImageOcrSelection(root: ParentNode): Selection | undefined {
  return layerSelection(root.querySelector('[data-ocr-layer]'));
}

interface OcrPiece {
  text: string;
  box: ImageOcrBox;
  key: string;
  gap?: boolean;
}

/** Keep the engine's original spacing. If any text lacks a word box, use the whole line. */
function lineFragments(line: ImageOcrLine) {
  if (!line.words?.length) return [{ text: line.text, box: { ...line.box }, start: 0 }];
  const fragments = [];
  let end = 0;
  for (const word of line.words) {
    const start = line.text.indexOf(word.text, end);
    if (!word.text || start < 0 || /\S/.test(line.text.slice(end, start))) return [{ text: line.text, box: { ...line.box }, start: 0 }];
    fragments.push({ text: word.text, box: { ...word.box }, start });
    end = start + word.text.length;
  }
  return /\S/.test(line.text.slice(end)) ? [{ text: line.text, box: { ...line.box }, start: 0 }] : fragments;
}

/** Split overlapping adjacent word boxes at their midpoint and place whitespace separators in the gap. */
function linePieces(line: ImageOcrLine): OcrPiece[] {
  const fragments = lineFragments(line);
  for (let index = 1; index < fragments.length; index += 1) {
    const prev = fragments[index - 1]!;
    const curr = fragments[index]!;
    const prevRight = prev.box.x + prev.box.w;
    if (prevRight > curr.box.x) {
      const currRight = curr.box.x + curr.box.w;
      const mid = Math.min(currRight, Math.max(prev.box.x, (prevRight + curr.box.x) / 2));
      prev.box.w = Math.max(0.0001, mid - prev.box.x);
      curr.box.x = mid;
      curr.box.w = Math.max(0.0001, currRight - mid);
    }
  }
  const pieces: OcrPiece[] = [];
  let end = 0;
  for (let index = 0; index < fragments.length; index += 1) {
    const curr = fragments[index]!;
    const separator = line.text.slice(end, curr.start);
    if (separator) {
      const prev = index > 0 ? fragments[index - 1] : undefined;
      const left = prev ? prev.box.x + prev.box.w : line.box.x;
      const top = prev ? Math.min(prev.box.y, curr.box.y) : curr.box.y;
      const bottom = prev ? Math.max(prev.box.y + prev.box.h, curr.box.y + curr.box.h) : curr.box.y + curr.box.h;
      pieces.push({
        text: separator,
        box: { x: left, y: top, w: Math.max(0.0001, curr.box.x - left), h: Math.max(0.0001, bottom - top) },
        key: `sep-${end}`,
        gap: true,
      });
    }
    pieces.push({ text: curr.text, box: curr.box, key: `w-${curr.start}` });
    end = curr.start + curr.text.length;
  }
  const trailing = line.text.slice(end);
  if (trailing) {
    const last = fragments.at(-1);
    const left = last ? last.box.x + last.box.w : line.box.x + line.box.w;
    pieces.push({
      text: trailing,
      box: { x: left, y: last?.box.y ?? line.box.y, w: 0.0001, h: last?.box.h ?? line.box.h },
      key: `tail-${end}`,
      gap: true,
    });
  }
  return pieces;
}

/**
 * Font sizes follow the displayed image height via `--ocr-image-height`. Horizontal scale is fitted
 * against each span's actual DOM glyph width so CJK/Latin fallback never drifts past its box, and
 * opaque selection inside a single `opacity-35` group prevents double-alpha overlap seams.
 */
export const ImageOcrLayer = memo(function ImageOcrLayer({ result, aspectRatio, ready = true, panning = false }: {
  result: ImageOcrResult;
  aspectRatio: number;
  ready?: boolean;
  panning?: boolean;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => result.lines.map(linePieces), [result]);

  const fitSpans = useCallback(() => {
    const element = layer.current;
    if (!element) return;
    const layerWidth = element.getBoundingClientRect().width;
    if (!(layerWidth > 0)) return;
    const spans = element.querySelectorAll<HTMLSpanElement>('[data-ocr-w]');
    for (const span of spans) span.style.transform = '';
    const widths: number[] = [];
    for (const span of spans) widths.push(span.getBoundingClientRect().width);
    spans.forEach((span, index) => {
      const target = Number(span.dataset.ocrW) * layerWidth;
      const natural = widths[index]!;
      const scale = natural > 0 && target > 0 ? target / natural : 1;
      span.style.transform = `scaleX(${scale})`;
    });
  }, []);

  useLayoutEffect(() => {
    const element = layer.current;
    if (!element) return;
    const doc = element.ownerDocument;
    const copy = (event: ClipboardEvent) => {
      const selection = layerSelection(element);
      if (!selection?.rangeCount || !event.clipboardData) return;
      // Range.toString reads the literal separators between absolutely positioned fragments.
      event.clipboardData.setData('text/plain', clampRangeToLayer(selection.getRangeAt(0), element).toString());
      event.preventDefault();
    };
    doc.addEventListener('copy', copy);
    return () => {
      doc.removeEventListener('copy', copy);
      layerSelection(element)?.removeAllRanges();
    };
  }, []);

  useLayoutEffect(() => {
    if (!ready) return;
    const element = layer.current;
    if (!element) return;
    fitSpans();
    let alive = true;
    let raf = 0;
    const scheduleFit = () => {
      if (!alive || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (alive) fitSpans();
      });
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleFit);
    observer?.observe(element);
    const fonts = element.ownerDocument.fonts;
    void fonts?.ready.then(() => { if (alive) fitSpans(); });
    fonts?.addEventListener?.('loadingdone', scheduleFit);
    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      observer?.disconnect();
      fonts?.removeEventListener?.('loadingdone', scheduleFit);
    };
  }, [aspectRatio, fitSpans, lines, ready]);

  return (
    <div
      ref={layer}
      data-ocr-layer
      className={cn(
        'pointer-events-none absolute inset-0 overflow-clip font-sans font-normal text-transparent opacity-35',
        panning ? 'select-none' : 'select-text',
      )}
    >
      {lines.map((pieces, lineIndex) => (
        <Fragment key={lineIndex}>
          {lineIndex > 0 ? (
            <span aria-hidden className="pointer-events-none absolute left-0 top-0 size-0 overflow-hidden whitespace-pre">
              {'\n'}
            </span>
          ) : null}
          {pieces.map(({ text, box, key, gap }) => (
            <span
              key={key}
              data-ocr-text={gap ? undefined : ''}
              data-ocr-w={box.w}
              dir="auto"
              className={cn(
                'absolute w-max origin-left whitespace-pre leading-none selection:bg-accent selection:text-transparent',
                !panning && !gap ? 'pointer-events-auto cursor-text select-text' : 'pointer-events-none',
              )}
              style={{
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                fontSize: `calc(var(--ocr-image-height) * ${box.h})`,
              }}
            >
              {text}
            </span>
          ))}
        </Fragment>
      ))}
    </div>
  );
});
