import { fork } from 'node:child_process';
import { once } from 'node:events';
import { MAX_WAVE_BYTES, SYNTHESIS_TIMEOUT_MS, type Wave } from './audio.js';

// Bound the native model's working set before inference. The WAV limit only applies afterwards.
const MAX_SENTENCE_CHARS = 120;

function startWorker(modelDir: string) {
  // Native inference is synchronous and can log input text. Isolate it from the event loop and logs.
  const child = fork(new URL('./neural-worker.mjs', import.meta.url), [String(MAX_WAVE_BYTES)], {
    cwd: modelDir, execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const failed = new AbortController();
  child.on('error', error => failed.abort(error));
  const exited = new Promise<void>(resolve => {
    child.once('close', (code, signal) => {
      failed.abort(new Error(code === 2
        ? 'Cannot load sherpa-onnx-node. Check NODE_PATH and the native runtime.'
        : `Neural voice worker exited (${signal ?? code}). Check the MeloTTS model directory.`));
      resolve();
    });
  });
  return { child, failed: failed.signal, exited, busy: false };
}

/** One resident model per probe. Playback owns the queue and submits one sentence at a time. */
export function createNeuralVoice(modelDir: string) {
  let worker = startWorker(modelDir);
  let closed = false;

  async function synthesize(text: string, signal: AbortSignal): Promise<Wave> {
    signal.throwIfAborted();
    if (!text.trim() || text.length > MAX_SENTENCE_CHARS) {
      throw new Error(`Neural voice requires 1–${MAX_SENTENCE_CHARS} characters per sentence`);
    }
    // An interrupted native call cannot be reused. Reap the old process before loading another.
    if (worker.child.killed) {
      const previous = worker;
      await previous.exited;
      signal.throwIfAborted();
      if (!closed && worker === previous) worker = startWorker(modelDir);
    }
    if (closed) throw new Error('Neural voice is closed');
    const current = worker;
    current.failed.throwIfAborted();
    if (current.busy) throw new Error('Neural voice is busy');
    current.busy = true;
    const stop = AbortSignal.any([signal, current.failed, AbortSignal.timeout(SYNTHESIS_TIMEOUT_MS)]);
    const interrupt = () => current.child.kill('SIGKILL');
    stop.addEventListener('abort', interrupt, { once: true });
    try {
      const result = once(current.child, 'message', { signal: stop });
      current.child.send(text);
      const [wave] = await result;
      if (typeof wave === 'string') throw new Error(wave);
      return wave;
    } catch (error) {
      stop.throwIfAborted();
      throw error;
    } finally {
      stop.removeEventListener('abort', interrupt);
      current.busy = false;
    }
  }

  function close() {
    if (!closed) {
      closed = true;
      worker.child.kill('SIGKILL');
    }
    return worker.exited;
  }
  return { synthesize, close };
}
