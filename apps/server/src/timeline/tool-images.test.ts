import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeWorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import { Journal } from '../journal/journal.js';
import { JournalLaneWriter } from '../journal/ingest.js';
import { sessionToolImages, toolImageBlobHash } from './tool-images.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d494844520000043800000924', 'hex'), Buffer.alloc(64 * 1024, 7)]);
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

const result = (id: string, image: Record<string, unknown>): NativeWorkbenchEvent => ({
  type: 'tool_call_update', nativeId: `${id}:result`, sessionId: 's', sequence: 0, createdAt: '2026-12-02T00:00:00.000Z',
  data: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'image', ...image } }] },
} as NativeWorkbenchEvent);

const stored = (journal: Journal, nativeId: string) =>
  ((journal.entity('s', nativeId)!.payload as NativeWorkbenchEvent).data as { content: Array<{ content: Record<string, unknown> }> }).content[0]!.content;

describe('tool images', () => {
  it('keep showing a viewed file after it moved, across re-reads and a rebuild', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-tool-images-'));
    dirs.push(dir);
    const file = join(dir, '预览_001.png');
    await writeFile(file, PNG);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 's', sessionToolImages(journal, 's'));

    writer.commit({ events: [result('view', { path: file })], cursor: '1' });
    const image = stored(journal, 'view:result');
    expect(image).toMatchObject({ path: file, mimeType: 'image/png', bytes: PNG.length, width: 1080, height: 2340 });
    const hash = toolImageBlobHash(String(image.snapshot))!;
    expect(journal.sessionBlob('s', hash)?.bytes()).toEqual(PNG);

    await rm(file);
    const { lastSeq } = journal.peek('s')!;
    writer.commit({ events: [result('view', { path: file })], cursor: '2' });
    expect(journal.peek('s')!.lastSeq).toBe(lastSeq);
    expect(stored(journal, 'view:result').snapshot).toBe(image.snapshot);

    journal.rebuild('s');
    expect(journal.sessionBlob('s', hash)?.bytes()).toEqual(PNG);
  });

  it('moves image data beyond the inline budget out of the row', () => {
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 's', sessionToolImages(journal, 's'));
    writer.commit({ events: [result('shot', { data: PNG.toString('base64'), mimeType: 'image/png' })], cursor: '1' });
    const image = stored(journal, 'shot:result');
    expect(image.data).toBeUndefined();
    expect(journal.sessionBlob('s', toolImageBlobHash(String(image.snapshot))!)?.bytes()).toEqual(PNG);
  });
});
