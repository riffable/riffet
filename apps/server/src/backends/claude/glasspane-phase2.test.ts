import { appendFileSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { surfaceFrameFromString } from '@riffet/plugin-api/kit';
import type { Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { SessionLock } from '../../agent-host/session-lock.js';
import { JournalFeed } from '../../journal/feed.js';
import { inputMetaId, servingKey } from '../../journal/ingest.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import { StatsLedger } from '../../stats/ledger.js';
import { Store } from '../../store.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import { TranscriptIngest } from '../../sync/ingest.js';
import { journalSentInputs } from '../../sync/sent-input.js';
import type { NativeBackendHost, NativeBackendSendRequest } from '../types.js';
import { CLAUDE_DRAFT_CODEC, ComposerDriver } from './composer.js';
import { ClaudeBackendAdapter } from './index.js';
import { inspectClaudeScreen } from './launch.js';
import { ClaudeSurfaceReader } from './surface.js';
import { ClaudeScreenWatch } from './screen-watch.js';
import type { ClaudeScreenState } from './launch.js';
import { LaneRead, decode } from './lane-read.js';
import { ClaudeSends } from './sends.js';
import { ClaudeStops } from './stops.js';
import { ClaudeSubagentDiscovery } from './subagents.js';
import { ClaudeTranscriptChanges, ClaudeTranscriptSource } from './transcript-source.js';
import { seedNativeRun } from '../../store/testing.js';

const nativeId = '11111111-1111-4111-8111-111111111111';
const nextNativeId = '22222222-2222-4222-8222-222222222222';
const input = (text: string) => ({ text, attachmentIds: [], context: [] });
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) await task();
});

function append(file: string, row: Record<string, unknown>): void {
  appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\n');
}

function human(uuid: string, text: string) {
  return { type: 'user', uuid, promptId: uuid, origin: { kind: 'human' }, message: { role: 'user', content: text } };
}

describe('Glasspane Phase 2', () => {
  it('backs off an idle Journal watch and immediately resumes when a hook or send wakes it', async () => {
    vi.useFakeTimers();
    const changes = new ClaudeTranscriptChanges();
    const source = new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => nativeId, locate: async () => undefined,
      watch: wake => changes.on('wb', wake),
    });
    const wake = vi.fn();
    const stop = source.watch({ cursor: null } as Parameters<typeof source.watch>[0], wake);
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      wake.mockClear();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(wake.mock.calls.length).toBeLessThanOrEqual(3);
      const dormantCalls = wake.mock.calls.length;
      changes.emit('wb');
      expect(wake).toHaveBeenCalledTimes(dormantCalls + 1);
      await vi.advanceTimersByTimeAsync(300);
      expect(wake).toHaveBeenCalledTimes(dormantCalls + 2);
    } finally { stop(); }
  });

  it('advances the main tail and records an unwatched receipt before discovering eight children or importing 45 MB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-glasspane-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const projects = join(dir, 'projects', 'work');
    const children = join(projects, nativeId, 'subagents');
    mkdirSync(children, { recursive: true });
    const file = join(projects, nativeId + '.jsonl');
    writeFileSync(file, '');
    append(file, human('pre-fence', 'repeat'));
    append(file, { type: 'system', subtype: 'turn_duration', durationMs: 1 });
    for (let i = 0; i < 8; i++) {
      const child = join(children, `agent-c${i}`);
      writeFileSync(child + '.meta.json', JSON.stringify({ toolUseId: `spawn-${i}`, agentType: 'Explore' }));
      writeFileSync(child + '.jsonl', JSON.stringify(human(`child-${i}`, 'work')) + '\n');
    }

    const database = join(dir, 'store.db');
    let store = new Store(database);
    cleanup.push(() => store.close());
    const project = store.createProject(dir, 'Glasspane');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', mode: 'agent', nativeSessionId: nativeId });
    const terminal = { id: 'terminal', sessionId: session.id, projectId: project.id, kind: 'native', state: 'running', epoch: 1 } as TerminalInfo;
    store.updateSession(session.id, { terminalId: terminal.id });
    let stats = new StatsLedger(store);
    cleanup.push(() => stats.close());
    const adapter = new ClaudeBackendAdapter();
    cleanup.push(() => adapter.close());
    const listRuns = vi.fn(() => store.listRuns(session.id));
    const host = {
      getSession: () => store.getSession(session.id), getProject: () => project,
      updateSession: (id: string, patch: Partial<Session>) => store.updateSession(id, patch),
      listRuns, journal: store.journal,
      terminal: { get: async () => terminal, screen: async () => undefined, observe: () => () => undefined }, stats, findRunIdByCommand: (_session: string, command: string) => store.listRuns(session.id).find(run => run.commandId === command)?.id,
      saveRunMetrics: () => undefined,
      emitEvent: (_session: string, event: { nativeId: string; data: { commandId?: string } }) => {
        const run = store.listRuns(session.id).find(run => run.commandId === event.data.commandId);
        if (run?.native) seedNativeRun(store, run.id, [run.native.delivery], { delivery: 'observed', nativeMessageId: event.nativeId });
      },
    } as unknown as NativeBackendHost;
    const profile = { id: 'local', backendId: 'claude' as const, name: 'Local', config: { configDir: dir } };
    const openIngest = () => new TranscriptIngest({ journal: store.journal, source: () => adapter.transcript(host, session, profile) });
    let ingest = openIngest();
    await ingest.pullMainTail(session.id);
    listRuns.mockClear();
    await ingest.pullMainTail(session.id);
    expect(listRuns).not.toHaveBeenCalled();
    const originalGeneration = ingest.writer(session.id).generation;
    const originalCursor = ingest.writer(session.id).cursor;
    ingest.close();
    const historyPage = JSON.stringify({ type: 'file-history-snapshot', value: 'x'.repeat(1024 * 1024) }) + '\n';
    for (let i = 0; i < 45; i++) appendFileSync(file, historyPage);
    append(file, human('tail-prompt', 'at the tail'));
    ingest = openIngest();
    let offInputs = journalSentInputs(store, ingest);
    cleanup.push(() => { offInputs(); ingest.close(); });
    const feed = new JournalFeed(store.journal);
    cleanup.push(() => feed.close());

    let unblock!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const discovery = new Promise<void>(resolve => { unblock = resolve; });
    cleanup.push(() => unblock());
    const original = ClaudeSubagentDiscovery.prototype.read;
    vi.spyOn(ClaudeSubagentDiscovery.prototype, 'read').mockImplementationOnce(async function (this: ClaudeSubagentDiscovery, ...args) {
      entered();
      await discovery;
      return original.apply(this, args);
    });

    let allowChild!: () => void;
    let childEntered!: () => void;
    const inChildRead = new Promise<void>(resolve => { childEntered = resolve; });
    const childGate = new Promise<void>(resolve => { allowChild = resolve; });
    cleanup.push(() => allowChild());
    const read = LaneRead.prototype.run;
    let heldChild = false;
    vi.spyOn(LaneRead.prototype, 'run').mockImplementation(async function (this: LaneRead, ...args) {
      if (!heldChild && args[0][0]?.includes('/subagents/')) {
        heldChild = true;
        childEntered();
        await childGate;
      }
      return read.apply(this, args);
    });

    host.transcript = {
      activities: id => ingest.activities(id), follow: id => ingest.follow(id), pullMainTail: id => ingest.pullMainTail(id),
      drain: id => ingest.drain(id), endTurn: (...args) => ingest.endTurn(...args),
      withSource: (id, task) => ingest.control(id, task), wake: id => ingest.wake(id),
    };
    // Drop the control reader as soon as the cold runtime starts following. The terminal is
    // still alive and the dispatch feed is the only Journal subscriber.
    const release = adapter.subscribe(host, store.getSession(session.id), profile, () => undefined);
    cleanup.push(release);
    await waiting;
    release();
    expect(servingKey(store.journal, session.id, 'main').scratch).toBe(true);
    expect(ingest.writer(session.id).cursor).toBe(originalCursor);
    expect(decode(ingest.writer(session.id).scratch!.cursor)?.s.metadata?.firstHuman).toBeUndefined();
    expect(ingest.writer(session.id).subagents).toHaveLength(0);
    const current = servingKey(store.journal, session.id, 'main').key;
    expect(store.journal.entity(current, `claude:${nativeId}:tail-prompt:0`)).toBeDefined();
    // Stopping a turn also uses the writer queue while subagent discovery is paused.
    await ingest.endTurn(session.id, 'tail-prompt', 'cancelled', new Date().toISOString());
    expect(ingest.writer(session.id).scratch?.turnEndStatus('tail-prompt')).toBe('cancelled');

    const run = store.acceptNativeRun(session.id, 'second-repeat', input('repeat'), { mode: 'agent' }, 0);
    const { size: offset, ino: inode } = statSync(file);
    seedNativeRun(store, run.id, ['queued'], {
      delivery: 'dispatching', backendId: 'claude', nativeSessionId: nativeId, renderedText: 'repeat',
      nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: nativeId, offset, inode }),
      timings: { dispatchAt: Date.now() },
    });
    seedNativeRun(store, run.id, ['dispatching'], { delivery: 'input_sent' });
    const echo = `claude:${nativeId}:after-fence:0`;
    const receipt = vi.fn();
    feed.subscribe(id => id === session.id, batch => {
      for (const item of batch.items) if ('event' in item && item.event.nativeId === echo && item.event.data.commandId === run.commandId) receipt();
    });
    append(file, human('after-fence', 'repeat'));
    append(file, { type: 'assistant', uuid: 'answer', message: { id: 'step', role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { output_tokens: 28 } } });
    append(file, { type: 'system', subtype: 'turn_duration', durationMs: 1 });
    ingest.wake(session.id);
    await vi.waitFor(() => expect(store.getRun(run.id).native?.nativeMessageId).toBe(echo));
    await feed.delivered();
    expect(receipt).toHaveBeenCalled();
    expect(ingest.writer(session.id).cursor).toBe(originalCursor);
    expect(store.getRun(run.id).native?.inputEntry?.seq).toBeLessThan(store.journal.locate(current, echo)!.identity);

    unblock();
    await inChildRead;
    append(file, human('while-reading-child', 'foreground is still readable'));
    await vi.waitFor(() => expect(store.journal.entity(current, `claude:${nativeId}:while-reading-child:0`)).toBeDefined(), { timeout: 3_000 });
    expect(ingest.writer(session.id).cursor).toBe(originalCursor);
    allowChild();
    await ingest.read(session.id);
    expect(decode(ingest.writer(session.id).cursor)?.s.metadata?.firstHuman).toBe('repeat');
    expect(servingKey(store.journal, session.id, 'main').scratch).toBe(false);
    expect(ingest.writer(session.id).generation).toBe(originalGeneration);
    expect(ingest.writer(session.id).subagents).toHaveLength(8);
    const position = store.getRun(run.id).native?.inputEntry;
    expect(position).toEqual(ingest.writer(session.id).inputPosition(run.id));
    expect(position?.seq).toBeLessThan(store.journal.locate(session.id, echo)!.identity);
    expect(store.journal.locate(session.id, inputMetaId(run.id))?.rev).toBe(1);
    expect((store.journal.entity(session.id, `claude:${nativeId}:pre-fence:0`)?.payload as { data: object }).data).not.toHaveProperty('commandId');

    await adapter.dispose(host, session.id);

    // Clear binds a new native file. An ingest reopened with the prior cursor rebuilds the
    // canonical history and retains the exact input position and one aggregate usage step.
    offInputs();
    ingest.close();
    const clear = store.acceptNativeRun(session.id, 'clear', input('/new'), { mode: 'agent' }, 0);
    const last = statSync(file);
    seedNativeRun(store, clear.id, ['queued'], {
      delivery: 'dispatching', backendId: 'claude', nativeSessionId: nativeId, slashCommand: true, renderedText: '/clear',
      nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: nativeId, offset: last.size, inode: last.ino }),
      timings: { dispatchAt: Date.now() },
    });
    store.updateSession(session.id, { nativeSessionId: nextNativeId, previousNativeSessionIds: [nativeId] });
    const next = join(projects, nextNativeId + '.jsonl');
    writeFileSync(next, '');
    append(next, { type: 'user', sessionId: nextNativeId, uuid: 'clear-row',
      message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-args></command-args>' } });
    const dispatchAt = store.getRun(clear.id).native!.timings!.dispatchAt;
    seedNativeRun(store, clear.id, ['dispatching'], { delivery: 'input_sent', timings: { dispatchAt, inputSentAt: Date.now() } }, { state: 'completed' });
    append(next, human('after-clear', 'repeat'));
    feed.close();
    stats.close();
    store.close();
    store = new Store(database);
    stats = new StatsLedger(store);
    host.journal = store.journal;
    host.stats = stats;
    ingest = openIngest();
    offInputs = journalSentInputs(store, ingest);
    cleanup.push(ingest.follow(session.id));
    await ingest.read(session.id);
    const prior = rowsOf(store.journal, session.id).find(row => row.nativeId === inputMetaId(run.id));
    const owned = rowsOf(store.journal, session.id).filter(row => row.kind === 'user_message_chunk'
      && (row.payload as { data: { commandId?: string } }).data.commandId === run.commandId);
    expect(owned).toHaveLength(1);
    expect(prior!.seq).toBeLessThan(owned[0]!.seq);
    const clearEcho = store.journal.locate(session.id, `claude:${nextNativeId}:clear-row:0`);
    expect(ingest.writer(session.id).inputPosition(clear.id)?.seq).toBeLessThan(clearEcho!.identity);
    expect(store.db.prepare('SELECT count(*) AS steps, sum(output_tokens) AS tokens FROM usage_steps').get()).toMatchObject({ steps: 1, tokens: 28 });
  });

  it.each(['matches', 'late match', 'mismatch'] as const)('releases both write leases when the composer %s', async mode => {
    vi.useFakeTimers();
    const lock = new SessionLock();
    const session = { id: 'work', nativeSessionId: nativeId, terminalId: 'tty' } as Session;
    const terminal = { id: 'tty', epoch: 1, state: 'running' } as TerminalInfo;
    const screen = () => ['─'.repeat(60), `❯ ${draft}`, '─'.repeat(60), '  normal mode'].join('\n');
    let draft = '';
    let leased = false;
    const keys = vi.fn(async () => undefined);
    const paste = vi.fn(async () => { draft = mode === 'matches' ? 'send me' : 'edited by someone else'; });
    const port = {
      get: async () => terminal,
      screen: async () => screen(),
      withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) => {
        expect(leased).toBe(false);
        leased = true;
        try { return await task({ screen: port.screen, keys, paste }); }
        finally { leased = false; }
      },
    };
    const host = {
      terminal: port, getSession: () => session,
      withSessionLock: <T>(id: string, task: () => T | Promise<T>) => lock.withSession(id, async () => task()),
    } as unknown as NativeBackendHost;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const composer = new ComposerDriver({ terminal: host.terminal, surfaceReader, sessionId: () => session.id, assertExpectedStop: async () => undefined });
    const logSubmitBlock = vi.fn();
    const sends = new ClaudeSends({
      composer, host, nativeSessionId: nativeId, transcript: {} as never, disposed: () => false, session: () => session, started: () => true,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' } }) as never, status: () => ({ phase: 'idle' }),
      terminalId: () => terminal.id, surfaceReader, blocksSend: () => false,
      inspect: (frame, info, options) => {
        const current = surfaceReader.resolve(frame, info, false, options?.expectedOwnedText);
        return inspectClaudeScreen(current.frame, info, () => false, false, current.reading);
      },
      observeSurface: () => undefined, logSurface: () => undefined, logSubmitBlock, recordReceiptOrphan: () => undefined,
      refreshTranscript: async () => undefined, locateTranscript: async () => undefined,
      schedulePolling: () => undefined, noteActivity: () => undefined, ownPublishedTurn: () => undefined, assertExpectedStop: async () => undefined,
      stopLateTurn: async () => undefined, untestedVersion: async () => 'unverified version', waitUntil: async () => false,
    });
    const fence = vi.fn(() => ({} as Run));
    const request: NativeBackendSendRequest = {
      session, project: {} as NativeBackendSendRequest['project'],
      profile: { id: 'local', name: 'Claude', backendId: 'claude', config: {} },
      input: input('send me'), commandId: 'command', runId: 'run', config: { mode: 'agent' }, commitDispatchFence: fence,
    };
    const sending = sends.send(request);
    const settled = sending.catch(error => error);
    await vi.advanceTimersByTimeAsync(2100);
    expect(fence).toHaveBeenCalledTimes(1);
    expect(paste).toHaveBeenCalledTimes(1);
    expect(leased).toBe(false);
    await lock.withSession(session.id, async () => {
      await host.terminal.withInteraction(terminal.id, async () => undefined);
    });
    if (mode === 'matches') {
      await expect(sending).resolves.toBeUndefined();
      expect(keys.mock.calls).toHaveLength(1);
      expect(logSubmitBlock).not.toHaveBeenCalled();
    } else if (mode === 'late match') {
      expect(keys).not.toHaveBeenCalled();
      expect(logSubmitBlock).toHaveBeenCalledExactlyOnceWith('wrapped_draft_mismatch', expect.anything(), expect.objectContaining({ draft: 'foreignDraft' }));
      draft = 'send me';
      await vi.advanceTimersByTimeAsync(600);
      await expect(sending).resolves.toBeUndefined();
      expect(keys.mock.calls).toHaveLength(1);
      expect(paste).toHaveBeenCalledTimes(1);
    } else {
      await vi.advanceTimersByTimeAsync(1000);
      expect(logSubmitBlock.mock.calls.map(([reason]) => reason)).toEqual(['wrapped_draft_mismatch']);
      draft = '';
      await vi.advanceTimersByTimeAsync(2000);
      await expect(settled).resolves.toMatchObject({ code: 'NATIVE_SEND_UNCONFIRMED' });
      expect(logSubmitBlock.mock.calls.map(([reason]) => reason)).toEqual(['wrapped_draft_mismatch', 'draft_empty']);
      expect(keys).not.toHaveBeenCalled();
      expect(paste).toHaveBeenCalledTimes(1);
    }
  });

  it('matches wrapped, collapsed multi-line, and image pastes while still rejecting mismatches', () => {
    const surfaceReader = new ClaudeSurfaceReader({} as never, () => false);
    const composer = new ComposerDriver({ terminal: {} as never, surfaceReader, sessionId: () => 'work', assertExpectedStop: async () => undefined });
    const terminal = { id: 'tty', epoch: 1 };
    const matches = (body: string, text: string) => composer.pasteBlock(surfaceFrameFromString(
      ['─'.repeat(60), `❯ ${body}`, '─'.repeat(60), '  normal mode'].join('\n'),
      { styleAvailable: false, terminalId: terminal.id, epoch: terminal.epoch },
    ), terminal, text) === undefined;
    const wrapped = 'a'.repeat(55) + ' ' + 'b'.repeat(55);
    expect(matches('a'.repeat(55) + '\n  ' + 'b'.repeat(55), wrapped)).toBe(true);
    const multiLine = 'line 1\nline 2\nline 3\nline 4';
    expect(matches('[Pasted text #1 +3 lines]', multiLine)).toBe(true);
    expect(matches('an edited draft [Pasted text #1 +3 lines]', multiLine)).toBe(false);
    expect(matches('[Pasted text #1 +2 lines]', multiLine)).toBe(false);
    expect(matches('[Image #1]', '/tmp/screenshot.png')).toBe(true);
    expect(matches('Compare this screen [Image #1]', 'Compare this screen\n/tmp/screenshot.png')).toBe(true);
    expect(matches('Compare this screen with your last answer [Image #1]', 'Compare this screen\n/tmp/screenshot.png')).toBe(false);
    expect(matches('[Pasted text #1 +3 lines]', 'send me')).toBe(false);
    expect(matches('sendme', 'send me')).toBe(false);
    expect(matches('send\n  me', 'send me')).toBe(false);
    // A dim prompt suggestion matching the message text is never mistaken for a pasted draft.
    const hintFrame = surfaceFrameFromString(
      ['─'.repeat(60), '❯ \x1b[2mpush 吧\x1b[0m', '─'.repeat(60), '  normal mode'].join('\n'),
      { styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 1, terminalId: terminal.id, epoch: terminal.epoch },
    );
    expect(composer.pasteBlock(hintFrame, terminal, 'push 吧')).toBe('draft_empty');
  });

  it('submits a prompt whose text matches Claude Code’s dim placeholder suggestion', async () => {
    vi.useFakeTimers();
    const lock = new SessionLock();
    const session = { id: 'work', nativeSessionId: nativeId, terminalId: 'tty' } as Session;
    const terminal = { id: 'tty', epoch: 1, state: 'running' } as TerminalInfo;
    let frameId = 0;
    let pasted = false;
    const keys = vi.fn(async () => undefined);
    const paste = vi.fn(async () => { pasted = true; });
    const surfaceFrame = async () => surfaceFrameFromString(
      ['─'.repeat(60), pasted ? '❯ push 吧' : '❯ \x1b[2mpush 吧\x1b[0m', '─'.repeat(60), '  normal mode'].join('\n'),
      {
        styleAvailable: true,
        cursorVisible: true,
        cursorX: pasted ? 9 : 2,
        cursorY: 1,
        terminalId: terminal.id,
        epoch: terminal.epoch,
        frameId: ++frameId,
      },
    );
    const port = {
      get: async () => terminal,
      surfaceFrame,
      withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) =>
        task({ screen: async () => undefined, surfaceFrame, keys, paste }),
    };
    const host = {
      terminal: port, getSession: () => session,
      withSessionLock: <T>(id: string, task: () => T | Promise<T>) => lock.withSession(id, async () => task()),
    } as unknown as NativeBackendHost;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const composer = new ComposerDriver({ terminal: host.terminal, surfaceReader, sessionId: () => session.id, assertExpectedStop: async () => undefined });
    const logSubmitBlock = vi.fn();
    const sends = new ClaudeSends({
      composer, host, nativeSessionId: nativeId, transcript: {} as never, disposed: () => false, session: () => session, started: () => true,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' } }) as never, status: () => ({ phase: 'idle' }),
      terminalId: () => terminal.id, surfaceReader, blocksSend: () => false,
      inspect: (frame, info, options) => {
        const current = surfaceReader.resolve(frame, info, false, options?.expectedOwnedText);
        return inspectClaudeScreen(current.frame, info, () => false, false, current.reading);
      },
      observeSurface: () => undefined, logSurface: () => undefined, logSubmitBlock, recordReceiptOrphan: () => undefined,
      refreshTranscript: async () => undefined, locateTranscript: async () => undefined,
      schedulePolling: () => undefined, noteActivity: () => undefined, ownPublishedTurn: () => undefined, assertExpectedStop: async () => undefined,
      stopLateTurn: async () => undefined, untestedVersion: async () => undefined, waitUntil: async () => false,
    });
    const request: NativeBackendSendRequest = {
      session, project: {} as NativeBackendSendRequest['project'],
      profile: { id: 'local', name: 'Claude', backendId: 'claude', config: {} },
      input: input('push 吧'), commandId: 'command', runId: 'run', config: { mode: 'agent' }, commitDispatchFence: vi.fn(() => ({} as Run)),
    };
    const sending = sends.send(request);
    await vi.advanceTimersByTimeAsync(200);
    await expect(sending).resolves.toBeUndefined();
    expect(paste).toHaveBeenCalledTimes(1);
    expect(keys).toHaveBeenCalledExactlyOnceWith(['Enter']);
    expect(logSubmitBlock).not.toHaveBeenCalled();
  });

  it('submits `!` bash commands after Claude enters bash mode while still blocking pre-existing `!` mode', async () => {
    vi.useFakeTimers();
    const lock = new SessionLock();
    const session = { id: 'work', nativeSessionId: nativeId, terminalId: 'tty' } as Session;
    const terminal = { id: 'tty', epoch: 1, state: 'running' } as TerminalInfo;
    let prompt = '❯ ';
    const keys = vi.fn(async () => undefined);
    const paste = vi.fn(async (text: string) => {
      prompt = text.startsWith('!') ? `! ${text.slice(1)}` : `❯ ${text}`;
    });
    const screen = () => ['─'.repeat(60), prompt, '─'.repeat(60), '  normal mode'].join('\n');
    const port = {
      get: async () => terminal,
      screen: async () => screen(),
      withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) =>
        task({ screen: port.screen, keys, paste }),
    };
    const host = {
      terminal: port, getSession: () => session,
      withSessionLock: <T>(id: string, task: () => T | Promise<T>) => lock.withSession(id, async () => task()),
    } as unknown as NativeBackendHost;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const composer = new ComposerDriver({ terminal: host.terminal, surfaceReader, sessionId: () => session.id, assertExpectedStop: async () => undefined });
    const sends = new ClaudeSends({
      composer, host, nativeSessionId: nativeId, transcript: {} as never, disposed: () => false, session: () => session, started: () => true,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' } }) as never, status: () => ({ phase: 'idle' }),
      terminalId: () => terminal.id, surfaceReader, blocksSend: () => false,
      inspect: (frame, info, options) => {
        const current = surfaceReader.resolve(frame, info, false, options?.expectedOwnedText);
        return inspectClaudeScreen(current.frame, info, () => false, false, current.reading);
      },
      observeSurface: () => undefined, logSurface: () => undefined, logSubmitBlock: () => undefined, recordReceiptOrphan: () => undefined,
      refreshTranscript: async () => undefined, locateTranscript: async () => undefined,
      schedulePolling: () => undefined, noteActivity: () => undefined, ownPublishedTurn: () => undefined, assertExpectedStop: async () => undefined,
      stopLateTurn: async () => undefined, untestedVersion: async () => 'unverified version', waitUntil: async () => false,
    });
    const sendText = (text: string) => sends.send({
      session, project: {} as NativeBackendSendRequest['project'],
      profile: { id: 'local', name: 'Claude', backendId: 'claude', config: {} },
      input: input(text), commandId: `cmd-${text}`, runId: `run-${text}`, config: { mode: 'agent' },
      commitDispatchFence: () => ({} as Run),
    });

    // `!ls` and `! ls` (preserving the space after `!`) both pass pasteBlock and enterBlock.
    for (const cmd of ['!ls', '! ls']) {
      prompt = '❯ ';
      const p = sendText(cmd);
      await vi.advanceTimersByTimeAsync(200);
      await expect(p).resolves.toBeUndefined();
    }
    expect(keys).toHaveBeenCalledTimes(2);

    // A user-initiated `!` prompt present before sending is still blocked at the pre-paste gate.
    prompt = '! ';
    await expect(sendText('hello')).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    await expect(sendText('!ls')).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(keys).toHaveBeenCalledTimes(2);
  });

  it('never leaves a stale busy surface after an in-flight watchSurface push or queued message', async () => {
    const session = { id: 'session-compact-watch', projectId: 'project-1', kind: 'native', backendId: 'claude', terminalId: 'term-compact', nativeSessionId: nativeId, configPending: false } as Session;
    const terminal: TerminalInfo = { id: 'term-compact', projectId: 'project-1', sessionId: session.id, title: 'Claude', kind: 'native', state: 'running', persistent: true, epoch: 3, cols: 80, rows: 24, createdAt: '' };
    const rule = '─'.repeat(80);
    const makeFrame = (statusLine: string, frameId: number) => surfaceFrameFromString(
      `${statusLine}\n${rule}\n❯ \n${rule}\n  bypass permissions`,
      { terminalId: terminal.id, paneId: 'mux:term-compact', epoch: terminal.epoch, frameId, capturedAt: Date.now(), cols: 80, rows: 5, cursorVisible: true, cursorX: 2, cursorY: 2, styleAvailable: true },
    );

    let frameSeq = 0;
    let currentStatus = '✽ Compacting conversation… (10s)';
    let releaseFirstCapture: (() => void) | undefined;
    let firstCaptureBlocked = true;
    const watchListeners = new Set<(frame: ReturnType<typeof makeFrame>) => void>();
    const captureFreshFlags: boolean[] = [];

    const host = {
      getSession: () => session,
      terminal: {
        get: async () => terminal,
        surfaceFrame: async (_id: string, opts?: { fresh?: boolean }) => {
          captureFreshFlags.push(Boolean(opts?.fresh));
          const snapshot = currentStatus;
          if (firstCaptureBlocked) {
            firstCaptureBlocked = false;
            await new Promise<void>(resolve => { releaseFirstCapture = resolve; });
          }
          return makeFrame(snapshot, ++frameSeq);
        },
        watchSurface: (_id: string, listener: (frame: ReturnType<typeof makeFrame>) => void) => {
          watchListeners.add(listener);
          return () => { watchListeners.delete(listener); };
        },
        supportsSurfaceWatch: () => true,
      },
    } as unknown as NativeBackendHost;

    let observedSurface: ClaudeScreenState | undefined;
    let queuedRun = false;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const watch = new ClaudeScreenWatch({
      binding: { terminalId: terminal.id, terminalExited: false, started: true, isLive: () => true, refreshTerminalStatus: async () => undefined, applyPendingConfig: async () => undefined } as never,
      composer: {} as never,
      host,
      interactions: { hasPending: () => false, hasUndelivered: () => false, hasDelivered: () => false, delivered: () => [] } as never,
      nativeSessionId: nativeId,
      reads: { refreshTranscript: async () => undefined, activities: () => [], openToolUses: () => [], tailPosition: undefined, hasTurnOutput: () => false } as never,
      sends: { activeWebTurn: undefined, pendingSend: undefined } as never,
      stops: { interrupting: false, stopping: false } as never,
      surfaceReader,
      transcript: { openToolUses: () => [], activities: () => [] } as never,
      listeners: new Set([() => undefined]),
      disposed: () => false,
      monitorStarted: () => true,
      hasQueuedRun: () => queuedRun,
      hookTurn: () => undefined,
      journalTurn: () => undefined,
      nativeTurn: () => undefined,
      turnSeq: () => 1,
      screenAttention: () => false,
      session: () => session,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' }, background: [] }),
      surface: () => observedSurface,
      status: () => ({ phase: 'idle' }),
      checkSilence: () => undefined,
      dispatchSignal: () => ({ state: { process: 'alive', mainTurn: { kind: 'idle' } } }),
      mainTurnConverged: () => undefined,
      observeSurface: surface => { observedSurface = surface; },
      recordUnknown: () => undefined,
      screenConvergenceSupported: async () => true,
      setScreenAttention: () => undefined,
      setStatus: () => undefined,
    });
    cleanup.push(() => watch.dispose());

    // 1. Start polling so watchSurface subscribes, and start an in-flight refreshScreenState() capture for busy frame #1.
    watch.schedulePolling();
    expect(watchListeners.size).toBe(1);
    const push = () => { for (const fn of watchListeners) fn(makeFrame(currentStatus, frameSeq + 1)); };
    void watch.refreshScreenState();
    await vi.waitFor(() => expect(releaseFirstCapture).toBeDefined());
    expect(watch.screenDialogTask).toBeDefined();

    // 2. While frame #1's refreshScreenState() is still in flight, /compact finishes and pushes the final idle frame.
    currentStatus = '✻ Worked for 1m 30s · done 1:15 PM';
    push();
    releaseFirstCapture!();
    await vi.waitFor(() => expect(observedSurface?.foreground).toBe('ready'));
    expect(captureFreshFlags.at(-1)).toBe(true);

    // 3. `wakeForDispatchHold()` preserves in-progress `mainTurnScreen` convergence and immediately refreshes
    // once watch pushes are stale instead of letting a stale busy surface wedge queued messages.
    const internal = watch as unknown as { mainTurnScreen?: unknown; lastWatchPushAt: number };
    internal.mainTurnScreen = { key: 'open-turn', since: Date.now() - 5_000, reads: 2, frameId: 2 };
    internal.lastWatchPushAt = Date.now() - 1_000;
    observedSurface = { ...observedSurface!, foreground: 'busy' };
    queuedRun = true;
    watch.wakeForDispatchHold();
    expect(internal.mainTurnScreen).toBeDefined();
    await vi.waitFor(() => expect(observedSurface?.foreground).toBe('ready'));

    // 4. Even without wakeForDispatchHold() or any further watchSurface push, the 750 ms heartbeat
    // still refreshes a stale non-ready surface (e.g. foreground: 'busy' or draft: true) back to ready.
    observedSurface = { ...observedSurface!, foreground: 'busy' };
    queuedRun = false;
    await vi.waitFor(() => expect(observedSurface?.foreground).toBe('ready'), { timeout: 2_000 });
  });

  it('consumes pushed watchSurface frames directly with zero capture RPCs and ignores stale frameIds', async () => {
    const session = { id: 'session-direct-push', projectId: 'project-1', kind: 'native', backendId: 'claude', terminalId: 'term-push', nativeSessionId: nativeId, configPending: false } as Session;
    const terminal: TerminalInfo = { id: 'term-push', projectId: 'project-1', sessionId: session.id, title: 'Claude', kind: 'native', state: 'running', persistent: true, epoch: 2, cols: 80, rows: 24, createdAt: '' };
    const rule = '─'.repeat(80);
    const makeFrame = (statusLine: string, frameId: number) => surfaceFrameFromString(
      `${statusLine}\n${rule}\n❯ \n${rule}\n  bypass permissions`,
      { terminalId: terminal.id, paneId: 'mux:term-push', epoch: terminal.epoch, frameId, capturedAt: Date.now(), cols: 80, rows: 5, cursorVisible: true, cursorX: 2, cursorY: 2, styleAvailable: true },
    );

    const surfaceFrame = vi.fn(async () => makeFrame('✻ Worked for 1s · done 1:00 PM', 99));
    const watchListeners = new Set<(frame: ReturnType<typeof makeFrame>) => void>();
    const watchOpts: unknown[] = [];
    const host = {
      getSession: () => session,
      terminal: {
        get: async () => terminal,
        surfaceFrame,
        watchSurface: (_id: string, listener: (frame: ReturnType<typeof makeFrame>) => void, opts?: unknown) => {
          watchOpts.push(opts);
          watchListeners.add(listener);
          return () => { watchListeners.delete(listener); };
        },
        supportsSurfaceWatch: () => true,
      },
    } as unknown as NativeBackendHost;

    let observedSurface: ClaudeScreenState | undefined;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const watch = new ClaudeScreenWatch({
      binding: { terminalId: terminal.id, terminalExited: false, started: true, isLive: () => true, refreshTerminalStatus: async () => undefined, applyPendingConfig: async () => undefined } as never,
      composer: {} as never,
      host,
      interactions: { hasPending: () => false, hasUndelivered: () => false, hasDelivered: () => false, delivered: () => [] } as never,
      nativeSessionId: nativeId,
      reads: { refreshTranscript: async () => undefined, activities: () => [], openToolUses: () => [], tailPosition: undefined, hasTurnOutput: () => false } as never,
      sends: { activeWebTurn: undefined, pendingSend: undefined } as never,
      stops: { interrupting: false, stopping: false } as never,
      surfaceReader,
      transcript: { openToolUses: () => [], activities: () => [] } as never,
      listeners: new Set([() => undefined]),
      disposed: () => false,
      monitorStarted: () => true,
      hasQueuedRun: () => false,
      hookTurn: () => undefined,
      journalTurn: () => undefined,
      nativeTurn: () => undefined,
      turnSeq: () => 1,
      screenAttention: () => false,
      session: () => session,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' }, background: [] }),
      surface: () => observedSurface,
      status: () => ({ phase: 'idle' }),
      checkSilence: () => undefined,
      dispatchSignal: () => ({ state: { process: 'alive', mainTurn: { kind: 'idle' } } }),
      mainTurnConverged: () => undefined,
      observeSurface: surface => { observedSurface = surface; },
      recordUnknown: () => undefined,
      screenConvergenceSupported: async () => true,
      setScreenAttention: () => undefined,
      setStatus: () => undefined,
    });
    cleanup.push(() => watch.dispose());

    watch.schedulePolling();
    // Steady-state screen watch stays full-viewport (no watchRowsFromBottom restriction).
    expect(watchOpts[0]).not.toHaveProperty('watchRowsFromBottom');

    const push = (statusLine: string, frameId: number) => {
      for (const fn of watchListeners) fn(makeFrame(statusLine, frameId));
    };
    push('✽ Noodling… (2s)', 10);
    await vi.waitFor(() => expect(observedSurface?.foreground).toBe('busy'));
    push('✻ Worked for 2s · done 1:01 PM', 11);
    await vi.waitFor(() => expect(observedSurface?.foreground).toBe('ready'));
    // Out-of-order stale frameId is ignored without regressing state or invoking surfaceFrame.
    push('✽ Noodling… (2s)', 10);
    await Promise.resolve();
    expect(observedSurface?.foreground).toBe('ready');
    expect(surfaceFrame).not.toHaveBeenCalled();
  });

  it('guards paste and Enter with bracketedPaste/surfaceEpoch, anchors to writeReceipt, and retries once on SURFACE_EPOCH_MISMATCH', async () => {
    vi.useFakeTimers();
    const lock = new SessionLock();
    const session = { id: 'work-guarded', nativeSessionId: nativeId, terminalId: 'tty-guarded' } as Session;
    const terminal = { id: 'tty-guarded', epoch: 1, state: 'running' } as TerminalInfo;
    let frameId = 0;
    let rev = 10;
    let surfaceEpoch = 7;
    let draft = '';
    const watchOpts: unknown[] = [];
    const wakeListeners = new Set<(frame: ReturnType<typeof buildFrame>) => void>();
    const buildFrame = () => ({
      ...surfaceFrameFromString(
        ['─'.repeat(60), `❯ ${draft}`, '─'.repeat(60), '  normal mode'].join('\n'),
        { styleAvailable: true, cursorVisible: true, cursorX: 2 + draft.length, cursorY: 1, terminalId: terminal.id, epoch: terminal.epoch, frameId: ++frameId },
      ),
      outputRevision: rev,
      surfaceEpoch,
      modes: { bracketedPaste: true, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
    });
    const notifyWatch = () => { const f = buildFrame(); for (const fn of wakeListeners) fn(f); };
    const writePaste = vi.fn(async (text: string) => {
      // Simulate paste text appearing on a stale rev first, then advancing rev after receipt.
      draft = text;
      setTimeout(() => { rev = 11; notifyWatch(); }, 15);
      return { outputRevision: 10, surfaceEpoch };
    });
    let enterAttempts = 0;
    const writeKeys = vi.fn(async (_keys: string[], opts?: { expectSurfaceEpoch?: number }) => {
      enterAttempts += 1;
      if (enterAttempts === 1) {
        surfaceEpoch = 8;
        rev = 12;
        throw Object.assign(new Error('Surface epoch changed'), { code: 'SURFACE_EPOCH_MISMATCH' });
      }
      expect(opts).toEqual({ expectSurfaceEpoch: 8 });
      return { outputRevision: rev, surfaceEpoch };
    });
    const port = {
      get: async () => terminal,
      surfaceFrame: async () => buildFrame(),
      supportsSurfaceWatch: () => true,
      watchSurface: (_id: string, listener: (frame: ReturnType<typeof buildFrame>) => void, opts?: unknown) => {
        watchOpts.push(opts);
        wakeListeners.add(listener);
        return () => { wakeListeners.delete(listener); };
      },
      withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) =>
        task({ screen: async () => undefined, surfaceFrame: async () => buildFrame(), keys: async () => undefined, paste: async () => undefined, writeKeys, writePaste }),
    };
    const host = {
      terminal: port, getSession: () => session,
      withSessionLock: <T>(id: string, task: () => T | Promise<T>) => lock.withSession(id, async () => task()),
    } as unknown as NativeBackendHost;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => false);
    const composer = new ComposerDriver({ terminal: host.terminal, surfaceReader, sessionId: () => session.id, assertExpectedStop: async () => undefined });
    const sends = new ClaudeSends({
      composer, host, nativeSessionId: nativeId, transcript: {} as never, disposed: () => false, session: () => session, started: () => true,
      state: () => ({ process: 'alive', mainTurn: { kind: 'idle' } }) as never, status: () => ({ phase: 'idle' }),
      terminalId: () => terminal.id, surfaceReader, blocksSend: () => false,
      inspect: (frame, info, options) => {
        const current = surfaceReader.resolve(frame, info, false, options?.expectedOwnedText);
        return inspectClaudeScreen(current.frame, info, () => false, false, current.reading);
      },
      observeSurface: () => undefined, logSurface: () => undefined, logSubmitBlock: () => undefined, recordReceiptOrphan: () => undefined,
      refreshTranscript: async () => undefined, locateTranscript: async () => undefined,
      schedulePolling: () => undefined, noteActivity: () => undefined, ownPublishedTurn: () => undefined, assertExpectedStop: async () => undefined,
      stopLateTurn: async () => undefined, untestedVersion: async () => undefined, waitUntil: async () => false,
    });

    const sending = sends.send({
      session, project: {} as NativeBackendSendRequest['project'],
      profile: { id: 'local', name: 'Claude', backendId: 'claude', config: {} },
      input: input('guarded hello'), commandId: 'cmd-g', runId: 'run-g', config: { mode: 'agent' }, commitDispatchFence: () => ({} as Run),
    });
    // At t=5ms rev is still 10 (<= pasteReceipt.outputRevision), so Enter must not have fired yet.
    await vi.advanceTimersByTimeAsync(5);
    expect(writePaste).toHaveBeenCalledExactlyOnceWith('guarded hello', false, { requireBracketedPaste: true, expectSurfaceEpoch: 7 });
    expect(writeKeys).not.toHaveBeenCalled();
    expect(watchOpts[0]).toMatchObject({ watchRowsFromBottom: 18 });

    // Once rev advances to 11, first Enter hits SURFACE_EPOCH_MISMATCH (7 -> 8) and retries cleanly on epoch 8.
    await vi.advanceTimersByTimeAsync(150);
    await expect(sending).resolves.toBeUndefined();
    expect(writeKeys).toHaveBeenCalledTimes(2);
    expect(writeKeys.mock.calls[0]).toEqual([['Enter'], { expectSurfaceEpoch: 7 }]);
    expect(writeKeys.mock.calls[1]).toEqual([['Enter'], { expectSurfaceEpoch: 8 }]);

    // CLAUDE_DRAFT_CODEC normalizes tabs/trailing newlines and matches chips & bash `!` drafts.
    expect(CLAUDE_DRAFT_CODEC.normalize!('a\tb\r\n')).toBe('a    b');
    const bashFrame = surfaceFrameFromString(['─'.repeat(60), '! ls', '─'.repeat(60), '  normal mode'].join('\n'), { styleAvailable: false, terminalId: 'tty', epoch: 1 });
    const bashReading = surfaceReader.resolve(bashFrame, { id: 'tty', epoch: 1 }, false, '!ls').reading;
    expect(CLAUDE_DRAFT_CODEC.matchCustom!(bashFrame, bashReading, '!ls')).toBe(true);
  });

  it('wakes stopLateTurn on watchSurface push and guards stop keys with expectSurfaceEpoch', async () => {
    const session = { id: 'work-stop', projectId: 'project-1', nativeSessionId: nativeId, terminalId: 'tty-stop' } as Session;
    const terminal = { id: 'tty-stop', projectId: 'project-1', sessionId: session.id, kind: 'native', epoch: 2, state: 'running' } as TerminalInfo;
    let busy = false;
    let frameId = 0;
    const wakeListeners = new Set<(frame: ReturnType<typeof makeFrame>) => void>();
    const makeFrame = () => ({
      ...surfaceFrameFromString(
        [busy ? '✽ Noodling… (1s)' : '✻ Worked for 1s · done 1:00 PM', '─'.repeat(60), '❯ ', '─'.repeat(60), '  normal mode'].join('\n'),
        { styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 2, terminalId: terminal.id, epoch: terminal.epoch, frameId: ++frameId },
      ),
      surfaceEpoch: 14,
    });
    const writeKeys = vi.fn(async () => ({ outputRevision: 5, surfaceEpoch: 14 }));
    const port = {
      get: async () => terminal,
      surfaceFrame: async () => makeFrame(),
      supportsSurfaceWatch: () => true,
      watchSurface: (_id: string, listener: (frame: ReturnType<typeof makeFrame>) => void) => {
        wakeListeners.add(listener);
        return () => { wakeListeners.delete(listener); };
      },
      withInteraction: async <T>(_id: string, task: (control: TerminalInteractionControl) => Promise<T>) =>
        task({ screen: async () => undefined, surfaceFrame: async () => makeFrame(), keys: async () => undefined, paste: async () => undefined, writeKeys }),
    };
    const host = {
      terminal: port, getSession: () => session,
      withSessionLock: async <T>(_id: string, task: () => Promise<T>) => task(),
    } as unknown as NativeBackendHost;
    const surfaceReader = new ClaudeSurfaceReader(host.terminal, () => true);
    const composer = new ComposerDriver({ terminal: host.terminal, surfaceReader, sessionId: () => session.id, assertExpectedStop: async () => undefined });
    let ended = false;
    const stops = new ClaudeStops({
      composer, host, interactions: { hasPending: () => false, cancelPending: () => undefined } as never,
      nativeSessionId: nativeId, sends: { clearOwnInput: async () => undefined, restoredInput: () => undefined } as never,
      statusWaiters: new Set(), steering: { reject: () => undefined } as never,
      transcript: { hasTurnOutput: () => false, endStatus: () => (ended ? 'cancelled' : undefined) } as never,
      surfaceReader,
      inspect: (frame, info) => {
        const current = surfaceReader.resolve(frame, info, false);
        return inspectClaudeScreen(current.frame, info, () => false, false, current.reading);
      },
      lastActivityAt: () => 0, nativeTurn: () => ({ nativeSessionId: nativeId, turnId: 'p1' }), outputPromptId: () => undefined,
      journalTurn: () => ({ turnId: 'p1', promptId: 'p1' }), hookTurn: () => ({ promptId: 'p1' }),
      hookEnd: () => undefined, probeMainTurn: async () => undefined, screenAttention: () => false,
      session: () => session,
      state: () => ({ process: 'alive', mainTurn: { kind: 'running', promptId: 'p1' }, background: [] }) as never,
      status: () => ({ phase: 'busy' }), terminalExited: () => false, terminalId: () => terminal.id,
      turnSeq: () => 1, refreshTerminalStatus: async () => undefined,
      refreshTranscript: async () => { if (writeKeys.mock.calls.length > 0) ended = true; },
      logSurface: () => undefined, restorePublishedTurn: () => undefined, setStatus: () => undefined,
      untestedVersion: async () => undefined, waitUntil: async () => true, withdrawPublishedTurn: () => undefined,
    });

    const started = Date.now();
    const stopPromise = stops.stopLateTurn('p1');
    await vi.waitFor(() => expect(wakeListeners.size).toBe(1));
    busy = true;
    for (const fn of wakeListeners) fn(makeFrame());
    await stopPromise;
    expect(Date.now() - started).toBeLessThan(200);
    expect(writeKeys).toHaveBeenCalledExactlyOnceWith(['Escape'], { expectSurfaceEpoch: 14 });
  });
});
