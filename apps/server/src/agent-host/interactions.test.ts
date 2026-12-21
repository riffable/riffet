import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { surfaceFrameFromString, type ApprovalSurfaceSpec, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { CURSOR_APPROVAL_SCROLLBACK_ROWS, type NativeInteraction, type NativeInteractionResponse, type Session } from '../../../../packages/contracts/src/index.js';
import type { TerminalInteractionControl, TerminalService } from '../terminal/service.js';
import { NativeInteractions } from './interactions.js';

/** Test-local approval markers; production supplies the same spec from the Cursor backend descriptor. */
const cursorApprovalSurface: ApprovalSurfaceSpec = {
  approvalTitle: /^ *(?:Write to this file\?|Run this command(?: outside the sandbox)?\?) *$/m,
  writeTitle: 'Write to this file?',
  writePreview: /^(.+?)\s+\+\d+\s+-\d+$/,
  writeTarget: /^in (.+)$/,
  batchLabel: /^ *Approval \d+ of \d+ *$/m,
  switchHint: '←/→ to switch approval',
  reviewFooter: 'ctrl+r to review changed files',
  feedbackPrompt: /^\s*→\s*Tell the agent what to do instead\b/m,
};

const session: Session = {
  id: 'session-1', projectId: 'project-1', kind: 'native', title: 'Conversation', tags: [],
  state: 'running', backendId: 'cursor', mode: 'agent', terminalId: 'terminal-1',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

/** Cursor's bordered AskQuestion layout, including the actual CJK/English wrap boundary. */
function question(index: 1 | 2, state: { focus?: number; selected?: number; other?: string[] } = {}): string {
  const choices = index === 1
    ? ['Rename the module to feed (Recommended)', 'Keep the current names for now']
    : ['Proceed with the implementation (Recommended)', 'Only prepare the design'];
  const lines = [
    'Arch Lab next steps',
    `Question ${index} of 2`,
    `${index}. ${index === 1 ? 'Should the Feed-specific parts be renamed?' : 'What should happen next?'}`,
    ...choices.map((label, row) => `${(state.focus ?? 0) === row ? '› ' : '  '}[${state.selected === row ? 'x' : ' '}] ${label}`),
    `${state.focus === 2 ? '› ' : '  '}[${state.other ? 'x' : ' '}] Other: ${state.other?.[0] ?? '(type to answer)'}`,
    ...(state.other?.slice(1) ?? []),
    '↑/↓ option · ←/→ question · Space select · Enter next/submit · Esc to skip',
  ];
  const width = Math.max(...lines.map(line => line.length));
  return [
    `┌${'─'.repeat(width + 2)}┐`,
    ...lines.map(line => `│ ${line.padEnd(width)} │`),
    `└${'─'.repeat(width + 2)}┘`,
  ].join('\n');
}

/** TRAE command authorization, including command context and the CLI's numbered choices. */
function commandPermission(focus = 0, wrapFirst = false): string {
  const choices = [
    wrapFirst ? ['1. Yes, proceed', '(y)'] : ['1. Yes, proceed (y)'],
    ['2. Yes, switch this session to auto mode (r)'],
    ['3. Yes, switch this session to full access mode (f)'],
    ['4. No, and tell TRAE CLI what to do differently (esc)'],
  ];
  return [
    '  Would you like to run the following command?',
    '  Thread: Inspect workspace',
    '  Reason: Check the working tree before making changes.',
    '',
    '  cd /tmp/example-workspace &&',
    '  git status --short',
    '',
    ...choices.flatMap(([label, ...continuation], index) => [
      `${focus === index ? '❯ ' : '  '}${label}`,
      // Terminal wrapping can put continuation text at column zero.
      ...continuation,
    ]),
    '',
    '  enter confirm | esc cancel | o open thread',
  ].join('\n');
}

type Input = { keys: string[] } | { paste: string; submit: boolean };
type Step = Input & { screen: string };

/** Each input advances to one explicit fixture; this is not a second implementation of the CLI. */
function harness(initial: string, steps: Step[], cursor?: { visibleRows: number }) {
  let screen = initial;
  const calls: Input[] = [];
  const remaining = [...steps];
  const write = async (input: Input) => {
    calls.push(input);
    const step = remaining.shift();
    expect(step, 'unexpected terminal input').toBeDefined();
    const { screen: next, ...expected } = step!;
    expect(input).toEqual(expected);
    screen = next;
  };
  const control: TerminalInteractionControl = {
    screen: async () => cursor ? screen.split('\n').slice(-cursor.visibleRows).join('\n') : screen,
    keys: async keys => write({ keys }),
    paste: async (paste, submit) => write({ paste, submit }),
  };
  const scrollback = vi.fn(async () => screen);
  const terminal = {
    get: async () => ({ id: 'terminal-1', epoch: 1, state: 'running' }),
    screen: async (_id: string, options?: { scrollback?: number }) => options?.scrollback ? scrollback() : control.screen(),
    withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) => task(control),
  } as unknown as TerminalService;
  const interactions = new NativeInteractions(terminal, cursor && {
    recoverCursorApprovals: true,
    approvalSurface: cursorApprovalSurface,
    settledScreen: text => text === '→ Add a follow-up',
  });
  return { interactions, calls, remaining, scrollback, repaint: (next: string) => { screen = next; } };
}

function response(interaction: NativeInteraction, requestId: string, input: Partial<NativeInteractionResponse> = {}): NativeInteractionResponse {
  return { requestId, interactionId: interaction.id, revision: interaction.revision, action: 'answer', ...input };
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('NativeInteractions Claude additional directory trust', () => {
  const readScreen = (name: string) => readFileSync(new URL(`../backends/claude/fixtures/screens/2.1.332/${name}.txt`, import.meta.url), 'utf8');
  const decline = readScreen('additional-directory-trust');
  const allow = readScreen('additional-directory-trust-allow-focused');
  const claudeSession: Session = { ...session, backendId: 'claude' };

  it.each([
    { initial: decline, moved: allow, key: 'Down', option: 'option:option-1', after: '❯' },
    { initial: allow, moved: decline, key: 'Up', option: 'option:option-0', after: 'Directory was not added.' },
  ])('moves to $option before sending Enter', async ({ initial, moved, key, option, after }) => {
    const h = harness(initial, [{ keys: [key], screen: moved }, { keys: ['Enter'], screen: after }]);
    const interaction = (await h.interactions.current(claudeSession))!;
    const result = await settle(h.interactions.respond(claudeSession, response(interaction, 'additional-directory', { action: option })));
    expect(result.status).toBe('completed');
    expect(h.calls).toEqual([{ keys: [key] }, { keys: ['Enter'] }]);
  });
});

describe('NativeInteractions Cursor approvals', () => {
  const rule = '  ────────────────────────────────────────────────';
  const focused = (labels: string[], focus: number) => labels.map((label, index) => `${index === focus ? '   → ' : '     '}${label}`);

  function writeApproval(page: number, focus = 0, previewPath = '.../src/example.ts'): string {
    return [
      rule,
      `  Approval ${page} of 6`,
      '',
      `  ${previewPath} +33 -9`,
      rule,
      '  + first line',
      '  + last line',
      '  … truncated (7 more lines)',
      '',
      '  Write to this file?',
      '  in /tmp/workspace/src/example.ts',
      ...focused(['Proceed (y)', 'Reject & propose changes (esc or n or p)', 'Add Write(/tmp/.../example.ts) to allowlist? (tab)', 'Run Everything (shift+tab)'], focus),
      '',
      '  ←/→ to switch approval',
    ].join('\n');
  }

  it('uses the same scrolled approval for reading, moving focus and answering, and invalidates a previous batch page', async () => {
    const h = harness(writeApproval(1), [
      { keys: ['Down'], screen: writeApproval(1, 1) },
      { keys: ['Enter'], screen: writeApproval(2) },
    ], { visibleRows: 12 });
    const current = (await h.interactions.current(session))!;
    expect(current.options.map(option => option.label)).toEqual([
      'Proceed', 'Reject & propose changes', 'Add Write(/tmp/.../example.ts) to allowlist?', 'Run Everything',
    ]);
    expect(current.message).toContain('+ first line');
    const answered = await settle(h.interactions.respond(session, response(current, 'write-1', { action: 'option:option-1' })));
    expect(answered.status).toBe('advanced');
    expect(answered.interaction?.id).not.toBe(current.id);
    await expect(h.interactions.respond(session, response(current, 'write-stale', { action: 'option:option-0' })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.calls).toEqual([{ keys: ['Down'] }, { keys: ['Enter'] }]);
  });

  it('does not attach a previous file preview to a different visible target', async () => {
    const h = harness(writeApproval(1, 0, '.../src/previous.ts'), [], { visibleRows: 12 });
    expect(await h.interactions.current(session)).toBeNull();
  });

  it('checks the batch header even when similar text is visible inside the diff', async () => {
    const withPageText = (page: number) => writeApproval(page).replace('  + last line', '  + last line\n    Approval 6 of 6');
    const h = harness(withPageText(1), [], { visibleRows: 14 });
    const first = (await h.interactions.current(session))!;
    h.repaint(withPageText(2));
    await expect(h.interactions.respond(session, response(first, 'wrong-page', { action: 'option:option-0' })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.calls).toEqual([]);
  });

  it('recovers the batch header for a binary write preview', async () => {
    const binary = writeApproval(1)
      .replace(' +33 -9', '')
      .replace('  + first line\n  + last line\n  … truncated (7 more lines)', '');
    const h = harness(binary, [], { visibleRows: 12 });
    expect((await h.interactions.current(session))?.options).toHaveLength(4);
  });

  it.each([
    { screen: 'Interrupted repaint', status: 'uncertain' },
    { screen: '→ Add a follow-up', status: 'completed' },
  ])('ignores the review footer at option indentation and reports $status after the answer', async ({ screen, status }) => {
    const command = [
      rule,
      '  $ node --version in .',
      '',
      '  Run this command?',
      '  Not in allowlist: node',
      ...focused(['Run (once) (y)', 'Add Shell(node) to allowlist? (tab)', 'Run Everything (shift+tab)', 'Skip & tell the agent what to do instead (esc or n)'], 0),
      '     ctrl+r to review changed files',
    ].join('\n');
    const h = harness(command, [{ keys: ['Enter'], screen }], { visibleRows: 40 });
    const current = (await h.interactions.current(session))!;
    expect(current.options).toHaveLength(4);
    expect(h.scrollback).not.toHaveBeenCalled();
    const request = response(current, 'run-once', { action: 'option:option-0' });
    expect(await settle(h.interactions.respond(session, request))).toMatchObject({ status });
    await h.interactions.respond(session, request);
    expect(h.calls).toEqual([{ keys: ['Enter'] }]);
  });
});

describe('NativeInteractions TRAE command permission execution', () => {
  const traeSession: Session = { ...session, backendId: 'traex' };
  const contentChanges = [
    { label: 'command', before: 'git status --short', after: 'git diff --stat' },
    { label: 'reason', before: 'Check the working tree before making changes.', after: 'Inspect changes before continuing.' },
    { label: 'option', before: 'Yes, proceed (y)', after: 'Yes, proceed once (y)' },
  ];

  it.each([
    { label: 'proceed once', target: 0, moves: [] },
    { label: 'auto mode', target: 1, moves: [{ keys: ['Down'], screen: commandPermission(1) }] },
    { label: 'full access mode', target: 2, moves: [
      { keys: ['Down'], screen: commandPermission(1) },
      { keys: ['Down'], screen: commandPermission(2) },
    ] },
    { label: 'decline', target: 3, moves: [
      { keys: ['Down'], screen: commandPermission(1) },
      { keys: ['Down'], screen: commandPermission(2) },
      { keys: ['Down'], screen: commandPermission(3) },
    ] },
  ])('selects $label using only verified movement and one Enter', async ({ target, moves }) => {
    const h = harness(commandPermission(), [...moves, { keys: ['Enter'], screen: 'Continuing…' }]);
    const current = (await h.interactions.current(traeSession))!;
    expect(current).toMatchObject({ kind: 'permission', title: 'Would you like to run the following command?' });
    expect(current.actions.map(action => action.id)).toEqual([
      'option:option-0', 'option:option-1', 'option:option-2', 'option:option-3',
    ]);
    const request = response(current, 'command-choice', { action: `option:option-${target}` });

    const completed = await settle(h.interactions.respond(traeSession, request));

    expect(completed.status).toBe('completed');
    expect(h.calls).toEqual([...moves.map(({ keys }) => ({ keys })), { keys: ['Enter'] }]);
    expect(h.remaining).toEqual([]);
    expect(await h.interactions.respond(traeSession, request)).toEqual(completed);
    expect(h.calls).toHaveLength(moves.length + 1);
    expect(await h.interactions.current(traeSession)).toBeNull();
  });

  it('moves backward from decline to proceed once without granting auto or full access', async () => {
    const h = harness(commandPermission(3), [
      { keys: ['Up'], screen: commandPermission(2) },
      { keys: ['Up'], screen: commandPermission(1) },
      { keys: ['Up'], screen: commandPermission(0) },
      { keys: ['Enter'], screen: 'Continuing…' },
    ]);
    const current = (await h.interactions.current(traeSession))!;
    const result = await settle(h.interactions.respond(traeSession, response(current, 'backward-choice', { action: 'option:option-0' })));
    expect(result.status).toBe('completed');
    expect(h.remaining).toEqual([]);
  });

  it('keeps the preceding column-zero wrapped choice when moving to a later choice', async () => {
    const h = harness(commandPermission(0, true), [
      { keys: ['Down'], screen: commandPermission(1, true) },
      { keys: ['Down'], screen: commandPermission(2, true) },
      { keys: ['Enter'], screen: 'Continuing…' },
    ]);
    const current = (await h.interactions.current(traeSession))!;
    expect(current.options).toHaveLength(4);
    expect(current.options[0]?.label).toBe('1. Yes, proceed (y)');
    const result = await settle(h.interactions.respond(traeSession, response(current, 'wrapped-choice', { action: 'option:option-2' })));
    expect(result.status).toBe('completed');
    expect(h.remaining).toEqual([]);
  });

  it.each(contentChanges)('rejects a changed $label before sending any keys', async ({ before, after }) => {
    const h = harness(commandPermission(), []);
    const current = (await h.interactions.current(traeSession))!;
    h.repaint(commandPermission().replace(before, after));
    await expect(h.interactions.respond(traeSession, response(current, 'stale-command', { action: 'option:option-0' })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.calls).toEqual([]);
  });

  it.each(contentChanges)('stops without Enter if the $label changes while moving', async ({ before, after }) => {
    const h = harness(commandPermission(), [
      { keys: ['Down'], screen: commandPermission(1).replace(before, after) },
    ]);
    const current = (await h.interactions.current(traeSession))!;
    const request = response(current, 'changed-command', { action: 'option:option-3' });
    const result = await settle(h.interactions.respond(traeSession, request));
    expect(result.status).toBe('uncertain');
    expect(h.calls).toEqual([{ keys: ['Down'] }]);
    expect(h.remaining).toEqual([]);
    expect(await h.interactions.respond(traeSession, request)).toEqual(result);
    expect(h.calls).toHaveLength(1);
  });

  it('reports advanced when confirming reveals a different command authorization', async () => {
    const next = commandPermission().replace('git status --short', 'git diff --stat');
    const h = harness(commandPermission(), [{ keys: ['Enter'], screen: next }]);
    const current = (await h.interactions.current(traeSession))!;
    const result = await settle(h.interactions.respond(traeSession, response(current, 'next-command', { action: 'option:option-0' })));
    expect(result.status).toBe('advanced');
    expect(result.interaction?.kind).toBe('permission');
    expect(result.interaction?.id).not.toBe(current.id);
    expect(result.interaction?.message).toContain('git diff --stat');
    expect(h.calls).toEqual([{ keys: ['Enter'] }]);
    expect(h.remaining).toEqual([]);
  });

  it('reports uncertain without resubmitting when Enter leaves the authorization unchanged', async () => {
    const h = harness(commandPermission(), [{ keys: ['Enter'], screen: commandPermission() }]);
    const current = (await h.interactions.current(traeSession))!;
    const request = response(current, 'unconfirmed-command', { action: 'option:option-0' });
    const result = await settle(h.interactions.respond(traeSession, request));
    expect(result.status).toBe('uncertain');
    expect(result.interaction?.id).toBe(current.id);
    expect(await h.interactions.respond(traeSession, request)).toEqual(result);
    expect(h.calls).toEqual([{ keys: ['Enter'] }]);
    expect(h.remaining).toEqual([]);
  });
});

describe('NativeInteractions Cursor question execution', () => {
  it.each([
    { label: 'CJK and English', other: '只跟 feed 场景相关，如果不只是服务于 feed，那就改名', wrapped: ['只跟 feed 场景相关，如果不只是服务于', 'feed，那就改名'] },
    { label: 'a URL after CJK punctuation', other: '请先确认 arch lab 的目标是什么？ https://example.invalid/docx/ExampleLink123', wrapped: ['请先确认 arch lab 的目标是什么？', 'https://example.invalid/docx/ExampleLink123'] },
  ])('commits wrapped Other text ($label), advances to question two, and submits an ordinary answer', async ({ other, wrapped }) => {
    const h = harness(question(1), [
      { keys: ['Down'], screen: question(1, { focus: 1 }) },
      { keys: ['Down'], screen: question(1, { focus: 2 }) },
      { paste: other, submit: false, screen: question(1, { focus: 2, other: wrapped }) },
      { keys: ['Enter'], screen: question(2) },
      { keys: ['Space'], screen: question(2, { selected: 0 }) },
      { keys: ['Enter'], screen: 'Working on the implementation…' },
    ]);
    const first = (await h.interactions.current(session))!;
    const request = response(first, 'other-answer', { otherText: other });

    const advanced = await settle(h.interactions.respond(session, request));

    expect(advanced.status).toBe('advanced');
    expect(advanced.interaction).toMatchObject({ questionIndex: 2, questionCount: 2 });
    expect(advanced.interaction!.id).not.toBe(first.id);
    expect(h.calls).toHaveLength(4);
    expect(await h.interactions.respond(session, request)).toEqual(advanced);
    expect(h.calls).toHaveLength(4);

    const completed = await settle(h.interactions.respond(session, response(advanced.interaction!, 'last-answer', { selectedIds: ['option-0'] })));
    expect(completed.status).toBe('completed');
    expect(h.remaining).toEqual([]);
    expect(await h.interactions.current(session)).toBeNull();
    expect(h.interactions.isResponding('terminal-1')).toBe(false);
  });

  it('clears an existing Other value with separate End and Ctrl+U keys before pasting', async () => {
    const other = '新的自定义回答';
    const h = harness(question(1, { focus: 2, other: ['旧草稿'] }), [
      { keys: ['End'], screen: question(1, { focus: 2, other: ['旧草稿'] }) },
      { keys: ['C-u'], screen: question(1, { focus: 2 }) },
      { paste: other, submit: false, screen: question(1, { focus: 2, other: [other] }) },
      { keys: ['Enter'], screen: question(2) },
    ]);
    const first = (await h.interactions.current(session))!;
    const advanced = await settle(h.interactions.respond(session, response(first, 'replace-other', { otherText: other })));
    expect(advanced.status).toBe('advanced');
    expect(h.calls).toEqual([
      { keys: ['End'] },
      { keys: ['C-u'] },
      { paste: other, submit: false },
      { keys: ['Enter'] },
    ]);
    expect(h.remaining).toEqual([]);
  });

  it('answers two ordinary questions consecutively', async () => {
    const h = harness(question(1), [
      { keys: ['Down'], screen: question(1, { focus: 1 }) },
      { keys: ['Space'], screen: question(1, { focus: 1, selected: 1 }) },
      { keys: ['Enter'], screen: question(2) },
      { keys: ['Space'], screen: question(2, { selected: 0 }) },
      { keys: ['Enter'], screen: 'Working on the implementation…' },
    ]);
    const first = (await h.interactions.current(session))!;
    const next = await settle(h.interactions.respond(session, response(first, 'first-answer', { selectedIds: ['option-1'] })));
    expect(next.status).toBe('advanced');
    expect(next.interaction?.questionIndex).toBe(2);
    const completed = await settle(h.interactions.respond(session, response(next.interaction!, 'second-answer', { selectedIds: ['option-0'] })));
    expect(completed.status).toBe('completed');
    expect(h.remaining).toEqual([]);
  });

  it('navigates back from the Other editor, preserves the previous answer, and skips the group', async () => {
    const h = harness(question(2, { focus: 2 }), [
      { keys: ['BTab'], screen: question(1, { selected: 1 }) },
      { keys: ['Right'], screen: question(2, { focus: 2 }) },
      { keys: ['Escape'], screen: 'Questions skipped. Continuing…' },
    ]);
    const second = (await h.interactions.current(session))!;
    const previous = await settle(h.interactions.respond(session, response(second, 'previous', { action: 'previous' })));
    expect(previous.status).toBe('advanced');
    expect(previous.interaction).toMatchObject({ questionIndex: 1, options: [{ selected: false }, { selected: true }] });
    const next = await settle(h.interactions.respond(session, response(previous.interaction!, 'next', { action: 'next' })));
    expect(next.status).toBe('advanced');
    const skipped = await settle(h.interactions.respond(session, response(next.interaction!, 'skip', { action: 'skip' })));
    expect(skipped.status).toBe('completed');
    expect(h.remaining).toEqual([]);
  });

  it.each([
    ['truncated text', ['只跟 feed 场景相关，如果不只是服务于', 'feed，那就改']],
    ['missing character', ['只跟 feed 场景相关，如果不只是服务于', 'fed，那就改名']],
    ['changed whitespace inside a line', ['只跟feed 场景相关，如果不只是服务于', 'feed，那就改名']],
  ])('never submits an unverified Other answer (%s), including a repeated request', async (_name, visible) => {
    const other = '只跟 feed 场景相关，如果不只是服务于 feed，那就改名';
    const h = harness(question(1, { focus: 2 }), [
      { paste: other, submit: false, screen: question(1, { focus: 2, other: visible }) },
    ]);
    const current = (await h.interactions.current(session))!;
    const request = response(current, 'unverified-answer', { otherText: other });
    const uncertain = await settle(h.interactions.respond(session, request));
    expect(uncertain.status).toBe('uncertain');
    expect(h.calls).toEqual([{ paste: other, submit: false }]);
    expect(await h.interactions.respond(session, request)).toEqual(uncertain);
    expect(h.calls).toHaveLength(1);
    expect(h.remaining).toEqual([]);
    expect(h.interactions.isResponding('terminal-1')).toBe(false);
  });

  it('stops immediately if the CLI changes question during input', async () => {
    const h = harness(question(1, { focus: 2, other: ['旧内容'] }), [
      { keys: ['End'], screen: question(2) },
    ]);
    const first = (await h.interactions.current(session))!;
    const request = response(first, 'question-changed', { otherText: '只跟 feed 场景相关' });
    const uncertain = await settle(h.interactions.respond(session, request));
    expect(uncertain.status).toBe('uncertain');
    expect(h.calls).toEqual([{ keys: ['End'] }]);
    expect(await h.interactions.respond(session, request)).toEqual(uncertain);
    expect(h.calls).toHaveLength(1);
    expect(h.remaining).toEqual([]);
    expect((await h.interactions.current(session))?.questionIndex).toBe(2);
  });

  it('rejects a stale question before sending any keys', async () => {
    const h = harness(question(1), []);
    const first = (await h.interactions.current(session))!;
    h.repaint(question(2));
    await expect(h.interactions.respond(session, response(first, 'stale-answer', { selectedIds: ['option-0'] })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(h.calls).toEqual([]);
    expect(h.interactions.isResponding('terminal-1')).toBe(false);
  });

  it('prefers atomic surfaceFrame and fails closed when tmux copy mode owns the pane', async () => {
    const raw = question(1);
    const keys = vi.fn(async () => undefined);
    let paneInMode = false;
    const frameOf = () => surfaceFrameFromString(raw, {
      styleAvailable: false, terminalId: 'terminal-1', epoch: 1, paneInMode,
    });
    const control: TerminalInteractionControl = {
      screen: vi.fn(async () => raw),
      surfaceFrame: vi.fn(async () => frameOf()),
      keys,
      paste: vi.fn(async () => undefined),
    };
    const terminal = {
      get: async () => ({ id: 'terminal-1', epoch: 1, state: 'running' }),
      screen: vi.fn(async () => raw),
      surfaceFrame: vi.fn(async () => frameOf()),
      withInteraction: async <T>(_id: string, task: (c: TerminalInteractionControl) => Promise<T>) => task(control),
    } as unknown as TerminalService;
    const interactions = new NativeInteractions(terminal);
    const shown = await interactions.current(session);
    expect(shown).not.toBeNull();
    expect(terminal.surfaceFrame).toHaveBeenCalled();
    expect(terminal.screen).not.toHaveBeenCalled();

    paneInMode = true;
    await expect(interactions.respond(session, response(shown!, 'copy-mode-blocked', { selectedIds: ['option-0'] })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(keys).not.toHaveBeenCalled();
  });

  it('fails closed on frame.passwordInput in current(), observeFrame(), and respond()', async () => {
    const raw = question(1);
    const writeKeys = vi.fn(async () => ({ outputRevision: 2, surfaceEpoch: 10 }));
    let passwordInput = true;
    const frameOf = (): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(raw, { styleAvailable: false, terminalId: 'terminal-1', epoch: 1 }),
      passwordInput,
      surfaceEpoch: 10,
    });
    const control: TerminalInteractionControl = {
      screen: vi.fn(async () => raw),
      surfaceFrame: vi.fn(async () => frameOf()),
      keys: vi.fn(async () => undefined),
      paste: vi.fn(async () => undefined),
      writeKeys,
    };
    const terminal = {
      get: async () => ({ id: 'terminal-1', epoch: 1, state: 'running' }),
      screen: vi.fn(async () => raw),
      surfaceFrame: vi.fn(async () => frameOf()),
      withInteraction: async <T>(_id: string, task: (c: TerminalInteractionControl) => Promise<T>) => task(control),
    } as unknown as TerminalService;
    const interactions = new NativeInteractions(terminal);

    expect(interactions.observeFrame(frameOf(), { id: 'terminal-1', epoch: 1 })).toBeUndefined();
    expect(await interactions.current(session)).toBeNull();

    // Allow initial observation, then flip passwordInput before respond(): must reject stale with zero writes.
    passwordInput = false;
    const shown = await interactions.current(session);
    expect(shown).not.toBeNull();

    passwordInput = true;
    await expect(interactions.respond(session, response(shown!, 'pwd-blocked', { selectedIds: ['option-0'] })))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_STALE' });
    expect(writeKeys).not.toHaveBeenCalled();
  });

  it('recovers tall scrolled approvals directly from frame.overscanAboveRows without legacy scrollback reads', async () => {
    const rule = '  ────────────────────────────────────────────────';
    const full = [
      rule,
      '  Approval 1 of 6',
      '',
      '  .../src/example.ts +33 -9',
      rule,
      '  + first line',
      '  + last line',
      '  … truncated (7 more lines)',
      '',
      '  Write to this file?',
      '  in /tmp/workspace/src/example.ts',
      '   → Proceed (y)',
      '     Reject & propose changes (esc or n or p)',
      '     Add Write(/tmp/.../example.ts) to allowlist? (tab)',
      '     Run Everything (shift+tab)',
      '',
      '  ←/→ to switch approval',
    ].join('\n');
    const lines = full.split('\n');
    const visibleLines = lines.slice(-12);
    const aboveLines = lines.slice(0, -12);
    const visibleText = visibleLines.join('\n');

    const buildFrame = (overscanAbove?: number): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(visibleText, { styleAvailable: true, terminalId: 'terminal-1', epoch: 1 }),
      surfaceEpoch: 7,
      ...(overscanAbove
        ? { overscanAbove, overscanAboveRows: aboveLines.map(text => ({ text })) }
        : {}),
    });

    const screenFallback = vi.fn(async () => full);
    const surfaceFrame = vi.fn(async (_id: string, opts?: { fresh?: boolean; overscanAbove?: number }) => buildFrame(opts?.overscanAbove));
    const terminal = {
      get: async () => ({ id: 'terminal-1', epoch: 1, state: 'running' }),
      screen: screenFallback,
      surfaceFrame,
      withInteraction: async <T>(_id: string, task: (c: TerminalInteractionControl) => Promise<T>) => task({
        screen: screenFallback,
        surfaceFrame: async opts => buildFrame(opts?.overscanAbove),
        keys: async () => undefined,
        paste: async () => undefined,
      }),
    } as unknown as TerminalService;

    const interactions = new NativeInteractions(terminal, {
      approvalDialogScrolls: true,
      approvalSurface: cursorApprovalSurface,
      settledScreen: text => text === '→ Add a follow-up',
    });

    const viaObserve = interactions.observeFrame(buildFrame(CURSOR_APPROVAL_SCROLLBACK_ROWS), { id: 'terminal-1', epoch: 1 });
    expect(viaObserve?.interaction.title).toBe('Write to this file?');
    expect(viaObserve?.interaction.message).toContain('+ first line');

    const viaCurrent = await interactions.current(session);
    expect(viaCurrent?.title).toBe('Write to this file?');
    expect(viaCurrent?.options).toHaveLength(4);
    expect(surfaceFrame).toHaveBeenCalledWith('terminal-1', { fresh: true, overscanAbove: CURSOR_APPROVAL_SCROLLBACK_ROWS });
    expect(screenFallback).not.toHaveBeenCalled();
  });

  it('passes expectSurfaceEpoch & bracketedPaste guards to writeKeys/writePaste and anchors redraws to write receipts', async () => {
    const other = 'guarded answer';
    let screen = question(1, { focus: 2 });
    let surfaceEpoch = 30;
    let outputRevision = 100;
    let staleReadsRemaining = 0;

    const makeFrame = (): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(screen, { styleAvailable: false, terminalId: 'terminal-1', epoch: 1 }),
      surfaceEpoch,
      outputRevision,
      modes: { bracketedPaste: true, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
    });

    const writePaste = vi.fn(async (text: string, submit: boolean, opts?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number }) => {
      expect(text).toBe(other);
      expect(submit).toBe(false);
      expect(opts).toEqual({ requireBracketedPaste: true, expectSurfaceEpoch: 30 });
      // Keep stale outputRevision for 2 reads to prove isAfterWriteReceipt waits for post-write output.
      staleReadsRemaining = 2;
      screen = question(1, { focus: 2, other: [other] });
      return { bytesWritten: text.length, outputRevision: 100, surfaceEpoch: 30 };
    });

    const writeKeys = vi.fn(async (keys: string[], opts?: { expectSurfaceEpoch?: number }) => {
      expect(keys).toEqual(['Enter']);
      expect(opts).toEqual({ expectSurfaceEpoch: 31 });
      staleReadsRemaining = 1;
      screen = question(2);
      return { bytesWritten: 1, outputRevision: 101, surfaceEpoch: 31 };
    });

    let postPasteSkipped = 0;
    let postEnterSkipped = 0;

    const control: TerminalInteractionControl = {
      screen: async () => screen,
      surfaceFrame: vi.fn(async () => {
        if (staleReadsRemaining > 0) {
          staleReadsRemaining -= 1;
          if (writeKeys.mock.calls.length > 0) postEnterSkipped += 1;
          else if (writePaste.mock.calls.length > 0) postPasteSkipped += 1;
          // Return pre-write outputRevision even though screen already updated in fixture:
          // NativeInteractions must wait until outputRevision advances past the receipt.
          return makeFrame();
        }
        if (writeKeys.mock.calls.length > 0 && outputRevision === 101) {
          outputRevision = 102;
          surfaceEpoch = 32;
        } else if (writePaste.mock.calls.length > 0 && outputRevision === 100) {
          outputRevision = 101;
          surfaceEpoch = 31;
        }
        return makeFrame();
      }),
      keys: vi.fn(async () => { throw new Error('should prefer writeKeys'); }),
      paste: vi.fn(async () => { throw new Error('should prefer writePaste'); }),
      writeKeys,
      writePaste,
    };

    const terminal = {
      get: async () => ({ id: 'terminal-1', epoch: 1, state: 'running' }),
      screen: async () => screen,
      surfaceFrame: async () => makeFrame(),
      withInteraction: async <T>(_id: string, task: (c: TerminalInteractionControl) => Promise<T>) => task(control),
    } as unknown as TerminalService;

    const interactions = new NativeInteractions(terminal);
    const current = (await interactions.current(session))!;
    const result = await settle(interactions.respond(session, response(current, 'receipt-anchored', { otherText: other })));
    expect(result.status).toBe('advanced');
    expect(result.interaction?.questionIndex).toBe(2);
    expect(writePaste).toHaveBeenCalledOnce();
    expect(writeKeys).toHaveBeenCalledOnce();
    expect(postPasteSkipped).toBe(2);
    expect(postEnterSkipped).toBe(1);
  });

  it('keeps feedback-prompt auto-dismiss scoped to scrolling approvals unless dismissFeedbackPrompt is provided', async () => {
    const feedback = '  → Tell the agent what to do instead';
    const h = harness(commandPermission(), [{ keys: ['Enter'], screen: feedback }]);
    const current = (await h.interactions.current(session))!;
    // Default non-scrolling backend must NOT auto-press Enter on Cursor's feedback prompt regex.
    const completed = await settle(h.interactions.respond(session, response(current, 'no-vendor-leak', { action: 'option:option-0' })));
    expect(completed.status).toBe('completed');
    expect(h.calls).toEqual([{ keys: ['Enter'] }]);
  });
});
