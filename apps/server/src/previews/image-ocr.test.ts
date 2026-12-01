import { platform } from 'node:os';
import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';
import { runProcess, type ProcessResult } from '../../../../packages/plugin-api/src/kit/exec.js';
import { normalizeOcrBox, parseTesseractTsv, visionOcrLines } from './image-ocr-format.js';
import { imageOcrCache, recognizeImage } from './image-ocr.js';

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  platform: vi.fn(),
}));
vi.mock('../../../../packages/plugin-api/src/kit/exec.js', () => ({ runProcess: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  imageOcrCache.trim('idle');
});

it('flips and clamps Vision coordinates and puts nearby lines in reading order', () => {
  expect(normalizeOcrBox({ x: -0.25, y: 0.875, w: 0.5, h: 0.25 }, true)).toEqual({
    x: 0, y: 0, w: 0.25, h: 0.125,
  });
  const box = { x: 0.2, y: 0.8, w: 0.2, h: 0.1 };
  const lines = visionOcrLines([
    { text: 'top right', box: { ...box, x: 0.6, y: 0.82 } },
    { text: 'below', box: { ...box, y: 0.6 } },
    { text: '测试OCR', box, words: [{ text: '测试', box }, { text: 'OCR', box }] },
  ]);
  expect(lines.map(line => line.text)).toEqual(['测试OCR', 'top right', 'below']);
  expect(lines[0].words).toEqual([{ text: '测试OCR', box: normalizeOcrBox(box, true) }]);
});

function tsvRow(...fields: (number | string)[]): string {
  return fields.join('\t');
}

const tsv = [
  tsvRow(4, 1, 1, 1, 1, 0, 5, 10, 25, 10, -1, ''),
  tsvRow(5, 1, 1, 1, 1, 1, 5, 10, 3, 10, 95, '截'),
  tsvRow(5, 1, 1, 1, 1, 2, 8, 10, 3, 10, 98, '图'),
  tsvRow(5, 1, 1, 1, 1, 3, 15, 10, 15, 10, 95, 'sample'),
].join('\r\n');

it('reads TSV line and word boxes without adding spaces between Han characters', () => {
  const lines = parseTesseractTsv(tsv, 40, 100);
  expect(lines.map(line => line.text)).toEqual(['截图 sample']);
  expect(lines[0].box).toEqual({ x: 0.125, y: 0.1, w: 0.625, h: 0.1 });
  expect(lines[0].words?.map(word => word.text)).toEqual(['截', '图', 'sample']);
});

function output(stdout: string, code = 0): ProcessResult {
  return { code, stdout, stderr: '', stdoutData: Buffer.from(stdout), stderrData: Buffer.alloc(0), timedOut: false, truncated: false };
}

function mockTesseract() {
  vi.mocked(platform).mockReturnValue('linux');
  vi.stubEnv('RIFFET_TESSERACT', process.execPath);
  return vi.mocked(runProcess);
}

async function fixture() {
  return sharp({ create: { width: 100, height: 40, channels: 3, background: 'white' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

it('shares identical images, keeps running for the remaining request, and aborts when the last subscriber leaves', async () => {
  const tool = mockTesseract();
  const started = deferred<AbortSignal>();
  const finish = deferred<ProcessResult>();
  tool.mockImplementation(async (_tool, args, opts) => {
    if (args[0] === '--list-langs') return output('eng\nchi_sim\n');
    started.resolve(opts.signal!);
    return finish.promise;
  });

  const image = await fixture();
  const first = new AbortController();
  const second = new AbortController();
  const request = recognizeImage(image, 'image/jpeg', first.signal);
  const shared = recognizeImage(image, 'image/jpeg', second.signal);
  const engineSignal = await started.promise;

  const cancelled = expect(request).rejects.toMatchObject({ name: 'AbortError' });
  first.abort();
  await cancelled;
  expect(engineSignal.aborted).toBe(false);
  finish.resolve(output(tsv));
  const result = await shared;
  expect(result).toMatchObject({ width: 40, height: 100, engine: 'tesseract' });
  expect(tool.mock.calls.filter(([, args]) => args.includes('tsv'))).toHaveLength(1);
  expect(tool.mock.calls.at(-1)?.[1]).toContain('chi_sim+eng');
  expect(await recognizeImage(image, 'image/jpeg', second.signal)).toBe(result);
  expect(imageOcrCache.stats().count).toBe(1);

  imageOcrCache.trim('idle');
  const restarted = deferred<AbortSignal>();
  tool.mockImplementation(async (_tool, _args, opts) => {
    const signal = opts.signal!;
    restarted.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return output('');
  });
  const last = new AbortController();
  const abandoned = expect(recognizeImage(image, 'image/jpeg', last.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const retriedSignal = await restarted.promise;
  last.abort();
  await abandoned;
  expect(retriedSignal.aborted).toBe(true);
  expect(imageOcrCache.stats().count).toBe(0);
});

it('rejects SVG disguised as a PNG and retries a failed engine response', async () => {
  const tool = mockTesseract().mockImplementation(async (_tool, args) => args[0] === '--list-langs' ? output('eng') : output('', 1));
  const signal = new AbortController().signal;
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  await expect(recognizeImage(svg, 'image/png', signal)).rejects.toMatchObject({ statusCode: 415 });
  expect(tool).not.toHaveBeenCalled();
  const image = await fixture();
  await expect(recognizeImage(image, 'image/jpeg', signal)).rejects.toMatchObject({ statusCode: 502 });
  tool.mockResolvedValue(output(tsv));
  await expect(recognizeImage(image, 'image/jpeg', signal)).resolves.toMatchObject({ engine: 'tesseract' });
});
