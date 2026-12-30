import { spawn } from 'node:child_process';

export type Wave = { bytes: Uint8Array; durationMs: number };

const MAX_TEXT_BYTES = 64 * 1024;
export const MAX_WAVE_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
export const SYNTHESIS_TIMEOUT_MS = 15_000;
const MAX_PLAYBACK_MS = 300_000;
const PLAYBACK_GRACE_MS = 10_000;
const WAVE_HEADER_BYTES = 44;

function runAudioCommand(
  command: string,
  args: string[],
  input: string | Uint8Array,
  timeoutMs: number,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<Buffer> {
  signal.throwIfAborted();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { signal: stop, killSignal: 'SIGKILL', env });
    const output: Buffer[] = [];
    let outputBytes = 0;
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    let processError: Error | undefined;
    let inputError: Error | undefined;

    child.on('error', (error) => { processError ??= error; });
    child.stdin.on('error', (error) => { inputError ??= error; });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes <= MAX_WAVE_BYTES) {
        output.push(chunk);
        return;
      }
      processError ??= new Error(`${command} exceeded the ${MAX_WAVE_BYTES}-byte output limit`);
      child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      if (remaining <= 0) return;
      const captured = chunk.subarray(0, remaining);
      stderr.push(captured);
      stderrBytes += captured.length;
    });
    child.once('close', (code, exitSignal) => {
      if (stop.aborted) {
        reject(stop.reason);
      } else if (processError) {
        reject(processError);
      } else if (code !== 0) {
        const detail = Buffer.concat(stderr, stderrBytes).toString().trim();
        reject(new Error(`${command} exited with ${exitSignal ?? code}${detail ? ` (${detail})` : ''}`));
      } else if (inputError) {
        reject(inputError);
      } else {
        resolve(Buffer.concat(output, outputBytes));
      }
    });
    child.stdin.end(input);
  });
}

export async function synthesizeLocal(text: string, signal: AbortSignal, voice = 'cmn'): Promise<Wave> {
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new Error('Text exceeds the synthesis input limit');
  const bytes = await runAudioCommand('espeak-ng', ['--stdout', '--stdin', '-b', '1', '-v', voice], text, SYNTHESIS_TIMEOUT_MS, signal);
  const pcmBytes = bytes.length - WAVE_HEADER_BYTES;
  if (
    pcmBytes <= 0 || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 16) !== 'WAVEfmt ' || bytes.readUInt32LE(16) !== 16
    || bytes.readUInt16LE(20) !== 1 || bytes.toString('ascii', 36, 40) !== 'data'
  ) {
    throw new Error('espeak-ng returned an invalid PCM WAV');
  }
  const byteRate = bytes.readUInt32LE(28);
  const blockAlign = bytes.readUInt16LE(32);
  if (byteRate === 0 || blockAlign === 0 || pcmBytes % blockAlign !== 0) {
    throw new Error('espeak-ng returned an invalid PCM WAV');
  }

  // eSpeak writes placeholder sizes to stdout because it cannot seek back to update them.
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.writeUInt32LE(pcmBytes, 40);
  return { bytes, durationMs: (pcmBytes / byteRate) * 1_000 };
}

/** The two local synthesizers both produce canonical mono PCM16 WAVs. */
export const EDGE_THRESHOLD = 128;
export function waveEdges(bytes: Uint8Array) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pcm = data.subarray(WAVE_HEADER_BYTES);
  if (data.length > MAX_WAVE_BYTES || !pcm.length || pcm.length % 2 ||
      data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 || data.readUInt16LE(22) !== 1 ||
      data.readUInt16LE(34) !== 16 || data.toString('ascii', 36, 40) !== 'data' ||
      data.readUInt32LE(40) !== pcm.length) throw new Error('Expected a mono PCM16 WAV with a 44-byte header');
  const rate = data.readUInt32LE(24);
  if (rate < 8000 || rate > 192000 || data.readUInt32LE(28) !== rate * 2 || data.readUInt16LE(32) !== 2) {
    throw new Error('Invalid WAV sample rate or alignment');
  }
  let start = 0;
  let end = pcm.length;
  while (start < end && Math.abs(pcm.readInt16LE(start)) <= EDGE_THRESHOLD) start += 2;
  if (start === end) throw new Error('No speech above the measurement threshold');
  while (Math.abs(pcm.readInt16LE(end - 2)) <= EDGE_THRESHOLD) end -= 2;
  return { pcm, rate, start, end };
}

/** Shorten only the quiet edges. Keep an attack and release margin for soft consonants. */
export function compactWave(wave: Wave): Wave {
  const { pcm, rate, start, end } = waveEdges(wave.bytes);
  // Leave short lead-ins intact, even when the first few milliseconds are below threshold.
  const attack = 2 * Math.ceil(rate * 0.030);
  const first = start > attack * 2 ? start - attack : 0;
  const last = Math.min(pcm.length, end + 2 * Math.ceil(rate * 0.060));
  if (!first && last === pcm.length) return wave;
  const bytes = Buffer.concat([wave.bytes.subarray(0, WAVE_HEADER_BYTES), pcm.subarray(first, last)]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.writeUInt32LE(last - first, 40);
  return { bytes, durationMs: (last - first) * 500 / rate };
}

export async function playLocal(wave: Wave, signal: AbortSignal, compact = false, env?: NodeJS.ProcessEnv): Promise<void> {
  const { bytes, durationMs } = wave;
  if (bytes.byteLength > MAX_WAVE_BYTES || !(durationMs > 0 && durationMs <= MAX_PLAYBACK_MS)) {
    throw new Error('Audio exceeds the playback limits or has an invalid duration');
  }
  await runAudioCommand('paplay', compact ? ['--latency-msec=20'] : [], bytes, Math.ceil(durationMs) + PLAYBACK_GRACE_MS, signal, env);
}
