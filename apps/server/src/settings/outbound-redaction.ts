/*
 * Credential redaction for text that leaves this server toward other people: share pages and IM cards
 * (docs/SECURITY.md, 外发脱敏). One pure pass: only formats with a recognisable prefix or a credential-named
 * key, no entropy guessing, so a hit can always be explained. Every pattern is linear in the input.
 */

export type OutboundRedactionKind =
  | 'private-key' | 'github-token' | 'api-key' | 'aws-key' | 'slack-token' | 'google-api-key'
  | 'jwt' | 'bearer' | 'url-credentials' | 'url-secret' | 'secret';

export interface OutboundRedaction {
  text: string;
  /** Replacements by kind; empty when nothing matched. */
  hits: Partial<Record<OutboundRedactionKind, number>>;
}

const marker = (kind: OutboundRedactionKind) => `[REDACTED:${kind}]`;

/** Whole-token formats first, so the credential-named-key rule never sees their values again. */
const RULES: Array<{ kind: OutboundRedactionKind; pattern: RegExp; keep?: (...groups: string[]) => [string, string] }> = [
  { kind: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g },
  { kind: 'api-key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'aws-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'url-credentials', pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, keep: (scheme) => [scheme, '@'] },
  { kind: 'url-secret', pattern: /([?&](?:access_token|auth_token|api_key|apikey|token|key|secret|signature|sig|password)=)[^&\s#'"]{8,}/gi, keep: (name) => [name, ''] },
  { kind: 'bearer', pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, keep: (prefix) => [prefix, ''] },
  // `api_key = "…"`, `"token": "…"`, `export GITHUB_TOKEN=…`; `max_tokens: 4096` and `tokenizer=` do not match.
  {
    kind: 'secret',
    pattern: /(secret|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)(["']?[ \t]*[:=][ \t]*["']?)([^\s"',;[$<*{][^\s"',;]{7,})/gi,
    keep: (key, separator) => [key + separator, ''],
  },
];

export function redactOutbound(input: string): OutboundRedaction {
  const hits: OutboundRedaction['hits'] = {};
  let text = input;
  for (const { kind, pattern, keep } of RULES) {
    text = text.replace(pattern, (...match: unknown[]) => {
      hits[kind] = (hits[kind] ?? 0) + 1;
      const [before, after] = keep ? keep(...(match.slice(1) as string[])) : ['', ''];
      return before + marker(kind) + after;
    });
  }
  return { text, hits };
}

export function redactionCount(hits: OutboundRedaction['hits']): number {
  return Object.values(hits).reduce((sum, count) => sum + (count ?? 0), 0);
}

export function mergeRedactionHits(into: OutboundRedaction['hits'], from: OutboundRedaction['hits']): void {
  for (const [kind, count] of Object.entries(from) as Array<[OutboundRedactionKind, number]>) into[kind] = (into[kind] ?? 0) + count;
}

/** One line per outbound item with hits: where it went and what kinds, never the values. */
export function logOutboundRedaction(channel: 'share' | 'im', sessionId: string, hits: OutboundRedaction['hits']): void {
  const count = redactionCount(hits);
  if (count) console.info(`[outbound-redaction] channel=${channel} session=${sessionId} count=${count} kinds=${Object.keys(hits).sort().join(',')}`);
}
