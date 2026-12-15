import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { serializeGridRowsWithSgr, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { TerminalService } from '../apps/server/src/terminal/service.js';
import type { RecordedSurfaceFrame, RecordedSurfaceInput, SurfaceRecording } from '../apps/server/src/backends/claude/fixtures/surface-recording.js';
import { displayWidth, localRedactions } from './terminal-fixture-guards.js';

const SGR = /\x1b\[[\d;:]*m/g;
const OSC = /(?:\x1b\]|\x9d)(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|$)/g;
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Map redactions in visible text back to the original SGR boundaries, without moving any cells. */
function redactLine(line: string, rules: ReadonlyArray<readonly [RegExp, string]>): string {
  const styles: { at: number; sgr: string }[] = [];
  let styleLength = 0;
  const visible = line.replace(OSC, '').replace(SGR, (sgr, offset: number) => {
    styles.push({ at: offset - styleLength, sgr });
    styleLength += sgr.length;
    return '';
  });
  if (/[\x00-\x1f\x7f-\x9f]/.test(visible)) throw new Error('Unexpected control bytes in a surface row');
  let plain = visible;
  for (const [pattern, replacement] of rules) {
    plain = plain.replace(pattern, match => {
      const masked = replacement.slice(0, match.length).padEnd(match.length);
      if ([...match].some((char, index) => displayWidth(char) !== displayWidth(masked[index] ?? ''))) {
        throw new Error('Redaction would move terminal cells');
      }
      return masked;
    });
  }
  let offset = 0;
  let raw = '';
  for (const { at, sgr } of styles) {
    raw += plain.slice(offset, at) + sgr;
    offset = at;
  }
  return raw + plain.slice(offset);
}

export function surfaceRedactor(directory: string, project: string, names: readonly string[] = [], scratchLabel = 'riffet-claude-e2e') {
  const home = homedir();
  const host = hostname();
  const paths = (path: string) => [...new Set([path, path.replace(/^\/private/, ''),
    ...(path.startsWith(`${home}/`) ? [`~${path.slice(home.length)}`] : [])])];
  const aliases: ReadonlyArray<readonly [string, string]> = [
    ...paths(project).map(path => [path, '/tmp/project'] as const),
    ...paths(directory).map(path => [path, `/tmp/${scratchLabel}`] as const),
    ...paths(project).map(path => [path.replace(/[^a-zA-Z0-9]/g, '-'), '-tmp-project'] as const),
    [home, '~'], [basename(directory), scratchLabel],
    ...localRedactions,
  ];
  const named = [...new Set([host, host.split('.')[0]!, userInfo().username, ...names].filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const rules: ReadonlyArray<readonly [RegExp, string]> = [
    ...aliases.map(([from, to]) => [new RegExp(escape(from), 'gi'), to] as const),
    ...named.map(name => [new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, 'gi'), /model|mock/i.test(name) ? 'model' : 'redacted'] as const),
    [/(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/T\//g, '/tmp/'],
    [/(?:\/private)?\/var\/folders\/[^\s"']*/g, '/tmp/'],
    [/\/(?:…|\.\.\.)\/folders\/[^\s"']*/g, '/tmp/project'],
    [/\/(?:Users|home)\/[^/\s"']+/g, '~'],
    [/(?:\/private)?\/tmp\/claude-\d+/g, '/tmp/claude'],
    [/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, 'session'],
    [/\b(?:[a-z\d]+_)*(?:api[_ -]?key|(?:auth|access)[_ -]?token|password|secret|authorization)\s*[:=]\s*["']?(?:Bearer\s+)?[^\s"']+/gi, 'credential redacted'],
    [/\b(?:Bearer\s+|(?:sk|gh[pousr]|github_pat|glpat|xox[baprs]|wkn)[-_])[A-Za-z0-9._-]{8,}/gi, 'redacted'],
    [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'redacted'],
    [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, 'redacted'],
    [/^.*(?:apiKeyHelper|saved Console key).*$/gi, 'credential redacted'],
    [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, 'user@example.invalid'],
    [/\b(?:https?|wss?|ssh):\/\/[^\s"'<>()\\]+/gi, 'https://example.invalid'],
    [/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|cn|dev|corp|internal|local|lan|svc)(?::\d+)?\b/gi, 'example.invalid'],
    [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '127.0.0.1'],
    [/\b(?:deepseek|trae\/deepseek)[-\w.]*/gi, 'model'],
  ];
  return (lines: readonly string[]) => lines.map(line => redactLine(line, rules));
}

type RecordedNativeMeta = Partial<Pick<TerminalSurfaceFrame,
  'surfaceEpoch' | 'syncActive' | 'passwordInput' | 'cursorVisualStyle' | 'modes'>>;

export async function sampleSurface(terminal: Pick<TerminalService, 'surfaceFrame'>, id: string) {
  let fallbackRawLines: readonly string[] | undefined;
  const frame = await terminal.surfaceFrame(id, {
    fresh: true,
    onRawLines: lines => { fallbackRawLines = lines; },
  });
  if (!frame) return undefined;
  const rawLines: readonly string[] = frame.grid.styleAvailable
    ? serializeGridRowsWithSgr(frame.grid)
    : fallbackRawLines ?? Array.from({ length: frame.rows }, (_, y) => frame.grid.rowText(y) ?? '');
  return { frame, rawLines };
}

export type SurfaceCapture = NonNullable<Awaited<ReturnType<typeof sampleSurface>>>;

export async function writeSurfaceRecording(
  directory: string, cliVersion: string, scenario: string, captures: readonly SurfaceCapture[],
  redact: ReturnType<typeof surfaceRedactor>, inputs?: readonly RecordedSurfaceInput[],
): Promise<void> {
  if (!/^\d+\.\d+\.\d+(?:-[0-9a-f]{7,40})?$/.test(cliVersion) || !/^[a-z\d-]+$/.test(scenario)) throw new Error('Invalid surface recording name');
  const start = captures[0]?.frame;
  if (!start) throw new Error(`No surface captures for ${scenario}`);
  const recording: SurfaceRecording = { cliVersion, scenario, frames: captures.map(({ frame, rawLines }, index) => {
    const {
      terminalId, paneId, epoch, streamId, cols, rows, cursorX, cursorY, cursorVisible, alternateScreen,
      paneInMode, paneDead, capturedAt, lastOutputAt, coverage, outputRevision, quietMs,
      surfaceEpoch, syncActive, passwordInput, cursorVisualStyle, modes,
    } = frame;
    if (terminalId !== start.terminalId || paneId !== start.paneId || epoch !== start.epoch || streamId !== start.streamId) {
      throw new Error(`Terminal binding changed while recording ${scenario}`);
    }
    const recorded: RecordedSurfaceFrame & RecordedNativeMeta = {
      number: index + 1, elapsedMs: capturedAt - start.capturedAt, cols, rows, cursorX, cursorY,
      cursorVisible, alternateScreen, paneInMode, paneDead, coverage, outputRevision,
      quietMs: quietMs === undefined ? undefined : Math.round(quietMs),
      lastOutputMs: lastOutputAt === undefined ? undefined : lastOutputAt - start.capturedAt,
      ...(surfaceEpoch !== undefined ? { surfaceEpoch } : {}),
      ...(syncActive !== undefined ? { syncActive } : {}),
      ...(passwordInput !== undefined ? { passwordInput } : {}),
      ...(cursorVisualStyle !== undefined ? { cursorVisualStyle } : {}),
      ...(modes !== undefined ? { modes } : {}),
      rawLines: redact(rawLines),
    };
    return recorded;
  }) };
  if (inputs) recording.inputs = inputs.map(input =>
    'paste' in input ? { ...input, paste: redact(input.paste.split('\n')).join('\n') } : input);
  const folder = inputs ? join(directory, cliVersion, 'transitions') : join(directory, cliVersion);
  const target = join(folder, `${scenario}.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(folder, { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(recording, null, 2)}\n`, { flag: 'wx' });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
