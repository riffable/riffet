import { mkdtemp, mkdir, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { buffer } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { indexExecutable } from '../process/index-bin.js';
import { applySyncArchive, computeManifestHashes, packSyncArchive, planRemoteSync, scanSyncManifest } from './remote-sync.js';

it.skipIf(!indexExecutable())('keeps sync manifests, hash decisions and uncompressed archive bytes compatible with older peers', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'riffet-sync-compatible-'));
  const root = join(temp, 'source');
  const dest = join(temp, 'target');
  const long = 'sub/' + '目录'.repeat(36);
  const bytes = Buffer.from([1, 255, 10, 0]);
  try {
    await mkdir(join(root, 'sub'), { recursive: true });
    await mkdir(join(root, 'build'));
    await writeFile(join(root, 'build/output'), bytes);
    await writeFile(join(root, '.gitignore'), '*.log\n');
    await writeFile(join(root, 'sub/.gitignore'), '!keep.log\n');
    await writeFile(join(root, 'sub/keep.log'), bytes);
    await writeFile(join(root, 'sub/drop.log'), bytes);
    await writeFile(join(root, long), bytes);
    await symlink(long, join(root, 'local'));
    await symlink('..', join(root, 'outside'));

    const transfer = async (backend: 'native' | 'legacy') => {
      vi.stubEnv('RIFFET_INDEX_BACKEND', backend);
      const scan = await scanSyncManifest(root, { useGitignore: true });
      const paths = scan.entries.map(item => item.path);
      const hashes = await computeManifestHashes(root, paths);
      const entries = scan.entries.map(item => ({
        ...item, mtimeMs: item.mtimeMs - 2000,
        sha256: item.path === long ? hashes[item.path] : undefined,
      }));
      const plan = await planRemoteSync({ remoteDir: root, entries, delete: true });
      const packed = packSyncArchive(root, [...paths, 'gone/removed'], { encoding: 'identity' });
      const tar = await buffer(packed.stream);
      return { scan, hashes, plan, tar, stats: await packed.stats };
    };

    const legacy = await transfer('legacy');
    const native = await transfer('native');
    expect(native).toEqual(legacy);
    expect(native.scan.skippedSymlinks).toEqual(['outside']);
    expect(native.plan).toMatchObject({ delete: ['sub/drop.log'], unchanged: 2 });
    await applySyncArchive(dest, Readable.from([native.tar]), { encoding: 'identity' });
    expect(await readFile(join(dest, long))).toEqual(bytes);
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});

const backends = indexExecutable() ? ['legacy', 'native'] : ['legacy'];

it.each(backends)('cleans up partial sync entries and waits for archive and compression integrity before deleting (%s)', async backend => {
  const temp = await mkdtemp(join(tmpdir(), 'riffet-sync-truncated-'));
  const dest = join(temp, 'target');
  try {
    vi.stubEnv('RIFFET_INDEX_BACKEND', backend);
    await mkdir(dest);
    await writeFile(join(dest, 'keep'), 'original');
    await writeFile(join(temp, 'new'), Buffer.alloc(128 * 1024, 1));
    const packed = packSyncArchive(temp, ['new'], { encoding: 'identity' });
    const tar = await buffer(packed.stream);
    await packed.stats;
    const badHeader = Buffer.from(tar);
    badHeader[0] ^= 1;
    for (const invalid of [tar.subarray(0, 65536), Buffer.alloc(512), badHeader]) {
      await expect(applySyncArchive(dest, Readable.from([invalid]), {
        encoding: 'identity', deletePaths: ['keep'],
      })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(await readdir(dest)).toEqual(['keep']);
    const damaged = gzipSync(tar);
    damaged[damaged.length - 1] ^= 1;
    await expect(applySyncArchive(dest, Readable.from([damaged]), {
      encoding: 'gzip', deletePaths: ['keep'],
    })).rejects.toBeDefined();
    expect(await readFile(join(dest, 'keep'), 'utf8')).toBe('original');
    expect((await readdir(dest)).some(name => name.includes('.riffet-sync-tmp-'))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});

it.each(backends)('keeps the previous destination when a file shrinks during packing (%s)', async backend => {
  const temp = await mkdtemp(join(tmpdir(), 'riffet-sync-shrink-'));
  const dest = join(temp, 'target');
  const file = join(temp, 'item');
  try {
    vi.stubEnv('RIFFET_INDEX_BACKEND', backend);
    await mkdir(dest);
    await writeFile(join(dest, 'item'), 'original');
    await writeFile(file, '');
    await truncate(file, 8 * 1024 * 1024);
    const packed = packSyncArchive(temp, ['item'], { encoding: 'identity' });
    async function* transfer() {
      let first = true;
      for await (const chunk of packed.stream) {
        if (first) { first = false; await truncate(file, 0); }
        yield chunk;
      }
    }
    const applied = applySyncArchive(dest, Readable.from(transfer()), { encoding: 'identity' });
    await Promise.all([
      expect(packed.stats).rejects.toMatchObject({ code: 'SYNC_FAILED' }),
      expect(applied).rejects.toBeDefined(),
    ]);
    expect(await readFile(join(dest, 'item'), 'utf8')).toBe('original');
    expect(await readdir(dest)).toEqual(['item']);
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  }
});
