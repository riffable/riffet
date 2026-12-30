import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compactWave, playLocal, synthesizeLocal, type Wave } from './audio.js';
import { plainText, replay, type Feed } from './input.js';
import { probe, summarize, type Result } from './probe.js';
import { readRecording } from './recording.js';
import { samples } from './samples.js';
import type { ProgressTiming } from './progress.js';
import type { SpeechMode } from '../../packages/voice/src/source.js';

const modes: SpeechMode[] = ['full', 'sentence', 'adaptive'];

async function main() {
  const { values } = parseArgs({ options: {
    'check-foreground': { type: 'boolean' }, selection: { type: 'string' }, dataset: { type: 'string' },
    sample: { type: 'string' }, recording: { type: 'string' }, turn: { type: 'string' },
    backend: { type: 'string' }, model: { type: 'string' },
    foreground: { type: 'string' }, 'foreground-port': { type: 'string' }, neural: { type: 'string' }, mode: { type: 'string' },
    compact: { type: 'boolean' }, stdin: { type: 'boolean' }, play: { type: 'boolean' }, render: { type: 'boolean' },
    out: { type: 'string' }, voice: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('pnpm exec tsx scripts/voice-probe/cli.ts [--sample NAME | --recording FILE --turn TURN | --stdin | --backend ID [--model ID] [--foreground MODEL [--foreground-port PORT]]] [--mode full|sentence|adaptive] [--render | --play] [--compact] [--voice cmn | --neural MODEL_DIR] [--out NEW_DIR]');
    console.log('pnpm exec tsx scripts/voice-probe/cli.ts --check-foreground --foreground MODEL --foreground-port PORT [--selection reverse|rotate|verify] [--dataset development|departures]');
    return;
  }
  const { stdin, backend, model, foreground, neural, mode: strategy, recording, turn, sample, play, render, compact, voice, out } = values;
  const port = values['foreground-port'] === undefined ? undefined : Number(values['foreground-port']);
  if (port !== undefined && (!foreground || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('Expected --foreground MODEL with a valid local port');
  }
  if (values['check-foreground']) {
    const { selection = 'verify', dataset = 'development' } = values;
    const allowed = ['check-foreground', 'foreground', 'foreground-port', 'selection', 'dataset'];
    if (!foreground || !port || Object.keys(values).some(key => !allowed.includes(key)) ||
        (selection !== 'reverse' && selection !== 'rotate' && selection !== 'verify') ||
        (dataset !== 'development' && dataset !== 'departures')) {
      throw new Error('Invalid --check-foreground options. See --help');
    }
    const { checkForeground } = await import('./dual.js');
    const result = await checkForeground(foreground, port, AbortSignal.timeout(180_000), selection, dataset);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.correct !== result.runs.length) process.exitCode = 1;
    return;
  }
  if (values.selection !== undefined || values.dataset !== undefined ||
      (foreground !== undefined && (!foreground || !model || backend !== 'codex' || strategy === 'full')) ||
      (strategy !== undefined && !modes.some(m => strategy === m)) ||
      (neural !== undefined && (!neural || voice || !(play || render))) ||
      (model && !backend) || [stdin, backend, recording, sample].filter(v => v !== undefined).length > 1 || !!recording !== !!turn ||
      (play && render) || ((out || voice || compact) && !(play || render))) throw new Error('Invalid options. See --help');
  const selected: Array<{ name: string; feed: Feed; expected?: string[]; compare: boolean }> = [];
  const progress: ProgressTiming | undefined = foreground ? {} : undefined;
  if (backend) {
    // Keep in-process server diagnostics out of the JSON written to stdout.
    console.log = console.info = console.error;
    if (progress && model && foreground) {
      const { dualModelFeed } = await import('./dual.js');
      selected.push({ name: 'dual', feed: dualModelFeed(model, foreground, progress, port), compare: false });
    } else {
      const { live } = await import('./live.js');
      selected.push({ name: 'live', feed: live(backend, model), compare: false });
    }
  } else if (stdin) {
    selected.push({ name: 'stdin', feed: plainText, compare: false });
  } else if (recording) {
    selected.push({ name: 'recording', feed: replay(readRecording(recording, turn!)), compare: true });
  } else {
    for (const item of samples) {
      if (!sample || sample === item.name) selected.push({ name: item.name, feed: replay(item), expected: item.expected, compare: true });
    }
  }
  if (!selected.length) throw new Error('Unknown sample');
  if (out) await mkdir(out, { mode: 0o700 });
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const engine = neural ? (await import('./neural.js')).createNeuralVoice(neural) : undefined;
  let warmupMs: number | undefined;
  const runs: (Result & { name: string })[] = [];
  try {
    if (engine && (progress || (selected[0]?.compare && !strategy))) {
      // Charge model loading separately so the first policy does not pay for all three.
      const begin = performance.now();
      await engine.synthesize('开始。', controller.signal);
      warmupMs = Math.round(performance.now() - begin);
    }
    for (const { name, feed, compare, expected } of selected) {
      for (const mode of modes) {
        if (strategy ? mode !== strategy : !compare && mode !== 'adaptive') continue;
        const result = await probe<Wave>(mode, feed, controller.signal, {
          durationMs: (_, wave) => wave.durationMs,
          async synthesize(part, signal) {
            if (play || render) {
              const wave = await (engine ? engine.synthesize(part.text, signal) : synthesizeLocal(part.text, signal, voice));
              return compact ? compactWave(wave) : wave;
            }
            await delay(30, undefined, { signal });
            return { bytes: new Uint8Array(), durationMs: 200 };
          },
          async play(part, wave, signal) {
            if (out) await writeFile(join(out, `${name}-${mode}-${part.index}.wav`), wave.bytes, { signal, mode: 0o600, flag: 'wx' });
            if (play) return playLocal(wave, signal, compact);
            await delay(wave.durationMs, undefined, { signal });
          },
        }, expected);
        runs.push({ name, ...result });
      }
    }
  } finally {
    await engine?.close();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  if (progress?.askedAt !== undefined && runs[0]?.textToPlayMs !== undefined) {
    const first = progress.selection === 'answered' ? progress.selectedAt : progress.resultAt;
    if (first !== undefined) progress.questionToPlayMs = first - progress.askedAt + runs[0].textToPlayMs;
  }
  const failures = runs.filter(run => run.verified === false || !run.parts.length || (run.name === 'dual' && progress?.selection === 'answered' && !progress.correct)).length;
  const summary = Object.fromEntries([...new Set(runs.map(run => run.mode))].map(mode =>
    [mode, summarize(runs.filter(run => run.mode === mode))]));
  const comparisons = selected.filter(item => item.compare && !strategy).map(({ name }) => {
    const [full, sentence, adaptive] = runs.filter(run => run.name === name);
    const earlierMs = full.textToFirstPlayedMs !== undefined && sentence.textToFirstPlayedMs !== undefined
      ? full.textToFirstPlayedMs - sentence.textToFirstPlayedMs : undefined;
    const gain = (a?: number, b?: number) => a === undefined || b === undefined ? undefined : a - b;
    return {
      name, earlierMs,
      adaptiveStartGainMs: gain(sentence.textToPlayMs, adaptive.textToPlayMs),
      adaptiveSentenceGainMs: gain(sentence.textToFirstSentenceMs, adaptive.textToFirstSentenceMs),
    };
  });
  const audio = play ? 'paplay' : render ? 'wav-clock' : 'simulated';
  process.stdout.write(JSON.stringify({ audio, compact, warmupMs, progress, synthesizer: engine ? 'neural' : play || render ? 'espeak-ng' : 'simulated', failures, summary, comparisons, runs }, null, 2) + '\n');
  if (failures) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid recording JSON' : error.message);
  process.exitCode = error.name === 'AbortError' ? 130 : 1;
});
