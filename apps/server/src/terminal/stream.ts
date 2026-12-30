import { randomUUID } from 'node:crypto';
import type {
  NativeBackendId, TerminalInfo, TerminalProgress, TerminalServerMessage,
} from '../../../../packages/contracts/src/index.js';
import {
  TERMINAL_BINARY_PROTOCOL,
  TERMINAL_BUDGET,
  TERMINAL_NO_REPLIES_PROTOCOL,
  TERMINAL_PROTOCOL,
  TERMINAL_SCROLLBACK_ROWS,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { deriveSessionState, sessionStatePatch } from '../backends/service.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { stripTerminalSequences } from '../../../../packages/plugin-api/src/kit/terminal-text.js';
import { deliver, emitViewers, flushMuxOutput, sendSnapshot, splitCompleteUtf8 } from './stream-output.js';
import {
  normalizeMuxCommandBlock,
  normalizeMuxProgress,
  type MuxHost,
  type MuxStatus,
  type MuxSurfaceFramePayload,
} from './mux-host.js';
import { QueryStripper } from './query-stripper.js';
import { probeTerminalListeningPorts } from './process-inspector.js';
import { parseBrowserHandoffContent } from './browser-handoff.js';
import { DeviceCodeScanner } from './device-code.js';
import type { TerminalHost } from './terminal-host.js';
import {
  ATTACH_STABLE_MS, BACKGROUND_COLS, BACKGROUND_RESIZE_DELAY_MS, BACKGROUND_ROWS,
  closeRuntimeTransport, IDLE_DETACH_DEFAULT_MS, isAgentTerminal,
  isWarmupTerminal, observationFor, OutputTail, overlayRuntimeTerminalState,
  REATTACH_DELAY_MS, REATTACH_MAX_DELAY_MS, RESEED_MAX_WAIT_MS,
  SEED_RETRY_MAX_MS, SEED_RETRY_MS, setContinuousCoverage, SNAPSHOT_OUTPUT_QUIET_MS,
  STARTUP_SCAN_LINES, terminalName, warmupOf, type TerminalBehaviour, type TerminalObservation,
  type TerminalObserver, type TerminalRuntime, type TerminalSeed, type TerminalSubscribeOptions,
  type TerminalSubscription, type Viewer, type TerminalEvent, type TerminalNotice,
} from './shared.js';

export { splitCompleteUtf8, utf8ToUtf16Length } from './stream-output.js';

function settledPaneTitle(title: string | undefined): string | undefined {
  return title?.replace(/^[⠀-⣿]+\s*/, '').trim() || undefined;
}

function sameTerminalProgress(a: TerminalProgress | undefined, b: TerminalProgress | undefined): boolean {
  return a?.state === b?.state && a?.value === b?.value;
}

function isMuxStatusDead(status: Pick<MuxStatus, 'paneDead' | 'dead' | 'alive'>): boolean {
  return Boolean(status.paneDead ?? status.dead ?? (status.alive === false));
}

function muxStatusExitCode(status: { exitCode?: unknown; signal?: unknown }): number | null {
  if (typeof status.exitCode === 'number') return status.exitCode;
  if (typeof status.signal === 'number' && status.signal > 0) return 128 + status.signal;
  return null;
}

export interface TerminalStreamDeps {
  store: Store;
  muxHost: MuxHost;
  host: TerminalHost;
  idleDetachMs?: number;
  runtime: Map<string, TerminalRuntime>;
  listeners: Map<string, Set<Viewer>>;
  observers: Map<string, Set<TerminalObserver>>;
  attachFailures: Map<string, number>;
  snapshotTimers: Map<string, NodeJS.Timeout>;
  idleDetachTimers: Map<string, NodeJS.Timeout>;
  finalizations: Map<string, Promise<void>>;
  stopping: Set<string>;
  isShuttingDown(): boolean;
  hasExclusiveOperation(id: string): boolean;
  waitUntilFree(id: string): Promise<void>;
  ensureRestored(id: string): Promise<void>;
  resizeWindow(id: string, cols: number, rows: number): Promise<void>;
  behaviourFor(kind: TerminalInfo['kind'], sessionId: string | undefined, backendId: NativeBackendId | undefined): TerminalBehaviour | undefined;
  notifySessionInputAvailable(terminal: TerminalInfo): void;
  onMuxSurfaceFrame?: (id: string, runtime: TerminalRuntime, payload: MuxSurfaceFramePayload, reason?: string) => void;
  onMuxAttached?: (id: string, runtime: TerminalRuntime, reattached?: boolean) => void;
  hasSurfaceWatchers?: (id: string) => boolean;
  onClearSurfaceWatchers?: (id: string) => void;
  onTerminalNotice?: (notice: TerminalNotice) => void;
}

export class TerminalStream {
  private readonly eventListeners = new Map<string, Set<(event: TerminalEvent) => void>>();
  private readonly lastNoticeAt = new Map<string, number>();
  /** Streaming OAuth device-code detector per runtime (ephemeral; WeakMap frees with the runtime). */
  private readonly deviceCodeScanners = new WeakMap<TerminalRuntime, { scanner: DeviceCodeScanner; decoder: TextDecoder }>();
  constructor(private readonly deps: TerminalStreamDeps) {}

  subscribeEvents(id: string, listener: (event: TerminalEvent) => void): () => void {
    const group = this.eventListeners.get(id) ?? new Set();
    group.add(listener);
    this.eventListeners.set(id, group);
    this.cancelIdleDetach(id);
    void this.deps.ensureRestored(id).catch(() => undefined);
    return () => {
      group.delete(listener);
      if (group.size || this.eventListeners.get(id) !== group) return;
      this.eventListeners.delete(id);
      this.scheduleIdleDetach(id);
    };
  }

  closeEvents(): void {
    this.eventListeners.clear();
    this.lastNoticeAt.clear();
  }

  /**
   * A viewer first gets a `snapshot` (the pane's scrollback, screen and modes from `riffet-mux`),
   * then the pane's output. Viewers ack what they have written; one that falls too far behind is
   * dropped to a fresh snapshot instead of being disconnected.
   */
  subscribe(id: string, callback: (message: TerminalServerMessage) => void, options: TerminalSubscribeOptions = {}): TerminalSubscription {
    const protocol = Math.max(TERMINAL_PROTOCOL, options.protocol ?? TERMINAL_PROTOCOL);
    const viewer: Viewer = {
      send: callback,
      ...(options.sendBinaryOutput ? { sendBinaryOutput: options.sendBinaryOutput } : {}),
      ...(options.sendBinarySnapshot ? { sendBinarySnapshot: options.sendBinarySnapshot } : {}),
      protocol,
      ...(options.streamMode ? { streamMode: options.streamMode } : {}),
      ...(options.paceMs !== undefined ? { paceMs: options.paceMs } : {}),
      ...(options.maxScrollbackRows !== undefined ? { maxScrollbackRows: options.maxScrollbackRows } : {}),
      // Existing interactions can hold the lease for seconds. Show their output while waiting.
      waitingFor: options.initialClaim && !this.deps.hasExclusiveOperation(id) ? 'claim' : undefined,
      ...(protocol < TERMINAL_NO_REPLIES_PROTOCOL ? { stripper: new QueryStripper() } : {}),
      unacked: 0,
      seedChars: 0,
      seeding: true,
      seedInFlight: false,
      seedTicket: 0,
      closed: false,
    };
    const group = this.deps.listeners.get(id) ?? new Set<Viewer>();
    group.add(viewer);
    this.deps.listeners.set(id, group);
    this.cancelIdleDetach(id);
    void this.deps.ensureRestored(id).then(async () => {
      if (viewer.closed) return;
      const info = this.deps.store.getTerminal(id);
      if (info.state !== 'exited') await this.attach(info);
      if (viewer.closed) return;
      callback({ type: 'state', terminal: this.viewerState(this.deps.store.getTerminal(id)) });
      if (viewer.seeding && !viewer.seedInFlight) this.seedViewers(id, [viewer]);
    }).catch(error => {
      callback({ type: 'error', code: error instanceof AppError ? error.code : 'TERMINAL_UNAVAILABLE', message: error instanceof AppError ? error.message : 'Terminal is unavailable' });
    });
    const unsubscribe = () => {
      viewer.closed = true;
      group.delete(viewer);
      if (group.size === 0 && this.deps.listeners.get(id) === group) {
        this.deps.listeners.delete(id);
        this.maybePauseMuxOutput(id);
        setTimeout(() => this.restoreBackgroundSize(id), BACKGROUND_RESIZE_DELAY_MS).unref?.();
        this.scheduleIdleDetach(id);
      } else if (group.size > 0) {
        const runtime = this.deps.runtime.get(id);
        if (runtime && runtime.muxSubscribed && runtime.muxStreamMode !== 'sync_paced') {
          const { streamMode, paceMs } = this.resolveMuxStreamPacing(id);
          if (streamMode === 'sync_paced') {
            runtime.muxStreamMode = streamMode;
            runtime.muxPaceMs = paceMs;
            void this.deps.muxHost.subscribe(runtime.mux, {
              wantSeed: false,
              streamMode,
              ...(paceMs !== undefined ? { paceMs } : {}),
            }).catch(() => undefined);
          }
        }
      }
    };
    return Object.assign(unsubscribe, {
      claimSettled: () => {
        if (viewer.closed || viewer.waitingFor !== 'claim') return;
        viewer.waitingFor = 'resize';
        if (viewer.seeding && !viewer.seedInFlight) this.seedViewers(id, [viewer]);
      },
      ack: (chars: number) => {
        if (!Number.isFinite(chars) || chars <= 0) return;
        viewer.unacked = Math.max(0, viewer.unacked - chars);
        viewer.seedChars = Math.max(0, viewer.seedChars - chars);
      },
    });
  }

  /**
   * Register a server-side observer for a terminal. Unlike subscribe(), this does not
   * attach/replay through the browser protocol and does not affect websocket listeners.
   */
  observe(id: string, callback: TerminalObserver): () => void {
    const group = this.deps.observers.get(id) ?? new Set<TerminalObserver>();
    group.add(callback);
    this.deps.observers.set(id, group);
    this.cancelIdleDetach(id);
    const runtime = this.deps.runtime.get(id);
    if (runtime?.output.length) this.deliver(id, { type: 'output', terminalId: id, data: runtime.output.text(), sequence: runtime.sequence });
    if (runtime) {
      this.ensureMuxOutputSubscribed(id, runtime);
      this.backfillMuxOutputTail(id, runtime);
    }
    let closed = false;
    if (!runtime) void this.deps.ensureRestored(id).then(() => {
      if (closed) return;
      const restored = this.deps.runtime.get(id);
      if (restored?.output.length) this.deliver(id, { type: 'output', terminalId: id, data: restored.output.text(), sequence: restored.sequence });
      if (restored) {
        this.ensureMuxOutputSubscribed(id, restored);
        this.backfillMuxOutputTail(id, restored);
      }
    }).catch(() => undefined);
    return () => {
      if (closed) return;
      closed = true;
      group.delete(callback);
      if (group.size === 0) {
        this.deps.observers.delete(id);
        this.maybePauseMuxOutput(id);
        this.scheduleIdleDetach(id);
      }
    };
  }

  /** Open terminal websockets: each is one `subscribe` listener. */
  viewerCount(): number {
    let count = 0;
    for (const group of this.deps.listeners.values()) count += group.size;
    return count;
  }

  /** Whether a terminal websocket is open on this terminal right now. */
  hasViewer(id: string): boolean {
    return Boolean(this.deps.listeners.get(id)?.size);
  }

  /** Bring viewers to the pane's present state with one seed from `riffet-mux`. */
  seedViewers(id: string, viewers: Iterable<Viewer>, options: { attempt?: number } = {}): void {
    const runtime = this.deps.runtime.get(id);
    const resizePending = this.deps.snapshotTimers.has(id);
    const canSeed = (viewer: Viewer) => !viewer.closed && viewer.waitingFor !== 'claim' && !(resizePending && viewer.waitingFor === 'resize');
    const targets = [...viewers].filter(canSeed);
    if (!runtime || !targets.length || this.deps.isShuttingDown()) return;
    // Older hosts discard buffered output on subscribe. Their paced viewers must
    // still move to the same snapshot together until that host exits.
    if (!runtime.mux.supportsPreserveOutput && runtime.muxStreamMode === 'sync_paced') {
      const targetSet = new Set(targets);
      for (const active of this.deps.listeners.get(id) ?? []) {
        if (canSeed(active) && !targetSet.has(active)) {
          targetSet.add(active);
          targets.push(active);
        }
      }
    }
    const tickets = new Map(targets.map(viewer => {
      viewer.waitingFor = undefined;
      viewer.seeding = true;
      viewer.seedInFlight = true;
      return [viewer, ++viewer.seedTicket] as const;
    }));
    const current = (viewer: Viewer) => !viewer.closed && viewer.seedTicket === tickets.get(viewer);
    const retry = (pending: Viewer[]) => {
      const waiting = pending.filter(current);
      if (!waiting.length || this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) return;
      const attempt = options.attempt ?? 0;
      setTimeout(() => {
        const still = waiting.filter(current);
        if (still.length && this.deps.runtime.get(id) === runtime) this.seedViewers(id, still, { ...options, attempt: attempt + 1 });
      }, Math.min(SEED_RETRY_MS * 2 ** attempt, SEED_RETRY_MAX_MS)).unref?.();
    };

    let maxScrollbackRows = 0;
    for (const viewer of targets) {
      const requested = viewer.maxScrollbackRows !== undefined
        ? Math.min(Math.max(0, Math.trunc(viewer.maxScrollbackRows)), TERMINAL_SCROLLBACK_ROWS)
        : TERMINAL_SCROLLBACK_ROWS;
      if (requested > maxScrollbackRows) maxScrollbackRows = requested;
    }
    const { streamMode, paceMs } = this.resolveMuxStreamPacing(id);
    void this.deps.muxHost.subscribe(runtime.mux, {
      wantSeed: true,
      maxScrollbackRows,
      streamMode,
      ...(paceMs !== undefined ? { paceMs } : {}),
    }, res => {
      // Runs synchronously at the wire boundary of `RES_BYTES` before any subsequent `EVT_OUTPUT(seq > res.seq)`
      // in the same socket read is queued, so `flushOutput` drains only `<= res.seq` and `targets` seamlessly
      // receive every `> res.seq` chunk right after their snapshot.
      if (this.deps.runtime.get(id) !== runtime) return;
      const wasSubscribed = runtime.muxSubscribed;
      runtime.muxSubscribed = true;
      runtime.muxStreamMode = streamMode;
      runtime.muxPaceMs = paceMs;
      setContinuousCoverage(runtime, true);
      this.flushOutput(id, runtime);
      // The VT continuation may end mid-codepoint. Complete it once in the
      // shared stream, never both in a binary seed and the next output frame.
      const { complete: rawSeedBytes, carry } = splitCompleteUtf8(res.seed ?? Buffer.alloc(0));
      const liveTargets = targets.filter(current);
      const freshStream = !wasSubscribed || runtime.muxLastSeq === undefined || runtime.muxLastSeq < res.seq;
      if (freshStream) {
        runtime.muxUtf8Carry = carry;
        runtime.muxDecoder = undefined;
      }
      const needsTextSeed = liveTargets.some(viewer => !(viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinarySnapshot));
      const seed: TerminalSeed = {
        data: needsTextSeed ? new TextDecoder().decode(rawSeedBytes) : '',
        cols: res.cols,
        rows: res.rows,
        ...(res.cwd ? { cwd: res.cwd } : {}),
        ...(res.foregroundCommand ? { foregroundCommand: res.foregroundCommand } : {}),
        ...(res.paneTitle ? { paneTitle: res.paneTitle } : {}),
      };
      let runtimeStateChanged = false;
      if (res.progress !== undefined) {
        const nextProgress = normalizeMuxProgress(res.progress);
        if (!sameTerminalProgress(runtime.progress, nextProgress)) {
          runtime.progress = nextProgress;
          runtimeStateChanged = true;
        }
      }
      if (typeof res.passwordInput === 'boolean' && res.passwordInput !== Boolean(runtime.passwordInput)) {
        runtime.passwordInput = res.passwordInput || undefined;
        runtimeStateChanged = true;
      }
      let metadataEmitted = false;
      if (res.cwd || res.foregroundCommand || res.paneTitle || res.commandRunning !== undefined) {
        metadataEmitted = this.updateMetadata(runtime, {
          ...(res.cwd ? { cwd: res.cwd } : {}),
          ...(res.foregroundCommand ? { foregroundCommand: res.foregroundCommand } : {}),
          ...(res.paneTitle ? { paneTitle: res.paneTitle } : {}),
          ...(res.commandRunning !== undefined ? { commandRunning: res.commandRunning } : {}),
        });
      }
      if (runtimeStateChanged && !metadataEmitted) {
        const currentTerminal = this.deps.store.findTerminal(id);
        if (currentTerminal && currentTerminal.state !== 'exited') {
          this.emit(id, { type: 'state', terminal: this.viewerState(currentTerminal) });
        }
      }
      for (const viewer of liveTargets) {
        this.sendSnapshot(viewer, runtime, seed, res.seq, rawSeedBytes);
      }
      this.maybePauseMuxOutput(id);
    }).catch(() => retry(targets));
  }

  sendSnapshot(...args: Parameters<typeof sendSnapshot>): void {
    sendSnapshot(...args);
  }

  /** A phone that viewed the CLI leaves it narrow; widen it again once no browser is watching. */
  async restoreBackgroundSize(id: string): Promise<void> {
    const runtime = this.deps.runtime.get(id);
    if (!runtime || !isAgentTerminal(runtime.kind) || this.deps.listeners.has(id)) return;
    // A paste can outlive the one-shot delay. Resume on release, never in a replacement pane.
    while (this.deps.hasExclusiveOperation(id)) await this.deps.waitUntilFree(id);
    if (this.deps.runtime.get(id) !== runtime || this.deps.listeners.has(id) || this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
    const info = this.deps.store.findTerminal(id);
    if (!info || !isAgentTerminal(info.kind) || info.state !== 'running') return;
    const cols = Math.max(info.cols, BACKGROUND_COLS), rows = Math.max(info.rows, BACKGROUND_ROWS);
    if (cols === info.cols && rows === info.rows) return;
    await this.deps.resizeWindow(id, cols, rows).then(() => {
      if (this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) return;
      this.emit(id, { type: 'state', terminal: this.deps.store.updateTerminal(id, { cols, rows }) });
    }).catch(() => undefined);
  }

  async attach(info: TerminalInfo): Promise<void> {
    if (this.deps.isShuttingDown() || this.deps.runtime.has(info.id)) return;
    const muxHost = this.deps.muxHost;
    const status = await muxHost.status(info.id);
    if (!status) throw new AppError('MUX_STATUS_UNKNOWN', 'Terminal status could not be confirmed', 503);
    if (isMuxStatusDead(status)) {
      await this.finishExit(info.id, muxStatusExitCode(status));
      return;
    }
    if (this.deps.isShuttingDown() || this.deps.runtime.has(info.id)) return;
    const size = this.deps.store.getTerminal(info.id);
    let runtime: TerminalRuntime | undefined;
    let attachReady = false;
    let earlyExit: { code: number | null } | undefined;
    const client = await muxHost.connect(info.id, {
      output: event => {
        if (!runtime || this.deps.runtime.get(info.id) !== runtime || this.deps.isShuttingDown()) return;
        // A watch or pull can already have seen this output before the paced byte stream.
        runtime.outputRevision = event.outputRevision > 0
          ? Math.max(runtime.outputRevision, event.outputRevision)
          : runtime.outputRevision + 1;
        runtime.lastReceivedByteMono = performance.now();
        runtime.lastReceivedByteAt = Date.now();
        runtime.muxLastSeq = event.seq;
        if (event.data.length > 0) this.queueRawOutput(info.id, runtime, event.seq, event.data);
      },
      event: evt => {
        if (!runtime || this.deps.runtime.get(info.id) !== runtime || this.deps.isShuttingDown()) return;
        if (evt.event === 'input_rejected') {
          this.emitViewers(info.id, {
            type: 'error', request: 'input',
            code: typeof evt.code === 'string' ? evt.code : 'TERMINAL_INTERACTION_BUSY',
            message: typeof evt.error === 'string' ? evt.error : 'Terminal input was rejected',
          });
          return;
        }
        if (evt.event === 'meta' || evt.event === 'metaChanged') {
          const title = typeof evt.paneTitle === 'string' ? evt.paneTitle : typeof evt.title === 'string' ? evt.title : undefined;
          const fg = typeof evt.foregroundCommand === 'string' ? evt.foregroundCommand : typeof evt.fgCommand === 'string' ? evt.fgCommand : undefined;
          const cwd = typeof evt.cwd === 'string' ? evt.cwd : undefined;
          const passwordInput = typeof evt.passwordInput === 'boolean' ? evt.passwordInput : undefined;
          const passwordChanged = passwordInput !== undefined && passwordInput !== Boolean(runtime.passwordInput);
          if (passwordChanged) {
            runtime.passwordInput = passwordInput || undefined;
          }
          const emitted = this.updateMetadata(runtime, {
            ...(cwd ? { cwd } : {}),
            foregroundCommand: fg,
            ...(title ? { paneTitle: title } : {}),
          });
          if (passwordChanged && !emitted) {
            const current = this.deps.store.findTerminal(info.id);
            if (current && current.state !== 'exited') {
              this.emit(info.id, { type: 'state', terminal: this.viewerState(current) });
            }
          }
          return;
        }
        if (evt.event === 'notification') {
          if (evt.passwordInput !== true && (typeof evt.body === 'string' || typeof evt.title === 'string')) {
            this.notice(runtime, 'osc', typeof evt.title === 'string' ? evt.title : 'Terminal', typeof evt.body === 'string' ? evt.body : '');
          }
          return;
        }
        if (evt.event === 'progress') {
          const next = normalizeMuxProgress(evt);
          if (!sameTerminalProgress(runtime.progress, next)) {
            runtime.progress = next;
            const current = this.deps.store.findTerminal(info.id);
            if (current && current.state !== 'exited') {
              this.emit(info.id, { type: 'state', terminal: this.viewerState(current) });
            }
          }
          return;
        }
        if (evt.event === 'command_block') {
          const block = normalizeMuxCommandBlock(evt.block);
          if (block) {
            const finished = block.status === 'completed' || block.status === 'failed';
            if (block.status === 'running' || finished) this.scheduleProcessProbe(runtime);
            this.emit(info.id, { type: 'commandBlock', block });
            if (finished && evt.passwordInput !== true && (block.durationMs ?? 0) >= TERMINAL_BUDGET.longCommandNoticeMs) {
              this.notice(runtime, 'command', block.status === 'completed' ? 'Terminal command completed' : 'Terminal command failed',
                block.command || runtime.foregroundCommand || 'Shell');
            }
            if (finished && typeof block.exitCode === 'number') {
              if (runtime.lastExitCode !== block.exitCode) {
                runtime.lastExitCode = block.exitCode;
                const current = this.deps.store.findTerminal(info.id);
                if (current && current.state === 'running') {
                  this.emit(info.id, { type: 'state', terminal: this.viewerState(current) });
                }
              }
            }
          }
          return;
        }
        if (evt.event === 'clipboard_write') {
          const isPlainText = evt.mime === 'text/plain' || (typeof evt.mime === 'string' && evt.mime.startsWith('text/plain;'));
          if (isPlainText && typeof evt.text === 'string' && evt.text.length > 0) {
            const location: 'standard' | 'selection' | 'primary' =
              evt.location === 'selection' || evt.location === 'primary' ? evt.location : 'standard';
            const byteLen = typeof evt.byteLen === 'number' && Number.isSafeInteger(evt.byteLen) && evt.byteLen >= 0
              ? evt.byteLen
              : Buffer.byteLength(evt.text, 'utf8');
            this.emit(info.id, {
              type: 'clipboard',
              location,
              mime: 'text/plain',
              text: evt.text,
              byteLen,
              ...(evt.truncated ? { truncated: true } : {}),
            });
          }
          return;
        }
        if (evt.event === 'unknown_sequence') {
          // Riffet browser handoff shim emits OSC 7777;riffet-open;<url>.
          // Other unknown sequences are intentionally ignored (no terminal noise).
          if (evt.kind === 'osc' && typeof evt.content === 'string') {
            const url = parseBrowserHandoffContent(evt.content);
            if (url) {
              this.emit(info.id, {
                type: 'urlHandoff',
                url,
                ...(evt.truncated ? { truncated: true } : {}),
              });
            }
          }
          return;
        }
        if (evt.event === 'command_mark' || evt.event === 'commandMark') {
          const rawMark = evt.mark;
          const mark = typeof rawMark === 'string'
            ? rawMark
            : (rawMark && typeof rawMark === 'object' && typeof (rawMark as { kind?: unknown }).kind === 'string'
              ? (rawMark as { kind: string }).kind
              : '');
          if (mark === 'C') this.updateMetadata(runtime, { commandRunning: true });
          else if (mark === 'A' || mark === 'D') this.updateMetadata(runtime, { commandRunning: false });
          return;
        }
        if (evt.event === 'surface_frame') {
          const payload = evt.frame && typeof evt.frame === 'object'
            ? evt.frame as unknown as MuxSurfaceFramePayload
            : undefined;
          if (payload) {
            const reason = typeof evt.reason === 'string' ? evt.reason : undefined;
            this.deps.onMuxSurfaceFrame?.(info.id, runtime, payload, reason);
          }
          return;
        }
        if (evt.event === 'output_lagged') {
          runtime.muxSubscribed = false;
          setContinuousCoverage(runtime, false);
          this.flushOutput(info.id, runtime);
          runtime.muxDecoder = new TextDecoder('utf-8');
          runtime.muxUtf8Carry = undefined;
          const activeViewers = [...(this.deps.listeners.get(info.id) ?? [])].filter(viewer => !viewer.closed);
          if (activeViewers.length) {
            this.seedViewers(info.id, activeViewers);
          } else if (this.deps.observers.has(info.id)) {
            this.ensureMuxOutputSubscribed(info.id, runtime);
          }
          return;
        }
        if (evt.event === 'exit') {
          if (evt.signal === 9 && status.exitConfirmed === undefined) return;
          const code = muxStatusExitCode({ exitCode: evt.exitCode, signal: evt.signal });
          if (!attachReady) {
            earlyExit = { code };
            return;
          }
          void this.finishExit(info.id, code, runtime);
        }
      },
      close: () => {
        if (!runtime || this.deps.runtime.get(info.id) !== runtime || this.deps.isShuttingDown()) return;
        void this.onAttachExit(info.id, runtime);
      },
    });
    if (this.deps.isShuttingDown() || this.deps.runtime.has(info.id)) {
      client.close();
      return;
    }
    const now = Date.now();
    const statusTitle = status.paneTitle ?? status.title;
    const statusLastOutputAt = status.lastOutputAtMs ?? status.lastOutputAt;
    const initialProgress = normalizeMuxProgress(status.progress);
    const initialPasswordInput = status.passwordInput === true ? true : undefined;
    runtime = {
      terminalId: info.id,
      host: 'mux',
      kind: info.kind,
      ...this.behaviourOf(info),
      mux: client,
      pane: status.paneId?.trim() || `mux:${terminalName(info.id)}`,
      sequence: 0,
      streamId: randomUUID(),
      paneTitle: info.kind === 'shell' ? (statusTitle ?? size.paneTitle) : settledPaneTitle(statusTitle ?? size.paneTitle),
      output: new OutputTail(),
      pendingRaw: [],
      lastOutputAt: statusLastOutputAt && statusLastOutputAt > 0 ? statusLastOutputAt : now,
      ...(statusLastOutputAt && statusLastOutputAt > 0
        ? {
            lastReceivedByteAt: statusLastOutputAt,
            lastReceivedByteMono: performance.now() - Math.max(0, status.quietMs ?? 0),
          }
        : {}),
      outputRevision: status.outputRevision ?? 0,
      outputBacklogged: false,
      coverageRevision: 0,
      attachedAt: now,
      snapshotGeneration: 0,
      muxDecoder: new TextDecoder('utf-8'),
      muxSubscribed: false,
      foregroundCommand: (status.foregroundCommand || status.fgCommand) || undefined,
      cgroupOomKills: info.kind === 'shell' ? status.cgroupOomKills : undefined,
      ...(initialProgress !== undefined ? { progress: initialProgress } : {}),
      ...(initialPasswordInput ? { passwordInput: true } : {}),
    };
    setContinuousCoverage(runtime, true);
    this.deps.runtime.set(info.id, runtime);
    if (status.cols !== size.cols || status.rows !== size.rows) {
      await muxHost.resize(info.id, size.cols, size.rows).catch(() => undefined);
    }
    const liveStatus = await muxHost.status(info.id);
    if (this.deps.isShuttingDown() || this.deps.stopping.has(info.id) || this.deps.runtime.get(info.id) !== runtime) return;
    if (earlyExit || (liveStatus && isMuxStatusDead(liveStatus))) {
      const code = earlyExit ? earlyExit.code : muxStatusExitCode(liveStatus!);
      await this.finishExit(info.id, code, runtime);
      return;
    }
    const current = this.deps.store.getTerminal(info.id);
    if (current.state === 'exited') {
      if (this.deps.runtime.get(info.id) === runtime) {
        this.deps.runtime.delete(info.id);
        closeRuntimeTransport(runtime);
      }
      return;
    }
    attachReady = true;
    const latestStatus = liveStatus ?? status;
    if (liveStatus) {
      if (liveStatus.progress !== undefined) {
        const nextProgress = normalizeMuxProgress(liveStatus.progress);
        if (!sameTerminalProgress(runtime.progress, nextProgress)) {
          runtime.progress = nextProgress;
        }
      }
      if (typeof liveStatus.passwordInput === 'boolean' && liveStatus.passwordInput !== Boolean(runtime.passwordInput)) {
        runtime.passwordInput = liveStatus.passwordInput || undefined;
      }
    }
    const latestFg = latestStatus.foregroundCommand ?? latestStatus.fgCommand;
    if (info.kind === 'shell' && latestFg !== undefined) runtime.foregroundCommand = latestFg || undefined;
    runtime.recording = latestStatus.recording;
    const updated = this.deps.store.updateTerminal(info.id, {
      state: 'running',
      ownerId: undefined,
      epoch: current.epoch + 1,
      ...(latestStatus.cwd ? { cwd: latestStatus.cwd } : {}),
      ...(latestFg !== undefined ? { foregroundCommand: latestFg || undefined } : {}),
      ...(latestStatus.commandRunning !== undefined ? { commandRunning: latestStatus.commandRunning } : {}),
    });
    this.reportLinkedTerminal(updated, true);
    this.emit(info.id, { type: 'state', terminal: updated });
    if (current.state === 'detached' || current.ownerId) this.deps.notifySessionInputAvailable(updated);
    const reattached = current.state === 'detached' || Boolean(current.ownerId) || current.epoch > 1;
    this.deps.onMuxAttached?.(info.id, runtime, reattached);
    this.scheduleProcessProbe(runtime);

    const viewers = this.deps.listeners.get(info.id);
    if (viewers?.size) {
      this.seedViewers(info.id, viewers);
    } else {
      this.ensureMuxOutputSubscribed(info.id, runtime);
      if (!this.deps.observers.has(info.id)) {
        setTimeout(() => this.restoreBackgroundSize(info.id), BACKGROUND_RESIZE_DELAY_MS).unref?.();
        this.scheduleIdleDetach(info.id);
      }
    }
  }

  cancelProcessProbe(runtime: TerminalRuntime): void {
    clearTimeout(runtime.portProbeTimer);
    runtime.portProbeTimer = undefined;
    runtime.portProbeRevision = (runtime.portProbeRevision ?? 0) + 1;
  }

  private scheduleProcessProbe(runtime: TerminalRuntime): void {
    if (runtime.kind !== 'shell' || this.deps.isShuttingDown() ||
      this.deps.stopping.has(runtime.terminalId) || this.deps.finalizations.has(runtime.terminalId)) return;
    this.cancelProcessProbe(runtime);
    const revision = runtime.portProbeRevision;
    runtime.portProbeTimer = setTimeout(() => {
      runtime.portProbeTimer = undefined;
      void this.refreshProcesses(runtime, revision).catch(() => undefined);
    }, TERMINAL_BUDGET.portProbeDebounceMs).unref();
  }

  private async refreshProcesses(runtime: TerminalRuntime, revision: number | undefined): Promise<void> {
    const id = runtime.terminalId;
    const status = await this.deps.muxHost.status(id);
    if (!status?.alive) return;
    const oldPorts = runtime.listeningPorts ?? [];
    const ports = await probeTerminalListeningPorts(status, oldPorts);
    if (this.deps.runtime.get(id) !== runtime || runtime.portProbeRevision !== revision ||
      this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.finalizations.has(id)) return;
    const info = this.deps.store.findTerminal(id);
    if (info?.state !== 'running') return;
    const portChanged = oldPorts.length !== ports.length || ports.some((port, index) => {
      const old = oldPorts[index];
      return old?.port !== port.port || old.pid !== port.pid || old.processName !== port.processName;
    });
    const previousOomKills = runtime.cgroupOomKills;
    const oomKills = status.cgroupOomKills ?? previousOomKills;
    runtime.listeningPorts = ports;
    runtime.cgroupOomKills = oomKills;
    if (portChanged || oomKills !== previousOomKills) this.emit(id, { type: 'state', terminal: info });
    if (previousOomKills !== undefined && oomKills !== undefined && oomKills > previousOomKills) {
      this.notice(runtime, 'oom', 'Terminal process ran out of memory', 'The system stopped a process in this terminal.');
    }
  }

  private notice(runtime: TerminalRuntime, kind: TerminalNotice['kind'], title: string, body: string): void {
    if (!this.deps.onTerminalNotice || runtime.kind !== 'shell') return;
    const info = this.deps.store.findTerminal(runtime.terminalId);
    if (!info || info.state === 'exited') return;
    if (kind !== 'oom') {
      if (runtime.passwordInput) return;
      const now = performance.now();
      for (const [id, at] of this.lastNoticeAt) {
        if (now - at >= TERMINAL_BUDGET.noticeCooldownMs) this.lastNoticeAt.delete(id);
      }
      if (this.lastNoticeAt.has(info.id)) return;
      this.lastNoticeAt.set(info.id, now);
    }
    const clean = (value: string, length: number) => redactSensitiveText(stripTerminalSequences(value)).trim().slice(0, length);
    try { this.deps.onTerminalNotice({ terminalId: info.id, projectId: info.projectId, title: clean(title, 120), body: clean(body, 512), kind }); }
    catch { /* Notices are advisory. */ }
  }

  private resolveMuxStreamPacing(id: string): { streamMode: 'raw' | 'sync_paced'; paceMs?: number } {
    const active = [...(this.deps.listeners.get(id) ?? [])].filter(viewer => !viewer.closed);
    if (!active.length) return { streamMode: 'raw' };
    let minPaceMs: number | undefined;
    for (const viewer of active) {
      if (viewer.streamMode !== 'sync_paced') return { streamMode: 'raw' };
      if (viewer.paceMs !== undefined) {
        minPaceMs = minPaceMs === undefined ? viewer.paceMs : Math.min(minPaceMs, viewer.paceMs);
      }
    }
    return minPaceMs !== undefined ? { streamMode: 'sync_paced', paceMs: minPaceMs } : { streamMode: 'sync_paced' };
  }

  private ensureMuxOutputSubscribed(id: string, runtime: TerminalRuntime): void {
    if (runtime.muxSubscribed) return;
    runtime.muxSubscribed = true;
    runtime.muxStreamMode = 'raw';
    runtime.muxPaceMs = undefined;
    setContinuousCoverage(runtime, true);
    void this.deps.muxHost.subscribe(runtime.mux, { wantSeed: false, streamMode: 'raw' }).catch(() => {
      if (this.deps.runtime.get(id) === runtime) {
        runtime.muxSubscribed = false;
        runtime.muxStreamMode = undefined;
        runtime.muxPaceMs = undefined;
        setContinuousCoverage(runtime, false);
      }
    });
    this.backfillMuxOutputTail(id, runtime);
  }

  private backfillMuxOutputTail(id: string, runtime: TerminalRuntime): void {
    if (runtime.output.length) return;
    void this.deps.muxHost.readOutputTail(id).then(buf => {
      if (!buf.length || this.deps.runtime.get(id) !== runtime || runtime.output.length) return;
      const text = buf.toString('utf8');
      runtime.output.append(text);
      if (this.deps.observers.has(id)) {
        this.deliver(id, { type: 'output', terminalId: id, data: text, sequence: runtime.sequence });
      }
    }).catch(() => undefined);
  }

  private maybePauseMuxOutput(id: string): void {
    if (this.deps.listeners.has(id) || this.deps.observers.has(id)) return;
    const runtime = this.deps.runtime.get(id);
    if (!runtime || !runtime.muxSubscribed) return;
    runtime.muxSubscribed = false;
    runtime.muxStreamMode = undefined;
    runtime.muxPaceMs = undefined;
    runtime.muxDecoder = new TextDecoder('utf-8');
    runtime.muxUtf8Carry = undefined;
    setContinuousCoverage(runtime, false);
    void this.deps.muxHost.unsubscribe(runtime.mux);
  }

  private queueRawOutput(id: string, runtime: TerminalRuntime, seq: number, chunk: Buffer): void {
    if (runtime.pendingRaw.push({ seq, data: chunk }) === 1) {
      queueMicrotask(() => this.flushOutput(id, runtime));
    }
  }

  private flushOutput(id: string, runtime: TerminalRuntime, flushCarry = false): void {
    const rawChunks = runtime.pendingRaw;
    const hasCarryToFlush = flushCarry && Boolean(runtime.muxUtf8Carry?.length);
    if (!rawChunks.length && !hasCarryToFlush) return;
    const chunks = rawChunks.length ? rawChunks.splice(0) : [];
    if (this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) {
      runtime.muxUtf8Carry = undefined;
      return;
    }
    flushMuxOutput(id, runtime, chunks, flushCarry, this.deps.listeners.get(id), this.deps.observers,
      viewer => this.seedViewers(id, [viewer]));
    this.scanDeviceCodes(id, runtime, chunks.map(chunk => chunk.data));
  }

  /** Best-effort OAuth device-code detection on raw output; never throws into the output path. */
  private scanDeviceCodes(id: string, runtime: TerminalRuntime, chunks: Buffer[]): void {
    if (chunks.length === 0) return;
    try {
      let state = this.deviceCodeScanners.get(runtime);
      if (!state) {
        state = { scanner: new DeviceCodeScanner(), decoder: new TextDecoder('utf-8') };
        this.deviceCodeScanners.set(runtime, state);
      }
      const text = state.decoder.decode(Buffer.concat(chunks), { stream: true });
      for (const candidate of state.scanner.feed(text)) {
        this.emit(id, {
          type: 'deviceAuth',
          code: candidate.code,
          provider: candidate.provider ?? 'generic',
          ...(candidate.verificationUri ? { verificationUri: candidate.verificationUri } : {}),
        });
      }
    } catch { /* detection is advisory */ }
  }

  private async onAttachExit(id: string, runtime: TerminalRuntime): Promise<void> {
    if (this.deps.runtime.get(id) !== runtime) return;
    this.cancelProcessProbe(runtime);
    runtime.outputBacklogged = false;
    setContinuousCoverage(runtime, false);
    clearTimeout(runtime.shellTitleTimer);
    runtime.shellTitleTimer = undefined;
    runtime.snapshotGeneration += 1;
    const pendingSnapshot = this.deps.snapshotTimers.get(id);
    if (pendingSnapshot) { clearTimeout(pendingSnapshot); this.deps.snapshotTimers.delete(id); }
    this.cancelIdleDetach(id);
    if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
    const dead = await this.paneExitCode(id).catch(() => undefined);
    if (this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.runtime.get(id) !== runtime) return;
    if (dead !== undefined) { await this.finishExit(id, dead, runtime); return; }
    this.deps.runtime.delete(id);
    const alive = await this.deps.host.hasSession(id).catch(() => undefined);
    // Only a replacement connection takes over recovery. A control change alone can also bump epoch.
    if (this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.runtime.has(id)) return;
    const info = this.deps.store.findTerminal(id);
    if (!info || info.state === 'exited') return;
    if (alive !== false) {
      const updated = this.deps.store.updateTerminal(id, { state: 'detached', ownerId: undefined });
      this.emit(id, { type: 'state', terminal: updated });
      const failures = Date.now() - runtime.attachedAt < ATTACH_STABLE_MS ? (this.deps.attachFailures.get(id) ?? 0) + 1 : 0;
      this.deps.attachFailures.set(id, failures);
      setTimeout(() => {
        if (this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.runtime.has(id)) return;
        const latest = this.deps.store.findTerminal(id);
        if (!latest || latest.state === 'exited') return;
        void this.attach(latest).catch(() => undefined);
      }, Math.min(REATTACH_DELAY_MS * 2 ** Math.max(0, failures - 1), REATTACH_MAX_DELAY_MS)).unref();
      return;
    }
    this.deps.attachFailures.delete(id);
    await this.finishExit(id, info.exitCode, runtime);
  }

  /** A retained dead pane is the authority; the outer connection's close status is unrelated. */
  paneExitCode(id: string): Promise<number | null | undefined> {
    return this.deps.host.paneExitCode(id);
  }

  finishExit(id: string, exitCode: number | null | undefined, runtime?: TerminalRuntime): Promise<void> {
    const current = this.deps.finalizations.get(id);
    if (current) return current;
    const task = this.completeExit(id, exitCode, runtime).finally(() => {
      if (this.deps.finalizations.get(id) === task) this.deps.finalizations.delete(id);
    });
    this.deps.finalizations.set(id, task);
    return task;
  }

  private async completeExit(id: string, exitCode: number | null | undefined, runtime?: TerminalRuntime): Promise<void> {
    if (this.deps.isShuttingDown()) return;
    const info = this.deps.store.getTerminal(id);
    if (info.state === 'exited' || this.deps.stopping.has(id)) return;
    const source = runtime ?? this.deps.runtime.get(id);
    if (source) {
      this.cancelProcessProbe(source);
      this.flushOutput(id, source, true);
    }
    const viewers = [...(this.deps.listeners.get(id) ?? [])];
    if (viewers.length) {
      const marker = { sequence: source?.sequence ?? 0, streamId: source?.streamId ?? randomUUID() };
      const tailText = await this.deps.muxHost.readText(id, 'styled', TERMINAL_SCROLLBACK_ROWS).catch(() => undefined);
      if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
      for (const viewer of viewers) {
        if (tailText) this.sendSnapshot(viewer, marker, { data: '\u001bc' + tailText, cols: info.cols, rows: info.rows });
        else if (source?.output.length) this.sendSnapshot(viewer, marker, { data: '\u001bc' + source.output.text(), cols: info.cols, rows: info.rows });
      }
    }
    const behaviour = source?.behaviour ?? this.deps.behaviourFor(info.kind, info.sessionId, isWarmupTerminal(info) ? warmupOf(info).backendId : undefined);
    let startupError: string | undefined;
    if (behaviour?.startupError && !source?.agentReady) {
      startupError = await this.detectStartupError(id, behaviour, source);
      if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
    }
    const updated = this.deps.store.updateTerminal(id, { state: 'exited', exitCode: exitCode ?? undefined, ownerId: undefined, epoch: info.epoch + 1 });
    this.cancelIdleDetach(id);
    const attached = this.deps.runtime.get(id);
    this.deps.runtime.delete(id);
    if (attached) {
      clearTimeout(attached.shellTitleTimer);
      closeRuntimeTransport(attached);
    }
    this.reportLinkedTerminal(updated, false, startupError);
    this.emit(id, { type: 'state', terminal: updated });
    this.emit(id, { type: 'exit', exitCode: exitCode ?? undefined });
    this.clearObservers(id);
    this.deps.onClearSurfaceWatchers?.(id);
    await this.deps.host.finalizeDead(id).catch(() => undefined);
  }

  private async detectStartupError(id: string, behaviour: TerminalBehaviour, source?: TerminalRuntime): Promise<string | undefined> {
    const captured = await this.deps.host.captureText(id, 'joined', { scrollback: STARTUP_SCAN_LINES }).catch(() => undefined);
    const paneText = captured?.trim() ? redactSensitiveText(stripTerminalSequences(captured)) : undefined;
    if (paneText && behaviour.ready?.(paneText)) return undefined;
    const streamText = source?.output.length ? redactSensitiveText(stripTerminalSequences(source.output.text())) : undefined;
    if (streamText && behaviour.ready?.(streamText)) return undefined;
    return (streamText ? behaviour.startupError?.(streamText) : undefined)
      ?? (paneText ? behaviour.startupError?.(paneText) : undefined);
  }

  scheduleSnapshot(id: string): void {
    const runtime = this.deps.runtime.get(id);
    if (!runtime) return;
    const pending = this.deps.snapshotTimers.get(id);
    if (pending) clearTimeout(pending);
    const generation = ++runtime.snapshotGeneration;
    runtime.reseedBy ??= Date.now() + RESEED_MAX_WAIT_MS;
    this.armSnapshotTimer(id, runtime, generation, SNAPSHOT_OUTPUT_QUIET_MS);
  }

  private armSnapshotTimer(id: string, runtime: TerminalRuntime, generation: number, delay: number): void {
    const timer = setTimeout(() => {
      this.deps.snapshotTimers.delete(id);
      if (this.deps.isShuttingDown() || this.deps.runtime.get(id) !== runtime || runtime.snapshotGeneration !== generation) return;
      const remainingQuietTime = SNAPSHOT_OUTPUT_QUIET_MS - (Date.now() - runtime.lastOutputAt);
      if (remainingQuietTime > 0 && Date.now() < (runtime.reseedBy ?? 0)) {
        this.armSnapshotTimer(id, runtime, generation, Math.min(remainingQuietTime, Math.max(0, (runtime.reseedBy ?? 0) - Date.now())));
        return;
      }
      runtime.reseedBy = undefined;
      this.seedViewers(id, this.deps.listeners.get(id) ?? []);
    }, delay);
    timer.unref?.();
    this.deps.snapshotTimers.set(id, timer);
  }

  private updateMetadata(runtime: TerminalRuntime, { paneTitle, cwd, foregroundCommand, commandRunning }: { cwd?: string; foregroundCommand?: string; paneTitle?: string; commandRunning?: boolean }): boolean {
    if (this.deps.isShuttingDown()) return false;
    const id = runtime.terminalId;
    const title = runtime.kind === 'shell' ? paneTitle : settledPaneTitle(paneTitle);
    const titleChanged = Boolean(title && title !== runtime.paneTitle);
    if (titleChanged) {
      runtime.paneTitle = title;
      if (runtime.kind === 'shell') this.scheduleShellTitleWrite(runtime);
    }
    const viewerTitleChanged = titleChanged && runtime.kind !== 'shell' && this.hasViewer(id);
    const foregroundChanged = runtime.kind === 'shell' && foregroundCommand !== undefined &&
      (foregroundCommand || undefined) !== runtime.foregroundCommand;
    if (foregroundChanged) {
      runtime.foregroundCommand = foregroundCommand || undefined;
      this.scheduleProcessProbe(runtime);
    }
    if (!viewerTitleChanged && !foregroundChanged && !cwd && !foregroundCommand && commandRunning === undefined) return false;
    const current = this.deps.store.findTerminal(id);
    if (!current || current.state === 'exited') return false;
    const nextPatch: Partial<TerminalInfo> = {};
    if (cwd && cwd !== current.cwd) nextPatch.cwd = cwd;
    if (foregroundCommand !== undefined && (foregroundCommand || undefined) !== current.foregroundCommand) {
      nextPatch.foregroundCommand = foregroundCommand || undefined;
    }
    if (commandRunning !== undefined && commandRunning !== current.commandRunning) nextPatch.commandRunning = commandRunning;
    if (Object.keys(nextPatch).length) {
      this.emit(id, { type: 'state', terminal: this.deps.store.updateTerminal(id, nextPatch) });
      return true;
    } else if (foregroundChanged) {
      this.emit(id, { type: 'state', terminal: current });
      return true;
    } else if (viewerTitleChanged) {
      this.emitViewers(id, { type: 'state', terminal: this.viewerState(current) });
    }
    return false;
  }

  private scheduleShellTitleWrite(runtime: TerminalRuntime): void {
    if (runtime.shellTitleTimer) return;
    const id = runtime.terminalId;
    runtime.shellTitleTimer = setTimeout(() => {
      runtime.shellTitleTimer = undefined;
      if (this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.runtime.get(id) !== runtime) return;
      const current = this.deps.store.findTerminal(id);
      if (!current || current.state === 'exited' || current.paneTitle === runtime.paneTitle) return;
      this.emit(id, { type: 'state', terminal: this.deps.store.updateTerminal(id, { paneTitle: runtime.paneTitle }) });
    }, TERMINAL_BUDGET.shellTitleWriteMs);
    runtime.shellTitleTimer.unref();
  }

  cancelIdleDetach(id: string): void {
    const timer = this.deps.idleDetachTimers.get(id);
    if (timer) { clearTimeout(timer); this.deps.idleDetachTimers.delete(id); }
  }

  scheduleIdleDetach(id: string): void {
    const delay = this.deps.idleDetachMs ?? IDLE_DETACH_DEFAULT_MS;
    if (!(delay > 0) || this.deps.isShuttingDown()) return;
    const info = this.deps.store.findTerminal(id);
    if (!info || info.kind !== 'shell' || info.state === 'exited') return;
    if (this.deps.listeners.has(id) || this.deps.observers.has(id) || this.eventListeners.has(id) || this.deps.hasSurfaceWatchers?.(id)) return;
    this.cancelIdleDetach(id);
    const timer = setTimeout(() => {
      this.deps.idleDetachTimers.delete(id);
      if (this.deps.isShuttingDown() || this.deps.listeners.has(id) || this.deps.observers.has(id) || this.eventListeners.has(id) || this.deps.hasSurfaceWatchers?.(id) || this.deps.hasExclusiveOperation(id)) return;
      const attached = this.deps.runtime.get(id);
      if (!attached || attached.kind !== 'shell') return;
      const current = this.deps.store.findTerminal(id);
      if (!current || current.state === 'exited') return;
      this.deps.runtime.delete(id);
      this.cancelProcessProbe(attached);
      clearTimeout(attached.shellTitleTimer);
      attached.snapshotGeneration += 1;
      const pendingSnapshot = this.deps.snapshotTimers.get(id);
      if (pendingSnapshot) { clearTimeout(pendingSnapshot); this.deps.snapshotTimers.delete(id); }
      closeRuntimeTransport(attached);
      const updated = this.deps.store.updateTerminal(id, { state: 'detached', ownerId: undefined });
      this.emit(id, { type: 'state', terminal: updated });
    }, delay);
    timer.unref?.();
    this.deps.idleDetachTimers.set(id, timer);
  }

  /** Reports whether the session's own terminal is alive; `Session.state` itself is derived (see `deriveSessionState`). */
  reportLinkedTerminal(terminal: TerminalInfo, live: boolean, startupError?: string): void {
    if (!terminal.sessionId || !isAgentTerminal(terminal.kind)) return;
    const session = this.deps.store.getSession(terminal.sessionId);
    if (session.kind !== 'native' || session.archivedAt || session.terminalId !== terminal.id) return;
    const state = deriveSessionState({ current: session.state, terminalLive: live, startError: Boolean(startupError) });
    if (state === session.state && !(state !== 'failed' && session.error)) return;
    const updated = this.deps.store.updateSession(session.id, { ...sessionStatePatch(session, state, startupError), terminalId: terminal.id });
    if (startupError) this.deps.store.appendEvent(session.id, 'session', { session: updated });
  }

  emit(id: string, message: TerminalServerMessage, muxSeq?: number): void {
    if (message.type === 'state') message = { type: 'state', terminal: this.viewerState(message.terminal) };
    this.emitViewers(id, message, muxSeq);
    const observation = observationFor(id, message);
    if (observation) this.deliver(id, observation);
    if (message.type === 'state' || message.type === 'commandBlock' || message.type === 'exit') {
      const listeners = this.eventListeners.get(id);
      if (message.type === 'exit') {
        this.eventListeners.delete(id);
        this.lastNoticeAt.delete(id);
      }
      for (const listener of listeners ?? []) { try { listener(message); } catch { /* A listener's failure is its own. */ } }
    }
  }

  private viewerState(terminal: TerminalInfo): TerminalInfo {
    const runtime = this.deps.runtime.get(terminal.id);
    const overlaid = overlayRuntimeTerminalState(terminal, runtime);
    if (overlaid.kind === 'shell') return overlaid;
    const paneTitle = runtime?.paneTitle ?? settledPaneTitle(overlaid.paneTitle);
    return { ...overlaid, paneTitle };
  }

  private emitViewers(id: string, message: TerminalServerMessage, muxSeq?: number): void {
    emitViewers(this.deps.listeners.get(id), message, muxSeq, viewer => this.seedViewers(id, [viewer]));
  }

  private deliver(id: string, observation: TerminalObservation): void {
    deliver(this.deps.observers.get(id), observation);
  }

  clearObservers(id: string): void {
    this.deps.observers.delete(id);
  }

  private behaviourOf(info: TerminalInfo): { behaviour?: TerminalBehaviour } {
    const behaviour = this.deps.behaviourFor(info.kind, info.sessionId, isWarmupTerminal(info) ? warmupOf(info).backendId : undefined);
    return behaviour ? { behaviour } : {};
  }
}
