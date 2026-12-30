import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEAM_BUDGET, type AgentMember } from '@contracts';
import { createApp } from '../app.js';
import { ChannelBindings } from '../channels/bindings.js';
import { resolveNativeSessionInput } from '../native/session-input.js';
import { OwnerService } from '../owner/index.js';
import { classifyRoute } from '../access/capabilities.js';
import { classifyLinkRoute, linkPolicy } from '../links/policy.js';
import { digest, memoryFolder } from './memory-files.js';
import { MemberMemoryService } from './member-memory.js';
import { AgentTeamService } from './team.js';
import { AssistantStanding } from './standing.js';
import { claudeWarmKey } from '../backends/claude/warm.js';
import { WorkspaceService } from '../workspace/index.js';
import { Store } from '../store.js';
import { seedRun } from '../store/testing.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  // Run LIFO so app.close() completes before temporary directories are removed.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function boot(stateDir: string) {
  const booted = await createApp({ stateDir, auth: false, cliPath: '/nonexistent/cursor-agent' });
  vi.spyOn(booted.dispatch, 'kick').mockImplementation(() => undefined);
  vi.spyOn(booted.nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
  vi.spyOn(booted.nativeBackends.catalog, 'listBackends').mockResolvedValue([
    { backendId: 'claude', label: 'Claude Code', available: true, models: [], profiles: [], capabilities: {} },
    { backendId: 'codex', label: 'Codex', available: false, models: [], profiles: [], capabilities: {} },
  ] as never);
  cleanups.push(async () => {
    await booted.app.close();
  });
  const status = await booted.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
  const cookie = String(status.headers['set-cookie']).split(';')[0]!;
  const csrf = (status.json() as { csrfToken: string }).csrfToken;
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) => booted.app.inject({
    method,
    url,
    headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return { ...booted, call };
}

async function mcpToolsOf(server: Awaited<ReturnType<typeof boot>>, sessionId: string): Promise<string[]> {
  const mcpServer = server.riffetMcp.server(sessionId);
  expect(mcpServer).toBeTruthy();
  const { credential } = JSON.parse(await readFile(mcpServer!.args.at(-1)!, 'utf8')) as { credential: string };
  const response = await server.app.inject({
    method: 'POST',
    url: '/api/riffet-mcp',
    headers: { host: '127.0.0.1:4317', authorization: `Bearer ${credential}` },
    payload: { method: 'tools/list' },
  });
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json() as { result?: { tools?: Array<{ name: string }> } };
  return (body.result?.tools ?? []).map(tool => tool.name);
}

describe('team members (docs/TEAM.md)', () => {
  it('applies a validated report once and protects owner decisions across scopes, rollback and restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-member-memory-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const { store, call, assistantRuns, assistant, team } = server;
    const project = store.createProject(stateDir, 'A');
    const other = store.createProject(join(stateDir, 'other'), 'B');
    const created = await call('POST', '/api/team/members', {
      name: 'Planner',
      scope: { kind: 'project', projectIds: [project.id, other.id] },
      target: { backendId: 'claude' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const member = created.json() as AgentMember;
    const url = '/api/team/members/' + member.id + '/memory';
    const session = store.createSession({ projectId: project.id, agentMemberId: member.id, kind: 'native', backendId: 'claude' });
    const second = store.createSession({ projectId: other.id, agentMemberId: member.id, kind: 'native', backendId: 'claude' });
    const at = new Date().toISOString();
    store.journal.append(session.id, [
      {
        kind: 'user_message_chunk',
        nativeId: 'user-1',
        at,
        payload: { type: 'user_message_chunk', data: { content: { type: 'text', text: 'Always test before release.' } } },
      },
    ]);
    expect(await mcpToolsOf(server, session.id)).toContain('member_memory');
    const queued = await call('POST', url + '/consolidate');
    expect(queued.statusCode, queued.body).toBe(200);
    const status = queued.json();
    expect(status.latest, queued.body).toBeDefined();
    const get = () => assistantRuns.get(status.latest.id)!;
    await vi.waitFor(() => expect(store.findSession(get()?.sessionId ?? ''), get()?.error).toBeDefined(), { timeout: 5000 });
    const run = get();
    const sessionId = run.sessionId!;
    expect(await mcpToolsOf(server, sessionId)).toEqual(expect.arrayContaining(['member_memory', 'run_report']));
    const report = (changes: unknown[]) =>
      assistant!.call('run_report', { outcome: 'silent', memory: { result: 'updated', changes } }, { sessionId });
    const topic = {
      name: 'deploy.md',
      text: 'Test first',
      sourceIds: [run.memoryBatch!.sources[0]!.sourceId],
      inferred: false,
      quote: 'Always test',
    };
    await expect(report([{ ...topic, quote: 'Deploy immediately' }])).rejects.toThrow();
    await expect(report([topic, { ...topic, name: '../secret.md' }])).rejects.toThrow();
    expect((await call('GET', url + '?managed=1')).json().entries).toHaveLength(0);
    await report([topic, { ...topic, name: 'checks.md', inferred: true }]);
    await report([topic]);
    const current = (await call('GET', url + '?managed=1')).json();
    expect(current.entries).toHaveLength(2);
    expect(current.history).toHaveLength(2);
    expect(current.status.pending).toBe(0);
    expect(assistantRuns.recentSummaries(5, member.id)[0]?.memory).toMatchObject({ result: 'updated', sessions: 1, messages: 1 });
    expect(current.entries[0].sources[0]).toMatchObject({ sessionId: session.id, projectId: project.id, available: true, messageId: 'user-1' });
    expect((await call('GET', url)).json().entries).toHaveLength(0);
    const read = { action: 'read', name: topic.name, projectId: project.id };
    await expect(assistant!.call('member_memory', read, { sessionId: second.id })).rejects.toThrow();
    await expect(assistant!.call('member_memory', read, { sessionId: session.id })).resolves.toMatchObject({ text: topic.text });
    const service = new MemberMemoryService(store, team, stateDir);
    const correction = { name: topic.name, projectId: project.id, text: 'Revised', revision: current.revision };
    expect(() =>
      store.transaction(() => {
        service.edit(member.id, correction);
        throw new Error('deliberate rollback');
      })
    ).toThrow('deliberate rollback');
    const recovered = service.snapshot(member.id);
    expect(recovered.entries.every((e) => e.text === topic.text)).toBe(true);
    expect(recovered.history).toHaveLength(2);
    const confirmed = (
      await call('POST', url + '/edit', { ...correction, revision: recovered.revision, name: 'checks.md', text: topic.text, confirm: true })
    ).json();
    expect(confirmed.entries.find((e: { name: string }) => e.name === 'checks.md').inferred).toBe(false);
    const edited = (await call('POST', url + '/edit', { ...correction, revision: confirmed.revision })).json();
    expect((await call('POST', url + '/edit', correction)).statusCode).toBe(409);
    expect((await call('POST', url + '/runs/' + run.id + '/undo', { revision: edited.revision })).statusCode).toBe(409);
    const undone = (await call('POST', url + '/changes/' + edited.history[0].id + '/undo', { revision: edited.revision })).json();
    expect(undone.entries.every((e: { text: string }) => e.text === topic.text)).toBe(true);
    const dir = memoryFolder(team.memberDir(member.id), project.id);
    const oldIndex = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    const forgotten = (await call('POST', url + '/edit', { ...correction, text: null, revision: undone.revision })).json();
    expect(forgotten.entries).toHaveLength(1);
    expect((await call('GET', url + '/changes/' + edited.history[0].id)).statusCode).toBe(404);
    const restarted = new MemberMemoryService(store, team, stateDir);
    expect(() =>
      restarted.applyReport(
        { ...run, memoryBatch: { ...run.memoryBatch!, revision: forgotten.revision } },
        { result: 'updated', changes: [{ ...topic, name: 'renamed.md' }] },
        () => true
      )
    ).toThrow();
    expect(restarted.snapshot(member.id).entries).toHaveLength(1);
    // Restoring Markdown alone must not reinstate a withdrawn topic in the active index or search.
    await writeFile(join(dir, 'MEMORY.md'), oldIndex);
    await writeFile(join(dir, topic.name), topic.text);
    const standing = new AssistantStanding({ store, team: () => team });
    expect(standing.launch(project, session)!.instructionFiles).not.toContain(join(dir, 'MEMORY.md'));
    await expect(assistant!.call('member_memory', read, { sessionId: session.id })).rejects.toThrow();
    expect(restarted.tool(session.id, { action: 'search', query: 'deploy.md' }).total).toBe(0);
    expect((await call('POST', url + '/consolidate')).json().pending).toBe(0);
  }, 15000);

  it('keeps foreground writes private and recovers only interrupted file changes on restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-memory-restart-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const { store, team, call, assistant } = await boot(stateDir);
    const member = (
      await call('POST', '/api/team/members', { name: 'Writer', scope: { kind: 'personal' }, memory: { consolidation: false } })
    ).json() as AgentMember;
    const dir = memoryFolder(team.memberDir(member.id));
    const session = store.createSession({ projectId: member.projectId, agentMemberId: member.id, kind: 'native', backendId: 'claude' });
    const run = store.acceptNativeRun(
      session.id,
      'write-1',
      { text: 'Remember to use plain text.', attachmentIds: [], context: [] },
      { mode: 'default' }
    );
    seedRun(store, run.id, {
      state: 'running',
      native: { ...run.native!, delivery: 'observed', stage: 'executing', nativeMessageId: 'user-1', nativeTurnId: 't1' },
    });
    const tool = (args: Record<string, unknown>) => assistant!.call('member_memory', args, { sessionId: session.id });
    const { revision } = (await tool({ action: 'list' })) as { revision: string };
    const save = { action: 'save', name: 'a.md', text: 'Plain text', quote: 'plain text', revision };
    await expect(tool({ ...save, quote: 'not present' })).rejects.toThrow();
    await expect(tool(save)).resolves.toMatchObject({ saved: 'a.md' });
    await expect(tool(save)).rejects.toThrow();
    const other = (await call('POST', '/api/team/members', { name: 'Reviewer', scope: { kind: 'personal' } })).json() as AgentMember;
    const second = store.createSession({ projectId: other.projectId, agentMemberId: other.id, kind: 'native' });
    await expect(assistant!.call('member_memory', { action: 'read', name: save.name }, { sessionId: second.id })).rejects.toThrow();
    // Recreate a crash after rename but before SQLite commit. An independent edit wins over rollback.
    const path = join(stateDir, 'memory-intent-' + digest(member.id) + '.json');
    const files = [
      { name: 'a.md', before: save.text, after: 'interrupted' },
      { name: 'data.md', before: 'initial', after: 'interrupted' },
    ];
    await writeFile(path, JSON.stringify({ id: 'uncommitted', files }), { mode: 0o600 });
    await writeFile(join(dir, 'a.md'), 'interrupted');
    await writeFile(join(dir, 'data.md'), 'user change');
    const restored = new MemberMemoryService(store, team, stateDir);
    expect(restored.tool(session.id, { action: 'read', name: 'a.md' })).toMatchObject({ text: save.text, inferred: false });
    expect(existsSync(path)).toBe(false);
    expect(await readFile(join(dir, 'data.md'), 'utf8')).toBe('user change');
    const index = join(dir, 'MEMORY.md');
    await writeFile(index, (await readFile(index, 'utf8')) + '- [Other](data.md)\n');
    expect((await call('DELETE', '/api/team/members/' + member.id + '/memory/a.md')).statusCode).toBe(204);
    expect(await readFile(index, 'utf8')).toContain('(data.md)');
    expect(await readFile(index, 'utf8')).not.toContain('(a.md)');
    // A restored file and a stale selection must both respect the owner's deletion.
    await writeFile(join(dir, save.name), save.text);
    const url = '/api/team/members/' + member.id + '/export';
    const inventory = await call('POST', url + '/preview');
    expect(inventory.statusCode).toBe(200);
    const names = inventory.json().items.map((item: { path: string }) => item.path);
    expect(names).toContain('memory/data.md');
    expect(names).not.toContain('memory/a.md');
    expect((await call('POST', url, { include: [], memory: [save.name] })).statusCode).toBe(400);
  });

  it('keeps the latest project decision across repeated tasks, a stale checkout and a database restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-memory-history-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const connect = () => {
      const store = new Store(join(stateDir, 'workbench.db'));
      const team = new AgentTeamService({ store, stateDir, isModelChat: () => false });
      return { store, team, memory: new MemberMemoryService(store, team, stateDir) };
    };
    let { store, team, memory } = connect();
    cleanups.push(async () => store.close());
    const a = store.createProject(join(stateDir, 'one'), 'A');
    const b = store.createProject(join(stateDir, 'two'), 'B');
    const { id } = await team.create({ name: 'QA', scope: { kind: 'project', projectIds: [a.id, b.id] } }, { commit: false });
    const name = 'checks.md';
    const task = (projectId: string, day: number, text: string) => {
      const session = store.createSession({ projectId, agentMemberId: id, kind: 'native', backendId: 'claude' });
      const run = store.acceptNativeRun(session.id, 'run-' + day, { text, attachmentIds: [], context: [] }, { mode: 'default' });
      seedRun(store, run.id, {
        state: 'running', createdAt: new Date(Date.UTC(2025, 0, day)).toISOString(),
        native: { ...run.native!, delivery: 'observed', stage: 'executing', nativeMessageId: 'user-' + day, nativeTurnId: 't' },
      });
      return {
        session,
        save: (body: string, quote?: string, topic = name) =>
          memory.tool(session.id, { action: 'save', name: topic, text: body, quote, revision: memory.revision(id) }),
        read: () => memory.tool(session.id, { action: 'read', projectId, name }),
      };
    };
    const earlier = task(a.id, 1, 'Use npm');
    const later = task(a.id, 2, 'Use pnpm');
    const another = task(b.id, 3, 'Use yarn');
    earlier.save('Use pnpm');
    later.save('Use pnpm', 'Use pnpm');
    another.save('Use yarn', 'Use yarn');
    expect(later.read()).toMatchObject({ inferred: false, sources: [{ sessionId: later.session.id }] });
    // Both callers fetched the latest revision, but only one has newer evidence.
    expect(() => earlier.save('Use npm', 'Use npm')).toThrow(expect.objectContaining({ code: 'CONFIG_CONFLICT' }));
    expect(() => task(a.id, 4, 'Another task').save('Use npm')).toThrow();
    expect(later.read()).toMatchObject({ text: 'Use pnpm' });

    const index = join(memoryFolder(team.memberDir(id), a.id), 'MEMORY.md');
    const staleIndex = await readFile(index, 'utf8');
    memory.edit(id, { name, projectId: a.id, text: 'Use bun', revision: memory.revision(id) });
    await writeFile(index, staleIndex + '- [Notes](notes.md)\n');
    task(a.id, 5, 'Check tests').save('Check tests', 'Check tests', 'tests.md');

    store.close();
    ({ store, team, memory } = connect());
    const next = task(a.id, 6, 'Repeat the checks');
    expect(next.read()).toMatchObject({ text: 'Use bun', inferred: false });
    expect(memory.tool(next.session.id, { action: 'search', query: 'yarn' })).toMatchObject({ total: 0 });
    const launch = new AssistantStanding({ store, team: () => team }).launch(a, next.session)!;
    expect(launch.instructionFiles).toContain(index);
    const restored = await readFile(index, 'utf8');
    expect(restored).toContain('[Use bun](checks.md)');
    expect(restored).not.toMatch(/Use (?:p?npm|yarn)/);
    expect(restored).toContain('[Notes](notes.md)');
    memory.edit(id, { name, projectId: a.id, text: null, revision: memory.revision(id) });
    store.close();
    ({ store, team, memory } = connect());
    expect(() => next.read()).toThrow();
    expect(() => later.save('Use pnpm', 'Use pnpm', 'renamed.md')).toThrow();
    expect(another.read()).toMatchObject({ text: 'Use yarn' });
  });

  it('launches a member in a shared chat without the owner profile and memory, and never shares its warm process', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-public-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const created = await server.call('POST', '/api/team/members', { name: '群聊成员', scope: { kind: 'personal' }, instructions: '# 群聊成员\n\n只回答问题。\n', capabilities: { workbenchAdmin: true } });
    expect(created.statusCode, created.body).toBe(201);
    const member = created.json() as AgentMember;
    const project = server.store.getProject(member.projectId);
    const standing = new AssistantStanding({ store: server.store, team: () => server.team });
    const origin = { kind: 'channel' as const, channel: { kind: 'feishu', account: 'a', chatId: 'c', audience: 'public' as const } };

    const privateLaunch = standing.launch(project, { agentMemberId: member.id })!;
    const publicLaunch = standing.launch(project, { agentMemberId: member.id, origin })!;
    expect(privateLaunch.instructionFiles.some(file => file.endsWith('USER.md'))).toBe(true);
    expect(publicLaunch.instructionFiles).toEqual([join(server.team.memberDir(member.id), 'AGENTS.md')]);
    expect(publicLaunch.memoryDir.startsWith(join(stateDir, 'team-public', member.id, 'chats'))).toBe(true);
    expect(standing.launch(project, { agentMemberId: member.id, origin: { kind: 'channel', channel: { ...origin.channel, chatId: 'other' } } })!.memoryDir).not.toBe(publicLaunch.memoryDir);
    expect(publicLaunch.memoryDir).not.toBe(privateLaunch.memoryDir);
    expect(publicLaunch.hiddenPaths).toEqual(expect.arrayContaining([privateLaunch.memoryDir, join(stateDir, 'team', 'USER.md')]));
    expect(privateLaunch.hiddenPaths).not.toContain(privateLaunch.memoryDir);
    const prompt = await readFile(publicLaunch.systemPromptFile, 'utf8');
    for (const secret of [server.team.memberDir(member.id), 'USER.md', 'memory/', 'files/', 'capability_find']) expect(prompt).not.toContain(secret);
    expect(await readFile(privateLaunch.systemPromptFile, 'utf8')).toContain('capability_find');

    const profile = { id: 'p', name: 'p', config: {} } as never;
    expect(claudeWarmKey(project, profile, { agentMemberId: member.id, publicAudience: 'a:c' })).not.toBe(claudeWarmKey(project, profile, { agentMemberId: member.id }));
  });

  it('mounts im-mention only in a group and keeps public direct messages and calls separate', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-group-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const created = await server.call('POST', '/api/team/members', {
      name: 'Writer', scope: { kind: 'personal' }, capabilities: { orchestrate: false, delegations: false },
    });
    const member = created.json() as AgentMember;
    const project = server.store.getProject(member.projectId);
    const standing = server.nativeBackends.host.standing!;
    const bindings = new ChannelBindings(server.store);
    for (const chatType of ['group', 'p2p'] as const) bindings.bind({ account: 'bot', chatId: chatType, chatType }, false, chatType);
    const channel = (id: string) => ({
      id, agentMemberId: member.id, origin: { kind: 'channel' as const, channel: { kind: 'feishu', account: 'bot', chatId: id, audience: 'public' as const } },
    });
    const group = standing.launch(project, channel('group'))!;
    const others = [
      standing.launch(project, channel('p2p'))!,
      standing.launch(project, channel('unbound'))!,
      standing.launch(project, { agentMemberId: member.id })!,
      standing.launch(project, { agentMemberId: member.id, origin: { kind: 'call' } })!,
    ];
    for (const other of others) {
      expect(other.pluginDirs[0]).not.toBe(group.pluginDirs[0]);
      expect(await readdir(join(other.pluginDirs[0]!, 'skills'))).not.toContain('im-mention');
    }
    expect(standing.launch(project, channel('group'))!.pluginDirs).toEqual(group.pluginDirs);
    const dir = join(group.pluginDirs[0]!, 'skills');
    const skills = await readdir(dir);
    expect(skills).toContain('reminders');
    expect(skills).not.toContain('delegations');
    expect(skills).not.toContain('tasks');
    expect(await readFile(join(dir, 'im-mention', 'SKILL.md'), 'utf8')).toContain('](mention:');
    expect(group.instructionFiles).toEqual([join(server.team.memberDir(member.id), 'AGENTS.md')]);
  });

  it('reveals a member output in Finder only for direct local requests and only for listed files', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-reveal-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const created = await server.call('POST', '/api/team/members', { name: '输出助手', scope: { kind: 'personal' } });
    expect(created.statusCode, created.body).toBe(201);
    const member = created.json() as AgentMember;
    const filesDir = join(server.team.memberDir(member.id), 'files');
    await mkdir(filesDir, { recursive: true });
    await writeFile(join(filesDir, 'banner.png'), 'png');
    const reveal = vi.spyOn(WorkspaceService.prototype, 'revealFile').mockResolvedValue({ opened: true });
    const url = `/api/team/members/${member.id}/files/reveal`;
    const remote = await server.app.inject({ method: 'POST', url, remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1:4317' }, payload: { path: 'banner.png' } });
    expect(remote.statusCode).toBe(403);
    expect(remote.json().error.code).toBe('LOCAL_ACCESS_ONLY');
    for (const path of ['../AGENTS.md', 'missing.png', '']) {
      expect((await server.call('POST', url, { path })).statusCode).toBe(404);
    }
    expect(reveal).not.toHaveBeenCalled();
    const local = await server.call('POST', url, { path: 'banner.png' });
    expect(local.statusCode, local.body).toBe(200);
    expect(reveal).toHaveBeenCalledExactlyOnceWith(join(filesDir, 'banner.png'));
    expect(classifyLinkRoute('POST', '/api/team/members/:id/files/reveal')).toBe('deny');
  });

  it('starts empty on fresh installs, removes /api/assistant/*, and serves /api/team packs, delegations, and run usage', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-fresh-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);

    expect((await server.call('GET', '/api/team/members')).json()).toEqual({ members: [] });
    expect(existsSync(join(stateDir, 'assistant'))).toBe(false);
    expect(server.store.listProjects().some(p => p.system === 'assistant')).toBe(false);
    expect((await server.call('GET', '/api/team/runs/usage')).json()).toMatchObject({ limit: 0, started: 0, waiting: 0 });
    for (const legacyPath of ['/api/assistant/instructions', '/api/assistant/memory', '/api/assistant/packs', '/api/assistant/delegations', '/api/assistant/runs/usage']) {
      expect((await server.call('GET', legacyPath)).statusCode).toBe(404);
    }

    // Shared team packs live under <stateDir>/team/packs and load into member homes.
    const packsBefore = (await server.call('GET', '/api/team/packs')).json() as { packs: Array<{ id: string; installed: boolean }> };
    expect(packsBefore.packs.find(p => p.id === 'travel')?.installed).toBe(false);
    const packsAdded = (await server.call('PUT', '/api/team/packs/travel')).json() as { packs: Array<{ id: string; installed: boolean }> };
    expect(packsAdded.packs.find(p => p.id === 'travel')?.installed).toBe(true);
    const member = (await server.call('POST', '/api/team/members', { name: '旅行规划', scope: { kind: 'personal' }, budget: { dailyRuns: 15 } })).json() as AgentMember;
    expect(server.team.memberHome(member).packDirs().some(dir => dir.endsWith(join('team', 'packs', 'travel')))).toBe(true);
    expect((await server.call('GET', '/api/team/runs/usage')).json()).toMatchObject({ limit: 15 });
    expect((await server.call('GET', `/api/team/members/${member.id}/runs/usage`)).json()).toMatchObject({ limit: 15 });
    const packsRemoved = (await server.call('DELETE', '/api/team/packs/travel')).json() as { packs: Array<{ id: string; installed: boolean }> };
    expect(packsRemoved.packs.find(p => p.id === 'travel')?.installed).toBe(false);

    // A project member cannot subscribe to a task outside its scope, even from a task it owns.
    const repo = server.store.createProject(stateDir, 'repo');
    const scoped = await server.team.create({ name: 'Repo', scope: { kind: 'project', projectIds: [repo.id] }, capabilities: { delegations: true } });
    const item = server.workItems.create({ title: 'Follow release', projectId: repo.id });
    const other = server.workItems.create({ title: 'Private task' });
    const denied = await server.call('POST', `/api/work-items/${item.id}/watch-delegation`, {
      memberId: scoped.id, trigger: { kind: 'task-status', task: other.number, status: 'done' },
    });
    expect(denied.statusCode).toBe(409);

    // /api/team/delegations lists and ends delegations (clearing linked work-item watch).
    const watched = (await server.call('POST', `/api/work-items/${item.id}/watch-delegation`, {
      memberId: member.id,
      trigger: { kind: 'schedule', cron: '0 9 * * 1' },
    })).json() as { delegation: { id: string } };
    expect(((await server.call('GET', '/api/team/delegations')).json() as { delegations: Array<{ id: string }> }).delegations.map(d => d.id)).toContain(watched.delegation.id);
    const ended = await server.call('POST', `/api/team/delegations/${watched.delegation.id}/end`);
    expect(ended.statusCode).toBe(200);
    expect(ended.json()).toMatchObject({ id: watched.delegation.id, state: 'ended', endedReason: 'owner' });
    expect(server.workItems.get(item.id).watch?.delegationId).toBeUndefined();
  });

  it('migrates a legacy personal assistant once, allows editing/deleting it, and never resurrects it after restart', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-migrate-'));
    const repoDir = await mkdtemp(join(tmpdir(), 'riffet-team-migrate-repo-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    cleanups.push(() => rm(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    // Seed legacy assistant USER.md before first boot.
    const legacyDir = join(stateDir, 'assistant');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, 'USER.md'), '# 关于你\n\n偏好简洁中文回复。\n', 'utf8');

    const server = await boot(stateDir);
    const bootstrapRes = await server.call('GET', '/api/bootstrap');
    expect(bootstrapRes.statusCode, bootstrapRes.body).toBe(200);
    const bootstrap = bootstrapRes.json() as { teamMembers?: AgentMember[] };
    expect(bootstrap.teamMembers?.length).toBe(1);

    const def = bootstrap.teamMembers![0]!;
    expect(def.id).toBe('default');
    expect(def.scope.kind).toBe('global');
    expect(server.store.getProject(def.projectId)).toMatchObject({ system: 'assistant', agentMemberId: 'default' });

    // Legacy USER.md was migrated to shared global profile.
    const profileRes = await server.call('GET', '/api/team/user-profile');
    expect(profileRes.statusCode).toBe(200);
    expect((profileRes.json() as { text: string }).text).toContain('偏好简洁中文回复');

    // Editing migrated default instructions, scope, and archived all succeed uniformly.
    const saveInst = await server.call('PUT', '/api/team/members/default/instructions', {
      text: '# Custom Legacy Assistant\n\nAlways reply concisely.\n',
    });
    expect(saveInst.statusCode).toBe(200);
    expect(((await server.call('GET', '/api/team/members/default/instructions')).json() as { text: string }).text).toContain('Always reply concisely.');

    server.store.createSession({ projectId: def.projectId, agentMemberId: def.id, kind: 'native', backendId: 'claude' });
    const item = server.workItems.create({ title: 'Release' });
    const watch = { memberId: def.id, trigger: { kind: 'schedule', cron: '0 9 * * 1' } };
    const url = `/api/work-items/${item.id}/watch-delegation`;
    expect((await server.call('POST', url, { ...watch, note: 'x'.repeat(501) })).statusCode).toBe(400);
    expect((await server.call('GET', '/api/team/delegations')).json()).toEqual({ delegations: [] });
    expect((await server.call('POST', url, watch)).statusCode).toBe(200);
    const repo = server.store.createProject(repoDir, 'repo');
    const updated = await server.call('PATCH', '/api/team/members/default', {
      scope: { kind: 'project', projectIds: [repo.id] },
      archived: true,
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ id: 'default', scope: { kind: 'project', projectIds: [repo.id] }, archivedAt: expect.any(String) });

    // Deleting migrated default returns 204, clears workItems.supervisor, and never resurrects on restart.
    server.settings.setSettings({ workItems: { supervisor: 'default' } });
    expect((await server.call('DELETE', '/api/team/members/default')).statusCode).toBe(204);
    expect(server.settings.getSettings().workItems?.supervisor).toBeUndefined();
    expect(server.workItems.get(item.id).watch).toEqual({ note: 'Release' });
    expect((await server.call('GET', '/api/team/members/default/instructions')).statusCode).toBe(404);
    await server.app.close();

    const rebooted = await boot(stateDir);
    expect((await rebooted.call('GET', '/api/team/members')).json()).toEqual({ members: [] });
  });

  it('moves the retired 个人助理 settings into the default member once and keeps only the time zone', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-legacy-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
    await writeFile(join(stateDir, 'settings.json'), JSON.stringify({ assistant: { backendId: 'claude', model: 'opus', timeZone: 'Asia/Shanghai', supervision: true, consolidation: false, dailyRuns: 10, dispatch: 'all' }, sidebarPinned: ['assistant', 'team'] }));
    const server = await boot(stateDir);
    expect(server.team.get('default')).toMatchObject({ target: { backendId: 'claude', model: 'opus' }, memory: { consolidation: false }, budget: { dailyRuns: 10 }, dispatch: 'all' });
    expect(server.settings.getSettings()).toMatchObject({ assistant: { timeZone: 'Asia/Shanghai' }, workItems: { supervisor: 'default' }, sidebarPinned: ['team'] });
    expect(JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8')).assistant).toEqual({ timeZone: 'Asia/Shanghai' });
    // A client still sending a retired field is refused rather than silently ignored.
    expect((await server.call('PATCH', '/api/settings', { assistant: { supervision: true } })).statusCode).toBe(400);
    // A member saved with both retired switches off keeps 调度 off; either one on carries over.
    const saved = server.store.getSetting<AgentMember[]>('team:members', []);
    const retired = (on: boolean) => ({ ...saved[0]!, capabilities: { workspace: false, taskBoard: on, memberCalls: false, delegations: true, workbenchAdmin: true } as unknown as AgentMember['capabilities'] });
    server.store.setSetting('team:members', [retired(false)]);
    expect(server.team.get('default').capabilities.orchestrate).toBe(false);
    server.store.setSetting('team:members', [retired(true)]);
    expect(server.team.get('default').capabilities.orchestrate).toBe(true);
  });

  it('isolates personal and project-scoped members, enforces shared USER.md budget, and filters MCP tools by capability', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-scope-'));
    const repoDir = await mkdtemp(join(tmpdir(), 'riffet-team-repo-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    cleanups.push(() => rm(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const server = await boot(stateDir);
    const repoProject = server.store.createProject(repoDir, 'riffet-repo');

    // Create a personal member (investing) with emoji avatar and restricted capabilities.
    const personalRes = await server.call('POST', '/api/team/members', {
      name: '理财分析',
      avatar: { kind: 'emoji', value: '📈' },
      scope: { kind: 'personal' },
      instructions: '# 理财分析\n\n只看公开财报与资产配置。\n',
      initialMemory: '# 持仓基线\n\n偏好指数基金定投。\n',
      capabilities: {
        workspace: false,
        orchestrate: false,
        delegations: false,
        workbenchAdmin: false,
      },
    });
    expect(personalRes.statusCode, personalRes.body).toBe(201);
    const personal = personalRes.json() as AgentMember;
    expect(personal.scope.kind).toBe('personal');
    expect(personal.avatar).toEqual({ kind: 'emoji', value: '📈' });
    expect(personal.projectId).not.toBe(repoProject.id);

    // Updating to an uploaded PNG image serves it from /api/team/members/:id/avatar and clearing removes it.
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const uploadAvatar = await server.call('PATCH', `/api/team/members/${personal.id}`, {
      avatar: { kind: 'image', type: 'image/png', data: png1x1 },
    });
    expect(uploadAvatar.statusCode, uploadAvatar.body).toBe(200);
    const withImage = uploadAvatar.json() as AgentMember;
    expect(withImage.avatar?.kind).toBe('image');
    const avatarUrl = withImage.avatar?.kind === 'image' ? withImage.avatar.url : '';
    const avatarFetch = await server.call('GET', avatarUrl);
    expect(avatarFetch.statusCode).toBe(200);
    expect(avatarFetch.headers['content-type']).toBe('image/png');
    expect(avatarFetch.rawPayload.length).toBeGreaterThan(0);

    const clearAvatar = await server.call('PATCH', `/api/team/members/${personal.id}`, { avatar: null });
    expect(clearAvatar.statusCode).toBe(200);
    expect((clearAvatar.json() as AgentMember).avatar).toBeUndefined();
    const avatarGone = await server.call('GET', `/api/team/members/${personal.id}/avatar`);
    expect(avatarGone.statusCode).toBe(404);

    // Generated avatars render through the same AvatarStyles engine as Settings -> Profile.
    const generatedState = await mkdtemp(join(tmpdir(), 'riffet-team-avatar-'));
    cleanups.push(() => rm(generatedState, { recursive: true, force: true }));
    const draw = ({ size, ink, paper, name }: { seed: string; size: number; ink: string; paper: string; name?: string }) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}"><rect width="100" height="100" fill="${paper}"/><circle cx="50" cy="50" r="24" fill="${ink}"/>${name ? `<text x="10" y="60" font-size="24">${name}</text>` : ''}</svg>`;
    const ownerWithStyle = new OwnerService({
      stateDir: generatedState,
      avatarStyles: () => ({
        avatarStyles: () => [{
          owner: 'test.avatars',
          declaration: { id: 'test.avatars/badge', title: { en: 'Badge' }, needsName: true },
          provider: { generate: draw },
        }],
      }),
    });
    const styledTeam = new AgentTeamService({
      store: server.store,
      stateDir: generatedState,
      isModelChat: id => id === 'chat',
      renderAvatar: (request, name) => ownerWithStyle.renderGeneratedAvatar(request, name),
    });
    const generatedMember = await styledTeam.create({
      name: '发版助手',
      avatar: { kind: 'generated', request: { style: 'test.avatars/badge', seed: 'seed-1' } },
      scope: { kind: 'personal' },
    }, { commit: false });
    expect(generatedMember.avatar?.kind).toBe('image');
    const generatedFile = styledTeam.avatarFile(generatedMember.id);
    expect(generatedFile?.type).toBe('image/png');
    const generatedBytes = await readFile(generatedFile!.path);
    expect([...generatedBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    styledTeam.delete(generatedMember.id);

    // Create a project-scoped member (Riffet QA) with 调度 but no workbench admin.
    const qaRes = await server.call('POST', '/api/team/members', {
      name: 'Riffet 验收',
      scope: { kind: 'project', projectIds: [repoProject.id] },
      instructions: '# Riffet 验收\n\n验收通过前必须跑完回归检查。\n',
      capabilities: {
        workspace: true,
        orchestrate: true,
        delegations: false,
        workbenchAdmin: false,
      },
    });
    expect(qaRes.statusCode, qaRes.body).toBe(201);
    const qa = qaRes.json() as AgentMember;
    expect(qa.projectId).toBe(repoProject.id);

    // Shared USER.md enforces character limit and is readable from every member's memory view.
    const overLimit = 'a'.repeat(TEAM_BUDGET.globalUserProfileChars + 50);
    const saveProfileRes = await server.call('PUT', '/api/team/user-profile', { text: overLimit });
    expect(saveProfileRes.statusCode).toBe(400);

    const validProfileRes = await server.call('PUT', '/api/team/user-profile', {
      text: '# 关于你\n\n在北京工作，习惯先看结论。\n',
    });
    expect(validProfileRes.statusCode).toBe(200);

    const qaMemoryRes = await server.call('GET', `/api/team/members/${qa.id}/memory`);
    expect(qaMemoryRes.statusCode).toBe(200);
    expect((qaMemoryRes.json() as { profile: string }).profile).toContain('习惯先看结论');

    // Create sessions for both members and verify MCP tool filtering.
    const personalSession = server.store.createSession({
      projectId: personal.projectId,
      agentMemberId: personal.id,
      kind: 'native',
      backendId: 'claude',
      title: '理财分析',
    });
    const qaSession = server.store.createSession({
      projectId: repoProject.id,
      agentMemberId: qa.id,
      kind: 'native',
      backendId: 'claude',
      title: '验收构建 #12',
    });

    const personalTools = await mcpToolsOf(server, personalSession.id);
    expect(personalTools).not.toContain('task_create');
    expect(personalTools).not.toContain('delegation_create');
    // Member sessions are a superset of regular sessions: wake-ups and cross-session messaging stay available.
    expect(personalTools).toContain('schedule_wakeup');
    expect(personalTools).toContain('session_send');
    expect(personalTools).toContain('session_list');
    // agent_call stays exposed so explicit user @mentions work mid-conversation; AgentCallService enforces the member’s 调度 at call time.
    expect(personalTools).toContain('agent_call');
    expect(personalTools).not.toContain('capability_read');
    expect(personalTools).not.toContain('server_status');

    const qaTools = await mcpToolsOf(server, qaSession.id);
    expect(qaTools).toContain('task_create');
    expect(qaTools).toContain('task_list');
    expect(qaTools).not.toContain('delegation_create');
    expect(qaTools).toContain('schedule_wakeup');
    expect(qaTools).toContain('session_send');
    expect(qaTools).toContain('agent_call');
    expect(qaTools).not.toContain('capability_read');
    expect(qaTools).not.toContain('server_status');

    // Built-in riffet:* skills follow each member's orchestrate / delegations capabilities without overwriting sibling dirs.
    const personalHome = server.team.memberHome(personal);
    const qaHome = server.team.memberHome(qa);
    expect(personalHome.pluginDir).not.toBe(qaHome.pluginDir);
    const personalSkills = await readdir(join(personalHome.pluginDir, 'skills'));
    expect(personalSkills).not.toContain('tasks');
    expect(personalSkills).not.toContain('briefing');
    expect(personalSkills).not.toContain('progress');
    expect(personalSkills).not.toContain('delegations');
    expect(personalSkills).toContain('reminders');
    const qaSkills = await readdir(join(qaHome.pluginDir, 'skills'));
    expect(qaSkills).toContain('tasks');
    expect(qaSkills).not.toContain('delegations');

    // Every new member orchestrates by default (docs/TEAM.md §4.1); a project member does so within its projects.
    const defaultProjMemberRes = await server.call('POST', '/api/team/members', {
      name: '默认项目成员',
      scope: { kind: 'project', projectIds: [repoProject.id] },
    });
    expect(defaultProjMemberRes.statusCode, defaultProjMemberRes.body).toBe(201);
    expect((defaultProjMemberRes.json() as AgentMember).capabilities.orchestrate).toBe(true);

    // Member-level toolGroups (e.g. linked servers) sync onto an active continuous main session and clear cleanly.
    const phone = server.auth.issueDevice('Phone').device.id;
    const screen = [`device:${phone}`, `share-screen:${phone}`];
    const open = [...screen, `share-open:${phone}`];
    const memberGrant = await server.call('PATCH', `/api/team/members/${personal.id}`, { toolGroups: [`share-open:${phone}`] });
    expect(memberGrant.json().error.code).toBe('INVALID_TOOL_GROUPS');
    const sessionGrant = await server.call('PATCH', `/api/sessions/${personalSession.id}`, { toolGroups: open });
    expect(sessionGrant.json().error.code).toBe('INVALID_TOOL_GROUPS');
    expect(server.store.getSession(personalSession.id).toolGroups).toBeUndefined();
    const linkedServerId = '11111111-1111-4111-8111-111111111111';
    const linkedGroup = `server:${linkedServerId}`;
    server.store.updateProject(personal.projectId, { mainSessionId: personalSession.id });
    const withLinkRes = await server.call('PATCH', `/api/team/members/${personal.id}`, {
      toolGroups: [linkedGroup, 'riffet.sessions'],
    });
    expect(withLinkRes.statusCode, withLinkRes.body).toBe(200);
    expect((withLinkRes.json() as AgentMember).toolGroups).toEqual([linkedGroup, 'riffet.sessions']);
    expect(server.store.getSession(personalSession.id).toolGroups).toEqual([linkedGroup, 'riffet.sessions']);

    const clearedLinkRes = await server.call('PATCH', `/api/team/members/${personal.id}`, {
      toolGroups: [],
    });
    expect(clearedLinkRes.statusCode, clearedLinkRes.body).toBe(200);
    expect((clearedLinkRes.json() as AgentMember).toolGroups).toBeUndefined();
    expect(server.store.getSession(personalSession.id).toolGroups).toBeUndefined();

    // Syncing member toolGroups marks live relaunch-capable sessions pending with a bumped configRevision,
    // and schedules idle restart for headless app-server private sessions without a terminalId.
    const liveClaudeTerm = 'member-claude-live-term';
    server.store.saveTerminal({ id: liveClaudeTerm, projectId: personal.projectId, sessionId: personalSession.id, title: 'claude', kind: 'native', host: 'mux', state: 'running', persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: new Date().toISOString() });
    server.store.updateSession(personalSession.id, { terminalId: liveClaudeTerm, configPending: false });
    const headlessTraex = server.store.createSession({
      projectId: personal.projectId, agentMemberId: personal.id, kind: 'native', backendId: 'traex',
      nativeSessionId: 'member-traex-thread',
      nativeRuntime: { address: 'unix:///tmp/nonexistent-member-traex.sock', fingerprint: 'fp-member-traex' },
    });
    const revBefore = server.store.getSession(personalSession.id).configRevision ?? 0;
    const disposeSpy = vi.spyOn(server.nativeBackends, 'dispose').mockResolvedValue(undefined);
    const syncedLiveRes = await server.call('PATCH', `/api/team/members/${personal.id}`, {
      toolGroups: ['riffet.sessions'],
    });
    expect(syncedLiveRes.statusCode, syncedLiveRes.body).toBe(200);
    expect(server.store.getSession(personalSession.id).configPending).toBe(true);
    expect(server.store.getSession(personalSession.id).configRevision).toBe(revBefore + 1);
    await vi.waitFor(() => expect(disposeSpy).toHaveBeenCalledWith(headlessTraex.id));
    disposeSpy.mockRestore();
    server.store.updateTerminal(liveClaudeTerm, { state: 'exited' });
    server.store.updateSession(personalSession.id, { terminalId: undefined, configPending: false });
    server.store.updateSession(headlessTraex.id, { archivedAt: new Date().toISOString(), state: 'archived' });

    // A called member conversation (depth 1) never receives agent_call or agent_read.
    const calledQaSession = server.store.createSession({
      projectId: repoProject.id,
      agentMemberId: qa.id,
      origin: { kind: 'call', sessionId: personalSession.id },
      kind: 'native',
      backendId: 'claude',
      title: '来自理财分析的咨询',
    });
    const calledQaTools = await mcpToolsOf(server, calledQaSession.id);
    expect(calledQaTools).not.toContain('agent_call');
    expect(calledQaTools).not.toContain('agent_read');

    // Deleting a member removes it and rejects future launches of its standing project.
    const delPersonal = await server.call('DELETE', `/api/team/members/${personal.id}`);
    expect(delPersonal.statusCode).toBe(204);
    const standing = new AssistantStanding({ store: server.store, team: () => server.team });
    expect(() => standing.launch(server.store.getProject(personal.projectId), personalSession))
      .toThrowError(expect.objectContaining({ code: 'TEAM_MEMBER_NOT_FOUND' }));
  });

  it('exposes agent_member (list/get/create/update) in interactive sessions and blocks it in called/background sessions', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-mcp-create-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const repoDir = join(stateDir, 'mcp-repo');
    await mkdir(repoDir, { recursive: true });
    const repoProject = server.store.createProject(repoDir, 'mcp-repo');
    const regularSession = server.store.createSession({
      projectId: repoProject.id,
      kind: 'native',
      backendId: 'claude',
      title: '日常开发',
    });

    // Helper to invoke Riffet MCP directly for a session.
    const rpc = async (sessionId: string, method: string, params?: unknown) => {
      const spec = server.riffetMcp.server(sessionId)!;
      const saved = JSON.parse(await readFile(spec.args.at(-1)!, 'utf8')) as { credential: string };
      return server.app.inject({
        method: 'POST',
        url: '/api/riffet-mcp',
        headers: { host: '127.0.0.1:4317', authorization: `Bearer ${saved.credential}` },
        payload: { method, params },
      });
    };

    expect(await mcpToolsOf(server, regularSession.id)).toContain('agent_member');

    // Creating a member from a project conversation defaults scope to 'project' bound to that project.
    const createdRes = await rpc(regularSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: {
        action: 'create',
        name: '构建助手',
        description: '负责前端打包与产物检查',
        instructions: '# 构建助手\n\n只负责构建与检查，不直接修改业务逻辑。',
        initialMemory: '使用 pnpm exec vite build 验证产物。',
        emoji: '📦',
        capabilities: { workspace: true, orchestrate: true, workbenchAdmin: true },
        pinned: true,
      },
    });
    expect(createdRes.statusCode).toBe(200);
    const createdBody = createdRes.json() as {
      result: {
        isError?: boolean;
        structuredContent: {
          created: {
            id: string;
            name: string;
            description?: string;
            scope: { kind: string; projectIds?: string[] };
            projectId: string;
            capabilities: { workspace: boolean; orchestrate: boolean; workbenchAdmin: boolean };
            avatar?: { kind: string; value: string };
            pinned?: boolean;
            mention: string;
            agentCallTarget: string;
          };
        };
      };
    };
    expect(createdBody.result.isError).toBeUndefined();
    const created = createdBody.result.structuredContent.created;
    expect(created.name).toBe('构建助手');
    expect(created.scope).toEqual({ kind: 'project', projectIds: [repoProject.id] });
    expect(created.projectId).toBe(repoProject.id);
    // workbenchAdmin is ignored for project members (no privilege escalation).
    expect(created.capabilities.workspace).toBe(true);
    expect(created.capabilities.orchestrate).toBe(true);
    expect(created.capabilities.workbenchAdmin).toBe(false);
    expect(created.avatar).toEqual({ kind: 'emoji', value: '📦' });
    expect(created.pinned).toBe(true);
    expect(created.mention).toBe('@构建助手');
    expect(created.agentCallTarget).toBe(`member/${created.id}`);

    // list and get return the member and its AGENTS.md instructions (accepting both id and member/<id>).
    const mcpList = (await rpc(regularSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'list' },
    })).json() as { result: { isError?: boolean; structuredContent: { members: Array<{ id: string; name: string }> } } };
    expect(mcpList.result.isError).toBeUndefined();
    expect(mcpList.result.structuredContent.members.some(m => m.id === created.id && m.name === '构建助手')).toBe(true);

    const mcpGet = (await rpc(regularSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'get', memberId: `member/${created.id}` },
    })).json() as { result: { isError?: boolean; structuredContent: { member: { id: string }; instructions: string } } };
    expect(mcpGet.result.isError).toBeUndefined();
    expect(mcpGet.result.structuredContent.member.id).toBe(created.id);
    expect(mcpGet.result.structuredContent.instructions).toContain('只负责构建与检查');

    // update edits metadata, clears emoji, updates AGENTS.md, and refuses workbenchAdmin/toolGroups escalation.
    const updatedRes = (await rpc(regularSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: {
        action: 'update',
        memberId: created.id,
        name: '前端构建官',
        description: '负责 Web 构建与类型检查',
        emoji: '',
        capabilities: { delegations: true, workbenchAdmin: true },
        toolGroups: ['server:33333333-3333-4333-8333-333333333333', 'riffet.agents'],
        instructions: '# 前端构建官\n\n构建前必须先跑 typecheck。',
        pinned: false,
      },
    })).json() as {
      result: {
        isError?: boolean;
        structuredContent: {
          updated: {
            id: string;
            name: string;
            description?: string;
            avatar?: unknown;
            pinned?: boolean;
            toolGroups?: string[];
            capabilities: { delegations: boolean; workbenchAdmin: boolean };
          };
          instructionsUpdated?: boolean;
        };
      };
    };
    expect(updatedRes.result.isError).toBeUndefined();
    expect(updatedRes.result.structuredContent.updated.name).toBe('前端构建官');
    expect(updatedRes.result.structuredContent.updated.description).toBe('负责 Web 构建与类型检查');
    expect(updatedRes.result.structuredContent.updated.avatar).toBeUndefined();
    expect(updatedRes.result.structuredContent.updated.pinned).toBeUndefined();
    expect(updatedRes.result.structuredContent.updated.toolGroups).toBeUndefined();
    expect(updatedRes.result.structuredContent.updated.capabilities.delegations).toBe(true);
    expect(updatedRes.result.structuredContent.updated.capabilities.workbenchAdmin).toBe(false);
    expect(updatedRes.result.structuredContent.instructionsUpdated).toBe(true);

    // Persisted instructions and member list reflect the updated member.
    const listRes = await server.call('GET', '/api/team/members');
    expect((listRes.json() as { members: AgentMember[] }).members.some(m => m.id === created.id && m.name === '前端构建官')).toBe(true);
    const instRes = await server.call('GET', `/api/team/members/${created.id}/instructions`);
    expect((instRes.json() as { text: string }).text).toContain('构建前必须先跑 typecheck');

    // Standing member system project rejects scope='project' without projectIds, and accepts scope='personal'.
    const standingMember = (await server.call('POST', '/api/team/members', { name: '个人助理', scope: { kind: 'global' } })).json() as AgentMember;
    const assistantSession = server.store.createSession({
      projectId: standingMember.projectId,
      agentMemberId: standingMember.id,
      kind: 'native',
      backendId: 'claude',
      title: '个人助理对话',
    });
    const missingProj = await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'create', name: '缺项目成员', scope: 'project' },
    });
    expect((missingProj.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true);
    expect((missingProj.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toContain('INVALID_ARGUMENT');

    const personalRes = await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'create', name: '阅读笔记', description: '整理每日文章摘要' },
    });
    const personalCreated = (personalRes.json() as { result: { isError?: boolean; structuredContent: { created: { id: string; scope: { kind: string } } } } }).result;
    expect(personalCreated.isError).toBeUndefined();
    expect(personalCreated.structuredContent.created.scope).toEqual({ kind: 'personal' });

    // scope='global' created via MCP never escalates to workbenchAdmin, and includeArchived lists archived members.
    const globalRes = (await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'create', name: '协调官', scope: 'global', capabilities: { workbenchAdmin: true } },
    })).json() as { result: { isError?: boolean; structuredContent: { created: { id: string; capabilities: { workbenchAdmin: boolean } } } } };
    expect(globalRes.result.isError).toBeUndefined();
    expect(globalRes.result.structuredContent.created.capabilities.workbenchAdmin).toBe(false);
    const archivedGlobalId = globalRes.result.structuredContent.created.id;
    await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'update', memberId: archivedGlobalId, archived: true },
    });
    const activeOnly = (await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'list' },
    })).json() as { result: { structuredContent: { members: Array<{ id: string }> } } };
    expect(activeOnly.result.structuredContent.members.some(m => m.id === archivedGlobalId)).toBe(false);
    const withArchived = (await rpc(assistantSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'list', includeArchived: true },
    })).json() as { result: { structuredContent: { members: Array<{ id: string }> } } };
    expect(withArchived.result.structuredContent.members.some(m => m.id === archivedGlobalId)).toBe(true);

    // A host-side machine grant does not grant member management to a session opened over a link.
    const linkedSession = server.store.createSession({
      projectId: repoProject.id,
      origin: { kind: 'link', serverId: 'peer-1' },
      kind: 'native',
      backendId: 'claude',
      title: '跨服会话',
    });
    const linkedPatchServer = await server.call('PATCH', `/api/sessions/${linkedSession.id}`, {
      toolGroups: ['server:44444444-4444-4444-8444-444444444444'],
    });
    expect(linkedPatchServer.statusCode).toBe(200);
    expect(await mcpToolsOf(server, linkedSession.id)).not.toContain('agent_member');
    await expect(resolveNativeSessionInput(
      { store: server.store, settings: server.settings, nativeBackends: server.nativeBackends, team: () => server.team },
      { projectId: repoProject.id, agentMemberId: created.id },
      { 'x-riffet-link': 'peer-1' },
    )).rejects.toMatchObject({ code: 'LINK_FORBIDDEN', statusCode: 403 });
    await expect(resolveNativeSessionInput(
      { store: server.store, settings: server.settings, nativeBackends: server.nativeBackends, team: () => server.team },
      { projectId: repoProject.id, toolGroups: ['server:44444444-4444-4444-8444-444444444444'] },
      { 'x-riffet-link': 'peer-1' },
    )).rejects.toMatchObject({ code: 'INVALID_TOOL_GROUPS', statusCode: 400 });
    const linkedTry = await rpc(linkedSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'list' },
    });
    expect((linkedTry.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true);
    expect((linkedTry.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toContain('TOOL_NOT_AVAILABLE');

    // Called sub-sessions and background assistant runs neither list nor execute agent_member.
    const calledSession = server.store.createSession({
      projectId: repoProject.id,
      origin: { kind: 'call', sessionId: regularSession.id },
      kind: 'native',
      backendId: 'claude',
      title: '子调用',
    });
    expect(await mcpToolsOf(server, calledSession.id)).not.toContain('agent_member');
    const calledTry = await rpc(calledSession.id, 'tools/call', {
      name: 'agent_member',
      arguments: { action: 'create', name: '越权成员', scope: 'personal' },
    });
    expect((calledTry.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }).result.isError).toBe(true);
    expect((calledTry.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toContain('TOOL_NOT_AVAILABLE');

    const bgSession = server.store.createSession({
      projectId: standingMember.projectId,
      origin: { kind: 'assistant', job: 'consolidate' },
      kind: 'native',
      backendId: 'claude',
      title: '后台整理',
    });
    expect(await mcpToolsOf(server, bgSession.id)).not.toContain('agent_member');
  });

  it('routes cross-member agent_call from migrated default assistant session and persists target agentMemberId', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-call-e2e-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    await mkdir(join(stateDir, 'assistant'), { recursive: true });
    await writeFile(join(stateDir, 'assistant', 'USER.md'), '# 用户\n', 'utf8');
    const server = await boot(stateDir);
    const repoDir = join(stateDir, 'release-repo');
    await mkdir(repoDir, { recursive: true });
    const repoProject = server.store.createProject(repoDir, 'release-repo');

    // Two available agents: a call must keep the member’s selected one and use its consult permission.
    const profile = server.nativeBackends.catalog.validateProfile('traex');
    const capabilities = await server.nativeBackends.catalog.capabilitiesFor('traex', profile.id);
    const memberCapabilities = { ...capabilities, supportsStandingMember: true };
    vi.spyOn(server.nativeBackends.catalog, 'capabilitiesFor').mockResolvedValue(memberCapabilities);
    vi.mocked(server.nativeBackends.catalog.listBackends).mockResolvedValue([
      { backendId: 'claude', label: 'Claude Code', available: true, models: [], profiles: [profile], capabilities: { supportsStandingMember: true } },
      { backendId: 'traex', label: 'TRAE CLI', available: true, models: [], profiles: [profile], capabilities: memberCapabilities },
    ] as never);

    // Create a project-scoped target member with a linked server tool group.
    const linkedPeerGroup = 'server:22222222-2222-4222-8222-222222222222';
    const createRes = await server.call('POST', '/api/team/members', {
      name: 'ArchAgent 发版助手',
      scope: { kind: 'project', projectIds: [repoProject.id] },
      target: { backendId: 'traex', permissionMode: 'danger-full-access' },
      toolGroups: [linkedPeerGroup],
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const release = createRes.json() as AgentMember;
    expect(release.toolGroups).toEqual([linkedPeerGroup]);

    // Legacy personal assistant main session has NO `agentMemberId` stamped on the session row, only `project.system === 'assistant'`.
    const listMembers = (await server.call('GET', '/api/team/members')).json() as { members: AgentMember[] };
    const defaultMember = listMembers.members.find(m => m.id === 'default')!;
    const legacyAssistantSession = server.store.createSession({
      projectId: defaultMember.projectId,
      kind: 'native',
      backendId: 'traex',
      nativeSessionId: '01900000-0000-7000-8000-000000000001',
      title: '个人助理',
    });
    expect(legacyAssistantSession.agentMemberId).toBeUndefined();
    const terminal = await server.call('GET', `/api/sessions/${legacyAssistantSession.id}/resume-command`);
    expect(terminal.statusCode).toBe(409);
    expect(terminal.json().error.code).toBe('TERMINAL_RESUME_UNSUPPORTED');

    const spec = server.riffetMcp.server(legacyAssistantSession.id)!;
    const saved = JSON.parse(await readFile(spec.args.at(-1)!, 'utf8')) as { credential: string };
    const mcp = (method: string, params?: unknown) => server.app.inject({
      method: 'POST',
      url: '/api/riffet-mcp',
      headers: { host: '127.0.0.1:4317', authorization: `Bearer ${saved.credential}` },
      payload: { method, params },
    });

    // Legacy default assistant is recognized as `default` member (memberCalls: true) and sees the release member in agent_list.
    const listed = (await mcp('tools/call', { name: 'agent_list', arguments: {} })).json() as {
      result: { isError?: boolean; structuredContent: { agents: Array<{ agent: string; name?: string }> } };
    };
    expect(listed.result.isError).toBeUndefined();
    expect(listed.result.structuredContent.agents.some(item => item.agent === `member/${release.id}`)).toBe(true);

    // Another profile may advertise isolation even when the selected one cannot run a member.
    vi.mocked(server.nativeBackends.catalog.capabilitiesFor).mockResolvedValueOnce({ ...memberCapabilities, supportsStandingMember: false });
    const worktree = vi.spyOn(server.orchestration, 'callWorktree');
    const unsupported = (await mcp('tools/call', {
      name: 'agent_call', arguments: { agent: `member/${release.id}`, mode: 'work', worktree: true, prompt: 'review', wait: 0 },
    })).json();
    expect(unsupported.result.isError).toBe(true);
    expect(unsupported.result.content[0].text).toContain('ASSISTANT_BACKEND_UNSUPPORTED');
    expect(worktree).not.toHaveBeenCalled();

    // A call appears under the member but does not count as a session the owner started.
    server.settings.setSettings({ workItems: { composerSessions: true, memberComposerSessions: true } });
    const called = (await mcp('tools/call', {
      name: 'agent_call',
      arguments: { agent: `member/${release.id}`, prompt: '当前 BOE 版本是多少？', wait: 0 },
    })).json() as {
      result: { isError?: boolean; structuredContent: { call: string } };
    };
    expect(called.result.isError).toBeUndefined();
    const callSessionId = called.result.structuredContent.call;
    const callSession = server.store.getSession(callSessionId);
    expect(callSession).toMatchObject({ backendId: 'traex', backendProfileId: profile.id, approval: 'read-only', agentMemberId: release.id });
    expect(callSession.workItemId).toBeUndefined();
    expect(callSession.toolGroups).toEqual([linkedPeerGroup]);
    expect(callSession.origin).toMatchObject({ kind: 'call', sessionId: legacyAssistantSession.id });

    const memberSessionsRes = await server.call('GET', `/api/team/members/${release.id}/sessions`);
    expect(memberSessionsRes.statusCode).toBe(200);
    expect((memberSessionsRes.json() as { sessions: Array<{ id: string }> }).sessions.map(s => s.id)).toContain(callSessionId);

    // Calling agent_read over MCP while the called turn is still working returns CALL_BUSY, then pages once completed.
    const busyRead = (await mcp('tools/call', { name: 'agent_read', arguments: { call: callSessionId } })).json() as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(busyRead.result.isError).toBe(true);
    expect(busyRead.result.content[0]!.text).toContain('CALL_BUSY');

    const calledRun = server.store.listRuns(callSessionId)[0]!;
    const writer = server.ingest.writer(callSessionId);
    const nowIso = new Date().toISOString();
    const longReply = `${'X'.repeat(24_000)}TAIL-PART`;
    writer.turnStarted('turn-1', nowIso, calledRun.id);
    writer.commit({
      cursor: 'c1',
      events: [{
        nativeId: 'msg-1',
        type: 'agent_message_chunk',
        data: { content: { type: 'text', text: longReply }, phase: 'final_answer' },
        nativeTurnId: 'turn-1',
        runId: calledRun.id,
        sessionId: callSessionId,
        sequence: 0,
        createdAt: nowIso,
      }],
    });
    writer.turnEnded('turn-1', 'completed', nowIso);
    seedRun(server.store, calledRun.id, { state: 'completed' });
    server.store.updateSession(callSessionId, { state: 'idle' });

    const pagedRead = (await mcp('tools/call', {
      name: 'agent_read',
      arguments: { call: callSessionId, runId: calledRun.id, offset: 24_000 },
    })).json() as {
      result: { isError?: boolean; structuredContent: { answer: string; hasMore: boolean; totalChars: number } };
    };
    expect(pagedRead.result.isError).toBeUndefined();
    expect(pagedRead.result.structuredContent).toMatchObject({
      answer: 'TAIL-PART',
      hasMore: false,
      totalChars: longReply.length,
    });
  });

  it('allows a member to start multiple parallel conversations with independent titles', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-topic-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const createMemberRes = await server.call('POST', '/api/team/members', {
      name: '投资理财顾问',
      scope: { kind: 'personal' },
    });
    expect(createMemberRes.statusCode, createMemberRes.body).toBe(201);
    const advisor = createMemberRes.json() as AgentMember;

    // First conversation starts with its own topic title rather than locking a mainSessionId.
    const mainRes = await server.call('POST', '/api/sessions', {
      kind: 'native',
      projectId: advisor.projectId,
      agentMemberId: advisor.id,
      backendId: 'claude',
      clientSessionId: 'advisor-main',
      initialMessage: { commandId: 'cmd-main', text: '建立我的资产配置框架' },
    });
    expect(mainRes.statusCode, mainRes.body).toBe(202);
    expect(server.store.getSession('advisor-main').agentMemberId).toBe(advisor.id);

    // Second explicit member conversation opens an independent parallel session.
    const topicRes = await server.call('POST', '/api/sessions', {
      kind: 'native',
      projectId: advisor.projectId,
      agentMemberId: advisor.id,
      backendId: 'claude',
      clientSessionId: 'advisor-topic',
      initialMessage: { commandId: 'cmd-topic', text: '分析一下英伟达财报' },
    });
    expect(topicRes.statusCode, topicRes.body).toBe(202);
    const topicSession = server.store.getSession('advisor-topic');
    expect(topicSession.agentMemberId).toBe(advisor.id);
    expect(topicSession.title).not.toBe('投资理财顾问');

    const listed = server.team.listSessions(advisor.id).map(s => s.id);
    expect(listed).toEqual(expect.arrayContaining(['advisor-main', 'advisor-topic']));

    // `/new` starts a new topic across all interactive member conversations while excluding
    // background runs, call seats, and ordinary non-member project conversations.
    const standing = new AssistantStanding({ store: server.store, team: () => server.team });
    expect(standing.newTopic('advisor-main', '/new')).toBe(true);
    expect(standing.newTopic('advisor-topic', '/new')).toBe(true);
    expect(standing.newTopic('advisor-topic', ' /new ')).toBe(true);
    expect(standing.newTopic('advisor-topic', '/clear')).toBe(false);

    const freshMember = await server.team.create({
      name: '调研专员',
      scope: { kind: 'personal' },
    });
    const freshSession = server.store.createSession({
      projectId: freshMember.projectId,
      agentMemberId: freshMember.id,
      kind: 'native',
      backendId: 'claude',
      title: '调研任务',
    });
    const backgroundSession = server.store.createSession({
      projectId: advisor.projectId,
      agentMemberId: advisor.id,
      origin: { kind: 'assistant', job: 'consolidate', assistantRunId: 'run-bg' },
      kind: 'native',
      backendId: 'claude',
      title: '记忆整理',
    });
    const calledSession = server.store.createSession({
      projectId: advisor.projectId,
      agentMemberId: advisor.id,
      origin: { kind: 'call', sessionId: 'advisor-main' },
      kind: 'native',
      backendId: 'claude',
      title: '来自主对话的调用',
    });
    const regularProject = server.store.createProject(join(stateDir, 'regular-repo'), 'regular-repo');
    const regularSession = server.store.createSession({
      projectId: regularProject.id,
      kind: 'native',
      backendId: 'claude',
      title: '普通项目会话',
    });
    expect(standing.newTopic(freshSession.id, '/new')).toBe(true);
    expect(standing.newTopic(backgroundSession.id, '/new')).toBe(false);
    expect(standing.newTopic(calledSession.id, '/new')).toBe(false);
    expect(standing.newTopic(regularSession.id, '/new')).toBe(false);

    // Archiving the member still blocks opening new topic conversations.
    server.team.update(advisor.id, { archived: true });
    const archivedRes = await server.call('POST', '/api/sessions', {
      kind: 'native',
      projectId: advisor.projectId,
      agentMemberId: advisor.id,
      backendId: 'claude',
      clientSessionId: 'advisor-topic-archived',
      initialMessage: { commandId: 'cmd-archived', text: '另一个话题' },
    });
    expect(archivedRes.statusCode).toBe(409);
    expect((archivedRes.json() as { error: { code: string } }).error.code).toBe('TEAM_MEMBER_ARCHIVED');
  });

  it('classifies and denies /api/team routes over server links', () => {
    expect(classifyLinkRoute('GET', '/api/team/members')).toBe('deny');
    expect(linkPolicy('GET', '/api/team/members')).toBe('deny');
    expect(linkPolicy('POST', '/api/work-items/:id/watch-delegation')).toBe('deny');
    expect(linkPolicy('PUT', '/api/team/user-profile')).toBe('deny');
    expect(linkPolicy('GET', '/api/team/members/:id/memory')).toBe('deny');
    const change = '/api/team/members/:id/memory/changes/:changeId';
    expect(classifyRoute('GET', change)).toBe('admin');
    expect(classifyLinkRoute('GET', change)).toBe('deny');
    expect(classifyLinkRoute('POST', change + '/undo')).toBe('deny');
  });

  it('seeds member AGENTS.md, USER.md, MEMORY.md, and built-in packs according to request locale and ownerLocale fallback', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-team-locale-'));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const server = await boot(stateDir);
    const callWithHeaders = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, extraHeaders: Record<string, string> = {}) => {
      const status = server.app.inject({
        method,
        url,
        headers: { host: '127.0.0.1:4317', ...extraHeaders },
        ...(payload === undefined ? {} : { payload: payload as object }),
      });
      return status;
    };
    const auth = await server.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host: '127.0.0.1:4317' } });
    const cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const csrf = (auth.json() as { csrfToken: string }).csrfToken;
    const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, locale?: string) => callWithHeaders(
      method,
      url,
      payload,
      { cookie, 'x-csrf-token': csrf, ...(locale ? { 'x-riffet-locale': locale } : {}) },
    );

    const enMember = (await req('POST', '/api/team/members', { name: 'Planner', scope: { kind: 'personal' } }, 'en')).json() as AgentMember;
    expect(await readFile(join(server.team.memberDir(enMember.id), 'AGENTS.md'), 'utf8')).toContain('## Responsibilities');
    expect(await readFile(join(server.team.memberDir(enMember.id), 'memory', 'MEMORY.md'), 'utf8')).toContain('# Memory');

    const zhMember = (await req('POST', '/api/team/members', { name: '规划助手', scope: { kind: 'personal' } }, 'zh-Hans')).json() as AgentMember;
    expect(await readFile(join(server.team.memberDir(zhMember.id), 'AGENTS.md'), 'utf8')).toContain('## 职责');
    expect(await readFile(join(server.team.memberDir(zhMember.id), 'memory', 'MEMORY.md'), 'utf8')).toContain('# 记忆');

    // Resetting instructions via text: null respects request locale, and falls back to assistant.locale when headers omit it.
    server.settings.setSettings({ assistant: { locale: 'zh-Hans' } });
    const resetZh = await req('PUT', `/api/team/members/${enMember.id}/instructions`, { text: null });
    expect((resetZh.json() as { text: string }).text).toContain('## 职责');
    const resetEn = await req('PUT', `/api/team/members/${zhMember.id}/instructions`, { text: null }, 'en');
    expect((resetEn.json() as { text: string }).text).toContain('## Responsibilities');

    // Empty global profile reset and built-in pack metadata/memory follow request locale.
    const profileEn = await req('PUT', '/api/team/user-profile', { text: '' }, 'en');
    expect((profileEn.json() as { text: string }).text).toContain('# User');
    const profileZh = await req('PUT', '/api/team/user-profile', { text: '' }, 'zh-Hans');
    expect((profileZh.json() as { text: string }).text).toContain('# 用户');

    const packsEn = (await req('GET', '/api/team/packs', undefined, 'en')).json() as { packs: Array<{ id: string; title: string }> };
    expect(packsEn.packs.find(p => p.id === 'travel')?.title).toBe('Travel');
    const packsZh = (await req('PUT', '/api/team/packs/travel', undefined, 'zh-Hans')).json() as { packs: Array<{ id: string; title: string }> };
    expect(packsZh.packs.find(p => p.id === 'travel')?.title).toBe('旅行');
    expect(await readFile(join(stateDir, 'team', 'packs', 'travel', 'memory.md'), 'utf8')).toContain('# 旅行');
  });
});
