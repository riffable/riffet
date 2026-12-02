import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cleanStaleEgressDirectories, createEgressDirectory } from './egress-directory.js';

// Use the real filesystem and sockets in a test-specific root.
const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const rebase = (path: string) => path.replace(/^\/tmp\/riffet-egress-\d+(?=\/|$)/, () => fixture.root);
  return {
    ...fs,
    lstat: (path: string) => fs.lstat(rebase(path)),
    mkdir: (path: string, options: { mode?: number }) => fs.mkdir(rebase(path), options),
    mkdtemp: (path: string) => fs.mkdtemp(rebase(path)),
    opendir: (path: string) => fs.opendir(rebase(path)),
    rmdir: (path: string) => fs.rmdir(rebase(path)),
    unlink: (path: string) => fs.unlink(rebase(path)),
  };
});

it.skipIf(process.geteuid === undefined)('cleans only owned stale proxy directories and rejects a linked root', async () => {
  const base = await mkdtemp('/tmp/riffet-egress-test-');
  const root = fixture.root = join(base, 'private');
  const stale = join(root, '2147483647-staleA');
  const linked = join(root, '2147483647-linkAb');
  const live = join(root, `${process.pid}-liveAb`);
  const unrelated = join(base, 'unrelated');
  const server = createServer();
  try {
    await mkdir(root, { mode: 0o700 });
    for (const path of [stale, live, unrelated]) await mkdir(path, { mode: 0o700 });
    await symlink(unrelated, linked);
    await writeFile(join(unrelated, 'sentinel'), 'present');
    const socket = join(stale, 'proxy.sock');
    await once(server.listen(socket), 'listening');
    expect((await stat(socket)).isSocket()).toBe(true);

    await cleanStaleEgressDirectories();
    await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(live)).isDirectory()).toBe(true);
    expect((await lstat(linked)).isSymbolicLink()).toBe(true);
    expect((await stat(join(unrelated, 'sentinel'))).isFile()).toBe(true);

    const active = await createEgressDirectory();
    const info = await stat(active);
    expect(info.uid).toBe(process.geteuid!());
    expect(info.mode & 0o777).toBe(0o700);

    fixture.root = join(base, 'linked-root');
    await symlink(root, fixture.root);
    await expect(createEgressDirectory()).rejects.toThrow('must be private');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(base, { recursive: true, force: true });
  }
});
