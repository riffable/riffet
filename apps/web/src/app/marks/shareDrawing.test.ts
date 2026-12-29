import { createCanvas } from '@napi-rs/canvas';
import { expect, it } from 'vitest';
import { composite, type Drawing } from './shareDrawing';

it('keeps covered pixels out of the export even when an earlier blur samples across the cover', () => {
  const blur: Drawing = { kind: 'blur', color: '#000000', size: 12, points: [{ x: 0, y: 0 }, { x: 64, y: 64 }] };
  const cover: Drawing = { ...blur, kind: 'cover', points: [{ x: 16.5, y: 16.5 }, { x: 47.5, y: 47.5 }] };
  const render = (secret: string) => {
    const source = createCanvas(64, 64);
    const ctx = source.getContext('2d');
    ctx.fillStyle = secret;
    ctx.fillRect(16, 16, 32, 32);
    const result = createCanvas(64, 64);
    composite(result.getContext('2d') as unknown as CanvasRenderingContext2D, source as unknown as HTMLCanvasElement, [blur, cover]);
    return result.toBuffer('image/png');
  };
  expect(render('black')).toEqual(render('white'));
});
