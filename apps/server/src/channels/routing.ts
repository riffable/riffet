import { createHash } from 'node:crypto';
import type { ChannelRoute } from '../../../../packages/contracts/src/channels.js';
import { AppError } from '../errors.js';

const MAX_PREFIX_LEN = 32;
export const MAX_CHANNEL_ROUTES = 32;
const WORD_END = /[A-Za-z0-9_]$/;
const WORD_START = /^[A-Za-z0-9_]/;

/** Built-in channel slash commands cannot be shadowed by a trigger route. */
export const RESERVED_ROUTE_PREFIXES = new Set(['/new', '/stop', '/model', '/status', '/help', '/bind']);

/** Canonical key for comparing and merging prefixes (case-insensitive for word-ending prefixes). */
export function routePrefixKey(prefix: string): string {
  const trimmed = prefix.trim();
  return WORD_END.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function validateRoutePrefix(value: unknown): string {
  if (typeof value !== 'string') throw new AppError('INVALID_CHANNEL_RULES', 'route.prefix must be a string');
  const prefix = value.trim();
  if (!prefix || prefix.length > MAX_PREFIX_LEN) throw new AppError('INVALID_CHANNEL_RULES', 'route.prefix must be 1–32 characters');
  if (/\s/.test(prefix)) throw new AppError('INVALID_CHANNEL_RULES', 'route.prefix cannot contain whitespace');
  if (prefix === '/' || RESERVED_ROUTE_PREFIXES.has(prefix.toLowerCase())) {
    throw new AppError('INVALID_CHANNEL_RULES', `route.prefix "${prefix}" is reserved for built-in commands`);
  }
  return prefix;
}

/** Merges chat route overrides over bot routes by normalized prefix key; chat wins on conflict. */
export function mergeChannelRoutes(base?: readonly ChannelRoute[], override?: readonly ChannelRoute[]): ChannelRoute[] {
  if (!base?.length && !override?.length) return [];
  const order: string[] = [];
  const byKey = new Map<string, ChannelRoute>();
  for (const list of [base ?? [], override ?? []]) {
    for (const route of list) {
      const key = routePrefixKey(route.prefix);
      if (!key) continue;
      if (!byKey.has(key)) order.push(key);
      byKey.set(key, route);
    }
  }
  return order.map(key => byKey.get(key)!);
}

/**
 * Matches a configured route prefix at the start of `rawText` (longest prefix first).
 * Word-ending prefixes (`/dev`, `!ops`) require end-of-text or whitespace afterward so `/device`
 * or `/dev/null` never false-triggers. Single-char symbol prefixes ignore repeated runs (`!!!`).
 */
export function matchChannelRoute(rawText: string, routes: readonly ChannelRoute[] | undefined): { route: ChannelRoute; rest: string } | undefined {
  if (!routes?.length) return undefined;
  const text = rawText.trim();
  if (!text) return undefined;
  const sorted = [...routes].sort((left, right) => right.prefix.length - left.prefix.length);
  for (const route of sorted) {
    const prefix = route.prefix.trim();
    if (!prefix) continue;
    const isWordEnding = WORD_END.test(prefix);
    const matched = isWordEnding
      ? text.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
      : text.startsWith(prefix);
    if (!matched) continue;
    const rest = text.slice(prefix.length);
    if (isWordEnding) {
      if (rest.length > 0 && !/^\s/.test(rest)) continue;
    } else {
      const lastChar = prefix[prefix.length - 1]!;
      if (prefix.length === 1 && rest.startsWith(lastChar + lastChar)) continue;
      if (WORD_START.test(prefix) && rest.length > 0 && WORD_START.test(rest)) continue;
    }
    return { route, rest: rest.trim() };
  }
  return undefined;
}

/** Stable session-slot key for a route's target handler and project override. */
export function routeSlotKey(route: ChannelRoute): string {
  const { handler, projectId } = route;
  const identity = [
    handler.kind,
    handler.kind === 'member' ? handler.memberId : '',
    handler.backendId ?? '',
    handler.profileId ?? '',
    handler.model ?? '',
    handler.permissionMode ?? '',
    projectId ?? '',
  ];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
}
