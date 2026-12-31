import { describe, expect, it } from 'vitest';
import { classifyUserLink, isBareWebAutolink, splitBreakableToken, splitBreakableUrl, splitLongTokens } from './userLinkPresentation';

describe('splitBreakableUrl', () => {
  it('preserves the original URL verbatim when re-joined and breaks at semantic separators', () => {
    const url = 'https://bytedance.my.larkoffice.com/docx/YovdddyD5oaUM9xkg7imUaFzyEe?tab=1&view=full#top';
    const parts = splitBreakableUrl(url);
    expect(parts.join('')).toBe(url);
    expect(parts).toContain('https://');
    expect(parts).toContain('bytedance.my.larkoffice.com/');
    expect(parts).toContain('docx/');
    expect(parts.some(part => part.endsWith('?'))).toBe(true);
    expect(parts.some(part => part.endsWith('&'))).toBe(true);
  });

  it('does not split between the two slashes of ://', () => {
    const parts = splitBreakableUrl('https://example.com/a');
    expect(parts[0]).toBe('https://');
  });
});

describe('splitLongTokens', () => {
  it('marks long unbroken file paths and hashes as breakable while keeping surrounding prose untouched', () => {
    const text = '查看 apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MessageRows.kt 这个文件';
    const pieces = splitLongTokens(text);
    expect(pieces.map(piece => piece.text).join('')).toBe(text);
    expect(pieces.some(piece => piece.breakable && piece.text.includes('MessageRows.kt'))).toBe(true);
    expect(pieces.filter(piece => !piece.breakable).map(piece => piece.text).join('')).toBe('查看  这个文件');
  });

  it('leaves short prose unsplit', () => {
    expect(splitLongTokens('普通短文本')).toEqual([{ text: '普通短文本', breakable: false }]);
  });

  it('splits breakable tokens at path and identifier boundaries', () => {
    const token = 'apps/web/src/app/session/AttachmentFileCard.tsx';
    expect(splitBreakableToken(token).join('')).toBe(token);
    expect(splitBreakableToken(token).length).toBeGreaterThan(4);
  });
});

describe('classifyUserLink', () => {
  it('recognises Lark document URLs as semantic pills', () => {
    const url = 'https://bytedance.my.larkoffice.com/docx/YovdddyD5oaUM9xkg7imUaFzyEe';
    expect(classifyUserLink(url, url)).toEqual({
      mode: 'pill',
      kind: 'lark-doc',
      detail: '…aFzyEe',
    });
  });

  it('recognises GitHub PR and commit links', () => {
    expect(classifyUserLink('https://github.com/acme/riffet/pull/412', 'https://github.com/acme/riffet/pull/412')).toEqual({
      mode: 'pill',
      kind: 'github-pr',
      detail: 'acme/riffet#412',
    });
    expect(classifyUserLink('https://github.com/acme/riffet/commit/abcdef1234567890', 'https://github.com/acme/riffet/commit/abcdef1234567890')).toEqual({
      mode: 'pill',
      kind: 'github-commit',
      detail: 'acme/riffet@abcdef1',
    });
  });

  it('compacts unrecognised URLs longer than 72 characters into a web pill while keeping short URLs inline', () => {
    const short = 'https://example.com/docs/intro';
    expect(classifyUserLink(short, short).mode).toBe('inline');

    const long = 'https://internal.example.org/workspace/projects/2026/design/specification/final?ref=main&token=abc123456789';
    const result = classifyUserLink(long, long);
    expect(result.mode).toBe('pill');
    expect(result.kind).toBe('web');
    expect(result.detail).toContain('internal.example.org');
    expect(result.detail.length).toBeLessThan(long.length);
  });
});

describe('isBareWebAutolink (AST guard against false positives)', () => {
  const larkUrl = 'https://bytedance.larkoffice.com/docx/K7phdW8VBoNBzIxmjL1cCG2sn2e';

  it('accepts genuine bare autolinks including www. and trailing slash variants', () => {
    expect(isBareWebAutolink(larkUrl, larkUrl)).toBe(true);
    expect(isBareWebAutolink(`${larkUrl}/`, larkUrl)).toBe(true);
    expect(isBareWebAutolink('https://www.github.com/acme/riffet/pull/12', 'www.github.com/acme/riffet/pull/12')).toBe(true);
  });

  it('rejects explicit anchor text, rich children, inline code, and explicit markdown title', () => {
    expect(isBareWebAutolink(larkUrl, '能力架构分层方案')).toBe(false);
    expect(isBareWebAutolink(larkUrl, '点此查看')).toBe(false);
    expect(isBareWebAutolink(larkUrl, larkUrl, { hasRichChildren: true })).toBe(false);
    expect(isBareWebAutolink(larkUrl, larkUrl, { isCodeStyled: true })).toBe(false);
    expect(isBareWebAutolink(larkUrl, larkUrl, { hasExplicitTitle: true })).toBe(false);
  });

  it('rejects templates, reserved RFC 2606 examples, local/IP hosts, and non-http protocols', () => {
    expect(isBareWebAutolink('https://api.service.io/items/{id}', 'https://api.service.io/items/{id}')).toBe(false);
    expect(isBareWebAutolink('https://api.service.io/items/...', 'https://api.service.io/items/...')).toBe(false);
    expect(isBareWebAutolink('https://example.com/docs/intro', 'https://example.com/docs/intro')).toBe(false);
    expect(isBareWebAutolink('http://localhost:4337/sessions/1', 'http://localhost:4337/sessions/1')).toBe(false);
    expect(isBareWebAutolink('http://127.0.0.1:8080/health', 'http://127.0.0.1:8080/health')).toBe(false);
    expect(isBareWebAutolink('mailto:test@acme.io', 'mailto:test@acme.io')).toBe(false); // privacy: allow reserved mailto fixture
    expect(isBareWebAutolink('sandbox:/tmp/a.txt', 'sandbox:/tmp/a.txt')).toBe(false);
  });
});
