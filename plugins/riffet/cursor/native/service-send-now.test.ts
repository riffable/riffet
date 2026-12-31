import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { surfaceFrameFromString, type TerminalSurfaceFrame, type TerminalWriteReceipt } from '@riffet/plugin-api/kit';
import { type AgentSessionView, type AgentTerminalView } from '@riffet/plugin-api/experimental/agent';
import { CursorBackend } from '../backend.js';
import { CursorSteerBridge } from '../backend/steer.js';
import { cursorPort } from '../host-port.js';
import { FakeHost } from '../testing/fake-host.js';
import { chatStorePath, type ChatMessage } from './chat-store.js';
import type { CursorLive, CursorLiveStep } from './live.js';
import { NativeService, type NativeServiceOptions } from './service.js';
import { requestCursorInterrupt } from './input-delivery.js';

const project = { id: 'project-1', name: 'Project', cwd: '/srv/home/alice/project' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * cursor-agent 2026.10.01 as measured in tmux: a submitted prompt shows the spinner at once but
 * `ctrl+c to stop` only once the request is in flight; Ctrl+C before that only arms the exit; a
 * prompt submitted mid-turn waits in the follow-up box, and Enter on the empty bar steers it, then
 * interrupts the turn and sends it.
 */
class FakeCursorCli {
  turn: 'idle' | 'pending' | 'processing' = 'idle';
  transcript: string[] = ['  earlier transcript'];
  bar = '';
  queue: string[] = [];
  steering = false;
  /** How long a submitted turn stays in the moment before Ctrl+C can act. */
  pendingMs = 0;
  /** How long a queued prompt takes to show in the box. */
  boxDelayMs = 30;
  boxVisibleAt = 0;
  exitArmedUntil = 0;
  exitHintMs = 2000;
  exited = false;
  readonly keys: string[] = [];
  readonly sent: string[] = [];

  submit(text: string): void {
    this.sent.push(text);
    this.turn = 'pending';
    setTimeout(() => { if (this.turn === 'pending') this.turn = 'processing'; }, this.pendingMs);
  }

  press(key: string): void {
    this.keys.push(key);
    if (key === 'C-u' || key === 'C-k') { this.bar = ''; return; }
    if (key === 'C-c') {
      if (Date.now() < this.exitArmedUntil) { this.exited = true; return; }
      this.exitArmedUntil = Date.now() + this.exitHintMs;
      if (this.turn === 'processing') { this.turn = 'idle'; this.queue = []; this.steering = false; }
      else if (this.turn === 'idle') this.bar = '';
      return;
    }
    if (key !== 'Enter') return;
    if (this.bar) {
      if (this.turn === 'idle') { const text = this.bar; this.bar = ''; this.submit(text); }
      else if (this.turn === 'processing') { this.queue.push(this.bar); this.bar = ''; this.boxVisibleAt = Date.now() + this.boxDelayMs; }
      return;
    }
    if (!this.queue.length || this.turn !== 'processing') return;
    if (!this.steering) { this.steering = true; return; }
    this.steering = false;
    this.submit(this.queue.shift()!);
  }

  screen(): string {
    const lines = [...this.transcript];
    if (this.queue.length && Date.now() >= this.boxVisibleAt) {
      lines.push(' ┌─ follow-ups ───────────────────────────────┐');
      lines.push(` │○ ${this.queue[0]}${this.steering ? ' · steering' : ''} │`);
      lines.push(` │ enter ${this.steering ? 'interrupt and send' : 'steer'} · ↑ select/edit · esc cancel │`);
      lines.push(' └────────────────────────────────────────────┘');
    }
    if (this.turn !== 'idle') lines.push(' ⠘⠆ Working');
    const hint = this.turn === 'processing' && !this.bar ? '                    ctrl+c to stop' : '';
    lines.push(`  → ${this.bar || 'Add a follow-up'}${hint}`);
    if (Date.now() < this.exitArmedUntil) lines.push('  Press Ctrl+C again to exit');
    else lines.push('  Claude Opus 5.5 300K High · 7.4%       Run Everything', '  /srv/home/alice/project · main');
    return lines.join('\n');
  }
}

const services: NativeService[] = [];
afterEach(() => { while (services.length) services.pop()!.closeAll(); });

function harness(cli: FakeCursorCli, options: Partial<Pick<NativeServiceOptions, 'configDir' | 'live' | 'pollMs'>> = {}) {
  const session: AgentSessionView = {
    id: 'session-1', projectId: project.id, title: 'Conversation', state: 'running',
    model: 'gpt-5', mode: 'agent', approval: 'unrestricted', terminalId: 'terminal-1',
  };
  const info: AgentTerminalView = {
    id: 'terminal-1', projectId: project.id, title: 't', kind: 'cursor', epoch: 1, state: 'running', persistent: true, cols: 80, rows: 24, createdAt: '2026-01-01T00:00:00.000Z',
  };
  const host = new FakeHost({ sessions: [session], projects: [project], terminals: [info] });
  host.screen = () => cli.screen();
  host.stateOf = () => (cli.exited ? 'exited' : 'running');
  host.control = {
    screen: async () => cli.screen(),
    keys: async (keys: string[]) => { for (const key of keys) cli.press(key); },
    paste: async (text: string) => { cli.bar += text; },
  };
  const service = new NativeService(cursorPort(host), {
    configDir: '/tmp/riffet-test', cliPath: 'cursor-agent', pollMs: 25, ...options,
  });
  services.push(service);
  return { service, session, host };
}

function writeToolResultChat(configDir: string, chatId: string, requestId: string) {
  const store = chatStorePath(configDir, project.cwd, chatId);
  mkdirSync(dirname(store), { recursive: true });
  const db = new DatabaseSync(store);
  try {
    db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);');
    const put = (data: Buffer) => {
      const id = createHash('sha256').update(data).digest('hex');
      db.prepare('INSERT INTO blobs VALUES (?, ?)').run(id, data);
      return id;
    };
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Run a tool', providerOptions: { cursor: { requestId } } },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tool', toolName: 'Read', args: { path: 'README.md' } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tool', toolName: 'Read', result: 'Done' }] },
    ];
    // Each field 1 of the protobuf root carries one 32-byte message blob ID.
    const root = Buffer.concat(messages.map(message => Buffer.concat([
      Buffer.from([0x0a, 32]), Buffer.from(put(Buffer.from(JSON.stringify(message))), 'hex'),
    ])));
    const meta = { agentId: chatId, latestRootBlobId: put(root) };
    db.prepare("INSERT INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify(meta)).toString('hex'));
  } finally {
    db.close();
  }
}

async function settlePhase(service: NativeService, phase: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (service.status('session-1').phase === phase) return;
    await pause(10);
  }
  throw new Error(`native status stayed ${service.status('session-1').phase}`);
}

describe('NativeService.deliver', () => {
  it.each([
    { name: 'a recorded provider failure', state: 'failed', stage: 'provider_failed', continued: false, sends: true },
    { name: 'a failed delivery without a turn outcome', state: 'failed', stage: 'prepare', continued: false, sends: false },
    { name: 'an open continuation after a recorded provider failure', state: 'failed', stage: 'provider_failed', continued: true, sends: false },
    { name: 'a confirmed stop', state: 'interrupted', stage: 'interrupted', continued: false, sends: true },
    { name: 'a CLI that exited mid-turn', state: 'interrupted', stage: 'runtime_exit', continued: false, sends: true },
    { name: 'an unknown turn outcome', state: 'interrupted', stage: 'turn_outcome_unknown', continued: false, sends: false },
  ] as const)('handles a chat ending in a tool result with $name', async ({ state, stage, continued, sends }) => {
    const configDir = mkdtempSync(join(tmpdir(), 'cursor-deliver-test-'));
    const chatId = 'chat-1', turnId = 'original';
    const cli = new FakeCursorCli();
    const step: CursorLiveStep = {
      turn: turnId, at: new Date(0).toISOString(), step: continued ? 'retry:1' : 'original:1',
      ...(continued ? { request: 'retry' } : { broken: Date.now() }),
      sealed: true, turnEnds: true, parts: [],
    };
    const live = { read: () => step } as unknown as CursorLive;
    const { service, session, host } = harness(cli, { configDir, live });
    session.nativeSessionId = chatId;
    host.runRefs.push({
      id: 'run-1', sessionId: session.id, commandId: 'command-1', state, delivery: state === 'failed' ? 'failed' : 'cancelled',
      stage, nativeSessionId: chatId, nativeTurnId: turnId,
    });
    const bridge = new CursorSteerBridge(host, cursorPort(host), service, configDir, {
      executable: 'cursor-agent', configDir, disableAutoUpdate: false, identityKey: 'test',
    });
    try {
      writeToolResultChat(configDir, chatId, turnId);
      await service.refreshStatus(session.id);
      const beforeWrite = vi.fn();
      const delivery = service.deliver(session, 'Follow up', beforeWrite);
      if (sends) {
        await delivery;
        expect(beforeWrite).toHaveBeenCalledTimes(1);
        expect(cli.sent).toEqual(['Follow up']);
      } else {
        await expect(delivery).rejects.toMatchObject({ code: 'CLI_BUSY' });
        expect(beforeWrite).not.toHaveBeenCalled();
        expect(cli.sent).toEqual([]);
      }
    } finally {
      await bridge.close();
      service.closeAll();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('writes to an empty bar and leaves pre-existing input intact without replacement permission', async () => {
    const emptyCli = new FakeCursorCli();
    const empty = harness(emptyCli);
    await empty.service.deliver(empty.session, '进一步优化，比如这种细节：\n\n/tmp/riffet-attachments/a/image.png', () => {});
    expect(emptyCli.keys).toEqual(['Enter']);
    expect(emptyCli.sent).toEqual(['进一步优化，比如这种细节：\n\n/tmp/riffet-attachments/a/image.png']);

    const stalledCli = new FakeCursorCli();
    stalledCli.bar = 'stale draft';
    const stalled = harness(stalledCli);
    const fence = vi.fn();
    await expect(stalled.service.deliver(stalled.session, 'fresh prompt', fence)).rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(fence).not.toHaveBeenCalled();
    expect(stalledCli.keys).toEqual([]);
    expect(stalledCli.bar).toBe('stale draft');
  });

  it('clears visible text and attachments once, then waits for the normal footer before pasting', async () => {
    const cli = new FakeCursorCli();
    cli.exitHintMs = 40;
    cli.bar = '[Image #1] and some text';
    const { service, session, host } = harness(cli);
    host.terminalRecords.set('terminal-1', { ...host.terminalRecords.get('terminal-1')!, ownerId: 'browser-1' });
    const fence = vi.fn(() => {
      expect(cli.keys).toEqual(['C-c']);
      expect(cli.bar).toBe('');
      expect(cli.screen()).not.toContain('again to exit');
    });
    await service.deliver(session, 'fresh input', fence, { replaceInput: true });
    expect(fence).toHaveBeenCalledTimes(1);
    expect(cli.keys).toEqual(['C-c', 'Enter']);
    expect(cli.sent).toEqual(['fresh input']);
  });

  it('leaves the fence and new input untouched if the old attachment remains after reset', async () => {
    const cli = new FakeCursorCli();
    cli.bar = '[Image #1]';
    cli.press = key => { cli.keys.push(key); };
    const { service, session, host } = harness(cli);
    const paste = vi.spyOn(host.control!, 'paste');
    const fence = vi.fn();
    await expect(service.deliver(session, 'fresh input', fence, { replaceInput: true }))
      .rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(fence).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(cli.keys).toEqual(['C-c']);
    expect(cli.bar).toBe('[Image #1]');
  });

  it('never repeats Ctrl+C when the terminal is already waiting for confirmation to exit', async () => {
    const cli = new FakeCursorCli();
    cli.bar = 'visible text while exit is armed';
    cli.exitArmedUntil = Date.now() + 2_000;
    const { service, session } = harness(cli);
    const fence = vi.fn();
    await expect(service.deliver(session, 'fresh input', fence, { replaceInput: true }))
      .rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(fence).not.toHaveBeenCalled();
    expect(cli.keys).toEqual([]);
    expect(cli.exited).toBe(false);
  });

  it('waits for a delayed cold-resume repaint without restaging the paste', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    const prompt = 'synthetic line\n'.repeat(80) + 'end';
    const folded = '[Pasted text #1 +81 lines]';
    const paste = vi.fn(async () => {
      setTimeout(() => { cli.bar = folded; }, 150);
    });
    host.control!.paste = paste;
    await service.deliver(session, prompt, () => {});
    expect(paste).toHaveBeenCalledTimes(1);
    expect(cli.keys).toEqual(['Enter']);
    expect(cli.sent).toEqual([folded]);
  });

  it('submits after cold-resume transcript growth settles above the composer during staging', async () => {
    const cli = new FakeCursorCli();
    cli.transcript = [];
    const { service, session, host } = harness(cli);
    await service.refreshStatus(session.id);
    const paste = vi.fn(async (text: string) => {
      // Cold --resume finishes painting resumed history above the composer right after paste,
      // triggering SurfaceTracker output_growth before the pasted text renders.
      cli.transcript.push('  resumed reply line 1', '  resumed reply line 2');
      setTimeout(() => { cli.bar = text; }, 80);
    });
    host.control!.paste = paste;
    await service.deliver(session, 'resume after repaint', () => {});
    expect(paste).toHaveBeenCalledTimes(1);
    expect(cli.keys).toEqual(['Enter']);
    expect(cli.sent).toEqual(['resume after repaint']);
  });

  it('waits for the footer to repaint after paste instead of failing beforeEnter on a footerless redraw', async () => {
    const cli = new FakeCursorCli();
    let hideFooter = false;
    const baseScreen = cli.screen.bind(cli);
    cli.screen = () => hideFooter
      ? [...cli.transcript, ` → ${cli.bar || 'Add a follow-up'}`].join('\n')
      : baseScreen();
    const { service, session, host } = harness(cli);
    await service.refreshStatus(session.id);
    host.control!.paste = async (text: string) => {
      cli.bar = text;
      hideFooter = true;
      setTimeout(() => { hideFooter = false; }, 80);
    };
    await service.deliver(session, 'footer redraw message', () => {});
    expect(cli.keys).toEqual(['Enter']);
    expect(cli.sent).toEqual(['footer redraw message']);
  });

  it('honors stop during staging without pressing Enter or clearing the draft', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    host.control!.paste = async text => {
      cli.bar = text;
      requestCursorInterrupt(session.id);
    };
    await expect(service.deliver(session, 'keep this draft', () => {})).rejects.toMatchObject({ code: 'NATIVE_INPUT_PARTIAL' });
    expect(cli.keys).toEqual([]);
    expect(cli.bar).toBe('keep this draft');
  });

  it('pastes prompts containing bare [201~ tokens in chunks and stops if an active turn appears mid-paste', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    const head = Array.from({ length: 64 }, (_, i) => `line ${i + 1} ${'x'.repeat(16)}`).join('\n') + ' ESC';
    const tail = '[201~ end\n' + Array.from({ length: 78 }, (_, i) => `line ${i + 65} ${'y'.repeat(16)}`).join('\n');
    const prompt = head + tail;
    const pasted: string[] = [];
    let chipId = 0;
    host.control!.paste = async (chunk: string) => {
      pasted.push(chunk);
      chipId += 1;
      cli.bar += `[Pasted text #${chipId} +${chunk.split('\n').length} lines]`;
    };
    await service.deliver(session, prompt, () => {});
    expect(pasted).toHaveLength(2);
    expect(pasted.join('')).toBe(prompt);
    expect(pasted.every(chunk => !/\[20[01]~/.test(chunk))).toBe(true);
    expect(cli.sent).toEqual(['[Pasted text #1 +64 lines][Pasted text #2 +79 lines]']);

    const partial = new FakeCursorCli();
    const interrupted = harness(partial);
    const paste = vi.fn(async () => {
      partial.bar = '[Pasted text #1 +30 lines]';
      partial.turn = 'processing';
    });
    interrupted.host.control!.paste = paste;
    await expect(interrupted.service.deliver(interrupted.session, prompt, () => {}))
      .rejects.toMatchObject({ code: 'NATIVE_INPUT_PARTIAL' });
    expect(paste).toHaveBeenCalledTimes(1);
    expect(partial.keys).toEqual([]);
    expect(partial.bar).toBe('[Pasted text #1 +30 lines]');
  }, 10_000);

  it('refuses locked input from a foreign epoch even if the legacy screen looks idle', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    host.control!.screen = vi.fn(host.control!.screen);
    host.control!.surfaceFrame = async () => surfaceFrameFromString(cli.screen(), {
      terminalId: session.terminalId, epoch: 2, styleAvailable: false,
    });
    const fence = vi.fn();
    await expect(service.deliver(session, 'new task', fence)).rejects.toMatchObject({ code: 'TERMINAL_INTERACTION_STALE' });
    expect(host.control!.screen).not.toHaveBeenCalled();
    expect(fence).not.toHaveBeenCalled();
    expect(cli.keys).toEqual([]);
    expect(cli.bar).toBe('');
  });

  it('writes nothing until an asynchronous fence has committed', async () => {
    const cli = new FakeCursorCli();
    const { service, session } = harness(cli);
    let committed = false;
    await service.deliver(session, 'new task', async () => {
      await pause(20);
      expect(cli.sent).toEqual([]);
      expect(cli.bar).toBe('');
      committed = true;
    });
    expect(committed).toBe(true);
    expect(cli.sent).toEqual(['new task']);
  });

  it('preserves unauthorized browser input and rejects authorized replacement during an existing turn or follow-up', async () => {
    const ownedCli = new FakeCursorCli();
    ownedCli.bar = 'human typing in terminal';
    const owned = harness(ownedCli);
    owned.host.terminalRecords.set('terminal-1', { ...owned.host.terminalRecords.get('terminal-1')!, ownerId: 'browser-1' });
    await expect(owned.service.deliver(owned.session, 'queued msg', () => {})).rejects.toMatchObject({ code: 'NATIVE_INPUT_NOT_TAKEN' });
    expect(ownedCli.bar).toBe('human typing in terminal');
    expect(ownedCli.keys).toEqual([]);

    const queuedCli = new FakeCursorCli();
    queuedCli.bar = 'old draft';
    queuedCli.queue.push('pending follow-up');
    const queued = harness(queuedCli);
    await expect(queued.service.deliver(queued.session, 'next msg', () => {}, { replaceInput: true })).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(queuedCli.keys).toEqual([]);
    expect(queuedCli.sent).toEqual([]);

    const openCli = new FakeCursorCli();
    openCli.bar = 'old draft';
    const open = harness(openCli);
    open.service.useTurnObserver({
      activeTurn: () => ({ nativeSessionId: 'chat-1', turnId: 'turn-open' }),
      offline: () => undefined,
    });
    await expect(open.service.deliver(open.session, 'next msg', () => {}, { replaceInput: true })).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(openCli.keys).toEqual([]);
    expect(openCli.sent).toEqual([]);
  });

  it('releases immediately after a single Enter even when the cold CLI still shows a scrolled draft', async () => {
    const cli = new FakeCursorCli();
    const { service, session } = harness(cli);
    const prompt = ['line 1', 'line 2', 'line 3', 'line 4', '', 'line 6 ending'].join('\n');
    cli.press = key => {
      cli.keys.push(key);
      cli.bar = 'line 3\nline 4\n\nline 6 ending\n\n';
    };
    await service.deliver(session, prompt, () => {});
    expect(cli.keys).toEqual(['Enter']);
    expect(cli.sent).toEqual([]);
    expect(cli.bar).toContain('line 6 ending');
  });

  it('forwards requireBracketedPaste and expectSurfaceEpoch through strictInputHandle writePaste/writeKeys and blocks disabled bracketedPaste before fence', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    let rev = 10;
    let frameId = 1;
    let bracketedPaste = false;
    const makeFrame = (): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(cli.screen(), {
        terminalId: session.terminalId,
        epoch: 1,
        frameId: ++frameId,
        styleAvailable: false,
        modes: { bracketedPaste, applicationCursor: false, focusReporting: false, kittyKeyboardFlags: 0 },
      }),
      coverage: 'continuous',
      outputRevision: rev,
      surfaceEpoch: 7,
    });
    const writePaste = vi.fn(async (text: string): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      cli.bar += text;
      rev = writeRev + 1;
      return { outputRevision: writeRev, surfaceEpoch: 7 };
    });
    const writeKeys = vi.fn(async (keys: string[]): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      for (const key of keys) cli.press(key);
      rev = writeRev + 1;
      return { outputRevision: writeRev, surfaceEpoch: 7 };
    });
    host.terminals.surfaceFrame = async () => makeFrame();
    host.control = {
      screen: async () => cli.screen(),
      surfaceFrame: async () => makeFrame(),
      keys: async () => { throw new Error('expected writeKeys'); },
      paste: async () => { throw new Error('expected writePaste'); },
      writeKeys,
      writePaste,
    };

    const blockedFence = vi.fn();
    await expect(service.deliver(session, 'guarded prompt', blockedFence)).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(blockedFence).not.toHaveBeenCalled();
    expect(writePaste).not.toHaveBeenCalled();

    bracketedPaste = true;
    const fence = vi.fn();
    await service.deliver(session, 'guarded prompt', fence);
    expect(fence).toHaveBeenCalledTimes(1);
    expect(writePaste).toHaveBeenCalledWith('guarded prompt', false, { requireBracketedPaste: true, expectSurfaceEpoch: 7, expectOutputRevision: 10 });
    expect(writeKeys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 7, expectOutputRevision: 11 });
    expect(cli.sent).toEqual(['guarded prompt']);
  });
});

describe('CursorBackend.dispatchHold', () => {
  it('reads bound pane evidence synchronously, including readiness for a deferred relaunch', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli, { pollMs: 60_000 });
    const backend = new CursorBackend({ stateDir: '' });
    const context = { session, project, profile: { id: 'default', name: 'Cursor CLI', config: {} } };
    const hold = () => backend.dispatchHold(host, context);
    expect(hold()).toBeUndefined();

    Object.assign(backend, { built: { native: service } });
    expect(hold()).toBeUndefined();
    await service.refreshStatus(session.id);
    expect(hold()).toBeNull();

    const bound = host.terminalRecords.get(session.terminalId!)!;
    host.terminalRecords.set(bound.id, { ...bound, epoch: bound.epoch + 1 });
    expect(hold()).toBe('turn_running');
    await service.refreshStatus(session.id);
    expect(hold()).toBeNull();

    context.session = { ...session, configPending: true };
    expect(hold()).toBeNull();
    host.screen = () => 'redrawing';
    await service.refreshStatus(session.id);
    expect(hold()).toBe('turn_running');
    host.screen = () => cli.screen();
    cli.turn = 'processing';
    await service.refreshStatus(session.id);
    expect(hold()).toBe('turn_running');

    cli.turn = 'idle';
    service.useTurnObserver({
      activeTurn: () => ({ nativeSessionId: 'chat-1', turnId: 'running-between-steps' }),
      offline: () => undefined,
    });
    await service.refreshStatus(session.id);
    expect(hold()).toBe('turn_running');
    service.useTurnObserver({ activeTurn: () => undefined, offline: () => undefined });

    cli.queue.push('CLI follow-up');
    await service.refreshStatus(session.id);
    expect(hold()).toBe('turn_running');

    cli.queue.length = 0;
    cli.bar = 'terminal draft';
    await service.refreshStatus(session.id);
    expect(hold()).toBeNull();

    host.screen = () => '→ Tell the agent what to do instead (Enter to send, empty to skip)';
    await service.refreshStatus(session.id);
    expect(hold()).toBe('attention');

    host.screen = () => 'Cursor Agent\nPress any key to log in...';
    await service.refreshStatus(session.id);
    expect(hold()).toBe('attention');

    const terminal = host.terminalRecords.get(session.terminalId!)!;
    host.terminalRecords.set(terminal.id, { ...terminal, state: 'exited' });
    expect(hold()).toBeUndefined();
  });

  it('marks surfaceDirty when notifyTurnChanged clears an active turn during an in-flight tick', async () => {
    const cli = new FakeCursorCli();
    cli.turn = 'processing';
    const { service, session } = harness(cli, { pollMs: 60_000 });
    await service.refreshStatus(session.id);
    expect(service.status(session.id).phase).toBe('busy');

    const watch = (service as unknown as { watches: Map<string, { ticking: boolean; surfaceDirty: boolean }> }).watches.get(session.id)!;
    watch.ticking = true;
    watch.surfaceDirty = false;
    service.notifyTurnChanged(session.id);
    expect(watch.surfaceDirty).toBe(true);
    watch.ticking = false;
  });

  it('treats a promptless open live stream (such as a background completion turn) as busy and blocks premature delivery', async () => {
    const cli = new FakeCursorCli();
    const step: CursorLiveStep = {
      turn: 'bg-turn-1', at: new Date().toISOString(), step: 'bg-req-1:0', sealed: true, turnEnds: true, parts: [],
    };
    const live = { read: () => step } as unknown as CursorLive;
    const { service, session, host } = harness(cli, { live, pollMs: 60_000 });
    session.nativeSessionId = 'chat-1';
    const backend = new CursorBackend({ stateDir: '' });
    Object.assign(backend, { built: { native: service } });
    const context = { session, project, profile: { id: 'default', name: 'Cursor CLI', config: {} } };

    await service.refreshStatus(session.id);
    expect(service.status(session.id).phase).toBe('busy');
    expect(backend.dispatchHold(host, context)).toBe('turn_running');
    await expect(service.deliver(session, 'do not paste into background turn', () => undefined))
      .rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(cli.sent).toEqual([]);
  });
});

describe('NativeService.interrupt', () => {
  it.each([undefined, 'failed'] as const)('keeps the natural outcome of a turn already idle (recorded: %s)', async status => {
    const cli = new FakeCursorCli();
    const { service, session } = harness(cli);
    session.nativeSessionId = 'chat-1';
    const target = { nativeSessionId: 'chat-1', turnId: 'previous-turn' };
    service.useTurnObserver({
      activeTurn: () => undefined,
      offline: () => undefined,
      recordedOutcome: (_sessionId, turn) => turn.turnId === target.turnId ? status : undefined,
    });
    const onConfirmed = vi.fn();
    const outcome = await service.interrupt(session, { expectedStop: { requestId: 'stop', ...target }, clearPrompt: true, onConfirmed });
    expect(outcome).toEqual({ kind: 'already_ended', ...target, ...(status ? { status } : {}) });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(outcome);
    expect(cli.keys).toEqual([]);
  });

  it('leaves a draft in a new interaction untouched and does not claim a retract', async () => {
    const cli = new FakeCursorCli();
    cli.bar = 'unsubmitted';
    const { service, session } = harness(cli);
    const onConfirmed = vi.fn();
    await expect(service.interrupt(session, { clearPrompt: true, onConfirmed })).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(cli.keys).toEqual([]);
    expect(cli.bar).toBe('unsubmitted');
  });

  it('reports a confirmed interrupt without editing text restored after the stop', async () => {
    const cli = new FakeCursorCli();
    cli.turn = 'processing';
    const { service, session, host } = harness(cli);
    session.nativeSessionId = 'chat-1';
    const target = { nativeSessionId: 'chat-1', turnId: 'old-turn' };
    const onConfirmed = vi.fn();
    host.control!.keys = async keys => {
      if (keys[0] === 'C-c') {
        cli.press('C-c');
        cli.exitArmedUntil = 0;
        cli.bar = 'legacy draft';
      } else throw new Error('unexpected draft edit');
    };
    await expect(service.interrupt(session, {
      expectedStop: { requestId: 'stop', ...target }, clearPrompt: true, onConfirmed,
    })).resolves.toEqual({ kind: 'interrupted', ...target });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ kind: 'interrupted', ...target });
    expect(cli.keys).toEqual(['C-c']);
    expect(cli.bar).toBe('legacy draft');
  });

  it('refuses a stop for the previous turn while the successor is between steps', async () => {
    const cli = new FakeCursorCli();
    const step: CursorLiveStep = {
      turn: 'successor', at: new Date(0).toISOString(), step: 'successor:1', sealed: true, turnEnds: true, parts: [],
    };
    const live = { read: () => step } as unknown as CursorLive;
    const { service, session } = harness(cli, { live });
    session.nativeSessionId = 'chat-1';
    await expect(service.interrupt(session, {
      expectedStop: { requestId: 'stop', nativeSessionId: 'chat-1', turnId: 'previous' },
    })).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
    expect(cli.keys).toEqual([]);
  });

  it('holds the Ctrl+C until the CLI says it will stop, and never quits it', async () => {
    const cli = new FakeCursorCli();
    cli.pendingMs = 400;
    cli.submit('old task');
    const { service, session } = harness(cli);
    await expect(service.interrupt(session)).resolves.toEqual({ kind: 'interrupted' });
    expect(cli.keys).toEqual(['C-c']);
    expect(cli.exited).toBe(false);
    expect(cli.turn).toBe('idle');
  });

  it('does not keep a stopped turn busy from the live step it left unsealed', async () => {
    const cli = new FakeCursorCli();
    cli.submit('old task');
    await pause(5);
    const step: CursorLiveStep = {
      turn: 'generation', at: '2026-01-01T00:00:00.000Z', step: 'step-1', sealed: false,
      parts: [{ type: 'text', text: 'partial answer' }],
    };
    const live = { read: () => step } as unknown as CursorLive;
    const { service, session } = harness(cli, { live, pollMs: 60_000 });
    session.nativeSessionId = 'chat-1';
    const stop = service.subscribe(session.id, () => undefined);
    try {
      await settlePhase(service, 'busy');
      await service.interrupt(session);
      expect(cli.turn).toBe('idle');
      expect(cli.keys).toEqual(['C-c']);
      expect(service.status(session.id).phase).toBe('idle');
    } finally { stop(); }
  });

  it('treats sustained idle as stopped after the short open-turn grace when a stop hook was lost', async () => {
    const cli = new FakeCursorCli();
    const { service, session } = harness(cli);
    service.useTurnObserver({
      activeTurn: () => ({ nativeSessionId: 'chat-1', turnId: 'stale-turn' }),
      offline: () => undefined,
    });
    const started = Date.now();
    await service.interrupt(session);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(6_000);
    expect(cli.keys).toEqual([]);
  }, 10_000);
});

describe('watchSurface event wake', () => {
  it('pauses only the sending pane and resumes its status after the input lease', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli, { pollMs: 60_000 });
    const other = { ...session, id: 'session-2', terminalId: 'terminal-2' };
    host.sessions.set(other.id, other);
    host.terminalRecords.set(other.terminalId, { ...host.terminalRecords.get(session.terminalId!)!, id: other.terminalId, sessionId: other.id });
    const pushes = new Map<string, (frame: TerminalSurfaceFrame) => void>();
    host.terminals.watchSurface = (id, listener) => {
      pushes.set(id, listener);
      return () => { pushes.delete(id); };
    };
    await Promise.all([service.refreshStatus(session.id), service.refreshStatus(other.id)]);
    const busy = new FakeCursorCli();
    busy.turn = 'processing';
    await service.deliver(session, 'only this pane', async () => {
      // A passive poll of the sending pane would see the busy state too.
      host.screen = busy.screen();
      for (const [terminalId, push] of pushes) {
        push(surfaceFrameFromString(busy.screen(), { terminalId, epoch: 1, frameId: 100, styleAvailable: false }));
      }
      await service.refreshStatus(session.id);
      expect(service.status(session.id).phase).toBe('idle');
      host.screen = new FakeCursorCli().screen();
      await service.refreshStatus(other.id);
      expect(service.status(other.id).phase).toBe('busy');
      host.screen = () => cli.screen();
    });
    await settlePhase(service, 'busy');
    expect(cli.sent).toEqual(['only this pane']);
    service.closeAll();
    expect(pushes.size).toBe(0);
  });

  it('drops a passive capture that finishes after a send in the same terminal epoch', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli, { pollMs: 60_000 });
    await service.refreshStatus(session.id);
    let captureStarted!: () => void;
    let finishCapture!: (screen: string) => void;
    const started = new Promise<void>(resolve => { captureStarted = resolve; });
    vi.spyOn(host.terminals, 'screen').mockImplementationOnce(() => {
      captureStarted();
      return new Promise<string>(resolve => { finishCapture = resolve; });
    });
    const poll = service.refreshStatus(session.id);
    await started;
    await service.deliver(session, 'stay current', () => {});
    finishCapture('Cursor Agent\nPress any key to log in...');
    await poll;
    expect(service.status(session.id).phase).not.toBe('attention');
    await settlePhase(service, 'busy');
  });

  it('consumes matching pushed frames directly without redundant capture, falls back on stale epoch, and unsubscribes on dispose', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli, { pollMs: 60_000 });
    let frameId = 0;
    const capture = vi.fn(async () => surfaceFrameFromString(cli.screen(), {
      terminalId: session.terminalId, epoch: 1, frameId: ++frameId, styleAvailable: false,
    }));
    host.terminals.surfaceFrame = capture;
    let surfaceListener: ((frame: ReturnType<typeof surfaceFrameFromString>, reason?: string) => void) | undefined;
    const unwatch = vi.fn(() => { surfaceListener = undefined; });
    host.terminals.watchSurface = vi.fn((_terminalId, listener) => {
      surfaceListener = listener;
      return unwatch;
    });
    const statuses: string[] = [];
    const unsubscribe = service.subscribe(session.id, message => {
      if (message.type === 'status') statuses.push(message.status.phase);
    });
    try {
      await settlePhase(service, 'idle');
      expect(host.terminals.watchSurface).toHaveBeenCalledTimes(1);
      expect(surfaceListener).toBeDefined();
      const capturesBeforePush = capture.mock.calls.length;

      // Transition pane to busy and emit a burst of surface events well before the 60 s poll interval.
      cli.submit('long task');
      const frame = surfaceFrameFromString(cli.screen(), { terminalId: session.terminalId, epoch: 1, frameId: ++frameId, styleAvailable: false });
      const started = Date.now();
      surfaceListener!(frame, 'sync');
      surfaceListener!(frame, 'sync');
      surfaceListener!(frame, 'sync');
      await settlePhase(service, 'busy');
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(statuses).toContain('busy');
      // Pushed frame was consumed directly with zero extra RPC capture.
      expect(capture).toHaveBeenCalledTimes(capturesBeforePush);

      // A stale-epoch pushed frame is discarded and falls back to capture.
      cli.turn = 'idle';
      const stale = surfaceFrameFromString(cli.screen(), { terminalId: session.terminalId, epoch: 99, frameId: ++frameId, styleAvailable: false });
      surfaceListener!(stale, 'sync');
      await settlePhase(service, 'idle');
      expect(capture.mock.calls.length).toBeGreaterThan(capturesBeforePush);
    } finally {
      unsubscribe();
      service.dispose(session.id);
    }
    expect(unwatch).toHaveBeenCalledTimes(1);
  });

  it('wakes waitForPrompt and confirmInterrupt via watchSurface with watchRowsFromBottom: 18 and forwards expectSurfaceEpoch', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    let booting = true;
    let rev = 1;
    let frameId = 0;
    const makeFrame = (): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(booting ? '  starting cursor-agent…' : cli.screen(), {
        terminalId: session.terminalId, epoch: 1, frameId: ++frameId, styleAvailable: false,
      }),
      coverage: 'continuous',
      outputRevision: rev,
      surfaceEpoch: 11,
    });
    host.terminals.surfaceFrame = async () => makeFrame();
    const watchOptionsSeen: unknown[] = [];
    const listeners = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
    const unwatch = vi.fn();
    host.terminals.watchSurface = vi.fn((_terminalId, listener, opts) => {
      watchOptionsSeen.push(opts);
      listeners.add(listener);
      return () => { listeners.delete(listener); unwatch(); };
    });
    const emit = () => {
      const f = makeFrame();
      for (const fn of [...listeners]) fn(f, 'sync');
    };
    const unobserve = vi.fn();
    host.terminals.observe = vi.fn(() => unobserve);
    const writeKeys = vi.fn(async (keys: string[]): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      for (const key of keys) cli.press(key);
      rev = writeRev + 1;
      emit();
      return { outputRevision: writeRev, surfaceEpoch: 11 };
    });
    const writePaste = vi.fn(async (text: string): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      cli.bar += text;
      rev = writeRev + 1;
      emit();
      return { outputRevision: writeRev, surfaceEpoch: 11 };
    });
    host.control = {
      screen: async () => cli.screen(),
      surfaceFrame: async () => makeFrame(),
      keys: async () => { throw new Error('expected writeKeys'); },
      paste: async () => { throw new Error('expected writePaste'); },
      writeKeys,
      writePaste,
    };

    const started = Date.now();
    const delivery = service.deliver(session, 'hello via watchSurface', () => {});
    await pause(20);
    expect(listeners.size).toBeGreaterThan(0);
    expect(watchOptionsSeen[0]).toMatchObject({ watchRowsFromBottom: 18 });
    booting = false;
    rev += 1;
    emit();
    await delivery;
    expect(Date.now() - started).toBeLessThan(350);
    expect(cli.sent).toEqual(['hello via watchSurface']);
    expect(unwatch).toHaveBeenCalled();
    expect(unobserve).toHaveBeenCalledTimes(1);

    // Interrupt while processing uses watchSurface wake + writeKeys with expectSurfaceEpoch.
    cli.turn = 'processing';
    cli.exitArmedUntil = 0;
    rev += 1;
    writeKeys.mockClear();
    const outcome = await service.interrupt(session);
    expect(outcome).toEqual({ kind: 'interrupted' });
    expect(writeKeys).toHaveBeenCalledWith(['C-c'], { expectSurfaceEpoch: 11 });
    expect(listeners.size).toBeLessThanOrEqual(1);
    service.dispose(session.id);
    expect(listeners.size).toBe(0);
  });

  it('reports onAccepted on Ctrl+C and exits interact immediately when the stop signal aborts', async () => {
    const cli = new FakeCursorCli();
    cli.turn = 'processing';
    const { service, session, host } = harness(cli);
    session.nativeSessionId = 'chat-1';
    let resolveAccepted!: () => void;
    const accepted = new Promise<void>(resolve => { resolveAccepted = resolve; });
    const onAccepted = vi.fn(() => { resolveAccepted(); });
    const controller = new AbortController();
    // Simulate a stuck CLI that never transitions to idle after Ctrl+C.
    host.control!.keys = async keys => {
      cli.keys.push(...keys);
    };
    const started = Date.now();
    const pending = service.interrupt(session, {
      expectedStop: { requestId: 'stop-abort', nativeSessionId: 'chat-1', turnId: 'turn-1' },
      onAccepted,
      signal: controller.signal,
    });
    await accepted;
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith({ nativeSessionId: 'chat-1', turnId: 'turn-1' });
    controller.abort(new Error('soft stop expired'));
    await expect(pending).rejects.toMatchObject({ code: 'CLI_INTERRUPT_TIMEOUT' });
    // Must exit promptly on abort instead of holding the interaction lock for CURSOR_INTERRUPT_TIMEOUT_MS (15 s).
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
