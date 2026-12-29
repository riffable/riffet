import { surfaceFrameFromString, UNKNOWN_ESCALATION_MS } from '@riffet/plugin-api/kit';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalMode, NativeStatus } from '@contracts';
import type { AgentHost, AgentLaunchSpec, AgentSessionView, AgentTerminalView } from '@riffet/plugin-api/experimental/agent';
import { resolveCursorLaunchProfile } from '../cli-driver.js';
import { cursorPort } from '../host-port.js';
import { FakeHost } from '../testing/fake-host.js';
import { adoptableApproval, approvalFromFooter, configureGate, NativeService, Transcript, type SettledCursorTurn } from './service.js';
import type { CursorLiveStep } from './live.js';
import type { CursorTurnEvidence } from './turn-evidence.js';
import { Watch } from './watch.js';

/** A footer the CLI painted: prompt bar above the model/context/permission line above the workspace. */
const idleScreen = [
  '  → Add a follow-up',
  '  Claude Opus 5.5 300K High · 7.4%       Auto Review',
  '  /srv/home/alice/project · main',
].join('\n');

const busyScreen = [
  '  Working…  ctrl+c to stop',
  '  → Add a follow-up',
  '  Claude Opus 5.5 300K High · 7.4%       Run Everything',
  '  /srv/home/alice/project · main',
].join('\n');

/** A dialog owns the pane: the footer is still painted, the prompt bar is not. */
const dialogScreen = [
  '  Do you want to run `rm -rf build`?',
  '  Claude Opus 5.5 300K High · 7.4%       Run Everything',
  '  /srv/home/alice/project · main',
].join('\n');

/** Idle, and the footer names the mode the switch asked for: the CLI is the authority on it. */
const idleRunEverythingScreen = [
  '  → Add a follow-up',
  '  Claude Opus 5.5 300K High · 7.4%       Run Everything',
  '  /srv/home/alice/project · main',
].join('\n');

/** Boot: no footer yet, which the parser reports as an unparsable pane. */
const bootingScreen = '  Starting cursor-agent…';

describe('approvalFromFooter', () => {
  it('reads the CLI default when a painted footer names no permission', () => {
    expect(approvalFromFooter(undefined)).toBe('allowlist');
    expect(approvalFromFooter('')).toBe('allowlist');
  });

  it('reads auto review however the CLI spells it', () => {
    expect(approvalFromFooter('Auto Review')).toBe('auto-review');
    expect(approvalFromFooter('auto-review')).toBe('auto-review');
  });

  it('reads the run-everything family as unrestricted', () => {
    for (const label of ['Run Everything', 'run everything', 'Unrestricted', 'YOLO']) {
      expect(approvalFromFooter(label)).toBe('unrestricted');
    }
  });

  it('reports an unknown label as unrecognised instead of guessing allowlist', () => {
    expect(approvalFromFooter('Supervised')).toBeUndefined();
  });
});

describe('adoptableApproval', () => {
  it('adopts what a footer painted by this tick names', () => {
    expect(adoptableApproval(true, 'Run Everything')).toBe('unrestricted');
    expect(adoptableApproval(true, undefined)).toBe('allowlist');
  });

  it('never writes back the cached fallback a footer-less tick keeps for the UI', () => {
    // This is the restart window: `watch.status.approval` still holds the pre-switch value because
    // a restart drops chat/transcript/booted state, not status. Persisting it would silently undo
    // the switch that was just applied to the launch flags.
    expect(adoptableApproval(false, 'Run Everything')).toBeUndefined();
    expect(adoptableApproval(false, undefined)).toBeUndefined();
  });

  it('does not adopt an unknown label even from a painted footer', () => {
    expect(adoptableApproval(true, 'Supervised')).toBeUndefined();
  });
});

describe('configureGate', () => {
  it('believes the in-memory phase when it knows something', () => {
    expect(configureGate({ phase: 'busy' })).toBe('busy');
    expect(configureGate({ phase: 'attention' })).toBe('attention');
    expect(configureGate({ phase: 'starting' })).toBe('starting');
    // A screen is only consulted about a memory that has nothing to say.
    expect(configureGate({ phase: 'busy', screenPhase: 'idle' })).toBe('busy');
    expect(configureGate({ phase: 'starting', screenPhase: 'idle' })).toBe('starting');
  });

  it('lets a known-idle CLI through without re-reading the pane', () => {
    expect(configureGate({ phase: 'idle' })).toBe('proceed');
    expect(configureGate({ phase: 'idle', screenPhase: 'busy' })).toBe('proceed');
  });

  it('reads the screen when the memory is blank, because offline is ignorance not idleness', () => {
    expect(configureGate({ phase: 'offline', screenPhase: 'idle' })).toBe('proceed');
    expect(configureGate({ phase: 'offline', screenPhase: 'busy' })).toBe('busy');
    expect(configureGate({ phase: 'offline', screenPhase: 'attention' })).toBe('attention');
    expect(configureGate({ phase: 'offline', screenPhase: 'starting' })).toBe('starting');
  });

  it('refuses when no screen answered at all', () => {
    expect(configureGate({ phase: 'offline' })).toBe('unreadable');
    expect(configureGate({ phase: 'offline', screenPhase: 'offline' })).toBe('unreadable');
  });
});

/** The flags of a launch, without the `--resume <chat>` the runtime puts first: what these tests pin. */
const flagsOf = ({ spec }: { spec: AgentLaunchSpec }): string[] => { const args = spec.args; return args[0] === '--resume' ? args.slice(2) : args; };

function fakeSession(overrides: Partial<AgentSessionView> = {}): AgentSessionView {
  return {
    id: 'session-1', projectId: 'project-1', title: 'Conversation',
    state: 'running', model: 'gpt-5', mode: 'agent', approval: 'allowlist',
    terminalId: 'terminal-1', nativeSessionId: '29846c62-123d-4c49-bddc-7da93361b97a',
    ...overrides,
  };
}

const project = { id: 'project-1', name: 'Project', cwd: '/srv/home/alice/project' };

const terminalRecord = (id: string, epoch = 1): AgentTerminalView => ({
  id, projectId: 'project-1', title: 't', kind: 'cursor', epoch, state: 'running', persistent: true, cols: 80, rows: 24, createdAt: '2026-01-01T00:00:00.000Z',
});

/** A run the dispatcher has taken ownership of: it left the queue, so the pane is no longer free to relaunch. */
const sentRun = { id: 'run-1', sessionId: 'session-1', commandId: 'command-1', state: 'running', delivery: 'input_sent' };

/**
 * A host with one mutable session record and a screen the test can repaint, so a subscription can
 * watch the conversation the way the browser does and a switch can land between two ticks.
 */
function watchHarness(initialScreen: string | undefined, report?: NonNullable<AgentHost['reportSurfaceDrift']>) {
  const screens: { value: string | undefined; afterLaunch?: string } = { value: initialScreen };
  const host = new FakeHost({ sessions: [fakeSession({ nativeSessionId: undefined })], projects: [project], terminals: [terminalRecord('terminal-1')] });
  if (report) Object.assign(host, { reportSurfaceDrift: report });
  host.screen = () => screens.value;
  host.onLaunch = () => {
    if (screens.afterLaunch !== undefined) screens.value = screens.afterLaunch;
    return { id: 'terminal-2', epoch: 2 };
  };
  const lockGate = { get hold() { return host.lockGate; }, set hold(value: Promise<void> | undefined) { host.lockGate = value; } };
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', pollMs: 25 });
  services.push(service);
  return { host, service, session: () => host.sessions.get('session-1')!, screens, stopped: host.stopped, created: host.launched, inFlight: host.unfinished, locks: host.locked, lockGate };
}

/**
 * The watch's first tick is fire-and-forget and `snapshot` coalesces onto it without awaiting, so
 * wait for the status a completed tick publishes instead of assuming one has finished.
 */
async function settle(service: NativeService, sessionId: string, ready: (phase: NativeStatus['phase']) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (ready(service.status(sessionId).phase)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`native status never settled, still ${service.status(sessionId).phase}`);
}

async function until(check: () => boolean, description: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/**
 * A NativeService with no watch at all — the state the audit called out. `status()` therefore
 * answers `offline` exactly as it does in production before a browser subscribes.
 */
function harness(screen: string | undefined) {
  const session = fakeSession();
  const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1')], screen });
  host.onLaunch = () => ({ id: 'terminal-2' });
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent' });
  services.push(service);
  return { service, session, host, stopped: host.stopped, created: host.launched, updates: host.updates };
}

const services: NativeService[] = [];
afterEach(() => { while (services.length) services.pop()!.closeAll(); });

// The launcher resolves against the machine's PATH, where cursor-agent may run Grok Build and swap in other flags.
beforeEach(() => { vi.stubEnv('PATH', ''); vi.stubEnv('HOME', join(tmpdir(), 'riffet-test-no-home')); });
afterEach(() => { vi.unstubAllEnvs(); });

it('waits for a continuously idle Cursor prompt before settling the same turn', async () => {
  const { service, session, host } = harness(busyScreen);
  const watch = new Watch(session.id);
  const chat = new Transcript(session.nativeSessionId!, '/tmp/riffet-test-unused/store.db', session.id);
  chat.status = 'ok';
  chat.rootId = 'root';
  chat.events = [{ type: 'agent_thought_chunk', nativeId: 'thought', sessionId: session.id, sequence: 1, data: {}, createdAt: '' }];
  const turn = vi.spyOn(chat, 'turnId').mockReturnValue('generation');
  watch.chat = chat;
  const answered = vi.fn<(_session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean) => void>();
  let stoppedTurn: string | undefined;
  service.useTurnObserver({
    answered, activeTurn: () => undefined, offline: vi.fn(),
    recordedOutcome: (_sessionId, target) => target.turnId === stoppedTurn ? 'cancelled' : undefined,
  });
  const poll = (clock: number) => {
    vi.setSystemTime(new Date(clock));
    return (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await poll(1000);
    await poll(5000);
    expect(answered).not.toHaveBeenCalled();

    host.screen = idleScreen;
    await poll(5100);
    host.screen = dialogScreen;
    await poll(8000);
    host.screen = idleScreen;
    await poll(8100);
    await poll(11099);
    expect(answered).not.toHaveBeenCalled();
    await poll(11100);
    expect(answered).toHaveBeenCalledTimes(1);
    const [_, answer, stillIdle] = answered.mock.calls[0]!;
    expect(answer).toMatchObject({ turnId: 'generation', rootId: 'root' });
    expect(stillIdle()).toBe(true);

    host.screen = `${idleScreen}\n  Error: gateway timeout`;
    await poll(11200);
    await poll(14200);
    const [, failed, stillFailed] = answered.mock.calls[1]!;
    expect(failed).toMatchObject({ turnId: 'generation', error: 'gateway timeout' });
    expect(stillFailed()).toBe(true);

    chat.rootId = 'successor-root';
    turn.mockReturnValue('successor');
    expect(stillFailed()).toBe(false);
    // The old error line stayed visible while the successor's busy frames went unsampled.
    await poll(14300);
    await poll(17300);
    expect(answered.mock.calls[2]?.[1]).toMatchObject({ turnId: 'successor', rootId: 'successor-root', error: undefined });

    host.screen = idleScreen;
    chat.rootId = 'incomplete-tool-root';
    chat.lastActivityAt = 17400;
    vi.spyOn(chat, 'answered').mockReturnValue(false);
    vi.spyOn(chat, 'awaitingReply').mockReturnValue(true);
    stoppedTurn = 'generation';
    await poll(17400);
    await poll(20400);
    expect(answered).toHaveBeenCalledTimes(3);
    expect(watch.status.phase).toBe('busy');
    // An exact Stop can settle a checkpoint that has no final assistant answer.
    stoppedTurn = 'successor';
    await poll(20500);
    await poll(23500);
    const [, stopped, stillStopped] = answered.mock.calls[3]!;
    expect(stopped).toMatchObject({ turnId: 'successor', rootId: 'incomplete-tool-root', error: undefined });
    expect(stillStopped()).toBe(true);
    expect(watch.status.phase).toBe('idle');
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it('associates a painted error with the turn seen at capture and leaves the draft editable', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/frames/2026.12.02-5c6ebdc/turn-error-restored-draft.json', import.meta.url), 'utf8')) as { lines: string[]; submitted: string };
  const { service, session, host } = harness(fixture.lines.join('\n'));
  const watch = new Watch(session.id);
  const chat = new Transcript(session.nativeSessionId!, '/tmp/riffet-test-unused/store.db', session.id);
  chat.status = 'ok';
  chat.rootId = 'before-echo';
  chat.events = [{ type: 'user_message', nativeId: 'prompt', sessionId: session.id, sequence: 1, data: {}, createdAt: '' }];
  const turn = vi.spyOn(chat, 'turnId').mockReturnValue('earlier');
  vi.spyOn(chat, 'answered').mockReturnValue(false);
  vi.spyOn(chat, 'awaitingReply').mockReturnValue(true);
  watch.chat = chat;
  const answered = vi.fn<(_session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean) => void>();
  service.useTurnObserver({ answered, activeTurn: () => undefined, offline: vi.fn() });
  const poll = (clock: number) => {
    vi.setSystemTime(new Date(clock));
    return (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await poll(1000);
    turn.mockReturnValue('failed-request');
    chat.rootId = 'after-echo';
    host.runRefs.push({ ...sentRun, delivery: 'observed', nativeSessionId: session.nativeSessionId,
      nativeTurnId: 'failed-request', renderedText: fixture.submitted });
    await poll(1400);
    await poll(4400);
    expect(answered).not.toHaveBeenCalled();

    host.screen = idleScreen;
    await poll(4500);
    host.screen = fixture.lines.join('\n');
    await poll(4600);
    await poll(7600);
    expect(watch.status).toMatchObject({ phase: 'idle' });
    expect(watch.status.requiredAction).toBeUndefined();
    expect(answered).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }), expect.objectContaining({
      turnId: 'failed-request', error: 'Model unavailable for this account Select an included model to continue.',
    }), expect.any(Function));
    expect(answered.mock.lastCall?.[2]()).toBe(true);

    Object.assign(host.runRefs[0]!, { state: 'failed', delivery: 'failed', stage: 'provider_failed' });
    const keys = vi.fn(async () => { host.screen = idleScreen; });
    host.control = { screen: async () => typeof host.screen === 'string' ? host.screen : undefined, keys, paste: vi.fn() };
    await poll(7800);
    expect(keys).not.toHaveBeenCalled();
    expect(watch.paneDispatch?.hold).toBeNull();
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it('attributes a zero-output disconnect to the observed request and leaves restored input available', async () => {
  const input = ['Sample request', ...Array.from({ length: 136 }, (_, i) => 'Synthetic row ' + i)].join('\n');
  const restored = idleScreen.replace('Add a follow-up', '[Pasted text #1 +137 lines]');
  const session = fakeSession();
  const terminal = terminalRecord('terminal-1');
  const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminal], screen: restored });
  let step: CursorLiveStep = { turn: 'failed-request', at: '', prompt: input, step: 'failed-request:0', sealed: true,
    parts: [], turnEnds: true, broken: 1200 };
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', live: { read: () => step } as never });
  services.push(service);
  const watch = new Watch(session.id);
  const chat = new Transcript(session.nativeSessionId!, '/tmp/riffet-test-unused/store.db', session.id);
  chat.status = 'ok'; chat.rootId = 'root';
  chat.events = [{ type: 'user_message', nativeId: 'prompt', sessionId: session.id, sequence: 1, data: {}, createdAt: '' }];
  vi.spyOn(chat, 'turnId').mockReturnValue('failed-request');
  vi.spyOn(chat, 'answered').mockReturnValue(false);
  vi.spyOn(chat, 'awaitingReply').mockReturnValue(true);
  watch.chat = chat;
  const answered = vi.fn<(_session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean) => void>();
  let active: NativeStatus['activeTurn'];
  service.useTurnObserver({ answered, activeTurn: () => active, offline: vi.fn() });
  const poll = () => (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);
  try {
    // An unmatched native turn gives no attribution.
    await poll();
    expect(answered).not.toHaveBeenCalled();
    host.runRefs.push({ ...sentRun, delivery: 'observed', nativeSessionId: session.nativeSessionId,
      nativeTurnId: 'failed-request', renderedText: input });
    active = { nativeSessionId: session.nativeSessionId!, turnId: 'other-request' };
    await poll(); expect(answered).not.toHaveBeenCalled();
    active = undefined;
    step = { ...step, parts: [{ type: 'text', text: 'partial answer' }] };
    await poll(); expect(answered).not.toHaveBeenCalled();
    step = { ...step, parts: [] };
    await poll();
    expect(answered).toHaveBeenCalledTimes(1);
    const answer = answered.mock.lastCall!;
    expect(answer[1]).toMatchObject({ turnId: 'failed-request', error: expect.stringContaining('before producing any output') });
    expect(answer[2]()).toBe(true);
    expect(watch.status.phase).toBe('idle');
    terminal.epoch += 1;
    expect(answer[2]()).toBe(false);
    terminal.epoch -= 1;
    step = { ...step, ended: 1300 };
    expect(answer[2]()).toBe(false);
    step = { ...step, ended: undefined };
    Object.assign(host.runRefs[0]!, { state: 'failed', delivery: 'failed', stage: 'provider_failed' });
    const keys = vi.fn();
    host.control = { screen: async () => typeof host.screen === 'string' ? host.screen : undefined, keys, paste: vi.fn() };
    await poll();
    await poll();
    expect(keys).not.toHaveBeenCalled();
    expect(watch.status.phase).toBe('idle');
    expect(watch.status.activeTurn).toBeUndefined();
    expect(watch.status.requiredAction).toBeUndefined();
    expect(watch.paneDispatch?.hold).toBeNull();
    // The 60-second unknown outcome must become idle without being upgraded to completed.
    Object.assign(host.runRefs[0]!, { state: 'interrupted', delivery: 'cancelled', stage: 'turn_outcome_unknown' });
    host.screen = idleScreen;
    answered.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    const future = Date.now() + 10_000;
    await poll();
    vi.setSystemTime(future);
    await poll();
    expect(watch.status.phase).toBe('idle');
    expect(answered).not.toHaveBeenCalled();
  } finally { watch.close(); vi.useRealTimers(); }
});

// docs/TURN-LIFECYCLE.md §4.6: the tap's stream says when the turn the store names is over. The pane decides
// nothing while it is open, and only stands in again once it broke without an end.
it('lets the protocol stream settle a turn the tap follows, whatever the pane shows', async () => {
  const session = fakeSession();
  const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1')], screen: idleScreen });
  let step: CursorLiveStep | undefined = { turn: 'generation', at: '', step: 'request:1', sealed: true, parts: [{ type: 'text', text: 'between steps' }], turnEnds: true };
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', live: { read: () => step } as never });
  services.push(service);
  const watch = new Watch(session.id);
  const chat = new Transcript(session.nativeSessionId!, '/tmp/riffet-test-unused/store.db', session.id);
  chat.status = 'ok';
  chat.rootId = 'root';
  chat.events = [{ type: 'agent_message_chunk', nativeId: 'answer', sessionId: session.id, sequence: 1, data: {}, createdAt: '' }];
  const turn = vi.spyOn(chat, 'turnId').mockReturnValue('generation');
  vi.spyOn(chat, 'answered').mockReturnValue(true);
  watch.chat = chat;
  const answered = vi.fn<(_session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean) => void>();
  service.useTurnObserver({ answered, activeTurn: () => undefined, offline: vi.fn(), recordedOutcome: () => undefined });
  const poll = (clock: number) => {
    vi.setSystemTime(new Date(clock));
    return (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    // An idle prompt and an answered-looking store between two steps: the stream is still open.
    await poll(1000);
    await poll(9000);
    expect(answered).not.toHaveBeenCalled();
    expect(watch.status.phase).toBe('busy');

    // The server ends the turn while the pane still shows a spinner: settled at once, by the store's turn.
    step = { ...step, ended: 9500 };
    host.screen = busyScreen;
    await poll(9600);
    expect(answered).toHaveBeenCalledTimes(1);
    const [, answer, stillCurrent] = answered.mock.calls[0]!;
    expect(answer).toMatchObject({ turnId: 'generation', rootId: 'root' });
    expect(stillCurrent()).toBe(true);
    step = { ...step, ended: undefined, parts: [{ type: 'text', text: 'went on' }] };
    expect(stillCurrent()).toBe(false);

    // A stream that broke without an end leaves the turn to the pane and the store again.
    turn.mockReturnValue('next');
    chat.rootId = 'next-root';
    step = { turn: 'next', at: '', step: 'request:2', sealed: true, parts: [], prompt: 'next', turnEnds: true, broken: 12000 };
    host.screen = idleScreen;
    await poll(12100);
    await poll(15200);
    expect(answered.mock.calls[1]?.[1]).toMatchObject({ turnId: 'next', rootId: 'next-root' });

    // A confirmed stop leaves its run's stream to close on the server: it is not the CLI working.
    (service as unknown as { turns: CursorTurnEvidence }).turns.noteStopped(session.id, 'request:2');
    step = { turn: 'next', at: '', step: 'request:3', sealed: true, parts: [{ type: 'text', text: 'stopping' }], turnEnds: true };
    await poll(16000);
    expect(watch.status.phase).toBe('idle');
    step = { ...step, turn: 'after', step: 'another:1' };
    await poll(16100);
    expect(watch.status.phase).toBe('busy');
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

// A background task's notification starts a turn the CLI files under no request id in the store, and it can end
// on the acknowledging tool call. Its stream's end settles it; while the hook bridge holds it open, the list shows
// it working as the header does.
it('settles a turn the CLI started itself when its stream ends, with the list following the open turn', async () => {
  const session = fakeSession({ state: 'idle' });
  const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1')], screen: idleScreen });
  let step: CursorLiveStep = { turn: 'notification', at: '', step: 'notification:1', sealed: true, parts: [], turnEnds: true, ended: 2000 };
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', live: { read: () => step } as never });
  services.push(service);
  const watch = new Watch(session.id);
  const chat = new Transcript(session.nativeSessionId!, '/tmp/riffet-test-unused/store.db', session.id);
  chat.status = 'ok';
  chat.rootId = 'root';
  chat.events = [
    { type: 'user_message_chunk', nativeId: 'prompt', nativeTurnId: 'request', sessionId: session.id, sequence: 1, data: {}, createdAt: '' },
    { type: 'tool_call', nativeId: 'ack', sessionId: session.id, sequence: 2, data: {}, createdAt: '' },
  ];
  vi.spyOn(chat, 'turnId').mockReturnValue(undefined);
  vi.spyOn(chat, 'awaitingReply').mockReturnValue(true);
  watch.chat = chat;
  let active: NativeStatus['activeTurn'] = { nativeSessionId: session.nativeSessionId!, turnId: 'notification' };
  const answered = vi.fn<(_session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean) => void>();
  service.useTurnObserver({ answered, activeTurn: () => active, offline: vi.fn(), recordedOutcome: () => undefined });
  const turns = (service as unknown as { turns: CursorTurnEvidence }).turns;
  const poll = (clock: number) => {
    vi.setSystemTime(new Date(clock));
    return (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    // Ended on a tool call: no reply is owed, and the pane is idle, but the bridge still holds the turn.
    await poll(2100);
    expect(turns.storeAwaitsReply(session, chat)).toBe(false);
    expect(watch.status).toMatchObject({ phase: 'idle', activeTurn: { turnId: 'notification' } });
    expect(host.sessions.get(session.id)?.state).toBe('running');
    expect(answered).not.toHaveBeenCalled();

    // Once the store stays quiet past the end, the stream's end settles the open turn.
    await poll(5100);
    expect(answered).toHaveBeenCalledTimes(1);
    const [, answer, stillCurrent] = answered.mock.calls[0]!;
    expect(answer).toMatchObject({ rootId: 'root', turnId: undefined });
    expect(stillCurrent()).toBe(true);
    active = undefined;
    await poll(5200);
    expect(host.sessions.get(session.id)?.state).toBe('idle');

    // A stream a prompt in the store names is not the unnamed turn's.
    step = { ...step, turn: 'request', ended: undefined };
    expect(turns.storeAwaitsReply(session, chat)).toBe(true);
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it('publishes a persisted startup error offline and clears it after correcting the session settings', async () => {
  const { service, session } = watchHarness(undefined);
  const error = 'Cursor 启动失败：Cannot use this model: retired-model.';
  Object.assign(session(), { state: 'failed', error, terminalId: undefined });
  const unsubscribe = service.subscribe(session().id, () => undefined);
  try {
    await until(() => service.status(session().id).notice === error, 'the persisted startup failure');
    expect(service.status(session().id).phase).toBe('offline');
    expect(session().state).toBe('failed');
    await service.setApproval(session(), 'unrestricted');
    await until(() => service.status(session().id).notice === undefined, 'the corrected offline settings');
    expect(session().error).toBeUndefined();
  } finally { unsubscribe(); }
});

// A pane the CLI has not finished with cannot be relaunched — that would kill the turn — but the
// switch itself is never refused any more: it is recorded and applied at the first idle moment. A
// refused switch was the one outcome the reader could do nothing about.
describe('NativeService.configure with no watch', () => {
  it('applies settings directly while the idle composer holds unsubmitted input', async () => {
    const { service, session, stopped, host } = harness(idleScreen.replace('Add a follow-up', 'Unsubmitted editor text'));
    const keys = vi.fn();
    host.control = { screen: async () => String(host.screen), keys, paste: vi.fn() };
    const next = await service.configure(session, { approval: 'unrestricted' });
    expect(next.configPending).toBe(false);
    expect(stopped).toEqual(['terminal-1']);
    expect(keys).not.toHaveBeenCalled();
  });

  it('defers a switch made against a busy pane instead of stopping the CLI mid-turn', async () => {
    const { service, session, stopped, updates } = harness(busyScreen);
    expect(service.status(session.id).phase).toBe('offline');

    const next = await service.configure(session, { approval: 'unrestricted' });

    expect(next.approval).toBe('unrestricted');
    expect(next.configPending).toBe(true);
    expect(updates).toEqual([{ approval: 'unrestricted', configPending: true, error: undefined }]);
    expect(stopped).toEqual([]);
  });

  it('records a switch made while a dialog owns the pane, and still leaves it alone', async () => {
    const { service, session, stopped, updates } = harness(dialogScreen);

    const next = await service.configure(session, { approval: 'auto-review' });

    expect(next.configPending).toBe(true);
    expect(updates).toEqual([{ approval: 'auto-review', configPending: true, error: undefined }]);
    expect(stopped).toEqual([]);
  });

  it('defers when the screen cannot be read, because a killed turn is worse than a wait', async () => {
    const { service, session, stopped } = harness(undefined);

    const next = await service.configure(session, { approval: 'unrestricted' });

    expect(next.configPending).toBe(true);
    expect(stopped).toEqual([]);
  });

  it('defers on a pane that has not painted its footer yet', async () => {
    const { service, session, stopped } = harness(bootingScreen);

    const next = await service.configure(session, { approval: 'unrestricted' });

    expect(next.configPending).toBe(true);
    expect(stopped).toEqual([]);
  });

  it('restarts once the screen really is idle, applying the new intent', async () => {
    const { service, session, stopped, created, updates } = harness(idleScreen);
    const next = await service.configure(session, { approval: 'unrestricted' });
    expect(stopped).toEqual(['terminal-1']);
    expect(created).toHaveLength(1);
    expect(flagsOf(created[0]!)).toEqual(['--trust', '--force', '--model', 'gpt-5']);
    expect(updates).toEqual([{ terminalId: 'terminal-2', state: 'running', approval: 'unrestricted', configPending: false }]);
    expect(next.approval).toBe('unrestricted');
    expect(next.configPending).toBe(false);
  });

  it('keeps the old CLI if a member plugin cannot be prepared and carries the plugin through a successful switch', async () => {
    const session = fakeSession({ agentMemberId: 'writer' });
    const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1')], screen: idleScreen });
    host.onLaunch = () => ({ id: 'terminal-2' });
    const restartLaunch = vi.fn().mockRejectedValueOnce(new Error('Member plugin unavailable'))
      .mockResolvedValueOnce({ args: ['--plugin-dir', '/tmp/test-member'], env: { CURSOR_DATA_DIR: '/tmp/test-member-data' } });
    const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', restartLaunch });
    services.push(service);
    await expect(service.configure(session, { approval: 'unrestricted' })).rejects.toThrow('Member plugin unavailable');
    expect(host.stopped).toEqual([]);
    expect(host.launched).toEqual([]);
    await service.configure(session, { approval: 'unrestricted' });
    expect(host.launched[0]!.spec.args).toEqual(expect.arrayContaining(['--resume', session.nativeSessionId!, '--plugin-dir', '/tmp/test-member']));
    expect(host.launched[0]!.spec.env?.CURSOR_DATA_DIR).toBe('/tmp/test-member-data');
  });

  it('relaunches a conversation moving to another profile with that profile, leaving the record of it to the core', async () => {
    const session = fakeSession({ backendProfileId: 'default' });
    const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1')], screen: idleScreen });
    host.onLaunch = () => ({ id: 'terminal-2' });
    const login = resolveCursorLaunchProfile({ configDir: '/tmp/riffet-test-login' });
    const gateway = resolveCursorLaunchProfile({ configDir: '/tmp/riffet-test-gateway', apiEndpoint: 'https://gateway.example.test' });
    const service = new NativeService(cursorPort(host), {
      configDir: login.configDir, cliPath: 'cursor-agent', profile: login,
      profileFor: (item) => item.backendProfileId === 'gateway' ? gateway : login,
    });
    services.push(service);

    await service.configure(session, { backendProfileId: 'gateway' });

    expect(host.stopped).toEqual(['terminal-1']);
    expect(host.launched[0]!.spec.env?.CURSOR_CONFIG_DIR).toBe(gateway.configDir);
    expect(host.launched[0]!.spec.args).toEqual(expect.arrayContaining(['--resume', session.nativeSessionId!, '--endpoint', 'https://gateway.example.test']));
    expect(host.updates).toEqual([{ terminalId: 'terminal-2', state: 'running', configPending: false }]);
  });
});

describe('NativeService.configure with a watch', () => {
  it('defers a switch until a CLI that is still starting has a prompt bar', async () => {
    // `starting` is the phase the old gate let through even though the CLI has no prompt bar yet.
    const { service, session } = watchHarness(bootingScreen);
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'starting');

    const next = await service.configure(session(), { approval: 'unrestricted' });

    expect(next.configPending).toBe(true);
    expect(session().terminalId).toBe('terminal-1');
  });

  it('allows back-to-back permission switches while a config relaunch is still booting and never flips to busy on historical scrollback', async () => {
    const { service, session, screens, created, stopped } = watchHarness(idleScreen);
    const phases: NativeStatus['phase'][] = [];
    service.subscribe(session().id, (msg) => {
      if (msg.type === 'status') phases.push(msg.status.phase);
    });
    await settle(service, session().id, (phase) => phase === 'idle');

    // Switch 1: relaunches into a terminal that is still rendering historical scrollback (including a past busy footer).
    screens.afterLaunch = busyScreen;
    const first = await service.configure(session(), { approval: 'unrestricted' });
    expect(first.configPending).toBe(false);
    expect(first.approval).toBe('unrestricted');
    await settle(service, session().id, (phase) => phase === 'starting');
    expect(phases).not.toContain('busy');

    // Switch 2 while the first config relaunch is still booting: replaces immediately without deferring.
    const second = await service.configure(session(), { approval: 'allowlist' });
    expect(second.configPending).toBe(false);
    expect(second.approval).toBe('allowlist');
    expect(created).toHaveLength(2);
    expect(stopped).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(session().approval).toBe('allowlist');
    expect(phases).not.toContain('busy');
  });
});

describe('NativeService approval follow-through', () => {
  it('adopts a permission the user toggled in the TUI', async () => {
    const { service, session } = watchHarness(idleScreen);
    // The fixture footer reads "Auto Review" while the record still says allowlist: the CLI wins.
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'idle');
    expect(session().approval).toBe('auto-review');
    // The watched path moves the counter too, so the same rule holds however the mode was learned.
    expect(session().configRevision).toBe(1);
  });

  it('does not resurrect the cached permission over a switch made during a restart window', async () => {
    const { service, session, screens } = watchHarness(idleScreen);
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'idle');
    expect(session().approval).toBe('auto-review');
    // The user switches back to Ask-each-time; the CLI relaunches and its footer is not painted yet,
    // so `watch.status.approval` still holds the pre-switch value while booting covers the footer.
    await service.configure(session(), { approval: 'allowlist' });
    expect(session().approval).toBe('allowlist');
    screens.value = bootingScreen;
    await settle(service, session().id, (phase) => phase !== 'idle');
    // The UI keeps the last painted value instead of blinking, but the record keeps the new intent.
    expect(service.status(session().id).approval).toBe('auto-review');
    expect(session().approval).toBe('allowlist');
  });
});

describe('NativeService unrecognised panes', () => {
  /** Footer painted, prompt bar gone, and nothing the interaction readers know. */
  const unknownScreen = [
    '  Something the CLI has never asked before',
    '  Claude Opus 5.5 300K High · 7.4%       Auto Review',
    '  /srv/home/alice/project · main',
  ].join('\n');

  async function sample(service: NativeService, sessionId: string, ms: number): Promise<Array<NativeStatus['phase']>> {
    const phases: Array<NativeStatus['phase']> = [];
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      phases.push(service.status(sessionId).phase);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return phases;
  }

  it('does not report a frame that passes within a poll as attention', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service, session, screens } = watchHarness(idleScreen);
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'idle');
    screens.value = unknownScreen;
    await new Promise((resolve) => setTimeout(resolve, 30));
    screens.value = idleScreen;
    expect(await sample(service, session().id, 120)).not.toContain('attention');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each(['unrecognized layout', 'tmux copy mode', 'password input'])('holds writes through %s and wakes dispatch on recovery', async reason => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const report = vi.fn();
      const { service, session, host } = watchHarness(idleScreen, report);
      const watch = new Watch(session().id);
      const messages = vi.fn();
      watch.listeners.add(messages);
      const activeTurn = vi.fn<() => NativeStatus['activeTurn']>(() => undefined);
      service.useTurnObserver({ activeTurn, offline: vi.fn() });
      // The real watcher uses the physical frame when both host methods exist.
      host.terminals.screen = vi.fn(async () => { throw new Error('Unexpected legacy capture'); });
      let raw = idleScreen;
      let paneInMode = false;
      let passwordInput = false;
      let frameId = 0;
      host.terminals.surfaceFrame = async () => surfaceFrameFromString(raw, {
        styleAvailable: false, terminalId: session().terminalId, paneId: '%1', epoch: 1,
        capturedAt: Date.now(), frameId: ++frameId, paneInMode, passwordInput,
      });
      const read = async (clock: number) => {
        vi.setSystemTime(new Date(clock));
        await (service as unknown as {
          updateStatus(watch: Watch, session: AgentSessionView): Promise<void>;
        }).updateStatus(watch, session());
      };
      try {
        await read(1_000);
        expect(watch.paneDispatch?.hold).toBeNull();
        const waitsForUser = reason !== 'unrecognized layout';
        const requiredAction = { reason: 'terminal', target: 'terminal' };
        raw = waitsForUser ? `sk-secret https://private.invalid/token\n${idleScreen}` : unknownScreen;
        paneInMode = reason === 'tmux copy mode';
        passwordInput = reason === 'password input';
        messages.mockClear();
        await read(2_000);
        expect(messages).toHaveBeenCalledWith({ type: 'status', status: watch.status });
        await read(2_000 + UNKNOWN_ESCALATION_MS - 1);
        expect(watch.status.requiredAction).toEqual(passwordInput ? requiredAction : undefined);
        expect(watch.paneDispatch?.hold).toBe(passwordInput ? 'attention' : 'turn_running');
        messages.mockClear();
        await read(2_000 + UNKNOWN_ESCALATION_MS);
        expect(watch.status.phase).toBe(waitsForUser ? 'attention' : 'idle');
        expect(watch.status.requiredAction).toEqual(waitsForUser ? requiredAction : undefined);
        expect(watch.paneDispatch?.hold).toBe('attention');
        if (!passwordInput) expect(messages).toHaveBeenCalledWith({ type: 'status', status: watch.status });
        await read(2_001 + UNKNOWN_ESCALATION_MS);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(report).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toMatch(/Cursor surface unknown: (?:missing_composer|terminal_blocker|password_input) \d+x\d+/);
        for (const privateText of ['Something the CLI has never asked before', 'sk-secret', 'https://private.invalid/token', '/srv/home/alice/project']) {
          expect(String(warn.mock.calls[0]![0])).not.toContain(privateText);
        }
        if (!waitsForUser) {
          // The same unreadable pane holds writes during an active turn and after it ends.
          activeTurn.mockReturnValue({ nativeSessionId: fakeSession().nativeSessionId!, turnId: 'running-turn' });
          await read(2_002 + UNKNOWN_ESCALATION_MS);
          expect(watch.status.phase).toBe('busy');
          expect(watch.status.requiredAction).toBeUndefined();
          expect(watch.paneDispatch?.hold).toBe('turn_running');
          activeTurn.mockReturnValue(undefined);
          await read(2_003 + UNKNOWN_ESCALATION_MS);
          expect(watch.status.phase).toBe('idle');
          expect(watch.status.requiredAction).toBeUndefined();
          expect(watch.paneDispatch?.hold).toBe('attention');
        }
        raw = idleScreen;
        paneInMode = false;
        passwordInput = false;
        messages.mockClear();
        await read(2_100 + UNKNOWN_ESCALATION_MS);
        expect(watch.status.phase).toBe('idle');
        expect(watch.status.requiredAction).toBeUndefined();
        expect(watch.paneDispatch?.hold).toBeNull();
        expect(messages).toHaveBeenCalledWith({ type: 'status', status: watch.status });
        expect(host.terminals.screen).not.toHaveBeenCalled();
      } finally {
        watch.close();
      }
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

/**
 * A conversation no browser subscribes to, which is the only state the state sweep reads panes for.
 * `fakeSession` is `running` with a live terminal, so the sweep's own filters let it through.
 */
function sweepHarness(screen: string, approval: ApprovalMode = 'allowlist') {
  const screens = { value: screen };
  const host = new FakeHost({ sessions: [fakeSession({ approval })], projects: [project], terminals: [terminalRecord('terminal-1')] });
  host.screen = () => screens.value;
  host.onLaunch = (_sessionId, spec) => {
    screens.value = spec.args.includes('--force') ? idleRunEverythingScreen : idleScreen;
    return { id: 'terminal-2', epoch: 2 };
  };
  const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent' });
  services.push(service);
  return { service, session: () => host.sessions.get('session-1')!, screens, created: host.launched };
}

// A switch asked for mid-turn is the case the picker used to refuse outright. It cannot relaunch the
// CLI without killing the turn, so it is recorded and applied at the first idle moment — the same
// promise the next `start` already gives a CLI that is not running at all.
describe('NativeService deferring a switch asked for mid-turn', () => {
  it('records it, leaves the turn alone, and relaunches as soon as the pane is idle', async () => {
    const { service, session, screens, stopped, created } = watchHarness(busyScreen.replace('Run Everything', 'Auto Review'));
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'busy');

    const updated = await service.configure(session(), { approval: 'unrestricted' });

    expect(updated.approval).toBe('unrestricted');
    expect(updated.configPending).toBe(true);
    expect(stopped).toEqual([]);
    expect(created).toEqual([]);

    // The old process keeps its original mode until it is actually relaunched. Reading its idle
    // footer must not erase the pending choice before restart builds the new argv.
    screens.value = idleScreen;
    await settle(service, session().id, (phase) => phase === 'idle');
    await until(() => created.length > 0, 'the deferred relaunch');
    expect(stopped).toEqual(['terminal-1']);
    expect(flagsOf(created[0]!)).toEqual(['--trust', '--force', '--model', 'gpt-5']);
    expect(session().configPending).toBe(false);
    expect(session().approval).toBe('unrestricted');
    screens.value = idleRunEverythingScreen;
  });

  it('waits for a message that already left the queue, not just for the screen', async () => {
    const { service, session, screens, created, inFlight } = watchHarness(idleScreen);
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'idle');
    // The pane looks idle because the message is still on its way to it: relaunching now would pull the
    // terminal out from under the delivery.
    inFlight.push(sentRun);

    const updated = await service.configure(session(), { approval: 'unrestricted' });
    expect(updated.configPending).toBe(true);
    expect(created).toEqual([]);

    inFlight.length = 0;
    await settle(service, session().id, (phase) => phase === 'idle');
    await until(() => created.length > 0, 'the relaunch once the delivery settled');
    expect(session().configPending).toBe(false);
  });

  it('applies pending settings before the admitted run writes, even if it got the session lock first', async () => {
    const { service, session, screens, created, inFlight } = watchHarness(busyScreen);
    await service.refreshStatus(session().id);
    await service.configure(session(), { approval: 'unrestricted' });
    expect(session().configPending).toBe(true);
    inFlight.push({ ...sentRun, delivery: 'preparing' });
    screens.value = idleScreen;
    await service.refreshStatus(session().id);

    // The new turn appeared after the idle observation and before the preparing run tried to relaunch.
    screens.value = busyScreen;
    await expect(service.applyConfigBeforeDispatch(session().id, sentRun.id)).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(created).toEqual([]);

    screens.value = idleScreen;
    await expect(service.applyConfigBeforeDispatch(session().id, sentRun.id)).resolves.toMatchObject({
      terminalId: 'terminal-2', approval: 'unrestricted', configPending: false,
    });
    expect(created).toHaveLength(1);
  });

  it('applies the deferred relaunch under the session lock and re-checks for a delivery that took the lock first', async () => {
    const { service, session, screens, created, stopped, inFlight, locks, lockGate } = watchHarness(busyScreen);
    service.subscribe(session().id, () => undefined);
    await settle(service, session().id, (phase) => phase === 'busy');
    await service.configure(session(), { approval: 'unrestricted' });
    expect(session().configPending).toBe(true);

    // A dispatcher holds the lock while the pane goes idle; it leaves a delivery in flight behind it.
    let release!: () => void;
    lockGate.hold = new Promise<void>((resolve) => { release = resolve; });
    screens.value = idleRunEverythingScreen;
    await until(() => locks.length > 0, 'the deferred relaunch to queue on the session lock');
    expect(created).toEqual([]);
    inFlight.push(sentRun);
    release();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(created).toEqual([]);
    expect(stopped).toEqual([]);
    expect(session().configPending).toBe(true);

    lockGate.hold = undefined;
    inFlight.length = 0;
    await until(() => created.length > 0, 'the relaunch once the delivery settled');
    expect(stopped).toEqual(['terminal-1']);
    expect(session().configPending).toBe(false);
  });
});

// The sweep runs every three seconds, so these drive the clock rather than wait for it. Without this
// follow-through the record keeps a permission the user has already left, and the next `restart`
// relaunches the CLI with it — the one direction the contract forbids.
describe('NativeService state sweep', () => {
  it('preserves a pending choice while an unwatched old process still reports its original mode', async () => {
    vi.useFakeTimers();
    try {
      const { service, session, screens, created } = sweepHarness(busyScreen.replace('Run Everything', 'Auto Review'), 'auto-review');
      await service.configure(session(), { approval: 'unrestricted' });
      await vi.advanceTimersByTimeAsync(3000);
      expect(session()).toMatchObject({ approval: 'unrestricted', configPending: true });
      expect(created).toEqual([]);
      screens.value = idleScreen;
      await vi.advanceTimersByTimeAsync(3010);
      expect(created).toHaveLength(1);
      expect(flagsOf(created[0]!)).toEqual(['--trust', '--force', '--model', 'gpt-5']);
      expect(session()).toMatchObject({ approval: 'unrestricted', configPending: false });
      screens.value = idleRunEverythingScreen;
    } finally { vi.useRealTimers(); }
  });

  it('follows a permission toggled in a CLI nobody subscribes to', async () => {
    vi.useFakeTimers();
    try {
      const { session } = sweepHarness(idleScreen);
      await vi.advanceTimersByTimeAsync(3000);
      expect(session().approval).toBe('auto-review');
      // A change of meaning moves the counter, exactly as it does on the watched path.
      expect(session().configRevision).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('writes nothing when the pane names the mode the record already holds', async () => {
    vi.useFakeTimers();
    try {
      const { session } = sweepHarness(idleScreen, 'auto-review');
      await vi.advanceTimersByTimeAsync(3000);
      expect(session().approval).toBe('auto-review');
      expect(session().configRevision).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});

describe('NativeService Cursor chat identity', () => {
  const oldChat = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const nextChat = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const scanProject = { id: 'project-1', name: 'Scan', cwd: '/tmp/riffet-scan' };

  function identityHarness() {
    const session = fakeSession({ nativeSessionId: oldChat, terminalId: 'pane-1' });
    const host = new FakeHost({ sessions: [session], projects: [scanProject], terminals: [terminalRecord('pane-1')] });
    const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-scan', cliPath: 'cursor-agent' });
    services.push(service);
    return { host, session, service };
  }

  function chats(service: NativeService, open: string[]) {
    const scan = service as unknown as {
      workspaceChats: (dir: string) => Promise<Array<{ id: string; mtime: number; meta: { agentId: string } }>>;
      openChats: (dir: string, terminalId: string) => Promise<string[]>;
      scan: (watch: Watch, session: AgentSessionView, dir: string) => Promise<AgentSessionView>;
    };
    scan.workspaceChats = async () => [
      { id: oldChat, mtime: 1, meta: { agentId: oldChat } },
      { id: nextChat, mtime: 2, meta: { agentId: nextChat } },
    ];
    scan.openChats = async () => open;
    return scan;
  }

  it('moves the stored chat id when the CLI switches chats', async () => {
    const { host, session, service } = identityHarness();
    const selected = await chats(service, [nextChat]).scan(new Watch(session.id), session, scanProject.cwd);
    expect(selected).toMatchObject({ nativeSessionId: nextChat });
    expect(host.sessions.get(session.id)).toMatchObject({ nativeSessionId: nextChat });
    // Hooks and the transcript source read the canonical field, so it now names the new chat.
    expect(service.sessionForChat(nextChat)?.id).toBe(session.id);
    expect(service.sessionForChat(oldChat)).toBeUndefined();
  });

  it('keeps the chat this launch was given while its CLI holds no chat open', async () => {
    // After `/new` the CLI resumes an assigned id whose store only appears with its first prompt; a newer
    // chat in the shared workspace bucket (the one just archived, or another conversation's) is no answer.
    const { host, session, service } = identityHarness();
    const selected = await chats(service, []).scan(new Watch(session.id), session, scanProject.cwd);
    expect(selected).toMatchObject({ nativeSessionId: oldChat });
    expect(host.sessions.get(session.id)).toMatchObject({ nativeSessionId: oldChat });
  });

  it('leaves the record untouched when the working chat belongs to another conversation', async () => {
    const { host, session, service } = identityHarness();
    host.sessions.set('session-2', fakeSession({ id: 'session-2', nativeSessionId: nextChat, terminalId: undefined }));
    await expect(chats(service, [nextChat]).scan(new Watch(session.id), session, scanProject.cwd))
      .rejects.toMatchObject({ code: 'NATIVE_SESSION_ID_IN_USE' });
    expect(host.sessions.get(session.id)).toMatchObject({ nativeSessionId: oldChat });
    expect(host.sessions.get('session-2')).toMatchObject({ nativeSessionId: nextChat });
  });
});

describe('NativeService offline and terminal exit races', () => {
  const runUpdateStatus = (service: NativeService, watch: Watch, session: AgentSessionView) =>
    (service as unknown as { updateStatus(watch: Watch, session: AgentSessionView): Promise<void> }).updateStatus(watch, session);

  it('waits for the Cursor prompt across login pages without starting a send', async () => {
    const watch = new Watch('session-1');
    const session = fakeSession({ state: 'starting' });
    const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1', 1)] });
    const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent' });
    services.push(service);
    try {
      host.terminals.screen = async () => 'Cursor Agent\nPress any key to log in...';
      await runUpdateStatus(service, watch, session);
      expect(watch.status).toMatchObject({ phase: 'attention', requiredAction: { reason: 'login', target: 'terminal' } });
      const fence = vi.fn();
      await expect(service.deliver(session, 'First message', fence)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
      // The screen can change between its ordinary read and the locked capture.
      host.terminals.screen = async () => idleScreen;
      host.control = { screen: async () => 'Cursor Agent\nPress any key to log in...', keys: vi.fn(), paste: vi.fn() };
      await expect(service.deliver(session, 'First message', fence)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
      expect(fence).not.toHaveBeenCalled();
      expect(host.control.paste).not.toHaveBeenCalled();
      host.terminals.screen = async () => 'Waiting for browser sign-in…';
      await runUpdateStatus(service, watch, session);
      expect(watch.status.requiredAction).toEqual({ reason: 'login', target: 'terminal' });
      host.terminals.screen = async () => idleScreen;
      await runUpdateStatus(service, watch, session);
      expect(watch.status.phase).toBe('idle');
      expect(watch.status.requiredAction).toBeUndefined();
    } finally { watch.close(); }
  });

  it('does not write waiting or attention when the terminal exits or changes epoch during an in-flight screen read', async () => {
    vi.useFakeTimers();
    const watch = new Watch('session-1');
    try {
      vi.setSystemTime(new Date(10_000));
      const session = fakeSession({ state: 'idle' });
      const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1', 1)], screen: idleScreen });
      const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent' });
      services.push(service);

      // Prime watch.booting on epoch 1, then advance past CURSOR_BOOT_STALL_MS (60s).
      await runUpdateStatus(service, watch, session);
      expect(watch.status.phase).toBe('idle');
      vi.setSystemTime(new Date(80_000));

      let resolveScreen!: (value: string | undefined) => void;
      host.terminals.screen = () => new Promise<string | undefined>((resolve) => { resolveScreen = resolve; });

      // Start a poll while terminal-1 is still running; terminal exits and bumps epoch before screen() resolves.
      const inFlight = runUpdateStatus(service, watch, host.sessions.get('session-1')!);
      host.terminalRecords.set('terminal-1', { ...terminalRecord('terminal-1', 2), state: 'exited' });
      resolveScreen(undefined);
      await inFlight;

      expect(watch.status.phase).toBe('offline');
      expect(host.sessions.get('session-1')!.state).toBe('idle');
      expect(host.updates.some(patch => patch.state === 'waiting')).toBe(false);

      // A live terminal that changed epoch mid-read also drops the stale observation instead of marking waiting.
      host.terminalRecords.set('terminal-1', terminalRecord('terminal-1', 2));
      watch.booting = { terminalId: 'terminal-1', epoch: 2, since: 10_000 };
      const epochRace = runUpdateStatus(service, watch, host.sessions.get('session-1')!);
      host.terminalRecords.set('terminal-1', terminalRecord('terminal-1', 3));
      resolveScreen(undefined);
      await epochRace;

      expect(watch.status.phase).toBe('offline');
      expect(host.sessions.get('session-1')!.state).toBe('idle');
      expect(host.updates.some(patch => patch.state === 'waiting')).toBe(false);
    } finally {
      watch.close();
      vi.useRealTimers();
    }
  });

  it('aborts in-flight watch observations when dispose invalidates the session watch', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(10_000));
      const session = fakeSession({ state: 'idle' });
      const host = new FakeHost({ sessions: [session], projects: [project], terminals: [terminalRecord('terminal-1', 1)], screen: idleScreen });
      const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', pollMs: 60_000 });
      services.push(service);

      let resolveScreen!: (value: string | undefined) => void;
      let markScreenStarted!: () => void;
      const screenStarted = new Promise<void>((resolve) => { markScreenStarted = resolve; });
      let holdNext = false;
      const baseScreen = host.terminals.screen.bind(host.terminals);
      host.terminals.screen = (id) => {
        if (!holdNext) return baseScreen(id);
        markScreenStarted();
        return new Promise<string | undefined>((resolve) => { resolveScreen = resolve; });
      };

      const unsubscribe = service.subscribe(session.id, () => undefined);
      await service.refreshStatus(session.id);
      expect(service.status(session.id).phase).toBe('idle');

      // Advance past boot stall window, hold the next screen read, then dispose while it is in flight.
      holdNext = true;
      vi.setSystemTime(new Date(80_000));
      const inFlight = service.refreshStatus(session.id);
      await screenStarted;
      service.dispose(session.id);
      resolveScreen(undefined);
      await inFlight;

      expect(service.status(session.id).phase).toBe('offline');
      expect(host.sessions.get(session.id)!.state).toBe('idle');
      expect(host.updates.some(patch => patch.state === 'waiting')).toBe(false);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers stale offline waiting to idle without overwriting failed, interrupted, unfinished runs, or active dialogs', async () => {
    const check = async (
      initialState: AgentSessionView['state'],
      opts: { unfinished?: boolean; dialog?: boolean; missingTerminal?: boolean } = {},
    ) => {
      const watch = new Watch('session-1');
      try {
        const session = fakeSession({ state: initialState });
        const host = new FakeHost({
          sessions: [session],
          projects: [project],
          terminals: opts.missingTerminal ? [] : [{ ...terminalRecord('terminal-1', 2), state: 'exited' }],
        });
        if (opts.unfinished) host.unfinished.push(sentRun);
        if (opts.missingTerminal) {
          host.dialogs.current = async () => { throw new Error('TERMINAL_NOT_FOUND'); };
        } else if (opts.dialog) {
          host.dialogs.current = async () => ({ id: 'dlg-1', kind: 'approval', revision: 1, title: 'Approve', options: [], actions: [], transport: 'terminal' } as never);
        }
        const service = new NativeService(cursorPort(host), { configDir: '/tmp/riffet-test', cliPath: 'cursor-agent' });
        services.push(service);
        await runUpdateStatus(service, watch, session);
        return host.sessions.get('session-1')!.state;
      } finally {
        watch.close();
      }
    };

    expect(await check('waiting')).toBe('idle');
    expect(await check('waiting', { missingTerminal: true })).toBe('idle');
    expect(await check('failed')).toBe('failed');
    expect(await check('interrupted')).toBe('interrupted');
    expect(await check('waiting', { unfinished: true })).toBe('waiting');
    expect(await check('waiting', { dialog: true })).toBe('waiting');
  });
});
