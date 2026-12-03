/**
 * Inbound webhooks (docs/WEBHOOKS.md): an endpoint is an address another service posts to; each accepted delivery
 * starts the runs of the delegations whose trigger names the endpoint. Configured in this server's own web app only.
 */

/** `hmac-sha256`: the body signed with the secret, in `signatureHeader`. `token`: `Authorization: Bearer <secret>`. */
export type WebhookVerification = 'hmac-sha256' | 'token';

export type WebhookDeliveryStatus =
  /** Handed to the subscribed delegations (`delegations` says how many). */
  | 'accepted'
  /** The same delivery key arrived before. */
  | 'duplicate'
  /** The event is not in the endpoint's `events`, or is a connectivity `ping`. */
  | 'filtered'
  | 'unauthorized'
  | 'rate-limited'
  /** Not JSON, or not an object. */
  | 'invalid';

export interface WebhookDelivery {
  at: string;
  status: WebhookDeliveryStatus;
  event?: string;
  key?: string;
  delegations?: number;
}

export interface WebhookEndpoint {
  id: string;
  name: string;
  verification: WebhookVerification;
  /** Header with the HMAC signature, `sha256=<hex>` or bare hex. */
  signatureHeader: string;
  /** Header naming one delivery, to drop repeats; without it the body's hash is the key. */
  deliveryHeader: string;
  /** Header naming the kind of event. */
  eventHeader: string;
  /** Event kinds accepted; empty accepts all. */
  events: string[];
  /** Path to post to on this server's address, `/api/hooks/<id>`. */
  path: string;
  secretHint?: string;
  lastDelivery?: WebhookDelivery;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/webhooks`, `PATCH /api/webhooks/:id`; omitted fields keep their value or default. */
export interface WebhookEndpointInput {
  name?: string;
  verification?: WebhookVerification;
  signatureHeader?: string;
  deliveryHeader?: string;
  eventHeader?: string;
  events?: string[];
}

/** Answer to creating an endpoint or rotating its secret: the secret is shown in full this once. */
export interface WebhookEndpointSecret { endpoint: WebhookEndpoint; secret: string }
export interface WebhookEndpointList { endpoints: WebhookEndpoint[] }
export interface WebhookDeliveryList { deliveries: WebhookDelivery[] }
