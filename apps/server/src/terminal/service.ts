import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type {
  NativeBackendId, Project, TerminalAppearance, TerminalCommandBlock, TerminalGridDiagnostics,
  TerminalInfo, TerminalPatchInput, TerminalProcessSummary, TerminalProfile, TerminalRecordingStatus,
  TerminalServerMessage, TerminalSignalName, TerminalSignalTarget, TerminalSnapshotInfo,
} from '../../../../packages/contracts/src/index.js';
import { TERMINAL_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { AppError, requireString } from '../errors.js';
import { sessionIdEnv } from '../session-identity.js';
import { snapshot, type ProcessRow } from '../process/index.js';
import { stopInstances } from '../process/stop.js';
import { assertTaskWorkspaceAvailable } from '../task-workspace-identity.js';
import { Store } from '../store.js';
import { deriveSessionState, sessionStatePatch } from '../backends/service.js';
import { resolveTerminalAppearance, sameTerminalAppearance } from './appearance.js';
import { launchArgAccepted } from './launch-args.js';
import { MAX_UNIX_SOCKET_PATH_BYTES } from './mux-client.js';
import {
  MuxHost,
  type MuxPaneProcess,
  type MuxPasteOptions,
  type MuxSearchResult,
  type MuxSendKeysOptions,
  type MuxStatus,
  type MuxSurfaceWatchOptions,
} from './mux-host.js';
import { PaneInspector } from './pane-inspection.js';
import { inspectTerminalProcesses, signalTerminalProcesses } from './process-inspector.js';
import { TerminalRecordings } from './recordings.js';
import { TerminalSnapshotStore } from './snapshot-store.js';
import { detectShellKind, prepareShellLaunch } from './shell-integration.js';
import { TerminalStream } from './stream.js';
import { SurfaceWatchHub } from './surface-watch.js';
import {
  MuxTerminalHost, type TerminalHostPasteHooks,
} from './terminal-host.js';
import { interactionBusyError, TerminalLock } from './terminal-lock.js';
import {
  BACKGROUND_COLS, BACKGROUND_ROWS, closeRuntimeTransport, defaultShell, HISTORY_LIMIT,
  isAgentTerminal, isWarmupTerminal, LAUNCH_MARKER, MAX_INPUT_CHARS, MAX_UNACKED_CHARS,
  overlayRuntimeTerminalState, restoreAgentTerminalFocus, SCREEN_CACHE_MS, suppressesViewerFocusOut,
  validDimension, warmupOf,
  type InteractionTransaction, type PaneProcess, type ScreenRead, type TerminalBehaviour,
  type TerminalBehaviourSource, type TerminalCreateInput, type TerminalInteractionControl,
  type TerminalEvent, type TerminalLaunchEnv, type TerminalObservation, type TerminalObserver, type TerminalRuntime,
  type TerminalServiceOptions, type TerminalSubscribeOptions, type TerminalSubscription,
  type TerminalSurfaceListener, type TerminalWarmupMetadata, type Viewer, type WarmupTerminalInfo,
} from './shared.js';

export {
  isAgentTerminal, isWarmupTerminal, MAX_UNACKED_CHARS, SCREEN_CACHE_MS, warmupOf,
  type MuxSearchResult, type MuxSurfaceWatchOptions, type PaneProcess, type TerminalBehaviour,
  type TerminalBehaviourSource, type TerminalCreateInput, type TerminalInteractionControl,
  type TerminalLaunchEnv, type TerminalObservation, type TerminalObserver,
  type TerminalServiceOptions, type TerminalSubscribeOptions, type TerminalSubscription,
  type TerminalSurfaceListener, type TerminalWarmupMetadata, type WarmupTerminalInfo,
};

export class TerminalService {
  private readonly stateDir: string;
  private readonly socketDirectory: string;
  /** Kept as a resolved compatibility barrier; restoration is now scoped to one terminal. */
  private readonly ready = Promise.resolve();
  private readonly restorations = new Map<string, Promise<void>>();
  private readonly finalizations = new Map<string, Promise<void>>();
  private runtime = new Map<string, TerminalRuntime>();
  private readonly attachFailures = new Map<string, number>();
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  private readonly idleDetachTimers = new Map<string, NodeJS.Timeout>();
  private listeners = new Map<string, Set<Viewer>>();
  private observers = new Map<string, Set<TerminalObserver>>();
  private readonly liveCreations = new Map<string, Promise<TerminalInfo>>();
  private readonly seenLaunchEnv = { managed: new Set<string>(), secrets: new Set<string>() };
  private readonly screenReads = new Map<string, ScreenRead>();
  private readonly stopping = new Set<string>();
  private shuttingDown = false;
  private previousWarmupsEnded?: Promise<void>;
  /** Fires when browser control clears or `riffet-mux` reconnects on a bound native session's terminal. */
  onSessionInputAvailable?: (sessionId: string) => void;

  private readonly locks: TerminalLock;
  private readonly muxHost: MuxHost;
  private readonly host: MuxTerminalHost;
  private readonly inspector: PaneInspector;
  private readonly streams: TerminalStream;
  private readonly surfaceWatchers: SurfaceWatchHub;
  private readonly snapshots: TerminalSnapshotStore;
  private readonly recordings: TerminalRecordings;

  constructor(private readonly store: Store, private readonly options: TerminalServiceOptions) {
    const stateDir = resolve(options.stateDir);
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    const muxCandidate = join(stateDir, 'cw-00000000000000000000.sock');
    if (Buffer.byteLength(muxCandidate) <= MAX_UNIX_SOCKET_PATH_BYTES) {
      this.socketDirectory = stateDir;
    } else {
      const folder = `riffet-${process.getuid?.() ?? 'user'}-${createHash('sha256').update(stateDir).digest('hex').slice(0, 12)}`;
      const tmpCandidate = join(tmpdir(), folder);
      this.socketDirectory = Buffer.byteLength(join(tmpCandidate, 'cw-00000000000000000000.sock')) <= MAX_UNIX_SOCKET_PATH_BYTES
        ? tmpCandidate
        : join('/tmp', folder);
      mkdirSync(this.socketDirectory, { recursive: true, mode: 0o700 });
      chmodSync(this.socketDirectory, 0o700);
    }
    this.locks = new TerminalLock({
      isShuttingDown: () => this.shuttingDown,
      isStopping: id => this.stopping.has(id),
      onInvalidate: id => { this.screenReads.delete(id); },
    });
    this.muxHost = new MuxHost({
      stateDir: this.stateDir,
      socketDirectory: this.socketDirectory,
      runtime: this.runtime,
      getTerminalIds: () => new Map(this.store.listTerminals().map(item => [item.id, item])),
      ...(options.muxLimits ? { limits: options.muxLimits } : {}),
    });
    this.snapshots = new TerminalSnapshotStore(stateDir);
    this.recordings = new TerminalRecordings(stateDir, this.muxHost, id => this.store.findTerminal(id));
    this.host = new MuxTerminalHost({
      muxHost: this.muxHost,
      processEnv: extra => this.processEnv(extra),
      stateDir: this.stateDir,
    });
    this.inspector = new PaneInspector({
      store,
      runtime: this.runtime,
      muxHost: this.muxHost,
      host: this.host,
      ready: this.ready,
      surfaceGeneration: id => this.locks.surfaceGeneration(id),
      ensureRestored: id => this.ensureRestored(id),
    });
    this.streams = new TerminalStream({
      store,
      muxHost: this.muxHost,
      host: this.host,
      idleDetachMs: options.idleDetachMs,
      runtime: this.runtime,
      listeners: this.listeners,
      observers: this.observers,
      attachFailures: this.attachFailures,
      snapshotTimers: this.snapshotTimers,
      idleDetachTimers: this.idleDetachTimers,
      finalizations: this.finalizations,
      stopping: this.stopping,
      isShuttingDown: () => this.shuttingDown,
      hasExclusiveOperation: id => this.locks.isBusy(id),
      waitUntilFree: id => this.locks.waitUntilFree(id),
      ensureRestored: id => this.ensureRestored(id),
      resizeWindow: (id, cols, rows) => this.resizeWindow(id, cols, rows),
      behaviourFor: (kind, sessionId, backendId) => this.behaviourFor(kind, sessionId, backendId),
      notifySessionInputAvailable: terminal => this.notifySessionInputAvailable(terminal),
      onTerminalNotice: options.onTerminalNotice,
      onMuxSurfaceFrame: (id, runtime, payload, reason) => this.surfaceWatchers.handleFrame(id, runtime, payload, reason),
      onMuxAttached: (id, runtime, reattached) => { this.surfaceWatchers.syncAttached(id, runtime); if (reattached) this.restoreAgentFocus(id, runtime); },
      hasSurfaceWatchers: id => this.surfaceWatchers.hasWatchers(id),
      onClearSurfaceWatchers: id => { this.surfaceWatchers.delete(id); },
    });
    this.surfaceWatchers = new SurfaceWatchHub({
      store,
      runtime: this.runtime,
      muxHost: this.muxHost,
      inspector: this.inspector,
      locks: this.locks,
      isShuttingDown: () => this.shuttingDown,
      ensureRestored: id => this.ensureRestored(id),
      cancelIdleDetach: id => this.streams.cancelIdleDetach(id),
      scheduleIdleDetach: id => this.streams.scheduleIdleDetach(id),
      readFreshSurfaceFrame: id => this.surfaceFrame(id, { fresh: true }),
    });
  }

  async create(project: Project, input: TerminalCreateInput = {}): Promise<TerminalInfo> {
    await this.ready;
    const currentProject = this.store.getProject(project.id);
    if (currentProject.cwd !== project.cwd) throw new AppError('PROJECT_MISMATCH', 'Project directory changed before terminal creation', 409);
    const kind = input.kind ?? 'shell';
    if (kind === 'shell' && !input.sessionId && currentProject.archivedAt) throw new AppError('PROJECT_ARCHIVED', 'Project is archived', 409);
    if (this.shuttingDown) throw new AppError('TERMINAL_SERVICE_CLOSED', 'Terminal service is shutting down', 503);
    if (input.sessionId) {
      const session = this.store.getSession(input.sessionId);
      if (session.projectId !== currentProject.id) throw new AppError('PROJECT_SESSION_MISMATCH', 'Conversation does not belong to this project', 409);
    }
    if (kind === 'native' && !input.sessionId) throw new AppError('NATIVE_LAUNCH_REQUIRED', 'A native terminal needs a linked session and an adapter launch specification', 400);
    this.assertLaunchSpec(kind, input, currentProject);
    if (input.reuseLive && input.sessionId) {
      const currentCreation = this.liveCreations.get(input.sessionId);
      if (currentCreation) return currentCreation;
      const existing = this.store.listTerminals().find(item => item.sessionId === input.sessionId && item.kind === kind && item.state !== 'exited');
      if (existing) {
        await this.ensureRestored(existing.id);
        const restored = this.store.getTerminal(existing.id);
        if (restored.state !== 'exited') return restored;
      }
      const creation = this.createTerminal(currentProject, { ...input, kind });
      this.liveCreations.set(input.sessionId, creation);
      try { return await creation; }
      finally { if (this.liveCreations.get(input.sessionId) === creation) this.liveCreations.delete(input.sessionId); }
    }
    return await this.createTerminal(currentProject, { ...input, kind });
  }

  /** Every kind but a shell runs a process an adapter chose; it is checked here, whoever asks. */
  private assertLaunchSpec(kind: TerminalInfo['kind'], input: TerminalCreateInput, project: Project): void {
    if (kind === 'shell') return;
    const spec = input.launchSpec;
    if (!spec) throw new AppError('NATIVE_LAUNCH_REQUIRED', 'A native terminal needs a linked session and an adapter launch specification', 400);
    if (spec.cwd !== project.cwd) throw new AppError('NATIVE_LAUNCH_CWD_INVALID', 'Native terminal cwd must match its project workspace', 400);
    if (!spec.command || spec.command.length > 4096 || /[\0\r\n]/.test(spec.command)
      || !Array.isArray(spec.args) || spec.args.length > 200 || !spec.args.every(launchArgAccepted)) {
      throw new AppError('NATIVE_LAUNCH_INVALID', 'Native terminal launch command is invalid', 400);
    }
    for (const [key, value] of Object.entries({ ...spec.env, ...spec.secretEnv })) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 64 * 1024 || /[\0\r\n]/.test(value)) {
        throw new AppError('NATIVE_LAUNCH_ENV_INVALID', 'Native terminal environment is invalid', 400);
      }
    }
  }

  private async createTerminal(currentProject: Project, input: TerminalCreateInput & { kind: TerminalInfo['kind'] }): Promise<TerminalInfo> {
    await assertTaskWorkspaceAvailable(currentProject);
    await this.host.prepareCreate();
    const kind = input.kind;
    const cols = validDimension(input.cols, isAgentTerminal(kind) ? BACKGROUND_COLS : 80);
    const rows = validDimension(input.rows, isAgentTerminal(kind) ? BACKGROUND_ROWS : 24);
    const appearance = resolveTerminalAppearance(input.appearance ?? (input.sessionId ? this.store.getSession(input.sessionId).terminalAppearance : undefined));
    const terminalId = randomUUID();
    const behaviour = this.behaviourFor(kind, input.sessionId, input.warmup?.backendId);
    const profile = kind === 'shell' ? this.resolveProfile(input.profileId) : undefined;
    const launchCwd = kind === 'shell' ? this.resolveShellCwd(input.cwd ?? profile?.cwd, currentProject.cwd) : currentProject.cwd;
    const title = input.title?.trim().slice(0, 120) || profile?.name || behaviour?.title || (kind === 'shell' ? 'Shell' : kind === 'login' ? 'Login' : 'Native Agent');
    const info: TerminalInfo = {
      id: terminalId,
      projectId: currentProject.id,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      title,
      kind,
      host: 'mux',
      state: 'running',
      persistent: true,
      epoch: 0,
      cols,
      rows,
      ...(appearance ? { appearance } : {}),
      ...(kind === 'shell' ? { cwd: launchCwd } : {}),
      createdAt: new Date().toISOString(),
      ...(input.warmup ? { warmup: input.warmup } : {}),
    };
    this.prepareSocketDirectory();
    const { command, args, extraEnv, env: commandEnv } = this.commandFor(kind, input, profile);
    // The conversation id lets the agent's own shell-spawned AIF tooling resolve this session
    // (`scripts/aif-runtime.ts#resolveActiveSessionId`) instead of scanning the whole worktree.
    const sessionEnv = input.sessionId ? sessionIdEnv(input.sessionId) : {};
    const launchExtraEnv = Object.keys(sessionEnv).length ? { ...(extraEnv ?? {}), ...sessionEnv } : extraEnv;
    const secretEnv = kind === 'shell' ? {} : input.launchSpec?.secretEnv ?? {};
    for (const name of Object.keys(secretEnv)) this.seenLaunchEnv.secrets.add(name);
    const launchMarker = kind !== 'shell' && LAUNCH_MARKER.test(input.launchSpec?.launchMarker ?? '') ? input.launchSpec!.launchMarker : undefined;
    try {
      await this.host.create({
        terminalId,
        kind,
        command,
        args,
        cwd: launchCwd,
        cols,
        rows,
        commandEnv,
        extraEnv: launchExtraEnv,
        secretEnv,
        appearance,
        launchMarker,
      });
      if (kind === 'shell' && !input.sessionId && this.store.getProject(currentProject.id).archivedAt) {
        throw new AppError('PROJECT_ARCHIVED', 'Project is archived', 409);
      }
      this.store.saveTerminal(info);
      if (input.sessionId) {
        const linked = this.store.getSession(input.sessionId);
        this.store.updateSession(input.sessionId, {
          terminalId,
          ...(isAgentTerminal(kind) && !input.preserveSessionState
            ? sessionStatePatch(linked, deriveSessionState({ current: linked.state, phase: 'starting' }))
            : {}),
        });
      }
      await this.streams.attach(info);
      return this.withRuntime(this.store.getTerminal(terminalId));
    } catch (error) {
      const stopped = await this.host.kill(terminalId).then(() => true, () => false);
      const stored = this.store.listTerminals().find(item => item.id === terminalId);
      if (stored && stopped) {
        const updated = this.store.updateTerminal(terminalId, { state: 'exited', ownerId: undefined, epoch: stored.epoch + 1 });
        this.streams.emit(terminalId, { type: 'state', terminal: updated });
        this.streams.clearObservers(terminalId);
        this.surfaceWatchers.delete(terminalId);
        this.streams.reportLinkedTerminal(updated, false);
      } else {
        this.surfaceWatchers.delete(terminalId);
      }
      if (error instanceof AppError) throw error;
      throw new AppError('TERMINAL_CREATE_FAILED', 'Could not create the persistent terminal', 503);
    }
  }

  async list(): Promise<TerminalInfo[]> {
    await this.ready;
    const terminals = this.listSnapshot();
    await this.restoreMany(terminals.map(item => item.id));
    return terminals
      .map(item => this.store.getTerminal(item.id))
      .filter(item => item.state !== 'exited' && !isWarmupTerminal(item))
      .map(item => overlayRuntimeTerminalState(item, this.runtime.get(item.id)));
  }

  /** The hot list of live or detached panes; old records remain readable by id. */
  listSnapshot(): TerminalInfo[] {
    return this.store.listActiveTerminals()
      .filter(item => !isWarmupTerminal(item))
      .map(item => overlayRuntimeTerminalState(item, this.runtime.get(item.id)));
  }

  async get(id: string): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    const info = this.store.getTerminal(id);
    return overlayRuntimeTerminalState(info, this.runtime.get(info.id));
  }

  patch(id: string, input: TerminalPatchInput): TerminalInfo {
    const info = this.shellTerminal(id);
    if (info.sessionId) throw new AppError('INVALID_TERMINAL_KIND', 'Only standalone shell terminals can be edited', 409);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('INVALID_TERMINAL_PATCH', 'Expected a terminal patch object', 400);
    const patch: Partial<TerminalInfo> = {};
    if (input.title !== undefined) {
      if (input.title !== null && typeof input.title !== 'string') throw new AppError('INVALID_TERMINAL_TITLE', 'Terminal title must be a string or null', 400);
      const customTitle = input.title?.trim().slice(0, 120) || undefined;
      patch.customTitle = customTitle;
      patch.title = customTitle ?? (basename(info.cwd ?? this.store.getProject(info.projectId).cwd) || 'Shell');
    }
    if (input.agentWritable !== undefined) {
      if (typeof input.agentWritable !== 'boolean') throw new AppError('INVALID_TERMINAL_PATCH', 'agentWritable must be a boolean', 400);
      patch.agentWritable = input.agentWritable;
    }
    if (!Object.keys(patch).length) return this.withRuntime(info);
    const updated = this.store.updateTerminal(id, patch);
    this.streams.emit(id, { type: 'state', terminal: updated });
    return this.withRuntime(updated);
  }

  subscribeEvents(id: string, listener: (event: TerminalEvent) => void): () => void {
    this.shellTerminal(id);
    return this.streams.subscribeEvents(id, listener);
  }

  async inspectProcesses(id: string): Promise<TerminalProcessSummary> {
    this.publicTerminal(id);
    const info = await this.get(id);
    const status = info.state === 'exited' ? { alive: false, cols: info.cols, rows: info.rows } : await this.requireMuxStatus(id);
    return inspectTerminalProcesses(info, status, this.muxHost);
  }

  async signalProcesses(id: string, input: { signal: TerminalSignalName; target: TerminalSignalTarget }) {
    this.publicTerminal(id);
    if (!input || !['SIGINT', 'SIGTERM', 'SIGKILL'].includes(input.signal) || !['foreground', 'tree'].includes(input.target)) {
      throw new AppError('INVALID_TERMINAL_SIGNAL', 'Choose a terminal signal and target', 400);
    }
    const info = await this.get(id);
    if (info.state === 'exited' || this.stopping.has(id)) throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    const status = await this.requireMuxStatus(id);
    if (!status.alive || this.stopping.has(id)) throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    return signalTerminalProcesses({ ...status, commandRunning: status.commandRunning ?? info.commandRunning }, input);
  }

  startRecording(id: string): Promise<TerminalRecordingStatus> { return this.recordingOperation(id, 'start'); }
  stopRecording(id: string): Promise<TerminalRecordingStatus> { return this.recordingOperation(id, 'stop'); }
  recordingStatus(id: string): Promise<TerminalRecordingStatus> { return this.recordingOperation(id, 'status'); }

  recordingFilePath(id: string): string | undefined {
    this.publicTerminal(id);
    return this.recordings.filePath(id);
  }

  private recordingOperation(id: string, operation: 'start' | 'stop' | 'status'): Promise<TerminalRecordingStatus> {
    return this.recordings.run(async () => {
      this.publicTerminal(id);
      const info = await this.get(id);
      if (operation === 'start') {
        if (info.state === 'exited' || this.stopping.has(id)) throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
        const status = await this.requireMuxStatus(id);
        if (!status.alive || this.stopping.has(id)) throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
        if (status.passwordInput || info.passwordInput) throw new AppError('PASSWORD_INPUT_ACTIVE', 'Terminal is waiting for a password', 409);
      }
      const runtime = this.runtime.get(id);
      const result = await this.recordings[info.state === 'exited' ? 'status' : operation](info);
      if (runtime && this.runtime.get(id) === runtime && runtime.recording !== result.active) {
        runtime.recording = result.active;
        this.streams.emit(id, { type: 'state', terminal: this.store.getTerminal(id) });
      }
      return result;
    });
  }

  async saveSnapshot(id: string): Promise<TerminalSnapshotInfo | undefined> {
    this.shellTerminal(id);
    if (this.shuttingDown) return undefined;
    return this.saveLiveSnapshot(await this.get(id));
  }

  getSnapshot(id: string): TerminalSnapshotInfo | undefined {
    this.shellTerminal(id);
    return this.snapshots.get(id);
  }

  private saveLiveSnapshot(info: TerminalInfo, deadline?: number): Promise<TerminalSnapshotInfo | undefined> {
    return this.snapshots.capture(info, this.muxHost, () => {
      const latest = this.store.findTerminal(info.id);
      return Boolean(latest && latest.state !== 'exited' && !this.stopping.has(info.id) && !this.runtime.get(info.id)?.passwordInput);
    }, deadline);
  }

  private shellTerminal(id: string): TerminalInfo {
    const info = this.publicTerminal(id);
    if (info.kind !== 'shell') throw new AppError('INVALID_TERMINAL_KIND', 'This operation requires a shell terminal', 409);
    return info;
  }

  private publicTerminal(id: string): TerminalInfo {
    const info = this.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    return info;
  }

  private async requireMuxStatus(id: string): Promise<MuxStatus> {
    const status = await this.muxHost.status(id);
    if (!status) throw new AppError('MUX_STATUS_UNKNOWN', 'Terminal status could not be confirmed', 503);
    return status;
  }

  /** The kind is the launch's (`native` unless given); the reservation is a session's terminal once claimed. */
  async createWarmup(project: Project, input: Omit<TerminalCreateInput, 'sessionId' | 'warmup' | 'reuseLive'> & { warmup: TerminalWarmupMetadata }): Promise<WarmupTerminalInfo> {
    await this.endPreviousWarmupsOnce();
    await this.ready;
    if (this.shuttingDown) throw new AppError('TERMINAL_SERVICE_CLOSED', 'Terminal service is shutting down', 503);
    const currentProject = this.store.getProject(project.id);
    if (currentProject.cwd !== project.cwd) throw new AppError('PROJECT_MISMATCH', 'Project directory changed before terminal creation', 409);
    if (!input.warmup.nativeSessionId) throw new AppError('WARMUP_CHAT_ID_REQUIRED', 'A native warmup needs its reserved conversation id', 409);
    if (!input.warmup.ownerToken || !input.warmup.resourceKey || input.warmup.expiresAt <= Date.now()) {
      throw new AppError('INVALID_WARMUP', 'Native warmup reservation is invalid or expired', 409);
    }
    const kind = input.kind ?? 'native';
    if (kind === 'shell' || kind === 'login') throw new AppError('INVALID_WARMUP', 'Only an agent process can be held ahead of its session', 409);
    this.assertLaunchSpec(kind, input, currentProject);
    return await this.createTerminal(currentProject, { ...input, kind }) as WarmupTerminalInfo;
  }

  async listWarmups(ownerToken?: string): Promise<WarmupTerminalInfo[]> {
    return this.store.listTerminals().filter(isWarmupTerminal)
      .filter(item => item.state !== 'exited')
      .filter(item => ownerToken === undefined || item.warmup.ownerToken === ownerToken)
      .map(item => ({ ...item, warmup: warmupOf(item) }));
  }

  async extendWarmup(id: string, input: { ownerToken: string; resourceKey: string; expiresAt: number }): Promise<WarmupTerminalInfo> {
    await this.ensureRestored(id);
    if (this.stopping.has(id)) throw new AppError('WARMUP_CLAIM_STALE', 'Native startup reservation is no longer available', 409);
    const info = this.store.getTerminal(id);
    if (!isWarmupTerminal(info) || info.warmup.ownerToken !== input.ownerToken || info.warmup.resourceKey !== input.resourceKey) {
      throw new AppError('WARMUP_CLAIM_STALE', 'Native startup reservation is no longer available', 409);
    }
    if (!Number.isFinite(input.expiresAt) || input.expiresAt <= Date.now()) {
      throw new AppError('INVALID_WARMUP', 'Native startup reservation expiry is invalid', 409);
    }
    return this.store.saveTerminal({ ...info, warmup: { ...warmupOf(info), expiresAt: input.expiresAt } } as WarmupTerminalInfo) as WarmupTerminalInfo;
  }

  /** Atomically converts an unused temporary CLI into the requested native session. */
  async claimWarmup(id: string, input: { ownerToken: string; resourceKey: string; sessionId: string }): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    if (this.stopping.has(id)) throw new AppError('WARMUP_CLAIM_STALE', 'Native startup reservation is no longer available', 409);
    const info = this.store.getTerminal(id);
    if (!isWarmupTerminal(info) || info.warmup.ownerToken !== input.ownerToken || info.warmup.resourceKey !== input.resourceKey) {
      throw new AppError('WARMUP_CLAIM_STALE', 'Native startup reservation is no longer available', 409);
    }
    if (info.warmup.expiresAt <= Date.now()) {
      await this.stopWarmup(id, input.ownerToken);
      throw new AppError('WARMUP_EXPIRED', 'Native startup reservation expired', 409);
    }
    if (info.state !== 'running') throw new AppError('WARMUP_NOT_READY', 'Native startup reservation is not attached and ready', 409);
    const session = this.store.getSession(input.sessionId);
    if (session.projectId !== info.projectId || session.kind !== 'native') {
      throw new AppError('WARMUP_PROJECT_MISMATCH', 'Native startup reservation belongs to another project', 409);
    }
    if (!sameTerminalAppearance(session.terminalAppearance, info.appearance)) {
      throw new AppError('WARMUP_APPEARANCE_MISMATCH', 'Native startup reservation uses a different terminal appearance', 409);
    }
    if (session.terminalId && session.terminalId !== id) {
      const linked = this.store.getTerminal(session.terminalId);
      if (linked.state !== 'exited') throw new AppError('SESSION_TERMINAL_EXISTS', 'Conversation already has a running terminal', 409);
    }
    const { warmup: _warmup, ...claimed } = info;
    const updated = this.store.saveTerminal({ ...claimed, sessionId: input.sessionId, ownerId: undefined, epoch: info.epoch + 1 });
    this.store.updateSession(input.sessionId, { terminalId: id, nativeSessionId: warmupOf(info).nativeSessionId, state: 'running', error: undefined });
    this.streams.emit(id, { type: 'state', terminal: updated });
    return updated;
  }

  endPreviousWarmupsOnce(): Promise<void> { return this.previousWarmupsEnded ??= this.endPreviousWarmups(); }

  private async endPreviousWarmups(): Promise<void> {
    const previous = this.store.listTerminals().filter(info => info.state !== 'exited' && isWarmupTerminal(info));
    await Promise.allSettled(previous.map(info => this.stopWarmup(info.id, (info as WarmupTerminalInfo).warmup.ownerToken)));
  }

  async stopWarmup(id: string, ownerToken: string): Promise<boolean> {
    await this.ensureRestored(id);
    return await this.stopRestored(id, ownerToken);
  }

  subscribe(id: string, callback: (message: TerminalServerMessage) => void, options: TerminalSubscribeOptions = {}): TerminalSubscription {
    return this.streams.subscribe(id, callback, options);
  }

  observe(id: string, callback: TerminalObserver): () => void {
    return this.streams.observe(id, callback);
  }

  /** True when `watchSurface` for `id` is backed by live `riffet-mux` frame pushes. */
  supportsSurfaceWatch(id: string): boolean {
    const info = this.store.findTerminal(id);
    return Boolean(info && info.state !== 'exited');
  }

  /**
   * Registers a reference-counted event-driven surface watcher for a terminal.
   * Aggregates options across all active watchers, re-issuing `watch_surface` whenever
   * the merged watch profile changes and `unwatch_surface` at zero.
   */
  watchSurface(
    id: string,
    listener: TerminalSurfaceListener,
    options?: MuxSurfaceWatchOptions,
  ): () => void {
    return this.surfaceWatchers.watch(id, listener, options);
  }

  private async resizeWindow(id: string, cols: number, rows: number): Promise<void> {
    await this.locks.withSurfaceMutation(id, () => this.host.resize(id, cols, rows));
  }

  private withRuntime(info: TerminalInfo): TerminalInfo {
    return overlayRuntimeTerminalState(info, this.runtime.get(info.id));
  }

  async claim(id: string, clientId: string, takeover = false, openingSocketClosed?: () => boolean): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    requireString(clientId, 'clientId', 200);
    await this.locks.waitUntilFree(id);
    if (openingSocketClosed?.()) throw new AppError('TERMINAL_CONTROL_STALE', 'Terminal connection closed before claiming control', 409);
    const info = this.store.getTerminal(id);
    if (info.state !== 'running') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    if (info.ownerId && info.ownerId !== clientId && !takeover) throw new AppError('TERMINAL_CONTROLLED', 'Another browser currently controls this terminal', 409, { ownerId: info.ownerId, epoch: info.epoch });
    // A reconnect keeps the browser's client id. An old socket closing later must
    // release only its own epoch. Repeated claims on the same socket stay idempotent.
    if (info.ownerId === clientId && !openingSocketClosed) return this.withRuntime(info);
    const updated = this.store.updateTerminal(id, { ownerId: clientId, epoch: info.epoch + 1 });
    this.streams.emit(id, { type: 'state', terminal: updated });
    return this.withRuntime(updated);
  }

  async withInteraction<T>(id: string, task: (control: TerminalInteractionControl) => Promise<T>, options: { authorize?: () => void; beforeWrite?: () => void } = {}): Promise<T> {
    await this.ensureRestored(id);
    if (this.shuttingDown || this.stopping.has(id)) throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is stopping', 409);
    const info = this.store.getTerminal(id);
    if (info.state !== 'running') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    const runtime = this.runtime.get(id);
    if (!runtime) throw new AppError('TERMINAL_DETACHED', 'Terminal is reconnecting; interaction was not started', 409);

    const transaction: InteractionTransaction = { runtime, epoch: info.epoch, ...options };
    return await this.locks.withInteraction(id, transaction, async () => {
      let stepTail: Promise<void> = Promise.resolve();
      const step = <R>(runStep: () => Promise<R>): Promise<R> => {
        const result = stepTail.then(runStep);
        stepTail = result.then(() => undefined, () => undefined);
        return result;
      };
      const writeKeys = (keys: string[], keyOptions?: MuxSendKeysOptions): Promise<TerminalWriteReceipt | undefined> => step(async () => {
        this.assertInteractionCurrent(id, transaction);
        let receipt: TerminalWriteReceipt | undefined;
        if (keys.length) {
          this.beforeInteractionWrite(id, transaction);
          receipt = (await this.locks.withSurfaceMutation(id, () => this.host.sendKeys(id, keys, keyOptions, transaction.lease))) ?? undefined;
        } else this.locks.bumpSurfaceGeneration(id);
        this.assertInteractionCurrent(id, transaction);
        return receipt;
      });
      const writePaste = (text: string, submit: boolean, pasteOptions?: MuxPasteOptions): Promise<TerminalWriteReceipt | undefined> => step(async () => {
        this.assertInteractionCurrent(id, transaction);
        const receipt = await this.pasteToTerminal(id, text, submit, transaction, pasteOptions);
        this.assertInteractionCurrent(id, transaction);
        return receipt;
      });
      const control: TerminalInteractionControl = {
        surfaceFrame: frameOptions => step(async () => {
          this.assertInteractionCurrent(id, transaction);
          const frame = await this.surfaceFrame(id, { fresh: true, ...frameOptions });
          this.assertInteractionCurrent(id, transaction);
          return frame;
        }),
        screen: screenOptions => step(async () => {
          this.assertInteractionCurrent(id, transaction);
          const result = screenOptions?.styled
            ? await this.host.captureText(id, 'styled')
            : await this.screen(id, { fresh: true });
          this.assertInteractionCurrent(id, transaction);
          return result;
        }),
        keys: async (keys, keyOptions) => { await writeKeys(keys, keyOptions); },
        paste: async (text, submit, pasteOptions) => { await writePaste(text, submit, pasteOptions); },
        writeKeys,
        writePaste,
      };

      this.assertInteractionCurrent(id, transaction);
      try { return await task(control); }
      finally { await stepTail.catch(() => undefined); }
    });
  }

  async pasteAttachmentsWithLease(id: string, clientId: string, epoch: number, text: string, authorize?: () => void, beforeWrite?: () => void): Promise<void> {
    if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) throw new AppError('INVALID_TERMINAL_INPUT', `Terminal input must be a string up to ${MAX_INPUT_CHARS} characters`);
    await this.withInteraction(id, async control => {
      this.assertController(id, clientId, epoch);
      authorize?.();
      await control.paste(text, false);
    }, { authorize, beforeWrite });
  }

  async input(id: string, clientId: string, epoch: number, data: string): Promise<void> {
    await this.ensureRestored(id);
    this.locks.assertIdle(id);
    const info = this.assertController(id, clientId, epoch);
    if (typeof data !== 'string' || data.length > MAX_INPUT_CHARS) throw new AppError('INVALID_TERMINAL_INPUT', `Terminal input must be a string up to ${MAX_INPUT_CHARS} characters`);
    const attached = this.runtime.get(id);
    if (!attached) throw new AppError('TERMINAL_DETACHED', 'Terminal is reconnecting; input was not sent', 409);
    if (suppressesViewerFocusOut(info.kind, data)) return;
    this.host.writeInput(attached, Buffer.from(data, 'utf8'));
    this.locks.bumpSurfaceGeneration(id);
  }

  gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> { return this.inspector.gridDiagnostics(id); }

  async resize(id: string, clientId: string, epoch: number, cols: number, rows: number): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    this.locks.assertIdle(id);
    this.assertController(id, clientId, epoch);
    cols = validDimension(cols, 80);
    rows = validDimension(rows, 24);
    const current = this.store.getTerminal(id);
    if (current.cols === cols && current.rows === rows) return this.withRuntime(current);
    const attached = this.runtime.get(id);
    if (!attached) throw new AppError('TERMINAL_DETACHED', 'Terminal is reconnecting; resize was not applied', 409);
    await this.resizeWindow(id, cols, rows);
    const updated = this.store.updateTerminal(id, { cols, rows });
    this.streams.emit(id, { type: 'state', terminal: updated });
    this.streams.scheduleSnapshot(id);
    return this.withRuntime(updated);
  }

  async release(id: string, clientId: string, epoch: number): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    await this.locks.waitUntilFree(id);
    const info = this.assertController(id, clientId, epoch);
    const updated = this.store.updateTerminal(id, { ownerId: undefined, epoch: info.epoch + 1 });
    this.streams.emit(id, { type: 'state', terminal: updated });
    const attached = this.runtime.get(id);
    if (attached) this.restoreAgentFocus(id, attached);
    this.notifySessionInputAvailable(updated);
    return this.withRuntime(updated);
  }

  private restoreAgentFocus(id: string, runtime: TerminalRuntime): void {
    void restoreAgentTerminalFocus({ id, runtime, store: this.store, runtimes: this.runtime, locks: this.locks, stopping: this.stopping, isShuttingDown: () => this.shuttingDown, readFrame: () => this.surfaceFrame(id, { fresh: true }), host: this.host });
  }

  private notifySessionInputAvailable(terminal: TerminalInfo): void {
    if (this.shuttingDown || !terminal.sessionId || !isAgentTerminal(terminal.kind)) return;
    try {
      const session = this.store.getSession(terminal.sessionId);
      if (session.kind !== 'native' || session.archivedAt || session.terminalId !== terminal.id) return;
      this.onSessionInputAvailable?.(session.id);
    } catch { /* session was deleted or is not bound */ }
  }

  async interrupt(id: string): Promise<void> {
    await this.ensureRestored(id);
    await this.locks.withExternalMutation(id, async () => {
      const info = this.store.getTerminal(id);
      if (info.state !== 'running') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
      const attached = this.runtime.get(id);
      if (attached) this.host.writeInput(attached, Buffer.from([0x03]));
      else await this.host.sendKeys(id, ['C-c']);
    });
  }

  async paste(id: string, text: string, submit: boolean, options?: MuxPasteOptions): Promise<void> {
    await this.ensureRestored(id);
    if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) throw new AppError('INVALID_TERMINAL_INPUT', `Terminal input must be a string up to ${MAX_INPUT_CHARS} characters`);
    await this.locks.withExternalMutation(id, async () => {
      const info = this.store.getTerminal(id);
      if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
      await this.pasteToTerminal(id, text, submit, undefined, options);
    });
  }

  private async pasteToTerminal(id: string, text: string, submit: boolean, transaction?: InteractionTransaction, pasteOptions?: MuxPasteOptions): Promise<TerminalWriteReceipt | undefined> {
    if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) throw new AppError('INVALID_TERMINAL_INPUT', `Terminal input must be a string up to ${MAX_INPUT_CHARS} characters`);
    if (transaction) this.assertInteractionCurrent(id, transaction);
    // Strip embedded bracketed-paste markers so text cannot break out of bracketed paste.
    const payload = text.replace(/\x1b\[20[01]~/g, '');
    return await this.locks.withSurfaceMutation(id, async () => {
      const hooks: TerminalHostPasteHooks | undefined = transaction
        ? { beforeWrite: () => this.beforeInteractionWrite(id, transaction), assertCurrent: () => this.assertInteractionCurrent(id, transaction) }
        : undefined;
      let receipt: TerminalWriteReceipt | undefined;
      if (payload) {
        receipt = (await this.host.pastePayload(id, payload, hooks, pasteOptions, transaction?.lease)) ?? undefined;
        hooks?.assertCurrent?.();
      }
      if (submit) {
        if (payload) {
          await new Promise(wait => setTimeout(wait, 80));
          hooks?.assertCurrent?.();
        }
        hooks?.beforeWrite?.();
        const keyOptions = pasteOptions?.expectSurfaceEpoch !== undefined ? { expectSurfaceEpoch: pasteOptions.expectSurfaceEpoch } : undefined;
        receipt = (await this.host.sendKeys(id, ['Enter'], keyOptions, transaction?.lease)) ?? receipt;
        hooks?.assertCurrent?.();
      }
      return receipt;
    });
  }

  async sendKeys(id: string, keys: string[], options?: MuxSendKeysOptions): Promise<void> {
    await this.ensureRestored(id);
    await this.locks.withExternalMutation(id, async () => {
      const info = this.store.getTerminal(id);
      if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
      if (keys.length) await this.host.sendKeys(id, keys, options);
    });
  }

  async screen(id: string, options: { fresh?: boolean; scrollback?: number } = {}): Promise<string | undefined> {
    await this.ensureRestored(id);
    const scrollback = Math.min(options.scrollback ?? 0, HISTORY_LIMIT);
    if (Number.isInteger(scrollback) && scrollback > 0) {
      return this.host.captureText(id, 'tail', { scrollback });
    }
    const generation = this.locks.generation(id);
    const runtime = this.runtime.get(id);
    const cached = this.screenReads.get(id);
    if (!options.fresh && cached && cached.generation === generation) {
      if (!cached.settled) return await cached.task;
      if (Date.now() - cached.startedAt < SCREEN_CACHE_MS && cached.runtime === runtime && cached.sequence === runtime?.sequence) return cached.text;
    }
    const read: ScreenRead = {
      generation, runtime, sequence: runtime?.sequence, startedAt: Date.now(), settled: false,
      task: this.host.captureText(id, 'plain_trimmed'),
    };
    this.screenReads.set(id, read);
    const text = await read.task;
    read.text = text;
    read.settled = true;
    if (this.screenReads.get(id) === read && (text === undefined || this.locks.generation(id) !== generation)) this.screenReads.delete(id);
    return text;
  }

  /** Observes the visible pane without attaching a viewer. Raw lines require the same fresh capture as the grid. */
  async surfaceFrame(
    id: string,
    options: { fresh?: boolean; onRawLines?: (lines: readonly string[]) => void; overscanAbove?: number; overscanBelow?: number } = {},
  ): Promise<TerminalSurfaceFrame | undefined> {
    const readOptions = options.overscanAbove !== undefined || options.overscanBelow !== undefined
      ? {
          ...(options.overscanAbove !== undefined ? { overscanAbove: options.overscanAbove } : {}),
          ...(options.overscanBelow !== undefined ? { overscanBelow: options.overscanBelow } : {}),
        }
      : undefined;
    return this.inspector.surfaceFrames.read(
      id,
      options.fresh === true || options.onRawLines !== undefined,
      options.onRawLines,
      readOptions,
    );
  }

  /** Reads a paginated slice of scrollback history directly from `riffet-mux`. */
  async readScrollbackRange(
    id: string,
    options: {
      screen?: 'primary' | 'alternate';
      startRow: number;
      rowCount: number;
      mode?: 'vt' | 'plain';
      unwrap?: boolean;
      trim?: boolean;
    },
  ): Promise<{ screen: string; startRow: number; returnedRows: number; totalScrollbackRows: number; data: string }> {
    const initial = this.store.getTerminal(id);
    if (isWarmupTerminal(initial)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    await this.ensureRestored(id);
    const info = this.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    const startRow = Number.isInteger(options.startRow) && options.startRow >= 0 ? options.startRow : 0;
    const rowCount = Number.isInteger(options.rowCount) ? Math.min(Math.max(options.rowCount, 0), 5000) : 0;
    const res = await this.muxHost.readScrollbackRange(id, {
      ...(options.screen !== undefined ? { screen: options.screen } : {}),
      startRow,
      rowCount,
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.unwrap !== undefined ? { unwrap: options.unwrap } : {}),
      ...(options.trim !== undefined ? { trim: options.trim } : {}),
    });
    return {
      screen: res.screen,
      startRow: res.startRow,
      returnedRows: res.returnedRows,
      totalScrollbackRows: res.totalScrollbackRows,
      data: res.bytes.toString('utf8'),
    };
  }

  /** Searches the full scrollback + viewport history directly inside `riffet-mux`. */
  async search(id: string, needle: string, maxMatches?: number): Promise<MuxSearchResult> {
    const initial = this.store.getTerminal(id);
    if (isWarmupTerminal(initial)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    await this.ensureRestored(id);
    const info = this.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    if (typeof needle !== 'string' || !needle.length || needle.length > 512) {
      throw new AppError('INVALID_SEARCH_QUERY', 'Search query must be a non-empty string up to 512 characters', 400);
    }
    const clampedMax = maxMatches !== undefined && Number.isInteger(maxMatches)
      ? Math.min(Math.max(maxMatches, 1), 5000)
      : undefined;
    return this.muxHost.search(id, needle, clampedMax);
  }

  /** Lists recent OSC 133 command blocks recorded inside `riffet-mux`. */
  async commandBlocks(id: string, limit = 64): Promise<TerminalCommandBlock[]> {
    const initial = this.store.getTerminal(id);
    if (isWarmupTerminal(initial)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    await this.ensureRestored(id);
    const info = this.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    const clamped = Number.isFinite(limit) ? Math.max(1, Math.min(256, Math.trunc(limit))) : 64;
    return this.muxHost.commandBlocks(id, clamped);
  }

  get surfaceFrameCache() { return this.inspector.surfaceFrames.registration; }

  panePid(id: string): Promise<number | undefined> { return this.inspector.panePid(id); }
  paneActivity(timeoutMs = 2000): Promise<Map<string, number>> { return this.inspector.paneActivity(timeoutMs); }
  tail(id: string, rows: number): Promise<{ text: string; cols: number } | undefined> { return this.inspector.tail(id, rows); }
  paneText(id: string, timeoutMs = 2000): Promise<string | undefined> { return this.inspector.paneText(id, timeoutMs); }
  reapStraySessions(minAgeMs: number, now = Date.now(), timeoutMs = 2000): Promise<string[]> { return this.inspector.reapStraySessions(minAgeMs, now, timeoutMs); }
  paneProcesses(timeoutMs = 2000): Promise<{ panes: MuxPaneProcess[]; muxMissingIds?: string[] }> { return this.inspector.paneProcesses(timeoutMs); }
  viewerCount(): number { return this.streams.viewerCount(); }
  hasViewer(id: string): boolean { return this.streams.hasViewer(id); }
  inspectPane(terminalId: string, sessionId: string, options: { deadline: number; select: (argv: string[], launchMarker: string | undefined) => boolean }): Promise<PaneProcess[] | undefined> {
    return this.inspector.inspectPane(terminalId, sessionId, options);
  }
  paneLaunchMarker(terminalId: string, sessionId: string): Promise<string | undefined> { return this.inspector.paneLaunchMarker(terminalId, sessionId); }
  adoptPaneLaunch(terminalId: string, sessionId: string, marker: string, pid: number): Promise<void> { return this.inspector.adoptPaneLaunch(terminalId, sessionId, marker, pid); }

  async setAppearance(id: string, appearance: TerminalAppearance): Promise<TerminalInfo> {
    await this.ensureRestored(id);
    const info = this.store.getTerminal(id);
    if (info.state === 'exited' || sameTerminalAppearance(info.appearance, appearance)) return this.withRuntime(info);
    await this.host.setAppearance(id, appearance);
    const updated = this.store.updateTerminal(id, { appearance });
    this.streams.emit(id, { type: 'state', terminal: updated });
    return this.withRuntime(updated);
  }

  async stop(id: string, expectedEpoch?: number): Promise<void> {
    await this.ensureRestored(id);
    await this.stopRestored(id, undefined, expectedEpoch);
  }

  /** Descendants that left the pane's process group (e.g. detached MCP helpers) when cgroup v2 is unavailable. */
  private async detachedDescendants(id: string): Promise<ProcessRow[]> {
    const rootPid = await this.panePid(id).catch(() => undefined);
    if (!rootPid || rootPid <= 1 || rootPid === process.pid) return [];
    const table = await snapshot().catch(() => undefined);
    const root = table?.rows.get(rootPid);
    if (!table || !root) return [];
    const seen = new Set<number>([rootPid]);
    const queue = [rootPid];
    const detached: ProcessRow[] = [];
    while (queue.length) {
      const pid = queue.shift()!;
      for (const childPid of table.children.get(pid) ?? []) {
        if (seen.has(childPid) || childPid <= 1 || childPid === process.pid) continue;
        seen.add(childPid);
        queue.push(childPid);
        const row = table.rows.get(childPid);
        if (row && row.pgid !== root.pgid) detached.push(row);
      }
    }
    return detached;
  }

  private async stopRestored(id: string, expectedWarmupOwner?: string, expectedEpoch?: number): Promise<boolean> {
    const info = this.store.getTerminal(id);
    if (expectedWarmupOwner !== undefined && (!isWarmupTerminal(info) || info.warmup.ownerToken !== expectedWarmupOwner)) return false;
    if (info.state === 'exited') return false;
    if (expectedEpoch !== undefined && info.epoch !== expectedEpoch) throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The terminal lease changed before shutdown', 409);
    if (this.stopping.has(id)) throw interactionBusyError();
    this.stopping.add(id);
    this.streams.cancelIdleDetach(id);
    const attached = this.runtime.get(id);
    if (attached) this.streams.cancelProcessProbe(attached);
    this.store.updateTerminal(id, { ownerId: undefined, epoch: info.epoch + 1 });
    try {
      const force = expectedEpoch !== undefined;
      const detached = force ? await this.detachedDescendants(id) : [];
      await this.host.kill(id, force);
      if (detached.length) await stopInstances(detached, { force: true }).catch(() => undefined);
      const pendingSnapshot = this.snapshotTimers.get(id);
      if (pendingSnapshot) { clearTimeout(pendingSnapshot); this.snapshotTimers.delete(id); }
      const currentRuntime = this.runtime.get(id);
      if (currentRuntime) {
        this.runtime.delete(id);
        clearTimeout(currentRuntime.shellTitleTimer);
        closeRuntimeTransport(currentRuntime);
      }
      const updated = this.store.updateTerminal(id, { state: 'exited', ownerId: undefined });
      this.streams.emit(id, { type: 'state', terminal: updated });
      this.streams.emit(id, { type: 'exit', exitCode: 0 });
      this.streams.clearObservers(id);
      this.surfaceWatchers.delete(id);
      this.screenReads.delete(id);
      this.locks.clear(id);
      this.streams.reportLinkedTerminal(updated, false);
      return true;
    } finally {
      this.stopping.delete(id);
    }
  }

  async closeAll(): Promise<void> {
    this.shuttingDown = true;
    for (const attached of this.runtime.values()) this.streams.cancelProcessProbe(attached);
    this.surfaceFrameCache.trim();
    await Promise.allSettled([...this.liveCreations.values(), ...this.restorations.values(), ...this.finalizations.values()]);
    const shells = this.store.listActiveTerminals().filter(info => info.kind === 'shell').slice(-TERMINAL_BUDGET.snapshotMaxCount);
    if (shells.length) {
      const deadline = Date.now() + TERMINAL_BUDGET.snapshotShutdownMs;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(shells.map(info => this.saveLiveSnapshot(this.withRuntime(info), deadline))),
          new Promise<void>(resolve => { timer = setTimeout(resolve, TERMINAL_BUDGET.snapshotShutdownMs).unref(); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    const attachedIds = new Set(this.runtime.keys());
    for (const [id, attached] of this.runtime) {
      attached.snapshotGeneration += 1;
      clearTimeout(attached.shellTitleTimer);
      const info = this.store.getTerminal(id);
      const updated = this.store.updateTerminal(id, { state: 'detached', ownerId: undefined, epoch: info.epoch + 1 });
      this.streams.emit(id, { type: 'state', terminal: updated });
      closeRuntimeTransport(attached);
    }
    this.runtime.clear();
    for (const info of this.store.listTerminals()) {
      if (info.state === 'exited' || attachedIds.has(info.id)) continue;
      const updated = this.store.updateTerminal(info.id, { state: 'detached', ownerId: undefined, epoch: info.epoch + 1 });
      this.streams.emit(info.id, { type: 'state', terminal: updated });
    }
    this.observers.clear();
    this.streams.closeEvents();
    this.surfaceWatchers.clear();
    for (const timer of this.snapshotTimers.values()) clearTimeout(timer);
    this.snapshotTimers.clear();
    for (const timer of this.idleDetachTimers.values()) clearTimeout(timer);
    this.idleDetachTimers.clear();
    if (this.options.ephemeral) {
      await Promise.allSettled([this.host.killAll()]);
    }
  }

  async stopProjectShells(projectId: string): Promise<void> {
    const shells = this.store.listActiveTerminals().filter(info => info.projectId === projectId && info.kind === 'shell' && !info.sessionId);
    await Promise.allSettled(shells.map(info => this.stop(info.id)));
  }

  get socketDir(): string { return this.socketDirectory; }

  private async restoreMany(ids: string[]): Promise<void> {
    let index = 0;
    const worker = async () => {
      for (;;) {
        const current = index++;
        if (current >= ids.length) return;
        await this.ensureRestored(ids[current]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  }

  private async ensureRestored(id: string): Promise<void> {
    const finalizing = this.finalizations.get(id);
    if (finalizing) return finalizing;
    const first = this.store.getTerminal(id);
    if (first.state === 'exited' || this.runtime.has(id)) return;
    if (this.shuttingDown) throw new AppError('TERMINAL_SERVICE_CLOSED', 'Terminal service is shutting down', 503);
    const current = this.restorations.get(id);
    if (current) return current;
    const task = (async () => {
      const info = this.store.getTerminal(id);
      if (info.state === 'exited' || this.runtime.has(id)) return;
      if (isWarmupTerminal(info) && info.warmup.expiresAt <= Date.now()) {
        await this.host.kill(id);
        const updated = this.store.updateTerminal(id, { state: 'exited', ownerId: undefined, epoch: info.epoch + 1 });
        this.streams.emit(id, { type: 'state', terminal: updated });
        this.streams.emit(id, { type: 'exit', exitCode: info.exitCode });
        this.streams.clearObservers(id);
        this.surfaceWatchers.delete(id);
        return;
      }
      try {
        if (await this.host.hasSession(id)) {
          const dead = await this.streams.paneExitCode(id);
          if (dead !== undefined) { await this.streams.finishExit(id, dead); return; }
          await this.streams.attach(info);
        } else {
          const updated = this.store.updateTerminal(id, { state: 'exited', ownerId: undefined, epoch: info.epoch + 1 });
          this.streams.emit(id, { type: 'state', terminal: updated });
          this.streams.emit(id, { type: 'exit', exitCode: info.exitCode });
          this.streams.clearObservers(id);
          this.surfaceWatchers.delete(id);
          this.streams.reportLinkedTerminal(updated, false);
        }
      } catch {
        const fresh = this.store.getTerminal(id);
        if (fresh.state === 'exited') return;
        const updated = this.store.updateTerminal(id, { state: 'detached', ownerId: undefined, epoch: fresh.epoch + 1 });
        this.streams.emit(id, { type: 'state', terminal: updated });
      }
    })();
    this.restorations.set(id, task);
    try { await task; }
    finally { if (this.restorations.get(id) === task) this.restorations.delete(id); }
  }

  private resolveProfile(profileId: string | undefined): TerminalProfile | undefined {
    if (profileId === undefined) return undefined;
    const id = requireString(profileId, 'profileId', 64);
    const profile = this.options.shellSettings?.()?.profiles?.find(item => item.id === id);
    if (!profile) throw new AppError('TERMINAL_PROFILE_NOT_FOUND', `Terminal profile "${id}" not found`, 404);
    return profile;
  }

  private resolveShellCwd(candidate: string | undefined, fallback: string): string {
    if (!candidate) return fallback;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 4096 || /[\0\r\n]/.test(trimmed)) throw new AppError('INVALID_TERMINAL_CWD', 'Terminal working directory is invalid', 400);
    const expanded = trimmed === '~' || trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(trimmed === '~' ? 1 : 2)) : trimmed;
    if (!isAbsolute(expanded)) throw new AppError('INVALID_TERMINAL_CWD', 'Terminal working directory must be an absolute path', 400);
    const resolvedPath = resolve(expanded);
    try { if (statSync(resolvedPath).isDirectory()) return resolvedPath; }
    catch { /* fall through to project directory */ }
    return fallback;
  }

  private commandFor(kind: TerminalInfo['kind'], input: TerminalCreateInput, profile?: TerminalProfile): { command: string; args: string[]; env?: NodeJS.ProcessEnv; extraEnv?: Record<string, string> } {
    if (kind === 'shell') {
      const shellConfig = this.options.shellSettings?.();
      const command = profile?.command || shellConfig?.defaultShell || defaultShell();
      const baseArgs = profile?.args !== undefined
        ? [...profile.args]
        : (detectShellKind(command) || ['sh', 'dash', 'ash', 'ksh', 'nu'].includes(basename(command).replace(/^-/, '').toLowerCase())) ? ['-i'] : [];
      const args = [...baseArgs, ...(input.args ?? [])];
      const integrationEnabled = shellConfig?.shellIntegration !== false;
      const prepared = prepareShellLaunch(this.stateDir, { command, args, ...(profile?.env ? { env: { ...profile.env } } : {}) }, integrationEnabled);
      return { command: prepared.command, args: prepared.args, ...(prepared.env ? { extraEnv: prepared.env } : {}) };
    }
    const spec = input.launchSpec;
    if (!spec) throw new AppError('NATIVE_LAUNCH_REQUIRED', 'A native terminal needs an adapter launch specification', 400);
    return { command: spec.command, args: [...spec.args], ...(spec.env ? { extraEnv: spec.env } : {}) };
  }

  private behaviourFor(kind: TerminalInfo['kind'], sessionId: string | undefined, backendId: NativeBackendId | undefined): TerminalBehaviour | undefined {
    if (kind === 'shell' || kind === 'login') return undefined;
    return this.options.behaviour?.resolve({ kind, ...(sessionId ? { sessionId } : {}), ...(backendId ? { backendId } : {}) });
  }

  private launchEnv(): { managed: string[]; secrets: string[] } {
    const declared = this.options.behaviour?.launchEnv();
    for (const name of declared?.managed ?? []) this.seenLaunchEnv.managed.add(name);
    for (const name of declared?.secrets ?? []) this.seenLaunchEnv.secrets.add(name);
    return { managed: [...this.seenLaunchEnv.managed], secrets: [...this.seenLaunchEnv.secrets] };
  }

  private processEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = { ...process.env, ...extra };
    for (const name of this.launchEnv().secrets) if (!extra || !Object.prototype.hasOwnProperty.call(extra, name)) delete env[name];
    return env;
  }

  private assertController(id: string, clientId: string, epoch: number): TerminalInfo {
    requireString(clientId, 'clientId', 200);
    const info = this.store.getTerminal(id);
    if (!Number.isInteger(epoch) || !info.ownerId || info.ownerId !== clientId || info.epoch !== epoch) {
      throw new AppError('TERMINAL_CONTROL_STALE', 'Terminal input lease is stale; claim control again', 409, { epoch: info.epoch, ownerId: info.ownerId });
    }
    if (info.state !== 'running') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    return info;
  }

  private assertInteractionCurrent(id: string, transaction: InteractionTransaction): void {
    const info = this.store.getTerminal(id);
    if (this.shuttingDown || this.stopping.has(id) || !this.locks.isCurrentInteraction(id, transaction) || this.runtime.get(id) !== transaction.runtime || info.epoch !== transaction.epoch || info.state !== 'running') {
      throw new AppError('TERMINAL_INTERACTION_STALE', 'Terminal interaction lost control; read the current screen before continuing', 409, { epoch: info.epoch, ownerId: info.ownerId });
    }
    transaction.authorize?.();
  }

  private beforeInteractionWrite(id: string, transaction: InteractionTransaction): void {
    this.assertInteractionCurrent(id, transaction);
    if (!transaction.writeStarted) {
      transaction.beforeWrite?.();
      transaction.writeStarted = true;
    }
  }

  private prepareSocketDirectory(): void {
    mkdirSync(this.socketDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.socketDirectory, 0o700);
  }
}
