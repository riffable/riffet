import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decodeSurfaceGrid } from '@riffet/plugin-api/kit';
import type { RecordedSurfaceFrame, RecordedSurfaceInput, SurfaceRecording } from '../apps/server/src/backends/claude/fixtures/surface-recording.js';
import { surfaceRedactor, writeSurfaceRecording, type SurfaceCapture } from './record-claude-frame-io.js';

const BUILD = /^\d+\.\d+\.\d+-[0-9a-f]{7,40}$/;
const FRAME_FORMAT = '#{pane_id} #{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{alternate_on} #{pane_in_mode} #{pane_dead}';

function replayCapture(scenario: string, sample: RecordedSurfaceFrame, paneId = '%0'): SurfaceCapture {
  const { number, elapsedMs, lastOutputMs, rawLines, ...metadata } = sample;
  if (!Number.isSafeInteger(number) || !Number.isFinite(elapsedMs) || rawLines.length > metadata.rows
    || !rawLines.every(line => typeof line === 'string') || metadata.cols < 1 || metadata.rows < 1) {
    throw new Error('Invalid Cursor surface capture');
  }
  return { rawLines, frame: { ...metadata, terminalId: scenario, paneId, epoch: 0, frameId: number,
    capturedAt: elapsedMs, lastOutputAt: lastOutputMs,
    grid: decodeSurfaceGrid(rawLines, { cols: sample.cols, rows: sample.rows, styled: true }),
  } };
}

/** Snapshot only from an explicitly named isolated socket. Capture metadata and cells in one tmux batch. */
function capturePane(socket: string, pane: string, scenario: string): SurfaceCapture {
  if (!isAbsolute(socket) || !/^%\d+$/.test(pane)) throw new Error('Use an absolute isolated tmux socket and a pane ID such as %0');
  const output = execFileSync('tmux', ['-S', socket, 'display-message', '-p', '-t', pane, FRAME_FORMAT,
    ';', 'capture-pane', '-p', '-e', '-N', '-t', pane], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'] });
  const [header, ...rawLines] = output.replace(/\n$/, '').split('\n');
  const fields = /^(%\d+) (\d+) (\d+) (\d+) (\d+) ([01]) ([01]) (\d+) ([01])$/.exec(header ?? '');
  if (!fields || fields[1] !== pane) throw new Error('Could not capture the requested Cursor pane');
  const [, , cols, rows, cursorX, cursorY, visible, alternate, mode, dead] = fields;
  return replayCapture(scenario, { number: 1, elapsedMs: 0, cols: Number(cols), rows: Number(rows),
    cursorX: Number(cursorX), cursorY: Number(cursorY), cursorVisible: visible === '1', alternateScreen: alternate === '1',
    paneInMode: mode !== '0', paneDead: dead === '1', coverage: 'detached', rawLines }, pane);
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
    if (!key || !/^[A-Za-z][A-Za-z0-9+-]{0,23}$/.test(key)) throw new Error('Cursor transition requires a single tmux key');
    return { after: index + 1, key };
  });
}

export async function recordCursorFrames(args: readonly string[], defaultOut: string): Promise<void> {
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: {
    from: { type: 'string' }, socket: { type: 'string' }, pane: { type: 'string' }, version: { type: 'string' },
    project: { type: 'string' }, out: { type: 'string' },
  } });
  const [scenario] = positionals;
  if (positionals.length !== 1 || !scenario || !/^[a-z\d-]+$/.test(scenario)) throw new Error('Pass one Cursor frame scenario name');
  const source = values.from;
  if (source ? values.socket || values.pane || values.version : !values.socket || !values.pane || !values.version) {
    throw new Error('Use --from <capture.json> or --socket <path> --pane <%id> --version <build>');
  }
  const recording = source ? JSON.parse(readFileSync(source, 'utf8')) as RawRecording : undefined;
  const version = recording?.cliVersion ?? values.version;
  if (!version || !BUILD.test(version)) throw new Error('Cursor frames require the full CLI build with its suffix');
  const captures = recording ? recording.frames.map(sample => replayCapture(scenario, sample))
    : [capturePane(values.socket!, values.pane!, scenario)];
  const inputs = recording && importInputs(recording.inputs, recording.frames);
  const scratch = dirname(resolve(source ?? values.socket!));
  const project = resolve(values.project ?? scratch + '/work');
  const redact = surfaceRedactor(scratch, project, [], 'riffet-cursor-frames');
  await writeSurfaceRecording(values.out ?? defaultOut, version, scenario, captures, redact, inputs);
  console.log(`${scenario}: ${captures.length} frame(s), ${inputs?.length ?? 0} input(s), Cursor ${version}`);
}
