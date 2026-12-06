import { afterEach, expect, it, vi } from 'vitest';
import { composerHolds, composerText, editableComposer, emptyComposer, wipeComposer } from './composer.js';

afterEach(() => {
  vi.useRealTimers();
});

const rule = '─'.repeat(176);
// agy 1.5.18 with a background command running: the task list sits in its own bordered block under the composer.
const withTasks = (prompt: string) =>
  [
    '● ! sleep 120 && echo done (run in background)',
    rule,
    prompt,
    rule,
    '  ● [23:22:10] ! sleep 120 && echo done running',
    rule,
    '                                    auto · Gemini 3.8 Flash · high · 1 task(s) · /tasks',
  ].join('\n');

it('reads the composer above the background task list', () => {
  expect(composerHolds(composerText(withTasks('> hello there')), 'hello there')).toBe(true);
  expect(composerText(withTasks('>'))).toBe('');
  expect(emptyComposer(withTasks('>'))).toBe(true);
  expect(emptyComposer(withTasks('> hello there'))).toBe(false);
});

it('does not take an earlier prompt in the transcript for the composer when a dialog sits at the bottom', () => {
  const screen = [rule, '> hello there', '▸ Thought for 2s', rule, 'Allow this command?', '> Yes', '  No', rule].join('\n');
  expect(composerHolds(composerText(screen), 'hello there')).toBe(false);
});

it('keeps indented horizontal rules inside multiline input', () => {
  const body = ['section one', '─'.repeat(40), 'section two', 'TAIL_SENTINEL_99'];
  const prompt = '> ' + body.join('\n  ');
  expect(composerHolds(composerText(withTasks(prompt)), body.join('\n'))).toBe(true);
});

it('rejects non-editable menus/dialogs and aborts wiping mid-sequence on activity without sending C-c', async () => {
  expect(editableComposer(`${rule}\n> [x] Yes\n${rule}`)).toBe(false);
  expect(editableComposer(`${rule}\n> draft\n${rule}\n> 1. Yes`)).toBe(false);
  expect(editableComposer(`${rule}\n> draft\n${rule}\n↑/↓ to navigate`)).toBe(false);
  expect(editableComposer(`${rule}\n> check ↑/↓ and enter Confirm\n${rule}`)).toBe(true);
  expect(editableComposer(`${rule}\n> draft\n${rule}`)).toBe(true);

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let aborted = false;
  const pressed: string[][] = [];
  const task = wipeComposer(
    {
      screen: async () => `${rule}\n> partial\n${rule}`,
      keys: async keys => {
        pressed.push(keys);
        if (keys.includes('C-u')) aborted = true;
      },
    },
    () => aborted,
  );
  await vi.advanceTimersByTimeAsync(200);
  await expect(task).resolves.toMatchObject({ cleared: false, aborted: true });
  expect(pressed.flat()).not.toContain('C-c');
});
