import { randomUUID } from 'node:crypto';
import { DEVICE_CAPABILITIES, DEVICE_PLATFORMS, VIRTUAL_SCREEN_BUDGET, type DeviceCall, type DeviceCallReceipt, type DeviceCapability, type DeviceFile, type DeviceInfo, type DeviceLease, type DeviceMobilePluginInfo, type DevicePlatform, type DevicePushRegistration, type DevicePushRoute, type DeviceReport, type Session, type RiffetWakeup } from '../../../../packages/contracts/src/index.js';
import { DeviceCallOutcomeSchema, DeviceMobilePluginListSchema, DevicePushRegistrationSchema } from '../../../../packages/contracts/src/schema/devices.js';
import type { Auth, PublicDevice } from '../auth.js';
import { AppError, parseInput } from '../errors.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from '../workspace/index.js';
import { recentObservation, type RecentObservation } from './screen-frames.js';
import { activeDecision, attachChange, observedWait, startWatch, watching, type DecisionScope, type DecisionWatch } from './decision-watch.js';
import { DeviceAuditLog } from './audit.js';
import { DEVICE_SAS_LABEL } from '../access/tls.js';
import { verificationCode } from '../links/identity.js';

/** Legacy settings key read once on boot to migrate existing calls into `device_calls`. */
const CALLS = 'riffet-mcp:device-calls';
/** Settled calls are kept this long, so a late or repeated answer still gets its receipt. */
const SETTLED_RETENTION_MS = 24 * 60 * 60_000;
const MAX_SETTLED = 500;
const MAX_FILES_PER_CALL = 10;
const PING_MS = 15_000;

/** A call as the server keeps it. `deviceId` and the bookkeeping never reach the device. */
export interface StoredDeviceCall extends DeviceCall {
  deviceId: string;
  status: 'pending' | 'answered' | 'expired' | 'cancelled';
  /** First time the call was written to one of the device's streams. */
  deliveredAt?: string;
  /** Local measurements only. The time between calls includes model and transport time. */
  frameGapMs?: number;
  suggestedChangeRoi?: number[];
  /** Memory only, attached to a background call or its next foreground result. */
  changeImage?: Buffer;
  /** Attachments uploaded for this call; only these may appear in its result. */
  fileIds?: string[];
  receipt?: DeviceCallReceipt;
  settledAt?: string;
  /** Why the server ended a call nobody answered. */
  error?: { code: string; message: string };
}

interface CallInput {
  sessionId: string;
  deviceId: string;
  capability: DeviceCapability;
  args: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  decision?: DecisionScope;
}

type Writer = (event: string, data: unknown) => void;
interface ControlStream {
  write: Writer;
  replies: number;
  observation?: RecentObservation;
  pendingFrame?: string;
  watch?: DecisionWatch;
  snapshot?: { sessionId: string; id: string };
  drop(): void;
}

export interface DeviceChannelDeps {
  store: Store;
  auth: Auth;
  workspace: WorkspaceService;
  /** Every conversation's pending wake-ups; read lazily, the scheduler is built later. */
  pendingWakeups: () => RiffetWakeup[];
  /** This server's TLS certificate fingerprint (docs/TRANSPORT-SECURITY.md §2). */
  tlsFingerprint?: string;
}

function deviceCall({ callId, sessionId, capability, args, deadline, createdAt }: StoredDeviceCall): DeviceCall {
  // Older phones always replace the baseline for the wire session on capture.
  // Only the host can mark a preview. Keep authorization and storage on the real session.
  if (screenPreview(args)) {
    sessionId = `preview:${sessionId}`;
    args = { pluginId: args.pluginId, op: args.op, args: args.args };
  }
  return { callId, sessionId, capability, args, deadline, createdAt };
}

/** The devices a conversation's snapshot names (`device:<id>`), in its order. */
export function deviceGroupIds(session: Pick<Session, 'toolGroups'>): string[] {
  return (session.toolGroups ?? []).filter(group => group.startsWith('device:')).map(group => group.slice('device:'.length));
}

const VIRTUAL_SCREEN = 'riffet.mobile.virtual-screen';
const REALTIME_CANVAS_PLUGIN_ID = 'riffet.mobile.realtime-canvas';
const REALTIME_CANVAS_EPHEMERAL_OPS = new Set(['summary', 'intent', 'status']);

function screenPreview(args: Record<string, unknown>): boolean {
  return args.pluginId === SCREEN_AGENT && args.op === 'capture_frame' && args.preview === true;
}

/** High-frequency live-stream plugin calls never persist to SQLite or replay after a restart. */
export function isEphemeralCall(capability: DeviceCapability, args: Record<string, unknown>): boolean {
  if (capability !== 'plugin.call') return false;
  if (args.pluginId === VIRTUAL_SCREEN || watching(args) || screenPreview(args)) return true;
  return args.pluginId === REALTIME_CANVAS_PLUGIN_ID
    && typeof args.op === 'string'
    && REALTIME_CANVAS_EPHEMERAL_OPS.has(args.op);
}

const SCREEN_AGENT = 'riffet.mobile.screen-agent';
const FRAME_OPS = new Set(['capture_frame', 'wait_visual', 'watch_frame', 'act_if_unchanged', 'act_and_observe', 'entry_if_unchanged', 'round_if_unchanged', 'exit_if_unchanged', 'act_gestures']);
type BoundAction = 'open_url' | 'riffet.appearance' | 'screen.act' | 'app.launch' | 'app.open' | 'screen.act.conditional' |
  { pluginId: string; op: string };

function boundAction({ capability, args }: DeviceCall): BoundAction | undefined {
  if (capability === 'open_url' || capability === 'riffet.appearance' || capability === 'screen.act' || capability === 'screen.act.conditional') return capability;
  if (capability === 'app.open' || (capability === 'app.launch' && args.list !== true)) return capability;
  if (capability === 'plugin.call') {
    const { pluginId, op } = args;
    if (typeof op !== 'string') return undefined;
    if (pluginId === VIRTUAL_SCREEN || (pluginId === SCREEN_AGENT && FRAME_OPS.has(op))) return { pluginId, op };
    if (pluginId === REALTIME_CANVAS_PLUGIN_ID && (op === 'start' || op === 'intent' || op === 'summary' || op === 'stop')) return { pluginId, op };
  }
  return undefined;
}

/**
 * The device channel (docs/DEVICES.md §3): who is connected, the persisted call queue and the
 * leases derived from pending wake-ups. A call is written to the settings table before it is sent,
 * so it outlives a restart until its deadline. Appearance changes, screen writes and frame checks
 * stay with their original connection. The device's answer is accepted once per `callId`.
 */
export class DeviceChannel {
  private readonly streams = new Map<string, Set<ControlStream>>();
  /** Open list streams per device: the app is running and connected, whether or not it takes calls. */
  private readonly presence = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Map<string, Set<(call: StoredDeviceCall) => void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly boundWriters = new Map<string, { deviceId: string; stream: ControlStream; replies: number; action: BoundAction }>();
  /** In-memory table for high-frequency virtual-screen frames/touches (zero SQLite I/O). */
  private readonly ephemeral = new Map<string, StoredDeviceCall>();
  private readonly offRevoked: () => void;
  /** What conversations did on device screens; written by the MCP service, read by the session route. */
  readonly audit: DeviceAuditLog;
  /** How a device is reached in the background (docs/DEVICES.md §3「后台推送」); the push service sets it once it exists. */
  pushRoute: (deviceId: string, platform?: DevicePlatform) => DevicePushRoute | undefined = () => undefined;

  constructor(private readonly deps: DeviceChannelDeps) {
    this.audit = new DeviceAuditLog(deps.store);
    const store = this.deps.store;
    store.transaction(() => {
      store.db.exec(
        'CREATE TABLE IF NOT EXISTS device_calls (id TEXT PRIMARY KEY, settled TEXT, data TEXT NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS device_calls_settled_idx ON device_calls(settled DESC);',
      );
      const legacy = store.getSetting<Record<string, StoredDeviceCall> | undefined>(CALLS, undefined);
      if (legacy) {
        const exists = store.db.prepare('SELECT 1 FROM device_calls WHERE id=?');
        for (const [key, call] of Object.entries(legacy)) {
          if (!key || call.callId !== key) throw Error('Invalid legacy device call record');
          if (exists.get(key)) throw Error(`Conflicting device call during migration: ${key}`);
          if (!isEphemeralCall(call.capability, call.args)) this.put(call);
        }
        store.deleteSetting(CALLS);
      }
      this.prune();
    });
    for (const call of this.readPending()) {
      const action = boundAction(call);
      if (action) this.boundCallInterrupted(call.callId, action);
      else this.arm(call);
    }
    // Its streams are already closed; nobody can answer its calls any more.
    this.offRevoked = deps.auth.onDeviceRevoked(id => {
      this.cancelPending(id, 'unpaired');
      this.changed();
    });
  }

  private cancelPending(deviceId: string, reason: 'unpaired' | 'control-off'): void {
    for (const stream of this.streams.get(deviceId) ?? []) stream.watch?.stop();
    const error = reason === 'unpaired'
      ? { code: 'DEVICE_UNREACHABLE', message: 'The device was unpaired' }
      : { code: 'DEVICE_NOT_ALLOWED', message: 'Device control was turned off. Check any effects before retrying.' };
    for (const call of [...this.ephemeral.values(), ...this.readPending()]) {
      if (call.deviceId !== deviceId || call.status !== 'pending') continue;
      if (reason === 'control-off' && call.capability === 'riffet.appearance') continue;
      this.settle(call.callId, { status: 'cancelled', error });
    }
  }

  /**
   * Told when the device list may read differently: a device came online or went offline, reported,
   * or was unpaired. Clients re-read `GET /api/devices`; the event carries nothing.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** A device's push route reads differently: a push failed or succeeded again, or the key changed. */
  pushRouteChanged(): void { this.changed(); }

  private changed(): void {
    for (const listener of [...this.listeners]) { try { listener(); } catch { /* a closed stream drops itself */ } }
  }

  close(): void {
    this.offRevoked();
    for (const writers of this.streams.values()) for (const stream of writers) stream.watch?.stop();
    for (const [callId, target] of this.boundWriters) this.boundCallInterrupted(callId, target.action);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  // ---- Devices -----------------------------------------------------------------------------

  /** A reconnect or another session's frame invalidates the previous observation. */
  currentFrame(deviceId: string, sessionId: string): Readonly<RecentObservation> | undefined {
    const stream = [...this.streams.get(deviceId) ?? []].at(-1);
    const previous = stream?.pendingFrame ? undefined : stream?.observation;
    return previous?.sessionId === sessionId ? previous : undefined;
  }

  currentSnapshot(deviceId: string, sessionId: string): string | undefined {
    const stream = [...this.streams.get(deviceId) ?? []].at(-1);
    return !stream?.pendingFrame && stream?.snapshot?.sessionId === sessionId ? stream.snapshot.id : undefined;
  }

  /** The device stream is open, so calls reach the device now. */
  online(deviceId: string): boolean { return Boolean(this.streams.get(deviceId)?.size); }

  /**
   * A list stream authenticated as [deviceId] opened: the device reads as online until the last one
   * closes, even with control off. Returns the release.
   */
  attend(deviceId: string): () => void {
    const count = this.presence.get(deviceId) ?? 0;
    this.presence.set(deviceId, count + 1);
    const visible = !count && !this.online(deviceId);
    if (visible) this.changed();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.presence.get(deviceId) ?? 1) - 1;
      if (left > 0) { this.presence.set(deviceId, left); return; }
      this.presence.delete(deviceId);
      if (!this.online(deviceId)) this.changed();
    };
  }

  info(device: PublicDevice): DeviceInfo {
    const push = this.pushRoute(device.id, device.platform);
    return {
      id: device.id, name: device.name, ...(device.platform ? { platform: device.platform } : {}), ...(device.appVersion ? { appVersion: device.appVersion } : {}),
      createdAt: device.createdAt, ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
      online: this.online(device.id) || this.presence.has(device.id), capabilities: device.capabilities ?? [], allowControl: device.allowControl === true,
      ...(push ? { push } : {}),
      ...(device.mobilePlugins ? { mobilePlugins: device.mobilePlugins } : {}),
      ...(device.certFingerprint && this.deps.tlsFingerprint ? { verificationCode: verificationCode(DEVICE_SAS_LABEL, this.deps.tlsFingerprint, device.certFingerprint) } : {}),
    };
  }

  list(): DeviceInfo[] { return this.deps.auth.listDevices().map(device => this.info(device)); }

  /**
   * `PUT /api/devices/me`. Capability ids this server does not know are dropped, not refused. `features` is the
   * request's client features header, kept so pushes cover only what this device's lists show.
   */
  report(deviceId: string, raw: unknown, features?: string[]): DeviceInfo {
    const body = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (!(DEVICE_PLATFORMS as readonly unknown[]).includes(body.platform)) throw new AppError('INVALID_DEVICE_REPORT', 'platform must be android, ios, mac or windows');
    if (typeof body.appVersion !== 'string' || body.appVersion.length > 64 || /[\0\r\n]/.test(body.appVersion)) throw new AppError('INVALID_DEVICE_REPORT', 'appVersion must be a string of at most 64 characters');
    if (!Array.isArray(body.capabilities) || body.capabilities.length > 64) throw new AppError('INVALID_DEVICE_REPORT', 'capabilities must be a list');
    if (typeof body.allowControl !== 'boolean') throw new AppError('INVALID_DEVICE_REPORT', 'allowControl must be a boolean');
    const capabilities = [...new Set(body.capabilities.filter((item): item is DeviceCapability => (DEVICE_CAPABILITIES as readonly unknown[]).includes(item)))];
    const report: DeviceReport = { platform: body.platform as DeviceReport['platform'], appVersion: body.appVersion, capabilities, allowControl: body.allowControl };
    if (body.installationId !== undefined) {
      if (typeof body.installationId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(body.installationId)) throw new AppError('INVALID_DEVICE_REPORT', 'installationId must be at most 100 letters, digits or hyphens');
      report.installationId = body.installationId;
    }
    if (body.push !== undefined) report.push = body.push === null ? null : pushRegistration(body.push);
    if (body.mobilePlugins !== undefined) report.mobilePlugins = mobilePlugins(body.mobilePlugins);
    const info = this.info(this.deps.auth.reportDevice(deviceId, report, features));
    for (const stream of this.streams.get(deviceId) ?? []) {
      if (!report.allowControl || !capabilities.includes('screen.observe')) stream.snapshot = undefined;
      if (!report.allowControl || !capabilities.includes('plugin.call')) stream.observation = undefined;
      if (!stream.observation || !info.mobilePlugins?.some(p => p.id === SCREEN_AGENT && p.enabled &&
          p.active !== false && p.ops.includes('watch_frame'))) stream.watch?.stop();
    }
    if (!report.allowControl) this.cancelPending(deviceId, 'control-off');
    for (const [callId, target] of this.boundWriters) {
      if (target.deviceId !== deviceId) continue;
      const { action } = target;
      if (action === 'riffet.appearance') {
        if (!capabilities.includes(action)) this.boundCallInterrupted(callId, action);
        continue;
      }
      const missing = typeof action === 'object'
        ? !capabilities.includes('plugin.call') || report.mobilePlugins?.some(plugin =>
          plugin.id === action.pluginId && plugin.enabled && plugin.active !== false && plugin.ops.includes(action.op)) === false
        : !capabilities.includes(action) || (action === 'screen.act.conditional' && !capabilities.includes('screen.act')) ||
          ((action === 'app.launch' || action === 'app.open') && !capabilities.includes('screen.observe') && this.get(callId)?.args.observe === true);
      if (missing) {
        this.settle(callId, { status: 'cancelled', error: { code: 'DEVICE_CAPABILITY_MISSING', message: 'The device stopped offering this screen operation' } });
      }
    }
    this.changed();
    return info;
  }

  /**
   * A device's stream opened: it is online from now on, and first receives every call still waiting
   * for it and every future lease. Returns the disconnect.
   */
  connect(deviceId: string, writer: Writer, close?: () => void): () => void {
    let writers = this.streams.get(deviceId);
    const first = !writers;
    if (!writers) { writers = new Set(); this.streams.set(deviceId, writers); }
    const stream: ControlStream = {
      write: writer, replies: 0,
      drop: () => { disconnect(); close?.(); },
    };
    // A redial must not revive old references when the newest stream closes first.
    for (const old of writers) {
      old.watch?.stop();
      old.snapshot = old.observation = old.pendingFrame = undefined;
    }
    writers.add(stream);
    if (first) this.changed();
    const now = Date.now();
    for (const call of this.readPending().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (call.deviceId !== deviceId || call.status !== 'pending' || Date.parse(call.deadline) <= now) continue;
      if (!boundAction(call)) this.deliver(call, [stream]);
    }
    for (const lease of this.leases(deviceId)) writer('lease', lease);
    const ping = setInterval(() => writer('ping', {}), PING_MS);
    ping.unref();
    const disconnect = () => {
      clearInterval(ping);
      stream.watch?.stop();
      const current = this.streams.get(deviceId);
      if (!current?.delete(stream)) return;
      if (!current.size) { this.streams.delete(deviceId); this.changed(); }
      for (const [callId, target] of this.boundWriters) if (target.stream === stream) this.boundCallInterrupted(callId, target.action);
    };
    return disconnect;
  }

  private send(deviceId: string, event: string, data: unknown): void {
    for (const stream of this.streams.get(deviceId) ?? []) { try { stream.write(event, data); } catch { /* a broken stream closes on its own */ } }
  }

  // ---- Leases ------------------------------------------------------------------------------

  /** Future wake-ups of conversations whose snapshot names this device. */
  leases(deviceId: string): DeviceLease[] {
    const now = Date.now();
    return this.deps.pendingWakeups().filter(wakeup => Date.parse(wakeup.dueAt) > now).flatMap(wakeup => {
      const session = this.session(wakeup.sessionId);
      return session && !session.archivedAt && deviceGroupIds(session).includes(deviceId) ? [leaseOf(wakeup)] : [];
    }).sort((a, b) => a.at.localeCompare(b.at));
  }

  /** A wake-up was scheduled, or stopped being pending: tell the conversation's devices. */
  wakeupChanged(wakeup: RiffetWakeup): void {
    const session = this.session(wakeup.sessionId);
    if (!session) return;
    const live = wakeup.status === 'pending' && Date.parse(wakeup.dueAt) > Date.now();
    for (const deviceId of deviceGroupIds(session)) this.send(deviceId, live ? 'lease' : 'lease-cancel', live ? leaseOf(wakeup) : { id: wakeup.id });
  }

  private session(id: string): Session | undefined { try { return this.deps.store.getSession(id); } catch { return undefined; } }

  // ---- Calls -------------------------------------------------------------------------------

  private readPending(): StoredDeviceCall[] {
    const rows = this.deps.store.db.prepare('SELECT data FROM device_calls WHERE settled IS NULL').all();
    return rows.map(row => JSON.parse(String(row.data)) as StoredDeviceCall);
  }

  private findCall(callId: string): StoredDeviceCall | undefined {
    const cutoff = new Date(Date.now() - SETTLED_RETENTION_MS).toISOString();
    const row = this.deps.store.db
      .prepare('SELECT data FROM device_calls WHERE id=? AND (settled IS NULL OR settled >= ?)')
      .get(callId, cutoff);
    return row ? (JSON.parse(String(row.data)) as StoredDeviceCall) : undefined;
  }

  private put(call: StoredDeviceCall): void {
    const settled = call.status === 'pending' ? null : (call.settledAt ?? call.createdAt);
    this.deps.store.db
      .prepare('INSERT INTO device_calls(id, settled, data) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET settled=excluded.settled, data=excluded.data')
      .run(call.callId, settled, JSON.stringify(call));
  }

  private prune(): void {
    const db = this.deps.store.db;
    db.prepare('DELETE FROM device_calls WHERE settled IS NOT NULL AND settled < ?')
      .run(new Date(Date.now() - SETTLED_RETENTION_MS).toISOString());
    db.prepare('DELETE FROM device_calls WHERE id IN (SELECT id FROM device_calls WHERE settled IS NOT NULL ORDER BY settled DESC, rowid ASC LIMIT -1 OFFSET ?)')
      .run(MAX_SETTLED);
  }

  private write(call: StoredDeviceCall, prune = false): void {
    if (prune) this.deps.store.transaction(() => { this.put(call); this.prune(); });
    else this.put(call);
  }

  get(callId: string): StoredDeviceCall | undefined { return this.ephemeral.get(callId) ?? this.findCall(callId); }

  /**
   * Queues a call for a device and resolves once it is settled: answered, past its deadline, or
   * cancelled through `signal` (the agent's request went away). Never rejects for the device's sake.
   */
  async call(input: CallInput): Promise<StoredDeviceCall> {
    const { args, sessionId, deviceId, decision } = input;
    if (args.pluginId !== SCREEN_AGENT || !decision) return this.dispatch(input);
    const stream = [...this.streams.get(deviceId) ?? []].at(-1);
    const previous = stream?.observation;
    const watch = previous?.sessionId === sessionId ? stream?.watch : undefined;
    const active = activeDecision(this.deps.store, sessionId, decision);
    const change = watch?.changed;
    const action = args.op !== 'capture_frame' && args.op !== 'wait_visual';
    // A refused action must never be forwarded with a new frame id.
    if (watch?.failure) {
      const now = new Date().toISOString();
      return { sessionId, deviceId, capability: input.capability, args, status: 'cancelled', callId: randomUUID(),
        createdAt: now, deadline: now, settledAt: now, error: { code: watch.failure.code, message: 'Screen access ended. Stop.' } };
    }
    const refresh = change && args.op !== 'capture_frame';
    const gap = change && previous ? Math.round(performance.now() - previous.at) : undefined;
    const call = await this.dispatch(refresh ? { ...input, args: { pluginId: SCREEN_AGENT, op: 'capture_frame', args: {} } } : input);
    const outcome = call.receipt?.outcome;
    if (!outcome?.ok) return call;
    const frame = stream?.observation;
    const result = outcome.result;
    const current = frame && frame.sessionId === sessionId && frame.frameId === result.frameId && !stream.pendingFrame &&
      [...this.streams.get(deviceId) ?? []].at(-1) === stream && !input.signal?.aborted && active?.();
    if (current && active && result.supportsDecisionWatch === true && this.deps.auth.device(deviceId)?.mobilePlugins?.some(p =>
        p.id === SCREEN_AGENT && p.enabled && p.active !== false && p.ops.includes('watch_frame'))) {
      stream.watch = startWatch(this.deps.store, frame, decision, active,
        (args, timeoutMs, signal) => this.dispatch({ sessionId, deviceId, capability: 'plugin.call',
          args: { pluginId: SCREEN_AGENT, op: 'watch_frame', args }, timeoutMs, signal }),
        () => { stream.watch = undefined; });
    }
    if (!change) return call;
    const { image, ...observedChange } = change;
    const same = current && frame.viewport === previous?.viewport;
    const waited = same && observedWait(args, change.region ? decision.regions?.[change.region] : undefined);
    return { ...call, args: action || waited ? args : call.args, changeImage: same ? image : undefined,
      frameGapMs: gap,
      receipt: { ...call.receipt!, outcome: { ok: true, result: {
        ...result, observedChange, ...waited, ...(action && { executed: 0, actionError: 'FRAME_CHANGED' }),
      } } } };
  }

  private dispatch(input: CallInput): Promise<StoredDeviceCall> {
    const created = new Date();
    const call: StoredDeviceCall = {
      callId: randomUUID(), sessionId: input.sessionId, capability: input.capability, args: input.args,
      deadline: new Date(created.getTime() + input.timeoutMs).toISOString(), createdAt: created.toISOString(), deviceId: input.deviceId, status: 'pending',
    };
    const ephemeral = isEphemeralCall(call.capability, call.args);
    const bound = boundAction(call);
    const stream = bound ? [...this.streams.get(call.deviceId) ?? []].at(-1) : undefined;
    const previous = stream?.observation;
    if (previous && previous.sessionId === call.sessionId && call.args.pluginId === SCREEN_AGENT &&
        (call.args.args as Record<string, unknown> | undefined)?.frameId === previous.frameId) {
      call.frameGapMs = Math.round(performance.now() - previous.at);
    }
    if (input.signal?.aborted || ((bound || ephemeral) && !this.online(call.deviceId))) return Promise.resolve({
      ...call, status: 'cancelled', settledAt: call.createdAt,
      error: input.signal?.aborted ? { code: 'DEVICE_CALL_CANCELLED', message: 'The call was cancelled' }
        : { code: 'DEVICE_UNREACHABLE', message: 'The Riffet device is offline' },
    });
    const settled = new Promise<StoredDeviceCall>(resolve => {
      const listeners = new Set<(call: StoredDeviceCall) => void>([resolve]);
      this.waiters.set(call.callId, listeners);
    });
    if (ephemeral) this.ephemeral.set(call.callId, call);
    else this.write(call);
    this.arm(call);
    if (bound && stream) {
      this.boundWriters.set(call.callId, { deviceId: call.deviceId, stream, replies: stream.replies, action: bound });
    }
    if (input.signal) {
      const abort = () => this.settle(call.callId, { status: 'cancelled', error: { code: 'DEVICE_CALL_CANCELLED', message: 'The call was cancelled' } });
      input.signal.addEventListener('abort', abort, { once: true });
      void settled.then(() => input.signal!.removeEventListener('abort', abort));
    }
    this.deliver(call, stream ? [stream] : undefined);
    return settled;
  }

  private arm(call: StoredDeviceCall): void {
    clearTimeout(this.timers.get(call.callId));
    const timer = setTimeout(() => {
      this.timers.delete(call.callId);
      const current = this.ephemeral.get(call.callId) ?? this.findCall(call.callId);
      if (!current || current.status !== 'pending') return;
      const timeoutMs = Date.parse(current.deadline) - Date.parse(current.createdAt);
      const seconds = Math.round(timeoutMs / 1000);
      const target = this.boundWriters.get(call.callId);
      this.settle(call.callId, current.deliveredAt
        ? { status: 'expired', error: { code: 'DEVICE_TIMEOUT', message: `No device response within ${seconds} s` } }
        : { status: 'expired', error: { code: 'DEVICE_UNREACHABLE', message: `The device did not connect within ${seconds} s` } });
      // Limit recovery to unanswered probes on the exact stream that carried the call.
      // A redial would also replay ordinary pending calls, so leave those to their own deadlines.
      if (target && timeoutMs >= VIRTUAL_SCREEN_BUDGET.statusTimeoutMs &&
          typeof target.action === 'object' &&
          ((target.action.pluginId === VIRTUAL_SCREEN && (target.action.op === 'status' || target.action.op === 'capture')) ||
            (target.action.pluginId === SCREEN_AGENT && target.action.op === 'capture_frame')) &&
          target.stream.replies === target.replies &&
          !this.readPending().some(c => c.deviceId === target.deviceId && c.deliveredAt && !boundAction(c))) {
        target.stream.drop();
      }
    }, Math.max(0, Date.parse(call.deadline) - Date.now()));
    timer.unref();
    this.timers.set(call.callId, timer);
  }

  private boundCallInterrupted(callId: string, action: BoundAction): void {
    this.settle(callId, { status: 'cancelled', error: {
      code: 'DEVICE_RESULT_UNKNOWN', message: action === 'riffet.appearance'
        ? 'The Riffet device disconnected or became unavailable before confirming the appearance change'
        : 'The Riffet device disconnected before confirming the screen operation. Observe the screen before taking another action.',
    } });
  }

  private deliver(call: StoredDeviceCall, writers = [...this.streams.get(call.deviceId) ?? []]): void {
    if (!writers.length) return;
    const screen = call.capability === 'screen.observe' || call.capability === 'screen.act' || call.capability === 'screen.act.conditional' ||
      call.capability === 'open_url' || call.capability === 'app.open' || (call.capability === 'app.launch' && !call.args.list) ||
      (call.args.pluginId === SCREEN_AGENT && call.args.op !== 'watch_frame' && call.args.op !== 'status' && !screenPreview(call.args));
    for (const stream of writers) {
      if (screen || (call.args.pluginId === SCREEN_AGENT && call.args.op === 'watch_frame' && !watching(call.args))) stream.watch?.stop();
      if (screen) stream.pendingFrame = call.callId;
      try { stream.write('call', deviceCall(call)); } catch { /* a broken stream closes on its own */ }
    }
    if (call.deliveredAt) return;
    const mem = this.ephemeral.get(call.callId);
    if (mem) {
      if (mem.status === 'pending' && !mem.deliveredAt) this.ephemeral.set(call.callId, { ...mem, deliveredAt: new Date().toISOString() });
      return;
    }
    const current = this.findCall(call.callId);
    if (!current || current.status !== 'pending' || current.deliveredAt) return;
    this.write({ ...current, deliveredAt: new Date().toISOString() });
  }

  /** Ends a pending call once; read and write are synchronous, so two endings cannot both apply. */
  private settle(callId: string, patch: Pick<StoredDeviceCall, 'status'> & Partial<StoredDeviceCall>): StoredDeviceCall | undefined {
    const mem = this.ephemeral.get(callId);
    let next: StoredDeviceCall;
    if (mem) {
      if (mem.status !== 'pending') return mem;
      next = { ...mem, ...patch, settledAt: new Date().toISOString() };
      this.ephemeral.delete(callId);
    } else {
      const current = this.findCall(callId);
      if (!current || current.status !== 'pending') return current;
      next = { ...current, ...patch, settledAt: new Date().toISOString() };
      this.write(next, true);
    }
    const target = this.boundWriters.get(callId);
    this.boundWriters.delete(callId);
    // A superseded wait still receives its own receipt, but cannot replace or erase a newer picture.
    for (const stream of this.streams.get(next.deviceId) ?? []) {
      if (stream.pendingFrame !== callId) continue;
      stream.pendingFrame = undefined;
      const outcome = next.receipt?.outcome;
      const result = outcome?.ok ? outcome.result : undefined;
      const id = result?.snapshotId ?? (result?.observation as { snapshotId?: unknown } | undefined)?.snapshotId;
      stream.snapshot = next.capability !== 'plugin.call' && typeof id === 'string' ? { sessionId: next.sessionId, id } : undefined;
      stream.observation = result && next.args.pluginId === SCREEN_AGENT ? recentObservation(stream.observation, next.sessionId, next.args, result) : undefined;
      if (stream.observation?.confirmed) next.suggestedChangeRoi = stream.observation.candidate;
    }
    if (next.status === 'answered') {
      if (target) target.stream.replies++;
      else for (const stream of this.streams.get(next.deviceId) ?? []) stream.replies++;
    }
    clearTimeout(this.timers.get(callId));
    this.timers.delete(callId);
    if (next.status !== 'answered') {
      if (!target) this.send(next.deviceId, 'cancel', { callId });
      else if (this.streams.get(target.deviceId)?.has(target.stream)) {
        try { target.stream.write('cancel', { callId }); } catch { /* transport closed */ }
      }
    }
    const listeners = this.waiters.get(callId);
    this.waiters.delete(callId);
    for (const listener of listeners ?? []) listener(next);
    return next;
  }

  /** The device's own call, or 404 for anyone else's: a device cannot learn of another's calls. */
  private own(deviceId: string, callId: string): StoredDeviceCall {
    const call = this.ephemeral.get(callId) ?? this.findCall(callId);
    if (!call || call.deviceId !== deviceId) throw new AppError('DEVICE_CALL_NOT_FOUND', 'No such call for this device', 404);
    return call;
  }

  private rejectIfExpired(call: StoredDeviceCall): void {
    if (Date.parse(call.deadline) > Date.now()) return;
    this.settle(call.callId, {
      status: 'expired',
      error: call.deliveredAt
        ? { code: 'DEVICE_TIMEOUT', message: 'Answer arrived after deadline' }
        : { code: 'DEVICE_UNREACHABLE', message: 'Call expired before delivery' },
    });
    throw new AppError('DEVICE_CALL_CLOSED', 'The device call expired', 409);
  }

  /** `POST /api/devices/me/calls/:callId/result`: the first answer wins; a repeat gets its receipt. */
  answer(deviceId: string, callId: string, body: unknown): DeviceCallReceipt {
    const call = this.own(deviceId, callId);
    if (call.receipt) return call.receipt;
    if (call.status !== 'pending') throw new AppError('DEVICE_CALL_CLOSED', `This call is already ${call.status}`, 409);
    this.rejectIfExpired(call);
    const outcome = parseInput(DeviceCallOutcomeSchema, body, 'INVALID_DEVICE_RESULT');
    if (outcome.ok && outcome.result.fileIds !== undefined) {
      const ids = outcome.result.fileIds;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !(call.fileIds ?? []).includes(id))) throw new AppError('INVALID_DEVICE_RESULT', 'fileIds must name files uploaded for this call');
    }
    const receipt: DeviceCallReceipt = { callId, outcome, receivedAt: new Date().toISOString() };
    const settled = this.settle(callId, { status: 'answered', receipt });
    // Settled in between by the deadline: the device learns it was too late.
    if (settled?.receipt) return settled.receipt;
    throw new AppError('DEVICE_CALL_CLOSED', `This call is already ${settled?.status ?? 'gone'}`, 409);
  }

  /** `POST /api/devices/me/calls/:callId/files`: stored as an attachment, which the agent reads by path. */
  async attach(deviceId: string, callId: string, body: unknown): Promise<DeviceFile> {
    const open = () => {
      const call = this.own(deviceId, callId);
      if (call.status !== 'pending') throw new AppError('DEVICE_CALL_CLOSED', `This call is already ${call.status}`, 409);
      this.rejectIfExpired(call);
      if ((call.fileIds ?? []).length >= MAX_FILES_PER_CALL) throw new AppError('TOO_MANY_DEVICE_FILES', `A call takes at most ${MAX_FILES_PER_CALL} files`, 409);
      return call;
    };
    const pending = open();
    if (watching(pending.args) || screenPreview(pending.args)) return attachChange(pending, body);
    const attachment = await this.deps.workspace.upload(undefined, body as Parameters<WorkspaceService['upload']>[1]);
    const call = open();
    const updated = { ...call, fileIds: [...call.fileIds ?? [], attachment.id] };
    if (this.ephemeral.has(callId)) this.ephemeral.set(callId, updated);
    else this.write(updated);
    return { fileId: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size };
  }
}

/** `DeviceReport.push`: hex tokens and a bundle id as the topic. */
function pushRegistration(raw: unknown): DevicePushRegistration {
  const push = parseInput(DevicePushRegistrationSchema, raw, 'INVALID_DEVICE_REPORT');
  for (const field of ['token', 'activityStartToken', 'activityToken'] as const) {
    const value = push[field];
    if (value !== undefined && !/^[0-9A-Fa-f]{16,400}$/.test(value)) throw new AppError('INVALID_DEVICE_REPORT', `push.${field} must be an APNs token in hex`);
  }
  if (!/^[A-Za-z0-9.-]{1,155}$/.test(push.topic)) throw new AppError('INVALID_DEVICE_REPORT', 'push.topic must be the app\'s bundle id');
  return push;
}

/** `DeviceReport.mobilePlugins`: the generic plugin inventory; unknown plugin fields are stripped by the schema. */
function mobilePlugins(raw: unknown): DeviceMobilePluginInfo[] {
  return parseInput(DeviceMobilePluginListSchema, raw, 'INVALID_DEVICE_REPORT');
}

function leaseOf(wakeup: RiffetWakeup): DeviceLease {
  return { id: wakeup.id, sessionId: wakeup.sessionId, at: wakeup.dueAt, reason: wakeup.note.split('\n')[0]!.slice(0, 120) };
}
