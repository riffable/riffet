import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STEALTH_KNOCK_BYTES,
  STEALTH_KNOCK_WINDOW_SECS,
  computeStealthKnock,
  deriveLinkPsk,
  deriveLinkPskBytes,
  deriveRelayToken,
  dualTrackTransport,
  gateExecutable,
  gateUdpTransport,
  verifyStealthKnock,
} from './transport-gate.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function listenTcp(onConn: (socket: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(onConn);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('unexpected address'));
        return;
      }
      cleanups.push(() => new Promise<void>(done => server.close(() => done())));
      resolve({ server, port: addr.port });
    });
  });
}

function findFreeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    import('node:dgram').then(({ createSocket }) => {
      const sock = createSocket('udp4');
      sock.once('error', reject);
      sock.bind(0, '127.0.0.1', () => {
        const port = sock.address().port;
        sock.close(() => resolve(port));
      });
    }, reject);
  });
}

describe('transport-gate crypto & framing helpers', () => {
  it('derives deterministic 32-byte domain-separated PSK from invite key', () => {
    const inviteKey = randomBytes(32).toString('base64url');
    const psk1 = deriveLinkPsk(inviteKey);
    const psk2 = deriveLinkPsk(inviteKey);
    const pskOther = deriveLinkPsk(randomBytes(32).toString('base64url'));

    expect(psk1).toBe(psk2);
    expect(psk1).not.toBe(pskOther);
    expect(Buffer.from(psk1, 'base64url')).toHaveLength(32);

    const raw = deriveLinkPskBytes(Buffer.from('test-secret'));
    expect(raw).toHaveLength(32);
  });

  it('derives distinct opaque 32-byte relay tokens per slot', () => {
    const psk = deriveLinkPskBytes(Buffer.from('relay-secret'));
    const t1 = deriveRelayToken(psk, 1);
    const t2 = deriveRelayToken(psk, 2);
    expect(t1).toHaveLength(32);
    expect(t1.equals(t2)).toBe(false);
    expect(t1.equals(deriveRelayToken(psk, 1n))).toBe(true);
  });

  it('computes and verifies time-windowed HMAC stealth knocks with ±1 window & replay protection', () => {
    const psk = deriveLinkPskBytes(Buffer.from('stealth-secret'));
    const wrongPsk = deriveLinkPskBytes(Buffer.from('wrong-secret'));
    const nowMs = 1_700_000_100_000;
    const replay = new Set<string>();

    const knock = computeStealthKnock(psk, nowMs);
    expect(knock).toHaveLength(STEALTH_KNOCK_BYTES);

    // Wrong PSK rejected
    expect(verifyStealthKnock(knock, wrongPsk, nowMs, replay)).toBe(false);
    // Tampered byte rejected
    const tampered = Buffer.from(knock);
    tampered[STEALTH_KNOCK_BYTES - 1] ^= 0x01;
    expect(verifyStealthKnock(tampered, psk, nowMs, replay)).toBe(false);

    // Valid knock accepted once, replay rejected
    expect(verifyStealthKnock(knock, psk, nowMs, replay)).toBe(true);
    expect(verifyStealthKnock(knock, psk, nowMs, replay)).toBe(false);

    // Previous and next 30s windows accepted with fresh nonces
    const prevKnock = computeStealthKnock(psk, nowMs - STEALTH_KNOCK_WINDOW_SECS * 1000);
    const nextKnock = computeStealthKnock(psk, nowMs + STEALTH_KNOCK_WINDOW_SECS * 1000);
    expect(verifyStealthKnock(prevKnock, psk, nowMs, replay)).toBe(true);
    expect(verifyStealthKnock(nextKnock, psk, nowMs, replay)).toBe(true);

    // Stale window (-90s) rejected
    const staleKnock = computeStealthKnock(psk, nowMs - 3 * STEALTH_KNOCK_WINDOW_SECS * 1000);
    expect(verifyStealthKnock(staleKnock, psk, nowMs, replay)).toBe(false);
  });

  it('honors RIFFET_GATE_BIN override in gateExecutable()', () => {
    expect(gateExecutable({ RIFFET_GATE_BIN: '/nonexistent/path/riffet-gate' })).toBeUndefined();
    expect(gateExecutable({ RIFFET_GATE_BIN: process.execPath })).toBe(process.execPath);
  });

  it('rejects cleanly without unhandled ABORT_ERR when gateUdpTransport exits or times out before ready', async () => {
    await expect(gateUdpTransport({
      bin: process.execPath,
      remote: '127.0.0.1:1',
      configPath: '/nonexistent/config.json',
      timeoutMs: 250,
    })).rejects.toThrow(/exited|timed out/i);
  });
});

describe('dualTrackTransport', () => {
  it('selects gate-udp when primary UDP stealth transport succeeds quickly', async () => {
    const [gateA, gateB] = duplexPair();
    cleanups.push(() => { gateA.destroy(); gateB.destroy(); });
    const fallback = vi.fn(async () => duplexPair()[0]);

    const res = await dualTrackTransport({
      tryGate: async () => gateA,
      fallback,
      fallbackAfterMs: 500,
    });

    expect(res.track).toBe('gate-udp');
    expect(res.stream).toBe(gateA);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('transparently falls back to WebSocket when gate-udp errors', async () => {
    const [wsA, wsB] = duplexPair();
    cleanups.push(() => { wsA.destroy(); wsB.destroy(); });
    const onFallback = vi.fn();

    const res = await dualTrackTransport({
      tryGate: async () => { throw new Error('UDP blocked'); },
      fallback: async () => wsA,
      fallbackAfterMs: 500,
      onFallback,
    });

    expect(res.track).toBe('websocket');
    expect(res.stream).toBe(wsA);
    expect(res.fallbackReason).toContain('UDP blocked');
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('transparently falls back to WebSocket on timeout and destroys late gate streams', async () => {
    const [wsA, wsB] = duplexPair();
    const [lateA, lateB] = duplexPair();
    cleanups.push(() => { wsA.destroy(); wsB.destroy(); lateA.destroy(); lateB.destroy(); });

    let resolveLate!: (s: typeof lateA) => void;
    const latePromise = new Promise<typeof lateA>(r => { resolveLate = r; });

    const res = await dualTrackTransport({
      tryGate: () => latePromise,
      fallback: async () => wsA,
      fallbackAfterMs: 60,
    });

    expect(res.track).toBe('websocket');
    expect(res.stream).toBe(wsA);
    expect(res.fallbackReason).toContain('timed out');

    // A late-arriving UDP stream must be destroyed automatically so no file descriptors leak.
    resolveLate(lateA);
    await new Promise(r => setTimeout(r, 20));
    expect(lateA.destroyed).toBe(true);
  });
});

describe('riffet-gate live native binary smoke tests', () => {
  const bin = gateExecutable();

  it.skipIf(!bin)('reports version JSON and generates valid X25519 keypairs', () => {
    const version = JSON.parse(execFileSync(bin!, ['version', '--json'], { encoding: 'utf8' }));
    expect(version.ok).toBe(true);
    expect(version.service).toBe('riffet-gate');
    expect(typeof version.buildHash).toBe('string');

    const kp = JSON.parse(execFileSync(bin!, ['keygen', '--json'], { encoding: 'utf8' }));
    expect(Buffer.from(kp.publicKey, 'base64url')).toHaveLength(32);
    expect(Buffer.from(kp.privateKey, 'base64url')).toHaveLength(32);
  });

  it.skipIf(!bin)('bridges live Noise_IKpsk2 UDP traffic via dualTrackTransport', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'riffet-gate-test-'));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const serverKp = JSON.parse(execFileSync(bin!, ['keygen', '--json'], { encoding: 'utf8' }));
    const clientKp = JSON.parse(execFileSync(bin!, ['keygen', '--json'], { encoding: 'utf8' }));
    const psk = deriveLinkPsk(randomBytes(32).toString('base64url'));

    const echo = await listenTcp(sock => {
      sock.on('data', chunk => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
    });
    const udpPort = await findFreeUdpPort();

    const serverCfgPath = join(workDir, 'server.json');
    const clientCfgPath = join(workDir, 'client.json');
    writeFileSync(serverCfgPath, JSON.stringify({
      privateKey: serverKp.privateKey,
      peers: [{ publicKey: clientKp.publicKey, psk }],
    }));
    writeFileSync(clientCfgPath, JSON.stringify({
      privateKey: clientKp.privateKey,
      serverPublicKey: serverKp.publicKey,
      psk,
    }));

    const serverProc = spawn(
      bin!,
      ['udp-server', '--listen', `127.0.0.1:${udpPort}`, '--backend', `127.0.0.1:${echo.port}`, '--config', serverCfgPath],
      { stdio: 'ignore' },
    );
    cleanups.push(() => { if (serverProc.exitCode === null) serverProc.kill('SIGTERM'); });

    // Give the native UDP server a brief moment to bind
    await new Promise(r => setTimeout(r, 80));

    const fallback = vi.fn(async () => duplexPair()[0]);
    const result = await dualTrackTransport({
      gate: {
        bin: bin!,
        remote: `127.0.0.1:${udpPort}`,
        configPath: clientCfgPath,
        timeoutMs: 2_000,
      },
      fallback,
      fallbackAfterMs: 2_500,
    });
    cleanups.push(() => { if (!result.stream.destroyed) result.stream.destroy(); });

    expect(result.track).toBe('gate-udp');
    expect(fallback).not.toHaveBeenCalled();

    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('echo timed out')), 2_000);
      result.stream.once('data', chunk => {
        clearTimeout(timer);
        resolve(Buffer.from(chunk).toString('utf8'));
      });
      result.stream.once('error', err => { clearTimeout(timer); reject(err); });
      result.stream.write('hello-stealth-udp');
    });

    expect(reply).toBe('ECHO:hello-stealth-udp');
    result.stream.destroy();
  });

  it.skipIf(!bin)('Node stealth knock header matches Rust stealth-server & plain HTTP hits fallback', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'riffet-gate-stealth-'));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const serverKp = JSON.parse(execFileSync(bin!, ['keygen', '--json'], { encoding: 'utf8' }));
    const clientKp = JSON.parse(execFileSync(bin!, ['keygen', '--json'], { encoding: 'utf8' }));
    const pskB64 = deriveLinkPsk(randomBytes(32).toString('base64url'));
    const pskBuf = Buffer.from(pskB64, 'base64url');

    let fallbackHits = 0;
    const fallbackSrv = await listenTcp(sock => {
      fallbackHits += 1;
      sock.once('data', () => {
        sock.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\npublic-ok');
      });
    });
    const backendSrv = await listenTcp(sock => {
      sock.end('private-backend');
    });

    // Reserve a free TCP port for stealth-server
    const tempSrv = await listenTcp(() => {});
    const listenPort = tempSrv.port;
    await new Promise<void>(done => tempSrv.server.close(() => done()));

    const serverCfgPath = join(workDir, 'server.json');
    writeFileSync(serverCfgPath, JSON.stringify({
      privateKey: serverKp.privateKey,
      peers: [{ publicKey: clientKp.publicKey, psk: pskB64 }],
    }));

    const stealthProc = spawn(
      bin!,
      [
        'stealth-server',
        '--listen', `127.0.0.1:${listenPort}`,
        '--fallback', `127.0.0.1:${fallbackSrv.port}`,
        '--backend', `127.0.0.1:${backendSrv.port}`,
        '--config', serverCfgPath,
      ],
      { stdio: 'ignore' },
    );
    cleanups.push(() => { if (stealthProc.exitCode === null) stealthProc.kill('SIGTERM'); });
    await new Promise(r => setTimeout(r, 80));

    // 1. Plain HTTP probe reaches fallback server transparently
    const httpResp = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(listenPort, '127.0.0.1', () => {
        sock.write('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
      });
      let out = '';
      sock.on('data', chunk => { out += chunk.toString('utf8'); });
      sock.once('end', () => resolve(out));
      sock.once('error', reject);
    });
    expect(httpResp).toContain('HTTP/1.1 200 OK');
    expect(httpResp).toContain('public-ok');
    expect(fallbackHits).toBe(1);

    // 2. Valid Node-generated knock is recognized by Rust stealth-server (does NOT hit fallback!)
    const knockAccepted = await new Promise<boolean>((resolve, reject) => {
      const sock = net.connect(listenPort, '127.0.0.1', () => {
        const knock = computeStealthKnock(pskBuf);
        // Send valid knock + short invalid Noise length so Rust closes quietly without hitting fallback
        sock.write(Buffer.concat([knock, Buffer.from([0x00, 0x02, 0xaa, 0xbb])]));
        sock.end();
      });
      let out = '';
      sock.on('data', chunk => { out += chunk.toString('utf8'); });
      sock.once('close', () => resolve(out.length === 0));
      sock.once('error', reject);
    });
    expect(knockAccepted).toBe(true);
    expect(fallbackHits).toBe(1);
  });
});
