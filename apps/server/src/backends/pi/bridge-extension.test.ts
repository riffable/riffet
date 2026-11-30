import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiBridge } from './bridge.js';
// @ts-expect-error Pi loads this standalone extension with its own module resolver.
import activate from './bridge-extension.mjs';
import type { PiRpcTransport } from './transport.js';

vi.mock('@earendil-works/pi-ai', () => ({ getSupportedThinkingLevels: () => ['off', 'high'] }));

type Frame = Record<string, unknown>;
type Hook = (event: Frame, context: FakePi['context']) => Frame | void | Promise<Frame | void>;

function hold() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

class FakePi {
  readonly entries: Frame[] = [];
  readonly requests: string[] = [];
  readonly inputs: string[] = [];
  readonly gates = new Map<string, Promise<void>>();
  readonly deferred: Array<() => Promise<void>> = [];
  readonly abort = vi.fn();
  model = { provider: 'test', id: 'model-a' };
  holdSettled?: Promise<void>;
  isSettling = false;
  isStreaming = false;
  reportsEntryCount = true;
  nestedInput?: (text: string) => string | undefined;
  beforeProvider?: () => void;
  readonly context = {
    sessionManager: {
      getLeafEntry: () => this.entries.at(-1),
      getLeafId: () => this.entries.at(-1)?.id ?? null,
      getEntry: (id: string) => this.entries.find(entry => entry.id === id),
      getEntries: () => this.entries,
      getEntryCount: () => this.reportsEntryCount ? this.entries.length : undefined,
      getSessionId: () => 'pi-native',
      getSessionFile: () => undefined,
    },
    isIdle: () => !this.isStreaming,
    hasPendingMessages: () => false,
    abort: this.abort,
    model: this.model,
  };
  private hooks = new Map<string, Hook[]>();

  start() {
    this.hooks = new Map();
    activate({
      on: (event: string, hook: Hook) => {
        const hooks = this.hooks.get(event) ?? [];
        hooks.push(hook);
        this.hooks.set(event, hooks);
      },
      getSessionName: () => undefined,
      getThinkingLevel: () => 'off',
      getCommands: () => [{ source: 'extension', name: 'async-dialog' }],
      sendUserMessage: (text: string) => { void this.prompt(text); },
      appendEntry: (customType: string, data: Frame) => this.append({ type: 'custom', customType, data }),
    });
    return this.emit('session_start');
  }

  async emit(type: string, data: Frame = {}) {
    const event = { type, ...data };
    let result: Frame | void = undefined;
    for (const hook of this.hooks.get(type) ?? []) result = await hook(event, this.context);
    return result;
  }

  private append(entry: Frame) {
    this.entries.push({ id: 'entry-' + this.entries.length, parentId: this.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), ...entry });
  }

  private async prompt(raw: string): Promise<void> {
    if (this.isSettling) {
      // Pi runs this ordinary closure when the preceding agent_settled callbacks finish.
      this.deferred.push(() => this.prompt(raw));
      return;
    }
    const input = await this.emit('input', { source: 'extension', text: raw });
    if (input?.action === 'handled') return;
    const text = input?.action === 'transform' ? String(input.text) : raw;
    this.inputs.push(text);
    await this.gates.get(text);
    const nested = this.nestedInput?.(text);
    if (nested) await this.prompt(nested);
    const beforeAbort = this.abort.mock.calls.length;
    this.isStreaming = true;
    await this.emit('before_agent_start', { messageType: 'user', prompt: text, images: input?.images });
    await this.emit('agent_start');
    const message = { role: 'user', content: [{ type: 'text', text }] };
    await this.emit('message_end', { message });
    this.append({ type: 'message', message });
    await this.emit('context');
    await this.emit('before_provider_request');
    this.beforeProvider?.();
    const aborted = this.abort.mock.calls.length !== beforeAbort;
    if (!aborted) this.requests.push(text);
    this.isStreaming = false;
    this.isSettling = true;
    await this.emit('agent_settled', { aborted });
    await this.holdSettled;
    this.isSettling = false;
    for (const send of this.deferred.splice(0)) await send();
  }
}

describe('Pi Bridge extension input', () => {
  let directory: string;
  let bridge: PiBridge;
  let pi: FakePi;
  let rpc: PiRpcTransport;
  let frames: Frame[];
  const owner = 'workbench';
  const connect = () => bridge.connect(owner, { onEvent: frame => frames.push(frame) });
  const state = () => rpc.request({ type: 'get_state' });
  const send = (commandId: string, message: string, expectedModel?: Frame) => rpc.request({ type: 'prompt', commandId, message, expectedModel });
  const receipt = (commandId: string) => frames.find(frame => frame.type === 'riffet_input_receipt' && frame.commandId === commandId);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'riffet-pi-extension-'));
    bridge = new PiBridge(directory);
    const { secretEnv } = await bridge.provision(owner);
    for (const [key, value] of Object.entries(secretEnv)) vi.stubEnv(key, value);
    frames = [];
    pi = new FakePi();
    const connected = connect();
    await pi.start();
    rpc = await connected;
  });

  afterEach(async () => {
    await pi.emit('session_shutdown', { reason: 'quit' });
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
    Reflect.deleteProperty(globalThis, Symbol.for('riffet.pi.bridge.state'));
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('keeps the second command identity when Pi defers it behind an agent_settled hook', async () => {
    const held = hold();
    pi.holdSettled = held.promise;
    try {
      await send('one', 'first');
      await expect.poll(() => pi.isSettling).toBe(true);
      expect((await state()).isStreaming).toBe(false);
      await send('two', 'second');
      expect((await state()).pendingSubmission).toBe('two');
      expect(pi.inputs).toEqual(['first']);
    } finally {
      held.resolve();
    }
    await expect.poll(() => receipt('two')).toBeDefined();
    expect(receipt('one')?.entryId).not.toBe(receipt('two')?.entryId);
    expect(pi.inputs).toEqual(['first', 'second']);
    expect(pi.requests).toEqual(pi.inputs);
  });

  it('keeps pending identity after 31 seconds and a new Pi extension runner', async () => {
    const held = hold();
    pi.gates.set('slow preflight', held.promise);
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await send('slow', 'slow preflight');
      await vi.advanceTimersByTimeAsync(31_000);
      vi.useRealTimers();
      expect((await state()).pendingSubmission).toBe('slow');
      await pi.emit('session_shutdown', { reason: 'reload' });
      await expect.poll(() => rpc.isClosed).toBe(true);
      const connected = connect();
      await pi.start();
      rpc = await connected;
      expect((await state()).pendingSubmission).toBe('slow');
      expect(process.env.RIFFET_PI_BRIDGE_TOKEN).toBeUndefined();
    } finally {
      vi.useRealTimers();
      held.resolve();
    }
    await expect.poll(() => receipt('slow')).toBeDefined();
    expect(pi.requests).toEqual(['slow preflight']);
  });

  it('cancels only the requested preflight and blocks it when it eventually starts', async () => {
    const held = hold();
    pi.gates.set('awaiting input', held.promise);
    pi.nestedInput = text => text === 'awaiting input' ? 'independent extension input' : undefined;
    try {
      await send('pending', 'awaiting input');
      await expect.poll(() => pi.inputs).toEqual(['awaiting input']);
      await expect(rpc.request({ type: 'abort', expectedCommandId: 'previous' })).rejects.toThrow('turn to stop has changed');
      await rpc.request({ type: 'abort', expectedCommandId: 'pending' });
      expect(pi.abort).not.toHaveBeenCalled();
    } finally {
      held.resolve();
    }
    await expect.poll(() => pi.abort.mock.calls.length).toBe(1);
    await expect.poll(() => frames.some(frame => frame.type === 'agent_settled' && frame.aborted === true)).toBe(true);
    expect(receipt('pending')).toBeUndefined();
    expect(pi.requests).toEqual(['independent extension input']);
  });

  it('leaves asynchronous extension slash commands to the TUI and blocks conflicts before provider I/O', async () => {
    await expect(send('slash', '/async-dialog argument')).rejects.toThrow('command in its terminal');
    expect(pi.inputs).toEqual([]);
    expect((await state()).leafId).toBeNull();
    const held = hold();
    const expected = { provider: 'test', modelId: 'model-a', thinkingLevel: 'off' };
    pi.gates.set('delayed selection', held.promise);
    try {
      await send('preflight-conflict', 'delayed selection', expected);
      await expect.poll(() => pi.inputs).toEqual(['delayed selection']);
      pi.model.id = 'model-b';
    } finally {
      held.resolve();
    }
    await expect.poll(() => frames.find(frame => frame.commandId === 'preflight-conflict' && frame.type === 'riffet_input_unresolved'))
      .toMatchObject({ failed: true, cancelled: false });
    await expect.poll(() => pi.isSettling || pi.isStreaming).toBe(false);
    expect(receipt('preflight-conflict')).toBeUndefined();
    expect(pi.requests).toEqual([]);
    pi.model.id = 'model-a';
    const before = frames.length;
    pi.beforeProvider = () => {
      pi.model.id = 'model-b';
      void pi.emit('model_select', { model: pi.model });
    };
    await send('conflict', 'selected prompt', expected);
    await expect.poll(() => frames.slice(before).some(frame => frame.type === 'agent_settled' && frame.aborted === true)).toBe(true);
    expect(pi.abort).toHaveBeenCalledTimes(2);
    expect(pi.requests).toEqual([]);
  });

  it('reports an explicit return to the tree root for Pi without a cheap entry count', async () => {
    pi.reportsEntryCount = false;
    await send('one', 'first');
    await expect.poll(() => receipt('one')).toBeDefined();
    await pi.emit('session_tree', { oldLeafId: receipt('one')?.entryId, newLeafId: null });
    await expect.poll(() => frames.find(frame => frame.type === 'session_tree'))
      .toMatchObject({ newLeafId: null, entryCount: pi.entries.length });
  });
});
