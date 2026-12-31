import { CollaborationRows, CollaborationRowsContext } from '../session/CollaborationRows';
import { useSessionCollaborations } from '../automations/workflows/sessionRuns';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { failureSettings } from '../session/failurePresentation';
import { composerRunningIntent } from '../session/composerRunning';
import { useComposerQuotes } from '../session/composerQuotes';
import { IconChevronDown, IconMessagesSquare, IconRotateCw, IconSquareTerminal } from '@/components/icons';
import { canSteerInput, NATIVE_STARTUP_SLOW_NOTICE, SESSION_BLOCKAGE_REASON, type AssistantRunSummary, type AttemptGroup, type DiscussionSource, type ModelInfo, type NativeBackendCapabilities, type NativeBackendCatalogEntry, type NativeBackendProfile, type NativeProfileContinuation, type Run, type Session, type TerminalInfo } from '@contracts';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/controls';
import { FeedbackNotice, FeedbackNotices } from '@/components/ui/feedback-notice';
import { Collapse } from '@/components/ui/collapse';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Tip } from '@/components/ui/tooltip';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { isFileReference, isSessionReference, type ForkSessionResult, type PromptContextReference } from '@/lib/api';
import { linkedReferenceSupport, serverOfObject } from '@/lib/server-routing';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { displayModelLabel, parseSelection } from '@/lib/models';
import { cn, cleanLabel } from '@/lib/utils';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { useOverlayState } from '@/lib/overlay-navigation';
import { backendSelection, launchSelection, hasNativeTerminal, sessionBackend, useBackendLabel } from '@/lib/backends';
import { isActiveSession } from '@/lib/session-order';
import { useWakeLock } from '@/lib/wake-lock';
import type { HeaderSlots } from '../Header';
import { Composer, type ComposerProps } from '../session/Composer';
import { TerminalHoldBar } from '../session/TerminalHoldBar';
import { RunnerDock } from '@/components/runner/RunnerDock';
import { pickerBlockReason } from '../session/pickers';
import { useSessionTranscript } from '../session/useSessionTranscript';
import { SessionAside } from '../session/SessionAside';
import type { SessionOutput } from '../session/sessionAsideModel';
import { MemberRunDetailDialog, runIsActive, useMemberBackgroundRuns } from '../session/MemberBackgroundRuns';
import { ASSEMBLY_MS, ContentColumn, SESSION_SPLIT_READING_MIN, useLingering, useComposerOverlayHeight, useSessionLayout } from '../session/sessionLayout';
import { ShareDialog } from '../shares/ShareDialog';
import { SessionMarksContext, useSessionMarks } from '../session/marks';
import { useSessionReturn } from '../session/useSessionReturn';
import { SubagentSession } from '../session/SubagentSession';
import { NativeJobStoreContext, SubagentContext, SubagentStoreContext, useRunningSubagentCount, type SubagentRenderer, type SubagentTarget } from '../session/subagents';
import { BackgroundWorkIndicator, WorkingIndicator } from '../session/Timeline';
import { ActivityContext, liveBackgroundActivities, useActivityControls } from '../session/Activities';
import { ImageSourceContext, sessionImageSource } from '../session/imageSource';
import { conversationFiles, FileAccessContext, resolveFileMention } from '../session/fileAccess';
import { invalidateMissingPreviewableFiles } from '../session/usePreviewableFile';
import { TranscriptView } from '../session/TranscriptView';
import type { TranscriptScrollHandle } from '../session/useTranscriptScroll';
import { connectionNoticeState } from '../session/transcriptLoad';
import { FailureDetails } from '../session/FailureDetails';
import { SideDiscussionPanel as DiscussionPanel } from '../session/SideDiscussion';
import type { MessageFocus } from '../session/focus-message';
import { NativeInteractionCard } from '../session/NativeInteractionCard';
import { useSessionSync } from '../session/useSessionSync';
import { useSlashCatalog } from '../session/useSlashCatalog';
import { HandoffDialog, SaveAutomationDialog } from '../session/SessionHandoff';
import { AttemptStrip } from '../session/Attempts';
import { promptBefore, shareMessages, shareModelName, ShareSessionContext, type ShareSession } from '../marks/ShareImage';
import { MessageCommandsContext } from '../session/messageCommands';
import { useReplySpeech } from '../session/useReplySpeech';
import { useLists, useStores, useUi } from '../state/stores';
import { paintPaneWidth, SUBAGENT_DEFAULT, SUBAGENT_MAX, SUBAGENT_MIN } from '../state/uiStore';
import { useServerAvailability } from '../state/serverAvailability';
import { AgentCallsProvider } from '../session/agentCalls';
import { mergeRoomTurnsIntoTimeline } from '../session/roomTimeline';
import { RoomActionsContext } from '../session/RoomTurnView';
import { useSessionRoom } from '../session/useSessionRoom';
import { ViewDots, useViewShortcuts } from '../session/ViewDots';
import { useSessionViews, useViewPrefs, visibleViews } from '../session/viewPrefs';
import type { SessionView } from '../state/navStore';
import { PluginView } from '@/plugins/PluginView';
import { useRevealInFinder } from '../panels/useRevealInFinder';
import { useNativeComposerControls } from './nativeComposerControls';
import { useNativeSessionHeader, type NativeSessionDialog } from './nativeSessionHeader';
import { useSessionLineage } from './nativeSessionLineage';
import { useNativeSessionNotices } from './nativeSessionNotices';
import { useNativeLiveOutputs } from './nativeSessionOutputs';
import { resolveTranscriptTerminalAccess, turnActiveBeforeStatus } from './nativeSessionState';
import { ComposerSlotContext, SessionComposerSlot, useViewDotsShift } from './nativeSessionViews';
import { ConversationQueryCard, type QueryName } from './ConversationQueries';
import { useConversationCommands } from './useConversationCommands';
import { useNativeConfigSwitch } from './useNativeConfigSwitch';
import { useSessionBlockage } from './BlockageNotice';
import { useNativeQueueDock, type RestoreDraft } from './useNativeQueue';
import { AGENT_PICKER_SLOT, mentionText } from '../session/agentMentions';
import { useNativeSendCommands } from './useNativeSendCommands';
import { useNativeLifecycle, useTurnAction } from './useNativeSessionActions';
import { useTerminalDrawer } from './useTerminalDrawer';
import { holdsUnconfirmed, isInFlight, runOccupying, runStatusIn } from '../../../../../packages/timeline/src/standing';

const TerminalView = lazy(() => import('./TerminalView').then((module) => ({ default: module.TerminalView })));

function TerminalLoading() {
  const waiting = useLingering(true, ASSEMBLY_MS);
  return <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-fg-3">
    {waiting && <><Spinner /><Trans>正在加载终端…</Trans></>}
  </div>;
}

interface Props {
  session: Session;
  initialRun?: Run;
  catalog: ModelInfo[];
  continuations?: NativeProfileContinuation[];
  catalogProfiles?: NativeBackendProfile[];
  backendCapabilities?: NativeBackendCapabilities;
  catalogLoading: boolean;
  catalogError: string;
  onRetryCatalog: () => void;
  terminal?: TerminalInfo;
  root?: string;
  reopening: boolean;
  sendingInitial?: boolean;
  onReopen: () => void;
  onTerminalChanged: (terminal: TerminalInfo) => void;
  onSessionChanged: (session: Session) => void;
  onRememberModel?: (model: string) => void;
  onError: (message: string) => void;
  notificationsEnabled: boolean;
  sessionReferences?: boolean;
  referenceSessions?: Session[];
  referenceProjects?: import('@/lib/api').ProjectRecord[];
  references: PromptContextReference[];
  onReferencesChange: (references: PromptContextReference[]) => void;
  /** Absent where the conversation's files cannot be previewed: its paths are then plain text. */
  onOpenPath?: ((path: string, line?: number) => void) | undefined;
  /** Desktop multi-pane handler for opening a session output's net diff in a side pane instead of a dialog. */
  onOpenOutputDiff?: ((output: SessionOutput) => void) | undefined;
  /** Desktop multi-pane handler for opening or focusing a Follow Diff pane. */
  onOpenFollowDiff?: (() => void) | undefined;
  /** False when another workspace pane currently holds focus; gates session-local shortcuts. */
  paneActive?: boolean;
  /** The conversation currently visible in the adjacent split pane, if any. */
  siblingSessionId?: string;
  renderHeader: (slots: HeaderSlots) => ReactNode;
  /** A search result asked to see one message in this conversation. */
  focus?: MessageFocus;
  /** Account-level Enter behavior for the composer; see `AppSettings.composerEnterBehavior`. */
  enterBehavior?: string;
  runningBehavior?: string;
  /** `AppSettings.composerSendLater`: shows the clock in the input box. */
  sendLaterEnabled?: boolean;
  /** A conversation this one started (a fork) was created; the workbench opens it. */
  onLaunched?: (result: ForkSessionResult) => void;
  /** The handoff dialog offers every other backend, with why an unavailable one cannot be picked. */
  backends?: NativeBackendCatalogEntry[];
  /** Resolves the conversation a fork or handoff links to, for the line naming it. */
  findSession?: (id: string) => Session | undefined;
  onOpenSession?: (id: string, options?: { recordReturn?: boolean }) => void;
  /** Opens a called Agent conversation (`agent_call`), splitting beside this pane when the canvas has room. */
  onOpenCall?: (id: string) => void;
  /** An attempt was merged back; a removed worktree archives the project this conversation lives in. */
  onAttemptAdopted?: (result: { originProjectId: string; removedWorktree: boolean }) => void;
  onOpenAttemptGroup?: (group: AttemptGroup) => void;
  /** The view to open in, when it is not the transcript. */
  initialView?: SessionView;
  onViewChange?: (view: SessionView) => void;
}

// perf-rules: allow immutable empty capability sentinel shared across renders, never mutated
const NO_CAPABILITIES: ReadonlySet<string> = new Set();

/**
 * Hybrid native conversation: the real agent CLI runs in riffet-mux, so every command, dialog and
 * subagent behaves exactly as in a terminal, while the transcript is read back from the CLI's
 * chat store and rendered with the shared conversation timeline.
 */
/** Same conversations in the same order, as far as a list of them re-renders. */
const sameIds = (left: readonly Session[], right: readonly Session[]) => left.length === right.length && left.every((item, index) => item === right[index]);

export function NativeSession({ session, initialRun, catalog, continuations, catalogProfiles, backendCapabilities, catalogLoading, catalogError, onRetryCatalog, terminal, root, reopening, sendingInitial, onReopen, onTerminalChanged, onSessionChanged, onRememberModel, onError, notificationsEnabled, references, sessionReferences, referenceSessions, referenceProjects, onReferencesChange, onOpenPath, onOpenOutputDiff, onOpenFollowDiff, onOpenCall, paneActive = true, siblingSessionId, renderHeader, focus, enterBehavior, runningBehavior, sendLaterEnabled, onLaunched, backends = [], findSession, onOpenSession, onAttemptAdopted, onOpenAttemptGroup, initialView, onViewChange }: Props) {
  const { t } = useLingui();
  const mobileViewport = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const recipientAlive = useRef(true);
  useEffect(() => { recipientAlive.current = true; return () => { recipientAlive.current = false; }; }, [session.id]);
  // Keep the selected discussion and its unsent draft once the panel has been opened.
  const [discussionOpen, setDiscussionOpen] = useState<boolean>();
  const [discussionSource, setDiscussionSource] = useState<DiscussionSource>();
  const [discussionFocus, setDiscussionFocus] = useState<MessageFocus>();
  // A discussion chosen in 会话信息; the panel opens on it.
  const [discussionRequest, setDiscussionRequest] = useState<{ session: Session; nonce: number }>();
  useEffect(() => { setDiscussionFocus(undefined); }, [focus]);
  // The 个人助理's conversation is not work in a project: no side chats, forks, rewinds, hand-offs, view pager
  // or file mentions, which all act on a project's code or open another conversation there (docs/ASSISTANT.md §3).
  const projectSystem = useLists((state) => state.projects.find((project) => project.id === session.projectId)?.system);
  const assistant = projectSystem === 'assistant';
  const serverId = serverOfObject(session.id) ?? serverOfObject(session.projectId);
  const referencesEnabled = useLists(() => serverId ? linkedReferenceSupport(serverId) : sessionReferences);
  const linkedMember = Boolean(serverId && (assistant || session.agentMemberId));
  // Private interactive conversation of a member with workbenchAdmin: binds live appearance changes.
  const assistantMain = useLists((state) => {
    if (serverId || session.archivedAt || session.state === 'archived' || session.listed === false) return false;
    const kind = session.origin?.kind;
    if (kind !== undefined && kind !== 'fork' && kind !== 'handoff' && kind !== 'attempt' && kind !== 'template' && kind !== 'channel') return false;
    if (kind === 'channel' && session.origin?.channel?.audience === 'public') return false;
    const project = state.projects.find((item) => item.id === session.projectId);
    const member = session.agentMemberId
      ? state.teamMembers.find((item) => item.id === session.agentMemberId)
      : project?.agentMemberId
        ? state.teamMembers.find((item) => item.id === project.agentMemberId)
        : project?.system === 'assistant'
          ? state.teamMembers.find((item) => !item.archivedAt && item.projectId === project.id)
          : undefined;
    return Boolean(member && !member.archivedAt && member.capabilities.workbenchAdmin);
  });
  // Any user-facing conversation of a team member (or the personal assistant) supports `/new` topic resets.
  const supportsNewTopic = (assistant || Boolean(session.agentMemberId))
    && session.origin?.kind !== 'assistant'
    && session.origin?.kind !== 'call';
  const discussionAllowed = session.origin?.kind !== 'discussion' && !assistant;
  const memberRunsOwnerId = useLists((state) => {
    if (serverId || session.origin?.kind === 'assistant') return undefined;
    if (session.agentMemberId) return session.agentMemberId;
    const project = state.projects.find((item) => item.id === session.projectId);
    return project?.agentMemberId ?? (project?.system === 'assistant' ? state.teamMembers.find((item) => !item.archivedAt && item.projectId === project.id)?.id : undefined);
  });
  const memberRuns = useMemberBackgroundRuns(memberRunsOwnerId, Boolean(memberRunsOwnerId));
  const [inspectedMemberRun, setInspectedMemberRun] = useState<AssistantRunSummary>();
  const activeMemberRuns = memberRuns.some(runIsActive);
  const overview = useViewPrefs((state) => state.side === 'overview');
  const [subagentStack, setSubagentStack] = useState<SubagentTarget[]>([]);
  useEffect(() => setSubagentStack([]), [session.id]);
  const subagentOpen = subagentStack.length > 0;
  // A subagent opens beside the conversation when the reader last chose that and the session has room
  // for both; otherwise as a page over it. Width only picks the page for now, it never changes the choice.
  const subagentSplitChosen = useUi((state) => state.subagentSplit);
  const subagentWidth = useUi((state) => state.subagentWidth);
  const { containerRef: sessionRef, columnRef: sessionColumnRef, columnElement: readingColumnElement, layout, split: subagentSplit, splitFits } = useSessionLayout(!mobileViewport && overview, subagentOpen && subagentSplitChosen && !mobileViewport);
  /** The subagent covers the conversation: everything of the conversation's own steps aside. */
  const subagentPage = subagentOpen && !subagentSplit;
  const subagentColumnRef = useRef<HTMLDivElement>(null);
  const [chosenView, setView] = useState<SessionView>(initialView ?? 'chat');
  const { readingColumnRef, dotsShift, dotsPlaced } = useViewDotsShift(chosenView, mobileViewport, sessionColumnRef);
  // A phone has no switcher to leave a plugin's view by, so there it is the transcript.
  // On a desktop conversation, a view the reader turned off, or that is not offered now (its plugin
  // is off), is the transcript as well; the choice itself is kept, so the view returns with its plugin.
  const prefs = useViewPrefs((state) => state);
  const offered = useSessionViews({ hasProject: Boolean(session.projectId), hasSession: true, projectSystem, capabilities: NO_CAPABILITIES });
  const hostView = chosenView === 'chat' || chosenView === 'terminal';
  const view = !hostView && (mobileViewport || !offered.some((entry) => entry.id === chosenView)) || !mobileViewport && prefs.hidden.includes(chosenView) ? 'chat' : chosenView;
  const native = useSessionSync(session, { onSessionChanged, onError, notificationsEnabled, initialRun, capabilities: backendCapabilities }, view === 'chat');
  const marks = useSessionMarks(session.id, native.history?.generation);
  const discuss = useCallback((source: DiscussionSource) => {
    setDiscussionRequest(undefined);
    setDiscussionSource({ ...source, anchor: { ...source.anchor, ...(native.history?.generation ? { generation: native.history.generation } : {}) } });
    setDiscussionOpen(true);
  }, [native.history?.generation]);
  const openDiscussion = useCallback((thread: Session) => {
    setView('chat');
    setDiscussionSource(undefined);
    setDiscussionRequest({ session: thread, nonce: Date.now() });
    setDiscussionOpen(true);
  }, []);
  const consumeDiscussionRequest = useCallback(() => {
    setDiscussionSource(undefined);
    setDiscussionRequest(undefined);
  }, []);
  const closeDiscussion = useCallback(() => {
    setDiscussionOpen(false);
    consumeDiscussionRequest();
  }, [consumeDiscussionRequest]);
  /**
   * Fullscreen editing, owned here because it changes two things at once: the composer's layout, and
   * whether the conversation behind it is reachable (`inert` below). Keeping it in one place is why
   * the composer takes it as a controlled pair instead of owning a copy.
   */
  const [composerFullscreen, setComposerFullscreen] = useState(false);
  const transcriptScrollRef = useRef<TranscriptScrollHandle | null>(null);
  const forwardTranscriptWheel = useCallback((deltaY: number, deltaMode: number) => (
    transcriptScrollRef.current?.scrollByReader(deltaY, deltaMode) ?? false
  ), []);
  const [restoreDraft, setRestoreDraft] = useState<RestoreDraft>();
  const consumeRestoreDraft = useCallback((consumed: RestoreDraft) => setRestoreDraft((current) => current === consumed ? undefined : current), []);
  const [quoted, setQuoted] = useState<{ text: string; nonce: number }>();
  const quote = useCallback((text: string) => setQuoted({ text, nonce: Date.now() }), []);
  const consumeQuote = useCallback((consumed: { text: string; nonce: number }) => setQuoted((current) => current === consumed ? undefined : current), []);
  // A passage selected in a file preview of the side panel.
  useComposerQuotes(session.id, quote);
  const [dialog, setDialog] = useState<NativeSessionDialog | { name: QueryName; scope: string }>();
  const phase = native.status.phase;
  const blockage = session.archivedAt ? undefined : native.control?.blockage;
  const connectionState = native.status.connection?.state;
  const connectionNotice = connectionNoticeState(connectionState, native.connected, native.statusKnown);
  const awaitingRequiredAction = phase === 'attention' && Boolean(native.status.requiredAction);
  const transportOffline = Boolean(connectionNotice && connectionNotice !== 'conflict') && (!awaitingRequiredAction || !native.connected);
  const serverAvailability = useServerAvailability({
    objectId: session.id,
    transportOffline,
    onRetry: native.retryConnection,
  });
  const serverOffline = serverAvailability.offline;
  const backendId = sessionBackend(session);
  const labelOf = useBackendLabel();
  const backendLabel = labelOf(backendId);
  const interaction = native.status.interaction;
  const recognizedInteraction = Boolean(interaction && interaction.actions.length > 0);
  const blockageOwnsTerminal = Boolean(blockage && (
    blockage.reason === SESSION_BLOCKAGE_REASON.sendWaitingForTerminal
    || blockage.actions.some((action) => action.kind === 'open-terminal')
  ));
  const requiredAction = !session.archivedAt && !recognizedInteraction
    && !(blockageOwnsTerminal && native.status.requiredAction?.reason === 'terminal') ? native.status.requiredAction : undefined;
  const requiredActionLabel = requiredAction?.reason === 'setup' ? t`需要完成 ${backendLabel} 首次设置`
    : requiredAction?.reason === 'login' ? t`需要登录 ${backendLabel}`
    : requiredAction?.reason === 'trust' ? t`需要确认工作区信任`
    : requiredAction?.reason === 'configuration' ? t`需要检查 ${backendLabel} 的配置`
    : requiredAction?.reason === 'terminal' ? t`等待终端操作`
    : undefined;
  const knownRequiredAction = requiredActionLabel && requiredAction
    && ['terminal', 'settings', 'provider', 'interaction'].includes(requiredAction.target) ? requiredAction : undefined;
  const requiredSettings = knownRequiredAction?.target === 'settings' || knownRequiredAction?.target === 'provider';
  const providerFailureOwnedByAction = requiredSettings && native.connected && connectionState === 'failed';
  const requiredActionDiagnostic = providerFailureOwnedByAction ? native.status.connection?.message : undefined;
  const nativeRunInProgress = native.runs.some((run) => runOccupying(run));
  const effective = native.control ?? native.status;
  const { approval, requestedApproval, mode, switchingConfig, switchingModel, configRelaunching, changeApproval, changeMode, handleSwitchingModel } = useNativeConfigSwitch({
    session, reportedApproval: native.connected && (!effective.connection || effective.connection.state === 'connected') ? effective.approval : undefined, defaultApproval: backendCapabilities?.defaultPermission ?? backendCapabilities?.permissions[0]?.id, nativeRunInProgress, sending: native.sending, interaction, phase, onSessionChanged, onError,
  });
  const silentConfigBoot = (configRelaunching || switchingConfig || switchingModel)
    && !nativeRunInProgress
    && !native.sending
    && !interaction;
  const unknownAttention = !blockage && !silentConfigBoot && phase === 'attention' && !recognizedInteraction && !knownRequiredAction;
  const listedProfiles = backends.find((entry) => entry.backendId === backendId)?.profiles;
  const profiles = catalogProfiles?.length && (Boolean(serverOfObject(session.id)) || !listedProfiles?.length)
    ? catalogProfiles
    : (listedProfiles ?? catalogProfiles ?? []);
  // A legacy conversation without a binding must not be labelled with a newly chosen default.
  const providerLabel = (session.backendProfileId
    ? profiles.find((profile) => profile.id === session.backendProfileId)
    : profiles.length === 1 ? profiles[0] : undefined)?.name;
  const runtimeControl = blockage ? undefined : native.status.runtimeControl;
  const { pendingRuntimeAction, runRuntimeAction, runBlockageAction, restartingBackend, restartBackend, repairingNativeModel, reopen } = useNativeLifecycle({
    session, connected: native.connected, runtimeControl, catalog, backendId, onReopen, onSessionChanged, onTerminalChanged, retryConnection: native.retryConnection, onError,
  });
  const slash = useSlashCatalog(backendId, { sessionId: session.id, serverId, profileId: session.backendProfileId });
  const queryScope = JSON.stringify([serverId, session.id, session.projectId, backendId, session.backendProfileId ?? session.nativeRuntime?.profileId, session.nativeSessionId]);
  const query = typeof dialog === 'object' && dialog.scope === queryScope && paneActive ? dialog : undefined;
  useEffect(() => {
    if (typeof dialog === 'object' && !query) setDialog(undefined);
  }, [dialog, query]);
  const supportsTerminal = backendCapabilities ? hasNativeTerminal(backendCapabilities) : Boolean(session.terminalId);
  const terminalLive = Boolean(terminal && terminal.state !== 'exited');
  // Terminal liveness controls terminal actions; durable sends resume the backend on the server.
  const terminalBound = backendCapabilities?.requiresLiveTerminal === true;
  const live = terminalBound ? terminalLive : phase !== 'offline';
  // Until the stream reports a status, the session list's state answers, so an open does not start idle.
  // Once a run's receipt or same-turn output arrives while the CLI is still starting (or before status
  // catches up), the turn is causally working so 正在处理 and TurnProcess never lag behind output.
  const preBusyPhase = !silentConfigBoot && (!native.statusKnown || phase === 'starting' || phase === 'offline');
  // Fallback for a server that sends no control snapshot: with one, `activeTurn` already counts an observed
  // foreground run, so the client does not rederive it from run and timeline state.
  const causallyBusy = !native.control && !connectionNotice && turnActiveBeforeStatus(native.timeline, native.runs, phase, preBusyPhase);
  const busy = !silentConfigBoot && (native.control
    ? native.control.activeTurn !== null && native.control.activeTurn.phase !== 'attention'
    : (native.statusKnown ? phase === 'busy' : session.state === 'running' || session.state === 'cancelling') || causallyBusy);
  const needsYou = !silentConfigBoot && (native.statusKnown ? phase === 'attention' : session.state === 'waiting');
  const working = busy || needsYou;
  // The main agent is idle while background agents keep going; only then is there something to stop that `working` does not cover.
  const runningSubagents = useRunningSubagentCount(native.subagents);
  // Background tasks the session reports (`status.activity`) and subagents still running overlap, so the larger count stands.
  const backgroundTotal = Math.max(native.status.activity?.background ?? 0, phase === 'idle' ? runningSubagents : 0);
  const backgroundCount = phase === 'idle' ? backgroundTotal : 0;
  const compacting = Boolean(native.status.activity?.compacting);
  const activeTurn = native.control?.activeTurn;
  const stoppingTurn = native.interrupting || activeTurn?.phase === 'stopping';
  const stopStatusInDock = blockage?.operation === 'stop';
  // The page the reader is on should not sleep mid-turn. Same `working` the rest of this view
  // renders from, so a lock can never outlive the spinner it belongs to.
  useWakeLock(working);
  const nativeConfigLocked = native.sending || native.hasUncertainSubmission || nativeRunInProgress;
  const interrupting = native.interrupting;
  const { drawer, openDrawer, closeDrawer, showOnDelivery } = useTerminalDrawer({ runs: native.runs, unknownAttention, supportsTerminal, interrupting, recognizedId: recognizedInteraction ? interaction?.id : undefined });

  const timeline = native.timeline;
  const { queuedRuns, todoEntries, goal, subagentBriefs, visibleTimeline, visibleTurns, showWorking, sendingTurn, resumingTurn, workingSince, workingInTimeline, workingMetrics } = useSessionTranscript(native, { working, busy, compacting, goal: session.goal, activeSince: session.activeSince });
  const roomEnabled = session.origin?.kind !== 'room' && session.origin?.kind !== 'call' && session.origin?.kind !== 'council';
  const room = useSessionRoom(session.id, roomEnabled);
  const mergedTimeline = useMemo(() => mergeRoomTurnsIntoTimeline(visibleTimeline, room.turns), [visibleTimeline, room.turns]);
  const roomVersionRef = useRef({ turns: room.turns, version: 0 });
  if (roomVersionRef.current.turns !== room.turns) {
    roomVersionRef.current = { turns: room.turns, version: roomVersionRef.current.version + 1 };
  }
  const collaborationRows = useSessionCollaborations(session.id,
    view === 'chat' && !projectSystem && session.origin?.kind !== 'call' && session.origin?.kind !== 'room', mergedTimeline, working);
  const mergedTimelineVersion = native.timelineVersion + roomVersionRef.current.version;
  const openRoomSeat = useCallback((seatSessionId: string) => {
    (onOpenCall ?? onOpenSession)?.(seatSessionId);
  }, [onOpenCall, onOpenSession]);
  const cancelRoomTurn = useCallback((turnId: string) =>
    room.cancelTurn(turnId).catch((error) => {
      if (recipientAlive.current) onError(error instanceof Error ? error.message : t`无法停止回复`);
    }), [room.cancelTurn, onError, t]);
  const mentionRoomParticipant = useCallback((participant: (typeof room.participants)[number]) => {
    const slot = participant.memberId ? '' : AGENT_PICKER_SLOT;
    setRestoreDraft({
      text: `${mentionText(participant.label)}${slot} `,
      attachments: [],
      context: [{
        kind: 'agent',
        backendId: participant.backendId,
        ...(participant.backendProfileId ? { backendProfileId: participant.backendProfileId } : {}),
        ...(participant.model ? { model: participant.model } : {}),
        ...(participant.memberId ? { memberId: participant.memberId } : {}),
        label: participant.label,
      }],
      inlinePrefix: true,
      nonce: Date.now(),
    });
  }, []);
  const addRoomParticipant = useCallback(() => {
    setRestoreDraft({ text: '', attachments: [], openMention: true, nonce: Date.now() });
  }, []);
  const roomActions = useMemo(() => ({ onOpenSeat: openRoomSeat, onCancelTurn: cancelRoomTurn }), [openRoomSeat, cancelRoomTurn]);
  const progressVisible = native.loaded && showWorking && !stoppingTurn && !compacting && !sendingTurn && !needsYou && !interaction && !native.status.requiredAction
    && !serverOffline && !connectionNotice && activeTurn?.phase === 'running';
  const turnProgress = progressVisible ? activeTurn.progress : undefined;
  const timelineRef = useRef(visibleTimeline);
  timelineRef.current = visibleTimeline;
  const stores = useStores();
  const projectName = useLists((state) => state.projects.find((project) => project.id === session.projectId)?.name);
  const callerId = session.origin?.kind === 'call' ? session.origin.sessionId : undefined;
  const returnAction = useSessionReturn({ session, paneActive, siblingSessionId, onOpenSession });
  const calledSessions = useLists((state) => state.sessions.filter((item) => item.origin?.kind === 'call' && item.origin.sessionId === session.id && !item.archivedAt), sameIds);
  const hasActiveCalls = useMemo(() => calledSessions.some(isActiveSession), [calledSessions]);
  const shareSession = useMemo<ShareSession>(() => ({
    title: session.title || t`未命名会话`, backendId, ...(projectName ? { projectName } : {}),
    messages: () => shareMessages(timelineRef.current),
    turnBefore: (at) => {
      const item = promptBefore(timelineRef.current, at);
      const prompt = item?.text;
      const name = shareModelName(item?.run?.native?.resolvedConfig?.model ?? item?.run?.native?.config.model ?? session.model, catalog);
      return { ...(prompt ? { prompt } : {}), ...(name ? { model: name } : {}) };
    },
  }), [session.title, session.model, backendId, projectName, catalog, t]);
  const messageCommands = useMemo(() => ({ sessionId: session.id, ...(projectSystem ? { projectSystem } : {}), openModelSettings: (section: 'auxiliary' | 'quickchat') => { void stores.nav.navigate(() => { stores.nav.openSettings(section); stores.ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' }); } }), [session.id, projectSystem, stores.nav, stores.ui]);
  const speech = useReplySpeech(paneActive && view === 'chat' && !subagentPage && !serverOffline && native.connected && native.loaded,
    JSON.stringify([session.id, native.history?.generation, native.resetVersion]));
  const mainCommands = useMemo(() => speech ? { ...messageCommands, speech } : messageCommands, [messageCommands, speech]);
  const liveActivities = useMemo(() => native.activities ?? liveBackgroundActivities(visibleTimeline), [native.activities, visibleTimeline, native.timelineVersion]);
  const { liveOutputItems, editingPaths } = useNativeLiveOutputs({
    sessionId: session.id, projectId: session.projectId, root, assistant, outputs: native.outputs, timeline: visibleTimeline, timelineVersion: native.timelineVersion,
  });
  // The header and the side column list these; they keep their memo while the transcript streams.
  const backgroundKey = liveActivities.map((activity) => `${activity.id}:${activity.status}:${activity.title}:${activity.startedAt ?? ''}`).join('\n');
  const backgroundActivities = useMemo(() => liveActivities, [backgroundKey]);
  const activityControls = useActivityControls(session.id, () => backgroundActivities);
  // Delegated work hands its result back and opens the next turn; a shell or a monitor may run for as long as the session does, so only the former is waited on.
  const runningOf = (kind: 'agent' | 'workflow') => backgroundActivities.filter((activity) => activity.status === 'running' && activity.task?.kind === kind).length;
  const delegatedAgents = phase === 'idle' ? Math.max(runningSubagents, runningOf('agent')) : 0;
  const delegatedWorkflows = phase === 'idle' ? runningOf('workflow') : 0;

  const [outlineSlot, setOutlineSlot] = useState<HTMLDivElement | null>(null);
  // One overlay layer for the whole stack: each browser Back pops one level.
  useOverlayState({ open: subagentOpen, onOpenChange: (open) => { if (!open) setSubagentStack((stack) => stack.slice(0, -1)); } });
  const openSubagent = useCallback((target: SubagentTarget) => setSubagentStack([target]), []);
  const currentSubagent = subagentSplit ? subagentStack[0]?.toolCallId : undefined;
  const renderer = useMemo<SubagentRenderer>(() => ({ open: openSubagent, current: currentSubagent }), [openSubagent, currentSubagent]);
  const archived = Boolean(session.archivedAt);
  const held = Boolean(session.terminalHold);
  const nativeModelCatalogUnavailable = Boolean(session.model) && (catalogLoading || Boolean(catalogError) || catalog.length === 0);
  const terminalStarting = reopening || repairingNativeModel;
  const reopenDisabled = archived || serverOffline || held || terminalStarting || nativeModelCatalogUnavailable;
  /** The reader asked for the terminal: it opens over a subagent page as well; one beside the conversation stays. */
  const openTerminal = useCallback(() => {
    if (!subagentSplit) setSubagentStack([]);
    if (!terminalLive && !reopenDisabled) void reopen();
    openDrawer();
  }, [openDrawer, subagentSplit, terminalLive, reopenDisabled, reopen]);
  const openNestedSubagent = useCallback((target: SubagentTarget) => setSubagentStack((stack) => (
    stack.at(-1)?.toolCallId === target.toolCallId ? stack : [...stack, target].slice(-8)
  )), []);
  // Asked during the subagent page's own render, which every parent render repeats, so reading the
  // latest timeline through a ref keeps the callback stable without serving a stale event.
  const latestTimeline = useRef(timeline);
  latestTimeline.current = timeline;
  const findSubagentEvent = useCallback((toolCallId: string) => {
    const item = latestTimeline.current.find((entry) => entry.kind === 'tool' && entry.event.data.toolCallId === toolCallId);
    return item?.event;
  }, []);
  const imageSource = useMemo(() => sessionImageSource(session.projectId, session.id), [session.projectId, session.id]);
  const onRevealPath = useRevealInFinder(session.projectId, onError);
  // Mentions resolve against the files touched so far, read when a mention renders: the access
  // stays stable, so memoized rows do not re-render on every streamed event.
  const touchedCache = useRef(new WeakMap<object, readonly string[]>());
  const resolveMention = useCallback((path: string) => resolveFileMention(path, conversationFiles(latestTimeline.current, root, touchedCache.current)), [root]);
  const fileAccess = useMemo(() => ({ projectId: session.projectId, open: onOpenPath, resolve: resolveMention }), [session.projectId, onOpenPath, resolveMention]);
  const wasWorking = useRef(working);
  useEffect(() => {
    if (wasWorking.current && !working) invalidateMissingPreviewableFiles(session.projectId);
    wasWorking.current = working;
  }, [session.projectId, working]);

  const confirmContinueNativeRun = useCallback(async (run: Run) => {
    const recovery = native.recoveries[run.id];
    if (!recovery?.canContinue) return;
    const count = recovery.queuedRunIds.length;
    const label = count ? t`继续发送 ${count} 条消息` : t`继续对话`;
    if (await confirmDialog({ title: label, description: t`上一条消息是否已执行仍无法确认`, confirmLabel: label })) await native.continueNativeRun(run);
  }, [native.recoveries, native.continueNativeRun, t]);
  const checkRunWithFeedback = useCallback(async (run: Run) => {
    const result = await native.checkNativeRun(run);
    if (result && !result.canContinue && holdsUnconfirmed(result.run)) {
      const draftBlocked = blockage?.operation === 'release_input' && blockage.context?.cause === 'composer_draft';
      toast.info(draftBlocked ? t`终端输入框仍有未发送内容` : working ? t`上一条消息仍在运行` : t`暂时无法继续，可查看终端或强制结束`);
    }
    return result;
  }, [native.checkNativeRun, blockage, working, t]);
  const checkBlockedRun = useCallback(async (runId: string) => {
    const run = native.runs.find(candidate => candidate.id === runId);
    if (run) await checkRunWithFeedback(run);
  }, [native.runs, checkRunWithFeedback]);
  const continueBlockedRun = useCallback((runId: string) => {
    const run = native.runs.find(candidate => candidate.id === runId);
    if (run) void confirmContinueNativeRun(run);
  }, [native.runs, confirmContinueNativeRun]);
  const blockageRunId = blockage?.target?.runId;
  const { blockageNotice, noticeRunId, waitingForConfig, configOwnsTerminalNotice, configWaitRunId, revision: settingsRevision } = useSessionBlockage({
    session, backendId, status: native.status, blockage, working, onRestart: restartBackend,
    disabled: serverOffline || !native.connected || switchingConfig || switchingModel || restartingBackend,
    pendingAction: pendingRuntimeAction, onAction: runBlockageAction, onLegacyAction: runRuntimeAction,
    onCheck: backendCapabilities?.supportsRecovery ? checkBlockedRun : undefined,
    checking: Boolean(blockageRunId && native.runActionIds.has(blockageRunId)),
    recovery: blockageRunId ? native.recoveries[blockageRunId] : undefined,
    onContinue: backendCapabilities?.supportsRecovery ? continueBlockedRun : undefined,
    waitingOnTerminal: knownRequiredAction?.reason === 'terminal',
    onOpenTerminal: supportsTerminal && terminalLive && !drawer ? openTerminal : undefined, terminalToken: terminal && `${terminal.id}:${terminal.epoch}`,
  });
  const runActionPending = useCallback((run: Run) => archived || native.sending || native.interrupting || (runStatusIn(run, 'queued') && native.hasUnknownSubmission) || native.runActionIds.has(run.id), [archived, native.sending, native.interrupting, native.hasUnknownSubmission, native.runActionIds]);
  const acceptedRunPreparing = native.runs.some((run) => isInFlight(run));
  const starting = reopening || (!silentConfigBoot && phase === 'starting') || (!connectionNotice && phase === 'offline' && (session.state === 'starting' || acceptedRunPreparing));
  const preferredSubmitIntent = composerRunningIntent(runningBehavior, {
    running: busy,
    supportsSteer: native.control ? native.control.activeTurn?.canSteer : backendCapabilities?.supportsSteer,
    activeTurn: native.status.activeTurn,
    writable: native.connected && (!connectionState || connectionState === 'connected'),
    blocked: Boolean(interaction) || archived || starting || switchingConfig || switchingModel,
    uncertain: native.hasUncertainSubmission,
  });
  const canSteerNow = !session.configPending && !waitingForConfig && !switchingConfig && !switchingModel
    && !native.hasUncertainSubmission && !interaction
    && (native.control
      ? Boolean(native.control.activeTurn?.canSteer)
      : Boolean(backendCapabilities?.supportsSteer && native.status.activeTurn));
  const submitIntent = preferredSubmitIntent === 'steer' && canSteerNow ? 'steer' : 'queue';
  // Why the model/permission controls are unavailable, so the mobile sheet can answer a tap with a
  // reason instead of the dead button that also dropped the keyboard (see `pickerBlockReason`).
  // What is left that truly blocks a switch: an archived conversation and a request already in
  // flight. A running turn deliberately is not one of them — the backends record a mid-turn switch and
  // apply it at the next idle moment, so the control stays live and the change lands with the next
  // turn. Leaving it `disabled` is what made a phone tap do nothing and drop the keyboard.
  const pickersBlocked = linkedMember || archived || serverOffline;
  const pickerBlocked = serverOffline ? serverAvailability.actionDisabledReason : pickerBlockReason({
    archived,
    catalogUnavailable: catalogLoading || Boolean(catalogError) || catalog.length === 0,
    switching: false,
  });
  const turnAction = useTurnAction({ sessionId: session.id, working, serverOffline, actionDisabledReason: serverAvailability.actionDisabledReason, onLaunched, onError });

  const terminalLoading = <TerminalLoading />;
  const terminalPane = (className: string, actions?: ReactNode, leading?: ReactNode, floatingDots = false) => terminalStarting
    ? terminalLoading
    : terminal
      ? <Suspense fallback={terminalLoading}><TerminalView key={terminal.id} terminal={terminal} active toolbarSlot={view === 'terminal' && !mobileViewport ? terminalActions : undefined} showTitle={false} autoFocus={!mobileViewport} floatingDots={floatingDots} onChanged={onTerminalChanged} onError={onError} className={className} actions={actions} leading={leading} /></Suspense>
      : null;

  const { historyLoad, feedbackScope, banners, standingNotices, transientNotices, startupNotice, infoNotice } = useNativeSessionNotices({
    native, sessionError: session.error, sessionId: session.id, projectId: session.projectId, live, backendLabel, view, phase, connectionNotice, providerFailureOwnedByAction,
    requiredActionDiagnostic, terminalNoticeOwnedByBlockage: blockageOwnsTerminal, mobileViewport, archived, starting, sendingInitial, terminalBound, working, progressVisible, turnProgress,
  });

  const changeView = useCallback((next: SessionView) => {
    setView(next);
    onViewChange?.(next);
    if (next === 'terminal' && supportsTerminal && !terminalLive && !reopenDisabled) void reopen();
  }, [onViewChange, supportsTerminal, terminalLive, reopenDisabled, reopen]);
  // A message asked for by a search result or a plugin's view is read in the transcript.
  const askedFocus = useRef(focus);
  useEffect(() => {
    if (focus === askedFocus.current) return;
    askedFocus.current = focus;
    if (focus) { setView('chat'); onViewChange?.('chat'); }
  }, [focus, onViewChange]);
  const switchNativeView = () => {
    if (mobileViewport && live && view === 'chat') {
      openTerminal();
      return;
    }
    changeView(view === 'chat' ? 'terminal' : 'chat');
  };

  /*
   * A streamed frame renders this component, and with it everything below that is handed a fresh
   * closure or element. The header, the composer and its dock do not read the timeline, so their
   * props are kept stable here (actions reach the latest state through `latest`) and those
   * subtrees sit the frames out; the transcript and the side column's output list are what move.
   */
  const paneAnswers = backendCapabilities?.interactionTransport === 'both';
  const latest = useRef({ switchNativeView });
  latest.current = { switchNativeView };
  const switchView = useCallback(() => latest.current.switchNativeView(), []);
  const { provider, stop, respondInteraction, submit, retryableFailedRunId, retryFailedTurn, compactContext } = useNativeSendCommands({
    session, sessionId: session.id, native, submitIntent, slashCatalog: slash.catalog, capabilities: backendCapabilities, assistantMain, supportsNewTopic, transcriptScrollRef, showOnDelivery, recipientAlive,
    retryEligible: !archived && !held && !working && !sendingInitial,
    retryGuarded: starting || switchingConfig || switchingModel || native.sending || native.interrupting || native.hasUnknownSubmission,
    serverOffline, sendDisabledReason: serverAvailability.sendDisabledReason, onError,
    roomSend: roomEnabled && !archived && !held ? room.send : undefined,
  });
  const { dock, aboveOverlay, queueShown, sendLater } = useNativeQueueDock({
    session, native, queuedRuns, starting, switching: switchingConfig || switchingModel, goal, todoEntries, working, serverOffline,
    sendDisabledReason: serverAvailability.sendDisabledReason, assistant, planInAside: layout.plan === 'aside', memberRuns, blockageNotice: held ? undefined : blockageNotice, waitingForConfig, configWaitRunId,
    findSession, onOpenSession, onError, recipientAlive, onRestoreDraft: setRestoreDraft, transcriptScrollRef, backendCapabilities,
  });
  const aboveOverlayRef = useComposerOverlayHeight(!mobileViewport && drawer && (terminalLive || terminalStarting) ? null : readingColumnElement);
  const remoteSession = Boolean(serverOfObject(session.id));
  const { modelFallback = native.status.modelFallback, modeFallback } = effective;
  const fallbackActualLabel = modelFallback ? displayModelLabel(modelFallback.model, catalog) : undefined;
  const fallbackOriginalLabel = modelFallback?.originalModel ? displayModelLabel(modelFallback.originalModel, catalog) : undefined;
  const modelsWarning = fallbackActualLabel
    ? (fallbackOriginalLabel ? t`已由 ${fallbackOriginalLabel} 降级为 ${fallbackActualLabel}` : t`当前已切换为 ${fallbackActualLabel}`)
    : undefined;
  const { pickerRequest, openPicker, changeModel, approvalSummary, approvalPicker, toolsPicker, modelPicker, agentMentions } = useNativeComposerControls({
    session, backendCapabilities, backendId, mobileViewport, archived, remoteSession, busy, paneAnswers, approval, requestedApproval, approvalWarning: approval === effective.approval ? effective.approvalWarning : undefined, changeApproval, mode, changeMode, pickersBlocked, pickerBlocked,
    catalog, continuations, profiles, providerLabel, modelFallback, modeFallback, catalogLoading, catalogError, onRetryCatalog, onSwitchingModel: handleSwitchingModel, onRememberModel, onSessionChanged, onError,
  });
  const selection = useMemo(() => parseSelection(launchSelection(catalog, backendSelection(backendId, catalog, session.model))), [backendId, catalog, session.model]);
  const submitConversation = useCallback<typeof submit>((...args) => {
    setDialog(current => typeof current === 'object' ? undefined : current);
    return submit(...args);
  }, [submit]);
  const sendConversation = useCallback<typeof native.send>((...args) => {
    setDialog(current => typeof current === 'object' ? undefined : current);
    return native.send(...args);
  }, [native]);
  const conversationCommands = useConversationCommands({
    session, selection, capabilities: backendCapabilities, provider, refreshSlash: slash.refresh,
    catalog, working, assistantMain, canFork: !linkedMember && !assistant && !!onLaunched, discussionAllowed, paneActive, timeline: timelineRef,
    openQuery: name => { changeView('chat'); setDialog({ name, scope: queryScope }); requestAnimationFrame(() => transcriptScrollRef.current?.followSent()); },
    openTerminal: supportsTerminal && (terminalLive || !reopenDisabled) ? () => { changeView('chat'); openTerminal(); } : undefined,
    openHandoff: !assistant && !session.handedOffTo && onLaunched ? () => setDialog('handoff') : undefined,
    recipientAlive, openPicker, changeModel, changeMode, fork: note => turnAction('fork', undefined, note || undefined),
    discuss: source => { changeView('chat'); discuss(source); }, openDiscussion, onSessionChanged, onError, send: sendConversation, submit: submitConversation, sendLater,
  });
  const settingsLinks = useMemo(() => remoteSession ? undefined : failureSettings(stores, backendId, session.backendProfileId),
    [remoteSession, stores, backendId, session.backendProfileId]);
  const terminalAccess = resolveTranscriptTerminalAccess({ supportsTerminal, terminalLive, drawer, archived, blockageOwnsTerminal });
  const inspectTerminal = terminalAccess.userRunTerminal ? openTerminal : undefined;
  const failureTerminal = terminalAccess.failureTerminal ? openTerminal : undefined;
  const failureNavigation = useMemo(() => ({
    terminal: failureTerminal,
    ...settingsLinks, remote: remoteSession,
  }), [failureTerminal, settingsLinks, remoteSession]);
  const openRequiredAction = knownRequiredAction?.target === 'terminal' && supportsTerminal && terminalLive && !drawer
    ? { label: t`打开终端`, run: openTerminal }
    : requiredSettings && settingsLinks
      ? knownRequiredAction.target === 'provider'
        ? { label: t`提供商设置`, run: settingsLinks.provider }
        : { label: t`Agent 设置`, run: settingsLinks.settings }
      : undefined;
  const requiredActionDetail = requiredSettings && remoteSession ? t`请在会话所属服务器的 Web 设置中继续。`
    : knownRequiredAction?.target === 'terminal' && !supportsTerminal ? t`请在运行 Agent 的电脑上继续。`
    : phase === 'attention' && Boolean(native.status.queue?.next || native.control?.inbox.some(entry => entry.placement === 'queued'))
      ? t`完成后会自动发送排队的消息。`
      : undefined;
  // A phone switches views from its menu; a subagent's transcript has no views of its own.
  const viewIds = visibleViews(prefs, offered, (id) => id !== 'terminal' || supportsTerminal);
  const views = viewIds.flatMap((id) => offered.filter((entry) => entry.id === id));
  const switcher = !mobileViewport && !subagentPage && views.length > 1;
  const viewsKey = viewIds.join();
  useViewShortcuts(viewIds, changeView, switcher && paneActive);
  const { header, terminalActions } = useNativeSessionHeader({
    renderHeader, session, native, backendCapabilities, serverAvailability, serverOffline, mobileViewport, layout, assistant, archived, held, live, starting, sendingInitial, phase, busy, working,
    silentConfigBoot, connectionNotice, providerFailureOwnedByAction, knownRequiredAction: Boolean(knownRequiredAction), recognizedInteraction, unknownAttention, supportsTerminal, terminalLive, drawer, openTerminal,
    approval, pickerBlocked, reopen, reopenDisabled, repairingNativeModel, restartingBackend, restartBackend, runtimeActionPending: Boolean(pendingRuntimeAction), runRuntimeAction, switchView, setDialog,
    view, changeView, switcher, placement: prefs.placement, viewsKey, offered, subagentOpen: subagentPage, subagentSplit, composerFullscreen, returnAction, liveOutputItems, editingPaths, infoNotice,
    runningSubagents, activeMemberRuns, memberRuns, calledSessions, callerId, hasActiveCalls, discussionAllowed, openDiscussion, onInspectMemberRun: setInspectedMemberRun,
    imageSource, fileAccess, renderer, activityControls, backgroundActivities, subagentBriefs, onOpenSession, onOpenCall, onOpenPath, onOpenOutputDiff, onOpenFollowDiff,
    ...(roomEnabled ? {
      roomParticipants: room.participants,
      roomTurns: room.turns,
      onOpenRoomSeat: openRoomSeat,
      onCancelRoomTurn: cancelRoomTurn,
      onMentionRoomParticipant: archived || held || view !== 'chat' ? undefined : mentionRoomParticipant,
      onAddRoomParticipant: archived || held || view !== 'chat' ? undefined : addRoomParticipant,
    } : {}),
  });
  const submitDisabled = serverOffline || held || sendingInitial || starting || switchingConfig || switchingModel || native.sending || native.interrupting || native.hasUnknownSubmission;
  const autoCompactDisabled = submitDisabled || Boolean(interaction) || !native.connected || Boolean(connectionState && connectionState !== 'connected');
  const compression = !archived && !held && (provider.compact || provider.autoCompact) ? {
    onCompact: provider.compact ? compactContext : undefined, onAutoCompact: conversationCommands.editAutoCompact,
    compacting, compactDisabled: autoCompactDisabled || working, autoCompactDisabled,
  } : undefined;
  const original = query && provider.commands.get(query.name);
  const dialogs = (
    <>
      {(dialog === 'share' || dialog === 'pdf') && <ShareDialog key={`${session.id}:${dialog}`} sessionId={session.id} serverId={serverId} title={session.title} purpose={dialog} open onOpenChange={(open) => { if (!open) setDialog(undefined); }} />}
      <HandoffDialog open={dialog === 'handoff'} onOpenChange={(open) => setDialog(open ? 'handoff' : undefined)} session={session} backends={backends} working={working} onLaunched={(result) => onLaunched?.(result)} onError={onError} />
      <SaveAutomationDialog open={dialog === 'automation'} onOpenChange={(open) => setDialog(open ? 'automation' : undefined)} session={session} backends={backends} onError={onError} />
      <MemberRunDetailDialog run={inspectedMemberRun} onClose={() => setInspectedMemberRun(undefined)} onOpenSession={onOpenSession} />
    </>
  );

  const owner = useLists((state) => state.owner);
  const { callSender, resolveCallSender, lineage, handedOff } = useSessionLineage({ session, findSession, referenceProjects, onOpenSession });

  const dots = switcher && prefs.placement === 'dots' ? <ViewDots views={views} value={view} onChange={changeView} /> : null;
  // One strip under every view, keyed so switching views keeps this very element: the dots stay on
  // the session's centre line instead of following the composer's column in one view and the full
  // width in another.
  const placed = dotsPlaced || view !== 'chat';
  // Reserve a slim non-overlapping strip under the terminal so view dots never sit on top of the
  // last rendered row (e.g. interactive slash menus); other plugin views still float over their ground.
  const dotsBar = dots && (
    <div key="view-dots" className={cn('flex h-6 shrink-0 items-center justify-center', view !== 'chat' && view !== 'terminal' && 'pointer-events-none absolute inset-x-0 bottom-0 z-10')}>
      <div
        className={cn('duration-[var(--duration-base)] ease-out-soft motion-reduce:transition-none', placed ? 'transition-[opacity,transform]' : 'pointer-events-none opacity-0')}
        style={{ transform: `translateX(${dotsShift}px)` }}
      >{dots}</div>
    </div>
  );

  const canStopStartingRun = native.mayStopStartingRun && backendCapabilities?.supportsInterrupt !== false
    && backendCapabilities?.supportsTargetedStop !== false;
  const canStopLive = native.control
    ? native.control.activeTurn?.canStop || backgroundCount > 0 && backendCapabilities?.supportsInterrupt
    : backendCapabilities?.supportsInterrupt;

  const resolveConversationCommand = conversationCommands.resolve;
  const canSteerDraft = useCallback<NonNullable<ComposerProps['canSteerDraft']>>(({ text, attachments, pendingUploads, references: draftRefs }) => canSteerInput({
    // Keep the steer placeholder on an empty draft until an unsupported attachment or reference is added.
    text: text.trim() ? text : 'x',
    attachments,
    pendingAttachmentMimes: pendingUploads.map((item) => (item.image ? 'image/*' : 'application/octet-stream')),
    context: draftRefs.filter(isFileReference).map(({ path, line }) => ({ path, ...(line !== undefined ? { line } : {}) })),
    sessionReferenceCount: draftRefs.filter(isSessionReference).length,
    isSlashCommand: Boolean(text.trim() && (provider.result(text) || resolveConversationCommand(text))),
  }, backendCapabilities), [backendCapabilities, provider, resolveConversationCommand]);

  const collaboration = useMemo<ComposerProps['collaboration']>(() =>
    roomEnabled && !projectSystem && agentMentions && session.origin?.channel?.audience !== 'public' ? {
      main: { backendId, backendProfileId: session.backendProfileId, model: session.model, memberId: session.agentMemberId,
        label: agentMentions.members?.find(item => item.id === session.agentMemberId)?.name },
      session: { id: session.id, workItemId: session.workItemId }, room: room.send,
    } : undefined, [roomEnabled, room.send, projectSystem, agentMentions, backendId, session.id, session.workItemId,
      session.backendProfileId, session.model, session.agentMemberId, session.origin?.channel?.audience]);

  /** What the chat view's composer and the one a session view draws in place both take: one draft, one way of sending. */
  const composerProps: ComposerProps = {
    projectId: session.projectId,
    serverObjectId: session.id,
    serverOffline: transportOffline,
    onRetryConnection: native.retryConnection,
    draftKey: session.id,
    enterBehavior: enterBehavior,
    mobileSettingsPrefix: approvalSummary,
    settingsDismissRevision: waitingForConfig ? settingsRevision ?? 0 : undefined,
    mobileSettingsLabel: fallbackActualLabel ?? cleanLabel(catalog.find((item) => item.value === selection.model)?.name ?? t({ message: '选择模型', context: 'terminal-model-picker-label' })),
    disabled: archived,
    submitDisabled,
    placeholder: archived ? t`会话已归档` : busy ? t`输入下一条消息…` : t`输入消息…`,
    steerPlaceholder: !archived && busy ? t`补充当前任务…` : undefined,
    canSteerDraft,
    pickersDisabled: pickersBlocked,
    ...(pickerBlocked ? { pickersBlockedReason: pickerBlocked } : {}),
    toolbar: approvalPicker,
    toolsPicker,
    endPickers: modelPicker,
    modelsLoading: catalogLoading && !catalog.length,
    modelsError: catalogError || (!catalogLoading && !catalog.length ? t`没有可用模型` : ''),
    ...(modelsWarning ? { modelsWarning } : {}),
    usage: native.context,
    ...compression,
    commands: conversationCommands.menu,
    allowUnknownCommand: conversationCommands.allowUnknown,
    pickerRequest,
    inlineSkills: slash.catalog?.inlineSkills ?? backendCapabilities?.inlineSkills,
    onSlashMenuOpen: slash.refresh,
    fileMentions: !assistant && Boolean(root),
    sessionMentions: referencesEnabled && backendCapabilities?.supportsSessionReferences === true,
    agentMentions,
    collaboration,
    referenceSessions: referenceSessions,
    referenceProjects: referenceProjects,
    recipientSessionId: session.id,
    onOpenReferenceSession: onOpenSession,
    unknownCommandHint: t`发送给 ${backendLabel}`,
    references: references,
    onReferencesChange: onReferencesChange,
    running: working,
    backgroundCount: backgroundCount,
    // A stop that could not be confirmed has its way out in the notice; a second stop has nothing to act on.
    onStop: blockage?.operation !== 'release_input' && (canStopStartingRun || canStopLive || native.interrupting || stopStatusInDock) ? stop : undefined,
    stopWhileSubmitting: canStopStartingRun,
    stopping: native.interrupting || stopStatusInDock, stopStatusInDock,
    stopDisabled: archived || held || native.interrupting || (!canStopStartingRun && (!canStopLive || !live && !native.status.activeTurn)),
    submitIntent: submitIntent,
    onSubmit: conversationCommands.submit,
    ...(sendLaterEnabled && !archived ? { onSendLater: conversationCommands.sendLater } : {}),
    onError: onError,
  };

  if (view !== 'chat') {
    const plugin = view === 'terminal' ? undefined : offered.find((entry) => entry.id === view);
    const pane = view === 'terminal' && terminalPane('min-h-0 flex-1', mobileViewport ? (
      <Tip label={t`切换对话视图`}><Button size="icon-xs" variant="quiet" aria-label={t`切换对话视图`} className="no-hover:size-11" onClick={switchNativeView}><IconMessagesSquare /></Button></Tip>
    ) : undefined, undefined, false);
    return (
      <div className="relative flex min-h-0 flex-1 flex-col">
        {header}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {plugin ? (
            <ComposerSlotContext.Provider value={archived ? null : composerProps}>
              <PluginView entry={plugin} projectId={session.projectId} sessionId={session.id} composer={archived ? undefined : SessionComposerSlot} />
            </ComposerSlotContext.Provider>
          ) : pane || (
            <EmptyState className="flex-1 pb-24" icon={<IconSquareTerminal />} title={t`终端未在运行`} description={t`重新打开 ${backendLabel} 后继续原生会话。`}>
              <Button variant="primary" disabled={reopenDisabled} onClick={() => void reopen()} busy={repairingNativeModel}><IconSquareTerminal /><Trans>重新打开</Trans></Button>
            </EmptyState>
          )}
        </div>
        {dotsBar}
        {dialogs}
      </div>
    );
  }


  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header}
      <div ref={sessionRef} className="@container relative flex min-h-0 flex-1">
      {/* Clipped sideways only: a column sliding after a step (`useSessionLayout`) stays off the aside,
          while menus opening above the composer still reach out. */}
      <div ref={readingColumnRef} className={cn('relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip', subagentPage && 'hidden')}>
      <div className={cn('pointer-events-none absolute inset-x-0 top-2 z-20', composerFullscreen && 'hidden')}>
        <ContentColumn outside className="flex flex-col gap-2">
          <FeedbackNotice scope={feedbackScope} tone="warning" floating dismissible={false}
            message={!configOwnsTerminalNotice && knownRequiredAction && requiredActionLabel}
            renderMessage={message => <>
              {requiredActionDiagnostic ? <FailureDetails text={message.text} detail={requiredActionDiagnostic} /> : message.text}
              {requiredActionDetail && <div>{requiredActionDetail}</div>}
            </>}
            action={() => openRequiredAction && <Button size="xs" variant="secondary" disabled={serverAvailability.entryOffline || serverAvailability.peerOffline} onClick={openRequiredAction.run}>{openRequiredAction.label}</Button>} />
          <FeedbackNotice scope={feedbackScope} floating dismissible={false}
            message={startupNotice === NATIVE_STARTUP_SLOW_NOTICE ? t`Agent 启动时间较长。` : startupNotice}
            action={() => supportsTerminal && terminalLive
              ? !drawer && <Button size="xs" variant="secondary" onClick={openDrawer}><Trans>打开终端</Trans></Button>
              : <Button size="xs" variant="secondary" onClick={native.retryConnection}><Trans>重试连接</Trans></Button>} />
          <FeedbackNotices scope={feedbackScope} messages={standingNotices} floating dismissible={false} recovered={native.connected && !connectionNotice && live}
            renderMessage={message => <FailureDetails text={message.text} detail={message.detail} />}
            action={message => message.id.startsWith('connection:')
              ? <Button size="xs" variant="secondary" onClick={native.retryConnection}><IconRotateCw /><Trans>重试连接</Trans></Button>
              : message.id.startsWith('session:') && banners.some(banner => banner.id === message.id) ? <Button size="xs" variant="secondary" disabled={reopenDisabled} busy={repairingNativeModel} onClick={() => void reopen()}>
                <IconRotateCw /><Trans context="terminal-resume-session">恢复会话</Trans>
              </Button> : undefined} />
          <FeedbackNotices scope={feedbackScope} messages={transientNotices} floating />
        </ContentColumn>
      </div>
      <ActivityContext.Provider value={activityControls}>
      <ImageSourceContext.Provider value={imageSource}>
      <FileAccessContext.Provider value={fileAccess}>
      <SubagentContext.Provider value={renderer}>
      <SubagentStoreContext.Provider value={native.subagents}>
      <AgentCallsProvider sessionId={session.id} projectId={session.projectId} activeCallId={siblingSessionId} onOpenSession={onOpenCall ?? onOpenSession}>
      <NativeJobStoreContext.Provider value={native.jobs}>
        {/*
          Hidden rather than unmounted while a subagent page is open, so returning keeps the place.
          In fullscreen the conversation stays visible — the design keeps it readable on purpose —
          but `inert` takes it out of the tab order and out of the pointer's way, so the only editing
          surface is the one the user is looking at. Reading still works: the composer hands the
          transcript the wheel deltas its own draft cannot spend through the session's explicit
          scroll handle, so the transcript coordinates reader intent and position together.
        */}
        {session.origin?.kind === 'attempt' && (
          <AttemptStrip session={session} findSession={findSession} onOpenSession={onOpenSession} onAdopted={onAttemptAdopted} onOpenGroup={onOpenAttemptGroup} onError={onError} />
        )}
        <div
          className="flex min-h-0 flex-1 flex-col"
          inert={composerFullscreen || undefined}
          aria-hidden={composerFullscreen || undefined}
        >
        <SessionMarksContext.Provider value={marks}>
        <ShareSessionContext.Provider value={shareSession}>
        <MessageCommandsContext.Provider value={mainCommands}>
        <CollaborationRowsContext.Provider value={collaborationRows}>
        <RoomActionsContext.Provider value={roomActions}>
        <TranscriptView
          scrollHandleRef={transcriptScrollRef}
          sessionId={session.id}
          onOpenSession={onOpenSession}
          newTopicDivider={supportsNewTopic}
          callSender={callSender}
          resolveCallSender={resolveCallSender}
          owner={owner}
          timeline={mergedTimeline}
          timelineVersion={mergedTimelineVersion}
          pendingConfirmationCount={interaction ? 1 : 0}
          metricsByRun={native.metricsByRun}
          resetVersion={native.resetVersion}
          turns={visibleTurns}
          turnsVersion={native.turnsVersion}
          outlineTarget={layout.nav === 'outline' && !subagentPage ? outlineSlot : null}
          loaded={native.loaded}
          catchingUp={native.catchingUp}
          historyLoad={historyLoad}
          onRetryHistory={native.retryConnection}
          running={working}
          activeTurnId={native.status?.activeTurnId}
          root={root}
          onOpenPath={onOpenPath}
          onRevealPath={onRevealPath}
          hasMoreHistory={Boolean(native.history?.hasMore)}
          historyContextIncomplete={native.history?.contextIncomplete}
          historyStale={native.historyStale}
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
          onOpenTerminal={inspectTerminal}
          onRetryNativeRun={run => native.retryNativeRun(run, assistantMain ? workbenchAppearanceConnection : undefined)}
          onCheckNativeRun={backendCapabilities?.supportsRecovery ? checkRunWithFeedback : undefined}
          nativeRecoveries={native.recoveries}
          onContinueNativeRun={confirmContinueNativeRun}
          onCancelNativeRun={native.cancelNativeRun}
          turnStatusByTurn={native.turnStatusByTurn}
          linkedActivities={native.linkedActivities}
          persistedHeights={native.heights}
          persistedRemembered={native.remembered}
          onRestoreNativeRun={async (run) => {
            const draft = await native.recoverNativeRun(run);
            if (!draft || !recipientAlive.current) return;
            setRestoreDraft({ text: draft.text, attachments: draft.attachments, context: draft.context, onPersisted: draft.onPersisted, nonce: Date.now() });
          }}
          retryableFailedRunId={retryableFailedRunId}
          retryFailedTurnBlockedReason={serverOffline ? serverAvailability.sendDisabledReason : undefined}
          onRetryFailedTurn={retryFailedTurn}
          failureNavigation={failureNavigation}
          onTurnAction={archived || assistant || linkedMember ? undefined : turnAction}
          onDiscuss={discussionAllowed && !archived ? discuss : undefined}
          onQuote={archived || held ? undefined : quote}
          lead={lineage}
          runActionPending={runActionPending}
          noticeRunId={held ? undefined : noticeRunId}
          focus={discussionFocus ?? focus}
          progress={!stopStatusInDock && blockage?.operation !== 'release_input' && (stoppingTurn || showWorking)
            ? <WorkingIndicator
                startedAt={stoppingTurn || sendingTurn ? undefined : workingSince}
                outputRate={stoppingTurn || sendingTurn || !workingInTimeline ? undefined : native.status.outputRate}
                metrics={stoppingTurn || sendingTurn || !workingInTimeline ? undefined : workingMetrics}
                connected={native.connected}
                label={stoppingTurn ? t`停止中` : compacting ? t`正在压缩上下文` : resumingTurn ? t`恢复中` : sendingTurn ? t`正在发送` : undefined}
                progress={turnProgress}
                agentLabel={backendLabel}
              />
            : delegatedAgents + delegatedWorkflows > 0 && visibleTimeline.length > 0
              ? <BackgroundWorkIndicator
                  agents={delegatedAgents}
                  workflows={delegatedWorkflows}
                  onOpen={() => stores.ui.setSessionInfoOpen(session.id, true)}
                />
              : undefined}
          empty={!working && !collaborationRows.size && (
            <div className="flex flex-col items-center gap-2 py-24 text-center">
              <p className="text-xl font-semibold text-fg">{session.title}</p>
            </div>
          )}
        >
          <CollaborationRows />
          {/* The parent card stays with its hidden transcript, preserving its draft and submission. */}
          {interaction && (!knownRequiredAction || recognizedInteraction) && (
            <div data-pending-confirmation>
              <NativeInteractionCard
                key={`${session.id}:${interaction.id}`}
                sessionId={session.id}
                interaction={interaction}
                connected={native.connected && !serverOffline}
                onRespond={respondInteraction}
                onSync={native.syncInteraction}
                onOpenTerminal={supportsTerminal && (terminalLive || !reopenDisabled) ? openTerminal : undefined}
              />
            </div>
          )}
          {/* With a terminal the header's pill opens it; a phone's header pill is not a button. */}
          <FeedbackNotice scope={feedbackScope} tone="warning" className="mt-5"
            message={unknownAttention && supportsTerminal && mobileViewport && t`${backendLabel} 正在等待操作。` + t`请打开终端继续。`}
            action={() => supportsTerminal && !drawer ? <Button size="xs" variant="secondary" onClick={openDrawer}><Trans>打开终端</Trans></Button> : undefined} />
          {query && (
            <ConversationQueryCard
              key={`${query.scope}:${query.name}`}
              name={query.name}
              session={session}
              close={() => setDialog(current => current === query ? undefined : current)}
              menu={conversationCommands.menu}
              slash={slash}
              usage={native.context}
              compression={compression}
              backendLabel={backendLabel}
              cwd={root}
              runNative={!archived && !submitDisabled && original && original.kind !== 'skill' && !original.path
                ? () => submit(`/${query.name}`, [], []) : undefined}
            />
          )}
          {handedOff}
      </TranscriptView>
        </RoomActionsContext.Provider>
        </CollaborationRowsContext.Provider>
        </MessageCommandsContext.Provider>
        </ShareSessionContext.Provider>
        </SessionMarksContext.Provider>
        </div>
      </NativeJobStoreContext.Provider>
      </AgentCallsProvider>
      </SubagentStoreContext.Provider>
      </SubagentContext.Provider>
      </FileAccessContext.Provider>
      </ImageSourceContext.Provider>

      {/* Opened by the reader or by an agent waiting on the terminal; either way it grows in, and its
          bottom gap travels with it so the composer below never moves on its own. */}
      {!mobileViewport && (
        <Collapse open={drawer && (terminalLive || terminalStarting)} className="shrink-0">
          <ContentColumn outside className="flex h-[min(50dvh,720px)] flex-col pb-2">
            {terminalPane('min-h-0 flex-1 overflow-hidden rounded-card border border-line', (
              <Tip label={t({ message: '收起终端', context: 'terminal-collapse-terminal' })}><Button size="icon-xs" variant="quiet" aria-label={t({ message: '收起终端', context: 'terminal-collapse-terminal' })} onClick={closeDrawer}><IconChevronDown /></Button></Tip>
            ))}
          </ContentColumn>
        </Collapse>
      )}

      {mobileViewport && (
        <Dialog open={drawer && (terminalLive || terminalStarting) && !subagentPage} onOpenChange={(open) => { if (!open) closeDrawer(); }}>
          <DialogContent mobileFullscreen hideClose aria-describedby={undefined} className="p-0">
            <DialogTitle className="sr-only"><Trans>{backendLabel} 终端</Trans></DialogTitle>
            {terminalPane('min-h-0 flex-1 overflow-hidden', (
              <Tip label={t`返回对话`}><Button size="icon-xs" variant="quiet" aria-label={t`返回对话`} className="size-11" onClick={closeDrawer}><IconMessagesSquare /></Button></Tip>
            ))}
          </DialogContent>
        </Dialog>
      )}

      <ContentColumn outside className={cn('relative flex flex-col gap-2 pb-3 md:pb-5', dots && !composerFullscreen && 'md:pb-1')}>
        {/* The composer stays mounted, so its draft survives the hold; `contents` keeps its layout as it was. */}
        <div className={held ? 'hidden' : 'contents'} inert={held}>
          <Composer
            {...composerProps}
            fullscreen={composerFullscreen && !held}
            onFullscreenChange={setComposerFullscreen}
            onTranscriptWheel={forwardTranscriptWheel}
            dock={dock}
            aboveOverlay={aboveOverlay}
            aboveOverlayRef={held ? undefined : aboveOverlayRef}
            dockAttached={queueShown}
            restoreDraft={restoreDraft}
            onRestoreDraftConsumed={consumeRestoreDraft}
            quote={quoted}
            onQuoteConsumed={consumeQuote}
          />
        </div>
        {held && (blockageNotice ?? <TerminalHoldBar session={session} />)}
      </ContentColumn>
      </ActivityContext.Provider>
      </div>
      {/*
        One place in the tree for both presentations, so switching between them (by the reader, or by
        the session growing too narrow for the column) keeps the transcript where the reader was. As a
        page it takes the conversation's place; as a column it takes the aside's.
      */}
      {subagentOpen && (
        <div
          ref={subagentColumnRef}
          className={cn('relative flex min-h-0 min-w-0 flex-col', subagentSplit ? '@container shrink-0 edge-l' : 'flex-1')}
          style={subagentSplit ? { width: `min(var(--subagent-w), calc(100% - ${SESSION_SPLIT_READING_MIN}px))` } : undefined}
        >
          {subagentSplit && (
            <ResizeHandle
              axis="x"
              grow={-1}
              value={subagentWidth}
              min={SUBAGENT_MIN}
              // Wider than this and the conversation beside it would drop below its own minimum.
              max={() => Math.min(SUBAGENT_MAX, (subagentColumnRef.current?.parentElement?.clientWidth ?? 0) - SESSION_SPLIT_READING_MIN)}
              label={t`调整子 Agent 宽度`}
              onPreview={(width) => paintPaneWidth('subagent', width)}
              onChange={(width) => stores.ui.set({ subagentWidth: width })}
              onReset={() => stores.ui.set({ subagentWidth: SUBAGENT_DEFAULT })}
              className="absolute inset-y-0 -left-1.5 w-3"
            />
          )}
          <ActivityContext.Provider value={activityControls}>
          <ImageSourceContext.Provider value={imageSource}>
          <FileAccessContext.Provider value={fileAccess}>
          <SubagentContext.Provider value={renderer}>
          <SubagentStoreContext.Provider value={native.subagents}>
          <AgentCallsProvider sessionId={session.id} projectId={session.projectId} activeCallId={siblingSessionId} onOpenSession={onOpenCall ?? onOpenSession}>
          <NativeJobStoreContext.Provider value={native.jobs}>
          {/* The answer menu a subagent's transcript offers is the conversation's, less what cannot reach a
              subagent's message: no 收藏 (it opens its message in the conversation), and no Run to fork or rewind. */}
          <ShareSessionContext.Provider value={shareSession}>
          <MessageCommandsContext.Provider value={messageCommands}>
            <SubagentSession
              stack={subagentStack}
              presentation={subagentSplit ? 'split' : 'page'}
              aside={subagentPage && layout.aside === 'column'}
              projectId={session.projectId}
              outputs={!assistant}
              onOpenOutputDiff={onOpenOutputDiff}
              onPresentationChange={subagentSplit ? () => stores.ui.set({ subagentSplit: false })
                : splitFits && !mobileViewport ? () => stores.ui.set({ subagentSplit: true }) : undefined}
              onBack={() => setSubagentStack((stack) => stack.slice(0, -1))}
              onClose={() => setSubagentStack([])}
              onOpen={openNestedSubagent}
              onSwitch={openSubagent}
              briefs={subagentBriefs}
              findEvent={findSubagentEvent}
              sessionId={session.id}
              sessionTitle={session.title}
              pendingConfirmation={subagentPage && Boolean(interaction)}
              root={root}
              onOpenPath={onOpenPath}
              onRevealPath={onRevealPath}
            />
          </MessageCommandsContext.Provider>
          </ShareSessionContext.Provider>
          </NativeJobStoreContext.Provider>
          </AgentCallsProvider>
          </SubagentStoreContext.Provider>
          </SubagentContext.Provider>
          </FileAccessContext.Provider>
          </ImageSourceContext.Provider>
          </ActivityContext.Provider>
        </div>
      )}
      {/* The column follows the session's width alone: what the conversation holds, or a subagent
          page covering it, never adds or removes it; a subagent beside the conversation takes its place, and a
          subagent page brings its own, with the same rules and that subagent's contents. */}
      {layout.aside === 'column' && !subagentPage && (
        <SubagentContext.Provider value={renderer}>
          <ActivityContext.Provider value={activityControls}>
          <SessionAside
            projectId={session.projectId}
            sessionId={session.id}
            outlineRef={setOutlineSlot}
            goal={goal}
            todos={todoEntries}
            subagentStore={native.subagents}
            jobStore={native.jobs}
            backgroundTasks={backgroundActivities}
            reportedBackground={native.status.activity?.background ?? 0}
            subagentBriefs={subagentBriefs}
            calledSessions={calledSessions}
            activeCallId={siblingSessionId}
            memberRuns={memberRuns}
            onOpenSession={onOpenSession}
            onOpenCall={onOpenCall}
            onInspectRun={setInspectedMemberRun}
            syncOutputs={native.outputs}
            outputTurns={native.outlineTurns}
            timeline={visibleTimeline}
            timelineVersion={native.timelineVersion}
            root={root}
            onOpenPath={onOpenPath}
            onOpenOutputDiff={onOpenOutputDiff}
            outputs={!assistant}
          />
          </ActivityContext.Provider>
        </SubagentContext.Provider>
      )}
      {/* 黑马跑酷, opened from the palette: in the room right of the composer, measured against this pane. */}
      {!composerFullscreen && !subagentOpen && <RunnerDock working={working} needsYou={needsYou} />}
      {discussionOpen !== undefined && discussionAllowed &&
        <DiscussionPanel
          parent={session}
          active={Boolean(discussionOpen)}
          source={discussionSource}
          onRequestConsumed={consumeDiscussionRequest}
          openRequest={discussionRequest}
          enterBehavior={enterBehavior}
          onClose={closeDiscussion}
          onSessionChanged={onSessionChanged}
          onOpenSource={(source) => {
            setDiscussionFocus({ ...source.anchor, quote: source.quote });
            closeDiscussion();
          }}
          onBringBack={(text) => {
            setRestoreDraft({ text: text.split('\n').map(line => `> ${line}`).join('\n') + '\n\n', attachments: [], nonce: Date.now() });
            closeDiscussion();
          }}
        />}
      </div>
      {!composerFullscreen && dotsBar}
      {dialogs}
    </div>
  );
}
