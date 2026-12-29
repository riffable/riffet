import { PROSE_BUDGET } from '@contracts';
import { readStored, writeStored } from '@/lib/utils';

export const META = ['title', 'agent', 'model', 'project', 'date'] as const;
export type Meta = typeof META[number];
export const themes = ['paper', 'white', 'book', 'slate', 'dawn', 'blue', 'ink', 'terminal', 'transparent', 'theme'] as const;
export const ratios = ['1:1', '3:4', '4:5', '9:16', '4:3', '16:9'] as const;
const faces = ['sans', 'serif', 'mono'] as const;
const measures = ['auto', 'narrow', 'wide', 'extra'] as const;
const sizes = ['long', ...ratios, 'custom'] as const;
export type Layout = typeof defaults;
export const defaults = {
  theme: 'paper' as typeof themes[number], font: 'sans' as typeof faces[number], width: 'auto' as typeof measures[number],
  ratio: 'long' as typeof sizes[number], pixels: 1080, height: 1440,
  meta: { title: true, agent: true, model: true, project: true, date: true },
  typeSize: 16, leading: 1.8, paragraph: 0.95, margin: 20, padding: 36, radius: 16,
  shadow: true, logo: true, pageNumber: true, language: false, numbers: false, striped: false, indent: false, justify: false,
  background: '', accent: '',
};
const key = 'riffet.shareImage';
const presetKey = key + '.preset';
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function readLayout(preset = false): Layout {
  let saved;
  try { saved = JSON.parse(readStored(preset ? presetKey : key)); } catch { return defaults; }
  if (!saved || typeof saved !== 'object') return defaults;
  const layout = { ...defaults, meta: { ...defaults.meta } };
  for (const field of META) layout.meta[field] = typeof saved.meta?.[field] === 'boolean' ? saved.meta[field] : saved.source !== false;
  for (const [name, initial] of Object.entries(layout)) {
    if (typeof initial === 'boolean' && typeof saved[name] === 'boolean') Object.assign(layout, { [name]: saved[name] });
  }
  for (const [name, choices] of Object.entries({ theme: themes, font: faces, width: measures, ratio: sizes })) {
    if ((choices as readonly string[]).includes(saved[name])) Object.assign(layout, { [name]: saved[name] });
  }
  for (const [name, [min, max]] of Object.entries(ranges)) {
    if (Number.isFinite(saved[name])) {
      const n = name === 'pixels' || name === 'height' ? Math.round(saved[name]) : saved[name];
      Object.assign(layout, { [name]: clamp(n, min, max) });
    }
  }
  for (const color of ['background', 'accent'] as const) if (/^#[\da-f]{6}$/i.test(saved[color])) layout[color] = saved[color];
  return layout;
}

export const ranges = {
  typeSize: [12, 26, 1], leading: [1.3, 2.2, 0.05], paragraph: [0.25, 2, 0.05],
  margin: [0, 56, 1], padding: [12, 64, 1], radius: [0, 40, 1],
  pixels: [320, 4096, 1], height: [160, PROSE_BUDGET.shareMaxPixelsTall, 1],
} as const;
export const saveLayout = (value: Layout, preset = false) => writeStored(preset ? presetKey : key, JSON.stringify(value));
export const hasPreset = () => Boolean(readStored(presetKey));

/** Output pixels and the CSS reading measure are independent. Long images flow to another page at full density. */
export function dimensions(layout: Layout, preferWide: boolean) {
  const { ratio, pixels } = layout;
  const [x, y] = ratio.split(':').map(Number);
  const wide = layout.width === 'auto' ? preferWide || x > y || (ratio === 'custom' && pixels > layout.height) : layout.width !== 'narrow';
  const width = layout.width === 'extra' ? 960 : wide ? 720 : 480;
  const scale = pixels / width;
  const max = Math.min(PROSE_BUDGET.shareMaxPixelsTall, Math.floor(PROSE_BUDGET.shareMaxPixelsArea / pixels));
  const height = ratio === 'long' ? max : ratio === 'custom' ? layout.height : Math.round(pixels * y / x);
  return { wide, width, height, max, scale, pixels, fixed: ratio !== 'long' };
}
export type Dimensions = ReturnType<typeof dimensions>;
