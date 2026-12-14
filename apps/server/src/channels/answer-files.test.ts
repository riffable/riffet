import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceService } from '../workspace/index.js';
import { answerFiles } from './answer-files.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 3])]);

describe('files an IM answer names', () => {
  let base = '';
  afterEach(async () => { if (base) await rm(base, { recursive: true, force: true }); });

  it('sends project images and binary files once each, and nothing outside the project, from the attachment store, text, or a code reference', async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-answer-files-')));
    const project = path.join(base, 'project');
    const outside = path.join(base, 'outside');
    await mkdir(path.join(project, 'out'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(project, 'out', 'chart.png'), PNG);
    await writeFile(path.join(project, 'out', 'report.pdf'), PDF);
    await writeFile(path.join(project, 'notes.md'), '# notes\n');
    await writeFile(path.join(project, 'main.bin'), PDF);
    await writeFile(path.join(project, 'out', 'data.zip'), PDF);
    await writeFile(path.join(outside, 'leak.png'), PNG);
    await writeFile(path.join(outside, 'leak.pdf'), PDF);
    const workspace = new WorkspaceService({ stateDir: path.join(base, 'state') });
    const stored = await workspace.upload(project, { name: 'other.png', mimeType: 'image/png', dataBase64: PNG.toString('base64') });

    const answer = [
      '![图](out/chart.png) ![外面](' + path.join(outside, 'leak.png') + ') ![远程](https://example.com/a.png) ![附件库](' + path.join(base, 'state', 'attachments', `${stored.id}.bin`) + ')',
      '[报告](out/report.pdf) [外面](' + path.join(outside, 'leak.pdf') + ') [笔记](notes.md) [代码](main.bin#L3) [网页](https://example.com)',
      '[同一份](' + path.join(project, 'out', 'report.pdf') + ') [绝对路径](' + path.join(project, 'out', 'data.zip') + ')',
    ].join('\n\n');
    const files = await answerFiles(answer, project, workspace, []);

    expect(files.map(file => [file.kind, file.ref, file.name])).toEqual([
      ['image', 'out/chart.png', 'chart.png'],
      ['file', 'out/report.pdf', 'report.pdf'],
      ['file', path.join(project, 'out', 'data.zip'), 'data.zip'],
    ]);
    expect(files[0]!.mimeType).toBe('image/png');
    expect((await files[1]!.read()).equals(PDF)).toBe(true);
  });
});
