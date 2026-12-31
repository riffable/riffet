import { chmodSync, renameSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { transcriptLines } from './transcript-file.js';
import { transcriptBatch } from './transcript-batch.js';

it('continues past an oversized record and keeps the offsets of committed lines', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-native-history-'));
  try {
    const file = join(directory, 'history.jsonl');
    await writeFile(file, '["甲"]\n' + 'x'.repeat(150_000) + '\n["乙"]\n["未');
    const rows = [];
    for await (const row of transcriptLines(file, { maxLineBytes: 12, probeBytes: 5 })) rows.push(row);
    expect(rows.map(row => [row.text, row.start, row.end])).toEqual([
      ['["甲"]', 0, 8],
      [undefined, 8, 150_009],
      ['["乙"]', 150_009, 150_017],
    ]);
    expect(rows[1]?.prefix).toMatch(/^x+$/);
    expect(rows[1]?.tail).toEqual(Buffer.from('xxxx\n'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not return a journal batch when the oversized row handling races replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-native-history-'));
  try {
    const file = join(directory, 'history.jsonl'), replacement = join(directory, 'replacement.jsonl');
    await writeFile(file, 'one\ntwo\n');
    await writeFile(replacement, 'new\nrow\n');
    await expect(transcriptBatch(file, 0, 4, undefined, () => {
      renameSync(replacement, file);
      return true;
    }, { maxLineBytes: 2 })).rejects.toMatchObject({ code: 'NATIVE_HISTORY_CHANGED' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('refuses a replacement after the first record even when the reader stops at that record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-native-history-'));
  try {
    const file = join(directory, 'history.jsonl'), replacement = join(directory, 'new.jsonl');
    await writeFile(file, 'one\ntwo\n');
    await writeFile(replacement, 'new\nrow\n');
    const reader = transcriptLines(file);
    expect((await reader.next()).value?.text).toBe('one');
    await rename(replacement, file);
    await expect(reader.return(undefined)).rejects.toMatchObject({ code: 'NATIVE_HISTORY_CHANGED' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('tolerates metadata-only ctime updates on append-only reads while keeping strict reads guarded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'riffet-native-history-'));
  try {
    const file = join(directory, 'history.jsonl');
    await writeFile(file, 'one\ntwo\n');
    await new Promise(resolve => setTimeout(resolve, 20));
    const batch = await transcriptBatch(file, 0, 4, undefined, () => {
      chmodSync(file, 0o600);
      return true;
    }, { maxLineBytes: 2 });
    expect(batch.lines.length).toBeGreaterThan(0);

    const strict = transcriptLines(file, { allowAppend: false });
    expect((await strict.next()).value?.text).toBe('one');
    await new Promise(resolve => setTimeout(resolve, 20));
    chmodSync(file, 0o644);
    await expect(strict.return(undefined)).rejects.toMatchObject({ code: 'NATIVE_HISTORY_CHANGED' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
