import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { LinkGateMode } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

export interface LinkGateInviteInfo {
  mode: LinkGateMode;
  endpoint: string;
  staticPub: string;
  relaySlot?: number;
}

/**
 * A link string (docs/SERVER-LINKS.md §7): `riffet-link:v1:<base64url JSON>`. It carries the inviter's address and
 * certificate fingerprint, so the joiner pins the inviter from its first connection, and a one-time key that never
 * crosses the network: the joiner proves it holds the key with an HMAC over both fingerprints.
 */
export interface LinkInvite {
  /** Where the joiner dials, for the `direct` transport. Empty when only SSH or gate can reach the inviter. */
  url: string;
  serverId: string;
  name: string;
  fingerprint: string;
  inviteId: string;
  /** base64url of 32 random bytes. */
  key: string;
  expiresAt: number;
  /** Optional `riffet-gate` Noise_IKpsk2 endpoint advertised by the inviter (ignored by older peers). */
  gate?: LinkGateInviteInfo;
}

const PREFIX = 'riffet-link:v1:';
const GATE_MODES = new Set<LinkGateMode>(['udp', 'stealth', 'relay']);

function parseGateInvite(raw: unknown): LinkGateInviteInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<LinkGateInviteInfo>;
  if (typeof candidate.mode !== 'string' || !GATE_MODES.has(candidate.mode as LinkGateMode)) return undefined;
  if (typeof candidate.endpoint !== 'string' || !candidate.endpoint.trim()) return undefined;
  if (typeof candidate.staticPub !== 'string' || !candidate.staticPub.trim()) return undefined;
  const relaySlot = typeof candidate.relaySlot === 'number' && Number.isSafeInteger(candidate.relaySlot) && candidate.relaySlot >= 0
    ? candidate.relaySlot
    : undefined;
  return {
    mode: candidate.mode as LinkGateMode,
    endpoint: candidate.endpoint.trim(),
    staticPub: candidate.staticPub.trim(),
    ...(relaySlot !== undefined ? { relaySlot } : {}),
  };
}

export function encodeInvite(invite: LinkInvite): string {
  return PREFIX + Buffer.from(JSON.stringify(invite)).toString('base64url');
}

export function decodeInvite(text: string): LinkInvite {
  const value = text.trim();
  if (!value.startsWith(PREFIX)) throw new AppError('INVALID_LINK', 'This is not a Riffet link string', 400);
  let parsed: Partial<LinkInvite>;
  try { parsed = JSON.parse(Buffer.from(value.slice(PREFIX.length), 'base64url').toString('utf8')) as Partial<LinkInvite>; }
  catch { throw new AppError('INVALID_LINK', 'The link string is damaged; copy it again', 400); }
  const { url, serverId, name, fingerprint, inviteId, key, expiresAt } = parsed;
  if (typeof url !== 'string' || typeof serverId !== 'string' || typeof name !== 'string' || typeof fingerprint !== 'string'
    || typeof inviteId !== 'string' || typeof key !== 'string' || typeof expiresAt !== 'number') {
    throw new AppError('INVALID_LINK', 'The link string is damaged; copy it again', 400);
  }
  if (expiresAt <= Date.now()) throw new AppError('LINK_EXPIRED', 'The link string has expired; make a new one', 400);
  const gate = parseGateInvite(parsed.gate);
  return { url, serverId, name, fingerprint, inviteId, key, expiresAt, ...(gate ? { gate } : {}) };
}

export function newInviteSecret(): { inviteId: string; key: string } {
  return { inviteId: randomBytes(12).toString('base64url'), key: randomBytes(32).toString('base64url') };
}

/** What the joiner sends: an HMAC under the invite key over the invite and both certificate fingerprints. */
export function inviteProof(key: string, inviteId: string, inviterFingerprint: string, joinerFingerprint: string): string {
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update(`riffet-link-join\n${inviteId}\n${normal(inviterFingerprint)}\n${normal(joinerFingerprint)}`)
    .digest('base64url');
}

export function proofMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const left = Buffer.from(expected), right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}

const normal = (fingerprint: string) => fingerprint.replace(/[^0-9a-f]/gi, '').toUpperCase();
