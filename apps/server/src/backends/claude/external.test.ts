import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { processStarts } from '../shared/process-identity.js';
import { claudeHolders, scanClaudeSessions } from './external.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const user = (text: string, entrypoint = 'cli') => ({ type: 'user', cwd: '/work/a', gitBranch: 'main', entrypoint, message: { role: 'user', content: text } });

it('lists interactive sessions with the last rename as title and skips subagents, empty and sdk runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-external-'));
  roots.push(root);
  const project = join(root, 'projects', '-work-a');
  mkdirSync(join(project, ID(1), 'subagents'), { recursive: true });
  const write = (file: string, rows: unknown[]) => writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  write(join(project, `${ID(1)}.jsonl`), [user('fix the build'), { type: 'ai-title', aiTitle: 'Build fix' }, { type: 'custom-title', customTitle: 'Old' }, 'torn', { type: 'custom-title', customTitle: 'Renamed' }]);
  write(join(project, ID(1), 'subagents', `${ID(9)}.jsonl`), [user('subagent prompt')]);
  write(join(project, `${ID(2)}.jsonl`), [{ type: 'user', cwd: '/work/a', isMeta: true, message: { content: 'Caveat: x' } }]);
  write(join(project, `${ID(3)}.jsonl`), [user('print mode', 'sdk-cli')]);

  const options = { limit: 10, signal: new AbortController().signal };
  const interactive = await scanClaudeSessions(root, { ...options, includeNonInteractive: false });
  expect(interactive.map(entry => [entry.nativeSessionId, entry.title, entry.preview, entry.source])).toEqual([[ID(1), 'Renamed', 'fix the build', 'cli']]);
  const all = await scanClaudeSessions(root, { ...options, includeNonInteractive: true });
  expect(all.map(entry => entry.nativeSessionId).sort()).toEqual([ID(1), ID(3)]);
});

it('attributes ownership via managed terminal process tree + procStart and keeps legacy cw- tmux fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-external-holders-'));
  roots.push(root);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });

  // Spawn a real child under the current process so we test root -> descendant attribution and OS procStart matching.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const childPid = child.pid!;
    const starts = await processStarts([process.pid, childPid]);
    const childStart = starts?.get(childPid);
    const selfStart = starts?.get(process.pid);

    // 1. Owned via descendant tree (no tmux field, simulating riffet-mux host).
    writeFileSync(join(sessionsDir, '1.json'), JSON.stringify({
      pid: childPid,
      sessionId: ID(10),
      status: 'busy',
      ...(childStart ? { procStart: childStart } : {}),
    }));
    // 2. Stale recycled PID whose procStart does not match.
    writeFileSync(join(sessionsDir, '2.json'), JSON.stringify({
      pid: childPid,
      sessionId: ID(11),
      status: 'idle',
      procStart: 'Mon Jan 01 00:00:00 2001',
    }));
    // 3. Legacy tmux cw- session match.
    writeFileSync(join(sessionsDir, '3.json'), JSON.stringify({
      pid: process.pid,
      sessionId: ID(12),
      status: 'idle',
      tmux: 'cw-0123456789abcdef0123:0.0',
      ...(selfStart ? { procStart: selfStart } : {}),
    }));

    const ownedHolders = await claudeHolders(root, {
      fresh: true,
      paneProcesses: async () => ({ panes: [{ terminalId: 'term-1', pid: process.pid }] }),
    });
    expect(ownedHolders.get(ID(10))).toMatchObject({ pid: childPid, status: 'busy', ours: true });
    expect(ownedHolders.get(ID(11))).toBeUndefined();
    expect(ownedHolders.get(ID(12))).toMatchObject({ pid: process.pid, status: 'idle', ours: true });

    // Without our terminal PID in paneProcesses, both holders are external (ours absent; legacy cw- tmux matching was removed in P4).
    const externalHolders = await claudeHolders(root, {
      fresh: true,
      paneProcesses: async () => ({ panes: [] }),
    });
    expect(externalHolders.get(ID(10))).toEqual({ pid: childPid, status: 'busy' });
    expect(externalHolders.get(ID(12))).toEqual({ pid: process.pid, status: 'idle' });
  } finally {
    child.kill('SIGKILL');
  }
});
