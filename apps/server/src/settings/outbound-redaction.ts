import type { OutboundRedaction, OutboundRedactionKind } from '../../../../packages/contracts/src/outbound-redaction.js';

export { redactOutbound, type OutboundRedaction, type OutboundRedactionKind } from '../../../../packages/contracts/src/outbound-redaction.js';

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
