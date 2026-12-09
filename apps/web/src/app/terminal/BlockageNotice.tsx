import { useMemo, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION, SESSION_BLOCKAGE_REASON, type NativeRunRecovery, type NativeRuntimeAction, type NativeRuntimeControl, type NativeStatus, type Session, type SessionBlockage } from '@contracts';
import { IconCircleAlert, IconInfo } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { confirmDialog } from '@/lib/dialogs';
import { localizedText } from '@/lib/plugins';

type Action = SessionBlockage['actions'][number];

function NoticeLayout({ label, actions, danger }: { label: string; actions?: ReactNode; danger?: boolean }) {
  return (
    <Notice tone={danger ? 'danger' : 'neutral'} icon={null}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {/* The glyph travels with the label: beside taller buttons the label is centred in the row, and the glyph with it. */}
        <span className="flex items-start gap-2.5">
          <span className="flex h-5 shrink-0 items-center">{danger ? <IconCircleAlert className="size-4 text-danger" /> : <IconInfo className="size-4 text-fg-3" />}</span>
          {label}
        </span>
        {actions && <div className="flex flex-wrap gap-1.5 max-md:[&_button]:min-h-11">{actions}</div>}
      </div>
    </Notice>
  );
}

export function BlockageNotice({ blockage, disabled, pendingAction, onAction, onCheck, checking, recovery, onContinue, onOpenTerminal, terminalToken }: {
  blockage: SessionBlockage;
  disabled?: boolean;
  pendingAction?: string;
  onAction: (blockage: SessionBlockage, action: Action) => Promise<void>;
  /** Re-reads the outcome of the run this blockage names. */
  onCheck?: () => void;
  checking?: boolean;
  recovery?: NativeRunRecovery;
  onContinue?: () => void;
  onOpenTerminal?: () => void;
  terminalToken?: string;
}) {
  const { t } = useLingui();
  const label = useBlockageLabel(blockage);
  const count = blockage.context?.backgroundTasks;
  const names = blockage.context?.taskNames;
  const actions = blockage.deadline ? [] : blockage.actions.flatMap(action => {
    const { kind, token } = action;
    const busy = kind === pendingAction;
    const blocked = disabled || Boolean(pendingAction && !busy);
    switch (kind) {
      case APPLY_CONFIG_ACTION:
        return [<Button key={kind} size="sm" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={async () => {
          if (await confirmDialog({
            title: t`结束后台任务并切换？`,
            description: typeof count === 'number' && count > 0 ? t`重启会结束这个终端的全部后台任务，已识别 ${count} 个` : t`重启会结束这个终端的全部后台任务`,
            detail: typeof names === 'string' ? names : undefined,
            confirmLabel: t`结束后台任务并切换`, destructive: true,
          })) await onAction(blockage, action);
        }}>{t`结束后台任务并切换`}</Button>];
      case DISCARD_PENDING_CONFIG_ACTION.id:
        return [<Button key={kind} size="sm" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={() => void onAction(blockage, action)}>{t`先用原设置`}</Button>];
      case 'restart-backend':
        return [<Button key={kind} size="sm" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={async () => {
          if (await confirmDialog({
            title: t`重启并应用？`,
            description: t`运行中的任务会中断，对话记录保留`,
            confirmLabel: t`重启并应用`, destructive: true,
          })) await onAction(blockage, action);
        }}>{t`重启并应用`}</Button>];
      case 'end-runtime': {
        if (!blockage.target?.runId) return [];
        const count = recovery?.queuedRunIds.length ?? 0;
        const recoveryButton = recovery?.canContinue && onContinue
          ? [<Button key="continue" size="sm" variant="secondary" busy={checking} disabled={checking ? undefined : blocked} onClick={onContinue}>{count ? t`继续发送 ${count} 条消息` : t`继续对话`}</Button>]
          : onCheck
            ? [<Button key="check" size="sm" variant="ghost" busy={checking} disabled={checking ? undefined : blocked} onClick={onCheck}>{t`检查状态`}</Button>]
            : [];
        return [...recoveryButton, <Button key={kind} size="sm" variant="secondary" busy={busy} disabled={busy ? undefined : blocked || checking} onClick={async () => {
          if (await confirmDialog({
            title: t`结束会话进程？`,
            description: t`这会结束该会话 CLI 内的后台任务和子 Agent`,
            confirmLabel: t`结束会话进程`, destructive: true,
          })) await onAction(blockage, action);
        }}>{t`结束会话进程`}</Button>];
      }
      case 'return-after-terminal-exit':
        return [<Button key={kind} size="sm" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={() => void onAction(blockage, action)}>{t`交还给工作台`}</Button>];
      case 'open-terminal':
        return onOpenTerminal && token === terminalToken ? [<Button key={kind} size="sm" variant="ghost" disabled={blocked} onClick={onOpenTerminal}>{t`打开终端`}</Button>] : [];
      // check-status belongs to the affected message.
      default: return [];
    }
  });
  return <NoticeLayout label={label} actions={actions.length ? actions : undefined} />;
}

function useBlockageLabel(blockage: SessionBlockage): string {
  const { t } = useLingui();
  switch (blockage.operation) {
    case 'stop': return blockage.reason === SESSION_BLOCKAGE_REASON.stopWaitingForCli ? t`等待会话进程确认停止` : t`停止中`;
    case 'release_input':
      if (blockage.reason === SESSION_BLOCKAGE_REASON.stopHeldByTerminal) return t`终端进程退出后才能交还会话`;
      if (blockage.reason === SESSION_BLOCKAGE_REASON.stopReleaseUnconfirmed) return t`无法确认上一条消息已停止`;
      return t`等待上一条消息结束`;
    case 'send':
    case 'reconfigure':
      if (blockage.reason === SESSION_BLOCKAGE_REASON.sendWaitingForTerminal) return t`等待终端操作`;
      if (blockage.reason !== SESSION_BLOCKAGE_REASON.pendingConfig && blockage.reason !== SESSION_BLOCKAGE_REASON.sendWaitingForConfig) {
        return blockage.operation === 'send' ? t`消息暂时无法发送` : t`新设置尚未生效`;
      }
      switch (blockage.context?.cause) {
        case 'live_background_work': return t`新设置在后台任务结束后生效`;
        case 'background_unknown': return t`终端里的后台任务状态尚未确认`;
        case 'foreground_busy': return t`新设置在本回合结束后生效`;
        case 'interaction': return t`新设置在当前交互完成后生效`;
        case 'write_in_progress': return t`新设置在当前操作结束后生效`;
        case 'starting': return t`新设置在 Agent 启动后生效`;
        case 'surface_unknown': return t`新设置等待终端输入就绪`;
        case 'composer_draft': return t`终端里有未发送的草稿，新设置尚未生效`;
        case 'binding_changed': return t`新设置等待终端重新连接`;
        case 'profile_pending': return t`新配置将在后端重启后生效`;
        default: return t`新设置尚未生效`;
      }
  }
}

export function useSessionBlockage({ session, backendId, status, blockage, disabled, pendingAction, onAction, onCheck, checking, recovery, onContinue, onLegacyAction, working, onRestart, onOpenTerminal, terminalToken, waitingOnTerminal }: {
  session: Session;
  backendId: string;
  status: NativeStatus;
  blockage?: SessionBlockage | null;
  disabled: boolean;
  pendingAction?: string;
  onAction: (blockage: SessionBlockage, action: Action) => Promise<void>;
  onCheck?: (runId: string) => void;
  checking?: boolean;
  recovery?: NativeRunRecovery;
  onContinue?: (runId: string) => void;
  onLegacyAction: (action: Pick<NativeRuntimeAction, 'id'>, revision: string) => Promise<void>;
  working: boolean;
  onRestart: () => void;
  onOpenTerminal?: () => void;
  terminalToken?: string;
  waitingOnTerminal: boolean;
}) {
  const config = (blockage?.operation === 'reconfigure' && blockage.reason === SESSION_BLOCKAGE_REASON.pendingConfig
    || blockage?.operation === 'send' && blockage.reason === SESSION_BLOCKAGE_REASON.sendWaitingForConfig) ? blockage : undefined;
  const legacy = !blockage && backendId !== 'claude' && Boolean(session.configPending);
  const configOwnsTerminalNotice = legacy && waitingOnTerminal;
  const legacyControl = legacy && status.runtimeControl?.owner === 'riffet.antigravity' ? status.runtimeControl : undefined;
  const legacyKeep = legacy && status.runtimeControl?.actions?.some(action => action.id === DISCARD_PENDING_CONFIG_ACTION.id);
  const waitingForMessage = backendId === 'codex' && !status.profilePending && session.backendProfileId === session.nativeRuntime?.profileId;
  const restart = legacy && status.profilePending && !working ? onRestart : undefined;
  const revision = config?.target?.configRevision === undefined ? session.configRevision : Number(config.target.configRevision);
  const messageOwnsCheck = Boolean(blockage?.operation === 'release_input' && blockage.target?.runId && !blockage.deadline
    && blockage.actions.length > 0 && blockage.actions.every(action => action.kind === 'check-status'));
  // With a way out beside it, the notice states the unknown outcome once and carries the check too.
  const checkRunId = blockage?.operation === 'release_input' && !messageOwnsCheck && !blockage.deadline
    && blockage.actions.some(action => action.kind === 'end-runtime') ? blockage.target?.runId : undefined;
  const blockageNotice = useMemo(() => {
    if (session.archivedAt) return undefined;
    if (blockage) return messageOwnsCheck ? undefined : <BlockageNotice key={blockage.id} blockage={blockage}
      disabled={disabled} pendingAction={pendingAction} onAction={onAction}
      onCheck={checkRunId && onCheck ? () => onCheck(checkRunId) : undefined} checking={checking}
      recovery={checkRunId ? recovery : undefined} onContinue={checkRunId && onContinue ? () => onContinue(checkRunId) : undefined}
      onOpenTerminal={onOpenTerminal} terminalToken={terminalToken} />;
    if (legacy) return <LegacyConfigNotice control={legacyControl} waitingForTurn={status.phase === 'busy'} waitingForMessage={waitingForMessage}
      canKeep={legacyKeep} disabled={disabled} pendingAction={pendingAction} revision={revision ?? 0} onAction={onLegacyAction}
      onOpenTerminal={configOwnsTerminalNotice ? onOpenTerminal : undefined} onRestart={restart} />;
    return undefined;
  }, [session.archivedAt, blockage, disabled, pendingAction, onAction, onCheck, checking, recovery, onContinue, checkRunId, onOpenTerminal, terminalToken, messageOwnsCheck,
    legacy, legacyControl, legacyKeep, status.phase, waitingForMessage, revision, onLegacyAction, configOwnsTerminalNotice, restart]);
  return { blockageNotice, noticeRunId: checkRunId, waitingForConfig: Boolean(config || legacy), configOwnsTerminalNotice, revision,
    configWaitRunId: legacy ? undefined : config?.operation === 'send' ? config.target?.runId ?? null : null };
}

function LegacyConfigNotice({ control, waitingForTurn, waitingForMessage, canKeep, disabled, pendingAction, revision, onAction, onOpenTerminal, onRestart }: {
  control?: NativeRuntimeControl;
  waitingForTurn: boolean;
  waitingForMessage?: boolean;
  canKeep?: boolean;
  disabled?: boolean;
  pendingAction?: string;
  revision: number;
  onAction: (action: Pick<NativeRuntimeAction, 'id'>, revision: string) => Promise<void>;
  onOpenTerminal?: () => void;
  onRestart?: () => void;
}) {
  const { t } = useLingui();
  const notice = control?.notice;
  const apply = waitingForTurn ? undefined : notice?.action;
  const keep = !waitingForTurn && canKeep ? DISCARD_PENDING_CONFIG_ACTION : undefined;
  const label = waitingForTurn ? t`新设置在本回合结束后生效` : localizedText(notice?.label)
    ?? (onOpenTerminal ? t`新设置等待终端输入就绪` : onRestart ? t`新配置将在后端重启后生效`
      : waitingForMessage ? t`新设置随下一条消息生效` : t`新设置尚未生效`);
  const applyId = apply?.id;
  const keepId = keep?.id;
  const applyLabel = localizedText(apply?.label);
  const keepLabel = localizedText(keep?.label);
  const applying = Boolean(applyId && pendingAction === applyId);
  const keeping = Boolean(keepId && pendingAction === keepId);
  const applyConfirmed = async () => {
    const token = control?.revision;
    if (!applyId || !token || !applyLabel) return;
    if (applyId === APPLY_CONFIG_ACTION && !await confirmDialog({
      title: t`结束后台任务并切换？`,
      description: localizedText(apply?.hint) ?? t`重启会结束这个终端的全部后台任务`,
      detail: notice?.detail,
      confirmLabel: applyLabel,
      destructive: true,
    })) return;
    await onAction({ id: applyId }, token);
  };
  const hasActions = applyLabel || keepLabel || onOpenTerminal || onRestart;
  return <NoticeLayout label={label} danger={notice?.tone === 'danger'} actions={hasActions ? <>
    {onOpenTerminal && <Button size="sm" variant="ghost" disabled={disabled} onClick={onOpenTerminal}>{t`打开终端`}</Button>}
    {onRestart && <Button size="sm" variant="ghost" disabled={disabled || Boolean(pendingAction)} onClick={onRestart}>{t`重启并应用`}</Button>}
    {applyId && applyLabel && <Button size="sm" variant="secondary" busy={applying} disabled={apply?.disabled || disabled || keeping} onClick={() => void applyConfirmed()}>{applyLabel}</Button>}
    {keepId && keepLabel && <Button size="sm" variant="secondary" busy={keeping} disabled={disabled || applying} onClick={() => void onAction({ id: keepId }, String(revision))}>{keepLabel}</Button>}
  </> : undefined} />;
}
