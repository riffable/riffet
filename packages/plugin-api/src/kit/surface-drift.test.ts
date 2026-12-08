import { describe, expect, it } from 'vitest';
import { parseSurfaceDriftSample, redactSurfaceDriftSample } from './surface-drift.js';
import { surfaceFrameFromString, type SurfaceReading } from './surface.js';
import type { TerminalSurfaceFrame } from './surface-grid.js';

const reading: SurfaceReading = {
  zones: {
    composer: { top: 0, bottom: 2, left: 0, right: 80, input: { top: 1, bottom: 2, left: 2, right: 80 }, legacyFocus: true },
    overlay: { top: 0, bottom: 1, left: 0, right: 80 },
  },
  keyboard: 'unknown', foreground: 'unknown', background: 'unknown',
  draft: 'unknown', reason: 'focus_unknown', escalationReady: true,
};
const claude = { backendId: 'claude', profileId: 'claude', cliVersion: '2.1.332' };

describe('surface drift projection', () => {
  it('projects only cell classes, style roles and validated diagnostic metadata', () => {
    const token = 'sk-test-Ff98z';
    const path = '/home/local/project/private.md';
    const question = 'private prompt 我的文件';
    const url = 'https://private.example/path?q=hidden';
    const command = 'cat --secret';
    const frame = surfaceFrameFromString(
      `┌─┐\n❯ \x1b[2;7;1m修A9/\x1b[0m ${command} ${token}\n${question} ${path}\n\x1b]8;;${url}\x07link\x1b]8;;\x1b\\`,
      { cols: 80, styleAvailable: true, terminalId: 'terminal-private', paneId: 'pane-private' },
    );
    const sample = redactSurfaceDriftSample(
      { ...frame, coverage: '/fake/coverage' as TerminalSurfaceFrame['coverage'] },
      { ...reading, draftText: question, reason: token as SurfaceReading['reason'] },
      { ...claude, cliVersion: `2.1.332-${token}` },
    )!;
    const json = JSON.stringify(sample);
    for (const secret of [token, path, question, command, url, 'terminal-private', 'pane-private', 'legacyFocus', '/fake/coverage', '\\u001b']) {
      expect(json).not.toContain(secret);
    }
    expect(sample).toMatchObject({ coverage: 'gap', profileId: 'claude' });
    expect(sample.skeleton[0]?.cells.trimEnd()).toBe('┌─┐');
    expect(sample.skeleton[1]?.cells.slice(0, 7)).toBe('❯ WWLDS');
    expect(sample.skeleton[1]?.styles?.slice(0, 7)).toBe('0077777');
    expect(sample.skeleton[3]?.cells.trimEnd()).toBe('LLLL');
    expect(parseSurfaceDriftSample({ ...JSON.parse(json), extension: token })).toEqual(sample);
    expect(redactSurfaceDriftSample(frame, reading, { ...claude, profileId: path })).toBeUndefined();
    expect(redactSurfaceDriftSample(frame, reading, { backendId: token, profileId: token })).toBeUndefined();

    const originalCell = frame.grid.cell(0, 0)!;
    let coercions = 0;
    const spoofed = { length: 1, toString: () => coercions++ % 2 === 0 ? '→' : token } as unknown as string;
    const grid = { ...frame.grid, cell: () => ({ ...originalCell, char: spoofed }) };
    const spoofedSample = redactSurfaceDriftSample({ ...frame, grid }, reading, claude);
    expect(spoofedSample?.skeleton[0]?.cells).toBe('?'.repeat(frame.cols));
  });

  it('deduplicates equal layouts independently of screen text, version and timing', () => {
    const frame = (text: string) => surfaceFrameFromString(text, { cols: 80, styleAvailable: true });
    const meta = { backendId: 'cursor', profileId: 'cursor', cliVersion: '2026.12.02-5c6ebdc' };
    const first = redactSurfaceDriftSample(frame('❯ first/23'), reading, meta);
    const again = redactSurfaceDriftSample(
      { ...frame('❯ later/57'), coverage: 'continuous', quietMs: 10_000 },
      { ...reading, reason: 'status_activity' }, { ...meta, cliVersion: '2026.12.03-a13e571' },
    );
    const other = redactSurfaceDriftSample(frame('❯ ─────/57'), reading, meta);
    expect(first).toMatchObject({ cliVersion: meta.cliVersion, reason: 'focus_unknown' });
    expect(first?.id).toMatch(/^[a-f0-9]{64}$/);
    expect(again?.id).toBe(first?.id);
    expect(other?.id).not.toBe(first?.id);
  });
});
