import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOOK_SCRIPT, TurnLog, installHookScript, readHookDrops } from './bridge.js';
import { attach, drain, type Hub } from './runtime.js';
import { userRowNativeId } from './turns.js';

const run = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const temp = async () => { const dir = await mkdtemp(join(tmpdir(), 'grok-bridge-')); dirs.push(dir); return dir; };

const NONCE = 'a'.repeat(48);
const SID = '7f3c2a10-1111-4222-8333-444455556666';

function runHook(script: string, env: NodeJS.ProcessEnv, payload: unknown): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { env }, (error, stdout) => (error ? reject(error) : resolve({ stdout })));
    child.stdin!.end(JSON.stringify(payload));
  });
}

describe('hook script', () => {
  it('is inert outside Riffet and drops a payload inside it, without output', async () => {
    const root = await temp();
    const script = await installHookScript(root);
    expect(await readFile(script, 'utf8')).toBe(HOOK_SCRIPT);
    const dir = join(root, 'drops');
    await mkdir(dir);
    const payload = { hook_event_name: 'UserPromptSubmit', sessionId: SID, promptId: 'p1', prompt: 'hello', toolInput: { secret: 'x' } };
    expect((await runHook(script, { PATH: process.env.PATH }, payload)).stdout).toBe('');
    expect(await readdir(dir)).toEqual([]);
    expect((await runHook(script, { RIFFET_GROK_BRIDGE: dir, RIFFET_GROK_NONCE: NONCE }, payload)).stdout).toBe('');
    const [name] = await readdir(dir);
    const drop = JSON.parse(await readFile(join(dir, name!), 'utf8'));
    expect(drop).toMatchObject({ nonce: NONCE, payload: { event: 'UserPromptSubmit', sessionId: SID, promptId: 'p1', prompt: 'hello' } });
    expect(JSON.stringify(drop)).not.toContain('secret');
  });
});

describe('hook drops', () => {
  const drop = (event: string, extra: Record<string, unknown>, nonce = NONCE, at = Date.now()) =>
    JSON.stringify({ at, nonce, payload: { event, sessionId: SID, ...extra } });

  it('filters by nonce and session, and orders by time', async () => {
    const dir = await temp();
    await writeFile(join(dir, '1.json'), drop('Stop', { promptId: 'p1' }, NONCE, 20));
    await writeFile(join(dir, '2.json'), drop('UserPromptSubmit', { promptId: 'p1' }, NONCE, 10));
    await writeFile(join(dir, '3.json'), drop('Stop', { promptId: 'p9' }, 'b'.repeat(48), 30));
    await writeFile(join(dir, '4.json'), JSON.stringify({ at: 40, nonce: NONCE, payload: { event: 'Stop', sessionId: 'other', promptId: 'sub' } }));
    const batch = await readHookDrops(dir, NONCE, SID);
    expect(batch.events.map(event => `${event.kind}:${event.promptId}`)).toEqual(['UserPromptSubmit:p1', 'Stop:p1']);
    await batch.settle();
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('turn outcomes and receipts', () => {
  async function harness() {
    const root = await temp();
    const dir = join(root, 'sessions', 's1', 'hooks');
    await mkdir(dir, { recursive: true });
    const emitted: Array<Record<string, any>> = [];
    const wake = vi.fn();
    const host = {
      view: { session: () => ({ id: 's1', nativeSessionId: SID, terminalId: 't1' }), terminal: () => ({ state: 'running' }) },
      runs: { find: async () => [{ id: 'run1', commandId: 'c1', renderedText: 'hello\r\n\tworld  ' }, { id: 'run2', commandId: 'c2', renderedText: 'other' }] },
      emitEvent: (_id: string, event: Record<string, any>) => emitted.push(event),
      emit: () => {},
      transcript: { wake, endTurn: async () => {} },
      terminals: { get: async () => ({ state: 'running' }), screen: async () => undefined },
    };
    await mkdir(join(root, 'sessions', 's1'), { recursive: true });
    await writeFile(join(root, 'sessions', 's1', 'launch.json'), JSON.stringify({ terminalId: 't1', epoch: 1, nonce: NONCE, marker: 'm', nativeSessionId: SID, home: root, dropDir: dir, startedAt: 0 }));
    const hub: Hub = { stateDir: root, closed: false, runtimes: new Map(), attaching: new Map(), opening: new Map(), logs: new Map(), watchers: new Map() };
    const runtime = (await attach(hub, host as never, 's1'))!;
    const put = (name: string, event: string, extra: Record<string, unknown>) =>
      writeFile(join(dir, `${name}.json`), JSON.stringify({ at: Date.now(), nonce: NONCE, payload: { event, sessionId: SID, ...extra } }));
    return { hub, runtime, emitted, wake, put, root };
  }

  it('matches the run by text, records outcomes and ignores the shutdown Stop', async () => {
    const { hub, runtime, emitted, wake, put, root } = await harness();
    clearTimeout(runtime.timer);
    await put('1', 'UserPromptSubmit', { promptId: 'p1', prompt: 'hello\n    world' });
    await drain(hub, runtime);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: 'native_input_receipt', nativeId: userRowNativeId('p1'), nativeTurnId: 'p1', runId: 'run1', data: { commandId: 'c1' } });
    expect(runtime.log.isOpen(SID, 'p1')).toBe(true);
    await put('2', 'Stop', { reason: 'shutdown' });
    await drain(hub, runtime);
    expect(runtime.log.isOpen(SID, 'p1')).toBe(true);
    await put('3', 'StopCancelled', { promptId: 'p1' });
    await drain(hub, runtime);
    expect(runtime.log.outcome(SID, 'p1')).toMatchObject({ end: 'cancelled', promptId: 'p1' });
    expect(wake).toHaveBeenCalled();
    await put('4', 'UserPromptSubmit', { promptId: 'p2', prompt: 'other' });
    await put('5', 'StopFailure', { promptId: 'p2', error: 'authentication_failed', errorDetails: '401' });
    await drain(hub, runtime);
    expect(runtime.log.outcome(SID, 'p2')).toMatchObject({ end: 'failed', error: 'authentication_failed: 401' });
    // Durable: a new server reads the same outcomes back.
    expect(new TurnLog(join(root, 'sessions', 's1', 'turns.jsonl')).outcome(SID, 'p1')?.end).toBe('cancelled');
  });

  it('attaches saved launches across symlinked stateDir and dropDir spellings', async () => {
    const root = await temp();
    const realHome = join(root, 'data00-home');
    const linkedHome = join(root, 'home-link');
    const realState = join(realHome, 'state');
    const linkedState = join(linkedHome, 'state');
    await mkdir(join(realState, 'sessions', 's1', 'hooks'), { recursive: true });
    await symlink(realHome, linkedHome);
    await writeFile(join(realState, 'sessions', 's1', 'launch.json'), JSON.stringify({
      terminalId: 't1',
      epoch: 1,
      nonce: NONCE,
      marker: 'm',
      nativeSessionId: SID,
      home: linkedState,
      dropDir: join(linkedState, 'sessions', 's1', 'hooks'),
      startedAt: 0,
    }));
    const host = {
      view: { session: () => ({ id: 's1', nativeSessionId: SID, terminalId: 't1' }), terminal: () => ({ state: 'running' }) },
      runs: { find: async () => [] },
      emitEvent: () => {},
      emit: () => {},
      transcript: { wake: () => {}, endTurn: async () => {} },
      terminals: { get: async () => ({ state: 'running', epoch: 1 }), screen: async () => undefined },
    };
    const hub: Hub = { stateDir: realState, closed: false, runtimes: new Map(), attaching: new Map(), opening: new Map(), logs: new Map(), watchers: new Map() };
    const runtime = await attach(hub, host as never, 's1');
    expect(runtime).toBeDefined();
    clearTimeout(runtime!.timer);
  });
});
