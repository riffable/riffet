import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import type { DevicePushRegistration } from '../../../../packages/contracts/src/index.js';
import { APNS_MAX_PAYLOAD, type ApnsMessage } from './apns.js';

const text = z.string().max(APNS_MAX_PAYLOAD);
const answer = z.object({ action: text, selectedIds: z.array(text).optional(), text: z.literal(true).optional() });
const category = z.enum(['riffet.permission', 'riffet.plan', 'riffet.question', 'riffet.question.reply', 'riffet.finished']);
export const sessionAlertSchema = z.object({
  sessionId: z.string().min(1).max(128),
  kind: z.enum(['waiting', 'finished', 'failed', 'interrupted', 'notice']),
  title: text,
  subtitle: text.optional(),
  body: text.optional(),
  expiration: z.number().int().positive(),
  timeSensitive: z.boolean().optional(),
  category: category.optional(),
  info: z.object({
    configRevision: z.number().int().nonnegative().optional(),
    interactionId: text.optional(),
    revision: text.optional(),
    interactionKind: text.optional(),
    answers: z.partialRecord(z.enum(['riffet.allow', 'riffet.deny', 'riffet.approve', 'riffet.reply']), answer).optional(),
    notice: text.optional(),
  }),
});

export type SessionPushAlert = z.infer<typeof sessionAlertSchema>;
export type SessionAlertKind = SessionPushAlert['kind'];

export function sessionMessage(alert: SessionPushAlert, topic: string, entry: string, peer?: string): ApnsMessage {
  return {
    topic, pushType: 'alert', priority: 10, expiration: alert.expiration,
    collapseId: peer
      ? createHash('sha256').update(`${peer}\n${alert.sessionId}\n${alert.kind}`).digest('hex')
      : `${alert.sessionId}:${alert.kind}`,
    payload: {
      aps: {
        alert: {
          title: alert.title,
          ...(alert.subtitle ? { subtitle: alert.subtitle } : {}),
          ...(alert.body ? { body: alert.body } : { 'loc-key': `push.${alert.kind}` }),
        },
        sound: 'default',
        'thread-id': alert.sessionId,
        ...(alert.category ? { category: alert.category } : {}),
        ...(alert.timeSensitive ? { 'interruption-level': 'time-sensitive' } : {}),
      },
      ...alert.info,
      server: entry,
      ...(peer ? { targetServer: peer } : {}),
      sessionId: alert.sessionId,
      kind: alert.kind,
    },
  };
}

/** A one-event digest of the APNs destination. Neither endpoint sends the token or a stable device id. */
export function alertAddress(id: string, push: DevicePushRegistration): string {
  return createHash('sha256').update(JSON.stringify([id, push.environment, push.topic, push.token.toLowerCase()])).digest('hex');
}
