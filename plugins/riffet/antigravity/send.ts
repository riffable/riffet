import { materializeAttachment, waitFor } from '@riffet/plugin-api/kit';
import { type AgentDelivery, type AgentHost, type AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import {
  choiceOpen,
  composerHolds,
  composerText,
  editableComposer,
  emptyComposer,
  wipeComposer,
} from './composer.js';
import { required } from './lifecycle.js';
import { COMMANDS } from './metadata.js';
import { blockOnTerminal, resync } from './poll.js';
import { mcpReady } from './mcp-scope.js';
import type { AgyRecord } from './protocol.js';
import { cascadeIdle, changed, detach, foregroundIdle, nativeStatus, owned, userBoundary, type Hub, type Runtime } from './runtime.js';

const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const BLOCKED_TERMINAL_COMMANDS = new Set(COMMANDS);
const MAX_PREVIOUS_NATIVE_SESSIONS = 50;

/** Attachments become `@path` references, except supported images, which are pasted into the composer as files. */
async function resolveAttachments(host: AgentHost, request: AgentSendRequest) {
  const extras = request.input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  const images: string[] = [];
  for (const id of request.input.attachmentIds) {
    const { attachment, data } = await host.readAttachment(id);
    const path = await materializeAttachment(attachment, Buffer.from(data), { durable: true });
    if (SUPPORTED_IMAGE_MIMES.has(attachment.mimeType.toLowerCase())) images.push(path);
    else if (/^(?:image|audio|video)\//.test(attachment.mimeType)) {
      throw host.error('AGY_MEDIA_UNSUPPORTED', 'This Antigravity media type is not supported', 400);
    } else extras.push(path);
  }
  return { extras, images };
}

type Control = Parameters<Parameters<AgentHost['terminals']['interact']>[1]>[0];

/**
 * The image markers on screen, with their counts ("2 media attached"). Earlier ones can sit in the history above
 * the composer, so a paste is confirmed by a change in them, not by their presence.
 */
const imageMarks = (screen: string | undefined) =>
  ((screen ?? '').match(/\d*\s*media attached|image\/(?:png|jpeg|jpg|webp|gif)|\[Image[^\]\n]*\]?/gi) ?? []).join('|');

const PASTE_IMAGE_WAIT_MS = 4_000;
const PASTE_TEXT_WAIT_MS = 4_000;
const PASTE_POLL_MS = 80;
const WITHDRAW_SETTLE_MS = 150;
const SUBMIT_RECHECK_MS = 200;
const SUBMIT_RESEND_POLL_MS = 1_500;
const SUBMIT_RESEND_WINDOW_MS = 10_000;
const SUBMIT_RESEND_LIMIT = 3;

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const sendDiagnostic = (screen: string | undefined, status: AgyRecord | undefined, extra?: string) =>
  `agent=${String(status?.agent_state ?? 'unknown')}, composerEmpty=${emptyComposer(screen)}, composerChars=${composerText(screen).length}${extra ? `, ${extra}` : ''}`;

async function withdrawBeforeSubmit(
  host: AgentHost,
  control: Control,
  runtime: Runtime,
  users: number,
  expectedId: string,
  beforeImages: string,
  reason: string,
  forText?: string,
): Promise<'confirmed'> {
  const statusNow = () => nativeStatus(runtime).catch(() => undefined);
  const abortCheck = async (): Promise<boolean> => {
    if (runtime.stopped || runtime.conflict) return true;
    if (await inputTaken(runtime, users, expectedId)) return true;
    const status = await statusNow();
    return !foregroundIdle(runtime, status) || (status?.conversation_id ?? '') !== expectedId;
  };
  const unconfirmed = (screen: string | undefined, status: AgyRecord | undefined, stage: string): never => {
    throw host.error('AGY_INPUT_UNCONFIRMED', `${reason} (${sendDiagnostic(screen, status, stage)})`, 409);
  };

  let status = await statusNow();
  let screen = await control.screen().catch(() => undefined);
  if (
    forText &&
    editableComposer(screen) &&
    composerHolds(composerText(screen), forText) &&
    !(await abortCheck())
  ) {
    return 'confirmed';
  }
  if (await abortCheck()) unconfirmed(screen, status, 'taken');
  if (imageMarks(screen) !== beforeImages) unconfirmed(screen, status, 'image-leftover');

  if (!emptyComposer(screen)) {
    if (!editableComposer(screen)) unconfirmed(screen, status, 'non-editable');
    const wiped = await wipeComposer(control, abortCheck);
    screen = wiped.screen;
    if (wiped.aborted || !wiped.cleared) {
      unconfirmed(screen, await statusNow(), wiped.aborted ? 'taken-during-wipe' : 'wipe-incomplete');
    }
  }

  // Wait briefly so a delayed PTY paste does not appear right after we release the send back to the user.
  await pause(WITHDRAW_SETTLE_MS);
  status = await statusNow();
  screen = await control.screen().catch(() => undefined);
  if (
    forText &&
    editableComposer(screen) &&
    composerHolds(composerText(screen), forText) &&
    !(await abortCheck())
  ) {
    return 'confirmed';
  }
  if ((await abortCheck()) || imageMarks(screen) !== beforeImages) {
    unconfirmed(screen, status, 'post-settle-changed');
  }
  if (!emptyComposer(screen)) {
    if (editableComposer(screen)) await wipeComposer(control, abortCheck);
    unconfirmed(await control.screen().catch(() => undefined), await statusNow(), 'post-settle-nonempty');
  }
  await owned(runtime);
  throw host.error(
    'NATIVE_INPUT_NOT_TAKEN',
    `The CLI did not take the message and the input box is clean (${sendDiagnostic(screen, status)})`,
    409,
  );
}

async function pasteImages(
  host: AgentHost,
  control: Control,
  runtime: Runtime,
  users: number,
  expectedId: string,
  beforeAll: string,
  images: string[],
): Promise<void> {
  for (const path of images) {
    const before = imageMarks(await control.screen());
    await control.paste(path, false);
    const attached = await waitFor(async () => {
      const screen = await control.screen();
      return Boolean(!composerText(screen).includes(path) && imageMarks(screen) && imageMarks(screen) !== before);
    }, { timeoutMs: PASTE_IMAGE_WAIT_MS, intervalMs: PASTE_POLL_MS });
    if (!attached) {
      await withdrawBeforeSubmit(
        host,
        control,
        runtime,
        users,
        expectedId,
        beforeAll,
        'Antigravity has not confirmed the image attachment',
      );
    }
  }
}

async function pasteText(
  host: AgentHost,
  control: Control,
  runtime: Runtime,
  users: number,
  expectedId: string,
  beforeAll: string,
  text: string,
): Promise<void> {
  if (!text) return;
  await control.paste(text, false);
  const observed = await waitFor(
    async () => composerHolds(composerText(await control.screen()), text),
    { timeoutMs: PASTE_TEXT_WAIT_MS, intervalMs: PASTE_POLL_MS },
  );
  if (!observed) {
    await withdrawBeforeSubmit(
      host,
      control,
      runtime,
      users,
      expectedId,
      beforeAll,
      'Antigravity has not confirmed the pasted input',
      text,
    );
  }
}

/**
 * Whether agy has taken the submitted input: the live trajectory gained a user step or left idle (a dialog is
 * waiting, too), or the status line reports work or a pending tool confirmation. Either source can trail the
 * screen by more than the 200 ms recheck, so `choiceOpen` guards the re-press as well. With a fast model agy 1.5.22
 * and 1.5.23 surfaced a tool confirmation 180 ms after the first Enter, and the re-press approved the tool.
 */
async function inputTaken(runtime: Runtime, users: number, expectedId?: string): Promise<boolean> {
  const snapshot = runtime.snapshot;
  if (snapshot && (userBoundary(snapshot).length > users || !cascadeIdle(snapshot))) return true;
  const status = await nativeStatus(runtime).catch(() => undefined);
  if (!status) return false;
  if (expectedId !== undefined && status.conversation_id && status.conversation_id !== expectedId) return true;
  return Boolean(status.agent_state !== 'idle' || status.tool_confirmation_pending || Number(status.pending_input_count ?? 0) > 0);
}

/**
 * Press Enter and re-press within a bounded window if the composer still holds our unsubmitted prompt and agy shows
 * no sign of having taken it. Once Enter has been pressed, never withdraw via `NATIVE_INPUT_NOT_TAKEN` (S1).
 */
async function submitComposer(host: AgentHost, control: Control, runtime: Runtime, text: string, hasImages: boolean): Promise<void> {
  const users = userBoundary(runtime.snapshot).length;
  const expectedId = host.view.session(runtime.context.session.id)?.nativeSessionId ?? '';
  await control.keys(['Enter']);
  const stillHeld = (screen: string): boolean => {
    if (text) return !emptyComposer(screen) && composerHolds(composerText(screen), text);
    return hasImages && /\d+\s*media attached/i.test(screen);
  };
  await pause(SUBMIT_RECHECK_MS);
  let presses = 0;
  const settled = await waitFor<'confirmed' | 'unconfirmed'>(async () => {
    if (await inputTaken(runtime, users, expectedId)) return 'confirmed';
    const screen = await control.screen().catch(() => undefined);
    if (screen === undefined) return false;
    if (choiceOpen(screen) || !stillHeld(screen)) return 'confirmed';
    if (presses >= SUBMIT_RESEND_LIMIT) return 'unconfirmed';
    presses += 1;
    await control.keys(['Enter']);
    await pause(SUBMIT_RECHECK_MS);
    if (await inputTaken(runtime, users, expectedId)) return 'confirmed';
    const after = await control.screen().catch(() => undefined);
    if (after !== undefined && (choiceOpen(after) || !stillHeld(after))) return 'confirmed';
    return false;
  }, {
    timeoutMs: SUBMIT_RESEND_WINDOW_MS,
    intervalMs: SUBMIT_RESEND_POLL_MS,
  });
  if (settled === 'confirmed') return;
  if (await inputTaken(runtime, users, expectedId)) return;
  const finalScreen = await control.screen().catch(() => undefined);
  if (finalScreen === undefined || choiceOpen(finalScreen) || !stillHeld(finalScreen)) return;
  const status = await nativeStatus(runtime).catch(() => undefined);
  throw host.error(
    'AGY_INPUT_UNCONFIRMED',
    `Antigravity kept the prompt in the composer after submitting (${sendDiagnostic(finalScreen, status, `enters=${presses + 1}`)})`,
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
    if (session.terminalId) {
      await host.terminals.stop(session.terminalId).catch(() => undefined);
    }
    detach(hub, sessionId);
    const archived = [...(session.previousNativeSessionIds ?? []).filter(id => id !== previous), previous].slice(-MAX_PREVIOUS_NATIVE_SESSIONS);
    await host.updateSession(sessionId, { previousNativeSessionIds: archived, terminalId: undefined });
    await host.setNativeSessionId(sessionId, undefined);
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
  const screen = await control.screen();
  if (!emptyComposer(screen)) {
    blockOnTerminal(hub, runtime);
    throw host.error('CLI_INTERACTION_REQUIRED', 'The Antigravity terminal has a draft or an open dialog', 409);
  }
  try {
    await mcpReady(runtime, control);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'CLI_INTERACTION_REQUIRED') blockOnTerminal(hub, runtime);
    throw error;
  }
  const terminal = await host.terminals.get(runtime.launch.terminalId);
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
  const users = userBoundary(runtime.snapshot).length;
  const expectedId = id ?? '';
  const beforeImages = imageMarks(await control.screen().catch(() => undefined));
  await pasteImages(host, control, runtime, users, expectedId, beforeImages, images);
  await pasteText(host, control, runtime, users, expectedId, beforeImages, text);
  await submitComposer(host, control, runtime, text, images.length > 0);
}
