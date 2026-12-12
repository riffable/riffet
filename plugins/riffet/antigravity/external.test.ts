import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentHost, AgentProfile } from '@riffet/plugin-api/experimental/agent';
import { canonicalPathSync } from '@riffet/plugin-api/kit';
import { AntigravityExternalSessions, agyHoldersFromProcesses, parsePsOutput } from './external.js';

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value > 0x7f) { bytes.push((value & 0x7f) | 0x80); value = Math.floor(value / 128); }
  bytes.push(value);
  return bytes;
}
const bytesField = (field: number, payload: Uint8Array) => Buffer.from([...varint(field * 8 + 2), ...varint(payload.length), ...payload]);
const intField = (field: number, value: number) => Buffer.from([...varint(field * 8), ...varint(value)]);
const strField = (field: number, value: string) => bytesField(field, Buffer.from(value, 'utf8'));

function writeAgyConversation(sourceDir: string, options: {
  id: string;
  workspaces: Array<{ cwd: string; gitRoot?: string; branch?: string }>;
  prompt?: string;
  parentConversationId?: string;
  createdSeconds?: number;
}) {
  const dir = join(sourceDir, 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${options.id}.db`));
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run('11111111-1111-4111-8111-111111111111', options.id);

  const metaParts: Buffer[] = [];
  for (const ws of options.workspaces) {
    metaParts.push(bytesField(1, Buffer.concat([
      strField(1, pathToFileURL(ws.cwd).href),
      ...(ws.gitRoot ? [strField(2, pathToFileURL(ws.gitRoot).href)] : []),
      ...(ws.branch ? [strField(4, ws.branch)] : []),
    ])));
  }
  if (options.createdSeconds) {
    metaParts.push(bytesField(2, intField(1, options.createdSeconds)));
  }
  if (options.parentConversationId) {
    metaParts.push(strField(5, options.parentConversationId));
  }
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.concat(metaParts));

  if (options.prompt) {
    const stepPayload = bytesField(19, strField(2, options.prompt));
    db.prepare('INSERT INTO steps VALUES (0, 14, ?)').run(stepPayload);
  }
  db.close();
}

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-external-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stubHost = () => ({
  view: { terminals: () => [] },
  terminals: { panePid: async () => undefined },
  modelSources: { resolve: async () => undefined },
  error: (code: string, message: string) => new Error(`${code}: ${message}`),
}) as unknown as AgentHost;

describe('AntigravityExternalSessions', () => {
  it('scans conversations, prefers real workspace over Riffet bridge, and skips subagents and empty chats', async () => {
    const root = makeTempDir();
    const sourceDir = join(root, 'gemini');
    const repo = join(root, 'my-repo');
    const bridge = join(root, 'plugin-data', 'riffet.antigravity', 'sessions', 'abc', 'workspace');
    mkdirSync(repo, { recursive: true });

    const mainId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const emptyId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    writeAgyConversation(sourceDir, {
      id: mainId,
      workspaces: [{ cwd: bridge }, { cwd: repo, gitRoot: repo, branch: 'feat/agy' }],
      prompt: 'Investigate startup latency',
      createdSeconds: 1_750_000_000,
    });
    writeAgyConversation(sourceDir, {
      id: subId,
      workspaces: [{ cwd: repo }],
      prompt: 'Subagent task',
      parentConversationId: mainId,
    });
    writeAgyConversation(sourceDir, {
      id: emptyId,
      workspaces: [{ cwd: repo }],
    });

    const scanner = new AntigravityExternalSessions();
    const profile: AgentProfile = { id: 'default', name: 'Antigravity', isDefault: true, config: { sourceDir } };
    const found = await scanner.list(stubHost(), profile);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      nativeSessionId: mainId,
      cwd: repo,
      title: 'Investigate startup latency',
      gitBranch: 'feat/agy',
      source: 'cli',
    });
  });

  it('matches live agy --conversation / --resume processes and distinguishes Riffet panes', () => {
    const idOurs = '11111111-1111-4111-8111-111111111111';
    const idExt = '22222222-2222-4222-8222-222222222222';
    const ps = parsePsOutput([
      `  200   100 -zsh`,
      `  201   200 /usr/local/bin/agy --conversation ${idOurs}`,
      `  301   300 agy --resume=${idExt}`,
    ].join('\n'));
    const holders = agyHoldersFromProcesses(ps, new Set([200]), 'agy');
    expect(holders.get(idOurs)).toEqual({ pid: 201, ours: true });
    expect(holders.get(idExt)).toEqual({ pid: 301, ours: false });
  });

  it('builds resumeCommand without secrets and prepares terminalLaunch when db exists', async () => {
    const root = makeTempDir();
    const sourceDir = join(root, 'gemini');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    writeAgyConversation(sourceDir, { id, workspaces: [{ cwd }], prompt: 'hi' });

    const scanner = new AntigravityExternalSessions();
    const profile: AgentProfile = {
      id: 'gw',
      name: 'AGY',
      isDefault: false,
      config: {
        executable: 'agy',
        sourceDir,
        apiEndpoint: 'https://gemini.example.com',
        apiKey: 'secret-gemini-key',
      },
    };
    const session = { id: 's1', projectId: 'p1', title: 'Test', mode: 'agent', state: 'idle' as const, nativeSessionId: id };
    const cmd = scanner.resumeCommand(session, profile);
    expect(cmd.argv).toEqual(['agy', `--gemini_dir=${canonicalPathSync(sourceDir)}`, '--conversation', id]);
    expect(cmd.env).toEqual({ GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.com' });
    expect(cmd.credentialsOmitted).toBe(true);
    expect(JSON.stringify(cmd)).not.toContain('secret-gemini-key');

    const term = await scanner.terminalLaunch(stubHost(), { session, project: { id: 'p1', name: 'repo', cwd }, profile });
    expect(term.spec.args).toContain('--conversation');
    expect(term.spec.args).toContain(id);
    expect(term.spec.secretEnv?.GEMINI_API_KEY).toBe('secret-gemini-key');
    expect(term.spec.args.join(' ')).not.toContain('secret-gemini-key');

    await expect(scanner.terminalLaunch(stubHost(), {
      session: { ...session, nativeSessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
      project: { id: 'p1', name: 'repo', cwd },
      profile,
    })).rejects.toThrow(/could not be found/);
  });
});
