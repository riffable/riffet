import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PiBridge } from './bridge.js';

const handlers = { onEvent: () => undefined };

async function extensionPeer(env: Record<string, string>, token: string) {
  const { port } = JSON.parse(await readFile(env.RIFFET_PI_BRIDGE_DESCRIPTOR!, 'utf8')) as { port: number };
  const socket = net.createConnection({ host: '127.0.0.1', port });
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  await once(socket, 'connect');
  const owner = env.RIFFET_PI_BRIDGE_OWNER!;
  const nonce = randomBytes(32).toString('hex');
  const proof = (direction: string, challenge: string) => createHmac('sha256', token)
    .update(`riffet-pi:1:${direction}:${owner}:${challenge}`).digest('hex');
  socket.write(`1 ${owner} ${nonce}\n`);
  const challenge = (await lines.next()).value;
  const [signature, remoteNonce] = typeof challenge === 'string' ? challenge.split(' ') : [];
  const authenticated = signature === proof('server', nonce);
  socket.write(`${authenticated && remoteNonce ? proof('extension', remoteNonce) : token}\n`);
  return { socket, lines, authenticated };
}

describe('Pi terminal bridge', () => {
  let directory: string;
  let bridge: PiBridge;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'riffet-pi-bridge-test-'));
    bridge = new PiBridge(directory);
  });

  afterEach(async () => {
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('rejects the wrong launch token and routes RPC only to the authenticated pane', async () => {
    const { secretEnv } = await bridge.provision('workbench-a');
    const waiting = bridge.connect('workbench-a', handlers, 3_000);
    const rejected = await extensionPeer(secretEnv, randomBytes(32).toString('hex'));
    expect(rejected.authenticated).toBe(false);
    expect((await rejected.lines.next()).done).toBe(true);

    const peer = await extensionPeer(secretEnv, secretEnv.RIFFET_PI_BRIDGE_TOKEN!);
    expect(peer.authenticated).toBe(true);
    expect((await peer.lines.next()).value).toBe('ready');
    const rpc = await waiting;
    const response = rpc.request({ type: 'get_state' });
    const request = JSON.parse((await peer.lines.next()).value as string) as { id: string; type: string };
    expect(request.type).toBe('get_state');
    peer.socket.write(JSON.stringify({
      id: request.id, type: 'response', command: request.type, success: true, data: { sessionId: 'native-a' },
    }) + '\n');
    expect(await response).toEqual({ sessionId: 'native-a' });
    peer.socket.destroy();
  });

  it('publishes a new endpoint on restart and accepts only the stored launch', async () => {
    const launch = await bridge.provision('workbench-a', 'launch-key');
    const descriptor = launch.secretEnv.RIFFET_PI_BRIDGE_DESCRIPTOR!;
    const initial = await stat(descriptor);
    expect(initial.mode & 0o777).toBe(0o600);
    const waiting = bridge.connect('workbench-a', handlers);
    const peer = await extensionPeer(launch.secretEnv, launch.secretEnv.RIFFET_PI_BRIDGE_TOKEN!);
    expect((await peer.lines.next()).value).toBe('ready');
    const rpc = await waiting;
    await bridge.close();
    expect(rpc.isClosed).toBe(true);

    bridge = new PiBridge(directory);
    expect(await bridge.marker('workbench-a')).toBe(launch.launchMarker);
    expect(await bridge.launchIdentity('workbench-a')).toEqual({ marker: launch.launchMarker, launchKey: 'launch-key' });
    expect(await bridge.marker('workbench-b')).toBeUndefined();
    const reconnecting = bridge.connect('workbench-a', handlers);
    // Publishing the replacement descriptor is atomic and follows binding the new port.
    await expect.poll(async () => (await stat(descriptor)).ino).not.toBe(initial.ino);
    const reconnected = await extensionPeer(launch.secretEnv, launch.secretEnv.RIFFET_PI_BRIDGE_TOKEN!);
    expect((await reconnected.lines.next()).value).toBe('ready');
    expect((await reconnecting).isClosed).toBe(false);
    await bridge.forget('workbench-a', launch.launchMarker);
    expect(await bridge.marker('workbench-a')).toBeUndefined();
  });

  it('cancels a handshake requested before the listener is ready', async () => {
    const connecting = bridge.connect('workbench-a', handlers);
    bridge.cancelPending('workbench-a');
    await expect(connecting).rejects.toThrow('pi bridge connection was cancelled');
    const launch = await bridge.provision('workbench-a');
    const waiting = bridge.connect('workbench-a', handlers);
    const peer = await extensionPeer(launch.secretEnv, launch.secretEnv.RIFFET_PI_BRIDGE_TOKEN!);
    expect((await peer.lines.next()).value).toBe('ready');
    expect((await waiting).isClosed).toBe(false);
  });

  it('keeps a replacement credential when stale cleanup races its provisioning', async () => {
    const old = await bridge.provision('workbench-a');
    const [replacement] = await Promise.all([
      bridge.provision('workbench-a'),
      bridge.forget('workbench-a', old.launchMarker),
    ]);
    expect(await bridge.marker('workbench-a')).toBe(replacement.launchMarker);
  });
});
