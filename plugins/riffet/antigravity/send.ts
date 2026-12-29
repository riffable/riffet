import { TERMINAL_BUDGET } from '@contracts';
import {
  inputAttachment,
  materializeAttachment,
  stageAndSubmitComposer,
  surfaceNeedsTerminalAction,
  waitFor,
  type ComposerTxControl,
  type PasteStep,
  type SurfaceReading,
  type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import { type AgentDelivery, type AgentHost, type AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import {
  choiceOpen,
  composerAttachmentCount,
  editableComposer,
  hasAttachmentTray,
  imageOnlyDraft,
  readyComposer,
  type AgySurface,
} from './composer.js';
import { required } from './lifecycle.js';
import { COMMANDS } from './metadata.js';
import { blockOnTerminal, markSubmitted, resync, schedule } from './poll.js';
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
const sendDiagnostic = (reading: SurfaceReading, extra?: string) =>
  `keyboard=${reading.keyboard}, draft=${reading.draft}${extra ? `, ${extra}` : ''}`;

/** Any new work or pending tool confirmation revokes permission to submit the paste. */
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
  const nativeIdle = async () => {
    const status = await nativeStatus(runtime);
    return foregroundIdle(runtime, status) && (status?.conversation_id ?? '') === (id ?? '');
  };
  if (runtime.pendingSubmit || !await nativeIdle()) {
    throw host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
  }

  const terminal = await host.terminals.get(runtime.launch.terminalId);
  // The same lease covers opening the MCP panel, loading tools and entering the message.
  const deadline = Date.now() + TERMINAL_BUDGET.muxInputLeaseMs;
  let boundFrame: TerminalSurfaceFrame | undefined;
  let users = userBoundary(runtime.snapshot).length;
  let fenceCommitted = false;
  const abortCheck = () => {
    const current = host.view.session(request.context.session.id);
    return runtime.stopped || runtime.conflict || runtime.cancelling
      || current?.terminalId !== terminal.id || current.nativeSessionId !== id
      || Boolean(runtime.snapshot && !cascadeIdle(runtime.snapshot))
      || userBoundary(runtime.snapshot).length > users;
  };
  const read = async (): Promise<CapturedComposer> => {
    const surface = await runtime.surface.read({ control, observe: true, expectedEpoch: terminal.epoch, expectedPane: boundFrame });
    if (abortCheck()) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'The Antigravity terminal changed conversation', 409);
    }
    boundFrame ??= surface.frame;
    const state: AgySurface = {
      choiceOpen: Boolean(surface.frame && choiceOpen(surface.frame, surface.reading)),
      attachments: composerAttachmentCount(surface.frame, surface.reading),
    };
    return { ...surface, state };
  };
  const editable = (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: AgySurface) =>
    !frame.syncActive && !frame.passwordInput && !state?.choiceOpen
    && editableComposer(reading) && reading.foreground === 'ready';
  const canStart = (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: AgySurface) =>
    editable(frame, reading, state) && readyComposer(reading) && state?.attachments === 0;
  const beforeEnter = (frame: TerminalSurfaceFrame, reading: SurfaceReading, state?: AgySurface) => {
    if (!editable(frame, reading, state) || reading.draft !== 'foreignDraft') return false;
    const tray = hasAttachmentTray(frame, reading);
    if (!images.length) return !tray;
    return state?.attachments === images.length
      && (!text || (tray ? reading.draftText !== '' : !imageOnlyDraft(reading)));
  };

  const runKeys = async <T>(keys: string[], write: () => Promise<T>): Promise<T> => {
    const submitting = keys.includes('Enter');
    if (await inputTaken(runtime, users, id ?? '') !== false || abortCheck() || Date.now() >= deadline) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed conversation before writing keys', 409);
    }
    const current = await read();
    const safe = current.frame && (submitting
      ? beforeEnter(current.frame, current.reading, current.state)
      : editable(current.frame, current.reading, current.state) && current.reading.draft === 'foreignDraft');
    if (!safe) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed its input area before writing keys', 409);
    }
    return write();
  };
  let stagedAttachments = 0;
  const runPaste = async <T>(write: () => Promise<T>): Promise<T> => {
    if (boundFrame?.outputRevision === undefined) {
      const { frame, reading, state } = await read();
      if (!frame || !editable(frame, reading, state) || state.attachments !== stagedAttachments
        || (stagedAttachments ? !imageOnlyDraft(reading) : !readyComposer(reading))) {
        throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed its input area before pasting', 409);
      }
    }
    return write();
  };
  const txControl: ComposerTxControl = {
    paste: (value, submit, options) => runPaste(() => options ? control.paste(value, submit, options) : control.paste(value, submit)),
    keys: (keys, options) => runKeys(keys, () => options ? control.keys(keys, options) : control.keys(keys)),
    ...(control.writePaste ? {
      writePaste: (value, submit, options) =>
        runPaste(() => options ? control.writePaste!(value, submit, options) : control.writePaste!(value, submit)),
    } : {}),
    ...(control.writeKeys ? {
      writeKeys: (keys, options) => runKeys(keys, () => options ? control.writeKeys!(keys, options) : control.writeKeys!(keys)),
    } : {}),
  };

  const steps: PasteStep<AgySurface>[] = images.map((path, index) => ({
    kind: 'image',
    text: path,
    verify: (frame, reading, _text, state) => {
      if (!editable(frame, reading, state) || state?.attachments !== index + 1 || !imageOnlyDraft(reading)) return false;
      stagedAttachments = index + 1;
      return true;
    },
  }));
  if (text || !steps.length) steps.push({ kind: 'text', text, verify: (frame, reading, _text, state) => beforeEnter(frame, reading, state) });

  // After the fence, native USER_INPUT is the delivery evidence.
  const result = await stageAndSubmitComposer<AgySurface>({
    control: txControl,
    read,
    text,
    codec: { chunk: () => steps },
    wake: runtime.surface.createWake({
      mode: 'sync_or_quiet',
      quietMs: 30,
      maxIntervalMs: 80,
      deltaOnly: true,
      watchRowsFromBottom: 18,
    }),
    canStart,
    commitFence: async () => {
      try {
        await mcpReady(runtime, control);
      } catch (error) {
        if ((error as { code?: unknown }).code === 'CLI_INTERACTION_REQUIRED') blockOnTerminal(hub, runtime);
        throw error;
      }
      if (!await nativeIdle() || abortCheck() || Date.now() >= deadline) {
        throw host.error('CLI_BUSY', 'Antigravity is waiting for the current operation', 409);
      }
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
    abortCheck,
    exclusive: {
      deadline,
      // agy clears both the text and the attachment tray on double Escape.
      reset: { authorized: request.replaceInput === true, keys: ['Escape', 'Escape'], canReset: editable },
      beforeEnter,
    },
    submit: { mode: 'single' },
  });

  if (result.status === 'submitted') return { users, conversationId: id };
  if (result.status === 'blocked' && !fenceCommitted) {
    const { reading, reason } = result;
    if (reason === 'password_input' || surfaceNeedsTerminalAction(reading)) {
      blockOnTerminal(hub, runtime);
      throw host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has an open dialog', 409);
    }
    if (reason === 'reset_unconfirmed') {
      throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Antigravity did not confirm that the previous input was cleared', 409);
    }
    if (reason === 'foreign_draft' || reading.draft === 'foreignDraft') {
      throw host.error('NATIVE_INPUT_NOT_TAKEN', 'The Antigravity terminal contains unsent input', 409);
    }
    runtime.surfaceHold = reading.escalationReady ? 'attention' : 'turn_running';
    changed(hub, runtime);
    schedule(hub, runtime);
    throw host.error('CLI_BUSY', 'Antigravity is waiting for its input area to become ready', 409);
  }
  throw host.error(
    'AGY_INPUT_UNCONFIRMED',
    `Antigravity could not confirm the input (${sendDiagnostic(result.reading, result.reason)})`,
    409,
  );
}
