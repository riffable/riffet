import { describe, expect, it, vi } from 'vitest';
import { verifyTerminalInputRelease, type TerminalReleaseSnapshot } from './surface-release.js';

interface TestTerminal extends TerminalReleaseSnapshot {
  id: string;
  kind?: string;
  sessionId?: string;
}

function portOf(snapshots: Array<TestTerminal | Error | undefined>) {
  let index = 0;
  return {
    get: vi.fn(async (_id: string): Promise<TestTerminal | undefined> => {
      const next = snapshots[Math.min(index++, snapshots.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    }),
  };
}

describe('verifyTerminalInputRelease', () => {
  it('passes when terminal stays live with the same epoch and callbacks succeed', async () => {
    const pre: TestTerminal = { id: 't1', state: 'running', epoch: 7, kind: 'native', sessionId: 's1' };
    const post: TestTerminal = { id: 't1', state: 'running', epoch: 7, kind: 'native', sessionId: 's1' };
    const terminals = portOf([pre, post]);
    const verify = vi.fn(async (t: TestTerminal) => t.epoch === 7);
    const postVerify = vi.fn(async (t: TestTerminal) => t === post);

    const allowed = await verifyTerminalInputRelease({
      terminals,
      terminalId: 't1',
      requireUnowned: true,
      matchesTerminal: t => t.kind === 'native' && t.sessionId === 's1',
      verify,
      postVerify,
    });

    expect(allowed).toBe(true);
    expect(terminals.get).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledWith(pre);
    expect(postVerify).toHaveBeenCalledWith(post);
  });

  it('rejects when terminal is exited, missing, or throws before or after verify', async () => {
    const live: TestTerminal = { id: 't1', state: 'running', epoch: 1 };
    const exited: TestTerminal = { id: 't1', state: 'exited', epoch: 1 };

    await expect(verifyTerminalInputRelease({
      terminals: portOf([exited]),
      terminalId: 't1',
      verify: () => true,
    })).resolves.toBe(false);

    await expect(verifyTerminalInputRelease({
      terminals: portOf([undefined]),
      terminalId: 't1',
      verify: () => true,
    })).resolves.toBe(false);

    await expect(verifyTerminalInputRelease({
      terminals: portOf([new Error('gone')]),
      terminalId: 't1',
      verify: () => true,
    })).resolves.toBe(false);

    await expect(verifyTerminalInputRelease({
      terminals: portOf([live, exited]),
      terminalId: 't1',
      verify: () => true,
    })).resolves.toBe(false);

    await expect(verifyTerminalInputRelease({
      terminals: portOf([live, new Error('post failure')]),
      terminalId: 't1',
      verify: () => true,
    })).resolves.toBe(false);
  });

  it('rejects when requireUnowned is true and ownerId appears before or after verify', async () => {
    const unowned: TestTerminal = { id: 't1', state: 'running', epoch: 3 };
    const owned: TestTerminal = { id: 't1', state: 'running', epoch: 3, ownerId: 'browser-1' };

    const preVerify = vi.fn(() => true);
    await expect(verifyTerminalInputRelease({
      terminals: portOf([owned, owned]),
      terminalId: 't1',
      requireUnowned: true,
      verify: preVerify,
    })).resolves.toBe(false);
    expect(preVerify).not.toHaveBeenCalled();

    const postVerify = vi.fn(() => true);
    await expect(verifyTerminalInputRelease({
      terminals: portOf([unowned, owned]),
      terminalId: 't1',
      requireUnowned: true,
      verify: () => true,
      postVerify,
    })).resolves.toBe(false);
    expect(postVerify).not.toHaveBeenCalled();

    await expect(verifyTerminalInputRelease({
      terminals: portOf([owned, owned]),
      terminalId: 't1',
      requireUnowned: false,
      verify: () => true,
    })).resolves.toBe(true);
  });

  it('rejects when epoch changes between pre-check and post-check (TOCTOU race)', async () => {
    const before: TestTerminal = { id: 't1', state: 'running', epoch: 4 };
    const after: TestTerminal = { id: 't1', state: 'running', epoch: 5 };
    const postVerify = vi.fn(() => true);

    const allowed = await verifyTerminalInputRelease({
      terminals: portOf([before, after]),
      terminalId: 't1',
      verify: () => true,
      postVerify,
    });

    expect(allowed).toBe(false);
    expect(postVerify).not.toHaveBeenCalled();
  });

  it('rejects when matchesTerminal, verify, or postVerify returns false', async () => {
    const match: TestTerminal = { id: 't1', state: 'running', epoch: 2, sessionId: 's1' };
    const mismatch: TestTerminal = { id: 't1', state: 'running', epoch: 2, sessionId: 's2' };

    await expect(verifyTerminalInputRelease({
      terminals: portOf([match, mismatch]),
      terminalId: 't1',
      matchesTerminal: t => t.sessionId === 's1',
      verify: () => true,
    })).resolves.toBe(false);

    const terminals = portOf([match, match]);
    const postVerify = vi.fn(() => true);
    await expect(verifyTerminalInputRelease({
      terminals,
      terminalId: 't1',
      verify: () => false,
      postVerify,
    })).resolves.toBe(false);
    expect(terminals.get).toHaveBeenCalledTimes(1);
    expect(postVerify).not.toHaveBeenCalled();

    await expect(verifyTerminalInputRelease({
      terminals: portOf([match, match]),
      terminalId: 't1',
      verify: () => true,
      postVerify: () => false,
    })).resolves.toBe(false);
  });
});
