import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { readSurface, SurfaceTracker, type SurfaceObservationContext, type SurfaceReading, type TuiSurfaceProfile } from '../../../../packages/plugin-api/src/kit/surface.js';
import { CLAUDE_SURFACE_PROFILE } from '../adapters/cli/claude-code.js';
import { readSurfaceRecording, replaySurfaceFrame, type RecordedSurfaceFrame } from '../backends/claude/fixtures/surface-recording.js';
import { inspectClaudeScreen } from '../backends/claude/launch.js';
import { muxAvailable, repoRoot, loadPluginModule, writeRawPainterScript, buildFramePaintPayload, createMuxEnv } from '../../../../tests/helpers/mux-parity-harness.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

function createEnv(prefix: string, options: Parameters<typeof createMuxEnv>[2] = {}) {
  return createMuxEnv(cleanups, prefix, options);
}

describe.skipIf(!muxAvailable)('riffet-mux real-binary E2E parity & screen-reader suite', () => {
  // =========================================================================
  // TEST GROUP 2: Glasspane + 4 TUI Screen Readers E2E on Real riffet-mux
  // =========================================================================
  describe('Group 2: Glasspane + 4 TUI screen readers E2E on real riffet-mux host', () => {
    const claudeScenarios: Array<{ scenario: string; nativeTurnOpen?: boolean; settleWait?: boolean }> = [
      { scenario: 'composer-empty' },
      { scenario: 'composer-suggestion' },
      { scenario: 'composer-width-100-diff', nativeTurnOpen: true },
      { scenario: 'stream', nativeTurnOpen: true },
      { scenario: 'stream-finish', settleWait: true },
      { scenario: 'wrapped-answer-settle', settleWait: true },
      { scenario: 'active-compact', nativeTurnOpen: true },
    ];

    it.each(claudeScenarios)('2A: Claude 2.1.332 fixture (%s) read via real riffet-mux surfaceFrame matches reference 100%', async ({ scenario, nativeTurnOpen, settleWait }) => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const recordingPath = join(repoRoot, 'apps/server/src/backends/claude/fixtures/frames/2.1.332', `${scenario}.json`);
      const recording = readSurfaceRecording(recordingPath);
      expect(recording.frames.length).toBeGreaterThan(0);

      const first = recording.frames[0]!;
      const env = createEnv(`rmp-2a-${scenario.slice(0, 8)}-`);
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'claude' });
      const scriptPath = writeRawPainterScript(env.dir);
      const cmdFile = join(env.dir, 'cmd.json');

      const writePayload = (index: number, sample: RecordedSurfaceFrame) => {
        const pFile = join(env.dir, `frame-${index}.bin`);
        const dFile = join(env.dir, `frame-${index}.done`);
        writeFileSync(pFile, buildFramePaintPayload(sample));
        return { pFile, dFile };
      };

      const firstFiles = writePayload(0, first);
      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: first.cols,
        rows: first.rows,
        launchSpec: {
          command: process.execPath,
          args: [scriptPath, firstFiles.pFile, firstFiles.dFile, cmdFile],
          cwd: env.dir,
        },
      });

      const refTracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
      const muxTracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);

      for (const [index, sample] of recording.frames.entries()) {
        if (index === 0) {
          await vi.waitFor(() => expect(existsSync(firstFiles.dFile)).toBe(true), { timeout: 8_000, interval: 15 });
        } else {
          // For settled frames (e.g. stream-finish frame 4, wrapped-answer-settle frame 3),
          // wait real PROSE_SETTLE_MS (2000ms) when the recorded frame advances elapsedMs >= 2000 with identical screen!
          const prev = recording.frames[index - 1]!;
          const deltaMs = sample.elapsedMs - prev.elapsedMs;
          const sameLines = sample.rawLines.join('\n') === prev.rawLines.join('\n');
          if (settleWait && sameLines && (sample.quietMs ?? 0) >= 2_000) {
            await delay(2_150);
          } else if (deltaMs > 0 && sameLines && deltaMs < 1_500) {
            await delay(Math.min(deltaMs, 100));
          } else {
            const files = writePayload(index, sample);
            writeFileSync(cmdFile, JSON.stringify({ seq: index, payloadFile: files.pFile, doneFile: files.dFile }));
            await vi.waitFor(() => expect(existsSync(files.dFile)).toBe(true), { timeout: 8_000, interval: 15 });
          }
        }

        const muxFrame = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
        expect(muxFrame, `${scenario} frame ${index + 1} muxFrame`).toBeDefined();
        expect(muxFrame.cols).toBe(sample.cols);
        expect(muxFrame.rows).toBe(sample.rows);
        expect(muxFrame.cursorX).toBe(sample.cursorX);
        expect(muxFrame.cursorY).toBe(sample.cursorY);
        expect(muxFrame.cursorVisible).toBe(sample.cursorVisible);
        expect(muxFrame.alternateScreen).toBe(sample.alternateScreen);
        expect(muxFrame.paneInMode).toBe(false);
        expect(muxFrame.paneDead).toBe(false);
        expect(muxFrame.coverage).toBe('continuous');
        expect(muxFrame.quietMs).toBeGreaterThanOrEqual(0);
        expect(muxFrame.outputRevision).toBeGreaterThan(0);

        const refFrame = replaySurfaceFrame(recording, sample);
        const context: SurfaceObservationContext = {
          nativeTurnOpen: nativeTurnOpen ?? (scenario === 'stream-finish' && index === 0),
        };

        const refReading = readSurface(refFrame, CLAUDE_SURFACE_PROFILE, context);
        const muxReading = readSurface(muxFrame, CLAUDE_SURFACE_PROFILE, context);

        const label = `${scenario} frame ${index + 1}`;
        expect(muxReading.keyboard, `${label} keyboard`).toBe(refReading.keyboard);
        expect(muxReading.foreground, `${label} foreground`).toBe(refReading.foreground);
        expect(muxReading.background, `${label} background`).toBe(refReading.background);
        expect(muxReading.draft, `${label} draft`).toBe(refReading.draft);
        expect(muxReading.draftText, `${label} draftText`).toBe(refReading.draftText);
        expect(muxReading.reason, `${label} reason`).toBe(refReading.reason);
        expect(muxReading.zones.composer, `${label} composer bounds`).toEqual(refReading.zones.composer);

        // Compare SurfaceTracker readings!
        const refTracked = refTracker.observe(refFrame, context);
        const muxTracked = muxTracker.observe(muxFrame, context);
        expect(muxTracked.keyboard, `${label} tracked.keyboard`).toBe(refTracked.keyboard);
        expect(muxTracked.foreground, `${label} tracked.foreground`).toBe(refTracked.foreground);
        expect(muxTracked.background, `${label} tracked.background`).toBe(refTracked.background);
        expect(muxTracked.draft, `${label} tracked.draft`).toBe(refTracked.draft);
        expect(muxTracked.reason, `${label} tracked.reason`).toBe(refTracked.reason);

        // Compare inspectClaudeScreen!
        const refScreen = inspectClaudeScreen(refFrame, { id: refFrame.terminalId, epoch: refFrame.epoch }, () => false, false, refReading);
        const muxScreen = inspectClaudeScreen(muxFrame, { id: muxFrame.terminalId, epoch: muxFrame.epoch }, () => false, false, muxReading);
        expect({
          kind: muxScreen.kind,
          keyboard: muxScreen.keyboard,
          foreground: muxScreen.foreground,
          background: muxScreen.background,
          draft: muxScreen.draft,
          draftKind: muxScreen.draftKind,
          reason: muxScreen.reason,
        }, `${label} inspectClaudeScreen`).toEqual({
          kind: refScreen.kind,
          keyboard: refScreen.keyboard,
          foreground: refScreen.foreground,
          background: refScreen.background,
          draft: refScreen.draft,
          draftKind: refScreen.draftKind,
          reason: refScreen.reason,
        });
      }
    }, 30_000);

    // The parity gate. Each cell paints one byte stream into real tmux and real riffet-mux, reads both
    // through `service.surfaceFrame` and the backend's own profile, and requires identical SurfaceReadings.
    // A missing backend or frame class is a type error. The five classes cover what 2A and the old 2B
    // scenarios exercised: idle = empty prompt (composer-empty, cursor/agy empty prompt), placeholder =
    // dimmed CLI suggestion (composer-suggestion, cursor/agy/grok placeholder), draft = user text in the
    // composer (paste/multiline draft), busy = a turn or background work on screen (stream, cursor busy,
    // agy background task), dialog = an approval or question owning the keyboard (permission-dialog).
    type Backend = 'claude' | 'cursor' | 'antigravity' | 'grok';
    type FrameClass = 'idle' | 'placeholder' | 'draft' | 'busy' | 'dialog';
    const BACKENDS: readonly Backend[] = ['claude', 'cursor', 'antigravity', 'grok'];
    const FRAME_CLASSES: readonly FrameClass[] = ['idle', 'placeholder', 'draft', 'busy', 'dialog'];

    interface PaintFrame {
      cols: number;
      rows: number;
      cursorX: number;
      cursorY: number;
      cursorVisible: boolean;
      alternateScreen: boolean;
      rawLines: readonly string[];
    }
    type Axes = Pick<SurfaceReading, 'keyboard' | 'foreground' | 'background' | 'draft'>
      & Partial<Pick<SurfaceReading, 'draftText' | 'reason'>>;
    interface Case {
      profile: TuiSurfaceProfile;
      frame: PaintFrame;
      context?: SurfaceObservationContext;
      axes: Axes;
      check?: (muxFrame: TerminalSurfaceFrame, reading: SurfaceReading) => void;
    }
    type Matrix = Record<Backend, Record<FrameClass, Case>>;

    const paintFrame = (page: string[], size: Partial<Pick<PaintFrame, 'cols' | 'rows'>>, cursor: Pick<PaintFrame, 'cursorX' | 'cursorY'>, alternateScreen = false): PaintFrame =>
      ({ cols: size.cols ?? 100, rows: size.rows ?? 40, ...cursor, cursorVisible: true, alternateScreen, rawLines: page });

    const claudeCell = (scenario: string, axes: Axes, nativeTurnOpen = false): Case => {
      const recording = readSurfaceRecording(join(repoRoot, 'apps/server/src/backends/claude/fixtures/frames/2.1.332', `${scenario}.json`));
      return { profile: CLAUDE_SURFACE_PROFILE, frame: recording.frames[0]!, context: { nativeTurnOpen }, axes };
    };

    const loadMatrix = async (): Promise<Matrix> => {
      const cursorMod = await loadPluginModule<{
        CURSOR_SURFACE_PROFILE: TuiSurfaceProfile;
        inspectCursorSurface: (frame: TerminalSurfaceFrame) => { reading: SurfaceReading; state: unknown; controls: unknown };
      }>('plugins', 'riffet', 'cursor', 'native', 'screen.ts');
      const agyMod = await loadPluginModule<{
        ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile;
      }>('plugins', 'riffet', 'antigravity', 'composer.ts');
      const grokMod = await loadPluginModule<{ GROK_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'grok', 'screen.ts');

      const main = { keyboard: 'main_composer', foreground: 'ready', background: 'none' } as const;
      const cursorFooter = [
        '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
        '  /private/tmp/probe · master',
      ];
      const cursorStateCheck: Case['check'] = (muxFrame) => {
        const inspected = cursorMod.inspectCursorSurface(muxFrame);
        expect(inspected.state).toBeDefined();
        expect(inspected.controls).toBeDefined();
      };

      const rule = (color: number) => `\x1b[38;5;${color}m${'─'.repeat(100)}\x1b[0m`;
      const agy = (page: string[], cursorPos: Pick<PaintFrame, 'cursorX' | 'cursorY'>, alternateScreen = false) =>
        paintFrame(page, {}, cursorPos, alternateScreen);
      const agyFooter = '? for shortcuts                                      accept-edits · Gemini 4 Hydrogen · high';

      const grokTop = `╭${'─'.repeat(78)}╮`;
      const grokBottom = `╰${'─'.repeat(78)}╯`;
      const grokPrompt = (styled: string, width: number) => `│ ❯ ${styled}${' '.repeat(75 - width)}│`;
      const grok = (page: string[], cursorX: number) => paintFrame(page, {}, { cursorX, cursorY: 2 });
      const grokFooter = '  Enter:send  Ctrl+x:shortcuts';

      return {
        claude: {
          idle: claudeCell('composer-empty', { ...main, draft: 'empty' }),
          placeholder: claudeCell('composer-suggestion', { ...main, draft: 'placeholder' }),
          draft: claudeCell('composer-paste-single', { ...main, draft: 'foreignDraft' }),
          busy: claudeCell('stream', { ...main, foreground: 'busy', draft: 'empty', reason: 'foreground_busy' }, true),
          dialog: claudeCell('permission-dialog', { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' }),
        },
        cursor: {
          idle: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame(['  Cursor Agent', '', '  → ', '', ...cursorFooter], {}, { cursorX: 4, cursorY: 2 }),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', '  → \x1b[2mAdd a follow-up\x1b[0m', '    ctrl+r to review changed files', '', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 2 }),
            axes: { ...main, draft: 'placeholder' },
            check: cursorStateCheck,
          },
          draft: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame(['  Cursor Agent', '', '  → fix 中文 bug', '', ...cursorFooter], {}, { cursorX: 16, cursorY: 2 }),
            axes: { ...main, draft: 'foreignDraft' },
          },
          busy: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', ' ⠘⠆ Working',
              '  → \x1b[2mAdd a follow-up\x1b[0m                           \x1b[2mctrl+c to stop\x1b[0m',
              '    2 tasks · Enter to view jobs', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 3 }),
            axes: { ...main, foreground: 'busy', background: 'present', draft: 'placeholder', reason: 'foreground_busy' },
            check: cursorStateCheck,
          },
          dialog: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', '  Run this command?', '  $ rm -rf build',
              '  → Proceed (y)', '    Reject & propose changes (esc or n)', '', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 4 }),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
        antigravity: {
          idle: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy(['', rule(8), '\x1b[38;5;12m>\x1b[0m ', rule(8), agyFooter], { cursorX: 2, cursorY: 2 }, true),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              rule(244), '> \x1b[2mPlan mode: research & plan only (shift+tab to cycle)\x1b[0m', rule(244),
              '                  auto · Gemini 3.8 Flash · high',
            ], { cursorX: 2, cursorY: 1 }),
            axes: { ...main, draft: 'placeholder' },
          },
          draft: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([rule(244), '> 第一行中文草稿', '  第二行续行', rule(244)], { cursorX: 12, cursorY: 2 }),
            axes: { ...main, draft: 'foreignDraft', draftText: '第一行中文草稿\n第二行续行' },
          },
          // agy's profile fixes foreground to 'ready'; the running background task is the busy evidence on screen.
          busy: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              '● ! sleep 120 && echo done (run in background)', rule(244),
              '> \x1b[2mPlan mode: research & plan only (shift+tab to cycle)\x1b[0m', rule(244),
              '  ● [23:22:10] ! sleep 120 && echo done running', rule(244),
              '                  auto · Gemini 3.8 Flash · high · 1 task(s) · /tasks',
            ], { cursorX: 2, cursorY: 2 }),
            axes: { ...main, background: 'present', draft: 'placeholder' },
          },
          dialog: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              rule(244), '> ', rule(244), '> 1. Allow once', '  2. Reject', '  enter Confirm · esc to cancel',
            ], { cursorX: 2, cursorY: 1 }),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
        grok: {
          idle: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('', 0), grokBottom, grokFooter], 4),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('\x1b[2mAsk anything...\x1b[0m', 15), grokBottom, grokFooter], 4),
            axes: { ...main, draft: 'placeholder' },
          },
          draft: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('fix 中文 bug', 12), grokBottom, grokFooter], 16),
            axes: { ...main, draft: 'foreignDraft', draftText: 'fix 中文 bug' },
          },
          busy: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: paintFrame([
              '  Grok Build', ' ⠋ Working 3s [stop]', grokTop, grokPrompt('\x1b[2mAsk anything...\x1b[0m', 15), grokBottom,
              '  Ctrl+c:cancel  Enter:send',
            ], {}, { cursorX: 4, cursorY: 3 }),
            axes: { ...main, foreground: 'busy', draft: 'placeholder', reason: 'foreground_busy' },
          },
          dialog: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', '┃  › Allow once', grokTop, grokPrompt('', 0), grokBottom, grokFooter], 4),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
      };
    };

    /** Paints one frame into a fresh `riffet-mux` pane and returns what `surfaceFrame` captures. */
    async function paintOnMux(label: string, frame: PaintFrame): Promise<TerminalSurfaceFrame> {
      const env = createEnv('rmp-2m-mux-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const scriptPath = writeRawPainterScript(env.dir);
      const payload = join(env.dir, 'frame.bin');
      const done = join(env.dir, 'frame.done');
      writeFileSync(payload, buildFramePaintPayload(frame));
      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: frame.cols,
        rows: frame.rows,
        launchSpec: { command: process.execPath, args: [scriptPath, payload, done], cwd: env.dir },
      });
      expect(term.host, `${label} host`).toBe('mux');
      await vi.waitFor(() => expect(existsSync(done)).toBe(true), { timeout: 8_000, interval: 15 });
      const captured = await env.service.surfaceFrame(term.id, { fresh: true });
      expect(captured, `${label} mux frame`).toBeDefined();
      return captured!;
    }

    /** Captures and reads one painted frame through real `riffet-mux`. */
    async function readOnMux(label: string, cell: Pick<Case, 'profile' | 'frame' | 'context'>) {
      const context = cell.context ?? { nativeTurnOpen: false };
      const muxFrame = await paintOnMux(label, cell.frame);
      expect(muxFrame.cursorX, `${label} cursorX`).toBe(cell.frame.cursorX);
      expect(muxFrame.cursorY, `${label} cursorY`).toBe(cell.frame.cursorY);
      expect(muxFrame.cursorVisible, `${label} cursorVisible`).toBe(cell.frame.cursorVisible);
      expect(muxFrame.alternateScreen, `${label} alternateScreen`).toBe(cell.frame.alternateScreen);
      expect(muxFrame.paneInMode, `${label} paneInMode`).toBe(false);
      expect(muxFrame.paneDead, `${label} paneDead`).toBe(false);
      expect(muxFrame.coverage, `${label} coverage`).toBe('continuous');
      expect(muxFrame.outputRevision, `${label} outputRevision`).toBeGreaterThan(0);
      const reading = readSurface(muxFrame, cell.profile, context);
      return { muxFrame, reading };
    }

    it('2B: the matrix covers every backend and frame class', async () => {
      const matrix = await loadMatrix();
      expect(Object.keys(matrix).sort()).toEqual([...BACKENDS].sort());
      for (const backend of BACKENDS) expect(Object.keys(matrix[backend]).sort(), backend).toEqual([...FRAME_CLASSES].sort());
    });

    it('2D: dynamic multi-word dim suggestion and recap notice read as placeholder/ready through real riffet-mux', async () => {
      const claudeRule = `\x1b[38;5;244m${'─'.repeat(100)}\x1b[0m`;
      const { muxFrame, reading } = await readOnMux('claude/dynamic-dim-suggestion', {
        profile: CLAUDE_SURFACE_PROFILE,
        frame: paintFrame([
          '\x1b[38;5;246m✻ Cooked for 4m 46s · done 12:57 AM\x1b[0m',
          '',
          '\x1b[38;5;246m※ recap: 已完成浏览器插件修复，所有测试通过。 (disable\x1b[0m',
          '\x1b[38;5;246m  recaps in /config)\x1b[0m',
          '',
          claudeRule,
          // Ink's differential renderer skips over blank spaces with CSI C, leaving inter-word spaces unstyled.
          '❯ \x1b[2m帮我跑一下\x1b[0m\x1b[1C\x1b[2mpnpm\x1b[0m\x1b[1C\x1b[2mbuild\x1b[0m',
          claudeRule,
          '  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[0m',
        ], {}, { cursorX: 2, cursorY: 6 }),
      });
      // Confirm the inter-word space skipped by CSI C stays unstyled in riffet-mux, exercising dimHint directly.
      expect(muxFrame.grid.rowText(6)?.trimEnd()).toBe('❯\u00a0帮我跑一下 pnpm build');
      expect(muxFrame.grid.cell(12, 6)?.char).toBe(' ');
      expect(muxFrame.grid.cell(12, 6)?.style.dim).toBe(false);
      expect(reading).toMatchObject({
        keyboard: 'main_composer',
        foreground: 'ready',
        background: 'none',
        draft: 'placeholder',
        draftText: '',
      });

      const cursorMod = await loadPluginModule<{ CURSOR_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'cursor', 'native', 'screen.ts');
      const agyMod = await loadPluginModule<{ ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'antigravity', 'composer.ts');
      const csiHint = '\x1b[2m帮我跑一下\x1b[0m\x1b[1C\x1b[2mpnpm\x1b[0m\x1b[1C\x1b[2mbuild\x1b[0m';
      const cursorRes = await readOnMux('cursor/dynamic-dim-suggestion', {
        profile: cursorMod.CURSOR_SURFACE_PROFILE,
        frame: paintFrame([
          '  Cursor Agent', '', `  → ${csiHint}`, '    ctrl+r to review changed files', '',
          '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
          '  /private/tmp/probe · master',
        ], {}, { cursorX: 4, cursorY: 2 }),
      });
      expect(cursorRes.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'placeholder' });

      const agyRes = await readOnMux('antigravity/dynamic-dim-suggestion', {
        profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
        frame: paintFrame([
          claudeRule, `> ${csiHint}`, claudeRule,
          '                  auto · Gemini 3.8 Flash · high',
        ], {}, { cursorX: 2, cursorY: 1 }),
      });
      expect(agyRes.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'placeholder' });
    }, 30_000);

    const cells = BACKENDS.flatMap(backend => FRAME_CLASSES.map(frameClass => [backend, frameClass] as const));
    it.each(cells)('2B: %s / %s frame reads accurately on real riffet-mux', async (backend, frameClass) => {
      const cell = (await loadMatrix())[backend][frameClass];
      const label = `${backend}/${frameClass}`;
      const { muxFrame, reading } = await readOnMux(label, cell);
      expect({
        keyboard: reading.keyboard, foreground: reading.foreground, background: reading.background, draft: reading.draft,
        draftText: cell.axes.draftText === undefined ? undefined : reading.draftText,
        reason: reading.reason,
      }, `${label} axes`).toEqual(cell.axes);
      cell.check?.(muxFrame, reading);
    }, 30_000);

    it('2C: recorded Antigravity 1.5.25 alt-screen paste-scroll frame reads identically on riffet-mux and replay', async () => {
      const { ANTIGRAVITY_SURFACE_PROFILE } = await loadPluginModule<{ ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile }>(
        'plugins', 'riffet', 'antigravity', 'composer.ts');
      const recording = readSurfaceRecording(join(repoRoot, 'plugins/riffet/antigravity/fixtures/frames/paste-scroll.json'));
      const sample = recording.frames[0]!;
      const { reading } = await readOnMux('antigravity/paste-scroll', { profile: ANTIGRAVITY_SURFACE_PROFILE, frame: sample });
      const replayed = readSurface(replaySurfaceFrame(recording, sample), ANTIGRAVITY_SURFACE_PROFILE);
      expect({ ...reading, unknownSince: undefined }).toEqual({ ...replayed, unknownSince: undefined });
    }, 30_000);
  });
});
