import { describe, expect, it, vi } from 'vitest';
import { navigateSurface, readSurfaceNode } from '@riffet/plugin-api/kit';
import type { TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost } from '../types.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import { ComposerDriver } from './composer.js';
import { readSurfaceRecording, replaySurfaceFrame, type RecordedSurfaceFrame } from './fixtures/surface-recording.js';
import { parseClaudeScreenQuestion } from './screen-dialog.js';
import { CLAUDE_NAVIGATION_GRAPH } from './surface-navigation.js';
import { ClaudeSurfaceReader } from './surface.js';

function replay(name: string, edit?: (frame: RecordedSurfaceFrame) => RecordedSurfaceFrame, startInput = 0) {
  const recording = readSurfaceRecording(new URL(`./fixtures/frames/2.1.332/transitions/${name}.json`, import.meta.url));
  const inputs = recording.inputs!.slice(startInput);
  const sent: string[] = [];
  let offset = startInput ? inputs[0]!.after - 2 : -1;
  let next = 0;
  let reads = 0;
  const capture = async () => {
    const boundary = (inputs[next]?.after ?? recording.frames.length) - 1;
    if (offset < boundary) offset++;
    const sample = recording.frames[offset]!;
    return { ...replaySurfaceFrame(recording, edit?.(sample) ?? sample), frameId: ++reads };
  };
  const write = (value: string, kind: 'key' | 'paste') => {
    sent.push(value);
    const input = inputs[next++];
    expect(input).toMatchObject({ [kind]: value });
    const shown = recording.frames[offset]!;
    const recordedBefore = recording.frames[input!.after - 1]!;
    expect(readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, replaySurfaceFrame(recording, edit?.(shown) ?? shown)))
      .toEqual(readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, replaySurfaceFrame(recording, recordedBefore)));
    offset = input!.after - 1;
  };
  return {
    inputs, sent, capture, press: async (key: string) => { write(key, 'key'); },
    control: {
      surfaceFrame: capture, screen: async () => (await capture()).grid.plainText(),
      keys: async (keys: string[]) => { expect(keys).toHaveLength(1); write(keys[0]!, 'key'); },
      paste: async (text: string, submit: boolean) => { expect(submit).toBe(false); write(text, 'paste'); },
    } as TerminalInteractionControl,
    expected: inputs.map(input => 'key' in input ? input.key : input.paste),
    version: recording.cliVersion,
  };
}

async function composerReplay(name: string) {
  const terminal = replay(name);
  const frame = await terminal.capture();
  const info: TerminalInfo = { id: frame.terminalId, epoch: frame.epoch, cols: frame.cols, rows: frame.rows,
    projectId: 'fixture-project', sessionId: 'fixture-session', title: 'Fixture', kind: 'native', state: 'running', persistent: false, createdAt: '' };
  const port = {
    get: async () => info,
    withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) => task(terminal.control),
  } as unknown as NativeBackendHost['terminal'];
  const fence = vi.fn(async (_terminal: TerminalInfo, _label: string) => undefined);
  const driver = new ComposerDriver({ terminal: port, surfaceReader: new ClaudeSurfaceReader(port, () => false),
    sessionId: () => 'fixture-session', cliVersion: async () => terminal.version, assertExpectedStop: async () => undefined, fenceBackgroundStop: fence });
  return { ...terminal, driver, frame, info, fence };
}

describe('Claude closed-loop navigation on recorded terminal transitions', () => {
  it.each(['focus-main', 'focus-from-subagent-composer', 'focus-from-tasks-entry'])('returns to the main composer from %s', async name => {
    const { driver, control, info, frame, sent, expected } = await composerReplay(name);
    const result = await driver.focusMainComposer(control, info, frame);
    expect(readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, result)?.node).toBe('main');
    expect(sent).toEqual(expected);
  });

  it.each(['stop-shell-from-list', 'stop-two-shells-from-list'])('stops focused tasks and closes the panel in %s', async name => {
    const { driver, info, fence, sent, expected } = await composerReplay(name);
    const stopKeys = () => sent.filter(key => key === 'x').length;
    const fenceOrder: number[] = [];
    fence.mockImplementation(async () => { fenceOrder.push(stopKeys()); });
    await driver.stopBackgroundTasks(info.id);
    expect(sent).toEqual(expected);
    expect(fenceOrder).toEqual(name === 'stop-shell-from-list' ? [0] : [0, 1]);
    const labels = fence.mock.calls.map(([, label]) => label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('checks that the opened detail describes the focused command', async () => {
    const terminal = replay('stop-shell', undefined, 3);
    const start = await terminal.capture();
    const label = readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, start)?.focus;
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'background-detail' } });
    expect(result).toMatchObject({ status: 'reached', state: { node: 'background-detail', identity: label } });
    expect(terminal.sent).toEqual(['Enter']);
  });

  it.each([
    ['answer-choice', { text: '', choice: 1 }],
    ['answer-choice-up', { text: '', choice: 0 }],
    ['answer-free-text', { text: 'Sample free answer', choice: -1 }],
  ] as const)('submits the option or verified draft in %s', async (name, answer) => {
    const { driver, control, frame, sent, expected } = await composerReplay(name);
    const identity = parseClaudeScreenQuestion(frame.grid.plainText())?.body;
    await expect(driver.answerScreenQuestion(control, answer, screen => parseClaudeScreenQuestion(screen)?.body === identity)).resolves.toBeUndefined();
    expect(sent).toEqual(expected);
  });

  it('stops at a changed layout before writing a commit or its fence', async () => {
    const terminal = replay('answer-choice', sample => ({ ...sample,
      rawLines: sample.number === 1 ? sample.rawLines : sample.rawLines.map(row => row.replace('Enter to select', 'Enter to inspect')) }));
    const beforeCommit = vi.fn();
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'question', focus: 'Beta' },
      commit: 'submit-answer', beforeCommit });
    expect(result).toMatchObject({ status: 'stopped', reason: 'unknown_node', edge: 'question-down', step: 0 });
    expect(terminal.sent).toEqual(['Down']);
    expect(beforeCommit).not.toHaveBeenCalled();
  });

  it('does not submit when the target label is absent', async () => {
    const terminal = replay('answer-choice');
    const beforeCommit = vi.fn();
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'question', focus: 'Missing' },
      commit: 'submit-answer', beforeCommit });
    expect(result).toMatchObject({ status: 'stopped', reason: 'label_missing', state: { node: 'question', focus: 'Alpha' } });
    expect(terminal.sent).toEqual([]);
    expect(beforeCommit).not.toHaveBeenCalled();
  });

  it('requires the terminal when the CLI falls outside a needed edge’s verified range', async () => {
    const terminal = replay('answer-choice');
    const graph = { ...CLAUDE_NAVIGATION_GRAPH, edges: CLAUDE_NAVIGATION_GRAPH.edges.map(edge =>
      edge.id === 'question-down' ? { ...edge, versions: [{ minimum: '2.1.333' }] } : edge) };
    const result = await navigateSurface({ ...terminal, graph, target: { node: 'question', focus: 'Beta' },
      commit: 'submit-answer', beforeCommit: vi.fn() });
    expect(result).toMatchObject({ status: 'terminal_required', reason: 'no_verified_path', state: { node: 'question' } });
    expect(terminal.sent).toEqual([]);
  });

  it('uses independent captures when the terminal has no stream revision', async () => {
    const terminal = replay('answer-choice-up', sample => ({ ...sample, coverage: 'detached', outputRevision: undefined, quietMs: undefined }));
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'question', focus: 'Alpha' },
      commit: 'submit-answer', beforeCommit: vi.fn() });
    expect(result).toMatchObject({ status: 'reached', state: { node: 'main' } });
    expect(terminal.sent).toEqual(['Up', 'Enter']);
  });

  it('recaptures after persisting the fence and refuses a changed focus', async () => {
    let fenced = false;
    const terminal = replay('answer-choice', sample => {
      if (!fenced) return sample;
      return { ...sample, rawLines: sample.rawLines.map(row => {
        const plain = row.replace(/\x1b\[[\d;:]*m/g, '');
        if (plain.includes('2. Beta')) return plain.replace('❯', ' ');
        if (plain.includes('1. Alpha')) return plain.replace('  1. Alpha', '❯ 1. Alpha');
        return row;
      }) };
    });
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'question', focus: 'Beta' },
      commit: 'submit-answer', beforeCommit: () => { fenced = true; } });
    expect(result).toMatchObject({ status: 'stopped', reason: 'position_changed', edge: 'submit-answer', state: { focus: 'Alpha' } });
    expect(terminal.sent).toEqual(['Down']);
    expect(fenced).toBe(true);
  });

  it('reports a lost commit acknowledgement without pressing Enter again', async () => {
    const terminal = replay('answer-choice');
    const result = await navigateSurface({ ...terminal, graph: CLAUDE_NAVIGATION_GRAPH, target: { node: 'question', focus: 'Beta' },
      commit: 'submit-answer', beforeCommit: vi.fn(), press: async key => {
        await terminal.press(key);
        if (key === 'Enter') throw new Error('lost acknowledgement');
      } });
    expect(result).toMatchObject({ status: 'unconfirmed', reason: 'write_failed', edge: 'submit-answer' });
    expect(terminal.sent).toEqual(['Down', 'Enter']);
  });
});
