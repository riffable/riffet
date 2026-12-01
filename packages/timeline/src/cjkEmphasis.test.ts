import { describe, expect, it } from 'vitest';
import { relaxUnderscoreEmphasis } from './cjkEmphasis.js';

describe('underscore emphasis beside CJK', () => {
  it('reads a paired run the way asterisks are read', () => {
    expect(relaxUnderscoreEmphasis('__加粗__中文')).toBe('**加粗**中文');
    expect(relaxUnderscoreEmphasis('_斜体_中文')).toBe('*斜体*中文');
    expect(relaxUnderscoreEmphasis('中文_斜体_')).toBe('中文*斜体*');
  });

  it('leaves identifiers, unmatched runs, code and links alone', () => {
    expect(relaxUnderscoreEmphasis('snake_case_name')).toBe('snake_case_name');
    expect(relaxUnderscoreEmphasis('`__x__中文`')).toBe('`__x__中文`');
    expect(relaxUnderscoreEmphasis('https://x.dev/_a_中文')).toBe('https://x.dev/_a_中文');
  });

  it('preserves destinations across adjacent links and inside surrounding emphasis', () => {
    const links = '[播放](视频/种牙_稳定版.mp4) · [对照](视频/种牙_动作对照.mp4)';
    const image = '![图](<视频/预览 (开场)_口型_修正版.mp4>)';
    const definition = '[ref]:\n  种牙_口型_预览';
    expect(relaxUnderscoreEmphasis(links)).toBe(links);
    expect(relaxUnderscoreEmphasis('`[例](`_斜体_中文')).toBe('`[例](`*斜体*中文');
    const ticks = '[例](文`件_预览_版)[图](文`件_一_二)';
    expect(relaxUnderscoreEmphasis(ticks + ' _斜体_中文')).toBe(ticks + ' *斜体*中文');
    expect(relaxUnderscoreEmphasis('[_斜体_中文](种牙(片段)_口型_预览.mp4)')).toBe('[*斜体*中文](种牙(片段)_口型_预览.mp4)');
    expect(relaxUnderscoreEmphasis('_说明 ' + image + '_中文\n' + definition)).toBe('*说明 ' + image + '*中文\n' + definition);
  });

  it('keeps bare paths literal and leaves the next emphasis pair available', () => {
    for (const path of ['https://x.dev/种牙_片段', 'file:///视频/种牙_口型_预览.mp4', '/视频/种牙_片段', './目录/中文_一_二.mp4', '种牙_口型_预览.mp4']) {
      expect(relaxUnderscoreEmphasis(path + '，_斜体_中文')).toBe(path + '，*斜体*中文');
    }
  });
});
