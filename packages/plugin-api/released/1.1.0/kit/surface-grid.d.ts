export type CellColor = 'default' | {
    readonly kind: 'indexed';
    readonly value: number;
} | {
    readonly kind: 'rgb';
    readonly r: number;
    readonly g: number;
    readonly b: number;
};
export interface CellStyle {
    readonly fg: CellColor;
    readonly bg: CellColor;
    readonly dim: boolean;
    readonly bold: boolean;
    readonly inverse: boolean;
    readonly underline: boolean;
}
export interface Cell {
    readonly char: string;
    readonly width: 0 | 1 | 2;
    readonly continuation: boolean;
    readonly style: CellStyle;
}
export interface CellStyleRun {
    readonly start: number;
    /** Exclusive end in physical columns. */
    readonly end: number;
    readonly style: CellStyle;
}
export interface CellGridRow {
    readonly text: string;
    readonly geometryUnknown?: boolean;
    /** True when this physical row soft-wrapped onto the following row (natively reported by riffet-mux). */
    readonly softWrapped?: boolean;
    /** Native physical row identity reported by the terminal host, used to separate scroll growth from in-place updates. */
    readonly rowId?: string;
    /** True when the terminal host marked this physical row repainted in the latest update. */
    readonly dirty?: boolean;
}
export interface TerminalSurfaceModes {
    readonly bracketedPaste: boolean;
    readonly applicationCursor: boolean;
    readonly focusReporting: boolean;
    readonly kittyKeyboardFlags: number;
}
export interface CellGrid {
    readonly cols: number;
    readonly rows: number;
    readonly styleAvailable: boolean;
    readonly truncated: boolean;
    row(y: number): CellGridRow | undefined;
    cell(x: number, y: number): Cell | undefined;
    rowText(y: number): string | undefined;
    styledRuns(y: number): readonly CellStyleRun[];
    plainText(): string;
}
export interface TerminalWriteReceipt {
    /** The host finished writing this operation to the PTY. Absent on queue-only hosts. */
    readonly writeComplete?: boolean;
    readonly bytesWritten?: number;
    readonly outputRevision?: number;
    readonly surfaceEpoch?: number;
}
export interface TerminalSurfaceFrame {
    readonly terminalId: string;
    readonly paneId: string;
    readonly epoch: number;
    readonly streamId?: string;
    readonly frameId: number;
    readonly outputRevision?: number;
    readonly capturedAt: number;
    readonly lastOutputAt?: number;
    readonly quietMs?: number;
    readonly coverage: 'continuous' | 'gap' | 'detached';
    readonly cols: number;
    readonly rows: number;
    readonly cursorX: number;
    readonly cursorY: number;
    readonly cursorVisible: boolean;
    readonly alternateScreen: boolean;
    readonly paneInMode: boolean;
    readonly paneDead: boolean;
    readonly truncated?: boolean;
    readonly grid: CellGrid;
    readonly dirty?: 'none' | 'partial' | 'full';
    readonly passwordInput?: boolean;
    readonly surfaceEpoch?: number;
    readonly syncActive?: boolean;
    readonly modes?: TerminalSurfaceModes;
    readonly cursorVisualStyle?: 'bar' | 'block' | 'underline' | 'block_hollow';
    readonly overscanAbove?: number;
    readonly overscanBelow?: number;
    /** Captured physical rows above the viewport when overscanAbove > 0 (oldest to newest). */
    readonly overscanAboveRows?: readonly CellGridRow[];
    /** Captured physical rows below the viewport when overscanBelow > 0 (top to bottom). */
    readonly overscanBelowRows?: readonly CellGridRow[];
}
interface DecodeOptions {
    readonly cols: number;
    readonly rows: number;
    readonly styled: boolean;
    readonly maxCells?: number;
}
/** Decode a tmux capture. Each input string is a physical row with octal escapes already decoded. */
export declare function decodeSurfaceGrid(rawLines: readonly string[], { cols, rows, styled, maxCells }: DecodeOptions): CellGrid;
export {};
