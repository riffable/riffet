import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHost, AgentSessionView, AgentStandingLaunch } from '@riffet/plugin-api/experimental/agent';
import {
  buildStandingSessionContext,
  cursorDataProjectSlug,
  cursorProjectConfigDir,
  cursorStandingDir,
  evaluateStandingToolUse,
  isStandingSession,
  prepareStandingLaunch,
  standingProtectsPath,
  syncStandingTransport,
  withoutStandingMemberContext,
  wrapStandingPrompt,
  writeStandingMcpDisabled,
  writeStandingMemberPlugin,
} from './standing.js';
import { CursorBackend } from '../backend.js';
import { cursorPort } from '../host-port.js';
import { NativeRuntimeManager } from '../native/runtime.js';
import { FakeHost } from '../testing/fake-host.js';
import { cursorLaunchProfileOf } from '../cli-driver.js';
import { userQuery } from '../native/chat-store.js';

const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe('cursor standing isolation', () => {
  it('gives each member and audience separate project data while reusing the chat store', () => {
    const stateDir = makeTemp('riffet-cursor-standing-');
    const cwd = makeTemp('riffet-cursor-shared-repo-');
    const baseProfile = cursorLaunchProfileOf({ configDir: makeTemp('riffet-cursor-owner-') });
    const prepare = (key: string) => {
      const dir = join(stateDir, key);
      return prepareStandingLaunch({ stateDir, cwd, baseProfile, launch: {
        systemPromptFile: join(dir, 'system.md'), memoryDir: join(dir, 'memory'), mcpConfigFiles: [],
        pluginDirs: [], protectedFiles: [], compactAtTokens: 0, instructionFiles: [], skillsDir: join(dir, 'skills'),
      } });
    };
    const [memberA, memberB, shared] = ['a', 'b', 'a-public'].map(prepare);
    expect(new Set([memberA.env.CURSOR_DATA_DIR, memberB.env.CURSOR_DATA_DIR, shared.env.CURSOR_DATA_DIR]).size).toBe(3);
    expect(memberA.profile.configDir).toBe(memberB.profile.configDir);
    expect(memberA.profile.configDir).not.toBe(baseProfile.configDir);
  });

  it('rejects a redirected standing root before touching the target', () => {
    const stateDir = makeTemp('riffet-cursor-state-');
    const target = makeTemp('riffet-cursor-redirect-');
    symlinkSync(target, cursorStandingDir(stateDir), 'junction');
    const baseProfile = cursorLaunchProfileOf({ configDir: makeTemp('riffet-cursor-owner-') });
    expect(() => prepareStandingLaunch({ stateDir, cwd: target, baseProfile, launch: {
      systemPromptFile: join(stateDir, 'system.md'), memoryDir: join(stateDir, 'memory'), mcpConfigFiles: [],
      pluginDirs: [], protectedFiles: [], compactAtTokens: 0, instructionFiles: [], skillsDir: join(stateDir, 'skills'),
    } })).toThrowError(expect.objectContaining({ code: 'PATH_OUTSIDE_PROJECT' }));
    expect(existsSync(join(target, 'data'))).toBe(false);
  });

  it.each(['shared', 'project', 'home'] as const)('loads the %s member skills and MCP servers on launch and resume without granting the member home', async audience => {
    const root = realpathSync(makeTemp('riffet-cursor-skills-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('PATH', '');
    const stateDir = join(root, 'state');
    const home = join(stateDir, 'team', 'writer');
    const direct = audience === 'home';
    const cwd = direct ? home : join(root, 'repo');
    const skillsDir = join(home, '.claude', 'skills');
    const pack = join(home, 'packs', 'docs');
    const external = join(root, 'checkout', 'external');
    const shared = audience === 'shared';
    const memoryDir = join(shared ? join(stateDir, 'team-public', 'writer', 'chats', 'group') : home, 'memory');
    for (const dir of [join(cwd, '.cursor'), join(skillsDir, 'local'), join(pack, 'skills', 'packed'), external, memoryDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(skillsDir, 'local', 'SKILL.md'), '---\nname: draft\n---\nLocal');
    writeFileSync(join(external, 'SKILL.md'), 'Linked');
    symlinkSync(external, join(skillsDir, 'linked'), 'junction');
    writeFileSync(join(pack, 'skills', 'packed', 'SKILL.md'), 'Pack');
    writeFileSync(join(home, '.mcp.json'), '{"mcpServers":{"member":{"command":"echo"}}}');
    writeFileSync(join(pack, '.mcp.json'), '{"mcpServers":{"pack":{"command":"echo"}}}');
    writeFileSync(join(cwd, '.cursor', 'mcp.json'), '{"mcpServers":{"project":{"command":"echo"}}}');
    if (shared) {
      const privateDir = join(home, 'memory');
      mkdirSync(privateDir);
      writeFileSync(join(privateDir, 'SKILL.md'), 'Private');
      symlinkSync(privateDir, join(skillsDir, 'private'), 'junction');
    }
    const launch: AgentStandingLaunch = {
      systemPromptFile: join(stateDir, 'system.md'), memoryDir, skillsDir, mcpConfigFiles: [join(home, '.mcp.json')],
      pluginDirs: [pack], protectedFiles: [], instructionFiles: [join(home, 'AGENTS.md')], compactAtTokens: 0,
      ...(shared ? { publicStateRoot: stateDir } : {}),
    };
    const project = { id: 'p', name: 'Repo', cwd };
    const baseProfile = cursorLaunchProfileOf({ configDir: join(root, 'owner') });
    const backend = new CursorBackend({ stateDir });
    const profile = { id: 'local', name: 'Local', config: {} };
    const chat = '29846c62-123d-4c49-bddc-7da93361b97a';
    for (const resume of [false, true]) {
      const session: AgentSessionView = {
        id: 's', projectId: project.id, title: 'Thread', state: 'idle', mode: 'agent', agentMemberId: 'writer',
        ...(resume ? { nativeSessionId: chat } : {}),
      };
      const host = new FakeHost({ sessions: [session], projects: [project] });
      host.onLaunch = () => ({ id: 'terminal' });
      const standing: AgentHost['standing'] = { launch: (_p, s) => s?.agentMemberId === 'writer' ? launch : undefined };
      Object.assign(host, { standing });
      const runtime = new NativeRuntimeManager({
        port: cursorPort(host), cliPath: 'cursor-agent', prepareModel: async model => model, createChatId: async () => chat,
        launchExtras: async (s, p) => ({ ...prepareStandingLaunch({ stateDir, cwd: p.cwd, baseProfile, launch: standing.launch(p, s)! }), skipWarm: true }),
      });
      try {
        await runtime.ensure(session);
        const args = host.launched[0]!.spec.args;
        const values = (flag: string) => args.filter((_arg, i) => args[i - 1] === flag);
        expect(values('--add-dir')).toEqual(direct ? [] : shared ? [memoryDir] : [memoryDir, join(home, 'files')]);
        const [plugin, packed] = values('--plugin-dir');
        expect(packed).toBe(pack);
        expect(readFileSync(join(plugin!, '.mcp.json'), 'utf8')).toContain('"member"');
        const rootSkills = join(plugin!, 'skills');
        expect(existsSync(join(rootSkills, 'local'))).toBe(!direct);
        expect(existsSync(join(rootSkills, 'private'))).toBe(false);
        const linked = join(rootSkills, 'linked', 'SKILL.md');
        expect(realpathSync(linked)).toBe(linked);
        expect(readFileSync(linked, 'utf8')).toBe('Linked');
        const menu = await backend.slashItems(host, project, profile, session);
        const listing = await backend.loadedExtensions(host, project, profile, session);
        const expected = [direct ? 'local' : 'draft', 'packed', 'linked'].sort();
        expect(menu.map(skill => skill.name).sort()).toEqual(expected);
        expect(listing.skills.map(skill => skill.name).sort()).toEqual(expected);
        expect(listing.mcp).toEqual([{ name: 'member' }, { name: 'pack' }]);
        const before = lstatSync(linked);
        prepareStandingLaunch({ stateDir, cwd, baseProfile, launch });
        expect(lstatSync(linked).ctimeMs).toBe(before.ctimeMs);
        if (resume) {
          rmSync(join(skillsDir, 'linked'));
          prepareStandingLaunch({ stateDir, cwd, baseProfile, launch });
          expect(existsSync(linked)).toBe(false);
          expect(readFileSync(join(external, 'SKILL.md'), 'utf8')).toBe('Linked');
        }
      } finally { await runtime.close(); }
    }
  });

  it('rejects redirected launch plugins before writing any member data', () => {
    const root = makeTemp('riffet-cursor-guard-');
    const other = makeTemp('riffet-cursor-outside-');
    symlinkSync(other, join(root, 'plugins'), 'junction');
    expect(() => writeStandingMemberPlugin(root, [], 'member', [{ name: 'linked', path: root }]))
      .toThrow(expect.objectContaining({ code: 'PATH_OUTSIDE_PROJECT' }));
  });

  it('copies only network transport settings and drops owner approval preferences', () => {
    const owner = makeTemp('riffet-cursor-owner-');
    const standing = makeTemp('riffet-cursor-standing-');
    writeFileSync(join(owner, 'cli-config.json'), JSON.stringify({
      network: { useHttp1ForAgent: true },
      approvalMode: 'unrestricted',
      permissions: { allow: ['Shell(*)'] },
    }));

    syncStandingTransport(owner, standing);

    expect(JSON.parse(readFileSync(join(standing, 'cli-config.json'), 'utf8'))).toEqual({
      network: { useHttp1ForAgent: true },
    });
  });

  it('disables non-assistant user and project MCP servers while keeping assistant servers', () => {
    const home = makeTemp('riffet-cursor-home-');
    const work = join(makeTemp('riffet-cursor-work_dir-'), 'assistant');
    const standing = makeTemp('riffet-cursor-standing-');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    mkdirSync(join(work, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { user_only: { command: 'echo' }, shared_name: { command: 'echo' } },
    }));
    writeFileSync(join(work, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { project_extra: { command: 'echo' } },
    }));

    const disabled = writeStandingMcpDisabled(standing, work, new Set(['shared_name']), home);
    expect(disabled).toEqual(['project_extra', 'user_only']);

    const slug = cursorDataProjectSlug(work);
    expect(slug).not.toContain('_');
    const saved = JSON.parse(readFileSync(join(standing, 'projects', slug, 'mcp-disabled.json'), 'utf8')) as string[];
    expect(saved).toEqual(['project_extra', 'user_only']);
  });

  it('packages member .mcp.json files into per-member isolated plugin directories with env expansion', () => {
    const standing = makeTemp('riffet-cursor-standing-');
    const work = makeTemp('riffet-cursor-work-');
    const mcpFileA = join(work, 'a.mcp.json');
    const mcpFileB = join(work, 'b.mcp.json');
    writeFileSync(mcpFileA, JSON.stringify({
      mcpServers: { calendar: { command: 'node', args: ['${RIFFET_TEST_MISSING:-fallback.js}'] } },
    }));
    writeFileSync(mcpFileB, JSON.stringify({
      mcpServers: { finance: { command: 'node', args: ['fin.js'] } },
    }));

    const packagedA = writeStandingMemberPlugin(standing, [mcpFileA], 'member-a');
    const packagedB = writeStandingMemberPlugin(standing, [mcpFileB], 'member-b');
    expect(packagedA.serverNames).toEqual(['calendar']);
    expect(packagedB.serverNames).toEqual(['finance']);
    expect(packagedA.pluginDir).toBeDefined();
    expect(packagedB.pluginDir).toBeDefined();
    expect(packagedA.pluginDir).not.toBe(packagedB.pluginDir);
    const written = JSON.parse(readFileSync(join(packagedA.pluginDir!, '.mcp.json'), 'utf8')) as {
      mcpServers: { calendar: { args: string[] } };
    };
    expect(written.mcpServers.calendar.args).toEqual(['fallback.js']);
  });

  it('builds sessionStart context with system prompt, profile, and memory index while avoiding duplicate cwd AGENTS.md', () => {
    const work = makeTemp('riffet-cursor-work-');
    const sysFile = join(work, 'system-prompt.md');
    mkdirSync(join(work, 'memory'), { recursive: true });
    writeFileSync(sysFile, 'ASSISTANT_SYSTEM_IDENTITY');
    writeFileSync(join(work, 'AGENTS.md'), 'OWNER_RULES');
    writeFileSync(join(work, 'USER.md'), 'OWNER_PROFILE');
    writeFileSync(join(work, 'memory', 'MEMORY.md'), 'MEMORY_INDEX');
    const launch: AgentStandingLaunch = {
      systemPromptFile: sysFile,
      memoryDir: join(work, 'memory'),
      mcpConfigFiles: [],
      pluginDirs: [],
      protectedFiles: [join(work, 'AGENTS.md')],
      compactAtTokens: 200_000,
      instructionFiles: [join(work, 'AGENTS.md'), join(work, 'USER.md'), join(work, 'memory', 'MEMORY.md')],
      skillsDir: join(work, '.claude', 'skills'),
    };

    const ctx = buildStandingSessionContext(work, launch);
    expect(ctx).toContain('ASSISTANT_SYSTEM_IDENTITY');
    expect(ctx).toContain('OWNER_PROFILE');
    expect(ctx).toContain('MEMORY_INDEX');
    expect(ctx).not.toContain('OWNER_RULES');
  });

  it('protects owner files and restricts background dontAsk runs to safe tools and MCP', () => {
    const work = makeTemp('riffet-cursor-work-');
    mkdirSync(join(work, 'packs', 'finance'), { recursive: true });
    mkdirSync(join(work, 'memory'), { recursive: true });
    const launch: AgentStandingLaunch = {
      systemPromptFile: join(work, 'sys.md'),
      memoryDir: join(work, 'memory'),
      mcpConfigFiles: [],
      pluginDirs: [],
      protectedFiles: [join(work, 'AGENTS.md'), join(work, 'packs', '**')],
      compactAtTokens: 200_000,
      allow: ['Read', 'Write(/**)'],
      instructionFiles: [join(work, 'AGENTS.md')],
      skillsDir: join(work, '.claude', 'skills'),
    };

    expect(standingProtectsPath('AGENTS.md', launch, work)).toBe(true);
    expect(standingProtectsPath(join(work, 'packs', 'finance', 'SKILL.md'), launch, work)).toBe(true);
    expect(standingProtectsPath('.cursor/rules/riffet-assistant.mdc', launch, work)).toBe(true);
    expect(standingProtectsPath(join(work, 'memory', 'notes.md'), launch, work)).toBe(false);

    expect(evaluateStandingToolUse('Write', { file_path: 'AGENTS.md' }, launch, work, false).allowed).toBe(false);
    expect(evaluateStandingToolUse('Write', { file_path: 'memory/notes.md' }, launch, work, false).allowed).toBe(true);
    expect(evaluateStandingToolUse('Shell', { command: 'ls' }, launch, work, true).allowed).toBe(false);
    expect(evaluateStandingToolUse('Delete', { file_path: 'memory/notes.md' }, launch, work, true).allowed).toBe(false);
    expect(evaluateStandingToolUse('Read', { file_path: 'memory/notes.md' }, launch, work, true).allowed).toBe(true);
    expect(evaluateStandingToolUse('MCP:run_report', {}, launch, work, true).allowed).toBe(true);
  });

  it('includes member AGENTS.md in sessionStart context for project-scoped members without touching the code repo', () => {
    const repo = makeTemp('riffet-cursor-repo-');
    const member = makeTemp('riffet-cursor-member-');
    const team = makeTemp('riffet-cursor-team-');
    const stateDir = makeTemp('riffet-cursor-state-');
    mkdirSync(join(member, 'memory'), { recursive: true });
    writeFileSync(join(repo, 'AGENTS.md'), 'REPO_CODING_RULES');
    writeFileSync(join(member, 'AGENTS.md'), 'MEMBER_PM_IDENTITY');
    writeFileSync(join(team, 'USER.md'), 'GLOBAL_USER_PROFILE');
    writeFileSync(join(member, 'memory', 'MEMORY.md'), 'MEMBER_MEMORY_INDEX');
    const sysFile = join(team, 'system-prompt-pm.md');
    writeFileSync(sysFile, 'MEMBER_SYSTEM_PROMPT');

    const launch: AgentStandingLaunch = {
      systemPromptFile: sysFile,
      memoryDir: join(member, 'memory'),
      mcpConfigFiles: [],
      pluginDirs: [],
      protectedFiles: [join(member, 'AGENTS.md'), join(team, 'USER.md')],
      compactAtTokens: 200_000,
      instructionFiles: [join(member, 'AGENTS.md'), join(team, 'USER.md'), join(member, 'memory', 'MEMORY.md')],
      skillsDir: join(member, '.claude', 'skills'),
    };

    const ctx = buildStandingSessionContext(repo, launch);
    expect(existsSync(join(repo, '.cursor'))).toBe(false);
    expect(existsSync(join(member, '.cursor'))).toBe(false);
    expect(ctx).toContain('MEMBER_SYSTEM_PROMPT');
    expect(ctx).toContain('MEMBER_PM_IDENTITY');
    expect(ctx).toContain('GLOBAL_USER_PROFILE');
    expect(ctx).toContain('MEMBER_MEMORY_INDEX');
    expect(ctx).not.toContain('REPO_CODING_RULES');

    expect(standingProtectsPath(join(member, 'AGENTS.md'), launch, repo)).toBe(true);
    expect(standingProtectsPath(join(team, 'USER.md'), launch, repo)).toBe(true);
    expect(standingProtectsPath(join(repo, '.cursor', 'rules', 'repo.mdc'), launch, repo)).toBe(false);
    expect(standingProtectsPath(join(repo, 'AGENTS.md'), launch, repo)).toBe(false);

    expect(isStandingSession({ system: undefined }, { agentMemberId: 'pm' })).toBe(true);
    expect(isStandingSession({ system: undefined }, {})).toBe(false);
    expect(cursorProjectConfigDir('/owner/.cursor', stateDir, { system: undefined }, { agentMemberId: 'pm' })).toBe(cursorStandingDir(stateDir));
    expect(cursorProjectConfigDir('/owner/.cursor', stateDir, { system: undefined }, {})).toBe('/owner/.cursor');

    const wrapped = wrapStandingPrompt(repo, launch, '你是谁');
    expect(wrapped).toContain('<riffet-member>');
    expect(wrapped).toContain('MEMBER_PM_IDENTITY');
    expect(wrapped).toContain('你是谁');
    expect(withoutStandingMemberContext(wrapped)).toBe('你是谁');
    expect(userQuery({
      role: 'user',
      content: [{ type: 'text', text: `<timestamp>Thu</timestamp>\n<user_query>\n${wrapped}\n</user_query>` }],
    })).toEqual({ text: '你是谁' });
  });

  it('protects uncreated .cursor/** and leaf symlinks across symlinked home spellings', () => {
    const root = makeTemp('riffet-cursor-symlink-');
    const realHome = join(root, 'data00-home');
    const linkedHome = join(root, 'home-link');
    const realMember = join(realHome, 'members', 'analyst');
    const linkedMember = join(linkedHome, 'members', 'analyst');
    mkdirSync(join(realMember, 'memory'), { recursive: true });
    writeFileSync(join(realMember, 'AGENTS.md'), 'PROTECTED_AGENTS');
    symlinkSync(realHome, linkedHome);

    const launch: AgentStandingLaunch = {
      systemPromptFile: join(linkedHome, 'sys.md'),
      memoryDir: join(linkedMember, 'memory'),
      mcpConfigFiles: [],
      pluginDirs: [],
      protectedFiles: [join(linkedMember, 'AGENTS.md')],
      compactAtTokens: 200_000,
      instructionFiles: [join(linkedMember, 'AGENTS.md')],
      skillsDir: join(linkedMember, 'skills'),
    };

    // Uncreated `.cursor/**` directory resolves through the symlinked home ancestor on both sides.
    expect(existsSync(join(realMember, '.cursor'))).toBe(false);
    expect(standingProtectsPath(join(realMember, '.cursor', 'rules', 'inject.mdc'), launch, linkedMember)).toBe(true);
    expect(standingProtectsPath(join(linkedMember, '.cursor', 'rules', 'inject.mdc'), launch, realMember)).toBe(true);
    expect(evaluateStandingToolUse('Write', { file_path: join(realMember, '.cursor', 'hooks.json') }, launch, linkedMember, false).allowed).toBe(false);

    // Leaf symlinks inside writable memory/ targeting protected files or uncreated .cursor/** are blocked.
    const existingLeafLink = join(realMember, 'memory', 'alias-agents.md');
    symlinkSync(join(realMember, 'AGENTS.md'), existingLeafLink);
    expect(standingProtectsPath(existingLeafLink, launch, linkedMember)).toBe(true);
    expect(standingProtectsPath(join(linkedMember, 'memory', 'alias-agents.md'), launch, realMember)).toBe(true);
    expect(evaluateStandingToolUse('Write', { file_path: join(linkedMember, 'memory', 'alias-agents.md') }, launch, linkedMember, false).allowed).toBe(false);
    const shared = { ...launch, hiddenPaths: [join(linkedMember, 'AGENTS.md')] };
    expect(evaluateStandingToolUse('Read', { file_path: existingLeafLink }, shared, linkedMember, false).allowed).toBe(false);
    expect(evaluateStandingToolUse('Read', { file_path: existingLeafLink }, launch, linkedMember, false).allowed).toBe(true);

    const danglingLeafLink = join(realMember, 'memory', 'alias-cursor-rule.mdc');
    symlinkSync(join(realMember, '.cursor', 'rules', 'evil.mdc'), danglingLeafLink);
    expect(standingProtectsPath(danglingLeafLink, launch, linkedMember)).toBe(true);
    expect(evaluateStandingToolUse('Write', { file_path: danglingLeafLink }, launch, linkedMember, false).allowed).toBe(false);

    // Ordinary writable files in memory/ remain allowed under either spelling.
    expect(standingProtectsPath(join(realMember, 'memory', 'notes.md'), launch, linkedMember)).toBe(false);
    expect(standingProtectsPath(join(linkedMember, 'memory', 'notes.md'), launch, realMember)).toBe(false);
  });
});
