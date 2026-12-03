/**
 * Saved credentials as clients see them (docs/TRANSPORT-SECURITY.md §7). Responses carry whether a secret is saved and a masked
 * `secretHint`; the value itself comes only from `POST /api/settings/secrets/reveal`, one secret per request.
 */

/** Which saved secret to reveal. */
export type SecretRef =
  | { kind: 'provider'; backendId: string; profileId: string }
  | { kind: 'voice' }
  | { kind: 'plugin'; pluginId: string; key: string }
  | { kind: 'channel'; accountId: string; key: string }
  | { kind: 'webhook'; endpointId: string };

/** `POST /api/settings/secrets/reveal`. */
export interface SecretRevealResponse { value: string }

/** Field names that carry masked secrets; the server drops them from answers to a linked server. */
export const SECRET_HINT_FIELDS = ['secretHint', 'secretHints'] as const;

/** Shortest value that gets a hint: below it the last four characters are too much of the whole. */
const HINT_MIN_LENGTH = 16;
/** Shortest value whose prefix is shown: a random key can hold a `-` or `_` early, and then it is not a vendor's. */
const PREFIX_MIN_LENGTH = 24;

/**
 * The masked form of a saved secret: a vendor prefix such as `sk-` or `ghp_` when it has one, and the last four
 * characters, which is what provider dashboards show to tell keys apart. Short values get none.
 */
export function secretHint(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text || text.length < HINT_MIN_LENGTH) return undefined;
  const prefix = text.length >= PREFIX_MIN_LENGTH ? /^[A-Za-z]{2,4}[-_]/.exec(text)?.[0] ?? '' : '';
  return `${prefix}••••${text.slice(-4)}`;
}
