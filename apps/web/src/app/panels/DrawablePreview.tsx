import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconImage, IconLayers, IconZoomIn, IconZoomOut } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge, EmptyState, Segmented, Select } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { registerCache } from '@/lib/cache-registry';
import { cn } from '@/lib/utils';
import { ZoomPanImage } from '../session/ZoomPanImage';
import { extractAndroidColorRefs, renderAndroidDrawableSvg, type AndroidDrawableKind } from './androidDrawable';

const MAX_COLOR_REFS_PER_FILE = 16;
const COLOR_CACHE_MAX = 128;
// perf-rules: allow bounded 128-entry LRU cache of resolved Android @color/* hex values per project
const resolvedColorCache = new Map<string, string | null>();

function getCachedColor(key: string): string | null | undefined {
  if (!resolvedColorCache.has(key)) return undefined;
  const val = resolvedColorCache.get(key)!;
  resolvedColorCache.delete(key);
  resolvedColorCache.set(key, val);
  return val;
}

function putCachedColor(key: string, value: string | null): void {
  resolvedColorCache.delete(key);
  resolvedColorCache.set(key, value);
  if (resolvedColorCache.size > COLOR_CACHE_MAX) {
    const oldest = resolvedColorCache.keys().next().value;
    if (oldest !== undefined) resolvedColorCache.delete(oldest);
  }
}

registerCache('studio-drawable-colors', {
  size: () => resolvedColorCache.size,
  limit: COLOR_CACHE_MAX,
  clear: () => resolvedColorCache.clear(),
  trim: () => resolvedColorCache.clear(),
});

/** Extracts a color literal or chained `@color/...` from a `<color>` or `<item type="color">` XML line. */
function extractColorValueFromXmlLine(line: string): string | undefined {
  const match = />([^<]+)</.exec(line);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  if (/^#[\da-fA-F]{3,8}$/.test(raw) || raw.startsWith('@color/') || raw.startsWith('@android:color/')) return raw;
  return undefined;
}

async function resolveColorRef(
  projectId: string,
  fromPath: string,
  ref: { ref: string; name: string; line: number; column: number },
  signal: AbortSignal,
  depth = 0,
): Promise<string | null | undefined> {
  const cacheKey = `${projectId}\0${ref.ref}`;
  const cached = getCachedColor(cacheKey);
  if (cached !== undefined) return cached;
  if (depth > 2) return null;
  try {
    const { locations } = await api.definition(projectId, { path: fromPath, line: ref.line, column: ref.column, word: ref.name }, signal);
    if (signal.aborted) return undefined;
    let transientFailure = false;
    for (const loc of locations) {
      let value = extractColorValueFromXmlLine(loc.text);
      if (!value && loc.path.endsWith('.xml')) {
        const preview = await api.preview(projectId, loc.path);
        if (signal.aborted) return undefined;
        const lines = preview.content.split('\n');
        const snippet = lines.slice(Math.max(0, loc.line - 1), loc.line + 2).join(' ');
        value = extractColorValueFromXmlLine(snippet);
      }
      if (!value) continue;
      if (value.startsWith('@color/') && depth < 2) {
        const nextName = value.slice('@color/'.length);
        const col = loc.text.indexOf(nextName);
        const chained = await resolveColorRef(
          projectId,
          loc.path,
          { ref: value, name: nextName, line: loc.line, column: col >= 0 ? col + 1 : 1 },
          signal,
          depth + 1,
        );
        if (typeof chained === 'string') {
          putCachedColor(cacheKey, chained);
          return chained;
        }
        if (chained === undefined) transientFailure = true;
        continue;
      }
      putCachedColor(cacheKey, value);
      return value;
    }
    if (!signal.aborted && !transientFailure) putCachedColor(cacheKey, null);
    return transientFailure ? undefined : null;
  } catch {
    // Transient failure (network/index not ready/abort): fall back to placeholder without caching null.
    return undefined;
  }
}

type CanvasBackdrop = 'checker' | 'light' | 'dark';
type ZoomPreset = 'fit' | '50' | '100' | '200' | '400';

const NUMERIC_ZOOMS: readonly Exclude<ZoomPreset, 'fit'>[] = ['50', '100', '200', '400'];
const FIT_MAX_EDGE = 224;

const BACKDROP_STYLES: Record<CanvasBackdrop, CSSProperties> = {
  checker: {
    backgroundImage:
      'linear-gradient(45deg, rgba(128, 128, 128, 0.14) 25%, transparent 25%), ' +
      'linear-gradient(-45deg, rgba(128, 128, 128, 0.14) 25%, transparent 25%), ' +
      'linear-gradient(45deg, transparent 75%, rgba(128, 128, 128, 0.14) 75%), ' +
      'linear-gradient(-45deg, transparent 75%, rgba(128, 128, 128, 0.14) 75%)',
    backgroundSize: '16px 16px',
    backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
  },
  light: { backgroundColor: 'rgb(250, 250, 250)' },
  dark: { backgroundColor: 'rgb(24, 24, 27)' },
};

export type DrawablePreviewProps =
  | {
    kind: 'xml';
    xml: string;
    path: string;
    projectId?: string;
    className?: string;
  }
  | {
    kind: 'nine-patch';
    src: string;
    name: string;
    onError?: () => void;
    className?: string;
  };

function formatStateLabel(stateAttr: string): string {
  return stateAttr.startsWith('state_') ? stateAttr.slice('state_'.length) : stateAttr;
}

/**
 * Interactive preview canvas for Android XML Drawables (`<vector>`, `<shape>`, `<selector>`,
 * `<layer-list>`, `<inset>`, `<ripple>`) and `.9.png` nine-patch images.
 */
export function DrawablePreview(props: DrawablePreviewProps) {
  const { t } = useLingui();
  const [backdrop, setBackdrop] = useState<CanvasBackdrop>('checker');
  const [zoom, setZoom] = useState<ZoomPreset>('fit');
  const [stateOwner, setStateOwner] = useState<string>(props.kind === 'xml' ? props.path : props.src);
  const [selectorStates, setSelectorStates] = useState<Record<string, boolean>>({});
  const [ninePatchSize, setNinePatchSize] = useState<{ w: number; h: number } | undefined>(undefined);

  const currentOwner = props.kind === 'xml' ? props.path : props.src;
  if (stateOwner !== currentOwner) {
    setStateOwner(currentOwner);
    setSelectorStates({});
    setNinePatchSize(undefined);
  }

  const xmlSource = props.kind === 'xml' ? props.xml : undefined;
  const xmlPath = props.kind === 'xml' ? props.path : undefined;
  const projectId = props.kind === 'xml' ? props.projectId : undefined;
  const colorRefs = useMemo(
    () => (xmlSource !== undefined ? extractAndroidColorRefs(xmlSource).slice(0, MAX_COLOR_REFS_PER_FILE) : []),
    [xmlSource],
  );
  const colorRefKey = useMemo(
    () => `${projectId ?? ''}\0${xmlPath ?? ''}\0${colorRefs.map((item) => `${item.ref}@${item.line}:${item.column}`).join('|')}`,
    [projectId, xmlPath, colorRefs],
  );
  const [resolvedColors, setResolvedColors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!projectId || !xmlPath || !colorRefs.length) {
      setResolvedColors({});
      return;
    }
    const immediate: Record<string, string> = {};
    const pending: typeof colorRefs = [];
    for (const ref of colorRefs) {
      const cached = getCachedColor(`${projectId}\0${ref.ref}`);
      if (typeof cached === 'string') immediate[ref.ref] = cached;
      else if (cached === undefined) pending.push(ref);
    }
    setResolvedColors(immediate);
    if (!pending.length) return;
    const controller = new AbortController();
    void Promise.all(pending.map(async (ref) => {
      const color = await resolveColorRef(projectId, xmlPath, ref, controller.signal);
      return color ? [ref.ref, color] as const : undefined;
    })).then((entries) => {
      if (controller.signal.aborted) return;
      const merged = { ...immediate };
      let changed = false;
      for (const entry of entries) {
        if (entry) {
          merged[entry[0]] = entry[1];
          changed = true;
        }
      }
      if (changed) setResolvedColors(merged);
    });
    return () => controller.abort();
  }, [colorRefKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const unresolvedColor = backdrop === 'dark' ? '#e4e4e7' : '#3f3f46';
  const rendered = useMemo(
    () => (xmlSource !== undefined
      ? renderAndroidDrawableSvg(xmlSource, { states: selectorStates, colorMap: resolvedColors, unresolvedColor })
      : undefined),
    [xmlSource, selectorStates, resolvedColors, unresolvedColor],
  );

  const backdropOptions = useMemo(
    () => [
      { value: 'checker' as const, label: t`棋盘格` },
      { value: 'light' as const, label: t`浅色` },
      { value: 'dark' as const, label: t`深色` },
    ],
    [t],
  );

  const zoomOptions = useMemo(
    () => [
      { value: 'fit' as const, label: t`自适应` },
      { value: '50' as const, label: '50%' },
      { value: '100' as const, label: '100%' },
      { value: '200' as const, label: '200%' },
      { value: '400' as const, label: '400%' },
    ],
    [t],
  );

  const kindBadgeLabel = (kind: AndroidDrawableKind): string => {
    switch (kind) {
      case 'vector': return 'Vector';
      case 'shape': return 'Shape';
      case 'selector': return 'Selector';
      case 'layer-list': return 'Layer-list';
      case 'inset': return 'Inset';
      case 'ripple': return 'Ripple';
      default: return t`未支持`;
    }
  };

  const stepZoom = (delta: -1 | 1) => {
    setZoom((current) => {
      if (current === 'fit') return delta < 0 ? '100' : '200';
      const index = NUMERIC_ZOOMS.indexOf(current);
      const nextIndex = Math.min(NUMERIC_ZOOMS.length - 1, Math.max(0, index + delta));
      return NUMERIC_ZOOMS[nextIndex]!;
    });
  };

  const badgeText = props.kind === 'nine-patch' ? '9-Patch' : rendered ? kindBadgeLabel(rendered.kind) : 'Drawable';

  const sizeSummary = useMemo(() => {
    if (props.kind === 'nine-patch') {
      return ninePatchSize ? `${ninePatchSize.w} × ${ninePatchSize.h} px` : undefined;
    }
    if (!rendered) return undefined;
    const parts: string[] = [];
    if (rendered.widthLabel && rendered.heightLabel) {
      parts.push(`${rendered.widthLabel} × ${rendered.heightLabel}`);
    }
    if (rendered.viewport) {
      const vp = `${rendered.viewport.width} × ${rendered.viewport.height}`;
      if (!rendered.widthLabel || !rendered.heightLabel || `${rendered.widthLabel} × ${rendered.heightLabel}` !== `${rendered.viewport.width}dp × ${rendered.viewport.height}dp`) {
        parts.push(t`视口 ${vp}`);
      }
    }
    return parts.join(' · ') || undefined;
  }, [props.kind, ninePatchSize, rendered, t]);

  const svgDataUrl = useMemo(
    () => (rendered?.svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rendered.svg)}` : undefined),
    [rendered?.svg],
  );

  const svgDisplaySize = useMemo(() => {
    if (!rendered?.viewport) return undefined;
    const vpW = Math.max(1, rendered.viewport.width);
    const vpH = Math.max(1, rendered.viewport.height);
    if (zoom === 'fit') {
      const scale = Math.min(FIT_MAX_EDGE / vpW, FIT_MAX_EDGE / vpH);
      return { width: Math.max(1, Math.round(vpW * scale)), height: Math.max(1, Math.round(vpH * scale)) };
    }
    const factor = Number(zoom) / 100;
    return { width: Math.max(1, Math.round(vpW * factor)), height: Math.max(1, Math.round(vpH * factor)) };
  }, [rendered?.viewport, zoom]);

  const availableStates = rendered?.kind === 'selector' ? rendered.availableStates : undefined;
  const unresolvedRefs = rendered?.unresolvedRefs;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col overflow-hidden bg-bg', props.className)}>
      <div className="flex shrink-0 flex-wrap items-center gap-2 edge-b bg-surface px-3 py-1.5">
        <Badge tone={props.kind === 'nine-patch' ? 'accent' : rendered?.kind === 'unsupported' ? 'warning' : 'neutral'}>
          {props.kind === 'nine-patch' ? <IconImage /> : <IconLayers />}
          {badgeText}
        </Badge>
        {sizeSummary && (
          <span className="truncate font-mono text-2xs text-fg-3 tabular-nums">{sizeSummary}</span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Segmented<CanvasBackdrop>
            size="xs"
            value={backdrop}
            onChange={setBackdrop}
            options={backdropOptions}
            ariaLabel={t`预览背景`}
          />
          {props.kind === 'xml' && (
            <div className="flex items-center gap-0.5">
              <Tip label={t`缩小`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`缩小`}
                  disabled={zoom === '50'}
                  onClick={() => stepZoom(-1)}
                >
                  <IconZoomOut />
                </Button>
              </Tip>
              <Select<ZoomPreset>
                appearance="inline"
                label={t`缩放比例`}
                value={zoom}
                options={zoomOptions}
                onChange={setZoom}
              />
              <Tip label={t`放大`}>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`放大`}
                  disabled={zoom === '400'}
                  onClick={() => stepZoom(1)}
                >
                  <IconZoomIn />
                </Button>
              </Tip>
            </div>
          )}
        </div>
      </div>

      {availableStates && availableStates.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 edge-b bg-subtle/40 px-3 py-1.5 text-xs text-fg-2">
          <span className="font-medium text-fg-3"><Trans context="drawable-selector-states">状态</Trans></span>
          {availableStates.map((stateAttr) => {
            const checked = Object.hasOwn(selectorStates, stateAttr)
              ? Boolean(selectorStates[stateAttr])
              : stateAttr === 'state_enabled';
            return (
              <label key={stateAttr} className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(next) => {
                    setSelectorStates((current) => ({ ...current, [stateAttr]: next === true }));
                  }}
                />
                <span className="font-mono text-xs">{formatStateLabel(stateAttr)}</span>
              </label>
            );
          })}
        </div>
      )}

      {unresolvedRefs && unresolvedRefs.length > 0 && (
        <Notice tone="warning" className="mx-3 mt-2 shrink-0 py-1.5 text-xs">
          <Trans>外部资源无法本地解析：</Trans>{' '}
          <span className="font-mono">{unresolvedRefs.join(', ')}</span>
        </Notice>
      )}

      {props.kind === 'nine-patch' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" style={BACKDROP_STYLES[backdrop]}>
          <ZoomPanImage
            src={props.src}
            alt={props.name}
            className="min-h-0 flex-1"
            onImageLoad={setNinePatchSize}
            onError={props.onError}
          />
        </div>
      ) : svgDataUrl && svgDisplaySize ? (
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-6" style={BACKDROP_STYLES[backdrop]}>
          <img
            src={svgDataUrl}
            alt={props.path.split('/').at(-1) ?? props.path}
            draggable={false}
            className={cn(zoom === 'fit' ? 'max-h-full max-w-full object-contain' : 'max-w-none shrink-0')}
            style={{ width: svgDisplaySize.width, height: svgDisplaySize.height }}
          />
        </div>
      ) : (
        <EmptyState
          className="flex-1"
          icon={<IconLayers />}
          title={t`无法预览该 Drawable`}
          description={rendered?.warning}
        />
      )}
    </div>
  );
}
