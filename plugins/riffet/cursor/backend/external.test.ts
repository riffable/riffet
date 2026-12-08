import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfile } from '@riffet/plugin-api/experimental/agent';
import { cursorLaunchProfileOf } from '../cli-driver.js';
import type { ChatMessage } from '../native/chat-store.js';
import { FakeHost } from '../testing/fake-host.js';
import {
  CursorExternalSessions,
  cursorHoldersFromProcesses,
  parsePsOutput,
  resolveHashCwdFromText,
} from './external.js';

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}
const protoBytes = (number: number, payload: Uint8Array) => Buffer.from([...varint(number * 8 + 2), ...varint(payload.length), ...payload]);
const md5 = (value: string) => createHash('md5').update(value).digest('hex');

function writeStoreDb(configDir: string, cwd: string, chatId: string, messages: ChatMessage[], meta: Record<string, unknown> = {}): string {
  const dir = join(configDir, 'chats', md5(cwd), chatId);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'store.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);');
  const put = (data: Buffer) => {
    const id = createHash('sha256').update(data).digest('hex');
    db.prepare('INSERT OR IGNORE INTO blobs VALUES (?, ?)').run(id, data);
    return id;
  };
  let rootId: string | undefined;
  if (messages.length || meta.forceEmptyRoot) {
    const root = Buffer.concat(messages.map(message => protoBytes(1, Buffer.from(put(Buffer.from(JSON.stringify(message))), 'hex'))));
    rootId = put(root);
  }
  const { forceEmptyRoot: _unused, ...restMeta } = meta;
  const payload = {
    agentId: chatId,
    ...(rootId ? { latestRootBlobId: rootId } : {}),
    name: 'New Agent',
    createdAt: 1_750_000_000_000,
    ...restMeta,
  };
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify(payload)).toString('hex'));
  db.close();
  return dbPath;
}

const queryText = (prompt: string, extras = '') => `${extras}<user_query>\n${prompt}\n</user_query>`;

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cursor-external-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('CursorExternalSessions', () => {
  it('scans chats, resolves cwd from known projects and verified blob metadata, and filters subagents and empty chats', async () => {
    const root = makeTempDir();
    const configDir = join(root, 'cursor-config');
    const knownCwd = join(root, 'known-repo');
    const unknownCwd = join(root, 'discovered-repo');
    const unresolvableCwd = join(root, 'unresolvable-repo');
    mkdirSync(knownCwd, { recursive: true });
    mkdirSync(unknownCwd, { recursive: true });

    // 1. Real conversation in a known Riffet project (uses custom title + clipped prompt preview + git branch)
    writeStoreDb(configDir, knownCwd, 'chat-known', [
      {
        role: 'user',
        content: queryText(
          'Fix the flaky reconnect loop in websocket handler',
          '<git_status>\n## feat/reconnect...origin/feat/reconnect\n</git_status>\n',
        ),
      },
      { role: 'assistant', content: 'Checking the reconnect state machine.' },
    ], { name: 'Reconnect Loop Fix', createdAt: 1_750_000_100_000 });

    // 2. Real conversation in a directory NOT registered as a Riffet project yet, discovered via MD5-verified Workspace Path
    writeStoreDb(configDir, unknownCwd, 'chat-discovered', [
      {
        role: 'user',
        content: `<user_info>\nWorkspace Path: ${unknownCwd}\n\nIs directory a git repo: Yes\n</user_info>\n` + queryText('Audit external session scanning'),
      },
    ], { name: 'New Agent', createdAt: 1_750_000_200_000 });

    // 3. Subagent conversation — must be excluded
    writeStoreDb(configDir, knownCwd, 'chat-subagent', [
      { role: 'user', content: queryText('Explore codebase') },
    ], { name: 'Explore', subagentInfo: { subagentType: 'explore', parentChatId: 'chat-known' } });

    // 4. Prewarmed / empty conversation — must be excluded
    writeStoreDb(configDir, knownCwd, 'chat-empty', [], { name: 'New Agent' });
    writeStoreDb(configDir, knownCwd, 'chat-empty-root', [], { name: 'New Agent', forceEmptyRoot: true });

    // 5. Directory with no known project and a bogus Workspace Path that fails MD5 verification — must be skipped
    writeStoreDb(configDir, unresolvableCwd, 'chat-unverified', [
      { role: 'user', content: '<user_info>\nWorkspace Path: /some/wrong/path\n</user_info>\n' + queryText('Should not guess wrong cwd') },
    ], { name: 'Wrong Path Chat' });

    const host = new FakeHost();
    host.projects.set('proj-1', { id: 'proj-1', name: 'known-repo', cwd: knownCwd });
    const launch = cursorLaunchProfileOf({ executable: 'cursor-agent', configDir });
    const scanner = new CursorExternalSessions();

    const all = await scanner.list(host, launch);
    expect(all.map(item => item.nativeSessionId).sort()).toEqual(['chat-discovered', 'chat-known']);

    const known = all.find(item => item.nativeSessionId === 'chat-known')!;
    expect(known).toMatchObject({
      cwd: knownCwd,
      title: 'Reconnect Loop Fix',
      preview: 'Fix the flaky reconnect loop in websocket handler',
      gitBranch: 'feat/reconnect',
      source: 'cli',
    });

    const discovered = all.find(item => item.nativeSessionId === 'chat-discovered')!;
    expect(discovered).toMatchObject({
      cwd: unknownCwd,
      title: 'Audit external session scanning',
      source: 'cli',
    });
    expect(discovered.preview).toBeUndefined();

    // Respects `limit` and returns newest-first
    const limited = await scanner.list(host, launch, { limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.updatedAt).toBe(all[0]!.updatedAt);
  });

  it('verifies MD5 match when extracting Workspace Path from JSON-escaped text', () => {
    const target = '/Users/dev/project-alpha';
    const hash = md5(target);
    const jsonEscaped = String.raw`{"content":"Workspace Path: /Users/dev/project-alpha\n\nIs directory a git repo: Yes"}`;
    expect(resolveHashCwdFromText(jsonEscaped, hash)).toBe(target);
    expect(resolveHashCwdFromText(jsonEscaped, md5('/Users/dev/other'))).toBeUndefined();
  });

  it('matches live cursor-agent --resume processes and distinguishes Riffet panes from external terminals', () => {
    const ps = parsePsOutput([
      '  100     1 /opt/homebrew/bin/tmux',
      '  200   100 -zsh',
      '  201   200 /usr/local/bin/node /Users/me/.local/share/cursor-agent/versions/1.0/index.js --resume chat-ours',
      '  300     1 /Applications/iTerm.app/Contents/MacOS/iTerm2',
      '  301   300 cursor-agent --resume=chat-external',
      '  400   300 claude --resume chat-claude',
    ].join('\n'));

    const holders = cursorHoldersFromProcesses(ps, new Set([200]), 'cursor-agent');
    expect(holders.get('chat-ours')).toEqual({ pid: 201, ours: true });
    expect(holders.get('chat-external')).toEqual({ pid: 301, ours: false });
    expect(holders.has('chat-claude')).toBe(false);
  });

  it('builds resumeCommand without leaking secrets and prepares terminalLaunch only when store.db exists', async () => {
    const root = makeTempDir();
    const configDir = join(root, 'gateway-config');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    writeStoreDb(configDir, cwd, 'chat-1', [{ role: 'user', content: queryText('hello') }]);

    const scanner = new CursorExternalSessions();
    const profile: AgentProfile = {
      id: 'gw',
      name: 'Gateway',
      isDefault: false,
      config: {
        executable: 'cursor-agent',
        configDir,
        apiEndpoint: 'https://gw.example.com',
        agentEndpoint: 'https://agent.example.com',
        apiKey: 'secret-token-value',
      },
    };
    const launch = cursorLaunchProfileOf(profile.config);
    const session = { id: 's-1', projectId: 'p-1', title: 'Test', mode: 'agent', state: 'idle' as const, nativeSessionId: 'chat-1' };
    const project = { id: 'p-1', name: 'repo', cwd };

    // A cursor-agent on this machine's PATH may run Grok Build and resolve elsewhere.
    vi.stubEnv('PATH', join(root, 'bin'));
    vi.stubEnv('HOME', root);
    const cmd = scanner.resumeCommand(launch, session, profile);
    vi.unstubAllEnvs();
    expect(cmd.argv).toEqual([
      'cursor-agent',
      '--endpoint', 'https://gw.example.com',
      '--agent-endpoint', 'https://agent.example.com',
      '--resume', 'chat-1',
    ]);
    expect(cmd.env).toEqual({ CURSOR_CONFIG_DIR: configDir });
    expect(cmd.credentialsOmitted).toBe(true);
    expect(JSON.stringify(cmd)).not.toContain('secret-token-value');

    const term = await scanner.terminalLaunch(launch, session, project);
    expect(term.spec.cwd).toBe(cwd);
    expect(term.spec.args).toContain('--resume');
    expect(term.spec.args).toContain('chat-1');
    expect(term.spec.args.join(' ')).not.toContain('secret-token-value');
    expect(term.spec.secretEnv?.CURSOR_API_KEY).toBe('secret-token-value');

    await expect(scanner.terminalLaunch(launch, { ...session, nativeSessionId: 'missing-chat' }, project))
      .rejects.toThrow(/could not be found/);
  });
});
