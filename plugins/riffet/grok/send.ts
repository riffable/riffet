import { GROK_RUNTIME_BUDGET } from '@contracts';
import {
  inputAttachment, materializeAttachment, stageAndSubmitComposer, waitFor, wipeOwnedComposer,
  type ComposerTxControl,
} from '@riffet/plugin-api/kit';
import type { AgentDelivery, AgentHost, AgentSendRequest, AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, watch, type Hub, type Runtime } from './runtime.js';
import { GROK_DRAFT_CODEC, grokComposerEmpty, grokDraftOwnedPrefix, type GrokSurface } from './screen.js';

/** Commands that change the conversation or leave the CLI; they run in the terminal. */
const TERMINAL_COMMANDS = new Set(['clear', 'new', 'exit', 'quit', 'resume', 'model', 'm', 'logout', 'login']);
const PASTE_WAIT_MS = 4_000;
const SUBMIT_WAIT_MS = 5_000;
const POLL_MS = 100;
const MAX_WIPE_ROUNDS = 12;

async function files(host: AgentHost, request: AgentSendRequest): Promise<string[]> {
  const extras = request.input.context.map(item => `@${item.path}${item.line ? `:${item.line}` : ''}`);
  for (const id of request.input.attachmentIds) {
    const { attachment, data } = await inputAttachment(host, id);
    if (/^(?:image|audio|video)\//.test(attachment.mimeType)) {
      throw host.error('GROK_MEDIA_UNSUPPORTED', 'Grok Build does not take images or media from here yet', 400);
    }
    extras.push(await materializeAttachment(attachment, data, { durable: true }));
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

/** Clears an owned draft after a pre-Enter stop interrupted staging (Enter was never pressed). */
async function wipeAfterPreEnterInterrupt(
  hub: Hub,
  runtime: Runtime,
  host: AgentHost,
  control: AgentTerminalControl,
  binding: { id: string; epoch: number },
  expectedText: string,
  wake?: (notify: () => void) => () => void,
): Promise<boolean> {
  const { cleared } = await wipeOwnedComposer({
    control,
    read: async () => {
      const frame = await runtime.surface.capture(host.terminals, binding, { control });
      return runtime.surface.inspect(frame, binding, { observe: false, expectedOwnedText: expectedText });
    },
    isEmpty: grokComposerEmpty,
    mayErase: surface => grokDraftOwnedPrefix(surface, expectedText),
    draftText: surface => surface.reading.draftText,
    abortCheck: async () => {
      await drain(hub, runtime);
      return runtime.log.open().length > 0;
    },
    wake,
    forbidCtrlC: true,
    maxRounds: MAX_WIPE_ROUNDS,
  });
  return cleared;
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

    const surfaceWake = runtime.surface.createWake(host.terminals, terminal.id, {
      mode: 'sync_or_quiet',
      quietMs: 30,
      maxIntervalMs: 80,
      deltaOnly: true,
    });
    const sessionWake = watch(hub, sessionId);
    const wake = (notify: () => void) => {
      const stopSurface = surfaceWake?.(notify);
      const stopSession = sessionWake(notify);
      return () => {
        stopSurface?.();
        stopSession();
      };
    };

    let lastSurface: GrokSurface | undefined;
    let mark: { prompts: number; at: number } | undefined;
    let interruptedBeforeEnter = false;

    const txControl: ComposerTxControl = {
      paste: (value, submit) => control.paste(value, submit),
      keys: async keys => {
        if (keys.includes('Enter')) {
          if (runtime.interruptSeq !== stopSeq) {
            interruptedBeforeEnter = true;
            throw new Error('interrupted before enter');
          }
          mark = { prompts: runtime.prompts, at: Date.now() };
          runtime.pending = mark;
        }
        await control.keys(keys);
      },
    };

    const result = await stageAndSubmitComposer({
      control: txControl,
      read: async expectedOwnedText => {
        const frame = await runtime.surface.capture(host.terminals, terminal, { control });
        const surface = runtime.surface.inspect(frame, terminal, {
          observe: false,
          ...(expectedOwnedText !== undefined ? { expectedOwnedText } : {}),
        });
        lastSurface = surface;
        return { frame, reading: surface.reading };
      },
      text,
      codec: GROK_DRAFT_CODEC,
      wake,
      canStart: (_frame, reading) => {
        const surface = lastSurface!;
        return reading.foreground === 'ready'
          && grokComposerEmpty(surface)
          && !surface.state.approval
          && !surface.state.trust
          && runtime.log.open().length === 0;
      },
      commitFence: async () => {
        await host.commitDispatchFence(request.runId, {
          nativeSessionId: runtime.launch.nativeSessionId,
          terminal: { id: terminal.id, epoch: terminal.epoch },
          renderedText: text,
          resolvedConfig: { ...request.config },
        });
      },
      abortCheck: () => runtime.interruptSeq !== stopSeq,
      stageTimeoutMs: PASTE_WAIT_MS,
      stageIntervalMs: POLL_MS,
      wipe: {
        maxRounds: MAX_WIPE_ROUNDS,
        canWithdraw: async () => {
          await drain(hub, runtime);
          return runtime.log.open().length === 0;
        },
      },
      submit: {
        mode: 'single',
        confirmTimeoutMs: SUBMIT_WAIT_MS,
        confirmIntervalMs: POLL_MS,
        isTaken: async () => {
          if (runtime.interruptSeq !== stopSeq) return true;
          await drain(hub, runtime);
          if (mark && runtime.prompts > mark.prompts) return true;
          const surface = lastSurface;
          return Boolean(surface && (surface.state.busy || surface.state.queued || grokComposerEmpty(surface)));
        },
      },
    });

    if (result.status === 'submitted') return;

    if (result.status === 'blocked') {
      const interactionRequired = result.reason === 'foreign_draft'
        || result.reason === 'password_input'
        || result.reading.keyboard === 'dialog'
        || result.reading.draft === 'foreignDraft'
        || Boolean(lastSurface?.state.approval || lastSurface?.state.trust);
      throw host.error(
        interactionRequired ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
        'Grok Build is not ready for input',
        409,
      );
    }

    if (result.status === 'withdrawn' && result.reason === 'stage_aborted') {
      if (result.clean && runtime.log.open().length === 0) {
        throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build send was stopped before submitting', 409);
      }
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build send was interrupted before submission could be confirmed', 409);
    }

    if ((result.status === 'withdrawn' && result.reason === 'withdraw_aborted') || interruptedBeforeEnter) {
      const cleared = await wipeAfterPreEnterInterrupt(hub, runtime, host, control, terminal, text, surfaceWake).catch(() => false);
      if (cleared && runtime.log.open().length === 0) {
        throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build send was stopped before submitting', 409);
      }
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build send was interrupted before submission could be confirmed', 409);
    }

    if (result.status === 'withdrawn') {
      if (result.clean && runtime.log.open().length === 0) {
        throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build did not show the full pasted input; the draft was cleared without submitting', 409);
      }
      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not take the pasted input', 409);
    }

    throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
  });
  changed(hub, runtime);
  return { state: 'submitted' };
}
