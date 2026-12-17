import type { FastifyInstance } from 'fastify';
import type { InboxNoticeList, PluginApprovalDecision, PluginApprovalList, PluginApprovalResult, RiffetNotice, SessionQuestion, SessionQuestionList } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { canSessionAskUser } from '../session-audience.js';
import type { RouteDeps } from './deps.js';

/**
 * Riffet Inbox endpoints: plugin write approvals (`GET /api/plugin-approvals`) and explicit user-facing
 * notices (`GET /api/inbox/notices`, e.g. from team members calling `notify_user`). Global scope:
 * the link policy denies both to peers, and clients read only their entry server's inbox. Also the questions
 * conversations outside a task ask the owner (`GET /api/inbox/questions`, docs/TASK-BOARD.md §7).
 */
export function registerPluginApprovalRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { pluginApprovals, notices, store } = deps;
  const enrichNotice = (notice: RiffetNotice): RiffetNotice => {
    if (notice.senderName || !notice.sessionId) return notice;
    try {
      const session = store.getSession(notice.sessionId);
      const project = store.getProject(session.projectId);
      const member = deps.team?.()?.resolveFor(project, session);
      const senderName = member?.name || session.displayTitle || session.title;
      return senderName ? { ...notice, senderName } : notice;
    } catch {
      return notice;
    }
  };

  app.get('/api/plugin-approvals', async (): Promise<PluginApprovalList> => ({ approvals: pluginApprovals.list() }));
  /** The plugin does the write; its refusal is the answer and the approval stays. */
  app.post<{ Params: { pluginId: string; id: string }; Body: Partial<PluginApprovalDecision> }>('/api/plugin-approvals/:pluginId/:id/decide',
    async (request): Promise<PluginApprovalResult> => pluginApprovals.decide(request.params.pluginId, request.params.id, request.body?.actionId));

  // A question of an archived or disallowed conversation waits hidden: answering it would reopen put-away or sub-call work.
  const visible = (question: SessionQuestion): boolean => {
    try {
      const session = store.getSession(question.sessionId);
      return !session.archivedAt && canSessionAskUser(session);
    } catch { return false; }
  };
  app.get('/api/inbox/questions', async (): Promise<SessionQuestionList> => ({ questions: deps.questions.list().filter(visible) }));
  app.post<{ Params: { id: string }; Body: { text?: unknown; commandId?: unknown } }>('/api/inbox/questions/:id/answer',
    async (request): Promise<{ question: SessionQuestion }> => ({ question: await deps.questions.answer(request.params.id, request.body?.text, request.body?.commandId) }));
  app.delete<{ Params: { id: string } }>('/api/inbox/questions/:id', async (request) => {
    if (!deps.questions.dismiss(request.params.id)) throw new AppError('QUESTION_NOT_FOUND', 'This question is no longer open', 404);
    return { ok: true };
  });

  app.get('/api/inbox/notices', async (): Promise<InboxNoticeList> => ({ notices: notices.listAll().map(enrichNotice) }));
  app.post<{ Params: { id: string } }>('/api/inbox/notices/:id/read', async (request) => {
    const updated = notices.markRead(request.params.id);
    if (!updated) throw new AppError('NOTICE_NOT_FOUND', 'Notice not found', 404);
    return { notice: enrichNotice(updated) };
  });
  app.post('/api/inbox/notices/read-all', async () => ({ count: notices.markAllRead() }));
  app.post<{ Body: { sessionId?: unknown; includeWaiting?: unknown } }>('/api/inbox/notices/read-session', async (request) => {
    const sessionId = typeof request.body?.sessionId === 'string' ? request.body.sessionId.trim() : '';
    if (!sessionId || sessionId.length > 200) throw new AppError('INVALID_ARGUMENT', 'sessionId is required');
    return { count: notices.markSessionRead(sessionId, { includeWaiting: request.body?.includeWaiting === true }) };
  });
  app.delete<{ Params: { id: string } }>('/api/inbox/notices/:id', async (request) => {
    if (!notices.remove(request.params.id)) throw new AppError('NOTICE_NOT_FOUND', 'Notice not found', 404);
    return { ok: true };
  });
}
