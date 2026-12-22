import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalClientMessage, TerminalInfo, TerminalProcessSummary, TerminalRecordingStatus, TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { GitService } from '../git/index.js';
import { canTerminateInstance, probe, processDiagnostics } from '../process/index.js';
import { Store } from '../store.js';
import { muxExecutable } from '../terminal/mux-bin.js';
import { TerminalService } from '../terminal/service.js';
import { prepareShellLaunch } from '../terminal/shell-integration.js';
import type { TerminalEvent } from '../terminal/shared.js';
import { decodeServerBinaryFrame } from '../terminal/wire.js';
import type { RouteDeps } from './deps.js';
import { registerGitRoutes } from './git.js';
import { registerTerminalRoutes } from './terminals.js';

const exec = promisify(execFile);
const hasMux = Boolean(muxExecutable());
const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-term-api-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function harness(onTerminalNotice?: ConstructorParameters<typeof TerminalService>[1]['onTerminalNotice']) {
  const dir = await tempDir();
  const store = new Store(join(dir, 'state.sqlite'));
  const terminal = new TerminalService(store, {
    stateDir: dir, ephemeral: true, onTerminalNotice,
    shellSettings: () => ({ shellIntegration: false, profiles: [{ id: 'test', name: 'Test', command: '/bin/bash', args: ['--noprofile', '--norc', '-i'] }] }),
  });
  const project = store.createProject(dir, 'Test');
  const app = Fastify();
  await app.register(websocket);
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof AppError ? error.statusCode : 500).send({ code: error instanceof AppError ? error.code : 'ERROR' }));
  const deps = {
    store, terminal, git: new GitService({ stateDir: dir }), dispatch: { reserveWorkspace: () => () => {} },
    auth: { onRevoke: () => () => {}, authenticate: () => {} }, recordSecurity: () => {},
  } as unknown as RouteDeps;
  registerTerminalRoutes(app, deps);
  registerGitRoutes(app, deps);
  cleanups.push(() => store.close(), () => terminal.closeAll(), () => app.close());
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', id: string, suffix = '', payload?: object) =>
    app.inject({ method, url: `/api/terminals/${id}${suffix}`, payload });
  const shell = (target = project) => terminal.create(target, { profileId: 'test' });
  return { dir, store, terminal, project, app, call, shell };
}

async function watchTerminal(app: FastifyInstance, id: string, claim?: Extract<TerminalClientMessage, { type: 'claim' }> | 'pending') {
  await app.ready();
  const messages: TerminalServerMessage[] = [];
  const socket = await app.injectWS(`/api/terminals/${id}/ws?protocol=5&streamMode=sync_paced${claim ? '&initialClaim=1' : ''}`, {}, {
    onInit: ws => ws.on('message', (raw, binary) => {
      if (!binary) {
        messages.push(JSON.parse(raw.toString()) as TerminalServerMessage);
        return;
      }
      const frame = decodeServerBinaryFrame(raw as Buffer);
      if (frame?.type === 'snapshot' || frame?.type === 'output') messages.push(frame);
    }),
  });
  cleanups.push(() => socket.terminate());
  if (claim && claim !== 'pending') socket.send(JSON.stringify(claim));
  return { socket, messages, snapshots: () => messages.filter(message => message.type === 'snapshot') };
}

it('prepares valid Bash login wrappers without changing home files or opt-out launches', async () => {
  const dir = await tempDir();
  const home = join(dir, 'home');
  await mkdir(home);
  const profile = join(home, '.bash_login');
  await writeFile(profile, 'printf "USER-PROFILE\\n"\n');
  await writeFile(join(home, '.profile'), 'printf "SECOND-PROFILE\\n"\n');
  const sysProfile = join(dir, 'system-profile');
  await writeFile(sysProfile, 'printf "SYSTEM-PROFILE\\n"\n');
  for (const flag of ['-l', '--login']) {
    const spec = prepareShellLaunch(dir, { command: '/bin/bash', args: [flag, '-i'] }, true);
    const rc = spec.args[1]!;
    expect(spec.args).toEqual(['--rcfile', rc, '-i']);
    expect(basename(rc)).toBe('login-bashrc.sh');
    await exec(spec.command, ['-n', rc]);
    // Use a fixture for the system profile because host profiles may change HOME themselves.
    const isolatedRc = join(dir, 'rc-fixture');
    await writeFile(isolatedRc, (await readFile(rc, 'utf8')).replaceAll('/etc/profile', sysProfile));
    const { stdout } = await exec(spec.command, ['--rcfile', isolatedRc, '-ic', '__riffet_osc7'], { env: { ...process.env, HOME: home } });
    expect(stdout).toContain('SYSTEM-PROFILE\nUSER-PROFILE\n');
    expect(stdout).toContain('\x1b]7;file://');
    expect(stdout).not.toContain('SECOND-PROFILE');
  }
  expect(await readFile(profile, 'utf8')).toBe('printf "USER-PROFILE\\n"\n');
  for (const args of [['-lc', ':'], ['--login', '--norc'], ['-l', '--noprofile'], ['-l', '--rcfile', 'other']]) {
    const spec = { command: '/bin/bash', args };
    expect(prepareShellLaunch(dir, spec, true)).toBe(spec);
  }
});

describe.skipIf(!hasMux)('terminal routes with a real mux host', () => {
  it('delivers the last screen and exit while the opening claim is pending', async () => {
    const h = await harness();
    const shell = await h.shell();
    const opening = await watchTerminal(h.app, shell.id, 'pending');
    await vi.waitFor(() => expect(opening.messages.some(m => m.type === 'state')).toBe(true));
    expect(opening.snapshots()).toHaveLength(0);
    await h.terminal.paste(shell.id, "printf '%s-%s\\n' final screen; exit 7", true);
    await vi.waitFor(() => expect(opening.messages).toContainEqual({ type: 'exit', exitCode: 7 }), { timeout: 5000 });
    expect(opening.snapshots().at(-1)?.data).toContain('final-screen');
  });

  it('shows the screen while another interaction holds the input lock', async () => {
    const h = await harness();
    const shell = await h.shell();
    await h.terminal.withInteraction(shell.id, async () => {
      const opening = await watchTerminal(h.app, shell.id, { type: 'claim', clientId: 'waiting' });
      await vi.waitFor(() => expect(opening.snapshots()).toHaveLength(1));
      expect(h.store.getTerminal(shell.id).ownerId).toBeUndefined();
    });
    await vi.waitFor(() => expect(h.store.getTerminal(shell.id).ownerId).toBe('waiting'));
  });

  it('keeps a reconnected viewer in control when the previous socket closes', async () => {
    const h = await harness();
    const shell = await h.shell();
    const claim = { type: 'claim', clientId: 'reconnecting' } as const;
    const first = await watchTerminal(h.app, shell.id, claim);
    await vi.waitFor(() => expect(first.snapshots()).toHaveLength(1));
    const epoch = h.store.getTerminal(shell.id).epoch;
    const next = await watchTerminal(h.app, shell.id, claim);
    await vi.waitFor(() => expect(next.snapshots()).toHaveLength(1));
    expect(h.store.getTerminal(shell.id).epoch).toBeGreaterThan(epoch);
    const release = vi.spyOn(h.terminal, 'release');
    first.socket.terminate();
    await vi.waitFor(() => expect(release).toHaveBeenCalledWith(shell.id, claim.clientId, epoch));
    await expect(release.mock.results[0]!.value).rejects.toMatchObject({ code: 'TERMINAL_CONTROL_STALE' });
    expect(h.store.getTerminal(shell.id).ownerId).toBe(claim.clientId);
  });

  it('shares the first resized snapshot with the current viewer and continues live output', async () => {
    const h = await harness();
    const shell = await h.shell();
    await h.terminal.paste(shell.id, "printf '%s-%s\\n' first-snapshot history", true);
    await vi.waitFor(async () => {
      expect(await h.terminal.screen(shell.id, { fresh: true })).toContain('first-snapshot-history');
    });

    const existing = await watchTerminal(h.app, shell.id);
    await vi.waitFor(() => expect(existing.snapshots()).toMatchObject([{ cols: shell.cols, rows: shell.rows }]));
    const cols = shell.cols + 20;
    const rows = shell.rows + 4;
    const opening = await watchTerminal(h.app, shell.id, { type: 'claim', clientId: 'opening', cols, rows });
    await vi.waitFor(() => {
      expect(existing.snapshots()).toMatchObject([{ cols: shell.cols, rows: shell.rows }, { cols, rows }]);
      expect(opening.snapshots()).toMatchObject([{ cols, rows, data: expect.stringContaining('first-snapshot-history') }]);
    }, { timeout: 5_000 });
    expect(opening.messages).toContainEqual(expect.objectContaining({
      type: 'state', terminal: expect.objectContaining({ cols, rows, ownerId: 'opening' }),
    }));

    await h.terminal.paste(shell.id, "printf '%s-%s\\n' first-snapshot live", true);
    await vi.waitFor(() => {
      expect(opening.messages).toContainEqual(expect.objectContaining({ type: 'output', data: expect.stringContaining('first-snapshot-live') }));
      expect(existing.messages).toContainEqual(expect.objectContaining({ type: 'output', data: expect.stringContaining('first-snapshot-live') }));
    });
    expect(opening.snapshots()).toHaveLength(1);
  });

  it.each([
    { label: 'a refused claim', claimed: false, cols: 100, code: 'TERMINAL_CONTROLLED', request: 'claim' },
    { label: 'an invalid size', claimed: true, cols: 1, code: 'INVALID_TERMINAL_SIZE', request: 'resize' },
  ])('still seeds the viewer after $label', async ({ claimed, cols, code, request }) => {
    const h = await harness();
    const shell = await h.shell();
    if (!claimed) await h.terminal.claim(shell.id, 'other-viewer');
    const opening = await watchTerminal(h.app, shell.id, { type: 'claim', clientId: 'opening', cols, rows: shell.rows });
    await vi.waitFor(() => {
      expect(opening.messages).toContainEqual(expect.objectContaining({ type: 'error', code, request }));
      expect(opening.snapshots()).toMatchObject([{ cols: shell.cols, rows: shell.rows }]);
    });
  });

  it('persists shell settings, broadcasts the patch and rejects non-shell changes', async () => {
    const h = await harness();
    const shell = await h.shell();
    const events: TerminalEvent[] = [];
    const unsubscribe = h.terminal.subscribeEvents(shell.id, event => events.push(event));
    try {
      const revision = h.store.terminalsRevision;
      const updated = await h.call('PATCH', shell.id, '', { title: '  Build  ', agentWritable: true });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ customTitle: 'Build', title: 'Build', agentWritable: true });
      expect(h.store.terminalsRevision).toBeGreaterThan(revision);
      expect(events).toContainEqual({ type: 'state', terminal: expect.objectContaining({ customTitle: 'Build', agentWritable: true }) });
      const cleared = (await h.call('PATCH', shell.id, '', { title: null, agentWritable: false })).json<TerminalInfo>();
      expect(cleared).toMatchObject({ title: basename(h.dir), agentWritable: false });
      expect(cleared).not.toHaveProperty('customTitle');
      expect((await h.call('PATCH', shell.id, '', { agentWritable: 'true' })).statusCode).toBe(400);
      h.store.saveTerminal({ ...shell, id: 'login', kind: 'login', state: 'exited' });
      expect((await h.call('PATCH', 'login', '', { title: 'Changed' })).statusCode).toBe(409);
    } finally { unsubscribe(); }
  });

  it.skipIf(!canTerminateInstance)('detects a real loopback listener and signals pinned descendants while preserving the shell', async () => {
    const h = await harness();
    const shell = await h.shell();
    const events: TerminalEvent[] = [];
    const unsubscribe = h.terminal.subscribeEvents(shell.id, event => events.push(event));
    try {
      await writeFile(join(h.dir, 'listen.cjs'), [
        'const listener = require("node:net").createServer();',
        'listener.listen(0, "127.0.0.1");',
        'process.on("SIGINT", () => { require("node:fs").writeFileSync("interrupted", "yes"); listener.close(); });',
      ].join('\n'));
      await h.terminal.paste(shell.id, `sleep 60 & "${process.execPath}" listen.cjs`, true);
      let summary!: TerminalProcessSummary;
      await vi.waitFor(async () => {
        const response = await h.call('GET', shell.id, '/processes');
        expect(response.statusCode).toBe(200);
        summary = response.json<TerminalProcessSummary>();
        expect(summary.alive).toBe(true);
        expect(summary.listeningPorts).toEqual([expect.objectContaining({ port: expect.any(Number), processName: expect.any(String) })]);
        expect(summary.processes).toContainEqual(expect.objectContaining({ pid: summary.listeningPorts[0]!.pid, command: expect.stringContaining('listen.cjs'), isForeground: true }));
      }, { timeout: 8_000 });
      await vi.waitFor(() => expect(events).toContainEqual({ type: 'state', terminal: expect.objectContaining({
        foregroundCommand: summary.listeningPorts[0]!.processName, listeningPorts: summary.listeningPorts,
      }) }), { timeout: 8_000 });
      const before = processDiagnostics();
      const result = await h.call('POST', shell.id, '/signal', { signal: 'SIGINT', target: 'foreground' });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ signaled: 1, failed: 0, targetPids: [summary.listeningPorts[0]!.pid] });
      expect(processDiagnostics()).toMatchObject({ activePins: before.activePins, signals: before.signals + 1 });
      await vi.waitFor(async () => expect(await readFile(join(h.dir, 'interrupted'), 'utf8')).toBe('yes'));
      // The SIGINT handler writes the marker before listener.close() and exit, so wait for the
      // foreground listener to actually be reaped; otherwise the tree signal below can enumerate
      // the dying node, include its pid and count its ESRCH as a failed signal under load.
      const listenerPid = summary.listeningPorts[0]!.pid;
      await vi.waitFor(async () => {
        expect((await probe(listenerPid)).kind).toBe('gone');
      }, { timeout: 8_000 });
      const background = summary.processes.find(row => row.name === 'sleep')!;
      expect(await probe(background.pid)).toMatchObject({ start: background.start });
      const tree = await h.call('POST', shell.id, '/signal', { signal: 'SIGKILL', target: 'tree' });
      expect(tree.json()).toMatchObject({ signaled: 1, targetPids: [background.pid] });
      expect(await probe(summary.rootPid!)).toMatchObject({ kind: 'found' });
    } finally { unsubscribe(); }
  });

  it('skips password-mode snapshot export and saves a private snapshot after the prompt clears', async () => {
    const h = await harness();
    const shell = await h.shell();
    const lease = await h.terminal.claim(shell.id, 'test');
    await h.terminal.paste(shell.id, 'stty -echo; IFS= read -r value; stty echo; printf "snapshot-marker\\n"', true);
    await vi.waitFor(async () => expect((await h.terminal.get(shell.id)).passwordInput).toBe(true));
    expect((await h.call('POST', shell.id, '/snapshot')).statusCode).toBe(409);
    expect((await h.call('POST', shell.id, '/recording')).statusCode).toBe(409);
    expect((await h.call('GET', shell.id, '/snapshot')).statusCode).toBe(404);
    await h.terminal.input(shell.id, 'test', lease.epoch, '\r');
    await vi.waitFor(async () => {
      expect((await h.terminal.get(shell.id)).passwordInput).toBeUndefined();
      expect(await h.terminal.screen(shell.id, { fresh: true })).toContain('snapshot-marker');
    });
    const saved = await h.call('POST', shell.id, '/snapshot');
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ terminalId: shell.id, cols: 80, rows: 24, bytes: expect.any(Number) });
    expect((await h.call('GET', shell.id, '/snapshot')).json()).toEqual(saved.json());
    const dir = join(h.dir, 'terminal-snapshots');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    for (const extension of ['snap', 'meta.json']) expect((await stat(join(dir, `${shell.id}.${extension}`))).mode & 0o777).toBe(0o600);
  });

  it('records and downloads a confined cast and delivers OSC notices outside the terminal stream', async () => {
    const notices = vi.fn();
    const h = await harness(notices);
    const shell = await h.shell();
    const lease = await h.terminal.claim(shell.id, 'test');
    const messages: TerminalServerMessage[] = [];
    cleanups.push(h.terminal.subscribe(shell.id, message => messages.push(message)));
    expect((await h.call('GET', shell.id, '/recording')).json()).toEqual({ active: false });
    const [started, retry] = await Promise.all([h.call('POST', shell.id, '/recording'), h.call('POST', shell.id, '/recording')]);
    expect(started.statusCode).toBe(200);
    const { fileName } = started.json<TerminalRecordingStatus>();
    expect(retry.json<TerminalRecordingStatus>().fileName).toBe(fileName);
    expect((await h.call('GET', shell.id, '/recording')).json()).toMatchObject({ active: true, fileName });
    await h.terminal.paste(shell.id, "printf '\\033]133;A\\007\\033]133;B\\007\\033]133;C\\007cast-marker\\r\\n\\033]133;D;0\\007\\033]777;notify;Title;Body\\007\\033]9;Repeated\\007\\007'", true);
    await vi.waitFor(() => expect(notices).toHaveBeenCalledWith(expect.objectContaining({ terminalId: shell.id, kind: 'osc', title: 'Title', body: 'Body' })));
    expect(notices).toHaveBeenCalledTimes(1);
    expect(messages.map(message => message.type)).not.toEqual(expect.arrayContaining(['notification']));
    expect(messages.map(message => message.type)).not.toEqual(expect.arrayContaining(['bell']));
    await writeFile(join(h.dir, 'password.sh'), 'stty -echo; printf "password-mode-output\\n"; IFS= read -r line; stty echo\n');
    await h.terminal.paste(shell.id, '. ./password.sh', true);
    await vi.waitFor(async () => {
      expect((await h.terminal.get(shell.id)).passwordInput).toBe(true);
      expect(await h.terminal.screen(shell.id, { fresh: true })).toContain('password-mode-output');
    });
    await h.terminal.input(shell.id, 'test', lease.epoch, '\r');
    await vi.waitFor(async () => expect((await h.terminal.get(shell.id)).passwordInput).toBeUndefined());
    const stopped = await h.call('DELETE', shell.id, '/recording');
    expect(stopped.json()).toMatchObject({ active: false, fileName, chapters: [expect.objectContaining({ status: 'completed' })] });
    const download = await h.call('GET', shell.id, '/recording/download');
    expect(download.headers['content-type']).toBe('application/x-asciicast');
    expect(download.headers['content-disposition']).toBe(`attachment; filename="${fileName}"`);
    expect(JSON.parse(download.body.split('\n')[0]!)).toMatchObject({ version: 2 });
    expect(download.body).toContain('cast-marker');
    expect(download.body).not.toContain('password-mode-output');
    const dir = join(h.dir, 'terminal-recordings');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, fileName!))).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual([fileName]);
    await rm(join(dir, fileName!));
    await symlink(join(h.dir, 'state.sqlite'), join(dir, fileName!));
    expect((await h.call('GET', shell.id, '/recording/download')).statusCode).toBe(404);
  });

  it('stops a running shell after its worktree is removed and keeps the origin shell live', async () => {
    const h = await harness();
    const root = join(h.dir, 'repo'), worktree = join(h.dir, 'attempt');
    await exec('git', ['init', '-b', 'main', root]);
    const git = (...args: string[]) => exec('git', ['-C', root, ...args]);
    await git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'initial');
    await git('worktree', 'add', '-b', 'attempt', worktree);
    await exec('git', ['-C', worktree, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'attempt']);
    const origin = h.store.createProject(root, 'Origin');
    const attempt = h.store.createProject(worktree, 'Attempt', { originProjectId: origin.id, branch: 'attempt' });
    const shell = await h.shell(attempt);
    const originShell = await h.shell(origin);
    const result = await h.app.inject({ method: 'POST', url: `/api/projects/${attempt.id}/worktree/merge`, payload: { removeWorktree: true } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ removedWorktree: true });
    expect(h.store.getProject(attempt.id).archivedAt).toBeDefined();
    expect((await h.terminal.get(shell.id)).state).toBe('exited');
    expect((await h.terminal.get(originShell.id)).state).toBe('running');
  });
});
