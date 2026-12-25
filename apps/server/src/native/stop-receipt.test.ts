import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORKBENCH_APPEARANCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { Store } from '../store.js';
import {
  deleteStopReceipt, listStopReceipts, readStopReceipt, recoverableStreamedStops, saveStopReceipt,
  sessionsWithStreamedStops, streamedStops, type StopReceipt,
} from './stop-receipt.js';

const directories: string[] = [];
function scratchDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-stop-receipts-'));
  directories.push(dir);
  return join(dir, 'workbench.db');
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeReceipt(requestId: string, overrides: Partial<StopReceipt> = {}): StopReceipt {
  return {
    request: { requestId, nativeSessionId: 'chat-1' },
    operation: 'stop',
    state: 'completed',
    streamed: true,
    result: 'stopped',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('stop_receipts persistence and migration', () => {
  it('migrates legacy settings native-stops:* rows on startup, preserves order, and drops orphans', () => {
    const dbPath = scratchDb();
    const initial = new Store(dbPath);
    const project = initial.createProject('/tmp/stops', 'stops');
    const session = initial.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', nativeSessionId: 'chat-1' });
    const pending = makeReceipt('req-pending', { state: 'pending', result: undefined });
    const first = makeReceipt('req-1');
    const second = makeReceipt('req-2');
    initial.setSetting(`native-stops:${session.id}`, {
      [JSON.stringify(pending.request.requestId)]: pending,
      [JSON.stringify(first.request.requestId)]: first,
      [JSON.stringify(second.request.requestId)]: second,
    });
    initial.setSetting('native-stops:orphan-session-id', {
      '"orphan"': makeReceipt('orphan'),
    });
    initial.close();

    const reopened = new Store(dbPath);
    try {
      expect(reopened.getSetting(`native-stops:${session.id}`, null)).toBeNull();
      expect(reopened.getSetting('native-stops:orphan-session-id', null)).toBeNull();
      expect(listStopReceipts(reopened, session.id).map(r => r.request.requestId)).toEqual(['req-pending', 'req-1', 'req-2']);
      expect(readStopReceipt(reopened, session.id, { requestId: 'req-1' })).toEqual(first);
      expect(sessionsWithStreamedStops(reopened)).toEqual([session.id]);
      expect(streamedStops(reopened, session.id).map(s => s.requestId)).toEqual(['req-pending', 'req-1', 'req-2']);
      const orphanCount = (reopened.db.prepare('SELECT COUNT(*) AS n FROM stop_receipts WHERE session_id=?').get('orphan-session-id') as { n: number }).n;
      expect(orphanCount).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it('orders streamedStops with monotonic replay bumping, deletes rows on session delete, and uses partial index', () => {
    const store = new Store(':memory:');
    try {
      const project = store.createProject('/tmp/stops-order', 'stops-order');
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', nativeSessionId: 'chat-1' });
      const cap = WORKBENCH_APPEARANCE_BUDGET.receiptsPerConnection;

      saveStopReceipt(store, session.id, makeReceipt('pending-1', { state: 'pending', result: undefined }));
      saveStopReceipt(store, session.id, makeReceipt('first'));
      for (let i = 0; i < cap; i++) saveStopReceipt(store, session.id, makeReceipt(`recent-${i}`));

      const beforeReplay = streamedStops(store, session.id).map(s => s.requestId);
      expect(beforeReplay).toHaveLength(cap + 1);
      expect(beforeReplay[0]).toBe('pending-1');
      expect(beforeReplay).not.toContain('first');

      // Re-saving `first` bumps updated_at monotonically even within the same millisecond.
      saveStopReceipt(store, session.id, makeReceipt('first'));
      const afterReplay = streamedStops(store, session.id).map(s => s.requestId);
      expect(afterReplay[0]).toBe('pending-1');
      expect(afterReplay.at(-1)).toBe('first');
      expect(afterReplay).not.toContain('recent-0');

      const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT session_id FROM stop_receipts WHERE streamed=1 AND state='pending' AND result IS NULL")
        .all() as Array<{ detail: string }>;
      expect(plan.some(step => step.detail.includes('stop_receipts_pending_streamed'))).toBe(true);
      expect(sessionsWithStreamedStops(store)).toEqual([session.id]);

      deleteStopReceipt(store, session.id, { requestId: 'pending-1' });
      expect(sessionsWithStreamedStops(store)).toEqual([]);

      saveStopReceipt(store, session.id, makeReceipt('journal-pending', {
        state: 'pending', result: 'stopped', outcome: { kind: 'interrupted', turnId: 'turn-1' },
      }));
      expect(sessionsWithStreamedStops(store)).toEqual([session.id]);
      expect(recoverableStreamedStops(store, session.id).map(r => r.request.requestId)).toEqual(['journal-pending']);
      expect(streamedStops(store, session.id)).toContainEqual({ requestId: 'journal-pending', state: 'stopped' });

      store.deleteSessions(session.id, [session.id]);
      const remaining = (store.db.prepare('SELECT COUNT(*) AS n FROM stop_receipts WHERE session_id=?').get(session.id) as { n: number }).n;
      expect(remaining).toBe(0);
    } finally {
      store.close();
    }
  });
});
