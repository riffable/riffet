import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { surfaceFrameFromString, type CellGridRow, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TERMINAL_BUDGET, type TerminalCommandBlock, type TerminalInfo, type TerminalListeningPort } from '../../../../packages/contracts/src/index.js';
import { createApp } from '../app.js';
import { muxExecutable } from '../terminal/mux-bin.js';
import type { TerminalEvent, TerminalInteractionControl } from '../terminal/shared.js';
import { callTerminalTool, type TerminalMcpHost } from './terminal-tools.js';

function shell(id = 'shell', patch: Partial<TerminalInfo> = {}): TerminalInfo {
  return { id, projectId: 'project', kind: 'shell', title: 'Shell', state: 'running', epoch: 0,
    persistent: true, cols: 80, rows: 24, createdAt: new Date(0).toISOString(), ...patch };
}

function surface(rows: readonly CellGridRow[] = [], patch: Partial<TerminalSurfaceFrame> = {}): TerminalSurfaceFrame {
  return {
    terminalId: 'shell', paneId: 'shell', epoch: 0, frameId: 1, capturedAt: Date.now(), coverage: 'continuous',
    cols: 80, rows: rows.length, cursorX: 0, cursorY: 0, cursorVisible: true, alternateScreen: false,
    paneInMode: false, paneDead: false, surfaceEpoch: 42,
    grid: { cols: 80, rows: rows.length, styleAvailable: false, truncated: false, row: y => rows[y],
      cell: () => undefined, rowText: y => rows[y]?.text, styledRuns: () => [], plainText: () => rows.map(row => row.text).join('\n') },
    ...patch,
  };
}

const running: TerminalCommandBlock = { id: 1, status: 'running', cwd: '/project', startedAtMs: 1 };
const completed: TerminalCommandBlock = { ...running, status: 'completed', exitCode: 0, finishedAtMs: 2 };
const port: TerminalListeningPort = { port: 4321, pid: 101, processName: 'test-server' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(info = shell()) {
  const records = new Map([[info.id, info]]);
  const listeners = new Set<(event: TerminalEvent) => void>();
  const watchers = new Set<(frame: TerminalSurfaceFrame) => void>();
  const subscribed = deferred<void>();
  const watching = deferred<void>();
  const emit = (event: TerminalEvent) => { for (const listener of listeners) listener(event); };
  const push = (frame: TerminalSurfaceFrame) => { for (const watcher of watchers) watcher(frame); };
  const interactions = vi.fn();
  const control: {
    surfaceFrame: ReturnType<typeof vi.fn<NonNullable<TerminalInteractionControl['surfaceFrame']>>>;
    screen: ReturnType<typeof vi.fn<TerminalInteractionControl['screen']>>;
    keys: ReturnType<typeof vi.fn<TerminalInteractionControl['keys']>>;
    paste: ReturnType<typeof vi.fn<TerminalInteractionControl['paste']>>;
    writeKeys?: ReturnType<typeof vi.fn<NonNullable<TerminalInteractionControl['writeKeys']>>>;
    writePaste?: ReturnType<typeof vi.fn<NonNullable<TerminalInteractionControl['writePaste']>>>;
  } = {
    surfaceFrame: vi.fn(async () => surface()), screen: vi.fn(async () => undefined),
    keys: vi.fn<TerminalInteractionControl['keys']>(async () => {}),
    paste: vi.fn<TerminalInteractionControl['paste']>(async () => {}),
  };
  const host = {
    listSnapshot: vi.fn(() => [...records.values()]),
    get: vi.fn(async (id: string) => records.get(id)!),
    readScrollbackRange: vi.fn<TerminalMcpHost['readScrollbackRange']>(async () =>
      ({ screen: 'primary', startRow: 9, returnedRows: 2, totalScrollbackRows: 11, data: 'old output' })),
    surfaceFrame: vi.fn<TerminalMcpHost['surfaceFrame']>(async () => surface()),
    commandBlocks: vi.fn<TerminalMcpHost['commandBlocks']>(async () => [completed]),
    search: vi.fn<TerminalMcpHost['search']>(async (_id, needle) =>
      ({ needle, activeScreen: 'primary', totalMatches: 1, truncated: false, matches: [{ startRow: 5, startCol: 0, endRow: 5, endCol: 6 }] })),
    inspectProcesses: vi.fn<TerminalMcpHost['inspectProcesses']>(async id =>
      ({ terminalId: id, alive: true, totalRssBytes: 0, processCount: 0, processes: [], listeningPorts: [], complete: true, sampledAt: 1 })),
    subscribeEvents: vi.fn<TerminalMcpHost['subscribeEvents']>((_id, listener) => {
      listeners.add(listener);
      subscribed.resolve();
      return () => listeners.delete(listener);
    }),
    watchSurface: vi.fn<TerminalMcpHost['watchSurface']>((_id, watcher) => {
      watchers.add(watcher);
      watching.resolve();
      return () => watchers.delete(watcher);
    }),
    async withInteraction<T>(id: string, action: (control: TerminalInteractionControl) => Promise<T>, options?: { authorize?: () => void }) {
      interactions(id);
      options?.authorize?.();
      return await action(control);
    },
  } satisfies TerminalMcpHost;
  const call = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal, callerSeconds?: number) =>
    callTerminalTool(host, name, { terminalId: info.id, ...args }, { projectId: info.projectId, findTerminal: id => records.get(id), signal, callerSeconds });
  const state = (patch: Partial<TerminalInfo>) => {
    const terminal = { ...records.get(info.id)!, ...patch };
    records.set(info.id, terminal);
    emit({ type: 'state', terminal });
  };
  return { call, host, control, interactions, records, state, emit, push, listeners, watchers, subscribed: subscribed.promise, watching: watching.promise };
}

afterEach(() => vi.useRealTimers());

describe('terminal tools', () => {
  it('scopes every tool to live or retained standalone shells in the calling project', async () => {
    const h = fixture(shell('shell', { agentWritable: true, listeningPorts: [port] }));
    const inaccessible = [
      shell('foreign', { projectId: 'other' }), shell('agent', { kind: 'native', sessionId: 'session' }),
      shell('bound', { sessionId: 'session' }), shell('login', { kind: 'login' }),
    ];
    for (const info of [...inaccessible, shell('closed', { state: 'exited' })]) h.records.set(info.id, info);
    await expect(h.call('terminal_list')).resolves.toMatchObject({ terminals: [{ id: 'shell', agentWritable: true, listeningPorts: [port] }] });
    for (const { id } of inaccessible) {
      for (const name of ['terminal_read', 'terminal_wait', 'terminal_run', 'terminal_act']) {
        await expect(h.call(name, { terminalId: id })).rejects.toMatchObject({ code: 'TERMINAL_NOT_FOUND' });
      }
    }
    expect(h.host.get).not.toHaveBeenCalled();
    await expect(h.call('terminal_run', { terminalId: 'closed', interrupt: true })).rejects.toMatchObject({ code: 'TERMINAL_NOT_FOUND' });
    await expect(h.call('terminal_act', { terminalId: 'closed', steps: [{ action: 'keys', keys: ['Enter'] }] })).rejects.toMatchObject({ code: 'TERMINAL_NOT_FOUND' });
  });

  it('hands off an existing password prompt before reading, observing, or writing', async () => {
    const h = fixture(shell('shell', { agentWritable: true, passwordInput: true }));
    for (const mode of ['screen', 'surface', 'scrollback', 'commands', 'search']) {
      await expect(h.call('terminal_read', { mode, query: 'secret' })).resolves.toMatchObject({ passwordInput: true, handoffRequired: true });
    }
    await expect(h.call('terminal_wait', { condition: 'text', pattern: 'secret' })).resolves.toEqual({ settled: false, reason: 'password_handoff', passwordInput: true });
    await expect(h.call('terminal_run', { command: 'secret' })).rejects.toMatchObject({ code: 'PASSWORD_INPUT_ACTIVE' });
    await expect(h.call('terminal_act', { steps: [{ action: 'keys', keys: ['Enter'] }] })).rejects.toMatchObject({ code: 'PASSWORD_INPUT_ACTIVE' });
    expect(h.host.subscribeEvents).not.toHaveBeenCalled();
    expect(h.host.surfaceFrame).not.toHaveBeenCalled();
    expect(h.interactions).not.toHaveBeenCalled();
  });

  it('drops an in-flight read when a password prompt appears', async () => {
    const h = fixture();
    const read = deferred<Awaited<ReturnType<TerminalMcpHost['readScrollbackRange']>>>();
    h.host.readScrollbackRange.mockReturnValueOnce(read.promise);
    const result = h.call('terminal_read', { mode: 'scrollback' });
    await h.subscribed;
    h.state({ passwordInput: true });
    h.state({ passwordInput: false });
    read.resolve({ screen: 'primary', startRow: 0, returnedRows: 1, totalScrollbackRows: 1, data: 'private' });
    await expect(result).resolves.toEqual({ terminalId: 'shell', passwordInput: true, handoffRequired: true, message: 'Terminal is waiting for password input; ask the user to enter it.' });
    expect(h.listeners.size).toBe(0);
  });

  it('unwraps viewport lines, pages scrollback, redacts blocks and searches through the host', async () => {
    const h = fixture();
    h.host.surfaceFrame.mockResolvedValueOnce(surface([{ text: 'long ', softWrapped: true }, { text: 'line   ' }, { text: 'next' }]));
    await expect(h.call('terminal_read')).resolves.toMatchObject({ mode: 'screen', text: 'long line\nnext' });
    h.host.readScrollbackRange.mockResolvedValueOnce({ screen: 'primary', startRow: 9, returnedRows: 2, totalScrollbackRows: 11, data: 'x'.repeat(TERMINAL_BUDGET.mcpReadMaxChars + 1) });
    const page = await h.call('terminal_read', { mode: 'scrollback', startRow: 9, rowCount: 2 });
    expect(page).toMatchObject({ startRow: 9, returnedRows: 2, totalScrollbackRows: 11, truncated: true });
    expect(page.data).toHaveLength(TERMINAL_BUDGET.mcpReadMaxChars);
    expect(h.host.readScrollbackRange).toHaveBeenCalledWith('shell', { startRow: 9, rowCount: 2, mode: 'plain', unwrap: true, trim: true });
    h.host.commandBlocks.mockResolvedValueOnce([{ ...completed, command: 'TOKEN=private-value' }]);
    const commands = await h.call('terminal_read', { mode: 'commands', limit: 2 });
    expect(commands).toMatchObject({ commands: [{ status: 'completed', exitCode: 0 }] });
    expect(JSON.stringify(commands)).not.toContain('private-value');
    expect(h.host.commandBlocks).toHaveBeenCalledWith('shell', 2);
    await expect(h.call('terminal_read', { mode: 'search' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.call('terminal_read', { mode: 'search', query: 'needle', limit: 2 })).resolves.toMatchObject({ totalMatches: 1, matches: [{ startRow: 5 }] });
    expect(h.host.search).toHaveBeenCalledWith('shell', 'needle', 2);
  });

  it('requires write opt-in, then rechecks the password and bracketed-paste modes under the interaction lock', async () => {
    const h = fixture();
    for (const agentWritable of [false, undefined]) {
      h.state({ agentWritable });
      await expect(h.call('terminal_run', { command: 'echo safe' })).rejects.toMatchObject({ code: 'TERMINAL_NOT_WRITABLE' });
    }
    expect(h.interactions).not.toHaveBeenCalled();
    h.state({ agentWritable: true });
    for (const args of [{}, { command: 'x', interrupt: true }, { command: 'a\0b' }, { command: '好'.repeat(6000) }]) {
      await expect(h.call('terminal_run', args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    h.control.surfaceFrame.mockResolvedValueOnce(surface([], { passwordInput: true }));
    await expect(h.call('terminal_run', { command: 'secret' })).rejects.toMatchObject({ code: 'PASSWORD_INPUT_ACTIVE' });
    await expect(h.call('terminal_run', { command: 'echo a\necho b' })).rejects.toMatchObject({ code: 'PASTE_MODE_INACTIVE' });
    expect(h.control.paste).not.toHaveBeenCalled();
    expect(h.control.keys).not.toHaveBeenCalled();

    h.control.surfaceFrame.mockResolvedValueOnce(surface([], {
      modes: { bracketedPaste: true, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
    })).mockResolvedValueOnce(surface([], { surfaceEpoch: 43 }));
    await expect(h.call('terminal_run', { command: 'echo a\necho b' })).resolves.toEqual({ executed: true });
    expect(h.control.paste).toHaveBeenCalledWith('echo a\necho b', false, { requireBracketedPaste: true, expectSurfaceEpoch: 42 });
    expect(h.control.keys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 43 });
    await expect(h.call('terminal_run', { interrupt: true })).resolves.toEqual({ executed: true });
    expect(h.control.keys).toHaveBeenLastCalledWith(['C-c'], { expectSurfaceEpoch: 42 });
  });

  it('never presses Enter when the terminal starts reading a password after paste', async () => {
    const h = fixture(shell('shell', { agentWritable: true }));
    h.control.surfaceFrame.mockResolvedValueOnce(surface()).mockResolvedValueOnce(surface([], { passwordInput: true }));
    await expect(h.call('terminal_run', { command: 'echo hello' })).rejects.toMatchObject({ code: 'PASSWORD_INPUT_ACTIVE' });
    expect(h.control.paste).toHaveBeenCalledOnce();
    expect(h.control.keys).not.toHaveBeenCalled();
  });

  it('captures fast completion after Enter and omits the tail on password handoff', async () => {
    const h = fixture(shell('shell', { agentWritable: true }));
    h.host.surfaceFrame.mockResolvedValueOnce(surface([{ text: 'done' }]));
    h.control.keys.mockImplementationOnce(async () => {
      h.emit({ type: 'commandBlock', block: completed }); // Earlier command.
      h.emit({ type: 'commandBlock', block: { ...running, id: 2 } });
      h.emit({ type: 'commandBlock', block: { ...completed, id: 2, status: 'failed', exitCode: 7 } });
    });
    await expect(h.call('terminal_run', { command: 'false', waitSeconds: 5 })).resolves.toMatchObject({ executed: true, completed: true, exitCode: 7, tail: 'done' });
    h.control.keys.mockImplementationOnce(async () => { h.state({ passwordInput: true }); });
    const result = await h.call('terminal_run', { command: 'request input', waitSeconds: 5 });
    expect(result).toMatchObject({ executed: true, completed: false, handoffRequired: true });
    expect(result).not.toHaveProperty('tail');
    expect(h.listeners.size).toBe(0);
  });

  it('reads a redacted structured surface scene in mode=surface and hands off password frames', async () => {
    const h = fixture();
    const menu = [
      '┌──────── Menu ────────┐',
      '│ ❯ 1. Deploy service  │',
      '│   2. Cancel          │',
      '│ API_KEY=sk-secret123 │',
      '└──────────────────────┘',
    ].join('\n');
    const menuFrame: TerminalSurfaceFrame = {
      ...surfaceFrameFromString(menu, { styleAvailable: false, terminalId: 'shell', epoch: 0, frameId: 5 }),
      surfaceEpoch: 42,
      outputRevision: 9,
    };
    h.host.surfaceFrame.mockResolvedValueOnce(menuFrame);
    const snapshot = await h.call('terminal_read', { mode: 'surface' });
    expect(snapshot).toMatchObject({
      terminalId: 'shell',
      mode: 'surface',
      surfaceEpoch: 42,
      outputRevision: 9,
      boxes: [{ kind: 'single', title: 'Menu' }],
      choiceLists: [{ selectedIndex: 0, items: [{ text: 'Deploy service', selected: true }, { text: 'Cancel', selected: false }] }],
    });
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret123');

    h.host.surfaceFrame.mockResolvedValueOnce(surface([], { passwordInput: true }));
    await expect(h.call('terminal_read', { mode: 'surface' })).resolves.toMatchObject({
      terminalId: 'shell',
      passwordInput: true,
      handoffRequired: true,
    });
  });

  it('checks the observed shell before writing and passes its revision to the host', async () => {
    const h = fixture(shell('shell', { agentWritable: true }));
    const frame = surface([], { outputRevision: 9 });
    h.host.surfaceFrame.mockResolvedValue(frame);
    const observed = await h.call('terminal_read', { mode: 'surface' });
    const steps = [{ action: 'keys', keys: ['Enter'] }];
    const expected = { terminalId: 'shell', epoch: 0, surfaceEpoch: 42, outputRevision: 9 };
    h.control.surfaceFrame.mockResolvedValueOnce({ ...frame, outputRevision: 10 });
    await expect(h.call('terminal_act', { expected, steps })).resolves.toMatchObject({ ok: false, stoppedAt: 0 });
    expect(h.control.keys).not.toHaveBeenCalled();
    expect(observed).toMatchObject({ expected });
    h.control.surfaceFrame.mockResolvedValue(frame);
    await h.call('terminal_act', { expected, steps });
    expect(h.control.keys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 42, expectOutputRevision: 9 });
  });

  it('validates terminal_act writability and arguments before running guarded keys, paste, and wait steps', async () => {
    const h = fixture();
    await expect(h.call('terminal_act', { steps: [{ action: 'keys', keys: ['Down'] }] }))
      .rejects.toMatchObject({ code: 'TERMINAL_NOT_WRITABLE' });
    expect(h.interactions).not.toHaveBeenCalled();

    h.state({ agentWritable: true });
    for (const bad of [
      {},
      { steps: [] },
      { steps: [{ action: 'unknown' }] },
      { steps: [{ action: 'keys', keys: [] }] },
      { steps: [{ action: 'keys', keys: Array.from({ length: 21 }, () => 'a') }] },
      { steps: [{ action: 'keys', keys: ['a'], extra: true }] },
      { steps: [{ action: 'paste', text: '' }] },
      { steps: [{ action: 'paste', text: 'a\0b' }] },
      { steps: [{ action: 'paste', text: '好'.repeat(6000) }] },
      { steps: [{ action: 'wait_text' }] },
      { steps: [{ action: 'keys', keys: ['Enter'] }], returnSurface: 'yes' },
    ]) {
      await expect(h.call('terminal_act', bad)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(h.interactions).not.toHaveBeenCalled();

    const bpModes = { bracketedPaste: true, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 };
    const before: TerminalSurfaceFrame = {
      ...surfaceFrameFromString('❯ Option A\n  Option B', { styleAvailable: false, terminalId: 'shell', epoch: 0, frameId: 1 }),
      coverage: 'continuous',
    };
    const after: TerminalSurfaceFrame = {
      ...surfaceFrameFromString('  Option A\n❯ Option B\nDone!', { styleAvailable: false, terminalId: 'shell', epoch: 0, frameId: 2 }),
      coverage: 'continuous',
    };
    h.control.writeKeys = vi.fn(async () => ({ bytesWritten: 3, outputRevision: 11, surfaceEpoch: 42 }));
    h.control.writePaste = vi.fn(async () => ({ bytesWritten: 11, outputRevision: 12, surfaceEpoch: 42 }));
    h.control.surfaceFrame
      .mockResolvedValueOnce({ ...before, surfaceEpoch: 42, modes: bpModes })
      .mockResolvedValueOnce({ ...before, surfaceEpoch: 42, modes: bpModes })
      .mockResolvedValueOnce({ ...before, surfaceEpoch: 43, modes: bpModes });
    h.host.surfaceFrame
      .mockResolvedValueOnce({ ...after, surfaceEpoch: 44, outputRevision: 13 })
      .mockResolvedValueOnce({ ...after, surfaceEpoch: 44, outputRevision: 13, quietMs: 500 })
      .mockResolvedValueOnce({ ...after, surfaceEpoch: 44, outputRevision: 13, quietMs: 500 });

    const acted = await h.call('terminal_act', {
      steps: [
        { action: 'keys', keys: ['Down'] },
        { action: 'paste', text: 'line1\nline2', submit: true },
        { action: 'wait_text', pattern: 'Done!', timeoutSeconds: 5 },
        { action: 'wait_quiet', quietMs: 250, timeoutSeconds: 5 },
      ],
    });

    expect(acted).toMatchObject({
      terminalId: 'shell',
      ok: true,
      steps: [
        { index: 0, action: 'keys', ok: true, receipt: { bytesWritten: 3, outputRevision: 11, surfaceEpoch: 42 } },
        { index: 1, action: 'paste', ok: true, receipt: { bytesWritten: 3, outputRevision: 11, surfaceEpoch: 42 } },
        { index: 2, action: 'wait_text', ok: true },
        { index: 3, action: 'wait_quiet', ok: true },
      ],
      surface: {
        surfaceEpoch: 44,
        viewport: '  Option A\n❯ Option B\nDone!',
      },
    });
    expect(h.control.writeKeys).toHaveBeenNthCalledWith(1, ['Down'], { expectSurfaceEpoch: 42 });
    expect(h.control.writePaste).toHaveBeenCalledWith('line1\nline2', false, { requireBracketedPaste: true, expectSurfaceEpoch: 42 });
    expect(h.control.writeKeys).toHaveBeenNthCalledWith(2, ['Enter'], { expectSurfaceEpoch: 43 });
  });

  it('stops terminal_act cleanly on password_input, sync_active, or missing bracketed paste without leaking surface', async () => {
    const h = fixture(shell('shell', { agentWritable: true }));

    // Password prompt discovered during keys step -> stops with handoffRequired and omits surface.
    h.control.surfaceFrame.mockResolvedValueOnce(surface([], { passwordInput: true }));
    const pwd = await h.call('terminal_act', {
      steps: [
        { action: 'keys', keys: ['Enter'] },
        { action: 'keys', keys: ['y'] },
      ],
    });
    expect(pwd).toMatchObject({
      terminalId: 'shell',
      ok: false,
      stoppedAt: 0,
      reason: 'password_input',
      passwordInput: true,
      handoffRequired: true,
      steps: [{ index: 0, action: 'keys', ok: false, reason: 'password_input' }],
    });
    expect(pwd).not.toHaveProperty('surface');
    expect(h.control.keys).not.toHaveBeenCalled();

    // Multiline paste without bracketed paste -> stops cleanly at step 0 with bracketed_paste_disabled.
    h.control.surfaceFrame.mockResolvedValueOnce(surface([], {
      modes: { bracketedPaste: false, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
    }));
    const noBp = await h.call('terminal_act', {
      steps: [{ action: 'paste', text: 'a\nb' }],
      returnSurface: false,
    });
    expect(noBp).toEqual({
      terminalId: 'shell',
      ok: false,
      stoppedAt: 0,
      reason: 'bracketed_paste_disabled',
      steps: [{ index: 0, action: 'paste', ok: false, reason: 'bracketed_paste_disabled' }],
    });
    expect(h.control.paste).not.toHaveBeenCalled();

    // Active synchronized output block -> stops cleanly with sync_active.
    h.control.surfaceFrame.mockResolvedValueOnce(surface([], { syncActive: true }));
    const synced = await h.call('terminal_act', {
      steps: [{ action: 'keys', keys: ['Down'] }],
      returnSurface: false,
    });
    expect(synced).toEqual({
      terminalId: 'shell',
      ok: false,
      stoppedAt: 0,
      reason: 'sync_active',
      steps: [{ index: 0, action: 'keys', ok: false, reason: 'sync_active' }],
    });
    expect(h.control.keys).not.toHaveBeenCalled();
  });
});

describe('terminal waits', () => {
  it('settles on a command block or an already idle shell', async () => {
    const h = fixture(shell('shell', { commandRunning: true }));
    const wait = h.call('terminal_wait', { condition: 'command_done' });
    await h.subscribed;
    h.emit({ type: 'commandBlock', block: running });
    h.emit({ type: 'commandBlock', block: { ...completed, status: 'failed', exitCode: 1 } });
    await expect(wait).resolves.toMatchObject({ settled: true, reason: 'command_done', exitCode: 1, block: { id: 1, status: 'failed' } });
    expect(h.listeners.size).toBe(0);
    h.state({ commandRunning: false, lastExitCode: 1 });
    await expect(h.call('terminal_wait', { condition: 'command_done' })).resolves.toMatchObject({ settled: true, exitCode: 1 });
  });

  it('checks ports initially, on a state event, and with at most one fallback probe', async () => {
    const h = fixture();
    const processes = await h.host.inspectProcesses('shell');
    h.host.inspectProcesses.mockClear().mockResolvedValueOnce({ ...processes, listeningPorts: [port] });
    await expect(h.call('terminal_wait', { condition: 'port_ready' })).resolves.toMatchObject({ settled: true, listeningPorts: [port] });
    expect(h.host.inspectProcesses).toHaveBeenCalledOnce();

    const event = fixture();
    const watch = event.call('terminal_wait', { condition: 'port_ready', port: port.port });
    await event.subscribed;
    event.state({ listeningPorts: [{ ...port, port: 3000 }] });
    event.state({ listeningPorts: [port] });
    await expect(watch).resolves.toMatchObject({ settled: true, listeningPorts: [port] });

    const fallback = fixture();
    fallback.host.inspectProcesses.mockResolvedValueOnce(processes).mockResolvedValueOnce({ ...processes, listeningPorts: [port] });
    const recheck = fallback.call('terminal_wait', { condition: 'port_ready', port: port.port });
    await fallback.subscribed;
    fallback.emit({ type: 'commandBlock', block: running });
    fallback.emit({ type: 'commandBlock', block: completed });
    await expect(recheck).resolves.toMatchObject({ settled: true, listeningPorts: [port] });
    expect(fallback.host.inspectProcesses).toHaveBeenCalledTimes(2);
  });

  it('checks visible text immediately and watches new frames for matches', async () => {
    const initial = fixture();
    initial.host.surfaceFrame.mockResolvedValueOnce(surface([{ text: 'ready [ok]' }]));
    await expect(initial.call('terminal_wait', { condition: 'text', pattern: '[ok]' })).resolves.toEqual({ settled: true, reason: 'text' });
    const h = fixture();
    const wait = h.call('terminal_wait', { condition: 'text', pattern: 'ready' });
    await h.watching;
    h.push(surface([{ text: 'rea', softWrapped: true }, { text: 'dy' }]));
    await expect(wait).resolves.toEqual({ settled: true, reason: 'text' });
    expect(h.watchers.size).toBe(0);
  });

  it('uses an output edge to determine quiet and cleans up after exit, handoff, abort and timeout', async () => {
    const h = fixture();
    const quiet = h.call('terminal_wait', { condition: 'quiet', quietMs: 400 });
    await h.watching;
    expect(h.host.watchSurface).toHaveBeenCalledWith('shell', expect.any(Function), { quietMs: 400 });
    h.push(surface([], { quietMs: 401 }));
    await expect(quiet).resolves.toEqual({ settled: true, reason: 'quiet' });
    expect(h.watchers.size).toBe(0);

    for (const reason of ['password_handoff', 'aborted', 'exited'] as const) {
      const current = fixture();
      const controller = new AbortController();
      const wait = current.call('terminal_wait', { condition: 'text', pattern: 'ready' }, controller.signal);
      await current.watching;
      if (reason === 'password_handoff') current.state({ passwordInput: true });
      if (reason === 'aborted') controller.abort();
      if (reason === 'exited') current.emit({ type: 'exit', exitCode: 0 });
      await expect(wait).resolves.toMatchObject({ settled: false, reason });
      expect(current.listeners.size + current.watchers.size).toBe(0);
    }

    vi.useFakeTimers();
    const timed = fixture();
    const timeout = timed.call('terminal_wait', { condition: 'port_ready', timeoutSeconds: 20 }, undefined, 0.1);
    await timed.subscribed;
    await vi.advanceTimersByTimeAsync(100);
    await expect(timeout).resolves.toEqual({ settled: false, reason: 'timeout' });
    expect(timed.host.inspectProcesses).toHaveBeenCalledOnce();
    expect(timed.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.skipIf(!muxExecutable())('exposes project terminal tools and runs a command through TerminalService and TerminalLock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-mcp-terminal-'));
  const booted = await createApp({ stateDir: dir, auth: true, token: 'test-owner-token' });
  try {
    const project = booted.store.createProject(dir, 'Terminals');
    const session = booted.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude' });
    const credential = JSON.parse(await readFile(booted.riffetMcp.server(session.id)!.credentialFile, 'utf8')).credential as string;
    const rpc = (method: string, params?: object) => booted.riffetMcp.handle(`Bearer ${credential}`, method, params);
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    const names = (await rpc('tools/list') as { tools: Array<{ name: string }> }).tools.map(tool => tool.name);
    expect(names.filter(name => name.startsWith('terminal_'))).toEqual(['terminal_list', 'terminal_read', 'terminal_wait', 'terminal_run', 'terminal_act']);
    booted.settings.setSettings({ terminal: { profiles: [{
      id: 'test', name: 'Test', command: '/bin/bash', args: ['--noprofile', '--norc', '-i'], env: { HOME: dir, PS1: 'mcp-test-prompt> ' },
    }] } });
    const { id } = await booted.terminal.create(project, { profileId: 'test' });
    expect(await rpc('tools/list')).toMatchObject({ tools: names.map(name => ({ name })) });
    await expect(call('terminal_run', { terminalId: id, command: 'false' })).resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining('TERMINAL_NOT_WRITABLE') }] });
    booted.terminal.patch(id, { agentWritable: true });
    await expect(call('terminal_wait', { terminalId: id, condition: 'text', pattern: 'mcp-test-prompt>', timeoutSeconds: 3 })).resolves.toMatchObject({
      structuredContent: { settled: true, reason: 'text' },
    });
    // Emit shell integration marks in the fixture without sourcing host Bash startup files.
    const command = "printf '\\033]133;C\\007'; false; printf '\\033]133;D;%s\\007' \"$?\"";
    await expect(call('terminal_run', { terminalId: id, command, waitSeconds: 3 })).resolves.toMatchObject({
      structuredContent: { executed: true, completed: true, exitCode: 1 },
    });
    const system = booted.store.createProject(join(dir, 'system'), 'Internal');
    booted.store.updateProject(system.id, { system: 'quick-chat' });
    const internal = booted.store.createSession({ projectId: system.id, kind: 'native', backendId: 'claude' });
    expect(booted.riffetMcp.tools(internal).map(tool => tool.name)).not.toContain('terminal_list');
    const systemToken = JSON.parse(await readFile(booted.riffetMcp.server(internal.id)!.credentialFile, 'utf8')).credential as string;
    await expect(booted.riffetMcp.handle(`Bearer ${systemToken}`, 'tools/call', { name: 'terminal_list', arguments: {} }))
      .resolves.toMatchObject({ isError: true, content: [{ text: expect.stringContaining('TOOL_NOT_AVAILABLE') }] });
  } finally {
    await booted.app.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
