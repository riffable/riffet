import { join } from 'node:path';
import type { ApprovalMode, NativeInteractionResponse, NativeStatus, NativeStopRequest, NativeTurnTarget, NativeWorkbenchEvent } from '@contracts';
import { AppError, firstMessageTitlePatch, nativeTitlePatch, UNKNOWN_ESCALATION_MS, type AwakeClock, type StatsSink, type SurfaceWatchOptions } from '@riffet/plugin-api/kit';
import { type AgentDispatchHold, type AgentInterruptOutcome, type AgentProjectView, type AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import type { CursorLaunchProfile } from '../cli-driver.js';
import type { CursorPort } from '../host-port.js';
import { strictInputHandle } from './strict-input-handle.js';
import { workspaceChatsDir } from './chat-store.js';
import { readJobLog } from './job-log.js';
import {
  captureCursorPane, createCursorSurfaceWake, cursorComposerEmpty, matchesCursorBinding,
  readCursorControlSample, watchCursorSurface,
} from './screen.js';
import { cursorTerminalSteerIdle } from './steer-surface.js';
import { normalizeNativeModelSelection } from './model-catalog.js';
import type { CursorParameterizedModel } from './model-parameters.js';
import { MODEL_ID } from './model-list.js';
import { Transcript, visible } from './transcript.js';
import { cursorLiveChain, cursorLiveTurnIs, type CursorLive } from './live.js';
import {
  Watch, SCAN_INTERVAL_MS, LEFT_WATCH_MS, PASSIVE_POLL_MS, IDLE_WATCH_POLL_MS, IDLE_WATCH_AFTER_MS,
  STATE_SWEEP_MS, stateForPhase, jobPayload, latestTranscriptActivity, type Listener, type ParentTranscriptBatch,
} from './watch.js';
import { openPaths } from './open-stores.js';
import {
  assertNotWaitingForLogin, clearComposerInput, clearRestoredDraft, CURSOR_INTERACTION_WATCH_OPTIONS,
  leaveSubview, restoredDraftMatches, waitForPrompt, writePrompt,
} from './input-delivery.js';
import { confirmInterrupt, type InterruptOptions } from './interrupt.js';
import { stopTask, type TaskTarget } from './task-stop.js';
import { CursorModelCache } from './model-cache.js';
import { chatCreatedAt, discoverWorkingChat, emptyChats, openChats, WorkspaceChatScanner, type WorkspaceChat } from './chat-discovery.js';
import { CursorConfigSwitch } from './config-switch.js';
import { cursorTurns, CursorTurnEvidence, liveStoreTurn, type IdlePane } from './turn-evidence.js';
import type { NativeTurnObserver } from './turn-observer.js';
import { CURSOR_BOOT_STALL_MS, readPane, type PaneContext } from './pane-status.js';
import { recoverOfflineWaiting, sessionMessage, sweepUnwatched, type LifecycleDeps } from './lifecycle.js';
import { adoptOpenSubagents, clearDerivedState, discoverSubagents, refreshSubagents, subagentMessage, subagentRunning } from './subagents.js';
import { emitJobUpdates, followJobs, parentBatchCurrent, recordJobEvents } from './jobs.js';

export { parseModelList, describeModelListFailure } from './model-list.js';
export { Transcript } from './transcript.js';
export { subagentWorking, transcriptWorking, subviewPhase } from './watch.js';
export { workingChat } from './open-stores.js';
export { approvalFromFooter, adoptableApproval, configureGate, type ConfigureVerdict } from './configure-gate.js';
export type { NativeTurnObserver, SettledCursorTurn } from './turn-observer.js';

/** How many left chats a conversation keeps readable (the same as a new topic's). */
const MAX_PREVIOUS_CHATS = 8;
/** Minimum spacing between event-driven surface wake ticks on a watch. */
const SURFACE_WAKE_COOLDOWN_MS = 80;
const WATCH_SURFACE_OPTIONS: SurfaceWatchOptions = {
  mode: 'sync_or_quiet',
  quietMs: 80,
  maxIntervalMs: 300,
  deltaOnly: true,
};

export interface NativeServiceOptions {
  configDir: string;
  cliPath: string;
  profile?: CursorLaunchProfile;
  pollMs?: number;
  /** Ledger for settled usage and transcript events; the port's by default. */
  stats?: StatsSink;
  /** Where the CLIs it restarts write the step they stream (`live.ts`). */
  live?: CursorLive;
  /** Measures settle windows without the time the process was suspended (T9). Absent: wall time. */
  clock?: AwakeClock;
  /** Resolves the chat-store config directory for a project/session (standing conversations use an isolated dir). */
  configDirFor?(project: AgentProjectView, session?: AgentSessionView): string;
  /** The launch profile of the Riffet profile a conversation runs on; `profile` when it names none of its own. */
  profileFor?(session: AgentSessionView): CursorLaunchProfile | undefined;
  /** Extra profile, CLI args, and env for restarts (hooks, Riffet tools, standing isolation). */
  restartLaunch?(session: AgentSessionView, project: AgentProjectView): Promise<{ profile?: CursorLaunchProfile; args?: string[]; env?: Record<string, string>; paneEnv?: Record<string, string> } | undefined>;
}

/** Where `deliver` is about to write: the pane, and the chat the prompt continues. */
export interface DeliveryTarget { terminalId: string; epoch: number; chatId?: string }

/**
 * Hybrid native conversations. The real CLI keeps running in tmux (so every command, dialog and
 * subagent works exactly as in a terminal) while this service follows its chat store and
 * screen to give the browser a structured transcript, context usage and a coarse status.
 *
 * The service owns the watches and their polling; each concern with state of its own lives in its
 * module: turn evidence (`turn-evidence.ts`), config switches and relaunches (`config-switch.ts`),
 * model lists (`model-cache.ts`), workspace chat discovery (`chat-discovery.ts`).
 */
export class NativeService {
  private readonly watches = new Map<string, Watch>();
  private readonly pollMs: number;
  private readonly sweepTimer: NodeJS.Timeout;
  private sweeping = false;
  private readonly stats: StatsSink;
  private readonly stopLiveMetrics?: () => void;
  private turnObserver?: NativeTurnObserver;
  private readonly modelCache: CursorModelCache;
  private readonly chatScanner = new WorkspaceChatScanner();
  private readonly turns: CursorTurnEvidence;
  private readonly configs: CursorConfigSwitch;
  private readonly lifecycle: LifecycleDeps;
  private readonly pane: PaneContext;

  constructor(private readonly port: CursorPort, private readonly options: NativeServiceOptions) {
    this.stats = options.stats ?? port.stats;
    this.pollMs = options.pollMs ?? 700;
    this.modelCache = new CursorModelCache(options);
    this.turns = new CursorTurnEvidence({
      port, live: options.live, clock: options.clock,
      observer: () => this.turnObserver,
      watchedChat: sessionId => this.watches.get(sessionId)?.chat,
    });
    this.configs = new CursorConfigSwitch({
      port, options,
      surface: sessionId => this.watches.get(sessionId)?.surface,
      phase: sessionId => {
        const session = port.getSession(sessionId);
        const phase = this.status(sessionId).phase;
        const hold = this.dispatchHold(session);
        if (hold === 'attention') return 'attention';
        if (hold === 'turn_running' && phase !== 'starting') return 'busy';
        return phase === 'idle' && hold !== null ? 'offline' : phase;
      },
      prepareModel: (model, project, session) => this.prepareModel(model, project, session),
      configDirFor: (project, session) => this.configDirFor(project, session),
      restarted: session => this.resetPane(session),
    });
    this.lifecycle = {
      port, configs: this.configs,
      watched: sessionId => this.watches.has(sessionId),
      watchPassively: sessionId => { this.ensureWatch(sessionId, true); },
    };
    this.pane = { port, live: options.live, observer: () => this.turnObserver, turns: this.turns, configs: this.configs };
    this.sweepTimer = setInterval(() => { void this.sweep(); }, STATE_SWEEP_MS);
    this.sweepTimer.unref();
    this.stopLiveMetrics = options.live?.watch?.(chatId => this.observeLiveMetrics(chatId));
  }

  private observeLiveMetrics(chatId: string, only?: Watch): void {
    const step = this.options.live?.read(chatId);
    if (!step) return;
    const targets = only ? [only] : [...this.watches.values()];
    for (const watch of targets) {
      if (watch.closed) continue;
      let watchChatId = watch.chat?.chatId;
      if (!watchChatId) {
        try { watchChatId = this.port.getSession(watch.sessionId).nativeSessionId; } catch { continue; }
      }
      if (watchChatId !== chatId) continue;
      watch.metrics.observeLiveStep(step);
      watch.lastBusyAt = Date.now();
      // A run's end (or broken stream) is news for the turn even though its step is sealed.
      if (!step.sealed || step.ended !== undefined || step.broken !== undefined) this.scheduleWatchTick(watch);
      if (!step.sealed && step.turn && this.turns.stoppedStep(watch.sessionId) !== step.step) {
        this.turnObserver?.requestStarted?.(watch.sessionId, chatId, liveStoreTurn(step, watch.chat), false);
      }
    }
  }

  useTurnObserver(observer: NativeTurnObserver): void { this.turnObserver = observer; }

  sessionForChat(chatId: string): AgentSessionView | undefined {
    return this.port.listSessions().find(session => session.nativeSessionId === chatId);
  }

  /** Where the chat store being followed for this conversation leaves a turn (`Transcript.turnState`); `undefined` while no store of that chat is read. */
  turnState(sessionId: string, target: NativeTurnTarget): 'open' | 'answered' | 'superseded' | undefined {
    const chat = this.watches.get(sessionId)?.chat;
    if (!chat || chat.chatId !== target.nativeSessionId || chat.status !== 'ok') return undefined;
    // The CLI re-sent this turn's request and the store filed the prompt under the new request (T7): the turn goes on
    // under that id, and this one is over without an end of its own.
    const chain = cursorLiveChain(this.options.live?.read(target.nativeSessionId));
    if (chain && chain[0] === target.turnId && chat.turnId() === chain[1]) return 'superseded';
    return chat.turnState(target.turnId);
  }

  /**
   * Synchronously reconciles active turn identity against the live tap and watched chat store.
   * Throws `NATIVE_STOP_TARGET_CHANGED` when `expectedStop` targets an earlier turn than the one now running.
   */
  refreshTurnIdentity(session: AgentSessionView, expectedStop?: NativeStopRequest): void {
    const chatId = session.nativeSessionId;
    if (!chatId) return;
    const live = this.turns.activeLiveTurn(session);
    if (live) {
      const watched = this.watches.get(session.id)?.chat;
      this.turnObserver?.requestStarted?.(session.id, chatId, liveStoreTurn(live, watched?.chatId === chatId ? watched : undefined), false);
      // A re-sent request is the same turn (T7): a stop aimed at either id still stops it.
      if (expectedStop && expectedStop.nativeSessionId === chatId && expectedStop.turnId && !cursorLiveTurnIs(live, expectedStop.turnId)) {
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The running Cursor turn already changed', 409);
      }
    }
    const watch = this.watches.get(session.id);
    if (watch && !watch.closed && watch.chat?.chatId === chatId) {
      try {
        const project = this.port.getProject(session.projectId);
        this.refreshParentTranscript(watch, session, workspaceChatsDir(this.configDirFor(project, session), project.cwd));
      } catch { /* best effort when called from hook or test without a full project */ }
      if (expectedStop && expectedStop.nativeSessionId === chatId && expectedStop.turnId
        && this.turns.storeAwaitsReply(session, watch.chat)) {
        const storeTurn = watch.chat.turnId();
        if (storeTurn && storeTurn !== expectedStop.turnId) {
          throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The running Cursor turn already changed', 409);
        }
      }
    }
  }

  /** Stores and announces `next` when it differs from what the watch last announced. */
  private publish(watch: Watch, next: NativeStatus, dispatchChanged = false): void {
    if (!dispatchChanged && JSON.stringify(next) === JSON.stringify(watch.status)) return;
    watch.status = next;
    watch.emit({ type: 'status', status: next });
  }

  /** Hook lifecycle changes must reach clients even while the tool writes no transcript. */
  notifyTurnChanged(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (!watch || watch.closed) return;
    watch.lastBusyAt = Date.now();
    const activeTurn = this.turnObserver?.activeTurn(this.port.getSession(sessionId));
    const { activeTurn: _previous, ...status } = watch.status;
    this.publish(watch, { ...status, ...(activeTurn ? { activeTurn } : {}) });
    try { this.followState(watch, this.port.getSession(sessionId), watch.status); } catch { /* a deleted conversation */ }
    this.scheduleWatchTick(watch);
    if (!activeTurn && watch.status.phase === 'busy') {
      if (watch.ticking) watch.surfaceDirty = true;
      else void this.tick(watch);
    }
  }

  /** The provider's count for a finished turn, routed to the meter that owns the run's metrics. */
  noteProviderTurn(sessionId: string, runId: string, usage: { outputTokens: number }): void {
    const watch = this.watches.get(sessionId);
    if (!watch || watch.closed) return;
    watch.metrics.observeProviderTurn(runId, usage);
  }

  /** The live tap saw the CLI send a prompt to the agent server; announce `busy` immediately. */
  notePromptReceived(sessionId: string): void {
    this.configs.endBoot(sessionId);
    const watch = this.watches.get(sessionId);
    if (!watch || watch.closed) return;
    watch.paneBusyAt = Date.now();
    watch.lastBusyAt = watch.paneBusyAt;
    this.scheduleWatchTick(watch);
    if (watch.status.phase === 'busy' || watch.status.phase === 'attention') return;
    let session: AgentSessionView;
    try { session = this.port.getSession(sessionId); } catch { return; }
    this.announceBusy(watch, session);
  }

  /** The store, draft or live tap proves a turn is running before the next pane read says so. */
  private announceBusy(watch: Watch, session: AgentSessionView): void {
    const activeTurn = this.turnObserver?.activeTurn(session);
    const next: NativeStatus = {
      ...watch.status,
      phase: cursorTurns.report(watch, 'busy', 'transcript'),
      ...(activeTurn ? { activeTurn } : {}),
      ...(watch.transcript ? { transcript: watch.transcript } : {}),
    };
    this.publish(watch, next);
    this.followState(watch, session, next);
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    this.port.getSession(sessionId);
    const existed = this.watches.has(sessionId);
    const watch = this.ensureWatch(sessionId);
    watch.lastAccessAt = Date.now();
    watch.lastBusyAt = watch.lastAccessAt;
    watch.passiveUntil = 0;
    if (watch.idleTimer) { clearTimeout(watch.idleTimer); watch.idleTimer = undefined; }
    if (existed) {
      listener({ type: 'context', ...(watch.context ? { context: watch.context } : {}) });
      listener({ type: 'status', status: watch.status });
      for (const item of watch.subagents.values()) listener(subagentMessage(item, [], subagentRunning(watch, item)));
      for (const job of watch.jobs.values()) listener({ type: 'job', job: jobPayload(job) });
    }
    watch.listeners.add(listener);
    // A watch that was passive or dormant polled slowly; catch up now and restore fast cadence.
    if (existed) {
      this.scheduleWatchTick(watch);
      void this.tick(watch);
    }
    const target = watch;
    return () => {
      target.listeners.delete(listener);
      // Switching conversations closes the stream; keep the decoded transcript briefly so coming
      // back is answered from memory instead of re-reading and re-mapping the CLI store.
      if (!target.listeners.size && this.watches.get(sessionId) === target) this.keepPassiveWatch(target, LEFT_WATCH_MS);
    };
  }

  private ensureWatch(sessionId: string, passive = false): Watch {
    let watch = this.watches.get(sessionId);
    if (!watch) {
      watch = new Watch(sessionId, this.stats);
      const created = watch;
      created.onSaveMetrics = (runId, metrics) => {
        try { this.port.saveRunMetrics(runId, metrics); } catch { /* a pruned run must not stop the transcript observer */ }
      };
      // The host's run lookups are asynchronous and these are read inside the transcript decoder: the port
      // answers from what an earlier ask found, and the decoder asks again with its next batch.
      created.onResolveRun = nativeMessageId => this.port.runIdForMessage(sessionId, nativeMessageId);
      created.onPromptSentAt = runId => this.port.inputSentAt(runId);
      this.watches.set(sessionId, watch);
      void this.tick(watch).finally(() => this.scheduleWatchTick(created));
    }
    if (passive && !watch.listeners.size) this.keepPassiveWatch(watch);
    return watch;
  }

  private nextWatchPollMs(watch: Watch, now = Date.now()): number {
    if (watch.surfaceUnknownSince !== undefined) {
      const remaining = watch.surfaceUnknownSince + UNKNOWN_ESCALATION_MS - now;
      return remaining > 0 ? Math.min(this.pollMs, remaining) : this.pollMs;
    }
    if (!watch.listeners.size && watch.passiveUntil > 0) return PASSIVE_POLL_MS;
    const busy = (watch.status.phase !== 'idle' && watch.status.phase !== 'offline')
      || Boolean(watch.status.interaction)
      || Boolean(watch.status.activeTurn)
      || [...watch.subagents.values()].some(item => subagentRunning(watch, item))
      || [...watch.jobs.values()].some(job => job.status === 'running');
    if (busy) {
      watch.lastBusyAt = now;
      return this.pollMs;
    }
    if (now - watch.lastBusyAt >= IDLE_WATCH_AFTER_MS) return Math.max(this.pollMs, IDLE_WATCH_POLL_MS);
    return this.pollMs;
  }

  private scheduleWatchTick(watch: Watch, overrideDelayMs?: number): void {
    if (watch.closed) return;
    const pollDelay = this.nextWatchPollMs(watch);
    const delay = overrideDelayMs !== undefined ? Math.min(pollDelay, overrideDelayMs) : pollDelay;
    if (overrideDelayMs === undefined && watch.surfaceWakeScheduled && watch.timer) return;
    if (watch.timer) { clearTimeout(watch.timer); watch.timer = undefined; }
    watch.surfaceWakeScheduled = overrideDelayMs !== undefined && delay < pollDelay;
    watch.timer = setTimeout(() => {
      watch.timer = undefined;
      watch.surfaceWakeScheduled = false;
      if (watch.closed) return;
      void this.tick(watch).finally(() => this.scheduleWatchTick(watch));
    }, delay);
    watch.timer.unref();
  }

  private syncSurfaceWatch(watch: Watch, terminalId: string): void {
    if (!this.port.terminals.watchSurface) return;
    if (this.port.terminals.supportsSurfaceWatch && !this.port.terminals.supportsSurfaceWatch(terminalId)) {
      watch.detachSurfaceWatch();
      return;
    }
    if (watch.surfaceTerminalId === terminalId && watch.surfaceUnwatch) return;
    watch.detachSurfaceWatch();
    let attaching = true;
    watch.surfaceTerminalId = terminalId;
    const unwatch = watchCursorSurface(
      this.port.terminals,
      terminalId,
      frame => {
        if (!watch.closed && !frame.syncActive
          && (!watch.pendingSurfaceFrame || frame.terminalId !== watch.pendingSurfaceFrame.terminalId
            || frame.epoch !== watch.pendingSurfaceFrame.epoch || frame.frameId >= watch.pendingSurfaceFrame.frameId)) {
          watch.pendingSurfaceFrame = frame;
        }
        if (attaching) return;
        this.onSurfaceChanged(watch);
      },
      WATCH_SURFACE_OPTIONS,
    );
    if (!unwatch) {
      watch.surfaceTerminalId = undefined;
      return;
    }
    watch.surfaceUnwatch = unwatch;
    attaching = false;
  }

  private onSurfaceChanged(watch: Watch): void {
    if (watch.closed || this.configs.restarting(watch.sessionId)) return;
    if (watch.ticking) {
      watch.surfaceDirty = true;
      return;
    }
    this.scheduleSurfaceWake(watch);
  }

  private scheduleSurfaceWake(watch: Watch): void {
    if (watch.closed || watch.surfaceWakeScheduled || this.configs.restarting(watch.sessionId)) return;
    const minSpacing = Math.min(this.pollMs, SURFACE_WAKE_COOLDOWN_MS);
    const targetDelay = Math.max(0, minSpacing - (Date.now() - watch.lastTickAt));
    if (watch.timer && targetDelay >= this.nextWatchPollMs(watch)) return;
    this.scheduleWatchTick(watch, targetDelay);
  }

  private keepPassiveWatch(watch: Watch, ms = 30_000): void {
    if (watch.listeners.size) return;
    watch.lastAccessAt = Date.now();
    const until = Math.max(watch.passiveUntil, Date.now() + ms);
    watch.passiveUntil = until;
    if (watch.idleTimer) clearTimeout(watch.idleTimer);
    watch.idleTimer = setTimeout(() => this.disposeWatch(watch), until - Date.now());
    watch.idleTimer.unref();
    this.scheduleWatchTick(watch);
    const passive = [...this.watches.values()].filter((item) => !item.listeners.size && item.passiveUntil > 0).sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    while (passive.length > 4) this.disposeWatch(passive.shift()!);
  }

  private disposeWatch(watch: Watch): void {
    if (watch.listeners.size || this.watches.get(watch.sessionId) !== watch) return;
    watch.close();
    this.watches.delete(watch.sessionId);
  }

  status(sessionId: string): NativeStatus {
    const watch = this.watches.get(sessionId);
    const status = watch?.status ?? { phase: 'offline' };
    if (!watch || watch.closed || status.activeTurn || status.phase === 'offline') return status;
    // A gateway sends no `beforeSubmitPrompt`: the live tap is the only thing naming the turn, and a reader that
    // saw the Run observed (the receipt is written from the same tap file) must not find the status without it.
    try {
      const session = this.port.getSession(sessionId);
      const live = session.nativeSessionId ? this.turns.activeLiveTurn(session) : undefined;
      if (live) {
        this.turnObserver?.requestStarted?.(sessionId, session.nativeSessionId!, liveStoreTurn(live, watch.chat?.chatId === session.nativeSessionId ? watch.chat : undefined), false);
        return watch.status;
      }
    } catch { /* a deleted conversation */ }
    return status;
  }

  /** The queue reads the last pane observation without starting a watch or reading the store. */
  dispatchHold(session: AgentSessionView): AgentDispatchHold {
    const terminal = session.terminalId && !session.archivedAt ? this.port.findTerminal(session.terminalId) : undefined;
    if (!terminal || terminal.state === 'exited') return undefined;
    if (session.terminalHold || this.port.dialogs.isResponding(terminal.id)) return 'attention';
    if (this.configs.restarting(session.id)) return 'turn_running';
    const watch = this.watches.get(session.id);
    if (!watch || watch.closed || watch.status.phase === 'offline') return undefined;
    const { status, paneDispatch } = watch;
    if (paneDispatch?.terminalId !== terminal.id || paneDispatch.epoch !== terminal.epoch
      || paneDispatch.nativeSessionId !== session.nativeSessionId) return undefined;
    const { hold } = paneDispatch;
    if (status.phase === 'attention' || status.interaction || status.requiredAction || hold === 'attention') return 'attention';
    if (status.phase === 'busy' || status.activeTurn || hold === 'turn_running') return 'turn_running';
    if (status.phase === 'starting' && (session.configPending || this.configs.booting(session.id, terminal.id))) return 'turn_running';
    return hold;
  }

  /** Passive read-only refresh of a session watch (creating a short-lived passive watch if absent) before recovery checks. */
  async refreshStatus(sessionId: string): Promise<void> {
    const watch = this.ensureWatch(sessionId, true);
    if (watch.closed) return;
    if (watch.ticking) await watch.tickPromise;
    else await this.tick(watch);
  }

  interaction(session: AgentSessionView) { return this.port.dialogs.current(session.id); }

  async respondInteraction(session: AgentSessionView, response: NativeInteractionResponse) {
    // Cursor's plan dialog is its agent/plan switch: answering "Yes, build …" is what leaves plan
    // mode, so the stored mode has to follow or the next relaunch would start planning again. Only
    // Cursor keeps plan in `mode`; Claude's plan is a permission the CLI reports back on its own.
    const leavesPlan = session.mode === 'plan' ? await this.approvesPlan(session, response) : false;
    const result = await this.port.dialogs.respond(session.id, response);
    if (leavesPlan && result.status !== 'uncertain') {
      this.port.updateSession(session.id, { mode: 'agent' });
      this.port.sessionChanged(session.id);
    }
    const watch = this.watches.get(session.id);
    if (watch && !watch.closed) await this.updateStatus(watch, this.port.getSession(session.id));
    return result;
  }

  /**
   * Whether this answer approves the plan rather than sending it back. The labels are the CLI's own
   * and `parsePlan` only lifts the dialog when they are exactly these, so the match stays honest.
   */
  private async approvesPlan(session: AgentSessionView, response: NativeInteractionResponse): Promise<boolean> {
    if (!response.action.startsWith('option:')) return false;
    const interaction = await this.port.dialogs.current(session.id).catch(() => null);
    if (interaction?.kind !== 'plan') return false;
    const optionId = response.action.slice('option:'.length);
    const label = interaction.options.find(option => option.id === optionId)?.label ?? '';
    return /^(?:\d+\.\s*)?Yes, build (?:locally|in cloud)$/.test(label);
  }

  /** The pane a prompt is written into, and the chat it continues as the watch has just read it. */
  private async deliveryTarget(sessionId: string, info: { id: string; epoch: number }): Promise<DeliveryTarget> {
    this.configs.endBoot(sessionId);
    const watch = this.ensureWatch(sessionId);
    watch.lastBusyAt = Date.now();
    this.scheduleWatchTick(watch);
    await this.tick(watch);
    await this.followClearedChat(watch);
    return { terminalId: info.id, epoch: info.epoch, ...(watch.chat ? { chatId: watch.chat.chatId } : {}) };
  }

  /**
   * After `/clear` the CLI works in a new chat that has no store until its next prompt, and the run for that prompt
   * is bound to a chat when it is written. Only after this conversation wrote `/clear`: the one chat created since,
   * which no conversation owns, is the answer. Otherwise a CLI started by hand in the same workspace would look the
   * same; with two candidates the later scan decides once a store exists.
   */
  private async followClearedChat(watch: Watch): Promise<void> {
    try {
      const clearedAt = watch.clearedAt;
      if (watch.closed || clearedAt === undefined) return;
      const session = this.port.getSession(watch.sessionId);
      const bound = session.nativeSessionId;
      if (!bound || watch.chat?.chatId !== bound) return;
      const dir = workspaceChatsDir(this.configDirFor(this.port.getProject(session.projectId), session), this.port.getProject(session.projectId).cwd);
      const since = await chatCreatedAt(dir, bound);
      if (since === undefined) return;
      const owned = new Set(this.port.listSessions().flatMap(item => item.nativeSessionId ? [item.nativeSessionId] : []));
      // `createdAtMs` is the CLI's clock on this machine; a second of slack covers the write landing before our stamp.
      const fresh = (await emptyChats(dir)).filter(chat => chat.createdAt > since && chat.createdAt >= clearedAt - 1_000 && !owned.has(chat.id));
      if (fresh.length !== 1) return;
      const updated = this.recordCursorChat(watch, session, fresh[0]!.id);
      if (updated.nativeSessionId === fresh[0]!.id) await this.tick(watch);
    } catch { /* The next scan still follows the chat once its store exists. */ }
  }

  /** Recheck and write under the existing terminal transaction; the callback commits the write fence, and is awaited before the write (`host.commitDispatchFence` is asynchronous). */
  async deliver(session: AgentSessionView, text: string, beforeWrite: (info: DeliveryTarget) => void | Promise<void>,
    proveFallback?: (info: DeliveryTarget) => Promise<boolean>, runId?: string): Promise<void> {
    if (!session.terminalId) throw new AppError('TERMINAL_NOT_RUNNING', 'The CLI has not started', 409);
    const tracker = this.watches.get(session.id)?.surface;
    await waitForPrompt(this.port, session.id, session.terminalId, () => this.watches.get(session.id)?.booting, tracker);
    await this.port.terminals.interact(session.terminalId, async (raw) => {
      // Submit path: writes that are silently rejected must throw, never resolve as success.
      const control = strictInputHandle(raw);
      const info = await this.port.terminals.get(session.terminalId!);
      const readSample = (expectedOwnedText?: string) =>
        readCursorControlSample(control, info, tracker, expectedOwnedText, this.port.terminals);
      const wake = createCursorSurfaceWake(this.port.terminals, info.id, CURSOR_INTERACTION_WATCH_OPTIONS);
      const initialSample = await readSample();
      const unproven = () => new AppError('NATIVE_STEER_FALLBACK_UNPROVEN', 'The Cursor tray input is still unconfirmed', 409);
      const empty = async () => {
        const frame = await control.surfaceFrame?.();
        return !!frame && cursorTerminalSteerIdle(frame);
      };
      if (proveFallback && (info.ownerId || !await empty())) throw unproven();
      if (info.ownerId && initialSample && !cursorComposerEmpty(initialSample.surface)) {
        throw new AppError('CLI_BUSY', 'The terminal is currently controlled in the browser; release control or clear the draft first', 409);
      }
      const sample = proveFallback ? initialSample : await leaveSubview(control, readSample, initialSample, wake);
      const surface = sample?.surface;
      const interaction = await this.port.dialogs.current(session.id);
      if (interaction) throw new AppError('CLI_INTERACTION_REQUIRED', 'Finish the current selection first', 409);
      if (surface?.state.phase !== 'idle') {
        assertNotWaitingForLogin(this.watches.get(session.id)?.booting, info, surface);
        throw new AppError('CLI_BUSY', 'The CLI is not idle yet; the message stays queued', 409);
      }
      if (surface.controls.followUps) throw new AppError('CLI_BUSY', 'The CLI still has a queued follow-up; the message stays queued', 409);
      const current = this.port.getSession(session.id);
      this.refreshTurnIdentity(current);
      if (this.turns.hasOpenTurn(current, this.turns.activeLiveTurn(current))) throw new AppError('CLI_BUSY', 'The CLI still has an active turn; the message stays queued', 409);
      if (!proveFallback && sample && !await clearComposerInput(control, readSample, sample, undefined, wake)) throw new AppError('CLI_BUSY', 'The CLI input holds a draft; the message stays queued', 409);
      const target = await this.deliveryTarget(session.id, info);
      if (proveFallback && (!await proveFallback(target) || !await empty())) throw unproven();
      const watch = this.watches.get(session.id);
      await writePrompt(control, readSample, text, {
        wake,
        commitFence: async () => {
          await beforeWrite(target);
          if (watch) {
            watch.submittedInput = undefined;
            watch.failedDraftBlocked = undefined;
            const emptySample = await readSample();
            const owner = runId ?? (await this.port.unfinishedRuns(session.id)).find(run => run.delivery === 'dispatching' && !run.intent)?.id;
            if (owner && target.chatId && !info.ownerId && emptySample && cursorComposerEmpty(emptySample.surface)) {
              watch.submittedInput = { runId: owner, terminalId: info.id, epoch: info.epoch, nativeSessionId: target.chatId, text };
            }
          }
        },
      });
      if (watch && /^\/clear(?:\s|$)/.test(text.trim())) watch.clearedAt = Date.now();
    });
  }

  /** Confirm a stop against the live pane (`interrupt.ts`); never send Ctrl+C to an idle CLI. */
  async interrupt(session: AgentSessionView, options: InterruptOptions = {}): Promise<AgentInterruptOutcome> {
    if (!session.terminalId) {
      if (options.expectedStop?.turnId) throw new AppError('TERMINAL_NOT_RUNNING', 'The CLI is not running', 409);
      const outcome = { kind: 'already_ended', ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}) } as const;
      options.onConfirmed?.(outcome);
      return outcome;
    }
    const watch = this.watches.get(session.id);
    const outcome = await confirmInterrupt(this.port, {
      refreshTurnIdentity: (current, expectedStop) => this.refreshTurnIdentity(current, expectedStop),
      activeLiveTurn: current => this.turns.activeLiveTurn(current),
      hasOpenTurn: (current, live) => this.turns.hasOpenTurn(current, live),
      activeTurn: current => this.turnObserver?.activeTurn(current),
      recordedOutcome: (sessionId, target) => this.turnObserver?.recordedOutcome?.(sessionId, target),
    }, session, session.terminalId, {
      ...options,
      onConfirmed: confirmed => {
        options.onConfirmed?.(confirmed);
        if (confirmed.kind !== 'interrupted') return;
        const live = confirmed.nativeSessionId ? this.options.live?.read(confirmed.nativeSessionId) : undefined;
        if (live && (!confirmed.turnId || cursorLiveTurnIs(live, confirmed.turnId))) this.turns.noteStopped(session.id, live.step);
        // A late store write from the stopped turn must not look like a new turn.
        if (watch) watch.paneBusyAt = Date.now();
      },
    }, watch?.surface);
    if (watch && !watch.closed) await this.updateStatus(watch, this.port.getSession(session.id));
    return outcome;
  }

  /** Ends one background shell or subagent through the CLI's own task list (`task-stop.ts`). */
  async stopTask(session: AgentSessionView, target: TaskTarget): Promise<void> {
    if (!session.terminalId) throw new AppError('CLI_NOT_RUNNING', 'The CLI is not running', 409);
    const version = session.nativeSessionId ? this.options.live?.read(session.nativeSessionId)?.build : undefined;
    await stopTask(this.port, session.id, session.terminalId, target, version);
  }

  /** Why the latest model list for this project came back empty, if it did. */
  modelListError(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): string | undefined {
    return this.modelCache.error(project, launch);
  }

  /** The models `launch` (a profile's own launch profile, the service's by default) lists in `project`. */
  async models(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): Promise<Array<{ value: string; name: string }>> {
    return this.modelCache.models(project, launch);
  }

  /** Cursor's parameter definitions read with the latest model list for this project, when the CLI's request was seen. */
  modelParameters(project: Pick<AgentProjectView, 'cwd'>, launch?: CursorLaunchProfile): CursorParameterizedModel[] {
    return this.modelCache.parameters(project, launch);
  }

  /** `model` as the catalog of `session`'s profile (the service's own without one) names it. */
  async prepareModel(model: string | undefined, project: Pick<AgentProjectView, 'cwd'>, session?: AgentSessionView, ownLaunch?: CursorLaunchProfile): Promise<string | undefined> {
    if (!model) return undefined;
    if (!MODEL_ID.test(model)) throw new AppError('INVALID_MODEL', 'Model id is invalid');
    const launch = session ? this.options.profileFor?.(session) : ownLaunch;
    const models = await this.models(project, launch);
    return normalizeNativeModelSelection(model, models, this.modelParameters(project, launch));
  }

  async validateModel(model: string | undefined, project: Pick<AgentProjectView, 'cwd'>): Promise<void> {
    await this.prepareModel(model, project);
  }

  /**
   * Switch the CLI's model without opening its terminal picker.
   */
  async setModel(session: AgentSessionView, model: string): Promise<AgentSessionView> {
    return this.configure(session, { model });
  }

  /** Switch the CLI's approval mode (`--force` / `--auto-review`) the same way as the model. */
  async setApproval(session: AgentSessionView, approval: ApprovalMode): Promise<AgentSessionView> {
    return this.configure(session, { approval });
  }

  async setMode(session: AgentSessionView, mode: string): Promise<AgentSessionView> {
    return this.configure(session, { mode });
  }

  /** Apply the selected Cursor settings together so a running TUI is restarted only once (`config-switch.ts`). */
  async configure(session: AgentSessionView, patch: { model?: string; mode?: string; approval?: string; backendProfileId?: string }): Promise<AgentSessionView> {
    return this.configs.configure(session, patch);
  }

  async applyConfigBeforeDispatch(sessionId: string, runId: string): Promise<AgentSessionView> {
    await this.configs.applyPending(sessionId, runId);
    const current = this.port.getSession(sessionId);
    if (current.configPending) throw new AppError('CLI_BUSY', 'Cursor is waiting to apply the pending settings', 409);
    return current;
  }

  /**
   * The pane restarted, so drop pane-level state from the old process and re-read on the next tick;
   * keep `watch.chat` when resuming the same chatId so the SQLite history is not re-parsed from scratch.
   */
  private resetPane(session: AgentSessionView): void {
    const watch = this.watches.get(session.id);
    if (!watch) return;
    watch.paneDispatch = undefined;
    if (watch.chat && watch.chat.chatId !== session.nativeSessionId) {
      watch.chat.close();
      watch.chat = undefined;
      watch.transcript = undefined;
    }
    for (const item of watch.subagents.values()) item.transcript.close();
    watch.subagents.clear();
    watch.jobs.clear();
    watch.booted = undefined;
    watch.detachSurfaceWatch();
    watch.surface.reset();
    watch.surfaceUnknownSince = undefined;
    watch.surfaceDriftReported = false;
    watch.lastBusyAt = Date.now();
    this.scheduleWatchTick(watch);
  }

  /** Closes the session's watch and drops transient observation state so in-flight polls cannot write back. */
  dispose(sessionId: string): void {
    const watch = this.watches.get(sessionId);
    if (watch) {
      this.watches.delete(sessionId);
      watch.close();
    }
    this.turns.forget(sessionId);
    this.configs.forget(sessionId);
  }

  closeAll(): void {
    clearInterval(this.sweepTimer);
    this.stopLiveMetrics?.();
    for (const watch of this.watches.values()) watch.close();
    this.watches.clear();
    this.turns.clear();
    this.configs.clear();
    this.chatScanner.clear();
  }

  /** Keeps the state of conversations nobody is watching fresh (`lifecycle.ts`). */
  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await sweepUnwatched(this.lifecycle);
    } catch {
      /* Best-effort: the next sweep retries. */
    } finally {
      this.sweeping = false;
    }
  }

  private configDirFor(project: AgentProjectView, session?: AgentSessionView): string {
    return this.options.configDirFor?.(project, session) ?? this.options.configDir;
  }

  private async tick(watch: Watch): Promise<void> {
    if (watch.closed) return;
    if (watch.ticking) {
      let session: AgentSessionView;
      try { session = this.port.getSession(watch.sessionId); }
      catch { await watch.tickPromise; return; }
      if (watch.chat?.chatId === session.nativeSessionId) {
        const project = this.port.getProject(session.projectId);
        this.refreshParentTranscript(watch, session, workspaceChatsDir(this.configDirFor(project, session), project.cwd));
        return;
      }
      // A chat switch still belongs to the in-flight maintenance pass. Coalesce callers on one
      // promise instead of accumulating one resolver per polling interval.
      await watch.tickPromise;
      return;
    }
    watch.ticking = true;
    watch.lastTickAt = Date.now();
    watch.tickPromise = new Promise<void>((resolve) => { watch.resolveTick = resolve; });
    try {
      let session: AgentSessionView;
      try { session = this.port.getSession(watch.sessionId); }
      catch { watch.emit({ type: 'status', status: { phase: 'offline' } }); return; }
      const project = this.port.getProject(session.projectId);
      const dir = workspaceChatsDir(this.configDirFor(project, session), project.cwd);
      const followChat = async (chatId: string | undefined) => {
        if (watch.closed) return;
        if (chatId === watch.chat?.chatId) return;
        const hadChat = Boolean(watch.chat);
        watch.chat?.close();
        clearDerivedState(watch);
        watch.chat = chatId ? new Transcript(chatId, join(dir, chatId, 'store.db'), session.id) : undefined;
        watch.context = undefined;
        if (hadChat || !chatId) {
          watch.emit({ type: 'reset', ...(chatId ? { chatId } : {}), events: [] });
          watch.emit({ type: 'context' });
        }
      };

      // The session's known chat can be decoded immediately. Process and workspace discovery is
      // only needed afterward to notice /clear, /resume or a newly opened chat.
      await followChat(session.nativeSessionId);
      if (watch.closed) return;
      if (watch.chat) await this.refreshChat(watch, session, dir);
      if (watch.closed) return;
      if (Date.now() - watch.lastScan >= SCAN_INTERVAL_MS) {
        watch.lastScan = Date.now();
        session = await this.scan(watch, session, dir);
        if (watch.closed) return;
        if (session.nativeSessionId !== watch.chat?.chatId) {
          await followChat(session.nativeSessionId);
          if (watch.closed) return;
          if (watch.chat) await this.refreshChat(watch, session, dir);
          if (watch.closed) return;
        }
        const adopted = adoptOpenSubagents(watch, session, dir);
        if (adopted.length) await this.followJobs(watch, adopted);
        if (watch.closed) return;
      }
      // Let the already known transcript reach the browser before terminal capture and process
      // discovery can add latency to first paint.
      await this.updateStatus(watch, session);
      if (watch.closed) return;
      // Reconcile the tracked background tasks against the fresh pane status, including first load.
      await this.followJobs(watch, []);
      if (watch.closed) return;
      if (!watch.primed) {
        // First tick: subscribers must learn the state even when nothing has changed yet.
        watch.primed = true;
        watch.emit({ type: 'status', status: watch.status });
      }
    } catch {
      /* Polling is best-effort; the next tick retries. */
    } finally {
      watch.ticking = false;
      const dirty = watch.surfaceDirty;
      watch.surfaceDirty = false;
      const resolve = watch.resolveTick;
      watch.resolveTick = undefined;
      watch.tickPromise = undefined;
      resolve?.();
      if (dirty && !watch.closed) this.scheduleSurfaceWake(watch);
    }
  }

  private async updateStatus(watch: Watch, session: AgentSessionView): Promise<void> {
    if (this.configs.restarting(session.id)) return;
    let status: NativeStatus = { phase: cursorTurns.report(watch, 'offline', 'screen') };
    let startupNotice: string | undefined;
    let startupNoticeLevel: NativeStatus['noticeLevel'] = 'warning';
    let idlePane: IdlePane | undefined;
    let paneDispatch: Watch['paneDispatch'];
    // What this tick actually saw, as opposed to the cached values `status` may fall back to.
    let observedApproval: ApprovalMode | undefined;
    const info = session.terminalId && !session.archivedAt ? this.port.findTerminal(session.terminalId) : undefined;
    if (info && info.state !== 'exited') {
      this.syncSurfaceWatch(watch, info.id);
      if (watch.booting?.terminalId !== info.id || watch.booting.epoch !== info.epoch) {
        if (watch.booting?.terminalId !== info.id) watch.booted = undefined;
        watch.surface.reset();
        watch.surfaceUnknownSince = undefined;
        watch.surfaceDriftReported = false;
        watch.booting = { terminalId: info.id, epoch: info.epoch, since: Date.now() };
      }
      const booting = watch.booting;
      const chat = watch.chat;
      const root = chat?.rootId;
      const screenTurn = chat?.turnId() ?? root;
      const pushed = watch.pendingSurfaceFrame;
      watch.pendingSurfaceFrame = undefined;
      const frame = pushed && !pushed.syncActive && matchesCursorBinding(pushed, info)
        ? pushed
        : await captureCursorPane(this.port.terminals, info).catch(() => undefined);
      const shown = frame && !frame.paneInMode && !frame.paneDead && !frame.truncated && !frame.grid.truncated
        ? await this.port.dialogs.current(session.id) : undefined;
      if (watch.closed || this.configs.restarting(session.id)) return;
      const current = this.port.getSession(session.id);
      if (current.archivedAt || current.terminalId !== info.id || current.nativeSessionId !== session.nativeSessionId) {
        watch.idleTurn = undefined;
        return;
      }
      session = current;
      const latestTerminal = this.port.findTerminal(info.id);
      if (!latestTerminal || latestTerminal.state === 'exited') {
        watch.detachSurfaceWatch();
        watch.idleTurn = undefined;
        watch.booting = undefined;
        this.configs.endBoot(session.id);
      } else if (latestTerminal.epoch !== info.epoch) {
        watch.idleTurn = undefined;
        return;
      } else {
        const stalled = Date.now() - booting.since >= CURSOR_BOOT_STALL_MS;
        paneDispatch = { terminalId: info.id, epoch: info.epoch, nativeSessionId: session.nativeSessionId, hold: undefined,
          steerEmpty: !!frame && !info.ownerId && cursorTerminalSteerIdle(frame) };
        const reading = readPane(watch as Watch & { booting: typeof booting }, session,
          { terminal: info, frame, shown, chat, root, screenTurn, stalled }, this.pane);
        ({ status, idlePane, observedApproval } = reading);
        paneDispatch.hold = reading.dispatchHold;
        startupNotice = reading.notice;
        startupNoticeLevel = reading.noticeLevel;
      }
    } else {
      watch.detachSurfaceWatch();
      watch.booting = undefined;
      this.configs.endBoot(session.id);
    }
    if (status.phase === 'offline') {
      watch.surface.reset();
      watch.surfaceUnknownSince = undefined;
      watch.surfaceDriftReported = false;
      startupNotice = this.port.getSession(session.id).error;
      startupNoticeLevel = 'error';
      this.turnObserver?.offline(session);
    }
    const activeTurn = status.phase !== 'offline' ? this.turnObserver?.activeTurn(session) : undefined;
    if (!activeTurn && status.phase === 'busy') this.turnObserver?.unnamedBusy?.(session);
    this.turns.observeSettledTurn(watch, session, idlePane, activeTurn?.turnId);
    if (idlePane && (idlePane.error || watch.submittedInput)) await this.clearFailedDraft(watch, session, idlePane);
    const next: NativeStatus = {
      ...status,
      ...(activeTurn ? { activeTurn } : {}),
      ...(watch.transcript ? { transcript: watch.transcript } : {}),
      ...(startupNotice ? { notice: startupNotice, noticeLevel: startupNoticeLevel } : {}),
    };
    const previous = watch.paneDispatch;
    const dispatchChanged = previous?.steerEmpty !== paneDispatch?.steerEmpty || previous?.hold !== paneDispatch?.hold || (paneDispatch?.hold !== undefined
      && (previous?.epoch !== paneDispatch.epoch || previous.terminalId !== paneDispatch.terminalId
        || previous.nativeSessionId !== paneDispatch.nativeSessionId));
    watch.paneDispatch = paneDispatch;
    this.publish(watch, next, dispatchChanged);
    this.followState(watch, session, next);
    if (next.phase === 'offline') await recoverOfflineWaiting(this.lifecycle, session, watch);
    if (watch.closed) return;
    // `next.approval` can be the cached fallback kept for the UI; only this tick's own footer counts.
    if (observedApproval) this.followApproval(watch, session, observedApproval);
    // The tick knows the phase, which is exactly what a deferred switch waits for.
    this.configs.schedulePending(session);
  }

  private async clearFailedDraft(watch: Watch, session: AgentSessionView, pane: IdlePane): Promise<void> {
    const nativeSessionId = session.nativeSessionId;
    const live = nativeSessionId ? this.options.live?.read(nativeSessionId) : undefined;
    const turnId = live?.broken !== undefined && live.prompt === watch.submittedInput?.text
      ? liveStoreTurn(live, watch.chat) : watch.chat?.turnId();
    if (!turnId || !nativeSessionId || session.terminalHold) return;
    const run = this.port.runsOfTurn(session.id, nativeSessionId, turnId).find(run => !run.intent);
    const input = watch.submittedInput;
    const leased = !!input && input.runId === run?.id && input.terminalId === pane.terminalId && input.epoch === pane.epoch
      && input.nativeSessionId === nativeSessionId;
    if (run?.state !== 'failed' || run.stage !== 'provider_failed' || !run.renderedText || watch.clearedFailedDraft === run.id || watch.failedDraftBlocked === run.id) return;
    const stillOwned = () => {
      const current = this.port.getSession(session.id);
      const terminal = this.port.findTerminal(pane.terminalId);
      return !watch.closed && !current.terminalHold && !current.archivedAt && (!leased || watch.submittedInput === input)
        && current.nativeSessionId === nativeSessionId && current.terminalId === pane.terminalId
        && (leased ? cursorLiveTurnIs(this.options.live?.read(nativeSessionId), turnId) : watch.chat?.turnId() === turnId) && terminal?.state === 'running' && terminal.epoch === pane.epoch && !terminal.ownerId
        && !this.turnObserver?.activeTurn(current);
    };
    if (!stillOwned()) return;
    const submitted = leased ? input!.text : run.renderedText;
    const paneError = pane.restoredInput ? pane.paneError : pane.error;
    let cleared = false;
    let matched = false;
    await this.port.terminals.interact(pane.terminalId, async raw => {
      const control = strictInputHandle(raw);
      const terminal = await this.port.terminals.get(pane.terminalId);
      const readSample = () => readCursorControlSample(control, terminal, undefined, undefined, this.port.terminals);
      const wake = createCursorSurfaceWake(this.port.terminals, pane.terminalId, CURSOR_INTERACTION_WATCH_OPTIONS);
      const sample = await readSample();
      if (!sample || (paneError !== undefined && sample.surface.state.error !== paneError) || !restoredDraftMatches(sample.surface, submitted, leased) || !stillOwned()) return;
      matched = true;
      cleared = await clearRestoredDraft(control, readSample, sample, submitted, () => {
        if (!stillOwned()) throw new AppError('CLI_BUSY', 'The terminal owner changed', 409);
      }, leased, wake);
      if (cleared) { watch.clearedFailedDraft = run.id; watch.failedDraftBlocked = undefined; }
    }).catch(() => undefined);
    if (!cleared && matched && stillOwned()) watch.failedDraftBlocked = run.id;
  }

  /**
   * Keeps the stored approval mode in step with the CLI's footer.
   *
   * `/run-everything` and `/auto-review` can be toggled inside the terminal, and a later model or
   * approval switch has to re-apply what is actually in force — not what was chosen at creation.
   * The argument is deliberately not optional: only an approval this tick read off the footer may be
   * persisted, never a cached fallback.
   */
  private followApproval(watch: Watch, session: AgentSessionView, approval: ApprovalMode): void {
    const current = this.port.getSession(session.id);
    if (current.archivedAt || current.configPending || current.approval === 'dontAsk' || current.approval === approval) return;
    // The mode moved on the CLI's side, which is a change of meaning like any other: the counter has
    // to move with it, so a client holding the old settings is told before it submits rather than
    // after. A message already waiting in the queue is delivered under the mode in effect when it
    // starts, so this is what makes one rule hold for a watched conversation, a swept one and every
    // backend's own adoption path.
    watch.emit(sessionMessage(this.port.bumpConfig(session.id, { approval })));
  }

  /**
   * A native conversation's state follows what the CLI is doing, not whether its process exists.
   *
   * The terminal service marks a native session `running` for as long as the CLI is attached, so a
   * CLI that finished its turn and sits at its prompt left the sidebar spinning forever. The
   * screen already says which it is. Background subagents can outlive that main turn, so the
   * session stays running until their stores settle too; the main agent's phase stays independent.
   * A turn the hook bridge holds open counts as working on an idle pane, as it does for the conversation's
   * header and its send queue, so the list and the open conversation never disagree.
   */
  private followState(watch: Watch, session: AgentSessionView, status: NativeStatus): void {
    const phase = status.phase === 'idle' && status.activeTurn ? 'busy' : status.phase;
    // An absent terminal is the terminal service's business: it already writes `idle` on exit and
    // owns `failed`/`interrupted`, so a phase we could not read must not overwrite those.
    const current = this.port.getSession(session.id);
    if (current.archivedAt) return;
    const subagentsRunning = watch.openStoresKnown ? watch.openSubagentCalls.length > 0
      : [...watch.subagents.values()].some(item => subagentRunning(watch, item));
    const state = stateForPhase(phase, subagentsRunning);
    if (!state || current.state === state) return;
    watch.emit(sessionMessage(this.port.updateSession(session.id, { state })));
  }

  private refreshParentTranscript(watch: Watch, session: AgentSessionView, dir: string): ParentTranscriptBatch | undefined {
    const chat = watch.chat;
    if (!chat || chat.chatId !== session.nativeSessionId || watch.closed) return undefined;
    const change = chat.refresh();
    watch.transcript = chat.status;
    const batch: ParentTranscriptBatch = { chatId: chat.chatId, generation: chat.generation, events: change?.events ?? [] };
    if (!change) return batch;

    // A store or draft with an unanswered prompt proves a turn is running even before the next
    // terminal screen capture finishes; announce `busy` before waking the transcript reader.
    if ((change.reset || change.events.length || (change.draftChanged && chat.draft.length))
      && (watch.status.phase === 'offline' || watch.status.phase === 'starting')
      && (this.turns.storeAwaitsReply(session, chat) || (change.draftChanged && chat.draft.length > 0))
      && session.terminalId && !session.archivedAt
      && !this.configs.booting(session.id, session.terminalId)) {
      const info = this.port.findTerminal(session.terminalId);
      if (info && info.state !== 'exited') this.announceBusy(watch, session);
    }

    if (change.reset) {
      // Subagents belong to the conversation, not to one reading of its transcript: their stores and
      // the tool calls naming them outlive a rewind or a re-read from the tail, and dropping them
      // here would hide working subagents until the next scan re-maps them. Jobs are rebuilt from
      // the re-read events, as the client rebuilds its own on this reset.
      watch.jobs.clear();
      watch.metrics.reset();
      watch.emit({ type: 'reset', chatId: chat.chatId, events: visible(chat.events) });
    } else if (change.events.length) {
      watch.emit({ type: 'append', events: visible(change.events) });
    } else if (change.draftChanged && chat.draft.length) {
      // The step the model is still in is in the store before it commits, so the journal's reader is
      // told to read it now: the conversation shows the answer forming instead of nothing until the
      // CLI commits the message.
      watch.emit({ type: 'draft' });
    }
    this.turnObserver?.transcript?.(session, change.events);
    if (!change.reset && this.turns.storeAwaitsReply(session, chat)) {
      const storeTurn = chat.turnId();
      if (storeTurn) this.turnObserver?.requestStarted?.(session.id, chat.chatId, storeTurn, true);
    }
    // Measured over the unfiltered batch: the hidden bookkeeping this drops for display still
    // corresponds to model output that the provider billed for.
    watch.metrics.observe(change.events, { historical: change.reset });
    if (change.reset) this.observeLiveMetrics(chat.chatId, watch);
    if (change.draftChanged && chat.draft.length) watch.metrics.observeDraft(chat.draft);
    if (JSON.stringify(change.context) !== JSON.stringify(watch.context)) {
      watch.context = change.context;
      watch.emit({ type: 'context', ...(change.context ? { context: change.context } : {}) });
    }
    this.followTitle(watch, session, change.meta.name);
    // Register child readers before any maintenance await so a later child poll cannot miss this
    // parent tool event if the transcript advances again in the meantime.
    discoverSubagents(watch, change.events, dir, session.id);
    // Parent-derived job markers/results are committed exactly once here, before child or log
    // maintenance can yield and another fast-path refresh can consume a later root.
    recordJobEvents(watch, change.events);
    emitJobUpdates(watch, batch);
    // Baselines and late historical blobs may catch up on messages written while detached. Their
    // persisted CLI timestamps are safe; only new appends are mapped with a current seenAt.
    this.followActivity(watch, session, latestTranscriptActivity(change.events));
    return batch;
  }

  /**
   * A transcript that arrives later (a resumed session) names the conversation from its first
   * message before the CLI's chat name is weighed against it: the name is model-written and
   * replaces the message once, unless it is in another language — Cursor names Chinese
   * conversations in English (see `session-title.ts`).
   */
  private followTitle(watch: Watch, session: AgentSessionView, chatName: string | undefined): void {
    const humanMessage = this.port.firstUserMessage(session.id);
    if (humanMessage) {
      const patch = firstMessageTitlePatch(this.port.getSession(session.id), humanMessage);
      if (patch) watch.emit(sessionMessage(this.port.updateSession(session.id, patch)));
    }
    const name = chatName?.trim();
    if (name) {
      const patch = nativeTitlePatch(this.port.getSession(session.id), name, humanMessage);
      if (patch) watch.emit(sessionMessage(this.port.updateSession(session.id, patch)));
    }
  }

  private followActivity(watch: Watch, session: AgentSessionView, activityAt: string | undefined): void {
    if (!activityAt) return;
    const updated = this.port.updateSessionActivity(session.id, activityAt);
    if (updated) watch.emit(sessionMessage(updated));
  }

  private async refreshChat(watch: Watch, session: AgentSessionView, dir: string): Promise<void> {
    const batch = this.refreshParentTranscript(watch, session, dir);
    if (!batch || !parentBatchCurrent(watch, batch)) return;
    const derivedEvents = await refreshSubagents(watch, batch, dir, session.id);
    if (!derivedEvents) return;
    this.followActivity(watch, session, latestTranscriptActivity(derivedEvents));
    if (parentBatchCurrent(watch, batch)) await this.followJobs(watch, derivedEvents, batch);
  }

  /** Follows the background shell jobs of this conversation (`jobs.ts`). */
  private followJobs(watch: Watch, events: NativeWorkbenchEvent[], batch?: ParentTranscriptBatch): Promise<void> {
    return followJobs(watch, events, path => this.readJobLog(path), batch);
  }

  /** Narrow seam for keeping asynchronous log reads deterministic in race regression tests. */
  private readJobLog(path: string) {
    return readJobLog(path);
  }

  /** Keeps the conversation on the chat its CLI is working in (`chat-discovery.ts`). */
  private scan(watch: Watch, session: AgentSessionView, dir: string): Promise<AgentSessionView> {
    return discoverWorkingChat(watch, session, dir, {
      workspaceChats: chatsDir => this.workspaceChats(chatsDir),
      openChats: (chatsDir, terminalId) => this.openChats(chatsDir, terminalId),
      terminalRunning: terminalId => {
        const state = this.port.findTerminal(terminalId)?.state;
        return state !== undefined && state !== 'exited';
      },
      recordChat: chatId => this.recordCursorChat(watch, session, chatId),
    });
  }

  /**
   * Records the chat this terminal's CLI is working in. The port throws `NATIVE_SESSION_ID_IN_USE` when
   * another live conversation owns the chat, as the store did; a refusal only the host can see (an archived
   * owner with a run in flight) shows in the record returned, which keeps the old chat.
   */
  private recordCursorChat(watch: Watch, session: AgentSessionView, chatId: string): AgentSessionView {
    const left = session.nativeSessionId;
    let updated = this.port.setNativeSessionId(session.id, chatId);
    if (updated.nativeSessionId !== chatId) return updated;
    // Whichever path moved the conversation to its new chat, a later empty chat is no longer this `/clear`'s.
    if (session.nativeSessionId !== chatId) watch.clearedAt = undefined;
    // The chat left behind stays readable ahead of the new one: the lane starts over on the new identity (G8) and reads it again.
    if (left && left !== chatId) {
      const archived = [...(updated.previousNativeSessionIds ?? []).filter(id => id !== left && id !== chatId), left].slice(-MAX_PREVIOUS_CHATS);
      updated = this.port.updateSession(session.id, { previousNativeSessionIds: archived });
    }
    watch.emit(sessionMessage(updated));
    return updated;
  }

  /** Directory enumeration and metadata reads are shared by sessions in the same workspace. */
  private workspaceChats(dir: string): Promise<WorkspaceChat[]> {
    return this.chatScanner.list(dir);
  }

  /** The chats this terminal's CLI has open, asked of the process itself. */
  private async openChats(dir: string, terminalId: string, readPaths = openPaths): Promise<string[]> {
    return openChats(await this.port.terminals.panePid(terminalId), dir, readPaths);
  }
}
