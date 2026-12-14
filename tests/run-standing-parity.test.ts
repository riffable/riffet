import { describe, expect, it } from 'vitest';
import { bucketOf, standingOf, type NativeRunDetails, type Run, type RunStanding } from '../packages/contracts/src/index.js';
import { canRestore } from '../apps/server/src/native/control.js';
import { legacyLifecycleOf } from '../apps/server/src/store/run-lifecycle.js';
import { run, WRITTEN, type Legacy } from '../apps/server/src/store/run-lifecycle-rows.js';
import { kotlinRestorable, legacyCanRestoreUnsentRun, legacyNativeDeliveryStatus, legacyNeedsCheck, legacySteerFellBack } from './legacy-run-readers.js';

/*
 * What the server now says a run stands at (`standingOf`) against what the clients worked out from the older
 * fields, before the migration (the frozen copies in `legacy-run-readers.ts`, not web's live code — that parity
 * is `web-standing-parity.test.ts`'s job). Every row where they differ is a named exception below: the record
 * of each visible change the client migration makes. An exception that no longer holds fails, so the list
 * cannot go stale.
 */

interface Row { name: string; run: Run }

const fromTable: Row[] = WRITTEN.map(([name, legacy]) => ({ name, run: run(legacy) }));

/** Rows the table does not have: a steer that has fallen back, a steer waiting for its echo, evidence the table never writes. */
function extra(name: string, legacy: Legacy, patch: Partial<NativeRunDetails> & { timings?: Record<string, number> }): Row {
  const base = run(legacy);
  return { name, run: { ...base, native: { ...base.native!, ...patch, timings: { ...base.native!.timings, ...patch.timings } } } };
}
const extras: Row[] = [
  extra('extra: steer written, provider accepted, echo not seen', { state: 'queued', delivery: 'input_sent', stage: 'steer_confirmation', steer: true, written: true }, { timings: { providerAcceptedAt: 2 } }),
  extra('extra: steer written, echo not seen', { state: 'queued', delivery: 'input_sent', stage: 'steer_confirmation', steer: true, written: true }, {}),
  extra('extra: steer being written', { state: 'queued', delivery: 'dispatching', stage: 'input', steer: true, written: true }, {}),
  extra('extra: steer fell back, queued', { state: 'queued', delivery: 'queued', stage: 'steer_fallback' }, { timings: { fallbackAt: 3 } }),
  extra('extra: steer fell back, running', { state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true }, { timings: { fallbackAt: 3 } }),
  extra('extra: preparing, resuming the CLI', { state: 'queued', delivery: 'preparing', stage: 'resuming' }, {}),
  extra('extra: uncertain, nothing written', { state: 'interrupted', delivery: 'uncertain' }, {}),
  extra('extra: steer rejected after its dispatch', { state: 'failed', delivery: 'failed', stage: 'steer_rejected', steer: true, written: true }, {}),
  extra('extra: failed after the fence, never echoed', { state: 'failed', delivery: 'failed', stage: 'prepare', written: true }, {}),
  extra('extra: outbox failure', { state: 'failed', delivery: 'failed', stage: 'outbox_failure' }, {}),
];
const rows = [...fromTable, ...extras];

const standingOfRun = (r: Run): RunStanding => standingOf(legacyLifecycleOf(r)!);

/** Web's label for the standing, in web's current words. A message written and waiting its echo shows as still
 * sending (the older fields never distinguished it from `sending`); only a steer keeps `awaiting_receipt`. */
function labelOf(standing: RunStanding): string {
  switch (standing.status) {
    case 'queued': case 'sending': case 'submitting': return standing.sentOn ? 'steer_fallback' : 'sending';
    case 'awaiting_receipt': return standing.sentOn ? 'steer_fallback' : standing.kind === 'steer' ? 'awaiting_receipt' : 'sending';
    case 'received': case 'running': case 'completed': return standing.sentOn ? 'steer_fallback' : '';
    case 'resuming': case 'waiting_boundary': return standing.sentOn ? 'steer_fallback' : standing.status;
    default: return standing.status;
  }
}

interface LabelException { row: string; web: string; standing: string; why: string }
interface CheckException { row: string; web: boolean; standing: boolean; why: string }
interface RestoreException { row: string; server: boolean; standing: boolean; why: string }

const LABEL_EXCEPTIONS: LabelException[] = [
  { row: 'slash command rejected', web: 'task_failed', standing: 'send_failed', why: 'The CLI refused it; nothing ran.' },
];
const CHECK_EXCEPTIONS: CheckException[] = [];
const RESTORE_EXCEPTIONS: RestoreException[] = [
  { row: 'extra: uncertain, nothing written', server: true, standing: false,
    why: 'Only the control snapshot offered it, and no client reads that action for an entry outside the queue.' },
  { row: 'extra: steer rejected after its dispatch', server: false, standing: true,
    why: 'A refused steer was not taken, so its text comes back; web and Kotlin already offered it.' },
];

/** Web's `restorable` and Kotlin's against the server's `canRestore`, on every row where the three do not all say the same. */
const RESTORABLE_DIFFERENCES: Array<{ row: string; server: boolean; web: boolean; kotlin: boolean }> = [
  { row: 'never sent', server: true, web: true, kotlin: false },
  { row: 'extra: uncertain, nothing written', server: true, web: false, kotlin: false },
  { row: 'extra: steer rejected after its dispatch', server: false, web: true, kotlin: true },
];

/** Rows where `occupying` and "the run's state is queued or running" part. */
const OCCUPYING_DIFFERENCES = [
  'no receipt in time', 'stop unconfirmed, run let go', 'stop unconfirmed, then released', 'steer whose turn was stopped',
  'extra: uncertain, nothing written',
].sort();

const exceptionFor = <E extends { row: string }>(list: E[], name: string) => list.find(entry => entry.row === name);

describe('run standing against what clients work out today', () => {
  it('names every row once', () => {
    expect(new Set(rows.map(row => row.name)).size).toBe(rows.length);
    for (const list of [LABEL_EXCEPTIONS, CHECK_EXCEPTIONS, RESTORE_EXCEPTIONS, RESTORABLE_DIFFERENCES]) {
      for (const entry of list) expect(rows.map(row => row.name), entry.row).toContain(entry.row);
    }
  });

  it.each(rows.map(row => [row.name, row] as const))('shows the label web shows: %s', (_name, row) => {
    const web = legacyNativeDeliveryStatus(row.run, true, false);
    const standing = labelOf(standingOfRun(row.run));
    const exception = exceptionFor(LABEL_EXCEPTIONS, row.name);
    if (exception) expect({ web, standing }, `${row.name}: ${exception.why}`).toEqual({ web: exception.web, standing: exception.standing });
    else expect(standing).toBe(web);
  });

  it.each(rows.map(row => [row.name, row] as const))('offers check where web does: %s', (_name, row) => {
    const web = legacyNeedsCheck(row.run);
    const standing = standingOfRun(row.run).actions.includes('check');
    const exception = exceptionFor(CHECK_EXCEPTIONS, row.name);
    if (exception) expect({ web, standing }, `${row.name}: ${exception.why}`).toEqual({ web: exception.web, standing: exception.standing });
    else expect(standing).toBe(web);
  });

  it.each(rows.map(row => [row.name, row] as const))('offers restore where the server does: %s', (_name, row) => {
    const server = canRestore(row.run);
    const standing = standingOfRun(row.run).actions.includes('restore');
    const exception = exceptionFor(RESTORE_EXCEPTIONS, row.name);
    if (exception) expect({ server, standing }, `${row.name}: ${exception.why}`).toEqual({ server: exception.server, standing: exception.standing });
    else expect(standing).toBe(server);
  });

  it('records where web and Kotlin restore differently from the server', () => {
    const found = rows
      .map(row => ({ row: row.name, server: canRestore(row.run), web: legacyCanRestoreUnsentRun(row.run), kotlin: kotlinRestorable(row.run) }))
      .filter(entry => entry.server !== entry.web || entry.server !== entry.kotlin);
    expect(found).toEqual(RESTORABLE_DIFFERENCES);
  });

  // A refused steer was not taken, so its text comes back: standing follows the clients, not the control snapshot's stricter rule.
  it('restores a steer rejected after its dispatch, as web and Kotlin do', () => {
    const row = rows.find(entry => entry.name === 'extra: steer rejected after its dispatch')!;
    expect({ web: legacyCanRestoreUnsentRun(row.run), kotlin: kotlinRestorable(row.run), server: canRestore(row.run), standing: standingOfRun(row.run).actions.includes('restore') })
      .toEqual({ web: true, kotlin: true, server: false, standing: true });
  });

  it('records where occupying parts from the run state', () => {
    const lifecycleBucket = (row: Row) => bucketOf(legacyLifecycleOf(row.run)!) === 'active';
    for (const row of rows) expect(standingOfRun(row.run).occupying, row.name).toBe(lifecycleBucket(row));
    const parted = rows.filter(row => standingOfRun(row.run).occupying !== (row.run.state === 'queued' || row.run.state === 'running')).map(row => row.name);
    expect(parted.sort()).toEqual(OCCUPYING_DIFFERENCES);
  });

  it('marks a run that was a steer first, as web does', () => {
    for (const row of rows) expect(standingOfRun(row.run).sentOn === true, row.name).toBe(legacySteerFellBack(row.run));
  });
});
