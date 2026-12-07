import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Path2D } from '@napi-rs/canvas';
import { toPath } from './svg-icon-path.js';

/**
 * Generates the Riffet pack as custom SF Symbol templates. Each image scales with the font,
 * sits on the baseline and takes foregroundStyle like a system symbol.
 * icon-map.json maps SF Symbol names to semantic keys. Skia turns the lucide-react strokes
 * into filled outlines for the symbol templates.
 *
 * `--check` fails when the output is stale. `--audit` lists SF Symbol names the map misses.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const macos = resolve(root, 'apps/macos');
const catalog = resolve(macos, 'Riffet/Resources/Icons.xcassets');
const swiftOut = resolve(macos, 'Riffet/Theme/IconSymbols.generated.swift');
const require = createRequire(resolve(root, 'package.json'));

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

const map = JSON.parse(readFileSync(resolve(macos, 'scripts/icon-map.json'), 'utf8')) as { system: string[]; ignore: string[]; symbols: Record<string, string> };

const PACK_ID = 'web';

/** `fill` fills the closed outline. `solid` fills the first element and cuts out the rest. */
type Lucide = string | { n: string; fill?: boolean; solid?: boolean };

/** The Lucide glyphs for the semantic keys in icon-map.json. */
const KEYS: Record<string, Lucide> = {
  Archive: 'archive', ArchiveRestore: 'archive-restore', ArrowDown: 'arrow-down', ArrowLeft: 'arrow-left',
  ArrowRightLeft: 'arrow-right-left', Bell: 'bell', Bookmark: 'bookmark', Bot: 'bot', Brain: 'brain',
  Branch: 'git-branch', Bug: 'bug', Chart: 'chart-column', Check: 'check', ChevronDown: 'chevron-down',
  ChevronLeft: 'chevron-left', ChevronRight: 'chevron-right', Circle: 'circle', CircleAlert: 'circle-alert',
  CircleCheck: 'circle-check', CircleDashed: 'circle-dashed', Clock: 'clock', Close: 'x', Copy: 'copy',
  Dices: 'dices', Download: 'download', Ellipsis: 'ellipsis', Error: 'circle-x',
  ExternalLink: 'external-link', Eye: 'eye', FilePenLine: 'file-pen-line', FileText: 'file-text',
  Filter: 'list-filter', Folder: 'folder', FolderOpen: 'folder-open', FolderPlus: 'folder-plus', Globe: 'globe',
  House: 'house', Image: 'image', Info: 'info', Layers: 'layers', Link: 'link',
  ListTodo: 'list-todo', Message: 'message-square', MessageQuestion: 'message-circle-question',
  MessageSquarePlus: 'square-pen', MessageSquarePlusFilled: 'square-pen', Monitor: 'monitor', Moon: 'moon',
  OctagonX: 'octagon-x', Palette: 'palette', Pencil: 'pencil', Pin: 'pin', PinOff: 'pin-off',
  Plus: 'plus', Pointer: 'pointer', Puzzle: 'blocks', Refresh: 'refresh-cw', Repeat: 'repeat',
  Reply: 'reply', Search: 'search', Send: 'send', Settings: 'settings',
  SettingsFilled: 'settings', Shield: 'shield', ShieldHalf: 'shield-half', Sliders: 'settings-2',
  SquareTerminal: 'square-terminal', Star: 'star', StarFilled: { n: 'star', fill: true }, Steer: 'corner-up-right', Stop: { n: 'square', fill: true },
  Sun: 'sun', Tag: 'tag', Target: 'target', Terminal: 'terminal', Trash: 'trash-2', User: 'user',
  Warning: 'triangle-alert', Wrench: 'wrench', Zap: 'zap',

  Activity: 'activity',
  ListFilter: 'list-filter',
  AlignLeft: 'align-left',
  AppBadge: 'badge',
  AppWindow: 'app-window',
  ArrowRight: 'arrow-right',
  ArrowToTop: 'arrow-up-to-line',
  ArrowUp: 'arrow-up',
  ArrowUpDown: 'arrow-up-down',
  ArrowUpRight: 'arrow-up-right',
  AtSign: 'at-sign',
  BookmarkFilled: { n: 'bookmark', fill: true },
  BookmarkMinus: 'bookmark-minus',
  Braces: 'braces',
  Briefcase: 'briefcase',
  Calendar: 'calendar',
  CalendarClock: 'clock',
  ChartLine: 'chart-line',
  ChevronUp: 'chevron-up',
  ChevronsUpDown: 'chevrons-up-down',
  CircleArrowDown: 'circle-arrow-down',
  CircleCheckFilled: { n: 'circle-check', solid: true },
  CircleDot: 'circle-dot',
  CircleFilled: { n: 'circle', fill: true },
  CircleHalf: 'contrast',
  CircleHelp: 'circle-help',
  CircleInProgress: 'circle-dot-dashed',
  CirclePlay: 'circle-play',
  CircleStop: 'circle-stop',
  CircleUser: 'circle-user',
  ClockAlert: 'clock-alert',
  Code: 'code',
  Columns2: 'columns-2',
  Columns3: 'columns-3',
  Command: 'command',
  CopyPlus: 'copy-plus',
  CornerDownRight: 'corner-down-right',
  Cpu: 'cpu',
  Devices: 'monitor-smartphone',
  Diff: 'git-compare',
  File: 'file',
  FileSearch: 'file-search',
  FolderFilled: { n: 'folder', fill: true },
  Gauge: 'gauge',
  GitMerge: 'git-merge',
  GitPullRequest: 'git-pull-request',
  Hammer: 'hammer',
  Hand: 'hand',
  HardDrive: 'hard-drive',
  HardDriveDownload: 'hard-drive-download',
  Highlighter: 'highlighter',
  History: 'history',
  Hook: 'webhook',
  Inbox: 'inbox',
  Laptop: 'laptop',
  LayoutGrid: 'layout-grid',
  ListBullet: 'list',
  ListChecks: 'list-checks',
  Lock: 'lock',
  Maximize: 'maximize',
  MemoryStick: 'memory-stick',
  MessageSquareText: 'message-square-text',
  MessageWarning: 'message-square-warning',
  Messages: 'messages-square',
  Minimize: 'minimize',
  Minus: 'minus',
  Network: 'network',
  NoWrap: 'arrow-right-to-line',
  Package: 'package',
  PanelLeft: 'panel-left',
  PanelRight: 'panel-right',
  Paperclip: 'paperclip',
  PencilLine: 'pencil-line',
  Play: { n: 'play', fill: true },
  Plug: 'plug',
  Power: 'power',
  QrCode: 'qr-code',
  Quote: 'quote',
  Save: 'save',
  Scissors: 'scissors',
  Server: 'server',
  Share: 'share',
  ShieldCheck: 'shield-check',
  ShieldOff: 'shield-off',
  Sparkle: 'sparkle',
  Sparkles: 'sparkles',
  Square: 'square',
  SquareCheck: 'square-check',
  SquareCheckFilled: { n: 'square-check', solid: true },
  SquareMinusFilled: { n: 'square-minus', solid: true },
  SquarePen: 'square-pen',
  Pip: 'picture-in-picture-2', ScrollText: 'scroll-text',
  Smartphone: 'smartphone',
  Stethoscope: 'stethoscope',
  TextCursor: 'text-cursor-input',
  TextSize: 'a-large-small',
  Timer: 'timer',
  Undo: 'undo-2',
  WandSparkles: 'wand-sparkles',
  WifiOff: 'wifi-off',
  WrapText: 'wrap-text',
};

// ---------------------------------------------------------------------------------------------
// Glyph sources
// ---------------------------------------------------------------------------------------------

/** One drawn element: filled, stroked, or (`cut`) stroked and subtracted from what is drawn. */
interface Part { d: string; fill: boolean; stroke: number; cap: number; join: number; cut?: boolean }
interface Glyph { w: number; h: number; parts: Part[] }

/**
 * The web draws lucide at a constant 1.25 screen px (`icons-base.tsx` STROKE_WIDTH with
 * `non-scaling-stroke`). A symbol's stroke scales with it, so the web's line is matched at a 16pt
 * box (BOX: a 12.7pt font), between the sidebar's 12pt and the toolbar's 13pt: 1.25 × 24 / 16.
 */
const WEB_STROKE = 1.875;

/** lucide-react's own element list for a glyph, as the Android generator reads it. */
function lucideNodes(name: string): [string, Record<string, string | number>][] {
  const lucideRoot = dirname(require.resolve('lucide-react/package.json'));
  const file = resolve(lucideRoot, 'dist/esm/icons', name + '.js');
  if (!existsSync(file)) throw new Error('lucide-react has no glyph "' + name + '"');
  const source = readFileSync(file, 'utf8');
  const alias = /export \{ default \} from '\.\/([\w-]+)\.js'/.exec(source);
  if (alias) return lucideNodes(alias[1]!);
  const match = source.match(/const __iconNode = (\[[\s\S]*?\]);\s*\nconst /);
  if (!match) throw new Error('Cannot find __iconNode in ' + file);
  return Function('return ' + match[1])() as [string, Record<string, string | number>][];
}

function lucideGlyph(spec: Lucide): Glyph {
  const { n, fill = false, solid = false } = typeof spec === 'string' ? { n: spec } : spec;
  const nodes = lucideNodes(n);
  const part = (node: (typeof nodes)[number], extra: Partial<Part>): Part => ({ d: toPath(node), fill: false, stroke: WEB_STROKE, cap: 1, join: 1, ...extra });
  if (solid) return { w: 24, h: 24, parts: nodes.map((node, i) => i === 0 ? part(node, { fill: true }) : part(node, { cut: true })) };
  return { w: 24, h: 24, parts: nodes.map(node => part(node, { fill })) };
}

// ---------------------------------------------------------------------------------------------
// Geometry: filled outlines, sized like an SF Symbol
// ---------------------------------------------------------------------------------------------

const UNION = 2;
const DIFFERENCE = 0;

const NUM = String.raw`(-?(?:\d*\.\d+|\d+))`;
const MOVE_MOVE = new RegExp(String.raw`M\s*${NUM}[ ,]*${NUM}\s*(?:M|m\s*${NUM}[ ,]*${NUM})`, 'g');

/**
 * A move straight after a move (such as `M17 6m-2 0a...`) is
 * a zero-length subpath, which Skia strokes as a round dot. Merge the two moves so no dot is drawn.
 */
function dropEmptyMoves(d: string): string {
  return d.replace(MOVE_MOVE, (match, x: string, y: string, dx: string | undefined, dy: string | undefined, at: number, whole: string) => {
    if (dx === undefined) return 'M';
    // What followed a relative `m`'s first pair were relative line-tos.
    const more = /^\s*[-.\d]/.test(whole.slice(at + match.length));
    return `M${Number(x) + Number(dx)} ${Number(y) + Number(dy)}` + (more ? 'l' : '');
  });
}

function partShape(part: Part) {
  const d = dropEmptyMoves(part.d);
  const pieces = [];
  if (part.fill) {
    pieces.push(new Path2D(d).simplify());
  }
  if (part.stroke > 0) pieces.push(new Path2D(d).stroke({ width: part.stroke, cap: part.cap, join: part.join, miterLimit: 4 } as never));
  return pieces.reduce((a, b) => a.op(b, UNION));
}

/** The glyph as one region in its own box units: no overlaps, so even-odd and nonzero agree. */
function outline(glyph: Glyph) {
  const unite = (parts: Part[]) => parts.map(partShape).reduce((a, b) => a.op(b, UNION));
  const drawn = glyph.parts.filter(part => !part.cut);
  if (!drawn.length) throw new Error('Glyph draws nothing');
  let shape = unite(drawn);
  const cuts = glyph.parts.filter(part => part.cut);
  if (cuts.length) shape = shape.op(unite(cuts), DIFFERENCE);
  return shape.simplify();
}

type Pt = [number, number];
/** How far (template units, 100 per em) a merged curve may stray from the quadratics it replaces. */
const CURVE_TOLERANCE = 0.1;

const quadAt = (p0: Pt, c: Pt, p1: Pt, t: number): Pt => [(1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * c[0] + t * t * p1[0], (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * c[1] + t * t * p1[1]];

function distanceToPolyline(p: Pt, poly: Pt[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < poly.length; i++) {
    const [ax, ay] = poly[i]!, [bx, by] = poly[i + 1]!;
    const dx = bx - ax, dy = by - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / (dx * dx + dy * dy))) : 0;
    best = Math.min(best, Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy));
  }
  return best;
}

/** One quadratic through `from`..the last end of `run`, if it stays within tolerance of every original. */
function fitQuad(from: Pt, run: { c: string; n: number[] }[]): number[] | undefined {
  const quads = run.map((seg, i) => ({ p0: i ? ([run[i - 1]!.n.at(-2)!, run[i - 1]!.n.at(-1)!] as Pt) : from, c: [seg.n[0]!, seg.n[1]!] as Pt, p1: [seg.n[2]!, seg.n[3]!] as Pt }));
  const first = quads[0]!, last = quads.at(-1)!;
  const d0: Pt = [first.c[0] - first.p0[0], first.c[1] - first.p0[1]];
  const d1: Pt = [last.p1[0] - last.c[0], last.p1[1] - last.c[1]];
  const cross = d0[0] * d1[1] - d0[1] * d1[0];
  const chord = Math.hypot(last.p1[0] - from[0], last.p1[1] - from[1]);
  if (!chord) return undefined;
  let control: Pt;
  if (Math.abs(cross) < 0.02 * Math.hypot(...d0) * Math.hypot(...d1)) {
    // Tangents (nearly) parallel: a straight stretch, drawn as a line the quadratic degenerates to.
    control = [(from[0] + last.p1[0]) / 2, (from[1] + last.p1[1]) / 2];
  } else {
    const t = ((last.p1[0] - from[0]) * d1[1] - (last.p1[1] - from[1]) * d1[0]) / cross;
    const u = (d0[0] * (last.p1[1] - from[1]) - d0[1] * (last.p1[0] - from[0])) / cross;
    if (t <= 0 || u <= 0) return undefined;
    control = [from[0] + t * d0[0], from[1] + t * d0[1]];
    if (Math.hypot(control[0] - from[0], control[1] - from[1]) > 2 * chord) return undefined;
  }
  const poly = Array.from({ length: 33 }, (_, i) => quadAt(from, control, last.p1, i / 32));
  for (const q of quads) for (const at of [0.25, 0.5, 0.75]) if (distanceToPolyline(quadAt(q.p0, q.c, q.p1, at), poly) > CURVE_TOLERANCE) return undefined;
  return [...control, ...last.p1];
}

/** Skia flattens round caps and joins into dozens of quadratics a hundredth of an em long; merge each run back to the few that draw the same arc. */
function mergeQuads(start: Pt, segs: { c: string; n: number[] }[]): { c: string; n: number[] }[] {
  const out: { c: string; n: number[] }[] = [];
  let cursor = start;
  for (let i = 0; i < segs.length;) {
    let seg = segs[i]!, next = i + 1;
    if (seg.c === 'Q') {
      for (let j = i + 2; j <= segs.length && segs[j - 1]!.c === 'Q'; j++) {
        const fit = fitQuad(cursor, segs.slice(i, j));
        if (!fit) break;
        seg = { c: 'Q', n: fit }; next = j;
      }
    }
    out.push(seg);
    cursor = [seg.n.at(-2)!, seg.n.at(-1)!];
    i = next;
  }
  return out;
}

interface Contour { start: [number, number]; segs: { c: string; n: number[] }[] }

/**
 * Skia's boolean ops leave contours of arbitrary direction (and `asWinding` mishandles an island's own hole), which an even-odd reader
 * draws right and a nonzero one (the symbol format) fills in. Set the direction from nesting depth: outer contours one way, holes the other.
 */
function windingPath(svg: string): string {
  const contours: Contour[] = [];
  for (const [, command, args] of svg.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    const n = (args ?? '').trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (command === 'M') contours.push({ start: [n[0]!, n[1]!], segs: [] });
    else if (command !== 'Z') contours.at(-1)!.segs.push({ c: command!, n });
  }
  const polygon = (c: Contour): [number, number][] => [c.start, ...c.segs.flatMap(seg => Array.from({ length: seg.n.length / 2 }, (_, i) => [seg.n[2 * i]!, seg.n[2 * i + 1]!] as [number, number]))];
  const area = (poly: [number, number][]) => poly.reduce((sum, [x, y], i) => { const [nx, ny] = poly[(i + 1) % poly.length]!; return sum + (x * ny - nx * y); }, 0) / 2;
  const inside = ([x, y]: [number, number], poly: [number, number][]) => poly.reduce((hit, [ax, ay], i) => {
    const [bx, by] = poly[(i + 1) % poly.length]!;
    return (ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !hit : hit;
  }, false);
  const polys = contours.map(polygon);
  const reverse = (c: Contour): Contour => {
    const points: [number, number][] = [c.start, ...c.segs.map(seg => [seg.n.at(-2)!, seg.n.at(-1)!] as [number, number])];
    return {
      start: points.at(-1)!,
      segs: c.segs.map((seg, i) => ({ c: seg.c, n: [...(seg.c === 'C' ? [seg.n[2]!, seg.n[3]!, seg.n[0]!, seg.n[1]!] : seg.c === 'Q' ? [seg.n[0]!, seg.n[1]!] : []), ...points[i]!] })).reverse(),
    };
  };
  return contours.map((contour, i) => {
    const depth = polys.filter((poly, j) => j !== i && inside(contour.start, poly)).length;
    const clockwise = area(polys[i]!) > 0;
    const oriented = (depth % 2 === 0) === clockwise ? contour : reverse(contour);
    const fixed = { start: oriented.start, segs: mergeQuads(oriented.start, oriented.segs) };
    return `M${fixed.start.join(' ')}` + fixed.segs.map(seg => seg.c + seg.n.join(' ')).join('') + 'Z';
  }).join('');
}

/** SF Symbol geometry at a 100 pt font, in the template's units: baseline-to-capline, and what a 24-unit box becomes. */
const CAP_HEIGHT = 70.459;
/** 24 lucide units = 126, so a circle of 20 units is 105 against SF's `circle` at 99.5, and a folder 105 x 84 against `folder` 112 x 90. */
const BOX = 126;
/** The space SF Symbols leave either side of the drawn shape (circle 9, plus 12, chevron 12.5). */
const BEARING = 11;

interface Placed { d: string; width: number }

/** Scales the 24-unit box to BOX, centres its middle on half the cap height above the baseline, trims the advance to the ink plus bearings. */
function place(glyph: Glyph): Placed {
  const scale = BOX / Math.max(glyph.w, glyph.h);
  const scaled = outline(glyph).transform({ a: scale, b: 0, c: 0, d: scale, e: 0, f: 0 });
  const [left, , right] = scaled.getBounds();
  const shifted = scaled.transform({ a: 1, b: 0, c: 0, d: 1, e: BEARING - left!, f: -(glyph.h * scale) / 2 - CAP_HEIGHT / 2 });
  const rounded = windingPath(shifted.toSVGString()).replace(/-?\d+\.\d+/g, n => String(Math.round(Number(n) * 10) / 10)).replace(/-0(?![\d.])/g, '0');
  if (!/^[Mm]/.test(rounded)) throw new Error('Empty outline');
  return { d: rounded, width: Math.round((right! - left! + 2 * BEARING) * 10) / 10 };
}

const BASELINE_M = 1126;
const CENTER_X = 1650;


function template(name: string, placed: Placed): string {
  const x = Math.round((CENTER_X - placed.width / 2) * 10) / 10;
  const line = (id: string, x1: number, y1: number, x2: number, y2: number) => ` <line id="${id}" stroke="#27AAE1" stroke-width="0.5" x1="${x1}" x2="${x2}" y1="${y1}" y2="${y2}"/>`;
  const edge = (id: string, at: number) => line(id, at, BASELINE_M - 210, at, BASELINE_M + 40);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!--Generated by scripts/gen-macos-icons.ts: ${name}-->`,
    '<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="3300" height="2200">',
    '<g id="Guides">',
    ...([['S', 696], ['M', BASELINE_M], ['L', 1556]] as const).flatMap(([size, base]) => [
      line(`Baseline-${size}`, 263, base, 3036, base),
      line(`Capline-${size}`, 263, Math.round((base - CAP_HEIGHT) * 1000) / 1000, 3036, Math.round((base - CAP_HEIGHT) * 1000) / 1000),
    ]),
    edge('left-margin-Regular-M', x),
    edge('right-margin-Regular-M', Math.round((x + placed.width) * 10) / 10),
    '</g>',
    '<g id="Symbols">',
    ` <g id="Regular-M" transform="matrix(1 0 0 1 ${x} ${BASELINE_M})">`,
    `  <path d="${placed.d}"/>`,
    ' </g>',
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------

const info = { author: 'xcode', version: 1 };
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function swiftSource(): string {
  const keys = Object.entries(map.symbols).sort(([a], [b]) => (a < b ? -1 : 1));
  return [
    '// Generated by scripts/gen-macos-icons.ts from apps/macos/scripts/icon-map.json. Do not edit by hand.',
    '',
    'enum IconSymbols {',
    '    /// SF Symbol name -> semantic key; `<pack>.<key>` is the symbol image in Icons.xcassets.',
    '    static let keys: [String: String] = [',
    ...keys.map(([sf, key]) => `        ${JSON.stringify(sf)}: ${JSON.stringify(key)},`),
    '    ]',
    '',
    `    static let riffetPack = ${JSON.stringify(PACK_ID)}`,
    '}',
    '',
  ].join('\n');
}

function generate(): Map<string, string> {
  for (const [sf, key] of Object.entries(map.symbols)) if (!KEYS[key]) throw new Error(`icon-map.json: ${sf} -> unknown key ${key}`);
  const files = new Map<string, string>();
  const packDir = join(catalog, PACK_ID);
  files.set(join(catalog, 'Contents.json'), json({ info }));
  files.set(join(packDir, 'Contents.json'), json({ info }));
  for (const key of new Set(Object.values(map.symbols))) {
    const name = `${PACK_ID}.${key}`;
    const dir = join(packDir, `${name}.symbolset`);
    files.set(join(dir, 'Contents.json'), json({ info, symbols: [{ filename: `${name}.svg`, idiom: 'universal' }] }));
    files.set(join(dir, `${name}.svg`), template(name, place(lucideGlyph(KEYS[key]!))));
  }
  files.set(swiftOut, swiftSource());
  return files;
}

function onDisk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(entry => entry !== '.DS_Store').flatMap(entry => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? onDisk(path) : [path];
  });
}

if (process.argv.includes('--audit')) {
  const plist = '/System/Library/CoreServices/CoreGlyphs.bundle/Contents/Resources/name_availability.plist';
  const { execFileSync } = await import('node:child_process');
  const names = new Set(Object.keys((JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' })) as { symbols: object }).symbols));
  const sources = execFileSync('grep', ['-rhoE', '--include=*.swift', '"[a-z][a-z0-9]*(\\.[a-z0-9]+)*"', resolve(macos, 'Riffet')], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const missing = [...new Set(sources.split('\n').map(s => s.slice(1, -1)))].filter(s => names.has(s) && !(s in map.symbols) && !map.system.includes(s) && !map.ignore.includes(s));
  if (missing.length) { console.error('gen:mac-icons: SF Symbol names in the sources that icon-map.json misses:\n  ' + missing.join('\n  ')); process.exit(1); }
  console.log('gen:mac-icons: every SF Symbol name in the sources is mapped, system or ignored.');
} else {
  const files = generate();
  if (process.argv.includes('--check')) {
    const stale = [...files].filter(([path, content]) => !existsSync(path) || readFileSync(path, 'utf8') !== content).map(([path]) => path);
    const extra = onDisk(catalog).filter(path => !files.has(path));
    if (stale.length || extra.length) {
      console.error('gen:mac-icons: ' + [...stale, ...extra].length + ' stale or extra files (first: ' + relative(root, [...stale, ...extra][0]!) + '). Run `pnpm gen:mac-icons` and commit the result.');
      process.exit(1);
    }
    console.log('gen:mac-icons: up to date (' + files.size + ' files).');
  } else {
    for (const path of onDisk(catalog)) if (!files.has(path)) rmSync(path);
    for (const pack of readdirSync(catalog)) {
      const dir = join(catalog, pack);
      if (!statSync(dir).isDirectory()) continue;
      for (const set of readdirSync(dir)) {
        const path = join(dir, set);
        if (set.endsWith('.symbolset') && onDisk(path).length === 0) rmSync(path, { recursive: true });
      }
      if (onDisk(dir).length === 0) rmSync(dir, { recursive: true });
    }
    for (const [path, content] of files) {
      mkdirSync(dirname(path), { recursive: true });
      if (!existsSync(path) || readFileSync(path, 'utf8') !== content) writeFileSync(path, content);
    }
    console.log(`gen:mac-icons: ${Object.keys(map.symbols).length} SF names, ${files.size} files.`);
  }
}
