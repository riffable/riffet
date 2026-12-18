import { describe, expect, it } from 'vitest';
import { CLIENT_LOCALE_HEADER } from '../../../packages/contracts/src/index.js';
import {
  detectTextLanguage,
  normalizeAppLocale,
  parseAcceptLanguage,
  requestLocale,
  requestPromptLanguage,
  resolvePromptLanguage,
  toPromptLanguage,
} from './locale.js';

describe('server locale helpers', () => {
  it('normalizes supported BCP-47 tags and rejects unknown ones', () => {
    expect(normalizeAppLocale('zh')).toBe('zh-Hans');
    expect(normalizeAppLocale('zh-Hans')).toBe('zh-Hans');
    expect(normalizeAppLocale('zh-CN')).toBe('zh-Hans');
    expect(normalizeAppLocale('zh_TW')).toBe('zh-Hans');
    expect(normalizeAppLocale('en')).toBe('en');
    expect(normalizeAppLocale('en-US')).toBe('en');
    expect(normalizeAppLocale('en_GB')).toBe('en');
    expect(normalizeAppLocale('  EN-au  ')).toBe('en');
    expect(normalizeAppLocale('fr-FR')).toBeUndefined();
    expect(normalizeAppLocale('')).toBeUndefined();
    expect(normalizeAppLocale(null)).toBeUndefined();
    expect(normalizeAppLocale(undefined)).toBeUndefined();
  });

  it('parses Accept-Language by weight and order', () => {
    expect(parseAcceptLanguage('zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh-Hans');
    expect(parseAcceptLanguage('fr-CH, fr;q=0.9, en-US;q=0.8, zh-CN;q=0.7')).toBe('en');
    expect(parseAcceptLanguage('en;q=0.4, zh-Hans;q=0.9')).toBe('zh-Hans');
    expect(parseAcceptLanguage('zh;q=0, en;q=0.5')).toBe('en');
    expect(parseAcceptLanguage('ja-JP, fr-FR;q=0.9')).toBeUndefined();
    expect(parseAcceptLanguage(undefined)).toBeUndefined();
  });

  it('prefers x-riffet-locale over accept-language in requestLocale', () => {
    expect(requestLocale({ [CLIENT_LOCALE_HEADER]: 'en', 'accept-language': 'zh-CN' })).toBe('en');
    expect(requestLocale({ [CLIENT_LOCALE_HEADER]: 'invalid', 'accept-language': 'zh-CN,en;q=0.8' })).toBe('zh-Hans');
    expect(requestLocale({ 'accept-language': 'en-GB,en;q=0.9' })).toBe('en');
    expect(requestLocale({})).toBeUndefined();
  });

  it('maps AppLocale and PromptLanguage via toPromptLanguage', () => {
    expect(toPromptLanguage('zh-Hans')).toBe('zh');
    expect(toPromptLanguage('zh')).toBe('zh');
    expect(toPromptLanguage('en')).toBe('en');
    expect(toPromptLanguage(undefined)).toBeUndefined();
  });

  it('detects text language for CJK, Latin prose, and returns undefined for pure code/numbers/empty', () => {
    expect(detectTextLanguage('帮我看一下这个报错')).toBe('zh');
    expect(detectTextLanguage('Please review this pull request')).toBe('en');
    expect(detectTextLanguage('Explain `你好` briefly')).toBe('en');
    expect(detectTextLanguage('```ts\nconst x = 1;\n```')).toBeUndefined();
    expect(detectTextLanguage('`fooBarBaz()`')).toBeUndefined();
    expect(detectTextLanguage('https://example.com/some/path')).toBeUndefined();
    expect(detectTextLanguage('1234567890')).toBeUndefined();
    expect(detectTextLanguage('/clear')).toBeUndefined();
    expect(detectTextLanguage('   ')).toBeUndefined();
    expect(detectTextLanguage(undefined)).toBeUndefined();
    // Repeated calls on short CJK strings must not carry stateful regex lastIndex.
    expect(detectTextLanguage('你好')).toBe('zh');
    expect(detectTextLanguage('我')).toBe('zh');
    expect(detectTextLanguage('好')).toBe('zh');
  });

  it('resolves requestPromptLanguage using headers -> ownerLocale -> fallback', () => {
    expect(requestPromptLanguage({ [CLIENT_LOCALE_HEADER]: 'zh-Hans' }, 'en', 'en')).toBe('zh');
    expect(requestPromptLanguage(undefined, 'zh-Hans', 'en')).toBe('zh');
    expect(requestPromptLanguage(undefined, 'en', 'zh')).toBe('en');
    expect(requestPromptLanguage(undefined, undefined, 'en')).toBe('en');
    expect(requestPromptLanguage(undefined, undefined, 'zh')).toBe('zh');
  });

  it('cooperates between text language, headers, and ownerLocale in resolvePromptLanguage', () => {
    // Empty or code-only text falls back through headers -> ownerLocale -> fallback.
    expect(resolvePromptLanguage({ headers: { [CLIENT_LOCALE_HEADER]: 'zh-Hans' }, text: '```\nconst a = 1;\n```', ownerLocale: 'en' })).toBe('zh');
    expect(resolvePromptLanguage({ text: '12345', ownerLocale: 'zh-Hans' })).toBe('zh');
    expect(resolvePromptLanguage({ text: '' })).toBe('en');

    // Explicit text language wins over UI header when user writes in the other language.
    expect(resolvePromptLanguage({ headers: { [CLIENT_LOCALE_HEADER]: 'zh-Hans' }, text: 'Please summarize this diff' })).toBe('en');
    expect(resolvePromptLanguage({ headers: { [CLIENT_LOCALE_HEADER]: 'en' }, text: '帮我总结一下今天的工作进展' })).toBe('zh');

    // Predominantly English prompt quoting a short Chinese error on an English UI keeps English.
    expect(resolvePromptLanguage({
      headers: { [CLIENT_LOCALE_HEADER]: 'en' },
      text: 'Explain why 连接超时 happens when connecting to the server',
    })).toBe('en');

    // Unattended/background task with no headers uses text language, else ownerLocale, else fallback.
    expect(resolvePromptLanguage({ text: '巡检今日构建状态', ownerLocale: 'en' })).toBe('zh');
    expect(resolvePromptLanguage({ text: 'Summarize nightly CI status', ownerLocale: 'zh-Hans' })).toBe('en');
    expect(resolvePromptLanguage({ text: '`/status`', ownerLocale: 'zh-Hans' })).toBe('zh');
  });
});
