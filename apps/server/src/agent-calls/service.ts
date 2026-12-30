import { workflowTarget } from './workflow.js';
import { randomUUID } from 'node:crypto';
import { isLinkedMemberSession, isPublicSession } from '../session-audience.js';
import {
  AGENT_CALL_BUDGET, AGENT_CALL_TOOL_GROUP, isScreenDelegationGroup, isStandingMemberBackend,
  type WorkflowStep, type WorkflowAttempt, type AgentCall, type AgentCallMode, type AgentCallState, type AgentMember,
  type NativeBackendCapabilities, type NativeBackendCatalogEntry, type NativeBackendId, type NativeBackendUsage,
  type NativeRunInput, type Project, type RiffetNotice, type Run, type Session, type SessionTitleSource, type ToolGroupId,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { NativeSessionRequest } from '../native/session-input.js';
import { TITLE_FROM_PROMPT, titleFromMessage } from '../session-title.js';
import type { Store } from '../store.js';
import type { TimelineService } from '../timeline/service.js';
import { booleanArg, intArg, stringArg, waitArg } from './arguments.js';
import { DeliveryCoordinator, type ForegroundLease } from './delivery.js';
import { AgentDirectory, agentValue, bounded, memberValue, modelSelection, parseMemberValue } from './directory.js';
import { CallResults, runOf, type TurnResult } from './results.js';
import { ACTIVE_SESSION_STATES, endedRun, isCancelledRun, isTerminalCallState, receivedRun, resultReady, runningRun, steerFallbackRun, steerRun, uncertainRun } from './state.js';
import { executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';
import type { ScreenProgress, ScreenProgressInput } from '../assistant-capability.js';
import { advanceScreen, screenBrief, screenCheckpoint, screenProgress } from './screen-progress.js';
import { AgentCallStore, type CallTurnRow } from './store.js';

/*
 * One conversation's Agent calling another (docs/AGENT-CALLS.md). The called Agent is a real conversation of this
 * server (`origin.kind: 'call'`); this service owns authorization, admission, foreground waiting and stop control,
 * delegating result delivery, T7/T8 recovery and user-continuation adoption to `DeliveryCoordinator`.
 */

export type AgentCallSteerAttempt =
  | { status: 'steered'; run: Run }
  | { status: 'queued'; run: Run }
  | { status: 'failed'; run: Run }
  | { status: 'unavailable'; reason: 'unsupported' | 'waiting' | 'no_active_turn' };

export interface AgentCallDeps {
  store: Store;
  timeline: Pick<TimelineService, 'ready' | 'outline' | 'page' | 'turnText'> & Partial<Pick<TimelineService, 'runTurn'>>;
  orchestration: {
    start(body: NativeSessionRequest, text: string, origin: { kind: 'call'; sessionId: string; runId?: string }, ids: { sessionId: string; commandId: string }, options?: { titleSource?: SessionTitleSource; screenDevice?: string; beforeLaunch?: () => void }): Promise<{ id: string }>;
    message(sessionId: string, text: string, commandId: string): Run;
    steer?(sessionId: string, text: string, commandId: string): Promise<AgentCallSteerAttempt>;
  };
  /** Team members registry (docs/TEAM.md): resolves `@member` and `member/<id>` targets. */
  team?: () => {
    list(options?: { includeArchived?: boolean }): AgentMember[];
    find(id: string): AgentMember | undefined;
    resolveFor?(project: Pick<Project, 'id' | 'system' | 'agentMemberId'>, session?: Pick<Session, 'agentMemberId'>): AgentMember | undefined;
  } | undefined;
  /** Agents a conversation can be opened on, with their providers. */
  agents(): Promise<NativeBackendCatalogEntry[]>;
  capabilities(backendId: NativeBackendId, profileId?: string): Promise<NativeBackendCapabilities | undefined>;
  callerMcpTimeoutSeconds?(backendId: NativeBackendId): number | undefined;
  /** One provider's models as the composer's model menu lists them for the project. */
  catalog(backendId: NativeBackendId, profileId: string, projectId: string): Promise<NativeBackendCatalogEntry>;
  /** The account's quota and each model's load, as the model menu shows them. */
  usage(backendId: NativeBackendId, profileId: string, projectId: string): Promise<NativeBackendUsage | undefined>;
  /** A worktree cut from the project's `HEAD`, as an isolated fork gets. */
  worktree(projectId: string): Promise<Project>;
  cancel(sessionId: string, runId: string): void;
  interruptRun(sessionId: string, runId: string): Promise<void>;
  notify(input: { sessionId: string; title?: string; body: string; senderName?: string; key?: string; kind?: 'message' | 'waiting' }): void;
  resolveNotice?(key: string): void;
  pruneNotices?(predicate: (notice: RiffetNotice) => boolean): void;
  /** The name an Agent is shown by. */
  label(backendId: NativeBackendId): string;
  /** Whether a backend is the workbench's direct model-chat runner, which is not an callable Agent. */
  isModelChat(backendId: NativeBackendId | undefined): boolean;
  log?(message: string, fields: Record<string, unknown>): void;
}

type Settled = 'ended' | 'input' | 'timeout' | 'disconnected' | 'superseded' | 'aborted';

export class AgentCallService {
  private readonly calls: AgentCallStore;
  private readonly directory: AgentDirectory;
  private readonly results: CallResults;
  private readonly delivery: DeliveryCoordinator;
  private readonly off: Array<() => void> = [];
  /** Only held until orchestration returns and the new first turn is recorded. */
  private readonly openingScreens = new Map<string, { sessionId: string; progress?: ScreenProgress }>();
  /** In-flight stops keyed by the concrete run id being stopped. */
  private readonly stopping = new Map<string, Promise<TurnResult>>();
  /**
   * Recent MCP disconnects while the caller's turn still looked active: if the caller's turn flips to
   * cancelled within `AGENT_CALL_BUDGET.abortGraceMs`, propagate the stop to the child turn.
   */
  private readonly recentDisconnects = new Map<string, { callerRunId: string; at: number }>();
  private readonly listeners = new Set<(callerSessionId: string) => void>();

  constructor(private readonly deps: AgentCallDeps) {
    this.calls = new AgentCallStore(deps.store.db);
    this.directory = new AgentDirectory(deps);
    this.results = new CallResults(deps);
    this.delivery = new DeliveryCoordinator({
      deps,
      calls: this.calls,
      results: this.results,
      isStopping: runId => this.stopping.has(runId),
      isCallerActive: sessionId => this.active(sessionId),
      callerSenderName: caller => this.callerSenderName(caller),
      onChange: callerSessionId => this.emitChange(callerSessionId),
    });
    this.off.push(
      deps.store.onRunChanged(run => {
        this.checkRecentDisconnects(run);
        this.delivery.onRunChanged(run);
        const tracked = this.calls.findByActiveRun(run.id);
        if (tracked) this.emitChange(tracked.callerSessionId);
      }),
      deps.store.onSessionState(session => {
        this.delivery.onSessionState();
        if (session.origin?.kind === 'call' && session.origin.sessionId) {
          this.emitChange(session.origin.sessionId);
        }
      }),
    );
    // A turn some caller was waiting on when the server stopped has no one waiting now: it is handed back as a message.
    this.calls.backgroundAll();
    // Recover turns whose tracked run reopened/completed while the server was down.
    this.calls.rearmReopenedOnStart();
    // Answers a stop left owed are handed back once things settle after a start.
    this.delivery.schedule();
  }

  onChange(listener: (callerSessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChange(callerSessionId: string): void {
    for (const listener of this.listeners) {
      try { listener(callerSessionId); } catch (error) {
        this.deps.log?.('agent call: change listener failed', { callerSessionId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  close(): void {
    this.delivery.close();
    this.recentDisconnects.clear();
    this.listeners.clear();
    for (const off of this.off.splice(0)) off();
  }

  /** Whether a conversation may call Agents at all: a called one may not (depth 1, §3). */
  callsAllowed(session: Session): boolean {
    return session.origin?.kind !== 'call' && !isLinkedMemberSession(session);
  }

  /** Client cards include current progress. The caller's tool list also omits server-initiated calls. */
  list(callerSessionId: string, audience: 'client' | 'caller' = 'client'): Array<AgentCall & { screenProgress?: ScreenProgress }> {
    const clientView = audience === 'client';
    const entries = this.calls.forCaller(callerSessionId).filter(entry => clientView || !entry.turns[0]?.byServer);
    const members = entries.some(entry => entry.session.agentMemberId)
      ? new Map(this.deps.team?.()?.list({ includeArchived: true }).map(member => [member.id, member.name]))
      : undefined;
    return entries.map(entry => {
      const view = this.results.view(entry, clientView, members?.get(entry.session.agentMemberId ?? ''));
      const state = entry.turns[0]?.screen;
      return !clientView && state && !state.superseded ? { ...view, screenProgress: screenProgress(state) } : view;
    });
  }

  /** Forgets the turns of deleted conversations. */
  forget(sessionIds: readonly string[]): void {
    const affected = new Set<string>();
    if (sessionIds.length) {
      const encoded = JSON.stringify(sessionIds);
      const rows = this.deps.store.db.prepare(`SELECT DISTINCT caller_session_id AS id FROM agent_call_turns
        WHERE call_id IN (SELECT value FROM json_each(?)) OR caller_session_id IN (SELECT value FROM json_each(?))`).all(encoded, encoded) as Array<{ id: string }>;
      for (const row of rows) affected.add(row.id);
    }
    this.calls.forget(sessionIds);
    this.delivery.forget(sessionIds);
    for (const callerId of affected) this.emitChange(callerId);
  }

  /**
   * The note a message's @-mentioned Agents add to what its Agent is sent (§3), after the session references'.
   * The owner's words are left as they are; the note follows them.
   */
  async render(run: Run, input: NativeRunInput): Promise<NativeRunInput> {
    const mentions = run.native?.input.agents;
    if (!mentions?.length) return input;
    let session: Session;
    try { session = this.deps.store.getSession(run.sessionId); } catch { return input; }
    if (!this.callsAllowed(session)) return input;
    const note = await this.directory.mentionNote(session, mentions);
    if (!note) return input;
    return { ...input, text: `${input.text}\n\n${note}` };
  }

  // ---- Tools ---------------------------------------------------------------------------------

  /**
   * The team members and Agents this conversation may call; with `agent`, that one member or provider in full.
   */
  async agentList(caller: Session, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.requireCaller(caller);
    const named = stringArg(args, 'agent', 300, false);
    if (args.screenCall !== undefined) {
      if (named) throw new AppError('INVALID_ARGUMENT', 'Specify screenCall or agent, not both');
      const { session, first } = this.owned(caller, stringArg(args, 'screenCall', 200, true)!);
      if (!first.screen || first.mode !== 'work') throw new AppError('CALL_NOT_FOUND', 'No bounded screen task for this call', 404);
      return { call: session.id, state: session.state, screenProgress: screenProgress(first.screen), superseded: !!first.screen.superseded };
    }
    if (named) return await this.directory.describe(caller, named);
    const { agents, note } = await this.directory.callable(caller);
    return { agents, calls: this.callsOf(caller), ...(note ? { note } : {}) };
  }

  /** What the caller's tools see: not the calls the server made on its behalf. */
  private callsOf(caller: Session) {
    return this.list(caller.id, 'caller').map(call => ({
      call: call.id,
      agent: call.memberId ? memberValue(call.memberId) : agentValue(call.backendId, call.backendProfileId),
      ...(call.memberName ? { memberName: call.memberName } : {}),
      title: call.title, mode: call.mode, state: call.state, turns: call.turns.length,
      ...(call.turns.at(-1)?.runId ? { latestRunId: call.turns.at(-1)!.runId } : {}),
      ...(call.model ? { model: call.model } : {}),
      ...(call.screenProgress && { screenProgress: call.screenProgress }),
    }));
  }

  async agentCall(caller: Session, args: Record<string, unknown>, signal?: AbortSignal): Promise<TurnResult> {
    const startedAt = Date.now();
    this.requireCaller(caller);
    const prompt = stringArg(args, 'prompt', AGENT_CALL_BUDGET.promptChars, true)!.trim();
    if (!prompt) throw new AppError('INVALID_ARGUMENT', 'prompt is required');
    const wait = waitArg(args);
    const callerRunId = this.callerRun(caller.id);
    const callId = stringArg(args, 'call', 200, false);
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before the call opened', 499);

    if (!args.screenDevice && ['screenRoundLimit', 'screenRoundStart', 'screenResumeFrom', 'screenScope'].some(k => args[k] !== undefined)) {
      throw new AppError('INVALID_ARGUMENT', 'Screen task options require screenDevice');
    }
    if (callId && args.screenDevice !== undefined) throw new AppError('INVALID_ARGUMENT', 'screenDevice is only available when opening a new call');
    const opened = callId
      ? await this.follow(caller, callId, prompt, callerRunId)
      : { turn: await this.open(caller, args, prompt, callerRunId, signal) };
    const waitMs = this.remainingWaitMs(caller, wait, startedAt);
    const result = await this.await(opened.turn, waitMs, callerRunId, signal);
    const notes: string[] = [...((opened.turn as { notes?: string[] }).notes ?? [])];
    let delivery = opened.delivery;
    let received = opened.received;
    if (opened.steerRunId) {
      const latestSteer = runOf(this.deps.store, opened.steerRunId);
      received = latestSteer ? receivedRun(latestSteer, 'agent-calls/service.steerReceived') : false;
      if (latestSteer && steerFallbackRun(latestSteer, 'agent-calls/service.steerFallback')) {
        delivery = 'queued';
        notes.push('The previous turn finished before the guidance arrived, so your message was queued as the next turn; its answer will arrive separately when it finishes.');
      } else {
        notes.push('Guidance sent into the running turn.');
      }
    } else if (delivery === 'queued') {
      notes.push('The previous turn finished before the guidance arrived, so your message was queued as the next turn.');
    }
    const mergedNote = [...notes, result.note].filter(Boolean).join(' ');
    return {
      ...result,
      ...(delivery ? { delivery } : {}),
      ...(opened.steerRunId ? { steerRunId: opened.steerRunId, received: Boolean(received) } : {}),
      ...(mergedNote ? { note: mergedNote } : {}),
    };
  }

  async agentWait(caller: Session, args: Record<string, unknown>, signal?: AbortSignal): Promise<TurnResult> {
    const startedAt = Date.now();
    this.requireCaller(caller);
    const { session } = this.owned(caller, stringArg(args, 'call', 200, true)!);
    const turn = this.calls.latestForCall(session.id);
    if (!turn) throw new AppError('CALL_NOT_FOUND', 'This call has no turn', 404);
    const wait = waitArg(args);
    const callerRunId = this.callerRun(caller.id);
    const waitMs = this.remainingWaitMs(caller, wait, startedAt);
    return await this.await(turn, waitMs, callerRunId, signal);
  }

  async agentStop(caller: Session, args: Record<string, unknown>): Promise<TurnResult> {
    this.requireCaller(caller);
    const { session } = this.owned(caller, stringArg(args, 'call', 200, true)!);
    const turn = this.calls.latestForCall(session.id);
    if (!turn) throw new AppError('CALL_NOT_FOUND', 'This call has no turn', 404);
    return await this.stop(turn, session, { abandonedByCallerTool: true });
  }

  async agentRead(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.requireCaller(caller);
    const { session } = this.owned(caller, stringArg(args, 'call', 200, true)!);
    const requestedRunId = stringArg(args, 'runId', 200, false)?.trim();
    const offset = intArg(args, 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0;
    const limit = intArg(args, 'limit', 1, AGENT_CALL_BUDGET.readMaxChars) ?? AGENT_CALL_BUDGET.readDefaultChars;
    const turn = requestedRunId ? this.calls.findForRun(session.id, requestedRunId) : this.calls.latestForCall(session.id);
    if (!turn || turn.byServer) throw new AppError('CALL_NOT_FOUND', requestedRunId ? `No turn ${requestedRunId} in call ${session.id}` : 'This call has no turn', 404);
    const targetRunId = requestedRunId || turn.activeRunId;
    const run = runOf(this.deps.store, targetRunId);
    if (!run) throw new AppError('CALL_NOT_FOUND', 'This call turn has no run record', 404);
    if (!resultReady(run)) {
      throw new AppError(
        'CALL_BUSY',
        session.state === 'waiting'
          ? 'This call is waiting for user input; agent_wait for it before reading its answer'
          : 'This call is still working; agent_wait for it before reading its answer',
        409,
      );
    }
    await this.deps.timeline.ready(session.id, 'main');
    return this.results.answerPage(session, run, turn.mode, offset, limit);
  }

  // ---- Admission & Calls ---------------------------------------------------------------------

  private ended(runId: string): boolean { const run = runOf(this.deps.store, runId); return !run || endedRun(run, 'agent-calls/service.ended'); }

  private callerWaitState(runId: string): 'active' | 'stopped' | 'ended' {
    const run = runOf(this.deps.store, runId);
    return !run ? 'ended' : !endedRun(run, 'agent-calls/service.callerWaitState') ? 'active' : isCancelledRun(run) ? 'stopped' : 'ended';
  }

  private checkRecentDisconnects(run: Run): void {
    const now = Date.now();
    for (const [turnId, entry] of this.recentDisconnects) {
      if (now - entry.at > AGENT_CALL_BUDGET.abortGraceMs) {
        this.recentDisconnects.delete(turnId);
        continue;
      }
      if (entry.callerRunId !== run.id || !isCancelledRun(run)) continue;
      this.recentDisconnects.delete(turnId);
      if (this.delivery.hasForeground(turnId)) continue;
      const turn = this.calls.get(turnId);
      if (!turn || turn.deliveredAt || turn.suppressed) continue;
      let session: Session;
      try { session = this.deps.store.getSession(turn.callId); } catch { continue; }
      void this.stop(turn, session, { abandonedByCallerTool: false }).catch(() => {
        this.calls.suppress(turn.runId, { abandonedByStop: false });
      });
    }
  }

  private stop(turn: CallTurnRow, session: Session, options: { abandonedByCallerTool: boolean }): Promise<TurnResult> {
    const freshTurn = this.calls.get(turn.runId) ?? turn;
    const targetRunId = freshTurn.activeRunId;
    const inFlight = this.stopping.get(targetRunId);
    if (inFlight) return inFlight;
    // A background answer may settle before the provider acknowledges Stop. Let this request take
    // the result once it finishes, or resume normal delivery if it fails.
    const task = Promise.resolve().then(async () => {
      const run = runOf(this.deps.store, targetRunId);
      if (!run || resultReady(run)) {
        const result = await this.await(freshTurn, 0, undefined);
        if (options.abandonedByCallerTool && result.state !== 'completed') {
          this.calls.suppress(freshTurn.runId, {
            abandonedByStop: true,
            ...(isTerminalCallState(result.state) ? { state: result.state } : {}),
            deliveredRunId: targetRunId,
          });
        }
        return result;
      }
      const unconfirmed = () => new AppError('NATIVE_STOP_UNCONFIRMED', 'The call has not confirmed that it stopped', 409);
      const life = lifecycleOf(run);
      const lifeExecution = life && executionOfLifecycle(life);
      if (life ? life.ingress.kind === 'unconfirmed_blocking'
        || (lifeExecution?.kind === 'unresolved' && lifeExecution.cause === 'runtime_lost') : run.state === 'interrupted') throw unconfirmed();
      const delivery = run.native?.delivery;
      try {
        if (life ? life.ingress.kind === 'queued' || life.ingress.kind === 'preparing' : delivery === 'queued' || delivery === 'preparing') this.deps.cancel(freshTurn.callId, run.id);
        else await this.deps.interruptRun(freshTurn.callId, run.id);
      } catch (error) {
        // The named task may finish while the dispatcher waits for the session lock.
        if (!(error instanceof AppError && error.code === 'NATIVE_STOP_TARGET_CHANGED' && this.ended(run.id))) throw error;
      }
      const latest = runOf(this.deps.store, run.id);
      if (latest && !resultReady(latest)) throw unconfirmed();
      await this.deps.timeline.ready(session.id, 'main');
      const result = this.results.result(freshTurn, session);
      if (!result || !isTerminalCallState(result.state)) throw unconfirmed();
      const now = new Date().toISOString();
      const recorded = this.calls.recordDelivery(freshTurn.runId, {
        state: result.state,
        deliveredRunId: run.id,
        at: now,
        incrementRevision: true,
        abandonedByStop: options.abandonedByCallerTool,
        suppress: true,
      });
      if (!recorded) {
        this.calls.suppress(freshTurn.runId, {
          abandonedByStop: options.abandonedByCallerTool,
          state: result.state,
          deliveredRunId: run.id,
          at: now,
        });
      }
      this.emitChange(freshTurn.callerSessionId);
      return result;
    }).finally(() => {
      this.stopping.delete(targetRunId);
      this.delivery.schedule();
    });
    this.stopping.set(targetRunId, task);
    return task;
  }

  private requireCaller(caller: Session): void {
    if (!this.callsAllowed(caller)) throw new AppError('TOOL_NOT_AVAILABLE', 'A called conversation cannot call other Agents', 403);
  }

  /**
   * The caller's own turn the tool call came from: its active foreground run, including runs still awaiting
   * their echo receipt (`input_sent`/`dispatching`) when a fast CLI invokes MCP before receipt settles.
   */
  private callerRun(sessionId: string): string | undefined {
    const runs = this.deps.store.listActiveRuns(sessionId);
    const running = runs.find(run => runningRun(run, 'agent-calls/service.callerRun') && !steerRun(run, 'agent-calls/service.callerRun.steer')) ?? runs.find(run => runningRun(run, 'agent-calls/service.callerRun'));
    if (running) return running.id;
    const inFlight = (run: Run) => {
      const legacy = ['observed', 'input_sent', 'dispatching'].includes(run.native?.delivery ?? '');
      const life = lifecycleOf(run);
      return life ? life.ingress.kind === 'fenced' || life.ingress.kind === 'delivered' : legacy;
    };
    return (runs.find(run => inFlight(run) && !steerRun(run, 'agent-calls/service.callerRun.inFlightSteer')) ?? runs.find(inFlight))?.id;
  }

  private callerSenderName(caller: Session): string | undefined {
    const member = this.directory.callerMember(caller);
    if (member?.name) return member.name;
    const title = (caller.displayTitle ?? caller.title).trim();
    return title || undefined;
  }

  canDelegateScreen(caller: Session, id: string, open = false): boolean {
    return !caller.archivedAt && !isPublicSession(caller) && !caller.agentMemberId &&
      (!caller.origin || caller.origin.kind === 'fork' || caller.origin.kind === 'handoff' || caller.origin.kind === 'attempt') &&
      caller.toolGroups?.includes(`device:${id}`) === true && caller.toolGroups.includes(`share-screen:${id}`) &&
      (!open || caller.toolGroups.includes(`share-open:${id}`));
  }

  /** A scoped screen grant belongs to the original work turn, never to a follow-up or fork. */
  delegatedScreen(session: Session, listing = false): string | undefined {
    if (session.archivedAt || session.origin?.kind !== 'call' || !session.origin.sessionId || session.origin.groupId) return;
    const id = session.toolGroups?.find(group => group.startsWith('call-screen:'))?.slice('call-screen:'.length);
    if (!id) return;
    const first = this.calls.firstForCall(session.id);
    // The CLI can request its schema while start() is returning. Execution always needs the recorded turn.
    const opening = this.openingScreens.get(id);
    if (!first && (!listing || opening?.sessionId !== session.id)) return;
    if (first && (first.byServer || first.mode !== 'work' || first.callerSessionId !== session.origin.sessionId ||
        first.screen?.superseded || first.abandonedByStop || this.stopping.has(first.runId) || this.ended(first.runId))) return;
    let owner: Session;
    try { owner = this.deps.store.getSession(session.origin.sessionId); } catch { return; }
    return this.canDelegateScreen(owner, id, !!(first ? first.screen : opening?.progress)?.scope?.open) ? id : undefined;
  }

  checkScreenProgress(session: Session, input: ScreenProgressInput): ScreenProgress | undefined {
    const first = this.calls.firstForCall(session.id);
    if (!first && !Object.keys(input).length) {
      const id = this.delegatedScreen(session, true);
      return id ? this.openingScreens.get(id)?.progress : undefined;
    }
    if (!first?.screen) {
      if (input.open || input.completedRounds !== undefined || input.currentRound !== undefined || input.settledRound !== undefined) {
        throw new AppError('INVALID_ARGUMENT', 'This call has no round limit');
      }
      return;
    }
    if (!this.delegatedScreen(this.deps.store.getSession(session.id))) throw new AppError('DEVICE_NOT_ALLOWED', 'Screen grant ended', 403);
    const next = advanceScreen(first.screen, input);
    // Preserve the latest observed boundary even if the associated tap is refused.
    if (next.currentRound !== first.screen.currentRound || next.settledRound !== first.screen.settledRound ||
        next.opening !== first.screen.opening || next.navigating !== first.screen.navigating) this.calls.saveScreen(first.runId, next);
    const progress = screenProgress(next);
    if (input.tap && !input.exitOnly) {
      if (progress.exitOnly) throw new AppError('DEVICE_NOT_ALLOWED', 'Round limit reached. Only observe or use a verified exit.', 403);
      if (input.currentRound && next.settledRound === input.currentRound) {
        throw new AppError('DEVICE_NOT_ALLOWED', 'This round has settled. Observe the next round or use a verified exit.', 403);
      }
    }
    return progress;
  }

  private screenSource(caller: Session, callId: string, device: string) {
    const { first, session } = this.owned(caller, callId);
    if (first.mode !== 'work' || !first.screen || first.screen.superseded || !session.toolGroups?.includes(`call-screen:${device}`)) {
      throw new AppError('DEVICE_NOT_ALLOWED', 'Resume the latest bounded work call for this screen', 403);
    }
    const run = runOf(this.deps.store, first.runId);
    if (!run || !endedRun(run, 'agent-calls/service.screenSource') || this.stopping.has(first.runId) || this.unfinishedRuns(callId).length) {
      throw new AppError('CALL_BUSY', 'The previous screen task must finish before resuming', 409);
    }
    return { runId: first.runId, screen: first.screen };
  }

  /**
   * Capabilities a provider `work` call inherits from its caller: keeps the caller's selected
   * tool groups (devices, remote servers, plugins, etc.) except loop/delegation-only groups.
   * Read-only consultations, shared chats, archived callers, and bounded `screenDevice` calls do not inherit.
   */
  private inheritedToolGroups(caller: Session, mode: AgentCallMode, screenDevice: string | undefined): ToolGroupId[] | undefined {
    if (mode !== 'work' || screenDevice || caller.archivedAt || isPublicSession(caller)) return undefined;
    const inherited = (caller.toolGroups ?? []).filter(group =>
      group !== AGENT_CALL_TOOL_GROUP && !isScreenDelegationGroup(group));
    return inherited.length ? inherited : undefined;
  }

  private async open(caller: Session, args: Record<string, unknown>, prompt: string, callerRunId: string | undefined, signal?: AbortSignal): Promise<CallTurnRow & { notes?: string[] }> {
    const value = stringArg(args, 'agent', 300, true)!;
    const modeArg = args.mode ?? 'consult';
    if (modeArg !== 'consult' && modeArg !== 'work') throw new AppError('INVALID_ARGUMENT', 'mode must be consult or work');
    const mode: AgentCallMode = modeArg;
    const worktree = booleanArg(args, 'worktree');
    if (worktree && mode !== 'work') throw new AppError('INVALID_ARGUMENT', 'worktree is only used with mode "work"');
    const memberId = parseMemberValue(value);
    const screenDevice = stringArg(args, 'screenDevice', 100, false);
    if (args.screenDevice !== undefined && (!screenDevice || memberId || mode !== 'work' || !this.canDelegateScreen(caller, screenDevice))) {
      throw new AppError('DEVICE_NOT_ALLOWED', 'A provider work call requires the owner to enable screen delegation for this device', 403);
    }
    if (memberId) return await this.openMember(caller, memberId, mode, worktree, prompt, callerRunId, signal);
    const resume = stringArg(args, 'screenResumeFrom', 200, args.screenResumeFrom !== undefined);
    const previous = resume && screenDevice ? this.screenSource(caller, resume, screenDevice) : undefined;
    const screen = screenCheckpoint(args, previous?.screen);
    if (screen?.scope?.open && (!screenDevice || !this.canDelegateScreen(caller, screenDevice, true))) {
      throw new AppError('DEVICE_NOT_ALLOWED', 'A starting destination requires the owner’s separate launch grant', 403);
    }
    const { entry, profile, pin } = await this.directory.target(caller, value);
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before the call opened', 499);
    const profileId = profile.id;
    const [catalog, usage] = await Promise.all([
      bounded(this.deps.catalog(entry.backendId, profileId, caller.projectId)),
      bounded(this.deps.usage(entry.backendId, profileId, caller.projectId)),
    ]);
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before the call opened', 499);
    const { model, note } = modelSelection(args, entry, catalog, pin);
    const limited = usage?.account?.limitReached ? `${entry.label} on ${profile.name} has reached its account's usage limit; the turn may fail. agent_list names other providers.` : undefined;
    let approval: string | undefined;
    let project = this.deps.store.getProject(caller.projectId);
    if (mode === 'consult') {
      approval = (await this.deps.capabilities(entry.backendId, profileId).catch(() => undefined))?.consultPermission;
    } else if (worktree) {
      if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before creating the worktree', 499);
      project = await this.deps.worktree(project.id);
    }
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before starting the call', 499);
    const title = titleFromMessage(prompt) || entry.label;
    const sessionId = randomUUID(), commandId = `call-open-${randomUUID()}`;
    const brief = this.brief(caller, mode, project, prompt, undefined, worktree);
    const text = screenDevice ? `[Riffet] ${screenBrief(screen)}\n\n${brief}` : brief;
    const toolGroups = this.inheritedToolGroups(caller, mode, screenDevice);
    const beforeLaunch = () => {
      if (!screenDevice || !this.canDelegateScreen(this.deps.store.getSession(caller.id), screenDevice, !!screen?.scope?.open)) {
        throw new AppError('DEVICE_NOT_ALLOWED', 'Screen delegation was revoked', 403);
      }
      if (resume) this.screenSource(caller, resume, screenDevice);
    };
    if (screenDevice) {
      beforeLaunch();
      // Revoking the parent's share pauses access. Re-enabling it cannot create a second operator.
      const busy = this.openingScreens.has(screenDevice) || this.deps.store.listActiveRuns().some(run => {
        const child = this.deps.store.getSession(run.sessionId);
        if (!child.toolGroups?.includes(`call-screen:${screenDevice}`)) return false;
        const first = this.calls.firstForCall(child.id);
        return first && !this.ended(first.runId);
      });
      if (busy) throw new AppError('CALL_BUSY', 'The delegated screen is already in use', 409);
      this.openingScreens.set(screenDevice, { sessionId, ...(screen && { progress: screenProgress(screen) }) });
    }
    let session: { id: string };
    try {
      session = await this.deps.orchestration.start({
        projectId: project.id, title, backendId: entry.backendId, backendProfileId: profileId,
        agentMemberId: null,
        ...(model ? { model } : {}), ...(approval ? { approval } : {}), ...(toolGroups ? { toolGroups } : {}),
      }, text, { kind: 'call', sessionId: caller.id, ...(callerRunId ? { runId: callerRunId } : {}) }, { sessionId, commandId }, { titleSource: TITLE_FROM_PROMPT, ...(screenDevice ? { screenDevice, beforeLaunch } : {}) });
    } finally {
      if (screenDevice) this.openingScreens.delete(screenDevice);
    }
    const run = this.deps.store.listRuns(session.id)[0];
    if (!run) throw new AppError('CALL_FAILED', 'The called conversation did not take its first message', 500);
    this.deps.store.transaction(() => {
      if (resume && screenDevice && previous) {
        const source = this.screenSource(caller, resume, screenDevice);
        if (JSON.stringify(source.screen) !== JSON.stringify(previous.screen)) throw new AppError('CALL_BUSY', 'The previous screen task changed', 409);
        this.calls.saveScreen(source.runId, { ...source.screen, superseded: true });
      }
      this.calls.insert({ runId: run.id, callId: session.id, callerSessionId: caller.id, ...(callerRunId ? { callerRunId } : {}), prompt, mode, screen, createdAt: run.createdAt });
    });
    this.emitChange(caller.id);
    const notes = [note, limited].filter((item): item is string => Boolean(item));
    return { ...this.calls.get(run.id)!, ...(notes.length ? { notes } : {}) };
  }

  private async openMember(caller: Session, memberId: string, mode: AgentCallMode, worktree: boolean, prompt: string, callerRunId: string | undefined, signal?: AbortSignal): Promise<CallTurnRow & { notes?: string[] }> {
    // A member answers with what it remembers of the owner; from a shared chat that would reach other people.
    if (isPublicSession(caller)) throw new AppError('MEMBER_CALL_FORBIDDEN', 'Team members cannot be called from a shared chat', 403);
    const member = this.directory.authorizedMember(caller, memberId);
    const resolved = this.directory.resolveMemberTarget(member, await this.deps.agents());
    if (!resolved) throw new AppError('AGENT_UNAVAILABLE', `No supported Agent backend is available for ${member.name}`, 409);
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before the call opened', 499);
    const { entry, profile, model } = resolved;
    const capabilities = await this.deps.capabilities(entry.backendId, profile.id);
    if (!capabilities || !isStandingMemberBackend({ backendId: entry.backendId, capabilities })) {
      throw new AppError('ASSISTANT_BACKEND_UNSUPPORTED', 'The selected Agent profile does not support team member isolation.', 409);
    }
    let project: Project;
    let approval: string | undefined;
    const supportedMemberApproval = member.target?.permissionMode
      && (!member.target.backendId || member.target.backendId === entry.backendId)
      && capabilities.supportsPermissionSelection
      && capabilities.permissions.some(item => item.id === member.target?.permissionMode)
      ? member.target.permissionMode
      : undefined;
    if (member.scope.kind === 'project') {
      const boundIds = member.scope.projectIds ?? [];
      const callerMatchesBound = boundIds.includes(caller.projectId)
        || this.deps.store.originChain(caller.projectId).some(id => boundIds.includes(id));
      const targetProjectId = callerMatchesBound
        ? caller.projectId
        : boundIds[0] ?? member.projectId;
      project = this.deps.store.getProject(targetProjectId);
      if (mode === 'work') {
        if (!member.capabilities.workspace) {
          throw new AppError('WORKSPACE_DISABLED', `${member.name} does not have workspace write permission; call with mode "consult"`, 403);
        }
        approval = supportedMemberApproval;
        if (worktree) {
          if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before creating the worktree', 499);
          project = await this.deps.worktree(project.id);
        }
      } else {
        approval = capabilities.consultPermission ?? supportedMemberApproval;
      }
    } else {
      if (worktree) throw new AppError('INVALID_ARGUMENT', 'worktree is only used with project-scoped calls');
      project = this.deps.store.getProject(member.projectId);
      approval = mode === 'consult'
        ? (capabilities.consultPermission ?? supportedMemberApproval)
        : supportedMemberApproval;
    }
    if (signal?.aborted) throw new AppError('CALL_ABORTED', 'The request was cancelled before starting the call', 499);
    const title = titleFromMessage(prompt) || member.name;
    const sessionId = randomUUID(), commandId = `call-open-${randomUUID()}`;
    const text = this.brief(caller, mode, project, prompt, member, worktree);
    const session = await this.deps.orchestration.start({
      projectId: project.id, title, backendId: entry.backendId, backendProfileId: profile.id,
      agentMemberId: member.id,
      ...(model ? { model } : {}), ...(approval ? { approval } : {}),
    }, text, { kind: 'call', sessionId: caller.id, ...(callerRunId ? { runId: callerRunId } : {}) }, { sessionId, commandId }, { titleSource: TITLE_FROM_PROMPT });
    const run = this.deps.store.listRuns(session.id)[0];
    if (!run) throw new AppError('CALL_FAILED', 'The called conversation did not take its first message', 500);
    this.calls.insert({ runId: run.id, callId: session.id, callerSessionId: caller.id, ...(callerRunId ? { callerRunId } : {}), prompt, mode, createdAt: run.createdAt });
    this.emitChange(caller.id);
    return { ...this.calls.get(run.id)! };
  }

  private async follow(caller: Session, callId: string, prompt: string, callerRunId: string | undefined): Promise<{
    turn: CallTurnRow;
    delivery?: 'steered' | 'queued';
    steerRunId?: string;
    received?: boolean;
  }> {
    const { session, first } = this.owned(caller, callId);
    const unfinished = this.unfinishedRuns(session.id);
    if (ACTIVE_SESSION_STATES.has(session.state) || unfinished.length > 0) {
      const last = this.calls.latestForCall(session.id);
      if (unfinished.some(run => uncertainRun(run, 'agent-calls/service.followUpBusy'))) {
        throw new AppError('CALL_BUSY', 'This conversation has an unconfirmed message; check its delivery status or start a new call', 409);
      }
      if (session.state === 'waiting') {
        throw new AppError(
          'CALL_BUSY',
          last && !this.ended(last.activeRunId)
            ? 'This call is waiting for user input; ask the user to respond in its conversation or agent_stop it first'
            : 'This conversation is waiting for user input; wait for it to settle or start a new call',
          409,
        );
      }
      if (!last || this.ended(last.activeRunId)) {
        throw new AppError(
          'CALL_BUSY',
          unfinished.length > 0
            ? 'This conversation is busy with another run; wait for it to finish or start a new call'
            : 'This conversation is busy; wait for it to become idle or start a new call',
          409,
        );
      }
      const steered = await this.steerRunning(session, first, last, prompt, callerRunId);
      if (steered) return steered;
      // The running turn finished while checking steer capability and the conversation is now idle: fall through to a normal follow-up.
    }
    const run = this.deps.orchestration.message(session.id, prompt, `call-follow-${randomUUID()}`);
    return { turn: this.recordFollowUp(first, run, prompt, callerRunId) };
  }

  private async steerRunning(
    session: Session,
    first: CallTurnRow,
    last: CallTurnRow,
    prompt: string,
    callerRunId: string | undefined,
  ): Promise<{ turn: CallTurnRow; delivery: 'steered' | 'queued'; steerRunId?: string; received?: boolean } | undefined> {
    const agent = this.results.agentName(session);
    if (!this.deps.orchestration.steer) {
      throw new AppError('CALL_BUSY', `This call is still working and ${agent} does not support steering a running turn; agent_wait for it to finish or agent_stop it first`, 409);
    }
    const attempt = await this.deps.orchestration.steer(session.id, prompt, `call-follow-steer-${randomUUID()}`);
    if (attempt.status === 'steered') {
      return {
        turn: this.calls.get(last.runId) ?? last,
        delivery: 'steered',
        steerRunId: attempt.run.id,
        received: receivedRun(attempt.run, 'agent-calls/service.steerAttemptReceived'),
      };
    }
    if (attempt.status === 'queued') {
      return { turn: this.recordFollowUp(first, attempt.run, prompt, callerRunId), delivery: 'queued' };
    }
    if (attempt.status === 'failed') {
      throw new AppError('STEER_FAILED', attempt.run.error ?? 'The running call rejected the steer message; agent_wait for it or agent_stop it first', 409);
    }
    if (attempt.reason === 'waiting') {
      throw new AppError('CALL_BUSY', 'This call is waiting for user input; ask the user to respond in its conversation or agent_stop it first', 409);
    }
    if (attempt.reason === 'unsupported') {
      throw new AppError('CALL_BUSY', `This call is still working and ${agent} does not support steering a running turn; agent_wait for it to finish or agent_stop it first`, 409);
    }
    const freshSession = this.deps.store.getSession(session.id);
    if (!ACTIVE_SESSION_STATES.has(freshSession.state) && this.unfinishedRuns(session.id).length === 0) {
      return undefined;
    }
    throw new AppError('CALL_BUSY', 'This call is still starting its turn and cannot be steered yet; retry shortly, agent_wait for it, or agent_stop it first', 409);
  }

  private recordFollowUp(first: CallTurnRow, run: Run, prompt: string, callerRunId: string | undefined): CallTurnRow {
    const { callId, callerSessionId, mode } = first;
    this.calls.insert({ runId: run.id, callId, callerSessionId, ...(callerRunId ? { callerRunId } : {}), prompt, mode, createdAt: run.createdAt });
    this.emitChange(callerSessionId);
    return this.calls.get(run.id)!;
  }

  /** Minimal runtime facts prepended to a call's first message only when the callee cannot infer them. */
  private brief(caller: Session, mode: AgentCallMode, project: Project, prompt: string, targetMember?: AgentMember, usedWorktree = false): string {
    const facts: string[] = [];
    if (targetMember) {
      const title = (caller.displayTitle ?? caller.title).replace(/[\r\n]/g, ' ').replace(/"/g, "'");
      const fromMember = this.directory.callerMember(caller);
      const who = fromMember ? `team member "${fromMember.name.replace(/[\r\n]/g, ' ').replace(/"/g, "'")}"` : `session "${title}"`;
      facts.push(`Authorized call from ${who}.`);
    }
    if (mode === 'consult') {
      facts.push('Read-only consultation; do not modify files.');
    } else if (usedWorktree) {
      const branch = project.worktree?.branch ? ` (branch ${project.worktree.branch})` : '';
      facts.push(`Running in an isolated worktree${branch}, without the caller's uncommitted changes.`);
    }
    if (!facts.length) return prompt;
    return `[Riffet Call] ${facts.join(' ')}\n\n${prompt}`;
  }

  /**
   * A read-only consultation the server opens on a conversation's behalf, such as a task's 核验 (docs/TASK-BOARD.md §6.1).
   * It is listed among that conversation's calls like any other, but its answer is never handed back to it: the turn is
   * marked delivered as it is recorded. The owner's mentions and 调用其他 Agent do not apply; the server chose the Agent.
   */
  async consultFor(callerSessionId: string, target: { backendId: NativeBackendId; profileId?: string; model?: string }, prompt: string, text: string, beforeStart?: (sessionId: string) => void): Promise<{ sessionId: string; runId: string }> {
    const caller = this.deps.store.getSession(callerSessionId);
    const entry = (await this.deps.agents()).find(item => item.backendId === target.backendId);
    if (!entry) throw new AppError('AGENT_UNAVAILABLE', `${target.backendId} is not available`, 409);
    const profile = entry.profiles.find(item => item.id === target.profileId) ?? entry.profiles.find(item => item.isDefault) ?? entry.profiles[0];
    if (!profile) throw new AppError('AGENT_UNAVAILABLE', `${entry.label} has no provider`, 409);
    const approval = (await this.deps.capabilities(entry.backendId, profile.id).catch(() => undefined))?.consultPermission;
    if (!approval) throw new AppError('CONSULT_UNAVAILABLE', `${entry.label} cannot be consulted read-only`, 409);
    const model = profile.id === target.profileId || !target.profileId ? target.model : undefined;
    const sessionId = randomUUID(), commandId = randomUUID();
    beforeStart?.(sessionId);
    const session = await this.deps.orchestration.start({
      projectId: caller.projectId, title: titleFromMessage(prompt) || entry.label, backendId: entry.backendId, backendProfileId: profile.id,
      ...(model ? { model } : {}), approval,
    }, text, { kind: 'call', sessionId: caller.id }, { sessionId, commandId }, { titleSource: TITLE_FROM_PROMPT });
    const run = this.deps.store.listRuns(session.id)[0];
    if (!run) throw new AppError('CALL_FAILED', 'The called conversation did not take its first message', 500);
    this.calls.insert({ runId: run.id, callId: session.id, callerSessionId: caller.id, prompt, mode: 'consult', createdAt: run.createdAt, byServer: true });
    this.calls.markServerCheckClosed(run.id, run.createdAt);
    this.emitChange(caller.id);
    return { sessionId: session.id, runId: run.id };
  }

  workflowTarget(projectId: string, step: WorkflowStep, attempt: WorkflowAttempt) {
    return workflowTarget(this.deps, this.directory, projectId, step, attempt);
  }

  /** The answer of a turn of a called conversation, once it has ended. */
  async answerOf(sessionId: string, runId: string): Promise<string> {
    await this.deps.timeline.ready(sessionId, 'main');
    return this.results.answer(sessionId, runId);
  }

  /** A called conversation of this caller. */
  private owned(caller: Session, callId: string): { session: Session; first: CallTurnRow } {
    let session: Session;
    try { session = this.deps.store.getSession(callId); } catch { throw new AppError('CALL_NOT_FOUND', `No call ${callId}`, 404); }
    const first = this.calls.firstForCall(callId);
    if (session.origin?.kind !== 'call' || session.origin.sessionId !== caller.id || session.origin.groupId
      || !first || first.byServer || first.callerSessionId !== caller.id) {
      throw new AppError('CALL_NOT_FOUND', `No call ${callId} from this conversation`, 404);
    }
    if (session.archivedAt) throw new AppError('CALL_NOT_FOUND', 'That call\'s conversation is archived', 404);
    return { session, first };
  }

  private unfinishedRuns(sessionId: string): Run[] { return this.deps.store.listActiveRuns(sessionId); }

  private active(sessionId: string): boolean {
    let session: Session;
    try { session = this.deps.store.getSession(sessionId); } catch { return false; }
    return ACTIVE_SESSION_STATES.has(session.state) || this.unfinishedRuns(sessionId).length > 0;
  }

  // ---- Waiting -------------------------------------------------------------------------------

  private remainingWaitMs(caller: Session, wait: number, startedAt: number): number {
    const clientTimeout = (caller.backendId ? this.deps.callerMcpTimeoutSeconds?.(caller.backendId) : undefined)
      ?? AGENT_CALL_BUDGET.mcpToolTimeoutDefaultSeconds;
    const capSeconds = Math.min(
      AGENT_CALL_BUDGET.waitMaxSeconds,
      Math.max(0, clientTimeout - AGENT_CALL_BUDGET.waitClientMarginSeconds),
    );
    return Math.max(0, Math.min(wait * 1000, startedAt + capSeconds * 1000 - Date.now()));
  }

  private async await(turn: CallTurnRow, waitMs: number, waitingRunId: string | undefined, signal?: AbortSignal): Promise<TurnResult> {
    this.recentDisconnects.delete(turn.runId);
    const { outcome, lease } = await this.settle(turn, waitMs, waitingRunId, signal);
    const session = this.deps.store.getSession(turn.callId);
    const agent = this.results.agentName(session);
    const model = session.model ? { model: session.model } : {};

    if (outcome === 'aborted') {
      this.delivery.releaseForeground(lease);
      // The caller's turn was stopped while it waited: the turn it was waiting for stops with it.
      // If stop fails to confirm, suppress background delivery so the stopped caller is not woken up later.
      try { return await this.stop(turn, session, { abandonedByCallerTool: false }); }
      catch (error) {
        this.calls.suppress(turn.runId, { abandonedByStop: false });
        this.delivery.schedule();
        throw error;
      }
    }

    if (outcome === 'ended') {
      // Keep the foreground lease while reading timeline so background delivery cannot race this read.
      try {
        await this.deps.timeline.ready(session.id, 'main');
        const freshTurn = this.calls.get(turn.runId) ?? turn;
        const result = this.results.result(freshTurn, session);
        // The transport can disconnect while the timeline is being read.
        if (result && isTerminalCallState(result.state) && !signal?.aborted) {
          const first = this.calls.recordDelivery(freshTurn.runId, {
            state: result.state,
            deliveredRunId: freshTurn.activeRunId,
            at: new Date().toISOString(),
            incrementRevision: true,
          });
          // Taken after it was handed back as a message: the same answer, said so it is not read as a second one.
          if (first) this.emitChange(freshTurn.callerSessionId);
          const latest = this.calls.get(freshTurn.runId) ?? freshTurn;
          return first || !latest.background ? result : { ...result, note: [result.note, 'This answer was already sent to you as a message.'].filter(Boolean).join(' ') };
        }
      } catch (error) {
        this.calls.background(turn.runId);
        this.delivery.schedule();
        throw error;
      } finally {
        this.delivery.releaseForeground(lease);
      }
    } else {
      this.delivery.releaseForeground(lease);
    }

    if (outcome === 'disconnected' && signal?.aborted && waitingRunId && this.callerWaitState(waitingRunId) === 'active') {
      this.recentDisconnects.set(turn.runId, { callerRunId: waitingRunId, at: Date.now() });
    }
    if (outcome !== 'superseded') {
      this.calls.background(turn.runId);
      this.delivery.schedule();
    }
    const state: AgentCallState = outcome === 'input' ? 'input-required' : 'working';
    const current = runOf(this.deps.store, this.calls.get(turn.runId)?.activeRunId ?? turn.activeRunId);
    const progress = state === 'input-required' ? `${agent} is waiting for user input in its conversation`
      : current && lifecycleOf(current)?.ingress.kind === 'queued' ? 'Queued' : 'Still working';
    return {
      call: turn.callId, agent, ...model, state,
      note: `${progress}. The answer will arrive as a message when finished, or call agent_wait.`,
    };
  }

  /** `waitingRunId` is the caller's turn that waits: stopped (Esc leaves the CLI and its tool call running), the wait ends as `aborted`. */
  private settle(turn: CallTurnRow, ms: number, waitingRunId: string | undefined, signal?: AbortSignal): Promise<{ outcome: Settled; lease: ForegroundLease }> {
    const { store } = this.deps;
    return new Promise(resolve => {
      let done = false;
      let lease!: ForegroundLease;
      const finish = (outcome: Settled) => {
        if (done) return;
        done = true; clearTimeout(timer); offRun(); offState(); signal?.removeEventListener('abort', onAbort);
        resolve({ outcome, lease });
      };
      const supersede = () => finish('superseded');
      const check = () => {
        if (done) return;
        if (waitingRunId) {
          const state = this.callerWaitState(waitingRunId);
          if (state === 'stopped') { finish('aborted'); return; }
          if (state === 'ended') { finish('disconnected'); return; }
        }
        const run = runOf(this.deps.store, this.calls.get(turn.runId)?.activeRunId ?? turn.activeRunId);
        if (!run || resultReady(run)) { finish('ended'); return; }
        try { if (store.getSession(turn.callId).state === 'waiting') finish('input'); } catch { finish('ended'); }
      };
      const onAbort = () => finish(waitingRunId && this.callerWaitState(waitingRunId) === 'stopped' ? 'aborted' : 'disconnected');
      lease = this.delivery.acquireForeground(turn.runId, supersede);
      const timer = setTimeout(() => finish('timeout'), ms);
      const offRun = store.onRunChanged(run => {
        if (run.sessionId === turn.callId || run.id === waitingRunId) setImmediate(check);
      });
      const offState = store.onSessionState(session => { if (session.id === turn.callId) setImmediate(check); });
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
    });
  }
}
