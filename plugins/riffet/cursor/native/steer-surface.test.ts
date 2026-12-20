import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { decodeSurfaceGrid, navigateSurface, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { writePrompt } from './input-delivery.js';
import { cursorIdleComposer, inspectCursorSurface } from './screen.js';
import { cursorSteerComposerReady, cursorSteerDraftRemainder, cursorSteerTextReadable, cursorSteerWithdrawalGraph, cursorTerminalSteerIdle, dryRunCursorSteer } from './steer-surface.js';

const build = '2026.12.02-5c6ebdc';
type RecordedFrame = Omit<TerminalSurfaceFrame, 'terminalId' | 'paneId' | 'epoch' | 'frameId' | 'capturedAt' | 'grid'> & {
  number: number; elapsedMs: number; rawLines: string[];
};
type Input = { after: number } & ({ key: string } | { paste: string });

function recording(path: string, version = build) {
  return JSON.parse(readFileSync(new URL(`../fixtures/frames/${version}/${path}.json`, import.meta.url), 'utf8')) as {
    cliVersion: string; scenario: string; frames: RecordedFrame[]; inputs?: Input[];
  };
}

const long = recording('transitions/long-tool');
const occupied = recording('transitions/occupied-tray');
const editing = recording('transitions/editing');
const ended = recording('transitions/turn-ended');
const interrupt = recording('interrupt');
const sendNow = recording('send-now');

function replay(record: ReturnType<typeof recording>, index: number, edit = (lines: string[]) => lines): TerminalSurfaceFrame {
  const { number, elapsedMs, rawLines, ...metadata } = record.frames[index]!;
  const grid = decodeSurfaceGrid(edit([...rawLines]), { cols: metadata.cols, rows: metadata.rows, styled: true });
  return { ...metadata, terminalId: record.scenario, paneId: '%0', epoch: 0, frameId: number, capturedAt: elapsedMs, grid };
}

const read = (frame: TerminalSurfaceFrame) => inspectCursorSurface(frame, undefined, false, true);
const readAll = (record: ReturnType<typeof recording>) => record.frames.map((_, i) => read(replay(record, i)));
const sequence = (...frames: TerminalSurfaceFrame[]) =>
  frames.map((frame, index) => ({ ...frame, frameId: index + 1, capturedAt: index * 80 }));

const longText = (long.inputs?.find(input => 'paste' in input) as { paste: string }).paste;
const itemText = (frame: TerminalSurfaceFrame) => {
  const tray = read(frame).followUpTray;
  if (tray.kind !== 'present' || !tray.items[0]) throw new Error('Fixture has no follow-up item');
  return tray.items[0].text;
};

test('ignores markdown tables and distant single-column boxes above the composer', () => {
  const record = recording('after-summarize', '2026.10.01-e373342');
  const table = replay(record, 0, lines => {
    const prompt = lines.findIndex(line => line.includes('Plan, search, build anything'));
    const next = [...lines];
    next[prompt - 4] = '  │ col a │ col b │';
    next[prompt - 3] = '  └───────┴───────┘';
    next[prompt - 2] = '  Done.';
    return next;
  });
  expect(read(table).followUpTray).toEqual({ kind: 'absent' });

  const distantBox = replay(record, 0, lines => {
    const prompt = lines.findIndex(line => line.includes('Plan, search, build anything'));
    const next = [...lines];
    next[prompt - 8] = '  │ note │';
    next[prompt - 7] = '  └──────┘';
    next[prompt - 5] = '  Line 1';
    next[prompt - 4] = '  Line 2';
    next[prompt - 3] = '  Line 3';
    next[prompt - 2] = '  Line 4';
    return next;
  });
  expect(read(distantBox).followUpTray).toEqual({ kind: 'absent' });
});

test('submits exactly once below a clipped /summarize result', async () => {
  const record = recording('after-summarize', '2026.10.01-e373342');
  const writes: string[] = [];
  let frame = replay(record, 0);
  await writePrompt({
    screen: async () => undefined,
    paste: async (text, submit) => {
      writes.push(text);
      if (submit) writes.push('Enter');
      frame = replay(record, 0, lines => lines.map(line =>
        line.replace('\x1b[2m→ Plan, search, build anything\x1b[22m', '→ ' + text.padEnd(28))));
    },
    keys: async keys => { writes.push(...keys); },
  }, async () => ({ frame, surface: inspectCursorSurface(frame) }), 'follow up', {
    current: () => true, commitFence: () => { writes.push('fence'); },
  });
  expect(writes).toEqual(['fence', 'follow up', 'Enter']);
});

test.each(['long-paste-80', 'paste-blank-rows'])('identifies occupied idle input in %s', name => {
  const surface = inspectCursorSurface(replay(recording(name), 0));
  expect(cursorIdleComposer(surface)).toBe(true);
  expect(surface.reading.draft).toBe('foreignDraft');
});

test('reads /clear above a menu containing a command with argument hints', () => {
  const surface = inspectCursorSurface(replay(recording('slash-clear-draft'), 0));
  expect(surface.state.footer).toBe(false);
  expect(surface.reading.draft).toBe('foreignDraft');
  expect(surface.selectedCommand).toBe('/clear');
});

test('rejects bare bracketed-paste markers from terminal steer text', () => {
  expect(cursorSteerTextReadable('strip ESC[201~ in paste')).toBe(false);
  expect(cursorSteerTextReadable('strip ESC[200~ in paste')).toBe(false);
  expect(cursorSteerTextReadable('ordinary follow-up text')).toBe(true);
});

describe('Cursor steer surface recordings', () => {
  test('reads the empty composer, staged draft, wrapped queued item and cleared tray in order', () => {
    const surfaces = readAll(long);
    expect(surfaces.map(({ reading, followUpTray }) => [reading.keyboard, reading.draft, followUpTray.kind])).toEqual([
      ['main_composer', 'placeholder', 'absent'], ['main_composer', 'foreignDraft', 'absent'],
      ['main_composer', 'placeholder', 'present'], ['main_composer', 'placeholder', 'present'],
      ['main_composer', 'placeholder', 'absent'],
    ]);
    expect(cursorSteerComposerReady(replay(long, 0))).toBe(true);
    expect(cursorSteerComposerReady(replay(long, 1))).toBe(false);
    for (const index of [2, 3]) {
      expect(surfaces[index]!.followUpTray).toMatchObject({
        kind: 'present', action: 'steer', hiddenLines: 0, items: [
          { text: longText, completeness: 'complete', focused: false, steering: false },
        ],
      });
    }
    expect(long.inputs?.map(input => input.after)).toEqual([1, 2, 4]);
  });

  test('preserves tray ordering, distinguishes active editing and retains legacy summaries', () => {
    const [old, draft, both] = readAll(occupied);
    expect(old!.followUpTray).toMatchObject({ action: 'steer', items: [{ text: expect.stringMatching(/^OLDER/) }] });
    expect(draft!.reading).toMatchObject({ draft: 'foreignDraft', draftText: expect.stringMatching(/^DRAFT/) });
    expect(draft!.followUpTray).toMatchObject({ action: 'edit-only', items: [{ text: expect.stringMatching(/^OLDER/) }] });
    expect(both!.followUpTray).toMatchObject({ action: 'steer', items: [
      { text: expect.stringMatching(/^OLDER/) }, { text: expect.stringMatching(/^DRAFT/) },
    ] });
    expect(readAll(editing).map(surface => surface.followUpTray)).toMatchObject([
      { action: 'steer', items: [{ focused: false, completeness: 'complete' }] },
      { action: 'edit', focusedIndex: 0, items: [{ focused: true, completeness: 'unknown' }] },
    ]);
    const stop = read(replay(interrupt, 0));
    expect(stop.followUpTray).toMatchObject({ action: 'interrupt', items: [{ steering: true }] });
    expect(stop.controls.followUps).toEqual({ next: 'interrupt', text: expect.stringMatching(/ · steering$/) });
    expect(read(replay(sendNow, 0)).followUpTray).toMatchObject({ action: 'send', items: [{ steering: false }] });
  });

  test('runs one independent Enter per commit and can stop on the recapture just before writing', async () => {
    const [empty, draft, queued, stillQueued, cleared] = long.frames.map((_, i) => replay(long, i)) as [
      TerminalSurfaceFrame, TerminalSurfaceFrame, TerminalSurfaceFrame, TerminalSurfaceFrame, TerminalSurfaceFrame,
    ];
    const queue = await dryRunCursorSteer('queue', build, longText, sequence(empty, draft, draft, queued, stillQueued));
    expect(queue.keys).toEqual(['Enter']);
    expect(queue.result).toMatchObject({ status: 'reached', state: { node: 'queued' } });
    const promote = await dryRunCursorSteer('promote', build, longText, sequence(queued, stillQueued, cleared, cleared));
    expect(promote.keys).toEqual(['Enter']);
    expect(promote.result).toMatchObject({ status: 'reached', state: { node: 'empty' } });
    const redrawn = await dryRunCursorSteer('promote', build, longText, sequence(queued, cleared));
    expect(redrawn.keys).toEqual([]);
    expect(redrawn.result).toMatchObject({ status: 'stopped', reason: 'position_changed' });
  });

  test('withdraws one precisely matched idle follow-up and refuses promoted or changed items', async () => {
    const single = recording('transitions/steer-withdraw');
    const wrapped = recording('transitions/steer-withdraw-wrapped');
    const promoted = recording('transitions/steer-promoted-noop');
    const idleSendNow = recording('transitions/steer-idle-send-now');
    const emptyEdit = recording('transitions/steer-edit-empty');
    const one = replay(single, 0);
    const text = itemText(one);
    async function withdraw(value: string, frames: readonly TerminalSurfaceFrame[], version = build) {
      const keys: string[] = [];
      let index = 0;
      const result = await navigateSurface({ graph: cursorSteerWithdrawalGraph(version, value), version,
        target: { node: 'staged', focus: value }, commit: 'withdraw', capture: async () => frames[index++],
        press: async key => { keys.push(key); }, beforeCommit: () => {}, intervalMs: 1, timeoutMs: 100 });
      return { keys, result };
    }
    for (const fixture of [single, wrapped]) {
      const initial = replay(fixture, 0);
      const result = await withdraw(itemText(initial), sequence(initial, initial, replay(fixture, 1), replay(fixture, 2)));
      expect(result.keys).toEqual(['Escape']);
      expect(result.result.status).toBe('reached');
    }
    const active = replay(promoted, 0);
    expect(read(active).followUpTray).toMatchObject({ action: 'interrupt', items: [{ text, steering: true }] });
    const changed = [active, replay(occupied, 2), replay(editing, 1), replay(long, 1), replay(long, 2),
      replay(idleSendNow, 0), replay(emptyEdit, 1), replay(emptyEdit, 3)];
    for (const current of changed) {
      const frame = { ...current, terminalId: one.terminalId };
      expect((await withdraw(text, sequence(frame, frame))).keys).toEqual([]);
      expect((await withdraw(text, sequence(one, frame))).keys).toEqual([]);
    }
    expect((await withdraw(text, sequence(one, one), '2026.12.02-deadbee')).keys).toEqual([]);
  });

  test('clears only the recorded owned draft and stops on a changed draft before either key', async () => {
    const busy = recording('transitions/steer-clear-busy');
    const wrapped = recording('transitions/steer-clear-wrapped');
    const [draft, partial, empty] = [1, 2, 3].map(index => replay(wrapped, index)) as TerminalSurfaceFrame[];
    const [short, cleared] = [1, 2].map(index => replay(busy, index)) as TerminalSurfaceFrame[];
    const text = (wrapped.inputs![0] as { paste: string }).paste;
    const singleLine = (busy.inputs![0] as { paste: string }).paste;
    const remainder = cursorSteerDraftRemainder(draft!, text)!;
    expect(remainder).toBeTruthy();
    expect(cursorTerminalSteerIdle(empty!)).toBe(true);
    for (const frame of [draft!, partial!, cleared!, replay(ended, 1), { ...empty!, paneInMode: true }]) {
      expect(cursorTerminalSteerIdle(frame)).toBe(false);
    }
    for (const [staged, next, value, state] of [[short!, cleared!, singleLine, 'empty'], [draft!, partial!, text, 'shortDraft'],
      [partial!, empty!, remainder, 'empty']] as const) {
      const result = await dryRunCursorSteer('clear-draft', build, value, sequence(staged, staged, next, next));
      expect(result.keys).toEqual(['C-u']);
      expect(result.result).toMatchObject({ status: 'reached', state: { node: state } });
      const overwritten = { ...short!, terminalId: staged.terminalId };
      if (value !== singleLine) expect((await dryRunCursorSteer('clear-draft', build, value, sequence(staged, overwritten))).keys).toEqual([]);
    }
    const occupiedTray = { ...replay(occupied, 2), terminalId: draft!.terminalId };
    expect((await dryRunCursorSteer('clear-draft', build, text, sequence(draft!, occupiedTray))).keys).toEqual([]);
    expect((await dryRunCursorSteer('clear-draft', '2026.12.02-deadbee', text, sequence(draft!, draft!))).keys).toEqual([]);
  });

  test.each([undefined, 'grok 2.0.15', '2026.12.02', '2026.12.02-deadbee', '2026.12.03-5c6ebdc'])(
    'sends zero keys for unverified build %s', async version => {
      const queued = replay(long, 2);
      expect((await dryRunCursorSteer('promote', version, longText, sequence(queued, queued))).keys).toEqual([]);
      expect((await dryRunCursorSteer('queue', version, longText,
        sequence(replay(long, 0), replay(long, 1), replay(long, 1)))).keys).toEqual([]);
    },
  );

  test('leaves earlier items, drafts, editors, interrupt prompts and send-now prompts alone', async () => {
    const cases = [
      { frame: replay(occupied, 0), text: 'a different, newly submitted message' },
      { frame: replay(occupied, 1), text: itemText(replay(occupied, 0)) },
      { frame: replay(occupied, 2), text: itemText(replay(occupied, 2)) },
      { frame: replay(editing, 1), text: itemText(replay(editing, 1)) },
      { frame: replay(interrupt, 0), text: itemText(replay(interrupt, 0)) },
      { frame: replay(sendNow, 0), text: itemText(replay(sendNow, 0)) },
    ];
    for (const { frame, text } of cases) {
      expect((await dryRunCursorSteer('promote', build, text, sequence(frame, frame))).keys).toEqual([]);
    }
    // Even an exact-text draft predating paste is somebody else's input.
    const existingDraft = replay(long, 1);
    expect((await dryRunCursorSteer('queue', build, longText, sequence(existingDraft, existingDraft, existingDraft))).keys).toEqual([]);
  });

  test('rejects clipped, unknown, apparently steering and unowned keyboard states', async () => {
    const original = replay(long, 2);
    function replace(record: ReturnType<typeof recording>, index: number, from: string, to: string) {
      return replay(record, index, lines => lines.map(line => line.includes(from)
        ? line.replace(from, to).replace(/ {20,}/, padding => ' '.repeat(padding.length + from.length - to.length))
        : line));
    }
    // The live trial prompts fit in two tray rows. These perturbations exercise the CLI's
    // documented-in-code overflow indicator, a malformed tray, and mismatched action/badge.
    const hidden = replace(long, 2, 'enter steer', '+1 more line · enter steer');
    const ellipsis = replace(long, 2, 'returns.', 'return…');
    const unknown = replace(long, 2, 'enter steer', 'enter maybe');
    const cropped = replace(long, 2, '┌─ follow-ups', '  ───────────');
    const steering = replace(interrupt, 0, 'enter interrupt and send', 'enter steer');
    const plain = (line: string) => line.replace(/\x1b\[[\d;:]*m/g, '');
    const reshapeComposer = (edit: (lines: string[], index: number) => string[]) =>
      replay(long, 2, lines => edit(lines, lines.findIndex(line => plain(line).includes('→ Add a follow-up'))));
    const approval = reshapeComposer((lines, index) => {
      lines[index - 1] = 'Run this command?';
      lines[index] = '  → Proceed (y)';
      return lines;
    });
    const exitArmed = reshapeComposer((lines, index) => lines.map((line, row) =>
      row <= index ? line : row === index + 1 ? 'Press Ctrl+C again to exit' : ''));
    const placeholderLookalike = reshapeComposer((lines, index) => {
      lines[index] = plain(lines[index]!);
      return lines;
    });
    expect(read(hidden).followUpTray).toMatchObject({ hiddenLines: 1, items: [{ completeness: 'unknown' }] });
    expect(read(ellipsis).followUpTray).toMatchObject({ items: [{ completeness: 'truncated' }] });
    expect(read(unknown).followUpTray).toMatchObject({ action: 'unknown' });
    expect(read(cropped).followUpTray.kind).toBe('unknown');
    expect(read(steering).followUpTray).toMatchObject({ action: 'steering', items: [{ steering: true }] });
    expect(read(approval).reading.keyboard).toBe('dialog');
    expect(read(exitArmed).controls.exitArmed).toBe(true);
    for (const frame of [hidden, ellipsis, unknown, cropped, steering, approval, exitArmed, placeholderLookalike,
      { ...original, paneInMode: true }, { ...original, truncated: true }]) {
      const text = frame === steering ? itemText(steering) : longText;
      expect((await dryRunCursorSteer('promote', build, text, sequence(frame, frame))).keys).toEqual([]);
    }
  });

  test('still predicts Enter when the recorded last frame says steer after the target ended', async () => {
    // tail-late-s5: live tap saw the original turn end before sample 2. The CLI sent a new
    // ordinary request. Phase 2 settles that outcome and holds Riffet's queue until then.
    const [before, afterEnd, newTurn] = ended.frames.map((_, i) => replay(ended, i)) as [
      TerminalSurfaceFrame, TerminalSurfaceFrame, TerminalSurfaceFrame,
    ];
    expect(readAll(ended).map(surface => [surface.state.phase, surface.followUpTray.kind])).toEqual([
      ['busy', 'present'], ['idle', 'present'], ['busy', 'absent'],
    ]);
    expect(read(afterEnd).followUpTray).toMatchObject({ action: 'steer' });
    expect(ended.inputs).toEqual([{ after: 2, key: 'Enter' }]);
    const attempted = await dryRunCursorSteer('promote', build, itemText(before), sequence(before, afterEnd, newTurn, newTurn));
    expect(attempted.keys).toEqual(['Enter']);
  });
});
