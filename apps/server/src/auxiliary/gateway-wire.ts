import { MODEL_CHAT_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { GatewayProtocol } from './gateway.js';

/** One piece of a user's turn beyond its text: a picture, or a document the gateway reads itself. */
export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'pdf'; name: string; data: string };

export interface ChatMessage { role: 'user' | 'assistant'; content: string; parts?: ChatPart[] }

/** Which non-text parts a protocol accepts: every gateway takes images, only Anthropic and Responses take a PDF. */
export function acceptsPart(protocol: GatewayProtocol, type: ChatPart['type']): boolean {
  return type !== 'pdf' || protocol !== 'chat';
}

/** A message in the protocol's own shape; one without parts stays a plain string. */
export function wireMessage(protocol: GatewayProtocol, message: ChatMessage): Record<string, unknown> {
  if (!message.parts?.length) return { role: message.role, content: message.content };
  const parts = [...message.parts, ...(message.content ? [{ type: 'text', text: message.content } as const] : [])];
  if (protocol === 'anthropic') {
    return { role: message.role, content: parts.map(part => part.type === 'text' ? { type: 'text', text: part.text }
      : part.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.data } }
      : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part.data }, title: part.name }) };
  }
  if (protocol === 'chat') {
    return { role: message.role, content: parts.flatMap((part): Array<Record<string, unknown>> => part.type === 'text' ? [{ type: 'text', text: part.text }]
      : part.type === 'image' ? [{ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.data}` } }] : []) };
  }
  return { role: message.role, content: parts.map(part => part.type === 'text' ? { type: 'input_text', text: part.text }
    : part.type === 'image' ? { type: 'input_image', image_url: `data:${part.mimeType};base64,${part.data}` }
    : { type: 'input_file', filename: part.name, file_data: `data:application/pdf;base64,${part.data}` }) };
}

export interface WirePreparedSnapshot {
  protocol: GatewayProtocol;
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  truncated?: boolean;
}

const SENSITIVE_HEADER_RE = /auth|key|token|cookie|secret|pass|cred|sig|bearer|jwt|session/i;
const BINARY_VALUE_KEYS = new Set(['data', 'file_data', 'image_url']);
const BINARY_STRING_LIMIT = 1_024;
/** Allowance reserved inside Wire snapshots for envelope metadata (`assistantId`, `at`, `metrics`) added at persistence. */
const WIRE_ENVELOPE_RESERVE_BYTES = 1_024;

/** Strips credentials, tokens, keys, and URL secrets from header values or persisted error text. */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:api[-_]?key|access[-_]?token|auth[-_]?token|token|key|secret|password|passwd|sig|signature|jwt)=)[^&\s#'"]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer)\s+[^\s,;'"`]+/gi, '$1 [REDACTED]')
    .replace(/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, '$1 [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]');
}

function redactWireHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    redacted[key] = SENSITIVE_HEADER_RE.test(key) ? '[REDACTED]' : redactSensitiveText(value);
  }
  return redacted;
}

function sanitizeWireValue(value: unknown, key?: string, stringCap?: number): { value: unknown; truncated: boolean } {
  if (typeof value === 'string') {
    if (value.length > BINARY_STRING_LIMIT && ((key && BINARY_VALUE_KEYS.has(key)) || (key === 'url' && value.startsWith('data:')))) {
      return { value: '[binary data omitted]', truncated: false };
    }
    if (stringCap !== undefined && value.length > stringCap) {
      return { value: `${value.slice(0, stringCap)}… [truncated]`, truncated: true };
    }
    return { value, truncated: false };
  }
  if (Array.isArray(value)) {
    let truncated = false;
    const out = value.map(item => {
      const next = sanitizeWireValue(item, undefined, stringCap);
      if (next.truncated) truncated = true;
      return next.value;
    });
    return { value: out, truncated };
  }
  if (value && typeof value === 'object') {
    let truncated = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = sanitizeWireValue(v, k, stringCap);
      if (next.truncated) truncated = true;
      out[k] = next.value;
    }
    return { value: out, truncated };
  }
  return { value, truncated: false };
}

export function prepareWireSnapshot(protocol: GatewayProtocol, url: URL, headers: Record<string, string>, body: Record<string, unknown>): WirePreparedSnapshot {
  const cleanEndpoint = `${url.origin}${url.pathname}`;
  const redactedHeaders = redactWireHeaders(headers);
  const maxBytes = Math.max(512, MODEL_CHAT_BUDGET.maxWireBytes - WIRE_ENVELOPE_RESERVE_BYTES);
  const build = (nextBody: Record<string, unknown>, isTruncated: boolean): WirePreparedSnapshot => ({
    protocol,
    endpoint: cleanEndpoint,
    headers: redactedHeaders,
    body: nextBody,
    ...(isTruncated ? { truncated: true } : {}),
  });
  const byteSize = (wire: WirePreparedSnapshot) => Buffer.byteLength(JSON.stringify(wire), 'utf8');

  const initial = sanitizeWireValue(body);
  let sanitized = initial.value as Record<string, unknown>;
  let truncated = false;
  for (const cap of [8_192, 2_048, 512, 128, 32]) {
    if (byteSize(build(sanitized, truncated)) <= maxBytes) break;
    const shrunk = sanitizeWireValue(sanitized, undefined, cap);
    sanitized = shrunk.value as Record<string, unknown>;
    truncated = true;
  }
  if (byteSize(build(sanitized, true)) > maxBytes) {
    truncated = true;
    const serialized = JSON.stringify(sanitized);
    const baseBody: Record<string, unknown> = {
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      truncated: true,
    };
    let lo = 0;
    let hi = serialized.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (byteSize(build({ ...baseBody, preview: serialized.slice(0, mid) }, true)) <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0 && lo < serialized.length) {
      const code = serialized.charCodeAt(lo - 1);
      if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
    }
    sanitized = { ...baseBody, preview: serialized.slice(0, lo) };
    if (byteSize(build(sanitized, true)) > maxBytes) {
      return {
        protocol,
        endpoint: cleanEndpoint.slice(0, 1_024),
        headers: {},
        body: { truncated: true },
        truncated: true,
      };
    }
  }
  return build(sanitized, truncated);
}
