import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { buildGridSvg, normToPixel, overlayGridBuffer } from './grid-overlay.js';

describe('normToPixel', () => {
  it('maps 0..999 onto the actuator pixel span (dimension - 1)', () => {
    expect(normToPixel(0, 1000)).toBe(0);
    expect(normToPixel(999, 1000)).toBe(999);
    expect(normToPixel(500, 1001)).toBeCloseTo(500.5, 2);
  });
});

describe('buildGridSvg', () => {
  it('draws one labeled line per 100 units with labels 0..900 on both axes', () => {
    const svg = buildGridSvg(1024, 768);
    for (const label of ['0', '100', '200', '300', '400', '500', '600', '700', '800', '900']) {
      expect(svg).toContain(`>${label}</text>`);
    }
    // 10 vertical + 10 horizontal interior lines, plus the frame rect.
    expect(svg.match(/<line /g)).toHaveLength(20);
    expect(svg).toContain('<rect');
    // The frame spans the full raster; the 999 normalized edge maps to the last pixel.
    expect(svg).toContain('width="1024" height="768"');
    expect(normToPixel(999, 1024)).toBe(1023);
  });

  it('places the 900 line at the normalized mapping and never labels 999/1000', () => {
    const svg = buildGridSvg(1000, 1000);
    expect(svg).toContain(`x1="${normToPixel(900, 1000).toFixed(2)}"`);
    expect(svg).not.toContain('>999</text>');
    expect(svg).not.toContain('>1000</text>');
  });

  it('can omit labels and honor a custom step', () => {
    const plain = buildGridSvg(800, 600, { labels: false, step: 250 });
    expect(plain).not.toContain('<text');
    // 0,250,500,750 -> 4 lines per axis.
    expect(plain.match(/<line /g)).toHaveLength(8);
  });

  it('escapes nothing user-controlled but rejects bad geometry/step', () => {
    expect(() => buildGridSvg(0, 100)).toThrow();
    expect(() => buildGridSvg(100, -1)).toThrow();
    expect(() => buildGridSvg(100, 100, { step: 0 })).toThrow();
  });
});

describe('overlayGridBuffer', () => {
  it('composites a readable grid onto a real image and keeps dimensions', async () => {
    const base = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 40, g: 80, b: 120 } } }).png().toBuffer();
    const out = await overlayGridBuffer(base);
    expect(out.width).toBe(640);
    expect(out.height).toBe(480);
    const meta = await sharp(out.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(640);
    expect(out.data.length).toBeGreaterThan(100);
  });

  it('downscales oversized captures to maxEdge before drawing', async () => {
    const base = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#222' } }).png().toBuffer();
    const out = await overlayGridBuffer(base, { maxEdge: 1000 });
    expect(Math.max(out.width, out.height)).toBe(1000);
  });
});
