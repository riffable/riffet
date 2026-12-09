import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GROK_RUNTIME_BUDGET } from '@contracts';
import type { NativeStatus } from '@contracts';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import { readHookDrops, TurnLog, type HookEvent } from './bridge.js';
import { idleScreen, readGrokScreen, type GrokScreen } from './screen.js';
import { userRowNativeId } from './turns.js';

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface Launch {
  terminalId: string;
  epoch: number;
  nonce: string;
  marker: string;
  nativeSessionId: string;
  home: string;
  dropDir: string;
  model?: string;
  startedAt: number;
}

export interface Runtime {
  readonly host: AgentHost;
  readonly sessionId: string;
  readonly launch: Launch;
  readonly log: TurnLog;
  status: NativeStatus;
  stopped: boolean;
  /** The CLI has drawn its composer at least once. */
  started: boolean;
  screen?: GrokScreen;
  /** Prompts the hooks reported since attach. */
  prompts: number;
  /** A send pressed Enter; the CLI has not said it took the input (no `UserPromptSubmit` yet). */
  pending?: { prompts: number; at: number };
  permissionAt?: number;
  lastCancelAt?: number;
  receipted: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  draining?: Promise<void>;
  lastStatus?: string;
}

export interface Hub {
  readonly stateDir: string;
  closed: boolean;
  hookScript?: string;
  readonly runtimes: Map<string, Runtime>;
  readonly attaching: Map<string, Promise<Runtime | undefined>>;
  readonly opening: Map<string, Promise<unknown>>;
  readonly logs: Map<string, TurnLog>;
  /** Callbacks of waits that re-run when a session's state changes. */
  readonly watchers: Map<string, Set<() => void>>;
  logger?: { info(message: string): void; warn(message: string): void };
}

export function sessionRoot(hub: Hub, sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error('Grok Build session id is invalid');
  return join(hub.stateDir, 'sessions', sessionId);
}

export function turnLog(hub: Hub, sessionId: string): TurnLog {
  let log = hub.logs.get(sessionId);
  if (!log) {
    log = new TurnLog(join(sessionRoot(hub, sessionId), 'turns.jsonl'));
    hub.logs.set(sessionId, log);
  }
  return log;
}

export async function writeLaunch(hub: Hub, sessionId: string, launch: Launch): Promise<void> {
  const path = join(sessionRoot(hub, sessionId), 'launch.json');
  await mkdir(sessionRoot(hub, sessionId), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(launch), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readLaunch(hub: Hub, sessionId: string): Promise<Launch | undefined> {
  try {
    const value = JSON.parse(await readFile(join(sessionRoot(hub, sessionId), 'launch.json'), 'utf8')) as Partial<Launch>;
    const ok = typeof value.terminalId === 'string' && typeof value.nonce === 'string' && /^[a-f0-9]{48}$/.test(value.nonce)
      && typeof value.nativeSessionId === 'string' && typeof value.dropDir === 'string' && typeof value.home === 'string'
      && value.dropDir === join(sessionRoot(hub, sessionId), 'hooks');
    return ok ? (value as Launch) : undefined;
  } catch {
    return undefined;
  }
}

// Grok's terminal composer expands each pasted tab to four spaces, including folded pastes.
export const normalizePrompt = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').trimEnd();

export function notify(hub: Hub, sessionId: string): void {
  for (const wake of [...(hub.watchers.get(sessionId) ?? [])]) wake();
}

export function watch(hub: Hub, sessionId: string): (wake: () => void) => () => void {
  return wake => {
    const set = hub.watchers.get(sessionId) ?? new Set();
    hub.watchers.set(sessionId, set);
    set.add(wake);
    return () => {
      set.delete(wake);
      if (!set.size) hub.watchers.delete(sessionId);
    };
  };
}

export function detach(hub: Hub, sessionId: string): void {
  const runtime = hub.runtimes.get(sessionId);
  if (!runtime) return;
  runtime.stopped = true;
  clearTimeout(runtime.timer);
  hub.runtimes.delete(sessionId);
}

export function computeStatus(runtime: Runtime, nativeSessionId: string): NativeStatus {
  const connection = { state: 'connected' as const };
  const base = { ...(runtime.launch.model ? { model: runtime.launch.model } : {}) };
  const screen = runtime.screen;
  if (runtime.stopped) return { phase: 'offline', connection: { state: 'disconnected' } };
  if (!screen || (!runtime.started && !screen.ready)) {
    if (screen?.trust) return { phase: 'attention', connection, requiredAction: { reason: 'trust', target: 'terminal' }, ...base };
    return { phase: 'starting', connection: { state: 'reconnecting' }, ...base };
  }
  const pending = runtime.pending && runtime.pending.prompts === runtime.prompts && Date.now() - runtime.pending.at < GROK_RUNTIME_BUDGET.pendingInputMs;
  const turnOpen = runtime.log.open().some(turn => turn.nativeSessionId === nativeSessionId);
  const permission = screen.approval || (runtime.permissionAt !== undefined && turnOpen);
  if (permission) return { phase: 'attention', connection, ...base };
  if (turnOpen || screen.busy || screen.queued || pending) return { phase: 'busy', connection, ...base };
  if (screen.trust || !idleScreen(screen)) {
    return { phase: 'attention', connection, requiredAction: { reason: screen.trust ? 'trust' : 'terminal', target: 'terminal' }, ...base };
  }
  return { phase: 'idle', connection, ...base };
}

function publish(hub: Hub, runtime: Runtime): void {
  const nativeSessionId = runtime.host.view.session(runtime.sessionId)?.nativeSessionId ?? runtime.launch.nativeSessionId;
  runtime.status = computeStatus(runtime, nativeSessionId);
  const json = JSON.stringify(runtime.status);
  if (json !== runtime.lastStatus) {
    runtime.lastStatus = json;
    runtime.host.emit(runtime.sessionId, { type: 'status', status: runtime.status });
  }
  notify(hub, runtime.sessionId);
}

const iso = (at: number) => new Date(at).toISOString();

async function receipt(runtime: Runtime, event: HookEvent, promptId: string): Promise<void> {
  if (event.prompt === undefined) return;
  const want = normalizePrompt(event.prompt);
  const runs = await runtime.host.runs.find(runtime.sessionId, { unfinished: true });
  const run = runs.find(candidate => !candidate.nativeMessageId && !runtime.receipted.has(candidate.id)
    && normalizePrompt(candidate.renderedText ?? '') === want);
  if (!run) return;
  runtime.receipted.add(run.id);
  // The receipt names the id the transcript writes the user row under, so the timeline shows the prompt once.
  runtime.host.emitEvent(runtime.sessionId, {
    type: 'native_input_receipt',
    nativeId: userRowNativeId(promptId),
    nativeTurnId: promptId,
    runId: run.id,
    createdAt: iso(event.at),
    data: { commandId: run.commandId, content: { type: 'text', text: run.renderedText ?? '' } },
  });
}

async function handle(hub: Hub, runtime: Runtime, event: HookEvent): Promise<void> {
  const sid = runtime.host.view.session(runtime.sessionId)?.nativeSessionId ?? runtime.launch.nativeSessionId;
  const wake = () => runtime.host.transcript.wake(runtime.sessionId);
  const ended = (end: 'completed' | 'cancelled' | 'failed', error?: string) => {
    if (!event.promptId) return;
    runtime.permissionAt = undefined;
    if (runtime.log.end(sid, event.promptId, end, iso(event.at), error)) wake();
  };
  switch (event.kind) {
    case 'UserPromptSubmit':
      if (!event.promptId) return;
      runtime.permissionAt = undefined;
      if (runtime.log.start(sid, event.promptId, iso(event.at))) {
        runtime.prompts += 1;
        await receipt(runtime, event, event.promptId).catch(() => undefined);
        wake();
      }
      return;
    case 'Stop': return ended('completed');
    case 'StopCancelled': return ended('cancelled');
    case 'StopFailure': return ended('failed', [event.error, event.errorDetails].filter(Boolean).join(': ') || 'The turn failed');
    case 'Notification':
      if (event.notificationType === 'permission_prompt') runtime.permissionAt = Date.now();
      return;
    case 'SessionStart':
      if (event.sessionId && event.sessionId !== sid) hub.logger?.warn(`grok session ${runtime.sessionId}: CLI started session ${event.sessionId} (${event.source ?? 'unknown'}); rebinding is not supported`);
  }
}

/** Processes the hook drops of a session, one batch at a time. */
export function drain(hub: Hub, runtime: Runtime): Promise<void> {
  runtime.draining = (runtime.draining ?? Promise.resolve()).then(async () => {
    const nativeSessionId = runtime.host.view.session(runtime.sessionId)?.nativeSessionId ?? runtime.launch.nativeSessionId;
    const batch = await readHookDrops(runtime.launch.dropDir, runtime.launch.nonce, nativeSessionId);
    for (const event of batch.events) await handle(hub, runtime, event);
    await batch.settle();
  }).catch(() => undefined);
  return runtime.draining;
}

/** The terminal is gone: the turns still open ended with it. */
export async function exited(hub: Hub, runtime: Runtime): Promise<void> {
  await drain(hub, runtime);
  const message = 'The Grok Build CLI exited during the turn';
  for (const turn of runtime.log.open()) {
    // Recorded as the outcome too, so the transcript source ends the turn the same way when it reads it.
    const at = iso(Date.now());
    if (!runtime.log.end(turn.nativeSessionId, turn.promptId, 'interrupted', at, message)) continue;
    await runtime.host.transcript.endTurn(runtime.sessionId, turn.promptId, 'interrupted', at, message).catch(() => undefined);
  }
  runtime.host.transcript.wake(runtime.sessionId);
  runtime.stopped = true;
  runtime.status = { phase: 'offline', connection: { state: 'disconnected' } };
  runtime.host.emit(runtime.sessionId, { type: 'status', status: runtime.status });
  notify(hub, runtime.sessionId);
  detach(hub, runtime.sessionId);
}

export async function poll(hub: Hub, runtime: Runtime): Promise<void> {
  if (runtime.stopped || hub.closed) return;
  const session = runtime.host.view.session(runtime.sessionId);
  if (!session || session.terminalId !== runtime.launch.terminalId) return detach(hub, runtime.sessionId);
  const terminal = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
  if (!terminal || terminal.state === 'exited') return await exited(hub, runtime);
  await drain(hub, runtime);
  const screen = await runtime.host.terminals.screen(runtime.launch.terminalId, { fresh: true }).catch(() => undefined);
  if (screen !== undefined) {
    runtime.screen = readGrokScreen(screen);
    if (runtime.screen.ready) runtime.started = true;
    if (runtime.permissionAt !== undefined && !runtime.screen.approval && Date.now() - runtime.permissionAt > GROK_RUNTIME_BUDGET.permissionHintMs) {
      runtime.permissionAt = undefined;
    }
  }
  publish(hub, runtime);
}

export function schedule(hub: Hub, runtime: Runtime): void {
  clearTimeout(runtime.timer);
  if (runtime.stopped || hub.closed) return;
  const quiet = runtime.status.phase === 'idle';
  runtime.timer = setTimeout(() => {
    void poll(hub, runtime).catch(() => undefined).finally(() => schedule(hub, runtime));
  }, quiet ? GROK_RUNTIME_BUDGET.idlePollMs : GROK_RUNTIME_BUDGET.activePollMs);
  runtime.timer.unref?.();
}

/** Re-publishes the status after something changed it (a send pressed Enter). */
export function changed(hub: Hub, runtime: Runtime): void {
  publish(hub, runtime);
  schedule(hub, runtime);
}

export function attach(hub: Hub, host: AgentHost, sessionId: string): Promise<Runtime | undefined> {
  const existing = hub.attaching.get(sessionId);
  if (existing) return existing;
  const task = attachOnce(hub, host, sessionId).finally(() => {
    if (hub.attaching.get(sessionId) === task) hub.attaching.delete(sessionId);
  });
  hub.attaching.set(sessionId, task);
  return task;
}

async function attachOnce(hub: Hub, host: AgentHost, sessionId: string): Promise<Runtime | undefined> {
  if (hub.closed) return;
  const known = hub.runtimes.get(sessionId);
  if (known && !known.stopped) return known;
  const session = host.view.session(sessionId);
  if (!session?.terminalId || host.view.terminal(session.terminalId)?.state === 'exited') return;
  const launch = await readLaunch(hub, sessionId);
  if (!launch || launch.terminalId !== session.terminalId) return;
  const runtime: Runtime = {
    host, sessionId, launch, log: turnLog(hub, sessionId), stopped: false, started: false, prompts: 0, receipted: new Set(),
    status: { phase: 'starting', connection: { state: 'reconnecting' } },
  };
  hub.runtimes.set(sessionId, runtime);
  await poll(hub, runtime);
  if (!runtime.stopped) schedule(hub, runtime);
  return runtime.stopped ? undefined : runtime;
}
