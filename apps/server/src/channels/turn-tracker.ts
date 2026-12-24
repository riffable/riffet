import type { NativeInteraction, NativeStatus, Run } from '../../../../packages/contracts/src/index.js';
import type { TimelineRow } from '../../../../packages/contracts/src/sync.js';
import { CHANNEL_READ_BUDGET, CHANNEL_SEND_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { ChannelCardOptions } from '../../../../packages/contracts/src/channels.js';
import { accountRules, chatKey, effectiveRules, type StoredSurface } from './bindings.js';
import { streamedStops } from '../native/stop-receipt.js';
import { currentMessageRun, earlierParticipant, groupMessage } from './senders.js';
import { followSession } from './follow.js';
import { completedRun, inferredEnd, isTerminalRun, projectTurn } from './projector.js';
import { answerFiles, closingAddress } from './answer-files.js';
import { logOutboundRedaction, type OutboundRedaction } from '../settings/outbound-redaction.js';
import type { ChannelModelPicker } from './model-picker.js';
import {
  errorMessage, KIB, MIB, MODEL_NAMES_FINAL_WAIT_MS, PERSIST_EVERY_MS, PUSH_DELAY_MS,
  type ChannelSharedState, type SessionFollow, type Tracker,
} from './shared.js';
import type { ChannelAddress, ChannelConnection, InteractionView, ReplyAnchor, TurnFile, TurnSurface, TurnView } from './types.js';

export class ChannelTurnTracker {
  constructor(
    private readonly state: ChannelSharedState,
    private readonly models: ChannelModelPicker,
  ) {}

  /** The card options of the chat's bot, with what the chat overrides. */
  private cardOf(address: { account: string; chatId: string }): ChannelCardOptions {
    const account = this.state.bindings.accounts().find(item => item.id === address.account);
    return account ? effectiveRules(account, this.state.bindings.chat(chatKey(address.account, address.chatId))).card : accountRules({}).card;
  }

  current(sessionId: string): Run | undefined {
    const { store, nativeBackends } = this.state.deps;
    return currentMessageRun(store.listActiveRuns(sessionId), nativeBackends.status(sessionId));
  }

  /** Select a recipient for the final reply, never send a freestanding agent-authored notification. */
  async mention(sessionId: string, requestRef: string, target: { ref: string } | { message: string }): Promise<boolean> {
    const run = this.current(sessionId);
    const tracker = run && this.state.trackers.get(run.id);
    if (!tracker || tracker.finishing || tracker.source !== 'channel') return false;
    const message = groupMessage(run, tracker.address);
    if (!message || message.requestRef !== requestRef) return false;
    let id: string | undefined;
    if ('ref' in target) {
      id = message.senderRef === target.ref ? message.senderId : message.initiatorRef === target.ref ? message.initiatorId
        : message.mentions?.find(person => person.ref === target.ref)?.id;
    } else {
      if (!tracker.anchor) return false;
      id = (await earlierParticipant(this.state.connectionOf(message.account), message, tracker.anchor.messageId, target.message))?.id;
      if (tracker.finishing || this.state.trackers.get(tracker.runId) !== tracker || this.current(sessionId)?.id !== tracker.runId) return false;
    }
    if (!id) return false;
    tracker.mentionUserId = id;
    if (tracker.surface) this.persist(tracker, tracker.surface);
    return true;
  }

  runChanged(run: Run): void {
    if (this.state.isClosed()) return;
    const tracker = this.state.trackers.get(run.id);
    if (tracker) {
      // Coalesce a guessed end with the provider outcome just like a streaming update.
      if (isTerminalRun(run) && !inferredEnd(run)) void this.finalize(tracker);
      else this.schedule(tracker);
      return;
    }
    if (this.restoring.has(run.id)) return;
    // /new can move the topic to a new session while the original card still awaits its outcome.
    const record = this.state.bindings.correction(run.id);
    if (record) {
      const connection = this.state.connectionOf(record.account);
      if (connection && !inferredEnd(run)) void this.restore(record, connection);
    } else if (!isTerminalRun(run)) this.track(run);
  }

  track(run: Run, resumed?: { surface: TurnSurface; address: ChannelAddress; anchor?: ReplyAnchor; source: TurnView['source'] }): Tracker | undefined {
    if (this.state.trackers.has(run.id)) return this.state.trackers.get(run.id);
    const address = resumed?.address ?? this.state.bindings.addressOf(run.sessionId);
    const runtime = address && this.state.runtimes.get(address.account);
    if (!address || !runtime) return undefined;
    if (!resumed && !runtime.resumed) { runtime.pending.add(run.id); return undefined; }
    const own = this.state.anchors.get(run.commandId) ?? (groupMessage(run, address) && run.native?.intent !== 'steer'
      ? { messageId: run.commandId, inThread: true } : undefined);
    this.state.anchors.delete(run.commandId);
    const source = resumed?.source ?? (own ? 'channel' : 'other-client');
    if (!resumed && source === 'other-client' && runtime.provider?.capabilities.mirrorOtherClients === false) return undefined;
    const anchor = resumed ? resumed.anchor : own ?? this.state.threadAnchor(run.sessionId, address);
    const stopRef = this.state.addRef({ kind: 'stop', account: address.account, sessionId: run.sessionId, runId: run.id });
    const tracker: Tracker = { runId: run.id, sessionId: run.sessionId, commandId: run.commandId, address, source, ...(anchor ? { anchor } : {}), ...(resumed ? { surface: resumed.surface } : {}), finishing: false, stopRef };
    this.state.trackers.set(run.id, tracker);
    if (!isTerminalRun(run)) this.hold(tracker);
    this.schedule(tracker);
    return tracker;
  }

  trackPending(runId: string): void {
    let run: Run;
    try { run = this.state.deps.store.getRun(runId); } catch { return; }
    const tracker = this.track(run);
    if (tracker && isTerminalRun(run)) void this.finalize(tracker);
  }

  scheduleForSession(sessionId: string): void {
    for (const tracker of this.state.trackers.values()) if (tracker.sessionId === sessionId) this.schedule(tracker);
  }

  private hold(tracker: Tracker): void {
    let follow = this.state.follows.get(tracker.sessionId);
    if (!follow) {
      const created: SessionFollow = {
        sessionId: tracker.sessionId, trackers: new Set(), waiting: false, answered: new Set(), chain: Promise.resolve(),
        following: followSession({ ingest: this.state.deps.ingest, timeline: this.state.deps.timeline, control: (id, listener) => this.state.deps.nativeBackends.watchControl(id, listener) }, tracker.sessionId, {
          rows: () => { for (const id of created.trackers) { const item = this.state.trackers.get(id); if (item) this.schedule(item); } },
          status: status => this.onStatus(created, status),
          context: context => {
            // An empty frame still reports the effective window, including after a compaction.
            const next = context && context.size > 0 && context.used >= 0 ? { used: context.used, size: context.size } : undefined;
            if (next?.used === created.context?.used && next?.size === created.context?.size) return;
            created.context = next;
            for (const id of created.trackers) { const item = this.state.trackers.get(id); if (item) this.schedule(item); }
          },
          controlFailed: error => console.warn('[channels] following without live status', errorMessage(error)),
        }),
      };
      this.state.follows.set(tracker.sessionId, follow = created);
    }
    follow.trackers.add(tracker.runId);
  }

  private onStatus(follow: SessionFollow, status: NativeStatus): void {
    follow.waiting = Boolean(status.interaction);
    for (const id of follow.trackers) { const tracker = this.state.trackers.get(id); if (tracker) this.schedule(tracker); }
    this.syncInteraction(follow, status.interaction);
  }

  private schedule(tracker: Tracker): void {
    if (tracker.finishing || tracker.timer) return;
    tracker.timer = setTimeout(() => { tracker.timer = undefined; void this.push(tracker); }, PUSH_DELAY_MS);
    tracker.timer.unref?.();
  }

  private ownTurn(run: Run) {
    const turn = this.state.deps.timeline.runTurn(run);
    return turn?.runId === run.id ? turn : undefined;
  }

  private viewOf(tracker: Tracker, run: Run, final = false): TurnView {
    const { store, timeline } = this.state.deps;
    const session = store.getSession(tracker.sessionId);
    const turn = this.ownTurn(run);
    const rows = turn ? timeline.page(session.id, 'main', { from: turn.startPos, rows: 500, bytes: MIB }).rows.filter(row => row.turn === turn.turn) : [];
    const subagentRows = new Map<string, { rows: TimelineRow[]; truncated: boolean }>();
    for (const row of rows) {
      if (row.kind !== 'tool' || !row.subagent?.lane) continue;
      if (!final && row.subagent.running) continue;
      const page = timeline.page(session.id, row.subagent.lane, { before: Number.MAX_SAFE_INTEGER, rows: 24, bytes: 64 * KIB });
      subagentRows.set(row.key, { rows: page.rows, truncated: page.hasBefore });
    }
    const finalAnswer = final && turn && completedRun(run, 'channels/turn-tracker.finalAnswer') ? timeline.turnText(session.id, turn.turn)?.answer : undefined;
    const agentName = this.models.backendName(session);
    const modelName = this.models.modelName(session);
    const models = this.models.modelEntry(session)?.models;
    const active = this.state.follows.get(session.id);
    const follow = active?.trackers.has(run.id) ? active : undefined;
    let context = follow?.context;
    // A restored card has no live subscription. Only reuse the window, never a later turn's usage.
    if (final && !context?.used && run.native?.nativeSessionId && run.native.nativeSessionId === session.nativeSessionId) {
      const size = follow ? context?.size : store.getNativeContext(session.id, session.nativeSessionId)?.size;
      const used = size && this.state.deps.lastPromptTokens(run);
      if (size && used) context = { used, size };
    }
    const redactions: OutboundRedaction['hits'] = {};
    const stop = final && run.state === 'interrupted' && !inferredEnd(run)
      ? streamedStops(store, session.id).findLast(item => item.runId === run.id && item.state === 'stopped')
      : undefined;
    const view = projectTurn({ redactions, session, run, rows, stop, ...(subagentRows.size ? { subagentRows } : {}), source: tracker.source, root: this.state.projectOf(session.projectId)?.cwd, waiting: follow?.waiting, stopRef: tracker.stopRef, card: this.cardOf(tracker.address), ...(agentName ? { agentName } : {}), ...(modelName ? { modelName } : {}), ...(models?.length ? { models } : {}), ...(context ? { context } : {}), ...(finalAnswer ? { finalAnswer } : {}) });
    const message = final && tracker.source === 'channel' && groupMessage(run, tracker.address);
    if (message) {
      const targets = new Set<string>();
      const supportsMentions = this.state.runtimes.get(message.account)?.provider?.meta?.card?.mentionOnComplete;
      if (view.status === 'failed' || (view.status === 'completed' && supportsMentions && view.card.mentionOnComplete)) targets.add(message.senderId);
      if (view.status === 'completed' && tracker.mentionUserId) targets.add(tracker.mentionUserId);
      if (targets.size) view.mentionUserIds = [...targets];
    }
    if (final) logOutboundRedaction('im', session.id, redactions);
    return view;
  }

  /** Explicit selections take priority. An unstructured confirmation can only address a verified
   * bound participant who actually spoke earlier in the same thread. It never grants permission. */
  private async addressParticipant(tracker: Tracker, view: TurnView, connection?: ChannelConnection): Promise<void> {
    if (tracker.source !== 'channel' || tracker.address.chatType !== 'group' || !tracker.anchor ||
        !this.state.runtimes.get(tracker.address.account)?.provider?.meta?.card?.mentionOnComplete) return;
    const line = closingAddress(view.answer);
    if (!line) return;
    const { store } = this.state.deps;
    const run = store.getRun(tracker.runId);
    const message = groupMessage(run, tracker.address);
    if (!message || tracker.mentionUserId === message.senderId) return;
    const candidates = new Map<string, { name: string; previous?: string }>();
    const remember = (id?: string, name?: string, previous?: string) => {
      if (id && name && name !== id && !candidates.has(id) && line.startsWith(`@${name} `)) candidates.set(id, { name, previous });
    };
    remember(message.senderId, message.senderName);
    const recent = store.listRecentNativeRuns(run.sessionId, CHANNEL_READ_BUDGET.pageMax);
    const index = recent.findIndex(item => item.id === run.id);
    if (index !== -1) {
      for (const item of recent.slice(index + 1)) {
        const earlier = groupMessage(item, tracker.address);
        if (earlier) remember(earlier.senderId, earlier.senderName, item.commandId);
      }
    }
    remember(message.initiatorId, message.initiatorName);
    for (const person of message.mentions ?? []) remember(person.id, person.name);
    if (candidates.size !== 1) return;
    const [id, { name, previous }] = [...candidates][0]!;
    if (id === message.senderId) return;
    if (tracker.mentionUserId) {
      if (tracker.mentionUserId !== id) return;
    } else {
      const question = line.slice(name.length + 2);
      if (!previous || !/^(?:(?:请|麻烦)?(?:确认|授权|审批|批准|同意)|(?:please )?(?:confirm|approve)\b)/i.test(question) ||
          !/[?？]$/.test(question) || !this.state.identities.isBound(message.account, id)) return;
      const sender = await earlierParticipant(connection, message, tracker.anchor.messageId, previous);
      if (sender?.id !== id || (sender.name && sender.name !== name) || !this.state.identities.isBound(message.account, id)) return;
      view.mentionUserIds = [...(view.mentionUserIds ?? []), id];
    }
    view.addressedUser = { id, name };
  }

  private async answerFiles(sessionId: string, answer: string): Promise<TurnFile[]> {
    const { store, workspace, nativeBackends } = this.state.deps;
    const project = this.state.projectOf(store.getSession(sessionId).projectId);
    return project ? answerFiles(answer, project, workspace, nativeBackends.catalog.imageHomes().generated) : [];
  }

  private ensureSurface(tracker: Tracker, view: TurnView): Promise<TurnSurface | undefined> {
    if (tracker.surface) return Promise.resolve(tracker.surface);
    const connection = this.state.connectionOf(tracker.address.account);
    if (!connection) return Promise.resolve(undefined);
    tracker.opening ??= connection.openTurn(tracker.address, view, tracker.anchor).then(surface => { tracker.surface = surface; return surface; }, error => {
      console.warn('[channels] could not open the turn card', errorMessage(error));
      tracker.opening = undefined;
      return undefined;
    });
    return tracker.opening;
  }

  private persist(tracker: Tracker, surface: TurnSurface, correctionUntil?: number): void {
    const state = surface.state();
    const json = JSON.stringify([state, tracker.mentionUserId]);
    if (!correctionUntil && json === tracker.persisted) return;
    const cot = state.data.cot as { messageId?: unknown } | undefined;
    const ids = JSON.stringify([state.data.messageId, state.data.extra, cot?.messageId, tracker.mentionUserId]);
    const now = Date.now();
    const idsMoved = tracker.persisted === undefined || ids !== tracker.persistedIds;
    if (!correctionUntil && !idsMoved && now - (tracker.persistedAt ?? 0) < PERSIST_EVERY_MS) return;
    tracker.persisted = json;
    tracker.persistedAt = now;
    tracker.persistedIds = ids;
    this.state.bindings.setSurface({ account: tracker.address.account, address: tracker.address, sessionId: tracker.sessionId, runId: tracker.runId, source: tracker.source, ...(tracker.anchor ? { anchor: tracker.anchor } : {}), state, ...(tracker.mentionUserId ? { mentionUserId: tracker.mentionUserId } : {}), ...(correctionUntil ? { correctionUntil } : {}) });
  }

  private async push(tracker: Tracker): Promise<void> {
    if (tracker.finishing) return;
    let view: TurnView;
    try {
      const run = this.state.deps.store.getRun(tracker.runId);
      if (isTerminalRun(run)) return this.finalize(tracker);
      view = this.viewOf(tracker, run);
    } catch { return; }
    const surface = await this.ensureSurface(tracker, view);
    if (!surface || tracker.finishing) return;
    surface.update(view);
    this.persist(tracker, surface);
  }

  private async finalize(tracker: Tracker): Promise<void> {
    if (tracker.finishing) return;
    tracker.finishing = true;
    clearTimeout(tracker.timer);
    tracker.timer = undefined;
    let awaitingCorrection = false;
    const connection = this.state.connectionOf(tracker.address.account);
    try {
      await this.state.deps.ingest.read(tracker.sessionId)?.catch(() => undefined);
      await this.state.deps.timeline.ready(tracker.sessionId, 'main').catch(() => undefined);
      try {
        const turn = this.ownTurn(this.state.deps.store.getRun(tracker.runId));
        if (turn) {
          const rows = this.state.deps.timeline.page(tracker.sessionId, 'main', { from: turn.startPos, rows: 500, bytes: MIB }).rows.filter(row => row.turn === turn.turn);
          const lanes = [...new Set(rows.flatMap(row => row.kind === 'tool' && row.subagent?.lane ? [row.subagent.lane] : []))];
          if (lanes.length) await Promise.allSettled(lanes.map(lane => this.state.deps.timeline.ready(tracker.sessionId, lane)));
        }
      } catch { /* best-effort subagent lane catch-up */ }
      try {
        const loading = this.models.modelEntry(this.state.deps.store.getSession(tracker.sessionId))?.loading;
        if (loading) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([loading, new Promise<void>(resolve => { timer = setTimeout(resolve, MODEL_NAMES_FINAL_WAIT_MS); timer.unref?.(); })]);
          clearTimeout(timer);
        }
      } catch { /* the session is gone; the lost view follows */ }
      let view: TurnView;
      try {
        const run = this.state.deps.store.getRun(tracker.runId);
        if (!isTerminalRun(run)) {
          tracker.finishing = false;
          this.schedule(tracker);
          return;
        }
        view = this.viewOf(tracker, run, true);
        awaitingCorrection = inferredEnd(run);
      } catch { view = this.lostView(tracker); }
      if (view.status === 'completed' && view.answer) {
        const [files] = await Promise.all([
          this.answerFiles(tracker.sessionId, view.answer).catch(() => []),
          this.addressParticipant(tracker, view, connection).catch(() => undefined),
        ]);
        if (files.length) view = { ...view, files };
      }
      const surface = await this.ensureSurface(tracker, view);
      if (surface) {
        // Keep a recovery point even when the turn finished before the first streaming push.
        this.persist(tracker, surface);
        try { await surface.finish(view); }
        catch (error) { this.persist(tracker, surface); throw error; }
        if (awaitingCorrection) this.persist(tracker, surface, Date.now() + CHANNEL_SEND_BUDGET.correctionTtlMs);
        else this.state.bindings.removeSurface(tracker.runId);
      } else if (connection && (view.answer || view.error)) {
        await connection.send(tracker.address, [view.answer, view.error].filter(Boolean).join('\n\n'), tracker.anchor);
        this.state.bindings.removeSurface(tracker.runId);
      }
      if (tracker.anchor && tracker.source === 'channel') void connection?.acknowledge(tracker.anchor, view.status === 'completed' ? 'done' : 'failed').catch(() => undefined);
    } catch (error) {
      console.warn('[channels] could not finish the turn card', errorMessage(error));
    } finally {
      if (tracker.finishing) this.release(tracker);
    }
    // The outcome may have changed during openTurn or finish, while this tracker was closing.
    if (awaitingCorrection && !this.state.isClosed()) {
      let latest: Run;
      try { latest = this.state.deps.store.getRun(tracker.runId); } catch { return; }
      if (!inferredEnd(latest)) this.runChanged(latest);
    }
  }

  private lostView(tracker: Pick<Tracker, 'sessionId' | 'runId' | 'source' | 'address'>): TurnView {
    return { sessionId: tracker.sessionId, runId: tracker.runId, title: '会话', status: 'interrupted', source: tracker.source, steps: [], answer: '', error: '会话已不存在', card: this.cardOf(tracker.address), footer: {} };
  }

  private release(tracker: Tracker): void {
    this.state.trackers.delete(tracker.runId);
    this.state.refs.delete(tracker.stopRef);
    const follow = this.state.follows.get(tracker.sessionId);
    if (!follow) return;
    follow.trackers.delete(tracker.runId);
    if (follow.trackers.size) return;
    this.state.follows.delete(tracker.sessionId);
    follow.chain = follow.chain.then(() => this.closeShown(follow, 'cancelled')).catch(() => undefined).finally(() => follow.following.close());
  }

  syncInteraction(follow: SessionFollow, next: NativeInteraction | undefined): void {
    follow.chain = follow.chain.then(() => this.drawInteraction(follow, next)).catch(error => console.warn('[channels] interaction card failed', errorMessage(error)));
  }

  interactionView(interaction: NativeInteraction, ref: string, closed?: InteractionView['closed']): InteractionView {
    return { kind: 'interaction', interaction, ref, ...(closed ? { closed } : {}) };
  }

  private async drawInteraction(follow: SessionFollow, next: NativeInteraction | undefined): Promise<void> {
    const address = this.state.bindings.addressOf(follow.sessionId);
    const connection = address && this.state.connectionOf(address.account);
    if (!address || !connection) return;
    const shown = follow.shown;
    if (shown && next && shown.interaction.id === next.id) {
      if (shown.interaction.revision === next.revision) return;
      const ref = this.state.addRef({ kind: 'interaction', account: address.account, sessionId: follow.sessionId, interactionId: next.id, revision: next.revision });
      shown.interaction = next;
      shown.ref = ref;
      shown.refs.push(ref);
      await connection.updateInteraction(shown.sent, this.interactionView(next, ref));
      return;
    }
    if (shown) await this.closeShown(follow, [...follow.answered].some(key => key.startsWith(`${shown.interaction.id}\n`)) ? 'answered' : 'answered-elsewhere');
    if (!next) return;
    const ref = this.state.addRef({ kind: 'interaction', account: address.account, sessionId: follow.sessionId, interactionId: next.id, revision: next.revision });
    const run = this.current(follow.sessionId);
    const tracker = run && this.state.trackers.get(run.id);
    const anchor = tracker?.anchor ?? this.state.threadAnchor(follow.sessionId, address);
    const message = groupMessage(run, address);
    const view = this.interactionView(next, ref);
    if (message && tracker?.source === 'channel') {
      const question = next.kind === 'question' || next.kind === 'choice';
      if (question) view.mentionUserIds = [message.senderId];
      else {
        // Only name an approver already seen in this group. Keep the bot's other bound identities private.
        const owners = new Set(this.state.identities.list().filter(person => person.account === address.account).map(person => person.userId));
        const approver = [message.senderId, message.initiatorId, ...(message.mentions ?? []).map(item => item.id)].find(id => id && owners.has(id))
          ?? this.state.deps.store.listRecentNativeRuns(follow.sessionId, CHANNEL_READ_BUDGET.pageDefault)
            .map(recent => groupMessage(recent, address)?.senderId).find(id => id && owners.has(id));
        if (approver) view.mentionUserIds = [approver];
      }
    }
    follow.shown = { ref, refs: [ref], interaction: next, sent: await connection.showInteraction(address, view, anchor) };
  }

  private async closeShown(follow: SessionFollow, outcome: NonNullable<InteractionView['closed']>['outcome']): Promise<void> {
    const shown = follow.shown;
    if (!shown) return;
    follow.shown = undefined;
    for (const ref of shown.refs) this.state.refs.delete(ref);
    const address = this.state.bindings.addressOf(follow.sessionId);
    const connection = address && this.state.connectionOf(address.account);
    if (connection) await connection.updateInteraction(shown.sent, this.interactionView(shown.interaction, shown.ref, { outcome })).catch(() => undefined);
  }

  /** Reserve the run until resumeTurn has handed its original card to a tracker. */
  private readonly restoring = new Set<string>();

  private async restore(record: StoredSurface, connection: ChannelConnection): Promise<void> {
    const existing = this.state.trackers.get(record.runId);
    if (existing?.surface || existing?.opening || this.restoring.has(record.runId)) return;
    this.restoring.add(record.runId);
    let tracker: Tracker | undefined;
    let run: Run | undefined;
    try {
      if (record.correctionUntil !== undefined) {
        try { run = this.state.deps.store.getRun(record.runId); }
        catch { this.state.bindings.removeSurface(record.runId); return; }
        if (inferredEnd(run)) return;
      }
      const surface = await connection.resumeTurn(record.address, record.state);
      if (!surface) { this.state.bindings.removeSurface(record.runId); return; }
      try { run = this.state.deps.store.getRun(record.runId); } catch { run = undefined; }
      if (run) tracker = this.track(run, { surface, address: record.address, source: record.source, ...(record.anchor ? { anchor: record.anchor } : {}) });
      if (!tracker) {
        await surface.finish(this.lostView(record));
        this.state.bindings.removeSurface(record.runId);
        return;
      }
      tracker.surface ??= surface;
      tracker.mentionUserId ??= record.mentionUserId;
    } catch (error) {
      console.warn('[channels] could not resume the turn card', errorMessage(error));
      return;
    } finally {
      this.restoring.delete(record.runId);
    }
    if (run && isTerminalRun(run)) await this.finalize(tracker);
  }

  async resume(account: string, connection: ChannelConnection): Promise<void> {
    for (const record of this.state.bindings.surfaces()) {
      if (record.address.account === account) await this.restore(record, connection);
    }
  }
}
