import type { NativeSteerSubmission } from './types.js';
import {
  launchExtensionsOff,
  type ModelInfo, type NativeActivity, type NativeBackendId, type NativeInteraction, type NativeInteractionResponse,
  type NativeInteractionResult, type NativeRunConfig, type NativeRunInput, type NativeStopRequest, type Project,
  type Run, type Session, type TerminalInfo,
} from '../../../../packages/contracts/src/index.js';
import type { SessionLockHandle } from '../agent-host/session-lock.js';
import { AppError } from '../errors.js';
import { lifecycleOf } from '../store/run-lifecycle.js';
import { steerRun as isSteerRun } from '../store/runs.js';
import { backendIdOf } from '../session-identity.js';
import type { Store } from '../store.js';
import { assertTaskWorkspaceAvailable } from '../task-workspace-identity.js';
import type { TerminalService } from '../terminal/service.js';
import { BackendCatalog, curateModels, modelNormalizer, profileDefaultModel } from './catalog.js';
import type { NativeBackendRegistry } from './registry.js';
import { modelFamily } from './shared/model-selection.js';
import { prepareSource } from './shared/model-source.js';
import type { TerminalDialogObserver } from './shared/terminal-dialogs.js';
import type {
  ExternalSessionEntry, ExternalSessionScan, NativeBackendDriver, NativeBackendHost,
  NativeBackendProfileConfig, NativeDispatchBinding, NativeFork, NativeInterruptOptions, NativeInterruptOutcome, NativePtyLaunchSpec,
} from './types.js';
import type { WatchHub } from './watch-hub.js';
import { steerTargetOf } from '../store/run-lifecycle.js';

/** A word the shell reads back unchanged: bare when it has nothing special in it, quoted otherwise. */
function shellWord(value: string): string {
  return /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export interface DispatchDeps {
  readonly store: Store;
  readonly terminal: TerminalService;
  readonly runtime: SessionLockHandle;
  readonly registry: NativeBackendRegistry;
  readonly catalog: BackendCatalog;
  readonly terminalDialogs: TerminalDialogObserver;
  readonly watches: WatchHub;
  readonly host: NativeBackendHost;
  readonly prepareContextInput?: (run: Run) => Promise<NativeRunInput>;
  resolve(session: Session, requestedProfileId?: string): Promise<{ driver: NativeBackendDriver; profile: NativeBackendProfileConfig }>;
  resolveSync(session: Session): { driver: NativeBackendDriver; profile: NativeBackendProfileConfig };
  bindProfile(session: Session, driver: NativeBackendDriver, profile: NativeBackendProfileConfig): void;
  unavailable(backendId: NativeBackendId): AppError | undefined;
  assertSessionReferences(session: Pick<Session, 'backendId' | 'backendProfileId'>): Promise<void>;
  dispose(sessionId: string): Promise<void>;
  journalBaseline(sessionId: string): number | undefined;
}

export function liveTerminalOf(store: Store, session: Session): TerminalInfo | undefined {
  if (!session.terminalId) return undefined;
  try {
    const terminal = store.getTerminal(session.terminalId);
    return terminal.state === 'exited' ? undefined : terminal;
  } catch { return undefined; }
}

/**
 * The provider thread may be held by a CLI outside Riffet (the user's own terminal): launching ours
 * on it too would interleave two writers in one transcript. Asked only when this conversation has no
 * live CLI of its own, which would be the holder; so any process found, even one in a Riffet terminal
 * (a shell there, an orphan), is a second writer.
 */
export async function assertNotHeldElsewhere(deps: DispatchDeps, session: Session, driver: NativeBackendDriver, profile: NativeBackendProfileConfig): Promise<void> {
  if (!session.nativeSessionId || !driver.external?.holder) return;
  if (liveTerminalOf(deps.store, session)) return;
  const holder = await driver.external.holder(deps.host, profile, session.nativeSessionId).catch(error => {
    if (error instanceof AppError && error.code === 'PROCESS_UNVERIFIED') throw new AppError('CLI_BUSY', error.message, 409);
    return undefined;
  });
  if (holder) {
    throw new AppError('NATIVE_SESSION_HELD_EXTERNALLY', 'This conversation is open in a terminal outside Riffet; exit it there first', 409, { pid: holder.pid, ...(holder.status ? { status: holder.status } : {}) });
  }
}

export function externalSessionSources(deps: DispatchDeps): Array<{ backendId: NativeBackendId; profileId: string; list(options: ExternalSessionScan): Promise<ExternalSessionEntry[]> }> {
  const sources: Array<{ backendId: NativeBackendId; profileId: string; list(options: ExternalSessionScan): Promise<ExternalSessionEntry[]> }> = [];
  for (const driver of deps.registry.list()) {
    if (!driver.external?.list) continue;
    const seen = new Set<string>();
    const profiles = deps.catalog.profiles(driver);
    for (const profile of [...profiles.filter(item => item.isDefault), ...profiles.filter(item => !item.isDefault)]) {
      const key = driver.continuationKey?.(profile) ?? profile.id;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({ backendId: driver.id, profileId: profile.id, list: options => driver.external!.list!(deps.host, profile, options) });
    }
  }
  return sources;
}

export async function resumeCommand(deps: DispatchDeps, session: Session): Promise<{ nativeSessionId: string; command: string; credentialsOmitted: boolean }> {
  const { driver, profile } = await deps.resolve(session);
  if (!driver.external?.resumeCommand) throw new AppError('TERMINAL_RESUME_UNSUPPORTED', driver.label + ' cannot be continued in a terminal', 409);
  if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'This conversation has not started yet', 409);
  const project = deps.store.getProject(session.projectId);
  const { argv, env, credentialsOmitted } = driver.external.resumeCommand(session, profile, project);
  const assignments = Object.entries(env).map(([name, value]) => `${name}=${shellWord(value)}`);
  return {
    nativeSessionId: session.nativeSessionId,
    command: `cd ${shellWord(project.cwd)} && ${[...assignments, ...argv.map(shellWord)].join(' ')}`,
    credentialsOmitted: Boolean(credentialsOmitted),
  };
}

export async function releaseToTerminal(deps: DispatchDeps, session: Session): Promise<NativePtyLaunchSpec> {
  const { driver, profile } = await deps.resolve(session);
  if (!driver.external?.terminalLaunch) throw new AppError('TERMINAL_RESUME_UNSUPPORTED', driver.label + ' cannot be continued in a terminal', 409);
  if (!session.nativeSessionId) throw new AppError('NATIVE_SESSION_NOT_STARTED', 'Send a message first; this conversation has nothing to continue yet', 409);
  await assertNotHeldElsewhere(deps, session, driver, profile);
  const project = deps.store.getProject(session.projectId);
  const { spec, keepsRuntime } = await driver.external.terminalLaunch(deps.host, session, project, profile);
  if (!keepsRuntime) await deps.dispose(session.id);
  const current = deps.store.getSession(session.id);
  const terminal = liveTerminalOf(deps.store, current);
  if (terminal) await deps.terminal.stop(terminal.id);
  return spec;
}

/**
 * The stop the caller saw, checked again at the write. An absent `terminalEpoch` is not a mismatch:
 * the lease is only compared when the stop captured one. The run's older dispatch-time epoch is not
 * this check — that comparison belongs nowhere in target matching.
 */
export function stopTargetGuard(deps: DispatchDeps, sessionId: string, driver: NativeBackendDriver, profile: NativeBackendProfileConfig, expected: NativeStopRequest, checkTarget?: NativeInterruptOptions['checkTarget']): (allowEnded?: boolean) => void {
  return (allowEnded = false) => {
    const current = deps.catalog.currentSession(deps.store.getSession(sessionId));
    const status = driver.status(deps.host, current, profile);
    if ((current.nativeSessionId ?? '') !== expected.nativeSessionId
      || status.activeTurn?.turnId !== expected.turnId && !(allowEnded && !status.activeTurn)
      || status.activeTurn !== undefined && status.activeTurn.nativeSessionId !== expected.nativeSessionId
      || expected.terminalId !== undefined && current.terminalId !== expected.terminalId
      || expected.terminalEpoch !== undefined && (!current.terminalId || deps.store.getTerminal(current.terminalId).epoch !== expected.terminalEpoch)) {
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed before stopping', 409);
    }
    checkTarget?.(status, allowEnded);
  };
}

export async function sendRun(deps: DispatchDeps, session: Session, run: Run, commitDispatchFence: (binding?: NativeDispatchBinding) => Run, options: { now?: boolean; expectedStop?: NativeStopRequest } = {}): Promise<void | { settled: true }> {
  if (!run.native) throw new AppError('NOT_NATIVE_RUN', 'Only native runs can be dispatched', 409);
  await assertTaskWorkspaceAvailable(deps.store.getProject(session.projectId));
  if (isSteerRun(run, 'backends/service-dispatch.sendRun.steer')) throw new AppError('STEER_REJECTED', 'An in-flight instruction must use the steer endpoint.', 409);
  const { driver, profile } = await deps.resolve(session);
  await prepareSource(profile.config);
  deps.watches.ensureWatch(session, driver, profile);
  deps.watches.scheduleWatchRelease(session.id);
  if (run.native.input.references?.length) await deps.assertSessionReferences(session);
  const config: NativeRunConfig = {
    ...(session.model !== undefined ? { model: session.model } : {}),
    mode: session.mode,
    ...(session.approval !== undefined ? { approval: session.approval } : {}),
  };
  const beforeWrite = options.now && options.expectedStop ? stopTargetGuard(deps, session.id, driver, profile, options.expectedStop) : undefined;
  beforeWrite?.();
  let fence: Run['native'];
  const outcome = await driver.send(deps.host, {
    session, project: deps.store.getProject(session.projectId), profile,
    commandId: run.commandId, runId: run.id, sourceText: run.native.input.text, input: deps.prepareContextInput ? await deps.prepareContextInput(run) : run.native.input, config,
    ...(run.native.replaceInput ? { replaceInput: true } : {}),
    commitDispatchFence(binding) {
      const committed = commitDispatchFence(binding);
      fence = committed.native;
      return committed;
    },
    onInputProgress(phase) {
      const current = deps.store.getRun(run.id);
      const native = current.native;
      const ingress = lifecycleOf(current)?.ingress;
      const owner = deps.store.getSession(session.id);
      if (!fence || !native || native.attempt !== fence.attempt || ingress?.kind !== 'fenced' || ingress.phase !== 'writing'
        || owner.archivedAt || owner.nativeSessionId !== fence.nativeSessionId || owner.terminalId !== fence.terminalId
        || deps.host.isRunCancelled(run.id)) {
        throw new AppError('TERMINAL_INTERACTION_STALE', 'Message no longer owns this terminal input', 409);
      }
      if (native.stage === phase) return;
      if (native.stage !== (phase === 'pasted' ? 'input' : 'pasted')
        || !deps.store.annotateNativeRun(run.id, { stage: phase })) {
        throw new AppError('TERMINAL_INTERACTION_STALE', 'Message input stage changed', 409);
      }
    },
    ...(options.now && driver.sendsNow ? { now: true } : {}),
    ...(run.native.replaceInput ? {
      beforeWrite: (allowEnded?: boolean) => {
        if (deps.host.isRunCancelled(run.id) || deps.store.getSession(session.id).archivedAt) {
          throw new AppError('RUN_CANCELLED', 'Message was cancelled before terminal input', 409);
        }
        beforeWrite?.(allowEnded);
      },
    } : beforeWrite ? { beforeWrite } : {}),
  });
  const updated = deps.store.getSession(session.id);
  deps.bindProfile(updated, driver, profile);
  deps.watches.ensureWatch(updated, driver, profile);
  deps.watches.scheduleWatchRelease(session.id);
  return outcome;
}

export async function steerRun(deps: DispatchDeps, session: Session, run: Run, commitDispatchFence: (binding?: NativeDispatchBinding) => Run, beforeWrite?: () => void): Promise<NativeSteerSubmission> {
  if (!run.native || !isSteerRun(run, 'backends/service-dispatch.steerRun.steer') || !run.native.nativeSessionId || !run.native.nativeTurnId) {
    throw new AppError('STEER_REJECTED', 'An in-flight instruction requires its original turn target.', 409);
  }
  await assertTaskWorkspaceAvailable(deps.store.getProject(session.projectId));
  const { driver, profile } = await deps.resolve(session);
  if (!driver.steer || !(await deps.catalog.driverCapabilities(driver, profile)).supportsSteer) throw new AppError('STEER_UNSUPPORTED', 'This backend does not support steering an active turn.', 409);
  if (session.nativeSessionId !== run.native.nativeSessionId) throw new AppError('STEER_TARGET_CHANGED', 'The target conversation changed before delivery.', 409);
  if (run.native.input.references?.length) await deps.assertSessionReferences(session);
  const result = await driver.steer(deps.host, {
    session, project: deps.store.getProject(session.projectId), profile,
    commandId: run.commandId, runId: run.id, sourceText: run.native.input.text, input: deps.prepareContextInput ? await deps.prepareContextInput(run) : run.native.input, config: run.native.config,
    target: { nativeSessionId: run.native.nativeSessionId, turnId: run.native.nativeTurnId },
    commitDispatchFence, beforeWrite,
  });
  deps.watches.ensureWatch(session, driver, profile);
  deps.watches.scheduleWatchRelease(session.id);
  return result;
}

export function commitDispatchFence(deps: DispatchDeps, runId: string, binding: NativeDispatchBinding = {}): Run {
  return deps.store.transaction(() => {
    const run = deps.store.getRun(runId);
    if (!run.native) throw new AppError('NOT_NATIVE_RUN', 'Only native runs can be dispatched', 409);
    const session = deps.store.getSession(run.sessionId);
    const expectedBackend = session.backendId;
    if (binding.backendId && binding.backendId !== expectedBackend) throw new AppError('NATIVE_BACKEND_CHANGED', 'Backend changed before message delivery', 409);
    if (session.archivedAt || deps.host.isRunCancelled(runId)) throw new AppError('RUN_CANCELLED', 'Message was cancelled before delivery', 409);
    const steer = isSteerRun(run, 'backends/service-dispatch.commitDispatchFence.steer');
    if (steer && (
      run.native.nativeSessionId !== session.nativeSessionId ||
      binding.nativeSessionId !== run.native.nativeSessionId || binding.nativeTurnId !== run.native.nativeTurnId
    )) throw new AppError('STEER_TARGET_CHANGED', 'The target turn changed before delivery.', 409);
    if (binding.nativeSessionId && binding.nativeSessionId !== session.nativeSessionId) deps.host.setNativeSessionId(session.id, binding.nativeSessionId);
    const life = lifecycleOf(run);
    // A steer proven absent only under the binding it was written with goes on as a message under that binding alone.
    const fencedSteerFallback = life?.role === 'message' && 'releaseProofRequired' in life && life.releaseProofRequired === true;
    if (fencedSteerFallback && (binding.terminalId !== run.native.terminalId || binding.terminalEpoch !== run.native.terminalEpoch
      || binding.nativeSessionId !== run.native.nativeSessionId)) {
      throw new AppError('NATIVE_STEER_FALLBACK_UNPROVEN', 'The original input binding changed', 409);
    }
    // An RPC driver binds a provider thread, independent of the optional terminal.
    // Snapshot any companion here for existing stop controls, without a terminal round trip.
    const companion = !binding.terminalId && session.terminalId ? liveTerminalOf(deps.store, session) : undefined;
    const terminalEpoch = binding.terminalEpoch ?? companion?.epoch;
    const fencedAt = Date.now();
    const provingSteer = steer && (life?.role === 'steer' && life.releaseProofRequired === true);
    const changed = deps.store.applyRunEvent(runId, {
      type: 'fenced', at: fencedAt,
      ...(steer ? { target: steerTargetOf({ ...run.native, ...binding }) } : {}),
      ...(steer && (binding.inputReleaseProofRequired || provingSteer) ? { releaseProofRequired: true as const } : {}),
    }, {
      delivery: 'dispatching', stage: 'input', backendId: expectedBackend,
      ...(fencedSteerFallback ? { nativeTurnId: undefined, previousTurnIds: undefined, nativeInputBoundary: undefined, inputReleaseProofRequired: undefined } : {}),
      ...(binding.nativeTurnId ? { nativeTurnId: binding.nativeTurnId } : {}),
      ...(binding.ownerRunId ? { ownerRunId: binding.ownerRunId } : {}),
      ...(binding.terminalId ? { terminalId: binding.terminalId } : session.terminalId ? { terminalId: session.terminalId } : {}),
      ...(terminalEpoch !== undefined ? { terminalEpoch } : {}),
      ...(binding.nativeSessionId ? { nativeSessionId: binding.nativeSessionId } : session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      ...(binding.baselineSequence !== undefined ? { baselineSequence: deps.journalBaseline(session.id) ?? binding.baselineSequence } : {}),
      ...(binding.renderedText !== undefined ? { renderedText: binding.renderedText } : {}),
      ...(binding.nativeInputBoundary !== undefined ? { nativeInputBoundary: binding.nativeInputBoundary } : {}),
      ...(binding.inputReleaseProofRequired ? { inputReleaseProofRequired: true as const } : {}),
      ...(binding.slashCommand !== undefined ? { slashCommand: binding.slashCommand } : {}),
      ...(binding.resolvedConfig ? { resolvedConfig: binding.resolvedConfig } : {}),
      timings: { ...run.native.timings, dispatchAt: fencedAt },
    });
    if (!changed) throw new AppError('RUN_CANCELLED', 'Message was cancelled before delivery', 409);
    return changed;
  });
}

export async function interaction(deps: DispatchDeps, session: Session): Promise<NativeInteraction | undefined> {
  if (deps.unavailable(backendIdOf(session))) return undefined;
  session = deps.catalog.currentSession(session);
  const { driver, profile } = await deps.resolve(session);
  if (!deps.watches.usesTerminalDialogs(session)) return driver.interaction(deps.host, session, profile);
  const stillBound = () => {
    const current = deps.catalog.currentSession(deps.store.getSession(session.id));
    return !current.archivedAt && current.terminalId === session.terminalId && backendIdOf(current) === driver.id
      && current.backendProfileId === session.backendProfileId;
  };
  if (!stillBound()) return undefined;
  if (driver.screenDialogHandoff) await deps.terminalDialogs.refresh(session);
  const request = await driver.interaction(deps.host, session, profile);
  if (!stillBound()) return undefined;
  return driver.screenDialogHandoff ? deps.terminalDialogs.select(session, request).interaction
    : request ?? await deps.terminalDialogs.refresh(session);
}

export async function respondInteraction(deps: DispatchDeps, session: Session, response: NativeInteractionResponse): Promise<NativeInteractionResult> {
  session = deps.catalog.currentSession(session);
  const { driver, profile } = await deps.resolve(session);
  let terminalAnswer = false;
  const result = await deps.runtime.withSession(session.id, async () => {
    const current = deps.catalog.currentSession(deps.store.getSession(session.id));
    const replay = deps.terminalDialogs.replay(current, response);
    if (replay) return replay;
    const terminal = deps.terminalDialogs.ownsInteraction(response.interactionId);
    const watches = deps.watches.usesTerminalDialogs(current);
    if (terminal || (watches && driver.screenDialogHandoff)) {
      const request = await driver.interaction(deps.host, current, profile);
      const { interaction, release } = watches ? deps.terminalDialogs.select(current, request) : { interaction: request };
      if (!terminal) {
        if (release && request?.id === response.interactionId) throw new AppError('NATIVE_INTERACTION_STALE', 'The CLI now offers a native menu. Sync before answering.', 409);
        return driver.respond(deps.host, current, profile, response);
      }
      if (!interaction || interaction.id !== response.interactionId) {
        return Promise.resolve<NativeInteractionResult>({
          status: 'uncertain', interaction,
          message: '此终端交互已失效，未发送按键。请同步当前请求或查看终端。',
        });
      }
      terminalAnswer = true;
      return deps.terminalDialogs.respond(current, response, async observed => {
        const before = deps.catalog.currentSession(deps.store.getSession(session.id));
        if (!deps.watches.usesTerminalDialogs(before) || before.terminalId !== observed.terminalId) return false;
        const selected = deps.resolveSync(before);
        if (await selected.driver.interaction(deps.host, before, selected.profile)) return false;
        const latest = deps.catalog.currentSession(deps.store.getSession(session.id));
        if (!deps.watches.usesTerminalDialogs(latest) || latest.terminalId !== observed.terminalId) return false;
        if (backendIdOf(latest) !== selected.driver.id || latest.backendProfileId !== before.backendProfileId) return false;
        if (selected.driver.status(deps.host, latest, selected.profile).interaction) return false;
        return selected.driver.endorsesScreenDialog?.(deps.host, latest, observed) ?? true;
      }, driver.afterScreenAnswer?.bind(driver, current), release);
    }
    return driver.respond(deps.host, current, profile, response);
  });
  const current = deps.catalog.currentSession(deps.store.getSession(session.id));
  if (current.nativeSessionId || current.terminalId) deps.bindProfile(current, driver, profile);
  if (terminalAnswer) {
    await deps.terminalDialogs.refresh(current).catch(() => undefined);
    deps.watches.publishStatus(current.id, driver, profile);
  }
  return result;
}

export async function interrupt(deps: DispatchDeps, sessionId: string, options?: NativeInterruptOptions): Promise<NativeInterruptOutcome | void> {
  const session = deps.catalog.currentSession(deps.store.getSession(sessionId));
  const { driver, profile } = await deps.resolve(session);
  const outcome = await deps.runtime.withSession(session.id, () => {
    const { expectedStop, checkTarget, signal, ...params } = options ?? {};
    const check = expectedStop ? stopTargetGuard(deps, sessionId, driver, profile, expectedStop, checkTarget) : undefined;
    const beforeWrite = check || signal || checkTarget ? (allowEnded = false) => {
      signal?.throwIfAborted();
      try {
        if (check) check(allowEnded);
        else checkTarget?.(driver.status(deps.host, deps.catalog.currentSession(deps.store.getSession(sessionId)), profile), allowEnded);
      } catch (error) {
        if (error instanceof AppError && error.code === 'NATIVE_STOP_UNCONFIRMED') {
          throw new AppError(error.code, error.message, error.statusCode, { stopNotWritten: true }, error.params);
        }
        throw error;
      }
    } : undefined;
    beforeWrite?.(driver.traits?.statusFromJournalTurns ?? false);
    return driver.interrupt(deps.host, deps.catalog.currentSession(deps.store.getSession(sessionId)), profile,
      options && { ...params, ...(expectedStop ? { expectedStop } : {}), beforeWrite, signal });
  });
  if (!options?.signal?.aborted && (session.nativeSessionId || session.terminalId)) deps.bindProfile(session, driver, profile);
  return outcome;
}

export async function configure(deps: DispatchDeps, session: Session, request: { model?: string; mode?: string; approval?: string; backendProfileId?: string }): Promise<Session> {
  const { backendProfileId, ...patch } = request;
  const source = backendProfileId === session.nativeRuntime?.profileId ? deps.catalog.currentSession(session) : session;
  const { driver, profile: from } = await deps.resolve(source);
  const switching = backendProfileId !== undefined && backendProfileId !== (session.backendProfileId ?? from.id);
  const profile = switching ? (await deps.resolve(session, backendProfileId)).profile
    : patch.model !== undefined ? deps.catalog.withCurrentModels(from) : from;
  if (switching && profile.id !== from.id) {
    await prepareSource(profile.config);
    const key = driver.continuationKey?.(from);
    if (key === undefined || driver.continuationKey!(profile) !== key
      || driver.canContinueProfile && !driver.canContinueProfile(from, profile, session)) {
      throw new AppError('NATIVE_PROFILE_SWITCH_UNSUPPORTED', 'This conversation cannot continue on that provider; hand it off instead', 409, { backendId: driver.id });
    }
    if (!driver.traits?.crossFamilyProfileContinuation) {
      const family = (of: NativeBackendProfileConfig, value: string | undefined) => value ? modelFamily(modelNormalizer(driver, of)(value)) : undefined;
      if (family(profile, patch.model ?? session.model ?? profileDefaultModel(driver, profile)) !== family(from, session.model ?? profileDefaultModel(driver, from))) {
        throw new AppError('NATIVE_PROFILE_SWITCH_MODEL', 'A conversation moves to another provider within its model line; hand it off instead', 409, { backendId: driver.id });
      }
    }
  }
  const normalizedPatch = patch.model === undefined ? patch : { ...patch, model: driver.normalizeModel?.(patch.model, profile) ?? patch.model };
  const result = await driver.configure(deps.host, session, profile, normalizedPatch);
  if (switching) {
    deps.bindProfile(deps.store.getSession(session.id), driver, profile);
    const watch = deps.watches.watches.get(session.id);
    if (watch) watch.profile = profile;
  } else if (result.nativeSessionId || result.terminalId) deps.bindProfile(deps.store.getSession(session.id), driver, profile);
  const next: Partial<Session> = {
    ...(switching ? { backendProfileId: profile.id } : {}),
    ...normalizedPatch,
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.mode !== undefined ? { mode: result.mode } : {}),
    ...(result.approval !== undefined ? { approval: result.approval } : {}),
    ...(result.configPending !== undefined ? { configPending: result.configPending } : {}),
    ...(result.nativeSessionId ? { nativeSessionId: result.nativeSessionId } : {}),
    ...(result.terminalId ? { terminalId: result.terminalId } : {}),
  };
  const normalize = modelNormalizer(driver, profile);
  const current = deps.store.getSession(session.id);
  const changed = switching || (['model', 'mode', 'approval'] as const).some(key => key in next &&
    (key === 'model' ? normalize(next.model ?? '') !== normalize(current.model ?? '') : next[key] !== current[key]));
  let updated = current;
  if (changed || !Object.entries(next).every(([key, value]) => current[key as keyof Session] === value)) {
    updated = changed ? deps.store.bumpConfig(session.id, next) : deps.store.updateSession(session.id, next);
    deps.store.appendEvent(session.id, 'session', { session: updated });
  }
  try { driver.afterConfigure?.(deps.host, updated, profile); } catch { /* retried by later session activity */ }
  if (updated.configPending) deps.watches.publishStatus(session.id, driver, profile);
  return updated;
}

export async function models(deps: DispatchDeps, session: Session): Promise<ModelInfo[]> {
  const { driver, profile: bound } = await deps.resolve(session);
  const profile = deps.catalog.withCurrentModels(bound);
  return curateModels(await deps.catalog.listModels(driver, deps.store.getProject(session.projectId), profile, session), profile, session, modelNormalizer(driver, profile));
}

/** The CLI already has these settings. Put the saved selection back without configuring the driver. */
export function discardPendingConfig(deps: DispatchDeps, session: Session): Session {
  const base = deps.store.pendingNativeConfigBase(session);
  if (!base) throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'The previous settings are no longer available', 409);
  const { toolGroups, extensionsOff, model, mode, approval, backendProfileId } = base;
  const configPending = JSON.stringify([toolGroups, launchExtensionsOff(extensionsOff)]) !== JSON.stringify([session.toolGroups, launchExtensionsOff(session.extensionsOff)]);
  const selection = { model, mode, approval, backendProfileId };
  const { driver, profile } = deps.resolveSync({ ...session, ...selection });
  const updated = deps.store.bumpConfig(session.id, { ...selection, configPending });
  deps.bindProfile(updated, driver, profile);
  const watch = deps.watches.watches.get(session.id);
  if (watch) watch.profile = profile;
  deps.store.appendEvent(session.id, 'session', { session: updated });
  try { driver.afterConfigure?.(deps.host, updated, profile); } catch { /* retried by later session activity */ }
  return updated;
}

export async function forkNativeSession(
  deps: DispatchDeps,
  source: Session,
  targetProject: Project,
  target: { backendId?: NativeBackendId; backendProfileId?: string },
  options: { upToRunId?: string; upToNativeTurnId?: string; upToNativeMessageId?: string } = {},
): Promise<NativeFork | undefined> {
  if (source.kind !== 'native' || !source.nativeSessionId) return undefined;
  if (target.backendId && target.backendId !== source.backendId) return undefined;
  try {
    const { driver, profile: from } = await deps.resolve(source);
    if (!driver.forkSession) return undefined;
    const to = target.backendProfileId && target.backendProfileId !== from.id
      ? (await deps.resolve(source, target.backendProfileId)).profile
      : from;
    if (to.id !== from.id) {
      const key = driver.continuationKey?.(from);
      if (key === undefined || driver.continuationKey!(to) !== key
        || (driver.canContinueProfile && !driver.canContinueProfile(from, to, source))) {
        return undefined;
      }
    }
    return await driver.forkSession(deps.host, source, targetProject, to, options);
  } catch {
    return undefined;
  }
}

export async function stopActivity(deps: DispatchDeps, session: Session, activityId: string): Promise<NativeActivity> {
  session = deps.catalog.currentSession(session);
  const { driver, profile } = await deps.resolve(session);
  if (!driver.stopActivity) throw new AppError('ACTIVITY_STOP_UNSUPPORTED', 'This backend cannot stop its background tasks from here', 409);
  return await driver.stopActivity(deps.host, session, profile, activityId);
}
