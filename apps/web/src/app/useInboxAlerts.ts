import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentMember, RiffetNotice, Session } from '@contracts';
import { plainMarkdownText } from '@/lib/markdown-preview';
import type { NavPage } from './state/navStore';
import { SEEN_REPORT_DELAY_MS, useApprovals, useStores } from './state/stores';
import type { InboxAlertItem } from './work-items/InboxAlertDock';

function resolveNoticeMember(notice: RiffetNotice, sessions: readonly Session[], members: readonly AgentMember[]): AgentMember | undefined {
  const active = members.filter((item) => !item.archivedAt);
  const source = notice.sessionId ? sessions.find((item) => item.id === notice.sessionId) : undefined;
  if (source?.origin?.kind === 'call') {
    // A call's waiting alert carries the caller as `senderName`; keep the caller's member avatar when a team member placed the call.
    return notice.senderName ? active.find((item) => item.name === notice.senderName) : undefined;
  }
  if (source?.agentMemberId) {
    const byId = active.find((item) => item.id === source.agentMemberId);
    if (byId) return byId;
  }
  if (source) {
    const byProject = active.find((item) => item.scope.kind !== 'project' && item.projectId === source.projectId);
    if (byProject) return byProject;
  }
  if (notice.senderName) {
    const byName = active.find((item) => item.name === notice.senderName);
    if (byName) return byName;
  }
  return undefined;
}

/**
 * New approvals and unread notices, shown as floating alerts and, when allowed, as browser
 * notifications. An alert goes away once read, resolved or deleted, and when the reader enters the
 * inbox or the conversation it is about.
 */
export function useInboxAlerts({ sessions, teamMembers, inboxOpen, anyPageOpen, settingsOpen, selectedSessionId, activeMember, notifications, openSessionById, openPage }: {
  sessions: Session[];
  teamMembers: AgentMember[];
  inboxOpen: boolean;
  anyPageOpen: boolean;
  settingsOpen: boolean;
  selectedSessionId: string;
  activeMember: AgentMember | undefined;
  notifications: boolean | undefined;
  openSessionById: (id: string) => void;
  openPage: (page: NavPage) => void;
}) {
  const { approvals: approvalsStore } = useStores();
  const approvalsList = useApprovals((state) => state.approvals);
  const inboxNotices = useApprovals((state) => state.notices);
  const inboxQuestions = useApprovals((state) => state.questions);
  const approvalsLoaded = useApprovals((state) => state.loaded);
  const [inboxAlerts, setInboxAlerts] = useState<InboxAlertItem[]>([]);
  const seenInboxRef = useRef<Set<string> | undefined>(undefined);

  const openNoticeFromAlert = useCallback((notice: RiffetNotice) => {
    if (notice.sessionId) {
      if (notice.kind === 'waiting') {
        if (!notice.readAt) void approvalsStore.markNoticeRead(notice.id);
      } else {
        void approvalsStore.markSessionNoticesRead(notice.sessionId);
      }
      openSessionById(notice.sessionId);
    } else {
      if (!notice.readAt) void approvalsStore.markNoticeRead(notice.id);
      openPage('inbox');
    }
  }, [approvalsStore, openSessionById, openPage]);

  const markNoticeReadFromAlert = useCallback((notice: RiffetNotice) => {
    if (!notice.readAt) void approvalsStore.markNoticeRead(notice.id);
  }, [approvalsStore]);

  const dismissInboxAlert = useCallback((key: string) => {
    setInboxAlerts((current) => current.filter((item) => item.key !== key));
  }, []);

  const onUserMenuOpenChange = useCallback((open: boolean) => {
    if (open) setInboxAlerts([]);
  }, []);

  const isViewingNotice = useCallback((notice: RiffetNotice, member: AgentMember | undefined): boolean => {
    if (inboxOpen) return true;
    if (anyPageOpen) return false;
    if (selectedSessionId && notice.sessionId === selectedSessionId) return true;
    if (activeMember && activeMember.sessionMode === 'continuous' && member && activeMember.id === member.id) {
      if (!notice.sessionId || notice.sessionId === activeMember.mainSessionId) return true;
    }
    return false;
  }, [inboxOpen, anyPageOpen, selectedSessionId, activeMember]);

  const inboxContextRef = useRef({
    sessions,
    teamMembers,
    inboxOpen,
    notifications,
    isViewingNotice,
    openNoticeFromAlert,
    openPage,
  });
  inboxContextRef.current = {
    sessions,
    teamMembers,
    inboxOpen,
    notifications,
    isViewingNotice,
    openNoticeFromAlert,
    openPage,
  };

  useEffect(() => {
    if (!approvalsLoaded) return;
    const keys = new Set([
      ...approvalsList.map((item) => `approval:${item.pluginId}:${item.id}`),
      ...inboxNotices.filter((item) => !item.readAt).map((item) => `notice:${item.id}`),
      ...inboxQuestions.map((item) => `question:${item.id}`),
    ]);
    // Drop any floating alerts that have since been read, resolved, or deleted.
    setInboxAlerts((current) => {
      const next = current.filter((item) => keys.has(item.key));
      return next.length === current.length ? current : next;
    });

    const previous = seenInboxRef.current;
    seenInboxRef.current = keys;
    if (!previous) return;

    const ctx = inboxContextRef.current;
    const pushNativeNotification = (tag: string, body: string, onClick: () => void) => {
      if (ctx.notifications === true && 'Notification' in window && Notification.permission === 'granted') {
        try {
          const notification = new Notification('Riffet', { body, tag });
          notification.onclick = () => { window.focus(); onClick(); };
        } catch { /* ignore */ }
      }
    };

    const incoming: InboxAlertItem[] = [];
    for (const item of approvalsList) {
      const key = `approval:${item.pluginId}:${item.id}`;
      if (previous.has(key)) continue;
      if (!ctx.inboxOpen) incoming.push({ key, kind: 'approval', approval: item });
      if (!ctx.inboxOpen || document.visibilityState === 'hidden') {
        pushNativeNotification(key, item.title, () => ctx.openPage('inbox'));
      }
    }
    for (const notice of inboxNotices) {
      if (notice.readAt) continue;
      const key = `notice:${notice.id}`;
      if (previous.has(key)) continue;
      const member = resolveNoticeMember(notice, ctx.sessions, ctx.teamMembers);
      const suppressed = ctx.isViewingNotice(notice, member);
      if (!suppressed) incoming.push({ key, kind: 'notice', notice, ...(member ? { member } : {}) });
      if (!suppressed || document.visibilityState === 'hidden') {
        const summary = plainMarkdownText(notice.title || notice.body, { singleLine: true });
        const headline = [member?.name || notice.senderName, summary].filter(Boolean).join(' · ').slice(0, 120);
        pushNativeNotification(key, headline, () => ctx.openNoticeFromAlert(notice));
      }
    }
    // A question waits in the inbox until answered, so it gets the browser notification and the count, no floating alert.
    for (const question of inboxQuestions) {
      const key = `question:${question.id}`;
      if (previous.has(key) || (ctx.inboxOpen && document.visibilityState === 'visible')) continue;
      const headline = [question.senderName, question.text].filter(Boolean).join(' · ').slice(0, 120);
      pushNativeNotification(key, headline, () => ctx.openPage('inbox'));
    }
    if (incoming.length > 0) {
      // Latest arrival sits on top of the stack; older unread items peek behind it.
      setInboxAlerts((current) => {
        const incomingKeys = new Set(incoming.map((item) => item.key));
        return [...incoming.reverse(), ...current.filter((item) => !incomingKeys.has(item.key))];
      });
    }
  }, [approvalsLoaded, approvalsList, inboxNotices, inboxQuestions]);

  // Dismiss matching floating alerts as soon as the reader enters Inbox or the target conversation.
  useEffect(() => {
    setInboxAlerts((current) => {
      if (current.length === 0) return current;
      if (inboxOpen) return [];
      const next = current.filter((item) => item.kind !== 'notice' || !isViewingNotice(item.notice, item.member));
      return next.length === current.length ? current : next;
    });
  }, [inboxOpen, isViewingNotice]);

  // Consume unread message notices for the active conversation once the window is visible and focused.
  const hasUnreadSessionMessage = useMemo(
    () => Boolean(selectedSessionId) && inboxNotices.some((item) => !item.readAt && item.kind !== 'waiting' && item.sessionId === selectedSessionId),
    [inboxNotices, selectedSessionId],
  );
  useEffect(() => {
    if (!approvalsLoaded || !hasUnreadSessionMessage || !selectedSessionId || inboxOpen || anyPageOpen || settingsOpen) return;
    let timer: number | undefined;
    const canConsume = () => document.visibilityState === 'visible' && document.hasFocus();
    const schedule = () => {
      if (timer !== undefined || !canConsume()) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!canConsume()) return;
        void approvalsStore.markSessionNoticesRead(selectedSessionId);
      }, SEEN_REPORT_DELAY_MS);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('focus', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('focus', schedule);
    };
  }, [approvalsLoaded, hasUnreadSessionMessage, selectedSessionId, inboxOpen, anyPageOpen, settingsOpen, approvalsStore]);

  const unreadNoticeCount = useMemo(() => inboxNotices.filter((item) => !item.readAt).length, [inboxNotices]);
  const inboxUnreadCount = inboxQuestions.length + approvalsList.length + unreadNoticeCount;

  return { inboxAlerts, inboxUnreadCount, openNoticeFromAlert, markNoticeReadFromAlert, dismissInboxAlert, onUserMenuOpenChange };
}
