import type { ApprovalMode, NativeStatus } from '@contracts';
import type { AgentDispatchHold, AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { CURSOR_AGENT_READY_PATTERN, cursorPromptBar, cursorPromptBarEmpty } from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import type { CursorConfigSwitch } from './config-switch.js';
import { adoptableApproval, approvalFromFooter } from './configure-gate.js';
import type { CursorLive } from './live.js';
import { cursorFeedbackPrompt, cursorLoginPrompt, parseScreen, turnControls } from './screen.js';
import type { Transcript } from './transcript.js';
import { cursorTurns, type CursorTurnEvidence, type IdlePane } from './turn-evidence.js';
import type { NativeTurnObserver } from './turn-observer.js';
import { subviewPhase, transcriptWorking, type Watch } from './watch.js';

/**
 * A pane with no prompt bar and no known dialog is usually a redraw, a resize or a notice that is
 * about to go. It keeps its last phase; past the first window the status says the screen is not
 * read, and only past the second does the session ask for the terminal.
 */
const UNRECOGNIZED_PANE_NOTICE_POLLS = 4;
const UNRECOGNIZED_PANE_ATTENTION_POLLS = 16;
/** `Model unavailable on Free … Switch to an included model to continue.` */
const MODEL_NOT_IN_PLAN = /\bmodel unavailable\b|\bswitch to an included model\b/i;
const UNRECOGNIZED_PANE_NOTICE = '暂时无法识别 CLI 终端画面，正在等待它恢复；如长时间无变化，请打开终端查看。';
/**
 * How long a CLI may boot without drawing its footer before the session asks for the terminal.
 * Behind a remote gateway a healthy cursor-agent takes 20–30 s to its first prompt, so a shorter
 * window flagged ordinary starts as stuck. The login screen is recognized on sight instead.
 */
export const CURSOR_BOOT_STALL_MS = 60_000;

/** The bottom of a pane, enough to tell which dialog it was, for the server log. */
function paneTail(screen: string): string {
  return screen.split('\n').map(line => line.trimEnd().slice(0, 200)).filter(Boolean).slice(-16).map(line => `  | ${line}`).join('\n');
}

/** What reading the pane needs besides the watch: the conversation's turn evidence and switch state. */
export interface PaneContext {
  pollMs: number;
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
  screen: string;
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
  const { terminal: info, screen, shown, chat, root, screenTurn } = capture;
  let { stalled } = capture;
  let startupNotice: string | undefined;
  let startupNoticeLevel: NativeStatus['noticeLevel'] = 'warning';
  const { footer, subview, error: cliError, ...parsed } = parseScreen(screen);
  const interaction = shown
    ?? (context.port.dialogs.isResponding(info.id) ? watch.status.interaction : undefined);
  const configBoot = context.configs.booting(session.id, info.id);
  const readyFooter = configBoot
    ? (footer && parsed.phase === 'idle' && CURSOR_AGENT_READY_PATTERN.test(screen))
    : (footer && (parsed.phase !== 'attention' || watch.booted === info.id));
  if (readyFooter || subview || interaction || stalled) {
    if (readyFooter || subview) watch.booted = info.id;
    if (configBoot) context.configs.endBoot(session.id);
  }
  // The resume picker is shown instead of the footer on purpose; everything else footer-less is boot.
  const booting = !readyFooter && !subview && watch.booted !== info.id && !(session.resumePicker && !session.nativeSessionId);
  // After the login splash, the TUI can wait for browser authentication or redraw. Only
  // a real prompt, a recognized dialog or a new terminal may close this wait.
  if (!footer && !subview && cursorLoginPrompt(screen)) watch.booting.login = true;
  if (readyFooter || subview || interaction) watch.booting.login = false;
  const login = watch.booting.login;
  if (login) {
    stalled = true;
    if (configBoot) context.configs.endBoot(session.id);
  }
  const effectiveFooter = configBoot && !readyFooter ? false : footer;
  const effectiveParsedPhase = configBoot && booting && parsed.phase === 'busy' ? 'attention' : parsed.phase;
  if (effectiveParsedPhase === 'busy' || subview?.working) watch.paneBusyAt = Date.now();
  if (cliError !== watch.cliError?.text) watch.cliError = cliError
    ? { text: cliError, paneBusyAt: watch.paneBusyAt, chatId: chat?.chatId, turn: screenTurn } : undefined;
  const error = watch.cliError;
  const currentError = error?.paneBusyAt === watch.paneBusyAt && error.chatId === watch.chat?.chatId
    && error.turn === (watch.chat?.turnId() ?? watch.chat?.rootId) ? error.text : undefined;
  const turnId = watch.chat?.turnId();
  const nativeSessionId = session.nativeSessionId;
  const outcomeKnown = Boolean(effectiveParsedPhase === 'idle' && turnId && nativeSessionId && watch.chat?.chatId === nativeSessionId
    && context.observer()?.recordedOutcome?.(session.id, { nativeSessionId, turnId }));
  const liveStep = nativeSessionId ? context.live?.read(nativeSessionId) : undefined;
  // A stop already confirmed this pane idle. The step file it left unsealed is not a hidden turn.
  const stoppedLiveStep = context.turns.stoppedStep(session.id);
  const ignoreStopped = effectiveParsedPhase === 'idle' && stoppedLiveStep !== undefined && liveStep?.step === stoppedLiveStep;
  const liveStreaming = Boolean(liveStep && !ignoreStopped && ((!liveStep.sealed && liveStep.parts.length > 0)
    || (booting && !configBoot && liveStep.step.endsWith(':0') && Boolean(liveStep.prompt))));
  // The protocol stream is the first word on a turn (docs/TURN-LIFECYCLE.md §4.6): open means working, whatever
  // the pane shows or which turn the store has reached. Only without it does the store's growth stand in.
  const protocolOpen = context.turns.openUnstopped(session.id, liveStep);
  const protocolKnowsTurn = Boolean(context.turns.protocolTurn(watch.chat, liveStep));
  const storeWorking = !protocolKnowsTurn && watch.chat !== undefined
    && transcriptWorking({ awaitingReply: watch.chat.awaitingReply(), lastActivityAt: watch.chat.lastActivityAt, paneBusyAt: watch.paneBusyAt })
    && context.turns.storeAwaitsReply(session, watch.chat);
  const hiddenTurn = !configBoot && (effectiveParsedPhase === 'idle' || booting) && !currentError
    && (protocolOpen || (!outcomeKnown && (liveStreaming || storeWorking)));
  const feedback = cursorFeedbackPrompt(screen);
  let phase: NativeStatus['phase'] = interaction || login || feedback ? 'attention'
    : subview ? subviewPhase({ working: subview.working, previous: watch.status.phase, ...(watch.chat ? { transcript: { awaitingReply: context.turns.storeAwaitsReply(session, watch.chat), lastActivityAt: watch.chat.lastActivityAt } } : {}) })
    : effectiveParsedPhase === 'busy' || hiddenTurn ? 'busy' : booting && !stalled ? 'starting' : effectiveParsedPhase;
  if (phase !== 'attention' || interaction || login || feedback || booting) watch.unrecognized = undefined;
  else {
    watch.unrecognized ??= { since: Date.now(), logged: false };
    const unread = Date.now() - watch.unrecognized.since;
    // Counted in polls (about 3 s and 11 s at the default 700 ms), so each window spans frames.
    if (unread < UNRECOGNIZED_PANE_ATTENTION_POLLS * context.pollMs) {
      phase = watch.status.phase === 'busy' ? 'busy' : watch.status.phase === 'idle' ? 'idle' : 'starting';
      // Still waiting, not yet a problem: the attention phase after the longer window is.
      if (unread >= UNRECOGNIZED_PANE_NOTICE_POLLS * context.pollMs) { startupNotice = UNRECOGNIZED_PANE_NOTICE; startupNoticeLevel = 'info'; }
    } else if (!watch.unrecognized.logged) {
      watch.unrecognized.logged = true;
      console.warn(`[riffet] ${session.id}: Cursor pane shows no prompt bar and no known dialog; its last lines:\n${paneTail(screen)}`);
    }
  }
  if (booting && stalled && !interaction && !login) startupNotice = 'CLI 尚未出现可输入的提示栏，请查看终端中的登录、提示或错误。就绪后会自动恢复。';
  else if (currentError && phase === 'idle') {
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
    ...(login && !interaction ? { requiredAction: { reason: 'login', target: 'terminal' } } : {}),
    ...(model ? { model } : {}),
    ...(permission ? { permission } : {}),
    ...(approval ? { approval } : {}),
  };
  const idle = effectiveFooter && !subview && effectiveParsedPhase === 'idle' && status.phase === 'idle'
    && watch.chat === chat && chat?.rootId === root;
  const atComposer = effectiveFooter && effectiveParsedPhase === 'idle' && !subview;
  const emptyComposer = atComposer && cursorPromptBarEmpty(screen);
  const draft = atComposer && !emptyComposer && Boolean(cursorPromptBar(screen));
  const dispatchHold = status.phase === 'attention' || interaction || login || feedback || draft || (info.ownerId && subview)
    ? 'attention'
    : status.phase === 'busy' || turnControls(screen).followUps ? 'turn_running'
    : status.phase === 'idle' && context.turns.hasOpenTurn(session, liveStep && context.turns.activeLiveTurn(session, liveStep)) ? 'turn_running'
    : emptyComposer && status.phase === 'idle' ? null : undefined;
  return {
    status,
    dispatchHold,
    notice: startupNotice,
    noticeLevel: startupNoticeLevel,
    ...(idle ? { idlePane: { terminalId: info.id, error: currentError, outcomeKnown } } : {}),
    observedApproval: adoptableApproval(effectiveFooter, parsed.permission),
  };
}
