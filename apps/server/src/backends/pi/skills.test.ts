import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiBackendAdapter } from './index.js';

const dirs: string[] = [];
afterEach(() => {
  vi.resetModules();
  vi.doUnmock('node:os');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Pi skill roots and continuation key canonicalization', () => {
  it('deduplicates ~/.agents/skills and preserves user precedence when cwd uses the physical home path', async () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-pi-skills-'));
    dirs.push(base);
    const physicalHome = join(base, 'data00', 'home', 'alice');
    const logicalHome = join(base, 'home', 'alice');
    const project = join(physicalHome, 'workspace', 'app');
    const agentDir = join(logicalHome, '.pi', 'agent');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(physicalHome, '.git'), { recursive: true });
    mkdirSync(join(physicalHome, '.pi', 'agent'), { recursive: true });
    mkdirSync(join(base, 'home'), { recursive: true });
    symlinkSync(physicalHome, logicalHome);
    const realHome = realpathSync(physicalHome);

    vi.resetModules();
    vi.doMock('node:os', async importOriginal => {
      const actual = await importOriginal<typeof import('node:os')>();
      return { ...actual, homedir: () => logicalHome };
    });
    const { piSkillRoots } = await import('./skills.js');
    const roots = await piSkillRoots(agentDir, realpathSync(project));

    const canonicalSharedUser = join(realHome, '.agents', 'skills');
    const matchingSharedUser = roots.filter(root => root === canonicalSharedUser || root === join(logicalHome, '.agents', 'skills'));
    expect(matchingSharedUser).toHaveLength(1);
    const userSkillsIndex = roots.indexOf(join(agentDir, 'skills'));
    const sharedUserIndex = roots.indexOf(matchingSharedUser[0]!);
    expect(userSkillsIndex).toBeGreaterThan(-1);
    expect(sharedUserIndex).toBeGreaterThan(userSkillsIndex);
  });

  it('canonicalizes continuationKey across symlinked configDir spellings', () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-pi-cont-'));
    dirs.push(base);
    const physical = join(base, 'physical', '.pi', 'agent');
    const link = join(base, 'logical');
    mkdirSync(physical, { recursive: true });
    symlinkSync(join(base, 'physical'), link);

    const adapter = new PiBackendAdapter();
    const a = adapter.continuationKey({ id: 'a', backendId: 'pi', name: 'A', isDefault: true, config: { configDir: join(link, '.pi', 'agent') } });
    const b = adapter.continuationKey({ id: 'b', backendId: 'pi', name: 'B', isDefault: false, config: { configDir: physical } });
    expect(a).toBe(b);
    expect(a).toBe(realpathSync(physical));
  });
});
