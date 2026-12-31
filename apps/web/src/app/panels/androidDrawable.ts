/**
 * Pure-TypeScript Android XML Drawable parser and safe SVG renderer.
 *
 * Works in both Node (vitest) and browser environments without requiring `DOMParser`.
 * Security: constructs SVG strictly from an allowlist of parsed geometric/color values
 * and never passes raw XML tags, event handlers, scripts, or unvalidated strings through.
 */

export type AndroidDrawableKind =
  | 'vector'
  | 'shape'
  | 'selector'
  | 'layer-list'
  | 'inset'
  | 'ripple'
  | 'unsupported';

export interface AndroidDrawableRenderOptions {
  /** Active selector states, e.g. `{ state_pressed: true, state_enabled: true }`. */
  states?: Record<string, boolean>;
  /** Optional `@color/name` -> color string lookup map. */
  colorMap?: Record<string, string>;
  /** Fallback CSS color used when a `@color/*` or `?attr/*` color ref is unresolved so paths remain visible. */
  unresolvedColor?: string;
  /** Default viewport size (px/dp) when a drawable omits explicit dimensions. */
  fallbackSize?: number;
}

export interface AndroidDrawableRenderResult {
  kind: AndroidDrawableKind;
  svg?: string;
  widthLabel?: string;
  heightLabel?: string;
  viewport?: { width: number; height: number };
  availableStates?: string[];
  unresolvedRefs?: string[];
  warning?: string;
}

const DRAWABLE_PATH_RE = /(?:^|\/)res\/(?:drawable|mipmap)(?:-[^/]+)?\/[^/]+\.xml$/i;
const NINE_PATCH_RE = /\.9\.png$/i;
const DRAWABLE_ROOT_TAGS = new Set([
  'vector',
  'shape',
  'selector',
  'layer-list',
  'inset',
  'ripple',
  'rotate',
  'scale',
  'clip',
  'animated-vector',
]);

const ANDROID_SYSTEM_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  transparent: 'transparent',
  darker_gray: '#aaaaaa',
  holo_blue_light: '#33b5e5',
  holo_blue_dark: '#0099cc',
  holo_blue_bright: '#00ddff',
  holo_green_light: '#99cc00',
  holo_green_dark: '#669900',
  holo_red_light: '#ff4444',
  holo_red_dark: '#cc0000',
  holo_orange_light: '#ffbb33',
  holo_orange_dark: '#ff8800',
  holo_purple: '#aa66cc',
};

const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 4096;
const DEFAULT_FALLBACK_SIZE = 48;
const DEFAULT_RECT_WIDTH = 120;
const DEFAULT_RECT_HEIGHT = 48;
const DEFAULT_LINE_HEIGHT = 24;

interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

interface RenderContext {
  states: Record<string, boolean>;
  colorMap?: Record<string, string>;
  unresolvedColor: string;
  fallbackSize: number;
  unresolvedRefs: Set<string>;
  warnings: string[];
  idCounter: number;
}

interface ParsedSvgColor {
  css: string;
  /** RGB-only color (`#rrggbb` or `transparent`) for SVG attributes that pair with opacity. */
  rgb: string;
  alpha: number;
}

interface FragmentResult {
  defs: string[];
  body: string;
  width: number;
  height: number;
  widthLabel?: string;
  heightLabel?: string;
}

/* ------------------------------------------------------------------ detection */

/** Returns true for `*.9.png` Android nine-patch image paths. */
export function isNinePatchImage(path: string): boolean {
  return NINE_PATCH_RE.test(path);
}

/**
 * Returns true if the file is an Android XML Drawable, either by standard Android
 * resource path (res/drawable or res/mipmap XML files) or by XML root element.
 */
export function isAndroidDrawableXml(path: string, content: string): boolean {
  if (path && !/\.xml$/i.test(path)) return false;
  const normalized = path.replace(/\\/g, '/');
  if (DRAWABLE_PATH_RE.test(normalized)) return true;
  const rootTag = peekRootTag(content);
  return rootTag !== undefined && DRAWABLE_ROOT_TAGS.has(rootTag);
}

function peekRootTag(xml: string): string | undefined {
  let i = 0;
  if (xml.charCodeAt(0) === 0xfeff) i = 1;
  const len = xml.length;
  while (i < len) {
    while (i < len && isWhitespace(xml.charCodeAt(i))) i += 1;
    if (i >= len || xml[i] !== '<') return undefined;
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end < 0) return undefined;
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', i)) {
      const end = xml.indexOf('?>', i + 2);
      if (end < 0) return undefined;
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!', i)) {
      const end = xml.indexOf('>', i + 2);
      if (end < 0) return undefined;
      i = end + 1;
      continue;
    }
    const start = i + 1;
    let end = start;
    while (end < len && isNameChar(xml.charCodeAt(end))) end += 1;
    if (end === start) return undefined;
    const full = xml.slice(start, end);
    const colon = full.indexOf(':');
    return (colon >= 0 ? full.slice(colon + 1) : full).toLowerCase();
  }
  return undefined;
}

/* ------------------------------------------------------------------ colors */

function formatAlpha(aByte: number): string {
  if (aByte <= 0) return '0';
  if (aByte >= 255) return '1';
  return String(Number((aByte / 255).toFixed(3)));
}

function parseColorDetail(
  raw: string | undefined,
  palette?: Record<string, string>,
  depth = 0,
): ParsedSvgColor | undefined {
  if (!raw || depth > 4) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed === '@null') {
    return { css: 'transparent', rgb: 'transparent', alpha: 0 };
  }

  if (trimmed.startsWith('@android:color/')) {
    const name = trimmed.slice('@android:color/'.length).trim();
    const mapped = Object.hasOwn(ANDROID_SYSTEM_COLORS, name) ? ANDROID_SYSTEM_COLORS[name] : undefined;
    if (typeof mapped !== 'string') return undefined;
    if (mapped === 'transparent') return { css: 'transparent', rgb: 'transparent', alpha: 0 };
    return parseColorDetail(mapped, undefined, depth + 1);
  }

  if (trimmed.startsWith('@color/') || trimmed.startsWith('?attr/') || trimmed.startsWith('?android:attr/')) {
    if (!palette) return undefined;
    const shortName = trimmed.includes('/') ? trimmed.slice(trimmed.indexOf('/') + 1) : trimmed;
    const byFull = Object.hasOwn(palette, trimmed) ? palette[trimmed] : undefined;
    const byShort = Object.hasOwn(palette, shortName) ? palette[shortName] : undefined;
    const resolved = typeof byFull === 'string' ? byFull : typeof byShort === 'string' ? byShort : undefined;
    if (!resolved) return undefined;
    return parseColorDetail(resolved, palette, depth + 1);
  }

  if (!trimmed.startsWith('#')) return undefined;
  const hex = trimmed.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined;

  if (hex.length === 3) {
    const r = hex[0]!.repeat(2).toLowerCase();
    const g = hex[1]!.repeat(2).toLowerCase();
    const b = hex[2]!.repeat(2).toLowerCase();
    const css = `#${r}${g}${b}`;
    return { css, rgb: css, alpha: 1 };
  }

  if (hex.length === 4) {
    // Android 4-digit hex is #ARGB
    const a = parseInt(hex[0]!.repeat(2), 16);
    const rHex = hex[1]!.repeat(2).toLowerCase();
    const gHex = hex[2]!.repeat(2).toLowerCase();
    const bHex = hex[3]!.repeat(2).toLowerCase();
    const r = parseInt(rHex, 16);
    const g = parseInt(gHex, 16);
    const b = parseInt(bHex, 16);
    return {
      css: `rgba(${r}, ${g}, ${b}, ${formatAlpha(a)})`,
      rgb: `#${rHex}${gHex}${bHex}`,
      alpha: Number((a / 255).toFixed(4)),
    };
  }

  if (hex.length === 6) {
    const css = `#${hex.toLowerCase()}`;
    return { css, rgb: css, alpha: 1 };
  }

  if (hex.length === 8) {
    // Android 8-digit hex is #AARRGGBB
    const a = parseInt(hex.slice(0, 2), 16);
    const rHex = hex.slice(2, 4).toLowerCase();
    const gHex = hex.slice(4, 6).toLowerCase();
    const bHex = hex.slice(6, 8).toLowerCase();
    const r = parseInt(rHex, 16);
    const g = parseInt(gHex, 16);
    const b = parseInt(bHex, 16);
    return {
      css: `rgba(${r}, ${g}, ${b}, ${formatAlpha(a)})`,
      rgb: `#${rHex}${gHex}${bHex}`,
      alpha: Number((a / 255).toFixed(4)),
    };
  }

  return undefined;
}

/**
 * Parses an Android color literal (`#RGB`, `#ARGB`, `#RRGGBB`, `#AARRGGBB`,
 * `@android:color/*`, or `@color/*` via optional `palette`) into a safe CSS color string.
 */
export function parseAndroidColor(
  raw: string | undefined,
  palette?: Record<string, string>,
): string | undefined {
  return parseColorDetail(raw, palette)?.css;
}

function isResourceRef(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  return (
    trimmed.startsWith('@drawable/') ||
    trimmed.startsWith('@mipmap/') ||
    trimmed.startsWith('@color/') ||
    trimmed.startsWith('@android:drawable/') ||
    trimmed.startsWith('?attr/') ||
    trimmed.startsWith('?android:attr/')
  );
}

function isColorResourceRef(raw: string): boolean {
  return raw.startsWith('@color/') || raw.startsWith('?attr/') || raw.startsWith('?android:attr/');
}

function resolveColor(raw: string | undefined, ctx: RenderContext): ParsedSvgColor | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = parseColorDetail(trimmed, ctx.colorMap);
  if (parsed) return parsed;
  if (isResourceRef(trimmed)) {
    ctx.unresolvedRefs.add(trimmed);
    if (isColorResourceRef(trimmed)) {
      return parseColorDetail(ctx.unresolvedColor);
    }
  }
  return undefined;
}

/** Extracts `@color/<name>` references from XML source with their 1-based line and column (of `<name>`). */
export function extractAndroidColorRefs(xml: string): Array<{ ref: string; name: string; line: number; column: number }> {
  const seen = new Set<string>();
  const out: Array<{ ref: string; name: string; line: number; column: number }> = [];
  const lines = xml.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]!;
    for (const match of lineText.matchAll(/@color\/([A-Za-z_][\w.]*)/g)) {
      const ref = match[0]!;
      const name = match[1]!;
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.push({ ref, name, line: i + 1, column: (match.index ?? 0) + '@color/'.length + 1 });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ lightweight XML parser */

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 || // _
    code === 45 || // -
    code === 46 || // .
    code === 58 // :
  );
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '';
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return '';
        }
      }
    }
  });
}

function parseXml(input: string): { root?: XmlNode; error?: string } {
  let pos = input.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = input.length;
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  let nodeCount = 0;

  const skipWs = () => {
    while (pos < len && isWhitespace(input.charCodeAt(pos))) pos += 1;
  };

  while (pos < len) {
    const lt = input.indexOf('<', pos);
    if (lt < 0) break;
    pos = lt;

    if (input.startsWith('<!--', pos)) {
      const end = input.indexOf('-->', pos + 4);
      if (end < 0) return { error: 'Unterminated XML comment' };
      pos = end + 3;
      continue;
    }

    if (input.startsWith('<![CDATA[', pos)) {
      const end = input.indexOf(']]>', pos + 9);
      if (end < 0) return { error: 'Unterminated CDATA section' };
      pos = end + 3;
      continue;
    }

    if (input.startsWith('<?', pos)) {
      const end = input.indexOf('?>', pos + 2);
      if (end < 0) return { error: 'Unterminated processing instruction' };
      pos = end + 2;
      continue;
    }

    if (input.startsWith('<!', pos)) {
      const end = input.indexOf('>', pos + 2);
      if (end < 0) return { error: 'Unterminated declaration' };
      pos = end + 1;
      continue;
    }

    // Closing tag
    if (input[pos + 1] === '/') {
      pos += 2;
      skipWs();
      const nameStart = pos;
      while (pos < len && isNameChar(input.charCodeAt(pos))) pos += 1;
      const closeName = input.slice(nameStart, pos);
      const gt = input.indexOf('>', pos);
      if (gt < 0) return { error: `Unterminated closing tag </${closeName}>` };
      pos = gt + 1;
      if (stack.length === 0) return { error: `Unexpected closing tag </${closeName}>` };
      const top = stack.pop()!;
      if (top.tag !== closeName) {
        return { error: `Mismatched closing tag </${closeName}> for <${top.tag}>` };
      }
      continue;
    }

    // Opening tag
    pos += 1;
    const tagStart = pos;
    while (pos < len && isNameChar(input.charCodeAt(pos))) pos += 1;
    if (pos === tagStart) return { error: 'Invalid XML tag name' };
    const tag = input.slice(tagStart, pos);
    const colon = tag.indexOf(':');
    const localName = (colon >= 0 ? tag.slice(colon + 1) : tag).toLowerCase();

    const attrs: Record<string, string> = Object.create(null);
    let selfClosing = false;

    while (pos < len) {
      skipWs();
      if (pos >= len) return { error: `Unterminated tag <${tag}>` };
      if (input[pos] === '>') {
        pos += 1;
        break;
      }
      if (input[pos] === '/' && input[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }

      const attrStart = pos;
      while (pos < len && isNameChar(input.charCodeAt(pos))) pos += 1;
      if (pos === attrStart) return { error: `Invalid attribute in <${tag}>` };
      const attrName = input.slice(attrStart, pos);

      skipWs();
      if (input[pos] !== '=') return { error: `Missing '=' after attribute ${attrName}` };
      pos += 1;
      skipWs();

      const quote = input[pos];
      if (quote !== '"' && quote !== "'") {
        return { error: `Unquoted attribute value for ${attrName}` };
      }
      pos += 1;
      const valStart = pos;
      const valEnd = input.indexOf(quote, valStart);
      if (valEnd < 0) return { error: `Unterminated attribute value for ${attrName}` };
      attrs[attrName] = decodeXmlEntities(input.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    nodeCount += 1;
    if (nodeCount > MAX_XML_NODES) return { error: 'XML exceeds maximum node limit' };
    if (stack.length >= MAX_XML_DEPTH) return { error: 'XML exceeds maximum nesting depth' };

    const node: XmlNode = { tag, localName, attrs, children: [] };
    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else if (!root) {
      root = node;
    } else {
      return { error: 'Multiple root elements in XML' };
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    return { error: `Unclosed tag <${stack[stack.length - 1]!.tag}>` };
  }
  if (!root) {
    return { error: 'Empty XML document' };
  }
  return { root };
}

/* ------------------------------------------------------------------ helpers */

function getAttr(node: XmlNode, name: string): string | undefined {
  return node.attrs[`android:${name}`] ?? node.attrs[name];
}

function parseDimension(raw: string | undefined): { value: number; label: string } | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /^(-?\d+(?:\.\d+)?)\s*(dp|dip|px|sp|pt|in|mm)?$/i.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = (match[2] ?? 'dp').toLowerCase();
  const label = unit === 'dip' ? `${match[1]}dp` : `${match[1]}${unit}`;
  return { value, label };
}

function parseNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /^(-?\d+(?:\.\d+)?)(?:dp|dip|px|sp)?$/i.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseFraction(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const n = Number(trimmed.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : fallback;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.abs(n) < 1e-6 ? 0 : Number(n.toFixed(4));
  return String(rounded);
}

/** Strict allowlist sanitizer for SVG path `d` attribute data. */
function sanitizePathData(raw: string | undefined): string {
  if (!raw) return '';
  // Keep only characters valid in SVG path syntax; drop anything else.
  return raw.replace(/[^MmZzLlHhVvCcSsQqTtAa0-9.,+\-eE\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function nextId(ctx: RenderContext, prefix: string): string {
  ctx.idCounter += 1;
  return `${prefix}-${ctx.idCounter}`;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function wrapSvg(fragment: FragmentResult): string {
  const w = Math.max(1, fragment.width);
  const h = Math.max(1, fragment.height);
  const defsBlock = fragment.defs.length > 0 ? `<defs>${fragment.defs.join('')}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmtNum(w)} ${fmtNum(h)}" width="${fmtNum(w)}" height="${fmtNum(h)}">${defsBlock}${fragment.body}</svg>`;
}

/* ------------------------------------------------------------------ gradients */

function buildGradientStops(node: XmlNode, ctx: RenderContext): string[] {
  const itemNodes = node.children.filter((c) => c.localName === 'item');
  const stops: string[] = [];

  if (itemNodes.length > 0) {
    for (const item of itemNodes) {
      const offsetRaw = parseNumber(getAttr(item, 'offset'));
      const offset = clamp(offsetRaw ?? 0, 0, 1);
      const color = resolveColor(getAttr(item, 'color'), ctx);
      if (!color) continue;
      const opacityAttr = color.alpha < 1 ? ` stop-opacity="${fmtNum(color.alpha)}"` : '';
      const stopColor = color.rgb === 'transparent' ? '#000000' : color.rgb;
      stops.push(`<stop offset="${fmtNum(offset * 100)}%" stop-color="${stopColor}"${opacityAttr}/>`);
    }
    return stops;
  }

  const startColor = resolveColor(getAttr(node, 'startColor'), ctx);
  const centerColor = resolveColor(getAttr(node, 'centerColor'), ctx);
  const endColor = resolveColor(getAttr(node, 'endColor'), ctx);

  const pushStop = (offsetPct: number, color: ParsedSvgColor) => {
    const opacityAttr = color.alpha < 1 ? ` stop-opacity="${fmtNum(color.alpha)}"` : '';
    const stopColor = color.rgb === 'transparent' ? '#000000' : color.rgb;
    stops.push(`<stop offset="${fmtNum(offsetPct)}%" stop-color="${stopColor}"${opacityAttr}/>`);
  };

  if (startColor) pushStop(0, startColor);
  if (centerColor) pushStop(50, centerColor);
  if (endColor) pushStop(100, endColor);
  return stops;
}

/** Builds an SVG `<linearGradient>` or `<radialGradient>` for `<aapt:attr>` inside `<vector>`. */
function buildVectorGradientDef(node: XmlNode, ctx: RenderContext): string | undefined {
  const stops = buildGradientStops(node, ctx);
  if (stops.length === 0) return undefined;

  const id = nextId(ctx, 'grad');
  const type = (getAttr(node, 'type') ?? 'linear').toLowerCase();

  if (type === 'radial') {
    const cx = parseNumber(getAttr(node, 'centerX')) ?? 0;
    const cy = parseNumber(getAttr(node, 'centerY')) ?? 0;
    const r = Math.max(0.001, parseNumber(getAttr(node, 'gradientRadius')) ?? 12);
    return `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${fmtNum(cx)}" cy="${fmtNum(cy)}" r="${fmtNum(r)}">${stops.join('')}</radialGradient>`;
  }

  if (type === 'sweep') {
    ctx.warnings.push('Sweep gradient approximated as linear gradient');
  }
  const x1 = parseNumber(getAttr(node, 'startX')) ?? 0;
  const y1 = parseNumber(getAttr(node, 'startY')) ?? 0;
  const x2 = parseNumber(getAttr(node, 'endX')) ?? 24;
  const y2 = parseNumber(getAttr(node, 'endY')) ?? 0;
  return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${fmtNum(x1)}" y1="${fmtNum(y1)}" x2="${fmtNum(x2)}" y2="${fmtNum(y2)}">${stops.join('')}</linearGradient>`;
}

/** Builds an SVG gradient for `<shape><gradient .../></shape>`. */
function buildShapeGradientDef(node: XmlNode, ctx: RenderContext, width: number, height: number): { id: string; def: string } | undefined {
  const stops = buildGradientStops(node, ctx);
  if (stops.length === 0) return undefined;

  const id = nextId(ctx, 'sgrad');
  const type = (getAttr(node, 'type') ?? 'linear').toLowerCase();

  if (type === 'radial') {
    const cx = clamp(parseFraction(getAttr(node, 'centerX'), 0.5), 0, 1);
    const cy = clamp(parseFraction(getAttr(node, 'centerY'), 0.5), 0, 1);
    const radiusRaw = getAttr(node, 'gradientRadius');
    let rAttr = '50%';
    if (radiusRaw) {
      if (radiusRaw.trim().endsWith('%')) {
        const pct = parseFloat(radiusRaw.trim());
        if (Number.isFinite(pct) && pct > 0) rAttr = `${fmtNum(pct)}%`;
      } else {
        const px = parseNumber(radiusRaw);
        if (px !== undefined && px > 0) {
          const basis = Math.max(1, Math.min(width, height));
          rAttr = `${fmtNum((px / basis) * 100)}%`;
        }
      }
    }
    return {
      id,
      def: `<radialGradient id="${id}" cx="${fmtNum(cx * 100)}%" cy="${fmtNum(cy * 100)}%" r="${rAttr}">${stops.join('')}</radialGradient>`,
    };
  }

  if (type === 'sweep') {
    ctx.warnings.push('Sweep gradient approximated as linear gradient');
  }

  // Android angle: 0 = left-to-right, 90 = bottom-to-top, 180 = right-to-left, 270 = top-to-bottom.
  const angle = parseNumber(getAttr(node, 'angle')) ?? 0;
  const rad = (angle * Math.PI) / 180;
  const dx = Math.cos(rad);
  const dy = -Math.sin(rad);
  const x1 = 50 - 50 * dx;
  const y1 = 50 - 50 * dy;
  const x2 = 50 + 50 * dx;
  const y2 = 50 + 50 * dy;
  return {
    id,
    def: `<linearGradient id="${id}" x1="${fmtNum(x1)}%" y1="${fmtNum(y1)}%" x2="${fmtNum(x2)}%" y2="${fmtNum(y2)}%">${stops.join('')}</linearGradient>`,
  };
}

function extractIdFromDef(def: string): string | undefined {
  const m = /\bid="([^"]+)"/.exec(def);
  return m?.[1];
}

/* ------------------------------------------------------------------ <vector> */

function findAaptGradient(node: XmlNode, attrTarget: string): XmlNode | undefined {
  for (const child of node.children) {
    if (child.tag === 'aapt:attr' || child.localName === 'attr') {
      const name = child.attrs['name'];
      if (name === attrTarget || name === `android:${attrTarget}`) {
        return child.children.find((c) => c.localName === 'gradient');
      }
    }
  }
  return undefined;
}

function renderVectorChildren(nodes: XmlNode[], ctx: RenderContext, defs: string[]): string {
  const parts: string[] = [];
  let activeClipId: string | undefined;
  let clippedParts: string[] = [];

  const flushClipped = () => {
    if (activeClipId && clippedParts.length > 0) {
      parts.push(`<g clip-path="url(#${activeClipId})">${clippedParts.join('')}</g>`);
      clippedParts = [];
    }
  };

  for (const child of nodes) {
    if (child.localName === 'clip-path') {
      flushClipped();
      const d = sanitizePathData(getAttr(child, 'pathData'));
      if (d) {
        const clipId = nextId(ctx, 'clip');
        defs.push(`<clipPath id="${clipId}"><path d="${d}"/></clipPath>`);
        activeClipId = clipId;
      }
      continue;
    }

    let rendered = '';
    if (child.localName === 'path') {
      rendered = renderVectorPath(child, ctx, defs);
    } else if (child.localName === 'group') {
      rendered = renderVectorGroup(child, ctx, defs);
    }

    if (rendered) {
      if (activeClipId) clippedParts.push(rendered);
      else parts.push(rendered);
    }
  }

  flushClipped();
  return parts.join('');
}

function renderVectorGroup(node: XmlNode, ctx: RenderContext, defs: string[]): string {
  const rotation = parseNumber(getAttr(node, 'rotation')) ?? 0;
  const pivotX = parseNumber(getAttr(node, 'pivotX')) ?? 0;
  const pivotY = parseNumber(getAttr(node, 'pivotY')) ?? 0;
  const scaleX = parseNumber(getAttr(node, 'scaleX')) ?? 1;
  const scaleY = parseNumber(getAttr(node, 'scaleY')) ?? 1;
  const translateX = parseNumber(getAttr(node, 'translateX')) ?? 0;
  const translateY = parseNumber(getAttr(node, 'translateY')) ?? 0;

  const transforms: string[] = [];
  if (translateX !== 0 || translateY !== 0) {
    transforms.push(`translate(${fmtNum(translateX)}, ${fmtNum(translateY)})`);
  }
  const hasPivot = pivotX !== 0 || pivotY !== 0;
  const needsPivot = hasPivot && (rotation !== 0 || scaleX !== 1 || scaleY !== 1);
  if (needsPivot) {
    transforms.push(`translate(${fmtNum(pivotX)}, ${fmtNum(pivotY)})`);
  }
  if (rotation !== 0) {
    transforms.push(`rotate(${fmtNum(rotation)})`);
  }
  if (scaleX !== 1 || scaleY !== 1) {
    transforms.push(`scale(${fmtNum(scaleX)}, ${fmtNum(scaleY)})`);
  }
  if (needsPivot) {
    transforms.push(`translate(${fmtNum(-pivotX)}, ${fmtNum(-pivotY)})`);
  }

  const inner = renderVectorChildren(node.children, ctx, defs);
  if (!inner) return '';
  if (transforms.length === 0) return `<g>${inner}</g>`;
  return `<g transform="${transforms.join(' ')}">${inner}</g>`;
}

function renderVectorPath(node: XmlNode, ctx: RenderContext, defs: string[]): string {
  const d = sanitizePathData(getAttr(node, 'pathData'));
  if (!d) return '';

  const attrs: string[] = [`d="${d}"`];

  // Fill
  const fillGradientNode = findAaptGradient(node, 'fillColor');
  let fillAttr = 'none';
  if (fillGradientNode) {
    const def = buildVectorGradientDef(fillGradientNode, ctx);
    const id = def ? extractIdFromDef(def) : undefined;
    if (def && id) {
      defs.push(def);
      fillAttr = `url(#${id})`;
    }
  } else {
    const fillColor = resolveColor(getAttr(node, 'fillColor'), ctx);
    if (fillColor) {
      fillAttr = fillColor.css;
    }
  }
  attrs.push(`fill="${fillAttr}"`);

  const fillAlpha = parseNumber(getAttr(node, 'fillAlpha'));
  if (fillAlpha !== undefined && fillAlpha < 1) {
    attrs.push(`fill-opacity="${fmtNum(clamp(fillAlpha, 0, 1))}"`);
  }

  const fillType = getAttr(node, 'fillType')?.trim().toLowerCase();
  if (fillType === 'evenodd') {
    attrs.push('fill-rule="evenodd"');
  } else if (fillType === 'nonzero') {
    attrs.push('fill-rule="nonzero"');
  }

  // Stroke
  const strokeGradientNode = findAaptGradient(node, 'strokeColor');
  let strokeAttr: string | undefined;
  if (strokeGradientNode) {
    const def = buildVectorGradientDef(strokeGradientNode, ctx);
    const id = def ? extractIdFromDef(def) : undefined;
    if (def && id) {
      defs.push(def);
      strokeAttr = `url(#${id})`;
    }
  } else {
    const strokeColor = resolveColor(getAttr(node, 'strokeColor'), ctx);
    if (strokeColor) {
      strokeAttr = strokeColor.css;
    }
  }

  if (strokeAttr) {
    attrs.push(`stroke="${strokeAttr}"`);
    const strokeWidth = parseNumber(getAttr(node, 'strokeWidth'));
    if (strokeWidth !== undefined && strokeWidth >= 0) {
      attrs.push(`stroke-width="${fmtNum(strokeWidth)}"`);
    }
    const strokeAlpha = parseNumber(getAttr(node, 'strokeAlpha'));
    if (strokeAlpha !== undefined && strokeAlpha < 1) {
      attrs.push(`stroke-opacity="${fmtNum(clamp(strokeAlpha, 0, 1))}"`);
    }
    const lineCap = getAttr(node, 'strokeLineCap')?.trim().toLowerCase();
    if (lineCap === 'butt' || lineCap === 'round' || lineCap === 'square') {
      attrs.push(`stroke-linecap="${lineCap}"`);
    }
    const lineJoin = getAttr(node, 'strokeLineJoin')?.trim().toLowerCase();
    if (lineJoin === 'miter' || lineJoin === 'round' || lineJoin === 'bevel') {
      attrs.push(`stroke-linejoin="${lineJoin}"`);
    }
    const miterLimit = parseNumber(getAttr(node, 'strokeMiterLimit'));
    if (miterLimit !== undefined && miterLimit > 0) {
      attrs.push(`stroke-miterlimit="${fmtNum(miterLimit)}"`);
    }
  }

  return `<path ${attrs.join(' ')}/>`;
}

function renderVectorFragment(node: XmlNode, ctx: RenderContext): FragmentResult {
  const widthDim = parseDimension(getAttr(node, 'width'));
  const heightDim = parseDimension(getAttr(node, 'height'));
  const viewportWidth = parseNumber(getAttr(node, 'viewportWidth')) ?? widthDim?.value ?? ctx.fallbackSize;
  const viewportHeight = parseNumber(getAttr(node, 'viewportHeight')) ?? heightDim?.value ?? ctx.fallbackSize;
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);

  const defs: string[] = [];
  let body = renderVectorChildren(node.children, ctx, defs);

  const alpha = parseNumber(getAttr(node, 'alpha'));
  const tint = resolveColor(getAttr(node, 'tint'), ctx);
  const wrapperAttrs: string[] = [];

  if (alpha !== undefined && alpha < 1) {
    wrapperAttrs.push(`opacity="${fmtNum(clamp(alpha, 0, 1))}"`);
  }
  if (tint && tint.rgb !== 'transparent') {
    const filterId = nextId(ctx, 'tint');
    const floodOpacity = tint.alpha < 1 ? ` flood-opacity="${fmtNum(tint.alpha)}"` : '';
    defs.push(
      `<filter id="${filterId}"><feFlood flood-color="${tint.rgb}"${floodOpacity} result="flood"/><feComposite in="flood" in2="SourceAlpha" operator="in"/></filter>`,
    );
    wrapperAttrs.push(`filter="url(#${filterId})"`);
  }

  if (wrapperAttrs.length > 0 && body) {
    body = `<g ${wrapperAttrs.join(' ')}>${body}</g>`;
  }

  return {
    defs,
    body,
    width: w,
    height: h,
    widthLabel: widthDim?.label,
    heightLabel: heightDim?.label,
  };
}

/* ------------------------------------------------------------------ <shape> */

function roundedRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  tr: number,
  br: number,
  bl: number,
): string {
  const maxR = Math.min(w / 2, h / 2);
  const rTL = clamp(tl, 0, maxR);
  const rTR = clamp(tr, 0, maxR);
  const rBR = clamp(br, 0, maxR);
  const rBL = clamp(bl, 0, maxR);
  const x2 = x + w;
  const y2 = y + h;
  return [
    `M ${fmtNum(x + rTL)} ${fmtNum(y)}`,
    `L ${fmtNum(x2 - rTR)} ${fmtNum(y)}`,
    rTR > 0 ? `A ${fmtNum(rTR)} ${fmtNum(rTR)} 0 0 1 ${fmtNum(x2)} ${fmtNum(y + rTR)}` : '',
    `L ${fmtNum(x2)} ${fmtNum(y2 - rBR)}`,
    rBR > 0 ? `A ${fmtNum(rBR)} ${fmtNum(rBR)} 0 0 1 ${fmtNum(x2 - rBR)} ${fmtNum(y2)}` : '',
    `L ${fmtNum(x + rBL)} ${fmtNum(y2)}`,
    rBL > 0 ? `A ${fmtNum(rBL)} ${fmtNum(rBL)} 0 0 1 ${fmtNum(x)} ${fmtNum(y2 - rBL)}` : '',
    `L ${fmtNum(x)} ${fmtNum(y + rTL)}`,
    rTL > 0 ? `A ${fmtNum(rTL)} ${fmtNum(rTL)} 0 0 1 ${fmtNum(x + rTL)} ${fmtNum(y)}` : '',
    'Z',
  ].filter(Boolean).join(' ');
}

function renderShapeFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult {
  const shapeType = (getAttr(node, 'shape') ?? 'rectangle').trim().toLowerCase();
  const sizeNode = node.children.find((c) => c.localName === 'size');
  const solidNode = node.children.find((c) => c.localName === 'solid');
  const gradientNode = node.children.find((c) => c.localName === 'gradient');
  const strokeNode = node.children.find((c) => c.localName === 'stroke');
  const cornersNode = node.children.find((c) => c.localName === 'corners');

  const widthDim = sizeNode ? parseDimension(getAttr(sizeNode, 'width')) : undefined;
  const heightDim = sizeNode ? parseDimension(getAttr(sizeNode, 'height')) : undefined;

  const defaultW = shapeType === 'rectangle' || shapeType === 'line'
    ? Math.max(ctx.fallbackSize, DEFAULT_RECT_WIDTH)
    : Math.max(ctx.fallbackSize, 64);
  const defaultH = shapeType === 'line'
    ? DEFAULT_LINE_HEIGHT
    : shapeType === 'rectangle'
      ? Math.max(ctx.fallbackSize, DEFAULT_RECT_HEIGHT)
      : Math.max(ctx.fallbackSize, 64);

  const w = Math.max(1, overrideBox?.width ?? widthDim?.value ?? defaultW);
  const h = Math.max(1, overrideBox?.height ?? heightDim?.value ?? defaultH);

  const defs: string[] = [];
  let fillAttr = 'none';

  if (gradientNode) {
    const grad = buildShapeGradientDef(gradientNode, ctx, w, h);
    if (grad) {
      defs.push(grad.def);
      fillAttr = `url(#${grad.id})`;
    }
  } else if (solidNode) {
    const solidColor = resolveColor(getAttr(solidNode, 'color'), ctx);
    if (solidColor) {
      fillAttr = solidColor.css;
    }
  }

  let strokeWidth = 0;
  const strokeAttrs: string[] = [];
  if (strokeNode) {
    const strokeColor = resolveColor(getAttr(strokeNode, 'color'), ctx);
    strokeWidth = Math.max(0, parseNumber(getAttr(strokeNode, 'width')) ?? 1);
    if (strokeColor && strokeWidth > 0) {
      strokeAttrs.push(`stroke="${strokeColor.css}"`);
      strokeAttrs.push(`stroke-width="${fmtNum(strokeWidth)}"`);
      const dashWidth = parseNumber(getAttr(strokeNode, 'dashWidth')) ?? 0;
      const dashGap = parseNumber(getAttr(strokeNode, 'dashGap')) ?? 0;
      if (dashWidth > 0) {
        strokeAttrs.push(`stroke-dasharray="${fmtNum(dashWidth)} ${fmtNum(dashGap > 0 ? dashGap : dashWidth)}"`);
      }
    } else {
      strokeWidth = 0;
    }
  }

  const inset = strokeWidth / 2;
  const innerW = Math.max(1, w - strokeWidth);
  const innerH = Math.max(1, h - strokeWidth);
  const strokePart = strokeAttrs.length > 0 ? ` ${strokeAttrs.join(' ')}` : '';
  let body = '';

  if (shapeType === 'oval') {
    body = `<ellipse cx="${fmtNum(w / 2)}" cy="${fmtNum(h / 2)}" rx="${fmtNum(innerW / 2)}" ry="${fmtNum(innerH / 2)}" fill="${fillAttr}"${strokePart}/>`;
  } else if (shapeType === 'line') {
    const lineStroke = strokePart || ` stroke="#888888" stroke-width="1"`;
    body = `<line x1="${fmtNum(inset)}" y1="${fmtNum(h / 2)}" x2="${fmtNum(w - inset)}" y2="${fmtNum(h / 2)}"${lineStroke}/>`;
  } else if (shapeType === 'ring') {
    const cx = w / 2;
    const cy = h / 2;
    const minSide = Math.min(innerW, innerH);
    const innerRatio = Math.max(1, parseNumber(getAttr(node, 'innerRadiusRatio')) ?? 3);
    const thicknessRatio = Math.max(1, parseNumber(getAttr(node, 'thicknessRatio')) ?? 9);
    const innerR = clamp(parseNumber(getAttr(node, 'innerRadius')) ?? minSide / innerRatio, 0, minSide / 2 - 1);
    const thickness = clamp(parseNumber(getAttr(node, 'thickness')) ?? minSide / thicknessRatio, 1, minSide / 2 - innerR);
    const outerR = Math.min(minSide / 2, innerR + thickness);
    const ringPath = [
      `M ${fmtNum(cx + outerR)} ${fmtNum(cy)}`,
      `A ${fmtNum(outerR)} ${fmtNum(outerR)} 0 1 0 ${fmtNum(cx - outerR)} ${fmtNum(cy)}`,
      `A ${fmtNum(outerR)} ${fmtNum(outerR)} 0 1 0 ${fmtNum(cx + outerR)} ${fmtNum(cy)}`,
      `M ${fmtNum(cx + innerR)} ${fmtNum(cy)}`,
      `A ${fmtNum(innerR)} ${fmtNum(innerR)} 0 1 1 ${fmtNum(cx - innerR)} ${fmtNum(cy)}`,
      `A ${fmtNum(innerR)} ${fmtNum(innerR)} 0 1 1 ${fmtNum(cx + innerR)} ${fmtNum(cy)}`,
      'Z',
    ].join(' ');
    body = `<path d="${ringPath}" fill="${fillAttr}" fill-rule="evenodd"${strokePart}/>`;
  } else {
    // Default: rectangle
    const baseRadius = Math.max(0, parseNumber(cornersNode ? getAttr(cornersNode, 'radius') : undefined) ?? 0);
    const tl = Math.max(0, parseNumber(cornersNode ? getAttr(cornersNode, 'topLeftRadius') : undefined) ?? baseRadius);
    const tr = Math.max(0, parseNumber(cornersNode ? getAttr(cornersNode, 'topRightRadius') : undefined) ?? baseRadius);
    const br = Math.max(0, parseNumber(cornersNode ? getAttr(cornersNode, 'bottomRightRadius') : undefined) ?? baseRadius);
    const bl = Math.max(0, parseNumber(cornersNode ? getAttr(cornersNode, 'bottomLeftRadius') : undefined) ?? baseRadius);

    if (tl === tr && tr === br && br === bl) {
      const r = Math.min(tl, innerW / 2, innerH / 2);
      const radiusAttr = r > 0 ? ` rx="${fmtNum(r)}" ry="${fmtNum(r)}"` : '';
      body = `<rect x="${fmtNum(inset)}" y="${fmtNum(inset)}" width="${fmtNum(innerW)}" height="${fmtNum(innerH)}"${radiusAttr} fill="${fillAttr}"${strokePart}/>`;
    } else {
      const d = roundedRectPath(inset, inset, innerW, innerH, tl, tr, br, bl);
      body = `<path d="${d}" fill="${fillAttr}"${strokePart}/>`;
    }
  }

  return {
    defs,
    body,
    width: w,
    height: h,
    widthLabel: widthDim?.label,
    heightLabel: heightDim?.label,
  };
}

/* ------------------------------------------------------------------ wrappers & composite drawables */

function renderColorSwatchFragment(color: ParsedSvgColor, ctx: RenderContext, box?: { width: number; height: number }): FragmentResult {
  const w = Math.max(1, box?.width ?? ctx.fallbackSize);
  const h = Math.max(1, box?.height ?? ctx.fallbackSize);
  return {
    defs: [],
    body: `<rect x="0" y="0" width="${fmtNum(w)}" height="${fmtNum(h)}" fill="${color.css}"/>`,
    width: w,
    height: h,
  };
}

function renderDrawableRefOrChild(
  container: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const inlineChild = container.children.find((c) => DRAWABLE_ROOT_TAGS.has(c.localName));
  if (inlineChild) {
    return renderNodeFragment(inlineChild, ctx, overrideBox);
  }
  const drawableAttr = getAttr(container, 'drawable');
  if (drawableAttr) {
    const color = resolveColor(drawableAttr, ctx);
    if (color) {
      return renderColorSwatchFragment(color, ctx, overrideBox);
    }
    if (!isResourceRef(drawableAttr)) {
      ctx.unresolvedRefs.add(drawableAttr.trim());
    }
  }
  return undefined;
}

function renderLayerListFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const items = node.children.filter((c) => c.localName === 'item');
  const renderedLayers: Array<{
    fragment: FragmentResult;
    left: number;
    top: number;
    right: number;
    bottom: number;
    itemW?: number;
    itemH?: number;
  }> = [];

  for (const item of items) {
    const left = parseNumber(getAttr(item, 'left')) ?? 0;
    const top = parseNumber(getAttr(item, 'top')) ?? 0;
    const right = parseNumber(getAttr(item, 'right')) ?? 0;
    const bottom = parseNumber(getAttr(item, 'bottom')) ?? 0;
    const itemW = parseNumber(getAttr(item, 'width'));
    const itemH = parseNumber(getAttr(item, 'height'));
    const box = itemW && itemH ? { width: itemW, height: itemH } : overrideBox;
    const fragment = renderDrawableRefOrChild(item, ctx, box);
    if (fragment) {
      renderedLayers.push({ fragment, left, top, right, bottom, itemW, itemH });
    }
  }

  if (renderedLayers.length === 0) return undefined;

  const first = renderedLayers[0]!;
  const canvasW = Math.max(1, overrideBox?.width ?? first.itemW ?? first.fragment.width);
  const canvasH = Math.max(1, overrideBox?.height ?? first.itemH ?? first.fragment.height);

  const defs: string[] = [];
  const bodyParts: string[] = [];

  for (const layer of renderedLayers) {
    defs.push(...layer.fragment.defs);
    const x = layer.left;
    const y = layer.top;
    const w = Math.max(1, layer.itemW ?? canvasW - layer.left - layer.right);
    const h = Math.max(1, layer.itemH ?? canvasH - layer.top - layer.bottom);
    if (x === 0 && y === 0 && w === layer.fragment.width && h === layer.fragment.height) {
      bodyParts.push(`<g>${layer.fragment.body}</g>`);
    } else {
      bodyParts.push(
        `<svg x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(w)}" height="${fmtNum(h)}" viewBox="0 0 ${fmtNum(layer.fragment.width)} ${fmtNum(layer.fragment.height)}" preserveAspectRatio="none">${layer.fragment.body}</svg>`,
      );
    }
  }

  return {
    defs,
    body: bodyParts.join(''),
    width: canvasW,
    height: canvasH,
    widthLabel: first.fragment.widthLabel,
    heightLabel: first.fragment.heightLabel,
  };
}

function renderInsetFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const all = parseNumber(getAttr(node, 'inset')) ?? 0;
  const left = parseNumber(getAttr(node, 'insetLeft')) ?? all;
  const top = parseNumber(getAttr(node, 'insetTop')) ?? all;
  const right = parseNumber(getAttr(node, 'insetRight')) ?? all;
  const bottom = parseNumber(getAttr(node, 'insetBottom')) ?? all;

  const inner = renderDrawableRefOrChild(node, ctx, overrideBox);
  if (!inner) return undefined;

  const canvasW = Math.max(1, overrideBox?.width ?? inner.width + left + right);
  const canvasH = Math.max(1, overrideBox?.height ?? inner.height + top + bottom);
  const targetW = Math.max(1, canvasW - left - right);
  const targetH = Math.max(1, canvasH - top - bottom);

  return {
    defs: inner.defs,
    body: `<svg x="${fmtNum(left)}" y="${fmtNum(top)}" width="${fmtNum(targetW)}" height="${fmtNum(targetH)}" viewBox="0 0 ${fmtNum(inner.width)} ${fmtNum(inner.height)}" preserveAspectRatio="none">${inner.body}</svg>`,
    width: canvasW,
    height: canvasH,
    widthLabel: inner.widthLabel,
    heightLabel: inner.heightLabel,
  };
}

function renderRippleFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const rippleColor = resolveColor(getAttr(node, 'color'), ctx);
  const items = node.children.filter((c) => c.localName === 'item');
  const contentItems = items.filter((item) => getAttr(item, 'id') !== '@android:id/mask');
  const chosenItems = contentItems.length > 0 ? contentItems : items;

  const syntheticLayerList: XmlNode = {
    tag: 'layer-list',
    localName: 'layer-list',
    attrs: Object.create(null),
    children: chosenItems,
  };
  const rendered = renderLayerListFragment(syntheticLayerList, ctx, overrideBox);
  if (rendered) return rendered;
  if (rippleColor) {
    return renderColorSwatchFragment(rippleColor, ctx, overrideBox);
  }
  return undefined;
}

function renderTransformWrapperFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const inner = renderDrawableRefOrChild(node, ctx, overrideBox);
  if (!inner) return undefined;

  const transforms: string[] = [];
  if (node.localName === 'rotate') {
    const deg = parseNumber(getAttr(node, 'fromDegrees')) ?? 0;
    const px = parseFraction(getAttr(node, 'pivotX'), 0.5) * inner.width;
    const py = parseFraction(getAttr(node, 'pivotY'), 0.5) * inner.height;
    if (deg !== 0) {
      transforms.push(`rotate(${fmtNum(deg)}, ${fmtNum(px)}, ${fmtNum(py)})`);
    }
  } else if (node.localName === 'scale') {
    const sx = parseFraction(getAttr(node, 'scaleWidth'), 1);
    const sy = parseFraction(getAttr(node, 'scaleHeight'), 1);
    if (sx !== 1 || sy !== 1) {
      transforms.push(`scale(${fmtNum(sx)}, ${fmtNum(sy)})`);
    }
  }

  if (transforms.length === 0) return inner;
  return {
    ...inner,
    body: `<g transform="${transforms.join(' ')}">${inner.body}</g>`,
  };
}

function collectSelectorStates(node: XmlNode): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of node.children) {
    if (item.localName !== 'item') continue;
    for (const key of Object.keys(item.attrs)) {
      const stripped = key.startsWith('android:') ? key.slice('android:'.length) : key;
      if (stripped.startsWith('state_') && !seen.has(stripped)) {
        seen.add(stripped);
        ordered.push(stripped);
      }
    }
  }
  return ordered;
}

function stateMatches(activeStates: Record<string, boolean>, stateAttr: string, expected: boolean): boolean {
  const shortName = stateAttr.startsWith('state_') ? stateAttr.slice('state_'.length) : stateAttr;
  let actual: boolean;
  if (Object.hasOwn(activeStates, stateAttr)) {
    actual = Boolean(activeStates[stateAttr]);
  } else if (Object.hasOwn(activeStates, shortName)) {
    actual = Boolean(activeStates[shortName]);
  } else if (stateAttr === 'state_enabled') {
    actual = true;
  } else {
    actual = false;
  }
  return actual === expected;
}

function selectSelectorItem(node: XmlNode, activeStates: Record<string, boolean>): XmlNode | undefined {
  const items = node.children.filter((c) => c.localName === 'item');
  for (const item of items) {
    let matched = true;
    for (const [key, value] of Object.entries(item.attrs)) {
      const stripped = key.startsWith('android:') ? key.slice('android:'.length) : key;
      if (!stripped.startsWith('state_')) continue;
      const expected = value.trim().toLowerCase() === 'true';
      if (!stateMatches(activeStates, stripped, expected)) {
        matched = false;
        break;
      }
    }
    if (matched) return item;
  }
  return items.at(-1);
}

function renderSelectorFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  const matched = selectSelectorItem(node, ctx.states);
  if (!matched) return undefined;
  return renderDrawableRefOrChild(matched, ctx, overrideBox);
}

function renderAnimatedVectorFragment(node: XmlNode, ctx: RenderContext): FragmentResult | undefined {
  for (const child of node.children) {
    if (child.tag === 'aapt:attr' || child.localName === 'attr') {
      const name = child.attrs['name'];
      if (name === 'drawable' || name === 'android:drawable') {
        const vec = child.children.find((c) => c.localName === 'vector');
        if (vec) return renderVectorFragment(vec, ctx);
      }
    }
  }
  const drawableAttr = getAttr(node, 'drawable');
  if (drawableAttr) {
    ctx.unresolvedRefs.add(drawableAttr.trim());
  }
  return undefined;
}

function renderNodeFragment(
  node: XmlNode,
  ctx: RenderContext,
  overrideBox?: { width: number; height: number },
): FragmentResult | undefined {
  switch (node.localName) {
    case 'vector':
      return renderVectorFragment(node, ctx);
    case 'shape':
      return renderShapeFragment(node, ctx, overrideBox);
    case 'selector':
      return renderSelectorFragment(node, ctx, overrideBox);
    case 'layer-list':
      return renderLayerListFragment(node, ctx, overrideBox);
    case 'inset':
      return renderInsetFragment(node, ctx, overrideBox);
    case 'ripple':
      return renderRippleFragment(node, ctx, overrideBox);
    case 'rotate':
    case 'scale':
    case 'clip':
      return renderTransformWrapperFragment(node, ctx, overrideBox);
    case 'animated-vector':
      return renderAnimatedVectorFragment(node, ctx);
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ public API */

function rootKindOf(localName: string): AndroidDrawableKind {
  switch (localName) {
    case 'vector':
    case 'shape':
    case 'selector':
    case 'layer-list':
    case 'inset':
    case 'ripple':
      return localName;
    case 'rotate':
    case 'scale':
    case 'clip':
      return 'layer-list';
    default:
      return 'unsupported';
  }
}

/**
 * Parses an Android XML Drawable and renders it into a safe standalone SVG string.
 */
export function renderAndroidDrawableSvg(
  xml: string,
  options?: AndroidDrawableRenderOptions,
): AndroidDrawableRenderResult {
  const parsed = parseXml(xml);
  if (!parsed.root) {
    return {
      kind: 'unsupported',
      warning: parsed.error ?? 'Invalid XML',
    };
  }

  const root = parsed.root;
  const kind = rootKindOf(root.localName);
  const ctx: RenderContext = {
    states: options?.states ?? {},
    colorMap: options?.colorMap,
    unresolvedColor: options?.unresolvedColor ?? '#64748b',
    fallbackSize: Math.max(1, options?.fallbackSize ?? DEFAULT_FALLBACK_SIZE),
    unresolvedRefs: new Set(),
    warnings: [],
    idCounter: 0,
  };

  if (root.localName === 'animated-vector') {
    const fragment = renderAnimatedVectorFragment(root, ctx);
    const unresolvedRefs = ctx.unresolvedRefs.size > 0 ? [...ctx.unresolvedRefs] : undefined;
    if (fragment) {
      return {
        kind: 'vector',
        svg: wrapSvg(fragment),
        widthLabel: fragment.widthLabel,
        heightLabel: fragment.heightLabel,
        viewport: { width: fragment.width, height: fragment.height },
        ...(unresolvedRefs ? { unresolvedRefs } : {}),
        warning: 'Static frame preview of animated-vector',
      };
    }
    return {
      kind: 'unsupported',
      ...(unresolvedRefs ? { unresolvedRefs } : {}),
      warning: 'animated-vector references an external drawable',
    };
  }

  if (kind === 'unsupported') {
    return {
      kind: 'unsupported',
      warning: `Unsupported root element <${root.localName}>`,
    };
  }

  const availableStates = root.localName === 'selector' ? collectSelectorStates(root) : undefined;
  const fragment = renderNodeFragment(root, ctx);
  const unresolvedRefs = ctx.unresolvedRefs.size > 0 ? [...ctx.unresolvedRefs] : undefined;
  const warning = ctx.warnings.length > 0 ? ctx.warnings.join('; ') : undefined;

  if (!fragment) {
    return {
      kind,
      ...(availableStates?.length ? { availableStates } : {}),
      ...(unresolvedRefs ? { unresolvedRefs } : {}),
      warning: warning ?? (unresolvedRefs ? 'Drawable references external resources that cannot be resolved locally' : 'No renderable content'),
    };
  }

  return {
    kind,
    svg: wrapSvg(fragment),
    ...(fragment.widthLabel ? { widthLabel: fragment.widthLabel } : {}),
    ...(fragment.heightLabel ? { heightLabel: fragment.heightLabel } : {}),
    viewport: { width: fragment.width, height: fragment.height },
    ...(availableStates?.length ? { availableStates } : {}),
    ...(unresolvedRefs ? { unresolvedRefs } : {}),
    ...(warning ? { warning } : {}),
  };
}
