import { createRequire } from 'node:module';
import type { TerminalAppearance, TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeProcessAvailable } from '../process/index.js';
import { Store } from '../store.js';
import { SettingsService } from '../settings/index.js';
import { muxExecutable } from './mux-bin.js';
import { TerminalService, type TerminalBehaviour } from './service.js';
import { decodeClientBinaryFrame, decodeServerBinaryFrame, encodeInputFrame, encodeOutputFrame, encodePingFrame, encodePongFrame, encodeSnapshotFrame } from './wire.js';

const muxAvailable = Boolean(muxExecutable());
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

describe.skipIf(!muxAvailable)('TerminalService CLI lifecycle and streaming', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
    finally { vi.unstubAllEnvs(); }
  });

  async function shell() {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-history-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), ephemeral: true });
    const project = store.createProject(directory, 'history');
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    const terminal = await service.create(project, { kind: 'shell', cols: 80, rows: 10 });
    process.env.SHELL = previousShell;
    cleanups.push(async () => { await service.stop(terminal.id).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    return { service, store, directory, terminal };
  }

  async function cursor(script: string, { immediateStart = false } = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-cursor-exit-'));
    const database = join(directory, 'db.sqlite');
    const executable = join(directory, 'cursor');
    const gates = ['start', 'step', 'exit'] as const;
    execFileSync('mkfifo', gates.map(gate => join(directory, gate)));
    writeFileSync(
      executable,
      immediateStart
        ? `#!/bin/sh\ngate() { read -r ignored < "$1"; }\n${script}\n`
        : `#!/bin/sh\ngate() { read -r ignored < "$1"; }\ngate start\n${script}\n`,
      { mode: 0o700 },
    );
    const store = new Store(database);
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), behaviour: { resolve: () => agentPanes, launchEnv: () => ({ managed: ['CURSOR_API_KEY'], secrets: ['CURSOR_API_KEY'] }) } });
    let terminalId: string | undefined;
    cleanups.push(async () => { if (terminalId) await service.stop(terminalId).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const project = store.createProject(directory, 'cursor exit');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor' });
    const advance = (gate: typeof gates[number]) => vi.waitFor(() => {
      const fd = openSync(join(directory, gate), constants.O_WRONLY | constants.O_NONBLOCK);
      try { writeSync(fd, '\n'); }
      finally { closeSync(fd); }
    }, { timeout: 10_000 });
    const terminal = await service.create(project, { kind: 'cursor', sessionId: session.id, reuseLive: true, launchSpec: { command: '/bin/sh', args: [executable], cwd: directory, secretEnv: { CURSOR_API_KEY: API_KEY } } });
    terminalId = terminal.id;
    if (!immediateStart) await advance('start');
    return { service, store, session, terminal, database, advance };
  }

  it.each([true, false])('recovers a disconnected terminal unless another connection took over (replaced: %s)', async replaced => {
    const { service, store, terminal } = await shell();
    const old = service['runtime'].get(terminal.id)!;
    old.mux.close();
    vi.spyOn(service['host'], 'hasSession').mockImplementationOnce(async id => {
      if (replaced) await service.claim(id, 'replacement');
      else store.updateTerminal(id, { epoch: terminal.epoch + 1 });
      return true;
    });
    await service['streams']['onAttachExit'](terminal.id, old);
    if (replaced) expect(store.getTerminal(terminal.id)).toMatchObject({ state: 'running', ownerId: 'replacement' });
    else await vi.waitFor(() => {
      expect(service['runtime'].get(terminal.id)).toBeDefined();
      expect(store.getTerminal(terminal.id).state).toBe('running');
    }, { timeout: 5000 });
  });

  it('defers restoring the background pane width through an exclusive interaction', async () => {
    const { service, store, terminal } = await cursor('gate exit');
    const lease = await service.claim(terminal.id, 'phone');
    await service.resize(terminal.id, 'phone', lease.epoch, 60, 24);
    let restore: Promise<void> | undefined;
    await service.withInteraction(terminal.id, async () => {
      restore = service['streams'].restoreBackgroundSize(terminal.id);
      expect(store.getTerminal(terminal.id).cols).toBe(60);
    });
    await restore;
    expect(store.getTerminal(terminal.id).cols).toBeGreaterThan(60);
  });

  it('answers startup OSC colors per process without a viewer and preserves them across restore', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-appearance-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state') });
    const project = store.createProject(directory, 'appearance');
    cleanups.push(async () => { await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const light = { foreground: '#283040', background: '#f4f5f6' };
    const dark = { foreground: '#d2d4d7', background: '#141416' };
    vi.stubEnv('COLORFGBG', '0;15');
    vi.stubEnv('TERM_PROGRAM', 'host-terminal');
    vi.stubEnv('TERM_SESSION_ID', 'host-session');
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
    ].join('\n'), { immediateStart: true });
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

  it('isolates concurrent launch credentials by exact environment name across riffet-mux hosts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-launch-env-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), ephemeral: true });
    const key = 'RIFFET_PANE_TOKEN';
    const longerKey = `LONG_${key}`;
    cleanups.push(async () => {
      try { await service.closeAll(); }
      finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
    });
    const project = store.createProject(directory, 'isolated launch environments');
    const launch = (label: string, env: Record<string, string>) => {
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
      return service.create(project, {
        kind: 'native', sessionId: session.id,
        launchSpec: {
          command: process.execPath, cwd: directory, secretEnv: env,
          args: ['-e', `require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.env.${key} ?? null, process.env.${longerKey} ?? null])); setInterval(() => {}, 1000)`, join(directory, label)],
        },
      });
    };
    await Promise.all([
      launch('first', { [key]: 'first-test-value' }),
      launch('second', { [key]: 'second-test-value', [longerKey]: 'long-test-value' }),
    ]);
    await vi.waitFor(() => {
      expect(JSON.parse(readFileSync(join(directory, 'first'), 'utf8'))).toEqual(['first-test-value', null]);
      expect(JSON.parse(readFileSync(join(directory, 'second'), 'utf8'))).toEqual(['second-test-value', 'long-test-value']);
    }, { timeout: 5_000 });
  });

  it('reads the startup error from the dead pane when the CLI failed while no stream was attached', async () => {
    const { service, store, session, terminal, database, advance } = await cursor("gate step\nprintf 'Error: gateway rejected opaque-private-test-key\\n'\nexit 1");
    await service.closeAll();
    const directory = dirname(database);
    await advance('step');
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
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message), { protocol: 3 });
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
    const directory = mkdtempSync(join(tmpdir(), 'riffet-restart-stream-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state') });
    const project = store.createProject(directory, 'restart');
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    const terminal = await service.create(project, { kind: 'shell', cols: 80, rows: 10 });
    process.env.SHELL = previousShell;
    cleanups.push(async () => { await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message), { protocol: 3 });
    cleanups.push(unsubscribe);
    await vi.waitFor(() => expect(messages.some(message => message.type === 'snapshot')).toBe(true));
    const oldStream = messages.find(message => message.type === 'snapshot');
    await service.closeAll();
    const restored = new TerminalService(store, { stateDir: join(directory, 'state') });
    cleanups.push(async () => { await restored.stop(terminal.id).catch(() => undefined); await restored.closeAll(); });
    const restoredMessages: TerminalServerMessage[] = [];
    await restored.get(terminal.id);
    await restored.paste(terminal.id, "while :; do printf 'CONTINUOUS_OUTPUT\\n'; sleep 0.005; done", true);
    const stopWatching = restored.subscribe(terminal.id, message => restoredMessages.push(message), { protocol: 3 });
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
    let calls = 0;
    const beforeWrite = vi.fn();
    const authorize = () => {
      if (++calls >= 2) throw new Error('AUTH_REVOKED');
    };
    await expect(service.pasteAttachmentsWithLease(terminal.id, 'second', owner.epoch, '/tmp/revoked-image.png', authorize, beforeWrite)).rejects.toThrow('AUTH_REVOKED');
    expect(beforeWrite).not.toHaveBeenCalled();
    expect(await service.screen(terminal.id)).not.toContain('/tmp/revoked-image.png');
    const messages: TerminalServerMessage[] = [];
    const unsubscribe = service.subscribe(terminal.id, message => messages.push(message), { protocol: 3 });
    cleanups.push(unsubscribe);
    await service.paste(terminal.id, 'exit 7', true);
    await vi.waitFor(async () => expect((await service.get(terminal.id)).exitCode).toBe(7), { timeout: 5_000 });
    expect(messages.find(message => message.type === 'exit')).toMatchObject({ exitCode: 7 });
    const signaled = await shell();
    await signaled.service.paste(signaled.terminal.id, 'kill -KILL $$', true);
    await vi.waitFor(async () => expect((await signaled.service.get(signaled.terminal.id)).exitCode).toBe(137), { timeout: 5_000 });
  });

  it('seeds a large multi-megabyte scrollback without triggering spurious reseeds', async () => {
    const { service, terminal } = await shell();
    await service.paste(terminal.id, "awk 'BEGIN { for (i=0; i<12000; i++) { line=\"\"; for (k=0; k<16; k++) line = line sprintf(\"\\033[38;2;%d;%d;%dm%04d\", k*16, k*7, 255-k, i % 10000); printf \"%s\\033[0m\\n\", line }; print \"HISTORY_READY\" }'", true);
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await service.screen(terminal.id))?.split(/\r?\n/).some(line => line.trim() === 'HISTORY_READY')) { ready = true; break; }
      await sleep(100);
    }
    expect(ready).toBe(true);
    const seen: TerminalServerMessage[] = [];
    const subscription = service.subscribe(terminal.id, message => { seen.push(message); if (message.type === 'snapshot' || message.type === 'output') subscription.ack(message.data.length); }, { protocol: 3 });
    cleanups.push(subscription);
    await vi.waitFor(() => expect(seen.some(message => message.type === 'snapshot')).toBe(true), { timeout: 10_000 });
    expect(seen.find(message => message.type === 'snapshot')).toMatchObject({ data: expect.stringMatching(/^[^]{2000001,}$/) });
    await service.paste(terminal.id, 'echo AFTER_SEED', true);
    await vi.waitFor(() => expect(seen.some(message => message.type === 'output' && message.data.includes('AFTER_SEED'))).toBe(true));
    expect(seen.filter(message => message.type === 'snapshot')).toHaveLength(1);
  }, 30_000);

  /** A client emulator fed the way a protocol 3+ client feeds its own: every snapshot replaces it, every output continues it. */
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

  it('keeps mid-stream viewers identical across alternate screens, scroll regions and wide text', async () => {
    const { service, terminal, directory } = await shell();
    const script = join(directory, 'parity.sh');
    writeFileSync(script, [
      'for i in $(seq 1 450); do printf "\\033[3%dm\u884c%d \u4e2d\u6587 line %d\\033[0m\\n" $((i % 7 + 1)) $i $i; if [ $((i % 25)) = 0 ]; then sleep 0.05; fi; done',
      'printf "%s\\n" "$(seq -s "" 1 70 | cut -c1-170)"',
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
    const reference = promisify(execFile)('sh', [script], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const screenHas = async (text: string) => (await service.screen(terminal.id))?.includes(text) ?? false;

    await service.paste(terminal.id, `sh '${script}'; sleep 30`, true);
    await vi.waitFor(async () => expect(await screenHas('line 200')).toBe(true), { timeout: 10_000, interval: 20 });
    const early = viewer(service, terminal.id);
    await vi.waitFor(async () => expect(await screenHas('ALT_READY')).toBe(true), { timeout: 10_000, interval: 20 });
    const inAlternate = viewer(service, terminal.id);
    await vi.waitFor(() => expect(inAlternate.messages.some(message => message.type === 'snapshot')).toBe(true));
    await inAlternate.settled();
    expect(inAlternate.emulator.buffer.active.type).toBe('alternate');
    const altFrame = (await service.surfaceFrame(terminal.id, { fresh: true }))!;
    expect(altFrame.alternateScreen).toBe(true);

    await vi.waitFor(async () => expect(await screenHas('DONE')).toBe(true), { timeout: 15_000, interval: 50 });
    await sleep(400);
    const finalFrame = (await service.surfaceFrame(terminal.id, { fresh: true }))!;
    expect(finalFrame.alternateScreen).toBe(false);
    for (const client of [early, inAlternate]) {
      await client.settled();
      expect(client.emulator.buffer.active.type).toBe('normal');
      expect([client.emulator.buffer.active.cursorX, client.emulator.buffer.active.cursorY]).toEqual([finalFrame.cursorX, finalFrame.cursorY]);
    }
    const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
    const { stdout } = await reference;
    const plain = new Terminal({ cols: 80, rows: 10, scrollback: 10_000, convertEol: true, allowProposedApi: true });
    await new Promise<void>(done => plain.write(stdout, done));
    const cellsOf = (buffer: typeof plain.buffer.normal, from: number) => Array.from({ length: buffer.length - from }, (_, row) => {
      const line = buffer.getLine(from + row)!;
      return Array.from({ length: 80 }, (_, x) => {
        const cell = line.getCell(x)!, ch = cell.getChars() || ' ';
        const fg = cell.isFgDefault() ? 'def' : cell.isFgRGB() ? `rgb:${cell.getFgColor()}` : `pal:${cell.getFgColor()}`;
        const bg = cell.isBgDefault() ? 'def' : cell.isBgRGB() ? `rgb:${cell.getBgColor()}` : `pal:${cell.getBgColor()}`;
        return ch === ' ' ? ` ${bg}` : `${ch}|${fg}|${bg}|${cell.isBold()}${cell.isInverse()}${cell.isUnderline()}`;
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

  it('delivers input bytes to the CLI exactly and in order', async () => {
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
    const keptSubscription = service.subscribe(terminal.id, message => { kept.push(message); if (message.type === 'output' || message.type === 'snapshot') keptSubscription.ack(message.data.length); }, { protocol: 3 });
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

  it('syncs pane metadata and idle-detaches unwatched shells without killing them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-sota-m1-'));
    const store = new Store(join(directory, 'db.sqlite'));
    const service = new TerminalService(store, { stateDir: join(directory, 'state'), idleDetachMs: 150 });
    const project = store.createProject(directory, 'sota');
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
    const terminal = await service.create(project, { kind: 'shell', cols: 80, rows: 12 });
    process.env.SHELL = previousShell;
    cleanups.push(async () => { await service.stop(terminal.id).catch(() => undefined); await service.closeAll(); store.close(); rmSync(directory, { recursive: true, force: true }); });

    // Subscribe once to capture initial seed metadata, then unsubscribe to let idle detach kick in.
    const seen: TerminalServerMessage[] = [];
    const sub = service.subscribe(terminal.id, message => seen.push(message), { protocol: 3 });
    await vi.waitFor(() => expect(seen.some(message => message.type === 'snapshot')).toBe(true), { timeout: 5000 });
    const afterSeed = store.getTerminal(terminal.id);
    expect(afterSeed.cwd).toBeTruthy();
    expect(afterSeed.foregroundCommand).toBeTruthy();
    sub();

    // Ordinary shell without viewers/observers detaches after idleDetachMs, keeping the riffet-mux daemon alive.
    await vi.waitFor(() => expect(store.getTerminal(terminal.id).state).toBe('detached'), { timeout: 5000 });
    const reattached: TerminalServerMessage[] = [];
    const sub2 = service.subscribe(terminal.id, message => reattached.push(message), { protocol: 3 });
    cleanups.push(sub2);
    await vi.waitFor(() => expect(reattached.some(message => message.type === 'snapshot')).toBe(true), { timeout: 5000 });
    expect(store.getTerminal(terminal.id).state).toBe('running');
  }, 20_000);

  it.skipIf(!nativeProcessAvailable || !existsSync('/bin/zsh'))('recognizes an idle exec zsh without marking a running shell builtin idle', async () => {
    const { service, terminal, store } = await shell();
    const { id } = terminal;
    await service.paste(id, 'exec /bin/zsh -f', true);
    await vi.waitFor(async () => {
      expect(await service.inspectProcesses(id)).toMatchObject({ commandRunning: false, processCount: 1, processes: [{ name: 'zsh' }] });
    }, { timeout: 6000 });
    expect(store.getTerminal(id).commandRunning).toBeUndefined();

    // read runs in the foreground shell itself, with no child process.
    await service.paste(id, "read 'answer?waiting-for-input> '", true);
    await vi.waitFor(async () => expect((await service.screen(id))?.trimEnd()).toMatch(/waiting-for-input>$/));
    expect((await service.inspectProcesses(id)).commandRunning).not.toBe(false);
    await service.sendKeys(id, ['Enter']);
    await vi.waitFor(async () => expect((await service.inspectProcesses(id)).commandRunning).toBe(false));
    await service.paste(id, 'sleep 60 &', true);
    await vi.waitFor(async () => {
      const summary = await service.inspectProcesses(id);
      expect(summary.processCount).toBeGreaterThan(1);
      expect(summary.commandRunning).not.toBe(false);
    });
  }, 15_000);

  it('injects non-invasive OSC 133/7 shell integration for zsh/bash and launches configured shell profiles', async () => {
    const shellBin = existsSync('/bin/zsh') ? '/bin/zsh' : existsSync('/bin/bash') ? '/bin/bash' : undefined;
    if (!shellBin) return;
    const directory = mkdtempSync(join(tmpdir(), 'riffet-sota-si-'));
    const subDir = join(directory, 'nested dir');
    mkdirSync(subDir, { recursive: true });
    // A zsh theme may replace the prompt on every command.
    if (shellBin === '/bin/zsh') writeFileSync(join(directory, '.zshrc'), "precmd() { PS1='test-prompt> '; }\n");
    const stateDir = join(directory, 'state');
    const store = new Store(join(directory, 'db.sqlite'));
    const settings = new SettingsService({ stateDir });
    settings.setSettings({
      terminal: {
        defaultShell: shellBin,
        shellIntegration: true,
        profiles: [
          { id: 'ops', name: 'Ops Shell', command: shellBin, cwd: subDir, env: { RIFFET_TEST_PROFILE: 'ops-ok', ZDOTDIR: directory } },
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
      await service.paste(created.id, '', true);
      await vi.waitFor(() => expect(rawChunks.join('')).toContain('\u001b]133;A'), { timeout: 6000 });
    }
    await service.paste(created.id, 'printf "PROF=%s\\n" "$RIFFET_TEST_PROFILE"', true);
    await vi.waitFor(() => {
      const joined = rawChunks.join('');
      expect(joined).toContain('PROF=ops-ok');
      if (shellBin === '/bin/zsh') expect(joined).toContain('\u001b]133;A;redraw=1\x07test-prompt> \u001b]133;B');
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

describe('protocol 4 binary framing', () => {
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
});
