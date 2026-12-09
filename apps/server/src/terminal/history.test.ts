import { createRequire } from 'node:module';
import type { TerminalAppearance, TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../store.js';
import { SettingsService } from '../settings/index.js';
import { sendKeysLines } from './control.js';
import { OuterTerminalState } from './protocol-state.js';
import { TerminalService, type TerminalBehaviour } from './service.js';
import { terminalName } from './shared.js';
import { TerminalStream } from './stream.js';
import { decodeClientBinaryFrame, decodeServerBinaryFrame, encodeInputFrame, encodeOutputFrame, encodePingFrame, encodePongFrame, encodeSnapshotFrame } from './wire.js';

/**
 * tmux must not only exist but be able to start a session: a restricted host can answer `-V` and
 * still fail every `new-session` with "fork failed: Operation not permitted". Probing the real work
 * keeps this suite honest — it skips where terminals cannot run at all, rather than reporting a
 * failure the change under test did not cause. A skip is still not a pass; CI needs a host where
 * this test actually runs.
 */
const tmuxCapability = (() => {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    const directory = mkdtempSync(join(tmpdir(), 'riffet-tmux-probe-'));
    const socket = join(directory, 'probe.sock');
    try {
      execFileSync('tmux', ['-S', socket, 'new-session', '-d', '-s', 'probe', '/bin/true'], { stdio: 'ignore' });
      return true;
    } finally {
      try { execFileSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* The probe server may already be gone. */ }
      rmSync(directory, { recursive: true, force: true });
    }
  } catch { return false; }
})();
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const API_KEY = 'opaque-private-test-key';
/** What a backend declares for its panes (`AgentBackend.terminal`): a prompt means it started; before that, its own error line is the failure, key removed. */
const agentPanes: TerminalBehaviour = {
  title: 'Cursor Agent',
  ready: text => /→\s+Plan, search, build anything/.test(text),
  startupError: text => {
    const line = text.split('\n').map(item => item.trim()).find(item => /^(?:Cannot\b|Error:)/.test(item));
    return line && `启动失败：${line.split(/\s+Available models:/)[0]!.replaceAll(API_KEY, '[REDACTED]')}`;
  },
};

describe.skipIf(!tmuxCapability)('TerminalService history and CLI lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  beforeEach(() => { vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'tmux'); });
  afterEach(async () => {
    try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
    finally { vi.unstubAllEnvs(); }
  });

  async function shell() {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-history-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state') });
    const project = store.createProject(directory, 'history');
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    const terminal = await service.create(project, { kind: 'shell', cols: 80, rows: 10 });
    process.env.SHELL = previousShell;
    cleanups.push(async () => { await service.stop(terminal.id).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const print = async (from: number, to: number, prefix = '') => {
      await service.paste(terminal.id, `${prefix}seq ${from} ${to}`, true);
      for (let attempt = 0; attempt < 50; attempt++) {
        // The echoed command already contains `to`; wait for the actual final output line.
        if ((await service.screen(terminal.id))?.split(/\r?\n/).some(line => line.trim() === String(to))) return;
        await sleep(100);
      }
      throw new Error(`seq ${from} ${to} never reached the screen`);
    };
    return { service, store, directory, terminal, print };
  }

  async function cursor(script: string, { exitBeforeAttach = false } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-cursor-exit-'));
    const database = join(directory, 'db.sqlite');
    const executable = join(directory, 'cursor');
    const gates = ['start', 'step', 'exit'] as const;
    execFileSync('mkfifo', gates.map(gate => join(directory, gate)));
    // Each write waits for the CLI to open the gate. Input sent to its TTY
    // before the shell starts can be discarded by the terminal's initialization.
    writeFileSync(executable, `#!/bin/sh\ngate() { read -r ignored < "$1"; }\ngate start\n${script}\n`, { mode: 0o700 });
    const store = new Store(database);
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), behaviour: { resolve: () => agentPanes, launchEnv: () => ({ managed: ['CURSOR_API_KEY'], secrets: ['CURSOR_API_KEY'] }) } });
    let terminalId: string | undefined;
    cleanups.push(async () => { if (terminalId) await service.stop(terminalId).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const project = store.createProject(directory, 'cursor exit');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor' });
    const tmux = (args: string[]) => promisify(execFile)('tmux', ['-S', service.socket, ...args], { timeout: 5_000 });
    // Unlike the screen assertion, the first gate also waits for the OS to
    // start the fixture process. A distinct FIFO is used for each stage.
    const advance = (gate: typeof gates[number]) => vi.waitFor(() => {
      const fd = openSync(join(directory, gate), constants.O_WRONLY | constants.O_NONBLOCK);
      try { writeSync(fd, '\n'); }
      finally { closeSync(fd); }
    }, { timeout: 10_000 });
    const paneExitCode = TerminalStream.prototype.paneExitCode;
    const check = exitBeforeAttach ? vi.spyOn(TerminalStream.prototype, 'paneExitCode').mockImplementationOnce(async function (this: TerminalStream, id) {
      terminalId = id;
      const before = await paneExitCode.call(this, id);
      expect(before).toBeUndefined();
      // Force the CLI to exit after the live check and before tmux control mode attaches.
      await tmux(['set-hook', '-t', terminalName(id), 'pane-died[1]', 'wait-for -S test-pane-died']);
      await advance('start');
      await tmux(['wait-for', 'test-pane-died']);
      return before;
    }) : undefined;
    // tmux evaluates a lone command with its default shell. Explicit argv
    // starts the fixture directly, independent of the user's shell startup.
    const terminal = await service.create(project, { kind: 'cursor', sessionId: session.id, reuseLive: true, launchSpec: { command: '/bin/sh', args: [executable], cwd: directory, secretEnv: { CURSOR_API_KEY: API_KEY } } })
      .finally(() => check?.mockRestore());
    terminalId = terminal.id;
    if (!exitBeforeAttach) await advance('start');
    return { service, store, session, terminal, database, tmux, advance };
  }

  it('answers startup OSC colors per process without a viewer and preserves them across restore', async () => {
    const { service, store, directory, terminal } = await shell();
    const project = store.getProject(terminal.projectId);
    const light = { foreground: '#283040', background: '#f4f5f6' };
    const dark = { foreground: '#d2d4d7', background: '#141416' };
    const launch = async (appearance: TerminalAppearance, name: string, expectedColorFgBg: string) => {
      const output = join(directory, `${name}.txt`);
      const script = `const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.resume();let data='';process.stdin.on('data',chunk=>{data+=chunk;if(data.includes(']10;rgb:')&&data.includes(']11;rgb:'))fs.writeFileSync(${JSON.stringify(output)},JSON.stringify({replies:data,colorFgBg:process.env.COLORFGBG,termProgram:process.env.TERM_PROGRAM,termSessionId:process.env.TERM_SESSION_ID}))});process.stdout.write('\\x1b]10;?\\x07\\x1b]11;?\\x07');setInterval(()=>{},1000);`;
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', terminalAppearance: appearance });
      const created = await service.create(project, { kind: 'native', sessionId: session.id, launchSpec: { command: process.execPath, args: ['-e', script], cwd: directory } });
      cleanups.push(async () => { await service.stop(created.id).catch(() => undefined); });
      await vi.waitFor(() => expect(existsSync(output)).toBe(true), { timeout: 5000 });
      const { replies, colorFgBg, termProgram, termSessionId } = JSON.parse(readFileSync(output, 'utf8')) as {
        replies: string; colorFgBg?: string; termProgram?: string; termSessionId?: string;
      };
      const rgb = (color: string) => color.slice(1).match(/../g)!.map(value => value + value).join('/');
      expect(replies).toContain(`]10;rgb:${rgb(appearance.foreground)}`);
      expect(replies).toContain(`]11;rgb:${rgb(appearance.background)}`);
      expect(colorFgBg).toBe(expectedColorFgBg);
      expect(termProgram).not.toBe('host-terminal');
      expect(termSessionId).toBeUndefined();
      expect(created.appearance).toEqual(appearance);
      return { session, created };
    };
    execFileSync('tmux', ['-S', service.socket, 'set-environment', '-g', 'COLORFGBG', '0;15', ';', 'set-environment', '-g', 'TERM_PROGRAM', 'host-terminal', ';', 'set-environment', '-g', 'TERM_SESSION_ID', 'host-session']);
    const [first, second] = await Promise.all([launch(light, 'light', '0;15'), launch(dark, 'dark', '15;0')]);
    store.updateSession(first.session.id, { terminalAppearance: dark });
    store.updateSession(second.session.id, { terminalAppearance: light });
    expect((await service.get(first.created.id)).appearance).toEqual(light);
    // Records from older versions did not store a process appearance; never infer it from today's UI.
    const { appearance: _appearance, ...legacy } = store.getTerminal(second.created.id);
    store.saveTerminal(legacy);
    await service.closeAll();
    const restored = new TerminalService(store, { stateDir: join(directory, 'state') });
    cleanups.push(async () => { await restored.stop(first.created.id); await restored.stop(second.created.id); await restored.closeAll(); });
    expect((await restored.get(first.created.id)).appearance).toEqual(light);
    expect((await restored.get(second.created.id)).appearance).toBeUndefined();
  });

  it('refuses a warm process with another appearance and permits an exact match', async () => {
    const { service, store, terminal } = await shell();
    // Written as an earlier version did: the chat id under its old name.
    const warmup = { ownerToken: 'appearance-owner', resourceKey: 'appearance-resource', cursorSessionId: 'appearance-chat', expiresAt: Date.now() + 60_000 };
    store.saveTerminal({ ...terminal, kind: 'cursor', warmup } as typeof terminal);
    const different = store.createSession({ projectId: terminal.projectId, kind: 'native', terminalAppearance: { foreground: '#222222', background: '#ffffff' } });
    await expect(service.claimWarmup(terminal.id, { ...warmup, sessionId: different.id })).rejects.toMatchObject({ code: 'WARMUP_APPEARANCE_MISMATCH' });
    expect(store.getTerminal(terminal.id).sessionId).toBeUndefined();
    const matching = store.createSession({ projectId: terminal.projectId, kind: 'native' });
    expect((await service.claimWarmup(terminal.id, { ...warmup, sessionId: matching.id })).sessionId).toBe(matching.id);
  });

  it('keeps a CLI model rejection after the terminal exits and the database reopens', async () => {
    const { store, session, terminal, database } = await cursor([
      "printf '\u001b[31mCannot use this '",
      "printf 'model: retired-model. Available models: auto, other-models\u001b[0m\\n'",
      'exit 1',
    ].join('\n'), { exitBeforeAttach: true });
    await vi.waitFor(() => expect(store.getSession(session.id).state).toBe('failed'), { timeout: 5_000 });
    expect(store.getTerminal(terminal.id).state).toBe('exited');
    const saved = store.getSession(session.id);
    expect(saved.error).toContain('Cannot use this model: retired-model.');
    expect(saved.error).not.toContain('Available models');
    expect(saved.error).not.toContain('\u001b');
    const reopened = new Store(database);
    try { expect(reopened.getSession(session.id).error).toBe(saved.error); }
    finally { reopened.close(); }
  });

  it('isolates the private launch credential and redacts it before persisting a CLI startup failure', async () => {
    const { service, store, session, terminal, database, advance } = await cursor("gate step\nprintf 'Error: gateway rejected %s\\n' \"$CURSOR_API_KEY\"\ngate exit\nexit 1");
    const project = store.getProject(session.projectId);
    const sibling = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const probe = join(dirname(database), 'sibling-env');
    const other = await service.create(project, {
      kind: 'native', sessionId: sibling.id,
      launchSpec: {
        command: process.execPath, cwd: project.cwd,
        args: ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.env.CURSOR_API_KEY === undefined)); setInterval(() => {}, 1000)", probe],
      },
    });
    cleanups.push(() => service.stop(other.id));
    await vi.waitFor(() => expect(readFileSync(probe, 'utf8')).toBe('true'), { timeout: 5_000 });
    await advance('step');
    await vi.waitFor(async () => expect(await service.screen(terminal.id, { fresh: true })).toContain('Error: gateway rejected'), { timeout: 5_000 });
    await advance('exit');
    await vi.waitFor(() => expect(store.getSession(session.id).state).toBe('failed'), { timeout: 5_000 });
    expect(store.getSession(session.id).error).toContain('gateway rejected [REDACTED]');
    expect(store.getSession(session.id).error).not.toContain('opaque-private-test-key');
  });

  it('starts tmux without secrets and delivers concurrent launch credentials by exact environment name', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-launch-env-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), ephemeral: true });
    const key = 'RIFFET_PANE_TOKEN';
    const longerKey = `LONG_${key}`;
    mkdirSync(join(directory, 'tmux'));
    writeFileSync(join(directory, 'tmux', 'tmux.conf'), [
      `set-option -ga update-environment ${longerKey}`,
      `if-shell -F '#{${key}}' 'set-option -g @riffet-test-config leaked' 'set-option -g @riffet-test-config clean'`,
    ].join('\n') + '\n');
    vi.stubEnv('XDG_CONFIG_HOME', directory);
    cleanups.push(async () => {
      try { await service.closeAll(); }
      finally { vi.unstubAllEnvs(); store.close(); rmSync(directory, { recursive: true, force: true }); }
    });
    const project = store.createProject(directory, 'isolated launch environments');
    const launch = (label: string, env: Record<string, string>) => {
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
      return service.create(project, {
        kind: 'native', sessionId: session.id,
        launchSpec: {
          command: process.execPath, cwd: directory, secretEnv: env,
          args: ['-e', `require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.env.${key}, process.env.${longerKey}])); setInterval(() => {}, 1000)`, join(directory, label)],
        },
      });
    };
    await Promise.all([
      launch('first', { [key]: 'first-test-value' }),
      launch('second', { [key]: 'second-test-value', [longerKey]: 'long-test-value' }),
    ]);
    const config = execFileSync('tmux', ['-S', service.socket, 'show-options', '-gv', '@riffet-test-config'], { encoding: 'utf8' });
    expect(config.trim()).toBe('clean');
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(join(directory, 'first'), 'utf8'))).toEqual(['first-test-value', null]);
      expect(JSON.parse(readFileSync(join(directory, 'second'), 'utf8'))).toEqual(['second-test-value', 'long-test-value']);
    }, { timeout: 5_000 });
  });

  it('reads the startup error from the dead pane when the CLI failed while no stream was attached', async () => {
    const { service, store, session, terminal, database, tmux, advance } = await cursor("gate step\nprintf 'Error: gateway rejected opaque-private-test-key\\n'\nexit 1");
    await tmux(['set-hook', '-t', terminalName(terminal.id), 'pane-died[1]', 'wait-for -S test-pane-died']);
    await service.closeAll();
    const directory = dirname(database);
    await advance('step');
    // The pane is dead before anything attaches: the error is only on the retained screen.
    await tmux(['wait-for', 'test-pane-died']);
    const restored = new TerminalService(store, { stateDir: join(directory, 'state'), behaviour: { resolve: () => agentPanes, launchEnv: () => ({ managed: ['CURSOR_API_KEY'], secrets: ['CURSOR_API_KEY'] }) } });
    cleanups.push(async () => { await restored.closeAll(); });
    await vi.waitFor(async () => {
      await restored.get(terminal.id);
      expect(store.getSession(session.id).state).toBe('failed');
    }, { timeout: 5_000 });
    expect(store.getSession(session.id).error).toContain('gateway rejected [REDACTED]');
  });

  it('does not reinterpret output from an already ready CLI as a startup failure', async () => {
    const { service, store, session, terminal, advance } = await cursor([
      "printf '  → Plan, search, build anything\\n'",
      "printf 'Error: an example quoted in the conversation\\n'",
      'gate exit',
      'exit 0',
    ].join('\n'));
    await vi.waitFor(async () => {
      const screen = await service.screen(terminal.id, { fresh: true });
      expect(screen).toContain('Plan, search, build anything');
      expect(screen).toContain('an example quoted in the conversation');
    }, { timeout: 5_000 });
    await advance('exit');
    await vi.waitFor(() => expect(store.getTerminal(terminal.id).state).toBe('exited'), { timeout: 5_000 });
    expect(store.getSession(session.id).state).toBe('idle');
    expect(store.getSession(session.id).error).toBeUndefined();

    // When control mode attaches after the ready prompt was already painted (initial attach race
    // or server reattach), the live stream only observes later output; exit handling must still
    // check the retained pane for readiness before reporting a startup failure.
    const reattached = await cursor([
      "printf '  → Plan, search, build anything\\n'",
      'gate step',
      "printf 'Error: an example quoted after reattach\\n'",
      'gate exit',
      'exit 0',
    ].join('\n'));
    await vi.waitFor(async () => expect(await reattached.service.screen(reattached.terminal.id)).toContain('Plan, search, build anything'), { timeout: 5_000 });
    await reattached.service.closeAll();
    const reattachedDir = dirname(reattached.database);
    const restored = new TerminalService(reattached.store, {
      stateDir: join(reattachedDir, 'state'),
      behaviour: { resolve: () => agentPanes, launchEnv: () => ({ managed: ['CURSOR_API_KEY'], secrets: ['CURSOR_API_KEY'] }) },
    });
    cleanups.push(async () => { await restored.closeAll(); });
    const seen: TerminalServerMessage[] = [];
    const unsubscribe = restored.subscribe(reattached.terminal.id, message => seen.push(message), { protocol: 3 });
    cleanups.push(unsubscribe);
    await vi.waitFor(() => expect(seen.some(message => message.type === 'snapshot')).toBe(true), { timeout: 5_000 });
    await reattached.advance('step');
    await vi.waitFor(async () => expect(await restored.screen(reattached.terminal.id, { fresh: true })).toContain('an example quoted after reattach'), { timeout: 5_000 });
    await reattached.advance('exit');
    await vi.waitFor(() => expect(reattached.store.getTerminal(reattached.terminal.id).state).toBe('exited'), { timeout: 5_000 });
    expect(reattached.store.getSession(reattached.session.id).state).toBe('idle');
    expect(reattached.store.getSession(reattached.session.id).error).toBeUndefined();
  });

  it('keeps starting on default native terminal attach and preserves idle when preserveSessionState is set', async () => {
    const { service, store, directory, terminal } = await shell();
    const project = store.getProject(terminal.projectId);
    const keepAlive = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: directory };

    const booting = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude' });
    const bootingTerm = await service.create(project, { kind: 'native', sessionId: booting.id, launchSpec: keepAlive });
    cleanups.push(async () => { await service.stop(bootingTerm.id).catch(() => undefined); });
    expect(store.getSession(booting.id).state).toBe('starting');

    const companion = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    expect(companion.state).toBe('idle');
    const companionTerm = await service.create(project, { kind: 'native', sessionId: companion.id, preserveSessionState: true, launchSpec: keepAlive });
    cleanups.push(async () => { await service.stop(companionTerm.id).catch(() => undefined); });
    expect(store.getSession(companion.id).state).toBe('idle');
  });

  it('seeds a fresh grid and the pane\'s own paste mode before deltas without losing background cells or continued SGR', async () => {
    const { service, terminal } = await shell();
    const red = 'A'.repeat(160);
    await service.paste(terminal.id, `printf '\\033[?2004h\\033[2J\\033[H\\033[48;2;60;60;60m\\033[2KINPUT\\033[0m\\033[3;1H\\033[31m${red}\\033[0m'`, true);
    await vi.waitFor(async () => expect(await service.screen(terminal.id)).toContain('INPUT'));
    await sleep(200);
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message));
    cleanups.push(unsubscribe);
    await vi.waitFor(() => expect(messages.some(message => message.type === 'snapshot')).toBe(true));
    const snapshot = messages.find(message => message.type === 'snapshot')!;
    if (snapshot.type !== 'snapshot') throw new Error('snapshot missing');
    expect(messages.filter(message => message.type === 'output')).toHaveLength(0);
    expect(snapshot).toMatchObject({ cols: 80, rows: 10 });
    expect(snapshot.streamId).toBeTruthy();
    const { Terminal } = createRequire(import.meta.url)('@xterm/xterm') as typeof import('@xterm/xterm');
    const emulator = new Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true });
    try {
      await new Promise<void>(done => emulator.write(snapshot.data, done));
      expect(emulator.buffer.active.getLine(0)!.getCell(29)!.getBgColor()).toBe(0x3c3c3c);
      expect(emulator.buffer.active.getLine(2)!.getCell(79)!.getFgColor()).toBe(1);
      expect(emulator.buffer.active.getLine(3)!.getCell(0)!.getFgColor()).toBe(1);
      expect(emulator.modes.bracketedPasteMode).toBe(true);
      await service.paste(terminal.id, 'echo NEXT_OUTPUT', true);
      await vi.waitFor(() => expect(messages.some(message => message.type === 'output')).toBe(true));
      for (const message of messages) if (message.type === 'output') {
        expect(message.streamId).toBe(snapshot.streamId);
        expect(message.sequence).toBeGreaterThan(snapshot.sequence);
      }
    } finally { emulator.dispose(); }
  });

  it('reestablishes a new stream after daemon restart and admits viewers while a pane keeps printing', async () => {
    const { service, store, directory, terminal } = await shell();
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message));
    cleanups.push(unsubscribe);
    await vi.waitFor(() => expect(messages.some(message => message.type === 'snapshot')).toBe(true));
    const oldStream = messages.find(message => message.type === 'snapshot');
    await service.closeAll();
    const restored = new TerminalService(store, { stateDir: join(directory, 'state') });
    cleanups.push(async () => { await restored.stop(terminal.id).catch(() => undefined); await restored.closeAll(); });
    const restoredMessages: TerminalServerMessage[] = [];
    await restored.get(terminal.id);
    // A viewer is admitted while the pane keeps printing.
    await restored.paste(terminal.id, "while :; do printf 'CONTINUOUS_OUTPUT\\n'; sleep 0.005; done", true);
    const stopWatching = restored.subscribe(terminal.id, message => restoredMessages.push(message));
    cleanups.push(stopWatching);
    await vi.waitFor(() => expect(restoredMessages.some(message => message.type === 'snapshot')).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(restoredMessages.some(message => message.type === 'output')).toBe(true), { timeout: 3000 });
    const snapshot = restoredMessages.find(message => message.type === 'snapshot');
    expect(snapshot?.type === 'snapshot' && snapshot.streamId).not.toBe(oldStream?.type === 'snapshot' && oldStream.streamId);
    expect((await restored.get(terminal.id)).state).toBe('running');
  });

  it('delivers final error output before exit to a viewer that has not been seeded yet', async () => {
    const { service, terminal } = await shell();
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message), { protocol: 3 });
    cleanups.push(unsubscribe);
    await service.paste(terminal.id, "printf 'FATAL_ERROR_DETAILS\\n'; exit 7", true);
    await vi.waitFor(() => expect(messages.some(message => message.type === 'exit')).toBe(true), { timeout: 5000 });
    const exitIndex = messages.findIndex(message => message.type === 'exit');
    const finalIndex = messages.findLastIndex(message => message.type === 'snapshot' && message.data.includes('FATAL_ERROR_DETAILS'));
    expect(finalIndex).toBeGreaterThanOrEqual(0);
    expect(finalIndex).toBeLessThan(exitIndex);
    expect(messages[exitIndex]).toMatchObject({ exitCode: 7 });
    expect((await service.get(terminal.id)).exitCode).toBe(7);
  });

  it('persists the pane exit status and rejects an attachment paste after its input lease changes', async () => {
    const { service, terminal } = await shell();
    const first = await service.claim(terminal.id, 'first', true);
    await service.claim(terminal.id, 'second', true);
    await expect(service.pasteAttachmentsWithLease(terminal.id, 'first', first.epoch, '/tmp/image.png')).rejects.toMatchObject({ code: 'TERMINAL_CONTROL_STALE' });
    const owner = await service.claim(terminal.id, 'second', true);
    let revoked = false;
    let scheduled = false;
    const beforeWrite = vi.fn();
    const authorize = () => {
      if (revoked) throw new Error('AUTH_REVOKED');
      if (!scheduled) { scheduled = true; setTimeout(() => { revoked = true; }, 0); }
    };
    await expect(service.pasteAttachmentsWithLease(terminal.id, 'second', owner.epoch, '/tmp/revoked-image.png', authorize, beforeWrite)).rejects.toThrow('AUTH_REVOKED');
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(await service.screen(terminal.id)).not.toContain('/tmp/revoked-image.png');
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message));
    cleanups.push(unsubscribe);
    await service.paste(terminal.id, 'exit 7', true);
    await vi.waitFor(async () => expect((await service.get(terminal.id)).exitCode).toBe(7), { timeout: 5_000 });
    expect(messages.find(message => message.type === 'exit')).toMatchObject({ exitCode: 7 });
    const signaled = await shell();
    await signaled.service.paste(signaled.terminal.id, 'kill -KILL $$', true);
    await vi.waitFor(async () => expect((await signaled.service.get(signaled.terminal.id)).exitCode).toBe(137), { timeout: 5_000 });
  });

  it('sends only the lines added since the known version, and the whole history otherwise', async () => {
    const { service, terminal, print } = await shell();
    await print(1, 300);
    const full = await service.history(terminal.id);
    expect(full.append).toBeUndefined();
    expect(full.text!.split('\n').map(line => line.trimEnd())).toContain('150');

    await print(301, 350);
    const tail = await service.history(terminal.id, full.version, true);
    expect(tail.append).toBe(true);
    const added = tail.text!.trimEnd().split('\n').map(line => line.trimEnd());
    expect(added).toContain('320');
    expect(added).not.toContain('150');
    // The tail continues the history exactly where the known version ended.
    const plain = (text: string) => text.trimEnd().split('\n').map(line => line.replace(/\x1b\[[\d;:]*m/g, '').trimEnd());
    const joined = plain(full.text! + tail.text!);
    const again = plain((await service.history(terminal.id)).text!);
    expect(joined).toEqual(again);

    // Unchanged: nothing is sent. Without `tail`, or with a version from elsewhere: the whole history.
    expect(await service.history(terminal.id, tail.version, true)).toEqual({ version: tail.version, cols: 80 });
    expect((await service.history(terminal.id, full.version)).append).toBeUndefined();
    expect((await service.history(terminal.id, '999999:1', true)).append).toBeUndefined();
    // Old joined-text caches and rows from a different width must be replaced, not appended.
    expect((await service.history(terminal.id, full.version.split(':').slice(0, 2).join(':'), true)).append).toBeUndefined();
    expect((await service.history(terminal.id, full.version.replace(':80:cells-v1', ':40:cells-v1'), true)).append).toBeUndefined();
    // Output arriving between the version query and the capture moves the tail's origin. A busy
    // pane must still get a tail, cut at the size the capture itself reports, with nothing skipped
    // or repeated.
    await print(351, 355);
    const runner = service as unknown as { runTmux: (...args: [string[], ...unknown[]]) => Promise<string> };
    const runTmux = runner.runTmux.bind(runner);
    let advanced = false;
    const capture = vi.spyOn(runner, 'runTmux').mockImplementation(async (...args) => {
      if (!advanced && args[0].includes('capture-pane')) { advanced = true; await print(356, 380); }
      return runTmux(...args);
    });
    try {
      const moved = await service.history(terminal.id, tail.version, true);
      expect(advanced).toBe(true);
      expect(moved.append).toBe(true);
      const rows = plain(full.text! + tail.text! + moved.text!);
      const whole = plain((await service.history(terminal.id)).text!);
      expect(rows).toEqual(whole.slice(0, rows.length));
      expect(rows).toContain('365');
    } finally { capture.mockRestore(); }

    // tmux states a full-row background once and carries it across rows (a diff block); a tail cut
    // inside that run must restate it.
    await service.paste(terminal.id, "printf '\\033[41m'; for i in $(seq 361 400); do printf '%s\\033[K\\n' $i; done; printf '\\033[0m'", true);
    await vi.waitFor(async () => expect((await service.screen(terminal.id))?.split(/\r?\n/).some(line => line.trim() === '400')).toBe(true));
    const block = await service.history(terminal.id);
    await print(401, 440);
    const carried = await service.history(terminal.id, block.version, true);
    expect(carried.append).toBe(true);
    const lead = /^(?:\x1b\[[\d;:]*m)*/.exec(carried.text!)![0];
    expect(lead.match(/\x1b\[([\d;:]*)m/g)!.some(code => code.slice(2, -1).split(';').includes('41'))).toBe(true);
  }, 30_000);

  it('preserves erased background cells and physical wrap boundaries in history without extending inline highlights', async () => {
    const { service, terminal, directory } = await shell();
    const script = join(directory, 'history-background.sh');
    writeFileSync(script, [
      "printf '\\033[2J\\033[H'",
      "printf '\\033[48;2;33;58;43m\\033[2K+ short\\033[0m\\r\\n'",
      "printf '\\033[48;2;33;58;43m\\033[2K+ a longer added line\\033[0m\\r\\n'",
      "printf '\\033[48;2;74;33;26m\\033[2K- removed\\033[0m\\r\\n'",
      "printf 'inline \\033[48;2;33;58;43mTAG\\033[0m tail\\r\\n'",
      `printf '\\033[31m${'A'.repeat(160)}\\033[0m\\r\\n'`,
      'seq 1 20',
      "printf 'HISTORY_RECT_READY\\n'",
    ].join('\n'));
    await service.paste(terminal.id, `sh '${script}'`, true);
    await vi.waitFor(async () => expect(await service.screen(terminal.id)).toContain('HISTORY_RECT_READY'));
    const captured = await service.history(terminal.id);
    const { Terminal } = createRequire(import.meta.url)('@xterm/xterm') as typeof import('@xterm/xterm');
    const emulator = new Terminal({ cols: 80, rows: 1, scrollback: 100, convertEol: true, allowProposedApi: true });
    try {
      await new Promise<void>(done => emulator.write(captured.text!, done));
      const lines = Array.from({ length: emulator.buffer.active.length }, (_, index) => emulator.buffer.active.getLine(index)!);
      for (const [prefix, background] of [['+ short', 0x213a2b], ['+ a longer', 0x213a2b], ['- removed', 0x4a211a]] as const) {
        const row = lines.find(line => line.translateToString(true).startsWith(prefix))!;
        expect(row).toBeDefined();
        expect(row.getCell(79)!.getBgColor()).toBe(background);
        expect(row.getCell(79)!.getChars()).toBe(' ');
      }
      const inline = lines.find(line => line.translateToString(true).startsWith('inline '))!;
      expect(inline.getCell(7)!.getBgColor()).toBe(0x213a2b);
      expect(inline.getCell(11)!.isBgDefault()).toBe(true);
      // Unwritten padding belongs to the parser, not the capture. Web ignores null cells;
      // actual spaces with backgrounds must survive so they can paint the full diff row.
      expect(inline.getCell(79)!.getChars() === '' || inline.getCell(79)!.isBgDefault()).toBe(true);
      const wrapped = lines.filter(line => line.translateToString(true) === 'A'.repeat(80));
      expect(wrapped).toHaveLength(2);
      expect(wrapped.every(line => line.getCell(0)!.getFgColor() === 1 && line.getCell(79)!.getFgColor() === 1)).toBe(true);
    } finally { emulator.dispose(); }
  });

  it('captures a full scrollback larger than one MiB', async () => {
    const { service, terminal } = await shell();
    // Sixteen truecolor words per row: each row costs several hundred bytes with its SGR.
    await service.paste(terminal.id, "awk 'BEGIN { for (i=0; i<12000; i++) { line=\"\"; for (k=0; k<16; k++) line = line sprintf(\"\\033[38;2;%d;%d;%dm%04d\", k*16, k*7, 255-k, i % 10000); printf \"%s\\033[0m\\n\", line }; print \"HISTORY_READY\" }'", true);
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await service.screen(terminal.id))?.split(/\r?\n/).some(line => line.trim() === 'HISTORY_READY')) { ready = true; break; }
      await sleep(100);
    }
    expect(ready).toBe(true);
    const captured = await service.history(terminal.id);
    expect(Buffer.byteLength(captured.text!)).toBeGreaterThan(1024 * 1024);
    expect(captured.text).toContain('1999');
    expect(await service.history(terminal.id, captured.version, true)).toEqual({ version: captured.version, cols: 80 });
    // A seed over the 2M-char limit is not itself a reason to reseed: the output after it flows on.
    const seen: TerminalServerMessage[] = [];
    const subscription = service.subscribe(terminal.id, message => { seen.push(message); if (message.type === 'snapshot' || message.type === 'output') subscription.ack(message.data.length); }, { protocol: 3 });
    cleanups.push(subscription);
    await vi.waitFor(() => expect(seen.some(message => message.type === 'snapshot')).toBe(true), { timeout: 10_000 });
    expect(seen.find(message => message.type === 'snapshot')).toMatchObject({ data: expect.stringMatching(/^[^]{2000001,}$/) });
    await service.paste(terminal.id, 'echo AFTER_SEED', true);
    await vi.waitFor(() => expect(seen.some(message => message.type === 'output' && message.data.includes('AFTER_SEED'))).toBe(true));
    expect(seen.filter(message => message.type === 'snapshot')).toHaveLength(1);
  }, 30_000);

  /** A client emulator fed the way a protocol 3 client feeds its own: every snapshot replaces it, every output continues it. */
  function viewer(service: TerminalService, terminalId: string) {
    const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
    const emulator = new Terminal({ cols: 80, rows: 10, scrollback: 10_000, allowProposedApi: true });
    const messages: TerminalServerMessage[] = [];
    let chain = Promise.resolve();
    const write = (data: string) => new Promise<void>(done => emulator.write(data, done));
    const subscription = service.subscribe(terminalId, message => {
      messages.push(message);
      if (message.type === 'snapshot') chain = chain.then(async () => { emulator.reset(); emulator.resize(message.cols, message.rows); await write(message.data); subscription.ack(message.data.length); });
      else if (message.type === 'output') chain = chain.then(async () => { await write(message.data); subscription.ack(message.data.length); });
    }, { protocol: 3 });
    cleanups.push(subscription);
    return { emulator, messages, settled: async () => { await chain; await write(''); } };
  }

  it('keeps a mid-stream viewer identical to tmux across alternate screens, scroll regions and wide text', async () => {
    const { service, terminal, directory } = await shell();
    const socket = (service as unknown as { socketPath: string }).socketPath;
    const target = `cw-${terminal.id.replaceAll('-', '').slice(0, 20)}`;
    const tmux = (...args: string[]) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const script = join(directory, 'parity.sh');
    writeFileSync(script, [
      'for i in $(seq 1 450); do printf "\\033[3%dm\u884c%d \u4e2d\u6587 line %d\\033[0m\\n" $((i % 7 + 1)) $i $i; if [ $((i % 25)) = 0 ]; then sleep 0.05; fi; done',
      'printf "%s\\n" "$(seq -s "" 1 70 | cut -c1-170)"',
      // A full-width coloured row, then a shorter one that switches the colour off: the carried style must not leak into it.
      'printf "\\033[42m%80s\\n\\033[49mshort\\n\\033[41;1mpartial\\033[K\\n\\033[0mnext\\n\\033[48;2;10;20;30m%80s\\n\\033[0mend\\n" "" ""',
      'printf "\\033[?1049h\\033[2J\\033[H\\033[3;8r\\033[3;1H"',
      'for i in $(seq 1 30); do printf "region %d \u65e5\u672c\u8a9e\\r\\n" $i; done',
      'printf "\\033[1;1HALT_TOP\\033[10;1HALT_BOTTOM\\033[5;10HALT_READY"',
      'sleep 2',
      'for i in 31 32 33; do printf "\\033[8;1H\\nregion %d" $i; done',
      'sleep 1',
      'printf "\\033[r\\033[?1049l"',
      'for i in $(seq 1 50); do printf "\\033[1;3%dmpost %d \u4e2d\\033[0m\\n" $((i % 7 + 1)) $i; done',
      'printf "DONE\\n"',
    ].join('\n'));
    // The same program on a plain stream is the reference for every cell the viewers hold.
    const reference = promisify(execFile)('sh', [script], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const rowsOf = (buffer: { length: number; getLine(index: number): { translateToString(trimRight?: boolean): string } | undefined }) =>
      Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)!.translateToString(true).trimEnd());
    const trimBlank = (rows: string[]) => { while (rows.length && rows.at(-1) === '') rows.pop(); return rows; };
    const screenHas = async (text: string) => (await service.screen(terminal.id))?.includes(text) ?? false;

    await service.paste(terminal.id, `sh '${script}'; sleep 30`, true);
    await vi.waitFor(async () => expect(await screenHas('line 200')).toBe(true), { timeout: 10_000, interval: 20 });
    const early = viewer(service, terminal.id);
    await vi.waitFor(async () => expect(await screenHas('ALT_READY')).toBe(true), { timeout: 10_000, interval: 20 });
    const inAlternate = viewer(service, terminal.id);
    await vi.waitFor(() => expect(inAlternate.messages.some(message => message.type === 'snapshot')).toBe(true));
    await inAlternate.settled();
    // The alternate screen, its saved cursor and the scroll region, seen mid-way.
    expect(inAlternate.emulator.buffer.active.type).toBe('alternate');
    expect(tmux('display-message', '-p', '-t', target, '#{alternate_on}').trim()).toBe('1');
    expect(trimBlank(rowsOf(inAlternate.emulator.buffer.active))).toEqual(trimBlank(tmux('capture-pane', '-p', '-N', '-t', target).split('\n').slice(0, -1).map(row => row.trimEnd())));

    await vi.waitFor(async () => expect(await screenHas('DONE')).toBe(true), { timeout: 15_000, interval: 50 });
    await sleep(400);
    const expected = tmux('capture-pane', '-p', '-N', '-S', '-', '-E', '-', '-t', target).split('\n').slice(0, -1).map(row => row.trimEnd());
    const [cursorX, cursorY, alternate] = tmux('display-message', '-p', '-t', target, '#{cursor_x} #{cursor_y} #{alternate_on}').trim().split(' ');
    for (const client of [early, inAlternate]) {
      await client.settled();
      expect(client.emulator.buffer.active.type).toBe('normal');
      expect(alternate).toBe('0');
      expect(rowsOf(client.emulator.buffer.normal)).toEqual(expected);
      expect([client.emulator.buffer.active.cursorX, client.emulator.buffer.active.cursorY]).toEqual([Number(cursorX), Number(cursorY)]);
    }
    expect(expected.length).toBeGreaterThan(450);
    // Colour modes and values of every cell, not only the text: a row's style must not spill into the next.
    const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
    const { stdout } = await reference;
    const plain = new Terminal({ cols: 80, rows: 10, scrollback: 10_000, convertEol: true, allowProposedApi: true });
    await new Promise<void>(done => plain.write(stdout, done));
    const cellsOf = (buffer: typeof plain.buffer.normal, from: number) => Array.from({ length: buffer.length - from }, (_, row) => {
      const line = buffer.getLine(from + row)!;
      return Array.from({ length: 80 }, (_, x) => {
        const cell = line.getCell(x)!, ch = cell.getChars() || ' ', bg = `${cell.getBgColorMode()}:${cell.getBgColor()}`;
        // A space's foreground is invisible, and tmux and a raw stream differ on it.
        return ch === ' ' ? ` ${bg}` : `${ch}|${cell.getFgColorMode()}:${cell.getFgColor()}|${bg}|${cell.isBold()}${cell.isInverse()}${cell.isUnderline()}`;
      });
    });
    const wanted = cellsOf(plain.buffer.normal, 0);
    for (const client of [early, inAlternate]) {
      const held = client.emulator.buffer.normal;
      const got = cellsOf(held, held.length - wanted.length);
      const wrong = got.findIndex((row, index) => row.join(',') !== wanted[index]!.join(','));
      expect(wrong, `row ${wrong}: ${wrong < 0 ? '' : got[wrong]!.join(',')}\nwanted ${wrong < 0 ? '' : wanted[wrong]!.join(',')}`).toBe(-1);
      client.emulator.dispose();
    }
    plain.dispose();
  }, 40_000);

  it('hands a launch argument with line breaks or a trailing semicolon to the CLI unchanged', async () => {
    const { service, store, directory, terminal } = await shell();
    const output = join(directory, 'argv.json');
    const script = `require('node:fs').writeFileSync(${JSON.stringify(output)},JSON.stringify(process.argv.slice(1)))`;
    const args = ['first line\nsecond line', 'ends with;', 'ends with\\;'];
    const session = store.createSession({ projectId: terminal.projectId, kind: 'native', backendId: 'codex' });
    const raw = await service.create(store.getProject(terminal.projectId), { kind: 'native', sessionId: session.id, launchSpec: { command: process.execPath, args: ['-e', script, ...args], cwd: directory } });
    cleanups.push(async () => { await service.stop(raw.id).catch(() => undefined); });
    await vi.waitFor(() => expect(existsSync(output)).toBe(true), { timeout: 5000 });
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual(args);
  });

  it('delivers input bytes to the CLI exactly, in order and across the 512-byte command chunks', async () => {
    const { service, store, directory, terminal } = await shell();
    const output = join(directory, 'input-bytes.txt');
    const script = `const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',chunk=>fs.appendFileSync(${JSON.stringify(output)},chunk.toString('hex')));fs.writeFileSync(${JSON.stringify(join(directory, 'input-ready'))},'');setInterval(()=>{},1000);`;
    const session = store.createSession({ projectId: terminal.projectId, kind: 'native', backendId: 'codex' });
    const raw = await service.create(store.getProject(terminal.projectId), { kind: 'native', sessionId: session.id, launchSpec: { command: process.execPath, args: ['-e', script], cwd: directory } });
    cleanups.push(async () => { await service.stop(raw.id).catch(() => undefined); });
    await vi.waitFor(() => expect(existsSync(join(directory, 'input-ready'))).toBe(true), { timeout: 5000 });
    const owner = await service.claim(raw.id, 'typist', true);
    const data = 'a\u4e2d\u001b[A\u001b[200~p\u001b[201~\u001b[<0;10;5M\r' + '\u65e5\u672c\u8a9e'.repeat(400) + '\u0003';
    await service.input(raw.id, 'typist', owner.epoch, data);
    await vi.waitFor(() => expect(readFileSync(output, 'utf8')).toBe(Buffer.from(data).toString('hex')), { timeout: 5000 });
  });

  it('strips embedded ESC bracketed-paste markers during paste while preserving printable text', async () => {
    const { service, store, directory, terminal } = await shell();
    const output = join(directory, 'paste-bytes.txt');
    const script = `const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('\\x1b[?2004h');process.stdin.on('data',chunk=>fs.appendFileSync(${JSON.stringify(output)},chunk.toString('utf8')));fs.writeFileSync(${JSON.stringify(join(directory, 'paste-ready'))},'');setInterval(()=>{},1000);`;
    const session = store.createSession({ projectId: terminal.projectId, kind: 'native', backendId: 'codex' });
    const raw = await service.create(store.getProject(terminal.projectId), { kind: 'native', sessionId: session.id, launchSpec: { command: process.execPath, args: ['-e', script], cwd: directory } });
    cleanups.push(async () => { await service.stop(raw.id).catch(() => undefined); });
    await vi.waitFor(() => expect(existsSync(join(directory, 'paste-ready'))).toBe(true), { timeout: 5000 });
    await service.paste(raw.id, 'before\x1b[201~mid\x1b[200~ESC[201~after', false);
    await vi.waitFor(() => expect(readFileSync(output, 'utf8')).toBe('\x1b[200~beforemidESC[201~after\x1b[201~'), { timeout: 5000 });
  });

  it('starts a viewer that stops acking over from a fresh snapshot while the CLI and other viewers keep going', async () => {
    const { service, terminal } = await shell();
    const stalled: TerminalServerMessage[] = [];
    const stalledSubscription = service.subscribe(terminal.id, message => stalled.push(message), { protocol: 3 });
    cleanups.push(stalledSubscription);
    const kept: TerminalServerMessage[] = [];
    const keptSubscription = service.subscribe(terminal.id, message => { kept.push(message); if (message.type !== 'state' && message.type !== 'error' && message.type !== 'exit') keptSubscription.ack(message.data.length); }, { protocol: 3 });
    cleanups.push(keptSubscription);
    await vi.waitFor(() => expect(stalled.some(message => message.type === 'snapshot')).toBe(true));
    await service.paste(terminal.id, "awk 'BEGIN { for (i=0; i<60000; i++) printf \"line %d %070d\\n\", i, i; print \"FLOW_DONE\" }'", true);
    // The CLI is never blocked by a viewer that does not read.
    await vi.waitFor(async () => expect(await service.screen(terminal.id)).toContain('FLOW_DONE'), { timeout: 20_000, interval: 50 });
    await vi.waitFor(() => {
      const last = stalled.findLastIndex(message => message.type === 'snapshot');
      expect(stalled.filter(message => message.type === 'snapshot').length).toBeGreaterThanOrEqual(2);
      expect(stalled.slice(last).map(message => 'data' in message ? message.data : '').join('')).toContain('FLOW_DONE');
    }, { timeout: 10_000 });
    expect(stalled.some(message => message.type === 'error' || message.type === 'exit')).toBe(false);
    await vi.waitFor(() => expect(kept.map(message => 'data' in message ? message.data : '').join('')).toContain('FLOW_DONE'));
    expect(kept.filter(message => message.type === 'snapshot')).toHaveLength(1);
  }, 40_000);

  it('applies modern tmux options, syncs pane metadata, and idle-detaches unwatched shells without killing them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-sota-m1-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), idleDetachMs: 150 });
    const project = store.createProject(directory, 'sota');
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    const terminal = await service.create(project, { kind: 'shell', cols: 80, rows: 12 });
    process.env.SHELL = previousShell;
    cleanups.push(async () => { await service.stop(terminal.id).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });

    const execAsync = promisify(execFile);
    const escapeTime = (await execAsync('tmux', ['-S', service.socket, 'show-option', '-sv', 'escape-time'])).stdout.trim();
    const focusEvents = (await execAsync('tmux', ['-S', service.socket, 'show-option', '-gv', 'focus-events'])).stdout.trim();
    expect(escapeTime).toBe('10');
    expect(focusEvents).toBe('on');

    // Subscribe once to capture initial seed metadata, then unsubscribe to let idle detach kick in.
    const seen: TerminalServerMessage[] = [];
    const sub = service.subscribe(terminal.id, message => seen.push(message), { protocol: 3 });
    await vi.waitFor(() => expect(seen.some(message => message.type === 'snapshot')).toBe(true), { timeout: 5000 });
    const afterSeed = store.getTerminal(terminal.id);
    expect(afterSeed.cwd).toBeTruthy();
    expect(afterSeed.foregroundCommand).toBeTruthy();
    sub();

    // Ordinary shell without viewers/observers detaches its control client after idleDetachMs, keeping the tmux session alive.
    await vi.waitFor(() => expect(store.getTerminal(terminal.id).state).toBe('detached'), { timeout: 5000 });
    const reattached: TerminalServerMessage[] = [];
    const sub2 = service.subscribe(terminal.id, message => reattached.push(message), { protocol: 3 });
    cleanups.push(sub2);
    await vi.waitFor(() => expect(reattached.some(message => message.type === 'snapshot')).toBe(true), { timeout: 5000 });
    expect(store.getTerminal(terminal.id).state).toBe('running');
  }, 20_000);

  it('injects non-invasive OSC 133/7 shell integration for zsh/bash and launches configured shell profiles', async () => {
    const shellBin = existsSync('/bin/zsh') ? '/bin/zsh' : existsSync('/bin/bash') ? '/bin/bash' : undefined;
    if (!shellBin) return;
    const directory = mkdtempSync(join(tmpdir(), 'riffet-sota-si-'));
    const subDir = join(directory, 'nested dir');
    mkdirSync(subDir, { recursive: true });
    const stateDir = join(directory, 'state');
    const store = new Store(join(directory, 'db.sqlite'));
    const settings = new SettingsService({ stateDir });
    settings.setSettings({
      terminal: {
        defaultShell: shellBin,
        shellIntegration: true,
        profiles: [
          { id: 'ops', name: 'Ops Shell', command: shellBin, cwd: subDir, env: { RIFFET_TEST_PROFILE: 'ops-ok' } },
        ],
      },
    });
    const service = new TerminalService(store, { stateDir, shellSettings: () => settings.getSettings().terminal });
    const project = store.createProject(directory, 'si');
    const created = await service.create(project, { kind: 'shell', profileId: 'ops', cols: 80, rows: 12 });
    cleanups.push(async () => { await service.stop(created.id).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    expect(created.title).toBe('Ops Shell');
    expect(created.cwd).toBe(subDir);

    const rawChunks: string[] = [];
    const sub = service.subscribe(created.id, message => {
      if (message.type === 'output' || message.type === 'snapshot') rawChunks.push(message.data);
    }, { protocol: 3 });
    cleanups.push(sub);

    try {
      await vi.waitFor(() => expect(rawChunks.join('')).toContain('\u001b]133;A'), { timeout: 2000 });
    } catch {
      // Initial prompt may have been painted before subscribe attached; tmux snapshots strip OSC 133.
      await service.paste(created.id, '', true);
      await vi.waitFor(() => expect(rawChunks.join('')).toContain('\u001b]133;A'), { timeout: 6000 });
    }
    await service.paste(created.id, 'printf "PROF=%s\\n" "$RIFFET_TEST_PROFILE"', true);
    await vi.waitFor(() => {
      const joined = rawChunks.join('');
      expect(joined).toContain('PROF=ops-ok');
      expect(joined).toContain('\u001b]133;C');
      expect(joined).toContain('\u001b]133;D;0');
      expect(joined).toContain('\u001b]7;file://');
    }, { timeout: 8000 });

    // Unknown profile fails cleanly with 404.
    await expect(service.create(project, { kind: 'shell', profileId: 'missing' })).rejects.toMatchObject({ code: 'TERMINAL_PROFILE_NOT_FOUND', statusCode: 404 });

    // Turning shellIntegration off suppresses injection without breaking launch.
    settings.setSettings({ terminal: { shellIntegration: false } });
    const plain = await service.create(project, { kind: 'shell', cols: 80, rows: 12 });
    cleanups.push(async () => { await service.stop(plain.id).catch(() => undefined); });
    const plainChunks: string[] = [];
    const plainSub = service.subscribe(plain.id, message => {
      if (message.type === 'output' || message.type === 'snapshot') plainChunks.push(message.data);
    }, { protocol: 3 });
    cleanups.push(plainSub);
    await service.paste(plain.id, 'printf "SI=%s\\n" "${RIFFET_SHELL_INTEGRATION:-off}"', true);
    await vi.waitFor(() => expect(plainChunks.join('')).toContain('SI=off'), { timeout: 8000 });
  }, 30_000);
});

describe('protocol 4 binary framing and OuterTerminalState resilience', () => {
  it('round-trips output, compressed snapshots, input and heartbeat frames', () => {
    const out = encodeOutputFrame(42, 'stream-a', 'hello 中文\u001b[32m!\u001b[0m');
    expect(decodeServerBinaryFrame(out)).toEqual({ type: 'output', sequence: 42, streamId: 'stream-a', data: 'hello 中文\u001b[32m!\u001b[0m' });

    const large = '\u001b[38;2;200;100;50m' + 'repeat-line-payload-0123456789\r\n'.repeat(400);
    const snap = encodeSnapshotFrame(9, 120, 40, 'stream-b', large);
    expect(snap.length).toBeLessThan(Buffer.byteLength(large, 'utf8') * 0.25);
    expect(decodeServerBinaryFrame(snap)).toEqual({ type: 'snapshot', sequence: 9, cols: 120, rows: 40, streamId: 'stream-b', data: large, compressed: true });

    const input = encodeInputFrame('web-1', 7, 'ls -la\r');
    expect(decodeClientBinaryFrame(input)).toEqual({ type: 'input', clientId: 'web-1', epoch: 7, data: 'ls -la\r' });

    const ping = encodePingFrame(123456789);
    expect(decodeClientBinaryFrame(ping)).toEqual({ type: 'ping', timestamp: 123456789 });
    const pong = encodePongFrame(123456789);
    expect(decodeServerBinaryFrame(pong)).toEqual({ type: 'pong', timestamp: 123456789 });
  });

  it('bounds unterminated escape sequences and extracts OSC 0/2/7 metadata', () => {
    const state = new OuterTerminalState();
    state.accept('\u001b[' + '1'.repeat(8192));
    state.accept('\u001b[?2004h\u001b]2;nvim app.ts\u0007\u001b]7;file://mac.local/Users/dev/my%20repo\u001b\\');
    expect(state.mode(2004)).toBe(true);
    expect(state.paneTitle).toBe('nvim app.ts');
    expect(state.cwd).toBe('/Users/dev/my repo');
    // OSC 133 boundaries decide whether closing a shell asks first; a split sequence still counts.
    expect(state.commandRunning).toBeUndefined();
    state.accept('\u001b]133;C\u0007sleep');
    expect(state.commandRunning).toBe(true);
    state.accept('\u001b]133;D;0\u0007\u001b]13');
    state.accept('3;A\u0007$ ');
    expect(state.commandRunning).toBe(false);
  });
});

describe('sendKeysLines UTF-8 chunking', () => {
  it('never splits multi-byte UTF-8 characters across 512-byte chunks', () => {
    const payload = `a${'中文🚀'.repeat(200)}`;
    const lines = sendKeysLines('%0', Buffer.from(payload, 'utf8'));
    expect(lines.length).toBeGreaterThan(1);
    const decodedChunks = lines.map(line => {
      const hex = line.replace(/^send-keys -H -t %0 /, '').trim().split(/\s+/).map(byte => Number.parseInt(byte, 16));
      return Buffer.from(hex).toString('utf8');
    });
    expect(decodedChunks.some(chunk => chunk.includes('\uFFFD'))).toBe(false);
    expect(decodedChunks.join('')).toBe(payload);
  });
});
