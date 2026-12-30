import { execFile } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';

async function emptyDirectory() {
  const root = await mkdtemp(join(tmpdir(), 'riffet-init-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it('checks a package in place and only builds source on request, without running it', async () => {
  const root = await emptyDirectory();
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'packages/plugin-api/src/cli.ts', ...args]);
  await cp('packages/plugin-api/templates/speech', root, { recursive: true, filter: file => !file.endsWith('/dist') });
  const entry = join(root, 'server/index.mjs');
  await writeFile(entry, "throw new Error('plugin must not run');");
  await cli('check', root);
  expect(await readdir(root)).not.toContain('dist');
  await cli('check', '--source', root);
  await cli('check', join(root, 'dist/package'));
  await writeFile(entry, "import './missing.js';");
  await expect(cli('check', '--source', root)).rejects.toThrow('missing.js');
});
