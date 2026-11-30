import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { Project, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import type { TerminalObserver } from '../../terminal/service.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativePtyLaunchSpec } from '../types.js';
import { PiTerminalBinding } from './binding.js';
import type { PiBridge } from './bridge.js';
import { probePiCli } from './models.js';
import { PiRpcTransport, type PiRpcHandlers } from './transport.js';

vi.mock('./models.js', () => ({ probePiCli: vi.fn() }));

const project = { id: 'project', cwd: '/workspace' } as Project;
const profile = { id: 'local', backendId: 'pi', name: 'pi', config: {} } as NativeBackendProfileConfig;
const marker = 'a'.repeat(64);
const launchKey = 'b'.repeat(64);

function fixture() {
  let session = { id: 'session', projectId: project.id, kind: 'native', backendId: 'pi' } as Session;
  let terminal: TerminalInfo = {
    id: 'terminal', projectId: project.id, sessionId: session.id, kind: 'native', state: 'running',
    title: 'Pi', persistent: true, epoch: 1, cols: 100, rows: 30, createdAt: '2026-01-01T00:00:00Z',
  };
  const observers = new Set<TerminalObserver>();
  let transport: PiRpcTransport | undefined;
  const onExit = vi.fn();
  const bridge = {
    provision: vi.fn(async () => ({ extension: '/bridge.mjs', secretEnv: { RIFFET_PI_BRIDGE_TOKEN: 'private' }, launchMarker: marker })),
    marker: vi.fn(async () => marker),
    launchIdentity: vi.fn(async () => ({ marker, launchKey })),
    connect: vi.fn(async (_: string, handlers: PiRpcHandlers) => {
      transport = new PiRpcTransport(new PassThrough(), new PassThrough(), handlers);
      return transport;
    }),
    disconnect: vi.fn(() => transport?.close()),
    forget: vi.fn(async () => undefined),
  };
  const host = {
    getSession: () => session,
    updateSession: (_: string, patch: Partial<Session>) => (session = { ...session, ...patch }),
    launchPty: vi.fn(async (_: Session, _project: Project, _spec: NativePtyLaunchSpec) => terminal),
    terminal: {
      get: vi.fn(async () => terminal),
      paneLaunchMarker: vi.fn(async () => marker),
      observe: vi.fn((_: string, observer: TerminalObserver) => {
        observers.add(observer);
        return () => { observers.delete(observer); };
      }),
      stop: vi.fn(async () => {
        terminal = { ...terminal, state: 'exited', epoch: terminal.epoch + 1 };
        for (const observer of observers) observer({ type: 'state', terminalId: terminal.id, terminal });
      }),
    },
  };
  const binding = () => new PiTerminalBinding(host as unknown as NativeBackendHost, bridge as unknown as PiBridge, session.id, {
    onConnect: () => undefined, onDisconnect: () => undefined, onEvent: () => undefined, onExit,
  });
  return { host, bridge, binding, onExit };
}

it('launches one real-terminal spec and adopts the same pane after detaching', async () => {
  vi.mocked(probePiCli).mockResolvedValue({ available: true, supportsRegularTui: true });
  const { host, bridge, binding, onExit } = fixture();
  const first = binding();
  expect(await first.observe(host.getSession(), project)).toBeUndefined();
  expect(host.launchPty).not.toHaveBeenCalled();
  const spec = { command: 'pi', args: ['--session-id', 'native-id', '-e', '/provider.ts'], secretEnv: { PROVIDER_KEY: 'provider-secret' } };
  const [created, duplicate] = await Promise.all([
    first.launch(host.getSession(), project, profile, spec, launchKey),
    first.launch(host.getSession(), project, profile, spec, launchKey),
  ]);
  expect(duplicate).toBe(created);
  expect(host.launchPty).toHaveBeenCalledOnce();
  expect(host.launchPty.mock.calls[0]?.[2]).toEqual({
    command: 'pi', args: ['--session-id', 'native-id', '-e', '/bridge.mjs', '-e', '/provider.ts', '--tui-mode', 'regular'],
    secretEnv: { PROVIDER_KEY: 'provider-secret', RIFFET_PI_BRIDGE_TOKEN: 'private' },
    launchMarker: marker, cwd: project.cwd, kind: 'native',
  });
  expect(host.getSession().terminalId).toBe(created.terminalId);
  const original = await first.connect(created);
  original.close();
  const reconnected = await first.connect(created);
  expect(reconnected).not.toBe(original);
  first.detach();
  expect(reconnected.isClosed).toBe(true);
  expect(host.terminal.stop).not.toHaveBeenCalled();
  expect(bridge.forget).not.toHaveBeenCalled();

  const restarted = binding();
  const adopted = await restarted.observe(host.getSession(), project);
  expect(adopted).toMatchObject({ terminalId: created.terminalId, launchKey });
  expect(await restarted.connect(adopted!)).not.toBe(reconnected);
  expect(host.launchPty).toHaveBeenCalledOnce();
  await restarted.stop();
  expect(onExit).toHaveBeenCalledExactlyOnceWith(adopted, 'terminal exited');
  expect(bridge.forget).toHaveBeenCalledExactlyOnceWith(host.getSession().id, marker);
});

it('refuses to attach to a pane whose launch marker disagrees', async () => {
  const { host, bridge, binding } = fixture();
  host.updateSession('session', { terminalId: 'terminal' });
  host.terminal.paneLaunchMarker.mockResolvedValue('c'.repeat(64));
  await expect(binding().observe(host.getSession(), project)).rejects.toMatchObject({ code: 'NATIVE_TERMINAL_SCOPE_MISMATCH' });
  expect(bridge.connect).not.toHaveBeenCalled();
  expect(host.launchPty).not.toHaveBeenCalled();
});

it('stops a verified saved pane during archive without opening a Bridge connection', async () => {
  const { host, bridge, binding } = fixture();
  const archived = host.updateSession('session', { terminalId: 'terminal', archivedAt: '2026-01-01T00:00:00Z' });
  const terminal = binding();
  expect(await terminal.observe(archived, project)).toBeUndefined();
  await terminal.stop(archived, project);
  expect(host.terminal.stop).toHaveBeenCalledExactlyOnceWith('terminal');
  expect(bridge.forget).toHaveBeenCalledExactlyOnceWith(archived.id, marker);
  expect(bridge.connect).not.toHaveBeenCalled();
});

it('cleans up a pane that exits while its saved launch marker is being read and starts another on demand', async () => {
  vi.mocked(probePiCli).mockResolvedValue({ available: true });
  const { host, bridge, binding } = fixture();
  host.updateSession('session', { terminalId: 'terminal' });
  host.terminal.paneLaunchMarker.mockImplementationOnce(async () => {
    await host.terminal.stop();
    return marker;
  });
  const terminal = binding();
  expect(await terminal.observe(host.getSession(), project)).toBeUndefined();
  expect(bridge.connect).not.toHaveBeenCalled();
  expect(bridge.forget).toHaveBeenCalledExactlyOnceWith('session', marker);

  host.launchPty.mockImplementationOnce(async () => ({ ...(await host.terminal.get()), id: 'replacement', state: 'running' }));
  await expect(terminal.launch(host.getSession(), project, profile, { command: 'pi', args: [] }, launchKey))
    .resolves.toMatchObject({ terminalId: 'replacement', adopted: false });
  terminal.detach();
});

it('cleans the archived launch credential when a saved terminal id is already gone', async () => {
  const { host, bridge, binding } = fixture();
  const archived = host.updateSession('session', { archivedAt: '2026-01-01T00:00:00Z' });
  await binding().stop(archived, project);
  expect(bridge.forget).toHaveBeenCalledExactlyOnceWith(archived.id, marker);
  expect(host.terminal.stop).not.toHaveBeenCalled();
});

it('closes a handshake that finishes after detaching from a Pi without regular TUI mode', async () => {
  vi.mocked(probePiCli).mockResolvedValue({ available: true });
  const { host, bridge, binding } = fixture();
  let resolveHandshake!: (rpc: PiRpcTransport) => void;
  const handshake = new Promise<PiRpcTransport>(resolve => { resolveHandshake = resolve; });
  bridge.connect.mockReturnValueOnce(handshake);
  const terminal = binding();
  const connection = await terminal.launch(host.getSession(), project, profile, { command: 'pi', args: [] }, launchKey);
  expect(host.launchPty.mock.calls[0]?.[2].args).toEqual(['-e', '/bridge.mjs']);
  const connecting = terminal.connect(connection);
  terminal.detach();
  const rpc = new PiRpcTransport(new PassThrough(), new PassThrough(), { onEvent: () => undefined });
  resolveHandshake(rpc);
  await expect(connecting).rejects.toThrow('disconnected during the Bridge handshake');
  expect(rpc.isClosed).toBe(true);
  expect(host.terminal.stop).not.toHaveBeenCalled();
});
