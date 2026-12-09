/**
 * Remove ANSI/VT control sequences and OSC/DCS strings from terminal output while
 * keeping printable text (and newlines/tabs). We never interpret the resulting text
 * as state; it is only scanned for id-like tokens.
 */
export declare function stripTerminalSequences(input: string): string;
