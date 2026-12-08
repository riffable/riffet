import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import type { NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import { activityId, activityOfEvent } from '../../journal/activity.js';
import { turnMetaId, type LaneWriter, type TurnEndStatus } from '../../journal/ingest.js';
import { transcriptBatch } from '../shared/transcript-batch.js';
import { captureTranscriptFile, transcriptLines } from '../shared/transcript-file.js';
import { ClaudeActivities, type ClaudeActivitiesState } from './activity.js';
import { NO_TIME, OpenCalls, READ_CHUNK, RETAIN_ENDED, STEP_MS, applyClaudeTurnBoundary, cursorTurn, giveWay, parseLineText, parseScannedRow, record, type Cursor, type Turn } from './lane-read.js';
import { mapRow, readImageSnapshot, type MapperState } from './row-mapper.js';
import { claudeApiFailure, claudeFailureText, claudeRowSignals, imageSnapshotFile, MAX_IMAGE_SNAPSHOT_ROW_BYTES, string, subagentSettles, subagentWake, toolResultImages, toolResultsOf } from './rows.js';
import type { ClaudeSubagentMeta as SubagentMeta } from './subagents.js';

interface ClaudeTranscriptRepairsDeps {
  sessionId(): string;
  session(): Session;
  nativeSessionId(): string | undefined;
  exited(): string | undefined;
}

export class ClaudeTranscriptRepairs {
  constructor(private readonly deps: ClaudeTranscriptRepairsDeps) {}

  /** Add image references to existing Read results once, preserving their turn, path and other content. */
  async repairReadImages(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, signal?: AbortSignal): Promise<boolean> {
    if (cursor.imageSnapshots === 1) return true;
    const sessionId = this.deps.nativeSessionId();
    for (let f = 0; f <= cursor.f; f += 1) {
      const path = files[f];
      const snapshotFile = path && imageSnapshotFile(path, w.lane);
      if (!path || !snapshotFile) continue;
      const stamp = await captureTranscriptFile(path).catch(() => undefined);
      if (!stamp) continue;
      const end = f === cursor.f ? Math.min(stamp.size, cursor.o) : stamp.size;
      let position = 0, since = performance.now();
      const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
      const scanSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      while (position < end) {
        if (signal?.aborted) return false;
        const batch = await transcriptBatch(path, position, Math.min(end - position, READ_CHUNK), scanSignal, () => true, {
          stamp, maxLineBytes: MAX_IMAGE_SNAPSHOT_ROW_BYTES,
        });
        const changes: NativeWorkbenchEvent[] = [];
        for (const line of batch.lines) {
          if (line.end > end) break;
          if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); if (signal?.aborted) return false; }
          if (!line.text?.includes('"image"')) continue;
          const row = parseLineText(line.text);
          if (!row || w.lane === 'main' && (row.isSidechain === true || row.agentId !== undefined)) continue;
          const uuid = string(row.uuid) ?? `line-${line.start}`;
          const snapshotRef = snapshotFile(line.start, line.end - line.start);
          if (!snapshotRef) continue;
          for (const [resultIndex, part] of toolResultsOf(row).entries()) {
            const toolUseId = string(part.tool_use_id);
            if (!toolUseId || part.is_error === true) continue;
            const nativeId = `claude:${sessionId ?? this.deps.sessionId()}:${uuid}:${resultIndex}`;
            const event = w.event(nativeId);
            if (event?.type !== 'tool_call_update' || event.data.toolName !== 'Read'
              || event.data.toolCallId !== toolUseId || event.data.status !== 'completed' || !Array.isArray(event.data.content)) continue;
            const images = toolResultImages(part.content).slice(0, 4);
            let imageIndex = 0, changed = false;
            const content = event.data.content.map((item: unknown) => {
              const wrapper = record(item);
              const image = record(wrapper?.content);
              if (image?.type !== 'image') return item;
              const index = imageIndex++;
              if (image.snapshot) return item;
              const snapshot = readImageSnapshot(record(images[index]?.source), () => snapshotRef(uuid, toolUseId, index, nativeId), image);
              if (!snapshot) return item;
              changed = true;
              return { ...wrapper, content: snapshot };
            });
            if (changed) changes.push({ ...event, data: { ...event.data, content } });
          }
        }
        if (changes.length) w.commit({ events: changes, cursor: w.cursor, reproject: true });
        position = batch.end;
        if (batch.eof) break;
      }
    }
    if (signal?.aborted) return false;
    w.commit({ events: [], cursor: JSON.stringify({ ...cursor, imageSnapshots: 1 }) });
    return true;
  }

  /** Recover only omitted Skill activities before an old cursor; never replay input or unrelated events. */
  async recoverForkActivities(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, metas: readonly SubagentMeta[], signal?: AbortSignal): Promise<boolean> {
    const targets = metas.flatMap(meta => {
      if (!meta.fork || !meta.background || meta.parentAgentId || w.event(activityId('claude', meta.agentId))) return [];
      const result = w.event(`claude:${this.deps.nativeSessionId()}:${meta.fork.resultUuid}:0`);
      return result?.type === 'tool_call_update' && result.data.toolCallId === meta.toolUseId && result.data.status === 'completed' ? [{ meta, result }] : [];
    });
    if (!targets.length) return true;
    const activities = new ClaudeActivities(this.deps.sessionId());
    const mapper: MapperState = { turnAt: '', calls: new OpenCalls(), tasks: new Map(), activities };
    for (let f = 0; f <= cursor.f; f += 1) {
      const file = files[f];
      if (!file) continue;
      const stamp = await captureTranscriptFile(file).catch(() => undefined);
      if (!stamp) return false;
      const end = f === cursor.f ? Math.min(stamp.size, cursor.o) : stamp.size;
      let since = performance.now();
      for await (const line of transcriptLines(file, { stamp, end, signal, allowAppend: true })) {
        const row = await parseScannedRow(file, stamp, line, signal);
        if (row && row.isSidechain !== true && row.agentId === undefined) mapRow(row, line.start, this.deps.session(), mapper, {});
        if (performance.now() - since >= STEP_MS) { await giveWay(); since = performance.now(); }
        if (signal?.aborted) return false;
      }
    }
    const exited = this.deps.exited();
    for (const { meta } of targets) {
      const id = activityId('claude', meta.agentId);
      if (meta.finished || meta.stopped) activities.ended(id, meta.stopped ? 'stopped' : 'completed', meta.at);
      else if (exited) activities.ended(id, 'unknown', exited);
    }
    const recovered = activities.state();
    const ids = new Set(targets.map(({ meta }) => activityId('claude', meta.agentId)));
    const items = recovered.items.filter(item => ids.has(item.id));
    if (!items.length) return true;
    const old = cursor.s.m.x ?? { items: [] };
    const merged: ClaudeActivitiesState = {
      ...old, items: [...old.items.filter(item => !ids.has(item.id)), ...items],
      runs: [...(old.runs ?? []).filter(([id]) => !ids.has(id)), ...(recovered.runs ?? []).filter(([id]) => ids.has(id))],
      byToolCall: [...(old.byToolCall ?? []).filter(([, id]) => !ids.has(id)), ...(recovered.byToolCall ?? []).filter(([, id]) => ids.has(id))],
      agentsOver: [...new Set([...(old.agentsOver ?? []).filter(id => !ids.has(activityId('claude', id))), ...(recovered.agentsOver ?? []).filter(id => ids.has(activityId('claude', id)))])],
    };
    const next: Cursor = { ...cursor, s: { ...cursor.s, m: { ...cursor.s.m, x: merged } } };
    // Activities enter through the writer's ledger; `writeActivity` resolves each activity's issuing
    // turn from its `toolCallId` without touching turn lifecycle markers.
    w.transaction(() => {
      for (const activity of items) w.activities.apply(activity);
      w.commit({ events: [], cursor: JSON.stringify(next) });
    });
    return true;
  }

  /**
   * Upgrade an already-read lane once. Only rows which the old classifier demonstrably got wrong
   * are revised; control-path stops, receipt ownership, unrelated rows and the generation survive.
   * Scan into memory before writing so an interrupted scan leaves the old cursor fully usable.
   */
  async planLifecycleRepair(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, main: boolean, signal?: AbortSignal): Promise<(() => boolean) | undefined> {
    if (cursor.lifecycle === 1 || cursor.o === 0 && cursor.f === 0) return undefined;
    const changes: NativeWorkbenchEvent[] = [];
    const reopen = new Map<string, string>();
    const retire = new Set<string>();
    const continuations = new Map<string, string>();
    const stopped = new Set<string>();
    const ends = new Map<string, { status: TurnEndStatus; at: string; error?: string }>();
    const mapper: MapperState = { turnAt: '', calls: new OpenCalls(), tasks: new Map(), ...(main ? { activities: new ClaudeActivities(this.deps.sessionId(), {}, { retainEnded: RETAIN_ENDED }) } : {}) };
    const parents = new Map<string, string>();
    let turn: Turn | undefined, correction: { promptId: string; runId?: string } | undefined;
    let childTurn: string | undefined, childSettled = false, boundary: { promptId: string; blocked: boolean } | undefined;
    for (let f = 0; f <= cursor.f; f += 1) {
      const path = files[f];
      if (!path) continue;
      const stamp = await captureTranscriptFile(path).catch(() => undefined);
      if (!stamp) continue;
      const end = f === cursor.f ? Math.min(cursor.o, stamp.size) : stamp.size;
      let since = performance.now();
      for await (const line of transcriptLines(path, { stamp, end, signal, allowAppend: true })) {
        if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); if (signal?.aborted) return undefined; }
        const row = await parseScannedRow(path, stamp, line, signal);
        if (!row || main && (row.isSidechain === true || row.agentId !== undefined)) continue;
        const at = typeof row.timestamp === 'string' ? row.timestamp : NO_TIME;
        const uuid = typeof row.uuid === 'string' ? row.uuid : `line-${line.start}`;
        const before = turn?.open ? turn.p : undefined;
        const signals = main ? claudeRowSignals(row, parents, before) : [];
        const failure = claudeApiFailure(row);
        const message = record(row.message);
        if (main && row.isApiErrorMessage === true && message?.stop_reason === 'tool_use' && before) {
          const content = message.content;
          const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => record(part)?.text ?? '').join('') : '';
          if (w.turnFailedAt(before, at, claudeFailureText(text))) {
            correction = { promptId: before, ...(mapper.turnId ? { runId: mapper.turnId } : {}) };
            reopen.set(before, at);
          }
        }
        if (!main && childSettled && subagentWake(row)) { childTurn = mapper.turnId = `claude-turn:${uuid}`; childSettled = false; }
        if (!main) childSettled = subagentSettles(row) ?? childSettled;
        const previousTurn = mapper.turnId;
        const events = mapRow(row, line.start, this.deps.session(), mapper, {}, !main);
        if (!main && mapper.turnId && (!childTurn || previousTurn !== mapper.turnId)) childTurn = mapper.turnId;
        for (const event of events) {
          if (activityOfEvent(event)) continue;
          if (correction) {
            const saved = w.event(event.nativeId);
            // Old readers opened an anonymous continuation after the false failure. Reassign
            // only rows in that continuation or the original prompt, preserving their data.
            const old = saved?.nativeTurnId;
            const belongs = !signals.some(signal => signal.type === 'prompt') && (!old || old === correction.promptId || old.startsWith('claude-turn:'));
            if (belongs) {
              if (old && old !== correction.promptId) {
                const status = w.turnEndStatus(old);
                if (status === 'cancelled' || status === 'interrupted') stopped.add(correction.promptId);
                continuations.set(old, correction.promptId);
                retire.add(turnMetaId(old, 'started')); retire.add(turnMetaId(old, 'ended'));
              }
              changes.push({ ...(saved ?? event), sequence: 0, nativeTurnId: correction.promptId,
                ...(correction.runId ? { runId: correction.runId } : {}) } as NativeWorkbenchEvent);
            }
          }
        }
        if (!main && failure) {
          const id = `claude:${this.deps.nativeSessionId()}:${uuid}:0`;
          const turnId = w.event(id)?.nativeTurnId ?? childTurn;
          if (turnId && w.turnEndStatus(turnId) === 'completed') {
            ends.set(turnId, { status: 'failed', at, error: failure });
            retire.add(id);
          }
        }
        for (const signal of signals) {
          if (signal.type === 'prompt') {
            const key = signal.promptId ?? uuid;
            if (turn?.k !== key) {
              if (turn?.open) correction = undefined;
              turn = { k: key, open: true, p: signal.promptId, ...(signal.compact ? { c: 1 } : {}), ...(signal.slash ? { s: 1 } : {}) };
            }
            continue;
          }
          if (!turn) continue;
          const ended = applyClaudeTurnBoundary(turn, signal);
          if (!ended) continue;
          const promptId = turn.p;
          if (promptId && (correction?.promptId === promptId || signal.type === 'turn_end' && signal.reason === 'stop' && w.turnEndStatus(promptId) === undefined)) {
            ends.set(promptId, { ...ended, at });
          }
          turn.open = false;
          correction = undefined;
        }
        boundary = turn?.open && turn.p ? { promptId: turn.p, blocked: turn.b === 1 } : undefined;
      }
    }
    if (signal?.aborted) return undefined;
    for (const promptId of stopped) { reopen.delete(promptId); ends.delete(promptId); }
    for (const [turnId, promptId] of continuations) if (stopped.has(promptId)) {
      retire.delete(turnMetaId(turnId, 'started')); retire.delete(turnMetaId(turnId, 'ended'));
    }
    const next: Cursor = { ...cursor, s: { ...cursor.s, m: { ...cursor.s.m }, ...(parents.size ? { parents: [...parents] } : {}) }, lifecycle: 1 };
    const old = cursorTurn(cursor.s);
    if (old && main && (reopen.has(old.p ?? old.k) || retire.has(turnMetaId(old.k, 'started')))) {
      const promptId = old.p ?? old.k;
      next.s.t = { k: promptId, p: promptId, open: !ends.has(promptId), ...(boundary?.promptId === promptId && boundary.blocked ? { b: 1 } : {}) };
      next.s.m.n = promptId;
      if (mapper.turnId) next.s.m.u = mapper.turnId;
      next.s.r = (next.s.r ?? []).filter(key => !retire.has(turnMetaId(key, 'started')));
    } else if (old && ends.has(old.k)) next.s.t = { ...old, open: false };
    else if (old?.open && boundary && boundary.promptId === old.p) next.s.t = { ...old, ...(boundary.blocked ? { b: 1 } : {}) };
    next.s.x = next.s.x?.filter(op => op[0] === 'act' || !reopen.has(op[1]) && !ends.has(op[1]) && !retire.has(turnMetaId(op[1], 'started')));
    // Open calls keep their issuing turn so later tool results merge with the corrected call.
    next.s.m.c = next.s.m.c?.map(([id, call]) => {
      const promptId = call.nativeTurnId ? continuations.get(call.nativeTurnId) : undefined;
      if (!promptId || stopped.has(promptId)) return [id, call];
      const changed = changes.find(event => event.type === 'tool_call' && event.data.toolCallId === id && event.nativeTurnId === promptId);
      return [id, { ...call, nativeTurnId: promptId, ...(changed?.runId ? { runId: changed.runId } : {}) }];
    });
    return () => {
      // A control-path stop can change a turn marker without advancing the file cursor.
      const stoppedSinceScan = (id: string) => {
        const status = w.turnEndStatus(id);
        return status === 'cancelled' || status === 'interrupted';
      };
      // Checked before anything is written: a scan the control path overtook is dropped whole.
      for (const turnId of reopen.keys()) if (w.turnEndStatus(turnId) !== 'failed') return false;
      for (const turnId of ends.keys()) if (stoppedSinceScan(turnId)) return false;
      for (const [turnId, promptId] of continuations) if (!stopped.has(promptId) && stoppedSinceScan(turnId)) return false;
      w.transaction(() => {
        for (const [turnId, at] of reopen) w.turnReopened(turnId, at);
        w.commit({ events: changes.filter(event => !stopped.has(event.nativeTurnId!)), retire: [...retire], cursor: w.cursor });
        for (const [turnId, end] of ends) w.turnEnded(turnId, end.status, end.at, end.error);
        w.commit({ events: [], cursor: JSON.stringify(next) });
      });
      return true;
    };
  }
}
