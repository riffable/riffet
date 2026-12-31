import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpeechCapabilities, SpeechRecognizer, SpeechSession, SpeechSessionOptions } from '@riffet/plugin-api';
import {
  decodeVoiceBinaryFrame,
  encodeVoiceBinaryFrame,
  VOICE_DOWNLINK_SAMPLE_RATE,
  VOICE_FRAME_FLAGS,
  VOICE_FRAME_KIND,
  VOICE_PROTOCOL_VERSION,
  type TimelineRow,
  type VoiceBinaryHeader,
  type VoiceClientMessage,
  type VoiceServerMessage,
} from '../../../../packages/contracts/src/index.js';
import type { TimelineChange } from '../timeline/service.js';
import { BargeInArbiter } from './arbiter.js';
import {
  VoiceConnection,
  type DirectSpeechStream,
  type VoiceConnectionDeps,
  type VoiceSocket,
} from './connection.js';

const CAPABILITIES: SpeechCapabilities = {
  input: 'segment',
  output: 'stream',
  cancellation: 'cooperative',
  maxSegmentChars: 120,
  concurrency: 1,
  processing: 'local',
};

function makePcm(ms: number, amplitude = 4_000): Uint8Array {
  const samples = Math.round((VOICE_DOWNLINK_SAMPLE_RATE * ms) / 1_000);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, i % 2 ? amplitude : -amplitude, true);
  }
  return out;
}

function immediateTts(chunks: readonly Uint8Array[], reply = true): Extract<DirectSpeechStream, { engine: 'server' }> {
  return {
    engine: 'server',
    reply,
    capabilities: CAPABILITIES,
    async *stream() {
      for (const chunk of chunks) yield chunk;
    },
    close: vi.fn(),
  };
}

/** Yields one small first chunk, then holds the rest behind a gate so pause/stop can interleave. */
function gatedReadTts(first: Uint8Array, rest: Uint8Array) {
  let releaseRest!: () => void;
  const restGate = new Promise<void>(resolve => { releaseRest = resolve; });
  let markFirstConsumed!: () => void;
  const firstConsumed = new Promise<void>(resolve => { markFirstConsumed = resolve; });
  let markRestProcessed!: () => void;
  const restProcessed = new Promise<void>(resolve => { markRestProcessed = resolve; });
  const signals: AbortSignal[] = [];
  const tts: Extract<DirectSpeechStream, { engine: 'server' }> = {
    engine: 'server',
    reply: true,
    capabilities: CAPABILITIES,
    async *stream(_text, signal) {
      signals.push(signal);
      yield first;
      markFirstConsumed();
      await restGate;
      if (signal.aborted) return;
      yield rest;
      markRestProcessed();
    },
    close: vi.fn(),
  };
  return { tts, releaseRest, firstConsumed, restProcessed, signals };
}

interface BinaryEvent {
  header: VoiceBinaryHeader;
  payload: Uint8Array;
}

class FakeVoiceSocket implements VoiceSocket {
  readonly json: VoiceServerMessage[] = [];
  readonly binary: BinaryEvent[] = [];
  readonly order: Array<{ kind: 'json'; message: VoiceServerMessage } | { kind: 'binary'; header: VoiceBinaryHeader }> = [];
  bufferedAmount = 0;
  readonly close = vi.fn();

  sendJson(message: VoiceServerMessage): void {
    this.json.push(message);
    this.order.push({ kind: 'json', message });
  }

  sendBinary(frame: Uint8Array): void {
    const decoded = decodeVoiceBinaryFrame(frame);
    if (!decoded) throw new Error('server sent an invalid downlink frame');
    this.binary.push({ header: decoded.header, payload: decoded.payload });
    this.order.push({ kind: 'binary', header: decoded.header });
  }
}

function messagesOf<T extends VoiceServerMessage['type']>(
  socket: FakeVoiceSocket,
  type: T,
): Array<Extract<VoiceServerMessage, { type: T }>> {
  return socket.json.filter((message): message is Extract<VoiceServerMessage, { type: T }> => message.type === type);
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
}

async function settleWithin<T>(promise: Promise<T>, description: string, timeoutMs = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${description}`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface HarnessOptions {
  finalText?: string;
  resolveTts?: VoiceConnectionDeps['resolveTts'];
  paceDownlink?: boolean;
  arbiterConfig?: Partial<NonNullable<VoiceConnectionDeps['arbiterConfig']>>;
  drainFallbackMs?: number;
}

const connections: VoiceConnection[] = [];

function createHarness(options: HarnessOptions = {}) {
  const socket = new FakeVoiceSocket();
  const opens: SpeechSessionOptions[] = [];
  const finish = vi.fn(async () => options.finalText ?? '');
  const session: SpeechSession = { append: vi.fn(), finish };
  const recognizer: SpeechRecognizer = {
    status: () => ({ ready: true, streaming: true }),
    open: vi.fn(async choices => {
      opens.push(choices);
      return session;
    }),
  };
  const unsubscribe = vi.fn();
  let timelineListener: ((change: TimelineChange) => void) | undefined;
  const submitTurn = vi.fn(async (_sessionId: string, _text: string) => ({ runId: 'run-1' }));

  const deps: VoiceConnectionDeps = {
    resolveStt: vi.fn(async () => ({ recognizer, streaming: true })),
    defaultLanguage: () => 'zh',
    resolveTts: options.resolveTts ?? (async () => ({ engine: 'device' as const })),
    readTurnAnswer: vi.fn(async () => undefined),
    subscribeTimeline: vi.fn((_sessionId: string, listener: (change: TimelineChange) => void) => {
      timelineListener = listener;
      return unsubscribe;
    }),
    submitTurn,
    assertSessionAccess: vi.fn(),
    paceDownlink: options.paceDownlink ?? false,
    arbiterConfig: {
      aecWarmupMs: 0,
      falseInterruptionTimeoutMs: 60_000,
      eouMinSilenceMs: 450,
      eouMaxSilenceMs: 2_200,
      ...options.arbiterConfig,
    },
    ...(options.drainFallbackMs !== undefined ? { drainFallbackMs: options.drainFallbackMs } : {}),
  };

  const connection = new VoiceConnection(socket, deps);
  connections.push(connection);

  return {
    connection,
    socket,
    opens,
    finish,
    submitTurn,
    unsubscribe,
    emitTimeline(change: TimelineChange): void {
      if (!timelineListener) throw new Error('timeline was not subscribed');
      timelineListener(change);
    },
  };
}

function send(connection: VoiceConnection, message: VoiceClientMessage): void {
  connection.message(Buffer.from(JSON.stringify(message)), false);
}

function sendMic(connection: VoiceConnection, vadSpeech: boolean): void {
  const frame = encodeVoiceBinaryFrame({
    version: VOICE_PROTOCOL_VERSION,
    kind: VOICE_FRAME_KIND.micUp,
    flags: vadSpeech ? VOICE_FRAME_FLAGS.vadSpeech : 0,
    playbackGen: 0,
    seqOrTsMs: 0,
  }, new Uint8Array(320));
  connection.message(Buffer.from(frame), true);
}

function spokenPayloadBytes(socket: FakeVoiceSocket): number {
  return socket.binary.reduce((sum, frame) => sum + frame.payload.byteLength, 0);
}

async function startPausedRead(
  harness: ReturnType<typeof createHarness>,
  tts: ReturnType<typeof gatedReadTts>,
  playedMs = 120,
  mode: 'read_aloud' | 'turn' = 'read_aloud',
  sessionId?: string,
): Promise<void> {
  send(harness.connection, { type: 'session.bind', mode, ...(sessionId ? { sessionId } : {}) });
  send(harness.connection, { type: 'output.read', text: '这是正在播放的回答，请不要打断。' });
  await waitFor(() => messagesOf(harness.socket, 'output.start').length === 1, 'output.start');
  await settleWithin(tts.firstConsumed, 'first audio chunk');
  send(harness.connection, { type: 'output.pause_candidate', playbackGen: 1, playedMs });
  await waitFor(
    () => messagesOf(harness.socket, 'state').some(message => message.phase === 'paused'),
    'paused state',
  );
  await waitFor(() => harness.opens.length === 1, 'input reopen after pause');
}

function assistantRow(text: string, turn = 't1'): TimelineRow {
  return {
    kind: 'assistant',
    key: `answer:${turn}`,
    pos: 2,
    turn,
    seq: 1,
    rev: 1,
    text,
    phase: 'final_answer',
    event: { type: 'test', data: {}, createdAt: new Date(0).toISOString(), lastAt: new Date(0).toISOString(), sourceIds: [] },
  };
}

function completedOutline(turn = 't1'): TimelineChange {
  return {
    type: 'outline',
    generation: 'g1',
    turnCount: 1,
    turns: [{
      turn,
      turnId: turn,
      startPos: 1,
      status: 'completed',
      at: new Date(0).toISOString(),
      rows: 1,
    }],
  };
}

afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

describe('voice hello and read_aloud', () => {
  it('hello returns ready with streamingStt and the resolved ttsEngine', async () => {
    const tts = immediateTts([]);
    const harness = createHarness({ resolveTts: async () => tts });

    send(harness.connection, { type: 'hello', version: VOICE_PROTOCOL_VERSION });

    await waitFor(() => messagesOf(harness.socket, 'ready').length === 1, 'ready');
    expect(messagesOf(harness.socket, 'ready')[0]).toMatchObject({
      type: 'ready',
      version: VOICE_PROTOCOL_VERSION,
      streamingStt: true,
      ttsEngine: 'server',
      downlink: { codec: 'pcm16', sampleRate: VOICE_DOWNLINK_SAMPLE_RATE },
      features: { drained: true, mute: true, ping: true },
    });
    expect(tts.close).toHaveBeenCalledTimes(1);
  });

  it('read_aloud streams gen-tagged PCM, announces the segment before audio, and ends done', async () => {
    const pcm = makePcm(60);
    const tts = immediateTts([pcm]);
    const harness = createHarness({ resolveTts: async () => tts });

    send(harness.connection, { type: 'session.bind', mode: 'read_aloud' });
    send(harness.connection, { type: 'output.read', text: '这是一段可以朗读的回答。' });

    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'done'),
      'output.end done',
    );

    const starts = messagesOf(harness.socket, 'output.start');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ playbackGen: 1, engine: 'server', sampleRate: VOICE_DOWNLINK_SAMPLE_RATE });

    expect(harness.socket.binary.length).toBeGreaterThan(0);
    for (const frame of harness.socket.binary) {
      expect(frame.header).toMatchObject({
        version: VOICE_PROTOCOL_VERSION,
        kind: VOICE_FRAME_KIND.ttsDown,
        playbackGen: 1,
      });
      expect(frame.payload.byteLength % 2).toBe(0);
    }
    expect(spokenPayloadBytes(harness.socket)).toBe(pcm.byteLength);

    const segmentIndex = harness.socket.order.findIndex(
      event => event.kind === 'json' && event.message.type === 'output.segment',
    );
    const audioIndex = harness.socket.order.findIndex(event => event.kind === 'binary');
    expect(segmentIndex).toBeGreaterThanOrEqual(0);
    expect(segmentIndex).toBeLessThan(audioIndex);
    expect(messagesOf(harness.socket, 'output.segment')[0]?.playbackGen).toBe(1);

    expect(messagesOf(harness.socket, 'output.end')).toEqual([
      expect.objectContaining({ playbackGen: 1, reason: 'done' }),
    ]);
    expect(messagesOf(harness.socket, 'error')).toEqual([]);
  });

  it('ignores a late output.stop carrying the previous playbackGen', async () => {
    const first = gatedReadTts(makePcm(20), makePcm(20));
    const second = gatedReadTts(makePcm(20), makePcm(20));
    let calls = 0;
    const harness = createHarness({
      resolveTts: async () => (++calls === 1 ? first.tts : second.tts),
    });

    send(harness.connection, { type: 'output.read', text: '第一段回答。' });
    await settleWithin(first.firstConsumed, 'first playback audio');
    await waitFor(() => messagesOf(harness.socket, 'output.start').length === 1, 'first start');

    send(harness.connection, { type: 'output.read', text: '第二段回答。' });
    await settleWithin(second.firstConsumed, 'second playback audio');
    await waitFor(
      () => messagesOf(harness.socket, 'output.start').some(start => start.playbackGen === 2),
      'second start',
    );

    send(harness.connection, {
      type: 'output.stop',
      playbackGen: 1,
      reason: 'user',
      playedMs: 0,
    });
    await new Promise<void>(resolve => setTimeout(resolve, 10));

    expect(messagesOf(harness.socket, 'output.end').filter(end => end.playbackGen === 2)).toEqual([]);
    expect(second.signals[0]?.aborted).toBe(false);

    second.releaseRest();
    await settleWithin(second.restProcessed, 'second rest PCM');
    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.playbackGen === 2),
      'second playback end',
    );

    expect(messagesOf(harness.socket, 'output.end').filter(end => end.playbackGen === 2)).toEqual([
      expect.objectContaining({ playbackGen: 2, reason: 'done' }),
    ]);

    first.releaseRest();
  });
});

describe('two-stage barge-in recovery', () => {
  it('waits for aecWarmupMs before accepting a pause candidate', () => {
    const onPause = vi.fn();
    const arbiter = new BargeInArbiter({
      onPause,
      onResume: vi.fn(),
      onConfirmInterrupt: vi.fn(),
      onAutoEndpoint: vi.fn(),
    }, {
      aecWarmupMs: 250,
      falseInterruptionTimeoutMs: 1_500,
      eouMinSilenceMs: 450,
      eouMaxSilenceMs: 2_200,
    });
    const startedAt = 10_000;

    expect(arbiter.handlePauseCandidate(7, startedAt, 0, startedAt + 249)).toBe(false);
    expect(onPause).not.toHaveBeenCalled();
    expect(arbiter.isPaused).toBe(false);

    expect(arbiter.handlePauseCandidate(7, startedAt, 0, startedAt + 250)).toBe(true);
    expect(onPause).toHaveBeenCalledWith(7);
    expect(arbiter.isPaused).toBe(true);
    arbiter.dispose();
  });

  it.each(['嗯', '好的'])('resumes without re-synthesizing after backchannel %s', async transcript => {
    const first = makePcm(20);
    const rest = makePcm(380);
    const tts = gatedReadTts(first, rest);
    const harness = createHarness({
      finalText: transcript,
      resolveTts: async () => tts.tts,
    });

    await startPausedRead(harness, tts);
    sendMic(harness.connection, false);
    tts.releaseRest();
    await settleWithin(tts.restProcessed, 'remaining PCM');

    send(harness.connection, { type: 'input.finish', submit: false });

    await waitFor(
      () => messagesOf(harness.socket, 'output.resume').some(message => message.playbackGen === 1),
      'output.resume',
    );
    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'done'),
      'output.end done',
    );

    expect(messagesOf(harness.socket, 'output.end').some(end => end.reason === 'stopped')).toBe(false);
    expect(spokenPayloadBytes(harness.socket)).toBe(first.byteLength + rest.byteLength);
    expect(messagesOf(harness.socket, 'error')).toEqual([]);
  });

  it('resumes after the false-interruption silence timeout and drains the remaining frames', async () => {
    const first = makePcm(20);
    const rest = makePcm(380);
    const tts = gatedReadTts(first, rest);
    const harness = createHarness({
      resolveTts: async () => tts.tts,
      arbiterConfig: { falseInterruptionTimeoutMs: 30 },
    });

    await startPausedRead(harness, tts);
    sendMic(harness.connection, false);

    await waitFor(
      () => messagesOf(harness.socket, 'output.resume').some(message => message.playbackGen === 1),
      'timeout resume',
    );

    tts.releaseRest();
    await settleWithin(tts.restProcessed, 'remaining PCM');
    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'done'),
      'output.end done',
    );

    expect(spokenPayloadBytes(harness.socket)).toBe(first.byteLength + rest.byteLength);
    expect(messagesOf(harness.socket, 'output.end').some(end => end.reason === 'stopped')).toBe(false);
  });

  it('hard-stops on real interruption, reports spokenChars, and carries the spoken anchor into the turn', async () => {
    const first = makePcm(20);
    const rest = makePcm(380);
    const tts = gatedReadTts(first, rest);
    const harness = createHarness({
      finalText: '停一下，先说结论',
      resolveTts: async () => tts.tts,
    });

    await startPausedRead(harness, tts, 120, 'turn', 's1');

    tts.releaseRest();
    await settleWithin(tts.restProcessed, 'remaining PCM');
    send(harness.connection, { type: 'input.finish', submit: true });

    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'stopped'),
      'output.end stopped',
    );
    await waitFor(() => harness.submitTurn.mock.calls.length === 1, 'submitTurn');
    await waitFor(
      () => messagesOf(harness.socket, 'input.final').some(message => message.submitted === true),
      'submitted input.final',
    );

    const end = messagesOf(harness.socket, 'output.end').find(message => message.reason === 'stopped')!;
    expect(end.playbackGen).toBe(1);
    expect(end.spokenChars).toBeGreaterThan(0);
    expect(end.spokenChars).toBeLessThan('这是正在播放的回答，请不要打断。'.length);

    const final = messagesOf(harness.socket, 'input.final').find(message => message.submitted === true)!;
    expect(final.spokenAnchor).toBeTruthy();
    expect(harness.submitTurn.mock.calls[0]?.[0]).toBe('s1');
    expect(harness.submitTurn.mock.calls[0]?.[1]).toBe(
      `[用户听到「${final.spokenAnchor}」时插话]\n停一下，先说结论`,
    );
    expect(messagesOf(harness.socket, 'output.resume')).toEqual([]);
    expect(spokenPayloadBytes(harness.socket)).toBeLessThan(first.byteLength + rest.byteLength);
  });
});

describe('turn mode live answers', () => {
  function liveHarness(finalText = '总结一下。') {
    const tts = immediateTts([makePcm(40)], false);
    const harness = createHarness({ finalText, resolveTts: async () => tts });
    return { ...harness, tts };
  }

  async function submitTurn(harness: ReturnType<typeof createHarness>): Promise<void> {
    send(harness.connection, { type: 'session.bind', mode: 'turn', sessionId: 's1' });
    send(harness.connection, { type: 'input.start' });
    send(harness.connection, { type: 'input.finish', submit: true });
    await waitFor(() => harness.submitTurn.mock.calls.length === 1, 'submitTurn');
    await waitFor(
      () => messagesOf(harness.socket, 'input.final').some(message => message.submitted === true),
      'submitted input.final',
    );
  }

  it('submits input.finish and speaks live final_answer rows from the timeline subscription', async () => {
    const harness = liveHarness();
    await submitTurn(harness);

    expect(harness.submitTurn.mock.calls[0]).toEqual(['s1', '总结一下。']);

    harness.emitTimeline({
      type: 'rows',
      generation: 'g1',
      from: 1,
      to: 1,
      upserts: [assistantRow('结论已经明确。')],
      deletes: [],
    });

    await waitFor(
      () => messagesOf(harness.socket, 'output.start').some(start => start.playbackGen === 1),
      'live output.start',
    );
    await waitFor(() => harness.socket.binary.length > 0, 'live PCM');
    expect(messagesOf(harness.socket, 'output.start')[0]).toMatchObject({
      playbackGen: 1,
      turnId: 't1',
      engine: 'server',
    });

    harness.emitTimeline(completedOutline());
    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'done'),
      'live output.end done',
    );

    expect(messagesOf(harness.socket, 'output.segment').some(segment => segment.text.includes('结论已经明确'))).toBe(true);
    expect(messagesOf(harness.socket, 'error')).toEqual([]);
    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
  });

  it('output.stop stops only playback and leaves the session subscription and submitted turn alone', async () => {
    const harness = liveHarness();
    await submitTurn(harness);

    harness.emitTimeline({
      type: 'rows',
      generation: 'g1',
      from: 1,
      to: 1,
      upserts: [assistantRow('结论已经明确。')],
      deletes: [],
    });
    await waitFor(() => harness.socket.binary.length > 0, 'live PCM');

    send(harness.connection, {
      type: 'output.stop',
      playbackGen: 1,
      reason: 'user',
      playedMs: 0,
    });

    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.reason === 'stopped'),
      'output.end stopped',
    );
    await new Promise<void>(resolve => setTimeout(resolve, 10));

    expect(messagesOf(harness.socket, 'output.end').filter(end => end.playbackGen === 1)).toEqual([
      expect.objectContaining({ playbackGen: 1, reason: 'stopped' }),
    ]);
    expect(messagesOf(harness.socket, 'output.end').some(end => end.reason === 'error')).toBe(false);
    expect(messagesOf(harness.socket, 'error')).toEqual([]);
    expect(harness.submitTurn).toHaveBeenCalledTimes(1);
    expect(harness.unsubscribe).not.toHaveBeenCalled();
  });

  it('call mode with listenOnly streams live replies without starting STT or emitting DICTATION_OFF', async () => {
    const socket = new FakeVoiceSocket();
    let timelineListener: ((change: TimelineChange) => void) | undefined;
    const resolveStt = vi.fn(async () => {
      throw Object.assign(new Error('Voice input is off'), { code: 'DICTATION_OFF', retryable: false });
    });
    const connection = new VoiceConnection(socket, {
      resolveStt,
      defaultLanguage: () => undefined,
      resolveTts: async () => immediateTts([makePcm(80)], false),
      readTurnAnswer: async () => undefined,
      subscribeTimeline: (_id, listener) => {
        timelineListener = listener;
        return () => { timelineListener = undefined; };
      },
      submitTurn: async () => ({ runId: 'r1' }),
      assertSessionAccess: () => {},
      paceDownlink: false,
    });

    send(connection, { type: 'hello', version: VOICE_PROTOCOL_VERSION });
    await waitFor(() => messagesOf(socket, 'ready').length > 0, 'ready');
    expect(messagesOf(socket, 'ready')[0]).toMatchObject({ sttAvailable: false, ttsEngine: 'server' });

    send(connection, { type: 'session.bind', mode: 'call', sessionId: 's1', listenOnly: true });
    timelineListener?.({
      type: 'rows',
      generation: 'g1',
      from: 1,
      to: 1,
      upserts: [assistantRow('这是仅播报模式下的回复。')],
      deletes: [],
    });
    timelineListener?.(completedOutline());

    await waitFor(() => messagesOf(socket, 'output.end').some(end => end.reason === 'done'), 'listenOnly output.end');
    expect(messagesOf(socket, 'error')).toEqual([]);
    expect(messagesOf(socket, 'output.segment').some(seg => seg.text.includes('仅播报'))).toBe(true);
    connection.disconnect();
  });

  it('call mode waits for output.drained before reopening STT and closes prior STT when live reply starts', async () => {
    const harness = createHarness({
      resolveTts: async () => immediateTts([makePcm(40)], false),
      drainFallbackMs: 60_000,
    });

    send(harness.connection, { type: 'session.bind', mode: 'call', sessionId: 's1' });
    await waitFor(() => harness.opens.length === 1, 'initial STT open');

    // Text-submitted turn produces a live reply while call STT was open.
    harness.emitTimeline({
      type: 'rows',
      generation: 'g1',
      from: 1,
      to: 1,
      upserts: [assistantRow('文字发送也可以语音播报。')],
      deletes: [],
    });
    harness.emitTimeline(completedOutline());

    await waitFor(
      () => messagesOf(harness.socket, 'output.end').some(end => end.playbackGen === 1 && end.reason === 'done'),
      'output.end done',
    );
    // STT must stay closed until the client confirms local playback actually drained.
    expect(harness.opens.length).toBe(1);
    sendMic(harness.connection, true);
    await new Promise<void>(resolve => setTimeout(resolve, 15));
    expect(harness.opens.length).toBe(1);

    send(harness.connection, { type: 'output.drained', playbackGen: 1 });
    await waitFor(() => harness.opens.length === 2, 'STT reopen after output.drained');
    expect(messagesOf(harness.socket, 'state').at(-1)?.phase).toBe('listening');
  });

  it('input.mute cancels active STT, blocks VAD reopen while muted, and resumes on unmute', async () => {
    const harness = createHarness();
    send(harness.connection, { type: 'session.bind', mode: 'call', sessionId: 's1' });
    await waitFor(() => harness.opens.length === 1, 'initial STT open');

    send(harness.connection, { type: 'input.mute', muted: true });
    await waitFor(() => messagesOf(harness.socket, 'state').at(-1)?.phase === 'idle', 'muted idle');

    // Stray VAD frames while muted must not reopen STT.
    sendMic(harness.connection, true);
    await new Promise<void>(resolve => setTimeout(resolve, 15));
    expect(harness.opens.length).toBe(1);

    send(harness.connection, { type: 'input.mute', muted: false });
    await waitFor(() => harness.opens.length === 2, 'STT reopen after unmute');
    expect(messagesOf(harness.socket, 'state').at(-1)?.phase).toBe('listening');
  });

  it('recovers from thinking back to listening when a voice-submitted turn fails without output', async () => {
    const harness = createHarness({ finalText: '帮我查一下日志' });
    send(harness.connection, { type: 'session.bind', mode: 'call', sessionId: 's1' });
    await waitFor(() => harness.opens.length === 1, 'initial STT open');

    send(harness.connection, { type: 'input.finish', submit: true });
    await waitFor(() => messagesOf(harness.socket, 'state').at(-1)?.phase === 'thinking', 'thinking state');

    // VAD during thinking must not bypass state and open STT prematurely.
    sendMic(harness.connection, true);
    await new Promise<void>(resolve => setTimeout(resolve, 15));
    expect(harness.opens.length).toBe(1);

    harness.emitTimeline({
      type: 'outline',
      generation: 'g1',
      turnCount: 1,
      turns: [{
        turn: 't1',
        turnId: 't1',
        startPos: 1,
        status: 'failed',
        at: new Date(0).toISOString(),
        rows: 0,
      }],
    });

    await waitFor(() => harness.opens.length === 2, 'STT reopen after failed turn');
    expect(messagesOf(harness.socket, 'state').at(-1)?.phase).toBe('listening');
  });
});
