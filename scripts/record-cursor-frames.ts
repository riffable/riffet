import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decodeSurfaceGrid, parseSurfaceTrace, serializeGridRowsWithSgr } from '@riffet/plugin-api/kit';
import type { RecordedSurfaceFrame, RecordedSurfaceInput, SurfaceRecording } from '../apps/server/src/backends/claude/fixtures/surface-recording.js';
import { muxRequestOnce } from '../apps/server/src/terminal/mux-client.js';
import { buildMuxSurfaceFrame, type MuxSurfaceFramePayload } from '../apps/server/src/terminal/mux-surface.js';
import { replayTraceSnapshotsWithMux } from './cli-compat/surface-trace-capture.js';
import { surfaceRedactor, writeSurfaceRecording, type SurfaceCapture } from './record-claude-frame-io.js';

const BUILD = /^\d+\.\d+\.\d+-[0-9a-f]{7,40}$/;
const VALID_KEY = /^[A-Za-z][A-Za-z0-9+-]{0,23}$/;

function replayCapture(scenario: string, sample: RecordedSurfaceFrame, paneId = 'mux:0'): SurfaceCapture {
  const { number, elapsedMs, lastOutputMs, rawLines, ...metadata } = sample;
  if (!Number.isSafeInteger(number) || !Number.isFinite(elapsedMs) || rawLines.length > metadata.rows
    || !rawLines.every(line => typeof line === 'string') || metadata.cols < 1 || metadata.rows < 1) {
    throw new Error('Invalid Cursor surface capture');
  }
  return {
    rawLines,
    frame: {
      ...metadata,
      terminalId: scenario,
      paneId,
      epoch: 0,
      frameId: number,
      capturedAt: elapsedMs,
      lastOutputAt: lastOutputMs,
      grid: decodeSurfaceGrid(rawLines, { cols: sample.cols, rows: sample.rows, styled: true }),
    },
  };
}

/** Snapshot one structured surface frame directly from an isolated `riffet-mux` Unix socket. */
export async function captureMuxSurface(socket: string, scenario: string): Promise<SurfaceCapture> {
  if (!isAbsolute(socket)) throw new Error('Use an absolute isolated riffet-mux socket path');
  const response = await muxRequestOnce<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(
    socket,
    'surface_frame',
    {},
    5_000,
  );
  const payload = response && typeof response === 'object' && 'frame' in response && response.frame
    ? response.frame
    : (response as MuxSurfaceFramePayload);
  const built = buildMuxSurfaceFrame(scenario, 0, payload, () => 1);
  if (!built) throw new Error('Could not capture a valid surface frame from the requested riffet-mux socket');
  const rawLines = built.frame.grid.styleAvailable
    ? serializeGridRowsWithSgr(built.frame.grid)
    : built.raw;
  return { frame: built.frame, rawLines };
}

/** Replay a recorded asciicast `.cast` trace through `riffet-mux replay --at-actions` into surface captures. */
export function capturesFromTrace(
  tracePath: string,
  scenario: string,
): { version?: string; captures: SurfaceCapture[]; inputs?: RecordedSurfaceInput[] } {
  const resolvedPath = resolve(tracePath);
  const { header } = parseSurfaceTrace(readFileSync(resolvedPath, 'utf8'));
  const snapshots = replayTraceSnapshotsWithMux(resolvedPath, {
    atActions: true,
    terminalId: scenario,
    epoch: 0,
  });
  if (snapshots.length === 0) throw new Error('Trace replay produced no surface frames');
  const captures: SurfaceCapture[] = snapshots.map(({ frame }) => ({
    frame,
    rawLines: frame.grid.styleAvailable
      ? serializeGridRowsWithSgr(frame.grid)
      : Array.from({ length: frame.rows }, (_, y) => frame.grid.rowText(y) ?? ''),
  }));
  const extractedInputs: RecordedSurfaceInput[] = [];
  for (let index = 0; index < snapshots.length - 1; index++) {
    const snapshot = snapshots[index]!;
    if (snapshot.event !== 'k' || !snapshot.data) continue;
    try {
      const parsed = JSON.parse(snapshot.data) as unknown;
      if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'string' && VALID_KEY.test(parsed[0])) {
        extractedInputs.push({ after: index + 1, key: parsed[0] });
      }
    } catch {
      // Ignore redacted or non-JSON key metadata when deriving transition inputs.
    }
  }
  return {
    ...(header.cliVersion ? { version: header.cliVersion } : {}),
    captures,
    ...(extractedInputs.length > 0 ? { inputs: extractedInputs } : {}),
  };
}

type RawInput = { before: number; keys?: string[]; paste?: string };
type RawRecording = Omit<SurfaceRecording, 'inputs'> & { inputs?: Array<RecordedSurfaceInput | RawInput> };

function importInputs(inputs: RawRecording['inputs'], samples: readonly RecordedSurfaceFrame[]): RecordedSurfaceInput[] | undefined {
  return inputs?.map(input => {
    const source = 'before' in input ? input.before : input.after;
    const index = samples.findIndex(sample => sample.number === source);
    if (index < 0) throw new Error('Cursor input references a missing frame');
    if ('paste' in input && typeof input.paste === 'string') return { after: index + 1, paste: input.paste };
    const key = 'key' in input ? input.key : 'keys' in input && input.keys?.length === 1 ? input.keys[0] : undefined;
    if (!key || !VALID_KEY.test(key)) throw new Error('Cursor transition requires a single key name');
    return { after: index + 1, key };
  });
}

export async function recordCursorFrames(args: readonly string[], defaultOut: string): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: {
    from: { type: 'string' }, socket: { type: 'string' }, trace: { type: 'string' }, version: { type: 'string' },
    project: { type: 'string' }, out: { type: 'string' },
  } });
  const [scenario] = positionals;
  if (positionals.length !== 1 || !scenario || !/^[a-z\d-]+$/.test(scenario)) throw new Error('Pass one Cursor frame scenario name');
  const sourceModes = Number(Boolean(values.from)) + Number(Boolean(values.socket)) + Number(Boolean(values.trace));
  if (sourceModes !== 1 || (values.from && values.version) || (values.socket && !values.version)) {
    throw new Error('Use --from <capture.json>, --socket <mux-socket> --version <build>, or --trace <path.cast> [--version <build>]');
  }

  let version: string | undefined;
  let captures: SurfaceCapture[];
  let inputs: RecordedSurfaceInput[] | undefined;

  if (values.from) {
    const recording = JSON.parse(readFileSync(values.from, 'utf8')) as RawRecording;
    version = recording.cliVersion;
    captures = recording.frames.map(sample => replayCapture(scenario, sample));
    inputs = importInputs(recording.inputs, recording.frames);
  } else if (values.trace) {
    const replayed = capturesFromTrace(values.trace, scenario);
    version = values.version ?? replayed.version;
    captures = replayed.captures;
    inputs = replayed.inputs;
  } else {
    version = values.version;
    captures = [await captureMuxSurface(values.socket!, scenario)];
  }

  if (!version || !BUILD.test(version)) throw new Error('Cursor frames require the full CLI build with its suffix');
  const sourcePath = values.from ?? values.socket ?? values.trace!;
  const scratch = dirname(resolve(sourcePath));
  const project = resolve(values.project ?? join(scratch, 'work'));
  const redact = surfaceRedactor(scratch, project, [], 'riffet-cursor-frames');
  await writeSurfaceRecording(values.out ?? defaultOut, version, scenario, captures, redact, inputs);
  console.log(`${scenario}: ${captures.length} frame(s), ${inputs?.length ?? 0} input(s), Cursor ${version}`);
}
