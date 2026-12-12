import { useCallback, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ModelInfo, NativeBackendId, NativeRuntimeAction, NativeStatus, Session, SessionBlockage, TerminalInfo } from '@contracts';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION } from '@contracts';
import { api, type ForkSessionResult } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { errorMessage, newId } from '@/lib/utils';
import { backendSelection, launchSelection } from '@/lib/backends';
import type { TurnAction } from '../session/Timeline';

/**
 * Bringing the conversation's CLI back: reopening it (first saving a model selection the catalog
 * corrected), restarting it to apply a new profile, and the runtime actions its backend offers.
 */
export function useNativeLifecycle({ session, connected, runtimeControl, catalog, backendId, onReopen, onSessionChanged, onTerminalChanged, retryConnection, onError }: {
  session: Session;
  connected: boolean;
  runtimeControl: NativeStatus['runtimeControl'];
  catalog: ModelInfo[];
  backendId: NativeBackendId;
  onReopen: () => void;
  onSessionChanged: (session: Session) => void;
  onTerminalChanged: (terminal: TerminalInfo) => void;
  retryConnection: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const [repairingNativeModel, setRepairingNativeModel] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<{ sessionId: string; action: string }>();
  const pendingRuntimeAction = runtimeAction?.sessionId === session.id ? runtimeAction.action : undefined;
  const performAction = useCallback(async (kind: string, token: string, runId?: string, fromBlockage = false) => {
    if (!connected || pendingRuntimeAction || kind === 'check-status' || kind === 'open-terminal') return;
    const pending = { sessionId: session.id, action: kind };
    setRuntimeAction(pending);
    try {
      if (kind === 'end-runtime' && runId) await api.endNativeRuntimeForRelease(session.id, runId, token);
      else if (kind === 'return-after-terminal-exit') onSessionChanged(await api.releaseTerminalHold(session.id, false, token));
      else {
        const result = await api.nativeRuntimeAction(session.id, { action: kind, revision: token });
        if (result.session) onSessionChanged(result.session);
      }
    } catch (error) {
      if (fromBlockage && error instanceof HttpError && error.status === 409) retryConnection();
      else {
        const configAction = kind === APPLY_CONFIG_ACTION || kind === DISCARD_PENDING_CONFIG_ACTION.id;
        onError(configAction && error instanceof HttpError && (error.code === 'RUNTIME_CONTROL_UNAVAILABLE' || error.code === 'NATIVE_CONFIG_CHANGED')
          ? t`会话状态已变化，操作未执行` : errorMessage(error));
      }
    } finally {
      setRuntimeAction(current => current === pending ? undefined : current);
    }
  }, [session.id, connected, pendingRuntimeAction, retryConnection, onSessionChanged, onError, t]);
  const runRuntimeAction = useCallback(async (action: Pick<NativeRuntimeAction, 'id'>, revision = runtimeControl?.revision) => {
    if (revision !== undefined) await performAction(action.id, revision);
  }, [performAction, runtimeControl?.revision]);
  const runBlockageAction = useCallback((blockage: SessionBlockage, action: SessionBlockage['actions'][number]) =>
    performAction(action.kind, action.token, blockage.target?.runId, true), [performAction]);
  const [restartingBackend, setRestartingBackend] = useState(false);
  const restartBackend = useCallback(async () => {
    const binding = session.nativeRuntime;
    if (!binding || restartingBackend) return;
    if (!await confirmDialog({ title: t`重启并应用？`, description: t`运行中的任务会中断，对话记录保留`, confirmLabel: t`重启并应用`, destructive: true })) return;
    setRestartingBackend(true);
    try {
      const result = await api.restartSession<{ session: Session; terminal?: TerminalInfo }>(session.id, binding.fingerprint, binding.address);
      onSessionChanged(result.session);
      if (result.terminal) onTerminalChanged(result.terminal);
      retryConnection();
    } catch (error) { onError(errorMessage(error)); }
    finally { setRestartingBackend(false); }
  }, [session.id, session.nativeRuntime, restartingBackend, onSessionChanged, onTerminalChanged, retryConnection, onError, t]);
  const storedNativeSelection = backendSelection(backendId, catalog, session.model);
  const correctedNativeSelection = launchSelection(catalog, storedNativeSelection);
  const needsNativeNormalization = Boolean(storedNativeSelection && correctedNativeSelection !== storedNativeSelection);
  const reopen = useCallback(async () => {
    if (!needsNativeNormalization || !correctedNativeSelection) {
      onReopen();
      return;
    }
    setRepairingNativeModel(true);
    try {
      const updated = await api.nativeSetModel(session.id, correctedNativeSelection);
      onSessionChanged(updated);
      onReopen();
    } catch (error) {
      onError(errorMessage(error, t`无法保存模型设置`));
    } finally {
      setRepairingNativeModel(false);
    }
  }, [needsNativeNormalization, correctedNativeSelection, onReopen, session.id, onSessionChanged, onError, t]);
  return { pendingRuntimeAction, runRuntimeAction, runBlockageAction, restartingBackend, restartBackend, repairingNativeModel, reopen };
}

/**
 * Rewinding restores the checkpoint taken just before the turn, through the same fingerprint-checked
 * restore the changes panel uses. The conversation itself stays: the CLI owns its history and
 * cannot drop turns, so the confirmation says so rather than implying a full undo.
 */
export function useTurnAction({ sessionId, working, serverOffline, actionDisabledReason, onLaunched, onError }: {
  sessionId: string;
  working: boolean;
  serverOffline: boolean;
  actionDisabledReason: string;
  onLaunched?: ((result: ForkSessionResult) => void) | undefined;
  onError: (message: string) => void;
}) {
  const { t } = useLingui();
  const latestWorking = useRef(working);
  latestWorking.current = working;
  return useCallback(async (action: TurnAction, runId?: string, note?: string) => {
    if (serverOffline) { onError(actionDisabledReason); return; }
    if (action === 'fork') {
      try { onLaunched?.(await api.forkSession(sessionId, { clientSessionId: newId(), commandId: newId(), runId, note })); return true; }
      catch (error) { onError(errorMessage(error, t`无法另开会话`)); }
      return;
    }
    if (!runId) return;
    // Restoring under a running turn would race the agent's own writes.
    if (working) { toast.info(t`Agent 正在运行，等它停下后再回退代码`); return; }
    try {
      const checkpoint = (await api.sessionCheckpoints(sessionId)).find((item) => item.runId === runId);
      if (!checkpoint) { onError(t`本轮开始前没有检查点，无法回退代码。`); return; }
      const changes = await api.checkpointChanges(checkpoint.projectId, checkpoint.id);
      if (!changes.length) { toast.info(t`代码与本轮开始前一致，无需回退`); return; }
      const kind = { added: t({ message: '删除', context: 'terminal-change-delete' }), modified: t`还原`, deleted: t`恢复` } as const;
      const ok = await confirmDialog({
        title: t`回退代码到本轮开始前？`,
        description: t`代码将回到本轮开始前，撤销 ${changes.length} 个文件自那之后的改动。对话记录会保留，Agent 不会感知到回退，可以接着告诉它。`,
        detail: changes.map((change) => `${kind[change.kind]}  ${change.path}`).join('\n'),
        confirmLabel: t`回退`,
        destructive: true,
      });
      if (!ok) return;
      if (latestWorking.current) { toast.info(t`Agent 正在运行，等它停下后再回退代码`); return; }
      await api.restoreCheckpoint(checkpoint.projectId, checkpoint.id, changes);
      toast.success(t`已回退 ${changes.length} 个文件`);
    } catch (error) {
      onError(errorMessage(error, t`无法回退代码`));
    }
  }, [sessionId, working, serverOffline, actionDisabledReason, onLaunched, onError]);
}
