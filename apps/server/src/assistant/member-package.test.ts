import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../store.js';
import { assistantProject } from '../work-items/index.js';
import { AgentTeamService } from './team.js';
import { exportMemberPackage, importMemberPackage, previewMemberImport } from './member-package.js';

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
    defaultProject: () => assistantProject(store, stateDir),
    defaultInstructions: () => ({ text: '', custom: false }),
    isModelChat: id => id === 'chat',
  });
  return { team, stateDir, context: { pluginToolGroupEnabled: () => false } };
}

describe('member packages', () => {
  it('round-trips a member without secrets, unchosen memory or granted authority', async () => {
    const server = await boot();
    const source = await server.team.create({
      name: 'Release helper',
      scope: { kind: 'personal' },
      sessionMode: 'fresh',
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

    const exported = exportMemberPackage(server.team, source.id, { memory: ['kept.md'] });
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

    const preview = previewMemberImport(server.team, bytes, server.context);
    expect(preview.executables.map(item => item.kind).sort()).toEqual(['hook', 'mcp', 'mcp']);
    const count = server.team.list().length;
    expect(server.team.list()).toHaveLength(count);

    const result = await importMemberPackage(server.team, bytes, { placeholders: { GITHUB_TOKEN: 'mine-token-value' } }, server.context);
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
