import { STORAGE_BUDGET, type Session } from '../../../../packages/contracts/src/index.js';
import { runFailure } from '../errors.js';
import { eventLoopBusy } from '../loop-health.js';
import { restartObservation } from '../session-identity.js';
import { isPrivateMemberInteractiveSession } from '../session-audience.js';
import { TITLE_FROM_PROMPT, titleFromMessage } from '../session-title.js';
import { optimizeDatabase, reclaimFreePages } from '../sqlite-storage.js';
import { maintainDerivedSearch } from './derived-search.js';
import { agree, bucketOfRun, lifecycleOf } from './run-lifecycle.js';
import { isRetiredUnconfirmed, LIFECYCLE_MODEL_SINCE, observedRun, queueReleasedRun, steerRun, unconfirmedRun } from './runs.js';
import { executionOfLifecycle, type RunLifecycle } from './run-lifecycle.js';
import { ACTIVE_SESSION_STATES, now, SESSION_SNAPSHOTS_KEPT, type StorePort } from './shared.js';
import type { RunEvent } from './run-machine.js';

/** Schema v2 cleanup: drop the ACP-only `interactions` table and every non-native conversation with its runs and events. */
function purgeAcpConversations(port: StorePort): void {
  port.db.exec('BEGIN IMMEDIATE');
  try {
    port.db.exec('DROP TABLE IF EXISTS interactions;');
    const acp = (port.sql("SELECT id FROM sessions WHERE json_extract(json,'$.kind') IS NOT 'native'").all() as Array<{ id: string }>).map(row => row.id);
    const removeEvents = port.sql('DELETE FROM events WHERE session_id=?');
    const removeRuns = port.sql('DELETE FROM runs WHERE session_id=?');
    const removeSession = port.sql('DELETE FROM sessions WHERE id=?');
    for (const id of acp) { removeEvents.run(id); removeRuns.run(id); removeSession.run(id); }
    port.db.exec('PRAGMA user_version=2;');
    port.db.exec('COMMIT;');
  } catch (error) {
    port.db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Schema v6: fills `runs.lifecycle_bucket` for the runs that are not closed. Every such run is among those the older
 * unfinished query returned, so the rest keep the null the new column gave them and no JSON is rewritten.
 */
function backfillLifecycleBuckets(port: StorePort): void {
  port.transaction(() => {
    const rows = port.sql(`SELECT id,json FROM runs
      WHERE json_extract(json,'$.native.delivery') IN ('queued','preparing','dispatching','input_sent','observed','uncertain')
        AND json_extract(json,'$.state') NOT IN ('completed','failed','cancelled')`).all() as Array<{ id: string; json: string }>;
    const fill = port.sql('UPDATE runs SET lifecycle_bucket=? WHERE id=?');
    for (const row of rows) {
      const bucket = bucketOfRun(port.run(row.json));
      if (bucket && bucket !== 'closed') fill.run(bucket, row.id);
    }
    // A run from before native details existed has no bucket, so restart recovery no longer reads it: end it here.
    const failure = runFailure('RUN_SERVER_RESTARTED', { phase: 'running' });
    port.sql(`UPDATE runs SET json=json_set(json,'$.state','interrupted','$.error',?,'$.errorRef',json(?),'$.updatedAt',?)
      WHERE json_extract(json,'$.native') IS NULL AND json_extract(json,'$.state')='running'`).run(failure.error, JSON.stringify(failure.errorRef), now());
    port.setSetting(LIFECYCLE_MODEL_SINCE, now());
    port.db.exec('PRAGMA user_version=6;');
  });
}

function backfillSessionActivity(port: StorePort): void {
  port.db.exec('BEGIN IMMEDIATE');
  try {
    const sessions = port.sql('SELECT id,json FROM sessions').all() as Array<{ id: string; json: string }>;
    const latestRun = new Map((port.sql("SELECT session_id,MAX(json_extract(json,'$.createdAt')) AS at FROM runs GROUP BY session_id").all() as Array<{ session_id: string; at: string | null }>).flatMap(row => row.at ? [[row.session_id, row.at] as const] : []));
    const latestMessage = new Map((port.sql(`SELECT session_id,MAX(json_extract(json,'$.createdAt')) AS at FROM events
      WHERE json_extract(json,'$.type') IN ('user_message_chunk','agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update','plan','question_answer')
      GROUP BY session_id`).all() as Array<{ session_id: string; at: string | null }>).flatMap(row => row.at ? [[row.session_id, row.at] as const] : []));
    for (const row of sessions) {
      const session = JSON.parse(row.json) as Session;
      if (typeof session.lastActivityAt === 'string' && Number.isFinite(Date.parse(session.lastActivityAt))) continue;
      const candidates = [session.createdAt, latestRun.get(row.id), latestMessage.get(row.id)]
        .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        .map(value => new Date(value).toISOString());
      session.lastActivityAt = candidates.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? now();
      port.sql('UPDATE sessions SET json=? WHERE id=?').run(JSON.stringify(session), row.id);
    }
    port.sql('INSERT INTO settings(key,json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run('session-last-activity-backfill-v1', JSON.stringify(true));
    port.db.exec('COMMIT;');
  } catch (error) {
    port.db.exec('ROLLBACK');
    throw error;
  }
}

export function runStartupMigrations(port: StorePort, schemaVersion: number): void {
  if (schemaVersion < 2) {
    try { purgeAcpConversations(port); } catch (error) { console.error('[riffet] store migration purge-acp (schema v2) failed; retrying on next start:', error); }
  }
  const userVersion = () => (port.sql('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (userVersion() === 2) port.db.exec('PRAGMA user_version=3;');
  port.db.exec('DROP TABLE IF EXISTS project_entry_revisions; DROP TABLE IF EXISTS project_entries; DROP TABLE IF EXISTS project_mutations; DROP TABLE IF EXISTS project_credentials; DROP TABLE IF EXISTS project_injections; DROP TABLE IF EXISTS project_messages; DROP TABLE IF EXISTS project_contexts;');
  const dropSpaceTables = `DROP TABLE IF EXISTS space_entry_revisions; DROP TABLE IF EXISTS space_entries; DROP TABLE IF EXISTS space_messages;
    DROP TABLE IF EXISTS space_injections; DROP TABLE IF EXISTS space_credentials; DROP TABLE IF EXISTS space_mutations;
    DROP INDEX IF EXISTS session_space; DROP TABLE IF EXISTS spaces;`;
  const scrubSpaceReferences = `UPDATE sessions SET json=json_remove(json,'$.spaceId') WHERE json_extract(json,'$.spaceId') IS NOT NULL;
    UPDATE runs SET json=json_remove(json,'$.native.spaceContext') WHERE json_extract(json,'$.native.spaceContext') IS NOT NULL;`;
  let spacesRemoved = false;
  if (userVersion() === 3) {
    try {
      port.transaction(() => {
        port.db.exec(dropSpaceTables);
        port.db.exec(scrubSpaceReferences);
        port.db.exec('PRAGMA user_version=4;');
      });
      spacesRemoved = true;
    } catch (error) { console.error('[riffet] store migration drop-spaces (schema v4) failed; retrying on next start:', error); }
  }
  if (!spacesRemoved) {
    try { port.db.exec(dropSpaceTables); port.db.exec(scrubSpaceReferences); } catch (error) { console.error('[riffet] store cleanup spaces failed; retrying on next start:', error); }
  }
  if (userVersion() === 4) port.db.exec('PRAGMA user_version=5;');
  // Not retried on a later start like the cleanups above: with unfilled buckets the dispatcher would see no work.
  if (userVersion() === 5) backfillLifecycleBuckets(port);
  port.db.exec('DROP INDEX IF EXISTS run_native_unfinished;');
  if (!port.getSetting('session-last-activity-backfill-v1', false)) {
    try { backfillSessionActivity(port); } catch (error) { console.error('[riffet] store migration session-last-activity-backfill-v1 failed; retrying on next start:', error); }
  }
  if (port.getSetting('session-last-activity-backfill-v1', false) && !port.getSetting('session-seen-backfill-v1', false)) {
    try {
      port.transaction(() => {
        port.db.exec(`UPDATE sessions SET json=json_set(json,'$.seenActivityAt',COALESCE(json_extract(json,'$.lastActivityAt'),json_extract(json,'$.createdAt')))
          WHERE json_extract(json,'$.seenActivityAt') IS NULL`);
        port.setSetting('session-seen-backfill-v1', true);
      });
    } catch (error) { console.error('[riffet] store migration session-seen-backfill-v1 failed; retrying on next start:', error); }
  }
  if (!port.getSetting('agent-call-title-source-repair-v1', false)) {
    try { repairAgentCallTitles(port); } catch (error) { console.error('[riffet] store migration agent-call-title-source-repair-v1 failed; retrying on next start:', error); }
  }
  try { pruneAllSnapshots(port); } catch (error) { console.error('[riffet] startup snapshot pruning failed; retrying on next start:', error); }
}

function repairAgentCallTitles(port: StorePort): void {
  const rows = port.sql(`
    SELECT s.id, s.json,
      (SELECT t.prompt FROM agent_call_turns t WHERE t.call_id=s.id ORDER BY t.created_at, t.rowid LIMIT 1) AS prompt
    FROM sessions s
    WHERE json_extract(s.json,'$.origin.kind')='call'
      AND json_extract(s.json,'$.titleSource')='user'
  `).all() as Array<{ id: string; json: string; prompt: string | null }>;
  port.transaction(() => {
    for (const row of rows) {
      if (!row.prompt) continue;
      const line = row.prompt.split('\n').map(item => item.trim()).find(Boolean) ?? '';
      const legacyTitle = line.length > 80 ? `${line.slice(0, 79)}…` : line;
      if (!legacyTitle) continue;
      const session = JSON.parse(row.json) as Session;
      if (session.title !== legacyTitle) continue;
      const next: Session = {
        ...session,
        title: titleFromMessage(row.prompt) ?? session.title,
        titleSource: TITLE_FROM_PROMPT,
      };
      port.replace('sessions', row.id, next);
    }
    port.setSetting('agent-call-title-source-repair-v1', true);
  });
}

export function pruneAllSnapshots(port: StorePort): number {
  const ids = (port.sql('SELECT id FROM sessions').all() as Array<{ id: string }>).map(row => row.id);
  let removed = 0;
  port.transaction(() => {
    for (const id of ids) removed += pruneSessionSnapshots(port, id) + pruneRunSnapshots(port, id);
  });
  if (removed && (port.sql('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum === 2) port.db.exec('PRAGMA incremental_vacuum(5000)');
  return removed;
}

export function pruneSessionSnapshots(port: StorePort, sessionId: string, keep: number = SESSION_SNAPSHOTS_KEPT): number {
  const cutoff = port.sql(`SELECT sequence FROM events WHERE session_id=? AND json_extract(json,'$.type')='session' ORDER BY sequence DESC LIMIT 1 OFFSET ?`).get(sessionId, Math.max(0, keep - 1)) as { sequence: number } | undefined;
  if (!cutoff) return 0;
  return Number(port.sql(`DELETE FROM events WHERE session_id=? AND sequence<? AND json_extract(json,'$.type')='session'`).run(sessionId, cutoff.sequence).changes);
}

export function pruneRunSnapshots(port: StorePort, sessionId: string, runId?: string): number {
  if (runId !== undefined) {
    return Number(port.sql(`DELETE FROM events WHERE session_id=?1 AND json_extract(json,'$.type')='run_updated' AND json_extract(json,'$.runId')=?2
      AND sequence<(SELECT MAX(sequence) FROM events WHERE session_id=?1 AND json_extract(json,'$.type')='run_updated' AND json_extract(json,'$.runId')=?2)`).run(sessionId, runId).changes);
  }
  return Number(port.sql(`DELETE FROM events WHERE session_id=?1 AND json_extract(json,'$.type')='run_updated'
    AND sequence NOT IN (SELECT MAX(sequence) FROM events WHERE session_id=?1 AND json_extract(json,'$.type')='run_updated' GROUP BY json_extract(json,'$.runId'))`).run(sessionId).changes);
}

/** Ids of cold conversations archived before `cutoffIso` (skipping any with live hot timeline rows). */
export function archivedSessionsBefore(port: StorePort, cutoffIso: string): string[] {
  const hot = port.hotTimelineSessions();
  return port.allSessions()
    .filter(session => typeof session.archivedAt === 'string' && session.archivedAt < cutoffIso && !hot.has(session.id))
    .map(session => session.id);
}

/** Ids of cold conversations eligible for oversized tool output head+tail trimming. */
export function coldSessionsForTrimming(port: StorePort, nowMs = Date.now()): string[] {
  const archivedCutoff = STORAGE_BUDGET.archivedTrimDays > 0
    ? new Date(nowMs - STORAGE_BUDGET.archivedTrimDays * 86_400_000).toISOString()
    : undefined;
  const inactiveCutoff = STORAGE_BUDGET.inactiveTrimDays > 0
    ? new Date(nowMs - STORAGE_BUDGET.inactiveTrimDays * 86_400_000).toISOString()
    : undefined;
  if (!archivedCutoff && !inactiveCutoff) return [];
  const hot = port.hotTimelineSessions();
  const ids: string[] = [];
  for (const session of port.allSessions()) {
    if (hot.has(session.id) || ACTIVE_SESSION_STATES.has(session.state)) continue;
    if (typeof session.archivedAt === 'string') {
      if (archivedCutoff && session.archivedAt < archivedCutoff) ids.push(session.id);
      continue;
    }
    if (!inactiveCutoff) continue;
    const latest = [session.lastActivityAt, session.updatedAt, session.createdAt]
      .filter((value): value is string => typeof value === 'string')
      .sort()
      .at(-1);
    if (latest && latest < inactiveCutoff) ids.push(session.id);
  }
  return ids;
}

/** Active members' unarchived private interactive conversations and age cutoffs (`beforeAt`) for trimming old oversized tool outputs. */
export function memberMainsForTrimming(port: StorePort, nowMs = Date.now()): Array<{ sessionId: string; beforeAt: string }> {
  if (STORAGE_BUDGET.assistantTrimDays <= 0) return [];
  const members = port.getSetting<Array<{ id?: string; archivedAt?: string; projectId?: string; scope?: { kind?: string }; memory?: { consolidation?: boolean } }> | undefined>('team:members', undefined);
  if (!Array.isArray(members) || !members.length) return [];
  const defaultCutoff = new Date(nowMs - STORAGE_BUDGET.assistantTrimDays * 86_400_000).toISOString();
  const activeMembers = new Map<string, { projectId?: string; scopeKind?: string; consolidation: boolean }>();
  const memberByProject = new Map<string, string>();
  for (const member of members) {
    if (!member.id || member.archivedAt) continue;
    activeMembers.set(member.id, { projectId: member.projectId, scopeKind: member.scope?.kind, consolidation: member.memory?.consolidation !== false });
    if (member.scope?.kind !== 'project' && member.projectId) memberByProject.set(member.projectId, member.id);
  }
  if (!activeMembers.size) return [];
  const targets: Array<{ sessionId: string; beforeAt: string }> = [];
  for (const session of port.listSessions()) {
    if (ACTIVE_SESSION_STATES.has(session.state) || !isPrivateMemberInteractiveSession(session)) continue;
    const memberId = session.agentMemberId ?? memberByProject.get(session.projectId);
    if (!memberId) continue;
    const member = activeMembers.get(memberId);
    if (!member) continue;
    let beforeAt = defaultCutoff;
    if (member.consolidation) {
      let consolidatedThrough = port.getSetting<string | undefined>(`member-consolidated-through:${memberId}:${session.id}`, undefined);
      if (consolidatedThrough === undefined) {
        consolidatedThrough = port.getSetting<string | undefined>(`member-consolidated-through:${memberId}`, undefined);
      }
      if (consolidatedThrough === undefined && memberId === 'default') {
        consolidatedThrough = port.getSetting<string | undefined>('assistant-consolidated-through', undefined);
      }
      if (consolidatedThrough && consolidatedThrough < beforeAt) beforeAt = consolidatedThrough;
    }
    targets.push({ sessionId: session.id, beforeAt });
  }
  return targets;
}

/** Attachments a message still points at: every unfinished run's, and every run's accepted since `since`. */
export function referencedAttachmentIds(port: StorePort, since: string): Set<string> {
  const rows = port.sql(`SELECT DISTINCT a.value AS id FROM runs r, json_each(r.json,'$.native.input.attachmentIds') a
    WHERE json_extract(r.json,'$.createdAt')>=? OR json_extract(r.json,'$.state') NOT IN ('completed','failed','cancelled','interrupted')`).all(since) as Array<{ id: unknown }>;
  const terminalRows = port.sql(`SELECT DISTINCT a.value AS id FROM settings s, json_each(s.json,'$.attachmentIds') a
    WHERE s.key LIKE 'terminal-paste:%'`).all() as Array<{ id: unknown }>;
  const followUpRows = port.sql("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='automations'").get()
    ? port.sql(`SELECT DISTINCT a.value AS id FROM automations f, json_each(f.json,'$.input.attachmentIds') a
      WHERE f.follow_up_session IS NOT NULL AND json_extract(f.json,'$.followUp.by')='user'`).all() as Array<{ id: unknown }> : [];
  return new Set([...rows, ...terminalRows, ...followUpRows].flatMap(row => typeof row.id === 'string' ? [row.id] : []));
}

/**
 * Drops exited terminal records created before `before` that nothing active needs any more.
 * Cold non-running sessions whose `terminalId` still points at such an old exited terminal are
 * detached from that dead `terminalId` (their `nativeSessionId` is untouched so resuming still works).
 */
export function pruneExitedTerminals(port: StorePort, before: string): number {
  const activeRunTerminals = new Set<string>();
  for (const run of [...port.listActiveRuns(), ...port.listReconcilableRuns()]) if (run.native?.terminalId) activeRunTerminals.add(run.native.terminalId);
  const oldExited = new Set(
    (port.sql(`SELECT id FROM terminals WHERE json_extract(json,'$.state')='exited' AND json_extract(json,'$.createdAt')<?`).all(before) as Array<{ id: string }>)
      .map(row => row.id),
  );
  if (!oldExited.size) return 0;

  const referenced = new Set<string>(activeRunTerminals);
  const detachSessions: Array<{ id: string; json: string }> = [];
  for (const row of port.sql(`SELECT id, json FROM sessions WHERE json_extract(json,'$.terminalId') IS NOT NULL`).all() as Array<{ id: string; json: string }>) {
    let parsed: { terminalId?: string; state?: string };
    try { parsed = JSON.parse(row.json) as { terminalId?: string; state?: string }; } catch { continue; }
    const terminalId = parsed.terminalId;
    if (!terminalId) continue;
    const isWorking = parsed.state === 'starting' || parsed.state === 'running' || parsed.state === 'waiting' || parsed.state === 'cancelling';
    if (!isWorking && oldExited.has(terminalId) && !activeRunTerminals.has(terminalId)) {
      const { terminalId: _drop, ...rest } = parsed as Record<string, unknown>;
      detachSessions.push({ id: row.id, json: JSON.stringify(rest) });
    } else {
      referenced.add(terminalId);
    }
  }

  const remove = port.sql('DELETE FROM terminals WHERE id=?');
  const updateSession = port.sql('UPDATE sessions SET json=? WHERE id=?');
  let removed = 0;
  port.transaction(() => {
    for (const item of detachSessions) updateSession.run(item.json, item.id);
    for (const id of oldExited) {
      if (referenced.has(id)) continue;
      removed += Number(remove.run(id).changes);
      port.sql('DELETE FROM settings WHERE key LIKE ?').run(`terminal-paste:${id}:%`);
    }
  });
  if (detachSessions.length) port.sessionsChanged(detachSessions.map(item => item.id));
  if (removed) port.terminalsChanged(false);
  return removed;
}

/** Bounded online incremental vacuum, planner stats refresh, and incremental maintenance across L0, L1 and L2. */
export function reclaimSpace(port: StorePort, options: { busy?: () => boolean; checkpoint?: boolean; vacuumOnly?: boolean } = {}): { control: number; journal: number; derived: number } {
  const isBusy = options.busy ?? eventLoopBusy;
  if (!options.vacuumOnly && !isBusy()) {
    let trimmedBlobs = 0;
    try {
      const coldIds = coldSessionsForTrimming(port);
      if (coldIds.length) trimmedBlobs = port.journal.trimArchivedToolBlobs(coldIds, { limit: 20 });
      for (const target of memberMainsForTrimming(port)) {
        if (trimmedBlobs >= 20) break;
        trimmedBlobs += port.journal.trimArchivedToolBlobs([target.sessionId], { limit: 20 - trimmedBlobs, beforeAt: target.beforeAt });
      }
    } catch { /* best-effort cold trimming */ }
    if (trimmedBlobs > 0 && !isBusy()) {
      try { port.journal.sweepBlobs(); } catch { /* best-effort immediate sweep of newly unreferenced blobs */ }
    }
    if (!isBusy()) {
      try { port.journal.recompressSmallBlobs({ maxBlobs: 200 }); } catch { /* best-effort dict upgrade */ }
    }
    if (!isBusy()) maintainDerivedSearch(port, { maxToolTrims: 500 });
  }
  const result = {
    control: reclaimFreePages(port.db, { ...options, busy: isBusy }),
    journal: reclaimFreePages(port.journalDb, { ...options, busy: isBusy }),
    derived: reclaimFreePages(port.derivedDb, { ...options, busy: isBusy }),
  };
  if ((!options.vacuumOnly || options.checkpoint) && !isBusy()) {
    optimizeDatabase(port.db);
    optimizeDatabase(port.journalDb);
    optimizeDatabase(port.derivedDb);
  }
  if (options.checkpoint) {
    for (const db of [port.db, port.journalDb, port.derivedDb]) {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
    }
  }
  return result;
}

/** Unconfirmed when its runtime went away: a received message whose turn is unresolved, or a steer the CLI may hold. */
function lostWithItsRuntime(life: RunLifecycle): boolean {
  if (life.role === 'steer') return life.ingress.kind === 'unconfirmed_blocking' && (life.ingress.cause === 'runtime_exit' || life.ingress.cause === 'no_receipt');
  const execution = executionOfLifecycle(life);
  return life.ingress.kind === 'delivered' && execution?.kind === 'unresolved' && execution.cause === 'runtime_lost';
}

/**
 * What a restart interrupted. Closed runs are not read: nothing of theirs was in flight. A released input is, so that
 * one the restart caught mid-write stops claiming to be on its way.
 */
export function recoverInterruptedRuns(port: StorePort): void {
  port.transaction(() => {
    for (const run of [...port.listActiveRuns(), ...port.listReconcilableRuns()]) {
      if (!run.native) continue;
      const session = port.getSession(run.sessionId);
      const delivery = run.native.delivery;
      const life = lifecycleOf(run)!;
      if (agree('store/maintenance.recoverInterruptedRuns.queued', delivery === 'queued' || delivery === 'preparing',
        life.ingress.kind === 'queued' || life.ingress.kind === 'preparing')) {
        if (steerRun(run, 'store/maintenance.recoverInterruptedRuns.queuedSteer')) { port.requeueSteer(run.id); continue; }
        if (agree('store/maintenance.recoverInterruptedRuns.notPlainQueued', delivery !== 'queued' || run.state !== 'queued' || Boolean(run.error),
          life.ingress.kind !== 'queued' || Boolean(run.error))) {
          // The time it had already been refused for still counts against the limit.
          const since = run.native.timings?.blockedAt;
          const back: RunEvent = delivery === 'preparing' && typeof since === 'number' && Number.isFinite(since)
            ? { type: 'refused', at: since, reason: run.native.stage === 'interaction' ? 'interaction' : 'cli_busy' } : { type: 'returned' };
          port.applyRunEvent(run.id, back, { delivery: 'queued' }, { state: 'queued', error: undefined });
        }
      } else if ((delivery === 'dispatching' || delivery === 'input_sent') && run.state === 'running' && run.native.intent !== 'steer') {
        // An older server parked a turn found running before its echo here; the lifecycle already reads it as received,
        // and only its older fields are brought in line (the one-time migration rewrites these rows).
        port.annotateNativeRun(run.id, { delivery: 'observed', stage: 'executing' });
      } else if (agree('store/maintenance.recoverInterruptedRuns.unfenced', delivery === 'dispatching' || delivery === 'input_sent', life.ingress.kind === 'fenced')) {
        const released = steerRun(run, 'store/maintenance.recoverInterruptedRuns.unfencedSteer')
          && !agree('store/maintenance.recoverInterruptedRuns.unfencedProof', Boolean(run.native.inputReleaseProofRequired), life.role === 'steer' && life.releaseProofRequired === true)
          && port.isSteerTargetTurnEnded(run);
        port.applyRunEvent(run.id, { type: 'unconfirmed', cause: run.native.stage === 'stop_unconfirmed' ? 'stop_unconfirmed' : 'server_restart' },
          { delivery: 'uncertain' }, { state: 'interrupted', ...runFailure('RUN_SERVER_RESTARTED', { phase: 'delivering' }) });
        if (released) { const at = now(); port.applyRunEvent(run.id, { type: 'released', at, proof: 'target_turn_ended' }, { queueReleasedAt: at }); }
      } else if (!queueReleasedRun(run, 'store/maintenance.recoverInterruptedRuns.released') && (restartObservation(run.native.backendId) === 'hook'
        && (observedRun(run, 'store/maintenance.recoverInterruptedRuns.hookObserved') || Boolean(run.native.nativeMessageId) && agree('store/maintenance.recoverInterruptedRuns.runtimeLost',
          // A received message the older fields call `uncertain` lost its runtime whatever stage they name (only a stop's has its own).
          delivery === 'uncertain' && (['runtime_exit', 'turn_outcome_unknown'].includes(run.native.stage ?? '')
            || run.native.intent !== 'steer' && run.native.stage !== 'stop_unconfirmed'), lostWithItsRuntime(life))
          && Boolean(run.native.nativeTurnId)
          // Reopened only when a status or hook followed its turn: its end may still be reported.
          && (run.native.timings?.turnNamedAt !== undefined || run.native.expectsTurnOutcome === true || steerRun(run, 'store/maintenance.recoverInterruptedRuns.followedSteer')))
        || restartObservation(run.native.backendId) === 'daemon' && observedRun(run, 'store/maintenance.recoverInterruptedRuns.daemonObserved') && run.native.nativeTurnId)) {
        // A steer follows its target's turn: found again, it is open; unconfirmed until now, this is its receipt.
        const found: RunEvent = !steerRun(run, 'store/maintenance.recoverInterruptedRuns.foundSteer') ? { type: 'reopened' }
          : agree('store/maintenance.recoverInterruptedRuns.foundReceived', delivery === 'observed', life.ingress.kind === 'delivered') ? { type: 'target_reopened' }
            : { type: 'receipt', via: 'echo', at: Date.now(), nativeMessageId: run.native.nativeMessageId!, targetOpen: true };
        const reopened = port.applyRunEvent(run.id, found, { delivery: 'observed', stage: 'executing' }, { state: 'running', error: undefined });
        // Already running: only its label is brought up to date. A stop nobody confirmed stays on record.
        if (!reopened && observedRun(run, 'store/maintenance.recoverInterruptedRuns.alreadyObserved') && run.state === 'running' && run.native.stage !== 'executing' && run.native.stage !== 'stop_unconfirmed') {
          port.annotateNativeRun(run.id, { stage: 'executing' });
        }
      } else if (isRetiredUnconfirmed(session, run.native)
        || unconfirmedRun(run, 'store/maintenance.recoverInterruptedRuns.unconfirmedSteer') && steerRun(run, 'store/maintenance.recoverInterruptedRuns.unconfirmedSteerRun')
          && !agree('store/maintenance.recoverInterruptedRuns.unconfirmedProof', Boolean(run.native.inputReleaseProofRequired), life.role === 'steer' && life.releaseProofRequired === true)
          && !queueReleasedRun(run, 'store/maintenance.recoverInterruptedRuns.unconfirmedReleased') && port.isSteerTargetTurnEnded(run)) {
        const at = now();
        port.applyRunEvent(run.id, { type: 'released', at, proof: isRetiredUnconfirmed(session, run.native) ? 'session_rotated' : 'target_turn_ended' }, { queueReleasedAt: at });
      }
    }
  });
}
