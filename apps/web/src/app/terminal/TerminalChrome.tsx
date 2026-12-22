import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  IconDownload, IconHand, IconLock, IconOctagonX,
  IconRefreshCw, IconSearch, IconSquareTerminal, IconUnlock, IconX,
} from '@/components/icons';
import type { TerminalInfo } from '@contracts';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot, StatusPill } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Progress } from '@/components/ui/progress';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export type TerminalConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'closed';
export type TerminalLeaseMessage = 'checking' | 'control' | 'other-device' | 'readonly' | 'takeover' | 'requesting' | { text: string };

interface Props {
  terminal: TerminalInfo;
  connection: TerminalConnectionState;
  connectionLabel: string;
  leaseMessage: TerminalLeaseMessage;
  hasControl: boolean;
  uploading: boolean;
  searchOpen: boolean;
  lastExitCode: number | null;
  showTitle: boolean;
  displayTitle: string;
  leading?: ReactNode;
  actions?: ReactNode;
  onClaim: (takeover: boolean) => void;
  onRelease: () => void;
  onReconnect: () => void;
  onInterrupt: () => void;
  onToggleSearch: () => void;
  onExportDiagnostics: () => void;
  onClose?: () => void;
}

export function TerminalChrome({
  terminal, connection, connectionLabel, leaseMessage, hasControl, uploading,
  searchOpen, lastExitCode, showTitle, displayTitle, leading, actions,
  onClaim, onRelease, onReconnect, onInterrupt, onToggleSearch, onExportDiagnostics, onClose,
}: Props) {
  const { t } = useLingui();
  const exited = connection === 'closed' || terminal.state === 'exited';
  const reconnecting = !exited && connection === 'reconnecting';
  const leaseAvailable = !exited && connection === 'connected' && leaseMessage !== 'checking';
  const requesting = leaseMessage === 'requesting';
  const takeoverPending = leaseMessage === 'takeover';
  const otherDevice = leaseMessage === 'other-device';
  const leaseError = typeof leaseMessage === 'object' ? leaseMessage.text : undefined;
  const takeover = otherDevice || takeoverPending || Boolean(leaseError && terminal.ownerId);
  const leaseText = otherDevice ? t`其他设备正在控制` : takeoverPending ? t`正在接管` : leaseError;

  const menu = (
    <DropdownMenu>
      <Tip label={t`终端操作`}>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="quiet" aria-label={t`终端操作`} className="no-hover:size-11"><IconSquareTerminal /></Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end">
        {!exited && (hasControl
          ? <DropdownMenuItem disabled={!leaseAvailable} onSelect={onRelease}><IconUnlock />{t`释放控制权`}</DropdownMenuItem>
          : <DropdownMenuItem disabled={!leaseAvailable || requesting || takeoverPending} onSelect={() => onClaim(takeover)}><IconHand />{takeover ? t`接管` : t`获取控制权`}</DropdownMenuItem>)}
        <DropdownMenuItem disabled={exited} onSelect={onReconnect}><IconRefreshCw />{t`重新连接`}</DropdownMenuItem>
        {import.meta.env.DEV && <DropdownMenuItem onSelect={onExportDiagnostics}><IconDownload />{t`导出终端布局诊断`}</DropdownMenuItem>}
        {!exited && terminal.state === 'running' && <DropdownMenuItem onSelect={onInterrupt}><IconOctagonX />{t`中断进程 (SIGINT)`}</DropdownMenuItem>}
        {onClose && <DropdownMenuItem onSelect={onClose}><IconX />{t`关闭终端`}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className={cn(
      'flex min-w-0 items-center gap-2',
      (leading || showTitle) && 'min-h-10 shrink-0 edge-b px-3 max-md:flex-wrap max-md:px-2',
    )}>
      {leading}
      {showTitle && <Tip label={terminal.cwd ?? displayTitle}><span className="min-w-0 truncate text-sm font-medium text-fg">{displayTitle}</span></Tip>}
      {(reconnecting || exited) && (
        <span role="status" className="flex shrink-0 items-center gap-1.5 text-xs text-fg-3">
          <StatusDot tone={reconnecting ? 'warning' : 'idle'} pulse={reconnecting} />
          {exited ? t`已退出` : connectionLabel}
        </span>
      )}
      {uploading && (
        <Tip label={t`附件正在上传`}>
          <span role="status" aria-label={t`附件正在上传`} className="inline-flex shrink-0"><Spinner className="size-3.5" /></span>
        </Tip>
      )}
      {terminal.passwordInput && (
        <Tip label={t`密码输入中`}>
          <span role="status" className="inline-flex shrink-0 items-center text-warning" aria-label={t`密码输入中`}>
            <IconLock className="size-3.5" />
          </span>
        </Tip>
      )}
      {terminal.progress && (
        typeof terminal.progress.value === 'number' ? (
          <Tip label={`${Math.round(terminal.progress.value)}%`}>
            <span className="inline-flex items-center">
              <Progress
                value={terminal.progress.value / 100}
                tone={terminal.progress.state === 'error' ? 'danger' : terminal.progress.state === 'pause' ? 'warning' : 'accent'}
                label={t`终端进度`}
                className="w-16 shrink-0"
              />
            </span>
          </Tip>
        ) : terminal.progress.state === 'error' || terminal.progress.state === 'pause' ? (
          <Tip label={terminal.progress.state === 'error' ? t`终端进度出错` : t`终端进度已暂停`}>
            <span className="inline-flex items-center">
              <Progress
                value={1}
                tone={terminal.progress.state === 'error' ? 'danger' : 'warning'}
                label={t`终端进度`}
                className="w-16 shrink-0"
              />
            </span>
          </Tip>
        ) : (
          <Tip label={t`运行中`}>
            <span className="inline-flex items-center" aria-label={t`运行中`}>
              <Spinner className="size-3.5" />
            </span>
          </Tip>
        )
      )}
      {lastExitCode !== null && lastExitCode !== 0 && (
        <Tip label={t`上一条命令退出码`}>
          <span className="rounded-sm bg-danger/10 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-danger">
            {lastExitCode}
          </span>
        </Tip>
      )}
      {leaseAvailable && (leaseMessage === 'readonly' || requesting) && (
        <span role="status" className="shrink-0">
          <StatusPill label={requesting ? t`正在申请` : t`只读`} actionLabel={t`获取控制权`} busy={requesting} className="min-h-6 no-hover:min-h-11" onAction={() => onClaim(false)} />
        </span>
      )}
      {leaseAvailable && leaseText && (
        <Tip label={leaseText}>
          <span role="status" className="min-w-0 max-w-32 truncate text-xs text-fg-3">{leaseText}</span>
        </Tip>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {actions}
        <Tip label={t`查找`} kbd="⌘F">
          <Button size="icon-sm" variant="quiet" aria-label={t`在终端中查找`} aria-pressed={searchOpen} className={cn('no-hover:size-11', searchOpen && 'bg-active text-fg')} onClick={onToggleSearch}>
            <IconSearch />
          </Button>
        </Tip>
        {menu}
      </div>
    </div>
  );
}
