import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { canSteerInput, parseLeadingAgentMentions, type AgentMention, type Attachment, type NativeBackendCapabilities, type NativeSlashCatalog, type Session } from '@contracts';
import { api, isAgentReference, isFileReference, isSessionReference, restoreContext, type AgentContextReference, type PromptContextReference } from '@/lib/api';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { errorMessage } from '@/lib/utils';
import { referenceLabel } from '../session/agentMentions';
import { nativeSlashRoutes } from '../session/slashRouting';
import type { TranscriptScrollHandle } from '../session/useTranscriptScroll';
import type { useSessionSync } from '../session/useSessionSync';
import { isSteerRun, runStatusIn } from '../../../../../packages/timeline/src/standing';

type NativeSync = ReturnType<typeof useSessionSync>;

type RoomSendFn = (input: {
  text: string;
  targets: AgentMention[];
  agents?: AgentMention[];
  includeMain?: boolean;
}) => Promise<unknown>;

function toAgentMention(ref: AgentContextReference): AgentMention {
  return {
    backendId: ref.backendId,
    ...(ref.backendProfileId ? { backendProfileId: ref.backendProfileId } : {}),
    ...(ref.model ? { model: ref.model } : {}),
    ...(ref.memberId ? { memberId: ref.memberId } : {}),
    ...(ref.label ? { label: ref.label } : {}),
  };
}

function isMainMention(session: Session, ref: AgentContextReference): boolean {
  if (session.agentMemberId) return ref.memberId === session.agentMemberId;
  if (ref.memberId) return false;
  if (ref.backendId !== session.backendId) return false;
  if (ref.backendProfileId && session.backendProfileId && ref.backendProfileId !== session.backendProfileId) return false;
  if (ref.model && ref.model !== session.model) return false;
  return true;
}

/**
 * What the composer and the transcript send through: a message or a steer, a compaction, stopping
 * the turn, answering an interaction, and sending a failed message again. Each takes the view to the
 * end first, as a message does. The callbacks are stable; they read the latest state through a ref,
 * so the composer and its dock sit out streamed frames.
 */
export function useNativeSendCommands({ session, sessionId, native, submitIntent, slashCatalog, capabilities, assistantMain, supportsNewTopic = assistantMain, transcriptScrollRef, showOnDelivery, recipientAlive, retryBlocked, serverOffline, sendDisabledReason, onError, roomSend }: {
  session: Session;
  sessionId: string;
  native: NativeSync;
  submitIntent: string;
  slashCatalog?: NativeSlashCatalog;
  capabilities?: NativeBackendCapabilities;
  assistantMain: boolean;
  supportsNewTopic?: boolean;
  transcriptScrollRef: RefObject<TranscriptScrollHandle | null>;
  showOnDelivery: (commandId: string) => void;
  recipientAlive: RefObject<boolean>;
  /** Something else is under way or the conversation cannot take a message, so no failed send is offered again. */
  retryBlocked: boolean;
  serverOffline: boolean;
  sendDisabledReason: string;
  onError: (message: string) => void;
  /** Sends a leading-`@` multi-participant room message when the conversation hosts room turns. */
  roomSend?: RoomSendFn;
}) {
  const { t } = useLingui();
  const provider = useMemo(() => nativeSlashRoutes(slashCatalog, capabilities), [slashCatalog, capabilities]);
  const retryableFailedRunId = useMemo(() => {
    if (retryBlocked) return undefined;
    const latestRun = [...native.runs]
      .filter((run) => run.native && !isSteerRun(run))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1);
    return latestRun && runStatusIn(latestRun, 'task_failed') && latestRun.native?.input.text.trim() ? latestRun.id : undefined;
  }, [retryBlocked, native.runs]);
  const latest = useRef({ session, sessionId, native, submitIntent, provider, capabilities, assistantMain, supportsNewTopic, roomSend, onError, retryableFailedRunId });
  latest.current = { session, sessionId, native, submitIntent, provider, capabilities, assistantMain, supportsNewTopic, roomSend, onError, retryableFailedRunId };
  const stop = useCallback(() => { void latest.current.native.cancel(); }, []);
  // An answer is the reader acting at the end, as a message is: the card leaving takes the view down with it.
  const respondInteraction = useCallback((...args: Parameters<typeof native.respondInteraction>) => {
    transcriptScrollRef.current?.followSent();
    return latest.current.native.respondInteraction(...args);
  }, []);
  const submit = useCallback(async (text: string, attachments: Attachment[], context: PromptContextReference[], onStored?: () => boolean) => {
    const { session, native, submitIntent, provider, capabilities, assistantMain, supportsNewTopic, roomSend, onError } = latest.current;
    const rawDestination = provider.result(text);
    const destination = supportsNewTopic && text.trim() === '/new' && capabilities?.supportsStandingMember !== false && provider.commands.get('new')?.kind !== 'skill'
      ? 'conversation'
      : rawDestination;
    // Leading `@Agent` / `@Member` mentions address those participants directly in the shared room
    // instead of injecting `agent_call` on the main Agent; inline mentions keep `agent_call` semantics.
    if (roomSend && !destination && !attachments.length) {
      const agentRefs = context.filter(isAgentReference);
      const nonAgentRefs = context.filter(ref => !isAgentReference(ref));
      if (agentRefs.length && !nonAgentRefs.length) {
        const parsed = parseLeadingAgentMentions(text, agentRefs, referenceLabel);
        const guestTargets = parsed.leading.filter(ref => !isMainMention(session, ref));
        if (guestTargets.length > 0) {
          const includeMain = parsed.leading.some(ref => isMainMention(session, ref));
          transcriptScrollRef.current?.followSent();
          try {
            await roomSend({
              text,
              targets: parsed.leading.map(toAgentMention),
              ...(parsed.inline.length ? { agents: parsed.inline.map(toAgentMention) } : {}),
              ...(includeMain ? { includeMain: true } : {}),
            });
            onStored?.();
            return true;
          } catch (error) {
            if (recipientAlive.current) onError(errorMessage(error, t`无法发送给参与者`));
            return false;
          }
        }
      }
    }
    // CLI commands and unsupported steer payloads (attachments, skills, oversized text, etc.) queue cleanly.
    const canSteerPayload = canSteerInput({
      text,
      attachments,
      context: context.filter(isFileReference).map(({ path, line }) => ({ path, ...(line !== undefined ? { line } : {}) })),
      sessionReferenceCount: context.filter(isSessionReference).length,
      isSlashCommand: Boolean(destination),
    }, capabilities);
    const steer = !destination && submitIntent === 'steer' && canSteerPayload;
    // Before the message lands: once it does, the latest turn is the one being sent.
    transcriptScrollRef.current?.followSent();
    if (steer) return native.steer(text, attachments, context, onStored);
    // send() confirms the draft handoff, not delivery to the CLI. Follow this command's receipt.
    return native.send(text, attachments, context, destination === 'terminal' ? commandId => {
      if (onStored && !onStored()) return false;
      showOnDelivery(commandId);
      return true;
    } : onStored, assistantMain ? workbenchAppearanceConnection : undefined);
  }, [recipientAlive, showOnDelivery, t]);
  const retryFailedTurn = useCallback(async (runId: string) => {
    const run = latest.current.native.runs.find((item) => item.id === runId);
    if (runId !== latest.current.retryableFailedRunId || !run?.native?.input.text.trim()) return;
    if (serverOffline) { onError(sendDisabledReason); return; }
    try {
      const attachments = await Promise.all((run.native.input.attachmentIds ?? []).map((id) => api.attachmentMetadata(id)));
      // Loading the original files can outlive this conversation or a corrected outcome.
      if (!recipientAlive.current || latest.current.sessionId !== run.sessionId || latest.current.retryableFailedRunId !== runId) return;
      const context = restoreContext({
        context: run.native.input.context,
        references: run.native.input.references,
        agents: run.native.input.agents,
      }, run);
      await submit(run.native.input.text, attachments, context);
    } catch (error) {
      if (recipientAlive.current && latest.current.sessionId === run.sessionId) onError(errorMessage(error, t`无法重新发送消息`));
    }
  }, [serverOffline, sendDisabledReason, submit, onError, t, recipientAlive]);
  const compactContext = useCallback(async () => {
    const { native, provider: { compact: compactCommand }, assistantMain } = latest.current;
    if (!compactCommand) return false;
    transcriptScrollRef.current?.followSent();
    return native.send(`/${compactCommand}`, [], [], undefined, assistantMain ? workbenchAppearanceConnection : undefined);
  }, []);
  return { provider, stop, respondInteraction, submit, retryableFailedRunId, retryFailedTurn, compactContext };
}
