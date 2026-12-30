import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useLingui } from '@lingui/react/macro';
import PipetteIcon from '@hugeicons/core-free-icons/PipetteIcon';
import { Slider } from 'radix-ui';
import { colorToHex, parseColor } from '@contracts';
import { IconChevronDown, icon } from '@/components/icons-base';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Input, Select } from './controls';
import { Popover, PopoverContent, PopoverTrigger } from './popover';
import { Tip } from './tooltip';

const Pipette = icon(PipetteIcon);
const EyeDropper = (globalThis as { EyeDropper?: new () => {
  open(options: { signal: AbortSignal }): Promise<{ sRGBHex: string }>;
} }).EyeDropper;

// design-rules: allow These are selectable artwork colours, independent of the app palette.
const colors = ['#222222', '#ffffff', '#ea3d39', '#ff8a32', '#ffce00', '#22ad78', '#3676ef', '#9455d9'];
const spectrum = 'linear-gradient(to right, red, yellow, lime, cyan, blue, magenta, red)';
const unit = (x: number) => Math.min(1, Math.max(0, x));
type Hsv = { h: number; s: number; v: number };

function fromHex(value: string, previous?: Hsv): Hsv {
  const [r, g, b] = parseColor(value)!;
  const maximum = Math.max(r, g, b);
  const chroma = maximum - Math.min(r, g, b);
  const sector = maximum === r ? (g - b) : maximum === g ? (b - r) + 2 * chroma : (r - g) + 4 * chroma;
  // Gray has no hue, black has no saturation. Retain the user's position on those axes.
  return {
    h: chroma ? (sector / chroma * 60 + 360) % 360 : previous?.h ?? 0,
    s: maximum ? chroma / maximum : previous?.s ?? 0,
    v: maximum / 255,
  };
}

function toHex({ h, s, v }: Hsv) {
  const channel = (offset: number) => {
    const phase = (h / 60 + offset) % 6;
    return 255 * v * (1 - s * unit(Math.min(phase, 4 - phase)));
  };
  return colorToHex([channel(5), channel(3), channel(1), 1]);
}

interface Props {
  label: string;
  /** Opaque sRGB, #rrggbb. */
  value: string;
  onChange: (value: string) => void;
  onCommit?: () => void;
  compact?: boolean;
}

function RgbFields({ label, value, onChange, onCommit }: Props) {
  const rgb = parseColor(value)!;
  const [draft, setDraft] = useState<{ index: number; text: string }>();
  return (
    <div className="grid min-w-0 flex-1 grid-cols-3 gap-1">
      {['R', 'G', 'B'].map((name, index) => (
        <Input key={name} aria-label={label + ' ' + name} placeholder={name} inputMode="numeric" autoComplete="off"
          className="px-1 text-center font-mono text-xs" value={draft?.index === index ? draft.text : rgb[index]}
          onFocus={event => event.target.select()}
          onChange={event => {
            const text = event.target.value;
            if (!/^\d{0,3}$/.test(text)) return;
            setDraft({ index, text });
            if (text && Number(text) <= 255) {
              const next = [...rgb] as [number, number, number, number];
              next[index] = Number(text);
              onChange(colorToHex(next));
            }
          }}
          onBlur={() => { setDraft(undefined); onCommit?.(); }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
        />
      ))}
    </div>
  );
}

function ColorPanel({ label, value, onChange, onCommit }: Props) {
  const { t } = useLingui();
  const [last, setLast] = useState(() => fromHex(value));
  const [draft, setDraft] = useState<string>();
  const [format, setFormat] = useState('HEX');
  const picker = useRef<AbortController | null>(null);
  useEffect(() => () => picker.current?.abort(), []);
  // Round-trip the hex value only when an outside edit changes it. Quantization would
  // otherwise make the pointer jump between shades close to black.
  const hsv = toHex(last) === value ? last : fromHex(value, last);
  const update = (next: Hsv) => {
    setLast(next);
    const hex = toHex(next);
    if (value !== hex) onChange(hex);
  };
  const choose = (hex: string) => {
    update(fromHex(hex, hsv));
    onCommit?.();
  };
  const sample = async () => {
    if (!EyeDropper) return;
    picker.current?.abort();
    const request = new AbortController();
    picker.current = request;
    try {
      const result = await new EyeDropper().open({ signal: request.signal });
      if (!request.signal.aborted) choose(result.sRGBHex);
    } catch { /* Escape cancels the system eyedropper. */ }
  };
  function point(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    update({ h: hsv.h, s: unit((event.clientX - box.left) / box.width), v: unit((box.bottom - event.clientY) / box.height) });
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 0.1 : 0.01;
    let { s, v } = hsv;
    switch (event.key) {
      case 'ArrowLeft': s -= step; break;
      case 'ArrowRight': s += step; break;
      case 'ArrowUp': v += step; break;
      case 'ArrowDown': v -= step; break;
      case 'Home': s = 0; break;
      case 'End': s = 1; break;
      default: return;
    }
    event.preventDefault();
    update({ h: hsv.h, s: unit(s), v: unit(v) });
    onCommit?.();
  }
  const saturation = Math.round(hsv.s * 100);
  const brightness = Math.round(hsv.v * 100);
  const hue = `hsl(${hsv.h} 100% 50%)`;
  const hex = value.slice(1).toUpperCase();
  return (
    <div className="flex flex-col gap-2 p-3">
      <div
        role="slider" tabIndex={0} aria-label={t`饱和度与明度`} aria-valuenow={saturation}
        aria-valuetext={t`饱和度 ${saturation}%，明度 ${brightness}%`}
        className="relative h-36 touch-none cursor-crosshair select-none rounded-control ring-1 ring-inset ring-black/10 outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-elevated"
        style={{ background: `linear-gradient(transparent, black), linear-gradient(to right, white, transparent), ${hue}` }}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          point(event);
        }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) point(event); }}
        onLostPointerCapture={() => onCommit?.()}
        onKeyDown={move}
      >
        <span aria-hidden className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-soft ring-1 ring-black/25"
          style={{ left: hsv.s * 100 + '%', top: (1 - hsv.v) * 100 + '%', backgroundColor: value }} />
      </div>
      <Slider.Root className="relative flex h-6 touch-none select-none items-center no-hover:h-11" min={0} max={360} value={[Math.round(hsv.h)]}
        onValueChange={([h]) => update({ ...hsv, h })} onValueCommit={onCommit}>
        <Slider.Track className="h-2.5 grow rounded-full ring-1 ring-inset ring-black/10" style={{ background: spectrum }} />
        <Slider.Thumb aria-label={t`色相`} className="block size-4 rounded-full border-2 border-white shadow-soft ring-1 ring-black/25 outline-none focus-visible:ring-2 focus-visible:ring-focus"
          style={{ backgroundColor: hue }} />
      </Slider.Root>
      <div className="flex items-center gap-1.5">
        <Select appearance="inline" label="HEX / RGB" value={format} onChange={setFormat}
          options={[{ value: 'HEX', label: 'HEX' }, { value: 'RGB', label: 'RGB' }]} />
        {format === 'RGB' ? (
          <RgbFields label={label} value={value} onChange={next => update(fromHex(next, hsv))} onCommit={onCommit} />
        ) : <label className="relative min-w-0 flex-1">
          <span aria-hidden className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center font-mono text-sm text-fg-3">#</span>
          <Input aria-label={label + ' HEX'} spellCheck={false} autoComplete="off" maxLength={7} className="pl-6 font-mono text-sm uppercase"
            value={draft ?? hex}
            onChange={event => {
              const next = event.target.value.trim().replace(/^#/, '');
              setDraft(next);
              if (next.length === 6 && parseColor('#' + next)) update(fromHex('#' + next, hsv));
            }}
            onBlur={() => {
              if (draft?.length === 3 && parseColor('#' + draft)) update(fromHex('#' + draft, hsv));
              setDraft(undefined);
              onCommit?.();
            }}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
          />
        </label>}
        {EyeDropper && <Tip label={t`屏幕取色`}><Button size="icon" className="no-hover:size-11" aria-label={t`屏幕取色`} onClick={sample}><Pipette /></Button></Tip>}
      </div>
      <div className="grid grid-cols-8 gap-y-1 no-hover:grid-cols-4">
        {colors.map(color => (
          <Button key={color} size="icon-sm" variant="ghost" className="justify-self-center no-hover:size-11"
            aria-label={color.toUpperCase()} aria-pressed={color === value} onClick={() => choose(color)}>
            <span className={cn('size-5 rounded-full border border-black/10 no-hover:size-7', color === value && 'ring-1 ring-fg ring-offset-2 ring-offset-elevated')}
              style={{ backgroundColor: color }} />
          </Button>
        ))}
      </div>
    </div>
  );
}

export function ColorPicker({ label, value, onChange, onCommit, compact = false }: Props) {
  const hex = value.toLowerCase();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  return (
    // After picking ink, the next pointer down belongs to the drawing surface,
    // even if the picker is still fading out.
    <Popover modal={compact && !mobile ? false : undefined} onOpenChange={open => { if (!open) onCommit?.(); }}>
      <Tip label={label} disabled={!compact}>
        <PopoverTrigger asChild>
          <Button size={compact ? 'icon-sm' : 'md'} variant="ghost" aria-label={label} aria-description={hex.toUpperCase()}
            className={compact ? 'no-hover:size-11' : 'gap-2 border border-line-strong px-2 font-mono text-xs text-fg-2 no-hover:min-h-11'}>
            <span aria-hidden className={cn('size-5 shrink-0 ring-1 ring-inset ring-fg/15', compact ? 'rounded-full' : 'rounded-piece')} style={{ backgroundColor: hex }} />
            {!compact && <>{hex.toUpperCase()}<IconChevronDown className="size-3.5 text-fg-3" /></>}
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent aria-label={label} mobileSheet align={compact ? 'center' : 'end'} className="w-64 data-[state=closed]:pointer-events-none!">
        <ColorPanel label={label} value={hex} onChange={onChange} onCommit={onCommit} />
      </PopoverContent>
    </Popover>
  );
}
