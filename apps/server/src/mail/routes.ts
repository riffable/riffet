import type { FastifyInstance } from 'fastify';
import type { MailDraftInput, MailModifyInput } from '../../../../packages/contracts/src/mail.js';
import { AppError } from '../errors.js';
import type { MailService } from './service.js';

function jsonBody<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_INPUT', 'A JSON object is required', 400);
  }
  return value as T;
}

function headerLocale(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.split(',')[0]?.trim() : undefined;
}

/** REST routes for the unified Mail workbench. Registered as Class B (deny over server links). */
export function registerMailRoutes(app: FastifyInstance, deps: { mail: MailService }): void {
  const { mail } = deps;

  app.get('/api/mail', async request => mail.state(headerLocale(request.headers['accept-language'])));

  app.get<{ Params: { accountId: string } }>('/api/mail/accounts/:accountId/folders', async request => (
    { folders: await mail.listFolders(request.params.accountId, headerLocale(request.headers['accept-language'])) }
  ));

  app.get<{ Params: { accountId: string } }>('/api/mail/accounts/:accountId/labels', async request => (
    { labels: await mail.listLabels(request.params.accountId, headerLocale(request.headers['accept-language'])) }
  ));

  app.get<{
    Params: { accountId: string };
    Querystring: { folderId?: string; labelId?: string; query?: string; from?: string; unreadOnly?: string; flaggedOnly?: string; limit?: string; pageToken?: string };
  }>('/api/mail/accounts/:accountId/messages', async request => {
    const q = request.query;
    return mail.listMessages(request.params.accountId, {
      ...(q.folderId ? { folderId: q.folderId } : {}),
      ...(q.labelId ? { labelId: q.labelId } : {}),
      ...(q.query ? { query: q.query } : {}),
      ...(q.from ? { from: q.from.split(',').map(item => item.trim()).filter(Boolean) } : {}),
      ...(q.unreadOnly === '1' || q.unreadOnly === 'true' ? { unreadOnly: true } : {}),
      ...(q.flaggedOnly === '1' || q.flaggedOnly === 'true' ? { flaggedOnly: true } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
      ...(q.pageToken ? { pageToken: q.pageToken } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Params: { accountId: string; messageId: string }; Querystring: { html?: string } }>(
    '/api/mail/accounts/:accountId/messages/:messageId',
    async request => mail.getMessage(
      request.params.accountId,
      request.params.messageId,
      { html: request.query.html !== '0' && request.query.html !== 'false' },
      headerLocale(request.headers['accept-language']),
    ),
  );

  app.get<{ Params: { accountId: string; threadId: string }; Querystring: { html?: string } }>(
    '/api/mail/accounts/:accountId/threads/:threadId',
    async request => mail.getThread(
      request.params.accountId,
      request.params.threadId,
      { html: request.query.html !== '0' && request.query.html !== 'false' },
      headerLocale(request.headers['accept-language']),
    ),
  );

  app.get<{ Params: { accountId: string; messageId: string; attachmentId: string } }>(
    '/api/mail/accounts/:accountId/attachments/:messageId/:attachmentId',
    async (request, reply) => {
      const file = await mail.downloadAttachment(
        request.params.accountId,
        request.params.messageId,
        request.params.attachmentId,
        headerLocale(request.headers['accept-language']),
      );
      const safeName = file.filename.replace(/["\r\n]/g, '_');
      return reply
        .header('content-type', file.mimeType || 'application/octet-stream')
        .header('content-disposition', `attachment; filename="${safeName}"`)
        .header('x-content-type-options', 'nosniff')
        .send(file.data);
    },
  );

  app.get<{ Params: { accountId: string }; Querystring: { limit?: string; pageToken?: string } }>(
    '/api/mail/accounts/:accountId/drafts',
    async request => mail.listDrafts(
      request.params.accountId,
      {
        ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
        ...(request.query.pageToken ? { pageToken: request.query.pageToken } : {}),
      },
      headerLocale(request.headers['accept-language']),
    ),
  );

  app.post<{ Params: { accountId: string } }>('/api/mail/accounts/:accountId/drafts', async request => (
    mail.createDraft(request.params.accountId, jsonBody<MailDraftInput>(request.body), headerLocale(request.headers['accept-language']))
  ));

  app.patch<{ Params: { accountId: string; draftId: string } }>('/api/mail/accounts/:accountId/drafts/:draftId', async request => (
    mail.updateDraft(request.params.accountId, request.params.draftId, jsonBody<MailDraftInput>(request.body), headerLocale(request.headers['accept-language']))
  ));

  app.delete<{ Params: { accountId: string; draftId: string } }>('/api/mail/accounts/:accountId/drafts/:draftId', async request => {
    await mail.deleteDraft(request.params.accountId, request.params.draftId, headerLocale(request.headers['accept-language']));
    return { ok: true };
  });

  app.post<{ Params: { accountId: string } }>('/api/mail/accounts/:accountId/messages/modify', async request => {
    await mail.modifyMessages(request.params.accountId, jsonBody<MailModifyInput>(request.body), headerLocale(request.headers['accept-language']));
    return { ok: true };
  });

  app.post<{ Params: { accountId: string } }>('/api/mail/accounts/:accountId/messages/trash', async request => {
    const body = jsonBody<{ messageIds: string[]; confirmed?: boolean }>(request.body);
    await mail.trashMessagesConfirmed(request.params.accountId, body.messageIds ?? [], { confirmed: body.confirmed === true }, headerLocale(request.headers['accept-language']));
    return { ok: true };
  });

  app.post<{ Params: { accountId: string; draftId: string } }>('/api/mail/accounts/:accountId/drafts/:draftId/send', async request => {
    const body = jsonBody<{ sendTime?: string; confirmed?: boolean }>(request.body);
    return mail.sendDraftConfirmed(request.params.accountId, request.params.draftId, { confirmed: body.confirmed === true, ...(body.sendTime ? { sendTime: body.sendTime } : {}) }, headerLocale(request.headers['accept-language']));
  });

  app.post<{ Params: { accountId: string; messageId: string } }>('/api/mail/accounts/:accountId/messages/:messageId/receipt', async request => {
    const body = jsonBody<{ action: 'send' | 'decline'; confirmed?: boolean }>(request.body);
    if (body.action !== 'send' && body.action !== 'decline') throw new AppError('INVALID_INPUT', 'action must be "send" or "decline"', 400);
    await mail.respondReceiptConfirmed(request.params.accountId, request.params.messageId, body.action, { confirmed: body.confirmed === true }, headerLocale(request.headers['accept-language']));
    return { ok: true };
  });
}
