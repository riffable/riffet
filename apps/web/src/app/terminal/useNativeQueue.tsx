import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { t } from '@lingui/core/macro';
import type { Attachment, Automation, Run, Session } from '@contracts';
import { api, HttpError, isSessionReference, restoreContext, type PromptContextReference } from '@/lib/api';
import { sessionBackend } from '@/lib/backends';
import { FollowUpList, scheduleFollowUp, useSessionFollowUps } from '../automations/SendLater';
import type { ComposerProps } from '../session/Composer';
import type { PendingUpload } from '../session/composerAttachmentIntake';
import type { useSessionSync } from '../session/useSessionSync';

export type RestoreDraft = NonNullable<ComposerProps['restoreDraft']>;
type NativeSync = ReturnType<typeof useSessionSync>;

/** A message's attachments read back for its draft; one that cannot be read becomes a chip asking for the file again. */
async function checkAttachments(ids: readonly string[]): Promise<{ attachments: Attachment[]; missingAttachments: PendingUpload[] }> {
  const checked = await Promise.all(ids.map(async id => {
    try { return { attachment: await api.attachmentMetadata(id) }; }
    catch (error) { return { missing: { key: `missing:${id}`, attachmentId: id, name: t`附件`, size: 0, image: false, error: error instanceof HttpError && error.status === 404 ? t`请重新选择文件` : t`无法读取附件` } }; }
  }));
  return { attachments: checked.flatMap(item => item.attachment ? [item.attachment] : []), missingAttachments: checked.flatMap(item => item.missing ? [item.missing] : []) };
}

/**
 * The queued messages' controls in the composer's dock: send now, steer, remove, and hand one back
 * to the composer for editing.
 */
export function useQueuedRunControls({ native, queuedRuns, recipientAlive, onRestoreDraft }: {
  native: NativeSync;
  queuedRuns: Run[];
  /** False once the conversation that asked has gone; a draft arriving later has nowhere to land. */
  recipientAlive: RefObject<boolean>;
  onRestoreDraft: (draft: RestoreDraft) => void;
}) {
  const latest = useRef({ native, queuedRuns });
  latest.current = { native, queuedRuns };
  const queuedRun = (runId: string) => latest.current.native.runs.find((item) => item.id === runId);
  const sendQueuedNowById = useCallback((runId: string) => {
    const run = queuedRun(runId);
    if (run) void latest.current.native.sendQueuedNow(run);
  }, []);
  const steerQueuedById = useCallback((runId: string) => {
    const run = queuedRun(runId);
    if (run) void latest.current.native.steerQueued(run);
  }, []);
  // A queued message handed back to the composer keeps its row until the draft lands: the server's
  // frame dropping it and the draft arriving would otherwise move the stack twice, down then up.
  // Once handed back (`done`) it stays out of the dock even while the server still lists it, until its frame drops it.
  const [handingBack, setHandingBack] = useState<{ run: Run; index: number; done?: true }>();
  const editQueued = useCallback((runId: string) => {
    const run = queuedRun(runId);
    if (!run) return;
    setHandingBack({ run, index: Math.max(0, latest.current.queuedRuns.findIndex(item => item.id === runId)) });
    const ids = run.native?.input.attachmentIds ?? [];
    void Promise.all([
      latest.current.native.cancelNativeRun(run),
      checkAttachments(ids),
    ]).then(([cancelled, checked]) => {
      if (!recipientAlive.current) return;
      setHandingBack(current => current?.run.id !== runId ? current : cancelled ? { ...current, done: true } : undefined);
      if (!cancelled) return;
      onRestoreDraft({ text: run.native?.input.text ?? run.prompt, attachments: checked.attachments, context: restoreContext({ context: run.native?.input.context, references: run.native?.input.references, agents: run.native?.input.agents }, run), missingAttachments: checked.missingAttachments, nonce: Date.now() });
    });
  }, []);
  const handedBackListed = Boolean(handingBack?.done && queuedRuns.some(item => item.id === handingBack.run.id));
  useEffect(() => {
    if (handingBack?.done && !handedBackListed) setHandingBack(current => current === handingBack ? undefined : current);
  }, [handingBack, handedBackListed]);
  const dockRuns = useMemo(() => {
    if (!handingBack) return queuedRuns;
    if (handingBack.done) return queuedRuns.filter(item => item.id !== handingBack.run.id);
    if (queuedRuns.some(item => item.id === handingBack.run.id)) return queuedRuns;
    const runs = [...queuedRuns];
    runs.splice(Math.min(handingBack.index, runs.length), 0, handingBack.run);
    return runs;
  }, [queuedRuns, handingBack]);
  const removeQueued = useCallback((runId: string) => {
    const run = queuedRun(runId);
    if (run) void latest.current.native.cancelNativeRun(run);
  }, []);
  return { handingBack, dockRuns, sendQueuedNowById, steerQueuedById, editQueued, removeQueued };
}

/** Messages scheduled to send later: their list in the dock, scheduling one, and taking one back to edit. */
export function useFollowUpDock({ sessionId, archived, held, serverOffline, sendDisabledReason, findSession, recipientAlive, onRestoreDraft, onError }: {
  sessionId: string;
  archived: boolean;
  held: boolean;
  serverOffline: boolean;
  sendDisabledReason: string;
  findSession?: ((id: string) => Session | undefined) | undefined;
  recipientAlive: RefObject<boolean>;
  onRestoreDraft: (draft: RestoreDraft) => void;
  onError: (message: string) => void;
}) {
  const followUps = useSessionFollowUps(sessionId);
  const editFollowUp = useCallback((item: Automation) => {
    void followUps.cancel(item.id).then(async (cancelled) => {
      if (!cancelled || !recipientAlive.current) return;
      const ids = item.input?.attachmentIds ?? [];
      const checked = await checkAttachments(ids);
      if (!recipientAlive.current) return;
      const due = item.nextRunAt && Date.parse(item.nextRunAt) > Date.now() ? new Date(item.nextRunAt) : undefined;
      const context = restoreContext({ context: item.input?.context, references: item.input?.references })?.map((entry) => {
        if (!isSessionReference(entry)) return entry;
        const target = findSession?.(entry.sessionId);
        return target ? { ...entry, title: entry.title ?? target.title, backendId: entry.backendId ?? sessionBackend(target) } : entry;
      });
      onRestoreDraft({
        text: item.prompt,
        attachments: checked.attachments,
        context,
        missingAttachments: checked.missingAttachments,
        ...(due ? { scheduledAt: due } : {}),
        nonce: Date.now(),
      });
    });
  }, [followUps.cancel, findSession]);
  const followUpEditable = !archived && !held && !serverOffline;
  const followUpList = useMemo(() => followUps.items.length ? <FollowUpList items={followUps.items} onCancel={serverOffline ? () => {} : (id) => void followUps.cancel(id)} onEdit={followUpEditable ? editFollowUp : undefined} onReschedule={followUpEditable ? followUps.reschedule : undefined} /> : undefined, [followUps.items, followUps.cancel, followUpEditable, serverOffline, editFollowUp, followUps.reschedule]);
  const sendLater = useCallback(async (prompt: string, attachments: Attachment[], context: PromptContextReference[], at: Date) => {
    if (serverOffline) { onError(sendDisabledReason); return false; }
    const ok = await scheduleFollowUp(sessionId, prompt, attachments, context, at);
    if (ok) void followUps.refresh();
    return ok;
  }, [sessionId, followUps.refresh, serverOffline, sendDisabledReason, onError]);
  return { followUpList, sendLater };
}
