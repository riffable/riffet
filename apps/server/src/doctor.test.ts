import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compatSignalChecks, satisfiesMinimum } from './doctor.js';
import { closeCompatSignals, configureCompatSignals, noteCliVersion, readCompatSignals, recordCompatSignal } from './compat-signals.js';
import { cliVersionStatus, versionAtLeast } from './backends/shared/cli-version.js';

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
});
