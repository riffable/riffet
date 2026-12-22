import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import { createMuxFixture, hasMuxBinary } from '../../../../tests/helpers/mux-sota-harness.js';
import {
  BROWSER_HANDOFF_OSC,
  ensureBrowserHandoffShim,
  parseBrowserHandoffContent,
} from './browser-handoff.js';

describe('parseBrowserHandoffContent', () => {
  it('parses the full OSC payload with command number', () => {
    const content = `${BROWSER_HANDOFF_OSC};riffet-open;https://github.com/login/device`;
    expect(parseBrowserHandoffContent(content)).toBe('https://github.com/login/device');
  });

  it('parses payload without the command number prefix', () => {
    expect(parseBrowserHandoffContent('riffet-open;https://example.com/a?b=1&c=2')).toBe(
      'https://example.com/a?b=1&c=2',
    );
  });

  it('tolerates a trailing BEL/ST residue and whitespace', () => {
    expect(parseBrowserHandoffContent('7777;riffet-open;https://example.com\u0007')).toBe('https://example.com');
  });

  it('rejects non-http(s) and unrelated sequences', () => {
    expect(parseBrowserHandoffContent('7777;riffet-open;file:///etc/passwd')).toBeNull();
    expect(parseBrowserHandoffContent('777;notify;BuildDone')).toBeNull();
    expect(parseBrowserHandoffContent('')).toBeNull();
  });
});

describe('ensureBrowserHandoffShim', () => {
  it('writes an executable shim and BROWSER env', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'riffet-shim-'));
    try {
      const shim = ensureBrowserHandoffShim(dir, '/usr/bin:/bin');
      expect(existsSync(shim.shimPath)).toBe(true);
      expect(shim.env.BROWSER).toBe(shim.shimPath);
      expect(shim.env.RIFFET_BROWSER_HANDOFF).toBe('1');
      const script = readFileSync(shim.shimPath, 'utf8');
      expect(script).toContain('riffet-open');
      expect(script).toContain('7777');
      // Linux gets an xdg-open PATH wrapper ahead of the real PATH.
      if (process.platform === 'linux') {
        expect(shim.env.PATH?.startsWith(`${shim.dir}:`)).toBe(true);
        expect(existsSync(join(shim.dir, 'xdg-open'))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasMuxBinary)('mux unknown_sequence -> urlHandoff', () => {
  const fixtures: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of fixtures.splice(0)) await cleanup().catch(() => undefined);
  });

  it('turns the handoff OSC into a urlHandoff message', async () => {
    const script = [
      'process.stdout.write("\\x1b]' + BROWSER_HANDOFF_OSC + ';riffet-open;https://github.com/login/device\\x07");',
      'process.stdout.write("\\r\\nDONE\\r\\n");',
    ].join(' ');
    const fixture = await createMuxFixture(script, 80, 12);
    fixtures.push(fixture.cleanup);
    const { service, terminal } = fixture;

    const messages: TerminalServerMessage[] = [];
    service.subscribe(terminal.id, msg => messages.push(msg), {
      protocol: 5,
      sendBinarySnapshot: () => undefined,
      sendBinaryOutput: () => undefined,
    });

    await new Promise(resolve => setTimeout(resolve, 1500));
    const handoff = messages.find(m => m.type === 'urlHandoff');
    expect(handoff).toBeTruthy();
    if (handoff?.type === 'urlHandoff') {
      expect(handoff.url).toBe('https://github.com/login/device');
    }
  });
});
