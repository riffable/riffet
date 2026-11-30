import { TERMINAL_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import type { Project, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import type { TerminalObservation } from '../../terminal/service.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativePtyLaunchSpec } from '../types.js';
import type { PiBridge } from './bridge.js';
import { probePiCli } from './models.js';
import { PiRpcError, type PiRpcTransport } from './transport.js';

export interface PiTerminalConnection {
  readonly terminalId: string;
  terminalEpoch: number;
  readonly adopted: boolean;
  readonly launchKey?: string;
  rpc?: PiRpcTransport;
}

interface BoundTerminal extends PiTerminalConnection {
  launchMarker: string;
  connecting?: Promise<PiRpcTransport>;
  retry?: NodeJS.Timeout;
  unsubscribe?: () => void;
}

interface PiTerminalEvents {
  onConnect(connection: PiTerminalConnection): void;
  onDisconnect(connection: PiTerminalConnection, reason: string): void;
  onEvent(connection: PiTerminalConnection, frame: Record<string, unknown>): void;
  onExit(connection: PiTerminalConnection, reason: string): void | Promise<void>;
}

type PiLaunchSpec = Omit<NativePtyLaunchSpec, 'cwd' | 'kind' | 'reuseLive' | 'launchMarker'>;

function exitReason(observation: TerminalObservation): string | undefined {
  if (observation.type !== 'exit' && (observation.type !== 'state' || observation.terminal.state !== 'exited')) return;
  const code = observation.type === 'exit' ? observation.exitCode : observation.terminal.exitCode;
  return code === undefined ? 'terminal exited' : `exit ${code}`;
}

/** The tmux pane owns the Pi process. A reconnect changes its socket, and an exit changes the pane. */
export class PiTerminalBinding {
  private current?: BoundTerminal;
  private observing?: Promise<BoundTerminal | undefined>;
  private launching?: Promise<PiTerminalConnection>;
  private finishing?: Promise<void>;
  private detached = false;

  constructor(
    private readonly host: NativeBackendHost,
    private readonly bridge: PiBridge,
    private readonly sessionId: string,
    private readonly events: PiTerminalEvents,
  ) {}

  /** History and status readers can take over a saved terminal without starting Pi. */
  async observe(session: Session, project: Project): Promise<PiTerminalConnection | undefined> {
    if (this.detached || session.archivedAt || session.terminalHold) return;
    if (this.launching) return await this.launching;
    await this.finishing;
    return await this.observeSaved(session, project);
  }

  launch(session: Session, project: Project, profile: NativeBackendProfileConfig, spec: PiLaunchSpec, launchKey: string, signal?: AbortSignal): Promise<PiTerminalConnection> {
    this.launching ??= this.start(session, project, profile, spec, launchKey, signal).finally(() => { this.launching = undefined; });
    return this.launching;
  }

  private async start(session: Session, project: Project, profile: NativeBackendProfileConfig, spec: PiLaunchSpec, launchKey: string, signal?: AbortSignal): Promise<PiTerminalConnection> {
    await this.finishing;
    this.assertAttached();
    const existing = await this.observeSaved(session, project);
    if (existing) return existing;

    const availability = await probePiCli(profile, signal);
    if (!availability.available) throw new AppError('NATIVE_UNAVAILABLE', availability.reason ?? 'Pi is unavailable.', 503);
    this.assertAttached();
    const bridge = await this.bridge.provision(session.id, launchKey);
    const args = [...spec.args];
    // Put the Bridge before the other explicitly loaded extensions so it observes prompt input first.
    const extensions = args.findIndex(arg => arg === '-e' || arg === '--extension');
    args.splice(extensions < 0 ? args.length : extensions, 0, '-e', bridge.extension);
    if (availability.supportsRegularTui) args.push('--tui-mode', 'regular');
    let terminal: TerminalInfo;
    try {
      this.assertAttached();
      const current = this.host.getSession(session.id);
      if (current.archivedAt || current.terminalHold) throw new AppError('NATIVE_LAUNCH_ABORTED', 'The Pi conversation changed before launch.', 409);
      terminal = await this.host.launchPty(session, project, {
        ...spec, args, cwd: project.cwd, kind: 'native', launchMarker: bridge.launchMarker,
        secretEnv: { ...spec.secretEnv, ...bridge.secretEnv },
      });
    } catch (error) {
      await this.bridge.forget(this.sessionId, bridge.launchMarker).catch(() => undefined);
      throw error;
    }
    // TerminalService writes this itself. The check also supports embedders with their own host.
    if (this.host.getSession(session.id).terminalId !== terminal.id) this.host.updateSession(session.id, { terminalId: terminal.id });
    this.assertAttached();
    return this.bind(terminal, false, { marker: bridge.launchMarker, launchKey });
  }

  private observeSaved(session: Session, project: Project, stopping = false): Promise<BoundTerminal | undefined> {
    this.observing ??= this.adopt(session, project, stopping).finally(() => { this.observing = undefined; });
    return this.observing;
  }

  private async adopt(session: Session, project: Project, stopping: boolean): Promise<BoundTerminal | undefined> {
    if (this.detached) return;
    const current = this.host.getSession(session.id);
    const id = current.terminalId;
    if (!stopping && (current.archivedAt || current.terminalHold)) return;
    if (!id) {
      if (stopping) {
        const marker = await this.bridge.marker(this.sessionId);
        if (marker && !this.host.getSession(this.sessionId).terminalId) await this.bridge.forget(this.sessionId, marker);
      }
      return;
    }
    if (this.current?.terminalId === id) return this.current;
    const terminal = await this.getTerminal(id);
    if (!this.canBind(id, stopping)) return;
    this.assertScope(terminal, session, project);
    if (!terminal || terminal.state === 'exited') {
      const marker = await this.bridge.marker(this.sessionId);
      if (marker && this.canBind(id, stopping)) await this.bridge.forget(this.sessionId, marker).catch(() => undefined);
      return;
    }

    let connection: BoundTerminal | undefined;
    let exited = false;
    let epoch: number | undefined;
    // Listen before reading the launch marker. A pane can exit while tmux or the credential read is in flight.
    const unsubscribe = this.host.terminal.observe(id, observation => {
      if (connection) this.observeConnection(connection, observation);
      else {
        if (observation.type === 'state') epoch = observation.terminal.epoch;
        if (exitReason(observation)) exited = true;
      }
    });
    try {
      const [identity, live] = await Promise.all([
        this.bridge.launchIdentity(this.sessionId),
        this.host.terminal.paneLaunchMarker?.(id, this.sessionId),
      ]);
      const latest = await this.getTerminal(id);
      if (!this.canBind(id, stopping)) return;
      this.assertScope(latest, session, project);
      if (exited || !latest || latest.state === 'exited') {
        if (identity) await this.bridge.forget(this.sessionId, identity.marker).catch(() => undefined);
        return;
      }
      if (!identity || live !== identity.marker) throw new AppError('NATIVE_TERMINAL_SCOPE_MISMATCH', 'The saved terminal could not be verified as this Pi conversation.', 409);
      connection = this.bind({ ...latest, epoch: epoch ?? latest.epoch }, true, identity, stopping, unsubscribe);
      return connection;
    } finally {
      if (!connection) unsubscribe();
    }
  }

  private getTerminal(id: string): Promise<TerminalInfo | undefined> {
    return this.host.terminal.get(id).catch(error => {
      if (error instanceof AppError && error.code === 'TERMINAL_NOT_FOUND') return undefined;
      throw error;
    });
  }

  private assertScope(terminal: TerminalInfo | undefined, session: Session, project: Project): void {
    if (terminal && (terminal.kind !== 'native' || terminal.sessionId !== session.id || terminal.projectId !== project.id)) {
      throw new AppError('NATIVE_TERMINAL_SCOPE_MISMATCH', 'The saved terminal belongs to a different conversation.', 409);
    }
  }

  private canBind(terminalId: string, stopping: boolean): boolean {
    if (this.detached) return false;
    const session = this.host.getSession(this.sessionId);
    return session.terminalId === terminalId && (stopping || (!session.archivedAt && !session.terminalHold));
  }

  private bind(terminal: TerminalInfo, adopted: boolean, identity: { marker: string; launchKey?: string }, stopping = false, unsubscribe?: () => void): BoundTerminal {
    if (this.current) this.unbind(this.current);
    const connection: BoundTerminal = { terminalId: terminal.id, terminalEpoch: terminal.epoch, adopted, launchKey: identity.launchKey, launchMarker: identity.marker };
    this.current = connection;
    connection.unsubscribe = unsubscribe ?? this.host.terminal.observe(terminal.id, observation => this.observeConnection(connection, observation));
    if (terminal.state === 'exited') {
      void this.finish(connection, `exit ${terminal.exitCode ?? 'unknown'}`).catch(() => undefined);
    } else if (!stopping) {
      this.tryConnect(connection);
    }
    return connection;
  }

  private observeConnection(connection: BoundTerminal, observation: TerminalObservation): void {
    if (observation.type === 'state') connection.terminalEpoch = observation.terminal.epoch;
    const reason = exitReason(observation);
    if (reason) void this.finish(connection, reason).catch(() => undefined);
  }

  connect(connection: PiTerminalConnection): Promise<PiRpcTransport> {
    const current = this.current;
    if (current !== connection || this.detached) return Promise.reject(new PiRpcError('Pi terminal is no longer connected'));
    if (current.rpc && !current.rpc.isClosed) return Promise.resolve(current.rpc);
    current.connecting ??= this.bridge.connect(this.sessionId, {
      onEvent: frame => { if (this.current === current) this.events.onEvent(current, frame); },
      onClose: error => {
        if (this.current !== current || this.detached) return;
        const connected = Boolean(current.rpc);
        current.rpc = undefined;
        this.events.onDisconnect(current, error.message);
        if (connected) this.tryConnect(current);
        else this.retry(current);
      },
    }).then(rpc => {
      if (this.current !== current || this.detached || rpc.isClosed) {
        rpc.close();
        throw new PiRpcError('Pi terminal disconnected during the Bridge handshake');
      }
      clearTimeout(current.retry);
      current.retry = undefined;
      current.rpc = rpc;
      this.events.onConnect(current);
      return rpc;
    }).finally(() => { current.connecting = undefined; });
    return current.connecting;
  }

  private tryConnect(connection: BoundTerminal): void {
    void this.connect(connection).catch(() => this.retry(connection));
  }

  private retry(connection: BoundTerminal): void {
    if (this.current !== connection || this.detached || connection.retry) return;
    const timer = setTimeout(() => {
      connection.retry = undefined;
      this.tryConnect(connection);
    }, TERMINAL_BUDGET.heartbeatMs);
    timer.unref();
    connection.retry = timer;
  }

  async stop(session?: Session, project?: Project): Promise<void> {
    await this.launching?.catch(() => undefined);
    await this.observing?.catch(() => undefined);
    const connection = session && project ? await this.observeSaved(session, project, true) : this.current;
    if (connection) {
      await this.host.terminal.stop(connection.terminalId);
      await this.finish(connection, 'terminal stopped');
    }
    await this.finishing;
  }

  /** Stop observing the pane and release the socket. The next server can adopt it again. */
  detach(): void {
    this.detached = true;
    if (this.current) this.unbind(this.current);
  }

  private finish(connection: BoundTerminal, reason: string): Promise<void> {
    if (this.current !== connection) return this.finishing ?? Promise.resolve();
    this.unbind(connection);
    this.finishing = Promise.resolve().then(async () => {
      await this.bridge.forget(this.sessionId, connection.launchMarker).catch(() => undefined);
      await this.events.onExit(connection, reason);
    }).finally(() => { this.finishing = undefined; });
    return this.finishing;
  }

  private unbind(connection: BoundTerminal): void {
    this.current = undefined;
    connection.rpc = undefined;
    clearTimeout(connection.retry);
    connection.unsubscribe?.();
    this.bridge.disconnect(this.sessionId);
  }

  private assertAttached(): void {
    if (this.detached) throw new AppError('NATIVE_LAUNCH_ABORTED', 'Pi terminal attachment has closed.', 503);
  }
}
