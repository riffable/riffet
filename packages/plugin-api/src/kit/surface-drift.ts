import { createHash } from 'node:crypto';
import { isNativeBackendId } from '@riffet/contracts';
import { z } from 'zod';
import type { Cell, CellGrid, TerminalSurfaceFrame } from './surface-grid.js';
import type { SurfaceReading, SurfaceReason, SurfaceZone } from './surface.js';

const MAX_ROWS = 20;
const MAX_COLS = 120;
const GLYPHS = '─│┌┐└┘├┤┬┴┼╭╮╯╰→❯>☐☑';
const SKELETON_CHARS = new RegExp(`^[ LDWS?${GLYPHS}]*$`, 'u');
const RELEASE = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/;
const CURSOR_RELEASE = /^v?(20\d{2}\.(?:0[1-9]|1[0-2])\.(?:0[1-9]|[12]\d|3[01])-[a-f0-9]{7})$/;
const BACKEND_ID = z.string().refine(isNativeBackendId);
const REASONS = [
  'pane_dead', 'terminal_blocker', 'password_input', 'alt_screen', 'geometry_unknown', 'stale_frame',
  'missing_composer', 'focus_unknown', 'focus_conflict', 'footer', 'dialog',
  'subagent_composer', 'foreground_busy', 'foreground_unknown', 'ambiguous_status',
  'status_activity', 'output_growth',
] as const satisfies readonly SurfaceReason[];
const coverageSchema = z.enum(['continuous', 'gap', 'detached']);
const reasonSchema = z.enum(REASONS);
const opSchema = z.enum(['observe', 'paste', 'enter', 'wipe', 'navigate']);
const stageSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const modesSchema = z.object({
  bracketedPaste: z.boolean().optional(),
  passwordInput: z.boolean().optional(),
});
const indexSchema = z.int().nonnegative();
const zoneSchema = z.object({ left: indexSchema, right: indexSchema, top: indexSchema, bottom: indexSchema });
const zonesSchema = z.object({
  composer: zoneSchema.extend({ input: zoneSchema }).optional(),
  status: zoneSchema.optional(),
  footer: zoneSchema.optional(),
  overlay: zoneSchema.optional(),
  transcript: zoneSchema.optional(),
});
const layoutSchema = z.object({
  backendId: BACKEND_ID,
  profileId: BACKEND_ID,
  cols: indexSchema,
  rows: indexSchema,
  cursorX: z.int(),
  cursorY: z.int(),
  cursorVisible: z.boolean(),
  alternateScreen: z.boolean(),
  paneInMode: z.boolean(),
  paneDead: z.boolean(),
  zones: zonesSchema,
  skeleton: z.array(z.object({
    row: indexSchema,
    cells: z.string().max(MAX_COLS).regex(SKELETON_CHARS),
    // One digit per physical column. Bits, from least significant: dim, inverse, bold.
    styles: z.string().max(MAX_COLS).regex(/^[0-7]*$/).optional(),
  })).max(MAX_ROWS),
});
const sampleSchema = layoutSchema.extend({
  cliVersion: z.string().optional(),
  coverage: coverageSchema,
  quietMs: z.number().nonnegative().optional(),
  reason: reasonSchema.optional(),
  op: opSchema.optional(),
  stage: stageSchema.optional(),
  modes: modesSchema.optional(),
  id: z.string().regex(/^[0-9a-f]{64}$/),
});

export type SurfaceDriftOp = z.infer<typeof opSchema>;

export interface SurfaceDriftMeta {
  readonly backendId: string;
  readonly profileId: string;
  readonly cliVersion?: string;
  readonly op?: SurfaceDriftOp;
  readonly stage?: string;
  readonly modes?: { readonly bracketedPaste?: boolean; readonly passwordInput?: boolean };
}

export type SurfaceDriftSample = z.infer<typeof sampleSchema>;

function safeVersion(backendId: string, version: string | undefined): string | undefined {
  if (typeof version !== 'string') return undefined;
  return RELEASE.exec(version)?.[1] ?? (backendId === 'cursor' ? CURSOR_RELEASE.exec(version)?.[1] : undefined);
}

function bounds(zone: SurfaceZone | undefined, cols: number, rows: number): SurfaceZone | undefined {
  if (!zone) return undefined;
  const { left, right, top, bottom } = zone;
  if (![left, right, top, bottom].every(Number.isSafeInteger)) return undefined;
  if (left < 0 || left >= right || right > cols || top < 0 || top >= bottom || bottom > rows) return undefined;
  return { left, right, top, bottom };
}

function cellClass(cell: Cell | undefined): string {
  if (!cell) return '?';
  if (cell.continuation || cell.width === 2) return 'W';
  const { char } = cell;
  if (typeof char !== 'string') return '?';
  if (char === ' ' || (char.length === 1 && GLYPHS.includes(char))) return char;
  if (/^\p{Letter}/u.test(char)) return 'L';
  if (/^\p{Number}/u.test(char)) return 'D';
  return 'S';
}

function rowSkeleton(grid: CellGrid, cols: number, rows: number): z.infer<typeof layoutSchema>['skeleton'] {
  let end = rows;
  while (end > MAX_ROWS && !(grid.rowText(end - 1) ?? '').trim()) end--;
  const skeleton = [];
  for (let row = Math.max(0, end - MAX_ROWS); row < end; row++) {
    let cells = '';
    let styles = '';
    let hasStyle = false;
    for (let x = 0; x < Math.min(cols, MAX_COLS); x++) {
      const cell = grid.cell(x, row);
      cells += cellClass(cell);
      const style = cell?.style;
      const bits = (style?.dim === true ? 1 : 0) | (style?.inverse === true ? 2 : 0) | (style?.bold === true ? 4 : 0);
      styles += bits;
      hasStyle ||= bits !== 0;
    }
    skeleton.push({ row, cells, ...(hasStyle ? { styles } : {}) });
  }
  return skeleton;
}

function fingerprint(layout: z.infer<typeof layoutSchema>): string {
  return createHash('sha256').update(JSON.stringify(layout)).digest('hex');
}

function projectModes(
  bracketedPaste: unknown,
  passwordInput: unknown,
): { bracketedPaste?: boolean; passwordInput?: boolean } | undefined {
  const bp = typeof bracketedPaste === 'boolean' ? bracketedPaste : undefined;
  const pw = typeof passwordInput === 'boolean' ? passwordInput : undefined;
  if (bp === undefined && pw === undefined) return undefined;
  return {
    ...(bp !== undefined ? { bracketedPaste: bp } : {}),
    ...(pw !== undefined ? { passwordInput: pw } : {}),
  };
}

/** Project a frame to a fixed vocabulary of cell classes, style bits and layout metadata. */
export function redactSurfaceDriftSample(
  frame: TerminalSurfaceFrame, reading: SurfaceReading, meta: SurfaceDriftMeta,
): SurfaceDriftSample | undefined {
  const backend = BACKEND_ID.safeParse(meta.backendId);
  if (!backend.success || backend.data !== meta.profileId) return undefined;
  const { cols, rows, cursorX, cursorY, quietMs } = frame;
  if (![cols, rows].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const { composer, status, footer, overlay, transcript } = reading.zones;
  const composerBounds = bounds(composer, cols, rows);
  const input = bounds(composer?.input, cols, rows);
  const layout = layoutSchema.safeParse({
    backendId: backend.data,
    profileId: backend.data,
    cols, rows,
    cursorX: Number.isSafeInteger(cursorX) ? cursorX : -1,
    cursorY: Number.isSafeInteger(cursorY) ? cursorY : -1,
    cursorVisible: frame.cursorVisible === true,
    alternateScreen: frame.alternateScreen === true,
    paneInMode: frame.paneInMode === true,
    paneDead: frame.paneDead === true,
    zones: {
      composer: composerBounds && input ? { ...composerBounds, input } : undefined,
      status: bounds(status, cols, rows),
      footer: bounds(footer, cols, rows),
      overlay: bounds(overlay, cols, rows),
      transcript: bounds(transcript, cols, rows),
    },
    skeleton: rowSkeleton(frame.grid, cols, rows),
  });
  if (!layout.success) return undefined;
  const coverage = coverageSchema.safeParse(frame.coverage);
  const reason = reasonSchema.safeParse(reading.reason);
  const op = opSchema.safeParse(meta.op);
  const stage = stageSchema.safeParse(meta.stage);
  const modes = projectModes(
    frame.modes?.bracketedPaste !== undefined ? frame.modes.bracketedPaste : meta.modes?.bracketedPaste,
    frame.passwordInput !== undefined ? frame.passwordInput : meta.modes?.passwordInput,
  );
  return {
    ...layout.data,
    cliVersion: safeVersion(backend.data, meta.cliVersion),
    coverage: coverage.success ? coverage.data : 'gap',
    quietMs: typeof quietMs === 'number' && Number.isFinite(quietMs) && quietMs >= 0 ? Math.floor(quietMs) : undefined,
    reason: reason.success ? reason.data : undefined,
    ...(op.success ? { op: op.data } : {}),
    ...(stage.success ? { stage: stage.data } : {}),
    ...(modes ? { modes } : {}),
    id: fingerprint(layout.data),
  };
}

/** Validate a local sample and project away unexpected fields before retaining it again. */
export function parseSurfaceDriftSample(input: unknown): SurfaceDriftSample | undefined {
  const parsed = sampleSchema.safeParse(input);
  if (!parsed.success) return undefined;
  const { cliVersion, coverage, quietMs, reason, op, stage, modes, id, ...layout } = parsed.data;
  if (layout.backendId !== layout.profileId || id !== fingerprint(layout)) return undefined;
  const projectedModes = projectModes(modes?.bracketedPaste, modes?.passwordInput);
  return {
    ...layout,
    cliVersion: safeVersion(layout.backendId, cliVersion),
    coverage,
    quietMs,
    reason,
    ...(op !== undefined ? { op } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(projectedModes ? { modes: projectedModes } : {}),
    id,
  };
}
