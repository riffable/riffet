import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readSurface, SurfaceTracker, type SurfaceReading } from '../../../../../packages/plugin-api/src/kit/surface.js';
import { CLAUDE_SURFACE_PROFILE } from '../../adapters/cli/claude-code.js';
import { readSurfaceRecording, replaySurfaceFrame } from './fixtures/surface-recording.js';
import { inspectClaudeScreen } from './launch.js';
import { ComposerDriver } from './composer.js';
import { ClaudeSurfaceReader } from './surface.js';
import { ClaudeSurfaceObservation } from './surface-observation.js';
import { AppError } from '../../errors.js';
import * as compatSignals from '../../compat-signals.js';
import type { Session } from '../../../../../packages/contracts/src/index.js';

type Axes = Pick<SurfaceReading, 'keyboard' | 'foreground' | 'background' | 'draft'>;
type Foreground = Axes['foreground'];
interface ExpectedFrame {
  axes: Axes;
  nativeTurnOpen?: boolean;
  tracked?: Pick<SurfaceReading, 'foreground' | 'reason'>;
  /** What `inspectClaudeScreen` adds for a panel the profile only reads as a dialog. */
  routeBackground?: Axes['background'];
  expectedPaste?: string;
}

const main = (foreground: Foreground, draft: Axes['draft'] = 'empty', background: Axes['background'] = 'none'): Axes =>
  ({ keyboard: 'main_composer', foreground, background, draft });
const busy = { axes: main('busy'), nativeTurnOpen: true };
const ambiguous = { axes: main('unknown') };
const settled = { ...ambiguous, tracked: { foreground: 'ready' } } satisfies ExpectedFrame;
const dialog = (background: Axes['background'] = 'unknown'): Axes =>
  ({ keyboard: 'dialog', foreground: 'unknown', background, draft: 'unknown' });
const fixtureAttachment = `/tmp/${'x'.repeat(43)}/riffet-attachments/${'a'.repeat(36)}/red-square.png`;
const fixtureWideText = '这个会话的示例消息，包含一行中文和一张图片，请回复一个字就结束。'.repeat(4).slice(0, 99);
const fixtureScrollText = `[TCK:long-paste] ${'abcXYZ123'.repeat(64).slice(0, 568)} LONG_PASTE_END`;

// Expectations describe the visible TUI and the mock turn boundary. A running shell remains visible
// in its panel, and Claude's explicit interruption notice marks the old foreground turn as stopped.
const expected: Record<string, Record<string, ExpectedFrame[]>> = {
  '2.1.332': {
    ...Object.fromEntries([80, 100, 120, 160, 199].flatMap(width => ['plain', 'diff'].map(layout =>
      [`composer-width-${width}-${layout}`, [{ axes: main('ready'), nativeTurnOpen: true }]]))),
    'escape-retry-empty-composer': [{ ...ambiguous, nativeTurnOpen: true }],
    'escape-retry-cleared-composer': [{ ...ambiguous, nativeTurnOpen: true }],
    'active-retry': [busy],
    'active-compact': [busy],
    'active-main-tool': [busy],
    'active-subagent': [{ axes: main('busy', 'empty', 'present'), nativeTurnOpen: true }],
    'active-permission': [{ axes: dialog(), nativeTurnOpen: true }],
    'active-thinking': [busy],
    'composer-empty': [{ axes: main('ready') }],
    'composer-idle-split': [{ axes: main('ready'), nativeTurnOpen: true }],
    'composer-diff-open': [{ axes: main('ready'), nativeTurnOpen: true }],
    'escape-restored-draft': [{ axes: main('ready', 'foreignDraft'), nativeTurnOpen: true }],
    'foreground-thinking': [busy],
    'foreground-long-tool': [busy],
    'composer-suggestion': [{ axes: main('ready', 'placeholder') }],
    'composer-hardware-cursor': [{ axes: main('ready', 'placeholder') }],
    'composer-paste-single': [{ axes: main('ready', 'foreignDraft') }],
    'composer-paste-multi': [{ axes: main('ready', 'foreignDraft') }],
    'composer-rule-offscreen': [{ axes: main('ready', 'foreignDraft'), expectedPaste: '[TCK:long-paste]' + '字'.repeat(767) + 'LONG_PASTE_113' }],
    'composer-viewport-clipped': [{ axes: main('ready', 'foreignDraft'), expectedPaste: '字'.repeat(798) + '末' }],
    'composer-scroll-paste': [{ axes: main('ready', 'foreignDraft'), expectedPaste: fixtureScrollText }],
    'composer-wrap-wide-with-attachment': [{ axes: main('ready', 'foreignDraft'), expectedPaste: `${fixtureWideText}\n\n${fixtureAttachment}` }],
    'composer-wrap-attachment-path': [{ axes: main('ready', 'foreignDraft'), expectedPaste: `Reply OK.\n\n${fixtureAttachment}` }],
    spinner: [busy, busy, busy],
    stream: [busy, busy, busy],
    'stream-finish': [busy, { ...ambiguous, tracked: { foreground: 'busy', reason: 'output_growth' } }, ambiguous, settled],
    'wrapped-answer-settle': [ambiguous, ambiguous, settled],
    'tool-running': [busy],
    'interrupt-replace': [busy, { axes: main('ready') }, busy, { axes: main('ready') }],
    'composer-tasks': [{ axes: main('ready', 'empty', 'present') }],
    'tasks-entry-focused': [{ axes: { keyboard: 'footer', foreground: 'unknown', background: 'present', draft: 'empty' } }],
    'agent-list': [{ axes: main('ready', 'empty', 'present') }],
    'agent-view': [{ axes: { keyboard: 'footer', foreground: 'unknown', background: 'present', draft: 'placeholder' } }],
    'background-list': [{ axes: dialog(), routeBackground: 'present' }],
    'background-task': [{ axes: dialog(), routeBackground: 'present' }],
    'permission-dialog': [{ axes: dialog(), nativeTurnOpen: true }],
    question: [{ axes: dialog(), nativeTurnOpen: true }],
    'error-429': [{ axes: main('ready', 'placeholder') }],
    'error-500': [{ axes: main('ready', 'placeholder') }],
    'error-disconnect': [{ axes: main('ready', 'placeholder') }],
  },
};

function axes({ keyboard, foreground, background, draft }: SurfaceReading): Axes {
  return { keyboard, foreground, background, draft };
}

const root = join(import.meta.dirname, 'fixtures/frames');
it('has expectations for every recorded Claude Code version', () => {
  expect(readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort())
    .toEqual(Object.keys(expected).sort());
});

for (const [version, scenarios] of Object.entries(expected)) {
  describe(`Claude Code ${version} surface frames`, () => {
    const folder = join(root, version);
    it('has one recording for each scenario', () => {
      expect(readdirSync(folder).filter(name => name.endsWith('.json')).sort())
        .toEqual(Object.keys(scenarios).map(name => `${name}.json`).sort());
    });

    it.each(Object.entries(scenarios))('%s', (scenario, readings) => {
      const recording = readSurfaceRecording(join(folder, `${scenario}.json`));
      expect(recording).toMatchObject({ cliVersion: version, scenario });
      expect(recording.frames).toHaveLength(readings.length);
      const tracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
      for (const [index, sample] of recording.frames.entries()) {
        const expectedFrame = readings[index]!;
        const label = `${scenario} frame ${index + 1}`;
        expect(sample.number, label).toBe(index + 1);
        expect(sample.rawLines, label).toHaveLength(sample.rows);
        expect(sample.rawLines.join('\n'), label).not.toMatch(/\x1b\]|\x9d|\/(?:Users|home|var\/folders|…\/folders)\/|fixture-mock-key/i);
        const frame = replaySurfaceFrame(recording, sample);
        const context = { nativeTurnOpen: expectedFrame.nativeTurnOpen ?? false };
        const reading = readSurface(frame, CLAUDE_SURFACE_PROFILE, context);
        const tracked = tracker.observe(frame, context);
        expect.soft(axes(reading), `${label} readSurface (${reading.reason ?? 'ready'})`).toEqual(expectedFrame.axes);
        expect.soft(axes(tracked), `${label} SurfaceTracker (${tracked.reason ?? 'ready'})`)
          .toEqual({ ...expectedFrame.axes, foreground: expectedFrame.tracked?.foreground ?? expectedFrame.axes.foreground });
        if (expectedFrame.tracked) expect.soft(tracked.reason, `${label} SurfaceTracker reason`).toBe(expectedFrame.tracked.reason);
        if (expectedFrame.routeBackground) {
          expect.soft(inspectClaudeScreen(frame, { id: frame.terminalId, epoch: frame.epoch }, () => true).background, `${label} route`)
            .toBe(expectedFrame.routeBackground);
        }
        if (expectedFrame.expectedPaste) {
          const terminal = { id: frame.terminalId, epoch: frame.epoch };
          const surfaceReader = new ClaudeSurfaceReader({} as never, () => false);
          const composer = new ComposerDriver({ terminal: {} as never, surfaceReader, sessionId: () => 'work', assertExpectedStop: async () => undefined });
          expect(composer.pasteBlock(frame, terminal, expectedFrame.expectedPaste, '')).toBeUndefined();
          expect(composer.pasteBlock(frame, terminal, expectedFrame.expectedPaste + 'x', '')).toBe('wrapped_draft_mismatch');
        }
        if (scenario === 'composer-hardware-cursor') expect(frame.cursorVisible, label).toBe(true);
      }
    });
  });
}

it('keeps an ambiguous turn’s surface reason and samples each open turn separately', () => {
  const recording = readSurfaceRecording(join(root, '2.1.332/escape-retry-empty-composer.json'));
  const frame = replaySurfaceFrame(recording, recording.frames[0]!);
  const tracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
  tracker.observe(frame, { nativeTurnOpen: true });
  const later = { ...frame, frameId: frame.frameId + 1, capturedAt: frame.capturedAt + 8_100 };
  const reading = tracker.observe(later, { nativeTurnOpen: true });
  expect(reading).toMatchObject({ escalationReady: true, reason: 'ambiguous_status' });
  const pane = { id: frame.terminalId, epoch: frame.epoch };
  const session = { id: 'session', terminalId: pane.id } as Session;
  let turnSeq = 1;
  const diagnostics = new ClaudeSurfaceObservation({
    terminalId: () => pane.id, cliVersion: () => '2.1.332', disposed: () => false,
    process: () => 'alive', nativeTurnOpen: () => true, hasQueuedRun: () => false,
    journalTurnId: () => `turn-${turnSeq}`, turnSeq: () => turnSeq,
    session: () => session, getSession: () => session,
    status: () => ({ phase: 'busy' }), setStatus: () => undefined,
  });
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  const drift = vi.spyOn(compatSignals, 'recordSurfaceUnknown').mockImplementation(() => {});
  try {
    diagnostics.observeSurface(inspectClaudeScreen(later, pane, () => false, false, reading));
    const error = new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'No end', 409);
    for (const turn of [1, 2]) {
      turnSeq = turn;
      for (let attempt = 0; attempt < 3; attempt++) {
        diagnostics.logSurfaceFailure('interrupt', error);
        diagnostics.recordUnknown(later, reading);
      }
    }
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line).slice('[claude-surface] '.length)))).toMatchObject([1, 2].map(turn => ({
      op: 'interrupt', reason: 'native_interrupt_unconfirmed',
      surface: { reason: 'ambiguous_status' }, journal: { turnSeq: turn, openTurn: `turn-${turn}` },
    })));
    expect(drift).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
    drift.mockRestore();
  }
});
