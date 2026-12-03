import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  WEBHOOK_BUDGET, secretHint,
  type WebhookDelivery, type WebhookDeliveryStatus, type WebhookEndpoint, type WebhookEndpointInput, type WebhookEndpointSecret, type WebhookVerification,
} from '../../../../packages/contracts/src/index.js';
import { z } from 'zod/v4';
import { ASSISTANT_QUERY_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { defineRead } from '../assistant-capability.js';
import { AppError } from '../errors.js';
import { atomicWritePrivateFile, readPrivateSettingsFile } from '../settings/private-file.js';

/*
 * Inbound webhooks (docs/WEBHOOKS.md). An endpoint is configuration of this server: a name, how a delivery proves itself,
 * which headers name the delivery and its event, and which events count. Its secret lives in a 0600 file beside the
 * other saved secrets, never in the database. A delivery is checked here and handed to `deliver` (the delegations),
 * synchronously: the work it starts is queued, so the sender gets its answer at once.
 */

export const WEBHOOK_ROUTE = '/api/hooks/:id';
const DEFAULTS = { verification: 'hmac-sha256' as WebhookVerification, signatureHeader: 'x-hub-signature-256', deliveryHeader: 'x-github-delivery', eventHeader: 'x-github-event' };
const HEADER = /^[a-z0-9-]{1,64}$/;
const EVENT = /^[\w.:/-]{1,64}$/;

interface StoredEndpoint extends Omit<WebhookEndpoint, 'path' | 'secretHint' | 'lastDelivery'> {}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  contentType?: string;
}

export interface WebhookResult { status: number; body: { status: WebhookDeliveryStatus; delegations?: number } }

export interface WebhookEndpointsDeps {
  db: DatabaseSync;
  stateDir: string;
  /** Hands an accepted delivery to the delegations subscribed to the endpoint; answers how many queued a run. */
  deliver(endpointId: string, delivery: { event?: string; key: string; payload: unknown }): number;
  now?: () => number;
}

export class WebhookEndpoints {
  private readonly db: DatabaseSync;
  /** Deliveries per endpoint in the current minute; in memory, so a restart forgives a burst. */
  private readonly window = new Map<string, { minute: number; count: number }>();

  constructor(private readonly deps: WebhookEndpointsDeps) {
    this.db = deps.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS webhook_endpoints (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS webhook_deliveries (endpoint_id TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, key TEXT, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, at);
      CREATE INDEX IF NOT EXISTS webhook_deliveries_key ON webhook_deliveries(endpoint_id, key);`);
  }

  // ---- Configuration ---------------------------------------------------------------------------

  list(): WebhookEndpoint[] {
    return (this.db.prepare('SELECT json FROM webhook_endpoints ORDER BY created_at').all() as Array<{ json: string }>).map(row => this.view(JSON.parse(row.json) as StoredEndpoint));
  }

  get(id: string): WebhookEndpoint { return this.view(this.stored(id)); }

  /** Whether a delegation may name [id]. */
  exists(id: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM webhook_endpoints WHERE id=?').get(id)); }

  create(input: WebhookEndpointInput): WebhookEndpointSecret {
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM webhook_endpoints').get() as { n: number }).n;
    if (count >= WEBHOOK_BUDGET.endpoints) throw new AppError('TOO_MANY_WEBHOOKS', `At most ${WEBHOOK_BUDGET.endpoints} webhook endpoints; delete one first`, 409);
    const now = new Date(this.now()).toISOString();
    const endpoint: StoredEndpoint = { id: randomUUID(), ...DEFAULTS, events: [], name: '', createdAt: now, updatedAt: now, ...fields(input, true) };
    const secret = newSecret();
    this.writeSecret(endpoint.id, secret);
    this.write(endpoint);
    return { endpoint: this.view(endpoint), secret };
  }

  update(id: string, input: WebhookEndpointInput): WebhookEndpoint {
    const next: StoredEndpoint = { ...this.stored(id), ...fields(input, false), updatedAt: new Date(this.now()).toISOString() };
    this.write(next);
    return this.view(next);
  }

  /** A new secret; the old one stops working at once. */
  rotate(id: string): WebhookEndpointSecret {
    const endpoint = this.stored(id);
    const secret = newSecret();
    this.writeSecret(id, secret);
    return { endpoint: this.view(endpoint), secret };
  }

  remove(id: string): void {
    this.stored(id);
    this.db.prepare('DELETE FROM webhook_endpoints WHERE id=?').run(id);
    this.db.prepare('DELETE FROM webhook_deliveries WHERE endpoint_id=?').run(id);
    this.window.delete(id);
    rmSync(this.secretPath(id), { force: true });
  }

  secret(id: string): string | undefined {
    if (!this.exists(id)) return undefined;
    return readPrivateSettingsFile(this.secretPath(id))?.trim() || undefined;
  }

  deliveries(id: string): WebhookDelivery[] {
    this.stored(id);
    return (this.db.prepare('SELECT json FROM webhook_deliveries WHERE endpoint_id=? ORDER BY at DESC, rowid DESC LIMIT ?').all(id, WEBHOOK_BUDGET.keptDeliveries) as Array<{ json: string }>)
      .map(row => JSON.parse(row.json) as WebhookDelivery);
  }

  // ---- Deliveries ------------------------------------------------------------------------------

  /**
   * One request to `WEBHOOK_ROUTE`. An unknown endpoint is a plain 404 and leaves no record. Everything else is
   * recorded, so the endpoint's log shows why a sender's delivery did or did not start anything.
   */
  receive(id: string, request: WebhookRequest): WebhookResult {
    const row = this.db.prepare('SELECT json FROM webhook_endpoints WHERE id=?').get(id) as { json: string } | undefined;
    if (!row) throw new AppError('WEBHOOK_NOT_FOUND', 'No webhook endpoint has this address', 404);
    const endpoint = JSON.parse(row.json) as StoredEndpoint;
    const minute = Math.floor(this.now() / 60_000);
    const window = this.window.get(id);
    const current = window?.minute === minute ? window : { minute, count: 0 };
    current.count += 1;
    this.window.set(id, current);
    if (current.count > WEBHOOK_BUDGET.deliveriesPerMinute) {
      // Only the first refusal of a minute is logged, so a flood cannot push real deliveries out of the log.
      if (current.count === WEBHOOK_BUDGET.deliveriesPerMinute + 1) this.record(id, { status: 'rate-limited' });
      return { status: 429, body: { status: 'rate-limited' } };
    }
    if (!this.verified(endpoint, request)) {
      this.record(id, { status: 'unauthorized' });
      return { status: 401, body: { status: 'unauthorized' } };
    }
    const event = header(request.headers, endpoint.eventHeader)?.slice(0, 64);
    const key = (header(request.headers, endpoint.deliveryHeader)?.slice(0, 128)) || createHash('sha256').update(request.body).digest('hex').slice(0, 32);
    const base = { ...(event ? { event } : {}), key };
    if (event === 'ping' || (endpoint.events.length && (!event || !endpoint.events.includes(event)))) {
      this.record(id, { ...base, status: 'filtered' });
      return { status: 202, body: { status: 'filtered' } };
    }
    let payload: unknown;
    try {
      if (!/\bjson\b/i.test(request.contentType ?? '')) throw new Error('not json');
      payload = JSON.parse(request.body.toString('utf8'));
      if (!payload || typeof payload !== 'object') throw new Error('not an object');
    } catch {
      this.record(id, { ...base, status: 'invalid' });
      return { status: 400, body: { status: 'invalid' } };
    }
    if (this.db.prepare("SELECT 1 FROM webhook_deliveries WHERE endpoint_id=? AND key=? AND status='accepted'").get(id, key)) {
      this.record(id, { ...base, status: 'duplicate' });
      return { status: 202, body: { status: 'duplicate' } };
    }
    const delegations = this.deps.deliver(id, { ...(event ? { event } : {}), key, payload });
    this.record(id, { ...base, status: 'accepted', delegations });
    return { status: 202, body: { status: 'accepted', delegations } };
  }

  private verified(endpoint: StoredEndpoint, request: WebhookRequest): boolean {
    const secret = readPrivateSettingsFile(this.secretPath(endpoint.id))?.trim();
    if (!secret) return false;
    if (endpoint.verification === 'token') {
      const presented = /^Bearer\s+(.+)$/i.exec(header(request.headers, 'authorization') ?? '')?.[1]?.trim();
      return presented !== undefined && same(presented, secret);
    }
    const signature = header(request.headers, endpoint.signatureHeader)?.trim().replace(/^sha256=/i, '');
    if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    return same(signature.toLowerCase(), createHmac('sha256', secret).update(request.body).digest('hex'));
  }

  private record(id: string, delivery: Omit<WebhookDelivery, 'at'>): void {
    const at = this.now();
    const entry: WebhookDelivery = { at: new Date(at).toISOString(), ...delivery };
    this.db.prepare('INSERT INTO webhook_deliveries(endpoint_id,at,status,key,json) VALUES(?,?,?,?,?)').run(id, at, entry.status, entry.key ?? null, JSON.stringify(entry));
    this.db.prepare(`DELETE FROM webhook_deliveries WHERE endpoint_id=? AND rowid NOT IN (
      SELECT rowid FROM webhook_deliveries WHERE endpoint_id=? ORDER BY at DESC, rowid DESC LIMIT ?)`).run(id, id, WEBHOOK_BUDGET.keptDeliveries);
  }

  // ---- Storage ---------------------------------------------------------------------------------

  private stored(id: string): StoredEndpoint {
    const row = this.db.prepare('SELECT json FROM webhook_endpoints WHERE id=?').get(id) as { json: string } | undefined;
    if (!row) throw new AppError('WEBHOOK_NOT_FOUND', 'No webhook endpoint has this id', 404);
    return JSON.parse(row.json) as StoredEndpoint;
  }

  private write(endpoint: StoredEndpoint): void {
    this.db.prepare('INSERT INTO webhook_endpoints(id,created_at,json) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json')
      .run(endpoint.id, Date.parse(endpoint.createdAt), JSON.stringify(endpoint));
  }

  private view(endpoint: StoredEndpoint): WebhookEndpoint {
    const last = this.db.prepare('SELECT json FROM webhook_deliveries WHERE endpoint_id=? ORDER BY at DESC, rowid DESC LIMIT 1').get(endpoint.id) as { json: string } | undefined;
    const hint = secretHint(readPrivateSettingsFile(this.secretPath(endpoint.id))?.trim());
    return { ...endpoint, path: WEBHOOK_ROUTE.replace(':id', endpoint.id), ...(hint ? { secretHint: hint } : {}), ...(last ? { lastDelivery: JSON.parse(last.json) as WebhookDelivery } : {}) };
  }

  private secretPath(id: string): string { return join(this.deps.stateDir, 'webhooks', `${id}.secret`); }

  private writeSecret(id: string, secret: string): void {
    mkdirSync(join(this.deps.stateDir, 'webhooks'), { recursive: true, mode: 0o700 });
    atomicWritePrivateFile(this.secretPath(id), secret);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
}

function newSecret(): string { return randomBytes(32).toString('hex'); }

function same(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function header(headers: WebhookRequest['headers'], name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function fields(input: WebhookEndpointInput | undefined, creating: boolean): Partial<StoredEndpoint> {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out: Partial<StoredEndpoint> = {};
  if (raw.name !== undefined || creating) {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > 80) throw invalid('name must be 1 to 80 characters');
    out.name = name;
  }
  if (raw.verification !== undefined) {
    if (raw.verification !== 'hmac-sha256' && raw.verification !== 'token') throw invalid('verification must be hmac-sha256 or token');
    out.verification = raw.verification;
  }
  for (const key of ['signatureHeader', 'deliveryHeader', 'eventHeader'] as const) {
    if (raw[key] === undefined) continue;
    const value = typeof raw[key] === 'string' ? raw[key].trim().toLowerCase() : '';
    if (!HEADER.test(value)) throw invalid(`${key} must be a header name`);
    out[key] = value;
  }
  if (raw.events !== undefined) {
    if (!Array.isArray(raw.events) || raw.events.length > 32) throw invalid('events must be a list of at most 32 names');
    const events = [...new Set(raw.events.map(item => (typeof item === 'string' ? item.trim() : '')))];
    if (events.some(item => !EVENT.test(item))) throw invalid('each event must be 1 to 64 letters, digits or . : / _ -');
    out.events = events;
  }
  return out;
}

const invalid = (message: string) => new AppError('INVALID_WEBHOOK', message);

/** The endpoints as a member reads them to make a `webhook` delegation; never the secret. */
export const webhooksRead = (webhooks: () => WebhookEndpoints) => defineRead(
  'workbench.webhooks',
  'List the webhook endpoints the owner set up on this server: id, name, the events each accepts and its last delivery. Use an id as the trigger {"kind":"webhook","endpointId":"…"} of delegation_create.',
  ['webhook', 'github', 'delivery', 'delegation', 'trigger', '回调', '委托', '触发'],
  z.strictObject({}),
  () => ({
    endpoints: webhooks().list().slice(0, ASSISTANT_QUERY_BUDGET.pageItems).map(({ id, name, events, lastDelivery }) => ({
      id, name, events: events.length ? events : 'all', ...(lastDelivery ? { lastDelivery: { at: lastDelivery.at, status: lastDelivery.status, ...(lastDelivery.event ? { event: lastDelivery.event } : {}) } } : {}),
    })),
    observedAt: new Date().toISOString(),
  }),
);
