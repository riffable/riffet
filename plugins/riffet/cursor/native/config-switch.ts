import type { NativeStatus } from '@contracts';
import { AppError, type SurfaceTracker } from '@riffet/plugin-api/kit';
import type { AgentProjectView, AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { cursorAgentAdapter } from '../cli-adapter.js';
import { approvalArgs, cursorLaunchSpec, type CursorLaunchProfile } from '../cli-driver.js';
import type { CursorPort } from '../host-port.js';
import { writeChatApproval } from './chat-store.js';
import { configureGate, configureRefusal } from './configure-gate.js';
import type { CursorLive } from './live.js';
import { MODEL_ID } from './model-list.js';
import { captureCursorPane, cursorIdleComposer, inspectCursorSurface } from './screen.js';

/**
 * `backendProfileId` moves the conversation to another profile sharing its chats (`backend/profiles.ts#shareCursorChats`).
 * The core records it once `configure` returns; here it only picks the launch and the model catalog.
 */
type ConfigPatch = { model?: string; mode?: string; approval?: string; backendProfileId?: string };

/** The launch settings of the service's options (`NativeServiceOptions`) a relaunch reads. */
export interface RelaunchOptions {
  cliPath: string;
  profile?: CursorLaunchProfile;
  live?: CursorLive;
  profileFor?(session: AgentSessionView): CursorLaunchProfile | undefined;
  restartLaunch?(session: AgentSessionView, project: AgentProjectView): Promise<{ profile?: CursorLaunchProfile; args?: string[]; env?: Record<string, string>; paneEnv?: Record<string, string> } | undefined>;
}

export interface ConfigSwitchDeps {
  port: CursorPort;
  options: RelaunchOptions;
  /** The phase the conversation's watch last reported; `offline` without one. */
  phase(sessionId: string): NativeStatus['phase'];
  surface?(sessionId: string): SurfaceTracker | undefined;
  prepareModel(model: string | undefined, project: Pick<AgentProjectView, 'cwd'>, session?: AgentSessionView): Promise<string | undefined>;
  configDirFor(project: AgentProjectView, session?: AgentSessionView): string;
  /** The pane of `session` (as it was before the switch) was relaunched: observation of the old process is stale. */
  restarted(session: AgentSessionView): void;
}

/**
 * Switching a running conversation's model, mode or approval mode, which means relaunching its CLI.
 * Owns which conversations are mid-restart, which have a deferred switch queued, and which terminals
 * a switch launched that have not reached their idle prompt yet.
 */
export class CursorConfigSwitch {
  /** Conversations with a deferred switch already queued for their next idle moment. */
  private readonly pendingApplies = new Set<string>();
  /** Conversations currently mid-restart (`stop` + `launch`), so concurrent poll ticks stand down. */
  private readonly restartingSessions = new Set<string>();
  /** Terminals launched by `restart()` for a config switch that have not yet reached their idle prompt. */
  private readonly bootTerminals = new Map<string, string>();

  constructor(private readonly deps: ConfigSwitchDeps) {}

  restarting(sessionId: string): boolean { return this.restartingSessions.has(sessionId); }

  /** Whether `terminalId` is the pane a switch launched for this conversation and it has not booted yet. */
  booting(sessionId: string, terminalId: string | undefined): boolean { return this.bootTerminals.get(sessionId) === terminalId; }

  /** The relaunched pane booted, was left, or is gone: stop treating it as a switch's boot. */
  endBoot(sessionId: string): void { this.bootTerminals.delete(sessionId); }

  forget(sessionId: string): void {
    this.bootTerminals.delete(sessionId);
    this.pendingApplies.delete(sessionId);
  }

  clear(): void {
    this.restartingSessions.clear();
    this.bootTerminals.clear();
  }

  /** Apply the selected Cursor settings together so a running TUI is restarted only once. */
  async configure(session: AgentSessionView, patch: ConfigPatch): Promise<AgentSessionView> {
    const { port } = this.deps;
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before switching', 409);
    if (patch.model !== undefined && !MODEL_ID.test(patch.model)) throw new AppError('INVALID_MODEL', 'Model id is invalid');
    if (patch.mode !== undefined && !['agent', 'plan', 'ask'].includes(patch.mode)) throw new AppError('INVALID_MODE', 'Choose a supported Cursor mode');
    if (patch.approval !== undefined) approvalArgs(patch.approval);
    const { backendProfileId, ...settings } = patch;
    const target = backendProfileId === undefined ? session : { ...session, backendProfileId };
    const preparedModel = settings.model === undefined ? undefined : await this.deps.prepareModel(settings.model, port.getProject(session.projectId), target);
    if (settings.model !== undefined && !preparedModel) throw new AppError('INVALID_MODEL', 'Model id is invalid');
    const normalizedPatch = { ...settings, ...(preparedModel !== undefined ? { model: preparedModel } : {}) };
    if (!session.terminalId || (await port.terminals.get(session.terminalId)).state === 'exited') {
      return port.updateSession(session.id, { ...normalizedPatch, error: undefined, state: 'idle' });
    }
    // A turn in flight keeps the settings it started with: changing them means relaunching the CLI,
    // which would kill that turn. So the switch is recorded and applied at the first idle moment —
    // the same promise a not-yet-started CLI already gets from the branch above, and what the user
    // asked for when they changed the picker mid-turn. `configPending` is what carries that promise
    // across a workbench restart, when the CLI is still running behind its persistent terminal.
    if (await this.mustDefer(session)) {
      return port.updateSession(session.id, { ...normalizedPatch, configPending: true, error: undefined });
    }
    try {
      return await this.restart(target, normalizedPatch);
    } catch (error) {
      // The pane can start a turn between the check above and the relaunch. Deferring is still the
      // right answer — the settings are recorded and the next idle moment applies them — so a switch
      // asked for at the wrong millisecond is queued rather than refused.
      if (error instanceof AppError && (error.code === 'CLI_BUSY' || error.code === 'CLI_NEEDS_ATTENTION')) {
        return port.updateSession(session.id, { ...normalizedPatch, configPending: true, error: undefined });
      }
      throw error;
    }
  }

  /**
   * Whether a switch has to wait for the CLI to be free.
   *
   * Two things must hold before the CLI can be relaunched: nothing of ours may be on its way to it (a
   * run that left the queue owns the pane until it is confirmed), and the pane itself must be idle.
   * `offline` is not evidence of idleness — nothing has read it — so the screen answers instead.
   */
  private async mustDefer(session: AgentSessionView, dispatchRunId?: string): Promise<boolean> {
    if ((await this.deps.port.unfinishedRuns(session.id)).some(run => !run.queueReleasedAt && (run.delivery ?? 'queued') !== 'queued'
      && !(run.id === dispatchRunId && run.delivery === 'preparing'))) return true;
    const phase = this.deps.phase(session.id);
    const screenPhase = phase === 'offline' && session.terminalId ? await this.screenPhase(session.id, session.terminalId) : undefined;
    const verdict = configureGate({ phase, screenPhase });
    if (verdict === 'starting' && session.terminalId && this.bootTerminals.get(session.id) === session.terminalId) {
      return false;
    }
    if (verdict !== 'proceed') this.bootTerminals.delete(session.id);
    return verdict !== 'proceed';
  }

  /**
   * Applies a switch that had to wait, the moment the CLI is free again.
   *
   * Called from the two places that already read a pane: a watched conversation's tick and the sweep
   * over conversations nobody subscribes to. Applying it off the tick rather than inside it keeps the
   * restart — which drops the watch's chat, transcript and busied state — out of the middle of a pass
   * that is still using them.
   */
  schedulePending(session: AgentSessionView): void {
    if (!session.configPending || this.pendingApplies.has(session.id)) return;
    this.pendingApplies.add(session.id);
    setTimeout(() => {
      this.pendingApplies.delete(session.id);
      void this.applyPending(session.id).catch(() => undefined);
    }, 0);
  }

  /**
   * Relaunches the CLI with the recorded settings, once nothing is running and the pane is idle.
   * Runs under the same session lock as start/send/configure; everything is re-read once it is held.
   * The dispatcher can apply the switch itself when its own preparing run has yet to write input.
   */
  async applyPending(sessionId: string, dispatchRunId?: string): Promise<void> {
    const { port } = this.deps;
    const pending = (session: AgentSessionView) => Boolean(session.configPending) && !session.archivedAt && Boolean(session.terminalId);
    if (!pending(port.getSession(sessionId))) return;
    await port.withSessionLock(sessionId, async () => {
      const session = port.getSession(sessionId);
      if (!session.terminalId || !pending(session) || await this.mustDefer(session, dispatchRunId)) return;
      if (await this.screenPhase(session.id, session.terminalId) !== 'idle' || await port.dialogs.current(sessionId)) return;
      await this.restart(session, {});
    }, { detached: dispatchRunId === undefined });
  }

  /**
   * The phase the pane itself shows, for the moments when no watch has read it yet.
   *
   * A footer-less pane is reported as `starting` rather than as the parser's `attention`: the footer
   * is absent precisely while the CLI boots or the resume picker is up, and both are "not ready to be
   * restarted" rather than "a dialog is waiting for you".
   */
  private async screenPhase(sessionId: string, terminalId: string): Promise<NativeStatus['phase'] | undefined> {
    const { port } = this.deps;
    const terminal = port.findTerminal(terminalId);
    if (!terminal) return undefined;
    const frame = await captureCursorPane(port.terminals, terminal, true).catch(() => undefined);
    if (!frame) return undefined;
    const surface = inspectCursorSurface(frame, this.deps.surface?.(sessionId));
    const { keyboard, reason } = surface.reading;
    if (surface.login || surface.feedback || keyboard === 'dialog' || keyboard === 'terminal_blocker'
      || reason === 'alt_screen' || reason === 'geometry_unknown' || reason === 'stale_frame') return 'attention';
    if (surface.controls.followUps) return 'busy';
    if (cursorIdleComposer(surface)) return 'idle';
    return surface.state.footer ? surface.state.phase : 'starting';
  }

  /**
   * Restarts the CLI with different launch flags, resuming the same chat.
   *
   * Neither the model nor the approval mode has a protocol-level setter: `/model` is a TUI picker,
   * `/run-everything` its own toggle, and writing the CLI's private config would be a private-state
   * write. The supported lever is the launch flag, which means restarting the terminal — only safe
   * while the CLI is idle, since otherwise the restart would drop the turn in flight.
   */
  private async restart(session: AgentSessionView, patch: ConfigPatch): Promise<AgentSessionView> {
    const { port, options } = this.deps;
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before switching', 409);
    if (!session.terminalId) throw new AppError('TERMINAL_NOT_RUNNING', 'Open the Cursor terminal before switching', 409);
    const phase = this.deps.phase(session.id);
    // `offline` means nothing has read this pane, not that it is free; ask the screen before deciding.
    const checksScreen = phase === 'idle' || phase === 'offline';
    const screenPhase = checksScreen ? await this.screenPhase(session.id, session.terminalId) : undefined;
    const verdict = configureGate({ phase: checksScreen ? 'offline' : phase, screenPhase });
    const isConfigBoot = verdict === 'starting' && this.bootTerminals.get(session.id) === session.terminalId;
    if (!isConfigBoot && verdict !== 'proceed') {
      this.bootTerminals.delete(session.id);
      throw configureRefusal(verdict);
    }
    if (isConfigBoot) {
      const bootScreen = screenPhase ?? await this.screenPhase(session.id, session.terminalId);
      if (bootScreen === undefined || bootScreen === 'attention') throw configureRefusal('attention');
    }
    if (await port.dialogs.current(session.id)) throw configureRefusal('attention');
    const project = port.getProject(session.projectId);
    const model = patch.model === undefined ? session.model : await this.deps.prepareModel(patch.model, project, session);
    const modelPatch = model !== undefined && (patch.model !== undefined || model !== session.model) ? { model } : {};
    const normalizedPatch = { ...patch, ...modelPatch };
    const next = { ...session, ...normalizedPatch };
    this.restartingSessions.add(session.id);
    try {
      // A failed member launch must not replace the running CLI with the owner's profile.
      const extras = await options.restartLaunch?.(next, project);
      await port.terminals.stop(session.terminalId);
      const launchProfile = extras?.profile ?? options.profileFor?.(next) ?? options.profile ?? options.cliPath;
      const effectiveConfigDir = extras?.profile?.configDir ?? this.deps.configDirFor(project, next);
      writeChatApproval(effectiveConfigDir, project.cwd, session.nativeSessionId, next.approval);
      // A restart has to say everything again: the mode and the approval mode are launch flags, and
      // dropping them would silently move the conversation back to the plain agent/allowlist default.
      // The argv comes from the adapter that owns it, so the launch flags cannot drift between the
      // first start and every switch after it. `resumePicker` is false because this conversation is
      // already bound: the picker rule that keeps `--model` off a *new* picker launch would here drop
      // the very model the user just asked for.
      const info = await port.terminals.launch(session.id, {
        ...cursorLaunchSpec(launchProfile, [
          ...(session.nativeSessionId ? ['--resume', session.nativeSessionId] : []),
          ...extras?.args ?? [],
          ...cursorAgentAdapter.buildArgs({
            resumePicker: false,
            hasStoredSession: Boolean(session.nativeSessionId),
            mode: next.mode,
            approval: next.approval,
            model: next.model,
          }),
        ], extras?.env ?? {}, project.cwd, { paneEnv: { ...options.live?.launchEnv(), ...extras?.paneEnv } }),
        kind: 'cursor',
        reuseLive: true,
      });
      this.bootTerminals.set(session.id, info.id);
      this.deps.restarted(session);
      return port.updateSession(session.id, { terminalId: info.id, state: 'running', ...normalizedPatch, configPending: false });
    } finally {
      this.restartingSessions.delete(session.id);
    }
  }
}
