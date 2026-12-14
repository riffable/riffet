import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findJsonlTailStart } from './transcript-file.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeFile(lines: string[], trailing = ''): Promise<{ path: string; offsets: number[]; size: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-transcript-tail-'));
  dirs.push(dir);
  const path = join(dir, 'session.jsonl');
  const offsets: number[] = [];
  let offset = 0;
  const parts: string[] = [];
  for (const line of lines) {
    offsets.push(offset);
    const full = `${line}\n`;
    parts.push(full);
    offset += Buffer.byteLength(full);
  }
  if (trailing) {
    parts.push(trailing);
    offset += Buffer.byteLength(trailing);
  }
  await writeFile(path, parts.join(''), 'utf8');
  return { path, offsets, size: offset };
}

function classifyByType(line: Buffer): 'prompt' | 'count' | 'skip' {
  const row = JSON.parse(line.toString('utf8')) as { type: string };
  if (row.type === 'prompt') return 'prompt';
  if (row.type === 'assistant') return 'count';
  return 'skip';
}

describe('findJsonlTailStart', () => {
  it('returns floor when suffix fits inside minSeekBytes or on soft abort / missing file', async () => {
    const file = await makeFile([
      JSON.stringify({ type: 'prompt', id: 0 }),
      JSON.stringify({ type: 'assistant', id: 1 }),
    ]);
    expect(await findJsonlTailStart(file.path, {
      floor: file.offsets[1]!,
      minSeekBytes: file.size - file.offsets[1]!,
      targetBytes: 10,
      classify: classifyByType,
    })).toBe(file.offsets[1]);

    const controller = new AbortController();
    controller.abort();
    expect(await findJsonlTailStart(file.path, {
      floor: 12,
      targetBytes: 10,
      signal: controller.signal,
      softAbort: true,
      classify: classifyByType,
    })).toBe(12);

    await expect(findJsonlTailStart(file.path, {
      floor: 12,
      targetBytes: 10,
      signal: controller.signal,
      classify: classifyByType,
    })).rejects.toThrow();

    expect(await findJsonlTailStart(join(file.path, '..', 'missing.jsonl'), {
      floor: 7,
      targetBytes: 10,
      softAbort: true,
      classify: classifyByType,
    })).toBe(7);
  });

  it('finds the earliest prompt meeting targetRows/targetBytes while ignoring skipped rows and torn EOF', async () => {
    const file = await makeFile([
      JSON.stringify({ type: 'prompt', id: 0, pad: 'a'.repeat(40) }),
      JSON.stringify({ type: 'assistant', id: 1, pad: 'b'.repeat(40) }),
      JSON.stringify({ type: 'prompt', id: 2, pad: 'c'.repeat(40) }),
      JSON.stringify({ type: 'noise', id: 3, pad: 'n'.repeat(200) }),
      JSON.stringify({ type: 'assistant', id: 4, pad: 'd'.repeat(40) }),
      JSON.stringify({ type: 'prompt', id: 5, pad: 'e'.repeat(40) }),
      JSON.stringify({ type: 'assistant', id: 6, pad: 'f'.repeat(40) }),
    ], '{"type":"prompt","torn":true');

    // Last turn (lines 5+6) is 2 counted rows; requiring 3 rows walks past noise (line 3) to prompt at line 2.
    expect(await findJsonlTailStart(file.path, {
      targetBytes: 10_000,
      targetRows: 3,
      maxWindowBytes: file.size,
      classify: classifyByType,
    })).toBe(file.offsets[2]);
  });

  it('falls back to the first complete record in the window when fallback is next-line', async () => {
    const file = await makeFile([
      JSON.stringify({ type: 'prompt', id: 0, pad: 'a'.repeat(80) }),
      JSON.stringify({ type: 'assistant', id: 1, pad: 'b'.repeat(80) }),
      JSON.stringify({ type: 'assistant', id: 2, pad: 'c'.repeat(80) }),
    ]);

    // Window starts mid-line inside line 1, so the first complete record is line 2.
    const maxWindowBytes = file.size - (file.offsets[1]! + 10);
    expect(await findJsonlTailStart(file.path, {
      targetBytes: 10,
      maxWindowBytes,
      fallback: 'next-line',
      classify: classifyByType,
    })).toBe(file.offsets[2]);

    // Window smaller than a single line with no newline falls back to EOF.
    const noNewline = await makeFile([JSON.stringify({ type: 'assistant', pad: 'x'.repeat(200) })], 'torn-tail-without-nl');
    expect(await findJsonlTailStart(noNewline.path, {
      targetBytes: 10,
      maxWindowBytes: 10,
      fallback: 'next-line',
      classify: classifyByType,
    })).toBe(noNewline.size);
  });

  it('supports span stopping (earliest prompt within targetBytes, or first prompt before it up to maxWindowBytes)', async () => {
    const file = await makeFile([
      JSON.stringify({ type: 'prompt', id: 0, pad: 'a'.repeat(100) }),
      JSON.stringify({ type: 'assistant', id: 1, pad: 'b'.repeat(300) }),
      JSON.stringify({ type: 'prompt', id: 2, pad: 'c'.repeat(100) }),
      JSON.stringify({ type: 'assistant', id: 3, pad: 'd'.repeat(100) }),
      JSON.stringify({ type: 'prompt', id: 4, pad: 'e'.repeat(100) }),
      JSON.stringify({ type: 'assistant', id: 5, pad: 'f'.repeat(100) }),
    ]);

    // Both line 2 and line 4 fall inside the last 550 bytes; span mode picks the earliest inside that span (line 2).
    expect(await findJsonlTailStart(file.path, {
      targetBytes: 550,
      maxWindowBytes: file.size,
      stopOn: 'span',
      classify: line => classifyByType(line) === 'prompt',
    })).toBe(file.offsets[2]);

    // No prompt in the last 100 bytes; span mode expands backwards and stops at the first prompt it reaches (line 4).
    expect(await findJsonlTailStart(file.path, {
      targetBytes: 100,
      maxWindowBytes: file.size,
      stopOn: 'span',
      classify: line => classifyByType(line) === 'prompt',
    })).toBe(file.offsets[4]);
  });

  it('reassembles multi-byte UTF-8 lines split across 256 KiB read chunks and skips oversized lines', async () => {
    // Line 1 is > 300 KiB of 3-byte UTF-8 characters so it crosses a 256 KiB chunk boundary mid-character.
    const utf8Prompt = JSON.stringify({ type: 'prompt', text: '你好世界'.repeat(28_000) });
    const oversized = JSON.stringify({ type: 'assistant', text: 'x'.repeat(400_000) });
    const file = await makeFile([
      JSON.stringify({ type: 'prompt', id: 'early' }),
      utf8Prompt,
      oversized,
      JSON.stringify({ type: 'assistant', id: 'last' }),
    ]);

    const seen: string[] = [];
    const start = await findJsonlTailStart(file.path, {
      targetBytes: 100_000,
      maxWindowBytes: file.size,
      maxLineBytes: 360_000,
      stopOn: 'span',
      classify(line) {
        const row = JSON.parse(line.toString('utf8')) as { type: string; text?: string };
        seen.push(row.type);
        return row.type === 'prompt' && (!row.text || row.text.startsWith('你好世界'));
      },
    });
    expect(start).toBe(file.offsets[1]);
    expect(seen).toEqual(['assistant', 'prompt']);
  });
});
