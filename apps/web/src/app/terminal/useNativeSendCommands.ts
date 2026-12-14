import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Attachment, NativeBackendCapabilities, NativeSlashCatalog } from '@contracts';
import { api, restoreContext, type PromptContextReference } from '@/lib/api';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { errorMessage } from '@/lib/utils';
import { nativeSlashRoutes } from '../session/slashRouting';
import type { TranscriptScrollHandle } from '../session/useTranscriptScroll';
import type { useSessionSync } from '../session/useSessionSync';
import { isSteerRun, runFailed } from '../../../../../packages/timeline/src/standing';

type NativeSync = ReturnType<typeof useSessionSync>;

/**
 * What the composer and the transcript send through: a message or a steer, a compaction, stopping
 * the turn, answering an interaction, and sending a failed message again. Each takes the view to the
 * end first, as a message does. The callbacks are stable; they read the latest state through a ref,
 * so the composer and its dock sit out streamed frames.
 */
export function useNativeSendCommands({ sessionId, native, submitIntent, steerUnavailable, slashCatalog, capabilities, assistantMain, transcriptScrollRef, setDrawer, recipientAlive, retryBlocked, serverOffline, sendDisabledReason, onError }: {
  sessionId: string;
  native: NativeSync;
  submitIntent: string;
  steerUnavailable: boolean;
  slashCatalog?: NativeSlashCatalog;
  capabilities?: NativeBackendCapabilities;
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
  const provider = useMemo(() => nativeSlashRoutes(slashCatalog, capabilities), [slashCatalog, capabilities]);
  const latest = useRef({ sessionId, native, submitIntent, steerUnavailable, provider, assistantMain });
  latest.current = { sessionId, native, submitIntent, steerUnavailable, provider, assistantMain };
  const stop = useCallback(() => { void latest.current.native.cancel(); }, []);
  // An answer is the reader acting at the end, as a message is: the card leaving takes the view down with it.
  const respondInteraction = useCallback((...args: Parameters<typeof native.respondInteraction>) => {
    transcriptScrollRef.current?.followSent();
    return latest.current.native.respondInteraction(...args);
  }, []);
  const submit = useCallback(async (text: string, attachments: Attachment[], context: PromptContextReference[], onStored?: () => boolean) => {
    const { sessionId, native, submitIntent, steerUnavailable, provider, assistantMain } = latest.current;
    const destination = provider.result(text);
    // CLI commands have no steer semantics. Skills and ordinary text retain the user's send preference.
    const steer = !destination && submitIntent === 'steer';
    if (steer && steerUnavailable) { onError(t`当前任务暂不接受补充，输入已保留`); return false; }
    // Before the message lands: once it does, the latest turn is the one being sent.
    transcriptScrollRef.current?.followSent();
    const ok = await (steer
      ? native.steer(text, attachments, context, onStored)
      : native.send(text, attachments, context, onStored, assistantMain ? workbenchAppearanceConnection : undefined));
    if (ok && destination === 'terminal' && recipientAlive.current && latest.current.sessionId === sessionId) setDrawer(true);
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
    const { native, provider: { compact: compactCommand }, assistantMain } = latest.current;
    if (!compactCommand) return false;
    transcriptScrollRef.current?.followSent();
    return native.send(`/${compactCommand}`, [], [], undefined, assistantMain ? workbenchAppearanceConnection : undefined);
  }, []);
  return { provider, stop, respondInteraction, submit, retryableFailedRunId, retryFailedTurn, compactContext };
}
