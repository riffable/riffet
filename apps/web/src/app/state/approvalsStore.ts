import type { PluginApproval, RiffetNotice, SessionQuestion } from '@contracts';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { createStore } from '@/lib/store';
import type { ListsStore } from './listsStore';

/** A burst of pushes costs one read. */
const PUSH_DEBOUNCE_MS = 250;

export interface ApprovalsState {
  /** Actionable write approvals plugins ask the owner to confirm (`host.approvals`). */
  approvals: PluginApproval[];
  /** Explicit messages sent to the owner's Inbox (team members' `notify_user`, wake-ups, plugin notices). */
  notices: RiffetNotice[];
  /** Questions conversations outside a task wait on (`ask_user`); task questions stay on their task. */
  questions: SessionQuestion[];
  /** True once the initial read has completed, so clients only alert on items arriving afterwards. */
  loaded: boolean;
}

const keyOf = (approval: Pick<PluginApproval, 'pluginId' | 'id'>) => `${approval.pluginId}\n${approval.id}`;

/**
 * The Riffet Inbox store: actionable plugin approvals + explicit user-facing messages (`notices`).
 * Deliberately excludes work-item board status transitions so the Inbox stays high-signal.
 */
export function createApprovalsStore(lists: Pick<ListsStore, 'onPluginApprovals' | 'onInbox'>) {
  const store = createStore<ApprovalsState>({ approvals: [], notices: [], questions: [], loaded: false });
  let timer: number | undefined;
  let ticket = 0;

  const read = async () => {
    const begun = ++ticket;
    const [approvalsResult, noticesResult, questionsResult] = await Promise.allSettled([
      api.pluginApprovals(),
      api.inboxNotices(),
      api.inboxQuestions(),
    ]);
    if (begun !== ticket) return;
    const current = store.get();
    const approvals = approvalsResult.status === 'fulfilled'
      ? approvalsResult.value.approvals
      : approvalsResult.reason instanceof HttpError && approvalsResult.reason.status === 404
        ? []
        : current.approvals;
    const notices = noticesResult.status === 'fulfilled'
      ? noticesResult.value.notices
      : noticesResult.reason instanceof HttpError && noticesResult.reason.status === 404
        ? []
        : current.notices;
    const questions = questionsResult.status === 'fulfilled'
      ? questionsResult.value.questions
      : questionsResult.reason instanceof HttpError && questionsResult.reason.status === 404
        ? []
        : current.questions;
    store.set({ approvals, notices, questions, loaded: true });
  };
  const later = () => { window.clearTimeout(timer); timer = window.setTimeout(() => void read(), PUSH_DEBOUNCE_MS); };

  lists.onPluginApprovals(later);
  lists.onInbox(later);
  void read();

  return {
    ...store,
    reload: read,
    /** The decision's result is shown by the caller; a decided approval leaves the list at once, a refused one stays. */
    async decide(approval: PluginApproval, actionId: string) {
      const result = await api.decidePluginApproval(approval.pluginId, approval.id, { actionId });
      ticket += 1;
      store.set((current) => ({ approvals: current.approvals.filter((entry) => keyOf(entry) !== keyOf(approval)) }));
      return result;
    },
    /** One answer per question, so its id is the command id and a retry sends nothing twice. Failure is the caller's to show. */
    async answerQuestion(question: SessionQuestion, text: string) {
      await api.answerInboxQuestion(question.id, { text, commandId: question.id });
      ticket += 1;
      store.set((current) => ({ questions: current.questions.filter((entry) => entry.id !== question.id) }));
    },
    /** Closes an open question without messaging or waking its conversation. */
    async dismissQuestion(id: string) {
      await api.dismissInboxQuestion(id);
      ticket += 1;
      store.set((current) => ({ questions: current.questions.filter((entry) => entry.id !== id) }));
    },
    async markNoticeRead(id: string) {
      ticket += 1;
      const now = new Date().toISOString();
      store.set((current) => ({
        notices: current.notices.map((entry) => (entry.id === id && !entry.readAt ? { ...entry, readAt: now } : entry)),
      }));
      try {
        const { notice } = await api.markInboxNoticeRead(id);
        store.set((current) => ({
          notices: current.notices.map((entry) => (entry.id === id ? notice : entry)),
        }));
      } catch {
        void read();
      }
    },
    async markAllNoticesRead() {
      ticket += 1;
      const now = new Date().toISOString();
      store.set((current) => ({
        notices: current.notices.map((entry) => (entry.readAt ? entry : { ...entry, readAt: now })),
      }));
      try { await api.markAllInboxNoticesRead(); } catch { void read(); }
    },
    async markSessionNoticesRead(sessionId: string, options?: { includeWaiting?: boolean }) {
      const includeWaiting = options?.includeWaiting === true;
      const now = new Date().toISOString();
      let changed = false;
      const current = store.get();
      const next = current.notices.map((entry) => {
        if (entry.sessionId !== sessionId || entry.readAt) return entry;
        if (!includeWaiting && entry.kind === 'waiting') return entry;
        changed = true;
        return { ...entry, readAt: now };
      });
      if (!changed) return;
      ticket += 1;
      store.set({ notices: next });
      try { await api.markSessionInboxNoticesRead(sessionId, includeWaiting); } catch { void read(); }
    },
    async deleteNotice(id: string) {
      ticket += 1;
      store.set((current) => ({ notices: current.notices.filter((entry) => entry.id !== id) }));
      try { await api.deleteInboxNotice(id); } catch { void read(); }
    },
  };
}
