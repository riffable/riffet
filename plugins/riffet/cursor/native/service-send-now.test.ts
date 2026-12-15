import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, surfaceFrameFromString, type TerminalSurfaceFrame, type TerminalWriteReceipt } from '@riffet/plugin-api/kit';
import { type AgentSessionView, type AgentTerminalView } from '@riffet/plugin-api/experimental/agent';
import { CursorBackend } from '../backend.js';
import { CursorSteerBridge } from '../backend/steer.js';
import { cursorPort } from '../host-port.js';
import { FakeHost } from '../testing/fake-host.js';
import { chatStorePath, type ChatMessage } from './chat-store.js';
import type { CursorLive, CursorLiveStep } from './live.js';
import { NativeService, type NativeServiceOptions } from './service.js';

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
  bar = '';
  queue: string[] = [];
  steering = false;
  /** How long a submitted turn stays in the moment before Ctrl+C can act. */
  pendingMs = 0;
  /** How long a queued prompt takes to show in the box. */
  boxDelayMs = 30;
  boxVisibleAt = 0;
  exitArmedUntil = 0;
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
      this.exitArmedUntil = Date.now() + 2000;
      if (this.turn === 'processing') { this.turn = 'idle'; this.queue = []; this.steering = false; }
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
    const lines = ['  earlier transcript'];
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

  it('skips editing keys on an empty bar and waits for Ctrl+U to take effect when clearing a draft', async () => {
    const emptyCli = new FakeCursorCli();
    const empty = harness(emptyCli);
    await empty.service.deliver(empty.session, '进一步优化，比如这种细节：\n\n/tmp/riffet-attachments/a/image.png', () => {});
    expect(emptyCli.keys).toEqual(['Enter']);
    expect(emptyCli.sent).toEqual(['进一步优化，比如这种细节：\n\n/tmp/riffet-attachments/a/image.png']);

    const stalledCli = new FakeCursorCli();
    stalledCli.bar = 'stale draft';
    const order: string[] = [];
    const stalled = harness(stalledCli);
    const original = stalledCli.press.bind(stalledCli);
    stalledCli.press = (key: string) => {
      order.push(`key:${key}`);
      if (key === 'C-u') {
        stalledCli.keys.push(key);
        setTimeout(() => { stalledCli.bar = ''; order.push('cleared'); }, 150);
        return;
      }
      original(key);
    };
    await stalled.service.deliver(stalled.session, 'fresh prompt', () => { order.push('fence'); });
    expect(order.indexOf('cleared')).toBeGreaterThan(order.indexOf('key:C-u'));
    expect(order.indexOf('fence')).toBeGreaterThan(order.indexOf('cleared'));
    expect(stalledCli.sent).toEqual(['fresh prompt']);
  });

  it('empties a paste the CLI mangled and writes it again instead of submitting the stretch it got', async () => {
    const cli = new FakeCursorCli();
    const { service, session, host } = harness(cli);
    const prompt = `<riffet-member>\n${'成员规则，面与底永远差一步。\n'.repeat(80)}</riffet-member>\n\n也做减法，然后提交`;
    const folded = `[Pasted text #1 +${prompt.split('\n').length} lines]`;
    let writes = 0;
    host.control!.paste = async () => {
      writes += 1;
      // The first write lands after a stall that ate its start: a few lines from the middle, typed as plain text.
      cli.bar += writes === 1 ? '成员规则，面与底永远差一步。成员规则，面与底永远差一步。成员规则' : folded;
    };
    await service.deliver(session, prompt, () => {});
    expect(writes).toBe(2);
    expect(cli.keys.indexOf('C-u')).toBeGreaterThanOrEqual(0);
    expect(cli.keys.indexOf('C-u')).toBeLessThan(cli.keys.indexOf('Enter'));
    expect(cli.sent).toEqual([folded]);
  }, 15_000);

  it('pastes prompts containing bare [201~ tokens in verified chunks and recovers when Ctrl+U flushes a second chip', async () => {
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

    // If a CLI buffers a remainder chunk and flushes it into a second chip on the first Ctrl+U,
    // discardComposerDraft clears the expanded owned draft on the next Ctrl+U and retries cleanly.
    const flushCli = new FakeCursorCli();
    const retry = harness(flushCli);
    let attempts = 0;
    let bufferedChip = false;
    retry.host.control!.paste = async (chunk: string) => {
      attempts += 1;
      if (attempts === 1) {
        flushCli.bar = '[Pasted text #1 +30 lines]';
        bufferedChip = true;
      } else {
        flushCli.bar += `[Pasted text #${attempts} +${chunk.split('\n').length} lines]`;
      }
    };
    const origPress = flushCli.press.bind(flushCli);
    flushCli.press = (key: string) => {
      if (key === 'C-u' && bufferedChip) {
        flushCli.keys.push(key);
        bufferedChip = false;
        flushCli.bar += '[Pasted text #2 +79 lines]';
        return;
      }
      origPress(key);
    };
    await retry.service.deliver(retry.session, prompt, () => {});
    expect(attempts).toBe(3);
    expect(flushCli.keys.filter(k => k === 'C-u').length).toBeGreaterThanOrEqual(2);
    expect(flushCli.sent).toEqual(['[Pasted text #2 +64 lines][Pasted text #3 +79 lines]']);
  }, 15_000);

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

  it('refuses to overwrite a browser-owned draft or submit while follow-ups or an active turn remain', async () => {
    const ownedCli = new FakeCursorCli();
    ownedCli.bar = 'human typing in terminal';
    const owned = harness(ownedCli);
    owned.host.terminalRecords.set('terminal-1', { ...owned.host.terminalRecords.get('terminal-1')!, ownerId: 'browser-1' });
    await expect(owned.service.deliver(owned.session, 'queued msg', () => {})).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(ownedCli.bar).toBe('human typing in terminal');
    expect(ownedCli.keys).toEqual([]);

    const queuedCli = new FakeCursorCli();
    queuedCli.queue.push('pending follow-up');
    const queued = harness(queuedCli);
    await expect(queued.service.deliver(queued.session, 'next msg', () => {})).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(queuedCli.sent).toEqual([]);

    const openCli = new FakeCursorCli();
    const open = harness(openCli);
    open.service.useTurnObserver({
      activeTurn: () => ({ nativeSessionId: 'chat-1', turnId: 'turn-open' }),
      offline: () => undefined,
    });
    await expect(open.service.deliver(open.session, 'next msg', () => {})).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(openCli.sent).toEqual([]);
  });

  it('does not resend Enter during a cold-resume stall and recovers if an Enter scrolls the draft with trailing newlines', async () => {
    // 1. Slow CLI consumes Enter after 500 ms (past the 200 ms poll, below the 2 s resend cooldown):
    // must send only one Enter so two `\r` bytes cannot coalesce into `\r\r` in the PTY buffer.
    const slowCli = new FakeCursorCli();
    const slow = harness(slowCli);
    const origSlowPress = slowCli.press.bind(slowCli);
    slowCli.press = (key: string) => {
      if (key === 'Enter') {
        slowCli.keys.push(key);
        setTimeout(() => {
          const text = slowCli.bar;
          slowCli.bar = '';
          slowCli.submit(text);
        }, 500);
        return;
      }
      origSlowPress(key);
    };
    await slow.service.deliver(slow.session, 'cold resumed prompt', () => {});
    expect(slowCli.keys).toEqual(['Enter']);
    expect(slowCli.sent).toEqual(['cold resumed prompt']);

    // 2. If an earlier Enter appends `\n\n` to a 6-line prompt (scrolling lines 1–2 out of the 6-row
    // viewport and leaving 4 visible bar rows), submitPaste must keep waiting and resend Enter after
    // the cooldown instead of misreading the shrunk bar as accepted.
    const sixLines = ['line 1', 'line 2', 'line 3', 'line 4', '', 'line 6 ending'].join('\n');
    const scrolledCli = new FakeCursorCli();
    const scrolled = harness(scrolledCli);
    let scrolledDraft = false;
    let transientRedraws = 0;
    scrolled.host.screen = () => {
      if (!scrolledDraft) return scrolledCli.screen();
      if (transientRedraws > 0) { transientRedraws -= 1; return '  redrawing'; }
      return [
        '  earlier transcript',
        '  → line 3',
        '    line 4',
        '',
        '    line 6 ending',
        '',
        '',
        '  Claude Opus 5.5 300K High · 7.4%       Run Everything',
        '  /srv/home/alice/project · main',
      ].join('\n');
    };
    const origScrolledPress = scrolledCli.press.bind(scrolledCli);
    scrolledCli.press = (key: string) => {
      if (key === 'Enter' && !scrolledDraft) {
        scrolledCli.keys.push(key);
        scrolledDraft = true;
        transientRedraws = 1;
        return;
      }
      if (key === 'Enter' && scrolledDraft) {
        scrolledDraft = false;
        origScrolledPress(key);
        return;
      }
      origScrolledPress(key);
    };
    await scrolled.service.deliver(scrolled.session, sixLines, () => {});
    expect(scrolledCli.keys).toEqual(['Enter', 'Enter']);
    expect(scrolledCli.sent).toEqual([sixLines]);
  }, 15_000);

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
    expect(writePaste).toHaveBeenCalledWith('guarded prompt', false, { requireBracketedPaste: true, expectSurfaceEpoch: 7 });
    expect(writeKeys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 7 });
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
    expect(hold()).toBe('attention');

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

  it('reports a retract only after removing an unsubmitted draft', async () => {
    const cli = new FakeCursorCli();
    cli.bar = 'unsubmitted';
    const { service, session } = harness(cli);
    session.nativeSessionId = 'chat-1';
    const onConfirmed = vi.fn(() => { expect(cli.bar).toBe(''); });
    const outcome = await service.interrupt(session, { clearPrompt: true, onConfirmed });
    expect(outcome).toEqual({ kind: 'input_retracted', nativeSessionId: 'chat-1' });
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith(outcome);
    expect(cli.keys).toEqual(['C-u']);
  });

  it('reports a confirmed interrupt before a prompt cleanup failure', async () => {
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
      } else {
        expect(onConfirmed).toHaveBeenCalledExactlyOnceWith({ kind: 'interrupted', ...target });
        throw new AppError('TERMINAL_INTERACTION_STALE', 'The terminal lease changed');
      }
    };
    await expect(service.interrupt(session, {
      expectedStop: { requestId: 'stop', ...target }, clearPrompt: true, onConfirmed,
    })).rejects.toMatchObject({ code: 'TERMINAL_INTERACTION_STALE' });
    expect(cli.keys).toEqual(['C-c']);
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

  it('does not erase a successor draft when the target changes between cleanup keys', async () => {
    const cli = new FakeCursorCli();
    cli.bar = 'old pending input';
    const origPress = cli.press.bind(cli);
    cli.press = (key: string) => {
      if (key === 'C-u') {
        cli.keys.push(key);
        cli.bar = 'pending input';
        return;
      }
      origPress(key);
    };
    const { service, session } = harness(cli);
    await expect(service.interrupt(session, { clearPrompt: true, beforeWrite: () => {
      if (cli.keys.includes('C-u')) {
        cli.bar = 'successor draft';
        cli.exited = true;
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'stop target changed', 409);
      }
    } })).rejects.toThrow('stop target changed');
    expect(cli.keys).toEqual(['C-u']);
    expect(cli.bar).toBe('successor draft');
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
});
