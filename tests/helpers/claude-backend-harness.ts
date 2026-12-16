import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';
import type {
  NativeStatus, NativeWorkbenchEvent, Project, Run, Session, TerminalInfo,
} from '../../packages/contracts/src/index.js';
import type {
  NativeBackendHost, NativeBackendProfileConfig, NativeBackendSendRequest, NativeControlMessage, NativeDispatchBinding, NativeInteractionReceipt, NativePtyLaunchSpec,
} from '../../apps/server/src/backends/types.js';
import { TerminalDialogObserver } from '../../apps/server/src/backends/shared/terminal-dialogs.js';
import { interaction, respondInteraction, type DispatchDeps } from '../../apps/server/src/backends/service-dispatch.js';
import { AppError } from '../../apps/server/src/errors.js';
import { activityOfEvent } from '../../apps/server/src/journal/activity.js';
import { closeCompatSignals, configureCompatSignals, flushCompatSignals, readCompatSignals } from '../../apps/server/src/compat-signals.js';
import { JournalFeed } from '../../apps/server/src/journal/feed.js';
import { rowsOf } from '../../apps/server/src/journal/ingest-contract.js';
import { Journal } from '../../apps/server/src/journal/journal.js';
import { TranscriptIngest } from '../../apps/server/src/sync/ingest.js';
import { CLAUDE_CONFIG_SETTLE_MS, ClaudeBackendAdapter } from '../../apps/server/src/backends/claude/index.js';
import { claudeScreenInteraction } from '../../apps/server/src/backends/claude/screen-dialog.js';
import { servingKey } from '../../apps/server/src/journal/ingest.js';
import { ClaudeTranscriptSource } from '../../apps/server/src/backends/claude/transcript-source.js';
import type { ModelSourceProvider } from '@riffet/plugin-api';
import { awakeClock, surfaceFrameFromString, type TerminalSurfaceFrame } from '../../packages/plugin-api/src/kit/index.js';
import { fetchGatewayModels } from '../../apps/server/src/backends/shared/gateway-models.js';
import { provideModelSources } from '../../apps/server/src/backends/shared/model-source.js';

// The split spec files pull every production symbol through this one module; fixture helpers
// below are exported at their declarations.
export {
  randomUUID,
  execFile,
  spawn,
  existsSync,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  tmpdir,
  basename,
  dirname,
  join,
  DatabaseSync,
  TerminalDialogObserver,
  interaction,
  respondInteraction,
  AppError,
  activityOfEvent,
  closeCompatSignals,
  configureCompatSignals,
  flushCompatSignals,
  readCompatSignals,
  JournalFeed,
  rowsOf,
  Journal,
  TranscriptIngest,
  CLAUDE_CONFIG_SETTLE_MS,
  ClaudeBackendAdapter,
  claudeScreenInteraction,
  servingKey,
  ClaudeTranscriptSource,
  awakeClock,
  surfaceFrameFromString,
  fetchGatewayModels,
  provideModelSources,
};
export type {
  NativeStatus,
  NativeWorkbenchEvent,
  Project,
  Run,
  Session,
  TerminalInfo,
  NativeBackendHost,
  NativeBackendProfileConfig,
  NativeBackendSendRequest,
  NativeControlMessage,
  NativeDispatchBinding,
  NativeInteractionReceipt,
  NativePtyLaunchSpec,
  DispatchDeps,
  ModelSourceProvider,
  TerminalSurfaceFrame,
};

/**
 * What a drawn input box looks like. The screen only says whether the box is there to type into;
 * whether a turn runs comes from the transcript and the hooks.
 */
// Full-height tmux captures retain blank rows below the composer, including on first launch.
export const IDLE_STATUS = '✻ Worked for 1s · done 1:00 PM';
export const IDLE_SCREEN = [IDLE_STATUS, '', '─'.repeat(60), '❯ ', '─'.repeat(60), '    Opus 5 · ctx 30% · /tmp/project', '  ⏵⏵ auto mode on'].join('\n') + '\n'.repeat(40);
/** A pane whose input box has not been drawn: nothing to type into yet. */
export const BARE_SCREEN = 'Welcome to Claude Code\nloading…';

/**
 * A CLI stand-in for the two probes `available()` runs. The adapter launches `claude` for real even
 * in a test, so the only honest way to make it reach the launch path is an executable that answers
 * `--version` / `--help` the way the driver reads them.
 */
export const STUB_CLI = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2.1.252 (Claude Code)"
  exit 0
fi
echo "Usage: claude [options]"
echo "  --settings --session-id --resume --model --permission-mode"
`;

/** Creates the per-file temp root and the executable CLI stand-in the adapter probes. */
export async function createClaudeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'riffet-claude-test-'));
  const stubCli = join(root, 'claude-stub');
  await writeFile(stubCli, STUB_CLI, { mode: 0o755 });
  await chmod(stubCli, 0o755);
  return root;
}

export async function removeClaudeRoot(root: string): Promise<void> {
  if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
}

/** Record of a session as the store keeps it: every read is a fresh object, never a live reference. */
export class FakeStore {
  readonly patches: Array<Partial<Session>> = [];
  private record: Session;

  constructor(record: Session) { this.record = record; }

  get(): Session { return structuredClone(this.record); }

  update(patch: Partial<Session>): Session {
    this.patches.push({ ...patch });
    this.record = { ...this.record, ...patch };
    return this.get();
  }
}

export class FakeTerminals {
  /** Ids passed to `stop`, in call order. */
  readonly stopped: string[] = [];
  readonly screens = new Map<string, string | undefined>();
  private readonly byId = new Map<string, TerminalInfo>();
  private readonly observers = new Map<string, Set<(observation: { type: 'exit' | 'state'; terminal: TerminalInfo }) => void>>();
  private next = 1;

  create(projectId: string, sessionId: string, screen: string | undefined, id = `terminal-${this.next++}`): TerminalInfo {
    const terminal: TerminalInfo = {
      id, projectId, sessionId, title: 'Claude Agent', kind: 'native',
      state: 'running', persistent: true, epoch: 1, cols: 120, rows: 40, createdAt: '',
    };
    this.byId.set(terminal.id, terminal);
    this.screens.set(terminal.id, screen);
    return { ...terminal };
  }

  async get(id: string): Promise<TerminalInfo> {
    const terminal = this.byId.get(id);
    if (!terminal) throw new Error(`Terminal ${id} does not exist`);
    return { ...terminal };
  }

  async screen(id: string): Promise<string | undefined> {
    if (this.byId.get(id)?.state !== 'running') return undefined;
    return this.screens.get(id);
  }

  async stop(id: string): Promise<void> {
    this.stopped.push(id);
    const terminal = this.byId.get(id);
    if (terminal) this.byId.set(id, { ...terminal, state: 'exited' });
    for (const observer of this.observers.get(id) ?? []) {
      // TerminalService publishes both state and exit for the same process termination.
      observer({ type: 'state', terminal: { ...terminal!, state: 'exited' } });
      observer({ type: 'exit', terminal: { ...terminal!, state: 'exited' } });
    }
  }

  observe(id: string, callback: (observation: { type: 'exit' | 'state'; terminal: TerminalInfo }) => void): () => void {
    const group = this.observers.get(id) ?? new Set();
    group.add(callback);
    this.observers.set(id, group);
    return () => group.delete(callback);
  }
}

export interface FakeHarness {
  adapter: ClaudeBackendAdapter;
  host: NativeBackendHost;
  store: FakeStore;
  profile: NativeBackendProfileConfig;
  terminals: FakeTerminals;
  launches: NativePtyLaunchSpec[];
  savedTerminalId: string;
  transcriptPath: string;
  /** What one terminal transaction observes and writes; the test owns the screens it hands out. */
  control: FakeControl;
  getSession(): Session;
  /** What the control path reports from here on, and the events the driver sends outside its transcript (as `append`). */
  listen(): Heard[];
  /** Reads what the CLI has written, as the runtime's poll does. */
  read(): Promise<void>;
  /** The bridge a launched CLI is handed, exactly as `hook-cli.mjs` reads it. */
  deliver(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  deliverSessionStart(permissionMode: unknown): Promise<void>;
  /** Rebuild a runtime around a *saved* terminal the way `subscribe` does after a restart. */
  attachColdRuntime(expected: NativeStatus['phase']): Promise<void>;
  /**
   * Open the conversation the way the service does: launch, then bind the result to the record. A live
   * terminal left from an earlier run is taken over, so a test that wants a launch opens a session
   * whose saved terminal has gone (`fresh`, the default) — pass `takeover` to keep it.
   */
  open(options?: { takeover?: boolean }): Promise<{ nativeSessionId: string; terminalId?: string }>;
  holdNextLaunch(): { started: Promise<void>; release: () => void };
}

/**
 * The terminal transaction a send runs inside. `screens` is what successive `control.screen()` reads
 * return — the guard reads once before the paste, and every verification read after it takes the next
 * entry, repeating the last one — so a test can show the composer going from idle to stuck.
 */
export interface FakeControl {
  screens: string[];
  surfaceFrame?: () => Promise<TerminalSurfaceFrame | undefined>;
  reads: number;
  /** Pasted and not yet submitted. */
  typed?: string;
  /** What a styled capture returns, in order (the plain screen once exhausted). */
  styled?: string[];
  /** A surface holds the keyboard and drops pastes. */
  dropPastes?: boolean;
  readonly keys: string[][];
  readonly pastes: string[];
}

/** What a test hears: the control path, and the driver's events outside its transcript as `append`. */
export type Heard = NativeControlMessage | { type: 'append'; events: NativeWorkbenchEvent[] };

export interface ClaudeKitDeps {
  getRoot: () => string;
  cleaning: Array<() => Promise<void>>;
}

/**
 * Per-spec-file harness state. Each split file owns its temp root and cleaning list and passes them
 * in, so vitest workers never share a directory or cleanup queue.
 */
export function createClaudeKit(deps: ClaudeKitDeps) {
  let deliveries = 0;
  async function collectCompatSignals() {
    const dir = await mkdtemp(join(deps.getRoot(), 'compat-'));
    configureCompatSignals(dir);
    deps.cleaning.push(async () => { closeCompatSignals(dir); });
    return () => {
      flushCompatSignals();
      return readCompatSignals(dir);
    };
  }
  async function makeHarness(options: { savedTerminal?: 'live' | 'exited'; screen?: string; stateDir?: string } = {}): Promise<FakeHarness> {
    const stubCli = join(deps.getRoot(), 'claude-stub');
    const listeners: Heard[][] = [];
    const id = `session-${randomUUID()}`;
    const nativeSessionId = randomUUID();
    const configDir = join(deps.getRoot(), `config-${randomUUID()}`);
    const workspace = join(deps.getRoot(), `workspace-${randomUUID()}`);
    await mkdir(workspace, { recursive: true });
    // A saved conversation always has a transcript on disk; `--resume` is refused without one, and the
    // SessionStart hook is only trusted when it names this session's own file.
    const transcriptPath = join(configDir, 'projects', '-riffet-test', `${nativeSessionId}.jsonl`);
    await mkdir(join(configDir, 'projects', '-riffet-test'), { recursive: true });
    await writeFile(transcriptPath, '');

    const project: Project = { id: `project-${id}`, name: 'Project', cwd: workspace, createdAt: '', updatedAt: '' };
    const store = new FakeStore({
      id, projectId: project.id, kind: 'native', title: 'Claude', tags: [], state: 'idle',
      mode: 'agent', model: 'sonnet', approval: 'default', backendId: 'claude', backendProfileId: 'local',
      nativeSessionId, configRevision: 4, createdAt: '', updatedAt: '',
    });
    const profile: NativeBackendProfileConfig = {
      id: 'local', backendId: 'claude', name: 'Claude Code CLI',
      config: { executable: stubCli, configDir },
    };

    const terminals = new FakeTerminals();
    const savedTerminalId = 'terminal-saved';
    // A live terminal can be inspected and stopped; an exited one only proves the CLI is gone.
    terminals.create(project.id, id, options.savedTerminal === 'exited' ? undefined : options.screen ?? IDLE_SCREEN, savedTerminalId);
    if (options.savedTerminal === 'exited') await terminals.stop(savedTerminalId);
    else store.update({ terminalId: savedTerminalId });
    terminals.stopped.length = 0;

    const launches: NativePtyLaunchSpec[] = [];
    let held: { started: Promise<void>; gate: Promise<void>; markStarted: () => void } | undefined;
    const control: FakeControl = { screens: [IDLE_SCREEN], reads: 0, keys: [], pastes: [] };

    const requireSession = (sessionId: string): void => {
      if (sessionId !== id) throw new Error(`Unknown session ${sessionId}`);
    };
    const receipts = new Map<string, NativeInteractionReceipt>();
    const host = {
      getSession: (sessionId: string) => { requireSession(sessionId); return store.get(); },
      getProject: () => project,
      updateSession: (sessionId: string, patch: Partial<Session>) => { requireSession(sessionId); return store.update(patch); },
      bumpConfig: (sessionId: string, patch: Partial<Session>) => { requireSession(sessionId); return store.update({ ...patch, configRevision: (store.get().configRevision ?? 0) + 1 }); },
      setNativeSessionId: (sessionId: string, value: string | undefined, previousNativeSessionIds?: string[]) => {
        requireSession(sessionId);
        return store.update({ nativeSessionId: value, cursorSessionId: value, ...(previousNativeSessionIds ? { previousNativeSessionIds } : {}) });
      },
      emit: (sessionId: string, _message: NativeControlMessage) => { requireSession(sessionId); },
      emitEvent: (_sessionId: string, event: NativeWorkbenchEvent) => { for (const heard of listeners) heard.push({ type: 'append', events: [event] }); },
      saveRunMetrics: () => undefined,
      findRunIdByCommand: () => undefined,
      findRunIdByNativeMessage: () => undefined,
      stats: { recordUsage: () => undefined, observeEvents: () => undefined },
      getInteractionReceipt: (_sessionId: string, requestId: string) => receipts.get(requestId),
      saveInteractionReceipt: (_sessionId: string, requestId: string, receipt: NativeInteractionReceipt) => { receipts.set(requestId, receipt); return receipt; },
      readAttachment: async () => { throw new Error('No attachments in this test'); },
      commitDispatchFence: (_runId: string, _binding?: NativeDispatchBinding) => ({}),
      isRunCancelled: () => false,
      launchPty: async (_session: Session, launchProject: Project, spec: NativePtyLaunchSpec) => {
        launches.push(spec);
        const terminal = terminals.create(launchProject.id, id, IDLE_SCREEN);
        if (held) { held.markStarted(); await held.gate; }
        return terminal;
      },
      terminal: {
        get: (terminalId: string) => terminals.get(terminalId),
        screen: (terminalId: string) => terminals.screen(terminalId),
        paste: async () => undefined,
        sendKeys: async () => undefined,
        stop: (terminalId: string) => terminals.stop(terminalId),
        observe: (terminalId: string, callback: never) => terminals.observe(terminalId, callback),
        subscribe: () => () => undefined,
        withInteraction: async (_terminalId: string, task: (control: never) => Promise<unknown>) => task({
          ...(control.surfaceFrame ? { surfaceFrame: control.surfaceFrame } : {}),
          // A paste sits in an empty box until Enter takes it, the way the CLI draws it.
          screen: async (options?: { styled?: boolean }) => {
            if (options?.styled && control.styled?.length) return control.styled.shift();
            const screen = control.screens[Math.min(control.reads++, control.screens.length - 1)] ?? IDLE_SCREEN;
            const typed = control.typed?.includes('\n') ? `[Pasted text #1 +${control.typed.split('\n').length - 1} lines]` : control.typed;
            return typed === undefined ? screen : screen.replace(/^❯ $/m, `❯ ${typed}`);
          },
          keys: async (keys: string[]) => { control.keys.push(keys); if (keys.includes('Enter')) control.typed = undefined; },
          paste: async (text: string) => { control.pastes.push(text); if (!control.dropPastes) control.typed = text; },
        } as never),
      },
      withSessionLock: async <T>(_sessionId: string, operation: () => Promise<T> | T) => await operation(),
    } as unknown as NativeBackendHost;

    const adapter = new ClaudeBackendAdapter(options.stateDir ? { stateDir: options.stateDir } : undefined);
    const runs = new Map<string, Run>();
    host.listRuns = () => [...runs.values()];
    const send = adapter.send.bind(adapter);
    adapter.send = (host, request) => send(host, { ...request, commitDispatchFence: binding => {
      const recorded = request.commitDispatchFence(binding);
      if (!recorded?.native && binding) {
        runs.set(request.runId, {
          id: request.runId, commandId: request.commandId, sessionId: request.session.id, state: 'queued',
          prompt: request.input.text, createdAt: '', updatedAt: '',
          native: { ...binding, input: request.input, config: request.config, delivery: 'dispatching',
            attempt: 1, configRevision: 4, fingerprint: request.input.text, timings: { dispatchAt: Date.now() } },
        });
      }
      return recorded;
    } });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const ingest = new TranscriptIngest({ journal, source: () => adapter.transcript(host, store.get(), profile) });
    host.journal = journal;
    let transcript: NativeBackendHost['transcript'] = {
      activities: sessionId => ingest.activities(sessionId),
      follow: sessionId => ingest.follow(sessionId),
      pullMainTail: sessionId => ingest.pullMainTail(sessionId),
      drain: sessionId => ingest.drain(sessionId),
      endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
      withSource: (sessionId, task) => ingest.control(sessionId, task),
      wake: sessionId => ingest.wake(sessionId),
    };
    Object.defineProperty(host, 'transcript', {
      get: () => transcript,
      set: (replacement: NativeBackendHost['transcript']) => { ingest.close(); transcript = replacement; },
    });
    deps.cleaning.push(async () => { await adapter.close().catch(() => undefined); ingest.close(); });

    const deliver = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const spec = launches.at(-1);
      const url = spec?.env?.RIFFET_CLAUDE_HOOK_URL;
      const token = spec?.env?.RIFFET_CLAUDE_HOOK_TOKEN;
      if (!url || !token) throw new Error('The fake CLI was not handed a hook bridge');
      deliveries += 1;
      const response = await fetch(`${url}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ deliveryId: `delivery-${deliveries}`, payload }),
      });
      expect(response.status).toBe(200);
      return await response.json() as Record<string, unknown>;
    };

    return {
      adapter, host, store, profile, terminals, launches, savedTerminalId, transcriptPath, control,
      getSession: () => store.get(),
      listen: () => {
        const messages: Heard[] = [];
        listeners.push(messages);
        adapter.subscribe(host, store.get(), profile, message => messages.push(message));
        return messages;
      },
      read: async () => {
        const runtime = await (adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<{ monitor(): Promise<void>; refreshTranscript(): Promise<void> }> })
          .ensureRuntime(host, store.get(), project, profile, false);
        await runtime.monitor();
        await runtime.refreshTranscript();
      },
      deliver,
      deliverSessionStart: async (permissionMode: unknown) => {
        await deliver({
          hook_event_name: 'SessionStart', session_id: nativeSessionId,
          transcript_path: transcriptPath, permission_mode: permissionMode,
        });
      },
      attachColdRuntime: async (expected: NativeStatus['phase']) => {
        adapter.subscribe(host, store.get(), profile, () => undefined);
        await waitFor(() => (adapter.status(host, store.get()).phase === expected ? true : undefined));
      },
      open: async (openOptions: { takeover?: boolean } = {}) => {
        if (!openOptions.takeover) {
          const saved = store.get().terminalId;
          if (saved && (await terminals.get(saved).catch(() => undefined))?.state === 'running') {
            const recorded = [...terminals.stopped];
            await terminals.stop(saved);
            terminals.stopped.splice(0, terminals.stopped.length, ...recorded);
          }
        }
        const opened = await adapter.openOrResume(host, store.get(), project, profile);
        if (opened.terminalId) store.update({ terminalId: opened.terminalId, nativeSessionId: opened.nativeSessionId });
        return { nativeSessionId: opened.nativeSessionId ?? nativeSessionId, ...(opened.terminalId ? { terminalId: opened.terminalId } : {}) };
      },
      holdNextLaunch: () => {
        let markStarted!: () => void;
        let release!: () => void;
        const started = new Promise<void>(resolve => { markStarted = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        held = { started, gate, markStarted };
        return { started, release: () => { held = undefined; release(); } };
      },
    };
  }
  function watchNativeId(h: FakeHarness): NativeControlMessage[] {
    const messages: NativeControlMessage[] = [];
    const subscribe = (session: Session) => h.adapter.subscribe(h.host, session, h.profile, message => messages.push(message));
    let stop = subscribe(h.getSession());
    const setNativeSessionId = h.host.setNativeSessionId;
    h.host.setNativeSessionId = (sessionId, nativeSessionId, previousNativeSessionIds) => {
      const previousId = h.getSession().nativeSessionId;
      const session = setNativeSessionId(sessionId, nativeSessionId, previousNativeSessionIds);
      // Publishing a new id synchronously rebinds the service's existing watcher.
      if (nativeSessionId && nativeSessionId !== previousId) {
        stop();
        stop = subscribe(session);
      }
      return session;
    };
    deps.cleaning.push(async () => { stop(); });
    return messages;
  }
  return { makeHarness, collectCompatSignals, watchNativeId };
}

export async function waitFor<T>(read: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for the Claude runtime to settle');
}

/**
 * A setting picked in a client: the driver records it, the service writes it to the session, and the
 * idle CLI is relaunched for it once the picks stop.
 */
export async function commitPick(h: FakeHarness, patch: { model?: string; approval?: string }, profile: NativeBackendProfileConfig = h.profile) {
  const result = await h.adapter.configure(h.host, h.getSession(), profile, patch);
  h.store.update({ ...result, configRevision: (h.getSession().configRevision ?? 0) + 1 });
  h.adapter.afterConfigure(h.host, h.getSession(), profile);
  return result;
}

export async function pick(h: FakeHarness, patch: { model?: string; approval?: string }, profile: NativeBackendProfileConfig = h.profile) {
  const launched = h.launches.length;
  const result = await commitPick(h, patch, profile);
  await waitFor(() => (h.launches.length > launched ? true : undefined), CLAUDE_CONFIG_SETTLE_MS + 3_000);
  return result;
}

/** Appends transcript rows the way Claude Code writes them: one JSON line each. */
export async function appendRows(h: { transcriptPath: string; getSession(): Session }, ...rows: Array<Record<string, unknown>>): Promise<void> {
  const stamp = new Date().toISOString();
  await appendFile(h.transcriptPath, rows.map(row => `${JSON.stringify({ uuid: `row-${randomUUID()}`, timestamp: stamp, sessionId: h.getSession().nativeSessionId, ...row })}\n`).join(''));
}

export const humanRow = (promptId: string, text = 'work') => ({ type: 'user', promptId, origin: { kind: 'human' }, message: { role: 'user', content: text } });
export const durationRow = () => ({ type: 'system', subtype: 'turn_duration', durationMs: 5 });
export const stopSummaryRow = () => ({ type: 'system', subtype: 'stop_hook_summary', hookCount: 2, hookErrors: [], hookAdditionalContext: [], preventedContinuation: false });

/**
 * A background agent the way Claude Code lays it out beside the session file: a `.meta.json` naming the
 * `Agent` call that launched it (`requestShape: background`) and the agent's own transcript.
 */
export async function backgroundAgentFiles(h: { transcriptPath: string }, update: Record<string, unknown> = {}): Promise<void> {
  const directory = join(h.transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'agent-bg1.meta.json'), JSON.stringify({ agentType: 'sleeper', description: 'Sleeps', toolUseId: 'tool-bg-1', spawnDepth: 1, requestShape: 'background', ...update }));
  await writeFile(join(directory, 'agent-bg1.jsonl'), `${JSON.stringify({ type: 'user', uuid: 'bg-1', isSidechain: true, timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } })}\n`);
}

/** Committed main rows, using the same generation the clients serve. */
export const rows = (h: FakeHarness): NativeWorkbenchEvent[] => {
  const journal = h.host.journal!;
  return rowsOf(journal, servingKey(journal, h.getSession().id, 'main').key)
    .filter(row => !row.kind.startsWith('meta.')).map(row => row.payload as NativeWorkbenchEvent);
};

/** Keeping the background count in the Journal also covers tabs that have never opened. */
export const runningAgents = (h: FakeHarness): number => h.adapter.status(h.host, h.getSession()).activity?.background ?? 0;

/** Starts one and waits until the runtime has taken it into its state (the subagent directory is scanned once a second). */
export async function startBackgroundAgent(h: FakeHarness): Promise<void> {
  await backgroundAgentFiles(h);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await h.read();
    if (runningAgents(h) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The background agent never showed as running');
}

export async function finishBackgroundAgent(h: FakeHarness): Promise<void> {
  await backgroundAgentFiles(h, { finished: true });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await h.read();
    if (!runningAgents(h)) { await new Promise(resolve => setTimeout(resolve, 400)); return; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The background agent never finished');
}

/** The value of a launch flag, which is how a change reaches the CLI at all. */
export function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

/** Runs a hook the way Claude Code does: a shell command with the payload on stdin. */
export async function runHook(command: string, payload: Record<string, unknown>, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { env: { ...process.env, RIFFET_CLAUDE_HOOK_URL: '', RIFFET_CLAUDE_HOOK_TOKEN: '', ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify(payload));
  });
}
