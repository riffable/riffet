import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Attachment, NativeBackendId } from '@contracts';
import { api, restoreContext, type PromptContextReference } from '@/lib/api';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { errorMessage } from '@/lib/utils';
import type { SlashCommand } from '../session/model';
import type { TranscriptScrollHandle } from '../session/useTranscriptScroll';
import type { useSessionSync } from '../session/useSessionSync';
import { isSteerRun, runFailed } from '../../../../../packages/timeline/src/standing';

type NativeSync = ReturnType<typeof useSessionSync>;

/**
 * Commands that change a setting or the session itself and print nothing worth reading; every other
 * command answers inside the CLI's pane, which is where its result has to be seen.
 *
 * `commit` is deliberately absent: the CLI answers it entirely inside its own TUI, and the command
 * output it prints *is* the result. Listing it here meant sending it produced no visible reaction at all.
 */
const quietCommands = new Set(['compact', 'summarize', 'max-mode', 'fast', 'plan', 'ask', 'goal', 'clear', 'fork', 'rename', 'run-everything', 'auto-review', 'debug', 'vim', 'show-thinking', 'line-numbers', 'status-indicators']);

/**
 * Whether the CLI's answer to a slash command only exists in its own pane. `compact` and
 * `summarize` are quiet: their progress and result arrive as a system activity (context
 * compaction) in the transcript.
 */
export function commandNeedsTerminal(command: string): boolean {
  return !quietCommands.has(command) && !/^(claude|gpt|gemini|grok|composer|kimi|glm|codex|muse|auto)/.test(command);
}

/**
 * What the composer and the transcript send through: a message or a steer, a compaction, stopping
 * the turn, answering an interaction, and sending a failed message again. Each takes the view to the
 * end first, as a message does. The callbacks are stable; they read the latest state through a ref,
 * so the composer and its dock sit out streamed frames.
 */
export function useNativeSendCommands({ native, submitIntent, steerUnavailable, slashCommands, backendId, paneAnswers, compactCommand, assistantMain, transcriptScrollRef, setDrawer, recipientAlive, retryBlocked, serverOffline, sendDisabledReason, onError }: {
  native: NativeSync;
  submitIntent: string;
  steerUnavailable: boolean;
  slashCommands: SlashCommand[];
  backendId: NativeBackendId;
  paneAnswers: boolean;
  compactCommand: string | undefined;
  assistantMain: boolean;
  transcriptScrollRef: RefObject<TranscriptScrollHandle | null>;
  /** A command the CLI answers in its own pane opens the terminal. */
  setDrawer: (open: boolean) => void;
  recipientAlive: RefObject<boolean>;
  /** Something else is under way or the conversation cannot take a message, so no failed send is offered again. */
  retryBlocked: boolean;
  serverOffline: boolean;
  sendDisabledReason: string;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const latest = useRef({ native, submitIntent, steerUnavailable, slashCommands, backendId, paneAnswers, compactCommand, assistantMain });
  latest.current = { native, submitIntent, steerUnavailable, slashCommands, backendId, paneAnswers, compactCommand, assistantMain };
  const stop = useCallback(() => { void latest.current.native.cancel(); }, []);
  // An answer is the reader acting at the end, as a message is: the card leaving takes the view down with it.
  const respondInteraction = useCallback((...args: Parameters<typeof native.respondInteraction>) => {
    transcriptScrollRef.current?.followSent();
    return latest.current.native.respondInteraction(...args);
  }, []);
  const submit = useCallback(async (text: string, attachments: Attachment[], context: PromptContextReference[], onStored?: () => boolean) => {
    const { native, submitIntent, steerUnavailable, slashCommands, backendId, paneAnswers, assistantMain } = latest.current;
    if (steerUnavailable) { onError(t`当前任务暂不接受补充，输入已保留`); return false; }
    // Before the message lands: once it does, the latest turn is the one being sent.
    transcriptScrollRef.current?.followSent();
    const ok = await (submitIntent === 'steer'
      ? native.steer(text, attachments, context, onStored)
      : native.send(text, attachments, context, onStored, assistantMain ? workbenchAppearanceConnection : undefined));
    const trimmed = text.trim();
    if (!ok || (assistantMain && trimmed === '/new')) return ok;
    const command = /^\/(\S+)/.exec(trimmed)?.[1];
    // A skill runs as an ordinary turn whose answer lands in the transcript, not the CLI's pane.
    const skill = slashCommands.some((item) => item.name === command && item.kind === 'skill');
    // Claude's /compact appears in the transcript. Its other CLI commands answer in the terminal.
    if (command && !skill && (backendId === 'claude' && command !== 'compact' || paneAnswers && commandNeedsTerminal(command))) setDrawer(true);
    return ok;
  }, []);
  const retryableFailedRunId = useMemo(() => {
    if (retryBlocked) return undefined;
    const latestRun = [...native.runs]
      .filter((run) => run.native && !isSteerRun(run))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1);
    return latestRun && runFailed(latestRun) && latestRun.native?.input.text.trim() ? latestRun.id : undefined;
  }, [retryBlocked, native.runs]);
  const retryFailedTurn = useCallback(async (runId: string) => {
    const run = latest.current.native.runs.find((item) => item.id === runId);
    if (!run?.native?.input.text.trim() || latest.current.native.sending || latest.current.native.interrupting) return;
    if (serverOffline) { onError(sendDisabledReason); return; }
    try {
      const attachments = await Promise.all((run.native.input.attachmentIds ?? []).map((id) => api.attachmentMetadata(id)));
      if (!recipientAlive.current) return;
      const context = restoreContext({
        context: run.native.input.context,
        references: run.native.input.references,
        agents: run.native.input.agents,
      }, run);
      await submit(run.native.input.text, attachments, context);
    } catch (error) {
      if (recipientAlive.current) onError(errorMessage(error, t`无法重新发送消息`));
    }
  }, [serverOffline, sendDisabledReason, submit, onError, t]);
  const compactContext = useCallback(async () => {
    const { native, compactCommand, assistantMain } = latest.current;
    if (!compactCommand) return false;
    transcriptScrollRef.current?.followSent();
    return native.send(`/${compactCommand}`, [], [], undefined, assistantMain ? workbenchAppearanceConnection : undefined);
  }, []);
  return { stop, respondInteraction, submit, retryableFailedRunId, retryFailedTurn, compactContext };
}
