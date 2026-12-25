import { randomUUID } from 'node:crypto';
import {
  defaultBackendPermission,
  isStandingMemberBackend,
  keepsSavedBackendWhenUnavailable,
  parseLeadingAgentMentions,
  ROOM_BUDGET,
  type AgentMember,
  type AgentMention,
  type NativeBackendCapabilities,
  type NativeBackendCatalogEntry,
  type NativeBackendId,
  type NativeRunInput,
  type Project,
  type RoomSendRequest,
  type RoomSendResponse,
  type RoomSnapshot,
  type RoomStreamEvent,
  type RoomTurn,
  type RoomTurnStatus,
  type Run,
  type Session,
  type SessionOrigin,
  type SessionOutputsSummary,
  type SessionTitleSource,
  type TimelineRow,
  type TurnOutlineV3,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { completedRun, endedRun, isCancelledRun, settleTurnAnswer } from '../native/run-settlement.js';
import { isPublicSession } from '../session-audience.js';
import { titleFromMessage } from '../session-title.js';
import type { Store } from '../store.js';
import { composeGuestPrompt, composeMainUpdates, type RoomPublicEvent } from './prompt.js';
import { stopSeatRun } from './stop.js';
import { publicParticipant, RoomStore, type StoredRoomParticipant } from './store.js';

export interface RoomTimelineReader {
  ready(sessionId: string, lane: 'main'): Promise<unknown>;
  outline(sessionId: string, lane: 'main'): { turns: TurnOutlineV3[] };
  turnText(sessionId: string, turn: string): { question: string; answer: string } | undefined;
  runTurn?(run: Run): TurnOutlineV3 | undefined;
  page(sessionId: string, lane: 'main', request: { before: number; rows: number }): { rows: TimelineRow[] };
  outputs(sessionId: string): SessionOutputsSummary;
  subscribe(sessionId: string, lane: 'main', listener: () => void): () => void;
}

export interface RoomOrchestration {
  start(
    body: {
      projectId: string;
      title?: string;
      backendId?: NativeBackendId;
      backendProfileId?: string;
      agentMemberId?: string | null;
      model?: string;
      approval?: string;
    },
    text: string,
    origin: SessionOrigin,
    ids: { sessionId: string; commandId: string },
    options?: { titleSource?: SessionTitleSource },
  ): Promise<Session>;
  message(sessionId: string, text: string, commandId: string, options?: { approval?: string }): Run;
}

export interface RoomTeamDirectory {
  find(id: string): AgentMember | undefined;
}

export interface RoomSummaryCache {
  peek(sessionId: string, turn: string, answer?: string): string | undefined;
  warm(sessionId: string, turn: string): void;
}

export interface RoomServiceDeps {
  store: Store;
  timeline: RoomTimelineReader;
  orchestration: RoomOrchestration;
  summaries?: RoomSummaryCache;
  team?: () => RoomTeamDirectory;
  agents(): Promise<NativeBackendCatalogEntry[]>;
  capabilities(backendId: NativeBackendId, profileId: string): Promise<NativeBackendCapabilities | undefined>;
  cancel(sessionId: string, runId: string): void;
  interruptRun(sessionId: string, runId: string): Promise<void>;
  label(backendId: NativeBackendId): string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

const TITLE_FROM_PROMPT: SessionTitleSource = 'prompt';

function sliceUtf16(text: string, offset: number, limit: number): { start: number; text: string; nextOffset?: number } {
  let start = Math.min(Math.max(0, offset), text.length);
  // Avoid landing in the middle of a UTF-16 surrogate pair.
  if (start > 0 && start < text.length && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) {
    start -= 1;
  }
  let end = Math.min(start + limit, text.length);
  if (end < text.length && end > start && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return {
    start,
    text: text.slice(start, end),
    ...(end < text.length ? { nextOffset: end } : {}),
  };
}

function isMainTarget(room: Session, target: AgentMention): boolean {
  if (room.agentMemberId) return target.memberId === room.agentMemberId;
  if (target.memberId) return false;
  if (target.backendId !== room.backendId) return false;
  if (target.backendProfileId && room.backendProfileId && target.backendProfileId !== room.backendProfileId) return false;
  if (target.model && target.model !== room.model) return false;
  return true;
}

function guestParticipantKey(target: AgentMention, profileId: string, model?: string): string {
  if (target.memberId) return `member:${target.memberId}`;
  return `agent:${target.backendId}:${profileId}${model ? `:${model}` : ''}`;
}

interface WatchState {
  offTimeline: () => void;
  timer?: ReturnType<typeof setTimeout>;
  draftText?: string;
}

/**
 * Coordinates multi-participant room turns inside an existing conversation:
 * - Leading `@Agent` / `@Member` mentions route directly to each addressee's underlying seat session.
 * - Each participant (including main) tracks a `heard` set of public events so concurrent turns
 *   never miss each other's answers or file changes.
 * - Main receives unheard guest exchanges via `renderForMain` inside `prepareContextInput`.
 */
export class RoomService {
  private readonly roomStore: RoomStore;
  private readonly listeners = new Map<string, Set<(event: RoomStreamEvent) => void>>();
  private readonly watches = new Map<string, WatchState>();
  private readonly settling = new Map<string, Promise<RoomTurn | undefined>>();
  private readonly cancelling = new Map<string, Promise<RoomTurn>>();
  /** Co-addressees recorded for a main run dispatched alongside guests in one multi-mention send. */
  private readonly mainCoAddressees = new Map<string, string[]>();
  private readonly offs: Array<() => void> = [];
  private closed = false;

  constructor(private readonly deps: RoomServiceDeps) {
    this.roomStore = new RoomStore(deps.store.db);
    this.offs.push(deps.store.onRunChanged(run => this.onRunChanged(run)));
    this.offs.push(deps.store.onSessionState((session, _from) => this.onSessionState(session)));
    this.recover();
  }

  snapshot(roomSessionId: string): RoomSnapshot {
    const participants = this.roomStore.listParticipants(roomSessionId).map(publicParticipant);
    const turns = this.roomStore.listTurns(roomSessionId).map(turn => this.withDraft(turn));
    return { participants, turns };
  }

  seatIdsOf(roomSessionId: string): string[] {
    return this.roomStore.seatIdsOf(roomSessionId);
  }

  holdsSeat(roomSessionId: string, seatSessionId: string): boolean {
    return this.roomStore.holdsSeat(roomSessionId, seatSessionId);
  }

  subscribe(roomSessionId: string, listener: (event: RoomStreamEvent) => void): () => void {
    let set = this.listeners.get(roomSessionId);
    if (!set) this.listeners.set(roomSessionId, set = new Set());
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) this.listeners.delete(roomSessionId);
    };
  }

  forget(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      this.listeners.delete(id);
      for (const turn of this.roomStore.listTurns(id)) this.unwatchTurn(turn.id);
      for (const [turnId] of this.watches) {
        const turn = this.roomStore.getTurn(turnId);
        if (turn && (turn.roomSessionId === id || turn.seatSessionId === id)) this.unwatchTurn(turnId);
      }
    }
    this.roomStore.forget(sessionIds);
  }

  close(): void {
    this.closed = true;
    for (const off of this.offs.splice(0)) off();
    for (const turnId of [...this.watches.keys()]) this.unwatchTurn(turnId);
    this.listeners.clear();
    this.mainCoAddressees.clear();
  }

  /**
   * Hook called from `prepareContextInput` before dispatching a turn to a conversation's main Agent.
   * For conversations with no room participants this returns `input` immediately (O(1)).
   */
  async renderForMain(run: Run, input: NativeRunInput): Promise<NativeRunInput> {
    if (!this.roomStore.hasRoom(run.sessionId)) return input;
    let room: Session;
    try { room = this.deps.store.getSession(run.sessionId); } catch { return input; }
    if (room.origin?.kind === 'room') return input;

    const mainPart = this.ensureMainParticipant(room);
    const participants = this.roomStore.listParticipants(room.id);
    const allEvents = this.collectPublicEvents(room, mainPart.label);
    const guestEvents = allEvents.filter(event => event.participantId !== 'main');
    const coAddressees = this.mainCoAddressees.get(run.id);
    if (coAddressees) this.mainCoAddressees.delete(run.id);

    const composed = composeMainUpdates({
      selfLabel: mainPart.label,
      participantLabels: participants.map(item => item.label),
      firstTimeInRoom: !mainPart.briefed,
      guestEvents,
      heard: new Set(mainPart.heard),
      coAddressees,
      userText: input.text,
    });
    if (!composed) return input;

    this.roomStore.markHeard(room.id, 'main', composed.newlyHeardIds, true);
    return { ...input, text: composed.text };
  }

  /**
   * Read-only MCP tool (`room_read`): lets a room participant (main or guest) list the shared room's
   * turn index or read a specific turn's full question/answer in UTF-16 pages. Scoped strictly to
   * the caller's own room.
   */
  async readRoom(caller: Session, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const roomSessionId = caller.origin?.kind === 'room' ? caller.origin.sessionId : caller.id;
    if (!roomSessionId || (caller.origin?.kind !== 'room' && !this.roomStore.hasRoom(roomSessionId))) {
      return { roomSessionId: roomSessionId ?? caller.id, totalTurns: 0, turns: [], note: 'This conversation has no shared room history yet.' };
    }
    const room = this.deps.store.findSession(roomSessionId);
    if (!room) throw new AppError('SESSION_NOT_FOUND', 'The room host conversation no longer exists', 404);
    await this.deps.timeline.ready(room.id, 'main').catch(() => undefined);
    const mainLabel = this.mainLabel(room);
    const events = this.collectPublicEvents(room, mainLabel);

    const rawTurn = args.turn;
    if (rawTurn === undefined || rawTurn === null) {
      return {
        roomSessionId: room.id,
        totalTurns: events.length,
        turns: events.map(event => ({
          turn: event.index,
          speaker: event.speakerLabel,
          addressedTo: event.addressedTo,
          status: event.inProgress ? 'running' : event.stopped ? 'stopped' : 'completed',
          questionPreview: event.userText.trim().split('\n')[0]?.slice(0, 120) ?? '',
          ...(event.summary ? { summary: event.summary } : {}),
          answerChars: event.answerText.length,
          ...(event.changedFiles?.length ? { changedFiles: event.changedFiles } : {}),
        })),
      };
    }

    if (typeof rawTurn !== 'number' || !Number.isInteger(rawTurn) || rawTurn < 1) {
      throw new AppError('INVALID_ARGUMENT', 'turn must be a 1-based positive integer');
    }
    const event = events.find(item => item.index === rawTurn);
    if (!event) {
      throw new AppError('ROOM_TURN_NOT_FOUND', `Turn #${rawTurn} does not exist (valid range: 1-${events.length})`, 404);
    }

    const offsetRaw = args.offset ?? 0;
    const limitRaw = args.limit ?? ROOM_BUDGET.readDefaultChars;
    if (typeof offsetRaw !== 'number' || !Number.isInteger(offsetRaw) || offsetRaw < 0) {
      throw new AppError('INVALID_ARGUMENT', 'offset must be a non-negative integer');
    }
    if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > ROOM_BUDGET.readMaxChars) {
      throw new AppError('INVALID_ARGUMENT', `limit must be an integer from 1 to ${ROOM_BUDGET.readMaxChars}`);
    }
    const page = sliceUtf16(event.answerText, offsetRaw, limitRaw);
    return {
      roomSessionId: room.id,
      turn: event.index,
      speaker: event.speakerLabel,
      addressedTo: event.addressedTo,
      status: event.inProgress ? 'running' : event.stopped ? 'stopped' : 'completed',
      question: event.userText,
      totalChars: event.answerText.length,
      offset: page.start,
      chars: page.text.length,
      answer: page.text,
      hasMore: page.nextOffset !== undefined,
      ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
      ...(event.changedFiles?.length ? { changedFiles: event.changedFiles } : {}),
    };
  }

  async send(roomSessionId: string, request: RoomSendRequest): Promise<RoomSendResponse> {
    const room = this.deps.store.getSession(roomSessionId);
    if (room.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native conversations support room mentions', 409);
    if (room.archivedAt || room.state === 'archived') throw new AppError('SESSION_ARCHIVED', 'Cannot send to an archived conversation', 409);
    if (room.origin?.kind === 'room' || room.origin?.kind === 'council' || room.origin?.kind === 'call') {
      throw new AppError('ROOM_NOT_ALLOWED', 'Nested conversations do not host room participants', 409);
    }

    const commandId = request.commandId?.trim();
    if (!commandId || commandId.length > 100) throw new AppError('INVALID_SUBMISSION', 'commandId is required');
    const rawText = typeof request.text === 'string' ? request.text : '';
    if (!rawText.trim()) throw new AppError('INVALID_SUBMISSION', 'Message text is required');
    if (!Array.isArray(request.targets) || !request.targets.length) {
      throw new AppError('INVALID_SUBMISSION', 'At least one leading target is required');
    }
    if (request.targets.length > ROOM_BUDGET.maxTargetsPerSend) {
      throw new AppError('ROOM_TARGET_LIMIT', `Mention at most ${ROOM_BUDGET.maxTargetsPerSend} participants at once`, 400);
    }

    // Idempotent retry on the same commandId.
    const existingTurns = this.roomStore.findTurnsByMessage(room.id, commandId);
    if (existingTurns.length) {
      const mainRun = this.deps.store.findRunByCommand(room.id, `room-main-${commandId}`);
      return { turns: existingTurns.map(turn => this.withDraft(turn)), ...(mainRun ? { mainRun } : {}) };
    }

    const parsed = parseLeadingAgentMentions(rawText, request.targets);
    const prompt = (parsed.leading.length ? parsed.prompt : rawText).trim();
    if (!prompt) throw new AppError('INVALID_SUBMISSION', 'Write a message after the @ mention');

    const guestTargets: AgentMention[] = [];
    let includeMain = Boolean(request.includeMain);
    for (const target of request.targets) {
      if (isMainTarget(room, target)) includeMain = true;
      else guestTargets.push(target);
    }
    if (!guestTargets.length && !includeMain) {
      throw new AppError('INVALID_SUBMISSION', 'No valid room addressee was found');
    }

    const mainPart = this.ensureMainParticipant(room);
    const catalog = await this.deps.agents();
    const resolvedGuests = await Promise.all(guestTargets.map(target => this.resolveGuest(room, target, catalog)));

    const existingParticipants = this.roomStore.listParticipants(room.id);
    const existingIds = new Set(existingParticipants.map(item => item.id));
    const newGuestCount = resolvedGuests.filter(item => !existingIds.has(item.participantId)).length;
    const currentGuestCount = existingParticipants.filter(item => item.role === 'guest').length;
    if (currentGuestCount + newGuestCount > ROOM_BUDGET.maxParticipants) {
      throw new AppError('ROOM_PARTICIPANT_LIMIT', `A conversation can host at most ${ROOM_BUDGET.maxParticipants} additional participants`, 409);
    }

    // Read main session's latest timeline so late joiners see completed main turns.
    await this.deps.timeline.ready(room.id, 'main').catch(() => undefined);
    const publicEvents = this.collectPublicEvents(room, mainPart.label);
    const afterMainRunId = this.deps.store.listRuns(room.id).at(-1)?.id;
    const allLabels = [...new Set([
      ...existingParticipants.map(item => item.label),
      ...resolvedGuests.map(item => item.label),
    ])];

    const totalAddressees = resolvedGuests.length + (includeMain ? 1 : 0);
    const parallelFanOut = totalAddressees > 1;
    const mainActive = this.deps.store.listActiveRuns(room.id).length > 0;
    const anyOpenGuest = this.roomStore.listTurns(room.id).some(t => t.status === 'running' || t.status === 'waiting');

    // Pre-check all reused guest seats for busyness before launching any turn so multi-mention sends
    // fail atomically without partially starting earlier targets.
    for (const guest of resolvedGuests) {
      const stored = this.roomStore.getParticipant(room.id, guest.participantId);
      if (stored && this.isSeatAlive(stored.seatSessionId) && this.deps.store.listActiveRuns(stored.seatSessionId).length > 0) {
        throw new AppError('ROOM_PARTICIPANT_BUSY', `${guest.label} is still responding to an earlier message`, 409);
      }
    }

    const createdTurns: RoomTurn[] = [];
    const createdAt = new Date().toISOString();

    for (const guest of resolvedGuests) {
      const stored = this.roomStore.getParticipant(room.id, guest.participantId);
      const seatAlive = stored ? this.isSeatAlive(stored.seatSessionId) : false;
      const firstTurn = !stored || !seatAlive;
      const reopened = Boolean(stored && !seatAlive && this.roomStore.listTurns(room.id).some(t => t.participantId === guest.participantId && t.status === 'completed'));

      const coAddressees = [
        ...(includeMain ? [mainPart.label] : []),
        ...resolvedGuests.filter(other => other.participantId !== guest.participantId).map(other => other.label),
      ];
      const readOnly = guest.forceReadOnly || parallelFanOut;
      const composed = composeGuestPrompt({
        selfLabel: guest.label,
        selfId: guest.participantId,
        participantLabels: allLabels,
        firstTurn,
        reopened,
        readOnly,
        canReadRoom: guest.supportsRiffetTools,
        ...(coAddressees.length ? { coAddressees } : {}),
        anotherParticipantBusy: mainActive || anyOpenGuest,
        events: publicEvents,
        heard: new Set(reopened ? [] : (stored?.heard ?? [])),
        prompt,
      });

      let seatSessionId: string;
      let seatRun: Run;
      let effectiveModel = guest.model;

      if (firstTurn) {
        const sessionId = randomUUID();
        const runCommandId = `room-open-${commandId}-${randomUUID().slice(0, 8)}`;
        const title = titleFromMessage(prompt) || guest.label;
        const approval = readOnly ? (guest.consultPermission ?? guest.approval) : guest.approval;
        const started = await this.deps.orchestration.start(
          {
            projectId: guest.project.id,
            title: `${room.title} · ${guest.label}`,
            backendId: guest.backendId,
            backendProfileId: guest.profileId,
            agentMemberId: guest.member ? guest.member.id : null,
            ...(guest.model ? { model: guest.model } : {}),
            ...(approval ? { approval } : {}),
          },
          composed.text,
          { kind: 'room', sessionId: room.id },
          { sessionId, commandId: runCommandId },
          { titleSource: TITLE_FROM_PROMPT },
        );
        seatSessionId = started.id;
        effectiveModel = started.model ?? guest.model;
        const run = this.deps.store.listRuns(started.id)[0];
        if (!run) throw new AppError('ROOM_SEND_FAILED', `${title} failed to accept the message`, 500);
        seatRun = run;
      } else {
        seatSessionId = stored!.seatSessionId;
        const runCommandId = `room-msg-${commandId}-${randomUUID().slice(0, 8)}`;
      const seatSession = this.deps.store.findSession(seatSessionId);
      const approval = readOnly
        ? (guest.consultPermission ?? guest.approval)
        : (guest.approval ?? (guest.consultPermission && seatSession?.approval === guest.consultPermission ? guest.defaultApproval : undefined));
      seatRun = approval
        ? this.deps.orchestration.message(seatSessionId, composed.text, runCommandId, { approval })
        : this.deps.orchestration.message(seatSessionId, composed.text, runCommandId);
        effectiveModel = this.deps.store.findSession(seatSessionId)?.model ?? stored!.model ?? guest.model;
      }

      const nextHeard = reopened ? composed.newlyHeardIds : [...(stored?.heard ?? []), ...composed.newlyHeardIds];
      const savedParticipant = this.roomStore.upsertParticipant({
        roomSessionId: room.id,
        id: guest.participantId,
        seatSessionId,
        role: 'guest',
        backendId: guest.backendId,
        backendProfileId: guest.profileId,
        model: effectiveModel,
        memberId: guest.member?.id,
        label: guest.label,
        briefed: true,
        heard: nextHeard,
      });
      this.emit(room.id, { type: 'participant', participant: publicParticipant(savedParticipant) });

      const turn = this.roomStore.insertTurn({
        id: randomUUID(),
        roomSessionId: room.id,
        messageId: commandId,
        participantId: guest.participantId,
        seatSessionId,
        seatRunId: seatRun.id,
        backendId: guest.backendId,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(guest.member ? { memberId: guest.member.id } : {}),
        speakerLabel: guest.label,
        userText: rawText,
        userPrompt: prompt,
        mentions: request.targets,
        ...(afterMainRunId ? { afterMainRunId } : {}),
        status: 'running',
        createdAt,
      });
      this.watchTurn(turn);
      this.emit(room.id, { type: 'turn', turn });
      createdTurns.push(turn);
    }

    let mainRun: Run | undefined;
    if (includeMain) {
      const mainCommandId = `room-main-${commandId}`;
      mainRun = this.deps.orchestration.message(room.id, prompt, mainCommandId);
      if (resolvedGuests.length) {
        this.mainCoAddressees.set(mainRun.id, resolvedGuests.map(item => item.label));
      }
    }

    return { turns: createdTurns, ...(mainRun ? { mainRun } : {}) };
  }

  async cancelTurn(roomSessionId: string, turnId: string): Promise<RoomTurn> {
    const turn = this.roomStore.getTurn(turnId);
    if (!turn || turn.roomSessionId !== roomSessionId) {
      throw new AppError('ROOM_TURN_NOT_FOUND', 'Room turn not found', 404);
    }
    if (turn.status !== 'running' && turn.status !== 'waiting') return turn;
    const inFlight = this.cancelling.get(turn.id);
    if (inFlight) return inFlight;
    const task = this.stopTurn(turn).finally(() => {
      this.cancelling.delete(turn.id);
    });
    this.cancelling.set(turn.id, task);
    return task;
  }

  private async stopTurn(turn: RoomTurn): Promise<RoomTurn> {
    const latest = await stopSeatRun(turn.seatSessionId, turn.seatRunId, {
      findRun: () => this.deps.store.listRuns(turn.seatSessionId).find(item => item.id === turn.seatRunId),
      cancel: this.deps.cancel,
      interruptRun: this.deps.interruptRun,
    });
    if (latest) return (await this.settleTurn(turn, latest)) ?? this.roomStore.getTurn(turn.id) ?? turn;
    const current = this.roomStore.getTurn(turn.id);
    if (current && current.status !== 'running' && current.status !== 'waiting') return current;
    const updated = this.roomStore.updateTurn(turn.id, { status: 'cancelled', completedAt: new Date().toISOString() })!;
    this.unwatchTurn(turn.id);
    this.emit(turn.roomSessionId, { type: 'turn', turn: updated });
    return updated;
  }

  // ---- participant resolution ------------------------------------------------------------

  private ensureMainParticipant(room: Session): StoredRoomParticipant {
    const existing = this.roomStore.getParticipant(room.id, 'main');
    const label = this.mainLabel(room);
    if (existing && existing.label === label && existing.model === room.model) return existing;
    const saved = this.roomStore.upsertParticipant({
      roomSessionId: room.id,
      id: 'main',
      seatSessionId: room.id,
      role: 'main',
      backendId: room.backendId ?? 'claude',
      backendProfileId: room.backendProfileId,
      model: room.model,
      memberId: room.agentMemberId,
      label,
      briefed: existing?.briefed ?? false,
      heard: existing?.heard ?? [],
    });
    if (!existing) this.emit(room.id, { type: 'participant', participant: publicParticipant(saved) });
    return saved;
  }

  private mainLabel(room: Session): string {
    if (room.agentMemberId) {
      const name = this.deps.team?.().find(room.agentMemberId)?.name;
      if (name) return name;
    }
    return room.backendId ? this.deps.label(room.backendId) : 'Agent';
  }

  private async resolveGuest(
    room: Session,
    target: AgentMention,
    catalog: readonly NativeBackendCatalogEntry[],
  ): Promise<{
    participantId: string;
    backendId: NativeBackendId;
    profileId: string;
    model?: string;
    approval?: string;
    defaultApproval?: string;
    consultPermission?: string;
    supportsRiffetTools: boolean;
    forceReadOnly: boolean;
    label: string;
    project: Project;
    member?: AgentMember;
  }> {
    if (target.memberId) {
      if (isPublicSession(room)) {
        throw new AppError('MEMBER_CALL_FORBIDDEN', 'Team members cannot join a shared public chat', 403);
      }
      const member = this.deps.team?.().find(target.memberId);
      if (!member || member.archivedAt) {
        throw new AppError('MEMBER_NOT_FOUND', `Team member ${target.memberId} does not exist or is archived`, 404);
      }
      const resolved = this.resolveMemberBackend(member, catalog);
      if (!resolved) {
        throw new AppError('AGENT_UNAVAILABLE', `No supported Agent backend is available for ${member.name}`, 409);
      }
      const caps = await this.deps.capabilities(resolved.entry.backendId, resolved.profile.id).catch(() => undefined);
      if (!caps || !isStandingMemberBackend({ backendId: resolved.entry.backendId, capabilities: caps })) {
        throw new AppError('ASSISTANT_BACKEND_UNSUPPORTED', `${member.name}'s Agent profile does not support team member isolation`, 409);
      }
      const supportedApproval = member.target?.permissionMode
        && (!member.target.backendId || member.target.backendId === resolved.entry.backendId)
        && caps.supportsPermissionSelection
        && caps.permissions.some(item => item.id === member.target?.permissionMode)
        ? member.target.permissionMode
        : undefined;

      let project: Project;
      let forceReadOnly = false;
      if (member.scope.kind === 'project') {
        const boundIds = member.scope.projectIds ?? [];
        const matchesRoom = boundIds.includes(room.projectId)
          || this.deps.store.originChain(room.projectId).some(id => boundIds.includes(id));
        const projectId = matchesRoom ? room.projectId : (boundIds[0] ?? member.projectId);
        project = this.deps.store.getProject(projectId);
        forceReadOnly = !member.capabilities.workspace;
      } else {
        project = this.deps.store.getProject(member.projectId);
      }

      return {
        participantId: guestParticipantKey(target, resolved.profile.id, resolved.model),
        backendId: resolved.entry.backendId,
        profileId: resolved.profile.id,
        model: resolved.model,
        approval: supportedApproval,
        defaultApproval: caps.supportsPermissionSelection ? defaultBackendPermission(caps) : undefined,
        consultPermission: caps.consultPermission,
        supportsRiffetTools: Boolean(caps.supportsRiffetTools),
        forceReadOnly,
        label: member.name,
        project,
        member,
      };
    }

    const entry = catalog.find(item => item.backendId === target.backendId);
    if (!entry || !entry.available) {
      throw new AppError('AGENT_UNAVAILABLE', `Agent ${target.backendId} is not available`, 409);
    }
    const profile = (target.backendProfileId
      ? entry.profiles.find(item => item.id === target.backendProfileId)
      : undefined)
      ?? entry.profiles.find(item => item.isDefault)
      ?? entry.profiles[0];
    if (!profile) {
      throw new AppError('AGENT_UNAVAILABLE', `No profile is configured for ${entry.label}`, 409);
    }
    const caps = await this.deps.capabilities(entry.backendId, profile.id).catch(() => undefined);
    const project = this.deps.store.getProject(room.projectId);
    const model = target.model?.trim() || undefined;
    return {
      participantId: guestParticipantKey(target, profile.id, model),
      backendId: entry.backendId,
      profileId: profile.id,
      model,
      defaultApproval: caps?.supportsPermissionSelection ? defaultBackendPermission(caps) : undefined,
      consultPermission: caps?.consultPermission,
      supportsRiffetTools: Boolean(caps?.supportsRiffetTools),
      forceReadOnly: false,
      label: target.label?.trim() || entry.label || this.deps.label(entry.backendId),
      project,
    };
  }

  private resolveMemberBackend(
    member: AgentMember,
    catalog: readonly NativeBackendCatalogEntry[],
  ): { entry: NativeBackendCatalogEntry; profile: NativeBackendCatalogEntry['profiles'][number]; model?: string } | undefined {
    const preferredId = member.target?.backendId;
    const preferred = catalog.find(item => item.backendId === preferredId);
    if (preferredId && preferred?.capabilities.supportsStandingMember === false) return undefined;
    const pinned = preferred?.profiles.some(item => item.id === member.target?.profileId && !item.isDefault);
    const eligible = preferred && (preferred.available || pinned) && isStandingMemberBackend(preferred);
    // When a saved pinned Agent profile becomes unavailable, no other agent should receive this member's instructions.
    if (!eligible && keepsSavedBackendWhenUnavailable(preferredId)) return undefined;
    const entry = eligible ? preferred : catalog.find(item => item.available && isStandingMemberBackend(item));
    if (!entry) return undefined;
    const own = preferredId === entry.backendId;
    const profile = (own && member.target?.profileId
      ? entry.profiles.find(item => item.id === member.target!.profileId)
      : undefined)
      ?? entry.profiles.find(item => item.isDefault)
      ?? entry.profiles[0];
    if (!profile) return undefined;
    return { entry, profile, model: own ? member.target?.model : undefined };
  }

  private isSeatAlive(seatSessionId: string): boolean {
    const seat = this.deps.store.findSession(seatSessionId);
    return Boolean(seat && !seat.archivedAt && seat.state !== 'archived');
  }

  // ---- public history collection ---------------------------------------------------------

  private collectPublicEvents(room: Session, mainLabel: string): RoomPublicEvent[] {
    const raw: Array<Omit<RoomPublicEvent, 'index'>> = [];
    const mainOutline = this.deps.timeline.outline(room.id, 'main').turns;
    const mainOutputs = this.deps.timeline.outputs(room.id).items;
    const mainRuns = this.deps.store.listRuns(room.id);
    const runsById = new Map(mainRuns.map(run => [run.id, run]));
    const coveredRunIds = new Set<string>();

    for (const turn of mainOutline) {
      const run = turn.runId ? runsById.get(turn.runId) : undefined;
      if (turn.runId) coveredRunIds.add(turn.runId);
      const inProgress = turn.status === 'running';
      const settled = turn.status === 'completed';
      const stopped = turn.status === 'cancelled' || turn.status === 'interrupted' || turn.status === 'failed';

      let question = run?.native?.input.text ?? '';
      let answer = '';
      if (settled) {
        const direct = this.deps.timeline.turnText(room.id, turn.turn);
        if (direct) {
          if (!question.trim()) question = direct.question;
          answer = direct.answer;
        }
      }
      if (!answer.trim() || !question.trim()) {
        const fallback = this.readTurnFallback(room.id, turn);
        if (!question.trim()) question = fallback.question;
        if (!answer.trim()) answer = fallback.answer;
      }
      if (!question.trim() && !answer.trim()) continue;

      let summary: string | undefined;
      if (settled && answer.trim()) {
        summary = this.deps.summaries?.peek(room.id, turn.turn, answer);
        if (!summary) this.deps.summaries?.warm(room.id, turn.turn);
      }

      const changedFiles = mainOutputs
        .filter(item => item.updatedAt && item.updatedAt >= turn.at && (!turn.endedAt || item.updatedAt <= turn.endedAt))
        .map(item => item.path)
        .slice(0, ROOM_BUDGET.changedFilesPerTurn);
      raw.push({
        id: `main:${turn.runId ?? turn.turn}`,
        at: turn.endedAt ?? turn.at,
        participantId: 'main',
        speakerLabel: mainLabel,
        addressedTo: mainLabel,
        userText: question,
        answerText: answer,
        ...(summary ? { summary } : {}),
        ...(inProgress ? { inProgress: true } : {}),
        ...(stopped ? { stopped: true } : {}),
        ...(changedFiles.length ? { changedFiles } : {}),
      });
    }

    // Fallback: if a main run has not appeared in the folded outline yet (e.g. brand-new running turn),
    // still expose its user prompt so a guest asked right away knows what the conversation is about.
    for (const run of mainRuns) {
      if (coveredRunIds.has(run.id)) continue;
      const prompt = run.native?.input.text?.trim() || run.prompt.trim();
      if (!prompt) continue;
      const ended = endedRun(run, 'room/service.collectPublicEvents');
      raw.push({
        id: `main:${run.id}`,
        at: run.updatedAt || run.createdAt,
        participantId: 'main',
        speakerLabel: mainLabel,
        addressedTo: mainLabel,
        userText: prompt,
        answerText: '',
        ...(!ended ? { inProgress: true } : {}),
      });
    }

    for (const turn of this.roomStore.listTurns(room.id)) {
      const withDraft = this.withDraft(turn);
      if (withDraft.status === 'completed') {
        raw.push(this.turnToPublicEvent(withDraft));
      } else if (withDraft.status === 'running' || withDraft.status === 'waiting') {
        raw.push({
          ...this.turnToPublicEvent(withDraft),
          answerText: withDraft.draftText ?? '',
          inProgress: true,
        });
      } else if ((withDraft.status === 'cancelled' || withDraft.status === 'failed') && withDraft.answerText?.trim()) {
        raw.push({
          ...this.turnToPublicEvent(withDraft),
          stopped: true,
        });
      }
    }

    raw.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id)));
    return raw.map((item, idx) => ({ ...item, index: idx + 1 }));
  }

  private readTurnFallback(sessionId: string, turn: TurnOutlineV3): { question: string; answer: string } {
    const before = turn.endPos !== undefined ? turn.endPos + 1 : Number.MAX_SAFE_INTEGER;
    const rows = this.deps.timeline.page(sessionId, 'main', { before, rows: 120 }).rows.filter(row => row.turn === turn.turn);
    const userRow = rows.find((row): row is Extract<TimelineRow, { kind: 'user' }> => row.kind === 'user' && Boolean(row.text.trim()));
    const assistantRows = rows.filter((row): row is Extract<TimelineRow, { kind: 'assistant' }> => row.kind === 'assistant' && Boolean(row.text.trim()));
    const answerRow = assistantRows.findLast(row => row.phase === 'final_answer')
      ?? assistantRows.findLast(row => row.phase === undefined)
      ?? assistantRows.at(-1);
    return {
      question: userRow?.text.trim() ?? '',
      answer: answerRow?.text.trim() ?? '',
    };
  }

  private turnToPublicEvent(turn: RoomTurn): Omit<RoomPublicEvent, 'index'> {
    return {
      id: `room:${turn.id}`,
      at: turn.completedAt ?? turn.createdAt,
      participantId: turn.participantId,
      speakerLabel: turn.speakerLabel,
      addressedTo: turn.speakerLabel,
      userText: turn.userPrompt,
      answerText: turn.answerText ?? '',
      ...(turn.changedFiles?.length ? { changedFiles: turn.changedFiles } : {}),
    };
  }

  // ---- live turn tracking & settlement ---------------------------------------------------

  private recover(): void {
    for (const turn of this.roomStore.listOpenTurns()) {
      const seat = this.deps.store.findSession(turn.seatSessionId);
      if (!seat || seat.archivedAt) {
        this.roomStore.updateTurn(turn.id, { status: 'cancelled', completedAt: new Date().toISOString() });
        continue;
      }
      const run = this.deps.store.listRuns(turn.seatSessionId).find(item => item.id === turn.seatRunId);
      if (!run) {
        this.roomStore.updateTurn(turn.id, { status: 'failed', error: 'Turn record was lost across restart', completedAt: new Date().toISOString() });
        continue;
      }
      if (endedRun(run, 'room/service.recover')) {
        void this.settleTurn(turn, run);
      } else {
        if (seat.state === 'waiting' && turn.status !== 'waiting') {
          this.roomStore.updateTurn(turn.id, { status: 'waiting' });
        }
        this.watchTurn(turn);
      }
    }
  }

  private onRunChanged(run: Run): void {
    if (this.closed) return;
    const turn = this.roomStore.findTurnBySeatRun(run.sessionId, run.id);
    if (!turn || (turn.status !== 'running' && turn.status !== 'waiting')) return;
    if (endedRun(run, 'room/service.onRunChanged')) {
      void this.settleTurn(turn, run);
    }
  }

  private onSessionState(session: Session): void {
    if (this.closed || session.origin?.kind !== 'room') return;
    const open = this.roomStore.listTurns(session.origin.sessionId ?? '')
      .filter(turn => turn.seatSessionId === session.id && (turn.status === 'running' || turn.status === 'waiting'));
    for (const turn of open) {
      const nextStatus: RoomTurnStatus = session.state === 'waiting' ? 'waiting' : 'running';
      if (nextStatus !== turn.status) {
        const updated = this.roomStore.updateTurn(turn.id, { status: nextStatus });
        if (updated) this.emit(turn.roomSessionId, { type: 'turn', turn: this.withDraft(updated) });
      }
    }
  }

  private watchTurn(turn: RoomTurn): void {
    if (this.watches.has(turn.id)) return;
    const offTimeline = this.deps.timeline.subscribe(turn.seatSessionId, 'main', () => {
      this.scheduleDraftBroadcast(turn.id);
    });
    this.watches.set(turn.id, { offTimeline });
  }

  private unwatchTurn(turnId: string): void {
    const watch = this.watches.get(turnId);
    if (!watch) return;
    if (watch.timer) clearTimeout(watch.timer);
    watch.offTimeline();
    this.watches.delete(turnId);
  }

  private scheduleDraftBroadcast(turnId: string): void {
    const watch = this.watches.get(turnId);
    if (!watch || watch.timer) return;
    watch.timer = setTimeout(() => {
      const current = this.watches.get(turnId);
      if (!current) return;
      current.timer = undefined;
      const turn = this.roomStore.getTurn(turnId);
      if (!turn || (turn.status !== 'running' && turn.status !== 'waiting')) {
        this.unwatchTurn(turnId);
        return;
      }
      const nextDraft = this.readSeatAnswer(turn.seatSessionId, turn.seatRunId).slice(0, ROOM_BUDGET.draftChars);
      if (nextDraft && nextDraft !== current.draftText) {
        current.draftText = nextDraft;
        this.emit(turn.roomSessionId, { type: 'turn', turn: { ...turn, draftText: nextDraft } });
      }
    }, ROOM_BUDGET.draftBroadcastMs);
  }

  private settleTurn(turn: RoomTurn, run: Run): Promise<RoomTurn | undefined> {
    const existing = this.settling.get(turn.id);
    if (existing) return existing;
    const fresh = this.roomStore.getTurn(turn.id);
    if (!fresh || (fresh.status !== 'running' && fresh.status !== 'waiting')) return Promise.resolve(fresh);
    const task = (async () => {
      try {
        const completed = completedRun(run, 'room/service.settleTurn');
        const readAnswer = async () => {
          await this.deps.timeline.ready(turn.seatSessionId, 'main').catch(() => undefined);
          return this.readSeatAnswer(turn.seatSessionId, turn.seatRunId);
        };
        const answer = completed
          ? await settleTurnAnswer(readAnswer)
          : await readAnswer();

        const changedFiles = this.readTurnChangedFiles(turn.seatSessionId, run.createdAt);
        const status: RoomTurnStatus = completed ? 'completed' : isCancelledRun(run, 'room/service.settleTurn.cancelled') ? 'cancelled' : 'failed';
        const seat = this.deps.store.findSession(turn.seatSessionId);
        const updated = this.roomStore.updateTurn(turn.id, {
          status,
          ...(answer ? { answerText: answer } : {}),
          ...(changedFiles.length ? { changedFiles } : {}),
          ...(status === 'failed' ? { error: run.error ?? `Turn ended ${run.state}` } : { error: null }),
          ...(seat?.model ? { model: seat.model } : {}),
          completedAt: new Date().toISOString(),
        });
        this.unwatchTurn(turn.id);
        if (updated) {
          this.emit(turn.roomSessionId, { type: 'turn', turn: updated });
        }
        return updated ?? this.roomStore.getTurn(turn.id);
      } catch (error) {
        this.deps.log?.('room turn settlement failed', { err: error, turnId: turn.id });
        return this.roomStore.getTurn(turn.id);
      } finally {
        this.settling.delete(turn.id);
      }
    })();
    this.settling.set(turn.id, task);
    return task;
  }

  private readSeatAnswer(seatSessionId: string, seatRunId: string): string {
    const run = this.deps.store.listRuns(seatSessionId).find(item => item.id === seatRunId);
    const turn = (run && this.deps.timeline.runTurn ? this.deps.timeline.runTurn(run) : undefined)
      ?? this.deps.timeline.outline(seatSessionId, 'main').turns.findLast(item => item.runId === seatRunId);
    if (!turn) return '';
    const direct = this.deps.timeline.turnText(seatSessionId, turn.turn)?.answer;
    if (direct?.trim()) return direct.trim();
    const before = turn.endPos !== undefined ? turn.endPos + 1 : Number.MAX_SAFE_INTEGER;
    const page = this.deps.timeline.page(seatSessionId, 'main', { before, rows: 120 });
    return page.rows
      .filter(row => row.turn === turn.turn)
      .findLast((row): row is Extract<TimelineRow, { kind: 'assistant' }> => row.kind === 'assistant' && Boolean(row.text.trim()))
      ?.text.trim() ?? '';
  }

  private readTurnChangedFiles(seatSessionId: string, sinceIso: string): string[] {
    try {
      return this.deps.timeline.outputs(seatSessionId).items
        .filter(item => !item.updatedAt || item.updatedAt >= sinceIso)
        .map(item => item.path)
        .slice(0, ROOM_BUDGET.changedFilesPerTurn);
    } catch {
      return [];
    }
  }

  private withDraft(turn: RoomTurn): RoomTurn {
    const draft = this.watches.get(turn.id)?.draftText;
    return draft && (turn.status === 'running' || turn.status === 'waiting') ? { ...turn, draftText: draft } : turn;
  }

  private emit(roomSessionId: string, event: RoomStreamEvent): void {
    const group = this.listeners.get(roomSessionId);
    if (!group?.size) return;
    for (const listener of group) {
      try { listener(event); } catch { /* ignore subscriber error */ }
    }
  }
}
