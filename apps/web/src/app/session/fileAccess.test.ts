import { expect, it } from 'vitest';
import { markdownLinkTarget } from './fileAccess';

it('uses a matching file label for the line when the Markdown destination has none', () => {
  const path = 'src/My File.ts';
  const href = 'src/My%20File.ts';
  expect(markdownLinkTarget(href, './src/My File.ts:42')).toEqual({ kind: 'file', path, line: 42 });
  expect(markdownLinkTarget(href, 'other/My File.ts:42')).toEqual({ kind: 'file', path });
  expect(markdownLinkTarget(href + '#L7', 'My File.ts:42')).toEqual({ kind: 'file', path, line: 7 });
});
