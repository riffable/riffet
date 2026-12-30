import { createHash, createPrivateKey, randomBytes, sign, verify, X509Certificate } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { certificateFingerprint, createIdentity, type IdentityAlgorithm, type LinkIdentity } from './identity.js';

/**
 * Signed key-rotation statements for server links (docs/TRANSPORT-SECURITY.md §2, docs/RIFFET-SSH-V2.md Track 4).
 * A server proves continuity from its pinned old key to a freshly generated replacement certificate without asking
 * the user to re-pair any peer or device.
 */
export interface IdentityRotationStatement {
  version: 1;
  serverId: string;
  oldFingerprint: string;
  newCert: string;
  newFingerprint: string;
  issuedAt: number;
  expiresAt: number;
  /** base64url Ed25519 signature by the old private key over the canonical payload. */
  signature: string;
}

const DEFAULT_ROTATION_TTL_MS = 7 * 24 * 3600_000;

function canonicalPayload(input: {
  serverId: string;
  oldFingerprint: string;
  newFingerprint: string;
  issuedAt: number;
  expiresAt: number;
}): Buffer {
  const norm = (fp: string) => fp.replace(/[^0-9a-f]/gi, '').toUpperCase();
  return Buffer.from(
    `riffet-identity-rotate:v1\n${input.serverId}\n${norm(input.oldFingerprint)}\n${norm(input.newFingerprint)}\n${input.issuedAt}\n${input.expiresAt}`,
    'utf8',
  );
}

/** Creates a signed rotation statement linking `oldIdentity` to `newIdentity`. */
export function createRotationStatement(
  serverId: string,
  oldIdentity: Pick<LinkIdentity, 'key' | 'cert' | 'fingerprint'>,
  newIdentity: Pick<LinkIdentity, 'cert' | 'fingerprint'>,
  options?: { nowMs?: number; ttlMs?: number },
): IdentityRotationStatement {
  const issuedAt = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_ROTATION_TTL_MS;
  const expiresAt = issuedAt + ttlMs;
  const oldKey = createPrivateKey(oldIdentity.key);
  const payload = canonicalPayload({
    serverId,
    oldFingerprint: oldIdentity.fingerprint,
    newFingerprint: newIdentity.fingerprint,
    issuedAt,
    expiresAt,
  });
  const algorithm = oldKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  const signature = sign(algorithm, payload, oldKey).toString('base64url');
  return {
    version: 1,
    serverId,
    oldFingerprint: oldIdentity.fingerprint,
    newCert: newIdentity.cert,
    newFingerprint: newIdentity.fingerprint,
    issuedAt,
    expiresAt,
    signature,
  };
}

export interface RotationVerifyResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verifies that `statement` was genuinely signed by the public key inside `pinnedOldCert`,
 * matches `expectedServerId` and `expectedOldFingerprint`, and is within its validity window.
 */
export function verifyRotationStatement(
  statement: IdentityRotationStatement,
  pinnedOldCert: string,
  expectedServerId: string,
  options?: { nowMs?: number; maxClockSkewMs?: number },
): RotationVerifyResult {
  if (!statement || typeof statement !== 'object') return { valid: false, reason: 'Malformed rotation statement' };
  if (statement.version !== 1) return { valid: false, reason: 'Unsupported rotation statement version' };
  if (statement.serverId !== expectedServerId) return { valid: false, reason: 'Server ID mismatch' };
  if (
    typeof statement.oldFingerprint !== 'string'
    || typeof statement.newFingerprint !== 'string'
    || typeof statement.newCert !== 'string'
    || typeof statement.signature !== 'string'
  ) {
    return { valid: false, reason: 'Malformed fields in rotation statement' };
  }
  if (!Number.isFinite(statement.issuedAt) || !Number.isFinite(statement.expiresAt)) {
    return { valid: false, reason: 'Invalid rotation statement timestamps' };
  }

  const norm = (fp: string) => fp.replace(/[^0-9a-f]/gi, '').toUpperCase();
  let oldCertObj: X509Certificate;
  let newCertObj: X509Certificate;
  try {
    oldCertObj = new X509Certificate(pinnedOldCert);
    newCertObj = new X509Certificate(statement.newCert);
  } catch {
    return { valid: false, reason: 'Malformed certificate in rotation statement' };
  }

  if (norm(oldCertObj.fingerprint256) !== norm(statement.oldFingerprint)) {
    return { valid: false, reason: 'Old certificate fingerprint mismatch' };
  }
  if (norm(newCertObj.fingerprint256) !== norm(statement.newFingerprint)) {
    return { valid: false, reason: 'New certificate fingerprint does not match certificate body' };
  }
  if (norm(statement.oldFingerprint) === norm(statement.newFingerprint)) {
    return { valid: false, reason: 'Replacement certificate must differ from old certificate' };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const skewMs = options?.maxClockSkewMs ?? 5 * 60_000;
  if (statement.issuedAt > nowMs + skewMs) return { valid: false, reason: 'Rotation statement issued in the future' };
  if (statement.expiresAt <= nowMs - skewMs) return { valid: false, reason: 'Rotation statement expired' };
  if (statement.expiresAt <= statement.issuedAt) return { valid: false, reason: 'Invalid rotation statement validity window' };

  const payload = canonicalPayload({
    serverId: statement.serverId,
    oldFingerprint: oldCertObj.fingerprint256,
    newFingerprint: newCertObj.fingerprint256,
    issuedAt: statement.issuedAt,
    expiresAt: statement.expiresAt,
  });

  const oldPublicKey = oldCertObj.publicKey;
  const algorithm = oldPublicKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(statement.signature, 'base64url');
  } catch {
    return { valid: false, reason: 'Invalid signature encoding' };
  }

  const ok = verify(algorithm, payload, oldPublicKey, sigBytes);
  return ok ? { valid: true } : { valid: false, reason: 'Invalid rotation signature' };
}

/**
 * Generates an anonymized replacement identity whose CN carries an opaque random label rather than
 * a human-readable machine name, reducing passive certificate metadata fingerprinting.
 */
export function createAnonymizedIdentity(algorithm: IdentityAlgorithm = 'ed25519', now = new Date()): LinkIdentity {
  const opaqueLabel = createHash('sha256').update(randomBytes(32)).digest('hex').slice(0, 16);
  return createIdentity(opaqueLabel, algorithm, now);
}

/** Atomically persists a rotated identity under `<stateDir>/<prefix>-{key,cert}.pem` (0600). */
export function persistRotatedIdentity(stateDir: string, prefix: string, next: LinkIdentity): void {
  // Validate the computed fingerprint before writing files so a mismatch never overwrites the existing identity.
  if (certificateFingerprint(next.cert) !== next.fingerprint) {
    throw new Error('Rotated certificate fingerprint mismatch');
  }
  const keyPath = join(stateDir, `${prefix}-key.pem`);
  const certPath = join(stateDir, `${prefix}-cert.pem`);
  for (const [path, text] of [[keyPath, next.key], [certPath, next.cert]] as const) {
    const tmpPath = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmpPath, text, { mode: 0o600 });
    renameSync(tmpPath, path);
  }
}
