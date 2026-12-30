import { createRequire } from 'node:module';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DICTATION_BUDGET } from '../../packages/contracts/src/budgets.js';
import { DICTATION_SAMPLE_RATE } from '../../packages/contracts/src/dictation.js';
import type { InterruptionDecision } from '../../packages/voice/src/interruption.js';
import { readContent } from '../../packages/voice/src/content.js';
import { SpeechSource } from '../../packages/voice/src/source.js';
import { MAX_WAVE_BYTES, waveEdges } from './audio.js';
import { answer, type Feed } from './input.js';
import { createNeuralVoice } from './neural.js';

const previous = '为什么会这样？';
const current = '我想问一个问题。';
const response = previous + current + '请看这里。';
const cases: [string, string, InterruptionDecision][] = [
  ['noise', '', 'quiet'],
  ['ack', '嗯嗯。', 'backchannel'],
  ['agree', '好的。', 'backchannel'],
  ['understood', '我明白了。', 'backchannel'],
  ['current-echo', current, 'echo'],
  ['previous-echo', previous, 'echo'],
  ['negative', '不要停。', 'unknown'],
  ['pause', '等一下。', 'interrupt'],
  ['change', '先说最近一次。', 'interrupt'],
  ['ack-then-pause', '嗯，等一下。', 'interrupt'],
];

interface Capture { levels: number[]; text: string; decodeMs: number }

// Only fixed case names and prompts. Never send the recording or print a transcript.
function capture(model: string, language: 'auto' | 'zh', voice?: ReturnType<typeof createNeuralVoice>, wavDir?: string) {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
  const sampleRate = DICTATION_SAMPLE_RATE;
  const frame = DICTATION_BUDGET.frameBytes / Int16Array.BYTES_PER_ELEMENT;
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(model, 'model.int8.onnx'), language, useInverseTextNormalization: 1 },
      tokens: join(model, 'tokens.txt'), provider: 'cpu', numThreads: 2,
    },
  });
  return async (name: string, text: string): Promise<Capture> => {
    let bytes: Uint8Array;
    if (wavDir) {
      const path = join(wavDir, name + '.wav');
      const file = await lstat(path);
      if (!file.isFile() || file.size > MAX_WAVE_BYTES) throw new Error(`Invalid WAV for ${name}`);
      bytes = await readFile(path);
    } else {
      bytes = (await voice!.synthesize(text, new AbortController().signal)).bytes;
    }
    const { pcm: source, rate } = waveEdges(bytes);
    if (source.length * 500 / rate > DICTATION_BUDGET.maxDurationMs) throw new Error(`Oversized audio for ${name}`);
    const samples = new Float32Array(source.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = source.readInt16LE(i * 2) / 32768;
    const pcm: Float32Array = rate === sampleRate ? samples : new sherpa.LinearResampler(rate, sampleRate).flush(samples);
    if (name.endsWith('-echo')) for (let i = 0; i < pcm.length; i++) pcm[i] *= 0.5;
    const levels: number[] = [];
    for (let i = 0; i < pcm.length; i += frame) {
      const squares = pcm.subarray(i, i + frame).reduce((sum, v) => sum + v * v, 0);
      levels.push(Math.sqrt(squares / frame));
    }
    const start = performance.now();
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: pcm, sampleRate });
    recognizer.decode(stream);
    return { levels, text: recognizer.getResult(stream).text, decodeMs: Math.round(performance.now() - start) };
  };
}

// Hold the second playback and third synthesis until input arrives. Both can report late.
async function replay({ levels, text, decodeMs }: Capture) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let overlap!: () => void;
  const inFlight = new Promise<void>(resolve => { overlap = resolve; });
  const aborted: string[] = [];
  let lastPlayed = -1;
  // The producer continues independently even after its speech subscription ends.
  const producer = held.then(() => answer(response + '后台任务完成。', 3, 'final_answer'));
  const feed: Feed = async push => {
    push([answer(previous + '我想', 1, 'final_answer')]);
    await Promise.resolve();
    push([answer(response, 2, 'final_answer')]);
    push([await producer]);
  };
  const run = readContent(feed, new SpeechSource('sentence'), {
    observe(event) {
      if (event.type === 'played') lastPlayed = event.part.index;
    },
    async synthesize(part, signal) {
      if (part.index !== 2) return;
      signal.addEventListener('abort', () => aborted.push('synthesis'), { once: true });
      overlap();
      await held;
    },
    async play(part, _, signal) {
      if (part.index !== 1) return;
      signal.addEventListener('abort', () => aborted.push('playback'), { once: true });
      await held;
    },
  });
  await inFlight;
  const input = run.listen();
  let onsetFrameMs: number | undefined;
  for (const [index, level] of levels.entries()) {
    if (input.frame(level)) onsetFrameMs = (index + 1) * 100;
  }
  const decision = input.receive({ type: 'final', text });
  release();
  const [outcome, final] = await Promise.all([run.done, producer]);
  return {
    decision, onsetFrameMs, captureMs: levels.length * 100, decodeMs,
    outcome, aborted, lastPlayed, finalRevision: final.rev,
  };
}

async function main() {
  const { values: { neural, sensevoice, 'wav-dir': wavDir, language = 'auto' } } = parseArgs({
    options: { neural: { type: 'string' }, sensevoice: { type: 'string' }, 'wav-dir': { type: 'string' }, language: { type: 'string' } },
  });
  if (language !== 'auto' && (language !== 'zh' || !sensevoice)) throw new Error('Use --language auto|zh with --sensevoice');
  if ((neural && wavDir) || !!(neural || wavDir) !== !!sensevoice) {
    throw new Error('Supply --sensevoice MODEL_DIR with either --neural MODEL_DIR or --wav-dir DIRECTORY');
  }
  const voice = neural ? createNeuralVoice(neural) : undefined;
  try {
    const record = sensevoice ? capture(sensevoice, language, voice, wavDir) : undefined;
    const runs = [];
    for (const [name, text, expected] of cases) {
      const recorded = record && text ? await record(name, text)
        : { levels: text ? [0, 0.05, 0.03, 0] : [0, 0.15, 0], text, decodeMs: 0 };
      const result = await replay(recorded);
      const stop = expected === 'interrupt';
      const ok = expected === result.decision && result.finalRevision === 3 && (stop
        ? result.outcome === 'stopped' && result.lastPlayed === 0 && result.aborted.join() === 'playback,synthesis'
        : result.outcome === 'completed' && result.lastPlayed === 3 && !result.aborted.length);
      const exactTranscript = record && text ? recorded.text === text : undefined;
      runs.push({ name, expected, exactTranscript, ...result, ok });
    }
    const falseStops = runs.filter(r => r.expected !== 'interrupt' && r.outcome === 'stopped').length;
    const missed = runs.filter(r => r.expected === 'interrupt' && r.outcome !== 'stopped').length;
    const input = wavDir ? 'WAV + SenseVoice' : voice ? 'MeloTTS + SenseVoice' : 'scripted';
    console.log(JSON.stringify({ input, language: record ? language : undefined, falseStops, missed, runs }, null, 2));
    if (runs.some(r => !r.ok)) process.exitCode = 1;
  } finally {
    await voice?.close();
  }
}
await main();
