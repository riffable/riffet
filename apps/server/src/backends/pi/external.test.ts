import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendProfileConfig } from '../types.js';
import { PiExternalSessions, parsePsOutput, piHoldersFromProcesses, scanPiProcesses } from './external.js';

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-external-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePiJsonl(agentDir: string, dirName: string, fileName: string, lines: unknown[]): string {
  const dir = join(agentDir, 'sessions', dirName);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, fileName);
  writeFileSync(filePath, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  return filePath;
}

describe('PiExternalSessions', () => {
  it('scans JSONL session files, prefers session_info name over first prompt, and skips empty sessions', async () => {
    const root = makeTempDir();
    const agentDir = join(root, 'pi-agent');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });

    writePiJsonl(agentDir, '--repo--', '2026-11-01T00-00-00-000Z_pi-named.jsonl', [
      { type: 'session', version: 3, id: 'pi-named', timestamp: '2026-11-01T00:00:00.000Z', cwd },
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: 'Refactor the parser' }] } },
      { type: 'session_info', id: 'i1', name: 'Parser Cleanup' },
    ]);

    writePiJsonl(agentDir, '--repo--', '2026-11-01T00-01-00-000Z_pi-prompt.jsonl', [
      { type: 'session', version: 3, id: 'pi-prompt', timestamp: '2026-11-01T00:01:00.000Z', cwd },
      { type: 'message', id: 'm1', message: { role: 'user', content: 'Add retry backoff' } },
    ]);

    writePiJsonl(agentDir, '--repo--', '2026-11-01T00-02-00-000Z_pi-empty.jsonl', [
      { type: 'session', version: 3, id: 'pi-empty', timestamp: '2026-11-01T00:02:00.000Z', cwd },
      { type: 'model_change', id: 'm0', provider: 'anthropic', modelId: 'claude' },
    ]);

    const scanner = new PiExternalSessions();
    const profile: NativeBackendProfileConfig = { id: 'local', backendId: 'pi', name: 'pi', isDefault: true, config: { configDir: agentDir } };
    const found = await scanner.list(profile, new Set(), { includeNonInteractive: false, limit: 50, signal: new AbortController().signal });
    expect(found.map(item => item.nativeSessionId).sort()).toEqual(['pi-named', 'pi-prompt']);

    const named = found.find(item => item.nativeSessionId === 'pi-named')!;
    expect(named).toMatchObject({ cwd, title: 'Parser Cleanup', preview: 'Refactor the parser', source: 'cli' });

    const prompted = found.find(item => item.nativeSessionId === 'pi-prompt')!;
    expect(prompted).toMatchObject({ cwd, title: 'Add retry backoff', source: 'cli' });
    expect(prompted.preview).toBeUndefined();
  });

  it('matches live pi --session / --session-id processes and distinguishes Riffet RPC children', () => {
    const ps = parsePsOutput([
      '  500   100 node /usr/local/bin/pi --mode rpc --session /tmp/2026_pi-ours.jsonl',
      '  600   300 pi --session pi-ext',
      '  700   300 pi --session-id=pi-ext2',
    ].join('\n'));
    const holders = piHoldersFromProcesses(ps, new Set([500]), 'pi');
    expect(holders.get('pi-ours')).toEqual({ pid: 500, ours: true });
    expect(holders.get('pi-ext')).toEqual({ pid: 600, ours: false });
    expect(holders.get('pi-ext2')).toEqual({ pid: 700, ours: false });
  });

  it('builds resumeCommand and terminalLaunch cleanly', async () => {
    const root = makeTempDir();
    const agentDir = join(root, 'pi-agent');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    const file = writePiJsonl(agentDir, '--repo--', '2026-11-01T00-00-00-000Z_pi-1.jsonl', [
      { type: 'session', version: 3, id: 'pi-1', timestamp: '2026-11-01T00:00:00.000Z', cwd },
      { type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } },
    ]);

    const scanner = new PiExternalSessions();
    const profile: NativeBackendProfileConfig = {
      id: 'local',
      backendId: 'pi',
      name: 'pi',
      isDefault: true,
      config: { executable: 'pi', configDir: agentDir, apiKey: 'secret-pi-key' },
    };
    const session = { id: 's1', projectId: 'p1', kind: 'native', backendId: 'pi', mode: 'agent', state: 'idle', nativeSessionId: 'pi-1' } as Session;
    const project = { id: 'p1', name: 'repo', cwd } as Project;

    const cmd = scanner.resumeCommand(session, profile);
    expect(cmd.argv).toEqual(['pi', '--session', 'pi-1']);
    expect(cmd.env).toEqual({ PI_CODING_AGENT_DIR: agentDir });
    expect(cmd.credentialsOmitted).toBe(true);
    expect(JSON.stringify(cmd)).not.toContain('secret-pi-key');

    const term = await scanner.terminalLaunch(session, project, profile);
    expect(term.spec.cwd).toBe(cwd);
    expect(term.spec.args).toContain('--session');
    expect(term.spec.args).toContain(file);
  });

  it.skipIf(process.platform === 'win32')('discovers live pi processes via scanPiProcesses and preserves ancestry for ownPids', async () => {
    const root = makeTempDir();
    const fakePi = join(root, 'pi');
    writeFileSync(fakePi, 'setInterval(() => {}, 1000);\n', 'utf8');
    const sessionId = 'pi-native-scan-test';
    const child = spawn(process.execPath, [fakePi, '--session', sessionId], { stdio: 'ignore' });
    try {
      expect(child.pid).toBeGreaterThan(0);
      const processes = await scanPiProcesses(fakePi);
      expect(processes.some(entry => entry.pid === child.pid)).toBe(true);
      const holdersAsExternal = piHoldersFromProcesses(processes, new Set(), fakePi);
      expect(holdersAsExternal.get(sessionId)).toEqual({ pid: child.pid, ours: false });
      const holdersAsOurs = piHoldersFromProcesses(processes, new Set([process.pid]), fakePi);
      expect(holdersAsOurs.get(sessionId)).toEqual({ pid: child.pid, ours: true });
    } finally {
      child.kill('SIGKILL');
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); });
    }
  });
});
