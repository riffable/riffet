import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { surfaceFrameFromString, type SurfaceReading } from '@riffet/plugin-api/kit';
import { SERVER_BUDGET, TERMINAL_BUDGET } from '../../../packages/contracts/src/index.js';
import { compatSignalChecks, evaluateMuxDaemonsCheck, evaluateTaskHostsCheck, runtimeProcessCheck, runtimeProseCheck, runtimeTerminalChecks, satisfiesMinimum, type DoctorMachineReport } from './doctor.js';
import { parseMuxBuildHash } from './terminal/mux-bin.js';
import { closeCompatSignals, configureCompatSignals, noteCliVersion, readCompatSignals, recordCompatSignal, recordSurfaceUnknown } from './compat-signals.js';
import { cliVersionStatus, versionAtLeast } from './backends/shared/cli-version.js';
import { isSuspectComposerDraft, readSurfaceDriftSamples, summarizeSurfaceDriftSamples } from './surface-drift.js';

describe('doctor', () => {
  it('reports persisted Glasspane drift counts against the CLI version that recorded them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-doctor-'));
    configureCompatSignals(dir);
    try {
      noteCliVersion('claude', '2.1.332', false);
      recordCompatSignal('claude', 'surface-unknown');
      recordCompatSignal('claude', 'surface-unknown');
      recordCompatSignal('claude', 'reconfigure-blocked');
      recordCompatSignal('claude', 'receipt-orphan', '2.1.333');
      closeCompatSignals(dir);

      expect(readCompatSignals(dir)).toEqual(expect.arrayContaining([
        expect.objectContaining({ backendId: 'claude', cliVersion: '2.1.332', kind: 'surface-unknown', count: 2 }),
        expect.objectContaining({ backendId: 'claude', cliVersion: '2.1.332', kind: 'reconfigure-blocked', count: 1 }),
        expect.objectContaining({ backendId: 'claude', cliVersion: '2.1.333', kind: 'receipt-orphan', count: 1 }),
      ]));
      const [check] = compatSignalChecks(dir);
      expect(check).toMatchObject({ id: 'compat:claude', label: 'Claude Code compatibility', status: 'warn' });
      const versionDetails = check!.detail.split('. ');
      expect(versionDetails.find(detail => detail.endsWith('on 2.1.332'))).toContain('2 operations blocked by an unknown terminal surface');
      expect(versionDetails.find(detail => detail.endsWith('on 2.1.332'))).toContain('1 blocked settings change');
      expect(versionDetails).toContain('1 unmatched input receipt on 2.1.333');
    } finally {
      closeCompatSignals(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const reading: SurfaceReading = {
    zones: {}, keyboard: 'unknown', foreground: 'unknown', background: 'unknown',
    draft: 'unknown', reason: 'missing_composer', escalationReady: true,
  };
  const meta = { backendId: 'cursor', profileId: 'cursor' };

  it('retains one private structural sample for repeated layouts and reports only its ID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-doctor-'));
    const diagnostics = join(dir, 'diagnostics');
    const file = join(diagnostics, 'surface-drift.json');
    configureCompatSignals(dir);
    try {
      noteCliVersion('cursor', '2026.12.02-5c6ebdc', false);
      const privateText = ['secret-token-X190', '/home/local/private.txt', 'Draft please fix this', 'https://private.example/session'];
      const frame = surfaceFrameFromString(
        `${privateText.slice(0, 3).join('\n')}\n\x1b]8;;${privateText[3]}\x07text\x1b]8;;\x07`,
        { styleAvailable: true },
      );
      recordCompatSignal('cursor', 'surface-unknown');
      recordSurfaceUnknown(frame, { ...reading, draftText: privateText[2] }, meta, true);
      recordSurfaceUnknown({ ...frame, quietMs: 14_000, outputRevision: 8 }, reading, meta);
      closeCompatSignals(dir);

      const samples = readSurfaceDriftSamples(dir);
      expect(samples).toHaveLength(1);
      const sample = samples[0]!.sample;
      expect(sample).toMatchObject({ cliVersion: '2026.12.02-5c6ebdc', reason: 'missing_composer' });
      expect(readCompatSignals(dir)).toEqual([expect.objectContaining({ kind: 'surface-unknown', count: 2, cliVersion: sample.cliVersion })]);
      const checks = compatSignalChecks(dir);
      expect(checks.find(check => check.id === 'surface-drift')?.detail).toContain(`1 local structural sample in the last ${SERVER_BUDGET.compatSignalDays} days (${sample.id.slice(0, 12)})`);
      expect(checks.find(check => check.id === 'surface-drift')?.detail).toContain('cursor 2026.12.02-5c6ebdc missing_composer ×1');
      expect(summarizeSurfaceDriftSamples(dir)).toEqual([
        expect.objectContaining({ backendId: 'cursor', cliVersion: '2026.12.02-5c6ebdc', reason: 'missing_composer', count: 1 }),
      ]);
      const composerZone = { left: 0, right: 40, top: 0, bottom: 3, input: { left: 2, right: 40, top: 1, bottom: 2 } };
      const foreignAtStart: SurfaceReading = { keyboard: 'main_composer', foreground: 'ready', background: 'none', draft: 'foreignDraft', escalationReady: false, zones: { composer: composerZone } };
      expect(isSuspectComposerDraft(surfaceFrameFromString('─\n❯ ghost\n─', { styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 1 }), foreignAtStart)).toBe(true);
      expect(isSuspectComposerDraft(surfaceFrameFromString('─\n❯ typed\n─', { styleAvailable: true, cursorVisible: true, cursorX: 7, cursorY: 1 }), foreignAtStart)).toBe(false);
      for (const output of [readFileSync(file, 'utf8'), JSON.stringify(checks)]) {
        for (const text of privateText) expect(output).not.toContain(text);
      }
      expect(statSync(diagnostics).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const expired = Date.now() + (SERVER_BUDGET.compatSignalDays + 1) * 24 * 60 * 60 * 1000;
      expect(readSurfaceDriftSamples(dir, expired)).toEqual([]);
      chmodSync(file, 0o644);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expired);
      try {
        configureCompatSignals(dir);
        expect(JSON.parse(readFileSync(file, 'utf8')).samples).toEqual([]);
        expect(statSync(file).mode & 0o777).toBe(0o600);
      } finally { clock.mockRestore(); }
    } finally {
      closeCompatSignals(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps the private structural sample store by count and bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-doctor-'));
    configureCompatSignals(dir);
    try {
      const frame = surfaceFrameFromString('─', { cols: 120, styleAvailable: true });
      for (let cursorX = 0; cursorX < 17; cursorX++) recordSurfaceUnknown({ ...frame, cursorX }, reading, meta);
      const small = readSurfaceDriftSamples(dir);
      expect(small).toHaveLength(16);
      expect(small[0]?.sample.cursorX).toBe(16);
      expect(small.at(-1)?.sample.cursorX).toBe(1);

      const largeFrame = surfaceFrameFromString(Array(100).fill('─'.repeat(300)).join('\n'), { styleAvailable: true });
      for (let cursorX = 0; cursorX < 17; cursorX++) recordSurfaceUnknown({ ...largeFrame, cursorX }, reading, meta);
      const large = readSurfaceDriftSamples(dir);
      expect(large.length).toBeGreaterThan(0);
      expect(large.length).toBeLessThan(16);
      expect(large[0]?.sample.skeleton).toHaveLength(20);
      expect(large[0]?.sample.skeleton[0]?.cells).toHaveLength(120);
      expect(large.every(sample => Buffer.byteLength(JSON.stringify(sample)) <= 12 * 1024)).toBe(true);
      expect(statSync(join(dir, 'diagnostics', 'surface-drift.json')).size).toBeLessThanOrEqual(64 * 1024);
    } finally {
      closeCompatSignals(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compares a Node version against a >= engines range', () => {
    expect(satisfiesMinimum('v24.19.0', '>=24.19.0')).toBe(true);
    expect(satisfiesMinimum('v24.20.1', '>=24.19.0')).toBe(true);
    expect(satisfiesMinimum('v25.0.0', '>=24.19.0')).toBe(true);
    expect(satisfiesMinimum('v24.18.9', '>=24.19.0')).toBe(false);
    expect(satisfiesMinimum('v22.0.0', '>=24.19.0')).toBe(false);
    expect(satisfiesMinimum('v24.19.0', '^24')).toBeUndefined();
  });

  it('rates a CLI version against its range, ordering prereleases and ignoring build ids', () => {
    const dsh = { minimum: '0.2.0-rc.2', testedThrough: '0.2.1-rc.2' };
    expect(cliVersionStatus(dsh, 'dsh 0.2.0-rc.1')).toBe('too-old');
    expect(cliVersionStatus(dsh, 'v0.2.0-rc.10')).toBe('supported');
    expect(cliVersionStatus(dsh, '0.2.1-rc.2+build.5')).toBe('supported');
    expect(cliVersionStatus(dsh, '0.2.1')).toBe('untested');
    expect(cliVersionStatus(dsh, 'installation: npm')).toBe('unknown');
    expect(cliVersionStatus({ testedThrough: '2.1.302' }, '2.1.302 (Claude Code)')).toBe('supported');
    expect(cliVersionStatus({ testedThrough: '0.210.1' }, 'traecli 0.211.0\ninstallation: npm')).toBe('untested');
    // Cursor's hyphen suffix is a commit, not a prerelease.
    expect(versionAtLeast('2026.10.01-e373342', '2026.10.01')).toBe(true);
    expect(cliVersionStatus({ testedThrough: '2026.10.01' }, '2026.10.02-a1b2c3d')).toBe('untested');
  });

  it('checks riffet-mux availability and staleness in Runtime checks', () => {
    const base: DoctorMachineReport = {
      mux: true,
      tailscale: { present: false, message: 'not found' },
      warnings: [],
      checkedAt: '2026-12-10T00:00:00.000Z',
    };

    const muxActive = runtimeTerminalChecks({
      machine: { ...base, mux: true, muxInfo: { status: 'ok', version: '0.1.0', bundled: true } },
    });
    expect(muxActive).toHaveLength(1);
    expect(muxActive.find(check => check.id === 'mux')).toMatchObject({ status: 'ok', detail: '0.1.0 · bundled' });

    const staleMux = runtimeTerminalChecks({
      machine: {
        ...base,
        mux: true,
        muxInfo: { status: 'ok', version: '0.1.0', origin: 'source', stale: true },
      },
      sourceCheckout: true,
    });
    expect(staleMux.find(check => check.id === 'mux')).toMatchObject({
      status: 'warn',
      fix: 'Run `pnpm build:mux` to rebuild riffet-mux from the updated source.',
    });

    const missingInCheckout = runtimeTerminalChecks({
      machine: { ...base, mux: false, muxInfo: { status: 'missing', reason: 'riffet-mux binary not found' } },
      sourceCheckout: true,
    });
    expect(missingInCheckout.find(check => check.id === 'mux')).toMatchObject({
      status: 'fail',
      fix: 'Run `pnpm build:mux` to build or download riffet-mux, or set RIFFET_MUX.',
    });

    const missingPackaged = runtimeTerminalChecks({
      machine: { ...base, mux: false, muxInfo: { status: 'missing', reason: 'riffet-mux binary not found' } },
      sourceCheckout: false,
    });
    expect(missingPackaged.find(check => check.id === 'mux')).toMatchObject({
      status: 'fail',
      fix: 'Reinstall Riffet with bundled riffet-mux binaries, or set RIFFET_MUX.',
    });
  });

  it('reports ok, stale, missing task host, and unavailable native queries in runtimeProcessCheck', () => {
    const okLinux = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: false, origin: 'source' },
      platform: 'linux',
    });
    expect(okLinux).toEqual({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'ok',
      detail: 'native queries available, task host installed, pidfd control, source',
    });

    const okDarwin = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: false },
      platform: 'darwin',
    });
    expect(okDarwin).toEqual({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'ok',
      detail: 'native queries available, task host installed, audit token control',
    });

    const stale = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: true, origin: 'source' },
      platform: 'linux',
    });
    expect(stale).toMatchObject({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      fix: 'Run pnpm build:process to rebuild riffet-process from the updated source.',
    });
    expect(stale.detail).toContain('stale: crates/riffet-process/ changed since this binary was built');

    const missingTaskHost = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: false, canTerminate: true, stale: false },
      platform: 'linux',
    });
    expect(missingTaskHost).toMatchObject({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      fix: 'Reinstall Riffet or run pnpm build:process in a source checkout.',
    });
    expect(missingTaskHost.detail).toContain('task host missing');

    const unavailable = runtimeProcessCheck({
      processReady: false,
      info: { nativeAvailable: false, taskHostInstalled: true, canTerminate: false, stale: false },
      platform: 'linux',
    });
    expect(unavailable).toMatchObject({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
      fix: 'Reinstall Riffet or run pnpm build:process in a source checkout.',
    });
    expect(unavailable.detail).toContain('native queries unavailable');
    expect(unavailable.detail).toContain('host control only');
  });

  it('parses riffet-mux build hashes from version output and classifies running daemons by RSS and drift', () => {
    const hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    expect(parseMuxBuildHash(`riffet-mux 0.1.0 (libghostty-vt 1.0.2, build ${hash.toUpperCase()})`)).toBe(hash);
    expect(parseMuxBuildHash('riffet-mux 0.1.0 (libghostty-vt 1.0.2)')).toBeUndefined();
    expect(parseMuxBuildHash('riffet-mux 0.1.0 (build short)')).toBeUndefined();

    const MIB = 1024 * 1024;
    expect(evaluateMuxDaemonsCheck([], hash)).toBeUndefined();

    const healthy = evaluateMuxDaemonsCheck([
      { pid: 101, rssBytes: 8 * MIB, buildHash: hash, statusAnswered: true },
      { pid: 102, rssBytes: 16 * MIB, buildHash: hash, statusAnswered: true },
    ], hash);
    expect(healthy).toEqual({
      id: 'mux:daemons',
      label: 'riffet-mux daemons',
      status: 'ok',
      detail: '2 running · total 24 MiB RSS',
    });

    const stale = evaluateMuxDaemonsCheck([
      { pid: 101, rssBytes: 10 * MIB, buildHash: hash, statusAnswered: true },
      { pid: 102, rssBytes: 10 * MIB, statusAnswered: true },
    ], hash);
    expect(stale).toMatchObject({ id: 'mux:daemons', status: 'warn' });
    expect(stale?.detail).toContain('1 on an older binary (pid 102)');
    expect(stale?.fix).toBeTruthy();

    const warnRss = evaluateMuxDaemonsCheck([
      { pid: 201, rssBytes: TERMINAL_BUDGET.muxRssWarnBytes, buildHash: hash, statusAnswered: true },
    ], hash);
    expect(warnRss).toMatchObject({ id: 'mux:daemons', status: 'warn' });
    expect(warnRss?.detail).toContain('1 high RSS (pid 201 256 MiB)');

    const critRss = evaluateMuxDaemonsCheck([
      { pid: 301, rssBytes: TERMINAL_BUDGET.muxRssCriticalBytes + 64 * MIB, buildHash: hash, statusAnswered: true },
    ], hash);
    expect(critRss).toMatchObject({ id: 'mux:daemons', status: 'fail' });
    expect(critRss?.detail).toContain('1 critical (pid 301 1088 MiB)');
  });

  it('warns in runtimeProcessCheck when addon and task-host build hashes differ', () => {
    const hashA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const hashB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const matched = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: false, buildHash: hashA },
      taskHostBuildHash: hashA.toUpperCase(),
      platform: 'linux',
    });
    expect(matched.status).toBe('ok');

    const onlyAddon = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: false, buildHash: hashA },
      platform: 'linux',
    });
    expect(onlyAddon.status).toBe('ok');

    const mismatched = runtimeProcessCheck({
      processReady: true,
      info: { nativeAvailable: true, taskHostInstalled: true, canTerminate: true, stale: false, buildHash: hashA },
      taskHostBuildHash: hashB,
      platform: 'linux',
    });
    expect(mismatched).toMatchObject({
      id: 'riffet-process',
      label: 'riffet-process',
      status: 'warn',
    });
    expect(mismatched.detail).toContain('build hash mismatch');
    expect(mismatched.fix).toBeTruthy();
  });

  it('summarizes running riffet-task hosts in evaluateTaskHostsCheck', () => {
    const MIB = 1024 * 1024;
    expect(evaluateTaskHostsCheck([])).toBeUndefined();

    expect(evaluateTaskHostsCheck([
      { pid: 701, taskId: 'task-1', rssBytes: 4 * MIB, treeMode: false },
      { pid: 702, taskId: 'task-2', rssBytes: 6 * MIB, treeMode: false },
    ])).toEqual({
      id: 'process:task-hosts',
      label: 'riffet-task hosts',
      status: 'ok',
      detail: '2 running · total 10 MiB RSS',
    });

    expect(evaluateTaskHostsCheck([
      { pid: 701, taskId: 'task-1', rssBytes: 4 * MIB, treeMode: true },
      { pid: 702, taskId: 'task-2', rssBytes: 8 * MIB, treeMode: false },
    ])).toEqual({
      id: 'process:task-hosts',
      label: 'riffet-task hosts',
      status: 'ok',
      detail: '2 running · total 12 MiB RSS · 1 tree-scoped',
    });
  });

  it('reports live ok status plus stale, mismatch, load failure, and missing states in runtimeProseCheck', () => {
    const live = runtimeProseCheck();
    expect(live).toMatchObject({
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'ok',
    });
    expect(live.detail).toContain('native addon available');
    expect(live.detail).toMatch(/build [0-9a-f]{12}/);

    const hashA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const hashB = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

    expect(runtimeProseCheck({
      info: { nativeAvailable: true, addonInstalled: true, stale: false, origin: 'source', buildHash: hashA, metaSourceHash: hashA },
    })).toEqual({
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'ok',
      detail: 'native addon available, build 0123456789ab, source',
    });

    const stale = runtimeProseCheck({
      info: { nativeAvailable: true, addonInstalled: true, stale: true, origin: 'source', buildHash: hashA },
    });
    expect(stale).toMatchObject({
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'warn',
      fix: 'Run `node scripts/build-prose.mjs` to rebuild riffet-prose from the updated source.',
    });
    expect(stale.detail).toContain('stale: crates/riffet-prose/ changed since this binary was built');

    const mismatch = runtimeProseCheck({
      info: { nativeAvailable: true, addonInstalled: true, stale: false, buildHash: hashA, metaSourceHash: hashB },
    });
    expect(mismatch).toMatchObject({
      id: 'riffet-prose',
      label: 'riffet-prose',
      status: 'warn',
    });
    expect(mismatch.detail).toContain('build hash mismatch: addon 0123456789ab vs meta fedcba987654');
    expect(mismatch.fix).toContain('build-prose.mjs --force');

    const failedLoad = runtimeProseCheck({
      info: { nativeAvailable: false, addonInstalled: true, stale: false },
    });
    expect(failedLoad).toMatchObject({ id: 'riffet-prose', status: 'warn' });
    expect(failedLoad.detail).toContain('native addon failed to load');

    const missing = runtimeProseCheck({
      info: { nativeAvailable: false, addonInstalled: false, stale: false },
    });
    expect(missing).toMatchObject({ id: 'riffet-prose', status: 'warn' });
    expect(missing.detail).toContain('native addon missing');
    expect(missing.fix).toContain('build-prose.mjs');
  });
});
