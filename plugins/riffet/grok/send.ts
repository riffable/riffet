import { GROK_RUNTIME_BUDGET } from '@contracts';
import { materializeAttachment, waitFor } from '@riffet/plugin-api/kit';
import type { AgentDelivery, AgentHost, AgentSendRequest, AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, watch, type Hub, type Runtime } from './runtime.js';
import { grokComposerEmpty, grokDraftOwnedPrefix, grokPasteMatches } from './screen.js';

/** Commands that change the conversation or leave the CLI; they run in the terminal. */
const TERMINAL_COMMANDS = new Set(['clear', 'new', 'exit', 'quit', 'resume', 'model', 'm', 'logout', 'login']);
const PASTE_WAIT_MS = 4_000;
const SUBMIT_WAIT_MS = 5_000;
const POLL_MS = 100;
const MAX_WIPE_ROUNDS = 12;

async function files(host: AgentHost, request: AgentSendRequest): Promise<string[]> {
  const extras = request.input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  for (const id of request.input.attachmentIds) {
    const { attachment, data } = await host.readAttachment(id);
    if (/^(?:image|audio|video)\//.test(attachment.mimeType)) {
      throw host.error('GROK_MEDIA_UNSUPPORTED', 'Grok Build does not take images or media from here yet', 400);
    }
    extras.push(await materializeAttachment(attachment, Buffer.from(data), { durable: true }));
  }
  return extras;
}

/** The runtime once Grok is at its prompt. A CLI still starting is waited for; work, a dialog or a draft is not. */
async function ready(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<{ runtime: Runtime; stopSeq: number }> {
  const sessionId = request.context.session.id;
  let terminalError: unknown;
  let initialStopSeq: number | undefined;
  const found = await waitFor<{ runtime: Runtime; stopSeq: number } | 'stop'>(async () => {
    const runtime = await attach(hub, host, sessionId);
    if (!runtime) {
      terminalError = host.error('GROK_NOT_RUNNING', 'Open the Grok Build terminal first', 409);
      return 'stop';
    }
    initialStopSeq ??= runtime.interruptSeq;
    if (runtime.interruptSeq !== initialStopSeq) {
      terminalError = host.error('CLI_BUSY', 'A stop request interrupted waiting for Grok Build', 409);
      return 'stop';
    }
    const { phase } = runtime.status;
    if (phase === 'idle') return { runtime, stopSeq: initialStopSeq };
    if (phase === 'starting') return false;
    terminalError = host.error(phase === 'attention' ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
      phase === 'attention' ? 'The Grok Build terminal has a draft or an open dialog' : 'Grok Build is waiting for the current operation', 409);
    return 'stop';
  }, { timeoutMs: GROK_RUNTIME_BUDGET.readyWaitMs, intervalMs: 250, wake: watch(hub, sessionId) });
  if (terminalError) throw terminalError;
  if (!found || found === 'stop') throw host.error('CLI_BUSY', 'Grok Build is not ready', 409);
  return found;
}

/** Only clears a verified partial paste of our own input before Enter was ever pressed. */
async function wipeOwnedPaste(
  runtime: Runtime,
  host: AgentHost,
  control: AgentTerminalControl,
  binding: { id: string; epoch: number },
  expectedText: string,
): Promise<boolean> {
  const read = async () => {
    const frame = await runtime.surface.capture(host.terminals, binding, { control });
    return runtime.surface.inspect(frame, binding, { observe: false, expectedOwnedText: expectedText });
  };
  let surface = await read();
  if (grokComposerEmpty(surface)) return true;
  if (!grokDraftOwnedPrefix(surface, expectedText)) return false;
  let stalled = 0;
  for (let round = 0; round < MAX_WIPE_ROUNDS; round++) {
    const before = surface.reading.draftText;
    for (const key of ['C-u', 'C-k', 'BSpace']) {
      if (grokComposerEmpty(surface)) return true;
      if (!grokDraftOwnedPrefix(surface, expectedText)) return false;
      await control.keys([key]);
      await new Promise<void>(resolve => setTimeout(resolve, 40));
      surface = await read();
    }
    if (surface.reading.draftText !== before) stalled = 0;
    else if (++stalled >= 2) break;
  }
  return grokComposerEmpty(surface);
}

export async function send(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
  const { runtime, stopSeq } = await ready(hub, host, request);
  const extras = await files(host, request);
  const text = [request.input.text, ...(extras.length ? ['', ...extras] : [])].join('\n');
  const slash = /^\s*\/([A-Za-z0-9_-]+)/.exec(text);
  if (slash && TERMINAL_COMMANDS.has(slash[1]!.toLowerCase())) {
    throw host.error('GROK_TERMINAL_COMMAND', 'Run this command in the Grok Build terminal', 409);
  }
  const sessionId = request.context.session.id;
  await host.terminals.interact(runtime.launch.terminalId, async control => {
    if (runtime.interruptSeq !== stopSeq) {
      throw host.error('CLI_BUSY', 'A stop request interrupted sending to Grok Build', 409);
    }
    await drain(hub, runtime);
    const terminal = await host.terminals.get(runtime.launch.terminalId);
    const session = host.view.session(sessionId);
    if (!session || session.terminalId !== terminal.id || terminal.state === 'exited') {
      throw host.error('GROK_IDENTITY_CONFLICT', 'The Grok Build terminal changed', 409);
    }
    const beforeFrame = await runtime.surface.capture(host.terminals, terminal, { control });
    const before = runtime.surface.inspect(beforeFrame, terminal, { observe: false });
    if (before.reading.foreground !== 'ready' || !grokComposerEmpty(before) || before.state.approval || before.state.trust || runtime.log.open().length) {
      throw host.error(
        before.state.approval || before.state.trust || before.reading.draft === 'foreignDraft' ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
        'Grok Build is not ready for input', 409,
      );
    }
    await host.commitDispatchFence(request.runId, {
      nativeSessionId: runtime.launch.nativeSessionId,
      terminal: { id: terminal.id, epoch: terminal.epoch },
      renderedText: text,
      resolvedConfig: { ...request.config },
    });
    // After the fence nothing is resent: an error leaves the pane as it is and the hooks decide what happened.
    await control.paste(text, false);
    const pasted = await waitFor(async () => {
      if (runtime.interruptSeq !== stopSeq) return 'interrupted';
      const frame = await runtime.surface.capture(host.terminals, terminal, { control });
      const surface = runtime.surface.inspect(frame, terminal, { observe: false, expectedOwnedText: text });
      return grokPasteMatches(surface, text) ? surface : false;
    }, { timeoutMs: PASTE_WAIT_MS, intervalMs: POLL_MS });
    if (!pasted || pasted === 'interrupted') {
      const cleared = await wipeOwnedPaste(runtime, host, control, terminal, text).catch(() => false);
      if (cleared && runtime.log.open().length === 0) {
        throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build did not show the full pasted input; the draft was cleared without submitting', 409);
      }
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not take the pasted input', 409);
    }
    if (runtime.interruptSeq !== stopSeq) {
      const cleared = await wipeOwnedPaste(runtime, host, control, terminal, text).catch(() => false);
      if (cleared && runtime.log.open().length === 0) {
        throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build send was stopped before submitting', 409);
      }
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build send was interrupted before submission could be confirmed', 409);
    }
    const mark = { prompts: runtime.prompts, at: Date.now() };
    runtime.pending = mark;
    await control.keys(['Enter']);
    const submitted = await waitFor(async () => {
      if (runtime.interruptSeq !== stopSeq) return true;
      await drain(hub, runtime);
      if (runtime.prompts > mark.prompts) return true;
      const frame = await runtime.surface.capture(host.terminals, terminal, { control });
      const surface = runtime.surface.inspect(frame, terminal, { observe: false, expectedOwnedText: text });
      return surface.state.busy || surface.state.queued || grokComposerEmpty(surface);
    }, { timeoutMs: SUBMIT_WAIT_MS, intervalMs: POLL_MS });
    if (!submitted) throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
  });
  changed(hub, runtime);
  return { state: 'submitted' };
}
