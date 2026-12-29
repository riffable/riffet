import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { z } from 'zod/v4';
import { LINK_BUDGET, LINK_PUSH_BUDGET, SERVER_BUDGET, type DevicePushRegistration, type Session } from '../../../../packages/contracts/src/index.js';
import type { LinkService } from '../links/service.js';
import { alertAddress, sessionAlertSchema, type SessionPushAlert } from './session-alert.js';
import type { PushService } from './service.js';

export const LINKED_PUSH_ROUTE = '/api/push/linked';
const addressSchema = z.hash('sha256', { enc: 'hex' });
const claimSchema = z.object({
  id: z.uuid(),
  candidates: z.array(z.object({ address: addressSchema, features: z.array(z.string().max(64)).max(64) })).max(LINK_PUSH_BUDGET.addressesPerClaim),
});
export const alertClaimSchema = z.union([claimSchema, z.object({
  id: z.uuid(),
  results: z.array(z.object({ address: addressSchema, accepted: z.boolean() })).max(LINK_PUSH_BUDGET.addressesPerClaim),
})]);
type AlertClaim = z.infer<typeof alertClaimSchema>;
const offerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('skip') }),
  z.object({ kind: z.literal('send'), addresses: z.array(addressSchema).max(LINK_PUSH_BUDGET.addressesPerClaim), alert: sessionAlertSchema }),
]);
type Offer = z.infer<typeof offerSchema>;

interface PublishedAlert {
  session: Session;
  alert: SessionPushAlert;
  until: number;
  /** null means delivered. A peer id reserves the address until the peer reports a result. */
  covered: Map<string, string | null>;
  rejected: Set<string>;
}

interface Subscription {
  stop: AbortController;
  retry?: NodeJS.Timeout;
  delay: number;
}

/**
 * The source owns each event and the decision to reserve an APNs destination once. The entry owns
 * only its subscriptions and delivery to its own devices. A received alert never gets published.
 */
export class LinkedPush {
  private readonly incoming = new Map<string, Subscription>();
  private readonly outgoing = new Map<string, ServerResponse>();
  private readonly alerts = new Map<string, PublishedAlert>();
  private readonly unsubscribe: () => void;
  private stopPublishing?: () => void;
  private closed = false;

  constructor(
    private readonly links: Pick<LinkService, 'servers' | 'onChange' | 'requestStream' | 'requestJson'>,
    private readonly push: PushService,
    private readonly configured: () => boolean,
  ) {
    this.unsubscribe = links.onChange(() => this.sync());
  }

  subscribe(peer: string, response: ServerResponse): void {
    const old = this.outgoing.get(peer);
    this.outgoing.set(peer, response);
    old?.end();
    this.stopPublishing ??= this.push.onLocalAlert((session, alert, covered) => this.publish(session, alert, covered));
    response.once('close', () => {
      if (this.outgoing.get(peer) === response) this.outgoing.delete(peer);
      if (this.outgoing.size === 0) {
        this.stopPublishing?.();
        this.stopPublishing = undefined;
        this.alerts.clear();
      }
    });
  }

  claim(peer: string, request: AlertClaim): Offer {
    const event = this.alerts.get(request.id);
    if (!this.outgoing.has(peer) || !event || event.until <= Date.now()) return { kind: 'skip' };
    if ('results' in request) {
      // A missing acknowledgement is ambiguous. Only the owner can release a definite rejection.
      let released = false;
      for (const { address, accepted } of request.results) {
        if (event.covered.get(address) !== peer) continue;
        if (accepted) {
          event.covered.set(address, null);
          this.push.acceptedWaiting(event.alert);
        } else {
          event.covered.delete(address);
          event.rejected.add(`${peer}:${address}`);
          released = true;
        }
      }
      if (released) this.announce(request.id, peer);
      return { kind: 'skip' };
    }
    const addresses: string[] = [];
    for (const { address, features } of request.candidates) {
      if (event.covered.size + event.rejected.size >= LINK_PUSH_BUDGET.addressesPerAlert) break;
      if (event.covered.has(address) || event.rejected.has(`${peer}:${address}`) ||
        !this.push.canRelay(event.session, event.alert.kind, features)) continue;
      event.covered.set(address, peer);
      addresses.push(address);
    }
    if (!addresses.length) return { kind: 'skip' };
    return { kind: 'send', addresses, alert: event.alert };
  }

  sync(): void {
    if (this.closed) return;
    const wanted = new Set(this.configured() ? this.links.servers().filter(peer =>
      !peer.self && peer.online && peer.outbound && peer.compatible && peer.protocol?.features?.includes('link-push-v1'),
    ).map(peer => peer.id) : []);
    for (const [id, sub] of this.incoming) {
      if (wanted.has(id)) continue;
      this.incoming.delete(id);
      this.stop(sub);
    }
    for (const id of wanted) {
      if (this.incoming.has(id)) continue;
      const sub = { stop: new AbortController(), delay: LINK_BUDGET.reconnectMinMs };
      this.incoming.set(id, sub);
      void this.read(id, sub);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.stopPublishing?.();
    for (const sub of this.incoming.values()) this.stop(sub);
    for (const response of this.outgoing.values()) response.end();
    this.incoming.clear();
    this.outgoing.clear();
    this.alerts.clear();
  }

  private stop(sub: Subscription): void {
    clearTimeout(sub.retry);
    sub.stop.abort();
  }

  private publish(session: Session, alert: SessionPushAlert, covered: readonly DevicePushRegistration[]): boolean {
    if (this.closed || !this.outgoing.size || covered.length >= LINK_PUSH_BUDGET.addressesPerAlert ||
      !this.push.canRelay(session, alert.kind) || !sessionAlertSchema.safeParse(alert).success) return false;
    const now = Date.now();
    const until = Math.min(alert.expiration * 1000, now + LINK_PUSH_BUDGET.claimMaxAgeMs);
    if (until <= now) return false;
    const id = randomUUID();
    for (const [key, event] of this.alerts) if (event.until <= now) this.alerts.delete(key);
    if (this.alerts.size >= LINK_PUSH_BUDGET.pendingAlerts) this.alerts.delete(this.alerts.keys().next().value!);
    this.alerts.set(id, { session, alert, until, covered: new Map(covered.map(push => [alertAddress(id, push), null])), rejected: new Set() });
    const offered = this.announce(id);
    if (!offered) this.alerts.delete(id);
    return offered;
  }

  private announce(id: string, except?: string): boolean {
    let offered = false;
    for (const [peer, response] of this.outgoing) {
      if (peer === except || response.destroyed || response.writableEnded) continue;
      if (response.writableLength > SERVER_BUDGET.eventStreamBackpressureBytes) response.end();
      else {
        response.write(`${id}\n`);
        offered = true;
      }
    }
    return offered;
  }

  private async read(peer: string, sub: Subscription): Promise<void> {
    const signal = sub.stop.signal;
    try {
      const result = await this.links.requestStream(peer, 'GET', LINKED_PUSH_ROUTE, { signal });
      try {
        if (result.status !== 200) return;
        sub.delay = LINK_BUDGET.reconnectMinMs;
        let partial = '';
        for await (const chunk of result.stream) {
          // The wire contains only ASCII UUIDs, one per line. Bail out on incomplete oversized frames.
          const lines = (partial + Buffer.from(chunk).toString('ascii')).split('\n');
          partial = lines.pop() ?? '';
          if (partial.length > LINK_PUSH_BUDGET.eventLineBytes) break;
          for (const id of lines) {
            if (!id || signal.aborted || !z.uuid().safeParse(id).success) continue;
            await this.relay(peer, id, signal).catch(() => undefined);
          }
        }
      } finally { result.destroy(); }
    } catch { /* The link can go offline before response headers arrive. */ }
    finally {
      if (!signal.aborted) {
        sub.retry = setTimeout(() => { void this.read(peer, sub); }, sub.delay).unref();
        sub.delay = Math.min(sub.delay * 2, LINK_BUDGET.reconnectMaxMs);
      }
    }
  }

  private async relay(peer: string, id: string, signal: AbortSignal): Promise<void> {
    const recipients = this.push.linkedRecipients();
    for (let start = 0; start < recipients.length && !signal.aborted; start += LINK_PUSH_BUDGET.addressesPerClaim) {
      const batch = recipients.slice(start, start + LINK_PUSH_BUDGET.addressesPerClaim);
      const addresses = new Map(batch.map(device => [alertAddress(id, device.push), device.id]));
      const candidates = Array.from(addresses, ([address, deviceId]) => ({ address, features: this.push.linkedFeatures(deviceId) }));
      const reply = offerSchema.safeParse(await this.links.requestJson<unknown>(peer, 'POST', LINKED_PUSH_ROUTE, { id, candidates }, { signal }));
      if (!reply.success || reply.data.kind !== 'send' || signal.aborted) continue;
      const { addresses: allowed, alert } = reply.data;
      const attempts = await Promise.all([...new Set(allowed)].map(async address => {
        const device = addresses.get(address);
        if (!device) return;
        const accepted = await this.push.sendLinked(peer, id, address, device, alert);
        return accepted === undefined ? undefined : { address, accepted };
      }));
      const results = attempts.filter(result => result !== undefined);
      if (!signal.aborted && results.length) await this.links.requestJson(peer, 'POST', LINKED_PUSH_ROUTE, { id, results }, { signal });
    }
  }
}
