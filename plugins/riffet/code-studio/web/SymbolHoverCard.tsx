import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CodeLocation, FilePreview } from '@contracts';
import { usePluginHost, type CodeSymbolAt } from '@riffet/plugin-web';
import { cn } from './cn';
import { dirName, fileName, type CodeApi } from './data';
import type { Messages } from './messages';
import type { Place } from './SearchDialog';

const FILE_PREVIEW_CACHE_MAX = 20;
const HOVER_DISMISS_MS = 160;
const SNIPPET_LINES = 8;
const MAX_VECTOR_PATHS = 40;
const VIEWPORT_MARGIN = 12;

// perf-rules: allow bounded 20-entry LRU cache for hover and peek file previews
const filePreviewCache = new Map<string, FilePreview>();
const apiTokens = new WeakMap<CodeApi, number>();
let nextApiToken = 1;

function tokenOf(api: CodeApi): number {
  let token = apiTokens.get(api);
  if (token === undefined) {
    token = nextApiToken++;
    apiTokens.set(api, token);
  }
  return token;
}

/** Reads a file preview through a small bounded LRU cache shared by hover cards and definition peeks. */
export async function readFilePreview(api: CodeApi, path: string, signal?: AbortSignal, scopeKey?: string): Promise<FilePreview> {
  const key = `${scopeKey ?? tokenOf(api)}\0${path}`;
  const cached = filePreviewCache.get(key);
  if (cached) {
    filePreviewCache.delete(key);
    filePreviewCache.set(key, cached);
    return cached;
  }
  const loaded = await api.file(path, signal);
  filePreviewCache.set(key, loaded);
  if (filePreviewCache.size > FILE_PREVIEW_CACHE_MAX) {
    const oldest = filePreviewCache.keys().next().value;
    if (oldest !== undefined) filePreviewCache.delete(oldest);
  }
  return loaded;
}

/** Clears the shared file preview cache (called on saves and HEAD changes). */
export function clearHoverPreviewCache(): void {
  filePreviewCache.clear();
}

/** Converts Android hex literals (`#RGB`, `#ARGB`, `#RRGGBB`, `#AARRGGBB`) into valid CSS color strings. */
function androidHexToCss(raw: string): string | undefined {
  const value = raw.trim();
  if (/^#[\da-fA-F]{3}$/.test(value) || /^#[\da-fA-F]{6}$/.test(value)) return value;
  if (/^#[\da-fA-F]{4}$/.test(value)) return `#${value.slice(2)}${value[1]}`;
  if (/^#[\da-fA-F]{8}$/.test(value)) return `#${value.slice(3)}${value.slice(1, 3)}`;
  return undefined;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

interface VectorPath {
  d: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: string;
  fillOpacity?: string;
}

type AndroidResourcePreview =
  | { kind: 'vector'; viewportWidth: number; viewportHeight: number; paths: VectorPath[] }
  | { kind: 'color'; name?: string; raw: string; css: string }
  | { kind: 'value'; tag: string; name: string; value: string }
  | { kind: 'shape'; shape?: string; solid?: { raw: string; css: string }; radius?: string; stroke?: { width?: string; raw?: string; css?: string } }
  | { kind: 'selector'; itemCount: number; states: string[] };

const attr = (source: string, name: string): string | undefined => {
  const match = new RegExp(`(?:android:)?${name}\\s*=\\s*"([^"]*)"`).exec(source);
  return match?.[1];
};

function parseAndroidXmlPreview(content: string, targetLine: number): AndroidResourcePreview | undefined {
  const lines = content.split(/\r?\n/);
  const around = lines.slice(Math.max(0, targetLine - 2), Math.min(lines.length, targetLine + 3)).join('\n');

  // Targeted <color name="...">value</color>
  const colorTag = /<color\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>\s*([^<\s]+)\s*<\/color>/.exec(around);
  if (colorTag) {
    const css = androidHexToCss(colorTag[2]!);
    if (css) return { kind: 'color', name: colorTag[1]!, raw: colorTag[2]!, css };
  }

  // Targeted <string>, <dimen>, <integer>, <bool>
  const valueTag = /<(string|dimen|integer|bool)\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/\1>/.exec(around);
  if (valueTag) {
    return { kind: 'value', tag: valueTag[1]!, name: valueTag[2]!, value: valueTag[3]!.trim() };
  }

  // <vector> drawable -> mini SVG
  const vectorHeader = /<vector\b([^>]*)>/.exec(content);
  if (vectorHeader) {
    const rawVw = Number(attr(vectorHeader[1]!, 'viewportWidth'));
    const rawVh = Number(attr(vectorHeader[1]!, 'viewportHeight'));
    const vw = Number.isFinite(rawVw) && rawVw > 0 ? rawVw : 24;
    const vh = Number.isFinite(rawVh) && rawVh > 0 ? rawVh : 24;
    const paths: VectorPath[] = [];
    const pathPattern = /<path\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = pathPattern.exec(content)) !== null && paths.length < MAX_VECTOR_PATHS) {
      const attrs = match[1]!;
      const d = attr(attrs, 'pathData');
      if (!d) continue;
      const rawFill = attr(attrs, 'fillColor');
      const rawStroke = attr(attrs, 'strokeColor');
      const strokeWidth = attr(attrs, 'strokeWidth');
      const fillAlpha = attr(attrs, 'fillAlpha');
      const fill = rawFill ? (androidHexToCss(rawFill) ?? 'currentColor') : 'currentColor';
      const stroke = rawStroke ? (androidHexToCss(rawStroke) ?? 'currentColor') : undefined;
      paths.push({
        d,
        fill,
        ...(stroke ? { stroke } : {}),
        ...(strokeWidth ? { strokeWidth } : {}),
        ...(fillAlpha ? { fillOpacity: fillAlpha } : {}),
      });
    }
    if (paths.length) return { kind: 'vector', viewportWidth: vw, viewportHeight: vh, paths };
  }

  // <shape> drawable
  const shapeHeader = /<shape\b([^>]*)>/.exec(content);
  if (shapeHeader) {
    const shape = attr(shapeHeader[1]!, 'shape');
    const solidTag = /<solid\b([^>]*)\/?>/.exec(content);
    const solidRaw = solidTag ? attr(solidTag[1]!, 'color') : undefined;
    const solidCss = solidRaw ? androidHexToCss(solidRaw) : undefined;
    const cornersTag = /<corners\b([^>]*)\/?>/.exec(content);
    const radius = cornersTag ? attr(cornersTag[1]!, 'radius') : undefined;
    const strokeTag = /<stroke\b([^>]*)\/?>/.exec(content);
    const strokeWidth = strokeTag ? attr(strokeTag[1]!, 'width') : undefined;
    const strokeRaw = strokeTag ? attr(strokeTag[1]!, 'color') : undefined;
    const strokeCss = strokeRaw ? androidHexToCss(strokeRaw) : undefined;
    return {
      kind: 'shape',
      ...(shape ? { shape } : {}),
      ...(solidRaw && solidCss ? { solid: { raw: solidRaw, css: solidCss } } : {}),
      ...(radius ? { radius } : {}),
      ...(strokeWidth || strokeRaw ? { stroke: { ...(strokeWidth ? { width: strokeWidth } : {}), ...(strokeRaw ? { raw: strokeRaw } : {}), ...(strokeCss ? { css: strokeCss } : {}) } } : {}),
    };
  }

  // <selector> drawable
  if (/<selector\b/.test(content)) {
    const items = content.match(/<item\b[^>]*>/g) ?? [];
    const states = new Set<string>();
    for (const item of items) {
      const stateMatches = item.matchAll(/android:state_(\w+)\s*=\s*"true"/g);
      for (const state of stateMatches) states.add(state[1]!);
    }
    if (items.length) return { kind: 'selector', itemCount: items.length, states: [...states].slice(0, 6) };
  }

  // Fallback: inline solid/color hex near target line
  const hex = /#(?:[\da-fA-F]{8}|[\da-fA-F]{6}|[\da-fA-F]{3})\b/.exec(around);
  if (hex) {
    const css = androidHexToCss(hex[0]!);
    if (css) return { kind: 'color', raw: hex[0]!, css };
  }
  return undefined;
}

export interface SymbolHoverCardProps {
  api: CodeApi;
  projectId: string;
  path: string;
  at: CodeSymbolAt;
  point: { x: number; y: number };
  messages: Messages;
  onJump(place: Place): void;
  onClose(): void;
  onHoverEnter?(): void;
  onHoverLeave?(): void;
}

interface HoverState {
  loading: boolean;
  locations: CodeLocation[];
  file?: FilePreview;
  error?: boolean;
}

/**
 * Cmd/Ctrl + Hover quick declaration card: resolves the hovered identifier's first declaration,
 * previews its source lines or Android resource (vector SVG, color swatch, string/dimen, shape/selector),
 * and stays open while the pointer rests on the card.
 */
export function SymbolHoverCard({ api, projectId, path, at, point, messages: m, onJump, onClose, onHoverEnter, onHoverLeave }: SymbolHoverCardProps) {
  const { ui } = usePluginHost();
  const ArrowUpRight = ui.icon('arrow-up-right');
  const cardRef = useRef<HTMLDivElement>(null);
  const dismissTimer = useRef<number | undefined>(undefined);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: point.x, top: point.y + 18 });
  const [state, setState] = useState<HoverState>({ loading: true, locations: [] });

  useEffect(() => {
    const controller = new AbortController();
    setState({ loading: true, locations: [] });
    api.definition({ path, ...at }, controller.signal).then(async ({ locations }) => {
      if (controller.signal.aborted) return;
      if (!locations.length) {
        setState({ loading: false, locations: [] });
        return;
      }
      const first = locations[0]!;
      try {
        const file = await readFilePreview(api, first.path, controller.signal, projectId);
        if (!controller.signal.aborted) setState({ loading: false, locations, file });
      } catch {
        if (!controller.signal.aborted) setState({ loading: false, locations });
      }
    }, () => {
      if (!controller.signal.aborted) setState({ loading: false, locations: [], error: true });
    });
    return () => controller.abort();
  }, [api, projectId, path, at.word, at.line, at.column]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (dismissTimer.current !== undefined) window.clearTimeout(dismissTimer.current);
    };
  }, [onClose]);

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = point.x;
    if (left + rect.width > vw - VIEWPORT_MARGIN) left = Math.max(VIEWPORT_MARGIN, vw - rect.width - VIEWPORT_MARGIN);
    if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;
    let top = point.y + 18;
    if (top + rect.height > vh - VIEWPORT_MARGIN) {
      const above = point.y - rect.height - 10;
      top = above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, vh - rect.height - VIEWPORT_MARGIN);
    }
    setPos({ left, top });
  }, [point.x, point.y, state.loading, state.locations.length, state.file?.path]);

  const cancelDismiss = () => {
    if (dismissTimer.current !== undefined) {
      window.clearTimeout(dismissTimer.current);
      dismissTimer.current = undefined;
    }
  };
  const scheduleDismiss = () => {
    cancelDismiss();
    dismissTimer.current = window.setTimeout(onClose, HOVER_DISMISS_MS);
  };

  const handleMouseEnter = () => {
    cancelDismiss();
    onHoverEnter?.();
  };
  const handleMouseLeave = () => {
    if (onHoverLeave) onHoverLeave();
    else scheduleDismiss();
  };

  const first = state.locations[0];
  const extraCount = Math.max(0, state.locations.length - 1);
  const xmlPreview = first && state.file && !state.file.binary && first.path.toLowerCase().endsWith('.xml')
    ? parseAndroidXmlPreview(state.file.content, first.line)
    : undefined;
  const snippetLines = first && state.file && !state.file.binary && !state.file.image
    ? state.file.content.split(/\r?\n/).slice(Math.max(0, first.line - 1), Math.max(0, first.line - 1) + SNIPPET_LINES)
    : undefined;

  const jumpToFirst = () => {
    if (!first) return;
    onJump({ path: first.path, line: first.line, column: first.column });
    onClose();
  };

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={m.hover.goToDef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-(--z-menu) w-96 max-w-[calc(100vw-24px)] overflow-hidden rounded-menu bg-popover text-fg shadow-pop"
    >
      {state.loading ? (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-fg-3">
          <ui.Spinner className="size-3" />
          <span>{m.hover.loading}</span>
        </div>
      ) : !first ? (
        <div className="px-3 py-2 text-xs text-fg-3">{m.hover.noDef}</div>
      ) : (
        <div className="flex flex-col">
          <button
            type="button"
            onClick={jumpToFirst}
            className="flex items-center gap-1.5 edge-b px-3 py-1.5 text-left text-xs transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
          >
            {ui.FileIcon && <ui.FileIcon name={fileName(first.path)} className="size-3.5 shrink-0" />}
            <span className="shrink-0 font-medium text-fg">{fileName(first.path)}:{first.line}</span>
            <span className="min-w-0 flex-1 truncate text-fg-4">{dirName(first.path)}</span>
            {extraCount > 0 && (
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-2xs tabular-nums text-fg-3">{m.hover.moreDefs(extraCount)}</span>
            )}
            <ArrowUpRight className="size-3.5 shrink-0 text-fg-3" />
          </button>

          {state.file?.image && (
            <div className="flex items-center gap-3 px-3 py-2.5 text-xs">
              <div className="grid size-10 shrink-0 place-items-center rounded bg-subtle text-fg-3">
                {ui.FileIcon && <ui.FileIcon name={fileName(first.path)} className="size-5" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-fg">{fileName(first.path)}</div>
                <div className="truncate text-fg-3">{state.file.image.mimeType} · {formatBytes(state.file.size)}</div>
              </div>
            </div>
          )}

          {xmlPreview && (
            <div className={cn('flex items-center gap-3 px-3 py-2 text-xs', snippetLines?.length && 'edge-b')}>
              {xmlPreview.kind === 'vector' && (
                <>
                  <div className="grid size-10 shrink-0 place-items-center rounded bg-subtle p-1 text-fg">
                    <svg viewBox={`0 0 ${xmlPreview.viewportWidth} ${xmlPreview.viewportHeight}`} className="size-8">
                      {xmlPreview.paths.map((item, idx) => (
                        <path
                          key={idx}
                          d={item.d}
                          fill={item.fill}
                          stroke={item.stroke}
                          strokeWidth={item.strokeWidth}
                          fillOpacity={item.fillOpacity}
                        />
                      ))}
                    </svg>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-fg">Vector Drawable</div>
                    <div className="font-mono text-2xs text-fg-3">{xmlPreview.viewportWidth}×{xmlPreview.viewportHeight} · {xmlPreview.paths.length} path{xmlPreview.paths.length === 1 ? '' : 's'}</div>
                  </div>
                </>
              )}
              {xmlPreview.kind === 'color' && (
                <>
                  <span className="size-7 shrink-0 rounded border border-line" style={{ backgroundColor: xmlPreview.css }} aria-hidden />
                  <div className="min-w-0 flex-1">
                    {xmlPreview.name && <div className="truncate font-medium text-fg">{xmlPreview.name}</div>}
                    <div className="font-mono text-fg-2">{xmlPreview.raw}</div>
                  </div>
                </>
              )}
              {xmlPreview.kind === 'value' && (
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-muted px-1 py-0.5 font-mono text-2xs text-fg-3">{xmlPreview.tag}</span>
                    <span className="truncate font-medium text-fg">{xmlPreview.name}</span>
                  </div>
                  <div className="mt-1 break-words font-mono text-fg-2">{xmlPreview.value}</div>
                </div>
              )}
              {xmlPreview.kind === 'shape' && (
                <>
                  {xmlPreview.solid && <span className="size-7 shrink-0 rounded border border-line" style={{ backgroundColor: xmlPreview.solid.css }} aria-hidden />}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-medium text-fg">Shape{xmlPreview.shape ? ` (${xmlPreview.shape})` : ''}</div>
                    <div className="flex flex-wrap gap-2 font-mono text-2xs text-fg-3">
                      {xmlPreview.solid && <span>solid {xmlPreview.solid.raw}</span>}
                      {xmlPreview.radius && <span>radius {xmlPreview.radius}</span>}
                      {xmlPreview.stroke?.width && <span>stroke {xmlPreview.stroke.width}{xmlPreview.stroke.raw ? ` ${xmlPreview.stroke.raw}` : ''}</span>}
                    </div>
                  </div>
                </>
              )}
              {xmlPreview.kind === 'selector' && (
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg">Selector ({xmlPreview.itemCount} item{xmlPreview.itemCount === 1 ? '' : 's'})</div>
                  {xmlPreview.states.length > 0 && (
                    <div className="mt-0.5 truncate font-mono text-2xs text-fg-3">{xmlPreview.states.join(', ')}</div>
                  )}
                </div>
              )}
            </div>
          )}

          {snippetLines && snippetLines.length > 0 && (
            <div className="max-h-48 overflow-auto bg-subtle/40 px-2 py-1.5 font-mono text-2xs leading-relaxed">
              {snippetLines.map((text, offset) => {
                const lineNo = first.line + offset;
                return (
                  <div key={lineNo} className={cn('flex gap-2 rounded px-1', offset === 0 && 'bg-accent-soft/60 text-fg')}>
                    <span className="w-8 shrink-0 select-none text-right tabular-nums text-fg-4">{lineNo}</span>
                    <span className="min-w-0 whitespace-pre text-fg-2">{text}</span>
                  </div>
                );
              })}
            </div>
          )}

          {!snippetLines && !state.file?.image && first.text && (
            <div className="bg-subtle/40 px-3 py-2 font-mono text-2xs text-fg-2">
              <span className="truncate whitespace-pre">{first.text.trim()}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
