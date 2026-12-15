import { inputAttachment, materializeAttachment, waitFor, type SurfaceReading, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { type AgentDelivery, type AgentHost, type AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import {
  choiceOpen,
  composerHolds,
  editableComposer,
  emptyComposer,
  eraseOwnedPaste,
  imageOnlyDraft,
  readyComposer,
  wipeComposer,
} from './composer.js';
import { required } from './lifecycle.js';
import { COMMANDS } from './metadata.js';
import { blockOnTerminal, resync, schedule } from './poll.js';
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
type ReadComposer = (expectedOwnedText?: string) => ReturnType<Runtime['surface']['read']>;
type CapturedComposer = Awaited<ReturnType<ReadComposer>>;
type PreparedComposer = { empty: boolean; draft?: string; marks: string };

function preparedComposer({ frame, reading }: CapturedComposer): PreparedComposer {
  const empty = emptyComposer(reading);
  return { empty, draft: empty ? '' : reading.draftText, marks: imageMarks(frame) };
}

function stillPrepared({ frame, reading }: CapturedComposer, prepared: PreparedComposer): boolean {
  if (!editableComposer(reading) || imageMarks(frame) !== prepared.marks) return false;
  return prepared.empty
    ? emptyComposer(reading)
    : !emptyComposer(reading) && reading.draftText === prepared.draft;
}

/**
 * The image markers on screen, with their counts ("2 media attached"). Earlier ones can sit in the history above
 * the composer, so a paste is confirmed by a change in them, not by their presence.
 */
const imageMarks = (frame: TerminalSurfaceFrame | undefined) =>
  (frame?.grid.plainText().match(/\d*\s*media attached|image\/(?:png|jpeg|jpg|webp|gif)|\[Image[^\]\n]*\]?/gi) ?? []).join('|');

const PASTE_IMAGE_WAIT_MS = 4_000;
const PASTE_TEXT_WAIT_MS = 4_000;
const PASTE_POLL_MS = 80;
const WITHDRAW_SETTLE_MS = 150;
const SUBMIT_RECHECK_MS = 200;
const SUBMIT_RESEND_POLL_MS = 1_500;
const SUBMIT_RESEND_WINDOW_MS = 10_000;
const SUBMIT_RESEND_LIMIT = 3;

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const sendDiagnostic = (reading: SurfaceReading, extra?: string) =>
  `keyboard=${reading.keyboard}, draft=${reading.draft}, composerChars=${reading.draftText?.length ?? 0}${extra ? `, ${extra}` : ''}`;

type SurfaceWake = ((notify: () => void) => () => void) | undefined;

const holdsText = (binding: CapturedComposer, text: string, hasImages: boolean) => {
  const { frame, reading } = binding;
  if (frame?.syncActive === true) return false;
  if (reading.draft === 'placeholder' || reading.draft === 'unknown') return false;
  return editableComposer(reading) && (reading.draft === 'ownedDraft'
    || (reading.draftText !== undefined && composerHolds(reading.draftText, text, hasImages, binding)));
};

async function withdrawBeforeSubmit(
  host: AgentHost,
  control: Control,
  read: ReadComposer,
  runtime: Runtime,
  users: number,
  expectedId: string,
  beforeImages: string,
  attempted: string,
  imagePath: boolean,
  hasImages = false,
  wake?: SurfaceWake,
): Promise<'confirmed'> {
  const forText = imagePath ? undefined : attempted;
  const reason = imagePath ? 'Antigravity has not confirmed the image attachment' : 'Antigravity has not confirmed the pasted input';
  const abortCheck = async (): Promise<boolean> => {
    if (runtime.stopped || runtime.conflict) return true;
    if (await inputTaken(runtime, users, expectedId)) return true;
    const status = await nativeStatus(runtime).catch(() => undefined);
    return !foregroundIdle(runtime, status) || (status?.conversation_id ?? '') !== expectedId;
  };
  const unconfirmed = (reading: SurfaceReading, stage: string): never => {
    throw host.error('AGY_INPUT_UNCONFIRMED', `${reason} (${sendDiagnostic(reading, stage)})`, 409);
  };

  let surface = await read(forText);
  if (forText && holdsText(surface, forText, hasImages) && !(await abortCheck())) return 'confirmed';
  if (await abortCheck()) unconfirmed(surface.reading, 'taken');
  if (imageMarks(surface.frame) !== beforeImages) unconfirmed(surface.reading, 'image-leftover');

  const readComposer = async () => {
    const current = await read();
    if (imageMarks(current.frame) !== beforeImages) unconfirmed(current.reading, 'image-leftover');
    return current.reading;
  };
  if (!emptyComposer(surface.reading)) {
    const wiped = await wipeComposer(control, readComposer, abortCheck, eraseOwnedPaste(attempted, imagePath), { wake });
    if (wiped.aborted || !wiped.cleared) {
      unconfirmed((await read()).reading, wiped.aborted ? 'taken-during-wipe' : 'wipe-incomplete');
    }
  }

  // Wait briefly so a delayed PTY paste does not appear right after we release the send back to the user.
  await pause(WITHDRAW_SETTLE_MS);
  surface = await read(forText);
  if (forText && holdsText(surface, forText, hasImages) && !(await abortCheck())) return 'confirmed';
  if ((await abortCheck()) || imageMarks(surface.frame) !== beforeImages) {
    unconfirmed(surface.reading, 'post-settle-changed');
  }
  if (!emptyComposer(surface.reading)) unconfirmed(surface.reading, 'post-settle-nonempty');
  await owned(runtime);
  throw host.error(
    'NATIVE_INPUT_NOT_TAKEN',
    `The CLI did not take the message and the input box is clean (${sendDiagnostic(surface.reading)})`,
    409,
  );
}

async function pasteImages(
  host: AgentHost,
  control: Control,
  read: ReadComposer,
  runtime: Runtime,
  users: number,
  expectedId: string,
  initial: PreparedComposer,
  images: string[],
  wake?: SurfaceWake,
): Promise<PreparedComposer> {
  let prepared = initial;
  for (const path of images) {
    if (!stillPrepared(await read(), prepared)) {
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed the composer before pasting the image', 409);
    }
    await control.paste(path, false);
    const attached = await waitFor(async () => {
      const { frame, reading } = await read();
      if (frame?.syncActive === true) return false;
      const marks = imageMarks(frame);
      return marks && marks !== prepared.marks && (emptyComposer(reading) || imageOnlyDraft(reading))
        ? preparedComposer({ frame, reading }) : false;
    }, { timeoutMs: PASTE_IMAGE_WAIT_MS, intervalMs: PASTE_POLL_MS, wake });
    if (!attached) {
      await withdrawBeforeSubmit(host, control, read, runtime, users, expectedId, initial.marks, path, true, false, wake);
      throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity did not retain the prepared image', 409);
    }
    prepared = attached;
  }
  return prepared;
}

async function pasteText(
  host: AgentHost,
  control: Control,
  read: ReadComposer,
  runtime: Runtime,
  users: number,
  expectedId: string,
  beforeAll: string,
  prepared: PreparedComposer,
  text: string,
  hasImages: boolean,
  wake?: SurfaceWake,
): Promise<void> {
  if (!text) return;
  if (!stillPrepared(await read(), prepared)) {
    throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed the composer before pasting the input', 409);
  }
  await control.paste(text, false);
  const observed = await waitFor(
    async () => holdsText(await read(text), text, hasImages),
    { timeoutMs: PASTE_TEXT_WAIT_MS, intervalMs: PASTE_POLL_MS, wake },
  );
  if (!observed) {
    await withdrawBeforeSubmit(
      host, control, read, runtime, users, expectedId, beforeAll,
      text, false, hasImages, wake,
    );
  }
}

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

/**
 * Press Enter and re-press within a bounded window if the composer still holds our unsubmitted prompt and agy shows
 * no sign of having taken it. Once Enter has been pressed, never withdraw via `NATIVE_INPUT_NOT_TAKEN` (S1).
 */
async function submitComposer(
  host: AgentHost,
  control: Control,
  read: ReadComposer,
  runtime: Runtime,
  users: number,
  expectedId: string,
  text: string,
  hasImages: boolean,
  prepared: PreparedComposer,
  wake?: SurfaceWake,
): Promise<void> {
  if (await inputTaken(runtime, users, expectedId) !== false || runtime.stopped || runtime.conflict) {
    throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity changed the conversation before submitting', 409);
  }
  const binding = await read(text);
  const draft = binding.reading.draftText;
  const media = prepared.marks;
  if (!binding.frame || !editableComposer(binding.reading)
    || (text ? !holdsText(binding, text, hasImages) : !stillPrepared(binding, prepared))
    || (hasImages && imageMarks(binding.frame) !== media)) {
    throw host.error('AGY_INPUT_UNCONFIRMED', 'Antigravity did not retain the prepared input before submitting', 409);
  }

  let enterFrameId = binding.frame.frameId;
  await control.keys(['Enter']);
  let lastEnterAt = Date.now();
  let presses = 0;
  const settled = await waitFor<'confirmed' | 'unconfirmed'>(async () => {
    const taken = await inputTaken(runtime, users, expectedId);
    if (taken === true) return 'confirmed';
    if (runtime.stopped || runtime.conflict) return 'unconfirmed';
    const { frame, reading } = await read();
    if (!frame || frame.frameId <= enterFrameId) return false;
    if (frame.syncActive === true) return false;
    if (frame.passwordInput || reading.reason === 'password_input') return 'unconfirmed';
    if (choiceOpen(frame, reading) || (emptyComposer(reading) && (!hasImages || imageMarks(frame) !== media))) return 'confirmed';
    // Never resend Enter earlier than SUBMIT_RESEND_POLL_MS after the previous Enter, even when woken rapidly.
    if (Date.now() - lastEnterAt < SUBMIT_RESEND_POLL_MS) return false;
    if (taken !== false || !editableComposer(reading)
      || (text ? emptyComposer(reading) || reading.draftText !== draft : !stillPrepared({ frame, reading }, prepared))
      || (hasImages && imageMarks(frame) !== media)) return false;
    if (presses >= SUBMIT_RESEND_LIMIT) return 'unconfirmed';
    enterFrameId = frame.frameId;
    presses += 1;
    try {
      await control.keys(['Enter']);
    } catch {
      return 'unconfirmed'; // The pane may have received the key before the write failed.
    }
    lastEnterAt = Date.now();
    return false;
  }, {
    timeoutMs: SUBMIT_RESEND_WINDOW_MS,
    intervalMs: SUBMIT_RECHECK_MS,
    wake,
    maxStallAllowanceMs: 0,
  });
  if (settled === 'confirmed' || await inputTaken(runtime, users, expectedId) === true) return;
  const final = await read();
  if (final.frame && final.frame.frameId > enterFrameId && (choiceOpen(final.frame, final.reading)
    || (emptyComposer(final.reading) && (!hasImages || imageMarks(final.frame) !== media)))) return;
  throw host.error(
    'AGY_INPUT_UNCONFIRMED',
    `Antigravity could not confirm the input after submitting (${sendDiagnostic(final.reading, `enters=${presses + 1}`)})`,
    409,
  );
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
  await host.terminals.interact(runtime.launch.terminalId, async control => {
    await dispatch(hub, host, runtime, control, request, text, images);
  });
  runtime.status = { ...runtime.status, phase: 'busy' };
  changed(hub, runtime);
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
): Promise<void> {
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
  const read: ReadComposer = async expectedOwnedText => {
    const surface = await runtime.surface.read({ control, expectedEpoch: terminal.epoch, expectedPane: boundFrame, expectedOwnedText });
    const current = host.view.session(request.context.session.id);
    if (runtime.stopped || runtime.conflict || current?.terminalId !== terminal.id || (current.nativeSessionId ?? '') !== expectedId) {
      throw host.error('AGY_IDENTITY_CONFLICT', 'The Antigravity terminal changed conversation', 409);
    }
    return surface;
  };
  const requireEmpty = async () => {
    const { frame, reading } = await read();
    if (frame && readyComposer(reading)) return { frame, reading };
    if (reading.keyboard === 'dialog' || (editableComposer(reading) && reading.draft === 'foreignDraft') || runtime.terminalBlocked) {
      blockOnTerminal(hub, runtime);
      throw host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
    }
    runtime.status = { ...runtime.status, phase: 'starting' };
    changed(hub, runtime);
    schedule(hub, runtime);
    throw host.error('CLI_BUSY', 'Antigravity is waiting for its input area to become ready', 409);
  };
  boundFrame = (await requireEmpty()).frame;
  try {
    await mcpReady(runtime, control);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'CLI_INTERACTION_REQUIRED') blockOnTerminal(hub, runtime);
    throw error;
  }
  const initial = preparedComposer(await requireEmpty());
  const users = userBoundary(runtime.snapshot).length;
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
  // No fallback send: any error after the fence is reconciled from native USER_INPUT records.
  const wake = runtime.surface.createWake({ mode: 'sync_or_quiet', quietMs: 30, maxIntervalMs: 80, deltaOnly: true });
  const prepared = await pasteImages(host, control, read, runtime, users, expectedId, initial, images, wake);
  await pasteText(host, control, read, runtime, users, expectedId, initial.marks, prepared, text, images.length > 0, wake);
  await submitComposer(host, control, read, runtime, users, expectedId, text, images.length > 0, prepared, wake);
}
