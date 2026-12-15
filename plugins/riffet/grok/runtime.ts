import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GROK_RUNTIME_BUDGET } from '@contracts';
import type { NativeStatus } from '@contracts';
import type { AgentContext, AgentHost, AgentRunRef } from '@riffet/plugin-api/experimental/agent';
import { samePathSync, verifyTerminalInputRelease, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { readHookDrops, TurnLog, type HookEvent } from './bridge.js';
import { GROK_SURFACE_PROFILE, grokComposerEmpty, GrokSurfaceReader, idleScreen, normalizeGrokDraft, type GrokScreen, type GrokSurface } from './screen.js';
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
  readonly surface: GrokSurfaceReader;
  status: NativeStatus;
  stopped: boolean;
  /** The CLI has drawn its composer at least once. */
  started: boolean;
  screen?: GrokScreen;
  lastSurface?: GrokSurface;
  surfaceDriftReported?: boolean;
  retrying?: boolean;
  /** Incremented by `requestInterrupt` so an in-flight send wait releases the lock without writing. */
  interruptSeq: number;
  /** Prompts the hooks reported since attach. */
  prompts: number;
  /** A send pressed Enter; the CLI has not said it took the input (no `UserPromptSubmit` yet). */
  pending?: { prompts: number; at: number };
  permissionAt?: number;
  lastCancelAt?: number;
  receipted: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  surfaceUnwatch?: () => void;
  surfaceWatchRoi?: number;
  pushedFrame?: TerminalSurfaceFrame;
  composerDraft?: boolean;
  polling?: Promise<void>;
  pollAgain?: boolean;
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
      && typeof value.nativeSessionId === 'string' && typeof value.dropDir === 'string' && Boolean(value.dropDir) && typeof value.home === 'string'
      && samePathSync(value.dropDir, join(sessionRoot(hub, sessionId), 'hooks'));
    return ok ? (value as Launch) : undefined;
  } catch {
    return undefined;
  }
}

// Grok's terminal composer expands each pasted tab to four spaces, including folded pastes.
export const normalizePrompt = normalizeGrokDraft;

export function notify(hub: Hub, sessionId: string): void {
  for (const wake of [...(hub.watchers.get(sessionId) ?? [])]) wake();
}

export function requestInterrupt(hub: Hub, sessionId: string): void {
  const runtime = hub.runtimes.get(sessionId);
  if (!runtime || runtime.stopped) return;
  runtime.interruptSeq += 1;
  notify(hub, sessionId);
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
  runtime.pollAgain = false;
  clearTimeout(runtime.timer);
  runtime.timer = undefined;
  runtime.surfaceUnwatch?.();
  runtime.surfaceUnwatch = undefined;
  runtime.surfaceWatchRoi = undefined;
  runtime.pushedFrame = undefined;
  runtime.composerDraft = false;
  runtime.surface.dispose();
  hub.runtimes.delete(sessionId);
}

export function computeStatus(runtime: Runtime, nativeSessionId: string): NativeStatus {
  const connection = { state: 'connected' as const };
  const base = { ...(runtime.launch.model ? { model: runtime.launch.model } : {}) };
  const screen = runtime.screen;
  const reading = runtime.lastSurface?.reading;
  if (runtime.stopped) return { phase: 'offline', connection: { state: 'disconnected' } };
  if (!screen || (!runtime.started && !screen.ready)) {
    if (screen?.trust) return { phase: 'attention', connection, requiredAction: { reason: 'trust', target: 'terminal' }, ...base };
    if (reading?.escalationReady) return { phase: 'attention', connection, requiredAction: { reason: 'terminal', target: 'terminal' }, ...base };
    return { phase: 'starting', connection: { state: 'reconnecting' }, ...base };
  }
  const pending = runtime.pending && runtime.pending.prompts === runtime.prompts && Date.now() - runtime.pending.at < GROK_RUNTIME_BUDGET.pendingInputMs;
  const openTurn = runtime.log.open().filter(turn => turn.nativeSessionId === nativeSessionId).at(-1);
  const turnOpen = Boolean(openTurn);
  const activeTurn = openTurn ? { nativeSessionId, turnId: openTurn.promptId } : undefined;
  const permission = screen.approval || (runtime.permissionAt !== undefined && turnOpen);
  if (permission) return { phase: 'attention', connection, ...(activeTurn ? { activeTurnId: activeTurn.turnId, activeTurn } : {}), requiredAction: { reason: 'terminal', target: 'terminal' }, ...base };
  if (turnOpen || screen.busy || screen.queued || pending) {
    return {
      phase: 'busy', connection,
      ...(activeTurn ? { activeTurnId: activeTurn.turnId, activeTurn } : {}),
      ...(runtime.retrying ? { notice: 'Grok Build cannot reach the model endpoint and is retrying; stop the turn or check provider settings.', noticeLevel: 'warning' as const } : {}),
      ...base,
    };
  }
  if (screen.trust) return { phase: 'attention', connection, requiredAction: { reason: 'trust', target: 'terminal' }, ...base };
  const draftOnly = Boolean(
    reading
    && reading.keyboard === 'main_composer'
    && reading.draft === 'foreignDraft'
    && !reading.escalationReady
    && screen.ready
    && !screen.busy
    && !screen.approval
    && !screen.queued,
  );
  if (draftOnly) return { phase: 'idle', connection, ...base };
  if (reading?.escalationReady || !idleScreen(screen)) {
    return { phase: 'attention', connection, requiredAction: { reason: 'terminal', target: 'terminal' }, ...base };
  }
  return { phase: 'idle', connection, ...base };
}

function publish(hub: Hub, runtime: Runtime): void {
  const nativeSessionId = runtime.host.view.session(runtime.sessionId)?.nativeSessionId ?? runtime.launch.nativeSessionId;
  runtime.status = computeStatus(runtime, nativeSessionId);
  const reading = runtime.lastSurface?.reading;
  runtime.composerDraft = Boolean(
    runtime.status.phase === 'idle'
    && reading?.keyboard === 'main_composer'
    && reading.draft === 'foreignDraft',
  );
  const json = JSON.stringify([runtime.status, runtime.composerDraft]);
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
  if (runtime.stopped || hub.closed || runtime.surface.isInteracting) return;
  const session = runtime.host.view.session(runtime.sessionId);
  if (!session || session.terminalId !== runtime.launch.terminalId) return detach(hub, runtime.sessionId);
  const terminal = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
  if (!terminal || terminal.state === 'exited') return await exited(hub, runtime);
  await drain(hub, runtime);
  if (runtime.stopped || hub.closed || runtime.surface.isInteracting) return;
  const nativeSessionId = session.nativeSessionId ?? runtime.launch.nativeSessionId;
  const turnOpen = runtime.log.open().some(turn => turn.nativeSessionId === nativeSessionId);
  const pushed = runtime.pushedFrame;
  runtime.pushedFrame = undefined;
  let frame: TerminalSurfaceFrame | undefined;
  let surface: GrokSurface | undefined;
  if (pushed) {
    const observed = runtime.surface.observePushed(pushed, terminal, { observe: true, nativeTurnOpen: turnOpen });
    if (observed) {
      frame = pushed;
      surface = observed;
    }
  }
  if (!surface) {
    frame = await runtime.surface.capture(runtime.host.terminals, terminal, { fresh: true }).catch(() => undefined);
    const checked = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
    if (!checked || checked.state === 'exited') return await exited(hub, runtime);
    if (checked.epoch !== terminal.epoch || runtime.surface.isInteracting) return;
    surface = frame
      ? runtime.surface.inspect(frame, terminal, { observe: true, nativeTurnOpen: turnOpen })
      : await runtime.surface.observeMissing(terminal);
  }
  if (runtime.stopped || hub.closed || runtime.surface.isInteracting) return;
  runtime.lastSurface = surface;
  runtime.screen = surface.state;
  runtime.retrying = surface.retrying;
  if (surface.state.ready) {
    runtime.started = true;
    if (runtime.surfaceUnwatch && runtime.surfaceWatchRoi !== GROK_SURFACE_PROFILE.watchRowsFromBottom) {
      attachSurfaceWatch(hub, runtime);
    }
  }
  if (surface.reading.escalationReady && frame) {
    if (!runtime.surfaceDriftReported) {
      runtime.surfaceDriftReported = true;
      const zones = Object.entries(surface.reading.zones).filter(([, value]) => value)
        .map(([name, value]) => `${name}=[${value!.left},${value!.top},${value!.right},${value!.bottom}]`).join(' ');
      hub.logger?.warn(`[riffet] Grok surface unknown: ${surface.reading.reason ?? 'foreground_unknown'} ${frame.cols}x${frame.rows}${zones ? ` ${zones}` : ''}`);
      runtime.host.reportSurfaceDrift?.(frame, surface.reading);
    }
  } else if (!surface.reading.escalationReady) {
    runtime.surfaceDriftReported = false;
  }
  if (runtime.permissionAt !== undefined && !surface.state.approval && Date.now() - runtime.permissionAt > GROK_RUNTIME_BUDGET.permissionHintMs) {
    runtime.permissionAt = undefined;
  }
  publish(hub, runtime);
}

/** Passive release check: verifies an idle, empty, unowned composer and (when required) a strictly later completed turn. */
export async function checkInputRelease(
  hub: Hub,
  host: AgentHost,
  context: AgentContext,
  run: AgentRunRef,
  requireLaterTurn: boolean,
): Promise<boolean> {
  const sessionId = context.session.id;
  const runtime = await attach(hub, host, sessionId);
  if (!runtime || runtime.stopped) return false;
  const session = host.view.session(sessionId);
  if (!session || session.archivedAt || session.terminalHold || session.terminalId !== runtime.launch.terminalId) return false;
  const nativeSessionId = session.nativeSessionId ?? runtime.launch.nativeSessionId;
  if (run.nativeSessionId && run.nativeSessionId !== nativeSessionId) return false;
  return verifyTerminalInputRelease({
    terminals: host.terminals,
    terminalId: runtime.launch.terminalId,
    requireUnowned: requireLaterTurn,
    verify: async terminal => {
      await drain(hub, runtime);
      if (runtime.log.open().some(turn => turn.nativeSessionId === nativeSessionId)) return false;
      if (requireLaterTurn) {
        const anchor = run.dispatchAt ?? run.inputSentAt;
        if (anchor === undefined || !runtime.log.hasCompletedAfter(nativeSessionId, anchor)) return false;
      }
      const frame = await runtime.surface.capture(host.terminals, terminal, { fresh: true }).catch(() => undefined);
      if (!frame || frame.paneDead || frame.paneInMode || frame.truncated || frame.grid.truncated) return false;
      const surface = runtime.surface.inspect(frame, terminal, { observe: false, nativeTurnOpen: false });
      return surface.reading.foreground === 'ready'
        && grokComposerEmpty(surface)
        && !surface.state.approval
        && !surface.state.trust
        && !surface.state.queued;
    },
    postVerify: () => !runtime.stopped && !runtime.log.open().some(turn => turn.nativeSessionId === nativeSessionId),
  });
}

function wakePoll(hub: Hub, runtime: Runtime): void {
  if (runtime.stopped || hub.closed || runtime.surface.isInteracting) return;
  if (runtime.polling) {
    runtime.pollAgain = true;
    return;
  }
  clearTimeout(runtime.timer);
  runtime.timer = undefined;
  const task = poll(hub, runtime)
    .catch(() => undefined)
    .finally(() => {
      if (runtime.polling === task) runtime.polling = undefined;
      if (runtime.pollAgain && !runtime.stopped && !hub.closed) {
        runtime.pollAgain = false;
        wakePoll(hub, runtime);
      } else {
        schedule(hub, runtime);
      }
    });
  runtime.polling = task;
}

export function schedule(hub: Hub, runtime: Runtime): void {
  clearTimeout(runtime.timer);
  runtime.timer = undefined;
  if (runtime.stopped || hub.closed) return;
  const quiet = runtime.status.phase === 'idle';
  runtime.timer = setTimeout(() => {
    runtime.timer = undefined;
    wakePoll(hub, runtime);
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

function attachSurfaceWatch(hub: Hub, runtime: Runtime): void {
  if (runtime.stopped || hub.closed || !runtime.host.terminals.watchSurface) return;
  // Watch the full viewport during startup so a fullscreen trust prompt is never skipped; once ready, restrict to bottom ROI.
  const wantRoi = runtime.started ? GROK_SURFACE_PROFILE.watchRowsFromBottom : 0;
  if (runtime.surfaceUnwatch && runtime.surfaceWatchRoi === wantRoi) return;
  runtime.surfaceUnwatch?.();
  runtime.surfaceUnwatch = undefined;
  runtime.surfaceWatchRoi = undefined;
  try {
    runtime.surfaceUnwatch = runtime.surface.watch(
      runtime.host.terminals,
      runtime.launch.terminalId,
      frame => {
        if (!runtime.pushedFrame || frame.epoch !== runtime.pushedFrame.epoch || frame.frameId > runtime.pushedFrame.frameId) {
          runtime.pushedFrame = frame;
        }
        wakePoll(hub, runtime);
      },
      {
        mode: 'sync_or_quiet',
        quietMs: 80,
        maxIntervalMs: 300,
        deltaOnly: true,
        ...(wantRoi !== undefined ? { watchRowsFromBottom: wantRoi } : {}),
        onResume: () => wakePoll(hub, runtime),
      },
    );
    runtime.surfaceWatchRoi = wantRoi;
  } catch {
    // Terminal unavailable or rejected watch; periodic timer remains active.
  }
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
    host, sessionId, launch, log: turnLog(hub, sessionId), surface: new GrokSurfaceReader(host.terminals),
    stopped: false, started: false, interruptSeq: 0, prompts: 0, receipted: new Set(),
    status: { phase: 'starting', connection: { state: 'reconnecting' } },
  };
  hub.runtimes.set(sessionId, runtime);
  await poll(hub, runtime);
  if (hub.closed && !runtime.stopped) {
    detach(hub, sessionId);
    return undefined;
  }
  if (!runtime.stopped) {
    attachSurfaceWatch(hub, runtime);
    schedule(hub, runtime);
  }
  return runtime.stopped ? undefined : runtime;
}
