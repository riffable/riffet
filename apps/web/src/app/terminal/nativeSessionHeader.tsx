import { useCallback, useContext, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconArrowRightLeft, IconBookmark, IconBookmarkMinus, IconBookmarkPlus, IconBookOpen, IconFileText, IconInfo, IconMessagesSquare, IconPlay, IconPuzzle, IconRotateCw, IconSleep, IconSquareArrowOutUpRight, IconSquareTerminal } from '@/components/icons';
import type { AssistantRunSummary, NativeActivity, NativeBackendCapabilities, NativeRuntimeAction, NativeStatus, RoomParticipant, RoomTurn, Session } from '@contracts';
import { DISCARD_PENDING_CONFIG_ACTION, isBuiltinBackendId } from '@contracts';
import { Button } from '@/components/ui/button';
import { Badge, Spinner, StatusPill } from '@/components/ui/controls';
import { OfflineStatusPill } from '@/components/ui/server-state';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { localizedText } from '@/lib/plugins';
import type { ViewEntry } from '@/plugins/catalog';
import type { TranscriptScrollHandle } from '../session/useTranscriptScroll';
import type { HeaderSlots } from '../Header';
import { SessionCalls, SessionDiscussions, SessionMemberRuns } from '../SessionInfo';
import { ActivityContext, type ActivityControls } from '../session/Activities';
import { FileAccessContext, type FileAccess } from '../session/fileAccess';
import { ImageSourceContext, type ImageSource } from '../session/imageSource';
import { SessionMarksSection } from '../session/marks';
import { activeRoomGuestState, RoomHeaderParticipants, RoomWaitingAlert, SessionRoomParticipants } from '../session/RoomParticipants';
import { ASSEMBLY_MS, useLingering, type SessionLayout } from '../session/sessionLayout';
import type { SessionOutput } from '../session/sessionAsideModel';
import { SessionWorkActions } from '../session/SessionWorkActions';
import { NativeJobStoreContext, SubagentContext, SubagentStoreContext, type SubagentRenderer } from '../session/subagents';
import type { connectionNoticeState } from '../session/transcriptLoad';
import type { useSessionReturn } from '../session/useSessionReturn';
import type { useSessionSync } from '../session/useSessionSync';
import type { useSessionTranscript } from '../session/useSessionTranscript';
import type { ViewSwitchPlacement } from '../session/viewPrefs';
import type { ServerAvailability } from '../state/serverAvailability';
import type { SessionView } from '../state/navStore';
import { TabChromeContext } from '../tabs/chrome';
import { useUi } from '../state/stores';
import { SessionOutputPill } from '../workspace/SessionOutputPill';
import { ViewSwitch } from './nativeSessionViews';

export type NativeSessionDialog = 'handoff' | 'automation' | 'share' | 'pdf';

interface NativeHeaderInput {
  renderHeader: (slots: HeaderSlots) => ReactNode;
  session: Session;
  transcriptScrollRef: RefObject<TranscriptScrollHandle | null>;
  onSessionChanged: (session: Session) => void;
  native: ReturnType<typeof useSessionSync>;
  backendCapabilities: NativeBackendCapabilities | undefined;
  serverAvailability: ServerAvailability;
  serverOffline: boolean;
  mobileViewport: boolean;
  layout: SessionLayout;
  assistant: boolean;
  archived: boolean;
  held: boolean;
  live: boolean;
  starting: boolean;
  sendingInitial: boolean | undefined;
  phase: NativeStatus['phase'];
  busy: boolean;
  working: boolean;
  silentConfigBoot: boolean;
  connectionNotice: ReturnType<typeof connectionNoticeState>;
  providerFailureOwnedByAction: boolean;
  knownRequiredAction: boolean;
  recognizedInteraction: boolean;
  unknownAttention: boolean;
  supportsTerminal: boolean;
  terminalLive: boolean;
  drawer: boolean;
  /** Opens the terminal over a subagent page as well: the reader asked for it. */
  openTerminal: () => void;
  approval: string;
  pickerBlocked: string | undefined;
  reopen: () => Promise<void>;
  reopenDisabled: boolean;
  repairingNativeModel: boolean;
  restartingBackend: boolean;
  restartBackend: () => Promise<void>;
  runtimeActionPending: boolean;
  runRuntimeAction: (action: NativeRuntimeAction) => Promise<void>;
  switchView: () => void;
  setDialog: (dialog: NativeSessionDialog) => void;
  view: SessionView;
  changeView: (view: SessionView) => void;
  switcher: boolean;
  placement: ViewSwitchPlacement;
  viewsKey: string;
  offered: ViewEntry[];
  subagentOpen: boolean;
  /** A subagent shown beside the conversation, in the side column's place. */
  subagentSplit: boolean;
  composerFullscreen: boolean;
  returnAction: ReturnType<typeof useSessionReturn>;
  liveOutputItems: readonly SessionOutput[];
  editingPaths: readonly string[];
  infoNotice: string | undefined;
  runningSubagents: number;
  activeMemberRuns: boolean;
  memberRuns: readonly AssistantRunSummary[];
  calledSessions: Session[];
  callerId: string | undefined;
  hasActiveCalls: boolean;
  discussionAllowed: boolean;
  openDiscussion: (thread: Session) => void;
  onInspectMemberRun: (run: AssistantRunSummary) => void;
  imageSource: ImageSource;
  fileAccess: FileAccess;
  renderer: SubagentRenderer;
  activityControls: ActivityControls;
  backgroundActivities: NativeActivity[];
  subagentBriefs: ReturnType<typeof useSessionTranscript>['subagentBriefs'];
  onOpenSession?: ((id: string, options?: { recordReturn?: boolean }) => void) | undefined;
  onOpenCall?: ((id: string) => void) | undefined;
  onOpenPath?: ((path: string, line?: number) => void) | undefined;
  onOpenOutputDiff?: ((output: SessionOutput) => void) | undefined;
  onOpenFollowDiff?: (() => void) | undefined;
  roomParticipants?: readonly RoomParticipant[] | undefined;
  roomTurns?: readonly RoomTurn[] | undefined;
  onOpenRoomSeat?: ((seatSessionId: string) => void) | undefined;
  onCancelRoomTurn?: ((turnId: string) => void | Promise<unknown>) | undefined;
  onMentionRoomParticipant?: ((participant: RoomParticipant) => void) | undefined;
  onAddRoomParticipant?: (() => void) | undefined;
}

/**
 * The conversation's header slots: the status beside the title, the alerts the reader can act on,
 * the 会话信息 panel and the ⋯ menu. Kept in one memo so a streamed frame, which the header does not
 * read, does not re-render it.
 */
export function useNativeSessionHeader({ renderHeader, session, transcriptScrollRef, onSessionChanged, native, backendCapabilities, serverAvailability, serverOffline, mobileViewport, layout, assistant, archived, held, live, starting, sendingInitial, phase, busy, working, silentConfigBoot, connectionNotice, providerFailureOwnedByAction, knownRequiredAction, recognizedInteraction, unknownAttention, supportsTerminal, terminalLive, drawer, openTerminal, approval, pickerBlocked, reopen, reopenDisabled, repairingNativeModel, restartingBackend, restartBackend, runtimeActionPending, runRuntimeAction, switchView, setDialog, view, changeView, switcher, placement, viewsKey, offered, subagentOpen, subagentSplit, composerFullscreen, returnAction, liveOutputItems, editingPaths, infoNotice, runningSubagents, activeMemberRuns, memberRuns, calledSessions, callerId, hasActiveCalls, discussionAllowed, openDiscussion, onInspectMemberRun, imageSource, fileAccess, renderer, activityControls, backgroundActivities, subagentBriefs, onOpenSession, onOpenCall, onOpenPath, onOpenOutputDiff, onOpenFollowDiff, roomParticipants = [], roomTurns = [], onOpenRoomSeat, onCancelRoomTurn, onMentionRoomParticipant, onAddRoomParticipant }: NativeHeaderInput) {
  const { t } = useLingui();
  const tabChrome = useContext(TabChromeContext);
  const blockage = native.control?.blockage;
  const runtimeControl = blockage ? undefined : native.status.runtimeControl;
  const configRuntime = isBuiltinBackendId(runtimeControl?.owner) || runtimeControl?.owner === 'riffet.antigravity';
  const runtimeNotice = configRuntime ? undefined : runtimeControl?.notice;
  const runtimeActionsEnabled = native.connected && !session.archivedAt && !runtimeActionPending;
  /** A progress that settles within the grace never puts a spinner beside the title and takes it away again. */
  const runtimeProgressShown = useLingering(!blockage && !configRuntime && !session.configPending && (runtimeActionPending || runtimeNotice?.tone === 'progress'), ASSEMBLY_MS);
  // What the header's badge says, as a value the header's memo can compare.
  // Session.state may aggregate background children; the conversation header describes only the
  // foreground phase once the native control stream has answered, including an explicit idle.
  // An accepted first message can be preparing before the CLI reports a live phase.
  const sidebarCollapsed = useUi((state) => state.sidebarCollapsed);
  const showHeaderServerOffline = (serverAvailability.entryOffline || serverAvailability.peerOffline)
    && (sidebarCollapsed || mobileViewport || serverAvailability.peerOffline);
  const headerStatus = archived ? ''
    : connectionNotice === 'conflict' ? 'connection:conflict'
    : showHeaderServerOffline ? 'server-offline'
    : connectionNotice && !providerFailureOwnedByAction && !serverAvailability.entryOffline && !serverAvailability.peerOffline ? `connection:${connectionNotice}`
    : knownRequiredAction || blockage?.operation === 'release_input' ? ''
    : starting || sendingInitial ? 'starting'
    : !native.statusKnown ? busy ? 'busy' : 'connecting'
    : recognizedInteraction ? 'interaction' : unknownAttention ? 'attention' : busy ? 'busy' : !silentConfigBoot && phase === 'offline' ? 'offline' : '';
  // Opening a session waits on its status for a moment; until that wait has lasted, the header reads
  // the session list's state, as the transcript does, instead of a spinner the answer then removes.
  const connectingLong = useLingering(headerStatus === 'connecting', ASSEMBLY_MS);
  // Session tabs show the busy/starting/connecting spinners on the tab itself and the header has no status
  // slot there, so what the reader can act on moves into the alerts.
  const tabbed = Boolean(tabChrome) && !mobileViewport;
  const tabbedAlert = tabbed && (headerStatus === 'attention' || headerStatus === 'offline' || headerStatus === 'server-offline' || headerStatus.startsWith('connection:'));
  const runtimeAlert = () => {
    if (runtimeProgressShown && runtimeControl) return <span role="status" className="flex items-center gap-1.5 px-1 text-xs text-fg-3"><Spinner />{runtimeActionPending ? undefined : localizedText(runtimeNotice?.label)}</span>;
    if (!runtimeNotice) return undefined;
    const label = localizedText(runtimeNotice.label);
    const action = runtimeNotice.action;
    const actionLabel = action && localizedText(action.label);
    const run = action ? () => void runRuntimeAction(action) : undefined;
    const disabled = !runtimeActionsEnabled || action?.disabled;
    if (runtimeNotice.tone === 'danger') {
      const text = label ?? runtimeNotice.detail;
      if (!text) return undefined;
      return <span role="status" className="flex">{run && actionLabel
        ? <StatusPill tone="danger" label={text} title={runtimeNotice.detail} actionLabel={actionLabel} disabled={disabled} onAction={run} />
        : <Badge tone="danger" title={runtimeNotice.detail}>{text}</Badge>}</span>;
    }
    if (!label && !(run && actionLabel)) return undefined;
    return <>
      {label && <Tip label={runtimeNotice.detail}><span className="px-1 text-xs text-fg-3">{label}</span></Tip>}
      {run && actionLabel && <Button size="xs" variant="quiet" disabled={disabled} onClick={run}>{actionLabel}</Button>}
    </>;
  };
  const statusSlot = () => headerStatus === 'server-offline'
    ? <OfflineStatusPill label={serverAvailability.label} onRetry={serverAvailability.retry} />
    : headerStatus.startsWith('connection:')
    // Progress is a spinner beside the title, its words in the tooltip; what needs attention keeps its badge.
    ? connectionNotice === 'reconnecting'
      ? <Tip label={t`正在重新连接`}><span role="status" aria-label={t`正在重新连接`} className="flex"><Spinner className="size-3" /></span></Tip>
      : connectionNotice === 'conflict' ? <Badge tone="warning">{t`连接冲突`}</Badge>
      : <StatusPill tone="warning" label={t`连接已断开`} actionLabel={t`重新连接`} onAction={native.retryConnection} />
    : headerStatus === 'interaction' ? <Badge tone="warning"><Trans context="terminal-awaiting-confirmation">等待确认</Trans></Badge>
    : headerStatus === 'attention' ? supportsTerminal && view === 'chat' && !drawer && terminalLive
      ? <StatusPill tone="warning" label={t`等待终端操作`} actionLabel={t`打开终端`} onAction={openTerminal} />
      : <Badge tone="warning">{supportsTerminal ? t`等待终端操作` : t`等待交互`}</Badge>
    : headerStatus === 'busy' ? <Tip label={t`运行中`}><span role="status" aria-label={t`运行中`} className="flex"><Spinner className="size-3 text-accent" /></span></Tip>
    : headerStatus === 'starting' ? <Tip label={t`启动中`}><span role="status" aria-label={t`启动中`} className="flex"><Spinner className="size-3" /></span></Tip>
    : headerStatus === 'connecting' ? connectingLong ? <Tip label={t`连接中`}><span role="status" aria-label={t`连接中`} className="flex"><Spinner className="size-3" /></span></Tip> : undefined
    : headerStatus === 'offline' ? held ? <Badge><Trans>在终端中</Trans></Badge> : live ? <Tip label={t`待恢复`}><span role="img" aria-label={t`待恢复`} className="flex text-fg-3"><IconSleep className="size-3.5" /></span></Tip>
      : <StatusPill label={t`待恢复`} actionLabel={t({ message: '恢复', context: 'terminal-resume-session' })} icon={<IconSleep />} actionIcon={<IconPlay className="size-3" />} title={pickerBlocked} disabled={reopenDisabled} busy={repairingNativeModel} onAction={() => void reopen()} />
    : null;
  // A phone switches views from its menu; a subagent's transcript has no views of its own.
  // It stands in for a side column the width left out; a subagent beside the conversation only borrows the column's place.
  const showHeaderOutputPill = layout.aside === 'none' && !subagentSplit && !assistant && !mobileViewport && Boolean(onOpenOutputDiff) && (liveOutputItems.length > 0 || editingPaths.length > 0);
  const roomGuestState = useMemo(() => activeRoomGuestState(roomParticipants, roomTurns), [roomParticipants, roomTurns]);
  const waitingRoomTurn = roomGuestState.waitingTurn;
  // A different alert is a new arrival; the same one re-rendering is not.
  const alertsKey = `${showHeaderOutputPill ? 'outputs' : ''}|${waitingRoomTurn ? `room-wait:${waitingRoomTurn.id}` : ''}|${tabbedAlert ? headerStatus : ''}|${runtimeProgressShown ? 'progress' : runtimeNotice ? `${runtimeNotice.tone}:${runtimeNotice.action?.id ?? ''}` : ''}`;
  const modelFallback = native.control?.modelFallback ?? native.status.modelFallback;
  const [terminalActions, setTerminalActions] = useState<HTMLDivElement | null>(null);
  const [savingTurn, setSavingTurn] = useState(false);
  const saveReadingTurn = useCallback(async (readingTurn: string | undefined) => {
    if (readingTurn === undefined) return toast.info(t`当前轮次暂时无法保存`);
    setSavingTurn(true);
    try {
      const updated = await api.updateSession(session.id, { readingTurn });
      // SessionFrame remounts under the conversation id, clearing the old scroll handle.
      if (!transcriptScrollRef.current || updated.id !== session.id) return;
      if ((updated.readingTurn ?? '') !== readingTurn) return toast.error(t`请更新服务器后再保存阅读位置`);
      onSessionChanged(updated);
      toast.success(readingTurn ? t`已记住当前轮次` : t`已清除阅读位置`);
    } catch (error) {
      if (transcriptScrollRef.current) toast.error(errorMessage(error, t`无法更新阅读位置`));
    } finally {
      setSavingTurn(false);
    }
  }, [session.id, transcriptScrollRef, onSessionChanged, t]);
  const savedTurn = session.readingTurn;
  const header = useMemo(() => renderHeader({
    views: switcher && placement === 'header' ? <ViewSwitch views={viewsKey.split(',').flatMap((id) => offered.filter((entry) => entry.id === id))} value={view} onChange={changeView} /> : undefined,
    usage: native.context,
    modelFallback,
    approval: backendCapabilities?.permissions.find((mode) => mode.id === approval)?.label,
    participants: !subagentSplit && roomGuestState.guests.length > 0 ? (
      <RoomHeaderParticipants
        participants={roomParticipants}
        turns={roomTurns}
        onOpenSeat={onOpenRoomSeat}
        onCancelTurn={onCancelRoomTurn}
        onMention={onMentionRoomParticipant}
        onAddParticipant={onAddRoomParticipant}
      />
    ) : undefined,
    // Shown in the row only while the route is changing or failing; the route in force is in the ⋯ menu.
    alerts: (
      <>
        {showHeaderOutputPill && onOpenOutputDiff && (
          <SessionOutputPill
            sessionId={session.id}
            projectId={session.projectId}
            onOpenDiff={(path, preferSession, outsideProject) => onOpenOutputDiff({ path, added: 0, removed: 0, created: false, hasSnapshotDiff: preferSession, outsideProject })}
            onOpenFile={onOpenPath}
            onOpenFollowDiff={onOpenFollowDiff}
          />
        )}
        {waitingRoomTurn && onOpenRoomSeat && <RoomWaitingAlert turn={waitingRoomTurn} onOpenSeat={onOpenRoomSeat} />}
        {tabbedAlert ? <>{runtimeAlert()}{statusSlot()}</> : runtimeAlert()}
        {view === 'terminal' && !mobileViewport && <div ref={setTerminalActions} className="flex min-w-0 items-center" />}
      </>
    ),
    alertsKey,
    infoBadge: runningSubagents > 0 || (native.status.activity?.background ?? 0) > 0 || activeMemberRuns || hasActiveCalls || roomGuestState.activeCount > 0 || Boolean(infoNotice),
    info: (
      <ImageSourceContext.Provider value={imageSource}>
      {infoNotice && <section className="edge-t p-1.5"><p className="flex gap-2 px-2.5 py-1.5 text-xs text-fg-2"><IconInfo className="mt-px size-3.5 shrink-0 text-fg-3" /><span className="min-w-0 break-words">{infoNotice}</span></p></section>}
      <FileAccessContext.Provider value={fileAccess}>
      <SubagentContext.Provider value={renderer}>
        <SubagentStoreContext.Provider value={native.subagents}>
          <NativeJobStoreContext.Provider value={native.jobs}>
            <ActivityContext.Provider value={activityControls}>
              {roomGuestState.guests.length > 0 && (
                <SessionRoomParticipants
                  participants={roomParticipants}
                  turns={roomTurns}
                  onOpenSeat={onOpenRoomSeat}
                  onCancelTurn={onCancelRoomTurn}
                  onMention={onMentionRoomParticipant}
                />
              )}
              {discussionAllowed && <SessionDiscussions parentId={session.id} onOpen={openDiscussion} />}
              {onOpenSession && <SessionCalls calls={calledSessions} callerId={callerId} onOpen={onOpenSession} onOpenCall={onOpenCall} />}
              {memberRuns.length > 0 && <SessionMemberRuns runs={memberRuns} onOpen={onOpenSession} onInspect={onInspectMemberRun} />}
              <SessionWorkActions subagentStore={native.subagents} jobStore={native.jobs} tasks={backgroundActivities} reportedBackground={native.status.activity?.background ?? 0} subagentBriefs={subagentBriefs} onOpenPath={onOpenPath} />
              <SessionMarksSection sessionId={session.id} />
            </ActivityContext.Provider>
          </NativeJobStoreContext.Provider>
        </SubagentStoreContext.Provider>
      </SubagentContext.Provider>
      </FileAccessContext.Provider>
      </ImageSourceContext.Provider>
    ),
    status: statusSlot(),
    returnAction: subagentOpen || composerFullscreen ? undefined : returnAction,
    menu: [
      ...(native.status.profilePending && !session.configPending && !archived ? [{
        id: 'apply-profile', icon: <IconRotateCw />, label: t`重启并应用`,
        hint: t`新配置重启后生效`, disabled: serverOffline || restartingBackend,
        onSelect: () => void restartBackend(),
      }] : []),
      // On a desktop the views are tabs under the title.
      ...(supportsTerminal && mobileViewport ? [{
        id: 'view',
        icon: view === 'chat' ? <IconSquareTerminal /> : <IconMessagesSquare />,
        label: view === 'chat' ? t`切换终端视图` : t`切换对话视图`,
        onSelect: switchView,
      }] : []),
      ...(view === 'chat' && !subagentOpen && !composerFullscreen ? [
        ...(savedTurn ? [{
          id: 'continue-reading', icon: <IconBookOpen />, label: t`继续阅读`, disabled: !native.loaded,
          onSelect: () => transcriptScrollRef.current?.resumeTurn(savedTurn, () => toast.error(t`无法定位已保存的轮次`)),
        }] : []),
        {
          id: 'remember-turn', icon: <IconBookmark />, label: t`记住当前轮次`, disabled: serverOffline || !native.loaded || savingTurn,
          onSelect: () => void saveReadingTurn(transcriptScrollRef.current?.currentTurn()),
        },
        ...(savedTurn ? [{
          id: 'forget-turn', icon: <IconBookmarkMinus />, label: t`清除阅读位置`, disabled: serverOffline || savingTurn,
          onSelect: () => void saveReadingTurn(''),
        }] : []),
      ] : []),
      { id: 'share', icon: <IconSquareArrowOutUpRight />, label: t`分享会话…`, disabled: serverOffline, onSelect: () => setDialog('share') },
      { id: 'pdf', icon: <IconFileText />, label: t`导出为 PDF…`, onSelect: () => setDialog('pdf') },
      ...(!archived && !live && !starting && !sendingInitial && native.statusKnown ? [{
        id: 'resume', icon: <IconRotateCw />, label: t({ message: '恢复会话', context: 'terminal-resume-session' }),
        disabled: reopenDisabled, onSelect: () => void reopen(),
      }] : []),
      ...(runtimeControl?.actions ?? []).flatMap((action) => {
        if (action.id === DISCARD_PENDING_CONFIG_ACTION.id) return [];
        const label = localizedText(action.label);
        return label ? [{
          id: `runtime:${action.id}`, icon: <IconPuzzle />, label, hint: localizedText(action.hint),
          disabled: serverOffline || action.disabled || !runtimeActionsEnabled, onSelect: () => void runRuntimeAction(action),
        }] : [];
      }),
      // Either would start another conversation in the 助理's directory, which has one (docs/ASSISTANT.md §3).
      ...(archived || assistant ? [] : [
        ...(session.handedOffTo ? [] : [{ id: 'handoff', icon: <IconArrowRightLeft />, label: t`交接会话…`, disabled: serverOffline, onSelect: () => setDialog('handoff') }]),
        { id: 'automation', icon: <IconBookmarkPlus />, label: t`存为自动化…`, disabled: serverOffline, onSelect: () => setDialog('automation') },
      ]),
    ],
  }), [native.loaded, savedTurn, savingTurn, saveReadingTurn, transcriptScrollRef, assistant, working, openDiscussion, runningSubagents, activeMemberRuns, memberRuns, calledSessions, callerId, hasActiveCalls, onOpenSession, onOpenCall, discussionAllowed, native.status.profilePending, session.configPending, restartingBackend, restartBackend, renderHeader, imageSource, fileAccess, renderer, native.subagents, native.jobs, activityControls, backgroundActivities, changeView, subagentOpen, subagentSplit, composerFullscreen, returnAction, native.context, modelFallback, approval, backendCapabilities?.permissions, native.status.activity?.background, infoNotice, subagentBriefs, onOpenPath, onOpenOutputDiff, onOpenFollowDiff, showHeaderOutputPill, session.projectId, headerStatus, tabbedAlert, connectingLong, connectionNotice, serverOffline, serverAvailability.label, serverAvailability.retry, supportsTerminal, view, archived, session.handedOffTo, runtimeControl, runtimeActionsEnabled, runRuntimeAction, runtimeProgressShown, runtimeActionPending, reopen, reopenDisabled, held, repairingNativeModel, pickerBlocked, native.retryConnection, drawer, terminalLive, live, starting, sendingInitial, native.statusKnown, mobileViewport, session.id, switcher, placement, viewsKey, offered, alertsKey, roomParticipants, roomTurns, roomGuestState, waitingRoomTurn, onOpenRoomSeat, onCancelRoomTurn, onMentionRoomParticipant, onAddRoomParticipant, t]);
  return { header, terminalActions };
}
