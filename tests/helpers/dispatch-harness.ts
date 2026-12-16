// Shared mocks, fixtures and helpers for the dispatch* test suite.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include), and the production checks (check:layers / check:modules /
// check:perf) scan apps/server/src and packages rather than tests/. Every dispatch*.test.ts
// owns its own store/runtime and its own afterEach cleanup; nothing mutable is shared here.
import { randomUUID } from 'node:crypto';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../packages/contracts/src/index.js';
import { AppError } from '../../apps/server/src/errors.js';
import { Store } from '../../apps/server/src/store.js';
import { NativeDispatcher, type DispatchObservation, type NativeDispatcherBackend } from '../../apps/server/src/native/dispatch.js';
import type { NativeBackendTraits, NativeInterruptOptions, NativeInterruptOutcome } from '../../apps/server/src/backends/types.js';
import { CLAUDE_TRAITS } from '../../apps/server/src/backends/claude/index.js';
import { CODEX_TRAITS } from '../../apps/server/src/backends/codex/index.js';
import { DSH_TRAITS } from '../../apps/server/src/backends/dsh/index.js';
import { seedNativeRun } from '../../apps/server/src/store/testing.js';

/** The traits the Cursor plugin declares (`plugins/riffet/cursor/backend.ts`): the dispatcher reads traits, never a backend id. */
const CURSOR_TRAITS: NativeBackendTraits = { settlesSlashOnSubmit: true, untaggedEcho: true, ownsSessionObservation: true, resumesByNativeId: true, terminalName: 'Cursor' };
const TRAITS: Record<string, NativeBackendTraits> = { cursor: CURSOR_TRAITS, claude: CLAUDE_TRAITS, codex: CODEX_TRAITS, traex: CODEX_TRAITS, dsh: DSH_TRAITS };

const input = (text: string) => ({ text, attachmentIds: [], context: [] });
const config = { model: 'gpt-5.6-luna', mode: 'agent' };
const pause = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, description: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await pause();
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeEvent(sessionId: string, sequence: number, type: string, text: string): NativeWorkbenchEvent {
  return {
    sequence,
    nativeId: `native-${sequence}`,
    sessionId,
    type,
    data: { content: { text } },
    createdAt: new Date(sequence).toISOString(),
  };
}

class FakeNative {
  readonly listeners = new Map<string, (message: DispatchObservation) => void>();
  readonly correctionListeners = new Set<(sessionId: string, message: DispatchObservation) => void>();
  readonly writes: Array<{ sessionId: string; text: string }> = [];
  deliverCalls: string[] = [];
  subscribeCalls = 0;
  events: NativeWorkbenchEvent[] = [];
  /**
   * Each conversation's CLI is idle until something is written to it, then working on it; a status it
   * emits is its status from then on. Setting `currentStatus` stages every conversation at once.
   */
  private defaultStatus: NativeStatus = { phase: 'idle' };
  private readonly statuses = new Map<string, NativeStatus>();
  get currentStatus(): NativeStatus { return this.defaultStatus; }
  set currentStatus(status: NativeStatus) { this.defaultStatus = status; this.statuses.clear(); }
  /** Stages one conversation's status. */
  setStatus(sessionId: string, status: NativeStatus) { this.statuses.set(sessionId, status); }
  /** Whether a write starts a turn the status then reports (`busy`). */
  busyOnWrite = true;
  initialStatus?: NativeStatus;
  statusCalls = 0;
  emittedStatusCount = 0;
  failBeforeWrite?: Error;
  failBeforeWriteOnce?: Error;
  failAfterWrite?: Error;
  echoOnWrite = false;
  echoDuringDelivery = false;
  interruptCalls = 0;
  interruptOptions: Array<NativeInterruptOptions | undefined> = [];
  interruptOperation?: () => Promise<void>;
  /** Mirrors the Cursor backend, the only one that declares `supportsInitialPromptArgs`. */
  argvInitialPrompt = true;
  /** Whether the backend replaces its turn itself (`deliverNow`), like Cursor's follow-up queue. */
  sendNow = false;
  readonly nowWrites: string[] = [];
  failNowBeforeWrite?: Error;

  constructor(private readonly store: Store) {}

  traits(backendId: string): NativeBackendTraits { return TRAITS[backendId] ?? {}; }
  /** True while the backend's plugin is still starting. */
  starting = false;
  pending(): boolean { return this.starting; }
  async supportsInitialPromptArgs(): Promise<boolean> { return this.argvInitialPrompt; }
  async supportsSendNow(): Promise<boolean> { return this.sendNow; }

  async deliverNow(session: Session, text: string, beforeWrite: Parameters<FakeNative['deliver']>[2]) {
    if (this.failNowBeforeWrite) throw this.failNowBeforeWrite;
    this.nowWrites.push(text);
    await this.deliver(session, text, beforeWrite);
  }

  subscribe(sessionId: string, listener: (message: DispatchObservation) => void) {
    this.subscribeCalls++;
    this.listeners.set(sessionId, listener);
    if (this.initialStatus) listener({ type: 'status', status: this.initialStatus });
    return () => this.listeners.delete(sessionId);
  }

  subscribeCorrections(listener: (sessionId: string, message: DispatchObservation) => void) {
    this.correctionListeners.add(listener);
    return () => { this.correctionListeners.delete(listener); };
  }

  async snapshot(sessionId: string) {
    const nativeSessionId = this.store.getSession(sessionId).cursorSessionId;
    return { events: [...this.events], status: this.statuses.get(sessionId) ?? this.currentStatus, ...(nativeSessionId ? { nativeSessionId } : {}) };
  }

  status(sessionId: string): NativeStatus {
    this.statusCalls++;
    return this.statuses.get(sessionId) ?? this.currentStatus;
  }

  async interrupt(_session: Session, options?: NativeInterruptOptions): Promise<void> {
    this.interruptCalls++;
    this.interruptOptions.push(options);
    await this.interruptOperation?.();
  }

  async deliver(session: Session, text: string, beforeWrite: (info: { terminalId: string; epoch: number; chatId?: string; baselineSequence?: number }) => void) {
    this.deliverCalls.push(session.id);
    if (this.failBeforeWriteOnce) {
      const error = this.failBeforeWriteOnce;
      this.failBeforeWriteOnce = undefined;
      throw error;
    }
    if (this.failBeforeWrite) throw this.failBeforeWrite;
    const { nativeSessionId, events } = await this.snapshot(session.id);
    beforeWrite({ terminalId: session.terminalId!, epoch: 1, baselineSequence: events.at(-1)?.sequence ?? 0, ...(nativeSessionId ? { chatId: nativeSessionId } : {}) });
    this.writes.push({ sessionId: session.id, text });
    if (this.busyOnWrite) this.statuses.set(session.id, { phase: 'busy' });
    if (this.echoOnWrite) {
      const sequence = Math.max(0, ...this.events.map((event) => event.sequence)) + 1;
      const echo = makeEvent(session.id, sequence, 'user_message_chunk', text);
      this.events.push(echo);
      if (this.echoDuringDelivery) this.emit(session.id, { type: 'events', events: [echo] });
    }
    if (this.failAfterWrite) throw this.failAfterWrite;
  }

  /** A status heard is the provider's status from then on. */
  emit(sessionId: string, message: DispatchObservation) {
    if (message.type === 'status') { this.emittedStatusCount++; this.statuses.set(sessionId, message.status); }
    const direct = this.listeners.get(sessionId);
    if (direct) direct(message);
    else if (message.type === 'events') for (const listener of this.correctionListeners) listener(sessionId, message);
  }
}

class FakeProtocolBackend extends FakeNative {
  sendCount = 0;
  /** A protocol backend owns its own send path; it never takes a launch-argv prompt. */
  override argvInitialPrompt = false;

  async sendRun(session: Session, run: import('../../packages/contracts/src/index.js').Run, commitDispatchFence: (binding?: import('../../apps/server/src/backends/types.js').NativeDispatchBinding) => import('../../packages/contracts/src/index.js').Run): Promise<void> {
    this.sendCount++;
    const details = run.native!;
    commitDispatchFence({ backendId: 'codex', nativeSessionId: session.nativeSessionId ?? 'thread-protocol', baselineSequence: 0, renderedText: details.input.text, resolvedConfig: details.config });
    const user = { ...makeEvent(session.id, 1, 'user_message_chunk', details.input.text), data: { commandId: run.commandId, content: { text: details.input.text } } };
    const answer = makeEvent(session.id, 2, 'agent_message_chunk', 'Done');
    // As the journal feed reports the turn's end, for the run its start names.
    const end = { ...makeEvent(session.id, 3, 'run_completed', ''), data: { commandId: run.commandId } };
    this.events = [user, answer, end];
    this.currentStatus = { phase: 'busy' };
    this.emit(session.id, { type: 'events', events: [user] });
    this.emit(session.id, { type: 'events', events: [answer] });
    this.emit(session.id, { type: 'status', status: this.currentStatus });
    this.emit(session.id, { type: 'events', events: [end] });
    this.currentStatus = { phase: 'idle' };
    this.emit(session.id, { type: 'status', status: this.currentStatus });
  }
}

/** What the Cursor plugin's runtime does with a launch hook: a refusal becomes `NATIVE_LAUNCH_ABORTED`. */
async function runBeforeSpawn(beforeSpawn: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!beforeSpawn) return;
  try { await beforeSpawn(); }
  catch (error) { throw new AppError('NATIVE_LAUNCH_ABORTED', error instanceof Error ? error.message : 'Launch was aborted before the CLI started', 409, { reason: error instanceof AppError ? error.code : undefined }); }
}

class FakeRuntime {
  readonly ensureCalls: string[] = [];
  readonly ensureOptions: Array<{ initialPrompt?: string } | undefined> = [];
  activeCalls = 0;
  maxConcurrent = 0;
  blockedSessionId?: string;
  gate?: Promise<void>;
  ensureError?: Error;
  /**
   * Attach a terminal to the session on first ensure, mirroring the production side effect of
   * `NativeRuntimeManager.ensure`. Phase 1 added the argv initial-prompt branch which triggers
   * whenever the session has no live terminal; tests that exercise the paste path need a
   * terminal attached so they stay on the legacy branch. See
   * plans/replicated-gathering-hammock.md.
   */
  attachTerminal: ((session: Session) => void) | undefined;

  async withSession<T>(_sessionId: string, action: () => Promise<T>): Promise<T> {
    this.activeCalls++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.activeCalls);
    try { return await action(); }
    finally { this.activeCalls--; }
  }

  /** CLIs started with their prompt on argv, i.e. ones that got past `beforeSpawn`. */
  readonly argvSpawns: string[] = [];
  /** Holds the worker after the CLI has spawned, before `ensure` returns: a crash window. */
  afterSpawn?: Promise<void>;
  /** Thrown after the fence went down, as the terminal service refusing the launch before any process exists. */
  spawnError?: Error;

  async ensure(session: Session, options?: { initialPrompt?: string; beforeSpawn?: () => void | Promise<void> }): Promise<void> {
    this.ensureCalls.push(session.id);
    this.ensureOptions.push(options?.initialPrompt !== undefined ? { initialPrompt: options.initialPrompt } : options && {});
    if (this.blockedSessionId === session.id && this.gate) await this.gate;
    if (this.ensureError) throw this.ensureError;
    // Mirrors `NativeRuntimeManager.ensureLocked`: the fence hook runs right before the spawn.
    if (options?.initialPrompt !== undefined) {
      await runBeforeSpawn(options.beforeSpawn);
      if (this.spawnError) throw this.spawnError;
      this.argvSpawns.push(options.initialPrompt);
    }
    this.attachTerminal?.(session);
    if (this.afterSpawn) await this.afterSpawn;
  }
}

function setup() {
  const store = new Store(':memory:');
  const project = store.createProject(`/tmp/native-dispatch-${randomUUID()}`, 'Dispatcher test');
  const createSession = () => store.createSession({ projectId: project.id, kind: 'native', model: config.model, mode: config.mode, cursorSessionId: `chat-${randomUUID()}` });
  const accept = (sessionId: string, commandId: string, text: string) => store.acceptNativeRun(sessionId, commandId, input(text), config, 0);
  const workspace = { readAttachment: async () => { throw new Error('This test does not use attachments'); } };
  // Phase 1: production `runtime.ensure()` writes `session.terminalId` on first spawn. The
  // dispatcher's new argv initial-prompt branch triggers whenever the session has no live
  // terminal, so tests that exercise the paste path need a terminal attached. Default every
  // `FakeRuntime` instance here to the paste-path mode; tests that want to exercise the argv
  // branch call `runtime.attachTerminal = undefined` and read `runtime.ensureOptions`.
  const attachTerminal = (session: Session) => {
    const current = store.getSession(session.id);
    if (current.terminalId) return;
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId });
    saveNativeTerminal(store, store.getSession(session.id));
  };
  const makeRuntime = () => {
    const runtime = new FakeRuntime();
    runtime.attachTerminal = attachTerminal;
    return runtime;
  };
  return { store, project, createSession, accept, workspace, makeRuntime };
}

function saveNativeTerminal(store: Store, session: Session, state: TerminalInfo['state'] = 'running', epoch = 12, kind: TerminalInfo['kind'] = 'cursor'): TerminalInfo {
  return store.saveTerminal({
    id: session.terminalId!, projectId: session.projectId, sessionId: session.id,
    title: 'Cursor Agent', kind, state, persistent: true, epoch, cols: 80, rows: 24,
    createdAt: new Date(0).toISOString(),
  });
}

function seedDeliveredRun(
  store: Store,
  session: Session,
  runId: string,
  delivery: Extract<NativeDeliveryState, 'input_sent' | 'observed' | 'uncertain'>,
  options: { terminalState?: TerminalInfo['state']; terminalKind?: TerminalInfo['kind']; receipt?: boolean; epoch?: number; timings?: Record<string, number> } = {},
) {
  const terminalId = `terminal-${session.id}`;
  const updatedSession = store.updateSession(session.id, { terminalId, state: 'running' });
  const terminal = saveNativeTerminal(store, updatedSession, options.terminalState, options.epoch, options.terminalKind);
  const run = store.getRun(runId);
  return seedNativeRun(store, runId, ['queued'], {
    delivery,
    stage: delivery === 'uncertain' ? 'runtime_exit' : delivery === 'observed' ? 'executing' : 'confirmation',
    terminalId: terminal.id,
    terminalEpoch: 8,
    cursorSessionId: updatedSession.cursorSessionId,
    renderedText: run.native?.renderedText ?? run.prompt,
    baselineSequence: 0,
    ...(options.receipt === false ? {} : { nativeMessageId: 'native-receipt-1' }),
    timings: options.timings ?? {
      dispatchAt: nowForTest() - 1_100, inputSentAt: nowForTest() - 1_000, ...(delivery === 'observed' ? { firstOutputAt: nowForTest() - 500 } : {}),
    },
  }, {
    state: delivery === 'observed' ? 'running' : delivery === 'uncertain' ? 'interrupted' : 'queued',
    ...(delivery === 'uncertain' ? { error: 'CLI 已退出，消息执行结果尚未确认。' } : {}),
  })!;
}

function dispatcher(store: Store, native: FakeNative, runtime: FakeRuntime, workspace: object, confirmationMs = 60_000) {
  // Runtime/workspace are intentionally narrow test doubles; Store and dispatcher transitions are real.
  return new NativeDispatcher(store, native as never, runtime as never, workspace as never, { intervalMs: 60_000, confirmationMs });
}

function nowForTest(): number { return Date.now(); }

export { CURSOR_TRAITS, TRAITS, input, config, pause, until, deferred, makeEvent, FakeNative, FakeProtocolBackend, runBeforeSpawn, FakeRuntime, setup, saveNativeTerminal, seedDeliveredRun, dispatcher, nowForTest };
