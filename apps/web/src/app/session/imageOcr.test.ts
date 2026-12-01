import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { IMAGE_DISPLAY_EDGE_PX } from '@contracts';
import { api, imageDisplayUrl, imageOriginalUrl, ocrCapabilities } from '@/lib/api';
import { clearCaches } from '@/lib/cache-registry';
import { parseOcrTarget, recognizeImage } from './imageOcr';

describe('image viewer OCR sources', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('https://entry.test/') });
    clearCaches();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('sends a linked tool snapshot only to the server in its image URL', async () => {
    const read = vi.spyOn(api, 'sessionImageOcr').mockResolvedValue({ engine: 'vision', width: 1, height: 1, lines: [] });
    const signal = new AbortController().signal;
    const original = 'https://entry.test/api/servers/peer/sessions/id/media?snapshot=ref%2F1#image';
    const thumbnail = imageDisplayUrl(original);
    expect(thumbnail).toBe(`https://entry.test/api/servers/peer/sessions/id/media?snapshot=ref%2F1&maxEdge=${IMAGE_DISPLAY_EDGE_PX.web}#image`);
    const viewer = imageOriginalUrl(thumbnail);
    expect(viewer).toBe(original);
    await recognizeImage(viewer, signal);
    expect(read).toHaveBeenCalledWith('id', { snapshot: 'ref/1' }, signal, 'peer');
    for (const src of [
      'https://other.test/api/attachments/id', 'blob:https://other.test/id', 'data:image/svg+xml,<svg/>',
      '/api/projects/id/file/image?path=diagram.svg', '/api/sessions/id/media?path=a&snapshot=b',
      '/api/projects/id/file/raw?path=image.png', '/api/attachments/%FF',
    ]) expect(parseOcrTarget(src)).toBeUndefined();
    for (const src of ['https://other.test/api/attachments/id', './attachments/frozen.png', '/api/attachments/id?render=preview']) {
      expect(imageDisplayUrl(src)).toBe(src);
    }
  });

  it('reads mutable project files again and reuses an immutable attachment until caches clear', async () => {
    const result = { engine: 'vision' as const, width: 10, height: 10, lines: [] };
    const project = vi.spyOn(api, 'projectImageOcr').mockResolvedValue(result);
    const attachment = vi.spyOn(api, 'attachmentOcr').mockResolvedValue(result);
    const signal = new AbortController().signal;
    for (let attempt = 0; attempt < 2; attempt++) {
      await recognizeImage('/api/projects/id/file/image?path=sample.png', signal);
      await recognizeImage('/api/attachments/screenshot', signal);
    }
    expect(project).toHaveBeenCalledTimes(2);
    expect(attachment).toHaveBeenCalledTimes(1);
    clearCaches();
    await recognizeImage('/api/attachments/screenshot', signal);
    expect(attachment).toHaveBeenCalledTimes(2);
  });

  it('caches capability probes per server, including an older server with no endpoint', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ available: true, engine: 'vision' }));
    vi.stubGlobal('fetch', fetch);
    expect(await ocrCapabilities('old')).toEqual({ available: false });
    expect(await ocrCapabilities('old')).toEqual({ available: false });
    expect(await ocrCapabilities()).toEqual({ available: true, engine: 'vision' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/servers/old/ocr/capabilities', '/api/ocr/capabilities']);
  });
});
