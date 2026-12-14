import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, surfaceFrameFromString, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { HOOK_SCRIPT, TurnLog, installHookScript, readHookDrops } from './bridge.js';
import { attach, detach, drain, requestInterrupt, type Hub } from './runtime.js';
import { send } from './send.js';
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

  it('wakes polling via watchSurface, reports surface drift, and unsubscribes on detach', async () => {
    const root = await temp();
    const dir = join(root, 'sessions', 's1', 'hooks');
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, 'sessions', 's1', 'launch.json'), JSON.stringify({
      terminalId: 't1', epoch: 1, nonce: NONCE, marker: 'm', nativeSessionId: SID, home: root, dropDir: dir, startedAt: 0,
    }));
    const idle = '  ╭──╮\n  │ ❯                      │\n  ╰── claude-opus-5-5 ─╯\n\n  Shift+Tab:mode  │  Ctrl+x:shortcuts      [unified]';
    let screen = idle;
    let paneInMode = false;
    let capturedAt = 10_000;
    let frameId = 0;
    const listeners = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
    const unwatchSpy = vi.fn();
    const reportSurfaceDrift = vi.fn();
    const mkFrame = () => surfaceFrameFromString(screen, {
      styleAvailable: false, terminalId: 't1', paneId: '%1', epoch: 1, frameId: ++frameId, capturedAt, paneInMode,
    });
    const host = {
      view: { session: () => ({ id: 's1', nativeSessionId: SID, terminalId: 't1' }), terminal: () => ({ state: 'running' }) },
      runs: { find: async () => [] },
      emitEvent: () => {},
      emit: () => {},
      reportSurfaceDrift,
      transcript: { wake: () => {}, endTurn: async () => {} },
      terminals: {
        get: async () => ({ id: 't1', state: 'running', epoch: 1 }),
        screen: async () => screen,
        surfaceFrame: async () => mkFrame(),
        watchSurface: (_id: string, listener: (frame: TerminalSurfaceFrame, reason?: string) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); unwatchSpy(); };
        },
      },
    };
    const hub: Hub = { stateDir: root, closed: false, runtimes: new Map(), attaching: new Map(), opening: new Map(), logs: new Map(), watchers: new Map() };
    const runtime = (await attach(hub, host as never, 's1'))!;
    expect(runtime.status.phase).toBe('idle');
    expect(listeners.size).toBe(1);

    // Push a surface event: poll wakes immediately without waiting for idlePollMs, then escalates drift after 8s.
    paneInMode = true;
    for (const listener of listeners) listener(mkFrame(), 'quiet');
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(reportSurfaceDrift).not.toHaveBeenCalled();

    capturedAt += 8_000;
    for (const listener of listeners) listener(mkFrame(), 'quiet');
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(reportSurfaceDrift).toHaveBeenCalledTimes(1);
    expect(runtime.status).toMatchObject({ phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } });

    detach(hub, 's1');
    expect(unwatchSpy).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('stages, withdraws partial pastes without C-c, and submits via stageAndSubmitComposer with watchSurface wake', async () => {
    const root = await temp();
    const dir = join(root, 'sessions', 's1', 'hooks');
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, 'sessions', 's1', 'launch.json'), JSON.stringify({
      terminalId: 't1', epoch: 1, nonce: NONCE, marker: 'm', nativeSessionId: SID, home: root, dropDir: dir, startedAt: 0,
    }));
    const frameOf = (draft: string, frameId: number) => surfaceFrameFromString(
      `  ╭────────────────────────╮\n  │ ❯ ${draft.padEnd(20, ' ')} │\n  ╰── claude-opus-5-5 ─────╯\n\n  Shift+Tab:mode  │  Ctrl+x:shortcuts      [unified]`,
      { styleAvailable: false, terminalId: 't1', paneId: '%1', epoch: 1, frameId, capturedAt: Date.now() },
    );
    let draft = '';
    let frameId = 0;
    const listeners = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
    const push = () => {
      const f = frameOf(draft, ++frameId);
      for (const listener of listeners) listener(f, 'sync');
    };
    const pressed: string[][] = [];
    const commitDispatchFence = vi.fn(async () => {});
    const host = {
      error: (code: string, message: string, status: number) => new AppError(code, message, status),
      view: { session: () => ({ id: 's1', nativeSessionId: SID, terminalId: 't1' }), terminal: () => ({ state: 'running' }) },
      runs: { find: async () => [] },
      emitEvent: () => {},
      emit: () => {},
      commitDispatchFence,
      readAttachment: vi.fn(),
      transcript: { wake: () => {}, endTurn: async () => {} },
      terminals: {
        get: async () => ({ id: 't1', state: 'running', epoch: 1 }),
        screen: async () => undefined,
        surfaceFrame: async () => frameOf(draft, ++frameId),
        watchSurface: (_id: string, listener: (frame: TerminalSurfaceFrame, reason?: string) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        interact: async (_id: string, fn: (control: any) => Promise<void>) => fn({
          surfaceFrame: async () => frameOf(draft, ++frameId),
          screen: async () => undefined,
          paste: async (text: string) => {
            if (text === 'stop-me') {
              draft = 'stop';
              push();
              setTimeout(() => requestInterrupt(hub, 's1'), 10);
              return;
            }
            draft = text;
            setTimeout(push, 10);
          },
          keys: async (keys: string[]) => {
            pressed.push(keys);
            if (keys.includes('C-u') || keys.includes('Enter')) {
              draft = '';
              setTimeout(push, 10);
            }
          },
        }),
      },
    };
    const hub: Hub = { stateDir: root, closed: false, runtimes: new Map(), attaching: new Map(), opening: new Map(), logs: new Map(), watchers: new Map() };
    const req = (text: string) => ({
      context: { session: { id: 's1' } },
      runId: 'run-1',
      commandId: 'cmd-1',
      input: { text, context: [], attachmentIds: [] },
      config: {},
    });

    // 1. Pre-Enter interrupt cleans partial owned draft without C-c or Enter and throws NATIVE_INPUT_NOT_TAKEN.
    await expect(send(hub, host as never, req('stop-me') as never)).rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(pressed.flat()).not.toContain('Enter');
    expect(pressed.flat()).not.toContain('C-c');
    expect(pressed.flat()).toContain('C-u');

    // 2. Normal send stages and confirms quickly via watchSurface wake.
    pressed.length = 0;
    await expect(send(hub, host as never, req('hello grok') as never)).resolves.toEqual({ state: 'submitted' });
    expect(pressed).toEqual([['Enter']]);
    expect(hub.runtimes.get('s1')?.pending).toBeDefined();

    detach(hub, 's1');
    expect(listeners.size).toBe(0);
  });
});
