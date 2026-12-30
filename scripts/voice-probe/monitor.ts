/** Compare local playback of two pre-rendered WAVs. The only input is a private null sink's monitor. */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { compactWave, EDGE_THRESHOLD, MAX_WAVE_BYTES, playLocal, waveEdges, type Wave } from './audio.js';
import { answer } from './input.js';
import { probe } from './probe.js';

const run = promisify(execFile);
const monitorMs = 10;
const rounded = (n: number) => Math.round(n * 10) / 10;

async function load(path: string): Promise<Wave> {
  const file = await stat(path);
  if (!file.isFile() || file.size > MAX_WAVE_BYTES) throw new Error('Expected a short WAV file');
  const bytes = await readFile(path);
  const { pcm, rate } = waveEdges(bytes);
  return { bytes, durationMs: pcm.length * 500 / rate };
}

async function measure(waves: Wave[], rate: number, env: NodeJS.ProcessEnv) {
  const ms = (bytes: number) => rounded(bytes * 500 / rate);
  const captured = Buffer.alloc(MAX_WAVE_BYTES * 2);
  let size = 0;
  let stopAt: number | undefined;
  let interrupt: AbortController | undefined;
  const monitor = spawn('parec', ['--device=probe.monitor', '--raw', '--format=s16le',
    '--channels=1', '--rate=' + rate, '--latency-msec=' + monitorMs], { env });
  const failed = new AbortController();
  monitor.on('error', error => failed.abort(error));
  monitor.on('close', () => failed.abort(new Error('Monitor exited early')));
  monitor.stdout.on('data', (chunk: Buffer) => {
    if (size + chunk.length > captured.length) return failed.abort(new Error('Monitor capacity exceeded'));
    chunk.copy(captured, size);
    size += chunk.length;
    // Interrupt on a voiced sample, not during initial silence or an internal pause.
    if (interrupt && size >= rate * 0.4 && Math.abs(captured.readInt16LE(size - 2)) > EDGE_THRESHOLD) {
      stopAt = size;
      interrupt.abort();
      interrupt = undefined;
    }
  });

  async function compare(compact: boolean, late: boolean) {
    const pair = compact ? waves.map(compactWave) : waves;
    const [a, b] = pair.map(w => waveEdges(w.bytes));
    const text = ['甲。', '乙。'];
    size = 0;
    const result = await probe<Wave>('sentence', async push => push([answer(text.join(''), 1, 'final_answer')]),
      failed.signal, {
        durationMs: (_, audio) => audio.durationMs,
        async synthesize(part, signal) {
          // Separately demonstrate what an actual late second result looks like.
          if (late && part.index === 1) await delay(pair[0].durationMs + 200, undefined, { signal });
          return pair[part.index];
        },
        play: (_, wave, signal) => playLocal(wave, signal, compact, env),
      }, text);
    await delay(100, undefined, { signal: failed.signal });
    // Match the actual PCM at each voiced edge; never interpret a process exit as a sample.
    const recording = captured.subarray(0, size);
    let cursor = 0;
    const edges = [a, b].map(({ pcm, start, end }) => {
      const width = Math.min(Math.round(rate * 0.008) * 2, end - start);
      const first = recording.indexOf(pcm.subarray(start, start + width), cursor);
      const last = recording.indexOf(pcm.subarray(end - width, end), first);
      if (first < 0 || last < 0 || first % 2 || last % 2) throw new Error('Voiced edge missing from monitor');
      cursor = last + width;
      return { first, end: cursor };
    });
    const gap = edges[1].first - edges[0].end;
    const padding = a.pcm.length - a.end + b.start;
    const [first, next] = result.parts;
    const wait = Math.max(0, next.ready! - first.played!);
    return { compact, late, starved: result.starved, verified: result.verified,
      waves: [a, b].map(w => ({ leadingMs: ms(w.start), trailingMs: ms(w.pcm.length - w.end) })),
      monitorFirstMs: ms(edges[0].first), monitorGapMs: ms(gap), paddingMs: ms(padding),
      waitForAudioMs: wait, playerGapMs: rounded(ms(gap - padding) - wait) };
  }

  async function stop(compact: boolean) {
    size = 0;
    stopAt = undefined;
    const controller = new AbortController();
    interrupt = controller;
    const audio = compact ? compactWave(waves[0]) : waves[0];
    try {
      await playLocal(audio, AbortSignal.any([failed.signal, controller.signal]), compact, env);
      throw new Error('First recording too short for interruption');
    } catch (error) {
      if (error !== controller.signal.reason) throw error;
    }
    await delay(400, undefined, { signal: failed.signal });
    const { pcm, start, end } = waveEdges(audio.bytes);
    const onset = captured.subarray(0, size).indexOf(pcm.subarray(start, start + Math.round(rate * 0.008) * 2));
    const remainingMs = ms(onset + end - start - stopAt!);
    if (onset < 0 || remainingMs < 400) throw new Error('Cannot verify an interrupt during ongoing speech');
    let last = size;
    while (last > stopAt! && Math.abs(captured.readInt16LE(last - 2)) <= EDGE_THRESHOLD) last -= 2;
    if (last === size) throw new Error('Stop observation window too short');
    return { compact, requestAtMs: ms(stopAt!), remainingMs, postStopSignalMs: ms(last - stopAt!) };
  }

  try {
    await once(monitor.stdout, 'data', { signal: AbortSignal.any([failed.signal, AbortSignal.timeout(5000)]) });
    const runs = [await compare(false, false), await compare(true, false), await compare(true, true)];
    const interruptions = [await stop(false), await stop(true)];
    return { rate, threshold: EDGE_THRESHOLD, monitorMs, runs, interruptions };
  } finally {
    monitor.kill();
  }
}

async function main() {
  const paths = process.argv.slice(2);
  if (paths.length !== 2) throw new Error('Usage: pnpm exec tsx scripts/voice-probe/monitor.ts FIRST.wav SECOND.wav');
  const waves = await Promise.all(paths.map(load));
  const [a, b] = waves.map(w => waveEdges(w.bytes));
  if (a.rate !== b.rate || a.pcm.length + b.pcm.length > MAX_WAVE_BYTES) throw new Error('Expected two short WAVs of the same rate');
  const dir = await mkdtemp('/tmp/riffet-monitor-');
  const env = { ...process.env, PULSE_RUNTIME_PATH: dir, PULSE_STATE_PATH: dir,
    PULSE_SERVER: 'unix:' + dir + '/native', PULSE_SINK: 'probe', DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + dir + '/unused' };
  try {
    // -n omits the system startup script. The private daemon exits even if the probe is killed.
    await run('pulseaudio', ['-n', '--daemonize=yes', '--exit-idle-time=5',
      '-L', 'module-native-protocol-unix socket=' + dir + '/native auth-anonymous=true',
      '-L', 'module-null-sink sink_name=probe format=s16le rate=' + a.rate + ' channels=1 channel_map=mono'],
    { env, timeout: 5000 });
    const report = await measure(waves, a.rate, env);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await run('pactl', ['exit'], { env, timeout: 2000 }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
