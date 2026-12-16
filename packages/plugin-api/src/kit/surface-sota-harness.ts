import {
  type CellGrid,
  type CellGridRow,
  type TerminalSurfaceFrame,
  type TerminalSurfaceModes,
} from './surface-grid.js';
import { surfaceFrameFromString, type TuiSurfaceProfile } from './surface.js';

export const RULE = '─────────────────────';

export const RULE_PATTERN = /^─{8,}$/;

export const profile: TuiSurfaceProfile = {
  supportedBuffers: ['normal'],
  allowSoftwareCursor: true,
  placeholderStyles: ['dim'],
  locateComposer(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => RULE_PATTERN.test(grid.rowText(y)?.trimEnd() ?? ''));
    if (top === undefined) return undefined;
    let bottom = top + 2;
    while (bottom < grid.rows && !RULE_PATTERN.test(grid.rowText(bottom)?.trimEnd() ?? '')) bottom++;
    if (bottom >= grid.rows || grid.cell(0, top + 1)?.char !== '❯') return undefined;
    return {
      top, bottom: bottom + 1, left: 0, right: grid.cols,
      input: { top: top + 1, bottom, left: 2, right: grid.cols },
      continuationLeft: 2,
      hint: { x: 2, y: top + 1 },
    };
  },
  locateStatus(grid, composer) {
    return composer.top >= 2 ? { left: 0, right: grid.cols, top: composer.top - 2, bottom: composer.top } : undefined;
  },
  locateOverlay(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y)?.startsWith('Approve:'));
    return top === undefined ? undefined : { left: 0, right: grid.cols, top, bottom: grid.rows };
  },
  foreground(grid, { status }) {
    const line = status && grid.rowText(status.bottom - 1);
    if (line?.startsWith('Working…')) return 'busy';
    if (line?.startsWith('  ')) return 'ambiguous';
    return 'ready';
  },
  background: () => 'none',
};

export function makeFrame(opts: {
  status?: string;
  draftLines?: readonly string[];
  footer?: string;
  terminalId?: string;
  paneId?: string;
  epoch?: number;
  frameId?: number;
  outputRevision?: number;
  capturedAt?: number;
  quietMs?: number;
  coverage?: 'continuous' | 'gap' | 'detached';
  cols?: number;
  cursorX?: number;
  cursorY?: number;
  passwordInput?: boolean;
  syncActive?: boolean;
  modes?: TerminalSurfaceModes;
  softWrappedRows?: ReadonlySet<number>;
} = {}): TerminalSurfaceFrame {
  const cols = opts.cols ?? 60;
  const ruleLine = '─'.repeat(Math.min(RULE.length, cols));
  const draftLines = opts.draftLines ?? [''];
  const lines = [
    'Transcript',
    '',
    opts.status ?? 'Ready',
    ruleLine,
    `❯ ${draftLines[0] ?? ''}`,
    ...draftLines.slice(1).map(line => `  ${line}`),
    ruleLine,
    opts.footer ?? 'Enter:send',
  ];
  const cursorY = opts.cursorY ?? 4;
  const cursorX = opts.cursorX ?? 2 + (draftLines[0]?.length ?? 0);
  const base = surfaceFrameFromString(lines.join('\n'), {
    cols,
    styleAvailable: true,
    terminalId: opts.terminalId ?? 'term-1',
    paneId: opts.paneId ?? 'pane-1',
    epoch: opts.epoch ?? 1,
    frameId: opts.frameId ?? 1,
    capturedAt: opts.capturedAt ?? 1_000,
    cursorVisible: true,
    cursorX,
    cursorY,
    passwordInput: opts.passwordInput,
    modes: opts.modes,
  });
  let grid: CellGrid = base.grid;
  if (opts.softWrappedRows) {
    const wrapped = opts.softWrappedRows;
    grid = {
      cols: base.grid.cols,
      rows: base.grid.rows,
      styleAvailable: base.grid.styleAvailable,
      truncated: base.grid.truncated,
      row(y): CellGridRow | undefined {
        const inner = base.grid.row(y);
        return inner ? { ...inner, softWrapped: wrapped.has(y) } : undefined;
      },
      cell: (x, y) => base.grid.cell(x, y),
      rowText: y => base.grid.rowText(y),
      styledRuns: y => base.grid.styledRuns(y),
      plainText: () => base.grid.plainText(),
    };
  }
  return {
    ...base,
    grid,
    coverage: opts.coverage ?? 'continuous',
    ...(opts.outputRevision !== undefined ? { outputRevision: opts.outputRevision } : {}),
    ...(opts.quietMs !== undefined ? { quietMs: opts.quietMs } : {}),
    ...(opts.syncActive !== undefined ? { syncActive: opts.syncActive } : {}),
  };
}

export function attachRowMeta(
  frame: TerminalSurfaceFrame,
  rowIds?: readonly string[],
  dirtyRows?: ReadonlySet<number>,
  frameDirty?: TerminalSurfaceFrame['dirty'],
): TerminalSurfaceFrame {
  const grid: CellGrid = {
    cols: frame.grid.cols,
    rows: frame.grid.rows,
    styleAvailable: frame.grid.styleAvailable,
    truncated: frame.grid.truncated,
    row(y): CellGridRow | undefined {
      const inner = frame.grid.row(y);
      if (!inner) return undefined;
      return {
        ...inner,
        ...(rowIds?.[y] !== undefined ? { rowId: rowIds[y] } : {}),
        ...(dirtyRows !== undefined ? { dirty: dirtyRows.has(y) } : {}),
      };
    },
    cell: (x, y) => frame.grid.cell(x, y),
    rowText: y => frame.grid.rowText(y),
    styledRuns: y => frame.grid.styledRuns(y),
    plainText: () => frame.grid.plainText(),
  };
  return {
    ...frame,
    grid,
    ...(frameDirty !== undefined ? { dirty: frameDirty } : {}),
  };
}
