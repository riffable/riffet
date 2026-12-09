import { randomUUID } from 'node:crypto';
import { isPublicSession } from '../session-audience.js';
import {
  AGENT_CALL_BUDGET, isStandingMemberBackend,
  type AgentCall, type AgentCallMode, type AgentCallState, type AgentMember, type AssistantSettings,
  type NativeBackendCapabilities, type NativeBackendCatalogEntry, type NativeBackendId, type NativeBackendUsage,
  type NativeRunInput, type Project, type RiffetNotice, type Run, type Session, type SessionTitleSource,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { NativeSessionRequest } from '../native/session-input.js';
import { TITLE_FROM_PROMPT, titleFromMessage } from '../session-title.js';
import type { Store } from '../store.js';
import type { TimelineService } from '../timeline/service.js';
import { booleanArg, stringArg, waitArg } from './arguments.js';
import { AgentDirectory, agentValue, bounded, memberValue, modelSelection, parseMemberValue } from './directory.js';
import { CallResults, ENDED, deliveryText, isCancelledRun, resultReady, runOf, type TurnResult } from './results.js';
import { AgentCallStore, type CallTurnRow } from './store.js';

/*
 * One conversation's Agent calling another (docs/AGENT-CALLS.md). The called Agent is a real conversation of this
 * server (`origin.kind: 'call'`); this service opens it, sends it the caller's requests, waits for its turns and
 * hands the answers back, as a tool result or, once the caller stopped waiting, as a message into the caller.
 */

const ACTIVE = new Set<Session['state']>(['starting', 'running', 'waiting', 'cancelling']);

export interface AgentCallDeps {
  store: Store;
  timeline: Pick<TimelineService, 'ready' | 'outline' | 'page' | 'turnText'>;
  orchestration: {
    start(body: NativeSessionRequest, text: string, origin: { kind: 'call'; sessionId: string; runId?: string }, ids: { sessionId: string; commandId: string }, options?: { titleSource?: SessionTitleSource }): Promise<{ id: string }>;
    message(sessionId: string, text: string, commandId: string): Run;
  };
  /** Team members registry (docs/TEAM.md): resolves `@member` and `member/<id>` targets. */
  team?: () => {
    list(options?: { includeArchived?: boolean }): AgentMember[];
    find(id: string): AgentMember | undefined;
    resolveFor?(project: Pick<Project, 'id' | 'system' | 'agentMemberId'>, session?: Pick<Session, 'agentMemberId'>): AgentMember | undefined;
  } | undefined;
  /** Legacy/default assistant backend settings used when a member does not pin its own backend. */
  assistantDefaults?: () => AssistantSettings | undefined;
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
  log?(message: string, fields: Record<string, unknown>): void;
}

const CALL_WAITING_PREFIX = 'call-waiting:';
const callWaitingKey = (calleeId: string) => `${CALL_WAITING_PREFIX}${calleeId}`;
const LEGACY_WAITING_BODY = / 在等你确认$/;

type Settled = 'ended' | 'input' | 'timeout' | 'disconnected' | 'superseded' | 'aborted';

export class AgentCallService {
  private readonly calls: AgentCallStore;
  private readonly directory: AgentDirectory;
  private readonly results: CallResults;
  private readonly off: Array<() => void> = [];
  /** The call being opened for each caller, which the next one waits for. */
  private readonly opening = new Map<string, Promise<void>>();
  private readonly stopping = new Map<string, Promise<TurnResult>>();
  /** Foreground readers preparing a tool result for each called run. */
  private readonly reading = new Map<string, number>();
  /** Current foreground waiter for each called run, superseded when another wait takes over. */
  private readonly waiters = new Map<string, () => void>();
  private checking = false;
  private recheck = false;
  private closed = false;

  constructor(private readonly deps: AgentCallDeps) {
    this.calls = new AgentCallStore(deps.store.db);
    this.directory = new AgentDirectory(deps);
    this.results = new CallResults(deps);
    const kick = () => this.schedule();
    this.off.push(deps.store.onRunChanged(kick), deps.store.onSessionState(kick));
    // A turn some caller was waiting on when the server stopped has no one waiting now: it is handed back as a message.
    this.calls.backgroundAll();
    // Answers a stop left owed are handed back once things settle after a start.
    this.schedule();
  }

  close(): void {
    this.closed = true;
    for (const off of this.off.splice(0)) off();
  }

  /** Whether a conversation may call Agents at all: a called one may not (depth 1, §3). */
  callsAllowed(session: Session): boolean {
    return session.origin?.kind !== 'call';
  }

  /** Client cards include current progress. The caller's tool list also omits server-initiated calls. */
  list(callerSessionId: string, audience: 'client' | 'caller' = 'client'): AgentCall[] {
    const clientView = audience === 'client';
    const entries = this.calls.forCaller(callerSessionId).filter(entry => clientView || !entry.turns[0]?.byServer);
    const members = entries.some(entry => entry.session.agentMemberId)
      ? new Map(this.deps.team?.()?.list({ includeArchived: true }).map(member => [member.id, member.name]))
      : undefined;
    return entries.map(entry => this.results.view(entry, clientView, members?.get(entry.session.agentMemberId ?? '')));
  }

  /** Forgets the turns of deleted conversations. */
  forget(sessionIds: readonly string[]): void {
    this.calls.forget(sessionIds);
    for (const id of sessionIds) this.deps.resolveNotice?.(callWaitingKey(id));
    this.schedule();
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
      ...(call.model ? { model: call.model } : {}),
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
    // One at a time per caller, so calls made in parallel are counted against the limits each other started.
    const turn = await this.serial(caller.id, async () => {
      if (callerRunId && this.calls.countForCallerRun(callerRunId) >= AGENT_CALL_BUDGET.callsPerCallerTurn) {
        throw new AppError('CALL_LIMIT', `One turn may make at most ${AGENT_CALL_BUDGET.callsPerCallerTurn} calls and follow-ups`, 429);
      }
      return callId ? this.follow(caller, callId, prompt, callerRunId) : await this.open(caller, args, prompt, callerRunId);
    });
    const waitMs = this.remainingWaitMs(caller, wait, startedAt);
    const result = await this.await(turn, waitMs, callerRunId, signal);
    const notes = (turn as { notes?: string[] }).notes;
    return notes?.length ? { ...result, note: [...notes, result.note].filter(Boolean).join(' ') } : result;
  }

  async agentWait(caller: Session, args: Record<string, unknown>, signal?: AbortSignal): Promise<TurnResult> {
    const startedAt = Date.now();
    this.requireCaller(caller);
    const session = this.owned(caller, stringArg(args, 'call', 200, true)!);
    const turn = this.calls.turns(session.id).at(-1);
    if (!turn) throw new AppError('CALL_NOT_FOUND', 'This call has no turn', 404);
    const wait = waitArg(args);
    const callerRunId = this.callerRun(caller.id);
    const waitMs = this.remainingWaitMs(caller, wait, startedAt);
    return await this.await(turn, waitMs, callerRunId, signal);
  }

  async agentStop(caller: Session, args: Record<string, unknown>): Promise<TurnResult> {
    this.requireCaller(caller);
    const session = this.owned(caller, stringArg(args, 'call', 200, true)!);
    const turn = this.calls.turns(session.id).at(-1);
    if (!turn) throw new AppError('CALL_NOT_FOUND', 'This call has no turn', 404);
    return await this.stop(turn, session);
  }

  // ---- Calls ---------------------------------------------------------------------------------

  /** Runs `task` after the ones already started for `key`. */
  private serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const next = (this.opening.get(key) ?? Promise.resolve()).then(task);
    const tail = next.then(() => {}, () => {});
    this.opening.set(key, tail);
    void tail.then(() => { if (this.opening.get(key) === tail) this.opening.delete(key); });
    return next;
  }

  private ended(runId: string): boolean { const run = runOf(this.deps.store, runId); return !run || ENDED.has(run.state); }

  private callerWaitState(runId: string): 'active' | 'stopped' | 'ended' {
    const run = runOf(this.deps.store, runId);
    return !run ? 'ended' : !ENDED.has(run.state) ? 'active' : isCancelledRun(run) ? 'stopped' : 'ended';
  }

  private stop(turn: CallTurnRow, session: Session): Promise<TurnResult> {
    const inFlight = this.stopping.get(turn.runId);
    if (inFlight) return inFlight;
    // A background answer may settle before the provider acknowledges Stop. Let this request take
    // the result once it finishes, or resume normal delivery if it fails.
    const task = Promise.resolve().then(async () => {
      const run = runOf(this.deps.store, turn.runId);
      if (!run || resultReady(run)) return await this.await(turn, 0, undefined);
      const unconfirmed = () => new AppError('NATIVE_STOP_UNCONFIRMED', 'The call has not confirmed that it stopped', 409);
      if (run.state === 'interrupted') throw unconfirmed();
      const delivery = run.native?.delivery;
      try {
        if (delivery === 'queued' || delivery === 'preparing') this.deps.cancel(turn.callId, run.id);
        else await this.deps.interruptRun(turn.callId, run.id);
      } catch (error) {
        // The named task may finish while the dispatcher waits for the session lock.
        if (!(error instanceof AppError && error.code === 'NATIVE_STOP_TARGET_CHANGED' && this.ended(run.id))) throw error;
      }
      const latest = runOf(this.deps.store, run.id);
      if (latest && !resultReady(latest)) throw unconfirmed();
      await this.deps.timeline.ready(session.id, 'main');
      const result = this.results.result(turn, session);
      if (!result) throw unconfirmed();
      this.calls.deliver(run.id, new Date().toISOString());
      return result;
    }).finally(() => {
      this.stopping.delete(turn.runId);
      this.schedule();
    });
    this.stopping.set(turn.runId, task);
    return task;
  }

  private requireCaller(caller: Session): void {
    if (!this.callsAllowed(caller)) throw new AppError('TOOL_NOT_AVAILABLE', 'A called conversation cannot call other Agents', 403);
  }

  /** The caller's own turn the tool call came from: its foreground run, when one is running. */
  private callerRun(sessionId: string): string | undefined {
    const runs = this.deps.store.listUnfinishedNativeRuns(sessionId);
    return (runs.find(run => run.state === 'running' && !run.native?.intent) ?? runs.find(run => run.state === 'running'))?.id;
  }

  private async open(caller: Session, args: Record<string, unknown>, prompt: string, callerRunId: string | undefined): Promise<CallTurnRow & { notes?: string[] }> {
    const value = stringArg(args, 'agent', 300, true)!;
    const modeArg = args.mode ?? 'consult';
    if (modeArg !== 'consult' && modeArg !== 'work') throw new AppError('INVALID_ARGUMENT', 'mode must be consult or work');
    const mode: AgentCallMode = modeArg;
    const worktree = booleanArg(args, 'worktree');
    if (worktree && mode !== 'work') throw new AppError('INVALID_ARGUMENT', 'worktree is only used with mode "work"');
    const memberId = parseMemberValue(value);
    if (memberId) return await this.openMember(caller, memberId, mode, worktree, prompt, callerRunId);
    const { entry, profile, pin } = await this.directory.target(caller, value);
    const profileId = profile.id;
    const [catalog, usage] = await Promise.all([
      bounded(this.deps.catalog(entry.backendId, profileId, caller.projectId)),
      bounded(this.deps.usage(entry.backendId, profileId, caller.projectId)),
    ]);
    const { model, note } = modelSelection(args, entry, catalog, pin);
    const limited = usage?.account?.limitReached ? `${entry.label} on ${profile.name} has reached its account's usage limit; the turn may fail. agent_list names other providers.` : undefined;
    this.requireCallSlot(caller.id);
    let approval: string | undefined;
    let project = this.deps.store.getProject(caller.projectId);
    if (mode === 'consult') {
      approval = (await this.deps.capabilities(entry.backendId, profileId).catch(() => undefined))?.consultPermission;
    } else if (worktree) {
      project = await this.deps.worktree(project.id);
    }
    const title = titleFromMessage(prompt) || entry.label;
    const sessionId = randomUUID(), commandId = `call-open-${randomUUID()}`;
    const text = this.brief(caller, mode, project, prompt, undefined, worktree);
    const session = await this.deps.orchestration.start({
      projectId: project.id, title, backendId: entry.backendId, backendProfileId: profileId,
      agentMemberId: null,
      ...(model ? { model } : {}), ...(approval ? { approval } : {}),
    }, text, { kind: 'call', sessionId: caller.id, ...(callerRunId ? { runId: callerRunId } : {}) }, { sessionId, commandId }, { titleSource: TITLE_FROM_PROMPT });
    const run = this.deps.store.listRuns(session.id)[0];
    if (!run) throw new AppError('CALL_FAILED', 'The called conversation did not take its first message', 500);
    const turn = { runId: run.id, callId: session.id, callerSessionId: caller.id, ...(callerRunId ? { callerRunId } : {}), prompt, mode, createdAt: run.createdAt };
    this.calls.insert(turn);
    const notes = [note, limited].filter((item): item is string => Boolean(item));
    return { ...this.calls.get(run.id)!, ...(notes.length ? { notes } : {}) };
  }

  private async openMember(caller: Session, memberId: string, mode: AgentCallMode, worktree: boolean, prompt: string, callerRunId: string | undefined): Promise<CallTurnRow & { notes?: string[] }> {
    // A member answers with what it remembers of the owner; from a shared chat that would reach other people.
    if (isPublicSession(caller)) throw new AppError('MEMBER_CALL_FORBIDDEN', 'Team members cannot be called from a shared chat', 403);
    const member = this.directory.authorizedMember(caller, memberId);
    this.requireCallSlot(caller.id);
    const resolved = this.directory.resolveMemberTarget(member, await this.deps.agents());
    if (!resolved) throw new AppError('AGENT_UNAVAILABLE', `No supported Agent backend is available for ${member.name}`, 409);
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
        if (worktree) project = await this.deps.worktree(project.id);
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
    const turn = { runId: run.id, callId: session.id, callerSessionId: caller.id, ...(callerRunId ? { callerRunId } : {}), prompt, mode, createdAt: run.createdAt };
    this.calls.insert(turn);
    return { ...this.calls.get(run.id)! };
  }

  private follow(caller: Session, callId: string, prompt: string, callerRunId: string | undefined): CallTurnRow {
    const session = this.owned(caller, callId);
    const turns = this.calls.turns(session.id);
    const unfinished = this.unfinishedRuns(session.id);
    if (ACTIVE.has(session.state) || unfinished.length > 0) {
      const last = turns.at(-1);
      const message = last && !this.ended(last.runId) ? 'This call is still working; agent_wait for it or agent_stop it first'
        : unfinished.some(run => run.native?.delivery === 'uncertain') ? 'This conversation has an unconfirmed message; check its delivery status or start a new call'
        : unfinished.length > 0 ? 'This conversation is busy with another run; wait for it to finish or start a new call'
        : session.state === 'waiting' ? 'This conversation is waiting for user input; wait for it to settle or start a new call'
        : 'This conversation is busy; wait for it to become idle or start a new call';
      throw new AppError('CALL_BUSY', message, 409);
    }
    if (turns.length >= AGENT_CALL_BUDGET.turnsPerCall) throw new AppError('CALL_TURN_LIMIT', `A call takes at most ${AGENT_CALL_BUDGET.turnsPerCall} turns; start another call`, 429);
    this.requireCallSlot(caller.id);
    const run = this.deps.orchestration.message(session.id, prompt, `call-follow-${randomUUID()}`);
    const first = turns[0];
    this.calls.insert({ runId: run.id, callId: session.id, callerSessionId: caller.id, ...(callerRunId ? { callerRunId } : {}), prompt, mode: first?.mode ?? 'consult', createdAt: run.createdAt });
    return this.calls.get(run.id)!;
  }

  /** The first message of a called conversation: who is asking and how it may work, then the request. */
  private brief(caller: Session, mode: AgentCallMode, project: Project, prompt: string, targetMember?: AgentMember, usedWorktree = false): string {
    const title = caller.displayTitle ?? caller.title;
    const fromMember = this.directory.callerMember(caller);
    const who = fromMember
      ? `团队成员「${fromMember.name}」`
      : `另一个 Agent（会话「${title.replace(/[\r\n]/g, ' ')}」）`;
    const how = targetMember && targetMember.scope.kind !== 'project'
      ? '请按你的角色职责与记忆作答。'
      : mode === 'consult'
        ? '这是一次咨询：只读，不要修改文件；需要改动时在回答里给出具体建议。'
        : usedWorktree
          ? `你在单独的 worktree 里工作（${project.worktree?.branch ? `分支 ${project.worktree.branch}，` : ''}${project.cwd}），可以修改文件；它不含调用方尚未提交的改动。完成后说明改了哪些文件、怎样验证，文件链接使用这个 worktree 的绝对路径。`
          : `你在当前项目目录里工作（${project.cwd}），可以修改文件；避免与调用方同时改动同一处。完成后说明改了哪些文件、怎样验证。`;
    return `[Riffet 调用] ${who}通过 Riffet 把下面的请求交给你。你最后的回答会原样交还给它，用户也看得到这段对话。${how}\n\n${prompt}`;
  }

  /**
   * A read-only consultation the server opens on a conversation's behalf, such as a task's 核验 (docs/TASK-BOARD.md §6.1).
   * It is listed among that conversation's calls like any other, but its answer is never handed back to it: the turn is
   * marked delivered as it is recorded. The owner's mentions and 调用其他 Agent do not apply; the server chose the Agent.
   */
  async consultFor(callerSessionId: string, target: { backendId: NativeBackendId; profileId?: string; model?: string }, prompt: string, text: string): Promise<{ sessionId: string; runId: string }> {
    const caller = this.deps.store.getSession(callerSessionId);
    const entry = (await this.deps.agents()).find(item => item.backendId === target.backendId);
    if (!entry) throw new AppError('AGENT_UNAVAILABLE', `${target.backendId} is not available`, 409);
    const profile = entry.profiles.find(item => item.id === target.profileId) ?? entry.profiles.find(item => item.isDefault) ?? entry.profiles[0];
    if (!profile) throw new AppError('AGENT_UNAVAILABLE', `${entry.label} has no provider`, 409);
    const approval = (await this.deps.capabilities(entry.backendId, profile.id).catch(() => undefined))?.consultPermission;
    if (!approval) throw new AppError('CONSULT_UNAVAILABLE', `${entry.label} cannot be consulted read-only`, 409);
    const model = profile.id === target.profileId || !target.profileId ? target.model : undefined;
    const sessionId = randomUUID(), commandId = randomUUID();
    const session = await this.deps.orchestration.start({
      projectId: caller.projectId, title: titleFromMessage(prompt) || entry.label, backendId: entry.backendId, backendProfileId: profile.id,
      ...(model ? { model } : {}), approval,
    }, text, { kind: 'call', sessionId: caller.id }, { sessionId, commandId }, { titleSource: TITLE_FROM_PROMPT });
    const run = this.deps.store.listRuns(session.id)[0];
    if (!run) throw new AppError('CALL_FAILED', 'The called conversation did not take its first message', 500);
    this.calls.insert({ runId: run.id, callId: session.id, callerSessionId: caller.id, prompt, mode: 'consult', createdAt: run.createdAt, byServer: true });
    this.calls.deliver(run.id, run.createdAt);
    return { sessionId: session.id, runId: run.id };
  }

  private byServer(callId: string): boolean { return Boolean(this.calls.turns(callId)[0]?.byServer); }

  /** The answer of a turn of a called conversation, once it has ended. */
  async answerOf(sessionId: string, runId: string): Promise<string> {
    await this.deps.timeline.ready(sessionId, 'main');
    return this.results.answer(sessionId, runId);
  }

  /** A called conversation of this caller. */
  private owned(caller: Session, callId: string): Session {
    let session: Session;
    try { session = this.deps.store.getSession(callId); } catch { throw new AppError('CALL_NOT_FOUND', `No call ${callId}`, 404); }
    if (session.origin?.kind !== 'call' || session.origin.sessionId !== caller.id || this.byServer(session.id)) throw new AppError('CALL_NOT_FOUND', `No call ${callId} from this conversation`, 404);
    if (session.archivedAt) throw new AppError('CALL_NOT_FOUND', 'That call\'s conversation is archived', 404);
    return session;
  }

  private requireCallSlot(callerSessionId: string): void {
    if (this.calls.countActiveCalls(callerSessionId, ENDED) >= AGENT_CALL_BUDGET.activePerCaller) {
      throw new AppError('CALL_LIMIT', `At most ${AGENT_CALL_BUDGET.activePerCaller} calls of one conversation run at once; wait for one or stop it`, 429);
    }
  }

  private unfinishedRuns(sessionId: string): Run[] { return this.deps.store.listUnfinishedNativeRuns(sessionId).filter(run => !run.native?.queueReleasedAt); }

  private active(sessionId: string): boolean {
    let session: Session;
    try { session = this.deps.store.getSession(sessionId); } catch { return false; }
    return ACTIVE.has(session.state) || this.unfinishedRuns(sessionId).length > 0;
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
    const outcome = await this.settle(turn, waitMs, waitingRunId, signal);
    const session = this.deps.store.getSession(turn.callId);
    const agent = this.results.agentName(session);
    const model = session.model ? { model: session.model } : {};
    if (outcome === 'aborted') {
      // The caller's turn was stopped while it waited: the turn it was waiting for stops with it.
      try { return await this.stop(turn, session); }
      catch (error) {
        this.calls.background(turn.runId);
        this.schedule();
        throw error;
      }
    }
    if (outcome === 'ended') {
      this.reading.set(turn.runId, (this.reading.get(turn.runId) ?? 0) + 1);
      try {
        await this.deps.timeline.ready(session.id, 'main');
        const result = this.results.result(turn, session);
        // The transport can disconnect while the timeline is being read.
        if (result && !signal?.aborted) {
          const first = this.calls.deliver(turn.runId, new Date().toISOString());
          // Taken after it was handed back as a message: the same answer, said so it is not read as a second one.
          return first || !this.calls.get(turn.runId)?.background ? result : { ...result, note: [result.note, 'This answer was already sent to you as a message.'].filter(Boolean).join(' ') };
        }
      } catch (error) {
        this.calls.background(turn.runId);
        this.schedule();
        throw error;
      } finally {
        const remaining = this.reading.get(turn.runId)! - 1;
        if (remaining) this.reading.set(turn.runId, remaining);
        else this.reading.delete(turn.runId);
      }
    }
    if (outcome !== 'superseded') {
      this.calls.background(turn.runId);
      this.schedule();
    }
    const state: AgentCallState = outcome === 'input' ? 'input-required' : 'working';
    return {
      call: turn.callId, agent, ...model, state,
      note: state === 'input-required'
        ? `${agent} is waiting for the user to approve or answer something in its conversation. Tell the user; its answer will be sent to you as a new message when it finishes, unless you agent_wait for it first.`
        : `Still working. Its answer will be sent to you as a new message when it finishes, unless you agent_wait for it first. You can keep working or end your turn.`,
    };
  }

  /** `waitingRunId` is the caller's turn that waits: stopped (Esc leaves the CLI and its tool call running), the wait ends as `aborted`. */
  private settle(turn: CallTurnRow, ms: number, waitingRunId: string | undefined, signal?: AbortSignal): Promise<Settled> {
    const { store } = this.deps;
    return new Promise(resolve => {
      let done = false;
      const finish = (value: Settled) => {
        if (done) return;
        done = true; clearTimeout(timer); offRun(); offState(); signal?.removeEventListener('abort', onAbort);
        if (this.waiters.get(turn.runId) === supersede) this.waiters.delete(turn.runId);
        resolve(value);
      };
      const supersede = () => finish('superseded');
      const check = () => {
        if (done) return;
        if (waitingRunId) {
          const state = this.callerWaitState(waitingRunId);
          if (state === 'stopped') { finish('aborted'); return; }
          if (state === 'ended') { finish('disconnected'); return; }
        }
        const run = runOf(this.deps.store, turn.runId);
        if (!run || resultReady(run)) { finish('ended'); return; }
        try { if (store.getSession(turn.callId).state === 'waiting') finish('input'); } catch { finish('ended'); }
      };
      const onAbort = () => finish(waitingRunId && this.callerWaitState(waitingRunId) === 'stopped' ? 'aborted' : 'disconnected');
      this.waiters.get(turn.runId)?.();
      const timer = setTimeout(() => finish('timeout'), ms);
      const offRun = store.onRunChanged(run => { if (run.id === turn.runId || run.id === waitingRunId) setImmediate(check); });
      const offState = store.onSessionState(session => { if (session.id === turn.callId) setImmediate(check); });
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
      if (!done) this.waiters.set(turn.runId, supersede);
    });
  }

  // ---- Background delivery (§4.1) ------------------------------------------------------------

  private schedule(): void {
    if (this.closed) return;
    if (this.checking) { this.recheck = true; return; }
    this.checking = true;
    setImmediate(() => { void this.deliverOwed().finally(() => { this.checking = false; if (this.recheck) { this.recheck = false; this.schedule(); } }); });
  }

  private callerSenderName(caller: Session): string | undefined {
    const member = this.directory.callerMember(caller);
    if (member?.name) return member.name;
    const title = (caller.displayTitle ?? caller.title).trim();
    return title || undefined;
  }

  private reconcileWaitingNotices(waitingCallees: ReadonlySet<string>): void {
    this.deps.pruneNotices?.(notice => {
      if (notice.key?.startsWith(CALL_WAITING_PREFIX)) {
        return !waitingCallees.has(notice.key.slice(CALL_WAITING_PREFIX.length));
      }
      // Clean up legacy unkeyed waiting alerts (`sessionId: caller.id`, `body: "<Agent> 在等你确认"`).
      return !notice.key && notice.source === 'agent' && LEGACY_WAITING_BODY.test(notice.body);
    });
  }

  private async deliverOwed(): Promise<void> {
    const { store } = this.deps;
    const pending = this.calls.pending();
    const waitingCallees = new Set<string>();
    const readyTurns: Array<{ turn: CallTurnRow; caller: Session; callee: Session }> = [];
    for (const turn of pending) {
      if (this.closed) return;
      if (this.stopping.has(turn.runId)) {
        try {
          const callee = store.getSession(turn.callId);
          if (!callee.archivedAt && callee.state === 'waiting') waitingCallees.add(callee.id);
        } catch { /* callee deleted */ }
        continue;
      }
      try {
        let run: Run;
        try { run = store.getRun(turn.runId); } catch { this.calls.deliver(turn.runId, new Date().toISOString()); continue; }
        let caller: Session;
        try { caller = store.getSession(turn.callerSessionId); } catch { this.calls.deliver(turn.runId, new Date().toISOString()); continue; }
        const callee = store.getSession(turn.callId);
        if (!resultReady(run)) {
          if (callee.state === 'waiting' && !callee.archivedAt) {
            waitingCallees.add(callee.id);
            const senderName = this.callerSenderName(caller);
            this.deps.notify({
              sessionId: callee.id,
              title: callee.displayTitle ?? callee.title,
              body: `${this.results.agentName(callee)} 在等你确认`,
              ...(senderName ? { senderName } : {}),
              key: callWaitingKey(callee.id),
              kind: 'waiting',
            });
          }
          continue;
        }
        if (caller.archivedAt) { this.calls.deliver(turn.runId, new Date().toISOString()); continue; }
        readyTurns.push({ turn, caller, callee });
      } catch (error) {
        this.deps.log?.('agent call: could not hand back an answer', { runId: turn.runId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.reconcileWaitingNotices(waitingCallees);

    for (const { turn, caller, callee } of readyTurns) {
      if (this.closed) return;
      if (this.stopping.has(turn.runId)) continue;
      try {
        // Sent once the caller is idle, so it cannot have taken the answer with agent_wait meanwhile; checked again after
        // reading the answer, which waits for the timeline. Marked after sending: the command id makes a resend a no-op,
        // and a failure or restart in between sends it again rather than never.
        const idle = () => !this.closed && !this.stopping.has(turn.runId) && !this.reading.has(turn.runId)
          && !this.active(caller.id) && !this.calls.get(turn.runId)?.deliveredAt;
        if (!idle()) continue;
        await this.deps.timeline.ready(callee.id, 'main');
        if (!idle()) continue;
        const result = this.results.result(turn, callee);
        if (!result) continue;
        this.deps.orchestration.message(caller.id, deliveryText(result), `call-${turn.runId}`);
        this.calls.deliver(turn.runId, new Date().toISOString());
      } catch (error) {
        this.deps.log?.('agent call: could not hand back an answer', { runId: turn.runId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}
