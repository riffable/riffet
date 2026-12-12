import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type {
  NativeBackendId, Project, TerminalInfo, TerminalProgress, TerminalServerMessage,
} from '../../../../packages/contracts/src/index.js';
import {
  TERMINAL_BINARY_PROTOCOL,
  TERMINAL_BUDGET,
  TERMINAL_NO_REPLIES_PROTOCOL,
  TERMINAL_SCROLLBACK_ROWS,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { deriveSessionState, sessionStatePatch } from '../backends/service.js';
import { redactSensitiveText } from '../settings/config-documents.js';
import { stripTerminalSequences } from '../../../../packages/plugin-api/src/kit/terminal-text.js';
import { ControlClient } from './control.js';
import {
  normalizeMuxCommandBlock,
  normalizeMuxProgress,
  type MuxHost,
  type MuxStatus,
  type MuxSurfaceFramePayload,
} from './mux-host.js';
import { OuterTerminalState } from './protocol-state.js';
import { QueryStripper } from './query-stripper.js';
import { assembleSeed, seedCommands, seedLine, SEED_BLOCKS, type Seed } from './seed.js';
import type { TerminalHost } from './terminal-host.js';
import {
  appearanceCommands, ATTACH_STABLE_MS, BACKGROUND_COLS, BACKGROUND_RESIZE_DELAY_MS, BACKGROUND_ROWS,
  closeRuntimeTransport, HISTORY_CAPTURE_BYTES, hostOf, IDLE_DETACH_DEFAULT_MS, isAgentTerminal,
  isWarmupTerminal, MAX_UNACKED_CHARS, observationFor, OutputTail, overlayRuntimeTerminalState,
  PANE_EXIT_FORMAT, parsePaneExitCode, REATTACH_DELAY_MS, REATTACH_MAX_DELAY_MS, RESEED_MAX_WAIT_MS,
  SEED_RETRY_MAX_MS, SEED_RETRY_MS, setContinuousCoverage, SNAPSHOT_OUTPUT_QUIET_MS,
  STARTUP_SCAN_LINES, terminalName, warmupOf, type TerminalBehaviour, type TerminalObservation,
  type TerminalObserver, type TerminalRuntime, type TerminalSubscribeOptions,
  type TerminalSubscription, type Viewer,
} from './shared.js';

function settledPaneTitle(title: string | undefined): string | undefined {
  return title?.replace(/^[\u2800-\u28ff]+\s*/, '').trim() || undefined;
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

/**
 * Splits a UTF-8 byte buffer so `complete` never ends mid-character.
 * Inspects at most the last 3 bytes in O(1) with zero allocation in the common complete case.
 */
export function splitCompleteUtf8(buf: Buffer): { complete: Buffer; carry: Buffer | undefined } {
  const len = buf.length;
  if (len === 0 || buf[len - 1]! < 0x80) return { complete: buf, carry: undefined };
  const min = Math.max(0, len - 3);
  let leadIndex = -1;
  for (let i = len - 1; i >= min; i -= 1) {
    const b = buf[i]!;
    if ((b & 0xc0) !== 0x80) {
      leadIndex = i;
      break;
    }
  }
  if (leadIndex < 0) return { complete: buf, carry: undefined };
  const lead = buf[leadIndex]!;
  let expectedLen: number;
  if (lead < 0x80) expectedLen = 1;
  else if (lead >= 0xc2 && lead <= 0xdf) expectedLen = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expectedLen = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expectedLen = 4;
  else return { complete: buf, carry: undefined };
  if (len - leadIndex >= expectedLen) return { complete: buf, carry: undefined };
  return {
    complete: buf.subarray(0, leadIndex),
    carry: Buffer.from(buf.subarray(leadIndex)),
  };
}

/** Counts UTF-16 code units represented by a UTF-8 byte buffer in a single allocation-free pass. */
export function utf8ToUtf16Length(bytes: Uint8Array): number {
  let units = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b < 0x80) units += 1;
    else if (b >= 0xc0) units += b >= 0xf0 ? 2 : 1;
  }
  return units;
}

function concatRawChunks(carry: Buffer | undefined, chunks: readonly { seq: number; data: Buffer }[]): Buffer {
  if (!carry?.length) {
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) return chunks[0]!.data;
    return Buffer.concat(chunks.map(chunk => chunk.data));
  }
  if (chunks.length === 0) return carry;
  return Buffer.concat([carry, ...chunks.map(chunk => chunk.data)]);
}

export interface TerminalStreamDeps {
  store: Store;
  socketPath: string;
  muxHost?: MuxHost;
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
  ensureRestored(id: string): Promise<void>;
  assertTmuxVersion(): Promise<void>;
  ensureModernServerOptions(): Promise<void>;
  paneFeatures(): Promise<boolean>;
  tmux(args: string[]): Promise<string>;
  runTmux(args: string[], timeout?: number, extraEnv?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<string>;
  tmuxProcessEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  hostFor(id: string): TerminalHost;
  resizeWindow(id: string, cols: number, rows: number): Promise<void>;
  behaviourFor(kind: TerminalInfo['kind'], sessionId: string | undefined, backendId: NativeBackendId | undefined): TerminalBehaviour | undefined;
  notifySessionInputAvailable(terminal: TerminalInfo): void;
  onMuxSurfaceFrame?: (id: string, runtime: TerminalRuntime, payload: MuxSurfaceFramePayload, reason?: string) => void;
  onMuxAttached?: (id: string, runtime: TerminalRuntime) => void;
  hasSurfaceWatchers?: (id: string) => boolean;
  onClearSurfaceWatchers?: (id: string) => void;
}

export class TerminalStream {
  constructor(private readonly deps: TerminalStreamDeps) {}

  /**
   * A viewer first gets a `snapshot` (the pane's scrollback, screen and modes, see `seed.ts`), then the
   * pane's output. Protocol 3 viewers ack what they have written; one that falls too far behind is
   * dropped to a fresh snapshot instead of being disconnected. Protocol 2 snapshots carry the
   * screen only, because those clients read the scrollback from `history()`.
   */
  subscribe(id: string, callback: (message: TerminalServerMessage) => void, options: TerminalSubscribeOptions = {}): TerminalSubscription {
    const protocol = options.protocol ?? 2;
    const viewer: Viewer = {
      send: callback,
      ...(options.sendBinaryOutput ? { sendBinaryOutput: options.sendBinaryOutput } : {}),
      ...(options.sendBinarySnapshot ? { sendBinarySnapshot: options.sendBinarySnapshot } : {}),
      protocol,
      ...(options.streamMode ? { streamMode: options.streamMode } : {}),
      ...(options.paceMs !== undefined ? { paceMs: options.paceMs } : {}),
      ...(options.maxScrollbackRows !== undefined ? { maxScrollbackRows: options.maxScrollbackRows } : {}),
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
      if (info.state !== 'exited') await this.attach(info, this.deps.store.getProject(info.projectId));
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
        if (runtime?.host === 'mux' && runtime.mux && runtime.muxSubscribed && runtime.muxStreamMode !== 'sync_paced') {
          const { streamMode, paceMs } = this.resolveMuxStreamPacing(id);
          if (streamMode === 'sync_paced') {
            runtime.muxStreamMode = streamMode;
            runtime.muxPaceMs = paceMs;
            void this.deps.muxHost?.subscribe(runtime.mux, {
              wantSeed: false,
              streamMode,
              ...(paceMs !== undefined ? { paceMs } : {}),
            }).catch(() => undefined);
          }
        }
      }
    };
    return Object.assign(unsubscribe, {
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
    if (runtime?.host === 'mux') {
      this.ensureMuxOutputSubscribed(id, runtime);
      this.backfillMuxOutputTail(id, runtime);
    }
    let closed = false;
    if (!runtime) void this.deps.ensureRestored(id).then(() => {
      if (closed) return;
      const restored = this.deps.runtime.get(id);
      if (restored?.output.length) this.deliver(id, { type: 'output', terminalId: id, data: restored.output.text(), sequence: restored.sequence });
      if (restored?.host === 'mux') {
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

  /** Bring viewers to the pane's present state with one seed (`seed.ts` for tmux, `subscribe` for mux). */
  seedViewers(id: string, viewers: Iterable<Viewer>, options: { resume?: () => void; attempt?: number } = {}): void {
    const runtime = this.deps.runtime.get(id);
    const targets = [...viewers].filter(viewer => !viewer.closed);
    if (!runtime || !targets.length || this.deps.isShuttingDown()) return;
    if (runtime.host === 'mux' && runtime.muxStreamMode === 'sync_paced') {
      const targetSet = new Set(targets);
      for (const active of this.deps.listeners.get(id) ?? []) {
        if (!active.closed && !targetSet.has(active)) {
          targetSet.add(active);
          targets.push(active);
        }
      }
    }
    const tickets = new Map(targets.map(viewer => { viewer.seeding = true; viewer.seedInFlight = true; return [viewer, ++viewer.seedTicket] as const; }));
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

    if (runtime.host === 'mux') {
      if (!runtime.mux || !this.deps.muxHost) { retry(targets); return; }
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
        const rawSeedBytes = res.seed ?? Buffer.alloc(0);
        const liveTargets = targets.filter(current);
        const freshStream = !wasSubscribed || runtime.muxLastSeq === undefined || runtime.muxLastSeq < res.seq;
        const activeListeners = [...(this.deps.listeners.get(id) ?? [])].filter(viewer => !viewer.closed);
        const coversAllActive = activeListeners.every(viewer => liveTargets.includes(viewer));
        if (freshStream || coversAllActive) {
          runtime.muxUtf8Carry = undefined;
        }
        const needsTextSeed = liveTargets.some(viewer => !(viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinarySnapshot));
        let seedText = '';
        if (needsTextSeed) {
          const seedDecoder = new TextDecoder('utf-8');
          seedText = rawSeedBytes.length ? seedDecoder.decode(rawSeedBytes, { stream: true }) : '';
          if (freshStream) {
            runtime.muxDecoder = seedDecoder;
          }
        } else if (freshStream) {
          runtime.muxDecoder = undefined;
        }
        const seed: Seed = {
          data: seedText,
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
      return;
    }

    if (!runtime.control) { retry(targets); return; }
    const line = (options.resume ? `refresh-client -A '${runtime.pane}:continue' ; ` : '') + seedLine(runtime.pane);
    runtime.control.request(line, SEED_BLOCKS + (options.resume ? 1 : 0), all => {
      if (this.deps.runtime.get(id) !== runtime) return;
      options.resume?.();
      this.flushOutput(id, runtime);
      const blocks = all.slice(all.length - SEED_BLOCKS);
      const seeds = new Map<boolean, Seed | undefined>();
      const failed: Viewer[] = [];
      let metadataSynced = false;
      for (const viewer of targets) {
        if (!current(viewer)) continue;
        const history = viewer.protocol >= 3;
        if (!seeds.has(history)) seeds.set(history, assembleSeed(blocks, runtime.modes, history));
        const seed = seeds.get(history);
        if (seed) {
          if (!metadataSynced) {
            metadataSynced = true;
            this.updateMetadata(runtime, { cwd: seed.cwd, foregroundCommand: seed.foregroundCommand, paneTitle: seed.paneTitle });
          }
          this.sendSnapshot(viewer, runtime, seed);
        } else failed.push(viewer);
      }
      retry(failed);
    }).catch(() => retry(targets));
  }

  /** The seed replaces everything this viewer shows, so it also replaces its debt of unacked output. */
  sendSnapshot(
    viewer: Viewer,
    source: Pick<TerminalRuntime, 'sequence' | 'streamId'>,
    seed: Seed,
    seedMuxSeq?: number,
    rawSeedBytes?: Uint8Array,
  ): void {
    viewer.seeding = false;
    viewer.seedInFlight = false;
    viewer.minMuxSeq = seedMuxSeq;
    if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinarySnapshot && rawSeedBytes) {
      viewer.unacked = viewer.seedChars = utf8ToUtf16Length(rawSeedBytes);
      try {
        viewer.sendBinarySnapshot(source.sequence, seed.cols, seed.rows, source.streamId, rawSeedBytes);
      } catch { /* A disconnected browser does not own the terminal process. */ }
      return;
    }
    let data = seed.data;
    if (viewer.stripper) {
      viewer.stripper.reset();
      data = viewer.stripper.feed(data);
    }
    viewer.unacked = viewer.seedChars = data.length;
    try { viewer.send({ type: 'snapshot', data, cols: seed.cols, rows: seed.rows, sequence: source.sequence, streamId: source.streamId }); } catch { /* A disconnected browser does not own the terminal process. */ }
  }

  /** A phone that viewed the CLI leaves it narrow; widen it again once no browser is watching. */
  restoreBackgroundSize(id: string): void {
    const runtime = this.deps.runtime.get(id);
    if (!runtime || this.deps.listeners.has(id) || this.deps.hasExclusiveOperation(id) || this.deps.isShuttingDown()) return;
    const info = this.deps.store.listTerminals().find(item => item.id === id);
    if (!info || !isAgentTerminal(info.kind) || info.state !== 'running') return;
    const cols = Math.max(info.cols, BACKGROUND_COLS), rows = Math.max(info.rows, BACKGROUND_ROWS);
    if (cols === info.cols && rows === info.rows) return;
    void this.deps.resizeWindow(id, cols, rows).then(() => {
      if (this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) return;
      this.emit(id, { type: 'state', terminal: this.deps.store.updateTerminal(id, { cols, rows }) });
    }).catch(() => undefined);
  }

  async attach(info: TerminalInfo, project: Project): Promise<void> {
    if (this.deps.isShuttingDown() || this.deps.runtime.has(info.id)) return;
    if (hostOf(info) === 'mux') {
      await this.attachMux(info);
      return;
    }
    await this.deps.assertTmuxVersion();
    await this.deps.ensureModernServerOptions();
    const name = terminalName(info.id);
    await this.deps.tmux(['set-option', '-w', '-t', name, 'remain-on-exit', 'on', ';', 'set-hook', '-t', name, 'pane-died', `detach-client -s ${name}`, ...(await this.deps.paneFeatures().catch(() => false) ? appearanceCommands(info.id, info.appearance) : [])]);
    const dead = await this.paneExitCode(info.id);
    if (dead !== undefined) { await this.finishExit(info.id, dead); return; }
    const size = this.deps.store.getTerminal(info.id);
    const pane = (await this.deps.tmux([
      'set-option', '-t', name, 'status', 'off',
      ';', 'resize-window', '-t', name, '-x', String(size.cols), '-y', String(size.rows),
      ';', 'display-message', '-p', '-t', name, '#{pane_id}',
    ])).trim();
    if (!/^%\d+$/.test(pane)) throw new AppError('TMUX_COMMAND_FAILED', 'tmux could not complete the terminal operation', 503);
    if (this.deps.isShuttingDown() || this.deps.runtime.has(info.id)) return;
    let ready = false;
    let paused = false;
    const isCurrentPane = (from: string) => from === pane && this.deps.runtime.get(info.id) === runtime;
    const resumeCoverage = () => {
      paused = false;
      runtime.outputBacklogged = false;
      setContinuousCoverage(runtime, ready);
    };
    const control: ControlClient = new ControlClient(this.deps.socketPath, name, {
      output: (from, data) => { if (from === pane) this.queueOutput(info.id, runtime, data); },
      receivedOutput: (from, ageMs) => {
        if (!isCurrentPane(from)) return;
        runtime.outputRevision += 1;
        runtime.lastReceivedByteMono = performance.now();
        runtime.lastReceivedByteAt = Date.now();
        if (ageMs !== 0 && ready && !paused) {
          runtime.outputBacklogged = true;
          setContinuousCoverage(runtime, false);
        }
      },
      ready: () => {
        if (!isCurrentPane(pane)) return;
        ready = true;
        setContinuousCoverage(runtime, !paused);
        // pane-died detaches existing clients only. A CLI can exit between the
        // live check above and this client's attach, leaving a retained dead pane.
        void control.command(`display-message -p -t '${pane}' '${PANE_EXIT_FORMAT}'`).then(lines => {
          const code = parsePaneExitCode(lines.join('\n'));
          if (code !== undefined && isCurrentPane(pane)) return this.finishExit(info.id, code, runtime);
        }).catch(() => undefined);
      },
      resumed: from => { if (isCurrentPane(from)) resumeCoverage(); },
      pause: from => {
        if (!isCurrentPane(from)) return;
        paused = true;
        runtime.outputBacklogged = false;
        runtime.continuousSinceMono = undefined;
        const pauseRevision = ++runtime.coverageRevision;
        // Older tmux versions can put %continue inside the refresh reply's block.
        const resume = () => {
          if (isCurrentPane(pane) && runtime.coverageRevision === pauseRevision) resumeCoverage();
        };
        this.flushOutput(info.id, runtime);
        const viewers = [...this.deps.listeners.get(info.id) ?? []];
        if (viewers.length) this.seedViewers(info.id, viewers, { resume });
        else void control.request(`refresh-client -A '${pane}:continue'`, 1, resume).catch(() => undefined);
      },
      windowRenamed: renamed => {
        if (this.deps.runtime.get(info.id) !== runtime || this.deps.isShuttingDown()) return;
        const cleaned = renamed.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
        if (cleaned) this.updateMetadata(runtime, { paneTitle: cleaned });
      },
      exit: () => { void this.onAttachExit(info.id, runtime); },
    }, {
      cwd: existsSync(project.cwd) ? project.cwd : homedir(),
      env: this.deps.tmuxProcessEnv(),
    });
    const now = Date.now();
    const runtime: TerminalRuntime = {
      terminalId: info.id,
      host: 'tmux',
      kind: info.kind,
      ...this.behaviourOf(info),
      control,
      pane,
      sequence: 0,
      streamId: randomUUID(),
      modes: new OuterTerminalState(),
      paneTitle: info.kind === 'shell' ? size.paneTitle : settledPaneTitle(size.paneTitle),
      output: new OutputTail(),
      pending: [],
      lastOutputAt: now,
      outputRevision: 0,
      outputBacklogged: false,
      coverageRevision: 0,
      attachedAt: now,
      snapshotGeneration: 0,
    };
    this.deps.runtime.set(info.id, runtime);
    const current = this.deps.store.getTerminal(info.id);
    const updated = this.deps.store.updateTerminal(info.id, { state: 'running', ownerId: undefined, epoch: current.epoch + 1 });
    this.reportLinkedTerminal(updated, true);
    this.emit(info.id, { type: 'state', terminal: updated });
    if (current.state === 'detached' || current.ownerId) this.deps.notifySessionInputAvailable(updated);
    this.seedViewers(info.id, this.deps.listeners.get(info.id) ?? []);
    if (!this.deps.listeners.has(info.id)) {
      setTimeout(() => this.restoreBackgroundSize(info.id), BACKGROUND_RESIZE_DELAY_MS).unref?.();
      this.scheduleIdleDetach(info.id);
    }
  }

  private async attachMux(info: TerminalInfo): Promise<void> {
    const muxHost = this.deps.muxHost;
    if (!muxHost) throw new AppError('MUX_UNAVAILABLE', 'riffet-mux host is not configured', 503);
    const status = await muxHost.status(info.id);
    if (!status) throw new AppError('MUX_SOCKET_MISSING', 'riffet-mux terminal is unavailable', 503, { missing: true });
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
        runtime.outputRevision = event.outputRevision > 0
          ? Math.max(runtime.outputRevision + 1, event.outputRevision)
          : runtime.outputRevision + 1;
        runtime.lastReceivedByteMono = performance.now();
        runtime.lastReceivedByteAt = Date.now();
        runtime.muxLastSeq = event.seq;
        if (event.data.length > 0) this.queueRawOutput(info.id, runtime, event.seq, event.data);
      },
      event: evt => {
        if (!runtime || this.deps.runtime.get(info.id) !== runtime || this.deps.isShuttingDown()) return;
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
            ...(fg ? { foregroundCommand: fg } : {}),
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
            this.emit(info.id, { type: 'commandBlock', block });
            if ((block.status === 'completed' || block.status === 'failed') && typeof block.exitCode === 'number') {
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
      modes: new OuterTerminalState(),
      paneTitle: info.kind === 'shell' ? (statusTitle ?? size.paneTitle) : settledPaneTitle(statusTitle ?? size.paneTitle),
      output: new OutputTail(),
      pending: [],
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
    const updated = this.deps.store.updateTerminal(info.id, {
      state: 'running',
      ownerId: undefined,
      epoch: current.epoch + 1,
      ...(latestStatus.cwd ? { cwd: latestStatus.cwd } : {}),
      ...(latestFg ? { foregroundCommand: latestFg } : {}),
      ...(latestStatus.commandRunning !== undefined ? { commandRunning: latestStatus.commandRunning } : {}),
    });
    this.reportLinkedTerminal(updated, true);
    this.emit(info.id, { type: 'state', terminal: updated });
    if (current.state === 'detached' || current.ownerId) this.deps.notifySessionInputAvailable(updated);
    this.deps.onMuxAttached?.(info.id, runtime);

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
    const muxHost = this.deps.muxHost;
    if (runtime.host !== 'mux' || !runtime.mux || !muxHost || runtime.muxSubscribed) return;
    runtime.muxSubscribed = true;
    runtime.muxStreamMode = 'raw';
    runtime.muxPaceMs = undefined;
    setContinuousCoverage(runtime, true);
    void muxHost.subscribe(runtime.mux, { wantSeed: false, streamMode: 'raw' }).catch(() => {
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
    if (runtime.host !== 'mux' || !this.deps.muxHost || runtime.output.length) return;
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
    if (!runtime || runtime.host !== 'mux' || !runtime.mux || !runtime.muxSubscribed) return;
    runtime.muxSubscribed = false;
    runtime.muxStreamMode = undefined;
    runtime.muxPaceMs = undefined;
    runtime.muxDecoder = new TextDecoder('utf-8');
    runtime.muxUtf8Carry = undefined;
    setContinuousCoverage(runtime, false);
    void this.deps.muxHost?.unsubscribe(runtime.mux);
  }

  private queueRawOutput(id: string, runtime: TerminalRuntime, seq: number, chunk: Buffer): void {
    const queue = (runtime.pendingRaw ??= []);
    if (queue.push({ seq, data: chunk }) === 1 && runtime.pending.length === 0) {
      queueMicrotask(() => this.flushOutput(id, runtime));
    }
  }

  private queueOutput(id: string, runtime: TerminalRuntime, data: string): void {
    if (runtime.pending.push(data) === 1 && !(runtime.pendingRaw?.length)) {
      queueMicrotask(() => this.flushOutput(id, runtime));
    }
  }

  private flushOutput(id: string, runtime: TerminalRuntime, flushCarry = false): void {
    const rawChunks = runtime.pendingRaw;
    const hasCarryToFlush = flushCarry && Boolean(runtime.muxUtf8Carry?.length);
    if (rawChunks?.length || hasCarryToFlush) {
      const chunks = rawChunks?.length ? rawChunks.splice(0) : [];
      if (this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) {
        runtime.muxUtf8Carry = undefined;
        return;
      }
      const combined = concatRawChunks(runtime.muxUtf8Carry, chunks);
      let complete: Buffer;
      if (flushCarry) {
        runtime.muxUtf8Carry = undefined;
        complete = combined;
      } else {
        const split = splitCompleteUtf8(combined);
        runtime.muxUtf8Carry = split.carry;
        complete = split.complete;
      }

      let minBatchSeq: number | undefined;
      let maxBatchSeq: number | undefined;
      if (chunks.length === 1) {
        minBatchSeq = maxBatchSeq = chunks[0]!.seq;
      } else if (chunks.length > 1) {
        minBatchSeq = maxBatchSeq = chunks[0]!.seq;
        for (let i = 1; i < chunks.length; i += 1) {
          const s = chunks[i]!.seq;
          if (s < minBatchSeq) minBatchSeq = s;
          if (s > maxBatchSeq) maxBatchSeq = s;
        }
      } else {
        minBatchSeq = maxBatchSeq = runtime.muxLastSeq;
      }

      if (complete.length > 0) {
        runtime.lastOutputAt = Date.now();
        runtime.sequence += 1;
        const seq = runtime.sequence;
        const streamId = runtime.streamId;

        let fullCharCount: number | undefined;
        const legacyViewers: Viewer[] = [];
        const filteredLegacyViewers: Array<{ viewer: Viewer; data: Buffer }> = [];

        for (const viewer of [...(this.deps.listeners.get(id) ?? [])]) {
          if (viewer.seeding || viewer.closed) continue;
          const minMuxSeq = viewer.minMuxSeq;
          const needsFilter = minMuxSeq !== undefined && minBatchSeq !== undefined && minBatchSeq <= minMuxSeq;
          if (needsFilter) {
            if (maxBatchSeq !== undefined && maxBatchSeq <= minMuxSeq) continue;
            const matching = chunks.filter(chunk => chunk.seq > minMuxSeq);
            if (!matching.length) continue;
            const filteredRaw = concatRawChunks(undefined, matching);
            const filteredBytes = flushCarry ? filteredRaw : splitCompleteUtf8(filteredRaw).complete;
            if (!filteredBytes.length) continue;
            if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinaryOutput) {
              const chars = utf8ToUtf16Length(filteredBytes);
              if ((viewer.unacked += chars) > MAX_UNACKED_CHARS + viewer.seedChars) {
                this.seedViewers(id, [viewer]);
                continue;
              }
              try { viewer.sendBinaryOutput(seq, streamId, filteredBytes); } catch { /* Disconnected browsers do not own the terminal process. */ }
              continue;
            }
            filteredLegacyViewers.push({ viewer, data: filteredBytes });
            continue;
          }

          if (viewer.protocol >= TERMINAL_BINARY_PROTOCOL && !viewer.stripper && viewer.sendBinaryOutput) {
            fullCharCount ??= utf8ToUtf16Length(complete);
            if ((viewer.unacked += fullCharCount) > MAX_UNACKED_CHARS + viewer.seedChars) {
              this.seedViewers(id, [viewer]);
              continue;
            }
            try { viewer.sendBinaryOutput(seq, streamId, complete); } catch { /* Disconnected browsers do not own the terminal process. */ }
            continue;
          }
          legacyViewers.push(viewer);
        }

        const sendLegacy = (viewer: Viewer, text: string) => {
          if (viewer.seeding || viewer.closed || !text) return;
          let outgoingText = text;
          if (viewer.stripper) {
            const filtered = viewer.stripper.feed(text);
            if (!filtered) return;
            outgoingText = filtered;
          }
          if (viewer.protocol >= 3 && (viewer.unacked += outgoingText.length) > MAX_UNACKED_CHARS + viewer.seedChars) {
            this.seedViewers(id, [viewer]);
            return;
          }
          try { viewer.send({ type: 'output', data: outgoingText, sequence: seq, streamId }); } catch { /* Disconnected browsers do not own the terminal process. */ }
        };

        for (const item of filteredLegacyViewers) {
          sendLegacy(item.viewer, new TextDecoder('utf-8').decode(item.data));
        }

        const hasObservers = Boolean(this.deps.observers.get(id)?.size);
        const needsBehaviour = Boolean(runtime.behaviour && (!runtime.agentReady || runtime.behaviour.startupError));
        if (legacyViewers.length > 0 || hasObservers || needsBehaviour) {
          const data = (runtime.muxDecoder ??= new TextDecoder('utf-8')).decode(complete, { stream: !flushCarry });
          if (data) {
            runtime.output.append(data);
            if (runtime.behaviour?.ready && !runtime.agentReady) {
              runtime.agentReady = runtime.behaviour.ready(stripTerminalSequences(runtime.output.tail(16 * 1024)));
            }
            for (const viewer of legacyViewers) {
              sendLegacy(viewer, data);
            }
            if (hasObservers) {
              this.deliver(id, { type: 'output', terminalId: id, data, sequence: seq });
            }
          }
        } else {
          // Pure zero-copy path: avoid keeping a stale OutputTail or partial decoder state if an observer attaches later.
          if (runtime.output.length) runtime.output = new OutputTail();
          runtime.muxDecoder = undefined;
        }
      }
      if (!runtime.pending.length) return;
    }

    if (!runtime.pending.length) return;
    const data = runtime.pending.join('');
    runtime.pending.length = 0;
    if (this.deps.runtime.get(id) !== runtime || this.deps.isShuttingDown()) return;
    runtime.lastOutputAt = Date.now();
    runtime.sequence += 1;
    runtime.output.append(data);
    const prevCwd = runtime.modes.cwd;
    const prevTitle = runtime.modes.paneTitle;
    const prevRunning = runtime.modes.commandRunning;
    runtime.modes.accept(data);
    if (runtime.modes.cwd !== prevCwd || runtime.modes.paneTitle !== prevTitle || runtime.modes.commandRunning !== prevRunning) {
      this.updateMetadata(runtime, {
        ...(runtime.modes.cwd !== prevCwd ? { cwd: runtime.modes.cwd } : {}),
        ...(runtime.modes.paneTitle !== prevTitle ? { paneTitle: runtime.modes.paneTitle } : {}),
        ...(runtime.modes.commandRunning !== prevRunning ? { commandRunning: runtime.modes.commandRunning } : {}),
      });
    }
    if (runtime.behaviour?.ready && !runtime.agentReady) runtime.agentReady = runtime.behaviour.ready(stripTerminalSequences(runtime.output.tail(16 * 1024)));
    this.emit(id, { type: 'output', data, sequence: runtime.sequence, streamId: runtime.streamId }, runtime.muxLastSeq);
  }

  private async onAttachExit(id: string, runtime: TerminalRuntime): Promise<void> {
    if (this.deps.runtime.get(id) !== runtime) return;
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
    if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
    if (dead !== undefined) { await this.finishExit(id, dead, runtime); return; }
    if (this.deps.runtime.get(id) === runtime) this.deps.runtime.delete(id);
    const alive = await this.deps.hostFor(id).hasSession(id).catch(() => false);
    if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
    if (alive) {
      const info = this.deps.store.findTerminal(id);
      if (!info || info.state === 'exited') return;
      const updated = this.deps.store.updateTerminal(id, { state: 'detached', ownerId: undefined });
      this.emit(id, { type: 'state', terminal: updated });
      const failures = Date.now() - runtime.attachedAt < ATTACH_STABLE_MS ? (this.deps.attachFailures.get(id) ?? 0) + 1 : 0;
      this.deps.attachFailures.set(id, failures);
      setTimeout(() => {
        if (this.deps.isShuttingDown() || this.deps.stopping.has(id) || this.deps.runtime.has(id)) return;
        const latest = this.deps.store.findTerminal(id);
        if (!latest || latest.state === 'exited') return;
        void this.attach(latest, this.deps.store.getProject(latest.projectId)).catch(() => undefined);
      }, Math.min(REATTACH_DELAY_MS * 2 ** Math.max(0, failures - 1), REATTACH_MAX_DELAY_MS)).unref();
      return;
    }
    this.deps.attachFailures.delete(id);
    await this.finishExit(id, this.deps.store.getTerminal(id).exitCode, runtime);
  }

  /** A retained dead pane is the authority; the outer client's exit status is unrelated. */
  paneExitCode(id: string): Promise<number | null | undefined> {
    return this.deps.hostFor(id).paneExitCode(id);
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
    const isMux = hostOf(info) === 'mux';
    const source = runtime ?? this.deps.runtime.get(id);
    if (source) this.flushOutput(id, source, true);
    const viewers = [...(this.deps.listeners.get(id) ?? [])];
    if (viewers.length) {
      const marker = { sequence: source?.sequence ?? 0, streamId: source?.streamId ?? randomUUID() };
      if (isMux) {
        const tailText = await this.deps.muxHost?.readText(id, 'styled', TERMINAL_SCROLLBACK_ROWS).catch(() => undefined);
        if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
        for (const viewer of viewers) {
          if (tailText) this.sendSnapshot(viewer, marker, { data: '\u001bc' + tailText, cols: info.cols, rows: info.rows });
          else if (source?.output.length) this.sendSnapshot(viewer, marker, { data: '\u001bc' + source.output.text(), cols: info.cols, rows: info.rows });
        }
      } else {
        const seeds = await this.captureSeed(id, source?.modes ?? new OuterTerminalState());
        if (this.deps.isShuttingDown() || this.deps.stopping.has(id)) return;
        for (const viewer of viewers) {
          const seed = viewer.protocol >= 3 ? seeds.full : seeds.screenOnly;
          if (seed) this.sendSnapshot(viewer, marker, seed);
          else if (source?.output.length) this.sendSnapshot(viewer, marker, { data: '\u001bc' + source.output.text(), cols: info.cols, rows: info.rows });
        }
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
    await this.deps.hostFor(id).finalizeDead(id).catch(() => undefined);
  }

  private async detectStartupError(id: string, behaviour: TerminalBehaviour, source?: TerminalRuntime): Promise<string | undefined> {
    // The control stream only carries output emitted after attaching, so check the retained pane
    // for readiness before interpreting stream text as a startup failure.
    const captured = await this.deps.hostFor(id).captureText(id, 'joined', { scrollback: STARTUP_SCAN_LINES }).catch(() => undefined);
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

  private async captureSeed(id: string, modes: OuterTerminalState): Promise<{ screenOnly?: Seed; full?: Seed }> {
    try {
      const blocks = await Promise.all(seedCommands(terminalName(id)).map(async tokens => {
        const text = await this.deps.runTmux(tokens, 5000, undefined, HISTORY_CAPTURE_BYTES);
        return (text === '' ? [] : text.replace(/\n$/, '').split('\n')).map(line => Buffer.from(line, 'utf8'));
      }));
      return { full: assembleSeed(blocks, modes, true), screenOnly: assembleSeed(blocks, modes, false) };
    } catch { return {}; }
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
    if (!viewerTitleChanged && !cwd && !foregroundCommand && commandRunning === undefined) return false;
    const current = this.deps.store.findTerminal(id);
    if (!current || current.state === 'exited') return false;
    const nextPatch: Partial<TerminalInfo> = {};
    if (cwd && cwd !== current.cwd) nextPatch.cwd = cwd;
    if (foregroundCommand && foregroundCommand !== current.foregroundCommand) nextPatch.foregroundCommand = foregroundCommand;
    if (commandRunning !== undefined && commandRunning !== current.commandRunning) nextPatch.commandRunning = commandRunning;
    if (Object.keys(nextPatch).length) {
      this.emit(id, { type: 'state', terminal: this.deps.store.updateTerminal(id, nextPatch) });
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
    if (this.deps.listeners.has(id) || this.deps.observers.has(id) || this.deps.hasSurfaceWatchers?.(id)) return;
    this.cancelIdleDetach(id);
    const timer = setTimeout(() => {
      this.deps.idleDetachTimers.delete(id);
      if (this.deps.isShuttingDown() || this.deps.listeners.has(id) || this.deps.observers.has(id) || this.deps.hasSurfaceWatchers?.(id) || this.deps.hasExclusiveOperation(id)) return;
      const attached = this.deps.runtime.get(id);
      if (!attached || attached.kind !== 'shell') return;
      const current = this.deps.store.findTerminal(id);
      if (!current || current.state === 'exited') return;
      this.deps.runtime.delete(id);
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
    this.emitViewers(id, message.type === 'state' ? { type: 'state', terminal: this.viewerState(message.terminal) } : message, muxSeq);
    const observation = observationFor(id, message);
    if (observation) this.deliver(id, observation);
  }

  private viewerState(terminal: TerminalInfo): TerminalInfo {
    const runtime = this.deps.runtime.get(terminal.id);
    const overlaid = overlayRuntimeTerminalState(terminal, runtime);
    if (overlaid.kind === 'shell') return overlaid;
    const paneTitle = runtime?.paneTitle ?? settledPaneTitle(overlaid.paneTitle);
    return { ...overlaid, paneTitle };
  }

  private emitViewers(id: string, message: TerminalServerMessage, muxSeq?: number): void {
    for (const viewer of [...this.deps.listeners.get(id) ?? []]) {
      if (viewer.closed) continue;
      if (message.type === 'output') {
        if (viewer.seeding) continue;
        if (viewer.minMuxSeq !== undefined && muxSeq !== undefined && muxSeq <= viewer.minMuxSeq) continue;
        let outgoing = message;
        if (viewer.stripper) {
          const filtered = viewer.stripper.feed(message.data);
          if (!filtered) continue;
          if (filtered !== message.data) outgoing = { ...message, data: filtered };
        }
        if (viewer.protocol >= 3 && (viewer.unacked += outgoing.data.length) > MAX_UNACKED_CHARS + viewer.seedChars) {
          this.seedViewers(id, [viewer]);
          continue;
        }
        try { viewer.send(outgoing); } catch { /* Disconnected browsers do not own the terminal process. */ }
        continue;
      }
      if (message.type === 'commandBlock' || message.type === 'clipboard') {
        if (viewer.seeding) continue;
        try { viewer.send(message); } catch { /* Disconnected browsers do not own the terminal process. */ }
        continue;
      }
      try { viewer.send(message); } catch { /* Disconnected browsers do not own the terminal process. */ }
    }
  }

  private deliver(id: string, observation: TerminalObservation): void {
    const group = this.deps.observers.get(id);
    if (!group || group.size === 0) return;
    for (const callback of [...group]) {
      try { callback(observation); } catch { /* Observers are best-effort hints; they must not interrupt terminal handling. */ }
    }
  }

  clearObservers(id: string): void {
    this.deps.observers.delete(id);
  }

  private behaviourOf(info: TerminalInfo): { behaviour?: TerminalBehaviour } {
    const behaviour = this.deps.behaviourFor(info.kind, info.sessionId, isWarmupTerminal(info) ? warmupOf(info).backendId : undefined);
    return behaviour ? { behaviour } : {};
  }
}
