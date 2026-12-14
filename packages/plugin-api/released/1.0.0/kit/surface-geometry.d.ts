import type { Cell, CellColor, CellGrid, CellGridRow, CellStyleRun } from './surface-grid.js';
/** Engine-authorized row sub-range of a `CellGrid`; out-of-range rows are physically unreadable. */
export interface GridSlice {
    readonly cols: number;
    readonly top: number;
    readonly bottom: number;
    readonly styleAvailable: boolean;
    row(y: number): CellGridRow | undefined;
    cell(x: number, y: number): Cell | undefined;
    rowText(y: number): string | undefined;
    styledRuns(y: number): readonly CellStyleRun[];
    nonEmptyRows(): ReadonlyArray<{
        readonly y: number;
        readonly text: string;
    }>;
}
/** Contiguous physical row block sharing a dominant non-default background color. */
export interface BackgroundBand {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly bg: Exclude<CellColor, 'default'>;
}
/** Restrict a `CellGrid` to physical rows `[top, bottom)`, clamping to `[0, grid.rows]`. */
export declare function sliceGrid(grid: CellGrid, top: number, bottom: number): GridSlice;
/** Detect contiguous physical row bands sharing a dominant non-default background color. */
export declare function findBackgroundBands(grid: CellGrid, options?: {
    readonly minWidth?: number;
    readonly minWidthRatio?: number;
}): BackgroundBand[];
/** Whether the first non-whitespace cell on row `y` carries SGR dim (false when styles are unavailable). */
export declare function rowStartsDim(grid: CellGrid, y: number): boolean;
