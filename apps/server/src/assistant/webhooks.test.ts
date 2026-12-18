import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Store } from '../store.js';
import { AssistantDelegations } from './delegations.js';
import { WebhookEndpoints } from './webhooks.js';

it('starts each subscribed delegation once per signed delivery, and refuses forged or repeated ones', () => {
  const store = new Store(':memory:');
  const fire = vi.fn();
  let endpoints!: WebhookEndpoints;
  const delegations = new AssistantDelegations({
    store, nextCron: () => undefined, timeZone: () => 'UTC', fire, expired: vi.fn(),
    taskStatuses: { baseline: () => ({ workItemId: 'w', taskNumber: 1, cursor: 'c' }), events: () => [], subscribe: () => () => {} },
    webhooks: { exists: id => endpoints.exists(id) },
  });
  endpoints = new WebhookEndpoints({ db: store.db, stateDir: mkdtempSync(join(tmpdir(), 'riffet-webhooks-')), deliver: (id, delivery) => delegations.webhookEvent(id, delivery) });
  const { endpoint, secret } = endpoints.create({ name: 'GitHub', events: ['pull_request'] });
  expect(() => delegations.create({ goal: 'g', attention: 'a', trigger: { kind: 'webhook', endpointId: 'nope' } }, 'member-1')).toThrow();
  const watch = delegations.create({ goal: 'g', attention: 'a', trigger: { kind: 'webhook', endpointId: endpoint.id } }, 'member-1');
  expect(watch.until).toBeUndefined();

  const body = Buffer.from(JSON.stringify({ action: 'opened', number: 7 }));
  const signed = (payload: Buffer, key = secret) => `sha256=${createHmac('sha256', key).update(payload).digest('hex')}`;
  const send = (headers: Record<string, string>, payload = body) => endpoints.receive(endpoint.id, { headers: { 'content-type': 'application/json', ...headers }, body: payload, contentType: 'application/json' });

  expect(send({ 'x-hub-signature-256': signed(body, 'wrong'), 'x-github-event': 'pull_request', 'x-github-delivery': 'd1' }).status).toBe(401);
  expect(send({ 'x-hub-signature-256': signed(body), 'x-github-event': 'push', 'x-github-delivery': 'd0' }).body.status).toBe('filtered');
  expect(send({ 'x-hub-signature-256': signed(body), 'x-github-event': 'pull_request', 'x-github-delivery': 'd1' }).body).toEqual({ status: 'accepted', delegations: 1 });
  expect(send({ 'x-hub-signature-256': signed(body), 'x-github-event': 'pull_request', 'x-github-delivery': 'd1' }).body.status).toBe('duplicate');
  expect(fire).toHaveBeenCalledTimes(1);
  expect(fire.mock.calls[0]![0]).toMatchObject({ key: `delegation-webhook:${watch.id}:d1`, cursor: 'd1' });
  expect(JSON.parse(fire.mock.calls[0]![0].payload)).toMatchObject({ event: 'pull_request', payload: { action: 'opened' } });
  expect(endpoints.deliveries(endpoint.id).map(item => item.status)).toEqual(['duplicate', 'accepted', 'filtered', 'unauthorized']);

  // A rotated secret replaces the old one at once.
  const { secret: next } = endpoints.rotate(endpoint.id);
  expect(send({ 'x-hub-signature-256': signed(body), 'x-github-event': 'pull_request', 'x-github-delivery': 'd2' }).status).toBe(401);
  expect(send({ 'x-hub-signature-256': signed(body, next), 'x-github-event': 'pull_request', 'x-github-delivery': 'd2' }).body.status).toBe('accepted');
  expect(fire).toHaveBeenCalledTimes(2);
});
