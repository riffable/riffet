import { GROK_RUNTIME_BUDGET, TERMINAL_BUDGET } from '@contracts';
import {
  confirmSubmittedComposer, inputAttachment, materializeAttachment, stageAndSubmitComposer, surfaceNeedsTerminalAction, waitFor,
  type ComposerTxControl,
} from '@riffet/plugin-api/kit';
import type { AgentDelivery, AgentHost, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, dispatchHold, drain, watch, type Hub, type Runtime } from './runtime.js';
import { grokComposerEmpty, type GrokSurface } from './screen.js';

/** Commands that change the conversation or leave the CLI; they run in the terminal. */
const TERMINAL_COMMANDS = new Set(['clear', 'new', 'exit', 'quit', 'resume', 'model', 'm', 'logout', 'login']);
const SUBMIT_WAIT_MS = 5_000;
const POLL_MS = 100;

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

/** The runtime once Grok is at its prompt. A CLI still starting is waited for; work or a dialog is not. */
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
    if (dispatchHold(runtime) === null) return { runtime, stopSeq: initialStopSeq };
    if (phase === 'starting' || phase === 'idle') return false;
    terminalError = host.error(phase === 'attention' ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
      phase === 'attention' ? 'The Grok Build terminal has an open dialog' : 'Grok Build is waiting for the current operation', 409);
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
  const { terminal, wake, receipt, prompts } = await runtime.surface.withInteraction(() => {
    runtime.pushedFrame = undefined;
    return host.terminals.interact(runtime.launch.terminalId, async control => {
      if (runtime.interruptSeq !== stopSeq) {
        throw host.error('CLI_BUSY', 'A stop request interrupted sending to Grok Build', 409);
      }
      await drain(hub, runtime);
      const terminal = await host.terminals.get(runtime.launch.terminalId);
      const session = host.view.session(sessionId);
      if (session?.nativeSessionId !== runtime.launch.nativeSessionId || session.terminalId !== terminal.id || terminal.state === 'exited') {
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

      const prompts = runtime.prompts;
      if (runtime.pending?.prompts === prompts && Date.now() - runtime.pending.at < GROK_RUNTIME_BUDGET.pendingInputMs) {
        throw host.error('CLI_BUSY', 'Grok Build is waiting for its previous input', 409);
      }
      const deadline = Date.now() + TERMINAL_BUDGET.composerSubmitMs;
      const abortCheck = () => {
        const current = host.view.session(sessionId);
        return runtime.stopped || runtime.interruptSeq !== stopSeq || runtime.prompts !== prompts
          || current?.terminalId !== terminal.id || current.nativeSessionId !== runtime.launch.nativeSessionId
          || runtime.log.open().length > 0;
      };
      let first = true;
      const read = async () => {
        const frame = await runtime.surface.capture(host.terminals, terminal, { control });
        const state = runtime.surface.inspect(frame, terminal, { observe: !first });
        first = false;
        return { frame, reading: state.reading, state };
      };
      const editable = (surface: GrokSurface | undefined) => Boolean(
        surface?.reading.keyboard === 'main_composer' && surface.reading.foreground === 'ready'
        && !surface.state.busy && !surface.state.queued && !surface.state.approval && !surface.state.trust,
      );
      const verifyTarget = async (expectDraft: boolean) => {
        const { frame, state } = await read();
        const prepared = expectDraft ? state.reading.draft === 'foreignDraft' : grokComposerEmpty(state);
        if (!frame || frame.syncActive || frame.passwordInput || !editable(state)
          || !prepared || abortCheck() || Date.now() >= deadline) {
          throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build changed its input area', 409);
        }
      };
      const runKeys = async <T>(keys: string[], options: { expectOutputRevision?: number } | undefined, write: () => Promise<T>): Promise<T> => {
        await drain(hub, runtime);
        if (abortCheck() || Date.now() >= deadline) {
          throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build changed conversation before writing keys', 409);
        }
        if (options?.expectOutputRevision === undefined) await verifyTarget(true);
        if (!keys.includes('Enter')) return write();

        const nextMark = { prompts, at: Date.now() };
        runtime.pending = nextMark;
        try {
          return await write();
        } catch (error) {
          if ((error as { code?: unknown })?.code === 'SURFACE_EPOCH_MISMATCH' && runtime.pending === nextMark) {
            runtime.pending = undefined;
          }
          throw error;
        }
      };
      const runPaste = async <T>(options: { expectOutputRevision?: number } | undefined, write: () => Promise<T>): Promise<T> => {
        if (options?.expectOutputRevision === undefined) await verifyTarget(false);
        return write();
      };

      const txControl: ComposerTxControl = {
        paste: (value, submit, options) => runPaste(options, () => options ? control.paste(value, submit, options) : control.paste(value, submit)),
        keys: (keys, options) => runKeys(keys, options, () => options ? control.keys(keys, options) : control.keys(keys)),
        ...(control.writePaste ? {
          writePaste: (value, submit, options) =>
            runPaste(options, () => options ? control.writePaste!(value, submit, options) : control.writePaste!(value, submit)),
        } : {}),
        ...(control.writeKeys ? {
          writeKeys: (keys, options) =>
            runKeys(keys, options, () => options ? control.writeKeys!(keys, options) : control.writeKeys!(keys)),
        } : {}),
      };

      const result = await stageAndSubmitComposer<GrokSurface>({
        control: txControl,
        read,
        text,
        wake,
        canStart: (_frame, _reading, state) => editable(state) && state !== undefined && grokComposerEmpty(state),
        commitFence: async () => {
          await host.commitDispatchFence(request.runId, {
            nativeSessionId: runtime.launch.nativeSessionId,
            terminal: { id: terminal.id, epoch: terminal.epoch },
            renderedText: text,
            resolvedConfig: { ...request.config },
          });
        },
        abortCheck,
        exclusive: {
          deadline,
          reset: { authorized: request.replaceInput === true, keys: ['C-c'], canReset: (_frame, _reading, state) => editable(state) },
          beforeEnter: (_frame, _reading, state) => editable(state),
        },
        submit: { mode: 'single' },
      });

      if (result.status === 'submitted') return { terminal, wake, receipt: result.receipt, prompts };

      if (result.status === 'blocked') {
        if (result.reason === 'reset_unconfirmed') {
          throw host.error('NATIVE_INPUT_NOT_TAKEN', 'Grok Build did not confirm that the previous input was cleared', 409);
        }
        const surface = result.state;
        const interactionRequired = result.reason === 'password_input'
          || surfaceNeedsTerminalAction(result.reading) || Boolean(surface?.state.approval || surface?.state.trust);
        if (!interactionRequired && (result.reason === 'foreign_draft' || result.reading.draft === 'foreignDraft')) {
          throw host.error('NATIVE_INPUT_NOT_TAKEN', 'The Grok Build terminal contains unsent input', 409);
        }
        throw host.error(
          interactionRequired ? 'CLI_INTERACTION_REQUIRED' : 'CLI_BUSY',
          'Grok Build is not ready for input',
          409,
        );
      }

      throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
    });
  });
  // Wait for the first response off-lease. A stop just after send must see the new turn,
  // not the idle frame that preceded Enter. Only the native prompt confirms delivery.
  const response = await confirmSubmittedComposer<GrokSurface>({
    text, receipt, wake, timeoutMs: SUBMIT_WAIT_MS, intervalMs: POLL_MS,
    abortCheck: () => runtime.stopped || host.view.session(sessionId)?.terminalId !== terminal.id,
    read: async () => {
      const frame = await runtime.surface.capture(host.terminals, terminal, { fresh: true });
      const state = runtime.surface.inspect(frame, terminal, { observe: false });
      return { frame, reading: state.reading, state };
    },
    isTaken: async (_frame, _reading, state) => {
      await drain(hub, runtime);
      return runtime.interruptSeq !== stopSeq || runtime.prompts > prompts
        || Boolean(state && (state.state.busy || state.state.queued || grokComposerEmpty(state)));
    },
  });
  if (response.status !== 'confirmed') throw host.error('GROK_INPUT_UNCONFIRMED', 'Grok Build did not confirm the submitted input', 409);
  changed(hub, runtime);
  return { state: 'submitted' as const };
}
