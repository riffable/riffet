import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  TerminalAppearance,
  TerminalCommandBlock,
  TerminalGridDiagnostics,
  TerminalInfo,
  TerminalProgress,
} from '../../../../packages/contracts/src/index.js';
import { TERMINAL_BUDGET, TERMINAL_SCROLLBACK_ROWS } from '../../../../packages/contracts/src/index.js';
import type { CellGridRow, TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import {
  MuxCellGrid, assembleMuxSurfaceFrame, buildStoredRow, partitionMuxRows, validatePayloadGeometry,
  type MuxSurfaceFramePayload,
} from './mux-surface.js';
import { AppError } from '../errors.js';
import { delegatedCgroupRoot } from '../process/cgroup.js';
import { terminalAppearanceTone } from './appearance.js';
import { normalizeTerminalKeys } from './key-names.js';
import { muxExecutable } from './mux-bin.js';
import {
  MUX_PROTOCOL_VERSION,
  MuxSessionClient,
  muxRequestBytesOnce,
  muxRequestOnce,
  muxSocketPath,
  muxTargetMissing,
  spawnMuxDaemon,
  type MuxSessionHandlers,
} from './mux-client.js';
import {
  PANE_HANGUP_GRACE_MS,
  isAgentTerminal,
  terminalName,
  trimTrailingBlankLines,
  type TerminalRuntime,
} from './shared.js';

export {
  MuxCellGrid, buildMuxSurfaceFrame,
  type MuxWireColor, type MuxWireStyle, type MuxWireStyleRunTuple, type MuxWireStyleRun,
  type MuxWireRow, type MuxSurfaceFramePayload,
} from './mux-surface.js';

export interface MuxCreateOptions {
  terminalId: string;
  kind: TerminalInfo['kind'];
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  secretEnv?: Record<string, string>;
  appearance?: TerminalAppearance;
  launchMarker?: string;
}

export interface MuxStatus {
  created?: boolean;
  exitConfirmed?: boolean;
  terminalId?: string;
  paneId?: string;
  daemonPid?: number;
  daemonStart?: string;
  childPid?: number;
  childStart?: string;
  cols: number;
  rows: number;
  alive?: boolean;
  dead?: boolean;
  paneDead?: boolean;
  exitCode?: number | null;
  signal?: number | string | null;
  createdAt?: number;
  lastOutputAt?: number;
  lastOutputAtMs?: number;
  outputSeq?: number;
  outputRevision?: number;
  quietMs?: number;
  cwd?: string;
  foregroundCommand?: string;
  fgCommand?: string;
  paneTitle?: string;
  title?: string;
  commandRunning?: boolean;
  passwordInput?: boolean;
  progress?: TerminalProgress | null;
  meta?: Record<string, string>;
  buildHash?: string;
  memoryUsageBytes?: number;
  processRssBytes?: number;
  vtHeapBytes?: number;
  cgroupEvents?: string;
  cgroupMemoryBytes?: number;
  cgroupOomKills?: number;
}

export interface MuxPaneProcess {
  terminalId: string;
  pid: number;
  daemonPid?: number;
  daemonStart?: string;
  childStart?: string;
  buildHash?: string;
  vtMemoryUsageBytes?: number;
  processRssBytes?: number;
  cgroupEvents?: string;
  cgroupMemoryBytes?: number;
  cgroupOomKills?: number;
}

export interface MuxSubscribeResult {
  seq: number;
  cols: number;
  rows: number;
  seed?: Buffer;
  cwd?: string;
  foregroundCommand?: string;
  paneTitle?: string;
  commandRunning?: boolean;
  passwordInput?: boolean;
  progress?: TerminalProgress | null;
}

const COMMAND_BLOCK_STATUSES = new Set<TerminalCommandBlock['status']>([
  'prompt',
  'input',
  'running',
  'completed',
  'failed',
]);

/** Normalizes a `riffet-mux` OSC 9;4 progress payload (`{ state, progress? }`) into a `TerminalProgress` or `undefined` on remove/invalid. */
export function normalizeMuxProgress(raw: unknown): TerminalProgress | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as { state?: unknown; progress?: unknown; value?: unknown };
  const state = candidate.state;
  if (state !== 'set' && state !== 'error' && state !== 'indeterminate' && state !== 'pause') {
    return undefined;
  }
  const rawValue = typeof candidate.progress === 'number' ? candidate.progress : candidate.value;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue >= 0) {
    return { state, value: Math.min(100, Math.round(rawValue)) };
  }
  return { state };
}

/** Normalizes a `riffet-mux` OSC 133 command block payload into a `TerminalCommandBlock`. */
export function normalizeMuxCommandBlock(raw: unknown): TerminalCommandBlock | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'number' || !Number.isFinite(obj.id) || obj.id < 0) return undefined;
  if (typeof obj.status !== 'string' || !COMMAND_BLOCK_STATUSES.has(obj.status as TerminalCommandBlock['status'])) {
    return undefined;
  }
  if (typeof obj.startedAtMs !== 'number' || !Number.isFinite(obj.startedAtMs)) return undefined;
  return {
    id: Math.trunc(obj.id),
    cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
    status: obj.status as TerminalCommandBlock['status'],
    startedAtMs: Math.trunc(obj.startedAtMs),
    ...(typeof obj.command === 'string' ? { command: obj.command } : {}),
    ...(typeof obj.finishedAtMs === 'number' && Number.isFinite(obj.finishedAtMs) ? { finishedAtMs: Math.trunc(obj.finishedAtMs) } : {}),
    ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: Math.max(0, Math.trunc(obj.durationMs)) } : {}),
    ...(typeof obj.exitCode === 'number' && Number.isFinite(obj.exitCode) ? { exitCode: Math.trunc(obj.exitCode) } : {}),
  };
}

export type MuxReadTextMode = 'plain_trimmed' | 'styled' | 'joined' | 'tail';

export interface MuxSurfaceWatchOptions {
  mode?: 'sync_or_quiet' | 'sync_only' | 'quiet_only';
  quietMs?: number;
  maxIntervalMs?: number;
  deltaOnly?: boolean;
  overscanAbove?: number;
  overscanBelow?: number;
}

export interface MuxScrollbackRangeOptions {
  screen?: 'primary' | 'alternate';
  startRow: number;
  rowCount: number;
  mode?: 'vt' | 'plain';
  unwrap?: boolean;
  trim?: boolean;
}

export interface MuxScrollbackRangeResult {
  screen: string;
  startRow: number;
  returnedRows: number;
  totalScrollbackRows: number;
  bytes: Buffer;
}

export interface MuxSearchMatch {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  viewportStartRow?: number | null;
  viewportEndRow?: number | null;
}

export interface MuxSearchResult {
  needle: string;
  totalMatches: number;
  activeScreen: string;
  truncated: boolean;
  matches: MuxSearchMatch[];
}

export interface MuxSurfaceCaptureOptions {
  overscanAbove?: number;
  overscanBelow?: number;
  forceFull?: boolean;
}

interface CachedMuxSurface {
  readonly epoch: number;
  readonly outputRevision?: number;
  readonly cols: number;
  readonly rows: number;
  readonly paneId: string;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorVisible: boolean;
  readonly alternateScreen: boolean;
  readonly paneDead: boolean;
  readonly lastOutputAt?: number;
  readonly styleAvailable: boolean;
  readonly passwordInput?: boolean;
  readonly cursorVisualStyle?: 'bar' | 'block' | 'underline' | 'block_hollow';
  readonly grid: MuxCellGrid;
}

export interface MuxHostDeps {
  stateDir: string;
  socketDirectory: string;
  runtime: Map<string, TerminalRuntime>;
  getTerminalIds(): Map<string, TerminalInfo>;
}

// Keep the same connection through acknowledgement. A new socket at the same
// path may already belong to another host. Only the lock holder removes it.
async function stopMuxChild(client: MuxSessionClient, signal: 'SIGTERM' | 'SIGKILL', graceMs: number, timeoutMs: number): Promise<void> {
  const result = await client.requestJson<Pick<MuxStatus, 'created' | 'exitConfirmed' | 'paneDead' | 'signal' | 'exitCode'>>(
    'kill', { signal, graceMs }, timeoutMs,
  );
  if (result.created !== false && !(result.paneDead && result.exitConfirmed)) {
    // Older hosts synthesized SIGKILL on timeout. Preserve their socket until
    // retention expires. Normal wait statuses are still usable on those hosts.
    if (result.exitConfirmed === undefined && result.paneDead
      && (typeof result.exitCode === 'number' || (typeof result.signal === 'number' && result.signal > 0 && result.signal !== 9))) return;
    throw new AppError('MUX_EXIT_UNCONFIRMED', 'Terminal exit could not be confirmed', 503);
  }
  // An acknowledgement timeout cannot undo the already confirmed child exit.
  await client.requestJson('ack_destroy', {}, timeoutMs).catch(() => undefined);
}

/**
 * Node-side host adapter driving per-terminal `riffet-mux` daemons over Unix domain sockets.
 */
export class MuxHost {
  private readonly lastSurface = new Map<string, CachedMuxSurface>();

  constructor(private readonly deps: MuxHostDeps) {}

  private getLastSurface(terminalId: string): CachedMuxSurface | undefined {
    const entry = this.lastSurface.get(terminalId);
    if (!entry) return undefined;
    this.lastSurface.delete(terminalId);
    this.lastSurface.set(terminalId, entry);
    return entry;
  }

  private setLastSurface(terminalId: string, entry: CachedMuxSurface): void {
    this.lastSurface.delete(terminalId);
    while (this.lastSurface.size >= TERMINAL_BUDGET.surfaceCachedFrames) {
      const oldest = this.lastSurface.keys().next().value;
      if (oldest === undefined) break;
      this.lastSurface.delete(oldest);
    }
    this.lastSurface.set(terminalId, entry);
  }

  invalidateSurfaceCache(terminalId: string): void {
    this.lastSurface.delete(terminalId);
  }

  socketPath(terminalId: string): string {
    return muxSocketPath(this.deps.socketDirectory, terminalId);
  }

  private activeClient(terminalId: string): MuxSessionClient | undefined {
    const rt = this.deps.runtime.get(terminalId);
    return rt?.mux && !rt.mux.isClosed ? rt.mux : undefined;
  }

  private async request<T>(terminalId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
    const active = this.activeClient(terminalId);
    if (active) return active.requestJson<T>(method, params, timeoutMs);
    return muxRequestOnce<T>(this.socketPath(terminalId), method, params, timeoutMs);
  }

  private async requestBytes<M = Record<string, unknown>>(terminalId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<{ meta: M; bytes: Buffer }> {
    const active = this.activeClient(terminalId);
    if (active) return active.requestBytes<M>(method, params, timeoutMs);
    return muxRequestBytesOnce<M>(this.socketPath(terminalId), method, params, timeoutMs);
  }

  /** Spawns a detached `riffet-mux` daemon for `options.terminalId` and executes `hello` + `create`. */
  async create(options: MuxCreateOptions): Promise<{ daemonPid: number; childPid?: number; paneId: string }> {
    const bin = muxExecutable();
    if (!bin) {
      throw new AppError('MUX_MISSING', 'riffet-mux binary is not installed or not executable', 503);
    }
    const sockPath = this.socketPath(options.terminalId);
    const cgroupRoot = await delegatedCgroupRoot('RIFFET_TERMINAL_CGROUP_ROOT');
    const { pid: daemonPid } = await spawnMuxDaemon({
      bin,
      socketPath: sockPath,
      stateDir: this.deps.stateDir,
      terminalId: options.terminalId,
      deadRetentionMs: TERMINAL_BUDGET.muxDeadRetentionMs,
      ...(cgroupRoot ? { cgroupRoot } : {}),
    });

    let client: MuxSessionClient | undefined;
    try {
      client = await this.connect(options.terminalId, {}, 5_000, daemonPid);
      const agent = isAgentTerminal(options.kind);
      const childEnv: Record<string, string> = { ...(options.env ?? {}) };
      delete childEnv.RIFFET_TERMINAL_CGROUP_ROOT;
      delete childEnv.RIFFET_TASK_CGROUP_ROOT;
      const created = await client.requestJson<{ paneId?: string; pid?: number; childPid?: number }>('create', {
        terminalId: options.terminalId,
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        cols: options.cols,
        rows: options.rows,
        env: childEnv,
        ...(options.secretEnv && Object.keys(options.secretEnv).length ? { secretEnv: options.secretEnv } : {}),
        ...(options.appearance ? {
          appearance: {
            fg: options.appearance.foreground,
            bg: options.appearance.background,
            scheme: terminalAppearanceTone(options.appearance),
          },
        } : {}),
        scrollbackMaxBytes: agent ? TERMINAL_BUDGET.muxScrollbackBytesAgent : TERMINAL_BUDGET.muxScrollbackBytesShell,
        scrollbackMaxLines: agent ? TERMINAL_BUDGET.muxScrollbackLinesAgent : TERMINAL_BUDGET.muxScrollbackLinesShell,
        ...(options.launchMarker ? { meta: { launchMarker: options.launchMarker } } : {}),
      }, 10_000);
      const childPid = created.childPid ?? created.pid;
      if (options.launchMarker && childPid && childPid > 0) {
        await client.requestJson('set_meta', {
          entries: { launchMarker: options.launchMarker, launchPid: String(childPid) },
        }, 2_000).catch(() => undefined);
      }
      return {
        daemonPid,
        ...(childPid ? { childPid } : {}),
        paneId: created.paneId?.trim() || `mux:${terminalName(options.terminalId)}`,
      };
    } catch (error) {
      if (client && !client.isClosed) {
        await stopMuxChild(client, 'SIGKILL', 0, 2_000).catch(() => undefined);
      }
      throw error;
    } finally {
      client?.close();
    }
  }

  /** Connects a persistent `MuxSessionClient` and completes the `hello` handshake. */
  async connect(terminalId: string, handlers: MuxSessionHandlers, timeoutMs = 5_000, daemonPid?: number): Promise<MuxSessionClient> {
    const client = await MuxSessionClient.connect(this.socketPath(terminalId), handlers, timeoutMs);
    try {
      const hello = await client.requestJson<{ terminalId: string; pid: number; protocolVersion: number }>(
        'hello', { protocol: MUX_PROTOCOL_VERSION, role: 'server' }, timeoutMs,
      );
      if (hello.terminalId !== terminalId || hello.protocolVersion !== MUX_PROTOCOL_VERSION
        || (daemonPid !== undefined && hello.pid !== daemonPid)) {
        throw new AppError('MUX_TARGET_CHANGED', 'Terminal host changed before connection', 409);
      }
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async subscribe(
    client: MuxSessionClient,
    options: {
      wantSeed: boolean;
      maxScrollbackRows?: number;
      streamMode?: 'raw' | 'sync_paced';
      paceMs?: number;
      maxHoldMs?: number;
    },
    onWireResult?: (result: MuxSubscribeResult) => void,
  ): Promise<MuxSubscribeResult> {
    type SubscribeMeta = {
      seq?: number;
      cols?: number;
      rows?: number;
      cwd?: string;
      foregroundCommand?: string;
      fgCommand?: string;
      paneTitle?: string;
      title?: string;
      commandRunning?: boolean;
      passwordInput?: boolean;
      progress?: unknown;
    };
    const normalize = ({ meta: res, bytes }: { meta: SubscribeMeta; bytes: Buffer }): MuxSubscribeResult => {
      const progress = normalizeMuxProgress(res.progress);
      return {
        seq: res.seq ?? 0,
        cols: res.cols ?? 80,
        rows: res.rows ?? 24,
        ...(options.wantSeed ? { seed: bytes } : {}),
        ...(res.cwd ? { cwd: res.cwd } : {}),
        ...(res.foregroundCommand || res.fgCommand ? { foregroundCommand: res.foregroundCommand ?? res.fgCommand } : {}),
        ...(res.paneTitle || res.title ? { paneTitle: res.paneTitle ?? res.title } : {}),
        ...(res.commandRunning !== undefined ? { commandRunning: res.commandRunning } : {}),
        ...(typeof res.passwordInput === 'boolean' ? { passwordInput: res.passwordInput } : {}),
        ...(res.progress !== undefined ? { progress: progress ?? null } : {}),
      };
    };

    const raw = await client.requestBytes<SubscribeMeta>('subscribe', {
      wantSeed: options.wantSeed,
      maxScrollbackRows: options.maxScrollbackRows ?? TERMINAL_SCROLLBACK_ROWS,
      ...(options.streamMode !== undefined ? { streamMode: options.streamMode } : {}),
      ...(options.paceMs !== undefined ? { paceMs: options.paceMs } : {}),
      ...(options.maxHoldMs !== undefined ? { maxHoldMs: options.maxHoldMs } : {}),
    }, 10_000, onWireResult ? frame => onWireResult(normalize(frame)) : undefined);

    return normalize(raw);
  }

  async unsubscribe(client: MuxSessionClient): Promise<void> {
    if (client.isClosed) return;
    await client.requestJson('unsubscribe', {}, 2_000).catch(() => undefined);
  }

  async watchSurface(
    client: MuxSessionClient,
    options: MuxSurfaceWatchOptions = {},
  ): Promise<{ outputRevision?: number }> {
    const params: Record<string, unknown> = {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.quietMs !== undefined ? { quietMs: options.quietMs } : {}),
      ...(options.maxIntervalMs !== undefined ? { maxIntervalMs: options.maxIntervalMs } : {}),
      ...(options.deltaOnly !== undefined ? { deltaOnly: options.deltaOnly } : {}),
      ...(options.overscanAbove !== undefined ? { overscanAbove: options.overscanAbove } : {}),
      ...(options.overscanBelow !== undefined ? { overscanBelow: options.overscanBelow } : {}),
    };
    const res = await client.requestJson<{ outputRevision?: number }>('watch_surface', params, 5_000);
    return typeof res?.outputRevision === 'number' ? { outputRevision: res.outputRevision } : {};
  }

  async unwatchSurface(client: MuxSessionClient): Promise<void> {
    if (client.isClosed) return;
    await client.requestJson('unwatch_surface', {}, 2_000).catch(() => undefined);
  }

  writeInput(terminalId: string, bytes: Uint8Array): void {
    const active = this.activeClient(terminalId);
    if (!active) throw new AppError('TERMINAL_DETACHED', 'Terminal is reconnecting; input was not sent', 409);
    active.writeInput(bytes);
  }

  async paste(terminalId: string, text: string): Promise<void> {
    const payload = text.replace(/\x1b\[20[01]~/g, '');
    if (!payload) return;
    await this.request(terminalId, 'paste', { text: payload }, 5_000);
  }

  async sendKeys(terminalId: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    await this.request(terminalId, 'send_keys', { keys: normalizeTerminalKeys(keys) }, 5_000);
  }

  async resize(terminalId: string, cols: number, rows: number): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'resize', { cols, rows }, 5_000);
    } finally {
      this.invalidateSurfaceCache(terminalId);
    }
  }

  async setAppearance(terminalId: string, appearance: TerminalAppearance | undefined): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    try {
      await this.request(terminalId, 'set_appearance', appearance
        ? { fg: appearance.foreground, bg: appearance.background, scheme: terminalAppearanceTone(appearance) }
        : { reset: true }, 5_000);
    } finally {
      this.invalidateSurfaceCache(terminalId);
    }
  }

  /**
   * Applies a full or incremental `riffet-mux` surface payload against this terminal's cached baseline.
   * Updates `lastSurface` only for regular viewport frames without overscan.
   */
  applySurfacePayload(
    terminalId: string,
    epoch: number,
    payload: MuxSurfaceFramePayload,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
    forceFull?: boolean,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined {
    const geometry = validatePayloadGeometry(payload);
    if (!geometry) return undefined;
    const { cols, rows } = geometry;
    const hasOverscan = (payload.overscanAbove ?? 0) > 0
      || (payload.overscanBelow ?? 0) > 0
      || payload.rowsData.some(row => typeof row.viewportY === 'number' && (row.viewportY < 0 || row.viewportY >= rows));
    const prev = !hasOverscan && !forceFull ? this.getLastSurface(terminalId) : undefined;
    const prevMatches = prev !== undefined
      && prev.epoch === epoch
      && prev.cols === cols
      && prev.rows === rows
      && prev.alternateScreen === Boolean(payload.alternateScreen);

    let grid: MuxCellGrid;
    let overscanAboveRows: readonly CellGridRow[] | undefined;

    if (payload.delta === true) {
      if (!prevMatches || hasOverscan) return undefined;
      if (payload.dirty === 'none' && payload.rowsData.length === 0) {
        grid = prev.grid;
      } else {
        const merged = [...prev.grid.storedRows()];
        for (const wireRow of payload.rowsData) {
          const vy = wireRow.viewportY;
          if (typeof vy === 'number' && Number.isInteger(vy) && vy >= 0 && vy < rows) {
            merged[vy] = buildStoredRow(wireRow, cols);
          }
        }
        grid = MuxCellGrid.fromStoredRows(
          cols,
          rows,
          payload.styleAvailable ?? prev.styleAvailable,
          Boolean(payload.truncated),
          merged,
        );
      }
    } else {
      const partitioned = partitionMuxRows(payload);
      overscanAboveRows = partitioned.overscanAboveRows;
      grid = MuxCellGrid.fromStoredRows(
        cols,
        rows,
        payload.styleAvailable ?? true,
        Boolean(payload.truncated),
        partitioned.viewportRows,
      );
    }

    const built = assembleMuxSurfaceFrame(
      terminalId,
      epoch,
      payload,
      geometry,
      grid,
      overscanAboveRows,
      nextFrameId,
      runtime,
    );

    if (!hasOverscan) {
      this.setLastSurface(terminalId, {
        epoch,
        ...(built.frame.outputRevision !== undefined ? { outputRevision: built.frame.outputRevision } : {}),
        cols,
        rows,
        paneId: built.frame.paneId,
        cursorX: built.frame.cursorX,
        cursorY: built.frame.cursorY,
        cursorVisible: built.frame.cursorVisible,
        alternateScreen: built.frame.alternateScreen,
        paneDead: built.frame.paneDead,
        ...(built.frame.lastOutputAt !== undefined ? { lastOutputAt: built.frame.lastOutputAt } : {}),
        styleAvailable: grid.styleAvailable,
        ...(built.frame.passwordInput !== undefined ? { passwordInput: built.frame.passwordInput } : {}),
        ...(built.frame.cursorVisualStyle !== undefined ? { cursorVisualStyle: built.frame.cursorVisualStyle } : {}),
        grid,
      });
    }

    return built;
  }

  private reuseUnchangedSurface(
    terminalId: string,
    epoch: number,
    prev: CachedMuxSurface,
    outputRevision: number | undefined,
    quietMs: number | undefined,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } {
    const rev = typeof outputRevision === 'number' && Number.isFinite(outputRevision)
      ? outputRevision
      : prev.outputRevision;
    const resolvedQuietMs = typeof quietMs === 'number' && Number.isFinite(quietMs)
      ? Math.max(0, quietMs)
      : undefined;
    const frame: TerminalSurfaceFrame = Object.freeze({
      terminalId,
      paneId: prev.paneId,
      epoch,
      ...(runtime ? { streamId: runtime.streamId } : {}),
      frameId: nextFrameId(),
      capturedAt: Date.now(),
      ...(rev !== undefined ? { outputRevision: rev } : {}),
      ...(prev.lastOutputAt !== undefined ? { lastOutputAt: prev.lastOutputAt } : {}),
      ...(resolvedQuietMs !== undefined ? { quietMs: resolvedQuietMs } : {}),
      coverage: 'continuous' as const,
      cols: prev.cols,
      rows: prev.rows,
      cursorX: prev.cursorX,
      cursorY: prev.cursorY,
      cursorVisible: prev.cursorVisible,
      alternateScreen: prev.alternateScreen,
      paneInMode: false,
      paneDead: prev.paneDead,
      ...(prev.grid.truncated ? { truncated: true } : {}),
      dirty: 'none' as const,
      ...(prev.passwordInput !== undefined ? { passwordInput: prev.passwordInput } : {}),
      ...(prev.cursorVisualStyle !== undefined ? { cursorVisualStyle: prev.cursorVisualStyle } : {}),
      grid: prev.grid,
    });
    if (this.lastSurface.get(terminalId) === prev) {
      this.setLastSurface(terminalId, prev);
    }
    return { frame, raw: prev.grid.storedRows().map(row => row.text) };
  }

  async surfaceFrame(
    terminalId: string,
    epoch: number,
    nextFrameId: () => number,
    runtime?: TerminalRuntime,
    options?: MuxSurfaceCaptureOptions,
  ): Promise<{ frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined> {
    const overscanAbove = options?.overscanAbove && options.overscanAbove > 0 ? options.overscanAbove : 0;
    const overscanBelow = options?.overscanBelow && options.overscanBelow > 0 ? options.overscanBelow : 0;
    const hasOverscan = overscanAbove > 0 || overscanBelow > 0;
    const prev = !hasOverscan && !options?.forceFull ? this.getLastSurface(terminalId) : undefined;
    const canIncremental = prev !== undefined && prev.epoch === epoch && prev.outputRevision !== undefined;

    const params: Record<string, unknown> = {
      ...(canIncremental ? { sinceRevision: prev.outputRevision, deltaOnly: true } : {}),
      ...(overscanAbove > 0 ? { overscanAbove } : {}),
      ...(overscanBelow > 0 ? { overscanBelow } : {}),
    };

    type SurfaceFrameResponse =
      | { unchanged: true; outputRevision?: number; quietMs?: number }
      | { frame?: MuxSurfaceFramePayload }
      | MuxSurfaceFramePayload;

    const res = await this.request<SurfaceFrameResponse>(terminalId, 'surface_frame', params, 5_000);
    if (res && typeof res === 'object' && 'unchanged' in res && res.unchanged === true) {
      if (canIncremental) {
        return this.reuseUnchangedSurface(terminalId, epoch, prev, res.outputRevision, res.quietMs, nextFrameId, runtime);
      }
      const fullRes = await this.request<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(terminalId, 'surface_frame', {}, 5_000);
      const fullPayload = fullRes && typeof fullRes === 'object' && 'frame' in fullRes && fullRes.frame
        ? fullRes.frame
        : (fullRes as MuxSurfaceFramePayload);
      return this.applySurfacePayload(terminalId, epoch, fullPayload, nextFrameId, runtime, true);
    }

    const payload = res && typeof res === 'object' && 'frame' in res && res.frame
      ? res.frame
      : (res as MuxSurfaceFramePayload);
    const applied = this.applySurfacePayload(terminalId, epoch, payload, nextFrameId, runtime, options?.forceFull);
    if (!applied && payload?.delta) {
      const fullRes = await this.request<{ frame?: MuxSurfaceFramePayload } | MuxSurfaceFramePayload>(
        terminalId,
        'surface_frame',
        {
          ...(overscanAbove > 0 ? { overscanAbove } : {}),
          ...(overscanBelow > 0 ? { overscanBelow } : {}),
        },
        5_000,
      );
      const fullPayload = fullRes && typeof fullRes === 'object' && 'frame' in fullRes && fullRes.frame
        ? fullRes.frame
        : (fullRes as MuxSurfaceFramePayload);
      return this.applySurfacePayload(terminalId, epoch, fullPayload, nextFrameId, runtime, true);
    }
    return applied;
  }

  async readScrollbackRange(
    terminalId: string,
    options: MuxScrollbackRangeOptions,
    timeoutMs = 5_000,
  ): Promise<MuxScrollbackRangeResult> {
    type ScrollbackRangeMeta = {
      screen?: string;
      startRow?: number;
      returnedRows?: number;
      totalScrollbackRows?: number;
    };
    const params: Record<string, unknown> = {
      startRow: options.startRow,
      rowCount: options.rowCount,
      ...(options.screen !== undefined ? { screen: options.screen } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.unwrap !== undefined ? { unwrap: options.unwrap } : {}),
      ...(options.trim !== undefined ? { trim: options.trim } : {}),
    };
    const { meta, bytes } = await this.requestBytes<ScrollbackRangeMeta>(
      terminalId,
      'read_scrollback_range',
      params,
      timeoutMs,
    );
    return {
      screen: meta.screen ?? options.screen ?? 'primary',
      startRow: meta.startRow ?? options.startRow,
      returnedRows: meta.returnedRows ?? 0,
      totalScrollbackRows: meta.totalScrollbackRows ?? 0,
      bytes,
    };
  }

  async search(
    terminalId: string,
    needle: string,
    maxMatches?: number,
    timeoutMs = 5_000,
  ): Promise<MuxSearchResult> {
    const params: Record<string, unknown> = {
      needle,
      ...(maxMatches !== undefined ? { maxMatches } : {}),
    };
    const res = await this.request<Partial<MuxSearchResult>>(terminalId, 'search', params, timeoutMs);
    return {
      needle: res.needle ?? needle,
      totalMatches: res.totalMatches ?? 0,
      activeScreen: res.activeScreen ?? 'primary',
      truncated: Boolean(res.truncated),
      matches: Array.isArray(res.matches) ? res.matches : [],
    };
  }

  async readText(terminalId: string, mode: MuxReadTextMode, scrollbackRows?: number, timeoutMs = 5_000): Promise<string | undefined> {
    try {
      const res = await this.request<{ text?: string } | string>(
        terminalId,
        'read_text',
        { mode, ...(scrollbackRows !== undefined ? { scrollbackRows } : {}) },
        timeoutMs,
      );
      const text = typeof res === 'string' ? res : res?.text;
      if (typeof text !== 'string') return undefined;
      return mode === 'plain_trimmed' || mode === 'tail' ? trimTrailingBlankLines(text) : text;
    } catch {
      return undefined;
    }
  }

  async gridDiagnostics(terminalId: string): Promise<TerminalGridDiagnostics> {
    const raw = await this.request<
      | { diagnostics?: { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null } }
      | { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null }
    >(terminalId, 'grid_diagnostics', {}, 5_000);
    const res = raw && typeof raw === 'object' && 'diagnostics' in raw && raw.diagnostics
      ? raw.diagnostics
      : (raw as { cols: number; rows: number; cursorRow?: number; cursorY?: number; lastContentRow?: number | null });
    const cursorRow = res.cursorRow ?? (typeof res.cursorY === 'number' ? res.cursorY + 1 : 1);
    let lastContentRow = res.lastContentRow;
    if (lastContentRow === undefined) {
      const screen = await this.readText(terminalId, 'plain_trimmed', 0, 2_000);
      if (screen !== undefined) {
        const lines = screen.split('\n');
        const idx = lines.findLastIndex(line => line.trim());
        lastContentRow = idx >= 0 ? idx + 1 : null;
      } else {
        lastContentRow = null;
      }
    }
    return {
      cols: res.cols,
      rows: res.rows,
      cursorRow,
      lastContentRow: lastContentRow ?? null,
    };
  }

  async scrollbackStats(terminalId: string): Promise<{ cols: number; rows: number; scrollbackRows: number } | undefined> {
    try {
      const raw = await this.request<
        | { diagnostics?: { cols?: number; rows?: number; scrollbackRows?: number } }
        | { cols?: number; rows?: number; scrollbackRows?: number }
      >(terminalId, 'grid_diagnostics', {}, 5_000);
      const res = raw && typeof raw === 'object' && 'diagnostics' in raw && raw.diagnostics ? raw.diagnostics : (raw as { cols?: number; rows?: number; scrollbackRows?: number });
      if (typeof res.cols !== 'number' || typeof res.rows !== 'number') return undefined;
      return { cols: res.cols, rows: res.rows, scrollbackRows: Math.max(0, res.scrollbackRows ?? 0) };
    } catch {
      return undefined;
    }
  }

  async getMeta(terminalId: string, keys?: readonly string[], timeoutMs = 2_000): Promise<Record<string, string>> {
    const res = await this.request<{ meta?: Record<string, unknown>; values?: Record<string, unknown> } | Record<string, unknown>>(
      terminalId,
      'get_meta',
      keys?.length === 1 ? { key: keys[0] } : {},
      timeoutMs,
    );
    if (!res || typeof res !== 'object') return {};
    if (keys?.length === 1 && 'value' in res) {
      const val = (res as { value?: unknown }).value;
      return typeof val === 'string' ? { [keys[0]!]: val } : {};
    }
    const source = ('meta' in res && res.meta && typeof res.meta === 'object'
      ? res.meta
      : 'values' in res && res.values && typeof res.values === 'object'
        ? res.values
        : res) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(source)) {
      if (keys && !keys.includes(k)) continue;
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }

  async setMeta(terminalId: string, values: Record<string, string>, timeoutMs = 2_000): Promise<void> {
    await this.request(terminalId, 'set_meta', { entries: values }, timeoutMs);
  }

  async readOutputTail(terminalId: string, maxBytes = TERMINAL_BUDGET.muxOutputTailBytes, timeoutMs = 5_000): Promise<Buffer> {
    const res = await this.requestBytes(terminalId, 'read_output_tail', { maxBytes }, timeoutMs);
    return res.bytes;
  }

  async commandBlocks(terminalId: string, limit = 64, timeoutMs = 5_000): Promise<TerminalCommandBlock[]> {
    const clamped = Number.isFinite(limit) ? Math.max(1, Math.min(256, Math.trunc(limit))) : 64;
    const res = await this.request<{ blocks?: unknown[] } | unknown[]>(
      terminalId,
      'command_blocks',
      { limit: clamped },
      timeoutMs,
    );
    const rawBlocks = Array.isArray(res) ? res : Array.isArray(res?.blocks) ? res.blocks : [];
    const blocks: TerminalCommandBlock[] = [];
    for (const raw of rawBlocks) {
      const normalized = normalizeMuxCommandBlock(raw);
      if (normalized) blocks.push(normalized);
    }
    return blocks;
  }

  async status(terminalId: string, timeoutMs = 2_000): Promise<MuxStatus | undefined> {
    try {
      const raw = await this.request<MuxStatus & { progress?: unknown }>(terminalId, 'status', {}, timeoutMs);
      if (!raw || typeof raw !== 'object' || (raw.terminalId && raw.terminalId !== terminalId)) return undefined;
      if (raw.paneDead && raw.signal === 9 && !raw.exitConfirmed) return undefined;
      const progress = normalizeMuxProgress(raw.progress);
      return {
        ...raw,
        ...(raw.progress !== undefined ? { progress: progress ?? null } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async hasSession(terminalId: string, timeoutMs = 2_000): Promise<boolean> {
    try {
      await this.request<MuxStatus>(terminalId, 'status', {}, timeoutMs);
      return true;
    } catch (error) {
      if (muxTargetMissing(error)) return false;
      throw error;
    }
  }

  private isDeadStatus(st: MuxStatus): boolean {
    return Boolean(st.paneDead ?? st.dead ?? (st.alive === false));
  }

  async paneExitCode(terminalId: string, timeoutMs = 2_000): Promise<number | null | undefined> {
    const st = await this.status(terminalId, timeoutMs);
    if (!st || !this.isDeadStatus(st)) return undefined;
    if (typeof st.exitCode === 'number') return st.exitCode;
    if (typeof st.signal === 'number' && st.signal > 0) return 128 + st.signal;
    return null;
  }

  async livePanePid(terminalId: string, timeoutMs = 2_000): Promise<number | undefined> {
    const st = await this.status(terminalId, timeoutMs);
    if (!st || this.isDeadStatus(st)) return undefined;
    return typeof st.childPid === 'number' && Number.isSafeInteger(st.childPid) && st.childPid > 0 ? st.childPid : undefined;
  }

  async kill(terminalId: string, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM', graceMs = PANE_HANGUP_GRACE_MS): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    const active = this.activeClient(terminalId);
    const client = active ?? await this.connect(terminalId, {}, 2_000);
    try {
      await stopMuxChild(client, signal, graceMs, Math.max(3_000, graceMs + 2_000));
    } finally {
      if (!active) client.close();
      this.invalidateSurfaceCache(terminalId);
    }
  }

  async ackDestroy(terminalId: string): Promise<void> {
    this.invalidateSurfaceCache(terminalId);
    const client = await MuxSessionClient.connect(this.socketPath(terminalId), {}, 2_000);
    try {
      const status = await client.requestJson<MuxStatus>('status', {}, 2_000);
      if (status.terminalId === terminalId && status.exitConfirmed && status.paneDead) {
        await client.requestJson('ack_destroy', {}, 2_000);
      }
    } finally {
      client.close();
    }
  }

  /** Lists live `mux` terminal activity timestamps in milliseconds. */
  async paneActivity(timeoutMs = 2_000): Promise<Map<string, number>> {
    const activity = new Map<string, number>();
    const muxTerminals = [...this.deps.getTerminalIds().values()].filter(t => t.host === 'mux' && t.state !== 'exited');
    await Promise.all(muxTerminals.map(async terminal => {
      const st = await this.status(terminal.id, timeoutMs);
      if (!st || this.isDeadStatus(st)) return;
      const ts = st.lastOutputAtMs ?? st.lastOutputAt;
      if (ts && Number.isSafeInteger(ts) && ts > 0) {
        activity.set(terminal.id, ts);
      }
    }));
    return activity;
  }

  /**
   * Probes every non-exited `mux` terminal: returns live `{ terminalId, pid, daemonPid?, buildHash?, vtMemoryUsageBytes? }`
   * entries plus `missingIds` for terminals confirmed absent (socket gone) or dead. Transient timeouts leave a terminal unknown.
   */
  async paneProcessSnapshot(timeoutMs = 2_000): Promise<{ panes: MuxPaneProcess[]; missingIds: string[] }> {
    const muxTerminals = [...this.deps.getTerminalIds().values()].filter(t => t.host === 'mux' && t.state !== 'exited');
    const panes: MuxPaneProcess[] = [];
    const missingIds: string[] = [];
    await Promise.all(muxTerminals.map(async terminal => {
      try {
        const st = await this.request<MuxStatus>(terminal.id, 'status', {}, timeoutMs);
        if (st.terminalId !== terminal.id || (st.paneDead && st.signal === 9 && !st.exitConfirmed)) return;
        if (this.isDeadStatus(st)) {
          missingIds.push(terminal.id);
          return;
        }
        if (st.childPid && st.childPid > 0) {
          const daemonStart = typeof st.daemonStart === 'string' && st.daemonStart.trim()
            ? st.daemonStart.trim()
            : undefined;
          const childStart = typeof st.childStart === 'string' && st.childStart.trim()
            ? st.childStart.trim()
            : undefined;
          const buildHash = typeof st.buildHash === 'string' && st.buildHash.trim()
            ? st.buildHash.trim().toLowerCase()
            : undefined;
          const vtMemoryUsageBytes = typeof st.memoryUsageBytes === 'number' && Number.isFinite(st.memoryUsageBytes) && st.memoryUsageBytes >= 0
            ? st.memoryUsageBytes
            : undefined;
          const processRssBytes = typeof st.processRssBytes === 'number' && Number.isFinite(st.processRssBytes) && st.processRssBytes >= 0
            ? st.processRssBytes
            : undefined;
          const cgroupEvents = typeof st.cgroupEvents === 'string' && st.cgroupEvents.trim()
            ? st.cgroupEvents.trim()
            : undefined;
          const cgroupMemoryBytes = typeof st.cgroupMemoryBytes === 'number' && Number.isFinite(st.cgroupMemoryBytes) && st.cgroupMemoryBytes >= 0
            ? st.cgroupMemoryBytes
            : undefined;
          const cgroupOomKills = typeof st.cgroupOomKills === 'number' && Number.isFinite(st.cgroupOomKills) && st.cgroupOomKills >= 0
            ? st.cgroupOomKills
            : undefined;
          panes.push({
            terminalId: terminal.id,
            pid: st.childPid,
            ...(st.daemonPid ? { daemonPid: st.daemonPid } : {}),
            ...(daemonStart ? { daemonStart } : {}),
            ...(childStart ? { childStart } : {}),
            ...(buildHash ? { buildHash } : {}),
            ...(vtMemoryUsageBytes !== undefined ? { vtMemoryUsageBytes } : {}),
            ...(processRssBytes !== undefined ? { processRssBytes } : {}),
            ...(cgroupEvents ? { cgroupEvents } : {}),
            ...(cgroupMemoryBytes !== undefined ? { cgroupMemoryBytes } : {}),
            ...(cgroupOomKills !== undefined ? { cgroupOomKills } : {}),
          });
        }
      } catch (error) {
        if (muxTargetMissing(error)) {
          missingIds.push(terminal.id);
        }
      }
    }));
    return { panes, missingIds };
  }

  /** Lists `{ terminalId, pid }` for every live `mux` terminal hosted by this service. */
  async paneProcesses(timeoutMs = 2_000): Promise<MuxPaneProcess[]> {
    return (await this.paneProcessSnapshot(timeoutMs)).panes;
  }

  /** Reaps stray `cw-*.sock` daemons in `socketDirectory` whose store record is missing or exited. */
  async reapStraySessions(minAgeMs: number, now = Date.now(), timeoutMs = 2_000): Promise<string[]> {
    const entries = this.listSocketFiles();
    if (!entries.length) return [];
    const byName = new Map<string, TerminalInfo>();
    for (const terminal of this.deps.getTerminalIds().values()) {
      byName.set(terminalName(terminal.id), terminal);
    }

    const reaped: string[] = [];
    for (const file of entries) {
      const name = file.slice(0, -'.sock'.length);
      const record = byName.get(name);
      if (record && record.state !== 'exited') continue;
      const sockPath = join(this.deps.socketDirectory, file);
      const sockMtimeMs = (): number | undefined => {
        try {
          const mtime = statSync(sockPath).mtimeMs;
          return Number.isFinite(mtime) && mtime > 0 ? mtime : undefined;
        } catch {
          return undefined;
        }
      };
      const client = await MuxSessionClient.connect(sockPath, {}, timeoutMs).catch(() => undefined);
      if (!client) continue;
      try {
        const st = await client.requestJson<MuxStatus>('status', {}, timeoutMs);
        if (!st.terminalId || terminalName(st.terminalId) !== name) continue;
        const createdAt = typeof st.createdAt === 'number' && Number.isFinite(st.createdAt) && st.createdAt > 0
          ? st.createdAt
          : sockMtimeMs();
        if (createdAt === undefined || now - createdAt < minAgeMs) continue;
        const current = this.deps.getTerminalIds().get(st.terminalId);
        if (current && current.state !== 'exited') continue;
        await stopMuxChild(client, 'SIGTERM', PANE_HANGUP_GRACE_MS, timeoutMs);
        reaped.push(name);
      } catch {
        // Leave the original host reachable for the next sweep.
      } finally {
        client.close();
      }
    }
    return reaped;
  }

  /** Terminates every `riffet-mux` daemon inside this service's socket directory (used for ephemeral instances). */
  async killAllInSocketDir(): Promise<void> {
    this.lastSurface.clear();
    const entries = this.listSocketFiles();
    await Promise.allSettled(entries.map(async file => {
      const sockPath = join(this.deps.socketDirectory, file);
      const client = await MuxSessionClient.connect(sockPath, {}, 2_000);
      try {
        const st = await client.requestJson<MuxStatus>('status', {}, 2_000);
        if (st.terminalId && this.socketPath(st.terminalId) === sockPath) {
          await stopMuxChild(client, 'SIGKILL', 0, 2_000);
        }
      } finally {
        client.close();
      }
    }));
  }

  private listSocketFiles(): string[] {
    try {
      return readdirSync(this.deps.socketDirectory).filter(name => name.startsWith('cw-') && name.endsWith('.sock'));
    } catch {
      return [];
    }
  }
}
