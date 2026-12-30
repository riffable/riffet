import type { SpeechSession, SpeechSessionOptions } from '@riffet/plugin-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DICTATION_BUDGET } from '../../../../packages/contracts/src/index.js';
import { DictationConnection, type DictationSocket, type ResolvedRecognizer } from './connection.js';

type ServerMessage = { type: string; [key: string]: unknown };

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const connections: DictationConnection[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) connection.closed();
});

function setup(options: { language?: string; signal?: AbortSignal } = {}) {
  const sent: ServerMessage[] = [];
  const close = vi.fn();
  const socket: DictationSocket = {
    bufferedAmount: 0,
    send: vi.fn((text: string) => { sent.push(JSON.parse(text) as ServerMessage); }),
    close,
  };
  const append = vi.fn();
  const finish = vi.fn(async () => '  final text \n');
  const session: SpeechSession = { append, finish };
  const open = vi.fn(async (_options: SpeechSessionOptions) => session);
  const language = vi.fn(() => options.language);
  const resolved: ResolvedRecognizer = {
    recognizer: {
      status: async () => ({ ready: true as const, streaming: true }),
      open,
    },
    streaming: true,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const connection = new DictationConnection(socket, {
    resolve: async () => resolved,
    language,
  });
  connections.push(connection);
  return { connection, sent, close, append, finish, session, open, language };
}

function start(connection: DictationConnection, language?: string) {
  connection.message(Buffer.from(JSON.stringify({ type: 'start', language })), false);
}

async function waitForOpen(harness: ReturnType<typeof setup>) {
  await vi.waitFor(() => expect(harness.open).toHaveBeenCalledTimes(1));
}

async function waitForReady(harness: ReturnType<typeof setup>) {
  await vi.waitFor(() => expect(harness.sent.some(message => message.type === 'ready')).toBe(true));
}

async function waitForClose(harness: ReturnType<typeof setup>) {
  await vi.waitFor(() => expect(harness.close).toHaveBeenCalledTimes(1));
}

function errorMessage(harness: ReturnType<typeof setup>): ServerMessage {
  const message = harness.sent.find(item => item.type === 'error');
  expect(message).toBeDefined();
  return message!;
}

describe('DictationConnection start', () => {
  it.each([
    { requested: 'fr', fallback: 'en', expected: 'fr', usesFallback: false },
    { requested: undefined, fallback: 'en', expected: 'en', usesFallback: true },
    { requested: '   ', fallback: 'en', expected: 'en', usesFallback: true },
  ])('uses the requested language or the configured fallback ($expected)', async ({ requested, fallback, expected, usesFallback }) => {
    const harness = setup({ language: fallback });
    start(harness.connection, requested);
    await waitForReady(harness);

    expect(harness.open.mock.calls[0][0].language).toBe(expected);
    expect(harness.language).toHaveBeenCalledTimes(usesFallback ? 1 : 0);
  });
});

it('queues PCM while opening, flushes it after open, and returns trimmed final text', async () => {
  const harness = setup();
  const opening = deferred<SpeechSession>();
  harness.open.mockImplementationOnce(() => opening.promise);
  start(harness.connection);
  await waitForOpen(harness);

  const first = Int16Array.from([1, -2]);
  const second = Int16Array.from([3, -4, 5]);
  for (const pcm of [first, second]) {
    harness.connection.message(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), true);
  }
  expect(harness.append).not.toHaveBeenCalled();

  opening.resolve(harness.session);
  await waitForReady(harness);
  await vi.waitFor(() => expect(harness.append).toHaveBeenCalledTimes(2));
  expect(harness.append.mock.calls.map(([pcm]) => Array.from(pcm))).toEqual([
    [1, -2],
    [3, -4, 5],
  ]);

  harness.finish.mockResolvedValueOnce('  hello world\n');
  harness.connection.message(Buffer.from(JSON.stringify({ type: 'finish' })), false);
  await waitForClose(harness);

  expect(harness.finish).toHaveBeenCalledTimes(1);
  expect(harness.sent.find(message => message.type === 'final')).toEqual({ type: 'final', text: 'hello world' });
  expect(harness.close).toHaveBeenCalledWith(1000, 'Done');
});

it('marks a recognizer abort after open as retryable', async () => {
  const plugin = new AbortController();
  const harness = setup({ signal: plugin.signal });
  start(harness.connection);
  await waitForReady(harness);

  plugin.abort();
  await waitForClose(harness);

  expect(errorMessage(harness)).toMatchObject({ code: 'RECOGNIZER_UNAVAILABLE', retryable: true });
  expect(harness.close).toHaveBeenCalledWith(1000, 'Failed');
});

it('marks a recognizer abort while opening as non-retryable', async () => {
  const plugin = new AbortController();
  const harness = setup({ signal: plugin.signal });
  const opening = deferred<SpeechSession>();
  harness.open.mockImplementationOnce(() => opening.promise);
  start(harness.connection);
  await waitForOpen(harness);

  plugin.abort();
  await waitForClose(harness);

  expect(errorMessage(harness)).toMatchObject({ code: 'RECOGNIZER_UNAVAILABLE', retryable: false });
  expect(harness.close).toHaveBeenCalledWith(1000, 'Failed');
  opening.resolve(harness.session);
  await opening.promise;
  await Promise.resolve();
  expect(harness.append).not.toHaveBeenCalled();
});

it.each([
  { label: 'odd-length', bytes: 1 },
  { label: 'oversized', bytes: DICTATION_BUDGET.frameBytes + 2 },
])('rejects an $label audio frame', async ({ bytes }) => {
  const harness = setup();
  start(harness.connection);
  await waitForReady(harness);

  harness.connection.message(Buffer.alloc(bytes), true);
  await waitForClose(harness);

  expect(errorMessage(harness)).toMatchObject({ code: 'DICTATION_PROTOCOL', retryable: false });
  expect(harness.append).not.toHaveBeenCalled();
  expect(harness.close).toHaveBeenCalledWith(1000, 'Failed');
});

it('cancels without finishing the recognizer session', async () => {
  const harness = setup();
  start(harness.connection);
  await waitForReady(harness);
  const recognizerSignal = harness.open.mock.calls[0][0].signal;

  harness.connection.message(Buffer.from(JSON.stringify({ type: 'cancel' })), false);

  expect(harness.close).toHaveBeenCalledWith(1000, 'Cancelled');
  expect(harness.finish).not.toHaveBeenCalled();
  expect(recognizerSignal.aborted).toBe(true);
  expect(harness.sent.some(message => message.type === 'final' || message.type === 'error')).toBe(false);
});
