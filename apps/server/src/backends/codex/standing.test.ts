import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';
import type { StandingLaunch } from '../types.js';
import { CodexBackendAdapter } from './index.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import { CodexObservation } from './observation.js';
import { protectedPath, standingProtects, standingSkill, STANDING_PROFILE, type CodexStanding } from './standing.js';
import { prepareTraeStandingHome } from './standing-home.js';

const dirs: string[] = [];
const originalTraeCliHome = process.env.TRAECLI_HOME;
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalTraeCliHome === undefined) delete process.env.TRAECLI_HOME;
  else process.env.TRAECLI_HOME = originalTraeCliHome;
});

describe('Codex / TRAE standing path canonicalization', () => {
  it('canonicalizes uncreated directories, uncreated files, and leaf symlinks in protectedPath and standingProtects', () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-codex-standing-'));
    dirs.push(base);
    const physicalHome = join(base, 'data00', 'home', 'alice');
    const logicalHome = join(base, 'home', 'alice');
    mkdirSync(physicalHome, { recursive: true });
    mkdirSync(join(base, 'home'), { recursive: true });
    symlinkSync(physicalHome, logicalHome);
    const realHome = realpathSync(physicalHome);

    // Uncreated directory under symlinked home.
    const uncreatedFolderGlob = join(logicalHome, 'assistant', 'skills', '**');
    expect(protectedPath(uncreatedFolderGlob)).toBe(join(realHome, 'assistant', 'skills', '**'));

    // Uncreated file under symlinked home.
    const uncreatedFile = join(logicalHome, 'assistant', 'AGENTS.md');
    expect(protectedPath(uncreatedFile)).toBe(join(realHome, 'assistant', 'AGENTS.md'));

    // Leaf symlink pointing to a protected file (even before target exists).
    const leafSymlink = join(base, 'sneaky-link');
    symlinkSync(uncreatedFile, leafSymlink);
    expect(protectedPath(leafSymlink)).toBe(join(realHome, 'assistant', 'AGENTS.md'));

    const standing: CodexStanding = {
      memberDir: join(logicalHome, 'assistant'),
      baseInstructions: '',
      developerInstructions: '',
      mcpServers: {},
      protectedFiles: [uncreatedFolderGlob, uncreatedFile],
      compactAtTokens: 200_000,
      skillRoots: [join(logicalHome, 'assistant', 'skills')],
    };

    // Physical write into uncreated protected folder must be blocked.
    expect(standingProtects(join(realHome, 'assistant', 'skills', 'evil.md'), standing)).toBe(true);
    // Write through leaf symlink to protected file must be blocked.
    expect(standingProtects(leafSymlink, standing)).toBe(true);
    // Sibling path sharing prefix must not be falsely matched.
    expect(standingProtects(join(realHome, 'assistant', 'skills2', 'ok.md'), standing)).toBe(false);
    // Skill lookup matches physical skill path against logical skill root.
    expect(standingSkill(join(realHome, 'assistant', 'skills', 'foo', 'SKILL.md'), standing)).toBe(true);
  });

  it('produces identical canonical TRAE standing homes and permission rules across symlinked spellings', async () => {
    delete process.env.TRAECLI_HOME;
    const base = mkdtempSync(join(tmpdir(), 'riffet-trae-standing-'));
    dirs.push(base);
    const physicalHome = join(base, 'data00', 'home', 'alice');
    const logicalHome = join(base, 'home', 'alice');
    mkdirSync(join(physicalHome, 'state', 'assistant', 'memory'), { recursive: true });
    mkdirSync(join(physicalHome, 'trae-home', 'cli'), { recursive: true });
    mkdirSync(join(base, 'home'), { recursive: true });
    symlinkSync(physicalHome, logicalHome);
    const realHome = realpathSync(physicalHome);

    const makeLaunch = (root: string): StandingLaunch => ({
      systemPromptFile: join(root, 'state', 'system.md'),
      instructionFiles: [join(root, 'state', 'assistant', 'AGENTS.md')],
      memoryDir: join(root, 'state', 'assistant', 'memory'),
      skillsDir: join(root, 'state', 'assistant', 'skills'),
      pluginDirs: [],
      mcpConfigFiles: [],
      protectedFiles: [join(root, 'state', 'assistant', 'skills', '**'), join(root, 'state', 'assistant', 'AGENTS.md')],
      compactAtTokens: 200_000,
    });
    const makeProfile = (root: string) => ({
      id: 'local',
      backendId: 'traex' as const,
      name: 'TRAE',
      isDefault: true,
      config: { configDir: join(root, 'trae-home') },
    });

    const fromLogical = await prepareTraeStandingHome(makeLaunch(logicalHome), makeProfile(logicalHome));
    const fromPhysical = await prepareTraeStandingHome(makeLaunch(realHome), makeProfile(realHome));

    expect(fromLogical).toEqual(fromPhysical);
    expect(fromLogical.TRAE_HOME.startsWith(join(realHome, 'state', 'traex'))).toBe(true);
    expect(fromLogical.TRAECLI_HOME).toBe(join(realHome, 'trae-home', 'cli'));

    const parsed = parse(readFileSync(join(fromLogical.TRAE_HOME, 'traecli.toml'), 'utf8')) as {
      permissions: Record<string, { filesystem: Record<string, string> }>;
    };
    const fsRules = parsed.permissions[STANDING_PROFILE]!.filesystem;
    expect(fsRules[join(realHome, 'state', 'assistant', 'skills', '**')]).toBe('read');
    expect(fsRules[join(realHome, 'state', 'assistant', 'AGENTS.md')]).toBe('read');
    expect(fsRules[join(realHome, 'state', 'traex')]).toBe('none');
    expect(fsRules[join(realHome, 'state', 'assistant', 'memory')]).toBe('read');
    expect(parsed).toMatchObject({ features: { memories: false } });
  });

  it('canonicalizes continuationKey and executable comparison across symlinked paths', () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-codex-cont-'));
    dirs.push(base);
    const physicalRoot = join(base, 'physical');
    const logicalRoot = join(base, 'logical');
    mkdirSync(join(physicalRoot, '.codex'), { recursive: true });
    mkdirSync(join(physicalRoot, 'bin'), { recursive: true });
    const bin = join(physicalRoot, 'bin', 'codex');
    writeFileSync(bin, '#!/bin/sh\n');
    chmodSync(bin, 0o755);
    symlinkSync(physicalRoot, logicalRoot);

    const adapter = new CodexBackendAdapter(undefined, codexFlavor);
    const p1 = { id: 'p1', backendId: 'codex' as const, name: 'P1', isDefault: true, config: { configDir: join(logicalRoot, '.codex'), executable: join(logicalRoot, 'bin', 'codex') } };
    const p2 = { id: 'p2', backendId: 'codex' as const, name: 'P2', isDefault: false, config: { configDir: join(physicalRoot, '.codex'), executable: bin } };

    expect(adapter.continuationKey(p1)).toBe(adapter.continuationKey(p2));
    expect(adapter.canContinueProfile(p1, p2)).toBe(true);

    const traex = new CodexBackendAdapter(undefined, traexFlavor);
    expect(traex.canContinueProfile(
      { ...p1, backendId: 'traex' },
      { ...p2, backendId: 'traex' },
    )).toBe(true);
  });

  it('matches Codex observation hooks whether hooks/list reports logical or canonical scriptDir', async () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-codex-obs-'));
    dirs.push(base);
    const physicalState = join(base, 'physical-state');
    const logicalState = join(base, 'logical-state');
    mkdirSync(physicalState, { recursive: true });
    symlinkSync(physicalState, logicalState);
    const realState = realpathSync(physicalState);

    const observation = new CodexObservation(logicalState);
    const transport = {
      request: vi.fn(async () => ({
        data: [{
          hooks: [{
            source: 'sessionFlags',
            key: 'hook-1',
            currentHash: 'abc',
            trustStatus: 'trusted',
            command: `node '${join(realState, 'codex-hook', 'hook-cli.mjs')}' 25000`,
          }],
        }],
      })),
    } as unknown as CodexAppServerClient;

    await expect(observation.probe(transport, base)).resolves.toBe('active');
  });
});
