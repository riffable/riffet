import { GROK_RUNTIME_BUDGET } from '@contracts';
import { materializeAttachment, waitFor } from '@riffet/plugin-api/kit';
import type { AgentDelivery, AgentHost, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, watch, type Hub, type Runtime } from './runtime.js';
import { idleScreen, readGrokScreen } from './screen.js';

/** Commands that change the conversation or leave the CLI; they run in the terminal. */
const TERMINAL_COMMANDS = new Set(['clear', 'new', 'exit', 'quit', 'resume', 'model', 'm', 'logout', 'login']);
const PASTE_WAIT_MS = 4_000;
const SUBMIT_WAIT_MS = 5_000;
const POLL_MS = 100;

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
async function ready(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<Runtime> {
  const sessionId = request.context.session.id;
  let terminalError: unknown;
  const found = await waitFor<Runtime | 'stop'>(async () => {
    const runtime = await attach(hub, host, sessionId);
    if (!runtime) {
      terminalError = host.error('GROK_NOT_RUNNING', 'Open the Grok Build terminal first', 409);
      return 'stop';
    }
    const { phase } = runtime.status;
    if (phase === 'idle') return runtime;
    if (phase === 'starting') return false;
    terminalError = host.error(phase === 'attention' ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
      phase === 'attention' ? 'The Grok Build terminal has a draft or an open dialog' : 'Grok Build is waiting for the current operation', 409);
    return 'stop';
  }, { timeoutMs: GROK_RUNTIME_BUDGET.readyWaitMs, intervalMs: 250, wake: watch(hub, sessionId) });
  if (terminalError) throw terminalError;
  if (!found || found === 'stop') throw host.error('CLI_BUSY', 'Grok Build is not ready', 409);
  return found;
}

export async function send(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
  const runtime = await ready(hub, host, request);
  const extras = await files(host, request);
  const text = [request.input.text, ...(extras.length ? ['', ...extras] : [])].join('\n');
  const slash = /^\s*\/([A-Za-z0-9_-]+)/.exec(text);
  if (slash && TERMINAL_COMMANDS.has(slash[1]!.toLowerCase())) {
    throw host.error('GROK_TERMINAL_COMMAND', 'Run this command in the Grok Build terminal', 409);
  }
  const sessionId = request.context.session.id;
  await host.terminals.interact(runtime.launch.terminalId, async control => {
    await drain(hub, runtime);
    const before = readGrokScreen(await control.screen());
    if (!idleScreen(before) || runtime.log.open().length) {
      throw host.error(before.approval || (before.draft ?? '') !== '' ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY', 'Grok Build is not ready for input', 409);
    }
    const terminal = await host.terminals.get(runtime.launch.terminalId);
    const session = host.view.session(sessionId);
    if (!session || session.terminalId !== terminal.id || terminal.state === 'exited') {
      throw host.error('GROK_IDENTITY_CONFLICT', 'The Grok Build terminal changed', 409);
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
      const screen = readGrokScreen(await control.screen());
      return screen.ready && (screen.draft ?? '') !== '' ? screen : false;
    }, { timeoutMs: PASTE_WAIT_MS, intervalMs: POLL_MS });
    if (!pasted) {
      await control.keys(['C-u']).catch(() => undefined);
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not take the pasted input', 409);
    }
    const mark = { prompts: runtime.prompts, at: Date.now() };
    runtime.pending = mark;
    await control.keys(['Enter']);
    const submitted = await waitFor(async () => {
      await drain(hub, runtime);
      if (runtime.prompts > mark.prompts) return true;
      const screen = readGrokScreen(await control.screen());
      return screen.busy || screen.queued || (screen.ready && screen.draft === '');
    }, { timeoutMs: SUBMIT_WAIT_MS, intervalMs: POLL_MS });
    if (!submitted) throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
  });
  changed(hub, runtime);
  return { state: 'submitted' };
}
