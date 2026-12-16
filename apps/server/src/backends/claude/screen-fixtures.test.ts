import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripTerminalSequences, SurfaceTracker } from '@riffet/plugin-api/kit';
import {
  CLAUDE_SURFACE_PROFILE, claudeStringFrame,
  claudeAgentRows, claudeBackgroundControls, claudeBackgroundScreen, claudeComposerText, claudeComposerVisible, claudeFooterFocused,
  claudeVimMode, claudeSurface, claudeTasksEntryShown, claudeViewsSubagent,
} from '../../adapters/cli/claude-code.js';
import { parseDialog } from '../../agent-host/interaction-screen.js';
import { localRedactions } from '../../../../../scripts/terminal-fixture-guards.js';
import { screenMarkdown } from './live/markdown.js';
import { readScreenTurn } from './live/screen.js';
import { inspectClaudeScreen } from './launch.js';
import { claudeScreenInteraction, claudeTerminalBlocker, parseClaudeScreenQuestion } from './screen-dialog.js';

/**
 * Real Claude Code screens, one directory per version (`pnpm record claude screen <version> <scenario>`). Every reader the
 * backend acts on is checked against every version captured, and a capture this table does not know fails, so a
 * new screen is never silently skipped.
 */
const root = fileURLToPath(new URL('./fixtures/screens/', import.meta.url));
const versions = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
const terminal = { id: 'term-1', epoch: 1 };

/** `live-*`: the pane's tail, scrollback included, while an answer streams (`live/screen.ts`); captured at 100 columns. */
const live = (screen: string) => {
  const turn = readScreenTurn(screen);
  expect(turn).toBeDefined();
  const last = turn!.blocks.at(-1);
  return { ...turn!, kinds: turn!.blocks.map(block => block.kind), draft: last?.kind === 'text' ? screenMarkdown(last.lines, 98) : undefined };
};

/** A screen with the input box up and nothing else asking for the keyboard. */
const atComposer = (screen: string) => {
  expect(claudeComposerVisible(screen)).toBe(true);
  expect(claudeBackgroundScreen(screen)).toBeUndefined();
  expect(claudeScreenInteraction(screen, terminal)).toBeUndefined();
  expect(parseDialog(screen, terminal)).toBeUndefined();
};

function additionalDirectoryTrust(screen: string, focus: number) {
  const dialog = parseDialog(screen, terminal);
  expect(dialog).toMatchObject({
    focus,
    interaction: {
      kind: 'confirmation', title: 'Adding a new directory:',
      actions: [
        { id: 'option:option-0', label: 'No, exit' },
        { id: 'option:option-1', label: 'Yes, add it' },
      ],
    },
  });
  expect(dialog?.interaction.message).toContain('/workspace/');
  expect(dialog?.interaction.message).not.toMatch(/No, exit|Yes, add it|Enter to confirm/);
  expect(claudeScreenInteraction(screen, terminal)).toBeUndefined();
  expect(inspectClaudeScreen(screen, terminal, () => true)).toMatchObject({ kind: 'shared', keyboard: 'dialog' });
  return dialog;
}

const expectations: Record<string, (screen: string, version: string) => void> = {
  'initial-theme': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      kind: 'terminal', keyboard: 'terminal_blocker', foreground: 'unknown', background: 'unknown', requiredAction: { reason: 'setup', target: 'terminal' },
    });
    expect(inspectClaudeScreen(`${screen.trimEnd()}\n❯`, terminal, () => false)).toMatchObject({ kind: 'composer', keyboard: 'main_composer' });
  },
  'initial-login': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      kind: 'terminal', keyboard: 'terminal_blocker', foreground: 'unknown', background: 'unknown', requiredAction: { reason: 'login', target: 'terminal' },
    });
  },
  'composer-idle': (screen, version) => {
    atComposer(screen);
    const frame = claudeStringFrame(screen);
    const { footer } = new SurfaceTracker(CLAUDE_SURFACE_PROFILE).observe(frame).zones;
    expect(footer && claudeVimMode(frame.grid, footer)).toBe(false);
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', background: 'none',
    });
    expect(claudeComposerText(screen)).toBe('');
    expect(claudeFooterFocused(screen)).toBe(false);
    expect(claudeViewsSubagent(screen)).toBe(false);
    if (version === '2.1.302') {
      const composerTop = screen.lastIndexOf('\n───', screen.lastIndexOf('\n❯'));
      const composerAndFooter = screen.slice(composerTop).trimStart();
      const banner = screen.split('\n\n').find(block => block.includes('Claude Code v2.1.302'))!;
      const warning = screen.split('\n\n').find(block => block.includes("isn't recognized · context assumed"))!;
      const idleTails = { empty: '', rule: composerAndFooter.split('\n')[0], banner, warning };
      for (const [label, tail] of Object.entries(idleTails)) {
        expect(claudeSurface(`${tail}\n\n${composerAndFooter}`), label)
          .toMatchObject({ keyboard: 'main_composer', foreground: 'ready', background: 'none' });
      }
    }
  },
  'composer-exit-hint': screen => {
    const frame = claudeStringFrame(screen);
    const reading = new SurfaceTracker(CLAUDE_SURFACE_PROFILE).observe(frame);
    expect(reading).toMatchObject({ keyboard: 'main_composer', draft: 'foreignDraft' });
    expect(reading.zones.footer && claudeVimMode(frame.grid, reading.zones.footer)).toBe(false);
  },
  'composer-vim-input': screen => {
    const frame = claudeStringFrame(screen);
    const reading = new SurfaceTracker(CLAUDE_SURFACE_PROFILE).observe(frame);
    expect(reading).toMatchObject({ keyboard: 'main_composer', draft: 'foreignDraft' });
    expect(reading.zones.footer && claudeVimMode(frame.grid, reading.zones.footer)).toBe(true);
  },
  'composer-recovery-429': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', background: 'present', draft: false, draftKind: 'placeholder',
      terminalId: terminal.id, epoch: terminal.epoch,
    });
    expect(inspectClaudeScreen(stripTerminalSequences(screen), terminal, () => false))
      .toMatchObject({ foreground: 'ready', draft: false, draftKind: 'placeholder' });
    // Change the captured 2.1.332 wording while keeping Ink's inverse cursor and dim hint.
    const novelHint = screen.replace(/\x1b\[7mR\x1b\[0;2mesend your message to try again/, '\x1b[7mN\x1b[0;2mew wording in CLI 2.2');
    expect(novelHint).not.toBe(screen);
    expect(inspectClaudeScreen(novelHint, terminal, () => false)).toMatchObject({ foreground: 'ready', draftKind: 'placeholder' });
    expect(inspectClaudeScreen(stripTerminalSequences(novelHint), terminal, () => false)).toMatchObject({ draftKind: 'foreignDraft' });
    const draft = screen.replace(/^([^\n]*❯)[^\n]*try again[^\n]*$/m, '$1 Resend your message to try again');
    expect(draft).not.toBe(screen);
    expect(inspectClaudeScreen(draft, terminal, () => false)).toMatchObject({ draft: true, draftKind: 'foreignDraft' });
  },
  'composer-recovery-503-wrapped': screen => {
    atComposer(screen);
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', background: 'none', draft: false,
    });
  },
  'composer-static-answer': screen => {
    atComposer(screen);
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', background: 'present' });
    // A one-line answer without its timing summary needs an independent, stable observation.
    const answer = screen.replace(/^✻ .*$/m, '');
    const tracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
    const initial = claudeStringFrame(answer, { frameId: 1, capturedAt: 0 });
    expect(tracker.observe(initial)).toMatchObject({ keyboard: 'main_composer', foreground: 'unknown', reason: 'ambiguous_status', background: 'present' });
    expect(tracker.observe({ ...initial, frameId: 2, capturedAt: 2_000 })).toMatchObject({ foreground: 'ready' });
  },
  'composer-paste': screen => {
    atComposer(screen);
    expect(claudeSurface(screen)).toMatchObject({ keyboard: 'main_composer', draft: true });
    expect(claudeSurface(screen).foreground).not.toBe('busy');
  },
  'agent-list': (screen, version) => {
    atComposer(screen);
    // 2.1.302 capture was taken mid-Stop-hooks (`· Processing…`); 2.1.322 capture is idle waiting on a background agent.
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      keyboard: 'main_composer', foreground: version === '2.1.302' ? 'busy' : 'ready', background: 'present',
    });
    const [main, ...agents] = claudeAgentRows(screen);
    expect(main).toMatchObject({ name: 'main', focused: true });
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every(row => !row.focused)).toBe(true);
    expect(claudeViewsSubagent(screen)).toBe(false);
    expect(claudeFooterFocused(screen)).toBe(false);
  },
  // The input box with background shells running: the footer's entry into the "Background" list.
  'composer-tasks': screen => {
    atComposer(screen);
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', background: 'present',
    });
    expect(claudeTasksEntryShown(screen)).toBe(true);
    expect(claudeFooterFocused(screen)).toBe(false);
  },
  // `/autocompact` opened while a shell runs: the panel is stacked over a box that stays drawn but has lost the keyboard.
  'composer-panel': screen => {
    expect(claudeComposerVisible(screen)).toBe(true);
    expect(parseDialog(screen, terminal)).toBeUndefined();
    const card = claudeScreenInteraction(screen, terminal);
    expect(card).toMatchObject({ kind: 'confirmation', transport: 'terminal' });
    expect(card?.actions.map(action => action.label)).toEqual(['应用', '取消']);
    expect(card?.message).toMatch(/^Auto-compact window\n/);
    expect(card?.message).toMatch(/Select auto-compact window: auto$/);
    expect(inspectClaudeScreen(screen, terminal, () => true)).toMatchObject({ keyboard: 'dialog', foreground: 'unknown', background: 'unknown' });
  },
  'agent-view': screen => {
    atComposer(screen);
    expect(claudeSurface(screen).foreground).not.toBe('busy');
    expect(inspectClaudeScreen(screen, terminal, () => false)).toMatchObject({ keyboard: 'footer', foreground: 'unknown', background: 'present' });
    expect(claudeViewsSubagent(screen)).toBe(true);
    expect(inspectClaudeScreen(screen.replace(/^.*↑\/↓ to select.*$/m, ''), terminal, () => false))
      .toMatchObject({ keyboard: 'subagent_composer', foreground: 'unknown', background: 'present' });
    expect(claudeAgentRows(screen).find(row => row.name === 'main')?.focused).toBe(false);
  },
  'permission-dialog': screen => {
    expect(claudeComposerVisible(screen)).toBe(false);
    // The dialog the CLI draws beside a held hook; seen again after the hook answers, it is the CLI asking again.
    expect(parseDialog(screen, terminal)?.interaction).toMatchObject({ kind: 'permission', title: 'Do you want to proceed?' });
    expect(parseDialog(screen, terminal)?.rows.every(row => !/\n/.test(row.label))).toBe(true);
    // Plain Yes and No are the quick answers; the rows that grant more are not. The dashed rules framing the command are not content.
    const interaction = parseDialog(screen, terminal)!.interaction;
    expect(interaction.actions.map(action => action.tone)).toEqual(['primary', undefined, undefined, 'danger']);
    expect(interaction.message).not.toContain('╌');
    expect(interaction.message).toContain('touch approved.txt');
  },
  'permission-create': screen => {
    const last = parseDialog(screen, terminal);
    const first = parseDialog(screen.replace('❯ 3.', '  3.').replace('  1.', '❯ 1.'), terminal);
    expect(last?.focus).toBe(2);
    expect(first?.focus).toBe(0);
    expect(last?.interaction.id).toBe(first?.interaction.id);
  },
  'permission-read-outside': screen => {
    const dialog = parseDialog(screen, terminal);
    expect(dialog?.interaction.kind).toBe('permission');
    expect(dialog?.interaction.message).toContain('permissions.blockReadsOutsideWorkingDirectories');
    // A refusal can change the policy for every project or apply just once. Neither is a quick No.
    const choices = screen.split('\n').map(line => line.trim().replace(/^❯ /, '')).filter(line => /^\d+\. /.test(line));
    expect(choices).toHaveLength(4);
    expect(dialog?.interaction.actions.map(action => action.shortLabel ?? action.label)).toEqual(choices);
    expect(dialog?.interaction.actions.every(action => !action.tone)).toBe(true);
  },
  question: screen => {
    expect(claudeComposerVisible(screen)).toBe(false);
    expect(parseClaudeScreenQuestion(screen)?.options.length).toBeGreaterThanOrEqual(2);
    expect(claudeScreenInteraction(screen, terminal)).toMatchObject({ kind: 'question', transport: 'terminal' });
  },
  'question-multi': screen => {
    expect(claudeTerminalBlocker(screen)).toBe('question');
    expect(parseDialog(screen, terminal)).toBeUndefined();
    expect(claudeScreenInteraction(screen, terminal)).toBeUndefined();
    // The same recording's Submit tab has no key hint. It remains a native question until closed.
    const review = `${screen.slice(0, screen.indexOf('Which colors should we include?'))}Review your answers\n\n⚠ Some questions are unanswered\n\n❯ 1. Submit answers\n  2. Cancel`;
    expect(claudeTerminalBlocker(review)).toBe('question');
    expect(claudeScreenInteraction(review, terminal)).toBeUndefined();
  },
  'question-preview': screen => {
    expect(claudeTerminalBlocker(screen)).toBe('question');
    expect(parseDialog(screen, terminal)).toBeUndefined();
    expect(claudeScreenInteraction(screen, terminal)).toBeUndefined();
    const composer = `${'─'.repeat(100)}\n❯ pending draft\n${'─'.repeat(100)}`;
    expect(claudeTerminalBlocker(`${screen}\n● Still working`)).toBeUndefined();
    expect(claudeTerminalBlocker(`${screen}\n${composer}`)).toBeUndefined();
  },
  'additional-directory-trust': screen => {
    const original = additionalDirectoryTrust(screen, 0);
    for (const changed of [`❯ Earlier request\n⏺ Earlier response\n${screen}`, screen.replace('❯ No, exit', '> No, exit')]) {
      expect(parseDialog(changed, terminal)?.interaction.id).toBe(original?.interaction.id);
    }
    for (const incomplete of [
      screen.replace(/^ +Yes, add it\n/m, ''),
      screen.replace('❯ No, exit', '  No, exit'),
      screen.replace(/^ +\/workspace\/.*$/m, ''),
    ]) {
      expect(parseDialog(incomplete, terminal)).toBeUndefined();
      expect(claudeScreenInteraction(incomplete, terminal)).toBeUndefined();
      expect(inspectClaudeScreen(incomplete, terminal, () => true)).toMatchObject({
        kind: 'terminal', keyboard: 'terminal_blocker', requiredAction: { reason: 'terminal', target: 'terminal' },
      });
    }
  },
  'additional-directory-trust-allow-focused': screen => { additionalDirectoryTrust(screen, 1); },
  'additional-directory-command': screen => {
    const current = parseDialog(screen, terminal);
    expect(current?.interaction.actions.map(action => action.label)).toEqual(['No, leave it out', 'Yes, add it']);
    const moved = screen.replace('❯ No, leave it out', '  No, leave it out').replace('  Yes, add it', '❯ Yes, add it');
    expect(parseDialog(moved, terminal)).toMatchObject({
      focus: 1,
      interaction: { id: current?.interaction.id, revision: current?.interaction.revision },
    });
    const beforeFocus = screen.replace('❯ No, leave it out', '  No, leave it out');
    const wrapped = screen.replace('Enter to confirm · Esc to cancel', 'Esc to cancel · To add it, press ↓ to Yes,\n then Enter');
    for (const redraw of [beforeFocus, wrapped]) {
      expect(redraw).not.toBe(screen);
      expect(parseDialog(redraw, terminal)).toBeUndefined();
      expect(claudeScreenInteraction(redraw, terminal)).toBeUndefined();
      expect(inspectClaudeScreen(redraw, terminal, () => true)).toMatchObject({
        kind: 'terminal', keyboard: 'terminal_blocker', requiredAction: { reason: 'terminal', target: 'terminal' },
      });
    }
  },
  'auto-mode-setup-existing': screen => {
    const original = parseDialog(screen, terminal);
    expect(original?.interaction).toMatchObject({
      kind: 'confirmation',
      title: 'You already have auto-mode entries — add to them, or start fresh?',
      actions: [
        { id: 'option:option-0', label: '1. Add to them (keeps your existing entries)' },
        { id: 'option:option-1', label: '2. Start fresh (replaces the environment section)' },
        { id: 'option:option-2', label: '3. Cancel' },
      ],
    });
    const ascii = `> /auto-mode-setup\n${screen.slice(screen.indexOf('▔')).replace(/▔/g, '─').replace('❯ 1.', '> 1.')}`;
    const moved = ascii.replace('> 1.', '  1.').replace('  2.', '> 2.');
    expect(parseDialog(moved, terminal)).toMatchObject({ focus: 1, interaction: { id: original?.interaction.id, revision: original?.interaction.revision } });
    expect(parseDialog(ascii.replace('    3. Cancel\n', ''), terminal)).toBeUndefined();
    expect(parseDialog(`${ascii}\n${'─'.repeat(100)}\n❯ pending draft\n${'─'.repeat(100)}`, terminal)).toBeUndefined();
  },
  'background-list': screen => {
    expect(claudeComposerText(screen)).toBeUndefined();
    expect(claudeBackgroundScreen(screen)).toMatchObject({ kind: 'list', active: expect.any(Number), closable: true });
    expect(claudeBackgroundControls(claudeStringFrame(screen).grid)).toMatchObject({ kind: 'list', closable: true, focus: expect.any(String) });
    expect(claudeAgentRows(screen)).toEqual([]);
  },
  'background-task': screen => {
    expect(claudeComposerText(screen)).toBeUndefined();
    expect(claudeBackgroundScreen(screen)).toEqual({ kind: 'task', closable: true });
  },
  // A tool running under the spinner: nothing to draft.
  'live-tool-running': screen => {
    expect(claudeSurface(screen).foreground).toBe('busy');
    const turn = live(screen);
    expect(turn.prompt).toMatch(/^First run the shell command ls -la with the Bash tool\. .* some inline code\.$/);
    expect(turn.kinds).toEqual(['tool', 'other']);
    expect(turn.draft).toBeUndefined();
  },
  // Prose, a heading and a list item cut mid-stream, under a folded tool group.
  'live-text': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false).foreground).toBe('unknown');
    const turn = live(screen);
    expect(turn.kinds).toEqual(['other', 'text']);
    expect(turn.draft).toMatch(/^The directory contains only a \.git folder — an empty repo\.\n\nWhat a Resilient Job Queue Needs\n\nA job queue is easy to write and hard to make trustworthy\. The naive version — push a job ID into Redis, pop it/);
    expect(turn.draft).toMatch(/\n\n- At-least-once delivery with idempotent handlers\. The queue should re-deliver on failure, and every handler must/);
    expect(turn.draft).toMatch(/actually enforce\.$/);
  },
  // A repaint left a copy of the conversation above; the second text block streams after a tool. Code keeps its lines.
  'live-after-tool': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false).foreground).toBe('unknown');
    const turn = live(screen);
    expect(turn.kinds).toEqual(['other', 'text', 'tool', 'text']);
    expect(screenMarkdown(turn.blocks[1]!.lines, 98)).toContain('\n\n```\ntype Job<T> = { id: string; payload: T; attempts: number };\n\nasync function process<T>(job: Job<T>, run: (p: T) => Promise<void>) {\n  if (job.attempts >= 5)');
    expect(turn.draft).toMatch(/^Now the closing paragraph:\n\nReliability is ultimately a property of the whole pipeline, not just the queue software\. The broker/);
  },
  // Wide characters wrap between characters, and at a space before a Latin word.
  'live-cjk': screen => {
    expect(inspectClaudeScreen(screen, terminal, () => false).foreground).toBe('unknown');
    const turn = live(screen);
    expect(turn.kinds).toEqual(['text']);
    expect(turn.draft).toContain('所以设计的起点不是"怎么派发"');
    expect(turn.draft).toContain('列表、由 worker 弹出执行');
    expect(turn.draft).toMatch(/\n1\. 至少一次投递，消费端按业务键去重，保证重复执行不产生重复副作用。\n2\. /);
    expect(turn.draft).toMatch(/\n4\. 超过上限的任务进入死信队列，保留原始载荷和最后一次错误，供人工排查。$/);
  },
  // A finished answer: the repaint's copy of two code lines is dropped, the box table read back as Markdown.
  'live-seam': screen => {
    expect(claudeSurface(screen).foreground).not.toBe('busy');
    const turn = live(screen);
    expect(turn.kinds).toEqual(['text', 'other']);
    const text = screenMarkdown(turn.blocks[0]!.lines, 98);
    expect(text.match(/\} catch \(err\) \{/g)).toHaveLength(1);
    expect(text).toContain('\n\n| Guarantee | Behavior on failure | Typical use | Cost |\n| --- | --- | --- | --- |\n| At-most-once | Job may be lost, never duplicated | Metrics, non-critical telemetry | Cheapest, silently lossy |\n');
    expect(text).toMatch(/\| Dead-lettered \| Parked after retry exhaustion \| Poison messages, bad payloads \| Needs alerting and a replay path \|\n\nNone of this/);
    expect(turn.draft).toBeUndefined();
  },
  // A monitor's page whose output box pushed the hints below a short pane.
  'background-task-cut': screen => {
    expect(claudeComposerText(screen)).toBeUndefined();
    expect(claudeBackgroundScreen(screen)).toEqual({ kind: 'task', closable: true });
    expect(claudeSurface(screen).keyboard).toBe('dialog');
  },
};

describe.each(versions)('Claude Code %s screens', version => {
  const files = readdirSync(`${root}${version}`).filter(name => name.endsWith('.txt')).sort();

  it.each(files)('%s', file => {
    const name = file.slice(0, -'.txt'.length);
    const screen = readFileSync(`${root}${version}/${file}`, 'utf8');
    expect(expectations[name], `no expectation for ${version}/${file}`).toBeDefined();
    // Committed with the source: no machine path or model route, nor a name from the local redactions file.
    expect(screen).not.toMatch(/\/Users\/|\/home\/|\/var\/folders\/|deepseek/i);
    for (const [from] of localRedactions) expect(screen.toLowerCase()).not.toContain(from.toLowerCase());
    expectations[name]!(screen, version);
  });
});

// What the TUI draws of an answer it could not fully parse: a line the answer broke, a soft wrap at a space before a
// Latin word, and a bold pair touching CJK punctuation left as asterisks. It reads as prose, not as a code block.
it('keeps a CJK answer\'s own line breaks and its unparsed bold as prose', () => {
  const text = screenMarkdown([
    '我的立场:**最重要的是 A。**但我先质疑一下“重要”的框架。',
    '',
    '读法二:技术史层面。',
    'Transformer 的论文标题是 Attention Is All You',
    'Need。过去近十年的大模型几乎都建立在注意力机制上,所以"A"是现代 AI 的技术核心。其他候选各有短板:',
    '- X:XLA、XGBoost 之类,不是范式级。',
    '- W:权重 weights 很重要,但每个参数化模型都有,区分度低。',
  ], 98);
  expect(text).not.toContain('```');
  expect(text).toContain('我的立场:**最重要的是 A。**但');
  expect(text).toContain('读法二:技术史层面。\\\nTransformer 的论文标题是 Attention Is All You Need。过去近十年');
  expect(text).toMatch(/短板:\n- X:XLA、XGBoost 之类,不是范式级。\n- W:/);
});

// A table that outgrew the pane mid-stream, as the TUI's renderer draws it: the box rows that scrolled out stay, and
// the redraw below is records, its first one cut. Both halves read back as one table; a cell wrapped across lines joins.
it('reads a table drawn as records, and the box rows a repaint left above them, as one Markdown table', () => {
  const text = screenMarkdown([
    '┌──────┬──────────┬──────────┐',
    '│ 模块 │ 对标项目 │ 最大差距 │',
    '├──────┼──────────┼──────────┤',
    '│ 1 调 │ Temporal │ 不是真正 │',
    '│ 度与 │ / Akka   │ 的串行   │',
    '└──────┴──────────┴──────────┘',
    '最大差距: workbench.db 和 journal.db',
    '  启动时不做完整性检查',
    '────────────────────────────────────────',
    '模块: 3 时间线与同步',
    '对标项目: Replicache / Zero',
    '最大差距: 只读同步',
  ], 98);
  expect(text).toBe([
    '| 模块 | 对标项目 | 最大差距 |',
    '| --- | --- | --- |',
    '| 1 调度与 | Temporal / Akka | 不是真正的串行 |',
    '|  |  | workbench.db 和 journal.db 启动时不做完整性检查 |',
    '| 3 时间线与同步 | Replicache / Zero | 只读同步 |',
  ].join('\n'));
});
