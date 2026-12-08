import type { FileEntry, Session } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import type { AgentMentionCandidate } from './agentMentions';

/*
 * How the `@` menu orders what it offers (docs/design/system/surfaces.md §1.8). Every candidate gets a tier for
 * how well the query names it; groups are ordered by their best tier, and on a tie who the message is addressed
 * to (members, Agents) comes before the material it draws on (sessions, projects, files).
 */

/** Whole name, then its start, then the start of a later word, then anywhere in it, then a secondary field only. */
export const MENTION_TIER = { exact: 5, prefix: 4, word: 3, contains: 2, secondary: 1, none: 0 } as const;

export type MentionRow =
  | { kind: 'member'; tier: number; agent: AgentMentionCandidate }
  | { kind: 'agent'; tier: number; agent: AgentMentionCandidate }
  | { kind: 'session'; tier: number; session: Session; project: string }
  | { kind: 'project'; tier: number; project: ProjectRecord }
  | { kind: 'file'; tier: number; file: FileEntry };

export type MentionKind = MentionRow['kind'];

export interface MentionGroup { kind: MentionKind; rows: MentionRow[]; start: number }

/** Category order on equal tiers: the addressees first, then the material. */
const KIND_ORDER: readonly MentionKind[] = ['member', 'agent', 'session', 'project', 'file'];

/** Words of a name: split on spaces and separators, and at lower→upper case steps (`AgentLogo` → `agent`, `logo`). */
const WORD_BREAK = /[\s\-_./:·]+|(?<=[a-z0-9])(?=[A-Z])/;

/** The tier `query` (lowercase, non-empty) names `name` at, or `none`. */
export function nameTier(name: string | undefined, query: string): number {
  if (!name) return MENTION_TIER.none;
  const lower = name.toLocaleLowerCase();
  if (lower === query) return MENTION_TIER.exact;
  if (lower.startsWith(query)) return MENTION_TIER.prefix;
  if (name.split(WORD_BREAK).some(word => word.toLocaleLowerCase().startsWith(query))) return MENTION_TIER.word;
  if (lower.includes(query)) return MENTION_TIER.contains;
  return MENTION_TIER.none;
}

/** A file by its name or its name without the extension; the server's fuzzy hits on the path rank as secondary. */
export function fileTier(file: FileEntry, query: string): number {
  const dot = file.name.lastIndexOf('.');
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  return Math.max(nameTier(file.name, query), nameTier(stem, query), MENTION_TIER.secondary);
}

/** An Agent by its label or backend id, a member by its name; the Agent a member runs on and its role description only as secondary. */
export function agentTier(item: AgentMentionCandidate, query: string): number {
  if (!item.member) return Math.max(nameTier(item.label, query), nameTier(item.backendId, query));
  const named = nameTier(item.label, query);
  if (named) return named;
  return item.backendId.toLocaleLowerCase().includes(query) || item.member.description?.toLocaleLowerCase().includes(query) ? MENTION_TIER.secondary : MENTION_TIER.none;
}

/**
 * The menu's groups in display order, each with its offset in the flat option list. Within a group rows are
 * stable-sorted by tier, so the caller's order (team order, recency, the server's file ranking) breaks ties.
 */
export function orderMentionGroups(rows: readonly MentionRow[]): MentionGroup[] {
  const byKind = new Map<MentionKind, MentionRow[]>();
  for (const row of rows) byKind.set(row.kind, [...byKind.get(row.kind) ?? [], row]);
  const groups = [...byKind].map(([kind, items]) => ({ kind, rows: items.sort((a, b) => b.tier - a.tier) }));
  groups.sort((a, b) => b.rows[0]!.tier - a.rows[0]!.tier || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  let start = 0;
  return groups.map(group => {
    const placed = { ...group, start };
    start += group.rows.length;
    return placed;
  });
}
