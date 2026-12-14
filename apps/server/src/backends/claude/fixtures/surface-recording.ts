import { readFileSync } from 'node:fs';
import { decodeSurfaceGrid, type TerminalSurfaceFrame } from '../../../../../../packages/plugin-api/src/kit/surface-grid.js';

export interface RecordedSurfaceFrame extends Pick<TerminalSurfaceFrame,
  'cols' | 'rows' | 'cursorX' | 'cursorY' | 'cursorVisible' | 'alternateScreen' | 'paneInMode' | 'paneDead'
  | 'coverage' | 'outputRevision' | 'quietMs'> {
  number: number;
  elapsedMs: number;
  lastOutputMs?: number;
  rawLines: readonly string[];
}

export interface SurfaceRecording {
  cliVersion: string;
  scenario: string;
  frames: RecordedSurfaceFrame[];
  /** A single key (or non-submitting paste) sent immediately after the numbered frame. */
  inputs?: RecordedSurfaceInput[];
}

export type RecordedSurfaceInput = { after: number } & ({ key: string } | { paste: string });

export function readSurfaceRecording(path: string | URL): SurfaceRecording {
  return JSON.parse(readFileSync(path, 'utf8')) as SurfaceRecording;
}

export function replaySurfaceFrame(recording: SurfaceRecording, sample: RecordedSurfaceFrame): TerminalSurfaceFrame {
  const { number, elapsedMs, lastOutputMs, rawLines, ...metadata } = sample;
  const grid = decodeSurfaceGrid(rawLines, { cols: sample.cols, rows: sample.rows, styled: true });
  return {
    ...metadata,
    terminalId: recording.scenario,
    paneId: '%0',
    epoch: 0,
    frameId: number,
    capturedAt: elapsedMs,
    lastOutputAt: lastOutputMs,
    ...(grid.truncated ? { truncated: true } : {}),
    grid,
  };
}
