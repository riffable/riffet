import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../../errors.js';
import { PiRpcError, PiRpcTransport, type PiRpcHandlers } from './transport.js';

const HANDSHAKE_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 60_000;
const HEX = /^[a-f0-9]{64}$/;
const extension = fileURLToPath(new URL('./bridge-extension.mjs', import.meta.url));

interface ConnectionWaiter {
  handlers: PiRpcHandlers;
  resolve(transport: PiRpcTransport): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface LaunchCredential {
  token: string;
  launchKey?: string;
}

interface BridgePeer {
  socket: Socket;
  transport?: PiRpcTransport;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function proof(token: string, direction: string, owner: string, challenge: string): string {
  return createHmac('sha256', token).update(`riffet-pi:1:${direction}:${owner}:${challenge}`).digest('hex');
}

/** The trust handshake uses one short line in each direction before the JSONL transport takes over. */
function receiveHandshake(socket: Socket): Promise<string> {
  return new Promise((resolveLine, reject) => {
    let line = '';
    const cleanup = () => {
      socket.off('data', receive);
      socket.off('close', disconnected);
    };
    const disconnected = () => {
      cleanup();
      reject(new PiRpcError('pi bridge disconnected during authentication'));
    };
    const receive = (chunk: Buffer) => {
      line += chunk.toString('ascii');
      if (line.length > 512 || (line.includes('\n') && !line.endsWith('\n'))) {
        socket.destroy();
        return;
      }
      if (!line.endsWith('\n')) return;
      cleanup();
      resolveLine(line.slice(0, -1));
    };
    socket.on('data', receive);
    socket.once('close', disconnected);
  });
}

/**
 * One loopback listener per server. A surviving TUI finds the latest port in a private descriptor.
 * Each launch has its own token, which stays out of both argv and the wire handshake. Proving the
 * listener owns that token also lets a TUI safely retry when its previous port has been reused.
 */
export class PiBridge {
  private readonly directory: string;
  private readonly descriptor: string;
  private readonly temporary: boolean;
  private readonly server = net.createServer(socket => this.accept(socket));
  private readonly sockets = new Set<Socket>();
  private readonly peers = new Map<string, BridgePeer>();
  private readonly waiters = new Map<string, ConnectionWaiter>();
  private readonly mutations = new Map<string, Promise<void>>();
  private starting?: Promise<void>;
  private closed = false;

  constructor(stateDir?: string) {
    this.temporary = stateDir === undefined;
    this.directory = stateDir === undefined ? join(tmpdir(), `riffet-pi-${randomUUID()}`) : resolve(stateDir, 'pi-bridge');
    this.descriptor = join(this.directory, 'endpoint.json');
  }

  private tokenPath(owner: string): string { return join(this.directory, `${owner}.token`); }

  private async credential(owner: string): Promise<LaunchCredential | undefined> {
    try {
      const { token, launchKey } = JSON.parse(await readFile(this.tokenPath(owner), 'utf8')) as LaunchCredential;
      return typeof token === 'string' && HEX.test(token)
        ? { token, ...(typeof launchKey === 'string' ? { launchKey } : {}) }
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private start(): Promise<void> {
    if (this.closed) return Promise.reject(new PiRpcError('pi bridge is closed'));
    return this.starting ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (this.closed) throw new PiRpcError('pi bridge is closed');
      const port = await new Promise<number>((resolvePort, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', () => {
          this.server.off('error', reject);
          const addr = this.server.address();
          if (!addr || typeof addr === 'string') reject(new PiRpcError('pi bridge has no listening port'));
          else resolvePort(addr.port);
        });
      });
      this.server.unref();
      if (this.closed) throw new PiRpcError('pi bridge is closed');
      await this.writePrivate(this.descriptor, JSON.stringify({ version: 1, port }));
    })().catch(async error => {
      for (const socket of this.sockets) socket.destroy();
      if (this.server.listening) await new Promise<void>(resolveClose => this.server.close(() => resolveClose()));
      this.starting = undefined;
      throw error;
    });
  }

  private async writePrivate(path: string, contents: string): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private mutate<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const mutation = (this.mutations.get(owner) ?? Promise.resolve()).then(work);
    const settled = mutation.then(() => undefined, () => undefined);
    this.mutations.set(owner, settled);
    void settled.then(() => { if (this.mutations.get(owner) === settled) this.mutations.delete(owner); });
    return mutation;
  }

  provision(sessionId: string, launchKey?: string): Promise<{ extension: string; secretEnv: Record<string, string>; launchMarker: string }> {
    const owner = digest(sessionId);
    if (this.closed) return Promise.reject(new PiRpcError('pi bridge is closed'));
    return this.mutate(owner, async () => {
      await access(extension).catch(() => {
        throw new AppError('NATIVE_UNAVAILABLE', `Missing Pi terminal extension at ${extension}. Rebuild or reinstall Riffet.`, 503);
      });
      await this.start();
      if (this.closed) throw new PiRpcError('pi bridge is closed');
      this.disconnectOwner(owner);
      const token = randomBytes(32).toString('hex');
      await this.writePrivate(this.tokenPath(owner), JSON.stringify({ token, launchKey }));
      this.disconnectOwner(owner);
      if (this.closed) {
        await rm(this.tokenPath(owner), { force: true });
        throw new PiRpcError('pi bridge is closed');
      }
      return {
        extension,
        launchMarker: digest(token),
        secretEnv: {
          RIFFET_PI_BRIDGE_DESCRIPTOR: this.descriptor,
          RIFFET_PI_BRIDGE_OWNER: owner,
          RIFFET_PI_BRIDGE_TOKEN: token,
        },
      };
    });
  }

  async marker(sessionId: string): Promise<string | undefined> {
    return (await this.launchIdentity(sessionId))?.marker;
  }

  async launchIdentity(sessionId: string): Promise<{ marker: string; launchKey?: string } | undefined> {
    const credential = await this.credential(digest(sessionId));
    return credential && { marker: digest(credential.token), launchKey: credential.launchKey };
  }

  connect(sessionId: string, handlers: PiRpcHandlers, timeoutMs = CONNECT_TIMEOUT_MS): Promise<PiRpcTransport> {
    const owner = digest(sessionId);
    if (this.closed) return Promise.reject(new PiRpcError('pi bridge is closed'));
    if (this.waiters.has(owner) || this.peers.get(owner)?.transport) return Promise.reject(new PiRpcError('pi bridge already has a connection request'));
    return new Promise<PiRpcTransport>((resolveTransport, reject) => {
      const timer = setTimeout(() => {
        this.cancelWaiter(owner, new PiRpcError('pi did not connect to its terminal bridge'));
      }, timeoutMs);
      timer.unref();
      const waiter = { handlers, resolve: resolveTransport, reject, timer };
      this.waiters.set(owner, waiter);
      void this.start().then(() => {
        if (this.waiters.get(owner) === waiter) this.attach(owner);
      }, (error: Error) => {
        if (this.waiters.get(owner) === waiter) this.cancelWaiter(owner, error);
      });
    });
  }

  private accept(socket: Socket): void {
    if (this.closed) { socket.destroy(); return; }
    this.sockets.add(socket);
    socket.unref();
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); this.sockets.delete(socket); });
    void this.authenticate(socket).finally(() => clearTimeout(timer)).catch(() => socket.destroy());
  }

  private async authenticate(socket: Socket): Promise<void> {
    const [version, owner, challenge, ...rest] = (await receiveHandshake(socket)).split(' ');
    if (version !== '1' || !owner || !HEX.test(owner) || !challenge || !HEX.test(challenge) || rest.length) {
      throw new PiRpcError('invalid pi bridge handshake');
    }
    const token = (await this.credential(owner))?.token;
    if (!token || socket.destroyed) throw new PiRpcError('unknown pi bridge session');
    const serverChallenge = randomBytes(32).toString('hex');
    const answer = receiveHandshake(socket);
    socket.write(`${proof(token, 'server', owner, challenge)} ${serverChallenge}\n`);
    const received = await answer;
    const expected = proof(token, 'extension', owner, serverChallenge);
    if (!HEX.test(received) || !timingSafeEqual(Buffer.from(received), Buffer.from(expected)) || token !== (await this.credential(owner))?.token || socket.destroyed) {
      throw new PiRpcError('pi bridge authentication failed');
    }
    this.peers.get(owner)?.socket.destroy();
    const peer = { socket };
    this.peers.set(owner, peer);
    socket.once('close', () => { if (this.peers.get(owner) === peer) this.peers.delete(owner); });
    this.attach(owner);
  }

  private attach(owner: string): void {
    const peer = this.peers.get(owner);
    const waiter = this.waiters.get(owner);
    if (!peer || peer.socket.destroyed || !waiter) return;
    const { socket } = peer;
    this.waiters.delete(owner);
    clearTimeout(waiter.timer);
    const transport = peer.transport = new PiRpcTransport(socket, socket, {
      onEvent: waiter.handlers.onEvent,
      onClose: error => {
        socket.destroy();
        waiter.handlers.onClose?.(error);
      },
    });
    socket.write('ready\n');
    waiter.resolve(transport);
  }

  disconnect(sessionId: string): void {
    this.disconnectOwner(digest(sessionId));
  }

  cancelPending(sessionId: string, reason: Error = new PiRpcError('pi bridge connection was cancelled')): void {
    this.cancelWaiter(digest(sessionId), reason);
  }

  private cancelWaiter(owner: string, reason: Error): void {
    const waiter = this.waiters.get(owner);
    if (waiter) {
      this.waiters.delete(owner);
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
  }

  private disconnectOwner(owner: string): void {
    this.cancelWaiter(owner, new PiRpcError('pi bridge was detached'));
    const peer = this.peers.get(owner);
    this.peers.delete(owner);
    peer?.transport?.close(new PiRpcError('pi bridge was detached'));
    peer?.socket.destroy();
  }

  forget(sessionId: string, launchMarker: string): Promise<void> {
    const owner = digest(sessionId);
    return this.mutate(owner, async () => {
      const credential = await this.credential(owner);
      if (!credential || digest(credential.token) !== launchMarker) return;
      await rm(this.tokenPath(owner), { force: true });
      this.disconnectOwner(owner);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const owner of this.waiters.keys()) this.disconnectOwner(owner);
    for (const owner of this.peers.keys()) this.disconnectOwner(owner);
    for (const socket of this.sockets) socket.destroy();
    await this.starting?.catch(() => undefined);
    await Promise.all(this.mutations.values());
    if (this.server.listening) await new Promise<void>(resolveClose => this.server.close(() => resolveClose()));
    if (this.temporary) await rm(this.directory, { recursive: true, force: true });
  }
}
