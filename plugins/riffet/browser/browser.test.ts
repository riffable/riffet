import type { PluginHost } from '@riffet/plugin-api';
import { describe, expect, it } from 'vitest';
import { parseSteps } from './act.js';
import { redactHeaders, uniqueDownloadPath } from './browsers.js';
import { hostMatches, ofClick, ofEnter, ofName, ofSpace, sitePatterns } from './risk.js';
import { diffSnapshot, extractInteractiveRefs, interactive } from './snapshot.js';

const error: PluginHost['error'] = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

describe('riffet.browser risk classifier & site policy', () => {
  it('matches English risk phrases by word boundary while excluding read-only labels', () => {
    expect(ofName('Confirm Payment')).toBe('pay');
    expect(ofName('Pay Now')).toBe('pay');
    expect(ofName('Proceed to Checkout')).toBe('order');
    expect(ofName('Place your order')).toBe('order');
    expect(ofName('Yes, delete')).toBe('delete');
    expect(ofName('Send message')).toBe('send');

    expect(ofName('Payment methods')).toBeUndefined();
    expect(ofName('Order history')).toBeUndefined();
    expect(ofName('Order details')).toBeUndefined();
    expect(ofName('支付方式')).toBeUndefined();
    expect(ofName('已支付')).toBeUndefined();
  });

  it('guards Space on activatable buttons and resolves Enter via form submit buttons without false positives', () => {
    expect(ofSpace({ names: ['Confirm Payment'], idWords: [], submits: false, activatable: true })).toBe('pay');
    expect(ofSpace({ names: ['Confirm Payment'], idWords: [], submits: false, activatable: false })).toBeUndefined();

    expect(ofEnter({ names: [], idWords: [], submits: true, fieldHints: 'input text search' })).toBeUndefined();
    expect(ofEnter({ names: [], idWords: [], submits: false, fieldHints: 'input text filter' })).toBeUndefined();
    expect(ofEnter({ names: [], idWords: [], submits: false, fieldHints: 'input text', activatable: false })).toBeUndefined();
    expect(ofEnter({ names: [], idWords: [], submits: true, fieldHints: 'input text', formSubmitNames: ['Place your order'] })).toBe('order');
    expect(ofEnter({ names: [], idWords: [], submits: false, fieldHints: 'textarea message' })).toBe('send');
    expect(ofClick({ names: ['Save'], idWords: ['checkout'], submits: false })).toBe('order');
  });

  it('distinguishes exact domains from wildcard subdomains', () => {
    const patterns = sitePatterns('example.com, *.corp.internal');
    expect(hostMatches('example.com', patterns)).toBe(true);
    expect(hostMatches('sub.example.com', patterns)).toBe(false);
    expect(hostMatches('corp.internal', patterns)).toBe(true);
    expect(hostMatches('app.corp.internal', patterns)).toBe(true);
    expect(hostMatches('notcorp.internal', patterns)).toBe(false);
  });
});

describe('riffet.browser snapshot & act contracts', () => {
  it('computes compact semantic diffs ignoring ref renumbering', () => {
    const prev = [
      '- main [ref=e1]:',
      '  - heading "Inbox" [ref=e2]',
      '  - list [ref=e3]:',
      '    - listitem [ref=e4]:',
      '      - link "Mail A" [ref=e5]',
      '    - listitem [ref=e6]:',
      '      - link "Mail B" [ref=e7]',
      '    - listitem [ref=e8]:',
      '      - link "Mail C" [ref=e9]',
    ].join('\n');
    const renumberedOnly = prev.replace(/e(\d+)/g, (_, n: string) => `e${Number(n) + 10}`);
    expect(diffSnapshot(prev, renumberedOnly).unchanged).toBe(true);

    const updated = prev.replace('"Mail B" [ref=e7]', '"Mail B (unread)" [ref=e27]');
    const diff = diffSnapshot(prev, updated);
    expect(diff.isDiff).toBe(true);
    expect(diff.text).toContain('Mail B (unread)');
    expect(diff.text).not.toContain('Mail A');
  });

  it('keeps interactive roles and cursor=pointer nodes with ancestors', () => {
    const full = [
      '- main [ref=e1]:',
      '  - paragraph [ref=e2]: plain text',
      '  - generic [ref=e3]:',
      '    - generic "Custom card" [cursor=pointer] [ref=e4]',
      '    - button "Open" [ref=e5]',
    ].join('\n');
    const out = interactive(full);
    expect(out).toContain('Custom card');
    expect(out).toContain('button "Open"');
    expect(out).not.toContain('plain text');

    const somRefs = extractInteractiveRefs([
      '- document [ref=e1]:',
      '  - generic [active] [ref=e2]:',
      '    - heading "Title" [ref=e3]',
      '    - link "Learn more" [ref=e14] [cursor=pointer]:',
      '    - button "Submit" [ref=e15]',
    ].join('\n'));
    expect(somRefs).toEqual(['e14', 'e15']);
  });

  it('validates new step actions and rejects unknown properties', () => {
    const parsed = parseSteps([
      { action: 'clickAt', x: 120, y: 240 },
      { action: 'insertText', text: 'hello world' },
      { action: 'scroll', deltaX: 200, deltaY: 0 },
      { action: 'scroll', scrollTo: 'bottom' },
      { action: 'dialog', accept: true, promptText: 'ok' },
      { action: 'wait', hidden: 'Loading…', loadState: 'networkidle' },
    ], error);
    expect(parsed).toHaveLength(6);
    expect(() => parseSteps([{ action: 'clickAt', x: -1, y: 10 }], error)).toThrow(/INVALID_ARGUMENT/);
    expect(() => parseSteps([{ action: 'dialog' }], error)).toThrow(/INVALID_ARGUMENT/);
    expect(() => parseSteps([{ action: 'click', ref: 'e1', extra: true }], error)).toThrow(/INVALID_ARGUMENT/);
  });

  it('deduplicates download paths and redacts sensitive network headers', () => {
    const existing = new Set(['/tmp/dl/report.pdf', '/tmp/dl/report (1).pdf']);
    expect(uniqueDownloadPath('/tmp/dl', 'report.pdf', path => existing.has(path))).toBe('/tmp/dl/report (2).pdf');
    expect(uniqueDownloadPath('/tmp/dl', '../evil.txt', () => false)).toBe('/tmp/dl/evil.txt');

    expect(redactHeaders({
      Authorization: 'Bearer secret',
      cookie: 'sid=123',
      'content-type': 'application/json',
    })).toEqual({
      Authorization: '[redacted]',
      cookie: '[redacted]',
      'content-type': 'application/json',
    });
  });
});
