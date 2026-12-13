import { mkdtemp, readFile, readlink, realpath, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GROK_HOOK_EVENTS, GROK_KEY_ENV, grokConfigToml, grokContinuationKey, modelKeys, parseGrokProfile, prepareGrokHome, grokBaseUrl } from './config.js';
import { tomlString } from './toml.js';
import { GROK_DRAFT_CODEC, grokDraftOwnedPrefix, grokPasteMatches, inspectGrokSurface, readGrokScreen, idleScreen } from './screen.js';
import { matchesDraftCodec, surfaceFrameFromString } from '@riffet/plugin-api/kit';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const KEY = 'sk-test-secret-value';
const profile = (extra: Record<string, unknown> = {}) => parseGrokProfile({ executable: '/bin/echo', apiEndpoint: 'https://gateway.example', apiKey: KEY, ...extra });
const hook = { command: '/usr/bin/node', script: '/state/bridge/hook.cjs' };

describe('grok config.toml', () => {
  it('reads the key from the environment, never writes it, and registers hooks', () => {
    const { text, keys } = grokConfigToml({ profile: profile(), models: ['claude-opus-5-5'], hook });
    expect(text).not.toContain(KEY);
    expect(text).toContain(`env_key = "${GROK_KEY_ENV}"`);
    expect(text).toContain('base_url = "https://gateway.example/v1"');
    expect(text).toContain('api_backend = "messages"');
    expect(text).toContain('[compat.claude]\nhooks = false');
    for (const event of GROK_HOOK_EVENTS) expect(text).toContain(`[[hooks.${event}]]`);
    expect(text).toContain('args = ["/state/bridge/hook.cjs"]');
    expect(keys.get('claude-opus-5-5')).toBe('claude-opus-5-5');
  });

  it('uses the responses backend without Anthropic headers', () => {
    const { text } = grokConfigToml({ profile: profile({ apiProtocol: 'openai-responses' }), models: ['gpt-x'], hook });
    expect(text).toContain('api_backend = "responses"');
    expect(text).not.toContain('anthropic-version');
  });

  it('keeps model keys bare-safe and never a prefix of another', () => {
    const keys = modelKeys(['gpt-6', 'gpt-6.1-sol', 'a b/c', 'gpt-6']);
    const values = [...keys.values()];
    expect(values.every(key => /^[A-Za-z0-9_-]+$/.test(key))).toBe(true);
    for (const a of values) for (const b of values) if (a !== b) expect(b.startsWith(a)).toBe(false);
    expect(new Set(values).size).toBe(3);
  });

  it('escapes strings', () => {
    expect(tomlString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
  });

  it('normalises endpoints to carry /v1', () => {
    expect(grokBaseUrl('http://h:1')).toBe('http://h:1/v1');
    expect(grokBaseUrl('http://h:1/v1/')).toBe('http://h:1/v1');
  });

  it('accepts the default profile and refuses chat completions', () => {
    expect(() => parseGrokProfile({})).not.toThrow();
    expect(() => parseGrokProfile({ apiEndpoint: 'https://g.example', apiKey: KEY, apiProtocol: 'openai-completions' })).toThrow();
  });

  it('links the shared session data and writes the config atomically', async () => {
    const root = await mkdtemp(join(tmpdir(), 'grok-home-'));
    dirs.push(root);
    vi.stubEnv('HOME', join(root, 'user'));
    const prepared = await prepareGrokHome(join(root, 'state'), 'p1', { profile: profile(), models: ['m1'], hook });
    expect(prepared.unshared).toEqual([]);
    expect(await readlink(join(prepared.home, 'agent-host', 'sessions'))).toBe(join(root, 'user', '.grok', 'agent-host', 'sessions'));
    expect(await readFile(join(prepared.home, 'config.toml'), 'utf8')).toContain('[model.m1]');
    // A directory Grok already filled is reported, not replaced.
    const other = join(root, 'state', 'homes', 'p2', 'agent-host', 'sessions');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'x'), '1');
    expect((await prepareGrokHome(join(root, 'state'), 'p2', { profile: profile(), models: ['m1'], hook })).unshared).toEqual(['sessions']);
  });

  it('canonicalizes grokContinuationKey across symlinked HOME even before sessions dir exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'grok-key-link-'));
    dirs.push(root);
    const realHome = join(root, 'data00-home');
    const linkedHome = join(root, 'home-link');
    await mkdir(realHome, { recursive: true });
    await symlink(realHome, linkedHome);
    vi.stubEnv('HOME', linkedHome);
    expect(grokContinuationKey()).toBe(join(await realpath(realHome), '.grok', 'agent-host', 'sessions'));
  });
});

describe('grok screen', () => {
  const idle = '  ╭──╮\n  │ ❯                      │\n  ╰── claude-opus-5-5 ─╯\n\n  Shift+Tab:mode  │  Ctrl+x:shortcuts      [unified]';
  it('reads ready, busy and approval screens', async () => {
    expect(idleScreen(readGrokScreen(idle))).toBe(true);
    const busy = '   ⠹ Waiting for response… 1.4s   1.4s [stop]\n  │ ❯          │\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts';
    expect(readGrokScreen(busy)).toMatchObject({ ready: true, busy: true });
    expect(idleScreen(readGrokScreen(busy))).toBe(false);
    expect(readGrokScreen(`┃  ›  Allow Edit to a.txt?\n${idle}`).approval).toBe(true);
    expect(readGrokScreen(idle.replace('❯  ', '❯ hello')).draft).toBe('hello');
    const narrow = await readFile(new URL('./fixtures/screens/2.0.15/pasted-composer.txt', import.meta.url), 'utf8');
    expect(readGrokScreen(narrow).ready).toBe(true);
    expect(idleScreen(readGrokScreen(narrow))).toBe(false);
    const frame = surfaceFrameFromString(narrow, { styleAvailable: false });
    const surface = inspectGrokSurface(frame);
    expect(surface.reading.keyboard).toBe('main_composer');
    expect(surface.reading.draft).toBe('foreignDraft');
    // Scrollbar glyphs (`▃`, `█`) are excluded from the input zone.
    expect(surface.reading.draftText).not.toContain('█');
    expect(surface.reading.draftText).not.toContain('▃');
    const longText = `PREFIX ${surface.reading.draftText!.replace(/\n/g, '')}`;
    expect(grokPasteMatches(surface, longText)).toBe(true);
    expect(grokPasteMatches(surface, `${longText} EXTRA`)).toBe(false);
    expect(grokDraftOwnedPrefix(surface, 'unrelated foreign draft')).toBe(false);
    const retrying = inspectGrokSurface(surfaceFrameFromString(`  Connection failed | Retrying (attempt 3)\n${idle}`, { styleAvailable: false }));
    expect(retrying.retrying).toBe(true);
    expect(retrying.state.busy).toBe(true);
    // Transcript prose above the status band must not falsely mark an idle screen busy, queued, or retrying.
    const prose = [
      '  Assistant mentioned Ctrl+c:cancel and spinner [stop]',
      '  Connection failed | Retrying (attempt 1)',
      '  ▾ Queued 1',
      '  spacer 1',
      '  spacer 2',
      '  spacer 3',
      '  spacer 4',
      idle,
    ].join('\n');
    expect(inspectGrokSurface(surfaceFrameFromString(prose, { styleAvailable: false }))).toMatchObject({
      retrying: false,
      state: { ready: true, busy: false, queued: false },
    });
    // Without a composer (booting/retrying), tail status/retry banners still report busy.
    const bootingRetry = inspectGrokSurface(surfaceFrameFromString('  Connection failed | Retrying (attempt 2)', { styleAvailable: false }));
    expect(bootingRetry).toMatchObject({ retrying: true, state: { ready: false, busy: true } });
    const kbChip = await readFile(new URL('./fixtures/screens/2.0.15/pasted-32kb.txt', import.meta.url), 'utf8');
    const kbSurface = inspectGrokSurface(surfaceFrameFromString(kbChip, { styleAvailable: false }));
    expect(grokPasteMatches(kbSurface, 'x'.repeat(32_399))).toBe(true);
    expect(grokPasteMatches(kbSurface, 'x'.repeat(500))).toBe(false);
    // GROK_DRAFT_CODEC integrates the same chip, scrolled suffix, and owned-prefix checks into matchesDraftCodec.
    const kbFrame = surfaceFrameFromString(kbChip, { styleAvailable: false });
    expect(matchesDraftCodec(kbFrame, kbSurface.reading, 'x'.repeat(32_399), GROK_DRAFT_CODEC)).toBe(true);
    expect(matchesDraftCodec(kbFrame, kbSurface.reading, 'x'.repeat(500), GROK_DRAFT_CODEC)).toBe(false);
    expect(matchesDraftCodec(frame, surface.reading, longText, GROK_DRAFT_CODEC)).toBe(true);
    expect(matchesDraftCodec(frame, surface.reading, `${longText} EXTRA`, GROK_DRAFT_CODEC)).toBe(false);
    expect(GROK_DRAFT_CODEC.isOwnedPrefix?.(surface.reading.draftText ?? '', 'unrelated foreign draft', frame, surface.reading)).toBe(false);
  });

  it('isolates live composer and overlays from poisoned transcript prose', () => {
    const poisonedIdle = [
      '  Discussion of Grok startup:',
      '  Do you trust the contents of this directory?',
      '  ┃  ›  Allow Edit to src/screen.ts?',
      '  Normal assistant prose separates that quote from the composer below.',
      '',
      idle,
    ].join('\n');
    const safe = inspectGrokSurface(surfaceFrameFromString(poisonedIdle, { styleAvailable: false }));
    expect(safe.reading.keyboard).toBe('main_composer');
    expect(safe.reading.overlayTag).toBeUndefined();
    expect(safe.state).toMatchObject({ ready: true, approval: false, trust: false, busy: false });

    // A historical `┃  ›` quote separated by more than 2 blank rows above the composer never triggers approval.
    const distantQuote = inspectGrokSurface(surfaceFrameFromString(`┃  › Allow Edit?\n\n\n\n${idle}`, { styleAvailable: false }));
    expect(distantQuote.reading.keyboard).toBe('main_composer');
    expect(distantQuote.reading.overlayTag).toBeUndefined();
    expect(distantQuote.state).toMatchObject({ ready: true, approval: false, trust: false });

    // A genuine contiguous multi-line approval card directly above the composer still locks as dialog.
    const realApproval = [
      '  ┃  ›  Allow Edit to a.txt?',
      '  ┃  1. Allow once',
      '  ┃  2. Reject',
      '',
      idle,
    ].join('\n');
    const blocked = inspectGrokSurface(surfaceFrameFromString(realApproval, { styleAvailable: false }));
    expect(blocked.reading.keyboard).toBe('dialog');
    expect(blocked.reading.overlayTag).toBe('approval');
    expect(blocked.state).toMatchObject({ ready: false, approval: true, trust: false });

    // Folder trust dialog replaces the composer entirely.
    const trustDialog = [
      '  Do you trust the contents of this directory?',
      '  1. Yes, proceed',
      '  2. No, exit',
    ].join('\n');
    const trust = inspectGrokSurface(surfaceFrameFromString(trustDialog, { styleAvailable: false }));
    expect(trust.reading.keyboard).toBe('dialog');
    expect(trust.reading.overlayTag).toBe('trust');
    expect(trust.state).toMatchObject({ ready: false, approval: false, trust: true });

    // Quoted composer + footer buried above non-empty transcript lines is not a live composer.
    const buriedComposer = [
      idle,
      '  Subsequent output after a quoted screenshot',
    ].join('\n');
    const buried = inspectGrokSurface(surfaceFrameFromString(buriedComposer, { styleAvailable: false }));
    expect(buried.reading.reason).toBe('missing_composer');
    expect(buried.reading.overlayTag).toBeUndefined();
    expect(buried.state.ready).toBe(false);
  });
});
