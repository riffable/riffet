import { expect, it } from 'vitest';
import { localImagePath } from './imageSource';

it('resolves Codex sandbox-prefixed image paths', () => {
  const path = '/mnt/data/riffet-windows-concept/work.png';
  expect(localImagePath(`sandbox:${path}`)).toBe(path);
  expect(localImagePath(`SANDBOX:${path}`)).toBe(path);
  expect(localImagePath(path)).toBe(path);
  expect(localImagePath(`file://${path}`)).toBe(path);
});

it('keeps host-like and app-route sandbox targets non-local', () => {
  expect(localImagePath('sandbox://host/work.png')).toBeUndefined();
  expect(localImagePath('sandbox:/api/projects/x/file/image')).toBeUndefined();
  expect(localImagePath('https://example.com/work.png')).toBeUndefined();
  expect(localImagePath('data:image/png;base64,AAAA')).toBeUndefined();
});
