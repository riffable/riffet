import { GROK_RUNTIME_BUDGET } from '@contracts';
import {
  inputAttachment, matchesDraftCodec, materializeAttachment, stageAndSubmitComposer, waitFor,
  type ComposerTxControl, type DraftCodec,
} from '@riffet/plugin-api/kit';
import type { AgentDelivery, AgentHost, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, watch, type Hub, type Runtime } from './runtime.js';
import { GROK_DRAFT_CODEC, grokComposerEmpty, type GrokSurface } from './screen.js';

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
    if (runtime.composerDraft) {
      terminalError = host.error('CLI_INTERACTION_REQUIRED', 'The Grok Build terminal has a draft or an open dialog', 409);
      return 'stop';
    }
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

export async function send(hub: Hub, host: AgentHost, request: AgentSendRequest): Promise<AgentDelivery> {
  const { runtime, stopSeq } = await ready(hub, host, request);
  const extras = await files(host, request);
  const text = [request.input.text, ...(extras.length ? ['', ...extras] : [])].join('\n');
  const slash = /^\s*\/([A-Za-z0-9_-]+)/.exec(text);
  if (slash && TERMINAL_COMMANDS.has(slash[1]!.toLowerCase())) {
    throw host.error('GROK_TERMINAL_COMMAND', 'Run this command in the Grok Build terminal', 409);
  }
  const sessionId = request.context.session.id;
  await runtime.surface.withInteraction(() => {
    runtime.pushedFrame = undefined;
    return host.terminals.interact(runtime.launch.terminalId, async control => {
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
      watchRowsFromBottom: 18,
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

    let mark: { prompts: number; at: number } | undefined;
    const runKeys = async <T>(keys: string[], write: () => Promise<T>): Promise<T> => {
      const nextMark = keys.includes('Enter') ? { prompts: runtime.prompts, at: Date.now() } : undefined;
      if (nextMark) {
        mark = nextMark;
        runtime.pending = nextMark;
      }
      try {
        return await write();
      } catch (error) {
        if (nextMark && (error as { code?: unknown } | undefined)?.code === 'SURFACE_EPOCH_MISMATCH') {
          if (runtime.pending === nextMark) runtime.pending = undefined;
        }
        throw error;
      }
    };

    const txControl: ComposerTxControl = {
      paste: (value, submit, options) => (options ? control.paste(value, submit, options) : control.paste(value, submit)),
      keys: (keys, options) => runKeys(keys, () => (options ? control.keys(keys, options) : control.keys(keys))),
      ...(control.writePaste
        ? {
            writePaste: (value, submit, options) =>
              options ? control.writePaste!(value, submit, options) : control.writePaste!(value, submit),
          }
        : {}),
      ...(control.writeKeys
        ? {
            writeKeys: (keys, options) =>
              runKeys(keys, () => (options ? control.writeKeys!(keys, options) : control.writeKeys!(keys))),
          }
        : {}),
    };

    const codec: DraftCodec<GrokSurface> = {
      ...GROK_DRAFT_CODEC,
      chunk: rawText => [{
        kind: 'text',
        text: rawText,
        verify: (frame, reading, accumulatedText) =>
          runtime.interruptSeq === stopSeq && matchesDraftCodec(frame, reading, accumulatedText, GROK_DRAFT_CODEC),
      }],
    };

    const result = await stageAndSubmitComposer<GrokSurface>({
      control: txControl,
      read: async expectedOwnedText => {
        const frame = await runtime.surface.capture(host.terminals, terminal, { control });
        const state = runtime.surface.inspect(frame, terminal, {
          observe: false,
          ...(expectedOwnedText !== undefined ? { expectedOwnedText } : {}),
        });
        return { frame, reading: state.reading, state };
      },
      text,
      codec,
      wake,
      canStart: (_frame, reading, state) => Boolean(
        state
        && reading.foreground === 'ready'
        && grokComposerEmpty(state)
        && !state.state.approval
        && !state.state.trust
        && runtime.log.open().length === 0,
      ),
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
        isTaken: async (_frame, _reading, state) => {
          if (runtime.interruptSeq !== stopSeq) return true;
          await drain(hub, runtime);
          if (mark && runtime.prompts > mark.prompts) return true;
          return Boolean(state && (state.state.busy || state.state.queued || grokComposerEmpty(state)));
        },
      },
    });

    if (result.status === 'submitted') return;

    if (result.status === 'blocked') {
      const surface = result.state;
      const interactionRequired = result.reason === 'foreign_draft'
        || result.reason === 'password_input'
        || result.reading.keyboard === 'dialog'
        || result.reading.draft === 'foreignDraft'
        || Boolean(surface?.state.approval || surface?.state.trust);
      throw host.error(
        interactionRequired ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
        'Grok Build is not ready for input',
        409,
      );
    }

    if (result.status === 'withdrawn') {
      if (result.clean && runtime.log.open().length === 0) {
        const message = result.reason === 'stage_aborted'
          ? 'Grok Build send was stopped before submitting'
          : 'Grok Build did not show the full pasted input; the draft was cleared without submitting';
        throw host.error('NATIVE_INPUT_NOT_TAKEN', message, 409);
      }
      const message = result.reason === 'stage_aborted'
        ? 'Grok Build send was interrupted before submission could be confirmed'
        : 'Grok Build did not take the pasted input';
      throw host.error('GROK_INPUT_UNCONFIRMED', message, 409);
    }

    throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
    });
  });
  changed(hub, runtime);
  return { state: 'submitted' as const };
}
