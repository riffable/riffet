import { useLingui } from '@lingui/react/macro';
import type { NativeStatus, SessionControlSnapshot } from '@contracts';
import type { FeedbackMessage } from '@/components/ui/feedback-notice';
import { HAN } from '@/lib/errors';
import { presentFailure } from '../session/failurePresentation';
import { nativeTaskOutcome } from '../session/delivery';
import { hasDeliveryError } from '../../../../../packages/timeline/src/standing';
import type { connectionNoticeState } from '../session/transcriptLoad';
import type { useSessionSync } from '../session/useSessionSync';
import type { SessionView } from '../state/navStore';

type NativeSync = ReturnType<typeof useSessionSync>;
type TurnProgress = NonNullable<SessionControlSnapshot['activeTurn']>['progress'];

/** Whether an unparsed transcript status should surface as a history sync warning (matches iOS/macOS startup gating). */
export function isTranscriptUnparsedDegraded({ status, statusKnown, starting, sendingInitial }: {
  status: NativeStatus;
  statusKnown: boolean;
  starting: boolean;
  sendingInitial: boolean | undefined;
}): boolean {
  return !status.history && status.transcript === 'unparsed' && statusKnown && !starting && !sendingInitial;
}

/**
 * Where each piece of the conversation's feedback is said, once: the standing rows above the composer
 * (connection, launch failure), the floating ones over the transcript, the history's own error, and the
 * startup and info notices. A notice already said by its owner is not mirrored again.
 */
export function useNativeSessionNotices({ native, sessionError, sessionId, projectId, live, backendLabel, view, phase, connectionNotice, providerFailureOwnedByAction, requiredActionDiagnostic, terminalNoticeOwnedByBlockage, mobileViewport, archived, starting, sendingInitial, terminalBound, working, progressVisible, turnProgress }: {
  native: NativeSync;
  sessionError: string | undefined;
  sessionId: string;
  projectId: string | undefined;
  live: boolean;
  backendLabel: string;
  view: SessionView;
  phase: NativeStatus['phase'];
  connectionNotice: ReturnType<typeof connectionNoticeState>;
  providerFailureOwnedByAction: boolean;
  requiredActionDiagnostic: string | undefined;
  terminalNoticeOwnedByBlockage?: boolean;
  mobileViewport: boolean;
  archived: boolean;
  starting: boolean;
  sendingInitial: boolean | undefined;
  terminalBound: boolean;
  working: boolean;
  progressVisible: boolean;
  turnProgress: TurnProgress | undefined;
}) {
  const { t } = useLingui();
  const activeTurn = native.control?.activeTurn;
  const runOwns = (message: string | undefined) => Boolean(message && native.runs.some(run => run.native
    && (run.error === message || run.native.diagnostic?.message === message)
    && (hasDeliveryError(run) || nativeTaskOutcome(run))));
  // A send owns what its launch did: its row shows the failure and the way back, so the conversation does not
  // say it again (one place per failure, DECISIONS 2026-11-12). The row is there before the launch, so nothing flashes.
  const sendOwnsLaunch = Boolean(native.control?.inbox.some(entry => entry.kind === 'message'));
  const failureNotice = !live && !sendOwnsLaunch && !runOwns(sessionError) ? sessionError : undefined;
  // A reason in English is the CLI's or the server's diagnostic: the row says what happened, the reason sits behind 详情.
  const failureMessage = failureNotice === undefined ? undefined
    : HAN.test(failureNotice) ? { text: failureNotice } : { text: t`${backendLabel} 无法启动`, detail: failureNotice };
  const degraded = isTranscriptUnparsedDegraded({ status: native.status, statusKnown: native.statusKnown, starting, sendingInitial })
    ? t`无法解析 ${backendLabel} 的会话存储，请查看后端版本与诊断信息。`
    : undefined;
  const historyLoad = native.historyLoad.state !== 'error' && degraded ? { state: 'error' as const, message: degraded } : native.historyLoad;
  const historyNotice = view === 'chat' && historyLoad.state === 'error' ? historyLoad.message : undefined;
  const feedbackScope = `${location.origin}:${projectId ?? ''}:${sessionId}`;
  const banners: FeedbackMessage[] = [];
  const displayedNotices = new Set(historyNotice ? [historyNotice] : []);
  if (requiredActionDiagnostic) displayedNotices.add(requiredActionDiagnostic);
  if (native.statusKnown && !archived) {
    // Where the header's pill already offers the one action, a row here only repeats it; the row
    // stays for a detail the pill cannot hold, and on a phone, whose header pill is not a button.
    if ((connectionNotice === 'failed' && !providerFailureOwnedByAction) || connectionNotice === 'conflict') {
      const connectionCopy = connectionNotice === 'conflict' ? t`连接冲突` : t`连接已断开`;
      const connectionDetail = native.status.connection?.message;
      if (!runOwns(connectionDetail) && (connectionNotice === 'conflict' || connectionDetail || mobileViewport) && (!historyNotice || historyNotice !== connectionDetail)) {
        // The backend's reason is an untranslated diagnostic: the notice says what happened, the reason sits behind 详情.
        banners.push({ id: `connection:${connectionDetail || connectionCopy}`, tone: 'warning', text: connectionCopy, ...(connectionDetail ? { detail: connectionDetail } : {}) });
        if (connectionDetail) displayedNotices.add(connectionDetail);
      }
    } else if (!starting && !sendingInitial && !connectionNotice && (failureNotice || mobileViewport && terminalBound && !live)) {
      const text = failureNotice ?? t`${backendLabel} 当前未运行。`;
      banners.push({ id: `session:${text}`, tone: failureNotice ? 'danger' : 'warning', text, ...failureMessage });
      if (failureNotice) displayedNotices.add(failureNotice);
    }
  }
  // During startup an info notice can explain a long wait. Other info goes in the header's info.
  const suppressedByTerminalBlockage = Boolean(
    terminalNoticeOwnedByBlockage && native.status.noticeLevel === 'warning'
    && (native.status.requiredAction?.reason === 'terminal' || native.control?.blockage?.context?.cause === 'composer_draft'),
  );
  const statusNotice = suppressedByTerminalBlockage || runOwns(native.status.notice) ? undefined : native.status.notice;
  const startupNotice = phase === 'starting' && !archived && native.status.noticeLevel === 'info' ? statusNotice : undefined;
  const infoNotice = !startupNotice && native.status.noticeLevel === 'info' ? statusNotice : undefined;
  // Status arrives ahead of control. Avoid creating the floating mirror while the same turn's
  // new retry details are on their way to the progress row.
  const statusProgress = native.status.turnProgress;
  const retryDiagnostic = turnProgress?.kind === 'retrying' ? turnProgress.detail
    : progressVisible && statusProgress?.kind === 'retrying' && statusProgress.turnId === activeTurn?.nativeTurnId ? statusProgress.detail : undefined;
  // Session feedback belongs outside the transcript. Keep suppressing mirrors from older backends
  // only when the detailed reason is already visible in its connection or history owner.
  const sessionNotices = [
    { text: failureNotice, tone: 'danger' as const },
    { text: native.status.noticeLevel === 'info' || (native.status.noticeLevel === 'warning' && statusNotice === retryDiagnostic) ? undefined : statusNotice, tone: native.status.noticeLevel === 'error' ? 'danger' as const : 'warning' as const },
  ].filter((notice): notice is typeof notice & { text: string } => {
    if (!notice.text || displayedNotices.has(notice.text)) return false;
    displayedNotices.add(notice.text);
    return true;
  });
  const standingNotices: FeedbackMessage[] = [
    ...banners,
    // The banner above and this row are one failure: one id, so a hand-over between them is not a second
    // notice. Only the banner offers 恢复会话; while a start or a first send is under way the row does not.
    ...sessionNotices.filter(notice => notice.text === failureNotice).map(notice => ({ ...notice, ...failureMessage, id: `session:${notice.text}` })),
  ];
  const transientNotices: FeedbackMessage[] = sessionNotices.filter(notice => notice.text !== failureNotice)
    .map(notice => {
      const presented = presentFailure(notice.text, undefined, { retrying: working });
      return {
        id: presented.kind ? `native:${presented.kind}` : `native:${notice.text}`,
        tone: notice.tone,
        text: presented.summary,
        ...(presented.detail ? { detail: presented.detail } : {}),
      };
    });
  return { historyLoad, feedbackScope, banners, standingNotices, transientNotices, startupNotice, infoNotice };
}
