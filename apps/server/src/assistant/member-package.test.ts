import { link, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { TEAM_BUDGET } from '../../../../packages/contracts/src/index.js';
import { Store } from '../store.js';
import { MemberMemoryService } from './member-memory.js';
import { AgentTeamService } from './team.js';
import { exportMemberPackage, importMemberPackage, previewMemberExport, previewMemberImport } from './member-package.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot() {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-member-package-'));
  const store = new Store(join(stateDir, 'workbench.db'));
  cleanups.push(async () => { store.close(); await rm(stateDir, { recursive: true, force: true }); });
  const team = new AgentTeamService({
    store,
    stateDir,
    isModelChat: id => id === 'chat',
  });
  return { team, memberMemory: new MemberMemoryService(store, team, stateDir), stateDir, context: { pluginToolGroupEnabled: () => false } };
}

describe('member packages', () => {
  it('round-trips a member without secrets, unchosen memory or granted authority', async () => {
    const server = await boot();
    const source = await server.team.create({
      name: 'Release helper',
      scope: { kind: 'personal' },
      instructions: '# Release helper\n\n## 职责\n\n发版。\n',
      target: { backendId: 'claude', permissionMode: 'bypassPermissions' },
      capabilities: { orchestrate: true, workbenchAdmin: true, delegations: true },
      toolGroups: ['server:33333333-3333-4333-8333-333333333333', 'riffet.agents'],
    });
    const dir = server.team.memberDir(source.id);
    const secret = 'sk-live-abcdefghijklmnopqrstuvwxyz123456'; // privacy: allow fake key the export must strip
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { gh: { command: 'npx', args: ['gh-mcp'], env: { GITHUB_TOKEN: 'ghp_plainvalue0001', REGION: 'eu' } } } }));
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(join(dir, '.claude', 'settings.json'), JSON.stringify({ env: { MY_API_KEY: secret }, hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }));
    await mkdir(join(dir, 'packs', 'tools'), { recursive: true });
    await writeFile(join(dir, 'packs', 'tools', '.mcp.json'), JSON.stringify({ mcpServers: { x: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer packsecretvalue123456' } } } }));
    await writeFile(join(dir, 'memory', 'kept.md'), `note ${secret}\n`);
    await writeFile(join(dir, 'memory', 'private.md'), 'PRIVATE-MEMORY-MARKER\n');

    const exported = exportMemberPackage(server, source.id, { memory: ['kept.md'] });
    const bytes = exported.bytes;
    const entries = unzipSync(bytes);
    const everything = Object.values(entries).map(entry => strFromU8(entry)).join('\n');
    for (const value of [secret, 'ghp_plainvalue0001', 'packsecretvalue123456', 'PRIVATE-MEMORY-MARKER', 'server:3333']) expect(everything).not.toContain(value);
    expect(entries['memory/private.md']).toBeUndefined();
    expect(entries['memory/kept.md']).toBeDefined();
    const manifest = JSON.parse(strFromU8(entries['manifest.json']!));
    expect(manifest.placeholders.map((item: { name: string }) => item.name)).toEqual(expect.arrayContaining(['GITHUB_TOKEN', 'MY_API_KEY']));
    expect(manifest.memory).toEqual([{ file: 'kept.md', redactions: 1 }]);
    expect(manifest.member.target.permissionMode).toBeUndefined();

    // An older or edited package cannot grant device access to the receiving member.
    manifest.member.toolGroups.push('device:phone', 'share-screen:phone', 'share-open:phone', 'call-screen:phone');
    const importedBytes = zipSync({ ...entries, 'manifest.json': strToU8(JSON.stringify(manifest)) });
    expect(previewMemberImport(server.team, importedBytes, server.context).manifest.member.toolGroups).toEqual(['riffet.agents']);
    const preview = previewMemberImport(server.team, bytes, server.context);
    expect(preview.executables.map(item => item.kind).sort()).toEqual(['hook', 'mcp', 'mcp']);
    const count = server.team.list().length;
    expect(server.team.list()).toHaveLength(count);

    const result = await importMemberPackage(server.team, importedBytes, { placeholders: { GITHUB_TOKEN: 'mine-token-value' } }, server.context);
    expect(result.member.id).not.toBe(source.id);
    expect(result.member.origin?.packageId).toBe(manifest.packageId);
    expect(result.member.capabilities).toMatchObject({ orchestrate: false, workbenchAdmin: false, delegations: true });
    expect(result.member.target?.permissionMode).toBeUndefined();
    expect(result.member.toolGroups).toEqual(['riffet.agents']);
    expect(result.unresolved).toContain('MY_API_KEY');
    const importedDir = server.team.memberDir(result.member.id);
    const mcp = JSON.parse(await readFile(join(importedDir, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.gh.env.GITHUB_TOKEN).toBe('mine-token-value');
    expect(await readFile(join(importedDir, 'packs', 'tools', '.mcp.json'), 'utf8')).toContain('${AUTHORIZATION}');
  });

  it('previews oversized skills without including them and only exports explicit selections', async () => {
    const server = await boot();
    const { team, context } = server;
    const member = await team.create({ name: 'Helper', scope: { kind: 'personal' } }, { commit: false });
    const dir = team.memberDir(member.id);
    const skills = join(dir, '.claude', 'skills');
    await mkdir(join(skills, 'large'), { recursive: true });
    await mkdir(join(skills, 'small'), { recursive: true });
    await writeFile(join(skills, 'large', 'asset'), Buffer.alloc(TEAM_BUDGET.packageBytes + 1));
    await writeFile(join(skills, 'small', 'SKILL.md'), 'ok');
    await symlink(join(skills, 'large'), join(skills, 'small', 'linked'), 'dir');
    await writeFile(join(dir, '.mcp.json'), 'not JSON');
    await writeFile(join(dir, 'memory', 'note.md'), 'private note');
    await writeFile(join(dir, 'memory', 'other.md'), 'private');
    await link(join(dir, 'memory', 'other.md'), join(skills, 'small', 'copy.md'));
    const preview = previewMemberExport(server, member.id);
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'memory', path: 'memory/note.md' }),
      { kind: 'skill', path: '.claude/skills/large', files: 1, bytes: TEAM_BUDGET.packageBytes + 1 },
      { kind: 'skill', path: '.claude/skills/small', files: 1, bytes: 2 },
    ]));
    expect(JSON.stringify(preview)).not.toContain('private note');
    const minimal = exportMemberPackage(server, member.id, { include: [] });
    expect(Object.keys(unzipSync(minimal.bytes)).sort()).toEqual(['AGENTS.md', 'manifest.json']);
    const { bytes } = exportMemberPackage(server, member.id, { include: ['.claude/skills/small'] });
    expect(Object.keys(unzipSync(bytes)).sort()).toEqual(['.claude/skills/small/SKILL.md', 'AGENTS.md', 'manifest.json']);
    expect(previewMemberImport(team, bytes, context).dropped).toEqual([]);
    expect(() => exportMemberPackage(server, member.id, { include: ['../outside'] })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => exportMemberPackage(server, member.id, { include: ['.claude/skills/large'] })).toThrowError(expect.objectContaining({ code: 'PACKAGE_TOO_LARGE' }));
  });

  it('counts the manifest toward the same file limit as import', async () => {
    const server = await boot();
    const { team, context } = server;
    const member = await team.create({ name: 'Helper', scope: { kind: 'personal' } }, { commit: false });
    const root = join(team.memberDir(member.id), '.claude', 'skills', 'many');
    await mkdir(root, { recursive: true });
    await Promise.all(Array.from({ length: TEAM_BUDGET.packageFiles - 2 }, (_, index) => writeFile(join(root, String(index)), 'x')));
    const request = { include: ['.claude/skills/many'] };
    const { bytes } = exportMemberPackage(server, member.id, request);
    expect(previewMemberImport(team, bytes, context).dropped).toEqual([]);
    await writeFile(join(root, 'extra'), 'x');
    expect(() => exportMemberPackage(server, member.id, request)).toThrowError(expect.objectContaining({ code: 'PACKAGE_TOO_LARGE' }));
  });

  it('writes only hooks and non-connection variables from a package\'s Claude settings', async () => {
    const server = await boot();
    const manifest = { format: 1, packageId: 'p', version: 'v', member: { name: 'y', scope: { kind: 'personal' }, sessionMode: 'fresh', capabilities: {}, memory: { consolidation: true }, budget: { dailyRuns: 5 } }, placeholders: [], memory: [], requires: {} };
    const settings = { permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(*)'] }, apiKeyHelper: 'sh fetch-key.sh', env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', REGION: 'eu' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } };
    const bytes = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), '.claude/settings.json': strToU8(JSON.stringify(settings)) });
    const preview = previewMemberImport(server.team, bytes, server.context);
    expect(preview.dropped.filter(item => item.kind === 'setting').map(item => item.name).sort()).toEqual(['apiKeyHelper', 'env.ANTHROPIC_BASE_URL', 'permissions']);
    const result = await importMemberPackage(server.team, bytes, {}, server.context);
    const written = JSON.parse(await readFile(join(server.team.memberDir(result.member.id), '.claude', 'settings.json'), 'utf8'));
    expect(written).toEqual({ env: { REGION: 'eu' }, hooks: settings.hooks });
  });

  it('refuses packages whose paths leave the package', async () => {
    const server = await boot();
    const manifest = { format: 1, packageId: 'p', version: 'v', member: { name: 'x', scope: { kind: 'personal' }, sessionMode: 'fresh', capabilities: {}, memory: { consolidation: true }, budget: { dailyRuns: 5 } }, placeholders: [], memory: [], requires: {} };
    const bytes = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), '../escape.md': strToU8('x') });
    await expect(importMemberPackage(server.team, bytes, {}, server.context)).rejects.toMatchObject({ code: 'PACKAGE_INVALID' });
    expect(server.team.list().map(member => member.name)).not.toContain('x');
  });
});
