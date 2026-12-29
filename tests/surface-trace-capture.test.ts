import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  decodeSurfaceGrid,
  parseDecisionEvent,
  parseSurfaceTrace,
  replaySurfaceTrace,
  type SurfaceDecisionRecord,
  type SurfaceTraceHeader,
  type TerminalSurfaceFrame,
  type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';
import { readSurfaceRecording, replaySurfaceFrame } from '../apps/server/src/backends/claude/fixtures/surface-recording.js';
import { muxExecutable } from '../apps/server/src/terminal/mux-bin.js';
import { buildMuxSurfaceFrame, type MuxSurfaceFramePayload } from '../apps/server/src/terminal/mux-surface.js';
import { captureMockFailure, exportSurfaceFailureTrace, scenarioFailureCapture } from '../scripts/cli-compat/drift.js';
import {
  captureTerminalFailureTrace,
  MockSurfaceHistory,
  replayTraceWithMux,
  writeRedactedSurfaceTrace,
} from '../scripts/cli-compat/surface-trace-capture.js';
import { sampleSurface, surfaceRedactor, writeSurfaceRecording } from '../scripts/record-claude-frame-io.js';
import { recordCursorFrames } from '../scripts/record-cursor-frames.js';

const RULE = '────────────────────────────';

const TEST_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal'],
  locateComposer(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y)?.startsWith(RULE));
    if (top === undefined || !grid.rowText(top + 2)?.startsWith(RULE)) return undefined;
    return {
      top,
      bottom: top + 3,
      left: 0,
      right: grid.cols,
      input: { top: top + 1, bottom: top + 2, left: 2, right: grid.cols },
      hint: { x: 2, y: top + 1 },
    };
  },
  locateStatus: (grid, composer) => ({ left: 0, right: grid.cols, top: 0, bottom: composer.top }),
  foreground: grid => (grid.rowText(0)?.trim().startsWith('BUSY') ? 'busy' : 'ready'),
  background: () => 'none',
};

function makeStyledMuxPayload(): MuxSurfaceFramePayload {
  return {
    cols: 32,
    rows: 5,
    cursorX: 2,
    cursorY: 2,
    cursorVisible: true,
    alternateScreen: false,
    paneDead: false,
    outputRevision: 7,
    surfaceEpoch: 3,
    capturedAtMs: 1_500,
    lastOutputAtMs: 1_420,
    quietMs: 80,
    syncActive: false,
    styleAvailable: true,
    cursorVisualStyle: 'bar',
    modes: {
      bracketedPaste: true,
      applicationCursor: false,
      focusReporting: true,
      kittyKeyboardFlags: 1,
    },
    rowsData: [
      {
        text: 'IDLE status',
        // [start, end, fgType, fgVal, bgType, bgVal, flags(1=bold,2=dim,4=inverse,8=underline)]
        runs: [
          [0, 4, 1, 2, 0, 0, 1], // bold green
          [5, 11, 0, 0, 0, 0, 2], // dim
        ],
      },
      { text: RULE },
      {
        text: '❯ ',
        runs: [
          [0, 1, 2, 0x3366ff, 0, 0, 0], // RGB fg
          [2, 3, 0, 0, 2, 0x181820, 4], // inverse + RGB bg on cursor cell
        ],
      },
      { text: RULE },
      {
        text: '1 shell active',
        runs: [[0, 14, 1, 14, 0, 0, 12]], // inverse + underline + bright cyan
      },
    ],
  };
}

describe('S3 recording lossless SGR capture', () => {
  it('preserves full SGR styles and native metadata in sampleSurface and writeSurfaceRecording under riffet-mux', async () => {
    const built = buildMuxSurfaceFrame('mux-term', 2, makeStyledMuxPayload(), () => 1)!;
    const plainRows = built.raw;
    // Confirm the underlying mux raw lines are plain unstyled text (the legacy lossy path).
    expect(plainRows.join('\n')).not.toContain('\x1b[');

    const sampled = await sampleSurface(
      {
        surfaceFrame: async (_id, options) => {
          options?.onRawLines?.(plainRows);
          return built.frame;
        },
      },
      'mux-term',
    );

    expect(sampled).toBeDefined();
    expect(sampled!.rawLines).toHaveLength(built.frame.rows);
    expect(sampled!.rawLines[0]).toContain('\x1b[');
    expect(sampled!.rawLines[2]).toContain('38;2;51;102;255');
    expect(sampled!.rawLines[2]).toContain('48;2;24;24;32');
    expect(sampled!.rawLines[4]).toContain('\x1b[');

    // Round-trip through decodeSurfaceGrid preserves every cell style losslessly.
    const decoded = decodeSurfaceGrid(sampled!.rawLines, {
      cols: built.frame.cols,
      rows: built.frame.rows,
      styled: true,
    });
    expect(decoded.cell(0, 0)?.style).toEqual({
      fg: { kind: 'indexed', value: 2 },
      bg: 'default',
      bold: true,
      dim: false,
      inverse: false,
      underline: false,
    });
    expect(decoded.cell(6, 0)?.style.dim).toBe(true);
    expect(decoded.cell(0, 2)?.style.fg).toEqual({ kind: 'rgb', r: 51, g: 102, b: 255 });
    expect(decoded.cell(2, 2)?.style).toMatchObject({
      bg: { kind: 'rgb', r: 24, g: 24, b: 32 },
      inverse: true,
    });
    expect(decoded.cell(0, 4)?.style).toMatchObject({
      fg: { kind: 'indexed', value: 14 },
      inverse: true,
      underline: true,
    });

    // Fallback path uses onRawLines when grid.styleAvailable is false.
    const unstyledBuilt = buildMuxSurfaceFrame('mux-term', 2, { ...makeStyledMuxPayload(), styleAvailable: false }, () => 2)!;
    const fallbackLines = ['fallback-0', 'fallback-1', 'fallback-2', 'fallback-3', 'fallback-4'];
    const fallbackSampled = await sampleSurface(
      {
        surfaceFrame: async (_id, options) => {
          options?.onRawLines?.(fallbackLines);
          return unstyledBuilt.frame;
        },
      },
      'mux-term',
    );
    expect(fallbackSampled?.rawLines).toEqual(fallbackLines);

    // Writing and replaying a SurfaceRecording keeps SGR styles and native metadata intact.
    const outDir = mkdtempSync(join(tmpdir(), 'riffet-sgr-record-'));
    try {
      const redact = surfaceRedactor(outDir, join(outDir, 'project'));
      await writeSurfaceRecording(outDir, '2.1.332', 'sgr-roundtrip', [sampled!], redact);
      const recording = readSurfaceRecording(join(outDir, '2.1.332', 'sgr-roundtrip.json'));
      const replayed = replaySurfaceFrame(recording, recording.frames[0]!);
      expect(replayed.grid.cell(0, 0)?.style.bold).toBe(true);
      expect(replayed.grid.cell(0, 2)?.style.fg).toEqual({ kind: 'rgb', r: 51, g: 102, b: 255 });
      expect(replayed.surfaceEpoch).toBe(3);
      expect(replayed.cursorVisualStyle).toBe('bar');
      expect(replayed.modes).toEqual({
        bracketedPaste: true,
        applicationCursor: false,
        focusReporting: true,
        kittyKeyboardFlags: 1,
      });
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('Redacted surface trace capture and replay', () => {
  it('reserves the first failed batch before teardown and never guesses between multiple sessions', async () => {
    const sessions = new Set(['failure', 'concurrent', 'healthy']);
    const reads: string[] = [];
    const record = async (id: string) => {
      reads.push(id);
      return { status: 'matched' as const, file: id + '.cast' };
    };
    await expect(scenarioFailureCapture(sessions, record)()).resolves.toEqual({ status: 'no-frame' });
    const capture = scenarioFailureCapture(sessions, record);
    await Promise.all([capture('failure'), capture('concurrent')]);
    sessions.clear();
    await expect(capture()).resolves.toMatchObject({ file: 'failure.cast' });
    expect(reads).toEqual(['failure']);
  });

  it('writes 0600 traces (0700 dir), strips secrets and raw pastes, enforces byte budgets, and parses cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'riffet-trace-redact-'));
    try {
      const tracePath = join(root, 'traces', 'redacted.cast');
      const fakeHome = homedir();
      const fakeKey = ['sk', 'ant', 'fake0123456789abcdefghijkl'].join('-');
      const fakeBearer = ['Bearer', 'eyJfakeTokenPayload0123456789'].join(' ');
      const fakeEmail = ['engineer', 'corp-internal.example'].join('@');
      const rawPrompt = 'TOP_SECRET_USER_PROMPT_DO_NOT_LEAK';

      const header: SurfaceTraceHeader = {
        version: 2,
        width: 40,
        height: 8,
        backendId: 'claude',
        cliVersion: '2.1.332',
        title: `failure at ${fakeHome}/work`,
        env: {
          TERM: 'xterm-256color',
          HOME: fakeHome,
          ANTHROPIC_API_KEY: fakeKey,
        },
      };

      const written = writeRedactedSurfaceTrace(
        tracePath,
        header,
        [
          [
            0.01,
            'o',
            `\x1b]52;c;c2VjcmV0LWNsaXBib2FyZA==\x07\x1b[?2004h\x1b[32mPath: ${fakeHome}/secret\x1b[0m `
              + `api_key=${fakeKey} ${fakeBearer} https://api.corp.internal/v1/chat ${fakeEmail} ${rawPrompt}\r\n`,
          ],
          [0.02, 'p', JSON.stringify({ text: rawPrompt, bracketed: true })],
          [0.03, 'k', JSON.stringify(['Enter', rawPrompt])],
        ],
        [
          {
            ts: 0.04,
            frameIndex: 0,
            action: `submit ${fakeKey}`,
            keyboard: 'main_composer',
            foreground: 'ready',
            outcome: `blocked at ${fakeHome}/repo`,
          },
        ],
        { redactTerms: [rawPrompt] },
      );

      expect(written.truncated).toBe(false);
      expect(written.decisionCount).toBe(1);

      if (process.platform !== 'win32') {
        expect(statSync(tracePath).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(tracePath)).mode & 0o777).toBe(0o700);
      }

      const raw = readFileSync(tracePath, 'utf8');
      expect(raw).not.toContain(fakeKey);
      expect(raw).not.toContain('eyJfakeTokenPayload0123456789');
      expect(raw).not.toContain(fakeEmail);
      expect(raw).not.toContain(rawPrompt);
      expect(raw).not.toContain('api.corp.internal');
      expect(raw).not.toContain('c2VjcmV0LWNsaXBib2FyZA==');
      if (fakeHome.length > 1) expect(raw).not.toContain(fakeHome);

      const parsed = parseSurfaceTrace(raw);
      expect(parsed.header.version).toBe(2);
      expect(parsed.header.env).toEqual({ TERM: 'xterm-256color', HOME: '/home/user' });

      const outputEv = parsed.events.find(ev => ev[1] === 'o')!;
      expect(outputEv[2]).toContain('\x1b[?2004h');
      expect(outputEv[2]).toContain('\x1b[32m');
      expect(outputEv[2]).toContain('\x1b[0m');
      expect(outputEv[2]).toContain('/home/user/secret');
      expect(outputEv[2]).toContain('https://redacted.example.invalid/v1/chat');

      const pasteEv = parsed.events.find(ev => ev[1] === 'p')!;
      expect(JSON.parse(pasteEv[2])).toEqual({
        bytes: Buffer.byteLength(rawPrompt, 'utf8'),
        lines: 1,
        bracketed: true,
      });

      const keyEv = parsed.events.find(ev => ev[1] === 'k')!;
      expect(JSON.parse(keyEv[2])).toEqual(['Enter', `<text:${rawPrompt.length}>`]);

      const decisionEv = parsed.events.find(ev => ev[1] === 'd')!;
      const decision = parseDecisionEvent(decisionEv);
      expect(decision).toMatchObject({
        frameIndex: 0,
        keyboard: 'main_composer',
        foreground: 'ready',
      });
      expect(decision?.action).not.toContain(fakeKey);
      expect(decision?.outcome).toContain('/home/user/repo');

      // Enforce strict byte budget while preserving valid JSONL and decision records.
      const boundedPath = join(root, 'traces', 'bounded.cast');
      const maxBytes = 360;
      const bounded = writeRedactedSurfaceTrace(
        boundedPath,
        { version: 2, width: 40, height: 8 },
        [
          [0.01, 'o', 'A'.repeat(250)],
          [0.02, 'o', 'B'.repeat(250)],
          [0.03, 'o', 'TAIL_MARKER'],
        ],
        [{ ts: 0.04, frameIndex: 0, action: 'assert', foreground: 'ready' }],
        { maxBytes },
      );
      expect(bounded.truncated).toBe(true);
      expect(bounded.bytesWritten).toBeLessThanOrEqual(maxBytes);
      expect(statSync(boundedPath).size).toBeLessThanOrEqual(maxBytes);
      const boundedParsed = parseSurfaceTrace(readFileSync(boundedPath, 'utf8'));
      expect(boundedParsed.events.some(ev => ev[1] === 'd')).toBe(true);
      expect(boundedParsed.events.some(ev => ev[1] === 'o' && ev[2].includes('TAIL_MARKER'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const muxBin = muxExecutable();
  it.skipIf(!muxBin)(
    'replays redacted .cast + decision traces deterministically through riffet-mux replay and replaySurfaceTrace',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'riffet-trace-replay-'));
      try {
        const tracePath = join(root, 'actions.cast');
        const decisions: readonly (SurfaceDecisionRecord & { ts: number })[] = [
          { ts: 0.05, frameIndex: 0, action: 'pre-paste', keyboard: 'main_composer', foreground: 'ready', draft: 'empty' },
          { ts: 0.10, frameIndex: 1, action: 'pre-submit', keyboard: 'main_composer', foreground: 'ready', draft: 'ownedDraft' },
          { ts: 0.12, frameIndex: 2, action: 'post-submit', keyboard: 'main_composer', foreground: 'busy', draft: 'empty' },
        ];

        writeRedactedSurfaceTrace(
          tracePath,
          { version: 2, width: 32, height: 6, backendId: 'test.cli', cliVersion: '2026.1.0-abcdef1' },
          [
            [0.01, 'o', `\x1b[?2004h\x1b[1;32mIDLE\x1b[0m\r\n${RULE}\r\n❯ \r\n${RULE}\x1b[3;3H`],
            [0.05, 'p', JSON.stringify({ bytes: 5, lines: 1, bracketed: true })],
            [0.06, 'o', '\x1b[3;3Hhello\x1b[3;8H'],
            [0.10, 'k', JSON.stringify(['Enter'])],
            [0.12, 'o', '\x1b[1;1H\x1b[33mBUSY\x1b[0m\x1b[3;3H     \x1b[3;3H'],
          ],
          decisions,
        );

        const frames1 = replayTraceWithMux(tracePath, { muxBin: muxBin!, atActions: true });
        const frames2 = replayTraceWithMux(tracePath, { muxBin: muxBin!, atActions: true });
        expect(frames1).toHaveLength(3);
        expect(frames1.map(f => ({
          frameId: f.frameId,
          capturedAt: f.capturedAt,
          cursorX: f.cursorX,
          cursorY: f.cursorY,
          plain: f.grid.plainText(),
          modes: f.modes,
        }))).toEqual(frames2.map(f => ({
          frameId: f.frameId,
          capturedAt: f.capturedAt,
          cursorX: f.cursorX,
          cursorY: f.cursorY,
          plain: f.grid.plainText(),
          modes: f.modes,
        })));

        expect(frames1[0]?.modes?.bracketedPaste).toBe(true);
        expect(frames1[0]?.grid.cell(0, 0)?.style).toMatchObject({ bold: true, fg: { kind: 'indexed', value: 2 } });

        const result = replaySurfaceTrace(readFileSync(tracePath, 'utf8'), frames1, TEST_PROFILE, {
          context: (_frame, idx) => ({ nativeTurnOpen: false, ...(idx === 1 ? { expectedOwnedText: 'hello' } : {}) }),
        });
        expect(result.allMatched).toBe(true);
        expect(result.decisions).toHaveLength(3);

        // captureTerminalFailureTrace + exportSurfaceFailureTrace round-trip a live styled frame.
        const built = buildMuxSurfaceFrame('live-term', 1, makeStyledMuxPayload(), () => 42)!;
        const meta = { outDir: root, backendId: 'test.cli', scenario: 'failed-turn', redactTerms: ['status'] };
        const blocked = await captureMockFailure({
          surfaceFrame: async () => ({ ...built.frame, passwordInput: true }),
        }, 'live-term', TEST_PROFILE, meta);
        expect(blocked).toEqual({ status: 'password' });
        const failure = await captureMockFailure({ surfaceFrame: async () => built.frame }, 'live-term', TEST_PROFILE, meta);
        expect(failure.status).toBe('matched');
        expect(readFileSync(join(root, failure.file!), 'utf8')).not.toContain('status');

        const history = new MockSurfaceHistory();
        const receipt = { outputRevision: 8 };
        let frame = built.frame;
        const control = history.observe('live-term', {
          screen: async () => undefined, surfaceFrame: async () => frame,
          paste: async () => receipt, keys: async () => receipt,
        });
        await control.surfaceFrame!();
        expect(await control.paste('sensitive prompt', false)).toBe(receipt);
        frame = { ...frame, frameId: 43, modes: { ...frame.modes!, bracketedPaste: false } };
        await control.surfaceFrame!();
        expect(await control.keys(['sensitive input'])).toBe(receipt);
        const terminal = { surfaceFrame: async () => ({ ...built.frame, frameId: 44 }) };
        const stages = await captureMockFailure(terminal, 'live-term', TEST_PROFILE, meta, history);
        expect(stages).toMatchObject({ status: 'matched', actions: 2 });
        const cast = join(root, stages.file!);
        const jsonl = readFileSync(cast, 'utf8');
        expect(jsonl).not.toMatch(/sensitive|status/);
        const restored = replayTraceWithMux(cast, { muxBin: muxBin!, atActions: true });
        expect(restored.map(f => f.modes?.bracketedPaste)).toEqual([true, false, true]);
        expect(replaySurfaceTrace(jsonl, restored.slice(1), TEST_PROFILE).allMatched).toBe(false);

        await control.keys(['Enter']); // No intervening read may reuse the earlier frame.
        expect((await captureMockFailure(terminal, 'live-term', TEST_PROFILE, meta, history)).status).toBe('no-frame');
        frame = { ...frame, passwordInput: true };
        await control.surfaceFrame!();
        await expect(captureMockFailure(terminal, 'live-term', TEST_PROFILE, meta, history)).resolves.toEqual({ status: 'password' });

        const captured = await captureTerminalFailureTrace(
          { surfaceFrame: async () => built.frame },
          'live-term',
          { outDir: join(root, 'captured'), backendId: 'claude', cliVersion: '2.1.332', scenario: 'busy-drift' },
          [{ action: 'failure-snapshot', keyboard: 'main_composer', foreground: 'ready', draft: 'empty' }],
        );
        expect(captured.frameCaptured).toBe(true);
        const replayedCaptured = replayTraceWithMux(captured.filePath, { muxBin: muxBin! });
        expect(replayedCaptured).toHaveLength(1);
        const capFrame = replayedCaptured[0]!;
        expect(capFrame.modes?.bracketedPaste).toBe(true);
        expect(capFrame.cursorX).toBe(2);
        expect(capFrame.cursorY).toBe(2);
        expect(capFrame.grid.cell(0, 0)?.style.bold).toBe(true);
        expect(capFrame.grid.cell(0, 2)?.style.fg).toEqual({ kind: 'rgb', r: 51, g: 102, b: 255 });
        const capCheck = replaySurfaceTrace(readFileSync(captured.filePath, 'utf8'), replayedCaptured, TEST_PROFILE);
        expect(capCheck.allMatched).toBe(true);

        // exportSurfaceFailureTrace in drift.ts delegates cleanly and produces a 0600 replayable .cast trace.
        const exported = await exportSurfaceFailureTrace({
          outDir: join(root, 'drift'),
          backendId: 'cursor',
          version: '2026.1.0-abcdef1',
          scenario: 'composer-drift',
          terminal: { surfaceFrame: async () => built.frame },
          terminalId: 'live-term',
          decisions: [{ action: 'drift', keyboard: 'main_composer', foreground: 'ready' }],
        });
        expect(exported.filePath.endsWith('cursor-2026.1.0-abcdef1-composer-drift-failure.cast')).toBe(true);
        if (process.platform !== 'win32') {
          expect(statSync(exported.filePath).mode & 0o777).toBe(0o600);
        }

        // recordCursorFrames --trace converts the .cast trace into a redacted SurfaceRecording fixture with inputs.
        const cursorOut = join(root, 'cursor-fixtures');
        await recordCursorFrames(['trace-submit', '--trace', tracePath, '--out', cursorOut], cursorOut);
        const cursorFixture = readSurfaceRecording(join(cursorOut, '2026.1.0-abcdef1', 'transitions', 'trace-submit.json'));
        expect(cursorFixture.frames).toHaveLength(3);
        expect(cursorFixture.inputs).toEqual([{ after: 2, key: 'Enter' }]);
        expect(cursorFixture.frames[0]?.rawLines[0]).toContain('\x1b[');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
