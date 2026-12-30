import { useMemo, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION, SESSION_BLOCKAGE_REASON, type NativeRunRecovery, type NativeRuntimeAction, type NativeRuntimeControl, type NativeStatus, type Session, type SessionBlockage } from '@contracts';
import { IconCircleAlert, IconInfo } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { confirmDialog } from '@/lib/dialogs';
import { localizedText } from '@/lib/plugins';
import { cn } from '@/lib/utils';
import { useLingering, WAIT_GRACE_MS } from '../session/sessionLayout';

type Action = SessionBlockage['actions'][number];

function NoticeLayout({ label, actions, danger, progress }: { label: string; actions?: ReactNode; danger?: boolean; progress?: boolean }) {
  return (
    <Notice
      tone={danger ? 'danger' : 'neutral'}
      icon={null}
      className={cn('pointer-events-auto bg-elevated! shadow-soft ring-[0.5px] ring-line-strong md:mx-auto md:w-fit md:max-w-full', actions ? 'py-1.5 pl-3 pr-2 md:min-w-md' : 'px-3 py-1.5')}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {/* The glyph travels with the label: beside taller buttons the label is centred in the row, and the glyph with it. */}
        <span className="flex items-start gap-2">
          <span className="flex h-5 shrink-0 items-center">
            {progress ? <Spinner className="size-3.5 text-fg-3" /> : danger ? <IconCircleAlert className="size-4 text-danger" /> : <IconInfo className="size-4 text-fg-3" />}
          </span>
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
  const progress = blockage.context?.cause === 'applying' || blockage.operation === 'stop';
  const count = blockage.context?.backgroundTasks;
  const names = blockage.context?.taskNames;
  const actions = blockage.deadline ? [] : blockage.actions.flatMap(action => {
    const { kind, token } = action;
    const busy = kind === pendingAction;
    const blocked = disabled || Boolean(pendingAction && !busy);
    switch (kind) {
      case APPLY_CONFIG_ACTION:
        return [<Button key={kind} size="xs" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={async () => {
          if (await confirmDialog({
            title: t`结束后台任务并切换？`,
            description: typeof count === 'number' && count > 0 ? t`重启会结束这个终端的全部后台任务，已识别 ${count} 个` : t`重启会结束这个终端的全部后台任务`,
            detail: typeof names === 'string' ? names : undefined,
            confirmLabel: t`结束后台任务并切换`, destructive: true,
          })) await onAction(blockage, action);
        }}>{t`结束后台任务并切换`}</Button>];
      case DISCARD_PENDING_CONFIG_ACTION.id:
        return [<Button key={kind} size="xs" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={() => void onAction(blockage, action)}>{t`取消切换`}</Button>];
      case 'restart-backend':
        return [<Button key={kind} size="xs" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={async () => {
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
          ? [<Button key="continue" size="xs" variant="secondary" busy={checking} disabled={checking ? undefined : blocked} onClick={onContinue}>{count ? t`继续发送 ${count} 条消息` : t`继续对话`}</Button>]
          : onCheck
            ? [<Button key="check" size="xs" variant="ghost" busy={checking} disabled={checking ? undefined : blocked} onClick={onCheck}>{t`检查状态`}</Button>]
            : [];
        return [...recoveryButton, <Button key={kind} size="xs" variant="secondary" busy={busy} disabled={busy ? undefined : blocked || checking} onClick={async () => {
          if (await confirmDialog({
            title: t`强制结束会话？`,
            description: t`会同时中止后台任务和子 Agent`,
            confirmLabel: t`强制结束`, destructive: true,
          })) await onAction(blockage, action);
        }}>{t`强制结束`}</Button>];
      }
      case 'return-after-terminal-exit':
        return [<Button key={kind} size="xs" variant="secondary" busy={busy} disabled={busy ? undefined : blocked} onClick={() => void onAction(blockage, action)}>{t`在此继续`}</Button>];
      case 'open-terminal':
        return onOpenTerminal && token === terminalToken ? [<Button key={kind} size="xs" variant="ghost" disabled={blocked} onClick={onOpenTerminal}>{t`打开终端`}</Button>] : [];
      // check-status belongs to the affected message.
      default: return [];
    }
  });
  return <NoticeLayout label={label} actions={actions.length ? actions : undefined} progress={progress} />;
}

function useBlockageLabel(blockage: SessionBlockage): string {
  const { t } = useLingui();
  switch (blockage.operation) {
    case 'stop': return blockage.reason === SESSION_BLOCKAGE_REASON.stopWaitingForCli ? t`等待 Agent 停止…` : t`停止中`;
    case 'release_input':
      if (blockage.reason === SESSION_BLOCKAGE_REASON.stopHeldByTerminal) return t`退出终端任务后可继续`;
      if (blockage.reason === SESSION_BLOCKAGE_REASON.stopReleaseUnconfirmed) return t`无法确认上条消息已停止`;
      if (blockage.context?.cause === 'composer_draft') return t`终端输入框仍有未发送内容`;
      return t`等待上条消息结束`;
    case 'send':
    case 'reconfigure':
      if (blockage.reason === SESSION_BLOCKAGE_REASON.sendWaitingForTerminal) {
        return blockage.context?.cause === 'composer_draft' ? t`终端输入框仍有未发送内容` : t`等待终端操作`;
      }
      if (blockage.reason !== SESSION_BLOCKAGE_REASON.pendingConfig && blockage.reason !== SESSION_BLOCKAGE_REASON.sendWaitingForConfig) {
        return blockage.operation === 'send' ? t`消息暂时无法发送` : t`空闲后生效`;
      }
      switch (blockage.context?.cause) {
        case 'applying': return t`正在应用新设置…`;
        case 'next_launch': return t`下次启动时生效`;
        case 'next_turn': return t`下一条消息生效`;
        case 'live_background_work': return t`后台任务结束后生效`;
        case 'background_unknown': return t`需在终端确认后台任务`;
        case 'foreground_busy': return t`本轮结束后生效`;
        case 'interaction': return t`完成当前确认后生效`;
        case 'write_in_progress': return t`发送完成后生效`;
        case 'starting': return t`Agent 启动后生效`;
        case 'surface_unknown': return t`等待终端可输入后生效`;
        case 'composer_draft': return t`处理终端未发送内容后生效`;
        case 'binding_changed': return t`终端重连后生效`;
        case 'profile_pending': return t`重启后生效`;
        default: return t`空闲后生效`;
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
  // Brief automatic configuration transitions must not push the transcript up and drop it again.
  const applyingOnly = Boolean(!session.archivedAt && config && config.operation === 'reconfigure' && config.context?.cause === 'applying');
  const applyingShown = useLingering(applyingOnly, WAIT_GRACE_MS);
  const blockageNotice = useMemo(() => {
    if (session.archivedAt) return undefined;
    if (blockage) {
      if (applyingOnly && !applyingShown) return undefined;
      return messageOwnsCheck ? undefined : <BlockageNotice key={blockage.id} blockage={blockage}
        disabled={disabled} pendingAction={pendingAction} onAction={onAction}
        onCheck={checkRunId && onCheck ? () => onCheck(checkRunId) : undefined} checking={checking}
        recovery={checkRunId ? recovery : undefined} onContinue={checkRunId && onContinue ? () => onContinue(checkRunId) : undefined}
        onOpenTerminal={onOpenTerminal} terminalToken={terminalToken} />;
    }
    if (legacy) return <LegacyConfigNotice control={legacyControl} waitingForTurn={status.phase === 'busy'} waitingForMessage={waitingForMessage}
      canKeep={legacyKeep} disabled={disabled} pendingAction={pendingAction} revision={revision ?? 0} onAction={onLegacyAction}
      onOpenTerminal={configOwnsTerminalNotice ? onOpenTerminal : undefined} onRestart={restart} />;
    return undefined;
  }, [session.archivedAt, blockage, applyingOnly, applyingShown, disabled, pendingAction, onAction, onCheck, checking, recovery, onContinue, checkRunId, onOpenTerminal, terminalToken, messageOwnsCheck,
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
  const label = waitingForTurn ? t`本轮结束后生效` : localizedText(notice?.label)
    ?? (onOpenTerminal ? t`等待终端可输入后生效` : onRestart ? t`重启后生效`
      : waitingForMessage ? t`下一条消息生效` : t`空闲后生效`);
  const applyId = apply?.id;
  const keepId = keep?.id;
  const applyLabel = localizedText(apply?.label);
  const keepLabel = keepId === DISCARD_PENDING_CONFIG_ACTION.id ? t`取消切换` : localizedText(keep?.label);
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
    {onOpenTerminal && <Button size="xs" variant="ghost" disabled={disabled} onClick={onOpenTerminal}>{t`打开终端`}</Button>}
    {onRestart && <Button size="xs" variant="ghost" disabled={disabled || Boolean(pendingAction)} onClick={onRestart}>{t`重启并应用`}</Button>}
    {applyId && applyLabel && <Button size="xs" variant="secondary" busy={applying} disabled={apply?.disabled || disabled || keeping} onClick={() => void applyConfirmed()}>{applyLabel}</Button>}
    {keepId && keepLabel && <Button size="xs" variant="secondary" busy={keeping} disabled={disabled || applying} onClick={() => void onAction({ id: keepId }, String(revision))}>{keepLabel}</Button>}
  </> : undefined} />;
}
