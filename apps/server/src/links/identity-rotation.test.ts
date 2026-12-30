import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLinkIdentity, loadLinkIdentity } from './identity.js';
import {
  createAnonymizedIdentity,
  createRotationStatement,
  persistRotatedIdentity,
  verifyRotationStatement,
} from './identity-rotation.js';

describe('identity rotation & anonymized certificates', () => {
  it('signs and verifies a valid rotation statement without re-pairing', () => {
    const oldId = createLinkIdentity('old-host');
    const newId = createAnonymizedIdentity('ed25519');
    const now = Date.now();
    const statement = createRotationStatement('server-1', oldId, newId, { nowMs: now });

    expect(verifyRotationStatement(statement, oldId.cert, 'server-1', { nowMs: now + 1_000 })).toEqual({ valid: true });
  });

  it('rejects forged signatures, wrong serverId, tampered cert, and expired statements', () => {
    const oldId = createLinkIdentity('old-host');
    const attackerId = createLinkIdentity('attacker');
    const newId = createAnonymizedIdentity('ed25519');
    const now = Date.now();

    const statement = createRotationStatement('server-1', oldId, newId, { nowMs: now, ttlMs: 60_000 });

    // Wrong serverId
    expect(verifyRotationStatement(statement, oldId.cert, 'server-2', { nowMs: now }).valid).toBe(false);
    // Signed by wrong old key
    const forged = createRotationStatement('server-1', attackerId, newId, { nowMs: now });
    expect(verifyRotationStatement(forged, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    // Tampered replacement certificate
    const otherNew = createAnonymizedIdentity('ed25519');
    expect(verifyRotationStatement({ ...statement, newCert: otherNew.cert }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    // Expired
    expect(verifyRotationStatement(statement, oldId.cert, 'server-1', { nowMs: now + 600_000 }).valid).toBe(false);
    // NaN / non-finite timestamps must never bypass validity checks
    expect(verifyRotationStatement({ ...statement, issuedAt: Number.NaN }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    expect(verifyRotationStatement({ ...statement, expiresAt: Number.NaN }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    expect(verifyRotationStatement({ ...statement, expiresAt: Number.POSITIVE_INFINITY }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    // Malformed non-string fields return invalid cleanly instead of throwing
    expect(verifyRotationStatement({ ...statement, oldFingerprint: null as unknown as string }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    expect(verifyRotationStatement({ ...statement, newFingerprint: 123 as unknown as string }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    expect(verifyRotationStatement({ ...statement, newCert: undefined as unknown as string }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
    expect(verifyRotationStatement({ ...statement, signature: {} as unknown as string }, oldId.cert, 'server-1', { nowMs: now }).valid).toBe(false);
  });

  it('validates certificate fingerprint before touching files in persistRotatedIdentity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-rot-prewrite-'));
    try {
      const initial = loadLinkIdentity(dir, 'initial-host');
      const keyBefore = readFileSync(join(dir, 'link-key.pem'), 'utf8');
      const certBefore = readFileSync(join(dir, 'link-cert.pem'), 'utf8');
      const next = createAnonymizedIdentity('ed25519');
      expect(() => persistRotatedIdentity(dir, 'link', { ...next, fingerprint: initial.fingerprint })).toThrow(/fingerprint mismatch/i);
      expect(readFileSync(join(dir, 'link-key.pem'), 'utf8')).toBe(keyBefore);
      expect(readFileSync(join(dir, 'link-cert.pem'), 'utf8')).toBe(certBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates anonymized certificates without exposing hostnames and persists rotated identities atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-rot-'));
    try {
      const initial = loadLinkIdentity(dir, 'secret-macbook-pro');
      const rotated = createAnonymizedIdentity('ed25519');
      expect(rotated.fingerprint).not.toBe(initial.fingerprint);
      expect(rotated.cert).not.toContain('secret-macbook-pro');

      persistRotatedIdentity(dir, 'link', rotated);
      const reloaded = loadLinkIdentity(dir, 'secret-macbook-pro');
      expect(reloaded.fingerprint).toBe(rotated.fingerprint);
      expect(readFileSync(join(dir, 'link-cert.pem'), 'utf8')).toBe(rotated.cert);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
