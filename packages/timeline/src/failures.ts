import type { Run } from '../../contracts/src/index.js';
import { hasNativeInputReceipt } from './model.js';
import { isRecord, str } from './values.js';

/** A confirmed input keeps its delivery success even when its task's later outcome is missing. */
export function nativeTaskOutcome(run: Run): 'unknown' | 'failed' | undefined {
  const native = run.native;
  if (!native) return undefined;
  const received = hasNativeInputReceipt(run);
  if (native.stage === 'turn_outcome_unknown' || received && (native.delivery === 'uncertain' || native.stage === 'acknowledged')) return 'unknown';
  return received && native.delivery === 'failed' ? 'failed' : undefined;
}

const SUMMARY_LENGTH = 180;
const ENVELOPE_LENGTH = 16_384;
const HAN = /\p{Script=Han}/u;

/**
 * Coarse, user-facing categories for raw upstream/provider errors. Only unambiguous provider
 * transport, gateway, auth, quota, endpoint and safety errors are classified; everything else
 * stays `undefined` so the original diagnostic message is preserved verbatim.
 */
export type FailureKind =
  | 'network'
  | 'upstream_unavailable'
  | 'rate_limit'
  | 'auth'
  | 'endpoint_not_found'
  | 'safety';

const HTTP_STATUS_PREFIX = '(?:http(?:/\\d(?:\\.\\d)?)?|status(?:\\s+code)?|error|api error|rejected)[\\s:=(\\[]*';
const RATE_LIMIT_RE = /\b429\b|\btoo many requests\b|\brate[ _-]?limit(?:ed|s)?\b|\b(?:account|upstream|daily|weekly|usage)\s+quota\b|\bquota\s+(?:exceeded|exhausted|unavailable|depleted|limit)\b|\blocal request capacity\b/i;
const AUTH_RE = new RegExp(`\\b${HTTP_STATUS_PREFIX}(?:401|403)\\b|\\bunauthorized\\b|\\bauthentication failed\\b|\\binvalid[_ ]api[_ ]key\\b|\\bapi key (?:is )?(?:invalid|missing|expired)\\b|\\btoken (?:has )?expired\\b|\\bnot authenticated\\b|\\blogin required\\b|\\bplease (?:log ?in|sign ?in)\\b`, 'i');
const ENDPOINT_NOT_FOUND_RE = new RegExp(`\\b${HTTP_STATUS_PREFIX}404\\b|\\bunknown path\\b|\\bmodel[ _-]not[ _-]found\\b|\\b404 page not found\\b`, 'i');
const SAFETY_RE = /\bblocked by (?:our )?safety\b|\bsafeguards flagged\b|\bcontent[_ ](?:policy|filter)\b|\brefused to serve (?:this|the) request based on (?:the )?content\b/i;
const UPSTREAM_UNAVAILABLE_RE = new RegExp(`\\b${HTTP_STATUS_PREFIX}(?:502|503|504)\\b|\\bbad gateway\\b|\\bservice unavailable\\b|\\bgateway timeout\\b|\\bno eligible upstream\\b|\\bat capacity\\b|\\boverloaded\\b|\\btemporarily unavailable\\b|\\bPreviewServiceUnavailable\\b`, 'i');
const NETWORK_RE = /\bworkspace routing discovery\b|\bfetch failed\b|\bfailed to fetch\b|\bnetwork error\b|\bconnection refused\b|\bconnection reset\b|\bconnection dropped\b|\bconnection lost\b|\bconnection (?:was )?interrupted\b|\bconnection closed\b|\bstream disconnected\b|\bstream closed before\b|\brequest timed out\b|\bconnection timed out\b|\bupstream[^\n]*timed? ?out\b|\bsocket hang up\b|\btrouble connecting to the model\b|\bunable to connect\b|\bcould not connect\b|\b(?:dns|tls|ssl)\b[^\n]*\b(?:fail|error|timeout|handshake|resolve)\b|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_NETWORK)\b/i;

/**
 * Classifies a raw failure diagnostic into an actionable category. Messages that already contain
 * Chinese prose are treated as human-authored copy and left unclassified so specific explanations
 * are never replaced with a generic summary.
 */
export function classifyFailure(text: string): FailureKind | undefined {
  const original = text.trim();
  if (!original) return undefined;
  const body = envelope(original);
  const unwrapped = (body && providerMessage(body)) || original;
  if (HAN.test(unwrapped)) return undefined;
  const target = unwrapped === original ? original : `${unwrapped}\n${original}`;
  if (RATE_LIMIT_RE.test(target)) return 'rate_limit';
  if (SAFETY_RE.test(target)) return 'safety';
  if (AUTH_RE.test(target)) return 'auth';
  if (ENDPOINT_NOT_FOUND_RE.test(target)) return 'endpoint_not_found';
  if (UPSTREAM_UNAVAILABLE_RE.test(target)) return 'upstream_unavailable';
  if (NETWORK_RE.test(target)) return 'network';
  return undefined;
}

/** Read a provider's JSON envelope even when an HTTP transport prefixes it or appends a URL. */
function envelope(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  if (start < 0 || start >= ENVELOPE_LENGTH) return undefined;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < Math.min(text.length, start + ENVELOPE_LENGTH); index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      try {
        const value: unknown = JSON.parse(text.slice(start, index + 1));
        return isRecord(value) ? value : undefined;
      } catch { return undefined; }
    }
  }
  return undefined;
}

/** Only explicit error/message fields explain a failure; arbitrary nested details do not. */
function providerMessage(value: Record<string, unknown>, depth = 0): string | undefined {
  if (depth >= 4) return undefined;
  if (isRecord(value.error)) {
    const nested = providerMessage(value.error, depth + 1);
    if (nested) return nested;
  }
  return str(value.message)?.trim() || str(value.error)?.trim() || undefined;
}

/**
 * A readable reason and, only when it adds information, its original diagnostic. The caller owns
 * redaction: this is a lossless presentation of already-safe errors, never a credential filter or a
 * retry policy. Keeping the original event/error makes live, replayed and older failures equivalent.
 */
export function describeFailure(text: string): { message: string; detail?: string } {
  const original = text.trim();
  const body = envelope(original);
  const reason = (body && providerMessage(body)) || original;
  const firstLine = reason.split(/[\r\n]/, 1)[0]!.trim();
  const message = firstLine.length > SUMMARY_LENGTH ? `${firstLine.slice(0, SUMMARY_LENGTH - 1).trimEnd()}…` : firstLine;
  return { message, ...(message !== original ? { detail: text } : {}) };
}
