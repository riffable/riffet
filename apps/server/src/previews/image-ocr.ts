import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import sharp from 'sharp';
import { IMAGE_OCR_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { isOcrRasterMime, type ImageOcrCapabilities, type ImageOcrResult } from '../../../../packages/contracts/src/index.js';
import { runProcess } from '../../../../packages/plugin-api/src/kit/exec.js';
import { AppError } from '../errors.js';
import type { RegisteredServerCache } from '../memory/cache-registry.js';
import { parseTesseractTsv, visionOcrLines } from './image-ocr-format.js';
import { visionJxa, visionSwift } from './image-ocr-vision.js';

export { isOcrRasterMime };
export type { ImageOcrBox, ImageOcrCapabilities, ImageOcrLine, ImageOcrResult, ImageOcrWord } from '../../../../packages/contracts/src/index.js';

const budget = IMAGE_OCR_BUDGET;
const formats: Record<string, { apple: string[]; sharp: string }> = {
  'image/png': { apple: ['public.png'], sharp: 'png' },
  'image/jpeg': { apple: ['public.jpeg'], sharp: 'jpeg' },
  'image/gif': { apple: ['com.compuserve.gif'], sharp: 'gif' },
  'image/webp': { apple: ['org.webmproject.webp'], sharp: 'webp' },
  'image/avif': { apple: ['public.avif'], sharp: 'heif' },
  'image/bmp': { apple: ['com.microsoft.bmp'], sharp: 'bmp' },
  'image/tiff': { apple: ['public.tiff'], sharp: 'tiff' },
  'image/heic': { apple: ['public.heic', 'public.heics', 'public.heif'], sharp: 'heif' },
  'image/heif': { apple: ['public.heic', 'public.heics', 'public.heif'], sharp: 'heif' },
};

// The capture marks unspaced Han for NLTokenizer. Keep Latin words, paths and code together.
const visionFragments = String.raw`(\p{Han}+)|[^\s\p{Han}]+`;

const unsupported = () => new AppError('OCR_UNSUPPORTED_IMAGE', 'Image format cannot be recognized', 415);
const oversized = () => new AppError('OCR_IMAGE_TOO_LARGE', 'Image exceeds the text recognition limit', 413);
const unavailable = () => new AppError('OCR_UNAVAILABLE', 'Text recognition is unavailable on this server', 503);
const timedOut = () => new AppError('OCR_TIMEOUT', 'Text recognition timed out', 504);
const failed = () => new AppError('OCR_FAILED', 'Could not recognize text in the image', 502);

function executable(...names: (string | undefined)[]): string | undefined {
  const path = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const name of names) {
    if (!name) continue;
    const candidates = name.includes(sep) || name.includes('/') ? [resolve(name)] : path.map(dir => resolve(dir, name));
    for (const candidate of candidates) {
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* check the next candidate */ }
    }
  }
  return undefined;
}

function tesseractExecutable(): string | undefined {
  const command = executable(process.env.RIFFET_TESSERACT, 'tesseract');
  return command ?? (platform() === 'win32' ? executable('tesseract.exe') : undefined);
}

export function imageOcrCapabilities(): ImageOcrCapabilities {
  if (platform() === 'darwin') return { available: true, engine: 'vision' };
  return tesseractExecutable() ? { available: true, engine: 'tesseract' } : { available: false };
}

async function command(file: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number | null = null) {
  signal.throwIfAborted();
  const result = await runProcess(file, args, { cwd, signal, timeoutMs, maxOutputBytes: budget.outputBytes });
  signal.throwIfAborted();
  return result;
}

let visionBinary: string | null | undefined;

async function compiledVision(signal: AbortSignal): Promise<string | null> {
  if (visionBinary !== undefined) return visionBinary;
  // /usr/bin/swiftc may just be a stub if the command line tools are absent.
  const swift = executable('swiftc');
  if (!swift) return visionBinary = null;
  try {
    const directory = join(homedir(), 'Library', 'Caches', 'riffet-image-ocr');
    await mkdir(directory, { mode: 0o700, recursive: true });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return visionBinary = null;
    const hash = createHash('sha256').update(visionSwift).update(process.arch).digest('hex');
    const binary = join(directory, hash);
    const existing = await lstat(binary).catch(() => undefined);
    if (existing?.isFile() && existing.uid === info.uid && (existing.mode & 0o022) === 0 && (existing.mode & 0o100) !== 0) return visionBinary = binary;
    const build = await mkdtemp(join(directory, 'build-'));
    try {
      const source = join(build, 'vision.swift');
      const output = join(build, 'vision');
      await writeFile(source, visionSwift);
      const result = await command(swift, [source, '-o', output], build, signal, budget.compileMs);
      if (!result.truncated && result.code === 0) {
        await rename(output, binary);
        return visionBinary = binary;
      }
    } finally {
      await rm(build, { recursive: true, force: true });
    }
  } catch {
    signal.throwIfAborted();
  }
  return visionBinary = null;
}

// Single persistent Vision worker owned by this module; lazily started on OCR, reaped after
// IMAGE_OCR_BUDGET.workerIdleMs idle, on abort/timeout, on cache trim when idle, and on process exit.
interface VisionWorker {
  binary: string;
  child: ChildProcess;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

let visionWorker: VisionWorker | undefined;
let exitHookRegistered = false;

const WORKER_KILL_GRACE_MS = 2_000;

function stopVisionWorker(killSignal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  const current = visionWorker;
  if (!current) return Promise.resolve();
  visionWorker = undefined;
  if (current.idleTimer) clearTimeout(current.idleTimer);
  const { child } = current;
  const closed = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>(resolve => {
        const done = () => { clearTimeout(escalate); resolve(); };
        const escalate = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }, WORKER_KILL_GRACE_MS);
        escalate.unref();
        child.once('close', done);
      });
  try { child.stdin?.end(); } catch { /* already closed */ }
  try { child.kill(killSignal); } catch { /* already exited */ }
  return closed;
}

function scheduleWorkerIdle(worker: VisionWorker): void {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    if (visionWorker === worker) void stopVisionWorker('SIGTERM');
  }, budget.workerIdleMs);
  worker.idleTimer.unref();
}

type VisionPayload = { error: 'unsupported' | 'pixels' | 'failed' } | Omit<ImageOcrResult, 'engine'>;

function parseVisionPayload(stdout: string): VisionPayload | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.error === 'unsupported' || record.error === 'pixels' || record.error === 'failed') {
    return { error: record.error };
  }
  if (typeof record.width === 'number' && typeof record.height === 'number' && Array.isArray(record.lines)) {
    return parsed as Omit<ImageOcrResult, 'engine'>;
  }
  return undefined;
}

function runOnVisionWorker(binary: string, payload: string, signal: AbortSignal): Promise<{ stdout: string; truncated: boolean; worker: VisionWorker } | undefined> {
  signal.throwIfAborted();
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => { void stopVisionWorker('SIGKILL'); });
  }
  if (visionWorker && (visionWorker.binary !== binary || visionWorker.child.exitCode !== null || visionWorker.child.killed)) {
    void stopVisionWorker('SIGKILL');
  }
  if (!visionWorker) {
    const child = spawn(binary, ['--worker'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.unref();
    // Prevent unhandled EPIPE if the worker exits before or during a write.
    child.stdin?.on('error', () => { /* handled via exit/error listeners */ });
    visionWorker = { binary, child, idleTimer: undefined };
    child.once('exit', () => {
      if (visionWorker?.child === child) {
        if (visionWorker.idleTimer) clearTimeout(visionWorker.idleTimer);
        visionWorker = undefined;
      }
    });
  }
  const worker = visionWorker;
  if (worker.idleTimer) { clearTimeout(worker.idleTimer); worker.idleTimer = undefined; }

  return new Promise((resolve, reject) => {
    const { child } = worker;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.stdout?.off('end', onExit);
      child.stdin?.off('error', onError);
      child.off('error', onError);
      child.off('exit', onExit);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (value: { stdout: string; truncated: boolean; worker: VisionWorker } | undefined) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      const nl = chunk.indexOf(0x0a);
      const piece = nl >= 0 ? chunk.subarray(0, nl) : chunk;
      totalBytes += piece.byteLength;
      if (totalBytes > budget.outputBytes) {
        void stopVisionWorker('SIGKILL');
        finish({ stdout: '', truncated: true, worker });
        return;
      }
      chunks.push(piece);
      if (nl >= 0) finish({ stdout: Buffer.concat(chunks).toString('utf8'), truncated: false, worker });
    };
    const onError = () => {
      if (visionWorker === worker) void stopVisionWorker('SIGKILL');
      finish(undefined);
    };
    const onExit = () => {
      if (visionWorker === worker) void stopVisionWorker('SIGKILL');
      finish(undefined);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (visionWorker === worker) void stopVisionWorker('SIGKILL');
      reject(signal.reason);
    };

    child.stdout?.on('data', onData);
    child.stdout?.once('end', onExit);
    child.stdin?.once('error', onError);
    child.once('error', onError);
    child.once('exit', onExit);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      child.stdin?.write(`${payload}\n`);
    } catch {
      onError();
    }
  });
}

async function recognizeWithVision(binary: string | null, data: Buffer, mimeType: string, work: string, signal: AbortSignal): Promise<ImageOcrResult> {
  const input = join(work, 'image');
  await writeFile(input, data, { signal });
  const types = formats[mimeType].apple;
  let output: VisionPayload | undefined;
  if (binary) {
    const request = JSON.stringify({ path: input, maxPixels: budget.maxPixels, fragments: visionFragments, types });
    const workerResult = await runOnVisionWorker(binary, request, signal);
    if (workerResult?.truncated) throw oversized();
    const parsed = workerResult ? parseVisionPayload(workerResult.stdout) : undefined;
    if (parsed) {
      if (visionWorker === workerResult!.worker) scheduleWorkerIdle(workerResult!.worker);
      output = parsed;
    } else {
      if (workerResult && visionWorker === workerResult.worker) void stopVisionWorker('SIGKILL');
      visionBinary = undefined;
    }
  }
  if (!output) {
    const args = [input, String(budget.maxPixels), visionFragments, ...types];
    const script = join(work, 'vision.js');
    await writeFile(script, visionJxa, { signal });
    const result = await command('/usr/bin/osascript', ['-l', 'JavaScript', script, ...args], work, signal);
    if (result.truncated) throw oversized();
    if (result.code !== 0) throw failed();
    output = parseVisionPayload(result.stdout);
    if (!output) throw failed();
  }
  if ('error' in output) throw output.error === 'pixels' ? oversized() : output.error === 'unsupported' ? unsupported() : failed();
  return { width: output.width, height: output.height, engine: 'vision', lines: visionOcrLines(output.lines) };
}

let preferredLanguages: { executable: string; languages: string } | undefined;

async function tesseractLanguages(tool: string, work: string, signal: AbortSignal): Promise<string> {
  if (preferredLanguages?.executable === tool) return preferredLanguages.languages;
  const result = await command(tool, ['--list-langs'], work, signal);
  const languages = result.stdout.split(/\r?\n/).map(line => line.trim());
  const selected = languages.includes('chi_sim') && languages.includes('eng') ? 'chi_sim+eng' : 'eng';
  if (result.code === 0 && !result.truncated) preferredLanguages = { executable: tool, languages: selected };
  return selected;
}

/** Sharp doesn't decode BMP. Read its bounded DIB header and pass the raster to Leptonica. */
function bmpDimensions(data: Buffer): { width: number; height: number } {
  if (data.length < 26 || data.toString('ascii', 0, 2) !== 'BM') throw unsupported();
  const size = data.readUInt32LE(2);
  const dib = data.readUInt32LE(14);
  if (size > data.length || size < dib + 14 || (dib !== 12 && dib < 40)) throw unsupported();
  const width = dib === 12 ? data.readUInt16LE(18) : data.readInt32LE(18);
  const height = dib === 12 ? data.readUInt16LE(20) : Math.abs(data.readInt32LE(22));
  return { width, height };
}

async function prepareTesseract(data: Buffer, mimeType: string, work: string, signal: AbortSignal, deadline: number) {
  if (mimeType === 'image/bmp') {
    const { width, height } = bmpDimensions(data);
    if (width <= 0 || height <= 0) throw unsupported();
    if (width * height > budget.maxPixels) throw oversized();
    const input = join(work, 'image.bmp');
    await writeFile(input, data, { signal });
    return { input, width, height };
  }
  const image = sharp(data, { limitInputPixels: budget.maxPixels });
  const info = await image.metadata().catch((error: Error) => {
    if (error.message.includes('pixel limit')) throw oversized();
    throw unsupported();
  });
  const isAvif = info.compression === 'av1';
  if (info.format !== formats[mimeType].sharp || (info.format === 'heif' && (mimeType === 'image/avif') !== isAvif)) throw unsupported();
  if ((info.pages ?? 1) > 1) throw unsupported();
  const { width, height } = info.autoOrient;
  if (!width || !height) throw unsupported();
  if (width * height > budget.maxPixels) throw oversized();
  signal.throwIfAborted();
  const input = join(work, 'image.png');
  // Limit decode time in libvips and apply EXIF rotation before calculating the first frame's boxes.
  const seconds = Math.max(1, Math.ceil((deadline - performance.now()) / 1_000));
  await image.autoOrient().timeout({ seconds }).png().toFile(input).catch((error: Error) => {
    if (error.message.includes('timeout')) throw timedOut();
    throw unsupported();
  });
  return { input, width, height };
}

async function recognizeWithTesseract(tool: string, data: Buffer, mimeType: string, work: string, signal: AbortSignal, deadline: number): Promise<ImageOcrResult> {
  const { input, width, height } = await prepareTesseract(data, mimeType, work, signal, deadline);
  const languages = await tesseractLanguages(tool, work, signal);
  const result = await command(tool, [input, 'stdout', '-l', languages, 'tsv'], work, signal);
  if (result.truncated) throw oversized();
  if (result.code !== 0) throw mimeType === 'image/bmp' ? unsupported() : failed();
  return { width, height, engine: 'tesseract', lines: parseTesseractTsv(result.stdout, width, height) };
}

// perf-rules: allow LRU bounded by IMAGE_OCR_BUDGET and cleared by imageOcrCache.trim
const cache = new Map<string, { result: ImageOcrResult; bytes: number }>();
let cacheBytes = 0;

export const imageOcrCache: RegisteredServerCache = {
  name: 'image-ocr',
  stats: () => ({ count: cache.size, bytes: cacheBytes, limitBytes: budget.cacheBytes }),
  trim: () => {
    cache.clear();
    cacheBytes = 0;
    if (active === 0) stopVisionWorker('SIGTERM');
  },
};

function remember(key: string, result: ImageOcrResult, bytes: number): void {
  if (bytes > budget.cacheBytes) return;
  cache.set(key, { result, bytes });
  cacheBytes += bytes;
  for (const [oldest, entry] of cache) {
    if (cache.size <= budget.cacheEntries && cacheBytes <= budget.cacheBytes) break;
    cache.delete(oldest);
    cacheBytes -= entry.bytes;
  }
}

interface Subscriber {
  resolve(result: ImageOcrResult): void;
  reject(error: unknown): void;
  cleanup(): void;
}

interface Job {
  key: string;
  controller: AbortController;
  subscribers: Set<Subscriber>;
  run(signal: AbortSignal): Promise<ImageOcrResult>;
}

// perf-rules: allow active and queued jobs bounded by IMAGE_OCR_BUDGET; removed after completion or abort
const jobs = new Map<string, Job>();
const waiting: Job[] = [];
// perf-rules: allow bounded by IMAGE_OCR_BUDGET.concurrent; removed when settled
const running = new Set<Promise<void>>();
let active = 0;

export async function closeImageOcr(): Promise<void> {
  const queued = waiting.splice(0, waiting.length);
  const error = unavailable();
  for (const job of queued) {
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    for (const subscriber of job.subscribers) {
      subscriber.cleanup();
      subscriber.reject(error);
    }
    job.subscribers.clear();
  }
  for (const job of [...jobs.values()]) job.controller.abort(error);
  await Promise.allSettled([...running]);
  await stopVisionWorker('SIGTERM');
}

async function execute(tool: string | undefined, data: Buffer, mimeType: string, aborted: AbortSignal): Promise<ImageOcrResult> {
  const binary = tool ? null : await compiledVision(aborted);
  aborted.throwIfAborted();
  const endTime = performance.now() + budget.timeoutMs;
  const deadline = AbortSignal.timeout(budget.timeoutMs);
  const signal = AbortSignal.any([aborted, deadline]);
  const work = await mkdtemp(join(tmpdir(), 'riffet-image-ocr-'));
  try {
    const result = tool
      ? await recognizeWithTesseract(tool, data, mimeType, work, signal, endTime)
      : await recognizeWithVision(binary, data, mimeType, work, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    aborted.throwIfAborted();
    if (deadline.aborted) throw timedOut();
    if (error instanceof AppError) throw error;
    throw failed();
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runJob(job: Job): Promise<void> {
  try {
    const result = await job.run(job.controller.signal);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > budget.outputBytes) throw oversized();
    if (!job.controller.signal.aborted) remember(job.key, result, bytes);
    for (const subscriber of job.subscribers) subscriber.resolve(result);
  } catch (error) {
    for (const subscriber of job.subscribers) subscriber.reject(error);
  } finally {
    for (const subscriber of job.subscribers) subscriber.cleanup();
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    active -= 1;
    pump();
  }
}

function pump(): void {
  while (active < budget.concurrent && waiting.length) {
    const job = waiting.shift()!;
    active += 1;
    const task = runJob(job).finally(() => running.delete(task));
    running.add(task);
  }
}

function subscribe(job: Job, signal: AbortSignal): Promise<ImageOcrResult> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const subscriber = { resolve, reject, cleanup };
    const onAbort = () => {
      cleanup();
      job.subscribers.delete(subscriber);
      if (!job.subscribers.size) {
        if (jobs.get(job.key) === job) jobs.delete(job.key);
        const queued = waiting.indexOf(job);
        if (queued !== -1) waiting.splice(queued, 1);
        job.controller.abort(signal.reason);
      }
      reject(signal.reason);
    };
    job.subscribers.add(subscriber);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function recognizeImage(data: Buffer, mimeType: string, signal: AbortSignal): Promise<ImageOcrResult> {
  signal.throwIfAborted();
  mimeType = mimeType.toLowerCase();
  if (!isOcrRasterMime(mimeType) || !Object.hasOwn(formats, mimeType)) throw unsupported();
  if (data.byteLength > budget.inputBytes) throw oversized();
  const mac = platform() === 'darwin';
  const tool = mac ? undefined : tesseractExecutable();
  if (!mac && !tool) throw unavailable();
  const key = createHash('sha256').update(data).update(mimeType).digest('hex');
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.result;
  }
  const shared = jobs.get(key);
  if (shared) return subscribe(shared, signal);
  if (active >= budget.concurrent && waiting.length >= budget.waiting) {
    throw new AppError('OCR_BUSY', 'Text recognition is busy', 503);
  }
  const job: Job = {
    key,
    controller: new AbortController(),
    subscribers: new Set(),
    run: signal => execute(tool, data, mimeType, signal),
  };
  jobs.set(key, job);
  waiting.push(job);
  const result = subscribe(job, signal);
  pump();
  return result;
}
