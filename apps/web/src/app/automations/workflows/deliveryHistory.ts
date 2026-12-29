import type { WorkflowAttempt, WorkflowDelivery, WorkflowRun, WorkflowWorktreeEntry } from '@contracts';

export interface DeliveryRecord {
  version: WorkflowDelivery;
  readers: WorkflowAttempt[];
  olderReadOnly: boolean;
  previous?: DeliveryRecord;
  lastRead?: DeliveryRecord;
}

/** Worktrees are ordered by attempt, with newest versions first inside each attempt. */
export function deliveryHistory(run: WorkflowRun, entries: WorkflowWorktreeEntry[]) {
  const readers = new Map<string, WorkflowAttempt[]>();
  for (const attempt of run.attempts) {
    if (!attempt.reviewedVersionIds?.length) continue;
    const read = new Set(attempt.reviewedVersionIds);
    for (const { delivery } of attempt.inputDeliveries ?? []) {
      if (!read.has(delivery.versionId)) continue;
      const group = readers.get(delivery.versionId) ?? [];
      group.push(attempt);
      readers.set(delivery.versionId, group);
    }
  }

  const history = new Map<string, DeliveryRecord[]>();
  const latest = new Map<string, DeliveryRecord>();
  const readSteps = new Set<string>();
  for (const entry of entries) {
    if (!entry.delivery) continue;
    const versions = [entry.delivery, ...(entry.deliveries ?? [])].reverse();
    const records = versions.map(version => {
      // Only versions from the same step and starting commit can be compared across retries.
      const key = JSON.stringify([entry.stepId, version.base]);
      const previous = latest.get(key);
      const seenBy = readers.get(version.versionId) ?? [];
      // A new starting commit prevents comparison but doesn't erase earlier reads.
      const record = {
        version, readers: seenBy, previous,
        olderReadOnly: !seenBy.length && readSteps.has(entry.stepId),
        lastRead: previous?.readers.length ? previous : previous?.lastRead,
      };
      if (seenBy.length) readSteps.add(entry.stepId);
      latest.set(key, record);
      return record;
    });
    history.set(entry.attemptId, records.reverse());
  }
  return history;
}

/** Include all earlier reads, even if another reviewer has since read a newer version. */
export function comparisonBases(record?: DeliveryRecord) {
  const bases = record?.previous ? [record.previous] : [];
  for (let read = record?.lastRead; read; read = read.lastRead) {
    if (read !== record?.previous) bases.push(read);
  }
  return bases;
}
