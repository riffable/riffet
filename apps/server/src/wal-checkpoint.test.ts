import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { startWalCheckpoints } from './wal-checkpoint.js';

describe('startWalCheckpoints', () => {
  it('retries after a transient reader lock clears and truncates a bloated WAL without new writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-wal-test-'));
    const path = join(dir, 'test.db');
    const db = new DatabaseSync(path);
    const reader = new DatabaseSync(path, { readOnly: true });
    let stop: (() => Promise<void>) | undefined;
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, body TEXT);');
      // Hold an open read transaction so the first PASSIVE/TRUNCATE rounds cannot finish.
      reader.exec('BEGIN; SELECT count(*) FROM items;');
      stop = startWalCheckpoints([{ db, path }], undefined, {
        mode: 'worker',
        idleMs: 60_000,
        pollMs: 100,
        truncateWalBytes: 32 * 1024,
      });

      const insert = db.prepare('INSERT INTO items(body) VALUES (?)');
      db.exec('BEGIN');
      for (let i = 0; i < 60; i++) insert.run('x'.repeat(2048));
      db.exec('COMMIT');

      const walPath = `${path}-wal`;
      const beforeSize = statSync(walPath).size;
      expect(beforeSize).toBeGreaterThan(32 * 1024);

      // Let the worker poll multiple times while the reader holds the snapshot.
      await new Promise(resolve => setTimeout(resolve, 450));
      expect(statSync(walPath).size).toBeGreaterThan(0);

      // Release the reader without writing again; worker must retry and truncate the WAL to 0 bytes.
      reader.exec('COMMIT');

      const deadline = Date.now() + 5_000;
      let walSize = statSync(walPath).size;
      while (walSize > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        walSize = statSync(walPath).size;
      }
      expect(walSize).toBe(0);
    } finally {
      await stop?.();
      try { reader.close(); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
