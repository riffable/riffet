import {
  inputAttachment,
  isAfterWriteReceipt,
  materializeAttachment,
  stageAndSubmitComposer,
  waitFor,
  type ComposerTxControl,
  type DraftCodec,
  type PasteStep,
  type SurfaceReading,
  type TerminalSurfaceFrame,
  type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import { type AgentDelivery, type AgentHost, type AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import {
  AGY_DRAFT_CODEC,
  choiceOpen,
  composerHolds,
  composerImageMarks,
  editableComposer,
  emptyComposer,
  imageOnlyDraft,
  readyComposer,
  type AgySurface,
} from './composer.js';
import { required } from './lifecycle.js';
import { COMMANDS } from './metadata.js';
import { blockOnDraft, blockOnTerminal, markSubmitted, resync, schedule } from './poll.js';
import { mcpReady } from './mcp-scope.js';
import { cascadeIdle, changed, detach, foregroundIdle, nativeStatus, owned, userBoundary, type Hub, type Runtime } from './runtime.js';

const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const BLOCKED_TERMINAL_COMMANDS = new Set(COMMANDS);
const MAX_PREVIOUS_NATIVE_SESSIONS = 50;

/** Attachments become `@path` references, except supported images, which are pasted into the composer as files. */
async function resolveAttachments(host: AgentHost, request: AgentSendRequest) {
  const extras = request.input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  const images: string[] = [];
  for (const id of request.input.attachmentIds) {
    const { attachment, data } = await inputAttachment(host, id);
    const path = await materializeAttachment(attachment, data, { durable: true });
    if (SUPPORTED_IMAGE_MIMES.has(attachment.mimeType.toLowerCase())) images.push(path);
    else if (/^(?:image|audio|video)\//.test(attachment.mimeType)) {
      throw host.error('AGY_MEDIA_UNSUPPORTED', 'This Antigravity media type is not supported', 400);
    } else extras.push(path);
  }
  return { extras, images };
}

type Control = Parameters<Parameters<AgentHost['terminals']['interact']>[1]>[0];
type CapturedComposer = { frame?: TerminalSurfaceFrame; reading: SurfaceReading; state: AgySurface };
type PreparedComposer = { empty: boolean; draft?: string; marks: string };

function preparedComposer(
  { frame, reading }: { frame?: TerminalSurfaceFrame; reading: SurfaceReading },
  marks = composerImageMarks(frame, reading),
): PreparedComposer {
  const empty = emptyComposer(reading);
  return { empty, draft: empty ? '' : reading.draftText, marks };
}

function stillPrepared(
  { frame, reading, state }: { frame?: TerminalSurfaceFrame; reading: SurfaceReading; state?: AgySurface },
  prepared: PreparedComposer,
): boolean {
  const marks = state?.imageMarks ?? composerImageMarks(frame, reading);
  if (!editableComposer(reading) || marks !== prepared.marks) return false;
  return prepared.empty
    ? emptyComposer(reading)
    : !emptyComposer(reading) && reading.draftText === prepared.draft;
}

const PASTE_WAIT_MS = 4_000;
const PASTE_POLL_MS = 80;
const WITHDRAW_SETTLE_MS = 150;
const SUBMIT_RECHECK_MS = 200;
const SUBMIT_RESEND_POLL_MS = 1_500;
const SUBMIT_RESEND_WINDOW_MS = 10_000;
const SUBMIT_RESEND_LIMIT = 3;
const MAX_WIPE_ROUNDS = 20;
const WIPE_KEY_PAUSE_MS = 40;

const sendDiagnostic = (reading: SurfaceReading, extra?: string) =>
  `keyboard=${reading.keyboard}, draft=${reading.draft}, composerChars=${reading.draftText?.length ?? 0}${extra ? `, ${extra}` : ''}`;

const holdsText = (
  binding: { frame?: TerminalSurfaceFrame; reading: SurfaceReading },
  text: string,
  hasImages: boolean,
) => {
  const { frame, reading } = binding;
  if (frame?.syncActive === true) return false;
  if (reading.draft === 'placeholder' || reading.draft === 'unknown') return false;
  return editableComposer(reading) && (reading.draft === 'ownedDraft'
    || (reading.draftText !== undefined && composerHolds(reading.draftText, text, hasImages, binding)));
};

/**
 * Whether agy has taken the submitted input: the live trajectory gained a user step or left idle (a dialog is
 * waiting, too), or the status line reports work or a pending tool confirmation. Either source can trail the
 * screen by more than the 200 ms recheck, so `choiceOpen` guards the re-press as well. With a fast model agy 1.5.22
 * and 1.5.23 surfaced a tool confirmation 180 ms after the first Enter, and the re-press approved the tool.
 */
async function inputTaken(runtime: Runtime, users: number, expectedId: string): Promise<boolean | undefined> {
  const snapshot = runtime.snapshot;
  if (snapshot && (userBoundary(snapshot).length > users || !cascadeIdle(snapshot))) return true;
  const status = await nativeStatus(runtime).catch(() => undefined);
  if (!status) return undefined;
  if (status.conversation_id && status.conversation_id !== expectedId) return true;
  if ((status.conversation_id ?? '') !== expectedId) return undefined;
  return Boolean(status.agent_state !== 'idle' || status.tool_confirmation_pending || Number(status.pending_input_count ?? 0) > 0);
}

/** How long a send waits for a TUI that is still starting or reconnecting before handing the message back to the queue. */
const READY_WAIT_MS = 45_000;

/**
 * The runtime once agy is at its prompt. A TUI that is still starting (the first message of a conversation
 * launches it) or reconnecting is waited for here: refusing at once has the dispatcher requeue the message
 * and try again every 1.5 s, which flips it between queued and sending until agy is up. Work in progress,
 * a dialog or a pending relaunch is not waited for: the queue holds the message on those itself.
 */
async function ready(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<Runtime> {
  const sessionId = request.context.session.id;
  let lastError: unknown;
  let terminalError: unknown;
  const found = await waitFor<Runtime | 'stop'>(async () => {
    let runtime: Runtime;
    try {
      runtime = await required(hub, host, request.context);
    } catch (error) {
      const starting = (error as { code?: unknown }).code === 'CLI_BUSY' && !hub.runtimes.get(sessionId)?.failure;
      if (!starting) {
        terminalError = error;
        return 'stop';
      }
      lastError = error;
      return false;
    }
    const session = host.view.session(sessionId);
    if (session?.configPending && session.configRevision !== runtime.launch.configRevision) {
      terminalError = host.error('CLI_BUSY', 'Antigravity is applying its configuration', 409);
      return 'stop';
    }
    if (runtime.composerDraft) {
      terminalError = host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
      return 'stop';
    }
    if (runtime.status.phase === 'idle') return runtime;
    if (runtime.status.phase === 'attention' && runtime.status.requiredAction) {
      terminalError = host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
      return 'stop';
    }
    if (runtime.status.phase !== 'starting') {
      terminalError = host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
      return 'stop';
    }
    lastError = host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
    return false;
  }, {
    timeoutMs: READY_WAIT_MS,
    intervalMs: 250,
    wake: notify => {
      const set = hub.watchers.get(sessionId) ?? new Set();
      hub.watchers.set(sessionId, set);
      set.add(notify);
      return () => {
        set.delete(notify);
        if (!set.size) hub.watchers.delete(sessionId);
      };
    },
  });
  if (terminalError) throw terminalError;
  if (!found || found === 'stop') {
    throw lastError ?? host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
  }
  return found;
}

/** Starts a fresh topic in a standing member's main conversation, archiving the previous native conversation id. */
async function newTopic(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
  if (request.input.attachmentIds.length || request.input.context.length || request.input.references?.length) {
    throw host.error('NATIVE_COMMAND_ARGUMENTS', 'Remove attachments and context references before running this command.', 400);
  }
  const sessionId = request.context.session.id;
  return await host.withSessionLock(sessionId, async () => {
    const session = await host.session(sessionId);
    if (session.terminalHold) {
      throw host.error('TERMINAL_HELD', 'This conversation is open in a terminal; return it first.', 409);
    }
    const previous = session.nativeSessionId;
    if (!previous) {
      await host.commitDispatchFence(request.runId, { slashCommand: true, renderedText: request.input.text });
      return { state: 'settled' as const };
    }
    await host.commitDispatchFence(request.runId, { slashCommand: true, renderedText: request.input.text, nativeSessionId: previous });
    // Retire the previous topic before its terminal reports an exit. Otherwise
    // the dispatcher can treat our own stop as a failed /new delivery.
    detach(hub, sessionId);
    const archived = [...(session.previousNativeSessionIds ?? []).filter(id => id !== previous), previous].slice(-MAX_PREVIOUS_NATIVE_SESSIONS);
    await host.updateSession(sessionId, { previousNativeSessionIds: archived, terminalId: undefined });
    await host.setNativeSessionId(sessionId, undefined);
    if (session.terminalId) {
      await host.terminals.stop(session.terminalId).catch(() => undefined);
    }
    return { state: 'settled' as const };
  });
}

export async function send(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
  const sourceText = request.sourceText ?? request.input.text;
  if (host.standing?.newTopic?.(request.context.session.id, sourceText)) {
    return await newTopic(hub, host, request);
  }
  const runtime = await ready(hub, host, request);
  const { extras, images } = await resolveAttachments(host, request);
  const text = [request.input.text, ...(extras.length ? ['', ...extras] : [])].join('\n');
  // Local TUI panel commands can replace the native conversation or open a menu; allow skills (`/<skillName>`).
  const slashMatch = /^\s*\/([A-Za-z0-9_-]+)/.exec(text);
  if (slashMatch && BLOCKED_TERMINAL_COMMANDS.has(slashMatch[1]!.toLowerCase())) {
    throw host.error('AGY_TERMINAL_COMMAND', 'Run this command in the Antigravity terminal', 409);
  }
  await runtime.surface.withInteraction(async () => {
    runtime.pushedSurfaceFrame = undefined;
    const submitted = await host.terminals.interact(runtime.launch.terminalId, async control =>
      await dispatch(hub, host, runtime, control, request, text, images),
    );
    markSubmitted(hub, runtime, submitted.users, submitted.conversationId);
  });
  return { state: 'submitted' as const };
}

/** Under the terminal's interaction lock: verify an idle empty composer, commit the dispatch fence, then type and submit. */
async function dispatch(
  hub: Hub,
  host: AgentHost,
  runtime: Runtime,
  control: Control,
  request: AgentSendRequest,
  text: string,
  images: string[],
): Promise<{ users: number; conversationId?: string }> {
  await owned(runtime);
  const id = host.view.session(request.context.session.id)?.nativeSessionId;
  const freshIdleSnapshot =
    Boolean(id) &&
    runtime.snapshot?.conversationId === id &&
    runtime.snapshot?.status === 'CASCADE_RUN_STATUS_IDLE' &&
    Boolean(runtime.stream && !runtime.stream.signal.aborted) &&
    Date.now() - (runtime.frameAt ?? 0) < 5000;
  if (id && !freshIdleSnapshot) await resync(hub, runtime, id);
  const status = await nativeStatus(runtime);
  if (!foregroundIdle(runtime, status) || (status?.conversation_id ?? '') !== (id ?? '')) {
    throw host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
  }
  const terminal = await host.terminals.get(runtime.launch.terminalId);
  const expectedId = id ?? '';
  let boundFrame: TerminalSurfaceFrame | undefined;
  let lastReadFrame: TerminalSurfaceFrame | undefined;
  const read = async (expectedOwnedText?: string): Promise<CapturedComposer> => {
    const surface = await runtime.surface.read({ control, expectedEpoch: terminal.epoch, expectedPane: boundFrame, expectedOwnedText });
    const current = host.view.session(request.context.session.id);
    if (runtime.stopped || runtime.conflict || current?.terminalId !== terminal.id || (current.nativeSessionId ?? '') !== expectedId) {
      throw host.error('AGY_IDENTITY_CONFLICT', 'The Antigravity terminal changed conversation', 409);
    }
    if (surface.frame) lastReadFrame = surface.frame;
    const state: AgySurface = {
      choiceOpen: Boolean(surface.frame && choiceOpen(surface.frame, surface.reading)),
      imageMarks: composerImageMarks(surface.frame, surface.reading),
    };
    return { ...surface, state };
  };
  const failNotReady = (reading: SurfaceReading, reason?: string): never => {
    const draftOnly = editableComposer(reading)
      && reading.draft === 'foreignDraft'
      && !runtime.terminalBlocked
      && reason !== 'password_input';
    if (draftOnly) {
      blockOnDraft(hub, runtime);
      throw host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
    }
    if (
      reason === 'foreign_draft'
      || reason === 'password_input'
      || reading.keyboard === 'dialog'
      || runtime.terminalBlocked
    ) {
      blockOnTerminal(hub, runtime);
      throw host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
    }
    runtime.status = { ...runtime.status, phase: 'starting' };
    changed(hub, runtime);
    schedule(hub, runtime);
    throw host.error('CLI_BUSY', 'Antigravity is waiting for its input area to become ready', 409);
  };
  const preMcp = await read();
  if (!preMcp.frame || !readyComposer(preMcp.reading)) failNotReady(preMcp.reading);
  boundFrame = preMcp.frame;
  try {
    await mcpReady(runtime, control);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'CLI_INTERACTION_REQUIRED') blockOnTerminal(hub, runtime);
    throw error;
  }

  const hasImages = images.length > 0;
  let initial: PreparedComposer = { empty: true, draft: '', marks: '' };
  let prepared: PreparedComposer = initial;
  let users = 0;
  let fenceCommitted = false;
  let pasteError: unknown;
  let enterPressed = false;
  let enterFrameId = 0;
  let enterReceipt: TerminalWriteReceipt | undefined;
  let stagedDraft: string | undefined;
  const frameAfterEnter = (frame: TerminalSurfaceFrame | undefined) =>
    Boolean(frame && (frame.frameId > enterFrameId || (enterReceipt?.outputRevision !== undefined && isAfterWriteReceipt(frame, enterReceipt))));

  const verifyBeforePaste = async () => {
    const current = await read();
    if (!stillPrepared(current, prepared)) {
      pasteError = host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed the composer before pasting', 409);
      throw pasteError;
    }
  };
  const runPaste = async <T>(write: () => Promise<T>): Promise<T> => {
    await verifyBeforePaste();
    try {
      return await write();
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code !== 'PASTE_MODE_INACTIVE' && code !== 'SURFACE_EPOCH_MISMATCH') {
        pasteError = error;
      }
      throw error;
    }
  };
  const prepareEnter = async () => {
    if (enterPressed) {
      if (lastReadFrame) enterFrameId = lastReadFrame.frameId;
      return;
    }
    if (await inputTaken(runtime, users, expectedId) !== false || runtime.stopped || runtime.conflict) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed the conversation before submitting', 409);
    }
    const binding = await read(text);
    if (
      !binding.frame
      || !editableComposer(binding.reading)
      || (text ? !holdsText(binding, text, hasImages) : !stillPrepared(binding, prepared))
      || (hasImages && binding.state.imageMarks !== prepared.marks)
    ) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity did not retain the prepared input before submitting', 409);
    }
    stagedDraft = binding.reading.draftText;
    enterFrameId = binding.frame.frameId;
    enterPressed = true;
  };
  const runKeys = async <T>(keys: string[], write: () => Promise<T>): Promise<T> => {
    const entering = keys.includes('Enter');
    if (entering) await prepareEnter();
    const out = await write();
    if (entering && out && typeof out === 'object' && ('outputRevision' in out || 'surfaceEpoch' in out)) {
      enterReceipt = out as TerminalWriteReceipt;
    }
    return out;
  };

  const txControl: ComposerTxControl = {
    paste: (value, submit, options) => runPaste(() => (options ? control.paste(value, submit, options) : control.paste(value, submit))),
    keys: (keys, options) => runKeys(keys, () => (options ? control.keys(keys, options) : control.keys(keys))),
    ...(control.writePaste
      ? {
          writePaste: (value, submit, options) =>
            runPaste(() => (options ? control.writePaste!(value, submit, options) : control.writePaste!(value, submit))),
        }
      : {}),
    ...(control.writeKeys
      ? {
          writeKeys: (keys, options) =>
            runKeys(keys, () => (options ? control.writeKeys!(keys, options) : control.writeKeys!(keys))),
        }
      : {}),
  };

  const codec: DraftCodec<AgySurface> = {
    ...AGY_DRAFT_CODEC,
    chunk: rawText => {
      const steps: PasteStep<AgySurface>[] = images.map(path => ({
        kind: 'image',
        text: path,
        verify: (frame, reading, _accumulatedText, state) => {
          const marks = state?.imageMarks ?? composerImageMarks(frame, reading);
          if (!marks || marks === prepared.marks || (!emptyComposer(reading) && !imageOnlyDraft(reading))) {
            return false;
          }
          prepared = preparedComposer({ frame, reading }, marks);
          return true;
        },
      }));
      if (rawText || steps.length === 0) {
        steps.push({
          kind: 'text',
          text: rawText,
          verify: (frame, reading, _accumulatedText, state) => {
            if (hasImages && (state?.imageMarks ?? composerImageMarks(frame, reading)) !== prepared.marks) {
              return false;
            }
            return holdsText({ frame, reading }, rawText, hasImages);
          },
        });
      }
      return steps;
    },
  };

  const wake = runtime.surface.createWake({
    mode: 'sync_or_quiet',
    quietMs: 30,
    maxIntervalMs: 80,
    deltaOnly: true,
    watchRowsFromBottom: 18,
  });

  // No fallback send: any error after the fence is reconciled from native USER_INPUT records.
  const result = await stageAndSubmitComposer<AgySurface>({
    control: txControl,
    read,
    text,
    codec,
    wake,
    canStart: (frame, reading, state) => {
      if (!readyComposer(reading)) return false;
      initial = preparedComposer({ frame, reading }, state?.imageMarks);
      prepared = initial;
      return true;
    },
    commitFence: async () => {
      users = userBoundary(runtime.snapshot).length;
      await host.commitDispatchFence(request.runId, {
        nativeSessionId: id,
        terminal: { id: terminal.id, epoch: terminal.epoch },
        renderedText: text,
        nativeInputBoundary: JSON.stringify({
          version: 1,
          root: runtime.launch.geminiDir,
          nonce: runtime.launch.nonce,
          id,
          trajectoryId: runtime.snapshot?.trajectoryId,
          users: userBoundary(runtime.snapshot),
        }),
        resolvedConfig: {
          ...request.config,
          ...(runtime.status.model ? { model: runtime.status.model } : {}),
          ...(runtime.status.approval ? { approval: runtime.status.approval } : {}),
        },
      });
      fenceCommitted = true;
    },
    stageTimeoutMs: PASTE_WAIT_MS,
    stageIntervalMs: PASTE_POLL_MS,
    wipe: {
      keys: ['C-u', 'C-k', 'BSpace'],
      keyPauseMs: WIPE_KEY_PAUSE_MS,
      maxRounds: MAX_WIPE_ROUNDS,
      settleMs: WITHDRAW_SETTLE_MS,
      abortCheck: async () => {
        if (pasteError !== undefined) return true;
        if (runtime.stopped || runtime.conflict) return true;
        if (await inputTaken(runtime, users, expectedId)) return true;
        const currentStatus = await nativeStatus(runtime).catch(() => undefined);
        return !foregroundIdle(runtime, currentStatus) || (currentStatus?.conversation_id ?? '') !== expectedId;
      },
      canWithdraw: (frame, reading, state) =>
        (state?.imageMarks ?? composerImageMarks(frame, reading)) === initial.marks,
    },
    submit: {
      mode: 'guarded_retry',
      minResendGapMs: SUBMIT_RESEND_POLL_MS,
      maxRetries: SUBMIT_RESEND_LIMIT,
      confirmTimeoutMs: SUBMIT_RESEND_WINDOW_MS,
      confirmIntervalMs: SUBMIT_RECHECK_MS,
      abortOverlay: (_frame, _reading, state) =>
        Boolean(state?.choiceOpen) || runtime.stopped || Boolean(runtime.conflict),
      isTaken: async (frame, reading, state) => {
        if (await inputTaken(runtime, users, expectedId) === true) return true;
        if (!frame || !frameAfterEnter(frame) || frame.syncActive === true) return false;
        const marks = state?.imageMarks ?? composerImageMarks(frame, reading);
        return emptyComposer(reading) && (!hasImages || marks !== prepared.marks);
      },
      canResend: async (frame, reading, _attempt, state) => {
        if (runtime.stopped || runtime.conflict) return false;
        if (state?.choiceOpen || choiceOpen(frame, reading)) return false;
        if (await inputTaken(runtime, users, expectedId) !== false) return false;
        if (!editableComposer(reading)) return false;
        const marks = state?.imageMarks ?? composerImageMarks(frame, reading);
        if (hasImages && marks !== prepared.marks) return false;
        if (text) return !emptyComposer(reading) && reading.draftText === stagedDraft;
        return stillPrepared({ frame, reading, state: { choiceOpen: false, imageMarks: marks } }, prepared);
      },
    },
  });

  if (pasteError !== undefined) throw pasteError;
  if (result.status === 'submitted') return { users, conversationId: id };

  if (result.status === 'blocked') {
    if (!fenceCommitted) failNotReady(result.reading, result.reason);
    throw host.error(
      'AGY_INPUT_UNCONFIRMED',
      `Antigravity blocked staging after committing the dispatch fence (${sendDiagnostic(result.reading, result.reason)})`,
      409,
    );
  }

  if (result.status === 'withdrawn') {
    if (result.clean) {
      await owned(runtime);
      throw host.error(
        'NATIVE_INPUT_NOT_TAKEN',
        `The CLI did not take the message and the input box is clean (${sendDiagnostic(result.reading)})`,
        409,
      );
    }
    throw host.error(
      'AGY_INPUT_UNCONFIRMED',
      `Antigravity has not confirmed the pasted input (${sendDiagnostic(result.reading, result.reason)})`,
      409,
    );
  }

  if (result.enterCount > 0) {
    if (
      result.reason === 'overlay_aborted'
      && result.state?.choiceOpen
      && frameAfterEnter(result.frame)
    ) {
      return { users, conversationId: id };
    }
    if (await inputTaken(runtime, users, expectedId) === true) return { users, conversationId: id };
    if (!runtime.stopped && !runtime.conflict) {
      const final = await read();
      if (
        frameAfterEnter(final.frame)
        && (final.state.choiceOpen
          || (emptyComposer(final.reading) && (!hasImages || final.state.imageMarks !== prepared.marks)))
      ) {
        return { users, conversationId: id };
      }
    }
  }

  throw host.error(
    'AGY_INPUT_UNCONFIRMED',
    `Antigravity could not confirm the input after submitting (${sendDiagnostic(result.reading, `enters=${result.enterCount}`)})`,
    409,
  );
}
