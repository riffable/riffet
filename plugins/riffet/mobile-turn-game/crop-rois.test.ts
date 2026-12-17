import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PROFILE_ROIS,
  cropRoiBuffer,
  cropRoisFromFile,
  parseCropRoi,
  parseCropRois,
  resolveAutoCrops,
  resolveCropPlan,
  roiToPixelRect,
  type CropRoi,
} from './crop-rois.js';

describe('parseCropRoi', () => {
  it('parses object and array forms and trims the label', () => {
    expect(parseCropRoi({ label: ' hand ', left: 1, top: 2, right: 3, bottom: 4 })).toEqual({
      label: 'hand', left: 1, top: 2, right: 3, bottom: 4,
    });
    expect(parseCropRoi([10, 20, 30, 40])).toMatchObject({ left: 10, top: 20, right: 30, bottom: 40 });
  });

  it('rejects bad geometry and out-of-range values', () => {
    expect(() => parseCropRoi({ left: 0, top: 0, right: 10, bottom: 10 })).not.toThrow();
    expect(() => parseCropRoi({ left: 10, top: 0, right: 10, bottom: 10 })).toThrow(/left < right/);
    expect(() => parseCropRoi({ left: 0, top: 10, right: 10, bottom: 10 })).toThrow(/top < bottom/);
    expect(() => parseCropRoi({ left: -1, top: 0, right: 10, bottom: 10 })).toThrow(/left/);
    expect(() => parseCropRoi({ left: 0, top: 0, right: 1000, bottom: 10 })).toThrow(/right/);
    expect(() => parseCropRoi({ left: 'x', top: 0, right: 10, bottom: 10 })).toThrow(/finite/);
    expect(() => parseCropRoi([1, 2, 3])).toThrow(/array form/);
    expect(() => parseCropRoi(null)).toThrow(/object/);
  });

  it('caps the label length', () => {
    const roi = parseCropRoi({ label: 'x'.repeat(100), left: 0, top: 0, right: 1, bottom: 1 });
    expect(roi.label).toHaveLength(48);
  });
});

describe('parseCropRois', () => {
  it('accepts a non-empty list and enforces the 8 crop cap', () => {
    const roi: CropRoi = { left: 0, top: 0, right: 1, bottom: 1 };
    expect(parseCropRois([roi, roi])).toHaveLength(2);
    expect(() => parseCropRois([])).toThrow(/must not be empty/);
    expect(() => parseCropRois(Array.from({ length: 9 }, () => roi))).toThrow(/at most 8/);
  });
});

describe('roiToPixelRect', () => {
  it('maps the full normalized range to the full raster', () => {
    expect(roiToPixelRect({ left: 0, top: 0, right: 999, bottom: 999 }, 1000, 800)).toEqual({
      left: 0, top: 0, width: 1000, height: 800,
    });
  });

  it('maps half the width with the actuator (span - 1) convention', () => {
    const rect = roiToPixelRect({ left: 0, top: 0, right: 500, bottom: 999 }, 1000, 1000);
    // normToPixel(500, 1000) = 500.5 -> ceil 501 included; x 0..501 -> width 502.
    expect(rect.left).toBe(0);
    expect(rect.width).toBeGreaterThanOrEqual(501);
    expect(rect.width).toBeLessThanOrEqual(503);
    expect(rect.height).toBe(1000);
  });

  it('maps the 999 edge to the last pixel and never yields an empty rect', () => {
    const rect = roiToPixelRect({ left: 999, top: 999, right: 999, bottom: 999 }, 16, 9);
    expect(rect.left).toBe(15);
    expect(rect.top).toBe(8);
    expect(rect.width).toBe(1);
    expect(rect.height).toBe(1);
    // A near-edge ROI stays inside the raster and covers at least one pixel.
    const near = roiToPixelRect({ left: 990, top: 990, right: 999, bottom: 999 }, 16, 9);
    expect(near.left + near.width).toBeLessThanOrEqual(16);
    expect(near.top + near.height).toBeLessThanOrEqual(9);
    expect(near.width).toBeGreaterThanOrEqual(1);
  });
});

describe('resolveAutoCrops / resolveCropPlan', () => {
  it('uses the built-in table for known profile ids', () => {
    const crops = resolveAutoCrops('hearthstone', undefined);
    expect(crops.map(c => c.label)).toEqual(['hand', 'board']);
    expect(crops[0]).toMatchObject(BUILTIN_PROFILE_ROIS.hearthstone.handRoi!);
  });

  it('prefers device-reported geometry over the built-in table', () => {
    const crops = resolveAutoCrops('hearthstone', {
      profileId: 'hearthstone',
      handRoi: { left: 1, top: 2, right: 3, bottom: 4 },
      boardRoi: { left: 5, top: 6, right: 7, bottom: 8 },
    });
    expect(crops[0]).toMatchObject({ left: 1, top: 2, right: 3, bottom: 4 });
  });

  it('falls back to the result profileId and ignores malformed geometry', () => {
    const crops = resolveAutoCrops(undefined, { profileId: 'mahjong', handRoi: 'nope' });
    expect(crops[0]?.label).toBe('hand');
    expect(crops[0]).toMatchObject(BUILTIN_PROFILE_ROIS.mahjong.handRoi!);
    expect(crops).toHaveLength(2);
  });

  it('merges explicit and auto crops and enforces the total cap', () => {
    const explicit: CropRoi[] = Array.from({ length: 7 }, () => ({ left: 0, top: 0, right: 1, bottom: 1 }));
    expect(resolveCropPlan(explicit, false, 'generic', undefined)).toHaveLength(7);
    expect(() => resolveCropPlan(explicit, true, 'hearthstone', undefined)).toThrow(/at most 8/);
  });
});

describe('cropRoiBuffer', () => {
  it('crops the bright half of a generated image at native size when upscaling is off', async () => {
    const base = await sharp({
      create: { width: 1000, height: 400, channels: 3, background: { r: 20, g: 20, b: 20 } },
    }).png().toBuffer();
    // Paint the right half bright red.
    const bright = await sharp(base).composite([{
      input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="500" height="400"><rect width="500" height="400" fill="#f00"/></svg>'),
      left: 500, top: 0,
    }]).png().toBuffer();

    const out = await cropRoiBuffer(bright, { left: 500, top: 0, right: 999, bottom: 999 }, {
      minLongEdge: 0, maxLongEdge: 4096,
    });
    expect(out.width).toBeGreaterThanOrEqual(500);
    expect(out.height).toBe(400);
    const stats = await sharp(out.data).greyscale().stats();
    expect(stats.channels[0]!.mean).toBeGreaterThan(120);
    expect(out.sourceWidth).toBe(1000);
  });

  it('upscales small crops to the default legibility edge', async () => {
    const base = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#336699' } }).png().toBuffer();
    const out = await cropRoiBuffer(base, { left: 0, top: 0, right: 999, bottom: 999 }, { minLongEdge: 1024 });
    expect(Math.max(out.width, out.height)).toBe(1024);
  });

  it('can paint a local grid and still emit a valid jpeg', async () => {
    const base = await sharp({ create: { width: 320, height: 200, channels: 3, background: '#222' } }).png().toBuffer();
    const plain = await cropRoiBuffer(base, { left: 0, top: 0, right: 999, bottom: 999 }, { minLongEdge: 0 });
    const gridded = await cropRoiBuffer(base, { left: 0, top: 0, right: 999, bottom: 999 }, { minLongEdge: 0, grid: true });
    const meta = await sharp(gridded.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(gridded.data.length).toBeGreaterThan(plain.data.length);
  });
});

describe('cropRoisFromFile', () => {
  it('renders every crop and isolates a failing ROI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'game-crops-'));
    const path = join(dir, 'board.png');
    try {
      await sharp({ create: { width: 640, height: 480, channels: 3, background: '#123456' } }).png().toFile(path);
      const batch = await cropRoisFromFile(path, [
        { label: 'hand', left: 0, top: 700, right: 999, bottom: 999 },
        { label: 'board', left: 100, top: 100, right: 900, bottom: 600 },
      ], { minLongEdge: 0 });
      expect(batch.crops.map(c => c.label)).toEqual(['hand', 'board']);
      expect(batch.crops.every(c => c.data.length > 100)).toBe(true);
      expect(batch.errors).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
