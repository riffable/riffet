import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost, StandingLaunch } from '../types.js';
import { CodexBackendAdapter } from './index.js';
import * as configModule from './config.js';
import { codexFlavor, readProbe, traexFlavor } from './flavors.js';
import { CodexObservation } from './observation.js';
import { codexStanding, protectedPath, standingProtects, standingSkill, standingSkills, standingThreadConfig, STANDING_PROFILE, type CodexStanding } from './standing.js';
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

    const skillDir = join(logicalHome, 'assistant', 'skills', 'foo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), 'demo');
    const standing: CodexStanding = {
      memberDir: join(logicalHome, 'assistant'),
      baseInstructions: '',
      developerInstructions: '',
      mcpServers: {},
      protectedFiles: [uncreatedFolderGlob, uncreatedFile],
      compactAtTokens: 200_000,
      ...standingSkills({ skillsDir: join(logicalHome, 'assistant', 'skills'), pluginDirs: [] }),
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

  it.each([codexFlavor, traexFlavor])('keeps $id member skills and disabled paths identical across the picker and thread launch', async flavor => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'riffet-standing-probe-')));
    dirs.push(root);
    const state = join(root, 'state');
    const member = join(state, 'team', 'demo');
    const skillsDir = join(member, '.claude', 'skills');
    const memoryDir = join(state, 'team-public', 'demo', 'chats', 'one', 'memory');
    const pack = join(member, 'packs', 'demo');
    const linked = join(root, 'checkout', 'selected');
    const workspace = join(root, 'workspace');
    const owner = join(root, 'owner');
    for (const path of [memoryDir, workspace, owner, skillsDir]) mkdirSync(path, { recursive: true });
    const launch: StandingLaunch = {
      systemPromptFile: join(state, 'public.md'), instructionFiles: [join(member, 'AGENTS.md')],
      publicStateRoot: state, memoryDir, skillsDir, pluginDirs: [pack], mcpConfigFiles: [],
      protectedFiles: [memoryDir, join(memoryDir, '**')], hiddenPaths: [join(member, 'memory')],
    };
    writeFileSync(launch.systemPromptFile, 'Shared');
    writeFileSync(launch.instructionFiles[0]!, 'Member');
    const skill = (path: string, name: string, enabled = true) => {
      mkdirSync(path, { recursive: true });
      const file = join(path, 'SKILL.md');
      writeFileSync(file, name);
      return { name, path: file, enabled };
    };
    const visible = [
      skill(linked, 'linked'), skill(join(pack, 'skills', 'report'), 'demo:report'),
      skill(join(pack, 'skills', 'group', 'grouped'), 'demo:grouped'),
    ];
    const hidden = [
      skill(join(linked, 'nested'), 'nested'), skill(join(member, 'memory'), 'private'),
      skill(join(skillsDir, 'disabled'), 'disabled', false), skill(join(owner, 'skills', 'outside'), 'outside'),
      skill(join(pack, 'skills', 'report', 'nested'), 'demo:nested'),
    ];
    symlinkSync(linked, join(skillsDir, 'selected'), 'junction');
    symlinkSync(join(member, 'memory'), join(skillsDir, 'private'), 'junction');
    const request = vi.fn(async (method: string) => method === 'skills/list'
      ? { data: [{ skills: [...visible, ...hidden] }] } : {});
    const transport = { request, dispose: vi.fn() } as unknown as CodexAppServerClient;
    const standing = codexStanding(launch, flavor.id)!;
    expect(standing.skillRoots.sort()).toEqual([pack, linked, join(skillsDir, 'disabled')].sort());
    const overrides = await standingThreadConfig(transport, workspace, standing, [], flavor);
    expect(overrides['skills.config']).toEqual(hidden.map(({ path }) => ({ path, enabled: false })));
    const profile = { id: 'local', backendId: flavor.id, name: flavor.label, isDefault: true, config: { configDir: owner } };
    const session = { id: 'test', agentMemberId: 'demo' } as Session;
    const project = { id: 'task', cwd: workspace } as Project;
    const host = { standing: { launch: (_: Project, current?: Session) => current === session ? launch : undefined } } as NativeBackendHost;
    const adapter = new CodexBackendAdapter(async () => transport, flavor);
    const probe = vi.spyOn(configModule, 'probeAppServer').mockResolvedValue(readProbe('traecli 0.225.0', 'Usage: app-server --listen unix://', ''));
    try {
      const listing = await adapter.extensions.loaded!(host, project, profile, session);
      expect(listing.skills).toEqual(visible.map(({ name }) => ({ name })));
      expect(request).toHaveBeenCalledWith('skills/extraRoots/set', { extraRoots: expect.arrayContaining([linked, pack]) }, 10_000);
    } finally { probe.mockRestore(); }
    if (flavor.id === 'traex') {
      delete process.env.TRAECLI_HOME;
      writeFileSync(join(owner, 'traecli.toml'), 'skills.config = [{ path = ' + JSON.stringify(hidden[2]!.path) + ', enabled = false }]');
      const derived = await prepareTraeStandingHome(launch, profile, workspace);
      const config = parse(readFileSync(join(derived.TRAE_HOME, 'traecli.toml'), 'utf8'));
      expect(config.skills).toEqual({ config: [{ path: hidden[2]!.path, enabled: false }] });
      expect(config.features).not.toHaveProperty('codex_git_commit');
      for (const settings of Object.values(config.permissions as Record<string, { filesystem: Record<string, string> }>)) {
        const files = settings.filesystem;
        expect(files[state]).toBe('none');
        expect(files[linked]).toBe('read');
        expect(files[memoryDir]).toBe('read');
        if (process.platform === 'linux') {
          expect(files[owner]).toBe('none');
          expect(files[join(state, '**')]).toBeUndefined();
          expect(files[join(owner, '**')]).toBeUndefined();
          expect(files[join(owner, 'cli')]).toBeUndefined();
          expect(files[member]).toBeUndefined();
        }
      }
      if (process.platform === 'linux') {
        const hook = join(owner, 'cli', 'hooks', 'commit-attribution', 'marker');
        writeFileSync(hook, 'keep');
        const nested = await prepareTraeStandingHome(launch, profile, member);
        expect(nested.TRAE_HOME).not.toEqual(derived.TRAE_HOME);
        expect(readFileSync(hook, 'utf8')).toBe('keep');
        const other = parse(readFileSync(join(nested.TRAE_HOME, 'traecli.toml'), 'utf8'));
        for (const settings of Object.values(other.permissions as Record<string, { filesystem: Record<string, string> }>)) {
          expect(settings.filesystem[join(state, '**')]).toBe('none');
          expect(settings.filesystem[owner]).toBe('none');
        }
      }
    }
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

    const fromLogical = await prepareTraeStandingHome(makeLaunch(logicalHome), makeProfile(logicalHome), logicalHome);
    const fromPhysical = await prepareTraeStandingHome(makeLaunch(realHome), makeProfile(realHome), realHome);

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
