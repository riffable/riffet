import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { canSteerInput, type NativeBackendCapabilities, type Run, type Session } from '@contracts';
import { Button } from '@/components/ui/button';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { api } from '@/lib/api';
import { sessionBackend, useBackendLabel } from '@/lib/backends';
import { parseSelection } from '@/lib/models';
import { errorMessage } from '@/lib/utils';
import { useSettings } from '../state/stores';
import { inboxActionsByRun } from '../terminal/nativeSessionState';
import { Composer } from './Composer';
import { QueueDock } from './ComposerDock';
import { readComposerRunningBehavior } from './composerRunning';
import { SessionMarksContext } from './marks';
import { NativeInteractionCard } from './NativeInteractionCard';
import { splitQuotes } from './quotes';
import { useComposerOverlayHeight } from './sessionLayout';
import type { TranscriptScrollHandle } from './useTranscriptScroll';
import { TranscriptView } from './TranscriptView';
import { AnswerBringBackContext, WorkingIndicator } from './Timeline';
import { useSessionSync } from './useSessionSync';
import { useSessionTranscript } from './useSessionTranscript';
import { ImageSourceContext, sessionImageSource } from './imageSource';
import { FileAccessContext } from './fileAccess';
import { SubagentContext, SubagentStoreContext, NativeJobStoreContext } from './subagents';
import { ActivityContext, useActivityControls } from './Activities';
import { isInFlight, runStatusIn } from '../../../../../packages/timeline/src/standing';

/** Mount by session id. The host owns navigation and the choice of model catalog.
 * transcript, receipts, interaction and stop all follow the same native session. */
export function EmbeddedConversation({
  session, initialRun, enterBehavior, onSessionChanged, onBringBack, renderModel,
  capabilities, composePrompt, allowInteract, compact, onSettled, onSubmitStart, beforeComposer, onOpenSession,
}: {
  session: Session;
  initialRun?: Run;
  enterBehavior?: string;
  onSessionChanged: (session: Session) => void;
  onBringBack?: (text: string) => void;
  renderModel?: (disabled: boolean, setModel: (model: string) => void) => ReactNode;
  capabilities?: NativeBackendCapabilities;
  composePrompt?: (text: string) => string;
  /** Enable inline interaction approvals and steering without wrapping prompts in a custom formatter. */
  allowInteract?: boolean;
  /** Omit model picker and auto-focus when embedded as a secondary participant view. */
  compact?: boolean;
  onSettled?: () => void;
  onSubmitStart?: () => void;
  beforeComposer?: ReactNode;
  onOpenSession?: () => void;
}) {
  const { t } = useLingui();
  const [container, containerRef] = useState<HTMLDivElement | null>(null);
  const aboveOverlayRef = useComposerOverlayHeight(container);
  const [error, setError] = useState('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const labelOf = useBackendLabel();
  const scroll = useRef<TranscriptScrollHandle>(null);
  const runningBehavior = useSettings(settings => settings.composerRunningBehavior);
  const [restoreDraft, setRestoreDraft] = useState<{ text: string; attachments: []; onPersisted?: () => void; nonce: number }>();
  const consumeRestoreDraft = useCallback((consumed: object) => setRestoreDraft((current) => current === consumed ? undefined : current), []);
  const native = useSessionSync(session, { onSessionChanged, onError: setError, notificationsEnabled: false, initialRun, capabilities });
  const activeTurn = native.control?.activeTurn;
  const stopping = native.interrupting || activeTurn?.phase === 'stopping';
  const interactive = Boolean(composePrompt || allowInteract);
  const delivering = interactive && (native.control
    ? native.control.inbox.some(entry => entry.placement === 'sending' && entry.status !== 'failed' && entry.status !== 'uncertain')
    : native.runs.some(isInFlight));
  const working = stopping || native.sending || delivering || (native.control ? Boolean(activeTurn)
    : native.status.phase === 'busy' || native.runs.some(run => run.native ? runStatusIn(run, 'running') : run.state === 'running'));
  const busy = stopping || (working && activeTurn?.phase !== 'attention');
  const turnProgress = !stopping && native.connected && !native.status.interaction && !native.status.requiredAction
    && activeTurn?.phase === 'running' ? activeTurn.progress : undefined;
  // The first run seeds the transcript before the stream opens. Only the server can
  // tell us it is idle. Report once per transition, even if the host re-renders.
  const settled = native.loaded && native.statusKnown && native.connected && !working
    && !native.control?.inbox.some(entry => entry.status === 'queued')
    && native.status.phase !== 'starting' && native.status.phase !== 'attention'
    && !native.status.interaction && !native.status.requiredAction;
  const settledCallback = useRef(onSettled);
  settledCallback.current = onSettled;
  useEffect(() => { if (settled) settledCallback.current?.(); }, [settled]);

  const transcript = useSessionTranscript(native, { working, busy, compacting: false });
  const activities = useActivityControls(session.id, () => native.activities);
  const source = useMemo(() => sessionImageSource(session.projectId, session.id), [session.projectId, session.id]);
  const interaction = interactive && !session.archivedAt ? native.status.interaction : undefined;
  const attention = interactive && (native.status.requiredAction || native.status.phase === 'attention');
  const connection = native.status.connection;
  const providerError = interactive && (connection?.state === 'failed' || connection?.state === 'conflict')
    ? connection.message || session.error : undefined;
  const blocked = switchingModel || !native.connected || native.hasUnknownSubmission || Boolean(session.archivedAt);
  const canSteer = interactive && !blocked && !stopping && !native.hasUncertainSubmission && !session.configPending
    && !interaction && !attention && (!connection || connection.state === 'connected')
    && Boolean(activeTurn?.canSteer ?? (capabilities?.supportsSteer && native.status.activeTurn));
  const intent = canSteer ? readComposerRunningBehavior(runningBehavior) : 'queue';
  const queued = useMemo(() => transcript.queuedRuns.map(run => ({
    ...run, prompt: splitQuotes(run.native?.input.text ?? run.prompt).body || run.prompt,
  })), [transcript.queuedRuns]);
  const actions = useMemo(() => queued.length ? inboxActionsByRun(native.control, native.runs) : undefined, [queued, native.control, native.runs]);
  const queuedRun = (id: string, act: (run: Run) => Promise<unknown>) => {
    const run = transcript.queuedRuns.find(item => item.id === id);
    if (run) void act(run);
  };
  const composerError = error && error !== providerError ? error : undefined;
  return <div ref={containerRef} className="relative flex min-h-0 flex-1 flex-col">
    <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex flex-col gap-2 px-3">
      <FeedbackNotice scope={session.id} tone="warning" floating dismissible={false}
        message={!interaction?.actions.length && attention && onOpenSession ? t`等待处理` : undefined}
        action={() => onOpenSession && <Button size="xs" variant="secondary" onClick={onOpenSession}>{t`打开会话`}</Button>} />
      <FeedbackNotice scope={session.id} message={providerError} tone="danger" floating dismissible={false} />
    </div>
    <SessionMarksContext.Provider value={undefined}>
    <AnswerBringBackContext.Provider value={onBringBack}>
    <ImageSourceContext.Provider value={source}>
    <FileAccessContext.Provider value={{ projectId: session.projectId }}>
    <SubagentContext.Provider value={null}>
    <SubagentStoreContext.Provider value={native.subagents}>
    <NativeJobStoreContext.Provider value={native.jobs}>
    <ActivityContext.Provider value={activities}>
      <TranscriptView
        scrollHandleRef={scroll}
        embedded
        sessionId={session.id}
        timeline={transcript.visibleTimeline}
        timelineVersion={native.timelineVersion}
        pendingConfirmationCount={interaction?.actions.length ? 1 : 0}
        resetVersion={native.resetVersion}
        loaded={native.loaded}
        catchingUp={native.catchingUp}
        historyLoad={native.historyLoad}
        onRetryHistory={native.retryConnection}
        running={working}
        activeTurnId={native.status.activeTurnId}
        onOpenPath={() => {}}
        hasMoreHistory={native.history?.hasMore}
        loadingEarlier={native.loadingHistory}
        onLoadEarlier={native.loadOlder}
        hasMoreLater={native.hasMoreLater}
        loadingLater={native.loadingLater}
        onLoadLater={native.loadLater}
        onReaderEnd={native.readerAtEnd}
        onJumpToLatest={native.jumpToLatest}
        onLoadTurn={native.loadTurn}
        onFind={native.findInLane}
        onLoadPlace={native.loadPlace}
        onExpandRow={native.expandRow}
        onRetryNativeRun={native.retryNativeRun}
        onCheckNativeRun={native.checkNativeRun}
        onContinueNativeRun={native.continueNativeRun}
        nativeRecoveries={native.recoveries}
        onCancelNativeRun={native.cancelNativeRun}
        onRestoreNativeRun={async run => {
          const restoredRun = await native.recoverNativeRun(run);
          if (restoredRun) setRestoreDraft({ text: restoredRun.text, attachments: [], onPersisted: restoredRun.onPersisted, nonce: Date.now() });
        }}
        progress={busy ? <WorkingIndicator connected={native.connected} label={stopping ? t`停止中` : undefined} progress={turnProgress} agentLabel={labelOf(sessionBackend(session))} /> : undefined}
      >
        {interaction?.actions.length ? (
          <div data-pending-confirmation>
            <NativeInteractionCard key={interaction.id} sessionId={session.id} interaction={interaction}
              connected={native.connected} onRespond={native.respondInteraction} onSync={native.syncInteraction} />
          </div>
        ) : null}
      </TranscriptView>
    </ActivityContext.Provider>
    </NativeJobStoreContext.Provider>
    </SubagentStoreContext.Provider>
    </SubagentContext.Provider>
    </FileAccessContext.Provider>
    </ImageSourceContext.Provider>
    </AnswerBringBackContext.Provider>
    </SessionMarksContext.Provider>
    {beforeComposer}
    <div className="flex min-h-0 shrink-0 flex-col gap-2 px-3 pb-3">
      <Composer
        projectId={session.projectId}
        serverObjectId={session.id}
        serverOffline={native.statusKnown && !native.connected}
        onRetryConnection={native.retryConnection}
        draftKey={session.id}
        autoFocus={!compact}
        embedded
        windowDrop={false}
        attachmentsAllowed={false}
        placeholder={interactive && busy ? t`输入下一条消息…` : t`输入消息`}
        steerPlaceholder={t`补充当前任务…`}
        submitIntent={intent}
        canSteerDraft={({ text }) => canSteerInput({ text: composePrompt?.(text || 'x') ?? text }, capabilities)}
        dock={interactive && queued.length > 0 && <QueueDock runs={queued} running={working} offline={!native.connected}
          inboxActions={actions} steerDisabled={!canSteer} steerUnlisted={false} sendUnlisted={false}
          pending={id => blocked || stopping || native.runActionIds.has(id) || native.hasPendingQueuedSteer(id)}
          onSteer={id => queuedRun(id, native.steerQueued)} onRemove={id => queuedRun(id, native.cancelNativeRun)}
          onSendNow={id => queuedRun(id, native.sendQueuedNow)} />}
        aboveOverlay={<FeedbackNotice scope={session.id} message={composerError} tone="danger" floating />}
        aboveOverlayRef={aboveOverlayRef}
        dockAttached={interactive && queued.length > 0}
        enterBehavior={enterBehavior}
        fileMentions={false}
        references={[]}
        onReferencesChange={() => {}}
        endPickers={compact || !renderModel ? undefined : renderModel(working || switchingModel || native.hasUnknownSubmission || Boolean(session.archivedAt), model => {
          setSwitchingModel(true); setError('');
          void api.nativeSetModel(session.id, model).then(onSessionChanged).catch(failure => setError(errorMessage(failure))).finally(() => setSwitchingModel(false));
        })}
        mobileSettingsLabel={interactive ? parseSelection(session.model).model : parseSelection(session.model).model.split(':').slice(2).join(':')}
        running={working}
        onStop={() => void native.cancel()}
        stopWhileSubmitting={native.mayStopStartingRun}
        stopping={stopping}
        stopDisabled={stopping || Boolean(session.archivedAt) || native.statusKnown && !native.connected
          || !native.mayStopStartingRun && (native.control ? activeTurn?.canStop !== true : native.status.phase !== 'busy' && native.status.phase !== 'attention')}
        submitDisabled={blocked || (interactive ? stopping || native.sending || Boolean(session.terminalHold) : working)}
        restoreDraft={restoreDraft}
        onRestoreDraftConsumed={consumeRestoreDraft}
        onSubmit={async (prompt, attachments, references, onStored) => {
          const text = composePrompt?.(prompt) ?? prompt;
          const submit = intent === 'steer' && canSteerInput({ text, attachments }, capabilities) ? native.steer : native.send;
          setError('');
          scroll.current?.followSent();
          return submit(text, attachments, references, () => {
            if (onStored && !onStored()) return false;
            onSubmitStart?.();
            return true;
          });
        }}
        onError={setError}
      />
    </div>
  </div>;
}
