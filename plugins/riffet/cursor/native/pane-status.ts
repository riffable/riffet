import type { ApprovalMode, NativeStatus } from '@contracts';
import type { AgentDispatchHold, AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { awakeClock, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { CursorPort } from '../host-port.js';
import type { CursorConfigSwitch } from './config-switch.js';
import { adoptableApproval, approvalFromFooter } from './configure-gate.js';
import { cursorLiveTurnIs, type CursorLive } from './live.js';
import { cursorComposerEmpty, inspectCursorSurface } from './screen.js';
import { restoredDraftMatches } from './input-delivery.js';
import type { Transcript } from './transcript.js';
import { liveStoreTurn, cursorTurns, type CursorTurnEvidence, type IdlePane } from './turn-evidence.js';
import type { NativeTurnObserver } from './turn-observer.js';
import { subviewPhase, transcriptWorking, type Watch } from './watch.js';

const UNRECOGNIZED_PANE_NOTICE_MS = 2_000;
/** `Model unavailable on Free … Switch to an included model to continue.` */
const MODEL_NOT_IN_PLAN = /\bmodel unavailable\b|\bswitch to an included model\b/i;
const UNRECOGNIZED_PANE_NOTICE = '暂时无法识别 CLI 终端画面，正在等待它恢复；如长时间无变化，请打开终端查看。';
/**
 * How long a CLI may boot without drawing its footer before the session asks for the terminal.
 * Behind a remote gateway a healthy cursor-agent takes 20–30 s to its first prompt, so a shorter
 * window flagged ordinary starts as stuck. The login screen is recognized on sight instead.
 */
export const CURSOR_BOOT_STALL_MS = 60_000;

/** What reading the pane needs besides the watch: the conversation's turn evidence and switch state. */
export interface PaneContext {
  port: CursorPort;
  live?: CursorLive;
  observer(): NativeTurnObserver | undefined;
  turns: CursorTurnEvidence;
  configs: CursorConfigSwitch;
}

/** One status pass's reading of a captured pane. */
export interface PaneReading {
  status: NativeStatus;
  dispatchHold: AgentDispatchHold;
  notice?: string;
  noticeLevel: NativeStatus['noticeLevel'];
  /** Set when the pane sits at its idle prompt with a painted footer. */
  idlePane?: IdlePane;
  /** The approval mode this pass read off the footer itself, never a cached fallback. */
  observedApproval?: ApprovalMode;
}

/** The pane as one status pass captured it, with what the watch's chat named before the capture. */
export interface PaneCapture {
  terminal: { id: string; epoch: number; ownerId?: string };
  frame: TerminalSurfaceFrame | undefined;
  shown: Awaited<ReturnType<CursorPort['dialogs']['current']>> | undefined;
  chat: Transcript | undefined;
  root: string | undefined;
  screenTurn: string | undefined;
  stalled: boolean;
}

/**
 * Reads the phase, footer values and notice of a captured pane, weighed against the live tap and the
 * followed store. Updates the watch's pane bookkeeping (boot, login, busy time, CLI error, unrecognized pane).
 */
export function readPane(watch: Watch & { booting: NonNullable<Watch['booting']> }, session: AgentSessionView, capture: PaneCapture, context: PaneContext): PaneReading {
  const { terminal: info, frame, shown, chat, root, screenTurn } = capture;
  let { stalled } = capture;
  let startupNotice: string | undefined;
  let startupNoticeLevel: NativeStatus['noticeLevel'] = 'warning';
  const nativeSessionId = session.nativeSessionId;
  const liveStep = nativeSessionId ? context.live?.read(nativeSessionId) : undefined;
  const protocolOpen = context.turns.openUnstopped(session.id, liveStep);
  const surface = frame && inspectCursorSurface(frame, watch.surface, true, protocolOpen);
  const reading = surface?.reading ?? watch.surface.observeMissing(info.id, info.epoch, Date.now());
  const { footer, subview, error: cliError, ...parsed } = surface?.state ?? { footer: false, phase: 'attention' as const };
  const interaction = shown
    ?? (context.port.dialogs.isResponding(info.id) ? watch.status.interaction : undefined);
  const configBoot = context.configs.booting(session.id, info.id);
  const readyFooter = configBoot
    ? (footer && parsed.phase === 'idle' && surface !== undefined && cursorComposerEmpty(surface))
    : (footer && (parsed.phase !== 'attention' || watch.booted === info.id));
  if (readyFooter || subview || interaction || stalled) {
    if (readyFooter || subview) watch.booted = info.id;
    if (configBoot) context.configs.endBoot(session.id);
  }
  // The resume picker is shown instead of the footer on purpose; everything else footer-less is boot.
  const booting = !readyFooter && !subview && watch.booted !== info.id && !(session.resumePicker && !session.nativeSessionId);
  // After the login splash, the TUI can wait for browser authentication or redraw. Only
  // a real prompt, a recognized dialog or a new terminal may close this wait.
  if (!footer && !subview && surface?.login) watch.booting.login = true;
  if (readyFooter || subview || interaction) watch.booting.login = false;
  const login = watch.booting.login;
  if (login) {
    stalled = true;
    if (configBoot) context.configs.endBoot(session.id);
  }
  const effectiveFooter = configBoot && !readyFooter ? false : footer;
  const turnId = liveStep?.broken !== undefined && liveStep.prompt === watch.submittedInput?.text
    ? liveStoreTurn(liveStep, watch.chat) : watch.chat?.turnId();
  const turnRun = nativeSessionId && turnId
    ? context.port.runsOfTurn(session.id, nativeSessionId, turnId).find(run => !run.intent) : undefined;
  // A request can paint its error and restore the prompt before the store publishes the new root.
  // The exact restored input identifies the error even if its text is the same as on the last turn.
  const submitted = turnRun?.renderedText;
  const restored = cliError && frame && submitted && watch.chat === chat ? inspectCursorSurface(frame) : undefined;
  const leasedInput = watch.submittedInput;
  const ownsLease = !!leasedInput && leasedInput.runId === turnRun?.id && leasedInput.terminalId === info.id
    && leasedInput.epoch === info.epoch && leasedInput.nativeSessionId === nativeSessionId && !info.ownerId && !session.terminalHold;
  const restoredInput = frame && watch.chat === chat ? inspectCursorSurface(frame) : undefined;
  const brokenRestored = context.turns.restoredBeforeOutput(watch, session, info, restoredInput, liveStep);
  const failure = brokenRestored ? 'Cursor sent the request, but its stream disconnected before producing any output; the message was not executed.'
    + (cliError ? ' ' + cliError : '') : undefined;
  const ownedError = failure ?? (restored && submitted && restoredDraftMatches(restored, ownsLease ? leasedInput!.text : submitted, ownsLease) ? cliError : undefined);
  const effectiveParsedPhase = ownedError ? 'idle'
    : configBoot && booting && parsed.phase === 'busy' ? 'attention' : parsed.phase;
  if (effectiveParsedPhase === 'busy' || subview?.working) watch.paneBusyAt = Date.now();
  if (cliError !== watch.cliError?.text) watch.cliError = cliError
    ? { text: cliError, paneBusyAt: watch.paneBusyAt, chatId: chat?.chatId, turn: screenTurn } : undefined;
  const error = watch.cliError;
  const currentError = ownedError ?? (error?.paneBusyAt === watch.paneBusyAt && error.chatId === watch.chat?.chatId
    && error.turn === (watch.chat?.turnId() ?? watch.chat?.rootId) ? error.text : undefined);
  if (currentError && turnId && liveStep && cursorLiveTurnIs(liveStep, turnId)
    && turnRun?.state === 'failed' && turnRun.stage === 'provider_failed') context.turns.noteStopped(session.id, liveStep.step);
  const outcomeKnown = Boolean(effectiveParsedPhase === 'idle' && turnId && nativeSessionId && watch.chat?.chatId === nativeSessionId
    && context.observer()?.recordedOutcome?.(session.id, { nativeSessionId, turnId }));
  // An unknown terminal outcome still holds the queue, but cannot invent an executing turn.
  const runFinished = Boolean(turnRun && ['failed', 'interrupted', 'cancelled', 'completed'].includes(turnRun.state)
    && !context.turns.openUnstopped(session.id, liveStep));
  // A stop already confirmed this pane idle. The step file it left unsealed is not a hidden turn.
  const stoppedLiveStep = context.turns.stoppedStep(session.id);
  const ignoreStopped = effectiveParsedPhase === 'idle' && stoppedLiveStep !== undefined && liveStep?.step === stoppedLiveStep;
  const liveStreaming = Boolean(liveStep && !ignoreStopped && ((!liveStep.sealed && liveStep.parts.length > 0)
    || (booting && !configBoot && liveStep.step.endsWith(':0') && Boolean(liveStep.prompt))));
  // The protocol stream is the first word on a turn (docs/TURN-LIFECYCLE.md §4.6): open means working, whatever
  // the pane shows or which turn the store has reached. Only without it does the store's growth stand in.
  const protocolKnowsTurn = Boolean(context.turns.protocolTurn(watch.chat, liveStep));
  const storeWorking = !protocolKnowsTurn && watch.chat !== undefined
    && transcriptWorking({ awaitingReply: watch.chat.awaitingReply(), lastActivityAt: watch.chat.lastActivityAt, paneBusyAt: watch.paneBusyAt })
    && context.turns.storeAwaitsReply(session, watch.chat);
  const hiddenTurn = !configBoot && (effectiveParsedPhase === 'idle' || booting) && !currentError
    && (protocolOpen || (!outcomeKnown && !runFinished && (liveStreaming || storeWorking)));
  const feedback = surface?.feedback;
  let phase: NativeStatus['phase'] = interaction || login || feedback ? 'attention'
    : subview ? subviewPhase({ working: subview.working, previous: watch.status.phase, ...(watch.chat ? { transcript: { awaitingReply: context.turns.storeAwaitsReply(session, watch.chat), lastActivityAt: watch.chat.lastActivityAt } } : {}) })
    : effectiveParsedPhase === 'busy' || hiddenTurn ? 'busy' : booting && !stalled ? 'starting' : effectiveParsedPhase;
  const explained = Boolean(interaction || login || feedback || subview);
  const unresolved = reading.foreground === 'unknown' && !explained && !ownedError;
  // Only a tracked config relaunch has the longer startup deadline. A terminal mode that
  // intercepts keys still uses the shared deadline while the relaunched CLI is coming up.
  const monitorUnknown = unresolved && (!(configBoot && booting)
    || reading.reason === 'terminal_blocker' || reading.reason === 'alt_screen');
  watch.surfaceUnknownSince = monitorUnknown ? reading.unknownSince : undefined;
  const terminalAttention = monitorUnknown && reading.escalationReady;
  if (!monitorUnknown) watch.surfaceDriftReported = false;
  if (explained) watch.surface.reset();
  if (terminalAttention) {
    phase = 'attention';
    if (frame && !watch.surfaceDriftReported) {
      watch.surfaceDriftReported = true;
      const zones = Object.entries(reading.zones).filter(([, value]) => value)
        .map(([name, value]) => `${name}=[${value.left},${value.top},${value.right},${value.bottom}]`).join(' ');
      console.warn(`[riffet] Cursor surface unknown: ${reading.reason ?? 'foreground_unknown'} ${frame.cols}x${frame.rows}${zones ? ` ${zones}` : ''}`);
      context.port.reportSurfaceDrift?.(frame, reading);
    }
  } else if (monitorUnknown && phase === 'attention') {
    phase = watch.status.phase === 'busy' ? 'busy' : watch.status.phase === 'idle' ? 'idle' : 'starting';
    if (reading.unknownSince !== undefined && awakeClock().elapsedSince(reading.unknownSince, frame?.capturedAt ?? Date.now()) >= UNRECOGNIZED_PANE_NOTICE_MS) {
      startupNotice = UNRECOGNIZED_PANE_NOTICE;
      startupNoticeLevel = 'info';
    }
  }
  if (watch.failedDraftBlocked && surface?.reading.draft === 'foreignDraft') {
    startupNotice = 'Cursor 未清掉输入框中的草稿，请在终端清空后重试。';
    startupNoticeLevel = 'warning';
  } else if (booting && stalled && !interaction && !login) startupNotice = 'CLI 尚未出现可输入的提示栏，请查看终端中的登录、提示或错误。就绪后会自动恢复。';
  else if (currentError && phase === 'idle' && !turnRun) {
    // A model outside the plan fails the same way again until the model changes.
    const next = MODEL_NOT_IN_PLAN.test(currentError) ? '换一个可用的模型后，发送「继续」可以让它接着做。' : '发送「继续」可以让它接着做。';
    startupNotice = `Cursor CLI 报错，上一轮已中断：${currentError.replace(/[.。]\s*$/, '')}。${next}`;
    startupNoticeLevel = 'error';
  }
  // A painted footer is the whole truth about the model and the approval mode; while the CLI
  // is booting or a dialog covers it, the last known values are kept instead of blinking out.
  const model = (effectiveFooter ? parsed.model : undefined) ?? watch.status.model;
  const permission = effectiveFooter ? parsed.permission : watch.status.permission;
  const approval = effectiveFooter ? approvalFromFooter(parsed.permission) : watch.status.approval;
  const status: NativeStatus = {
    ...parsed, phase: cursorTurns.report(watch, phase, interaction ? 'screen' : hiddenTurn ? 'transcript' : 'screen'),
    ...(interaction ? { interaction } : {}),
    ...(watch.failedDraftBlocked && surface?.reading.draft === 'foreignDraft' ? { requiredAction: { reason: 'terminal', target: 'terminal' } }
      : login && !interaction ? { requiredAction: { reason: 'login', target: 'terminal' } }
      : terminalAttention ? { requiredAction: { reason: 'terminal', target: 'terminal' } } : {}),
    ...(model ? { model } : {}),
    ...(permission ? { permission } : {}),
    ...(approval ? { approval } : {}),
  };
  const idle = effectiveFooter && !subview && effectiveParsedPhase === 'idle' && status.phase === 'idle'
    && watch.chat === chat && chat?.rootId === root;
  const atComposer = effectiveFooter && effectiveParsedPhase === 'idle' && !subview;
  const emptyComposer = atComposer && surface !== undefined && cursorComposerEmpty(surface);
  const draft = atComposer && reading.draft === 'foreignDraft';
  const dispatchHold = status.phase === 'attention' || interaction || login || feedback || draft || (info.ownerId && subview)
    ? 'attention'
    : monitorUnknown || status.phase === 'busy' || surface?.controls.followUps ? 'turn_running'
    : status.phase === 'idle' && context.turns.hasOpenTurn(session, liveStep && context.turns.activeLiveTurn(session, liveStep)) ? 'turn_running'
    : emptyComposer && status.phase === 'idle' ? null : undefined;
  return {
    status,
    dispatchHold,
    notice: startupNotice,
    noticeLevel: startupNoticeLevel,
    ...(idle ? { idlePane: { terminalId: info.id, epoch: info.epoch, error: currentError, outcomeKnown,
      ...(brokenRestored ? { restoredInput: leasedInput, brokenStep: liveStep, paneError: cliError } : {}) } } : {}),
    observedApproval: adoptableApproval(effectiveFooter, parsed.permission),
  };
}
